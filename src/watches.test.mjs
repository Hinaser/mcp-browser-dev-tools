import test from "node:test";

import assert from "node:assert/strict";

import { loadConfig } from "./config.mjs";
import { McpBrowserDevToolsServer } from "./mcp-server.mjs";
import { callTool } from "./mcp-test-support.mjs";
import { item, tab } from "./watch-test-support.mjs";
import { TabTurns, currentReaction } from "./tab-turns.mjs";
import { WatchRegistry, withinUrlPrefix } from "./watches.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Short times, and no look unless the page says so (or a test asks).
const QUICK = {
  minGapMs: 5,
  heartbeatMs: 60_000,
  pollMs: 20,
  idleMs: 60_000,
  endedKeepMs: 60_000,
  signalRenewMs: 60_000,
};

function registry(adapter, limits = {}) {
  const watches = new WatchRegistry({
    browserAdapter: adapter,
    getTools: () => new Map(),
    limits: { ...QUICK, ...limits },
  });
  return watches;
}

const rows = { name: "rows", items: ".row" };
const arm = (watches, extra = {}) =>
  watches.arm({
    name: "inbox",
    tab: "attached",
    triggers: [rows],
    sessionId: "session-1",
    ...extra,
  });
// Lets the page say it changed and the watch read it.
const change = async (adapter) => {
  adapter.signal();
  await sleep(30);
};

test("what is there at arming is the baseline, and what comes later is an event", async (t) => {
  const present = [item("e1")];
  const adapter = tab(() => present);
  const watches = registry(adapter);
  t.after(() => watches.closeAll());

  const armed = await arm(watches);
  assert.equal(armed.armed, true);
  assert.equal(armed.origin, "https://example.com");
  assert.equal(armed.wakeups, undefined);
  assert.match(armed.cursor, /^[a-z0-9]{10}\.0$/);
  const instance = armed.cursor.split(".")[0];

  // Nothing fires for the baseline.
  assert.deepEqual(await watches.pull({ since: armed.cursor, timeoutMs: 30 }), {
    name: "inbox",
    timedOut: true,
    cursor: armed.cursor,
    queued: 0,
  });

  present.push(item("e2"));
  await change(adapter);
  const first = await watches.pull({ since: armed.cursor, timeoutMs: 30 });
  assert.equal(first.cursor, `${instance}.1`);
  assert.equal(first.queued, 0);
  assert.equal(first.event.seq, 1);
  assert.equal(first.event.trigger, "rows");
  assert.deepEqual(first.event.fields, { text: "text of e2" });
  assert.match(first.event.at, /^\d{4}-\d\d-\d\dT/);

  // Not acknowledged yet: the old cursor returns the same event.
  assert.deepEqual(
    await watches.pull({ since: armed.cursor, timeoutMs: 30 }),
    first,
  );
  // Acknowledged by the next pull, which then waits.
  const next = await watches.pull({ since: first.cursor, timeoutMs: 30 });
  assert.equal(next.timedOut, true);
  assert.equal(next.cursor, first.cursor);
  // An acknowledgement is never undone.
  assert.equal(
    (await watches.pull({ since: armed.cursor, timeoutMs: 30 })).cursor,
    first.cursor,
  );
});

test("a pull that waits gets the event when the page changes", async (t) => {
  const present = [];
  const adapter = tab(() => present);
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  const { cursor } = await arm(watches);

  const waiting = watches.pull({ since: cursor, timeoutMs: 5000 });
  // One pull at a time, and the refused one acknowledges nothing.
  await assert.rejects(
    watches.pull({ since: cursor, timeoutMs: 10 }),
    /another pull is already waiting on watch inbox/,
  );
  const startedAt = Date.now();
  present.push(item("e1"));
  adapter.signal();
  const got = await waiting;
  assert.equal(got.event.trigger, "rows");
  assert.ok(Date.now() - startedAt < 1000);
});

test("a cancelled pull ends that pull only", async (t) => {
  const present = [];
  const adapter = tab(() => present);
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  const { cursor } = await arm(watches);

  const controller = new AbortController();
  const waiting = watches.pull(
    { since: cursor, timeoutMs: 5000 },
    { signal: controller.signal },
  );
  controller.abort();
  await assert.rejects(waiting, /stopped/);
  present.push(item("e1"));
  await change(adapter);
  assert.equal(
    (await watches.pull({ since: cursor, timeoutMs: 30 })).event.seq,
    1,
  );
});

test("all of a reading is used: a trigger that fires hides nothing after it", async (t) => {
  const adapter = tab((name, reading) => {
    if (name === "first") {
      return reading === 1
        ? [item("a1"), item("a2")]
        : [item("a1"), item("a2")];
    }
    // The second trigger is baselined in the same first reading, so its
    // item at the second reading is new and the one before it is not.
    return reading === 1 ? [item("b1")] : [item("b1"), item("b2")];
  });
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  const { cursor } = await arm(watches, {
    triggers: [
      { name: "first", items: ".a", existing: "fire" },
      { name: "second", items: ".b" },
    ],
  });
  // Arming returns the start, and the first pull the first-reading events.
  assert.match(cursor, /\.0$/);
  const one = await watches.pull({ since: cursor, timeoutMs: 30 });
  assert.equal(one.event.trigger, "first");
  assert.equal(one.queued, 1);
  const two = await watches.pull({ since: one.cursor, timeoutMs: 30 });
  assert.deepEqual(two.event.fields, { text: "text of a2" });

  await change(adapter);
  const three = await watches.pull({ since: two.cursor, timeoutMs: 30 });
  assert.equal(three.event.trigger, "second");
  assert.deepEqual(three.event.fields, { text: "text of b2" });
  assert.equal(three.queued, 0);
});

test("a key is the item across documents, and gone only once seen and then not", async (t) => {
  let present = [item("e1"), item("e2")];
  const adapter = tab(() => present);
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  const { cursor } = await arm(watches);
  const none = async () =>
    assert.equal(
      (await watches.pull({ since: cursor, timeoutMs: 20 })).timedOut,
      true,
    );

  // A reload: the same list in a new document fires nothing.
  adapter.documentId = "doc-2";
  await change(adapter);
  await none();

  // Another, read while it still renders: empty, then the list.
  adapter.documentId = "doc-3";
  const rendered = present;
  present = [];
  await change(adapter);
  present = rendered;
  await change(adapter);
  await none();

  // What is new in it fires.
  present = [...present, item("e3")];
  await change(adapter);
  const first = await watches.pull({ since: cursor, timeoutMs: 20 });
  assert.deepEqual(first.event.fields, { text: "text of e3" });

  // Seen in this document and then not: gone, and back is new again.
  present = present.filter(({ ref }) => ref !== "e3");
  await change(adapter);
  present = [...present, item("e3")];
  await change(adapter);
  const second = await watches.pull({ since: first.cursor, timeoutMs: 20 });
  assert.equal(second.event.seq, 2);
  assert.deepEqual(second.event.fields, { text: "text of e3" });
});

test("on another origin the watch is away, reads nothing, and comes back", async (t) => {
  const present = [item("e1")];
  const adapter = tab(() => present);
  const watches = registry(adapter, { failedReadings: 2 });
  t.after(() => watches.closeAll());
  const { cursor } = await arm(watches);

  adapter.origin = "https://elsewhere.example";
  for (let i = 0; i < 4; i += 1) {
    await change(adapter);
  }
  // Not failed readings: the watch is still there.
  assert.equal(watches.list().watches[0].state, "away");

  adapter.origin = "https://example.com";
  adapter.documentId = "doc-2";
  present.push(item("e2"));
  await change(adapter);
  assert.equal(watches.list().watches[0].state, "watching");
  const got = await watches.pull({ since: cursor, timeoutMs: 20 });
  assert.deepEqual(got.event.fields, { text: "text of e2" });
  assert.equal(got.queued, 0);
});

test("a reading given up on does not stop the watch; five failed in a row end it", async (t) => {
  const present = [];
  const adapter = tab(() => present);
  const watches = registry(adapter, { readTimeoutMs: 20 });
  t.after(() => watches.closeAll());
  const { cursor } = await arm(watches);

  // One reading that is never answered.
  const read = adapter.readTriggers;
  adapter.readTriggers = () => new Promise(() => {});
  await change(adapter);
  await sleep(30);
  adapter.readTriggers = read;
  present.push(item("e1"));
  await change(adapter);
  const first = await watches.pull({ since: cursor, timeoutMs: 20 });
  assert.equal(first.event.trigger, "rows");

  // Five that fail.
  adapter.readTriggers = async () => {
    throw new Error("Execution context was destroyed");
  };
  for (let i = 0; i < 5; i += 1) {
    assert.equal(watches.list().watches[0].state, "watching");
    await change(adapter);
  }
  const ended = await watches.pull({ since: first.cursor, timeoutMs: 20 });
  assert.equal(ended.event.ended, "readings");
  assert.equal(ended.event.error, "Execution context was destroyed");
  assert.equal(watches.list().watches[0].state, "ended");
  assert.equal(adapter.removed, 1, "the page signal is taken out");

  // Replayed until acknowledged; acknowledging it removes the watch.
  assert.deepEqual(
    await watches.pull({ since: first.cursor, timeoutMs: 20 }),
    ended,
  );
  await assert.rejects(
    watches.pull({ since: ended.cursor, timeoutMs: 20 }),
    /watch inbox has ended/,
  );
  assert.deepEqual(watches.list().watches, []);
  await assert.rejects(
    watches.pull({ since: ended.cursor, timeoutMs: 20 }),
    /no watch has this cursor/,
  );
});

test("a reading that fails partway loses nothing and repeats nothing", async (t) => {
  const present = [];
  const adapter = tab(() => present);
  const watches = registry(adapter, { readTimeoutMs: 20 });
  t.after(() => watches.closeAll());
  const { cursor } = await arm(watches);

  // Three new items; the page stops answering at the second one's check.
  const readItem = adapter.readTriggerItem;
  adapter.readTriggerItem = (sessionId, ref, query) =>
    ref === "e2" ? new Promise(() => {}) : readItem(sessionId, ref, query);
  present.push(item("e1"), item("e2"), item("e3"));
  await change(adapter);
  await sleep(30);
  const first = await watches.pull({ since: cursor, timeoutMs: 20 });
  assert.deepEqual(first.event.fields, { text: "text of e1" });
  assert.equal(first.queued, 0);

  // The next reading takes up where that one stopped: e2 and e3, not e1.
  adapter.readTriggerItem = readItem;
  await change(adapter);
  const second = await watches.pull({ since: first.cursor, timeoutMs: 20 });
  const third = await watches.pull({ since: second.cursor, timeoutMs: 20 });
  assert.deepEqual(
    [second.event.fields.text, third.event.fields.text, third.queued],
    ["text of e2", "text of e3", 0],
  );
});

test("only an event a pull returned can be acknowledged", async (t) => {
  const present = [];
  const adapter = tab(() => present);
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  const { cursor } = await arm(watches);
  present.push(item("e1"), item("e2"), item("e3"));
  await change(adapter);
  const instance = cursor.split(".")[0];
  // Three are queued and none was returned: a made-up cursor is refused,
  // and drops nothing.
  await assert.rejects(
    watches.pull({ since: `${instance}.3`, timeoutMs: 20 }),
    /beyond the last event watch inbox returned/,
  );
  const first = await watches.pull({ since: cursor, timeoutMs: 20 });
  assert.equal(first.queued, 2);
  await assert.rejects(
    watches.pull({ since: `${instance}.2`, timeoutMs: 20 }),
    /beyond the last event watch inbox returned/,
  );
});

test("a tab that is gone ends the watch", async (t) => {
  const adapter = tab(() => []);
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  const { cursor } = await arm(watches);

  adapter.listSessions = () => [];
  adapter.readTriggers = async () => {
    throw new Error("No active session found for session-1");
  };
  await change(adapter);
  const ended = await watches.pull({ since: cursor, timeoutMs: 20 });
  assert.equal(ended.event.ended, "tab");
  assert.equal(ended.event.error, undefined);
});

test("a full queue drops and says how many", async (t) => {
  const present = [];
  const adapter = tab(() => present);
  const watches = registry(adapter, { queueEvents: 3 });
  t.after(() => watches.closeAll());
  const { cursor } = await arm(watches);
  const add = async (ref) => {
    present.push(item(ref));
    await change(adapter);
  };

  for (const ref of ["e1", "e2", "e3", "e4", "e5"]) {
    await add(ref);
  }
  assert.equal(watches.list().watches[0].queued, 4);
  const pulled = [];
  let since = cursor;
  for (let i = 0; i < 4; i += 1) {
    const got = await watches.pull({ since, timeoutMs: 20 });
    pulled.push(got.event);
    // Each pull acknowledges the one before; the last is left returned
    // and not acknowledged.
    since = i < 3 ? got.cursor : since;
  }
  assert.deepEqual(
    pulled.map((event) => event.dropped ?? event.fields.text),
    ["text of e1", "text of e2", "text of e3", 2],
  );
  assert.equal(pulled[3].seq, 4);

  // Once returned, that count is fixed: there is room again, so the next
  // event queues after it.
  await add("e6");
  const again = await watches.pull({ since, timeoutMs: 20 });
  assert.deepEqual(again.event, pulled[3]);
  const after = await watches.pull({ since: again.cursor, timeoutMs: 20 });
  assert.deepEqual(after.event.fields, { text: "text of e6" });
  assert.equal(after.event.seq, 5);
});

test("a dropped count that was returned is not changed by later drops", async (t) => {
  const present = [];
  const adapter = tab(() => present);
  const watches = registry(adapter, { queueEvents: 1 });
  t.after(() => watches.closeAll());
  const { cursor } = await arm(watches);
  const add = async (ref) => {
    present.push(item(ref));
    await change(adapter);
  };
  await add("e1");
  await add("e2");
  const first = await watches.pull({ since: cursor, timeoutMs: 20 });
  const dropped = await watches.pull({ since: first.cursor, timeoutMs: 20 });
  assert.equal(dropped.event.dropped, 1);
  // Acknowledging e1 made room for one; the next two are one queued and
  // one dropped, counted in an event of its own.
  await add("e3");
  await add("e4");
  const same = await watches.pull({ since: first.cursor, timeoutMs: 20 });
  assert.equal(same.event.dropped, 1);
  const third = await watches.pull({ since: same.cursor, timeoutMs: 20 });
  assert.deepEqual(third.event.fields, { text: "text of e3" });
  const later = await watches.pull({ since: third.cursor, timeoutMs: 20 });
  assert.equal(later.event.dropped, 1);
  assert.equal(later.event.seq, 4);
});

test("an event too large for the queue is dropped", async (t) => {
  const present = [];
  const adapter = tab(() => present);
  const watches = registry(adapter, { eventBytes: 300 });
  t.after(() => watches.closeAll());
  const { cursor } = await arm(watches);
  present.push(item("e1", { text: "x".repeat(400) }));
  await change(adapter);
  const got = await watches.pull({ since: cursor, timeoutMs: 20 });
  assert.equal(got.event.dropped, 1);
});

test("ten minutes without a pull end the watch; a waiting pull is not idle", async (t) => {
  const adapter = tab(() => []);
  const watches = registry(adapter, { idleMs: 60 });
  t.after(() => watches.closeAll());
  const { cursor } = await arm(watches);

  const waiting = await watches.pull({ since: cursor, timeoutMs: 150 });
  assert.equal(waiting.timedOut, true);
  assert.equal(watches.list().watches[0].state, "watching");
  await sleep(120);
  assert.equal(watches.list().watches[0].state, "ended");
  const ended = await watches.pull({ since: cursor, timeoutMs: 20 });
  assert.equal(ended.event.ended, "idle");
});

test("an ended watch is kept for a while, and only so many of them", async (t) => {
  const adapter = tab(() => []);
  const watches = registry(adapter, { idleMs: 20, endedKeepMs: 80, ended: 2 });
  t.after(() => watches.closeAll());
  const cursors = {};
  for (const name of ["a", "b", "c"]) {
    cursors[name] = (await arm(watches, { name })).cursor;
    await sleep(10);
  }
  await sleep(60);
  // The first to end made way for the third.
  assert.deepEqual(
    watches.list().watches.map(({ name, state }) => `${name} ${state}`),
    ["b ended", "c ended"],
  );
  await assert.rejects(
    watches.pull({ since: cursors.a, timeoutMs: 10 }),
    /no watch has this cursor/,
  );
  await sleep(120);
  assert.deepEqual(watches.list().watches, []);
});

test("unwatch ends a watch, fails its waiting pull, and frees the name", async (t) => {
  const present = [];
  const adapter = tab(() => present);
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  const { cursor } = await arm(watches);
  present.push(item("e1"));
  await change(adapter);
  await watches.pull({ since: cursor, timeoutMs: 20 });
  const first = await watches.pull({ since: cursor, timeoutMs: 20 });
  const waiting = watches.pull({ since: first.cursor, timeoutMs: 5000 });
  const failed = assert.rejects(waiting, /watch inbox was unwatched/);
  present.push(item("e2"));

  assert.throws(() => watches.unwatch("other"), /no watch is named other/);
  assert.deepEqual(watches.unwatch("inbox"), {
    unwatched: true,
    name: "inbox",
    unread: 0,
  });
  await failed;
  assert.equal(adapter.removed, 1);
  // Nothing is read any more.
  const readings = adapter.readings;
  await change(adapter);
  assert.equal(adapter.readings, readings);
  await assert.rejects(
    watches.pull({ since: cursor, timeoutMs: 10 }),
    /no watch has this cursor/,
  );
  assert.equal((await arm(watches)).armed, true);
});

test("arming a live name again returns it, or refuses another definition", async (t) => {
  const present = [];
  const adapter = tab(() => present);
  const watches = registry(adapter, { watches: 2 });
  t.after(() => watches.closeAll());
  const { cursor } = await arm(watches);
  present.push(item("e1"));
  await change(adapter);
  const first = await watches.pull({ since: cursor, timeoutMs: 20 });
  await watches.pull({ since: first.cursor, timeoutMs: 10 });
  present.push(item("e2"));
  await change(adapter);

  // A lost reply: the same call again gives the watch back at the last
  // acknowledged event, with nothing read anew.
  const readings = adapter.readings;
  const again = await arm(watches);
  assert.equal(again.already, true);
  assert.equal(again.cursor, first.cursor);
  assert.equal(adapter.readings, readings);
  assert.equal(
    (await watches.pull({ since: again.cursor, timeoutMs: 20 })).event.seq,
    2,
  );

  // Written out with its defaults, it is the same watch.
  assert.equal(
    (
      await arm(watches, {
        triggers: [
          {
            name: "rows",
            items: ".row",
            existing: "baseline",
            refire: "onReturn",
          },
        ],
      })
    ).already,
    true,
  );
  await assert.rejects(
    arm(watches, { triggers: [{ name: "rows", items: ".other" }] }),
    /live with another definition; unwatch it first/,
  );
  await arm(watches, { name: "second" });
  await assert.rejects(
    arm(watches, { name: "third" }),
    /2 watches are live, the most a server keeps/,
  );
});

test("a name is held while its watch is being armed, and a cancel leaves nothing", async (t) => {
  const adapter = tab(() => []);
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  let release;
  adapter.waitFor = (sessionId, options, hooks) =>
    new Promise((resolve, reject) => {
      release = resolve;
      hooks.signal.addEventListener("abort", () =>
        reject(new Error("stopped: cancelled")),
      );
    });

  const controller = new AbortController();
  const arming = arm(
    watches,
    { ready: { selector: ".list" } },
    // (the options are the registry's second argument)
  );
  await sleep(10);
  await assert.rejects(arm(watches), /a watch named inbox is being armed/);
  assert.throws(() => watches.unwatch("inbox"), /still being armed/);
  release({ matched: true });
  assert.equal((await arming).armed, true);
  watches.unwatch("inbox");

  const cancelled = watches.arm(
    {
      name: "inbox",
      tab: "attached",
      triggers: [rows],
      sessionId: "session-1",
      ready: { selector: ".list" },
    },
    { signal: controller.signal },
  );
  await sleep(10);
  controller.abort();
  await assert.rejects(cancelled, /stopped/);
  assert.deepEqual(watches.list().watches, []);
  assert.equal(adapter.installed - adapter.removed, 0, "no signal is left");
  const readings = adapter.readings;
  await change(adapter);
  assert.equal(adapter.readings, readings);
});

test("arming checks the page it is given", async (t) => {
  const adapter = tab(() => []);
  const watches = registry(adapter);
  t.after(() => watches.closeAll());

  adapter.getPageState = async () => ({ url: "about:blank" });
  await assert.rejects(arm(watches), /a page without an origin of its own/);

  // The tab moves to another site while ready is waited for.
  let calls = 0;
  adapter.getPageState = async () => {
    calls += 1;
    return {
      url: calls === 1 ? "https://example.com/a" : "https://other.example/b",
    };
  };
  await assert.rejects(
    arm(watches, { ready: { selector: ".list" } }),
    /the tab left https:\/\/example.com while the watch was being armed/,
  );

  // The same, when it leaves during the first reading.
  calls = 0;
  adapter.getPageState = async () => {
    calls += 1;
    return {
      url: calls === 1 ? "https://example.com/a" : "https://other.example/b",
    };
  };
  await assert.rejects(
    arm(watches),
    /the tab left https:\/\/example.com while the watch was being armed/,
  );
  assert.equal(adapter.installed - adapter.removed, 0);

  // A trigger that cannot be read fails arming with its fault.
  adapter.getPageState = async () => ({ url: "https://example.com/a" });
  const read = adapter.readTriggers;
  adapter.readTriggers = async (sessionId, triggers) => ({
    documentId: "doc-1",
    origin: adapter.origin,
    triggers: triggers.map(({ name }) => ({
      name,
      error: "items is not a valid selector",
    })),
  });
  await assert.rejects(
    arm(watches),
    /trigger rows cannot be watched: invalid-items, items is not a valid selector/,
  );
  // More than a reading takes, all of it new: the guard that turned the
  // trigger off is the one named, not the note about the limit.
  adapter.readTriggers = async (sessionId, triggers) => ({
    documentId: "doc-1",
    origin: adapter.origin,
    triggers: triggers.map(({ name }) => ({
      name,
      invalid: 0,
      truncated: true,
      items: ["e1", "e2", "e3", "e4", "e5", "e6"].map((ref) => item(ref)),
    })),
  });
  await assert.rejects(
    arm(watches, {
      triggers: [{ name: "rows", items: ".row", existing: "fire" }],
    }),
    /trigger rows cannot be watched: burst, 6 items at once with existing "fire"/,
  );
  adapter.readTriggers = read;
  assert.deepEqual(watches.list().watches, []);
  assert.equal((await arm(watches)).armed, true);
});

test("a guard that turns the last trigger off ends the watch, after its fault", async (t) => {
  const present = [];
  const adapter = tab(() => present);
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  const { cursor } = await arm(watches);

  for (const ref of ["e1", "e2", "e3", "e4", "e5", "e6"]) {
    present.push(item(ref));
  }
  await change(adapter);
  const fault = await watches.pull({ since: cursor, timeoutMs: 20 });
  assert.deepEqual(fault.event.fault, {
    trigger: "rows",
    kind: "burst",
    dropped: 6,
  });
  const ended = await watches.pull({ since: fault.cursor, timeoutMs: 20 });
  assert.equal(ended.event.ended, "faults");
});

test("a trigger's steps decide what is returned, and a failure is a fault of that item", async (t) => {
  const present = [];
  const adapter = tab(() => present);
  adapter.readTriggerItem = async (sessionId, ref, query) => {
    const base = {
      found: true,
      documentId: adapter.documentId,
      passes: true,
      key: `["${ref}"]`,
      fields: { text: `text of ${ref}` },
    };
    if (query.condition) {
      if (ref === "e3") {
        return { ...base, error: "selector could not be used" };
      }
      return { ...base, matched: ref === "e1" };
    }
    return base;
  };
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  const { cursor } = await arm(watches, {
    triggers: [
      {
        name: "rows",
        items: ".row",
        steps: [
          {
            tool: "if",
            arguments: {
              condition: { textIncludes: "urgent" },
              then: [
                { tool: "return", arguments: { value: { urgent: true } } },
              ],
            },
          },
        ],
      },
    ],
  });
  present.push(item("e1"), item("e2"), item("e3"), item("e4"));
  await change(adapter);

  const first = await watches.pull({ since: cursor, timeoutMs: 20 });
  assert.deepEqual(first.event.returned, { urgent: true });
  // e2 and e4 did not return: ignored. e3's steps failed: a fault, and
  // the reading went on to e4.
  const second = await watches.pull({ since: first.cursor, timeoutMs: 20 });
  assert.equal(second.event.fault.kind, "steps-failed");
  assert.equal(second.event.fault.trigger, "rows");
  assert.equal(second.queued, 0);
  assert.equal(watches.list().watches[0].ignored, 2);
});

test("a request the browser refuses during a trigger's steps fails the reading, and the item is tried again", async (t) => {
  const present = [];
  const adapter = tab(() => present);
  const readItem = adapter.readTriggerItem;
  let broken = true;
  adapter.readTriggerItem = async (sessionId, ref, query) => {
    if (query.condition && broken) {
      throw new Error("Execution context was destroyed");
    }
    return readItem(sessionId, ref, query);
  };
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  const { cursor } = await arm(watches, {
    triggers: [
      {
        name: "rows",
        items: ".row",
        steps: [
          {
            tool: "if",
            arguments: {
              condition: { textIncludes: "text" },
              then: [{ tool: "return", arguments: {} }],
            },
          },
        ],
      },
    ],
  });
  present.push(item("e1"));
  await change(adapter);
  // No event and no fault: the reading failed.
  assert.equal(
    (await watches.pull({ since: cursor, timeoutMs: 20 })).timedOut,
    true,
  );
  broken = false;
  await change(adapter);
  const got = await watches.pull({ since: cursor, timeoutMs: 20 });
  assert.equal(got.event.trigger, "rows");
  assert.equal(got.queued, 0);
});

test("the item reads of a watch carry its origin for the page to check", async (t) => {
  const present = [];
  const adapter = tab(() => present);
  const queries = [];
  const readItem = adapter.readTriggerItem;
  adapter.readTriggerItem = async (sessionId, ref, query) => {
    queries.push(query);
    return readItem(sessionId, ref, query);
  };
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  await arm(watches);
  present.push(item("e1"));
  await change(adapter);
  assert.ok(queries.length > 0);
  for (const query of queries) {
    assert.equal(query.origin, "https://example.com");
  }
});

test("what changes right after arming is seen without a further signal", async (t) => {
  const present = [];
  const adapter = tab(() => present);
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  const { cursor } = await arm(watches);
  // No signal for this one: it came while the signal was being installed.
  present.push(item("e1"));
  const got = await watches.pull({ since: cursor, timeoutMs: 500 });
  assert.equal(got.event.trigger, "rows");
});

test("a page that stops answering does not hold a name being armed", async (t) => {
  const adapter = tab(() => []);
  const watches = registry(adapter, { readTimeoutMs: 40 });
  t.after(() => watches.closeAll());
  const getPageState = adapter.getPageState;
  adapter.getPageState = () => new Promise(() => {});

  const controller = new AbortController();
  const cancelled = arm(watches);
  const viaCancel = watches.arm(
    {
      name: "other",
      tab: "attached",
      triggers: [rows],
      sessionId: "session-1",
    },
    { signal: controller.signal },
  );
  controller.abort();
  await assert.rejects(viaCancel, /stopped/);
  await assert.rejects(
    cancelled,
    /the page did not say where it is within 40ms/,
  );
  adapter.getPageState = getPageState;
  assert.equal((await arm(watches)).armed, true);
  assert.equal((await arm(watches, { name: "other" })).armed, true);
});

test("the page signal is renewed, and a watch without one looks on a timer", async (t) => {
  const present = [];
  const adapter = tab(() => present);
  const watches = registry(adapter, { signalRenewMs: 40 });
  t.after(() => watches.closeAll());
  const { cursor } = await arm(watches);
  await sleep(60);
  assert.equal(adapter.installed, 2);
  assert.equal(adapter.removed, 1, "the old one after the new one");

  // The next renewal fails: from then on the watch reads on its timer.
  adapter.watchChanges = async () => {
    throw new Error("Page.createIsolatedWorld failed");
  };
  await sleep(50);
  assert.equal(watches.list().watches[0].wakeups, false);
  present.push(item("e1"));
  await sleep(60);
  const got = await watches.pull({ since: cursor, timeoutMs: 20 });
  assert.equal(got.event.trigger, "rows");
  watches.unwatch("inbox");

  // A browser with no signal at all says so at arming.
  adapter.watchChanges = async () => null;
  assert.equal((await arm(watches)).wakeups, false);
});

const armOwn = (watches, extra = {}, options) =>
  watches.arm(
    {
      name: "inbox",
      tab: "own",
      url: "https://example.com/inbox",
      browserFamily: "chromium",
      triggers: [rows],
      ...extra,
    },
    options,
  );

test("a watch with a tab of its own opens it in the background and closes it", async (t) => {
  const present = [];
  const adapter = tab(() => present);
  const waits = [];
  adapter.waitFor = async (sessionId, options) => {
    waits.push({ sessionId, ...options });
    return { matched: true };
  };
  const watches = registry(adapter);
  t.after(() => watches.closeAll());

  const armed = await armOwn(watches);
  // Opened blank, so that its id is known before a page can fail to load,
  // and in the background; then sent to the page.
  assert.deepEqual(adapter.opened, [
    { url: "about:blank", browserFamily: "chromium", background: true },
  ]);
  // The load is waited for as part of that request, so the blank page it
  // starts on is never taken for the page.
  assert.deepEqual(adapter.navigated, [
    {
      sessionId: "session-of-own-1",
      url: "https://example.com/inbox",
      waitUntil: "complete",
      timeoutMs: 10000,
    },
  ]);
  assert.equal(armed.tab, "own");
  assert.equal(armed.targetId, "own-1");
  assert.equal(armed.sessionId, "session-of-own-1");
  assert.equal(armed.origin, "https://example.com");
  // A confirm in a tab nobody is looking at is dismissed, from before the
  // page loads: nobody asked the watch to say yes.
  assert.deepEqual(adapter.dialogs, [
    { sessionId: "session-of-own-1", confirm: "dismiss" },
    "navigate",
  ]);
  // With no ready, the tab's load is all that is waited for.
  assert.deepEqual(waits, []);
  assert.equal(watches.ownsSession("session-of-own-1"), true);
  assert.equal(watches.list().watches[0].tab, "own");

  present.push(item("e1"));
  await change(adapter);
  const got = await watches.pull({ since: armed.cursor, timeoutMs: 20 });
  assert.equal(got.event.trigger, "rows");

  // The same call again is the same watch, and opens nothing.
  assert.equal((await armOwn(watches)).already, true);
  assert.equal(adapter.opened.length, 1);

  assert.equal(watches.ownsSession("another-session", "own-1"), true);
  assert.deepEqual(await watches.unwatchAndClose("inbox"), {
    unwatched: true,
    name: "inbox",
    unread: 1,
    tabClosed: true,
  });
  assert.deepEqual(adapter.closed, ["own-1"]);
  assert.equal(watches.ownsSession("session-of-own-1", "own-1"), false);

  // A tab the browser will not close stays out of the default session.
  adapter.closeTarget = async () => {
    throw new Error("Failed to close target");
  };
  const second = await armOwn(watches);
  assert.equal((await watches.unwatchAndClose("inbox")).tabClosed, false);
  assert.equal(watches.ownsSession(second.sessionId, second.targetId), true);
  assert.equal(watches.ownTabCount(), 0, "its place is free all the same");
});

test("a watch that ends by itself closes its tab then, once", async (t) => {
  const adapter = tab(() => []);
  const watches = registry(adapter, { idleMs: 30, endedKeepMs: 60 });
  t.after(() => watches.closeAll());
  const { cursor } = await armOwn(watches);
  await sleep(60);
  assert.equal(watches.list().watches[0].state, "ended");
  assert.deepEqual(adapter.closed, ["own-1"]);
  const ended = await watches.pull({ since: cursor, timeoutMs: 20 });
  assert.equal(ended.event.ended, "idle");
  await sleep(80);
  assert.deepEqual(watches.list().watches, []);
  assert.deepEqual(adapter.closed, ["own-1"], "not closed a second time");
});

test("an arming that fails or is cancelled closes the tab it opened", async (t) => {
  const adapter = tab(() => []);
  const watches = registry(adapter, { ownTabs: 1 });
  t.after(() => watches.closeAll());
  const settled = async () => {
    await sleep(5);
    assert.equal(adapter.closed.length, adapter.opened.length);
    assert.deepEqual(watches.list().watches, []);
    assert.equal(adapter.installed - adapter.removed, 0);
  };

  // The page never loads.
  const waitFor = adapter.waitFor;
  const navigate = adapter.navigate;
  adapter.navigate = async () => {
    throw new Error("net::ERR_NAME_NOT_RESOLVED");
  };
  await assert.rejects(armOwn(watches), /ERR_NAME_NOT_RESOLVED/);
  await settled();
  adapter.navigate = navigate;

  // It ended up somewhere without an origin, or outside urlPrefix.
  const getPageState = adapter.getPageState;
  adapter.getPageState = async () => ({ url: "about:blank" });
  await assert.rejects(
    armOwn(watches),
    /the tab ended up at about:blank, not on https:\/\/example.com; a redirect, or a sign-in page/,
  );
  await settled();
  adapter.getPageState = async () => ({
    url: "https://example.com/signin?next=inbox",
  });
  await assert.rejects(
    armOwn(watches, { urlPrefix: "https://example.com/inbox" }),
    /the tab ended up at https:\/\/example.com\/signin\?next=inbox, outside urlPrefix; a redirect, or a sign-in page/,
  );
  await settled();
  await assert.rejects(
    armOwn(watches, { urlPrefix: "https://other.example/inbox" }),
    /the tab ended up at https:\/\/example.com\/signin\?next=inbox, not on https:\/\/other.example/,
  );
  await settled();
  adapter.getPageState = getPageState;

  // Cancelled while ready is waited for.
  adapter.waitFor = (sessionId, options, hooks) =>
    new Promise((resolve, reject) => {
      hooks.signal.addEventListener("abort", () =>
        reject(new Error("stopped: cancelled")),
      );
    });
  const controller = new AbortController();
  const cancelled = armOwn(
    watches,
    { ready: { selector: ".list" } },
    { signal: controller.signal },
  );
  await sleep(10);
  // One tab of its own at a time here, and that one is being armed.
  await assert.rejects(
    armOwn(watches, { name: "second" }),
    /1 watches have a tab of their own, the most a server opens/,
  );
  controller.abort();
  await assert.rejects(cancelled, /stopped/);
  await settled();
  adapter.waitFor = waitFor;

  // A tab that opens after arming gave up on it is closed too.
  const slow = registry(adapter, { openTabMs: 20 });
  let open;
  const createTab = adapter.createTab;
  adapter.createTab = (url, options) =>
    new Promise((resolve) => {
      open = () => resolve(createTab(url, options));
    });
  await assert.rejects(armOwn(slow), /the tab did not open within 20ms/);
  // Its place is held, and the server's exit waits for it, until the
  // browser has answered.
  assert.equal(slow.ownTabCount(), 1);
  open();
  await settled();
  assert.equal(slow.ownTabCount(), 0);
  adapter.createTab = createTab;

  assert.equal((await armOwn(watches)).armed, true);
});

test("what a tab of its own takes, and what an attached one does not", async (t) => {
  const adapter = tab(() => []);
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  await assert.rejects(
    armOwn(watches, { sessionId: "session-1" }),
    /tab "own" opens a tab of its own and takes url, not sessionId/,
  );
  for (const url of [undefined, "inbox", "file:///etc/passwd", "about:blank"]) {
    await assert.rejects(
      armOwn(watches, { url }),
      /tab "own" needs url, an http: or https: URL/,
    );
  }
  await assert.rejects(
    arm(watches, { url: "https://example.com/inbox" }),
    /url belongs to tab "own"/,
  );
  await assert.rejects(
    arm(watches, { browserFamily: "firefox" }),
    /browserFamily belongs to tab "own"/,
  );
  for (const urlPrefix of [
    "/inbox",
    "javascript:1",
    "https://example.com/inbox?tab=1",
    "https://example.com/inbox#top",
    "https://example.com/inbox?",
    "https://example.com/inbox#",
    `https://example.com/${"a".repeat(2000)}`,
  ]) {
    await assert.rejects(
      arm(watches, { urlPrefix }),
      /urlPrefix must be an http: or https: URL of at most 2000 characters/,
    );
  }
  assert.equal(adapter.opened.length, 0);
});

test("urlPrefix pins the readings to part of the site", async (t) => {
  const present = [];
  const adapter = tab(() => present);
  const pins = [];
  const readTriggers = adapter.readTriggers;
  let outside = false;
  adapter.readTriggers = async (sessionId, triggers, options) => {
    pins.push(options);
    return outside
      ? {
          documentId: "doc-2",
          origin: adapter.origin,
          outside: true,
          triggers: [],
        }
      : readTriggers(sessionId, triggers, options);
  };
  const itemPins = [];
  const readItem = adapter.readTriggerItem;
  adapter.readTriggerItem = async (sessionId, ref, query) => {
    itemPins.push(query);
    return readItem(sessionId, ref, query);
  };
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  const { cursor } = await arm(watches, {
    urlPrefix: "https://example.com/inbox",
  });
  const pin = {
    origin: "https://example.com",
    urlPrefix: "https://example.com/inbox",
  };
  assert.deepEqual(pins[0], pin);

  // On another page of the site the page refuses the reading: away.
  outside = true;
  await change(adapter);
  assert.equal(watches.list().watches[0].state, "away");
  outside = false;
  present.push(item("e1"));
  await change(adapter);
  assert.equal(watches.list().watches[0].state, "watching");
  const got = await watches.pull({ since: cursor, timeoutMs: 20 });
  assert.equal(got.event.trigger, "rows");
  assert.equal(itemPins[0].urlPrefix, pin.urlPrefix);
  assert.equal(itemPins[0].origin, pin.origin);

  // Arming where the tab is outside it fails.
  await assert.rejects(
    arm(watches, {
      name: "other",
      urlPrefix: "https://example.com/settings",
    }),
    /the tab is at https:\/\/example.com\/inbox, outside urlPrefix$/,
  );
});

test("urlPrefix takes the pages at or under its path, by whole segments", () => {
  const prefix = "https://mail.example/mail/u/0";
  for (const [url, expected] of [
    ["https://mail.example/mail/u/0", true],
    ["https://mail.example/mail/u/0/", true],
    ["https://mail.example/mail/u/0/inbox?x=1#top", true],
    ["https://mail.example/mail/u/01/inbox", false],
    ["https://mail.example/mail/u/1", false],
    ["https://mail.example/", false],
    ["https://other.example/mail/u/0", false],
    ["http://mail.example/mail/u/0", false],
    ["about:blank", false],
  ]) {
    assert.equal(withinUrlPrefix(url, prefix), expected, url);
  }
  assert.equal(
    withinUrlPrefix(
      "https://mail.example/mail/x",
      "https://mail.example/mail/",
    ),
    true,
  );
});

test("a tab that is closed or detached ends its watch without waiting for a reading", async (t) => {
  const adapter = tab(() => []);
  const watches = registry(adapter, { aliveCheckMs: 20 });
  t.after(() => watches.closeAll());
  const { cursor } = await armOwn(watches);
  // Somebody closes the watch's tab.
  adapter.closed.push("own-1");
  await sleep(50);
  const ended = await watches.pull({ since: cursor, timeoutMs: 20 });
  assert.equal(ended.event.ended, "tab");
});

test("the server's exit closes the watches' tabs, and those being opened", async () => {
  const adapter = tab(() => []);
  const watches = registry(adapter);
  await armOwn(watches);
  let slowClose;
  adapter.closeTarget = (targetId) =>
    new Promise((resolve) => {
      slowClose = () => {
        adapter.closed.push(targetId);
        resolve({ closed: true });
      };
    });
  let done = false;
  const closing = watches.closeAll().then(() => {
    done = true;
  });
  await sleep(10);
  assert.equal(done, false, "it waits for the tab to close");
  slowClose();
  await closing;
  assert.deepEqual(adapter.closed, ["own-1"]);

  // Nothing is armed after that.
  await assert.rejects(armOwn(watches), /the server is shutting down/);

  // A watch still being armed is cancelled, and its tab closed too.
  const arming = registry(adapter);
  adapter.closeTarget = async (targetId) => {
    adapter.closed.push(targetId);
    return { closed: true };
  };
  adapter.waitFor = (sessionId, options, hooks) =>
    new Promise((resolve, reject) => {
      hooks.signal.addEventListener("abort", () =>
        reject(new Error("stopped: cancelled")),
      );
    });
  const pending = assert.rejects(
    armOwn(arming, { ready: { selector: ".list" } }),
    /stopped/,
  );
  await sleep(10);
  await arming.closeAll();
  await pending;
  assert.deepEqual(adapter.closed, ["own-1", "own-2"]);
  adapter.waitFor = async () => ({ matched: true });

  // And it does not wait for ever.
  const stuck = registry(adapter, { closeTabsMs: 30 });
  adapter.closeTarget = () => new Promise(() => {});
  await armOwn(stuck);
  const startedAt = Date.now();
  await stuck.closeAll();
  assert.ok(Date.now() - startedAt < 500);
});

test("a tool called without a session never lands on a watch's own tab", async () => {
  const adapter = tab(() => []);
  const server = createServer(adapter);
  const own = {
    name: "inbox",
    tab: "own",
    url: "https://example.com/inbox",
    triggers: [rows],
  };
  // This server runs both browsers, so the watch must be told which.
  assert.match(
    (await callTool(server, "watch", own)).error.message,
    /browserFamily must be "chromium" or "firefox": this server runs both/,
  );
  const armed = (
    await callTool(server, "watch", { ...own, browserFamily: "chromium" })
  ).result.structuredContent;
  assert.equal(armed.tab, "own");
  // The server's own browser family was used.
  assert.equal(adapter.opened[0].background, true);

  // On a server with one browser, naming one is refused, and the watch
  // opens its tab in that browser.
  const fixed = tab(() => []);
  const chromiumOnly = new McpBrowserDevToolsServer({
    config: loadConfig({
      MCP_BROWSER_TOOLS: "all",
      MCP_BROWSER_FAMILY: "chromium",
    }),
    browserAdapter: fixed,
  });
  assert.match(
    (
      await callTool(chromiumOnly, "watch", {
        ...own,
        browserFamily: "firefox",
      })
    ).error.message,
    /browserFamily is for a server in auto mode; this one opens tabs in chromium/,
  );
  assert.equal(fixed.opened.length, 0);
  assert.equal(
    (await callTool(chromiumOnly, "watch", own)).result.structuredContent.tab,
    "own",
  );
  assert.equal(fixed.opened[0].browserFamily, "chromium");
  await chromiumOnly.watches.closeAll();

  assert.equal(server.defaultSessionId(), "session-1");
  // With the agent's tab gone, the watch's is the only one attached, and
  // still not the default.
  const all = adapter.listSessions;
  adapter.listSessions = () =>
    all().filter(({ sessionId }) => sessionId !== "session-1");
  assert.throws(() => server.defaultSessionId(), /No tab is attached/);
  await server.watches.closeAll();
});

function createServer(adapter, tools = "all") {
  return new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: tools }),
    browserAdapter: adapter,
  });
}

test("the watch tool arms and pulls, and tells the two calls apart", async () => {
  const present = [];
  const adapter = tab(() => present);
  const server = createServer(adapter);
  const call = async (name, args) => {
    const response = await callTool(server, name, args);
    return response.error
      ? { error: response.error.message }
      : response.result.structuredContent;
  };

  // No sessionId: the attached tab.
  const armed = await call("watch", {
    name: "inbox",
    tab: "attached",
    once: false,
    triggers: [rows],
  });
  assert.equal(armed.armed, true, JSON.stringify(armed));
  assert.equal(armed.sessionId, "session-1");

  present.push(item("e1"));
  adapter.signal();
  const got = await call("watch", { since: armed.cursor, timeoutMs: 2000 });
  assert.equal(got.event.trigger, "rows");
  assert.equal((await call("list_watches", {})).watches[0].queued, 1);

  const refused = async (args) => (await call("watch", args)).error ?? "";
  assert.match(
    await refused({ since: armed.cursor, name: "inbox" }),
    /a call with since pulls events and takes only since and timeoutMs, not name/,
  );
  assert.match(
    await refused({
      name: "x",
      tab: "attached",
      triggers: [rows],
      timeoutMs: 5,
    }),
    /timeoutMs belongs to a pull/,
  );
  assert.match(await refused({ name: "x" }), /watch needs tab to arm/);
  assert.match(
    await refused({ name: "x", tab: "own", triggers: [rows] }),
    /tab "own" needs url, an http: or https: URL/,
  );
  assert.match(
    await refused({ name: "x", tab: "elsewhere", triggers: [rows] }),
    /tab must be one of: attached, own/,
  );
  assert.match(
    await refused({ name: "Not OK", tab: "attached", triggers: [rows] }),
    /name must be 1 to 40 characters/,
  );
  assert.match(
    await refused({
      name: "x",
      tab: "attached",
      triggers: [
        {
          name: "rows",
          items: ".row",
          steps: [{ tool: "click", arguments: { selector: "button" } }],
        },
      ],
    }),
    /may use only if and return, unless the watch is armed with reactions: "act" on a tab of its own; click acts/,
  );
  assert.match(
    await refused({
      name: "x",
      tab: "attached",
      triggers: [rows],
      ready: { expression: "true" },
    }),
    /expression/,
  );
  assert.match(await refused({ since: "nonsense" }), /since must be a cursor/);
  assert.match(
    await refused({ since: `${armed.cursor.split(".")[0]}.99` }),
    /beyond the last event watch inbox returned/,
  );

  assert.equal((await call("unwatch", { name: "inbox" })).unread, 1);
  assert.deepEqual((await call("list_watches", {})).watches, []);
});

test("the watches end when the client goes away", async () => {
  const adapter = tab(() => []);
  const server = createServer(adapter);
  const armed = (
    await callTool(server, "watch", {
      name: "inbox",
      tab: "attached",
      triggers: [rows],
    })
  ).result.structuredContent;
  const waiting = callTool(server, "watch", {
    since: armed.cursor,
    timeoutMs: 5000,
  });
  await sleep(10);
  server.handleInputClosed();
  const response = await waiting;
  assert.match(response.error.message, /shutting down|disconnected|stopped/);
  assert.deepEqual(server.watches.list().watches, []);
  assert.equal(adapter.removed, 1);
});

test("the watch tools are a group of their own, outside the default list", async () => {
  const server = createServer(
    tab(() => []),
    "",
  );
  const listed = (
    await server.handleRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" })
  ).result.tools.map((tool) => tool.name);
  assert.equal(listed.includes("watch"), false);
  const withGroup = createServer(
    tab(() => []),
    "watch",
  );
  const names = (
    await withGroup.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    })
  ).result.tools.map((tool) => tool.name);
  for (const name of ["watch", "unwatch", "list_watches"]) {
    assert.equal(names.includes(name), true, name);
  }
});

// Watches that act (reactions: "act"). The tools are stand-ins that note
// what they were asked to do.
function acting(items, { limits = {}, allow = true } = {}) {
  const adapter = tab(items);
  adapter.background = [];
  adapter.actInBackground = async (sessionId, options) => {
    adapter.background.push({ sessionId, ...options });
    return true;
  };
  const sent = [];
  const tool = (name) => [
    name,
    {
      definition: { name, inputSchema: { type: "object" } },
      handler: async (args, options) => {
        sent.push({ tool: name, ...args });
        return adapter.act ? adapter.act(name, args, options) : { found: true };
      },
    },
  ];
  const watches = new WatchRegistry({
    browserAdapter: adapter,
    getTools: () => new Map(["click", "hover", "type", "select"].map(tool)),
    limits: { ...QUICK, ...limits },
    allowReactions: allow,
  });
  return { adapter, watches, sent };
}

const dismiss = {
  name: "dialogs",
  items: "[role=dialog]",
  steps: [{ tool: "click", arguments: { selector: "text=Dismiss" } }],
};
const armActing = (watches, extra = {}, options) =>
  armOwn(watches, { reactions: "act", triggers: [dismiss], ...extra }, options);

test("a watch acts only when it is asked to, on a tab of its own, where the owner allows it", async (t) => {
  const { adapter, watches } = acting(() => []);
  t.after(() => watches.closeAll());

  await assert.rejects(
    armOwn(watches, { triggers: [dismiss] }),
    /unless the watch is armed with reactions: "act" on a tab of its own; click acts/,
  );
  await assert.rejects(
    arm(watches, { reactions: "act", triggers: [dismiss] }),
    /reactions: "act" needs tab: "own"/,
  );
  await assert.rejects(
    armActing(watches, { reactions: "yes" }),
    /reactions must be "act"/,
  );
  await assert.rejects(
    armActing(watches, { triggers: [{ ...dismiss, existing: "fire" }] }),
    /existing cannot be "fire" for a trigger whose steps act/,
  );
  await assert.rejects(
    armActing(watches, {
      triggers: [
        {
          ...dismiss,
          steps: [
            {
              tool: "if",
              arguments: {
                condition: { selector: "input" },
                then: [
                  {
                    tool: "type",
                    arguments: { selector: "input", text: "yes\nno" },
                  },
                ],
              },
            },
          ],
        },
      ],
    }),
    /steps\[0\]\.arguments\.then\[0\]\.arguments\.text must be one line/,
  );
  assert.deepEqual(adapter.opened, [], "refused before a tab is opened");

  const off = acting(() => [], { allow: false });
  await assert.rejects(
    armActing(off.watches),
    /MCP_BROWSER_ENABLE_WATCH_REACTIONS=1/,
  );
  assert.deepEqual(off.adapter.opened, []);
});

test("the tab of a watch that acts is treated as focused before it loads, and pinned to its page", async (t) => {
  const { adapter, watches } = acting(() => []);
  t.after(() => watches.closeAll());
  const order = [];
  const navigate = adapter.navigate;
  adapter.navigate = async (...args) => {
    order.push("navigate");
    return navigate(...args);
  };
  const actInBackground = adapter.actInBackground;
  adapter.actInBackground = async (...args) => {
    order.push("background");
    return actInBackground(...args);
  };
  adapter.getPageState = async () => ({
    url: "https://example.com/inbox?tab=1",
  });

  const armed = await armActing(watches, {
    url: "https://example.com/inbox?tab=1#top",
  });
  assert.deepEqual(order, ["background", "navigate"]);
  // Without urlPrefix, the pin is the page it was sent to.
  assert.equal(armed.urlPrefix, "https://example.com/inbox");
  assert.equal(armed.reactions, "act");
  const [asked] = adapter.background;
  assert.equal(asked.sessionId, "session-of-own-1");
  assert.deepEqual(asked.pin, {
    origin: "https://example.com",
    urlPrefix: "https://example.com/inbox",
  });
  assert.equal(asked.signal.aborted, false);
  assert.equal(watches.list().watches[0].reactions, "act");

  // The same call is the same watch; without reactions it is another.
  assert.equal(
    (await armActing(watches, { url: "https://example.com/inbox?tab=1#top" }))
      .already,
    true,
  );
  await assert.rejects(
    armOwn(watches, { url: "https://example.com/inbox?tab=1#top" }),
    /another definition/,
  );

  // Ended, nothing more may be sent to its tab.
  await watches.unwatchAndClose("inbox");
  assert.equal(asked.signal.aborted, true);
});

test("a watch that acts is not armed on a page a redirect took it to, nor where the browser cannot act in the background", async (t) => {
  const { adapter, watches } = acting(() => []);
  t.after(() => watches.closeAll());
  adapter.getPageState = async () => ({ url: "https://example.com/signin" });
  await assert.rejects(
    armActing(watches),
    /ended up at https:\/\/example\.com\/signin, outside urlPrefix/,
  );
  assert.deepEqual(adapter.closed, ["own-1"]);

  adapter.getPageState = async () => ({ url: "https://example.com/inbox" });
  adapter.actInBackground = async () => false;
  await assert.rejects(
    armActing(watches),
    /cannot act on a tab in the background/,
  );
  assert.deepEqual(adapter.closed, ["own-1", "own-2"]);
  assert.equal(adapter.navigated.length, 1, "the second never loaded a page");
});

test("a reaction acts inside its item and says so", async (t) => {
  const present = [];
  const { adapter, watches, sent } = acting(() => present);
  t.after(() => watches.closeAll());
  const { cursor } = await armActing(watches);

  present.push(item("e1", { text: "Session expires soon" }));
  await change(adapter);
  assert.deepEqual(sent, [
    {
      tool: "click",
      selector: "ref=e1 >> text=Dismiss",
      sessionId: "session-of-own-1",
    },
  ]);
  const got = await watches.pull({ since: cursor, timeoutMs: 20 });
  assert.deepEqual(
    { ...got.event, seq: undefined, at: undefined },
    {
      seq: undefined,
      at: undefined,
      trigger: "dialogs",
      fields: { text: "Session expires soon" },
      handled: true,
    },
  );
  const [listed] = watches.list().watches;
  assert.equal(listed.handled, 1);
  assert.equal(listed.ignored, 0);

  // Seen: another reading does not click again.
  await change(adapter);
  assert.equal(sent.length, 1);
});

test("a reaction that acts and returns says both", async (t) => {
  const present = [];
  const { adapter, watches } = acting(() => present);
  t.after(() => watches.closeAll());
  const { cursor } = await armActing(watches, {
    triggers: [
      {
        ...dismiss,
        steps: [
          ...dismiss.steps,
          { tool: "return", arguments: { value: { did: "dismiss" } } },
        ],
      },
    ],
  });
  present.push(item("e1"));
  await change(adapter);
  const { event } = await watches.pull({ since: cursor, timeoutMs: 20 });
  assert.deepEqual(event.returned, { did: "dismiss" });
  assert.equal(event.handled, true);
});

test("an action that fails is a fault of its item, and the item is not tried again", async (t) => {
  const present = [];
  const { adapter, watches, sent } = acting(() => present);
  t.after(() => watches.closeAll());
  const twoSteps = {
    ...dismiss,
    steps: [
      { tool: "click", arguments: { selector: "text=Dismiss" } },
      { tool: "type", arguments: { selector: "input", text: "ok" } },
    ],
  };
  const { cursor } = await armActing(watches, { triggers: [twoSteps] });

  // e1: the first action fails, with whatever the browser said. e2: the
  // first goes through and the second finds nothing. e3 is fine.
  adapter.act = (name, args) => {
    if (args.selector.startsWith("ref=e1 ")) {
      throw new Error("CDP session closed");
    }
    if (name === "type" && args.selector.startsWith("ref=e2 ")) {
      return { found: false };
    }
    return { found: true };
  };
  present.push(
    item("e1", { text: "one" }),
    item("e2", { text: "two" }),
    item("e3", { text: "three" }),
  );
  await change(adapter);

  const first = await watches.pull({ since: cursor, timeoutMs: 20 });
  assert.deepEqual(first.event.fault, {
    trigger: "dialogs",
    kind: "steps-failed",
    error: "handler dialogs: CDP session closed",
    fields: { text: "one" },
  });
  const second = await watches.pull({ since: first.cursor, timeoutMs: 20 });
  assert.deepEqual(second.event.fault, {
    trigger: "dialogs",
    kind: "steps-failed",
    error: "handler dialogs: no element matches input inside the item",
    fields: { text: "two" },
    handled: true,
  });
  const third = await watches.pull({ since: second.cursor, timeoutMs: 20 });
  assert.equal(third.event.handled, true);
  assert.deepEqual(third.event.fields, { text: "three" });
  assert.equal(third.queued, 0);

  // None of the three is tried again, and the watch goes on.
  const before = sent.length;
  await change(adapter);
  assert.equal(sent.length, before);
  assert.equal(watches.list().watches[0].state, "watching");
  assert.equal(watches.list().watches[0].handled, 2);
});

test("a reading that fails after an action went through does not send the action again", async (t) => {
  const present = [];
  const { adapter, watches, sent } = acting(() => present);
  t.after(() => watches.closeAll());
  const readItem = adapter.readTriggerItem;
  let broken = true;
  adapter.readTriggerItem = async (sessionId, ref, query) => {
    if (query.condition && broken) {
      throw new Error("Execution context was destroyed");
    }
    return readItem(sessionId, ref, query);
  };
  const { cursor } = await armActing(watches, {
    triggers: [
      {
        ...dismiss,
        steps: [
          ...dismiss.steps,
          {
            tool: "if",
            arguments: {
              condition: { textIncludes: "text" },
              then: [{ tool: "return", arguments: {} }],
            },
          },
        ],
      },
    ],
  });
  present.push(item("e1"), item("e2"));
  await change(adapter);

  // e1 was clicked, and then the reading failed: told as handled, and
  // e2 was not got to.
  const first = await watches.pull({ since: cursor, timeoutMs: 20 });
  assert.equal(first.event.handled, true);
  assert.equal(first.event.returned, undefined);
  assert.equal(first.queued, 0);
  assert.deepEqual(
    sent.map(({ selector }) => selector),
    ["ref=e1 >> text=Dismiss"],
  );

  broken = false;
  await change(adapter);
  // e1 is done with; e2 is new again.
  assert.deepEqual(
    sent.map(({ selector }) => selector),
    ["ref=e1 >> text=Dismiss", "ref=e2 >> text=Dismiss"],
  );
  const second = await watches.pull({ since: first.cursor, timeoutMs: 20 });
  assert.deepEqual(second.event.fields, { text: "text of e2" });
  assert.equal(second.queued, 0);
});

test("the check before an action is tried again is a reading: failing, it leaves the item new", async (t) => {
  const present = [];
  const { adapter, watches, sent } = acting(() => present);
  t.after(() => watches.closeAll());
  const { cursor } = await armActing(watches);
  let broken = true;
  adapter.act = async (name, args, options) => {
    if (broken) {
      // Covered, nothing sent; then the check before the next try.
      const failure = new Error("Execution context was destroyed");
      await assert.rejects(async () => {
        const original = adapter.readTriggerItem;
        adapter.readTriggerItem = async () => {
          throw failure;
        };
        try {
          await options.beforeRetry();
        } finally {
          adapter.readTriggerItem = original;
        }
      }, failure);
      throw failure;
    }
    return { found: true };
  };
  present.push(item("e1"));
  await change(adapter);
  assert.equal(
    (await watches.pull({ since: cursor, timeoutMs: 20 })).timedOut,
    true,
    "no event and no fault: the reading failed",
  );

  broken = false;
  await change(adapter);
  assert.equal(sent.length, 2);
  const got = await watches.pull({ since: cursor, timeoutMs: 20 });
  assert.equal(got.event.handled, true);
});

test("on a page outside the pin an action sends nothing, and the item fires again once the tab is back", async (t) => {
  const present = [];
  const { adapter, watches, sent } = acting(() => present);
  t.after(() => watches.closeAll());
  const { cursor } = await armActing(watches);
  let outside = true;
  adapter.act = () =>
    outside
      ? {
          found: false,
          error:
            "the tab is outside the pages its watch is pinned to, so nothing is sent to it there",
        }
      : { found: true };
  present.push(item("e1"));
  await change(adapter);
  assert.equal(
    (await watches.pull({ since: cursor, timeoutMs: 20 })).timedOut,
    true,
  );
  assert.equal(watches.list().watches[0].stale, 1);

  outside = false;
  await change(adapter);
  assert.equal(sent.length, 2);
  assert.equal(
    (await watches.pull({ since: cursor, timeoutMs: 20 })).event.handled,
    true,
  );
});

test("an action refused as it is sent, the tab having left the pin, sends nothing and leaves the item new", async (t) => {
  const present = [];
  const { adapter, watches, sent } = acting(() => present);
  t.after(() => watches.closeAll());
  const { cursor } = await armActing(watches);
  let outside = true;
  adapter.act = () => {
    if (outside) {
      throw Object.assign(
        new Error(
          "the tab is outside the pages its watch is pinned to, so nothing is sent to it there",
        ),
        { code: "NOTHING_SENT" },
      );
    }
    return { found: true };
  };
  present.push(item("e1"));
  await change(adapter);
  // Not a fault and not an event: it is read again once the tab is back.
  assert.equal(
    (await watches.pull({ since: cursor, timeoutMs: 20 })).timedOut,
    true,
  );
  outside = false;
  await change(adapter);
  assert.equal(sent.length, 2);
  assert.equal(
    (await watches.pull({ since: cursor, timeoutMs: 20 })).event.handled,
    true,
  );
});

test("an action refused partway, the tab having left the pin, is a failure and is not sent again", async (t) => {
  const present = [];
  const { adapter, watches, sent } = acting(() => present);
  t.after(() => watches.closeAll());
  const { cursor } = await armActing(watches);
  // The press went out, and then its page moved on.
  adapter.act = () => {
    throw new Error(
      "the tab is outside the pages its watch is pinned to, so nothing is sent to it there",
    );
  };
  present.push(item("e1"));
  await change(adapter);
  const got = await watches.pull({ since: cursor, timeoutMs: 20 });
  assert.equal(got.event.fault.kind, "steps-failed");
  adapter.act = () => ({ found: true });
  await change(adapter);
  assert.equal(sent.length, 1);
});

test("an action the browser does not answer ends the watch", async (t) => {
  const present = [];
  const { adapter, watches } = acting(() => present, {
    limits: { actionMs: 30 },
  });
  t.after(() => watches.closeAll());
  const { cursor } = await armActing(watches);
  const [asked] = adapter.background;
  adapter.act = () => new Promise(() => {});
  present.push(item("e1"));
  adapter.signal();
  await sleep(80);

  const got = await watches.pull({ since: cursor, timeoutMs: 20 });
  assert.equal(got.event.ended, "readings");
  assert.match(got.event.error, /an action of a reaction was not answered/);
  // Whatever that action still does, nothing reaches the tab.
  assert.equal(asked.signal.aborted, true);
  assert.deepEqual(adapter.closed, ["own-1"]);
});

test("an action that went through is told even when the next one is never answered", async (t) => {
  const present = [];
  const { adapter, watches } = acting(() => present, {
    limits: { actionMs: 30 },
  });
  t.after(() => watches.closeAll());
  const { cursor } = await armActing(watches, {
    triggers: [
      {
        ...dismiss,
        steps: [
          { tool: "click", arguments: { selector: "text=Approve" } },
          { tool: "click", arguments: { selector: "text=Confirm" } },
        ],
      },
    ],
  });
  adapter.act = (name, args) =>
    args.selector.endsWith("Approve") ? { found: true } : new Promise(() => {});
  present.push(item("e1"));
  adapter.signal();
  await sleep(80);

  const first = await watches.pull({ since: cursor, timeoutMs: 20 });
  assert.equal(first.event.handled, true);
  const second = await watches.pull({ since: first.cursor, timeoutMs: 20 });
  assert.equal(second.event.ended, "readings");
});

test("a watch that ends in the middle of a reaction starts no further action", async (t) => {
  const present = [];
  const { adapter, watches, sent } = acting(() => present);
  t.after(() => watches.closeAll());
  await armActing(watches, {
    triggers: [
      {
        ...dismiss,
        steps: [
          { tool: "click", arguments: { selector: "text=Dismiss" } },
          { tool: "click", arguments: { selector: "text=Confirm" } },
        ],
      },
    ],
  });
  let signalSeen = null;
  adapter.act = async (name, args, options) => {
    signalSeen = options.signal;
    await watches.unwatchAndClose("inbox");
    return { found: true };
  };
  present.push(item("e1"), item("e2"));
  await change(adapter);
  assert.equal(signalSeen.aborted, true, "the action is told to stop too");
  assert.deepEqual(
    sent.map(({ selector }) => selector),
    ["ref=e1 >> text=Dismiss"],
  );
});

test("a trigger that is turned off is told even when the queue is full, and listed", async (t) => {
  const present = [];
  const { adapter, watches } = acting(() => present, {
    limits: { queueEvents: 2 },
  });
  t.after(() => watches.closeAll());
  const { cursor } = await armActing(watches, {
    triggers: [dismiss, { name: "rows", items: ".row" }],
  });
  // Two events fill the queue.
  let rowsNow = [item("r1"), item("r2")];
  const dialogsNow = [];
  present.length = 0;
  adapter.readTriggers = async (sessionId, triggers) => ({
    documentId: adapter.documentId,
    origin: adapter.origin,
    triggers: triggers.map(({ name }) => ({
      name,
      invalid: 0,
      items: name === "rows" ? rowsNow : dialogsNow,
    })),
  });
  await change(adapter);
  // Six dialogs at once turn the acting trigger off.
  dialogsNow.push(...[1, 2, 3, 4, 5, 6].map((n) => item(`d${n}`)));
  rowsNow = [...rowsNow, item("r3")];
  await change(adapter);

  const events = [];
  let since = cursor;
  for (;;) {
    const got = await watches.pull({ since, timeoutMs: 20 });
    if (got.timedOut) {
      break;
    }
    events.push(got.event);
    since = got.cursor;
  }
  assert.deepEqual(
    events.map((event) => event.fault?.kind ?? Object.keys(event)[2]),
    ["trigger", "trigger", "burst", "dropped"],
  );
  assert.deepEqual(watches.list().watches[0].off, ["dialogs"]);
});

test("an action whose selector quotes the words for a stale ref fails as any other, and is not sent again", async (t) => {
  const present = [];
  const { adapter, watches, sent } = acting(() => present);
  t.after(() => watches.closeAll());
  const quoting = {
    ...dismiss,
    steps: [
      { tool: "click", arguments: { selector: "text=Stale ref e1: gone" } },
    ],
  };
  const { cursor } = await armActing(watches, { triggers: [quoting] });
  adapter.act = () => {
    throw new Error(
      'The click on "ref=e1 >> text=Stale ref e1: gone" was sent, but the browser delivered no input events to the page',
    );
  };
  present.push(item("e1"));
  await change(adapter);
  const got = await watches.pull({ since: cursor, timeoutMs: 20 });
  assert.equal(got.event.fault.kind, "steps-failed");
  await change(adapter);
  assert.equal(sent.length, 1);
});

test("an item that is gone when its action looks for it is stale, and fires again when it is back", async (t) => {
  const present = [];
  const { adapter, watches, sent } = acting(() => present);
  t.after(() => watches.closeAll());
  const { cursor } = await armActing(watches);
  let gone = true;
  adapter.act = () =>
    gone
      ? {
          found: false,
          error:
            'Part "ref=e1" of the locator: Stale ref e1: its element left the document; call get_snapshot again',
        }
      : { found: true };
  present.push(item("e1"));
  await change(adapter);
  assert.equal(
    (await watches.pull({ since: cursor, timeoutMs: 20 })).timedOut,
    true,
  );
  gone = false;
  await change(adapter);
  assert.equal(sent.length, 2);
});

test("a single reading opens a tab of its own, keeps nothing, and leaves no watch", async (t) => {
  const adapter = tab((name) =>
    name === "rows" ? [item("e1"), item("e2")] : [],
  );
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  const own = {
    name: "inbox",
    tab: "own",
    url: "https://example.com/inbox",
    triggers: [rows, { name: "none", items: ".none" }],
  };

  const read = await watches.readOnce(own);
  await sleep(5);
  // With how many elements were read before where, and how many of them
  // each field read a value from.
  assert.deepEqual(read, {
    origin: "https://example.com",
    triggers: [
      {
        name: "rows",
        items: [
          { key: '["e1"]', fields: { text: "text of e1" } },
          { key: '["e2"]', fields: { text: "text of e2" } },
        ],
        read: 2,
        valuesRead: { text: 2 },
      },
      { name: "none", items: [], read: 0, valuesRead: { text: 0 } },
    ],
  });
  assert.deepEqual(adapter.pins, [
    { origin: "https://example.com", counts: true },
  ]);
  assert.deepEqual(adapter.closed, ["own-1"]);
  // No watch is left, no signal was installed, and the places are free.
  assert.deepEqual(watches.list(), { watches: [] });
  assert.equal(adapter.installed, 0);
  assert.equal(watches.liveCount(), 0);
  assert.equal(watches.ownTabCount(), 0);

  // It reads a tab of its own, and a name no watch has.
  await assert.rejects(
    watches.readOnce({
      name: "inbox",
      tab: "attached",
      triggers: [rows],
      sessionId: "session-1",
    }),
    /tab must be "own"/,
  );
  await watches.arm(own);
  await assert.rejects(watches.readOnce(own), /a watch named inbox exists/);

  // A tab that is elsewhere by the time it is read is not read.
  adapter.readTriggers = async () => ({
    origin: "https://example.com",
    outside: true,
    triggers: [],
  });
  await assert.rejects(
    watches.readOnce({ ...own, name: "other" }),
    /left https:\/\/example\.com before it was read/,
  );
  // One that left right after it answered is not taken either.
  adapter.readTriggers = async (sessionId, triggers) => {
    adapter.getPageState = async () => ({ url: "https://example.com/other" });
    return {
      origin: "https://example.com",
      triggers: triggers.map(({ name }) => ({ name, items: [item("e9")] })),
    };
  };
  await assert.rejects(
    watches.readOnce({
      ...own,
      name: "third",
      urlPrefix: "https://example.com/inbox",
    }),
    /left https:\/\/example\.com\/inbox while/,
  );
  await sleep(5);
  assert.deepEqual(adapter.closed, ["own-1", "own-3", "own-4"]);
});

// A watch whose caller keeps what it has seen (the watch command with
// "afterGap": "fire"). Ids are the keys with a mark, so that a test can
// tell them from keys.
const idOf = (ref) => `id:["${ref}"]`;
function remembering(parts = [{}]) {
  const memory = {
    entries: parts.map(({ here = [], gone = [], ...part }) => ({
      idOf: (key) => `id:${key}`,
      cap: 100,
      seen: new Map([
        ...gone.map((ref) => [idOf(ref), false]),
        ...here.map((ref) => [idOf(ref), true]),
      ]),
      resumed: here.length + gone.length > 0,
      runs: [],
      off: false,
      ...part,
    })),
    saves: 0,
    changes: 0,
    checkpoint: async () => {
      memory.saves += 1;
    },
    onChange: () => {
      memory.changes += 1;
    },
  };
  return memory;
}
const pullAll = async (watches, cursor) => {
  const events = [];
  let since = cursor;
  for (;;) {
    const got = await watches.pull({ since, timeoutMs: 30 });
    if (got.timedOut) {
      return { events, cursor: since };
    }
    events.push(got.event);
    since = got.cursor;
    if (got.event.ended !== undefined) {
      return { events, cursor: since };
    }
  }
};

test("a trigger that resumes fires nothing while arming, then what came while it was away", async (t) => {
  // Saved: e1 and e2 on the page, e0 gone. Now: e1, e0 back, e3 new.
  const present = [item("e1"), item("e0"), item("e3")];
  const adapter = tab(() => present);
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  const memory = remembering([{ here: ["e1", "e2"], gone: ["e0"] }]);

  const armed = await watches.arm(
    {
      name: "inbox",
      tab: "attached",
      triggers: [rows],
      sessionId: "session-1",
    },
    { memory },
  );
  // Armed, and nothing has fired or been taken as seen for it.
  assert.deepEqual(memory.snapshot(), [
    {
      name: "rows",
      here: [idOf("e2"), idOf("e1")],
      gone: [idOf("e0")],
      acted: [],
      runs: [],
      off: false,
    },
  ]);

  await sleep(40);
  const { events, cursor } = await pullAll(watches, armed.cursor);
  assert.deepEqual(
    events.map(({ trigger, fields, late }) => ({ trigger, fields, late })),
    [
      { trigger: "rows", fields: { text: "text of e0" }, late: true },
      { trigger: "rows", fields: { text: "text of e3" }, late: true },
    ],
  );
  // What was taken is kept as seen; e2, which left while nobody looked,
  // stays as it was saved until this tab has seen it.
  watches.acknowledged(cursor);
  assert.deepEqual(memory.snapshot()[0], {
    name: "rows",
    here: [idOf("e2"), idOf("e1"), idOf("e0"), idOf("e3")],
    gone: [],
    acted: [],
    runs: [],
    off: false,
  });

  // After the late reading the usual rules hold, and nothing is late.
  present.push(item("e4"));
  await change(adapter);
  const next = await watches.pull({ since: cursor, timeoutMs: 30 });
  assert.equal(next.event.late, undefined);
  assert.deepEqual(next.event.fields, { text: "text of e4" });
  assert.ok(memory.changes > 0);
});

test("a report nobody has taken is not kept as seen, and one that was dropped is", async (t) => {
  const present = [item("e1")];
  const adapter = tab(() => present);
  const watches = registry(adapter, { queueEvents: 2 });
  t.after(() => watches.closeAll());
  const memory = remembering([{}]);
  const armed = await watches.arm(
    {
      name: "inbox",
      tab: "attached",
      triggers: [rows],
      sessionId: "session-1",
    },
    { memory },
  );
  // Not resumed: what is there is the baseline, as without memory.
  assert.deepEqual(memory.snapshot()[0].here, [idOf("e1")]);

  present.push(item("e2"), item("e3"), item("e4"));
  await change(adapter);
  // e2 and e3 wait in the queue; e4 did not fit and is counted as dropped.
  assert.deepEqual(memory.snapshot()[0].here, [idOf("e1"), idOf("e4")]);
  const first = await watches.pull({ since: armed.cursor, timeoutMs: 30 });
  assert.deepEqual(first.event.fields, { text: "text of e2" });
  // Returned by a pull is not taken yet.
  assert.deepEqual(memory.snapshot()[0].here, [idOf("e1"), idOf("e4")]);
  const changes = memory.changes;
  watches.acknowledged(first.cursor);
  assert.deepEqual(memory.snapshot()[0].here, [
    idOf("e1"),
    idOf("e2"),
    idOf("e4"),
  ]);
  assert.equal(memory.changes, changes + 1);

  // The watch ends with e3 untaken: it is still not kept, so it fires
  // again for whoever resumes from this.
  watches.unwatch("inbox");
  assert.deepEqual(memory.snapshot()[0].here, [
    idOf("e1"),
    idOf("e2"),
    idOf("e4"),
  ]);
});

test("an item is not kept as seen while it is still being reacted to", async (t) => {
  const present = [];
  const adapter = tab(() => present);
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  const memory = remembering([{}]);
  // What would be saved if a save ran while the item is looked at again,
  // before its report is queued.
  const during = [];
  const readItem = adapter.readTriggerItem;
  adapter.readTriggerItem = async (...args) => {
    during.push(memory.snapshot()[0].here);
    return readItem(...args);
  };
  const armed = await watches.arm(
    {
      name: "inbox",
      tab: "attached",
      triggers: [rows],
      sessionId: "session-1",
    },
    { memory },
  );
  present.push(item("e1"));
  await change(adapter);
  assert.deepEqual(during, [[]]);
  // Queued, and still not kept until it is taken.
  assert.deepEqual(memory.snapshot()[0].here, []);
  const got = await watches.pull({ since: armed.cursor, timeoutMs: 30 });
  watches.acknowledged(got.cursor);
  assert.deepEqual(memory.snapshot()[0].here, [idOf("e1")]);
});

test("many items after a gap are a late burst: told, taken as seen, and the trigger stays on", async (t) => {
  const present = Array.from({ length: 22 }, (unused, index) =>
    item(`e${index}`),
  );
  const adapter = tab(() => present);
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  const memory = remembering([{ here: ["e0"] }]);
  const armed = await watches.arm(
    {
      name: "inbox",
      tab: "attached",
      triggers: [rows],
      sessionId: "session-1",
    },
    { memory },
  );
  await sleep(40);
  const late = await pullAll(watches, armed.cursor);
  assert.deepEqual(
    late.events.map(({ fault }) => fault),
    [{ trigger: "rows", kind: "late-burst", dropped: 21 }],
  );
  assert.equal(memory.snapshot()[0].here.length, 22);
  assert.equal(memory.snapshot()[0].off, false);
  assert.deepEqual(watches.list().watches[0].off, undefined);

  present.push(item("new"));
  await change(adapter);
  const next = await watches.pull({ since: late.cursor, timeoutMs: 30 });
  assert.deepEqual(next.event.fields, { text: "text of new" });

  // Twenty are taken, each marked late.
  const twenty = Array.from({ length: 21 }, (unused, index) =>
    item(`f${index}`),
  );
  const other = tab(() => twenty);
  const more = registry(other);
  t.after(() => more.closeAll());
  const again = await more.arm(
    {
      name: "inbox",
      tab: "attached",
      triggers: [rows],
      sessionId: "session-1",
    },
    { memory: remembering([{ here: ["f0"] }]) },
  );
  await sleep(60);
  const all = await pullAll(more, again.cursor);
  assert.equal(all.events.length, 20);
  assert.ok(all.events.every((event) => event.late === true));
});

test("a trigger with steps takes five late items, and writes each down before it acts", async (t) => {
  const present = Array.from({ length: 4 }, (unused, index) =>
    item(`d${index}`),
  );
  const { adapter, watches, sent } = acting(() => present);
  t.after(() => watches.closeAll());
  const memory = remembering([{ here: ["d0"] }]);
  const order = [];
  memory.checkpoint = async () => {
    order.push(`save with ${memory.snapshot()[0].here.length} seen`);
  };
  adapter.act = async () => {
    order.push("click");
    return { found: true };
  };
  const armed = await armActing(watches, {}, { memory });
  // Nothing was acted on while arming.
  assert.deepEqual(sent, []);
  await sleep(60);
  const late = await pullAll(watches, armed.cursor);
  assert.deepEqual(
    late.events.map(({ handled, late: wasLate }) => ({ handled, wasLate })),
    Array(3).fill({ handled: true, wasLate: true }),
  );
  // Each key was among the seen ones when its save ran, before its click.
  assert.deepEqual(order, [
    "save with 2 seen",
    "click",
    "save with 3 seen",
    "click",
    "save with 4 seen",
    "click",
  ]);
  assert.equal(memory.snapshot()[0].runs.length, 3);

  // Six at once after a gap are a late burst for a trigger with steps.
  const six = Array.from({ length: 7 }, (unused, index) => item(`g${index}`));
  const second = acting(() => six);
  t.after(() => second.watches.closeAll());
  const again = await armActing(
    second.watches,
    {},
    { memory: remembering([{ here: ["g0"] }]) },
  );
  await sleep(60);
  const burst = await pullAll(second.watches, again.cursor);
  assert.deepEqual(
    burst.events.map(({ fault }) => fault),
    [{ trigger: "dialogs", kind: "late-burst", dropped: 6 }],
  );
  assert.deepEqual(second.sent, []);
});

test("a key that could not be written down is not acted on", async (t) => {
  const present = [];
  const { adapter, watches, sent } = acting(() => present);
  t.after(() => watches.closeAll());
  const memory = remembering([{}]);
  memory.checkpoint = async () => {
    throw new Error("disk full");
  };
  const armed = await armActing(watches, {}, { memory });
  present.push(item("d1"));
  await change(adapter);
  assert.deepEqual(sent, []);
  // The reading failed there, and the item is new again.
  assert.deepEqual(memory.snapshot()[0].here, []);
  assert.deepEqual(await watches.pull({ since: armed.cursor, timeoutMs: 30 }), {
    name: "inbox",
    timedOut: true,
    cursor: armed.cursor,
    queued: 0,
  });
});

test("memory keeps so many keys, letting go of the ones seen longest ago", async (t) => {
  let present = [item("e1"), item("e2"), item("e3")];
  const adapter = tab(() => present);
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  const memory = remembering([{ cap: 4 }]);
  await watches.arm(
    {
      name: "inbox",
      tab: "attached",
      triggers: [rows],
      sessionId: "session-1",
    },
    { memory },
  );
  // e1 goes; e4 and e5 come: five keys, of which the latest reading
  // returned four, so the one that is gone is let go.
  present = [item("e2"), item("e3"), item("e4"), item("e5")];
  await change(adapter);
  const kept = memory.snapshot()[0];
  assert.deepEqual([...kept.here, ...kept.gone].sort(), [
    idOf("e2"),
    idOf("e3"),
  ]);
  // (e4 and e5 wait in the queue, untaken.)
  assert.equal(watches.list().watches[0].queued, 2);

  // More on the page than it keeps: none that the reading returned goes.
  present = Array.from({ length: 6 }, (unused, index) => item(`h${index}`));
  adapter.documentId = "doc-2";
  const memoryTwo = remembering([{ cap: 4 }]);
  const second = registry(adapter);
  t.after(() => second.closeAll());
  await second.arm(
    { name: "big", tab: "attached", triggers: [rows], sessionId: "session-1" },
    { memory: memoryTwo },
  );
  assert.equal(memoryTwo.snapshot()[0].here.length, 6);
});

test("a trigger's guards go on from what memory carries", async (t) => {
  const present = [item("d1")];
  const { adapter, watches, sent } = acting(() => present);
  t.after(() => watches.closeAll());
  // Ten runs in the last minutes already, and a second trigger that was
  // turned off.
  const runs = Array(10).fill(Date.now() - 1000);
  const memory = remembering([
    { runs, here: ["d0"] },
    { off: true, here: ["x"] },
  ]);
  const armed = await armActing(
    watches,
    { triggers: [dismiss, { name: "other", items: ".other" }] },
    { memory },
  );
  await sleep(60);
  const { events } = await pullAll(watches, armed.cursor);
  // The eleventh run is refused. The trigger that was off stayed off and
  // was not read, so with that every trigger is off and the watch ends.
  assert.deepEqual(
    events.map(({ fault, ended }) => fault?.kind ?? ended),
    ["max-runs", "faults"],
  );
  assert.deepEqual(sent, []);
  assert.deepEqual(adapter.readNames.at(-1), ["dialogs"]);
});

test("a key that is back is kept as gone until its report is told, and that is written down first", async (t) => {
  let present = [item("e1")];
  const adapter = tab(() => present);
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  const memory = remembering([{ here: ["e1"] }]);
  const checkpoints = [];
  memory.checkpoint = async () => {
    const { here, gone } = memory.snapshot()[0];
    checkpoints.push({ here, gone });
  };
  const armed = await watches.arm(
    {
      name: "inbox",
      tab: "attached",
      triggers: [rows],
      sessionId: "session-1",
    },
    { memory },
  );
  await sleep(40);
  present = [];
  await change(adapter);
  assert.deepEqual(checkpoints, []);
  // Back: before its report is queued, what is kept says it was gone.
  present = [item("e1")];
  await change(adapter);
  assert.deepEqual(checkpoints, [{ here: [], gone: [idOf("e1")] }]);
  const got = await watches.pull({ since: armed.cursor, timeoutMs: 30 });
  assert.deepEqual(got.event.fields, { text: "text of e1" });
  // Untaken, it is in neither list; taken, it is there again.
  assert.deepEqual(memory.snapshot()[0].here, []);
  assert.deepEqual(memory.snapshot()[0].gone, []);
  watches.acknowledged(got.cursor);
  assert.deepEqual(memory.snapshot()[0].here, [idOf("e1")]);
});

test("a key a reaction is about to act on is kept, even while an older report of it waits", async (t) => {
  let present = [];
  const { adapter, watches, sent } = acting(() => present);
  t.after(() => watches.closeAll());
  // Reports the item while its text asks for that, and clicks otherwise.
  let reporting = true;
  const readItem = adapter.readTriggerItem;
  adapter.readTriggerItem = async (sessionId, ref, query) => ({
    ...(await readItem(sessionId, ref, query)),
    matched: reporting,
  });
  const memory = remembering([{}]);
  const atAction = [];
  memory.checkpoint = async () => {
    atAction.push(memory.snapshot()[0].here);
  };
  const armed = await armActing(
    watches,
    {
      triggers: [
        {
          ...dismiss,
          steps: [
            {
              tool: "if",
              arguments: {
                condition: { textIncludes: "report" },
                then: [{ tool: "return", arguments: {} }],
                else: dismiss.steps,
              },
            },
          ],
        },
      ],
    },
    { memory },
  );
  present = [item("d1")];
  await change(adapter);
  // Reported, and nobody has taken the report.
  assert.equal(watches.list().watches[0].queued, 1);
  assert.deepEqual(memory.snapshot()[0].here, []);

  present = [];
  await change(adapter);
  reporting = false;
  present = [item("d1")];
  await change(adapter);
  assert.equal(sent.length, 1);
  // Written down before the click, although the older report waits: a
  // watcher that dies now must not click it again.
  assert.deepEqual(atAction.at(-1), [idOf("d1")]);
  assert.deepEqual(memory.snapshot()[0].here, [idOf("d1")]);
  assert.equal(armed.reactions, "act");
});

test("a key whose first action was under way when the watch ended is kept as seen", async (t) => {
  const present = [];
  const { adapter, watches } = acting(() => present);
  t.after(() => watches.closeAll());
  const memory = remembering([{}]);
  // The click is handed to the browser and never answered; the watch
  // ends, and the browser connection going away fails the call.
  let fail;
  adapter.act = () =>
    new Promise((resolve, reject) => {
      fail = reject;
    });
  await armActing(watches, {}, { memory });
  present.push(item("d1"));
  await change(adapter);
  assert.equal(typeof fail, "function");
  assert.deepEqual(memory.snapshot()[0].here, [idOf("d1")]);

  watches.unwatch("inbox");
  fail(new Error("the browser connection closed"));
  await sleep(20);
  // Its input may have been sent: a watcher started from this must not
  // click it again.
  assert.deepEqual(memory.snapshot()[0].here, [idOf("d1")]);
});

test("a key that was acted on and is seen to be gone is kept as gone, so its return is new", async (t) => {
  let present = [item("d1")];
  const { adapter, watches, sent } = acting(() => []);
  t.after(() => watches.closeAll());
  const memory = remembering([{}]);
  await armActing(watches, {}, { memory });
  adapter.readTriggers = async (sessionId, triggers) => ({
    documentId: "doc-1",
    origin: adapter.origin,
    triggers: triggers.map(({ name }) => ({
      name,
      invalid: 0,
      items: present,
    })),
  });
  await change(adapter);
  assert.equal(sent.length, 1);
  assert.deepEqual(memory.snapshot()[0].here, [idOf("d1")]);
  present = [];
  await change(adapter);
  const { here, gone } = memory.snapshot()[0];
  assert.deepEqual({ here, gone }, { here: [], gone: [idOf("d1")] });

  // The same for a trigger that never fires twice: what is kept says
  // that the item is gone, whatever was done to it.
  let shown = [item("n1")];
  const never = acting(() => shown);
  t.after(() => never.watches.closeAll());
  const kept = remembering([{}]);
  await armActing(
    never.watches,
    { triggers: [{ ...dismiss, refire: "never", existing: "baseline" }] },
    { memory: kept },
  );
  shown = [item("n1"), item("n2")];
  await change(never.adapter);
  assert.equal(never.sent.length, 1);
  shown = [item("n1")];
  await change(never.adapter);
  assert.deepEqual(kept.snapshot()[0].here, [idOf("n1")]);
  assert.deepEqual(kept.snapshot()[0].gone, [idOf("n2")]);
});

// A watch that acts on a tab the caller attached: the fake browser says
// where the tab is and agrees to treat it as focused, and each tool notes
// who it ran as.
function actingAttached(items, { limits = {}, allowAttached = true } = {}) {
  const adapter = tab(items);
  adapter.address = "https://example.com/inbox?folder=1#top";
  adapter.tabAddress = () => adapter.address;
  adapter.focused = 0;
  adapter.treatAsFocused = async () => {
    adapter.focused += 1;
    return true;
  };
  adapter.confirm = "accept";
  adapter.dismissConfirms = () => {
    const before = adapter.confirm;
    adapter.confirm = "dismiss";
    return () => {
      adapter.confirm = before;
    };
  };
  const sent = [];
  const tool = (name) => [
    name,
    {
      definition: { name, inputSchema: { type: "object" } },
      handler: async (args, options) => {
        const as = currentReaction();
        sent.push({ tool: name, selector: args.selector, as });
        return adapter.act ? adapter.act(name, args, options) : { found: true };
      },
    },
  ];
  const turns = new TabTurns();
  const watches = new WatchRegistry({
    browserAdapter: adapter,
    getTools: () => new Map(["click", "hover", "type", "select"].map(tool)),
    limits: { ...QUICK, ...limits },
    allowReactions: true,
    allowAttachedReactions: allowAttached,
    turns,
  });
  return { adapter, watches, sent, turns };
}
const armAttached = (watches, extra = {}, options) =>
  watches.arm(
    {
      name: "inbox",
      tab: "attached",
      sessionId: "session-1",
      reactions: "act",
      triggers: [dismiss],
      ...extra,
    },
    options,
  );
// A promise the test settles itself.
function latch() {
  let open;
  const promise = new Promise((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

test("a watch acts on an attached tab only where the owner allows that too, one watch per tab, on an http page", async (t) => {
  const own = actingAttached(() => [], { allowAttached: false });
  t.after(() => own.watches.closeAll());
  await assert.rejects(
    armAttached(own.watches),
    /needs tab: "own" here.*a tab you attached, which may be one that is in use.*MCP_BROWSER_ENABLE_WATCH_REACTIONS=attached/,
  );
  // With nothing allowed at all, the value to set is still that one.
  const none = new WatchRegistry({
    browserAdapter: own.adapter,
    getTools: () => new Map(),
    limits: QUICK,
  });
  t.after(() => none.closeAll());
  await assert.rejects(
    armAttached(none),
    /MCP_BROWSER_ENABLE_WATCH_REACTIONS=attached/,
  );
  assert.equal(own.adapter.focused, 0);
  assert.equal(own.adapter.confirm, "accept");

  const { adapter, watches } = actingAttached(() => []);
  t.after(() => watches.closeAll());
  await assert.rejects(
    armAttached(watches, { triggers: [{ ...dismiss, existing: "fire" }] }),
    /existing cannot be "fire" for a trigger whose steps act/,
  );
  await assert.rejects(
    armAttached(watches, { sessionId: "session-9" }),
    /no attached tab has the session session-9/,
  );
  for (const address of [
    "chrome://settings/",
    "about:blank",
    "chrome-extension://abc/page.html",
    null,
    undefined,
  ]) {
    adapter.address = address;
    await assert.rejects(
      armAttached(watches),
      /needs Chrome or Edge, and a tab on an http: or https: page/,
      String(address),
    );
  }
  adapter.address = `https://example.com/${"a".repeat(2000)}?q=1`;
  await assert.rejects(
    armAttached(watches),
    /the tab's address is longer than urlPrefix may be/,
  );
  adapter.address = "https://example.com/inbox?folder=1#top";
  await assert.rejects(
    armAttached(watches, { urlPrefix: "https://example.com/settings" }),
    /the tab is outside urlPrefix/,
  );
  adapter.treatAsFocused = async () => false;
  await assert.rejects(
    armAttached(watches),
    /cannot act on a tab in the background/,
  );
  adapter.treatAsFocused = async () => true;
  // Every refusal gave the tab's place back, and touched no dialog answer.
  assert.equal(watches.actingTabs.size, 0);
  assert.equal(adapter.confirm, "accept");

  const armed = await armAttached(watches);
  assert.equal(armed.armed, true);
  await assert.rejects(
    armAttached(watches, { name: "second" }),
    /watch inbox already acts on that tab; one watch that acts per tab/,
  );
  // The same call again is the same watch, wherever the tab has gone.
  adapter.address = "https://example.com/elsewhere";
  const again = await armAttached(watches);
  assert.equal(again.already, true);
  // A watch that only reads is not counted.
  const reading = await arm(watches, { name: "reader" });
  assert.equal(reading.armed, true);
  await watches.unwatch("inbox");
  assert.equal(watches.actingTabs.size, 0);
  adapter.address = "https://example.com/inbox";
  assert.equal((await armAttached(watches, { name: "second" })).armed, true);
});

test("a watch that acts on an attached tab is pinned to the path the browser says the tab is on, and dismisses confirms while it lives", async (t) => {
  const { adapter, watches } = actingAttached(() => []);
  t.after(() => watches.closeAll());
  const order = [];
  const treatAsFocused = adapter.treatAsFocused;
  adapter.treatAsFocused = async (...args) => {
    order.push("focused");
    return treatAsFocused(...args);
  };
  const dismissConfirms = adapter.dismissConfirms;
  adapter.dismissConfirms = (...args) => {
    order.push("confirms");
    return dismissConfirms(...args);
  };
  const readTriggers = adapter.readTriggers;
  adapter.readTriggers = async (...args) => {
    order.push("reading");
    return readTriggers(...args);
  };

  const armed = await armAttached(watches);
  assert.equal(armed.reactions, "act");
  // Without its query and fragment.
  assert.equal(armed.urlPrefix, "https://example.com/inbox");
  // The watch has no session of its own: the caller's is its handle.
  assert.equal(armed.sessionId, "session-1");
  // Focused before the page is read; the confirms last, when the watch
  // goes live.
  assert.deepEqual(order, ["focused", "reading", "confirms"]);
  assert.deepEqual(adapter.pins.at(-1), {
    origin: "https://example.com",
    urlPrefix: "https://example.com/inbox",
  });
  const [listed] = watches.list().watches;
  assert.equal(listed.reactions, "act");
  assert.equal(listed.urlPrefix, "https://example.com/inbox");
  assert.equal(adapter.confirm, "dismiss");
  await watches.unwatch("inbox");
  assert.equal(adapter.confirm, "accept");

  // A urlPrefix that was given is the pin.
  const wide = await armAttached(watches, {
    name: "wide",
    urlPrefix: "https://example.com/",
  });
  assert.equal(wide.urlPrefix, "https://example.com/");
});

test("an arming that is cancelled or fails after the tab's place was taken gives it back and leaves the confirms alone", async (t) => {
  const { adapter, watches } = actingAttached(() => []);
  t.after(() => watches.closeAll());
  const held = latch();
  adapter.treatAsFocused = async () => {
    await held.promise;
    return true;
  };
  const cancel = new AbortController();
  const arming = armAttached(watches, {}, { signal: cancel.signal });
  await sleep(10);
  // Its place is taken while it is being armed.
  await assert.rejects(
    armAttached(watches, { name: "second" }),
    /watch inbox already acts on that tab/,
  );
  cancel.abort();
  await assert.rejects(arming);
  held.open();
  assert.equal(watches.actingTabs.size, 0);
  assert.equal(adapter.confirm, "accept");
});

test("a reaction on an attached tab acts between calls, as itself, and never during one", async (t) => {
  const present = [];
  const { adapter, watches, sent, turns } = actingAttached(() => present);
  t.after(() => watches.closeAll());
  const { cursor } = await armAttached(watches);

  // A call is on the tab: the reaction waits for it.
  const call = latch();
  const calling = turns.runCall(async () => {
    assert.equal(turns.enter("tab-1"), null);
    await call.promise;
  });
  present.push(item("e1", { text: "Session expires soon" }));
  await change(adapter);
  await sleep(40);
  assert.deepEqual(sent, []);
  call.open();
  await calling;
  await sleep(40);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].selector, "ref=e1 >> text=Dismiss");
  // It ran as the reaction, held to the watch's pin; and now that its
  // turn is over, its leave is taken away.
  assert.deepEqual(sent[0].as.pin, {
    origin: "https://example.com",
    urlPrefix: "https://example.com/inbox",
  });
  assert.equal(sent[0].as.revoked, true);
  const got = await watches.pull({ since: cursor, timeoutMs: 20 });
  assert.equal(got.event.handled, true);
  assert.equal(turns.tabs.size, 0);
});

test("a call that comes to the tab while a reaction acts waits for the reaction", async (t) => {
  const present = [];
  const { adapter, watches, turns } = actingAttached(() => present);
  t.after(() => watches.closeAll());
  await armAttached(watches);
  const acting = latch();
  let revokedWhileActing = null;
  adapter.act = async () => {
    revokedWhileActing = currentReaction().revoked;
    await acting.promise;
    return { found: true };
  };
  present.push(item("e1"));
  await change(adapter);
  assert.equal(revokedWhileActing, false);
  const order = [];
  const calling = turns.runCall(async () => {
    await turns.enter("tab-1");
    order.push("call");
  });
  await sleep(40);
  assert.deepEqual(order, []);
  acting.open();
  await calling;
  assert.deepEqual(order, ["call"]);
});

test("a reaction that is not over in its time ends the watch, loses its leave, and lets the call go on", async (t) => {
  const present = [];
  const { adapter, watches, turns } = actingAttached(() => present, {
    limits: { turnMs: 60 },
  });
  t.after(() => watches.closeAll());
  const { cursor } = await armAttached(watches);
  let as = null;
  let left = null;
  adapter.act = async () => {
    as = currentReaction();
    left = as.expiresAt - performance.now();
    // The browser never answers.
    await new Promise(() => {});
  };
  present.push(item("e1"));
  await change(adapter);
  const startedAt = Date.now();
  await turns.runCall(() => turns.enter("tab-1"));
  assert.ok(Date.now() - startedAt < 500, "the call did not wait for ever");
  assert.equal(as.revoked, true);
  // Its leave carries the time the turn may last, the registry's own:
  // what is left of 60 ms when its first action starts.
  assert.ok(left > 0 && left <= 60, `left ${left}`);
  const got = await watches.pull({ since: cursor, timeoutMs: 200 });
  assert.equal(got.event.ended, "readings");
  assert.equal(watches.actingTabs.size, 0);
  assert.equal(adapter.confirm, "accept");
});

test("an item that changed while its reaction waited for the tab is not acted on, and a watch that ends stops waiting", async (t) => {
  const present = [];
  const { adapter, watches, sent, turns } = actingAttached(() => present);
  t.after(() => watches.closeAll());
  await armAttached(watches);
  const call = latch();
  const calling = turns.runCall(async () => {
    turns.enter("tab-1");
    await call.promise;
  });
  present.push(item("e1"));
  await change(adapter);
  // Gone by the time the call is over.
  adapter.readTriggerItem = async () => ({ found: false });
  call.open();
  await calling;
  await sleep(40);
  assert.deepEqual(sent, []);
  assert.equal(turns.tabs.size, 0);

  // Back, and waiting again behind another call when the watch is ended.
  adapter.readTriggerItem = async (sessionId, ref) => ({
    found: true,
    documentId: adapter.documentId,
    passes: true,
    matched: true,
    key: `["${ref}"]`,
    fields: { text: `text of ${ref}` },
  });
  const second = latch();
  const again = turns.runCall(async () => {
    turns.enter("tab-1");
    await second.promise;
  });
  await change(adapter);
  await sleep(20);
  await watches.unwatch("inbox");
  second.open();
  await again;
  await sleep(40);
  assert.deepEqual(sent, []);
  assert.equal(turns.tabs.size, 0);
});

test("a reaction has its time for all of it, its readings included, and gives the tab back at once when its watch ends", async (t) => {
  const present = [];
  const read = {
    ...dismiss,
    steps: [
      ...dismiss.steps,
      { tool: "return", arguments: { read: { text: {} } } },
    ],
  };
  const slow = actingAttached(() => present, { limits: { turnMs: 80 } });
  t.after(() => slow.watches.closeAll());
  const { cursor } = await armAttached(slow.watches, { triggers: [read] });
  // The click is answered at once; the reading after it never is.
  let clicked = false;
  slow.adapter.act = async () => {
    clicked = true;
    return { found: true };
  };
  const readTriggerItem = slow.adapter.readTriggerItem;
  slow.adapter.readTriggerItem = async (...args) =>
    clicked ? new Promise(() => {}) : readTriggerItem(...args);
  present.push(item("e1"));
  await change(slow.adapter);
  const startedAt = Date.now();
  await slow.turns.runCall(() => slow.turns.enter("tab-1"));
  assert.ok(Date.now() - startedAt < 1000, "the call waited the turn's time");
  // It acted, and was then not over in time: told as handled, and the
  // watch ends.
  const first = await slow.watches.pull({ since: cursor, timeoutMs: 200 });
  assert.equal(first.event.handled, true);
  const last = await slow.watches.pull({
    since: first.cursor,
    timeoutMs: 200,
  });
  assert.equal(last.event.ended, "readings");

  // A watch that is ended while its reaction's action is not answered.
  const hung = actingAttached(() => present);
  t.after(() => hung.watches.closeAll());
  await armAttached(hung.watches);
  let as = null;
  hung.adapter.act = async () => {
    as = currentReaction();
    await new Promise(() => {});
  };
  present.push(item("e2"));
  await change(hung.adapter);
  assert.notEqual(as, null);
  await hung.watches.unwatch("inbox");
  const waitedFrom = Date.now();
  await hung.turns.runCall(() => hung.turns.enter("tab-1"));
  assert.ok(Date.now() - waitedFrom < 500, "the tab was given back at once");
  assert.equal(as.revoked, true);
});

test("arming a watch on an attached tab is a call on the tab, whether the watch acts or only reads", async (t) => {
  const { adapter, watches, turns } = actingAttached(() => []);
  t.after(() => watches.closeAll());
  // A reaction of some watch has the tab.
  const turn = await turns.take("tab-1");
  let armed = false;
  const arming = turns
    .runCall(() => arm(watches, { name: "reader" }))
    .then(() => {
      armed = true;
    });
  await sleep(40);
  assert.equal(armed, false);
  assert.equal(adapter.readings, 0);
  turn.release();
  await arming;
  assert.equal(armed, true);
});

test("a reaction whose time was found to be up where its input was about to be sent ends the watch all the same", async (t) => {
  const present = [];
  const { adapter, watches } = actingAttached(() => present, {
    limits: { turnMs: 40 },
  });
  t.after(() => watches.closeAll());
  const { cursor } = await armAttached(watches);
  adapter.act = async () => {
    // The browser's answer is handled after the turn's time is up and
    // before the timer that would end the turn has run: the send that
    // follows finds the leave gone, and the action fails like any other.
    const until = Date.now() + 120;
    while (Date.now() < until) {
      // Holds the event loop, so that the timer cannot run first.
    }
    throw new Error("nothing more is sent for this reaction");
  };
  present.push(item("e1"));
  await change(adapter);
  const got = await watches.pull({ since: cursor, timeoutMs: 300 });
  // Not a failed step of a watch that goes on.
  assert.equal(got.event.fault, undefined, JSON.stringify(got.event));
  assert.equal(got.event.ended, "readings");
});

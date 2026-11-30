import test from "node:test";

import assert from "node:assert/strict";

import { loadConfig } from "./config.mjs";
import { McpBrowserDevToolsServer } from "./mcp-server.mjs";
import { callTool, createFakeManager } from "./mcp-test-support.mjs";
import { WatchRegistry } from "./watches.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const item = (ref, fields = { text: `text of ${ref}` }) => ({
  ref,
  key: `["${ref}"]`,
  fields,
});

// A fake tab: items(name, reading) says what each trigger sees at each
// reading, counted from 1. signal() is what the browser calls when the
// page changed.
function tab(items) {
  const adapter = createFakeManager();
  Object.assign(adapter, {
    readings: 0,
    origin: "https://example.com",
    documentId: "doc-1",
    installed: 0,
    removed: 0,
    signal: () => {},
  });
  adapter.readTriggers = async (sessionId, triggers) => {
    adapter.readings += 1;
    const reading = adapter.readings;
    return {
      documentId: adapter.documentId,
      origin: adapter.origin,
      triggers: triggers.map(({ name }) => ({
        name,
        invalid: 0,
        items: items(name, reading) ?? [],
      })),
    };
  };
  adapter.readTriggerItem = async (sessionId, ref) => ({
    found: true,
    documentId: adapter.documentId,
    passes: true,
    matched: true,
    key: `["${ref}"]`,
    fields: { text: `text of ${ref}` },
  });
  adapter.getPageState = async () => ({ url: `${adapter.origin}/inbox` });
  adapter.watchChanges = async (sessionId, onChange) => {
    adapter.installed += 1;
    adapter.signal = onChange;
    return {
      stop: async () => {
        adapter.removed += 1;
      },
    };
  };
  return adapter;
}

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
    /tab "own" .* is not in this beta/,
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
    /may use only if and return; steps that act on the page \(click\)/,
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

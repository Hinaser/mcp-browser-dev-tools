import test from "node:test";

import assert from "node:assert/strict";

import { loadConfig } from "./config.mjs";
import { McpBrowserDevToolsServer } from "./mcp-server.mjs";
import { callTool } from "./mcp-test-support.mjs";
import { item, tab } from "./watch-test-support.mjs";
import { WatchRegistry } from "./watches.mjs";

// A watch armed through the watch tool is a wait for one thing: the
// reading that reports its first item is its last. once: false makes it a
// stream, which is what the registry gives a caller that says nothing
// (the watch command, whose --once is its own).

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const QUICK = {
  minGapMs: 5,
  heartbeatMs: 60_000,
  pollMs: 20,
  idleMs: 60_000,
  endedKeepMs: 60_000,
  signalRenewMs: 60_000,
};
const registry = (adapter) =>
  new WatchRegistry({
    browserAdapter: adapter,
    getTools: () => new Map(),
    limits: QUICK,
  });
const rows = { name: "rows", items: ".row" };
const arm = (watches, extra = {}) =>
  watches.arm({
    name: "inbox",
    tab: "attached",
    triggers: [rows],
    sessionId: "session-1",
    ...extra,
  });
const change = async (adapter) => {
  adapter.signal();
  await sleep(30);
};

test("a watch that its first item uses up ends with the reading that reports one", async (t) => {
  const present = [item("e1")];
  const adapter = tab(() => present);
  const watches = registry(adapter);
  t.after(() => watches.closeAll());

  const armed = await arm(watches, { once: true });
  assert.equal(armed.armed, true);
  assert.equal(armed.once, true);
  // The baseline is not its item: it waits.
  assert.equal(
    (await watches.pull({ since: armed.cursor, timeoutMs: 30 })).timedOut,
    true,
  );
  assert.equal(watches.list().watches[0].state, "watching");
  assert.equal(watches.list().watches[0].once, true);

  // Two items in one reading: both are reported, and the watch is over.
  present.push(item("e2"), item("e3"));
  await change(adapter);
  const readings = adapter.readings;
  const first = await watches.pull({ since: armed.cursor, timeoutMs: 30 });
  assert.equal(first.event.trigger, "rows");
  assert.equal(first.event.fields.text, "text of e2");
  // It says so with the event, before the ended event is pulled.
  assert.equal(first.watching, false);
  assert.equal(first.queued, 2);
  const second = await watches.pull({ since: first.cursor, timeoutMs: 30 });
  assert.equal(second.event.fields.text, "text of e3");
  const last = await watches.pull({ since: second.cursor, timeoutMs: 30 });
  assert.deepEqual(
    { ended: last.event.ended, watching: last.watching, queued: last.queued },
    { ended: "once", watching: false, queued: 0 },
  );
  assert.equal(watches.list().watches[0].state, "ended");

  // Nothing is read after it, whatever the page does.
  present.push(item("e4"));
  await change(adapter);
  assert.equal(adapter.readings, readings);
  assert.equal(adapter.removed, 1, "the page signal is taken out");
  // Its ended event acknowledged, nothing is left of it.
  await assert.rejects(
    watches.pull({ since: last.cursor, timeoutMs: 30 }),
    /watch inbox has ended/,
  );
  assert.deepEqual(watches.list().watches, []);
});

test("an event a waiting pull gets from a watch that is used up says the watch is over", async (t) => {
  const present = [];
  const adapter = tab(() => present);
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  const armed = await arm(watches, { once: true });
  const waiting = watches.pull({ since: armed.cursor, timeoutMs: 2000 });
  present.push(item("e1"));
  await change(adapter);
  const got = await waiting;
  assert.equal(got.event.trigger, "rows");
  assert.equal(got.watching, false);
});

test("what is there at arming and asked for uses the watch up at once", async (t) => {
  const present = [item("e1")];
  const adapter = tab(() => present);
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  const armed = await arm(watches, {
    once: true,
    triggers: [{ ...rows, existing: "fire" }],
  });
  assert.equal(armed.armed, true);
  const first = await watches.pull({ since: armed.cursor, timeoutMs: 30 });
  assert.equal(first.event.fields.text, "text of e1");
  assert.equal(first.watching, false);
  const last = await watches.pull({ since: first.cursor, timeoutMs: 30 });
  assert.equal(last.event.ended, "once");
  const readings = adapter.readings;
  present.push(item("e2"));
  await change(adapter);
  assert.equal(adapter.readings, readings);
});

test("a watch with a tab of its own that is used up closes its tab", async (t) => {
  const present = [];
  const adapter = tab(() => present);
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  const armed = await watches.arm({
    name: "inbox",
    tab: "own",
    url: "https://example.com/inbox",
    browserFamily: "chromium",
    triggers: [rows],
    once: true,
  });
  assert.equal(watches.ownsSession(armed.sessionId), true);
  present.push(item("e1"));
  await change(adapter);
  const got = await watches.pull({ since: armed.cursor, timeoutMs: 30 });
  assert.equal(got.watching, false);
  await sleep(20);
  assert.deepEqual(adapter.closed, [armed.targetId]);
  assert.equal(watches.ownsSession(armed.sessionId), false);
});

test("a fault does not use a watch up, and without once it reports every item", async (t) => {
  const present = [];
  const adapter = tab(() => present);
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  // More than five new items at once: the guard's fault, not an item.
  const guarded = await arm(watches, {
    once: true,
    triggers: [rows, { name: "others", items: ".other" }],
  });
  const flood = Array.from({ length: 6 }, (unused, index) => item(`f${index}`));
  const items = adapter.readTriggers;
  adapter.readTriggers = async (sessionId, triggers, pin) => {
    const reading = await items(sessionId, triggers, pin);
    for (const trigger of reading.triggers) {
      trigger.items = trigger.name === "rows" ? flood : present;
    }
    return reading;
  };
  await change(adapter);
  const fault = await watches.pull({ since: guarded.cursor, timeoutMs: 30 });
  assert.equal(fault.event.fault.kind, "burst");
  assert.equal(fault.watching, undefined);
  assert.equal(watches.list().watches[0].state, "watching");
  // The other trigger's first item is what uses it up.
  present.push(item("o1"));
  await change(adapter);
  const got = await watches.pull({ since: fault.cursor, timeoutMs: 30 });
  assert.equal(got.event.trigger, "others");
  assert.equal(got.watching, false);
  watches.unwatch("inbox");
  adapter.readTriggers = items;

  // Said to nothing, the registry keeps a watch: the watch command's.
  present.length = 0;
  const kept = await arm(watches);
  assert.equal(kept.once, undefined);
  present.push(item("e1"));
  await change(adapter);
  const first = await watches.pull({ since: kept.cursor, timeoutMs: 30 });
  assert.equal(first.watching, undefined);
  present.push(item("e2"));
  await change(adapter);
  const second = await watches.pull({ since: first.cursor, timeoutMs: 30 });
  assert.equal(second.event.fields.text, "text of e2");
  assert.equal(watches.list().watches[0].state, "watching");

  await assert.rejects(
    arm(watches, { name: "bad", once: "yes" }),
    /once must be true or false/,
  );
});

test("a pull that waits when a watch ends by itself is told it is over, as a later pull is", async (t) => {
  const present = [];
  const adapter = tab(() => present);
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  // A watch that is kept, ended by its tab going.
  const armed = await arm(watches);
  const waiting = watches.pull({ since: armed.cursor, timeoutMs: 2000 });
  const [watch] = watches.byName.values();
  watches.end(watch, "tab");
  const got = await waiting;
  assert.deepEqual(
    { ended: got.event.ended, watching: got.watching },
    { ended: "tab", watching: false },
  );
  // The same cursor again gives the same reply.
  const again = await watches.pull({ since: armed.cursor, timeoutMs: 30 });
  assert.deepEqual(
    { ended: again.event.ended, watching: again.watching },
    { ended: "tab", watching: false },
  );
});

test("a first reading that fails fails the arming of a once watch like any other", async (t) => {
  const present = [item("e1")];
  const adapter = tab(() => present);
  adapter.readTriggers = async () => {
    throw new Error("the page did not answer");
  };
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  await assert.rejects(
    arm(watches, { once: true, triggers: [{ ...rows, existing: "fire" }] }),
    /the page did not answer/,
  );
  // Nothing is left of a watch that was not armed.
  assert.deepEqual(watches.list().watches, []);
});

test("an item too large for the queue is dropped and does not use the watch up", async (t) => {
  const present = [];
  const adapter = tab(() => present);
  const watches = new WatchRegistry({
    browserAdapter: adapter,
    getTools: () => new Map(),
    limits: { ...QUICK, eventBytes: 400 },
  });
  t.after(() => watches.closeAll());
  const armed = await arm(watches, { once: true });
  present.push(item("big", { text: "x".repeat(2000) }));
  await change(adapter);
  const dropped = await watches.pull({ since: armed.cursor, timeoutMs: 30 });
  assert.equal(dropped.event.dropped, 1);
  // Nobody was given an item: it goes on watching.
  assert.equal(dropped.watching, undefined);
  assert.equal(watches.list().watches[0].state, "watching");
  present.push(item("e2"));
  await change(adapter);
  const got = await watches.pull({ since: dropped.cursor, timeoutMs: 30 });
  assert.equal(got.event.fields.text, "text of e2");
  assert.equal(got.watching, false);
});

test("a pull that times out on a watch that is over says so too", async (t) => {
  const present = [];
  const adapter = tab(() => present);
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  const armed = await arm(watches, { once: true });
  // Before its item it is watching: a timeout says nothing more.
  const quiet = await watches.pull({ since: armed.cursor, timeoutMs: 20 });
  assert.deepEqual(
    { timedOut: quiet.timedOut, watching: quiet.watching },
    { timedOut: true, watching: undefined },
  );
  // The reading that reports the item is held up after it reported, as a
  // slow reaction would hold it: the item is taken, and the next pull
  // times out while the watch has not ended yet.
  const [watch] = watches.byName.values();
  const check = watch.set.check.bind(watch.set);
  let release;
  watch.set.check = async () => {
    const acted = await check();
    await new Promise((resolve) => {
      release = resolve;
    });
    return acted;
  };
  present.push(item("e1"));
  await change(adapter);
  const got = await watches.pull({ since: armed.cursor, timeoutMs: 30 });
  assert.equal(got.watching, false);
  assert.equal(watches.list().watches[0].state, "watching");
  const late = await watches.pull({ since: got.cursor, timeoutMs: 20 });
  assert.deepEqual(
    { timedOut: late.timedOut, watching: late.watching },
    { timedOut: true, watching: false },
  );
  release();
  await sleep(20);
  const last = await watches.pull({ since: late.cursor, timeoutMs: 30 });
  assert.equal(last.event.ended, "once");
});

test("the watch tool arms a watch that is used up unless once is false", async () => {
  const present = [];
  const adapter = tab(() => present);
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "all" }),
    browserAdapter: adapter,
  });
  const call = async (name, args) => {
    const response = await callTool(server, name, args);
    return response.error
      ? { error: response.error.message }
      : response.result.structuredContent;
  };
  try {
    const armed = await call("watch", {
      name: "inbox",
      tab: "attached",
      triggers: [rows],
    });
    assert.equal(armed.once, true, JSON.stringify(armed));
    present.push(item("e1"));
    adapter.signal();
    const got = await call("watch", { since: armed.cursor, timeoutMs: 2000 });
    assert.equal(got.event.trigger, "rows");
    assert.equal(got.watching, false);
    const last = await call("watch", { since: got.cursor, timeoutMs: 2000 });
    assert.equal(last.event.ended, "once");
    // It is over without an unwatch, and its name is free again.
    const again = await call("watch", {
      name: "inbox",
      tab: "attached",
      once: false,
      triggers: [rows],
    });
    assert.equal(again.armed, true, JSON.stringify(again));
    assert.equal(again.once, undefined);
    assert.notEqual(again.cursor.split(".")[0], armed.cursor.split(".")[0]);
    present.push(item("e2"));
    adapter.signal();
    const next = await call("watch", { since: again.cursor, timeoutMs: 2000 });
    assert.equal(next.watching, undefined);
    assert.equal((await call("list_watches", {})).watches[0].state, "watching");
    assert.match(
      (
        await call("watch", {
          name: "x",
          tab: "attached",
          once: 1,
          triggers: [rows],
        })
      ).error,
      /once/,
    );
  } finally {
    await server.watches.closeAll();
  }
});

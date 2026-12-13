import { createHash } from "node:crypto";
import test from "node:test";

import assert from "node:assert/strict";

import { CdpSession } from "./cdp-client.mjs";
import {
  ENDPOINT_LIMITS,
  EndpointGate,
  prepareHandlers,
  settleEndpoint,
} from "./handlers.mjs";
import { triggerDefinitionHash } from "./watch-state.mjs";
import { tab } from "./watch-test-support.mjs";
import { WatchRegistry } from "./watches.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A trigger that reads an endpoint of the page's own site.
const issues = {
  name: "issues",
  source: "fetch",
  fetch: { url: "/api/issues" },
  items: "$.issues",
  fields: { id: { path: "$.id" }, title: { path: "$.fields.title" } },
  key: ["id"],
};
const prepare = (trigger, options = { allowEndpoints: true }) =>
  prepareHandlers([trigger], {
    getTools: () => new Map(),
    sessionId: "session-1",
    path: "arguments.triggers",
    ...options,
  })[0];

test("a trigger that reads an endpoint is checked: its paths are taken apart, and it has no element", () => {
  const prepared = prepare(issues);
  assert.equal(prepared.source, "fetch");
  assert.deepEqual(prepared.fetch, {
    url: "/api/issues",
    everyMs: ENDPOINT_LIMITS.everyMs,
    outsidePrefix: false,
  });
  assert.deepEqual(prepared.itemsPath, ["issues"]);
  assert.deepEqual(prepared.fieldPaths, {
    id: ["id"],
    title: ["fields", "title"],
  });
  assert.deepEqual(prepared.key, ["id"]);
  assert.equal(prepared.steps, null);

  // The whole answer as the list, and a place in a list.
  assert.deepEqual(
    prepare({
      ...issues,
      items: "$",
      fields: { id: { path: "$[0]" }, name: { path: "$.a-b_c[12].d" } },
    }).fieldPaths,
    { id: [0], name: ["a-b_c", 12, "d"] },
  );

  const refused = (trigger, pattern, options) =>
    assert.throws(() => prepare(trigger, options), pattern);
  // Only where something lives longer than a call.
  refused(issues, /is for the watch tool and the watch command/, {});
  refused({ ...issues, fetch: undefined }, /fetch is needed with source/);
  refused(
    { name: "rows", items: ".row", fetch: { url: "/api" } },
    /fetch goes with "source": "fetch"/,
  );
  refused(
    { name: "rows", items: ".row", fields: { id: { path: "$.id" } } },
    /path is for a trigger that reads an endpoint/,
    {},
  );
  // No wildcard, filter, expression or quoted name; and so many steps.
  for (const items of [
    "issues",
    "$.issues[*]",
    "$..id",
    "$.issues[?(@.open)]",
    "$['issues']",
    "$.a b",
    "$[-1]",
    "$[01]",
    "$.",
    `$${".a".repeat(ENDPOINT_LIMITS.pathSteps + 1)}`,
  ]) {
    refused({ ...issues, items }, /items must be a path into the answer/);
  }
  refused(
    { ...issues, fields: { id: { path: "id" } } },
    /fields\.id\.path must be a path/,
  );
  refused({ ...issues, fields: { id: {} } }, /fields\.id\.path must be a path/);
  refused(
    { ...issues, fields: { id: { selector: ".id" } } },
    /takes path, not selector or attr/,
  );
  refused({ ...issues, fields: {} }, /must name at least one field/);
  refused({ ...issues, fields: undefined }, /must name at least one field/);
  refused(
    { ...issues, steps: [{ return: {} }] },
    /has no element to act on or read, so it takes no steps/,
  );
  // How often, within bounds.
  for (const everyMs of [
    ENDPOINT_LIMITS.minEveryMs - 1,
    ENDPOINT_LIMITS.maxEveryMs + 1,
  ]) {
    refused(
      { ...issues, fetch: { url: "/api", everyMs } },
      /everyMs is in milliseconds, 10000 to 3600000/,
    );
  }
  assert.equal(
    prepare({ ...issues, fetch: { url: "/api", everyMs: 10_000 } }).fetch
      .everyMs,
    10_000,
  );
  // From the site's root, or whole.
  for (const url of ["api/issues", "//other.example/api", "", "ftp://x/y"]) {
    refused(
      { ...issues, fetch: { url } },
      /must be a path from the site's root/,
    );
  }
  refused(
    { ...issues, fetch: { url: "/api", method: "POST" } },
    /method|additional|not allowed|unknown/i,
  );
  // A key is of its fields, as for any trigger.
  refused({ ...issues, key: ["missing"] }, /key/);
});

test("an endpoint's address is settled against the watch's origin, and is of that origin alone", () => {
  const settle = (url, urlPrefix = null, outsidePrefix = false) =>
    settleEndpoint(
      { fetch: { url, outsidePrefix } },
      "https://example.com",
      urlPrefix,
      "triggers[0].fetch.url",
    );
  assert.equal(
    settle("/api/issues?open=1"),
    "https://example.com/api/issues?open=1",
  );
  assert.equal(
    settle("https://example.com/api/issues#top"),
    "https://example.com/api/issues",
  );
  assert.equal(settle("/a/../api"), "https://example.com/api");
  for (const url of [
    "https://other.example/api",
    "http://example.com/api",
    "https://example.com:8443/api",
    "https://user:word@example.com/api",
    "https://example.com.evil.example/api",
  ]) {
    assert.throws(
      () => settle(url),
      /must be an address of the page's own site/,
    );
  }
  // Under the prefix, by whole segments, unless the trigger says otherwise.
  assert.equal(
    settle("/board/api/issues", "https://example.com/board"),
    "https://example.com/board/api/issues",
  );
  assert.throws(
    () => settle("/api/issues", "https://example.com/board"),
    /is outside urlPrefix.*"outsidePrefix": true/,
  );
  assert.throws(
    () => settle("/boards/api", "https://example.com/board"),
    /is outside urlPrefix/,
  );
  assert.equal(
    settle("/api/issues", "https://example.com/board", true),
    "https://example.com/api/issues",
  );
  // Never another origin, whatever the trigger says.
  assert.throws(
    () =>
      settle("https://other.example/api", "https://example.com/board", true),
    /must be an address of the page's own site/,
  );
});

test("what a trigger's saved keys mean includes its endpoint's address, and not how often it is asked", () => {
  const hash = (trigger, url = "https://example.com/board") =>
    triggerDefinitionHash({ url, urlPrefix: null, trigger });
  const one = prepare(issues);
  assert.equal(
    hash(one),
    hash(
      prepare({ ...issues, fetch: { url: "/api/issues", everyMs: 30_000 } }),
    ),
  );
  assert.equal(
    hash(one),
    hash(
      prepare({ ...issues, fetch: { url: "https://example.com/api/issues" } }),
    ),
  );
  assert.notEqual(
    hash(one),
    hash(prepare({ ...issues, fetch: { url: "/api/issues?open=1" } })),
  );
  // And a trigger of the page's elements means what it meant before.
  const rows = prepare({ name: "rows", items: ".row" }, {});
  assert.equal(
    hash(rows),
    createHash("sha256")
      .update(
        JSON.stringify([
          "https://example.com/board",
          null,
          ".row",
          { text: {} },
          {},
          rows.key,
        ]),
      )
      .digest("hex"),
  );
});

// Short times, and no look unless the page says so (or a test asks).
const QUICK = {
  minGapMs: 5,
  heartbeatMs: 60_000,
  pollMs: 60_000,
  idleMs: 60_000,
  endedKeepMs: 60_000,
  signalRenewMs: 60_000,
};

// A fake tab whose endpoint answers what answer() gives at each request:
// a list of entries ({id, title}), or a word for what went wrong.
function site(answer) {
  const adapter = tab(() => []);
  adapter.asked = [];
  adapter.readEndpoint = async (sessionId, spec, pin) => {
    adapter.asked.push({ spec, pin });
    const got = await answer(adapter.asked.length, spec);
    if (got?.outside) {
      return { origin: adapter.origin, outside: true };
    }
    if (typeof got === "string") {
      return { origin: adapter.origin, failed: got };
    }
    return {
      origin: adapter.origin,
      trigger: {
        name: spec.name,
        invalid: 0,
        truncated: false,
        ...(pin?.counts
          ? {
              read: got.length,
              valuesRead: Object.fromEntries(
                Object.keys(spec.fields).map((field) => [field, got.length]),
              ),
            }
          : {}),
        items: got.map((fields) => ({
          key: JSON.stringify([fields.id]),
          fields,
        })),
      },
    };
  };
  return adapter;
}
function registry(adapter, limits = {}) {
  return new WatchRegistry({
    browserAdapter: adapter,
    getTools: () => new Map(),
    limits: { ...QUICK, ...limits },
  });
}
const arm = (watches, extra = {}, options) =>
  watches.arm(
    {
      name: "board",
      tab: "attached",
      triggers: [issues],
      sessionId: "session-1",
      ...extra,
    },
    options,
  );
// Makes the endpoint due and has the watch look.
const due = async (watches, adapter) => {
  // (As if the shortest interval had passed for its address, too.)
  watches.endpointGate.addresses.clear();
  for (const entry of watches.byName.get("board").set.entries) {
    entry.dueAt = 0;
  }
  adapter.signal();
  await sleep(30);
};
const entry = (id, title = `title ${id}`) => ({ id, title });

test("a watch asks its endpoint at arming for the baseline, and reports what is new at a later asking", async (t) => {
  const list = [entry("A-1")];
  const adapter = site(() => [...list]);
  const watches = registry(adapter);
  t.after(() => watches.closeAll());

  const armed = await arm(watches, { once: false });
  assert.equal(armed.armed, true);
  assert.equal(adapter.asked.length, 1);
  // What the page is asked: the settled address, the paths as steps, and
  // the pin.
  assert.deepEqual(adapter.asked[0], {
    spec: {
      name: "issues",
      url: "https://example.com/api/issues",
      items: ["issues"],
      fields: { id: ["id"], title: ["fields", "title"] },
      where: {},
      key: ["id"],
      maxBytes: ENDPOINT_LIMITS.maxBytes,
      timeoutMs: ENDPOINT_LIMITS.timeoutMs,
    },
    pin: { origin: "https://example.com" },
  });
  // The page's elements are not read for it: it has none.
  assert.equal(adapter.readings, 0);

  // The page changed, and its time has not come: not asked again.
  list.push(entry("A-2"));
  adapter.signal();
  await sleep(30);
  assert.equal(adapter.asked.length, 1);

  await due(watches, adapter);
  assert.equal(adapter.asked.length, 2);
  const first = await watches.pull({ since: armed.cursor, timeoutMs: 30 });
  assert.equal(first.event.trigger, "issues");
  assert.deepEqual(first.event.fields, entry("A-2"));
  // An entry is no element: it is not looked at again before it fires.
  assert.equal(first.queued, 0);

  // Gone and back is a new appearance, as for an element.
  list.length = 0;
  await due(watches, adapter);
  list.push(entry("A-2"));
  await due(watches, adapter);
  const second = await watches.pull({ since: first.cursor, timeoutMs: 30 });
  assert.deepEqual(second.event.fields, entry("A-2"));
});

test("a watch reads its page's elements at every look and its endpoint only when due", async (t) => {
  const rows = [];
  const list = [];
  const adapter = site(() => [...list]);
  const read = adapter.readTriggers;
  adapter.readTriggers = (sessionId, triggers, pin) => {
    return read(sessionId, triggers, pin).then((reading) => ({
      ...reading,
      triggers: reading.triggers.map((trigger) => ({
        ...trigger,
        items: [...rows],
      })),
    }));
  };
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  const armed = await arm(watches, {
    once: false,
    triggers: [{ name: "rows", items: ".row" }, issues],
  });
  assert.deepEqual(adapter.readNames, [["rows"]]);
  assert.equal(adapter.asked.length, 1);

  rows.push({ ref: "e1", key: '["e1"]', fields: { text: "text of e1" } });
  list.push(entry("A-1"));
  adapter.signal();
  await sleep(30);
  // The row is read; the endpoint waits for its time.
  assert.equal(adapter.readings, 2);
  assert.equal(adapter.asked.length, 1);
  const first = await watches.pull({ since: armed.cursor, timeoutMs: 30 });
  assert.equal(first.event.trigger, "rows");

  await due(watches, adapter);
  const second = await watches.pull({ since: first.cursor, timeoutMs: 30 });
  assert.equal(second.event.trigger, "issues");
  assert.deepEqual(second.event.fields, entry("A-1"));

  // A new document is nothing new to what the endpoint answered.
  adapter.documentId = "doc-2";
  await due(watches, adapter);
  assert.equal(
    (await watches.pull({ since: second.cursor, timeoutMs: 30 })).timedOut,
    true,
  );
});

test("the look after next is set for when the endpoint is due, whatever the heartbeat", async (t) => {
  const list = [];
  const adapter = site(() => [...list]);
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  const armed = await arm(watches, { once: false });
  const watch = watches.byName.get("board");
  // Due in a moment, and nothing says the page changed.
  list.push(entry("A-1"));
  watches.endpointGate.addresses.clear();
  watch.set.entries[0].dueAt = performance.now() + 40;
  watches.plan(watch);
  const got = await watches.pull({ since: armed.cursor, timeoutMs: 2000 });
  assert.deepEqual(got.event.fields, entry("A-1"));
  // And the next is a whole interval on.
  assert.ok(
    watch.set.entries[0].dueAt - performance.now() >
      ENDPOINT_LIMITS.everyMs - 5000,
  );
});

test("an endpoint that does not answer at arming fails the arming, in the watch's own words", async (t) => {
  const adapter = site(() => "it answered with status 401");
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  await assert.rejects(
    arm(watches),
    /the endpoint of issues could not be read: it answered with status 401/,
  );
  assert.equal(watches.byName.has("board"), false);

  // And an address of another site is refused before anything is asked.
  const other = site(() => []);
  const more = registry(other);
  t.after(() => more.closeAll());
  await assert.rejects(
    arm(more, {
      triggers: [{ ...issues, fetch: { url: "https://other.example/api" } }],
    }),
    /triggers\[0\]\.fetch\.url must be an address of the page's own site \(https:\/\/example\.com\)/,
  );
  assert.equal(other.asked.length, 0);
});

test("an endpoint that fails five times in a row ends the watch, and one answer between starts the count again", async (t) => {
  let fail = false;
  const adapter = site(() => (fail ? "it answered with status 503" : []));
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  const armed = await arm(watches, { once: false });

  fail = true;
  for (let n = 0; n < ENDPOINT_LIMITS.failures - 1; n += 1) {
    await due(watches, adapter);
  }
  fail = false;
  await due(watches, adapter);
  fail = true;
  for (let n = 0; n < ENDPOINT_LIMITS.failures - 1; n += 1) {
    await due(watches, adapter);
  }
  assert.deepEqual(await watches.pull({ since: armed.cursor, timeoutMs: 30 }), {
    name: "board",
    timedOut: true,
    cursor: armed.cursor,
    queued: 0,
  });
  await due(watches, adapter);
  const ended = await watches.pull({ since: armed.cursor, timeoutMs: 30 });
  assert.equal(ended.event.ended, "readings");
  assert.match(
    ended.event.error ?? ended.event.detail ?? JSON.stringify(ended.event),
    /the endpoint of issues could not be read: it answered with status 503 \(5 times in a row\)/,
  );
});

test("a tab that left the pin is not asked for its endpoint, and that is no failure", async (t) => {
  let away = false;
  const adapter = site(() => (away ? { outside: true } : [entry("A-1")]));
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  const armed = await arm(watches, { once: false });
  away = true;
  for (let n = 0; n < ENDPOINT_LIMITS.failures + 2; n += 1) {
    await due(watches, adapter);
  }
  const watch = watches.byName.get("board");
  assert.equal(watch.state, "watching");
  assert.equal(watch.away, true);
  assert.equal(watch.set.entries[0].failed, 0);
  away = false;
  await due(watches, adapter);
  assert.equal(watch.away, false);
  assert.equal(
    (await watches.pull({ since: armed.cursor, timeoutMs: 30 })).timedOut,
    true,
  );
});

test("a dry run asks the endpoint once and says what it read", async (t) => {
  const adapter = site(() => [entry("A-1"), entry("A-2")]);
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  const own = {
    tab: "own",
    url: "https://example.com/board",
    sessionId: undefined,
  };
  const read = await arm(watches, own, { dry: true });
  assert.equal(adapter.asked.length, 1);
  assert.equal(adapter.asked[0].pin.counts, true);
  assert.equal(adapter.readings, 0);
  assert.equal(read.triggers[0].name, "issues");
  assert.equal(read.triggers[0].read, 2);
  assert.deepEqual(
    read.triggers[0].items.map((each) => each.fields),
    [entry("A-1"), entry("A-2")],
  );
  assert.equal(watches.byName.has("board"), false);

  const failing = site(() => "its answer is not JSON");
  const more = registry(failing);
  t.after(() => more.closeAll());
  await assert.rejects(
    arm(more, own, { dry: true }),
    /the endpoint of issues could not be read: its answer is not JSON/,
  );
});

test("on a tab that left its site the first endpoint's answer says so, and the rest are not asked, nor at the next look", async (t) => {
  const adapter = site(() => []);
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  await arm(watches, {
    once: false,
    triggers: [
      { name: "rows", items: ".row" },
      issues,
      { ...issues, name: "more", fetch: { url: "/api/more" } },
    ],
  });
  const watch = watches.byName.get("board");
  assert.equal(adapter.asked.length, 2);
  assert.equal(adapter.readings, 1);
  // The tab has left the site.
  adapter.origin = "https://elsewhere.example";
  await due(watches, adapter);
  await sleep(60);
  assert.equal(watch.away, true);
  // One endpoint's reading found the tab gone: the other was not asked,
  // nor the page read, and none of it again a moment later.
  assert.equal(adapter.asked.length, 3);
  assert.equal(adapter.readings, 1);
  for (const entry of watch.set.entries.slice(1)) {
    assert.ok(
      entry.dueAt - performance.now() > ENDPOINT_LIMITS.minEveryMs - 2000,
    );
  }
  // And the one that was not reached keeps no place in a line.
  assert.deepEqual(
    [...watches.endpointGate.addresses.values()].flatMap(
      (state) => state.waiting,
    ),
    [],
  );
});

// What a caller that keeps keys between runs gives a watch: each trigger
// resumes from seen (key -> whether it was there).
const resuming = (seen = []) => ({
  entries: [{ resumed: true, seen: new Map(seen), idOf: (key) => key }],
  checkpoint: async () => {},
  onChange: () => {},
});

test("what a resumed trigger's endpoint answered at arming is told once the watch is armed, from that one answer", async (t) => {
  const list = [entry("B-1")];
  const adapter = site(() => [...list]);
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  const armed = await arm(watches, { once: false }, { memory: resuming() });
  // The look that follows arming tells it, as late, and asks nothing.
  const first = await watches.pull({ since: armed.cursor, timeoutMs: 500 });
  assert.deepEqual(first.event.fields, entry("B-1"));
  assert.equal(first.event.late, true);
  assert.equal(adapter.asked.length, 1);
  // Gone from the endpoint by the next asking: it was told all the same.
  list.length = 0;
  list.push(entry("C-1"));
  await due(watches, adapter);
  const second = await watches.pull({ since: first.cursor, timeoutMs: 30 });
  assert.deepEqual(second.event.fields, entry("C-1"));
  // What comes after arming did not come while nobody was looking.
  assert.equal(second.event.late, undefined);
  assert.equal(adapter.asked.length, 2);
});

test("a whole answer without a key a resumed trigger knew says it is gone, and a part of one does not", async (t) => {
  let list = [];
  let truncated = false;
  const adapter = site(() => [...list]);
  const ask = adapter.readEndpoint;
  adapter.readEndpoint = async (...args) => {
    const got = await ask(...args);
    return { ...got, trigger: { ...got.trigger, truncated } };
  };
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  const known = [[JSON.stringify(["A-1"]), true]];
  const armed = await arm(
    watches,
    { once: false },
    { memory: resuming(known) },
  );
  list = [entry("A-1")];
  await due(watches, adapter);
  const back = await watches.pull({ since: armed.cursor, timeoutMs: 30 });
  assert.deepEqual(back.event.fields, entry("A-1"));

  // The same, where the first answer was cut short: A-1 may be beyond.
  const other = site(() => [...list]);
  const askOther = other.readEndpoint;
  other.readEndpoint = async (...args) => {
    const got = await askOther(...args);
    return { ...got, trigger: { ...got.trigger, truncated } };
  };
  const more = registry(other);
  t.after(() => more.closeAll());
  list = [];
  truncated = true;
  const again = await arm(more, { once: false }, { memory: resuming(known) });
  truncated = false;
  list = [entry("A-1")];
  await due(more, other);
  const events = [];
  let cursor = again.cursor;
  for (;;) {
    const got = await more.pull({ since: cursor, timeoutMs: 30 });
    if (got.timedOut) {
      break;
    }
    events.push(got.event);
    cursor = got.cursor;
  }
  // (The cut is told as a fault; A-1 was there all along.)
  assert.deepEqual(
    events.filter((event) => event.trigger),
    [],
  );
});

test("an endpoint the page stops answering is counted, never asked twice at once, and ends the watch", async (t) => {
  let hang = false;
  const pending = [];
  const adapter = site(() =>
    hang ? new Promise((resolve) => pending.push(resolve)) : [],
  );
  const watches = registry(adapter, { readTimeoutMs: 40 });
  t.after(() => watches.closeAll());
  const armed = await arm(watches, { once: false });
  const watch = watches.byName.get("board");
  hang = true;
  for (let n = 1; n < ENDPOINT_LIMITS.failures; n += 1) {
    await due(watches, adapter);
    await sleep(60);
    // A change of the page between the askings mends nothing.
    adapter.signal();
    await sleep(20);
    assert.equal(watch.set.entries[0].failed, n);
    assert.equal(watch.state, "watching");
  }
  // One request went out, and none beside it while it was unanswered.
  assert.equal(adapter.asked.length, 2);
  assert.equal(pending.length, 1);
  await due(watches, adapter);
  await sleep(60);
  const ended = await watches.pull({ since: armed.cursor, timeoutMs: 30 });
  assert.equal(ended.event.ended, "readings");
  assert.equal(adapter.asked.length, 2);
});

test("the next asking is a whole interval after the last one was over", async (t) => {
  let slow = 0;
  const adapter = site(async () => {
    await sleep(slow);
    return [];
  });
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  await arm(watches, { once: false });
  const watch = watches.byName.get("board");
  slow = 120;
  const before = performance.now();
  await due(watches, adapter);
  await sleep(150);
  assert.equal(adapter.asked.length, 2);
  assert.ok(
    watch.set.entries[0].dueAt >= before + 120 + ENDPOINT_LIMITS.everyMs - 5,
  );
});

test("a look in which no endpoint was due says nothing of where the tab is", async (t) => {
  let away = false;
  const adapter = site(() => (away ? { outside: true } : []));
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  await arm(watches, { once: false });
  const watch = watches.byName.get("board");
  away = true;
  await due(watches, adapter);
  assert.equal(watch.away, true);
  // The page says it changed, and the endpoint's time has not come.
  adapter.signal();
  await sleep(30);
  assert.equal(adapter.asked.length, 2);
  assert.equal(watch.away, true);
});

test("two triggers that are due together for one address do not both ask it", async (t) => {
  const adapter = site(() => []);
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  await arm(watches, {
    once: false,
    triggers: [issues, { ...issues, name: "again" }],
  });
  // Each trigger's first request is its baseline, asked at arming.
  assert.equal(adapter.asked.length, 2);
  const watch = watches.byName.get("board");
  const [one, other] = watch.set.entries;
  // Both due, a moment after the address was asked: neither asks.
  one.dueAt = 0;
  other.dueAt = 0;
  await watches.look(watch);
  assert.equal(adapter.asked.length, 2);
  for (const entry of [one, other]) {
    assert.ok(
      entry.dueAt > performance.now() + ENDPOINT_LIMITS.minEveryMs - 2000,
    );
  }
  // Both due as the address becomes free: one asks, the other waits.
  watches.endpointGate.addresses.get("https://example.com/api/issues").lastAt =
    performance.now() - ENDPOINT_LIMITS.minEveryMs;
  one.dueAt = 0;
  other.dueAt = 0;
  await watches.look(watch);
  assert.equal(adapter.asked.length, 3);
  // The one that came first, and the other is next in line.
  assert.equal(adapter.asked[2].spec.name, "issues");
  assert.ok(
    other.dueAt > performance.now() + ENDPOINT_LIMITS.minEveryMs - 2000,
  );
  // Another address is not held back by it.
  one.endpoint = "https://example.com/api/other";
  one.dueAt = 0;
  await watches.look(watch);
  assert.equal(adapter.asked.length, 4);
});

test("those who wait for an address are served in the order they came, and none waits for one that is gone", () => {
  let now = 1000;
  const gate = new EndpointGate({ now: () => now });
  const every = ENDPOINT_LIMITS.minEveryMs;
  const address = "https://example.com/api/issues";
  const board = {};
  const other = {};
  const third = {};
  const asked = [];
  // Asks if it may, with a request that takes ms.
  const ask = (who, name, options, ms = 0) => {
    const turn = gate.take(address, who, options);
    if (turn.ok) {
      asked.push(name);
      now += ms;
      turn.done();
    }
    return turn;
  };
  // Baselines are not held back.
  assert.equal(ask(board, "board", { first: true }).ok, true);
  assert.equal(ask(other, "other", { first: true }).ok, true);
  // Round after round, each a moment after the address is free, and
  // board always first to come: they take turns all the same.
  asked.length = 0;
  for (let round = 0; round < 6; round += 1) {
    now += every + 1;
    ask(board, "board");
    ask(other, "other");
  }
  assert.deepEqual(asked, [
    "board",
    "other",
    "board",
    "other",
    "board",
    "other",
  ]);
  // One who waits is told when: at the moment the address is free.
  assert.deepEqual(gate.take(address, board), { ok: false, at: now + every });

  // The interval is counted from when a request was over, and nobody
  // asks beside one that is not.
  now += every + 1;
  const slow = gate.take(address, board);
  assert.equal(slow.ok, true);
  now += 3000;
  assert.deepEqual(gate.take(address, other), { ok: false, at: now + every });
  slow.done();
  now += every - 1;
  assert.deepEqual(gate.take(address, other), { ok: false, at: now + 1 });
  now += 1;
  // A turn that asked nothing is given back: the next asks at once.
  const unused = gate.take(address, other);
  assert.equal(unused.ok, true);
  unused.undo();
  assert.equal(ask(board, "board").ok, true);
  // A request that is never over does not keep the address for ever.
  now += every + 1;
  assert.equal(gate.take(address, other).ok, true);
  now += 59_999;
  assert.equal(gate.take(address, board).ok, false);
  now += 1;
  assert.equal(ask(board, "board").ok, true);
  gate.leave(other);

  // One that waits and then goes does not hold the others up: by what
  // it says of itself, and at once when it leaves.
  let thirdAlive = true;
  asked.length = 0;
  assert.equal(ask(third, "third", { alive: () => thirdAlive }).ok, false);
  assert.equal(ask(board, "board").ok, false);
  thirdAlive = false;
  now += every + 1;
  assert.equal(ask(board, "board").ok, true);
  assert.equal(ask(other, "other").ok, false);
  assert.equal(ask(board, "board").ok, false);
  gate.leave(other);
  assert.deepEqual(
    gate.addresses.get(address).waiting.map((waiter) => waiter.who),
    [board],
  );
  now += every + 1;
  assert.equal(ask(board, "board").ok, true);

  // Nor does one that is there and does not come for its turn: the next
  // looks again soon, and takes the address once the first is overdue.
  assert.equal(ask(other, "other").ok, false);
  assert.equal(ask(board, "board").ok, false);
  now += every + 1;
  assert.deepEqual(gate.take(address, board), { ok: false, at: now + 250 });
  now += 2000;
  assert.equal(ask(board, "board").ok, true);

  // One that has come, and is still at what it does before it asks,
  // keeps its turn: for so long, and no longer.
  assert.equal(ask(other, "other").ok, false);
  assert.equal(ask(board, "board").ok, false);
  now += every + 1;
  gate.coming(address, other);
  now += 5000;
  assert.deepEqual(gate.take(address, board), { ok: false, at: now + 1000 });
  assert.equal(ask(other, "other").ok, true);
  assert.equal(ask(board, "board").ok, false);
  assert.equal(ask(other, "other").ok, false);
  now += every + 1;
  assert.equal(ask(board, "board").ok, true);
  now += every + 1;
  gate.coming(address, other);
  assert.equal(ask(third, "third").ok, false);
  now += 30_000;
  // (Third came after other, and is next once other is overdue.)
  assert.equal(ask(third, "third").ok, true);
  gate.leave(other);

  // One that is at a look when its turn comes is on its way, said or
  // not: it asks at the start of its next look.
  let looking = false;
  assert.equal(ask(other, "other", { busy: () => looking }).ok, false);
  assert.equal(ask(board, "board").ok, false);
  now += every + 1;
  looking = true;
  now += 2500;
  assert.deepEqual(gate.take(address, board), { ok: false, at: now + 1000 });
  now += 4000;
  looking = false;
  assert.equal(ask(other, "other").ok, true);
  assert.equal(ask(board, "board").ok, false);

  // A turn that asked nothing changes nothing of what another's request
  // has set meanwhile.
  now += every + 1;
  const unasked = gate.take(address, board);
  assert.equal(unasked.ok, true);
  now += 500;
  // (A baseline, asked beside it.)
  assert.equal(ask(third, "third", { first: true }, 300).ok, true);
  const over = now;
  now += 20;
  unasked.undo();
  assert.deepEqual(gate.take(address, other), {
    ok: false,
    at: over + every,
  });

  // Nor does it make the address free while that other request is still
  // on its way: nobody asks beside it but another baseline.
  gate.leave(other);
  now += every + 1;
  const away = gate.take(address, board);
  assert.equal(away.ok, true);
  now += 10;
  const baseline = gate.take(address, third, { first: true });
  assert.equal(baseline.ok, true);
  now += 10;
  away.undo();
  now += 10;
  assert.deepEqual(gate.take(address, other), { ok: false, at: now + every });
  now += 500;
  baseline.done();
  assert.deepEqual(gate.take(address, other), { ok: false, at: now + every });
  now += every;
  assert.equal(ask(other, "other").ok, true);
});

test("a watch that is slow to read its page before it asks does not lose its turns to a quick one", async (t) => {
  const adapter = site(() => []);
  const read = adapter.readTriggers;
  // The elements of board's page take a while; other has none.
  adapter.readTriggers = async (...args) => {
    await sleep(120);
    return read(...args);
  };
  const watches = registry(adapter);
  watches.endpointGate.everyMs = 150;
  watches.endpointGate.claimMs = 40;
  watches.endpointGate.retryMs = 10;
  t.after(() => watches.closeAll());
  await arm(watches, {
    once: false,
    triggers: [{ name: "rows", items: ".row" }, issues],
  });
  await arm(watches, {
    once: false,
    name: "other",
    triggers: [{ ...issues, name: "quick" }],
  });
  const board = watches.byName.get("board");
  const other = watches.byName.get("other");
  const boardEntry = board.set.entries[1];
  const otherEntry = other.set.entries[0];
  const before = adapter.asked.length;
  const who = [];
  const ask = adapter.readEndpoint;
  adapter.readEndpoint = (sessionId, spec, ...rest) => {
    who.push(spec.name === "quick" ? "other" : "board");
    return ask(sessionId, spec, ...rest);
  };
  // Both want the address as often as they may, for a while.
  const until = performance.now() + 1500;
  while (performance.now() < until) {
    boardEntry.dueAt = Math.min(boardEntry.dueAt, performance.now());
    otherEntry.dueAt = Math.min(otherEntry.dueAt, performance.now());
    void watches.look(board);
    void watches.look(other);
    await sleep(10);
  }
  const asked = adapter.asked.length - before;
  assert.ok(asked >= 4, `asked ${asked} times`);
  // Never two in a row by the quick one while the slow one waits.
  assert.ok(
    who.filter((name) => name === "board").length >= Math.floor(asked / 2) - 1,
    `turns: ${who.join(" ")}`,
  );
});

test("an address that a server could read as a way out of urlPrefix is refused, and a field cannot be __proto__", () => {
  const settle = (url, outsidePrefix = false) =>
    settleEndpoint(
      { fetch: { url, outsidePrefix } },
      "https://example.com",
      "https://example.com/app",
      "triggers[0].fetch.url",
    );
  for (const url of [
    "/app/..%2f..%2fadmin/list",
    "/app/..%2F..%2Fadmin",
    "/app/..;/admin",
    "/app/..%5cadmin",
    "/app/list;v=1",
  ]) {
    assert.throws(() => settle(url), /encoded slash or a ";" in its path/);
    assert.equal(new URL(settle(url, true)).origin, "https://example.com");
  }
  // As written: ".." and its encodings are taken apart before the check.
  assert.throws(() => settle("/app/../admin"), /is outside urlPrefix/);
  assert.throws(() => settle("/app/%2e%2e/admin"), /is outside urlPrefix/);
  assert.equal(
    settle("/app/api?x=a%2fb;c"),
    "https://example.com/app/api?x=a%2fb;c",
  );

  assert.throws(
    () =>
      prepare({
        ...issues,
        fields: JSON.parse(
          '{"__proto__": {"path": "$.id"}, "id": {"path": "$.id"}}',
        ),
        key: ["id"],
      }),
    /cannot name a field __proto__/,
  );
  assert.throws(() => prepare({ ...issues, key: ["toString"] }), /key/);
  assert.throws(
    () =>
      prepare({
        ...issues,
        fields: Object.fromEntries(
          Array.from(
            { length: ENDPOINT_LIMITS.fields + 1 },
            (unused, index) => [`f${index}`, { path: "$.id" }],
          ),
        ),
        key: ["f0"],
      }),
    /at most 20 fields/,
  );
});

test("a tab that is away gives its turn at the address back, and a failed answer shows it is back", async (t) => {
  let answer = { outside: true };
  const adapter = site(() => answer);
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  answer = [];
  await arm(watches, { once: false });
  const watch = watches.byName.get("board");
  const state = () =>
    watches.endpointGate.addresses.get("https://example.com/api/issues");
  answer = { outside: true };
  await due(watches, adapter);
  assert.equal(watch.away, true);
  // Nothing was asked of the site: the address is as free as before.
  assert.equal(state().lastAt, -Infinity);
  // Back, and the endpoint refuses: the tab is there all the same.
  answer = "it answered with status 503";
  await due(watches, adapter);
  assert.equal(watch.away, false);
  assert.equal(watch.set.entries[0].failed, 1);
  assert.notEqual(state().lastAt, -Infinity);
});

test("what a resumed endpoint answered at arming is told even when the page cannot be read afterwards", async (t) => {
  const adapter = site(() => [entry("B-1")]);
  const read = adapter.readTriggers;
  let failing = false;
  adapter.readTriggers = (...args) =>
    failing ? Promise.reject(new Error("the page is busy")) : read(...args);
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  const memory = {
    entries: [
      { resumed: true, seen: new Map(), idOf: (key) => key },
      { resumed: true, seen: new Map(), idOf: (key) => key },
    ],
    checkpoint: async () => {},
    onChange: () => {},
  };
  // The page fails from the look after arming on.
  const armed = arm(
    watches,
    { once: false, triggers: [{ name: "rows", items: ".row" }, issues] },
    { memory },
  );
  const cursor = (await armed).cursor;
  failing = true;
  const first = await watches.pull({ since: cursor, timeoutMs: 500 });
  assert.equal(first.event.trigger, "issues");
  assert.deepEqual(first.event.fields, entry("B-1"));
  assert.equal(adapter.asked.length, 1);
});

test("a request this server gave up on is told so, and the next is a whole interval after it was over", async (t) => {
  let release = null;
  let hang = false;
  const signals = [];
  const adapter = site(() =>
    hang
      ? new Promise((resolve) => {
          release = () => resolve([]);
        })
      : [],
  );
  const ask = adapter.readEndpoint;
  adapter.readEndpoint = (sessionId, spec, pin, extra) => {
    signals.push(extra?.signal);
    return ask(sessionId, spec, pin);
  };
  const watches = registry(adapter, { readTimeoutMs: 40 });
  t.after(() => watches.closeAll());
  await arm(watches, { once: false });
  const watch = watches.byName.get("board");
  const [one] = watch.set.entries;
  assert.equal(signals[0].aborted, false);
  hang = true;
  await due(watches, adapter);
  await sleep(60);
  // Given up on: whatever of it was not sent yet is not sent.
  assert.equal(signals[1].aborted, true);
  assert.equal(one.failed, 1);
  assert.equal(one.asking, true);
  const scheduled = one.dueAt;
  // It is over at last, long after: the next is counted from now.
  await sleep(50);
  release();
  await sleep(10);
  assert.equal(one.asking, false);
  assert.ok(one.dueAt > scheduled + 40);
  assert.ok(one.dueAt >= performance.now() + ENDPOINT_LIMITS.everyMs - 100);

  // And a watch that ends gives its request up.
  hang = true;
  await due(watches, adapter);
  await sleep(5);
  assert.equal(signals[2].aborted, false);
  await watches.closeAll();
  assert.equal(signals[2].aborted, true);
});

// A session whose browser is this test: what it is sent, and the events
// the test has it told of.
function wiredSession(answer) {
  const session = new CdpSession(
    {
      targetId: "target-1",
      title: "Board",
      url: "https://example.com/board",
      webSocketDebuggerUrl: "ws://127.0.0.1/devtools/page/target-1",
    },
    { config: { browserFamily: "chromium" } },
  );
  session.sent = [];
  session.send = async (method, params) => {
    session.sent.push({ method, params });
    return answer(method, params);
  };
  // The browser tells of the world it made.
  session.tellWorld = (id, uniqueId, name = "mcp-browser-dev-tools-endpoint") =>
    session.trackFrameEvent(
      "Runtime.executionContextCreated",
      { context: { id, uniqueId, name, auxData: { frameId: "frame-1" } } },
      null,
    );
  return session;
}
const SPEC = {
  name: "issues",
  url: "https://example.com/api/issues",
  items: ["issues"],
  fields: { id: ["id"] },
  where: {},
  key: ["id"],
  maxBytes: 1000,
  timeoutMs: 1000,
};
const browserAnswers = (method) =>
  method === "Page.getFrameTree"
    ? { frameTree: { frame: { id: "frame-1" } } }
    : method === "Page.createIsolatedWorld"
      ? { executionContextId: 7 }
      : {
          result: {
            value: JSON.stringify({
              origin: "https://example.com",
              outside: true,
            }),
          },
        };

test("the endpoint's world is named to the browser by its unique id, also when the browser tells of it late", async () => {
  const session = wiredSession(browserAnswers);
  // Another world of the frame, and the page's own, are not it.
  session.tellWorld(7, "main.1", "");
  setTimeout(() => session.tellWorld(7, "world.7"), 300);
  const got = await session.readEndpoint(SPEC, {
    origin: "https://example.com",
  });
  assert.deepEqual(got, { origin: "https://example.com", outside: true });
  const evaluated = session.sent.at(-1);
  assert.equal(evaluated.method, "Runtime.evaluate");
  assert.equal(evaluated.params.uniqueContextId, "world.7");
  assert.equal(evaluated.params.contextId, undefined);
  // Known from then on: the next reading does not wait.
  const started = performance.now();
  await session.readEndpoint(SPEC, {});
  assert.ok(performance.now() - started < 100);
});

test("a world the browser tells of under another number, or not at all, is not asked", async () => {
  const session = wiredSession(browserAnswers);
  // The number is of a world that is gone: the frame has another now.
  session.tellWorld(9, "world.9");
  await assert.rejects(
    session.readEndpoint(SPEC, {}),
    /did not say which world the reading of an endpoint runs in/,
  );
  assert.equal(
    session.sent.some(({ method }) => method === "Runtime.evaluate"),
    false,
  );
  // A world that was destroyed is forgotten.
  session.tellWorld(7, "world.7");
  session.trackFrameEvent(
    "Runtime.executionContextDestroyed",
    { executionContextId: 7 },
    null,
  );
  assert.equal(session.endpointWorlds.size, 0);
  session.tellWorld(7, "world.7");
  assert.equal(session.endpointWorlds.size, 1);
  session.trackFrameEvent("Runtime.executionContextsCleared", {}, null);
  assert.equal(session.endpointWorlds.size, 0);
});

test("a reading that was given up before the world is known sends nothing to the page", async () => {
  const session = wiredSession(browserAnswers);
  const given = new AbortController();
  const reading = session.readEndpoint(SPEC, {}, { signal: given.signal });
  await sleep(30);
  given.abort();
  // The browser tells of the world only now.
  session.tellWorld(7, "world.7");
  await assert.rejects(reading, /was given up/);
  await sleep(30);
  assert.deepEqual(
    session.sent.map(({ method }) => method),
    ["Page.getFrameTree", "Page.createIsolatedWorld"],
  );
  // And one given up from the start asks the browser nothing.
  session.sent.length = 0;
  await assert.rejects(
    session.readEndpoint(SPEC, {}, { signal: given.signal }),
    /was given up/,
  );
  assert.deepEqual(session.sent, []);
});

test("a request that went out has used its turn at the address, whatever became of the answer", async (t) => {
  let answer = [];
  const adapter = site(() => answer);
  const ask = adapter.readEndpoint;
  let asked = false;
  adapter.readEndpoint = async (...args) => {
    const got = await ask(...args);
    return got.outside && asked ? { ...got, asked: true } : got;
  };
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  await arm(watches, { once: false });
  const state = () =>
    watches.endpointGate.addresses.get("https://example.com/api/issues");
  // The page left its pin while the answer was on its way.
  answer = { outside: true };
  asked = true;
  await due(watches, adapter);
  assert.equal(watches.byName.get("board").away, true);
  assert.ok(state().lastAt > performance.now() - 1000);
  assert.equal(state().busy.size, 0);
});

test("a watch that ends waits for no address any more", async (t) => {
  const adapter = site(() => []);
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  await arm(watches, { once: false });
  await arm(watches, { once: false, name: "other" });
  const other = watches.byName.get("other");
  other.set.entries[0].dueAt = 0;
  await watches.look(other);
  const state = watches.endpointGate.addresses.get(
    "https://example.com/api/issues",
  );
  assert.equal(state.waiting.length, 1);
  await watches.unwatch("other");
  assert.equal(state.waiting.length, 0);
});

test("a dry run that is given up sends nothing more to the page", async (t) => {
  const signals = [];
  const adapter = site(() => new Promise(() => {}));
  const ask = adapter.readEndpoint;
  adapter.readEndpoint = (sessionId, spec, pin, extra) => {
    signals.push(extra?.signal);
    return ask(sessionId, spec, pin);
  };
  const watches = registry(adapter, { readTimeoutMs: 30 });
  t.after(() => watches.closeAll());
  await assert.rejects(
    arm(
      watches,
      { tab: "own", url: "https://example.com/board", sessionId: undefined },
      { dry: true },
    ),
    /the page did not answer the reading/,
  );
  assert.equal(signals.length, 1);
  assert.equal(signals[0].aborted, true);
});

test("a watch that its first item uses up begins no other reading in the look that reported it", async (t) => {
  const list = [];
  const adapter = site(() => [...list]);
  const watches = registry(adapter);
  t.after(() => watches.closeAll());
  const armed = await arm(watches, {
    once: true,
    triggers: [
      { name: "rows", items: ".row" },
      issues,
      { ...issues, name: "more", fetch: { url: "/api/more" } },
    ],
  });
  assert.equal(adapter.readings, 1);
  assert.equal(adapter.asked.length, 2);
  // The first endpoint has something new.
  list.push(entry("A-1"));
  await due(watches, adapter);
  const first = await watches.pull({ since: armed.cursor, timeoutMs: 100 });
  assert.equal(first.event.trigger, "issues");
  // That was its last reading: the other endpoint was not asked after
  // it, nor the page read.
  assert.equal(adapter.asked.length, 3);
  assert.equal(adapter.readings, 1);
  const last = await watches.pull({ since: first.cursor, timeoutMs: 100 });
  assert.equal(last.event.ended, "once");
});

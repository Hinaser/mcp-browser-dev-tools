import test from "node:test";

import assert from "node:assert/strict";

import { retryUntilActionable } from "./action-retry.mjs";
import { loadConfig } from "./config.mjs";
import {
  HANDLER_BURST,
  HANDLER_MAX_RUNS,
  HandlerSet,
  HandlerStop,
  prepareHandlers,
} from "./handlers.mjs";
import { McpBrowserDevToolsServer } from "./mcp-server.mjs";
import { callRunSteps, createFakeManager } from "./mcp-test-support.mjs";
import { ELEMENT_NOT_ACTIONABLE } from "./page-context.mjs";
import { waitForPageCondition } from "./wait-for.mjs";

function createServer(manager = createFakeManager()) {
  return new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "all" }),
    browserAdapter: manager,
  });
}

const clickInside = (selector) => ({
  tool: "click",
  arguments: { selector },
});

// A page whose readings are scripted: each readTriggers call takes the next
// reading (the last one repeats), for a single handler. Items stay as the
// reading saw them unless a test overrides readTriggerItem, and a condition
// holds when matches says so.
function scriptedPage(readings, overrides = {}) {
  const calls = { clicks: [], conditions: [], readings: 0 };
  let index = 0;
  let currentDocument = "doc-1";
  const adapter = {
    matches: () => true,
    async readTriggers(sessionId, triggers) {
      calls.readings += 1;
      const reading = readings[Math.min(index, readings.length - 1)];
      index += 1;
      const { documentId = "doc-1", ...items } = reading;
      currentDocument = documentId;
      return {
        documentId,
        triggers: triggers.map(({ name }) => ({ name, invalid: 0, ...items })),
      };
    },
    async readTriggerItem(sessionId, ref, query) {
      if (query.condition) {
        calls.conditions.push({ ref, ...query.condition });
        return { found: true, matched: adapter.matches(query.condition) };
      }
      if (!query.trigger) {
        return { found: true };
      }
      return {
        found: true,
        passes: true,
        key: query.trigger.key === "presence" ? "presence" : `["${ref}"]`,
        fields: { text: `text of ${ref}` },
      };
    },
    ...overrides,
  };
  // An item is read in the document of the last reading, unless a test
  // says otherwise.
  const readTriggerItem = adapter.readTriggerItem;
  adapter.readTriggerItem = async (...args) => {
    const now = await readTriggerItem(...args);
    return now.found ? { documentId: currentDocument, ...now } : now;
  };
  const tools = new Map([
    [
      "click",
      {
        definition: { inputSchema: { type: "object" } },
        handler: async (args) => {
          calls.clicks.push(args.selector);
          return { clicked: true };
        },
      },
    ],
  ]);
  return { adapter, calls, getTools: () => tools };
}

const item = (ref) => ({
  ref,
  key: `["${ref}"]`,
  fields: { text: `text of ${ref}` },
});

function handlerSet(page, handler) {
  const [prepared] = prepareHandlers([handler], {
    getTools: page.getTools,
    sessionId: "session-1",
  });
  return new HandlerSet({
    handlers: [prepared],
    sessionId: "session-1",
    browserAdapter: page.adapter,
    getTools: page.getTools,
  });
}

test("handlers are validated before any step runs", async () => {
  const manager = createFakeManager();
  let clicks = 0;
  const click = manager.click;
  manager.click = async (...args) => {
    clicks += 1;
    return click.apply(manager, args);
  };
  const server = createServer(manager);
  const attempt = async (handler) => {
    const response = await callRunSteps(server, {
      sessionId: "session-1",
      steps: [{ tool: "click", arguments: { selector: "#save" } }],
      handlers: [handler],
    });
    return response.error?.message ?? "";
  };
  const base = { name: "banner", items: "role=dialog" };
  const withStep = (step) => ({ ...base, steps: [step] });

  assert.match(
    await attempt(withStep({ tool: "navigate", arguments: { url: "/" } })),
    /must be one of if, return, click, hover, type, select/,
  );
  assert.match(
    await attempt(withStep({ tool: "evaluate_js", arguments: {} })),
    /must be one of/,
  );
  assert.match(
    await attempt(withStep({ tool: "click", arguments: { x: 1, y: 2 } })),
    /cannot use x and y/,
  );
  assert.match(
    await attempt(withStep(clickInside("ref=e3"))),
    /cannot be a ref/,
  );
  assert.match(await attempt(withStep(clickInside("e3"))), /cannot be a ref/);
  assert.match(
    await attempt(
      withStep({
        tool: "if",
        arguments: { condition: { expression: "true" }, then: [] },
      }),
    ),
    /expression/,
  );
  assert.match(
    await attempt(
      withStep({
        tool: "if",
        arguments: { condition: { textIncludes: "x" }, timeoutMs: 500 },
      }),
    ),
    /timeoutMs/,
  );
  assert.match(
    await attempt(
      withStep({
        tool: "click",
        arguments: { selector: "text=OK", timeoutMs: 9000 },
      }),
    ),
    /timeoutMs is not allowed/,
  );
  assert.match(
    await attempt(
      withStep({ tool: "if", arguments: { condition: {}, then: [] } }),
    ),
    /requires at least one of/,
  );
  assert.match(
    await attempt(
      withStep({
        tool: "if",
        arguments: {
          condition: { state: "hidden", textIncludes: "x" },
          then: [],
        },
      }),
    ),
    /cannot be combined with state hidden/,
  );
  assert.match(await attempt({ ...base, name: "Banner!" }), /name must be/);
  assert.match(await attempt({ ...base, items: "ref=e2" }), /not a ref/);
  assert.match(await attempt({ ...base, items: "e2" }), /not a ref/);
  assert.match(
    await attempt({ ...base, where: { from: { includes: "a" } } }),
    /where\.from is not one of fields/,
  );
  assert.match(await attempt({ ...base, key: ["missing"] }), /key must be/);
  assert.match(
    await attempt({ ...base, existing: "sometimes" }),
    /existing must be one of/,
  );
  assert.equal(clicks, 0, "nothing ran");

  const twice = await callRunSteps(server, {
    sessionId: "session-1",
    steps: [{ tool: "click", arguments: { selector: "#save" } }],
    handlers: [base, base],
  });
  assert.match(twice.error.message, /repeats banner/);
});

test("a handler acts once on an item and again only after it went away", async () => {
  const page = scriptedPage([
    { items: [item("e1")] },
    { items: [item("e1")] },
    { items: [] },
    { items: [item("e1")] },
  ]);
  const set = handlerSet(page, {
    name: "banner",
    items: "role=dialog",
    steps: [clickInside("text=Close")],
  });

  assert.equal(await set.check(), true);
  assert.equal(await set.check(), false, "still there: not again");
  assert.equal(await set.check(), false, "gone");
  assert.equal(await set.check(), true, "back: again");
  assert.deepEqual(page.calls.clicks, [
    "ref=e1 >> text=Close",
    "ref=e1 >> text=Close",
  ]);
  assert.deepEqual(set.summary(), { handled: { banner: 2 } });
});

test("refire never and existing baseline", async () => {
  const never = scriptedPage([
    { items: [item("e1")] },
    { items: [] },
    { items: [item("e1")] },
  ]);
  const once = handlerSet(never, {
    name: "banner",
    items: "role=dialog",
    refire: "never",
    steps: [clickInside("text=Close")],
  });
  await once.check();
  await once.check();
  await once.check();
  assert.equal(never.calls.clicks.length, 1);

  const present = scriptedPage([
    { items: [item("e1")] },
    { items: [item("e1"), item("e2")] },
  ]);
  const later = handlerSet(present, {
    name: "banner",
    items: "role=dialog",
    existing: "baseline",
    steps: [clickInside("text=Close")],
  });
  assert.equal(await later.check(), false, "what was there is the baseline");
  assert.equal(await later.check(), true);
  assert.deepEqual(present.calls.clicks, ["ref=e2 >> text=Close"]);
});

test("a handler with no selector acts on the item itself", async () => {
  const page = scriptedPage([{ items: [item("e4")] }]);
  const set = handlerSet(page, {
    name: "toast",
    items: ".toast",
    steps: [
      {
        tool: "if",
        arguments: {
          condition: { textIncludes: "Undo" },
          then: [{ tool: "click", arguments: {} }],
        },
      },
    ],
  });
  await set.check();
  assert.deepEqual(page.calls.conditions, [
    { ref: "e4", textIncludes: "Undo" },
  ]);
  assert.deepEqual(page.calls.clicks, ["ref=e4"]);
});

test("steps that send no action count as ignored", async () => {
  const page = scriptedPage([{ items: [item("e1")] }], {
    matches: () => false,
  });
  const set = handlerSet(page, {
    name: "banner",
    items: "role=dialog",
    steps: [
      {
        tool: "if",
        arguments: {
          condition: { textIncludes: "cookies" },
          then: [clickInside("text=Reject all")],
        },
      },
    ],
  });
  assert.equal(await set.check(), false);
  assert.deepEqual(page.calls.clicks, []);
  assert.deepEqual(set.summary(), { ignored: 1 });
});

test("an item that changed before its action is stale and may fire again", async () => {
  let gone = true;
  const page = scriptedPage([{ items: [item("e1")] }], {
    async readTriggerItem(sessionId, ref) {
      return gone
        ? { found: false }
        : {
            found: true,
            passes: true,
            key: `["${ref}"]`,
            fields: { text: "x" },
          };
    },
  });
  const set = handlerSet(page, {
    name: "banner",
    items: "role=dialog",
    steps: [clickInside("text=Close")],
  });
  assert.equal(await set.check(), false);
  assert.deepEqual(page.calls.clicks, [], "nothing was clicked");
  assert.deepEqual(set.summary(), { stale: 1 });

  gone = false;
  assert.equal(await set.check(), true, "the same key fires once it is back");
  assert.equal(page.calls.clicks.length, 1);
});

test("a stale ref from an action or a condition is stale, not a failure", async () => {
  const page = scriptedPage([{ items: [item("e1")] }]);
  page.getTools().get("click").handler = async () => ({
    found: false,
    error: 'Part "ref=e1" of the locator: Stale ref e1: its element left',
  });
  const set = handlerSet(page, {
    name: "banner",
    items: "role=dialog",
    steps: [clickInside("text=Close")],
  });
  assert.equal(await set.check(), false);
  assert.deepEqual(set.summary(), { stale: 1 });
});

test("a failed handler step fails the check and names the handler", async () => {
  const page = scriptedPage([{ items: [item("e1")] }]);
  page.getTools().get("click").handler = async () => ({ found: false });
  const set = handlerSet(page, {
    name: "banner",
    items: "role=dialog",
    steps: [clickInside("text=Close")],
  });
  await assert.rejects(
    set.check(),
    /handler banner: no element matches text=Close inside the item/,
  );
});

test("return stops with the item's fields and what it read", async () => {
  const page = scriptedPage([{ items: [item("e1")] }], {
    async readTriggerItem(sessionId, ref, query) {
      if (query.trigger.key !== "presence") {
        return { found: true, passes: true, key: `["${ref}"]`, fields: {} };
      }
      assert.deepEqual(query.trigger, {
        fields: { message: { selector: "p" } },
        where: {},
        key: "presence",
      });
      return {
        found: true,
        passes: true,
        key: "presence",
        fields: { message: "Payment failed" },
      };
    },
  });
  const set = handlerSet(page, {
    name: "errors",
    items: "role=alert",
    steps: [
      {
        tool: "return",
        arguments: {
          read: { message: { selector: "p" } },
          value: { kind: "payment", message: "overridden" },
        },
      },
    ],
  });
  await assert.rejects(set.check(), (error) => {
    assert.ok(error instanceof HandlerStop);
    assert.equal(error.handler, "errors");
    assert.deepEqual(error.detail, {
      fields: { text: "text of e1" },
      returned: { message: "overridden", kind: "payment" },
    });
    return true;
  });
});

test("too many new items at once is a fault, not that many reactions", async () => {
  const many = Array.from({ length: HANDLER_BURST + 1 }, (_, index) =>
    item(`e${index + 1}`),
  );
  const page = scriptedPage([
    { items: many },
    { items: [...many, item("e99")] },
  ]);
  const set = handlerSet(page, {
    name: "rows",
    items: "tr",
    steps: [clickInside("text=Close")],
  });
  assert.equal(await set.check(), false);
  assert.equal(await set.check(), false, "off: a later new item is left too");
  assert.equal(page.calls.readings, 1);
  assert.deepEqual(page.calls.clicks, []);
  assert.deepEqual(set.summary(), {
    handlerFaults: [{ name: "rows", kind: "burst", dropped: many.length }],
  });
});

test("a handler that keeps firing is turned off", async () => {
  // A new item in every reading: the page brings the trigger back each time.
  const readings = Array.from({ length: HANDLER_MAX_RUNS + 2 }, (_, index) => ({
    items: [item(`e${index + 1}`)],
  }));
  const page = scriptedPage(readings);
  const set = handlerSet(page, {
    name: "banner",
    items: "role=dialog",
    steps: [clickInside("text=Close")],
  });
  for (let round = 0; round < readings.length; round += 1) {
    await set.check();
  }
  assert.equal(page.calls.clicks.length, HANDLER_MAX_RUNS);
  assert.equal(page.calls.readings, HANDLER_MAX_RUNS + 1, "off: no more reads");
  assert.deepEqual(set.summary().handlerFaults, [
    { name: "banner", kind: "max-runs", runs: HANDLER_MAX_RUNS },
  ]);
});

test("a bad items selector and items without a key field are faults", async () => {
  const broken = scriptedPage([{ items: [], error: "Invalid selector" }]);
  const first = handlerSet(broken, { name: "banner", items: "div[" });
  assert.equal(await first.check(), false);
  assert.deepEqual(first.summary().handlerFaults, [
    { name: "banner", kind: "invalid-items", error: "Invalid selector" },
  ]);

  const keyless = scriptedPage([{ items: [], invalid: 3 }]);
  const second = handlerSet(keyless, {
    name: "rows",
    items: "tr",
    fields: { id: { attr: "data-id" } },
  });
  assert.equal(await second.check(), false);
  assert.equal(second.summary().handlerFaults[0].kind, "invalid-items");
});

test("a reaction whose own action removes the item is handled, not replayed", async () => {
  let there = true;
  const page = scriptedPage([{ items: [item("e1")] }], {
    async readTriggerItem(sessionId, ref, query) {
      if (!there) {
        return { found: false };
      }
      return query.trigger
        ? { found: true, passes: true, key: `["${ref}"]`, fields: {} }
        : { found: true };
    },
  });
  page.getTools().get("click").handler = async (args) => {
    page.calls.clicks.push(args.selector);
    // The first click closes the dialog.
    there = false;
    return { clicked: true };
  };
  const set = handlerSet(page, {
    name: "banner",
    items: "role=dialog",
    steps: [clickInside("text=Reject all"), clickInside("text=Done")],
  });
  assert.equal(await set.check(), true);
  assert.equal(await set.check(), false, "the key stays seen");
  assert.deepEqual(page.calls.clicks, ["ref=e1 >> text=Reject all"]);
  assert.deepEqual(set.summary(), { handled: { banner: 1 } });
});

test("a later action only needs the item to be there still", async () => {
  let key = '["e1"]';
  const page = scriptedPage([{ items: [item("e1")] }], {
    async readTriggerItem(sessionId, ref, query) {
      return query.trigger
        ? { found: true, passes: true, key, fields: {} }
        : { found: true };
    },
  });
  page.getTools().get("click").handler = async (args) => {
    page.calls.clicks.push(args.selector);
    // Acting on the dialog changes its text, and so its key.
    key = '["e1 changed"]';
    return { clicked: true };
  };
  const set = handlerSet(page, {
    name: "form",
    items: "role=dialog",
    steps: [clickInside("text=Next"), clickInside("text=Finish")],
  });
  assert.equal(await set.check(), true);
  assert.equal(page.calls.clicks.length, 2);
});

test("an item that changes while its action waits is not acted on", async () => {
  let key = '["e1"]';
  const page = scriptedPage([{ items: [item("e1")] }], {
    async readTriggerItem() {
      return { found: true, passes: true, key, fields: {} };
    },
  });
  const blocked = Object.assign(new Error("covered"), {
    code: ELEMENT_NOT_ACTIONABLE,
  });
  let attempts = 0;
  // The tool's own retry loop: blocked at first, and during the wait before
  // the next try the dialog becomes another one.
  page.getTools().get("click").handler = (args, options) =>
    retryUntilActionable(
      async () => {
        attempts += 1;
        if (attempts === 1) {
          setTimeout(() => {
            key = '["another dialog"]';
          }, 30);
          throw blocked;
        }
        page.calls.clicks.push(args.selector);
        return { clicked: true };
      },
      2000,
      options,
    );
  const set = handlerSet(page, {
    name: "banner",
    items: "role=dialog",
    steps: [clickInside("text=OK")],
  });
  assert.equal(await set.check(), false);
  assert.equal(attempts, 1, "the retry was not made");
  assert.deepEqual(page.calls.clicks, []);
  assert.deepEqual(set.summary(), { stale: 1 });
});

test("an item an earlier handler removed does not fire", async () => {
  const page = scriptedPage([{ items: [item("e1")] }], {
    async readTriggerItem() {
      return { found: false };
    },
  });
  const set = handlerSet(page, { name: "errors", items: "role=alert" });
  assert.equal(await set.check(), false, "no stop for what is gone");
  assert.deepEqual(set.summary(), { stale: 1 });
});

test("the same item in a new document is new", async () => {
  const page = scriptedPage([
    { items: [item("e1")] },
    { items: [item("e1")] },
    { items: [item("e1")], documentId: "doc-2" },
  ]);
  const set = handlerSet(page, {
    name: "banner",
    items: "role=dialog",
    steps: [clickInside("text=Reject all")],
  });
  await set.check();
  await set.check();
  assert.equal(page.calls.clicks.length, 1);
  assert.equal(await set.check(), true, "the next page's banner");
  assert.equal(page.calls.clicks.length, 2);
});

test("a reading that leaves elements out does not show an item is gone", async () => {
  const page = scriptedPage([
    { items: [item("e1")] },
    { items: [], truncated: true },
    { items: [item("e1")] },
  ]);
  const set = handlerSet(page, {
    name: "rows",
    items: "tr",
    steps: [clickInside("text=Open")],
  });
  await set.check();
  await set.check();
  await set.check();
  assert.equal(page.calls.clicks.length, 1, "it never went away");
  assert.deepEqual(set.summary().handlerFaults, [
    {
      name: "rows",
      kind: "item-limit",
      error: "more elements match items than one check reads",
    },
  ]);
});

test("an action found blocked lets handlers act and tries again", async () => {
  const blocked = Object.assign(new Error("covered"), {
    code: ELEMENT_NOT_ACTIONABLE,
  });
  let covered = true;
  let attempts = 0;
  const result = await retryUntilActionable(
    async () => {
      attempts += 1;
      if (covered) {
        throw blocked;
      }
      return { clicked: true };
    },
    2000,
    {
      onBlocked: async () => {
        covered = false;
        return true;
      },
    },
  );
  assert.equal(attempts, 2);
  assert.equal(result.clicked, true);

  // With no time left, a handler that just acted still earns one try.
  covered = true;
  attempts = 0;
  const graced = await retryUntilActionable(
    async () => {
      attempts += 1;
      if (covered) {
        throw blocked;
      }
      return { clicked: true };
    },
    0,
    {
      onBlocked: async () => {
        covered = false;
        return true;
      },
    },
  );
  assert.equal(attempts, 2);
  assert.equal(graced.clicked, true);

  // A missing element is the other way to be blocked.
  let missing = true;
  const found = await retryUntilActionable(
    async () => (missing ? { found: false } : { found: true }),
    2000,
    {
      onBlocked: async () => {
        missing = false;
        return true;
      },
    },
  );
  assert.equal(found.found, true);

  // The time a handler takes is not taken from the action's own.
  let slow = true;
  const patient = await retryUntilActionable(
    async () => {
      if (slow) {
        throw blocked;
      }
      return { clicked: true };
    },
    150,
    {
      onBlocked: async () => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        slow = false;
        return false;
      },
    },
  );
  assert.equal(patient.clicked, true);

  // One that did not act does not: the action fails when its time is up.
  let asked = 0;
  await assert.rejects(
    retryUntilActionable(
      async () => {
        throw blocked;
      },
      0,
      {
        onBlocked: async () => {
          asked += 1;
          return false;
        },
      },
    ),
    /covered/,
  );
  assert.equal(asked, 1);
});

test("run_steps reports what its handlers did and stops on a return", async () => {
  const manager = createFakeManager();
  let readings = 0;
  manager.readTriggers = async (sessionId, triggers) => {
    readings += 1;
    return {
      documentId: "doc-1",
      triggers: triggers.map(({ name }) => ({
        name,
        invalid: 0,
        // The error dialog is there from the second step on: the first
        // reading is taken before the batch starts.
        items: name === "errors" && readings >= 3 ? [item("e9")] : [],
      })),
    };
  };
  manager.readTriggerItem = async (sessionId, ref) => ({
    found: true,
    documentId: "doc-1",
    passes: true,
    key: `["${ref}"]`,
    fields: {},
  });
  const server = createServer(manager);
  const response = await callRunSteps(server, {
    sessionId: "session-1",
    continueOnError: true,
    steps: [
      { tool: "click", arguments: { selector: "#pay" } },
      { tool: "click", arguments: { selector: "#next" } },
      { tool: "click", arguments: { selector: "#never" } },
    ],
    handlers: [
      { name: "banner", items: ".banner", steps: [clickInside("text=OK")] },
      { name: "errors", items: "role=alert" },
    ],
  });
  const result = response.result.structuredContent;
  assert.equal(result.ok, false);
  assert.equal(result.ranSteps, 2, "continueOnError does not run past it");
  assert.equal(result.skippedSteps, 1);
  assert.equal(result.steps[1].error, "stopped by handler errors");
  assert.deepEqual(result.stoppedByHandler, {
    name: "errors",
    fields: { text: "text of e9" },
  });
  assert.equal(result.page, undefined);
});

test("handlers are checked before a repeat's until and after the last step", async () => {
  const manager = createFakeManager();
  let readings = 0;
  manager.readTriggers = async (sessionId, triggers) => {
    readings += 1;
    return {
      documentId: "doc-1",
      triggers: triggers.map(({ name }) => ({ name, invalid: 0, items: [] })),
    };
  };
  const server = createServer(manager);
  const repeated = await callRunSteps(server, {
    sessionId: "session-1",
    steps: [
      {
        tool: "repeat",
        arguments: {
          steps: [{ tool: "sleep", arguments: { ms: 1 } }],
          until: { urlIncludes: "dashboard" },
          max: 2,
        },
      },
    ],
    handlers: [{ name: "errors", items: "role=alert" }],
  });
  assert.equal(repeated.result.structuredContent.ok, true);
  // Batch entry, before the sleep, before until, and after the last step.
  assert.equal(readings, 4);

  // What the last step brings up is still seen.
  let late = false;
  manager.readTriggers = async (sessionId, triggers) => ({
    documentId: "doc-1",
    triggers: triggers.map(({ name }) => ({
      name,
      invalid: 0,
      items: late ? [item("e7")] : [],
    })),
  });
  manager.readTriggerItem = async (sessionId, ref) => ({
    found: true,
    documentId: "doc-1",
    passes: true,
    key: `["${ref}"]`,
    fields: {},
  });
  const click = manager.click;
  manager.click = async (...args) => {
    late = true;
    return click.apply(manager, args);
  };
  const last = await callRunSteps(server, {
    sessionId: "session-1",
    steps: [{ tool: "click", arguments: { selector: "#pay" } }],
    handlers: [{ name: "errors", items: "role=alert" }],
  });
  const result = last.result.structuredContent;
  assert.equal(result.ok, false);
  assert.equal(result.ranSteps, 1);
  assert.equal(result.steps[0].ok, true);
  assert.deepEqual(result.stoppedByHandler, {
    name: "errors",
    fields: { text: "text of e7" },
  });
});

test("the time handlers take is not taken from a wait_for or a polling if", async () => {
  // wait_for: 100 ms to wait, a hook that takes 150 ms, a condition that
  // holds at the second look.
  let looks = 0;
  const waited = await waitForPageCondition({
    getPageState: async () => ({ url: "https://example.com" }),
    inspectElement: async () => {
      looks += 1;
      return looks >= 2
        ? { found: true, node: { visible: true } }
        : { found: false };
    },
    evaluate: async () => null,
    options: { selector: "#done", timeoutMs: 100, pollIntervalMs: 10 },
    onPoll: () => new Promise((resolve) => setTimeout(resolve, 150)),
  });
  assert.equal(waited.matched, true);

  // if with timeoutMs: the same, with the handlers' reading as what takes
  // the time.
  const manager = createFakeManager();
  manager.readTriggers = async (sessionId, triggers) => {
    await new Promise((resolve) => setTimeout(resolve, 150));
    return {
      documentId: "doc-1",
      triggers: triggers.map(({ name }) => ({ name, invalid: 0, items: [] })),
    };
  };
  let inspected = 0;
  manager.inspectElement = async (sessionId, selector) => {
    inspected += 1;
    return inspected >= 2
      ? { sessionId, selector, found: true, node: { visible: true } }
      : { sessionId, selector, found: false };
  };
  const response = await callRunSteps(createServer(manager), {
    sessionId: "session-1",
    steps: [
      {
        tool: "if",
        arguments: {
          condition: { selector: "#done" },
          then: [],
          timeoutMs: 100,
        },
      },
    ],
    handlers: [{ name: "errors", items: "role=alert" }],
  });
  const [step] = response.result.structuredContent.steps;
  assert.equal(step.result.matched, true, JSON.stringify(step));
});

test("handlers are checked before a sleep", async () => {
  const manager = createFakeManager();
  manager.readTriggers = async (sessionId, triggers) => ({
    documentId: "doc-1",
    triggers: triggers.map(({ name }) => ({
      name,
      invalid: 0,
      items: [item("e3")],
    })),
  });
  manager.readTriggerItem = async (sessionId, ref) => ({
    found: true,
    documentId: "doc-1",
    passes: true,
    key: `["${ref}"]`,
    fields: {},
  });
  let first = true;
  const original = manager.readTriggers;
  manager.readTriggers = async (...args) => {
    const reading = await original(...args);
    if (first) {
      // Nothing yet at the check before the batch starts.
      first = false;
      reading.triggers.forEach((trigger) => {
        trigger.items = [];
      });
    }
    return reading;
  };
  const startedAt = Date.now();
  const response = await callRunSteps(createServer(manager), {
    sessionId: "session-1",
    steps: [
      { tool: "sleep", arguments: { ms: 1 } },
      { tool: "sleep", arguments: { ms: 5000 } },
    ],
    handlers: [{ name: "errors", items: "role=alert" }],
  });
  const result = response.result.structuredContent;
  assert.ok(Date.now() - startedAt < 2000, "the long sleep never started");
  assert.equal(result.stoppedByHandler.name, "errors");
  assert.equal(result.ranSteps, 1);
});

test("a handler acting after the last step leaves nothing watching the page", async () => {
  const manager = createFakeManager();
  let started = 0;
  let stopped = 0;
  manager.trackChanges = async (sessionId, phase) => {
    if (phase === "baseline") {
      started += 1;
      return { tracking: true, documentId: "doc-1" };
    }
    if (phase === "stop") {
      stopped += 1;
      return {};
    }
    if (phase === "status") {
      return { document: "same", quietMs: 1000 };
    }
    return {
      newDocument: false,
      added: { lines: [], more: 0 },
      removed: { lines: [], more: 0 },
      updated: { lines: [], more: 0 },
      text: { items: [], more: 0 },
    };
  };
  manager.getEvents = async () => [];
  // The dialog comes up only once the steps are done.
  let done = false;
  manager.readText = async (sessionId) => {
    done = true;
    return { sessionId, text: "Saved" };
  };
  manager.readTriggers = async (sessionId, triggers) => ({
    documentId: "doc-1",
    triggers: triggers.map(({ name }) => ({
      name,
      invalid: 0,
      items: done ? [item("e5")] : [],
    })),
  });
  manager.readTriggerItem = async (sessionId, ref) => ({
    found: true,
    documentId: "doc-1",
    passes: true,
    key: `["${ref}"]`,
    fields: {},
  });
  const response = await callRunSteps(createServer(manager), {
    sessionId: "session-1",
    steps: [
      { tool: "click", arguments: { selector: "#save" } },
      { tool: "read_text", arguments: {} },
    ],
    handlers: [
      { name: "banner", items: "role=dialog", steps: [clickInside("text=OK")] },
    ],
  });
  const result = response.result.structuredContent;
  assert.equal(result.ok, true, JSON.stringify(result.steps));
  assert.deepEqual(result.handled, { banner: 1 });
  assert.ok(started > 0, "the batch watched the page");
  // The batch's own baseline ends with its report, the watches with stop.
  assert.equal(
    started - 1,
    stopped,
    "every watch that was started was stopped",
  );
});

test("a handler with an empty steps list is refused", async () => {
  const response = await callRunSteps(createServer(), {
    sessionId: "session-1",
    steps: [{ tool: "click", arguments: { selector: "#save" } }],
    handlers: [{ name: "banner", items: "role=dialog", steps: [] }],
  });
  assert.match(response.error.message, /steps must have a step/);
});

test("an item read in another document is stale", async () => {
  // The ref names something in the page that was loaded meanwhile.
  const page = scriptedPage([{ items: [item("e1")] }], {
    async readTriggerItem(sessionId, ref) {
      return {
        found: true,
        documentId: "doc-2",
        passes: true,
        key: `["${ref}"]`,
        fields: {},
      };
    },
  });
  const set = handlerSet(page, {
    name: "banner",
    items: "role=dialog",
    steps: [clickInside("text=OK")],
  });
  assert.equal(await set.check(), false);
  assert.deepEqual(page.calls.clicks, []);
  assert.deepEqual(set.summary(), { stale: 1 });
});

test("a handler that fails where no step waits is reported with its name", async () => {
  const manager = createFakeManager();
  let done = false;
  manager.readTriggers = async (sessionId, triggers) => ({
    documentId: "doc-1",
    triggers: triggers.map(({ name }) => ({
      name,
      invalid: 0,
      items: done ? [item("e5")] : [],
    })),
  });
  manager.readTriggerItem = async (sessionId, ref) => ({
    found: true,
    documentId: "doc-1",
    passes: true,
    key: `["${ref}"]`,
    fields: {},
  });
  // The step's own click works; the handler's, on its item, finds nothing.
  const click = manager.click;
  manager.click = async (sessionId, target, ...rest) => {
    if (String(target.selector ?? target).startsWith("ref=e5")) {
      return { found: false };
    }
    done = true;
    return click.call(manager, sessionId, target, ...rest);
  };
  const response = await callRunSteps(createServer(manager), {
    sessionId: "session-1",
    steps: [{ tool: "click", arguments: { selector: "#save" } }],
    handlers: [
      { name: "banner", items: "role=dialog", steps: [clickInside("text=OK")] },
    ],
  });
  const result = response.result.structuredContent;
  assert.equal(result.ok, true, "the steps did what was asked");
  assert.equal(result.handlerFaults.length, 1);
  assert.equal(result.handlerFaults[0].name, "banner");
  assert.equal(result.handlerFaults[0].kind, "steps-failed");
  assert.match(result.handlerFaults[0].error, /^handler banner: /);
});

test("after a failed step the handlers are not checked again", async () => {
  const manager = createFakeManager();
  let readings = 0;
  manager.readTriggers = async (sessionId, triggers) => {
    readings += 1;
    return {
      documentId: "doc-1",
      triggers: triggers.map(({ name }) => ({ name, invalid: 0, items: [] })),
    };
  };
  manager.click = async () => ({ found: false, error: "Invalid selector" });
  const response = await callRunSteps(createServer(manager), {
    sessionId: "session-1",
    steps: [{ tool: "click", arguments: { selector: "#save" } }],
    handlers: [{ name: "errors", items: "role=alert" }],
  });
  const result = response.result.structuredContent;
  assert.equal(result.ok, false);
  // Before the batch and before its one step; none after the failure.
  assert.equal(readings, 2);
});

test("an if that looks once checks handlers after the page has settled", async () => {
  const manager = createFakeManager();
  const order = [];
  manager.trackChanges = async (sessionId, phase) => {
    if (phase === "status") {
      order.push("settled");
      return { document: "same", quietMs: 1000 };
    }
    return phase === "baseline"
      ? { tracking: true, documentId: "doc-1" }
      : {
          newDocument: false,
          added: { lines: [], more: 0 },
          removed: { lines: [], more: 0 },
          updated: { lines: [], more: 0 },
          text: { items: [], more: 0 },
        };
  };
  manager.getEvents = async () => [];
  manager.readTriggers = async (sessionId, triggers) => {
    order.push("handlers");
    return {
      documentId: "doc-1",
      triggers: triggers.map(({ name }) => ({ name, invalid: 0, items: [] })),
    };
  };
  manager.inspectElement = async (sessionId, selector) => {
    order.push("condition");
    return { sessionId, selector, found: true, node: { visible: true } };
  };
  const response = await callRunSteps(createServer(manager), {
    sessionId: "session-1",
    steps: [
      { tool: "click", arguments: { selector: "#save" } },
      {
        tool: "if",
        arguments: { condition: { selector: "#saved" }, then: [] },
      },
    ],
    handlers: [{ name: "errors", items: "role=alert" }],
  });
  assert.equal(response.result.structuredContent.ok, true);
  // The page settles, then the handlers are checked, then the look.
  const look = order.indexOf("condition");
  assert.deepEqual(order.slice(look - 2, look + 1), [
    "settled",
    "handlers",
    "condition",
  ]);
});

test("in a batch, items that are back together are all taken as seen at that reading", async () => {
  const both = { items: [item("e1"), item("e2")] };
  const page = scriptedPage([both, { items: [] }, both, both]);
  // The click on the first item that is back fails.
  const click = page.getTools().get("click");
  click.handler = async (args) => {
    page.calls.clicks.push(args.selector);
    if (page.calls.clicks.length === 3) {
      throw new Error("covered by another element");
    }
    return { clicked: true };
  };
  const set = handlerSet(page, {
    name: "banner",
    items: "role=dialog",
    steps: [clickInside("text=Close")],
  });
  await set.check();
  await set.check();
  assert.equal(page.calls.clicks.length, 2);
  await assert.rejects(set.check(), /covered by another element/);
  // The second one was seen at that reading too: a batch that goes on
  // after the failure does not react to it later.
  await set.check();
  assert.equal(page.calls.clicks.length, 3);
});

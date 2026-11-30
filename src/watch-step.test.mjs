import test from "node:test";

import assert from "node:assert/strict";

import { loadConfig } from "./config.mjs";
import { HandlerSet, prepareHandlers } from "./handlers.mjs";
import { McpBrowserDevToolsServer } from "./mcp-server.mjs";
import {
  callRunSteps,
  callTool,
  createFakeManager,
} from "./mcp-test-support.mjs";
import { ELEMENT_NOT_ACTIONABLE } from "./page-context.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const item = (ref) => ({
  ref,
  key: `["${ref}"]`,
  fields: { text: `text of ${ref}` },
});

// A fake page for handlers: items(name, reading) says what each handler
// sees at each reading, counted from 1.
function watchedManager(items) {
  const manager = createFakeManager();
  manager.readings = 0;
  manager.origin = "https://example.com";
  manager.readTriggers = async (sessionId, triggers) => {
    manager.readings += 1;
    const reading = manager.readings;
    return {
      documentId: "doc-1",
      origin: manager.origin,
      triggers: triggers.map(({ name }) => ({
        name,
        invalid: 0,
        items: items(name, reading) ?? [],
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
  return manager;
}

function createServer(manager) {
  return new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "all" }),
    browserAdapter: manager,
  });
}

const run = async (manager, args) => {
  const response = await callRunSteps(createServer(manager), {
    sessionId: "session-1",
    ...args,
  });
  return response.error
    ? { error: response.error.message }
    : response.result.structuredContent;
};

const done = { name: "done", items: "#status" };
const watch = (extra = {}) => ({
  tool: "watch",
  arguments: { until: ["done"], everyMs: 250, ...extra },
});
const click = (selector) => ({ tool: "click", arguments: { selector } });

test("a watch step is checked before anything runs", async () => {
  const manager = watchedManager(() => []);
  const attempt = async (args) => (await run(manager, args)).error ?? "";

  assert.match(
    await attempt({ steps: [watch()] }),
    /needs handlers and is not a run_tabs step/,
  );
  assert.match(
    await attempt({
      steps: [{ tool: "watch", arguments: { until: ["other"] } }],
      handlers: [done],
    }),
    /until must name handlers of this call, each once: done/,
  );
  assert.match(
    await attempt({
      steps: [{ tool: "watch", arguments: { until: ["done", "done"] } }],
      handlers: [done],
    }),
    /each once/,
  );
  assert.match(
    await attempt({
      steps: [{ tool: "watch", arguments: {} }],
      handlers: [done],
    }),
    /until/,
  );
  assert.match(
    await attempt({ steps: [watch(), watch()], handlers: [done] }),
    /a batch takes one watch step/,
  );
  assert.match(
    await attempt({
      steps: [
        {
          tool: "if",
          arguments: { condition: { urlIncludes: "x" }, then: [watch()] },
        },
      ],
      handlers: [done],
    }),
    /must be a top-level step/,
  );
  assert.match(
    await attempt({
      steps: [watch({ timeoutMs: 700_000 })],
      handlers: [done],
    }),
    /timeoutMs/,
  );
  assert.match(
    await attempt({
      steps: [watch()],
      handlers: [
        {
          name: "banner",
          items: "role=dialog",
          steps: [{ tool: "watch", arguments: { until: ["done"] } }],
        },
        done,
      ],
    }),
    /must be one of if, return/,
  );
  assert.equal(manager.readings, 0, "nothing was read");

  const tabs = await callTool(createServer(manager), "run_tabs", {
    tabs: [{ sessionId: "session-1", steps: [watch()] }],
  });
  assert.match(tabs.error.message, /not a run_tabs step/);
});

test("watch waits until its goal returns and the batch goes on", async () => {
  // Entry, before the click, then the wait: the goal shows at the fifth.
  const manager = watchedManager((name, reading) =>
    name === "done" && reading >= 5 ? [item("e1")] : [],
  );
  const result = await run(manager, {
    steps: [click("#deploy"), watch(), click("#next")],
    handlers: [done],
  });
  assert.equal(result.ok, true, JSON.stringify(result.steps));
  assert.equal(result.ranSteps, 3);
  const step = result.steps[1];
  assert.deepEqual(step.result.goal, {
    name: "done",
    fields: { text: "text of e1" },
  });
  assert.ok(step.result.waitedMs >= 400, `waited ${step.result.waitedMs}`);
  assert.equal(result.stoppedByHandler, undefined);
  // Its job done, the goal is off: nothing reads it after the wait.
  const after = manager.readings;
  assert.equal(after, 5, "the step after the wait had no handler to check");
});

test("a goal seen before the watch step skips what is ahead of it", async () => {
  // The goal shows up when the first click finds its element covered.
  let covered = true;
  const manager = watchedManager((name, reading) =>
    name === "done" && reading >= 3 ? [item("e1")] : [],
  );
  const clicks = [];
  manager.click = async (sessionId, target) => {
    const selector = target.selector ?? target;
    if (selector === "#confirm" && covered) {
      covered = false;
      throw Object.assign(new Error("covered"), {
        code: ELEMENT_NOT_ACTIONABLE,
      });
    }
    clicks.push(selector);
    return { clicked: true };
  };
  const result = await run(manager, {
    steps: [click("#confirm"), click("#again"), watch(), click("#after")],
    handlers: [done],
  });
  assert.equal(result.ok, true, JSON.stringify(result.steps));
  assert.deepEqual(clicks, ["#after"], "neither step ahead of the wait ran");
  assert.match(result.steps[0].skipped, /goal done was reached/);
  assert.match(result.steps[1].skipped, /goal done was reached/);
  assert.equal(result.steps[2].result.goal.name, "done");
  assert.equal(result.steps[2].result.waitedMs < 100, true);
  assert.equal(result.ranSteps, 2);
  assert.equal(result.skippedSteps, 2);
});

test("a return that is not a goal stops the batch during the wait", async () => {
  const manager = watchedManager((name, reading) =>
    name === "errors" && reading >= 4 ? [item("e7")] : [],
  );
  const result = await run(manager, {
    steps: [click("#deploy"), watch(), click("#next")],
    handlers: [done, { name: "errors", items: "role=alert" }],
  });
  assert.equal(result.ok, false);
  assert.equal(result.ranSteps, 2);
  assert.deepEqual(result.stoppedByHandler, {
    name: "errors",
    fields: { text: "text of e7" },
  });
  assert.equal(result.page, undefined);
});

test("a watch that runs out of time fails without the page's controls", async () => {
  const manager = watchedManager(() => []);
  let described = 0;
  const snapshotControls = manager.snapshotControls;
  manager.snapshotControls = async (...args) => {
    described += 1;
    return snapshotControls?.apply(manager, args) ?? { controls: [] };
  };
  const result = await run(manager, {
    steps: [watch({ timeoutMs: 600 }), click("#next")],
    handlers: [done],
  });
  assert.equal(result.ok, false);
  assert.equal(result.steps[0].result.timedOut, true);
  assert.match(result.steps[0].error, /done did not return within 600ms/);
  assert.equal(result.ranSteps, 1);
  assert.equal(result.page, undefined);
  assert.equal(described, 0);

  // Another failure beside the timeout is described as failures are.
  manager.click = async () => ({ found: false });
  const both = await run(manager, {
    continueOnError: true,
    steps: [watch({ timeoutMs: 300 }), click("#next")],
    handlers: [done],
  });
  assert.equal(both.steps[0].result.timedOut, true);
  assert.equal(both.steps[1].ok, false);
  assert.equal(described, 1);
});

test("a watch whose goals can no longer fire fails at once", async () => {
  // Six new items at once is a burst fault, which turns the handler off.
  const many = Array.from({ length: 6 }, (_, index) => item(`e${index + 1}`));
  const manager = watchedManager((name, reading) =>
    name === "done" && reading >= 2 ? many : [],
  );
  const startedAt = Date.now();
  const result = await run(manager, {
    steps: [watch({ timeoutMs: 5000 })],
    handlers: [done],
  });
  assert.ok(Date.now() - startedAt < 2000, "it did not wait out its time");
  assert.equal(result.ok, false);
  assert.equal(result.steps[0].result.noGoal, true);
  assert.match(result.steps[0].error, /no goal can fire any more: done/);
  assert.equal(result.handlerFaults[0].kind, "burst");
});

test("a watch ends when the tab is on another origin", async () => {
  const manager = watchedManager((name, reading) =>
    name === "done" && reading >= 4 ? [item("e1")] : [],
  );
  const readTriggers = manager.readTriggers;
  manager.readTriggers = async (...args) => {
    const reading = await readTriggers(...args);
    // The goal would be there, but on a page the batch did not go to.
    if (manager.readings >= 3) {
      reading.origin = "https://accounts.example";
    }
    return reading;
  };
  const result = await run(manager, {
    steps: [watch({ timeoutMs: 5000 })],
    handlers: [done],
  });
  assert.equal(result.ok, false);
  assert.equal(result.steps[0].result.leftOrigin, true);
  assert.match(
    result.steps[0].error,
    /the tab left https:\/\/example\.com for https:\/\/accounts\.example/,
  );
});

test("a reading that does not answer cannot hold the watch or act later", async () => {
  const manager = watchedManager(() => []);
  const clicks = [];
  manager.click = async (sessionId, target) => {
    clicks.push(target.selector ?? target);
    return { clicked: true };
  };
  const readTriggers = manager.readTriggers;
  let release;
  manager.readTriggers = async (sessionId, triggers) => {
    if (manager.readings === 1) {
      // The second reading hangs, and answers long after the step is over
      // with a banner its handler would click.
      manager.readings += 1;
      await new Promise((resolve) => {
        release = resolve;
      });
      return {
        documentId: "doc-1",
        origin: manager.origin,
        triggers: triggers.map(({ name }) => ({
          name,
          invalid: 0,
          items: name === "banner" ? [item("e9")] : [],
        })),
      };
    }
    return readTriggers(sessionId, triggers);
  };
  const startedAt = Date.now();
  const result = await run(manager, {
    steps: [watch({ timeoutMs: 400 })],
    handlers: [
      done,
      {
        name: "banner",
        items: "role=dialog",
        steps: [{ tool: "click", arguments: { selector: "text=OK" } }],
      },
    ],
  });
  assert.ok(Date.now() - startedAt < 2000);
  assert.equal(result.steps[0].result.timedOut, true);
  release();
  await sleep(50);
  assert.deepEqual(clicks, [], "the late reading did nothing");
});

test("a cancelled call ends its watch", async () => {
  const manager = watchedManager(() => []);
  const server = createServer(manager);
  const controller = new AbortController();
  const startedAt = Date.now();
  const pending = server.stepRunner.runSteps(
    {
      sessionId: "session-1",
      steps: [watch({ timeoutMs: 20_000 }), click("#next")],
      handlers: [done],
    },
    { signal: controller.signal },
  );
  await sleep(100);
  controller.abort(new Error("the call was cancelled"));
  const { value } = await pending;
  assert.ok(Date.now() - startedAt < 2000);
  assert.equal(value.ok, false);
  assert.match(value.steps[0].error, /stopped: the call was cancelled/);
  assert.equal(value.ranSteps, 1);
  const after = manager.readings;
  await sleep(400);
  assert.equal(manager.readings, after, "no reading after the cancel");
});

test("the page is told its origin, so another one is not read at all", async () => {
  const manager = watchedManager(() => []);
  const pinned = [];
  const readTriggers = manager.readTriggers;
  manager.readTriggers = async (sessionId, triggers, options) => {
    pinned.push(options?.origin ?? null);
    return readTriggers(sessionId, triggers);
  };
  await run(manager, {
    steps: [click("#deploy"), watch({ timeoutMs: 300 })],
    handlers: [done],
  });
  // Not pinned before the wait or after it, pinned for every reading of it.
  assert.deepEqual(pinned.slice(0, 2), [null, null]);
  assert.ok(pinned.length > 2);
  assert.ok(
    pinned.slice(2).every((origin) => origin === "https://example.com"),
    JSON.stringify(pinned),
  );
});

test("no reading starts once the time is up", async () => {
  // The goal would be there at the second reading of the wait, which
  // would start at the moment the time runs out.
  const manager = watchedManager((name, reading) =>
    name === "done" && reading >= 3 ? [item("e1")] : [],
  );
  const result = await run(manager, {
    steps: [watch({ timeoutMs: 250, everyMs: 250 })],
    handlers: [done],
  });
  assert.equal(result.steps[0].result.timedOut, true, JSON.stringify(result));
  assert.equal(manager.readings, 2, "the entry check and one reading");
});

test("a cancel ends a watch whose reading has not answered", async () => {
  const manager = watchedManager(() => []);
  const readTriggers = manager.readTriggers;
  manager.readTriggers = async (...args) => {
    if (manager.readings >= 1) {
      manager.readings += 1;
      return new Promise(() => {});
    }
    return readTriggers(...args);
  };
  const controller = new AbortController();
  const startedAt = Date.now();
  const pending = createServer(manager).stepRunner.runSteps(
    {
      sessionId: "session-1",
      steps: [watch({ timeoutMs: 5000 })],
      handlers: [done],
    },
    { signal: controller.signal },
  );
  await sleep(50);
  controller.abort(new Error("the call was cancelled"));
  const { value } = await pending;
  assert.ok(Date.now() - startedAt < 1000, "it did not wait for the reading");
  assert.match(value.steps[0].error, /stopped: the call was cancelled/);
  assert.equal(value.steps[0].result.timedOut, undefined);
});

test("a watch whose page does not answer at the start still ends on time", async () => {
  const manager = watchedManager(() => []);
  manager.getPageState = () => new Promise(() => {});
  const startedAt = Date.now();
  const result = await run(manager, {
    steps: [watch({ timeoutMs: 400 })],
    handlers: [done],
  });
  assert.ok(Date.now() - startedAt < 2000);
  assert.equal(result.steps[0].result.timedOut, true);
});

test("a handler's action that was waiting on a check sends nothing after the watch gave up", async () => {
  // The banner's click finds its button covered and checks its item again
  // before the next try; that check hangs, the watch runs out of time, and
  // then the check answers.
  const manager = watchedManager((name, reading) =>
    name === "banner" && reading >= 2 ? [item("e9")] : [],
  );
  const sent = [];
  let attempts = 0;
  manager.click = async (sessionId, target) => {
    attempts += 1;
    if (attempts === 1) {
      throw Object.assign(new Error("covered"), {
        code: ELEMENT_NOT_ACTIONABLE,
      });
    }
    sent.push(target.selector ?? target);
    return { clicked: true };
  };
  let checks = 0;
  let release;
  manager.readTriggerItem = async (sessionId, ref) => {
    checks += 1;
    // The first check is before the reaction; the second is the one
    // before the retry.
    if (checks === 2) {
      await new Promise((resolve) => {
        release = resolve;
      });
    }
    return {
      found: true,
      documentId: "doc-1",
      passes: true,
      key: `["${ref}"]`,
      fields: {},
    };
  };
  const result = await run(manager, {
    steps: [watch({ timeoutMs: 500 })],
    handlers: [
      done,
      {
        name: "banner",
        items: "role=dialog",
        steps: [{ tool: "click", arguments: { selector: "text=OK" } }],
      },
    ],
  });
  assert.equal(result.steps[0].result.timedOut, true, JSON.stringify(result));
  assert.equal(attempts, 1);
  release();
  await sleep(200);
  assert.equal(attempts, 1, "no second try");
  assert.deepEqual(sent, []);
});

test("after a watch failed, its goal neither skips nor stops later steps", async () => {
  // The goal shows up only after the wait has timed out.
  let over = false;
  const manager = watchedManager((name) =>
    name === "done" && over ? [item("e1")] : [],
  );
  const clicks = [];
  manager.click = async (sessionId, target) => {
    clicks.push(target.selector ?? target);
    return { clicked: true };
  };
  const readTriggers = manager.readTriggers;
  manager.readTriggers = async (...args) => {
    const reading = await readTriggers(...args);
    return reading;
  };
  const server = createServer(manager);
  const pending = callRunSteps(server, {
    sessionId: "session-1",
    continueOnError: true,
    steps: [watch({ timeoutMs: 300 }), click("#a"), click("#b")],
    handlers: [done],
  });
  setTimeout(() => {
    over = true;
  }, 280);
  const result = (await pending).result.structuredContent;
  assert.equal(result.steps[0].result.timedOut, true);
  assert.deepEqual(clicks, ["#a", "#b"], JSON.stringify(result.steps));
  assert.equal(result.steps[1].skipped, undefined);
  assert.equal(result.stoppedByHandler, undefined);
});

test("a handler reading that does not answer fails and halts the handlers", async () => {
  const tools = new Map();
  let release;
  const set = new HandlerSet({
    handlers: prepareHandlers([{ name: "errors", items: "role=alert" }], {
      getTools: () => tools,
      sessionId: "session-1",
    }),
    sessionId: "session-1",
    browserAdapter: {
      readTriggers: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    },
    getTools: () => tools,
    readTimeoutMs: 100,
  });
  await assert.rejects(
    set.check(),
    /the page did not answer a handler reading within 100ms/,
  );
  assert.equal(set.stopped, true);
  // The late answer is dropped, and no later check reads again.
  release({ documentId: "doc-1", triggers: [{ name: "errors", items: [] }] });
  assert.equal(await set.check(), false);
});

test("a cancel releases a batch whose first handler reading has not answered", async () => {
  const manager = watchedManager(() => []);
  manager.readTriggers = () => new Promise(() => {});
  let clicks = 0;
  manager.click = async () => {
    clicks += 1;
    return { clicked: true };
  };
  const controller = new AbortController();
  const startedAt = Date.now();
  const pending = createServer(manager).stepRunner.runSteps(
    {
      sessionId: "session-1",
      steps: [watch({ timeoutMs: 5000 }), click("#next")],
      handlers: [done],
    },
    { signal: controller.signal },
  );
  await sleep(50);
  controller.abort(new Error("the call was cancelled"));
  const { value } = await pending;
  assert.ok(Date.now() - startedAt < 1000);
  assert.equal(value.ok, false);
  assert.equal(clicks, 0);
});

test("an item check that does not answer is bounded and ends on a cancel", async () => {
  const tools = new Map();
  const adapter = {
    readTriggers: async (sessionId, triggers) => ({
      documentId: "doc-1",
      triggers: triggers.map(({ name }) => ({
        name,
        invalid: 0,
        items: [item("e1")],
      })),
    }),
    readTriggerItem: () => new Promise(() => {}),
  };
  const build = (extra) =>
    new HandlerSet({
      handlers: prepareHandlers([{ name: "errors", items: "role=alert" }], {
        getTools: () => tools,
        sessionId: "session-1",
      }),
      sessionId: "session-1",
      browserAdapter: adapter,
      getTools: () => tools,
      ...extra,
    });

  await assert.rejects(
    build({ readTimeoutMs: 100 }).check(),
    /did not answer a handler reading within 100ms/,
  );

  // Cancelled while the check is out: the item counts as gone, so the
  // handler does not return for it.
  const controller = new AbortController();
  const set = build({ signal: controller.signal });
  const pending = set.check();
  setTimeout(() => controller.abort(new Error("the call was cancelled")), 30);
  assert.equal(await pending, false);
  assert.equal(set.stopped, true);
});

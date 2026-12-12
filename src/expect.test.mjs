import test from "node:test";

import assert from "node:assert/strict";

import { loadConfig } from "./config.mjs";
import { McpBrowserDevToolsServer } from "./mcp-server.mjs";
import { createFakeManager } from "./mcp-test-support.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A tab whose readings a test decides: query(n) answers the nth count or
// value reading, evaluate(n) the nth expression.
function page({ query = () => ({ count: 0 }), evaluate = () => true } = {}) {
  const manager = createFakeManager();
  manager.queries = 0;
  manager.evaluations = 0;
  manager.queryElements = async (sessionId, options) => {
    manager.queries += 1;
    manager.lastQuery = options;
    return query(manager.queries, options);
  };
  manager.evaluate = async () => {
    manager.evaluations += 1;
    const value = await evaluate(manager.evaluations);
    return { result: value };
  };
  manager.getPageState = async () => ({
    url: "https://shop.example/orders/42",
    readyState: "complete",
  });
  return manager;
}
const runner = (manager) =>
  new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "all" }),
    browserAdapter: manager,
  }).stepRunner;
// One expect step, with what it gave back.
const expect = async (manager, args, options) => {
  const { value } = await runner(manager).runSteps(
    {
      sessionId: "session-1",
      steps: [{ tool: "expect", arguments: args }],
    },
    options,
  );
  return value.steps[0];
};

test("a count or a value is asked of the page as a check, and nothing of a value is carried out", async () => {
  const manager = page({ query: () => ({ count: 2 }) });
  const counted = await expect(manager, { selector: "tr", count: 2 });
  assert.equal(counted.ok, true);
  assert.deepEqual(manager.lastQuery, { selector: "tr", limit: 0, expect: {} });
  const valued = page({
    query: () => ({
      count: 1,
      value: { found: true, holds: true, preview: "abc" },
    }),
  });
  const held = await expect(valued, { selector: "#a", valueEquals: "abc" });
  assert.equal(held.ok, true);
  assert.deepEqual(valued.lastQuery, {
    selector: "#a",
    limit: 0,
    expect: { value: { equals: "abc" } },
  });
  assert.doesNotMatch(JSON.stringify(held), /abc/);
});

test("a check that does not hold at first is made again, and holds within its time", async () => {
  const manager = page({ query: (n) => ({ count: n < 3 ? 1 : 2 }) });
  const step = await expect(manager, { selector: "tr", count: 2 });
  assert.equal(step.ok, true);
  assert.equal(manager.queries, 3);
  assert.ok(step.result.elapsedMs >= 150 && step.result.elapsedMs < 2000);
  // With no time to wait: once.
  const once = page({ query: (n) => ({ count: n < 2 ? 1 : 2 }) });
  const failed = await expect(once, { selector: "tr", count: 2, timeoutMs: 0 });
  assert.equal(failed.ok, false);
  assert.equal(once.queries, 1);
});

test("no pass begins once the time is over, and one that answers late does not hold", async () => {
  // The page answers that it holds, after the time and its grace.
  const slow = page({
    query: async () => {
      await sleep(1300);
      return { count: 2 };
    },
  });
  const late = await expect(slow, { selector: "tr", count: 2, timeoutMs: 50 });
  assert.equal(late.ok, false);
  assert.equal(
    late.error,
    "the page could not be read: the page did not answer in time",
  );
  assert.deepEqual(late.result.actual, {
    unread: "the page did not answer in time",
  });
  assert.ok(late.result.elapsedMs < 1250);
  // A step of 120 ms does not go on asking after it.
  const wrong = page({ query: () => ({ count: 1 }) });
  const started = Date.now();
  const step = await expect(wrong, {
    selector: "tr",
    count: 2,
    timeoutMs: 120,
  });
  assert.equal(step.ok, false);
  assert.ok(Date.now() - started < 400);
  assert.ok(wrong.queries <= 3);
});

test("a run that is told to stop makes no further check and does not pass", async () => {
  const controller = new AbortController();
  // Not yet, and then it would hold.
  const manager = page({ query: (n) => ({ count: n < 2 ? 1 : 2 }) });
  setTimeout(() => controller.abort(), 15);
  const step = await expect(
    manager,
    { selector: "tr", count: 2 },
    { signal: controller.signal },
  );
  assert.equal(step.ok, false);
  assert.equal(manager.queries, 1);
  assert.equal(step.result, undefined);
  // Told to stop while the page is read: the answer is not taken.
  const during = new AbortController();
  const reading = page({
    query: async () => {
      during.abort();
      return { count: 2 };
    },
  });
  const taken = await expect(
    reading,
    { selector: "tr", count: 2 },
    { signal: during.signal },
  );
  assert.equal(taken.ok, false);
});

test("what will not mend fails at once, and what was interrupted is tried again", async () => {
  // An expression that throws once and would hold the next time.
  let calls = 0;
  const throwing = page();
  throwing.evaluate = async () => {
    calls += 1;
    return calls === 1
      ? {
          exceptionDetails: {
            exception: { description: "Error: the key is 1234" },
          },
        }
      : { result: true };
  };
  const threw = await expect(throwing, { expression: "ready()" });
  assert.equal(threw.ok, false);
  assert.equal(threw.error, "the expression threw, or did not settle");
  assert.equal(calls, 1);
  assert.doesNotMatch(JSON.stringify(threw), /1234/);
  // A locator the page cannot read.
  const broken = page({
    query: () => ({ found: false, error: "the locator tr[ cannot be read" }),
  });
  const unreadable = await expect(broken, { selector: "tr[", count: 0 });
  assert.equal(unreadable.ok, false);
  assert.equal(broken.queries, 1);
  assert.match(
    unreadable.error,
    /^the page could not be read: the locator tr\[ cannot be read/,
  );
  // The document was replaced under a reading: again, and then it holds.
  const replaced = page({
    query: (n) => {
      if (n === 1) {
        throw new Error("Execution context was destroyed");
      }
      return { count: 2 };
    },
  });
  const again = await expect(replaced, { selector: "tr", count: 2 });
  assert.equal(again.ok, true);
  assert.equal(replaced.queries, 2);
});

test("what the last pass that read the page found is what a failure says, also when a later one was interrupted", async () => {
  const manager = page({
    query: (n) => {
      if (n >= 2) {
        throw new Error("Inspected target navigated or closed");
      }
      return { count: 1 };
    },
  });
  const step = await expect(manager, {
    selector: "tr",
    count: 0,
    timeoutMs: 250,
  });
  assert.equal(step.ok, false);
  assert.equal(step.error, "expected tr to match 0 elements; it matched 1");
  assert.deepEqual(step.result.actual, { count: 1 });
  // Never read at all.
  const never = page({
    query: () => {
      throw new Error("Execution context was destroyed");
    },
  });
  const unread = await expect(never, {
    selector: "tr",
    count: 0,
    timeoutMs: 150,
  });
  assert.equal(
    unread.error,
    "the page could not be read: the page was replaced while it was read",
  );
  assert.deepEqual(unread.result.actual, {
    unread: "the page was replaced while it was read",
  });
});

test("the field that did not hold is the one a failure names", async () => {
  // The count is right, the expression is not.
  const manager = page({ query: () => ({ count: 1 }), evaluate: () => false });
  const step = await expect(manager, {
    selector: "tr",
    count: 1,
    expression: "false",
    timeoutMs: 0,
  });
  assert.equal(step.error, "expected the expression to hold; it did not");
  // The address is right, the count is not.
  const counted = page({ query: () => ({ count: 3 }) });
  assert.equal(
    (
      await expect(counted, {
        selector: "tr",
        count: { min: 1, max: 2 },
        urlIncludes: "/orders/",
        timeoutMs: 0,
      })
    ).error,
    "expected tr to match 1 to 2 elements; it matched 3",
  );
  // With a message of the file's own, whatever failed.
  assert.equal(
    (
      await expect(counted, {
        selector: "tr",
        count: 0,
        message: "the basket is empty",
        timeoutMs: 0,
      })
    ).error,
    "the basket is empty: expected tr to match 0 elements; it matched 3",
  );
});

test("an expression that throws fails the check whatever its words are, and nothing is sent to the page once a run is told to stop", async () => {
  // Its source and its message both speak of a context: that is not a
  // page that was being replaced.
  let calls = 0;
  const throwing = page();
  throwing.evaluate = async () => {
    calls += 1;
    return calls === 1
      ? {
          exceptionDetails: {
            exception: { description: "Error: the context is not ready" },
          },
        }
      : { result: true };
  };
  const threw = await expect(throwing, { expression: "contextReady()" });
  assert.equal(threw.ok, false);
  assert.equal(threw.error, "the expression threw, or did not settle");
  assert.equal(calls, 1);

  // Told to stop while the address is read: the count and the expression
  // that would follow are not asked for.
  const controller = new AbortController();
  const manager = page({ query: () => ({ count: 1 }) });
  manager.getPageState = async () => {
    controller.abort();
    return { url: "https://shop.example/orders/42", readyState: "complete" };
  };
  const step = await expect(
    manager,
    {
      urlIncludes: "/orders/",
      selector: "tr",
      count: 1,
      expression: "true",
    },
    { signal: controller.signal },
  );
  assert.equal(step.ok, false);
  assert.equal(manager.queries, 0);
  assert.equal(manager.evaluations, 0);
});

test("what was expected of a value is said back only beside a value that was read", async () => {
  // The expression throws before the value is read at all.
  const manager = page({
    query: () => ({
      count: 1,
      value: {
        found: true,
        password: true,
        unread: "a password field's value is not read",
      },
    }),
  });
  manager.evaluate = async () => ({
    exceptionDetails: { exception: { description: "Error: no" } },
  });
  const early = await expect(manager, {
    urlIncludes: "/nowhere/",
    selector: "#word",
    valueEquals: "hunter2",
    timeoutMs: 0,
  });
  assert.equal(early.ok, false);
  assert.doesNotMatch(JSON.stringify(early.result), /hunter2/);
  // A password field on one pass and no element on the last.
  const going = page({
    query: (n) =>
      n === 1
        ? {
            count: 1,
            value: {
              found: true,
              password: true,
              unread: "a password field's value is not read",
            },
          }
        : { count: 0, value: { found: false } },
  });
  const gone = await expect(going, {
    selector: "#word",
    valueEquals: "hunter2",
    timeoutMs: 250,
  });
  assert.equal(gone.ok, false);
  assert.doesNotMatch(JSON.stringify(gone), /hunter2/);
  // An element that is not there, and never was a password: said back.
  const missing = page({
    query: () => ({ count: 0, value: { found: false } }),
  });
  const plain = await expect(missing, {
    selector: "#email",
    valueEquals: "ada@example.com",
    timeoutMs: 0,
  });
  assert.deepEqual(plain.result.expected, {
    selector: "#email",
    valueEquals: "ada@example.com",
  });
});

test("a field that was a password is not shown later as text, whichever check fails", async () => {
  // A password field on the first pass; shown as text on the next, with
  // the same characters, where another check still fails.
  const manager = page({
    query: (n) =>
      n === 1
        ? {
            count: 1,
            value: {
              found: true,
              password: true,
              unread: "a password field's value is not read",
            },
          }
        : { count: 1, value: { found: true, holds: true, preview: "hunter2" } },
    evaluate: () => false,
  });
  const step = await expect(manager, {
    selector: "#word",
    valueEquals: "hunter2",
    expression: "false",
    timeoutMs: 250,
  });
  assert.equal(step.ok, false);
  assert.equal(step.error, "expected the expression to hold; it did not");
  assert.doesNotMatch(JSON.stringify(step), /hunter2/);
});

test("a locator the page cannot read fails a check of the element at once, whatever its words are", async () => {
  const manager = page();
  let inspected = 0;
  manager.inspectElement = async (sessionId, selector) => {
    inspected += 1;
    return {
      selector,
      found: false,
      error: "the locator #context[ cannot be read",
    };
  };
  const started = Date.now();
  const step = await expect(manager, { selector: "#context[" });
  assert.equal(step.ok, false);
  assert.equal(
    step.error,
    "the page could not be read: the locator #context[ cannot be read",
  );
  assert.equal(inspected, 1);
  assert.ok(Date.now() - started < 1000);
});

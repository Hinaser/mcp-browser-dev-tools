import test from "node:test";

import assert from "node:assert/strict";

import { loadConfig } from "./config.mjs";
import { McpBrowserDevToolsServer } from "./mcp-server.mjs";
import {
  callRunSteps,
  createBranchingManager,
  createFakeManager,
} from "./mcp-test-support.mjs";
import { ELEMENT_NOT_ACTIONABLE } from "./page-context.mjs";
import { MAX_STEP_NAME } from "./run-steps.mjs";
import { waitForPageCondition } from "./wait-for.mjs";

const serverFor = (manager) =>
  new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "all" }),
    browserAdapter: manager,
  });

test("a step's name is given back in its result, at any depth, run or not", async () => {
  const { manager } = createBranchingManager({
    "text=Accept cookies": { innerText: "Accept cookies" },
  });
  manager.click = async (sessionId, ...rest) => {
    if (JSON.stringify(rest).includes("#save")) {
      throw new Error("element is covered");
    }
    return { found: true };
  };
  const value = (
    await callRunSteps(serverFor(manager), {
      sessionId: "session-1",
      continueOnError: true,
      steps: [
        {
          name: "the cookie banner",
          tool: "if",
          arguments: {
            condition: { selector: "text=Accept cookies" },
            then: [
              {
                name: "accept",
                tool: "click",
                arguments: { selector: "text=Accept cookies" },
              },
              { tool: "click", arguments: { selector: "#more" } },
            ],
          },
        },
        { name: "save", tool: "click", arguments: { selector: "#save" } },
        { tool: "get_page_state" },
        { name: "wait a moment", tool: "sleep", arguments: { ms: 1 } },
      ],
    })
  ).result.structuredContent;
  assert.deepEqual(
    value.steps.map(({ name, tool, ok }) => ({ name, tool, ok })),
    [
      { name: "the cookie banner", tool: "if", ok: true },
      { name: "save", tool: "click", ok: false },
      { name: undefined, tool: "get_page_state", ok: true },
      { name: "wait a moment", tool: "sleep", ok: true },
    ],
  );
  // A step without a name has no name in its result.
  assert.equal(Object.hasOwn(value.steps[2], "name"), false);
  assert.deepEqual(
    value.steps[0].result.steps.map(({ name, tool }) => ({ name, tool })),
    [
      { name: "accept", tool: "click" },
      { name: undefined, tool: "click" },
    ],
  );
  // Names need not differ.
  const twice = (
    await callRunSteps(serverFor(createFakeManager()), {
      sessionId: "session-1",
      steps: [
        { name: "look", tool: "get_page_state" },
        { name: "look", tool: "get_page_state" },
      ],
    })
  ).result.structuredContent;
  assert.deepEqual(
    twice.steps.map(({ name }) => name),
    ["look", "look"],
  );
});

test("a step's name is one line of text, checked before anything runs", async () => {
  const manager = createFakeManager();
  let clicked = 0;
  manager.click = async () => {
    clicked += 1;
    return { found: true };
  };
  const server = serverFor(manager);
  const refused = async (name, where = "arguments.steps[1].name") => {
    const response = await callRunSteps(server, {
      sessionId: "session-1",
      steps: [
        { tool: "click", arguments: { selector: "#go" } },
        { name, tool: "get_page_state" },
      ],
    });
    assert.match(
      response.error?.message ?? "",
      new RegExp(where.replaceAll("[", "\\[").replaceAll("]", "\\]")),
      JSON.stringify(name),
    );
  };
  for (const name of [
    "",
    "   ",
    "two\nlines",
    "a\ttab",
    "bell\u0007",
    "right‮to left",
    "line separator",
    "x".repeat(MAX_STEP_NAME + 1),
    7,
    null,
  ]) {
    await refused(
      name,
      typeof name === "string" ? undefined : "arguments.steps[1]",
    );
  }
  assert.equal(clicked, 0);
  const longest = await callRunSteps(server, {
    sessionId: "session-1",
    steps: [{ name: "é".repeat(MAX_STEP_NAME), tool: "get_page_state" }],
  });
  assert.equal(longest.result.structuredContent.ok, true);
});

test("a batch that is asked about at its boundaries is asked again where a step turns to the page", async () => {
  // As the run command asks: null to go on, a word to end the batch. The
  // tab "leaves" right after a step was let begin, as a navigation that
  // an earlier step set off does while the step waits for the page.
  for (const [what, step, touched, leaves = "step begins"] of [
    ["a reading step", { tool: "get_page_state" }, "getPageState"],
    [
      "an if",
      {
        tool: "if",
        arguments: { condition: { expression: "true" }, then: [] },
      },
      "evaluate",
    ],
    [
      "an if that polls",
      {
        tool: "if",
        arguments: {
          condition: { expression: "false" },
          timeoutMs: 300,
          then: [],
        },
      },
      "evaluate",
    ],
    [
      "an expect",
      { tool: "expect", arguments: { url: "https://example.test/" } },
      "getPageState",
    ],
    // Ones that look more than once: the tab leaves during the first
    // look, and no second one follows.
    [
      "an expect that tries again",
      {
        tool: "expect",
        arguments: { url: "https://nowhere.test/", timeoutMs: 400 },
      },
      "getPageState",
      "first look",
    ],
    [
      "a wait_for that polls",
      {
        tool: "wait_for",
        arguments: {
          expression: "false",
          timeoutMs: 400,
          pollIntervalMs: 50,
        },
      },
      "evaluate",
      "first look",
    ],
  ]) {
    const { manager } = createBranchingManager({});
    let outside = false;
    const calls = [];
    for (const method of ["getPageState", "evaluate", "inspectElement"]) {
      const real = manager[method].bind(manager);
      manager[method] = async (...rest) => {
        calls.push({ method, outside });
        if (leaves === "first look") {
          outside = true;
        }
        return real(...rest);
      };
    }
    // wait_for as the browser's clients run it, over the calls above.
    manager.waitFor = (sessionId, options, hooks = {}) =>
      waitForPageCondition({
        getPageState: () => manager.getPageState(sessionId),
        inspectElement: (selector, more) =>
          manager.inspectElement(sessionId, selector, more),
        evaluate: (expression) => manager.evaluate(sessionId, expression),
        options,
        onPoll: hooks.onPoll,
        beforeCheck: hooks.beforeCheck,
        signal: hooks.signal,
      });
    const asked = [];
    const value = await serverFor(manager).stepRunner.runSteps(
      { sessionId: "session-1", steps: [{ name: "look", ...step }] },
      {
        beforeStep: async (begun) => {
          asked.push(begun ? "step" : "look");
          const answer = outside ? "left-origins" : null;
          if (begun && leaves === "step begins") {
            outside = true;
          }
          return answer;
        },
        endWhenAborted: true,
      },
    );
    assert.ok(asked.includes("step"), what);
    // Nothing was asked of the page once it was outside.
    assert.deepEqual(
      calls.filter((call) => call.outside),
      [],
      `${what}: ${touched}`,
    );
    if (leaves === "first look") {
      assert.ok(calls.length > 0, what);
    }
    assert.equal(value.value.steps[0].ok, false, what);
    assert.equal(value.value.ended, "left-origins", what);
  }
});

test("an action of a batch that is asked about at its boundaries is asked before each later try", async () => {
  // The element is not there yet; while the action waits to try again,
  // the tab goes elsewhere.
  for (const leaves of [true, false]) {
    const { manager } = createBranchingManager({});
    let outside = false;
    let tries = 0;
    manager.click = async () => {
      tries += 1;
      if (tries === 1) {
        outside = leaves;
        throw Object.assign(new Error("element is covered"), {
          code: ELEMENT_NOT_ACTIONABLE,
        });
      }
      return { found: true };
    };
    const { value } = await serverFor(manager).stepRunner.runSteps(
      {
        sessionId: "session-1",
        steps: [
          {
            tool: "click",
            arguments: { selector: "#save", timeoutMs: 2000 },
          },
        ],
      },
      { beforeStep: async () => (outside ? "left-origins" : null) },
    );
    assert.equal(tries, leaves ? 1 : 2);
    assert.equal(value.steps[0].ok, !leaves);
    assert.equal(value.ended, leaves ? "left-origins" : undefined);
  }
});

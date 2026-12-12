import test from "node:test";

import assert from "node:assert/strict";

import { loadConfig } from "./config.mjs";
import { McpBrowserDevToolsServer } from "./mcp-server.mjs";
import {
  callRunSteps,
  createBranchingManager,
  createFakeManager,
} from "./mcp-test-support.mjs";
import { MAX_STEP_NAME } from "./run-steps.mjs";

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

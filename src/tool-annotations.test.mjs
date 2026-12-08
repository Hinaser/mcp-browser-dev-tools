import assert from "node:assert/strict";
import test from "node:test";

import { loadConfig } from "./config.mjs";
import { McpBrowserDevToolsServer } from "./mcp-server.mjs";
import { createFakeManager } from "./mcp-test-support.mjs";
import { TOOL_ANNOTATIONS, annotated } from "./tool-annotations.mjs";

async function listedTools(env) {
  const server = new McpBrowserDevToolsServer({
    config: loadConfig(env),
    browserAdapter: createFakeManager(),
  });
  return (
    await server.handleRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" })
  ).result.tools;
}

test("every tool carries one hint of what it may change", async () => {
  const all = await listedTools({ MCP_BROWSER_TOOLS: "all" });
  const listed = await listedTools({});
  const names = new Set([...all, ...listed].map((tool) => tool.name));
  // No entry is left over from a tool that is gone.
  assert.deepEqual([...names].sort(), Object.keys(TOOL_ANNOTATIONS).sort());
  for (const tool of [...all, ...listed]) {
    const hints = Object.entries(tool.annotations ?? {});
    assert.equal(hints.length, 1, tool.name);
    assert.ok(
      (hints[0][0] === "readOnlyHint" && hints[0][1] === true) ||
        hints[0][0] === "destructiveHint",
      `${tool.name}: ${JSON.stringify(tool.annotations)}`,
    );
  }
});

test("tools that read are read-only, and tools that act may be destructive", async () => {
  const byName = Object.fromEntries(
    (await listedTools({ MCP_BROWSER_TOOLS: "all" })).map((tool) => [
      tool.name,
      tool.annotations,
    ]),
  );
  for (const name of ["get_snapshot", "read_text", "get_network_requests"]) {
    assert.deepEqual(byName[name], { readOnlyHint: true }, name);
  }
  for (const name of ["new_tab", "scroll", "inspect_element"]) {
    assert.deepEqual(byName[name], { destructiveHint: false }, name);
  }
  // Besides input and JavaScript: wait_for's conditions may run JavaScript,
  // leaving a page accepts its beforeunload prompt, attaching accepts the
  // tab's confirm dialogs, and a capture may replace a file.
  for (const name of [
    "click",
    "type",
    "evaluate_js",
    "run_steps",
    "watch",
    "wait_for",
    "navigate",
    "attach_tab",
    "take_screenshot",
    "set_network",
  ]) {
    assert.deepEqual(byName[name], { destructiveHint: true }, name);
  }
  // more_tools calls the tools it describes.
  const listed = await listedTools({});
  assert.deepEqual(
    listed.find((tool) => tool.name === "more_tools").annotations,
    { destructiveHint: true },
  );
});

test("launching may lose data when it may take any browser flag", async () => {
  const hints = async (env) =>
    Object.fromEntries(
      (await listedTools({ MCP_BROWSER_TOOLS: "all", ...env }))
        .filter((tool) => /^(launch|ensure)_browser$/.test(tool.name))
        .map((tool) => [tool.name, tool.annotations]),
    );
  assert.deepEqual(await hints({}), {
    launch_browser: { destructiveHint: false },
    ensure_browser: { destructiveHint: false },
  });
  // Some browser flags start programs.
  assert.deepEqual(
    await hints({ MCP_BROWSER_ENABLE_UNSAFE_LAUNCH_ARGS: "1" }),
    {
      launch_browser: { destructiveHint: true },
      ensure_browser: { destructiveHint: true },
    },
  );
});

test("a tool with no entry in the table is refused", () => {
  assert.throws(
    () => annotated(["new_tool", { definition: { name: "new_tool" } }]),
    /new_tool has no entry in TOOL_ANNOTATIONS/,
  );
});

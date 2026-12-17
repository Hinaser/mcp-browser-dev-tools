import test from "node:test";

import assert from "node:assert/strict";

import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { loadConfig } from "./config.mjs";
import { MultiBrowserAdapter } from "./browser-adapter.mjs";
import { McpBrowserDevToolsServer } from "./mcp-server.mjs";
import { PACKAGE_VERSION } from "./package-info.mjs";
import { TOOL_GROUPS } from "./tool-sets.mjs";
import { backgroundRun, watchCommand } from "./tools/watch-tools.mjs";
import {
  callRunSteps,
  callTool,
  createFakeManager,
  createFlakyClickManager,
  createLaunchServer,
} from "./mcp-test-support.mjs";

test("initialize returns MCP server metadata", async () => {
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "all" }),
    browserAdapter: createFakeManager(),
  });

  const response = await server.handleRequest({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2024-11-05",
    },
  });

  assert.equal(response.result.serverInfo.name, "mcp-browser-dev-tools");
  assert.equal(response.result.serverInfo.version, PACKAGE_VERSION);
  assert.deepEqual(response.result.capabilities, { tools: {} });
  // One sentence; the rest is in the tool descriptions (see the handler).
  assert.match(response.result.instructions, /prefer run_steps/);
});

test("start resumes the input stream so spawned stdio servers stay alive", () => {
  let resumed = false;
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "all" }),
    browserAdapter: createFakeManager(),
    input: {
      on() {},
      resume() {
        resumed = true;
      },
    },
    output: {
      write() {
        return true;
      },
    },
    errorOutput: {
      write() {
        return true;
      },
    },
  });

  server.start();

  assert.equal(resumed, true);
});

test("an unparseable message is logged without its contents", async () => {
  const input = new PassThrough();
  let stderr = "";
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({}),
    browserAdapter: createFakeManager(),
    input,
    output: new PassThrough(),
    errorOutput: {
      write(chunk) {
        stderr += chunk;
        return true;
      },
    },
  });

  server.start();
  input.write('{"text":"hunter2" x}');
  await new Promise((resolve) => setImmediate(resolve));

  assert.match(
    stderr,
    /error: failed to parse incoming message: Invalid JSON message \(20 bytes/,
  );
  assert.doesNotMatch(stderr, /hunter2/);
});

test("tools/list exposes the broker tools", async () => {
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "all" }),
    browserAdapter: createFakeManager(),
  });

  const response = await server.handleRequest({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/list",
  });

  const toolNames = response.result.tools.map((tool) => tool.name);
  assert.ok(toolNames.includes("list_tabs"));
  assert.ok(toolNames.includes("launch_browser"));
  assert.ok(toolNames.includes("ensure_browser"));
  assert.ok(toolNames.includes("new_tab"));
  assert.ok(toolNames.includes("close_tab"));
  assert.ok(toolNames.includes("get_page_state"));
  assert.ok(toolNames.includes("compare_page_state"));
  assert.ok(toolNames.includes("compare_selector"));
  assert.ok(toolNames.includes("get_cookies"));
  assert.ok(toolNames.includes("get_storage"));
  assert.ok(toolNames.includes("capture_debug_report"));
  assert.ok(toolNames.includes("capture_session_snapshot"));
  assert.ok(toolNames.includes("restore_session_snapshot"));
  assert.ok(toolNames.includes("get_har"));
  assert.ok(toolNames.includes("wait_for"));
  assert.ok(toolNames.includes("navigate"));
  assert.ok(toolNames.includes("click"));
  assert.ok(toolNames.includes("type"));
  assert.ok(toolNames.includes("set_viewport"));
  assert.ok(toolNames.includes("get_console_messages"));
  assert.ok(toolNames.includes("get_network_requests"));
  assert.ok(toolNames.includes("inspect_element"));
  assert.ok(toolNames.includes("get_events"));
  assert.ok(toolNames.includes("evaluate_js"));
});

test("tools/call executes a tool and returns structured content", async () => {
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "all" }),
    browserAdapter: createFakeManager(),
  });

  const response = await server.handleRequest({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "attach_tab",
      arguments: {
        targetId: "tab-1",
      },
    },
  });

  assert.equal(response.result.structuredContent.sessionId, "session-2");
  assert.match(response.result.content[0].text, /session-2/);
});

test("attach_tab returns the page's snapshot with the session", async () => {
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({}),
    browserAdapter: createFakeManager(),
  });

  const result = (await callTool(server, "attach_tab", { targetId: "tab-1" }))
    .result.structuredContent;

  assert.equal(result.sessionId, "session-2");
  assert.deepEqual(result.nodes, [
    'e1 heading "Example"',
    'e2 link "More information"',
  ]);
  assert.equal("nodesMore" in result, false);
});

test("attach_tab waits for a new tab to leave its blank document", async () => {
  const manager = createFakeManager();
  manager.attachToTarget = async (targetId) => ({
    sessionId: "session-2",
    targetId,
    url: "https://example.com/team",
  });
  const states = [
    { url: "about:blank", readyState: "complete" },
    { url: "https://example.com/team", readyState: "loading" },
    { url: "https://example.com/team", readyState: "interactive" },
  ];
  let stateCalls = 0;
  manager.getPageState = async () => {
    stateCalls += 1;
    if (stateCalls === 1) {
      throw new Error("Execution context was destroyed");
    }
    return states[Math.min(stateCalls - 2, states.length - 1)];
  };
  let snapshotAfter = null;
  const snapshotPage = manager.snapshotPage;
  manager.snapshotPage = async (...args) => {
    snapshotAfter = stateCalls;
    return snapshotPage(...args);
  };
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({}),
    browserAdapter: manager,
  });

  const result = (await callTool(server, "attach_tab", { targetId: "tab-1" }))
    .result.structuredContent;

  assert.equal(result.sessionId, "session-2");
  assert.ok(snapshotAfter >= 4, `snapshot after ${snapshotAfter} page states`);
});

test("attach_tab stops waiting on an error that is not a page load", async () => {
  const manager = createFakeManager();
  manager.attachToTarget = async (targetId) => ({
    sessionId: "session-2",
    targetId,
    url: "https://example.com/team",
  });
  let stateCalls = 0;
  manager.getPageState = async () => {
    stateCalls += 1;
    throw new Error("CDP session closed");
  };
  manager.snapshotPage = async () => {
    throw new Error("CDP session closed");
  };
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({}),
    browserAdapter: manager,
  });

  const startedAt = Date.now();
  const result = (await callTool(server, "attach_tab", { targetId: "tab-1" }))
    .result.structuredContent;

  assert.equal(stateCalls, 1);
  assert.ok(Date.now() - startedAt < 1_000);
  assert.equal(result.snapshotError, "CDP session closed");
});

test("attach_tab waits no longer than the navigation limit for the page state", async () => {
  const manager = createFakeManager();
  manager.attachToTarget = async (targetId) => ({
    sessionId: "session-2",
    targetId,
    url: "https://example.com/team",
  });
  manager.getPageState = () => new Promise(() => {});
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({}),
    browserAdapter: manager,
  });
  server.changeTracker.navigationMs = 200;

  const startedAt = Date.now();
  const result = (await callTool(server, "attach_tab", { targetId: "tab-1" }))
    .result.structuredContent;

  assert.equal(result.sessionId, "session-2");
  assert.ok(Date.now() - startedAt < 2_000);
});

test("attach_tab does not wait on a tab that is meant to be blank", async () => {
  const manager = createFakeManager();
  manager.attachToTarget = async (targetId) => ({
    sessionId: "session-2",
    targetId,
    url: "about:blank",
  });
  let stateCalls = 0;
  manager.getPageState = async () => {
    stateCalls += 1;
    return { url: "about:blank", readyState: "complete" };
  };
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({}),
    browserAdapter: manager,
  });

  await callTool(server, "attach_tab", { targetId: "tab-1" });
  assert.equal(stateCalls, 1);
});

test("attach_tab keeps the attach when the snapshot fails", async () => {
  const manager = createFakeManager();
  manager.snapshotPage = async () => {
    throw new Error("Execution context was destroyed");
  };
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({}),
    browserAdapter: manager,
  });

  const result = (await callTool(server, "attach_tab", { targetId: "tab-1" }))
    .result.structuredContent;

  assert.equal(result.sessionId, "session-2");
  assert.equal(result.snapshotError, "Execution context was destroyed");
});

test("attach_tab finds a tab by url, exactly or by containment", async () => {
  const attached = [];
  const manager = createFakeManager();
  manager.listTargets = async () => [
    { targetId: "sw", type: "service_worker", url: "https://shop.test/sw.js" },
    { targetId: "home", type: "page", url: "https://shop.test/" },
    { targetId: "cart", type: "page", url: "https://shop.test/cart?x=1" },
  ];
  manager.attachToTarget = async (targetId) => {
    attached.push(targetId);
    return { sessionId: `session-${targetId}`, targetId };
  };
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({}),
    browserAdapter: manager,
  });

  await callTool(server, "attach_tab", { url: "https://shop.test/" });
  await callTool(server, "attach_tab", { url: "/cart" });

  // The exact URL wins although it is also part of the cart's URL, and the
  // service worker is never a candidate.
  assert.deepEqual(attached, ["home", "cart"]);
});

// A manager whose sessions are the tabs attached through it.
function createSessionManager() {
  const manager = createFakeManager();
  const sessions = [];
  const seen = [];
  manager.listSessions = () => sessions.map((sessionId) => ({ sessionId }));
  manager.attachToTarget = async (targetId) => {
    const sessionId = `session-${targetId}`;
    sessions.push(sessionId);
    return { sessionId, targetId };
  };
  manager.detachSession = async (sessionId) => {
    sessions.splice(sessions.indexOf(sessionId), 1);
    return { detached: true, sessionId };
  };
  manager.getPageState = async (sessionId) => {
    seen.push(sessionId);
    return { sessionId };
  };
  return { manager, seen };
}

test("tools do not list sessionId as required", async () => {
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "all" }),
    browserAdapter: createFakeManager(),
  });
  const { tools } = (
    await server.handleRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" })
  ).result;

  const requiring = tools.filter((tool) =>
    tool.inputSchema.required?.includes("sessionId"),
  );
  assert.deepEqual(
    requiring.map((tool) => tool.name),
    [],
  );
  const runSteps = tools.find((tool) => tool.name === "run_steps");
  assert.ok(runSteps.inputSchema.properties.sessionId);
});

test("a call without sessionId uses the tab attached last", async () => {
  const { manager, seen } = createSessionManager();
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "all" }),
    browserAdapter: manager,
  });

  const none = await callTool(server, "get_page_state", {});
  await callTool(server, "attach_tab", { targetId: "a" });
  await callTool(server, "attach_tab", { targetId: "b" });
  // attach_tab reads the page state of the tab it attaches; count from here.
  seen.length = 0;
  await callTool(server, "get_page_state", {});
  await callTool(server, "get_page_state", { sessionId: "session-a" });
  // With the tab attached last gone, the only one left is the default.
  await callTool(server, "detach_tab", { sessionId: "session-b" });
  await callTool(server, "get_page_state", {});

  assert.match(none.error.message, /No tab is attached: call attach_tab first/);
  assert.deepEqual(seen, ["session-b", "session-a", "session-a"]);
});

test("more_tools calls a tool without sessionId on the tab attached last", async () => {
  const { manager, seen } = createSessionManager();
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({}),
    browserAdapter: manager,
  });

  await callTool(server, "attach_tab", { targetId: "a" });
  seen.length = 0;
  const response = await callTool(server, "more_tools", {
    name: "get_page_state",
    arguments: {},
  });

  assert.equal(response.error, undefined);
  assert.deepEqual(seen, ["session-a"]);
});

test("arguments that are not an object are rejected, not given a session", async () => {
  const { manager } = createSessionManager();
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "all" }),
    browserAdapter: manager,
  });

  await callTool(server, "attach_tab", { targetId: "a" });
  const { error } = await callTool(server, "detach_tab", []);

  assert.ok(error);
  assert.deepEqual(manager.listSessions(), [{ sessionId: "session-a" }]);
});

test("a call without sessionId fails when the default is unclear", async () => {
  const { manager } = createSessionManager();
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "all" }),
    browserAdapter: manager,
  });

  await callTool(server, "attach_tab", { targetId: "a" });
  await callTool(server, "attach_tab", { targetId: "b" });
  await callTool(server, "attach_tab", { targetId: "c" });
  await callTool(server, "detach_tab", { sessionId: "session-c" });
  const { error } = await callTool(server, "get_page_state", {});

  assert.match(
    error.message,
    /2 tabs are attached and the one attached last is gone; pass the sessionId of one: session-a, session-b/,
  );
});

test("attach_tab counts the snapshot lines it leaves out", async () => {
  const manager = createFakeManager();
  manager.snapshotPage = async () => ({
    nodes: ['e1 heading "Long"'],
    more: 140,
  });
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({}),
    browserAdapter: manager,
  });

  const result = (await callTool(server, "attach_tab", { targetId: "tab-1" }))
    .result.structuredContent;

  assert.deepEqual(result.nodes, ['e1 heading "Long"']);
  assert.equal(result.nodesMore, 140);
});

test("attach_tab by url does not guess between tabs with the same url", async () => {
  const manager = createFakeManager();
  manager.listTargets = async () => [
    { targetId: "a", type: "page", url: "https://shop.test/" },
    { targetId: "b", type: "page", url: "https://shop.test/" },
  ];
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({}),
    browserAdapter: manager,
  });

  const { error } = await callTool(server, "attach_tab", {
    url: "https://shop.test/",
  });

  assert.match(error.message, /^2 tabs match https:\/\/shop\.test\/; /);
});

test("attach_tab by url fails with the tabs to choose from", async () => {
  const manager = createFakeManager();
  manager.listTargets = async () => [
    { targetId: "a", type: "page", url: "https://shop.test/item/1" },
    { targetId: "b", type: "page", url: "https://shop.test/item/2" },
  ];
  manager.attachToTarget = async () => {
    throw new Error("must not attach");
  };
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({}),
    browserAdapter: manager,
  });

  const several = (await callTool(server, "attach_tab", { url: "/item/" }))
    .error;
  const none = (await callTool(server, "attach_tab", { url: "/cart" })).error;
  const both = (
    await callTool(server, "attach_tab", { targetId: "a", url: "/item/1" })
  ).error;

  assert.match(
    several.message,
    /2 tabs match \/item\/; pass the targetId of one: a https:\/\/shop\.test\/item\/1; b https:\/\/shop\.test\/item\/2/,
  );
  assert.match(
    none.message,
    /No tab's URL contains \/cart\. Open tabs: a https:\/\/shop\.test\/item\/1; b /,
  );
  assert.match(both.message, /either targetId or url/);
});

test("browser_status includes broker version metadata", async () => {
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "all" }),
    browserAdapter: createFakeManager(),
  });

  const response = await server.handleRequest({
    jsonrpc: "2.0",
    id: 36,
    method: "tools/call",
    params: {
      name: "browser_status",
      arguments: {},
    },
  });

  assert.equal(
    response.result.structuredContent.serverName,
    "mcp-browser-dev-tools",
  );
  assert.equal(
    response.result.structuredContent.serverVersion,
    PACKAGE_VERSION,
  );
  assert.equal(response.result.structuredContent.available, true);
});

test("launch_browser delegates to the launch service", async () => {
  let capturedArgs = null;
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "all" }),
    browserAdapter: createFakeManager(),
    statusProbeRetryMs: 0,
    launchBrowser: async (args) => {
      capturedArgs = args;
      return {
        browserFamily: "chromium",
        url: args.url ?? "about:blank",
        executable: "/usr/bin/chromium",
        args: ["--remote-debugging-port=9222", "about:blank"],
        pid: 1234,
        endpoint: "http://127.0.0.1:9222",
        doctorReport: {
          browserStatus: {
            available: true,
          },
        },
      };
    },
  });

  const response = await server.handleRequest({
    jsonrpc: "2.0",
    id: 53,
    method: "tools/call",
    params: {
      name: "launch_browser",
      arguments: {
        browserFamily: "chromium",
        url: "https://example.com/app",
        waitMs: 2000,
      },
    },
  });

  assert.equal(capturedArgs.url, "https://example.com/app");
  assert.equal(capturedArgs.browserFamily, "chromium");
  assert.equal(capturedArgs.waitMs, 2000);
  assert.equal(response.result.structuredContent.pid, 1234);
  assert.equal(
    response.result.structuredContent.endpoint,
    "http://127.0.0.1:9222",
  );
});

test("launch_browser passes unsafeArgs through when enabled", async () => {
  let capturedArgs = null;
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({
      MCP_BROWSER_TOOLS: "all",
      MCP_BROWSER_ENABLE_UNSAFE_LAUNCH_ARGS: "1",
    }),
    browserAdapter: createFakeManager(),
    statusProbeRetryMs: 0,
    launchBrowser: async (args) => {
      capturedArgs = args;
      return {
        browserFamily: "chromium",
        url: "about:blank",
        executable: "/usr/bin/chromium",
        args: ["--remote-debugging-port=9222", "about:blank"],
        pid: 1234,
        endpoint: "http://127.0.0.1:9222",
        unsafeArgs: args.unsafeArgs ?? [],
        doctorReport: {
          browserStatus: {
            available: true,
          },
        },
      };
    },
  });

  const response = await server.handleRequest({
    jsonrpc: "2.0",
    id: 153,
    method: "tools/call",
    params: {
      name: "launch_browser",
      arguments: {
        browserFamily: "chromium",
        unsafeArgs: ["--remote-allow-origins=http://localhost:9222"],
      },
    },
  });

  assert.deepEqual(capturedArgs.unsafeArgs, [
    "--remote-allow-origins=http://localhost:9222",
  ]);
  assert.deepEqual(response.result.structuredContent.unsafeArgs, [
    "--remote-allow-origins=http://localhost:9222",
  ]);
});

test("ensure_browser opens a tab when a compatible browser is already available", async () => {
  let capturedCreateTab = null;
  const browserAdapter = createFakeManager();
  browserAdapter.getBrowserStatus = async () => ({
    available: true,
    browserFamily: "auto",
    browsers: {
      chromium: { available: true },
      firefox: { available: false },
    },
  });
  browserAdapter.createTab = async (url, options = {}) => {
    capturedCreateTab = { url, options };
    return {
      targetId: "tab-3",
      url,
      browserFamily: options.browserFamily ?? "chromium",
    };
  };
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "all" }),
    browserAdapter,
  });

  const response = await server.handleRequest({
    jsonrpc: "2.0",
    id: 55,
    method: "tools/call",
    params: {
      name: "ensure_browser",
      arguments: {
        browserFamily: "chromium",
        url: "https://example.com/dashboard",
      },
    },
  });

  assert.equal(response.result.structuredContent.available, true);
  assert.equal(response.result.structuredContent.launched, false);
  assert.equal(response.result.structuredContent.tab.targetId, "tab-3");
  assert.deepEqual(capturedCreateTab, {
    url: "https://example.com/dashboard",
    options: {
      browserFamily: "chromium",
    },
  });
});

test("ensure_browser launches a browser when none is reachable", async () => {
  let launchCalls = 0;
  let statusCalls = 0;
  const browserAdapter = createFakeManager();
  browserAdapter.getBrowserStatus = async () => {
    statusCalls += 1;
    return {
      available: launchCalls > 0,
      browserFamily: "auto",
      browsers:
        launchCalls > 0
          ? {
              chromium: { available: true },
              firefox: { available: false },
            }
          : {
              chromium: { available: false },
              firefox: { available: false },
            },
    };
  };
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "all" }),
    browserAdapter,
    statusProbeRetryMs: 0,
    launchBrowser: async (args) => {
      launchCalls += 1;
      return {
        browserFamily: args.browserFamily ?? "chromium",
        endpoint: "http://127.0.0.1:9222",
        doctorReport: {
          browserStatus: {
            available: true,
          },
        },
      };
    },
  });

  const response = await server.handleRequest({
    jsonrpc: "2.0",
    id: 56,
    method: "tools/call",
    params: {
      name: "ensure_browser",
      arguments: {
        browserFamily: "chromium",
        launchIfMissing: true,
        createTab: false,
      },
    },
  });

  assert.equal(launchCalls, 1);
  assert.equal(statusCalls, 4, "three probes before launching, one after");
  assert.equal(response.result.structuredContent.available, true);
  assert.equal(response.result.structuredContent.launched, true);
  assert.equal(
    response.result.structuredContent.launch.endpoint,
    "http://127.0.0.1:9222",
  );
  assert.equal(response.result.structuredContent.tab, null);
});

test("ensure_browser starts no browser where the server is set to one browser's WebSocket, and asks it once", async () => {
  // What the manager says of such a browser that did not take the
  // connection: waited for, or refused after a while.
  const unanswered = {
    available: false,
    error: "The browser has not answered the connection yet",
    noRetry: true,
    waiting: true,
  };
  const refused = {
    available: false,
    error: "The browser's WebSocket did not open",
    noRetry: true,
    declined: true,
  };
  for (const [family, status, shaped] of [
    ["chromium", unanswered, (chromium) => chromium],
    ["chromium", refused, (chromium) => chromium],
    // With no family set, the status of each browser is under the one
    // that is returned.
    [
      "",
      refused,
      (chromium) => ({
        available: false,
        browserFamily: "auto",
        browsers: { chromium, firefox: { available: false } },
      }),
    ],
  ]) {
    let launchCalls = 0;
    let statusCalls = 0;
    const browserAdapter = createFakeManager();
    browserAdapter.getBrowserStatus = async () => {
      statusCalls += 1;
      return shaped(status);
    };
    const server = new McpBrowserDevToolsServer({
      config: loadConfig({
        MCP_BROWSER_TOOLS: "all",
        MCP_BROWSER_FAMILY: family,
        CDP_BASE_URL: "ws://127.0.0.1:9222/devtools/browser",
      }),
      browserAdapter,
      statusProbeRetryMs: 0,
      launchBrowser: async () => {
        launchCalls += 1;
        return {};
      },
    });
    const response = await server.handleRequest({
      jsonrpc: "2.0",
      id: 57,
      method: "tools/call",
      params: {
        name: "ensure_browser",
        arguments: {
          browserFamily: "chromium",
          url: "https://example.com/",
        },
      },
    });
    const result = response.result.structuredContent;

    // Each asking is a connection, and a dialog in Chrome: one.
    assert.equal(statusCalls, 1, JSON.stringify([family, status]));
    assert.equal(launchCalls, 0);
    assert.equal(result.available, false);
    assert.equal(result.launched, false);
    assert.equal(result.tab, null);
    assert.match(result.note, /a browser started here would not be that one/);
  }
});

test("ensure_browser asks a Chrome reached by its WebSocket once while it probes for Firefox", async () => {
  // Both browsers set, Firefox asked for and not there; Chrome's person
  // refused the connection. Each asking of Chrome is a dialog.
  let chromiumCalls = 0;
  let firefoxCalls = 0;
  const browserAdapter = new MultiBrowserAdapter({
    chromium: {
      getBrowserStatus: async () => {
        chromiumCalls += 1;
        return { available: false, error: "x", noRetry: true, declined: true };
      },
    },
    firefox: {
      getBrowserStatus: async () => {
        firefoxCalls += 1;
        return { available: false, error: "y" };
      },
    },
  });
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({
      MCP_BROWSER_TOOLS: "all",
      CDP_BASE_URL: "ws://127.0.0.1:9222/devtools/browser",
    }),
    browserAdapter,
    statusProbeRetryMs: 0,
    launchBrowser: async () => ({}),
  });

  const response = await server.handleRequest({
    jsonrpc: "2.0",
    id: 58,
    method: "tools/call",
    params: {
      name: "ensure_browser",
      arguments: { browserFamily: "firefox", launchIfMissing: false },
    },
  });

  assert.equal(response.result.structuredContent.available, false);
  assert.equal(firefoxCalls, 3);
  assert.equal(chromiumCalls, 1);

  // Nor when Firefox is launched for it and probed again afterwards.
  chromiumCalls = 0;
  firefoxCalls = 0;
  const launching = await server.handleRequest({
    jsonrpc: "2.0",
    id: 59,
    method: "tools/call",
    params: {
      name: "ensure_browser",
      arguments: { browserFamily: "firefox", createTab: false },
    },
  });
  assert.equal(launching.result.structuredContent.launched, true);
  assert.equal(firefoxCalls, 6, "three probes before the launch, three after");
  assert.equal(chromiumCalls, 1);
  // What Chrome said is still in what is returned.
  assert.equal(
    launching.result.structuredContent.status.browsers.chromium.declined,
    true,
  );
});

test("ensure_browser opens its page once when it has to launch", async () => {
  let launched = null;
  let alreadyRunning = false;
  let opensFail = false;
  let unanswering = false;
  let openAttempts = 0;
  const opened = [];
  const browserAdapter = createFakeManager();
  const answers = () => launched !== null && !unanswering;
  browserAdapter.getBrowserStatus = async () => ({
    available: answers(),
    browserFamily: "auto",
    browsers: {
      chromium: { available: answers() },
      firefox: { available: false },
    },
  });
  const createTab = browserAdapter.createTab;
  browserAdapter.createTab = async (url, options) => {
    openAttempts += 1;
    if (opensFail) {
      throw new Error("fetch failed");
    }
    opened.push(url);
    return createTab.call(browserAdapter, url, options);
  };
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "all" }),
    browserAdapter,
    statusProbeRetryMs: 0,
    launchBrowser: async (args) => {
      launched = args;
      return {
        browserFamily: "chromium",
        endpoint: `http://127.0.0.1:${args.port ?? 9222}`,
        ...(alreadyRunning ? { launched: false } : {}),
        doctorReport: args.skipDoctor
          ? null
          : { browserStatus: { available: true } },
      };
    },
  });
  const call = (args) =>
    server.handleRequest({
      jsonrpc: "2.0",
      id: 57,
      method: "tools/call",
      params: { name: "ensure_browser", arguments: args },
    });

  // The launch starts the browser on a blank page; the page itself is
  // opened once, over the connection. Before, it was on the command line
  // too and loaded twice.
  const response = await call({
    browserFamily: "chromium",
    url: "https://example.com/app",
  });
  assert.equal(launched.url, undefined);
  assert.deepEqual(opened, ["https://example.com/app"]);
  assert.equal(
    response.result.structuredContent.tab.url,
    "https://example.com/app",
  );

  // With createTab off, the launch is the only thing that can open it.
  launched = null;
  opened.length = 0;
  await call({
    browserFamily: "chromium",
    url: "https://example.com/app",
    createTab: false,
  });
  assert.equal(launched.url, "https://example.com/app");
  assert.deepEqual(opened, []);

  // An option that leaves the launch waited for, where the server
  // connects, changes nothing: the page is still opened once, over the
  // connection.
  for (const extra of [
    { port: 9222 },
    { address: "127.0.0.1" },
    { waitMs: 5000 },
    { waitMs: 60_000 },
    { skipDoctor: false },
  ]) {
    launched = null;
    opened.length = 0;
    await call({
      browserFamily: "chromium",
      url: "https://example.com/app",
      ...extra,
    });
    assert.equal(launched.url, undefined, JSON.stringify(extra));
    assert.deepEqual(opened, ["https://example.com/app"]);
  }

  // A launch that is not waited for, or for less than the usual time, or
  // on a port or address the server is not set to, keeps the URL: the tab
  // cannot be counted on there, and a browser that comes up late still
  // opens the page. The launch is then the only one to open it. Before,
  // it was opened again in a second tab, and loaded twice.
  for (const [extra, says] of [
    [{ skipDoctor: true }, /was not waited for/],
    [{ waitMs: 0 }, /was not waited for/],
    [{ waitMs: 1 }, /was not waited for/],
    [
      { waitMs: 4999 },
      /was not waited for \(skipDoctor, or a waitMs under 5000\)/,
    ],
    [
      { port: 9333 },
      /at http:\/\/127\.0\.0\.1:9333, which is not the endpoint/,
    ],
    [{ address: "localhost" }, /which is not the endpoint/],
    [{ port: 9333, skipDoctor: true }, /which is not the endpoint/],
  ]) {
    launched = null;
    opened.length = 0;
    const kept = await call({
      browserFamily: "chromium",
      url: "https://example.com/app",
      ...extra,
    });
    assert.equal(
      launched.url,
      "https://example.com/app",
      JSON.stringify(extra),
    );
    assert.deepEqual(opened, [], JSON.stringify(extra));
    assert.equal(kept.error, undefined, JSON.stringify(extra));
    assert.equal(kept.result.structuredContent.tab, null);
    assert.equal(kept.result.structuredContent.launched, true);
    assert.match(kept.result.structuredContent.note, says);
    assert.match(kept.result.structuredContent.note, /load the page twice/);
  }

  // A launch that found the profile's browser running started nothing, so
  // nothing has opened the page: it is opened here, as before.
  alreadyRunning = true;
  launched = null;
  opened.length = 0;
  const reused = await call({
    browserFamily: "chromium",
    url: "https://example.com/app",
    skipDoctor: true,
  });
  assert.deepEqual(opened, ["https://example.com/app"]);
  assert.equal(reused.result.structuredContent.launched, false);
  assert.equal(reused.result.structuredContent.note, undefined);
  assert.equal(
    reused.result.structuredContent.tab.url,
    "https://example.com/app",
  );

  // The browser a launch was given the page for is not asked for a tab,
  // also while it does not answer: such a call failed before.
  alreadyRunning = false;
  opensFail = true;
  unanswering = true;
  launched = null;
  openAttempts = 0;
  const unanswered = await call({
    browserFamily: "chromium",
    url: "https://example.com/app",
    skipDoctor: true,
  });
  assert.equal(unanswered.error, undefined);
  assert.equal(unanswered.result.structuredContent.available, false);
  assert.equal(unanswered.result.structuredContent.launched, true);
  assert.equal(unanswered.result.structuredContent.tab, null);
  assert.match(unanswered.result.structuredContent.note, /list_tabs/);
  assert.equal(openAttempts, 0);
});

test("ensure_browser refuses a page it may not open before launching anything", async () => {
  let launches = 0;
  const browserAdapter = createFakeManager();
  browserAdapter.getBrowserStatus = async () => ({
    available: false,
    browserFamily: "auto",
    browsers: {
      chromium: { available: false },
      firefox: { available: false },
    },
  });
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "all" }),
    browserAdapter,
    statusProbeRetryMs: 0,
    launchBrowser: async () => {
      launches += 1;
      return { browserFamily: "chromium" };
    },
  });
  const call = (args) =>
    server.handleRequest({
      jsonrpc: "2.0",
      id: 58,
      method: "tools/call",
      params: { name: "ensure_browser", arguments: args },
    });
  for (const url of [
    "file:///etc/passwd",
    "javascript:alert(1)",
    "not a url",
  ]) {
    const response = await call({ browserFamily: "chromium", url });
    assert.ok(response.error, url);
  }
  assert.equal(launches, 0);

  // Asked not to launch, there is nothing to open the page with, and the
  // answer is the same as before: no browser, no tab, no error.
  const idle = await call({
    browserFamily: "chromium",
    url: "javascript:alert(1)",
    launchIfMissing: false,
  });
  assert.equal(idle.error, undefined);
  assert.equal(idle.result.structuredContent.available, false);
  assert.equal(idle.result.structuredContent.tab, null);
});

test("ensure_browser says so when the browser it launched does not take the page", async () => {
  let launched = false;
  let attempts = 0;
  const browserAdapter = createFakeManager();
  browserAdapter.getBrowserStatus = async () => ({
    available: launched,
    browserFamily: "auto",
    browsers: {
      chromium: { available: launched },
      firefox: { available: false },
    },
  });
  browserAdapter.createTab = async () => {
    attempts += 1;
    throw new Error("fetch failed");
  };
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "all" }),
    browserAdapter,
    statusProbeRetryMs: 0,
    launchBrowser: async () => {
      launched = true;
      return {
        browserFamily: "chromium",
        doctorReport: { browserStatus: { available: true } },
      };
    },
  });
  const response = await server.handleRequest({
    jsonrpc: "2.0",
    id: 59,
    method: "tools/call",
    params: {
      name: "ensure_browser",
      arguments: { browserFamily: "chromium", url: "https://example.com/app" },
    },
  });
  // Tried once: a tab made before the failure would be made twice.
  assert.equal(attempts, 1);
  assert.match(
    response.error.message,
    /was launched but opening the page in it failed \(fetch failed\)\. The page may have opened all the same: look with list_tabs, and call ensure_browser again only if it has not/,
  );
});

test("new_tab delegates to the browser adapter", async () => {
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "all" }),
    browserAdapter: createFakeManager(),
  });

  const response = await server.handleRequest({
    jsonrpc: "2.0",
    id: 37,
    method: "tools/call",
    params: {
      name: "new_tab",
      arguments: {
        browserFamily: "chromium",
        url: "https://example.com/new",
      },
    },
  });

  assert.equal(response.result.structuredContent.targetId, "tab-2");
  assert.equal(
    response.result.structuredContent.url,
    "https://example.com/new",
  );
});

test("close_tab delegates to the browser adapter", async () => {
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "all" }),
    browserAdapter: createFakeManager(),
  });

  const response = await server.handleRequest({
    jsonrpc: "2.0",
    id: 38,
    method: "tools/call",
    params: {
      name: "close_tab",
      arguments: {
        targetId: "tab-1",
      },
    },
  });

  assert.equal(response.result.structuredContent.closed, true);
  assert.deepEqual(response.result.structuredContent.detachedSessions, [
    { sessionId: "session-1" },
  ]);
});

test("wait_for delegates to the browser adapter", async () => {
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "all" }),
    browserAdapter: createFakeManager(),
  });

  const response = await server.handleRequest({
    jsonrpc: "2.0",
    id: 40,
    method: "tools/call",
    params: {
      name: "wait_for",
      arguments: {
        sessionId: "session-1",
        selector: "#app",
        state: "visible",
        timeoutMs: 1000,
      },
    },
  });

  assert.equal(response.result.structuredContent.matched, true);
  assert.equal(response.result.structuredContent.condition.selector, "#app");
  assert.equal(response.result.structuredContent.condition.state, "visible");
});

test("inspect_element delegates to the browser adapter", async () => {
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "all" }),
    browserAdapter: createFakeManager(),
  });

  const response = await server.handleRequest({
    jsonrpc: "2.0",
    id: 33,
    method: "tools/call",
    params: {
      name: "inspect_element",
      arguments: {
        sessionId: "session-1",
        selector: "#app",
      },
    },
  });

  assert.equal(response.result.structuredContent.selector, "#app");
  assert.equal(response.result.structuredContent.found, true);
});

test("navigate delegates to the browser adapter", async () => {
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "all" }),
    browserAdapter: createFakeManager(),
  });

  const response = await server.handleRequest({
    jsonrpc: "2.0",
    id: 34,
    method: "tools/call",
    params: {
      name: "navigate",
      arguments: {
        sessionId: "session-1",
        url: "https://example.com/settings",
        waitUntil: "interactive",
      },
    },
  });

  assert.equal(
    response.result.structuredContent.url,
    "https://example.com/settings",
  );
  assert.equal(response.result.structuredContent.waitUntil, "interactive");
});

test("evaluate_js is exposed by default and hidden when disabled", async () => {
  for (const [env, exposed] of [
    [{}, true],
    [{ MCP_BROWSER_ENABLE_EVAL: "0" }, false],
  ]) {
    const server = new McpBrowserDevToolsServer({
      config: loadConfig(env),
      browserAdapter: createFakeManager(),
    });

    const response = await server.handleRequest({
      jsonrpc: "2.0",
      id: 31,
      method: "tools/list",
    });

    const toolNames = response.result.tools.map((tool) => tool.name);
    assert.equal(toolNames.includes("evaluate_js"), exposed);
  }
});

test("expression conditions follow MCP_BROWSER_ENABLE_EVAL", async () => {
  for (const [env, exposed] of [
    [{}, true],
    [{ MCP_BROWSER_ENABLE_EVAL: "0" }, false],
  ]) {
    const server = new McpBrowserDevToolsServer({
      config: loadConfig(env),
      browserAdapter: createFakeManager(),
    });

    const list = await server.handleRequest({
      jsonrpc: "2.0",
      id: 32,
      method: "tools/list",
    });
    const waitFor = list.result.tools.find((tool) => tool.name === "wait_for");
    assert.equal("expression" in waitFor.inputSchema.properties, exposed);
    assert.equal(
      "expression" in waitFor.inputSchema.properties.anyOf.items.properties,
      exposed,
    );

    const waited = await callTool(server, "wait_for", {
      sessionId: "session-1",
      expression: "true",
      timeoutMs: 50,
    });
    assert.equal(waited.error === undefined, exposed);

    const branched = await callTool(server, "run_steps", {
      sessionId: "session-1",
      steps: [
        {
          tool: "if",
          arguments: { condition: { expression: "true" }, then: [] },
        },
      ],
    });
    assert.equal(branched.error === undefined, exposed);
    if (!exposed) {
      assert.match(
        branched.error.message,
        /condition\.expression is not allowed/,
      );
    }
  }
});

test("initialize returns the server protocol version, not the client hint", async () => {
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "all" }),
    browserAdapter: createFakeManager(),
  });

  const response = await server.handleRequest({
    jsonrpc: "2.0",
    id: 32,
    method: "initialize",
    params: {
      protocolVersion: "9999-99-99",
    },
  });

  assert.equal(response.result.protocolVersion, "2024-11-05");
});

test("unknown tool calls return an error response", async () => {
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "all" }),
    browserAdapter: createFakeManager(),
  });

  const response = await server.handleRequest({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: {
      name: "missing_tool",
    },
  });

  assert.equal(response.error.code, -32000);
  assert.match(response.error.message, /Unknown tool/);
});

test("tool calls validate arguments against the declared schema", async () => {
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "all" }),
    browserAdapter: createFakeManager(),
  });

  const response = await server.handleRequest({
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: {
      name: "get_events",
      arguments: {
        sessionId: "session-1",
        limit: "50",
      },
    },
  });

  assert.equal(response.error.code, -32000);
  assert.match(response.error.message, /arguments\.limit must be an integer/);
});

test("get_storage filters the requested storage area", async () => {
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "all" }),
    browserAdapter: createFakeManager(),
  });

  const response = await server.handleRequest({
    jsonrpc: "2.0",
    id: 44,
    method: "tools/call",
    params: {
      name: "get_storage",
      arguments: {
        sessionId: "session-1",
        area: "localStorage",
      },
    },
  });

  assert.deepEqual(response.result.structuredContent.storage, {
    localStorage: {
      type: "localStorage",
      totalEntries: 1,
      returnedEntries: 1,
      truncated: false,
      entries: [{ key: "theme", value: "light" }],
    },
  });
});

test("compare_page_state compares bounded page fields across sessions", async () => {
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "all" }),
    browserAdapter: createFakeManager(),
  });

  const response = await server.handleRequest({
    jsonrpc: "2.0",
    id: 45,
    method: "tools/call",
    params: {
      name: "compare_page_state",
      arguments: {
        sessionIdA: "session-1",
        sessionIdB: "session-2",
      },
    },
  });

  assert.equal(response.result.structuredContent.matches, true);
  assert.equal(response.result.structuredContent.fields.url.equal, true);
});

test("compare_selector compares bounded element fields across sessions", async () => {
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "all" }),
    browserAdapter: createFakeManager(),
  });

  const response = await server.handleRequest({
    jsonrpc: "2.0",
    id: 46,
    method: "tools/call",
    params: {
      name: "compare_selector",
      arguments: {
        sessionIdA: "session-1",
        sessionIdB: "session-2",
        selector: "#app",
      },
    },
  });

  assert.equal(response.result.structuredContent.selector, "#app");
  assert.equal(response.result.structuredContent.matches, true);
  assert.equal(response.result.structuredContent.fields.found.equal, true);
});

test("restore_session_snapshot parses snapshot JSON before delegating", async () => {
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "all" }),
    browserAdapter: createFakeManager(),
  });

  const response = await server.handleRequest({
    jsonrpc: "2.0",
    id: 47,
    method: "tools/call",
    params: {
      name: "restore_session_snapshot",
      arguments: {
        sessionId: "session-1",
        snapshot: JSON.stringify({
          page: { url: "https://example.com/dashboard" },
          storage: {
            localStorage: {
              entries: [{ key: "theme", value: "dark" }],
            },
          },
        }),
        clearStorage: true,
      },
    },
  });

  assert.equal(response.result.structuredContent.clearStorage, true);
  assert.equal(
    response.result.structuredContent.snapshot.storage.localStorage.entries[0]
      .value,
    "dark",
  );
});

test("select requires either value or label", async () => {
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "all" }),
    browserAdapter: createFakeManager(),
  });

  const response = await server.handleRequest({
    jsonrpc: "2.0",
    id: 51,
    method: "tools/call",
    params: {
      name: "select",
      arguments: {
        sessionId: "session-1",
        selector: "#plan",
      },
    },
  });

  assert.equal(response.error.code, -32000);
  assert.match(response.error.message, /requires either value or label/);
});

test("wait_for requires at least one condition", async () => {
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "all" }),
    browserAdapter: createFakeManager(),
  });

  const response = await server.handleRequest({
    jsonrpc: "2.0",
    id: 52,
    method: "tools/call",
    params: {
      name: "wait_for",
      arguments: {
        sessionId: "session-1",
      },
    },
  });

  assert.equal(response.error.code, -32000);
  assert.match(response.error.message, /requires at least one/);
});

test("Firefox tool schemas only advertise screenshot formats the adapter supports", async () => {
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({
      MCP_BROWSER_TOOLS: "all",
      MCP_BROWSER_FAMILY: "firefox",
    }),
    browserAdapter: createFakeManager(),
  });

  const response = await server.handleRequest({
    jsonrpc: "2.0",
    id: 6,
    method: "tools/list",
  });

  const screenshotTool = response.result.tools.find(
    (tool) => tool.name === "take_screenshot",
  );

  assert.deepEqual(screenshotTool.inputSchema.properties.format.enum, [
    "png",
    "jpeg",
  ]);
});

test("auto mode requires browserFamily when creating a new tab", async () => {
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({
      MCP_BROWSER_TOOLS: "all",
      MCP_BROWSER_FAMILY: "auto",
    }),
    browserAdapter: createFakeManager(),
  });

  const response = await server.handleRequest({
    jsonrpc: "2.0",
    id: 39,
    method: "tools/list",
  });

  const newTabTool = response.result.tools.find(
    (tool) => tool.name === "new_tab",
  );

  assert.deepEqual(newTabTool.inputSchema.properties.browserFamily.enum, [
    "chromium",
    "firefox",
  ]);
  assert.deepEqual(newTabTool.inputSchema.required, ["browserFamily"]);
});

test("auto mode requires browserFamily when launching a browser", async () => {
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({
      MCP_BROWSER_TOOLS: "all",
      MCP_BROWSER_FAMILY: "auto",
    }),
    browserAdapter: createFakeManager(),
  });

  const response = await server.handleRequest({
    jsonrpc: "2.0",
    id: 54,
    method: "tools/list",
  });

  const launchBrowserTool = response.result.tools.find(
    (tool) => tool.name === "launch_browser",
  );

  assert.deepEqual(
    launchBrowserTool.inputSchema.properties.browserFamily.enum,
    ["chromium", "edge", "firefox"],
  );
  assert.deepEqual(launchBrowserTool.inputSchema.required, ["browserFamily"]);
  assert.equal(
    Object.hasOwn(launchBrowserTool.inputSchema.properties, "unsafeArgs"),
    false,
  );
  assert.doesNotMatch(launchBrowserTool.description, /unsafeArgs/);
});

test("auto mode requires browserFamily when ensuring a browser", async () => {
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({
      MCP_BROWSER_TOOLS: "all",
      MCP_BROWSER_FAMILY: "auto",
    }),
    browserAdapter: createFakeManager(),
  });

  const response = await server.handleRequest({
    jsonrpc: "2.0",
    id: 57,
    method: "tools/list",
  });

  const ensureBrowserTool = response.result.tools.find(
    (tool) => tool.name === "ensure_browser",
  );

  assert.deepEqual(
    ensureBrowserTool.inputSchema.properties.browserFamily.enum,
    ["chromium", "edge", "firefox"],
  );
  assert.deepEqual(ensureBrowserTool.inputSchema.required, ["browserFamily"]);
  assert.equal(
    Object.hasOwn(ensureBrowserTool.inputSchema.properties, "unsafeArgs"),
    false,
  );
});

test("unsafe launch args are only exposed when explicitly enabled", async () => {
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({
      MCP_BROWSER_TOOLS: "all",
      MCP_BROWSER_ENABLE_UNSAFE_LAUNCH_ARGS: "1",
    }),
    browserAdapter: createFakeManager(),
  });

  const response = await server.handleRequest({
    jsonrpc: "2.0",
    id: 58,
    method: "tools/list",
  });

  const launchBrowserTool = response.result.tools.find(
    (tool) => tool.name === "launch_browser",
  );
  const ensureBrowserTool = response.result.tools.find(
    (tool) => tool.name === "ensure_browser",
  );

  for (const tool of [launchBrowserTool, ensureBrowserTool]) {
    const { description, ...shape } = tool.inputSchema.properties.unsafeArgs;
    assert.deepEqual(shape, {
      type: "array",
      items: {
        type: "string",
      },
    });
    assert.match(description, /Extra browser flags/);
  }
  assert.match(launchBrowserTool.description, /unsafeArgs/);
});

test("launch_browser reuses a reachable browser instead of launching another", async () => {
  const launches = [];
  const server = createLaunchServer({
    chromiumAvailable: () => true,
    launches,
  });

  const response = await callTool(server, "launch_browser", {
    browserFamily: "chromium",
  });

  assert.equal(launches.length, 0);
  assert.equal(response.result.structuredContent.reused, true);
  assert.equal(response.result.structuredContent.launched, false);
});

test("launch_browser launches on an explicit port even when a browser is reachable", async () => {
  const launches = [];
  const server = createLaunchServer({
    chromiumAvailable: () => true,
    launches,
  });

  await callTool(server, "launch_browser", {
    browserFamily: "chromium",
    port: 9333,
  });

  assert.equal(launches.length, 1);
  assert.equal(launches[0].port, 9333);
});

test("parallel ensure_browser calls launch only one browser", async () => {
  const launches = [];
  const server = createLaunchServer({
    chromiumAvailable: () => launches.length > 0,
    launches,
  });

  const responses = await Promise.all(
    [1, 2, 3].map((id) =>
      callTool(
        server,
        "ensure_browser",
        { browserFamily: "chromium", createTab: false },
        id,
      ),
    ),
  );

  assert.equal(launches.length, 1);
  assert.deepEqual(
    responses.map((response) => response.result.structuredContent.launched),
    [true, false, false],
  );
});

test("ensure_browser does not launch when the browser misses one status check", async () => {
  const launches = [];
  let checks = 0;
  const server = createLaunchServer({
    chromiumAvailable: () => {
      checks += 1;
      return checks > 1;
    },
    launches,
  });

  const response = await callTool(server, "ensure_browser", {
    browserFamily: "chromium",
    createTab: false,
  });

  assert.equal(launches.length, 0);
  assert.equal(response.result.structuredContent.available, true);
});

test("ensure_browser treats Edge as available through the Chromium adapter in auto mode", async () => {
  const launches = [];
  const server = createLaunchServer({
    chromiumAvailable: () => true,
    launches,
  });

  const response = await callTool(server, "ensure_browser", {
    browserFamily: "edge",
    createTab: false,
  });

  assert.equal(launches.length, 0);
  assert.equal(response.result.structuredContent.available, true);
});

test("ensure_browser does not launch again while a launched browser is still starting", async () => {
  const launches = [];
  const server = createLaunchServer({
    chromiumAvailable: () => false,
    launches,
  });

  const [first, second] = await Promise.all([
    callTool(
      server,
      "ensure_browser",
      { browserFamily: "chromium", createTab: false },
      1,
    ),
    callTool(
      server,
      "ensure_browser",
      { browserFamily: "chromium", createTab: false },
      2,
    ),
  ]);

  assert.equal(launches.length, 1);
  assert.equal(first.result.structuredContent.launched, true);
  assert.match(
    second.error.message,
    /has not exposed its debugging endpoint yet/,
  );
});

test("launch_browser with an explicit profile does not reuse the running browser", async () => {
  const launches = [];
  const server = createLaunchServer({
    chromiumAvailable: () => true,
    launches,
  });

  await callTool(server, "launch_browser", {
    browserFamily: "chromium",
    userDataDir: "/profiles/other",
  });

  assert.equal(launches.length, 1);
  assert.equal(launches[0].userDataDir, "/profiles/other");
});

test("launch_browser opens the requested url when reusing a running browser", async () => {
  const launches = [];
  const server = createLaunchServer({
    chromiumAvailable: () => true,
    launches,
  });
  const tabs = [];
  server.browserAdapter.createTab = async (url, options) => {
    tabs.push([url, options.browserFamily]);
    return { targetId: "tab-9", url };
  };

  const response = await callTool(server, "launch_browser", {
    browserFamily: "chromium",
    url: "https://example.com/app",
  });

  assert.deepEqual(tabs, [["https://example.com/app", "chromium"]]);
  assert.equal(response.result.structuredContent.tab.targetId, "tab-9");
});

test("a confirmed launch does not block the next explicit launch", async () => {
  const launches = [];
  const server = createLaunchServer({
    chromiumAvailable: () => false,
    launches,
  });
  server.launchBrowser = async (args) => {
    launches.push(args);
    return {
      browserFamily: args.browserFamily,
      launched: true,
      doctorReport: { browserStatus: { available: true } },
    };
  };

  await callTool(server, "launch_browser", { browserFamily: "chromium" }, 1);
  const second = await callTool(
    server,
    "launch_browser",
    { browserFamily: "chromium", port: 9333 },
    2,
  );

  assert.equal(second.error, undefined);
  assert.equal(launches.length, 2);
});

test("wait_for passes anyOf and textExcludes to the adapter", async () => {
  const manager = createFakeManager();
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "all" }),
    browserAdapter: manager,
  });

  const anyOf = [
    { selector: "#status", textIncludes: "Paid" },
    { selector: "#status", textExcludes: "Processing" },
  ];
  const response = await callTool(server, "wait_for", {
    sessionId: "session-1",
    anyOf,
  });
  assert.deepEqual(response.result.structuredContent.condition.anyOf, anyOf);

  const mixed = await callTool(server, "wait_for", {
    sessionId: "session-1",
    selector: "#status",
    anyOf,
  });
  assert.match(mixed.error.message, /anyOf cannot be combined with selector/);

  const nested = await callTool(server, "wait_for", {
    sessionId: "session-1",
    anyOf: [{ anyOf }],
  });
  assert.match(nested.error.message, /anyOf is not allowed/);
});

test("wait_for passes text conditions to the adapter", async () => {
  const manager = createFakeManager();
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "all" }),
    browserAdapter: manager,
  });

  const response = await callTool(server, "wait_for", {
    sessionId: "session-1",
    selector: "#status",
    textIncludes: "Saved",
  });
  assert.equal(
    response.result.structuredContent.condition.textIncludes,
    "Saved",
  );

  const invalid = await callTool(server, "wait_for", {
    sessionId: "session-1",
    url: "https://example.com",
    textEquals: "Saved",
  });
  assert.match(invalid.error.message, /require selector/);
});

test("tool calls append timing entries when MCP_BROWSER_TIMING_LOG is set", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "timing-log-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const logFile = path.join(dir, "timing.jsonl");
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({
      MCP_BROWSER_TOOLS: "all",
      MCP_BROWSER_TIMING_LOG: logFile,
    }),
    browserAdapter: createFakeManager(),
  });

  await callTool(server, "take_screenshot", {
    sessionId: "session-1",
    output: "image",
  });
  await callTool(server, "wait_for", { sessionId: "session-1" });
  await callTool(server, "run_steps", {
    sessionId: "session-1",
    steps: [{ tool: "inspect_element", arguments: { selector: "#a" } }],
  });

  const entries = (await readFile(logFile, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(entries.length, 3);
  // The file it made is the owner's alone to read.
  if (process.platform !== "win32") {
    assert.equal((await stat(logFile)).mode & 0o777, 0o600);
  }
  assert.equal(entries[0].tool, "take_screenshot");
  assert.equal(entries[0].ok, true);
  assert.equal(entries[0].images, 1);
  assert.ok(entries[0].responseChars > 0);
  assert.equal(entries[1].tool, "wait_for");
  assert.equal(entries[1].ok, false);
  assert.equal(typeof entries[1].ms, "number");
  assert.equal(entries[2].steps, 1);
  assert.equal(entries[2].stepsOk, true);
});

test("the run_steps example in its description is a valid call", async () => {
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "all" }),
    browserAdapter: createFakeManager(),
  });
  const { tools } = (
    await server.handleRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" })
  ).result;
  const { description } = tools.find((tool) => tool.name === "run_steps");
  const steps = JSON.parse(
    description.slice(description.indexOf("[{"), description.indexOf("}]") + 2),
  );

  const response = await callRunSteps(server, {
    steps,
    sessionId: "session-1",
  });

  assert.equal(response.error, undefined);
  assert.equal(response.result.structuredContent.ranSteps, steps.length);
});

test("a failed run_steps batch reports the page and its controls", async () => {
  const { manager } = createFlakyClickManager([{ found: false }]);
  let snapshots = 0;
  manager.snapshotControls = async () => {
    snapshots += 1;
    return {
      url: "https://shop.test/pay",
      title: "Pay",
      controls: [{ locator: "#pay", role: "button", name: "Pay" }],
      moreControls: 0,
    };
  };
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "all" }),
    browserAdapter: manager,
  });

  const failed = (
    await callRunSteps(server, {
      sessionId: "session-1",
      steps: [{ tool: "click", arguments: { selector: "#buy", timeoutMs: 0 } }],
    })
  ).result.structuredContent;
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.page, {
    url: "https://shop.test/pay",
    title: "Pay",
    controls: [{ locator: "#pay", role: "button", name: "Pay" }],
    moreControls: 0,
  });

  const passed = (
    await callRunSteps(server, {
      sessionId: "session-1",
      steps: [{ tool: "sleep", arguments: { ms: 0 } }],
    })
  ).result.structuredContent;
  assert.equal(passed.ok, true);
  assert.equal("page" in passed, false);
  assert.equal(snapshots, 1);

  manager.snapshotControls = async () => {
    throw new Error("Session closed");
  };
  const snapshotFailed = (
    await callRunSteps(server, {
      sessionId: "session-1",
      steps: [{ tool: "click", arguments: { selector: "#buy", timeoutMs: 0 } }],
    })
  ).result.structuredContent;
  assert.equal(snapshotFailed.ok, false);
  assert.equal("page" in snapshotFailed, false);
});

// Every turn of every conversation pays for the tool definitions, so their
// size is held to a budget; raise it only for something worth the cost.
test("the default core tool set stays within its size budget", async () => {
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({}),
    browserAdapter: createFakeManager(),
  });
  const { tools } = (
    await server.handleRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" })
  ).result;
  assert.deepEqual(
    tools.map((tool) => tool.name).sort(),
    [...TOOL_GROUPS.core, "more_tools"].sort(),
  );
  assert.ok(
    // Raised from 17,200 when most of the server instructions (1,095
    // characters, now 127) moved into the descriptions of attach_tab,
    // run_steps, wait_for, and click. Raised from 17,400 for run_steps'
    // handlers (309 characters): one batch then survives a banner or a
    // dialog that would otherwise cost a failed call and another turn.
    // And to 17,800 for the watch step (85 characters): a batch can then
    // wait for its own result. And to 19,800 for MCP annotations on every
    // tool (930) and fuller descriptions of the seven tools that Glama's
    // tool-description score rated lowest (1,062: what they return, what
    // they leave in place, and when to use them); the list is the same
    // every turn, so prompt caching makes it cheap after the first, though
    // it still takes room in the context. And to 20,600 for the six tools
    // Glama still rated B (807): what close_tab ends and what
    // detaching keeps, that new_tab does not attach, what read_text leaves
    // out and how it shows a cut, that take_screenshot replaces a file only
    // with overwrite, and which more_tools calls change nothing. sessionId
    // stays undescribed: in 17 tools it would cost about 800 characters to
    // repeat what attach_tab already says. And to 20,660 for wait_for's
    // pointer to the watch tool (78): an agent asked to say when something
    // happens, without holding the session, looked for it among the listed
    // tools and concluded that the server could only wait in a call. And
    // to 20,750 for a step's name in run_steps and run_tabs (84): what a
    // saved batch is read by. And to 20,865 for the expect step (119): a
    // batch that is to be run again needs a check that fails with a reason,
    // and an agent finds it only here. And to 20,925 for where
    // take_screenshot may write a file (59): a path outside costs a call
    // that is refused, and an agent's first guess is often the Desktop.
    JSON.stringify(tools).length <= 20_925,
    `core tool definitions are ${JSON.stringify(tools).length} characters`,
  );
});

test("the tool definitions and instructions stay within their size budget", async () => {
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "all" }),
    browserAdapter: createFakeManager(),
  });
  const { tools } = (
    await server.handleRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" })
  ).result;
  const { instructions } = (
    await server.handleRequest({
      jsonrpc: "2.0",
      id: 2,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      },
    })
  ).result;

  // The watch tool names its command by the full paths of this install,
  // which are as long as the machine makes them: measured as if they were
  // the command's name, on Linux.
  const listed = JSON.stringify(tools).replace(
    JSON.stringify(backgroundRun(watchCommand(), server.config)).slice(1, -1),
    JSON.stringify(
      backgroundRun(
        { line: "mcp-browser-dev-tools watch" },
        server.config,
        "linux",
      ),
    ).slice(1, -1),
  );
  assert.ok(
    // Raised from 27,850 for run_steps' handlers and its watch step, as
    // above, and from 28,250 for the watch group (watch, unwatch,
    // list_watches: 1,900 characters, 200 of them for a watch's own
    // tab, and 150 for reactions), and from 30,400 for reactions on an
    // attached tab (220), and to 31,000 for the watch tool's pointer to
    // the watch command (145): a pull never wakes an agent that waits
    // between turns, and a background command can. And to 31,050 for that
    // pointer's "its --help shows the file" (26), since the package carries
    // no docs folder. Those are not in the default list, so only a server
    // set to list everything pays for them.
    // And to 34,000 for the annotations and descriptions above (2,966
    // with every tool listed), and to 34,650 for the six descriptions
    // above (631 here, as more_tools is not in this list). And to 34,710
    // for wait_for's pointer to the watch tool (78) and for the watch
    // tool's saying that its command is this server's (22). And to
    // 34,840 for the watch tool's trigger that reads an endpoint (121):
    // nothing else in the list says that a watch can. And to 34,925 for
    // a step's name (84), and to 35,045 for the expect step (119). And
    // to 35,225 for where take_screenshot, record_trace and record_video
    // may write a file (178).
    listed.length <= 35_225,
    `tool definitions are ${listed.length} characters`,
  );
  // The Codex CLI appends the instructions to every tool it lists.
  assert.ok(instructions.length <= 150);
  assert.doesNotMatch(JSON.stringify(tools), /"additionalProperties":false/);
});

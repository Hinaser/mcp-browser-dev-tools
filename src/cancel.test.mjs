import test from "node:test";

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { PassThrough } from "node:stream";

import { retryUntilActionable } from "./action-retry.mjs";
import { loadConfig } from "./config.mjs";
import { HandlerSet, prepareHandlers } from "./handlers.mjs";
import { McpBrowserDevToolsServer } from "./mcp-server.mjs";
import { createFakeManager } from "./mcp-test-support.mjs";
import { ELEMENT_NOT_ACTIONABLE } from "./page-context.mjs";
import { waitForPageCondition } from "./wait-for.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A server on in-memory streams, speaking JSON lines.
function startServer(options = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const replies = [];
  let text = "";
  output.on("data", (chunk) => {
    text += chunk;
    let end;
    while ((end = text.indexOf("\n")) >= 0) {
      const line = text.slice(0, end).trim();
      text = text.slice(end + 1);
      if (line) {
        replies.push(JSON.parse(line));
      }
    }
  });
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "all" }),
    browserAdapter: createFakeManager(),
    input,
    output,
    errorOutput: new PassThrough(),
    ...options,
  });
  server.start();
  const send = (message) => {
    input.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  };
  const replyTo = async (id) => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const reply = replies.find((entry) => entry.id === id);
      if (reply) {
        return reply;
      }
      await sleep(10);
    }
    return null;
  };
  return { server, input, send, replies, replyTo };
}

const longSleep = {
  name: "run_steps",
  arguments: {
    sessionId: "session-1",
    steps: [
      { tool: "sleep", arguments: { ms: 20_000 } },
      { tool: "click", arguments: { selector: "#never" } },
    ],
  },
};

test("a cancelled call stops and is not answered", async () => {
  const { server, send, replies, replyTo } = startServer();
  let clicks = 0;
  server.browserAdapter.click = async () => {
    clicks += 1;
    return { clicked: true };
  };

  send({ id: 7, method: "tools/call", params: longSleep });
  await sleep(30);
  assert.equal(server.inflight.size, 1);
  send({
    method: "notifications/cancelled",
    params: { requestId: 7, reason: "the user pressed stop" },
  });
  // The server is still answering, and the cancelled call is gone.
  send({ id: 8, method: "ping" });
  assert.ok(await replyTo(8));
  await sleep(50);
  assert.equal(server.inflight.size, 0, "the sleep ended at once");
  assert.equal(clicks, 0, "the step after it never started");
  assert.equal(
    replies.some((reply) => reply.id === 7),
    false,
    "no result for a cancelled call",
  );
});

test("a cancelled run_tabs call stops its tab and opens no more", async () => {
  const { server, send, replies } = startServer();
  let clicks = 0;
  server.browserAdapter.click = async () => {
    clicks += 1;
    return { clicked: true };
  };
  let opened = 0;
  const createTab = server.browserAdapter.createTab;
  server.browserAdapter.createTab = async (...args) => {
    opened += 1;
    return createTab.apply(server.browserAdapter, args);
  };
  const steps = [
    { tool: "sleep", arguments: { ms: 20_000 } },
    { tool: "click", arguments: { selector: "#never" } },
  ];
  send({
    id: 11,
    method: "tools/call",
    params: {
      name: "run_tabs",
      arguments: {
        concurrency: 1,
        browserFamily: "chromium",
        tabs: [
          { sessionId: "session-1", steps },
          { url: "https://example.com/second", steps },
        ],
      },
    },
  });
  await sleep(30);
  assert.equal(server.inflight.size, 1, "the first tab is sleeping");
  send({ method: "notifications/cancelled", params: { requestId: 11 } });
  await sleep(80);
  assert.equal(server.inflight.size, 0);
  assert.equal(clicks, 0, "the step after the sleep never started");
  assert.equal(opened, 0, "the second tab was never opened");
  assert.equal(
    replies.some((reply) => reply.id === 11),
    false,
  );
});

test("a step does not start when the call is cancelled while handlers are checked", async () => {
  const { server, send } = startServer();
  let navigations = 0;
  server.browserAdapter.navigate = async () => {
    navigations += 1;
    return {};
  };
  let readings = 0;
  server.browserAdapter.readTriggers = async (sessionId, triggers) => {
    readings += 1;
    // The reading before the navigate step: the cancel lands during it.
    if (readings === 2) {
      const [controller] = server.inflight.values();
      controller.abort(new Error("the call was cancelled"));
    }
    return {
      documentId: "doc-1",
      triggers: triggers.map(({ name }) => ({ name, invalid: 0, items: [] })),
    };
  };
  send({
    id: 12,
    method: "tools/call",
    params: {
      name: "run_steps",
      arguments: {
        sessionId: "session-1",
        steps: [
          { tool: "navigate", arguments: { url: "https://example.com/next" } },
        ],
        handlers: [{ name: "errors", items: "role=alert" }],
      },
    },
  });
  await sleep(80);
  assert.equal(readings, 2);
  assert.equal(server.inflight.size, 0);
  assert.equal(navigations, 0);
});

test("a cancel notice for a call that is not running does nothing", async () => {
  const { send, replyTo } = startServer();
  send({ method: "notifications/cancelled", params: { requestId: 99 } });
  send({ method: "notifications/cancelled" });
  send({ id: 1, method: "ping" });
  assert.ok(await replyTo(1));
});

test("a call that finishes is answered as before", async () => {
  const { server, send, replyTo } = startServer();
  send({
    id: 3,
    method: "tools/call",
    params: {
      name: "run_steps",
      arguments: {
        sessionId: "session-1",
        steps: [{ tool: "sleep", arguments: { ms: 1 } }],
      },
    },
  });
  const reply = await replyTo(3);
  assert.equal(reply.result.structuredContent.ok, true);
  assert.equal(server.inflight.size, 0);
});

test("when the client goes away, running calls stop and the app is told once", async () => {
  let told = 0;
  const { server, input, send } = startServer({
    onInputClosed: () => {
      told += 1;
    },
  });
  send({ id: 5, method: "tools/call", params: longSleep });
  await sleep(30);
  const [controller] = server.inflight.values();
  input.end();
  await sleep(50);
  assert.equal(controller.signal.aborted, true);
  assert.equal(controller.signal.reason.message, "the client disconnected");
  assert.equal(server.inflight.size, 0);
  // end and close both arrive; the app hears of it once.
  assert.equal(told, 1);
});

test("the app exits when its input closes, whatever keeps the process busy", async () => {
  const code = await new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
        import { PassThrough } from "node:stream";
        import { createBrowserDevToolsApp } from "./src/app.mjs";
        const input = new PassThrough();
        const app = createBrowserDevToolsApp({
          env: {},
          input,
          output: new PassThrough(),
          errorOutput: new PassThrough(),
        });
        app.installSignalHandlers();
        app.start();
        // Stands for an open browser connection.
        setInterval(() => {}, 1000);
        setTimeout(() => input.end(), 50);
        setTimeout(() => process.exit(3), 5000);
      `,
      ],
      { timeout: 10_000 },
      (error) => resolve(error?.code ?? 0),
    );
    child.stdin.end();
  });
  assert.equal(code, 0);
});

test("an aborted action stops before its next try", async () => {
  const controller = new AbortController();
  const blocked = Object.assign(new Error("covered"), {
    code: ELEMENT_NOT_ACTIONABLE,
  });
  let attempts = 0;
  await assert.rejects(
    retryUntilActionable(
      async () => {
        attempts += 1;
        controller.abort(new Error("the call was cancelled"));
        throw blocked;
      },
      2000,
      { signal: controller.signal },
    ),
    /stopped: the call was cancelled/,
  );
  assert.equal(attempts, 1);
});

test("an aborted wait_for stops before its next look", async () => {
  const controller = new AbortController();
  let looks = 0;
  await assert.rejects(
    waitForPageCondition({
      getPageState: async () => ({ url: "https://example.com" }),
      inspectElement: async () => {
        looks += 1;
        controller.abort(new Error("the client disconnected"));
        return { found: false };
      },
      evaluate: async () => null,
      options: { selector: "#done", timeoutMs: 5000, pollIntervalMs: 10 },
      signal: controller.signal,
    }),
    /stopped: the client disconnected/,
  );
  assert.equal(looks, 1);
});

test("aborted handlers read nothing and start no reaction", async () => {
  const controller = new AbortController();
  let readings = 0;
  const clicks = [];
  const tools = new Map([
    [
      "click",
      {
        definition: { inputSchema: { type: "object" } },
        handler: async (args) => {
          clicks.push(args.selector);
          return { clicked: true };
        },
      },
    ],
  ]);
  const item = (ref) => ({ ref, key: `["${ref}"]`, fields: {} });
  const adapter = {
    async readTriggers(sessionId, triggers) {
      readings += 1;
      return {
        documentId: "doc-1",
        triggers: triggers.map(({ name }) => ({
          name,
          invalid: 0,
          items: [item("e1"), item("e2")],
        })),
      };
    },
    async readTriggerItem(sessionId, ref) {
      // The call is cancelled while the first item is being handled.
      if (ref === "e1" && clicks.length === 1) {
        controller.abort(new Error("the call was cancelled"));
      }
      return {
        found: true,
        documentId: "doc-1",
        passes: true,
        key: `["${ref}"]`,
        fields: {},
      };
    },
  };
  const set = new HandlerSet({
    handlers: prepareHandlers(
      [
        {
          name: "banner",
          items: "role=dialog",
          steps: [
            { tool: "click", arguments: { selector: "text=A" } },
            { tool: "click", arguments: { selector: "text=B" } },
          ],
        },
      ],
      { getTools: () => tools, sessionId: "session-1" },
    ),
    sessionId: "session-1",
    browserAdapter: adapter,
    getTools: () => tools,
    signal: controller.signal,
  });
  await set.check();
  assert.deepEqual(clicks, ["ref=e1 >> text=A"], "no second action, no e2");
  assert.equal(await set.check(), false);
  assert.equal(readings, 1, "no reading once aborted");
});

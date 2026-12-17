import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { RUN_EXIT, runRunCommand } from "./run-command.mjs";

// What the command says of its own settings, with no browser: the rest
// of it is tested against a real one (run-command.browser.test.mjs).

const STEPS = {
  url: "https://example.com/orders",
  steps: [
    {
      name: "the heading",
      tool: "expect",
      arguments: { selector: "h1", textIncludes: "Orders" },
    },
  ],
};

async function run(t, env, options = {}, adapter = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), "run-command-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "orders.json");
  await writeFile(file, JSON.stringify(STEPS));
  const lines = [];
  const notices = [];
  const adapters = [];
  const code = await runRunCommand({
    positional: [file],
    options,
    // Never the home folder of whoever runs the tests.
    env: { MCP_BROWSER_HOME: path.join(directory, "home"), ...env },
    output: {
      write: (text, done) => {
        lines.push(...text.split("\n").filter(Boolean).map(JSON.parse));
        done?.();
        return true;
      },
      once: () => {},
      off: () => {},
    },
    errorOutput: { write: (text) => notices.push(text) },
    createAdapter: (config) => {
      adapters.push(config);
      return adapter;
    },
    onSignal: () => () => {},
    homeDirectory: directory,
  });
  return { code, lines, said: notices.join(""), adapters };
}

test("a CDP_BASE_URL that is no kind of browser address is said to be none, without --verbose", async (t) => {
  const { code, lines, said } = await run(t, {
    CDP_BASE_URL: "ftp://browser.example/devtools/browser/0b1c?token=s3cret",
    MCP_BROWSER_ALLOW_REMOTE_ENDPOINTS: "1",
  });

  assert.equal(code, RUN_EXIT.error);
  assert.match(
    said,
    /^run: CDP_BASE_URL must be the http:\/\/ or https:\/\/ address of a debugging port, where \/json\/version answers, or the ws:\/\/ or wss:\/\/ address of a browser's own WebSocket\n$/,
  );
  assert.doesNotMatch(said, /0b1c|s3cret|browser\.example/);
  assert.deepEqual(lines, [
    { type: "ended", ok: false, reason: "error", exit: 1 },
  ]);
});

test("a browser reached by its WebSocket that asks its person is waited for, and what becomes of the connection is said without --verbose", async (t) => {
  const answers = [
    { available: false, waiting: true },
    { available: false, waiting: true },
    {
      available: false,
      error:
        "The browser's WebSocket did not open: nothing answers at the address of CDP_BASE_URL, or the browser refused the connection",
    },
  ];
  let closed = 0;
  const { code, lines, said, adapters } = await run(
    t,
    {
      CDP_BASE_URL: "wss://browser.example/devtools/browser/0b1c?token=s3cret",
      MCP_BROWSER_ALLOW_REMOTE_ENDPOINTS: "1",
    },
    {},
    {
      getBrowserStatus: async () => answers.shift(),
      listSessions: () => [],
      closeAll: async () => {
        closed += 1;
      },
    },
  );

  assert.equal(code, RUN_EXIT.error, said);
  assert.equal(adapters.length, 1);
  assert.deepEqual(answers, [], said);
  assert.equal(
    said,
    "run: the browser has not answered the connection yet. If Chrome asks whether to allow remote debugging, allow it there\n" +
      "run: The browser's WebSocket did not open: nothing answers at the address of CDP_BASE_URL, or the browser refused the connection\n",
  );
  assert.doesNotMatch(said, /0b1c|s3cret|browser\.example/);
  assert.deepEqual(lines.at(-1), {
    type: "ended",
    ok: false,
    reason: "error",
    exit: 1,
    ranSteps: 0,
  });
  assert.ok(closed >= 1);
});

test("an endpoint on another machine is refused in the settings' own words", async (t) => {
  const { code, said, adapters } = await run(t, {
    CDP_BASE_URL: "http://192.0.2.10:9222",
  });

  assert.equal(code, RUN_EXIT.error);
  assert.match(
    said,
    /^run: CDP_BASE_URL must point to a loopback host unless MCP_BROWSER_ALLOW_REMOTE_ENDPOINTS=1\n$/,
  );
  assert.deepEqual(adapters, []);
});

test("another setting's mistake, which may quote its value, waits for --verbose", async (t) => {
  const env = { MCP_BROWSER_TOOLS: "wss://browser.example/?token=s3cret" };
  const quiet = await run(t, env);

  assert.equal(quiet.code, RUN_EXIT.error);
  assert.match(quiet.said, /^run: it could not start, or could not go on/);
  assert.doesNotMatch(quiet.said, /s3cret|browser\.example/);

  const verbose = await run(t, env, { verbose: true });
  assert.match(verbose.said, /MCP_BROWSER_TOOLS has an unknown group or tool/);
});

test("a check of the steps file asks no browser, whatever CDP_BASE_URL is", async (t) => {
  const { code, lines, said } = await run(
    t,
    { CDP_BASE_URL: "ws://127.0.0.1:9222/devtools/browser/0b1c" },
    { check: true },
  );

  assert.equal(code, 0);
  assert.equal(said, "");
  assert.deepEqual(
    lines.map((line) => line.type),
    ["checked"],
  );
});

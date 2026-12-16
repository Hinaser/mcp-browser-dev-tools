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

async function run(t, env, options = {}) {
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
      return {};
    },
    onSignal: () => () => {},
    homeDirectory: directory,
  });
  return { code, lines, said: notices.join(""), adapters };
}

test("a CDP_BASE_URL that is a browser's WebSocket is said to be one, without --verbose", async (t) => {
  const { code, lines, said } = await run(t, {
    CDP_BASE_URL: "wss://browser.example/devtools/browser/0b1c?token=s3cret",
    MCP_BROWSER_ALLOW_REMOTE_ENDPOINTS: "1",
  });

  assert.equal(code, RUN_EXIT.error);
  assert.match(
    said,
    /^run: CDP_BASE_URL must be the http:\/\/ or https:\/\/ address of a debugging port, where \/json\/version answers; the ws:\/\/ or wss:\/\/ address of a browser is not one/,
  );
  assert.doesNotMatch(said, /0b1c|s3cret|browser\.example/);
  assert.deepEqual(lines, [
    { type: "ended", ok: false, reason: "error", exit: 1 },
  ]);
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

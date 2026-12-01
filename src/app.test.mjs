import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describeFatalError } from "./app.mjs";

function runScript(code) {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      ["--input-type=module", "-e", code],
      { timeout: 10_000 },
      (error, _stdout, stderr) => {
        resolve({ code: error?.code ?? 0, stderr });
      },
    );
    child.stdin.end();
  });
}

test("uncaught exception is logged to stderr before exit", async () => {
  const { code, stderr } = await runScript(`
    import { createBrowserDevToolsApp } from "./src/app.mjs";
    const app = createBrowserDevToolsApp({
      input: new (await import("node:stream")).PassThrough(),
      output: new (await import("node:stream")).PassThrough(),
    });
    app.installSignalHandlers();
    setTimeout(() => { throw new Error("boom hunter2"); }, 10);
  `);

  assert.equal(code, 1);
  assert.match(stderr, /uncaught exception: Error\n\s+at /);
  assert.doesNotMatch(stderr, /hunter2/);
  assert.match(stderr, /process exiting with code 1/);
});

test("unhandled rejection is logged to stderr before exit", async () => {
  const { code, stderr } = await runScript(`
    import { createBrowserDevToolsApp } from "./src/app.mjs";
    const app = createBrowserDevToolsApp({
      input: new (await import("node:stream")).PassThrough(),
      output: new (await import("node:stream")).PassThrough(),
    });
    app.installSignalHandlers();
    setTimeout(() => { Promise.reject(new Error("async boom hunter2")); }, 10);
  `);

  assert.equal(code, 1);
  assert.match(stderr, /unhandled rejection: Error\n\s+at /);
  assert.doesNotMatch(stderr, /hunter2/);
  assert.match(stderr, /process exiting with code 1/);
});

// Windows has no signals to catch: there, kill ends the process at once.
const NO_SIGNALS =
  process.platform === "win32" && "Windows ends a signalled process at once";

test(
  "a signal during a fatal shutdown keeps cleanup and exit code 1",
  {
    skip: NO_SIGNALS,
  },
  async () => {
    const { code, stderr } = await runScript(`
    import { createBrowserDevToolsApp } from "./src/app.mjs";
    const app = createBrowserDevToolsApp({
      input: new (await import("node:stream")).PassThrough(),
      output: new (await import("node:stream")).PassThrough(),
      extraCloseHandlers: [
        async () => {
          process.kill(process.pid, "SIGTERM");
          await new Promise((resolve) => setTimeout(resolve, 100));
          process.stderr.write("cleanup finished\\n");
        },
      ],
    });
    app.installSignalHandlers();
    setTimeout(() => { throw new Error("boom"); }, 10);
  `);

    assert.equal(code, 1);
    assert.match(stderr, /cleanup finished/);
  },
);

test("a closed stderr pipe shuts the server down instead of looping", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mbdt-app-"));
  const logFile = join(dir, "server.log");
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
        import { createBrowserDevToolsApp } from "./src/app.mjs";
        const app = createBrowserDevToolsApp({
          input: new (await import("node:stream")).PassThrough(),
          output: new (await import("node:stream")).PassThrough(),
        });
        app.installSignalHandlers();
        setInterval(() => app.logger.info("tick"), 5);
      `,
    ],
    {
      env: {
        ...process.env,
        MCP_BROWSER_LOG_LEVEL: "info",
        MCP_BROWSER_LOG_FILE: logFile,
      },
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  child.stderr.once("data", () => child.stderr.destroy());

  try {
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("server did not exit after stderr closed"));
      }, 10_000);
      child.on("exit", (exitCode) => {
        clearTimeout(timer);
        resolve(exitCode);
      });
    });

    assert.equal(code, 0);
    const log = readFileSync(logFile, "utf8");
    assert.match(log, /stderr failed: EPIPE/);
    assert.doesNotMatch(log, /uncaught exception/);
    assert.ok(statSync(logFile).size < 64 * 1024);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("describeFatalError keeps the type, code, and frames but not the message", () => {
  const error = new Error("typed hunter2 into https://example.test/?token=1");
  error.code = "ERR_TEST";

  const text = describeFatalError(error);

  assert.match(text, /^Error \[ERR_TEST\]\n\s+at /);
  assert.doesNotMatch(text, /hunter2|example\.test/);
  assert.equal(describeFatalError("hunter2"), "non-Error value (string)");
});

test("describeFatalError drops message lines that look like frames", () => {
  class PageError extends Error {
    constructor(message) {
      super(message);
      this.name = "PageError";
    }
  }
  const error = new PageError(
    "page said\n    at https://example.test/?token=hunter2",
  );

  const text = describeFatalError(error);

  assert.match(text, /^PageError\n\s+at /);
  assert.doesNotMatch(text, /hunter2|example\.test/);
});

test("a stream error without a code is logged without its message", async () => {
  const { code, stderr } = await runScript(`
    import { PassThrough } from "node:stream";
    import { createBrowserDevToolsApp } from "./src/app.mjs";
    const output = new PassThrough();
    const app = createBrowserDevToolsApp({
      env: { MCP_BROWSER_LOG_LEVEL: "info" },
      input: new PassThrough(),
      output,
    });
    app.installSignalHandlers();
    output.emit("error", new Error("typed hunter2"));
  `);

  assert.equal(code, 0);
  assert.match(stderr, /info: stdout failed: Error\n/);
  assert.doesNotMatch(stderr, /hunter2/);
});

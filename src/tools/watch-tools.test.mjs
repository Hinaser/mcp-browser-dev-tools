import test from "node:test";

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import process from "node:process";

import { loadConfig } from "../config.mjs";
import { McpBrowserDevToolsServer } from "../mcp-server.mjs";
import { createFakeManager } from "../mcp-test-support.mjs";
import { backgroundRun, watchCommand } from "./watch-tools.mjs";

const posix = process.platform !== "win32";

// What a POSIX shell makes of a command line: its words, one per line.
const words = (line) =>
  spawnSync("/bin/sh", ["-c", `printf '%s\\n' ${line}`], {
    encoding: "utf8",
  })
    .stdout.split("\n")
    .slice(0, -1);

const onWindows = (execPath, cliPath) =>
  watchCommand({ execPath, cliPath, platform: "win32", electron: false });

test("the watch command names this node and this package's cli by their paths", () => {
  const command = watchCommand({
    execPath: "/usr/local/bin/node",
    cliPath:
      "/home/me/.npm/_npx/1a2b/node_modules/mcp-browser-dev-tools/cli.mjs",
    platform: "linux",
    electron: false,
  });
  assert.equal(
    command.line,
    "/usr/local/bin/node /home/me/.npm/_npx/1a2b/node_modules/mcp-browser-dev-tools/cli.mjs watch",
  );
});

test(
  "the watch command quotes a path a POSIX shell would split or change",
  { skip: !posix && "needs a POSIX shell" },
  () => {
    const parts = {
      execPath: "/opt/my node/bin/node",
      cliPath: "/Users/o'brien/$HOME `x`/cli.mjs",
    };
    const { line } = watchCommand({
      ...parts,
      platform: "darwin",
      electron: false,
    });
    assert.deepEqual(words(line), [parts.execPath, parts.cliPath, "watch"]);
  },
);

test("on Windows the watch command quotes paths, whose backslashes Git Bash would take as escapes", () => {
  assert.equal(
    onWindows(
      "C:\\Program Files\\nodejs\\node.exe",
      "C:\\Users\\me\\AppData\\Local\\npm-cache\\_npx\\1a2b\\node_modules\\mcp-browser-dev-tools\\cli.mjs",
    ).line,
    '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\me\\AppData\\Local\\npm-cache\\_npx\\1a2b\\node_modules\\mcp-browser-dev-tools\\cli.mjs" watch',
  );
});

test("on Windows a path that some shell expands even in double quotes gets no one line", () => {
  for (const cliPath of [
    "C:\\build$USER\\cli.mjs",
    "C:\\build`x`\\cli.mjs",
    "C:\\build%TEMP%\\cli.mjs",
    "C:\\build!x!\\cli.mjs",
    "C:\\build\u201ctest\u201d\\cli.mjs",
    "\\\\server\\share\\cli.mjs",
  ]) {
    const command = onWindows("C:\\nodejs\\node.exe", cliPath);
    assert.equal(command.line, null, cliPath);
    assert.deepEqual(command.parts, ["C:\\nodejs\\node.exe", cliPath, "watch"]);
  }
});

test("a server run in a client's Electron app names plain node, not the app", () => {
  assert.equal(
    watchCommand({
      execPath: "/Applications/Some Client.app/Contents/MacOS/Some Client",
      cliPath: "/x/cli.mjs",
      platform: "darwin",
      electron: true,
    }).line,
    "node /x/cli.mjs watch",
  );
});

test("how to run the command names the server's browser settings that are not the defaults", () => {
  const command = { parts: ["/n", "/c.mjs", "watch"], line: "/n /c.mjs watch" };
  const run = (env, platform = "linux") =>
    backgroundRun(command, loadConfig(env), platform);
  assert.equal(
    run({}),
    "/n /c.mjs watch <file> (same triggers, own tab), as a background command",
  );
  assert.equal(
    run({ CDP_BASE_URL: "http://127.0.0.1:9333/", MCP_BROWSER_FAMILY: "edge" }),
    "/n /c.mjs watch <file> (same triggers, own tab), as a background command with CDP_BASE_URL=http://127.0.0.1:9333 and MCP_BROWSER_FAMILY=edge in its environment",
  );
  // An endpoint with a password, a path, a query or a fragment, any of
  // which may hold a token, is not written out.
  for (const CDP_BASE_URL of [
    "http://user:secret@127.0.0.1:9222",
    "http://127.0.0.1:9333/proxy/secret",
    "http://127.0.0.1:9333/?secret=1",
    "http://127.0.0.1:9333/#secret",
  ]) {
    assert.equal(
      run({ CDP_BASE_URL }),
      "/n /c.mjs watch <file> (same triggers, own tab), as a background command with CDP_BASE_URL as this server has it in its environment",
      CDP_BASE_URL,
    );
  }
  // Nor is one elsewhere, which also needs its permission.
  const remote = run({
    CDP_BASE_URL: "http://browser.internal:9222",
    MCP_BROWSER_ALLOW_REMOTE_ENDPOINTS: "1",
  });
  assert.equal(
    remote,
    "/n /c.mjs watch <file> (same triggers, own tab), as a background command with CDP_BASE_URL as this server has it and MCP_BROWSER_ALLOW_REMOTE_ENDPOINTS=1 in its environment",
  );
  // A Firefox server does not use the CDP endpoint, whatever it is set to.
  assert.equal(
    run({
      MCP_BROWSER_FAMILY: "firefox",
      CDP_BASE_URL: "http://browser.internal:9222",
    }),
    "/n /c.mjs watch <file> (same triggers, own tab), as a background command; it needs Chrome or Edge",
  );
  assert.match(
    run({ MCP_BROWSER_FAMILY: "firefox" }),
    /; it needs Chrome or Edge$/,
  );
  assert.equal(
    backgroundRun(
      { parts: ['"C:\\n.exe"'], line: '"C:\\n.exe" watch' },
      loadConfig({}),
      "win32",
    ),
    '"C:\\n.exe" watch <file> (same triggers, own tab), as a background command, & before it in PowerShell',
  );
  assert.equal(
    backgroundRun(
      { parts: ["C:\\n.exe", "C:\\b$x\\cli.mjs", "watch"], line: null },
      loadConfig({}),
      "win32",
    ),
    "the program C:\\n.exe with the arguments C:\\b$x\\cli.mjs watch <file>, quoted for your shell (same triggers, own tab), as a background command",
  );
});

test(
  "the watch command of this install runs its watch command",
  { skip: !posix && "needs a POSIX shell" },
  () => {
    const run = spawnSync("/bin/sh", ["-c", `${watchCommand().line} --help`], {
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /watch file/i);
  },
);

test("wait_for points to the watch tool, and the watch tool says how to run its command", async () => {
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "watch" }),
    browserAdapter: createFakeManager(),
  });
  const { tools } = (
    await server.handleRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" })
  ).result;
  const described = (name) =>
    tools.find((tool) => tool.name === name).description;
  assert.match(
    described("wait_for"),
    /For a wait of minutes or more, see the watch tool and its background command\./,
  );
  assert.ok(
    described("watch").includes(
      `run this server's watch command, ${backgroundRun(watchCommand(), server.config)}: a JSON line per event`,
    ),
  );
});

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  parseCliArgs,
  parseFirefoxBidiServerInfo,
  resolveFirefoxDoctorEndpoint,
  runCli,
} from "./cli.mjs";
import { PACKAGE_VERSION } from "./package-info.mjs";

test("parseCliArgs defaults to serve", () => {
  assert.deepEqual(parseCliArgs([]), {
    command: "serve",
    positional: [],
    options: {},
    repeated: [],
    values: {},
  });
});

test("parseCliArgs parses positional arguments and flags", () => {
  assert.deepEqual(
    parseCliArgs([
      "open",
      "http://127.0.0.1:3000",
      "--family",
      "firefox",
      "--port=9222",
      "--wait-ms",
      "2000",
      "--no-doctor",
    ]),
    {
      command: "open",
      positional: ["http://127.0.0.1:3000"],
      options: {
        family: "firefox",
        port: "9222",
        "wait-ms": "2000",
        "no-doctor": true,
      },
      repeated: [],
      values: {
        family: ["firefox"],
        port: ["9222"],
        "wait-ms": ["2000"],
        "no-doctor": [true],
      },
    },
  );
});

test("parseCliArgs keeps a value whole, and says which options were given twice", () => {
  // Split at the first "=" only: before, what followed a second one was
  // dropped, so a wrong value could pass for the right one.
  assert.deepEqual(
    parseCliArgs([
      "watch",
      "allow",
      "mail",
      "--confirm=abc=typo",
      "--url=https://example.com/?a=b&c=d",
      "--empty=",
    ]),
    {
      command: "watch",
      positional: ["allow", "mail"],
      options: {
        confirm: "abc=typo",
        url: "https://example.com/?a=b&c=d",
        empty: "",
      },
      repeated: [],
      values: {
        confirm: ["abc=typo"],
        url: ["https://example.com/?a=b&c=d"],
        empty: [""],
      },
    },
  );
  const twice = parseCliArgs([
    "watch",
    "mail",
    "--allow-exec",
    "one",
    "--once",
    "--allow-exec=two",
    "--once",
    "--allow-exec",
    "three",
  ]);
  assert.deepEqual(twice.options, { "allow-exec": "three", once: true });
  assert.deepEqual(twice.repeated, ["allow-exec", "once"]);
  // "--" ends the options: what follows is a word, whatever it begins
  // with.
  assert.deepEqual(
    parseCliArgs([
      "watch",
      "verify",
      "--timeout",
      "30s",
      "--",
      "--mail",
      "--x=1",
    ]),
    {
      command: "watch",
      positional: ["verify", "--mail", "--x=1"],
      options: { timeout: "30s" },
      repeated: [],
      values: { timeout: ["30s"] },
    },
  );
  // Every value of each, in order, for an option that is meant to be
  // given several times.
  assert.deepEqual(twice.values, {
    "allow-exec": ["one", "two", "three"],
    once: [true, true],
  });
  assert.deepEqual(
    parseCliArgs(["watch", "new", "pr", "--param", "a=1", "--param=b=2=3"])
      .values.param,
    ["a=1", "b=2=3"],
  );
});

test("runCli prints usage for top-level --help", async () => {
  let output = "";
  const originalWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => {
    output += String(chunk);
    return true;
  };

  try {
    await runCli(["--help"]);
  } finally {
    process.stdout.write = originalWrite;
  }

  assert.match(output, /Usage: mcp-browser-dev-tools/);
});

test("runCli prints the watch command's own help, which the package carries in place of its docs", async () => {
  const printed = async (argv) => {
    let output = "";
    const originalWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk) => {
      output += String(chunk);
      return true;
    };
    try {
      await runCli(argv);
    } finally {
      process.stdout.write = originalWrite;
    }
    return output;
  };

  const help = await printed(["watch", "--help"]);
  // --help takes the word after it as its value: still a request for help.
  assert.equal(await printed(["watch", "--help", "thread.json"]), help);
  assert.equal(await printed(["watch", "thread.json", "--help"]), help);
  assert.equal(await printed(["help", "watch"]), help);
  for (const part of [
    "Usage: mcp-browser-dev-tools watch <file or name> [options]",
    "The watch file is a JSON object of at most 64 KB",
    '"afterGap": "fire"',
    "mcp-browser-dev-tools watch thread.json --dry-run",
    "mcp-browser-dev-tools watch thread.json --once --timeout 2h",
    "mcp-browser-dev-tools watch thread.json --timeout 29m",
    "never put them in a",
    "--allow-exec <sha>",
  ]) {
    assert.ok(help.includes(part), `watch --help says ${part}`);
  }
  // The page it links to is the one of the installed version, and the
  // repository still has it where the link points.
  const link = help.match(
    /https:\/\/github\.com\/Hinaser\/mcp-browser-dev-tools\/blob\/v([^/]+)\/(docs\/watch-command\.md)/,
  );
  assert.ok(link, "watch --help links its page");
  assert.equal(link[1], PACKAGE_VERSION);
  assert.ok(existsSync(new URL(`../${link[2]}`, import.meta.url)));

  const usage = await printed(["--help"]);
  assert.match(usage, /watch --help: the watch file/);
  assert.doesNotMatch(usage, /The watch file is a JSON object/);
});

test("runCli prints the package version for top-level --version", async () => {
  let output = "";
  const originalWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => {
    output += String(chunk);
    return true;
  };

  try {
    await runCli(["--version"]);
  } finally {
    process.stdout.write = originalWrite;
  }

  assert.equal(output.trim(), PACKAGE_VERSION);
});

test("runCli rejects non-loopback remote debugging addresses by default", async () => {
  await assert.rejects(
    runCli([
      "open",
      "https://example.com",
      "--family",
      "chromium",
      "--address",
      "0.0.0.0",
    ]),
    /MCP_BROWSER_ALLOW_REMOTE_ENDPOINTS=1/,
  );
});

test("runCli rejects non-loopback relay listen hosts by default", async () => {
  await assert.rejects(
    runCli(["relay", "--listen-host", "0.0.0.0"]),
    /MCP_BROWSER_ALLOW_REMOTE_ENDPOINTS=1/,
  );
});

test("parseFirefoxBidiServerInfo converts Firefox server metadata into an endpoint URL", () => {
  assert.equal(
    parseFirefoxBidiServerInfo(
      JSON.stringify({
        ws_host: "127.0.0.1",
        ws_port: 9321,
      }),
    ),
    "ws://127.0.0.1:9321",
  );
});

test("parseFirefoxBidiServerInfo preserves direct websocket session URLs", () => {
  assert.equal(
    parseFirefoxBidiServerInfo(
      JSON.stringify({
        webSocketUrl: "ws://127.0.0.1:9222/session/direct",
      }),
    ),
    "ws://127.0.0.1:9222/session/direct",
  );
});

test("resolveFirefoxDoctorEndpoint reads Firefox server info from the launched profile", async () => {
  const profileDir = await mkdtemp(path.join(os.tmpdir(), "firefox-bidi-"));
  await writeFile(
    path.join(profileDir, "WebDriverBiDiServer.json"),
    JSON.stringify({
      ws_host: "127.0.0.1",
      ws_port: 9555,
    }),
    "utf8",
  );

  assert.equal(
    await resolveFirefoxDoctorEndpoint({
      userDataDir: profileDir,
      fallbackPort: "9222",
    }),
    "ws://127.0.0.1:9555",
  );
});

test("resolveFirefoxDoctorEndpoint falls back to the requested port until Firefox publishes server info", async () => {
  const profileDir = await mkdtemp(path.join(os.tmpdir(), "firefox-bidi-"));

  assert.equal(
    await resolveFirefoxDoctorEndpoint({
      userDataDir: profileDir,
      fallbackPort: "9222",
    }),
    "ws://127.0.0.1:9222",
  );
});

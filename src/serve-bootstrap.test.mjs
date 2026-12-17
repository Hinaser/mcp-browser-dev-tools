import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import { loadConfig } from "./config.mjs";
import { bootstrapWslRelay, _internal } from "./serve-bootstrap.mjs";

class FakeStream extends EventEmitter {}

class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.stdout = new FakeStream();
    this.stderr = new FakeStream();
    this.pid = 4321;
    this.exitCode = null;
    this.killed = false;
  }

  kill() {
    this.killed = true;
    this.exitCode = 0;
    this.emit("exit", 0, null);
  }
}

test("parseRelayListeningLine extracts relay binding metadata", () => {
  assert.deepEqual(
    _internal.parseRelayListeningLine(
      "relay listening on 172.20.128.1:9223 -> 127.0.0.1:9222",
    ),
    {
      listenHost: "172.20.128.1",
      listenPort: 9223,
      target: "127.0.0.1:9222",
    },
  );
});

test("toWslUncPath converts a WSL path into a Windows UNC path", () => {
  assert.equal(
    _internal.toWslUncPath("/home/hinaser/project/src/cli.mjs", "Ubuntu"),
    "\\\\wsl.localhost\\Ubuntu\\home\\hinaser\\project\\src\\cli.mjs",
  );
});

test("bootstrapWslRelay starts a Windows relay and returns env overrides", async () => {
  let capturedCommand = null;
  let capturedArgs = null;
  const child = new FakeChild();

  const bootstrapPromise = bootstrapWslRelay(
    {
      config: loadConfig({}),
      env: {
        WSL_INTEROP: "/run/WSL/123_interop",
        WSL_DISTRO_NAME: "Ubuntu",
      },
    },
    {
      platform: "linux",
      release: "6.6.87.2-microsoft-standard-WSL2",
      cliScriptPath: "/home/hinaser/project/src/cli.mjs",
      spawnProcess: (command, args) => {
        capturedCommand = command;
        capturedArgs = args;
        queueMicrotask(() => {
          child.stdout.emit(
            "data",
            "relay listening on 172.20.128.1:9222 -> 127.0.0.1:9222\n",
          );
        });
        return child;
      },
      errorOutput: {
        write() {
          return true;
        },
      },
    },
  );

  const bootstrap = await bootstrapPromise;

  assert.equal(capturedCommand, "powershell.exe");
  assert.match(
    capturedArgs[4],
    /relay --wsl --listen-port 9222 --target-port 9222/,
  );
  assert.equal(bootstrap.env.MCP_BROWSER_ALLOW_REMOTE_ENDPOINTS, "1");
  assert.equal(bootstrap.env.CDP_BASE_URL, "http://172.20.128.1:9222");
  assert.equal(bootstrap.bridge.processId, 4321);

  await bootstrap.close();
  assert.equal(child.killed, true);
});

test("bootstrapWslRelay keeps a browser's WebSocket address a WebSocket address, at the relay", async () => {
  let capturedArgs = null;
  const child = new FakeChild();
  const bootstrap = await bootstrapWslRelay(
    {
      config: loadConfig({
        CDP_BASE_URL: "ws://127.0.0.1:9333/devtools/browser",
      }),
      env: {
        WSL_INTEROP: "/run/WSL/123_interop",
        WSL_DISTRO_NAME: "Ubuntu",
      },
    },
    {
      platform: "linux",
      release: "6.6.87.2-microsoft-standard-WSL2",
      cliScriptPath: "/home/user/project/src/cli.mjs",
      spawnProcess: (command, args) => {
        capturedArgs = args;
        queueMicrotask(() => {
          child.stdout.emit(
            "data",
            "relay listening on 172.20.128.1:9333 -> 127.0.0.1:9333\n",
          );
        });
        return child;
      },
      errorOutput: {
        write() {
          return true;
        },
      },
    },
  );

  assert.match(capturedArgs[4], /--listen-port 9333 --target-port 9333/);
  assert.equal(
    bootstrap.env.CDP_BASE_URL,
    "ws://172.20.128.1:9333/devtools/browser",
  );
  assert.equal(bootstrap.env.MCP_BROWSER_ALLOW_REMOTE_ENDPOINTS, "1");
  await bootstrap.close();
});

test("bootstrapWslRelay refuses a browser's WebSocket that is not in the clear on this machine", async () => {
  let spawned = 0;
  for (const address of [
    "wss://browser.example:8443/browser/0b1c?token=s3cret",
    "ws://browser.example:9222/devtools/browser",
    "wss://127.0.0.1:9222/devtools/browser",
  ]) {
    await assert.rejects(
      bootstrapWslRelay(
        {
          config: loadConfig({
            CDP_BASE_URL: address,
            MCP_BROWSER_ALLOW_REMOTE_ENDPOINTS: "1",
          }),
          env: {
            WSL_INTEROP: "/run/WSL/123_interop",
            WSL_DISTRO_NAME: "Ubuntu",
          },
        },
        {
          platform: "linux",
          release: "6.6.87.2-microsoft-standard-WSL2",
          cliScriptPath: "/home/user/project/src/cli.mjs",
          spawnProcess: () => {
            spawned += 1;
            return new FakeChild();
          },
        },
      ),
      (error) => {
        assert.match(
          error.message,
          /must be a ws:\/\/ address on a loopback host$/,
        );
        assert.doesNotMatch(error.message, /0b1c|s3cret|browser\.example/);
        return true;
      },
      address,
    );
  }
  assert.equal(spawned, 0);
});

test("bootstrapWslRelay rejects non-WSL environments", async () => {
  await assert.rejects(
    bootstrapWslRelay(
      {
        config: loadConfig({}),
        env: {},
      },
      {
        platform: "linux",
        release: "6.8.0-generic",
      },
    ),
    /only supported inside WSL/,
  );
});

test("bootstrapWslRelay rejects Firefox-only broker configurations", async () => {
  await assert.rejects(
    bootstrapWslRelay(
      {
        config: loadConfig({ MCP_BROWSER_FAMILY: "firefox" }),
        env: {
          WSL_INTEROP: "/run/WSL/123_interop",
          WSL_DISTRO_NAME: "Ubuntu",
        },
      },
      {
        platform: "linux",
        release: "6.6.87.2-microsoft-standard-WSL2",
      },
    ),
    /requires a CDP-backed browser family/,
  );
});

test("the relay command doubles every quote PowerShell ends a string at", () => {
  const command = _internal.powershellRelayCommand({
    cliScriptPath: "C:\\it's\\a \u2019b\u2018 \u201ac\u201b\\cli.mjs",
    listenPort: 9333,
    targetPort: 9222,
    nodeCommand: "no\u2019de",
  });
  assert.equal(
    command,
    "$ErrorActionPreference = 'Stop'; & 'no\u2019\u2019de' 'C:\\it''s\\a \u2019\u2019b\u2018\u2018 \u201a\u201ac\u201b\u201b\\cli.mjs' relay --wsl --listen-port 9333 --target-port 9222",
  );
});

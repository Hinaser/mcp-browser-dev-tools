import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { findBrowserExecutable } from "./browser-launcher.mjs";
import { LINK_FAILED_MESSAGE } from "./cdp-browser-link.mjs";
import { CdpSessionManager } from "./cdp-client.mjs";
import { loadConfig } from "./config.mjs";
import { testEndpoint } from "./browser-test-support.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function until(check, what) {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (await check()) {
      return;
    }
    await sleep(100);
  }
  throw new Error(`It did not happen: ${what}`);
}

// A page with something to click and to type in, and an iframe of another
// site, which Chrome runs in a process and a session of its own.
const page = (
  frameOrigin,
) => `<!doctype html><html><head><title>Start</title></head><body>
<button onclick="document.title = 'Clicked'">Go</button>
<input id="name">
<iframe src="${frameOrigin}/frame"></iframe>
</body></html>`;

// A real Chrome reached by the address of its own WebSocket alone: a
// throwaway headless one. The other browser tests run this way too with
// MCP_BROWSER_TEST_ENDPOINT=websocket; this one always does. Skipped
// without Chrome.
test("a browser is driven through the address of its WebSocket, over one connection", async (t) => {
  const executable = await findBrowserExecutable("chromium");
  if (!executable) {
    t.skip("needs Chrome");
    return;
  }
  const workDir = await mkdtemp(path.join(tmpdir(), "browser-link-test-"));
  const port = await freePort();
  const chrome = spawn(
    executable,
    [
      "--headless=new",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${path.join(workDir, "profile")}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-renderer-backgrounding",
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  const site = http.createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(
      request.url === "/frame"
        ? "<!doctype html><title>Frame</title><p>Inside</p>"
        : page(`http://localhost:${site.address().port}`),
    );
  });
  await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${site.address().port}`;
  // Registered before anything that can fail: nothing of the test is
  // left running.
  let manager = null;
  t.after(async () => {
    await manager?.closeAll();
    if (chrome.exitCode === null && chrome.signalCode === null) {
      const exited = new Promise((resolve) => chrome.once("exit", resolve));
      chrome.kill();
      await Promise.race([exited, sleep(5000)]);
    }
    await new Promise((resolve) => site.close(resolve));
    await rm(workDir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  });
  const address = await testEndpoint(port, {
    MCP_BROWSER_TEST_ENDPOINT: "websocket",
  });
  assert.match(address, /^ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\//);
  manager = new CdpSessionManager(
    loadConfig({ MCP_BROWSER_FAMILY: "chromium", CDP_BASE_URL: address }),
  );
  // Every connection the manager makes to the browser.
  let dialled = 0;
  manager.linkOptions = {
    createSocket: (at) => {
      dialled += 1;
      return new WebSocket(at);
    },
  };

  const status = await manager.getBrowserStatus();
  assert.equal(status.available, true, status.error);
  // Shown without the id that lets a program connect.
  assert.equal(status.endpoint, `ws://127.0.0.1:${port}`);
  assert.match(status.browser, /Chrome\//);

  const tab = await manager.createTab(`${origin}/`);
  assert.equal(tab.webSocketDebuggerUrl, null);
  assert.ok(
    (await manager.listTargets()).some(
      (listed) => listed.targetId === tab.targetId,
    ),
  );
  const attached = await manager.attachToTarget(tab.targetId);
  const session = manager.getSession(attached.sessionId);
  // The tab was opened on the page and is still loading it.
  await until(
    async () =>
      (
        await session.evaluate(
          "document.readyState === 'complete' && document.title",
        )
      ).result === "Start",
    "the page is loaded",
  );

  await session.click("button");
  assert.equal((await session.evaluate("document.title")).result, "Clicked");
  await session.type("#name", "Ada");
  assert.equal(
    (await session.evaluate("document.querySelector('#name').value")).result,
    "Ada",
  );
  // The iframe of another site has a session under the tab's, on the
  // same connection.
  await until(
    async () =>
      (await session.listFrames()).some(
        (frame) => frame.sessionId && frame.url.includes("localhost"),
      ),
    "the cross-site iframe is listed with a session of its own",
  );
  const shot = await session.takeScreenshot("png");
  assert.ok(shot.byteLength > 0);

  // A second session on the same tab, and a second tab, beside it.
  const again = await manager.attachToTarget(tab.targetId);
  const other = await manager.createTab("about:blank");
  const otherAttached = await manager.attachToTarget(other.targetId);
  const answers = await Promise.all([
    session.evaluate("1"),
    manager.getSession(again.sessionId).evaluate("2"),
    manager.getSession(otherAttached.sessionId).evaluate("3"),
  ]);
  assert.deepEqual(
    answers.map((answer) => answer.result),
    [1, 2, 3],
  );
  await session.navigate(`${origin}/frame`);
  assert.equal(
    (
      await manager
        .getSession(again.sessionId)
        .evaluate("document.querySelector('p').textContent")
    ).result,
    "Inside",
  );

  // A session that is detached leaves the others as they are.
  await manager.detachSession(again.sessionId);
  assert.equal((await session.evaluate("4")).result, 4);

  // A tab closed by somebody else ends its session here.
  await fetch(`http://127.0.0.1:${port}/json/close/${other.targetId}`);
  await until(
    () =>
      !manager
        .listSessions()
        .some((listed) => listed.sessionId === otherAttached.sessionId),
    "the session of a tab closed from outside is gone",
  );

  const closed = await manager.closeTarget(tab.targetId);
  assert.deepEqual(
    closed.detachedSessions.map((detached) => detached.sessionId),
    [attached.sessionId],
  );
  assert.deepEqual(manager.listSessions(), []);
  // The browser says so itself a moment later, and nothing of the tab
  // is kept on the connection.
  await until(
    () => manager.link.routes.size === 0 && manager.link.channels.size === 0,
    "the closed tab's sessions are forgotten",
  );
  assert.equal(dialled, 1, "everything went over one connection");

  // The browser goes away: said in fixed words, with no address.
  const exited = new Promise((resolve) => chrome.once("exit", resolve));
  chrome.kill();
  await exited;
  await until(
    () => !manager.link.isOpen,
    "the connection is known to be closed",
  );
  const gone = await manager.getBrowserStatus();
  assert.equal(gone.available, false);
  assert.equal(gone.error, LINK_FAILED_MESSAGE);
  assert.doesNotMatch(JSON.stringify(gone), /devtools\/browser/);
});

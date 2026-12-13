import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { launchBrowser } from "./browser-launch-service.mjs";
import { findBrowserExecutable } from "./browser-launcher.mjs";
import { CdpSessionManager } from "./cdp-client.mjs";
import { loadConfig } from "./config.mjs";
import { McpBrowserDevToolsServer } from "./mcp-server.mjs";
import { callTool } from "./mcp-test-support.mjs";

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

async function until(check, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value || Date.now() >= deadline) {
      return value;
    }
    await sleep(100);
  }
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// A site that counts the loads of each page, and sends /redirect on.
function startSite() {
  const loads = [];
  const server = http.createServer((request, response) => {
    if (request.url === "/favicon.ico") {
      response.writeHead(404).end();
      return;
    }
    loads.push(request.url);
    if (request.url.startsWith("/redirect")) {
      response.writeHead(302, { location: "/landed" }).end();
      return;
    }
    response.writeHead(200, { "content-type": "text/html" });
    response.end("<!doctype html><title>Once</title><h1>Once</h1>");
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        loads,
        base: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

// ensure_browser through the server's own launch, in a throwaway headless
// Chrome with a profile of its own on a free port, never a browser someone
// is using. Skipped without Chrome.
test("ensure_browser loads its page once, whatever the launch is given", async (t) => {
  const chromeExecutable = await findBrowserExecutable("chromium");
  if (!chromeExecutable) {
    t.skip("needs Chrome");
    return;
  }

  const site = await startSite();
  t.after(() => site.close());

  // followed: the launch is waited for where the server connects, so the
  // browser starts on a blank page and the page is opened over the
  // connection, and its tab is the answer. Otherwise the launch is given
  // the page and is the only one to open it: no tab in the answer, and a
  // note. A loaded machine has taken more than 10 s to start Chrome, so
  // a launch that is waited for is waited for long enough.
  const cases = [
    {
      name: "port",
      followed: true,
      options: (port) => ({ port, waitMs: 60_000 }),
    },
    {
      name: "address",
      followed: true,
      options: () => ({ address: "127.0.0.1", waitMs: 60_000 }),
    },
    { name: "waitMs", followed: true, options: () => ({ waitMs: 60_000 }) },
    { name: "skipDoctor", options: () => ({ skipDoctor: true }) },
    { name: "waitMs0", options: () => ({ waitMs: 0 }) },
    { name: "shortWait", options: () => ({ waitMs: 1_000 }) },
    {
      name: "ownPort",
      ownPort: true,
      options: (port) => ({ port, waitMs: 60_000 }),
    },
    {
      name: "redirected",
      path: "/redirect",
      landsOn: "/landed",
      options: () => ({ skipDoctor: true }),
    },
  ];

  for (const testCase of cases) {
    const {
      name,
      path: pagePath = "/page",
      landsOn,
      followed,
      ownPort,
    } = testCase;
    await t.test(name, async (t) => {
      const workDir = await mkdtemp(path.join(tmpdir(), "ensure-browser-"));
      // Where the browser listens, and where the server is set to look:
      // the same port, unless the launch is on one of its own.
      const port = await freePort();
      const serverPort = ownPort ? await freePort() : port;
      const config = loadConfig({
        MCP_BROWSER_FAMILY: "chromium",
        CDP_BASE_URL: `http://127.0.0.1:${serverPort}`,
        MCP_BROWSER_TOOLS: "all",
        MCP_BROWSER_USER_DATA_DIR: path.join(workDir, "profile"),
        MCP_BROWSER_ENABLE_UNSAFE_LAUNCH_ARGS: "1",
      });
      const manager = new CdpSessionManager(config);
      // The browser's process, known as soon as it is started: a call
      // that fails after the launch must not leave it running.
      let pid = null;
      const server = new McpBrowserDevToolsServer({
        config,
        browserAdapter: manager,
        statusProbeRetryMs: 50,
        launchBrowser: async (options) => {
          const launch = await launchBrowser(options, {
            spawnProcess: (...spawnArgs) => {
              const child = spawn(...spawnArgs);
              pid = child.pid ?? null;
              return child;
            },
          });
          return launch;
        },
      });
      t.after(async () => {
        await manager.closeAll();
        if (pid) {
          try {
            process.kill(pid);
          } catch {
            // It has gone already.
          }
          await until(() => !isRunning(pid), 10_000);
        }
        await rm(workDir, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
      });

      const url = `${site.base}${pagePath}?${name}`;
      const loadsOf = () =>
        site.loads.filter((loaded) => loaded === `${pagePath}?${name}`).length;
      const response = await callTool(server, "ensure_browser", {
        url,
        unsafeArgs: [
          "--headless=new",
          "--no-first-run",
          "--no-default-browser-check",
        ],
        ...testCase.options(port),
      });
      assert.equal(response.error, undefined, response.error?.message);
      const result = response.result.structuredContent;
      assert.equal(result.launched, true);
      assert.equal(result.launch.pid, pid);

      // The browser's own list of tabs, once the page has got where it
      // goes: a listing fails while the browser is still starting.
      const landed = `${site.base}${landsOn ?? `${pagePath}?${name}`}`;
      const tabsOnSite = async () => {
        const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then(
          (listing) => listing.json(),
          () => [],
        );
        return targets.filter(
          (target) =>
            target.type === "page" && target.url.startsWith(site.base),
        );
      };
      assert.ok(
        await until(
          async () => (await tabsOnSite()).some((tab) => tab.url === landed),
          60_000,
        ),
        "the page opened",
      );
      // A second tab would load the page within moments of the first.
      await sleep(1_500);
      assert.equal(loadsOf(), 1, "the page loaded once");
      const tabs = await tabsOnSite();
      assert.deepEqual(
        tabs.map((tab) => tab.url),
        [landed],
        "one tab is on the page",
      );

      if (followed) {
        assert.equal(result.tab.targetId, tabs[0].id);
        assert.equal(result.note, undefined);
      } else {
        assert.equal(result.tab, null);
        assert.match(
          result.note,
          ownPort ? /which is not the endpoint/ : /was not waited for/,
        );
      }
    });
  }
});

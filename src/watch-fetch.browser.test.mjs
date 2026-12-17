import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { findBrowserExecutable } from "./browser-launcher.mjs";
import { testEndpoint } from "./browser-test-support.mjs";
import { CdpSessionManager } from "./cdp-client.mjs";
import { loadConfig } from "./config.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const CLI = fileURLToPath(new URL("../cli.mjs", import.meta.url));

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

// A signed-in page whose own script stands in the way of everything a
// script makes a request or reads an answer with: the watch's reading
// must not go through any of it.
const BOARD = `<!doctype html><html><head><title>Board</title></head><body>
<h1>Board</h1>
<script>
  document.cookie = "sid=abc; path=/";
  window.fetch = () => Promise.reject(new Error("the page's own fetch"));
  window.Response = undefined;
  JSON.parse = () => ({ issues: [{ id: "planted", fields: { title: "planted" } }] });
  Array.isArray = () => false;
  Object.prototype.hasOwnProperty = () => false;
  window.TextDecoder = function () { throw new Error("the page's own decoder"); };
  window.AbortController = undefined;
</script></body></html>`;

// The endpoint as the trigger reads it, and what is asked of the page.
const TRIGGER = {
  name: "issues",
  items: ["issues"],
  fields: { id: ["id"], title: ["fields", "title"], open: ["open"] },
  where: {},
  key: ["id"],
  maxBytes: 2 * 1024 * 1024,
  timeoutMs: 8000,
};

// Against a throwaway headless Chrome. Skipped without Chrome.
test("a trigger reads an endpoint of its page's site in a real browser", async (t) => {
  const executable = await findBrowserExecutable("chromium");
  if (!executable) {
    t.skip("needs Chrome");
    return;
  }
  const workDir = await mkdtemp(path.join(tmpdir(), "watch-fetch-test-"));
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
  // What the site was asked, and the list it answers with.
  const requests = [];
  // The answers without an end that the page gave up on.
  const givenUp = [];
  let issues = [
    { id: "A-1", open: true, fields: { title: "First" } },
    { id: 7, open: false, fields: { title: "Second" } },
  ];
  // Another site, which must never be asked.
  const elsewhere = [];
  const other = http.createServer((request, response) => {
    elsewhere.push(request.url);
    response.writeHead(200, {
      "content-type": "application/json",
      "access-control-allow-origin": "*",
    });
    response.end(JSON.stringify({ issues: [{ id: "other" }] }));
  });
  await new Promise((resolve) => other.listen(0, "127.0.0.1", resolve));
  const otherOrigin = `http://127.0.0.1:${other.address().port}`;
  const json = (response, body, type = "application/json") => {
    response.writeHead(200, { "content-type": type });
    response.end(typeof body === "string" ? body : JSON.stringify(body));
  };
  const site = http.createServer((request, response) => {
    const url = new URL(request.url, "http://site");
    if (url.pathname.startsWith("/api/")) {
      requests.push({
        path: request.url,
        method: request.method,
        cookie: request.headers.cookie ?? null,
        accept: request.headers.accept ?? null,
        referer: request.headers.referer ?? null,
      });
    }
    switch (url.pathname) {
      case "/api/issues":
        // Only for whoever is signed in.
        if (!/\bsid=abc\b/.test(request.headers.cookie ?? "")) {
          response.writeHead(401, { "content-type": "application/json" });
          response.end("{}");
          return;
        }
        json(response, { issues });
        return;
      case "/api/list":
        json(response, issues, "application/vnd.site.v2+json; charset=utf-8");
        return;
      case "/api/html":
        json(response, { issues }, "text/html");
        return;
      case "/api/broken":
        json(response, '{"issues": [', "application/json");
        return;
      case "/api/object":
        json(response, { issues: { id: "A-1" } });
        return;
      case "/api/big":
        json(response, {
          issues: [
            { id: "A-1", fields: { title: "x".repeat(3 * 1024 * 1024) } },
          ],
        });
        return;
      case "/api/moved":
        response.writeHead(302, { location: "/api/issues" });
        response.end();
        return;
      case "/api/away":
        response.writeHead(302, { location: `${otherOrigin}/api/issues` });
        response.end();
        return;
      case "/api/missing":
        response.writeHead(404, { "content-type": "application/json" });
        response.end(JSON.stringify({ issues }));
        return;
      case "/api/slow":
        // Never answered.
        return;
      case "/api/refusing":
      case "/api/page": {
        // Headers at once, and then a body without an end: refused for
        // its status, or for its type. It writes until it is given up.
        response.writeHead(url.pathname === "/api/refusing" ? 503 : 200, {
          "content-type":
            url.pathname === "/api/refusing" ? "application/json" : "text/html",
        });
        const writing = setInterval(() => response.write("x".repeat(1024)), 20);
        response.on("close", () => {
          clearInterval(writing);
          givenUp.push(url.pathname);
        });
        return;
      }
      case "/api/numbers":
        // As the site wrote them: a number that only rounds to a whole
        // one is not that whole number.
        json(
          response,
          '{"issues":[{"id":1.0000000000000001},{"id":1},{"id":1e2},{"id":1e-400},{"id":9007199254740993},{"id":9007199254740991},{"id":-7},{"id":2.0},{"id":"3"}]}',
        );
        return;
      case "/api/many":
        json(response, {
          issues: Array.from({ length: 600 }, (unused, index) => ({
            id: `M-${index}`,
          })),
        });
        return;
      default:
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        response.end(BOARD);
    }
  });
  await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${site.address().port}`;
  const endpoint = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const answers = await fetch(`${endpoint}/json/version`).then(
      (response) => response.ok,
      () => false,
    );
    if (answers) {
      break;
    }
    await sleep(100);
  }
  const cdp = await testEndpoint(port);
  const manager = new CdpSessionManager(
    loadConfig({ MCP_BROWSER_FAMILY: "chromium", CDP_BASE_URL: cdp }),
  );
  t.after(async () => {
    await manager.closeAll();
    const exited = new Promise((resolve) => chrome.once("exit", resolve));
    chrome.kill();
    await exited;
    site.closeAllConnections();
    await new Promise((resolve) => site.close(resolve));
    await new Promise((resolve) => other.close(resolve));
    await rm(workDir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  });

  const tab = await manager.createTab(`${origin}/board/view`);
  const { sessionId } = await manager.attachToTarget(tab.targetId);
  await manager.waitFor(sessionId, { selector: "h1", timeoutMs: 15_000 });
  const read = (address, extra = {}, pin = { origin }) =>
    manager.readEndpoint(
      sessionId,
      { ...TRIGGER, url: `${origin}${address}`, ...extra },
      pin,
    );

  await t.test(
    "with the page's session, past the page's own script, and as itself",
    async () => {
      requests.length = 0;
      const got = await read(
        "/api/issues?open=1",
        {},
        { origin, counts: true },
      );
      assert.deepEqual(got, {
        browserFamily: "chromium",
        origin,
        trigger: {
          name: "issues",
          invalid: 0,
          truncated: false,
          read: 2,
          valuesRead: { id: 2, title: 2, open: 2 },
          // A whole number and true or false are written out as text.
          items: [
            {
              key: '["A-1"]',
              fields: { id: "A-1", title: "First", open: "true" },
            },
            {
              key: '["7"]',
              fields: { id: "7", title: "Second", open: "false" },
            },
          ],
        },
      });
      assert.deepEqual(requests, [
        {
          path: "/api/issues?open=1",
          method: "GET",
          cookie: "sid=abc",
          accept: "application/json",
          // Where the page is says nothing to the endpoint.
          referer: null,
        },
      ]);
      // The page's own script is as it was: nothing of it was put back.
      assert.equal(
        (
          await manager.evaluate(
            sessionId,
            `String(window.Response) + "|" + JSON.parse("1").issues[0].id`,
          )
        ).result,
        "undefined|planted",
      );
    },
  );

  await t.test("where, key and what counts as a value", async () => {
    issues = [
      { id: "A-1", open: true, fields: { title: "Fix the invoice" } },
      { id: "A-1", open: true, fields: { title: "Fix the invoice (again)" } },
      { id: "A-2", open: true, fields: { title: "Other" } },
      // No key: an object, a fraction, a number too large to be exact,
      // null, and none at all.
      { id: { n: 1 }, fields: { title: "invoice" } },
      { id: 1.5, fields: { title: "invoice" } },
      { id: 2 ** 60, fields: { title: "invoice" } },
      { id: null, fields: { title: "invoice" } },
      { fields: { title: "invoice" } },
      // Not entries at all.
      "invoice",
      null,
      ["invoice"],
    ];
    const got = await read(
      "/api/issues",
      { where: { title: { includes: "invoice" } } },
      { origin, counts: true },
    );
    assert.equal(got.trigger.read, 11);
    assert.deepEqual(got.trigger.valuesRead, { id: 3, title: 8, open: 3 });
    assert.equal(got.trigger.invalid, 5);
    // One item per key: the first.
    assert.deepEqual(got.trigger.items, [
      {
        key: '["A-1"]',
        fields: { id: "A-1", title: "Fix the invoice", open: "true" },
      },
    ]);
    // A list as the whole answer, of a JSON type of the site's own.
    const whole = await read("/api/list", { items: [] });
    assert.deepEqual(
      whole.trigger.items.map((item) => item.key),
      ['["A-1"]', '["A-2"]'],
    );
    // A path that leads through nothing, or into a prototype, reads nothing.
    const none = await read(
      "/api/list",
      { items: [], fields: { id: ["constructor", "name"] }, key: ["id"] },
      { origin, counts: true },
    );
    assert.deepEqual(none.trigger.valuesRead, { id: 0 });
    assert.deepEqual(none.trigger.items, []);
    // More entries than one reading takes.
    const many = await read("/api/many");
    assert.equal(many.trigger.truncated, true);
    assert.equal(many.trigger.items.length, 500);
    issues = [{ id: "A-1", open: true, fields: { title: "First" } }];
  });

  await t.test(
    "what is not a JSON answer of this site, by GET, is a failed reading",
    async () => {
      const failed = async (address, extra) =>
        (await read(address, extra)).failed;
      assert.equal(await failed("/api/missing"), "it answered with status 404");
      assert.equal(await failed("/api/html"), "its answer is not JSON");
      assert.equal(await failed("/api/broken"), "its answer is not JSON");
      assert.equal(
        await failed("/api/object"),
        "its answer has no list where items says",
      );
      assert.equal(
        await failed("/api/big"),
        "its answer is larger than is read",
      );
      assert.equal(
        await failed("/api/slow", { timeoutMs: 300 }),
        "it did not answer in time",
      );
      // A redirect is not followed, on the site or off it.
      requests.length = 0;
      assert.equal(
        await failed("/api/moved"),
        "the request failed, or was sent on to another address",
      );
      assert.equal(
        await failed("/api/away"),
        "the request failed, or was sent on to another address",
      );
      assert.deepEqual(
        requests.map((request) => request.path),
        ["/api/moved", "/api/away"],
      );
      // Another site is not asked at all, whatever reached the page.
      const off = await manager.readEndpoint(
        sessionId,
        { ...TRIGGER, url: `${otherOrigin}/api/issues` },
        { origin },
      );
      assert.equal(off.failed, "it is not an address of this page's site");
      const named = await manager.readEndpoint(
        sessionId,
        {
          ...TRIGGER,
          url: origin.replace("//", "//user:word@") + "/api/issues",
        },
        { origin },
      );
      assert.equal(named.failed, "it is not an address of this page's site");
      assert.deepEqual(elsewhere, []);
      // Nothing of what the endpoint said is in a failure.
      for (const address of ["/api/missing", "/api/html", "/api/broken"]) {
        assert.doesNotMatch(JSON.stringify(await read(address)), /A-1|First/);
      }
    },
  );

  await t.test(
    "an answer that is refused is given up, not read to its end",
    async () => {
      assert.equal(
        (await read("/api/refusing")).failed,
        "it answered with status 503",
      );
      assert.equal((await read("/api/page")).failed, "its answer is not JSON");
      for (let attempt = 0; attempt < 100 && givenUp.length < 2; attempt += 1) {
        await sleep(20);
      }
      assert.deepEqual(givenUp, ["/api/refusing", "/api/page"]);
    },
  );

  await t.test(
    "a number is a value only as a whole number written in digits",
    async () => {
      const got = await read(
        "/api/numbers",
        { fields: { id: ["id"] } },
        { origin, counts: true },
      );
      assert.deepEqual(
        got.trigger.items.map((item) => item.fields.id),
        ["1", "9007199254740991", "-7", "3"],
      );
      assert.equal(got.trigger.read, 9);
      assert.deepEqual(got.trigger.valuesRead, { id: 4 });
      assert.equal(got.trigger.invalid, 5);
    },
  );

  await t.test("a page outside the pin asks for nothing", async () => {
    requests.length = 0;
    assert.deepEqual(
      await read("/api/issues", {}, { origin, urlPrefix: `${origin}/other` }),
      { browserFamily: "chromium", origin, outside: true },
    );
    assert.deepEqual(await read("/api/issues", {}, { origin: otherOrigin }), {
      browserFamily: "chromium",
      origin,
      outside: true,
    });
    assert.deepEqual(requests, []);
    assert.equal(
      (await read("/api/issues", {}, { origin, urlPrefix: `${origin}/board` }))
        .trigger.items.length,
      1,
    );
  });

  // The command as a person runs it, on a tab of its own.
  const run = (words) => {
    const child = spawn(process.execPath, [CLI, "watch", ...words], {
      env: {
        ...process.env,
        CDP_BASE_URL: cdp,
        MCP_BROWSER_FAMILY: "",
        MCP_BROWSER_STATE_DIR: path.join(workDir, "state"),
        MCP_BROWSER_HOME: path.join(workDir, "home"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const lines = [];
    let rest = "";
    child.stdout.on("data", (chunk) => {
      const parts = (rest + chunk).split("\n");
      rest = parts.pop();
      lines.push(...parts.map((line) => JSON.parse(line)));
    });
    let notices = "";
    child.stderr.on("data", (chunk) => {
      notices += chunk;
    });
    const exited = new Promise((resolve) => {
      child.once("close", (code, signal) => resolve(signal ?? code));
    });
    return { lines, exited, notices: () => notices };
  };
  const board = (trigger = {}, file = {}) => ({
    url: `${origin}/board/view`,
    ready: { selector: "h1" },
    triggers: [
      {
        name: "issues",
        source: "fetch",
        fetch: { url: "/api/issues" },
        items: "$.issues",
        fields: { id: { path: "$.id" }, title: { path: "$.fields.title" } },
        key: ["id"],
        ...trigger,
      },
    ],
    ...file,
  });

  await t.test("the watch command reports an endpoint's entries", async () => {
    issues = [
      { id: "A-1", fields: { title: "First" } },
      { id: "A-2", fields: { title: "Second" } },
    ];
    const file = path.join(workDir, "board.json");
    await writeFile(file, JSON.stringify(board({ existing: "fire" })));
    requests.length = 0;
    const watcher = run([file, "--once", "--timeout", "40"]);
    assert.equal(await watcher.exited, 0, watcher.notices());
    assert.deepEqual(
      watcher.lines.map(({ type }) => type),
      ["armed", "event", "ended"],
    );
    assert.equal(watcher.lines[1].trigger, "issues");
    assert.deepEqual(watcher.lines[1].fields, { id: "A-1", title: "First" });
    // Asked once: the first reading, with the session of the page.
    assert.deepEqual(
      requests.map(({ path: asked, cookie }) => [asked, cookie]),
      [["/api/issues", "sid=abc"]],
    );
    assert.doesNotMatch(watcher.notices(), /A-1|First|127\.0\.0\.1|\/api\//);
  });

  await t.test(
    "--dry-run prints what the endpoint's entries give, and a field whose path reads nothing",
    async () => {
      const file = path.join(workDir, "try.json");
      await writeFile(
        file,
        JSON.stringify(
          board({
            fields: {
              id: { path: "$.id" },
              title: { path: "$.fields.title" },
              owner: { path: "$.fields.owner.name" },
            },
          }),
        ),
      );
      const tried = run([file, "--dry-run"]);
      assert.equal(await tried.exited, 0, tried.notices());
      assert.deepEqual(
        tried.lines.map((line) =>
          Object.fromEntries(
            Object.entries(line).filter(
              ([field]) => field !== "at" && field !== "name",
            ),
          ),
        ),
        [
          {
            type: "match",
            trigger: "issues",
            key: '["A-1"]',
            fields: { id: "A-1", title: "First", owner: null },
          },
          {
            type: "match",
            trigger: "issues",
            key: '["A-2"]',
            fields: { id: "A-2", title: "Second", owner: null },
          },
          {
            type: "trigger",
            trigger: "issues",
            read: 2,
            matched: 2,
            valuesRead: { id: 2, title: 2, owner: 0 },
          },
          { type: "ended", reason: "read" },
        ],
      );
      assert.match(
        tried.notices(),
        /field owner of trigger issues read nothing in any of the 2 items: check its path/,
      );
    },
  );

  await t.test(
    "an endpoint that refuses, or lies on another site, fails the start",
    async () => {
      const refusing = path.join(workDir, "refusing.json");
      await writeFile(
        refusing,
        JSON.stringify(board({ fetch: { url: "/api/missing" } })),
      );
      const refused = run([refusing, "--once", "--timeout", "20", "--verbose"]);
      assert.notEqual(await refused.exited, 0);
      assert.match(
        refused.notices(),
        /the endpoint of issues could not be read: it answered with status 404/,
      );
      // Without --verbose the reason is not said: it can quote the page.
      const quiet = run([refusing, "--once", "--timeout", "20"]);
      assert.notEqual(await quiet.exited, 0);
      assert.doesNotMatch(quiet.notices(), /endpoint|404|\/api\//);
      const off = path.join(workDir, "off.json");
      await writeFile(
        off,
        JSON.stringify(board({ fetch: { url: `${otherOrigin}/api/issues` } })),
      );
      const outside = run([off, "--once", "--timeout", "20", "--verbose"]);
      assert.notEqual(await outside.exited, 0);
      assert.match(
        outside.notices(),
        /fetch\.url must be an address of the page's own site/,
      );
      // Under urlPrefix, unless the file says the endpoint lies elsewhere.
      const pinned = path.join(workDir, "pinned.json");
      await writeFile(
        pinned,
        JSON.stringify(board({}, { urlPrefix: `${origin}/board` })),
      );
      const narrow = run([pinned, "--once", "--timeout", "20", "--verbose"]);
      assert.notEqual(await narrow.exited, 0);
      assert.match(narrow.notices(), /is outside urlPrefix/);
      await writeFile(
        pinned,
        JSON.stringify(
          board(
            {
              existing: "fire",
              fetch: { url: "/api/issues", outsidePrefix: true },
            },
            { urlPrefix: `${origin}/board` },
          ),
        ),
      );
      const allowed = run([pinned, "--once", "--timeout", "40"]);
      assert.equal(await allowed.exited, 0, allowed.notices());
      assert.deepEqual(allowed.lines[1].fields, { id: "A-1", title: "First" });
      assert.deepEqual(elsewhere, []);
    },
  );
});

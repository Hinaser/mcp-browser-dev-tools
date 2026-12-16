import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { findBrowserExecutable } from "./browser-launcher.mjs";
import { CdpSessionManager } from "./cdp-client.mjs";
import { loadConfig } from "./config.mjs";
import { McpBrowserDevToolsServer } from "./mcp-server.mjs";
import { testEndpoint } from "./browser-test-support.mjs";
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

// Stops Chrome and waits for it to exit, also when it already has.
async function stopChrome(chrome) {
  if (chrome.exitCode !== null || chrome.signalCode !== null) {
    return;
  }
  const exited = new Promise((resolve) => {
    chrome.once("exit", resolve);
  });
  chrome.kill();
  await exited;
}

// Chrome's helper processes can still write to the profile for a moment after
// the browser process exits, which fails a plain removal with ENOTEMPTY.
function removeWorkDir(workDir) {
  return rm(workDir, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 100,
  });
}

// A throwaway headless Chrome with its own profile on a free port, never
// a browser someone is using. Chrome gives the process of a tab that is
// not in front a lower priority; on a machine whose cores are all busy it
// then gets next to no time, and a watch's tab in the background cannot be
// attached or read within the server's limits. Its page is still hidden,
// with its timers slowed, as in any browser; only its priority is not
// lowered.
async function startChrome(executable, port, profile) {
  const chrome = spawn(
    executable,
    [
      "--headless=new",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-renderer-backgrounding",
      "--window-size=1280,800",
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  let exited = null;
  chrome.once("error", (error) => {
    exited = error.message;
  });
  chrome.once("exit", (code, signal) => {
    exited = `exit ${signal ?? code}`;
  });
  // A loaded CI runner has taken more than 10 s to start Chrome.
  for (let attempt = 0; attempt < 300 && !exited; attempt += 1) {
    const answers = await fetch(`http://127.0.0.1:${port}/json/version`).then(
      (response) => response.ok,
      () => false,
    );
    if (answers) {
      return chrome;
    }
    await sleep(100);
  }
  chrome.kill();
  throw new Error(`Chrome did not expose port ${port}: ${exited}`);
}

// Rows with the same buttons, a dialog appended after them with a button of
// the same name, and an iframe.
const TEAM_PAGE = `<!doctype html><html><head><title>Team</title><style>
  body { margin: 0; font: 16px/1.2 sans-serif; }
  td { padding: 4px 8px; }
  .name { width: 200px; font-size: 18px; }
  #b .name { font-size: 14px; }
  .hidden-row { display: none; }
</style></head><body>
<h1>Team</h1>
<table><tbody>
  <tr id="a"><td class="name">Ada</td><td><button>Edit</button> <button>Delete</button></td></tr>
  <tr id="b" data-role="owner"><td class="name">Grace</td><td><button>Edit</button> <button disabled>Delete</button></td></tr>
  <tr id="c"><td class="name">Linus</td><td><button>Edit</button> <button>Delete</button></td></tr>
  <tr id="d" class="hidden-row"><td class="name">Hidden</td><td><button>Delete</button></td></tr>
</tbody></table>
<p id="log"></p>
<div role="dialog" aria-label="Confirm"><p>Delete Linus?</p><button>Cancel</button> <button>Delete</button></div>
<input id="secret" type="password" value="hunter2" aria-label="Password">
<button title="a >> b" aria-label="Next >> step">Forward</button>
<section id="inner"><label for="outside">Nickname</label><label>Email <input id="inside"></label></section>
<input id="outside">
<iframe id="pay" style="position:absolute;left:300px;top:400px;width:300px;height:100px;border:0"
  srcdoc="<body style='margin:0'><button style='position:absolute;left:20px;top:10px;width:80px;height:30px'><span>Pay</span> now</button></body>"></iframe>
<script>
  document.addEventListener("click", (event) => {
    const button = event.target.closest("button");
    if (!button) return;
    const row = button.closest("tr");
    const where = row ? row.id : button.closest("[role=dialog]") ? "dialog" : "page";
    document.getElementById("log").textContent += where + ":" + button.textContent + " ";
  });
</script></body></html>`;

// Each control changes the page a moment after it is used: a timer and then
// a slow request, a CSS transition, or a mutation loop that never ends.
const SLOW_PAGE = `<!doctype html><html><head><title>Slow</title><style>
  #box { width: 300px; height: 20px; background: teal; transition: width 400ms; }
  #box.small { width: 120px; }
</style></head><body>
<button id="load">Load</button><p id="out"></p>
<button id="shrink">Shrink</button><div id="box"></div>
<button id="noise">Noise</button><p id="ticks"></p>
<button id="count">Count</button><p id="counted">0</p>
<a id="go" href="/app">Open the app</a>
<script>
  document.getElementById("load").onclick = () => {
    setTimeout(async () => {
      const response = await fetch("/slow");
      document.getElementById("out").textContent = await response.text();
    }, 300);
  };
  document.getElementById("shrink").onclick = () => {
    document.getElementById("box").classList.add("small");
  };
  const bump = () => {
    const counted = document.getElementById("counted");
    counted.textContent = String(Number(counted.textContent) + 1);
  };
  document.getElementById("count").onclick = () => setTimeout(bump, 300);
  document.getElementById("noise").onclick = () => {
    let ticks = 0;
    setInterval(() => {
      document.getElementById("ticks").textContent = String(++ticks);
    }, 40);
  };
</script></body></html>`;

// Renders its content from a request made after the load event.
// Two identical boxes, one at the top and one far down a tall page.
const BOXES_PAGE = `<!doctype html><html><head><title>Boxes</title><style>
  body { margin: 0; }
  .spacer { height: 3200px; background: rgb(235, 235, 235); }
  .box { position: absolute; left: 40px; width: 120px; height: 60px;
    background: rgb(200, 30, 60); }
  #top { top: 40px; }
  #bottom { top: 2400px; }
</style></head><body>
  <div class="spacer"></div>
  <div class="box" id="top"></div>
  <div class="box" id="bottom"></div>
</body></html>`;

const APP_PAGE = `<!doctype html><html><head><title>App</title></head><body>
<main id="app">Loading…</main>
<script>
  addEventListener("load", async () => {
    const response = await fetch("/slow");
    document.getElementById("app").textContent = "App " + (await response.text());
  });
</script></body></html>`;

// Keeps adding rows for 400 ms after it loads, then its button.
const LATE_PAGE = `<!doctype html><html><head><title>Late</title></head><body>
<h1>Board</h1><ul id="rows"></ul>
<script>
  let rows = 0;
  const timer = setInterval(() => {
    document.getElementById("rows").append(document.createElement("li"));
    if (++rows === 8) {
      clearInterval(timer);
      const button = document.createElement("button");
      button.textContent = "Archive";
      document.body.append(button);
    }
  }, 50);
</script></body></html>`;

// A form whose Save button gets covered by a cookie dialog: at load with
// ?banner, at the first keystroke with ?late. ?toast shows a dialog that
// covers nothing, and Pay brings an error dialog 200 ms later.
const GUARDED_PAGE = `<!doctype html><html><head><title>Guarded</title><style>
  body { margin: 0; font: 16px/1.2 sans-serif; }
  .overlay { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.4); }
  .overlay > div { margin: 80px auto; width: 300px; background: #fff; padding: 16px; }
  .toast { position: fixed; right: 8px; bottom: 8px; background: #eee; padding: 8px; }
</style></head><body>
<input aria-label="Name" id="name"><button id="save">Save</button>
<button id="pay">Pay</button><p id="status"></p>
<script>
  function dialog(label, text, button, className) {
    const element = document.createElement("div");
    element.setAttribute("role", "dialog");
    element.setAttribute("aria-label", label);
    element.className = className;
    element.innerHTML = "<div><p></p></div>";
    element.querySelector("p").textContent = text;
    if (button) {
      const close = document.createElement("button");
      close.textContent = button;
      close.onclick = () => element.remove();
      element.firstChild.append(close);
    }
    document.body.append(element);
  }
  const params = new URLSearchParams(location.search);
  const cookies = () => dialog("Cookies", "We use cookies", "Reject all", "overlay");
  if (params.has("banner")) cookies();
  if (params.has("toast")) dialog("News", "A new version is out", null, "toast");
  if (params.has("late")) {
    document.getElementById("name").addEventListener("input", cookies, { once: true });
  }
  document.getElementById("save").onclick = () => {
    document.getElementById("status").textContent = "Saved";
  };
  document.getElementById("pay").onclick = () => {
    setTimeout(() => dialog("Error", "Payment failed: card declined", null, "toast"), 200);
  };
</script></body></html>`;

// A deploy button. The status still says Deployed from last time; a click
// makes it Deploying, and 900 ms later Deployed again with a log line
// (?slow: 3 s). ?session shows a session dialog 300 ms in, ?fail an error
// dialog in place of the success, and ?leave moves the tab elsewhere.
// A mail list: each row is a link around a subject, a sender and a time,
// and the nav's full-width items hold short links.
const INBOX_PAGE = `<!doctype html><html><head><title>Inbox</title><style>
  body { margin: 0; font: 16px/1.3 sans-serif; }
  main { display: grid; grid-template-columns: 220px 1fr; min-height: 500px; }
  .nav { list-style: none; margin: 0; padding: 8px; }
  .nav li { padding: 6px 8px; }
  .list { list-style: none; margin: 0; padding: 0; }
  .row { display: flex; gap: 12px; padding: 10px; color: inherit; text-decoration: none; }
</style></head><body>
<main>
  <ul class="nav"><li><a href="#settings">Settings</a></li><li><a href="#archive">Archive</a></li></ul>
  <section>
    <ul class="list">
      <li><a class="row" href="#m1"><b>Release review: Thursday or Friday?</b><span>Grace Hopper</span><time>09:12</time></a></li>
      <li><a class="row" href="#m2"><b>Nightly build #482 passed</b><span>Build bot</span><time>06:03</time></a></li>
    </ul>
    <p id="log"></p>
    <label for="q"><span>Search mail</span></label> <input id="q">
    <select id="labels" size="2" aria-label="Labels"><option>Labels</option><option>Work</option></select>
    <select id="sort" size="2" aria-label="Newest"><option>Newest</option></select>
  </section>
</main>
<script>
  document.addEventListener("click", (event) => {
    if (event.target.closest("label, input, select")) return;
    const link = event.target.closest("a");
    document.getElementById("log").textContent +=
      (link ? link.getAttribute("href") : "missed:" + event.target.tagName) + " ";
    event.preventDefault();
  });
</script></body></html>`;

const DEPLOY_PAGE = `<!doctype html><html><head><title>Deploy</title><style>
  .overlay { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.4); }
  .overlay > div { margin: 80px auto; width: 300px; background: #fff; padding: 16px; }
</style></head><body>
<button id="deploy">Deploy</button><p id="status">Deployed</p><pre id="log"></pre>
<script>
  const params = new URLSearchParams(location.search);
  const status = document.getElementById("status");
  function dialog(label, text, button) {
    const element = document.createElement("div");
    element.setAttribute("role", "dialog");
    element.setAttribute("aria-label", label);
    element.className = "overlay";
    element.innerHTML = "<div><p></p></div>";
    element.querySelector("p").textContent = text;
    if (button) {
      const close = document.createElement("button");
      close.textContent = button;
      close.onclick = () => element.remove();
      element.firstChild.append(close);
    }
    document.body.append(element);
  }
  document.getElementById("deploy").onclick = () => {
    status.textContent = "Deploying";
    if (params.has("session")) {
      setTimeout(() => dialog("Session", "Your session is about to expire", "Stay signed in"), 300);
    }
    if (params.has("leave")) {
      setTimeout(() => { location.href = "about:blank"; }, 300);
    }
    if (params.has("fail")) {
      setTimeout(() => dialog("Error", "Deploy failed: quota exceeded", null), 600);
    } else {
      setTimeout(() => {
        status.textContent = "Deployed";
        document.getElementById("log").textContent = "build 42 ok";
      }, params.has("slow") ? 3000 : 900);
    }
  };
</script></body></html>`;

function startPages() {
  const pages = {
    "/team": TEAM_PAGE,
    "/late": LATE_PAGE,
    "/slow-page": SLOW_PAGE,
    "/app": APP_PAGE,
    "/boxes": BOXES_PAGE,
    "/guarded": GUARDED_PAGE,
    "/deploy": DEPLOY_PAGE,
    "/inbox": INBOX_PAGE,
  };
  const server = http.createServer(async (request, response) => {
    const { pathname } = new URL(request.url, "http://127.0.0.1");
    if (pathname === "/slow") {
      await sleep(400);
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("loaded");
      return;
    }
    response.writeHead(pages[pathname] ? 200 : 404, {
      "content-type": "text/html; charset=utf-8",
    });
    response.end(pages[pathname] ?? "");
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        origin: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

// Scoped locators, query_elements, and the wait before a batch reads the
// page, against real pages. Skipped without Chrome.
test("locators, element queries, and settling in a real browser", async (t) => {
  const chromeExecutable = await findBrowserExecutable("chromium");
  if (!chromeExecutable) {
    t.skip("needs Chrome");
    return;
  }

  const workDir = await mkdtemp(path.join(tmpdir(), "page-features-test-"));
  const port = await freePort();
  const chrome = await startChrome(
    chromeExecutable,
    port,
    path.join(workDir, "profile"),
  );
  const pages = await startPages();
  const config = loadConfig({
    MCP_BROWSER_FAMILY: "chromium",
    CDP_BASE_URL: await testEndpoint(port),
    MCP_BROWSER_TOOLS: "all",
    MCP_BROWSER_ENABLE_WATCH_REACTIONS: "1",
  });
  const manager = new CdpSessionManager(config);
  const server = new McpBrowserDevToolsServer({
    config,
    browserAdapter: manager,
  });
  t.after(async () => {
    await manager.closeAll();
    await stopChrome(chrome);
    await pages.close();
    await removeWorkDir(workDir);
  });
  const call = async (name, args) => {
    const response = await callTool(server, name, args);
    assert.equal(
      response.error,
      undefined,
      `${name}: ${response.error?.message}`,
    );
    return response.result.structuredContent;
  };
  const open = async (pathname) => {
    const tab = await call("new_tab", { url: `${pages.origin}${pathname}` });
    const { sessionId } = await call("attach_tab", { targetId: tab.targetId });
    return sessionId;
  };
  const evaluate = async (sessionId, expression) =>
    (await call("evaluate_js", { sessionId, expression })).result;
  // A watch test that fails before its unwatch would leave its watch
  // reading, and listed for the tests after it.
  const unwatchAfter = (subtest, name) =>
    subtest.after(() =>
      Promise.resolve(callTool(server, "unwatch", { name })).catch(() => {}),
    );
  const listedWatch = async (name) =>
    (await call("list_watches", {})).watches.find(
      (watch) => watch.name === name,
    );

  await t.test(
    "attach_tab finds a tab by url and returns its snapshot",
    async () => {
      await call("new_tab", { url: `${pages.origin}/team?by=url` });
      const session = await call("attach_tab", { url: "/team?by=url" });
      assert.ok(
        session.nodes.some((line) => /^e\d+ button "Delete"/.test(line)),
        session.nodes.join("\n"),
      );
      // Without a sessionId, a tool works on the tab attached last.
      const { title } = await call("get_page_state", {});
      assert.equal(title, "Team");
      await call("detach_tab", { sessionId: session.sessionId });
    },
  );

  await t.test("attach_tab lists a page once it stops rendering", async () => {
    await call("new_tab", { url: `${pages.origin}/late` });
    const session = await call("attach_tab", { url: "/late" });
    assert.ok(
      session.nodes.some((line) => /^e\d+ button "Archive"/.test(line)),
      session.nodes.join("\n"),
    );
    await call("detach_tab", { sessionId: session.sessionId });
  });

  await t.test("a >> b looks for b inside a", async () => {
    const sessionId = await open("/team");
    const log = () =>
      evaluate(sessionId, "document.getElementById('log').textContent");

    const inRow = await call("click", {
      sessionId,
      selector: "tr >> has-text=Linus >> text=Delete",
    });
    assert.equal(inRow.element, 'button "Delete"');
    assert.equal(await log(), "c:Delete ");

    await call("click", {
      sessionId,
      selector: "[role=dialog] >> text=Delete",
    });
    assert.equal(await log(), "c:Delete dialog:Delete ");

    await call("click", {
      sessionId,
      selector: '#a >> role=button[name="Edit"]',
    });
    assert.equal(await log(), "c:Delete dialog:Delete a:Edit ");

    // The plain locator still takes the first match on the page.
    await call("click", { sessionId, selector: "text=Delete" });
    assert.equal(await log(), "c:Delete dialog:Delete a:Edit a:Delete ");

    // A >> inside a quoted attribute value or name is not a separator.
    await call("click", { sessionId, selector: '[title="a >> b"]' });
    await call("click", {
      sessionId,
      selector: 'role=button[name="Next >> step"]',
    });
    await call("click", {
      sessionId,
      selector: 'body >> [title="a >> b"]',
    });
    assert.equal(
      await log(),
      "c:Delete dialog:Delete a:Edit a:Delete page:Forward page:Forward page:Forward ",
    );

    // A label names its control only when the control is inside the scope.
    const scoped = async (selector) =>
      (await call("query_elements", { sessionId, selector })).elements.map(
        (found) => found.element,
      );
    assert.deepEqual(await scoped("#inner >> name=Email"), [
      'textbox "Email" value=""',
    ]);
    assert.deepEqual(await scoped("#inner >> name=Nickname"), [
      'label "Nickname"',
    ]);
    assert.deepEqual(await scoped("name=Nickname"), [
      'textbox "Nickname" value=""',
    ]);

    const none = await call("click", {
      sessionId,
      selector: "tr >> has-text=Nobody >> text=Delete",
      timeoutMs: 0,
    });
    assert.equal(none.found, false);

    for (const [selector, pattern] of [
      ["has-text=Ada", /filters the elements of the locator before it/],
      ["tr >> ref=e1", /ref= can only start a locator/],
      ["tr >> e1", /ref= can only start a locator/],
      ["tr >> td[", /Part "td\["/],
    ]) {
      const failed = await call("click", { sessionId, selector, timeoutMs: 0 });
      assert.equal(failed.found, false, selector);
      assert.match(failed.error, pattern, selector);
    }
  });

  await t.test(
    "text= and name= find the element the text is in, not the ones around it",
    async () => {
      const sessionId = await open("/inbox");
      const clicked = async (selector) => {
        const result = await call("click", { sessionId, selector });
        const log = await evaluate(
          sessionId,
          "(() => { const log = document.getElementById('log'); const text = log.textContent; log.textContent = ''; return text; })()",
        );
        return [result.element, log];
      };
      const row =
        'link "Release review: Thursday or Friday? Grace Hopper 09:12"';

      // Part of a row's text: <main>, the list and the row's item contain it
      // too, and the center of <main> is empty.
      assert.deepEqual(await clicked("text=Release review"), [row, "#m1 "]);
      assert.deepEqual(await clicked("name=Release review"), [row, "#m1 "]);
      assert.deepEqual(await clicked("text=Grace"), [row, "#m1 "]);
      // All of a link's text, which its full-width item has too: the item's
      // center is past the end of the link.
      assert.deepEqual(await clicked("text=Settings"), [
        'link "Settings"',
        "#settings ",
      ]);
      // Text with no control around it.
      assert.deepEqual(await clicked("text=Nightly build #482 passed"), [
        'b "Nightly build #482 passed"',
        "#m2 ",
      ]);

      const listed = async (selector) =>
        (await call("query_elements", { sessionId, selector })).elements.map(
          (found) => found.element,
        );
      assert.deepEqual(await listed("text=Settings"), ['link "Settings"']);
      assert.deepEqual(await listed("text=e"), [
        'link "Settings"',
        'link "Archive"',
        row,
        'link "Nightly build #482 passed Build bot 06:03"',
        'label "Search mail"',
        'option "Labels"',
        'option "Newest"',
      ]);
      assert.deepEqual(await listed("section >> text=Grace"), [row]);

      // A label around a span still names its control.
      assert.deepEqual(await listed("name=Search mail"), [
        'textbox "Search mail" value=""',
      ]);
      await call("type", {
        sessionId,
        selector: "name=Search mail",
        text: "Ada",
      });
      // A select named by aria-label is kept, though an option has the name.
      await call("select", {
        sessionId,
        selector: "name=Labels",
        label: "Work",
      });
      // Also when its name and its text are the same.
      await call("select", {
        sessionId,
        selector: "name=Newest",
        label: "Newest",
      });
      assert.deepEqual(
        await evaluate(
          sessionId,
          "['q', 'labels', 'sort'].map((id) => document.getElementById(id).value)",
        ),
        ["Ada", "Work", "Newest"],
      );
    },
  );

  await t.test(
    "query_elements lists every match with what was asked",
    async () => {
      const sessionId = await open("/team");

      const rows = await call("query_elements", { sessionId, selector: "tr" });
      assert.equal(rows.count, 4);
      assert.deepEqual(
        rows.elements.map((row) => row.element),
        [
          'tr#a "Ada Edit Delete"',
          'tr#b "Grace Edit Delete"',
          'tr#c "Linus Edit Delete"',
          'tr#d "HiddenDelete" hidden',
        ],
      );
      assert.match(rows.elements[0].ref, /^e\d+$/);
      assert.equal("box" in rows.elements[0], false);

      // A ref it returned works as a locator, and can start a chain.
      const viaRef = await call("click", {
        sessionId,
        selector: `ref=${rows.elements[2].ref} >> text=Edit`,
      });
      assert.equal(viaRef.clicked, true);
      assert.equal(
        await evaluate(sessionId, "document.getElementById('log').textContent"),
        "c:Edit ",
      );

      // So does the bare ref, as the snapshot prints it: a wait on it is
      // answered at once, and one on a ref the page never gave fails at
      // once instead of waiting for an element named e9999.
      const bare = rows.elements[2].ref;
      const viaBare = await call("click", {
        sessionId,
        selector: `${bare} >> text=Edit`,
      });
      assert.equal(viaBare.clicked, true);
      const waited = await call("wait_for", {
        sessionId,
        selector: bare,
        textIncludes: "Linus",
        timeoutMs: 5000,
      });
      assert.equal(waited.matched, true);
      assert.equal(waited.element, 'tr#c "Linus Edit Delete"');
      const started = Date.now();
      const unknown = await callTool(server, "wait_for", {
        sessionId,
        selector: "e9999",
        timeoutMs: 30000,
      });
      assert.match(unknown.error?.message ?? "", /Unknown ref e9999/);
      assert.ok(Date.now() - started < 5000);

      const names = await call("query_elements", {
        sessionId,
        selector: "tr >> .name",
        box: true,
        styles: ["font-size", "fontSize", "display"],
        limit: 2,
      });
      assert.equal(names.count, 4);
      assert.equal(names.more, 2);
      assert.equal(names.elements.length, 2);
      assert.equal(names.elements[0].element, 'td.name "Ada"');
      assert.equal(names.elements[0].box.width, 216);
      assert.deepEqual(names.elements[0].styles, {
        "font-size": "18px",
        fontSize: "18px",
        display: "table-cell",
      });
      assert.equal(names.elements[1].styles["font-size"], "14px");

      const buttons = await call("query_elements", {
        sessionId,
        selector: "tr >> has-text=Grace >> button",
        attributes: ["disabled", "data-missing"],
      });
      assert.deepEqual(
        buttons.elements.map(({ element, attributes }) => [
          element,
          attributes,
        ]),
        [
          ['button "Edit"', { disabled: null, "data-missing": null }],
          ['button "Delete" disabled', { disabled: "", "data-missing": null }],
        ],
      );

      const password = await call("query_elements", {
        sessionId,
        selector: "#secret",
        attributes: ["value", "type"],
      });
      assert.equal(password.elements[0].element, 'textbox "Password" filled');
      assert.deepEqual(password.elements[0].attributes, {
        value: null,
        type: "password",
      });
      assert.doesNotMatch(JSON.stringify(password), /hunter2/);

      const none = await call("query_elements", {
        sessionId,
        selector: ".absent",
      });
      assert.equal(none.count, 0);
      assert.deepEqual(none.elements, []);
      assert.equal("found" in none, false);

      const invalid = await call("query_elements", {
        sessionId,
        selector: "td[",
      });
      assert.equal(invalid.found, false);
      assert.ok(invalid.error);
    },
  );

  await t.test(
    "query_elements reaches into a frame through a frame ref",
    async () => {
      const sessionId = await open("/team");
      const snapshot = await call("get_snapshot", { sessionId });
      const line = snapshot.nodes.find((node) =>
        /^f\d+e\d+ button "Pay now"/.test(node),
      );
      assert.ok(line, snapshot.nodes.join("\n"));
      const frameRef = line.split(" ")[0];

      const inFrame = await call("query_elements", {
        sessionId,
        selector: `ref=${frameRef} >> span`,
        box: true,
      });
      assert.equal(inFrame.selector, `ref=${frameRef} >> span`);
      assert.equal(inFrame.count, 1);
      assert.equal(inFrame.elements[0].element, 'span "Pay"');
      assert.match(inFrame.elements[0].ref, /^f\d+e\d+$/);
      // The frame is at (300, 400) and the button at (20, 10) inside it.
      const { x, y } = inFrame.elements[0].box;
      assert.ok(x >= 320 && x < 340, `x ${x}`);
      assert.ok(y >= 410 && y < 440, `y ${y}`);

      const clicked = await call("click", {
        sessionId,
        selector: `ref=${inFrame.elements[0].ref}`,
      });
      assert.equal(clicked.clicked, true);

      // The bare frame ref, as the snapshot prints it, reaches the frame too.
      const bare = await call("query_elements", {
        sessionId,
        selector: `${frameRef} >> span`,
      });
      assert.equal(bare.selector, `${frameRef} >> span`);
      assert.equal(bare.count, 1);
      assert.equal(bare.elements[0].element, 'span "Pay"');
      const bareClick = await call("click", { sessionId, selector: frameRef });
      assert.equal(bareClick.clicked, true);
    },
  );

  const steps = async (sessionId, list) =>
    (await call("run_steps", { sessionId, steps: list })).steps;
  const READ_OUT = {
    tool: "evaluate_js",
    arguments: { expression: "document.getElementById('out').textContent" },
  };

  await t.test(
    "a batch waits for the page before a step that reads it",
    async () => {
      const sessionId = await open("/slow-page");

      // Without a settling step before it, a read does not wait.
      const [plain] = await steps(sessionId, [READ_OUT]);
      assert.equal("settledMs" in plain, false);

      // The click starts a 300 ms timer and then a 400 ms request.
      const [, read, again] = await steps(sessionId, [
        { tool: "click", arguments: { selector: "#load" } },
        READ_OUT,
        READ_OUT,
      ]);
      assert.equal(read.result.result, "loaded");
      assert.ok(read.settledMs >= 600, `settled in ${read.settledMs} ms`);
      assert.equal("settled" in read, false);
      // One wait per settling step.
      assert.equal("settledMs" in again, false);
    },
  );

  await t.test(
    "each action's timer is waited for, even with the same handler",
    async () => {
      const sessionId = await open("/slow-page");
      const count = { tool: "click", arguments: { selector: "#count" } };
      const read = {
        tool: "evaluate_js",
        arguments: {
          expression: "document.getElementById('counted').textContent",
        },
      };
      const results = await steps(sessionId, [count, read, count, read]);
      assert.equal(results[1].result.result, "1");
      assert.equal(results[3].result.result, "2");
      assert.ok(
        results[3].settledMs >= 250,
        `settled in ${results[3].settledMs} ms`,
      );
    },
  );

  await t.test(
    "the wait covers a transition that is about to end",
    async () => {
      const sessionId = await open("/slow-page");
      const [, measured] = await steps(sessionId, [
        { tool: "click", arguments: { selector: "#shrink" } },
        { tool: "query_elements", arguments: { selector: "#box", box: true } },
      ]);
      // The width at the transition's end is what shows the wait covered
      // it: read any earlier, the box is still between 300 and 120. How
      // long the wait itself took says less: of the transition's 400 ms,
      // a slow runner spends a part in the click step before this one
      // starts to wait (164 ms were left of it in one CI run).
      assert.equal(measured.result.elements[0].box.width, 120);
      assert.ok(measured.settledMs > 0, `settled in ${measured.settledMs} ms`);
    },
  );

  await t.test(
    "the wait covers what a page loads after a navigation step",
    async () => {
      const sessionId = await open("/slow-page");
      const [, text] = await steps(sessionId, [
        { tool: "navigate", arguments: { url: `${pages.origin}/app` } },
        { tool: "read_text", arguments: { selector: "#app" } },
      ]);
      assert.match(JSON.stringify(text.result), /App loaded/);
      assert.ok(text.settledMs >= 300, `settled in ${text.settledMs} ms`);

      // A click that navigates: the page it opens is waited for, and the
      // page it left holds no watch when it comes back from the
      // back/forward cache. run_tabs is used since it takes no baseline
      // for a report, which would stay with the page as before.
      await call("navigate", { sessionId, url: `${pages.origin}/slow-page` });
      const viaClick = await call("run_tabs", {
        tabs: [
          {
            sessionId,
            steps: [
              { tool: "click", arguments: { selector: "#go" } },
              { tool: "read_text", arguments: { selector: "#app" } },
            ],
          },
        ],
      });
      assert.match(
        JSON.stringify(viaClick.tabs[0].steps[1].result),
        /App loaded/,
      );
      await call("evaluate_js", { sessionId, expression: "history.back()" });
      await call("wait_for", { sessionId, selector: "#load" });
      assert.equal(
        await evaluate(
          sessionId,
          "(window.__mcpBrowserDevToolsChanges?.size ?? 0) + ':' + (window.__mcpBrowserDevToolsTimers?.users ?? 0)",
        ),
        "0:0",
      );

      // An if step's condition waits the same way.
      await call("navigate", { sessionId, url: `${pages.origin}/slow-page` });
      const [, branch] = await steps(sessionId, [
        { tool: "click", arguments: { selector: "#load" } },
        {
          tool: "if",
          arguments: {
            condition: { selector: "#out", textIncludes: "loaded" },
            then: [READ_OUT],
          },
        },
      ]);
      assert.equal(branch.result.branch, "then");
    },
  );

  await t.test(
    "a page that never goes quiet is read after the settle limit",
    async () => {
      const sessionId = await open("/slow-page");
      const [, first, second] = await steps(sessionId, [
        { tool: "click", arguments: { selector: "#noise" } },
        READ_OUT,
        READ_OUT,
      ]);
      assert.equal(first.settled, false);
      assert.ok(
        first.settledMs >= 1900 && first.settledMs < 3000,
        `settled in ${first.settledMs} ms`,
      );
      assert.equal("settledMs" in second, false);
    },
  );

  await t.test(
    "an element screenshot on a scrolled page shows the element",
    async () => {
      const sessionId = await open("/boxes");
      const top = await call("take_screenshot", {
        sessionId,
        selector: "#top",
      });
      // Reaching #bottom scrolls the page about 2,000 pixels down.
      const bottom = await call("take_screenshot", {
        sessionId,
        selector: "#bottom",
      });
      assert.ok(top.data, "the screenshot has its data");
      assert.equal(bottom.data, top.data);
    },
  );

  const rejectCookies = {
    name: "cookies",
    items: "role=dialog",
    steps: [
      {
        tool: "if",
        arguments: {
          condition: { textIncludes: "cookies" },
          then: [{ tool: "click", arguments: { selector: "text=Reject all" } }],
        },
      },
    ],
  };
  const save = [
    { tool: "type", arguments: { selector: "name=Name", text: "Ada" } },
    { tool: "click", arguments: { selector: "#save" } },
    { tool: "read_text", arguments: { selector: "#status" } },
  ];

  await t.test(
    "a handler clears a dialog that covers the next action",
    async () => {
      const guarded = await call("run_steps", {
        sessionId: await open("/guarded?late"),
        steps: save,
        handlers: [rejectCookies],
      });
      assert.equal(guarded.ok, true, JSON.stringify(guarded.steps));
      assert.deepEqual(guarded.handled, { cookies: 1 });
      assert.match(JSON.stringify(guarded.steps[2].result), /Saved/);
      assert.equal(guarded.stoppedByHandler, undefined);

      // The same batch without the handler fails on the covered button.
      const bare = await call("run_steps", {
        sessionId: await open("/guarded?late"),
        steps: save,
      });
      assert.equal(bare.ok, false);
      assert.equal(bare.steps[1].ok, false);
    },
  );

  await t.test(
    "a handler acts on a dialog that is there when the batch starts",
    async () => {
      const result = await call("run_steps", {
        sessionId: await open("/guarded?banner"),
        steps: [{ tool: "click", arguments: { selector: "#save" } }],
        handlers: [rejectCookies],
      });
      assert.equal(result.ok, true, JSON.stringify(result.steps));
      assert.deepEqual(result.handled, { cookies: 1 });
      // The click was not held up: the dialog went before it was tried.
      assert.equal(result.steps[0].result.waitedMs, undefined);
    },
  );

  await t.test(
    "a handler leaves alone a dialog it does not expect",
    async () => {
      const sessionId = await open("/guarded?toast");
      const result = await call("run_steps", {
        sessionId,
        steps: save,
        handlers: [rejectCookies],
      });
      assert.equal(result.ok, true, JSON.stringify(result.steps));
      assert.equal(result.handled, undefined);
      assert.equal(result.ignored, 1);
      assert.equal(
        await evaluate(
          sessionId,
          'document.querySelectorAll("[role=dialog]").length',
        ),
        1,
      );
    },
  );

  await t.test(
    "a handler's return stops the batch with what it read",
    async () => {
      const startedAt = Date.now();
      const result = await call("run_steps", {
        sessionId: await open("/guarded"),
        steps: [
          { tool: "click", arguments: { selector: "#pay" } },
          {
            tool: "wait_for",
            arguments: { selector: "#done", timeoutMs: 8000 },
          },
          { tool: "click", arguments: { selector: "#save" } },
        ],
        handlers: [
          {
            name: "errors",
            items: "role=dialog",
            where: { text: { includes: "Payment failed" } },
            steps: [
              {
                tool: "return",
                arguments: {
                  read: {
                    message: { selector: "p" },
                    label: { attr: "aria-label" },
                  },
                  value: { kind: "payment" },
                },
              },
            ],
          },
        ],
      });
      assert.ok(
        Date.now() - startedAt < 4000,
        "the wait ended with the return",
      );
      assert.equal(result.ok, false);
      assert.equal(result.ranSteps, 2);
      assert.deepEqual(result.stoppedByHandler, {
        name: "errors",
        fields: { text: "Payment failed: card declined" },
        returned: {
          message: "Payment failed: card declined",
          label: "Error",
          kind: "payment",
        },
      });
      // A stop a handler was written to make is not described as a failure.
      assert.equal(result.page, undefined);
    },
  );

  await t.test("a handler sees what the last step brought up", async () => {
    const result = await call("run_steps", {
      sessionId: await open("/guarded"),
      steps: [{ tool: "click", arguments: { selector: "#pay" } }],
      handlers: [
        {
          name: "errors",
          items: "role=dialog",
          key: "presence",
          steps: [
            {
              tool: "if",
              arguments: {
                condition: { selector: "p", textIncludes: "declined" },
                then: [{ tool: "return", arguments: {} }],
              },
            },
          ],
        },
      ],
    });
    assert.equal(result.steps[0].ok, true);
    assert.equal(result.ok, false);
    assert.deepEqual(result.stoppedByHandler, {
      name: "errors",
      fields: { text: "Payment failed: card declined" },
      returned: {},
    });
  });

  await t.test(
    "a handler without steps stops the batch when it fires",
    async () => {
      const result = await call("run_steps", {
        sessionId: await open("/guarded?toast"),
        steps: save,
        handlers: [{ name: "news", items: "role=dialog", key: "presence" }],
      });
      assert.equal(result.ok, false);
      // The toast is there before the first step.
      assert.equal(result.ranSteps, 0);
      assert.deepEqual(result.stoppedByHandler, {
        name: "news",
        fields: { text: "A new version is out" },
      });
    },
  );

  // The deploy is done when the status says so again; what was there
  // before the click is the baseline.
  const done = (existing) => ({
    name: "done",
    items: "#status",
    key: "presence",
    existing,
    where: { text: { equals: "Deployed" } },
  });
  const dialogs = {
    name: "dialog",
    items: "role=dialog",
    steps: [
      {
        tool: "if",
        arguments: {
          condition: { textIncludes: "session is about to expire" },
          then: [
            { tool: "click", arguments: { selector: "text=Stay signed in" } },
          ],
          elseIf: [
            {
              condition: { textIncludes: "Deploy failed" },
              then: [
                {
                  tool: "return",
                  arguments: { read: { message: { selector: "p" } } },
                },
              ],
            },
          ],
        },
      },
    ],
  };
  const deploy = (timeoutMs = 8000) => [
    { tool: "click", arguments: { selector: "#deploy" } },
    {
      tool: "watch",
      arguments: { until: ["done"], timeoutMs, everyMs: 250 },
    },
    { tool: "read_text", arguments: { selector: "#log" } },
  ];

  await t.test(
    "watch waits for its goal while a handler deals with a dialog",
    async () => {
      const result = await call("run_steps", {
        sessionId: await open("/deploy?session"),
        steps: deploy(),
        handlers: [done("baseline"), dialogs],
      });
      assert.equal(result.ok, true, JSON.stringify({ ...result, changes: 0 }));
      const [, watch, log] = result.steps;
      assert.equal(watch.result.goal.name, "done");
      assert.deepEqual(watch.result.goal.fields, { text: "Deployed" });
      assert.ok(
        watch.result.waitedMs >= 600,
        `waited ${watch.result.waitedMs}`,
      );
      assert.deepEqual(result.handled, { dialog: 1 });
      assert.match(JSON.stringify(log.result), /build 42 ok/);
      assert.equal(result.stoppedByHandler, undefined);
    },
  );

  await t.test(
    "wait_for hears of the change from the page, long before its interval",
    async () => {
      const sessionId = await open("/deploy?slow");
      await call("click", { sessionId, selector: "#deploy" });
      const clickedAt = Date.now();
      // The page says Deployed three seconds after the click. By the clock
      // alone the next check would come after ten.
      const result = await call("wait_for", {
        sessionId,
        selector: "#status",
        textEquals: "Deployed",
        timeoutMs: 15000,
        pollIntervalMs: 10000,
      });
      const tookMs = Date.now() - clickedAt;
      assert.equal(result.matched, true);
      assert.ok(tookMs >= 2500 && tookMs < 5000, `matched after ${tookMs} ms`);
      // The page's own script sees nothing of the signal afterwards.
      assert.equal(
        await evaluate(
          sessionId,
          "Object.keys(window).filter((key) => /mcpBrowserDevToolsChange/i.test(key)).length",
        ),
        0,
      );
    },
  );

  await t.test(
    "watch hears of the change from the page, long before its interval",
    async () => {
      const sessionId = await open("/deploy");
      const startedAt = Date.now();
      // The next look by the clock would come after ten seconds, past the
      // step's eight.
      const result = await call("run_steps", {
        sessionId,
        steps: [
          { tool: "click", arguments: { selector: "#deploy" } },
          {
            tool: "watch",
            arguments: { until: ["done"], timeoutMs: 8000, everyMs: 10000 },
          },
        ],
        handlers: [done("baseline"), dialogs],
      });
      assert.equal(result.ok, true, JSON.stringify(result.steps));
      assert.ok(Date.now() - startedAt < 4000, "it did not wait for the clock");
      assert.equal(result.steps[1].result.wakeups, undefined);
      // The page's own script sees nothing of the signal, during or after.
      assert.equal(
        await evaluate(
          sessionId,
          "Object.getOwnPropertyNames(window).filter((name) => /mcpBrowserDevToolsChange_|__state__mcp/.test(name)).join()",
        ),
        "",
      );

      // And a second wait on the same tab works as the first did.
      await evaluate(
        sessionId,
        'document.getElementById("status").textContent = "Idle"',
      );
      const again = await call("run_steps", {
        sessionId,
        steps: [
          { tool: "click", arguments: { selector: "#deploy" } },
          {
            tool: "watch",
            arguments: { until: ["done"], timeoutMs: 8000, everyMs: 10000 },
          },
        ],
        handlers: [done("baseline"), dialogs],
      });
      assert.equal(again.ok, true, JSON.stringify(again.steps));
    },
  );

  await t.test(
    "the page's change signal says when the page changed, and leaves nothing behind",
    async () => {
      const sessionId = await open("/deploy");
      const session = manager.getSession(sessionId);
      const pause = (ms = 350) =>
        new Promise((resolve) => setTimeout(resolve, ms));
      const change = () =>
        evaluate(
          sessionId,
          'document.body.append(document.createElement("i")); 1',
        );
      // What there is of a watch in the current document, asked in its own
      // world: the observer's state and the binding's function.
      const left = async ({ world, binding }) => {
        const { frameTree } = await session.send("Page.getFrameTree");
        const { executionContextId } = await session.send(
          "Page.createIsolatedWorld",
          { frameId: frameTree.frame.id, worldName: world },
        );
        const { result } = await session.send("Runtime.evaluate", {
          expression: `[typeof globalThis[${JSON.stringify("__state" + binding)}], typeof globalThis[${JSON.stringify(binding)}]].join()`,
          contextId: executionContextId,
          returnByValue: true,
        });
        return result.value;
      };
      const alive = async (watch) => (await left(watch)).startsWith("object,");

      let signals = 0;
      const watch = await manager.watchChanges(
        sessionId,
        () => {
          signals += 1;
        },
        { lifeMs: 60000 },
      );
      const [installed] = session.changeWatches.values();
      assert.equal(await alive(installed), true);
      await pause();

      // Many changes at once are one signal.
      signals = 0;
      await evaluate(
        sessionId,
        'for (let i = 0; i < 50; i += 1) document.body.append(document.createElement("i")); 1',
      );
      await pause();
      assert.equal(signals, 1);

      // A move inside the page, and a new document, which has the script
      // again.
      signals = 0;
      await evaluate(sessionId, 'history.pushState({}, "", "?step=2"); 1');
      await pause();
      assert.ok(signals >= 1, "pushState");
      await call("reload", { sessionId });
      await pause();
      assert.equal(await alive(installed), true);
      signals = 0;
      await change();
      await pause();
      assert.equal(signals, 1, "after a reload");

      // Stopped: nothing in the page, nothing in a later document, and no
      // event of it among those kept for get_events.
      await watch.stop();
      assert.equal(session.changeWatches.size, 0);
      assert.equal(await left(installed), "undefined,undefined");
      signals = 0;
      await change();
      await pause();
      await call("reload", { sessionId });
      await pause();
      assert.equal(await left(installed), "undefined,undefined");
      await change();
      await pause();
      assert.equal(signals, 0);
      const { events } = await call("get_events", { sessionId, limit: 200 });
      assert.equal(
        events.filter((event) => event.method === "Runtime.bindingCalled")
          .length,
        0,
      );

      // One that is never stopped ends by itself at its time. In the
      // page, with the server's own end held back to show it:
      const brief = await manager.watchChanges(sessionId, () => {}, {
        lifeMs: 500,
      });
      const [shortLived] = session.changeWatches.values();
      clearTimeout(shortLived.expiry);
      assert.equal(await alive(shortLived), true);
      await pause(800);
      assert.equal(await alive(shortLived), false);
      // and a document that starts after that time does not begin.
      await call("reload", { sessionId });
      await pause();
      assert.equal(await alive(shortLived), false);
      await brief.stop();
      // And here, where it is forgotten and removed.
      await manager.watchChanges(sessionId, () => {}, { lifeMs: 300 });
      assert.equal(session.changeWatches.size, 1);
      await pause(600);
      assert.equal(session.changeWatches.size, 0);

      // A page left before the watch began, and come back to with the
      // back button, has the script as well. (Last here: it opens a tab,
      // and the browser slows the timers of the tab left behind.)
      const before = await open("/deploy?first");
      await call("navigate", {
        sessionId: before,
        url: `${pages.origin}/team`,
      });
      let returned = 0;
      const later = await manager.watchChanges(
        before,
        () => {
          returned += 1;
        },
        { lifeMs: 60000 },
      );
      await evaluate(before, "history.back(); 1");
      await pause(700);
      assert.match(await evaluate(before, "location.href"), /deploy\?first/);
      returned = 0;
      await evaluate(
        before,
        'document.body.append(document.createElement("i")); 1',
      );
      await pause();
      assert.equal(returned, 1, "after going back");
      await later.stop();
    },
  );

  await t.test(
    "the watch tool reports new items across calls, reloads and other sites",
    async (subtest) => {
      unwatchAfter(subtest, "rows");
      const sessionId = await open("/deploy?watched");
      const session = manager.getSession(sessionId);
      const addRow = (text) =>
        evaluate(
          sessionId,
          `document.body.insertAdjacentHTML("beforeend", '<p class="row">${text}</p>'); 1`,
        );
      await addRow("invoice 41");

      const armed = await call("watch", {
        sessionId,
        name: "rows",
        tab: "attached",
        once: false,
        triggers: [{ name: "row", items: ".row", fields: { text: {} } }],
        ready: { selector: ".row" },
      });
      assert.equal(armed.armed, true);
      assert.equal(armed.origin, pages.origin);
      assert.equal(armed.wakeups, undefined);
      // What was there is the baseline.
      const quiet = await call("watch", {
        since: armed.cursor,
        timeoutMs: 400,
      });
      assert.equal(quiet.timedOut, true);

      // A pull that waits is answered when the row appears. The watch has
      // no timer shorter than a minute: only the page's signal can do it.
      const waiting = call("watch", { since: armed.cursor, timeoutMs: 8000 });
      const startedAt = Date.now();
      await addRow("invoice 42");
      const first = await waiting;
      assert.deepEqual(first.event.fields, { text: "invoice 42" });
      assert.ok(Date.now() - startedAt < 3000, "it came with the change");

      // A reload: the rows are gone, and one that was seen before does not
      // fire again when it is back; a new one does.
      await call("reload", { sessionId });
      await addRow("invoice 42");
      await addRow("invoice 43");
      const second = await call("watch", {
        since: first.cursor,
        timeoutMs: 8000,
      });
      assert.deepEqual(second.event.fields, { text: "invoice 43" });
      assert.equal(second.queued, 0);

      // On another site the watch is away and reads nothing.
      const elsewhere = pages.origin.replace("127.0.0.1", "localhost");
      await call("navigate", { sessionId, url: `${elsewhere}/deploy` });
      await addRow("not for this watch");
      const away = await call("watch", {
        since: second.cursor,
        timeoutMs: 700,
      });
      assert.equal(away.timedOut, true);
      assert.equal((await listedWatch("rows")).state, "away");

      // Back, it goes on.
      await call("navigate", { sessionId, url: `${pages.origin}/deploy` });
      await addRow("invoice 44");
      const third = await call("watch", {
        since: second.cursor,
        timeoutMs: 8000,
      });
      assert.deepEqual(third.event.fields, { text: "invoice 44" });
      assert.equal((await listedWatch("rows")).state, "watching");

      // Unwatched, nothing of it is left in the tab.
      assert.equal(session.changeWatches.size, 1);
      assert.equal((await call("unwatch", { name: "rows" })).unread, 1);
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(session.changeWatches.size, 0);
    },
  );

  await t.test(
    "a watch armed with nothing more is used up by its first item, and its own tab is closed",
    async (subtest) => {
      unwatchAfter(subtest, "single");
      const armed = await call("watch", {
        name: "single",
        tab: "own",
        url: `${pages.origin}/deploy?single`,
        triggers: [{ name: "row", items: ".row", fields: { text: {} } }],
      });
      assert.equal(armed.once, true);
      const listed = async () =>
        (await call("list_tabs", {})).tabs.some(
          (tab) => tab.targetId === armed.targetId,
        );
      assert.equal(await listed(), true);
      const addRow = (text) =>
        manager.evaluate(
          armed.sessionId,
          `document.body.insertAdjacentHTML("beforeend", '<p class="row">${text}</p>'); 1`,
        );
      const waiting = call("watch", { since: armed.cursor, timeoutMs: 8000 });
      await addRow("invoice 51");
      const got = await waiting;
      assert.equal(got.event.fields.text, "invoice 51");
      // Said with the event: nothing more will be read.
      assert.equal(got.watching, false);
      const last = await call("watch", { since: got.cursor, timeoutMs: 8000 });
      assert.equal(last.event.ended, "once");
      // No unwatch was needed: the tab is gone and so is the watch.
      for (let attempt = 0; attempt < 50 && (await listed()); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(await listed(), false);
      // Its ended event taken, nothing is left of it.
      const gone = await callTool(server, "watch", {
        since: last.cursor,
        timeoutMs: 100,
      });
      assert.match(gone.error?.message ?? "", /watch single has ended/);
      assert.deepEqual(
        (await call("list_watches", {})).watches.filter(
          (watch) => watch.name === "single",
        ),
        [],
      );
    },
  );

  await t.test(
    "a watch opens a tab of its own, reads it while it is in the background, and closes it",
    async (subtest) => {
      unwatchAfter(subtest, "own");
      // The tab the agent works in.
      const front = await open("/team?front");
      const armed = await call("watch", {
        name: "own",
        tab: "own",
        once: false,
        url: `${pages.origin}/deploy?own`,
        urlPrefix: `${pages.origin}/deploy`,
        triggers: [{ name: "row", items: ".row", fields: { text: {} } }],
      });
      assert.equal(armed.tab, "own");
      assert.equal(armed.origin, pages.origin);
      assert.notEqual(armed.sessionId, front);
      const listed = async () =>
        (await call("list_tabs", {})).tabs.some(
          (tab) => tab.targetId === armed.targetId,
        );
      assert.equal(await listed(), true);
      // The agent's tab is still where a tool without a session lands.
      assert.match(
        (await call("evaluate_js", { expression: "location.search" })).result,
        /front/,
      );

      // A confirm the page raises in the watch's tab is not accepted:
      // nobody asked the watch to say yes. In an attached tab it is.
      assert.equal(
        await evaluate(armed.sessionId, "confirm('Delete everything?')"),
        false,
      );
      assert.equal(await evaluate(front, "confirm('Proceed?')"), true);

      // A row added in the watch's tab, by naming its session.
      const waiting = call("watch", { since: armed.cursor, timeoutMs: 8000 });
      await evaluate(
        armed.sessionId,
        `document.body.insertAdjacentHTML("beforeend", '<p class="row">order 7</p>'); 1`,
      );
      const first = await waiting;
      assert.deepEqual(first.event.fields, { text: "order 7" });

      // On another page of the site, outside urlPrefix, it is away.
      await call("navigate", {
        sessionId: armed.sessionId,
        url: `${pages.origin}/team`,
      });
      await new Promise((resolve) => setTimeout(resolve, 700));
      const watch = await listedWatch("own");
      assert.equal(watch.state, "away");
      assert.equal(watch.tab, "own");

      // Unwatched, its tab is closed.
      await call("unwatch", { name: "own" });
      await new Promise((resolve) => setTimeout(resolve, 500));
      assert.equal(await listed(), false);
    },
  );

  await t.test(
    "a watch that acts clicks in its own tab, which stays behind the one in front",
    async (subtest) => {
      unwatchAfter(subtest, "acting");
      const front = await open("/team?acting");
      const shown = (sessionId) =>
        evaluate(
          sessionId,
          "document.visibilityState + ' ' + document.hasFocus()",
        );
      const frontBefore = await shown(front);
      const armed = await call("watch", {
        name: "acting",
        tab: "own",
        once: false,
        url: `${pages.origin}/deploy?acting`,
        reactions: "act",
        triggers: [
          {
            name: "session",
            items: "[role=dialog]",
            fields: { text: {} },
            where: { text: { includes: "about to expire" } },
            steps: [
              { tool: "click", arguments: { selector: "text=Stay signed in" } },
            ],
          },
        ],
      });
      assert.equal(armed.reactions, "act");
      // Pinned to the page it was sent to, not to the whole origin.
      assert.equal(armed.urlPrefix, `${pages.origin}/deploy`);
      // The browser treats the tab as focused, so its page reads as
      // visible, and the tab in front is as it was.
      assert.equal(await shown(armed.sessionId), "visible true");
      assert.equal(await shown(front), frontBefore);

      // A dialog comes up in the watch's tab, and the watch presses its
      // button with real input.
      const waiting = call("watch", { since: armed.cursor, timeoutMs: 8000 });
      await evaluate(
        armed.sessionId,
        `window.pressed = []; addEventListener("pointerdown", (event) => window.pressed.push(event.isTrusted), true);
         dialog("Session", "Your session is about to expire", "Stay signed in"); 1`,
      );
      const first = await waiting;
      assert.equal(first.event.trigger, "session");
      assert.equal(first.event.handled, true);
      assert.match(first.event.fields.text, /about to expire/);
      assert.equal(
        await evaluate(
          armed.sessionId,
          "document.querySelectorAll('[role=dialog]').length + ' ' + window.pressed.join()",
        ),
        "0 true",
      );
      assert.equal(await shown(front), frontBefore);
      const listed = await listedWatch("acting");
      assert.equal(listed.reactions, "act");
      assert.equal(listed.handled, 1);

      // Nobody is there to read a confirm: it is not accepted.
      assert.equal(
        await evaluate(armed.sessionId, "confirm('Delete everything?')"),
        false,
      );

      // Nothing is aimed into a frame on this tab: what is in it is
      // another document, which the pin says nothing about.
      await evaluate(
        armed.sessionId,
        `document.body.insertAdjacentHTML("beforeend", '<iframe id="inner" srcdoc="<button>In</button>" style="width:200px;height:80px"></iframe>'); 1`,
      );
      const intoFrame = await callTool(server, "click", {
        sessionId: armed.sessionId,
        selector: "#inner",
      });
      assert.match(
        JSON.stringify(intoFrame),
        /nothing is sent into a frame there/,
      );

      // Outside the pages the watch is pinned to, nothing is sent to the
      // tab, by a call that names its session either.
      await call("navigate", {
        sessionId: armed.sessionId,
        url: `${pages.origin}/team?outside`,
      });
      const refused = await callTool(server, "click", {
        sessionId: armed.sessionId,
        selector: "tr >> has-text=Linus >> text=Delete",
      });
      assert.match(
        JSON.stringify(refused),
        /outside the pages its watch is pinned to/,
      );
      assert.equal(
        await evaluate(
          armed.sessionId,
          "document.getElementById('log').textContent",
        ),
        "",
      );

      assert.equal((await call("unwatch", { name: "acting" })).tabClosed, true);
    },
  );

  await t.test(
    "a return that is not the goal stops the batch during the wait",
    async () => {
      const result = await call("run_steps", {
        sessionId: await open("/deploy?fail"),
        steps: deploy(),
        handlers: [done("baseline"), dialogs],
      });
      assert.equal(result.ok, false);
      assert.equal(result.ranSteps, 2);
      assert.deepEqual(result.stoppedByHandler, {
        name: "dialog",
        fields: { text: "Deploy failed: quota exceeded" },
        returned: { message: "Deploy failed: quota exceeded" },
      });
      assert.equal(result.page, undefined);
    },
  );

  await t.test(
    "a watch that runs out of time is waited for again in the next call",
    async () => {
      const sessionId = await open("/deploy?slow");
      const first = await call("run_steps", {
        sessionId,
        steps: deploy(1000),
        handlers: [done("baseline"), dialogs],
      });
      assert.equal(first.ok, false);
      assert.equal(first.steps[1].result.timedOut, true);
      assert.match(first.steps[1].error, /done did not return within 1000ms/);
      assert.equal(first.ranSteps, 2, "the log was not read");
      // A timeout is an answer, not a failure to describe.
      assert.equal(first.page, undefined);

      // The same wait alone; what became true meanwhile counts, so the
      // goal fires for what is there.
      const second = await call("run_steps", {
        sessionId,
        steps: deploy().slice(1),
        handlers: [done("fire"), dialogs],
      });
      assert.equal(second.ok, true, JSON.stringify(second.steps));
      assert.equal(second.steps[0].result.goal.name, "done");
      assert.match(JSON.stringify(second.steps[1].result), /build 42 ok/);
    },
  );

  await t.test(
    "a goal that already holds skips what is ahead of the wait",
    async () => {
      const sessionId = await open("/deploy");
      // With existing fire, the status left from last time is the goal.
      const result = await call("run_steps", {
        sessionId,
        steps: deploy(),
        handlers: [done("fire"), dialogs],
      });
      assert.equal(result.ok, true, JSON.stringify(result.steps));
      assert.match(result.steps[0].skipped, /goal done was reached/);
      assert.equal(result.steps[1].result.goal.name, "done");
      assert.equal(result.ranSteps, 2);
      assert.equal(result.skippedSteps, 1);
      assert.equal(
        await evaluate(sessionId, 'document.getElementById("log").textContent'),
        "",
        "Deploy was not clicked",
      );
    },
  );

  await t.test(
    "a watch that acts on a tab you attached acts between calls, inside its pin, and leaves your own calls as they were",
    async (subtest) => {
      // The watched tab is opened first, so it is not the one in front.
      const sessionId = await open("/deploy?attached=1#here");
      await open("/team?front-of-attached");
      const stay = {
        name: "session",
        items: "[role=dialog]",
        fields: { text: {} },
        where: { text: { includes: "about to expire" } },
        steps: [
          { tool: "click", arguments: { selector: "text=Stay signed in" } },
        ],
      };
      const acting = {
        name: "attached",
        tab: "attached",
        once: false,
        sessionId,
        reactions: "act",
        triggers: [stay],
      };
      // The setting that allowed a tab of the watch's own does not allow
      // this.
      const refused = await callTool(server, "watch", acting);
      assert.match(
        JSON.stringify(refused),
        /MCP_BROWSER_ENABLE_WATCH_REACTIONS=attached/,
      );

      // A server whose owner allowed it, on the same browser.
      const allowing = new McpBrowserDevToolsServer({
        config: loadConfig({
          MCP_BROWSER_FAMILY: "chromium",
          CDP_BASE_URL: await testEndpoint(port),
          MCP_BROWSER_TOOLS: "all",
          MCP_BROWSER_ENABLE_WATCH_REACTIONS: "attached",
        }),
        browserAdapter: manager,
      });
      subtest.after(() => allowing.watches.closeAll());
      const on = async (name, args) => {
        const response = await callTool(allowing, name, args);
        assert.equal(
          response.error,
          undefined,
          `${name}: ${response.error?.message}`,
        );
        return response.result.structuredContent;
      };
      // What the page shows, asked past the tools: not a call on the tab.
      const inPage = async (expression) =>
        (await manager.evaluate(sessionId, expression)).result;
      const dialogs = () =>
        inPage("document.querySelectorAll('[role=dialog]').length");

      assert.equal(await inPage("confirm('Before the watch?')"), true);
      const armed = await on("watch", acting);
      assert.equal(armed.reactions, "act");
      // Where the tab is, without its query and fragment.
      assert.equal(armed.urlPrefix, `${pages.origin}/deploy`);
      assert.equal(armed.sessionId, sessionId);
      const second = await callTool(allowing, "watch", {
        ...acting,
        name: "second",
      });
      assert.match(
        JSON.stringify(second),
        /watch attached already acts on that tab/,
      );
      // While the watch lives a confirm on the tab is dismissed.
      assert.equal(await inPage("confirm('Delete everything?')"), false);

      // A call is on the tab for a second and a half. The dialog comes up
      // meanwhile, and the reaction waits for the call.
      await inPage(
        `window.pressed = []; addEventListener("pointerdown", (event) => window.pressed.push(event.isTrusted), true); 1`,
      );
      const long = callTool(allowing, "wait_for", {
        sessionId,
        selector: "#never-there",
        timeoutMs: 1500,
      });
      await new Promise((resolve) => setTimeout(resolve, 200));
      await inPage(
        `dialog("Session", "Your session is about to expire", "Stay signed in"); 1`,
      );
      await new Promise((resolve) => setTimeout(resolve, 700));
      assert.equal(
        await dialogs(),
        1,
        "not acted on while the call is on the tab",
      );
      await long;
      const first = await on("watch", { since: armed.cursor, timeoutMs: 8000 });
      assert.equal(first.event.trigger, "session");
      assert.equal(first.event.handled, true);
      assert.equal(await dialogs(), 0);
      // Real input, in a tab that is not in front.
      assert.equal(await inPage("window.pressed.join()"), "true");

      // Taken to a page outside the pin, the tab is not read and nothing
      // is sent to it for the watch; a call of your own still acts there.
      await on("navigate", { sessionId, url: `${pages.origin}/team?outside` });
      await inPage(
        `document.body.insertAdjacentHTML("beforeend", '<div role="dialog"><p>Your session is about to expire</p><button onclick="window.stayed = (window.stayed || 0) + 1">Stay signed in</button></div>'); 1`,
      );
      await new Promise((resolve) => setTimeout(resolve, 700));
      assert.equal(await inPage("window.stayed || 0"), 0);
      const own = await on("click", {
        sessionId,
        selector: "role=dialog >> text=Stay signed in",
      });
      assert.equal(own.clicked, true);
      assert.equal(await inPage("window.stayed"), 1);

      // Unwatched: the confirm answer is what it was, and the tab stays.
      const ended = await on("unwatch", { name: "attached" });
      assert.notEqual(ended.tabClosed, true);
      assert.equal(await inPage("confirm('After the watch?')"), true);
      assert.equal(
        (
          await on("click", {
            sessionId,
            selector: "role=dialog >> text=Stay signed in",
          })
        ).clicked,
        true,
      );
      assert.equal(await inPage("window.stayed"), 2);
    },
  );

  await t.test("a watch ends when the tab leaves its origin", async () => {
    const result = await call("run_steps", {
      sessionId: await open("/deploy?leave"),
      steps: deploy(),
      handlers: [done("baseline"), dialogs],
    });
    assert.equal(result.ok, false);
    // Said with the whole result: a step that failed another way has no
    // result to read, and what it failed with is what is wanted then.
    assert.equal(
      result.steps[1].result?.leftOrigin,
      true,
      JSON.stringify({ ...result, changes: 0 }),
    );
    assert.match(result.steps[1].error, /the tab left http:\/\/127\.0\.0\.1/);
  });

  await t.test("a page of another origin is not read", async () => {
    const sessionId = await open("/deploy");
    const triggers = [
      { name: "status", items: "#status", fields: { text: {} }, key: ["text"] },
    ];
    const here = await manager.readTriggers(sessionId, triggers, {
      origin: pages.origin,
    });
    assert.equal(here.triggers[0].items[0].fields.text, "Deployed");
    const elsewhere = await manager.readTriggers(sessionId, triggers, {
      origin: "https://accounts.example",
    });
    assert.deepEqual(elsewhere.triggers, []);
    assert.equal(elsewhere.origin, pages.origin);
  });

  await t.test(
    "a dry reading counts the elements read before where, and each field's values",
    async () => {
      const sessionId = await open("/deploy?counts");
      await manager.evaluate(
        sessionId,
        `document.body.insertAdjacentHTML("beforeend", '<p class="c" data-id="1">one</p><p class="c" data-id="">two</p><p class="c">too</p><p class="c" data-id="4" hidden>four</p><p class="c" data-id="1">solo</p><p class="c" data-id="6">six</p>'); 1`,
      );
      const triggers = [
        {
          name: "c",
          items: ".c",
          fields: { id: { attr: "data-id" }, text: {} },
          where: { text: { includes: "o" } },
          key: ["id"],
        },
      ];
      const dry = await manager.readTriggers(sessionId, triggers, {
        origin: pages.origin,
        counts: true,
      });
      // Five shown and read, the hidden one not; an empty attribute is a
      // value, a missing one is not. where keeps all but six; too has no
      // id, so it is invalid, and solo has the key of one.
      assert.equal(dry.triggers[0].read, 5);
      assert.deepEqual(dry.triggers[0].valuesRead, { id: 4, text: 5 });
      assert.equal(dry.triggers[0].invalid, 1);
      assert.deepEqual(
        dry.triggers[0].items.map(({ fields }) => fields.text),
        ["one", "two"],
      );
      // A live reading is as before: no counts.
      const live = await manager.readTriggers(sessionId, triggers, {
        origin: pages.origin,
      });
      assert.equal(live.triggers[0].read, undefined);
      assert.equal(live.triggers[0].valuesRead, undefined);
      assert.deepEqual(
        live.triggers[0].items.map(({ fields }) => fields.text),
        ["one", "two"],
      );
    },
  );

  await t.test("run_tabs waits for what a tab's page loads", async () => {
    const result = await call("run_tabs", {
      tabs: [
        {
          url: `${pages.origin}/app`,
          steps: [{ tool: "read_text", arguments: { selector: "#app" } }],
        },
      ],
    });
    assert.match(JSON.stringify(result.tabs[0].steps[0].result), /App loaded/);
  });
});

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

// An order with its rows, a form, and a total that is right a moment
// after the page says so.
const ORDER = `<!doctype html><html><head><title>Order 42</title><style>
  .gone { display: none; }
</style></head><body>
<h1>Order 42</h1>
<table><tbody>
  <tr class="line"><td>Tea</td></tr>
  <tr class="line"><td>Cup</td></tr>
  <tr class="line gone"><td>Returned</td></tr>
</tbody></table>
<p id="total">41.00</p>
<form>
  <input name="email" aria-label="Email" value="ada@example.com">
  <input id="long" value="${"x".repeat(450)}END">
  <textarea id="note">  two
lines </textarea>
  <select id="speed"><option value="slow">Slow</option><option value="fast" selected>Fast</option></select>
  <input id="gift" type="checkbox" checked>
  <input id="word" type="password" value="hunter2">
  <input id="WORD" type="PASSWORD" value="hunter2">
  <input id="kept" type="hidden" value="abc">
</form>
<div id="plain">no value here</div>
<p id="long-text">${"a".repeat(400)}END</p>
<button id="fix" value="go" onclick="setTimeout(() => { document.getElementById('total').textContent = '42.00'; }, 300)">Fix</button>
<button id="add" onclick="document.querySelector('tbody').insertAdjacentHTML('beforeend', '<tr class=line><td>Pot</td></tr>')">Add</button>
</body></html>`;

// Against a throwaway headless Chrome. Skipped without Chrome.
test("the expect step checks a real page and says what was there", async (t) => {
  const executable = await findBrowserExecutable("chromium");
  if (!executable) {
    t.skip("needs Chrome");
    return;
  }
  const workDir = await mkdtemp(path.join(tmpdir(), "expect-test-"));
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
  let chromeExit = null;
  chrome.once("exit", (code, signal) => {
    chromeExit = signal ?? code;
  });
  const site = http.createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(ORDER);
  });
  await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${site.address().port}`;
  const config = loadConfig({
    MCP_BROWSER_FAMILY: "chromium",
    CDP_BASE_URL: await testEndpoint(port),
    MCP_BROWSER_TOOLS: "all",
  });
  const manager = new CdpSessionManager(config);
  const server = new McpBrowserDevToolsServer({
    config,
    browserAdapter: manager,
  });
  t.after(async () => {
    await manager.closeAll();
    if (chromeExit === null) {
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
  let answers = false;
  for (let attempt = 0; attempt < 300 && !answers; attempt += 1) {
    assert.equal(chromeExit, null, `Chrome exited (${chromeExit})`);
    answers = await fetch(`http://127.0.0.1:${port}/json/version`).then(
      (response) => response.ok,
      () => false,
    );
    if (!answers) {
      await sleep(100);
    }
  }
  assert.equal(answers, true, "Chrome did not answer");
  const call = async (name, args) => {
    const response = await callTool(server, name, args);
    assert.equal(
      response.error,
      undefined,
      `${name}: ${response.error?.message}`,
    );
    return response.result.structuredContent;
  };
  const tab = await call("new_tab", { url: `${origin}/orders/42` });
  const { sessionId } = await call("attach_tab", { targetId: tab.targetId });
  // One expect step, with what it gave back.
  const expect = async (args, before = []) => {
    const value = await call("run_steps", {
      sessionId,
      steps: [...before, { name: "check", tool: "expect", arguments: args }],
    });
    return value.steps.at(-1);
  };
  const holds = async (args, before) => {
    const step = await expect(args, before);
    assert.equal(step.ok, true, `${JSON.stringify(args)}: ${step.error}`);
    // How long it took, and how long the page took to settle before it:
    // nothing that was read.
    assert.deepEqual(
      Object.keys(step.result).filter((key) => !/^settle/.test(key)),
      ["elapsedMs"],
    );
    return step;
  };
  const fails = async (args, before) => {
    const step = await expect({ timeoutMs: 0, ...args }, before);
    assert.equal(step.ok, false, JSON.stringify(args));
    assert.equal(step.name, "check");
    return step;
  };

  await t.test("what holds gives nothing of the page back", async () => {
    await holds({ selector: "h1", textEquals: "Order 42" });
    await holds({
      selector: "h1",
      textIncludes: "42",
      urlIncludes: "/orders/",
    });
    await holds({ url: `${origin}/orders/42`, readyState: "complete" });
    await holds({ selector: "#missing", state: "hidden" });
    // On the whole text, past what a reading shows of it.
    await holds({ selector: "#long-text", textIncludes: "aEND" });
    await holds({
      selector: "#long-text",
      textEquals: `${"a".repeat(400)}END`,
    });
    await holds({ selector: "tr.gone", state: "present" });
    await holds({
      selector: "h1",
      expression: "document.title === 'Order 42'",
    });
  });

  await t.test(
    "what does not hold says what was expected and what was there",
    async () => {
      const text = await fails({ selector: "#total", textEquals: "42.00" });
      assert.equal(
        text.error,
        'expected the text of #total to equal "42.00"; it was "41.00"',
      );
      assert.deepEqual(text.result.expected, {
        selector: "#total",
        textEquals: "42.00",
      });
      assert.equal(text.result.actual.text, "41.00");
      assert.equal(text.result.actual.found, true);
      assert.equal(typeof text.result.elapsedMs, "number");

      assert.equal(
        (await fails({ selector: "#missing" })).error,
        "expected #missing to be visible; it was not there",
      );
      assert.equal(
        (await fails({ selector: "tr.gone" })).error,
        "expected tr.gone to be visible; it was there but not visible",
      );
      assert.equal(
        (await fails({ selector: "h1", state: "hidden" })).error,
        "expected h1 to be hidden; it was visible",
      );
      assert.equal(
        (await fails({ selector: "#missing", textIncludes: "x" })).error,
        "expected #missing to be visible; it was not there",
      );
      assert.equal(
        (await fails({ urlIncludes: "/invoices/" })).error,
        `expected the page's address to include "/invoices/"; it was "${origin}/orders/42"`,
      );
      assert.equal(
        (await fails({ selector: "h1", textExcludes: "Order" })).error,
        'expected the text of h1 not to include "Order"; it was "Order 42"',
      );
      // With a message of the file's own.
      assert.equal(
        (
          await fails({
            selector: "#total",
            textEquals: "42.00",
            message: "the total after the discount",
          })
        ).error,
        'the total after the discount: expected the text of #total to equal "42.00"; it was "41.00"',
      );
      // The batch stops at it, as at any failed step.
      const batch = await call("run_steps", {
        sessionId,
        steps: [
          { tool: "expect", arguments: { selector: "#missing", timeoutMs: 0 } },
          { tool: "click", arguments: { selector: "#add" } },
        ],
      });
      assert.equal(batch.ok, false);
      assert.equal(batch.ranSteps, 1);
    },
  );

  await t.test("a check holds late, within its time", async () => {
    const late = await holds({ selector: "#total", textEquals: "42.00" }, [
      { tool: "click", arguments: { selector: "#fix" } },
    ]);
    assert.ok(late.result.elapsedMs < 5000);
    // Once, with no waiting: the time is the step's own.
    const started = Date.now();
    await fails({ selector: "#total", textEquals: "43.00", timeoutMs: 300 });
    const took = Date.now() - started;
    assert.ok(took >= 250 && took < 3000, `took ${took} ms`);
  });

  await t.test(
    "count counts every match, visible or not, and none is zero",
    async () => {
      await holds({ selector: "tr.line", count: 3 });
      await holds({ selector: "tr.line", count: { min: 2 } });
      await holds({ selector: "tr.line", count: { min: 1, max: 3 } });
      await holds({ selector: "tr.missing", count: 0 });
      await holds({ selector: "tr.missing", count: { max: 0 } });
      const short = await fails({ selector: "tr.line", count: 4 });
      assert.equal(
        short.error,
        "expected tr.line to match 4 elements; it matched 3",
      );
      assert.deepEqual(short.result.actual, { count: 3 });
      assert.equal(
        (await fails({ selector: "tr.line", count: { min: 5 } })).error,
        "expected tr.line to match at least 5 elements; it matched 3",
      );
      assert.equal(
        (await fails({ selector: "tr.line", count: { max: 2 } })).error,
        "expected tr.line to match at most 2 elements; it matched 3",
      );
      assert.equal(
        (await fails({ selector: "h1", count: 0 })).error,
        "expected h1 to match 0 elements; it matched 1",
      );
      // A locator that cannot be read is not a count of none.
      const broken = await fails({ selector: "tr[", count: 0 });
      assert.match(broken.error, /^the page could not be read: /);
      assert.equal(broken.result.actual.count, undefined);
      // After an action, on the page as it settled.
      await holds({ selector: "tr.line", count: 4 }, [
        { tool: "click", arguments: { selector: "#add" } },
      ]);
    },
  );

  await t.test(
    "a value is compared whole, and a password's is never read",
    async () => {
      await holds({ selector: "name=Email", valueEquals: "ada@example.com" });
      await holds({ selector: "name=Email", valueIncludes: "@example" });
      await holds({ selector: "#speed", valueEquals: "fast" });
      await holds({ selector: "#gift", valueEquals: "true" });
      // Past what a reading shows: the end of a long value.
      await holds({ selector: "#long", valueIncludes: "xEND" });
      await holds({ selector: "#long", valueEquals: `${"x".repeat(450)}END` });
      // Exactly, with its spaces and its line break.
      await holds({ selector: "#note", valueEquals: "  two\nlines " });
      const trimmed = await fails({
        selector: "#note",
        valueEquals: "two lines",
      });
      assert.equal(trimmed.result.actual.value, "  two\nlines ");

      const wrong = await fails({
        selector: "name=Email",
        valueEquals: "grace@example.com",
      });
      assert.equal(
        wrong.error,
        'expected the value of name=Email to equal "grace@example.com"; it was "ada@example.com"',
      );
      // What is given back of a long value is cut.
      const long = await fails({ selector: "#long", valueEquals: "y" });
      assert.equal(long.result.actual.value.length, 403);
      assert.equal(
        (await fails({ selector: "#plain", valueEquals: "x" })).error,
        "expected a value of #plain; the element has no value: it is not an input, a textarea or a select",
      );
      assert.equal(
        (await fails({ selector: "#missing", valueEquals: "x" })).error,
        'expected the value of #missing to equal "x"; the element was not there',
      );
      // A button has a value attribute, and is no control whose value is
      // checked.
      assert.match(
        (await fails({ selector: "#fix", valueEquals: "go" })).error,
        /^expected a value of #fix; the element has no value/,
      );
      // A hidden control's value is read as it is, whatever else of the
      // page the step checks.
      await holds({ selector: "#kept", valueEquals: "abc" });
      await holds({
        selector: "#kept",
        valueEquals: "abc",
        urlIncludes: "/orders/",
      });
      // Visible only where the step asks that of it.
      assert.equal(
        (
          await fails({
            selector: "#kept",
            valueEquals: "abc",
            state: "visible",
          })
        ).error,
        "expected #kept to be visible; it was there but not visible",
      );
      // A password field fails the check whatever is expected, and
      // neither its value nor what was expected of it comes back.
      for (const args of [
        { selector: "#word", valueEquals: "hunter2" },
        { selector: "#word", valueIncludes: "hunter" },
        { selector: "#WORD", valueEquals: "hunter2" },
      ]) {
        const secret = await fails(args);
        assert.equal(
          secret.error,
          `expected a value of ${args.selector}; a password field's value is not read`,
        );
        assert.deepEqual(secret.result.expected, { selector: args.selector });
        assert.doesNotMatch(JSON.stringify(secret), /hunter|filled/);
      }
      // A text that is wrong only past what is shown of it.
      assert.match(
        (await fails({ selector: "#long-text", textExcludes: "aEND" })).error,
        /^expected the text of #long-text not to include "aEND"; it was "a{400}(\.\.\.)?"$/,
      );
      // The first field that did not hold is the one that is named.
      assert.equal(
        (
          await fails({
            selector: "h1",
            textEquals: "Order 42",
            textExcludes: "42",
          })
        ).error,
        'expected the text of h1 not to include "42"; it was "Order 42"',
      );
      assert.equal(
        (
          await fails({
            selector: "h1",
            readyState: "interactive",
            expression: "false",
          })
        ).error,
        "expected the expression to hold; it did not",
      );
      // An expression that throws fails the check at once, and its words
      // are not repeated.
      const started = Date.now();
      const threw = await expect({
        expression:
          "(() => { throw new Error(document.getElementById('word').value); })()",
        timeoutMs: 5000,
      });
      assert.equal(threw.ok, false);
      assert.equal(threw.error, "the expression threw, or did not settle");
      assert.doesNotMatch(JSON.stringify(threw), /hunter2/);
      assert.ok(Date.now() - started < 3000);
    },
  );

  await t.test(
    "what an expect step takes is checked before anything runs",
    async () => {
      const refused = async (args, pattern) => {
        const response = await callTool(server, "run_steps", {
          sessionId,
          steps: [
            { tool: "click", arguments: { selector: "#add" } },
            { tool: "expect", arguments: args },
          ],
        });
        assert.match(
          response.error?.message ?? "",
          pattern,
          JSON.stringify(args),
        );
      };
      const rows = async () =>
        (await call("query_elements", { sessionId, selector: "tr.line" }))
          .count;
      const before = await rows();
      await refused({}, /needs something to check/);
      await refused({ timeoutMs: 100 }, /needs something to check/);
      await refused({ count: 1 }, /count counts the elements selector matches/);
      await refused(
        { selector: "tr", count: 1, textIncludes: "x" },
        /goes with no other check of the element \(textIncludes\)/,
      );
      await refused(
        { selector: "tr", count: -1 },
        /count must be a whole number/,
      );
      await refused(
        { selector: "tr", count: 1.5 },
        /count must be a whole number/,
      );
      await refused(
        { selector: "tr", count: {} },
        /count must be a whole number/,
      );
      await refused(
        { selector: "tr", count: { min: 3, max: 2 } },
        /count must be a whole number/,
      );
      await refused(
        { valueEquals: "x" },
        /selector is needed for a check of a value/,
      );
      await refused(
        { selector: "#a", valueEquals: "x", valueIncludes: "x" },
        /valueEquals or valueIncludes, not both/,
      );
      await refused({ anyOf: [{ selector: "h1" }] }, /anyOf/);
      await refused({ selector: "h1", timeoutMs: 30_001 }, /timeoutMs/);
      await refused(
        { selector: "h1", message: "two\nlines" },
        /message must be one line/,
      );
      await refused({ selector: "h1", sometimes: true }, /sometimes/);
      await refused({ selector: "  ", count: 0 }, /selector must not be empty/);
      await refused(
        { urlIncludes: "/orders/", textEquals: "wrong" },
        /textEquals is of an element: it needs selector/,
      );
      await refused(
        { urlIncludes: "/orders/", state: "hidden" },
        /state is of an element: it needs selector/,
      );
      await refused(
        { selector: "", valueEquals: "x" },
        /selector must not be empty/,
      );
      assert.equal(await rows(), before);
    },
  );
});

test("an expect step takes no expression where evaluation is off", async () => {
  const { createFakeManager } = await import("./mcp-test-support.mjs");
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({
      MCP_BROWSER_TOOLS: "all",
      MCP_BROWSER_ENABLE_EVAL: "0",
    }),
    browserAdapter: createFakeManager(),
  });
  const response = await callTool(server, "run_steps", {
    sessionId: "session-1",
    steps: [{ tool: "expect", arguments: { expression: "true" } }],
  });
  assert.match(response.error?.message ?? "", /expression/);
});

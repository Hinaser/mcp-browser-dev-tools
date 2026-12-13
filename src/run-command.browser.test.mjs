import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { findBrowserExecutable } from "./browser-launcher.mjs";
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

// An order's page: a note to type and save, and a link out of the site.
const order = (
  id,
  away,
) => `<!doctype html><html><head><title>Order ${id}</title></head><body>
<h1>Order ${id}</h1>
<p id="secret">&lt;b&gt;page's own &amp; text&lt;/b&gt;</p>
<input name="note" aria-label="Note">
<button id="save" onclick="document.getElementById('toast').textContent = 'Saved: ' + document.querySelector('input').value">Save</button>
<p id="toast"></p>
<a id="away" href="${away}">Elsewhere</a>
<a id="signin" href="/sign-in">Sign in</a>
<button id="later" onclick="setTimeout(() => { location.href = document.getElementById('away').href; }, 150)">Later</button>
</body></html>`;

// The command as a person runs it: a process of its own, against a
// throwaway headless Chrome. Skipped without Chrome.
test("the run command runs a steps file in a real browser", async (t) => {
  const executable = await findBrowserExecutable("chromium");
  if (!executable) {
    t.skip("needs Chrome");
    return;
  }
  const workDir = await mkdtemp(path.join(tmpdir(), "run-command-test-"));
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
      "--window-size=1000,700",
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  let chromeExit = null;
  chrome.once("exit", (code, signal) => {
    chromeExit = signal ?? code;
  });
  const askedElsewhere = [];
  const other = http.createServer((request, response) => {
    askedElsewhere.push(request.url);
    response.writeHead(200, { "content-type": "text/html" });
    response.end(
      "<h1>Elsewhere</h1><input aria-label='Note'><button id='ping' onclick=\"fetch('/asked-by-handler')\">Ping</button>",
    );
  });
  await new Promise((resolve) => other.listen(0, "127.0.0.1", resolve));
  const otherOrigin = `http://127.0.0.1:${other.address().port}`;
  const asked = [];
  const site = http.createServer((request, response) => {
    asked.push(request.url);
    if (request.url === "/soon-away") {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(
        `<h1>Here</h1><script>setTimeout(() => { location.href = ${JSON.stringify(`${otherOrigin}/`)}; }, 120)</script>`,
      );
      return;
    }
    if (request.url === "/sign-in") {
      response.writeHead(302, { location: `${otherOrigin}/login` });
      response.end();
      return;
    }
    const id = decodeURIComponent(request.url.split("/")[2] ?? "").split(
      "?",
    )[0];
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(order(id, `${otherOrigin}/`));
  });
  await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${site.address().port}`;
  const endpoint = `http://127.0.0.1:${port}`;
  const manager = new CdpSessionManager(
    loadConfig({ MCP_BROWSER_FAMILY: "chromium", CDP_BASE_URL: endpoint }),
  );
  t.after(async () => {
    await manager.closeAll();
    if (chromeExit === null) {
      const exited = new Promise((resolve) => chrome.once("exit", resolve));
      chrome.kill();
      await Promise.race([exited, sleep(5000)]);
    }
    await new Promise((resolve) => site.close(resolve));
    await new Promise((resolve) => other.close(resolve));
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
    answers = await fetch(`${endpoint}/json/version`).then(
      (response) => response.ok,
      () => false,
    );
    if (!answers) {
      await sleep(100);
    }
  }
  assert.equal(answers, true, "Chrome did not answer");
  const tabs = async (part) =>
    (await manager.listTargets()).filter((tab) => tab.url.includes(part));

  // Runs the command with the words after "run"; lines are what it has
  // printed so far.
  const run = (words) => {
    const child = spawn(process.execPath, [CLI, "run", ...words], {
      env: {
        ...process.env,
        CDP_BASE_URL: endpoint,
        MCP_BROWSER_FAMILY: "",
        MCP_BROWSER_HOME: path.join(workDir, "home"),
        MCP_BROWSER_LOG_FILE: path.join(workDir, "server.log"),
      },
      cwd: workDir,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const lines = [];
    let rest = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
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
    const line = async (type) => {
      for (let attempt = 0; attempt < 600; attempt += 1) {
        const found = lines.find((candidate) => candidate.type === type);
        if (found) {
          return found;
        }
        await sleep(25);
      }
      throw new Error(`no ${type} line; printed ${JSON.stringify(lines)}`);
    };
    return { child, lines, exited, line, notices: () => notices };
  };
  const write = async (name, file) => {
    const target = path.join(workDir, name);
    await writeFile(target, JSON.stringify(file));
    return target;
  };
  const ORDER = {
    url: `${origin}/orders/\${id}`,
    params: {
      id: { description: "The order's number", match: "[0-9]{1,10}" },
      note: { default: "checked" },
    },
    viewport: { width: 900, height: 600 },
    steps: [
      {
        name: "the order is shown",
        tool: "expect",
        arguments: { selector: "h1", textEquals: "Order ${id}" },
      },
      {
        tool: "type",
        arguments: { selector: "name=Note", text: "${note}" },
      },
      { name: "save", tool: "click", arguments: { selector: "#save" } },
      {
        name: "saved",
        tool: "expect",
        arguments: { selector: "#toast", textEquals: "Saved: ${note}" },
      },
    ],
  };

  await t.test(
    "a run that passes: a line for each step, exit 0, and its tab closed",
    async () => {
      const file = await write("orders.json", ORDER);
      const done = run([file, "--param", "id=42", "--param=note=a=b c"]);
      assert.equal(await done.exited, 0, done.notices());
      assert.deepEqual(
        done.lines.map((line) => {
          const rest = { ...line };
          delete rest.durationMs;
          return rest;
        }),
        [
          { type: "started", file: "orders", steps: 4 },
          {
            type: "step",
            index: 0,
            name: "the order is shown",
            tool: "expect",
            ok: true,
          },
          { type: "step", index: 1, tool: "type", ok: true },
          { type: "step", index: 2, name: "save", tool: "click", ok: true },
          { type: "step", index: 3, name: "saved", tool: "expect", ok: true },
          { type: "ended", ok: true, reason: "passed", exit: 0, ranSteps: 4 },
        ],
      );
      assert.equal((await tabs("/orders/")).length, 0);
      assert.equal(done.notices(), "");
    },
  );

  await t.test(
    "a step that fails: exit 2, what failed and where, and nothing of the page on stderr",
    async () => {
      const file = await write("wrong.json", {
        ...ORDER,
        steps: [
          ...ORDER.steps.slice(0, 3),
          {
            name: "the note is there",
            tool: "if",
            arguments: {
              condition: { selector: "#toast" },
              then: [
                {
                  name: "saved as written",
                  tool: "expect",
                  arguments: {
                    selector: "#toast",
                    textEquals: "Saved: something else",
                    timeoutMs: 200,
                  },
                },
              ],
            },
          },
          { name: "never reached", tool: "get_page_state" },
        ],
      });
      const done = run([file, "--param", "id=7"]);
      assert.equal(await done.exited, 2);
      const failed = done.lines.find(
        (line) => line.ok === false && line.type === "step",
      );
      assert.equal(failed.index, 3);
      assert.deepEqual(failed.failed, [
        {
          path: "steps[3].then[0]",
          name: "saved as written",
          tool: "expect",
          error:
            'expected the text of #toast to equal "Saved: something else"; it was "Saved: checked"',
          expected: {
            selector: "#toast",
            textEquals: "Saved: something else",
          },
          actual: { found: true, visible: true, text: "Saved: checked" },
        },
      ]);
      assert.deepEqual(done.lines.at(-1), {
        type: "ended",
        ok: false,
        reason: "failed",
        exit: 2,
        ranSteps: 4,
        failed: { path: "steps[3].then[0]", name: "saved as written" },
      });
      assert.equal(
        done.lines.some((line) => line.name === "never reached"),
        false,
      );
      assert.equal(done.notices(), "");
      assert.equal((await tabs("/orders/")).length, 0);
      // With --keep-tab the tab of a failed run stays, for a person.
      const kept = run([file, "--param", "id=8", "--keep-tab"]);
      assert.equal(await kept.exited, 2);
      const left = await tabs("/orders/8");
      assert.equal(left.length, 1);
      await manager.closeTarget(left[0].targetId);
      // And with --results a step's result is in its line.
      const full = run([file, "--param", "id=9", "--results"]);
      assert.equal(await full.exited, 2);
      assert.equal(
        full.lines.find((line) => line.index === 0).result.elapsedMs >= 0,
        true,
      );
    },
  );

  await t.test(
    "what is wrong with the file or its values: exit 1, before a tab is opened",
    async () => {
      const file = await write("orders.json", ORDER);
      asked.length = 0;
      for (const [words, pattern] of [
        [[file], /the file needs a value for id \(The order's number\)/],
        [
          [file, "--param", "id=4x"],
          /--param id does not match what the file asks/,
        ],
        [
          [file, "--param", "id=1", "--param", "colour=red"],
          /declares no parameter of that name/,
        ],
        [
          [file, "--param", "id=1", "--param", "id=2"],
          /--param id is given twice/,
        ],
        [[file, "--param", "id"], /--param takes name=value/],
        [
          [file, "--param", "id=1", "--timeout", "2d"],
          /--timeout takes seconds/,
        ],
        [
          [file, "--param", "id=1", "--timeout", "5", "--timeout", "6"],
          /--timeout is given more than once/,
        ],
        [["orders"], /no steps file is named orders/],
        [[path.join(workDir, "missing.json")], /could not be read \(ENOENT\)/],
        [[], /give one steps file/],
      ]) {
        const done = run(words);
        assert.equal(await done.exited, 1, words.join(" "));
        assert.match(done.notices(), pattern);
        assert.deepEqual(done.lines, [
          { type: "ended", ok: false, reason: "error", exit: 1 },
        ]);
      }
      const bad = await write("bad.json", {
        ...ORDER,
        steps: [
          ...ORDER.steps,
          { tool: "click", arguments: { selector: "#save", sometimes: true } },
          { tool: "record_video", arguments: { action: "start" } },
        ],
      });
      const refused = run([bad, "--param", "id=1"]);
      assert.equal(await refused.exited, 1);
      assert.match(
        refused.notices(),
        /steps\[5\]\.tool: a steps file's step cannot be "record_video"/,
      );
      const typo = await write("typo.json", {
        ...ORDER,
        steps: [
          ...ORDER.steps,
          { tool: "click", arguments: { selector: "#save", sometimes: true } },
        ],
      });
      const mistaken = run([typo, "--param", "id=1"]);
      assert.equal(await mistaken.exited, 1);
      assert.match(
        mistaken.notices(),
        /steps\[4\]\.arguments\.sometimes is not allowed/,
      );
      assert.deepEqual(asked, []);
      // --check says what the file asks for, and opens nothing.
      const checked = run([file, "--check"]);
      assert.equal(await checked.exited, 0);
      assert.deepEqual(checked.lines, [
        {
          type: "checked",
          file: "orders",
          steps: 4,
          params: [
            { name: "id", description: "The order's number", required: true },
            { name: "note", required: false },
          ],
        },
      ]);
      assert.deepEqual(asked, []);
    },
  );

  await t.test(
    "a name is a file of the home folder, and run ls lists them",
    async () => {
      const steps = path.join(workDir, "home", "steps");
      await mkdir(steps, { recursive: true, mode: 0o700 });
      await writeFile(path.join(steps, "orders.json"), JSON.stringify(ORDER));
      await writeFile(path.join(steps, "broken.json"), "{");
      const done = run(["orders", "--param", "id=5"]);
      assert.equal(await done.exited, 0, done.notices());
      assert.equal(done.lines[0].file, "orders");
      const listed = run(["ls"]);
      assert.equal(await listed.exited, 0);
      assert.deepEqual(
        listed.lines.map((line) => {
          const rest = { ...line };
          delete rest.file;
          return rest;
        }),
        [
          { type: "steps", name: "broken", unreadable: true },
          {
            type: "steps",
            name: "orders",
            params: [
              { name: "id", description: "The order's number", required: true },
              { name: "note", required: false },
            ],
          },
        ],
      );
      // Never a default, which is the file's own.
      assert.doesNotMatch(JSON.stringify(listed.lines), /checked/);
    },
  );

  await t.test(
    "a run that leaves its origins stops there, and types nothing into the other site",
    async () => {
      const steps = (link) => [
        { name: "leave", tool: "click", arguments: { selector: link } },
        { tool: "wait_for", arguments: { selector: "h1" } },
        {
          name: "type into it",
          tool: "type",
          arguments: { selector: "name=Note", text: "mine" },
        },
      ];
      for (const link of ["#away", "#signin"]) {
        const file = await write("leaving.json", {
          url: `${origin}/orders/1`,
          continueOnError: true,
          steps: steps(link),
        });
        const done = run([file]);
        assert.equal(await done.exited, 2, done.notices());
        const ended = done.lines.at(-1);
        assert.equal(ended.reason, "left-origins");
        assert.equal(ended.ok, false);
        assert.equal(
          done.lines.some((line) => line.name === "type into it"),
          false,
        );
        assert.equal(done.notices(), "");
      }
      // A load that ends on another site: nothing is read there, by a
      // handler either, and no step runs.
      const redirected = await write("redirected.json", {
        url: `${origin}/sign-in`,
        handlers: [
          {
            name: "note",
            items: "input",
            steps: [
              { tool: "type", arguments: { selector: "input", text: "mine" } },
            ],
          },
        ],
        steps: [{ name: "look", tool: "get_page_state" }],
      });
      const landed = run([redirected]);
      assert.equal(await landed.exited, 2, landed.notices());
      assert.deepEqual(
        landed.lines.map((line) => line.type),
        ["started", "ended"],
      );
      assert.equal(landed.lines.at(-1).reason, "left-origins");
      // A last step that leaves is not a pass, and the other site is not
      // photographed for the report.
      const last = await write("last.json", {
        url: `${origin}/orders/1`,
        steps: [
          { name: "look", tool: "get_page_state" },
          { name: "leave", tool: "click", arguments: { selector: "#away" } },
        ],
      });
      const folder = path.join(workDir, "left-report");
      const left = run([last, "--report", folder]);
      assert.equal(await left.exited, 2, left.notices());
      assert.equal(left.lines.at(-1).reason, "left-origins");
      assert.equal(left.lines.at(-1).ok, false);
      const page = await readFile(path.join(folder, "report.html"), "utf8");
      assert.equal(page.match(/<img /g).length, 1);
      // Nor is a last step that sets the leaving off for a moment later.
      const later = await write("later.json", {
        url: `${origin}/orders/1`,
        steps: [
          { name: "look", tool: "get_page_state" },
          {
            name: "leave soon",
            tool: "click",
            arguments: { selector: "#later" },
          },
        ],
      });
      const soon = run([later]);
      assert.equal(await soon.exited, 2, JSON.stringify(soon.lines));
      assert.equal(soon.lines.at(-1).reason, "left-origins");
      // Nor a run whose only step goes to a page that goes on elsewhere
      // a moment after it has loaded.
      const hop = await write("hop.json", {
        url: `${origin}/orders/1`,
        steps: [
          {
            name: "go",
            tool: "navigate",
            arguments: { url: `${origin}/soon-away` },
          },
        ],
      });
      const hopped = run([hop]);
      assert.equal(await hopped.exited, 2, JSON.stringify(hopped.lines));
      assert.equal(hopped.lines.at(-1).reason, "left-origins");
      // Nor does a repeat look at the page its pass left for: until is
      // not asked of the other site.
      askedElsewhere.length = 0;
      const loop = await write("loop.json", {
        url: `${origin}/orders/1`,
        steps: [
          {
            name: "leave in a loop",
            tool: "repeat",
            arguments: {
              max: 2,
              steps: [{ tool: "click", arguments: { selector: "#away" } }],
              until: {
                expression: "fetch('/asked-by-until').then(() => false)",
              },
            },
          },
        ],
      });
      const looped = run([loop]);
      assert.equal(await looped.exited, 2, JSON.stringify(looped.lines));
      assert.equal(looped.lines.at(-1).reason, "left-origins");
      // The click did take the tab there.
      assert.ok(askedElsewhere.includes("/"), askedElsewhere.join());
      assert.deepEqual(
        askedElsewhere.filter((url) => url.includes("asked-by-until")),
        [],
      );
      // Nor where the pass's last step sets the leaving off for a moment
      // later, so that it happens while until waits for the page; nor
      // does an if look there.
      for (const [name, check] of [
        [
          "loop-later.json",
          {
            tool: "repeat",
            arguments: {
              max: 2,
              steps: [{ tool: "click", arguments: { selector: "#later" } }],
              until: {
                expression: "fetch('/asked-by-until').then(() => false)",
              },
            },
          },
        ],
        [
          "if-later.json",
          {
            tool: "if",
            arguments: {
              condition: {
                expression: "fetch('/asked-by-until').then(() => false)",
              },
              then: [],
            },
          },
        ],
        // One that polls, which does not wait for the page first.
        [
          "if-polls.json",
          {
            tool: "if",
            arguments: {
              condition: {
                expression: "fetch('/asked-by-until').then(() => false)",
              },
              timeoutMs: 1500,
              then: [],
            },
          },
        ],
        // A step that reads, after waiting for the page.
        ["read-later.json", { tool: "read_text", arguments: {} }],
      ]) {
        askedElsewhere.length = 0;
        const delayed = run([
          await write(name, {
            url: `${origin}/orders/1`,
            // A handler that would act on the other site's page.
            handlers: [
              {
                name: "ping",
                items: "#ping",
                steps: [{ tool: "click", arguments: { selector: "#ping" } }],
              },
            ],
            steps: [
              ...(check.tool === "repeat"
                ? []
                : [{ tool: "click", arguments: { selector: "#later" } }]),
              { name: "then look", ...check },
            ],
          }),
          "--results",
        ]);
        assert.equal(
          await delayed.exited,
          2,
          name + " " + delayed.notices() + JSON.stringify(delayed.lines),
        );
        assert.equal(delayed.lines.at(-1).reason, "left-origins", name);
        assert.ok(askedElsewhere.includes("/"), name);
        assert.deepEqual(
          askedElsewhere.filter((url) => url.includes("asked-by-")),
          [],
          name,
        );
        // Nothing of the other site's page is in a step's result.
        assert.doesNotMatch(JSON.stringify(delayed.lines), /Elsewhere/, name);
      }
      // Unless the file says that the other origin is its own too.
      const file = await write("both.json", {
        url: `${origin}/orders/1`,
        origins: [otherOrigin],
        steps: steps("#away"),
      });
      const done = run([file]);
      assert.equal(await done.exited, 0, JSON.stringify(done.lines));
    },
  );

  await t.test(
    "--timeout ends a run with 124, a signal with 130, and a tab that is closed under it with 1",
    async () => {
      const slow = await write("slow.json", {
        url: `${origin}/orders/1`,
        steps: [
          { name: "first", tool: "get_page_state" },
          {
            name: "wait",
            tool: "wait_for",
            arguments: { selector: "#never", timeoutMs: 20000 },
          },
          { name: "after", tool: "get_page_state" },
        ],
      });
      const started = Date.now();
      const late = run([slow, "--timeout", "1"]);
      assert.equal(await late.exited, 124);
      assert.ok(Date.now() - started < 15_000);
      assert.equal(late.lines.at(-1).reason, "timeout");
      // The step that was under way did not fail: it did not finish.
      const cut = late.lines.find((line) => line.name === "wait");
      assert.equal(cut.interrupted, true);
      assert.equal(cut.failed, undefined);
      assert.equal(late.lines.at(-1).failed, undefined);
      assert.equal(late.lines.at(-1).ranSteps, 1);
      assert.equal(
        late.lines.some((line) => line.name === "after"),
        false,
      );
      assert.equal((await tabs("/orders/1")).length, 0);

      // Windows has no signal to give: kill() ends the process at once,
      // with nothing for the command to answer.
      if (process.platform !== "win32") {
        const stopped = run([slow]);
        await stopped.line("step");
        stopped.child.kill("SIGINT");
        assert.equal(await stopped.exited, 130);
        assert.equal(stopped.lines.at(-1).reason, "stopped");
        assert.equal((await tabs("/orders/1")).length, 0);
      }

      const closed = run([slow]);
      await closed.line("step");
      const [tab] = await tabs("/orders/1");
      await manager.closeTarget(tab.targetId);
      assert.equal(await closed.exited, 1);
      assert.deepEqual(
        { reason: closed.lines.at(-1).reason, ok: closed.lines.at(-1).ok },
        { reason: "tab", ok: false },
      );
    },
  );

  await t.test(
    "--report writes one page that needs nothing else, with what the page said escaped",
    async () => {
      const folder = path.join(workDir, "report");
      const file = await write("shown.json", {
        url: `${origin}/orders/\${id}`,
        params: { id: {} },
        steps: [
          {
            name: "the <order> is shown",
            tool: "expect",
            arguments: { selector: "h1" },
          },
          { tool: "get_page_state" },
          {
            name: "the page's own text",
            tool: "expect",
            arguments: {
              selector: "#secret",
              textEquals: "<i>other</i>",
              timeoutMs: 0,
            },
          },
        ],
      });
      const done = run([file, "--param", "id=<b>7</b>", "--report", folder]);
      assert.equal(await done.exited, 2, done.notices());
      const ended = done.lines.at(-1);
      assert.equal(ended.report, path.join(folder, "report.html"));
      assert.deepEqual((await readdir(folder)).sort(), [
        "report.html",
        "result.json",
      ]);
      const html = await readFile(ended.report, "utf8");
      // Its policy first, and nothing that fetches or runs.
      assert.match(
        html,
        /^<!doctype html>\n<html lang="en"><head>\n<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">/,
      );
      assert.doesNotMatch(html, /<script|<link|src="http|href=/i);
      // Names, values and the page's text are text there, not markup.
      assert.match(html, /the &lt;order&gt; is shown/);
      assert.match(html, /&lt;b&gt;7&lt;\/b&gt;/);
      assert.match(
        html,
        /&lt;b&gt;page&#39;s own &amp;amp; text&lt;\/b&gt;|&lt;b&gt;page&#39;s own &amp; text&lt;\/b&gt;/,
      );
      assert.doesNotMatch(html, /<b>7<\/b>|<i>other<\/i>|<b>page/);
      // A screenshot after each named step, and none for the one without.
      assert.equal(html.match(/<img /g).length, 2);
      assert.match(html, /src="data:image\/jpeg;base64,\/9j\//);
      const result = JSON.parse(
        await readFile(path.join(folder, "result.json"), "utf8"),
      );
      assert.equal(result.verdict.reason, "failed");
      assert.deepEqual(result.params, { id: "<b>7</b>" });
      assert.equal(result.result.steps.length, 3);
      // A folder that holds a report is not written over unasked, and one
      // with anything else in it never.
      const again = run([file, "--param", "id=7", "--report", folder]);
      assert.equal(await again.exited, 1);
      assert.match(
        again.notices(),
        /is there already; a report goes into a folder of its own, and --overwrite replaces an earlier report/,
      );
      const over = run([
        file,
        "--param",
        "id=7",
        "--report",
        folder,
        "--overwrite",
      ]);
      assert.equal(await over.exited, 2);
      // A link is not a folder of its own, with or without --overwrite.
      const link = path.join(workDir, "linked-report");
      // (A junction on Windows, which any account may make.)
      await symlink(folder, link, "junction");
      const linked = run([
        file,
        "--param",
        "id=7",
        "--report",
        link,
        "--overwrite",
      ]);
      assert.equal(await linked.exited, 1);
      assert.match(linked.notices(), /is not a folder of its own/);
      // Nor is a folder that is there already, even an empty one.
      const empty = path.join(workDir, "empty-report");
      await mkdir(empty);
      const taken = run([file, "--param", "id=7", "--report", empty]);
      assert.equal(await taken.exited, 1);
      assert.match(taken.notices(), /is there already/);
      // --overwrite replaces an earlier report, and nothing else: not an
      // empty folder, which may be another run's, nor one file of that
      // name, which is somebody's data.
      const again2 = run([
        file,
        "--param",
        "id=7",
        "--report",
        empty,
        "--overwrite",
      ]);
      assert.equal(await again2.exited, 1);
      assert.match(again2.notices(), /does not hold an earlier report/);
      await writeFile(path.join(empty, "result.json"), '{"mine":true}');
      const lone = run([
        file,
        "--param",
        "id=7",
        "--report",
        empty,
        "--overwrite",
      ]);
      assert.equal(await lone.exited, 1);
      assert.match(lone.notices(), /does not hold an earlier report/);
      assert.equal(
        await readFile(path.join(empty, "result.json"), "utf8"),
        '{"mine":true}',
      );
      await writeFile(path.join(folder, "notes.txt"), "mine");
      const mixed = run([
        file,
        "--param",
        "id=7",
        "--report",
        folder,
        "--overwrite",
      ]);
      assert.equal(await mixed.exited, 1);
      assert.match(mixed.notices(), /holds other files/);
      assert.equal(
        await readFile(path.join(folder, "notes.txt"), "utf8"),
        "mine",
      );
    },
  );

  await t.test("nothing of a run goes to the server's log", async () => {
    const log = await readFile(path.join(workDir, "server.log"), "utf8").catch(
      () => "",
    );
    assert.doesNotMatch(log, /orders|checked|Saved|127\.0\.0\.1:\d+\/orders/);
  });
});

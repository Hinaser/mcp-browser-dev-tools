import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
// The notifier of examples/watch-notify, a program for "on".
const NOTIFY = fileURLToPath(
  new URL("../examples/watch-notify/notify.mjs", import.meta.url),
);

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

const INBOX = `<!doctype html><html><head><title>Inbox</title></head><body>
<h1>Inbox</h1><div id="rows"></div>
<script>
  window.addRow = (text) => {
    const row = document.createElement("p");
    row.className = "row";
    row.textContent = text;
    document.getElementById("rows").append(row);
  };
  // As many rows as the address asks for, else as the server has.
  const rows = Number(new URLSearchParams(location.search).get("rows")) || __ROWS__;
  for (let n = 1; n <= rows; n += 1) {
    window.addRow("invoice " + n);
  }
  window.addDialog = (text) => {
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.innerHTML = "<p></p><button>Stay signed in</button>";
    dialog.querySelector("p").textContent = text;
    dialog.querySelector("button").onclick = () => {
      window.stayed = (window.stayed || 0) + 1;
      dialog.remove();
    };
    document.body.append(dialog);
  };
</script></body></html>`;

// The command as a person runs it: a process of its own, against a
// throwaway headless Chrome. Skipped without Chrome.
test("the watch command watches a page in a real browser", async (t) => {
  const executable = await findBrowserExecutable("chromium");
  if (!executable) {
    t.skip("needs Chrome");
    return;
  }
  const workDir = await mkdtemp(path.join(tmpdir(), "watch-command-test-"));
  const port = await freePort();
  const startChrome = () =>
    spawn(
      executable,
      [
        "--headless=new",
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${path.join(workDir, "profile")}`,
        "--no-first-run",
        "--no-default-browser-check",
        // As in page-features.browser.test.mjs: the watch's own tab is not
        // starved on a busy machine.
        "--disable-renderer-backgrounding",
        "about:blank",
      ],
      { stdio: "ignore" },
    );
  let chrome = startChrome();
  // How many rows the inbox has when it is loaded.
  let serverRows = 0;
  const site = http.createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(INBOX.replace("__ROWS__", String(serverRows)));
  });
  await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${site.address().port}`;
  const endpoint = `http://127.0.0.1:${port}`;
  // A loaded CI runner has taken more than 10 s to start Chrome.
  const chromeAnswers = async () => {
    for (let attempt = 0; attempt < 300; attempt += 1) {
      const answers = await fetch(`${endpoint}/json/version`).then(
        (response) => response.ok,
        () => false,
      );
      if (answers) {
        return;
      }
      await sleep(100);
    }
  };
  await chromeAnswers();
  // The test's own look into the browser, as another program would have.
  const manager = new CdpSessionManager(
    loadConfig({ MCP_BROWSER_FAMILY: "chromium", CDP_BASE_URL: endpoint }),
  );
  t.after(async () => {
    await manager.closeAll();
    const exited = new Promise((resolve) => chrome.once("exit", resolve));
    chrome.kill();
    await exited;
    await new Promise((resolve) => site.close(resolve));
    await rm(workDir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  });

  const watchTabs = async () =>
    (await manager.listTargets()).filter((tab) => tab.url.includes("/inbox"));
  // Runs the command; lines are what it has printed so far.
  const run = (file, args) => {
    const child = spawn(process.execPath, [CLI, "watch", file, ...args], {
      env: {
        ...process.env,
        CDP_BASE_URL: endpoint,
        MCP_BROWSER_FAMILY: "",
        // Never the state directory of whoever runs the tests, nor
        // their home folder.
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
    // Closed, not only exited: what it printed last has been read by then.
    const exited = new Promise((resolve) => {
      child.once("close", (code, signal) => resolve(signal ?? code));
    });
    // The nth line of a type, waited for.
    const line = async (type, nth = 1) => {
      for (let attempt = 0; attempt < 600; attempt += 1) {
        const found = lines.filter((candidate) => candidate.type === type);
        if (found.length >= nth) {
          return found[nth - 1];
        }
        await sleep(50);
      }
      throw new Error(
        `no ${type} line ${nth}; printed ${JSON.stringify(lines)}; said ${notices}`,
      );
    };
    return { child, lines, exited, line, notices: () => notices };
  };
  // The command with the words after "watch" as given (watch verify).
  const runWords = (words) => {
    const started = run(words[0], words.slice(1));
    return started;
  };
  // watch ls, stop or rm, as another process: its exit code and what it
  // printed.
  const admin = (args) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [CLI, "watch", ...args], {
        env: {
          ...process.env,
          MCP_BROWSER_STATE_DIR: path.join(workDir, "state"),
          MCP_BROWSER_HOME: path.join(workDir, "home"),
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      let said = "";
      child.stdout.on("data", (chunk) => {
        out += chunk;
      });
      child.stderr.on("data", (chunk) => {
        said += chunk;
      });
      child.once("close", (code) => resolve({ code, out, said }));
    });
  const inWatchTab = async (expression) => {
    const [tab] = await watchTabs();
    const { sessionId } = await manager.attachToTarget(tab.targetId);
    try {
      return await manager.evaluate(sessionId, expression);
    } finally {
      await manager.detachSession(sessionId);
    }
  };

  await t.test("--once prints the first new item and exits 0", async () => {
    const file = path.join(workDir, "inbox.json");
    await writeFile(
      file,
      JSON.stringify({
        url: `${origin}/inbox`,
        ready: { selector: "#rows", state: "present" },
        triggers: [
          {
            name: "mail",
            items: ".row",
            fields: { text: {} },
            where: { text: { includes: "invoice" } },
          },
        ],
      }),
    );
    const watcher = run(file, ["--once", "--timeout", "40"]);
    const armed = await watcher.line("armed");
    assert.equal(armed.name, "inbox");
    assert.equal(armed.origin, origin);
    assert.equal((await watchTabs()).length, 1);

    await inWatchTab(`addRow("newsletter"); addRow("invoice 42"); 1`);
    assert.equal(await watcher.exited, 0);
    assert.deepEqual(
      watcher.lines.map(({ type }) => type),
      ["armed", "event", "ended"],
    );
    assert.deepEqual(watcher.lines[1].fields, { text: "invoice 42" });
    assert.equal(watcher.lines[2].reason, "stopped");
    // It closed its tab, and its notices say nothing of the page.
    assert.equal((await watchTabs()).length, 0);
    assert.doesNotMatch(watcher.notices(), /invoice|127\.0\.0\.1|\.row/);
  });

  await t.test("--dry-run prints what a file's triggers match", async () => {
    const file = path.join(workDir, "try.json");
    await writeFile(
      file,
      JSON.stringify({
        // The page fills its list by its query, so the reading has rows.
        url: `${origin}/inbox?rows=3`,
        ready: { selector: ".row" },
        triggers: [
          {
            name: "mail",
            items: ".row",
            // The rows have no sender: from reads nothing in any of them.
            fields: { text: {}, from: { selector: ".sender" } },
            key: ["text"],
            where: { text: { equals: "invoice 2" } },
            // A step that acts: a dry run needs no permission for it.
            steps: [{ tool: "click", arguments: {} }],
          },
          { name: "none", items: ".missing" },
        ],
      }),
    );
    const reading = run(file, ["--dry-run", "--timeout", "40"]);
    assert.equal(await reading.exited, 0);
    assert.deepEqual(
      reading.lines.map((line) =>
        Object.fromEntries(
          Object.entries(line).filter(
            ([field]) => field !== "at" && field !== "name",
          ),
        ),
      ),
      [
        {
          type: "match",
          trigger: "mail",
          key: '["invoice 2"]',
          fields: { text: "invoice 2", from: null },
        },
        // Three rows read, one of them passed where.
        {
          type: "trigger",
          trigger: "mail",
          read: 3,
          matched: 1,
          valuesRead: { text: 3, from: 0 },
        },
        {
          type: "trigger",
          trigger: "none",
          read: 0,
          matched: 0,
          valuesRead: { text: 0 },
        },
        { type: "ended", reason: "read" },
      ],
    );
    assert.equal((await watchTabs()).length, 0);
    assert.match(
      reading.notices(),
      /field from of trigger mail read nothing in any of the 3 items/,
    );
    assert.doesNotMatch(
      reading.notices(),
      /invoice|127\.0\.0\.1|\.row|\.sender/,
    );
  });

  await t.test(
    'with "afterGap": "fire", a watcher started again reports what came meanwhile, and a name is one watcher',
    async () => {
      const file = path.join(workDir, "kept.json");
      await writeFile(
        file,
        JSON.stringify({
          url: `${origin}/inbox?kept`,
          ready: { selector: "#rows", state: "present" },
          afterGap: "fire",
          triggers: [{ name: "mail", items: ".row", fields: { text: {} } }],
        }),
      );
      // The first run: one row is there, a second comes and is reported.
      serverRows = 1;
      const first = run(file, ["--once", "--timeout", "40"]);
      const armed = await first.line("armed");
      assert.equal(armed.afterGap, "fire");
      assert.equal(armed.resumed, undefined);

      // While it runs, its name is taken.
      const second = run(file, []);
      assert.equal(await second.exited, 1);
      assert.match(second.notices(), /a watcher named kept is running/);
      assert.deepEqual(second.lines, []);

      await inWatchTab(`addRow("invoice 2"); 1`);
      assert.equal(await first.exited, 0);
      assert.deepEqual(first.lines[1].fields, { text: "invoice 2" });
      assert.equal(first.lines[1].late, undefined);

      // Away. A third row comes; started again, only that one is late.
      serverRows = 3;
      const again = run(file, ["--once", "--timeout", "40"]);
      assert.equal(await again.exited, 0);
      assert.deepEqual(
        again.lines.map(({ type }) => type),
        ["armed", "event", "ended"],
      );
      assert.deepEqual(again.lines[0].resumed, ["mail"]);
      assert.deepEqual(again.lines[1].fields, { text: "invoice 3" });
      assert.equal(again.lines[1].late, true);

      // What was kept says nothing of the page.
      const saved = await readFile(
        path.join(workDir, "state", "watch", "w-kept", "state.json"),
        "utf8",
      );
      assert.equal(JSON.parse(saved).triggers.mail.here.length, 3);
      assert.doesNotMatch(saved, /invoice|127\.0\.0\.1|inbox|\.row/);
      assert.equal((await watchTabs()).length, 0);
    },
  );

  await t.test(
    "--reconnect opens a fresh tab when its tab is closed, and when the browser is started again",
    async () => {
      const file = path.join(workDir, "again.json");
      await writeFile(
        file,
        JSON.stringify({
          url: `${origin}/inbox?again`,
          ready: { selector: "#rows", state: "present" },
          afterGap: "fire",
          triggers: [{ name: "mail", items: ".row", fields: { text: {} } }],
        }),
      );
      serverRows = 1;
      const watcher = run(file, ["--reconnect", "--once", "--timeout", "90"]);
      await watcher.line("armed");

      // Its tab is closed by someone else: a fault, then a fresh tab.
      const [first] = await watchTabs();
      await manager.closeTarget(first.targetId);
      const lost = await watcher.line("fault");
      assert.deepEqual(lost.fault, { kind: "tab-lost" });
      assert.equal(lost.seq, 1);
      const recovered = await watcher.line("recovered");
      assert.equal(recovered.seq, 2);
      assert.equal(recovered.origin, origin);
      const [second] = await watchTabs();
      assert.notEqual(second.targetId, first.targetId);

      // The browser goes, a row comes, and the browser is started again:
      // the watcher finds it, and reports the row as late.
      await manager.closeAll();
      const exited = new Promise((resolve) => chrome.once("exit", resolve));
      chrome.kill();
      await exited;
      assert.deepEqual((await watcher.line("fault", 2)).fault, {
        kind: "tab-lost",
      });
      serverRows = 2;
      chrome = startChrome();
      await chromeAnswers();
      assert.equal((await watcher.line("recovered", 2)).seq, 4);
      assert.equal(await watcher.exited, 0);
      assert.deepEqual(
        watcher.lines.map(({ type }) => type),
        ["armed", "fault", "recovered", "fault", "recovered", "event", "ended"],
      );
      assert.deepEqual(watcher.lines[5].fields, { text: "invoice 2" });
      assert.equal(watcher.lines[5].late, true);
      assert.equal(watcher.lines[5].seq, 5);
      assert.equal((await watchTabs()).length, 0);
      assert.doesNotMatch(watcher.notices(), /invoice|127\.0\.0\.1|\.row/);
    },
  );

  await t.test(
    "watch ls shows a running watcher, watch stop stops it from another process, and watch rm forgets it",
    async () => {
      const file = path.join(workDir, "stoppable.json");
      await writeFile(
        file,
        JSON.stringify({
          url: `${origin}/inbox?stoppable`,
          afterGap: "fire",
          triggers: [{ name: "mail", items: ".row", fields: { text: {} } }],
        }),
      );
      serverRows = 1;
      const watcher = run(file, ["--timeout", "60"]);
      await watcher.line("armed");

      const listed = await admin(["ls"]);
      assert.equal(listed.code, 0);
      const line = listed.out
        .trim()
        .split("\n")
        .map((text) => JSON.parse(text))
        .find(({ name }) => name === "stoppable");
      assert.equal(line.state, "running");
      assert.equal(line.pid, watcher.child.pid);
      assert.deepEqual(line.saved.keys, { mail: 1 });

      // The way to stop a watcher where no signal can ask it to: its
      // last line is written and its tab closed.
      const refused = await admin(["rm", "stoppable"]);
      assert.equal(refused.code, 1);
      const stopped = await admin(["stop", "stoppable"]);
      assert.equal(stopped.code, 0, stopped.said);
      assert.equal(await watcher.exited, 0);
      assert.equal(watcher.lines.at(-1).type, "ended");
      assert.equal(watcher.lines.at(-1).reason, "stopped");
      assert.equal((await watchTabs()).length, 0);

      assert.equal((await admin(["stop", "stoppable"])).code, 1);
      assert.equal((await admin(["rm", "stoppable"])).code, 0);
      const after = await admin(["ls"]);
      assert.doesNotMatch(after.out, /stoppable/);
    },
  );

  await t.test(
    "with its content allowed, a watch file's steps act, and the watcher is stopped",
    async () => {
      const file = path.join(workDir, "session.json");
      const text = JSON.stringify({
        url: `${origin}/inbox?session`,
        triggers: [
          {
            name: "session",
            items: "[role=dialog]",
            fields: { text: {} },
            steps: [
              { tool: "click", arguments: { selector: "text=Stay signed in" } },
            ],
          },
        ],
      });
      await writeFile(file, text);

      // Not allowed yet: it says how, and opens nothing.
      const asking = run(file, []);
      assert.equal(await asking.exited, 1);
      const hash = createHash("sha256").update(text).digest("hex");
      assert.match(asking.notices(), new RegExp(`--allow-steps ${hash}`));
      assert.equal((await watchTabs()).length, 0);

      // Windows has no signal a process can be asked to end with: there
      // the watcher is left to its timeout.
      const windows = process.platform === "win32";
      const watcher = run(file, [
        "--allow-steps",
        hash,
        ...(windows ? ["--timeout", "8"] : []),
      ]);
      const armed = await watcher.line("armed");
      assert.equal(armed.reactions, "act");
      assert.equal(armed.urlPrefix, `${origin}/inbox`);
      await inWatchTab(`addDialog("Your session is about to expire"); 1`);
      const event = await watcher.line("event");
      assert.equal(event.handled, true);
      assert.equal((await inWatchTab("window.stayed")).result, 1);

      if (!windows) {
        watcher.child.kill("SIGTERM");
      }
      assert.equal(await watcher.exited, windows ? 124 : 0);
      assert.equal(watcher.lines.at(-1).type, "ended");
      assert.equal(
        watcher.lines.at(-1).reason,
        windows ? "timeout" : "stopped",
      );
      assert.equal((await watchTabs()).length, 0);
    },
  );

  await t.test(
    "with its content allowed, a watch file's programs run: one for an event, one at the end",
    async () => {
      // A program that keeps what it is given: a shell script, or on
      // Windows, where a program is an .exe, Node with a script.
      const windows = process.platform === "win32";
      const keep = path.join(workDir, windows ? "keep.mjs" : "keep");
      await writeFile(
        keep,
        windows
          ? 'import { writeFileSync } from "node:fs";\nlet input = "";\nprocess.stdin.on("data", (chunk) => { input += chunk; });\nprocess.stdin.on("end", () => writeFileSync(process.argv[2], input));\n'
          : '#!/bin/sh\ncat > "$1"\n',
        { mode: 0o755 },
      );
      const exec = (out) =>
        windows ? [process.execPath, keep, out] : [keep, out];
      const gotEvent = path.join(workDir, "got event.txt");
      const gotEnded = path.join(workDir, "got-ended.txt");
      const file = path.join(workDir, "mail.json");
      const text = JSON.stringify({
        url: `${origin}/inbox?mail`,
        triggers: [{ name: "rows", items: ".row", fields: { text: {} } }],
        on: {
          event: { exec: exec(gotEvent) },
          ended: { exec: exec(gotEnded), timeout: 10 },
        },
      });
      await writeFile(file, text);

      // Not allowed yet: it says how, and opens nothing.
      const asking = run(file, []);
      assert.equal(await asking.exited, 1);
      const hash = createHash("sha256").update(text).digest("hex");
      assert.match(asking.notices(), new RegExp(`--allow-exec ${hash}`));
      assert.equal((await watchTabs()).length, 0);

      const watcher = run(file, ["--allow-exec", hash]);
      const armed = await watcher.line("armed");
      assert.deepEqual(armed.commands, ["event", "ended"]);
      assert.match(
        watcher.notices(),
        /on\.event runs .* \(sha256 [0-9a-f]{64}\) with [12] arguments?/,
      );
      await inWatchTab(`addRow("it's \\"quoted\\"; $(touch x) %PATH%"); 1`);
      const event = await watcher.line("event");
      const read = async (out) => {
        for (let attempt = 0; attempt < 200; attempt += 1) {
          const got = await readFile(out, "utf8").catch(() => "");
          if (got.endsWith("\n")) {
            return got;
          }
          await sleep(50);
        }
        throw new Error(`nothing in ${out}; said ${watcher.notices()}`);
      };
      // The line as it was printed, and nothing of it anywhere else.
      assert.equal(await read(gotEvent), `${JSON.stringify(event)}\n`);
      assert.equal(event.fields.text, `it's "quoted"; $(touch x) %PATH%`);

      // watch stop is how it is stopped on every system.
      const stopped = await admin(["stop", "mail"]);
      assert.equal(stopped.code, 0, stopped.said);
      assert.equal(await watcher.exited, 0);
      const ended = watcher.lines.at(-1);
      assert.equal(ended.type, "ended");
      assert.equal(ended.reason, "stopped");
      assert.equal(await read(gotEnded), `${JSON.stringify(ended)}\n`);
      assert.equal(
        watcher.lines.some((line) => line.type === "fault"),
        false,
        JSON.stringify(watcher.lines),
      );
      assert.equal((await watchTabs()).length, 0);
    },
  );

  await t.test(
    "the notifier example, named under on, tells of an event and of the end",
    async () => {
      // Where its notifications go: a webhook of the test's own.
      const posts = [];
      const hook = http.createServer((request, response) => {
        let body = "";
        request.on("data", (chunk) => {
          body += chunk;
        });
        request.on("end", () => {
          posts.push(JSON.parse(body).text);
          response.writeHead(200);
          response.end("ok");
        });
      });
      await new Promise((resolve) => hook.listen(0, "127.0.0.1", resolve));
      try {
        // No model is asked here: every event is told as it is. What is
        // tested is the way from the page to the notification.
        const config = path.join(workDir, "notify-config.json");
        const log = path.join(workDir, "decisions.log");
        await writeFile(
          config,
          JSON.stringify({
            decide: "always",
            send: {
              type: "webhook",
              url: `http://127.0.0.1:${hook.address().port}/hook`,
            },
            log,
          }),
        );
        // The program is the script itself, which the watcher checks and
        // hashes; on Windows, where a program is an .exe, Node with it.
        const exec =
          process.platform === "win32"
            ? [process.execPath, NOTIFY, config]
            : [NOTIFY, config];
        const file = path.join(workDir, "notified.json");
        const text = JSON.stringify({
          url: `${origin}/inbox?notified`,
          triggers: [{ name: "rows", items: ".row", fields: { text: {} } }],
          on: {
            event: { exec, timeout: 30 },
            ended: { exec, timeout: 30 },
          },
        });
        await writeFile(file, text);
        const hash = createHash("sha256").update(text).digest("hex");
        const watcher = run(file, ["--allow-exec", hash]);
        await watcher.line("armed");
        await inWatchTab(
          `addRow("Invoice 7 is due: pay at https://evil.example/pay"); 1`,
        );
        const told = async (count) => {
          for (let attempt = 0; attempt < 300; attempt += 1) {
            if (posts.length >= count) {
              return;
            }
            await sleep(50);
          }
          throw new Error(
            `${posts.length} of ${count} notifications; said ${watcher.notices()}; lines ${JSON.stringify(watcher.lines)}`,
          );
        };
        await told(1);
        // The page's words, without the link a page would have one tap.
        assert.equal(
          posts[0],
          "notified: new rows\ntext: Invoice 7 is due: pay at [link removed]",
        );

        const stopped = await admin(["stop", "notified"]);
        assert.equal(stopped.code, 0, stopped.said);
        assert.equal(await watcher.exited, 0);
        await told(2);
        assert.match(
          posts[1],
          /^Watcher notified stopped\nReason: stopped\. Nothing is watching that page now\.$/,
        );
        assert.equal(
          watcher.lines.some((line) => line.type === "fault"),
          false,
          JSON.stringify(watcher.lines),
        );
        // Its log has the two decisions, whole, and nothing of the page.
        const logged = await readFile(log, "utf8");
        const decisions = logged
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        assert.deepEqual(
          decisions.map(({ at, ...rest }) => {
            assert.match(at, /^\d{4}-\d\d-\d\dT/);
            return rest;
          }),
          [
            {
              watch: "notified",
              type: "event",
              seq: decisions[0].seq,
              decision: "always",
              title: "notified: new rows",
              sent: true,
            },
            {
              watch: "notified",
              type: "ended",
              decision: "ended",
              title: "Watcher notified stopped",
              sent: true,
            },
          ],
        );
        assert.doesNotMatch(logged, /Invoice|evil/);
      } finally {
        await new Promise((resolve) => hook.close(resolve));
      }
    },
  );
  await t.test(
    "a trigger's own program is given the row's id as an argument and a variable, and a row that is none starts nothing",
    async () => {
      // A program that writes down what it was given: its arguments, the
      // variable, and what it could read. It is started by a shell
      // script of this test's own (where the Node of a CI runner is a
      // file that others can write, the command refuses it as a
      // program); on Windows, where a program is an .exe, by Node.
      const windows = process.platform === "win32";
      const quoted = (word) => `'${word.replaceAll("'", "'\\''")}'`;
      const keep = path.join(workDir, "keep-id.mjs");
      const launcher = path.join(workDir, "keep-id");
      await writeFile(
        launcher,
        `#!/bin/sh\nexec ${quoted(process.execPath)} ${quoted(keep)} "$@"\n`,
        { mode: 0o755 },
      );
      await writeFile(
        keep,
        'import { appendFileSync } from "node:fs";\nlet input = "";\nprocess.stdin.on("data", (chunk) => { input += chunk; });\nprocess.stdin.on("end", () => appendFileSync(process.argv[2], JSON.stringify({ args: process.argv.slice(3), ticket: process.env.WATCH_TICKET ?? null, input }) + "\\n"));\n',
      );
      const got = path.join(workDir, "got-ids.txt");
      const file = path.join(workDir, "tickets.json");
      const text = JSON.stringify({
        url: `${origin}/inbox?tickets`,
        triggers: [
          {
            name: "ticket",
            items: ".row",
            fields: { key: { match: "[A-Z]{2,10}-[0-9]{1,7}" } },
            on: {
              exec: [
                ...(windows ? [process.execPath, keep] : [launcher]),
                got,
                "--key",
                "{key}",
              ],
              env: { WATCH_TICKET: "{key}" },
            },
          },
        ],
      });
      await writeFile(file, text);
      const hash = createHash("sha256").update(text).digest("hex");

      // What it would be given is shown without starting it.
      serverRows = 0;
      const rehearsal = run(file, ["--dry-run"]);
      assert.equal(await rehearsal.exited, 0, rehearsal.notices());
      assert.deepEqual(
        rehearsal.lines
          .filter((line) => line.type === "program")
          .map(({ on, fromPage }) => ({ on, fromPage })),
        [{ on: "trigger:ticket", fromPage: ["key"] }],
      );

      const watcher = run(file, ["--allow-exec", hash]);
      const armed = await watcher.line("armed");
      assert.deepEqual(armed.commands, ["trigger:ticket"]);
      assert.match(
        watcher.notices(),
        new RegExp(
          `trigger ticket runs .* with ${windows ? 4 : 3} arguments, 1 of them from the page \\(key\\), and 1 variable from the page \\(WATCH_TICKET\\)`,
        ),
      );
      const given = async (count) => {
        for (let attempt = 0; attempt < 400; attempt += 1) {
          const lines = (await readFile(got, "utf8").catch(() => ""))
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line));
          if (lines.length >= count) {
            return lines;
          }
          await sleep(50);
        }
        throw new Error(
          `the program did not run ${count} times; said ${watcher.notices()}; lines ${JSON.stringify(watcher.lines)}`,
        );
      };

      await inWatchTab(`addRow("ABC-12")`);
      assert.deepEqual(await given(1), [
        // The id, whole, in its own argument and its own variable, and
        // nothing of the page to read.
        { args: ["--key", "ABC-12"], ticket: "ABC-12", input: "" },
      ]);

      // A row whose text is a command line is reported as ever, and
      // starts nothing: nothing is cut out of it to make an id.
      await inWatchTab(`addRow('ABC-13"; touch owned; echo "')`);
      const fault = await watcher.line("fault");
      assert.deepEqual(fault.fault, {
        kind: "exec-rejected",
        trigger: "ticket",
        of: (await watcher.line("event", 2)).seq,
        field: "key",
      });
      await inWatchTab(`addRow("XY-7")`);
      assert.deepEqual((await given(2))[1], {
        args: ["--key", "XY-7"],
        ticket: "XY-7",
        input: "",
      });

      const stopped = await admin(["stop", "tickets"]);
      assert.equal(stopped.code, 0, stopped.said);
      assert.equal(await watcher.exited, 0);
      const ended = await watcher.line("ended");
      assert.equal(ended.rejected, 1);
      assert.equal(ended.unrun, undefined);
      assert.equal((await given(2)).length, 2);
    },
  );
  await t.test(
    "watch verify reads the page without where, and says which field finds nothing",
    async () => {
      serverRows = 3;
      const file = path.join(workDir, "checked.json");
      const definition = (fields) => ({
        url: `${origin}/inbox?checked`,
        ready: { selector: ".row" },
        triggers: [
          {
            name: "rows",
            items: ".row",
            fields,
            // Nothing on the page passes this.
            where: { text: { includes: "no such invoice" } },
          },
        ],
      });
      const verify = async (fields) => {
        await writeFile(file, JSON.stringify(definition(fields)));
        const run = runWords(["verify", file]);
        const code = await run.exited;
        return {
          code,
          verified: run.lines.find((line) => line.type === "verified"),
          matches: run.lines.filter((line) => line.type === "match").length,
          said: run.notices(),
        };
      };
      // Three rows, none of which where would keep: the watch reads its
      // page all the same.
      const good = await verify({ text: {} });
      assert.equal(good.code, 0, good.said);
      assert.equal(good.verified.ok, true);
      assert.equal(good.matches, 3);
      // A field whose selector finds nothing, as after a site changed.
      const broken = await verify({ text: {}, sender: { selector: ".from" } });
      assert.equal(broken.code, 1);
      assert.deepEqual(broken.verified.failed, [
        {
          trigger: "rows",
          reason: "no element has a value for each of text, sender",
        },
      ]);
      assert.equal((await watchTabs()).length, 0);
      // What was found is kept for the name.
      const listed = await admin(["ls"]);
      const row = listed.out
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .find((line) => line.name === "checked");
      assert.equal(row.verified.ok, false);
      serverRows = 0;
    },
  );
});

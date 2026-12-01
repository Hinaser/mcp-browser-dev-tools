import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import test from "node:test";

import { runWatchCommand } from "./watch-command.mjs";
import { item, tab } from "./watch-test-support.mjs";
import { WatchRegistry } from "./watches.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Lines without what differs from run to run.
const bare = (lines, drop = []) =>
  lines.map((line) =>
    Object.fromEntries(
      Object.entries(line).filter(
        ([field]) => !["at", "name", ...drop].includes(field),
      ),
    ),
  );

// Short times, and no look unless the page says so.
const QUICK = {
  minGapMs: 5,
  heartbeatMs: 60_000,
  pollMs: 20,
  signalRenewMs: 60_000,
  aliveCheckMs: 20,
  pullMs: 40,
  flushMs: 200,
};

const rows = {
  url: "https://example.com/inbox",
  triggers: [{ name: "rows", items: ".row" }],
};
const dismissing = {
  url: "https://example.com/inbox",
  triggers: [
    {
      name: "banner",
      items: ".banner",
      steps: [{ tool: "click", arguments: { selector: "text=Dismiss" } }],
    },
    { name: "rows", items: ".row" },
  ],
};

// Where the command writes: the lines it took, and a reader that can
// stall or go away.
function reader() {
  const state = { lines: [], held: [], stalled: false, broken: false };
  const stream = new Writable({
    write(chunk, encoding, callback) {
      if (state.broken) {
        callback(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
        return;
      }
      const take = () => {
        state.lines.push(JSON.parse(chunk.toString()));
        callback();
      };
      if (state.stalled) {
        state.held.push(take);
      } else {
        take();
      }
    },
  });
  // A real pipe that fails reports it as an error on the stream.
  stream.on("error", () => {});
  return {
    stream,
    state,
    types: () => state.lines.map((line) => line.type),
    resume() {
      state.stalled = false;
      for (const take of state.held.splice(0)) {
        take();
      }
    },
  };
}

// One run of the command against a fake tab. signal() sends it a signal
// as the terminal would.
async function start(t, definition, options = {}, extra = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), "watch-command-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, extra.fileName ?? "inbox.json");
  const text =
    typeof definition === "string" ? definition : JSON.stringify(definition);
  await writeFile(file, text);
  const present = [];
  const adapter = extra.adapter ?? tab(() => present);
  adapter.click ??= async () => ({ found: true, clicked: true });
  adapter.actInBackground ??= async () => true;
  adapter.closeAll ??= async () => {};
  const out = reader();
  const notices = [];
  let signal = () => {};
  const exits = [];
  const configs = [];
  const done = runWatchCommand({
    positional: extra.positional ?? [file],
    options,
    env: extra.env ?? {},
    output: out.stream,
    errorOutput: extra.errorOutput ?? {
      write: (line) => notices.push(line),
    },
    createAdapter: (config) => {
      configs.push(config);
      return adapter;
    },
    onSignal: (listener) => {
      signal = listener;
      return () => {
        signal = () => {};
      };
    },
    exitNow: (code) => exits.push(code),
    limits: { ...QUICK, ...extra.limits },
    ...(extra.Registry ? { Registry: extra.Registry } : {}),
  });
  return {
    adapter,
    present,
    out,
    notices,
    exits,
    configs,
    done,
    file,
    hash: createHash("sha256").update(text).digest("hex"),
    signal: (name = "SIGINT") => signal(name),
    change: async () => {
      adapter.signal();
      await sleep(40);
    },
  };
}

test("watch prints what happens as JSON lines until it is stopped", async (t) => {
  const run = await start(t, rows);
  await sleep(30);
  assert.deepEqual(run.adapter.opened, [
    { url: "about:blank", browserFamily: null, background: true },
  ]);
  // With no family named, it is Chrome's.
  assert.equal(run.configs[0].browserFamily, "chromium");

  run.present.push(item("e1", { text: "invoice 42" }));
  await run.change();
  run.present.push(item("e2", { text: "invoice 43" }));
  await run.change();
  run.signal("SIGTERM");
  assert.equal(await run.done, 0);

  assert.deepEqual(run.out.types(), ["armed", "event", "event", "ended"]);
  const [armed, first, second, ended] = run.out.state.lines;
  assert.deepEqual(
    { ...armed, at: typeof armed.at },
    {
      type: "armed",
      name: "inbox",
      at: "string",
      origin: "https://example.com",
    },
  );
  assert.deepEqual(
    { ...first, at: typeof first.at },
    {
      type: "event",
      name: "inbox",
      at: "string",
      seq: 1,
      trigger: "rows",
      fields: { text: "invoice 42" },
    },
  );
  assert.equal(second.seq, 2);
  assert.deepEqual(
    { ...ended, at: typeof ended.at },
    { type: "ended", name: "inbox", at: "string", reason: "stopped" },
  );
  // Its tab is closed, and the notices say nothing of the page.
  assert.deepEqual(run.adapter.closed, ["own-1"]);
  assert.deepEqual(run.notices, [
    "watch inbox: opening its tab\n",
    "watch inbox: ended (stopped)\n",
  ]);
});

test("watch refuses a file or a command line it cannot use, before a tab is opened", async (t) => {
  const refused = async (definition, options, extra, pattern) => {
    const run = await start(t, definition, options, extra);
    assert.equal(await run.done, 1);
    assert.match(run.notices.join(""), pattern);
    assert.deepEqual(run.out.state.lines, []);
    assert.deepEqual(run.adapter.opened, []);
    return run;
  };
  await refused("{ not json", {}, {}, /the watch file is not JSON/);
  await refused("[]", {}, {}, /must hold a JSON object/);
  await refused(
    { ...rows, name: "x" },
    {},
    {},
    /a field it does not take: "name"/,
  );
  await refused(
    { ...rows, padding: "x".repeat(70_000) },
    {},
    {},
    /larger than 64 KB/,
  );
  await refused(rows, {}, { fileName: "My Inbox.json" }, /give --name/);
  await refused(rows, { name: "Inbox!" }, {}, /--name must be 1 to 40/);
  await refused(rows, { frob: true }, {}, /watch does not take --frob/);
  await refused(rows, { timeout: "soon" }, {}, /--timeout takes seconds/);
  await refused(rows, { timeout: "25h" }, {}, /at most 24h/);
  await refused(rows, { heartbeat: "0" }, {}, /--heartbeat takes seconds/);
  await refused(rows, {}, { positional: [] }, /give one watch file/);
  await refused(
    rows,
    {},
    { positional: ["/nonexistent/watch.json"] },
    /could not be read \(ENOENT\)/,
  );
  await refused(
    rows,
    {},
    { env: { MCP_BROWSER_FAMILY: "firefox" } },
    /watch needs Chrome or Edge/,
  );
  // What the registry checks for every caller: no script, a url that is
  // a web page.
  await refused(
    { ...rows, ready: { expression: "fetch('https://evil.example')" } },
    {},
    {},
    /arguments\.ready/,
  );
  await refused(
    { ...rows, url: "file:///etc/passwd" },
    {},
    {},
    /http: or https:/,
  );
  await refused(
    { ...rows, readyTimeoutMs: 600_000 },
    {},
    {},
    /readyTimeoutMs must be a whole number from 1 to 60000/,
  );
});

test("watch acts only on a file whose content was allowed by its hash", async (t) => {
  // Not allowed: it says what to read and how to allow it.
  const asked = await start(t, dismissing);
  assert.equal(await asked.done, 1);
  assert.match(
    asked.notices.join(""),
    new RegExp(`steps that act on the page.*--allow-steps ${asked.hash}`),
  );
  assert.deepEqual(asked.adapter.opened, []);

  // Allowed with another content's hash: the file was changed since.
  const stale = await start(t, dismissing, {
    "allow-steps": "0".repeat(64),
  });
  assert.equal(await stale.done, 1);
  assert.match(
    stale.notices.join(""),
    /SHA-256 of the watch file as it is now/,
  );
  assert.deepEqual(stale.adapter.opened, []);

  // Given without a hash at all.
  const bare = await start(t, dismissing, { "allow-steps": true });
  assert.equal(await bare.done, 1);
  assert.deepEqual(bare.adapter.opened, []);

  // Allowed: it is armed as a watch that acts, pinned to its page.
  const probe = await start(t, dismissing);
  await probe.done;
  const run = await start(t, dismissing, { "allow-steps": probe.hash });
  const clicked = [];
  run.adapter.click = async (sessionId, target) => {
    clicked.push(target);
    return { found: true, clicked: true };
  };
  const background = [];
  run.adapter.actInBackground = async (sessionId, options) => {
    background.push(options.pin);
    return true;
  };
  await sleep(30);
  assert.deepEqual(background, [
    { origin: "https://example.com", urlPrefix: "https://example.com/inbox" },
  ]);
  const banner = item("e1", { text: "We use cookies" });
  run.adapter.readTriggers = async (sessionId, triggers) => ({
    documentId: run.adapter.documentId,
    origin: run.adapter.origin,
    triggers: triggers.map(({ name }) => ({
      name,
      invalid: 0,
      items: name === "banner" ? [banner] : [],
    })),
  });
  await run.change();
  run.signal();
  assert.equal(await run.done, 0);
  assert.deepEqual(clicked, ["ref=e1 >> text=Dismiss"]);
  const [armed, event] = run.out.state.lines;
  assert.equal(armed.reactions, "act");
  assert.equal(armed.urlPrefix, "https://example.com/inbox");
  assert.equal(event.handled, true);
});

test("--once ends at the first item reported, not at one that was only acted on", async (t) => {
  const probe = await start(t, dismissing);
  await probe.done;
  const run = await start(t, dismissing, {
    once: true,
    "allow-steps": probe.hash,
  });
  await sleep(30);
  let reading = { banner: [item("b1")], rows: [] };
  run.adapter.readTriggers = async (sessionId, triggers) => ({
    documentId: run.adapter.documentId,
    origin: run.adapter.origin,
    triggers: triggers.map(({ name }) => ({
      name,
      invalid: 0,
      items: reading[name],
    })),
  });
  await run.change();
  // The banner was dismissed and told; the wait goes on.
  assert.deepEqual(run.out.types(), ["armed", "event"]);
  assert.equal(run.out.state.lines[1].handled, true);

  reading = { banner: [item("b1")], rows: [item("r1"), item("r2")] };
  await run.change();
  assert.equal(await run.done, 0);
  // The first row ends it; the second, queued behind it, is not printed.
  assert.deepEqual(run.out.types(), ["armed", "event", "event", "ended"]);
  assert.equal(run.out.state.lines[2].trigger, "rows");
  assert.equal(run.out.state.lines[3].reason, "stopped");
  assert.deepEqual(run.adapter.closed, ["own-1"]);
});

test("the word after a flag is the file, not the flag's value", async (t) => {
  const first = await start(t, rows);
  await sleep(30);
  first.signal();
  await first.done;
  const run = await start(
    t,
    rows,
    { once: first.file, verbose: true },
    { positional: [] },
  );
  await sleep(30);
  run.present.push(item("e1"));
  await run.change();
  assert.equal(await run.done, 0);
  assert.deepEqual(run.out.types(), ["armed", "event", "ended"]);
});

test("--timeout ends the watch with 124, also while it is still being armed", async (t) => {
  const quiet = await start(t, rows, { timeout: "1" });
  assert.equal(await quiet.done, 124);
  assert.deepEqual(quiet.out.types(), ["armed", "ended"]);
  assert.equal(quiet.out.state.lines[1].reason, "timeout");
  assert.deepEqual(quiet.adapter.closed, ["own-1"]);

  // A page that never loads.
  const adapter = tab(() => []);
  adapter.navigate = () => new Promise(() => {});
  const stuck = await start(t, rows, { timeout: "1s" }, { adapter });
  assert.equal(await stuck.done, 124);
  assert.deepEqual(stuck.out.types(), ["ended"]);
  assert.equal(stuck.out.state.lines[0].reason, "timeout");
  assert.deepEqual(adapter.closed, ["own-1"]);
});

test("a signal while the watch is being armed stops it, and a second one exits at once", async (t) => {
  const adapter = tab(() => []);
  let release;
  adapter.navigate = () =>
    new Promise((resolve) => {
      release = resolve;
    });
  const run = await start(t, rows, {}, { adapter });
  await sleep(30);
  run.signal("SIGINT");
  run.signal("SIGINT");
  assert.deepEqual(run.exits, [130]);
  run.signal("SIGTERM");
  assert.deepEqual(run.exits, [130, 143]);
  assert.equal(await run.done, 0);
  release?.({ url: "https://example.com/inbox" });
  assert.deepEqual(run.out.types(), ["ended"]);
  assert.equal(run.out.state.lines[0].reason, "stopped");
  assert.deepEqual(adapter.closed, ["own-1"]);
});

test("a watch that ends by itself ends the command with 3", async (t) => {
  const run = await start(t, rows);
  await sleep(30);
  // Its tab is closed in the browser.
  run.adapter.listSessions = () => [];
  assert.equal(await run.done, 3);
  assert.deepEqual(run.out.types(), ["armed", "ended"]);
  assert.equal(run.out.state.lines[1].reason, "tab");
});

test("a watch that cannot be armed says why without quoting the page, unless asked to", async (t) => {
  const redirected = () => {
    const adapter = tab(() => []);
    adapter.getPageState = async () => ({
      url: "https://sso.example/login?code=secret-token",
    });
    return adapter;
  };
  const quiet = await start(t, rows, {}, { adapter: redirected() });
  assert.equal(await quiet.done, 1);
  const said = quiet.notices.join("");
  assert.match(said, /but on https:\/\/sso\.example, outside/);
  assert.doesNotMatch(said, /secret-token|login/);
  assert.deepEqual(quiet.out.state.lines, []);
  assert.deepEqual(quiet.adapter.closed, ["own-1"], "its tab is closed");

  const loud = await start(
    t,
    rows,
    { verbose: true },
    { adapter: redirected() },
  );
  assert.equal(await loud.done, 1);
  assert.match(loud.notices.join(""), /login\?code=secret-token/);

  // Any other failure: a fixed sentence.
  const adapter = tab(() => []);
  adapter.readTriggers = async () => {
    throw new Error('selector "td.secret" matched "Top secret text"');
  };
  const failed = await start(t, rows, {}, { adapter });
  assert.equal(await failed.done, 1);
  assert.match(failed.notices.join(""), /could not be armed/);
  assert.doesNotMatch(failed.notices.join(""), /secret/);
  assert.deepEqual(adapter.closed, ["own-1"]);

  const none = tab(() => []);
  none.getBrowserStatus = async () => ({ available: false });
  const absent = await start(t, rows, {}, { adapter: none });
  assert.equal(await absent.done, 1);
  assert.match(absent.notices.join(""), /no browser answers/);
  assert.deepEqual(none.opened, []);
});

test("a reader that went away ends the command at its next write", async (t) => {
  const run = await start(t, rows);
  await sleep(30);
  run.out.state.broken = true;
  run.present.push(item("e1"));
  await run.change();
  assert.equal(await run.done, 0);
  assert.deepEqual(run.out.types(), ["armed"]);
  assert.deepEqual(run.adapter.closed, ["own-1"]);
});

test("a slow reader holds the command: events wait in the watch's queue, which drops when full", async (t) => {
  const run = await start(t, rows, {}, { limits: { queueEvents: 2 } });
  await sleep(30);
  run.out.state.stalled = true;
  for (const ref of ["e1", "e2", "e3", "e4", "e5"]) {
    run.present.push(item(ref));
    await run.change();
  }
  // One line is with the stream and not taken; nothing else was written.
  assert.deepEqual(run.out.types(), ["armed"]);
  assert.equal(run.out.state.held.length, 1);

  run.out.resume();
  await sleep(60);
  run.signal();
  assert.equal(await run.done, 0);
  // e1 was being written and, not taken, not acknowledged: with e2 it
  // filled the queue of two. e3, e4 and e5 did not fit and were counted.
  assert.deepEqual(
    run.out.state.lines.map((line) => line.dropped ?? line.type),
    ["armed", "event", "event", 3, "ended"],
  );
});

test("the last lines are waited for only so long, and then the exit code says so", async (t) => {
  const run = await start(t, rows, {}, { limits: { flushMs: 50 } });
  await sleep(30);
  run.out.state.stalled = true;
  run.signal();
  assert.equal(await run.done, 1);
  assert.deepEqual(run.adapter.closed, ["own-1"]);
});

test("--heartbeat prints an alive line when nothing else was printed for that long", async (t) => {
  const run = await start(t, rows, { heartbeat: "1" });
  await sleep(1600);
  run.signal();
  assert.equal(await run.done, 0);
  assert.deepEqual(run.out.types(), ["armed", "alive", "ended"]);
  assert.deepEqual(Object.keys(run.out.state.lines[1]), ["type", "name", "at"]);
});

test("--heartbeat says nothing before the watch is armed", async (t) => {
  // A page that takes its time to load, and then turns out to be
  // somewhere else.
  const adapter = tab(() => []);
  const navigate = adapter.navigate;
  adapter.navigate = async (...args) => {
    await sleep(1400);
    return navigate(...args);
  };
  adapter.getPageState = async () => ({ url: "https://sso.example/login" });
  const run = await start(t, rows, { heartbeat: "1" }, { adapter });
  assert.equal(await run.done, 1);
  assert.deepEqual(run.out.state.lines, []);
});

test("a watch that was armed gets its last line when the command itself fails", async (t) => {
  // A pull that fails in a way the command does not expect.
  class Failing extends WatchRegistry {
    async pull(args, options) {
      const got = await super.pull(args, options);
      if (got.event) {
        throw new Error("no watch has this cursor: secret page text");
      }
      return got;
    }
  }
  const run = await start(t, rows, {}, { Registry: Failing });
  await sleep(30);
  run.present.push(item("e1"));
  await run.change();
  assert.equal(await run.done, 1);
  assert.deepEqual(run.out.types(), ["armed", "ended"]);
  assert.equal(run.out.state.lines[1].reason, "error");
  assert.match(run.notices.join(""), /could not go on/);
  assert.doesNotMatch(run.notices.join(""), /secret/);
  assert.deepEqual(run.adapter.closed, ["own-1"]);
});

test("a watch file that is not a plain file is refused without being read", async (t) => {
  const run = await start(t, rows, {}, { positional: [tmpdir()] });
  assert.equal(await run.done, 1);
  assert.match(run.notices.join(""), /could not be read \(not a file\)/);
  assert.deepEqual(run.adapter.opened, []);
});

test("notices that nobody reads do not stop the command", async (t) => {
  // A closed pipe reports its error on the stream, after the write.
  const errorOutput = new Writable({
    write(chunk, encoding, callback) {
      callback(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    },
  });
  const run = await start(t, rows, {}, { errorOutput });
  await sleep(30);
  run.present.push(item("e1"));
  await run.change();
  run.signal();
  assert.equal(await run.done, 0);
  assert.deepEqual(run.out.types(), ["armed", "event", "ended"]);
  assert.deepEqual(run.adapter.closed, ["own-1"]);
});

test("a reader that goes away after the command decided to end leaves no claim that it read the end", async (t) => {
  const adapter = tab(() => []);
  const run = await start(t, rows, { timeout: "1" }, { adapter });
  // The reader goes while the tab is being closed.
  const closeTarget = adapter.closeTarget;
  adapter.closeTarget = async (targetId) => {
    run.out.state.broken = true;
    return closeTarget(targetId);
  };
  assert.equal(await run.done, 1);
  assert.deepEqual(run.out.types(), ["armed"]);
  assert.deepEqual(adapter.closed, ["own-1"]);
  // Its signals are no longer listened for.
  run.signal();
  run.signal();
  assert.deepEqual(run.exits, []);
});

test("a browser that is slow to say whether it is there does not hold the command", async (t) => {
  const adapter = tab(() => []);
  adapter.getBrowserStatus = () => new Promise(() => {});
  const run = await start(t, rows, { timeout: "1" }, { adapter });
  assert.equal(await run.done, 124);
  assert.deepEqual(run.out.types(), ["ended"]);
  assert.deepEqual(adapter.opened, []);
  // Nothing of the run listens on after it.
  assert.equal(run.out.stream.listenerCount("close"), 0);
});

test("--dry-run prints one reading and ends, with nothing kept and no step run", async (t) => {
  let acted = 0;
  const adapter = tab((name) =>
    name === "banner"
      ? [item("b1", { text: "Cookies" })]
      : [
          item("e1", { text: "invoice 42" }),
          item("e2", { text: "invoice 43" }),
        ],
  );
  adapter.click = async () => {
    acted += 1;
    return { found: true, clicked: true };
  };
  let focused = 0;
  adapter.actInBackground = async () => {
    focused += 1;
    return true;
  };
  // A file whose steps act needs no --allow-steps for a dry run.
  const run = await start(t, dismissing, { "dry-run": true }, { adapter });
  assert.equal(await run.done, 0);
  assert.deepEqual(bare(run.out.state.lines), [
    {
      type: "match",
      trigger: "banner",
      key: '["b1"]',
      fields: { text: "Cookies" },
    },
    { type: "trigger", trigger: "banner", matched: 1 },
    {
      type: "match",
      trigger: "rows",
      key: '["e1"]',
      fields: { text: "invoice 42" },
    },
    {
      type: "match",
      trigger: "rows",
      key: '["e2"]',
      fields: { text: "invoice 43" },
    },
    { type: "trigger", trigger: "rows", matched: 2 },
    { type: "ended", reason: "read" },
  ]);
  assert.equal(run.out.state.lines[0].name, "inbox");
  // One reading, in a tab of its own that was closed; nothing clicked,
  // and the tab was not treated as focused.
  assert.equal(adapter.readings, 1);
  assert.deepEqual(adapter.closed, ["own-1"]);
  assert.equal(acted, 0);
  assert.equal(focused, 0);
  assert.equal(adapter.installed, 0);
  // Pinned as the real watch would be: to the path, since its steps act.
  assert.deepEqual(adapter.pins, [
    { origin: "https://example.com", urlPrefix: "https://example.com/inbox" },
  ]);
});

test("--dry-run fails on a reading a real start would fail on, and says what it saw", async (t) => {
  const adapter = tab(() => []);
  adapter.readTriggers = async (sessionId, triggers) => ({
    documentId: "doc-1",
    origin: adapter.origin,
    triggers: triggers.map(({ name }) =>
      name === "banner"
        ? { name, items: [], error: "the selector cannot be used" }
        : { name, items: [], invalid: 3, truncated: true },
    ),
  });
  const run = await start(t, dismissing, { "dry-run": true }, { adapter });
  assert.equal(await run.done, 1);
  assert.deepEqual(bare(run.out.state.lines), [
    {
      type: "trigger",
      trigger: "banner",
      matched: 0,
      error: "the selector cannot be used",
    },
    {
      type: "trigger",
      trigger: "rows",
      matched: 0,
      invalid: 3,
      truncated: true,
    },
    { type: "ended", reason: "read" },
  ]);
  assert.deepEqual(adapter.closed, ["own-1"]);
});

test("--dry-run with no matches is not a failure, and leaves out a line that is too large", async (t) => {
  const adapter = tab((name) =>
    name === "rows"
      ? [item("e1", { text: "x".repeat(3000) }), item("e2", { text: "small" })]
      : [],
  );
  const run = await start(
    t,
    { ...rows, triggers: [{ name: "none", items: ".none" }, ...rows.triggers] },
    { "dry-run": true },
    { adapter, limits: { eventBytes: 1000 } },
  );
  assert.equal(await run.done, 0);
  assert.deepEqual(bare(run.out.state.lines, ["fields"]), [
    { type: "trigger", trigger: "none", matched: 0 },
    { type: "match", trigger: "rows", key: '["e2"]' },
    { type: "trigger", trigger: "rows", matched: 2, tooLarge: 1 },
    { type: "ended", reason: "read" },
  ]);
});

test("--dry-run does not go with --once or --heartbeat, and ends by a signal or the timeout like a run", async (t) => {
  for (const option of ["once", "heartbeat"]) {
    const refused = await start(t, rows, {
      "dry-run": true,
      [option]: option === "once" ? true : "5",
    });
    assert.equal(await refused.done, 1);
    assert.match(refused.notices.join(""), new RegExp(`--${option}`));
    assert.deepEqual(refused.adapter.opened, []);
  }

  // A page that never loads: the timeout ends it, and the tab is closed.
  const adapter = tab(() => []);
  adapter.navigate = () => new Promise(() => {});
  const stuck = await start(
    t,
    rows,
    { "dry-run": true, timeout: "1" },
    { adapter },
  );
  assert.equal(await stuck.done, 124);
  assert.deepEqual(stuck.out.types(), ["ended"]);
  assert.equal(stuck.out.state.lines[0].reason, "timeout");
  assert.deepEqual(adapter.closed, ["own-1"]);
});

test("--dry-run that cannot read the page writes no ended line", async (t) => {
  const adapter = tab(() => []);
  adapter.getPageState = async () => ({ url: "https://elsewhere.example/" });
  const run = await start(t, rows, { "dry-run": true }, { adapter });
  assert.equal(await run.done, 1);
  assert.deepEqual(run.out.state.lines, []);
  assert.match(run.notices.join(""), /elsewhere\.example/);
  assert.deepEqual(adapter.closed, ["own-1"]);
});

test("--dry-run writes nothing of a reading that came back after the command was told to stop", async (t) => {
  // A registry whose single reading comes back just as a signal arrives.
  class Late extends WatchRegistry {
    async readOnce(args, options) {
      const reading = await super.readOnce(args, options);
      run.signal();
      return reading;
    }
  }
  const run = await start(
    t,
    rows,
    { "dry-run": true },
    { adapter: tab(() => [item("e1")]), Registry: Late },
  );
  assert.equal(await run.done, 0);
  assert.deepEqual(run.out.types(), ["ended"]);
  assert.equal(run.out.state.lines[0].reason, "stopped");
  assert.deepEqual(run.adapter.closed, ["own-1"]);
});

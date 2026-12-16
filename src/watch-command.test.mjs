import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import test from "node:test";

import {
  FILE_FIELDS,
  readWatchPlan,
  runWatchCommand,
  watchUsage,
} from "./watch-command.mjs";
import { createFakeManager } from "./mcp-test-support.mjs";
import { openWatchStore, takeFileLock } from "./watch-state.mjs";
import { readVerified, recordVerified } from "./watch-verified.mjs";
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

// Waits until a watcher is armed: the one started last, unless another
// is given. One that will never be armed is waited for a second, by
// which time it is as far as it gets.
let latest = null;
async function settled(run = latest) {
  for (
    let waited = 0;
    waited < 1000 && !run.finished.done && !run.out.types().includes("armed");
    waited += 5
  ) {
    await sleep(5);
  }
  await sleep(10);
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
  // A signal sent before the command listens for one is given to it
  // when it does, as a terminal's would be.
  const early = [];
  let signal = (name) => early.push(name);
  const exits = [];
  const configs = [];
  const done = runWatchCommand({
    positional: extra.positional ?? [file],
    options,
    // Never the state directory of whoever runs the tests.
    // Nor their home folder.
    env: {
      MCP_BROWSER_STATE_DIR: extra.stateDir ?? path.join(directory, "state"),
      MCP_BROWSER_HOME: extra.home ?? path.join(directory, "home"),
      ...extra.env,
    },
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
      for (const name of early.splice(0)) {
        listener(name);
      }
      return () => {
        signal = () => {};
      };
    },
    exitNow: (code) => exits.push(code),
    limits: { ...QUICK, ...extra.limits },
    ...(extra.Registry ? { Registry: extra.Registry } : {}),
    ...(extra.openStore ? { openStore: extra.openStore } : {}),
    ...(extra.processAlive ? { processAlive: extra.processAlive } : {}),
    ...(extra.spawnProgram ? { spawnProgram: extra.spawnProgram } : {}),
    ...(extra.homeDirectory ? { homeDirectory: extra.homeDirectory } : {}),
    ...(extra.repeated ? { repeated: extra.repeated } : {}),
    ...(extra.values ? { values: extra.values } : {}),
    ...(extra.startHost ? { startHost: extra.startHost } : {}),
    ...(extra.platform ? { platform: extra.platform } : {}),
  });
  const finished = { done: false };
  done.then(
    () => {
      finished.done = true;
    },
    () => {
      finished.done = true;
    },
  );
  latest = { out, finished };
  return {
    adapter,
    present,
    out,
    finished,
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
  await settled();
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
  await settled();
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
  await settled();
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
  await settled();
  first.signal();
  await first.done;
  const run = await start(
    t,
    rows,
    { once: first.file, verbose: true },
    { positional: [] },
  );
  await settled();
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
  await settled();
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
  await settled();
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

test("a CDP_BASE_URL that is a browser's WebSocket is watched through, and a browser that asks its person is waited for", async (t) => {
  const adapter = tab(() => []);
  const status = adapter.getBrowserStatus.bind(adapter);
  let asked = 0;
  adapter.getBrowserStatus = async () => {
    asked += 1;
    return asked < 3 ? { available: false, waiting: true } : status();
  };
  const run = await start(
    t,
    rows,
    {},
    {
      adapter,
      env: {
        CDP_BASE_URL:
          "wss://browser.example/devtools/browser/0b1c?token=s3cret",
        MCP_BROWSER_ALLOW_REMOTE_ENDPOINTS: "1",
      },
    },
  );
  await settled();
  run.signal("SIGTERM");
  assert.equal(await run.done, 0);

  assert.deepEqual(run.out.types(), ["armed", "ended"]);
  assert.equal(
    run.configs[0].cdpBaseUrl,
    "wss://browser.example/devtools/browser/0b1c?token=s3cret",
  );
  // Said once, however long the person takes, and without the address.
  const said = run.notices.join("");
  assert.equal(said.match(/has not answered the connection yet/g).length, 1);
  assert.match(said, /If Chrome asks whether to allow remote debugging/);
  assert.doesNotMatch(said, /0b1c|s3cret|browser\.example/);

  // One that stops waiting without answering is no browser.
  const refusing = tab(() => []);
  let turns = 0;
  refusing.getBrowserStatus = async () => {
    turns += 1;
    return { available: false, ...(turns < 2 ? { waiting: true } : {}) };
  };
  const refused = await start(
    t,
    rows,
    {},
    {
      adapter: refusing,
      env: { CDP_BASE_URL: "ws://127.0.0.1:9222/devtools/browser" },
    },
  );
  assert.equal(await refused.done, 1);
  assert.match(refused.notices.join(""), /no browser answers/);
  assert.deepEqual(refusing.opened, []);

  // One whose connection failed after a while is said to be that: its
  // person may have refused it.
  const declining = tab(() => []);
  declining.getBrowserStatus = async () => ({
    available: false,
    noRetry: true,
    declined: true,
  });
  const declined = await start(
    t,
    rows,
    {},
    {
      adapter: declining,
      env: { CDP_BASE_URL: "ws://127.0.0.1:9222/devtools/browser" },
    },
  );
  assert.equal(await declined.done, 1);
  assert.match(
    declined.notices.join(""),
    /^watch: the browser did not take the connection, and may have been told not to/,
  );
  assert.doesNotMatch(declined.notices.join(""), /no browser answers/);
  assert.deepEqual(declining.opened, []);
});

test("a CDP_BASE_URL that is no kind of browser address is said to be none, and no browser is asked", async (t) => {
  const run = await start(
    t,
    rows,
    {},
    {
      env: {
        CDP_BASE_URL:
          "ftp://browser.example/devtools/browser/0b1c?token=s3cret",
        MCP_BROWSER_ALLOW_REMOTE_ENDPOINTS: "1",
      },
    },
  );
  assert.equal(await run.done, 1);
  const said = run.notices.join("");
  assert.match(
    said,
    /^watch: CDP_BASE_URL must be the http:\/\/ or https:\/\/ address of a debugging port, where \/json\/version answers, or the ws:\/\/ or wss:\/\/ address of a browser's own WebSocket\n$/,
  );
  assert.doesNotMatch(said, /0b1c|s3cret|browser\.example/);
  assert.deepEqual(run.configs, []);
  assert.deepEqual(run.adapter.opened, []);
});

test("a reader that went away ends the command at its next write", async (t) => {
  const run = await start(t, rows);
  await settled();
  run.out.state.broken = true;
  run.present.push(item("e1"));
  await run.change();
  assert.equal(await run.done, 0);
  assert.deepEqual(run.out.types(), ["armed"]);
  assert.deepEqual(run.adapter.closed, ["own-1"]);
});

test("a slow reader holds the command: events wait in the watch's queue, which drops when full", async (t) => {
  const run = await start(t, rows, {}, { limits: { queueEvents: 2 } });
  await settled();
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
  await settled();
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
  await settled();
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
  await settled();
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
    {
      type: "trigger",
      trigger: "banner",
      read: 1,
      matched: 1,
      valuesRead: { text: 1 },
    },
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
    {
      type: "trigger",
      trigger: "rows",
      read: 2,
      matched: 2,
      valuesRead: { text: 2 },
    },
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
    {
      origin: "https://example.com",
      urlPrefix: "https://example.com/inbox",
      counts: true,
    },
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

test("--dry-run says how many elements were read before where, and names a field that read nothing in any", async (t) => {
  const adapter = tab(() => []);
  // 19 messages on the page; the from selector finds nothing in them, so
  // where, which needs from, passes none. The page answers for the fields
  // it was asked about, and for one it was not: only the file's are kept.
  adapter.readTriggers = async (sessionId, triggers) => ({
    documentId: "doc-1",
    origin: adapter.origin,
    triggers: triggers.map(({ name }) => ({
      name,
      items: [],
      invalid: 0,
      read: 19,
      valuesRead: { from: 0, text: 19, "made\nup": 0 },
    })),
  });
  const messages = {
    url: "https://example.com/inbox",
    triggers: [
      {
        name: "dm",
        items: "[data-message-id]",
        fields: {
          from: { selector: "[data-name]", attr: "data-name" },
          text: {},
          // A name that looks like a selector, with a line break: named
          // by its place in a notice. The page did not count it.
          "[data-id]\nwatch inbox: x": { attr: "data-id" },
        },
        where: { from: { equals: "sato" } },
      },
    ],
  };
  const run = await start(t, messages, { "dry-run": true }, { adapter });
  assert.equal(await run.done, 0);
  assert.deepEqual(bare(run.out.state.lines), [
    {
      type: "trigger",
      trigger: "dm",
      read: 19,
      matched: 0,
      valuesRead: { from: 0, text: 19, "[data-id]\nwatch inbox: x": 0 },
    },
    { type: "ended", reason: "read" },
  ]);
  assert.deepEqual(
    run.notices.filter((line) => /read nothing/.test(line)),
    [
      "watch inbox: field from of trigger dm read nothing in any of the 19 items: check its selector and attr\n",
      "watch inbox: field 3 of trigger dm read nothing in any of the 19 items: check its selector and attr\n",
    ],
  );
  assert.doesNotMatch(run.notices.join(""), /data-id|made/);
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
    {
      type: "trigger",
      trigger: "none",
      read: 0,
      matched: 0,
      valuesRead: { text: 0 },
    },
    { type: "match", trigger: "rows", key: '["e2"]' },
    {
      type: "trigger",
      trigger: "rows",
      read: 2,
      matched: 2,
      valuesRead: { text: 2 },
      tooLarge: 1,
    },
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

// Watchers that share a state directory, as two runs of one watch do.
async function stateDirectory(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "watch-state-"));
  t.after(() =>
    rm(directory, { recursive: true, force: true, maxRetries: 10 }),
  );
  return directory;
}
const nameDirectory = (stateDir, name = "inbox") =>
  path.join(stateDir, "watch", `w-${name}`);
const kept = { ...rows, afterGap: "fire" };

test('with "afterGap": "fire", a watcher started again reports what came while it was away', async (t) => {
  const stateDir = await stateDirectory(t);
  const first = await start(t, kept, {}, { stateDir });
  await settled();
  first.present.push(item("e1"));
  await first.change();
  first.signal();
  assert.equal(await first.done, 0);
  assert.deepEqual(first.out.types(), ["armed", "event", "ended"]);
  assert.equal(first.out.state.lines[0].afterGap, "fire");
  assert.equal(first.out.state.lines[0].resumed, undefined);
  assert.equal(first.out.state.lines[1].late, undefined);

  // What is kept: hashes, and nothing of the page or of where it is.
  const saved = await readFile(
    path.join(nameDirectory(stateDir), "state.json"),
    "utf8",
  );
  assert.equal(JSON.parse(saved).triggers.rows.here.length, 1);
  // (The item's key is ["e1"]; its hash may hold any two characters.)
  assert.doesNotMatch(saved, /text of|\["e1"\]|example\.com|\.row/);
  assert.deepEqual(await readdir(nameDirectory(stateDir)), ["state.json"]);

  // Started again: e1 was reported, e2 came meanwhile.
  const second = await start(
    t,
    kept,
    {},
    { stateDir, adapter: tab(() => [item("e1"), item("e2")]) },
  );
  // Armed first, however long that takes on a slow machine.
  await settled(second);
  await sleep(60);
  second.signal();
  assert.equal(await second.done, 0);
  assert.deepEqual(second.out.types(), ["armed", "event", "ended"]);
  assert.deepEqual(second.out.state.lines[0].resumed, ["rows"]);
  assert.deepEqual(second.out.state.lines[1].fields, { text: "text of e2" });
  assert.equal(second.out.state.lines[1].late, true);

  // And once more with nothing new: nothing is reported twice.
  const third = await start(
    t,
    kept,
    {},
    { stateDir, adapter: tab(() => [item("e1"), item("e2")]) },
  );
  // Armed first, however long that takes on a slow machine.
  await settled(third);
  await sleep(60);
  third.signal();
  assert.equal(await third.done, 0);
  assert.deepEqual(third.out.types(), ["armed", "ended"]);
});

test("a line that was not taken is reported again at the next start", async (t) => {
  const stateDir = await stateDirectory(t);
  const first = await start(t, kept, {}, { stateDir });
  await settled();
  // The reader stops taking lines, an item comes, and the watcher is
  // stopped before its line was taken.
  first.out.state.stalled = true;
  first.present.push(item("e1"));
  await first.change();
  first.signal();
  assert.equal(await first.done, 1);
  assert.deepEqual(first.out.types(), ["armed"]);

  const second = await start(
    t,
    kept,
    {},
    { stateDir, adapter: tab(() => [item("e1")]) },
  );
  // Waited for, not for a fixed moment: a slow machine has taken longer
  // than that to arm the watch.
  await until(() => second.out.types().includes("event"), "the late event");
  second.signal();
  assert.equal(await second.done, 0);
  assert.deepEqual(second.out.types(), ["armed", "event", "ended"]);
  assert.deepEqual(second.out.state.lines[1].fields, { text: "text of e1" });
  assert.equal(second.out.state.lines[1].late, true);
});

test("a name is one watcher at a time, and a dry run takes none", async (t) => {
  const stateDir = await stateDirectory(t);
  const first = await start(t, rows, {}, { stateDir });
  await settled();
  assert.deepEqual(await readdir(nameDirectory(stateDir)), ["run.json"]);
  const record = JSON.parse(
    await readFile(path.join(nameDirectory(stateDir), "run.json"), "utf8"),
  );
  assert.equal(record.pid, process.pid);
  assert.match(record.instance, /^[0-9a-f]{16}$/);
  assert.ok(Date.parse(record.startedAt) <= Date.now());

  const second = await start(t, rows, {}, { stateDir });
  assert.equal(await second.done, 1);
  assert.match(
    second.notices.join(""),
    /a watcher named inbox is running\. Stop that one first, or give this one another --name/,
  );
  assert.deepEqual(second.adapter.opened, []);
  assert.deepEqual(second.out.state.lines, []);

  // Another name runs beside it, and so does a dry run of the same file.
  const other = await start(t, rows, { name: "other" }, { stateDir });
  const rehearsal = await start(t, rows, { "dry-run": true }, { stateDir });
  assert.equal(await rehearsal.done, 0);
  await settled(other);
  other.signal();
  assert.equal(await other.done, 0);

  first.signal();
  assert.equal(await first.done, 0);
  // Without afterGap nothing is kept: the record is gone, and the name's
  // directory with it. Only locks are left, beside where directories go.
  assert.deepEqual((await readdir(path.join(stateDir, "watch"))).sort(), [
    "w-inbox.lock",
    "w-other.lock",
  ]);
  const again = await start(
    t,
    rows,
    { once: true, timeout: "1" },
    { stateDir },
  );
  assert.equal(await again.done, 124);
});

test("a trigger the file changed starts fresh, and the others go on", async (t) => {
  const stateDir = await stateDirectory(t);
  const two = {
    ...kept,
    triggers: [...rows.triggers, { name: "notes", items: ".note" }],
  };
  const first = await start(t, two, {}, { stateDir });
  await settled();
  first.signal();
  assert.equal(await first.done, 0);
  assert.deepEqual(
    first.notices.filter((line) => /fresh/.test(line)),
    [],
  );

  // rows reads other elements now: its saved keys mean nothing for them.
  // flags is new, and reports what is there at a start.
  const changed = {
    ...two,
    triggers: [
      { name: "rows", items: ".line" },
      two.triggers[1],
      { name: "flags", items: ".flag", existing: "fire" },
    ],
  };
  const second = await start(
    t,
    changed,
    {},
    {
      stateDir,
      adapter: tab((name) =>
        name === "flags" ? [] : [item(name === "rows" ? "e1" : "n1")],
      ),
    },
  );
  // Armed first, however long that takes on a slow machine.
  await settled(second);
  await sleep(60);
  second.signal();
  assert.equal(await second.done, 0);
  // One line for each, saying what it does with what is there now.
  assert.deepEqual(
    second.notices.filter((line) => /fresh/.test(line)),
    [
      "watch inbox: trigger rows starts fresh, because it is new in the watch file or changed (its items, fields, where or key, its endpoint's address, or the file's url or urlPrefix): what is on the page now is its baseline and is not reported\n",
      "watch inbox: trigger flags starts fresh, because it is new in the watch file or changed (its items, fields, where or key, its endpoint's address, or the file's url or urlPrefix): what is on the page now is reported, as at a first start\n",
    ],
  );
  // rows took what is there as its baseline; notes resumed, and n1 came
  // while it was away.
  assert.deepEqual(second.out.state.lines[0].resumed, ["notes"]);
  assert.deepEqual(bare(second.out.state.lines.slice(1, -1), ["seq"]), [
    {
      type: "event",
      trigger: "notes",
      fields: { text: "text of n1" },
      late: true,
    },
  ]);
});

test("a saved state that cannot be used stops the start, and says how to start fresh", async (t) => {
  const stateDir = await stateDirectory(t);
  const first = await start(t, kept, {}, { stateDir });
  await settled();
  first.signal();
  assert.equal(await first.done, 0);
  await writeFile(path.join(nameDirectory(stateDir), "state.json"), "{ oops");

  const second = await start(t, kept, {}, { stateDir });
  assert.equal(await second.done, 1);
  assert.match(
    second.notices.join(""),
    /the saved state of inbox cannot be used \(the saved state is not JSON\)\. To start fresh, remove it with "mcp-browser-dev-tools watch rm inbox"/,
  );
  assert.deepEqual(second.adapter.opened, []);
  // The name is free again, and a watch that keeps nothing still runs.
  const third = await start(
    t,
    rows,
    { once: true, timeout: "1" },
    { stateDir },
  );
  assert.equal(await third.done, 124);

  // afterGap is one of two words.
  const wrong = await start(
    t,
    { ...rows, afterGap: "replay" },
    {},
    { stateDir },
  );
  assert.equal(await wrong.done, 1);
  assert.match(wrong.notices.join(""), /afterGap in the watch file must be/);

  // A state directory that cannot be made says where it is and how to
  // name another.
  const blocked = path.join(stateDir, "a-file");
  await writeFile(blocked, "");
  const nowhere = await start(t, rows, {}, { stateDir: blocked });
  assert.equal(await nowhere.done, 1);
  assert.match(
    nowhere.notices.join(""),
    /the state directory cannot be used .*MCP_BROWSER_STATE_DIR names another/,
  );
  assert.deepEqual(nowhere.adapter.opened, []);
});

test("a reaction's key is on disk before its first action is sent", async (t) => {
  const stateDir = await stateDirectory(t);
  const adapter = tab((name) => (name === "banner" ? adapter.banners : []));
  adapter.banners = [];
  const onDisk = [];
  adapter.click = async () => {
    const saved = JSON.parse(
      await readFile(path.join(nameDirectory(stateDir), "state.json"), "utf8"),
    );
    onDisk.push(saved.triggers.banner.here.length);
    return { found: true, clicked: true };
  };
  const definition = { ...dismissing, afterGap: "fire" };
  const hash = createHash("sha256")
    .update(JSON.stringify(definition))
    .digest("hex");
  const run = await start(
    t,
    definition,
    { "allow-steps": hash },
    { stateDir, adapter, limits: { saveEveryMs: 60_000 } },
  );
  await settled();
  adapter.banners.push(item("b1"));
  await run.change();
  assert.deepEqual(onDisk, [1]);
  run.signal();
  assert.equal(await run.done, 0);
  assert.deepEqual(run.out.types(), ["armed", "event", "ended"]);
  assert.equal(run.out.state.lines[1].handled, true);

  // Started again with the banner still there: it is not clicked again.
  const second = await start(
    t,
    definition,
    { "allow-steps": hash },
    {
      stateDir,
      adapter: Object.assign(
        tab(() => [item("b1")]),
        { click: adapter.click },
      ),
    },
  );
  // Armed first, however long that takes on a slow machine.
  await settled(second);
  await sleep(60);
  second.signal();
  assert.equal(await second.done, 0);
  assert.deepEqual(onDisk, [1]);
});

test("a watcher whose state cannot be saved ends with an error, and acts on nothing more", async (t) => {
  const stateDir = await stateDirectory(t);
  let full = false;
  const openStore = async (options) => {
    const store = await openWatchStore(options);
    const save = store.save;
    store.save = async (state) => {
      if (full) {
        throw new Error("ENOSPC");
      }
      return save(state);
    };
    return store;
  };
  const run = await start(
    t,
    kept,
    {},
    { stateDir, openStore, limits: { saveEveryMs: 10 } },
  );
  await sleep(40);
  full = true;
  run.present.push(item("e1"));
  await run.change();
  assert.equal(await run.done, 1);
  assert.equal(run.out.state.lines.at(-1).type, "ended");
  assert.equal(run.out.state.lines.at(-1).reason, "error");
  assert.equal(
    run.notices.filter((line) => /could not be saved/.test(line)).length,
    1,
  );
  assert.deepEqual(run.adapter.closed, ["own-1"]);
  // The name is free again.
  const store = await openWatchStore({
    root: path.join(stateDir, "watch"),
    name: "inbox",
  });
  await store.close();
});

test("what a watch starts from is saved before it says it is armed, and a start that fails saves nothing", async (t) => {
  const stateDir = await stateDirectory(t);
  const file = path.join(nameDirectory(stateDir), "state.json");
  // Saved by the first start, without waiting for the periodic save.
  const first = await start(
    t,
    kept,
    {},
    {
      stateDir,
      adapter: tab(() => [item("e1")]),
      limits: { saveEveryMs: 60_000 },
    },
  );
  await settled();
  const atArming = await readFile(file, "utf8");
  assert.equal(JSON.parse(atArming).triggers.rows.here.length, 1);
  first.signal();
  assert.equal(await first.done, 0);
  const before = await readFile(file, "utf8");

  // A start that reads the page and then finds the tab elsewhere, slowly:
  // nothing of that reading is saved, however often saving is due.
  const adapter = tab(() => [item("e1"), item("e2"), item("e3")]);
  let asked = 0;
  adapter.getPageState = async () => {
    asked += 1;
    if (asked > 1) {
      await sleep(60);
      return { url: "https://elsewhere.example/" };
    }
    return { url: "https://example.com/inbox" };
  };
  const failing = await start(
    t,
    kept,
    {},
    { stateDir, adapter, limits: { saveEveryMs: 5 } },
  );
  assert.equal(await failing.done, 1);
  assert.equal(adapter.readings, 1);
  assert.deepEqual(failing.out.state.lines, []);
  assert.equal(await readFile(file, "utf8"), before);
});

test("a trigger keeps its saved keys when another trigger starts to act", async (t) => {
  const stateDir = await stateDirectory(t);
  const first = await start(
    t,
    kept,
    {},
    { stateDir, adapter: tab(() => [item("e1")]) },
  );
  await settled();
  first.signal();
  assert.equal(await first.done, 0);

  // A trigger that clicks is added: the watch is now pinned to its page
  // by itself, which is not part of what the keys of rows mean.
  const definition = {
    ...kept,
    triggers: [...kept.triggers, dismissing.triggers[0]],
  };
  const hash = createHash("sha256")
    .update(JSON.stringify(definition))
    .digest("hex");
  const second = await start(
    t,
    definition,
    { "allow-steps": hash },
    { stateDir, adapter: tab((name) => (name === "rows" ? [item("e1")] : [])) },
  );
  await settled();
  second.signal();
  assert.equal(await second.done, 0);
  assert.deepEqual(second.out.state.lines[0].resumed, ["rows"]);
  assert.match(
    second.notices.join(""),
    /trigger banner starts fresh, because it is new in the watch file .*: what is on the page now is its baseline and is not reported/,
  );
});

test("the name is given up only when the command has finished", async (t) => {
  const stateDir = await stateDirectory(t);
  const first = await start(
    t,
    rows,
    {},
    { stateDir, limits: { flushMs: 300 } },
  );
  await settled();
  // The reader stalls, so the stopped watcher waits for its last line.
  first.out.state.stalled = true;
  first.signal();
  await sleep(100);
  const second = await start(t, rows, {}, { stateDir });
  assert.equal(await second.done, 1);
  assert.match(second.notices.join(""), /a watcher named inbox is running/);
  assert.equal(await first.done, 1);
  const third = await start(
    t,
    rows,
    { once: true, timeout: "1" },
    { stateDir },
  );
  assert.equal(await third.done, 124);
});

test("a line that is taken while the command ends is not reported again", async (t) => {
  const stateDir = await stateDirectory(t);
  const first = await start(
    t,
    kept,
    {},
    { stateDir, limits: { flushMs: 500 } },
  );
  await settled();
  // The reader stalls, an item comes, the watcher is told to stop, and
  // then the reader takes what was waiting.
  first.out.state.stalled = true;
  first.present.push(item("e1"));
  await first.change();
  first.signal();
  await sleep(50);
  first.out.resume();
  assert.equal(await first.done, 0);
  assert.deepEqual(first.out.types(), ["armed", "event", "ended"]);

  const second = await start(
    t,
    kept,
    {},
    { stateDir, adapter: tab(() => [item("e1")]) },
  );
  await settled();
  await sleep(40);
  second.signal();
  assert.equal(await second.done, 0);
  assert.deepEqual(second.out.types(), ["armed", "ended"]);
});

test("no alive line comes before armed, however long the first save takes", async (t) => {
  const stateDir = await stateDirectory(t);
  const openStore = async (options) => {
    const store = await openWatchStore(options);
    const save = store.save;
    store.save = async (state) => {
      await sleep(1300);
      return save(state);
    };
    return store;
  };
  const run = await start(t, kept, { heartbeat: "1" }, { stateDir, openStore });
  await settled();
  await sleep(400);
  run.signal();
  assert.equal(await run.done, 0);
  assert.equal(run.out.types()[0], "armed");
});

// --reconnect. A tab is lost when the fake browser no longer lists its
// session; the waits are short.
const SOON = {
  reconnectMs: 10,
  reconnectMaxMs: 40,
  rearmMs: 20,
  rearmMaxMs: 80,
};
// (The watch then closes the tab it lost, which the fake notes again.)
const lose = (adapter, targetId) => adapter.closed.push(targetId);
const closedTabs = (adapter) => [...new Set(adapter.closed)].sort();
const until = async (condition, what) => {
  for (let waited = 0; waited < 2000; waited += 5) {
    if (condition()) {
      return;
    }
    await sleep(5);
  }
  throw new Error(`never: ${what}`);
};

test("--reconnect opens a fresh tab when its tab goes, and the numbers go on", async (t) => {
  const present = [item("e1")];
  const adapter = tab(() => present);
  const run = await start(
    t,
    // A trigger that reports what is there at a start does not report
    // the list again for a lost tab.
    { ...rows, triggers: [{ ...rows.triggers[0], existing: "fire" }] },
    { reconnect: true },
    { adapter, limits: SOON },
  );
  await settled();
  present.push(item("e2"));
  await run.change();
  lose(adapter, "own-1");
  await until(() => run.out.types().includes("recovered"), "recovered");
  // What is on the new page is its baseline; what comes then is reported.
  present.push(item("e3"));
  await run.change();
  run.signal();
  assert.equal(await run.done, 0);
  assert.deepEqual(bare(run.out.state.lines, ["fields", "origin"]), [
    { type: "armed" },
    { type: "event", seq: 1, trigger: "rows" },
    { type: "event", seq: 2, trigger: "rows" },
    { type: "fault", seq: 3, fault: { kind: "tab-lost" } },
    { type: "recovered", seq: 4 },
    { type: "event", seq: 5, trigger: "rows" },
    { type: "ended", reason: "stopped" },
  ]);
  assert.deepEqual(run.out.state.lines[5].fields, { text: "text of e3" });
  assert.equal(run.out.state.lines[4].origin, "https://example.com");
  assert.deepEqual(
    adapter.opened.map(({ background }) => background),
    [true, true],
  );
  assert.deepEqual(closedTabs(adapter), ["own-1", "own-2"]);
  assert.match(
    run.notices.join(""),
    /its tab or the browser went; reconnecting/,
  );
  assert.match(run.notices.join(""), /watching again/);
  assert.doesNotMatch(run.notices.join(""), /example\.com|text of/);
});

test("--reconnect with saved keys reports what came while the tab was gone", async (t) => {
  const stateDir = await stateDirectory(t);
  const present = [item("e1")];
  const adapter = tab(() => present);
  const run = await start(
    t,
    kept,
    { reconnect: true },
    { stateDir, adapter, limits: SOON },
  );
  await settled();
  lose(adapter, "own-1");
  present.push(item("e2"));
  await until(() => run.out.types().includes("event"), "the late event");
  run.signal();
  assert.equal(await run.done, 0);
  assert.deepEqual(bare(run.out.state.lines, ["origin", "afterGap"]), [
    { type: "armed" },
    { type: "fault", seq: 1, fault: { kind: "tab-lost" } },
    { type: "recovered", seq: 2, resumed: ["rows"] },
    {
      type: "event",
      seq: 3,
      trigger: "rows",
      fields: { text: "text of e2" },
      late: true,
    },
    { type: "ended", reason: "stopped" },
  ]);
  // Both are seen now: a start after this reports neither.
  const saved = JSON.parse(
    await readFile(path.join(nameDirectory(stateDir), "state.json"), "utf8"),
  );
  assert.equal(saved.triggers.rows.here.length, 2);
});

test("--reconnect waits for a browser that is gone, and says that it is not watching", async (t) => {
  const adapter = tab(() => []);
  let away = false;
  let asked = 0;
  const status = adapter.getBrowserStatus.bind(adapter);
  adapter.getBrowserStatus = async () => {
    asked += 1;
    return away ? { available: false } : status();
  };
  const run = await start(
    t,
    rows,
    { reconnect: true, heartbeat: "1" },
    { adapter, limits: SOON },
  );
  await settled();
  away = true;
  lose(adapter, "own-1");
  await until(() => run.out.types().includes("fault"), "the fault");
  const before = asked;
  await sleep(1600);
  // Asked again and again, no tab opened meanwhile, and the heartbeat
  // says that nothing is being watched.
  assert.ok(asked > before + 3);
  assert.equal(adapter.opened.length, 1);
  const alive = run.out.state.lines.filter(({ type }) => type === "alive");
  assert.ok(alive.length > 0);
  assert.ok(alive.every((line) => line.watching === false));

  away = false;
  await until(() => run.out.types().includes("recovered"), "recovered");
  assert.equal(adapter.opened.length, 2);
  await sleep(1600);
  assert.equal(run.out.state.lines.at(-1).type, "alive");
  assert.equal(run.out.state.lines.at(-1).watching, undefined);
  run.signal();
  assert.equal(await run.done, 0);
});

test("--reconnect does not go on asking a browser whose person may have refused the connection", async (t) => {
  const adapter = tab(() => []);
  // Gone, then there again and asking its person, who says no.
  let state = "there";
  let asked = 0;
  const status = adapter.getBrowserStatus.bind(adapter);
  adapter.getBrowserStatus = async () => {
    if (state === "there") {
      return status();
    }
    asked += 1;
    return asked < 3
      ? { available: false, noRetry: true }
      : { available: false, noRetry: true, declined: true };
  };
  const run = await start(
    t,
    rows,
    { reconnect: true },
    {
      adapter,
      limits: SOON,
      env: { CDP_BASE_URL: "ws://127.0.0.1:9222/devtools/browser" },
    },
  );
  await settled();
  state = "away";
  lose(adapter, "own-1");

  assert.equal(await run.done, 1);
  // Asked while nothing answered, and not once more after the refusal.
  assert.equal(asked, 3);
  await sleep(300);
  assert.equal(asked, 3);
  assert.match(
    run.notices.join(""),
    /watch: the browser did not take the connection, and may have been told not to: the watch ends here\. Start it again when it may connect/,
  );
  assert.equal(run.out.state.lines.at(-1).type, "ended");
  assert.equal(adapter.opened.length, 1);
});

test("--reconnect tries again when the new tab cannot be armed, and closes each tab it tried", async (t) => {
  const adapter = tab(() => []);
  let elsewhere = false;
  adapter.getPageState = async () => ({
    url: elsewhere
      ? "https://login.example/sign-in?next=inbox"
      : "https://example.com/inbox",
  });
  const run = await start(
    t,
    rows,
    { reconnect: true },
    { adapter, limits: SOON },
  );
  await settled();
  elsewhere = true;
  lose(adapter, "own-1");
  await until(() => adapter.opened.length >= 4, "three tries");
  assert.deepEqual(run.out.types(), ["armed", "fault"]);
  elsewhere = false;
  await until(() => run.out.types().includes("recovered"), "recovered");
  run.signal();
  assert.equal(await run.done, 0);
  // Every tab that was tried was closed, and the last one at the end.
  assert.deepEqual(
    closedTabs(adapter),
    adapter.opened.map((unused, index) => `own-${index + 1}`).sort(),
  );
  // Said once, with where it ended up and nothing more of the page.
  const said = run.notices.filter((line) => /reconnecting: /.test(line));
  assert.equal(said.length, 1);
  assert.match(
    said[0],
    /the tab ended up on https:\/\/login\.example, outside/,
  );
  assert.doesNotMatch(run.notices.join(""), /sign-in\?|next=inbox/);
});

test("--reconnect gives up when tabs keep going, and is stopped by a signal while it waits", async (t) => {
  const adapter = tab(() => []);
  const run = await start(
    t,
    rows,
    { reconnect: true },
    { adapter, limits: { ...SOON, lostTabs: 2 } },
  );
  await settled();
  lose(adapter, "own-1");
  await until(() => run.out.types().includes("recovered"), "recovered");
  lose(adapter, "own-2");
  assert.equal(await run.done, 3);
  assert.deepEqual(run.out.types(), ["armed", "fault", "recovered", "ended"]);
  assert.equal(run.out.state.lines.at(-1).reason, "tab");

  // A signal while the browser is waited for ends it as stopped.
  const gone = tab(() => []);
  const status = gone.getBrowserStatus.bind(gone);
  let away = false;
  gone.getBrowserStatus = async () => (away ? { available: false } : status());
  const waiting = await start(
    t,
    rows,
    { reconnect: true },
    { adapter: gone, limits: SOON },
  );
  await settled();
  away = true;
  lose(gone, "own-1");
  await until(() => waiting.out.types().includes("fault"), "the fault");
  await sleep(60);
  waiting.signal();
  assert.equal(await waiting.done, 0);
  assert.deepEqual(waiting.out.types(), ["armed", "fault", "ended"]);
  assert.equal(waiting.out.state.lines.at(-1).reason, "stopped");
  assert.equal(gone.opened.length, 1);

  // It does not go with a dry run.
  const refused = await start(t, rows, { reconnect: true, "dry-run": true });
  assert.equal(await refused.done, 1);
  assert.match(refused.notices.join(""), /--reconnect/);
});

test("a trigger that was turned off stays off in the tab after a lost one", async (t) => {
  const present = { rows: [], notes: [] };
  const adapter = tab((name) => present[name]);
  const run = await start(
    t,
    {
      ...rows,
      triggers: [...rows.triggers, { name: "notes", items: ".note" }],
    },
    { reconnect: true },
    { adapter, limits: SOON },
  );
  await settled();
  // Six at once: a burst turns rows off.
  present.rows = Array.from({ length: 6 }, (unused, n) => item(`e${n}`));
  await run.change();
  assert.equal(run.out.state.lines.at(-1).fault.kind, "burst");
  lose(adapter, "own-1");
  await until(() => run.out.types().includes("recovered"), "recovered");
  present.notes = [item("n1")];
  await run.change();
  run.signal();
  assert.equal(await run.done, 0);
  // In the new tab only notes is read, and it goes on working.
  assert.deepEqual(adapter.readNames.at(-1), ["notes"]);
  assert.deepEqual(
    run.out.state.lines
      .slice(-2)
      .map(({ type, trigger }) => ({ type, trigger })),
    [
      { type: "event", trigger: "notes" },
      { type: "ended", trigger: undefined },
    ],
  );
});

test("--reconnect without saved keys does not act again on what it acted on in the lost tab", async (t) => {
  // The banner is clicked and stays. The page of the new tab shows it
  // only after that tab's baseline was taken.
  const tabs = { "session-of-own-1": [], "session-of-own-2": [] };
  let reading = null;
  const adapter = tab((name) => (name === "banner" ? tabs[reading] : []));
  const read = adapter.readTriggers;
  adapter.readTriggers = (sessionId, ...rest) => {
    reading = sessionId;
    return read(sessionId, ...rest);
  };
  let clicks = 0;
  adapter.click = async () => {
    clicks += 1;
    return { found: true, clicked: true };
  };
  const hash = createHash("sha256")
    .update(JSON.stringify(dismissing))
    .digest("hex");
  const run = await start(
    t,
    dismissing,
    { reconnect: true, "allow-steps": hash },
    { adapter, limits: SOON },
  );
  await settled();
  tabs["session-of-own-1"] = [item("b1")];
  await run.change();
  assert.equal(clicks, 1);
  lose(adapter, "own-1");
  await until(() => run.out.types().includes("recovered"), "recovered");
  tabs["session-of-own-2"] = [item("b1")];
  await run.change();
  assert.equal(clicks, 1);
  // A banner it has not acted on is still dismissed.
  tabs["session-of-own-2"] = [item("b1"), item("b2")];
  await run.change();
  assert.equal(clicks, 2);
  assert.equal(run.out.state.lines.at(-1).handled, true);
  assert.deepEqual(run.out.state.lines.at(-1).fields, { text: "text of b2" });

  // That tab is lost too. The third one still knows both, although the
  // second never acted on the first.
  tabs["session-of-own-3"] = [];
  lose(adapter, "own-2");
  await until(
    () => run.out.types().filter((type) => type === "recovered").length === 2,
    "recovered again",
  );
  tabs["session-of-own-3"] = [item("b1"), item("b2")];
  await run.change();
  run.signal();
  assert.equal(await run.done, 0);
  assert.equal(clicks, 2);
});

test("--reconnect counts a lost tab from when it was lost, and says recovered only while it goes on", async (t) => {
  // The reader stalls before the loss and takes its lines later: the
  // fault line carries the time the tab was found to be gone.
  const adapter = tab(() => []);
  const run = await start(
    t,
    rows,
    { reconnect: true },
    { adapter, limits: SOON },
  );
  await settled();
  run.out.state.stalled = true;
  run.present.push(item("e1"));
  await run.change();
  const before = Date.now();
  lose(adapter, "own-1");
  await sleep(150);
  const after = Date.now();
  run.out.resume();
  await until(() => run.out.types().includes("recovered"), "recovered");
  const fault = run.out.state.lines.find(({ type }) => type === "fault");
  assert.ok(Date.parse(fault.at) >= before && Date.parse(fault.at) <= after);
  run.signal();
  assert.equal(await run.done, 0);

  // With saved keys, the recovered line names what went on from the
  // lost tab's keys, also on a first run that had nothing saved.
  const stateDir = await stateDirectory(t);
  const keeping = await start(
    t,
    kept,
    { reconnect: true },
    { stateDir, adapter: tab(() => []), limits: SOON },
  );
  await settled();
  assert.equal(keeping.out.state.lines[0].resumed, undefined);
  lose(keeping.adapter, "own-1");
  await until(() => keeping.out.types().includes("recovered"), "recovered");
  assert.deepEqual(
    keeping.out.state.lines.find(({ type }) => type === "recovered").resumed,
    ["rows"],
  );
  keeping.signal();
  assert.equal(await keeping.done, 0);
});

test("--reconnect says a sign-in page also after another failure was said", async (t) => {
  const adapter = tab(() => []);
  // The new tab first does not load, then lands on a sign-in page.
  let failing = null;
  const navigate = adapter.navigate;
  adapter.navigate = async (...args) => {
    if (failing === "load") {
      throw new Error(
        "net::ERR_CONNECTION_REFUSED at https://example.com/inbox",
      );
    }
    return navigate(...args);
  };
  adapter.getPageState = async () => ({
    url:
      failing === "sign-in"
        ? "https://login.example/"
        : "https://example.com/inbox",
  });
  const run = await start(
    t,
    rows,
    { reconnect: true },
    { adapter, limits: SOON },
  );
  await settled();
  failing = "load";
  lose(adapter, "own-1");
  await until(() => adapter.opened.length >= 3, "two tries that do not load");
  failing = "sign-in";
  await until(
    () => run.notices.some((line) => /login\.example/.test(line)),
    "the sign-in notice",
  );
  await until(() => adapter.opened.length >= 6, "more tries");
  failing = null;
  await until(() => run.out.types().includes("recovered"), "recovered");
  run.signal();
  assert.equal(await run.done, 0);
  const said = run.notices.filter((line) => /reconnecting: /.test(line));
  assert.equal(said.length, 2);
  assert.match(said[0], /could not be armed yet/);
  assert.match(said[1], /ended up on https:\/\/login\.example, outside/);
  assert.doesNotMatch(
    run.notices.join(""),
    /ERR_CONNECTION|example\.com\/inbox/,
  );
});

test("a recovered line that waited behind another is not written after the command was told to stop", async (t) => {
  const adapter = tab(() => []);
  const run = await start(
    t,
    rows,
    { reconnect: true, heartbeat: "1" },
    { adapter, limits: { ...SOON, reconnectMs: 1300 } },
  );
  await settled();
  // The reader stalls; the tab is lost; while the browser is waited for,
  // an alive line is written and blocks; the new tab is armed and its
  // recovered line waits behind that; then the command is stopped.
  lose(adapter, "own-1");
  await until(() => run.out.types().includes("fault"), "the fault");
  run.out.state.stalled = true;
  await until(() => adapter.opened.length === 2, "the new tab");
  await sleep(80);
  run.signal();
  await sleep(30);
  run.out.resume();
  assert.equal(await run.done, 0);
  assert.ok(!run.out.types().includes("recovered"));
  assert.equal(run.out.types().at(-1), "ended");
});

// watch ls, stop and rm run through the same entry as a watch does.
const admin = (t, stateDir, positional, options = {}) =>
  start(t, {}, options, {
    stateDir,
    positional,
    limits: { stopWaitMs: 600, stopPollMs: 10 },
  });
const FAST = { stopLookMs: 15, pidLookMs: 15 };

test("watch ls lists what is kept for each name, and watch stop stops a running watcher", async (t) => {
  const stateDir = await stateDirectory(t);
  const nothing = await admin(t, stateDir, ["ls"]);
  assert.equal(await nothing.done, 0);
  assert.deepEqual(nothing.out.state.lines, []);

  // One that ran and kept keys, one that was killed, one that runs.
  const done = await start(
    t,
    kept,
    { name: "done" },
    { stateDir, adapter: tab(() => [item("e1")]) },
  );
  await settled();
  done.signal();
  assert.equal(await done.done, 0);
  const killed = await openWatchStore({
    root: path.join(stateDir, "watch"),
    name: "killed",
  });
  await killed.writeRecord({
    instance: "0123456789abcdef",
    pid: 4242,
    startedAt: "2026-12-01T00:00:00.000Z",
  });
  await killed.close({ keepRecord: true });
  const running = await start(t, rows, {}, { stateDir, limits: FAST });
  await settled();

  const listed = await admin(t, stateDir, ["ls"]);
  assert.equal(await listed.done, 0);
  const lines = listed.out.state.lines;
  assert.deepEqual(
    lines.map(({ name, state }) => ({ name, state })),
    [
      { name: "done", state: "stopped" },
      { name: "inbox", state: "running" },
      { name: "killed", state: "dead" },
    ],
  );
  assert.deepEqual(lines[0].saved.keys, { rows: 1 });
  assert.equal(lines[1].pid, process.pid);
  assert.ok(Date.parse(lines[1].startedAt) <= Date.now());
  assert.equal(lines[1].instance, undefined);
  assert.equal(lines[2].pid, 4242);
  assert.match(
    listed.notices.join(""),
    /the watcher named killed was killed; the tab it had opened may still be open/,
  );

  // Stopped as by a signal: its last line, its tab closed, exit code 0.
  const stopping = await admin(t, stateDir, ["stop", "inbox"]);
  assert.equal(await stopping.done, 0);
  assert.match(stopping.notices.join(""), /watch inbox: stopped/);
  assert.equal(await running.done, 0);
  assert.equal(running.out.state.lines.at(-1).reason, "stopped");
  assert.deepEqual(running.adapter.closed, ["own-1"]);
  // Nothing is left of the request, or of the name's directory, and
  // nobody is there to ask now.
  assert.ok(!(await readdir(path.join(stateDir, "watch"))).includes("w-inbox"));
  for (const name of ["inbox", "killed", "never"]) {
    const nobody = await admin(t, stateDir, ["stop", name]);
    assert.equal(await nobody.done, 1);
    assert.match(
      nobody.notices.join(""),
      new RegExp(`no watcher named ${name} is running`),
    );
  }
});

test("watch stop says so when the watcher does not stop in time", async (t) => {
  const stateDir = await stateDirectory(t);
  // A watcher that looks for the request only once a minute.
  const deaf = await start(
    t,
    rows,
    {},
    { stateDir, limits: { stopLookMs: 60_000 } },
  );
  await settled();
  const stopping = await admin(t, stateDir, ["stop", "inbox"]);
  assert.equal(await stopping.done, 1);
  assert.match(
    stopping.notices.join(""),
    /was asked to stop and is still running after 0\.6 s/,
  );
  deaf.signal();
  assert.equal(await deaf.done, 0);
});

test("watch rm removes what is kept for a name, but not under a running watcher", async (t) => {
  const stateDir = await stateDirectory(t);
  const first = await start(
    t,
    kept,
    {},
    { stateDir, adapter: tab(() => [item("e1")]), limits: FAST },
  );
  await settled();
  const refused = await admin(t, stateDir, ["rm", "inbox"]);
  assert.equal(await refused.done, 1);
  assert.match(
    refused.notices.join(""),
    /a watcher named inbox is running; stop it first \(watch stop inbox\)/,
  );
  first.signal();
  assert.equal(await first.done, 0);

  const removed = await admin(t, stateDir, ["rm", "inbox"]);
  assert.equal(await removed.done, 0);
  // The secret is the installation's, and the lock is never removed.
  assert.deepEqual((await readdir(path.join(stateDir, "watch"))).sort(), [
    "secret",
    "w-inbox.lock",
  ]);
  const again = await admin(t, stateDir, ["rm", "inbox"]);
  assert.equal(await again.done, 1);
  assert.match(
    again.notices.join(""),
    /nothing is kept for a watch named inbox/,
  );

  // What watch verify found for a name goes with it, also where nothing
  // else was kept: a watch that is gone is not listed for it ever after.
  const root = path.join(stateDir, "watch");
  for (const name of ["inbox", "other"]) {
    await recordVerified(root, {
      name,
      ok: true,
      at: "2026-12-13T05:00:00.000Z",
      version: "0.7.0",
      sha256: "a".repeat(64),
    });
  }
  const listed = async () => {
    const ls = await admin(t, stateDir, ["ls"]);
    assert.equal(await ls.done, 0);
    return ls.out.state.lines.map(({ name }) => name);
  };
  assert.deepEqual(await listed(), ["inbox", "other"]);
  const forgot = await admin(t, stateDir, ["rm", "inbox"]);
  assert.equal(await forgot.done, 0);
  assert.deepEqual(await listed(), ["other"]);
  assert.deepEqual(
    (await readVerified(root)).map(({ name }) => name),
    ["other"],
  );

  // While a watch verify writes, nothing of the name is removed: its
  // saved keys are not lost to a removal that then gives up.
  const third = await start(
    t,
    kept,
    {},
    { stateDir, adapter: tab(() => [item("e1")]), limits: FAST },
  );
  await settled();
  third.signal();
  assert.equal(await third.done, 0);
  await recordVerified(root, {
    name: "inbox",
    ok: true,
    at: "2026-12-13T06:00:00.000Z",
    version: "0.7.0",
    sha256: "a".repeat(64),
  });
  const keptBefore = (await readdir(root)).sort();
  const release = await takeFileLock(
    path.join(root, "verified.lock"),
    "verified",
  );
  const busy = await admin(t, stateDir, ["rm", "inbox"]);
  assert.equal(await busy.done, 1);
  release();
  assert.match(busy.notices.join(""), /a watch verify is writing its result/);
  assert.deepEqual((await readdir(root)).sort(), keptBefore);
  assert.deepEqual((await readVerified(root)).map(({ name }) => name).sort(), [
    "inbox",
    "other",
  ]);

  // Under a running watcher neither goes.
  const fourth = await start(
    t,
    kept,
    {},
    { stateDir, adapter: tab(() => [item("e1")]), limits: FAST },
  );
  await settled();
  const running = await admin(t, stateDir, ["rm", "inbox"]);
  assert.equal(await running.done, 1);
  assert.match(running.notices.join(""), /a watcher named inbox is running/);
  assert.deepEqual((await readVerified(root)).map(({ name }) => name).sort(), [
    "inbox",
    "other",
  ]);
  fourth.signal();
  assert.equal(await fourth.done, 0);

  // A file of results that cannot be read is not taken for none: the
  // command says so, and removes nothing.
  await rm(path.join(root, "verified.json"));
  await mkdir(path.join(root, "verified.json"));
  const unreadable = await admin(t, stateDir, ["rm", "inbox"]);
  assert.equal(await unreadable.done, 1);
  assert.match(
    unreadable.notices.join(""),
    /verified\.json in the state directory could not be read/,
  );
  assert.deepEqual((await readdir(root)).sort(), keptBefore);
  await rm(path.join(root, "verified.json"), { recursive: true });
  const cleared = await admin(t, stateDir, ["rm", "inbox"]);
  assert.equal(await cleared.done, 0);

  // The next start is a first start: e2 is its baseline, not late.
  const second = await start(
    t,
    kept,
    {},
    { stateDir, adapter: tab(() => [item("e1"), item("e2")]) },
  );
  await settled();
  await sleep(40);
  second.signal();
  assert.equal(await second.done, 0);
  assert.deepEqual(second.out.types(), ["armed", "ended"]);
  assert.equal(second.out.state.lines[0].resumed, undefined);
});

test("watch ls, stop and rm say what they take", async (t) => {
  const stateDir = await stateDirectory(t);
  for (const [positional, options, message] of [
    [["ls", "inbox"], {}, /watch ls takes no name/],
    [
      ["stop"],
      {},
      /give one watch name: mcp-browser-dev-tools watch stop <name>/,
    ],
    [["rm", "a", "b"], {}, /give one watch name/],
    [["rm", "Not A Name"], {}, /give one watch name/],
    [["ls"], { verbose: true }, /watch ls does not take --verbose/],
  ]) {
    const run = await admin(t, stateDir, positional, options);
    assert.equal(await run.done, 1);
    assert.match(run.notices.join(""), message);
    assert.deepEqual(run.adapter.opened, []);
  }
});

// A home folder with watch files in it, by name.
async function homeFolder(t, files = {}) {
  const home = await mkdtemp(path.join(tmpdir(), "watch-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const watches = path.join(home, "watches");
  await mkdir(watches, { mode: 0o700 });
  const write = async (name, definition) => {
    const text = JSON.stringify(definition);
    await writeFile(path.join(watches, `${name}.json`), text);
    return createHash("sha256").update(text).digest("hex");
  };
  for (const [name, definition] of Object.entries(files)) {
    await write(name, definition);
  }
  return { home, watches, write };
}

test("watch <name> runs the watch file of that name in the home folder", async (t) => {
  // Told from the working directory's file by its prefix, which the
  // armed line repeats.
  const inHome = { ...rows, urlPrefix: "https://example.com/inbox" };
  const { home, watches } = await homeFolder(t, { mail: inHome });
  const stateDir = await stateDirectory(t);
  // A working directory with a file of the same bare name, as a
  // repository could bring one along.
  const checkout = await mkdtemp(path.join(tmpdir(), "watch-checkout-"));
  const before = process.cwd();
  t.after(async () => {
    process.chdir(before);
    await rm(checkout, { recursive: true, force: true });
  });
  await writeFile(path.join(checkout, "mail"), JSON.stringify(rows));
  await writeFile(path.join(checkout, "local"), JSON.stringify(rows));
  process.chdir(checkout);
  const armedBy = async (positional) => {
    const run = await start(t, {}, {}, { home, stateDir, positional });
    await settled();
    assert.deepEqual(run.out.types(), ["armed"]);
    const [armed] = run.out.state.lines;
    run.signal();
    assert.equal(await run.done, 0);
    return {
      name: armed.name,
      from: armed.urlPrefix ? "home" : "path",
      notices: run.notices,
    };
  };

  // The home folder answers for a bare name it has, before the working
  // directory does.
  const named = await armedBy(["mail"]);
  assert.equal(named.name, "mail");
  assert.equal(named.from, "home");
  assert.match(
    named.notices.join(""),
    /watch mail: the watch file is .*watches.mail\.json/,
  );
  // A path is a path, and so is a name the home folder does not have.
  const byPath = await armedBy(["./mail"]);
  assert.equal(byPath.from, "path");
  assert.doesNotMatch(byPath.notices.join(""), /the watch file is/);
  assert.equal((await armedBy(["local"])).from, "path");

  const refused = async (positional, pattern, env = {}) => {
    const none = await start(t, {}, {}, { home, positional, env });
    assert.equal(await none.done, 1);
    assert.match(none.notices.join(""), pattern);
    assert.deepEqual(none.adapter.opened, []);
    return none;
  };
  await refused(
    ["nope"],
    /could not be read \(ENOENT\), and no watch named nope is in .*watches/,
  );
  // Not a name the home folder is asked for: a word that begins like an
  // option, a path.
  for (const word of ["-x", "nope.json"]) {
    const none = await refused([word], /could not be read \(ENOENT\)\n$/);
    assert.doesNotMatch(none.notices.join(""), /no watch named/);
  }
  await refused(
    ["mail"],
    /MCP_BROWSER_HOME must be an absolute path, or begin with ~\//,
    { MCP_BROWSER_HOME: "relative/home" },
  );
  if (process.platform !== "win32") {
    // What is in the folder under that name must be a file, and one that
    // is there: a link that leads nowhere is not passed over for the
    // working directory's file.
    await symlink(path.join(watches, "gone"), path.join(watches, "local.json"));
    assert.equal((await armedBy(["local"])).from, "path");
    // Whoever can write the folder chooses what a name runs.
    await chmod(watches, 0o770);
    await refused(["mail"], /can be written by its group or by others/);
    await chmod(watches, 0o700);
  }
});

test("watch allow shows what a watch file may do, and keeps the permission once what it showed is given back", async (t) => {
  const program = await programFile(t);
  const acting = {
    ...dismissing,
    on: { event: { exec: [program, "--inbox"] } },
  };
  const { home, write } = await homeFolder(t);
  const hash = await write("mail", acting);
  const stateDir = await stateDirectory(t);
  const { spawn, started } = programRuns();
  const command = (positional, options = {}, extra = {}) =>
    start(t, {}, options, {
      home,
      stateDir,
      positional,
      spawnProgram: spawn,
      limits: FAST,
      ...extra,
    });
  const allow = async (words, options = {}, code = 0, extra = {}) => {
    const run = await command(["allow", ...words], options, extra);
    assert.equal(await run.done, code, run.notices.join(""));
    assert.deepEqual(run.adapter.opened, []);
    return run;
  };
  const grants = async () => (await allow([], { list: true })).out.state.lines;
  const refusedStart = async (options, pattern, words = ["mail"]) => {
    const run = await command(words, options);
    assert.equal(await run.done, 1);
    assert.match(run.notices.join(""), pattern);
    assert.deepEqual(run.adapter.opened, []);
  };
  const sha256 = async (file) =>
    createHash("sha256")
      .update(await readFile(file))
      .digest("hex");
  const programHash = await sha256(program);

  // Nothing is allowed yet, and the refusal names both ways.
  await refusedStart(
    {},
    new RegExp(
      `allow this content with --allow-steps ${hash}, or keep the permission for the watch named mail with "watch allow"`,
    ),
  );

  // Asked without the value, it shows and records nothing.
  const shown = await allow(["mail"]);
  const [{ confirm }] = shown.out.state.lines;
  assert.match(confirm, /^[0-9a-f]{64}$/);
  assert.notEqual(confirm, hash);
  assert.deepEqual(shown.out.state.lines, [
    {
      type: "grant",
      name: "mail",
      file: await realpath(path.join(home, "watches", "mail.json")),
      sha256: hash,
      url: "https://example.com/inbox",
      steps: { click: 1 },
      programs: [
        {
          on: "event",
          path: program,
          sha256: programHash,
          arguments: ["--inbox"],
        },
      ],
      confirm,
      allowed: false,
    },
  ]);
  assert.match(
    shown.notices.join(""),
    new RegExp(
      `nothing was changed.*give the same command again with --confirm ${confirm}`,
    ),
  );
  assert.deepEqual(await grants(), []);

  // Neither another value nor the file's own hash allows anything.
  for (const value of ["0".repeat(64), hash]) {
    const wrong = await allow(["mail"], { confirm: value }, 1);
    assert.match(wrong.notices.join(""), /Nothing was allowed/);
  }
  // The value is for that name: the same file under another has its own.
  const other = await allow(["mail"], { name: "other", confirm }, 1);
  assert.match(other.notices.join(""), /Nothing was allowed/);
  assert.deepEqual(await grants(), []);

  if (process.platform !== "win32") {
    // And for the program as it was shown: another one at that place by
    // the time the value is given back is not what was looked at.
    const original = await readFile(program);
    await writeFile(program, "#!/bin/sh\nexit 1\n");
    const swapped = await allow(["mail"], { confirm }, 1);
    assert.match(swapped.notices.join(""), /Nothing was allowed/);
    assert.deepEqual(await grants(), []);
    await writeFile(program, original);
  }

  // What was shown, given back, is allowed.
  const granted = await allow(["mail"], { confirm });
  assert.equal(granted.out.state.lines[0].allowed, true);
  const [grant] = await grants();
  assert.match(grant.at, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(
    { ...grant, at: null },
    {
      type: "grant",
      id: granted.out.state.lines[0].id,
      name: "mail",
      sha256: hash,
      steps: true,
      exec: true,
      programs: [{ on: "event", path: program, sha256: programHash }],
      at: null,
    },
  );
  // Asked again, it says so, and changes nothing.
  const again = await allow(["mail"]);
  assert.equal(again.out.state.lines[0].allowed, true);
  assert.match(
    again.notices.join(""),
    /is allowed all of the line above already/,
  );
  assert.deepEqual(await grants(), [grant]);
  const listed = await command(["ls"]);
  assert.equal(await listed.done, 0);
  assert.deepEqual(listed.out.state.lines, [
    {
      name: "mail",
      state: "new",
      file: path.join(home, "watches", "mail.json"),
      allowed: ["steps", "exec"],
    },
  ]);

  // The watch starts without either option, acting and with its program.
  const run = await command(["mail"]);
  await settled();
  assert.deepEqual(run.out.types(), ["armed"]);
  assert.equal(run.out.state.lines[0].reactions, "act");
  assert.match(run.notices.join(""), /on\.event runs /);
  run.signal();
  assert.equal(await run.done, 0);

  // An option that is given and wrong is refused all the same.
  await refusedStart(
    { "allow-exec": "0".repeat(64) },
    /--allow-exec takes the SHA-256 of the watch file as it is now/,
  );
  // The permission is the name's: the same content under another name
  // has none.
  await refusedStart(
    { name: "other" },
    /keep the permission for the watch named other/,
  );
  // And it is kept where the user keeps it, not in a folder of whatever
  // directory the command is started in.
  const relative = { env: { MCP_BROWSER_STATE_DIR: "relative/state" } };
  const nowhere = await command(["mail"], {}, relative);
  assert.equal(await nowhere.done, 1);
  assert.match(
    nowhere.notices.join(""),
    /a state directory that is given by a relative path keeps no permissions/,
  );
  const unkept = await allow(["mail"], { confirm }, 1, relative);
  assert.match(unkept.notices.join(""), /keeps no permissions/);

  // A permission that is taken back while a start is under way is gone
  // for that start too: it is looked for again once the name is taken.
  const late = await command(
    ["mail"],
    {},
    {
      openStore: async (where) => {
        const { revokeGrants } = await import("./watch-grants.mjs");
        await revokeGrants(where.root, "mail");
        return openWatchStore(where);
      },
    },
  );
  assert.equal(await late.done, 1);
  assert.match(
    late.notices.join(""),
    /what watch allow recorded for the watch named mail was taken back or changed while it started; nothing was done/,
  );
  assert.deepEqual(late.adapter.opened, []);
  assert.deepEqual(await grants(), []);
  await allow(["mail"], { confirm });

  // Nothing is allowed that a start would refuse: a file that cannot
  // run does not take the place of the permission of one that can.
  const kept = await grants();
  const brokenHash = await write("mail", {
    triggers: acting.triggers,
    on: acting.on,
  });
  const broken = await allow(["mail"], {}, 1);
  assert.match(broken.notices.join(""), /needs url/);
  assert.deepEqual(broken.out.state.lines, []);
  // Not with the value that would stand for it either.
  const { grantToken } = await import("./watch-grants.mjs");
  const forced = await allow(
    ["mail"],
    {
      confirm: grantToken({
        name: "mail",
        sha256: brokenHash,
        steps: true,
        exec: true,
        programs: [{ on: "event", path: program, sha256: programHash }],
      }),
    },
    1,
  );
  assert.match(forced.notices.join(""), /needs url/);
  assert.deepEqual(await grants(), kept);
  await write("mail", acting);
  assert.equal(kept.length, 1);
  assert.equal((await allow(["mail"])).out.state.lines[0].allowed, true);

  // The state directory is one place for the whole of a start, also
  // where it is given from the home directory.
  const elsewhere = await mkdtemp(path.join(tmpdir(), "watch-elsewhere-"));
  t.after(() => rm(elsewhere, { recursive: true, force: true }));
  const fromHome = {
    env: { MCP_BROWSER_STATE_DIR: "~/kept" },
    homeDirectory: elsewhere,
  };
  await allow(["mail"], { confirm }, 0, fromHome);
  const there = await command(["mail"], {}, fromHome);
  await settled();
  assert.deepEqual(there.out.types(), ["armed"]);
  there.signal();
  assert.equal(await there.done, 0);
  assert.deepEqual(await readdir(path.join(elsewhere, "kept", "watch")), [
    "allowed.json",
    "allowed.lock",
    "w-mail.lock",
  ]);

  // A run that goes by a kept permission starts no program before it
  // holds its name and has found the permission still there: not the one
  // of on.ended either, when it is stopped on the way.
  await write("closing", { ...rows, on: { ended: { exec: [program] } } });
  const closing = (await allow(["closing"])).out.state.lines[0].confirm;
  await allow(["closing"], { confirm: closing });
  let stopped = null;
  stopped = await command(
    ["closing"],
    {},
    {
      openStore: async (where) => {
        const { revokeGrants } = await import("./watch-grants.mjs");
        await revokeGrants(where.root, "closing");
        stopped.signal();
        return openWatchStore(where);
      },
    },
  );
  await stopped.done;
  assert.deepEqual(started, []);
  assert.deepEqual(stopped.adapter.opened, []);
  await allow(["closing"], { confirm: closing });
  // Nor when it ends before it asked for its name at all.
  const gone = await command(
    ["closing"],
    { "exit-with-pid": "4242" },
    { processAlive: () => false },
  );
  await gone.done;
  assert.deepEqual(started, []);
  // Once it has both, the program runs as it does by the option.
  const held = await command(["closing"]);
  await settled();
  held.signal();
  await until(() => started.length === 1, "the program of on.ended");
  started[0].exit(0);
  assert.equal(await held.done, 0);
  await allow([], { revoke: "closing" });
  await rm(path.join(home, "watches", "closing.json"));

  // Another program at that place was not allowed.
  if (process.platform !== "win32") {
    const original = await readFile(program);
    await writeFile(program, "#!/bin/sh\nexit 1\n");
    await refusedStart(
      {},
      /the program of on\.event, .* is not the one that was allowed for the watch named mail/,
    );
    // Allowed for one run, it is taken as it is, as before.
    const once = await command(["mail"], {
      "allow-steps": hash,
      "allow-exec": hash,
    });
    await settled();
    assert.deepEqual(once.out.types(), ["armed"]);
    once.signal();
    assert.equal(await once.done, 0);
    await writeFile(program, original);
  }

  // A file that changed has another hash: it is asked for again.
  const edited = await write("mail", { ...acting, readyTimeoutMs: 5000 });
  await refusedStart({}, new RegExp(`--allow-steps ${edited}`));
  const stale = await command(["ls"]);
  assert.equal(await stale.done, 0);
  assert.equal(stale.out.state.lines[0].allowed, undefined);
  // Allowing the new content lets go of the old: a name has one grant.
  const next = (await allow(["mail"])).out.state.lines[0].confirm;
  await allow(["mail"], { confirm: next });
  await write("mail", acting);
  await refusedStart({}, new RegExp(`--allow-steps ${hash}`));
  await allow(["mail"], { confirm });

  // Steps alone are allowed as steps alone.
  await write("banner", dismissing);
  const banner = (await allow(["banner"])).out.state.lines[0];
  assert.equal(banner.programs, undefined);
  await allow(["banner"], { confirm: banner.confirm });
  assert.deepEqual(
    (await grants()).map(({ name, steps, exec }) => ({ name, steps, exec })),
    [
      { name: "mail", steps: true, exec: true },
      { name: "banner", steps: true, exec: false },
    ],
  );

  // Taken back by name, with no file read; then nothing is left to take.
  await rm(path.join(home, "watches", "banner.json"));
  const revoked = await allow([], { revoke: "banner" });
  assert.match(revoked.notices.join(""), /banner is no longer allowed/);
  await allow([], { revoke: "banner" }, 1);
  // And by the content's hash.
  await allow([], { revoke: hash });
  assert.deepEqual(await grants(), []);
  await refusedStart({}, /watch allow/);

  // A file that needs no permission gets none.
  await write("plain", rows);
  const plain = await allow(["plain"]);
  assert.match(plain.notices.join(""), /needs no permission/);
  assert.equal(plain.out.state.lines[0].allowed, false);
  assert.equal(plain.out.state.lines[0].confirm, undefined);

  // What it takes.
  for (const [words, options, pattern] of [
    [[], {}, /give mcp-browser-dev-tools watch allow <file or name>/],
    [["mail", "plain"], {}, /give mcp-browser-dev-tools watch allow/],
    [["mail"], { list: true }, /give mcp-browser-dev-tools watch allow/],
    [[], { revoke: true }, /give mcp-browser-dev-tools watch allow/],
    [["mail"], { confirm: true }, /give mcp-browser-dev-tools watch allow/],
    [["mail"], { sha256: hash }, /watch allow does not take --sha256/],
    [["nope"], {}, /no watch named nope is in/],
  ]) {
    const run = await allow(words, options, 1);
    assert.match(run.notices.join(""), pattern);
  }
  // A name does not begin like an option.
  await refusedStart(
    { name: "-mail" },
    /--name must be 1 to 40 characters of a-z, 0-9, - and _, not beginning with -/,
  );
  // An option that is given twice is not picked from.
  const twice = await command(["allow", "mail"], { confirm }, {});
  assert.equal(await twice.done, 0);
  const repeatedRun = await start(
    t,
    {},
    { confirm },
    {
      home,
      stateDir,
      positional: ["allow", "mail"],
      repeated: ["confirm"],
    },
  );
  assert.equal(await repeatedRun.done, 1);
  assert.match(
    repeatedRun.notices.join(""),
    /watch: --confirm was given more than once/,
  );

  // What cannot be read as this program wrote it allows nothing, and is
  // not written over.
  const file = path.join(stateDir, "watch", "allowed.json");
  await writeFile(file, '{"version":1,"grants":[{"name":"mail"}]}');
  await refusedStart(
    {},
    /what watch allow recorded could not be read: allowed\.json in the state directory is not what watch allow wrote/,
  );
  const unreadable = await allow(["mail"], { confirm }, 1);
  assert.match(
    unreadable.notices.join(""),
    /the state directory cannot be used/,
  );
  assert.equal(
    await readFile(file, "utf8"),
    '{"version":1,"grants":[{"name":"mail"}]}',
  );
});

test("--exit-with-pid stops the watcher when that process is gone", async (t) => {
  let alive = true;
  const asked = [];
  const processAlive = (pid) => {
    asked.push(pid);
    return alive;
  };
  const run = await start(
    t,
    rows,
    { "exit-with-pid": "4242" },
    { processAlive, limits: FAST },
  );
  await settled();
  assert.deepEqual(run.out.types(), ["armed"]);
  alive = false;
  assert.equal(await run.done, 0);
  assert.equal(run.out.state.lines.at(-1).reason, "stopped");
  assert.ok(asked.length > 1 && asked.every((pid) => pid === 4242));
  assert.match(run.notices.join(""), /process 4242 is gone; stopping/);
  assert.deepEqual(run.adapter.closed, ["own-1"]);

  // Gone before the start: it ends at once, with no tab opened.
  const lateState = await stateDirectory(t);
  const late = await start(
    t,
    rows,
    { "exit-with-pid": "4242" },
    { processAlive: () => false, limits: FAST, stateDir: lateState },
  );
  late.stateDir = lateState;
  assert.equal(await late.done, 0);
  assert.deepEqual(late.out.types(), ["ended"]);
  assert.deepEqual(late.adapter.opened, []);

  // Nothing was made in the state directory for it either.
  await assert.rejects(readdir(path.join(late.stateDir, "watch")), /ENOENT/);

  for (const value of ["0", "abc", "12.5", "-3", "2147483648", "4294967296"]) {
    const wrong = await start(t, rows, { "exit-with-pid": value });
    assert.equal(await wrong.done, 1);
    assert.match(
      wrong.notices.join(""),
      /--exit-with-pid takes the id of a process/,
    );
  }
});

test("--exit-on-fault ends the command after the first fault line", async (t) => {
  const run = await start(t, rows, { "exit-on-fault": true });
  await settled();
  run.present.push(item("e1"));
  await run.change();
  run.present.push(...Array.from({ length: 6 }, (unused, n) => item(`b${n}`)));
  await run.change();
  assert.equal(await run.done, 3);
  assert.deepEqual(run.out.types(), ["armed", "event", "fault", "ended"]);
  assert.equal(run.out.state.lines[2].fault.kind, "burst");
  assert.equal(run.out.state.lines[3].reason, "fault");

  // A lost tab that is being replaced is not such a fault.
  const adapter = tab(() => []);
  const again = await start(
    t,
    rows,
    { "exit-on-fault": true, reconnect: true },
    { adapter, limits: SOON },
  );
  await settled();
  lose(adapter, "own-1");
  await until(() => again.out.types().includes("recovered"), "recovered");
  again.signal();
  assert.equal(await again.done, 0);

  // Neither flag goes with a dry run.
  for (const options of [
    { "exit-on-fault": true },
    { "exit-with-pid": "4242" },
  ]) {
    const refused = await start(t, rows, { "dry-run": true, ...options });
    assert.equal(await refused.done, 1);
    assert.match(refused.notices.join(""), /--dry-run takes one reading/);
  }
});

test("watch stop waits for a watcher that has just started to say which run it is", async (t) => {
  const stateDir = await stateDirectory(t);
  // A watcher whose record takes a while to be written.
  const openStore = async (options) => {
    const store = await openWatchStore(options);
    const writeRecord = store.writeRecord;
    store.writeRecord = async (record) => {
      await sleep(150);
      return writeRecord(record);
    };
    return store;
  };
  const run = await start(t, rows, {}, { stateDir, openStore, limits: FAST });
  // Asked while the name is held and nobody has said who holds it.
  await sleep(40);
  const stopping = await admin(t, stateDir, ["stop", "inbox"]);
  assert.equal(await stopping.done, 0);
  assert.match(stopping.notices.join(""), /watch inbox: stopped/);
  assert.equal(await run.done, 0);
  assert.equal(run.out.state.lines.at(-1).reason, "stopped");
});

test("watch stop does not take a name that is held with no record for a watcher that is gone", async (t) => {
  const stateDir = await stateDirectory(t);
  const root = path.join(stateDir, "watch");
  // A run that holds the name, is asked to stop, and writes its record
  // off without letting go: it is still there.
  const store = await openWatchStore({ root, name: "inbox" });
  try {
    await store.writeRecord({ instance: "a".repeat(16), pid: process.pid });
    const stopping = await admin(t, stateDir, ["stop", "inbox"]);
    await sleep(250);
    await store.removeRecord();
    assert.equal(await stopping.done, 1);
    assert.match(stopping.notices.join(""), /still running after/);
    // Its request stays for it to see.
    assert.equal(await store.stopRequested("a".repeat(16)), true);
  } finally {
    // Before the test's directory is removed: Windows does not remove a
    // folder while a lock in it is held.
    await store.close();
  }
});

// A file that may be named as a program: it passes the checks of a start.
// The tests that use it give a spawn of their own, so it is never run.
async function programFile(t) {
  if (process.platform === "win32") {
    // As the command resolves it: Node can be installed behind a link.
    return realpath(process.execPath);
  }
  const directory = await mkdtemp(path.join(tmpdir(), "watch-program-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "on-mail");
  await writeFile(file, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return realpath(file);
}
// Stands in for the system's spawn: each start is noted, and ends when
// the test says so.
function programRuns() {
  const started = [];
  const spawn = (file, args, options) => {
    const listeners = {};
    const child = {
      pid: undefined,
      stdin: {
        on() {},
        end(text) {
          run.input = text;
        },
      },
      once(name, listener) {
        listeners[name] = listener;
      },
      kill() {},
      unref() {},
    };
    const run = {
      file,
      args,
      options,
      input: null,
      exit: (code = 0, signal = null) => listeners.exit?.(code, signal),
    };
    started.push(run);
    return child;
  };
  return { spawn, started };
}
// The option that allows a file's programs: the hash of what start()
// writes.
const allowed = (definition) => ({
  "allow-exec": createHash("sha256")
    .update(JSON.stringify(definition))
    .digest("hex"),
});
// Both permissions, for a file whose steps act and that starts programs.
const allowedBoth = (definition) => {
  const { "allow-exec": hash } = allowed(definition);
  return { "allow-exec": hash, "allow-steps": hash };
};
const textOf = (line) => `${JSON.stringify(line)}\n`;
const savedState = async (stateDir) =>
  JSON.parse(
    await readFile(path.join(nameDirectory(stateDir), "state.json"), "utf8"),
  );
const savedKeys = async (stateDir) => {
  const { here, gone } = (await savedState(stateDir)).triggers.rows;
  return here.length + gone.length;
};
// Programs that are ended are given up on at once.
const EXEC_QUICK = { killGraceMs: 10, giveUpMs: 10 };

test("a watch file with on is refused without --allow-exec, with --once, and where a program cannot be used", async (t) => {
  const file = await programFile(t);
  const definition = { ...rows, on: { event: { exec: [file] } } };
  const { spawn, started } = programRuns();
  const refused = async (given, options, pattern) => {
    const run = await start(t, given, options, { spawnProgram: spawn });
    assert.equal(await run.done, 1);
    assert.match(run.notices.join(""), pattern);
    assert.deepEqual(run.adapter.opened, []);
    assert.deepEqual(run.out.state.lines, []);
    return run;
  };
  const plain = await refused(
    definition,
    {},
    /this watch file starts programs \(on\)\. Read it, and if that is what you want, allow this content with --allow-exec [0-9a-f]{64}/,
  );
  assert.match(plain.notices.join(""), new RegExp(plain.hash));
  await refused(
    definition,
    { "allow-exec": "0".repeat(64) },
    /--allow-exec takes the SHA-256 of the watch file as it is now/,
  );
  // The permission for steps is not the one for programs.
  await refused(definition, { "allow-steps": plain.hash }, /--allow-exec/);
  await refused(
    definition,
    { ...allowed(definition), once: true },
    /a watch file with on does not go with --once/,
  );
  const listed = { ...rows, on: { event: [{ exec: [file] }] } };
  await refused(listed, allowed(listed), /on\.event must be one object/);
  const missing = {
    ...rows,
    on: {
      event: {
        exec: [
          process.platform === "win32"
            ? "C:\\not\\there\\on-mail.exe"
            : "/not/there/on-mail",
        ],
      },
    },
  };
  await refused(
    missing,
    allowed(missing),
    /the program of on\.event, .*on-mail(\.exe)?, cannot be used: it cannot be found \(ENOENT\)/,
  );
  assert.deepEqual(started, []);
});

test("on.event starts the file's program for each event, one at a time, with the line on its stdin", async (t) => {
  const file = await programFile(t);
  const stateDir = await stateDirectory(t);
  const definition = {
    ...rows,
    on: { event: { exec: [file, "--inbox", "a b; $(x)"], timeout: 20 } },
  };
  const { spawn, started } = programRuns();
  const run = await start(t, definition, allowed(definition), {
    stateDir,
    spawnProgram: spawn,
    homeDirectory: "/home/of/the/user",
    env: { MARK: "as it was" },
  });
  await settled();
  // watch stop is told how long this watcher's ending may take.
  assert.equal(
    JSON.parse(
      await readFile(path.join(nameDirectory(stateDir), "run.json"), "utf8"),
    ).stopWithin,
    50,
  );
  run.present.push(item("e1", { text: "invoice 42" }));
  await run.change();
  run.present.push(item("e2", { text: "invoice 43" }));
  await run.change();
  // The second line waits for the first one's program.
  assert.equal(started.length, 1);
  const [first] = started;
  assert.equal(first.file, file);
  assert.deepEqual(first.args, ["--inbox", "a b; $(x)"]);
  assert.equal(first.options.shell, false);
  assert.equal(first.options.cwd, "/home/of/the/user");
  assert.deepEqual(first.options.stdio, ["pipe", "ignore", "ignore"]);
  // The watcher's own environment, with nothing added.
  assert.deepEqual(first.options.env, {
    MCP_BROWSER_STATE_DIR: stateDir,
    MCP_BROWSER_HOME: path.join(path.dirname(run.file), "home"),
    MARK: "as it was",
  });
  assert.equal(first.input, textOf(run.out.state.lines[1]));
  first.exit(0);
  await until(() => started.length === 2, "the second program");
  assert.equal(started[1].input, textOf(run.out.state.lines[2]));
  started[1].exit(0);
  run.signal();
  assert.equal(await run.done, 0);
  assert.deepEqual(bare(run.out.state.lines, ["fields", "origin"]), [
    { type: "armed", commands: ["event"] },
    { type: "event", seq: 1, trigger: "rows" },
    { type: "event", seq: 2, trigger: "rows" },
    { type: "ended", reason: "stopped" },
  ]);
  assert.match(
    run.notices.join(""),
    /watch inbox: on\.event runs .*(on-mail|node(\.exe)?) \(sha256 [0-9a-f]{64}\) with 2 arguments/,
  );
});

test("a failed program is a fault line with a number of its own, and on.fault runs for it but not for its own failure", async (t) => {
  const file = await programFile(t);
  const definition = {
    ...rows,
    on: { event: { exec: [file] }, fault: { exec: [file, "fault"] } },
  };
  const { spawn, started } = programRuns();
  const run = await start(t, definition, allowed(definition), {
    spawnProgram: spawn,
  });
  await settled();
  run.present.push(item("e1"));
  await run.change();
  await until(() => started.length === 1, "the first program");
  started[0].exit(3);
  await until(() => started.length === 2, "the program of on.fault");
  assert.deepEqual(started[1].args, ["fault"]);
  assert.equal(started[1].input, textOf(run.out.state.lines[2]));
  started[1].exit(null, "SIGKILL");
  await until(() => run.out.state.lines.length === 4, "the second fault");
  run.present.push(item("e2"));
  await run.change();
  await until(() => started.length === 3, "the next event's program");
  started[2].exit(0);
  run.signal();
  assert.equal(await run.done, 0);
  assert.deepEqual(bare(run.out.state.lines, ["fields", "origin"]), [
    { type: "armed", commands: ["event", "fault"] },
    { type: "event", seq: 1, trigger: "rows" },
    {
      type: "fault",
      seq: 2,
      fault: {
        kind: "exec-failed",
        on: "event",
        of: 1,
        reason: "exit",
        code: 3,
      },
    },
    {
      type: "fault",
      seq: 3,
      fault: { kind: "exec-failed", on: "fault", of: 2, reason: "signal" },
    },
    { type: "event", seq: 4, trigger: "rows" },
    { type: "ended", reason: "stopped" },
  ]);
  // Three programs: the fault of on.fault's own started none.
  assert.equal(started.length, 3);
});

test("--exit-on-fault ends the watcher at a failed program: no on.fault for that line, and on.ended runs", async (t) => {
  const file = await programFile(t);
  const definition = {
    ...rows,
    on: {
      event: { exec: [file] },
      fault: { exec: [file, "fault"] },
      ended: { exec: [file, "ended"] },
    },
  };
  const { spawn, started } = programRuns();
  const run = await start(
    t,
    definition,
    { ...allowed(definition), "exit-on-fault": true },
    { spawnProgram: spawn },
  );
  await settled();
  run.present.push(item("e1"));
  await run.change();
  await until(() => started.length === 1, "the first program");
  started[0].exit(1);
  await until(() => started.length === 2, "the program of on.ended");
  assert.deepEqual(started[1].args, ["ended"]);
  assert.equal(started[1].input, textOf(run.out.state.lines.at(-1)));
  // The command waits for it.
  await sleep(50);
  assert.equal(run.finished.done, false);
  started[1].exit(0);
  assert.equal(await run.done, 3);
  assert.deepEqual(bare(run.out.state.lines, ["fields", "origin"]), [
    { type: "armed", commands: ["event", "fault", "ended"] },
    { type: "event", seq: 1, trigger: "rows" },
    {
      type: "fault",
      seq: 2,
      fault: {
        kind: "exec-failed",
        on: "event",
        of: 1,
        reason: "exit",
        code: 1,
      },
    },
    { type: "ended", reason: "fault", unrun: 1 },
  ]);
});

test("a line that finds the lane full gets no program: one exec-overflow fault, and the count in ended", async (t) => {
  const file = await programFile(t);
  const definition = { ...rows, on: { event: { exec: [file] } } };
  const { spawn, started } = programRuns();
  const run = await start(t, definition, allowed(definition), {
    spawnProgram: spawn,
    limits: { exec: { waiting: 1 } },
  });
  await settled();
  for (const id of ["e1", "e2", "e3", "e4"]) {
    run.present.push(item(id));
    await run.change();
  }
  // One runs, one waits; the third and the fourth found the lane full.
  assert.equal(started.length, 1);
  run.signal();
  await sleep(50);
  // The program that is running is waited for.
  assert.equal(run.finished.done, false);
  assert.equal(run.out.types().includes("ended"), false);
  started[0].exit(0);
  assert.equal(await run.done, 0);
  assert.deepEqual(bare(run.out.state.lines, ["fields", "origin"]), [
    { type: "armed", commands: ["event"] },
    { type: "event", seq: 1, trigger: "rows" },
    { type: "event", seq: 2, trigger: "rows" },
    { type: "event", seq: 3, trigger: "rows" },
    { type: "fault", seq: 4, fault: { kind: "exec-overflow" } },
    { type: "event", seq: 5, trigger: "rows" },
    { type: "ended", reason: "stopped", unrun: 3 },
  ]);
  assert.equal(started.length, 1);
  assert.match(run.notices.join(""), /1 lines wait for their program/);
});

test(
  "a program that changed is not started: exec-changed, and its kind is off for the rest of the run",
  { skip: process.platform === "win32" },
  async (t) => {
    const file = await programFile(t);
    const definition = { ...rows, on: { event: { exec: [file] } } };
    const { spawn, started } = programRuns();
    const run = await start(t, definition, allowed(definition), {
      spawnProgram: spawn,
    });
    await settled();
    run.present.push(item("e1"));
    await run.change();
    await until(() => started.length === 1, "the first program");
    started[0].exit(0);
    await writeFile(file, "#!/bin/sh\nexit 1\n");
    run.present.push(item("e2"));
    await run.change();
    run.present.push(item("e3"));
    await run.change();
    run.signal();
    assert.equal(await run.done, 0);
    assert.deepEqual(bare(run.out.state.lines, ["fields", "origin"]), [
      { type: "armed", commands: ["event"] },
      { type: "event", seq: 1, trigger: "rows" },
      { type: "event", seq: 2, trigger: "rows" },
      { type: "fault", seq: 3, fault: { kind: "exec-changed", on: "event" } },
      { type: "event", seq: 4, trigger: "rows" },
      { type: "ended", reason: "stopped", unrun: 2 },
    ]);
    assert.equal(started.length, 1);
    assert.match(
      run.notices.join(""),
      /the program of on\.event is not what it was when the watcher started; it is not run again/,
    );
  },
);

test("the ending waits for the running program, then on.ended runs after the ended line; its failure is a notice", async (t) => {
  const file = await programFile(t);
  const definition = {
    ...rows,
    on: { event: { exec: [file] }, ended: { exec: [file, "ended"] } },
  };
  const { spawn, started } = programRuns();
  const run = await start(t, definition, allowed(definition), {
    spawnProgram: spawn,
  });
  await settled();
  run.present.push(item("e1"));
  await run.change();
  run.present.push(item("e2"));
  await run.change();
  run.signal();
  await sleep(50);
  // The first event's program still runs: no ended line yet, and no
  // program of on.ended.
  assert.equal(run.out.types().includes("ended"), false);
  assert.equal(started.length, 1);
  started[0].exit(0);
  await until(() => started.length === 2, "the program of on.ended");
  // The second event's program was never started: on.ended is next.
  assert.deepEqual(started[1].args, ["ended"]);
  const ended = run.out.state.lines.at(-1);
  assert.equal(ended.type, "ended");
  assert.equal(started[1].input, textOf(ended));
  await sleep(50);
  assert.equal(run.finished.done, false);
  started[1].exit(5);
  assert.equal(await run.done, 0);
  assert.deepEqual(bare(run.out.state.lines, ["fields", "origin"]), [
    { type: "armed", commands: ["event", "ended"] },
    { type: "event", seq: 1, trigger: "rows" },
    { type: "event", seq: 2, trigger: "rows" },
    { type: "ended", reason: "stopped", unrun: 1 },
  ]);
  assert.match(
    run.notices.join(""),
    /the program of on\.ended failed \(exit\)/,
  );
});

test("on.ended does not run where the watch could not be armed", async (t) => {
  const file = await programFile(t);
  const definition = {
    ...rows,
    on: { ended: { exec: [file] } },
  };
  const { spawn, started } = programRuns();
  const adapter = tab(() => []);
  adapter.getBrowserStatus = async () => ({ available: false });
  const run = await start(t, definition, allowed(definition), {
    spawnProgram: spawn,
    adapter,
  });
  assert.equal(await run.done, 1);
  assert.deepEqual(run.out.state.lines, []);
  assert.deepEqual(started, []);
});

test("--dry-run prints the programs a start would run, starts none, and needs no --allow-exec", async (t) => {
  const file = await programFile(t);
  const definition = {
    ...rows,
    on: { event: { exec: [file, "a", "b"] }, ended: { exec: [file] } },
  };
  const { spawn, started } = programRuns();
  const run = await start(
    t,
    definition,
    { "dry-run": true },
    { spawnProgram: spawn, adapter: tab(() => [item("e1")]) },
  );
  assert.equal(await run.done, 0);
  const lines = run.out.state.lines;
  assert.deepEqual(bare(lines.slice(0, 2), ["sha256"]), [
    { type: "program", on: "event", path: file, arguments: 2 },
    { type: "program", on: "ended", path: file, arguments: 0 },
  ]);
  assert.match(lines[0].sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(
    lines.slice(2).map(({ type }) => type),
    ["match", "trigger", "ended"],
  );
  assert.deepEqual(started, []);
  assert.match(run.notices.join(""), /on\.event would run /);
  // Given, the option must still be the file's hash.
  const wrong = await start(
    t,
    definition,
    { "dry-run": true, "allow-exec": "0".repeat(64) },
    { spawnProgram: spawn },
  );
  assert.equal(await wrong.done, 1);
});

test('with "afterGap": "fire" a key is kept only once its program is about to start, and a line that got none is found again', async (t) => {
  const file = await programFile(t);
  const stateDir = await stateDirectory(t);
  const definition = { ...kept, on: { event: { exec: [file] } } };
  const present = [];
  const first = programRuns();
  const run = await start(t, definition, allowed(definition), {
    stateDir,
    spawnProgram: first.spawn,
    adapter: tab(() => present),
    limits: { saveEveryMs: 10 },
  });
  await settled();
  present.push(item("e1"));
  await run.change();
  await until(() => first.started.length === 1, "the first program");
  // Written down before the program was started, with the word that one
  // is under way.
  assert.equal(await savedKeys(stateDir), 1);
  assert.equal((await savedState(stateDir)).unfinished, true);
  first.started[0].exit(0);
  present.push(item("e2"));
  await run.change();
  await until(() => first.started.length === 2, "the second program");
  present.push(item("e3"));
  await run.change();
  await sleep(60);
  // e3's line was taken long ago, and its key is not on disk: its
  // program has not started.
  assert.equal(await savedKeys(stateDir), 2);
  run.signal();
  await sleep(30);
  first.started[1].exit(0);
  assert.equal(await run.done, 0);
  assert.deepEqual(bare(run.out.state.lines, ["fields", "origin"]), [
    { type: "armed", afterGap: "fire", commands: ["event"] },
    { type: "event", seq: 1, trigger: "rows" },
    { type: "event", seq: 2, trigger: "rows" },
    { type: "event", seq: 3, trigger: "rows" },
    { type: "ended", reason: "stopped", unrun: 1 },
  ]);
  assert.equal(await savedKeys(stateDir), 2);
  assert.equal((await savedState(stateDir)).unfinished, undefined);

  // The next run finds e3 again, late, and it gets its program then.
  const second = programRuns();
  const again = await start(t, definition, allowed(definition), {
    stateDir,
    spawnProgram: second.spawn,
    adapter: tab(() => present),
    limits: { saveEveryMs: 10 },
  });
  await settled(again);
  await again.change();
  await until(() => second.started.length === 1, "the late program");
  assert.equal(
    second.started[0].input,
    textOf(again.out.state.lines.find(({ type }) => type === "event")),
  );
  second.started[0].exit(0);
  again.signal();
  assert.equal(await again.done, 0);
  assert.deepEqual(bare(again.out.state.lines, ["origin"]), [
    {
      type: "armed",
      afterGap: "fire",
      resumed: ["rows"],
      commands: ["event"],
    },
    {
      type: "event",
      seq: 1,
      trigger: "rows",
      fields: { text: "text of e3" },
      late: true,
    },
    { type: "ended", reason: "stopped" },
  ]);
  assert.equal(await savedKeys(stateDir), 3);
});

test("a watcher that died while a program ran says so at the next start, once", async (t) => {
  const file = await programFile(t);
  const stateDir = await stateDirectory(t);
  const definition = {
    ...kept,
    on: { event: { exec: [file] }, fault: { exec: [file, "fault"] } },
  };
  const present = [];
  const first = programRuns();
  const run = await start(t, definition, allowed(definition), {
    stateDir,
    spawnProgram: first.spawn,
    adapter: tab(() => present),
  });
  await settled();
  present.push(item("e1"));
  await run.change();
  await until(() => first.started.length === 1, "the program");
  // What is on disk now is what a watcher that died here would leave.
  const stateFile = path.join(nameDirectory(stateDir), "state.json");
  const died = await readFile(stateFile, "utf8");
  assert.equal(JSON.parse(died).unfinished, true);
  first.started[0].exit(0);
  run.signal();
  assert.equal(await run.done, 0);
  await writeFile(stateFile, died);

  const second = programRuns();
  const again = await start(t, definition, allowed(definition), {
    stateDir,
    spawnProgram: second.spawn,
    adapter: tab(() => present),
    limits: { saveEveryMs: 10 },
  });
  await settled(again);
  await until(() => second.started.length === 1, "the program of on.fault");
  assert.deepEqual(second.started[0].args, ["fault"]);
  // While that program runs, the disk says one is under way; once it has
  // ended, nothing does: the word of the run before went with the line.
  assert.equal((await savedState(stateDir)).unfinished, true);
  second.started[0].exit(0);
  for (let waited = 0; waited < 2000; waited += 10) {
    if ((await savedState(stateDir)).unfinished === undefined) {
      break;
    }
    await sleep(10);
  }
  assert.equal((await savedState(stateDir)).unfinished, undefined);
  again.signal();
  assert.equal(await again.done, 0);
  // e1 was kept before its program started: it is not reported again.
  assert.deepEqual(bare(again.out.state.lines, ["origin"]), [
    {
      type: "armed",
      afterGap: "fire",
      resumed: ["rows"],
      commands: ["event", "fault"],
    },
    { type: "fault", seq: 1, fault: { kind: "exec-unknown" } },
    { type: "ended", reason: "stopped" },
  ]);
});

test('under refire "onReturn" a key that came back while its first line waits is not kept by the first line\'s save', async (t) => {
  const file = await programFile(t);
  const stateDir = await stateDirectory(t);
  const definition = {
    ...kept,
    triggers: [{ ...kept.triggers[0], refire: "onReturn" }],
    on: { event: { exec: [file] } },
  };
  const present = [];
  const { spawn, started } = programRuns();
  const run = await start(t, definition, allowed(definition), {
    stateDir,
    spawnProgram: spawn,
    adapter: tab(() => present),
    limits: { saveEveryMs: 10 },
  });
  await settled();
  present.push(item("e0"));
  await run.change();
  await until(() => started.length === 1, "the program of e0");
  // e1 comes, goes and comes back while e0's program runs: two lines of
  // one key wait.
  present.push(item("e1"));
  await run.change();
  present.pop();
  await run.change();
  present.push(item("e1"));
  await run.change();
  assert.deepEqual(
    run.out.state.lines.map(({ type }) => type),
    ["armed", "event", "event", "event"],
  );
  assert.equal(await savedKeys(stateDir), 1);
  started[0].exit(0);
  await until(() => started.length === 2, "the first program of e1");
  await sleep(40);
  // Its second line still waits: the key is not kept yet.
  assert.equal(await savedKeys(stateDir), 1);
  started[1].exit(0);
  await until(() => started.length === 3, "the second program of e1");
  assert.equal(await savedKeys(stateDir), 2);
  started[2].exit(0);
  run.signal();
  assert.equal(await run.done, 0);
});

test("--reconnect carries a line that waits for its program: it is not reported again, and its key is saved when its turn comes", async (t) => {
  const file = await programFile(t);
  const stateDir = await stateDirectory(t);
  const definition = {
    ...kept,
    on: { event: { exec: [file] }, fault: { exec: [file, "fault"] } },
  };
  const present = [];
  const adapter = tab(() => present);
  const { spawn, started } = programRuns();
  const run = await start(
    t,
    definition,
    { ...allowed(definition), reconnect: true },
    {
      stateDir,
      spawnProgram: spawn,
      adapter,
      limits: { ...SOON, saveEveryMs: 10 },
    },
  );
  await settled();
  present.push(item("e1"));
  await run.change();
  present.push(item("e2"));
  await run.change();
  assert.equal(started.length, 1);
  lose(adapter, "own-1");
  await until(() => run.out.types().includes("recovered"), "recovered");
  await run.change();
  // Both are on the new page; neither is reported again.
  assert.deepEqual(run.out.types(), [
    "armed",
    "event",
    "event",
    "fault",
    "recovered",
  ]);
  // e2 still waits behind e1's program, and is not on disk.
  assert.equal(await savedKeys(stateDir), 1);
  started[0].exit(0);
  await until(() => started.length === 2, "the program of e2");
  assert.equal(started[1].input, textOf(run.out.state.lines[2]));
  assert.equal(await savedKeys(stateDir), 2);
  started[1].exit(0);
  // The lost tab is a fault line, and on.fault runs for it in its turn.
  await until(() => started.length === 3, "the program of on.fault");
  assert.equal(started[2].input, textOf(run.out.state.lines[3]));
  assert.equal(run.out.state.lines[3].fault.kind, "tab-lost");
  started[2].exit(0);
  run.signal();
  assert.equal(await run.done, 0);
});

test("--reconnect without kept keys does not run a program twice for an item that shows up after the new tab's baseline", async (t) => {
  const file = await programFile(t);
  const definition = { ...rows, on: { event: { exec: [file] } } };
  const present = [];
  const adapter = tab(() => present);
  const { spawn, started } = programRuns();
  const run = await start(
    t,
    definition,
    { ...allowed(definition), reconnect: true },
    { spawnProgram: spawn, adapter, limits: SOON },
  );
  await settled();
  present.push(item("e1"));
  await run.change();
  await until(() => started.length === 1, "the first program");
  started[0].exit(0);
  // The tab goes, and the new page shows e1 only after its baseline.
  lose(adapter, "own-1");
  present.length = 0;
  await until(() => run.out.types().includes("recovered"), "recovered");
  present.push(item("e1"));
  await run.change();
  present.push(item("e2"));
  await run.change();
  await until(() => started.length === 2, "the program of e2");
  started[1].exit(0);
  run.signal();
  assert.equal(await run.done, 0);
  assert.deepEqual(bare(run.out.state.lines, ["origin"]), [
    { type: "armed", commands: ["event"] },
    { type: "event", seq: 1, trigger: "rows", fields: { text: "text of e1" } },
    { type: "fault", seq: 2, fault: { kind: "tab-lost" } },
    { type: "recovered", seq: 3, commands: ["event"] },
    { type: "event", seq: 4, trigger: "rows", fields: { text: "text of e2" } },
    { type: "ended", reason: "stopped" },
  ]);
  assert.equal(started.length, 2);
});

test("watch stop waits for the running program, and watch stop --now ends it and runs no on.ended", async (t) => {
  const file = await programFile(t);
  const stateDir = await stateDirectory(t);
  const definition = {
    ...rows,
    on: { event: { exec: [file] }, ended: { exec: [file, "ended"] } },
  };
  const waited = programRuns();
  const run = await start(t, definition, allowed(definition), {
    stateDir,
    spawnProgram: waited.spawn,
    limits: FAST,
  });
  await settled();
  run.present.push(item("e1"));
  await run.change();
  // Longer than watch stop waits for a watcher that runs no program.
  const stopping = await admin(t, stateDir, ["stop", "inbox"]);
  await sleep(800);
  assert.equal(stopping.finished.done, false);
  assert.equal(run.finished.done, false);
  waited.started[0].exit(0);
  await until(() => waited.started.length === 2, "the program of on.ended");
  waited.started[1].exit(0);
  assert.equal(await stopping.done, 0);
  assert.equal(await run.done, 0);
  assert.deepEqual(run.out.types(), ["armed", "event", "ended"]);

  const cut = programRuns();
  const second = await start(t, definition, allowed(definition), {
    stateDir,
    spawnProgram: cut.spawn,
    limits: { ...FAST, exec: EXEC_QUICK },
  });
  await settled(second);
  second.present.push(item("e1"));
  await second.change();
  assert.equal(cut.started.length, 1);
  const now = await admin(t, stateDir, ["stop", "inbox"], { now: true });
  assert.equal(await now.done, 0);
  assert.equal(await second.done, 0);
  assert.deepEqual(bare(second.out.state.lines, ["fields", "origin"]), [
    { type: "armed", commands: ["event", "ended"] },
    { type: "event", seq: 1, trigger: "rows" },
    {
      type: "fault",
      seq: 2,
      fault: { kind: "exec-failed", on: "event", of: 1, reason: "stopped" },
    },
    { type: "ended", reason: "stopped" },
  ]);
  // The program of on.ended was not started.
  assert.equal(cut.started.length, 1);
  assert.deepEqual(await readdir(path.join(stateDir, "watch")), [
    "w-inbox.lock",
  ]);
});

test("a line the lane refused does not keep a later appearance of its key off the disk", async (t) => {
  const file = await programFile(t);
  const stateDir = await stateDirectory(t);
  const definition = {
    ...kept,
    triggers: [{ ...kept.triggers[0], refire: "onReturn" }],
    on: { event: { exec: [file] } },
  };
  const present = [];
  const { spawn, started } = programRuns();
  const run = await start(t, definition, allowed(definition), {
    stateDir,
    spawnProgram: spawn,
    adapter: tab(() => present),
    limits: { saveEveryMs: 10, exec: { waiting: 1 } },
  });
  await settled();
  present.push(item("e0"));
  await run.change();
  await until(() => started.length === 1, "the program of e0");
  present.push(item("e1"));
  await run.change();
  // e2 comes while one runs and one waits: no program for this
  // appearance, and its key is not kept.
  present.push(item("e2"));
  await run.change();
  await until(() => started.length === 1, "the first program");
  started[0].exit(0);
  await until(() => started.length === 2, "the program of e1");
  started[1].exit(0);
  await sleep(40);
  assert.equal(started.length, 2);
  assert.equal(await savedKeys(stateDir), 2);
  // It goes and comes back: this appearance gets its program, and is
  // kept from the moment that starts.
  present.pop();
  await run.change();
  present.push(item("e2"));
  await run.change();
  await until(() => started.length === 3, "the program of e2");
  assert.equal(await savedKeys(stateDir), 3);
  started[2].exit(0);
  run.signal();
  assert.equal(await run.done, 0);
  assert.equal(run.out.state.lines.at(-1).unrun, 1);
  assert.equal(await savedKeys(stateDir), 3);
});

test("a request to stop is heard before a line's key is written down, and the line is found again", async (t) => {
  const file = await programFile(t);
  const stateDir = await stateDirectory(t);
  const definition = { ...kept, on: { event: { exec: [file] } } };
  const present = [];
  const { spawn, started } = programRuns();
  // A watcher that looks for the request only once a minute, and before
  // each start of a program.
  const run = await start(t, definition, allowed(definition), {
    stateDir,
    spawnProgram: spawn,
    adapter: tab(() => present),
    limits: { stopLookMs: 60_000, saveEveryMs: 10 },
  });
  await settled();
  present.push(item("e1"));
  await run.change();
  present.push(item("e2"));
  await run.change();
  assert.equal(started.length, 1);
  const stopping = await admin(t, stateDir, ["stop", "inbox"]);
  await sleep(100);
  assert.equal(run.finished.done, false);
  // The first program ends, and the second is about to start: the
  // request is there.
  started[0].exit(0);
  assert.equal(await run.done, 0);
  assert.equal(await stopping.done, 0);
  assert.equal(started.length, 1);
  assert.equal(run.out.state.lines.at(-1).unrun, 1);
  assert.equal(await savedKeys(stateDir), 1);
});

test("a program that could not be started leaves its line without one: counted, and its key not kept", async (t) => {
  const file = await programFile(t);
  const stateDir = await stateDirectory(t);
  const definition = { ...kept, on: { event: { exec: [file] } } };
  const present = [];
  const run = await start(t, definition, allowed(definition), {
    stateDir,
    spawnProgram: () => {
      throw Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
    },
    adapter: tab(() => present),
    limits: { saveEveryMs: 10 },
  });
  await settled();
  present.push(item("e1"));
  await run.change();
  await until(() => run.out.types().includes("fault"), "the fault");
  run.signal();
  assert.equal(await run.done, 0);
  assert.deepEqual(bare(run.out.state.lines, ["fields", "origin"]), [
    { type: "armed", afterGap: "fire", commands: ["event"] },
    { type: "event", seq: 1, trigger: "rows" },
    {
      type: "fault",
      seq: 2,
      fault: { kind: "exec-failed", on: "event", of: 1, reason: "spawn" },
    },
    { type: "ended", reason: "stopped", unrun: 1 },
  ]);
  assert.equal(await savedKeys(stateDir), 0);
  assert.equal((await savedState(stateDir)).unfinished, undefined);
});

test("a program of the run before is said to be unknown also by a watch file that has no on any more, and on.ended leaves word while it runs", async (t) => {
  const file = await programFile(t);
  const stateDir = await stateDirectory(t);
  const definition = { ...kept, on: { ended: { exec: [file] } } };
  const { spawn, started } = programRuns();
  const run = await start(t, definition, allowed(definition), {
    stateDir,
    spawnProgram: spawn,
    limits: { saveEveryMs: 10 },
  });
  await settled();
  run.signal();
  await until(() => started.length === 1, "the program of on.ended");
  // What a watcher that died here would leave.
  const stateFile = path.join(nameDirectory(stateDir), "state.json");
  const died = await readFile(stateFile, "utf8");
  assert.equal(JSON.parse(died).unfinished, true);
  started[0].exit(0);
  assert.equal(await run.done, 0);
  assert.equal((await savedState(stateDir)).unfinished, undefined);
  await writeFile(stateFile, died);

  const again = await start(t, kept, {}, { stateDir });
  await settled(again);
  await until(() => again.out.types().includes("fault"), "the fault");
  again.signal();
  assert.equal(await again.done, 0);
  assert.deepEqual(bare(again.out.state.lines, ["origin"]), [
    { type: "armed", afterGap: "fire", resumed: ["rows"] },
    { type: "fault", seq: 1, fault: { kind: "exec-unknown" } },
    { type: "ended", reason: "stopped" },
  ]);
  assert.equal((await savedState(stateDir)).unfinished, undefined);
});

test("a fault line that stdout had not taken when the watcher ended is counted as not run", async (t) => {
  const file = await programFile(t);
  const definition = {
    ...rows,
    on: { event: { exec: [file] }, fault: { exec: [file, "fault"] } },
  };
  const { spawn, started } = programRuns();
  const run = await start(t, definition, allowed(definition), {
    spawnProgram: spawn,
  });
  await settled();
  run.present.push(item("e1"));
  await run.change();
  // The reader holds the pipe; the program fails, and its fault line
  // waits behind nothing but the reader.
  run.out.state.stalled = true;
  started[0].exit(1);
  await sleep(30);
  run.signal();
  // The last lines were not taken in time.
  assert.equal(await run.done, 1);
  run.out.resume();
  await until(() => run.out.types().includes("ended"), "the ended line");
  assert.deepEqual(bare(run.out.state.lines.slice(2), ["fields"]), [
    {
      type: "fault",
      seq: 2,
      fault: {
        kind: "exec-failed",
        on: "event",
        of: 1,
        reason: "exit",
        code: 1,
      },
    },
    { type: "ended", reason: "stopped", unrun: 1 },
  ]);
  // on.fault was not started for it.
  assert.equal(started.length, 1);
});

test("--reconnect without kept keys carries a key that left, where its trigger never reports a key twice", async (t) => {
  const file = await programFile(t);
  const never = {
    ...rows,
    triggers: [{ ...rows.triggers[0], refire: "never" }],
    on: { event: { exec: [file] } },
  };
  const returning = { ...rows, on: { event: { exec: [file] } } };
  // e1 gets its program, is seen to leave, the tab is lost, and e1 shows
  // up after the new tab's baseline: how many events for it in all.
  const eventsFor = async (definition) => {
    const present = [];
    const adapter = tab(() => present);
    const { spawn, started } = programRuns();
    const run = await start(
      t,
      definition,
      { ...allowed(definition), reconnect: true },
      { spawnProgram: spawn, adapter, limits: SOON },
    );
    await settled(run);
    present.push(item("e1"));
    await run.change();
    await until(() => started.length === 1, "the first program");
    started[0].exit(0);
    present.length = 0;
    await run.change();
    lose(adapter, "own-1");
    await until(() => run.out.types().includes("recovered"), "recovered");
    present.push(item("e1"));
    await run.change();
    await sleep(40);
    for (const program of started.slice(1)) {
      program.exit(0);
    }
    run.signal();
    assert.equal(await run.done, 0);
    return run.out.types().filter((type) => type === "event").length;
  };
  assert.equal(await eventsFor(never), 1);
  // Under onReturn a key that left and came back is a new appearance.
  assert.equal(await eventsFor(returning), 2);
});

// The package carries no docs folder, so "watch --help" is what an agent
// or a person can read about the file where the command is installed.
test("watch --help names every field of the watch file, and its example is one the command takes", async (t) => {
  const help = watchUsage();
  const lines = help.split("\n");
  for (const field of FILE_FIELDS) {
    assert.ok(
      lines.some((line) => line.startsWith(`  ${field} `)),
      `watch --help describes ${field}`,
    );
  }

  const start = lines.indexOf("  {");
  const end = lines.indexOf("  }", start);
  const example = JSON.parse(lines.slice(start, end + 1).join("\n"));
  const directory = await mkdtemp(path.join(tmpdir(), "watch-help-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "thread.json");
  await writeFile(file, JSON.stringify(example));
  // Started as the help says: for the next reply, and as a monitor.
  for (const options of [{ once: true, timeout: "2h" }, { timeout: "29m" }]) {
    const plan = await readWatchPlan([file], options);
    assert.equal(plan.name, "thread");
    assert.equal(plan.afterGap, "fire");
    new WatchRegistry({
      browserAdapter: createFakeManager(),
      getTools: () => new Map(),
      allowReactions: false,
    }).prepare(plan.arm, undefined);
  }
});

// A trigger with a program of its own, which is given the ticket's key,
// beside a trigger that has none.
const board = (file, on = {}, more = {}) => ({
  url: "https://example.com/inbox",
  triggers: [
    {
      name: "updated",
      items: ".ticket",
      fields: {
        key: { selector: ".key", match: "[A-Z]{2,10}-[0-9]{1,7}" },
        at: { attr: "data-at" },
      },
      key: ["key", "at"],
      on: {
        exec: [file, "--key", "{key}"],
        env: { WATCH_TICKET: "{key}" },
        per: ["key"],
        ...on,
      },
    },
    { name: "rows", items: ".row" },
  ],
  ...more,
});
const ticket = (ref, key, at = "1") => item(ref, { key, at });
// One run of a board: what each trigger sees is the test's to change.
async function boardRun(t, definition, options, extra = {}) {
  const seen = { updated: [], rows: [] };
  const { spawn, started } = programRuns();
  const run = await start(t, definition, options ?? allowed(definition), {
    adapter: tab((name) => seen[name]),
    spawnProgram: spawn,
    ...extra,
  });
  return { run, seen, started };
}
const linesOf = (run, type) =>
  run.out.state.lines.filter((line) => line.type === type);

test("a trigger's own program is given the id as an argument and a variable, and nothing to read", async (t) => {
  const file = await programFile(t);
  const definition = board(
    file,
    {},
    { on: { event: { exec: [file, "--row"] } } },
  );
  const { run, seen, started } = await boardRun(t, definition, undefined, {
    homeDirectory: "/home/of/the/user",
    env: { MARK: "as it was" },
  });
  await settled();
  assert.deepEqual(run.out.state.lines[0].commands, [
    "event",
    "trigger:updated",
  ]);
  assert.match(
    run.notices.join(""),
    /trigger updated runs .* with 2 arguments, 1 of them from the page \(key\), and 1 variable from the page \(WATCH_TICKET\)/,
  );

  seen.updated.push(ticket("t1", "ABC-12"));
  await run.change();
  await until(() => started.length === 1, "the trigger's program");
  const [first] = started;
  assert.equal(first.file, file);
  assert.deepEqual(first.args, ["--key", "ABC-12"]);
  assert.equal(first.options.shell, false);
  assert.equal(first.options.cwd, "/home/of/the/user");
  // The watcher's own environment, and the variable for that program
  // alone.
  assert.equal(first.options.env.MARK, "as it was");
  assert.equal(first.options.env.WATCH_TICKET, "ABC-12");
  // Nothing of the page beside the id: the line is not handed over.
  assert.equal(first.input, "");
  first.exit(0);

  // A trigger without a program of its own gets the file's, as before,
  // with its line and no variable; the trigger's own took its place for
  // the trigger's event, and was not followed by it.
  seen.rows.push(item("r1", { text: "a row" }));
  await run.change();
  await until(() => started.length === 2, "the file's program");
  assert.deepEqual(started[1].args, ["--row"]);
  assert.equal(started[1].options.env.WATCH_TICKET, undefined);
  assert.equal(started[1].input, textOf(linesOf(run, "event")[1]));
  started[1].exit(0);
  run.signal();
  assert.equal(await run.done, 0);
  assert.equal(started.length, 2);
  const [ended] = linesOf(run, "ended");
  assert.equal(ended.skipped, undefined);
  assert.equal(ended.rejected, undefined);

  // Asked for, the line is given: it is text from the page.
  const asked = await boardRun(t, board(file, { stdin: "event" }));
  await settled();
  asked.seen.updated.push(ticket("t1", "ABC-12"));
  await asked.run.change();
  await until(() => asked.started.length === 1, "the program");
  assert.equal(asked.started[0].input, textOf(linesOf(asked.run, "event")[0]));
  asked.started[0].exit(0);
  asked.run.signal();
  assert.equal(await asked.run.done, 0);
});

test("a value that is no id, or does not match its pattern, starts no program and is said once in a while", async (t) => {
  const file = await programFile(t);
  const definition = board(
    file,
    {},
    { on: { event: { exec: [file, "--row"] } } },
  );
  const { run, seen, started } = await boardRun(t, definition);
  await settled();
  for (const [ref, key] of [
    ["t1", "ABC-12; rm -rf ~"],
    ["t2", "--help"],
    ["t3", "abc-12"],
  ]) {
    seen.updated.push(ticket(ref, key));
    await run.change();
  }
  // The events are reported as ever: it is the program that is not
  // started, neither the trigger's nor the file's in its place.
  assert.deepEqual(
    linesOf(run, "event").map((line) => line.fields.key),
    ["ABC-12; rm -rf ~", "--help", "abc-12"],
  );
  assert.deepEqual(started, []);
  // One line says so, with the field's name and never its value.
  const faults = linesOf(run, "fault");
  assert.deepEqual(bare(faults, ["seq"]), [
    {
      type: "fault",
      fault: {
        kind: "exec-rejected",
        trigger: "updated",
        of: linesOf(run, "event")[0].seq,
        field: "key",
      },
    },
  ]);
  assert.doesNotMatch(JSON.stringify(faults), /rm -rf/);

  // One that is an id starts its program as ever.
  seen.updated.push(ticket("t4", "ABC-12"));
  await run.change();
  await until(() => started.length === 1, "the program");
  assert.deepEqual(started[0].args, ["--key", "ABC-12"]);
  started[0].exit(0);
  run.signal();
  assert.equal(await run.done, 0);
  const [ended] = linesOf(run, "ended");
  assert.equal(ended.rejected, 3);
  assert.equal(ended.unrun, undefined);
});

test("one thing has one program at a time, and no other for a while after", async (t) => {
  const file = await programFile(t);
  const { run, seen, started } = await boardRun(
    t,
    board(file, { minIntervalMs: 60_000 }),
  );
  await settled();
  seen.updated.push(ticket("t1", "ABC-1", "1"));
  await run.change();
  await until(() => started.length === 1, "the first program");
  // The same ticket again while its program runs, and another ticket.
  seen.updated.push(ticket("t2", "ABC-1", "2"), ticket("t3", "ABC-2", "1"));
  await run.change();
  started[0].exit(0);
  await until(() => started.length === 2, "the other ticket's program");
  assert.deepEqual(started[1].args, ["--key", "ABC-2"]);
  started[1].exit(0);
  // And again once it has ended, within the time between two starts.
  seen.updated.push(ticket("t4", "ABC-1", "3"));
  await run.change();
  await sleep(60);
  assert.equal(started.length, 2);
  // Every event was reported all the same.
  assert.equal(linesOf(run, "event").length, 4);
  run.signal();
  assert.equal(await run.done, 0);
  const [ended] = linesOf(run, "ended");
  assert.equal(ended.skipped, 2);
  assert.equal(ended.unrun, undefined);

  // With no time between starts, the thing gets its program again once
  // the one before has ended.
  const again = await boardRun(t, board(file));
  await settled();
  again.seen.updated.push(ticket("t1", "ABC-1", "1"));
  await again.run.change();
  await until(() => again.started.length === 1, "the first program");
  again.started[0].exit(0);
  await sleep(20);
  again.seen.updated.push(ticket("t2", "ABC-1", "2"));
  await again.run.change();
  await until(() => again.started.length === 2, "the second program");
  again.started[1].exit(0);
  again.run.signal();
  assert.equal(await again.run.done, 0);
  assert.equal(linesOf(again.run, "ended")[0].skipped, undefined);
});

test("a trigger's program that starts too often is turned off, and the others go on", async (t) => {
  const file = await programFile(t);
  const definition = board(
    file,
    {},
    { on: { event: { exec: [file, "--row"] } } },
  );
  const { run, seen, started } = await boardRun(t, definition, undefined, {
    limits: { action: { starts: 2 } },
  });
  await settled();
  for (const [index, key] of ["ABC-1", "ABC-2", "ABC-3", "ABC-4"].entries()) {
    seen.updated.push(ticket(`t${index}`, key));
    await run.change();
    if (index < 2) {
      await until(() => started.length === index + 1, "a program");
      started[index].exit(0);
      await sleep(20);
    }
  }
  await sleep(40);
  assert.equal(started.length, 2);
  assert.deepEqual(bare(linesOf(run, "fault"), ["seq"]), [
    { type: "fault", fault: { kind: "exec-max-runs", trigger: "updated" } },
  ]);
  assert.match(
    run.notices.join(""),
    /the program of trigger updated was started, or tried, 2 times in 10 minutes; it is not run again/,
  );
  // The file's program for the other trigger is as it was.
  seen.rows.push(item("r1"));
  await run.change();
  await until(() => started.length === 3, "the file's program");
  assert.deepEqual(started[2].args, ["--row"]);
  started[2].exit(0);
  run.signal();
  assert.equal(await run.done, 0);
  const [ended] = linesOf(run, "ended");
  // The one that found the limit, and the one after it.
  assert.equal(ended.skipped, 2);
  assert.equal(ended.unrun, undefined);
});

test("--dry-run shows what a trigger's program would be given, and starts nothing", async (t) => {
  const file = await programFile(t);
  const definition = board(file);
  const seen = {
    updated: [ticket("t1", "ABC-12"), ticket("t2", "not a key")],
    rows: [item("r1")],
  };
  const { spawn, started } = programRuns();
  // No permission is needed for a dry run.
  const run = await start(
    t,
    definition,
    { "dry-run": true },
    { adapter: tab((name) => seen[name]), spawnProgram: spawn },
  );
  assert.equal(await run.done, 0);
  assert.deepEqual(started, []);
  assert.deepEqual(bare(linesOf(run, "program")), [
    {
      type: "program",
      on: "trigger:updated",
      path: file,
      sha256: linesOf(run, "program")[0].sha256,
      arguments: 2,
      fromPage: ["key"],
    },
  ]);
  assert.deepEqual(
    linesOf(run, "match").map(({ trigger, exec, env, rejected }) => ({
      trigger,
      exec,
      env,
      rejected,
    })),
    [
      {
        trigger: "updated",
        exec: [file, "--key", "ABC-12"],
        env: { WATCH_TICKET: "ABC-12" },
        rejected: undefined,
      },
      {
        trigger: "updated",
        exec: undefined,
        env: undefined,
        rejected: ["key"],
      },
      { trigger: "rows", exec: undefined, env: undefined, rejected: undefined },
    ],
  );
});

test("a trigger's program needs the permission a file's program needs, and watch allow shows what it is given", async (t) => {
  const file = await programFile(t);
  const definition = board(file);
  const refused = async (given, options, pattern) => {
    const { run, started } = await boardRun(t, given, options);
    assert.equal(await run.done, 1);
    assert.match(run.notices.join(""), pattern);
    assert.deepEqual(run.adapter.opened, []);
    assert.deepEqual(started, []);
  };
  await refused(
    definition,
    {},
    /this watch file starts programs \(on\)\. Read it, and if that is what you want, allow this content with --allow-exec [0-9a-f]{64}/,
  );
  await refused(
    definition,
    { ...allowed(definition), once: true },
    /a watch file with on does not go with --once/,
  );
  // What the file may not say is said before anything is opened.
  const embedded = board(file, { exec: [file, "--key={key}"] });
  await refused(embedded, allowed(embedded), /inside a longer string/);
  const missing = board(path.join(path.dirname(file), "gone"));
  await refused(
    missing,
    allowed(missing),
    /the program of trigger updated, .*gone, cannot be used: it cannot be found/,
  );

  // Kept with watch allow, which shows where each value from the page
  // goes and what it must look like.
  const { home, write } = await homeFolder(t);
  const stateDir = await stateDirectory(t);
  await write("board", definition);
  const command = (positional, options = {}) =>
    start(t, {}, options, {
      home,
      stateDir,
      positional,
      adapter: tab(() => []),
    });
  const shown = await command(["allow", "board"]);
  assert.equal(await shown.done, 0);
  const [line] = shown.out.state.lines;
  assert.deepEqual(line.programs, [
    {
      on: "trigger:updated",
      path: file,
      sha256: line.programs[0].sha256,
      arguments: ["--key", "{key}"],
      env: { WATCH_TICKET: "{key}" },
      fromPage: { key: "[A-Z]{2,10}-[0-9]{1,7}" },
      stdin: "none",
    },
  ]);
  const confirmed = await command(["allow", "board"], {
    confirm: line.confirm,
  });
  assert.equal(await confirmed.done, 0);
  const run = await command(["board"]);
  await settled();
  assert.deepEqual(run.out.types(), ["armed"]);
  assert.deepEqual(run.out.state.lines[0].commands, ["trigger:updated"]);
  run.signal();
  assert.equal(await run.done, 0);

  // Removing what is kept for the name's runs does not take the
  // permission back, and says so.
  const verified = await command(["verify", "board"]);
  await verified.done;
  const removed = await command(["rm", "board"]);
  assert.equal(await removed.done, 0, removed.notices.join(""));
  assert.match(
    removed.notices.join(""),
    /what was kept for it is removed; the permission kept with watch allow stays \(watch allow --revoke board takes it back\)/,
  );
  // Nor does a removal that finds nothing say that nothing is there.
  const nothing = await command(["rm", "board"]);
  assert.equal(await nothing.done, 1);
  assert.match(
    nothing.notices.join(""),
    /nothing is kept for a watch named board; the permission kept with watch allow stays/,
  );
  const again = await command(["board"]);
  await settled();
  assert.deepEqual(again.out.types(), ["armed"]);
  again.signal();
  assert.equal(await again.done, 0);
});

test("an event that started no program because its value was refused is not for later", async (t) => {
  const file = await programFile(t);
  const stateDir = await stateDirectory(t);
  const definition = board(file, {}, { afterGap: "fire" });
  const first = await boardRun(t, definition, undefined, { stateDir });
  await settled();
  first.seen.updated.push(ticket("t1", "not a key"), ticket("t2", "ABC-7"));
  await first.run.change();
  await until(() => first.started.length === 1, "the program");
  first.started[0].exit(0);
  await sleep(20);
  first.run.signal();
  assert.equal(await first.run.done, 0);
  assert.equal(linesOf(first.run, "ended")[0].rejected, 1);

  // Started again with both still on the page: neither is new. One that
  // was refused is done with, as one whose program ran.
  const second = await boardRun(t, definition, undefined, { stateDir });
  second.seen.updated.push(ticket("t1", "not a key"), ticket("t2", "ABC-7"));
  await settled();
  await second.run.change();
  assert.deepEqual(second.out?.types?.() ?? second.run.out.types(), ["armed"]);
  assert.deepEqual(second.started, []);
  second.run.signal();
  assert.equal(await second.run.done, 0);
});

test("an event whose line is taken while the command ends keeps its claim to its trigger's program", async (t) => {
  const file = await programFile(t);
  const stateDir = await stateDirectory(t);
  const definition = board(file, {}, { afterGap: "fire" });
  const first = await boardRun(t, definition, undefined, {
    stateDir,
    limits: { flushMs: 500 },
  });
  await settled();
  // The reader stalls, a ticket comes, the watcher is told to stop, and
  // then the reader takes what was waiting: the line was taken, and its
  // program was never started.
  first.run.out.state.stalled = true;
  first.seen.updated.push(ticket("t1", "ABC-7"));
  await first.run.change();
  first.run.signal();
  await sleep(50);
  first.run.out.resume();
  assert.equal(await first.run.done, 0);
  assert.deepEqual(first.run.out.types(), ["armed", "event", "ended"]);
  assert.deepEqual(first.started, []);
  assert.equal(linesOf(first.run, "ended")[0].unrun, 1);

  // The next start finds it again, as late, and starts its program.
  const second = await boardRun(t, definition, undefined, { stateDir });
  second.seen.updated.push(ticket("t1", "ABC-7"));
  await settled();
  await until(() => second.started.length === 1, "the program");
  assert.deepEqual(second.started[0].args, ["--key", "ABC-7"]);
  assert.equal(linesOf(second.run, "event")[0].late, true);
  second.started[0].exit(0);
  await sleep(20);
  second.run.signal();
  assert.equal(await second.run.done, 0);
});

test("a thing that already waits or runs starts no second program, whatever the time between starts", async (t) => {
  const file = await programFile(t);
  // No time between starts: what holds a second program back here is
  // the first one alone.
  const { run, seen, started } = await boardRun(t, board(file));
  await settled();
  seen.updated.push(ticket("t1", "ABC-1", "1"));
  await run.change();
  await until(() => started.length === 1, "the first program");
  // While it runs: another ticket, which waits behind it, and then the
  // same two tickets again, one of which runs and one of which waits.
  seen.updated.push(ticket("t2", "ABC-2", "1"));
  await run.change();
  seen.updated.push(ticket("t3", "ABC-1", "2"), ticket("t4", "ABC-2", "2"));
  await run.change();
  assert.equal(started.length, 1);
  started[0].exit(0);
  await until(() => started.length === 2, "the waiting ticket's program");
  assert.deepEqual(started[1].args, ["--key", "ABC-2"]);
  started[1].exit(0);
  await sleep(40);
  assert.equal(started.length, 2);
  assert.equal(linesOf(run, "event").length, 4);
  // Once nothing waits or runs for it, it gets its program again.
  seen.updated.push(ticket("t5", "ABC-1", "3"));
  await run.change();
  await until(() => started.length === 3, "the next program");
  assert.deepEqual(started[2].args, ["--key", "ABC-1"]);
  started[2].exit(0);
  run.signal();
  assert.equal(await run.done, 0);
  assert.equal(linesOf(run, "ended")[0].skipped, 2);
});

test("a trigger's items are told apart for its program as the watch tells them apart", async (t) => {
  const file = await programFile(t);
  // Neither key nor per: every field is what an item is.
  const definition = {
    url: "https://example.com/inbox",
    triggers: [
      {
        name: "updated",
        items: ".ticket",
        fields: { key: { match: "[A-Z]+-[0-9]+" } },
        on: { exec: [file, "{key}"] },
      },
    ],
  };
  const { run, seen, started } = await boardRun(t, definition);
  await settled();
  // Two tickets at once are two things: the second is not passed over
  // for the first.
  seen.updated.push(item("t1", { key: "ABC-1" }), item("t2", { key: "ABC-2" }));
  await run.change();
  await until(() => started.length === 1, "the first program");
  started[0].exit(0);
  await until(() => started.length === 2, "the second program");
  started[1].exit(0);
  assert.deepEqual(
    started.map((program) => program.args),
    [["ABC-1"], ["ABC-2"]],
  );
  run.signal();
  assert.equal(await run.done, 0);
  assert.equal(linesOf(run, "ended")[0].skipped, undefined);
});

test("a program that could not be started does not hold its thing back, and is tried so often and no more", async (t) => {
  const file = await programFile(t);
  const definition = board(file, { minIntervalMs: 60_000 });
  const seen = { updated: [], rows: [] };
  const { spawn, started } = programRuns();
  let failing = true;
  const run = await start(t, definition, allowed(definition), {
    adapter: tab((name) => seen[name]),
    limits: { action: { starts: 4 } },
    // The system refuses to start it, for a while.
    spawnProgram: (...args) => {
      if (failing) {
        throw new Error("spawn EAGAIN");
      }
      return spawn(...args);
    },
  });
  await settled();
  const failures = () =>
    linesOf(run, "fault").filter((line) => line.fault.kind === "exec-failed")
      .length;
  for (const [index, key] of ["ABC-1", "ABC-2"].entries()) {
    seen.updated.push(ticket(`f${index}`, key));
    await run.change();
  }
  await until(() => failures() === 2, "two failures");
  // Nothing was started for ABC-1, so it gets its program at once, though
  // the time between two starts is a minute.
  failing = false;
  seen.updated.push(ticket("t1", "ABC-1", "2"));
  await run.change();
  await until(() => started.length === 1, "the program");
  assert.deepEqual(started[0].args, ["--key", "ABC-1"]);
  started[0].exit(0);
  await sleep(20);
  // The tries count towards the trigger's limit all the same: a program
  // that cannot be started is not tried without end. Two failed, one
  // started, one more fails, and the fifth is not tried.
  failing = true;
  seen.updated.push(ticket("f3", "ABC-3"));
  await run.change();
  await until(() => failures() === 3, "a third failure");
  seen.updated.push(ticket("f4", "ABC-4"));
  await run.change();
  await until(
    () =>
      linesOf(run, "fault").some((line) => line.fault.kind === "exec-max-runs"),
    "the limit",
  );
  assert.equal(failures(), 3);
  assert.match(
    run.notices.join(""),
    /was started, or tried, 4 times in 10 minutes; it is not run again/,
  );
  run.signal();
  assert.equal(await run.done, 0);
  const [ended] = linesOf(run, "ended");
  assert.equal(ended.unrun, 3);
  assert.equal(ended.skipped, 1);
});

test("a watch that runs by a kept permission gives its trigger's program the id as any other", async (t) => {
  const file = await programFile(t);
  const definition = board(file);
  const { home, write } = await homeFolder(t);
  const stateDir = await stateDirectory(t);
  await write("board", definition);
  const seen = { updated: [], rows: [] };
  const { spawn, started } = programRuns();
  const command = (positional, options = {}) =>
    start(t, {}, options, {
      home,
      stateDir,
      positional,
      adapter: tab((name) => seen[name]),
      spawnProgram: spawn,
    });
  const shown = await command(["allow", "board"]);
  assert.equal(await shown.done, 0);
  const confirmed = await command(["allow", "board"], {
    confirm: shown.out.state.lines[0].confirm,
  });
  assert.equal(await confirmed.done, 0);

  const run = await command(["board"]);
  await settled();
  seen.updated.push(ticket("t1", "ABC-12"), ticket("t2", "$(id)"));
  await run.change();
  await until(() => started.length === 1, "the program");
  assert.deepEqual(started[0].args, ["--key", "ABC-12"]);
  assert.equal(started[0].options.env.WATCH_TICKET, "ABC-12");
  assert.equal(started[0].input, "");
  started[0].exit(0);
  await sleep(20);
  run.signal();
  assert.equal(await run.done, 0);
  assert.equal(started.length, 1);
  assert.equal(linesOf(run, "ended")[0].rejected, 1);
});

// A template in a home folder, and the commands that make a watch from it
// and hold the watch to what it expects.
const checksTemplate = {
  template: {
    description: "A pull request's checks have finished",
    params: {
      number: {
        description: "the pull request's number",
        match: "[1-9][0-9]{0,6}",
      },
      state: {
        description: "the state to report",
        match: "[a-z]{1,20}",
        default: "failed",
      },
    },
    verified: { date: "2026-12-13", version: "0.7.0" },
  },
  url: "https://example.com/inbox?pull=${number}",
  triggers: [
    {
      name: "checks",
      items: ".check",
      fields: { name: { selector: ".name" }, state: { attr: "data-state" } },
      key: ["name"],
      where: { state: { includes: "${state}" } },
    },
  ],
  verify: { checks: { minRead: 2, fields: ["name", "state"] } },
};
async function templateHome(t, templates = { checks: checksTemplate }) {
  const made = await homeFolder(t);
  const folder = path.join(made.home, "templates");
  await mkdir(folder, { mode: 0o700 });
  for (const [name, definition] of Object.entries(templates)) {
    await writeFile(
      path.join(folder, `${name}.json`),
      JSON.stringify(definition),
    );
  }
  return { ...made, templates: folder };
}

test("watch templates lists them, and watch new makes a watch file from one", async (t) => {
  const { home, watches, templates } = await templateHome(t);
  const stateDir = await stateDirectory(t);
  const command = async (positional, options = {}, extra = {}) => {
    const run = await start(t, {}, options, {
      home,
      stateDir,
      positional,
      ...extra,
    });
    const code = await run.done;
    assert.deepEqual(run.adapter.opened, []);
    return { code, lines: run.out.state.lines, said: run.notices.join("") };
  };
  await writeFile(path.join(templates, "broken.json"), "{");

  const listed = await command(["templates"]);
  assert.equal(listed.code, 0);
  assert.deepEqual(
    listed.lines.filter((line) => line.source === "home"),
    [
      {
        type: "template",
        name: "broken",
        source: "home",
        error: "the template is not JSON",
      },
      {
        type: "template",
        name: "checks",
        source: "home",
        description: "A pull request's checks have finished",
        params: checksTemplate.template.params,
        verified: { date: "2026-12-13", version: "0.7.0" },
      },
    ],
  );
  assert.match(listed.said, /watch templates: broken cannot be used/);

  // One --param for each parameter, a value with "=" in it kept whole.
  const param = (...each) => ({
    options: { from: "checks", param: each.at(-1) },
    extra: {
      repeated: each.length > 1 ? ["param"] : [],
      values: { param: each },
    },
  });
  const make = (name, given, more = {}) =>
    command(["new", name], { ...given.options, ...more }, given.extra);
  const made = await make("pr-812", param("number=812"));
  assert.equal(made.code, 0, made.said);
  const file = path.join(watches, "pr-812.json");
  assert.deepEqual(made.lines, [
    {
      type: "watch",
      name: "pr-812",
      file,
      from: {
        template: "checks",
        sha256: made.lines[0].from.sha256,
        params: { number: "812", state: "failed" },
      },
    },
  ]);
  assert.match(made.said, /Try it: mcp-browser-dev-tools watch verify pr-812/);
  const written = JSON.parse(await readFile(file, "utf8"));
  assert.equal(written.url, "https://example.com/inbox?pull=812");
  assert.deepEqual(written.triggers[0].where, {
    state: { includes: "failed" },
  });
  assert.deepEqual(written.verify, checksTemplate.verify);
  if (process.platform !== "win32") {
    assert.equal((await stat(file)).mode & 0o777, 0o600);
  }
  // It is a watch as any other: listed, and run by its name.
  const ls = await command(["ls"]);
  assert.deepEqual(ls.lines, [{ name: "pr-812", state: "new", file }]);

  // Never over a file that is there, unless told to.
  const again = await make("pr-812", param("number=813"));
  assert.equal(again.code, 1);
  assert.match(again.said, /is there already; --replace makes it again/);
  assert.equal(JSON.parse(await readFile(file, "utf8")).url, written.url);

  // The owner adds what runs; made again, that is kept where what it is
  // given is as it was, with afterGap.
  const program = await programFile(t);
  const owned = structuredClone(written);
  owned.afterGap = "fire";
  owned.on = { ended: { exec: [program] } };
  owned.triggers[0].fields.name.match = "[a-z]{1,20}";
  owned.triggers[0].on = { exec: [program, "{name}"] };
  await writeFile(file, JSON.stringify(owned));
  const replaced = await make("pr-812", param("number=813", "state=passed"), {
    replace: true,
  });
  assert.equal(replaced.code, 0, replaced.said);
  assert.equal(replaced.lines[0].replaced, true);
  assert.equal(replaced.lines[0].dropped, undefined);
  // What differs from the file as it was, by its fields.
  assert.deepEqual(replaced.lines[0].changed.sort(), [
    "from",
    "triggers",
    "url",
  ]);
  const kept = JSON.parse(await readFile(file, "utf8"));
  assert.equal(kept.url, "https://example.com/inbox?pull=813");
  assert.deepEqual(kept.triggers[0].where, { state: { includes: "passed" } });
  assert.equal(kept.afterGap, "fire");
  assert.deepEqual(kept.on, owned.on);
  assert.deepEqual(kept.triggers[0].on, owned.triggers[0].on);
  assert.equal(kept.triggers[0].fields.name.match, "[a-z]{1,20}");

  // A template that reads other fields now gives the program something
  // else: its on is dropped, and said to be.
  const moved = structuredClone(checksTemplate);
  moved.triggers[0].fields.name.selector = ".title";
  moved.triggers.push({ name: "more", items: ".more" });
  await writeFile(path.join(templates, "checks.json"), JSON.stringify(moved));
  const dropped = await make("pr-812", param("number=813"), { replace: true });
  assert.equal(dropped.code, 0, dropped.said);
  assert.deepEqual(dropped.lines[0].dropped, ["on", "triggers.checks.on"]);
  assert.match(dropped.said, /triggers\.checks\.on was not kept/);
  const fresh = JSON.parse(await readFile(file, "utf8"));
  assert.equal(fresh.on, undefined);
  assert.equal(fresh.triggers[0].on, undefined);
  assert.equal(fresh.triggers[0].fields.name.match, undefined);
  assert.equal(fresh.afterGap, "fire");
  await writeFile(
    path.join(templates, "checks.json"),
    JSON.stringify(checksTemplate),
  );

  // Elsewhere, with --out; a template by its path.
  const out = path.join(home, "elsewhere.json");
  const elsewhere = await command(
    ["new", "elsewhere"],
    { from: path.join(templates, "checks.json"), param: "number=7", out },
    { values: { param: ["number=7"] } },
  );
  assert.equal(elsewhere.code, 0, elsewhere.said);
  assert.equal(JSON.parse(await readFile(out, "utf8")).from.template, "checks");
  // Tried under the name it was made for, by its own path.
  assert.match(elsewhere.said, /watch verify <that file> --name elsewhere/);

  // A bare name is a template's name and never a file of the working
  // directory, as a repository could bring one along.
  const checkout = await mkdtemp(path.join(tmpdir(), "watch-checkout-"));
  const before = process.cwd();
  t.after(async () => {
    process.chdir(before);
    await rm(checkout, { recursive: true, force: true });
  });
  await writeFile(path.join(checkout, "stray"), JSON.stringify(checksTemplate));
  process.chdir(checkout);
  const stray = await command(
    ["new", "a"],
    { from: "stray", param: "number=1" },
    { values: { param: ["number=1"] } },
  );
  assert.equal(stray.code, 1);
  assert.match(stray.said, /no template is called stray/);
  // By its path it is taken.
  const byPath = await command(
    ["new", "from-path"],
    { from: "./stray", param: "number=1" },
    { values: { param: ["number=1"] } },
  );
  assert.equal(byPath.code, 0, byPath.said);
  process.chdir(before);
  await rm(path.join(watches, "from-path.json"));

  // What the owner added is kept whatever order things are written in:
  // the triggers the other way round, a field's members too.
  const two = structuredClone(checksTemplate);
  two.triggers.push({ name: "more", items: ".more" });
  await writeFile(path.join(templates, "checks.json"), JSON.stringify(two));
  assert.equal(
    (await make("pr-812", param("number=813"), { replace: true })).code,
    0,
  );
  const ordered = JSON.parse(await readFile(file, "utf8"));
  ordered.on = { ended: { exec: [program] } };
  ordered.triggers[0].fields = {
    state: { attr: "data-state" },
    name: { match: "[a-z]{1,20}", selector: ".name" },
  };
  ordered.triggers[0].on = { exec: [program, "{name}"] };
  ordered.triggers.reverse();
  await writeFile(file, JSON.stringify(ordered));
  const reordered = await make("pr-812", param("number=813"), {
    replace: true,
  });
  assert.equal(reordered.code, 0, reordered.said);
  assert.equal(reordered.lines[0].dropped, undefined);
  const afterwards = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(afterwards.on, ordered.on);
  assert.deepEqual(
    afterwards.triggers.find((trigger) => trigger.name === "checks").on,
    { exec: [program, "{name}"] },
  );
  await writeFile(
    path.join(templates, "checks.json"),
    JSON.stringify(checksTemplate),
  );
  assert.equal(
    (await make("pr-812", param("number=813"), { replace: true })).code,
    0,
  );

  // What tells a trigger's items apart is the template's to say: an
  // owner's pattern is put on the template's fields as they are ordered
  // now, and the order the fields had in the file is not brought back.
  const swapped = structuredClone(checksTemplate);
  swapped.triggers[0].fields = {
    state: { attr: "data-state" },
    name: { selector: ".name" },
  };
  delete swapped.triggers[0].key;
  await writeFile(path.join(templates, "checks.json"), JSON.stringify(swapped));
  const explicit = JSON.parse(await readFile(file, "utf8"));
  explicit.triggers[0].key = ["state", "name"];
  explicit.triggers[0].fields.name.match = "[a-z]{1,20}";
  explicit.triggers[0].on = { exec: [program, "{name}"] };
  await writeFile(file, JSON.stringify(explicit));
  const rekeyed = await make("pr-812", param("number=813"), { replace: true });
  assert.equal(rekeyed.code, 0, rekeyed.said);
  assert.equal(rekeyed.lines[0].dropped, undefined);
  const rekeyedFile = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(Object.keys(rekeyedFile.triggers[0].fields), [
    "state",
    "name",
  ]);
  assert.equal(rekeyedFile.triggers[0].fields.name.match, "[a-z]{1,20}");
  assert.deepEqual(rekeyedFile.triggers[0].on, { exec: [program, "{name}"] });
  // The order of a trigger's fields alone is a change, and is said.
  delete rekeyedFile.triggers[0].on;
  delete rekeyedFile.triggers[0].fields.name.match;
  rekeyedFile.triggers[0].fields = {
    name: rekeyedFile.triggers[0].fields.name,
    state: rekeyedFile.triggers[0].fields.state,
  };
  await writeFile(file, JSON.stringify(rekeyedFile));
  const reorderedOnly = await make("pr-812", param("number=813"), {
    replace: true,
  });
  assert.deepEqual(reorderedOnly.lines[0].changed, ["triggers"]);
  await writeFile(
    path.join(templates, "checks.json"),
    JSON.stringify(checksTemplate),
  );
  assert.equal(
    (await make("pr-812", param("number=813"), { replace: true })).code,
    0,
  );

  // Nothing but its own draft is taken away: a file beside the watch
  // that looks like one stays.
  const sentinel = path.join(watches, "pr-812.json.123.new");
  await writeFile(sentinel, "not this command's");
  assert.equal(
    (await make("pr-812", param("number=814"), { replace: true })).code,
    0,
  );
  assert.equal((await make("pr-900", param("number=900"))).code, 0);
  assert.equal(await readFile(sentinel, "utf8"), "not this command's");
  assert.deepEqual((await readdir(watches)).sort(), [
    "pr-812.json",
    "pr-812.json.123.new",
    "pr-900.json",
  ]);
  await rm(sentinel);
  await rm(path.join(watches, "pr-900.json"));

  // A trigger without fields has its text: a pattern the owner gave
  // that, and the program that takes it, are kept as any other.
  await writeFile(
    path.join(templates, "texts.json"),
    JSON.stringify({
      template: {
        description: "A row appears",
        params: {
          page: { description: "the page's number", match: "[0-9]{1,4}" },
        },
      },
      url: "https://example.com/inbox?page=${page}",
      triggers: [{ name: "rows", items: ".row" }],
    }),
  );
  const texts = (more = {}) =>
    command(
      ["new", "texts"],
      { from: "texts", param: "page=1", ...more },
      { values: { param: ["page=1"] } },
    );
  assert.equal((await texts()).code, 0);
  const textsFile = path.join(watches, "texts.json");
  const withText = JSON.parse(await readFile(textsFile, "utf8"));
  withText.triggers[0].fields = { text: { match: "[A-Z]{1,8}" } };
  withText.triggers[0].on = { exec: [program, "{text}"] };
  await writeFile(textsFile, JSON.stringify(withText));
  const keptText = await texts({ replace: true });
  assert.equal(keptText.code, 0, keptText.said);
  assert.equal(keptText.lines[0].dropped, undefined);
  assert.deepEqual(JSON.parse(await readFile(textsFile, "utf8")).triggers[0], {
    name: "rows",
    items: ".row",
    fields: { text: { match: "[A-Z]{1,8}" } },
    on: { exec: [program, "{text}"] },
  });
  await rm(textsFile);
  await rm(path.join(templates, "texts.json"));

  // A template that cannot make a watch is listed with what is wrong.
  await writeFile(
    path.join(templates, "shapeless.json"),
    JSON.stringify({
      template: { description: "d" },
      url: "https://example.com/",
      triggers: [{ name: "rows" }],
    }),
  );
  const shapeless = (await command(["templates"])).lines.find(
    (line) => line.name === "shapeless",
  );
  assert.match(shapeless.error, /items/);
  assert.equal(shapeless.description, undefined);
  await rm(path.join(templates, "shapeless.json"));
  // A parameter is its own name: one called what every object has is
  // none of the template's.
  const proto = await command(
    ["new", "a"],
    { from: "checks", param: "__proto__=x" },
    { values: { param: ["number=1", "__proto__=x"] }, repeated: ["param"] },
  );
  assert.equal(proto.code, 1);
  assert.match(proto.said, /has no parameter __proto__/);

  // What it takes.
  for (const [positional, options, values, pattern] of [
    [
      ["new"],
      { from: "checks" },
      {},
      /give mcp-browser-dev-tools watch new <name> --from/,
    ],
    [["new", "a"], {}, {}, /give mcp-browser-dev-tools watch new/],
    [
      ["new", "a", "b"],
      { from: "checks" },
      {},
      /give mcp-browser-dev-tools watch new/,
    ],
    [
      ["new", "a"],
      { from: "checks", force: true },
      {},
      /watch new does not take --force/,
    ],
    [
      ["new", "Not A Name"],
      { from: "checks" },
      {},
      /a watch's name is 1 to 40 characters/,
    ],
    [["new", "con"], { from: "checks" }, {}, /a watch's name is/],
    [
      ["new", "a"],
      { from: "nope", param: "number=1" },
      { param: ["number=1"] },
      /no template is called nope \(watch templates lists them; one elsewhere is given by its path, as \.\/nope\.json\)/,
    ],
    [
      ["new", "a"],
      { from: "broken", param: "number=1" },
      { param: ["number=1"] },
      /the template broken \(.*\) cannot be used: the template is not JSON/,
    ],
    [["new", "a"], { from: "checks" }, {}, /needs --param number=…/],
    [
      ["new", "a"],
      { from: "checks", param: "number" },
      { param: ["number"] },
      /--param takes name=value/,
    ],
    [
      ["new", "a"],
      { from: "checks", param: "number=2" },
      { param: ["number=1", "number=2"] },
      /--param number was given more than once/,
    ],
    [
      ["new", "a"],
      { from: "checks", param: "number=0" },
      { param: ["number=0"] },
      /number must be the pull request's number/,
    ],
    [
      ["new", "a"],
      { from: "checks", param: "nope=1" },
      { param: ["number=1", "nope=1"] },
      /has no parameter nope/,
    ],
    [["templates", "checks"], {}, {}, /watch templates takes no name/],
    [
      ["templates"],
      { verbose: true },
      {},
      /watch templates does not take --verbose/,
    ],
  ]) {
    const refused = await command(positional, options, {
      values,
      repeated: (values.param ?? []).length > 1 ? ["param"] : [],
    });
    assert.equal(refused.code, 1, JSON.stringify(positional));
    assert.match(refused.said, pattern);
    assert.deepEqual(refused.lines, []);
  }
  assert.deepEqual((await readdir(watches)).sort(), ["pr-812.json"]);
});

test("watch verify holds a watch to what its file expects of the page, whatever its where keeps", async (t) => {
  const { home, write } = await templateHome(t);
  const stateDir = await stateDirectory(t);
  const check = (ref, name, state) => item(ref, { name, state });
  let page = [];
  const command = async (positional, options = {}) => {
    // The fake tab keeps to no where: what the page was asked with is
    // noted instead.
    const adapter = tab(() => page);
    const asked = [];
    const read = adapter.readTriggers;
    adapter.readTriggers = (sessionId, triggers, pin) => {
      asked.push(...triggers.map((trigger) => trigger.where));
      return read(sessionId, triggers, pin);
    };
    const run = await start(t, {}, options, {
      home,
      stateDir,
      positional,
      adapter,
    });
    return {
      code: await run.done,
      lines: run.out.state.lines,
      said: run.notices.join(""),
      run,
      asked,
    };
  };
  const made = await command(["new", "pr-812"], {
    from: "checks",
    param: "number=812",
  });
  assert.equal(made.code, 0, made.said);
  const verifiedLine = (result) =>
    bare(result.lines.filter((line) => line.type === "verified"));

  // Two checks, none of them failed: where would keep nothing, and the
  // watch reads its page as it expects all the same.
  page = [check("c1", "build", "passed"), check("c2", "test", "running")];
  const passing = await command(["verify", "pr-812"]);
  assert.equal(passing.code, 0, passing.said);
  assert.deepEqual(verifiedLine(passing), [{ type: "verified", ok: true }]);
  // Every element was looked at: the page was asked without where.
  assert.deepEqual(passing.asked, [{}]);
  assert.equal(passing.lines.filter((line) => line.type === "match").length, 2);
  assert.deepEqual(passing.run.adapter.opened.length, 1);
  assert.deepEqual(passing.run.adapter.closed, ["own-1"]);
  // A plain dry run keeps to where.
  const dry = await command(["pr-812"], { "dry-run": true });
  assert.deepEqual(dry.asked, [{ state: { includes: "failed" } }]);
  assert.deepEqual(verifiedLine(dry), []);

  // What was found is kept, and shown.
  const ls = await command(["ls"]);
  const [row] = ls.lines;
  assert.match(row.verified.at, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(
    { ...row.verified, at: null },
    {
      ok: true,
      at: null,
      version: row.verified.version,
    },
  );
  const templates = await command(["templates"]);
  assert.deepEqual(
    templates.lines.find((line) => line.name === "checks").verifiedHere,
    {
      ok: true,
      at: row.verified.at,
      version: row.verified.version,
      watch: "pr-812",
    },
  );

  // Too few elements.
  page = [check("c1", "build", "failed")];
  const few = await command(["verify", "pr-812"]);
  assert.equal(few.code, 1);
  assert.deepEqual(verifiedLine(few), [
    {
      type: "verified",
      ok: false,
      failed: [
        {
          trigger: "checks",
          reason: "items found 1 element, and at least 2 are expected",
        },
      ],
    },
  ]);
  assert.match(
    few.said,
    /watch verify pr-812: trigger checks: items found 1 element/,
  );
  // Elements enough, and a field that reads nothing in any of them: what
  // went unnoticed before.
  page = [check("c1", "build", null), check("c2", "test", null)];
  const empty = await command(["verify", "pr-812"]);
  assert.equal(empty.code, 1);
  assert.deepEqual(verifiedLine(empty)[0].failed, [
    {
      trigger: "checks",
      reason: "no element has a value for each of name, state",
    },
  ]);
  // One element with every field is enough: the others may lack one.
  page = [check("c1", "build", null), check("c2", "test", "")];
  assert.equal((await command(["verify", "pr-812"])).code, 1);
  page = [check("c1", "build", null), check("c2", "test", "passed")];
  assert.equal((await command(["verify", "pr-812"])).code, 0);
  assert.equal((await command(["ls"])).lines[0].verified.ok, true);

  // A file that changed since is to be verified again.
  const edited = JSON.parse(
    await readFile(path.join(home, "watches", "pr-812.json"), "utf8"),
  );
  edited.readyTimeoutMs = 5000;
  await write("pr-812", edited);
  assert.equal((await command(["ls"])).lines[0].verified.stale, true);

  // A watch file without a verify of its own: an element, and one with
  // a value for every field.
  await write("plain", {
    ...rows,
    triggers: [
      {
        name: "rows",
        items: ".row",
        fields: { text: {}, id: { attr: "data-id" } },
      },
    ],
  });
  page = [item("e1", { text: "a row", id: null })];
  const lacking = await command(["verify", "plain"]);
  assert.equal(lacking.code, 1);
  assert.deepEqual(verifiedLine(lacking)[0].failed, [
    { trigger: "rows", reason: "no element has a value for each of text, id" },
  ]);
  page = [];
  assert.deepEqual(verifiedLine(await command(["verify", "plain"]))[0].failed, [
    {
      trigger: "rows",
      reason: "items found 0 elements, and at least 1 is expected",
    },
  ]);

  // Every watch of the home folder, one after the other.
  page = [check("c1", "build", "passed"), check("c2", "test", "running")];
  const all = await command(["verify"], { all: true });
  assert.equal(all.code, 1);
  assert.match(all.said, /watch verify: 1 of 2 did not: plain/);
  assert.deepEqual(
    all.lines
      .filter((line) => line.type === "verified")
      .map(({ name, ok }) => ({ name, ok })),
    [
      { name: "plain", ok: false },
      { name: "pr-812", ok: true },
    ],
  );

  // A where that names what is no field is said to be so, as a start
  // would say it, though the reading goes without where.
  await write("misspelt", {
    ...rows,
    triggers: [
      {
        name: "rows",
        items: ".row",
        fields: { subject: {} },
        where: { subjet: { includes: "invoice" } },
      },
    ],
  });
  page = [item("e1", { subject: "invoice 7" })];
  const misspelt = await command(["verify", "misspelt"]);
  assert.equal(misspelt.code, 1);
  assert.match(misspelt.said, /where\.subjet is not one of fields/);
  await rm(path.join(home, "watches", "misspelt.json"));

  // A file with everything a watch can have: a step that acts, a trigger's
  // program, the file's program, and kept keys. (A second program in a
  // folder of the test's own, to take away later; on Windows a program
  // is an .exe, and the one there is Node's.)
  const program = await programFile(t);
  const programs = await mkdtemp(path.join(tmpdir(), "watch-verify-programs-"));
  t.after(() => rm(programs, { recursive: true, force: true }));
  const windows = process.platform === "win32";
  let second = program;
  if (!windows) {
    second = path.join(await realpath(programs), "second");
    await writeFile(second, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  }
  const runs = {
    ...rows,
    triggers: [
      {
        name: "rows",
        items: ".row",
        fields: { key: { match: "[A-Z]+-[0-9]+" } },
        steps: [{ tool: "click", arguments: { selector: "button" } }],
        on: { exec: [second, "{key}"] },
      },
    ],
    on: { event: { exec: [program] } },
    afterGap: "fire",
  };
  await write("runs", runs);
  page = [item("t1", { key: "ABC-1" }), item("t2", { key: "not a key" })];
  const { spawn, started } = programRuns();
  const clicks = [];
  const runsAdapter = () => {
    const adapter = tab(() => page);
    adapter.click = async (...args) => {
      clicks.push(args);
      return { found: true, clicked: true };
    };
    return adapter;
  };
  // Keys that a run of it kept, to be found as they were afterwards.
  const kept = await start(t, {}, allowedBoth(runs), {
    home,
    stateDir,
    positional: ["runs"],
    adapter: runsAdapter(),
    spawnProgram: spawn,
  });
  await settled();
  kept.signal();
  assert.equal(await kept.done, 0);
  const keysFile = path.join(nameDirectory(stateDir, "runs"), "state.json");
  const keysBefore = await readFile(keysFile, "utf8");
  assert.equal(JSON.parse(keysBefore).triggers.rows.here.length, 2);
  started.length = 0;
  clicks.length = 0;

  const verifyRuns = async (options = {}) => {
    const run = await start(t, {}, options, {
      home,
      stateDir,
      positional: ["verify", "runs"],
      adapter: runsAdapter(),
      spawnProgram: spawn,
    });
    return {
      code: await run.done,
      lines: run.out.state.lines,
      said: run.notices.join(""),
    };
  };
  // It starts no program, acts on nothing and touches no kept key,
  // whatever the file has, and needs no permission for any of it.
  const quiet = await verifyRuns({ name: "renamed" });
  assert.equal(quiet.code, 0, quiet.said);
  assert.deepEqual(started, []);
  assert.deepEqual(clicks, []);
  assert.equal(await readFile(keysFile, "utf8"), keysBefore);
  await assert.rejects(
    readFile(path.join(nameDirectory(stateDir, "renamed"), "state.json")),
    { code: "ENOENT" },
  );
  // Under the name it was given, with what each element's program would
  // be given in its match line.
  const [verdict] = quiet.lines.filter((line) => line.type === "verified");
  assert.equal(verdict.name, "renamed");
  assert.deepEqual(
    quiet.lines
      .filter((line) => line.type === "match")
      .map(({ exec, rejected }) => ({ exec, rejected })),
    [
      { exec: [second, "ABC-1"], rejected: undefined },
      { exec: undefined, rejected: ["key"] },
    ],
  );
  const rowOf = async (name) =>
    (await command(["ls"])).lines.find((line) => line.name === name);
  assert.equal((await rowOf("renamed")).verified.ok, true);
  assert.equal((await verifyRuns()).code, 0);
  assert.equal((await rowOf("runs")).verified.ok, true);
  assert.equal(await readFile(keysFile, "utf8"), keysBefore);

  // An option that keeps a check from beginning is no failed check of
  // the watch: what was found before stands.
  const nonsense = await verifyRuns({ timeout: "nonsense" });
  assert.equal(nonsense.code, 1);
  assert.match(nonsense.said, /--timeout takes seconds/);
  assert.deepEqual(nonsense.lines, []);
  assert.equal((await rowOf("runs")).verified.ok, true);
  const unnamed = await verifyRuns({ name: "" });
  assert.equal(unnamed.code, 1);
  assert.match(unnamed.said, /--name must be/);
  assert.equal((await rowOf("runs")).verified.ok, true);

  if (!windows) {
    // A check that fails before the page is read is a failed check of
    // the file as it was read: an earlier success does not stand for it.
    // The program goes, the file is as it was, and the next check
    // cannot get as far as the page.
    await rm(second);
    const unread = await verifyRuns();
    assert.equal(unread.code, 1);
    assert.deepEqual(bare(unread.lines), [
      {
        type: "verified",
        ok: false,
        failed: [{ reason: "the page could not be read" }],
      },
    ]);
    const failedRow = await rowOf("runs");
    assert.equal(failedRow.verified.ok, false);
    assert.equal(failedRow.verified.stale, undefined);
    // The verdict is said also where it cannot be written down.
    const store = path.join(stateDir, "watch", "verified.json");
    const stored = await readFile(store, "utf8");
    await rm(store);
    await mkdir(store);
    const unstored = await verifyRuns();
    assert.equal(unstored.code, 1);
    assert.equal(unstored.lines.at(-1).ok, false);
    assert.match(unstored.said, /the result could not be written down/);
    await rm(store, { recursive: true });
    await writeFile(store, stored);
  }
  await rm(path.join(home, "watches", "runs.json"));

  // A trigger the file's verify does not name is held to nothing, and
  // must still be one a start can use.
  await write("partly", {
    ...rows,
    triggers: [
      { name: "rows", items: ".row" },
      { name: "keyed", items: ".row", fields: { id: { attr: "data-id" } } },
    ],
    verify: { rows: {} },
  });
  const partly = await start(
    t,
    {},
    {},
    {
      home,
      stateDir,
      positional: ["verify", "partly"],
      adapter: (() => {
        const adapter = tab((name) =>
          name === "rows" ? [item("e1", { text: "a row" })] : [],
        );
        const read = adapter.readTriggers;
        adapter.readTriggers = async (...args) => {
          const reading = await read(...args);
          // Every element of the second trigger lacks its key field.
          reading.triggers[1].invalid = 3;
          return reading;
        };
        return adapter;
      })(),
    },
  );
  assert.equal(await partly.done, 1);
  assert.deepEqual(
    partly.out.state.lines.find((line) => line.type === "verified").failed,
    [{ trigger: "keyed", reason: "every element lacks a field of its key" }],
  );
  await rm(path.join(home, "watches", "partly.json"));

  // One check has one answer. Where its line is not taken in time, the
  // check has none: no second line says the page could not be read, and
  // what was found before stands.
  page = [check("c1", "build", "passed"), check("c2", "test", "running")];
  assert.equal((await command(["verify", "pr-812"])).code, 0);
  const before = (await command(["ls"])).lines.find(
    (line) => line.name === "pr-812",
  ).verified;
  const held = await start(
    t,
    {},
    { timeout: "1s" },
    {
      home,
      stateDir,
      positional: ["verify", "pr-812"],
      adapter: tab(() => page),
      limits: { flushMs: 100 },
    },
  );
  held.out.state.stalled = true;
  assert.equal(await held.done, 1);
  held.out.resume();
  await sleep(30);
  assert.deepEqual(
    held.out.state.lines.filter(
      (line) => line.type === "verified" && line.ok === false,
    ),
    [],
  );
  assert.deepEqual(
    (await command(["ls"])).lines.find((line) => line.name === "pr-812")
      .verified,
    before,
  );
  // The same where only the verdict's own line is held back until the
  // time is up, and taken while the command ends: one verdict, the one
  // that was made, and nothing written down for a check without an
  // answer.
  const late = await start(
    t,
    {},
    { timeout: "1s" },
    {
      home,
      stateDir,
      positional: ["verify", "pr-812"],
      adapter: tab(() => page),
    },
  );
  let release = null;
  const taking = late.out.stream._write;
  late.out.stream._write = (chunk, encoding, callback) => {
    if (chunk.toString().includes('"type":"verified"') && release === null) {
      release = () => taking.call(late.out.stream, chunk, encoding, callback);
      return;
    }
    taking.call(late.out.stream, chunk, encoding, callback);
  };
  await until(() => release !== null, "the verdict's line");
  await sleep(1100);
  release();
  assert.equal(await late.done, 1);
  assert.deepEqual(
    late.out.state.lines
      .filter((line) => line.type === "verified")
      .map(({ ok }) => ok),
    [true],
  );
  assert.deepEqual(
    (await command(["ls"])).lines.find((line) => line.name === "pr-812")
      .verified,
    before,
  );

  // A stop that is asked for while a check's tab is being closed, after
  // its answer was given, ends the round there: the answer counts, and
  // no other tab is opened.
  await write("zz-last", {
    ...rows,
    triggers: [{ name: "rows", items: ".row" }],
  });
  const closing = tab(() => page);
  let closings = 0;
  let stopper = null;
  closing.closeAll = async () => {
    closings += 1;
    if (closings === 1) {
      stopper.signal();
    }
  };
  stopper = await start(
    t,
    {},
    { all: true },
    {
      home,
      stateDir,
      positional: ["verify"],
      adapter: closing,
    },
  );
  assert.equal(await stopper.done, 1);
  assert.match(
    stopper.notices.join(""),
    /watch verify: stopped after 1 of \d+.*; the others were not looked at/,
  );
  assert.equal(closing.opened.length, 1);
  await rm(path.join(home, "watches", "zz-last.json"));

  if (process.platform !== "win32") {
    // A file of the home folder that cannot be looked at any more is
    // not what was checked: its result is stale.
    const checkedFile = path.join(home, "watches", "pr-812.json");
    const content = await readFile(checkedFile, "utf8");
    await rm(checkedFile);
    await symlink(checkedFile, checkedFile);
    assert.equal(
      (await command(["ls"])).lines.find((line) => line.name === "pr-812")
        .verified.stale,
      true,
    );
    await rm(checkedFile);
    await writeFile(checkedFile, content);
  }

  // A watch may be called what a command is called.
  await write("new", { ...rows, triggers: [{ name: "rows", items: ".row" }] });
  page = [item("e1", { text: "a row" })];
  const named = await command(["verify", "new"]);
  assert.equal(named.code, 0, named.said);
  assert.equal(named.lines.at(-2).type, "verified");
  await rm(path.join(home, "watches", "new.json"));

  // A check that is stopped before it has its answer is no pass, and
  // ends the round.
  page = [check("c1", "build", "passed"), check("c2", "test", "running")];
  await rm(path.join(home, "watches", "plain.json"));
  await write("a-first", {
    ...rows,
    triggers: [{ name: "rows", items: ".row" }],
  });
  let stopping = null;
  const interrupted = await start(
    t,
    {},
    { all: true },
    {
      home,
      stateDir,
      positional: ["verify"],
      adapter: (() => {
        const adapter = tab(() => page);
        const read = adapter.readTriggers;
        adapter.readTriggers = async (...args) => {
          stopping?.signal();
          await sleep(30);
          return read(...args);
        };
        return adapter;
      })(),
    },
  );
  stopping = interrupted;
  assert.equal(await interrupted.done, 1);
  assert.match(
    interrupted.notices.join(""),
    /watch verify: stopped after 0 of 2; the others were not looked at/,
  );
  await rm(path.join(home, "watches", "a-first.json"));
  if (process.platform !== "win32") {
    // A watch file that cannot be looked at is not one that is not
    // there: the round says so, and is no pass.
    const loop = path.join(home, "watches", "loop.json");
    await symlink(loop, loop);
    const looped = await command(["verify"], { all: true });
    assert.equal(looped.code, 1);
    assert.match(looped.said, /the watch file of loop could not be looked at/);
    assert.match(looped.said, /1 of 2 did not: loop/);
    await rm(loop);
  }

  // What a template's watches were found to do is told of the template
  // as it is: of another content it is stale.
  const templateFile = path.join(home, "templates", "checks.json");
  assert.equal((await command(["verify", "pr-812"])).code, 0);
  const templateRow = async () =>
    (await command(["templates"])).lines.find((line) => line.name === "checks");
  const current = await templateRow();
  assert.equal(current.verifiedHere.watch, "pr-812");
  assert.equal(current.verifiedHere.ok, true);
  assert.equal(current.verifiedHere.stale, undefined);
  const later = structuredClone(checksTemplate);
  later.template.description = "The same, written anew";
  await writeFile(templateFile, JSON.stringify(later));
  assert.equal((await templateRow()).verifiedHere.stale, true);

  // What it takes.
  for (const [positional, options, pattern] of [
    [["verify"], {}, /give mcp-browser-dev-tools watch verify <file or name>/],
    [["verify", "a", "b"], {}, /give mcp-browser-dev-tools watch verify/],
    [
      ["verify", "plain"],
      { all: true },
      /give mcp-browser-dev-tools watch verify/,
    ],
    [["verify", "plain"], { once: true }, /watch verify does not take --once/],
    [["verify", "nope"], {}, /no watch named nope is in/],
  ]) {
    const refused = await command(positional, options);
    assert.equal(refused.code, 1);
    assert.match(refused.said, pattern);
  }
});

// watch start, with something standing in for herdr: what hc is asked
// is noted, and what the watcher would do in its terminal is done by
// the test. hc answers in JSON, an error on stderr with a code of its
// own.
function fakeHerdr({
  onRun = async () => {},
  get = () => ({ state: "live" }),
} = {}) {
  const asked = [];
  const answer = (value) =>
    value?.error
      ? {
          error: Object.assign(new Error("exit 3"), { code: 3 }),
          stdout: "",
          stderr: `${JSON.stringify(value)}\n`,
        }
      : { error: null, stdout: `${JSON.stringify(value)}\n`, stderr: "" };
  const host = async (file, args, options) => {
    asked.push({ file, args });
    // As Node's own execFile takes it: a whole number of milliseconds.
    assert.ok(
      Number.isInteger(options?.timeoutMs) && options.timeoutMs >= 1,
      `a timeout of ${options?.timeoutMs} ms`,
    );
    if (args[0] === "run") {
      await onRun(args);
      return answer({
        address: "t77",
        name: args[args.indexOf("--name") + 1],
        state: "live",
      });
    }
    return answer(get(args));
  };
  return {
    asked,
    answer,
    startHost: {
      host,
      findHost: async () => "/opt/herdr/bin/hc",
      execPath: "/opt/node/bin/node",
      cliPath: "/opt/package/cli.mjs",
    },
  };
}

test("watch start runs the watcher in a terminal of herdr, for the file as it was checked", async (t) => {
  if (process.platform === "win32") {
    // The settings are handed to the terminal through /usr/bin/env.
    t.skip("the terminal's settings are passed on as on macOS and Linux");
    return;
  }
  const { home, watches, write } = await homeFolder(t, { inbox: rows });
  const stateDir = await stateDirectory(t);
  const hash = createHash("sha256").update(JSON.stringify(rows)).digest("hex");
  const root = path.join(stateDir, "watch");
  const recordFile = path.join(nameDirectory(stateDir), "run.json");
  // The watcher, as it would be in its terminal, a step at a time: it
  // takes the name, and says in its record which watcher it is and that
  // its watch is armed.
  let held = null;
  const wordOf = (args) => args[args.indexOf("--launch") + 1];
  const taking = async () => {
    held = await openWatchStore({ root, name: "inbox" });
  };
  const saying = (more) =>
    held.writeRecord({
      instance: "0123456789abcdef",
      pid: 4242,
      startedAt: "2026-12-13T00:00:00.000Z",
      ...more,
    });
  const arming = async (args) => {
    await taking();
    await saying({ launch: wordOf(args), armed: true });
  };
  const letGo = async () => {
    await held?.close();
    held = null;
  };
  const command = async (options, herdr, extra = {}) => {
    const run = await start(t, {}, options, {
      home,
      stateDir,
      positional: ["start", "inbox"],
      startHost: herdr.startHost,
      homeDirectory: "/home/of/the/user",
      env: { HC_TERMINAL_ID: "t12", ...extra.env },
      limits: { start: { armedMs: 300, pollMs: 10 }, ...extra.limits },
      ...(extra.positional ? { positional: extra.positional } : {}),
      ...(extra.platform ? { platform: extra.platform } : {}),
    });
    const code = await run.done;
    assert.deepEqual(run.adapter.opened, []);
    return { code, lines: run.out.state.lines, said: run.notices.join("") };
  };

  const herdr = fakeHerdr({ onRun: arming });
  const started = await command(
    { heartbeat: "60s", "exit-on-fault": true },
    herdr,
  );
  assert.equal(started.code, 0, started.said);
  assert.deepEqual(started.lines, [
    {
      type: "started",
      name: "inbox",
      host: "herdr",
      terminal: "watch-inbox",
      address: "t77",
    },
  ]);
  assert.match(
    started.said,
    /inbox is watching, in the herdr terminal watch-inbox/,
  );
  // What herdr was asked: a terminal of its own, by words and not a line
  // for a shell, in the home directory, with where the state is kept,
  // this node, this install, that file where it really is, the content
  // it had when it was checked, and a word of its own.
  const [{ file, args }] = herdr.asked;
  assert.equal(file, "/opt/herdr/bin/hc");
  assert.match(wordOf(args), /^[0-9a-f]{16}$/);
  assert.deepEqual(args, [
    "run",
    "--bg",
    "--json",
    "--no-parent",
    "--name",
    "watch-inbox",
    "--label",
    "mbdt=watch",
    "--cwd",
    "/home/of/the/user",
    "--",
    "/usr/bin/env",
    `MCP_BROWSER_STATE_DIR=${stateDir}`,
    "/opt/node/bin/node",
    "/opt/package/cli.mjs",
    "watch",
    await realpath(path.join(watches, "inbox.json")),
    "--name",
    "inbox",
    "--expect",
    hash,
    "--launch",
    wordOf(args),
    "--reconnect",
    "--heartbeat",
    "60s",
    "--exit-on-fault",
  ]);
  // A name is one watcher at a time, whoever hosts it.
  const second = await command({}, fakeHerdr());
  assert.equal(second.code, 1);
  assert.match(second.said, /a watcher named inbox is running/);
  await letGo();

  // Ready is this very watcher's word. One that has the name is not
  // ready by a record that says armed and is not its own, as a killed
  // watcher's that is still there for a moment.
  const stale = fakeHerdr({
    onRun: async () => {
      await taking();
      await writeFile(
        recordFile,
        JSON.stringify({
          instance: "fedcba9876543210",
          pid: 1,
          startedAt: "2026-12-12T00:00:00.000Z",
          launch: "f".repeat(16),
          armed: true,
        }),
      );
    },
  });
  const unready = await command({}, stale, {
    limits: { start: { armedMs: 80, pollMs: 10 } },
  });
  assert.equal(unready.code, 2);
  assert.match(
    unready.said,
    /\(t77\) and had not said that it is armed after 0 s\. It was left as it is: hc read t77/,
  );
  assert.equal(JSON.parse(await readFile(recordFile, "utf8")).armed, true);
  // Nor is it ready while it has not said armed, and it is once it has.
  const slowly = fakeHerdr({
    onRun: async (args) => {
      await taking();
      await saying({ launch: wordOf(args) });
      setTimeout(() => void saying({ launch: wordOf(args), armed: true }), 60);
    },
  });
  await letGo();
  const later = await command({}, slowly);
  assert.equal(later.code, 0, later.said);
  await letGo();

  // herdr is slow to say how the terminal is, and the watcher says armed
  // meanwhile: its word is read again soon, not at the end of the wait.
  const slowHost = fakeHerdr({
    onRun: async (args) => {
      await taking();
      await saying({ launch: wordOf(args) });
      setTimeout(() => void saying({ launch: wordOf(args), armed: true }), 300);
    },
  });
  const answering = slowHost.startHost.host;
  slowHost.startHost.host = async (file, args, options) => {
    if (args[0] === "get") {
      // As long as it is given, and no answer worth having.
      await sleep(options.timeoutMs);
      return { error: new Error("timed out"), stdout: "", stderr: "" };
    }
    return answering(file, args, options);
  };
  const patient = await command({}, slowHost, {
    limits: { start: { armedMs: 9000, pollMs: 10 } },
  });
  assert.equal(patient.code, 0, patient.said);
  await letGo();

  // Another watcher takes the name first and is armed: the one that was
  // started here ends, and its terminal's end is what is told, by the
  // address herdr gave, not by a name that may be another's.
  const winner = fakeHerdr({
    onRun: async () => {
      await taking();
      await saying({ launch: "a".repeat(16), armed: true });
    },
    get: () => ({ state: "finished", exit_code: 1 }),
  });
  const lost = await command({}, winner, {
    limits: { start: { armedMs: 5000, pollMs: 10 } },
  });
  assert.equal(lost.code, 1);
  assert.match(
    lost.said,
    /the watcher ended before its watch was armed \(another watcher has the name inbox\)\. What it said: hc read t77/,
  );
  assert.deepEqual(winner.asked.at(-1).args, ["get", "--json", "t77"]);
  await letGo();

  // A terminal that is gone has a watcher that ended; an answer that
  // says nothing of it leaves the wait as it was.
  const gone = await command(
    {},
    fakeHerdr({ get: () => ({ error: { kind: "not_found" } }) }),
    { limits: { start: { armedMs: 5000, pollMs: 10 } } },
  );
  assert.equal(gone.code, 1);
  assert.match(gone.said, /the watcher ended before its watch was armed\./);
  for (const unknown of [
    {},
    { error: { kind: "busy" } },
    { state: 7 },
    { state: "unknown" },
    { state: "" },
  ]) {
    const waiting = await command({}, fakeHerdr({ get: () => unknown }), {
      limits: { start: { armedMs: 2300, pollMs: 20 } },
    });
    assert.equal(waiting.code, 2, JSON.stringify(unknown));
  }

  // herdr says why it starts no terminal; where it gives no answer that
  // can be read, whether one was started is not known, and said so.
  const refusing = fakeHerdr();
  refusing.startHost.host = async () =>
    refusing.answer({
      error: {
        kind: "name_taken",
        message: "a live terminal is named watch-inbox",
      },
    });
  const refused = await command({}, refusing);
  assert.equal(refused.code, 1);
  assert.match(
    refused.said,
    /herdr did not answer with the terminal watch-inbox\. It said: a live terminal is named watch-inbox\. Whether it was started is not certain\. Look before trying again: hc ls --all/,
  );
  for (const reply of [
    { error: null, stdout: "", stderr: "" },
    { error: null, stdout: "not json\n", stderr: "" },
    { error: null, stdout: '{"address":true}\n', stderr: "" },
    { error: null, stdout: '{"address":"--help"}\n', stderr: "" },
    { error: null, stdout: '{"address":"--bad/t7"}\n', stderr: "" },
    { error: null, stdout: '{"address":""}\n', stderr: "" },
    {
      error: Object.assign(new Error("timed out"), { killed: true }),
      stdout: "",
      stderr: '{"error":{"kind":"io","message":"registry"}}\n',
    },
  ]) {
    const silent = fakeHerdr();
    silent.startHost.host = async () => reply;
    const unknown = await command({}, silent);
    assert.equal(unknown.code, 2, JSON.stringify(reply.stdout));
    assert.match(
      unknown.said,
      /herdr did not answer with the terminal watch-inbox\..* Whether it was started is not certain\. Look before trying again: hc ls --all/,
    );
  }

  // Without --no-reconnect it reconnects; with it, not.
  const plain = fakeHerdr({ onRun: arming });
  assert.equal((await command({ "no-reconnect": true }, plain)).code, 0);
  assert.equal(plain.asked[0].args.includes("--reconnect"), false);
  await letGo();

  // What it does not take, and where it does not run.
  for (const [options, extra, pattern] of [
    [{ once: true }, {}, /watch start does not go with --once/],
    [{ "dry-run": true }, {}, /watch start does not go with --dry-run/],
    [{ "exit-with-pid": "1" }, {}, /does not go with --exit-with-pid/],
    [{ reconnect: true }, {}, /watch start reconnects by itself/],
    [{ record: true }, {}, /watch start does not take --record/],
    [{ launch: "0".repeat(16) }, {}, /watch start does not take --launch/],
    [{ timeout: "soon" }, {}, /--timeout takes seconds/],
    [
      {},
      { positional: ["start"] },
      /give mcp-browser-dev-tools watch start <file or name>/,
    ],
    [{}, { positional: ["start", "nope"] }, /no watch named nope is in/],
    [{ name: "a".repeat(27) }, {}, /has a name of at most 26; give --name/],
    [
      {},
      { env: { HC_TERMINAL_ID: "" } },
      /this shell is not in one\. Run the watch as a background task/,
    ],
    // More than where the browser is, also where an address would read
    // it away.
    ...[
      "http://127.0.0.1:9222/devtools/browser/secret",
      "http://127.0.0.1:9222/private-id/..",
      "http://user:secret@127.0.0.1:9222",
      "http://127.0.0.1:9222/?token=secret",
    ].map((address) => [
      {},
      { env: { CDP_BASE_URL: address } },
      /CDP_BASE_URL has more in it than where the browser is/,
    ]),
    // The address of a browser's WebSocket, with the id or the token
    // that lets a program connect.
    ...[
      "ws://127.0.0.1:9222/devtools/browser/0b1c",
      "ws://127.0.0.1:9222/devtools/browser/",
      "ws://127.0.0.1:9222/devtools/browser?token=secret",
      "ws://user:secret@127.0.0.1:9222/devtools/browser",
      "http://127.0.0.1:9222/devtools/browser",
    ].map((address) => [
      {},
      { env: { CDP_BASE_URL: address } },
      /CDP_BASE_URL has more in it than where the browser is/,
    ]),
    // Not an address the watch itself could use.
    [
      {},
      { env: { CDP_BASE_URL: "ftp://127.0.0.1:9222" } },
      /CDP_BASE_URL must be the http:\/\/ or https:\/\/ address of a debugging port, where \/json\/version answers, or the ws:\/\/ or wss:\/\/ address of a browser's own WebSocket/,
    ],
    // A browser a watch cannot use is said here, not in the terminal.
    [
      {},
      { env: { MCP_BROWSER_FAMILY: "firefox" } },
      /watch needs Chrome or Edge/,
    ],
  ]) {
    const herdrFor = fakeHerdr();
    const result = await command(options, herdrFor, extra);
    assert.equal(result.code, 1, JSON.stringify([options, extra]));
    assert.match(result.said, pattern);
    assert.deepEqual(herdrFor.asked, []);
  }
  // On Windows nothing hands a setting to the terminal: said, and
  // nothing started.
  const onWindows = fakeHerdr();
  const unpassed = await command({}, onWindows, { platform: "win32" });
  assert.equal(unpassed.code, 1);
  assert.match(
    unpassed.said,
    /would need MCP_BROWSER_STATE_DIR in its terminal, which cannot be given to it from here on Windows/,
  );
  assert.deepEqual(onWindows.asked, []);
  // A node at a path that env would take for a setting.
  const odd = fakeHerdr();
  odd.startHost.execPath = "/opt/build=24/bin/node";
  const ambiguous = await command({}, odd);
  assert.equal(ambiguous.code, 1);
  assert.match(ambiguous.said, /this node is at a path with "=" in it/);
  assert.deepEqual(odd.asked, []);
  const noHc = fakeHerdr();
  noHc.startHost.findHost = async () => null;
  const missing = await command({}, noHc);
  assert.equal(missing.code, 1);
  assert.match(
    missing.said,
    /this is a terminal of herdr, but hc is not on the PATH/,
  );

  // A file that needs a permission is checked here, before anything is
  // started, and so is a program that is no longer the one that was
  // allowed.
  await write("inbox", dismissing);
  const unallowed = fakeHerdr();
  const asking = await command({}, unallowed);
  assert.equal(asking.code, 1);
  assert.match(asking.said, /--allow-steps [0-9a-f]{64}/);
  assert.deepEqual(unallowed.asked, []);
  const program = await programFile(t);
  const programs = await mkdtemp(path.join(tmpdir(), "watch-start-programs-"));
  t.after(() => rm(programs, { recursive: true, force: true }));
  const ending = path.join(await realpath(programs), "ending");
  await writeFile(ending, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  void program;
  await write("inbox", { ...rows, on: { ended: { exec: [ending] } } });
  const allowing = async (options = {}) => {
    const run = await start(t, {}, options, {
      home,
      stateDir,
      positional: ["allow", "inbox"],
    });
    assert.equal(await run.done, 0, run.notices.join(""));
    return run.out.state.lines[0];
  };
  await allowing({ confirm: (await allowing()).confirm });
  const granted = fakeHerdr({ onRun: arming });
  assert.equal((await command({}, granted)).code, 0);
  await letGo();
  await writeFile(ending, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const changed = fakeHerdr();
  const stopped = await command({}, changed);
  assert.equal(stopped.code, 1);
  assert.match(
    stopped.said,
    /is not the one that was allowed for the watch named inbox/,
  );
  assert.deepEqual(changed.asked, []);

  // A bare address of the browser is passed on as the address writes
  // itself, and the state directory as this command uses it, in full,
  // whatever it took it from.
  await write("inbox", rows);
  const settings = fakeHerdr({ onRun: arming });
  const relative = path.relative(process.cwd(), stateDir);
  const passing = await command({}, settings, {
    env: {
      CDP_BASE_URL: "http://127.0.0.1:9333/",
      MCP_BROWSER_FAMILY: "edge",
      MCP_BROWSER_STATE_DIR: relative,
      MCP_BROWSER_HOME: home,
    },
  });
  assert.equal(passing.code, 0, passing.said);
  const env = settings.asked[0].args.slice(
    settings.asked[0].args.indexOf("/usr/bin/env") + 1,
    settings.asked[0].args.indexOf("/opt/node/bin/node"),
  );
  assert.deepEqual(env, [
    "CDP_BASE_URL=http://127.0.0.1:9333",
    "MCP_BROWSER_FAMILY=edge",
    `MCP_BROWSER_STATE_DIR=${path.resolve(relative)}`,
  ]);
  await letGo();

  // The address Chrome answers at when its person turned remote
  // debugging on names no browser and holds no token: passed on as it is.
  await write("inbox", rows);
  const everyday = fakeHerdr({ onRun: arming });
  const allowed = await command({}, everyday, {
    env: {
      CDP_BASE_URL: "ws://127.0.0.1:9222/devtools/browser",
      MCP_BROWSER_STATE_DIR: relative,
      MCP_BROWSER_HOME: home,
    },
  });
  assert.equal(allowed.code, 0, allowed.said);
  assert.equal(
    everyday.asked[0].args[everyday.asked[0].args.indexOf("/usr/bin/env") + 1],
    "CDP_BASE_URL=ws://127.0.0.1:9222/devtools/browser",
  );
  await letGo();
});

test("a watcher says in its record when its watch is armed and which terminal it is in, and runs only the file it was told to expect", async (t) => {
  const stateDir = await stateDirectory(t);
  const run = await start(
    t,
    rows,
    {},
    {
      stateDir,
      env: { HC_TERMINAL_ID: "t77" },
    },
  );
  await settled();
  const record = JSON.parse(
    await readFile(path.join(nameDirectory(stateDir), "run.json"), "utf8"),
  );
  assert.equal(record.armed, true);
  assert.equal(record.terminal, "t77");
  assert.equal(record.launch, undefined);
  const listed = await admin(t, stateDir, ["ls"]);
  assert.equal(await listed.done, 0);
  assert.equal(listed.out.state.lines[0].terminal, "t77");
  run.signal();
  assert.equal(await run.done, 0);

  // A terminal's id that is no id is not written down.
  const odd = await start(
    t,
    rows,
    {},
    {
      stateDir,
      env: { HC_TERMINAL_ID: "t7; rm -rf ~" },
    },
  );
  await settled();
  assert.equal(
    JSON.parse(
      await readFile(path.join(nameDirectory(stateDir), "run.json"), "utf8"),
    ).terminal,
    undefined,
  );
  odd.signal();
  assert.equal(await odd.done, 0);

  // The content it was told to expect, and no other; and the word it
  // was given is in its record from the start, and still there once it
  // says armed.
  const expected = await start(
    t,
    rows,
    { expect: run.hash, launch: "0123456789abcdef" },
    { stateDir },
  );
  await settled();
  assert.deepEqual(expected.out.types(), ["armed"]);
  const launched = JSON.parse(
    await readFile(path.join(nameDirectory(stateDir), "run.json"), "utf8"),
  );
  assert.equal(launched.launch, "0123456789abcdef");
  assert.equal(launched.armed, true);
  const wordless = await start(t, rows, { launch: "not a word" });
  assert.equal(await wordless.done, 1);
  assert.match(wordless.notices.join(""), /--launch is given by watch start/);
  expected.signal();
  assert.equal(await expected.done, 0);
  const other = await start(t, rows, { expect: "0".repeat(64) });
  assert.equal(await other.done, 1);
  assert.match(
    other.notices.join(""),
    /the watch file is not what it was when this watcher was asked for \(--expect\)/,
  );
  assert.deepEqual(other.adapter.opened, []);
});

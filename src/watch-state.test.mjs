import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  WatchNameTaken,
  WatchStateUnusable,
  inspectWatch,
  keyId,
  listWatchNames,
  openWatchStore,
  removeWatch,
  requestWatchStop,
  triggerDefinitionHash,
  watchHolder,
  watchNameDirectory,
  watchStateRoot,
  watchStateRootIsFixed,
  withdrawWatchStop,
} from "./watch-state.mjs";

const MODULE = new URL("./watch-state.mjs", import.meta.url).href;
const windows = process.platform === "win32";

// A state directory for one test. Stores that are still open at its end
// are closed before the directory is removed: Windows does not remove a
// folder while a lock in it is held.
const stillOpen = new WeakMap();
async function stateRoot(t) {
  const base = await mkdtemp(path.join(tmpdir(), "watch-state-"));
  const stores = [];
  stillOpen.set(t, stores);
  t.after(async () => {
    for (const store of stores) {
      await store.close();
    }
    await rm(base, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 50,
    });
  });
  return path.join(base, "state", "watch");
}
// Opens a store that the test's end closes.
async function opened(t, options) {
  const store = await openWatchStore(options);
  stillOpen.get(t).push(store);
  return store;
}

test("the state directory is the one the setting names, else the system's place for it", () => {
  const home = path.resolve("/home/me");
  assert.equal(
    watchStateRoot({ env: {}, platform: "darwin", home }),
    path.join(
      home,
      "Library",
      "Application Support",
      "mcp-browser-dev-tools",
      "watch",
    ),
  );
  assert.equal(
    watchStateRoot({ env: {}, platform: "linux", home }),
    path.join(home, ".local", "state", "mcp-browser-dev-tools", "watch"),
  );
  assert.equal(
    watchStateRoot({
      env: { XDG_STATE_HOME: path.resolve("/state") },
      platform: "linux",
      home,
    }),
    path.join(path.resolve("/state"), "mcp-browser-dev-tools", "watch"),
  );
  assert.equal(
    watchStateRoot({
      env: { LOCALAPPDATA: path.resolve("/local") },
      platform: "win32",
      home,
    }),
    path.join(path.resolve("/local"), "mcp-browser-dev-tools", "watch"),
  );
  assert.equal(
    watchStateRoot({ env: {}, platform: "win32", home }),
    path.join(home, "AppData", "Local", "mcp-browser-dev-tools", "watch"),
  );
  for (const platform of ["darwin", "linux", "win32"]) {
    assert.equal(
      watchStateRoot({
        env: { MCP_BROWSER_STATE_DIR: " ~/watchers " },
        platform,
        home,
      }),
      path.join(home, "watchers", "watch"),
    );
  }
  // A state directory given by a relative path is another folder in
  // every working directory: it keeps state as before, and is told apart
  // by whoever keeps permissions.
  const homes = {
    darwin: "/Users/me",
    linux: "/home/me",
    win32: "C:\\Users\\me",
  };
  for (const [env, platform, fixed, home = homes[platform]] of [
    [{}, "darwin", true],
    [{}, "linux", true],
    [{}, "win32", true],
    [{ MCP_BROWSER_STATE_DIR: "~/watchers" }, "linux", true],
    [{ MCP_BROWSER_STATE_DIR: "/var/watchers" }, "linux", true],
    [{ MCP_BROWSER_STATE_DIR: ".state" }, "linux", false],
    [{ MCP_BROWSER_STATE_DIR: "state/here" }, "darwin", false],
    [{ MCP_BROWSER_STATE_DIR: "C:\\state" }, "win32", true],
    [{ MCP_BROWSER_STATE_DIR: "\\state" }, "win32", false],
    // A share is a server and a share: less than that is on the drive
    // the command was started from.
    [{ MCP_BROWSER_STATE_DIR: "\\\\server\\share\\state" }, "win32", true],
    [{ MCP_BROWSER_STATE_DIR: "//server" }, "win32", false],
    [{ XDG_STATE_HOME: "/var/state" }, "linux", true],
    [{ XDG_STATE_HOME: "state" }, "linux", false],
    // Only the setting of its own has ~ read as the home directory:
    // elsewhere it is a folder called ~, in the working directory.
    [{ XDG_STATE_HOME: "~/state" }, "linux", false],
    [{ LOCALAPPDATA: "~/AppData" }, "win32", false],
    // Not what the state directory comes from on that system.
    [{ XDG_STATE_HOME: "state" }, "darwin", true],
    [{ LOCALAPPDATA: "AppData" }, "win32", false],
    [{ LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" }, "win32", true],
    // What is given wins over what it would come from.
    [
      { MCP_BROWSER_STATE_DIR: "/var/watchers", XDG_STATE_HOME: "state" },
      "linux",
      true,
    ],
    // A home directory that is a relative path makes what comes from it
    // one too.
    [{}, "darwin", false, "home/me"],
    [{}, "linux", false, "home/me"],
    [{}, "win32", false, "Users\\me"],
    [{ MCP_BROWSER_STATE_DIR: "~/watchers" }, "linux", false, "home/me"],
    [{ MCP_BROWSER_STATE_DIR: "/var/watchers" }, "linux", true, "home/me"],
    [{ XDG_STATE_HOME: "/var/state" }, "linux", true, "home/me"],
  ]) {
    assert.equal(
      watchStateRootIsFixed({ env, platform, home }),
      fixed,
      `${JSON.stringify(env)} on ${platform} with home ${home}`,
    );
  }
  // A name's directory can never be the secret, or a device on Windows.
  assert.equal(path.basename(watchNameDirectory("root", "secret")), "w-secret");
  assert.equal(path.basename(watchNameDirectory("root", "con")), "w-con");
});

test("a name is one watcher at a time, and free again when its holder lets go", async (t) => {
  const root = await stateRoot(t);
  const first = await openWatchStore({ root, name: "inbox" });
  await assert.rejects(
    openWatchStore({ root, name: "inbox" }),
    (error) =>
      error instanceof WatchNameTaken &&
      error.message === "a watcher named inbox is running",
  );
  // Another name is another lock.
  const other = await openWatchStore({ root, name: "secret" });
  await other.close();

  await first.writeRecord({ instance: "abc", pid: 1, startedAt: "now" });
  assert.deepEqual(
    JSON.parse(await readFile(path.join(first.directory, "run.json"), "utf8")),
    { instance: "abc", pid: 1, startedAt: "now" },
  );
  if (!windows) {
    for (const directory of [root, first.directory]) {
      assert.equal((await stat(directory)).mode & 0o777, 0o700);
    }
    assert.equal((await stat(`${first.directory}.lock`)).mode & 0o777, 0o600);
  }
  await first.close();
  // The record went with it, and with nothing kept, the name's directory:
  // what stays are the locks, beside the directories and never in them.
  assert.deepEqual((await readdir(root)).sort(), [
    "w-inbox.lock",
    "w-secret.lock",
  ]);
  const again = await openWatchStore({ root, name: "inbox" });
  await again.close();
  await again.close();

  // A name is a watch name, so that no path leads out of here.
  for (const name of ["../elsewhere", "a/b", "", "UPPER", "x".repeat(41)]) {
    await assert.rejects(
      openWatchStore({ root, name }),
      /that is not a watch name/,
    );
  }
});

test("the lock is the system's: a holder that is killed frees the name", async (t) => {
  const root = await stateRoot(t);
  const holder = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { openWatchStore } from ${JSON.stringify(MODULE)};
       const store = await openWatchStore({ root: process.argv[1], name: "inbox" });
       await store.writeRecord({ instance: "killed", pid: process.pid });
       console.log("held");
       setInterval(() => {}, 1000);`,
      root,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  t.after(() => holder.kill("SIGKILL"));
  await new Promise((resolve, reject) => {
    holder.stdout.once("data", resolve);
    holder.once("exit", () => reject(new Error("the holder exited")));
  });
  await assert.rejects(openWatchStore({ root, name: "inbox" }), WatchNameTaken);

  const exited = new Promise((resolve) => holder.once("exit", resolve));
  holder.kill("SIGKILL");
  await exited;
  // Nothing was cleaned up, and nothing has to be: the record is left,
  // and the name can be taken.
  const directory = watchNameDirectory(root, "inbox");
  assert.equal(
    JSON.parse(await readFile(path.join(directory, "run.json"), "utf8"))
      .instance,
    "killed",
  );
  // Whoever takes the name removes that record first: nobody who asks
  // which run holds the name now is told of the dead one.
  const store = await openWatchStore({ root, name: "inbox" });
  assert.deepEqual(await readdir(directory), []);
  assert.deepEqual(await watchHolder({ root, name: "inbox" }), {
    running: true,
    instance: null,
    armed: false,
    launch: null,
    stopWithin: null,
  });
  await store.close();
});

test("seen keys are saved as keyed hashes and read back", async (t) => {
  const root = await stateRoot(t);
  const store = await opened(t, { root, name: "inbox" });
  assert.equal(await store.load(), null);

  const secret = await store.secret();
  assert.equal(secret.length, 32);
  const definition = triggerDefinitionHash({
    url: "https://mail.example/inbox",
    trigger: { items: ".row", fields: { text: {} }, key: ["text"] },
  });
  const id = keyId(secret, definition, '["invoice 42"]');
  assert.match(id, /^[A-Za-z0-9_-]{22}$/);
  // The same key of another definition, or under another secret, is
  // another id.
  assert.notEqual(
    id,
    keyId(
      secret,
      triggerDefinitionHash({
        url: "https://mail.example/inbox",
        trigger: { items: ".line", fields: { text: {} }, key: ["text"] },
      }),
      '["invoice 42"]',
    ),
  );
  assert.notEqual(id, keyId(Buffer.alloc(32, 1), definition, '["invoice 42"]'));

  const gone = keyId(secret, definition, '["invoice 41"]');
  await store.save({
    triggers: new Map([
      ["rows", { def: definition, here: [id], gone: [gone] }],
    ]),
  });
  assert.deepEqual(await store.load(), {
    triggers: new Map([
      ["rows", { def: definition, here: [id], gone: [gone] }],
    ]),
    unfinished: false,
  });
  // The word that a program was under way is kept only while it is.
  await store.save({
    triggers: new Map([["rows", { def: definition, here: [id], gone: [] }]]),
    unfinished: true,
  });
  assert.equal((await store.load()).unfinished, true);
  await store.save({
    triggers: new Map([
      ["rows", { def: definition, here: [id], gone: [gone] }],
    ]),
  });
  assert.equal((await store.load()).unfinished, false);
  // Nothing of the page is in the file: not the key, not the URL.
  const text = await readFile(path.join(store.directory, "state.json"), "utf8");
  assert.doesNotMatch(text, /invoice|mail\.example|\.row/);
  if (!windows) {
    assert.equal(
      (await stat(path.join(store.directory, "state.json"))).mode & 0o777,
      0o600,
    );
    assert.equal((await stat(path.join(root, "secret"))).mode & 0o777, 0o600);
  }

  // The secret is the installation's: another name reads the same one.
  const other = await openWatchStore({ root, name: "other" });
  assert.deepEqual(await other.secret(), secret);
  await other.close();
  assert.deepEqual((await readdir(root)).sort(), [
    "secret",
    "w-inbox",
    "w-inbox.lock",
    "w-other.lock",
  ]);
});

test("of two first starts one makes the secret and the other reads it", async (t) => {
  const root = await stateRoot(t);
  const stores = await Promise.all(
    ["a", "b", "c", "d"].map((name) => opened(t, { root, name })),
  );
  const secrets = await Promise.all(stores.map((store) => store.secret()));
  for (const secret of secrets) {
    assert.deepEqual(secret, secrets[0]);
  }
  assert.deepEqual(
    (await readdir(root)).filter((entry) => !entry.startsWith("w-")),
    ["secret"],
  );
});

test("a saved state that is not this program's is refused, not started over", async (t) => {
  const root = await stateRoot(t);
  const store = await opened(t, { root, name: "inbox" });
  const file = path.join(store.directory, "state.json");
  const definition = "a".repeat(64);
  await store.save({
    triggers: new Map([["rows", { def: definition, here: [], gone: [] }]]),
  });
  const good = JSON.parse(await readFile(file, "utf8"));

  for (const [text, message] of [
    ["{ not json", /not JSON/],
    ["[]", /not an object/],
    [JSON.stringify({ ...good, version: 2 }), /another version/],
    [JSON.stringify({ ...good, check: "0".repeat(32) }), /another secret/],
    [JSON.stringify({ ...good, triggers: [] }), /not what this program wrote/],
    [
      JSON.stringify({
        ...good,
        triggers: { rows: { def: definition, here: ["short"], gone: [] } },
      }),
      /not what this program wrote/,
    ],
    [
      JSON.stringify({
        ...good,
        triggers: { rows: { def: "x", here: [], gone: [] } },
      }),
      /not what this program wrote/,
    ],
    // A key is on the page or gone, not both, and is there once.
    [
      JSON.stringify({
        ...good,
        triggers: {
          rows: {
            def: definition,
            here: ["A".repeat(22)],
            gone: ["A".repeat(22)],
          },
        },
      }),
      /not what this program wrote/,
    ],
    [
      JSON.stringify({
        ...good,
        triggers: {
          rows: {
            def: definition,
            here: ["B".repeat(22), "B".repeat(22)],
            gone: [],
          },
        },
      }),
      /not what this program wrote/,
    ],
  ]) {
    await writeFile(file, text);
    await assert.rejects(
      store.load(),
      (error) =>
        error instanceof WatchStateUnusable && message.test(error.message),
      text,
    );
  }

  // A secret that was replaced makes every saved key meaningless.
  await writeFile(file, JSON.stringify(good));
  assert.notEqual(await store.load(), null);
  await writeFile(path.join(root, "secret"), Buffer.alloc(32, 7));
  const later = await openWatchStore({ root, name: "later" });
  await later.close();
  const reopened = store;
  await reopened.close();
  const fresh = await opened(t, { root, name: "inbox" });
  await assert.rejects(fresh.load(), /another secret/);

  await writeFile(path.join(root, "secret"), "too short");
  const broken = await opened(t, { root, name: "broken" });
  await assert.rejects(
    broken.secret(),
    /secret is not what this program wrote/,
  );
});

test(
  "a state directory others can write is refused",
  { skip: windows && "Windows has no such modes" },
  async (t) => {
    const root = await stateRoot(t);
    const store = await openWatchStore({ root, name: "inbox" });
    // Something kept, so that the name's directory stays.
    await store.writeRecord({ instance: "a".repeat(16) });
    await store.close({ keepRecord: true });
    await chmod(root, 0o770);
    await assert.rejects(
      openWatchStore({ root, name: "inbox" }),
      (error) =>
        error instanceof WatchStateUnusable && /chmod 700/.test(error.message),
    );
    await chmod(root, 0o700);
    await chmod(store.directory, 0o707);
    await assert.rejects(openWatchStore({ root, name: "inbox" }), /chmod 700/);
    // Refused, and the name is not left taken.
    await chmod(store.directory, 0o700);
    await (await openWatchStore({ root, name: "inbox" })).close();
  },
);

test("a name held in this process is refused here without letting go of its lock", async (t) => {
  const root = await stateRoot(t);
  await opened(t, { root, name: "inbox" });
  // Where locks are per process, opening and closing the lock file once
  // more would free it for everyone else.
  await assert.rejects(openWatchStore({ root, name: "inbox" }), WatchNameTaken);
  const other = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { openWatchStore } from ${JSON.stringify(MODULE)};
       try {
         await openWatchStore({ root: process.argv[1], name: "inbox" });
         console.log("taken");
       } catch (error) {
         console.log(error.code);
       }`,
      root,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  let said = "";
  other.stdout.on("data", (chunk) => {
    said += chunk;
  });
  await new Promise((resolve) => other.once("close", resolve));
  assert.equal(said.trim(), "WATCH_NAME_TAKEN");
});

test(
  "a state file that is not a plain file is refused, not waited on",
  { skip: windows && "needs mkfifo" },
  async (t) => {
    const root = await stateRoot(t);
    const store = await opened(t, { root, name: "inbox" });
    execFileSync("mkfifo", [path.join(store.directory, "state.json")]);
    await assert.rejects(
      store.load(),
      (error) =>
        error instanceof WatchStateUnusable &&
        /state\.json in the state directory is not a plain file/.test(
          error.message,
        ),
    );
  },
);

// A process of its own that holds a name until it is killed.
async function holder(t, root, name, record) {
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { openWatchStore } from ${JSON.stringify(MODULE)};
       const store = await openWatchStore({ root: process.argv[1], name: process.argv[2] });
       await store.writeRecord(JSON.parse(process.argv[3]));
       console.log("held");
       setInterval(() => {}, 1000);`,
      root,
      name,
      JSON.stringify(record),
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  t.after(() => child.kill("SIGKILL"));
  await new Promise((resolve, reject) => {
    child.stdout.once("data", resolve);
    child.once("exit", () => reject(new Error("the holder exited")));
  });
  return {
    kill: async () => {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGKILL");
      await exited;
    },
  };
}

test("what is kept for a name can be listed and looked at, running, killed or stopped", async (t) => {
  const root = await stateRoot(t);
  assert.deepEqual(await listWatchNames(root), []);
  assert.deepEqual(await inspectWatch({ root, name: "nothing" }), {
    name: "nothing",
    state: "stopped",
  });
  // Looking makes nothing.
  assert.deepEqual(await listWatchNames(root), []);

  const instance = "0123456789abcdef";
  const running = await holder(t, root, "mail", {
    instance,
    pid: 4242,
    startedAt: "2026-12-01T00:00:00.000Z",
  });
  const stopped = await openWatchStore({ root, name: "done" });
  await stopped.save({
    triggers: new Map([
      [
        "rows",
        { def: "a".repeat(64), here: ["A".repeat(22)], gone: ["B".repeat(22)] },
      ],
    ]),
  });
  await stopped.close();
  assert.deepEqual(await listWatchNames(root), ["done", "mail"]);

  assert.deepEqual(await inspectWatch({ root, name: "mail" }), {
    name: "mail",
    state: "running",
    pid: 4242,
    startedAt: "2026-12-01T00:00:00.000Z",
    instance,
  });
  const done = await inspectWatch({ root, name: "done" });
  assert.equal(done.state, "stopped");
  assert.deepEqual(done.saved.keys, { rows: 2 });
  assert.ok(Date.parse(done.saved.at) <= Date.now());

  // Looking does not take the name from who holds it, nor keep another
  // from taking a free one.
  await assert.rejects(openWatchStore({ root, name: "mail" }), WatchNameTaken);
  await (await openWatchStore({ root, name: "done" })).close();

  // Killed: its record is left, and says who it was.
  await running.kill();
  const dead = await inspectWatch({ root, name: "mail" });
  assert.equal(dead.state, "dead");
  assert.equal(dead.pid, 4242);

  // A state file that cannot be read is said. A record that cannot be
  // read still says that a watcher was there.
  await writeFile(
    path.join(watchNameDirectory(root, "done"), "state.json"),
    "{",
  );
  assert.deepEqual((await inspectWatch({ root, name: "done" })).saved, {
    error: true,
  });
  await writeFile(path.join(watchNameDirectory(root, "mail"), "run.json"), "{");
  assert.deepEqual(await inspectWatch({ root, name: "mail" }), {
    name: "mail",
    state: "dead",
  });
  // Only directories are names: a link with a name's form is not one.
  await symlink(tmpdir(), path.join(root, "w-link"), "junction");
  assert.deepEqual(await listWatchNames(root), ["done", "mail"]);
});

test("a running watcher is asked to stop through a file addressed to it", async (t) => {
  const root = await stateRoot(t);
  assert.deepEqual(await watchHolder({ root, name: "mail" }), {
    running: false,
    instance: null,
    armed: false,
    launch: null,
    stopWithin: null,
  });
  const instance = "fedcba9876543210";
  const store = await opened(t, { root, name: "mail" });
  // Held, and not yet said which run it is.
  assert.deepEqual(await watchHolder({ root, name: "mail" }), {
    running: true,
    instance: null,
    armed: false,
    launch: null,
    stopWithin: null,
  });
  await store.writeRecord({ instance, pid: process.pid, startedAt: "now" });
  assert.deepEqual(await watchHolder({ root, name: "mail" }), {
    running: true,
    instance,
    armed: false,
    launch: null,
    stopWithin: null,
  });
  // Armed once the run says so, and by nothing that only looks like it.
  for (const [armed, said] of [
    [true, true],
    ["yes", false],
    [1, false],
  ]) {
    await store.writeRecord({
      instance,
      pid: process.pid,
      startedAt: "now",
      armed,
      terminal: "t77",
    });
    assert.equal((await watchHolder({ root, name: "mail" })).armed, said);
  }
  assert.equal((await inspectWatch({ root, name: "mail" })).terminal, "t77");
  await store.writeRecord({
    instance,
    pid: process.pid,
    startedAt: "now",
    terminal: "t7; rm -rf ~",
  });
  assert.equal(
    (await inspectWatch({ root, name: "mail" })).terminal,
    undefined,
  );
  // The word watch start gave it, where it is one.
  for (const [launch, said] of [
    ["0123456789abcdef", "0123456789abcdef"],
    ["0123", null],
    [7, null],
  ]) {
    await store.writeRecord({ instance, pid: 1, startedAt: "now", launch });
    assert.equal((await watchHolder({ root, name: "mail" })).launch, said);
  }
  await store.writeRecord({ instance, pid: process.pid, startedAt: "now" });
  assert.equal(await store.stopRequested(instance), false);

  assert.equal(await requestWatchStop({ root, name: "mail", instance }), true);
  assert.equal(await requestWatchStop({ root, name: "mail", instance }), true);
  assert.equal(await store.stopRequested(instance), true);
  // Addressed to that run and no other: one for a run that is no longer
  // there is not heard, and is removed.
  await requestWatchStop({ root, name: "mail", instance: "0".repeat(16) });
  assert.equal(await store.stopRequested(instance), true);
  assert.deepEqual(
    (await readdir(store.directory)).filter((entry) =>
      entry.startsWith("stop-"),
    ),
    [`stop-${instance}`],
  );
  await withdrawWatchStop({ root, name: "mail", instance });
  assert.equal(await store.stopRequested(instance), false);
  await requestWatchStop({ root, name: "mail", instance });
  await store.clearStopRequests();
  assert.equal(await store.stopRequested(instance), false);

  // A request to stop now is a second file, heard as "now" with or
  // without the plain one, and removed with it.
  assert.equal(
    await requestWatchStop({ root, name: "mail", instance, now: true }),
    true,
  );
  assert.equal(await store.stopRequested(instance), "now");
  await requestWatchStop({ root, name: "mail", instance });
  await requestWatchStop({
    root,
    name: "mail",
    instance: "1".repeat(16),
    now: true,
  });
  assert.equal(await store.stopRequested(instance), "now");
  assert.deepEqual((await readdir(store.directory)).sort(), [
    `now-${instance}`,
    "run.json",
    `stop-${instance}`,
  ]);
  await withdrawWatchStop({ root, name: "mail", instance });
  assert.equal(await store.stopRequested(instance), false);
  await requestWatchStop({ root, name: "mail", instance, now: true });
  await store.clearStopRequests();
  assert.equal(await store.stopRequested(instance), false);

  // How long its ending may take is the run's to say, within bounds.
  for (const [stopWithin, heard] of [
    [90, 90],
    [630, 630],
    [631, null],
    [0, null],
    [1.5, null],
    ["90", null],
  ]) {
    await store.writeRecord({ instance, stopWithin });
    assert.equal((await watchHolder({ root, name: "mail" })).stopWithin, heard);
  }

  // A run that has gone, and its directory with it, is not asked, and
  // that is not an error.
  assert.equal(await requestWatchStop({ root, name: "gone", instance }), false);

  // An instance is sixteen hex digits, and nothing that could name
  // another file.
  await assert.rejects(
    requestWatchStop({ root, name: "mail", instance: "../../x" }),
    /not a run of a watcher/,
  );
  if (!windows) {
    // Something that is not a plain file in its place is not opened.
    execFileSync("mkfifo", [
      path.join(store.directory, `stop-${"1".repeat(16)}`),
    ]);
    await assert.rejects(
      requestWatchStop({ root, name: "mail", instance: "1".repeat(16) }),
      /not a plain file/,
    );
  }
});

test("what is kept for a name is removed, but not while a watcher holds it", async (t) => {
  const root = await stateRoot(t);
  assert.equal(await removeWatch({ root, name: "mail" }), false);

  const running = await holder(t, root, "mail", { instance: "a".repeat(16) });
  await assert.rejects(removeWatch({ root, name: "mail" }), WatchNameTaken);
  await running.kill();
  assert.equal(await removeWatch({ root, name: "mail" }), true);
  assert.deepEqual(await listWatchNames(root), []);
  // The secret is the installation's, and stays, as does the lock.
  const again = await openWatchStore({ root, name: "mail" });
  await again.secret();
  await again.writeRecord({ instance: "b".repeat(16) });
  await again.close({ keepRecord: true });
  assert.equal(await removeWatch({ root, name: "mail" }), true);
  assert.deepEqual((await readdir(root)).sort(), ["secret", "w-mail.lock"]);
  assert.equal(await removeWatch({ root, name: "mail" }), false);

  // A link in place of a name's directory is removed as a link: what it
  // points to is not touched.
  const elsewhere = path.join(path.dirname(root), "elsewhere");
  await mkdir(elsewhere);
  await writeFile(path.join(elsewhere, "keep.txt"), "mine");
  await writeFile(path.join(elsewhere, "run.json"), "not a watcher's");
  await symlink(elsewhere, path.join(root, "w-link"), "junction");
  await assert.rejects(
    openWatchStore({ root, name: "link" }),
    /w-link in the state directory is not a directory/,
  );
  // Nothing behind the link was touched by the start that was refused.
  assert.equal(
    await readFile(path.join(elsewhere, "run.json"), "utf8"),
    "not a watcher's",
  );
  assert.equal(await removeWatch({ root, name: "link" }), true);
  assert.equal(
    await readFile(path.join(elsewhere, "keep.txt"), "utf8"),
    "mine",
  );
  assert.deepEqual((await readdir(root)).sort(), [
    "secret",
    "w-link.lock",
    "w-mail.lock",
  ]);

  // Held in this process: refused here too.
  await opened(t, { root, name: "here" });
  await assert.rejects(removeWatch({ root, name: "here" }), WatchNameTaken);
});

test("a look for a request that is under way ends before the name is let go", async (t) => {
  const root = await stateRoot(t);
  const instance = "a".repeat(16);
  const store = await openWatchStore({ root, name: "mail" });
  await store.writeRecord({ instance });
  await requestWatchStop({ root, name: "mail", instance: "b".repeat(16) });
  // The look starts, and the store is closed before it has ended: the
  // close waits for it, and a store that is closed looks at nothing.
  const looking = store.stopRequested(instance);
  await store.close({ keepRecord: true });
  assert.equal(await looking, false);
  assert.equal(await store.stopRequested(instance), false);
  // Whatever the next holder is asked is its own to hear.
  const next = await opened(t, { root, name: "mail" });
  const successor = "c".repeat(16);
  await next.writeRecord({ instance: successor });
  await requestWatchStop({ root, name: "mail", instance: successor });
  assert.equal(await store.stopRequested(instance), false);
  assert.equal(await next.stopRequested(successor), true);
});

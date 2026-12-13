import { createHash, createHmac, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// What the watch command keeps on disk: for each watch name a lock that
// makes the name one watcher at a time, a record of who holds it, and,
// where the watch file asks for it, the keys its triggers have seen, so
// that a watcher started again can tell what came while it was away.
//
// Nothing of a page is written here: no URL, no selector, no field value.
// A key is kept as a keyed hash under a secret of this installation.

export const WATCH_STATE_VERSION = 1;
// Seen keys kept per trigger; beyond that the ones seen longest ago go.
export const WATCH_STATE_KEYS = 10_000;

const SECRET_BYTES = 32;
const ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;
const DEF_PATTERN = /^[0-9a-f]{64}$/;
// How long a rename is tried again where another program has the file
// open (Windows).
const RENAME_RETRY_MS = 1000;
// How often a lock that is held is asked for before the name counts as
// taken, and how far apart.
const LOCK_TRIES = 4;
const LOCK_RETRY_MS = 50;
const NAME_DIRECTORY = /^w-([a-z0-9_-]{1,40})$/;
const INSTANCE_PATTERN = /^[0-9a-f]{16}$/;
// A request to a run of a watcher: to stop, or to stop now.
const REQUEST_PATTERN = /^(?:stop|now)-/;
// The longest a run may say it needs to stop, in seconds: its programs'
// times, at their largest, and the rest of an ending.
export const WATCH_STOP_WITHIN_S = 630;

export class WatchNameTaken extends Error {
  constructor(name) {
    super(`a watcher named ${name} is running`);
    this.code = "WATCH_NAME_TAKEN";
  }
}

// A state directory or a state file that cannot be used as it is.
export class WatchStateUnusable extends Error {
  constructor(message, options) {
    super(message, options);
    this.code = "WATCH_STATE_UNUSABLE";
  }
}

// Whether a path names the same place from every working directory: an
// absolute one, which on Windows also names its drive, or its server and
// its share.
export function isFixedPath(file, platform = process.platform) {
  return typeof file !== "string"
    ? false
    : platform === "win32"
      ? /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/]+[^\\/]+)/i.test(file)
      : file.startsWith("/");
}

// Whether the state directory is the same from every working directory:
// what watchStateRoot takes it from, before that is made absolute. One
// that is given by a relative path is another folder in each directory, a
// checked-out repository's among them: such a folder keeps locks and
// saved keys as before, and no permissions.
export function watchStateRootIsFixed({
  env = process.env,
  platform = process.platform,
  home = os.homedir(),
} = {}) {
  const fixed = (file) => isFixedPath(file, platform);
  const given = (env.MCP_BROWSER_STATE_DIR ?? "").trim();
  if (given) {
    return given === "~" || given.startsWith("~/") ? fixed(home) : fixed(given);
  }
  if (platform === "darwin") {
    return fixed(home);
  }
  const from = (
    (platform === "win32" ? env.LOCALAPPDATA : env.XDG_STATE_HOME) ?? ""
  ).trim();
  return from ? fixed(from) : fixed(home);
}

// The directory watchers keep their state in.
export function watchStateRoot({
  env = process.env,
  platform = process.platform,
  home = os.homedir(),
} = {}) {
  const given = (env.MCP_BROWSER_STATE_DIR ?? "").trim();
  let base;
  if (given) {
    base = path.resolve(
      given === "~" || given.startsWith("~/")
        ? path.join(home, given.slice(2))
        : given,
    );
  } else if (platform === "darwin") {
    base = path.join(
      home,
      "Library",
      "Application Support",
      "mcp-browser-dev-tools",
    );
  } else if (platform === "win32") {
    base = path.join(
      (env.LOCALAPPDATA ?? "").trim() || path.join(home, "AppData", "Local"),
      "mcp-browser-dev-tools",
    );
  } else {
    base = path.join(
      (env.XDG_STATE_HOME ?? "").trim() || path.join(home, ".local", "state"),
      "mcp-browser-dev-tools",
    );
  }
  return path.join(base, "watch");
}

const WATCH_NAME = /^[a-z0-9_-]{1,40}$/;

// A name's directory. The prefix keeps a watch named "secret", or "con"
// on Windows, from meaning another file. Nothing but a watch name makes a
// path here, so none leads out of the state directory.
export function watchNameDirectory(root, name) {
  if (typeof name !== "string" || !WATCH_NAME.test(name)) {
    throw new WatchStateUnusable("that is not a watch name");
  }
  return path.join(root, `w-${name}`);
}

// A name's lock: a file beside its directory, not in it, so that the
// directory can be removed under the lock, and by one removal. It is
// never removed itself.
function watchLockFile(root, name) {
  return `${watchNameDirectory(root, name)}.lock`;
}

// Makes a directory that only its owner can use, or refuses one that is
// not: whoever can write there can stop a watcher or forge its state.
export async function privateDirectory(directory, { real = false } = {}) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  // A name's directory is a directory of its own, not a link to one:
  // what is removed for a name must be what was kept for it.
  if (real && !(await lstat(directory)).isDirectory()) {
    throw new WatchStateUnusable(
      `${path.basename(directory)} in the state directory is not a directory`,
    );
  }
  if (process.platform === "win32") {
    // No such modes there; the folder is under the user's profile.
    return;
  }
  const info = await stat(directory);
  if (!info.isDirectory()) {
    throw new WatchStateUnusable("the state directory is not a directory");
  }
  if (info.uid !== process.getuid()) {
    throw new WatchStateUnusable("the state directory belongs to another user");
  }
  if ((info.mode & 0o022) !== 0) {
    throw new WatchStateUnusable(
      "the state directory can be written by its group or by others; make it yours alone (chmod 700)",
    );
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Reads a file of the state directory. Opened without waiting, and looked
// at before it is read: something that is not a plain file, a pipe say,
// would hold the watcher while it has the name. A missing file is ENOENT.
export async function readPlainFile(file, encoding) {
  const handle = await open(
    file,
    constants.O_RDONLY | (constants.O_NONBLOCK ?? 0),
  );
  try {
    if (!(await handle.stat()).isFile()) {
      throw new WatchStateUnusable(
        `${path.basename(file)} in the state directory is not a plain file`,
      );
    }
    return await handle.readFile(encoding);
  } finally {
    await handle.close();
  }
}

// Takes away the temporary file of a replacement that failed, and
// answers with the failure. The file's name is random and this process's
// own, so it is tried again for a while where another program has it
// open (Windows); one that stays is named in the failure.
async function withoutTemporary(temporary, error) {
  const giveUpAt = Date.now() + RENAME_RETRY_MS;
  for (;;) {
    try {
      await unlink(temporary);
      return error;
    } catch (failure) {
      if (failure.code === "ENOENT") {
        return error;
      }
      if (Date.now() > giveUpAt) {
        return Object.assign(
          new Error(
            `${error.message}; its temporary file, ${temporary}, could not be removed (${failure.code})`,
            { cause: error },
          ),
          { code: error.code },
        );
      }
      await sleep(25);
    }
  }
}

// Replaces a file as one step: written whole under another name, synced,
// and renamed into place.
export async function replaceFile(file, text) {
  const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(text);
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    // Not written whole: nothing of it is left behind.
    throw await withoutTemporary(temporary, error);
  }
  try {
    const giveUpAt = Date.now() + RENAME_RETRY_MS;
    for (;;) {
      try {
        await rename(temporary, file);
        break;
      } catch (error) {
        const shared = ["EPERM", "EACCES", "EBUSY"].includes(error.code);
        if (!shared || process.platform !== "win32" || Date.now() > giveUpAt) {
          throw error;
        }
        await sleep(25);
      }
    }
  } catch (error) {
    throw await withoutTemporary(temporary, error);
  }
  // The rename itself is on disk once its directory is. A file system
  // that has no such thing to do says so, and that is fine; one that
  // fails to do it has not saved the file.
  if (process.platform !== "win32") {
    const directory = await open(path.dirname(file), "r");
    try {
      await directory.sync();
    } catch (error) {
      if (!["EINVAL", "ENOTSUP", "ENOSYS"].includes(error.code)) {
        throw error;
      }
    } finally {
      await directory.close();
    }
  }
}

// The secret keys are hashed under: 32 random bytes, made at first use.
// It is written whole and then linked to its name, which fails if the
// name exists: of two first starts one makes it and the other reads it.
async function installationSecret(root) {
  const file = path.join(root, "secret");
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const secret = await readPlainFile(file);
      if (secret.length !== SECRET_BYTES) {
        throw new WatchStateUnusable(
          "the state directory's secret is not what this program wrote",
        );
      }
      return secret;
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw error;
      }
    }
    const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(randomBytes(SECRET_BYTES));
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await link(temporary, file);
    } catch (error) {
      if (error.code !== "EEXIST") {
        throw error;
      }
    } finally {
      await unlink(temporary).catch(() => {});
    }
  }
  throw new WatchStateUnusable("the state directory's secret cannot be read");
}

// What gives a trigger's keys their meaning: a saved key is compared only
// with keys made the same way from the same page.
export function triggerDefinitionHash({ url, urlPrefix, trigger }) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        url,
        urlPrefix ?? null,
        trigger.items,
        trigger.fields,
        trigger.where ?? null,
        trigger.key,
        // Of a trigger that reads an endpoint: that it does, and the
        // address it asks. (How often is not part of what its keys mean.)
        ...(trigger.source === "fetch"
          ? ["fetch", endpointAddress(url, trigger.fetch?.url)]
          : []),
      ]),
    )
    .digest("hex");
}

// An endpoint's address as its watch asks it: against the origin of the
// file's url. As written where that cannot be read.
function endpointAddress(url, address) {
  try {
    const whole = new URL(address, `${new URL(url).origin}/`);
    whole.hash = "";
    return whole.href;
  } catch {
    return String(address);
  }
}

// A key as it is kept: the first 16 bytes of an HMAC under the secret.
export function keyId(secret, definition, key) {
  return createHmac("sha256", secret)
    .update(`${definition}\n${key}`)
    .digest()
    .subarray(0, 16)
    .toString("base64url");
}

function checkValue(secret) {
  return createHmac("sha256", secret)
    .update(`mcp-browser-dev-tools watch state v${WATCH_STATE_VERSION}`)
    .digest("hex")
    .slice(0, 32);
}

// The keys of one trigger as they were saved: each once, on the page or
// gone, and no more of them than are kept.
function savedKeys(here, gone) {
  if (!Array.isArray(here) || !Array.isArray(gone)) {
    return false;
  }
  const all = [...here, ...gone];
  return (
    all.length <= WATCH_STATE_KEYS &&
    all.every((id) => typeof id === "string" && ID_PATTERN.test(id)) &&
    new Set(all).size === all.length
  );
}

// The locks this process holds, by file. Where the system's locks are per
// process, closing any other handle of a locked file lets the lock go, and
// SQLite would still refuse a second connection from here while another
// process took the name: so a name held here is refused here, and its
// file is not touched.
const heldLocks = new Set();

// Takes the lock of a name: a database of Node's SQLite whose exclusive
// lock this process holds until it ends. The system frees it when the
// process goes, however it goes, so nothing is ever judged stale: no
// process id is trusted and no clock compared.
async function takeLock(file, name, tries) {
  if (heldLocks.has(file)) {
    throw new WatchNameTaken(name);
  }
  heldLocks.add(file);
  try {
    return await takeFileLock(file, name, tries);
  } catch (error) {
    heldLocks.delete(file);
    throw error;
  }
}

export async function takeFileLock(file, name, tries = LOCK_TRIES) {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import("node:sqlite"));
  } catch (error) {
    throw new WatchStateUnusable(
      "this Node was built without SQLite, which the lock of a watch name needs",
      { cause: error },
    );
  }
  // Made with the mode it is to have, before SQLite opens it. One that is
  // there is left alone: opening and closing it here could let go of a
  // lock on it.
  try {
    await (await open(file, "wx", 0o600)).close();
  } catch (error) {
    if (error.code !== "EEXIST") {
      throw error;
    }
  }
  let database;
  // Tried a few times: whoever only looks whether the name is taken
  // (watch ls, watch stop) holds the file for an instant too.
  for (let attempt = 1; ; attempt += 1) {
    try {
      database = new DatabaseSync(file);
      database.exec("PRAGMA busy_timeout = 0");
      // No journal file beside the lock: nothing is ever written to it.
      database.exec("PRAGMA journal_mode = MEMORY");
      database.exec("BEGIN EXCLUSIVE");
      break;
    } catch (error) {
      try {
        database?.close();
      } catch {
        // Not open.
      }
      const busy =
        error.errcode === 5 || /locked|busy/i.test(error.message ?? "");
      if (busy && attempt < tries) {
        await sleep(LOCK_RETRY_MS);
        continue;
      }
      if (busy) {
        throw new WatchNameTaken(name);
      }
      throw new WatchStateUnusable(
        "the lock of the watch name could not be taken; the state directory may be on a file system that does not lock files",
        { cause: error },
      );
    }
  }
  return () => {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Released with the close below all the same.
    }
    try {
      database.close();
    } catch {
      // Closed already.
    }
    heldLocks.delete(file);
  };
}

// Opens the state of one watch name and takes its lock. Throws
// WatchNameTaken while another process holds it. Everything the store
// writes or removes is written by the holder of the lock.
export async function openWatchStore({ root, name }) {
  const directory = watchNameDirectory(root, name);
  await privateDirectory(path.dirname(root));
  await privateDirectory(root);
  const recordFile = path.join(directory, "run.json");
  const stateFile = path.join(directory, "state.json");
  const release = await takeLock(watchLockFile(root, name), name);
  // The record of a watcher that was killed goes first of all: whoever
  // asks who holds the name now must not be told of that one. (Between
  // the lock and this, which is no time at all unless the process is
  // suspended right there, it still is.)
  // Only in a directory of the name's own: a link in its place is
  // refused below, and nothing behind it is touched.
  const own = await lstat(directory).then(
    (info) => info.isDirectory(),
    () => false,
  );
  if (own) {
    await unlink(recordFile).catch(() => {});
  }
  try {
    await privateDirectory(directory, { real: true });
  } catch (error) {
    release();
    throw error;
  }
  let secret = null;
  let closed = false;
  // The look for a request to stop that is under way.
  let looking = null;
  const store = {
    directory,
    // Who holds the name, for a person and for the commands that list
    // and stop watchers. Nothing is decided by it.
    async writeRecord(record) {
      await replaceFile(recordFile, `${JSON.stringify(record)}\n`);
    },
    async removeRecord() {
      await unlink(recordFile).catch(() => {});
    },
    async secret() {
      secret ??= await installationSecret(root);
      return secret;
    },
    // The saved state, or null where there is none. A file that is not
    // this program's, is from a newer version, or was made under another
    // secret is refused: starting fresh without saying so would lose what
    // came while the watcher was away.
    async load() {
      let text;
      try {
        text = await readPlainFile(stateFile, "utf8");
      } catch (error) {
        if (error.code === "ENOENT") {
          return null;
        }
        throw error;
      }
      let saved;
      try {
        saved = JSON.parse(text);
      } catch {
        throw new WatchStateUnusable("the saved state is not JSON");
      }
      if (!saved || typeof saved !== "object" || Array.isArray(saved)) {
        throw new WatchStateUnusable("the saved state is not an object");
      }
      if (saved.version !== WATCH_STATE_VERSION) {
        throw new WatchStateUnusable(
          "the saved state is of another version of this program",
        );
      }
      if (saved.check !== checkValue(await store.secret())) {
        throw new WatchStateUnusable(
          "the saved state was made under another secret",
        );
      }
      const { triggers } = saved;
      const usable =
        triggers &&
        typeof triggers === "object" &&
        !Array.isArray(triggers) &&
        Object.values(triggers).every(
          (trigger) =>
            trigger &&
            typeof trigger === "object" &&
            typeof trigger.def === "string" &&
            DEF_PATTERN.test(trigger.def) &&
            savedKeys(trigger.here, trigger.gone),
        );
      if (!usable) {
        throw new WatchStateUnusable(
          "the saved state is not what this program wrote",
        );
      }
      return {
        triggers: new Map(
          Object.entries(triggers).map(([trigger, { def, here, gone }]) => [
            trigger,
            { def, here, gone },
          ]),
        ),
        // A program was under way when this was saved, and nothing was
        // saved after it.
        unfinished: saved.unfinished === true,
      };
    },
    // triggers: Map of name -> { def, here: [id], gone: [id] }, each list
    // from the key seen longest ago to the latest. unfinished says that
    // a program the watcher started may not have ended.
    async save({ triggers, unfinished = false }) {
      if (closed) {
        throw new WatchStateUnusable("the state was closed");
      }
      await replaceFile(
        stateFile,
        `${JSON.stringify({
          version: WATCH_STATE_VERSION,
          check: checkValue(await store.secret()),
          savedAt: new Date().toISOString(),
          triggers: Object.fromEntries(triggers),
          ...(unfinished ? { unfinished: true } : {}),
        })}\n`,
      );
    },
    // Whether watch stop has asked the watcher with this instance id to
    // stop: a file addressed to it, written by a command that cannot
    // hold the lock. A request addressed to another run of the name,
    // which is no longer there, is removed.
    // Resolves to "now" where the request is to stop without waiting for
    // a program, to true for a plain one, and to false for none.
    async stopRequested(instance) {
      if (closed) {
        return false;
      }
      looking = (async () => {
        let asked = false;
        for (const entry of await readdir(directory).catch(() => [])) {
          if (closed) {
            // The name may be another's by now, and so may the requests.
            break;
          }
          if (entry === `now-${instance}`) {
            asked = "now";
          } else if (entry === `stop-${instance}`) {
            asked ||= true;
          } else if (REQUEST_PATTERN.test(entry)) {
            await unlink(path.join(directory, entry)).catch(() => {});
          }
        }
        return asked;
      })();
      try {
        return await looking;
      } finally {
        looking = null;
      }
    },
    // Removes the requests to stop, all of them: the one that was heard,
    // and those for watchers of this name that are no longer there.
    async clearStopRequests() {
      for (const entry of await readdir(directory).catch(() => [])) {
        if (REQUEST_PATTERN.test(entry)) {
          await unlink(path.join(directory, entry)).catch(() => {});
        }
      }
    },
    // Lets the name go. The record is removed first, while the lock is
    // still held.
    async close({ keepRecord = false } = {}) {
      if (closed) {
        return;
      }
      closed = true;
      // A look for a request that is under way ends before the name is
      // let go: after that it could take another run's request for an
      // old one.
      await looking?.catch(() => {});
      if (!keepRecord) {
        await store.removeRecord();
        await store.clearStopRequests();
        // A name with nothing kept leaves no directory behind.
        await rmdir(directory).catch(() => {});
      }
      release();
    },
  };
  return store;
}

// The names that have something kept for them, in order.
export async function listWatchNames(root) {
  const entries = await readdir(root, { withFileTypes: true }).catch(
    (error) => {
      if (error.code === "ENOENT") {
        return [];
      }
      throw error;
    },
  );
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => NAME_DIRECTORY.exec(entry.name)?.[1])
    .filter(Boolean)
    .sort();
}

// Whether a watcher holds the name now: its lock is asked for once and
// let go at once. Nothing is made for a name that has nothing.
async function nameHeld(root, name) {
  const file = watchLockFile(root, name);
  if (heldLocks.has(file)) {
    return true;
  }
  const there = await access(file).then(
    () => true,
    () => false,
  );
  if (!there) {
    return false;
  }
  try {
    (await takeLock(file, name, 1))();
    return false;
  } catch (error) {
    if (error instanceof WatchNameTaken) {
      return true;
    }
    throw error;
  }
}

// A file of a name's directory as JSON: null when it is not there,
// undefined when it is there and cannot be read as JSON.
async function readJson(file) {
  try {
    return JSON.parse(await readPlainFile(file, "utf8"));
  } catch (error) {
    return error.code === "ENOENT" ? null : undefined;
  }
}

function recordInstance(record) {
  return record &&
    typeof record.instance === "string" &&
    INSTANCE_PATTERN.test(record.instance)
    ? record.instance
    : null;
}

// Who holds a name now: whether its lock is held, and the run that says
// it holds it, once it has said so.
export async function watchHolder({ root, name }) {
  const running = await nameHeld(root, name);
  const record = running
    ? await readJson(path.join(watchNameDirectory(root, name), "run.json"))
    : null;
  const within = record?.stopWithin;
  return {
    running,
    instance: recordInstance(record),
    // Whether that run says its watch is armed, for whoever waits to hear
    // it. Only a wait is decided by it.
    armed: record?.armed === true,
    // The word watch start gave that run, where it started it.
    launch:
      typeof record?.launch === "string" && /^[0-9a-f]{16}$/.test(record.launch)
        ? record.launch
        : null,
    // How long that run says its ending may take, where it runs programs.
    // Only a wait is decided by it, and that within bounds.
    stopWithin:
      Number.isInteger(within) && within >= 1 && within <= WATCH_STOP_WITHIN_S
        ? within
        : null,
  };
}

// What is kept for a name, for a person: whether a watcher runs under it
// ("running"), was killed and left its record ("dead"), or neither
// ("stopped"); who that is or was; and how much it has saved. Nothing is
// decided by the record.
export async function inspectWatch({ root, name }) {
  const directory = watchNameDirectory(root, name);
  const running = await nameHeld(root, name);
  const record = await readJson(path.join(directory, "run.json"));
  const saved = await readJson(path.join(directory, "state.json"));
  const triggers =
    saved && typeof saved.triggers === "object" && saved.triggers !== null
      ? Object.entries(saved.triggers)
      : null;
  const instance = recordInstance(record);
  return {
    name,
    // A record that is there says a watcher was, also where it cannot be
    // read.
    state: running ? "running" : record !== null ? "dead" : "stopped",
    ...(record && Number.isInteger(record.pid) ? { pid: record.pid } : {}),
    ...(record && typeof record.startedAt === "string"
      ? { startedAt: record.startedAt }
      : {}),
    ...(instance ? { instance } : {}),
    ...(record &&
    typeof record.terminal === "string" &&
    /^[A-Za-z0-9/_-]{1,64}$/.test(record.terminal)
      ? { terminal: record.terminal }
      : {}),
    ...(saved === null
      ? {}
      : {
          saved:
            triggers &&
            triggers.every(
              ([, trigger]) =>
                Array.isArray(trigger?.here) && Array.isArray(trigger?.gone),
            )
              ? {
                  ...(typeof saved.savedAt === "string"
                    ? { at: saved.savedAt }
                    : {}),
                  keys: Object.fromEntries(
                    triggers.map(([trigger, { here, gone }]) => [
                      trigger,
                      here.length + gone.length,
                    ]),
                  ),
                }
              : { error: true },
        }),
  };
}

function stopRequestFile(root, name, instance, now = false) {
  if (!INSTANCE_PATTERN.test(String(instance))) {
    throw new WatchStateUnusable("that is not a run of a watcher");
  }
  return path.join(
    watchNameDirectory(root, name),
    `${now ? "now" : "stop"}-${instance}`,
  );
}

// Asks one run of a watcher to stop, or with now to stop without waiting
// for a program it runs: a file addressed to it, which it looks for. Made new, and never opened where something else is: a pipe
// in its place would hold whoever opens it. Resolves to whether the
// request is there: not when the run has gone meanwhile, and its
// directory with it.
export async function requestWatchStop({ root, name, instance, now = false }) {
  const file = stopRequestFile(root, name, instance, now);
  try {
    await (await open(file, "wx", 0o600)).close();
    return true;
  } catch (error) {
    if (error.code === "ENOENT") {
      return false;
    }
    if (error.code !== "EEXIST") {
      throw error;
    }
  }
  const info = await lstat(file).catch((error) => {
    if (error.code === "ENOENT") {
      return null;
    }
    throw error;
  });
  if (info && !info.isFile()) {
    throw new WatchStateUnusable(
      "the request to stop in the state directory is not a plain file",
    );
  }
  return info !== null;
}

// Takes a request back: for whoever asked, once the run it asked is gone
// and can no longer remove it itself.
export async function withdrawWatchStop({ root, name, instance }) {
  for (const now of [true, false]) {
    await unlink(stopRequestFile(root, name, instance, now)).catch(() => {});
  }
}

// Removes everything kept for a name, by one removal under the name's
// lock: it is refused while a watcher runs under the name
// (WatchNameTaken), and none can start while it works. A link in place
// of the directory is removed as a link. Resolves to whether there was
// anything.
// forget: removes what else is kept for the name, outside its directory
// (what watch verify found), and resolves to whether there was anything.
// It is asked first, under the same lock: where it fails, nothing of the
// name was removed.
export async function removeWatch({ root, name, forget }) {
  const directory = watchNameDirectory(root, name);
  // Only a folder that is not there is none: one that cannot be looked
  // at is an error, and nothing is forgotten for it.
  const there = await lstat(directory).then(
    () => true,
    (error) => {
      if (error.code === "ENOENT") {
        return false;
      }
      throw error;
    },
  );
  if (!there && !forget) {
    return false;
  }
  const release = await takeLock(watchLockFile(root, name), name);
  try {
    const forgotten = forget ? await forget() : false;
    if (there) {
      try {
        await rm(directory, { recursive: true, force: true, maxRetries: 5 });
      } catch (error) {
        if (forgotten) {
          throw new WatchStateUnusable(
            `what watch verify found for ${name} is forgotten, but what else is kept for it could not be removed (${error.code})`,
            { cause: error },
          );
        }
        throw error;
      }
    }
    return there || forgotten;
  } finally {
    release();
  }
}

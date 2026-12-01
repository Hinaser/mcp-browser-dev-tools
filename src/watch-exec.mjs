import { spawn as nodeSpawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, open, realpath, stat } from "node:fs/promises";
import path from "node:path";

// The programs a watch file names under "on", for the watch command: how
// the field is read, how a program's file is looked at before it may run,
// how one is started and ended, and the lane they wait in. The command
// puts nothing into what it starts: the arguments are the file's, the
// environment is the watcher's own, and what happened arrives on stdin.

export const WATCH_EXEC_KINDS = ["event", "fault", "ended"];
export const WATCH_EXEC_LIMITS = {
  // An entry's exec: how many strings, how long each, and all together.
  strings: 32,
  stringChars: 4096,
  bytes: 32 * 1024,
  // Seconds a program may take: where the entry gives none, and at most.
  timeoutS: 30,
  maxTimeoutS: 300,
  // The largest program file, and the largest that is hashed again
  // before every start; a larger one is hashed again only when its
  // metadata differ.
  fileBytes: 512 * 1024 * 1024,
  hashEveryBytes: 4 * 1024 * 1024,
  // How many lines wait for their program at most.
  waiting: 100,
  // After a program was told to end: how long until it is killed, how
  // long the system's helper for that may take on Windows, and how long
  // after the kill it is given up on.
  killGraceMs: 2000,
  killHelperMs: 5000,
  giveUpMs: 5000,
};

// A path on a drive that names an .exe: no share, no device.
function windowsProgram(file) {
  return /^[a-z]:[\\/]/i.test(file) && /\.exe$/i.test(file);
}

// What "on" asks for, checked: { kind: { exec, timeoutMs } }, or null
// where the file has none. Its errors quote the file, the owner's own.
export function readOn(on, { platform = process.platform } = {}) {
  if (on === undefined) {
    return null;
  }
  const { strings, stringChars, bytes, timeoutS, maxTimeoutS } =
    WATCH_EXEC_LIMITS;
  const plain = (value) =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  if (!plain(on) || Object.keys(on).length === 0) {
    throw new Error(
      `on in the watch file must be an object with one or more of ${WATCH_EXEC_KINDS.join(", ")}`,
    );
  }
  const programs = {};
  for (const [kind, entry] of Object.entries(on)) {
    if (!WATCH_EXEC_KINDS.includes(kind)) {
      throw new Error(
        `on in the watch file takes ${WATCH_EXEC_KINDS.join(", ")}, not ${JSON.stringify(kind)}`,
      );
    }
    const where = `on.${kind}`;
    if (!plain(entry)) {
      throw new Error(
        `${where} must be one object, { "exec": [...] }: one program for each kind`,
      );
    }
    for (const field of Object.keys(entry)) {
      if (field !== "exec" && field !== "timeout") {
        throw new Error(
          `${where} takes exec and timeout, not ${JSON.stringify(field)}`,
        );
      }
    }
    const { exec, timeout = timeoutS } = entry;
    if (
      !Array.isArray(exec) ||
      exec.length < 1 ||
      exec.length > strings ||
      !exec.every(
        (text) =>
          typeof text === "string" &&
          text.length >= 1 &&
          text.length <= stringChars &&
          !text.includes("\0"),
      ) ||
      exec.reduce((sum, text) => sum + Buffer.byteLength(text), 0) > bytes
    ) {
      throw new Error(
        `${where}.exec must be 1 to ${strings} strings: the program's path, then its arguments (each 1 to ${stringChars} characters, ${bytes / 1024} KB together)`,
      );
    }
    const [file] = exec;
    if (platform === "win32" ? !windowsProgram(file) : !file.startsWith("/")) {
      throw new Error(
        platform === "win32"
          ? `${where}.exec must start with the full path of an .exe on a drive, such as C:\\\\tools\\\\on-mail.exe; a script is run by naming its interpreter first`
          : `${where}.exec must start with the program's absolute path`,
      );
    }
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > maxTimeoutS) {
      throw new Error(
        `${where}.timeout is in seconds, 1 to ${maxTimeoutS} (${timeoutS} when left out)`,
      );
    }
    programs[kind] = { exec: [...exec], timeoutMs: timeout * 1000 };
  }
  return programs;
}

// What makes a file the same file, unchanged.
function identity(info) {
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
}

// The first bytes of something this system runs by itself: a script that
// names its interpreter, or a native program of the system's own format.
// A file with neither would be handed to /bin/sh when it is started. (So
// can a native file the system then refuses for another reason: the
// system's own way of starting a program does that, and it is not looked
// for here.)
const ELF = ["7f454c46"];
const MACH_O = [
  "feedface",
  "feedfacf",
  "cefaedfe",
  "cffaedfe",
  "cafebabe",
  "cafebabf",
  "bebafeca",
  "bfbafeca",
];
function startsAsProgram(head, platform) {
  return (
    head.subarray(0, 2).toString("latin1") === "#!" ||
    (platform === "darwin" ? MACH_O : ELF).includes(
      head.subarray(0, 4).toString("hex"),
    )
  );
}

function refused(reason) {
  return Object.assign(new Error(reason), { refused: true });
}

// Looks at a program's file: resolved through links, read once, and
// hashed. Everything it says comes from the one open file, and the path
// must still name that file afterwards. Throws with the reason, in words
// that name nothing but what is wrong.
export async function inspectProgram(
  file,
  {
    platform = process.platform,
    uid = process.getuid?.(),
    limits = WATCH_EXEC_LIMITS,
  } = {},
) {
  let resolved;
  try {
    resolved = await realpath(file);
  } catch (error) {
    throw refused(`it cannot be found (${error.code})`);
  }
  if (platform === "win32" && !windowsProgram(resolved)) {
    throw refused("what it leads to is not an .exe on a drive");
  }
  let handle;
  try {
    // Not waited on where a pipe was put in its place.
    handle = await open(
      resolved,
      constants.O_RDONLY | (constants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    throw refused(`it cannot be read (${error.code})`);
  }
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile()) {
      throw refused("it is not a file");
    }
    if (before.size > BigInt(limits.fileBytes)) {
      throw refused("it is too large to be checked");
    }
    if (platform !== "win32") {
      if (before.mode & 0o022n) {
        throw refused("others can write it (chmod go-w)");
      }
      if (
        uid !== undefined &&
        before.uid !== BigInt(uid) &&
        before.uid !== 0n
      ) {
        throw refused("it belongs to another user");
      }
      try {
        await access(resolved, constants.X_OK);
      } catch {
        throw refused("it is not executable (chmod u+x)");
      }
    }
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let head = Buffer.alloc(0);
    let position = 0;
    for (;;) {
      const { bytesRead } = await handle.read(
        buffer,
        0,
        buffer.length,
        position,
      );
      if (bytesRead === 0) {
        break;
      }
      const chunk = buffer.subarray(0, bytesRead);
      if (head.length < 4) {
        head = Buffer.concat([head, chunk]).subarray(0, 4);
      }
      hash.update(chunk);
      position += bytesRead;
      if (position > limits.fileBytes) {
        throw refused("it is too large to be checked");
      }
    }
    if (platform !== "win32" && !startsAsProgram(head, platform)) {
      throw refused(
        "it is neither a native program nor a script that starts with #!",
      );
    }
    const after = await handle.stat({ bigint: true });
    const named = await stat(resolved, { bigint: true }).catch(() => null);
    if (
      identity(after) !== identity(before) ||
      named?.dev !== before.dev ||
      named?.ino !== before.ino
    ) {
      throw refused("it changed while it was read");
    }
    return {
      path: resolved,
      sha256: hash.digest("hex"),
      size: Number(before.size),
      id: identity(before),
    };
  } finally {
    await handle.close().catch(() => {});
  }
}

// Whether a program is still what it was when it was looked at. A small
// file is hashed again every time; a large one only when its metadata
// differ. A diagnostic: the file can still change before it is started.
export async function programUnchanged(program, options = {}) {
  const limits = options.limits ?? WATCH_EXEC_LIMITS;
  try {
    if (program.size > limits.hashEveryBytes) {
      const now = await stat(program.path, { bigint: true });
      if (identity(now) === program.id) {
        return true;
      }
    }
    const again = await inspectProgram(program.path, options);
    return again.path === program.path && again.sha256 === program.sha256;
  } catch {
    return false;
  }
}

// Starts a program, directly and never through a shell, with input on
// its stdin and its output discarded. done resolves once the process that
// was started has exited, to { ok: true } or { ok: false, reason, code };
// what that process started is not waited for. end() ends it as its time
// running out does; endNow() kills it without waiting, for a process
// that is about to exit itself.
export function startProgram({
  file,
  args = [],
  input = "",
  timeoutMs,
  cwd,
  env = process.env,
  platform = process.platform,
  spawn = nodeSpawn,
  limits = WATCH_EXEC_LIMITS,
}) {
  let settled = false;
  // Why it was ended, when it was: "timeout" or "stopped".
  let cause = null;
  let settle;
  const timers = new Set();
  const done = new Promise((resolve) => {
    settle = (result) => {
      if (!settled) {
        settled = true;
        for (const timer of timers) {
          clearTimeout(timer);
        }
        resolve(result);
      }
    };
  });
  const later = (ms, work) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      work();
    }, ms);
    timers.add(timer);
  };
  let child;
  try {
    child = spawn(file, args, {
      cwd,
      env,
      stdio: ["pipe", "ignore", "ignore"],
      shell: false,
      windowsHide: true,
      // A process group of its own, so that what it starts can be ended
      // with it.
      detached: platform !== "win32",
    });
  } catch {
    settle({ ok: false, reason: "spawn" });
    return { done, end() {}, endNow() {} };
  }
  child.once("error", () => settle({ ok: false, reason: cause ?? "spawn" }));
  child.once("exit", (code, signal) =>
    settle(
      cause
        ? { ok: false, reason: cause }
        : code === 0
          ? { ok: true }
          : signal
            ? { ok: false, reason: "signal" }
            : { ok: false, reason: "exit", code },
    ),
  );
  // A program that does not read its input is not a failure.
  child.stdin?.on("error", () => {});
  child.stdin?.end(input);

  const signalGroup = (signal) => {
    // Only the group of a process that was started: a negative number
    // made of anything else would name other processes.
    if (!Number.isInteger(child.pid) || child.pid <= 1) {
      return;
    }
    try {
      process.kill(-child.pid, signal);
    } catch {
      // Gone already.
    }
  };
  const killItself = () => {
    try {
      child.kill("SIGKILL");
    } catch {
      // Gone already.
    }
  };
  const end = (why) => {
    if (settled || cause) {
      return;
    }
    cause = why;
    let helperMs = 0;
    let graceMs = 0;
    if (platform === "win32") {
      // The system's own helper ends the tree; named by its path, so
      // that nothing of the same name elsewhere is run in its place.
      helperMs = limits.killHelperMs;
      let helped = false;
      const afterHelper = () => {
        if (!helped) {
          helped = true;
          killItself();
        }
      };
      try {
        const helper = spawn(
          path.win32.join(
            env.SystemRoot ?? env.SYSTEMROOT ?? "C:\\Windows",
            "System32",
            "taskkill.exe",
          ),
          ["/PID", String(child.pid), "/T", "/F"],
          { stdio: "ignore", shell: false, windowsHide: true },
        );
        // The helper has a time of its own, which the program's exit
        // does not take away: a helper that hangs is ended all the same.
        const helperTimer = setTimeout(() => {
          try {
            helper.kill();
          } catch {
            // Gone already.
          }
          afterHelper();
        }, helperMs);
        const helperDone = () => {
          clearTimeout(helperTimer);
          afterHelper();
        };
        helper.once("error", helperDone);
        helper.once("exit", helperDone);
      } catch {
        afterHelper();
      }
    } else {
      signalGroup("SIGTERM");
      // Only while the program itself is still there: once it has
      // exited, its group's number may be another's.
      graceMs = limits.killGraceMs;
      later(graceMs, () => signalGroup("SIGKILL"));
    }
    // A process that cannot be ended is not waited for for ever.
    later(helperMs + graceMs + limits.giveUpMs, () => {
      child.unref?.();
      settle({ ok: false, reason: cause });
    });
  };
  later(timeoutMs, () => end("timeout"));
  return {
    done,
    end: () => end("stopped"),
    endNow() {
      if (settled) {
        // Gone, and its number may be another's by now.
        return;
      }
      cause ??= "stopped";
      if (platform === "win32") {
        killItself();
      } else {
        signalGroup("SIGKILL");
      }
    },
  };
}

// The lane the lines wait in for their programs: one runs at a time, in
// the order they came. run(item) starts and awaits one. offer answers
// "queued", "overflow" for the first line that found the lane full,
// "refused" for those after it until the lane has been empty, and
// "closed" once the lane takes no more.
export function createLane({ waiting = WATCH_EXEC_LIMITS.waiting, run }) {
  const queue = [];
  let running = null;
  let closed = false;
  let overflowing = false;
  const pump = () => {
    if (running || closed || queue.length === 0) {
      return;
    }
    const item = queue.shift();
    running = Promise.resolve()
      .then(() => run(item))
      .catch(() => {})
      .finally(() => {
        running = null;
        if (queue.length === 0) {
          overflowing = false;
        }
        pump();
      });
  };
  return {
    offer(item) {
      if (closed) {
        return "closed";
      }
      if (queue.length >= waiting) {
        const first = !overflowing;
        overflowing = true;
        return first ? "overflow" : "refused";
      }
      queue.push(item);
      pump();
      return "queued";
    },
    // Takes no more and starts no more. Resolves to the items that were
    // waiting; running is the one under way, if any.
    close() {
      closed = true;
      return queue.splice(0);
    },
    get running() {
      return running;
    },
  };
}

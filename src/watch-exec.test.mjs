import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  createLane,
  inspectProgram,
  programUnchanged,
  readOn,
  startProgram,
} from "./watch-exec.mjs";

const windows = process.platform === "win32";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function folder(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "watch-exec-"));
  t.after(() =>
    rm(directory, { recursive: true, force: true, maxRetries: 10 }),
  );
  return directory;
}

// A script of the test's own, run by this Node: works the same on every
// system.
async function script(t, source) {
  const file = path.join(await folder(t), "program.mjs");
  await writeFile(file, source);
  return file;
}
const QUICK = { killGraceMs: 100, giveUpMs: 2000 };
const run = (file, args = [], options = {}) =>
  startProgram({
    file: process.execPath,
    args: [file, ...args],
    timeoutMs: 10_000,
    limits: { ...QUICK },
    ...options,
  });
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("on names one program for each kind, with its arguments and its time", () => {
  assert.equal(readOn(undefined), null);
  assert.deepEqual(
    readOn(
      {
        event: { exec: ["/bin/on-mail", "--inbox", "a b"] },
        ended: { exec: ["/bin/tell"], timeout: 5 },
      },
      { platform: "linux" },
    ),
    {
      event: { exec: ["/bin/on-mail", "--inbox", "a b"], timeoutMs: 30_000 },
      ended: { exec: ["/bin/tell"], timeoutMs: 5000 },
    },
  );
  const refused = (on, pattern, platform = "linux") =>
    assert.throws(() => readOn(on, { platform }), pattern);
  refused([], /must be an object with one or more of event, fault, ended/);
  refused({}, /must be an object with one or more of/);
  refused(
    { timeout: { exec: ["/bin/x"] } },
    /takes event, fault, ended, not "timeout"/,
  );
  // The outline's lists: one program for each kind.
  refused({ event: [{ exec: ["/bin/x"] }] }, /on\.event must be one object/);
  refused(
    { event: { exec: ["/bin/x"], env: {} } },
    /takes exec and timeout, not "env"/,
  );
  refused({ event: {} }, /on\.event\.exec must be 1 to 32 strings/);
  refused({ event: { exec: [] } }, /must be 1 to 32 strings/);
  refused({ event: { exec: ["/bin/x", 1] } }, /must be 1 to 32 strings/);
  refused({ event: { exec: ["/bin/x", ""] } }, /must be 1 to 32 strings/);
  refused({ event: { exec: ["/bin/x", "a\0b"] } }, /must be 1 to 32 strings/);
  refused(
    { event: { exec: ["/bin/x", ...Array(32).fill("a")] } },
    /must be 1 to 32 strings/,
  );
  refused({ event: { exec: ["/bin/x", "a".repeat(4097)] } }, /must be 1 to 32/);
  refused(
    { event: { exec: ["/bin/x", ...Array(9).fill("é".repeat(4096))] } },
    /32 KB together/,
  );
  refused({ event: { exec: ["on-mail"] } }, /the program's absolute path/);
  refused({ event: { exec: ["./on-mail"] } }, /the program's absolute path/);
  for (const timeout of [0, 301, 1.5, "30", null]) {
    refused(
      { event: { exec: ["/bin/x"], timeout } },
      /timeout is in seconds, 1 to 300/,
    );
  }
});

test("on Windows a program is an .exe on a drive", () => {
  const on = (file) =>
    readOn({ event: { exec: [file] } }, { platform: "win32" });
  assert.deepEqual(on("C:\\tools\\On-Mail.EXE").event.exec, [
    "C:\\tools\\On-Mail.EXE",
  ]);
  assert.deepEqual(on("d:/tools/x.exe").event.exec, ["d:/tools/x.exe"]);
  for (const file of [
    "\\\\server\\share\\x.exe",
    "\\\\.\\C:\\x.exe",
    "\\\\?\\C:\\x.exe",
    "C:x.exe",
    "x.exe",
    "/bin/x",
    "C:\\tools\\x.cmd",
    "C:\\tools\\x.bat",
    "C:\\tools\\x",
  ]) {
    assert.throws(() => on(file), /the full path of an \.exe on a drive/, file);
  }
});

test(
  "a program's file is resolved, checked and hashed",
  { skip: windows },
  async (t) => {
    const directory = await folder(t);
    const file = path.join(directory, "on-mail");
    await writeFile(file, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const link = path.join(directory, "link");
    await symlink(file, link);
    const found = await inspectProgram(link);
    assert.equal(found.path, await realpath(file));
    assert.equal(
      found.sha256,
      createHash("sha256")
        .update(await readFile(file))
        .digest("hex"),
    );
    assert.equal(found.size, 17);

    const refused = async (make, pattern) => {
      const other = path.join(
        directory,
        `p-${Math.random().toString(36).slice(2)}`,
      );
      await make(other);
      await assert.rejects(inspectProgram(other), (error) => {
        assert.equal(error.refused, true);
        assert.match(error.message, pattern);
        // Nothing of the file's content, and no path.
        assert.doesNotMatch(error.message, /watch-exec-|exit 0/);
        return true;
      });
    };
    await refused(async () => {}, /it cannot be found \(ENOENT\)/);
    await refused((other) => mkdir(other), /it is not a file/);
    await refused(
      (other) =>
        writeFile(other, "#!/bin/sh\n", { mode: 0o775 }).then(() =>
          chmod(other, 0o775),
        ),
      /others can write it/,
    );
    await refused(
      (other) =>
        writeFile(other, "#!/bin/sh\n", { mode: 0o757 }).then(() =>
          chmod(other, 0o757),
        ),
      /others can write it/,
    );
    await refused(
      (other) => writeFile(other, "#!/bin/sh\n", { mode: 0o644 }),
      /it is not executable/,
    );
    // A text file with no #! would be run by /bin/sh.
    await refused(
      (other) => writeFile(other, "echo hello\n", { mode: 0o755 }),
      /neither a native program nor a script that starts with #!/,
    );
    await refused(
      (other) => writeFile(other, "", { mode: 0o755 }),
      /neither a native program nor a script/,
    );
    // A pipe in its place is not waited on.
    await refused(async (other) => {
      execFileSync("mkfifo", [other]);
      await chmod(other, 0o755);
    }, /it is not a file/);
    await assert.rejects(
      inspectProgram(file, { limits: { fileBytes: 10 } }),
      /too large to be checked/,
    );
    await assert.rejects(
      inspectProgram(file, { uid: process.getuid() + 1 }),
      /belongs to another user/,
    );
    // A native program passes as it is.
    assert.equal(
      (await inspectProgram(process.execPath)).path.length > 0,
      true,
    );
  },
);

test(
  "a program that changed is noticed before it is started",
  { skip: windows },
  async (t) => {
    const directory = await folder(t);
    const file = path.join(directory, "on-mail");
    await writeFile(file, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const program = await inspectProgram(file);
    assert.equal(await programUnchanged(program), true);

    // The same content in another file under the same name is the same
    // program.
    const copy = path.join(directory, "copy");
    await writeFile(copy, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await rename(copy, file);
    assert.equal(await programUnchanged(program), true);

    // Other content of the same size, with the times put back.
    const { atime, mtime } = await stat(file);
    await writeFile(file, "#!/bin/sh\nexit 1\n");
    await utimes(file, atime, mtime);
    assert.equal(await programUnchanged(program), false);

    await writeFile(file, "#!/bin/sh\nexit 0\n");
    assert.equal(await programUnchanged(program), true);
    await chmod(file, 0o775);
    assert.equal(await programUnchanged(program), false);
    await chmod(file, 0o755);
    await rm(file);
    assert.equal(await programUnchanged(program), false);
    // A link where the file was is another path.
    await writeFile(copy, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await symlink(copy, file);
    assert.equal(await programUnchanged(program), false);
  },
);

test(
  "a large program is hashed again only when its metadata differ",
  { skip: windows },
  async (t) => {
    const directory = await folder(t);
    const file = path.join(directory, "on-mail");
    await writeFile(file, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const limits = { fileBytes: 1024, hashEveryBytes: 4 };
    const program = await inspectProgram(file, { limits });
    assert.equal(await programUnchanged(program, { limits }), true);
    // Not hashed while its metadata are the same: a hash that could not
    // be the file's goes unnoticed. A small file is hashed every time.
    const other = { ...program, sha256: "0".repeat(64) };
    assert.equal(await programUnchanged(other, { limits }), true);
    assert.equal(await programUnchanged(other), false);
    await sleep(20);
    await writeFile(file, "#!/bin/sh\nexit 1\n");
    assert.equal(await programUnchanged(program, { limits }), false);
    await writeFile(file, "#!/bin/sh\nexit 0\n");
    // Other metadata, the same content: hashed, and the same.
    assert.equal(await programUnchanged(program, { limits }), true);
    assert.equal(await programUnchanged(other, { limits }), false);
  },
);

test("a program gets the line on its stdin, the arguments as they are, and the environment it is given", async (t) => {
  const directory = await folder(t);
  const out = path.join(directory, "out.json");
  const file = await script(
    t,
    `import { writeFileSync } from "node:fs";
let input = "";
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  writeFileSync(process.argv[2], JSON.stringify({
    input,
    args: process.argv.slice(3),
    cwd: process.cwd(),
    env: process.env,
  }));
});
`,
  );
  const line = `${JSON.stringify({
    type: "event",
    fields: { text: 'it\'s "$(x)" ; rm' },
  })}\n`;
  // What the system needs to start a program at all, and one variable
  // of the test's own; the test's own environment has another.
  const given = Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      /^(PATH|SystemRoot|windir|TEMP|TMP)$/i.test(name),
    ),
  );
  given.WATCH_EXEC_GIVEN = "as given";
  process.env.WATCH_EXEC_NOT_GIVEN = "the test's own";
  t.after(() => {
    delete process.env.WATCH_EXEC_NOT_GIVEN;
  });
  const program = run(file, [out, "--inbox", "a b", "$HOME", ";", "%PATH%"], {
    input: line,
    cwd: directory,
    env: given,
  });
  assert.deepEqual(await program.done, { ok: true });
  const got = JSON.parse(await readFile(out, "utf8"));
  assert.equal(got.input, line);
  assert.deepEqual(got.args, ["--inbox", "a b", "$HOME", ";", "%PATH%"]);
  assert.equal(await realpath(got.cwd), await realpath(directory));
  // The environment it was given, as it was, and nothing of the
  // watcher's beside it. The system adds variables of its own: one on
  // macOS, on Windows the few a program cannot do without, and none on
  // Linux.
  const added =
    {
      darwin: /^__CF/,
      win32:
        /^(HOMEDRIVE|HOMEPATH|LOGONSERVER|PATH|SYSTEMDRIVE|SYSTEMROOT|TEMP|USERDOMAIN|USERNAME|USERPROFILE|WINDIR)$/i,
    }[process.platform] ?? /^$/;
  for (const [name, value] of Object.entries(given)) {
    assert.equal(got.env[name], value, name);
  }
  assert.equal(got.env.WATCH_EXEC_NOT_GIVEN, undefined);
  assert.deepEqual(
    Object.keys(got.env).filter(
      (name) => !(name in given) && !added.test(name),
    ),
    [],
  );
});

test("a program's result is its exit code, and one that does not read its input is no failure", async (t) => {
  const quiet = await script(t, "setTimeout(() => {}, 50);\n");
  assert.deepEqual(await run(quiet, [], { input: "x".repeat(200_000) }).done, {
    ok: true,
  });
  const failing = await script(t, "process.exit(3);\n");
  assert.deepEqual(await run(failing).done, {
    ok: false,
    reason: "exit",
    code: 3,
  });
  assert.deepEqual(
    await startProgram({
      file: path.join(await folder(t), "not-there"),
      timeoutMs: 1000,
      limits: QUICK,
    }).done,
    { ok: false, reason: "spawn" },
  );
});

test(
  "a program killed by a signal of its own failed with a signal",
  { skip: windows },
  async (t) => {
    const file = await script(t, 'process.kill(process.pid, "SIGKILL");\n');
    assert.deepEqual(await run(file).done, { ok: false, reason: "signal" });
  },
);

test("a program that takes too long is ended, and on macOS and Linux so is what it started", async (t) => {
  const directory = await folder(t);
  const pids = path.join(directory, "pids");
  // It ignores the polite signal, and starts a child that does too.
  const file = await script(
    t,
    `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => {});
if (process.argv[3] !== "child") {
  // Where what a program started is ended with it: not on Windows.
  const child = process.platform === "win32" ? null : spawn(process.execPath, [process.argv[1], process.argv[2], "child"], { stdio: "ignore" });
  writeFileSync(process.argv[2], JSON.stringify([process.pid, child?.pid ?? null]));
}
// Longer than the test looks, and not for ever: nothing is left behind
// where the test fails, or where a system does not end the child.
setTimeout(() => {}, 20_000);
`,
  );
  const started = Date.now();
  const program = run(file, [pids], { timeoutMs: 600 });
  assert.deepEqual(await program.done, { ok: false, reason: "timeout" });
  assert.equal(Date.now() - started < 5000, true);
  const [parent, child] = JSON.parse(await readFile(pids, "utf8"));
  for (
    let waited = 0;
    waited < 3000 && (alive(parent) || (!windows && alive(child)));
    waited += 20
  ) {
    await sleep(20);
  }
  assert.equal(alive(parent), false);
  // On Windows only the program itself is ended, so the program starts
  // no child there.
  if (!windows) {
    assert.equal(alive(child), false);
  }
});

test("a program that exits 0 after its time was up still timed out, and end() says stopped", async (t) => {
  const polite = await script(
    t,
    'process.on("SIGTERM", () => process.exit(0));\nsetInterval(() => {}, 1000);\n',
  );
  assert.deepEqual(await run(polite, [], { timeoutMs: 300 }).done, {
    ok: false,
    reason: "timeout",
  });
  const program = run(polite);
  await sleep(300);
  program.end();
  program.end();
  assert.deepEqual(await program.done, { ok: false, reason: "stopped" });
});

test("endNow kills the program without waiting", async (t) => {
  const directory = await folder(t);
  const pid = path.join(directory, "pid");
  const stubborn = await script(
    t,
    `import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => {});
writeFileSync(process.argv[2], String(process.pid));
setInterval(() => {}, 1000);
`,
  );
  const program = run(stubborn, [pid]);
  for (let waited = 0; waited < 5000; waited += 20) {
    if (await readFile(pid, "utf8").catch(() => "")) {
      break;
    }
    await sleep(20);
  }
  program.endNow();
  assert.deepEqual(await program.done, { ok: false, reason: "stopped" });
  assert.equal(alive(Number(await readFile(pid, "utf8"))), false);
});

test("a process that cannot be ended is given up on", async () => {
  // A child that never exits, whatever it is sent.
  const listeners = {};
  const child = {
    pid: undefined,
    stdin: { on() {}, end() {} },
    once: (name, listener) => {
      listeners[name] = listener;
    },
    kill() {},
    unref() {
      child.unrefed = true;
    },
  };
  const program = startProgram({
    file: "/bin/never",
    timeoutMs: 30,
    spawn: () => child,
    limits: { killGraceMs: 20, giveUpMs: 30 },
  });
  assert.deepEqual(await program.done, { ok: false, reason: "timeout" });
  assert.equal(child.unrefed, true);
});

test("the lane runs one item at a time, in order, and refuses what does not fit", async () => {
  const order = [];
  const gates = [];
  const lane = createLane({
    waiting: 2,
    run: (item) =>
      new Promise((resolve) => {
        order.push(`start ${item}`);
        gates.push(() => {
          order.push(`end ${item}`);
          resolve();
        });
      }),
  });
  assert.equal(lane.running, null);
  assert.equal(lane.offer("a"), "queued");
  await sleep(0);
  assert.equal(lane.offer("b"), "queued");
  assert.equal(lane.offer("c"), "queued");
  // Two wait behind the one that runs: the next finds the lane full.
  assert.equal(lane.offer("d"), "overflow");
  assert.equal(lane.offer("e"), "refused");
  gates.shift()();
  await sleep(0);
  // Room again, and still no second word of the overflow until the lane
  // has been empty.
  assert.equal(lane.offer("f"), "queued");
  assert.equal(lane.offer("g"), "refused");
  gates.shift()();
  await sleep(0);
  gates.shift()();
  await sleep(0);
  gates.shift()();
  await sleep(0);
  assert.deepEqual(order, [
    "start a",
    "end a",
    "start b",
    "end b",
    "start c",
    "end c",
    "start f",
    "end f",
  ]);
  assert.equal(lane.offer("h"), "queued");
  await sleep(0);
  assert.equal(lane.offer("i"), "queued");
  assert.equal(lane.offer("j"), "queued");
  assert.equal(lane.offer("k"), "overflow");
  // Closed: what waited is handed back, the one under way goes on.
  assert.deepEqual(lane.close(), ["i", "j"]);
  assert.equal(lane.offer("l"), "closed");
  const running = lane.running;
  assert.notEqual(running, null);
  gates.shift()();
  await running;
  assert.equal(lane.running, null);
  assert.equal(order.at(-1), "end h");
});

test("a failing item does not stop the lane", async () => {
  const ran = [];
  const lane = createLane({
    run: async (item) => {
      ran.push(item);
      throw new Error("no");
    },
  });
  lane.offer(1);
  lane.offer(2);
  await sleep(10);
  assert.deepEqual(ran, [1, 2]);
});

test(
  "a native program is one of this system's own format",
  { skip: windows },
  async (t) => {
    const directory = await folder(t);
    const elf = path.join(directory, "elf");
    await writeFile(elf, Buffer.from("7f454c460201", "hex"), { mode: 0o755 });
    const machO = path.join(directory, "mach-o");
    await writeFile(machO, Buffer.from("cffaedfe0c00", "hex"), {
      mode: 0o755,
    });
    assert.equal((await inspectProgram(elf, { platform: "linux" })).size, 6);
    assert.equal((await inspectProgram(machO, { platform: "darwin" })).size, 6);
    // The other system's program would be handed to /bin/sh here.
    await assert.rejects(
      inspectProgram(machO, { platform: "linux" }),
      /neither a native program nor a script/,
    );
    await assert.rejects(
      inspectProgram(elf, { platform: "darwin" }),
      /neither a native program nor a script/,
    );
  },
);

// A child the test ends itself, and what was asked of it.
function fakeChild() {
  const listeners = {};
  const child = {
    pid: undefined,
    kills: 0,
    stdin: { on() {}, end() {} },
    once: (name, listener) => {
      listeners[name] = listener;
    },
    kill() {
      child.kills += 1;
    },
    unref() {},
    exit: (code = 0, signal = null) => listeners.exit?.(code, signal),
  };
  return child;
}

test("nothing is sent to a program that has exited", async () => {
  const child = fakeChild();
  const program = startProgram({
    file: "C:\\tools\\x.exe",
    timeoutMs: 10_000,
    platform: "win32",
    spawn: () => child,
    limits: QUICK,
  });
  child.exit(0);
  assert.deepEqual(await program.done, { ok: true });
  // Its number may be another's by now.
  program.endNow();
  program.end();
  await sleep(20);
  assert.equal(child.kills, 0);
});

test("on Windows the program itself is ended, through the handle it was started with, and nothing else is started for that", async () => {
  const child = fakeChild();
  let starts = 0;
  const program = startProgram({
    file: "C:\\tools\\x.exe",
    timeoutMs: 20,
    platform: "win32",
    spawn: () => {
      starts += 1;
      return child;
    },
    limits: { killGraceMs: 500, giveUpMs: 10_000 },
  });
  for (let waited = 0; waited < 2000 && child.kills === 0; waited += 5) {
    await sleep(5);
  }
  assert.equal(child.kills, 1);
  child.exit(1);
  assert.deepEqual(await program.done, { ok: false, reason: "timeout" });
  // No helper that is given a process number: the number could be
  // another's by the time a helper looks it up.
  assert.equal(starts, 1);
});

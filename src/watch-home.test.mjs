import assert from "node:assert/strict";
import {
  chmod,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  HOME_WATCHES,
  WatchHomeUnusable,
  homeWatchFile,
  isHomeWatchName,
  listHomeWatches,
  watchHomeRoot,
} from "./watch-home.mjs";

test("the home folder is .mcp-browser-dev-tools in the home directory, or what MCP_BROWSER_HOME names", () => {
  const home = path.resolve("/home/me");
  assert.equal(
    watchHomeRoot({ env: {}, home }),
    path.join(home, ".mcp-browser-dev-tools"),
  );
  assert.equal(
    watchHomeRoot({ env: { MCP_BROWSER_HOME: "  " }, home }),
    path.join(home, ".mcp-browser-dev-tools"),
  );
  assert.equal(
    watchHomeRoot({ env: { MCP_BROWSER_HOME: " ~/watching " }, home }),
    path.join(home, "watching"),
  );
  const elsewhere = path.resolve("/srv/watching");
  assert.equal(
    watchHomeRoot({ env: { MCP_BROWSER_HOME: elsewhere }, home }),
    elsewhere,
  );
  // On Windows a path names its drive or its share: one that begins with
  // a single separator is on the drive the command was started from.
  for (const [given, fixed] of [
    ["C:\\Users\\me\\watching", true],
    ["c:/watching", true],
    ["\\\\server\\share\\watching", true],
    ["\\watching", false],
    ["/watching", false],
    ["//server", false],
    ["\\\\server", false],
    ["C:watching", false],
    ["watching", false],
  ]) {
    const root = () =>
      watchHomeRoot({
        env: { MCP_BROWSER_HOME: given },
        home: "C:\\Users\\me",
        platform: "win32",
      });
    if (fixed) {
      assert.doesNotThrow(root, given);
    } else {
      assert.throws(root, /must be a full path with its drive/, given);
    }
  }
  // A relative path would be another folder in every working directory.
  for (const relative of ["watching", "./watching", "../watching", "~me"]) {
    assert.throws(
      () =>
        watchHomeRoot({
          env: { MCP_BROWSER_HOME: relative },
          home: "/home/me",
          platform: "linux",
        }),
      (error) =>
        error instanceof WatchHomeUnusable &&
        /must be an absolute path, or begin with ~\//.test(error.message),
      relative,
    );
  }
  // And so would a home directory that is one, for what comes from it.
  for (const env of [{}, { MCP_BROWSER_HOME: "~/watching" }]) {
    assert.throws(
      () => watchHomeRoot({ env, home: "home/me", platform: "linux" }),
      /the home directory is not given by a full path/,
    );
  }
  assert.equal(
    watchHomeRoot({
      env: { MCP_BROWSER_HOME: "/srv/watching" },
      home: "home/me",
      platform: "linux",
    }),
    path.normalize("/srv/watching"),
  );
});

test("a watch name of the home folder does not begin like an option and is no device", () => {
  for (const name of [
    "mail",
    "pr-812",
    "a",
    "x_1",
    "console",
    "a".repeat(40),
  ]) {
    assert.equal(isHomeWatchName(name), true, name);
  }
  for (const name of [
    "",
    "-x",
    "Mail",
    "mail.json",
    "a/b",
    "..",
    "con",
    "nul",
    "aux",
    "prn",
    "com1",
    "lpt9",
    "a".repeat(41),
    7,
    null,
  ]) {
    assert.equal(isHomeWatchName(name), false, String(name));
  }
});

test("the home folder's watch files are found by name, and only in a folder that is the user's alone", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "watch-home-unit-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  // Nothing is there yet, and nothing is made by looking.
  assert.equal(await homeWatchFile({ root, name: "mail" }), null);
  const listed = async (folder = root) => {
    const { names, fileOf, more } = await listHomeWatches({ root: folder });
    // Each name with its file, and none for a name that has no file.
    for (const name of names) {
      assert.equal(
        await fileOf(name),
        path.join(folder, "watches", `${name}.json`),
      );
    }
    assert.equal(await fileOf("no-such-watch"), undefined);
    return { names, more };
  };
  assert.deepEqual(await listed(), { names: [], more: false });
  const missing = path.join(root, "missing");
  assert.equal(await homeWatchFile({ root: missing, name: "mail" }), null);
  assert.deepEqual(await listed(missing), { names: [], more: false });

  const watches = path.join(root, "watches");
  await mkdir(watches, { mode: 0o700 });
  await writeFile(path.join(watches, "mail.json"), "{}");
  await writeFile(path.join(watches, "board.json"), "{}");
  await writeFile(path.join(watches, "notes.txt"), "");
  await writeFile(path.join(watches, "Not A Name.json"), "{}");
  await writeFile(path.join(watches, "nul.json"), "{}");
  await mkdir(path.join(watches, "folder.json"));

  assert.equal(
    await homeWatchFile({ root, name: "mail" }),
    path.join(watches, "mail.json"),
  );
  assert.equal(await homeWatchFile({ root, name: "absent" }), null);
  // Not a file, and not a name.
  assert.equal(await homeWatchFile({ root, name: "folder" }), null);
  assert.equal(await homeWatchFile({ root, name: "nul" }), null);
  assert.equal(await homeWatchFile({ root, name: "../watches/mail" }), null);
  assert.deepEqual(await listed(), { names: ["board", "mail"], more: false });
  if (process.platform !== "win32") {
    // What is listed is what would run: a link to a file is one, a link
    // that leads nowhere is not.
    await symlink(
      path.join(watches, "mail.json"),
      path.join(watches, "linked.json"),
    );
    await symlink(path.join(watches, "gone"), path.join(watches, "lost.json"));
    assert.equal(
      await homeWatchFile({ root, name: "linked" }),
      path.join(watches, "linked.json"),
    );
    assert.equal(await homeWatchFile({ root, name: "lost" }), null);
    assert.deepEqual((await listed()).names, ["board", "linked", "mail"]);
    // A file that cannot be looked at is not taken for one that is not
    // there: the name was asked for, and nothing else is run in its place.
    const closed = path.join(root, "closed");
    await mkdir(closed);
    await writeFile(path.join(closed, "mail.json"), "{}");
    await symlink(
      path.join(closed, "mail.json"),
      path.join(watches, "shut.json"),
    );
    await chmod(closed, 0o000);
    if (process.getuid() !== 0) {
      await assert.rejects(
        homeWatchFile({ root, name: "shut" }),
        (error) =>
          error instanceof WatchHomeUnusable &&
          /shut\.json cannot be looked at \(EACCES\)/.test(error.message),
      );
      // Listed, it is left out, and the others are still there.
      assert.deepEqual((await listed()).names, ["board", "linked", "mail"]);
    }
    await chmod(closed, 0o700);
    await rm(path.join(watches, "shut.json"));
  }
  // The name is the file's, letter for letter, also where the file
  // system would take one spelling for another.
  await writeFile(path.join(watches, "Upper.json"), "{}");
  assert.equal(await homeWatchFile({ root, name: "upper" }), null);
  assert.equal((await listed()).names.includes("upper"), false);

  if (process.platform === "win32") {
    return;
  }
  // Whoever can write a folder chooses what a name runs.
  for (const [folder, mode] of [
    [watches, 0o770],
    [watches, 0o707],
    [root, 0o770],
  ]) {
    const before = folder === root ? 0o700 : 0o700;
    await chmod(folder, mode);
    await assert.rejects(
      homeWatchFile({ root, name: "mail" }),
      (error) =>
        error instanceof WatchHomeUnusable &&
        /can be written by its group or by others/.test(error.message),
    );
    await assert.rejects(listHomeWatches({ root }), WatchHomeUnusable);
    await chmod(folder, before);
  }
  // Something else of that name is not a folder to look into.
  await rm(watches, { recursive: true });
  await writeFile(watches, "");
  await assert.rejects(
    homeWatchFile({ root, name: "mail" }),
    /watches is not a folder/,
  );
});

test("so many watch files are listed, counted by the files there are, and a name beyond them still has its file", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "watch-home-many-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const watches = path.join(root, "watches");
  await mkdir(watches, { mode: 0o700 });
  // What is no file does not use up the number.
  for (let index = 0; index < HOME_WATCHES; index += 1) {
    await mkdir(path.join(watches, `a${index}.json`));
  }
  await writeFile(path.join(watches, "mail.json"), "{}");
  assert.deepEqual((await listHomeWatches({ root })).names, ["mail"]);
  assert.equal((await listHomeWatches({ root })).more, false);

  for (let index = 0; index < HOME_WATCHES; index += 1) {
    await writeFile(path.join(watches, `b${index}.json`), "{}");
  }
  const { names, more, fileOf } = await listHomeWatches({ root });
  assert.equal(names.length, HOME_WATCHES);
  assert.equal(more, true);
  // "mail" sorts after every b: it is not among the names, and is told
  // its file all the same, as for a name that is listed for its state.
  assert.equal(names.includes("mail"), false);
  assert.equal(await fileOf("mail"), path.join(watches, "mail.json"));
  assert.equal(await fileOf("a0"), undefined);
});

import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { loadConfig } from "./config.mjs";
import { allowedOutputDirs, assertOutputPath } from "./output-files.mjs";

// A working directory, a temp directory, one more that is listed, and
// one that is none of them: all inside a folder of the test's own, with
// the real directories of the process left out.
async function folders(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "output-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const names = ["work", "temp", "listed", "outside"];
  await Promise.all(names.map((name) => mkdir(path.join(root, name))));
  const [work, temp, listed, outside] = names.map((name) =>
    path.join(root, name),
  );
  const where = { cwd: work, tempDirs: [temp] };
  const check = (filePath, config = { outputDirs: [listed] }) =>
    assertOutputPath("take_screenshot", filePath, config, where);
  return { root, work, temp, listed, outside, where, check };
}

test("a file is written only inside the working directory, the temp directory and the listed ones", async (t) => {
  const { work, temp, listed, outside, check } = await folders(t);

  for (const dir of [work, temp, listed]) {
    await check(path.join(dir, "shot.png"));
    // Folders that are not there yet are made on the way.
    await check(path.join(dir, "new", "deeper", "shot.png"));
  }
  // A name that only starts with two dots is a name.
  await check(path.join(work, "..shots", "..shot.png"));

  const refused =
    /is not in the directories take_screenshot may write to \(the server's working directory, the temp directory, and MCP_BROWSER_OUTPUT_DIRS\)/;
  await assert.rejects(check(path.join(outside, "shot.png")), refused);
  await assert.rejects(check(path.join(outside, "new", "shot.png")), refused);
  // Listed nowhere, the listed directory is outside too.
  await assert.rejects(check(path.join(listed, "shot.png"), {}), refused);
  await assert.rejects(
    check(path.join(listed, "shot.png"), { outputDirs: [] }),
    refused,
  );
  // An allowed directory is not itself a file to write.
  await assert.rejects(check(work), refused);
  // The refusal names the directories, as upload_file's does.
  await assert.rejects(check(path.join(outside, "shot.png")), (error) => {
    assert.ok(error.message.includes(work), error.message);
    assert.ok(error.message.includes(listed), error.message);
    return true;
  });
});

test("a link inside an allowed directory does not lead a file outside it", async (t) => {
  const { work, outside, listed, check } = await folders(t);
  const refused = /is not in the directories/;
  // (Junctions on Windows, which any account may make.)
  await symlink(outside, path.join(work, "out"), "junction");
  await symlink(listed, path.join(work, "in"), "junction");
  await symlink(
    path.join(outside, "missing"),
    path.join(work, "dangling"),
    "junction",
  );

  await assert.rejects(check(path.join(work, "out", "shot.png")), refused);
  await assert.rejects(
    check(path.join(work, "out", "new", "shot.png")),
    refused,
  );
  // A link to another allowed directory is as good as that directory.
  await check(path.join(work, "in", "shot.png"));
  // A link that leads nowhere is not followed to where it would lead.
  await assert.rejects(check(path.join(work, "dangling", "shot.png")), refused);
  await assert.rejects(
    check(path.join(work, "dangling", "new", "shot.png")),
    refused,
  );
});

test("a path that goes up a folder is not read at all", async (t) => {
  const { work, check } = await folders(t);
  const up = /take_screenshot path must not go up a folder \(\.\.\)/;
  for (const filePath of [
    [work, "..", "outside", "shot.png"].join(path.sep),
    // Also where it would come back inside: what it means depends on
    // the links on the way.
    [work, "sub", "..", "shot.png"].join(path.sep),
    [work, "nowhere", "..", "..", "outside", "shot.png"].join(path.sep),
  ]) {
    await assert.rejects(check(filePath), up, filePath);
  }
  // On Windows by either slash.
  await assert.rejects(
    assertOutputPath(
      "record_video",
      "C:\\work\\..\\outside/../demo.mp4",
      {},
      { platform: "win32" },
    ),
    /record_video path must not go up a folder/,
  );
});

test("the directories a file may be written to are real paths, each once", async (t) => {
  const { work, temp, listed, outside, where } = await folders(t);
  await symlink(listed, path.join(work, "again"), "junction");
  await symlink(
    path.join(outside, "missing"),
    path.join(work, "dangling"),
    "junction",
  );
  assert.deepEqual(
    await allowedOutputDirs(
      {
        outputDirs: [
          listed,
          path.join(work, "again"),
          // Not there yet: it is made with the first file.
          path.join(outside, "later", "captures"),
          // Read from the working directory.
          "relative",
          // Leads nowhere.
          path.join(work, "dangling"),
          path.join(work, "dangling", "captures"),
        ],
      },
      where,
    ),
    [
      work,
      temp,
      listed,
      path.join(outside, "later", "captures"),
      path.join(work, "relative"),
    ],
  );

  // Of the process itself: where it runs, the system's temp directory,
  // and /tmp where there is one.
  const own = await allowedOutputDirs(loadConfig({}));
  assert.ok(own.includes(await realpath(process.cwd())));
  assert.ok(own.includes(await realpath(tmpdir())));
  if (process.platform !== "win32") {
    assert.ok(own.includes(await realpath("/tmp")));
  }
});

test("MCP_BROWSER_OUTPUT_DIRS lists directories as MCP_BROWSER_UPLOAD_DIRS does", () => {
  assert.deepEqual(loadConfig({}).outputDirs, []);
  assert.deepEqual(
    loadConfig({
      MCP_BROWSER_OUTPUT_DIRS: [" /shots ", "", "/videos"].join(path.delimiter),
    }).outputDirs,
    ["/shots", "/videos"],
  );
  // One list does not add to the other.
  assert.deepEqual(
    loadConfig({ MCP_BROWSER_UPLOAD_DIRS: "/in" }).outputDirs,
    [],
  );
  assert.deepEqual(
    loadConfig({ MCP_BROWSER_OUTPUT_DIRS: "/out" }).uploadDirs,
    [],
  );
});

test("a path that ends in a slash names a folder, and is refused", async (t) => {
  const { work, outside, check } = await folders(t);
  const folder = /take_screenshot path must name a file, not a folder/;
  // A link named as a picture is, and leads outside: read as a file's
  // name it would pass, and what is written beside it would be inside it.
  await symlink(outside, path.join(work, "alias.png"), "junction");
  for (const filePath of [
    `${path.join(work, "alias.png")}${path.sep}`,
    `${path.join(work, "alias.png")}${path.sep}${path.sep}`,
    `${path.join(work, "alias.png")}${path.sep}.`,
    `${path.join(work, "shot.png")}/`,
  ]) {
    await assert.rejects(check(filePath), folder, filePath);
  }
  await assert.rejects(
    assertOutputPath(
      "record_trace",
      "C:\\work\\run.json\\",
      {},
      {
        platform: "win32",
      },
    ),
    /record_trace path must name a file, not a folder/,
  );
  // Without the slash the link is the file's own name, which the tools
  // replace and do not follow.
  await check(path.join(work, "alias.png"));
});

test("a listed directory that is not there yet takes files once it is listed", async (t) => {
  const { outside, check } = await folders(t);
  const captures = path.join(outside, "later", "captures");
  await check(path.join(captures, "shot.png"), { outputDirs: [captures] });
  await check(path.join(captures, "deeper", "shot.png"), {
    outputDirs: [captures],
  });
  await assert.rejects(
    check(path.join(outside, "later", "shot.png"), { outputDirs: [captures] }),
    /is not in the directories/,
  );
});

test("a directory that differs from an allowed one only by case is another directory", async (t) => {
  const { root, check } = await folders(t);
  // As real paths spell them: on a disk that tells the two apart they
  // are two folders, and on one that does not, a real path never comes
  // back in the other spelling.
  const allowed = path.join(root, "Shots");
  await mkdir(allowed);
  await check(path.join(allowed, "shot.png"), { outputDirs: [allowed] });
  const { inside } = await import("./upload-files.mjs");
  assert.equal(inside(allowed, path.join(allowed, "shot.png")), true);
  assert.equal(inside(allowed, path.join(root, "shots", "shot.png")), false);
  // A root is its own separator.
  const top = path.parse(root).root;
  assert.equal(inside(top, path.join(top, "shot.png")), true);
  assert.equal(inside(top, top), false);
});

test("a folder is read a name at a time, as the system reads it", async (t) => {
  const { root, work, outside, where, check } = await folders(t);
  const refused = /is not in the directories/;

  // A doubled slash after a link that leads nowhere does not hide the
  // link.
  await symlink(
    path.join(outside, "missing"),
    path.join(work, "dangling"),
    "junction",
  );
  await assert.rejects(
    check(`${path.join(work, "dangling")}${path.sep}${path.sep}run.json`),
    refused,
  );

  // A file is no folder, on the way to a file or as a listed directory.
  await writeFile(path.join(work, "regular"), "");
  await assert.rejects(check(path.join(work, "regular", "run.json")), refused);
  await assert.rejects(
    check(path.join(work, "regular", "new", "run.json")),
    refused,
  );
  await writeFile(path.join(outside, "regular"), "");
  assert.deepEqual(
    await allowedOutputDirs(
      { outputDirs: [path.join(outside, "regular")] },
      where,
    ),
    await allowedOutputDirs({}, where),
  );

  // A name that cannot be looked at is not one to write under: only a
  // name that is not there is taken as one to make. (Windows says of a
  // name too long that it is not there; the folder then fails to be
  // made, and nothing is written.)
  if (process.platform !== "win32") {
    await assert.rejects(
      check(path.join(work, "n".repeat(300), "run.json")),
      refused,
    );
  }
  // Under a name that is not there the disk is asked nothing more, also
  // for a path of very many names, and going up comes back out of it.
  await check(
    [
      work,
      "new",
      ...Array.from({ length: 150_000 }, () => "a"),
      "run.json",
    ].join(path.sep),
  );
  assert.deepEqual(
    await allowedOutputDirs(
      {
        outputDirs: [
          ["new", "deeper", "..", "..", "..", "outside", "x"].join(path.sep),
        ],
      },
      where,
    ).then((dirs) => dirs.at(-1)),
    path.join(outside, "x"),
  );

  // A listed directory that goes up from where a link leads is the one
  // the system would open, not the one its text reads as.
  await mkdir(path.join(root, "actual", "deeper"), { recursive: true });
  await symlink(
    path.join(root, "actual", "deeper"),
    path.join(root, "alias"),
    "junction",
  );
  const listed = {
    outputDirs: [["..", "alias", "..", "shots", ""].join(path.sep)],
  };
  assert.equal(
    (await allowedOutputDirs(listed, where)).at(-1),
    path.join(root, "actual", "shots"),
  );
  await check(path.join(root, "actual", "shots", "shot.png"), listed);
  await assert.rejects(
    check(path.join(root, "shots", "shot.png"), listed),
    refused,
  );
});

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  allowedUploadDirs,
  resolveUploadPaths,
  shareRoot,
} from "./upload-files.mjs";

// A link to a file: on Windows an account may lack the privilege to
// make one, and then there is nothing here to test.
const fileLink = (target, link) =>
  symlink(target, link).then(
    () => true,
    (error) => {
      if (process.platform === "win32" && error.code === "EPERM") {
        return false;
      }
      throw error;
    },
  );

test("upload paths must be absolute files inside the allowed directories", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "upload-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const allowed = path.join(root, "allowed");
  const outside = path.join(root, "outside");
  await mkdir(allowed);
  await mkdir(outside);
  await writeFile(path.join(allowed, "a.txt"), "a");
  await writeFile(path.join(allowed, "..notes.txt"), "n");
  await writeFile(path.join(outside, "secret.txt"), "s");
  await mkdir(path.join(allowed, "sub"));
  // Where no link to a file can be made, those two paths are refused
  // as paths with nothing there.
  await fileLink(
    path.join(outside, "secret.txt"),
    path.join(allowed, "link.txt"),
  );
  await fileLink(
    path.join(outside, "missing.txt"),
    path.join(allowed, "dangling.txt"),
  );
  // (A junction on Windows, which any account may make.)
  await symlink(outside, path.join(allowed, "out"), "junction");
  const dirs = await allowedUploadDirs({ uploadDirs: [allowed] });
  const onlyAllowed = dirs.filter((dir) => dir.endsWith("allowed"));

  const [file] = await resolveUploadPaths(
    [path.join(allowed, "a.txt")],
    onlyAllowed,
  );
  assert.ok(file.endsWith(path.join("allowed", "a.txt")));

  // A name that only starts with two dots is still inside.
  const [dotted] = await resolveUploadPaths(
    [path.join(allowed, "..notes.txt")],
    onlyAllowed,
  );
  assert.ok(dotted.endsWith("..notes.txt"));

  await assert.rejects(
    resolveUploadPaths(["a.txt"], onlyAllowed),
    /must be absolute/,
  );

  // Every other path it will not read gets the same error, whether
  // nothing is there, a folder, or a file outside the allowed
  // directories, so the error tells nothing about what is outside them.
  const climb = (...parts) =>
    [allowed, "nowhere", "..", "..", ...parts].join(path.sep);
  const refusals = new Set();
  for (const file of [
    path.join(allowed, "missing.txt"),
    path.join(allowed, "nowhere", "missing.txt"),
    allowed,
    path.join(allowed, "sub"),
    path.join(outside, "secret.txt"),
    path.join(outside, "missing.txt"),
    path.join(outside, "nowhere", "missing.txt"),
    outside,
    // A link inside an allowed directory cannot reach outside it, nor
    // tell whether what it points to is there.
    path.join(allowed, "link.txt"),
    path.join(allowed, "dangling.txt"),
    path.join(allowed, "out", "secret.txt"),
    path.join(allowed, "out", "missing.txt"),
    // Climbing out of a folder that is not there, spelt so that nothing
    // tidies the dots away before the path is looked up.
    climb("outside", "secret.txt"),
    climb("outside", "missing.txt"),
  ]) {
    await assert.rejects(resolveUploadPaths([file], onlyAllowed), (error) => {
      assert.match(error.message, /is not a file in the directories/, file);
      refusals.add(error.message.replace(file, "<path>"));
      return true;
    });
  }
  assert.equal(refusals.size, 1);
});

test("on Windows a path on a share nothing allows is refused before it is looked at", async () => {
  assert.equal(shareRoot("\\\\Host\\Share\\a.txt"), "\\\\host\\share");
  assert.equal(shareRoot("//host/share/dir/a.txt"), "\\\\host\\share");
  assert.equal(shareRoot("\\\\?\\UNC\\host\\share\\a.txt"), "\\\\host\\share");
  for (const local of [
    "C:\\Users\\me\\a.txt",
    "\\\\?\\C:\\Users\\me\\a.txt",
    "\\\\.\\C:\\a.txt",
    "/home/me/a.txt",
  ]) {
    assert.equal(shareRoot(local), null, local);
  }

  // Looking at the path is what would reach the host.
  const looked = [];
  const realpathFn = async (file) => {
    looked.push(file);
    throw new Error("not there");
  };
  const windows = { platform: "win32", realpathFn };
  const allowed = ["C:\\project", "\\\\files\\team\\uploads"];
  for (const file of [
    "\\\\attacker.example\\share\\a.txt",
    "//attacker.example/share/a.txt",
    "\\\\?\\UNC\\attacker.example\\share\\a.txt",
    "\\\\.\\UNC\\attacker.example\\share\\a.txt",
    // The same host, another share.
    "\\\\files\\private\\a.txt",
    // A host with no share named, and device paths, one of which leads to
    // a share by another name.
    "\\\\attacker.example",
    "\\\\?\\GLOBALROOT\\Device\\Mup\\attacker.example\\share\\a.txt",
    "\\\\.\\pipe\\name",
    "///attacker.example/share/a.txt",
  ]) {
    await assert.rejects(
      resolveUploadPaths([file], allowed, windows),
      /is not a file in the directories upload_file may read/,
      file,
    );
  }
  assert.deepEqual(looked, []);

  // A share the user allowed, and a drive in either form, are looked at
  // as before.
  for (const file of [
    "\\\\FILES\\Team\\uploads\\a.txt",
    "C:\\project\\a.txt",
    "\\\\?\\C:\\project\\a.txt",
  ]) {
    await assert.rejects(
      resolveUploadPaths([file], allowed, windows),
      /is not a file in the directories upload_file may read/,
      file,
    );
  }
  assert.equal(looked.length, 3);
  await assert.rejects(
    resolveUploadPaths(["project\\a.txt"], allowed, windows),
    /must be absolute/,
  );
});

test("the working directory and the temp directory are allowed by default", async () => {
  const dirs = await allowedUploadDirs({});
  assert.equal(dirs.length >= 2, true);
});

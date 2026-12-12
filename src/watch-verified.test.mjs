import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { WatchStateUnusable } from "./watch-state.mjs";
import { readVerified, recordVerified } from "./watch-verified.mjs";

const hashOf = (digit) => String(digit).repeat(64);

async function stateRoot(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "watch-verified-"));
  t.after(() =>
    rm(directory, { recursive: true, force: true, maxRetries: 10 }),
  );
  return path.join(directory, "watch");
}

test("what watch verify found is kept by name, the check that was made later staying", async (t) => {
  const root = await stateRoot(t);
  // Nothing is there, and reading makes nothing.
  assert.deepEqual(await readVerified(root), []);
  await assert.rejects(stat(root), { code: "ENOENT" });

  const result = (name, ok, at, more = {}) => ({
    name,
    ok,
    at,
    version: "0.7.0",
    sha256: hashOf(1),
    ...more,
  });
  const first = result("mail", true, "2026-12-13T10:00:00.000Z");
  assert.deepEqual(await recordVerified(root, first), first);
  const board = result("board", false, "2026-12-13T10:01:00.000Z", {
    template: "tracker",
    templateSha256: hashOf(2),
  });
  await recordVerified(root, board);
  assert.deepEqual(await readVerified(root), [first, board]);
  if (process.platform !== "win32") {
    assert.equal(
      (await stat(path.join(root, "verified.json"))).mode & 0o777,
      0o600,
    );
  }
  // A later check of a name takes the place of the one before, last.
  const second = result("mail", false, "2026-12-13T10:05:00.000Z");
  await recordVerified(root, second);
  assert.deepEqual(await readVerified(root), [board, second]);
  // A check that was made earlier and is written down later does not
  // undo it: the later check is what is answered and what stays.
  const late = result("mail", true, "2026-12-13T10:03:00.000Z");
  assert.deepEqual(await recordVerified(root, late), second);
  assert.deepEqual(await readVerified(root), [board, second]);

  // Results are kept in the order the checks were made, whichever was
  // written down when: an earlier check of another name goes before.
  const earlier = result("early", true, "2026-12-13T09:00:00.000Z", {
    template: "tracker",
    templateSha256: hashOf(2),
  });
  await recordVerified(root, earlier);
  assert.deepEqual(
    (await readVerified(root)).map(({ name }) => name),
    ["early", "board", "mail"],
  );

  // What is no result is not written down.
  for (const bad of [
    result("Mail", true, "2026-12-13T10:00:00.000Z"),
    result("mail", "yes", "2026-12-13T10:00:00.000Z"),
    result("mail", true, "soon"),
    { ...first, sha256: "abc" },
    // A template without the content it had.
    { ...first, template: "tracker" },
  ]) {
    await assert.rejects(recordVerified(root, bad), /cannot be recorded/);
  }
});

test("a verify record that cannot be read is not written over, and one that is not a record is begun again", async (t) => {
  const root = await stateRoot(t);
  const result = {
    name: "mail",
    ok: true,
    at: "2026-12-13T10:00:00.000Z",
    version: "0.7.0",
    sha256: hashOf(1),
  };
  await recordVerified(root, result);
  const file = path.join(root, "verified.json");
  // Something that is no file where the record should be: shown as no
  // results, and never replaced by one result alone.
  await rm(file);
  await mkdir(file);
  assert.deepEqual(await readVerified(root), []);
  await assert.rejects(
    recordVerified(root, result),
    (error) =>
      error instanceof WatchStateUnusable &&
      /verified\.json in the state directory could not be read/.test(
        error.message,
      ),
  );
  await rm(file, { recursive: true });
  // A file that is there and is no record is one for people only: begun
  // again.
  await writeFile(file, "not json");
  assert.deepEqual(await readVerified(root), []);
  await recordVerified(root, result);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")).results, [result]);
});

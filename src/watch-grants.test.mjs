import assert from "node:assert/strict";
import {
  mkdtemp,
  readFile,
  rm,
  stat,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  WATCH_GRANTS,
  WATCH_GRANTS_BYTES,
  findGrant,
  grantToken,
  readGrants,
  recordGrant,
  revokeGrants,
} from "./watch-grants.mjs";
import { WatchStateUnusable } from "./watch-state.mjs";

const hashOf = (digit) => String(digit).repeat(64);
const program = {
  on: "event",
  path: path.resolve("/usr/local/bin/on-mail"),
  sha256: hashOf(9),
};

async function stateRoot(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "watch-grants-"));
  t.after(() =>
    rm(directory, { recursive: true, force: true, maxRetries: 10 }),
  );
  return path.join(directory, "watch");
}

test("a grant is kept for a name and a content, one for a name", async (t) => {
  const root = await stateRoot(t);
  // Nothing is there, and reading makes nothing.
  assert.deepEqual(await readGrants(root), []);
  assert.equal(
    await findGrant(root, { name: "mail", sha256: hashOf(1) }),
    null,
  );
  await assert.rejects(stat(root), { code: "ENOENT" });
  assert.deepEqual(await revokeGrants(root, "mail"), []);
  await assert.rejects(stat(root), { code: "ENOENT" });

  const first = await recordGrant(root, {
    name: "mail",
    sha256: hashOf(1),
    steps: true,
    exec: true,
    // What a grant keeps of a program: where it is and what it was.
    programs: [{ ...program, arguments: ["--inbox"] }],
  });
  assert.match(first.id, /^[0-9a-f]{12}$/);
  assert.deepEqual(first.programs, [program]);
  assert.deepEqual(
    await findGrant(root, { name: "mail", sha256: hashOf(1) }),
    first,
  );
  // Another content, or another name, has none.
  assert.equal(
    await findGrant(root, { name: "mail", sha256: hashOf(2) }),
    null,
  );
  assert.equal(
    await findGrant(root, { name: "other", sha256: hashOf(1) }),
    null,
  );
  if (process.platform !== "win32") {
    assert.equal(
      (await stat(path.join(root, "allowed.json"))).mode & 0o777,
      0o600,
    );
    assert.equal((await stat(root)).mode & 0o777, 0o700);
  }

  // Allowing another content lets go of the one before.
  const second = await recordGrant(root, {
    name: "mail",
    sha256: hashOf(2),
    steps: true,
    exec: false,
    programs: [],
  });
  assert.equal(
    await findGrant(root, { name: "mail", sha256: hashOf(1) }),
    null,
  );
  assert.deepEqual(await readGrants(root), [second]);

  // A watch may be called what another grant's id is: taken back by
  // that word, it is the watch that is meant, and the other grant stays.
  const twin = await recordGrant(root, {
    name: second.id,
    sha256: hashOf(4),
    steps: true,
    exec: false,
    programs: [],
  });
  assert.deepEqual(await revokeGrants(root, second.id), [twin]);
  assert.deepEqual(await readGrants(root), [second]);

  // Taken back by name, by id, or by the content's hash.
  const board = await recordGrant(root, {
    name: "board",
    sha256: hashOf(3),
    steps: false,
    exec: true,
    programs: [program],
  });
  assert.deepEqual(await revokeGrants(root, "nothing"), []);
  assert.deepEqual(await revokeGrants(root, board.id), [board]);
  assert.deepEqual(await revokeGrants(root, hashOf(2)), [second]);
  assert.deepEqual(await readGrants(root), []);

  // A trigger's own program is kept by the trigger's name.
  const ofTrigger = await recordGrant(root, {
    name: "tracker",
    sha256: hashOf(5),
    steps: false,
    exec: true,
    programs: [program, { ...program, on: "trigger:updated" }],
  });
  assert.deepEqual(
    ofTrigger.programs.map(({ on }) => on),
    ["event", "trigger:updated"],
  );
  assert.deepEqual(await revokeGrants(root, "tracker"), [ofTrigger]);

  // A grant that allows nothing, or is not for a watch name, is none.
  for (const bad of [
    {
      name: "mail",
      sha256: hashOf(1),
      steps: false,
      exec: false,
      programs: [],
    },
    { name: "Mail", sha256: hashOf(1), steps: true, exec: false, programs: [] },
    { name: "mail", sha256: "abc", steps: true, exec: false, programs: [] },
  ]) {
    await assert.rejects(recordGrant(root, bad), /cannot be recorded/);
  }
});

test("grants that are written at once are all kept, up to a number of names", async (t) => {
  const root = await stateRoot(t);
  const names = Array.from({ length: 8 }, (unused, index) => `w${index}`);
  await Promise.all(
    names.map((name) =>
      recordGrant(root, {
        name,
        sha256: hashOf(1),
        steps: true,
        exec: false,
        programs: [],
      }),
    ),
  );
  assert.deepEqual(
    (await readGrants(root)).map((grant) => grant.name).sort(),
    names,
  );

  const full = Array.from({ length: WATCH_GRANTS }, (unused, index) => ({
    id: index.toString(16).padStart(12, "0"),
    name: `n${index}`,
    sha256: hashOf(1),
    steps: true,
    exec: false,
    programs: [],
    at: "2026-12-12T00:00:00.000Z",
  }));
  await writeFile(
    path.join(root, "allowed.json"),
    `${JSON.stringify({ version: 1, grants: full }, null, 2)}\n`,
  );
  await assert.rejects(
    recordGrant(root, {
      name: "one-more",
      sha256: hashOf(1),
      steps: true,
      exec: false,
      programs: [],
    }),
    /200 watch names have a grant already/,
  );
  // A name that has one can be allowed another content.
  await recordGrant(root, {
    name: "n0",
    sha256: hashOf(2),
    steps: true,
    exec: false,
    programs: [],
  });
  assert.equal((await readGrants(root)).length, WATCH_GRANTS);
});

test("a grants file that is not what was written allows nothing and is not written over", async (t) => {
  const root = await stateRoot(t);
  await recordGrant(root, {
    name: "mail",
    sha256: hashOf(1),
    steps: true,
    exec: false,
    programs: [],
  });
  const file = path.join(root, "allowed.json");
  const written = await readFile(file, "utf8");
  const good = JSON.parse(written);
  const [grant] = good.grants;
  // As the writer writes it, so that only the fault is at fault.
  const store = (grants, version = 1) =>
    `${JSON.stringify({ version, grants }, null, 2)}\n`;
  assert.equal(store([grant]), written);
  for (const text of [
    // A member that is there twice: only the last would be read.
    written.replace('"steps": true,', '"steps": false,\n      "steps": true,'),
    // The same grants in another layout are not what was written.
    JSON.stringify(good),
    store([{ ...grant, at: "2026-99-99T99:99:99.999Z" }]),
    store([{ ...grant, type: "other" }]),
    store([{ ...grant, programs: [], exec: false, extra: 1 }]),
    `${JSON.stringify({ version: 1, grants: [grant], more: true }, null, 2)}\n`,
    "",
    "not json",
    "[]",
    store([], 2),
    JSON.stringify({ version: 1, grants: {} }),
    store([{ ...grant, steps: "yes" }]),
    store([{ ...grant, steps: false }]),
    store([{ ...grant, name: "../x" }]),
    store([{ ...grant, programs: [{}] }]),
    // A name that is no text, though it would read as one.
    store([{ ...grant, name: 7 }]),
    store([{ ...grant, at: "" }]),
    // Programs where none may run, none where one may, two for one kind,
    // one for no kind, one by a path that is not whole.
    store([{ ...grant, programs: [program] }]),
    store([{ ...grant, exec: true }]),
    store([
      {
        ...grant,
        exec: true,
        programs: [program, { ...program, sha256: hashOf(8) }],
      },
    ]),
    store([{ ...grant, exec: true, programs: [{ ...program, on: "other" }] }]),
    store([
      { ...grant, exec: true, programs: [{ ...program, path: "on-mail" }] },
    ]),
    // One grant that is wrong takes the others with it.
    store([
      grant,
      { ...grant, id: "0".repeat(12), name: "other", at: "yesterday" },
    ]),
    // Two grants for one name: which one holds would be a guess.
    store([grant, { ...grant, id: "0".repeat(12), sha256: hashOf(2) }]),
    // The members in another order than they are written in.
    store([
      {
        name: grant.name,
        id: grant.id,
        sha256: grant.sha256,
        steps: grant.steps,
        exec: grant.exec,
        programs: grant.programs,
        at: grant.at,
      },
    ]),
  ]) {
    await writeFile(file, text);
    for (const work of [
      () => readGrants(root),
      () => findGrant(root, { name: "mail", sha256: hashOf(1) }),
      () => revokeGrants(root, "mail"),
      () =>
        recordGrant(root, {
          name: "other",
          sha256: hashOf(1),
          steps: true,
          exec: false,
          programs: [],
        }),
    ]) {
      await assert.rejects(
        work(),
        (error) =>
          error instanceof WatchStateUnusable &&
          /is not what watch allow wrote; nothing is allowed by it/.test(
            error.message,
          ),
        text,
      );
    }
    assert.deepEqual(await readFile(file), Buffer.from(text));
  }
});

test("the value watch allow asks back stands for the name, the content and each program", () => {
  const asked = {
    name: "mail",
    sha256: hashOf(1),
    steps: true,
    exec: true,
    programs: [program],
  };
  const token = grantToken(asked);
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.equal(grantToken({ ...asked, programs: [{ ...program }] }), token);
  for (const other of [
    { ...asked, name: "other" },
    { ...asked, sha256: hashOf(2) },
    { ...asked, steps: false },
    { ...asked, exec: false, programs: [] },
    { ...asked, programs: [{ ...program, sha256: hashOf(8) }] },
    { ...asked, programs: [{ ...program, path: `${program.path}2` }] },
    { ...asked, programs: [{ ...program, on: "fault" }] },
  ]) {
    assert.notEqual(grantToken(other), token);
  }
});

test("a grants file with a byte that is no text is not what was written, though it reads the same back", async (t) => {
  const root = await stateRoot(t);
  await recordGrant(root, {
    name: "mail",
    sha256: hashOf(1),
    steps: false,
    exec: true,
    programs: [program],
  });
  const file = path.join(root, "allowed.json");
  const written = await readFile(file);
  assert.equal((await readGrants(root)).length, 1);
  // One byte inside the program's path, after its first separator: read
  // as text it becomes a mark that written back is itself again, and the
  // path is still a full one.
  const at = written.indexOf("on-mail");
  assert.ok(at > 0);
  const spoiled = Buffer.from(written);
  spoiled[at] = 0xff;
  await writeFile(file, spoiled);
  await assert.rejects(readGrants(root), /is not what watch allow wrote/);
  assert.deepEqual(await readFile(file), spoiled);
  // The same grant with the mark itself, as text, is what a writer could
  // have written: it is the bytes that are told apart, not the look.
  await writeFile(file, spoiled.toString("utf8"));
  assert.equal((await readGrants(root)).length, 1);
});

test("a grants file that is larger than it can be is said to be so before it is read", async (t) => {
  const root = await stateRoot(t);
  await recordGrant(root, {
    name: "mail",
    sha256: hashOf(1),
    steps: true,
    exec: false,
    programs: [],
  });
  const file = path.join(root, "allowed.json");
  // As long as that, without a byte of it being written.
  await truncate(file, WATCH_GRANTS_BYTES + 1);
  await assert.rejects(
    readGrants(root),
    (error) =>
      error instanceof WatchStateUnusable &&
      // For its size, not for what a reading of it would have found.
      error.cause?.tooLarge === true,
  );
  assert.equal((await stat(file)).size, WATCH_GRANTS_BYTES + 1);
});

import { createHash, randomBytes } from "node:crypto";
import { stat } from "node:fs/promises";
import path from "node:path";

import { WATCH_EXEC_KINDS } from "./watch-exec.mjs";
import { readFileBytes } from "./watch-home.mjs";
import {
  WatchNameTaken,
  WatchStateUnusable,
  isFixedPath,
  privateDirectory,
  replaceFile,
  takeFileLock,
} from "./watch-state.mjs";

// What "watch allow" keeps: for a watch name, the content that may act on
// its page or start programs without the option being given at every
// start. One grant for a name: allowing another content lets go of the
// one before. Kept in the state directory, the user's own, never beside
// a watch file. Nothing of a page is in it.

export const WATCH_GRANTS_VERSION = 1;
// How many names may have a grant.
export const WATCH_GRANTS = 200;

// The most the file can hold: so many grants, each with a program for
// every kind and for every trigger a watch may have, and a path of the
// greatest length, every character of it written as an escape.
export const WATCH_GRANTS_BYTES = 48 * 1024 * 1024;

const NAME_PATTERN = /^[a-z0-9_-]{1,40}$/;
// A trigger's own program, by the trigger's name.
const TRIGGER_ROUTE = /^trigger:[a-z0-9][a-z0-9._-]{0,63}$/;
const HASH_PATTERN = /^[0-9a-f]{64}$/;
const ID_PATTERN = /^[0-9a-f]{12}$/;
const TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
// How often the file's lock is asked for, 50 ms apart: another watch
// allow holds it for an instant.
const LOCK_TRIES = 40;

function grantsFile(root) {
  return path.join(root, "allowed.json");
}

const matches = (value, pattern) =>
  typeof value === "string" && pattern.test(value);

const hasKeys = (value, keys) =>
  value !== null &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key));

function validProgram(program) {
  return (
    hasKeys(program, ["on", "path", "sha256"]) &&
    typeof program.on === "string" &&
    (WATCH_EXEC_KINDS.includes(program.on) || TRIGGER_ROUTE.test(program.on)) &&
    typeof program.path === "string" &&
    program.path.length <= 4096 &&
    isFixedPath(program.path) &&
    matches(program.sha256, HASH_PATTERN)
  );
}

// A grant as this program writes it, and nothing looser: what is read
// here decides what may run.
function validGrant(grant) {
  return (
    hasKeys(grant, [
      "id",
      "name",
      "sha256",
      "steps",
      "exec",
      "programs",
      "at",
    ]) &&
    matches(grant.id, ID_PATTERN) &&
    matches(grant.name, NAME_PATTERN) &&
    matches(grant.sha256, HASH_PATTERN) &&
    typeof grant.steps === "boolean" &&
    typeof grant.exec === "boolean" &&
    (grant.steps || grant.exec) &&
    Array.isArray(grant.programs) &&
    grant.programs.every(validProgram) &&
    // One program for a kind, and programs exactly where they may run.
    new Set(grant.programs.map((program) => program.on)).size ===
      grant.programs.length &&
    grant.exec === grant.programs.length > 0 &&
    matches(grant.at, TIME_PATTERN) &&
    // A time that is one: 99:99 has the shape and is none.
    !Number.isNaN(Date.parse(grant.at)) &&
    new Date(grant.at).toISOString() === grant.at
  );
}

// The grants as the file holds them, letter for letter: each member in
// the writer's own order, whatever order they were given in.
function grantsText(grants) {
  return `${JSON.stringify(
    {
      version: WATCH_GRANTS_VERSION,
      grants: grants.map((grant) => ({
        id: grant.id,
        name: grant.name,
        sha256: grant.sha256,
        steps: grant.steps,
        exec: grant.exec,
        programs: grant.programs.map((program) => ({
          on: program.on,
          path: program.path,
          sha256: program.sha256,
        })),
        at: grant.at,
      })),
    },
    null,
    2,
  )}\n`;
}

// What a grant is for, as one value: the name, the watch file's content,
// what it lets the file do, and each program as it was found. watch
// allow shows it and records only when it is given back, so that what is
// allowed is what was shown: another program at that place, or another
// name, is another value.
export function grantToken({ name, sha256, steps, exec, programs }) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        "watch allow",
        name,
        sha256,
        steps,
        exec,
        programs.map((program) => [program.on, program.path, program.sha256]),
      ]),
    )
    .digest("hex");
}

// Whether two grants are for the same programs, as they were found.
export function samePrograms(one, other) {
  return (
    one.length === other.length &&
    one.every((program) =>
      other.some(
        (candidate) =>
          candidate.on === program.on &&
          candidate.path === program.path &&
          candidate.sha256 === program.sha256,
      ),
    )
  );
}

// Every grant. A state directory that is not there has none; a file that
// is not what this program wrote grants nothing, and that is an error:
// read as empty, it would be written over.
export async function readGrants(root) {
  const there = await stat(root).then(
    () => true,
    (error) => {
      if (error.code === "ENOENT") {
        return false;
      }
      throw error;
    },
  );
  if (!there) {
    return [];
  }
  await privateDirectory(root);
  // Never more of it than it can hold, and never waited for: a file
  // that is something else is said to be, not read to the end.
  let bytes;
  try {
    bytes = await readFileBytes(grantsFile(root), WATCH_GRANTS_BYTES);
  } catch (error) {
    if (error.code === "ENOENT") {
      return [];
    }
    if (error.tooLarge || error.code === "not a file") {
      throw new WatchStateUnusable(
        "allowed.json in the state directory is not what watch allow wrote; nothing is allowed by it",
        { cause: error },
      );
    }
    throw error;
  }
  let saved;
  try {
    saved = JSON.parse(bytes.toString("utf8"));
  } catch {
    saved = null;
  }
  if (
    !hasKeys(saved, ["version", "grants"]) ||
    saved.version !== WATCH_GRANTS_VERSION ||
    !Array.isArray(saved.grants) ||
    saved.grants.length > WATCH_GRANTS ||
    !saved.grants.every(validGrant) ||
    new Set(saved.grants.map((grant) => grant.name)).size !==
      saved.grants.length ||
    // Written back, it must be the file as it is, byte for byte: a
    // member that is there twice, of which only the last is read, members
    // in another order, or bytes that are no text, are not what was
    // written.
    !Buffer.from(grantsText(saved.grants), "utf8").equals(bytes)
  ) {
    throw new WatchStateUnusable(
      "allowed.json in the state directory is not what watch allow wrote; nothing is allowed by it",
    );
  }
  return saved.grants;
}

// The grant of a name for a content, or null.
export async function findGrant(root, { name, sha256 }) {
  return (
    (await readGrants(root)).find(
      (grant) => grant.name === name && grant.sha256 === sha256,
    ) ?? null
  );
}

// Changes the grants under a lock of their own, reading them again under
// it: of two commands at once, neither undoes the other's.
async function changeGrants(root, change) {
  await privateDirectory(path.dirname(root));
  await privateDirectory(root);
  let release;
  try {
    release = await takeFileLock(
      path.join(root, "allowed.lock"),
      "allowed",
      LOCK_TRIES,
    );
  } catch (error) {
    if (error instanceof WatchNameTaken) {
      throw new WatchStateUnusable(
        "another watch allow is changing what is allowed; try again",
        { cause: error },
      );
    }
    throw error;
  }
  try {
    const { grants, result } = change(await readGrants(root));
    await replaceFile(grantsFile(root), grantsText(grants));
    return result;
  } finally {
    release();
  }
}

// Records what a name's content may do, in place of what the name was
// allowed before.
export async function recordGrant(
  root,
  { name, sha256, steps, exec, programs },
) {
  const grant = {
    id: randomBytes(6).toString("hex"),
    name,
    sha256,
    steps,
    exec,
    programs: programs.map(({ on, path: file, sha256: hash }) => ({
      on,
      path: file,
      sha256: hash,
    })),
    at: new Date().toISOString(),
  };
  if (!validGrant(grant)) {
    throw new Error("that cannot be recorded as a grant");
  }
  return changeGrants(root, (grants) => {
    const others = grants.filter((other) => other.name !== name);
    if (others.length >= WATCH_GRANTS) {
      throw new WatchStateUnusable(
        `${WATCH_GRANTS} watch names have a grant already; revoke one first (watch allow --list)`,
      );
    }
    return { grants: [...others, grant], result: grant };
  });
}

// Removes the grants a word names: the grant of the watch of that name,
// or else the grant with that id, or else those for a content's hash. A
// watch may be called what another grant's id is: the name is meant.
// Resolves with the ones removed.
export async function revokeGrants(root, selector) {
  if ((await readGrants(root)).length === 0) {
    return [];
  }
  return changeGrants(root, (grants) => {
    const by = ["name", "id", "sha256"].find((field) =>
      grants.some((grant) => grant[field] === selector),
    );
    const named = (grant) => by !== undefined && grant[by] === selector;
    return {
      grants: grants.filter((grant) => !named(grant)),
      result: grants.filter(named),
    };
  });
}

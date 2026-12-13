import path from "node:path";

import { readFileBytes } from "./watch-home.mjs";
import {
  WatchNameTaken,
  WatchStateUnusable,
  privateDirectory,
  replaceFile,
  takeFileLock,
} from "./watch-state.mjs";

// What "watch verify" found, by watch name: whether the watch read its
// page as it expects to, when, with which version of the package, for
// which content of the file, and which template the watch was made
// from. For a person to see what has gone stale; nothing is decided by
// it. Kept in the state directory. Nothing of a page is in it.

export const WATCH_VERIFIED_VERSION = 1;
// How many names have a result; the ones verified longest ago go.
export const WATCH_VERIFIED = 500;
const VERIFIED_BYTES = 1024 * 1024;
const LOCK_TRIES = 40;

const NAME_PATTERN = /^[a-z0-9_-]{1,40}$/;
const HASH_PATTERN = /^[0-9a-f]{64}$/;

function verifiedFile(root) {
  return path.join(root, "verified.json");
}

function validResult(result) {
  return (
    result !== null &&
    typeof result === "object" &&
    typeof result.name === "string" &&
    NAME_PATTERN.test(result.name) &&
    typeof result.ok === "boolean" &&
    typeof result.at === "string" &&
    !Number.isNaN(Date.parse(result.at)) &&
    typeof result.version === "string" &&
    result.version.length <= 40 &&
    typeof result.sha256 === "string" &&
    HASH_PATTERN.test(result.sha256) &&
    (result.template === undefined ||
      (typeof result.template === "string" &&
        NAME_PATTERN.test(result.template) &&
        typeof result.templateSha256 === "string" &&
        HASH_PATTERN.test(result.templateSha256)))
  );
}

// Every result, the latest last. A file that is not there has none, and
// neither has one that is not what was written: it is a record for
// people, and is begun again. A file that is there and cannot be read
// is an error for whoever would write it anew over the others' results
// (strict), and none for whoever only shows them.
export async function readVerified(root, { strict = false } = {}) {
  let bytes;
  try {
    bytes = await readFileBytes(verifiedFile(root), VERIFIED_BYTES);
  } catch (error) {
    if (strict && error.code !== "ENOENT") {
      throw new WatchStateUnusable(
        `verified.json in the state directory could not be read (${error.code ?? "it is too large"})`,
        { cause: error },
      );
    }
    return [];
  }
  try {
    const saved = JSON.parse(bytes.toString("utf8"));
    return saved?.version === WATCH_VERIFIED_VERSION &&
      Array.isArray(saved.results) &&
      saved.results.length <= WATCH_VERIFIED &&
      saved.results.every(validResult)
      ? saved.results
      : [];
  } catch {
    return [];
  }
}

// Writes down what a verify found for a name, in place of what it found
// before.
export async function recordVerified(
  root,
  { name, ok, at, version, sha256, template, templateSha256 },
) {
  const result = {
    name,
    ok,
    at,
    version,
    sha256,
    ...(template === undefined ? {} : { template, templateSha256 }),
  };
  if (!validResult(result)) {
    throw new Error("that cannot be recorded as a verify's result");
  }
  await privateDirectory(path.dirname(root));
  await privateDirectory(root);
  let release;
  try {
    release = await takeFileLock(
      path.join(root, "verified.lock"),
      "verified",
      LOCK_TRIES,
    );
  } catch (error) {
    if (error instanceof WatchNameTaken) {
      throw new WatchStateUnusable(
        "another watch verify is writing its result; try again",
        { cause: error },
      );
    }
    throw error;
  }
  try {
    const before = await readVerified(root, { strict: true });
    // Of two checks of one name, the one that was made later stays,
    // whichever is written down later.
    const newer = before.find(
      (other) =>
        other.name === name && Date.parse(other.at) > Date.parse(result.at),
    );
    if (newer) {
      return newer;
    }
    // In the order the checks were made, whichever was written down
    // when: the latest is last, and the ones made longest ago go first.
    const results = [...before.filter((other) => other.name !== name), result]
      .sort((one, other) => Date.parse(one.at) - Date.parse(other.at))
      .slice(-WATCH_VERIFIED);
    await replaceFile(
      verifiedFile(root),
      `${JSON.stringify({ version: WATCH_VERIFIED_VERSION, results }, null, 2)}\n`,
    );
    return result;
  } finally {
    release();
  }
}

// Whether a verify's result is kept for a name. A file that is there
// and cannot be read is an error, not an answer.
export async function hasVerified(root, name) {
  return (await readVerified(root, { strict: true })).some(
    (result) => result.name === name,
  );
}

// Forgets what a verify found for a name. True when there was something.
export async function forgetVerified(root, name) {
  // Nothing to forget where nothing was written down, and nothing is
  // made for the asking.
  if (!(await hasVerified(root, name))) {
    return false;
  }
  // Written only in a state directory that is the user's alone, as a
  // result is.
  await privateDirectory(path.dirname(root));
  await privateDirectory(root);
  let release;
  try {
    release = await takeFileLock(
      path.join(root, "verified.lock"),
      "verified",
      LOCK_TRIES,
    );
  } catch (error) {
    if (error instanceof WatchNameTaken) {
      throw new WatchStateUnusable(
        "a watch verify is writing its result; try again",
        { cause: error },
      );
    }
    throw error;
  }
  try {
    const before = await readVerified(root, { strict: true });
    const results = before.filter((result) => result.name !== name);
    if (results.length === before.length) {
      return false;
    }
    await replaceFile(
      verifiedFile(root),
      `${JSON.stringify({ version: WATCH_VERIFIED_VERSION, results }, null, 2)}\n`,
    );
    return true;
  } finally {
    release();
  }
}

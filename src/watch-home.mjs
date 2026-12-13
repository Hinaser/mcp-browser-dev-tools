import { constants } from "node:fs";
import { mkdir, open, readdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { isFixedPath } from "./watch-state.mjs";

// The home folder: where watch files are kept that are run by name, so
// that they outlive the session that wrote them and other sessions find
// them. Nothing is made here by reading, and nothing read from a page is
// ever written here. What the command keeps for a name (its lock, what it
// has seen, what was allowed) is in the state directory, not here.

const WATCH_NAME = /^[a-z0-9_][a-z0-9_-]{0,39}$/;
// Names that are devices on Windows, with any extension. Refused on every
// system, so that a folder carried to another machine means the same.
const RESERVED_NAME = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/;
// How many watch files of the folder are listed.
export const HOME_WATCHES = 500;

// A home folder, or a part of it, that cannot be used as it is.
export class WatchHomeUnusable extends Error {
  constructor(message, options) {
    super(message, options);
    this.code = "WATCH_HOME_UNUSABLE";
  }
}

// Whether a word can name a watch file of the home folder: a watch name
// that does not begin like an option and is no device.
export function isHomeWatchName(name) {
  return (
    typeof name === "string" &&
    WATCH_NAME.test(name) &&
    !RESERVED_NAME.test(name)
  );
}

// The home folder: MCP_BROWSER_HOME, or .mcp-browser-dev-tools in the
// user's home directory. A relative path would be another folder in every
// working directory, a checked-out repository's among them.
export function watchHomeRoot({
  env = process.env,
  home = os.homedir(),
  platform = process.platform,
} = {}) {
  const given = (env.MCP_BROWSER_HOME ?? "").trim();
  const inHome = !given || given === "~" || /^~[\\/]/.test(given);
  // On Windows a path that begins with one separator is on whatever drive
  // the command was started from. The home directory is held to the same:
  // a HOME that is a relative path would put the folder in the working
  // directory.
  if (!isFixedPath(inHome ? home : given, platform)) {
    throw new WatchHomeUnusable(
      inHome
        ? "the home directory is not given by a full path, so the home folder is not looked for in it; MCP_BROWSER_HOME names one"
        : platform === "win32"
          ? "MCP_BROWSER_HOME must be a full path with its drive, or begin with ~/"
          : "MCP_BROWSER_HOME must be an absolute path, or begin with ~/",
    );
  }
  if (!given) {
    return path.join(home, ".mcp-browser-dev-tools");
  }
  return inHome ? path.join(home, given.slice(2)) : path.normalize(given);
}

export function homeWatchesDirectory(root) {
  return path.join(root, "watches");
}

// Whether a folder of the home folder is there and the user's alone to
// write: whoever can write there chooses what a name runs. False when it
// is not there.
export async function usableFolder(directory, platform = process.platform) {
  let info;
  try {
    info = await stat(directory);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") {
      return false;
    }
    throw new WatchHomeUnusable(
      `${directory} cannot be looked at (${error.code})`,
      { cause: error },
    );
  }
  if (!info.isDirectory()) {
    throw new WatchHomeUnusable(`${directory} is not a folder`);
  }
  if (platform === "win32") {
    // No such modes there; the folder is under the user's profile.
    return true;
  }
  if (info.uid !== process.getuid()) {
    throw new WatchHomeUnusable(`${directory} belongs to another user`);
  }
  if ((info.mode & 0o022) !== 0) {
    throw new WatchHomeUnusable(
      `${directory} can be written by its group or by others; make it yours alone (chmod 700)`,
    );
  }
  return true;
}

// A file's bytes, at most so many. Opened without waiting, and looked at
// before it is read: a pipe would be waited on, and a large file read
// whole, before anything could stop the command. What is looked at is
// what is read. Throws with code "not a file", or tooLarge.
export async function readFileBytes(file, maxBytes) {
  let handle = null;
  try {
    handle = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const info = await handle.stat();
    if (!info.isFile()) {
      throw Object.assign(new Error("not a file"), { code: "not a file" });
    }
    if (info.size > maxBytes) {
      throw Object.assign(new Error("too large"), { tooLarge: true });
    }
    // One byte more than may be there: a file that grew since is seen.
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    for (;;) {
      const { bytesRead } = await handle.read(
        buffer,
        length,
        buffer.length - length,
        null,
      );
      if (bytesRead === 0) {
        break;
      }
      length += bytesRead;
      if (length > maxBytes) {
        throw Object.assign(new Error("too large"), { tooLarge: true });
      }
    }
    return buffer.subarray(0, length);
  } finally {
    await handle?.close().catch(() => {});
  }
}

// The names a folder has watch files under, by what the files are called
// alone: <name>.json in exactly that spelling. On a file system that does
// not tell upper case from lower, Mail.json is not the watch named mail.
async function spelledNames(directory) {
  return (await readdir(directory))
    .filter((entry) => entry.endsWith(".json"))
    .map((entry) => entry.slice(0, -".json".length))
    .filter(isHomeWatchName)
    .sort();
}

// Whether what a name's file is called leads to a plain file: one, or a
// link to one. A link that leads nowhere is no file. What cannot be told
// (a folder that cannot be searched, a link that goes in circles) is an
// error, not an absence: the name was asked for, and the working
// directory's file is not run in its place.
async function isWatchFile(file) {
  try {
    return (await stat(file)).isFile();
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") {
      return false;
    }
    throw new WatchHomeUnusable(`${file} cannot be looked at (${error.code})`, {
      cause: error,
    });
  }
}

// The watch file a name has in the home folder, or null when it has
// none. Throws WatchHomeUnusable for a folder that cannot be trusted, or
// a file that cannot be looked at.
// folder: the home folder's folder to look in, for the steps files, which
// are kept by the same rules.
export async function homeWatchFile({
  root,
  name,
  platform,
  folder = "watches",
}) {
  if (!isHomeWatchName(name)) {
    return null;
  }
  const directory = path.join(root, folder);
  if (
    !(await usableFolder(root, platform)) ||
    !(await usableFolder(directory, platform))
  ) {
    return null;
  }
  const file = path.join(directory, `${name}.json`);
  return (await spelledNames(directory)).includes(name) &&
    (await isWatchFile(file))
    ? file
    : null;
}

// The watch files of the home folder: the folder is read once. names are
// the first HOME_WATCHES that have one, in order, and more says whether
// names were left that were not looked at. fileOf gives a name's file,
// or undefined, also for one beyond those: a name that is listed for
// another reason is still told its file. A file that cannot be looked at
// is left out.
export async function listHomeWatches({ root, platform, folder = "watches" }) {
  const directory = path.join(root, folder);
  const files = new Map();
  if (
    !(await usableFolder(root, platform)) ||
    !(await usableFolder(directory, platform))
  ) {
    return {
      names: [],
      fileOf: async () => undefined,
      more: false,
      unreadable: [],
    };
  }
  const spelled = await spelledNames(directory);
  // The names whose file could not be looked at: left out of what is
  // listed, and told to whoever must not take them for absent.
  const unreadable = [];
  const fileOf = async (name) => {
    if (!files.has(name)) {
      const file = path.join(directory, `${name}.json`);
      files.set(
        name,
        spelled.includes(name) &&
          (await isWatchFile(file).catch(() => {
            unreadable.push(name);
            return false;
          }))
          ? file
          : undefined,
      );
    }
    return files.get(name);
  };
  const names = [];
  let looked = 0;
  for (; looked < spelled.length && names.length < HOME_WATCHES; looked += 1) {
    if ((await fileOf(spelled[looked])) !== undefined) {
      names.push(spelled[looked]);
    }
  }
  return { names, fileOf, more: looked < spelled.length, unreadable };
}

// A folder of the home folder, made for the user alone where it is not
// there: the home folder itself first. One that is there and is not the
// user's alone is refused, as for reading.
export async function makeHomeFolder({ root, folder, platform }) {
  const directory = path.join(root, folder);
  for (const each of [root, directory]) {
    await mkdir(each, { recursive: true, mode: 0o700 });
    if (!(await usableFolder(each, platform))) {
      throw new WatchHomeUnusable(`${each} could not be made`);
    }
  }
  return directory;
}

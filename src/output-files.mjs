import { lstat, realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { inside } from "./upload-files.mjs";

// take_screenshot, record_video and record_trace write a file where the
// agent says, so they write only inside the directories the user would
// expect: the server's working directory (usually the project), the
// temp directories, and those listed in MCP_BROWSER_OUTPUT_DIRS. The
// boundary is against an agent a page has talked into a path: a file's
// extension is fixed, but a trace is a .json file and could replace a
// settings file, and any of the three could fill a folder that something
// else reads.
//
// The temp directories are the system's (TMPDIR) and, where that is
// another folder, /tmp: an agent's own scratch folder is usually there.
//
// Like upload_file's, the boundary does not stop a process that can
// write to the allowed directories (it could put a link there after the
// check), since such a process can write those files itself.
// The real path of a folder, or the one it will have once it is made,
// read as the system reads it, a name at a time: a name that is there
// is taken by its real path, so a link leads where it leads and `..`
// goes up from there and not from where the link stands; a name that
// is not there is taken as written, for there is no link to follow.
// Null where a name on the way is there and is no folder to enter: a
// file, or a link that leads to one or nowhere. Where a link would lead
// is not for this to make.
const SEPARATORS = path.sep === "\\" ? /[\\/]/ : "/";

async function realFolder(folder) {
  const { root } = path.parse(folder);
  let real = await realpath(root).catch(() => null);
  if (real === null) {
    return null;
  }
  // The names after the deepest folder that is there. Under a name that
  // is not there nothing is, so nothing more is asked of the disk until
  // a `..` has gone back up past it.
  const missing = [];
  for (const name of folder.slice(root.length).split(SEPARATORS)) {
    if (name === "" || name === ".") {
      continue;
    }
    if (name === "..") {
      if (missing.length > 0) {
        missing.pop();
      } else {
        real = path.dirname(real);
      }
      continue;
    }
    if (missing.length > 0) {
      missing.push(name);
      continue;
    }
    const next = path.join(real, name);
    // Without a slash after it, so that a link is seen as a link. Only
    // "no such name" means it is not there: a name that cannot be looked
    // at (no permission, too long) is not one to write under.
    const there = await lstat(next).then(
      () => true,
      (error) => (error?.code === "ENOENT" ? false : null),
    );
    if (there === null) {
      return null;
    }
    if (!there) {
      missing.push(name);
      continue;
    }
    const entered = await realpath(next).catch(() => null);
    const isFolder =
      entered !== null &&
      (await stat(entered).then(
        (stats) => stats.isDirectory(),
        () => false,
      ));
    if (!isFolder) {
      return null;
    }
    real = entered;
  }
  // Joined as one text: there may be more names than a call takes.
  return path.join(real, missing.join(path.sep));
}

// A listed directory need not be there yet: the tools make the folders
// on the way to a file, and that one with them.
export async function allowedOutputDirs(
  config,
  {
    platform = process.platform,
    cwd = process.cwd(),
    tempDirs = [tmpdir(), ...(platform === "win32" ? [] : ["/tmp"])],
  } = {},
) {
  const resolved = await Promise.all([
    ...[cwd, ...tempDirs].map((dir) => realpath(dir).catch(() => null)),
    ...(config?.outputDirs ?? []).map((dir) =>
      // Put after the working directory as it is written, not worked
      // out as text: realFolder reads the `..` in it.
      realFolder(path.isAbsolute(dir) ? dir : `${cwd}${path.sep}${dir}`),
    ),
  ]);
  return Array.from(new Set(resolved.filter(Boolean)));
}

// Throws unless filePath, an absolute path, names a file inside the
// allowed directories. The file need not be there, nor the folders on
// the way: the folder is taken by its real path (realFolder), so a link
// inside an allowed directory does not lead outside it. The file's own
// name is not followed: the tools write beside a link, never through it.
export async function assertOutputPath(
  tool,
  filePath,
  config,
  { platform = process.platform, ...where } = {},
) {
  const segments = filePath.split(platform === "win32" ? /[\\/]/ : "/");
  // Going up a folder means one thing to the system (up from where a
  // link leads) and another to a reading of the path as text, so a path
  // that does is not read at all.
  if (segments.includes("..")) {
    throw new Error(`${tool} path must not go up a folder (..)`);
  }
  // A path that ends in a slash names a folder. Read as a file's name
  // it would pass, and the name written beside it (the file's, with
  // more after it) would then be inside that folder, wherever a link of
  // that name leads.
  if (["", "."].includes(segments.at(-1))) {
    throw new Error(`${tool} path must name a file, not a folder`);
  }
  const allowedDirs = await allowedOutputDirs(config, { platform, ...where });
  const folder = await realFolder(path.dirname(filePath));
  if (
    folder === null ||
    !allowedDirs.some((dir) =>
      inside(dir, path.join(folder, path.basename(filePath))),
    )
  ) {
    throw new Error(
      `${filePath} is not in the directories ${tool} may write to (the server's working directory, the temp directory, and MCP_BROWSER_OUTPUT_DIRS): ${allowedDirs.join(", ")}`,
    );
  }
}

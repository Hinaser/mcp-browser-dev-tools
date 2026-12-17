import { realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

// upload_file hands local files to a web page, so it reads only from the
// directories the user would expect: the server's working directory
// (usually the project), the system temp directory, and those listed in
// MCP_BROWSER_UPLOAD_DIRS. Paths are compared after resolving symlinks, so
// a link inside an allowed directory cannot reach outside it. The boundary
// is against an agent a page has talked into uploading private files; it
// does not stop a process that can write to the allowed directories (it
// could swap a file for a link after the check), since such a process can
// read those files itself.
export async function allowedUploadDirs(config) {
  const dirs = [process.cwd(), tmpdir(), ...(config.uploadDirs ?? [])];
  const resolved = await Promise.all(
    dirs.map((dir) => realpath(dir).catch(() => null)),
  );
  return Array.from(new Set(resolved.filter(Boolean)));
}

// Whether file, a real path, is inside dir, a real path.
//
// Windows compares names without their case, and a folder there may hold
// two names that differ only by it (one made case-sensitive, as WSL makes
// them). A real path is spelt as the disk spells it, whatever case it was
// asked in, so the two are compared as they are spelt as well: one that
// differs from dir only by case is another folder, or none.
export function inside(dir, file) {
  const relative = path.relative(dir, file);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative) &&
    file.startsWith(dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`)
  );
}

// The share a Windows path is on, as \\host\share in lower case, or null
// for a path on a drive. The long forms (\\?\UNC\host\share and
// \\.\UNC\host\share) are the same share; \\?\C:\ and \\.\C:\ name no host.
export function shareRoot(file) {
  const match =
    /^[\\/]{2}[?.][\\/]UNC[\\/]+([^\\/]+)[\\/]+([^\\/]+)/i.exec(file) ??
    /^[\\/]{2}(?![?.][\\/])([^\\/]+)[\\/]+([^\\/]+)/.exec(file);
  return match ? `\\\\${match[1]}\\${match[2]}`.toLowerCase() : null;
}

// One error for every path upload_file will not read, whether nothing is
// there, a folder, or a file outside the allowed directories, so an error
// says nothing about what is outside them.
const refusal = (file, allowedDirs) =>
  new Error(
    `${file} is not a file in the directories upload_file may read (the server's working directory, the temp directory, and MCP_BROWSER_UPLOAD_DIRS): ${allowedDirs.join(", ")}`,
  );

// The real paths of the files to upload; throws for a path that is not
// absolute, and gives the refusal for one that is not a regular file
// inside the allowed directories.
export async function resolveUploadPaths(
  paths,
  allowedDirs,
  { platform = process.platform, realpathFn = realpath } = {},
) {
  const resolved = [];
  for (const file of paths) {
    if (!(platform === "win32" ? path.win32 : path).isAbsolute(file)) {
      throw new Error(`Upload path must be absolute: ${file}`);
    }
    // On Windows, looking at a path on a share makes the system sign in
    // to that host. A path that starts with two slashes is looked at only
    // when it is a drive in its long form or a share an allowed directory
    // is on; any other is refused by its spelling, before anything is
    // asked of it, so a page that talks the agent into naming one reaches
    // no host. That takes in the device paths that lead to a share by
    // another name (\\?\GLOBALROOT\Device\Mup\host\share). A drive
    // letter mapped to a share, or a link to one, cannot be told from its
    // spelling and is looked at.
    if (platform === "win32" && /^[\\/]{2}/.test(file)) {
      const share = shareRoot(file);
      const onDrive = /^[\\/]{2}[?.][\\/][a-z]:[\\/]/i.test(file);
      const allowedShare =
        share !== null && allowedDirs.some((dir) => shareRoot(dir) === share);
      if (!onDrive && !allowedShare) {
        throw refusal(file, allowedDirs);
      }
    }
    const real = await realpathFn(file).catch(() => null);
    const stats = real && (await stat(real).catch(() => null));
    if (!stats?.isFile() || !allowedDirs.some((dir) => inside(dir, real))) {
      throw refusal(file, allowedDirs);
    }
    resolved.push(real);
  }
  return resolved;
}

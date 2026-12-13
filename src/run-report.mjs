import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, unlink } from "node:fs/promises";
import path from "node:path";

// The report of a run: result.json, and report.html, one file that opens
// by a double click, with no script and nothing fetched from anywhere.

export const REPORT_FILES = ["report.html", "result.json"];
// In a folder from when a run takes it until its report is whole: a
// folder that holds it is a run's that is not over, and is nobody
// else's to replace.
export const REPORT_CLAIM = ".report-in-progress";
export const REPORT_LIMITS = {
  screenshots: 40,
  screenshotBytes: 400 * 1024,
  screenshotsBytes: 16 * 1024 * 1024,
  screenshotWidth: 1280,
};

// Takes a folder for a report, and answers what it is known by from
// then on: { directory, dev, ino }. The folder is one this call makes (so
// that two runs cannot both have it), or with overwrite one that is
// there, is the user's alone and holds nothing but an earlier report,
// whose files are taken away. Never a link. Throws in the owner's words;
// the folder is the command line's, and is named.
export async function claimReportFolder(
  folder,
  { overwrite = false, platform = process.platform } = {},
) {
  const directory = path.resolve(folder);
  const refuse = (text, cause) =>
    new Error(`--report: ${directory} ${text}`, cause ? { cause } : undefined);
  let made = false;
  try {
    // Made here, and only here: one that is there already is another's.
    await mkdir(directory, { mode: 0o700 });
    made = true;
  } catch (error) {
    if (error.code !== "EEXIST") {
      throw refuse(
        error.code === "ENOENT"
          ? "cannot be made: the folder it would be in is not there"
          : `could not be made (${error.code})`,
        error,
      );
    }
  }
  const info = await lstat(directory);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw refuse("is not a folder of its own (a link, or a file)");
  }
  // An earlier report, whole: both of its files, plain ones, and nothing
  // else beside what is given. An empty folder is not one, nor a folder
  // with one file of that name: those may be another run's, or not a
  // report.
  const earlier = async (beside = []) => {
    const names = (await readdir(directory))
      .filter((name) => !beside.includes(name))
      .sort();
    if (names.includes(REPORT_CLAIM)) {
      throw refuse(
        "is being written by another run, or was left by one that did not end: remove the folder if no run is using it",
      );
    }
    if (
      names.length !== REPORT_FILES.length ||
      names.some((name, index) => name !== [...REPORT_FILES].sort()[index])
    ) {
      throw refuse(
        names.some((name) => !REPORT_FILES.includes(name))
          ? "holds other files; a report goes into a folder of its own"
          : "does not hold an earlier report (report.html and result.json), so there is nothing for --overwrite to replace",
      );
    }
    for (const name of names) {
      const each = await lstat(path.join(directory, name));
      if (!each.isFile()) {
        throw refuse(`holds ${name}, which is not a plain file`);
      }
    }
    return names;
  };
  if (!made) {
    if (!overwrite) {
      throw refuse(
        "is there already; a report goes into a folder of its own, and --overwrite replaces an earlier report",
      );
    }
    // Looked at before anything is put into it.
    await earlier();
    if (platform !== "win32") {
      if (
        typeof process.getuid === "function" &&
        info.uid !== process.getuid()
      ) {
        throw refuse("is not yours");
      }
      await chmod(directory, 0o700);
    }
  }
  // Taken: whoever asks for this folder from now on finds it in use.
  const marker = path.join(directory, REPORT_CLAIM);
  // It holds a word of this run's own: a file's number alone does not
  // tell it from a later one, since a file system gives the number of a
  // removed file to the next one made.
  const token = randomUUID();
  let mark;
  try {
    const handle = await open(marker, "wx", 0o600);
    // A marker that could not be given its word is not left behind: it
    // would keep every later run out of the folder.
    const takeBack = async () => {
      const made = mark ?? (await handle.stat().catch(() => null));
      const now = await lstat(marker).catch(() => null);
      if (made && now && now.dev === made.dev && now.ino === made.ino) {
        await unlink(marker).catch(() => {});
      }
    };
    try {
      mark = await handle.stat();
      await handle.writeFile(token);
      // What a file system would say only when the file is closed is
      // asked for here.
      await handle.sync();
    } catch (error) {
      // Told by its numbers while it is still open.
      await takeBack();
      await handle.close().catch(() => {});
      throw error;
    }
    try {
      await handle.close();
    } catch (error) {
      await takeBack();
      throw error;
    }
  } catch (error) {
    throw refuse(
      error.code === "EEXIST"
        ? "is being written by another run"
        : `could not be taken (${error.code})`,
      error,
    );
  }
  const claim = {
    directory,
    dev: info.dev,
    ino: info.ino,
    marker: { dev: mark.dev, ino: mark.ino, token },
  };
  if (!made) {
    // Looked at again now that it is this run's: what another run did
    // meanwhile is not taken away. Then the earlier report is, file by
    // file: not written over, so that a file that is also known by
    // another name is left as it was.
    try {
      // Still the folder that was looked at, with this run's marker in
      // it: one that was moved away, with another put in its place, is
      // not emptied.
      const held = async () => {
        const now = await lstat(directory);
        if (
          now.isSymbolicLink() ||
          now.dev !== info.dev ||
          now.ino !== info.ino ||
          !(await markerIsMine(claim))
        ) {
          throw refuse("was replaced while it was being taken");
        }
      };
      await held();
      for (const name of await earlier([REPORT_CLAIM])) {
        await held();
        await unlink(path.join(directory, name));
      }
    } catch (error) {
      await releaseClaim(claim);
      throw error.message.startsWith("--report:")
        ? error
        : refuse(`could not be emptied (${error.code})`, error);
    }
  }
  return claim;
}

// Lets go of a folder: of the marker this claim made, and of no other
// that has come to stand in its place.
async function releaseClaim(claim) {
  await markerIsMine(claim, { remove: true });
}

// Whether the marker in the claimed folder is the one this claim made:
// the same file by its numbers, holding this run's word. It is read
// through one open file, and the path must still name that file once it
// was read: while it is open, its number goes to no other file. remove:
// it is removed then, before the file is closed.
async function markerIsMine(claim, { remove = false } = {}) {
  const marker = path.join(claim.directory, REPORT_CLAIM);
  const { dev, ino, token } = claim.marker;
  const same = (info) => info.isFile() && info.dev === dev && info.ino === ino;
  let handle;
  try {
    // Not through a link, and not waited on where a pipe was put in its
    // place.
    handle = await open(
      marker,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
  } catch {
    return false;
  }
  try {
    const opened = await handle.stat();
    if (!same(opened) || opened.size !== token.length) {
      return false;
    }
    if ((await handle.readFile("utf8")) !== token) {
      return false;
    }
    if (!same(await lstat(marker))) {
      return false;
    }
    if (remove) {
      await unlink(marker).catch(() => {});
    }
    return true;
  } catch {
    return false;
  } finally {
    await handle.close().catch(() => {});
  }
}

const ESCAPES = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
const escapeHtml = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (character) => ESCAPES[character]);

const seconds = (ms) =>
  typeof ms === "number" ? `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s` : "";

const STYLE = `
  :root { color-scheme: light dark; }
  body { font: 15px/1.45 system-ui, sans-serif; margin: 0; padding: 24px; max-width: 1100px; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  .verdict { display: inline-block; padding: 2px 10px; border-radius: 10px; font-weight: 600; }
  .passed { background: #d7f2dd; color: #0b5a23; }
  .failed { background: #fbdcdc; color: #8a1212; }
  .skipped, .interrupted { background: #e6e6e6; color: #444; }
  dl { display: grid; grid-template-columns: max-content 1fr; gap: 2px 14px; margin: 12px 0 24px; }
  dt { color: #666; }
  dd { margin: 0; overflow-wrap: anywhere; }
  ol { list-style: none; padding: 0; margin: 0; }
  li.step { border: 1px solid #8884; border-radius: 6px; padding: 10px 12px; margin: 0 0 10px; }
  li.step.bad { background: #fbdcdc33; }
  .head { display: flex; gap: 10px; align-items: baseline; flex-wrap: wrap; }
  .name { font-weight: 600; }
  .tool, .time, .path { color: #666; font-size: 13px; }
  pre { white-space: pre-wrap; overflow-wrap: anywhere; background: #8881; padding: 8px; border-radius: 4px; margin: 8px 0 0; font-size: 13px; }
  img { max-width: 100%; border: 1px solid #8884; margin-top: 10px; display: block; }
  ul.inner { margin: 8px 0 0; padding-left: 18px; font-size: 14px; }
  .note { color: #666; font-size: 13px; margin-top: 8px; }
`;

function mark(entry) {
  return entry.skipped
    ? "skipped"
    : entry.interrupted
      ? "interrupted"
      : entry.ok
        ? "passed"
        : "failed";
}

// A step's nested steps, by where they are: [{ at, entries }].
export function nestedSteps(entry) {
  const result = entry.result;
  if (!result || typeof result !== "object") {
    return [];
  }
  if (entry.tool === "if" && Array.isArray(result.steps)) {
    const branch = typeof result.branch === "string" ? result.branch : "then";
    return [
      {
        at: /^elseIf\[\d+\]$/.test(branch) ? `${branch}.then` : branch,
        entries: result.steps,
      },
    ];
  }
  if (entry.tool === "repeat" && Array.isArray(result.runs)) {
    return result.runs.map((run, index) => ({
      at: `runs[${index}].steps`,
      entries: Array.isArray(run.steps) ? run.steps : [],
    }));
  }
  return [];
}

// The steps that failed in an entry, innermost first, each with its path.
export function failedSteps(entry, at) {
  // (One that was ended with its run did not fail: it did not finish.)
  if (entry.ok || entry.interrupted) {
    return [];
  }
  const inner = nestedSteps(entry).flatMap(({ at: where, entries }) =>
    entries.flatMap((each) =>
      failedSteps(each, `${at}.${where}[${each.index}]`),
    ),
  );
  if (inner.length > 0) {
    return inner;
  }
  return [
    {
      path: at,
      ...(entry.name !== undefined ? { name: entry.name } : {}),
      tool: entry.tool,
      ...(entry.error !== undefined ? { error: entry.error } : {}),
      ...(entry.tool === "expect" && entry.result
        ? { expected: entry.result.expected, actual: entry.result.actual }
        : {}),
    },
  ];
}

function innerList(entry) {
  const nested = nestedSteps(entry);
  if (nested.length === 0) {
    return "";
  }
  return `<ul class="inner">${nested
    .flatMap(({ at, entries }) =>
      entries.map(
        (each) =>
          `<li><span class="verdict ${mark(each)}">${mark(each)}</span> ${escapeHtml(
            each.name ?? each.tool,
          )} <span class="path">${escapeHtml(`${at}[${each.index}]`)} ${escapeHtml(each.tool)} ${seconds(each.durationMs)}</span>${innerList(each)}</li>`,
      ),
    )
    .join("")}</ul>`;
}

// The page of a report. run: { file, verdict: { reason, ok }, startedAt,
// durationMs, params, steps: [entry], shots: Map(index -> { data } |
// { left }) }. Everything that is written is escaped here.
export function reportHtml(run) {
  const steps = run.steps
    .map((entry) => {
      const at = `steps[${entry.index}]`;
      const failures = failedSteps(entry, at)
        .map(
          (failure) =>
            `<pre>${escapeHtml(failure.path)}${
              failure.name !== undefined ? ` (${escapeHtml(failure.name)})` : ""
            } ${escapeHtml(failure.tool)}\n${escapeHtml(failure.error ?? "failed")}${
              failure.expected !== undefined
                ? `\nexpected: ${escapeHtml(JSON.stringify(failure.expected))}\nactual:   ${escapeHtml(JSON.stringify(failure.actual))}`
                : ""
            }</pre>`,
        )
        .join("");
      const shot = run.shots.get(entry.index);
      const picture = shot?.data
        ? `<img alt="The page after this step" src="data:image/jpeg;base64,${shot.data}">`
        : shot?.left
          ? `<p class="note">No screenshot: ${escapeHtml(shot.left)}.</p>`
          : "";
      return `<li class="step${entry.ok ? "" : " bad"}"><div class="head"><span class="verdict ${mark(entry)}">${mark(entry)}</span><span class="name">${escapeHtml(
        entry.name ?? `${entry.index + 1} ${entry.tool}`,
      )}</span><span class="tool">${escapeHtml(entry.tool)}</span><span class="time">${seconds(entry.durationMs)}</span></div>${
        typeof entry.skipped === "string"
          ? `<p class="note">${escapeHtml(entry.skipped)}</p>`
          : ""
      }${failures}${innerList(entry)}${picture}</li>`;
    })
    .join("\n");
  const params = Object.entries(run.params)
    .map(
      ([name, value]) =>
        `<dt>${escapeHtml(name)}</dt><dd>${escapeHtml(value)}</dd>`,
    )
    .join("");
  const ok = run.verdict.ok;
  return `<!doctype html>
<html lang="en"><head>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(run.file)}: ${escapeHtml(run.verdict.reason)}</title>
<style>${STYLE}</style>
</head><body>
<h1>${escapeHtml(run.file)}</h1>
<span class="verdict ${ok ? "passed" : "failed"}">${escapeHtml(run.verdict.reason)}</span>
<dl>
<dt>Ran</dt><dd>${escapeHtml(run.startedAt)}</dd>
<dt>Took</dt><dd>${seconds(run.durationMs)}</dd>
<dt>Steps</dt><dd>${run.steps.filter((entry) => !entry.skipped && !entry.interrupted).length} of ${run.stepCount}</dd>
${params}
</dl>
${(run.notes ?? []).map((note) => `<p class="note">${escapeHtml(note)}</p>`).join("\n")}
<ol>
${steps}
</ol>
</body></html>
`;
}

// Writes both files of a report into the folder that was claimed: only
// while it is still that folder, and only as new files, so that nothing
// of another's is written over or followed. Both, or neither; and what
// is taken back is what this call made, never a file that has come to
// stand in its place.
export async function writeReport(claim, run) {
  const { directory } = claim;
  const stillClaimed = async () => {
    const info = await lstat(directory);
    if (
      info.isSymbolicLink() ||
      !info.isDirectory() ||
      info.dev !== claim.dev ||
      info.ino !== claim.ino
    ) {
      throw Object.assign(new Error("the report folder was replaced"), {
        code: "replaced",
      });
    }
  };
  await stillClaimed();
  const json = JSON.stringify(
    {
      file: run.file,
      verdict: run.verdict,
      startedAt: run.startedAt,
      durationMs: run.durationMs,
      params: run.params,
      // The steps that ran their course, as the last line counts them:
      // the batch's own count below also has one that was interrupted.
      ranSteps: run.steps.filter(
        (entry) => !entry.skipped && !entry.interrupted,
      ).length,
      ...(run.partial ? { partial: true } : {}),
      result: run.result,
    },
    null,
    2,
  );
  const files = [
    ["result.json", `${json}\n`],
    ["report.html", reportHtml(run)],
  ];
  // Each file is kept open until both are in the folder that was
  // claimed: one that is to be taken back is emptied through what was
  // opened, wherever its folder has been moved to since.
  const written = [];
  let whole = false;
  try {
    for (const [name, text] of files) {
      await stillClaimed();
      const file = path.join(directory, name);
      // New, or not at all: never through a link, never over a file.
      const handle = await open(file, "wx", 0o600);
      const made = await handle.stat();
      written.push({ file, handle, dev: made.dev, ino: made.ino });
      await handle.writeFile(text);
    }
    await stillClaimed();
    whole = true;
  } finally {
    for (const { file, handle, dev, ino } of written) {
      if (!whole) {
        await handle.truncate(0).catch(() => {});
      }
      // Looked for while it is still open: a file system gives the
      // number of a file that is gone to the next one made.
      if (!whole) {
        const now = await lstat(file).catch(() => null);
        if (now && now.dev === dev && now.ino === ino) {
          await unlink(file).catch(() => {});
        }
      }
      await handle.close().catch(() => {});
    }
    // The folder is the run's no longer, whole or not.
    await releaseClaim(claim);
  }
  return path.join(directory, "report.html");
}

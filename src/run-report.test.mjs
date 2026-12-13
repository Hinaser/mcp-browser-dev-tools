import test from "node:test";

import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  REPORT_CLAIM,
  claimReportFolder,
  failedSteps,
  reportHtml,
  writeReport,
} from "./run-report.mjs";

const RUN = {
  file: "orders",
  verdict: { reason: "passed", ok: true, exit: 0 },
  startedAt: "2026-12-13T00:00:00.000Z",
  durationMs: 1200,
  params: { id: "42" },
  steps: [{ index: 0, tool: "get_page_state", ok: true, durationMs: 3 }],
  stepCount: 1,
  shots: new Map(),
  notes: [],
  result: { ok: true, steps: [] },
};

async function workDir(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "run-report-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("a report folder is one run's from the claim until its report is whole", async (t) => {
  const work = await workDir(t);
  const folder = path.join(work, "out");
  const claim = await claimReportFolder(folder);
  assert.deepEqual(await readdir(folder), [REPORT_CLAIM]);
  // Nobody else has it meanwhile, with or without --overwrite.
  await assert.rejects(claimReportFolder(folder), /is there already/);
  await assert.rejects(
    claimReportFolder(folder, { overwrite: true }),
    /is being written by another run/,
  );
  const file = await writeReport(claim, RUN);
  assert.equal(file, path.join(folder, "report.html"));
  assert.deepEqual((await readdir(folder)).sort(), [
    "report.html",
    "result.json",
  ]);
  const json = JSON.parse(
    await readFile(path.join(folder, "result.json"), "utf8"),
  );
  assert.equal(json.ranSteps, 1);

  // An earlier report, whole, is replaced; and while the new one is
  // being written, both names being there again does not make it
  // another's to take.
  const again = await claimReportFolder(folder, { overwrite: true });
  assert.deepEqual(await readdir(folder), [REPORT_CLAIM]);
  await writeFile(path.join(folder, "result.json"), "{}");
  await writeFile(path.join(folder, "report.html"), "<p>half");
  await assert.rejects(
    claimReportFolder(folder, { overwrite: true }),
    /is being written by another run/,
  );
  // (Those two were not this run's: it writes new files or none.)
  await assert.rejects(writeReport(again, RUN), { code: "EEXIST" });
  assert.equal(await readFile(path.join(folder, "result.json"), "utf8"), "{}");
  assert.equal((await readdir(folder)).includes(REPORT_CLAIM), false);

  // Not a folder that is there and holds no report, nor one in a folder
  // that is not there.
  const empty = path.join(work, "empty");
  await mkdir(empty);
  await assert.rejects(
    claimReportFolder(empty, { overwrite: true }),
    /does not hold an earlier report/,
  );
  await assert.rejects(
    claimReportFolder(path.join(work, "no", "such")),
    /the folder it would be in is not there/,
  );
});

test("a folder that was replaced under a run gets neither file", async (t) => {
  const work = await workDir(t);
  const folder = path.join(work, "out");
  const claim = await claimReportFolder(folder);
  // The folder is moved, and another stands in its place.
  const moved = path.join(work, "moved");
  await rename(folder, moved);
  await mkdir(folder);
  await assert.rejects(writeReport(claim, RUN), { code: "replaced" });
  assert.deepEqual(await readdir(folder), []);
  assert.deepEqual(await readdir(moved), [REPORT_CLAIM]);
  // Nor is a link in its place followed.
  await rm(folder, { recursive: true });
  // (A junction on Windows, which any account may make.)
  await symlink(moved, folder, "junction");
  await assert.rejects(writeReport(claim, RUN), { code: "replaced" });
  assert.deepEqual(await readdir(moved), [REPORT_CLAIM]);
});

test("a run lets go of its own marker, and of no other that has come to stand in its place", async (t) => {
  const work = await workDir(t);
  const folder = path.join(work, "out");
  const claim = await claimReportFolder(folder);
  // Another run's marker stands where this run's was.
  const marker = path.join(folder, REPORT_CLAIM);
  await rm(marker);
  await writeFile(marker, "another run's");
  await writeReport(claim, RUN);
  assert.equal(await readFile(marker, "utf8"), "another run's");
  assert.deepEqual((await readdir(folder)).sort(), [
    REPORT_CLAIM,
    "report.html",
    "result.json",
  ]);

  // And a claim that is refused once the folder is this run's (what it
  // held changed meanwhile) leaves nothing of its own behind, and takes
  // nothing away.
  const other = path.join(work, "other");
  await mkdir(other);
  await writeFile(path.join(other, "report.html"), "old");
  await mkdir(path.join(other, "result.json"));
  await assert.rejects(
    claimReportFolder(other, { overwrite: true }),
    /holds result\.json, which is not a plain file/,
  );
  assert.deepEqual((await readdir(other)).sort(), [
    "report.html",
    "result.json",
  ]);
  assert.equal(await readFile(path.join(other, "report.html"), "utf8"), "old");
});

test("the page of a report escapes what it is given, and counts the steps that ran their course", () => {
  const html = reportHtml({
    ...RUN,
    file: "<orders>",
    params: { "id<": '"42" & more' },
    steps: [
      { index: 0, name: "<b>one</b>", tool: "click", ok: true, durationMs: 5 },
      {
        index: 1,
        tool: "sleep",
        ok: true,
        interrupted: true,
        durationMs: 5,
      },
      {
        index: 2,
        tool: "get_page_state",
        ok: true,
        skipped: "goal x was reached",
        durationMs: 0,
      },
    ],
    stepCount: 3,
    notes: ["The handler <close> stopped the batch."],
  });
  assert.match(html, /&lt;orders&gt;/);
  assert.match(html, /&lt;b&gt;one&lt;\/b&gt;/);
  assert.match(html, /&quot;42&quot; &amp; more/);
  assert.match(html, /The handler &lt;close&gt; stopped the batch\./);
  assert.doesNotMatch(html, /<b>one|<orders>|<close>/);
  assert.match(html, /<dt>Steps<\/dt><dd>1 of 3<\/dd>/);
  assert.match(html, /class="verdict interrupted">interrupted</);
});

test("a failure is told by the path of the step that failed, innermost first", () => {
  const failing = {
    index: 2,
    tool: "if",
    ok: false,
    result: {
      branch: "elseIf[1]",
      steps: [
        { index: 0, tool: "click", ok: true },
        {
          index: 1,
          tool: "repeat",
          ok: false,
          result: {
            runs: [
              { pass: 1, steps: [{ index: 0, tool: "click", ok: true }] },
              {
                pass: 2,
                steps: [
                  {
                    index: 0,
                    name: "the total",
                    tool: "expect",
                    ok: false,
                    error: "expected 1; it was 2",
                    result: { expected: { count: 1 }, actual: { count: 2 } },
                  },
                ],
              },
            ],
          },
        },
      ],
    },
  };
  assert.deepEqual(failedSteps(failing, "steps[2]"), [
    {
      path: "steps[2].elseIf[1].then[1].runs[1].steps[0]",
      name: "the total",
      tool: "expect",
      error: "expected 1; it was 2",
      expected: { count: 1 },
      actual: { count: 2 },
    },
  ]);
  assert.deepEqual(
    failedSteps({ index: 0, tool: "click", ok: true }, "steps[0]"),
    [],
  );
  // A step that was ended with its run did not fail: it did not finish.
  assert.deepEqual(
    failedSteps(
      {
        index: 1,
        tool: "expect",
        ok: false,
        interrupted: true,
        error: "stopped",
      },
      "steps[1]",
    ),
    [],
  );
  assert.deepEqual(
    failedSteps(
      {
        index: 4,
        tool: "if",
        ok: false,
        error: "the condition could not be read",
      },
      "steps[4]",
    ),
    [
      {
        path: "steps[4]",
        tool: "if",
        error: "the condition could not be read",
      },
    ],
  );
});

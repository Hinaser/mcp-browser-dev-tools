import os from "node:os";
import path from "node:path";

import { createBrowserAdapter } from "./browser-adapter.mjs";
import {
  CDP_BASE_URL_SCHEME_MESSAGE,
  EndpointSettingError,
  isCdpEndpointUrl,
  isWebSocketUrl,
  loadConfig,
} from "./config.mjs";
import { validateValue } from "./json-schema.mjs";
import { McpBrowserDevToolsServer } from "./mcp-server.mjs";
import {
  REPORT_LIMITS,
  claimReportFolder,
  failedSteps,
  nestedSteps,
  writeReport,
} from "./run-report.mjs";
import { runStepsInputSchema } from "./run-steps.mjs";
import {
  STEPS_FILE_BYTES,
  bindParams,
  fillStepsFile,
  insideOrigins,
  parseStepsFile,
} from "./steps-file.mjs";
import { defaultOnSignal, lineWriter } from "./watch-command.mjs";
import {
  homeWatchFile,
  isHomeWatchName,
  listHomeWatches,
  readFileBytes,
  watchHomeRoot,
} from "./watch-home.mjs";

// The run command: the steps of a file, run in a tab of its own, with a
// line for each step and an exit code that says how it went.

const PACKAGE_NAME = "mcp-browser-dev-tools";

export const RUN_LIMITS = {
  timeoutMs: 5 * 60_000,
  maxTimeoutMs: 60 * 60_000,
  openTabMs: 15_000,
  // How long one asking of a browser that is reached by its WebSocket may
  // take: longer than the connection itself waits for the browser.
  connectMs: 30_000,
  loadMs: 30_000,
  // How long a step that is under way is waited for once the run is to
  // end, and how long the tab may take to close.
  endMs: 5000,
  closeMs: 5000,
  flushMs: 10_000,
  // How often the tab is looked for while a step runs.
  tabEveryMs: 500,
  resultLineBytes: 256 * 1024,
};

export const RUN_EXIT = {
  passed: 0,
  failed: 2,
  "left-origins": 2,
  timeout: 124,
  stopped: 130,
  tab: 1,
  error: 1,
};

const OPTIONS = [
  "param",
  "timeout",
  "report",
  "overwrite",
  "results",
  "keep-tab",
  "check",
  "verbose",
];
const FLAGS = ["overwrite", "results", "keep-tab", "check", "verbose"];

export function runUsage() {
  return [
    "Run the steps of a file in a tab of its own, with no agent:",
    `  ${PACKAGE_NAME} run <file or name> [--param name=value]... [--timeout 5m]`,
    "      [--report <folder> [--overwrite]] [--results] [--keep-tab] [--check] [--verbose]",
    `  ${PACKAGE_NAME} run ls`,
    "",
    "A steps file is a run_steps batch that is kept:",
    "",
    "  {",
    '    "url": "https://shop.example/orders/${id}",',
    '    "params": { "id": { "match": "[0-9]{1,10}" } },',
    '    "steps": [',
    '      { "name": "the order is shown", "tool": "expect",',
    '        "arguments": { "selector": "h1", "textIncludes": "${id}" } },',
    '      { "name": "save", "tool": "click", "arguments": { "selector": "text=Save" } }',
    "    ]",
    "  }",
    "",
    "A word that can be a name is steps/<name>.json in the home folder",
    "(~/.mcp-browser-dev-tools/steps); anything else is a path. A parameter",
    "may stand in url and in a step's arguments, not in a selector or an",
    "expression, and its value is not a secret: it is shown. The run is",
    'held to the origin of url and those listed in "origins".',
    "",
    "It prints one JSON line for each top-level step and a last line with",
    "the verdict, and exits 0 when every step passed, 2 when one failed,",
    "124 at --timeout, 130 when stopped, and 1 when it could not run or its",
    "tab went. --report writes report.html and result.json into a folder of",
    "its own, with a screenshot after each named step. --check reads and",
    "checks the file without opening a tab.",
    "",
  ].join("\n");
}

// What is wrong with the file or the command line: said in full, since
// both are the owner's own.
class OwnersError extends Error {}

// The run was told to end while it was starting.
class Stopped extends Error {}

function bounded(work, ms, what) {
  let timer;
  return Promise.race([
    work,
    new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(what)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

// Seconds, or a number with s, m or h, as milliseconds.
function duration(value, maxMs) {
  const match =
    typeof value === "string" ? /^(\d{1,9})(s|m|h)?$/.exec(value.trim()) : null;
  const ms = match
    ? Number(match[1]) * { s: 1000, m: 60_000, h: 3_600_000 }[match[2] ?? "s"]
    : NaN;
  if (!(ms >= 1000 && ms <= maxMs)) {
    throw new OwnersError(
      `--timeout takes seconds, or a number with s, m or h, such as 90 or 5m, at most ${maxMs / 3_600_000}h`,
    );
  }
  return ms;
}

// The file a word names, with the name it is shown by.
async function findFile(word, { env, homeDirectory, platform }) {
  if (isHomeWatchName(word)) {
    let root;
    let file;
    try {
      root = watchHomeRoot({ env, home: homeDirectory, platform });
      file = await homeWatchFile({
        root,
        name: word,
        platform,
        folder: "steps",
      });
    } catch (error) {
      throw new OwnersError(
        `the home folder cannot be used (${error.message})`,
        { cause: error },
      );
    }
    if (!file) {
      throw new OwnersError(
        `no steps file is named ${word}: it would be ${path.join(root, "steps", `${word}.json`)}. A file elsewhere is given by its path (./${word})`,
      );
    }
    return { file, name: word };
  }
  return {
    file: path.resolve(word),
    name: path.basename(word).replace(/\.json$/i, "") || "steps",
  };
}

async function readFile(file) {
  let bytes;
  try {
    bytes = await readFileBytes(file, STEPS_FILE_BYTES);
  } catch (error) {
    throw new OwnersError(
      error.tooLarge
        ? `the steps file is larger than ${STEPS_FILE_BYTES / 1024} KB`
        : `the steps file could not be read (${error.code})`,
      { cause: error },
    );
  }
  try {
    return parseStepsFile(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
  } catch (error) {
    throw new OwnersError(
      error instanceof TypeError
        ? "the steps file is not UTF-8 text"
        : error.message,
      { cause: error },
    );
  }
}

// --param name=value, each name once.
function givenParams(values) {
  const given = {};
  for (const each of values.param ?? []) {
    const at = typeof each === "string" ? each.indexOf("=") : -1;
    if (at < 1) {
      throw new OwnersError("--param takes name=value");
    }
    const name = each.slice(0, at);
    if (Object.hasOwn(given, name)) {
      throw new OwnersError(`--param ${name} is given twice`);
    }
    given[name] = each.slice(at + 1);
  }
  return given;
}

// Marks a step that ended once its run was to end, and inside it the
// step that was under way then: the last of its last list, where that
// one did not pass. What finished before keeps what it says.
function markInterrupted(entry) {
  entry.interrupted = true;
  const last = nestedSteps(entry).at(-1)?.entries.at(-1);
  if (last && !last.ok && !last.skipped) {
    markInterrupted(last);
  }
}

// The line of a top-level step.
function stepLine(entry, { results }) {
  const failed = failedSteps(entry, `steps[${entry.index}]`);
  return {
    type: "step",
    index: entry.index,
    ...(entry.name !== undefined ? { name: entry.name } : {}),
    tool: entry.tool,
    ok: entry.ok,
    durationMs: entry.durationMs,
    ...(typeof entry.skipped === "string" ? { skipped: entry.skipped } : {}),
    ...(failed.length > 0 ? { failed } : {}),
    ...(entry.interrupted ? { interrupted: true } : {}),
    ...(results && entry.result !== undefined
      ? Buffer.byteLength(JSON.stringify(entry.result)) <=
        RUN_LIMITS.resultLineBytes
        ? { result: entry.result }
        : { resultLeftOut: true }
      : {}),
  };
}

// Runs the command and resolves with its exit code, once its tab is
// closed and its last line was taken or given up on.
export async function runRunCommand({
  positional = [],
  options = {},
  repeated = [],
  values = {},
  env = process.env,
  output = process.stdout,
  errorOutput = process.stderr,
  createAdapter = createBrowserAdapter,
  onSignal = defaultOnSignal,
  limits = {},
  platform = process.platform,
  homeDirectory = os.homedir(),
} = {}) {
  const limit = { ...RUN_LIMITS, ...limits };
  const verbose = options.verbose === true;
  const notice = (text) => {
    try {
      errorOutput.write(`${text}\n`);
    } catch {
      // Nobody to tell.
    }
  };
  const writer = lineWriter(output, () => {});
  const finish = async (code) => {
    await writer.flushed(limit.flushMs);
    writer.release();
    return code;
  };
  // What could not be started, or could not go on: in full where it is
  // about the file or the command line, and otherwise only with
  // --verbose, since it can quote a page.
  const failedToRun = (error) => {
    notice(
      error instanceof OwnersError || verbose
        ? `run: ${error.message}`
        : "run: it could not start, or could not go on. Run it with --verbose for the reason, which can quote the page",
    );
    writer.write({ type: "ended", ok: false, reason: "error", exit: 1 });
    return finish(RUN_EXIT.error);
  };

  let plan;
  try {
    for (const name of Object.keys(options)) {
      if (!OPTIONS.includes(name)) {
        throw new OwnersError(
          `run does not take --${name}. ${PACKAGE_NAME} run --help describes it`,
        );
      }
    }
    const [twice] = repeated.filter((name) => name !== "param");
    if (twice) {
      throw new OwnersError(`--${twice} is given more than once`);
    }
    for (const flag of FLAGS) {
      if (options[flag] !== undefined && options[flag] !== true) {
        throw new OwnersError(
          `--${flag} takes no value: put the file before the options, or write --${flag} last`,
        );
      }
    }
    if (positional.length !== 1) {
      throw new OwnersError(
        `give one steps file, or the name of one in the home folder: ${PACKAGE_NAME} run <file or name> [--param name=value]..., or run ls. run --help describes the file`,
      );
    }
    if (positional[0] === "ls") {
      return await finish(
        await listFiles({ env, homeDirectory, platform, writer }),
      );
    }
    if (options.overwrite && options.report === undefined) {
      throw new OwnersError("--overwrite goes with --report");
    }
    if (options.report !== undefined && typeof options.report !== "string") {
      throw new OwnersError("--report takes a folder");
    }
    const timeoutMs =
      options.timeout === undefined
        ? limit.timeoutMs
        : duration(options.timeout, limit.maxTimeoutMs);
    const { file, name } = await findFile(positional[0], {
      env,
      homeDirectory,
      platform,
    });
    const steps = await readFile(file);
    const given = givenParams(values);
    // A check without values looks at the file alone.
    const bind =
      !options.check ||
      Object.keys(given).length > 0 ||
      // (Or where the file's own defaults are all a run needs: those are
      // checked as a run would use them.)
      Object.values(steps.params).every((spec) => spec.default !== null);
    let params = null;
    let filled = null;
    try {
      if (bind) {
        params = bindParams(steps, given);
        filled = fillStepsFile(steps, params);
      }
    } catch (error) {
      throw new OwnersError(error.message, { cause: error });
    }
    plan = { file, name, steps, params, filled, timeoutMs };
  } catch (error) {
    return failedToRun(error);
  }

  // The browser's side, and the tools the steps run through. The server
  // is not started: nothing reads its input or writes its output.
  let adapter = null;
  let server;
  // Whether the browser is reached by the address of its own WebSocket.
  let byWebSocket;
  try {
    const family = (env.MCP_BROWSER_FAMILY ?? "").trim().toLowerCase();
    if (!["", "auto", "chromium", "edge"].includes(family)) {
      throw new OwnersError(
        family === "firefox"
          ? "run needs Chrome or Edge: Firefox takes one automation session, and an agent's server may hold it"
          : "MCP_BROWSER_FAMILY must be chromium or edge for run",
      );
    }
    const { FIREFOX_BIDI_WS_URL: unused, ...rest } = env;
    void unused;
    // What is wrong with where the browser is is said in full: those
    // messages are fixed text. Another setting's may quote its value.
    let config;
    try {
      config = loadConfig({
        ...rest,
        MCP_BROWSER_FAMILY: family === "edge" ? "edge" : "chromium",
      });
    } catch (error) {
      throw error instanceof EndpointSettingError
        ? new OwnersError(error.message)
        : error;
    }
    byWebSocket = isWebSocketUrl(config.cdpBaseUrl);
    adapter = createAdapter(config);
    server = new McpBrowserDevToolsServer({ config, browserAdapter: adapter });
    // Everything that can be checked without a page, as run_steps checks
    // it: with the parameters filled in, or as written for a check
    // without values.
    const batch = {
      steps: (plan.filled ?? plan.steps).steps,
      ...(plan.steps.handlers ? { handlers: plan.steps.handlers } : {}),
      ...(plan.steps.continueOnError ? { continueOnError: true } : {}),
    };
    plan.batch = batch;
    try {
      validateValue(
        "the steps file",
        { sessionId: "session-of-the-run", ...batch },
        runStepsInputSchema(),
      );
      server.stepRunner.checkSteps({
        sessionId: "session-of-the-run",
        ...batch,
      });
      if (plan.steps.viewport !== null) {
        const tool = server.stepToolMap.get("set_viewport");
        const args = {
          ...plan.steps.viewport,
          sessionId: "session-of-the-run",
        };
        validateValue("viewport", args, tool.definition.inputSchema);
        tool.validate?.(args);
      }
    } catch (error) {
      throw new OwnersError(
        error.message.replaceAll("arguments.steps", "steps"),
        { cause: error },
      );
    }
    if (options.check) {
      writer.write({
        type: "checked",
        file: plan.name,
        steps: plan.steps.steps.length,
        params: Object.entries(plan.steps.params).map(([name, spec]) => ({
          name,
          ...(spec.description ? { description: spec.description } : {}),
          required: spec.default === null,
        })),
      });
      await adapter.closeAll?.().catch(() => {});
      return await finish(0);
    }
    // From here the browser is asked.
    if (!isCdpEndpointUrl(config.cdpBaseUrl)) {
      throw new OwnersError(CDP_BASE_URL_SCHEME_MESSAGE);
    }
    if (options.report !== undefined) {
      try {
        plan.report = await claimReportFolder(options.report, {
          overwrite: options.overwrite === true,
          platform,
        });
      } catch (error) {
        throw new OwnersError(error.message, { cause: error });
      }
    }
  } catch (error) {
    await adapter?.closeAll?.().catch(() => {});
    return failedToRun(error);
  }

  // From here on there is a verdict. What ends the run from outside
  // comes first: the time, a signal, a tab that went, a page outside the
  // origins. Else it is the batch's own.
  const controller = new AbortController();
  let verdict = null;
  const settle = (reason) => {
    verdict ??= reason;
    controller.abort();
  };
  const startedAt = Date.now();
  const timer = setTimeout(() => settle("timeout"), plan.timeoutMs);
  // Listened for to the end: a signal while the tab is closed and the
  // report written must not take the last line with it.
  const stopSignals = onSignal(() => settle("stopped"));
  let targetId = null;
  let sessionId = null;
  let tabTimer = null;
  const tabThere = () => {
    try {
      return adapter
        .listSessions()
        .some((session) => session.sessionId === sessionId);
    } catch {
      return false;
    }
  };
  const origins = plan.steps.origins;
  // Whether the tab is on a page of the run's origins, by what the
  // browser says; settles the verdict where it is not.
  const inside = async () => {
    if (verdict !== null) {
      return false;
    }
    if (!tabThere()) {
      settle("tab");
      return false;
    }
    const address = await Promise.resolve()
      .then(() => adapter.tabAddress(sessionId))
      .catch(() => null);
    if (verdict === null && !insideOrigins(String(address ?? ""), origins)) {
      settle(tabThere() ? "left-origins" : "tab");
    }
    return verdict === null;
  };
  const shots = new Map();
  let shotCount = 0;
  let shotBytes = 0;
  const seen = [];
  // Set once the batch is over or was given up on: a step that ends
  // after that adds no line and no entry.
  let frozen = false;
  const takeShot = async (entry) => {
    if (shotCount >= REPORT_LIMITS.screenshots) {
      shots.set(entry.index, { left: "the report has its 40 already" });
      return;
    }
    try {
      const shot = await bounded(
        Promise.resolve().then(() =>
          adapter.takeScreenshot(sessionId, "jpeg", {}),
        ),
        limit.endMs,
        "the screenshot took too long",
      );
      const data = typeof shot?.data === "string" ? shot.data : null;
      if (data === null || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) {
        shots.set(entry.index, { left: "it could not be taken" });
      } else if (
        data.length > REPORT_LIMITS.screenshotBytes ||
        shotBytes + data.length > REPORT_LIMITS.screenshotsBytes
      ) {
        shots.set(entry.index, { left: "it is larger than a report holds" });
      } else {
        shotCount += 1;
        shotBytes += data.length;
        shots.set(entry.index, { data });
      }
    } catch {
      shots.set(entry.index, { left: "it could not be taken" });
    }
  };

  let result = null;
  let failure = null;
  // A tab that opens after the run gave up on it is closed too.
  let lateTab = null;
  try {
    const call = (tool, args) =>
      server.stepToolMap.get(tool).handler({ ...args, sessionId }, {});
    // Each part of the start is begun only while the run is still on.
    // (And given up on as soon as it is not: what was begun is not
    // waited for to its own limit.)
    const phase = async (work, ms, what) => {
      if (verdict !== null) {
        throw new Stopped();
      }
      let onAbort;
      try {
        return await Promise.race([
          bounded(Promise.resolve().then(work), ms, what),
          new Promise((resolve, reject) => {
            onAbort = () => reject(new Stopped());
            controller.signal.addEventListener("abort", onAbort, {
              once: true,
            });
          }),
        ]);
      } finally {
        controller.signal.removeEventListener("abort", onAbort);
      }
    };
    // A browser reached by its own WebSocket may ask its person about
    // the connection. Whoever started the run is there to answer, so the
    // browser is waited for, for as long as the run may take: it is the
    // same connection all the while, and the person is asked once. What
    // is said of the connection is fixed text, with no address in it and
    // nothing of a page, so it is said without --verbose.
    if (byWebSocket) {
      const ask = () =>
        phase(
          () => adapter.getBrowserStatus(),
          limit.connectMs,
          "the browser did not answer",
        );
      let status = await ask();
      if (status?.waiting) {
        notice(
          "run: the browser has not answered the connection yet. If Chrome asks whether to allow remote debugging, allow it there",
        );
        while (status?.waiting) {
          status = await ask();
        }
      }
      if (!status?.available) {
        throw new OwnersError(
          typeof status?.error === "string"
            ? status.error
            : "the browser did not answer",
        );
      }
    }
    const opening = Promise.resolve().then(() =>
      adapter.createTab("about:blank", { background: true }),
    );
    let tab;
    try {
      tab = await phase(() => opening, limit.openTabMs, "the tab did not open");
    } catch (error) {
      // Whether it opened after all, and was closed: "none", "closed"
      // or "open".
      lateTab = opening.then(
        (opened) =>
          Promise.resolve()
            .then(() => adapter.closeTarget(opened.targetId))
            .then(
              () => "closed",
              () => "open",
            ),
        () => "none",
      );
      throw error;
    }
    targetId = tab.targetId;
    const session = await phase(
      () => adapter.attachToTarget(targetId),
      limit.openTabMs,
      "the tab could not be attached",
    );
    sessionId = session.sessionId;
    // Input reaches a tab that is not in front only where the browser
    // treats it as focused.
    const agreed = await phase(
      () => adapter.treatAsFocused(sessionId),
      limit.openTabMs,
      "the browser did not say whether it can act on a background tab",
    );
    if (agreed === false) {
      throw new OwnersError(
        "this browser cannot act on a tab in the background; run needs Chrome or Edge",
      );
    }
    if (plan.steps.viewport !== null) {
      await phase(
        () => call("set_viewport", plan.steps.viewport),
        limit.openTabMs,
        "the viewport could not be set",
      );
    }
    await phase(
      () => call("navigate", { url: plan.filled.url }),
      limit.loadMs,
      "the page did not load in time",
    );
    if (verdict !== null) {
      throw new Stopped();
    }
    writer.write({
      type: "started",
      file: plan.name,
      steps: plan.filled.steps.length,
    });
    // The tab, looked for while steps run: one that is closed under a
    // step is not a pass.
    tabTimer = setInterval(() => {
      if (!tabThere()) {
        settle("tab");
      }
    }, limit.tabEveryMs);

    // Where the load ended: a redirect out of the origins is not read,
    // by a handler either.
    if (await inside()) {
      // Before each step, and where no step is (before the handlers'
      // first look, after the last step): the tab must be on the run's
      // origins.
      const beforeStep = async () => ((await inside()) ? null : verdict);
      const afterStep = async (entry) => {
        if (frozen) {
          return;
        }
        // A step that ended once the run was to end did not run its
        // course, whatever it says.
        if (verdict !== null && !entry.skipped) {
          markInterrupted(entry);
        }
        seen.push(entry);
        writer.write(stepLine(entry, { results: options.results === true }));
        // Nothing is captured of a page outside the origins: where the
        // step left the tab is asked first.
        if (
          plan.report &&
          !entry.skipped &&
          (entry.name !== undefined || !entry.ok) &&
          (await inside()) &&
          !frozen
        ) {
          await takeShot(entry);
        }
      };
      const running = server.stepRunner.runSteps(
        { sessionId, ...plan.batch },
        {
          signal: controller.signal,
          beforeStep,
          afterStep,
          endWhenAborted: true,
        },
      );
      running.catch(() => {});
      // A step that is under way when the run is to end is waited for
      // a little, and then left.
      let grace;
      const ended = new Promise((resolve) => {
        controller.signal.addEventListener(
          "abort",
          () => {
            grace = setTimeout(() => resolve(null), limit.endMs);
          },
          { once: true },
        );
      });
      const outcome = await Promise.race([running, ended]);
      clearTimeout(grace);
      frozen = true;
      result = outcome?.value ?? null;
    }
  } catch (error) {
    if (!(error instanceof Stopped)) {
      failure = error;
    }
  }
  frozen = true;
  clearTimeout(timer);
  clearInterval(tabTimer);

  // The verdict: what ended the run from outside, else what went wrong,
  // else the batch's own, in which a handler that failed or stopped it
  // counts. A tab that went under a step fails that step, and is still a
  // tab that went.
  if (verdict === null && sessionId !== null && !tabThere()) {
    verdict = "tab";
  }
  if (verdict === null && failure !== null) {
    verdict = "error";
  }
  if (verdict === null) {
    verdict =
      result !== null &&
      result.ok === true &&
      !(result.handlerFaults?.length > 0) &&
      result.stoppedByHandler === undefined
        ? "passed"
        : "failed";
  }
  if (failure !== null) {
    notice(
      failure instanceof OwnersError || verbose
        ? `run: ${failure.message}`
        : "run: it could not start, or could not go on. Run it with --verbose for the reason, which can quote the page",
    );
  }
  let exit = RUN_EXIT[verdict];

  // The tab it opened is closed, unless a step failed and it was asked
  // to be kept.
  if (targetId !== null && !(options["keep-tab"] && verdict === "failed")) {
    const closed = await bounded(
      Promise.resolve().then(() => adapter.closeTarget(targetId)),
      limit.closeMs,
      "the tab did not close",
    ).then(
      () => true,
      () => false,
    );
    if (!closed && verdict !== "tab") {
      notice("run: its tab could not be closed, and may be left open");
    }
  }
  if (lateTab !== null) {
    const late = await Promise.race([
      lateTab,
      new Promise((resolve) =>
        setTimeout(() => resolve("pending"), limit.closeMs),
      ),
    ]);
    if (late === "open") {
      notice("run: its tab could not be closed, and may be left open");
    } else if (late === "pending") {
      notice(
        "run: a tab it asked for had not opened when it ended, and may be left open",
      );
    }
  }
  await bounded(
    Promise.resolve().then(() => adapter.closeAll?.()),
    limit.closeMs,
    "the browser's connection did not close",
  ).catch(() => {});

  // What the batch gave, or where it was left before it could: the
  // steps that ended, as far as they were seen.
  const steps = result?.steps ?? seen;
  const failedStep = steps
    .flatMap((entry) => failedSteps(entry, `steps[${entry.index}]`))
    .at(0);
  const notes = [
    ...(result?.stoppedByHandler
      ? [`The handler ${result.stoppedByHandler.name} stopped the batch.`]
      : []),
    ...(result?.handlerFaults?.length > 0
      ? [`${result.handlerFaults.length} handler fault(s): see result.json.`]
      : []),
    ...(result === null && sessionId !== null
      ? [
          "The run was ended before its batch was over: what is listed is as far as it was seen.",
        ]
      : []),
  ];
  let report;
  if (plan.report) {
    try {
      report = await writeReport(plan.report, {
        file: plan.name,
        verdict: { reason: verdict, ok: verdict === "passed", exit },
        startedAt: new Date(startedAt).toISOString(),
        durationMs: Date.now() - startedAt,
        params: plan.params,
        steps,
        stepCount: plan.filled.steps.length,
        shots,
        notes,
        partial: result === null,
        result: result ?? { steps: seen },
      });
    } catch (error) {
      report = null;
      notice(
        `run: the report could not be written (${error.code ?? "an error"})`,
      );
      // A pass that cannot show its report is not told as a pass.
      if (verdict === "passed") {
        exit = RUN_EXIT.error;
      }
    }
  }
  writer.write({
    type: "ended",
    ok: verdict === "passed" && exit === 0,
    reason: verdict,
    exit,
    ranSteps: steps.filter((entry) => !entry.skipped && !entry.interrupted)
      .length,
    ...(failedStep
      ? {
          failed: {
            path: failedStep.path,
            ...(failedStep.name !== undefined ? { name: failedStep.name } : {}),
          },
        }
      : {}),
    ...(result?.handlerFaults?.length > 0
      ? { handlerFaults: result.handlerFaults.length }
      : {}),
    ...(result?.stoppedByHandler
      ? { stoppedByHandler: result.stoppedByHandler.name }
      : {}),
    ...(report !== undefined ? { report } : {}),
  });
  const code = await finish(exit);
  stopSignals();
  return code;
}

// run ls: the steps files of the home folder, each with the parameters it
// asks for. Never a default: a file's defaults are its own.
async function listFiles({ env, homeDirectory, platform, writer }) {
  let listed;
  try {
    const root = watchHomeRoot({ env, home: homeDirectory, platform });
    listed = await listHomeWatches({ root, platform, folder: "steps" });
  } catch {
    listed = { names: [], fileOf: async () => undefined, more: false };
  }
  for (const name of listed.names) {
    const file = await listed.fileOf(name);
    let params = null;
    try {
      const steps = await readFile(file);
      params = Object.entries(steps.params).map(([each, spec]) => ({
        name: each,
        ...(spec.description ? { description: spec.description } : {}),
        required: spec.default === null,
      }));
    } catch {
      // Listed all the same, as a file that cannot be run as it is.
    }
    writer.write({
      type: "steps",
      name,
      file,
      ...(params === null ? { unreadable: true } : { params }),
    });
  }
  if (listed.more) {
    writer.write({ type: "more" });
  }
  return 0;
}

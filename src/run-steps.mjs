import { CHANGE_REPORTING_TOOLS } from "./action-changes.mjs";
import { stoppedError } from "./action-retry.mjs";
import {
  HandlerSet,
  HandlerStop,
  LeftOrigin,
  ReadingInterrupted,
  handlersProperty,
  prepareHandlers,
} from "./handlers.mjs";
import { parseFrameRef } from "./page-context.mjs";
import { validateValue } from "./json-schema.mjs";
import { checkPageCondition, normalizeWaitForOptions } from "./wait-for.mjs";
import { asImageToolResult, moveScreenshotImage } from "./tool-results.mjs";
import { conditionSchema } from "./tool-schemas.mjs";

// Resolves after ms, or at once when signal aborts or already has.
function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

export const MAX_RUN_STEPS = 50;

export const MAX_STEP_DEPTH = 4;

export const MAX_REPEAT = 10;

export const DEFAULT_REPEAT = 5;

export const MAX_SLEEP_MS = 30_000;

export const MAX_IF_TIMEOUT_MS = 30_000;

export const IF_POLL_INTERVAL_MS = 100;

export const DEFAULT_WATCH_TIMEOUT_MS = 30_000;

export const MAX_WATCH_TIMEOUT_MS = 600_000;

// How often a watch step looks at the page when nothing tells it to.
export const DEFAULT_WATCH_EVERY_MS = 1000;

// The least time between two looks, however often the page says it changed.
export const WATCH_MIN_GAP_MS = 250;
// How many looks in a row may be given up by the browser because the page
// was being replaced under them, before the wait fails with that.
export const WATCH_INTERRUPTED_LOOKS = 3;

// How long the end of a watch step waits for the page's change signal to be
// taken out, and how long past the step's own time the signal may live in
// the page when it could not be.
const WATCH_SIGNAL_STOP_MS = 1000;
const WATCH_SIGNAL_SLACK_MS = 5000;

// Most readings one handler check takes while handlers keep acting.
export const MAX_HANDLER_ROUNDS = 3;

export function sleepStepSchema() {
  return {
    type: "object",
    properties: {
      ms: {
        type: "integer",
        minimum: 0,
        maximum: MAX_SLEEP_MS,
        description: `Milliseconds to wait (at most ${MAX_SLEEP_MS}).`,
      },
    },
    required: ["ms"],
    additionalProperties: false,
  };
}

export function ifStepSchema(conditionOptions) {
  const condition = conditionSchema(conditionOptions);
  const steps = {
    type: "array",
    items: { type: "object" },
  };
  return {
    type: "object",
    properties: {
      condition,
      then: steps,
      elseIf: {
        type: "array",
        items: {
          type: "object",
          properties: { condition, then: steps },
          required: ["condition"],
          additionalProperties: false,
        },
      },
      else: steps,
      timeoutMs: {
        type: "integer",
        minimum: 0,
        maximum: MAX_IF_TIMEOUT_MS,
        description: `ms to keep checking before running else (default 0: check once; at most ${MAX_IF_TIMEOUT_MS}).`,
      },
    },
    required: ["condition"],
    additionalProperties: false,
  };
}

export function repeatStepSchema(conditionOptions) {
  return {
    type: "object",
    properties: {
      steps: {
        type: "array",
        minItems: 1,
        items: { type: "object" },
      },
      until: conditionSchema(conditionOptions),
      max: {
        type: "integer",
        minimum: 1,
        maximum: MAX_REPEAT,
        description: `Most passes to run (default ${DEFAULT_REPEAT}, at most ${MAX_REPEAT}).`,
      },
    },
    required: ["steps", "until"],
    additionalProperties: false,
  };
}

export function watchStepSchema() {
  return {
    type: "object",
    properties: {
      until: {
        type: "array",
        minItems: 1,
        items: { type: "string" },
      },
      timeoutMs: {
        type: "integer",
        minimum: 1,
        maximum: MAX_WATCH_TIMEOUT_MS,
      },
      everyMs: { type: "integer", minimum: 250, maximum: 10_000 },
    },
    required: ["until"],
    additionalProperties: false,
  };
}

// Without stepTools, the schema leaves the tool names out: the definitions
// clients see describe them in a few words, and prepareSteps still checks
// each step against the full list.
export function stepSchema(stepTools = null) {
  return {
    type: "object",
    properties: {
      tool: {
        type: "string",
        ...(stepTools
          ? { enum: ["sleep", "if", "repeat", "watch", ...stepTools] }
          : {}),
        description: "A tool that takes sessionId, or sleep, if, repeat.",
      },
      arguments: {
        type: "object",
        description: "The tool's arguments without sessionId.",
      },
    },
    required: ["tool"],
    additionalProperties: false,
  };
}

export function runStepsInputSchema() {
  return {
    type: "object",
    properties: {
      sessionId: { type: "string" },
      steps: {
        type: "array",
        minItems: 1,
        maxItems: MAX_RUN_STEPS,
        description: `At most ${MAX_RUN_STEPS}, counting nested steps.`,
        items: stepSchema(),
      },
      continueOnError: {
        type: "boolean",
        description: "Default false.",
      },
      handlers: handlersProperty(),
    },
    required: ["sessionId", "steps"],
    additionalProperties: false,
  };
}

export function observeCondition(condition, check) {
  const observed = {};
  if (check.page) {
    observed.url = check.page.url ?? null;
    observed.readyState = check.page.readyState ?? null;
  }
  if (condition.selector) {
    observed.found = Boolean(check.element?.found);
    observed.visible = check.element?.node?.visible === true;
    if (
      condition.textEquals !== null ||
      condition.textIncludes !== null ||
      condition.textExcludes !== null
    ) {
      observed.text = check.text;
    }
  }
  if (condition.expression) {
    observed.expression = check.expression;
  }
  return observed;
}

// Moves screenshot data out of a step result so the client receives it as
// image content, leaving `image` (1-based position among the images) behind.
export function extractStepImages(tool, result, images) {
  if (tool === "take_screenshot") {
    return moveScreenshotImage(result, images);
  }

  if (tool === "capture_debug_report" && result?.screenshot) {
    return {
      ...result,
      screenshot: moveScreenshotImage(result.screenshot, images),
    };
  }

  return result;
}

// Whether a prepared batch runs an action that reports its changes,
// including inside if branches and repeat bodies.
function containsChangeReportingStep(steps) {
  return steps.some(
    (step) =>
      CHANGE_REPORTING_TOOLS.has(step.tool) ||
      (step.steps && containsChangeReportingStep(step.steps)) ||
      (step.branches &&
        step.branches.some((branch) =>
          containsChangeReportingStep(branch.steps),
        )) ||
      (step.else && containsChangeReportingStep(step.else)),
  );
}

// The frame a batch acts in, when every action in it names an element of
// the same frame by a frame ref; its changes are then that frame's.
function batchFrame(steps) {
  const frames = new Set();
  const visit = (list) => {
    for (const step of list) {
      if (CHANGE_REPORTING_TOOLS.has(step.tool)) {
        frames.add(parseFrameRef(step.args?.selector)?.frameKey ?? null);
      }
      visit(step.steps ?? []);
      for (const branch of step.branches ?? []) {
        visit(branch.steps);
      }
      visit(step.else ?? []);
    }
  };
  visit(steps);
  return frames.size === 1 ? [...frames][0] : null;
}

// Steps that leave the page reacting: requests in flight, the DOM still
// changing, a transition running.
const SETTLING_TOOLS = new Set([
  ...CHANGE_REPORTING_TOOLS,
  "navigate",
  "reload",
  "scroll",
  "set_viewport",
]);

// Steps that look at the page. After a settling step, the next of these
// first waits for the page to settle, as an action outside a batch does
// before it reports its changes, so it does not see the page mid-change.
// The condition of a repeat, and of an if that checks once, wait the same
// way. Actions do not: they retry until their element is ready. Neither do
// wait_for and an if with timeoutMs, which poll for their own conditions.
const READING_TOOLS = new Set([
  "evaluate_js",
  "take_screenshot",
  "get_snapshot",
  "read_text",
  "query_elements",
  "inspect_element",
  "get_document",
  "get_page_state",
  "get_console_messages",
  "get_network_requests",
  "get_events",
  "get_har",
  "get_cookies",
  "get_storage",
  "get_performance",
  "capture_debug_report",
  "capture_session_snapshot",
  "compare_page_state",
  "compare_selector",
]);

// Most rounds of waiting for a frame and the top page in turn.
const MAX_SETTLE_ROUNDS = 3;

// Whether steps hold one that waits for the page: a reading step, or an if
// or repeat, whose condition reads. A batch without any is never watched.
function containsReadingStep(steps) {
  return steps.some(
    (step) =>
      READING_TOOLS.has(step.tool) ||
      step.tool === "if" ||
      step.tool === "repeat",
  );
}

function isNavigationStep(step) {
  return step.tool === "navigate" || step.tool === "reload";
}

// Whether a settling step leaves the page for the next reading step to
// wait on. A navigation told not to wait for the load is left alone.
function leavesPageSettling(step) {
  return (
    SETTLING_TOOLS.has(step.tool) &&
    !(
      isNavigationStep(step) &&
      ["none", "interactive"].includes(step.args?.waitUntil)
    )
  );
}

// Validates and runs run_steps batches against the server's tools.
export class StepRunner {
  constructor({
    getTools,
    browserAdapter,
    changeTracker = null,
    stepSchema,
    conditionOptions,
  }) {
    this.getTools = getTools;
    this.browserAdapter = browserAdapter;
    this.changeTracker = changeTracker;
    this.stepSchema = stepSchema;
    this.conditionOptions = conditionOptions;
  }

  prepareSteps(steps, context, pathPrefix, depth) {
    return steps.map((step, index) => {
      const stepPath = `${pathPrefix}[${index}]`;
      validateValue(stepPath, step, this.stepSchema);
      context.count += 1;
      if (context.count > MAX_RUN_STEPS) {
        throw new Error(
          `run_steps allows at most ${MAX_RUN_STEPS} steps, counting steps inside if branches and repeat bodies`,
        );
      }

      const path = `${stepPath}.arguments`;
      const stepArgs = step.arguments ?? {};
      if (step.tool === "sleep") {
        validateValue(path, stepArgs, sleepStepSchema());
        return { tool: step.tool, args: stepArgs };
      }

      if (step.tool === "watch") {
        if (!context.watch) {
          throw new Error(
            `${stepPath}: watch waits for one of run_steps' handlers to return, so it needs handlers and is not a run_tabs step`,
          );
        }
        if (depth > 0) {
          throw new Error(
            `${stepPath}: watch must be a top-level step, not inside if or repeat`,
          );
        }
        if (context.watch.step) {
          throw new Error(`${stepPath}: a batch takes one watch step`);
        }
        validateValue(path, stepArgs, watchStepSchema());
        const unknown = stepArgs.until.filter(
          (name) => !context.watch.handlers.includes(name),
        );
        if (
          unknown.length > 0 ||
          new Set(stepArgs.until).size !== stepArgs.until.length
        ) {
          throw new Error(
            `${path}.until must name handlers of this call, each once: ${context.watch.handlers.join(", ")}`,
          );
        }
        context.watch.step = {
          tool: "watch",
          until: stepArgs.until,
          timeoutMs: stepArgs.timeoutMs ?? DEFAULT_WATCH_TIMEOUT_MS,
          everyMs: stepArgs.everyMs ?? DEFAULT_WATCH_EVERY_MS,
        };
        return context.watch.step;
      }

      if (
        (step.tool === "if" || step.tool === "repeat") &&
        depth >= MAX_STEP_DEPTH
      ) {
        throw new Error(
          `${path} nests if and repeat deeper than ${MAX_STEP_DEPTH} levels`,
        );
      }

      if (step.tool === "repeat") {
        validateValue(path, stepArgs, repeatStepSchema(this.conditionOptions));
        return {
          tool: step.tool,
          max: stepArgs.max ?? DEFAULT_REPEAT,
          until: normalizeWaitForOptions(stepArgs.until, `${path}.until`),
          steps: this.prepareSteps(
            stepArgs.steps,
            context,
            `${path}.steps`,
            depth + 1,
          ),
        };
      }

      if (step.tool === "if") {
        validateValue(path, stepArgs, ifStepSchema(this.conditionOptions));
        const prepareBranch = (branch, branchPath) => ({
          condition: normalizeWaitForOptions(
            branch.condition,
            `${branchPath}.condition`,
          ),
          steps: this.prepareSteps(
            branch.then ?? [],
            context,
            `${branchPath}.then`,
            depth + 1,
          ),
        });
        return {
          tool: step.tool,
          timeoutMs: stepArgs.timeoutMs ?? 0,
          branches: [
            { name: "then", ...prepareBranch(stepArgs, path) },
            ...(stepArgs.elseIf ?? []).map((branch, branchIndex) => ({
              name: `elseIf[${branchIndex}]`,
              ...prepareBranch(branch, `${path}.elseIf[${branchIndex}]`),
            })),
          ],
          else: this.prepareSteps(
            stepArgs.else ?? [],
            context,
            `${path}.else`,
            depth + 1,
          ),
        };
      }

      if (stepArgs.sessionId !== undefined) {
        throw new Error(
          `${path}.sessionId is not allowed; run_steps passes its own sessionId`,
        );
      }

      const toolArgs = { ...stepArgs, sessionId: context.sessionId };
      const tool = this.getTools().get(step.tool);
      validateValue(path, toolArgs, tool.definition.inputSchema);
      tool.validate?.(toolArgs);
      return { tool: step.tool, args: toolArgs };
    });
  }

  // Whether the steps a context runs include one that waits for the page.
  // The caller sets context.settles from this before running them.
  readsPage(steps) {
    return Boolean(this.changeTracker) && containsReadingStep(steps);
  }

  // Watches the page, so the wait before the next reading step can tell
  // when it is quiet: the top document, and the frame the step acts in.
  // One watch covers a run of settling steps and ends with the wait; it
  // takes no snapshot. A frame is watched along with the top document,
  // since what happens in one can change the other.
  async watchPage(context, frameKey = null) {
    if (!context.settles) {
      return;
    }
    context.watches ??= new Map();
    for (const key of frameKey ? [null, frameKey] : [null]) {
      if (!context.watches.has(key)) {
        const watch = await this.changeTracker.begin(context.sessionId, key, {
          watchOnly: true,
        });
        if (watch) {
          context.watches.set(key, watch);
        }
      }
    }
  }

  // Leaves the page settling after a navigation that waited for the load:
  // the new document is watched from here, and its requests are counted
  // from since, before the navigation. run_tabs calls this for the page it
  // loads into a tab.
  async settleAfterNavigation(context, since) {
    await this.watchPage(context);
    context.settling = { endedAt: Date.now(), since };
  }

  // Waits for the page to settle when a settling step ran since the last
  // wait. Returns how long that took, or null when there was nothing to
  // wait for.
  async settlePage(context) {
    const settling = context.settling;
    if (!settling || !context.watches?.size) {
      return null;
    }
    context.settling = null;
    const startedAt = Date.now();
    const wait = (watch, since) =>
      this.changeTracker.waitUntilQuiet(watch, {
        endedAt: settling.endedAt,
        since,
        animations: true,
        signal: context.signal,
      });
    let busy = false;
    // A frame and the top page can keep changing each other, so with more
    // than one watch they are waited for in turn until a whole round finds
    // every one of them quiet already. Still waiting after the last round
    // means the page is busy.
    for (let round = 0, waited = true; waited && !busy; round += 1) {
      waited = false;
      for (const [key, watch] of Array.from(context.watches)) {
        let outcome = await wait(watch, settling.since);
        if (outcome.lost && !context.signal?.aborted) {
          // The page dropped the watch, as a document does when it is left;
          // it may be back from the back/forward cache. Watch it afresh,
          // counting requests from when the dropped watch began.
          const fresh = await this.changeTracker.begin(context.sessionId, key, {
            watchOnly: true,
          });
          await this.changeTracker.stop(watch);
          if (fresh) {
            context.watches.set(key, fresh);
            outcome = await wait(fresh, settling.since ?? watch.startedAt);
          } else {
            context.watches.delete(key);
          }
        }
        busy ||= outcome.timedOut;
        waited ||= outcome.polls > 1 && context.watches.size > 1;
      }
      if (waited && round >= MAX_SETTLE_ROUNDS) {
        busy = true;
      }
    }
    await this.stopWatching(context);
    // The signal aborts when the call is cancelled, the client goes away,
    // or run_tabs runs out of time for the tab; read nothing more.
    if (context.signal?.aborted) {
      throw stoppedError(context.signal);
    }
    return {
      settledMs: Date.now() - startedAt,
      ...(busy ? { settled: false } : {}),
    };
  }

  // Ends the watches of a context: after a wait, before a navigation, and
  // when its steps are done.
  async stopWatching(context) {
    const watches = Array.from(context.watches?.values() ?? []);
    context.watches?.clear();
    await Promise.all(watches.map((watch) => this.changeTracker.stop(watch)));
  }

  // Lets the batch's handlers react to what has appeared on the page. It
  // runs where a step waits anyway: before each tool step, each time an
  // action finds its element missing or covered, and between the polls of a
  // wait_for and of an if with timeoutMs. Returns whether a handler acted;
  // throws HandlerStop when one returns.
  async checkHandlers(context) {
    if (!context.handlers || context.signal?.aborted) {
      return false;
    }
    // Closing one overlay can uncover another, so look again after acting.
    let acted = false;
    for (let round = 0; round < MAX_HANDLER_ROUNDS; round += 1) {
      if (!(await context.handlers.check())) {
        break;
      }
      acted = true;
    }
    if (acted && context.settles) {
      // What the handler did leaves the page reacting, as an action does.
      await this.watchPage(context);
      context.settling = { ...context.settling, endedAt: Date.now() };
    }
    return acted;
  }

  // settle is false for an if that polls with timeoutMs: like wait_for, it
  // watches for its condition from the start, and a wait for the page
  // first could let a state it is looking for come and go unseen.
  // With handlers, they are checked after that wait, so that what came up
  // while the page settled is dealt with before the look, and the page is
  // left to settle again when one acted.
  async checkStepCondition(
    condition,
    context,
    { settle = true, handlers = false } = {},
  ) {
    let settled = settle ? await this.settlePage(context) : null;
    if (handlers && (await this.checkHandlers(context)) && settle) {
      settled = { ...settled, ...(await this.settlePage(context)) };
    }
    const check = await checkPageCondition({
      getPageState: () => this.browserAdapter.getPageState(context.sessionId),
      inspectElement: (selector, options) =>
        this.browserAdapter.inspectElement(
          context.sessionId,
          selector,
          options,
        ),
      evaluate: (expression) =>
        this.browserAdapter.evaluate(context.sessionId, expression),
      normalized: condition,
    });
    if (!condition.anyOf) {
      return {
        matched: check.matched,
        ...settled,
        observed: observeCondition(condition, check),
      };
    }
    return {
      matched: check.matched,
      ...settled,
      observed: {
        matchedIndex: check.matchedIndex,
        anyOf: check.alternatives.map((alternative, index) =>
          observeCondition(condition.anyOf[index], alternative),
        ),
      },
    };
  }

  // Runs the steps, then checks until once, and repeats until it holds or max
  // passes have run. A failing step ends the loop even with continueOnError,
  // so a failed action is never retried blindly.
  async runRepeatStep(step, context) {
    const runs = [];
    const finish = (ok, matched, extra = {}) => ({
      ok,
      ...extra,
      result: { matched, passes: runs.length, max: step.max, runs },
    });
    for (let pass = 1; pass <= step.max; pass += 1) {
      const steps = await this.executeSteps(step.steps, context);
      if (context.signal?.aborted) {
        runs.push({ pass, steps });
        return finish(false, false, {
          error: stoppedError(context.signal).message,
        });
      }
      if (!steps.every((result) => result.ok)) {
        runs.push({ pass, steps });
        return finish(false, false);
      }
      // A goal of the batch's watch step was reached: nothing more is done
      // before that step.
      if (this.goalLatched(context)) {
        runs.push({ pass, steps });
        return finish(true, false);
      }

      let until;
      try {
        until = await this.checkStepCondition(step.until, context, {
          handlers: true,
        });
      } catch (error) {
        if (error instanceof HandlerStop) {
          throw error;
        }
        runs.push({ pass, steps });
        return finish(false, false, {
          error: `until check failed: ${error.message}`,
        });
      }
      runs.push({ pass, steps, until });
      if (until.matched) {
        return finish(true, true);
      }
    }

    return finish(false, false, {
      error: `until did not hold after ${step.max} passes`,
    });
  }

  // Checks the then and elseIf conditions in order and runs the first branch
  // whose condition holds, or else when none does. With timeoutMs, a round
  // in which none holds is followed by another every IF_POLL_INTERVAL_MS, and
  // else runs only once the time is up.
  async runIfStep(step, context) {
    const startedAt = Date.now();
    let handlerMs = 0;
    let attempts = 0;
    let checked = [];
    let selected = null;
    // The wait for the page before the first check, when there was one.
    let settled = {};
    // run_tabs aborts the signal when the tab times out, possibly during a
    // check; no branch is taken then.
    const stopped = () => ({
      ok: false,
      error: stoppedError(context.signal).message,
      result: { matched: false, branch: null, checked, steps: [] },
    });
    while (true) {
      attempts += 1;
      checked = [];
      // Handlers are checked before every look at the conditions, the first
      // one included: here for an if that polls, where what they take is
      // not time spent waiting for a condition, and after the page has
      // settled for one that looks once.
      if (step.timeoutMs > 0) {
        const checkStartedAt = Date.now();
        await this.checkHandlers(context);
        handlerMs += Date.now() - checkStartedAt;
      }
      for (const [branchIndex, branch] of step.branches.entries()) {
        let check;
        try {
          check = await this.checkStepCondition(branch.condition, context, {
            settle: step.timeoutMs === 0,
            handlers: step.timeoutMs === 0 && branchIndex === 0,
          });
        } catch (error) {
          if (context.signal?.aborted) {
            return stopped();
          }
          throw error;
        }
        if (context.signal?.aborted) {
          return stopped();
        }
        const { matched, observed, ...waitedForPage } = check;
        if ("settledMs" in waitedForPage) {
          settled = waitedForPage;
        }
        checked.push({ branch: branch.name, matched, observed });
        if (matched) {
          selected = branch;
          break;
        }
      }

      const remainingMs = startedAt + handlerMs + step.timeoutMs - Date.now();
      if (selected || remainingMs <= 0) {
        break;
      }
      await sleep(Math.min(IF_POLL_INTERVAL_MS, remainingMs), context.signal);
      if (context.signal?.aborted) {
        return stopped();
      }
    }

    const waited =
      step.timeoutMs > 0 ? { attempts, waitedMs: Date.now() - startedAt } : {};
    const steps = await this.executeSteps(
      selected ? selected.steps : step.else,
      context,
    );
    return {
      ok: steps.every((result) => result.ok),
      result: {
        matched: selected !== null,
        branch: selected ? selected.name : "else",
        ...settled,
        ...waited,
        checked,
        steps,
      },
    };
  }

  async runStep(step, context) {
    if (step.tool === "if") {
      return this.runIfStep(step, context);
    }
    if (step.tool === "repeat") {
      return this.runRepeatStep(step, context);
    }
    if (step.tool === "watch") {
      try {
        return await this.runWatchStep(step, context);
      } finally {
        // However the wait ended, it is over: its goals do not latch for a
        // step that is no longer ahead, nor stop the steps after it.
        context.watchDone = true;
        context.latched = null;
        context.handlers.turnOff(step.until);
      }
    }

    let result;
    let settled = null;
    if (step.tool === "sleep") {
      await this.checkHandlers(context);
      await sleep(step.args.ms, context.signal);
      result = { sleptMs: step.args.ms };
    } else {
      const reads = READING_TOOLS.has(step.tool);
      if (!reads) {
        await this.checkHandlers(context);
      }
      const settles = leavesPageSettling(step);
      const navigates = isNavigationStep(step);
      let since;
      if (navigates) {
        // Nothing is learned from the page being left.
        await this.stopWatching(context);
        context.settling = null;
        since = new Date().toISOString();
      } else if (settles) {
        await this.watchPage(
          context,
          parseFrameRef(step.args?.selector)?.frameKey ?? null,
        );
        // Set before the step runs, so a step that fails partway still
        // leaves the page to settle for a later step. since stays, when a
        // navigation before this step has not been waited for yet.
        context.settling = { ...context.settling, endedAt: Date.now() };
      } else if (reads) {
        // A step that reads the page first waits for it to settle; what
        // appeared meanwhile is dealt with after that, and the page is left
        // to settle again when a handler acted.
        settled = await this.settlePage(context);
        if (await this.checkHandlers(context)) {
          settled = { ...settled, ...(await this.settlePage(context)) };
        }
      }
      // Told to stop while the handlers or the page were being waited for:
      // the step does not start. Most tools would not notice the signal.
      if (context.signal?.aborted) {
        throw stoppedError(context.signal);
      }
      // run_tabs prepares steps before it opens their tab, so the session
      // comes from the context rather than the prepared arguments.
      // The batch reports its changes once, at the end.
      try {
        result = await this.getTools()
          .get(step.tool)
          .handler(
            { ...step.args, sessionId: context.sessionId },
            {
              reportChanges: false,
              signal: context.signal,
              ...(context.handlers
                ? { onBlocked: () => this.checkHandlers(context) }
                : {}),
            },
          );
      } catch (error) {
        // A navigation that failed, say by timing out on the load, may
        // still have left a new page loading for a later step.
        if (navigates && settles) {
          await this.settleAfterNavigation(context, since).catch(() => {});
        }
        throw error;
      }
      if (navigates && settles) {
        await this.settleAfterNavigation(context, since);
      } else if (settles) {
        context.settling.endedAt = Date.now();
      }
    }

    const entry = {
      ok: true,
      ...settled,
      result: extractStepImages(step.tool, result, context.images),
    };
    // Actions report a missing element as found: false instead of throwing;
    // later steps usually depend on it, so treat it as a failure.
    // inspect_element may be checking that something is gone.
    if (result?.found === false && step.tool !== "inspect_element") {
      entry.ok = false;
      entry.error =
        result.error ??
        `No element matches selector ${result.selector ?? step.args.selector}`;
    }
    return entry;
  }

  // Whether a goal of the batch's watch step returned before that step
  // was reached. Its return belongs to the watch step, so it does not stop
  // the batch; what is left ahead of the watch step is skipped.
  goalLatched(context) {
    return Boolean(context.latched) && !context.watchDone;
  }

  // Waits for one of the goals to return. Handlers are checked every
  // everyMs, one reading at a time; what they handle or ignore meanwhile
  // does not end the wait.
  async runWatchStep(step, context) {
    const startedAt = Date.now();
    const waited = () => ({ waitedMs: Date.now() - startedAt });
    const handlers = context.handlers;
    // Whether the page tells the wait of changes: null until that is known.
    // A result says so when it does not, since the wait then only looked
    // on its interval.
    let signalled = null;
    // Set when the wait has waited out an interval with the signal still
    // not in place: it looked on its interval alone then, too.
    let waitedBlind = false;
    const ended = () => ({
      ...waited(),
      ...(signalled === false || (signalled === null && waitedBlind)
        ? { wakeups: false }
        : {}),
    });
    const reached = (goal) => {
      context.watchDone = true;
      context.latched = null;
      // Its job is done: it does not stop the steps after the wait.
      handlers.turnOff(step.until);
      return { ok: true, result: { goal, ...ended() } };
    };
    if (context.latched) {
      return reached(context.latched);
    }

    // Start looking at once. Waiting for the page to settle first, as a
    // step that reads the page does, would let what is waited for come and
    // go unseen while the page's own timers run. The watches of earlier
    // steps end here; the batch's changes are settled when it ends.
    await this.stopWatching(context);
    context.settling = null;

    const deadline = startedAt + step.timeoutMs;
    const timedOut = () => ({
      ok: false,
      error: `${step.until.join(", ")} did not return within ${step.timeoutMs}ms`,
      result: { timedOut: true, ...ended() },
    });
    const cancelled = () => ({
      ok: false,
      error: stoppedError(context.signal).message,
      result: ended(),
    });
    // Nothing the wait asks of the browser may hold it past its time or
    // past a cancel: the answer is raced against both, and what answers
    // too late is dropped.
    const late = Symbol("late");
    const aborted = Symbol("aborted");
    const bounded = (work, limitMs) => {
      let timer;
      let onAbort;
      const signal = context.signal;
      return Promise.race([
        work,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(late), Math.max(0, limitMs));
        }),
        new Promise((resolve) => {
          if (!signal) {
            return;
          }
          onAbort = () => resolve(aborted);
          if (signal.aborted) {
            onAbort();
          } else {
            signal.addEventListener("abort", onAbort, { once: true });
          }
        }),
      ]).finally(() => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      });
    };

    const state = this.browserAdapter.getPageState(context.sessionId);
    // Dropped when it answers too late, whatever it answers.
    state.catch(() => {});
    const page = await bounded(state, deadline - Date.now());
    if (page === aborted) {
      return cancelled();
    }
    if (page === late) {
      return timedOut();
    }
    try {
      handlers.pinOrigin(new URL(page.url).origin);
    } catch {
      // A page without an origin of its own, such as about:blank.
      handlers.pinOrigin(null);
    }

    // The page says when it may have changed, where the browser can tell
    // (see the adapter's watchChanges), and the step then looks without
    // waiting out its interval. The interval stays as the fallback: some
    // changes cause no signal, and some browsers give none.
    let changed = false;
    let wake = null;
    const onChange = () => {
      changed = true;
      wake?.();
    };
    // Installed while the wait already looks: the first look is not held
    // up by it. A browser without the signal answers null, and one that
    // cannot install it throws.
    let over = false;
    let changeWatch = null;
    // Aborted when the step ends: an installation still under way then
    // stops and removes what it had installed.
    const installation = new AbortController();
    void Promise.resolve()
      .then(() =>
        this.browserAdapter.watchChanges?.(context.sessionId, onChange, {
          lifeMs: deadline - Date.now() + WATCH_SIGNAL_SLACK_MS,
          signal: installation.signal,
        }),
      )
      .catch(() => null)
      .then((installed) => {
        const watch = typeof installed?.stop === "function" ? installed : null;
        if (over) {
          // It comes too late to be of use and is taken out again.
          void watch?.stop().catch(() => {});
          return;
        }
        changeWatch = watch;
        signalled = Boolean(watch);
        // What changed before it was in place was not signalled.
        if (watch) {
          onChange();
        }
      });
    // Waits until the page says it changed, or ms pass. Returns whether it
    // was the page.
    const waitForChange = (ms) =>
      new Promise((resolve) => {
        if (changed) {
          resolve(true);
          return;
        }
        const signal = context.signal;
        const done = (byPage) => {
          clearTimeout(timer);
          wake = null;
          signal?.removeEventListener("abort", onAbort);
          resolve(byPage);
        };
        const onAbort = () => done(false);
        const timer = setTimeout(() => done(false), Math.max(0, ms));
        wake = () => done(true);
        if (signal?.aborted) {
          done(false);
        } else {
          signal?.addEventListener("abort", onAbort, { once: true });
        }
      });
    // Whether the look just made was the interval's: the first one is.
    let tick = true;
    let nextTickAt = 0;
    // Looks in a row that the browser gave up as the page was replaced.
    let interrupted = 0;
    try {
      while (true) {
        if (context.signal?.aborted) {
          return cancelled();
        }
        // Checked before every reading: none starts once the time is up.
        if (Date.now() >= deadline) {
          return timedOut();
        }
        if (!handlers.viable(step.until)) {
          return {
            ok: false,
            error: `no goal can fire any more: ${step.until.join(", ")} turned off by a fault`,
            result: { noGoal: true, ...ended() },
          };
        }

        // A reading has its own time limit and fails when it passes it;
        // here it also has what is left of the wait's.
        // What changes from here on is for the next look.
        changed = false;
        const lookedAt = Date.now();
        // A look that starts when the interval's is due is the interval's,
        // whatever set it off, and moves the beat on.
        tick ||= lookedAt >= nextTickAt;
        const outcome = await bounded(
          handlers.check().then(
            () => null,
            (error) => error,
          ),
          deadline - Date.now(),
        );
        if (outcome === aborted || outcome === late) {
          // The reading is given up on, and must not act on the page when
          // it does answer.
          handlers.halt();
          if (outcome === aborted) {
            return cancelled();
          }
          return timedOut();
        }
        if (outcome instanceof HandlerStop) {
          if (step.until.includes(outcome.handler)) {
            return reached({ name: outcome.handler, ...outcome.detail });
          }
          throw outcome;
        }
        if (outcome instanceof LeftOrigin) {
          return {
            ok: false,
            error: `${outcome.message} during the wait; nothing was read or done there`,
            result: { leftOrigin: true, ...ended() },
          };
        }
        if (
          outcome instanceof ReadingInterrupted &&
          interrupted < WATCH_INTERRUPTED_LOOKS
        ) {
          // The page was on its way to another document: nothing was read.
          // What it came to is read by the next look, a moment later; a
          // tab that left its origin is found to have left by that one.
          interrupted += 1;
          await sleep(
            Math.min(WATCH_MIN_GAP_MS, Math.max(0, deadline - Date.now())),
            context.signal,
          );
          continue;
        }
        if (outcome) {
          throw outcome;
        }
        interrupted = 0;

        // Wait for the page to say it changed, or for the interval. The
        // interval keeps its own beat: a look the page asked for does not
        // put the next one off, so nothing is seen later than without the
        // signal. When the time left ends before the next beat and the page
        // says nothing, the wait ends with it and no further look starts.
        // That is decided by which of the two happened, not by the clock
        // afterwards: a timer can fire a millisecond early.
        if (tick) {
          nextTickAt = Date.now() + step.everyMs;
        }
        const untilTick = nextTickAt - Date.now();
        const remainingMs = deadline - Date.now();
        const last = remainingMs <= untilTick;
        const byPage = await waitForChange(last ? remainingMs : untilTick);
        if (context.signal?.aborted) {
          return cancelled();
        }
        waitedBlind ||= !byPage && signalled === null;
        if (last && !byPage) {
          return timedOut();
        }
        tick = !byPage;
        if (byPage) {
          // On the page's word it is looked at only so often, however fast
          // the page changes. The interval's look is not put off by that:
          // when its time comes first, the next look is the interval's.
          const untilGap = lookedAt + WATCH_MIN_GAP_MS - Date.now();
          const untilNextTick = nextTickAt - Date.now();
          tick = untilNextTick <= Math.max(0, untilGap);
          const pause = Math.min(
            tick ? untilNextTick : untilGap,
            deadline - Date.now(),
          );
          if (pause > 0) {
            await sleep(pause, context.signal);
          }
        }
      }
    } finally {
      handlers.pinOrigin(null);
      over = true;
      installation.abort();
      if (changeWatch) {
        // Taken out, but not waited for past a cancel, nor for long: a page
        // that does not answer must not hold the step's result.
        await bounded(
          changeWatch.stop().catch(() => {}),
          WATCH_SIGNAL_STOP_MS,
        );
      }
      // What was waited for leaves the page reacting, as an action does.
      if (context.settles && !context.signal?.aborted) {
        await this.watchPage(context).catch(() => {});
        context.settling = { endedAt: Date.now() };
      }
    }
  }

  // top is true for the batch's own list of steps, where a latched goal
  // skips ahead to the watch step.
  async executeSteps(steps, context, { top = false } = {}) {
    const results = [];
    for (const [index, step] of steps.entries()) {
      // The signal aborts when the call is cancelled, the client goes away,
      // or run_tabs runs out of time for the tab; start nothing more. Nor
      // after a handler returned, at any depth.
      if (context.signal?.aborted || context.stopped) {
        break;
      }
      if (this.goalLatched(context) && step.tool !== "watch") {
        if (!top) {
          break;
        }
        results.push({
          index,
          tool: step.tool,
          durationMs: 0,
          ok: true,
          skipped: `goal ${context.latched.name} was reached`,
        });
        continue;
      }
      const startedAt = Date.now();
      let entry;
      try {
        entry = await this.runStep(step, context);
      } catch (error) {
        if (!(error instanceof HandlerStop)) {
          entry = { ok: false, error: error.message };
        } else if (context.goals?.has(error.handler) && !context.watchDone) {
          // The step was waiting, not acting: an action retries only before
          // it sends input.
          context.latched ??= { name: error.handler, ...error.detail };
          entry = {
            ok: true,
            skipped: `goal ${context.latched.name} was reached`,
          };
        } else {
          context.stopped ??= { name: error.handler, ...error.detail };
          entry = { ok: false, error: error.message };
        }
      }

      results.push({
        index,
        tool: step.tool,
        durationMs: Date.now() - startedAt,
        ...entry,
      });
      if (context.stopped || (!entry.ok && !context.continueOnError)) {
        break;
      }
    }
    return results;
  }

  // After a failed batch, reports the page and its visible controls with
  // locators, so the agent can fix the batch without looking around first.
  async describePageAfterFailure(sessionId) {
    try {
      const snapshot = await this.browserAdapter.snapshotControls(sessionId);
      if (!snapshot || !Array.isArray(snapshot.controls)) {
        return {};
      }
      return {
        page: {
          url: snapshot.url ?? null,
          title: snapshot.title ?? null,
          controls: snapshot.controls,
          moreControls: snapshot.moreControls ?? 0,
        },
      };
    } catch {
      return {};
    }
  }

  // options.signal aborts when the call is cancelled or the client goes
  // away: no further step, retry or handler reaction starts.
  async runSteps(args, options = {}) {
    const context = {
      sessionId: args.sessionId,
      continueOnError: args.continueOnError === true,
      images: [],
      count: 0,
      signal: options.signal,
    };
    // Validate everything first, handlers and every step, including both
    // branches of each if, so a typo in a late step does not leave the page
    // half-changed. A watch step names handlers, so they come first.
    const handlers = args.handlers?.length
      ? prepareHandlers(args.handlers, {
          getTools: this.getTools,
          sessionId: args.sessionId,
        })
      : null;
    if (handlers) {
      context.watch = { handlers: handlers.map(({ name }) => name) };
    }
    const steps = this.prepareSteps(args.steps, context, "arguments.steps", 0);
    if (handlers) {
      context.handlers = new HandlerSet({
        handlers,
        sessionId: args.sessionId,
        browserAdapter: this.browserAdapter,
        getTools: this.getTools,
        signal: options.signal,
      });
      context.goals = new Set(context.watch.step?.until ?? []);
    }
    // The handlers also get a look where no step is waiting: before the
    // first step, so that what is already there is dealt with or taken as
    // the baseline, and after the last, for what the last step brought up.
    // A handler that fails there has no step to fail; it is reported.
    const checkAtBoundary = async () => {
      if (!context.handlers || context.stopped) {
        return;
      }
      try {
        await this.checkHandlers(context);
      } catch (error) {
        if (!(error instanceof HandlerStop)) {
          context.handlers.noteFailure(error);
        } else if (context.goals.has(error.handler) && !context.watchDone) {
          context.latched ??= { name: error.handler, ...error.detail };
        } else {
          context.stopped = { name: error.handler, ...error.detail };
        }
      }
    };
    context.settles = this.readsPage(steps);
    let baseline;
    let results = [];
    try {
      await checkAtBoundary();
      baseline =
        this.changeTracker && containsChangeReportingStep(steps)
          ? await this.changeTracker.begin(args.sessionId, batchFrame(steps))
          : null;
      if (!context.stopped) {
        results = await this.executeSteps(steps, context, { top: true });
      }
    } finally {
      await this.stopWatching(context);
    }
    const changes = baseline
      ? { changes: await this.changeTracker.settle(baseline) }
      : {};
    // No step reads the page after this, so nothing is left watching it.
    context.settles = false;
    // After a failed step the page is reported as the failure left it.
    if (results.every((result) => result.ok)) {
      await checkAtBoundary();
    }
    const ok =
      !context.stopped &&
      results.length === steps.length &&
      results.every((result) => result.ok);

    // Steps skipped because a goal was reached early are listed, but did
    // not run.
    const ranSteps = results.filter((result) => !result.skipped).length;
    // A watch step that ran out of time is an answer, and the next call is
    // usually the same wait again: like a handler's return, a stop that was
    // written to happen, it does not get the page's controls that a failure
    // does.
    const failed = results.filter((result) => !result.ok);
    const onlyTimedOut =
      failed.length === 1 &&
      failed[0].tool === "watch" &&
      failed[0].result?.timedOut === true;

    return {
      value: {
        sessionId: args.sessionId,
        ok,
        ranSteps,
        skippedSteps: steps.length - ranSteps,
        steps: results,
        ...context.handlers?.summary(),
        ...(context.stopped ? { stoppedByHandler: context.stopped } : {}),
        ...changes,
        ...(ok || context.stopped || onlyTimedOut
          ? {}
          : await this.describePageAfterFailure(args.sessionId)),
      },
      images: context.images,
    };
  }
}

export function runStepsTool(runner) {
  return [
    "run_steps",
    {
      definition: {
        name: "run_steps",
        description: `Run session tools in order in one call; prefer it to separate calls for the actions you already know, such as every field of a form: [{"tool":"type","arguments":{"selector":"ref=e3","text":"Ada"}},{"tool":"click","arguments":{"selector":"text=Save"}}]. Arguments omit sessionId. Also: sleep {ms}; if {condition, then, elseIf: [{condition, then}], else, timeoutMs}, which branches on wait_for fields, checked once or until one holds within timeoutMs; repeat {steps, until, max (default ${DEFAULT_REPEAT})}, which reruns steps until until holds. All steps are validated first. A step fails when it throws or reports found: false (not inspect_element); the batch stops there unless continueOnError and reports the page's controls. A batch with actions returns one changes for the whole batch. A step that reads the page after an action or navigation first waits for the page to settle, so it needs no sleep. watch {until: [handler names], timeoutMs} waits for one of those handlers to return.`,
        inputSchema: runStepsInputSchema(),
      },
      handler: async (args, options) => runner.runSteps(args, options),
      formatResult: asImageToolResult,
    },
  ];
}

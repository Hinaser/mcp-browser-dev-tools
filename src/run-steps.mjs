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

// How long the end of a batch waits for a page that could not be watched
// while it settles from the last step.
const UNWATCHED_SETTLE_MS = 500;

// How long a step's name may be.
export const MAX_STEP_NAME = 80;

// A step's name, checked: one line of text that a result, a report or a
// terminal can show as it is.
export function stepName(name, path) {
  if (
    typeof name !== "string" ||
    name.trim() === "" ||
    name.length > MAX_STEP_NAME ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name)
  ) {
    throw new Error(
      `${path} must be one line of 1 to ${MAX_STEP_NAME} characters, without control characters`,
    );
  }
  return name;
}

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

// An expect step: how long it checks by default and at most, and how
// much of what it read it gives back.
export const DEFAULT_EXPECT_TIMEOUT_MS = 5000;
export const MAX_EXPECT_TIMEOUT_MS = 30_000;
export const EXPECT_SHOWN_CHARS = 400;
export const MAX_EXPECT_MESSAGE = 200;

// The fields of one wait_for condition (not anyOf), and count and the
// value checks, which only expect has.
export function expectStepSchema(conditionOptions) {
  const condition = { ...conditionSchema(conditionOptions).properties };
  delete condition.anyOf;
  return {
    type: "object",
    properties: {
      ...condition,
      count: {},
      valueEquals: { type: "string" },
      valueIncludes: { type: "string" },
      timeoutMs: {
        type: "integer",
        minimum: 0,
        maximum: MAX_EXPECT_TIMEOUT_MS,
      },
      message: { type: "string" },
    },
    additionalProperties: false,
  };
}

// count as an expect step takes it: a number, or a range with at least
// one end.
function expectCount(count, path) {
  const whole = (value) => Number.isSafeInteger(value) && value >= 0;
  if (whole(count)) {
    return { min: count, max: count };
  }
  if (count && typeof count === "object" && !Array.isArray(count)) {
    const { min, max, ...rest } = count;
    if (
      Object.keys(rest).length === 0 &&
      (min !== undefined || max !== undefined) &&
      (min === undefined || whole(min)) &&
      (max === undefined || whole(max)) &&
      (min === undefined || max === undefined || min <= max)
    ) {
      return { min: min ?? 0, max: max ?? Infinity };
    }
  }
  throw new Error(
    `${path} must be a whole number from 0, or { "min", "max" } with at least one of them, min not above max`,
  );
}

const quoted = (text) => JSON.stringify(clipShown(text));
function clipShown(text) {
  return typeof text === "string" && text.length > EXPECT_SHOWN_CHARS
    ? `${text.slice(0, EXPECT_SHOWN_CHARS)}...`
    : text;
}

// What did not hold, in one sentence.
function expectSentence(step, field, actual) {
  const { expected } = step;
  const what = expected.selector;
  const there =
    actual.found !== true
      ? "it was not there"
      : actual.visible
        ? "it was visible"
        : "it was there but not visible";
  switch (field) {
    case "url":
      return `expected the page's address to equal ${quoted(expected.url)}; it was ${quoted(actual.url)}`;
    case "urlIncludes":
      return `expected the page's address to include ${quoted(expected.urlIncludes)}; it was ${quoted(actual.url)}`;
    case "readyState":
      return `expected the page to be ${expected.readyState}; it was ${actual.readyState}`;
    case "state":
      return `expected ${what} to be ${expected.state ?? "visible"}; ${there}`;
    case "textEquals":
      return `expected the text of ${what} to equal ${quoted(expected.textEquals)}; it was ${quoted(actual.text)}`;
    case "textIncludes":
      return `expected the text of ${what} to include ${quoted(expected.textIncludes)}; it was ${quoted(actual.text)}`;
    case "textExcludes":
      return `expected the text of ${what} not to include ${quoted(expected.textExcludes)}; ${
        actual.found === true ? `it was ${quoted(actual.text)}` : there
      }`;
    case "count": {
      const { min, max } = step.count;
      const wanted =
        min === max
          ? `${min} element${min === 1 ? "" : "s"}`
          : max === Infinity
            ? `at least ${min} element${min === 1 ? "" : "s"}`
            : min === 0
              ? `at most ${max} element${max === 1 ? "" : "s"}`
              : `${min} to ${max} elements`;
      return `expected ${what} to match ${wanted}; it matched ${actual.count}`;
    }
    case "value": {
      if (actual.valueUnread !== undefined) {
        // (Not what was expected of it: of a password, that is not said
        // back either.)
        return `expected a value of ${what}; ${actual.valueUnread}`;
      }
      const wanted =
        step.value.equals !== undefined
          ? `to equal ${quoted(step.value.equals)}`
          : `to include ${quoted(step.value.includes)}`;
      return `expected the value of ${what} ${wanted}; ${
        actual.found === false
          ? "the element was not there"
          : `it was ${quoted(actual.value)}`
      }`;
    }
    case "expression":
      return "expected the expression to hold; it did not";
    default:
      return "what was expected did not hold";
  }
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
          ? { enum: ["sleep", "if", "repeat", "expect", "watch", ...stepTools] }
          : {}),
        description:
          "A tool that takes sessionId, or sleep, if, repeat, expect.",
      },
      arguments: {
        type: "object",
        description: "The tool's arguments without sessionId.",
      },
      name: {
        type: "string",
        description: "Shown in its result.",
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
      step.tool === "expect" ||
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

// An expect step, checked: what of it is a wait_for condition, and what
// is its own.
function prepareExpectStep(stepArgs, path, conditionOptions) {
  validateValue(path, stepArgs, expectStepSchema(conditionOptions));
  const {
    count,
    valueEquals,
    valueIncludes,
    timeoutMs = DEFAULT_EXPECT_TIMEOUT_MS,
    message,
    ...condition
  } = stepArgs;
  if (
    message !== undefined &&
    (message.trim() === "" ||
      message.length > MAX_EXPECT_MESSAGE ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(message))
  ) {
    throw new Error(
      `${path}.message must be one line of 1 to ${MAX_EXPECT_MESSAGE} characters`,
    );
  }
  if (condition.selector !== undefined && condition.selector.trim() === "") {
    throw new Error(`${path}.selector must not be empty`);
  }
  for (const field of ["state", "textEquals", "textIncludes", "textExcludes"]) {
    if (condition[field] !== undefined && condition.selector === undefined) {
      throw new Error(`${path}.${field} is of an element: it needs selector`);
    }
  }
  const ofElement = ["state", "textEquals", "textIncludes", "textExcludes"];
  const elementChecks = ofElement.filter(
    (field) => condition[field] !== undefined,
  );
  const prepared = {
    tool: "expect",
    timeoutMs,
    message: message ?? null,
    // As given, for the result of a check that did not hold.
    expected: { ...condition },
    selector: condition.selector ?? null,
    count: null,
    value: null,
    parts: [],
    expression: null,
  };
  if (count !== undefined) {
    prepared.count = expectCount(count, `${path}.count`);
    prepared.expected.count = count;
    const beside = [
      ...elementChecks,
      ...(valueEquals !== undefined ? ["valueEquals"] : []),
      ...(valueIncludes !== undefined ? ["valueIncludes"] : []),
    ];
    if (condition.selector === undefined || beside.length > 0) {
      throw new Error(
        `${path}.count counts the elements selector matches: it needs selector, and goes with no other check of the element${beside.length > 0 ? ` (${beside.join(", ")})` : ""}`,
      );
    }
  }
  if (valueEquals !== undefined || valueIncludes !== undefined) {
    if (valueEquals !== undefined && valueIncludes !== undefined) {
      throw new Error(`${path} takes valueEquals or valueIncludes, not both`);
    }
    if (condition.selector === undefined) {
      throw new Error(`${path}.selector is needed for a check of a value`);
    }
    prepared.value =
      valueEquals !== undefined
        ? { equals: valueEquals }
        : { includes: valueIncludes };
    Object.assign(
      prepared.expected,
      valueEquals !== undefined ? { valueEquals } : { valueIncludes },
    );
  }
  // What wait_for checks: what is of the page, and the element itself
  // where the step asks something of it as an element: its state or its
  // text, or nothing else at all (a selector by itself is to be visible).
  // A count or a value is read from the elements as they are, visible or
  // not, whatever else of the page the step checks.
  const { selector, state, textEquals, textIncludes, textExcludes, ...page } =
    condition;
  const asElement =
    selector !== undefined &&
    (elementChecks.length > 0 || (!prepared.count && !prepared.value));
  const waits = {
    ...page,
    ...(asElement
      ? { selector, state, textEquals, textIncludes, textExcludes }
      : {}),
  };
  for (const key of Object.keys(waits)) {
    if (waits[key] === undefined) {
      delete waits[key];
    }
  }
  if (Object.keys(waits).length > 0) {
    // Checked whole, as wait_for checks it: what goes together and what
    // does not.
    normalizeWaitForOptions(waits, path);
    // And asked of the page part by part, each by itself, so that the
    // page says which one did not hold: on the whole text, not on the
    // piece of it that is shown.
    const part = (field, fields) => ({
      field,
      condition: normalizeWaitForOptions(fields, path),
    });
    const element = state === undefined ? { selector } : { selector, state };
    prepared.parts = [
      ...["url", "urlIncludes", "readyState"]
        .filter((field) => waits[field] !== undefined)
        .map((field) => part(field, { [field]: waits[field] })),
      ...(asElement ? [part("state", element)] : []),
      ...(asElement
        ? ["textEquals", "textIncludes", "textExcludes"]
            .filter((field) => waits[field] !== undefined)
            .map((field) => part(field, { ...element, [field]: waits[field] }))
        : []),
    ];
    // An expression last: after a count or a value.
    prepared.expression =
      waits.expression === undefined
        ? null
        : part("expression", { expression: waits.expression });
  } else if (!prepared.count && !prepared.value) {
    throw new Error(
      `${path} needs something to check: selector, url, urlIncludes, readyState, a text, count or a value`,
    );
  }
  return prepared;
}

// An expect step's reading that will not mend by trying again, and one
// that the page did not answer in time.
class ExpectUnreadable extends Error {}
class ExpectLate extends Error {}
// A batch that is asked about at its boundaries (the run command) was
// ended where the page was about to be looked at.
class BatchEnded extends Error {
  constructor() {
    super("the run ended before this step looked at the page");
  }
}

// A reading that failed because the page was being replaced under it:
// not a failure of what was checked, and tried again.
const PAGE_REPLACED = /context|navigat|destroyed|detached/i;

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
      const prepared = this.prepareStep(step, stepPath, context, depth);
      // A name says what the step is for, in its result: nothing looks a
      // step up by it.
      if (step.name !== undefined) {
        prepared.name = stepName(step.name, `${stepPath}.name`);
      }
      return prepared;
    });
  }

  prepareStep(step, stepPath, context, depth) {
    {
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

      if (step.tool === "expect") {
        return prepareExpectStep(stepArgs, path, this.conditionOptions);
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
    }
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
    // What this wait finds of the page stands until the next one: whether
    // it was seen to settle at all, and whether it was still busy.
    context.unwatched = false;
    context.busy = false;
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
            if (outcome.lost) {
              // Lost again: the page was not seen to settle.
              context.unwatched = true;
            }
          } else {
            context.watches.delete(key);
            context.unwatched = true;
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
    context.busy = busy;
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
    // A batch that is asked about at its boundaries is asked where the
    // tab is before each look, with handlers or without: this is where a
    // step turns to the page after waiting for it, and what an earlier
    // step set off may have landed meanwhile.
    await this.askWhere(context);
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
      // What a handler did may have taken the tab elsewhere: asked before
      // the next round looks, and before whoever called goes on.
      await this.askWhere(context);
    }
    if (acted && context.settles) {
      // What the handler did leaves the page reacting, as an action does.
      await this.watchPage(context);
      context.settling = { ...context.settling, endedAt: Date.now() };
    }
    return acted;
  }

  // Ends a batch that is asked about at its boundaries where it is found
  // to be over, and throws BatchEnded then.
  async askWhere(context) {
    if (!context.beforeStep) {
      return;
    }
    if (!context.ended) {
      context.ended = (await context.beforeStep(null, { top: false })) || null;
    }
    if (context.ended) {
      throw new BatchEnded();
    }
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
    // A batch that is asked about at its boundaries (the run command) is
    // asked where the tab is before the condition looks, as before the
    // handlers did: once the page has settled, where it is waited for.
    await this.askWhere(context);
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

  // One pass of an expect step: what was read, and the first field that
  // did not hold (null where all held). Each part is asked of the page by
  // itself. Throws where the page could not be read. open() is asked
  // before anything is sent to the page, and throws once the pass is no
  // longer wanted.
  async expectPass(step, context, open) {
    const actual = {};
    let failed = null;
    const ask = async (part) => {
      open();
      const read = await checkPageCondition({
        getPageState: () => this.browserAdapter.getPageState(context.sessionId),
        inspectElement: async (selector, options) => {
          const read = await this.browserAdapter.inspectElement(
            context.sessionId,
            selector,
            options,
          );
          if (read?.error) {
            // A locator that cannot be read will not mend, whatever its
            // words are.
            throw new ExpectUnreadable(
              `the page could not be read: ${String(read.error).slice(0, 300)}`,
            );
          }
          return read;
        },
        evaluate: (expression) =>
          this.browserAdapter.evaluate(context.sessionId, expression),
        normalized: part.condition,
      }).catch((error) => {
        // An expression that threw is the check's own failure, whatever
        // its words are: not a page that was being replaced.
        throw part.field === "expression" &&
          /^expression /.test(String(error?.message ?? ""))
          ? new ExpectUnreadable("the expression threw, or did not settle", {
              cause: error,
            })
          : error;
      });
      for (const [field, value] of Object.entries(
        observeCondition(part.condition, read),
      )) {
        if (field === "text") {
          actual.text = clipShown(value);
        } else if (field !== "expression") {
          // (Not what an expression gave: that is the page's own.)
          actual[field] = value;
        }
      }
      if (!read.matched) {
        failed ??= part.field;
      }
    };
    for (const part of step.parts) {
      await ask(part);
      if (failed) {
        return { failed, actual };
      }
    }
    if (step.count || step.value) {
      // Counted and compared in the page, in one reading: no value comes
      // out of it but a short piece of one to show, and never a
      // password's.
      open();
      const read = await this.browserAdapter.queryElements(context.sessionId, {
        selector: step.selector,
        limit: 0,
        expect: step.value ? { value: step.value } : {},
      });
      if (read?.error) {
        // A locator that cannot be read is not a count of none.
        throw new ExpectUnreadable(
          `the page could not be read: ${String(read.error).slice(0, 300)}`,
        );
      }
      if (!Number.isInteger(read?.count)) {
        throw new Error("the page gave no count of the elements");
      }
      if (step.count) {
        actual.count = read.count;
        if (read.count < step.count.min || read.count > step.count.max) {
          return { failed: "count", actual };
        }
      } else {
        const value = read.value ?? { found: false };
        actual.found = value.found === true;
        if (typeof value.unread === "string") {
          actual.valueUnread = value.unread;
          if (value.password === true) {
            actual.password = true;
          }
        } else if (typeof value.preview === "string") {
          actual.value = value.preview;
        }
        if (value.holds !== true) {
          return { failed: "value", actual };
        }
      }
    }
    if (step.expression) {
      await ask(step.expression);
    }
    return { failed, actual };
  }

  // Checks until everything expected holds in one pass, or the time is
  // over: then the step fails with what was expected and what was there.
  async runExpectStep(step, context) {
    // As before any step that reads the page: it is left to settle, and
    // the handlers are given a look. The time counts from after that.
    let settled = await this.settlePage(context);
    if (await this.checkHandlers(context)) {
      settled = { ...settled, ...(await this.settlePage(context)) };
      await this.askWhere(context);
    }
    const startedAt = Date.now();
    const deadline = startedAt + step.timeoutMs;
    const elapsed = () => Date.now() - startedAt;
    // What was expected of a value is said back only beside a value that
    // was read: of a password field it could be the password, and where
    // nothing was read it is not known what the element is.
    let password = false;
    const fail = (sentence, actual) => {
      const expected = { ...step.expected };
      if (password || actual.value === undefined) {
        if (step.value && (password || actual.found !== false)) {
          delete expected.valueEquals;
          delete expected.valueIncludes;
        }
      }
      return {
        ok: false,
        error: step.message ? `${step.message}: ${sentence}` : sentence,
        result: { ...settled, expected, actual, elapsedMs: elapsed() },
      };
    };
    const stopped = () =>
      context.signal?.aborted
        ? { ok: false, error: stoppedError(context.signal).message }
        : null;
    // The last pass that read the page, and why the last one could not.
    let last = null;
    let unread = "no check was made";
    for (;;) {
      if (stopped()) {
        return stopped();
      }
      // (Asked before each pass where the batch is asked about at its
      // boundaries: the tab may have gone elsewhere between two.)
      await this.askWhere(context);
      // A pass has what is left of the time, and a little more to answer
      // in; one check with no time to wait has as long as an expression
      // may take to settle. Once its time is over, or the run is told to
      // stop, it sends the page nothing more.
      const budget =
        step.timeoutMs === 0 ? 5000 : Math.max(0, deadline - Date.now()) + 1000;
      const pass = { over: false };
      const open = () => {
        if (pass.over || context.signal?.aborted) {
          throw new ExpectLate("the check was given up");
        }
      };
      let timer;
      let onAbort;
      try {
        const read = await Promise.race([
          this.expectPass(step, context, open),
          new Promise((resolve, reject) => {
            timer = setTimeout(
              () => reject(new ExpectLate("the page did not answer in time")),
              budget,
            );
            onAbort = () => reject(new ExpectLate("the check was given up"));
            context.signal?.addEventListener("abort", onAbort, { once: true });
          }),
        ]);
        if (stopped()) {
          return stopped();
        }
        if (read.actual.password) {
          password = true;
        }
        if (read.failed === null) {
          return { ok: true, result: { ...settled, elapsedMs: elapsed() } };
        }
        last = read;
      } catch (error) {
        if (error instanceof HandlerStop) {
          throw error;
        }
        if (stopped()) {
          return stopped();
        }
        const text = String(error?.message ?? error);
        if (error instanceof ExpectUnreadable) {
          // What will not mend by itself fails the step now: an
          // expression that threw (its words are the page's, and are not
          // repeated), a locator that cannot be read.
          return fail(text, { unread: text });
        }
        if (error instanceof ExpectLate) {
          unread = error.message;
        } else if (PAGE_REPLACED.test(text)) {
          // Not read: neither held nor failed, and tried again.
          unread = "the page was replaced while it was read";
        } else {
          const sentence = `the page could not be read: ${text.slice(0, 300)}`;
          return fail(sentence, { unread: sentence });
        }
      } finally {
        pass.over = true;
        clearTimeout(timer);
        context.signal?.removeEventListener("abort", onAbort);
      }
      if (step.timeoutMs === 0 || Date.now() >= deadline) {
        break;
      }
      await sleep(
        Math.min(IF_POLL_INTERVAL_MS, Math.max(1, deadline - Date.now())),
        context.signal,
      );
      if (Date.now() >= deadline) {
        break;
      }
    }
    if (stopped()) {
      return stopped();
    }
    if (last === null) {
      return fail(`the page could not be read: ${unread}`, { unread });
    }
    const actual = { ...last.actual };
    delete actual.password;
    if (password) {
      // Whatever this pass found in its place, and whichever field did
      // not hold: a field that was a password a moment ago may show the
      // same characters as text now.
      if (actual.value !== undefined || last.failed === "value") {
        actual.valueUnread ??= "a password field's value is not read";
      }
      delete actual.value;
    }
    return fail(expectSentence(step, last.failed, actual), actual);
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
      // A batch that is asked about at its boundaries (the run command)
      // is asked where this pass left the tab, before until looks at the
      // page; one that was ended during the pass checks nothing more.
      if (context.beforeStep && !context.ended) {
        context.ended =
          (await context.beforeStep(null, { top: false })) || null;
      }
      if (context.ended) {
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
        if (error instanceof BatchEnded) {
          runs.push({ pass, steps });
          return finish(false, false);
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
          if (error instanceof BatchEnded) {
            return {
              ok: false,
              result: { matched: false, branch: null, checked, steps: [] },
            };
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
    if (step.tool === "expect") {
      return this.runExpectStep(step, context);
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
      // A sleep that was cut short did not sleep its time.
      if (context.signal?.aborted) {
        throw stoppedError(context.signal);
      }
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
          await this.askWhere(context);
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
              // Where the batch is asked about at its boundaries: before
              // each look of a tool that looks more than once (wait_for),
              // and before each later try of an action that waits for
              // its element, so that it is not sent to a page the tab was
              // taken to meanwhile.
              ...(context.beforeStep
                ? {
                    beforeLook: () => this.askWhere(context),
                    beforeRetry: () => this.askWhere(context),
                  }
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
    // (What an earlier step set off may have landed meanwhile: the page
    // this step pins its handlers to is one of the batch's own.)
    await this.askWhere(context);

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
    // (Asked once more now that the page was read: the origin the
    // handlers are pinned to below is one of the batch's own.)
    await this.askWhere(context);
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
      if (context.signal?.aborted || context.stopped || context.ended) {
        break;
      }
      if (context.beforeStep) {
        const ended = await context.beforeStep(step, { top });
        if (ended) {
          context.ended = ended;
          break;
        }
      }
      if (this.goalLatched(context) && step.tool !== "watch") {
        if (!top) {
          break;
        }
        results.push({
          index,
          tool: step.tool,
          ...(step.name !== undefined ? { name: step.name } : {}),
          durationMs: 0,
          ok: true,
          skipped: `goal ${context.latched.name} was reached`,
        });
        if (top) {
          await context.afterStep?.(results.at(-1));
        }
        continue;
      }
      const startedAt = Date.now();
      let entry;
      try {
        entry = await this.runStep(step, context);
      } catch (error) {
        if (!(error instanceof HandlerStop)) {
          // (BatchEnded too: the step did not look at the page.)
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
        ...(step.name !== undefined ? { name: step.name } : {}),
        durationMs: Date.now() - startedAt,
        ...entry,
      });
      if (top) {
        await context.afterStep?.(results.at(-1));
      }
      if (
        context.stopped ||
        context.ended ||
        (!entry.ok && !context.continueOnError)
      ) {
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

  // Checks a batch as runSteps does before it runs anything, and runs
  // nothing: for whoever reads a batch from a file.
  checkSteps(args) {
    const context = { sessionId: args.sessionId, images: [], count: 0 };
    const handlers = args.handlers?.length
      ? prepareHandlers(args.handlers, {
          getTools: this.getTools,
          sessionId: args.sessionId,
        })
      : null;
    if (handlers) {
      context.watch = { handlers: handlers.map(({ name }) => name) };
    }
    this.prepareSteps(args.steps, context, "arguments.steps", 0);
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
      // For whoever runs a batch as its own (the run command): beforeStep
      // is asked before each step, at any depth, and what it answers ends
      // the batch there, also with continueOnError; afterStep is told
      // each top-level step's entry as it is added.
      beforeStep: options.beforeStep ?? null,
      afterStep: options.afterStep ?? null,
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
    // (Where the batch is asked about at its boundaries, the page is
    // watched whatever the steps are: after the last one it is let
    // settle before it is asked about again.)
    context.settles =
      this.readsPage(steps) ||
      (Boolean(this.changeTracker) && Boolean(context.beforeStep));
    let baseline;
    let results = [];
    let settledLast = false;
    // Asked where no step is: before the handlers' first look, and after
    // the last step, before anything more is read.
    const askBoundary = async () => {
      if (context.beforeStep && !context.ended) {
        context.ended = (await context.beforeStep(null, { top: true })) || null;
      }
    };
    try {
      await askBoundary();
      if (!context.ended) {
        await checkAtBoundary();
      }
      baseline =
        this.changeTracker &&
        !context.ended &&
        containsChangeReportingStep(steps)
          ? await this.changeTracker.begin(args.sessionId, batchFrame(steps))
          : null;
      if (!context.stopped && !context.ended) {
        results = await this.executeSteps(steps, context, { top: true });
      }
      await askBoundary();
      // For whoever runs a batch as its own: one that was told to stop
      // reads nothing more either.
      const endIfAborted = () => {
        if (options.endWhenAborted && context.signal?.aborted) {
          context.ended ??= "stopped";
        }
      };
      endIfAborted();
      // Where the batch is asked about at its boundaries, the page is
      // let settle from the last step first, whatever that step was (a
      // navigation whose page goes on elsewhere a moment later, a click),
      // and asked about again: before anything more is read of it.
      if (!context.ended && (context.beforeStep || options.endWhenAborted)) {
        const unsettled = Boolean(context.settling);
        const settled = await this.settlePage(context).catch(() => null);
        // Not seen to settle: there was something to wait for and no
        // watch to wait with; or the last wait, this one or one before a
        // step that read the page since, lost its watch.
        const unwatched =
          (settled === null && unsettled) || context.unwatched === true;
        if (unwatched) {
          // A moment is waited all the same, so that what the last step
          // set off has begun.
          await sleep(UNWATCHED_SETTLE_MS, context.signal);
        }
        // The change report is read at once where the last wait saw the
        // page settle. One that was still busy, or was not seen, is
        // waited for again by the report, which then says what it was
        // waiting for.
        settledLast = !unwatched && context.busy !== true;
        await askBoundary();
        endIfAborted();
      }
    } finally {
      await this.stopWatching(context);
    }
    // (A batch that was ended from outside reads nothing more: what it
    // was watching for is let go.)
    if (baseline && context.ended) {
      await this.changeTracker.stop(baseline).catch(() => {});
    }
    // Where the batch is asked about at its boundaries and the page was
    // not seen to settle above, it is waited for here, and asked about
    // once more before its report is read: a page that left meanwhile is
    // not read.
    let waited = settledLast;
    if (baseline && !context.ended && !settledLast && context.beforeStep) {
      waited = await this.changeTracker
        .waitUntilQuiet(baseline, {
          animations: true,
          signal: context.signal,
        })
        .catch(() => ({ pending: [], timedOut: false }));
      await askBoundary();
      if (options.endWhenAborted && context.signal?.aborted) {
        context.ended ??= "stopped";
      }
      if (context.ended) {
        await this.changeTracker.stop(baseline).catch(() => {});
      }
    }
    let changes =
      baseline && !context.ended
        ? {
            changes: await this.changeTracker.settle(baseline, {
              waited,
              signal: context.signal,
            }),
          }
        : {};
    // (And once more before the handlers' last look and the verdict: a
    // report that was read of a page the batch should not be on, or
    // after it was told to stop, is not given.)
    await askBoundary();
    if (options.endWhenAborted && context.signal?.aborted) {
      context.ended ??= "stopped";
    }
    if (context.ended) {
      changes = {};
    }
    // No step reads the page after this, so nothing is left watching it.
    context.settles = false;
    // After a failed step the page is reported as the failure left it.
    // (And once the batch was ended from outside, nothing more is read.)
    if (!context.ended && results.every((result) => result.ok)) {
      await checkAtBoundary();
    }
    const ok =
      !context.stopped &&
      !context.ended &&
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
        ...(context.ended ? { ended: context.ended } : {}),
        ...changes,
        ...(ok || context.stopped || context.ended || onlyTimedOut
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
        description: `Run session tools in order in one call; prefer it to separate calls for the actions you already know, such as every field of a form: [{"tool":"type","arguments":{"selector":"ref=e3","text":"Ada"}},{"tool":"click","arguments":{"selector":"text=Save"}}]. Arguments omit sessionId. Also: sleep {ms}; if {condition, then, elseIf: [{condition, then}], else, timeoutMs}, which branches on wait_for fields, checked once or until one holds within timeoutMs; repeat {steps, until, max (default ${DEFAULT_REPEAT})}, which reruns steps until until holds. All steps are validated first. A step fails when it throws or reports found: false (not inspect_element); the batch stops there unless continueOnError and reports the page's controls. A batch with actions returns one changes for the whole batch. A step that reads the page after an action or navigation first waits for the page to settle, so it needs no sleep. watch {until: [handler names], timeoutMs} waits for one of those handlers to return. expect {wait_for fields, or selector with count or valueEquals} is a check: it fails with expected and actual.`,
        inputSchema: runStepsInputSchema(),
      },
      handler: async (args, options) => runner.runSteps(args, options),
      formatResult: asImageToolResult,
    },
  ];
}

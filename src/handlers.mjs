import { validateValue } from "./json-schema.mjs";
import { parseFrameRef } from "./page-context.mjs";

export const MAX_HANDLERS = 5;

export const MAX_HANDLER_STEPS = 20;

export const MAX_HANDLER_DEPTH = 3;

// More new items than this from one handler in one check is a fault, not
// that many reactions: the key is unstable, or the page changed shape.
export const HANDLER_BURST = 5;

// A handler whose steps bring its own trigger back would loop.
export const HANDLER_MAX_RUNS = 10;

export const HANDLER_RUNS_WINDOW_MS = 600_000;

// A reading that has not answered by then is given up on.
export const HANDLER_READ_TIMEOUT_MS = 10_000;

const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

// What a handler may do without anyone watching each step: act on an
// element inside its item, branch, or stop the batch. Nothing that leaves
// the page, runs script, reads files, or needs the focus or a point.
const HANDLER_ACTIONS = new Set(["click", "hover", "type", "select"]);

const CONDITION_KEYS = [
  "selector",
  "state",
  "textEquals",
  "textIncludes",
  "textExcludes",
];

const fieldSchema = {
  type: "object",
  properties: {
    selector: { type: "string" },
    attr: { type: "string" },
  },
  additionalProperties: false,
};

const fieldsSchema = { type: "object", additionalProperties: fieldSchema };

const handlerSchema = {
  type: "object",
  properties: {
    name: { type: "string" },
    items: { type: "string" },
    fields: fieldsSchema,
    key: {},
    where: {
      type: "object",
      additionalProperties: {
        type: "object",
        properties: {
          equals: { type: "string" },
          includes: { type: "string" },
        },
        additionalProperties: false,
      },
    },
    existing: { type: "string", enum: ["fire", "baseline"] },
    refire: { type: "string", enum: ["onReturn", "never"] },
    steps: { type: "array", items: { type: "object" } },
  },
  required: ["name", "items"],
  additionalProperties: false,
};

const stepSchema = {
  type: "object",
  properties: {
    tool: { type: "string" },
    arguments: { type: "object" },
  },
  required: ["tool"],
  additionalProperties: false,
};

const stepListSchema = { type: "array", items: { type: "object" } };

const conditionSchema = {
  type: "object",
  properties: {
    ...Object.fromEntries(
      CONDITION_KEYS.map((key) => [key, { type: "string" }]),
    ),
    state: { type: "string", enum: ["visible", "hidden", "present"] },
  },
  additionalProperties: false,
};

const ifSchema = {
  type: "object",
  properties: {
    condition: conditionSchema,
    then: stepListSchema,
    elseIf: {
      type: "array",
      items: {
        type: "object",
        properties: { condition: conditionSchema, then: stepListSchema },
        required: ["condition"],
        additionalProperties: false,
      },
    },
    else: stepListSchema,
  },
  required: ["condition"],
  additionalProperties: false,
};

const returnSchema = {
  type: "object",
  properties: {
    read: fieldsSchema,
    value: { type: "object" },
  },
  additionalProperties: false,
};

// The advertised schema leaves the handler's shape to the description and
// the docs: every listed property costs each model turn, and prepareHandlers
// checks the real shape.
export function handlersProperty() {
  return {
    type: "array",
    items: { type: "object" },
    description:
      "[{name, items: selector, steps}]: when an element matching items appears mid-batch (a cookie banner), run steps on it and go on. steps: if, click, hover, type, select, with selectors inside that element, and return, which stops the batch.",
  };
}

// A locator inside the item, or the item itself.
function scoped(ref, selector) {
  return selector ? `ref=${ref} >> ${selector}` : `ref=${ref}`;
}

function assertInsideItem(selector, path) {
  if (selector === undefined) {
    return;
  }
  if (/^\s*ref=/.test(selector) || parseFrameRef(selector)) {
    throw new Error(
      `${path} is looked for inside the handler's item, so it cannot be a ref`,
    );
  }
}

// A condition is about the item, or with selector about the first element
// that selector finds inside it. It is checked in the page in one go,
// without scrolling to it.
function prepareCondition(condition, path) {
  validateValue(path, condition, conditionSchema);
  assertInsideItem(condition.selector, `${path}.selector`);
  if (!CONDITION_KEYS.some((key) => condition[key] !== undefined)) {
    throw new Error(
      `${path} requires at least one of ${CONDITION_KEYS.join(", ")}`,
    );
  }
  const text = ["textEquals", "textIncludes", "textExcludes"].some(
    (key) => condition[key] !== undefined,
  );
  if (text && condition.state === "hidden") {
    throw new Error(
      `${path} textEquals, textIncludes, and textExcludes cannot be combined with state hidden`,
    );
  }
  return condition;
}

function prepareHandlerSteps(steps, context, pathPrefix, depth) {
  return steps.map((step, index) => {
    const stepPath = `${pathPrefix}[${index}]`;
    validateValue(stepPath, step, stepSchema);
    context.count += 1;
    if (context.count > MAX_HANDLER_STEPS) {
      throw new Error(
        `${context.path} allows at most ${MAX_HANDLER_STEPS} steps, counting steps inside if branches`,
      );
    }
    const path = `${stepPath}.arguments`;
    const stepArgs = step.arguments ?? {};

    if (step.tool === "if") {
      if (depth >= MAX_HANDLER_DEPTH) {
        throw new Error(`${path} nests if deeper than ${MAX_HANDLER_DEPTH}`);
      }
      validateValue(path, stepArgs, ifSchema);
      const branch = (source, branchPath) => ({
        condition: prepareCondition(
          source.condition,
          `${branchPath}.condition`,
        ),
        steps: prepareHandlerSteps(
          source.then ?? [],
          context,
          `${branchPath}.then`,
          depth + 1,
        ),
      });
      return {
        tool: "if",
        branches: [
          branch(stepArgs, path),
          ...(stepArgs.elseIf ?? []).map((source, branchIndex) =>
            branch(source, `${path}.elseIf[${branchIndex}]`),
          ),
        ],
        else: prepareHandlerSteps(
          stepArgs.else ?? [],
          context,
          `${path}.else`,
          depth + 1,
        ),
      };
    }

    if (step.tool === "return") {
      validateValue(path, stepArgs, returnSchema);
      for (const [name, spec] of Object.entries(stepArgs.read ?? {})) {
        assertInsideItem(spec.selector, `${path}.read.${name}.selector`);
      }
      return {
        tool: "return",
        read: stepArgs.read ?? {},
        value: stepArgs.value ?? {},
      };
    }

    if (!HANDLER_ACTIONS.has(step.tool)) {
      throw new Error(
        `${stepPath}.tool must be one of if, return, ${[...HANDLER_ACTIONS].join(", ")} in a handler`,
      );
    }
    if (stepArgs.sessionId !== undefined) {
      throw new Error(`${path}.sessionId is not allowed`);
    }
    if (stepArgs.x !== undefined || stepArgs.y !== undefined) {
      throw new Error(
        `${path} cannot use x and y: a handler acts on its item or on an element inside it`,
      );
    }
    if (stepArgs.timeoutMs !== undefined) {
      throw new Error(
        `${path}.timeoutMs is not allowed: a handler's action waits the default time for its element`,
      );
    }
    assertInsideItem(stepArgs.selector, `${path}.selector`);
    const tool = context.getTools().get(step.tool);
    const placeholder = {
      ...stepArgs,
      selector: scoped("e0", stepArgs.selector),
      sessionId: context.sessionId,
    };
    validateValue(path, placeholder, tool.definition.inputSchema);
    tool.validate?.(placeholder);
    return { tool: step.tool, args: stepArgs };
  });
}

// Validates run_steps' handlers before anything runs.
export function prepareHandlers(handlers, { getTools, sessionId }) {
  const path = "arguments.handlers";
  if (handlers.length > MAX_HANDLERS) {
    throw new Error(`${path} allows at most ${MAX_HANDLERS} handlers`);
  }
  const names = new Set();
  return handlers.map((handler, index) => {
    const handlerPath = `${path}[${index}]`;
    validateValue(handlerPath, handler, handlerSchema);
    if (!NAME_PATTERN.test(handler.name)) {
      throw new Error(
        `${handlerPath}.name must be lowercase letters, digits, ., _ or -, at most 64 characters`,
      );
    }
    if (names.has(handler.name)) {
      throw new Error(`${handlerPath}.name repeats ${handler.name}`);
    }
    names.add(handler.name);
    if (!handler.items.trim() || /^\s*ref=/.test(handler.items)) {
      throw new Error(
        `${handlerPath}.items must be a selector for elements that may appear, not a ref`,
      );
    }
    if (parseFrameRef(handler.items)) {
      throw new Error(`${handlerPath}.items cannot reach into a frame`);
    }

    const fields = handler.fields ?? { text: {} };
    if (Object.keys(fields).length === 0) {
      throw new Error(`${handlerPath}.fields must name at least one field`);
    }
    for (const [name, spec] of Object.entries(fields)) {
      assertInsideItem(spec.selector, `${handlerPath}.fields.${name}.selector`);
    }
    for (const name of Object.keys(handler.where ?? {})) {
      if (!(name in fields)) {
        throw new Error(`${handlerPath}.where.${name} is not one of fields`);
      }
    }
    let key = handler.key ?? Object.keys(fields);
    if (key !== "presence") {
      if (
        !Array.isArray(key) ||
        key.length === 0 ||
        key.some((name) => typeof name !== "string" || !(name in fields))
      ) {
        throw new Error(
          `${handlerPath}.key must be "presence" or a list of names from fields`,
        );
      }
      key = [...key];
    }

    if (handler.steps?.length === 0) {
      throw new Error(
        `${handlerPath}.steps must have a step; leave steps out for a handler that returns when it fires`,
      );
    }

    return {
      name: handler.name,
      items: handler.items,
      fields,
      where: handler.where ?? {},
      key,
      existing: handler.existing ?? "fire",
      refire: handler.refire ?? "onReturn",
      steps: handler.steps
        ? prepareHandlerSteps(
            handler.steps,
            { count: 0, path: handlerPath, getTools, sessionId },
            `${handlerPath}.steps`,
            0,
          )
        : null,
    };
  });
}

// Thrown through the step that was waiting when a handler returns: the
// batch stops there.
export class HandlerStop extends Error {
  constructor(name, detail) {
    super(`stopped by handler ${name}`);
    this.handler = name;
    this.detail = detail;
  }
}

// A handler step failed. The step that was waiting fails with this.
export class HandlerFailure extends Error {
  constructor(name, cause) {
    super(`handler ${name}: ${cause.message}`, { cause });
    this.handler = name;
  }
}

// The page is no longer on the origin the handlers were pinned to: nothing
// was read from it and nothing done.
export class LeftOrigin extends Error {
  constructor(from, to) {
    super(`the tab left ${from} for ${to}`);
    this.from = from;
    this.to = to;
  }
}

// The item a reaction was started for is gone or is no longer the same.
class StaleItem extends Error {}

function isStaleRef(message) {
  return /\b(Stale|Unknown) ref /.test(String(message ?? ""));
}

// The handlers of one run_steps batch: what each has seen, and what they
// did. check() takes one reading of the page and reacts to what is new.
export class HandlerSet {
  constructor({
    handlers,
    sessionId,
    browserAdapter,
    getTools,
    signal,
    readTimeoutMs = HANDLER_READ_TIMEOUT_MS,
  }) {
    this.signal = signal;
    this.readTimeoutMs = readTimeoutMs;
    this.sessionId = sessionId;
    this.browserAdapter = browserAdapter;
    this.getTools = getTools;
    this.entries = handlers.map((handler) => ({
      handler,
      // key -> whether the last reading still had it
      seen: new Map(),
      baselined: false,
      runs: [],
      off: false,
      truncated: false,
    }));
    this.documentId = null;
    // Set while a watch step waits: readings elsewhere are refused.
    this.origin = null;
    // Set when a reading was given up on: whatever it still does must not
    // act on the page.
    this.halted = false;
    this.handled = new Map();
    this.ignored = 0;
    this.stale = 0;
    this.faults = [];
    this.checking = false;
  }

  fault(entry, kind, detail = {}) {
    this.faults.push({ name: entry.handler.name, kind, ...detail });
  }

  halt() {
    this.halted = true;
  }

  // No reading, reaction or action starts once the call was told to stop.
  get stopped() {
    return this.halted || this.signal?.aborted === true;
  }

  pinOrigin(origin) {
    this.origin = origin;
  }

  turnOff(names) {
    for (const entry of this.entries) {
      if (names.includes(entry.handler.name)) {
        entry.off = true;
      }
    }
  }

  // Whether any of these handlers can still fire.
  viable(names) {
    return this.entries.some(
      (entry) => names.includes(entry.handler.name) && !entry.off,
    );
  }

  // The page's answer to a reading, or null when the call was told to stop
  // meanwhile. A reading that does not answer in time fails. Either way it
  // is given up on, and the set is halted so that nothing acts on the page
  // when the answer does come.
  async readPage(work) {
    // Dropped when it answers too late, whatever it answers.
    work.catch(() => {});
    const signal = this.signal;
    let timer;
    let onAbort;
    try {
      return await Promise.race([
        work,
        new Promise((resolve, reject) => {
          timer = setTimeout(() => {
            this.halt();
            reject(
              new Error(
                `the page did not answer a handler reading within ${this.readTimeoutMs}ms`,
              ),
            );
          }, this.readTimeoutMs);
        }),
        new Promise((resolve) => {
          if (!signal) {
            return;
          }
          onAbort = () => {
            this.halt();
            resolve(null);
          };
          if (signal.aborted) {
            onAbort();
          } else {
            signal.addEventListener("abort", onAbort, { once: true });
          }
        }),
      ]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  // A handler step that failed where no batch step was waiting for it.
  noteFailure(error) {
    this.faults.push({
      ...(error.handler ? { name: error.handler } : {}),
      kind: "steps-failed",
      error: error.message,
    });
  }

  // Whether any handler acted on the page. Throws HandlerStop when one
  // returns, and an error naming the handler when one of its steps fails.
  async check() {
    const active = this.entries.filter((entry) => !entry.off);
    if (this.checking || active.length === 0 || this.stopped) {
      return false;
    }
    this.checking = true;
    try {
      const reading = await this.readPage(
        this.browserAdapter.readTriggers(
          this.sessionId,
          active.map(({ handler }) => ({
            name: handler.name,
            items: handler.items,
            fields: handler.fields,
            where: handler.where,
            key: handler.key,
          })),
          this.origin ? { origin: this.origin } : {},
        ),
      );
      if (!reading) {
        return false;
      }
      if (this.stopped) {
        return false;
      }
      if (this.origin && reading.origin !== this.origin) {
        throw new LeftOrigin(this.origin, reading.origin);
      }
      // In a new document nothing seen before is still there: what looks
      // the same, such as the cookie banner of the next page, is new.
      const documentId = reading.documentId ?? null;
      if (documentId !== this.documentId) {
        this.documentId = documentId;
        for (const { seen } of this.entries) {
          for (const key of seen.keys()) {
            seen.set(key, false);
          }
        }
      }
      let acted = false;
      for (const [index, entry] of active.entries()) {
        acted = (await this.react(entry, reading.triggers[index])) || acted;
      }
      return acted;
    } finally {
      this.checking = false;
    }
  }

  async react(entry, read) {
    const { handler, seen } = entry;
    if (read.error) {
      entry.off = true;
      this.fault(entry, "invalid-items", { error: read.error });
      return false;
    }
    if (read.items.length === 0 && read.invalid > 0) {
      entry.off = true;
      this.fault(entry, "invalid-items", {
        error: `${read.invalid} items have no value for a key field`,
      });
      return false;
    }
    if (read.truncated && !entry.truncated) {
      entry.truncated = true;
      this.fault(entry, "item-limit", {
        error: "more elements match items than one check reads",
      });
    }

    const current = new Set(read.items.map((item) => item.key));
    const fresh = read.items.filter((item) => {
      const present = seen.get(item.key);
      return (
        present === undefined ||
        (present === false && handler.refire === "onReturn")
      );
    });
    // A reading that left elements out does not show that a key is gone.
    const complete = !read.truncated && !(read.invalid > 0);
    for (const key of seen.keys()) {
      if (current.has(key)) {
        seen.set(key, true);
      } else if (complete) {
        seen.set(key, false);
      }
    }
    const baseline = !entry.baselined && handler.existing === "baseline";
    entry.baselined = true;
    if (baseline || fresh.length > HANDLER_BURST) {
      for (const item of fresh) {
        seen.set(item.key, true);
      }
      if (!baseline) {
        entry.off = true;
        this.fault(entry, "burst", { dropped: fresh.length });
      }
      return false;
    }

    let acted = false;
    for (const item of fresh) {
      // Told to stop: nothing more is started, and what was not reacted to
      // stays new.
      if (this.stopped) {
        break;
      }
      seen.set(item.key, true);
      // An earlier reaction in this check may have changed the page.
      if (!(await this.isFresh(handler, item))) {
        seen.delete(item.key);
        this.stale += 1;
        continue;
      }
      if (!handler.steps) {
        throw new HandlerStop(handler.name, { fields: item.fields });
      }
      const now = Date.now();
      entry.runs = entry.runs.filter((at) => now - at < HANDLER_RUNS_WINDOW_MS);
      if (entry.runs.length >= HANDLER_MAX_RUNS) {
        entry.off = true;
        this.fault(entry, "max-runs", { runs: entry.runs.length });
        break;
      }
      entry.runs.push(now);

      const outcome = await this.runSteps(handler, item);
      if (outcome === "handled") {
        acted = true;
        this.handled.set(
          handler.name,
          (this.handled.get(handler.name) ?? 0) + 1,
        );
      } else if (outcome === "stale") {
        // Nothing was sent to it, so it may fire again.
        seen.delete(item.key);
        this.stale += 1;
      } else {
        this.ignored += 1;
      }
    }
    return acted;
  }

  // The item as it is now. In another document than the one the reading
  // was taken in, whatever its ref names there is not the item.
  async readItem(item, query) {
    // Bounded as a reading is; told to stop meanwhile, the item counts as
    // gone, so nothing is sent to it.
    const now = await this.readPage(
      this.browserAdapter.readTriggerItem(this.sessionId, item.ref, query),
    );
    if (!now) {
      return { found: false };
    }
    return now.found && (now.documentId ?? null) !== this.documentId
      ? { found: false }
      : now;
  }

  // Whether the item is still in the page, passes the handler's where, and
  // has the key the reading saw.
  async isFresh(handler, item) {
    const now = await this.readItem(item, {
      trigger: {
        fields: handler.fields,
        where: handler.where,
        key: handler.key,
      },
    });
    return Boolean(now.found && now.passes && now.key === item.key);
  }

  // "handled" when an action was sent, "ignored" when none was, "stale"
  // when the item went away or changed before anything was sent.
  async runSteps(handler, item) {
    let dispatched = false;
    // True right after a check that found the item as the reading saw it.
    let fresh = true;
    // Before anything is sent the item must be the one the reading saw.
    // Once the reaction has acted on it, its own actions may have changed
    // its text, so it only has to be there still.
    const ensureItem = async () => {
      if (this.stopped) {
        throw new StaleItem();
      }
      const ok = dispatched
        ? (await this.readItem(item, {})).found
        : await this.isFresh(handler, item);
      // Told to stop while that was being read: nothing more is sent.
      if (!ok || this.stopped) {
        throw new StaleItem();
      }
      fresh = true;
    };

    const run = async (steps) => {
      for (const step of steps) {
        if (step.tool === "if") {
          let chosen = step.else;
          for (const branch of step.branches) {
            const now = await this.readItem(item, {
              condition: branch.condition,
            });
            fresh = false;
            if (!now.found) {
              throw new StaleItem();
            }
            if (now.error) {
              throw new Error(now.error);
            }
            if (now.matched) {
              chosen = branch.steps;
              break;
            }
          }
          const returned = await run(chosen);
          if (returned) {
            return returned;
          }
        } else if (step.tool === "return") {
          if (!fresh) {
            await ensureItem();
          }
          let read = {};
          if (Object.keys(step.read).length > 0) {
            const now = await this.readItem(item, {
              trigger: { fields: step.read, where: {}, key: "presence" },
            });
            if (!now.found) {
              throw new StaleItem();
            }
            if (now.error) {
              throw new Error(now.error);
            }
            read = now.fields;
          }
          return { ...read, ...step.value };
        } else {
          if (!fresh) {
            await ensureItem();
          }
          // Told to stop, possibly while that check was being made: nothing
          // more is sent.
          if (this.stopped) {
            throw new StaleItem();
          }
          // The action retries while its element is missing or covered, and
          // only before it sends input; the item is checked again right
          // before each later try.
          const result = await this.getTools()
            .get(step.tool)
            .handler(
              {
                ...step.args,
                selector: scoped(item.ref, step.args.selector),
                sessionId: this.sessionId,
              },
              {
                reportChanges: false,
                beforeRetry: ensureItem,
                signal: this.signal,
              },
            );
          fresh = false;
          if (result?.found === false) {
            if (isStaleRef(result.error)) {
              throw new StaleItem();
            }
            throw new Error(
              result.error ??
                `no element matches ${step.args.selector ?? "the item"} inside the item`,
            );
          }
          dispatched = true;
        }
      }
      return null;
    };

    let returned;
    try {
      returned = await run(handler.steps);
    } catch (error) {
      if (error instanceof StaleItem || isStaleRef(error.message)) {
        // After an action of its own, the item going away is the usual end
        // of a reaction, a closed dialog, and the key stays seen.
        return dispatched ? "handled" : "stale";
      }
      throw new HandlerFailure(handler.name, error);
    }
    if (returned) {
      throw new HandlerStop(handler.name, { fields: item.fields, returned });
    }
    return dispatched ? "handled" : "ignored";
  }

  // What the handlers did, for the batch result; empty parts are left out.
  summary() {
    return {
      ...(this.handled.size > 0
        ? { handled: Object.fromEntries(this.handled) }
        : {}),
      ...(this.ignored > 0 ? { ignored: this.ignored } : {}),
      ...(this.stale > 0 ? { stale: this.stale } : {}),
      ...(this.faults.length > 0 ? { handlerFaults: this.faults } : {}),
    };
  }
}

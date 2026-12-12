import { validateValue } from "./json-schema.mjs";
import { parseFrameRef, startsWithRef } from "./page-context.mjs";
import { withinUrlPrefix } from "./url-prefix.mjs";

export const MAX_HANDLERS = 5;

export const MAX_HANDLER_STEPS = 20;

export const MAX_HANDLER_DEPTH = 3;

// More new items than this from one handler in one check is a fault, not
// that many reactions: the key is unstable, or the page changed shape.
export const HANDLER_BURST = 5;

// A watch that resumes from saved keys takes this many new items in its
// first reading as what came while it was away; more is a late burst.
export const HANDLER_LATE = 20;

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
    path: { type: "string" },
  },
  additionalProperties: false,
};

const fieldsSchema = { type: "object", additionalProperties: fieldSchema };

const handlerSchema = {
  type: "object",
  properties: {
    name: { type: "string" },
    source: { type: "string", enum: ["page", "fetch"] },
    fetch: {
      type: "object",
      properties: {
        url: { type: "string" },
        everyMs: { type: "integer" },
        outsidePrefix: { type: "boolean" },
      },
      required: ["url"],
      additionalProperties: false,
    },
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
  if (startsWithRef(selector)) {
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

// A trigger that reads an endpoint of the page's own site (source:
// "fetch"): how often at least and at most and by default, how large an
// answer and how long a wait, how many failures in a row end the watch,
// and how deep a path goes.
export const ENDPOINT_LIMITS = {
  minEveryMs: 10_000,
  maxEveryMs: 3_600_000,
  everyMs: 60_000,
  maxBytes: 2 * 1024 * 1024,
  timeoutMs: 8000,
  failures: 5,
  pathSteps: 8,
  urlChars: 2000,
  fields: 20,
};

// A path into what an endpoint answers, as the steps it takes: "$", then
// ".name" for an object's member and "[3]" for a list's place. No
// wildcards, filters or expressions: the page is sent steps, never a
// text to read as one.
function parsePath(text, where) {
  const steps = [];
  const pattern = /\.([A-Za-z0-9_-]+)|\[(0|[1-9][0-9]{0,3})\]/y;
  if (typeof text === "string" && text.startsWith("$")) {
    pattern.lastIndex = 1;
    while (pattern.lastIndex < text.length) {
      const match = pattern.exec(text);
      if (!match) {
        steps.length = ENDPOINT_LIMITS.pathSteps + 1;
        break;
      }
      steps.push(match[1] ?? Number(match[2]));
    }
    if (steps.length <= ENDPOINT_LIMITS.pathSteps) {
      return steps;
    }
  }
  throw new Error(
    `${where} must be a path into the answer: $, then up to ${ENDPOINT_LIMITS.pathSteps} steps of .name (letters, digits, _ and -) or [number], such as $.issues or $.fields.updated`,
  );
}

// A trigger whose items are the entries of a list an endpoint answers
// with, checked. There is no element: no selector, no attribute, no step.
function prepareEndpointTrigger(handler, handlerPath) {
  const {
    minEveryMs,
    maxEveryMs,
    everyMs: defaultEveryMs,
    urlChars,
  } = ENDPOINT_LIMITS;
  if (!handler.fetch) {
    throw new Error(
      `${handlerPath}.fetch is needed with source "fetch": { "url": "/api/items" }`,
    );
  }
  const {
    url,
    everyMs = defaultEveryMs,
    outsidePrefix = false,
  } = handler.fetch;
  // From the site's root, or whole: a path that is read from where the
  // page happens to be would lead elsewhere as the page moves.
  if (
    url.length > urlChars ||
    !(/^\/(?!\/)/.test(url.trim()) || /^https?:\/\//i.test(url.trim()))
  ) {
    throw new Error(
      `${handlerPath}.fetch.url must be a path from the site's root (/api/items) or a whole address of the page's own site, of at most ${urlChars} characters`,
    );
  }
  if (everyMs < minEveryMs || everyMs > maxEveryMs) {
    throw new Error(
      `${handlerPath}.fetch.everyMs is in milliseconds, ${minEveryMs} to ${maxEveryMs} (${defaultEveryMs} when left out)`,
    );
  }
  if (handler.steps !== undefined) {
    throw new Error(
      `${handlerPath}.steps: a trigger that reads an endpoint has no element to act on or read, so it takes no steps`,
    );
  }
  const fields = handler.fields ?? {};
  if (Object.keys(fields).length === 0) {
    throw new Error(
      `${handlerPath}.fields must name at least one field, each with the path to its value in an entry: { "id": { "path": "$.id" } }`,
    );
  }
  if (Object.keys(fields).length > ENDPOINT_LIMITS.fields) {
    throw new Error(
      `${handlerPath}.fields allows at most ${ENDPOINT_LIMITS.fields} fields for a trigger that reads an endpoint`,
    );
  }
  const fieldPaths = {};
  for (const [name, spec] of Object.entries(fields)) {
    if (name === "__proto__") {
      throw new Error(`${handlerPath}.fields cannot name a field __proto__`);
    }
    if (spec.selector !== undefined || spec.attr !== undefined) {
      throw new Error(
        `${handlerPath}.fields.${name} takes path, not selector or attr: its trigger reads an endpoint's answer`,
      );
    }
    fieldPaths[name] = parsePath(
      spec.path,
      `${handlerPath}.fields.${name}.path`,
    );
  }
  return {
    source: "fetch",
    fetch: { url: url.trim(), everyMs, outsidePrefix },
    itemsPath: parsePath(handler.items, `${handlerPath}.items`),
    fields,
    fieldPaths,
  };
}

// Validates run_steps' handlers before anything runs. A trigger that
// reads an endpoint is for what lives longer than one call: taken only
// with allowEndpoints.
export function prepareHandlers(
  handlers,
  { getTools, sessionId, path = "arguments.handlers", allowEndpoints = false },
) {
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
    // An endpoint's entries in place of the page's elements.
    let endpoint = null;
    if (handler.source === "fetch") {
      if (!allowEndpoints) {
        throw new Error(
          `${handlerPath}.source: a trigger that reads an endpoint is for the watch tool and the watch command, which live longer than one call`,
        );
      }
      endpoint = prepareEndpointTrigger(handler, handlerPath);
    } else if (handler.fetch !== undefined) {
      throw new Error(`${handlerPath}.fetch goes with "source": "fetch"`);
    }
    if (endpoint) {
      // Its items is a path, checked above.
    } else if (!handler.items.trim() || startsWithRef(handler.items)) {
      throw new Error(
        `${handlerPath}.items must be a selector for elements that may appear, not a ref`,
      );
    }
    if (!endpoint && parseFrameRef(handler.items)) {
      throw new Error(`${handlerPath}.items cannot reach into a frame`);
    }

    const fields = endpoint?.fields ?? handler.fields ?? { text: {} };
    if (Object.keys(fields).length === 0) {
      throw new Error(`${handlerPath}.fields must name at least one field`);
    }
    for (const [name, spec] of Object.entries(endpoint ? {} : fields)) {
      if (spec.path !== undefined) {
        throw new Error(
          `${handlerPath}.fields.${name}.path is for a trigger that reads an endpoint ("source": "fetch")`,
        );
      }
      assertInsideItem(spec.selector, `${handlerPath}.fields.${name}.selector`);
    }
    for (const name of Object.keys(handler.where ?? {})) {
      if (!Object.hasOwn(fields, name)) {
        throw new Error(`${handlerPath}.where.${name} is not one of fields`);
      }
    }
    let key = handler.key ?? Object.keys(fields);
    if (key !== "presence") {
      if (
        !Array.isArray(key) ||
        key.length === 0 ||
        key.some(
          (name) => typeof name !== "string" || !Object.hasOwn(fields, name),
        )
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
      ...(endpoint
        ? {
            source: "fetch",
            fetch: endpoint.fetch,
            itemsPath: endpoint.itemsPath,
            fieldPaths: endpoint.fieldPaths,
          }
        : {}),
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

// One address is asked by one at a time, and not again until the
// shortest interval after that request was over, by all who share a gate,
// however many triggers and watches name it. Those who wait for it are
// served in the order they came: none is passed over for one that came
// later, and none waits for one that is gone.
export class EndpointGate {
  constructor({
    everyMs = ENDPOINT_LIMITS.minEveryMs,
    // How long the one whose turn it is may leave a free address unasked
    // before the next takes it: where it has not come at all, and where
    // it has come and is still at what it does before it asks.
    claimMs = 2000,
    holdMs = 30_000,
    // When one who found the address free, and is not next, comes back.
    retryMs = 250,
    // A request that is not over by then is taken to be lost.
    busyMs = 60_000,
    now = () => performance.now(),
  } = {}) {
    Object.assign(this, { everyMs, claimMs, holdMs, retryMs, busyMs, now });
    // address -> { lastAt, busy: Set of { who, since },
    //              waiting: [{ who, alive, comingAt }] }
    this.addresses = new Map();
  }

  state(address) {
    let state = this.addresses.get(address);
    if (!state) {
      state = { lastAt: -Infinity, busy: new Set(), waiting: [] };
      this.addresses.set(address, state);
    }
    return state;
  }

  // who is at the look in which it means to ask: while it waits for its
  // turn, the turn is kept for it that much longer.
  coming(address, who) {
    const waiter = this.addresses
      .get(address)
      ?.waiting.find((each) => each.who === who);
    if (waiter && waiter.comingAt === undefined) {
      waiter.comingAt = this.now();
    }
  }

  // { ok: true, done, undo } when who may ask now: done says the request
  // is over (the next is counted from then), undo that none was made
  // after all. Else { ok: false, at }: when to come back. first is a
  // request that is not held back, and counts as an asking for those
  // after it.
  take(
    address,
    who,
    { first = false, alive = () => true, busy = () => false } = {},
  ) {
    const now = this.now();
    this.forget(now);
    const state = this.state(address);
    for (const turn of state.busy) {
      if (now - turn.since >= this.busyMs) {
        state.busy.delete(turn);
      }
    }
    // Asked by somebody now: by each whose request is not over, a first
    // request beside another's included.
    const asking = state.busy.size > 0;
    const freeAt = state.lastAt + this.everyMs;
    // Those that are gone wait no more; nor does the one at the head who
    // has left a free address unasked for too long.
    state.waiting = state.waiting.filter((waiter, index) => {
      if (waiter.who === who) {
        return true;
      }
      if (!waiter.alive()) {
        return false;
      }
      if (index > 0 || asking) {
        return true;
      }
      // (One that is at a look now is on its way: it asks when that
      // look is over, at the start of its next.)
      if (waiter.comingAt === undefined && waiter.busy()) {
        waiter.comingAt = now;
      }
      const overdue =
        waiter.comingAt === undefined
          ? now >= freeAt + this.claimMs
          : now >= Math.max(waiter.comingAt, freeAt) + this.holdMs;
      return !overdue;
    });
    const place = state.waiting.findIndex((waiter) => waiter.who === who);
    const free = !asking && now >= freeAt;
    if (first || (free && (state.waiting.length === 0 || place === 0))) {
      if (place >= 0) {
        state.waiting.splice(place, 1);
      }
      const mine = { who, since: now };
      state.busy.add(mine);
      let over = false;
      // lastAt is when a request was last over, and only that: a turn
      // that asked nothing changes nothing another's request has set.
      const end = (asked) => {
        if (over) {
          return;
        }
        over = true;
        state.busy.delete(mine);
        if (asked) {
          state.lastAt = Math.max(state.lastAt, this.now());
        }
      };
      return { ok: true, done: () => end(true), undo: () => end(false) };
    }
    if (place < 0) {
      state.waiting.push({ who, alive, busy, comingAt: undefined });
    }
    const head = state.waiting[0];
    return {
      ok: false,
      at: asking
        ? // Not before a whole interval from now: it is still being asked.
          now + this.everyMs
        : now < freeAt
          ? freeAt
          : // Free, and another's turn: soon, or a little later where
            // that one is on its way.
            now + (head?.comingAt === undefined ? this.retryMs : 1000),
    };
  }

  // who waits no more, wherever it waited.
  leave(who) {
    for (const state of this.addresses.values()) {
      state.waiting = state.waiting.filter((waiter) => waiter.who !== who);
    }
  }

  // Addresses nobody waits for, asked long ago, are of no use to anyone.
  forget(now) {
    if (this.addresses.size < 64) {
      return;
    }
    for (const [address, state] of this.addresses) {
      if (
        state.busy.size === 0 &&
        state.waiting.every((waiter) => !waiter.alive()) &&
        now - state.lastAt >= this.everyMs
      ) {
        this.addresses.delete(address);
      }
    }
  }
}

// The address an endpoint trigger asks, settled against the origin its
// watch is pinned to: of that origin and no other, with no user name,
// and under urlPrefix where the watch has one, unless the trigger says
// that its endpoint lies outside it. It is asked as settled here, however
// the page's own address changes afterwards. Throws for one that is not.
export function settleEndpoint(handler, origin, urlPrefix, where) {
  let url;
  try {
    url = new URL(handler.fetch.url, `${origin}/`);
  } catch {
    throw new Error(`${where} is not an address`);
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.origin !== origin ||
    url.username !== "" ||
    url.password !== ""
  ) {
    throw new Error(
      `${where} must be an address of the page's own site (${origin}): a watch asks no other for anything`,
    );
  }
  if (urlPrefix && !handler.fetch.outsidePrefix) {
    if (!withinUrlPrefix(url.href, urlPrefix)) {
      throw new Error(
        `${where} is outside urlPrefix. Where the endpoint is meant to lie elsewhere on the site, say so: "outsidePrefix": true in fetch`,
      );
    }
    // Under the prefix as the address is written, and as a server may
    // read it: some take an encoded slash for a slash, and "..;" for "..".
    if (/%2f|%5c|;/i.test(url.pathname)) {
      throw new Error(
        `${where} has an encoded slash or a ";" in its path, which a server may read as a way out of urlPrefix. Where the endpoint is meant to be so, say so: "outsidePrefix": true in fetch`,
      );
    }
  }
  url.hash = "";
  return url.href;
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

// A handler step failed. The step that was waiting fails with this. acted
// says that one of the handler's own actions had been started by then.
export class HandlerFailure extends Error {
  constructor(name, cause, acted = false) {
    super(`handler ${name}: ${cause.message}`, { cause });
    this.handler = name;
    this.acted = acted;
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

// A reading the page did not answer in time.
export class ReadingTimedOut extends Error {}

// A trigger's endpoint failed so many times in a row: not something the
// next look mends, however well the page's own elements are read.
export class EndpointFailing extends Error {}

// A reading that was under way while the page's document was replaced:
// the browser gives it up ("Inspected target navigated or closed", an
// execution context that is gone). Nothing was read and nothing done, and
// the next look reads what came instead. A tab that was closed fails the
// same way, so whoever looks again does so a few times only.
export class ReadingInterrupted extends Error {}
const DOCUMENT_REPLACED = /context|navigat|destroyed/i;

// What the page says is wrong with a step on an item, such as a selector
// that cannot be used: the step's own failure, not a failed reading.
class ItemStepError extends Error {}

// The item a reaction was started for is gone or is no longer the same.
class StaleItem extends Error {}

// A reading failed after a reaction had acted on its item: the reading
// fails with the cause, and the item is not new again.
class FailedAfterActing extends Error {}

// An action of a watch's reaction that the browser did not answer in time.
// What it may still do cannot be taken back, so the watch ends on it.
export class ActionUnanswered extends Error {}

// The page's own words for a ref whose element is gone (resolveRef in
// page-script.mjs), at the start of the message, or after the words that
// name the ref as a part of a longer locator. A selector that quotes them
// further in is not one.
function isStaleRef(message) {
  return /^(Part "ref=[^" ]+" of the locator: )?(Stale ref \S+: its element left|Unknown ref \S+: refs come from )/.test(
    String(message ?? ""),
  );
}

// What the page answers an action on the tab of a watch that acts, when
// the tab has moved outside the watch's pages since the item was read.
// An action refused, on the tab of a watch that acts, before it had sent
// anything (NOTHING_SENT in cdp-client.mjs): the item is read again later.
// Refused further on, part of it may have been sent, and it is a failure.
function sentNothing(error) {
  return error?.code === "NOTHING_SENT" && isOutsidePin(error.message);
}

function isOutsidePin(message) {
  return /^the tab is outside the pages its watch is pinned to/.test(
    String(message ?? ""),
  );
}

// The handlers of one run_steps batch: what each has seen, and what they
// did. check() takes one reading of the page and reacts to what is new.
//
// A watch that outlives a call (the watch tool) uses the same set with
// onFire, which changes three things. A handler that returns does not stop
// anything: onFire is told, and the rest of the reading is used. An item's
// key is its identity across documents: a reload does not make what was
// seen new again, and a key counts as gone only once it was seen in the
// current document and then is not, so a document read while it still
// renders does not empty the list. And a reading that does not answer in
// time is given up on without halting the set: what was waiting for it
// ends with that failure, so nothing goes on to act.
//
// Where such a watch's steps act, an item is done with once one of its
// actions has been started: whatever fails after that, the action or a
// reading, the item does not fire again, so no action is sent twice.
//
// A watch that keeps what it has seen between runs gives memory: for each
// handler what it knows already, and how its keys are told apart (a keyed
// hash, so that what is saved holds no page text). A handler that resumed
// fires nothing while holding is set, which is while its watch is being
// armed; its first reading after that is its late reading, of what came
// while nobody was looking. checkpoint is waited for where what is kept
// must be on disk before the watch goes on: before a reaction's first
// action, so that its key is written down before anything is sent, and
// before anything fires for a key that is back, so that its having been
// gone is. onChange is told after each reading.
export class HandlerSet {
  constructor({
    handlers,
    sessionId,
    browserAdapter,
    getTools,
    signal,
    readTimeoutMs = HANDLER_READ_TIMEOUT_MS,
    actionTimeoutMs = null,
    turn = null,
    turnMs = null,
    onFire = null,
    onFault = null,
    memory = null,
    checkpoint = null,
    onChange = null,
    endpointGate = null,
    spent = null,
  }) {
    this.onFire = onFire;
    // Who may ask an endpoint's address when: shared by the watches of
    // one server.
    this.endpointGate = endpointGate;
    // For a watch that its first item uses up: whether it has reported
    // one. The reading that did is its last: no other is begun in the
    // same look.
    this.spent = spent;
    this.checkpoint = checkpoint;
    // Whether somebody keeps what this set has seen or done.
    this.keeps = memory !== null;
    this.onChange = onChange;
    this.holding = false;
    // The item being reacted to right now, until its report is told or
    // its reaction is about to act: whoever keeps the keys does not keep
    // this one yet.
    this.firing = null;
    // With onFire: how long one action of a reaction may take in all.
    this.actionTimeoutMs = actionTimeoutMs;
    // For a watch that acts on a tab the caller attached: turn() resolves
    // once no call is on the tab, to { run, release }, and the reaction
    // then has turnMs in all.
    this.turn = turn;
    this.turnMs = turnMs;
    // Told of each fault as it is noted, so that it keeps its place among
    // what onFire is told.
    this.onFault = onFault;
    this.signal = signal;
    // A set that is told to stop waits for no address any more.
    if (endpointGate && signal) {
      signal.addEventListener(
        "abort",
        () => {
          for (const entry of this.entries ?? []) {
            endpointGate.leave(entry);
          }
        },
        { once: true },
      );
    }
    this.readTimeoutMs = readTimeoutMs;
    this.sessionId = sessionId;
    this.browserAdapter = browserAdapter;
    this.getTools = getTools;
    this.entries = handlers.map((handler, index) => {
      const kept = memory?.[index] ?? null;
      const resumed = kept?.resumed === true;
      return {
        handler,
        // key -> whether the last reading still had it. With memory the
        // keys are ids, from the one seen longest ago to the latest.
        seen: kept?.seen ?? new Map(),
        // With onFire: the keys seen in the current document.
        here: new Set(),
        idOf: kept?.idOf ?? null,
        cap: kept?.cap ?? null,
        // With memory: the keys a reaction was about to act on, those
        // memory brings along included. They are kept as seen whatever
        // else is known of them.
        acted: new Set(kept?.acted ?? []),
        // What it knew already stands in for a baseline.
        resumed,
        late: resumed,
        baselined: resumed,
        runs: kept?.runs ?? [],
        off: kept?.off === true,
        truncated: false,
        // For a trigger that reads an endpoint: the address it asks, once
        // that is settled; when it is asked next, by a clock that does
        // not jump; whether it has answered yet; and how many times in a
        // row it has not.
        endpoint: null,
        dueAt: 0,
        answered: false,
        failed: 0,
        // A request the page has not answered yet; and the answer given
        // while the watch was being armed, where that is still to be told.
        asking: false,
        held: null,
      };
    });
    this.documentId = null;
    // Set while a watch step waits: readings elsewhere are refused.
    this.origin = null;
    this.urlPrefix = null;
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
    const fault = { name: entry.handler.name, kind, ...detail };
    this.faults.push(fault);
    this.onFault?.(fault);
  }

  halt() {
    this.halted = true;
  }

  // No reading, reaction or action starts once the call was told to stop.
  get stopped() {
    return this.halted || this.signal?.aborted === true;
  }

  // With urlPrefix, pinned more narrowly: to the pages of the origin whose
  // URL starts with it.
  pinOrigin(origin, urlPrefix = null) {
    this.origin = origin;
    this.urlPrefix = origin ? urlPrefix : null;
  }

  // What a reading tells the page to check before it reads.
  get pin() {
    return this.origin
      ? {
          origin: this.origin,
          ...(this.urlPrefix ? { urlPrefix: this.urlPrefix } : {}),
        }
      : {};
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
            if (!this.onFire) {
              this.halt();
            }
            reject(
              new ReadingTimedOut(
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
  noteFailure(error, detail = {}) {
    const fault = {
      ...(error.handler ? { name: error.handler } : {}),
      kind: "steps-failed",
      error: error.message,
      ...detail,
    };
    // A batch reports its faults at its end. A watch is told of each as
    // it happens and may live long: it keeps none of these.
    if (!this.onFire) {
      this.faults.push(fault);
    }
    this.onFault?.(fault);
  }

  // Whether any handler acted on the page. Throws HandlerStop when one
  // returns, and an error naming the handler when one of its steps fails.
  async check() {
    const active = this.entries.filter((entry) => !entry.off);
    // The page's elements are read at every check; an endpoint is asked
    // when its time has come, and no sooner.
    const ofPage = active.filter((entry) => entry.handler.source !== "fetch");
    const ofEndpoints = active.filter(
      (entry) => entry.handler.source === "fetch",
    );
    const now = performance.now();
    // What an endpoint answered while its watch was being armed, where
    // that is still to be told: told first, from that answer.
    const held = this.holding
      ? []
      : ofEndpoints.filter((entry) => entry.held !== null);
    const due = ofEndpoints.filter(
      (entry) => !held.includes(entry) && now >= entry.dueAt,
    );
    if (this.checking) {
      return false;
    }
    // Whether this check saw the tab inside its pin: it read the page, or
    // the page answered for an endpoint.
    this.looked = false;
    if (ofPage.length + held.length + due.length === 0 || this.stopped) {
      return false;
    }
    // Those that wait for their turn at an address are on their way.
    for (const entry of due) {
      this.endpointGate?.coming(entry.endpoint, entry);
    }
    this.checking = true;
    try {
      let acted = false;
      // Before the page is read: a reading of the page that fails must
      // not leave an answer untold.
      for (const entry of held) {
        if (this.stopped || this.spent?.()) {
          break;
        }
        const read = entry.held;
        entry.held = null;
        acted = (await this.react(entry, read)) || acted;
        this.trim(entry);
      }
      // The endpoints before the page's elements: one that waited for its
      // turn at an address takes it as its look begins, however long the
      // page then takes to read.
      for (const entry of due) {
        if (this.stopped || this.spent?.()) {
          break;
        }
        // (Or no longer due: a request this server had given up on was
        // over meanwhile, and the next is counted from then.)
        if (entry.off || performance.now() < entry.dueAt) {
          continue;
        }
        const read = await this.readEndpoint(entry);
        if (read) {
          if (entry.resumed && this.holding) {
            entry.held = read;
          }
          acted = (await this.react(entry, read)) || acted;
          this.trim(entry);
        }
      }
      if (ofPage.length > 0 && !this.stopped && !this.spent?.()) {
        acted = (await this.checkPage(ofPage)) || acted;
        this.looked = true;
      }
      return acted;
    } catch (error) {
      // An endpoint this check did not get to is not asked at the very
      // next look: whatever failed is given the time to pass.
      const later = performance.now() + ENDPOINT_LIMITS.minEveryMs;
      for (const entry of due) {
        if (entry.dueAt <= now) {
          // Nor does it keep a place in the line for an address.
          this.endpointGate?.leave(entry);
          entry.dueAt = later;
        }
      }
      throw error;
    } finally {
      this.checking = false;
      this.onChange?.();
    }
  }

  // One reading of the page's elements, for the handlers that read them.
  async checkPage(active) {
    const reading = await this.readPage(
      this.browserAdapter
        .readTriggers(
          this.sessionId,
          active.map(({ handler }) => ({
            name: handler.name,
            items: handler.items,
            fields: handler.fields,
            where: handler.where,
            key: handler.key,
          })),
          this.pin,
        )
        .catch((error) => {
          throw DOCUMENT_REPLACED.test(error?.message ?? "")
            ? new ReadingInterrupted(error.message, { cause: error })
            : error;
        }),
    );
    if (!reading) {
      return false;
    }
    if (this.stopped) {
      return false;
    }
    if (this.origin && (reading.origin !== this.origin || reading.outside)) {
      throw new LeftOrigin(
        this.urlPrefix ?? this.origin,
        reading.origin !== this.origin
          ? reading.origin
          : "another page of the site",
      );
    }
    // In a new document nothing seen before is still there: what looks
    // the same, such as the cookie banner of the next page, is new. (What
    // an endpoint answered is not of a document: it stays as it was.)
    const documentId = reading.documentId ?? null;
    if (documentId !== this.documentId) {
      this.documentId = documentId;
      for (const { handler, seen, here } of this.entries) {
        if (handler.source === "fetch") {
          continue;
        }
        if (this.onFire) {
          here.clear();
          continue;
        }
        for (const key of seen.keys()) {
          seen.set(key, false);
        }
      }
    }
    let acted = false;
    for (const [index, entry] of active.entries()) {
      acted = (await this.react(entry, reading.triggers[index])) || acted;
      this.trim(entry);
    }
    return acted;
  }

  // Settles the address each endpoint trigger asks (settleEndpoint).
  settleEndpoints(origin, urlPrefix = null) {
    for (const [index, entry] of this.entries.entries()) {
      if (entry.handler.source === "fetch") {
        entry.endpoint = settleEndpoint(
          entry.handler,
          origin,
          urlPrefix,
          `triggers[${index}].fetch.url`,
        );
      }
    }
  }

  // When the next endpoint is to be asked, by performance.now(): null
  // where none is.
  nextEndpointAt() {
    const times = this.entries
      .filter((entry) => !entry.off && entry.handler.source === "fetch")
      // (An answer that is still to be told is told at the next look.)
      .map((entry) => (entry.held !== null && !this.holding ? 0 : entry.dueAt));
    return times.length > 0 ? Math.min(...times) : null;
  }

  // One reading of an endpoint trigger: what its endpoint answered, as a
  // reading of a trigger, or null where it did not answer as it should,
  // which is counted. One request at a time for a trigger, and a time
  // that was missed is not made up: the next is counted from this one.
  // An endpoint that has never answered fails the reading outright, as
  // where a watch is being armed; one that has, ends the watch only when
  // it fails so many times in a row.
  async readEndpoint(entry) {
    const { handler } = entry;
    const { maxBytes, timeoutMs, failures } = ENDPOINT_LIMITS;
    if (entry.endpoint === null) {
      throw new Error(
        `the endpoint of ${handler.name} has no address to ask: its watch is for no page yet`,
      );
    }
    let got;
    // The turn at the address, given back where the page asked nothing.
    let turn = null;
    if (entry.asking) {
      // The page has not answered the last asking, which this server
      // gave up on: no second request beside it.
      entry.dueAt = performance.now() + handler.fetch.everyMs;
      got = { failed: "the page has not answered the request before" };
    } else {
      // Its turn at the address, taken in the moment before the request:
      // two triggers that are due together cannot both have it. (A
      // trigger's first request is the baseline its watch is armed with,
      // and is asked at once.)
      turn = this.endpointGate?.take(entry.endpoint, entry, {
        first: !entry.answered,
        alive: () => !this.stopped && !entry.off,
        busy: () => this.checking,
      });
      if (turn && !turn.ok) {
        entry.dueAt = turn.at;
        return null;
      }
      entry.asking = true;
      // Given up on when this server stops waiting for it, or the set
      // stops: what has not been sent to the page by then is not sent.
      const given = new AbortController();
      const stop = () => given.abort();
      this.signal?.addEventListener("abort", stop, { once: true });
      const work = Promise.resolve()
        .then(() =>
          this.browserAdapter.readEndpoint(
            this.sessionId,
            {
              name: handler.name,
              url: entry.endpoint,
              items: handler.itemsPath,
              fields: handler.fieldPaths,
              where: handler.where,
              key: handler.key,
              maxBytes,
              // The page gives up before this server gives up on the page.
              timeoutMs: Math.max(
                1,
                Math.min(timeoutMs, Math.floor(this.readTimeoutMs * 0.8)),
              ),
            },
            this.pin,
            { signal: given.signal },
          ),
        )
        .then(
          (result) => {
            // A page that asked nothing leaves the address as free as it
            // was; one that asked, whatever became of the answer, has
            // used its turn.
            if (result?.outside && !result.asked) {
              turn?.undo();
            } else {
              turn?.done();
            }
            return result;
          },
          (error) => {
            turn?.done();
            throw error;
          },
        )
        .finally(() => {
          entry.asking = false;
          this.signal?.removeEventListener("abort", stop);
          // A whole interval after this one was over, however late that
          // was: also where this server had given up on it long before.
          entry.dueAt = Math.max(
            entry.dueAt,
            performance.now() + handler.fetch.everyMs,
          );
        });
      try {
        got = await this.readPage(work);
        if (!got) {
          // The set was told to stop while it waited.
          given.abort();
        }
      } catch (error) {
        given.abort();
        // Before its first answer, what is wrong is said as it is: a
        // browser that has no such reading, a tab that is gone.
        if (!entry.answered) {
          throw DOCUMENT_REPLACED.test(error?.message ?? "") &&
            !(error instanceof ReadingTimedOut)
            ? new ReadingInterrupted(error.message, { cause: error })
            : error;
        }
        // The page did not answer this server in time, the document was
        // replaced under the request, or the browser refused: as an
        // endpoint that did not answer.
        got = {
          failed:
            error instanceof ReadingTimedOut
              ? "the page did not answer in time"
              : "the page could not ask it",
        };
      } finally {
        entry.dueAt = performance.now() + handler.fetch.everyMs;
      }
    }
    if (!got || this.stopped) {
      return null;
    }
    if (
      this.origin &&
      !got.failed &&
      (got.origin !== this.origin || got.outside)
    ) {
      throw new LeftOrigin(
        this.urlPrefix ?? this.origin,
        got.origin !== this.origin ? got.origin : "another page of the site",
      );
    }
    if (got.outside) {
      // Not pinned, and outside all the same: nothing was asked.
      return null;
    }
    if (typeof got.origin === "string") {
      // The page answered, inside the pin: it is there, whatever its
      // endpoint said.
      this.looked = true;
    }
    if (got.failed || !got.trigger) {
      const reason = `the endpoint of ${handler.name} could not be read: ${
        typeof got.failed === "string" ? got.failed : "the page gave no answer"
      }`;
      entry.failed += 1;
      if (!entry.answered) {
        throw new Error(reason);
      }
      if (entry.failed >= failures) {
        throw new EndpointFailing(`${reason} (${entry.failed} times in a row)`);
      }
      return null;
    }
    entry.failed = 0;
    entry.answered = true;
    return got.trigger;
  }

  // A handler with memory keeps so many keys: beyond that the ones seen
  // longest ago go, never one the latest reading returned.
  trim(entry) {
    const { seen, here, cap, current } = entry;
    if (!cap || !current || seen.size <= cap) {
      return;
    }
    for (const id of seen.keys()) {
      if (seen.size <= cap) {
        break;
      }
      if (!current.has(id)) {
        seen.delete(id);
        here.delete(id);
      }
    }
  }

  // What a handler with memory is to keep: the keys it has seen, from the
  // one seen longest ago, without those in untaken (their report has not
  // been taken), unless a reaction acted on them, and without the one
  // being reacted to right now.
  kept(entry, untaken = null) {
    for (const id of entry.acted) {
      if (!entry.seen.has(id)) {
        entry.acted.delete(id);
      }
    }
    const here = [];
    const gone = [];
    for (const [id, present] of entry.seen) {
      if (this.firing?.entry === entry && this.firing.id === id) {
        continue;
      }
      // As it was last seen, on the page or gone: having been acted on
      // only keeps it from being left out.
      if (entry.acted.has(id) || !untaken?.has(id)) {
        (present ? here : gone).push(id);
      }
    }
    return { here, gone };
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

    // An item is known by its key, or with memory by the id made of it.
    const items = read.items.map((item) => ({
      ...item,
      id: entry.idOf ? entry.idOf(item.key) : item.key,
    }));
    const current = new Set(items.map((item) => item.id));
    entry.current = current;
    const fresh = items.filter((item) => {
      const present = seen.get(item.id);
      return (
        present === undefined ||
        (present === false && handler.refire === "onReturn")
      );
    });
    // Back after having been gone, among the fresh ones.
    const returned = fresh.filter((item) => seen.has(item.id));
    // A reading that left elements out does not show that a key is gone.
    const complete = !read.truncated && !(read.invalid > 0);
    // With memory, a key that is back stays as gone until it is its turn
    // below: what is kept meanwhile must not say it was there all along.
    const back = new Set(entry.idOf ? returned.map((item) => item.id) : []);
    for (const key of seen.keys()) {
      if (current.has(key)) {
        if (!back.has(key)) {
          seen.set(key, true);
        }
      } else if (
        complete &&
        // (What an endpoint answers is of no document: a whole answer
        // without a key says that it is gone, wherever the tab has been.)
        (!this.onFire || handler.source === "fetch" || entry.here.has(key))
      ) {
        seen.set(key, false);
        if (handler.refire === "onReturn") {
          // Seen to be gone: if it comes back, that is a new appearance,
          // and what was done to the last one says nothing about it.
          entry.acted.delete(key);
        }
      }
    }
    if (this.onFire) {
      for (const key of current) {
        entry.here.add(key);
      }
    }
    if (entry.cap) {
      // The latest seen last, so that the oldest can be let go first.
      for (const id of current) {
        const present = seen.get(id);
        if (present !== undefined) {
          seen.delete(id);
          seen.set(id, present);
        }
      }
    }
    if (entry.resumed && this.holding) {
      // Its watch is still being armed: what is new stays new for the
      // reading after, and nothing fires or acts now.
      return false;
    }
    // The first reading of a handler that resumed: what came while
    // nobody was looking. Many new items do not mean a wrong key there, so
    // more than it takes is told and taken as seen, and the handler stays
    // on. One with steps takes no more than any reading, since each run
    // counts towards its runs.
    const late = entry.late;
    const limit = late && !handler.steps ? HANDLER_LATE : HANDLER_BURST;
    const baseline = !entry.baselined && handler.existing === "baseline";
    entry.baselined = true;
    if (baseline || fresh.length > limit) {
      for (const item of fresh) {
        seen.set(item.id, true);
      }
      if (late) {
        entry.late = false;
        this.fault(entry, "late-burst", { dropped: fresh.length });
      } else if (!baseline) {
        entry.off = true;
        this.fault(entry, "burst", { dropped: fresh.length });
      }
      return false;
    }

    if (this.checkpoint && returned.length > 0) {
      // That these keys were gone is written down before anything fires
      // for their being back: a watcher that dies before the report is
      // taken must find them as gone, not as there all along.
      await this.checkpoint();
      if (this.stopped) {
        return false;
      }
    }

    let acted = false;
    for (const [index, item] of fresh.entries()) {
      // Told to stop: nothing more is started, and what was not reacted to
      // stays new.
      if (this.stopped) {
        break;
      }
      seen.set(item.id, true);
      if (this.onFire) {
        // A new appearance: kept as seen for its own sake only once it
        // was reported and taken, or is about to be acted on.
        entry.acted.delete(item.id);
        this.firing = { entry, id: item.id };
        // From the moment its reaction is about to act, the key is kept
        // as seen: even while an older report of it waits to be taken.
        this.noteActing = this.keeps
          ? () => {
              entry.acted.add(item.id);
              this.firing = null;
            }
          : null;
        try {
          await this.fire(entry, item, late);
        } catch (error) {
          // The reading failed here. What it had not got to is new again
          // at the next one: this item, unless it was acted on, and those
          // after it. (A late reading that failed is still to come.)
          const acted = error instanceof FailedAfterActing;
          for (const { id } of fresh.slice(acted ? index + 1 : index)) {
            seen.delete(id);
          }
          throw acted ? error.cause : error;
        } finally {
          this.firing = null;
          this.noteActing = null;
        }
        if (entry.off) {
          break;
        }
        continue;
      }
      // An earlier reaction in this check may have changed the page.
      if (!(await this.isFresh(handler, item))) {
        seen.delete(item.id);
        this.stale += 1;
        continue;
      }
      if (!handler.steps) {
        throw new HandlerStop(handler.name, { fields: item.fields });
      }
      if (!this.allowRun(entry)) {
        break;
      }

      const outcome = await this.runSteps(handler, item);
      if (outcome === "handled") {
        acted = true;
        this.noteHandled(handler);
      } else if (outcome === "stale") {
        // Nothing was sent to it, so it may fire again.
        seen.delete(item.id);
        this.stale += 1;
      } else {
        this.ignored += 1;
      }
    }
    entry.late = false;
    return acted;
  }

  // Whether the handler may run its steps once more: at most
  // HANDLER_MAX_RUNS times in a window, after which it is turned off.
  allowRun(entry) {
    const now = Date.now();
    entry.runs = entry.runs.filter((at) => now - at < HANDLER_RUNS_WINDOW_MS);
    if (entry.runs.length >= HANDLER_MAX_RUNS) {
      entry.off = true;
      this.fault(entry, "max-runs", { runs: entry.runs.length });
      return false;
    }
    entry.runs.push(now);
    return true;
  }

  // One new item of a set with onFire: what would stop a batch is told to
  // onFire instead, and what fails is noted, so the reading goes on with
  // the next item either way. A reading of the item that is not answered
  // in time fails the whole reading, and the item stays new.
  async fire(entry, item, late = false) {
    const { handler, seen } = entry;
    // What fired, and for whoever keeps the keys, which one.
    const tell = (name, detail) =>
      this.onFire(name, late ? { ...detail, late: true } : detail, {
        entry,
        id: item.id,
      });
    try {
      // (An endpoint's entry is no element: there is nothing to look at
      // again.)
      if (handler.source !== "fetch" && !(await this.isFresh(handler, item))) {
        seen.delete(item.id);
        this.stale += 1;
        return;
      }
      if (!handler.steps) {
        tell(handler.name, { fields: item.fields });
        return;
      }
      if (!this.allowRun(entry)) {
        // Not reacted to: new again if the handler is ever turned back on.
        seen.delete(item.id);
        return;
      }
      const outcome = await this.runSteps(handler, item);
      if (outcome === "handled") {
        this.noteHandled(handler);
        tell(handler.name, { fields: item.fields, handled: true });
      } else if (outcome === "stale") {
        seen.delete(item.id);
        this.stale += 1;
      } else {
        this.ignored += 1;
      }
    } catch (error) {
      if (error instanceof HandlerStop) {
        if (error.detail.handled) {
          this.noteHandled(handler);
        }
        tell(error.handler, error.detail);
        return;
      }
      // Only what the page says is wrong with the step is the step's
      // failure, and what an action of its own failed with. Anything else,
      // a reading the browser refused or did not answer, fails the reading.
      if (
        error instanceof HandlerFailure &&
        error.cause instanceof ItemStepError
      ) {
        if (error.acted) {
          this.noteHandled(handler);
        }
        // Which item, and whether an action had gone through before the
        // step that failed.
        this.noteFailure(error, {
          fields: item.fields,
          ...(error.acted ? { handled: true } : {}),
        });
        return;
      }
      if (error instanceof HandlerFailure && error.acted) {
        // An action of its own went through, and then a reading failed or
        // a later action was not answered (an action that fails is the
        // case above): told as handled, and done with.
        this.noteHandled(handler);
        tell(handler.name, { fields: item.fields, handled: true });
        throw new FailedAfterActing(error.cause.message, {
          cause: error.cause,
        });
      }
      if (
        error instanceof HandlerFailure &&
        error.cause instanceof ActionUnanswered
      ) {
        // Its first action was not answered: it may still have been sent.
        throw new FailedAfterActing(error.cause.message, {
          cause: error.cause,
        });
      }
      throw error instanceof HandlerFailure ? error.cause : error;
    }
  }

  noteHandled(handler) {
    this.handled.set(handler.name, (this.handled.get(handler.name) ?? 0) + 1);
  }

  // The item as it is now. In another document than the one the reading
  // was taken in, whatever its ref names there is not the item.
  async readItem(item, query) {
    // Bounded as a reading is; told to stop meanwhile, the item counts as
    // gone, so nothing is sent to it.
    const now = await this.readPage(
      this.browserAdapter.readTriggerItem(
        this.sessionId,
        item.ref,
        // Pinned, the page checks where it is before it reads.
        { ...query, ...this.pin },
      ),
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

  // One action of a reaction. In a watch it is given up on after
  // actionTimeoutMs, since nothing else bounds a browser that stops
  // answering in the middle of it.
  async act(action) {
    if (!this.actionTimeoutMs) {
      return action();
    }
    const work = Promise.resolve().then(action);
    work.catch(() => {});
    let timer;
    try {
      return await Promise.race([
        work,
        new Promise((resolve, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new ActionUnanswered(
                  `an action of a reaction was not answered within ${this.actionTimeoutMs}ms`,
                ),
              ),
            this.actionTimeoutMs,
          );
          timer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  // "handled" when an action was sent, "ignored" when none was, "stale"
  // when the item went away or changed before anything was sent.
  async runSteps(handler, item) {
    // The reaction's turn on a tab the caller attached, once it has it.
    // From then on the whole reaction has turnMs, its readings included,
    // and it is over at once when its watch ends: a call that waits for
    // the tab waits no longer than that.
    let turn = null;
    let timer;
    let cut;
    const cutShort = new Promise((resolve, reject) => {
      cut = reject;
    });
    cutShort.catch(() => {});
    const state = { dispatched: false };
    const onEnd = () =>
      cut(
        new ActionUnanswered(
          "a reaction was cut short by the end of its watch",
        ),
      );
    const steps = this.runStepsInTurn(handler, item, state, {
      take: async () => {
        turn = await this.turn();
        timer = setTimeout(
          () =>
            cut(
              new ActionUnanswered(
                "a reaction was not over within the time it may hold its tab",
              ),
            ),
          this.turnMs,
        );
        timer.unref?.();
        this.signal?.addEventListener("abort", onEnd, { once: true });
        if (this.signal?.aborted) {
          onEnd();
        }
        return turn;
      },
    });
    // What is still under way once the reaction was cut short ends by
    // itself, and sends nothing: its leave is gone.
    steps.catch(() => {});
    // The turn's time can be found to be up where an input was about to
    // be sent, before the timer that ends the turn has run: that is the
    // same end, however the steps themselves came out.
    const outOfTime = () =>
      turn?.expired()
        ? new HandlerFailure(
            handler.name,
            new ActionUnanswered(
              "a reaction was not over within the time it may hold its tab",
            ),
            state.dispatched,
          )
        : null;
    try {
      const outcome = await Promise.race([steps, cutShort]);
      const late = outOfTime();
      if (late) {
        throw late;
      }
      return outcome;
    } catch (error) {
      if (error instanceof ActionUnanswered) {
        throw new HandlerFailure(handler.name, error, state.dispatched);
      }
      throw outOfTime() ?? error;
    } finally {
      clearTimeout(timer);
      this.signal?.removeEventListener("abort", onEnd);
      // The tab is the caller's again, and what is still under way of
      // this reaction sends nothing more.
      turn?.release();
    }
  }

  // state.dispatched says whether an action of the reaction was sent, for
  // whoever cuts it short.
  async runStepsInTurn(handler, item, state, { take }) {
    let turn = null;
    let dispatched = false;
    // Whether whoever keeps the keys was told that this one is about to
    // be acted on.
    let noted = false;
    // What the check before an action's next try failed with: nothing has
    // been sent when that check is made.
    let checkFailure = null;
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
    const beforeRetry = async () => {
      try {
        await ensureItem();
      } catch (error) {
        checkFailure = error;
        throw error;
      }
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
              throw new ItemStepError(now.error);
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
              throw new ItemStepError(now.error);
            }
            read = now.fields;
          }
          return { ...read, ...step.value };
        } else {
          if (this.turn && !turn) {
            // On a tab the caller attached: not while a call is on the
            // tab. The turn is taken before the item is looked at again,
            // and given back at once if it has changed or gone.
            try {
              turn = await take();
            } catch {
              // The watch ended while the reaction waited.
              throw new StaleItem();
            }
            fresh = false;
          }
          if (!dispatched && !noted) {
            // Noted as acted on before anything is sent, and where keys
            // are saved, written down first: a watcher that dies in the
            // middle of this reaction does not act on the item again when
            // it is started anew. That took a moment: the item is looked
            // at once more.
            noted = true;
            this.noteActing?.();
            if (this.checkpoint) {
              await this.checkpoint();
              fresh = false;
            }
          }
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
          let result;
          try {
            const send = () =>
              this.getTools()
                .get(step.tool)
                .handler(
                  {
                    ...step.args,
                    selector: scoped(item.ref, step.args.selector),
                    sessionId: this.sessionId,
                  },
                  { reportChanges: false, beforeRetry, signal: this.signal },
                );
            // In its turn, the action runs as the reaction: what it sends
            // is held to the reaction's own leave.
            result = await this.act(turn ? () => turn.run(send) : send);
          } catch (error) {
            // Nothing was sent: the item gone before anything was, or the
            // check before a next try.
            const nothingSent =
              error === checkFailure ||
              error instanceof StaleItem ||
              isStaleRef(error.message) ||
              sentNothing(error);
            if (
              this.onFire &&
              this.stopped &&
              !nothingSent &&
              !(error instanceof ActionUnanswered)
            ) {
              // Cut short by the watch's end while it was under way: its
              // input may have been sent, so the item is done with, as
              // after an action that was not answered. Whoever keeps the
              // keys keeps this one, and it is not acted on again.
              throw new ActionUnanswered(
                "an action of a reaction was cut short by the end of its watch",
              );
            }
            // Not failures of the action either: a stop, an action given
            // up on.
            if (
              !this.onFire ||
              nothingSent ||
              error instanceof ActionUnanswered ||
              this.stopped
            ) {
              throw error;
            }
            // In a watch an action that fails is the reaction's failure,
            // also where the browser could not carry it out. Input may
            // have been sent, so the item is not tried again.
            throw new ItemStepError(error.message);
          }
          fresh = false;
          if (result?.found === false) {
            // Nothing was sent: the item is gone, or the page has moved
            // outside the watch's pages, where it will be read again once
            // it is back.
            if (isStaleRef(result.error) || isOutsidePin(result.error)) {
              throw new StaleItem();
            }
            const missing =
              result.error ??
              `no element matches ${step.args.selector ?? "the item"} inside the item`;
            throw this.onFire ? new ItemStepError(missing) : new Error(missing);
          }
          dispatched = true;
          state.dispatched = true;
        }
      }
      return null;
    };

    let returned;
    try {
      returned = await run(handler.steps);
    } catch (error) {
      // What the page says is wrong with a step is not a stale item,
      // whatever its text.
      if (
        error instanceof StaleItem ||
        (!(error instanceof ItemStepError) &&
          (isStaleRef(error.message) || sentNothing(error)))
      ) {
        // After an action of its own, the item going away is the usual end
        // of a reaction, a closed dialog, and the key stays seen.
        return dispatched ? "handled" : "stale";
      }
      throw new HandlerFailure(handler.name, error, dispatched);
    }
    if (returned) {
      throw new HandlerStop(handler.name, {
        fields: item.fields,
        returned,
        // Told only by a watch: a batch that a handler stops reports what
        // it returned.
        ...(this.onFire && dispatched ? { handled: true } : {}),
      });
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

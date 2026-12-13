import { randomBytes } from "node:crypto";

import { stoppedError } from "./action-retry.mjs";
import {
  ActionUnanswered,
  ENDPOINT_LIMITS,
  EndpointFailing,
  EndpointGate,
  HANDLER_READ_TIMEOUT_MS,
  HandlerSet,
  LeftOrigin,
  MAX_HANDLERS,
  prepareHandlers,
  settleEndpoint,
} from "./handlers.mjs";
import { validateValue } from "./json-schema.mjs";
import { TabTurns, inBackground } from "./tab-turns.mjs";
import { conditionSchema } from "./tool-schemas.mjs";
import { webUrl, withinUrlPrefix } from "./url-prefix.mjs";
import { normalizeWaitForOptions } from "./wait-for.mjs";

export { withinUrlPrefix };

// Watches that outlive a call: the watch tool arms one on an attached tab,
// the server reads the page when the page says it changed, what fires is
// queued as events, and the agent pulls them with a cursor. Nothing here
// runs a command. A watch only reads its page, unless it was armed with
// reactions: "act" on a tab of its own, where the server's settings allow
// that: then a trigger's steps may click and type inside the item that
// fired.

export const WATCH_LIMITS = {
  // Live watches, those being armed included, and ended ones still kept.
  watches: 20,
  ended: 20,
  // Of the live ones, those with a tab of their own; how long opening one
  // may take, and how long the server's exit waits for them to close.
  ownTabs: 5,
  openTabMs: 15_000,
  closeTabsMs: 2000,
  // How long the place of a tab is held that had not opened when arming
  // gave up on it. (It is closed whenever it does open.)
  lateTabMs: 60_000,
  // How often a watch looks whether its session is still there, which
  // costs the browser nothing.
  aliveCheckMs: 5000,
  // Unacknowledged events, their JSON in bytes, and one event's.
  queueEvents: 100,
  queueBytes: 256 * 1024,
  eventBytes: 32 * 1024,
  // Without a pull for this long a watch ends; an ended one is kept this
  // long for its last events to be pulled.
  idleMs: 600_000,
  endedKeepMs: 600_000,
  // A look when the page said it changed comes no sooner than this after
  // the one before; with nothing said, one every heartbeat, or every
  // pollMs where the browser gives no signal.
  minGapMs: 250,
  heartbeatMs: 60_000,
  pollMs: 2000,
  // The page signal ends by itself after signalLifeMs and is renewed
  // every signalRenewMs.
  signalLifeMs: 900_000,
  signalRenewMs: 600_000,
  signalInstallMs: 5000,
  // How long past readyTimeoutMs arming waits for the ready check to end.
  readySlackMs: 2000,
  // A reading that is not answered in this time is given up on, and this
  // many readings in a row may fail before the watch ends.
  readTimeoutMs: HANDLER_READ_TIMEOUT_MS,
  failedReadings: 5,
  // One action of a reaction, its waiting for the element included: not
  // answered in this time, it ends the watch.
  actionMs: 30_000,
  // How long a whole reaction may take on a tab the caller attached, from
  // its turn to its last step: a call on the tab waits for it that long at
  // most.
  turnMs: 30_000,
  errorCharacters: 500,
};

export const DEFAULT_READY_TIMEOUT_MS = 10_000;
export const MAX_READY_TIMEOUT_MS = 60_000;
export const DEFAULT_PULL_TIMEOUT_MS = 30_000;
export const MAX_PULL_TIMEOUT_MS = 600_000;

// The code of the arming error for a tab that a redirect took outside the
// pin; the error has landedOrigin, the origin it ended up on, or null.
export const WATCH_LANDED_ELSEWHERE = "WATCH_LANDED_ELSEWHERE";

// What ready may hold: the fields of wait_for, without expression. A watch
// runs no script of the caller's in the page, whoever arms it.
const READY_SCHEMA = conditionSchema({ expression: false });

const NAME_PATTERN = /^[a-z0-9_-]{1,40}$/;

// Whether name can name a watch.
export function isWatchName(name) {
  return typeof name === "string" && NAME_PATTERN.test(name);
}
const CURSOR_PATTERN = /^([a-z0-9]{10})\.(0|[1-9][0-9]{0,8})$/;
// The steps a trigger of a watch that only reads may use: they read and
// decide, and none acts on the page.
const WATCH_STEP_TOOLS = new Set(["if", "return"]);

// The faults that turn a trigger off.
const DISABLING_FAULTS = new Set(["invalid-items", "burst", "max-runs"]);

const ARM_FIELDS = [
  "name",
  "tab",
  "triggers",
  "ready",
  "readyTimeoutMs",
  "sessionId",
  "url",
  "urlPrefix",
  "browserFamily",
  "reactions",
  "once",
];

const MAX_URL_PREFIX = 2000;

const PULL_FIELDS = ["since", "timeoutMs"];

// Every step of a trigger, those inside if branches included.
function* allSteps(steps, path) {
  for (const [index, step] of (Array.isArray(steps) ? steps : []).entries()) {
    const stepPath = `${path}[${index}]`;
    yield [step, stepPath];
    if (step?.tool === "if") {
      const args = step.arguments ?? {};
      yield* allSteps(args.then, `${stepPath}.arguments.then`);
      yield* allSteps(args.else, `${stepPath}.arguments.else`);
      for (const [branch, elseIf] of (Array.isArray(args.elseIf)
        ? args.elseIf
        : []
      ).entries()) {
        yield* allSteps(
          elseIf?.then,
          `${stepPath}.arguments.elseIf[${branch}].then`,
        );
      }
    }
  }
}

// What a watch that acts adds to the rules of a handler's steps. Whether
// the steps hold one that acts.
function assertReactionSteps(trigger, path) {
  let acts = false;
  for (const [step, stepPath] of allSteps(trigger?.steps, `${path}.steps`)) {
    if (WATCH_STEP_TOOLS.has(step?.tool)) {
      continue;
    }
    acts = true;
    // type presses Enter for a line break, and what follows goes to
    // whatever has the focus then, which need not be in the item.
    if (
      step?.tool === "type" &&
      /[\r\n]/.test(String(step.arguments?.text ?? ""))
    ) {
      throw new Error(
        `${stepPath}.arguments.text must be one line: a reaction's type step does not press Enter`,
      );
    }
  }
  if (acts && trigger.existing === "fire") {
    throw new Error(
      `${path}.existing cannot be "fire" for a trigger whose steps act: nothing is acted on while a watch is being armed, so deal with what is on the page now yourself`,
    );
  }
  return acts;
}

// Whether any step of the triggers acts on the page, for a caller that
// has to decide about reactions before it arms.
export function triggersAct(triggers) {
  for (const trigger of Array.isArray(triggers) ? triggers : []) {
    for (const [step] of allSteps(trigger?.steps, "steps")) {
      if (!WATCH_STEP_TOOLS.has(step?.tool)) {
        return true;
      }
    }
  }
  return false;
}

// How many steps of each tool that acts the triggers hold, for showing
// what a watch file may do: { click: 2, type: 1 }.
export function actingStepCounts(triggers) {
  const counts = {};
  for (const trigger of Array.isArray(triggers) ? triggers : []) {
    for (const [step] of allSteps(trigger?.steps, "steps")) {
      if (!WATCH_STEP_TOOLS.has(step?.tool)) {
        const tool = String(step?.tool);
        counts[tool] = (counts[tool] ?? 0) + 1;
      }
    }
  }
  return counts;
}

function assertObservingSteps(steps, path) {
  for (const [index, step] of (steps ?? []).entries()) {
    const stepPath = `${path}[${index}]`;
    if (!WATCH_STEP_TOOLS.has(step?.tool)) {
      throw new Error(
        `${stepPath}: a trigger of a watch may use only if and return, unless the watch is armed with reactions: "act" on a tab of its own; ${step?.tool} acts on the page`,
      );
    }
    if (step.tool === "if") {
      const args = step.arguments ?? {};
      assertObservingSteps(args.then, `${stepPath}.arguments.then`);
      assertObservingSteps(args.else, `${stepPath}.arguments.else`);
      for (const [branch, elseIf] of (args.elseIf ?? []).entries()) {
        assertObservingSteps(
          elseIf?.then,
          `${stepPath}.arguments.elseIf[${branch}].then`,
        );
      }
    }
  }
}

function instanceId() {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  return Array.from(randomBytes(10), (byte) => alphabet[byte % 36]).join("");
}

// Which of the tool's two calls this is. The fields of one are refused in
// the other, so a call can never arm and pull at once.
export function watchCallMode(args) {
  const given = (fields) => fields.filter((field) => args[field] !== undefined);
  const pull = args.since !== undefined;
  const others = given(pull ? ARM_FIELDS : PULL_FIELDS);
  if (others.length > 0) {
    throw new Error(
      pull
        ? `a call with since pulls events and takes only since and timeoutMs, not ${others.join(", ")}`
        : `${others.join(", ")} belongs to a pull (a call with since); to arm a watch give name, tab and triggers`,
    );
  }
  return pull ? "pull" : "arm";
}

export class WatchRegistry {
  constructor({
    browserAdapter,
    getTools,
    limits = {},
    allowReactions = false,
    allowAttachedReactions = false,
    turns = new TabTurns(),
  }) {
    this.browserAdapter = browserAdapter;
    this.getTools = getTools;
    // Whether a watch may act on its page at all, and whether also on a
    // tab the caller attached: the owner's settings.
    this.allowReactions = allowReactions;
    this.allowAttachedReactions = allowReactions && allowAttachedReactions;
    // Who has a tab's turn: a watch that acts on an attached tab acts only
    // while no call is on the tab.
    this.turns = turns;
    // The browser tabs on which a watch acts through a session the caller
    // attached, armed or being armed: tab -> the watch's name. One each.
    this.actingTabs = new Map();
    this.limits = { ...WATCH_LIMITS, ...limits };
    this.byName = new Map();
    this.byInstance = new Map();
    // Who may ask an endpoint's address when, for all the watches here.
    this.endpointGate = new EndpointGate();
    // Names being armed: each holds a place among the live watches. Those
    // of them that open a tab of their own, and what cancels each.
    this.arming = new Set();
    this.armingOwn = new Set();
    this.armingControllers = new Set();
    // The sessions of the tabs watches opened for themselves, and the
    // closing of such tabs that is under way.
    this.ownSessions = new Set();
    this.ownTargets = new Set();
    this.closingTabs = new Set();
    // Set when the server is going away: nothing more is armed.
    this.closed = false;
  }

  // Whether the session is on a tab a watch opened for itself, its own or
  // one attached to that tab later: never the default session of a tool.
  ownsSession(sessionId, targetId) {
    return (
      this.ownSessions.has(sessionId) ||
      (targetId !== undefined && this.ownTargets.has(targetId))
    );
  }

  // The tabs watches have open or are opening, those still being closed
  // included: a place is free again once its tab is gone.
  ownTabCount() {
    let own = this.armingOwn.size + this.closingTabs.size;
    for (const watch of this.byName.values()) {
      if (watch.state !== "ended" && watch.own) {
        own += 1;
      }
    }
    return own;
  }

  // Closes a tab a watch opened, once: by the id the browser gave for it
  // when it was opened, and no other tab. Resolves to whether the browser
  // said it closed.
  closeOwnTab(own, sessionId) {
    if (!own.closing) {
      const closing = Promise.resolve()
        .then(() => this.browserAdapter.closeTarget(own.targetId))
        .then(
          () => true,
          // Closed already, or the browser is gone.
          () => false,
        )
        .then((closed) => {
          this.closingTabs.delete(closing);
          // A tab the browser would not close is still there, and still
          // not one for a tool without a session to land on.
          if (closed) {
            this.ownSessions.delete(sessionId);
            this.ownTargets.delete(own.targetId);
          }
          return closed;
        });
      own.closing = closing;
      this.closingTabs.add(closing);
    }
    return own.closing;
  }

  // A promise's answer, or fallback when it takes longer than limitMs.
  within(work, limitMs, fallback) {
    let timer;
    return Promise.race([
      work,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(fallback), limitMs);
        timer.unref?.();
      }),
    ]).finally(() => clearTimeout(timer));
  }

  liveCount() {
    let live = this.arming.size;
    for (const watch of this.byName.values()) {
      if (watch.state !== "ended") {
        live += 1;
      }
    }
    return live;
  }

  // Checks an arming call and gives its definition, the form two calls are
  // compared in.
  prepare(args, sessionId) {
    for (const field of ["name", "tab", "triggers"]) {
      if (args[field] === undefined) {
        throw new Error(
          `watch needs ${field} to arm a watch (or since alone to pull events)`,
        );
      }
    }
    if (typeof args.name !== "string" || !NAME_PATTERN.test(args.name)) {
      throw new Error("name must be 1 to 40 characters of a-z, 0-9, - and _");
    }
    if (args.tab !== "attached" && args.tab !== "own") {
      throw new Error('tab must be "attached" or "own"');
    }
    let own = null;
    if (args.tab === "own") {
      if (args.sessionId !== undefined) {
        throw new Error(
          'tab "own" opens a tab of its own and takes url, not sessionId',
        );
      }
      if (typeof args.url !== "string" || !webUrl(args.url)) {
        throw new Error(
          'tab "own" needs url, an http: or https: URL for the watch to open',
        );
      }
      own = { url: args.url, browserFamily: args.browserFamily ?? null };
    } else {
      for (const field of ["url", "browserFamily"]) {
        if (args[field] !== undefined) {
          throw new Error(
            `${field} belongs to tab "own"; an attached tab is watched where it is`,
          );
        }
      }
    }
    const acting = args.reactions !== undefined;
    if (acting) {
      if (args.reactions !== "act") {
        throw new Error('reactions must be "act", or left out');
      }
      if (!own && !this.allowAttachedReactions) {
        throw new Error(
          'reactions: "act" needs tab: "own" here: a watch acts only on a tab nobody else works in. A watch that clicks and types in a tab you attached, which may be one that is in use, has to be allowed by the owner separately, with MCP_BROWSER_ENABLE_WATCH_REACTIONS=attached in the server\'s environment',
        );
      }
      if (!this.allowReactions) {
        throw new Error(
          'reactions: "act" is off: a watch that clicks and types with no call in flight has to be allowed by the owner, with MCP_BROWSER_ENABLE_WATCH_REACTIONS=1 in the server\'s environment',
        );
      }
    }
    let urlPrefix = null;
    if (args.urlPrefix !== undefined) {
      const prefix =
        typeof args.urlPrefix === "string" &&
        args.urlPrefix.length <= MAX_URL_PREFIX
          ? webUrl(args.urlPrefix)
          : null;
      if (!prefix || /[?#]/.test(args.urlPrefix)) {
        throw new Error(
          `urlPrefix must be an http: or https: URL of at most ${MAX_URL_PREFIX} characters, with no query or fragment: the pages at or under its path are watched`,
        );
      }
      urlPrefix = `${prefix.origin}${prefix.pathname}`;
    } else if (acting && own) {
      // A watch that acts is pinned to a path, never to the origin alone:
      // without urlPrefix, to the page it was sent to. (On an attached
      // tab, to where the browser says the tab is when it is armed.)
      const page = webUrl(own.url);
      urlPrefix = `${page.origin}${page.pathname}`;
      if (urlPrefix.length > MAX_URL_PREFIX) {
        throw new Error(
          `url is longer than urlPrefix may be (${MAX_URL_PREFIX} characters); give a urlPrefix`,
        );
      }
    }
    if (!Array.isArray(args.triggers) || args.triggers.length === 0) {
      throw new Error("triggers must list at least one trigger");
    }
    if (args.triggers.length > MAX_HANDLERS) {
      throw new Error(`triggers allows at most ${MAX_HANDLERS} triggers`);
    }
    for (const [index, trigger] of args.triggers.entries()) {
      if (acting) {
        assertReactionSteps(trigger, `arguments.triggers[${index}]`);
      } else {
        assertObservingSteps(
          trigger?.steps,
          `arguments.triggers[${index}].steps`,
        );
      }
    }
    const triggers = prepareHandlers(
      args.triggers.map((trigger) =>
        trigger && typeof trigger === "object" && !Array.isArray(trigger)
          ? { ...trigger, existing: trigger.existing ?? "baseline" }
          : trigger,
      ),
      {
        getTools: this.getTools,
        // A tab of its own has no session yet; an action step is checked
        // against its tool with a stand-in.
        sessionId: sessionId ?? "session-of-the-watch",
        path: "arguments.triggers",
        // A watch lives longer than a call: it may read an endpoint.
        allowEndpoints: true,
      },
    );
    let ready = null;
    if (
      args.readyTimeoutMs !== undefined &&
      !(
        Number.isInteger(args.readyTimeoutMs) &&
        args.readyTimeoutMs >= 1 &&
        args.readyTimeoutMs <= MAX_READY_TIMEOUT_MS
      )
    ) {
      throw new Error(
        `readyTimeoutMs must be a whole number from 1 to ${MAX_READY_TIMEOUT_MS}`,
      );
    }
    if (args.once !== undefined && typeof args.once !== "boolean") {
      throw new Error("once must be true or false");
    }
    const readyTimeoutMs = args.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    if (args.ready !== undefined) {
      validateValue("arguments.ready", args.ready, READY_SCHEMA);
      ready = { ...args.ready, timeoutMs: readyTimeoutMs };
    } else if (!own && args.readyTimeoutMs !== undefined) {
      throw new Error("readyTimeoutMs needs ready");
    }
    const readyAfterDefaults = ready
      ? normalizeWaitForOptions(ready, "ready")
      : null;
    // An endpoint lies under urlPrefix where the caller gave one: the
    // path a watch that acts is pinned to by itself is about where it
    // acts, and says nothing of where its endpoint is.
    const endpointPrefix = args.urlPrefix !== undefined ? urlPrefix : null;
    // Where the page is known already, an endpoint that the watch would
    // not ask is refused here, before a tab is opened for it.
    const page = own && typeof args.url === "string" ? webUrl(args.url) : null;
    if (page) {
      for (const [index, trigger] of triggers.entries()) {
        if (trigger.source === "fetch") {
          settleEndpoint(
            trigger,
            page.origin,
            endpointPrefix,
            `arguments.triggers[${index}].fetch.url`,
          );
        }
      }
    }
    return {
      triggers,
      endpointPrefix,
      ready,
      // A tab of its own is waited for until it has loaded, ready or not.
      loadTimeoutMs: readyTimeoutMs,
      own,
      urlPrefix,
      acting,
      // Used up by the reading that reports its first item. The registry
      // keeps a watch unless it is told this; the watch tool tells it by
      // default.
      once: args.once === true,
      // The arguments after defaults: two calls that mean the same watch
      // compare equal however they were written.
      definition: JSON.stringify({
        ...(own ? { own, readyTimeoutMs } : { sessionId }),
        ...(acting ? { reactions: "act" } : {}),
        ...(args.once === true ? { once: true } : {}),
        urlPrefix,
        triggers,
        ready: readyAfterDefaults,
      }),
    };
  }

  describe(watch) {
    return {
      name: watch.name,
      cursor: this.cursor(watch, watch.acked),
      sessionId: watch.sessionId,
      origin: watch.origin,
      ...(watch.own ? { tab: "own", targetId: watch.own.targetId } : {}),
      ...(watch.urlPrefix ? { urlPrefix: watch.urlPrefix } : {}),
      ...(watch.acting ? { reactions: "act" } : {}),
      ...(watch.once ? { once: true } : {}),
      ...(watch.wakeups ? {} : { wakeups: false }),
    };
  }

  cursor(watch, seq) {
    return `${watch.instance}.${seq}`;
  }

  // One reading of the page a watch would be armed on, in a tab of its
  // own that is closed again: what each trigger matches, as the page gives
  // it. Nothing is remembered, no guard applies, and no step runs, so
  // nothing is acted on whatever the triggers' steps are.
  readOnce(args, options = {}) {
    return this.arm(args, { ...options, dry: true });
  }

  // memory is for a caller that keeps what the watch has seen, between
  // runs or from one tab to the next: { entries, checkpoint, onChange }.
  // entries gives each trigger, in order, what HandlerSet takes as memory:
  // how its keys are told apart, what it has seen, and whether it resumes
  // from that. checkpoint is waited for where what is kept must be on
  // disk before the watch goes on (a reaction's first action, a report
  // for a key that is back); onChange is told when what should be kept
  // may have changed.
  // Arming adds memory.snapshot, which gives what to keep at that moment.
  async arm(args, { signal, dry = false, memory = null } = {}) {
    let sessionId = args.sessionId;
    const prepared = this.prepare(args, sessionId);
    const { triggers, ready, loadTimeoutMs, own, acting, once, definition } =
      prepared;
    // On an attached tab a watch that acts with no urlPrefix is pinned to
    // where the tab is, which is known only once the browser was asked.
    let { urlPrefix } = prepared;
    const { endpointPrefix } = prepared;
    const name = args.name;
    if (this.closed) {
      throw new Error("the server is shutting down");
    }
    if (this.arming.has(name)) {
      throw new Error(`a watch named ${name} is being armed`);
    }
    const existing = this.byName.get(name);
    if (dry && (!own || existing)) {
      throw new Error(
        own
          ? `a watch named ${name} exists; a single reading takes a name of its own`
          : 'a single reading opens a tab of its own: tab must be "own"',
      );
    }
    if (existing && existing.state !== "ended") {
      if (existing.definition !== definition) {
        throw new Error(
          `a watch named ${name} is live with another definition; unwatch it first`,
        );
      }
      return { armed: true, already: true, ...this.describe(existing) };
    }
    if (this.liveCount() >= this.limits.watches) {
      throw new Error(
        `${this.limits.watches} watches are live, the most a server keeps; unwatch one first`,
      );
    }

    if (own && this.ownTabCount() >= this.limits.ownTabs) {
      throw new Error(
        `${this.limits.ownTabs} watches have a tab of their own, the most a server opens; unwatch one first`,
      );
    }

    this.arming.add(name);
    if (own) {
      this.armingOwn.add(name);
    }
    // Aborted when the watch ends, and while arming when the call is
    // cancelled or the server goes away: no reading starts after that.
    const controller = new AbortController();
    this.armingControllers.add(controller);
    // The tab opened for this watch, once there is one.
    let ownTab = null;
    // The browser tab whose place this watch holds, where it acts on a tab
    // the caller attached.
    let actingTab = null;
    const onCancel = () => controller.abort();
    signal?.addEventListener("abort", onCancel, { once: true });
    if (signal?.aborted) {
      controller.abort();
    }
    let watch = null;
    try {
      // An ended watch of this name gives it up.
      if (existing) {
        this.remove(existing, `watch ${name} was armed again`);
      }
      const stopIfCancelled = () => {
        if (controller.signal.aborted) {
          throw stoppedError(signal);
        }
      };
      // Nothing arming asks of the browser may hold the name and the place
      // past a cancel, or for longer than limitMs.
      const bounded = (work, limitMs, what) => {
        let timer;
        let onAbort;
        work.catch(() => {});
        return Promise.race([
          work,
          new Promise((resolve, reject) => {
            timer = setTimeout(
              () => reject(new Error(`${what} within ${limitMs}ms`)),
              limitMs,
            );
            onAbort = () => reject(stoppedError(signal));
            if (controller.signal.aborted) {
              onAbort();
            } else {
              controller.signal.addEventListener("abort", onAbort, {
                once: true,
              });
            }
          }),
        ]).finally(() => {
          clearTimeout(timer);
          controller.signal.removeEventListener("abort", onAbort);
        });
      };
      // Where the tab is: its origin, or null for a page without one of
      // its own, and its URL.
      const whereIsIt = async () => {
        const page = await bounded(
          Promise.resolve().then(() =>
            this.browserAdapter.getPageState(sessionId),
          ),
          this.limits.readTimeoutMs,
          "the page did not say where it is",
        );
        try {
          const { origin } = new URL(page.url);
          return {
            origin: origin && origin !== "null" ? origin : null,
            url: page.url,
          };
        } catch {
          return { origin: null, url: String(page.url ?? "") };
        }
      };
      const waitFor = (condition, what) =>
        // The wait has its own timeout; this one is for a page that stops
        // answering in the middle of it.
        bounded(
          Promise.resolve().then(() =>
            this.browserAdapter.waitFor(sessionId, condition, {
              signal: controller.signal,
            }),
          ),
          condition.timeoutMs + this.limits.readySlackMs,
          what,
        );
      // The origin the watch is pinned to, and whether the tab is on a page
      // of the pin: the origin, and with urlPrefix a path at or under it.
      let origin = null;
      const inside = (where) =>
        where.origin === origin &&
        (!urlPrefix || withinUrlPrefix(where.url, urlPrefix));

      if (own) {
        // A tab of its own, opened blank and in the background: it does
        // not come to the front, and its id is known before anything can
        // fail, so that it can be closed. One that opens after arming gave
        // up on it is closed too.
        const opening = Promise.resolve().then(() =>
          this.browserAdapter.createTab("about:blank", {
            browserFamily: own.browserFamily,
            background: true,
          }),
        );
        let tab;
        try {
          tab = await bounded(
            opening,
            this.limits.openTabMs,
            "the tab did not open",
          );
        } catch (error) {
          // Counted like any tab being closed until the browser has
          // answered, so that its place is not given away and the
          // server's exit waits for it.
          const late = opening
            .then((opened) => {
              // The watch's from the moment its id is known, until closed.
              this.ownTargets.add(opened.targetId);
              return this.browserAdapter
                .closeTarget(opened.targetId)
                .then(() => this.ownTargets.delete(opened.targetId));
            })
            .catch(() => {});
          const held = this.within(late, this.limits.lateTabMs).finally(() =>
            this.closingTabs.delete(held),
          );
          this.closingTabs.add(held);
          throw error;
        }
        ownTab = { targetId: tab.targetId, closing: null };
        this.ownTargets.add(tab.targetId);
        const session = await bounded(
          Promise.resolve().then(() =>
            this.browserAdapter.attachToTarget(tab.targetId),
          ),
          this.limits.openTabMs,
          "the tab could not be attached",
        );
        sessionId = session.sessionId;
        this.ownSessions.add(sessionId);
        // A watch reads. The server answers a tab's dialogs so that they
        // do not block its page, and on a tab you attached a confirm is
        // accepted; in a tab nobody is looking at, saying yes to one would
        // be an act nobody asked for, so here it is dismissed. Before the
        // page loads, and for as long as the tab lives.
        await bounded(
          Promise.resolve().then(() =>
            this.browserAdapter.setDialogAnswers(sessionId, {
              confirm: "dismiss",
            }),
          ),
          this.limits.openTabMs,
          "the tab's dialogs could not be set to be dismissed",
        );
        // A single reading acts on nothing, so its tab stays hidden.
        if (acting && !dry) {
          // Before the page loads, so that it is the same page from the
          // first reading to the last: the browser treats the tab as
          // focused, which lets input arrive there in the background.
          // From here on nothing brings the tab to the front, nothing is
          // sent to it outside the pin, and nothing at all once the watch
          // has ended.
          const agreed = await bounded(
            Promise.resolve().then(() =>
              this.browserAdapter.actInBackground(sessionId, {
                signal: controller.signal,
                pin: { origin: new URL(urlPrefix).origin, urlPrefix },
              }),
            ),
            this.limits.openTabMs,
            "the browser did not say whether it can act on a background tab",
          );
          if (!agreed) {
            throw new Error(
              'this browser cannot act on a tab in the background, so reactions: "act" is not available here; it needs Chrome or Edge',
            );
          }
        }
        // The page is asked for and its load waited for, as one request:
        // a wait of its own could take the blank page it starts on for
        // the page that has loaded.
        await bounded(
          Promise.resolve().then(() =>
            this.browserAdapter.navigate(sessionId, own.url, {
              waitUntil: "complete",
              timeoutMs: loadTimeoutMs,
            }),
          ),
          loadTimeoutMs,
          "the page did not load",
        );
        stopIfCancelled();
        // It must have ended up where it was sent: on the origin of url,
        // or of urlPrefix when that is given. A redirect elsewhere, to a
        // sign-in page say, is for the caller to see and decide about.
        origin = new URL(urlPrefix ?? own.url).origin;
        const landed = await whereIsIt();
        stopIfCancelled();
        if (!inside(landed)) {
          // The origin apart, for a caller that must not print the URL.
          throw Object.assign(
            new Error(
              `the tab ended up at ${landed.url || "a page without a URL"}, ${landed.origin === origin ? "outside urlPrefix" : `not on ${origin}`}; a redirect, or a sign-in page`,
            ),
            { code: WATCH_LANDED_ELSEWHERE, landedOrigin: landed.origin },
          );
        }
      } else {
        // The browser's tab the session is on.
        const tab =
          this.browserAdapter
            .listSessions?.()
            .find((session) => session.sessionId === sessionId)?.targetId ??
          null;
        if (acting) {
          // One watch that acts per browser tab, and none on a tab that a
          // watch opened for itself. The place is taken before anything is
          // waited for, so that two arming calls cannot both get it.
          if (tab === null) {
            throw new Error(`no attached tab has the session ${sessionId}`);
          }
          if (this.ownsSession(sessionId, tab)) {
            throw new Error(
              'that tab was opened by a watch for itself; reactions: "act" on an attached tab is for a tab you attached',
            );
          }
          const holder = this.actingTabs.get(tab);
          if (holder !== undefined) {
            throw new Error(
              `watch ${holder} already acts on that tab; one watch that acts per tab`,
            );
          }
          this.actingTabs.set(tab, name);
          actingTab = tab;
        }
        if (tab !== null) {
          // The arming call is a call on the tab like any other, whether
          // its watch acts or only reads: it waits for a reaction that has
          // the tab, and holds the next one back until it is over.
          await this.turns.enter(tab);
          stopIfCancelled();
        }
        if (acting) {
          // The pin is a path, taken from where the browser says the tab
          // is: not from what its page says.
          const address = await bounded(
            Promise.resolve().then(() =>
              this.browserAdapter.tabAddress(sessionId),
            ),
            this.limits.openTabMs,
            "the browser did not say where the tab is",
          ).catch((error) => {
            if (controller.signal.aborted) {
              throw error;
            }
            return null;
          });
          stopIfCancelled();
          const page = typeof address === "string" ? webUrl(address) : null;
          if (!page) {
            throw new Error(
              'reactions: "act" on an attached tab needs Chrome or Edge, and a tab on an http: or https: page',
            );
          }
          const path = `${page.origin}${page.pathname}`;
          if (urlPrefix === null) {
            if (path.length > MAX_URL_PREFIX) {
              throw new Error(
                `the tab's address is longer than urlPrefix may be (${MAX_URL_PREFIX} characters); give a urlPrefix`,
              );
            }
            urlPrefix = path;
          } else if (!withinUrlPrefix(address, urlPrefix)) {
            throw new Error("the tab is outside urlPrefix");
          }
          // The browser treats the tab as focused, as a call's first input
          // asks it, so that a reaction's input arrives while the tab is
          // in the background.
          const agreed = await bounded(
            Promise.resolve().then(() =>
              this.browserAdapter.treatAsFocused(sessionId),
            ),
            this.limits.openTabMs,
            "the browser did not say whether it can act on a background tab",
          );
          stopIfCancelled();
          if (!agreed) {
            throw new Error(
              'this browser cannot act on a tab in the background, so reactions: "act" is not available here; it needs Chrome or Edge',
            );
          }
        }
        // An attached tab is pinned to where it is now.
        const here = await whereIsIt();
        stopIfCancelled();
        origin = here.origin;
        if (!origin) {
          throw new Error(
            "the tab is on a page without an origin of its own, such as about:blank; a watch is pinned to its tab's origin, so open the page first",
          );
        }
        if (urlPrefix && new URL(urlPrefix).origin !== origin) {
          throw new Error(`urlPrefix must be on the tab's origin, ${origin}`);
        }
        if (!inside(here)) {
          throw new Error(`the tab is at ${here.url}, outside urlPrefix`);
        }
      }
      // Asked wherever arming has waited: the tab must still be on a page
      // of the pin.
      const stillInside = async () => {
        const where = await whereIsIt();
        stopIfCancelled();
        if (!inside(where)) {
          throw new Error(
            `the tab left ${urlPrefix ?? origin} while the watch was being armed`,
          );
        }
      };
      if (ready) {
        await waitFor(ready, "ready did not hold");
        stopIfCancelled();
        await stillInside();
      }

      if (dry) {
        const pin = {
          origin,
          ...(urlPrefix ? { urlPrefix } : {}),
          counts: true,
        };
        const left = () =>
          new Error(`the tab left ${urlPrefix ?? origin} before it was read`);
        // The page's elements in one reading, and each endpoint asked
        // once, as a watch's first reading asks them.
        const ofPage = triggers.filter((trigger) => trigger.source !== "fetch");
        const paged =
          ofPage.length === 0
            ? null
            : await bounded(
                Promise.resolve().then(() =>
                  this.browserAdapter.readTriggers(
                    sessionId,
                    ofPage.map(
                      ({ name: trigger, items, fields, where, key }) => ({
                        name: trigger,
                        items,
                        fields,
                        where,
                        key,
                      }),
                    ),
                    pin,
                  ),
                ),
                this.limits.readTimeoutMs,
                "the page did not answer the reading",
              );
        stopIfCancelled();
        if (paged && (paged.origin !== origin || paged.outside)) {
          throw left();
        }
        const reading = { triggers: [] };
        for (const [index, trigger] of triggers.entries()) {
          if (trigger.source !== "fetch") {
            reading.triggers[index] = paged.triggers[ofPage.indexOf(trigger)];
            continue;
          }
          // Given up on with the dry run: what has not been sent to the
          // page by then is not sent, whatever becomes of the tab.
          const given = new AbortController();
          const giveUp = () => given.abort();
          controller.signal.addEventListener("abort", giveUp, { once: true });
          const got = await bounded(
            Promise.resolve().then(() =>
              this.browserAdapter.readEndpoint(
                sessionId,
                {
                  name: trigger.name,
                  url: settleEndpoint(
                    trigger,
                    origin,
                    endpointPrefix,
                    `triggers[${index}].fetch.url`,
                  ),
                  items: trigger.itemsPath,
                  fields: trigger.fieldPaths,
                  where: trigger.where,
                  key: trigger.key,
                  maxBytes: ENDPOINT_LIMITS.maxBytes,
                  timeoutMs: Math.max(
                    1,
                    Math.min(
                      ENDPOINT_LIMITS.timeoutMs,
                      Math.floor(this.limits.readTimeoutMs * 0.8),
                    ),
                  ),
                },
                pin,
                { signal: given.signal },
              ),
            ),
            this.limits.readTimeoutMs,
            "the page did not answer the reading",
          )
            .catch((error) => {
              given.abort();
              throw error;
            })
            .finally(() => {
              controller.signal.removeEventListener("abort", giveUp);
            });
          stopIfCancelled();
          if (got.outside || (!got.failed && got.origin !== origin)) {
            throw left();
          }
          if (got.failed || !got.trigger) {
            throw new Error(
              `the endpoint of ${trigger.name} could not be read: ${typeof got.failed === "string" ? got.failed : "the page gave no answer"}`,
            );
          }
          reading.triggers[index] = got.trigger;
        }
        // As after the first reading of a watch: an answer the page gave
        // just before it left is not a reading of the pinned page.
        await stillInside();
        // The tab is closed, and not waited for here: whoever ends the
        // registry waits for it, once.
        void this.closeOwnTab(ownTab, sessionId);
        return {
          origin,
          ...(urlPrefix ? { urlPrefix } : {}),
          // What the reading kept of each trigger: the items that pass
          // where, one per key, without the refs they were read through;
          // and how many elements it read before where, and for each field
          // how many of them it read a value from.
          triggers: triggers.map(({ name: trigger, fields }, index) => {
            const read = reading.triggers[index] ?? {};
            // A count as the page gave it, if it is one, and no more than
            // the elements read; the field names are the file's, not the
            // page's.
            const count = (value, most = Number.MAX_SAFE_INTEGER) =>
              Number.isSafeInteger(value) && value >= 0
                ? Math.min(value, most)
                : 0;
            const readCount = count(read.read);
            return {
              name: trigger,
              items: (read.items ?? []).map(({ key, fields }) => ({
                key,
                fields,
              })),
              ...(read.read !== undefined
                ? {
                    read: readCount,
                    valuesRead: Object.fromEntries(
                      Object.keys(fields).map((field) => [
                        field,
                        count(
                          Object.hasOwn(read.valuesRead ?? {}, field)
                            ? read.valuesRead[field]
                            : undefined,
                          readCount,
                        ),
                      ]),
                    ),
                  }
                : {}),
              ...(read.invalid ? { invalid: read.invalid } : {}),
              ...(read.truncated ? { truncated: true } : {}),
              ...(read.error ? { error: read.error } : {}),
            };
          }),
        };
      }

      watch = {
        name,
        instance: instanceId(),
        definition,
        sessionId,
        origin,
        urlPrefix,
        acting,
        once,
        // Whether a trigger has reported an item: for a watch that is
        // used up by that, the reading it happened in is its last.
        fired: false,
        own: ownTab,
        actingTab,
        armedAt: new Date().toISOString(),
        state: "arming",
        away: false,
        controller,
        // entries of { event, size, capped, returned }
        queue: [],
        cappedEvents: 0,
        cappedBytes: 0,
        lastSeq: 0,
        // The highest seq a pull has returned, and the highest
        // acknowledged.
        returned: 0,
        acked: 0,
        waiter: null,
        failed: 0,
        wakeups: false,
        changeWatch: null,
        changed: false,
        looking: false,
        lastLookAt: 0,
        lookTimer: null,
        idleTimer: null,
        renewTimer: null,
        keepTimer: null,
        lastActivityAt: Date.now(),
        endedAt: null,
      };
      watch.set = new HandlerSet({
        handlers: triggers,
        sessionId,
        browserAdapter: this.browserAdapter,
        getTools: this.getTools,
        signal: controller.signal,
        endpointGate: this.endpointGate,
        // Used up by its first item: the reading that reported it is the
        // last, and what follows it in the same look is not begun.
        spent: () => watch.once && watch.fired,
        readTimeoutMs: this.limits.readTimeoutMs,
        actionTimeoutMs: acting ? this.limits.actionMs : null,
        // Both in the order they happen in a reading.
        onFire: (trigger, detail, memo) =>
          this.enqueue(
            watch,
            { trigger, ...detail },
            // A report is kept as seen once it was taken; what a reaction
            // acted on was written down before it acted.
            {
              memo: memory && detail.handled !== true ? memo : null,
              item: true,
            },
          ),
        // A fault that turns a trigger off is never dropped for a full
        // queue: there is at most one per trigger.
        onFault: ({ name: trigger, ...detail }) =>
          this.enqueue(
            watch,
            { fault: { trigger, ...detail } },
            { always: DISABLING_FAULTS.has(detail.kind) },
          ),
        memory: memory?.entries ?? null,
        checkpoint: memory?.checkpoint ?? null,
        onChange: memory?.onChange ?? null,
        // On a tab the caller attached a reaction acts only while no call
        // is on the tab, and its input is held to a leave of its own: the
        // pin, and the end of the watch.
        turn: actingTab
          ? () =>
              this.turns.take(actingTab, {
                signal: controller.signal,
                limitMs: this.limits.turnMs,
                leave: {
                  signal: controller.signal,
                  pin: { origin, urlPrefix },
                },
              })
          : null,
        turnMs: this.limits.turnMs,
      });
      watch.set.pinOrigin(origin, urlPrefix);
      // The address each endpoint trigger asks, of this origin alone.
      watch.set.settleEndpoints(origin, endpointPrefix);
      if (memory) {
        watch.memory = memory;
        // What to keep of each trigger: the keys it has seen, without
        // those whose report nobody has taken yet, which are to fire again
        // if the watcher goes before they are; and what its guards count.
        memory.snapshot = () => {
          const waiting = new Map();
          for (const { memo } of watch.queue) {
            if (memo) {
              waiting.set(
                memo.entry,
                (waiting.get(memo.entry) ?? new Set()).add(memo.id),
              );
            }
          }
          return watch.set.entries.map((entry) => ({
            name: entry.handler.name,
            ...watch.set.kept(entry, waiting.get(entry)),
            // The keys reactions acted on, for a caller that carries
            // nothing else to the watch's next tab.
            acted: [...entry.acted].filter((id) => entry.seen.has(id)),
            runs: [...entry.runs],
            off: entry.off,
          }));
        };
        // For a caller that took an event's line and can no longer say so
        // with a cursor, the watch having been forgotten by then.
        memory.taken = (seq) => this.acknowledge(watch, seq);
        // A trigger that resumes fires nothing until the watch is armed.
        watch.set.holding = true;
      }

      // The first reading: the baseline, and the events of triggers whose
      // existing is "fire".
      watch.lastLookAt = Date.now();
      try {
        await watch.set.check();
      } catch (error) {
        throw error instanceof LeftOrigin
          ? new Error(`${error.message} while the watch was being armed`)
          : error;
      }
      stopIfCancelled();
      // An item read the page refused because the tab had just left looks
      // like an item that went away, so where the tab is now is asked once
      // more: a watch is not armed on a tab that is somewhere else.
      await stillInside();
      // A guard that turned a trigger off, not one that only noted
      // something.
      const off = watch.set.faults.find(
        (fault) =>
          DISABLING_FAULTS.has(fault.kind) &&
          watch.set.entries.some(
            (entry) => entry.off && entry.handler.name === fault.name,
          ),
      );
      if (off) {
        const { name: trigger, kind, ...detail } = off;
        throw new Error(
          `trigger ${trigger} cannot be watched: ${kind}${detail.error ? `, ${detail.error}` : ""}${detail.dropped ? `, ${detail.dropped} items at once with existing "fire"` : ""}`,
        );
      }
      await this.installSignal(watch);
      stopIfCancelled();

      if (actingTab) {
        // The last step, so that an arming that fails has touched
        // nothing: while the watch lives a confirm on the tab is
        // dismissed, since a reaction's click may raise one and nobody is
        // there to read it. Set back when the watch ends.
        watch.restoreConfirm =
          await this.browserAdapter.dismissConfirms(sessionId);
        stopIfCancelled();
      }
      watch.set.holding = false;
      watch.state = "watching";
      // One look soon: what changed between the first reading and the
      // signal being in place was not signalled.
      watch.changed = true;
      this.byName.set(name, watch);
      this.byInstance.set(watch.instance, watch);
      this.touch(watch);
      watch.renewTimer = this.every(this.limits.signalRenewMs, () =>
        this.renewSignal(watch),
      );
      // A tab that was closed or detached is noticed without waiting for
      // the next reading to fail.
      watch.aliveTimer = this.every(this.limits.aliveCheckMs, () => {
        if (watch.state === "watching" && !this.sessionAlive(watch)) {
          this.end(watch, "tab");
        }
      });
      this.plan(watch);
      // What was there at the first reading and was asked to be reported
      // (existing: "fire") is its event: it is used up by arming.
      this.endIfUsedUp(watch);
      return { armed: true, ...this.describe(watch) };
    } catch (error) {
      // Nothing is left of a watch that was not armed: no reading, no page
      // signal, and not the tab it opened.
      controller.abort();
      if (watch) {
        this.stop(watch);
      } else {
        if (ownTab) {
          void this.closeOwnTab(ownTab, sessionId);
        }
        if (actingTab) {
          this.actingTabs.delete(actingTab);
        }
      }
      throw error;
    } finally {
      signal?.removeEventListener("abort", onCancel);
      this.arming.delete(name);
      this.armingOwn.delete(name);
      this.armingControllers.delete(controller);
    }
  }

  every(ms, work) {
    const timer = setInterval(() => {
      Promise.resolve()
        .then(work)
        .catch(() => {});
    }, ms);
    timer.unref?.();
    return timer;
  }

  // The page's change signal, where the browser has one. Bounded: a page
  // that does not answer leaves the watch on its timer.
  async installSignal(watch) {
    const installation = new AbortController();
    const cancel = () => installation.abort();
    watch.controller.signal.addEventListener("abort", cancel, { once: true });
    let timer;
    try {
      const installing = Promise.resolve()
        .then(() =>
          this.browserAdapter.watchChanges?.(
            watch.sessionId,
            () => this.wake(watch),
            {
              lifeMs: this.limits.signalLifeMs,
              signal: installation.signal,
            },
          ),
        )
        .catch(() => null);
      const installed = await Promise.race([
        installing,
        // Not waited for past its time, nor past the watch's end.
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(null), this.limits.signalInstallMs);
          timer.unref?.();
          installation.signal.addEventListener("abort", () => resolve(null), {
            once: true,
          });
        }),
      ]);
      const handle = typeof installed?.stop === "function" ? installed : null;
      if (!handle || watch.controller.signal.aborted) {
        // Too late, or not wanted any more: what was installed is removed.
        installation.abort();
        void installing.then((late) => late?.stop?.()).catch(() => {});
        return null;
      }
      const old = watch.changeWatch;
      watch.changeWatch = handle;
      watch.wakeups = true;
      void old?.stop().catch(() => {});
      return handle;
    } finally {
      clearTimeout(timer);
      watch.controller.signal.removeEventListener("abort", cancel);
    }
  }

  async renewSignal(watch) {
    if (watch.state !== "watching" || !watch.wakeups) {
      return;
    }
    const old = watch.changeWatch;
    if (!(await this.installSignal(watch)) && watch.state === "watching") {
      // The old one ends by itself soon: from here on the watch looks on
      // its timer.
      watch.changeWatch = null;
      watch.wakeups = false;
      void old?.stop().catch(() => {});
      this.plan(watch);
    }
  }

  // The page said it changed.
  wake(watch) {
    if (watch.state !== "watching") {
      return;
    }
    watch.changed = true;
    this.plan(watch);
  }

  // Sets the time of the next look: soon after the page said it changed,
  // else at the heartbeat, or the poll where there is no signal.
  plan(watch) {
    clearTimeout(watch.lookTimer);
    if (watch.state !== "watching" || watch.looking) {
      return;
    }
    const { minGapMs, heartbeatMs, pollMs } = this.limits;
    // (And when the next endpoint is to be asked, where a trigger reads
    // one: that has a clock of its own, and no change of the page moves
    // it.)
    const endpointAt = watch.set.nextEndpointAt?.() ?? null;
    const due = Math.min(
      watch.changed
        ? watch.lastLookAt + minGapMs
        : watch.lastLookAt + (watch.wakeups ? heartbeatMs : pollMs),
      endpointAt === null
        ? Infinity
        : Math.max(
            watch.lastLookAt + minGapMs,
            Date.now() + Math.max(0, endpointAt - performance.now()),
          ),
    );
    watch.lookTimer = setTimeout(
      () => {
        void this.look(watch);
      },
      Math.max(0, due - Date.now()),
    );
    watch.lookTimer.unref?.();
  }

  async look(watch) {
    if (watch.state !== "watching" || watch.looking) {
      return;
    }
    watch.looking = true;
    watch.changed = false;
    watch.lastLookAt = Date.now();
    try {
      // A reading belongs to no call, whatever started it.
      await inBackground(() => this.read(watch));
    } finally {
      watch.looking = false;
      this.plan(watch);
    }
  }

  sessionAlive(watch) {
    try {
      return this.browserAdapter
        .listSessions()
        .some((session) => session.sessionId === watch.sessionId);
    } catch {
      return false;
    }
  }

  async read(watch) {
    let failure = null;
    try {
      await watch.set.check();
      // A check in which nothing was due has seen nothing: the tab is
      // where the last reading found it, and what failed has not mended.
      if (watch.set.looked !== false) {
        watch.away = false;
        watch.failed = 0;
      }
    } catch (error) {
      if (error instanceof LeftOrigin) {
        // Not a failed reading: the page refused it, and nothing was read.
        watch.away = true;
      } else {
        failure = error;
      }
    }
    if (watch.state !== "watching") {
      return;
    }
    // Also when the reading failed after it had reported an item.
    if (this.endIfUsedUp(watch)) {
      return;
    }
    if (failure) {
      watch.failed += 1;
      if (!this.sessionAlive(watch)) {
        this.end(watch, "tab");
      } else if (
        failure instanceof ActionUnanswered ||
        failure instanceof EndpointFailing
      ) {
        // What that action may still do cannot be taken back: ending the
        // watch stops every input to its tab. And an endpoint that has
        // failed so many times in a row is not mended by the next look.
        this.end(watch, "readings", failure.message);
      } else if (watch.failed >= this.limits.failedReadings) {
        this.end(watch, "readings", failure.message);
      }
      return;
    }
    if (!watch.set.entries.some((entry) => !entry.off)) {
      this.end(watch, "faults");
    }
  }

  // A watch that is used up by its first item ends with the reading that
  // reported one: every item that reading found is in the queue, nothing
  // is read after it, and a watch that acts has acted for the last time.
  endIfUsedUp(watch) {
    if (!watch.once || !watch.fired || watch.state !== "watching") {
      return false;
    }
    this.end(watch, "once");
    return true;
  }

  // Adds an event, or counts it as dropped when the queue is full. always
  // is for the events that are outside the caps. item says the event is a
  // trigger's report of an item: one that is taken into the queue is what
  // uses a once watch up, and one that is dropped is not.
  enqueue(watch, body, { always = false, memo = null, item = false } = {}) {
    if (watch.state === "ended") {
      // Nobody will be told of it: where keys are kept, it is new again.
      memo?.entry.seen.delete(memo.id);
      return;
    }
    const event = {
      seq: watch.lastSeq + 1,
      at: new Date().toISOString(),
      ...body,
    };
    const size = Buffer.byteLength(JSON.stringify(event));
    const { queueEvents, queueBytes, eventBytes } = this.limits;
    const fits =
      always ||
      (size <= eventBytes &&
        watch.cappedEvents < queueEvents &&
        watch.cappedBytes + size <= queueBytes);
    if (!fits) {
      const last = watch.queue.at(-1);
      if (last && last.event.dropped !== undefined && !last.returned) {
        last.event.dropped += 1;
        return;
      }
      this.enqueue(watch, { dropped: 1 }, { always: true });
      return;
    }
    watch.lastSeq = event.seq;
    watch.queue.push({ event, size, capped: !always, returned: false, memo });
    if (!always) {
      watch.cappedEvents += 1;
      watch.cappedBytes += size;
    }
    // Before a waiting pull is answered with it: the reply says whether
    // anything more will be read.
    if (item) {
      watch.fired = true;
    }
    this.deliver(watch);
  }

  acknowledge(watch, seq) {
    let taken = false;
    while (watch.queue.length > 0 && watch.queue[0].event.seq <= seq) {
      const entry = watch.queue.shift();
      taken ||= Boolean(entry.memo);
      if (entry.capped) {
        watch.cappedEvents -= 1;
        watch.cappedBytes -= entry.size;
      }
    }
    watch.acked = Math.max(watch.acked, seq);
    if (taken) {
      // A report that was taken is one to keep as seen.
      watch.memory?.onChange?.();
    }
  }

  // Resolves once no tab a watch opened is still being closed, or after
  // the time a close is waited for: for a caller about to open another
  // tab for the same watch.
  tabsClosed() {
    const drained = (async () => {
      while (this.closingTabs.size > 0) {
        await Promise.allSettled([...this.closingTabs]);
      }
    })();
    return this.within(drained, this.limits.closeTabsMs, undefined);
  }

  // Acknowledges the events up to a cursor without waiting for the next
  // one: for a caller that has taken an event and will not pull again.
  acknowledged(since) {
    const { watch, seq } = this.parseCursor(since);
    this.acknowledge(watch, seq);
  }

  result(watch) {
    const entry = watch.queue[0];
    entry.returned = true;
    watch.returned = Math.max(watch.returned, entry.event.seq);
    return {
      name: watch.name,
      event: entry.event,
      cursor: this.cursor(watch, entry.event.seq),
      queued: watch.queue.length - 1,
      ...this.over(watch),
      // For a caller that gave the watch a memory: which key of which
      // trigger the event is the report of.
      ...(entry.memo
        ? {
            memo: {
              trigger: watch.set.entries.indexOf(entry.memo.entry),
              id: entry.memo.id,
            },
          }
        : {}),
    };
  }

  // What a pull's reply says when nothing more will be read: the watch
  // has ended, or is one that its first item uses up and has reported one.
  over(watch) {
    return watch.state === "ended" ||
      watch.ending ||
      (watch.once && watch.fired)
      ? { watching: false }
      : {};
  }

  // Hands the next event to a pull that waits for one.
  deliver(watch) {
    const waiter = watch.waiter;
    if (!waiter || watch.queue.length === 0) {
      return;
    }
    waiter.finish();
    waiter.resolve(this.result(watch));
  }

  touch(watch) {
    watch.lastActivityAt = Date.now();
    clearTimeout(watch.idleTimer);
    // Without idleMs a watch does not end for want of a pull: its one
    // reader is the program it runs in.
    if (watch.state !== "watching" || this.limits.idleMs == null) {
      return;
    }
    const check = () => {
      if (watch.state !== "watching") {
        return;
      }
      const idleFor = Date.now() - watch.lastActivityAt;
      // A pull that waits counts as activity.
      if (!watch.waiter && idleFor >= this.limits.idleMs) {
        this.end(watch, "idle");
        return;
      }
      watch.idleTimer = setTimeout(
        check,
        watch.waiter ? this.limits.idleMs : this.limits.idleMs - idleFor,
      );
      watch.idleTimer.unref?.();
    };
    watch.idleTimer = setTimeout(check, this.limits.idleMs);
    watch.idleTimer.unref?.();
  }

  parseCursor(since) {
    const match = typeof since === "string" ? CURSOR_PATTERN.exec(since) : null;
    const watch = match ? this.byInstance.get(match[1]) : null;
    if (!watch) {
      throw new Error(
        match
          ? "no watch has this cursor: it was unwatched, armed again, or removed after it ended"
          : "since must be a cursor that watch returned",
      );
    }
    const seq = Number(match[2]);
    // Only what a pull has returned can be acknowledged: a cursor made up
    // for a later event would drop events nobody received.
    if (seq > watch.returned) {
      throw new Error(
        `since is beyond the last event watch ${watch.name} returned; pass a cursor that watch returned`,
      );
    }
    return { watch, seq };
  }

  async pull(args, { signal } = {}) {
    const timeoutMs = args.timeoutMs ?? DEFAULT_PULL_TIMEOUT_MS;
    // Admitted in one step: nothing is acknowledged by a pull that is
    // refused.
    const { watch, seq } = this.parseCursor(args.since);
    if (watch.waiter) {
      throw new Error(
        `another pull is already waiting on watch ${watch.name}; one pull at a time`,
      );
    }
    if (signal?.aborted) {
      throw stoppedError(signal);
    }
    this.acknowledge(watch, seq);
    if (watch.state === "ended" && watch.queue.length === 0) {
      // Its ended event was acknowledged: nothing is left of it.
      this.remove(watch);
      throw new Error(`watch ${watch.name} has ended`);
    }
    this.touch(watch);
    if (watch.queue.length > 0) {
      return this.result(watch);
    }
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        waiter.finish();
        reject(stoppedError(signal));
      };
      const waiter = {
        resolve,
        reject,
        finish: () => {
          clearTimeout(waiter.timer);
          signal?.removeEventListener("abort", onAbort);
          watch.waiter = null;
          this.touch(watch);
        },
        timer: setTimeout(() => {
          waiter.finish();
          resolve({
            name: watch.name,
            timedOut: true,
            cursor: this.cursor(watch, watch.acked),
            queued: 0,
            ...this.over(watch),
          });
        }, timeoutMs),
      };
      watch.waiter = waiter;
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  // Stops everything a watch does. Nothing more is read, and the page
  // signal is removed.
  stop(watch) {
    watch.controller.abort();
    clearTimeout(watch.lookTimer);
    clearTimeout(watch.idleTimer);
    clearInterval(watch.renewTimer);
    clearInterval(watch.aliveTimer);
    const changeWatch = watch.changeWatch;
    watch.changeWatch = null;
    void changeWatch?.stop().catch(() => {});
    if (watch.own) {
      void this.closeOwnTab(watch.own, watch.sessionId);
    }
    // What a watch that acts on an attached tab took: the tab's place,
    // and the tab's answer to a confirm.
    if (
      watch.actingTab &&
      this.actingTabs.get(watch.actingTab) === watch.name
    ) {
      this.actingTabs.delete(watch.actingTab);
    }
    const restoreConfirm = watch.restoreConfirm;
    watch.restoreConfirm = null;
    restoreConfirm?.();
  }

  // A watch that ends by itself: its last event says why, and it is kept
  // for that to be pulled.
  end(watch, reason, error) {
    if (watch.state !== "watching") {
      return;
    }
    // Known before its ended event is handed to a pull that waits: that
    // reply says nothing more will be read, as a later one does.
    watch.ending = true;
    this.enqueue(
      watch,
      {
        ended: reason,
        ...(error
          ? { error: String(error).slice(0, this.limits.errorCharacters) }
          : {}),
      },
      { always: true },
    );
    watch.state = "ended";
    this.endedCount = (this.endedCount ?? 0) + 1;
    watch.endedAt = this.endedCount;
    this.stop(watch);
    // Without endedKeepMs it is kept until it is removed some other way.
    if (this.limits.endedKeepMs != null) {
      watch.keepTimer = setTimeout(
        () => this.remove(watch, `watch ${watch.name} has ended`),
        this.limits.endedKeepMs,
      );
      watch.keepTimer.unref?.();
    }
    const ended = [...this.byName.values()]
      .filter((other) => other.state === "ended")
      .sort((a, b) => a.endedAt - b.endedAt);
    for (const oldest of ended.slice(
      0,
      Math.max(0, ended.length - this.limits.ended),
    )) {
      this.remove(oldest, `watch ${oldest.name} has ended`);
    }
  }

  // Forgets a watch. A pull that waits on it fails with reason.
  remove(watch, reason = `watch ${watch.name} has ended`) {
    this.stop(watch);
    clearTimeout(watch.keepTimer);
    watch.state = "ended";
    if (this.byName.get(watch.name) === watch) {
      this.byName.delete(watch.name);
    }
    this.byInstance.delete(watch.instance);
    const waiter = watch.waiter;
    if (waiter) {
      waiter.finish();
      waiter.reject(new Error(reason));
    }
  }

  unwatch(name) {
    const watch = this.byName.get(name);
    if (!watch) {
      throw new Error(
        this.arming.has(name)
          ? `watch ${name} is still being armed`
          : `no watch is named ${name}`,
      );
    }
    const unread = watch.queue.length;
    this.remove(watch, `watch ${name} was unwatched`);
    return { unwatched: true, name, unread };
  }

  // unwatch, for the tool: a watch with a tab of its own also says whether
  // the browser closed it.
  async unwatchAndClose(name) {
    const watch = this.byName.get(name);
    const result = this.unwatch(name);
    return watch?.own
      ? {
          ...result,
          tabClosed: await this.within(
            watch.own.closing,
            this.limits.closeTabsMs,
            false,
          ),
        }
      : result;
  }

  list() {
    return {
      watches: [...this.byName.values()].map((watch) => ({
        name: watch.name,
        sessionId: watch.sessionId,
        origin: watch.origin,
        armedAt: watch.armedAt,
        queued: watch.queue.length,
        cursor: this.cursor(watch, watch.acked),
        state:
          watch.state === "ended" ? "ended" : watch.away ? "away" : "watching",
        ...(watch.own ? { tab: "own", targetId: watch.own.targetId } : {}),
        ...(watch.urlPrefix ? { urlPrefix: watch.urlPrefix } : {}),
        ...(watch.once ? { once: true } : {}),
        ...(watch.acting
          ? {
              reactions: "act",
              handled: [...watch.set.handled.values()].reduce(
                (sum, count) => sum + count,
                0,
              ),
            }
          : {}),
        ignored: watch.set.ignored,
        stale: watch.set.stale,
        ...this.offTriggers(watch),
        ...(watch.wakeups || watch.state === "ended" ? {} : { wakeups: false }),
      })),
    };
  }

  // The triggers a guard turned off, by name.
  offTriggers(watch) {
    const off = watch.set.entries
      .filter((entry) => entry.off)
      .map((entry) => entry.handler.name);
    return off.length > 0 ? { off } : {};
  }

  // The server is going away: nothing more is armed, every watch ends,
  // and so does an arming under way. Resolves when the tabs watches opened
  // are closed, those of the armings included, or after closeTabsMs,
  // whichever is first; the browser connections can be closed after that.
  closeAll() {
    this.closed = true;
    for (const controller of this.armingControllers) {
      controller.abort();
    }
    for (const watch of [...this.byName.values()]) {
      this.remove(watch, "the server is shutting down");
    }
    const drained = (async () => {
      // An arming that was cancelled closes its tab a moment later.
      while (this.armingOwn.size > 0 || this.closingTabs.size > 0) {
        await Promise.allSettled([...this.closingTabs]);
        await new Promise((resolve) => {
          setTimeout(resolve, 5).unref?.();
        });
      }
    })();
    return this.within(drained, this.limits.closeTabsMs, undefined);
  }
}

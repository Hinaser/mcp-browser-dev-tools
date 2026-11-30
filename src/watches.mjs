import { randomBytes } from "node:crypto";

import { stoppedError } from "./action-retry.mjs";
import {
  HANDLER_READ_TIMEOUT_MS,
  HandlerSet,
  LeftOrigin,
  MAX_HANDLERS,
  prepareHandlers,
} from "./handlers.mjs";
import { normalizeWaitForOptions } from "./wait-for.mjs";

// Watches that outlive a call: the watch tool arms one on an attached tab,
// the server reads the page when the page says it changed, what fires is
// queued as events, and the agent pulls them with a cursor. Nothing here
// acts on the page or runs a command.

export const WATCH_LIMITS = {
  // Live watches, those being armed included, and ended ones still kept.
  watches: 20,
  ended: 20,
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
  errorCharacters: 500,
};

export const DEFAULT_READY_TIMEOUT_MS = 10_000;
export const MAX_READY_TIMEOUT_MS = 60_000;
export const DEFAULT_PULL_TIMEOUT_MS = 30_000;
export const MAX_PULL_TIMEOUT_MS = 600_000;

const NAME_PATTERN = /^[a-z0-9_-]{1,40}$/;
const CURSOR_PATTERN = /^([a-z0-9]{10})\.(0|[1-9][0-9]{0,8})$/;
// The steps a trigger of a tool watch may use: they read and decide, and
// none acts on the page.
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
];
const PULL_FIELDS = ["since", "timeoutMs"];

function assertObservingSteps(steps, path) {
  for (const [index, step] of (steps ?? []).entries()) {
    const stepPath = `${path}[${index}]`;
    if (!WATCH_STEP_TOOLS.has(step?.tool)) {
      throw new Error(
        `${stepPath}: a trigger of the watch tool may use only if and return; steps that act on the page (${step?.tool}) are not in this beta's watch tool, only in run_steps handlers`,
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
  constructor({ browserAdapter, getTools, limits = {} }) {
    this.browserAdapter = browserAdapter;
    this.getTools = getTools;
    this.limits = { ...WATCH_LIMITS, ...limits };
    this.byName = new Map();
    this.byInstance = new Map();
    // Names being armed: each holds a place among the live watches.
    this.arming = new Set();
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
    if (args.tab !== "attached") {
      throw new Error(
        args.tab === "own"
          ? 'tab "own" (a tab the watch opens for itself) is not in this beta; attach the tab and use "attached"'
          : 'tab must be "attached"',
      );
    }
    if (!Array.isArray(args.triggers) || args.triggers.length === 0) {
      throw new Error("triggers must list at least one trigger");
    }
    if (args.triggers.length > MAX_HANDLERS) {
      throw new Error(`triggers allows at most ${MAX_HANDLERS} triggers`);
    }
    for (const [index, trigger] of args.triggers.entries()) {
      assertObservingSteps(
        trigger?.steps,
        `arguments.triggers[${index}].steps`,
      );
    }
    const triggers = prepareHandlers(
      args.triggers.map((trigger) =>
        trigger && typeof trigger === "object" && !Array.isArray(trigger)
          ? { ...trigger, existing: trigger.existing ?? "baseline" }
          : trigger,
      ),
      { getTools: this.getTools, sessionId, path: "arguments.triggers" },
    );
    let ready = null;
    let readyAfterDefaults = null;
    if (args.ready !== undefined) {
      const readyTimeoutMs = args.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
      ready = { ...args.ready, timeoutMs: readyTimeoutMs };
      readyAfterDefaults = normalizeWaitForOptions(ready, "ready");
    } else if (args.readyTimeoutMs !== undefined) {
      throw new Error("readyTimeoutMs needs ready");
    }
    return {
      triggers,
      ready,
      // The arguments after defaults: two calls that mean the same watch
      // compare equal however they were written.
      definition: JSON.stringify({
        sessionId,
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
      ...(watch.wakeups ? {} : { wakeups: false }),
    };
  }

  cursor(watch, seq) {
    return `${watch.instance}.${seq}`;
  }

  async arm(args, { signal } = {}) {
    const sessionId = args.sessionId;
    const { triggers, ready, definition } = this.prepare(args, sessionId);
    const name = args.name;
    if (this.arming.has(name)) {
      throw new Error(`a watch named ${name} is being armed`);
    }
    const existing = this.byName.get(name);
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

    this.arming.add(name);
    // Aborted when the watch ends, and while arming when the call is
    // cancelled: no reading starts after that.
    const controller = new AbortController();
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
      const originOf = async () => {
        const page = await bounded(
          Promise.resolve().then(() =>
            this.browserAdapter.getPageState(sessionId),
          ),
          this.limits.readTimeoutMs,
          "the page did not say where it is",
        );
        try {
          const { origin } = new URL(page.url);
          return origin && origin !== "null" ? origin : null;
        } catch {
          return null;
        }
      };
      const origin = await originOf();
      stopIfCancelled();
      if (!origin) {
        throw new Error(
          "the tab is on a page without an origin of its own, such as about:blank; a watch is pinned to its tab's origin, so open the page first",
        );
      }

      watch = {
        name,
        instance: instanceId(),
        definition,
        sessionId,
        origin,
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
        readTimeoutMs: this.limits.readTimeoutMs,
        // Both in the order they happen in a reading.
        onFire: (trigger, detail) =>
          this.enqueue(watch, { trigger, ...detail }),
        onFault: ({ name: trigger, ...detail }) =>
          this.enqueue(watch, { fault: { trigger, ...detail } }),
      });
      watch.set.pinOrigin(origin);

      if (ready) {
        // The wait has its own timeout; this one is for a page that stops
        // answering in the middle of it.
        await bounded(
          Promise.resolve().then(() =>
            this.browserAdapter.waitFor(sessionId, ready, {
              signal: controller.signal,
            }),
          ),
          ready.timeoutMs + this.limits.readySlackMs,
          "ready did not hold",
        );
        stopIfCancelled();
        const now = await originOf();
        stopIfCancelled();
        if (now !== origin) {
          throw new Error(
            `the tab left ${origin} while the watch was being armed`,
          );
        }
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
      if ((await originOf()) !== origin) {
        throw new Error(
          `the tab left ${origin} while the watch was being armed`,
        );
      }
      stopIfCancelled();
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
      this.plan(watch);
      return { armed: true, ...this.describe(watch) };
    } catch (error) {
      // Nothing is left of a watch that was not armed: no reading, no page
      // signal.
      controller.abort();
      if (watch) {
        this.stop(watch);
      }
      throw error;
    } finally {
      signal?.removeEventListener("abort", onCancel);
      this.arming.delete(name);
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
    const due = watch.changed
      ? watch.lastLookAt + minGapMs
      : watch.lastLookAt + (watch.wakeups ? heartbeatMs : pollMs);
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
      await this.read(watch);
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
      watch.away = false;
      watch.failed = 0;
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
    if (failure) {
      watch.failed += 1;
      if (!this.sessionAlive(watch)) {
        this.end(watch, "tab");
      } else if (watch.failed >= this.limits.failedReadings) {
        this.end(watch, "readings", failure.message);
      }
      return;
    }
    if (!watch.set.entries.some((entry) => !entry.off)) {
      this.end(watch, "faults");
    }
  }

  // Adds an event, or counts it as dropped when the queue is full. always
  // is for the events that are outside the caps.
  enqueue(watch, body, { always = false } = {}) {
    if (watch.state === "ended") {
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
    watch.queue.push({ event, size, capped: !always, returned: false });
    if (!always) {
      watch.cappedEvents += 1;
      watch.cappedBytes += size;
    }
    this.deliver(watch);
  }

  acknowledge(watch, seq) {
    while (watch.queue.length > 0 && watch.queue[0].event.seq <= seq) {
      const entry = watch.queue.shift();
      if (entry.capped) {
        watch.cappedEvents -= 1;
        watch.cappedBytes -= entry.size;
      }
    }
    watch.acked = Math.max(watch.acked, seq);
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
    };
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
    if (watch.state !== "watching") {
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
    const changeWatch = watch.changeWatch;
    watch.changeWatch = null;
    void changeWatch?.stop().catch(() => {});
  }

  // A watch that ends by itself: its last event says why, and it is kept
  // for that to be pulled.
  end(watch, reason, error) {
    if (watch.state !== "watching") {
      return;
    }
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
    watch.keepTimer = setTimeout(
      () => this.remove(watch, `watch ${watch.name} has ended`),
      this.limits.endedKeepMs,
    );
    watch.keepTimer.unref?.();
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
        ignored: watch.set.ignored,
        stale: watch.set.stale,
        ...(watch.wakeups || watch.state === "ended" ? {} : { wakeups: false }),
      })),
    };
  }

  // The server is going away.
  closeAll() {
    for (const watch of [...this.byName.values()]) {
      this.remove(watch, "the server is shutting down");
    }
  }
}

import { prefixFrameReport } from "./page-context.mjs";

// Actions (click, type, select, press_key, hover, and run_steps batches that
// contain them) report what they changed, so an agent can confirm the result
// without reading the page again. The page records a baseline of its visible
// headings and controls before the action; afterwards the server waits for
// the page to settle and asks for the difference.

// The page has settled when its DOM has been quiet this long, and the
// requests and short timers the action started have finished.
export const CHANGE_QUIET_MS = 150;
// Most time to wait for that on the same document.
export const CHANGE_SETTLE_MS = 2000;
// Most time to wait while a navigation the action started loads.
export const CHANGE_NAVIGATION_MS = 10_000;
const CHANGE_POLL_MS = 50;
const NEW_PAGE_NODES = 40;
const EVENT_SCAN_LIMIT = 1000;
const MESSAGE_LIMIT = 5;
const MESSAGE_CHARS = 200;
export const CHANGE_REPORTING_TOOLS = new Set([
  "click",
  "drag",
  "hover",
  "type",
  "select",
  "press_key",
  "upload_file",
]);

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function clip(text, limit = MESSAGE_CHARS) {
  const value = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return value.length > limit ? `${value.slice(0, limit)}...` : value;
}

function since(events, startedAt) {
  return events.filter((event) => (event?.capturedAt ?? "") >= startedAt);
}

// The unfinished requests the action started, from the session's in-flight
// list, which holds only the http(s) document, fetch, and XHR requests a
// page's result depends on. A pending document request means a navigation
// is under way.
export function settleRequests(requests, startedAt) {
  return requests
    .filter((request) => (request.startedAt ?? "") >= startedAt)
    .map((request) => ({
      url: request.url,
      document:
        String(request.resourceType ?? "").toLowerCase() === "document" ||
        Boolean(request.navigation),
    }));
}

function errorText(event) {
  if (event.kind === "exception") {
    const description =
      typeof event.exception === "string" ? event.exception : null;
    return description ? description.split("\n")[0] : event.text;
  }
  return event.text;
}

// Repeats (a reconnecting EventSource, a retried request) appear once.
function capMessages(messages) {
  const unique = Array.from(new Set(messages.map((message) => clip(message))));
  return {
    items: unique.slice(0, MESSAGE_LIMIT),
    more: Math.max(0, unique.length - MESSAGE_LIMIT),
  };
}

// A missing favicon is logged as an error on most pages a navigation opens.
function isFaviconError(event) {
  return /\/favicon\.ico(?:[?#]|$)/i.test(event.url ?? "");
}

// Console errors, uncaught exceptions, and dialogs since startedAt.
export function eventChanges(events, startedAt) {
  const recent = since(events, startedAt);
  const errors = recent
    .filter(
      (event) =>
        event.kind === "exception" ||
        ((event.kind === "console" || event.kind === "log") &&
          event.level === "error" &&
          !isFaviconError(event)),
    )
    .map(errorText);
  const dialogs = recent
    .filter((event) => event.kind === "dialog" && event.phase === "opened")
    .map((event) => `${event.dialogType ?? "dialog"}: ${event.message ?? ""}`);
  return { errors: capMessages(errors), dialogs: capMessages(dialogs) };
}

function addList(changes, key, list) {
  if (list?.items?.length > 0 || list?.lines?.length > 0) {
    changes[key] = list.items ?? list.lines;
  }
  if (list?.more > 0) {
    changes[`${key}More`] = list.more;
  }
}

// Shapes the page's report, the events, and anything still loading into the
// changes field. Lists that are empty are left out; { none: true } says the
// action changed nothing the report covers.
export function formatChanges({ report, events, pending }) {
  const changes = {};
  if (report?.newDocument) {
    changes.navigated = true;
    changes.url = report.url;
    changes.title = report.title;
    changes.nodes = report.nodes;
    if (report.more > 0) {
      changes.nodesMore = report.more;
    }
  } else if (report && !report.lost) {
    if (report.urlChanged) {
      changes.url = report.url;
    }
    if (report.titleChanged) {
      changes.title = report.title;
    }
    addList(changes, "added", report.added);
    addList(changes, "removed", report.removed);
    addList(changes, "updated", report.updated);
    addList(changes, "text", report.text);
  } else {
    changes.unavailable = true;
  }
  addList(changes, "consoleErrors", events.errors);
  addList(changes, "dialogs", events.dialogs);
  if (pending.length > 0) {
    changes.stillLoading = pending.slice(0, 3).map((request) => request.url);
  }
  return Object.keys(changes).length > 0 ? changes : { none: true };
}

export class ChangeTracker {
  constructor(browserAdapter, options = {}) {
    this.browserAdapter = browserAdapter;
    // The page drops baselines this server no longer tracks (an action
    // that ended without a report) when the next one is taken, so the
    // tracker names itself and its baselines in progress for each session.
    this.owner = crypto.randomUUID();
    this.active = new Map();
    this.quietMs = options.quietMs ?? CHANGE_QUIET_MS;
    this.settleMs = options.settleMs ?? CHANGE_SETTLE_MS;
    this.navigationMs = options.navigationMs ?? CHANGE_NAVIGATION_MS;
    this.pollMs = options.pollMs ?? CHANGE_POLL_MS;
  }

  activeIds(sessionId) {
    if (!this.active.has(sessionId)) {
      this.active.set(sessionId, new Set());
    }
    return this.active.get(sessionId);
  }

  finish(baseline) {
    const ids = this.active.get(baseline.sessionId);
    ids?.delete(baseline.changeId);
    if (ids?.size === 0) {
      this.active.delete(baseline.sessionId);
    }
  }

  // Records the baseline. Returns null when the page cannot take one (it is
  // mid-navigation, or blocks scripts), and the action then reports nothing.
  // With frameKey, the changes are those inside that frame (an action on
  // an element named by a frame ref).
  // With watchOnly, the baseline takes no snapshot: it serves
  // waitUntilQuiet and ends with stop, never with a report.
  async begin(sessionId, frameKey = null, { watchOnly = false } = {}) {
    const changeId = crypto.randomUUID();
    const startedAt = new Date().toISOString();
    const active = this.activeIds(sessionId);
    active.add(changeId);
    try {
      const { documentId } = await this.browserAdapter.trackChanges(
        sessionId,
        "baseline",
        {
          changeId,
          owner: this.owner,
          active: Array.from(active),
          ...(frameKey ? { frameKey } : {}),
          ...(watchOnly ? { watchOnly } : {}),
        },
      );
      return { sessionId, changeId, documentId, startedAt, frameKey };
    } catch {
      this.finish({ sessionId, changeId });
      return null;
    }
  }

  // Ends tracking without a report, for an action that failed.
  async stop(baseline) {
    const { sessionId, changeId, documentId, frameKey } = baseline;
    this.finish(baseline);
    await this.browserAdapter
      .trackChanges(sessionId, "stop", {
        changeId,
        documentId,
        ...(frameKey ? { frameKey } : {}),
      })
      .catch(() => {});
  }

  async pending(sessionId, startedAt) {
    try {
      return settleRequests(
        (await this.browserAdapter.pendingRequests(sessionId)) ?? [],
        startedAt,
      );
    } catch {
      return [];
    }
  }

  async events(sessionId) {
    try {
      return (
        (await this.browserAdapter.getEvents(sessionId, EVENT_SCAN_LIMIT)) ?? []
      );
    } catch {
      return [];
    }
  }

  // Waits until the DOM is quiet and the requests and short timers started
  // since the baseline are done, or a navigation has loaded, within the
  // settle and navigation limits.
  //
  // A batch waits like this before a step that reads the page, with:
  // endedAt, when the step that changed the page ended; since, to count
  // requests from before the baseline (a navigation step is watched only
  // once its page has loaded); and signal, which ends the wait when
  // aborted. animations also waits for transitions and animations that are
  // about to end, for a caller whose page is looked at next.
  async waitUntilQuiet(
    baseline,
    { endedAt = Date.now(), since, animations = false, signal } = {},
  ) {
    const { sessionId, changeId, documentId, startedAt, frameKey } = baseline;
    const ids = {
      changeId,
      documentId,
      owner: this.owner,
      ...(frameKey ? { frameKey } : {}),
    };
    let pending = [];
    let status;
    let timedOut = false;
    let polls = 0;
    // Whether a request or a timer the wait counts was seen under way,
    // and when the page was first found without one after that.
    let sawBusy = false;
    let idleAt = null;
    while (true) {
      // The caller gave up, as run_tabs does when a tab times out.
      if (signal?.aborted) {
        return { pending: [], timedOut: false, lost: false, polls };
      }
      polls += 1;
      const elapsed = Date.now() - endedAt;
      try {
        status = await this.browserAdapter.trackChanges(
          sessionId,
          "status",
          ids,
        );
      } catch {
        // The old document is going away and the new one is not ready.
        status = { document: "unavailable" };
      }
      if (status.lost) {
        break;
      }
      // The requests are looked at after the page has answered, not
      // before: a timer that fired while the page was being asked has no
      // timer left to show, and the request it started is on the list
      // only by now.
      pending = await this.pending(sessionId, since ?? startedAt);
      if (pending.length > 0 || status.timers > 0) {
        sawBusy = true;
        idleAt = null;
      } else if (sawBusy && idleAt === null) {
        idleAt = Date.now();
      }
      // What a request or a timer leads to comes a moment after it is
      // over: from the first look that finds them all over, the page is
      // given the quiet time once more before it counts as settled.
      const rested =
        !sawBusy || (idleAt !== null && Date.now() - idleAt >= this.quietMs);

      // A new document has settled like the old one would: its DOM quiet
      // and its own fetches done.
      const loadingDocument = pending.some((request) => request.document);
      const quiet =
        elapsed >= this.quietMs &&
        status.quietMs >= this.quietMs &&
        !(status.timers > 0) &&
        !(animations && status.animations > 0) &&
        pending.length === 0 &&
        rested;
      if (
        status.document === "new" &&
        status.readyState !== "loading" &&
        quiet
      ) {
        break;
      }
      const navigating = status.document !== "same" || loadingDocument;
      if (!navigating && quiet) {
        break;
      }
      if (elapsed >= (navigating ? this.navigationMs : this.settleMs)) {
        timedOut = true;
        break;
      }
      await sleep(this.pollMs);
    }
    // polls is 1 when the page was already quiet.
    return { pending, timedOut, lost: status.lost === true, polls };
  }

  // Waits for the page to settle after the action, then asks the page for
  // the report.
  // waited: the caller has let the page settle already, and asks for
  // the report at once: true, or what its own wait found ({ pending,
  // timedOut }, as waitUntilQuiet answers).
  async settle(baseline, { waited = false, signal } = {}) {
    const { sessionId, changeId, documentId, startedAt, frameKey } = baseline;
    const ids = {
      changeId,
      documentId,
      owner: this.owner,
      ...(frameKey ? { frameKey } : {}),
    };
    // The agent looks at the page next, so a transition about to end is
    // waited for as well.
    const { pending, timedOut } = waited
      ? {
          pending: waited.pending ?? [],
          timedOut: waited.timedOut === true,
        }
      : await this.waitUntilQuiet(baseline, {
          animations: true,
          ...(signal ? { signal } : {}),
        });

    // Told to stop while it waited: nothing more is asked of the page,
    // and what was tracked is let go.
    if (signal?.aborted) {
      await this.stop(baseline);
      return null;
    }

    let report;
    try {
      report = await this.browserAdapter.trackChanges(sessionId, "report", {
        ...ids,
        limit: NEW_PAGE_NODES,
      });
    } catch {
      report = null;
    } finally {
      this.finish(baseline);
    }
    if (frameKey) {
      report = prefixFrameReport(report, frameKey);
    }
    return formatChanges({
      report,
      events: eventChanges(await this.events(sessionId), startedAt),
      pending: timedOut ? pending : [],
    });
  }

  // Runs action between a baseline and a report, and adds the report to its
  // result as changes. An action that throws, or whose element was not
  // found, ends tracking and returns as it would without it.
  async around(sessionId, action, frameKey = null) {
    const baseline = await this.begin(sessionId, frameKey);
    let result;
    try {
      result = await action();
    } catch (error) {
      if (baseline) {
        await this.stop(baseline);
      }
      throw error;
    }
    if (!baseline) {
      return result;
    }
    if (!result || typeof result !== "object" || result.found === false) {
      await this.stop(baseline);
      return result;
    }
    return { ...result, changes: await this.settle(baseline) };
  }
}

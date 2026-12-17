import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { newSessionId } from "./session-ids.mjs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  exportHarLikeSummary,
  filterConsoleMessages,
  InFlightRequests,
  summarizeNetworkRequests,
  withoutHeadersAndCookies,
} from "./session-events.mjs";
import {
  assertPageUrlAllowed,
  CDP_BASE_URL_SCHEME_MESSAGE,
  DEFAULT_CDP_BASE_URL,
  EndpointSettingError,
  endpointForDisplay,
  isHttpUrl,
  isLoopbackHost,
  isWebSocketUrl,
} from "./config.mjs";
import {
  BrowserLink,
  LINK_CLOSED_MESSAGE,
  LINK_SILENT_MESSAGE,
} from "./cdp-browser-link.mjs";
import {
  answerDialog,
  createDialogAnswers,
  reserveDialogAnswers,
  setDialogAnswers,
} from "./dialog-answers.mjs";
import { waitForPageCondition } from "./wait-for.mjs";
import {
  assertEnabled,
  assertPointerTarget,
  CHANGE_BINDING_PREFIX,
  buildChangeSignalExpression,
  buildChangeSignalStopExpression,
  buildInputRecorderExpression,
  buildPageContextExpression,
} from "./page-context.mjs";
import { buildCdpKeyEvents } from "./keyboard.mjs";
import { withinUrlPrefix } from "./url-prefix.mjs";
import { sendCheckedInput } from "./input-delivery.mjs";
import {
  callHoldGone,
  callIsOver,
  currentReaction,
  inputHeld,
  leaveGone,
} from "./tab-turns.mjs";
import { imageSize, SCREENSHOT_FILE_MODE } from "./screenshot-output.mjs";
import {
  applyNetworkOptions,
  describeNetworkState,
  inNetworkTurn,
  mockHeaders,
  takeMatchingRule,
} from "./network-control.mjs";
import {
  FrameKeys,
  probeScope,
  restoreFrameSelector,
  addFrameSnapshots,
  frameElementQuery,
  frameElementSnapshot,
  parseFrameRef,
  shiftFramePoints,
  unknownFrame,
  takeFileTarget,
  assertFileInput,
  uploadResult,
  describePointer,
  dragEnd,
  wheelScroll,
  dragPath,
  pointerFields,
  takeNextRef,
} from "./page-context.mjs";

// How long a drag waits after its first move for the page to start an HTML5
// drag, and the longest a drag's interception stays open.
const DRAG_START_MS = 100;
// The categories DevTools' Performance panel records, so a trace opens there
// with its timeline, call stacks, and CPU profile.
const TRACE_CATEGORIES = [
  "-*",
  "devtools.timeline",
  "disabled-by-default-devtools.timeline",
  "disabled-by-default-devtools.timeline.frame",
  "disabled-by-default-devtools.timeline.stack",
  "v8.execute",
  "disabled-by-default-v8.cpu_profiler",
  "blink.console",
  "blink.user_timing",
  "latencyInfo",
  "loading",
];
const TRACE_COMPLETE_MS = 60_000;
// A video capture stops by itself after maxDurationMs, 10 minutes unless
// asked, 30 at most, so a forgotten recording does not fill the disk. A
// stretch with no frame longer than VIDEO_GAP_WARN_S is reported, since a
// hidden or minimised tab sends none.
export const VIDEO_DEFAULT_DURATION_MS = 10 * 60_000;
export const VIDEO_MAX_DURATION_MS = 30 * 60_000;
const VIDEO_GAP_WARN_S = 5;
const ORPHANED_VIDEO_LIMIT = 8;
// How long a click may take to open a file chooser.
const FILE_CHOOSER_MS = 2000;
// The page actions that aim input at an element or set it, which the page
// refuses outside the pin of a watch that acts (runAction in
// page-script.mjs has the same list).
const ACTING_PAGE_ACTIONS = new Set([
  "pointer_target",
  "point_target",
  "prepare_type",
  "select",
  "focus",
  "html5_drag",
  "file_input",
]);

// What an action is refused with on the tab of a watch that acts, when the
// tab is outside the watch's pages. The page says the same (runAction in
// page-script.mjs), and a reaction takes either for an item to read again
// once the tab is back (isOutsidePin in handlers.mjs).
const OUTSIDE_PIN =
  "the tab is outside the pages its watch is pinned to, so nothing is sent to it there";

// What a reaction is told once its turn on the tab is over or its watch
// has ended: an action of it that was still under way sends nothing more.
const NO_LEAVE =
  "nothing more is sent for this reaction: its turn on the tab is over, or its watch has ended";
// The code of that refusal, for whoever runs the reaction.
export const LEAVE_GONE = "LEAVE_GONE";
const noLeave = () => Object.assign(new Error(NO_LEAVE), { code: LEAVE_GONE });
// What is left of a call once its work has ended is told this.
const CALL_OVER = "nothing more is sent for this call: its work has ended";

// The code of an action's refusal that came before the action sent
// anything.
export const NOTHING_SENT = "NOTHING_SENT";

function insidePin(url, pin) {
  if (pin.urlPrefix) {
    return withinUrlPrefix(url, pin.urlPrefix);
  }
  try {
    return new URL(url).origin === pin.origin;
  } catch {
    return false;
  }
}

// How long the first input on a tab waits for the browser to say it treats
// the tab as focused.
const ACT_AS_FRONT_MS = 2000;
const DRAG_SESSION_MS = 30_000;

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function toErrorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

// The world a trigger's endpoint is asked for in, and how long the
// browser is waited for to tell of it.
const ENDPOINT_WORLD = "mcp-browser-dev-tools-endpoint";
const ENDPOINT_WORLD_WAIT_MS = 2000;

function normalizeTarget(target) {
  return {
    targetId: target.id,
    type: target.type,
    title: target.title,
    url: target.url,
    attached: Boolean(target.attached),
    webSocketDebuggerUrl: target.webSocketDebuggerUrl,
  };
}

function inferTitle(url) {
  if (!url) {
    return "New Tab";
  }

  try {
    const parsed = new URL(url);
    return parsed.hostname || url;
  } catch {
    return url;
  }
}

function cdpBrowserFamily(config) {
  return config.browserFamily === "edge" ? "edge" : "chromium";
}

function buildDiscoveryBaseUrls(configuredBaseUrl) {
  const configured = new URL(configuredBaseUrl);
  const candidatePorts = [
    configured.port || "9222",
    "9223",
    "9224",
    "9225",
    "9226",
  ];
  const seen = new Set();
  const candidates = [];

  for (const port of candidatePorts) {
    const candidate = new URL(configured.toString());
    candidate.port = port;
    candidate.pathname = "/";
    candidate.search = "";
    candidate.hash = "";
    const normalized = candidate.toString().replace(/\/+$/, "");
    if (seen.has(normalized)) {
      continue;
    }

    seen.add(normalized);
    candidates.push(normalized);
  }

  return candidates;
}

function summarizeRemoteObject(object) {
  if (!object) {
    return null;
  }

  if (object.value !== undefined) {
    return object.value;
  }

  if (object.description) {
    return object.description;
  }

  if (object.unserializableValue) {
    return object.unserializableValue;
  }

  return {
    type: object.type,
    subtype: object.subtype,
    className: object.className,
  };
}

function summarizeCallFrames(callFrames = []) {
  return callFrames.map((frame) => ({
    functionName: frame.functionName || null,
    url: frame.url || null,
    lineNumber: frame.lineNumber ?? null,
    columnNumber: frame.columnNumber ?? null,
  }));
}

function firstCallFrame(stackTrace) {
  const frame = stackTrace?.callFrames?.[0];
  if (!frame) {
    return null;
  }

  return {
    functionName: frame.functionName || null,
    url: frame.url || null,
    lineNumber: frame.lineNumber ?? null,
    columnNumber: frame.columnNumber ?? null,
  };
}

function normalizeConsoleText(values = []) {
  const text = values
    .filter((value) => value !== null && value !== undefined)
    .map((value) =>
      typeof value === "string" ? value : JSON.stringify(value, null, 2),
    )
    .join(" ");

  return text || null;
}

function screenshotMimeType(format) {
  if (format === "jpeg") {
    return "image/jpeg";
  }

  if (format === "webp") {
    return "image/webp";
  }

  return "image/png";
}

// Resolves once the page has drawn two frames, or after a moment in a tab
// that draws none, as one in the background.
const PAGE_DRAWN = `new Promise((resolve) => {
  const done = () => resolve(true);
  setTimeout(done, 150);
  requestAnimationFrame(() => requestAnimationFrame(done));
})`;

function formatScreenshotResult(data, format, extras = {}) {
  return {
    format,
    mimeType: screenshotMimeType(format),
    encoding: "base64",
    byteLength: Buffer.byteLength(data, "base64"),
    data,
    ...extras,
  };
}

function normalizeWaitUntil(value) {
  if (value === "none" || value === "interactive") {
    return value;
  }

  return "complete";
}

function cdpLifecycleEventFor(waitUntil) {
  if (waitUntil === "interactive") {
    return "Page.domContentEventFired";
  }

  if (waitUntil === "none") {
    return null;
  }

  return "Page.loadEventFired";
}

function normalizeEvent(method, params) {
  if (method === "Runtime.consoleAPICalled") {
    const values = (params.args || []).map(summarizeRemoteObject);
    const source = firstCallFrame(params.stackTrace);
    return {
      kind: "console",
      level: params.type,
      timestamp: params.timestamp,
      text: normalizeConsoleText(values),
      values,
      source,
      stackTrace: summarizeCallFrames(params.stackTrace?.callFrames),
    };
  }

  if (method === "Runtime.exceptionThrown") {
    const exception = params.exceptionDetails?.exception ?? null;
    return {
      kind: "exception",
      timestamp: params.timestamp,
      text: params.exceptionDetails?.text,
      url: params.exceptionDetails?.url,
      lineNumber: params.exceptionDetails?.lineNumber,
      columnNumber: params.exceptionDetails?.columnNumber,
      stackTrace: summarizeCallFrames(
        params.exceptionDetails?.stackTrace?.callFrames,
      ),
      exception:
        exception && typeof exception === "object"
          ? summarizeRemoteObject(exception)
          : null,
    };
  }

  if (method === "Log.entryAdded") {
    const source = firstCallFrame(params.entry?.stackTrace);
    return {
      kind: "log",
      level: params.entry?.level,
      text: params.entry?.text,
      url: params.entry?.url,
      timestamp: params.entry?.timestamp,
      lineNumber: source?.lineNumber ?? null,
      columnNumber: source?.columnNumber ?? null,
      source,
      stackTrace: summarizeCallFrames(params.entry?.stackTrace?.callFrames),
    };
  }

  if (method === "Network.requestWillBeSent") {
    return {
      kind: "network",
      phase: "request",
      completed: false,
      timestamp: params.timestamp,
      requestId: params.requestId,
      method: params.request?.method,
      url: params.request?.url,
      resourceType: params.type,
      source: "protocol",
    };
  }

  if (method === "Network.responseReceived") {
    return {
      kind: "network",
      phase: "response",
      completed: false,
      timestamp: params.timestamp,
      requestId: params.requestId,
      url: params.response?.url,
      resourceType: params.type,
      status: params.response?.status,
      statusText: params.response?.statusText,
      mimeType: params.response?.mimeType,
      source: "protocol",
    };
  }

  if (method === "Network.loadingFinished") {
    return {
      kind: "network",
      phase: "finished",
      completed: true,
      failed: false,
      timestamp: params.timestamp,
      requestId: params.requestId,
      encodedBodySize: params.encodedDataLength ?? null,
      source: "protocol",
    };
  }

  if (method === "Network.loadingFailed") {
    return {
      kind: "network",
      phase: "failed",
      completed: true,
      failed: true,
      timestamp: params.timestamp,
      requestId: params.requestId,
      errorText: params.errorText,
      canceled: params.canceled ?? false,
      source: "protocol",
    };
  }

  if (
    method === "Page.frameNavigated" ||
    method === "Page.navigatedWithinDocument"
  ) {
    return {
      kind: "page",
      phase: "navigated",
      timestamp: new Date().toISOString(),
      url: params.frame?.url ?? params.url ?? null,
      frameId: params.frame?.id ?? params.frameId ?? null,
      loaderId: params.frame?.loaderId ?? params.loaderId ?? null,
    };
  }

  if (
    method === "Page.loadEventFired" ||
    method === "Page.domContentEventFired" ||
    method === "Page.frameStoppedLoading"
  ) {
    return {
      kind: "page",
      phase: method,
      timestamp: params.timestamp ?? new Date().toISOString(),
    };
  }

  if (
    method === "Page.javascriptDialogOpening" ||
    method === "Page.javascriptDialogClosed"
  ) {
    return {
      kind: "dialog",
      phase: method === "Page.javascriptDialogOpening" ? "opened" : "closed",
      dialogType: params.type ?? null,
      message: params.message ?? null,
      defaultPrompt: params.defaultPrompt ?? null,
      url: params.url ?? null,
    };
  }

  return {
    kind: "raw",
    method,
    params: withoutHeadersAndCookies(params),
  };
}

// What a port says that listens but has no /json/version: most likely a
// Chrome whose person turned remote debugging on in chrome://inspect,
// which answers only at the address of its WebSocket.
// The address to set is written with the host and port that answered,
// and nothing else of the address that was asked.
export function noDiscoveryMessage(host) {
  return `The debugging port answered 404 to /json/version. Chrome with remote debugging turned on in chrome://inspect answers only at its WebSocket: set CDP_BASE_URL to that address, ws://${host}/devtools/browser`;
}

async function parseJson(response, asked = null) {
  if (response.status === 404 && asked?.pathname === "/json/version") {
    // Said in place of a later port's silence, where several are tried.
    throw Object.assign(new Error(noDiscoveryMessage(asked.host)), {
      listening: true,
    });
  }
  if (!response.ok) {
    throw new Error(
      `CDP endpoint returned ${response.status} ${response.statusText}`,
    );
  }

  return response.json();
}

async function readWebSocketData(data) {
  if (typeof data === "string") {
    return data;
  }

  if (data instanceof ArrayBuffer) {
    return Buffer.from(data).toString("utf8");
  }

  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString(
      "utf8",
    );
  }

  if (typeof data?.text === "function") {
    return data.text();
  }

  return String(data);
}

// CDP reports a thrown value as text "Uncaught". An error's message is on
// the first line of its description ("Error: message"); a thrown primitive
// is in value.
function pageExceptionMessage(details) {
  const exception = details.exception;
  const description = exception?.description;
  if (typeof description === "string" && description.trim()) {
    return description.split("\n")[0].replace(/^[A-Za-z]*Error: /, "");
  }
  if (exception && "value" in exception && exception.value !== undefined) {
    return String(exception.value);
  }
  return details.text || "Page action failed";
}

// A stretch with no frame plays as one still frame. Longer than a few
// seconds, that is worth saying: the page did not repaint, or the tab was
// hidden or minimised, which stops Chrome's frames.
function videoGapWarnings(state) {
  const seconds = (value) => Math.round((value - state.startedAt) * 10) / 10;
  const gaps = [];
  const times = state.frames.map((frame) => frame.timestamp);
  times.push(state.stoppedAt ?? Date.now() / 1000);
  for (let index = 1; index < times.length; index += 1) {
    const gap = times[index] - times[index - 1];
    if (gap > VIDEO_GAP_WARN_S) {
      gaps.push({ gap, from: times[index - 1], to: times[index] });
    }
  }
  if (gaps.length === 0) {
    return [];
  }
  const longest = gaps.reduce((a, b) => (b.gap > a.gap ? b : a));
  const others =
    gaps.length > 1 ? ` and in ${gaps.length - 1} other stretch(es)` : "";
  return [
    `No frame arrived for ${Math.round(longest.gap * 10) / 10} s (from ${seconds(longest.from)} s to ${seconds(longest.to)} s into the recording)${others}: the page did not repaint, or the tab was hidden or minimised, so the video holds one frame there`,
  ];
}

// The endpoint check in config.mjs covers the address we discover on; the
// browser answers with the websocket to use, so that address is checked too.
export function assertDebuggerSocketUrl(websocketUrl, config) {
  if (config?.allowRemoteEndpoints) {
    return;
  }
  let hostname;
  try {
    hostname = new URL(websocketUrl).hostname;
  } catch {
    hostname = null;
  }
  if (!isLoopbackHost(hostname)) {
    throw new Error(
      "The browser's debugger websocket is not on this machine; set MCP_BROWSER_ALLOW_REMOTE_ENDPOINTS=1 to allow it",
    );
  }
}

// A connection to the browser's debugging port that fails before
// anything was sent is made again after these pauses. On Windows a
// connection to a browser that is running now and then fails after about
// 300 ms (ETIMEDOUT) while the next one goes through; nothing has reached
// the browser by then, so asking again repeats nothing.
export const CONNECT_RETRY_MS = [100, 300];

// Whether a fetch failed while connecting, or lost its connection: not an
// answer the browser gave, and not this server's own time limit.
const CONNECT_FAILURE_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EADDRNOTAVAIL",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
]);
export function connectFailed(error) {
  return CONNECT_FAILURE_CODES.has(error?.cause?.code);
}

// An error for a websocket that never opened: nothing was sent on it.
// noRetry: it is not to be opened again by the one that asked for it.
function neverOpened(message, noRetry = false) {
  const error = new Error(message);
  error.neverOpened = true;
  if (noRetry) {
    error.noRetry = true;
  }
  return error;
}

export class CdpSession {
  constructor(target, options = {}) {
    this.id = newSessionId();
    this.config = options.config ?? { browserFamily: "chromium" };
    this.target = target;
    this.connectRetryMs = options.connectRetryMs ?? CONNECT_RETRY_MS;
    this.eventBufferSize = options.eventBufferSize ?? 200;
    this.onClosed = options.onClosed ?? null;
    // The connection to the browser's own WebSocket, when the tab is
    // reached through it and has no WebSocket of its own.
    this.link = options.link ?? null;
    this.bufferedEvents = [];
    this.inFlight = new InFlightRequests();
    this.pending = new Map();
    this.nextMessageId = 1;
    this.connectedAt = new Date().toISOString();
    this.websocket = null;
    this.closed = false;
    this.eventWaiters = new Set();
    this.lastNavigationAt = null;
    this.lastReloadAt = null;
    this.viewportOverride = null;
    // Shared by every session on the tab; see attachToTarget.
    this.dialogAnswers = options.dialogAnswers ?? createDialogAnswers();
    this.video = null;
    // Frames: child sessions of cross-site iframes (attached in flatten
    // mode, by session id), the default execution context of each frame,
    // keyed by session and frame id, and the frame keys refs use.
    this.frameSessions = new Map();
    this.frameContexts = new Map();
    // frameId -> the world a trigger's endpoint is asked in there.
    this.endpointWorlds = new Map();
    this.frameKeys = new FrameKeys();
    this.actingAsFront = null;
    // Set for a tab that is acted on in the background and must never come
    // to the front, a watch's own: { signal, pin }, shared by every session
    // on the tab. Once signal is aborted nothing more is sent to the tab,
    // and nothing is sent to it on a page outside pin ({ origin,
    // urlPrefix }).
    this.background = options.background ?? null;
    // The top frame and where it is, as the browser has told this session
    // since it attached: null until it has navigated.
    this.topFrameId = null;
    this.topUrl = null;
  }

  markClosed() {
    if (this.closed) {
      return;
    }

    this.closed = true;
    void this.endVideoCapture(this.video, "closed");
    this.rejectPending(new Error("CDP session closed"));
    this.rejectEventWaiters(new Error("CDP session closed"));
    this.onClosed?.(this);
  }

  // Opens the debugger websocket, or throws when it does not open. Its
  // messages, and its closing, are the session's only once it is open.
  openSocket() {
    const websocket = this.link
      ? this.link.openTab(this.target.targetId)
      : new WebSocket(this.target.webSocketDebuggerUrl);
    this.websocket = websocket;
    return new Promise((resolve, reject) => {
      let settled = false;
      let open = false;
      // A tab's session on the browser connection says itself why it did
      // not open, in words that hold no address.
      const fail = (message) => {
        if (settled) {
          return;
        }
        settled = true;
        const failure = websocket.failure;
        reject(
          neverOpened(failure?.message ?? message, Boolean(failure?.noRetry)),
        );
      };
      websocket.addEventListener(
        "open",
        () => {
          if (settled) {
            return;
          }
          settled = true;
          open = true;
          resolve();
        },
        { once: true },
      );
      websocket.addEventListener(
        "error",
        () =>
          fail(
            `Failed to connect to ${endpointForDisplay(this.target.webSocketDebuggerUrl)}`,
          ),
        { once: true },
      );
      websocket.addEventListener("close", () => {
        if (open) {
          this.markClosed();
        }
        fail("Debugger websocket closed before it connected");
      });
      websocket.addEventListener("message", (event) => {
        void this.handleMessage(event.data, event.message);
      });
    });
  }

  async connect() {
    if (!this.link) {
      if (!this.target.webSocketDebuggerUrl) {
        throw new Error(
          `Target ${this.target.targetId} does not expose a debugger websocket`,
        );
      }

      assertDebuggerSocketUrl(this.target.webSocketDebuggerUrl, this.config);
    }
    // A socket that does not open is opened again: nothing was sent on
    // it, and the session is closed for it only when the last one fails.
    for (let attempt = 0; ; attempt += 1) {
      try {
        await this.openSocket();
        break;
      } catch (error) {
        const pause = this.connectRetryMs[attempt];
        if (pause === undefined || error.noRetry) {
          this.markClosed();
          throw error;
        }
        await sleep(pause);
      }
    }

    await Promise.all([
      this.send("Page.enable"),
      this.send("Runtime.enable"),
      this.send("DOM.enable"),
      this.send("Log.enable"),
      this.send("Network.enable"),
    ]);
    // Chrome's performance counters count from here, so get_performance's
    // layout, style, and script times cover the whole session.
    await this.send("Performance.enable")
      .then(() => {
        this.performanceEnabled = true;
      })
      .catch(() => {});
    await this.autoAttachFrames(null);
    // Where the top frame is, in the browser's own words; kept up to date
    // from its navigation events.
    await this.send("Page.getFrameTree")
      .then((tree) => {
        const frame = tree?.frameTree?.frame;
        if (frame?.id && this.topFrameId === null) {
          this.topFrameId = frame.id;
          this.topUrl = frame.url ?? null;
        }
      })
      .catch(() => {});

    await this.installInputRecorder();
    await this.seedBufferedState();

    return this.getSummary();
  }

  // message: what the browser connection already read, for a tab reached
  // through it.
  async handleMessage(data, message = null) {
    message ??= JSON.parse(await readWebSocketData(data));

    if (message.id) {
      const pending = this.pending.get(message.id);
      if (!pending) {
        return;
      }

      this.pending.delete(message.id);
      if (message.error) {
        pending.reject(
          new Error(`${message.error.message} (code ${message.error.code})`),
        );
        return;
      }

      pending.resolve(message.result);
      return;
    }

    if (!message.method) {
      return;
    }

    // Events of a cross-site iframe's session only keep the frame records,
    // except a file chooser opened there, which an upload waits for.
    if (message.sessionId) {
      if (message.method === "Page.fileChooserOpened") {
        this.resolveEventWaiters(message.method, {
          ...message.params,
          sessionId: message.sessionId,
        });
      }
      this.trackFrameEvent(
        message.method,
        message.params ?? {},
        message.sessionId,
      );
      return;
    }

    this.trackFrameEvent(message.method, message.params ?? {}, null);
    this.bufferEvent(message.method, message.params ?? {});
  }

  // Cross-site iframes run in their own targets; attaching to them in
  // flatten mode gives a session on this connection for each, and doing
  // the same in each such session reaches iframes nested in them.
  async autoAttachFrames(sessionId) {
    await this.send(
      "Target.setAutoAttach",
      { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
      sessionId,
    ).catch(() => {});
  }

  trackFrameEvent(method, params, sessionId) {
    const scope = sessionId ?? "";
    if (method === "Runtime.executionContextCreated") {
      const { id, auxData } = params.context ?? {};
      // The world a trigger's endpoint is asked in, in the tab's own
      // frames: known by the id no other process's context can have.
      if (
        sessionId === null &&
        params.context?.name === ENDPOINT_WORLD &&
        auxData?.frameId &&
        typeof params.context.uniqueId === "string"
      ) {
        this.endpointWorlds.set(auxData.frameId, {
          id,
          uniqueId: params.context.uniqueId,
        });
      }
      if (auxData?.isDefault && auxData.frameId) {
        this.frameContexts.set(`${scope}:${auxData.frameId}`, id);
        // A frame document that was already loaded gets the recorder late
        // (a new one has it from its start, which this leaves alone).
        this.send(
          "Runtime.evaluate",
          {
            expression: buildInputRecorderExpression(false),
            contextId: id,
            awaitPromise: false,
            returnByValue: true,
          },
          sessionId,
        ).catch(() => {});
      }
    } else if (method === "Runtime.executionContextDestroyed") {
      if (sessionId === null) {
        for (const [frameId, world] of this.endpointWorlds) {
          if (world.id === params.executionContextId) {
            this.endpointWorlds.delete(frameId);
          }
        }
      }
      for (const [key, id] of this.frameContexts) {
        if (key.startsWith(`${scope}:`) && id === params.executionContextId) {
          this.frameContexts.delete(key);
        }
      }
    } else if (method === "Runtime.executionContextsCleared") {
      if (sessionId === null) {
        this.endpointWorlds.clear();
      }
      for (const key of Array.from(this.frameContexts.keys())) {
        if (key.startsWith(`${scope}:`)) {
          this.frameContexts.delete(key);
        }
      }
    } else if (
      method === "Target.attachedToTarget" &&
      params.targetInfo?.type === "iframe"
    ) {
      const child = params.sessionId;
      this.frameSessions.set(child, {
        sessionId: child,
        frameId: params.targetInfo.targetId,
        parentSessionId: sessionId,
      });
      for (const enable of ["Runtime.enable", "DOM.enable", "Page.enable"]) {
        this.send(enable, {}, child).catch(() => {});
      }
      void this.installInputRecorder(child);
      void this.autoAttachFrames(child);
    } else if (method === "Target.detachedFromTarget") {
      this.frameSessions.delete(params.sessionId);
      // The contexts of a session that is gone are nobody's.
      for (const key of Array.from(this.frameContexts.keys())) {
        if (key.startsWith(`${params.sessionId}:`)) {
          this.frameContexts.delete(key);
        }
      }
    }
  }

  // The tab's iframes, outermost first: the top target's own frames, then
  // each cross-site iframe's target and its own frames.
  async listFrames() {
    const frames = [];
    const walk = (node, sessionId) => {
      for (const child of node.childFrames ?? []) {
        frames.push({
          id: child.frame.id,
          url: child.frame.url,
          sessionId,
          root: false,
        });
        walk(child, sessionId);
      }
    };
    const top = await this.send("Page.getFrameTree");
    walk(top.frameTree, null);
    for (const child of this.frameSessions.values()) {
      const tree = await this.send(
        "Page.getFrameTree",
        {},
        child.sessionId,
      ).catch(() => null);
      frames.push({
        id: child.frameId,
        url: tree?.frameTree.frame.url ?? "",
        sessionId: child.sessionId,
        root: true,
      });
      if (tree) {
        walk(tree.frameTree, child.sessionId);
      }
    }
    return frames;
  }

  // The frame's owner element, found in whichever session holds it, and
  // the top-left of its content box in that session's viewport.
  async frameOwner(frameId) {
    for (const sessionId of [null, ...this.frameSessions.keys()]) {
      try {
        const { backendNodeId } = await this.send(
          "DOM.getFrameOwner",
          { frameId },
          sessionId,
        );
        const { model } = await this.send(
          "DOM.getBoxModel",
          { backendNodeId },
          sessionId,
        );
        return {
          sessionId,
          backendNodeId,
          x: model.content[0],
          y: model.content[1],
        };
      } catch {
        // Not in this session.
      }
    }
    return null;
  }

  // Where the frame's viewport starts in the top page's viewport, adding up
  // the owners of the cross-site frames it is nested in; null when the
  // frame has no box (hidden) or is gone. With scroll, each owner is
  // scrolled into view first, outermost first.
  async frameOffset(frameId, scroll = false) {
    const owner = await this.frameOwner(frameId);
    if (!owner) {
      return null;
    }
    const parent = owner.sessionId
      ? this.frameSessions.get(owner.sessionId)
      : null;
    if (scroll) {
      if (parent) {
        await this.frameOffset(parent.frameId, true);
      }
      // Not for what a call left running: the wait above may have
      // outlasted the call.
      if (callIsOver()) {
        throw new Error(CALL_OVER);
      }
      await this.send(
        "DOM.scrollIntoViewIfNeeded",
        { backendNodeId: owner.backendNodeId },
        owner.sessionId,
      ).catch(() => {});
      return this.frameOffset(frameId, false);
    }
    const base = parent
      ? await this.frameOffset(parent.frameId)
      : { x: 0, y: 0 };
    return base ? { x: base.x + owner.x, y: base.y + owner.y } : null;
  }

  // Runs a page action in a frame: in its target's session for a cross-site
  // frame's own document, else in the frame's default execution context.
  async runInFrame(frameKey, payload, options = {}) {
    const frame = this.frameKeys.get(frameKey);
    if (!frame) {
      return unknownFrame(frameKey, payload.selector);
    }
    // Change tracking needs no position, and works in a hidden frame.
    const positioned = options.offset !== false;
    // A drop target is read without scrolling, so the drag's source stays
    // where it was measured.
    const before = positioned
      ? await this.frameOffset(
          frame.id,
          options.scroll ?? payload.scrollIntoView !== false,
        )
      : { x: 0, y: 0 };
    const contextId = frame.root
      ? undefined
      : this.frameContexts.get(`${frame.sessionId ?? ""}:${frame.id}`);
    if (!before || (!frame.root && contextId === undefined)) {
      return unknownFrame(frameKey, payload.selector);
    }
    // Looked at again here: finding the frame took a moment, and the call
    // may have ended meanwhile.
    if (callIsOver() && ACTING_PAGE_ACTIONS.has(payload.action)) {
      throw new Error(CALL_OVER);
    }
    const response = await this.send(
      "Runtime.evaluate",
      {
        expression: buildPageContextExpression(
          { browserFamily: cdpBrowserFamily(this.config), ...payload },
          { serialize: true },
        ),
        awaitPromise: true,
        returnByValue: true,
        userGesture: options.userGesture ?? false,
        ...(contextId !== undefined ? { contextId } : {}),
      },
      frame.sessionId,
    );
    if (response.exceptionDetails) {
      throw new Error(pageExceptionMessage(response.exceptionDetails));
    }
    const value = response.result?.value;
    const result = typeof value === "string" ? JSON.parse(value) : value;
    // The action may have scrolled the frame's ancestors, moving the frame.
    const offset = positioned
      ? ((await this.frameOffset(frame.id)) ?? before)
      : before;
    return shiftFramePoints(result, offset);
  }

  // Where a frame ref's own document runs, for protocol calls that must
  // reach it: the session and execution context.
  frameScope(selector) {
    const route = parseFrameRef(selector);
    const frame = route ? this.frameKeys.get(route.frameKey) : null;
    if (!frame) {
      return { sessionId: null, contextId: undefined };
    }
    return {
      sessionId: frame.sessionId,
      contextId: frame.root
        ? undefined
        : this.frameContexts.get(`${frame.sessionId ?? ""}:${frame.id}`),
    };
  }

  // Tells onChange when the page may have changed: its DOM (through a
  // script in a world of its own, see changeSignal), its document, or its
  // URL. It says nothing about what changed. Returns stop(), which removes
  // it. Several watches on one tab do not disturb each other: each has its
  // own world and binding. A caller that is done before this has answered
  // aborts signal, and what was installed by then is removed. lifeMs is how
  // long the watch may last. What
  // stop() cannot reach ends by itself then, in the page and here: a
  // document in the back/forward cache, or a watch whose installing never
  // answered.
  async watchChanges(onChange, { lifeMs, signal }) {
    const endsAt = Date.now() + lifeMs;
    const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const watch = {
      binding: `${CHANGE_BINDING_PREFIX}${id}`,
      world: `mcp-browser-dev-tools-change-${id}`,
      onChange,
      identifier: null,
      // The top frame, to tell its moves from those of the frames in it.
      frameId: null,
      // The script, once it is known, for a document that has not got it.
      source: null,
      ended: false,
    };
    this.changeWatches ??= new Map();
    this.changeWatches.set(watch.binding, watch);
    watch.expiry = setTimeout(() => {
      void this.unwatchChanges(watch);
    }, lifeMs);
    watch.expiry.unref?.();
    // Checked after every answer: once the watch has ended nothing more of
    // it is installed, and what is known of it by then is removed.
    const stillWanted = () => {
      if (watch.ended || signal?.aborted) {
        throw new Error("the change watch ended while it was installed");
      }
    };
    // A caller that is done does not wait for the next answer: what is
    // known of the watch is removed at once, and the rest when it answers.
    const onAbort = () => {
      void this.unwatchChanges(watch);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      // The time it ends is told by the clock of its own world, which the
      // page's script cannot set and which may differ from the one here:
      // that clock's time now, plus what is left of lifeMs when asked.
      const pageEndsAt = await this.evaluateInChangeWorld(
        watch,
        () => `Date.now() + ${Math.max(0, endsAt - Date.now())}`,
        stillWanted,
      );
      stillWanted();
      const source = buildChangeSignalExpression(watch.binding, pageEndsAt);
      watch.source = source;
      await this.send("Runtime.addBinding", {
        name: watch.binding,
        executionContextName: watch.world,
      });
      stillWanted();
      // For every later document, and for the one that is there now.
      ({ identifier: watch.identifier } = await this.send(
        "Page.addScriptToEvaluateOnNewDocument",
        { source, worldName: watch.world },
      ));
      stillWanted();
      await this.evaluateInChangeWorld(watch, source, stillWanted);
      stillWanted();
    } catch (error) {
      await this.unwatchChanges(watch);
      throw error;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
    return { stop: () => this.unwatchChanges(watch) };
  }

  // Runs an expression in a watch's world in the top frame's current
  // document. Asked for by name, the browser gives the world that is there,
  // the one the watch's script ran in, so no record of it is kept here that
  // a navigation could leave behind. check() is called after every answer
  // and throws when the rest is no longer wanted.
  async evaluateInChangeWorld(watch, expression, check = () => {}) {
    const { frameTree } = await this.send("Page.getFrameTree");
    check();
    watch.frameId = frameTree.frame.id;
    const { executionContextId } = await this.send("Page.createIsolatedWorld", {
      frameId: watch.frameId,
      worldName: watch.world,
    });
    check();
    const { result } = await this.send("Runtime.evaluate", {
      // A function is asked for the expression only now, when it is sent.
      expression: typeof expression === "function" ? expression() : expression,
      contextId: executionContextId,
      returnByValue: true,
    });
    return result?.value;
  }

  // Each step is tried by itself: the tab may be gone, or the watch only
  // half installed. First no later document gets the script and no call of
  // the binding is reported; then the observer in the current document is
  // stopped. One in a document this cannot reach ends by itself (lifeMs),
  // and until then calls a binding that reports nothing.
  async unwatchChanges(watch) {
    watch.ended = true;
    clearTimeout(watch.expiry);
    this.changeWatches?.delete(watch.binding);
    // Sending throws at once on a connection that is closing.
    const quietly = async (work) => {
      try {
        await work();
      } catch {
        // The tab is gone, or the part was never installed.
      }
    };
    if (watch.identifier) {
      await quietly(() =>
        this.send("Page.removeScriptToEvaluateOnNewDocument", {
          identifier: watch.identifier,
        }),
      );
    }
    await quietly(() =>
      this.send("Runtime.removeBinding", { name: watch.binding }),
    );
    await quietly(() =>
      this.evaluateInChangeWorld(
        watch,
        buildChangeSignalStopExpression(watch.binding),
      ),
    );
  }

  // The events change watches live on. A signal from the page is theirs
  // alone and is not kept, one that arrives while its watch is being
  // removed included: it would push console and network events out of the
  // buffer. Returns whether the event was one.
  noteChangeWatchEvent(method, params) {
    if (method === "Runtime.bindingCalled") {
      if (!params.name?.startsWith(CHANGE_BINDING_PREFIX)) {
        return false;
      }
      this.changeWatches?.get(params.name)?.onChange();
      return true;
    }
    if (!this.changeWatches?.size) {
      return false;
    }
    const top = method === "Page.frameNavigated" && !params.frame?.parentId;
    for (const watch of this.changeWatches.values()) {
      if (top) {
        watch.frameId = params.frame.id;
        // A document restored from the back/forward cache that was put
        // there before the watch began has no script of it: it gets it
        // now, and is looked at once more then, for what changed while it
        // had none. Where the script already runs, this does nothing.
        if (watch.source) {
          this.evaluateInChangeWorld(watch, watch.source, () => {
            if (watch.ended) {
              throw new Error("the change watch ended");
            }
          })
            .then((state) => {
              if (state === "installed" && !watch.ended) {
                watch.onChange();
              }
            })
            .catch(() => {});
        }
      }
      if (
        top ||
        method === "Page.loadEventFired" ||
        // A move inside the top frame's document, not inside a frame's.
        (method === "Page.navigatedWithinDocument" &&
          params.frameId === watch.frameId)
      ) {
        watch.onChange();
      }
    }
    return false;
  }

  bufferEvent(method, params) {
    if (this.noteChangeWatchEvent(method, params)) {
      return;
    }
    // Frames carry image data and arrive many times a second, so they are
    // written to the recording, never buffered or logged.
    if (method === "Page.screencastFrame") {
      this.handleScreencastFrame(params);
      return;
    }

    const capturedAt = new Date().toISOString();
    if (
      method === "Page.frameNavigated" &&
      params.frame?.url &&
      !params.frame?.parentId
    ) {
      this.target.url = params.frame.url;
      this.lastNavigationAt = capturedAt;
      this.topFrameId = params.frame.id;
      this.topUrl = params.frame.url;
    }

    if (
      method === "Page.navigatedWithinDocument" &&
      params.url &&
      params.frameId === this.topFrameId
    ) {
      this.topUrl = params.url;
    }

    if (method === "Page.navigatedWithinDocument" && params.url) {
      this.target.url = params.url;
      this.lastNavigationAt = capturedAt;
    }

    if (method === "Page.loadEventFired") {
      this.lastNavigationAt = capturedAt;
    }

    if (method === "Page.javascriptDialogOpening") {
      this.answerDialog(params);
    }

    if (method === "Fetch.requestPaused") {
      void this.handleRequestPaused(params);
    }

    this.pushEvent({
      method,
      capturedAt,
      ...normalizeEvent(method, params),
    });
    this.resolveEventWaiters(method, params);
  }

  // Fetch pauses only requests whose URL matches a rule's pattern, so other
  // requests are not slowed by a round trip to the server.
  // One call at a time per tab, so a reset cannot be undone by a call that
  // started before it.
  async setNetwork(options) {
    return inNetworkTurn(this, () => this.applyNetwork(options));
  }

  async applyNetwork(options) {
    const before = this.network;
    const state = applyNetworkOptions(before, options);
    // Requests paused once the new patterns apply see the new rules.
    this.network = state;
    if (state.rules.length > 0) {
      await this.send("Fetch.enable", {
        patterns: state.rules.map((rule) => ({
          urlPattern: rule.url,
          requestStage: "Request",
        })),
      });
    } else if (before?.rules.length > 0) {
      await this.send("Fetch.disable");
    }
    if (options.headers !== undefined || options.reset) {
      await this.send("Network.setExtraHTTPHeaders", {
        headers: state.headers,
      });
    }
    const conditions = [
      "offline",
      "latencyMs",
      "downloadKbps",
      "uploadKbps",
      "reset",
    ];
    if (conditions.some((key) => options[key] !== undefined)) {
      const throughput = (kbps) => (kbps ? (kbps * 1024) / 8 : -1);
      await this.send("Network.emulateNetworkConditions", {
        offline: state.offline,
        latency: state.latencyMs ?? 0,
        downloadThroughput: throughput(state.downloadKbps),
        uploadThroughput: throughput(state.uploadKbps),
      });
    }
    return {
      browserFamily: cdpBrowserFamily(this.config),
      ...describeNetworkState(state),
    };
  }

  async handleRequestPaused(params) {
    const { requestId } = params;
    const rule = takeMatchingRule(this.network, params.request?.url ?? "");
    try {
      if (!rule) {
        await this.send("Fetch.continueRequest", { requestId });
      } else if (rule.action === "block") {
        await this.send("Fetch.failRequest", {
          requestId,
          errorReason: "BlockedByClient",
        });
      } else {
        await this.send("Fetch.fulfillRequest", {
          requestId,
          responseCode: rule.status,
          responseHeaders: mockHeaders(rule),
          body: Buffer.from(rule.body).toString("base64"),
        });
      }
    } catch {
      // Release the request if it is still paused; it may also have gone
      // away, for example because the page navigated. One that a rule
      // blocks or mocks is failed, never let through: a mock that could
      // not be given must not become the real request.
      await (
        rule
          ? this.send("Fetch.failRequest", { requestId, errorReason: "Failed" })
          : this.send("Fetch.continueRequest", { requestId })
      ).catch(() => {});
    }
  }

  answerDialog(params) {
    const { accept, text } = answerDialog(
      this.dialogAnswers,
      params.type,
      params.defaultPrompt,
    );
    this.send("Page.handleJavaScriptDialog", {
      accept,
      ...(text === undefined ? {} : { promptText: text }),
    }).catch(() => {});
  }

  setDialogAnswers(options) {
    return {
      sessionId: this.id,
      ...setDialogAnswers(this.dialogAnswers, options),
    };
  }

  pushEvent(event) {
    this.inFlight.observe(event);
    this.bufferedEvents.push(event);
    if (this.bufferedEvents.length > this.eventBufferSize) {
      this.bufferedEvents.shift();
    }
  }

  resolveEventWaiters(method, params) {
    for (const waiter of Array.from(this.eventWaiters)) {
      if (waiter.method !== method) {
        continue;
      }

      try {
        if (!waiter.predicate(params)) {
          continue;
        }
      } catch {
        continue;
      }

      clearTimeout(waiter.timer);
      this.eventWaiters.delete(waiter);
      waiter.resolve(params);
    }
  }

  rejectEventWaiters(error) {
    for (const waiter of this.eventWaiters) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }

    this.eventWaiters.clear();
  }

  createEventWaiter(method, predicate = () => true, timeoutMs = 10_000) {
    let waiter = null;
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.eventWaiters.delete(waiter);
        reject(new Error(`Timed out waiting for ${method}`));
      }, timeoutMs);

      waiter = { method, predicate, resolve, reject, timer };
      this.eventWaiters.add(waiter);
    });
    // Callers await the promise only after sending their command, so a
    // rejection before then (the tab closing, or a timeout) must not count as
    // unhandled; it still reaches the caller when it awaits.
    promise.catch(() => {});

    return {
      promise,
      cancel: (error = new Error(`Stopped waiting for ${method}`)) => {
        if (waiter && this.eventWaiters.delete(waiter)) {
          clearTimeout(waiter.timer);
          waiter.reject(error);
        }
      },
    };
  }

  waitForEvent(method, predicate = () => true, timeoutMs = 10_000) {
    return this.createEventWaiter(method, predicate, timeoutMs).promise;
  }

  rejectPending(error) {
    for (const pending of this.pending.values()) {
      pending.reject(error);
    }
    this.pending.clear();
  }

  send(method, params = {}, sessionId = null) {
    if (!this.websocket || this.websocket.readyState !== WebSocket.OPEN) {
      throw new Error(`CDP session ${this.id} is not connected`);
    }

    const id = this.nextMessageId++;
    const message = {
      id,
      method,
      params,
      ...(sessionId ? { sessionId } : {}),
    };

    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        if (this.websocket.sendCommand) {
          this.websocket.sendCommand(message);
        } else {
          this.websocket.send(JSON.stringify(message));
        }
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  async evaluateRuntime(expression, options = {}) {
    return this.send("Runtime.evaluate", {
      expression,
      awaitPromise: options.awaitPromise ?? true,
      returnByValue: options.returnByValue ?? true,
      replMode: options.replMode ?? true,
      userGesture: options.userGesture ?? false,
    });
  }

  // REPL mode allows top-level await but, like the DevTools console, returns
  // a promise the expression evaluates to without awaiting it. So evaluate by
  // reference, await a returned promise, and only then read the value.
  async evaluate(expression, options = {}) {
    const awaitPromise = options.awaitPromise ?? true;
    const returnByValue = options.returnByValue ?? true;
    let response = await this.evaluateRuntime(expression, {
      ...options,
      awaitPromise,
      returnByValue: false,
    });
    const objectIds = new Set();
    const hold = (reply) => {
      for (const objectId of [
        reply.result?.objectId,
        reply.exceptionDetails?.exception?.objectId,
      ]) {
        if (objectId) {
          objectIds.add(objectId);
        }
      }
    };
    hold(response);

    try {
      if (
        awaitPromise &&
        !response.exceptionDetails &&
        response.result?.subtype === "promise"
      ) {
        response = await this.send("Runtime.awaitPromise", {
          promiseObjectId: response.result.objectId,
          returnByValue,
        });
        hold(response);
      } else if (
        returnByValue &&
        !response.exceptionDetails &&
        response.result?.objectId &&
        response.result.type !== "symbol"
      ) {
        response = await this.send("Runtime.callFunctionOn", {
          functionDeclaration: "function () { return this; }",
          objectId: response.result.objectId,
          returnByValue: true,
        });
        hold(response);
      }

      // As on Firefox, a thrown error is reported only in exceptionDetails.
      return {
        result: response.exceptionDetails
          ? null
          : summarizeRemoteObject(response.result),
        exceptionDetails: response.exceptionDetails ?? null,
      };
    } finally {
      for (const objectId of objectIds) {
        this.send("Runtime.releaseObject", { objectId }).catch(() => {});
      }
    }
  }

  async getDocument(depth = 2) {
    return this.send("DOM.getDocument", {
      depth,
      pierce: true,
    });
  }

  // What input through this session is held to, where it is: the leave
  // of the reaction that is acting here (a watch on a tab the caller
  // attached, whose fences are its reactions' and not the session's), or
  // what the tab of a watch of its own is held to for everyone.
  fence() {
    return currentReaction() ?? this.background;
  }

  async runPageAction(payload, options = {}) {
    const route = parseFrameRef(payload.selector);
    const fence = this.fence();
    // A reaction whose turn is over, or whose watch has ended, asks
    // nothing more of the page: the session is the caller's again.
    const reaction = currentReaction();
    if (reaction && (leaveGone(reaction) || reaction.signal?.aborted)) {
      throw noLeave();
    }
    // Nor does what a call left running aim, focus or set anything in the
    // page once the call's work has ended.
    if (callIsOver() && ACTING_PAGE_ACTIONS.has(payload.action)) {
      throw new Error(CALL_OVER);
    }
    // The page checks the watch's pin where it runs, and inside a frame
    // that is not the page the pin is about: on the tab of a watch that
    // acts, nothing is aimed or set inside a frame.
    if (route && fence?.pin && ACTING_PAGE_ACTIONS.has(payload.action)) {
      return {
        browserFamily: cdpBrowserFamily(this.config),
        selector: payload.selector,
        found: false,
        error:
          "the tab belongs to a watch that acts, and nothing is sent into a frame there",
      };
    }
    if (route) {
      const result = await this.runInFrame(
        route.frameKey,
        { ...payload, selector: route.selector },
        options,
      );
      return restoreFrameSelector(result, route, payload.selector);
    }
    const result = await this.evaluateRuntime(
      buildPageContextExpression(
        {
          browserFamily: cdpBrowserFamily(this.config),
          // The pages a watch that acts is pinned to: the page refuses to
          // aim or set anything outside them.
          ...(fence?.pin ? { actWithin: fence.pin } : {}),
          ...payload,
        },
        { serialize: true },
      ),
      {
        awaitPromise: true,
        replMode: false,
        userGesture: options.userGesture ?? false,
      },
    );

    if (result.exceptionDetails) {
      throw new Error(pageExceptionMessage(result.exceptionDetails));
    }

    const value = result.result?.value ?? summarizeRemoteObject(result.result);
    return typeof value === "string" ? JSON.parse(value) : value;
  }

  async getPageState() {
    const result = await this.runPageAction({
      action: "page_state",
    });

    return {
      browserFamily: cdpBrowserFamily(this.config),
      ...result.page,
      lastNavigationAt: this.lastNavigationAt,
      lastReloadAt: this.lastReloadAt,
      viewportOverride: this.viewportOverride,
    };
  }

  // How far the page is scrolled, in CSS pixels. Chromium before 92 has no
  // cssLayoutViewport, and its layoutViewport is in device pixels, which
  // differ at a browser zoom other than 100%; the page's own scrollX and
  // scrollY are CSS pixels everywhere.
  async pageScroll() {
    const metrics = await this.send("Page.getLayoutMetrics");
    if (metrics?.cssLayoutViewport) {
      return {
        x: metrics.cssLayoutViewport.pageX ?? 0,
        y: metrics.cssLayoutViewport.pageY ?? 0,
      };
    }
    const evaluated = await this.send("Runtime.evaluate", {
      expression: "[scrollX, scrollY]",
      returnByValue: true,
    });
    const [x, y] = evaluated?.result?.value ?? [];
    return { x: Number(x) || 0, y: Number(y) || 0 };
  }

  async takeScreenshot(format = "png", options = {}) {
    if (options.selector) {
      const before = await this.pageScroll();
      let inspected = await this.runPageAction({
        action: "inspect",
        selector: options.selector,
        scrollIntoView: true,
      });

      if (!inspected.found) {
        return {
          browserFamily: cdpBrowserFamily(this.config),
          format,
          scope: "element",
          selector: options.selector,
          found: false,
        };
      }

      // Page.captureScreenshot reads a clip in page coordinates, so on a
      // scrolled page the viewport box would capture the area above the
      // element by the scroll offset.
      let scroll = await this.pageScroll();
      if (scroll.x !== before.x || scroll.y !== before.y) {
        // Reaching the element scrolled the page, and the browser can
        // take the picture before it has drawn the page where it now is:
        // the capture then shows what was at that place before. Two
        // frames, or a moment where the tab draws none.
        await this.send("Runtime.evaluate", {
          expression: PAGE_DRAWN,
          awaitPromise: true,
        }).catch(() => {});
        // The page may have moved things on that scroll, a header that
        // folds away say: the element is measured where it is now.
        const again = await this.runPageAction({
          action: "inspect",
          selector: options.selector,
          scrollIntoView: false,
        }).catch(() => null);
        if (again?.found) {
          inspected = again;
        }
        scroll = await this.pageScroll();
      }
      // The element's box, in viewport CSS pixels: what the result reports,
      // so image pixels convert to the x, y that input tools take.
      const clip = {
        x: Math.max(inspected.node.box?.x ?? 0, 0),
        y: Math.max(inspected.node.box?.y ?? 0, 0),
        width: Math.max(inspected.node.box?.width ?? 0, 1),
        height: Math.max(inspected.node.box?.height ?? 0, 1),
        scale: 1,
      };

      const screenshot = await this.send("Page.captureScreenshot", {
        format,
        clip: { ...clip, x: clip.x + scroll.x, y: clip.y + scroll.y },
      });

      return formatScreenshotResult(screenshot.data, format, {
        browserFamily: cdpBrowserFamily(this.config),
        scope: "element",
        selector: options.selector,
        clip,
      });
    }

    const screenshot = await this.send("Page.captureScreenshot", { format });
    return formatScreenshotResult(screenshot.data, format, {
      browserFamily: cdpBrowserFamily(this.config),
      scope: "page",
    });
  }

  getConsoleMessages(limit = 50) {
    return filterConsoleMessages(this.bufferedEvents, limit);
  }

  getNetworkRequests(limit = 50) {
    return summarizeNetworkRequests(this.bufferedEvents, limit);
  }

  async getCookies() {
    return this.runPageAction({
      action: "cookie_snapshot",
    });
  }

  async getStorage() {
    return this.runPageAction({
      action: "storage_snapshot",
    });
  }

  async captureDebugReport(options = {}) {
    const consoleLimit =
      Number.isInteger(options.consoleLimit) && options.consoleLimit > 0
        ? options.consoleLimit
        : 20;
    const networkLimit =
      Number.isInteger(options.networkLimit) && options.networkLimit > 0
        ? options.networkLimit
        : 20;
    const includeScreenshot = options.includeScreenshot !== false;
    const screenshotFormat = options.screenshotFormat ?? "png";
    const snapshot = await this.runPageAction({
      action: "debug_report",
    });

    return {
      browserFamily: cdpBrowserFamily(this.config),
      capturedAt: new Date().toISOString(),
      page: {
        ...(await this.getPageState()),
      },
      cookies: snapshot.cookies,
      storage: snapshot.storage,
      console: this.getConsoleMessages(consoleLimit),
      network: this.getNetworkRequests(networkLimit),
      screenshot: includeScreenshot
        ? await this.takeScreenshot(screenshotFormat)
        : null,
    };
  }

  getHar(options = {}) {
    return exportHarLikeSummary(this.bufferedEvents, {
      limit: options.limit ?? 50,
      page: {
        title: this.target.title,
        url: this.target.url,
      },
    });
  }

  async captureSessionSnapshot() {
    return {
      browserFamily: cdpBrowserFamily(this.config),
      capturedAt: new Date().toISOString(),
      page: await this.getPageState(),
      ...(await this.getCookies()),
      ...(await this.getStorage()),
    };
  }

  async restoreSessionSnapshot(snapshot, options = {}) {
    const result = await this.runPageAction({
      action: "restore_snapshot",
      snapshot,
      clearStorage: options.clearStorage === true,
    });

    return {
      ...result,
      page: await this.getPageState(),
    };
  }

  // Refs number on from the last snapshot, across navigations, so an old
  // ref never names an element on a later page.
  async runSnapshotAction(payload) {
    const result = await this.runPageAction({
      ...payload,
      refStart: this.refStart ?? 1,
    });
    return takeNextRef(this, result);
  }

  async snapshotControls() {
    return this.runSnapshotAction({ action: "controls_snapshot" });
  }

  // The top page's headings and controls, then each iframe's.
  async snapshotPage(options = {}) {
    const runInFrame = (key, payload, runOptions) =>
      this.runInFrame(key, payload, runOptions);
    const route = parseFrameRef(options.selector);
    if (route) {
      return frameElementSnapshot({
        route,
        frameKeys: this.frameKeys,
        runInFrame,
        options,
      });
    }
    const result = await this.runSnapshotAction({
      action: "snapshot",
      ...options,
    });
    if (options.selector) {
      return result;
    }
    return addFrameSnapshots({
      result,
      frames: await this.listFrames().catch(() => []),
      frameKeys: this.frameKeys,
      runInFrame,
      options,
    });
  }

  async trackChanges(phase, options = {}) {
    const { frameKey, ...rest } = options;
    if (!frameKey) {
      return this.runSnapshotAction({ action: `change_${phase}`, ...rest });
    }
    // In a frame, refs number on from the frame's own last snapshot. A frame
    // that is gone ends tracking as a lost baseline does.
    const entry = this.frameKeys.get(frameKey);
    const result = entry
      ? await this.runInFrame(
          frameKey,
          { action: `change_${phase}`, ...rest, refStart: entry.refStart ?? 1 },
          { offset: false },
        )
      : null;
    if (!result || result.error?.startsWith("Unknown frame")) {
      if (phase === "baseline") {
        throw new Error(`Unknown frame ${frameKey}`);
      }
      return { document: "same", lost: true };
    }
    return takeNextRef(entry, result);
  }

  async readText(options = {}) {
    return this.runPageAction({ action: "read_text", ...options });
  }

  async queryElements(options = {}) {
    const route = parseFrameRef(options.selector);
    if (route) {
      return frameElementQuery({
        route,
        frameKeys: this.frameKeys,
        runInFrame: (key, payload, runOptions) =>
          this.runInFrame(key, payload, runOptions),
        options,
      });
    }
    return this.runSnapshotAction({ action: "query", ...options });
  }

  // What run_steps handlers look for, in the top document.
  // With options.origin, a page of another origin is not read.
  async readTriggers(triggers, options = {}) {
    return this.runSnapshotAction({
      action: "triggers",
      triggers,
      // The pin: the page checks it before it reads anything.
      ...(options.origin ? { origin: options.origin } : {}),
      ...(options.urlPrefix ? { urlPrefix: options.urlPrefix } : {}),
      // A dry run's counts: what was read before where.
      ...(options.counts ? { counts: true } : {}),
    });
  }

  // One reading of a trigger whose items come from an endpoint of the
  // page's own site: the page asks for it, in a world of this server's
  // own, where the page's script cannot have put anything in the way of
  // what the browser gives a script to make a request with. Asked for by
  // name, the browser gives that world in the top frame's document as it
  // is now.
  // signal: whoever asked has given up, and what has not been sent to
  // the page by then is not sent.
  async readEndpoint(spec, options = {}, { signal } = {}) {
    const wanted = () => {
      if (signal?.aborted) {
        throw new Error("the reading of an endpoint was given up");
      }
    };
    wanted();
    const { frameTree } = await this.send("Page.getFrameTree");
    wanted();
    const frameId = frameTree.frame.id;
    const { executionContextId } = await this.send("Page.createIsolatedWorld", {
      frameId,
      worldName: ENDPOINT_WORLD,
    });
    wanted();
    // The world is named to the browser by the id that is its alone. The
    // number it was given by is of one process: after a move to another
    // site it can be the number of a world there, which the page of that
    // site owns. The browser tells of each world as it is made; one it
    // has not told of within the time, or that is gone by now, is not
    // asked.
    const until = performance.now() + ENDPOINT_WORLD_WAIT_MS;
    let world = this.endpointWorlds.get(frameId);
    while (world?.id !== executionContextId && performance.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      wanted();
      world = this.endpointWorlds.get(frameId);
    }
    if (world?.id !== executionContextId) {
      throw new Error(
        "the browser did not say which world the reading of an endpoint runs in",
      );
    }
    const response = await this.send("Runtime.evaluate", {
      expression: buildPageContextExpression(
        {
          browserFamily: cdpBrowserFamily(this.config),
          action: "endpoint",
          url: spec.url,
          trigger: {
            name: spec.name,
            items: spec.items,
            fields: spec.fields,
            where: spec.where,
            key: spec.key,
          },
          maxBytes: spec.maxBytes,
          timeoutMs: spec.timeoutMs,
          // The pin: the page checks it before it asks for anything, and
          // again before it takes the answer.
          ...(options.origin ? { origin: options.origin } : {}),
          ...(options.urlPrefix ? { urlPrefix: options.urlPrefix } : {}),
          ...(options.counts ? { counts: true } : {}),
        },
        { serialize: true },
      ),
      uniqueContextId: world.uniqueId,
      awaitPromise: true,
      returnByValue: true,
    });
    if (
      response.exceptionDetails ||
      typeof response.result?.value !== "string"
    ) {
      throw new Error("the page did not answer the reading of an endpoint");
    }
    return JSON.parse(response.result.value);
  }

  // query: { trigger } for its fields and key now, { condition } for
  // whether a condition holds for it.
  async readTriggerItem(ref, query = {}) {
    return this.runPageAction({ action: "trigger_item", ref, ...query });
  }

  async inspectElement(selector, options = {}) {
    return this.runPageAction({
      action: "inspect",
      selector,
      textChecks: options.textChecks,
    });
  }

  async resolvePointerTarget(selector, options = {}) {
    const target = await this.runPageAction({
      action: "pointer_target",
      selector,
      ...(options.inputProbe ? { inputProbe: options.inputProbe } : {}),
      ...(options.scrollIntoView === false ? { scrollIntoView: false } : {}),
    });
    assertPointerTarget(target);
    return target;
  }

  // A locator, scrolled into view unless scrollIntoView is false, or
  // viewport coordinates, which never scroll.
  async resolvePointer(target, options = {}) {
    if (typeof target === "string") {
      return this.resolvePointerTarget(target, options);
    }
    return this.runSnapshotAction({
      action: "point_target",
      x: target.x,
      y: target.y,
      ...(options.inputProbe ? { inputProbe: options.inputProbe } : {}),
    });
  }

  async readInputProbe(token, disarm, target = null) {
    try {
      const probe = await this.runPageAction({
        action: "input_probe",
        token,
        disarm,
        ...probeScope(target),
      });
      return probe.armed ? probe : null;
    } catch {
      return null;
    }
  }

  // A double click is two presses, the second with clickCount 2, as the
  // browser reports them.
  async dispatchClick(point, options = {}) {
    const button = options.button ?? "left";
    const buttons = { left: 1, right: 2, middle: 4 }[button] ?? 1;
    await this.dispatchMouse("mouseMoved", point);
    for (let count = 1; count <= (options.clickCount ?? 1); count += 1) {
      const press = { button, clickCount: count };
      // The call that presses stays on the tab until the button is let
      // go, also if its work ends in between: this gesture's own hold,
      // let go whether the release was sent, refused or failed.
      const letGo = inputHeld();
      try {
        await this.dispatchMouse("mousePressed", point, { ...press, buttons });
        await this.dispatchMouse("mouseReleased", point, {
          ...press,
          buttons: 0,
        });
      } finally {
        letGo();
      }
    }
  }

  async dispatchMouse(type, point, extra = {}) {
    // The release too, on a tab whose watch has ended: a press that was
    // already sent must not become a click. But a press that was sent
    // inside the pin is let go wherever its page has moved to since.
    this.assertMayAct({ finishing: type === "mouseReleased" });
    await this.send("Input.dispatchMouseEvent", {
      type,
      x: point.x,
      y: point.y,
      ...extra,
    });
  }

  async dispatchKeyEvents(events) {
    // The keys that are down, by code.
    const down = new Set();
    // The call that presses them stays on the tab until they are let go.
    const letGo = inputHeld();
    try {
      for (const params of events) {
        const up = params.type === "keyUp";
        this.assertMayAct({ finishing: up });
        await this.send("Input.dispatchKeyEvent", params);
        if (up) {
          down.delete(params.code);
        } else {
          down.add(params.code);
        }
      }
    } catch (error) {
      // Refused or failed partway: a key that went down, a modifier say, is
      // let go, as a button is.
      for (const params of events) {
        if (params.type === "keyUp" && down.has(params.code)) {
          await Promise.resolve()
            .then(() => {
              this.assertMayAct({ finishing: true });
              return this.send("Input.dispatchKeyEvent", params);
            })
            .catch(() => {});
        }
      }
      throw error;
    } finally {
      letGo();
    }
  }

  // Chrome does not deliver a press to a tab that is not in front: the
  // pointer moves there, acknowledged seconds late, and the press and the
  // release are acknowledged at once and dropped. Told to treat the tab as
  // focused, it delivers input there as it does in the tab in front, and the
  // page reads as visible and focused, without the tab coming to the front.
  // Asked before the first input, and not again once the browser has said
  // yes; it forgets when the session detaches. Where the browser refuses,
  // input is sent as before, the delivery check tells when it did not
  // arrive, and the next input asks again: a tab whose page had crashed
  // refuses until it is loaded anew. A browser that does not answer in time
  // is not asked again.
  async actAsFront() {
    const asking = (this.actingAsFront ??= new Promise((resolve) => {
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        resolve(false);
      }, ACT_AS_FRONT_MS);
      timer.unref?.();
      Promise.resolve()
        .then(() =>
          this.send("Emulation.setFocusEmulationEnabled", { enabled: true }),
        )
        .then(
          () => resolve(true),
          () => {
            if (!timedOut && this.actingAsFront === asking) {
              this.actingAsFront = null;
            }
            resolve(false);
          },
        )
        .finally(() => clearTimeout(timer));
    }));
    return asking;
  }

  async click(target, options = {}) {
    this.assertMayAct({ entering: true });
    await this.actAsFront();
    const token = crypto.randomUUID();
    const resolved = await this.resolvePointer(target, { inputProbe: token });
    if (!resolved.found) {
      return resolved;
    }
    if (typeof target === "string") {
      assertEnabled(resolved);
    }

    const delivery = await sendCheckedInput({
      send: () => this.dispatchClick(resolved.point, options),
      readProbe: (disarm) => this.readInputProbe(token, disarm, target),
      recover: this.inputRecovery(),
      describe: `The click on ${describePointer(target)}`,
    });

    return {
      browserFamily: cdpBrowserFamily(this.config),
      found: true,
      clicked: true,
      ...(delivery.resent ? { resent: true } : {}),
      // The element as it was when the click was aimed at it: what it turns
      // into is in the changes the action reports.
      ...pointerFields(target, resolved),
    };
  }

  // Bringing the tab to the front makes Chrome render it again, which is
  // the one recovery tried before resending input the page never received.
  async bringToFront() {
    await this.send("Page.bringToFront").catch(() => {});
  }

  // What sendCheckedInput may do about input that did not arrive. Nothing
  // on a tab that stays in the background: it is not brought to the front,
  // and the input is not sent a second time.
  inputRecovery() {
    return this.fence()
      ? null
      : async () => {
          // Not for what a call left running once its work had ended.
          this.assertMayAct();
          await this.bringToFront();
        };
  }

  // Before input is handed to the browser. A tab that belonged to a watch
  // gets none once the watch has ended, also from an action that was
  // still looking for its element at that moment. And the tab of a watch
  // that acts gets none on a page outside the watch's pin: the page said
  // where it was when the action looked for its element, and may have
  // moved on since; this is where the browser last said the tab is. What
  // is left is a page that moves in the instant between this and the
  // browser taking the input.
  //
  // finishing is for what ends an input that was begun, a button or a key
  // let go: it is not held to the pin, so that nothing begun inside it is
  // left half done. A tab whose address the browser has not told this
  // session counts as outside.
  //
  // entering is the check an action makes before anything else: refused
  // there, it has sent nothing, and its error says so (NOTHING_SENT), which
  // lets a reaction try its item again later. Refused further on, part of
  // the action may have been sent.
  assertMayAct({ finishing = false, entering = false } = {}) {
    const fence = this.fence();
    if (fence !== this.background && fence && leaveGone(fence)) {
      throw noLeave();
    }
    // What a call left running once its work had ended begins nothing
    // more: the tab may be a reaction's by now. A button or a key it has
    // down is still let go.
    if (callIsOver() && (!finishing || callHoldGone())) {
      throw new Error(CALL_OVER);
    }
    if (fence?.signal?.aborted) {
      throw fence === this.background
        ? new Error(
            "nothing is sent to this tab any more: the watch it was opened for has ended",
          )
        : noLeave();
    }
    const pin = fence?.pin;
    if (
      pin &&
      !finishing &&
      (this.topUrl === null || !insidePin(this.topUrl, pin))
    ) {
      throw Object.assign(
        new Error(OUTSIDE_PIN),
        entering ? { code: NOTHING_SENT } : {},
      );
    }
  }

  async hover(target) {
    this.assertMayAct({ entering: true });
    await this.actAsFront();
    const resolved = await this.resolvePointer(target);
    if (!resolved.found) {
      return resolved;
    }

    await this.dispatchMouse("mouseMoved", resolved.point);

    return {
      browserFamily: cdpBrowserFamily(this.config),
      found: true,
      hovered: true,
      ...pointerFields(target, resolved),
    };
  }

  // Presses at from, moves through dragPath, and releases at to. Chrome
  // does not run an HTML5 drag (draggable elements, dataTransfer) from CDP
  // mouse input, so drags are intercepted: when the page starts one, Chrome
  // hands over its data and the drag finishes with drag events instead.
  async drag(from, to, options = {}) {
    this.assertMayAct({ entering: true });
    await this.actAsFront();
    const token = crypto.randomUUID();
    const source = await this.resolvePointer(from, { inputProbe: token });
    if (!source.found) {
      await this.readInputProbe(token, true, from);
      return source;
    }
    // The drop point is read without scrolling, so the source stays put.
    const target = await this.resolvePointer(to, { scrollIntoView: false });
    if (!target.found) {
      await this.readInputProbe(token, true, from);
      return target;
    }

    // Asked again: finding where to drop took a moment, and nothing is
    // set up on the tab for what may no longer act there.
    try {
      this.assertMayAct();
    } catch (error) {
      await this.readInputProbe(token, true, from);
      throw error;
    }
    await this.send("Input.setInterceptDrags", { enabled: true });
    let dragData = null;
    const intercepted = this.createEventWaiter(
      "Input.dragIntercepted",
      () => true,
      DRAG_SESSION_MS,
    );
    intercepted.promise.then(
      (params) => {
        dragData = params.data;
      },
      () => {},
    );
    const held = { button: "left", buttons: 1 };
    const release = { button: "left", buttons: 0, clickCount: 1 };
    let delivery;
    let pressed = false;
    let released = false;
    // The drag's own hold: its call stays on the tab from the press to
    // the last try at letting the button go.
    let letGo = null;
    try {
      delivery = await sendCheckedInput({
        send: async () => {
          await this.dispatchMouse("mouseMoved", source.point);
          // Asked here as the press itself asks, so that a press that is
          // refused leaves nothing to let go; sent or not, from the next
          // line on there may be a button down.
          this.assertMayAct();
          pressed = true;
          letGo ??= inputHeld();
          await this.dispatchMouse("mousePressed", source.point, {
            ...held,
            clickCount: 1,
          });
        },
        readProbe: (disarm) => this.readInputProbe(token, disarm, from),
        recover: this.inputRecovery(),
        describe: `The press to drag ${describePointer(from)}`,
      });

      const path = dragPath(source.point, target.point, options.steps);
      let index = 0;
      for (; index < path.length && !dragData; index += 1) {
        await this.dispatchMouse("mouseMoved", path[index], held);
        if (index === 0) {
          // A page starts an HTML5 drag on the first move past a few pixels.
          await Promise.race([intercepted.promise, sleep(DRAG_START_MS)]).catch(
            () => {},
          );
        }
      }
      if (dragData) {
        const rest = path.slice(index);
        const enter = rest[0] ?? target.point;
        await this.dispatchDrag("dragEnter", enter, dragData);
        for (const point of rest) {
          await this.dispatchDrag("dragOver", point, dragData);
        }
        await this.dispatchDrag("drop", target.point, dragData);
      }
      await this.dispatchMouse("mouseReleased", target.point, release);
      released = true;
    } finally {
      // A drag that failed partway must not leave the button down for the
      // next action. One that never pressed has nothing to let go.
      if (pressed && !released) {
        if (dragData) {
          await this.dispatchDrag("dragCancel", target.point, dragData).catch(
            () => {},
          );
        }
        await this.dispatchMouse("mouseReleased", target.point, release).catch(
          () => {},
        );
      }
      letGo?.();
      intercepted.cancel();
      await this.send("Input.setInterceptDrags", { enabled: false }).catch(
        () => {},
      );
    }

    return {
      browserFamily: cdpBrowserFamily(this.config),
      found: true,
      dragged: true,
      html5: Boolean(dragData),
      ...(delivery.resent ? { resent: true } : {}),
      from: dragEnd(from, source),
      to: dragEnd(to, target),
    };
  }

  async dispatchDrag(type, point, data) {
    this.assertMayAct({ finishing: type === "dragCancel" });
    await this.send("Input.dispatchDragEvent", {
      type,
      x: point.x,
      y: point.y,
      data,
    });
  }

  async type(selector, text, options = {}) {
    this.assertMayAct({ entering: true });
    await this.actAsFront();
    const token = crypto.randomUUID();
    const prepared = await this.runPageAction(
      {
        action: "prepare_type",
        selector,
        text,
        clear: options.clear,
        inputProbe: token,
      },
      { userGesture: true },
    );
    if (!prepared.found || prepared.method !== "native") {
      return prepared;
    }

    // insertText goes through the browser's editing pipeline, so frameworks
    // see trusted beforeinput/input events and the real value change.
    // Newlines become Enter presses, matching the Firefox path: a line break
    // in a textarea, implicit submission in a single-line input.
    const sendText = async () => {
      if (text) {
        const lines = text.replace(/\r\n?/g, "\n").split("\n");
        for (const [index, line] of lines.entries()) {
          if (index > 0) {
            await this.dispatchKeyEvents(buildCdpKeyEvents("Enter"));
          }
          if (line) {
            this.assertMayAct();
            await this.send("Input.insertText", { text: line });
          }
        }
      } else if (options.clear !== false) {
        await this.dispatchKeyEvents(buildCdpKeyEvents("Delete"));
      }
    };

    let delivery = { node: null, resent: false };
    if (text || options.clear !== false) {
      delivery = await sendCheckedInput({
        send: sendText,
        readProbe: (disarm) => this.readInputProbe(token, disarm, selector),
        recover: this.inputRecovery(),
        describe: `The text for "${selector}"`,
      });
    } else {
      await this.readInputProbe(token, true, selector);
    }

    let node = delivery.node;
    if (!node) {
      const typed = await this.runPageAction({
        action: "inspect",
        selector,
        scrollIntoView: false,
      });
      node = typed.found ? typed.node : prepared.node;
    }

    return {
      browserFamily: cdpBrowserFamily(this.config),
      selector,
      found: true,
      typedText: text,
      ...(delivery.resent ? { resent: true } : {}),
      node,
    };
  }

  // Sets files on a file input, or, for a button that opens a file chooser
  // from script, intercepts the chooser its click opens.
  async uploadFiles(selector, files) {
    this.assertMayAct({ entering: true });
    const token = crypto.randomUUID();
    const target = await this.runPageAction({
      action: "file_input",
      selector,
      token,
      clear: files.length === 0,
    });
    if (!target.found) {
      return target;
    }
    const family = cdpBrowserFamily(this.config);
    if (target.cleared) {
      return uploadResult(family, selector, files);
    }
    if (target.fileInput) {
      // The input's handle and the files go to the session of the
      // document it is in, a frame's for a frame ref.
      const scope = this.frameScope(selector);
      const handle = await this.send(
        "Runtime.evaluate",
        {
          expression: takeFileTarget(token),
          returnByValue: false,
          ...(scope.contextId !== undefined
            ? { contextId: scope.contextId }
            : {}),
        },
        scope.sessionId,
      );
      const objectId = handle.result?.objectId;
      try {
        assertFileInput(target, files);
        this.assertMayAct();
        await this.send(
          "DOM.setFileInputFiles",
          { files, objectId },
          scope.sessionId,
        );
      } finally {
        this.send("Runtime.releaseObject", { objectId }, scope.sessionId).catch(
          () => {},
        );
      }
      return uploadResult(family, selector, files, {
        multiple: target.multiple,
        accept: target.accept,
      });
    }

    // One chooser at a time per tab, so a chooser goes to the upload whose
    // click opened it.
    const previous = this.chooserTurn ?? Promise.resolve();
    let finished;
    this.chooserTurn = new Promise((resolve) => {
      finished = resolve;
    });
    await previous;
    try {
      return await this.uploadThroughChooser(selector, files, family);
    } finally {
      finished();
    }
  }

  // The chooser opens in the session of the document whose script opens it,
  // the button's frame or the top page, so both intercept it.
  async uploadThroughChooser(selector, files, family) {
    const sessions = Array.from(
      new Set([null, this.frameScope(selector).sessionId]),
    );
    for (const sessionId of sessions) {
      await this.send(
        "Page.setInterceptFileChooserDialog",
        { enabled: true },
        sessionId,
      ).catch(() => {});
    }
    const chooser = this.createEventWaiter(
      "Page.fileChooserOpened",
      () => true,
      FILE_CHOOSER_MS,
    );
    try {
      await this.click(selector);
      let opened;
      try {
        opened = await chooser.promise;
      } catch {
        throw new Error(
          `"${selector}" is not a file input, and clicking it opened no file chooser; pass the <input type="file">, which may be hidden`,
        );
      }
      if (files.length > 1 && opened.mode !== "selectMultiple") {
        throw new Error(
          `The file chooser "${selector}" opened takes one file, not ${files.length}`,
        );
      }
      this.assertMayAct();
      await this.send(
        "DOM.setFileInputFiles",
        { files, backendNodeId: opened.backendNodeId },
        opened.sessionId ?? null,
      );
    } finally {
      chooser.cancel();
      for (const sessionId of sessions) {
        // On a tab that is acted on in the background, choosers stay
        // intercepted: none is to open on the owner's screen.
        if (this.background && sessionId === null) {
          continue;
        }
        await this.send(
          "Page.setInterceptFileChooserDialog",
          { enabled: false },
          sessionId,
        ).catch(() => {});
      }
    }
    return uploadResult(family, selector, files, { chooser: true });
  }

  // The page's report, with Chromium's own counters: heap, DOM nodes,
  // listeners, layouts and style recalculations, and script and task time.
  async getPerformance() {
    const report = await this.runPageAction({ action: "performance" });
    let metrics = null;
    try {
      if (!this.performanceEnabled) {
        await this.send("Performance.enable");
        this.performanceEnabled = true;
      }
      const values = Object.fromEntries(
        (await this.send("Performance.getMetrics")).metrics.map(
          ({ name, value }) => [name, value],
        ),
      );
      const ms = (seconds) =>
        seconds === undefined ? null : Math.round(seconds * 1000);
      metrics = {
        jsHeapUsedBytes: Math.round(values.JSHeapUsedSize ?? 0),
        jsHeapTotalBytes: Math.round(values.JSHeapTotalSize ?? 0),
        domNodes: values.Nodes ?? null,
        eventListeners: values.JSEventListeners ?? null,
        layouts: values.LayoutCount ?? null,
        styleRecalcs: values.RecalcStyleCount ?? null,
        layoutMs: ms(values.LayoutDuration),
        styleRecalcMs: ms(values.RecalcStyleDuration),
        scriptMs: ms(values.ScriptDuration),
        taskMs: ms(values.TaskDuration),
      };
    } catch {
      // The counters are extra; the page's report stands without them.
    }
    return { ...report, metrics };
  }

  async startTrace(options = {}) {
    if (this.tracing) {
      throw new Error("A trace is already recording; stop it first");
    }
    await this.send("Tracing.start", {
      transferMode: "ReturnAsStream",
      traceConfig: {
        recordMode: "recordUntilFull",
        includedCategories: [
          ...TRACE_CATEGORIES,
          ...(options.screenshots
            ? ["disabled-by-default-devtools.screenshot"]
            : []),
        ],
      },
    });
    this.tracing = { startedAt: Date.now() };
    return { browserFamily: cdpBrowserFamily(this.config), recording: true };
  }

  // Ends the trace and reads it from the stream Chrome hands back.
  async stopTrace() {
    if (!this.tracing) {
      throw new Error("No trace is recording; start one first");
    }
    const { startedAt } = this.tracing;
    const complete = this.createEventWaiter(
      "Tracing.tracingComplete",
      () => true,
      TRACE_COMPLETE_MS,
    );
    try {
      await this.send("Tracing.end");
    } catch (error) {
      // Chrome is still recording; a later stop can end it.
      complete.cancel();
      throw error;
    }
    this.tracing = null;
    const { stream } = await complete.promise;
    const chunks = [];
    try {
      while (true) {
        const chunk = await this.send("IO.read", {
          handle: stream,
          size: 1 << 20,
        });
        chunks.push(
          Buffer.from(chunk.data, chunk.base64Encoded ? "base64" : "utf8"),
        );
        if (chunk.eof) {
          break;
        }
      }
    } finally {
      await this.send("IO.close", { handle: stream }).catch(() => {});
    }
    return { data: Buffer.concat(chunks), durationMs: Date.now() - startedAt };
  }

  // Records what the tab shows: Chrome streams a JPEG of each repaint, and
  // each is written to a private temp directory as it arrives, with its
  // time, for the stop action to encode. The first frame is a screenshot,
  // so a page that never repaints still has one. Frames are scaled by Chrome
  // to fit maxWidth and maxHeight, by default the viewport in device pixels.
  async startVideo(options = {}) {
    if (this.video) {
      throw new Error("A video is already recording; stop it first");
    }
    const fps = options.fps ?? 30;
    const quality = options.quality ?? 80;
    const maxDurationMs = Math.min(
      options.maxDurationMs ?? VIDEO_DEFAULT_DURATION_MS,
      VIDEO_MAX_DURATION_MS,
    );
    // Reserved before the first await, so a second start meanwhile fails
    // instead of making a second recording.
    const state = {
      starting: true,
      dir: null,
      fps,
      width: null,
      height: null,
      maxDurationMs,
      startedAt: Date.now() / 1000,
      stoppedAt: null,
      capturing: false,
      written: 0,
      frames: [],
      warnings: [],
      writeErrors: 0,
      queue: Promise.resolve(),
      timer: null,
    };
    this.video = state;
    try {
      const shot = await this.send("Page.captureScreenshot", {
        format: "jpeg",
        quality,
      });
      const first = Buffer.from(shot.data, "base64");
      const viewport = imageSize(first);
      if (!viewport) {
        throw new Error("Could not read the size of the first frame");
      }
      const scale = Math.min(
        1,
        (options.maxWidth ?? Infinity) / viewport.width,
        (options.maxHeight ?? Infinity) / viewport.height,
      );
      state.width = Math.max(1, Math.round(viewport.width * scale));
      state.height = Math.max(1, Math.round(viewport.height * scale));
      state.dir = await mkdtemp(
        path.join(tmpdir(), "mcp-browser-dev-tools-video-"),
      );
      state.capturing = true;
      this.writeVideoFrame(state, first, state.startedAt);
      await this.send("Page.startScreencast", {
        format: "jpeg",
        quality,
        maxWidth: state.width,
        maxHeight: state.height,
        everyNthFrame: 1,
      });
    } catch (error) {
      state.capturing = false;
      if (this.video === state) {
        this.video = null;
      }
      await state.queue;
      if (state.dir) {
        await rm(state.dir, { recursive: true, force: true });
      }
      throw error;
    }
    state.starting = false;
    state.timer = setTimeout(() => {
      void this.endVideoCapture(state, "maxDurationMs");
    }, maxDurationMs);
    state.timer.unref?.();
    return {
      browserFamily: cdpBrowserFamily(this.config),
      recording: true,
      dir: state.dir,
      startedAt: state.startedAt,
      width: state.width,
      height: state.height,
      fps,
    };
  }

  // Every frame is acknowledged, or Chrome stops sending them: a recorded
  // frame once it is on disk, so a slow disk slows Chrome's frames rather
  // than filling memory with queued ones; any other frame at once.
  handleScreencastFrame(params) {
    const ack = () => {
      try {
        this.send("Page.screencastFrameAck", {
          sessionId: params.sessionId,
        }).catch(() => {});
      } catch {
        // Not connected any more; there is nothing to acknowledge to.
      }
    };
    const state = this.video;
    if (!state?.capturing) {
      ack();
      return;
    }
    this.writeVideoFrame(
      state,
      Buffer.from(params.data, "base64"),
      params.metadata?.timestamp ?? Date.now() / 1000,
    ).then(ack, ack);
  }

  // Writes are chained so frames keep their order and stop can wait for
  // the last one. A frame whose write fails is left out of the video.
  writeVideoFrame(state, data, timestamp) {
    const file = `${String(state.written).padStart(6, "0")}.jpg`;
    state.written += 1;
    state.queue = state.queue
      .then(async () => {
        await writeFile(path.join(state.dir, file), data, {
          flag: "wx",
          mode: SCREENSHOT_FILE_MODE,
        });
        state.frames.push({ file, timestamp });
      })
      .catch((error) => {
        state.writeErrors += 1;
        state.writeError = error.message;
      });
    return state.queue;
  }

  // Stops taking frames (on stop, at maxDurationMs, or when the session
  // ends) but keeps them for stop to encode.
  async endVideoCapture(state, reason) {
    if (!state?.capturing) {
      return;
    }
    state.capturing = false;
    clearTimeout(state.timer);
    state.stoppedAt = Date.now() / 1000;
    if (reason === "maxDurationMs") {
      state.warnings.push(
        `Capture stopped at maxDurationMs (${state.maxDurationMs} ms); the frames up to then are kept, and stop encodes them`,
      );
    }
    if (!this.closed) {
      try {
        await this.send("Page.stopScreencast");
      } catch (error) {
        state.warnings.push(`Page.stopScreencast failed: ${error.message}`);
      }
    }
  }

  // Ends the capture and hands over the frames, in order with their times,
  // for encoding. A closed session (the tab closed or was detached) still
  // hands over what it captured.
  async stopVideo() {
    const state = this.video;
    if (!state) {
      throw new Error("No video is recording; start one first");
    }
    if (state.starting) {
      throw new Error(
        "The video is still starting; stop it once start returns",
      );
    }
    // Taken at once, so a second stop while this one finishes has nothing
    // to stop and the frames are encoded once.
    this.video = null;
    await this.endVideoCapture(state, "stop");
    await state.queue;
    const warnings = [...state.warnings, ...videoGapWarnings(state)];
    if (state.writeErrors > 0) {
      warnings.push(
        `${state.writeErrors} frame(s) could not be written (${state.writeError})`,
      );
    }
    return {
      dir: state.dir,
      frames: state.frames,
      startedAt: state.startedAt,
      stoppedAt: state.stoppedAt,
      fps: state.fps,
      width: state.width,
      height: state.height,
      warnings,
    };
  }

  async select(selector, options = {}) {
    this.assertMayAct({ entering: true });
    return this.runPageAction(
      {
        action: "select",
        selector,
        value: options.value,
        label: options.label,
      },
      { userGesture: true },
    );
  }

  async pressKey(key, selector = null) {
    this.assertMayAct({ entering: true });
    await this.actAsFront();
    const events = buildCdpKeyEvents(key);
    const token = crypto.randomUUID();
    const focused = await this.runPageAction(
      {
        action: "focus",
        selector,
        inputProbe: token,
      },
      { userGesture: true },
    );
    if (!focused.found) {
      return focused;
    }

    const delivery = await sendCheckedInput({
      send: () => this.dispatchKeyEvents(events),
      readProbe: (disarm) => this.readInputProbe(token, disarm, selector),
      recover: this.inputRecovery(),
      describe: `The key press "${key}"`,
    });

    return {
      browserFamily: cdpBrowserFamily(this.config),
      key,
      dispatched: true,
      ...(delivery.resent ? { resent: true } : {}),
      target: focused.target,
    };
  }

  // A selector alone scrolls its element into view and deltas alone scroll
  // the page. Coordinates, or a selector with deltas, send a real mouse
  // wheel there, which scrolls whatever is under the pointer, such as a list
  // inside the page.
  async scroll(options = {}) {
    this.assertMayAct({ entering: true });
    if (wheelScroll(options)) {
      await this.actAsFront();
      const target = options.selector ?? { x: options.x, y: options.y };
      const resolved = await this.resolvePointer(target);
      if (!resolved.found) {
        return resolved;
      }
      await this.dispatchMouse("mouseWheel", resolved.point, {
        deltaX: options.deltaX ?? 0,
        deltaY: options.deltaY ?? 0,
      });
      return {
        browserFamily: cdpBrowserFamily(this.config),
        found: true,
        scrolled: true,
        wheel: { deltaX: options.deltaX ?? 0, deltaY: options.deltaY ?? 0 },
        ...pointerFields(target, resolved),
      };
    }
    return this.runPageAction(
      {
        action: "scroll",
        selector: options.selector,
        deltaX: options.deltaX,
        deltaY: options.deltaY,
        block: options.block,
      },
      { userGesture: true },
    );
  }

  async navigate(url, options = {}) {
    const waitUntil = normalizeWaitUntil(options.waitUntil);
    const initiatedAt = new Date().toISOString();
    const lifecycleEvent = cdpLifecycleEventFor(waitUntil);
    const lifecycleWaiter = lifecycleEvent
      ? this.createEventWaiter(lifecycleEvent, () => true, options.timeoutMs)
      : null;

    try {
      const result = await this.send("Page.navigate", { url });
      if (result.errorText) {
        throw new Error(result.errorText);
      }

      this.target.url = url;
      if (lifecycleWaiter) {
        await lifecycleWaiter.promise;
      }

      const page = lifecycleWaiter ? await this.getPageState() : null;
      return {
        browserFamily: cdpBrowserFamily(this.config),
        url,
        frameId: result.frameId ?? null,
        loaderId: result.loaderId ?? null,
        waitUntil,
        initiatedAt,
        page,
      };
    } catch (error) {
      lifecycleWaiter?.cancel(error);
      throw error;
    }
  }

  async reload(options = {}) {
    const waitUntil = normalizeWaitUntil(options.waitUntil);
    const reloadedAt = new Date().toISOString();
    const lifecycleEvent = cdpLifecycleEventFor(waitUntil);
    const lifecycleWaiter = lifecycleEvent
      ? this.createEventWaiter(lifecycleEvent, () => true, options.timeoutMs)
      : null;

    try {
      await this.send("Page.reload", {
        ignoreCache: options.ignoreCache ?? false,
      });

      if (lifecycleWaiter) {
        await lifecycleWaiter.promise;
      }
    } catch (error) {
      lifecycleWaiter?.cancel(error);
      throw error;
    }

    this.lastReloadAt = reloadedAt;
    const page = lifecycleWaiter ? await this.getPageState() : null;
    return {
      browserFamily: cdpBrowserFamily(this.config),
      url: this.target.url,
      waitUntil,
      ignoreCache: options.ignoreCache ?? false,
      reloadedAt,
      page,
    };
  }

  async setViewport(options) {
    const viewport = {
      width: options.width,
      height: options.height,
      deviceScaleFactor:
        typeof options.deviceScaleFactor === "number" &&
        options.deviceScaleFactor > 0
          ? options.deviceScaleFactor
          : 1,
      mobile: options.mobile ?? false,
    };

    await this.send("Emulation.setDeviceMetricsOverride", viewport);
    this.viewportOverride = {
      ...viewport,
      appliedAt: new Date().toISOString(),
    };

    return {
      browserFamily: cdpBrowserFamily(this.config),
      applied: true,
      viewport: this.viewportOverride,
      page: await this.getPageState(),
    };
  }

  // Counts trusted input from the start of every later document, and from
  // now on in the current one, so input actions can check that their input
  // arrived. Without it they are reported as sent, unchecked.
  // A cross-site iframe's target gets the recorder too, by its session.
  async installInputRecorder(sessionId = null) {
    try {
      await this.send(
        "Page.addScriptToEvaluateOnNewDocument",
        { source: buildInputRecorderExpression(true) },
        sessionId,
      );
      await this.send(
        "Runtime.evaluate",
        {
          expression: buildInputRecorderExpression(false),
          awaitPromise: false,
          returnByValue: true,
        },
        sessionId,
      );
    } catch {
      // Ignore recorder failures so attach still succeeds.
    }
  }

  async seedBufferedState() {
    try {
      const snapshot = await this.runPageAction({
        action: "network_snapshot",
      });

      for (const entry of snapshot?.entries ?? []) {
        this.pushEvent({
          method: "Network.snapshotCaptured",
          capturedAt: new Date().toISOString(),
          kind: "network",
          phase: "snapshot",
          completed: true,
          finished: true,
          failed: false,
          canceled: false,
          source: "performance",
          ...entry,
        });
      }
    } catch {
      // Ignore snapshot failures so attach still succeeds against restrictive pages.
    }
  }

  getEvents(limit = 50) {
    const safeLimit = Math.max(1, limit);
    return this.bufferedEvents.slice(-safeLimit);
  }

  pendingRequests() {
    return this.inFlight.list();
  }

  getSummary() {
    return {
      sessionId: this.id,
      targetId: this.target.targetId,
      title: this.target.title,
      url: this.target.url,
      browserFamily: cdpBrowserFamily(this.config),
      connectedAt: this.connectedAt,
      bufferedEvents: this.bufferedEvents.length,
      lastNavigationAt: this.lastNavigationAt,
      lastReloadAt: this.lastReloadAt,
      viewportOverride: this.viewportOverride,
    };
  }

  async close() {
    if (!this.websocket || this.websocket.readyState >= WebSocket.CLOSING) {
      this.markClosed();
      return;
    }

    await this.endVideoCapture(this.video, "detach");
    this.websocket.close();
  }
}

export class CdpSessionManager {
  constructor(config) {
    this.config = config;
    this.sessions = new Map();
    // targetId -> what its sessions share while the tab is acted on in the
    // background (actInBackground).
    this.backgroundTabs = new Map();
    this.attachingDialogAnswers = new Map();
    // Sessions that ended while recording a video, kept by id so that stop
    // still encodes their frames, which are on disk.
    this.orphanedVideos = new Map();
    this.resolvedBaseUrl = null;
    this.lastAttemptedBaseUrl = null;
    this.lastKnownBaseUrl = null;
    this.failedBaseUrlCooldownMs = 5_000;
    this.failedBaseUrlDeadlines = new Map();
    this.fetchTimeoutMs = 1_000;
    this.connectRetryMs = CONNECT_RETRY_MS;
    // The one connection to the browser, when CDP_BASE_URL is the address
    // of its WebSocket: made at the first thing asked of the browser.
    this.link = null;
    this.linkOptions = {};
  }

  // Whether the browser is reached by the address of its own WebSocket,
  // with no debugging port to ask over HTTP.
  usesLink() {
    return isWebSocketUrl(this.config.cdpBaseUrl);
  }

  browserLink() {
    assertDebuggerSocketUrl(this.config.cdpBaseUrl, this.config);
    this.link ??= new BrowserLink(this.config.cdpBaseUrl, {
      connectRetryMs: this.connectRetryMs,
      ...this.linkOptions,
    });
    return this.link;
  }

  shouldAutoDiscoverBaseUrl() {
    return this.config.cdpBaseUrl === DEFAULT_CDP_BASE_URL;
  }

  markBaseUrlFailed(baseUrl) {
    this.failedBaseUrlDeadlines.set(
      baseUrl,
      Date.now() + this.failedBaseUrlCooldownMs,
    );
  }

  invalidateBaseUrl(baseUrl) {
    this.markBaseUrlFailed(baseUrl);

    if (this.resolvedBaseUrl === baseUrl) {
      this.resolvedBaseUrl = null;
    }

    if (this.lastKnownBaseUrl === baseUrl) {
      this.lastKnownBaseUrl = null;
    }
  }

  pruneFailedBaseUrls(now = Date.now()) {
    for (const [baseUrl, deadline] of this.failedBaseUrlDeadlines.entries()) {
      if (deadline <= now) {
        this.failedBaseUrlDeadlines.delete(baseUrl);
      }
    }
  }

  async fetchJsonAt(baseUrl, pathname) {
    this.lastAttemptedBaseUrl = baseUrl;
    // What is asked here is the debugging port's own list, over HTTP. The
    // address of one browser's WebSocket is another thing, and fetch would
    // only say "fetch failed" for it.
    if (!isHttpUrl(baseUrl)) {
      throw new EndpointSettingError(CDP_BASE_URL_SCHEME_MESSAGE);
    }
    const url = new URL(pathname, `${baseUrl}/`);
    const response = await fetch(url, {
      redirect: "error",
      signal: AbortSignal.timeout(this.fetchTimeoutMs),
    });
    return parseJson(response, url);
  }

  async resolveBaseUrl(excludedBaseUrls = new Set()) {
    if (this.resolvedBaseUrl) {
      return this.resolvedBaseUrl;
    }

    const candidates = this.shouldAutoDiscoverBaseUrl()
      ? buildDiscoveryBaseUrls(this.config.cdpBaseUrl)
      : [this.config.cdpBaseUrl];
    this.pruneFailedBaseUrls();
    const preferredCandidates = candidates.filter(
      (candidate) =>
        !excludedBaseUrls.has(candidate) &&
        !this.failedBaseUrlDeadlines.has(candidate),
    );
    const probeCandidates =
      preferredCandidates.length > 0
        ? preferredCandidates
        : candidates.filter((candidate) => !excludedBaseUrls.has(candidate));
    let lastError = null;

    for (const candidate of probeCandidates) {
      try {
        const info = await this.fetchJsonAt(candidate, "/json/version");
        if (!info.webSocketDebuggerUrl) {
          this.invalidateBaseUrl(candidate);
          continue;
        }

        this.failedBaseUrlDeadlines.delete(candidate);
        this.resolvedBaseUrl = candidate;
        this.lastKnownBaseUrl = candidate;
        return candidate;
      } catch (error) {
        this.invalidateBaseUrl(candidate);
        // A port where something listens says more than the ports after
        // it where nothing does.
        lastError = lastError?.listening ? lastError : error;
      }
    }

    throw lastError ?? new Error("Unable to resolve a CDP browser endpoint");
  }

  // At an endpoint that answered before, a connection that fails is made
  // again: these are requests that only read, so asking twice changes
  // nothing. An answer the browser gave, or this server's own time limit
  // passing, is not asked again.
  async fetchJsonRetrying(baseUrl, pathname) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.fetchJsonAt(baseUrl, pathname);
      } catch (error) {
        const pause = this.connectRetryMs[attempt];
        if (pause === undefined || !connectFailed(error)) {
          throw error;
        }
        await sleep(pause);
      }
    }
  }

  async fetchJson(pathname) {
    // An endpoint already found has answered; one found by this call has
    // answered just now.
    const baseUrl = await this.resolveBaseUrl();

    try {
      return await this.fetchJsonRetrying(baseUrl, pathname);
    } catch (error) {
      if (!this.shouldAutoDiscoverBaseUrl() || !this.resolvedBaseUrl) {
        throw error;
      }

      this.invalidateBaseUrl(baseUrl);
      const rediscoveredBaseUrl = await this.resolveBaseUrl(new Set([baseUrl]));
      try {
        return await this.fetchJsonAt(rediscoveredBaseUrl, pathname);
      } catch (rediscoveredError) {
        this.invalidateBaseUrl(rediscoveredBaseUrl);
        throw rediscoveredError;
      }
    }
  }

  // A command on a websocket of its own. When that websocket does not
  // open, the command was not sent, and it is sent on a new one.
  // linkOptions: what the browser's connection is told of the command,
  // where the browser is reached by its own WebSocket.
  async sendBrowserCommand(method, params = {}, linkOptions = {}) {
    if (this.usesLink()) {
      return this.browserLink().command(method, params, linkOptions);
    }
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.sendBrowserCommandOnce(method, params);
      } catch (error) {
        const pause = this.connectRetryMs[attempt];
        if (pause === undefined || !error?.neverOpened) {
          if (this.shouldAutoDiscoverBaseUrl() && this.resolvedBaseUrl) {
            this.invalidateBaseUrl(this.resolvedBaseUrl);
          }
          throw error;
        }
        await sleep(pause);
      }
    }
  }

  async sendBrowserCommandOnce(method, params) {
    const info = await this.fetchJson("/json/version");
    if (!info.webSocketDebuggerUrl) {
      throw new Error("Browser endpoint does not expose a debugger websocket");
    }

    assertDebuggerSocketUrl(info.webSocketDebuggerUrl, this.config);
    const websocket = new WebSocket(info.webSocketDebuggerUrl);

    return new Promise((resolve, reject) => {
      let settled = false;
      let opened = false;

      const cleanup = () => {
        websocket.removeEventListener("open", handleOpen);
        websocket.removeEventListener("message", handleMessage);
        websocket.removeEventListener("error", handleError);
        websocket.removeEventListener("close", handleClose);
      };

      const finish = (callback) => {
        if (settled) {
          return;
        }

        settled = true;
        cleanup();
        callback();

        if (websocket.readyState < WebSocket.CLOSING) {
          websocket.close();
        }
      };

      const handleOpen = () => {
        opened = true;
        try {
          websocket.send(
            JSON.stringify({
              id: 1,
              method,
              params,
            }),
          );
        } catch (error) {
          finish(() => reject(error));
        }
      };

      const handleMessage = async (event) => {
        const raw = await readWebSocketData(event.data);
        const message = JSON.parse(raw);
        if (message.id !== 1) {
          return;
        }

        if (message.error) {
          finish(() =>
            reject(
              new Error(
                `${message.error.message} (code ${message.error.code})`,
              ),
            ),
          );
          return;
        }

        finish(() => resolve(message.result ?? {}));
      };

      const failed = (message) =>
        finish(() =>
          reject(opened ? new Error(message) : neverOpened(message)),
        );
      const handleError = () =>
        // Without the id in it, which lets a program connect.
        failed(
          `Failed to connect to ${endpointForDisplay(info.webSocketDebuggerUrl)}`,
        );
      const handleClose = () => failed("Browser debugger websocket closed");

      websocket.addEventListener("open", handleOpen, { once: true });
      websocket.addEventListener("message", handleMessage);
      websocket.addEventListener("error", handleError, { once: true });
      websocket.addEventListener("close", handleClose, { once: true });
    });
  }

  // Where the browser was found and where it was last asked, as they may
  // be shown: a setting that is not a debugging port's address is not.
  shownEndpoints() {
    const found =
      this.resolvedBaseUrl ?? this.lastKnownBaseUrl ?? this.config.cdpBaseUrl;
    return {
      endpoint: endpointForDisplay(found),
      attemptedEndpoint: endpointForDisplay(this.lastAttemptedBaseUrl ?? found),
    };
  }

  async getBrowserStatus() {
    if (this.usesLink()) {
      return this.getLinkStatus();
    }
    try {
      const info = await this.fetchJson("/json/version");
      return {
        available: true,
        ...this.shownEndpoints(),
        sessionCount: this.sessions.size,
        browser: info.Browser,
        protocolVersion: info["Protocol-Version"],
        userAgent: info["User-Agent"],
      };
    } catch (error) {
      return {
        available: false,
        ...this.shownEndpoints(),
        sessionCount: this.sessions.size,
        error: toErrorMessage(error),
      };
    }
  }

  // The status of a browser reached by its WebSocket. The address is shown
  // without its path and query, which may hold a token, and what is said
  // of a browser that is not there is fixed text: never the browser's own
  // words, which a hosted one could put its address in.
  async getLinkStatus() {
    const endpoint = endpointForDisplay(this.config.cdpBaseUrl);
    const unavailable = (error, flags = {}) => ({
      available: false,
      endpoint,
      attemptedEndpoint: endpoint,
      sessionCount: this.sessions.size,
      error,
      // Asking again at once would make the connection again, and have
      // the browser ask its person again: whoever probes more than once
      // for a browser that is busy does not, here.
      noRetry: true,
      ...flags,
    });
    let link;
    try {
      // Refused in the settings' own words for a host that is not this
      // machine.
      link = this.browserLink();
    } catch (error) {
      return unavailable(toErrorMessage(error));
    }
    try {
      await link.whenOpen();
    } catch (error) {
      return unavailable(toErrorMessage(error), {
        // The connection is still being made: asking again waits for the
        // same one.
        ...(error?.waiting ? { waiting: true } : {}),
        // It failed after a while: a person may have refused it.
        ...(error?.declined ? { declined: true } : {}),
      });
    }
    let info;
    try {
      info = await link.send("Browser.getVersion");
    } catch {
      return unavailable(LINK_SILENT_MESSAGE);
    }
    return {
      available: true,
      endpoint,
      attemptedEndpoint: endpoint,
      sessionCount: this.sessions.size,
      browser: info.product,
      protocolVersion: info.protocolVersion,
      userAgent: info.userAgent,
    };
  }

  async listTargets() {
    if (this.usesLink()) {
      const { targetInfos = [] } =
        await this.browserLink().command("Target.getTargets");
      return targetInfos
        .filter((info) => info.type === "page")
        .map((info) => ({
          targetId: info.targetId,
          type: info.type,
          title: info.title,
          url: info.url,
          // As a debugging port's list has it, which says nothing of who
          // is attached: not the browser's own count of debuggers, which
          // would read as this server's sessions.
          attached: false,
          webSocketDebuggerUrl: null,
        }));
    }
    const targets = await this.fetchJson("/json/list");
    return targets
      .filter((target) => target.type === "page")
      .map(normalizeTarget);
  }

  listSessions() {
    return Array.from(this.sessions.values(), (session) =>
      session.getSummary(),
    );
  }

  // With background, the tab does not come to the front or take the focus
  // from the one in front.
  async createTab(url = "about:blank", { background = false } = {}) {
    const targetUrl =
      typeof url === "string" && url.trim() ? url.trim() : "about:blank";
    assertPageUrlAllowed(targetUrl, this.config);
    const result = await this.sendBrowserCommand(
      "Target.createTarget",
      {
        url: targetUrl,
        ...(background ? { background: true } : {}),
      },
      {
        // A tab the browser opens after the command was given up on is
        // closed: nobody was told its id.
        onLate: (late) => {
          if (late?.targetId && this.link?.isOpen) {
            this.link
              .send("Target.closeTarget", { targetId: late.targetId })
              .catch(() => {});
          }
        },
      },
    );
    const targetId = result.targetId;
    if (!targetId) {
      throw new Error("Browser did not return a target id for the new tab");
    }
    // The tab exists from here on: a listing that fails must not lose its
    // id, or nobody could close it.
    const target = (await this.listTargets().catch(() => [])).find(
      (candidate) => candidate.targetId === targetId,
    );

    return {
      browserFamily: cdpBrowserFamily(this.config),
      ...(target ?? {
        targetId,
        type: "page",
        title: inferTitle(targetUrl),
        url: targetUrl,
        attached: false,
        webSocketDebuggerUrl: null,
      }),
    };
  }

  async attachToTarget(targetId) {
    const targets = await this.listTargets();
    const target = targets.find((candidate) => candidate.targetId === targetId);
    if (!target) {
      throw new Error(`No page target found for ${targetId}`);
    }
    // A tab already on a local file is refused like opening one: from there,
    // page script could move it to any other local file.
    assertPageUrlAllowed(target.url, this.config);

    // The tab's sessions share its dialog answers, so whichever session
    // answers a dialog first answers it as set.
    const reservation = reserveDialogAnswers(
      this.sessions,
      this.attachingDialogAnswers,
      targetId,
    );
    try {
      const session = new CdpSession(target, {
        config: this.config,
        link: this.usesLink() ? this.browserLink() : null,
        connectRetryMs: this.connectRetryMs,
        eventBufferSize: this.config.eventBufferSize,
        dialogAnswers: reservation.answers,
        background: this.backgroundTabs.get(targetId) ?? null,
        onClosed: (closedSession) => {
          this.sessions.delete(closedSession.id);
          this.orphanVideo(closedSession);
          this.forgetBackgroundTab(targetId);
        },
      });
      try {
        await session.connect();
      } catch (error) {
        // A session that opened and could not be made ready is given
        // back: its socket, or its place on the browser's connection,
        // is not left behind.
        await session.close().catch(() => {});
        throw error;
      }
      // What makes a session ready forgives some failures: a tab that
      // went while it was made ready is not a session to keep.
      if (session.closed) {
        throw new Error(`The tab ${targetId} closed while it was attached`);
      }
      // Read again: the tab may have become one that is acted on in the
      // background while this session was connecting.
      session.background = this.backgroundTabs.get(targetId) ?? null;
      this.sessions.set(session.id, session);
      return session.getSummary();
    } finally {
      reservation.release();
    }
  }

  getSession(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`No active session found for ${sessionId}`);
    }

    return session;
  }

  async detachSession(sessionId) {
    const session = this.getSession(sessionId);
    await session.close();
    this.sessions.delete(sessionId);
    const video = this.orphanVideo(session);
    return {
      detached: true,
      sessionId,
      ...(video ? { video } : {}),
    };
  }

  // A session that ends while recording keeps its frames: record_video
  // stop with the same sessionId encodes them, and the result of the
  // detach or close says where they are.
  // Up to ORPHANED_VIDEO_LIMIT such recordings are kept; past that, the
  // oldest one's frames are deleted, so ended sessions cannot fill the disk.
  orphanVideo(session) {
    if (!session.video?.dir) {
      return null;
    }
    this.orphanedVideos.set(session.id, session);
    for (const [id, oldest] of this.orphanedVideos) {
      if (this.orphanedVideos.size <= ORPHANED_VIDEO_LIMIT) {
        break;
      }
      this.orphanedVideos.delete(id);
      void this.discardOrphanedVideo(oldest);
    }
    return {
      framesDir: session.video.dir,
      note: `The recording's frames are kept; record_video stop with this sessionId encodes them (the frames of the ${ORPHANED_VIDEO_LIMIT} most recently ended recordings are kept)`,
    };
  }

  async discardOrphanedVideo(session) {
    const state = session.video;
    session.video = null;
    await state.queue;
    await rm(state.dir, { recursive: true, force: true });
  }

  async closeTarget(targetId) {
    // No connection is made to close a tab: a browser whose connection
    // is gone is not asked again (its person would be), and its tab is
    // not known to be there.
    if (this.usesLink() && !this.link?.isOpen) {
      throw new Error(LINK_CLOSED_MESSAGE);
    }
    const result = await (this.usesLink()
      ? this.link.send("Target.closeTarget", { targetId })
      : this.sendBrowserCommand("Target.closeTarget", { targetId }));
    if (result.success === false) {
      throw new Error(`Failed to close target ${targetId}`);
    }

    const detachedSessions = Array.from(this.sessions.values())
      .filter((session) => session.target.targetId === targetId)
      .map((session) => {
        session.markClosed?.();
        // A session on the browser's connection is given back now, and
        // not when the browser says the tab is gone.
        if (session.link) {
          session.websocket?.close();
        }
        this.sessions.delete(session.id);
        const video = this.orphanVideo(session);
        return { sessionId: session.id, ...(video ? { video } : {}) };
      });

    return {
      browserFamily: cdpBrowserFamily(this.config),
      closed: true,
      targetId,
      detachedSessions,
    };
  }

  async evaluate(sessionId, expression, options) {
    return this.getSession(sessionId).evaluate(expression, options);
  }

  async getDocument(sessionId, depth) {
    return this.getSession(sessionId).getDocument(depth);
  }

  async getPageState(sessionId) {
    return this.getSession(sessionId).getPageState();
  }

  async waitFor(sessionId, options = {}, hooks = {}) {
    return waitForPageCondition({
      getPageState: () => this.getPageState(sessionId),
      inspectElement: (selector, options) =>
        this.inspectElement(sessionId, selector, options),
      evaluate: (expression) => this.evaluate(sessionId, expression),
      options,
      onPoll: hooks.onPoll,
      beforeCheck: hooks.beforeCheck,
      signal: hooks.signal,
      // The page says when it may have changed, so a long interval does not
      // make the wait late (see waitForPageCondition).
      watchChanges: (onChange, watchOptions) =>
        this.watchChanges(sessionId, onChange, watchOptions),
    });
  }

  async navigate(sessionId, url, options) {
    assertPageUrlAllowed(url, this.config);
    return this.getSession(sessionId).navigate(url, options);
  }

  async reload(sessionId, options) {
    return this.getSession(sessionId).reload(options);
  }

  async click(sessionId, target, options) {
    return this.getSession(sessionId).click(target, options);
  }

  async hover(sessionId, target) {
    return this.getSession(sessionId).hover(target);
  }

  async drag(sessionId, from, to, options) {
    return this.getSession(sessionId).drag(from, to, options);
  }

  async watchChanges(sessionId, onChange, options) {
    return this.getSession(sessionId).watchChanges(onChange, options);
  }

  // For a tab that is acted on where it is, in the background, a watch's
  // own: the browser is asked to treat it as focused, and from here on
  // nothing brings it to the front, through this session or another on the
  // same tab. Nothing is sent to it on a page outside pin, nor once signal
  // is aborted. False when the browser did not agree, so that the caller
  // does not act on a tab whose input would be lost.
  async actInBackground(sessionId, { signal = null, pin = null } = {}) {
    const session = this.getSession(sessionId);
    const { targetId } = session.target;
    const background = { signal, pin };
    this.backgroundTabs.set(targetId, background);
    for (const other of this.sessions.values()) {
      if (other.target.targetId === targetId) {
        other.background = background;
      }
    }
    // Nobody is there to read a confirm, so it is not accepted (a call
    // that names the session can set that otherwise), and a click on a
    // file input opens no chooser on the owner's screen.
    session.dialogAnswers.confirm = { accept: false };
    const intercepted = await session
      .send("Page.setInterceptFileChooserDialog", { enabled: true })
      .then(
        () => true,
        () => false,
      );
    return intercepted && (await session.actAsFront());
  }

  // For a watch that acts on a tab the caller attached. The browser is
  // asked to treat the tab as focused, as a call's first input asks it, so
  // that a reaction's input arrives while the tab is in the background.
  // False when the browser did not agree.
  async treatAsFocused(sessionId) {
    return this.getSession(sessionId).actAsFront();
  }

  // Where the browser says the tab is: not what its page says. Null while
  // the browser has not told this session.
  tabAddress(sessionId) {
    return this.getSession(sessionId).topUrl ?? null;
  }

  // Dismisses the tab's confirms from here on, for a watch that acts
  // there: the standing answer of the answers the tab's sessions share,
  // not an answer set for the next dialog alone. What it returns sets the
  // answer back to what it was, unless a call has changed it since.
  dismissConfirms(sessionId) {
    const answers = this.getSession(sessionId).dialogAnswers;
    const before = answers.confirm;
    const ours = { accept: false };
    answers.confirm = ours;
    return () => {
      if (answers.confirm === ours) {
        answers.confirm = before;
      }
    };
  }

  // Once no session is left on a tab, what its sessions shared is dropped:
  // the tab was closed, here or in the browser, or detached for good.
  forgetBackgroundTab(targetId) {
    for (const session of this.sessions.values()) {
      if (session.target.targetId === targetId) {
        return;
      }
    }
    this.backgroundTabs.delete(targetId);
  }

  async uploadFiles(sessionId, selector, files) {
    return this.getSession(sessionId).uploadFiles(selector, files);
  }

  async setNetwork(sessionId, options) {
    return this.getSession(sessionId).setNetwork(options);
  }

  async getPerformance(sessionId) {
    return this.getSession(sessionId).getPerformance();
  }

  async startTrace(sessionId, options) {
    return this.getSession(sessionId).startTrace(options);
  }

  async stopTrace(sessionId) {
    return this.getSession(sessionId).stopTrace();
  }

  async startVideo(sessionId, options) {
    return this.getSession(sessionId).startVideo(options);
  }

  async stopVideo(sessionId) {
    const session =
      this.sessions.get(sessionId) ?? this.orphanedVideos.get(sessionId);
    if (!session) {
      throw new Error(`No active session found for ${sessionId}`);
    }
    const capture = await session.stopVideo();
    this.orphanedVideos.delete(sessionId);
    return capture;
  }

  async type(sessionId, selector, text, options) {
    return this.getSession(sessionId).type(selector, text, options);
  }

  async select(sessionId, selector, options) {
    return this.getSession(sessionId).select(selector, options);
  }

  async pressKey(sessionId, key, selector) {
    return this.getSession(sessionId).pressKey(key, selector);
  }

  async scroll(sessionId, options) {
    return this.getSession(sessionId).scroll(options);
  }

  async setViewport(sessionId, options) {
    return this.getSession(sessionId).setViewport(options);
  }

  async setDialogAnswers(sessionId, options) {
    return this.getSession(sessionId).setDialogAnswers(options);
  }

  async takeScreenshot(sessionId, format, options = {}) {
    return this.getSession(sessionId).takeScreenshot(format, options);
  }

  getConsoleMessages(sessionId, limit) {
    return this.getSession(sessionId).getConsoleMessages(limit);
  }

  getNetworkRequests(sessionId, limit) {
    return this.getSession(sessionId).getNetworkRequests(limit);
  }

  async getCookies(sessionId) {
    return this.getSession(sessionId).getCookies();
  }

  async getStorage(sessionId) {
    return this.getSession(sessionId).getStorage();
  }

  async captureDebugReport(sessionId, options = {}) {
    return this.getSession(sessionId).captureDebugReport(options);
  }

  getHar(sessionId, options = {}) {
    return this.getSession(sessionId).getHar(options);
  }

  async captureSessionSnapshot(sessionId) {
    return this.getSession(sessionId).captureSessionSnapshot();
  }

  async restoreSessionSnapshot(sessionId, snapshot, options = {}) {
    return this.getSession(sessionId).restoreSessionSnapshot(snapshot, options);
  }

  async readText(sessionId, options) {
    return this.getSession(sessionId).readText(options);
  }

  async snapshotControls(sessionId) {
    return this.getSession(sessionId).snapshotControls();
  }

  async snapshotPage(sessionId, options) {
    return this.getSession(sessionId).snapshotPage(options);
  }

  async trackChanges(sessionId, phase, options) {
    return this.getSession(sessionId).trackChanges(phase, options);
  }

  async inspectElement(sessionId, selector, options) {
    return this.getSession(sessionId).inspectElement(selector, options);
  }

  async queryElements(sessionId, options) {
    return this.getSession(sessionId).queryElements(options);
  }

  async readTriggers(sessionId, triggers, options) {
    return this.getSession(sessionId).readTriggers(triggers, options);
  }

  async readTriggerItem(sessionId, ref, query) {
    return this.getSession(sessionId).readTriggerItem(ref, query);
  }

  async readEndpoint(sessionId, spec, options, extra) {
    return this.getSession(sessionId).readEndpoint(spec, options, extra);
  }

  pendingRequests(sessionId) {
    return this.getSession(sessionId).pendingRequests();
  }

  getEvents(sessionId, limit) {
    return this.getSession(sessionId).getEvents(limit);
  }

  async closeAll() {
    await Promise.allSettled(
      Array.from(this.sessions.values(), (session) => session.close()),
    );
    this.sessions.clear();
    await this.link?.lateAnswers();
    this.link?.close();
  }
}

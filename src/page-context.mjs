import { inputRecorder, pageScript } from "./page-script.mjs";

const PAGE_SCRIPT_SOURCE = pageScript.toString();

// The input recorder as a function declaration, to run with early = true
// when each new document starts or false on the current document.
export const INPUT_RECORDER_FUNCTION = inputRecorder.toString();

export function buildInputRecorderExpression(early) {
  return `(${INPUT_RECORDER_FUNCTION})(${early})`;
}

// The page-side half of the change signal run_steps' watch step listens
// for. It runs in a world of its own, where the page's script can neither
// see it nor call the binding. One observer per document, in the top frame
// only, tells the server that something changed and nothing about what: the
// binding takes an empty string. Changes are coalesced, at most one signal
// every 100 ms, so a page that never rests does not flood the connection.
// stop() ends it in the document it runs in. One that is never stopped,
// say in a document that sat in the back/forward cache when its watch
// ended, ends by itself at endsAt, a time by this world's clock, and a
// document that starts after it does not begin.
function changeSignal(binding, endsAt) {
  // Where it does not run, the binding's function is not kept either.
  if (window !== window.top) {
    delete globalThis[binding];
    return "frame";
  }
  if (Date.now() > endsAt) {
    delete globalThis[binding];
    return "ended";
  }
  const key = "__state" + binding;
  if (globalThis[key]) {
    return "already";
  }
  const state = (globalThis[key] = { timer: null, sentAt: -Infinity });
  const send = () => {
    state.timer = null;
    if (Date.now() > endsAt) {
      state.stop();
      return;
    }
    state.sentAt = performance.now();
    try {
      globalThis[binding]("");
    } catch {
      // The binding is gone: the watch ended.
    }
  };
  // A change 100 ms or more after the last signal is said at once; one
  // sooner waits for the rest of those 100 ms. A timer is not in the way of
  // the first: in a tab that is not in front the browser runs timers about
  // once a second, and in one hidden for minutes, set from a page's own
  // timer, about once a minute. So a timer the browser holds back that long
  // does not hold back a later change either: that change is said at once,
  // and says the earlier one too.
  const mark = () => {
    const wait = state.sentAt + 100 - performance.now();
    if (wait <= 0) {
      clearTimeout(state.timer);
      send();
    } else if (state.timer === null) {
      // Whole milliseconds, rounded up: a timer takes no fraction.
      state.timer = setTimeout(send, Math.ceil(wait));
    }
  };
  state.observer = new MutationObserver(mark);
  state.observer.observe(document, {
    subtree: true,
    childList: true,
    attributes: true,
    characterData: true,
  });
  // A document that comes back from the back/forward cache. The page's
  // script can dispatch an event of this name; only the browser's counts.
  state.onShow = (event) => {
    if (event.isTrusted && event.persisted) {
      mark();
    }
  };
  addEventListener("pageshow", state.onShow);
  state.stop = () => {
    state.observer.disconnect();
    removeEventListener("pageshow", state.onShow);
    clearTimeout(state.timer);
    clearTimeout(state.end);
    delete globalThis[key];
    // The binding's function too, so that nothing of the watch stays in
    // this world.
    delete globalThis[binding];
  };
  // A document where nothing changes any more ends at its time too.
  state.end = setTimeout(state.stop, Math.max(0, endsAt - Date.now()));
  return "installed";
}

export const CHANGE_SIGNAL_FUNCTION = changeSignal.toString();

// The names of the bindings the change signal calls start with this.
export const CHANGE_BINDING_PREFIX = "__mcpBrowserDevToolsChange_";

export function buildChangeSignalExpression(binding, endsAt) {
  return `(${CHANGE_SIGNAL_FUNCTION})(${JSON.stringify(binding)}, ${Number(endsAt)})`;
}

// Ends the change signal in the document this runs in, and removes the
// binding's function there whether or not the signal had started.
export function buildChangeSignalStopExpression(binding) {
  return `globalThis[${JSON.stringify("__state" + binding)}]?.stop(); delete globalThis[${JSON.stringify(binding)}]`;
}

// Builds an expression that runs pageScript in the page with this payload.
// With serialize, the expression evaluates to the result as a JSON string,
// or, for an action that returns a promise, to a promise of one.
export function buildPageContextExpression(
  payload,
  { serialize = false } = {},
) {
  const body = `(${PAGE_SCRIPT_SOURCE})(${JSON.stringify(payload)})`;
  return serialize
    ? `((result) => result && typeof result.then === "function" ? result.then(JSON.stringify) : JSON.stringify(result))(${body})`
    : body;
}

// Refs (e12) are numbered per page from refStart. The server remembers the
// page's next ref on the session and passes it on, so numbering continues
// across navigations and a ref from an earlier page never resolves on a
// later one. The page reports nextRef with each snapshot; it is bookkeeping,
// so it is removed from the result.
export function takeNextRef(session, result) {
  if (result && typeof result === "object" && "nextRef" in result) {
    const { nextRef, ...rest } = result;
    if (Number.isInteger(nextRef) && nextRef > (session.refStart ?? 1)) {
      session.refStart = nextRef;
    }
    return rest;
  }
  return result;
}

function describeTarget(target) {
  if (!target) {
    return "another element";
  }

  const id = target.id ? `#${target.id}` : "";
  const className =
    typeof target.className === "string" && target.className.trim()
      ? `.${target.className.trim().split(/\s+/).join(".")}`
      : "";
  return `<${target.tagName.toLowerCase()}${id}${className}>`;
}

// Marks errors for elements that may become usable soon, such as one still
// covered by a banner, so actions can retry them until their timeout.
export const ELEMENT_NOT_ACTIONABLE = "ELEMENT_NOT_ACTIONABLE";

function notActionable(message) {
  const error = new Error(message);
  error.code = ELEMENT_NOT_ACTIONABLE;
  return error;
}

// Real pointer input lands on whatever is painted at the point, so refuse to
// send it when the resolved element is off-screen or covered.
export function assertPointerTarget(target) {
  if (!target.found) {
    return;
  }

  if (!target.point) {
    throw notActionable(
      `Element "${target.selector}" has no visible area inside the viewport`,
    );
  }

  if (!target.receivesEvents) {
    const { x, y } = target.point;
    throw notActionable(
      `Element "${target.selector}" is covered by ${describeTarget(target.obscuredBy)} at (${Math.round(x)}, ${Math.round(y)}); close or scroll past the covering element first`,
    );
  }
}

// A click on a disabled control does nothing, so report it instead.
export function assertEnabled(target) {
  if (target.found && target.node?.disabled === true) {
    throw notActionable(`Element "${target.selector}" is disabled`);
  }
}

// A pointer target is a locator, which resolves to the center of its
// element's visible area, or viewport coordinates { x, y } in CSS pixels.
export function describePointer(target) {
  return typeof target === "string"
    ? `"${target}"`
    : `(${target.x}, ${target.y})`;
}

// The fields an action reports about where it acted: the selector and its
// element, or the element found at the coordinates.
export function pointerFields(target, resolved, node = resolved.node) {
  return typeof target === "string"
    ? { selector: target, point: resolved.point, node }
    : { point: resolved.point, target: resolved.target };
}

// A drag reports where it pressed and released, without element details.
export function dragEnd(target, resolved) {
  return typeof target === "string"
    ? { selector: target, point: resolved.point }
    : { point: resolved.point, target: resolved.target };
}

export const DEFAULT_DRAG_STEPS = 10;

// The points a drag moves through after pressing at from, ending at to, so
// pages that track the pointer see a path rather than a jump.
export function dragPath(from, to, steps = DEFAULT_DRAG_STEPS) {
  return Array.from({ length: steps }, (_, index) => {
    const fraction = (index + 1) / steps;
    return {
      x: from.x + (to.x - from.x) * fraction,
      y: from.y + (to.y - from.y) * fraction,
    };
  });
}

export const MOUSE_BUTTONS = ["left", "middle", "right"];

// Whether scroll sends a mouse wheel rather than scrolling from the page.
export function wheelScroll(options) {
  const deltas = options.deltaX !== undefined || options.deltaY !== undefined;
  return options.x !== undefined || Boolean(options.selector && deltas);
}

// An expression that takes the file input fileInput() left on the window
// under token, removing it there.
export function takeFileTarget(token) {
  const key = JSON.stringify(token);
  return `(() => { const targets = window.__mcpBrowserDevToolsFileTargets; const input = targets?.get(${key}); targets?.delete(${key}); return input; })()`;
}

// Checks a file input before files are set on it.
export function assertFileInput(target, files) {
  if (target.disabled) {
    throw notActionable(`File input "${target.selector}" is disabled`);
  }
  if (files.length > 1 && !target.multiple) {
    throw new Error(
      `File input "${target.selector}" takes one file, not ${files.length}`,
    );
  }
}

export function uploadResult(browserFamily, selector, files, extra = {}) {
  return {
    browserFamily,
    selector,
    found: true,
    uploaded: files.map((file) => file.split(/[\\/]/).pop()),
    ...extra,
  };
}

// Frames: get_snapshot lists the controls inside iframes with refs like
// f2e7, element e7 of frame f2. The server keeps the frame keys; a tool
// given such a ref runs its page action in that frame, with the ref
// rewritten to the frame's own e7, and shifts the points it reports by the
// frame's position, so input lands where the element is. The bare f2e7
// the snapshot prints is the same ref as ref=f2e7.
export const MAX_SNAPSHOT_FRAMES = 10;

export function parseFrameRef(selector) {
  const match =
    typeof selector === "string"
      ? selector.trim().match(/^(?:ref=)?f(\d+)(e\d+)(\s+>>\s.*)?$/s)
      : null;
  return match
    ? {
        frameKey: `f${match[1]}`,
        selector: `ref=${match[2]}${match[3] ?? ""}`,
      }
    : null;
}

// Whether a locator starts with a ref: ref=e3 or ref=f2e7, or the bare e3
// or f2e7 the snapshot prints, alone or before >>. An element named e3 is
// legal HTML but no real page's; css=e3 selects one by its tag.
export function startsWithRef(selector) {
  return (
    typeof selector === "string" &&
    /^\s*(?:ref=|(?:f\d+)?e\d+(?:\s+>>\s|\s*$))/.test(selector)
  );
}

// Frame keys for one session, stable for a frame while it exists. Each
// frame carries its own next ref, as the session does for the top page.
export class FrameKeys {
  constructor() {
    this.byKey = new Map();
    this.byId = new Map();
    this.next = 1;
  }

  keyFor(id, frame) {
    let key = this.byId.get(id);
    if (!key) {
      key = `f${this.next++}`;
      this.byId.set(id, key);
    }
    this.byKey.set(key, { ...(this.byKey.get(key) ?? {}), ...frame, id, key });
    return key;
  }

  get(key) {
    return this.byKey.get(key) ?? null;
  }
}

export function unknownFrame(frameKey, selector) {
  return {
    found: false,
    selector,
    error: `Unknown frame ${frameKey}: frame refs come from get_snapshot, and the frame may have gone; call get_snapshot again`,
  };
}

// A result from a frame names the selector the tool was given, with its
// frame, rather than the frame's own ref.
export function restoreFrameSelector(result, route, selector) {
  return result &&
    typeof result === "object" &&
    result.selector === route.selector
    ? { ...result, selector }
    : result;
}

// A change report from a frame, with its refs carrying the frame's key.
export function prefixFrameReport(report, frameKey) {
  if (!report || typeof report !== "object") {
    return report;
  }
  const prefix = (line) => line.replace(/^e(\d+)/, `${frameKey}e$1`);
  const lists = Object.fromEntries(
    ["added", "removed", "updated"]
      .filter((key) => report[key]?.lines)
      .map((key) => [
        key,
        { ...report[key], lines: report[key].lines.map(prefix) },
      ]),
  );
  return {
    ...report,
    ...lists,
    ...(Array.isArray(report.nodes) ? { nodes: report.nodes.map(prefix) } : {}),
  };
}

// Moves the points a page action in a frame reports into the top page's
// viewport.
export function shiftFramePoints(result, offset) {
  if (!result || typeof result !== "object" || !offset) {
    return result;
  }
  const shifted = { ...result };
  if (result.point) {
    shifted.point = {
      x: result.point.x + offset.x,
      y: result.point.y + offset.y,
    };
  }
  if (Array.isArray(result.elements)) {
    const tenth = (value) => Math.round(value * 10) / 10;
    shifted.elements = result.elements.map((element) =>
      element?.box
        ? {
            ...element,
            box: {
              ...element.box,
              x: tenth(element.box.x + offset.x),
              y: tenth(element.box.y + offset.y),
            },
          }
        : element,
    );
  }
  if (result.node?.box) {
    const box = result.node.box;
    shifted.node = {
      ...result.node,
      box: {
        ...box,
        x: box.x + offset.x,
        y: box.y + offset.y,
        left: box.left + offset.x,
        right: box.right + offset.x,
        top: box.top + offset.y,
        bottom: box.bottom + offset.y,
      },
    };
  }
  return shifted;
}

// A frame's snapshot lines, after a header naming the frame, with refs
// carrying the frame's key.
export function frameSnapshotLines(frameKey, frame, result) {
  const header =
    `${frameKey} frame ${JSON.stringify(result.title ?? "")} ${result.url ?? frame.url ?? ""}`.trim();
  const lines = (result.nodes ?? []).map((line) =>
    line.replace(/^e(\d+)/, `${frameKey}e$1`),
  );
  if (result.more > 0) {
    lines.push(`(${result.more} more nodes in ${frameKey})`);
  }
  return [header, ...lines];
}

// Adds the frames' snapshots to the top page's: each frame with nodes gets
// a header and its lines. A frame's refs number on from its own last
// snapshot, as the top page's do. Frames without a box are left out.
export async function addFrameSnapshots({
  result,
  frames,
  frameKeys,
  runInFrame,
  options,
}) {
  if (!result?.found || !Array.isArray(result.nodes)) {
    return result;
  }
  const nodes = [...result.nodes];
  let shown = 0;
  for (const frame of frames) {
    if (shown >= MAX_SNAPSHOT_FRAMES) {
      break;
    }
    const key = frameKeys.keyFor(frame.id, frame);
    const entry = frameKeys.get(key);
    let snapshot;
    try {
      snapshot = await runInFrame(
        key,
        {
          action: "snapshot",
          limit: options.limit,
          headings: options.headings,
          refStart: entry.refStart ?? 1,
        },
        { scroll: false },
      );
    } catch {
      continue;
    }
    if (!snapshot?.found) {
      continue;
    }
    snapshot = takeNextRef(entry, snapshot);
    if (snapshot.nodes.length === 0) {
      continue;
    }
    nodes.push(...frameSnapshotLines(key, frame, snapshot));
    shown += 1;
  }
  return { ...result, nodes };
}

// A snapshot of one element inside a frame, named by a frame ref.
export async function frameElementSnapshot({
  route,
  frameKeys,
  runInFrame,
  options,
}) {
  const entry = frameKeys.get(route.frameKey);
  if (!entry) {
    return unknownFrame(route.frameKey, options.selector);
  }
  const snapshot = await runInFrame(route.frameKey, {
    action: "snapshot",
    selector: route.selector,
    limit: options.limit,
    headings: options.headings,
    refStart: entry.refStart ?? 1,
  });
  if (!snapshot?.found) {
    return snapshot;
  }
  const { nodes, more, ...rest } = takeNextRef(entry, snapshot);
  return {
    ...rest,
    nodes: nodes.map((line) => line.replace(/^e(\d+)/, `${route.frameKey}e$1`)),
    more,
  };
}

// query_elements inside a frame, for a locator that starts with a frame
// ref: the elements' refs carry the frame's key, and their boxes are in the
// top page's viewport. The frame is not scrolled into view.
export async function frameElementQuery({
  route,
  frameKeys,
  runInFrame,
  options,
}) {
  const entry = frameKeys.get(route.frameKey);
  if (!entry) {
    return unknownFrame(route.frameKey, options.selector);
  }
  const result = await runInFrame(
    route.frameKey,
    {
      action: "query",
      ...options,
      selector: route.selector,
      refStart: entry.refStart ?? 1,
    },
    { scroll: false },
  );
  if (!Array.isArray(result?.elements)) {
    return restoreFrameSelector(result, route, options.selector);
  }
  const { elements, ...rest } = takeNextRef(entry, result);
  return {
    ...rest,
    selector: options.selector,
    elements: elements.map((element) => ({
      ...element,
      ref: `${route.frameKey}${element.ref}`,
    })),
  };
}

// The scope a delivery probe was armed in: the frame of a frame ref, else
// the top document. Passed as the probe's selector, so it is read there.
export function probeScope(target) {
  return typeof target === "string" && parseFrameRef(target)
    ? { selector: target }
    : {};
}

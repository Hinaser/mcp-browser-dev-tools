import path from "node:path";

import { parseToolSet } from "./tool-sets.mjs";

export const DEFAULT_CDP_BASE_URL = "http://127.0.0.1:9222";
export const DEFAULT_FIREFOX_BIDI_WS_URL = "ws://127.0.0.1:9222";
export const DEFAULT_EVENT_BUFFER_SIZE = 200;
export const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
export const DEFAULT_BROWSER_FAMILY = "auto";
export const DEFAULT_LOG_LEVEL = "error";
export const CDP_BROWSER_FAMILIES = ["chromium", "edge"];

export function isLoopbackHost(value) {
  return ["127.0.0.1", "localhost", "::1", "[::1]"].includes(value);
}

// A file:// page shows any local file the browser can read, which would get
// around upload_file's folder limit, so pages are not opened from file://
// unless MCP_BROWSER_ALLOW_FILE_URLS=1, including inside the schemes that
// wrap another URL: view-source:, Firefox's jar: (files in a local archive),
// blob: and filesystem:, and Firefox's about:reader?url=. Like Playwright
// MCP's default, this keeps an agent from wandering off; it is not a
// sandbox.
const WRAPPING_PROTOCOLS = new Set([
  "view-source:",
  "jar:",
  "blob:",
  "filesystem:",
]);

const MAX_URL_WRAPPERS = 4;

// The page a reader URL names in its url parameter. Named twice, which one
// the browser shows is its own business, so that is refused; not named, the
// empty string fails as any unreadable URL does.
function readerPage(parsed) {
  const pages = parsed.searchParams.getAll("url");
  if (pages.length > 1) {
    throw new Error("url names more than one page for the reader to show");
  }
  return pages[0] ?? "";
}

// The URL inside its wrappers, parsed. Throws for a string that is not an
// absolute URL at any layer, and for more layers than are ever needed: what
// cannot be read is not passed on to the browser, which reads more than
// this does (a path such as \\host\share\page.html becomes a file URL
// there).
export function innermostPageUrl(url) {
  let current = url;
  for (let depth = 0; depth <= MAX_URL_WRAPPERS; depth += 1) {
    let parsed;
    try {
      parsed = new URL(current);
    } catch {
      throw new Error(
        "url must be an absolute URL that starts with its scheme, such as https://example.com or about:blank",
      );
    }
    // A blob made by a page with no origin of its own, such as a data: page
    // or a sandboxed frame, is blob:null/<id>: nothing is wrapped in it.
    if (parsed.protocol === "blob:" && /^null\//i.test(parsed.pathname)) {
      return parsed;
    }
    if (WRAPPING_PROTOCOLS.has(parsed.protocol)) {
      current = parsed.href.slice(parsed.protocol.length);
    } else if (
      parsed.protocol === "about:" &&
      // Firefox takes the page's name in any case.
      parsed.pathname.toLowerCase() === "reader" &&
      parsed.searchParams.has("url")
    ) {
      current = readerPage(parsed);
    } else if (parsed.protocol === "read:") {
      // Edge's reader, in its two forms. In read://https_example.com/?url=
      // the page is the url parameter. In read:<page> it is everything
      // after the scheme, and a url parameter there belongs to the page.
      current = parsed.href.startsWith("read://")
        ? readerPage(parsed)
        : parsed.href.slice(parsed.protocol.length);
    } else {
      return parsed;
    }
  }
  throw new Error(
    `url wraps another URL more than ${MAX_URL_WRAPPERS} times; open the page itself`,
  );
}

// A one-letter scheme is a Windows drive, as in C:\page.html: a local file
// by another spelling. So are ile: and le:, which Firefox takes for a
// mistyped file: and corrects.
export function isLocalFileProtocol(protocol) {
  return (
    ["file:", "ile:", "le:"].includes(protocol) || /^[a-z]:$/.test(protocol)
  );
}

// Checks a URL the server is asked to open, or the URL of a tab it is asked
// to attach to. A tab with no URL yet is let through.
export function assertPageUrlAllowed(url, config) {
  if (typeof url !== "string" || url === "") {
    return;
  }
  const { protocol } = innermostPageUrl(url);
  // Navigating to one runs its script in the page, with evaluate_js turned
  // off too.
  if (protocol === "javascript:") {
    throw new Error(
      "javascript: URLs are not opened; evaluate_js runs script in the page",
    );
  }
  if (!config?.allowFileUrls && isLocalFileProtocol(protocol)) {
    throw new Error(
      "file:// URLs are not opened unless MCP_BROWSER_ALLOW_FILE_URLS=1",
    );
  }
}

function allowsRemoteEndpoints(env = process.env) {
  return (
    isTruthyFlag(env.MCP_BROWSER_ALLOW_REMOTE_ENDPOINTS) ||
    isTruthyFlag(env.MCP_BROWSER_ALLOW_REMOTE_CDP)
  );
}

export function parsePositiveInteger(value, fallback) {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (!/^\d+$/.test(normalized)) {
    return fallback;
  }

  const parsed = Number.parseInt(normalized, 10);
  return parsed > 0 ? parsed : fallback;
}

export function normalizeBaseUrl(value) {
  const baseUrl = (value || DEFAULT_CDP_BASE_URL).trim();
  // The address of a browser's own WebSocket is dialled as it is given:
  // its path and its token are the browser's to read, to the last
  // character.
  if (/^wss?:/i.test(baseUrl)) {
    return baseUrl;
  }
  return baseUrl.replace(/\/+$/, "");
}

export function normalizeWebSocketUrl(value) {
  const websocketUrl = (value || DEFAULT_FIREFOX_BIDI_WS_URL).trim();
  return websocketUrl.replace(/\/+$/, "");
}

export function isTruthyFlag(value) {
  return value === "1" || value === "true";
}

export function isFalsyFlag(value) {
  return value === "0" || value === "false";
}

// An error about an endpoint setting whose message is fixed text: it
// quotes no value, so a command may say it where it says little else.
export class EndpointSettingError extends Error {}

// What a CDP_BASE_URL of another kind is told. It names no address: an
// endpoint may hold a secret, and this goes to the logs. It is not said
// when the settings are read: "open" with a port of its own, the WSL
// relay and a check of a steps file never ask that address, and with
// "auto" a Firefox may answer. It is said where the address is asked.
export const CDP_BASE_URL_SCHEME_MESSAGE =
  "CDP_BASE_URL must be the http:// or https:// address of a debugging port, where /json/version answers, or the ws:// or wss:// address of a browser's own WebSocket";

export function isHttpUrl(value) {
  try {
    const { protocol } = new URL(value);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

// The address of a browser's own WebSocket, which CDP_BASE_URL may be in
// place of the address of a debugging port.
export function isWebSocketUrl(value) {
  try {
    const { protocol } = new URL(value);
    return protocol === "ws:" || protocol === "wss:";
  } catch {
    return false;
  }
}

// An endpoint as it may be shown. The address of a browser's WebSocket is
// shown without its path and query: a hosted browser's holds a token, and
// a local one's holds the id that lets a program connect.
// A debugging port's address is shown as it is set. Anything else is not
// an address the setting takes, and may be a WebSocket's that was
// mistyped, token and all: it is not shown.
export const ENDPOINT_NOT_SHOWN =
  "(not shown: not an address CDP_BASE_URL takes)";

export function endpointForDisplay(value) {
  if (isHttpUrl(value)) {
    return value;
  }
  if (!isWebSocketUrl(value)) {
    return ENDPOINT_NOT_SHOWN;
  }
  const { protocol, host } = new URL(value);
  return `${protocol}//${host}`;
}

// Whether CDP_BASE_URL is an address a Chromium browser can be reached
// by: a debugging port's, or a browser's own WebSocket's.
export function isCdpEndpointUrl(value) {
  return isHttpUrl(value) || isWebSocketUrl(value);
}

export function isLoopbackOrigin(value) {
  const url = new URL(value);
  return isLoopbackHost(url.hostname);
}

export function parseBrowserFamily(value) {
  const normalized = value?.trim().toLowerCase();
  if (
    normalized === "firefox" ||
    normalized === "chromium" ||
    normalized === "edge" ||
    normalized === "auto"
  ) {
    return normalized;
  }

  return DEFAULT_BROWSER_FAMILY;
}

export function parseLogLevel(value) {
  const normalized = value?.trim().toLowerCase();
  if (
    normalized === "error" ||
    normalized === "warn" ||
    normalized === "info" ||
    normalized === "debug"
  ) {
    return normalized;
  }

  return DEFAULT_LOG_LEVEL;
}

export function loadLoggingConfig(env = process.env) {
  return {
    logLevel: parseLogLevel(env.MCP_BROWSER_LOG_LEVEL),
    debugStdio: isTruthyFlag(env.MCP_BROWSER_DEBUG_STDIO),
    logFile: env.MCP_BROWSER_LOG_FILE?.trim() || null,
  };
}

export function loadConfig(env = process.env) {
  const browserFamily = parseBrowserFamily(env.MCP_BROWSER_FAMILY);
  const allowRemoteEndpoints = allowsRemoteEndpoints(env);
  const cdpBaseUrl = normalizeBaseUrl(env.CDP_BASE_URL);
  const firefoxBidiWsUrl = normalizeWebSocketUrl(env.FIREFOX_BIDI_WS_URL);
  const logging = loadLoggingConfig(env);
  const endpointsToValidate =
    browserFamily === "firefox"
      ? [["FIREFOX_BIDI_WS_URL", firefoxBidiWsUrl]]
      : browserFamily === "auto"
        ? [
            ["CDP_BASE_URL", cdpBaseUrl],
            ["FIREFOX_BIDI_WS_URL", firefoxBidiWsUrl],
          ]
        : [["CDP_BASE_URL", cdpBaseUrl]];

  if (!allowRemoteEndpoints) {
    for (const [name, endpoint] of endpointsToValidate) {
      if (!isLoopbackOrigin(endpoint)) {
        throw new EndpointSettingError(
          `${name} must point to a loopback host unless MCP_BROWSER_ALLOW_REMOTE_ENDPOINTS=1`,
        );
      }
    }
  }

  return {
    browserFamily,
    cdpBaseUrl,
    firefoxBidiWsUrl,
    allowRemoteEndpoints,
    allowRemoteCdp: allowRemoteEndpoints,
    enableEvaluate: !isFalsyFlag(env.MCP_BROWSER_ENABLE_EVAL),
    enableUnsafeLaunchArgs: isTruthyFlag(
      env.MCP_BROWSER_ENABLE_UNSAFE_LAUNCH_ARGS,
    ),
    allowFileUrls: isTruthyFlag(env.MCP_BROWSER_ALLOW_FILE_URLS),
    // A watch may click and type on its own tab with no call in flight.
    // "attached" also lets a watch act on a tab the caller attached; the
    // values that turned reactions on before keep meaning a tab of the
    // watch's own only.
    enableWatchReactions:
      isTruthyFlag(env.MCP_BROWSER_ENABLE_WATCH_REACTIONS) ||
      env.MCP_BROWSER_ENABLE_WATCH_REACTIONS === "attached",
    enableAttachedWatchReactions:
      env.MCP_BROWSER_ENABLE_WATCH_REACTIONS === "attached",
    eventBufferSize: parsePositiveInteger(
      env.MCP_BROWSER_EVENT_BUFFER_SIZE,
      DEFAULT_EVENT_BUFFER_SIZE,
    ),
    logLevel: logging.logLevel,
    debugStdio: logging.debugStdio,
    logFile: logging.logFile,
    tools: parseToolSet(env.MCP_BROWSER_TOOLS),
    userDataDir: env.MCP_BROWSER_USER_DATA_DIR?.trim() || null,
    uploadDirs: (env.MCP_BROWSER_UPLOAD_DIRS ?? "")
      .split(path.delimiter)
      .map((dir) => dir.trim())
      .filter(Boolean),
    outputDirs: (env.MCP_BROWSER_OUTPUT_DIRS ?? "")
      .split(path.delimiter)
      .map((dir) => dir.trim())
      .filter(Boolean),
    timingLogFile: env.MCP_BROWSER_TIMING_LOG?.trim() || null,
    ffmpegPath: env.MCP_BROWSER_FFMPEG?.trim() || null,
    protocolVersion:
      env.MCP_PROTOCOL_VERSION?.trim() || DEFAULT_PROTOCOL_VERSION,
  };
}

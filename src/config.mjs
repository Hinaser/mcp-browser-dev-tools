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
// unless MCP_BROWSER_ALLOW_FILE_URLS=1, including inside view-source: and
// Firefox's jar: (files in a local archive). Like
// Playwright MCP's default, this keeps an agent from wandering off; it is
// not a sandbox.
const WRAPPING_PROTOCOLS = new Set(["view-source:", "jar:"]);

export function assertPageUrlAllowed(url, config) {
  if (typeof url !== "string") {
    return;
  }
  let current = url;
  for (let depth = 0; depth < 4; depth += 1) {
    let parsed;
    try {
      parsed = new URL(current);
    } catch {
      return;
    }
    if (WRAPPING_PROTOCOLS.has(parsed.protocol)) {
      current = parsed.href.slice(parsed.protocol.length);
      continue;
    }
    // Navigating to one runs its script in the page, with evaluate_js
    // turned off too.
    if (parsed.protocol === "javascript:") {
      throw new Error(
        "javascript: URLs are not opened; evaluate_js runs script in the page",
      );
    }
    // A one-letter scheme is a Windows drive, as in C:\\page.html: a local
    // file by another spelling.
    if (
      !config?.allowFileUrls &&
      (parsed.protocol === "file:" || /^[a-z]:$/.test(parsed.protocol))
    ) {
      throw new Error(
        "file:// URLs are not opened unless MCP_BROWSER_ALLOW_FILE_URLS=1",
      );
    }
    return;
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
        throw new Error(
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
    timingLogFile: env.MCP_BROWSER_TIMING_LOG?.trim() || null,
    ffmpegPath: env.MCP_BROWSER_FFMPEG?.trim() || null,
    protocolVersion:
      env.MCP_PROTOCOL_VERSION?.trim() || DEFAULT_PROTOCOL_VERSION,
  };
}

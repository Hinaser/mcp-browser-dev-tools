import test from "node:test";

import { TOOL_GROUPS } from "./tool-sets.mjs";
import assert from "node:assert/strict";

import {
  assertPageUrlAllowed,
  CDP_BASE_URL_SCHEME_MESSAGE,
  DEFAULT_BROWSER_FAMILY,
  DEFAULT_CDP_BASE_URL,
  DEFAULT_EVENT_BUFFER_SIZE,
  DEFAULT_FIREFOX_BIDI_WS_URL,
  DEFAULT_LOG_LEVEL,
  endpointForDisplay,
  EndpointSettingError,
  isCdpEndpointUrl,
  isHttpUrl,
  isLoopbackHost,
  isLoopbackOrigin,
  isWebSocketUrl,
  loadConfig,
  loadLoggingConfig,
  normalizeWebSocketUrl,
  parseBrowserFamily,
  parseLogLevel,
  normalizeBaseUrl,
  parsePositiveInteger,
} from "./config.mjs";

test("parsePositiveInteger rejects invalid values", () => {
  assert.equal(parsePositiveInteger(undefined, 9), 9);
  assert.equal(parsePositiveInteger("", 9), 9);
  assert.equal(parsePositiveInteger("abc", 9), 9);
  assert.equal(parsePositiveInteger("0", 9), 9);
  assert.equal(parsePositiveInteger("-1", 9), 9);
  assert.equal(parsePositiveInteger("16", 9), 16);
});

test("normalizeBaseUrl trims trailing slashes", () => {
  assert.equal(
    normalizeBaseUrl("http://127.0.0.1:9222/"),
    DEFAULT_CDP_BASE_URL,
  );
});

test("normalizeWebSocketUrl trims trailing slashes", () => {
  assert.equal(
    normalizeWebSocketUrl("ws://127.0.0.1:9222/"),
    DEFAULT_FIREFOX_BIDI_WS_URL,
  );
});

test("isLoopbackOrigin accepts loopback hosts only", () => {
  assert.equal(isLoopbackOrigin("http://127.0.0.1:9222"), true);
  assert.equal(isLoopbackOrigin("http://localhost:9222"), true);
  assert.equal(isLoopbackOrigin("ws://localhost:9222"), true);
  assert.equal(isLoopbackOrigin("ws://[::1]:9222"), true);
  assert.equal(isLoopbackOrigin("http://192.0.2.10:9222"), false);
});

test("assertPageUrlAllowed refuses file URLs unless they are allowed", () => {
  for (const url of [
    "file:///etc/passwd",
    "FILE:///etc/passwd",
    " file:///etc/passwd",
    "fi\tle:///etc/passwd",
    "view-source:file:///etc/passwd",
    "view-source:view-source:file:///etc/passwd",
    "jar:file:///tmp/example.jar!/index.html",
    "view-source:jar:file:///tmp/example.jar!/index.html",
  ]) {
    assert.throws(
      () => assertPageUrlAllowed(url, loadConfig({})),
      /MCP_BROWSER_ALLOW_FILE_URLS=1/,
      url,
    );
    assert.doesNotThrow(() =>
      assertPageUrlAllowed(
        url,
        loadConfig({ MCP_BROWSER_ALLOW_FILE_URLS: "1" }),
      ),
    );
  }
  for (const url of [
    "https://example.com",
    "about:blank",
    "data:text/html,<p>hi</p>",
    "view-source:https://example.com",
    "chrome://version",
  ]) {
    assert.doesNotThrow(() => assertPageUrlAllowed(url, loadConfig({})), url);
  }
});

test("assertPageUrlAllowed treats a Windows drive path as a local file", () => {
  for (const url of ["C:\\Users\\me\\page.html", "c:/Users/me/page.html"]) {
    assert.throws(
      () => assertPageUrlAllowed(url, loadConfig({})),
      /MCP_BROWSER_ALLOW_FILE_URLS=1/,
      url,
    );
    assert.doesNotThrow(() =>
      assertPageUrlAllowed(
        url,
        loadConfig({ MCP_BROWSER_ALLOW_FILE_URLS: "1" }),
      ),
    );
  }
});

test("assertPageUrlAllowed never opens a javascript: URL", () => {
  for (const url of [
    "javascript:void(document.title='ran')",
    "JavaScript:alert(1)",
    " javascript:alert(1)",
    "java\tscript:alert(1)",
    "view-source:javascript:alert(1)",
  ]) {
    for (const env of [{}, { MCP_BROWSER_ALLOW_FILE_URLS: "1" }]) {
      assert.throws(
        () => assertPageUrlAllowed(url, loadConfig(env)),
        /javascript: URLs are not opened/,
        url,
      );
    }
  }
});

test("assertPageUrlAllowed refuses what it cannot read as an absolute URL", () => {
  // The browser reads more than a URL parser does: these become file URLs
  // there.
  for (const url of [
    "C|/Users/me/page.html",
    "\\\\host\\share\\page.html",
    "\\\\?\\C:\\page.html",
    "//localhost/c$/page.html",
    "/etc/passwd",
    "example.com",
    "view-source:\\\\localhost\\c$\\page.html",
  ]) {
    for (const env of [{}, { MCP_BROWSER_ALLOW_FILE_URLS: "1" }]) {
      assert.throws(
        () => assertPageUrlAllowed(url, loadConfig(env)),
        /must be an absolute URL/,
        url,
      );
    }
  }
  // A tab that has no URL yet can still be attached to.
  assert.doesNotThrow(() => assertPageUrlAllowed("", loadConfig({})));
  assert.doesNotThrow(() => assertPageUrlAllowed(undefined, loadConfig({})));
});

test("assertPageUrlAllowed looks inside every wrapper and gives up past four", () => {
  const wrap = (times, url) => "view-source:".repeat(times) + url;
  assert.throws(
    () => assertPageUrlAllowed(wrap(4, "file:///etc/passwd"), loadConfig({})),
    /MCP_BROWSER_ALLOW_FILE_URLS=1/,
  );
  assert.throws(
    () => assertPageUrlAllowed(wrap(4, "javascript:alert(1)"), loadConfig({})),
    /javascript: URLs are not opened/,
  );
  assert.throws(
    () =>
      assertPageUrlAllowed(
        "about:Reader?url=javascript:alert(1)",
        loadConfig({}),
      ),
    /javascript: URLs are not opened/,
  );
  assert.throws(
    () =>
      assertPageUrlAllowed(
        "read:javascript:alert(1)?url=https://example.com",
        loadConfig({}),
      ),
    /javascript: URLs are not opened/,
  );
  // A reader URL that names two pages: which one is shown is the browser's
  // choice, so neither is opened.
  for (const url of [
    "about:reader?url=https%3A%2F%2Fexample.com&url=file%3A%2F%2F%2Fetc%2Fpasswd",
    "read://https_example.com/?url=https%3A%2F%2Fexample.com&url=file%3A%2F%2F%2Fetc%2Fpasswd",
  ]) {
    assert.throws(
      () => assertPageUrlAllowed(url, loadConfig({})),
      /names more than one page/,
      url,
    );
  }
  // Edge's reader with no page named.
  assert.throws(
    () => assertPageUrlAllowed("read://https_example.com/", loadConfig({})),
    /must be an absolute URL/,
  );
  for (const inner of ["file:///etc/passwd", "https://example.com"]) {
    assert.throws(
      () => assertPageUrlAllowed(wrap(5, inner), loadConfig({})),
      /wraps another URL more than 4 times/,
      inner,
    );
  }
  for (const url of [
    "blob:file:///tmp/1b2c",
    "filesystem:file:///temporary/page.html",
    "about:reader?url=file%3A%2F%2F%2Fetc%2Fpasswd",
    "about:reader?url=view-source:file:///etc/passwd",
    "about:READER?url=file:///etc/passwd",
    // Firefox corrects these to file: on its command line.
    "ile:///etc/passwd",
    "le:///etc/passwd",
    "view-source:ile:///etc/passwd",
    // Edge's reader.
    "read:file:///etc/passwd",
    // A url parameter of the page itself does not stand in for the page.
    "read:file:///etc/passwd?url=https://example.com",
    "view-source:read:file:///etc/passwd?url=https://example.com",
    "read://file_/?url=file%3A%2F%2F%2Fetc%2Fpasswd",
    "about:Reader?url=view-source:file:///etc/passwd",
    "jar:jar:file:///tmp/a.jar!/b.jar!/page.html",
  ]) {
    assert.throws(
      () => assertPageUrlAllowed(url, loadConfig({})),
      /MCP_BROWSER_ALLOW_FILE_URLS=1/,
      url,
    );
  }
  for (const url of [
    "blob:https://example.com/0b1c2d3e",
    "read://https_example.com/?url=https%3A%2F%2Fexample.com%2Farticle",
    "read:https://example.com/share?url=/article",
    // A blob from a page with no origin of its own wraps nothing.
    "blob:null/550e8400-e29b-41d4-a716-446655440000",
    "view-source:blob:null/550e8400-e29b-41d4-a716-446655440000",
    "about:reader?url=https%3A%2F%2Fexample.com%2Farticle",
    "about:blank",
    "about:reader",
    wrap(4, "https://example.com"),
  ]) {
    assert.doesNotThrow(() => assertPageUrlAllowed(url, loadConfig({})), url);
  }
});

test("isLoopbackHost accepts loopback hostnames only", () => {
  assert.equal(isLoopbackHost("127.0.0.1"), true);
  assert.equal(isLoopbackHost("localhost"), true);
  assert.equal(isLoopbackHost("::1"), true);
  assert.equal(isLoopbackHost("0.0.0.0"), false);
});

test("parseBrowserFamily falls back to auto", () => {
  assert.equal(parseBrowserFamily("chromium"), "chromium");
  assert.equal(parseBrowserFamily("edge"), "edge");
  assert.equal(parseBrowserFamily("firefox"), "firefox");
  assert.equal(parseBrowserFamily("auto"), "auto");
  assert.equal(parseBrowserFamily("webkit"), DEFAULT_BROWSER_FAMILY);
});

test("parseLogLevel falls back to error", () => {
  assert.equal(parseLogLevel("error"), "error");
  assert.equal(parseLogLevel("warn"), "warn");
  assert.equal(parseLogLevel("info"), "info");
  assert.equal(parseLogLevel("debug"), "debug");
  assert.equal(parseLogLevel("trace"), DEFAULT_LOG_LEVEL);
});

test("loadConfig applies defaults", () => {
  assert.deepEqual(loadConfig({}), {
    browserFamily: "auto",
    cdpBaseUrl: DEFAULT_CDP_BASE_URL,
    firefoxBidiWsUrl: DEFAULT_FIREFOX_BIDI_WS_URL,
    allowRemoteEndpoints: false,
    allowRemoteCdp: false,
    enableEvaluate: true,
    enableUnsafeLaunchArgs: false,
    enableWatchReactions: false,
    enableAttachedWatchReactions: false,
    allowFileUrls: false,
    eventBufferSize: DEFAULT_EVENT_BUFFER_SIZE,
    logLevel: DEFAULT_LOG_LEVEL,
    debugStdio: false,
    logFile: null,
    tools: new Set(TOOL_GROUPS.core),
    userDataDir: null,
    uploadDirs: [],
    outputDirs: [],
    timingLogFile: null,
    ffmpegPath: null,
    protocolVersion: "2024-11-05",
  });
});

test("MCP_BROWSER_TOOLS adds groups and tools to the core set, or enables all", () => {
  assert.equal(loadConfig({ MCP_BROWSER_TOOLS: "all" }).tools, null);
  const tools = loadConfig({ MCP_BROWSER_TOOLS: "network, drag" }).tools;
  assert.equal(tools.has("set_network"), true);
  assert.equal(tools.has("get_har"), true);
  assert.equal(tools.has("drag"), true);
  assert.equal(tools.has("click"), true);
  assert.equal(tools.has("get_cookies"), false);
  assert.throws(
    () => loadConfig({ MCP_BROWSER_TOOLS: "netwrok" }),
    /unknown group or tool: netwrok/,
  );
  assert.throws(
    () => loadConfig({ MCP_BROWSER_TOOLS: "all,netwrok" }),
    /unknown group or tool: netwrok/,
  );
});

test("loadLoggingConfig reads logger-related environment flags", () => {
  assert.deepEqual(
    loadLoggingConfig({
      MCP_BROWSER_LOG_LEVEL: "debug",
      MCP_BROWSER_DEBUG_STDIO: "1",
      MCP_BROWSER_LOG_FILE: "/tmp/broker.log",
    }),
    {
      logLevel: "debug",
      debugStdio: true,
      logFile: "/tmp/broker.log",
    },
  );
});

test("loadLoggingConfig defaults logFile to null", () => {
  assert.equal(loadLoggingConfig({}).logFile, null);
});

test("loadConfig rejects non-loopback CDP endpoints by default", () => {
  assert.throws(
    () => loadConfig({ CDP_BASE_URL: "http://192.0.2.10:9222" }),
    /loopback host/,
  );
});

test("isHttpUrl takes an http or https address and nothing else", () => {
  for (const address of [
    "http://127.0.0.1:9222",
    "https://127.0.0.1:9222",
    "HTTP://localhost:9222/",
  ]) {
    assert.equal(isHttpUrl(address), true, address);
  }
  for (const address of [
    "ws://127.0.0.1:9222/devtools/browser/0b1c",
    "wss://browser.example/devtools/browser/0b1c?token=s3cret",
    "data:text/plain,x",
    "not an address",
    "",
  ]) {
    assert.equal(isHttpUrl(address), false, address);
  }
  // Whether a debugging port answers there is another matter.
  assert.equal(isHttpUrl("https://example.org/orders"), true);
});

test("CDP_BASE_URL may be a debugging port's address or a browser's WebSocket's, and nothing else", () => {
  for (const address of [
    "ws://127.0.0.1:9222/devtools/browser",
    "WSS://browser.example/devtools/browser/0b1c?token=s3cret",
  ]) {
    assert.equal(isWebSocketUrl(address), true, address);
    assert.equal(isCdpEndpointUrl(address), true, address);
  }
  for (const address of ["http://127.0.0.1:9222", "https://127.0.0.1:9222"]) {
    assert.equal(isWebSocketUrl(address), false, address);
    assert.equal(isCdpEndpointUrl(address), true, address);
  }
  for (const address of [
    "ftp://127.0.0.1:9222",
    "data:text/plain,x",
    "127.0.0.1:9222",
    "not an address",
    "",
    undefined,
  ]) {
    assert.equal(isWebSocketUrl(address), false, String(address));
    assert.equal(isCdpEndpointUrl(address), false, String(address));
  }
  // The message says which kinds of address are wanted, and names none.
  assert.equal(
    CDP_BASE_URL_SCHEME_MESSAGE,
    "CDP_BASE_URL must be the http:// or https:// address of a debugging port, where /json/version answers, or the ws:// or wss:// address of a browser's own WebSocket",
  );
});

test("a browser's WebSocket address is shown without its path and query", () => {
  assert.equal(
    endpointForDisplay(
      "wss://user:pw@browser.example:8443/devtools/browser/0b1c?token=s3cret#x",
    ),
    "wss://browser.example:8443",
  );
  assert.equal(
    endpointForDisplay("ws://127.0.0.1:9222/devtools/browser"),
    "ws://127.0.0.1:9222",
  );
  // A debugging port's address is shown as it is set, as before.
  assert.equal(
    endpointForDisplay("http://127.0.0.1:9222"),
    "http://127.0.0.1:9222",
  );
  // What is neither is not shown: it may be a WebSocket's address that
  // was mistyped, with its token.
  for (const address of [
    "wss://browser.example:bad/?token=s3cret",
    "browser.example/devtools/browser/0b1c?token=s3cret",
    "ftp://browser.example/?token=s3cret",
    "",
    undefined,
  ]) {
    assert.equal(
      endpointForDisplay(address),
      "(not shown: not an address CDP_BASE_URL takes)",
      String(address),
    );
  }
});

test("a WebSocket CDP_BASE_URL is kept to its last character; a debugging port's loses its closing slashes", () => {
  for (const address of [
    "wss://browser.example/connect/",
    "wss://browser.example/devtools/browser/0b1c?token=abc/",
    "WS://127.0.0.1:9222/devtools/browser/",
  ]) {
    assert.equal(
      loadConfig({
        CDP_BASE_URL: ` ${address} `,
        MCP_BROWSER_ALLOW_REMOTE_ENDPOINTS: "1",
      }).cdpBaseUrl,
      address,
    );
  }
  assert.equal(
    loadConfig({ CDP_BASE_URL: "http://127.0.0.1:9333//" }).cdpBaseUrl,
    "http://127.0.0.1:9333",
  );
});

test("loadConfig reads a WebSocket CDP_BASE_URL as it reads any other, and holds one on another machine to the same rule", () => {
  assert.throws(
    () =>
      loadConfig({
        CDP_BASE_URL:
          "wss://browser.example/devtools/browser/0b1c?token=s3cret",
      }),
    (error) =>
      error instanceof EndpointSettingError &&
      /^CDP_BASE_URL must point to a loopback host unless MCP_BROWSER_ALLOW_REMOTE_ENDPOINTS=1$/.test(
        error.message,
      ),
  );
  assert.equal(
    loadConfig({
      CDP_BASE_URL: "wss://browser.example/devtools/browser/0b1c?token=s3cret",
      MCP_BROWSER_ALLOW_REMOTE_ENDPOINTS: "1",
    }).cdpBaseUrl,
    "wss://browser.example/devtools/browser/0b1c?token=s3cret",
  );
  const endpoint = "ws://127.0.0.1:9222";
  for (const family of ["", "chromium", "edge", "firefox"]) {
    assert.equal(
      loadConfig({ MCP_BROWSER_FAMILY: family, CDP_BASE_URL: endpoint })
        .cdpBaseUrl,
      endpoint,
    );
  }
});

test("what loadConfig says of an endpoint on another machine is marked as fixed text", () => {
  assert.throws(
    () => loadConfig({ CDP_BASE_URL: "http://192.0.2.10:9222/?token=s3cret" }),
    (error) =>
      error instanceof EndpointSettingError &&
      !error.message.includes("s3cret"),
  );
  assert.throws(
    () => loadConfig({ MCP_BROWSER_TOOLS: "no-such-set" }),
    (error) => !(error instanceof EndpointSettingError),
  );
});

test("loadConfig allows non-loopback CDP endpoints when explicitly enabled", () => {
  const config = loadConfig({
    CDP_BASE_URL: "http://192.0.2.10:9222",
    MCP_BROWSER_ALLOW_REMOTE_ENDPOINTS: "1",
    MCP_BROWSER_ENABLE_EVAL: "true",
  });

  assert.equal(config.cdpBaseUrl, "http://192.0.2.10:9222");
  assert.equal(config.allowRemoteEndpoints, true);
  assert.equal(config.allowRemoteCdp, true);
  assert.equal(config.enableEvaluate, true);
});

test("loadConfig turns evaluate_js off only for 0 or false", () => {
  assert.equal(
    loadConfig({ MCP_BROWSER_ENABLE_EVAL: "0" }).enableEvaluate,
    false,
  );
  assert.equal(
    loadConfig({ MCP_BROWSER_ENABLE_EVAL: "false" }).enableEvaluate,
    false,
  );
  assert.equal(
    loadConfig({ MCP_BROWSER_ENABLE_EVAL: "1" }).enableEvaluate,
    true,
  );
});

test("loadConfig reads the unsafe launch args gate", () => {
  const config = loadConfig({
    MCP_BROWSER_ENABLE_UNSAFE_LAUNCH_ARGS: "1",
  });

  assert.equal(config.enableUnsafeLaunchArgs, true);
});

test("loadConfig rejects non-loopback Firefox BiDi endpoints by default", () => {
  assert.throws(
    () =>
      loadConfig({
        MCP_BROWSER_FAMILY: "firefox",
        FIREFOX_BIDI_WS_URL: "ws://192.0.2.10:9222",
      }),
    /loopback host/,
  );
});

test("loadConfig accepts Firefox BiDi endpoints when explicitly enabled", () => {
  const config = loadConfig({
    MCP_BROWSER_FAMILY: "firefox",
    FIREFOX_BIDI_WS_URL: "ws://192.0.2.10:9222",
    MCP_BROWSER_ALLOW_REMOTE_ENDPOINTS: "1",
  });

  assert.equal(config.browserFamily, "firefox");
  assert.equal(config.firefoxBidiWsUrl, "ws://192.0.2.10:9222");
  assert.equal(config.allowRemoteEndpoints, true);
  assert.equal(config.allowRemoteCdp, true);
});

test("loadConfig accepts auto mode and keeps both endpoints", () => {
  const config = loadConfig({
    MCP_BROWSER_FAMILY: "auto",
    CDP_BASE_URL: "http://127.0.0.1:9222",
    FIREFOX_BIDI_WS_URL: "ws://127.0.0.1:9333",
  });

  assert.equal(config.browserFamily, "auto");
  assert.equal(config.cdpBaseUrl, "http://127.0.0.1:9222");
  assert.equal(config.firefoxBidiWsUrl, "ws://127.0.0.1:9333");
});

test("loadConfig validates both endpoints in auto mode", () => {
  assert.throws(
    () =>
      loadConfig({
        MCP_BROWSER_FAMILY: "auto",
        CDP_BASE_URL: "http://192.0.2.10:9222",
      }),
    /CDP_BASE_URL must point to a loopback host/,
  );

  assert.throws(
    () =>
      loadConfig({
        MCP_BROWSER_FAMILY: "auto",
        FIREFOX_BIDI_WS_URL: "ws://192.0.2.11:9222",
      }),
    /FIREFOX_BIDI_WS_URL must point to a loopback host/,
  );
});

test("loadConfig still accepts the legacy remote endpoint flag", () => {
  const config = loadConfig({
    CDP_BASE_URL: "http://192.0.2.10:9222",
    MCP_BROWSER_ALLOW_REMOTE_CDP: "1",
  });

  assert.equal(config.allowRemoteEndpoints, true);
  assert.equal(config.allowRemoteCdp, true);
});

test("loadConfig reads the default browser profile from MCP_BROWSER_USER_DATA_DIR", () => {
  assert.equal(
    loadConfig({ MCP_BROWSER_USER_DATA_DIR: " ~/chrome-debug-profile " })
      .userDataDir,
    "~/chrome-debug-profile",
  );
  assert.equal(
    loadConfig({ MCP_BROWSER_USER_DATA_DIR: " " }).userDataDir,
    null,
  );
});

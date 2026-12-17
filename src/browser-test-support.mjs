// Where a browser test finds its Chrome, as CDP_BASE_URL.
//
// A test's Chrome has a debugging port, and the tests reach it by that.
// With MCP_BROWSER_TEST_ENDPOINT=websocket they reach it by the address
// of the browser's own WebSocket instead, so that the same tests run over
// the one connection that such an address means (cdp-browser-link.mjs).
// That address is the browser's to give, so it is waited for: a test may
// ask before its Chrome has started. A Chrome that never gives one gets
// an address of that kind that leads nowhere, and not an exception: the
// test then fails where it first asks the browser, after it has
// registered what cleans up after it.
// An address the settings will take: a test's Chrome gives no other, and
// one that did would fail the test before it registered its cleanup.
// Text only: a list of one address reads as that address to URL, and
// the settings would throw on it.
export function usable(address) {
  if (typeof address !== "string") {
    return false;
  }
  try {
    const { protocol, hostname } = new URL(address);
    return protocol === "ws:" && hostname === "127.0.0.1";
  } catch {
    return false;
  }
}

export async function testEndpoint(port, env = process.env) {
  const base = `http://127.0.0.1:${port}`;
  if (env.MCP_BROWSER_TEST_ENDPOINT !== "websocket") {
    return base;
  }
  // A loaded CI runner has taken more than 10 s to start Chrome.
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const address = await fetch(`${base}/json/version`, {
      signal: AbortSignal.timeout(2000),
    })
      .then((response) => response.json())
      .then((version) => version.webSocketDebuggerUrl)
      .catch(() => null);
    if (usable(address)) {
      return address;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 100);
    });
  }
  return `ws://127.0.0.1:${port}/devtools/browser/none`;
}

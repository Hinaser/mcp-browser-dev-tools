import assert from "node:assert/strict";
import test from "node:test";

import { testEndpoint, usable } from "./browser-test-support.mjs";
import { loadConfig } from "./config.mjs";

test("only an address the settings take is taken from a test's Chrome", () => {
  assert.equal(usable("ws://127.0.0.1:9222/devtools/browser/abc"), true);
  for (const answer of [
    null,
    undefined,
    9222,
    {},
    // URL reads a list of one address as that address.
    ["ws://127.0.0.1:9222/devtools/browser/abc"],
    "ws://127.0.0.1:bad/",
    "wss://127.0.0.1:9222/devtools/browser/abc",
    "ws://example.test:9222/devtools/browser/abc",
    "http://127.0.0.1:9222",
    "",
  ]) {
    assert.equal(usable(answer), false, JSON.stringify(answer));
  }
});

test("a test's Chrome is reached by its debugging port unless the WebSocket is asked for", async () => {
  // Nothing is asked of the port: the address is made from it.
  const address = await testEndpoint(1, {});
  assert.equal(address, "http://127.0.0.1:1");
  assert.equal(loadConfig({ CDP_BASE_URL: address }).cdpBaseUrl, address);
});

test("the address that leads nowhere is one the settings take", () => {
  // What testEndpoint gives when a Chrome never said its own.
  const nowhere = "ws://127.0.0.1:1/devtools/browser/none";
  assert.equal(usable(nowhere), true);
  assert.equal(loadConfig({ CDP_BASE_URL: nowhere }).cdpBaseUrl, nowhere);
});

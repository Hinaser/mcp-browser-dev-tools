import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";

import { collectDoctorReport, renderDoctorReport } from "./doctor.mjs";

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

test("doctor --url reports a redirect without following it", async () => {
  let followed = false;
  const destination = createServer((request, response) => {
    followed = true;
    response.end("ok");
  });
  await listen(destination);
  const redirecting = createServer((request, response) => {
    response.writeHead(302, {
      location: `http://127.0.0.1:${destination.address().port}/`,
    });
    response.end();
  });
  await listen(redirecting);

  try {
    // Port 9 (discard) is closed on test machines, so the browser check
    // fails fast without touching a real browser.
    const report = await collectDoctorReport({
      env: {
        MCP_BROWSER_FAMILY: "chromium",
        CDP_BASE_URL: "http://127.0.0.1:9",
      },
      url: `http://127.0.0.1:${redirecting.address().port}/`,
    });
    assert.equal(report.targetUrl.reachable, true);
    assert.equal(report.targetUrl.status, 302);
    assert.equal(followed, false);
  } finally {
    await close(redirecting);
    await close(destination);
  }
});

test("doctor --url gives up on a site that never answers", async () => {
  let requests = 0;
  const silent = createServer(() => {
    requests += 1;
  });
  await listen(silent);

  try {
    const startedAt = Date.now();
    const report = await collectDoctorReport({
      env: {
        MCP_BROWSER_FAMILY: "chromium",
        CDP_BASE_URL: "http://127.0.0.1:9",
      },
      url: `http://127.0.0.1:${silent.address().port}/`,
      urlTimeoutMs: 200,
    });
    assert.equal(report.targetUrl.reachable, false);
    assert.ok(Date.now() - startedAt < 3_000);
    assert.equal(requests, 1);
  } finally {
    silent.closeAllConnections();
    await close(silent);
  }
});

test("doctor shows a browser's WebSocket address without its path and token", async () => {
  // Port 9 again: the connection fails at once, and no browser is asked.
  const report = await collectDoctorReport({
    env: {
      MCP_BROWSER_FAMILY: "chromium",
      CDP_BASE_URL: "ws://127.0.0.1:9/devtools/browser/0b1c?token=s3cret",
    },
  });

  assert.equal(report.endpoint, "ws://127.0.0.1:9");
  assert.equal(report.browserStatus.available, false);
  assert.equal(report.browserStatus.endpoint, "ws://127.0.0.1:9");
  assert.match(
    report.browserStatus.error,
    /^The browser's WebSocket did not open/,
  );
  assert.doesNotMatch(
    JSON.stringify(report) + renderDoctorReport(report),
    /0b1c|s3cret/,
  );

  const both = await collectDoctorReport({
    env: {
      MCP_BROWSER_FAMILY: "auto",
      CDP_BASE_URL: "ws://127.0.0.1:9/devtools/browser/0b1c?token=s3cret",
      FIREFOX_BIDI_WS_URL: "ws://127.0.0.1:9",
    },
  });
  assert.equal(both.endpoint.chromium, "ws://127.0.0.1:9");
  assert.doesNotMatch(
    JSON.stringify(both) + renderDoctorReport(both),
    /0b1c|s3cret/,
  );
});

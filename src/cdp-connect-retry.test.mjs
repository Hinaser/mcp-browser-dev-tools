import assert from "node:assert/strict";
import test from "node:test";

import {
  CdpSession,
  CdpSessionManager,
  connectFailed,
  noDiscoveryMessage,
} from "./cdp-client.mjs";

// On Windows a connection to a browser that is running fails now and
// then before anything was sent (refused, or not taken in time). The
// same call made again goes through, so the server makes it again.

const refused = () =>
  new TypeError("fetch failed", {
    cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9333"), {
      code: "ECONNREFUSED",
    }),
  });
const BASE = "http://127.0.0.1:9333";
const VERSION = {
  webSocketDebuggerUrl: "ws://127.0.0.1:9333/devtools/browser/b",
};

// A manager on an endpoint that has answered, whose later fetches do as
// `answers` says: each entry is a value to return or an error to throw.
function managerWith(answers) {
  const manager = new CdpSessionManager({
    browserFamily: "chromium",
    cdpBaseUrl: BASE,
    eventBufferSize: 10,
  });
  manager.connectRetryMs = [0, 0];
  manager.resolvedBaseUrl = BASE;
  manager.fetches = [];
  manager.fetchJsonAt = async (baseUrl, pathname) => {
    manager.fetches.push(pathname);
    const answer = answers.length > 1 ? answers.shift() : answers[0];
    if (answer instanceof Error) {
      throw answer;
    }
    return answer;
  };
  return manager;
}

// A WebSocket that does what `plans` says for each one made: "refuse"
// errors before it opens, "open" opens and answers a command.
function fakeSockets(t, plans) {
  const made = [];
  const Real = globalThis.WebSocket;
  class FakeSocket extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor(url) {
      super();
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      this.plan = plans.length > 1 ? plans.shift() : plans[0];
      made.push(this);
      setImmediate(() => {
        if (this.plan === "refuse") {
          this.readyState = 3;
          this.dispatchEvent(new Event("error"));
          this.dispatchEvent(new Event("close"));
          return;
        }
        this.readyState = 1;
        this.dispatchEvent(new Event("open"));
      });
    }
    send(text) {
      const message = JSON.parse(text);
      this.sent.push(message.method);
      setImmediate(() => {
        const event = new Event("message");
        event.data = JSON.stringify({
          id: message.id,
          result:
            message.method === "Target.createTarget"
              ? { targetId: "tab-1" }
              : {},
        });
        this.dispatchEvent(event);
      });
    }
    close() {
      this.readyState = 3;
    }
  }
  globalThis.WebSocket = FakeSocket;
  t.after(() => {
    globalThis.WebSocket = Real;
  });
  return made;
}

test("a fetch that could not connect to an endpoint that answered is made again", async () => {
  assert.equal(connectFailed(refused()), true);
  assert.equal(connectFailed(new Error("HTTP 500")), false);
  // The server's own time limit: the browser is not answering, and
  // asking again would only wait as long again.
  const timedOut = new DOMException("The operation timed out", "TimeoutError");
  assert.equal(connectFailed(timedOut), false);

  const twice = managerWith([refused(), refused(), [{ id: "t1" }]]);
  assert.deepEqual(await twice.fetchJson("/json/list"), [{ id: "t1" }]);
  assert.equal(twice.fetches.length, 3);

  const gone = managerWith([refused()]);
  await assert.rejects(gone.fetchJson("/json/list"), /fetch failed/);
  assert.equal(gone.fetches.length, 3);

  for (const error of [timedOut, new Error("HTTP 500")]) {
    const once = managerWith([error]);
    await assert.rejects(once.fetchJson("/json/list"));
    assert.equal(once.fetches.length, 1, error.message);
  }
});

test("a browser command whose websocket did not open is sent on a new one, once", async (t) => {
  const sockets = fakeSockets(t, ["refuse", "open"]);
  const manager = managerWith([VERSION]);
  assert.deepEqual(
    await manager.sendBrowserCommand("Target.createTarget", {
      url: "about:blank",
    }),
    { targetId: "tab-1" },
  );
  assert.equal(sockets.length, 2);
  // The command reached the browser once: the first socket sent nothing.
  assert.deepEqual(
    sockets.map((socket) => socket.sent),
    [[], ["Target.createTarget"]],
  );
});

test("a browser command is given up when no websocket opens", async (t) => {
  const sockets = fakeSockets(t, ["refuse"]);
  const manager = managerWith([VERSION]);
  await assert.rejects(
    manager.sendBrowserCommand("Target.createTarget", { url: "about:blank" }),
    /Failed to connect to ws:\/\/127\.0\.0\.1:9333/,
  );
  assert.equal(sockets.length, 3);
});

test("a command that was sent is not sent again when its websocket fails", async (t) => {
  // The tab may have been made: making it again would leave two.
  const sockets = fakeSockets(t, ["open"]);
  const manager = managerWith([VERSION]);
  const Fake = globalThis.WebSocket;
  Fake.prototype.send = function (text) {
    this.sent.push(JSON.parse(text).method);
    setImmediate(() => {
      this.readyState = 3;
      this.dispatchEvent(new Event("error"));
      this.dispatchEvent(new Event("close"));
    });
  };
  await assert.rejects(
    manager.sendBrowserCommand("Target.createTarget", { url: "about:blank" }),
    /Failed to connect|websocket closed/,
  );
  assert.equal(sockets.length, 1);
  assert.deepEqual(sockets[0].sent, ["Target.createTarget"]);
});

test("a tab's websocket that did not open is opened again, and the session is closed only when none does", async (t) => {
  const target = {
    targetId: "tab-1",
    webSocketDebuggerUrl: "ws://127.0.0.1:9333/devtools/page/tab-1",
  };
  const sockets = fakeSockets(t, ["refuse", "open"]);
  let closed = 0;
  const session = new CdpSession(target, {
    config: { browserFamily: "chromium" },
    connectRetryMs: [0, 0],
    onClosed: () => {
      closed += 1;
    },
  });
  await session.connect();
  assert.equal(sockets.length, 2);
  assert.equal(session.closed, false);
  // The socket that failed did not end the session.
  assert.equal(closed, 0);
  assert.ok(sockets[1].sent.includes("Page.enable"));
  await session.close();

  const none = fakeSockets(t, ["refuse"]);
  const lost = new CdpSession(target, {
    config: { browserFamily: "chromium" },
    connectRetryMs: [0, 0],
    onClosed: () => {
      closed += 1;
    },
  });
  await assert.rejects(lost.connect(), /Failed to connect to ws:/);
  assert.equal(none.length, 3);
  assert.equal(lost.closed, true);
});

test("a CDP_BASE_URL that is neither kind of address is told so, and nothing is asked of it", async (t) => {
  const asked = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    asked.push(String(url));
    throw refused();
  });
  for (const cdpBaseUrl of [
    "ftp://127.0.0.1:9333/devtools/browser/0b1c",
    "chrome://inspect/0b1c",
    // One a path cannot be resolved against.
    "data:text/plain,0b1c",
  ]) {
    const manager = new CdpSessionManager({
      browserFamily: "auto",
      cdpBaseUrl,
      eventBufferSize: 10,
    });
    manager.connectRetryMs = [0, 0];

    const status = await manager.getBrowserStatus();

    assert.equal(status.available, false);
    assert.match(
      status.error,
      /^CDP_BASE_URL must be the http:\/\/ or https:\/\/ address of a debugging port, where \/json\/version answers, or the ws:\/\/ or wss:\/\/ address of a browser's own WebSocket$/,
    );
    assert.doesNotMatch(status.error, /0b1c/);
    // Nor is the setting shown: it is no debugging port's address, and
    // may be a WebSocket's that was mistyped.
    assert.doesNotMatch(JSON.stringify(status), /0b1c/);
    assert.equal(
      status.endpoint,
      "(not shown: not an address CDP_BASE_URL takes)",
    );
  }
  assert.deepEqual(asked, []);
});

test("a port that listens but has no /json/version is said to be Chrome's own switch, with the address to set", async (t) => {
  const asked = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    asked.push(new URL(url).port);
    // Chrome with remote debugging turned on in chrome://inspect.
    if (new URL(url).port === "9222") {
      return new Response("", { status: 404, statusText: "Not Found" });
    }
    throw refused();
  });
  // The default address: the ports after it are tried too, and their
  // silence is not what is said.
  const manager = new CdpSessionManager({
    browserFamily: "chromium",
    cdpBaseUrl: "http://127.0.0.1:9222",
    eventBufferSize: 10,
  });
  manager.connectRetryMs = [];

  const status = await manager.getBrowserStatus();

  assert.equal(status.available, false);
  assert.equal(status.error, noDiscoveryMessage("127.0.0.1:9222"));
  assert.match(
    status.error,
    /set CDP_BASE_URL to that address, ws:\/\/127\.0\.0\.1:9222\/devtools\/browser$/,
  );
  assert.deepEqual(asked, ["9222", "9223", "9224", "9225", "9226"]);

  // Another answer of a port is said as before.
  t.mock.method(
    globalThis,
    "fetch",
    async () => new Response("", { status: 500, statusText: "Oops" }),
  );
  const broken = new CdpSessionManager({
    browserFamily: "chromium",
    cdpBaseUrl: "http://127.0.0.1:9333",
    eventBufferSize: 10,
  });
  assert.equal(
    (await broken.getBrowserStatus()).error,
    "CDP endpoint returned 500 Oops",
  );
});

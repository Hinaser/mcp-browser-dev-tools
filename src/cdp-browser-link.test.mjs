import assert from "node:assert/strict";
import test from "node:test";

import {
  BrowserLink,
  LINK_CLOSED_MESSAGE,
  LINK_FAILED_MESSAGE,
  LINK_SILENT_MESSAGE,
  LINK_WAITING_MESSAGE,
} from "./cdp-browser-link.mjs";
import { CdpSession, CdpSessionManager } from "./cdp-client.mjs";

// An address with everything in it that must never be said.
const ADDRESS = "wss://browser.example/devtools/browser/0b1c?token=s3cret";
const SECRET = /0b1c|s3cret|browser\.example/;
// The address of a Chrome that asks its person about every connection:
// in the clear, on this machine. Nothing is dialled: the sockets are fakes.
const LOCAL = "ws://127.0.0.1:9/devtools/browser";

// A WebSocket that the test opens, fails and speaks through. As a
// browser it gives a session for every tab that is attached to.
class FakeSocket extends EventTarget {
  constructor() {
    super();
    this.readyState = 0;
    this.sent = [];
    this.sessions = 0;
    // With quiet, the test answers an attach itself.
    this.quiet = false;
  }

  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }

  fail() {
    this.readyState = 3;
    this.dispatchEvent(new Event("error"));
    this.dispatchEvent(new Event("close"));
  }

  close() {
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  }

  say(message) {
    this.sayText(JSON.stringify(message));
  }

  // What the browser sends, as it is written.
  sayText(data) {
    const event = new Event("message");
    event.data = data;
    this.dispatchEvent(event);
  }

  send(payload) {
    const message = JSON.parse(payload);
    this.sent.push(message);
    if (message.method === "Target.attachToTarget" && !this.quiet) {
      this.sessions += 1;
      const sessionId = `S${this.sessions}`;
      queueMicrotask(() => this.say({ id: message.id, result: { sessionId } }));
    }
  }

  last() {
    return this.sent.at(-1);
  }
}

// A link whose sockets the test holds. With open, each socket opens as
// soon as it is made.
function linked({ open = true, address = ADDRESS, ...options } = {}) {
  const sockets = [];
  const link = new BrowserLink(address, {
    createSocket: (dialled) => {
      assert.equal(dialled, address);
      const socket = new FakeSocket();
      sockets.push(socket);
      if (open) {
        queueMicrotask(() => socket.open());
      }
      return socket;
    },
    ...options,
  });
  return { link, sockets };
}

function once(target, type) {
  return new Promise((resolve) => {
    target.addEventListener(type, resolve, { once: true });
  });
}

// Everything a channel is told, as the session would read it.
function heard(channel) {
  const messages = [];
  channel.addEventListener("message", (event) => messages.push(event.message));
  return messages;
}

const turn = () => new Promise((resolve) => setImmediate(resolve));

async function until(check) {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (check()) {
      return;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
  }
  throw new Error("What the test waited for did not happen");
}

test("tabs and the browser's own commands share one connection, each with its own numbers", async () => {
  const { link, sockets } = linked();
  const first = link.openTab("tab-1");
  const second = link.openTab("tab-2");
  await Promise.all([once(first, "open"), once(second, "open")]);
  const [socket] = sockets;
  assert.equal(sockets.length, 1);
  assert.deepEqual(
    socket.sent.map(({ method, params }) => [method, params]),
    [
      ["Target.attachToTarget", { targetId: "tab-1", flatten: true }],
      ["Target.attachToTarget", { targetId: "tab-2", flatten: true }],
    ],
  );
  const toFirst = heard(first);
  const toSecond = heard(second);

  // Both sessions number their commands from 1; on the connection each
  // has a number of its own, and the tab's session id.
  first.sendCommand({ id: 1, method: "Page.enable", params: {} });
  const firstSent = socket.last();
  second.send(JSON.stringify({ id: 1, method: "DOM.enable", params: {} }));
  const secondSent = socket.last();
  assert.deepEqual(
    [firstSent.method, firstSent.sessionId, secondSent.sessionId],
    ["Page.enable", "S1", "S2"],
  );
  assert.notEqual(firstSent.id, secondSent.id);

  // The answers come back out of order, under the numbers they were
  // asked with.
  socket.say({ id: secondSent.id, sessionId: "S2", result: { two: true } });
  socket.say({ id: firstSent.id, sessionId: "S1", error: { code: -1 } });
  assert.deepEqual(toSecond, [
    { id: 1, sessionId: "S2", result: { two: true } },
  ]);
  // An error is passed on as a number and words, whatever was sent.
  assert.deepEqual(toFirst, [
    {
      id: 1,
      sessionId: "S1",
      error: { code: -1, message: "The browser gave an error without words" },
    },
  ]);

  // The browser's own command, beside them.
  const version = link.command("Browser.getVersion");
  await turn();
  assert.equal(socket.last().sessionId, undefined);
  socket.say({ id: socket.last().id, result: { product: "Chrome/1" } });
  assert.deepEqual(await version, { product: "Chrome/1" });
  const refused = link.command("Target.closeTarget", { targetId: "x" });
  await turn();
  socket.say({ id: socket.last().id, error: { code: -32000, message: "No" } });
  await assert.rejects(refused, /^Error: No \(code -32000\)$/);
  assert.equal(link.pending.size, 0);
});

test("what a tab's session says arrives as its own, and what the frames under it say arrives as theirs", async () => {
  const { link, sockets } = linked();
  const tab = link.openTab("tab-1");
  const other = link.openTab("tab-2");
  await Promise.all([once(tab, "open"), once(other, "open")]);
  const [socket] = sockets;
  const toTab = heard(tab);
  const toOther = heard(other);

  socket.say({ method: "Page.loadEventFired", sessionId: "S1", params: {} });
  // A cross-site iframe's session, and one nested in it.
  socket.say({
    method: "Target.attachedToTarget",
    sessionId: "S1",
    params: { sessionId: "F1" },
  });
  socket.say({
    method: "Target.attachedToTarget",
    sessionId: "F1",
    params: { sessionId: "F2" },
  });
  socket.say({ method: "Runtime.enable", sessionId: "F2", params: { n: 1 } });
  // A session nobody here attached to, and words to the connection itself.
  socket.say({ method: "Page.loadEventFired", sessionId: "X9", params: {} });
  socket.say({ method: "Target.targetCreated", params: {} });
  assert.deepEqual(toTab, [
    { method: "Page.loadEventFired", params: {} },
    { method: "Target.attachedToTarget", params: { sessionId: "F1" } },
    {
      method: "Target.attachedToTarget",
      sessionId: "F1",
      params: { sessionId: "F2" },
    },
    { method: "Runtime.enable", sessionId: "F2", params: { n: 1 } },
  ]);
  assert.deepEqual(toOther, []);

  // A command for a frame keeps the frame's session id.
  tab.sendCommand({ id: 7, method: "DOM.enable", params: {}, sessionId: "F2" });
  assert.equal(socket.last().sessionId, "F2");

  // A frame that goes away is no longer the tab's, nor is the one under
  // it; what was on its way to them is answered as the browser answers
  // for a session that is gone, after the word that the frame went.
  tab.sendCommand({ id: 8, method: "DOM.enable", params: {}, sessionId: "F1" });
  socket.say({
    method: "Target.detachedFromTarget",
    sessionId: "S1",
    params: { sessionId: "F1" },
  });
  assert.deepEqual(toTab.slice(4), [
    { method: "Target.detachedFromTarget", params: { sessionId: "F1" } },
    // Said for the frame under it too, as detached from the one it was
    // under: the tab's session forgets it the same way.
    {
      method: "Target.detachedFromTarget",
      sessionId: "F1",
      params: { sessionId: "F2" },
    },
    {
      id: 7,
      sessionId: "F2",
      error: { code: -32001, message: "Session with given id not found." },
    },
    {
      id: 8,
      sessionId: "F1",
      error: { code: -32001, message: "Session with given id not found." },
    },
  ]);
  socket.say({ method: "Runtime.enable", sessionId: "F2", params: { n: 2 } });
  socket.say({ method: "Runtime.enable", sessionId: "F1", params: { n: 3 } });
  assert.equal(toTab.length, 8);
  assert.deepEqual([...link.routes.keys()], ["S1", "S2"]);
  assert.equal(link.parents.size, 0);
  assert.equal(link.pending.size, 0);
});

test("a tab that closes ends its session and no other; a session that is closed is given back", async () => {
  const { link, sockets } = linked();
  const tab = link.openTab("tab-1");
  const other = link.openTab("tab-2");
  await Promise.all([once(tab, "open"), once(other, "open")]);
  const [socket] = sockets;
  const toTab = heard(tab);
  socket.say({
    method: "Target.attachedToTarget",
    sessionId: "S1",
    params: { sessionId: "F1" },
  });
  tab.sendCommand({ id: 1, method: "Page.reload", params: {} });
  const asked = socket.last().id;

  const closed = once(tab, "close");
  socket.say({
    method: "Target.detachedFromTarget",
    params: { sessionId: "S1" },
  });
  await closed;
  assert.equal(tab.readyState, 3);
  assert.equal(other.readyState, 1);
  // Nothing of it is kept, and a late answer goes nowhere.
  assert.deepEqual([...link.routes.keys()], ["S2"]);
  assert.equal(link.pending.size, 0);
  socket.say({ id: asked, sessionId: "S1", result: {} });
  socket.say({ method: "Page.loadEventFired", sessionId: "F1", params: {} });
  assert.equal(toTab.length, 1);
  assert.throws(
    () => tab.sendCommand({ id: 2, method: "Page.enable", params: {} }),
    /is closed/,
  );

  const given = once(other, "close");
  other.close();
  assert.deepEqual(
    [socket.last().method, socket.last().params],
    ["Target.detachFromTarget", { sessionId: "S2" }],
  );
  await given;
  assert.equal(link.routes.size, 0);
  assert.equal(link.channels.size, 0);
  // The connection itself stays.
  assert.equal(link.isOpen, true);
});

test("a connection that goes away ends every session and every wait, and the next thing asked makes a new one", async () => {
  const { link, sockets } = linked();
  const tab = link.openTab("tab-1");
  await once(tab, "open");
  const waiting = link.command("Browser.getVersion");
  await turn();
  const closed = once(tab, "close");

  sockets[0].close();

  await closed;
  await assert.rejects(waiting, { message: LINK_CLOSED_MESSAGE });
  assert.equal(link.isOpen, false);
  assert.equal(link.routes.size, 0);
  await assert.rejects(link.send("Browser.getVersion"), {
    message: LINK_CLOSED_MESSAGE,
  });

  const again = link.command("Browser.getVersion");
  await turn();
  assert.equal(sockets.length, 2);
  sockets[1].say({ id: sockets[1].last().id, result: {} });
  assert.deepEqual(await again, {});
});

test("a browser that has not answered is waited for by one connection, however many ask", async () => {
  const { link, sockets } = linked({ open: false, openWaitMs: 15 });

  const failures = [];
  for (let round = 0; round < 2; round += 1) {
    await assert.rejects(link.command("Browser.getVersion"), (error) => {
      failures.push(error);
      return true;
    });
  }
  const tab = link.openTab("tab-1");
  await once(tab, "close");
  failures.push(tab.failure);

  for (const failure of failures) {
    assert.equal(failure.message, LINK_WAITING_MESSAGE);
    assert.equal(failure.waiting, true);
    assert.equal(failure.noRetry, true);
    assert.doesNotMatch(failure.message, SECRET);
  }
  // The person is asked once: nothing was dialled a second time.
  assert.equal(sockets.length, 1);

  // Allowed at last: what is asked next goes through on that connection.
  sockets[0].open();
  const version = link.command("Browser.getVersion");
  await turn();
  sockets[0].say({ id: sockets[0].last().id, result: { product: "Chrome" } });
  assert.deepEqual(await version, { product: "Chrome" });
  assert.equal(sockets.length, 1);
});

test("a connection that fails at once is made again; one that was refused after a while is not", async () => {
  // At once: as often as the pauses allow, then the failure is said.
  const quick = linked({ open: false, connectRetryMs: [0, 0] });
  const lost = quick.link.command("Browser.getVersion");
  for (let dial = 0; dial < 3; dial += 1) {
    await until(() => quick.sockets.length > dial);
    quick.sockets[dial].fail();
  }
  await assert.rejects(lost, (error) => {
    assert.equal(error.message, LINK_FAILED_MESSAGE);
    assert.equal(error.noRetry, true);
    // Nobody had the time to refuse it.
    assert.equal(error.declined, undefined);
    assert.doesNotMatch(error.message, SECRET);
    return true;
  });
  assert.equal(quick.sockets.length, 3);

  // One that opens on the second try is the connection.
  const flaky = linked({ open: false, connectRetryMs: [0, 0] });
  const found = flaky.link.whenOpen();
  flaky.sockets[0].fail();
  await until(() => flaky.sockets.length > 1);
  flaky.sockets[1].open();
  await found;
  assert.equal(flaky.sockets.length, 2);

  // After a while: a person may have said no, and is not asked again
  // by the same call.
  const slow = linked({
    address: LOCAL,
    open: false,
    connectRetryMs: [0, 0],
    quickFailureMs: 0,
    refusalHoldMs: 0,
  });
  const refused = slow.link.command("Browser.getVersion");
  await turn();
  slow.sockets[0].fail();
  await assert.rejects(refused, {
    message: LINK_FAILED_MESSAGE,
    declined: true,
  });
  assert.equal(slow.sockets.length, 1);
  // The next call is a new try.
  const next = slow.link.whenOpen();
  await turn();
  assert.equal(slow.sockets.length, 2);
  slow.sockets[1].open();
  await next;
});

test("a browser that took the connection and says nothing is not waited for without end", async () => {
  const { link, sockets } = linked({ commandMs: 15 });

  await assert.rejects(link.command("Browser.getVersion"), (error) => {
    assert.equal(error.message, LINK_SILENT_MESSAGE);
    assert.equal(error.noRetry, true);
    return true;
  });
  assert.equal(link.pending.size, 0);
  // An answer that comes after all goes nowhere, and the connection is
  // the same one.
  sockets[0].say({ id: sockets[0].last().id, result: {} });
  assert.equal(sockets.length, 1);
  assert.equal(link.isOpen, true);
});

test("a session for a tab that the browser gives too late is given back", async () => {
  const { link, sockets } = linked({ commandMs: 15 });
  await link.whenOpen();
  sockets[0].quiet = true;
  const tab = link.openTab("tab-1");
  await once(tab, "close");
  assert.equal(tab.failure.message, LINK_SILENT_MESSAGE);

  const asked = sockets[0].sent.find(
    (sent) => sent.method === "Target.attachToTarget",
  );
  sockets[0].say({ id: asked.id, result: { sessionId: "S9" } });
  assert.deepEqual(
    [sockets[0].last().method, sockets[0].last().params],
    ["Target.detachFromTarget", { sessionId: "S9" }],
  );
  assert.equal(link.routes.size, 0);
  assert.equal(link.channels.size, 0);
});

test("closing the link ends a connection that is still being made, and does not make it again", async () => {
  const { link, sockets } = linked({
    open: false,
    openWaitMs: 15,
    connectRetryMs: [0, 0],
  });
  await assert.rejects(link.command("Browser.getVersion"), {
    message: LINK_WAITING_MESSAGE,
  });
  const opening = link.opening;

  link.close();

  // The socket the browser never answered is closed, not left to keep
  // the program alive, and no other is dialled in its place.
  assert.equal(sockets[0].readyState, 3);
  await assert.rejects(opening, { message: LINK_FAILED_MESSAGE });
  await new Promise((resolve) => {
    setTimeout(resolve, 20);
  });
  assert.equal(sockets.length, 1);
  assert.equal(link.opening, null);

  // A link that is used again connects again.
  const again = link.whenOpen();
  await until(() => sockets.length === 2);
  sockets[1].open();
  await again;
  link.close();
  assert.equal(sockets[1].readyState, 3);
  assert.equal(link.isOpen, false);
});

test("a tab's session that is closed while it opens is not kept: not asked for, or given back", async () => {
  // Closed before the connection is there: the browser is asked nothing.
  const early = linked({ open: false });
  const unasked = early.link.openTab("tab-1");
  const closed = once(unasked, "close");
  unasked.close();
  await closed;
  assert.match(unasked.failure.message, /closed while it opened/);
  early.sockets[0].open();
  await turn();
  assert.deepEqual(early.sockets[0].sent, []);

  // Closed while the browser was making the session: given back.
  const { link, sockets } = linked();
  const first = link.openTab("tab-1");
  await once(first, "open");
  sockets[0].quiet = true;
  const tab = link.openTab("tab-2");
  await until(() => sockets[0].last().params.targetId === "tab-2");
  tab.close();
  sockets[0].say({ id: sockets[0].last().id, result: { sessionId: "S2" } });
  await turn();
  assert.deepEqual(
    [sockets[0].last().method, sockets[0].last().params],
    ["Target.detachFromTarget", { sessionId: "S2" }],
  );
  assert.deepEqual([...link.routes.keys()], ["S1"]);
});

test("a CdpSession speaks to its tab through the connection, and does not ask twice for one that waits", async () => {
  const { link, sockets } = linked();
  const session = new CdpSession(
    { targetId: "tab-1", webSocketDebuggerUrl: null },
    { link, config: { browserFamily: "chromium" } },
  );
  await session.openSocket();
  const [socket] = sockets;

  const answer = session.send("Runtime.evaluate", { expression: "1" });
  assert.deepEqual(
    [socket.last().method, socket.last().sessionId],
    ["Runtime.evaluate", "S1"],
  );
  socket.say({ id: socket.last().id, sessionId: "S1", result: { value: 1 } });
  assert.deepEqual(await answer, { value: 1 });

  const loaded = session.waitForEvent("Page.loadEventFired");
  socket.say({ method: "Page.loadEventFired", sessionId: "S1", params: {} });
  await loaded;

  // The tab closes: the session is closed, as with a WebSocket of its own.
  socket.say({
    method: "Target.detachedFromTarget",
    params: { sessionId: "S1" },
  });
  await turn();
  assert.equal(session.closed, true);

  // A browser that has not answered: said once, in the link's words.
  const pending = linked({ open: false, openWaitMs: 15 });
  const waits = new CdpSession(
    { targetId: "tab-1", webSocketDebuggerUrl: null },
    {
      link: pending.link,
      config: { browserFamily: "chromium" },
      connectRetryMs: [0, 0],
    },
  );
  await assert.rejects(waits.connect(), (error) => {
    assert.equal(error.message, LINK_WAITING_MESSAGE);
    return true;
  });
  assert.equal(waits.closed, true);
  assert.equal(pending.sockets.length, 1);
});

// A manager on the address, with a browser that answers what the manager
// asks of the browser itself.
function managed(config = {}) {
  const sockets = [];
  const manager = new CdpSessionManager({
    browserFamily: "chromium",
    cdpBaseUrl: ADDRESS,
    allowRemoteEndpoints: true,
    eventBufferSize: 10,
    ...config,
  });
  manager.connectRetryMs = [];
  manager.linkOptions = {
    openWaitMs: 15,
    createSocket: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      const send = socket.send.bind(socket);
      socket.send = (payload) => {
        send(payload);
        const { id, method } = JSON.parse(payload);
        const result = manager.answers?.[method];
        if (result) {
          queueMicrotask(() => socket.say({ id, result }));
        }
      };
      if (manager.answers) {
        queueMicrotask(() => socket.open());
      }
      return socket;
    },
  };
  return { manager, sockets };
}

test("a manager set to a browser's WebSocket asks the browser itself, over one connection", async () => {
  const { manager, sockets } = managed();
  manager.answers = {
    "Browser.getVersion": {
      product: "Chrome/159.0",
      protocolVersion: "1.3",
      userAgent: "Mozilla/5.0",
    },
    "Target.getTargets": {
      targetInfos: [
        {
          targetId: "tab-1",
          type: "page",
          title: "One",
          url: "https://a.example/",
          attached: true,
        },
        { targetId: "worker-1", type: "service_worker", title: "", url: "" },
        { targetId: "tab-2", type: "page", title: "Two", url: "about:blank" },
      ],
    },
    "Target.createTarget": { targetId: "tab-2" },
    "Target.closeTarget": { success: true },
  };

  // The address is shown without what may be a secret in it.
  assert.deepEqual(await manager.getBrowserStatus(), {
    available: true,
    endpoint: "wss://browser.example",
    attemptedEndpoint: "wss://browser.example",
    sessionCount: 0,
    browser: "Chrome/159.0",
    protocolVersion: "1.3",
    userAgent: "Mozilla/5.0",
  });
  assert.deepEqual(await manager.listTargets(), [
    {
      targetId: "tab-1",
      type: "page",
      title: "One",
      url: "https://a.example/",
      attached: false,
      webSocketDebuggerUrl: null,
    },
    {
      targetId: "tab-2",
      type: "page",
      title: "Two",
      url: "about:blank",
      attached: false,
      webSocketDebuggerUrl: null,
    },
  ]);
  const tab = await manager.createTab("about:blank");
  assert.equal(tab.targetId, "tab-2");
  assert.equal((await manager.closeTarget("tab-2")).closed, true);
  assert.equal(sockets.length, 1);

  await manager.closeAll();
  assert.equal(sockets[0].readyState, 3);
});

test("a manager says of a browser that does not answer what the link says, and never the address", async (t) => {
  const asked = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    asked.push(String(url));
    throw new Error("not asked");
  });
  const { manager, sockets } = managed();

  const waiting = await manager.getBrowserStatus();
  assert.deepEqual(waiting, {
    available: false,
    endpoint: "wss://browser.example",
    attemptedEndpoint: "wss://browser.example",
    sessionCount: 0,
    error: LINK_WAITING_MESSAGE,
    noRetry: true,
    waiting: true,
  });
  await assert.rejects(manager.listTargets(), {
    message: LINK_WAITING_MESSAGE,
  });
  assert.equal(sockets.length, 1);

  sockets[0].fail();
  await turn();
  const failed = manager.getBrowserStatus();
  await turn();
  sockets[1].fail();
  const status = await failed;
  assert.equal(status.error, LINK_FAILED_MESSAGE);
  assert.equal(status.waiting, undefined);
  assert.equal(status.noRetry, true);
  // It failed at once: nobody had the time to refuse it.
  assert.equal(status.declined, undefined);
  // The host is shown as where the browser is; what follows it is not.
  assert.doesNotMatch(JSON.stringify([waiting, status]), /0b1c|s3cret/);
  // Nothing is asked over HTTP of an address that is not one.
  assert.deepEqual(asked, []);
});

test("a browser's WebSocket on another machine is not dialled unless remote endpoints are allowed", async () => {
  const { manager, sockets } = managed({ allowRemoteEndpoints: false });
  manager.answers = {};

  const status = await manager.getBrowserStatus();
  assert.equal(status.available, false);
  assert.match(status.error, /MCP_BROWSER_ALLOW_REMOTE_ENDPOINTS=1/);
  await assert.rejects(manager.listTargets(), /not on this machine/);
  await assert.rejects(
    manager.sendBrowserCommand("Target.createTarget", {}),
    /not on this machine/,
  );
  assert.deepEqual(sockets, []);
  assert.doesNotMatch(status.error, SECRET);
});

test("a manager marks a connection that failed after a while, and says nothing of the browser's own words", async () => {
  // Refused after a while: a person may have said no.
  const slow = managed({ cdpBaseUrl: LOCAL });
  slow.manager.linkOptions.quickFailureMs = 0;
  const refused = slow.manager.getBrowserStatus();
  await turn();
  slow.sockets[0].fail();
  assert.deepEqual(await refused, {
    available: false,
    endpoint: "ws://127.0.0.1:9",
    attemptedEndpoint: "ws://127.0.0.1:9",
    sessionCount: 0,
    error: LINK_FAILED_MESSAGE,
    noRetry: true,
    declined: true,
  });

  // A browser that answers the question with words of its own, which
  // could hold its address: they are not passed on.
  const { manager, sockets } = managed();
  manager.answers = {};
  const asked = manager.getBrowserStatus();
  await until(() => sockets[0]?.last()?.method === "Browser.getVersion");
  sockets[0].say({
    id: sockets[0].last().id,
    error: { code: -32000, message: `Invalid token s3cret for ${ADDRESS}` },
  });
  const status = await asked;
  assert.equal(status.available, false);
  assert.equal(status.error, LINK_SILENT_MESSAGE);
  assert.doesNotMatch(JSON.stringify(status), /0b1c|s3cret|Invalid/);
});

test("a tab's session that opens and cannot be made ready is given back", async () => {
  const { manager, sockets } = managed();
  manager.answers = {
    "Target.getTargets": {
      targetInfos: [
        { targetId: "tab-1", type: "page", title: "One", url: "about:blank" },
      ],
    },
  };
  const attaching = manager.attachToTarget("tab-1");
  // The browser gives the session, and refuses what makes it ready.
  await until(() => sockets[0]?.sent.some((sent) => sent.sessionId === "S1"));
  for (const sent of sockets[0].sent.filter((one) => one.sessionId === "S1")) {
    sockets[0].say({
      id: sent.id,
      sessionId: "S1",
      error: { code: -32601, message: "Not allowed here" },
    });
  }

  await assert.rejects(attaching, /Not allowed here/);
  await turn();
  assert.deepEqual(manager.listSessions(), []);
  assert.equal(manager.link.channels.size, 0);
  assert.equal(manager.link.routes.size, 0);
  assert.deepEqual(
    [sockets[0].last().method, sockets[0].last().params],
    ["Target.detachFromTarget", { sessionId: "S1" }],
  );
});

test("a refusal that nobody was waiting for is said to whoever asks next, and nothing is dialled for it", async () => {
  const { link, sockets } = linked({
    address: LOCAL,
    open: false,
    openWaitMs: 15,
    quickFailureMs: 0,
    refusalHoldMs: 40,
  });
  // Whoever asked stopped waiting, and the person says no afterwards.
  await assert.rejects(link.command("Browser.getVersion"), { waiting: true });
  sockets[0].fail();
  await turn();

  // The next ones to ask are told, and Chrome is not asked again.
  for (let round = 0; round < 2; round += 1) {
    await assert.rejects(link.whenOpen(), {
      message: LINK_FAILED_MESSAGE,
      declined: true,
    });
  }
  const tab = link.openTab("tab-1");
  await once(tab, "close");
  assert.equal(tab.failure.declined, true);
  assert.equal(sockets.length, 1);

  // Later, one who asks makes the connection again.
  await new Promise((resolve) => {
    setTimeout(resolve, 60);
  });
  const again = link.whenOpen();
  await until(() => sockets.length === 2);
  sockets[1].open();
  await again;
  link.close();
});

test("a hosted browser's connection that fails after a while was refused by nobody", async () => {
  // Over TLS there is no person with a dialog: the failure is the
  // network's, and whoever waits for the browser to come back goes on.
  const { link, sockets } = linked({ open: false, quickFailureMs: 0 });
  const failed = link.whenOpen();
  sockets[0].fail();
  await assert.rejects(failed, (error) => {
    assert.equal(error.message, LINK_FAILED_MESSAGE);
    assert.equal(error.declined, undefined);
    return true;
  });
  const again = link.whenOpen();
  await until(() => sockets.length === 2);
  sockets[1].open();
  await again;
  link.close();
});

test("what the browser says of a command is passed on without the address in it", async () => {
  // A token with a character that is written encoded, and an id in the
  // path.
  const address =
    "wss://browser.example/connect/7f3a9c2e41d8?token=tok_4f9a8b7c%2Fd6e5&debug=true";
  const { link, sockets } = linked({ address });
  const tab = link.openTab("tab-1");
  await once(tab, "open");
  const [socket] = sockets;
  const toTab = heard(tab);

  const refused = link.command("Target.createTarget", { url: "about:blank" });
  await turn();
  socket.say({
    id: socket.last().id,
    error: { code: -32000, message: `Denied ${address}` },
  });
  await assert.rejects(refused, (error) => {
    assert.equal(error.message, "Denied [address] (code -32000)");
    return true;
  });

  // To a tab's session as well, in whatever part the browser quotes it
  // and however it writes it.
  const said = (message) => {
    tab.sendCommand({ id: 1, method: "Page.enable", params: {} });
    socket.say({
      id: socket.last().id,
      sessionId: "S1",
      error: { code: -32000, message },
    });
    return toTab.at(-1).error.message;
  };
  assert.equal(
    said("Bad token tok_4f9a8b7c%2Fd6e5 (tok_4f9a8b7c/d6e5) for 7f3a9c2e41d8"),
    "Bad token [address] ([address]) for [address]",
  );
  assert.equal(
    said(
      "No such endpoint browser.example/connect/7f3a9c2e41d8?token=tok_4f9a8b7c%2Fd6e5&debug=true",
    ),
    "No such endpoint [address]",
  );
  assert.equal(
    said("Bad query token=tok_4f9a8b7c%2Fd6e5&debug=true"),
    "Bad query [address]",
  );
  // Quoted as it reads once decoded, too.
  assert.equal(
    said(
      "Denied wss://browser.example/connect/7f3a9c2e41d8?token=tok_4f9a8b7c/d6e5&debug=true",
    ),
    "Denied [address]",
  );
  // A short part of the address is no secret, and is left where it
  // stands alone: the message is still the browser's.
  assert.equal(
    said("To connect, debug must be true"),
    "To connect, debug must be true",
  );
  assert.equal(
    said("No node with given id found"),
    "No node with given id found",
  );
  assert.doesNotMatch(JSON.stringify(toTab), /tok_4f9a|7f3a9c2e41d8/);
  link.close();
});

test("a refusal that nobody heard is not told for ever", async () => {
  const { link, sockets } = linked({
    address: LOCAL,
    open: false,
    openWaitMs: 15,
    quickFailureMs: 0,
    refusalHoldMs: 0,
    refusalKeptMs: 40,
  });
  await assert.rejects(link.whenOpen(), { waiting: true });
  sockets[0].fail();
  await new Promise((resolve) => {
    setTimeout(resolve, 60);
  });

  // Long after: whoever asks makes the connection anew.
  const again = link.whenOpen();
  await until(() => sockets.length === 2);
  sockets[1].open();
  await again;
  link.close();
});

test("a manager makes no connection to close a tab, closes a tab the browser opened too late, and keeps no session of a tab that went", async () => {
  // The connection is gone: closing a tab does not make it again.
  const lost = managed();
  lost.manager.answers = { "Browser.getVersion": { product: "Chrome" } };
  assert.equal((await lost.manager.getBrowserStatus()).available, true);
  lost.sockets[0].close();
  await assert.rejects(lost.manager.closeTarget("tab-1"), {
    message: LINK_CLOSED_MESSAGE,
  });
  assert.equal(lost.sockets.length, 1);
  // Nor before any connection was made.
  const never = managed();
  await assert.rejects(never.manager.closeTarget("tab-1"), {
    message: LINK_CLOSED_MESSAGE,
  });
  assert.deepEqual(never.sockets, []);

  // A tab that opens after the command was given up on is closed.
  const slow = managed();
  slow.manager.answers = {};
  slow.manager.linkOptions.commandMs = 15;
  await assert.rejects(slow.manager.createTab("about:blank"), {
    message: LINK_SILENT_MESSAGE,
  });
  const created = slow.sockets[0].last();
  assert.equal(created.method, "Target.createTarget");
  slow.sockets[0].say({ id: created.id, result: { targetId: "late-1" } });
  assert.deepEqual(
    [slow.sockets[0].last().method, slow.sockets[0].last().params],
    ["Target.closeTarget", { targetId: "late-1" }],
  );
  await slow.manager.closeAll();

  // A tab that goes while its session is made ready, at a step whose
  // failure is forgiven: the session is still not kept.
  const { manager, sockets } = managed();
  manager.answers = {
    "Target.getTargets": {
      targetInfos: [
        { targetId: "tab-1", type: "page", title: "One", url: "about:blank" },
      ],
    },
  };
  const attaching = manager.attachToTarget("tab-1");
  const mine = () => sockets[0].sent.filter((sent) => sent.sessionId === "S1");
  let answered = 0;
  // Everything is answered until the recorder is installed, and the tab
  // goes then.
  await until(() => {
    for (const sent of mine().slice(answered)) {
      if (sent.method === "Page.addScriptToEvaluateOnNewDocument") {
        return true;
      }
      sockets[0].say({ id: sent.id, sessionId: "S1", result: {} });
      answered += 1;
    }
    return false;
  });
  sockets[0].say({
    method: "Target.detachedFromTarget",
    params: { sessionId: "S1" },
  });
  await assert.rejects(attaching, /The tab tab-1 closed while it was attached/);
  assert.deepEqual(manager.listSessions(), []);
  assert.equal(manager.link.channels.size, 0);
  await manager.closeAll();
});

test("a manager that stops waits a moment for a tab the browser was slow to open, and closes it", async () => {
  const { manager, sockets } = managed();
  manager.answers = {};
  manager.linkOptions.commandMs = 15;
  await assert.rejects(manager.createTab("about:blank"), {
    message: LINK_SILENT_MESSAGE,
  });
  const created = sockets[0].last();

  // The program stops at once; the browser answers a moment later.
  const stopping = manager.closeAll();
  setTimeout(() => {
    sockets[0].say({ id: created.id, result: { targetId: "late-1" } });
  }, 60);
  await stopping;

  assert.deepEqual(
    [sockets[0].last().method, sockets[0].last().params],
    ["Target.closeTarget", { targetId: "late-1" }],
  );
  assert.equal(sockets[0].readyState, 3);
  assert.equal(manager.link.late.size, 0);
});

test("a tab's session forgets the frames and the contexts of a session that is gone", () => {
  const session = new CdpSession(
    { targetId: "tab-1", webSocketDebuggerUrl: null },
    { config: { browserFamily: "chromium" } },
  );
  session.frameSessions.set("F1", { sessionId: "F1", frameId: "frame-1" });
  session.frameContexts.set("F1:frame-1", 7);
  session.frameContexts.set(":top", 1);

  session.trackFrameEvent(
    "Target.detachedFromTarget",
    { sessionId: "F1" },
    null,
  );

  assert.equal(session.frameSessions.size, 0);
  assert.deepEqual([...session.frameContexts.keys()], [":top"]);
});

test("an address quoted decoded is taken out even where its token is short", () => {
  const link = new BrowserLink("wss://example.test/connect?token=abc%2Fdef");
  assert.equal(
    link.scrub("Denied wss://example.test/connect?token=abc/def"),
    "Denied [address]",
  );
  assert.equal(
    link.scrub("Denied wss://example.test/connect?token=abc%2Fdef"),
    "Denied [address]",
  );
  assert.equal(link.scrub("bad query token=abc/def"), "bad query [address]");
});

test("an address is taken out however much of it the browser decodes", () => {
  // Some of it decoded and some not, a % itself encoded, the host in
  // another case, the port said.
  const partly = new BrowserLink(
    "wss://example.test/connect?token=abc%2Fdef%3D%3D",
  );
  for (const quoted of [
    "wss://example.test/connect?token=abc/def%3D%3D",
    "wss://example.test/connect?token=abc%2fdef==",
    "wss://example.test/connect?token=abc/def==",
    "wss://example.test/connect?token=abc%252Fdef%253D%3D",
    "wss://example.test/connect?token=abc%25252Fdef==",
    "wss://example.test:443/connect?token=abc/def==",
    "WSS://EXAMPLE.TEST/connect?token=abc/def==",
    "wss://example.test/%63onnect?token=abc%2Fdef%3D%3D",
  ]) {
    assert.equal(partly.scrub(`Denied ${quoted}`), "Denied [address]", quoted);
  }
  assert.equal(partly.scrub("Bad token abc/def%3D%3D"), "Bad token [address]");
  assert.equal(partly.scrub("Bad token abc%252Fdef=="), "Bad token [address]");

  // Every character encoded, the % and the digits of an escape too, and
  // quoted decoded once.
  const all = new BrowserLink(
    "wss://example.test/connect?token=%61%62%63%25%32%46%64%65%66%47%68%49%4a%4b%38%39",
  );
  for (const quoted of [
    "wss://example.test/connect?token=abc%2FdefGhIJK89",
    "wss://example.test/connect?token=abc/defGhIJK89",
    "wss://example.test/connect?token=abc%25%32%46defGhIJK89",
  ]) {
    assert.equal(all.scrub(`Denied ${quoted}`), "Denied [address]", quoted);
  }
  assert.equal(all.scrub("Bad token abc%2FdefGhIJK89"), "Bad token [address]");

  // Characters of two units, written out and as their bytes, in one
  // message.
  const faces = new BrowserLink(
    "wss://example.test/c/%F0%9F%98%80%F0%9F%98%80%F0%9F%98%80%F0%9F%98%80tok?x=1",
  );
  assert.equal(
    faces.scrub(
      "id \u{1F600}\u{1F600}\u{1F600}\u{1F600}tok. and %F0%9F%98%80\u{1F600}%f0%9f%98%80\u{1F600}tok! \u{1F600}",
    ),
    "id [address]. and [address]! \u{1F600}",
  );

  // Given with a % encoded, and quoted decoded once or twice.
  const twice = new BrowserLink("wss://example.test/c?token=abc%252Fdef");
  for (const quoted of [
    "wss://example.test/c?token=abc%252Fdef",
    "wss://example.test/c?token=abc%2Fdef",
    "wss://example.test/c?token=abc/def",
  ]) {
    assert.equal(twice.scrub(`Denied ${quoted}`), "Denied [address]", quoted);
  }

  // A space written as a plus, where the address or its query is quoted.
  const spaced = new BrowserLink(
    "wss://example.test/connect?token=abcdef%20ghijkl",
  );
  for (const quoted of [
    "wss://example.test/connect?token=abcdef+ghijkl",
    "wss://example.test/connect?token=abcdef ghijkl",
    "wss://example.test/connect?token=abcdef%20ghijkl",
    "token=abcdef+ghijkl",
  ]) {
    assert.equal(spaced.scrub(`Denied ${quoted}`), "Denied [address]", quoted);
  }

  // A short address with a host in another case or with its port said:
  // nothing of it is long, and it still goes.
  const short = new BrowserLink("wss://example.test/c?t=abc");
  assert.equal(
    short.scrub("Denied WSS://Example.Test:443/c?t=abc"),
    "Denied [address]",
  );
  const plain = new BrowserLink("ws://example.test/c?t=abc");
  assert.equal(
    plain.scrub("Denied ws://example.test:80/c?t=abc"),
    "Denied [address]",
  );

  // A token with a + of its own, standing alone as it is written.
  const based = new BrowserLink("wss://example.test/c?token=ab+cd/ef==");
  assert.equal(based.scrub("Bad token ab+cd/ef=="), "Bad token [address]");
  assert.equal(based.scrub("Bad token ab%2Bcd%2Fef=="), "Bad token [address]");

  // An address as long as a signed token makes it.
  const token = "a1B2".repeat(2000);
  const lengthy = new BrowserLink(`wss://example.test/connect?token=${token}`);
  assert.equal(
    lengthy.scrub("No target with given id found"),
    "No target with given id found",
  );
  assert.equal(lengthy.scrub(`Bad token ${token}.`), "Bad token [address].");
});

test("what a browser sends in place of an error's words is not passed on as it is", async () => {
  const address = "wss://example.test/connect?token=abcdefgh";
  const { link, sockets } = linked({ address });
  const tab = link.openTab("tab-1");
  await once(tab, "open");
  const [socket] = sockets;
  const toTab = heard(tab);

  // A list where the words belong, and the address in other fields.
  const refused = link.command("Target.createTarget", { url: "about:blank" });
  await turn();
  socket.say({
    id: socket.last().id,
    error: { message: [address], code: [address], data: address },
  });
  await assert.rejects(refused, (error) => {
    assert.equal(
      error.message,
      "The browser gave an error without words (code 0)",
    );
    return true;
  });

  tab.sendCommand({ id: 1, method: "Page.enable", params: {} });
  socket.say({
    id: socket.last().id,
    sessionId: "S1",
    error: { message: { at: address }, code: -32000, data: address },
  });
  assert.deepEqual(toTab.at(-1).error, {
    code: -32000,
    message: "The browser gave an error without words",
  });

  // Nor is it read: a list of lists 10,000 deep is not gone through.
  const deep = `${"[".repeat(10_000)}${JSON.stringify(address)}${"]".repeat(10_000)}`;
  tab.sendCommand({ id: 3, method: "Page.enable", params: {} });
  socket.sayText(
    `{"id":${socket.last().id},"sessionId":"S1","error":{"code":-32000,"message":${deep}}}`,
  );
  assert.deepEqual(toTab.at(-1), {
    id: 3,
    sessionId: "S1",
    error: {
      code: -32000,
      message: "The browser gave an error without words",
    },
  });

  // An error that is no object at all.
  tab.sendCommand({ id: 2, method: "Page.enable", params: {} });
  socket.say({ id: socket.last().id, sessionId: "S1", error: address });
  assert.deepEqual(toTab.at(-1).error, {
    code: 0,
    message: "The browser gave an error without words",
  });
  assert.doesNotMatch(JSON.stringify(toTab), /abcdefgh/);
  link.close();
});

test("a part of the address that reads as next to nothing spoils no message", () => {
  // The query is one space once decoded; the path, a few of them.
  for (const address of [
    "wss://example.test/?%20",
    "wss://example.test/%20%20%20%20%20%20%20?+",
    "wss://example.test/?a=%20%20%20%20%20%20%20%20%20",
    "ws://127.0.0.1:9222/devtools/browser",
  ]) {
    const link = new BrowserLink(address);
    assert.equal(
      link.scrub("No target with given id found"),
      "No target with given id found",
      address,
    );
    assert.equal(link.scrub(`Denied ${address}`), "Denied [address]", address);
  }
  // A value of the query that is words: the same words in a message
  // are the browser's own.
  for (const address of [
    "wss://example.test/connect?label=No+target",
    "wss://example.test/connect?label=No%20target",
  ]) {
    const link = new BrowserLink(address);
    assert.equal(
      link.scrub("No target with given id found"),
      "No target with given id found",
      address,
    );
    assert.equal(link.scrub(`Denied ${address}`), "Denied [address]", address);
  }
  // Punctuation in an address is only itself.
  const odd = new BrowserLink("wss://example.test/a.b(c)[d]{e}|f*g+h?k=$^\\-x");
  assert.equal(
    odd.scrub("axb(c)[d]{e}|f*g+h is no part of it"),
    "axb(c)[d]{e}|f*g+h is no part of it",
  );
  assert.equal(
    odd.scrub("Denied wss://example.test/a.b(c)[d]{e}|f*g+h?k=$^\\-x"),
    "Denied [address]",
  );
});

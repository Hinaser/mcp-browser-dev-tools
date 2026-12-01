import assert from "node:assert/strict";
import { readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { createServer } from "node:http";

import {
  assertDebuggerSocketUrl,
  CdpSession,
  CdpSessionManager,
} from "./cdp-client.mjs";
import { TabTurns } from "./tab-turns.mjs";

test("CdpSession getSummary reports the configured browser family", () => {
  const session = new CdpSession(
    {
      targetId: "target-1",
      title: "Example",
      url: "https://example.com",
      webSocketDebuggerUrl: "ws://127.0.0.1/devtools/page/target-1",
    },
    {
      config: {
        browserFamily: "edge",
      },
    },
  );

  const summary = session.getSummary();
  assert.equal(summary.browserFamily, "edge");
});

test("CdpSessionManager attachToTarget propagates config into session summaries", async () => {
  const manager = new CdpSessionManager({
    browserFamily: "edge",
    cdpBaseUrl: "http://127.0.0.1:9223",
    eventBufferSize: 200,
  });
  manager.fetchJson = async () => [
    {
      id: "target-1",
      type: "page",
      title: "Example",
      url: "https://example.com",
      attached: false,
      webSocketDebuggerUrl: "ws://127.0.0.1/devtools/page/target-1",
    },
  ];

  const originalConnect = CdpSession.prototype.connect;
  CdpSession.prototype.connect = async function mockConnect() {
    return this.getSummary();
  };

  try {
    const summary = await manager.attachToTarget("target-1");
    assert.equal(summary.browserFamily, "edge");
    assert.equal(summary.targetId, "target-1");
  } finally {
    CdpSession.prototype.connect = originalConnect;
  }
});

test("CdpSessionManager createTab returns the created target metadata", async () => {
  const manager = new CdpSessionManager({
    browserFamily: "chromium",
    cdpBaseUrl: "http://127.0.0.1:9222",
    eventBufferSize: 200,
  });

  manager.sendBrowserCommand = async (method, params) => {
    assert.equal(method, "Target.createTarget");
    assert.equal(params.url, "https://example.com/docs");
    return { targetId: "target-2" };
  };
  manager.listTargets = async () => [
    {
      targetId: "target-2",
      type: "page",
      title: "Docs",
      url: "https://example.com/docs",
      attached: false,
      webSocketDebuggerUrl: "ws://127.0.0.1/devtools/page/target-2",
    },
  ];

  const target = await manager.createTab("https://example.com/docs");

  assert.equal(target.browserFamily, "chromium");
  assert.equal(target.targetId, "target-2");
  assert.equal(target.title, "Docs");
});

test("CdpSessionManager closeTarget removes attached sessions for the closed tab", async () => {
  const manager = new CdpSessionManager({
    browserFamily: "chromium",
    cdpBaseUrl: "http://127.0.0.1:9222",
    eventBufferSize: 200,
  });

  const affectedSession = {
    id: "session-1",
    target: { targetId: "target-1" },
    markClosedCalled: false,
    markClosed() {
      this.markClosedCalled = true;
    },
  };
  manager.sessions.set(affectedSession.id, affectedSession);
  manager.sessions.set("session-2", {
    id: "session-2",
    target: { targetId: "target-2" },
    markClosed() {},
  });

  manager.sendBrowserCommand = async (method, params) => {
    assert.equal(method, "Target.closeTarget");
    assert.equal(params.targetId, "target-1");
    return { success: true };
  };

  const result = await manager.closeTarget("target-1");

  assert.equal(result.closed, true);
  assert.deepEqual(result.detachedSessions, [{ sessionId: "session-1" }]);
  assert.equal(affectedSession.markClosedCalled, true);
  assert.equal(manager.sessions.has("session-1"), false);
  assert.equal(manager.sessions.has("session-2"), true);
});

test("CdpSessionManager waitFor resolves when the selector becomes visible", async () => {
  const manager = new CdpSessionManager({
    browserFamily: "chromium",
    cdpBaseUrl: "http://127.0.0.1:9222",
    eventBufferSize: 200,
  });

  let attempt = 0;
  manager.inspectElement = async (_sessionId, selector) => {
    attempt += 1;
    return {
      browserFamily: "chromium",
      selector,
      found: attempt >= 2,
      node: attempt >= 2 ? { visible: true } : null,
    };
  };

  const result = await manager.waitFor("session-1", {
    selector: "#app",
    state: "visible",
    timeoutMs: 50,
    pollIntervalMs: 1,
  });

  assert.equal(result.matched, true);
  assert.equal(result.element.selector, "#app");
  assert.equal(result.element.found, true);
  assert.equal(result.attempts, 2);
});

test("CdpSession auto-dismisses alert dialogs via Page.handleJavaScriptDialog", () => {
  const session = new CdpSession(
    {
      targetId: "target-1",
      title: "Example",
      url: "https://example.com",
      webSocketDebuggerUrl: "ws://127.0.0.1/devtools/page/target-1",
    },
    { config: { browserFamily: "chromium" } },
  );

  const sentCommands = [];
  session.send = async (method, params) => {
    sentCommands.push({ method, params });
    return {};
  };

  session.bufferEvent("Page.javascriptDialogOpening", {
    type: "alert",
    message: "Hello!",
  });

  assert.equal(sentCommands.length, 1);
  assert.equal(sentCommands[0].method, "Page.handleJavaScriptDialog");
  assert.equal(sentCommands[0].params.accept, true);

  const dialogEvent = session.bufferedEvents.find(
    (e) => e.kind === "dialog" && e.phase === "opened",
  );
  assert.ok(dialogEvent);
  assert.equal(dialogEvent.dialogType, "alert");
  assert.equal(dialogEvent.message, "Hello!");
});

test("CdpSession auto-dismisses confirm dialogs with accept=true", () => {
  const session = new CdpSession(
    {
      targetId: "target-1",
      title: "Example",
      url: "https://example.com",
      webSocketDebuggerUrl: "ws://127.0.0.1/devtools/page/target-1",
    },
    { config: { browserFamily: "chromium" } },
  );

  const sentCommands = [];
  session.send = async (method, params) => {
    sentCommands.push({ method, params });
    return {};
  };

  session.bufferEvent("Page.javascriptDialogOpening", {
    type: "confirm",
    message: "Are you sure?",
  });

  assert.equal(sentCommands[0].params.accept, true);
});

test("CdpSession auto-dismisses prompt dialogs with accept=false", () => {
  const session = new CdpSession(
    {
      targetId: "target-1",
      title: "Example",
      url: "https://example.com",
      webSocketDebuggerUrl: "ws://127.0.0.1/devtools/page/target-1",
    },
    { config: { browserFamily: "chromium" } },
  );

  const sentCommands = [];
  session.send = async (method, params) => {
    sentCommands.push({ method, params });
    return {};
  };

  session.bufferEvent("Page.javascriptDialogOpening", {
    type: "prompt",
    message: "Enter value:",
    defaultPrompt: "default",
  });

  assert.equal(sentCommands[0].params.accept, false);
});

test("CdpSession answers dialogs as set_dialog_answers says", () => {
  const session = new CdpSession(
    {
      targetId: "target-1",
      title: "Example",
      url: "https://example.com",
      webSocketDebuggerUrl: "ws://127.0.0.1/devtools/page/target-1",
    },
    { config: { browserFamily: "chromium" } },
  );
  const sentCommands = [];
  session.send = async (method, params) => {
    sentCommands.push({ method, params });
    return {};
  };

  const set = session.setDialogAnswers({ confirm: "dismiss" });
  session.setDialogAnswers({
    prompt: "accept",
    promptText: "Ada",
    once: true,
  });
  for (const type of ["confirm", "prompt", "prompt"]) {
    session.bufferEvent("Page.javascriptDialogOpening", {
      type,
      message: "?",
      defaultPrompt: "default",
    });
  }

  assert.equal(set.sessionId, session.id);
  assert.equal(set.confirm, "dismiss");
  assert.deepEqual(
    sentCommands.map((command) => command.params),
    [{ accept: false }, { accept: true, promptText: "Ada" }, { accept: false }],
  );
});

test("CdpSessionManager gives a tab's sessions one set of dialog answers", async () => {
  const manager = new CdpSessionManager({
    browserFamily: "chromium",
    cdpBaseUrl: "http://127.0.0.1:9222",
    eventBufferSize: 200,
  });
  const target = {
    targetId: "target-1",
    title: "Example",
    url: "https://example.com",
    webSocketDebuggerUrl: "ws://127.0.0.1/devtools/page/target-1",
  };
  manager.listTargets = async () => [target];
  const connect = CdpSession.prototype.connect;
  CdpSession.prototype.connect = async () => {};
  try {
    const { sessionId } = await manager.attachToTarget("target-1");
    await manager.setDialogAnswers(sessionId, { confirm: "dismiss" });
    await manager.attachToTarget("target-1");
  } finally {
    CdpSession.prototype.connect = connect;
  }
  const [first, second] = [...manager.sessions.values()];

  assert.equal(second.dialogAnswers.confirm.accept, false);
  await manager.setDialogAnswers(second.id, { prompt: "accept", once: true });
  assert.equal(first.dialogAnswers, second.dialogAnswers);
  assert.equal(first.dialogAnswers.once.prompt.accept, true);
});

test("CdpSessionManager shares dialog answers between attaches to one tab in flight", async () => {
  const manager = new CdpSessionManager({
    browserFamily: "chromium",
    cdpBaseUrl: "http://127.0.0.1:9222",
    eventBufferSize: 200,
  });
  manager.listTargets = async () => [
    {
      targetId: "target-1",
      title: "Example",
      url: "https://example.com",
      webSocketDebuggerUrl: "ws://127.0.0.1/devtools/page/target-1",
    },
  ];
  const connect = CdpSession.prototype.connect;
  CdpSession.prototype.connect = () =>
    new Promise((resolve) => setTimeout(resolve, 10));
  try {
    await Promise.all([
      manager.attachToTarget("target-1"),
      manager.attachToTarget("target-1"),
    ]);
  } finally {
    CdpSession.prototype.connect = connect;
  }
  const [first, second] = [...manager.sessions.values()];

  assert.equal(first.dialogAnswers, second.dialogAnswers);
  assert.equal(manager.attachingDialogAnswers.size, 0);
});

test("CdpSessionManager auto-discovers a loopback CDP endpoint when using the default port", async () => {
  const manager = new CdpSessionManager({
    browserFamily: "edge",
    cdpBaseUrl: "http://127.0.0.1:9222",
    eventBufferSize: 200,
  });

  manager.fetchJsonAt = async (baseUrl, pathname) => {
    if (pathname === "/json/version") {
      if (baseUrl === "http://127.0.0.1:9222") {
        throw new Error("connection refused");
      }

      if (baseUrl === "http://127.0.0.1:9223") {
        return {
          Browser: "Edg/145.0.0.0",
          "Protocol-Version": "1.3",
          "User-Agent": "test-agent",
          webSocketDebuggerUrl: "ws://127.0.0.1:9223/devtools/browser/test",
        };
      }
    }

    if (pathname === "/json/list" && baseUrl === "http://127.0.0.1:9223") {
      return [
        {
          id: "target-1",
          type: "page",
          title: "Example",
          url: "https://example.com",
          attached: false,
          webSocketDebuggerUrl: "ws://127.0.0.1:9223/devtools/page/target-1",
        },
      ];
    }

    throw new Error(`Unexpected request: ${baseUrl}${pathname}`);
  };

  const status = await manager.getBrowserStatus();
  const targets = await manager.listTargets();

  assert.equal(status.available, true);
  assert.equal(status.endpoint, "http://127.0.0.1:9223");
  assert.equal(targets[0].targetId, "target-1");
});

test("CdpSessionManager re-discovers a loopback CDP endpoint when the cached port stops responding", async () => {
  const manager = new CdpSessionManager({
    browserFamily: "chromium",
    cdpBaseUrl: "http://127.0.0.1:9222",
    eventBufferSize: 200,
  });

  let activePort = "9223";
  manager.fetchJsonAt = async (baseUrl, pathname) => {
    const port = new URL(baseUrl).port;
    if (port !== activePort) {
      throw new Error(`connection refused at ${baseUrl}`);
    }

    if (pathname === "/json/version") {
      return {
        Browser: "Chrome/145.0.0.0",
        "Protocol-Version": "1.3",
        "User-Agent": "test-agent",
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/test`,
      };
    }

    if (pathname === "/json/list") {
      return [
        {
          id: `target-${port}`,
          type: "page",
          title: `Example ${port}`,
          url: "https://example.com",
          attached: false,
          webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/target-${port}`,
        },
      ];
    }

    throw new Error(`Unexpected request: ${baseUrl}${pathname}`);
  };

  const initialStatus = await manager.getBrowserStatus();
  activePort = "9224";
  const targets = await manager.listTargets();
  const updatedStatus = await manager.getBrowserStatus();

  assert.equal(initialStatus.endpoint, "http://127.0.0.1:9223");
  assert.equal(targets[0].targetId, "target-9224");
  assert.equal(updatedStatus.endpoint, "http://127.0.0.1:9224");
});

test("CdpSessionManager skips the cached loopback endpoint when only the follow-up request fails", async () => {
  const manager = new CdpSessionManager({
    browserFamily: "chromium",
    cdpBaseUrl: "http://127.0.0.1:9222",
    eventBufferSize: 200,
  });

  manager.fetchJsonAt = async (baseUrl, pathname) => {
    const port = new URL(baseUrl).port;
    if (pathname === "/json/version") {
      if (port === "9222") {
        throw new Error("connection refused");
      }

      return {
        Browser: "Chrome/145.0.0.0",
        "Protocol-Version": "1.3",
        "User-Agent": "test-agent",
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/test`,
      };
    }

    if (pathname === "/json/list") {
      if (port === "9223") {
        throw new Error("stale browser endpoint");
      }

      if (port === "9224") {
        return [
          {
            id: "target-9224",
            type: "page",
            title: "Recovered",
            url: "https://example.com",
            attached: false,
            webSocketDebuggerUrl:
              "ws://127.0.0.1:9224/devtools/page/target-9224",
          },
        ];
      }
    }

    throw new Error(`Unexpected request: ${baseUrl}${pathname}`);
  };

  const initialStatus = await manager.getBrowserStatus();
  const targets = await manager.listTargets();
  const updatedStatus = await manager.getBrowserStatus();

  assert.equal(initialStatus.endpoint, "http://127.0.0.1:9223");
  assert.equal(targets[0].targetId, "target-9224");
  assert.equal(updatedStatus.endpoint, "http://127.0.0.1:9224");
});

function createInputSession(pageActions) {
  const session = new CdpSession(
    {
      targetId: "target-1",
      title: "Example",
      url: "https://example.com",
      webSocketDebuggerUrl: "ws://127.0.0.1/devtools/page/target-1",
    },
    { config: { browserFamily: "chromium" } },
  );

  const sentCommands = [];
  const runActions = [];
  // Asked once before the first input, and listed apart, so a test's
  // commands are the input it sends.
  const asFront = [];
  session.send = async (method, params) => {
    if (method === "Emulation.setFocusEmulationEnabled") {
      asFront.push(params);
      return {};
    }
    sentCommands.push({ method, params });
    return {};
  };
  session.runPageAction = async (payload) => {
    runActions.push(payload.action);
    return pageActions[payload.action](payload);
  };

  return { session, sentCommands, runActions, asFront };
}

const pointerTarget = (payload) => ({
  found: true,
  selector: payload.selector,
  point: { x: 70, y: 40 },
  receivesEvents: true,
  obscuredBy: null,
  node: { tagName: "BUTTON" },
});

test("CdpSession element screenshots clip in page coordinates on a scrolled page", async () => {
  const { session, sentCommands } = createInputSession({
    inspect: () => ({
      found: true,
      node: { box: { x: 20, y: 30, width: 200, height: 100 } },
    }),
  });
  session.send = async (method, params) => {
    sentCommands.push({ method, params });
    if (method === "Page.getLayoutMetrics") {
      return {
        cssLayoutViewport: { pageX: 5, pageY: 400 },
        layoutViewport: { pageX: 10, pageY: 800 },
      };
    }
    if (method === "Page.captureScreenshot") {
      return { data: "aGk=" };
    }
    return {};
  };

  const result = await session.takeScreenshot("png", { selector: "#card" });

  const capture = sentCommands.find(
    (command) => command.method === "Page.captureScreenshot",
  );
  // The page is scrolled 400 CSS pixels down: the clip moves with it.
  assert.deepEqual(capture.params.clip, {
    x: 25,
    y: 430,
    width: 200,
    height: 100,
    scale: 1,
  });
  // The result keeps the viewport box, which input coordinates use.
  assert.deepEqual(result.clip, {
    x: 20,
    y: 30,
    width: 200,
    height: 100,
    scale: 1,
  });
  assert.equal(result.scope, "element");
});

test("CdpSession element screenshots ask the page for its scroll on Chromium without CSS-pixel metrics", async () => {
  const { session, sentCommands } = createInputSession({
    inspect: () => ({
      found: true,
      node: { box: { x: 20, y: 30, width: 200, height: 100 } },
    }),
  });
  session.send = async (method, params) => {
    sentCommands.push({ method, params });
    if (method === "Page.getLayoutMetrics") {
      // Device pixels at 200% zoom: not to be used.
      return { layoutViewport: { pageX: 10, pageY: 800 } };
    }
    if (method === "Runtime.evaluate") {
      return { result: { value: [5, 400] } };
    }
    if (method === "Page.captureScreenshot") {
      return { data: "aGk=" };
    }
    return {};
  };

  await session.takeScreenshot("png", { selector: "#card" });

  const capture = sentCommands.find(
    (command) => command.method === "Page.captureScreenshot",
  );
  assert.deepEqual([capture.params.clip.x, capture.params.clip.y], [25, 430]);
});

test("CdpSession holds a reaction on an attached tab to its own leave, and the caller's calls to nothing", async () => {
  const { session, sentCommands } = createInputSession({
    pointer_target: pointerTarget,
    select: () => ({ found: true }),
  });
  const top = (url) =>
    session.bufferEvent("Page.frameNavigated", { frame: { id: "top", url } });
  const pin = {
    origin: "https://mail.example",
    urlPrefix: "https://mail.example/mail/u/0",
  };
  const ended = new AbortController();
  const turns = new TabTurns();
  const turn = await turns.take("tab-1", {
    leave: { signal: ended.signal, pin },
  });

  // Outside the pin, by the browser's word: nothing of the reaction is
  // sent, and the page is not asked to aim or set anything.
  top("https://evil.example/mail/u/0/inbox");
  await assert.rejects(
    turn.run(() => session.click("button.cta")),
    (error) => {
      assert.match(error.message, /outside the pages its watch is pinned to/);
      assert.equal(error.code, "NOTHING_SENT");
      return true;
    },
  );
  await assert.rejects(
    turn.run(() => session.select("#pick", { value: "a" })),
    /outside/,
  );
  assert.deepEqual(sentCommands, []);
  // The caller's own call on the same session is not held to the pin.
  assert.equal((await session.click("button.cta")).clicked, true);
  assert.equal(typeof session.inputRecovery(), "function");
  sentCommands.length = 0;

  // Inside it the reaction acts, never brings the tab to the front, and
  // the page is told the pin for its own check.
  top("https://mail.example/mail/u/0/inbox");
  assert.equal(
    (await turn.run(() => session.click("button.cta"))).clicked,
    true,
  );
  assert.equal(
    turn.run(() => session.inputRecovery()),
    null,
  );
  assert.deepEqual(
    turn.run(() => session.fence().pin),
    pin,
  );
  assert.equal(session.fence(), null);

  // An action that is still under way when the turn is over sends
  // nothing more: not its release either.
  sentCommands.length = 0;
  const send = session.send;
  const types = [];
  session.send = async (method, params) => {
    types.push(params?.type ?? method);
    if (params?.type === "mousePressed") {
      turn.release();
    }
    return send(method, params);
  };
  await assert.rejects(
    turn.run(() => session.click("button.cta")),
    /nothing more is sent for this reaction/,
  );
  assert.deepEqual(
    types.filter((type) => type.startsWith("mouse")),
    ["mouseMoved", "mousePressed"],
  );
  session.send = send;
  // And nothing is asked of the page for it.
  await assert.rejects(
    turn.run(() => session.select("#pick", { value: "a" })),
    /nothing more is sent for this reaction/,
  );
  // The session is the caller's again.
  assert.equal((await session.click("button.cta")).clicked, true);

  // A watch that has ended: the same for a reaction that still has the tab.
  const next = await turns.take("tab-1", {
    leave: { signal: ended.signal, pin },
  });
  ended.abort();
  await assert.rejects(
    next.run(() => session.click("button.cta")),
    /nothing more is sent for this reaction/,
  );
  next.release();
  assert.equal((await session.click("button.cta")).clicked, true);
});

test("CdpSession sends nothing more for a reaction whose time is up, and begins nothing for a call whose work has ended", async () => {
  const { session } = createInputSession({ pointer_target: pointerTarget });
  const turns = new TabTurns();
  // The time of the turn is up, and nobody has taken the leave away yet.
  const turn = await turns.take("tab-1", { limitMs: 0 });
  await assert.rejects(
    turn.run(() => session.click("button.cta")),
    /nothing more is sent for this reaction/,
  );
  turn.release();

  // A click that its call gave up waiting for: the press is on its way
  // when the call's work ends.
  const send = session.send;
  const types = [];
  let pressed;
  const press = new Promise((resolve) => {
    pressed = resolve;
  });
  let letGo;
  const holding = new Promise((resolve) => {
    letGo = resolve;
  });
  session.send = async (method, params) => {
    types.push(params?.type ?? method);
    if (params?.type === "mousePressed") {
      pressed();
      await holding;
    }
    return send(method, params);
  };
  let click;
  let later;
  await turns.runCall(async () => {
    click = session.click("button.cta");
    click.catch(() => {});
    // Something else the call would have done next.
    later = holding.then(() => session.click("button.cta"));
    later.catch(() => {});
    await press;
  });
  letGo();
  // The button that is down is let go; nothing new is begun.
  await click;
  await assert.rejects(later, /nothing more is sent for this call/);
  assert.deepEqual(
    types.filter((type) => type.startsWith("mouse")),
    ["mouseMoved", "mousePressed", "mouseReleased"],
  );
  session.send = send;
  // A call of its own is as ever.
  assert.equal(
    (await turns.runCall(() => session.click("button.cta"))).clicked,
    true,
  );
});

test("CdpSession asks the page to aim or set nothing, and brings no tab to the front, for a call whose work has ended", async () => {
  const session = new CdpSession(
    {
      targetId: "target-1",
      title: "Example",
      url: "https://example.com",
      webSocketDebuggerUrl: "ws://127.0.0.1/devtools/page/target-1",
    },
    { config: { browserFamily: "chromium" } },
  );
  const asked = [];
  session.evaluateRuntime = async (expression) => {
    asked.push(expression);
    return { result: { value: JSON.stringify({ found: true }) } };
  };
  const sent = [];
  session.send = async (method) => {
    sent.push(method);
    return {};
  };
  const turns = new TabTurns();
  let rest;
  let recover;
  let leave;
  const gone = new Promise((resolve) => {
    leave = resolve;
  });
  // A call of its own may bring its tab to the front.
  await turns.runCall(() => session.inputRecovery()());
  assert.deepEqual(sent, ["Page.bringToFront"]);
  sent.length = 0;
  await turns.runCall(async () => {
    // What the call would do next, once what it waits for answers.
    rest = gone.then(async () => [
      await session
        .runPageAction({ action: "prepare_type", selector: "#date" })
        .then(
          () => "prepared",
          (error) => error.message,
        ),
      // Reading the page is no input.
      await session
        .runPageAction({ action: "inspect", selector: "#date" })
        .then(
          () => "inspected",
          (error) => error.message,
        ),
    ]);
    // The retry that brings the tab to the front when input did not
    // arrive, run when the check that asks for it answers.
    const bringToFront = session.inputRecovery();
    recover = gone.then(() => bringToFront());
    recover.catch(() => {});
  });
  leave();
  const [prepared, inspected] = await rest;
  assert.match(prepared, /nothing more is sent for this call/);
  assert.equal(inspected, "inspected");
  assert.equal(asked.length, 1);
  await assert.rejects(recover, /nothing more is sent for this call/);
  assert.equal(sent.includes("Page.bringToFront"), false);
});

test("CdpSession keeps a call on its tab for the button it has down, each click for itself, and for nothing once the click is over", async () => {
  const { session } = createInputSession({ pointer_target: pointerTarget });
  const turns = new TabTurns();
  const send = session.send;
  const idle = async () => {
    const startedAt = Date.now();
    (await turns.take("tab-1")).release();
    return Date.now() - startedAt;
  };

  // A press the browser refuses: nothing is down, and nothing is held.
  session.send = async (method, params) => {
    if (params?.type === "mousePressed") {
      throw new Error("Target closed");
    }
    return send(method, params);
  };
  await turns
    .runCall(async () => {
      turns.enter("tab-1");
      await session.click("button.cta");
    })
    .catch(() => {});
  assert.ok((await idle()) < 500, "a failed press holds the tab for nothing");

  // A press whose answer is late: its call's work ends, another call
  // clicks through the same session meanwhile, and the first call is
  // still on the tab until its own button is let go.
  let answer;
  const late = new Promise((resolve) => {
    answer = resolve;
  });
  let first = true;
  session.send = async (method, params) => {
    if (params?.type === "mousePressed" && first) {
      first = false;
      await late;
    }
    return send(method, params);
  };
  let slow;
  await turns.runCall(async () => {
    turns.enter("tab-1");
    slow = session.click("button.cta");
    slow.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  await turns.runCall(async () => {
    turns.enter("tab-1");
    await session.click("button.cta", { button: "right" });
  });
  let taken = false;
  const taking = turns.take("tab-1").then((turn) => {
    taken = true;
    return turn;
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(taken, false, "the first call still has its button down");
  answer();
  await slow;
  (await taking).release();
  session.send = send;
  assert.equal(turns.tabs.size, 0);
});

test("CdpSession tells the page a reaction's pin, and asks nothing of the page for a reaction whose turn is over", async () => {
  const session = new CdpSession(
    {
      targetId: "target-1",
      title: "Example",
      url: "https://example.com",
      webSocketDebuggerUrl: "ws://127.0.0.1/devtools/page/target-1",
    },
    { config: { browserFamily: "chromium" } },
  );
  // What the page is asked to run, with the page's answer stubbed.
  const asked = [];
  session.evaluateRuntime = async (expression) => {
    asked.push(expression);
    return { result: { value: JSON.stringify({ found: true }) } };
  };
  const pin = {
    origin: "https://mail.example",
    urlPrefix: "https://mail.example/mail/u/0",
  };
  const turns = new TabTurns();
  const turn = await turns.take("tab-1", { leave: { pin } });

  await session.runPageAction({ action: "pointer_target", selector: "#a" });
  assert.equal(asked.length, 1);
  // A call of the caller's own: the page is told no pin.
  assert.doesNotMatch(asked[0], /"actWithin":/);
  await turn.run(() =>
    session.runPageAction({ action: "pointer_target", selector: "#a" }),
  );
  assert.equal(asked.length, 2);
  // In what the page's script is called with, not in its source.
  assert.ok(
    asked[1].includes(`"actWithin":${JSON.stringify(pin)}`),
    asked[1].slice(-300),
  );
  // Nothing is aimed into a frame for a reaction.
  const framed = await turn.run(() =>
    session.runPageAction({ action: "pointer_target", selector: "ref=f1e2" }),
  );
  assert.match(framed.error, /nothing is sent into a frame there/);
  assert.equal(asked.length, 2);

  turn.release();
  await assert.rejects(
    turn.run(() =>
      session.runPageAction({ action: "pointer_target", selector: "#a" }),
    ),
    /nothing more is sent for this reaction/,
  );
  assert.equal(asked.length, 2);
});

test("CdpSessionManager dismisses a tab's confirms for a watch that acts there, and sets the answer back unless a call changed it", async () => {
  const manager = new CdpSessionManager({
    browserFamily: "chromium",
    cdpBaseUrl: "http://127.0.0.1:9222",
    cdpBaseUrls: ["http://127.0.0.1:9222"],
  });
  const { session } = createInputSession({});
  session.id = "session-1";
  manager.sessions.set("session-1", session);
  const before = session.dialogAnswers.confirm;
  assert.equal(before.accept, true);

  const restore = manager.dismissConfirms("session-1");
  assert.equal(session.dialogAnswers.confirm.accept, false);
  // An answer for the next dialog alone is the caller's, and stays.
  manager.getSession("session-1").setDialogAnswers({
    confirm: "accept",
    once: true,
  });
  assert.equal(session.dialogAnswers.once.confirm.accept, true);
  assert.equal(session.dialogAnswers.confirm.accept, false);
  restore();
  assert.equal(session.dialogAnswers.confirm, before);
  // Set back once only.
  session.dialogAnswers.confirm = { accept: false };
  restore();
  assert.equal(session.dialogAnswers.confirm.accept, false);

  // A call that set the standing answer while the watch lived is left
  // alone, whichever way it set it.
  for (const choice of ["accept", "dismiss"]) {
    const again = manager.dismissConfirms("session-1");
    manager.getSession("session-1").setDialogAnswers({ confirm: choice });
    const chosen = session.dialogAnswers.confirm;
    again();
    assert.equal(session.dialogAnswers.confirm, chosen);
  }

  // Where the browser says the tab is, and whether it treats it as
  // focused.
  assert.equal(manager.tabAddress("session-1"), null);
  session.bufferEvent("Page.frameNavigated", {
    frame: { id: "top", url: "https://example.com/inbox?x=1" },
  });
  assert.equal(
    manager.tabAddress("session-1"),
    "https://example.com/inbox?x=1",
  );
});

test("CdpSession waits for the page to be drawn before an element screenshot when reaching the element scrolled it", async () => {
  for (const scrolls of [true, false]) {
    let scrolled = false;
    const inspections = [];
    const { session, sentCommands } = createInputSession({
      inspect: ({ scrollIntoView }) => {
        inspections.push(scrollIntoView);
        // Reaching the element moves the page, or finds it in view. On
        // that scroll the page folds a header away, which moves the
        // element up by 10.
        const moved = scrolled;
        scrolled = scrolls;
        return {
          found: true,
          node: { box: { x: 20, y: moved ? 20 : 30, width: 200, height: 100 } },
        };
      },
    });
    session.send = async (method, params) => {
      sentCommands.push({ method, params });
      if (method === "Page.getLayoutMetrics") {
        return { cssLayoutViewport: { pageX: 0, pageY: scrolled ? 2000 : 0 } };
      }
      if (method === "Page.captureScreenshot") {
        return { data: "aGk=" };
      }
      return {};
    };

    const result = await session.takeScreenshot("png", { selector: "#card" });

    const drawn = sentCommands.filter(
      ({ method, params }) =>
        method === "Runtime.evaluate" &&
        /requestAnimationFrame/.test(params.expression),
    );
    // Two frames, with a way out for a tab that draws none.
    assert.equal(drawn.length, scrolls ? 1 : 0);
    const capture = sentCommands.find(
      ({ method }) => method === "Page.captureScreenshot",
    );
    if (scrolls) {
      assert.equal(drawn[0].params.awaitPromise, true);
      assert.match(drawn[0].params.expression, /setTimeout/);
      // Before the picture is taken, not after.
      assert.ok(sentCommands.indexOf(drawn[0]) < sentCommands.indexOf(capture));
      // And the element is measured again, where it is by then, without
      // scrolling a second time.
      assert.deepEqual(inspections, [true, false]);
      assert.equal(capture.params.clip.y, 2020);
      assert.equal(result.clip.y, 20);
    } else {
      assert.deepEqual(inspections, [true]);
      assert.equal(capture.params.clip.y, 30);
    }
  }
});

test("CdpSession takes the element screenshot all the same when the page cannot say it was drawn", async () => {
  let scrolled = false;
  let asked = 0;
  const { session, sentCommands } = createInputSession({
    inspect: () => {
      scrolled = true;
      return {
        found: true,
        node: { box: { x: 20, y: 30, width: 200, height: 100 } },
      };
    },
  });
  session.send = async (method, params) => {
    sentCommands.push({ method, params });
    if (method === "Page.getLayoutMetrics") {
      return { cssLayoutViewport: { pageX: 0, pageY: scrolled ? 500 : 0 } };
    }
    if (method === "Runtime.evaluate") {
      asked += 1;
      throw new Error("Execution context was destroyed");
    }
    if (method === "Page.captureScreenshot") {
      return { data: "aGk=" };
    }
    return {};
  };
  const result = await session.takeScreenshot("png", { selector: "#card" });
  // The wait was tried and failed, and the picture was taken after it.
  assert.equal(asked, 1);
  assert.equal(result.scope, "element");
  assert.equal(sentCommands.at(-1).method, "Page.captureScreenshot");
});

test("CdpSession click dispatches trusted mouse events at the element center", async () => {
  const { session, sentCommands } = createInputSession({
    pointer_target: pointerTarget,
  });

  const result = await session.click("button.cta");

  assert.equal(result.clicked, true);
  assert.deepEqual(
    sentCommands.map(({ method, params }) => [
      method,
      params.type,
      params.x,
      params.y,
      params.button,
    ]),
    [
      ["Input.dispatchMouseEvent", "mouseMoved", 70, 40, undefined],
      ["Input.dispatchMouseEvent", "mousePressed", 70, 40, "left"],
      ["Input.dispatchMouseEvent", "mouseReleased", 70, 40, "left"],
    ],
  );
});

test("CdpSession click refuses to click an element covered by another one", async () => {
  const { session, sentCommands } = createInputSession({
    pointer_target: (payload) => ({
      ...pointerTarget(payload),
      receivesEvents: false,
      obscuredBy: { tagName: "DIV", id: "modal", className: null },
    }),
  });

  await assert.rejects(session.click("button.cta"), /covered by <div#modal>/);
  assert.equal(sentCommands.length, 0);
});

test("CdpSession click returns not-found results without dispatching input", async () => {
  const { session, sentCommands } = createInputSession({
    pointer_target: (payload) => ({ found: false, selector: payload.selector }),
  });

  const result = await session.click("#missing");

  assert.equal(result.found, false);
  assert.equal(sentCommands.length, 0);
});

// A page probe that sees no input for the first `dropped` readings, as when
// Chrome acknowledges input it never delivers.
function inputProbe({ dropped = 0, conclusive = true, node = null } = {}) {
  const readings = [];
  return {
    readings,
    input_probe(payload) {
      readings.push({ token: payload.token, disarm: payload.disarm });
      const delivered = readings.length > dropped;
      return { armed: true, delivered, conclusive, node };
    },
  };
}

test("CdpSession installs the input recorder for new documents and the current one", async () => {
  const { session, sentCommands } = createInputSession({});

  await session.installInputRecorder();

  assert.deepEqual(
    sentCommands.map(({ method }) => method),
    ["Page.addScriptToEvaluateOnNewDocument", "Runtime.evaluate"],
  );
  assert.match(sentCommands[0].params.source, /\(true\)$/);
  assert.match(sentCommands[1].params.expression, /\(false\)$/);

  session.send = async () => {
    throw new Error("Page domain unavailable");
  };
  await session.installInputRecorder();
});

test("CdpSession click arms an input probe and reports the element it aimed at", async () => {
  const probe = inputProbe({ node: { tagName: "INPUT", checked: false } });
  let armed = null;
  const { session, sentCommands, runActions } = createInputSession({
    pointer_target: (payload) => {
      armed = payload.inputProbe;
      return { ...pointerTarget(payload), node: { checked: true } };
    },
    input_probe: probe.input_probe,
  });

  const result = await session.click("input[name=email]");

  assert.equal(typeof armed, "string");
  assert.deepEqual(runActions, ["pointer_target", "input_probe"]);
  assert.deepEqual(probe.readings, [{ token: armed, disarm: false }]);
  assert.equal(sentCommands.length, 3);
  assert.equal(result.clicked, true);
  assert.equal(result.resent, undefined);
  // As it was before the click; what it turned into is in the changes.
  assert.equal(result.node.checked, true);
});

test("CdpSession asks the browser once, before the first input, to treat the tab as focused", async () => {
  const { session } = createInputSession({
    pointer_target: pointerTarget,
  });
  const sent = [];
  session.send = async (method, params) => {
    sent.push(
      method === "Emulation.setFocusEmulationEnabled"
        ? `focused: ${params.enabled}`
        : params.type,
    );
    return {};
  };

  await session.click("button.cta");
  await session.hover("button.cta");
  await session.scroll({ selector: "button.cta", deltaY: 100 });

  assert.deepEqual(sent, [
    "focused: true",
    "mouseMoved",
    "mousePressed",
    "mouseReleased",
    "mouseMoved",
    "mouseWheel",
  ]);
});

test("CdpSession sends its input where the browser refuses to treat the tab as focused", async () => {
  const { session } = createInputSession({
    pointer_target: pointerTarget,
  });
  const sent = [];
  session.send = async (method, params) => {
    if (method === "Emulation.setFocusEmulationEnabled") {
      throw new Error("'Emulation.setFocusEmulationEnabled' wasn't found");
    }
    sent.push(params?.type ?? method);
    return {};
  };

  const result = await session.click("button.cta");

  assert.equal(result.clicked, true);
  assert.deepEqual(sent, ["mouseMoved", "mousePressed", "mouseReleased"]);
});

test("CdpSession asks again at the next input after the browser refused", async () => {
  const { session } = createInputSession({
    pointer_target: pointerTarget,
  });
  let asked = 0;
  session.send = async (method) => {
    if (method === "Emulation.setFocusEmulationEnabled") {
      asked += 1;
      if (asked === 1) {
        throw new Error("Target crashed");
      }
    }
    return {};
  };

  await session.hover("button.cta");
  assert.equal(asked, 1);
  // Refused: the next input asks again.
  await session.hover("button.cta");
  assert.equal(asked, 2);
  // Accepted: not asked again.
  await session.hover("button.cta");
  assert.equal(asked, 2);
});

test("CdpSession does not wait for long on a browser that never says it treats the tab as focused", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { session } = createInputSession({
    pointer_target: pointerTarget,
  });
  const sent = [];
  let asked = 0;
  let refuse;
  session.send = (method, params) => {
    if (method === "Emulation.setFocusEmulationEnabled") {
      asked += 1;
      return new Promise((resolve, reject) => {
        refuse = reject;
      });
    }
    sent.push(params?.type ?? method);
    return Promise.resolve({});
  };

  const clicking = session.click("button.cta");
  await Promise.resolve();
  assert.deepEqual(sent, []);
  t.mock.timers.tick(2000);
  assert.equal((await clicking).clicked, true);
  // Not asked, or waited for, again, also when the refusal comes late.
  refuse(new Error("too late"));
  await Promise.resolve();
  assert.equal((await session.hover("button.cta")).hovered, true);
  assert.equal(asked, 1);
  assert.deepEqual(sent, [
    "mouseMoved",
    "mousePressed",
    "mouseReleased",
    "mouseMoved",
  ]);
});

test("CdpSession click brings the tab to the front and resends a click the page never received", async () => {
  const probe = inputProbe({ dropped: 4 });
  const { session, sentCommands } = createInputSession({
    pointer_target: pointerTarget,
    input_probe: probe.input_probe,
  });

  const result = await session.click("button.cta");

  assert.equal(result.clicked, true);
  assert.equal(result.resent, true);
  assert.deepEqual(
    sentCommands.map(({ method, params }) => params?.type ?? method),
    [
      "mouseMoved",
      "mousePressed",
      "mouseReleased",
      "Page.bringToFront",
      "mouseMoved",
      "mousePressed",
      "mouseReleased",
    ],
  );
});

test("CdpSession neither brings a background tab to the front nor sends its click again", async () => {
  const probe = inputProbe({ dropped: 4 });
  const { session, sentCommands } = createInputSession({
    pointer_target: pointerTarget,
    input_probe: probe.input_probe,
  });
  session.background = { signal: null };

  await assert.rejects(
    session.click("button.cta"),
    /was not sent again: this tab stays in the background/,
  );
  assert.deepEqual(
    sentCommands.map(({ method, params }) => params?.type ?? method),
    ["mouseMoved", "mousePressed", "mouseReleased"],
  );
});

test("CdpSession sends nothing to a tab whose watch has ended", async () => {
  const { session, sentCommands, runActions } = createInputSession({
    pointer_target: pointerTarget,
    focus: () => ({ found: true, target: {} }),
    select: () => ({ found: true }),
  });
  const ended = new AbortController();
  session.background = { signal: ended.signal };

  // The watch ends while the click is looking for its element.
  session.runPageAction = async (payload) => {
    runActions.push(payload.action);
    ended.abort();
    return pointerTarget(payload);
  };
  await assert.rejects(session.click("button.cta"), /the watch .* has ended/);
  // The element was looked for, and the probe set for the click taken
  // out again.
  assert.deepEqual(runActions, ["pointer_target", "input_probe"]);
  // From here on the page is not asked to aim, focus or set anything
  // either.
  await assert.rejects(session.click("button.cta"), /has ended/);
  await assert.rejects(session.hover("button.cta"), /has ended/);
  await assert.rejects(session.pressKey("Enter", "#name"), /has ended/);
  await assert.rejects(session.type("#name", "Ada"), /has ended/);
  await assert.rejects(session.select("#pick", { value: "a" }), /has ended/);
  await assert.rejects(session.drag("button.cta", "button.cta"), /has ended/);
  await assert.rejects(
    session.scroll({ selector: "button.cta", deltaY: 10 }),
    /has ended/,
  );
  assert.deepEqual(runActions, ["pointer_target", "input_probe"]);
  assert.deepEqual(sentCommands, []);
});

test("CdpSession does not let a press that was sent become a click once the watch has ended", async () => {
  const { session } = createInputSession({ pointer_target: pointerTarget });
  const ended = new AbortController();
  session.background = { signal: ended.signal };
  const sent = [];
  session.send = async (method, params) => {
    sent.push(params?.type ?? method);
    if (params?.type === "mousePressed") {
      // The watch ends while the browser has the press.
      ended.abort();
    }
    return {};
  };

  await assert.rejects(session.click("button.cta"), /has ended/);
  assert.deepEqual(
    sent.filter((type) => type.startsWith("mouse")),
    ["mouseMoved", "mousePressed"],
  );
});

test("CdpSession sends nothing to a watch's tab that the browser says is outside the pin", async () => {
  const { session, sentCommands } = createInputSession({
    pointer_target: pointerTarget,
    select: () => ({ found: true }),
  });
  session.background = {
    signal: null,
    pin: {
      origin: "https://mail.example",
      urlPrefix: "https://mail.example/mail/u/0",
    },
  };
  const top = (url) =>
    session.bufferEvent("Page.frameNavigated", { frame: { id: "top", url } });

  // A tab whose address the browser has not told counts as outside, and
  // an action refused before it began says that it sent nothing.
  await assert.rejects(session.click("button.cta"), (error) => {
    assert.match(error.message, /outside/);
    assert.equal(error.code, "NOTHING_SENT");
    return true;
  });
  await assert.rejects(session.scroll({ deltaY: 100 }), /outside/);
  top("https://mail.example/mail/u/0/inbox");
  assert.equal((await session.click("button.cta")).clicked, true);
  sentCommands.length = 0;

  // The page answers as if it were inside the pin; the browser says the
  // tab is elsewhere.
  top("https://evil.example/mail/u/0/inbox");
  await assert.rejects(
    session.click("button.cta"),
    /outside the pages its watch is pinned to/,
  );
  await assert.rejects(session.select("#pick", { value: "a" }), /outside/);
  await assert.rejects(session.uploadFiles("#file", ["/tmp/a.txt"]), /outside/);
  assert.deepEqual(sentCommands, []);

  // A press that was sent inside the pin is let go, wherever its page has
  // moved to meanwhile; nothing new is begun there.
  top("https://mail.example/mail/u/0/inbox");
  const sent = [];
  session.send = async (method, params) => {
    sent.push(params?.type ?? method);
    if (params?.type === "mousePressed") {
      top("https://mail.example/elsewhere");
    }
    return {};
  };
  assert.equal((await session.click("button.cta")).clicked, true);
  assert.deepEqual(
    sent.filter((type) => type.startsWith("mouse")),
    ["mouseMoved", "mousePressed", "mouseReleased"],
  );
  await assert.rejects(session.click("button.cta"), /outside/);

  // A move inside the document counts when it is the top frame's.
  top("https://mail.example/mail/u/0/inbox");
  session.bufferEvent("Page.navigatedWithinDocument", {
    frameId: "child",
    url: "https://mail.example/elsewhere",
  });
  assert.equal((await session.hover("button.cta")).hovered, true);
  session.bufferEvent("Page.navigatedWithinDocument", {
    frameId: "top",
    url: "https://mail.example/mail/u/1/inbox",
  });
  await assert.rejects(session.hover("button.cta"), /outside/);
});

test("CdpSession lets go of no button for a drag that was refused before it pressed one", async () => {
  const { session } = createInputSession({ pointer_target: pointerTarget });
  session.background = {
    signal: null,
    pin: { origin: "https://mail.example", urlPrefix: null },
  };
  session.bufferEvent("Page.frameNavigated", {
    frame: { id: "top", url: "https://mail.example/inbox" },
  });
  const sent = [];
  session.send = async (method, params) => {
    sent.push(params?.type ?? method);
    // The tab leaves the pin while the drag is being set up.
    if (method === "Input.setInterceptDrags" && params.enabled) {
      session.bufferEvent("Page.frameNavigated", {
        frame: { id: "top", url: "https://evil.example/" },
      });
    }
    return {};
  };

  await assert.rejects(session.drag("button.cta", "button.cta"), /outside/);
  assert.deepEqual(
    sent.filter((type) => type.startsWith("mouse") || type.startsWith("drag")),
    [],
  );
});

test("CdpSession lets go of a modifier when the rest of a key press is refused", async () => {
  const { session } = createInputSession({
    focus: () => ({ found: true, target: {} }),
  });
  session.background = {
    signal: null,
    pin: { origin: "https://mail.example", urlPrefix: null },
  };
  session.bufferEvent("Page.frameNavigated", {
    frame: { id: "top", url: "https://mail.example/inbox" },
  });
  const sent = [];
  session.send = async (method, params) => {
    if (method !== "Input.dispatchKeyEvent") {
      return {};
    }
    sent.push(`${params.type} ${params.code}`);
    // The page moves on when Control goes down.
    if (sent.length === 1) {
      session.bufferEvent("Page.frameNavigated", {
        frame: { id: "top", url: "https://evil.example/" },
      });
    }
    return {};
  };

  await assert.rejects(session.pressKey("Control+A"), /outside/);
  assert.deepEqual(sent, ["rawKeyDown ControlLeft", "keyUp ControlLeft"]);
});

test("CdpSession keeps no raw headers or cookies among its events", () => {
  const { session } = createInputSession({});
  session.bufferEvent("Network.requestWillBeSentExtraInfo", {
    requestId: "1",
    headers: { Cookie: "sid=secret" },
    associatedCookies: [{ cookie: { name: "sid", value: "secret" } }],
  });
  session.bufferEvent("Network.webSocketWillSendHandshakeRequest", {
    requestId: "2",
    request: { headers: { Cookie: "sid=secret" } },
  });
  session.bufferEvent("Network.webSocketHandshakeResponseReceived", {
    requestId: "2",
    response: {
      status: 101,
      headersText: "Set-Cookie: sid=secret",
      requestHeaders: { Cookie: "sid=secret" },
    },
  });
  session.bufferEvent("Fetch.requestPaused", {
    requestId: "3",
    request: { url: "https://example.com/login", postData: "pw=secret" },
  });
  session.bufferEvent("Audits.issueAdded", {
    issue: {
      code: "CookieIssue",
      details: { cookieIssueDetails: { rawCookieLine: "sid=secret" } },
    },
  });

  assert.doesNotMatch(JSON.stringify(session.bufferedEvents), /secret/);
  // What is left of them is still there.
  assert.deepEqual(
    session.bufferedEvents.map(({ method, params }) => [
      method,
      params.requestId ?? params.issue.code,
    ]),
    [
      ["Network.requestWillBeSentExtraInfo", "1"],
      ["Network.webSocketWillSendHandshakeRequest", "2"],
      ["Network.webSocketHandshakeResponseReceived", "2"],
      ["Fetch.requestPaused", "3"],
      ["Audits.issueAdded", "CookieIssue"],
    ],
  );
  assert.equal(session.bufferedEvents[2].params.response.status, 101);
});

test("CdpSession sends nothing into a frame on the tab of a watch that acts", async () => {
  const { session, sentCommands } = createInputSession({});
  session.background = {
    signal: null,
    pin: { origin: "https://example.com", urlPrefix: null },
  };
  session.topUrl = "https://example.com/inbox";
  // The real page-action runner, which is where frames are told apart.
  delete session.runPageAction;

  const result = await session.click("ref=f1e3");
  assert.equal(result.found, false);
  assert.match(result.error, /nothing is sent into a frame there/);
  assert.deepEqual(sentCommands, []);
});

test("CdpSessionManager makes a tab one that is acted on in the background, for every session on it", async () => {
  const manager = new CdpSessionManager({
    browserFamily: "chromium",
    cdpBaseUrl: "http://127.0.0.1:9222",
  });
  const sessionOn = (id, targetId) => {
    const { session } = createInputSession({});
    session.id = id;
    session.target.targetId = targetId;
    manager.sessions.set(id, session);
    return session;
  };
  const own = sessionOn("s1", "tab-1");
  const second = sessionOn("s2", "tab-1");
  const other = sessionOn("s3", "tab-2");
  const ended = new AbortController();
  const pin = { origin: "https://example.com", urlPrefix: null };

  assert.equal(
    await manager.actInBackground("s1", { signal: ended.signal, pin }),
    true,
  );
  assert.equal(own.background.pin, pin);
  assert.equal(second.background, own.background);
  assert.equal(other.background, null);
  // Nobody is there to read a confirm.
  assert.deepEqual(own.dialogAnswers.confirm, { accept: false });
  // No way to bring it to the front, and none to send input twice.
  assert.equal(own.inputRecovery(), null);
  assert.equal(typeof other.inputRecovery(), "function");

  // Kept while a session is on the tab, dropped with the last one.
  manager.sessions.delete("s1");
  manager.forgetBackgroundTab("tab-1");
  assert.equal(manager.backgroundTabs.has("tab-1"), true);
  manager.sessions.delete("s2");
  manager.forgetBackgroundTab("tab-1");
  assert.equal(manager.backgroundTabs.has("tab-1"), false);
});

test("CdpSessionManager does not agree to act in the background where a file chooser could still open", async () => {
  const manager = new CdpSessionManager({
    browserFamily: "chromium",
    cdpBaseUrl: "http://127.0.0.1:9222",
  });
  const { session } = createInputSession({});
  session.id = "s1";
  manager.sessions.set("s1", session);
  session.send = async (method) => {
    if (method === "Page.setInterceptFileChooserDialog") {
      throw new Error("not supported");
    }
    return {};
  };

  assert.equal(await manager.actInBackground("s1"), false);
});

test("CdpSession click reports an error when the browser never delivers the click", async () => {
  const probe = inputProbe({ dropped: Infinity });
  const { session, sentCommands } = createInputSession({
    pointer_target: pointerTarget,
    input_probe: probe.input_probe,
  });

  await assert.rejects(session.click("button.cta"), (error) => {
    assert.equal(error.code, "INPUT_NOT_DELIVERED");
    assert.match(
      error.message,
      /^The click on "button\.cta" was sent twice, but the browser delivered no input events to the page/,
    );
    return true;
  });
  assert.equal(
    sentCommands.filter(({ method }) => method === "Input.dispatchMouseEvent")
      .length,
    6,
  );
  assert.equal(probe.readings.at(-1).disarm, true);
});

test("CdpSession click never resends when page listeners could have hidden the click", async () => {
  const probe = inputProbe({ dropped: Infinity, conclusive: false });
  const { session, sentCommands } = createInputSession({
    pointer_target: pointerTarget,
    input_probe: probe.input_probe,
  });

  await assert.rejects(session.click("button.cta"), {
    code: "INPUT_NOT_DELIVERED",
    message:
      /^The click on "button\.cta" was sent, but no input events reached the page, so it most likely had no effect\. It was not sent again/,
  });
  assert.equal(sentCommands.length, 3);
  assert.equal(probe.readings.at(-1).disarm, true);
});

test("CdpSession click does not resend a click that arrived while bringing the tab to the front", async () => {
  const probe = inputProbe({ dropped: 3 });
  const { session, sentCommands } = createInputSession({
    pointer_target: pointerTarget,
    input_probe: probe.input_probe,
  });

  const result = await session.click("button.cta");

  assert.equal(result.resent, undefined);
  assert.deepEqual(
    sentCommands.map(({ method, params }) => params?.type ?? method),
    ["mouseMoved", "mousePressed", "mouseReleased", "Page.bringToFront"],
  );
});

test("CdpSession click removes the probe when sending the click fails", async () => {
  const probe = inputProbe();
  const { session } = createInputSession({
    pointer_target: pointerTarget,
    input_probe: probe.input_probe,
  });
  session.send = async () => {
    throw new Error("CDP session target-1 is not connected");
  };

  await assert.rejects(session.click("button.cta"), /not connected/);
  assert.deepEqual(
    probe.readings.map(({ disarm }) => disarm),
    [true],
  );
});

test("CdpSession click succeeds when the page navigated before the probe was read", async () => {
  const { session, sentCommands } = createInputSession({
    pointer_target: pointerTarget,
    input_probe: () => ({ armed: false, delivered: false, conclusive: false }),
  });

  const result = await session.click("a.next");

  assert.equal(result.clicked, true);
  assert.equal(result.node.tagName, "BUTTON");
  assert.equal(sentCommands.length, 3);
});

test("CdpSession pressKey reports an error when the key never reaches the page", async () => {
  const probe = inputProbe({ dropped: Infinity });
  let armed = null;
  const { session } = createInputSession({
    focus: (payload) => {
      armed = payload.inputProbe;
      return { found: true, target: null };
    },
    input_probe: probe.input_probe,
  });

  await assert.rejects(session.pressKey("Space", "#email"), {
    code: "INPUT_NOT_DELIVERED",
    message: /^The key press "Space" was sent twice/,
  });
  assert.equal(probe.readings[0].token, armed);
});

test("CdpSession type resends text the page never received", async () => {
  const probe = inputProbe({ dropped: 4, node: { value: "demo" } });
  const { session, sentCommands, runActions } = createInputSession({
    prepare_type: () => ({ found: true, method: "native", node: {} }),
    input_probe: probe.input_probe,
  });

  const result = await session.type("#user", "demo");

  assert.equal(result.resent, true);
  assert.equal(result.node.value, "demo");
  assert.ok(!runActions.includes("inspect"));
  assert.deepEqual(
    sentCommands.map(({ method }) => method),
    ["Input.insertText", "Page.bringToFront", "Input.insertText"],
  );
});

test("CdpSession type skips the delivery check when it sends nothing", async () => {
  const probe = inputProbe({ dropped: Infinity });
  const { session, sentCommands } = createInputSession({
    prepare_type: () => ({ found: true, method: "native", node: {} }),
    input_probe: probe.input_probe,
    inspect: () => ({ found: true, node: { value: "kept" } }),
  });

  const result = await session.type("#user", "", { clear: false });

  assert.equal(result.node.value, "kept");
  assert.equal(sentCommands.length, 0);
  assert.deepEqual(
    probe.readings.map(({ disarm }) => disarm),
    [true],
  );
});

test("CdpSession type inserts text through the browser editing pipeline", async () => {
  const { session, sentCommands, runActions } = createInputSession({
    prepare_type: () => ({ found: true, method: "native", node: {} }),
    inspect: () => ({ found: true, node: { value: "hello" } }),
  });

  const result = await session.type("#field", "hello");

  assert.deepEqual(runActions, ["prepare_type", "input_probe", "inspect"]);
  assert.deepEqual(sentCommands, [
    { method: "Input.insertText", params: { text: "hello" } },
  ]);
  assert.equal(result.typedText, "hello");
  assert.equal(result.node.value, "hello");
});

test("CdpSession type with empty text deletes the selected value", async () => {
  const { session, sentCommands } = createInputSession({
    prepare_type: () => ({ found: true, method: "native", node: {} }),
    inspect: () => ({ found: true, node: { value: "" } }),
  });

  await session.type("#field", "");

  assert.deepEqual(
    sentCommands.map(({ method, params }) => [method, params.key]),
    [
      ["Input.dispatchKeyEvent", "Delete"],
      ["Input.dispatchKeyEvent", "Delete"],
    ],
  );
});

test("CdpSession pressKey validates the key before touching focus", async () => {
  const { session, runActions } = createInputSession({
    focus: () => ({ found: true, target: null }),
  });

  await assert.rejects(session.pressKey("Hyper"), /Unsupported key/);
  assert.deepEqual(runActions, []);
});

test("CdpSession pressKey focuses the selector and dispatches key events", async () => {
  const { session, sentCommands } = createInputSession({
    focus: () => ({
      found: true,
      target: { tagName: "INPUT", id: "q", className: null },
    }),
  });

  const result = await session.pressKey("Enter", "#q");

  assert.equal(result.dispatched, true);
  assert.equal(result.target.id, "q");
  assert.deepEqual(
    sentCommands.map(({ params }) => params.type),
    ["keyDown", "keyUp"],
  );
});

test("CdpSession type presses Enter for newlines like the Firefox path", async () => {
  const { session, sentCommands } = createInputSession({
    prepare_type: () => ({ found: true, method: "native", node: {} }),
    inspect: () => ({ found: true, node: {} }),
  });

  await session.type("#q", "shoes\r\n");

  assert.deepEqual(
    sentCommands.map(({ method, params }) => [
      method,
      params.text ?? params.key,
    ]),
    [
      ["Input.insertText", "shoes"],
      ["Input.dispatchKeyEvent", "\r"],
      ["Input.dispatchKeyEvent", "Enter"],
    ],
  );
});

test("CdpSession page action errors carry the thrown message, not Uncaught", async () => {
  const session = new CdpSession(
    {
      targetId: "target-1",
      title: "Example",
      url: "https://example.com",
      webSocketDebuggerUrl: "ws://127.0.0.1/devtools/page/target-1",
    },
    { config: { browserFamily: "chromium" } },
  );
  session.send = async () => ({
    exceptionDetails: {
      text: "Uncaught",
      exception: {
        description:
          "Error: No matching <option> found\n    at runAction (<anonymous>:1:2)",
      },
    },
  });

  await assert.rejects(
    session.select("select", { label: "日本語" }),
    /^Error: No matching <option> found$/,
  );
  for (const [exception, message] of [
    [{ type: "string", value: "No matching option" }, "No matching option"],
    [{ type: "number", value: 42 }, "42"],
    [{ type: "object", subtype: "null", value: null }, "null"],
    [undefined, "Uncaught"],
  ]) {
    session.send = async () => ({
      exceptionDetails: { text: "Uncaught", exception },
    });
    await assert.rejects(session.select("select", { label: "x" }), {
      message,
    });
  }
});

function createEvaluateSession(responses) {
  const session = new CdpSession(
    {
      targetId: "target-1",
      title: "Example",
      url: "https://example.com",
      webSocketDebuggerUrl: "ws://127.0.0.1/devtools/page/target-1",
    },
    { config: { browserFamily: "chromium" } },
  );
  const sent = [];
  session.send = async (method, params) => {
    sent.push({ method, params });
    return responses[method] ?? {};
  };
  return { session, sent };
}

test("CdpSession evaluate awaits a promise the expression returns", async () => {
  const { session, sent } = createEvaluateSession({
    "Runtime.evaluate": {
      result: { type: "object", subtype: "promise", objectId: "promise-1" },
    },
    "Runtime.awaitPromise": { result: { type: "number", value: 5 } },
  });

  assert.deepEqual(await session.evaluate("Promise.resolve(5)"), {
    result: 5,
    exceptionDetails: null,
  });
  assert.equal(sent[0].params.replMode, true);
  assert.equal(sent[0].params.returnByValue, false);
  assert.deepEqual(sent[1], {
    method: "Runtime.awaitPromise",
    params: { promiseObjectId: "promise-1", returnByValue: true },
  });
  assert.deepEqual(sent[2], {
    method: "Runtime.releaseObject",
    params: { objectId: "promise-1" },
  });
});

test("CdpSession evaluate reads objects by value and reports rejections", async () => {
  const objects = createEvaluateSession({
    "Runtime.evaluate": { result: { type: "object", objectId: "object-1" } },
    "Runtime.callFunctionOn": {
      result: { type: "object", value: { a: 1 } },
    },
  });
  assert.deepEqual((await objects.session.evaluate("({ a: 1 })")).result, {
    a: 1,
  });
  assert.equal(objects.sent[1].params.objectId, "object-1");
  assert.equal(objects.sent[1].params.returnByValue, true);

  const rejected = createEvaluateSession({
    "Runtime.evaluate": {
      result: { type: "object", subtype: "promise", objectId: "promise-1" },
    },
    "Runtime.awaitPromise": {
      result: { type: "object", subtype: "error", objectId: "error-1" },
      exceptionDetails: { text: "Uncaught (in promise) Error: nope" },
    },
  });
  assert.deepEqual(await rejected.session.evaluate("Promise.reject()"), {
    result: null,
    exceptionDetails: { text: "Uncaught (in promise) Error: nope" },
  });

  const unawaited = createEvaluateSession({
    "Runtime.evaluate": {
      result: {
        type: "object",
        subtype: "promise",
        objectId: "promise-1",
        description: "Promise",
      },
    },
  });
  assert.equal(
    (
      await unawaited.session.evaluate("Promise.resolve(1)", {
        awaitPromise: false,
        returnByValue: false,
      })
    ).result,
    "Promise",
  );
  assert.deepEqual(
    unawaited.sent.map(({ method }) => method),
    ["Runtime.evaluate", "Runtime.releaseObject"],
  );
});

test("CdpSession evaluate releases exception objects too", async () => {
  const { session, sent } = createEvaluateSession({
    "Runtime.evaluate": {
      result: { type: "object", subtype: "promise", objectId: "promise-1" },
    },
    "Runtime.awaitPromise": {
      result: { type: "object", subtype: "error", objectId: "error-1" },
      exceptionDetails: {
        text: "Uncaught (in promise)",
        exception: { type: "object", subtype: "error", objectId: "error-1" },
      },
    },
  });

  await session.evaluate("Promise.reject(new Error('nope'))");

  assert.deepEqual(
    sent
      .filter(({ method }) => method === "Runtime.releaseObject")
      .map(({ params }) => params.objectId),
    ["promise-1", "error-1"],
  );
});

test("closing a tab while navigate waits does not leave an unhandled rejection", async () => {
  const { session } = createEvaluateSession({});
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  let rejectNavigate;
  session.send = (method) =>
    method === "Page.navigate"
      ? new Promise((_, reject) => {
          rejectNavigate = reject;
        })
      : Promise.resolve({});

  const navigation = session.navigate("https://example.com/", {
    waitUntil: "complete",
  });
  // The tab closes: pending commands and event waiters are rejected.
  session.markClosed();
  rejectNavigate(new Error("CDP session closed"));

  await assert.rejects(navigation, /CDP session closed/);
  await new Promise((resolve) => setImmediate(resolve));
  process.off("unhandledRejection", onUnhandled);
  assert.deepEqual(unhandled, []);
});

const pointTarget = (payload) => ({
  found: true,
  point: { x: payload.x, y: payload.y },
  target: { ref: "e4", tagName: "CANVAS" },
});

const delivered = () => ({ armed: true, delivered: true, conclusive: true });

function mouseEvents(sentCommands) {
  return sentCommands
    .filter(({ method }) => method === "Input.dispatchMouseEvent")
    .map(({ params }) =>
      [
        params.type,
        params.button,
        params.clickCount,
        params.buttons,
        params.x,
        params.y,
      ].filter((value) => value !== undefined),
    );
}

test("CdpSession clicks a point with any button and click count", async () => {
  const { session, sentCommands } = createInputSession({
    point_target: pointTarget,
    input_probe: delivered,
  });

  const result = await session.click(
    { x: 12, y: 34 },
    { button: "right", clickCount: 2 },
  );

  assert.deepEqual(result.point, { x: 12, y: 34 });
  assert.deepEqual(result.target, { ref: "e4", tagName: "CANVAS" });
  assert.equal(result.selector, undefined);
  assert.deepEqual(mouseEvents(sentCommands), [
    ["mouseMoved", 12, 34],
    ["mousePressed", "right", 1, 2, 12, 34],
    ["mouseReleased", "right", 1, 0, 12, 34],
    ["mousePressed", "right", 2, 2, 12, 34],
    ["mouseReleased", "right", 2, 0, 12, 34],
  ]);
});

test("CdpSession scrolls with a real mouse wheel at a point", async () => {
  const { session, sentCommands } = createInputSession({
    point_target: pointTarget,
  });

  const result = await session.scroll({ x: 50, y: 60, deltaY: 120 });

  assert.equal(result.scrolled, true);
  assert.deepEqual(sentCommands, [
    {
      method: "Input.dispatchMouseEvent",
      params: { type: "mouseWheel", x: 50, y: 60, deltaX: 0, deltaY: 120 },
    },
  ]);
});

test("CdpSession drags with mouse moves when the page starts no HTML5 drag", async () => {
  const { session, sentCommands } = createInputSession({
    pointer_target: pointerTarget,
    point_target: pointTarget,
    input_probe: delivered,
  });

  const result = await session.drag("#thumb", { x: 170, y: 40 }, { steps: 2 });

  assert.equal(result.dragged, true);
  assert.equal(result.html5, false);
  assert.deepEqual(result.from, {
    selector: "#thumb",
    point: { x: 70, y: 40 },
  });
  assert.deepEqual(mouseEvents(sentCommands), [
    ["mouseMoved", 70, 40],
    ["mousePressed", "left", 1, 1, 70, 40],
    ["mouseMoved", "left", 1, 120, 40],
    ["mouseMoved", "left", 1, 170, 40],
    ["mouseReleased", "left", 1, 0, 170, 40],
  ]);
  assert.deepEqual(
    sentCommands
      .filter(({ method }) => method === "Input.setInterceptDrags")
      .map(({ params }) => params.enabled),
    [true, false],
  );
});

test("CdpSession finishes an HTML5 drag with drag events once Chrome intercepts it", async () => {
  const { session, sentCommands } = createInputSession({
    pointer_target: pointerTarget,
    input_probe: delivered,
  });
  const data = { items: [{ mimeType: "text/plain", data: "item-1" }] };
  const send = session.send;
  session.send = async (method, params) => {
    const result = await send(method, params);
    if (params?.type === "mouseMoved" && params.buttons === 1) {
      session.bufferEvent("Input.dragIntercepted", { data });
    }
    return result;
  };

  const result = await session.drag("#item", "#zone", { steps: 3 });

  assert.equal(result.html5, true);
  const drags = sentCommands
    .filter(({ method }) => method === "Input.dispatchDragEvent")
    .map(({ params }) => [params.type, params.data]);
  assert.deepEqual(
    drags.map(([type]) => type),
    ["dragEnter", "dragOver", "dragOver", "drop"],
  );
  assert.ok(drags.every(([, sent]) => sent === data));
  assert.deepEqual(mouseEvents(sentCommands).at(-1), [
    "mouseReleased",
    "left",
    1,
    0,
    70,
    40,
  ]);
});

test("CdpSession releases the button when a drag fails after the press", async () => {
  const { session, sentCommands } = createInputSession({
    pointer_target: pointerTarget,
    input_probe: delivered,
  });
  const send = session.send;
  session.send = async (method, params) => {
    if (params?.type === "mouseMoved" && params.buttons === 1) {
      throw new Error("Target closed");
    }
    return send(method, params);
  };

  await assert.rejects(session.drag("#a", "#b"), /Target closed/);
  assert.deepEqual(mouseEvents(sentCommands).at(-1), [
    "mouseReleased",
    "left",
    1,
    0,
    70,
    40,
  ]);
  assert.deepEqual(sentCommands.at(-1), {
    method: "Input.setInterceptDrags",
    params: { enabled: false },
  });
});

test("CdpSession sets files on a file input through its object handle", async () => {
  const { session, sentCommands } = createInputSession({
    file_input: (payload) => ({
      found: true,
      selector: payload.selector,
      fileInput: true,
      multiple: true,
      accept: ".csv",
      disabled: false,
    }),
  });
  const send = session.send;
  session.send = async (method, params) => {
    await send(method, params);
    return method === "Runtime.evaluate"
      ? { result: { objectId: "obj-1" } }
      : {};
  };

  const result = await session.uploadFiles("#files", [
    "/tmp/a.csv",
    "/tmp/b.csv",
  ]);

  assert.deepEqual(result.uploaded, ["a.csv", "b.csv"]);
  assert.deepEqual(
    sentCommands.find(({ method }) => method === "DOM.setFileInputFiles")
      .params,
    { files: ["/tmp/a.csv", "/tmp/b.csv"], objectId: "obj-1" },
  );
});

test("CdpSession takes the file chooser a button opens", async () => {
  const { session, sentCommands } = createInputSession({
    file_input: (payload) => ({
      found: true,
      selector: payload.selector,
      fileInput: false,
    }),
    pointer_target: pointerTarget,
    input_probe: delivered,
  });
  const send = session.send;
  session.send = async (method, params) => {
    const result = await send(method, params);
    if (params?.type === "mouseReleased") {
      session.bufferEvent("Page.fileChooserOpened", {
        mode: "selectSingle",
        backendNodeId: 42,
      });
    }
    return result;
  };

  const result = await session.uploadFiles("#pick", ["/tmp/a.csv"]);

  assert.equal(result.chooser, true);
  assert.deepEqual(
    sentCommands.find(({ method }) => method === "DOM.setFileInputFiles")
      .params,
    { files: ["/tmp/a.csv"], backendNodeId: 42 },
  );
  assert.deepEqual(
    sentCommands
      .filter(({ method }) => method === "Page.setInterceptFileChooserDialog")
      .map(({ params }) => params.enabled),
    [true, false],
  );
});

test("CdpSession pauses only matching requests and blocks or mocks them", async () => {
  const { session, sentCommands } = createInputSession({});

  await session.setNetwork({
    rules: [
      { url: "*/ads/*", action: "block" },
      { url: "*/api/*", action: "mock", status: 201, body: "ok" },
    ],
    headers: { "X-Test": "1" },
    latencyMs: 200,
    downloadKbps: 800,
  });
  assert.deepEqual(
    sentCommands.map(({ method }) => method),
    [
      "Fetch.enable",
      "Network.setExtraHTTPHeaders",
      "Network.emulateNetworkConditions",
    ],
  );
  assert.deepEqual(sentCommands[0].params.patterns, [
    { urlPattern: "*/ads/*", requestStage: "Request" },
    { urlPattern: "*/api/*", requestStage: "Request" },
  ]);
  assert.deepEqual(sentCommands[2].params, {
    offline: false,
    latency: 200,
    downloadThroughput: 102_400,
    uploadThroughput: -1,
  });

  sentCommands.length = 0;
  await session.handleRequestPaused({
    requestId: "r1",
    request: { url: "https://a/ads/x.js" },
  });
  await session.handleRequestPaused({
    requestId: "r2",
    request: { url: "https://a/api/data" },
  });
  assert.deepEqual(sentCommands[0], {
    method: "Fetch.failRequest",
    params: { requestId: "r1", errorReason: "BlockedByClient" },
  });
  assert.equal(sentCommands[1].method, "Fetch.fulfillRequest");
  assert.equal(sentCommands[1].params.responseCode, 201);
  assert.equal(
    Buffer.from(sentCommands[1].params.body, "base64").toString(),
    "ok",
  );

  sentCommands.length = 0;
  const cleared = await session.setNetwork({ rules: [] });
  assert.deepEqual(cleared.rules, []);
  assert.deepEqual(
    sentCommands.map(({ method }) => method),
    ["Fetch.disable"],
  );
});

test("CdpSession fails a request whose mock or block could not be given, and never lets it through", async () => {
  const { session, sentCommands } = createInputSession({});
  await session.setNetwork({
    rules: [
      { url: "*/ads/*", action: "block" },
      { url: "*/api/*", action: "mock" },
    ],
  });
  const send = session.send;
  const refused = new Set(["Fetch.fulfillRequest"]);
  session.send = async (method, params) => {
    if (refused.has(method) && params.errorReason !== "Failed") {
      throw new Error("Invalid header");
    }
    return send(method, params);
  };
  sentCommands.length = 0;

  await session.handleRequestPaused({
    requestId: "r1",
    request: { url: "https://a/api/x" },
  });
  assert.deepEqual(sentCommands, [
    {
      method: "Fetch.failRequest",
      params: { requestId: "r1", errorReason: "Failed" },
    },
  ]);

  // A block the browser refused is tried once more, as a failure.
  refused.add("Fetch.failRequest");
  sentCommands.length = 0;
  await session.handleRequestPaused({
    requestId: "r2",
    request: { url: "https://a/ads/x" },
  });
  assert.deepEqual(sentCommands, [
    {
      method: "Fetch.failRequest",
      params: { requestId: "r2", errorReason: "Failed" },
    },
  ]);
});

test("CdpSession releases a paused request no rule is for when the browser refused once", async () => {
  const { session, sentCommands } = createInputSession({});
  await session.setNetwork({ rules: [{ url: "*/api/*", action: "mock" }] });
  const send = session.send;
  let refuse = true;
  session.send = async (method, params) => {
    if (method === "Fetch.continueRequest" && refuse) {
      refuse = false;
      throw new Error("not now");
    }
    return send(method, params);
  };
  sentCommands.length = 0;

  await session.handleRequestPaused({
    requestId: "r1",
    request: { url: "https://a/other" },
  });
  assert.deepEqual(sentCommands, [
    { method: "Fetch.continueRequest", params: { requestId: "r1" } },
  ]);
});

test("CdpSession applies overlapping set_network calls in order", async () => {
  const { session, sentCommands } = createInputSession({});
  let release;
  const send = session.send;
  session.send = async (method, params) => {
    if (method === "Fetch.enable") {
      await new Promise((resolve) => {
        release = resolve;
      });
    }
    return send(method, params);
  };

  const first = session.setNetwork({
    rules: [{ url: "*", action: "block" }],
    offline: true,
  });
  const reset = session.setNetwork({ reset: true });
  await new Promise((resolve) => setImmediate(resolve));
  release();
  await first;
  const state = await reset;

  assert.equal(state.offline, false);
  assert.deepEqual(state.rules, []);
  const conditions = sentCommands.filter(
    ({ method }) => method === "Network.emulateNetworkConditions",
  );
  assert.equal(conditions.at(-1).params.offline, false);
});

test("CdpSession runs a frame ref's action in that frame and moves its point", async () => {
  const { session, sentCommands } = createInputSession({});
  session.frameKeys.keyFor("frame-x", {
    id: "frame-x",
    url: "https://x",
    sessionId: "child-1",
    root: true,
  });
  session.frameSessions.set("child-1", {
    sessionId: "child-1",
    frameId: "frame-x",
    parentSessionId: null,
  });
  session.send = async (method, params, sessionId) => {
    sentCommands.push({ method, params, sessionId });
    if (method === "DOM.getFrameOwner") {
      return { backendNodeId: 7 };
    }
    if (method === "DOM.getBoxModel") {
      return { model: { content: [200, 100, 0, 0, 0, 0, 0, 0] } };
    }
    if (method === "Runtime.evaluate") {
      return {
        result: {
          value: JSON.stringify({
            found: true,
            selector: "ref=e2",
            point: { x: 10, y: 20 },
            receivesEvents: true,
          }),
        },
      };
    }
    return {};
  };
  delete session.runPageAction;

  const result = await session.runPageAction({
    action: "pointer_target",
    selector: "ref=f1e2",
  });

  assert.deepEqual(result.point, { x: 210, y: 120 });
  assert.equal(result.selector, "ref=f1e2");
  const evaluate = sentCommands.find(
    ({ method }) => method === "Runtime.evaluate",
  );
  assert.equal(evaluate.sessionId, "child-1");
  assert.match(evaluate.params.expression, /"selector":"ref=e2"/);
});

test("CdpSession records a trace and reads it back from its stream", async () => {
  const { session, sentCommands } = createInputSession({});
  const chunks = [
    {
      data: Buffer.from('{"traceEvents":[').toString("base64"),
      base64Encoded: true,
      eof: false,
    },
    { data: "]}", base64Encoded: false, eof: true },
  ];
  session.send = async (method, params) => {
    sentCommands.push({ method, params });
    if (method === "Tracing.end") {
      setImmediate(() =>
        session.bufferEvent("Tracing.tracingComplete", { stream: "s-1" }),
      );
    }
    return method === "IO.read" ? chunks.shift() : {};
  };

  await session.startTrace({ screenshots: true });
  await assert.rejects(session.startTrace(), /already recording/);
  const { data } = await session.stopTrace();

  assert.equal(data.toString(), '{"traceEvents":[]}');
  const start = sentCommands.find(({ method }) => method === "Tracing.start");
  assert.equal(start.params.transferMode, "ReturnAsStream");
  assert.ok(
    start.params.traceConfig.includedCategories.includes(
      "disabled-by-default-devtools.screenshot",
    ),
  );
  assert.equal(sentCommands.at(-1).method, "IO.close");
  await assert.rejects(session.stopTrace(), /No trace is recording/);
});

test("CdpSession keeps the trace running when stopping it fails", async () => {
  const { session } = createInputSession({});
  await session.startTrace();
  session.send = async (method) => {
    if (method === "Tracing.end") {
      throw new Error("Tracing is not started");
    }
    return {};
  };
  await assert.rejects(session.stopTrace(), /Tracing is not started/);
  assert.ok(session.tracing);
});

// A JPEG header with the given size, enough for imageSize to read.
function jpegOf(width, height) {
  return Buffer.from([
    0xff,
    0xd8,
    0xff,
    0xc0,
    0x00,
    0x11,
    0x08,
    height >> 8,
    height & 0xff,
    width >> 8,
    width & 0xff,
    0x03,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
  ]).toString("base64");
}

function createVideoSession() {
  const { session, sentCommands } = createInputSession({});
  session.send = async (method, params) => {
    sentCommands.push({ method, params });
    if (method === "Page.captureScreenshot") {
      return { data: jpegOf(1280, 720) };
    }
    return {};
  };
  return { session, sentCommands };
}

async function removeVideoDir(result) {
  await rm(result.dir, { recursive: true, force: true });
}

test("CdpSession startVideo takes a first frame, starts the screencast, and records one video at a time", async () => {
  const { session, sentCommands } = createVideoSession();
  const started = await session.startVideo({ quality: 60, maxWidth: 640 });
  try {
    assert.equal(started.recording, true);
    assert.deepEqual(
      [started.width, started.height, started.fps],
      [640, 360, 30],
    );
    const [shot, start] = sentCommands.slice(-2);
    assert.deepEqual(shot, {
      method: "Page.captureScreenshot",
      params: { format: "jpeg", quality: 60 },
    });
    assert.deepEqual(start, {
      method: "Page.startScreencast",
      params: {
        format: "jpeg",
        quality: 60,
        maxWidth: 640,
        maxHeight: 360,
        everyNthFrame: 1,
      },
    });
    await assert.rejects(session.startVideo(), /already recording/);
    const stopping = session.stopVideo();
    await assert.rejects(session.stopVideo(), /No video is recording/);
    const capture = await stopping;
    assert.equal(capture.frames.length, 1);
    assert.equal(capture.frames[0].timestamp, capture.startedAt);
    const first = path.join(capture.dir, capture.frames[0].file);
    // Windows has no such modes: a file there is as private as its folder.
    if (process.platform !== "win32") {
      assert.equal((await stat(first)).mode & 0o777, 0o600);
    }
    assert.equal(sentCommands.at(-1).method, "Page.stopScreencast");
    await assert.rejects(session.stopVideo(), /No video is recording/);
  } finally {
    await removeVideoDir(started);
  }
});

test("CdpSession writes and acknowledges screencast frames without buffering them", async () => {
  const { session, sentCommands } = createVideoSession();
  const started = await session.startVideo({});
  try {
    assert.deepEqual([started.width, started.height], [1280, 720]);
    const frame = (timestamp, sessionId) =>
      session.bufferEvent("Page.screencastFrame", {
        data: Buffer.from(`frame ${timestamp}`).toString("base64"),
        metadata: { timestamp },
        sessionId,
      });
    frame(started.startedAt + 0.001, 7);
    frame(started.startedAt + 0.002, 8);
    await session.video.queue;
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(
      sentCommands
        .filter(({ method }) => method === "Page.screencastFrameAck")
        .map(({ params }) => params.sessionId),
      [7, 8],
    );
    assert.equal(session.getEvents(10).length, 0);

    const capture = await session.stopVideo();
    assert.deepEqual(
      capture.frames.map((entry) => entry.file),
      ["000000.jpg", "000001.jpg", "000002.jpg"],
    );
    assert.equal(
      await readFile(path.join(capture.dir, "000002.jpg"), "utf8"),
      `frame ${started.startedAt + 0.002}`,
    );
    assert.ok(capture.stoppedAt >= capture.startedAt);
    assert.deepEqual(capture.warnings, []);

    // Frames after the stop are still acknowledged, never written.
    frame(started.startedAt + 2, 9);
    assert.equal(sentCommands.at(-1).params.sessionId, 9);
  } finally {
    await removeVideoDir(started);
  }
});

test("CdpSession stops capturing at maxDurationMs and keeps the frames for stop", async () => {
  const { session, sentCommands } = createVideoSession();
  const started = await session.startVideo({ maxDurationMs: 30 });
  try {
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(sentCommands.at(-1).method, "Page.stopScreencast");
    const capturedUntil = session.video.stoppedAt;
    session.bufferEvent("Page.screencastFrame", {
      data: "ZnJhbWU=",
      metadata: { timestamp: capturedUntil + 1 },
      sessionId: 1,
    });
    const capture = await session.stopVideo();
    assert.equal(capture.frames.length, 1);
    assert.equal(capture.stoppedAt, capturedUntil);
    assert.match(
      capture.warnings[0],
      /Capture stopped at maxDurationMs \(30 ms\)/,
    );
  } finally {
    await removeVideoDir(started);
  }
});

test("CdpSession warns about a long stretch without frames", async () => {
  const { session } = createVideoSession();
  const started = await session.startVideo({});
  try {
    session.bufferEvent("Page.screencastFrame", {
      data: "ZnJhbWU=",
      metadata: { timestamp: started.startedAt + 12.3 },
      sessionId: 1,
    });
    const capture = await session.stopVideo();
    assert.equal(capture.warnings.length, 1);
    assert.match(
      capture.warnings[0],
      /No frame arrived for 12\.3 s \(from 0 s to 12\.3 s into the recording\): the page did not repaint, or the tab was hidden or minimised/,
    );
  } finally {
    await removeVideoDir(started);
  }
});

test("CdpSessionManager keeps a detached session's frames for stop to encode", async () => {
  const manager = new CdpSessionManager({
    browserFamily: "chromium",
    cdpBaseUrl: "http://127.0.0.1:9222",
    eventBufferSize: 200,
  });
  const { session, sentCommands } = createVideoSession();
  // An open socket, so detaching stops the screencast before closing it.
  session.websocket = {
    readyState: WebSocket.OPEN,
    close: () => session.markClosed(),
  };
  manager.sessions.set(session.id, session);
  const started = await manager.startVideo(session.id, {});
  try {
    const detached = await manager.detachSession(session.id);
    assert.deepEqual(detached.video, {
      framesDir: started.dir,
      note: "The recording's frames are kept; record_video stop with this sessionId encodes them (the frames of the 8 most recently ended recordings are kept)",
    });
    assert.equal(session.closed, true);
    assert.equal(session.video.capturing, false);
    assert.equal(sentCommands.at(-1).method, "Page.stopScreencast");
    // The first frame is written in the background; stop waits for it too.
    await session.video.queue;
    assert.ok((await stat(path.join(started.dir, "000000.jpg"))).isFile());

    const capture = await manager.stopVideo(session.id);
    assert.equal(capture.dir, started.dir);
    assert.equal(capture.frames.length, 1);
    await assert.rejects(manager.stopVideo(session.id), /No active session/);
  } finally {
    await removeVideoDir(started);
  }
});

test("CdpSessionManager closeTarget names the frames of a session that was recording", async () => {
  const manager = new CdpSessionManager({
    browserFamily: "chromium",
    cdpBaseUrl: "http://127.0.0.1:9222",
    eventBufferSize: 200,
  });
  manager.sendBrowserCommand = async () => ({ success: true });
  const { session } = createVideoSession();
  manager.sessions.set(session.id, session);
  const started = await manager.startVideo(session.id, {});
  try {
    const closed = await manager.closeTarget("target-1");
    assert.equal(closed.detachedSessions[0].video.framesDir, started.dir);
    assert.equal(manager.orphanedVideos.get(session.id), session);
    const capture = await manager.stopVideo(session.id);
    assert.equal(capture.frames.length, 1);
    assert.equal(manager.orphanedVideos.size, 0);
  } finally {
    await removeVideoDir(started);
  }
});

test("CdpSession refuses a second start while the first is still starting", async () => {
  const { session, sentCommands } = createVideoSession();
  let finishShot;
  const send = session.send;
  session.send = (method, params) => {
    if (method === "Page.captureScreenshot") {
      return new Promise((resolve) => {
        finishShot = () => resolve({ data: jpegOf(800, 600) });
      });
    }
    return send(method, params);
  };
  const first = session.startVideo({});
  await assert.rejects(session.startVideo({}), /already recording/);
  await assert.rejects(session.stopVideo(), /still starting/);
  finishShot();
  const started = await first;
  try {
    assert.deepEqual([started.width, started.height], [800, 600]);
    assert.equal(
      sentCommands.filter(({ method }) => method === "Page.startScreencast")
        .length,
      1,
    );
  } finally {
    await session.stopVideo();
    await removeVideoDir(started);
  }
});

test("CdpSession cleans up when the screencast cannot start", async () => {
  const { session } = createVideoSession();
  const send = session.send;
  session.send = (method, params) => {
    if (method === "Page.startScreencast") {
      throw new Error("Screencast is not supported");
    }
    return send(method, params);
  };
  await assert.rejects(session.startVideo({}), /not supported/);
  assert.equal(session.video, null);
  const started = await (async () => {
    session.send = send;
    return session.startVideo({});
  })();
  await session.stopVideo();
  await removeVideoDir(started);
});

test("CdpSession acknowledges a recorded frame once it is written", async () => {
  const { session, sentCommands } = createVideoSession();
  const started = await session.startVideo({});
  try {
    session.bufferEvent("Page.screencastFrame", {
      data: "ZnJhbWU=",
      metadata: { timestamp: started.startedAt + 0.001 },
      sessionId: 5,
    });
    const acks = () =>
      sentCommands.filter(({ method }) => method === "Page.screencastFrameAck");
    assert.equal(acks().length, 0);
    await session.video.queue;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(acks().length, 1);
  } finally {
    await session.stopVideo();
    await removeVideoDir(started);
  }
});

test("CdpSessionManager keeps the frames of the eight most recently ended recordings", async () => {
  const manager = new CdpSessionManager({
    browserFamily: "chromium",
    cdpBaseUrl: "http://127.0.0.1:9222",
    eventBufferSize: 200,
  });
  // Eviction deletes the frames in the background; collected so the test
  // waits for the deletion rather than for a fixed time.
  const discards = [];
  const discard = manager.discardOrphanedVideo.bind(manager);
  manager.discardOrphanedVideo = (session) => {
    const done = discard(session);
    discards.push(done);
    return done;
  };
  const dirs = [];
  try {
    for (let index = 0; index < 9; index += 1) {
      const { session } = createVideoSession();
      manager.sessions.set(session.id, session);
      dirs.push({ id: session.id, ...(await manager.startVideo(session.id)) });
      await manager.detachSession(session.id);
    }
    assert.equal(manager.orphanedVideos.size, 8);
    assert.equal(discards.length, 1);
    await Promise.all(discards);
    assert.equal(
      await stat(dirs[0].dir).then(
        () => true,
        () => false,
      ),
      false,
      "the oldest orphan's frames are deleted",
    );
    await assert.rejects(manager.stopVideo(dirs[0].id), /No active session/);
    assert.equal((await manager.stopVideo(dirs[1].id)).frames.length, 1);
  } finally {
    await Promise.all(dirs.map(removeVideoDir));
  }
});

test("assertDebuggerSocketUrl keeps the debugger socket on this machine", () => {
  for (const url of [
    "ws://127.0.0.1:9222/devtools/browser/abc",
    "ws://localhost:9222/devtools/page/abc",
    "ws://[::1]:9222/devtools/page/abc",
  ]) {
    assert.doesNotThrow(() => assertDebuggerSocketUrl(url, {}), url);
  }
  for (const url of ["ws://203.0.113.7:9222/devtools/page/abc", "not a url"]) {
    assert.throws(
      () => assertDebuggerSocketUrl(url, {}),
      /MCP_BROWSER_ALLOW_REMOTE_ENDPOINTS=1/,
      url,
    );
  }
  assert.doesNotThrow(() =>
    assertDebuggerSocketUrl("ws://203.0.113.7:9222/devtools/page/abc", {
      allowRemoteEndpoints: true,
    }),
  );
});

test("CDP discovery does not follow redirects", async () => {
  const server = createServer((request, response) => {
    response.writeHead(302, {
      location: "http://203.0.113.7:9222/json/version",
    });
    response.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const manager = new CdpSessionManager({ browserFamily: "chromium" });
    await assert.rejects(
      manager.fetchJsonAt(
        `http://127.0.0.1:${server.address().port}`,
        "/json/version",
      ),
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("CdpSessionManager refuses file URLs before reaching the browser", async () => {
  const manager = new CdpSessionManager({ browserFamily: "chromium" });
  let sent = false;
  manager.sendBrowserCommand = async () => {
    sent = true;
    return { targetId: "t" };
  };
  await assert.rejects(
    manager.createTab("file:///etc/passwd"),
    /MCP_BROWSER_ALLOW_FILE_URLS=1/,
  );
  await assert.rejects(
    manager.navigate("unknown-session", "view-source:file:///etc/passwd"),
    /MCP_BROWSER_ALLOW_FILE_URLS=1/,
  );
  assert.equal(sent, false);
});

test("CdpSessionManager refuses to attach to a tab already on a file URL", async () => {
  const manager = new CdpSessionManager({ browserFamily: "chromium" });
  manager.listTargets = async () => [
    {
      targetId: "local",
      type: "page",
      url: "file:///Users/me/notes.html",
      webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/local",
    },
  ];
  await assert.rejects(
    manager.attachToTarget("local"),
    /MCP_BROWSER_ALLOW_FILE_URLS=1/,
  );
  assert.equal(manager.listSessions().length, 0);
});

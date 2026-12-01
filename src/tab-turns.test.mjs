import assert from "node:assert/strict";
import test from "node:test";

import { loadConfig } from "./config.mjs";
import { McpBrowserDevToolsServer } from "./mcp-server.mjs";
import { callTool, createFakeManager } from "./mcp-test-support.mjs";
import {
  TabTurns,
  callHoldGone,
  callIsOver,
  currentCall,
  currentReaction,
  inputHeld,
  leaveGone,
  withCallSignal,
  withTurns,
} from "./tab-turns.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// A promise the test settles itself.
function gate() {
  let open;
  const promise = new Promise((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

test("a reaction takes its turn only while no call is on the tab", async () => {
  const turns = new TabTurns();
  const held = gate();
  const order = [];
  const call = turns.runCall(async () => {
    assert.equal(turns.enter("tab-1"), null);
    // A second thing asked of the same tab is the same call.
    assert.equal(turns.enter("tab-1"), null);
    order.push("call on the tab");
    await held.promise;
    order.push("call over");
  });
  const taking = turns.take("tab-1").then((turn) => {
    order.push("reaction has the tab");
    turn.release();
  });
  // A call on another tab does not hold it back, and is not held.
  await turns.runCall(async () => {
    assert.equal(turns.enter("tab-2"), null);
  });
  await sleep(20);
  assert.deepEqual(order, ["call on the tab"]);
  held.open();
  await call;
  await taking;
  assert.deepEqual(order, [
    "call on the tab",
    "call over",
    "reaction has the tab",
  ]);
  // Nothing is kept for a tab nobody is on.
  assert.equal(turns.tabs.size, 0);
});

test("a call that comes to the tab while a reaction has its turn waits for it, and goes before the next reaction", async () => {
  const turns = new TabTurns();
  const order = [];
  const first = await turns.take("tab-1");
  const call = turns.runCall(async () => {
    const waiting = turns.enter("tab-1");
    assert.notEqual(waiting, null);
    await waiting;
    order.push("call");
    await sleep(20);
  });
  const second = turns.take("tab-1").then((turn) => {
    order.push("second reaction");
    turn.release();
  });
  await sleep(20);
  assert.deepEqual(order, []);
  first.release();
  // Released twice: nothing more happens.
  first.release();
  await Promise.all([call, second]);
  assert.deepEqual(order, ["call", "second reaction"]);
  assert.equal(turns.tabs.size, 0);
});

test("a reaction that waited for a call holds the tab against the next call", async () => {
  const turns = new TabTurns();
  const first = gate();
  const call = turns.runCall(async () => {
    turns.enter("tab-1");
    await first.promise;
  });
  const taking = turns.take("tab-1");
  await sleep(10);
  first.open();
  await call;
  // The reaction has the tab now, on the entry the next call looks at.
  const turn = await taking;
  const order = [];
  const next = turns.runCall(async () => {
    const waiting = turns.enter("tab-1");
    assert.notEqual(waiting, null, "the call must wait for the reaction");
    await waiting;
    order.push("call");
  });
  await sleep(20);
  assert.deepEqual(order, []);
  turn.release();
  await next;
  assert.deepEqual(order, ["call"]);
  assert.equal(turns.tabs.size, 0);
});

// A signal that is aborted in the moment a wait stops listening to it:
// after the wait was woken, and before whoever waited goes on. What
// refuses then is the look after the wait, not the listener.
function abortedOnceWoken() {
  return {
    aborted: false,
    reason: undefined,
    addEventListener() {},
    removeEventListener() {
      this.aborted = true;
    },
  };
}

test("a turn is not given to a watch that has ended, before or in the moment the tab becomes free", async () => {
  const turns = new TabTurns();
  const ended = new AbortController();
  ended.abort();
  await assert.rejects(
    turns.take("tab-1", { signal: ended.signal }),
    (error) => error.cancelled === true,
  );
  assert.equal(turns.tabs.size, 0);

  // Ended as the reaction that held the tab gives it back.
  const first = await turns.take("tab-1");
  const taking = turns.take("tab-1", { signal: abortedOnceWoken() });
  await sleep(5);
  first.release();
  await assert.rejects(taking, (error) => error.cancelled === true);
  assert.equal(turns.tabs.size, 0);
});

test("a call that is cancelled in the moment the tab is handed over does not come to it", async () => {
  const turns = new TabTurns();
  const turn = await turns.take("tab-1");
  let reached = false;
  const adapter = withTurns(
    {
      listSessions: () => [{ sessionId: "s1", targetId: "tab-1" }],
      click: async () => {
        reached = true;
      },
    },
    turns,
  );
  const call = turns.runCall(() => adapter.click("s1"), {
    signal: abortedOnceWoken(),
  });
  await sleep(10);
  turn.release();
  await assert.rejects(call, (error) => error.cancelled === true);
  assert.equal(reached, false);
  assert.equal(turns.tabs.size, 0);
});

test("a part of a call with a signal of its own stops waiting for a tab when that signal is aborted, and the call stays on its tabs", async () => {
  const turns = new TabTurns();
  const turn = await turns.take("tab-2");
  const part = new AbortController();
  let entered = null;
  const call = turns.runCall(async () => {
    assert.equal(turns.enter("tab-1"), null);
    // As run_tabs runs one of its tabs.
    const waiting = withCallSignal(part.signal, () => turns.enter("tab-2"));
    setTimeout(() => part.abort(), 10);
    await assert.rejects(waiting, (error) => error.cancelled === true);
    entered = [...currentCall().entered];
    // The call itself was not cancelled, and is still on its first tab.
    assert.equal(turns.tabs.get("tab-1").calls, 1);
  });
  await call;
  assert.deepEqual(entered, ["tab-1"]);
  turn.release();
  assert.equal(turns.tabs.size, 0);
  // Outside a call there is nothing to scope.
  assert.equal(
    withCallSignal(part.signal, () => "as it is"),
    "as it is",
  );
});

test("a call that attaches to a tab or closes it is on that tab, also while the tab has no session", async () => {
  const turns = new TabTurns();
  const reached = [];
  const adapter = withTurns(
    {
      listSessions: () => [],
      attachToTarget: async (targetId) => {
        reached.push(["attach", targetId]);
      },
      closeTarget: async (targetId) => {
        reached.push(["close", targetId]);
      },
    },
    turns,
  );
  const held = gate();
  const call = turns.runCall(async () => {
    await adapter.attachToTarget("tab-9");
    await held.promise;
  });
  await sleep(5);
  assert.equal(turns.tabs.get("tab-9").calls, 1);
  // A reaction on that tab waits for the attaching call.
  let taken = false;
  const taking = turns.take("tab-9").then((turn) => {
    taken = true;
    return turn;
  });
  await sleep(10);
  assert.equal(taken, false);
  held.open();
  await call;
  const turn = await taking;
  // And a call that closes the tab waits for the reaction.
  const closing = turns.runCall(() => adapter.closeTarget("tab-9"));
  await sleep(10);
  assert.deepEqual(reached, [["attach", "tab-9"]]);
  turn.release();
  await closing;
  assert.deepEqual(reached, [
    ["attach", "tab-9"],
    ["close", "tab-9"],
  ]);
});

test("a call that is cancelled while it waits stops waiting, and never comes to the tab", async () => {
  const turns = new TabTurns();
  const turn = await turns.take("tab-1");
  const cancel = new AbortController();
  const call = turns.runCall(() => turns.enter("tab-1"), {
    signal: cancel.signal,
  });
  await sleep(10);
  cancel.abort();
  await assert.rejects(call, (error) => error.cancelled === true);
  // The next reaction is not held back by it.
  turn.release();
  const next = await turns.take("tab-1");
  next.release();
  assert.equal(turns.tabs.size, 0);

  // Cancelled before it asked.
  const again = await turns.take("tab-1");
  const gone = new AbortController();
  gone.abort();
  await assert.rejects(
    turns.runCall(() => turns.enter("tab-1"), { signal: gone.signal }),
    (error) => error.cancelled === true,
  );
  again.release();
});

test("a reaction that waits stops waiting when its watch ends", async () => {
  const turns = new TabTurns();
  const held = gate();
  const call = turns.runCall(async () => {
    turns.enter("tab-1");
    await held.promise;
  });
  const ended = new AbortController();
  const taking = turns.take("tab-1", { signal: ended.signal });
  await sleep(10);
  ended.abort();
  await assert.rejects(taking, (error) => error.cancelled === true);
  held.open();
  await call;
  assert.equal(turns.tabs.size, 0);
});

test("what a call left running is not the call, and a reaction's work is the reaction's", async () => {
  const turns = new TabTurns();
  let later;
  await turns.runCall(async () => {
    assert.equal(currentCall().kind, "call");
    assert.equal(currentReaction(), null);
    // As a watch's readings are started by the call that arms it.
    later = sleep(20).then(() => [currentCall(), turns.enter("tab-1")]);
  });
  assert.deepEqual(await later, [null, null]);
  assert.equal(turns.tabs.size, 0);
  assert.equal(currentCall(), null);

  const turn = await turns.take("tab-1", {
    leave: { pin: { origin: "https://example.com" } },
  });
  const seen = await turn.run(async () => {
    await sleep(5);
    return [currentCall(), currentReaction()];
  });
  assert.equal(seen[0], null);
  assert.deepEqual(seen[1].pin, { origin: "https://example.com" });
  assert.equal(seen[1].revoked, false);
  // Work that is still under way when the turn is over finds its leave
  // taken away.
  const late = turn.run(async () => {
    await sleep(20);
    return currentReaction().revoked;
  });
  turn.release();
  assert.equal(await late, true);
});

test("an adapter's calls come to the tab they name, by a session or by the tab", async () => {
  const turns = new TabTurns();
  const calls = [];
  const adapter = withTurns(
    {
      listSessions: () => [
        { sessionId: "s1", targetId: "t1" },
        { sessionId: "s2", targetId: "t1" },
        { sessionId: "s3", targetId: "t2" },
      ],
      click: async (sessionId, target) => {
        calls.push(["click", sessionId, target]);
        return { clicked: true };
      },
      closeTarget: async (targetId) => {
        calls.push(["close", targetId]);
      },
      status: () => "sync, and names no tab",
      limit: 3,
    },
    turns,
  );
  assert.equal(adapter.limit, 3);
  assert.equal(adapter.status(), "sync, and names no tab");
  // Outside a call nothing is counted.
  await adapter.click("s1", "#a");
  assert.equal(turns.tabs.size, 0);

  const turn = await turns.take("t1");
  const order = [];
  const call = turns.runCall(async () => {
    // Another tab is not held.
    await adapter.click("s3", "#c");
    order.push("other tab");
    // Another session of the reaction's tab is.
    await adapter.click("s2", "#b");
    order.push("same tab");
    await adapter.closeTarget("t1");
    // A name the adapter does not know is the adapter's to refuse.
    await adapter.click("nobody", "#x");
  });
  // As the reaction itself: not held by its own turn.
  await turn.run(() => adapter.click("s1", "#r"));
  await sleep(20);
  assert.deepEqual(order, ["other tab"]);
  turn.release();
  await call;
  assert.deepEqual(order, ["other tab", "same tab"]);
  assert.deepEqual(calls, [
    ["click", "s1", "#a"],
    ["click", "s3", "#c"],
    ["click", "s1", "#r"],
    ["click", "s2", "#b"],
    ["close", "t1"],
    ["click", "nobody", "#x"],
  ]);
  assert.equal(turns.tabs.size, 0);
});

test("a tool call waits for a reaction on the tab it names, however it names it, and other calls do not", async () => {
  const manager = createFakeManager();
  // The tools a client lists by default: the others are reached through
  // more_tools.
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({}),
    browserAdapter: manager,
  });
  // The registry reads through the adapter as it is; the tools through one
  // that brings each call to its tab.
  assert.equal(server.watches.browserAdapter, manager);
  assert.notEqual(server.browserAdapter, manager);
  assert.equal(server.watches.turns, server.turns);

  const turn = await server.turns.take("tab-1");
  const done = [];
  const call = (label, name, args) =>
    callTool(server, name, args).then((response) => {
      // It ran, and was not refused before it came to the tab.
      assert.equal(
        response.error,
        undefined,
        `${label}: ${response.error?.message}`,
      );
      assert.notEqual(response.result.isError, true, label);
      done.push(label);
    });
  const waiting = [
    call("by its session", "click", {
      sessionId: "session-1",
      selector: "#save",
    }),
    call("by the default session", "click", { selector: "#save" }),
    call("through more_tools", "more_tools", {
      name: "get_page_state",
      arguments: { sessionId: "session-1" },
    }),
    call("as a step of a batch", "run_steps", {
      sessionId: "session-1",
      steps: [{ tool: "inspect_element", arguments: { selector: "#a" } }],
    }),
    // What the adapter answers at once is waited for too, and arrives as
    // what it is, not as a promise of it.
    callTool(server, "get_console_messages", { sessionId: "session-1" }).then(
      (response) => {
        assert.equal(
          Array.isArray(response.result.structuredContent.messages),
          true,
          JSON.stringify(response),
        );
        done.push("a list the adapter has at hand");
      },
    ),
  ];
  // Calls that name no tab go through.
  await call("no tab", "list_tabs", {});
  await call("no tab either", "more_tools", {
    name: "list_watches",
    arguments: {},
  });
  await sleep(40);
  assert.deepEqual(done, ["no tab", "no tab either"]);
  turn.release();
  await Promise.all(waiting);
  assert.equal(done.length, 7);
  // Nobody is left on the tab.
  assert.equal(server.turns.tabs.size, 0);
});

test("the setting says whether a watch may act, and whether also on a tab the caller attached", () => {
  const read = (value) => {
    const config = loadConfig(
      value === undefined ? {} : { MCP_BROWSER_ENABLE_WATCH_REACTIONS: value },
    );
    return [config.enableWatchReactions, config.enableAttachedWatchReactions];
  };
  assert.deepEqual(read(undefined), [false, false]);
  // What turned reactions on before means a tab of the watch's own.
  assert.deepEqual(read("1"), [true, false]);
  assert.deepEqual(read("true"), [true, false]);
  assert.deepEqual(read("attached"), [true, true]);
  // Matched as written.
  for (const value of ["Attached", " attached", "attached ", "all", "0", ""]) {
    assert.deepEqual(read(value), [false, false], JSON.stringify(value));
  }
});

test("a reaction's leave is gone when its turn is over, and when the turn's time is up before anyone ended it", async () => {
  const turns = new TabTurns();
  const turn = await turns.take("tab-1", { limitMs: 30 });
  const reaction = turn.run(() => currentReaction());
  assert.equal(leaveGone(reaction), false);
  // Nobody has taken the leave away, and the time is up: gone all the
  // same.
  await sleep(40);
  assert.equal(reaction.revoked, false);
  assert.equal(leaveGone(reaction), true);
  turn.release();

  const untimed = await turns.take("tab-1");
  const other = untimed.run(() => currentReaction());
  await sleep(10);
  assert.equal(leaveGone(other), false);
  untimed.release();
  assert.equal(leaveGone(other), true);
});

test("what a call left running is known as that once the call's work has ended", async () => {
  const turns = new TabTurns();
  const held = gate();
  let rest;
  await turns.runCall(async () => {
    assert.equal(callIsOver(), false);
    rest = held.promise.then(() => callIsOver());
  });
  held.open();
  assert.equal(await rest, true);
  assert.equal(callIsOver(), false);
});

test("a call whose work ends with a button down stays on its tab until the button is let go, or a moment has passed", async () => {
  const turns = new TabTurns();
  let letGo;
  await turns.runCall(async () => {
    turns.enter("tab-1");
    // A press whose answer the call did not wait for.
    letGo = inputHeld();
  });
  // The call has answered, and a reaction still waits for the release.
  let taken = false;
  const taking = turns.take("tab-1").then((turn) => {
    taken = true;
    return turn;
  });
  await sleep(30);
  assert.equal(taken, false);
  letGo();
  letGo();
  (await taking).release();
  assert.equal(turns.tabs.size, 0);

  // A release that never comes holds the tab for the moment only, and
  // what is left of the call may not let go after that either.
  let rest;
  const answered = gate();
  await turns.runCall(
    async () => {
      turns.enter("tab-1");
      inputHeld();
      assert.equal(callHoldGone(), false);
      rest = answered.promise.then(() => callHoldGone());
    },
    { heldMs: 40 },
  );
  const startedAt = Date.now();
  (await turns.take("tab-1")).release();
  assert.ok(Date.now() - startedAt >= 30, "held for the moment");
  assert.ok(Date.now() - startedAt < 1000, "and not for longer");
  answered.open();
  assert.equal(await rest, true);
  assert.equal(callHoldGone(), false);

  // Let go before the call's work ended: nothing is held.
  await turns.runCall(async () => {
    turns.enter("tab-1");
    inputHeld()();
  });
  assert.equal(turns.tabs.size, 0);
  // Outside a call there is nothing to hold.
  inputHeld()();
});

test("a turn knows when its time is up", async () => {
  const turns = new TabTurns();
  const timed = await turns.take("tab-1", { limitMs: 20 });
  assert.equal(timed.expired(), false);
  await sleep(30);
  assert.equal(timed.expired(), true);
  timed.release();
  const untimed = await turns.take("tab-1");
  assert.equal(untimed.expired(), false);
  untimed.release();
});

import { AsyncLocalStorage } from "node:async_hooks";

// Who is asking something of a tab: a tool call, or a reaction of a watch
// that acts on a tab the caller attached. The two take turns on such a
// tab: a reaction acts only while no call is on the tab, and a call that
// comes to the tab while a reaction has its turn waits for it.
//
// A call is on a tab from the first thing it asks of that tab until its
// work has ended, however it named the tab. Whatever runs for the call
// (a step of a batch, a handler, a watch step) is the call's: that is
// followed with an async context, not passed along.

const context = new AsyncLocalStorage();

// The tool call that is running here, if one is and its work has not
// ended. (What a call started and left running, such as a watch's
// readings, is no longer the call.)
export function currentCall() {
  const store = context.getStore();
  return store?.kind === "call" && !store.ended ? store : null;
}

// The reaction that is acting here: its leave to act, which is what its
// input is held to, and which is taken away when its turn is over.
export function currentReaction() {
  const store = context.getStore();
  return store?.kind === "reaction" ? store : null;
}

// Whether a reaction's leave to act is gone: taken away at the end of its
// turn, or past the time the turn may last. The time is looked at where
// the input is about to be sent, not only by a timer: a browser's late
// answer can be handled before the timer that would end the turn.
export function leaveGone(reaction) {
  return (
    reaction.revoked === true ||
    (reaction.expiresAt !== undefined &&
      performance.now() >= reaction.expiresAt)
  );
}

// Whether what runs here is what a tool call left behind: its work has
// ended, and something it started is still under way (an action that a
// step gave up waiting for). Such a rest begins nothing more on a tab,
// which may be a reaction's by now.
export function callIsOver() {
  const store = context.getStore();
  return store?.kind === "call" && store.ended === true;
}

// Whether such a rest may no longer even let go of what it has down: the
// moment its call stayed on its tabs for that has passed, and a reaction
// may have the tab.
export function callHoldGone() {
  const store = context.getStore();
  return store?.kind === "call" && store.root.holdGone === true;
}

// Notes that the call running here has a button or keys down, on a tab it
// is on. What it returns says they were let go. A call whose work ends
// with something still down stays on its tabs until that is let go, or a
// moment has passed: its release must not land in the middle of what a
// reaction sends next.
export function inputHeld() {
  const store = context.getStore();
  const call = store?.kind === "call" ? store.root : null;
  if (!call) {
    return () => {};
  }
  call.held += 1;
  let letGo = false;
  return () => {
    if (letGo) {
      return;
    }
    letGo = true;
    call.held -= 1;
    if (call.held === 0) {
      for (const resolve of call.released.splice(0)) {
        resolve();
      }
    }
  };
}

// How long a call that has ended stays on its tabs for input it still has
// down.
export const HELD_INPUT_MS = 2000;

// Runs a part of the call that is running here under a signal of its own,
// as run_tabs gives each of its tabs: a wait for a tab's turn ends when
// that signal is aborted, and the call stays the one that is on the tab.
export function withCallSignal(signal, work) {
  const store = currentCall();
  return store
    ? context.run(Object.create(store, { signal: { value: signal } }), work)
    : work();
}

function stopped(signal) {
  return Object.assign(
    new Error(
      typeof signal?.reason === "string"
        ? signal.reason
        : "the call was cancelled while it waited for a watch's reaction on its tab",
    ),
    { cancelled: true },
  );
}

export class TabTurns {
  constructor() {
    // tab -> { calls, waiting, taking, reacting: Promise or null, idle }
    // calls are the calls on the tab, waiting those that wait for a
    // reaction to be over before they come to it, taking the reactions
    // that wait for their turn, and idle what wakes those.
    this.tabs = new Map();
  }

  tab(key) {
    let tab = this.tabs.get(key);
    if (!tab) {
      tab = { calls: 0, waiting: 0, taking: 0, reacting: null, idle: [] };
      this.tabs.set(key, tab);
    }
    return tab;
  }

  forget(key) {
    const tab = this.tabs.get(key);
    if (
      tab &&
      tab.calls === 0 &&
      tab.waiting === 0 &&
      tab.taking === 0 &&
      !tab.reacting &&
      tab.idle.length === 0
    ) {
      this.tabs.delete(key);
    }
  }

  // Runs a tool call. The tabs it reaches are noted in its context, and
  // left when its work has ended, however it ended.
  async runCall(work, { signal = null, heldMs = HELD_INPUT_MS } = {}) {
    const store = {
      kind: "call",
      entered: new Set(),
      ended: false,
      signal,
      // What it has down (inputHeld), and who waits for that to be let go.
      held: 0,
      released: [],
    };
    store.root = store;
    try {
      return await context.run(store, work);
    } finally {
      // From here it begins nothing more.
      store.ended = true;
      const leaveAll = () => {
        for (const key of store.entered) {
          this.leave(key);
        }
      };
      if (store.held > 0) {
        // Not waited for by whoever made the call.
        let timer;
        void Promise.race([
          new Promise((resolve) => {
            store.released.push(resolve);
          }),
          new Promise((resolve) => {
            timer = setTimeout(() => {
              // Not let go in time: it is not let go later either.
              store.holdGone = true;
              resolve();
            }, heldMs);
            timer.unref?.();
          }),
        ]).then(() => {
          clearTimeout(timer);
          leaveAll();
        });
      } else {
        leaveAll();
      }
    }
  }

  // The call that is running here is about to ask something of a tab.
  // Null when it may go on at once; else a promise that resolves once the
  // reaction that has the tab's turn is over, and rejects when the call is
  // cancelled or has ended meanwhile. Nothing for what is not a call.
  enter(key) {
    const store = currentCall();
    if (!store || store.entered.has(key)) {
      return null;
    }
    const tab = this.tab(key);
    if (!tab.reacting) {
      store.entered.add(key);
      tab.calls += 1;
      return null;
    }
    // A call that waits is ahead of the next reaction.
    tab.waiting += 1;
    return (async () => {
      while (tab.reacting) {
        await new Promise((resolve, reject) => {
          const onAbort = () => reject(stopped(store.signal));
          if (store.signal?.aborted) {
            onAbort();
            return;
          }
          store.signal?.addEventListener("abort", onAbort, { once: true });
          tab.reacting.finally(() => {
            store.signal?.removeEventListener("abort", onAbort);
            resolve();
          });
        });
      }
      // Cancelled in the moment the tab was handed over, or over.
      if (store.ended || store.signal?.aborted) {
        throw stopped(store.signal);
      }
      // Another part of the same call may have come to the tab meanwhile.
      if (!store.entered.has(key)) {
        store.entered.add(key);
        tab.calls += 1;
      }
    })().finally(() => {
      tab.waiting -= 1;
      this.wake(tab);
      this.forget(key);
    });
  }

  // Lets a waiting reaction look again once no call is on the tab or
  // waits for it.
  wake(tab) {
    if (tab.calls === 0 && tab.waiting === 0) {
      for (const resolve of tab.idle.splice(0)) {
        resolve();
      }
    }
  }

  leave(key) {
    const tab = this.tabs.get(key);
    if (!tab) {
      return;
    }
    tab.calls -= 1;
    this.wake(tab);
    this.forget(key);
  }

  // A reaction's turn on a tab: waited for until no call is on the tab
  // and no other reaction has it. leave is what the reaction's input is
  // held to (a pin, the watch's end). Resolves to { run, release }: run
  // runs the reaction's work as the reaction; release gives the tab back
  // and takes the leave away, so that what is still under way sends
  // nothing more. Rejects when signal is aborted while it waits.
  async take(key, { signal = null, leave = {}, limitMs = null } = {}) {
    if (signal?.aborted) {
      throw stopped(signal);
    }
    const tab = this.tab(key);
    // Kept while this waits: the tab's entry is the one the turn is
    // taken on.
    tab.taking += 1;
    try {
      while (tab.calls > 0 || tab.waiting > 0 || tab.reacting) {
        await new Promise((resolve, reject) => {
          const wake = () => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
          };
          const onAbort = () => {
            const at = tab.idle.indexOf(wake);
            if (at !== -1) {
              tab.idle.splice(at, 1);
            }
            reject(stopped(signal));
          };
          if (signal?.aborted) {
            onAbort();
            return;
          }
          signal?.addEventListener("abort", onAbort, { once: true });
          // Woken when the reaction that has the tab is over, or when the
          // last call has left it; looked at again either way.
          if (tab.reacting) {
            tab.reacting.finally(wake);
          } else {
            tab.idle.push(wake);
          }
        });
      }
      // Ended in the moment the tab became free.
      if (signal?.aborted) {
        throw stopped(signal);
      }
    } catch (error) {
      tab.taking -= 1;
      this.forget(key);
      throw error;
    }
    tab.taking -= 1;
    let over;
    tab.reacting = new Promise((resolve) => {
      over = resolve;
    });
    const store = {
      kind: "reaction",
      ...leave,
      revoked: false,
      // How long the turn may last, by a clock that does not jump.
      ...(limitMs === null ? {} : { expiresAt: performance.now() + limitMs }),
    };
    let released = false;
    return {
      run: (work) => context.run(store, work),
      // Whether the time the turn may last is up, whoever noticed first.
      expired: () =>
        store.expiresAt !== undefined && performance.now() >= store.expiresAt,
      release: () => {
        if (released) {
          return;
        }
        released = true;
        // Taken away first: a waiting call gets a tab nothing else acts
        // on.
        store.revoked = true;
        tab.reacting = null;
        over();
        this.forget(key);
      },
    };
  }
}

// Runs work as what no tool call owns: a watch's reading, which whatever
// started it may have left running inside a call that is still going.
export function inBackground(work) {
  return context.run({ kind: "background" }, work);
}

// An adapter whose every call that names a tab, by a session of it or by
// the tab itself, first comes to that tab for the tool call that is
// running. Calls that name none, and what is not a tool call, go through
// as they are.
export function withTurns(adapter, turns) {
  const tabOf = (id) => {
    for (const session of adapter.listSessions?.() ?? []) {
      if (session.sessionId === id || session.targetId === id) {
        return session.targetId ?? null;
      }
    }
    return null;
  };
  return new Proxy(adapter, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") {
        return value;
      }
      // A tab that has no session yet is named by itself: the call that
      // attaches to it or closes it is on it all the same.
      const byTab = property === "attachToTarget" || property === "closeTarget";
      return (...args) => {
        const key =
          typeof args[0] === "string" && currentCall()
            ? byTab
              ? args[0]
              : tabOf(args[0])
            : null;
        const waiting = key === null ? null : turns.enter(key);
        if (!waiting) {
          return value.apply(target, args);
        }
        const result = waiting.then(() => value.apply(target, args));
        // A caller that did not wait for it is not brought down by its
        // refusal.
        result.catch(() => {});
        return result;
      };
    },
  });
}

import assert from "node:assert/strict";
import test from "node:test";

import { openWatchMemory } from "./watch-memory.mjs";
import {
  WATCH_STATE_KEYS,
  keyId,
  triggerDefinitionHash,
} from "./watch-state.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const secret = Buffer.alloc(32, 3);
const url = "https://example.com/inbox";
const rows = {
  name: "rows",
  items: ".row",
  fields: { text: {} },
  key: ["text"],
};
const definition = triggerDefinitionHash({ url, trigger: rows });
const id = (key) => keyId(secret, definition, key);

// A store that keeps what it is given in memory.
function fakeStore(saved = null) {
  const store = {
    saved,
    saves: 0,
    fail: false,
    load: async () => store.saved,
    secret: async () => secret,
    save: async (state) => {
      if (store.fail) {
        throw new Error("ENOSPC");
      }
      store.saves += 1;
      store.saved = state;
    },
  };
  return store;
}
const open = (store, extra = {}) =>
  openWatchMemory({ store, url, triggers: [rows], saveEveryMs: 10, ...extra });

test("memory resumes a trigger from the keys saved for its definition, and no other", async () => {
  const saved = {
    triggers: new Map([
      ["rows", { def: definition, here: [id("a")], gone: [id("b")] }],
    ]),
  };
  const resumed = await open(fakeStore(saved));
  assert.deepEqual(resumed.resumed, ["rows"]);
  assert.deepEqual(resumed.fresh, []);
  const [entry] = resumed.memory.entries;
  assert.equal(entry.resumed, true);
  assert.deepEqual(
    [...entry.seen],
    [
      [id("b"), false],
      [id("a"), true],
    ],
  );
  assert.equal(entry.idOf("a"), id("a"));
  assert.equal(entry.cap, WATCH_STATE_KEYS);

  // The same name with other items is another trigger: it starts fresh.
  const changed = await open(fakeStore(saved), {
    triggers: [{ ...rows, items: ".line" }],
  });
  assert.deepEqual(changed.resumed, []);
  assert.deepEqual(changed.fresh, ["rows"]);
  assert.equal(changed.memory.entries[0].resumed, false);
  assert.equal(changed.memory.entries[0].seen.size, 0);

  // With nothing saved, nothing is said to start fresh.
  const first = await open(fakeStore());
  assert.deepEqual(first.resumed, []);
  assert.deepEqual(first.fresh, []);

  // What its steps are, or how it refires, is not what its keys mean.
  const stepped = await open(fakeStore(saved), {
    triggers: [{ ...rows, refire: "never", steps: [{ tool: "return" }] }],
  });
  assert.deepEqual(stepped.resumed, ["rows"]);
});

test("nothing is saved before the watch is armed, and then only what changed", async () => {
  const store = fakeStore();
  const kept = await open(store);
  let here = ["one"];
  kept.memory.snapshot = () => [{ name: "rows", here, gone: [] }];
  // While the watch is being armed its readings change things, and
  // nothing is written: a start that fails leaves no trace.
  kept.memory.onChange();
  await sleep(30);
  assert.equal(store.saves, 0);
  assert.equal(await kept.close({ save: false }), true);
  assert.equal(store.saves, 0);

  // Armed: saved at once, then when something changed.
  const armed = await open(store);
  armed.memory.snapshot = () => [{ name: "rows", here, gone: [] }];
  await armed.armed();
  assert.equal(store.saves, 1);
  assert.deepEqual(store.saved.triggers.get("rows"), {
    def: definition,
    here: ["one"],
    gone: [],
  });
  armed.memory.onChange();
  await sleep(30);
  assert.equal(store.saves, 1, "the same again is not written again");
  here = ["one", "two"];
  armed.memory.onChange();
  armed.memory.onChange();
  await sleep(30);
  assert.equal(store.saves, 2);
  // A checkpoint is a save that is waited for.
  here = ["one", "two", "three"];
  await armed.memory.checkpoint();
  assert.equal(store.saves, 3);
  assert.equal(await armed.close(), true);
  assert.equal(store.saves, 3);
});

test("a save holds no more keys than the file may, letting the oldest go", async () => {
  const store = fakeStore();
  const kept = await open(store);
  const here = Array.from({ length: WATCH_STATE_KEYS }, (unused, n) => `h${n}`);
  kept.memory.snapshot = () => [{ name: "rows", here, gone: ["g0", "g1"] }];
  await kept.armed();
  assert.deepEqual(store.saved.triggers.get("rows").gone, []);
  assert.equal(store.saved.triggers.get("rows").here.length, WATCH_STATE_KEYS);

  here.push("newest");
  await kept.save();
  const saved = store.saved.triggers.get("rows").here;
  assert.equal(saved.length, WATCH_STATE_KEYS);
  assert.equal(saved[0], "h1");
  assert.equal(saved.at(-1), "newest");
});

test("a save that fails is told once, and nothing is saved after it", async () => {
  const store = fakeStore();
  let told = 0;
  const kept = await open(store, { onFailed: () => (told += 1) });
  let here = ["one"];
  kept.memory.snapshot = () => [{ name: "rows", here, gone: [] }];
  await kept.armed();
  store.fail = true;
  here = ["one", "two"];
  await assert.rejects(kept.memory.checkpoint(), /ENOSPC/);
  store.fail = false;
  await assert.rejects(kept.save(), /ENOSPC/);
  kept.memory.onChange();
  await sleep(30);
  assert.equal(told, 1);
  assert.equal(store.saves, 1);
  assert.equal(await kept.close(), false);
});

test("a new tab goes on from what the tab before knew, its guards included", async () => {
  const store = fakeStore();
  const kept = await open(store);
  const first = kept.memory;
  first.snapshot = () => [
    { name: "rows", here: ["a"], gone: ["b"], runs: [1, 2], off: true },
  ];
  await kept.armed();
  const next = kept.carryOver();
  assert.notEqual(next, first);
  assert.equal(kept.memory, next);
  const [entry] = next.entries;
  assert.equal(entry.resumed, true);
  assert.deepEqual(
    [...entry.seen],
    [
      ["b", false],
      ["a", true],
    ],
  );
  assert.deepEqual(entry.runs, [1, 2]);
  assert.equal(entry.off, true);
  // Nothing is saved on the new tab's account until it is armed: a try
  // that fails leaves what the last armed tab knew, also for the try
  // after it.
  next.snapshot = () => [
    { name: "rows", here: ["a", "x"], gone: [], runs: [], off: false },
  ];
  next.onChange();
  await sleep(30);
  await kept.save();
  assert.equal(store.saves, 1);
  const third = kept.carryOver();
  assert.deepEqual(
    [...third.entries[0].seen],
    [
      ["b", false],
      ["a", true],
    ],
  );
  third.snapshot = next.snapshot;
  await kept.armed();
  assert.equal(store.saves, 2);
  assert.deepEqual(store.saved.triggers.get("rows").here, ["a", "x"]);
});

test("a key that is held is left out of what is saved until it was let go as often", async () => {
  const store = fakeStore();
  const memory = await open(store);
  const [entry] = memory.memory.entries;
  // What the registry adds when the watch is armed.
  memory.memory.snapshot = () => [
    {
      name: "rows",
      here: [...entry.seen].filter(([, here]) => here).map(([key]) => key),
      gone: [...entry.seen].filter(([, here]) => !here).map(([key]) => key),
      acted: [],
      runs: [],
      off: false,
    },
  ];
  await memory.armed();
  entry.seen.set(id("a"), true);
  entry.seen.set(id("b"), true);
  entry.seen.set(id("c"), false);
  memory.hold({ trigger: 0, id: id("b") });
  memory.hold({ trigger: 0, id: id("b") });
  memory.hold({ trigger: 0, id: id("c") });
  await memory.save();
  assert.deepEqual(store.saved.triggers.get("rows"), {
    def: definition,
    here: [id("a")],
    gone: [],
  });
  assert.equal(store.saved.unfinished, false);

  // A new tab's memory has them all the same: seen, and not reported
  // again.
  const carried = memory.carryOver();
  assert.deepEqual(
    [...carried.entries[0].seen.keys()].sort(),
    [id("a"), id("b"), id("c")].sort(),
  );

  // One of two lines of b got its program: the other still waits.
  memory.release({ trigger: 0, id: id("b") });
  await memory.began();
  assert.deepEqual(store.saved.triggers.get("rows").here, [id("a")]);
  assert.equal(store.saved.unfinished, true);
  await memory.ended();
  assert.equal(store.saved.unfinished, false);
  memory.release({ trigger: 0, id: id("b") });
  memory.release({ trigger: 0, id: id("c") });
  // Let go once more than held: nothing to undo.
  memory.release({ trigger: 0, id: id("c") });
  await memory.began();
  assert.deepEqual(store.saved.triggers.get("rows"), {
    def: definition,
    here: [id("a"), id("b")],
    gone: [id("c")],
  });
});

test("a line that got no program keeps its key off the disk until a later line of the key gets one", async () => {
  const store = fakeStore();
  const memory = await open(store);
  const [entry] = memory.memory.entries;
  const acted = [];
  memory.memory.snapshot = () => [
    {
      name: "rows",
      here: [...entry.seen.keys()],
      gone: [],
      acted: [...acted],
      runs: [],
      off: false,
    },
  ];
  await memory.armed();
  const saved = async () => {
    await memory.save();
    return store.saved.triggers.get("rows").here;
  };
  const key = { trigger: 0, id: id("k") };
  // A line of the key: held when it was taken, with a number of its own.
  const line = () => ({ ...key, hold: memory.hold(key) });
  entry.seen.set(id("k"), true);
  // Refused by a full lane.
  const refused = line();
  memory.miss(refused);
  memory.release(refused);
  assert.deepEqual(await saved(), []);
  // The item came back, and this line gets its program: one hold, one
  // release, and the key is kept.
  const second = line();
  assert.deepEqual(await saved(), []);
  memory.release(second);
  assert.deepEqual(await saved(), [id("k")]);

  // The later of two lines that wait is missed: the miss outlasts both.
  const older = line();
  const later = line();
  memory.miss(later);
  memory.release(later);
  memory.release(older);
  assert.deepEqual(await saved(), []);
  // The older of two is missed after its hold was let go, as where its
  // program could not be started: that says nothing about the later
  // one, which gets its program and is kept.
  const failed = line();
  const waiting = line();
  memory.release(failed);
  memory.miss(failed);
  assert.deepEqual(await saved(), []);
  memory.release(waiting);
  assert.deepEqual(await saved(), [id("k")]);
  // Missed after its hold was let go, with no other line of the key.
  const alone = line();
  memory.release(alone);
  assert.deepEqual(await saved(), [id("k")]);
  memory.miss(alone);
  assert.deepEqual(await saved(), []);

  // A line is let go for its program, a later line of the key is done
  // with at once (held and let go, as one that starts no program), and
  // then the first one's program cannot be started after all. The miss
  // is the older line's: the later one had its say, and the key is kept.
  const launching = line();
  memory.release(launching);
  const passedOver = line();
  memory.release(passedOver);
  assert.deepEqual(await saved(), [id("k")]);
  memory.miss(launching);
  assert.deepEqual(await saved(), [id("k")]);
  // The other way round: the miss comes first, and the later line
  // clears it.
  const failing = line();
  memory.release(failing);
  memory.miss(failing);
  assert.deepEqual(await saved(), []);
  const after = line();
  memory.release(after);
  assert.deepEqual(await saved(), [id("k")]);

  // What a reaction acted on is kept whatever waits: its action must
  // not be sent again. A new tab's memory knows it was acted on, too.
  acted.push(id("k"));
  assert.deepEqual(await saved(), [id("k")]);
  const carried = memory.carryOver();
  assert.deepEqual(carried.entries[0].acted, [id("k")]);
  carried.snapshot = () => [
    {
      name: "rows",
      here: [id("k")],
      gone: [],
      acted: [...carried.entries[0].acted],
      runs: [],
      off: false,
    },
  ];
  await memory.armed();
  assert.deepEqual(store.saved.triggers.get("rows").here, [id("k")]);
});

test("the word of a program that was under way is kept until this run has said it", async () => {
  const store = fakeStore({
    triggers: new Map([["rows", { def: definition, here: [], gone: [] }]]),
    unfinished: true,
  });
  const memory = await open(store);
  memory.memory.snapshot = () => [
    { name: "rows", here: [], gone: [], runs: [], off: false },
  ];
  assert.equal(memory.unknown, true);
  // Kept through the save at arming: a run that dies before it has said
  // so leaves the word for the next one.
  await memory.armed();
  assert.equal(store.saved.unfinished, true);
  await memory.said();
  assert.equal(memory.unknown, false);
  assert.equal(store.saved.unfinished, false);

  const none = await open(fakeStore());
  assert.equal(none.unknown, false);
});

import {
  WATCH_STATE_KEYS,
  keyId,
  triggerDefinitionHash,
} from "./watch-state.mjs";

// What a watcher that keeps its keys ("afterGap": "fire") gives the watch
// registry as memory, and how that is saved: once its watch is armed, then
// at most every saveEveryMs while something changed, at once where the
// watch must not go on before it is on disk (a reaction's first action, a
// report for a key that is back), and at the end. Nothing is saved for a
// watch that is still being armed: a start that fails leaves what was
// saved as it was.
//
// For a watcher that starts programs, a key can be held: seen in memory,
// so that it is not reported again in this run, and left out of what is
// saved until its program is about to start, so that the next run finds
// it again if this one goes first.

export const WATCH_SAVE_EVERY_MS = 2000;

// triggers are the watch's triggers after their defaults. onFailed is told
// once when a save fails; the watcher must not go on then, since what it
// would do next is no longer written down.
export async function openWatchMemory({
  store,
  url,
  urlPrefix,
  triggers,
  onFailed,
  saveEveryMs = WATCH_SAVE_EVERY_MS,
}) {
  const saved = await store.load();
  const secret = await store.secret();
  const kept = triggers.map((trigger) => {
    const definition = triggerDefinitionHash({ url, urlPrefix, trigger });
    const before = saved?.triggers.get(trigger.name);
    // Saved keys mean something only for the trigger they were made by.
    const resumed = before?.def === definition;
    const seen = new Map();
    if (resumed) {
      for (const id of before.gone) {
        seen.set(id, false);
      }
      for (const id of before.here) {
        seen.set(id, true);
      }
    }
    return { name: trigger.name, definition, resumed, seen };
  });

  // What the registry is given: remade for each tab the watch gets, from
  // what the tab before it left.
  const entriesFrom = (parts) =>
    kept.map(({ definition }, index) => ({
      idOf: (key) => keyId(secret, definition, key),
      cap: WATCH_STATE_KEYS,
      ...parts[index],
    }));
  let memory = null;
  // The memory of the watch that was armed last: what is saved is what it
  // remembers, also while a tab that was lost is being replaced.
  let source = null;
  // Whether the watch memory was made for is armed: nothing is saved on
  // its account before.
  let started = false;
  let lastSaved = null;
  // Keys left out of what is saved, by trigger: id -> how many lines of
  // it still wait for their program (waiting), and whether its latest
  // line is one that will not get its program (missed).
  const held = kept.map(() => new Map());
  let holds = 0;
  // The number of each key's latest line, kept after that line was let
  // go: an older line's miss that comes later still finds that a newer
  // line of the key has had its say. For as many keys as are saved: past
  // that, a miss counts again, and its item is reported once more at
  // the next start, which a report may be. A miss is never dropped for
  // want of this: that would lose the item's program for good.
  const newest = kept.map(() => new Map());
  // A program is under way; and one of the run before may not have ended,
  // which this run has not said yet.
  let running = false;
  let unknown = saved?.unfinished === true;
  let failure = null;
  let timer = null;
  let chain = Promise.resolve();

  // Saves what the watch remembers now, unless that is what was saved
  // last. Saves follow one another; one that fails is the last.
  const save = () => {
    chain = chain.then(async () => {
      if (failure || !source?.snapshot) {
        return;
      }
      const state = new Map(
        source.snapshot().map(({ name, here, gone, acted }, index) => {
          // Never more than the file may hold, whatever a reading has
          // just added: the ones seen longest ago go, gone ones first.
          const waiting = held[index];
          if (waiting.size > 0) {
            // What a reaction acted on is kept whatever waits: it was
            // written down so that the action is not sent again.
            const done = new Set(acted);
            const keep = (id) => !waiting.has(id) || done.has(id);
            here = here.filter(keep);
            gone = gone.filter(keep);
          }
          const over = Math.max(
            0,
            here.length + gone.length - WATCH_STATE_KEYS,
          );
          return [
            name,
            {
              def: kept[index].definition,
              here: here.slice(Math.max(0, over - gone.length)),
              gone: gone.slice(Math.min(over, gone.length)),
            },
          ];
        }),
      );
      const unfinished = running || unknown;
      const text = JSON.stringify([[...state], unfinished]);
      if (text === lastSaved) {
        return;
      }
      try {
        await store.save({ triggers: state, unfinished });
        lastSaved = text;
      } catch (error) {
        failure = error;
        onFailed?.(error);
      }
    });
    return chain.then(() => {
      if (failure) {
        throw failure;
      }
    });
  };
  const adopt = (entries) => {
    memory = {
      entries,
      // Before a reaction's first action, and before a report for a key
      // that is back: the watch goes on only once this is on disk.
      checkpoint: save,
      onChange: () => {
        if (started && !timer && !failure) {
          timer = setTimeout(() => {
            timer = null;
            save().catch(() => {});
          }, saveEveryMs);
          timer.unref?.();
        }
      },
    };
    return memory;
  };
  adopt(
    entriesFrom(
      kept.map(({ resumed, seen }) => ({
        seen,
        resumed,
        runs: [],
        off: false,
      })),
    ),
  );

  return {
    // The triggers that go on from saved keys, and, where something was
    // saved, those that do not: new ones, and ones the file changed.
    resumed: kept.filter(({ resumed }) => resumed).map(({ name }) => name),
    fresh: saved
      ? kept.filter(({ resumed }) => !resumed).map(({ name }) => name)
      : [],
    get memory() {
      return memory;
    },
    // The watch that memory was given to is armed: what it starts from is
    // saved now, and from here on as it changes.
    armed() {
      source = memory;
      started = true;
      return save();
    },
    // Memory for a new tab of the same watch: every trigger goes on from
    // what the tab armed last knew, its guards included. Nothing is saved
    // on the new tab's account until it is armed.
    carryOver() {
      started = false;
      clearTimeout(timer);
      timer = null;
      const left = source?.snapshot?.();
      return adopt(
        entriesFrom(
          kept.map(({ seen }, index) => {
            const from = left?.[index];
            if (!from) {
              return { seen, resumed: true, runs: [], off: false };
            }
            const known = new Map();
            for (const id of from.gone) {
              known.set(id, false);
            }
            for (const id of from.here) {
              known.set(id, true);
            }
            return {
              seen: known,
              resumed: true,
              // What reactions acted on stays kept whatever waits, in
              // the new tab as in the old.
              acted: from.acted ?? [],
              runs: from.runs,
              off: from.off,
            };
          }),
        ),
      );
    },
    save,
    // A line of this key waits for its program: the key is left out of
    // what is saved, until release was called as often as hold. A line
    // that will not get its program is a miss: the key stays out, so that
    // the next run finds its item again, until a later line of it is
    // held. hold answers with a number for its line, and a miss counts
    // only for the key's latest line: an older line's miss says nothing
    // about a later one that waits.
    hold({ trigger, id }) {
      const entry = held[trigger].get(id) ?? { waiting: 0 };
      holds += 1;
      newest[trigger].delete(id);
      newest[trigger].set(id, holds);
      if (newest[trigger].size > WATCH_STATE_KEYS) {
        newest[trigger].delete(newest[trigger].keys().next().value);
      }
      held[trigger].set(id, {
        waiting: entry.waiting + 1,
        missed: false,
        latest: holds,
      });
      return holds;
    },
    release({ trigger, id }) {
      const entry = held[trigger].get(id);
      if (!entry) {
        return;
      }
      const waiting = Math.max(0, entry.waiting - 1);
      if (waiting === 0 && !entry.missed) {
        held[trigger].delete(id);
      } else {
        held[trigger].set(id, { ...entry, waiting });
      }
    },
    miss({ trigger, id, hold }) {
      const entry = held[trigger].get(id);
      const latest = entry?.latest ?? newest[trigger].get(id);
      if (latest !== undefined && latest !== hold) {
        return;
      }
      held[trigger].set(id, {
        waiting: entry?.waiting ?? 0,
        missed: true,
        latest: hold,
      });
    },
    // Around a program: what is saved while it runs says so, so that a
    // watcher that dies meanwhile leaves word of it.
    began() {
      running = true;
      return save();
    },
    ended() {
      running = false;
      return save();
    },
    // Whether a program of the run before may not have ended; said() once
    // this run has told its reader.
    get unknown() {
      return unknown;
    },
    said() {
      unknown = false;
      return save();
    },
    // The last save. Resolves to whether what the watch remembers is on
    // disk.
    async close({ save: last = true } = {}) {
      clearTimeout(timer);
      timer = null;
      if (last) {
        await save().catch(() => {});
      } else {
        await chain;
      }
      return !failure;
    },
  };
}

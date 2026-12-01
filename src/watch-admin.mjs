import { isWatchName } from "./watches.mjs";
import {
  WatchNameTaken,
  inspectWatch,
  listWatchNames,
  removeWatch,
  requestWatchStop,
  watchHolder,
  watchStateRoot,
  withdrawWatchStop,
} from "./watch-state.mjs";

// watch ls, watch stop and watch rm: what is kept for watch names, read
// and changed through the state directory. They never talk to a browser.

export const WATCH_ADMIN_COMMANDS = ["ls", "stop", "rm"];

const ADMIN_LIMITS = {
  // How long watch stop waits for the watcher to be gone, and how often
  // it looks. A watcher that runs programs says how long its ending may
  // take, and is waited for that long; told to stop now, it gets
  // stopNowWaitMs.
  stopWaitMs: 10_000,
  stopNowWaitMs: 20_000,
  stopPollMs: 100,
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Resolves with the exit code: 0 when it did what was asked.
export async function runWatchAdmin({
  positional,
  options = {},
  env = process.env,
  output = process.stdout,
  errorOutput = process.stderr,
  limits = {},
}) {
  const { stopWaitMs, stopNowWaitMs, stopPollMs } = {
    ...ADMIN_LIMITS,
    ...limits,
  };
  const [command, ...rest] = positional;
  const say = (text) => {
    try {
      errorOutput.write(`${text}\n`);
    } catch {
      // Nobody reads the notices.
    }
  };
  // watch stop --now: without waiting for a program the watcher runs.
  const { now: nowOption, ...others } = command === "stop" ? options : {};
  const now = nowOption !== undefined;
  if (typeof nowOption === "string") {
    // The option parser gives a flag the word after it.
    rest.push(nowOption);
  }
  const [option] = Object.keys(command === "stop" ? others : options);
  if (option !== undefined) {
    say(`watch ${command} does not take --${option}`);
    return 1;
  }
  const root = watchStateRoot({ env });

  try {
    if (command === "ls") {
      if (rest.length > 0) {
        say("watch ls takes no name: it lists them all");
        return 1;
      }
      for (const name of await listWatchNames(root)) {
        const { instance: unused, ...line } = await inspectWatch({
          root,
          name,
        });
        void unused;
        output.write(`${JSON.stringify(line)}\n`);
        if (line.state === "dead") {
          say(
            `watch ls: the watcher named ${name} was killed; the tab it had opened may still be open in the browser`,
          );
        }
      }
      return 0;
    }

    const [name] = rest;
    if (rest.length !== 1 || !isWatchName(name)) {
      say(
        `give one watch name: mcp-browser-dev-tools watch ${command} <name> (watch ls lists them)`,
      );
      return 1;
    }

    if (command === "stop") {
      // One deadline for all of it, by a clock that does not jump. It
      // moves out once, when the watcher has said how long it may take.
      const started = performance.now();
      let waitMs = now ? stopNowWaitMs : stopWaitMs;
      let runsPrograms = false;
      const late = () => performance.now() >= started + waitMs;
      // The run to ask: the one that holds the name, once it has said
      // the same twice. A watcher that has just started holds the name a
      // moment before it says which run it is.
      let instance = null;
      for (let said = null; ;) {
        const holder = await watchHolder({ root, name });
        if (!holder.running) {
          say(`watch stop: no watcher named ${name} is running`);
          return 1;
        }
        if (holder.instance && holder.instance === said) {
          instance = said;
          runsPrograms = holder.stopWithin !== null;
          if (now) {
            waitMs = stopNowWaitMs;
          } else if (runsPrograms) {
            waitMs = holder.stopWithin * 1000;
          }
          break;
        }
        said = holder.instance;
        if (late()) {
          say(
            `watch stop: the watcher named ${name} has not said which run it is; try again`,
          );
          return 1;
        }
        await sleep(stopPollMs);
      }
      // (Not written when that run has gone this very moment.) The word
      // "now" is there before the request it goes with, so that a watcher
      // that sees the request sees both.
      if (now) {
        await requestWatchStop({ root, name, instance, now: true });
      }
      await requestWatchStop({ root, name, instance });
      // Gone when the lock is free, or when another run says it has the
      // name. A name that is held with nobody saying so is still that
      // run's: it writes its record off just before it lets go.
      for (;;) {
        await sleep(stopPollMs);
        const holder = await watchHolder({ root, name });
        if (
          !holder.running ||
          (holder.instance !== null && holder.instance !== instance)
        ) {
          // It may have gone before it saw the request.
          await withdrawWatchStop({ root, name, instance });
          say(`watch ${name}: stopped`);
          return 0;
        }
        if (late()) {
          say(
            `watch stop: the watcher named ${name} was asked to stop and is still running after ${waitMs / 1000} s${runsPrograms && !now ? `; "watch stop ${name} --now" does not wait for a program it runs` : ""}`,
          );
          return 1;
        }
      }
    }

    try {
      if (!(await removeWatch({ root, name }))) {
        say(`watch rm: nothing is kept for a watch named ${name}`);
        return 1;
      }
    } catch (error) {
      if (error instanceof WatchNameTaken) {
        say(
          `watch rm: a watcher named ${name} is running; stop it first (watch stop ${name})`,
        );
        return 1;
      }
      throw error;
    }
    say(`watch ${name}: what was kept for it is removed`);
    return 0;
  } catch (error) {
    say(
      `watch ${command}: the state directory cannot be used (${error.message}). It is ${root}; MCP_BROWSER_STATE_DIR names another`,
    );
    return 1;
  }
}

import { isWatchName } from "./watches.mjs";
import {
  WatchNameTaken,
  inspectWatch,
  listWatchNames,
  removeWatch,
  requestWatchStop,
  watchStateRoot,
} from "./watch-state.mjs";

// watch ls, watch stop and watch rm: what is kept for watch names, read
// and changed through the state directory. They never talk to a browser.

export const WATCH_ADMIN_COMMANDS = ["ls", "stop", "rm"];

const ADMIN_LIMITS = {
  // How long watch stop waits for the watcher to be gone, and how often
  // it looks.
  stopWaitMs: 10_000,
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
  const { stopWaitMs, stopPollMs } = { ...ADMIN_LIMITS, ...limits };
  const [command, ...rest] = positional;
  const say = (text) => {
    try {
      errorOutput.write(`${text}\n`);
    } catch {
      // Nobody reads the notices.
    }
  };
  const [option] = Object.keys(options);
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
      const before = await inspectWatch({ root, name });
      if (!(await requestWatchStop({ root, name }))) {
        say(`watch stop: no watcher named ${name} is running`);
        return 1;
      }
      // Gone when its lock is free, or when another watcher has the
      // name by now.
      for (let waited = 0; waited < stopWaitMs; waited += stopPollMs) {
        await sleep(stopPollMs);
        const now = await inspectWatch({ root, name });
        if (now.state !== "running" || now.instance !== before.instance) {
          say(`watch ${name}: stopped`);
          return 0;
        }
      }
      say(
        `watch stop: the watcher named ${name} was asked to stop and is still running after ${stopWaitMs / 1000} s`,
      );
      return 1;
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

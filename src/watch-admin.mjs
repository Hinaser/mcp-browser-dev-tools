import { createHash } from "node:crypto";
import os from "node:os";

import { actionFields, inspectProgram, planPrograms } from "./watch-exec.mjs";
import {
  grantToken,
  readGrants,
  recordGrant,
  revokeGrants,
  samePrograms,
} from "./watch-grants.mjs";
import {
  listHomeWatches,
  readFileBytes,
  watchHomeRoot,
} from "./watch-home.mjs";
import { actingStepCounts, isWatchName } from "./watches.mjs";
import {
  WatchNameTaken,
  inspectWatch,
  listWatchNames,
  removeWatch,
  requestWatchStop,
  watchHolder,
  watchStateRoot,
  watchStateRootIsFixed,
  withdrawWatchStop,
} from "./watch-state.mjs";

// watch ls, watch stop, watch rm and watch allow: what is kept for watch
// names, read and changed through the state directory. They never talk
// to a browser.

export const WATCH_ADMIN_COMMANDS = ["ls", "stop", "rm", "allow"];

// The largest watch file ls reads to say whether its content is allowed:
// the size a watch file may have.
const LISTED_FILE_BYTES = 64 * 1024;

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

// Resolves with the exit code: 0 when it did what was asked. By then
// every line it printed was taken: the command exits right after, and a
// line that still waited for a slow reader would be lost.
export async function runWatchAdmin({ output = process.stdout, ...rest }) {
  const taken = [];
  const lines = {
    write(text) {
      taken.push(
        new Promise((resolve) => {
          try {
            output.write(text, () => resolve());
          } catch {
            // The reader has gone.
            resolve();
          }
        }),
      );
      return true;
    },
  };
  try {
    return await adminCommand({ ...rest, output: lines });
  } finally {
    await Promise.all(taken);
  }
}

async function adminCommand({
  positional,
  options = {},
  env = process.env,
  output,
  errorOutput = process.stderr,
  limits = {},
  // How a watch file is read, as a start reads it: the watch command's
  // own reader, handed in by it.
  readPlan = null,
  // What a start checks of a watch before it opens a tab.
  checkPlan = () => {},
  homeDirectory = os.homedir(),
  platform = process.platform,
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
  const root = watchStateRoot({ env, home: homeDirectory });
  if (command === "allow") {
    return allow({
      rest,
      options,
      root,
      env,
      homeDirectory,
      platform,
      readPlan,
      checkPlan,
      output,
      say,
    });
  }
  const [option] = Object.keys(command === "stop" ? others : options);
  if (option !== undefined) {
    say(`watch ${command} does not take --${option}`);
    return 1;
  }

  try {
    if (command === "ls") {
      if (rest.length > 0) {
        say("watch ls takes no name: it lists them all");
        return 1;
      }
      // The names that have something kept, and those that have a watch
      // file in the home folder and nothing kept yet.
      const kept = await listWatchNames(root);
      // The folder is read once, for every name.
      let inHome = { names: [], fileOf: async () => undefined, more: false };
      try {
        inHome = await listHomeWatches({
          root: watchHomeRoot({ env, home: homeDirectory, platform }),
          platform,
        });
      } catch (error) {
        say(`watch ls: the home folder is left out (${error.message})`);
      }
      if (inHome.more) {
        say(
          `watch ls: the home folder has more entries than were looked at, after ${inHome.names.length} watch files; a name with something kept is listed with its file all the same`,
        );
      }
      let grants = [];
      try {
        grants = watchStateRootIsFixed({ env, platform, home: homeDirectory })
          ? await readGrants(root)
          : [];
      } catch (error) {
        say(`watch ls: ${error.message}`);
      }
      const names = [...new Set([...kept, ...inHome.names])].sort();
      for (const name of names) {
        const { instance: unused, ...inspected } = kept.includes(name)
          ? await inspectWatch({ root, name })
          : { name, state: "new" };
        void unused;
        const line = {
          ...inspected,
          ...(await homeFileFacts({
            file: await inHome.fileOf(name),
            name,
            grants,
          })),
        };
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

// For watch ls: the home folder's file of a name, and what its content
// as it is now was allowed. The file is read as a start reads it: never
// waited for, and never more of it than a watch file may hold.
async function homeFileFacts({ file, name, grants }) {
  if (file === undefined) {
    return {};
  }
  const grant = grants.find((candidate) => candidate.name === name);
  let allowed = [];
  if (grant) {
    try {
      const sha256 = createHash("sha256")
        .update(await readFileBytes(file, LISTED_FILE_BYTES))
        .digest("hex");
      if (sha256 === grant.sha256) {
        allowed = [
          ...(grant.steps ? ["steps"] : []),
          ...(grant.exec ? ["exec"] : []),
        ];
      }
    } catch {
      // A file that cannot be read is allowed nothing.
    }
  }
  return { file, ...(allowed.length > 0 ? { allowed } : {}) };
}

// watch allow: shows what a watch file may do, and records the permission
// for its name and content once the value that was shown is given back.
async function allow({
  rest,
  options,
  root,
  env,
  homeDirectory,
  platform,
  readPlan,
  checkPlan,
  output,
  say,
}) {
  const usage =
    "mcp-browser-dev-tools watch allow <file or name> [--name N] [--confirm VALUE], watch allow --list, or watch allow --revoke <name, id or hash>";
  const { confirm, name, list, revoke, ...others } = options;
  const [unknown] = Object.keys(others);
  if (unknown !== undefined) {
    say(`watch allow does not take --${unknown}: ${usage}`);
    return 1;
  }
  const print = (line) => output.write(`${JSON.stringify(line)}\n`);
  const unusable = (error) => {
    say(
      `watch allow: the state directory cannot be used (${error.message}). It is ${root}; MCP_BROWSER_STATE_DIR names another`,
    );
    return 1;
  };
  // A folder of the working directory is not where the user's word is
  // kept: a repository could bring one along, permissions and all.
  if (!watchStateRootIsFixed({ env, platform, home: homeDirectory })) {
    say(
      "watch allow: a state directory that is given by a relative path keeps no permissions; give MCP_BROWSER_STATE_DIR (or the variable the state directory comes from) a full path",
    );
    return 1;
  }

  if (list !== undefined || revoke !== undefined) {
    if (
      rest.length > 0 ||
      confirm !== undefined ||
      name !== undefined ||
      (list !== undefined && (list !== true || revoke !== undefined)) ||
      (revoke !== undefined && typeof revoke !== "string")
    ) {
      say(`give ${usage}`);
      return 1;
    }
    try {
      if (list !== undefined) {
        for (const grant of await readGrants(root)) {
          print({ type: "grant", ...grant });
        }
        return 0;
      }
      const removed = await revokeGrants(root, revoke);
      if (removed.length === 0) {
        say(`watch allow: nothing is allowed under ${revoke}`);
        return 1;
      }
      for (const grant of removed) {
        say(
          `watch allow: the watch named ${grant.name} is no longer allowed (a watcher that is running goes on: watch stop ${grant.name})`,
        );
      }
      return 0;
    } catch (error) {
      return unusable(error);
    }
  }

  const [word] = rest;
  if (
    rest.length !== 1 ||
    (confirm !== undefined && typeof confirm !== "string") ||
    (name !== undefined && typeof name !== "string")
  ) {
    say(`give ${usage}`);
    return 1;
  }

  // Read as a start reads it. A dry run needs no permission, so the file
  // is read whatever was allowed before.
  let plan;
  const programs = [];
  try {
    plan = await readPlan(
      [word],
      { "dry-run": true, ...(name === undefined ? {} : { name }) },
      { env, homeDirectory },
    );
    // Nothing is allowed that a start would refuse: a file that cannot
    // run must not take the place of a grant for one that can.
    checkPlan(plan);
    for (const { route, label, exec, action } of planPrograms(
      plan.on,
      plan.actions,
    )) {
      try {
        const found = await inspectProgram(exec[0], { platform });
        programs.push({
          on: route,
          path: found.path,
          sha256: found.sha256,
          // As the file has them: a field's name in braces is where that
          // field's value goes, when it is an id that matches its pattern.
          arguments: exec.slice(1),
          ...(action && action.env.length > 0
            ? {
                env: Object.fromEntries(
                  action.env.map(([variable, part]) => [
                    variable,
                    part.field === undefined ? part.text : `{${part.field}}`,
                  ]),
                ),
              }
            : {}),
          ...(action
            ? {
                fromPage: Object.fromEntries(
                  actionFields(action).map((field) => [
                    field,
                    action.match[field],
                  ]),
                ),
                stdin: action.stdin,
              }
            : {}),
        });
      } catch (error) {
        if (!error.refused) {
          throw error;
        }
        throw new Error(
          `the program of ${label}, ${exec[0]}, cannot be used: ${error.message}`,
          { cause: error },
        );
      }
    }
  } catch (error) {
    say(`watch allow: ${error.message}`);
    return 1;
  }
  const asked = {
    name: plan.name,
    sha256: plan.sha256,
    steps: plan.acting,
    exec: programs.length > 0,
    programs,
  };
  // What is shown: where the file really is, the pages it opens, and
  // everything it may do beyond reading them.
  const shown = {
    type: "grant",
    name: plan.name,
    // Where the file really is: the path it was read by.
    file: plan.realFile,
    sha256: plan.sha256,
    url: plan.arm.url,
    ...(plan.arm.urlPrefix === undefined
      ? {}
      : { urlPrefix: plan.arm.urlPrefix }),
    ...(plan.acting ? { steps: actingStepCounts(plan.arm.triggers) } : {}),
    ...(programs.length > 0 ? { programs } : {}),
  };
  if (!asked.steps && !asked.exec) {
    print({ ...shown, allowed: false });
    say(
      `watch allow: the watch file needs no permission: none of its steps acts on the page, and it starts no program`,
    );
    return confirm === undefined ? 0 : 1;
  }
  // The value that stands for all of that. Given back, it says that what
  // is allowed is what was shown: the name, the file, and each program as
  // it was found then.
  const token = grantToken(asked);
  try {
    if (confirm === undefined) {
      const held = (await readGrants(root)).find(
        (grant) =>
          grant.name === asked.name &&
          grant.sha256 === asked.sha256 &&
          grant.steps === asked.steps &&
          grant.exec === asked.exec &&
          samePrograms(grant.programs, programs),
      );
      print({ ...shown, confirm: token, allowed: Boolean(held) });
      say(
        held
          ? `watch allow: the watch named ${plan.name} is allowed all of the line above already; nothing was changed. watch allow --revoke=${plan.name} takes that back`
          : `watch allow: nothing was changed. The line above is what the watch named ${plan.name} may do beyond reading its page. If that is what you want, give the same command again with --confirm ${token}`,
      );
      return 0;
    }
    if (confirm !== token) {
      say(
        `watch allow: --confirm takes the value that watch allow shows for the file and its programs as they are now: ${token}. Nothing was allowed`,
      );
      return 1;
    }
    const grant = await recordGrant(root, asked);
    print({ ...shown, confirm: token, allowed: true, id: grant.id });
  } catch (error) {
    return unusable(error);
  }
  say(
    `watch allow: the watch named ${plan.name} may run with this content without --allow-steps or --allow-exec, until its file${programs.length > 0 ? " or one of its programs" : ""} changes. watch allow --revoke=${plan.name} takes that back`,
  );
  return 0;
}

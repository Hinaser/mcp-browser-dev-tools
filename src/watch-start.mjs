import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { access, constants } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  CDP_BASE_URL_SCHEME_MESSAGE,
  isCdpEndpointUrl,
  isWebSocketUrl,
} from "./config.mjs";
import { isWatchName } from "./watches.mjs";
import { isFixedPath, watchHolder, watchStateRoot } from "./watch-state.mjs";

// watch start: runs a watcher in the background, in a terminal of herdr
// (hc), where a person can open it and read its lines, and any session
// finds it by its name. The watcher that is started is this package's own
// watch command, by the full paths of this node and this install, for the
// file that was checked here and no other content of it. Nothing else is
// ever started by it.

export const WATCH_START_LIMITS = {
  // How long the watcher is waited for to say that it is armed, and how
  // often it is looked for.
  armedMs: 60_000,
  pollMs: 250,
  // How long hc may take to answer.
  hostMs: 15_000,
};
// The path of a browser's WebSocket that names no browser and holds no
// token.
const BROWSER_SOCKET_PATH = "/devtools/browser";
// What herdr takes as a terminal's name: 1 to 32 of a-z, 0-9, - and _.
const TERMINAL_PREFIX = "watch-";
const TERMINAL_CHARS = 32;
// The settings a watcher takes from its environment, which a terminal of
// herdr does not have from whoever asked for it.
const PASSED_ON = [
  "CDP_BASE_URL",
  "MCP_BROWSER_FAMILY",
  "MCP_BROWSER_ALLOW_REMOTE_ENDPOINTS",
];
// The options of a run that a started watcher takes, with or without a
// value. Not --once, --dry-run or --exit-with-pid: a watcher that is
// started is one that stays.
const VALUE_OPTIONS = [
  "name",
  "timeout",
  "heartbeat",
  "allow-steps",
  "allow-exec",
];
const FLAG_OPTIONS = ["exit-on-fault", "verbose", "no-reconnect"];

// A terminal's address as herdr gives it: t7, or machine/t7.
const ADDRESS = /^(?:[A-Za-z0-9][A-Za-z0-9_-]{0,39}\/)?t[0-9a-z]{1,16}$/;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A program by its name, on the PATH: its full path, or null.
async function onPath(name, env, platform) {
  // On Windows a command script cannot be started without a shell: the
  // program itself, or none.
  const file = platform === "win32" ? `${name}.exe` : name;
  for (const directory of (env.PATH ?? env.Path ?? "")
    .split(path.delimiter)
    .filter(Boolean)) {
    const candidate = path.join(directory, file);
    if (
      isFixedPath(directory, platform) &&
      (await access(candidate, constants.X_OK).then(
        () => true,
        () => false,
      ))
    ) {
      return candidate;
    }
  }
  return null;
}

// hc, asked once: what it answered, as it says it. hc writes its answer
// as JSON, an error on stderr: answer is that JSON, from whichever it
// came, or null where there was none to read.
function run(file, args, { timeoutMs }) {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) =>
        resolve({
          error,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
        }),
    );
  });
}

function answerOf({ stdout = "", stderr = "" }) {
  for (const text of [stdout, stderr]) {
    const line = text.trim().split("\n").at(-1);
    try {
      const answer = JSON.parse(line);
      if (answer !== null && typeof answer === "object") {
        return answer;
      }
    } catch {
      // The other one, or none.
    }
  }
  return null;
}

// The settings to pass on, each as NAME=value: those that are set here,
// and always where the state is kept, written out in full, so that the
// watcher takes its name where this command looks for it. Throws where
// one cannot be passed on as it is.
function settings(env, { root }) {
  const passed = [];
  for (const name of PASSED_ON) {
    let value = (env[name] ?? "").trim();
    if (!value) {
      continue;
    }
    if (name === "CDP_BASE_URL") {
      // Written on a command line, which others on the machine can see:
      // only an address that holds nothing but where the browser is, and
      // that as the address itself writes it, not as it was typed.
      let url = null;
      try {
        url = new URL(value);
      } catch {
        // Said below.
      }
      // Not an address the watcher could use, whatever else is in it.
      if (!isCdpEndpointUrl(value)) {
        throw new Error(CDP_BASE_URL_SCHEME_MESSAGE);
      }
      // The address of a browser's WebSocket holds the id or the token
      // that lets a program connect. The one that holds neither is the
      // address Chrome answers at when its person turned remote debugging
      // on in chrome://inspect, and asks them about every connection.
      const origin = `${url.protocol}//${url.host}`;
      const open = `${origin}${BROWSER_SOCKET_PATH}`;
      if (isWebSocketUrl(value) && value === open) {
        value = open;
      } else if (value !== origin && value !== `${origin}/`) {
        throw new Error(
          "CDP_BASE_URL has more in it than where the browser is (a user name, a path or a query, which may be a secret), and is not put on a terminal's command line: set it for herdr itself, or run the watch without watch start",
        );
      } else {
        value = origin;
      }
    }
    passed.push(`${name}=${value}`);
  }
  // The state directory this command uses, whatever it took it from,
  // written out from here: the terminal starts in another folder.
  return {
    passed,
    state: `MCP_BROWSER_STATE_DIR=${path.resolve(path.dirname(root))}`,
  };
}

// Resolves with the exit code: 0 once the watcher says it is armed, 1
// where nothing was started or the watcher ended first, 2 where it was
// started and has not said it is armed in time.
export async function runWatchStart({
  positional,
  options = {},
  env = process.env,
  output = process.stdout,
  errorOutput = process.stderr,
  readPlan,
  checkPlan = () => {},
  homeDirectory = os.homedir(),
  platform = process.platform,
  limits = {},
  execPath = process.execPath,
  cliPath = fileURLToPath(new URL("../cli.mjs", import.meta.url)),
  // How herdr is asked: hc by its full path, with arguments.
  host = run,
  findHost = (name) => onPath(name, env, platform),
}) {
  const { armedMs, pollMs, hostMs } = {
    ...WATCH_START_LIMITS,
    ...limits.start,
  };
  const say = (text) => {
    try {
      errorOutput.write(`${text}\n`);
    } catch {
      // Nobody reads the notices.
    }
  };
  const usage =
    "mcp-browser-dev-tools watch start <file or name> [--name N] [--timeout 30m] [--heartbeat 60s] [--allow-steps SHA256] [--allow-exec SHA256] [--no-reconnect] [--exit-on-fault] [--verbose]";
  const words = [...positional];
  const given = {};
  for (const [key, value] of Object.entries(options)) {
    if (FLAG_OPTIONS.includes(key)) {
      // The option parser gives a flag the word after it.
      if (typeof value === "string") {
        words.push(value);
      }
      given[key] = true;
    } else if (VALUE_OPTIONS.includes(key) && typeof value === "string") {
      given[key] = value;
    } else {
      say(
        ["once", "dry-run", "exit-with-pid"].includes(key)
          ? `watch start does not go with --${key}: a watcher that is started is one that stays`
          : key === "reconnect"
            ? "watch start reconnects by itself; --no-reconnect turns that off"
            : `watch start does not take --${key}: ${usage}`,
      );
      return 1;
    }
  }
  if (words.length !== 1) {
    say(`give ${usage}`);
    return 1;
  }

  // In herdr, or not at all: a watcher with no terminal would have to
  // keep its lines somewhere, and they are text from a page.
  const terminalHere = (env.HC_TERMINAL_ID ?? "").trim();
  const hc = terminalHere ? await findHost("hc") : null;
  if (!hc) {
    say(
      terminalHere
        ? "watch start: this is a terminal of herdr, but hc is not on the PATH"
        : "watch start runs a watcher in a terminal of herdr (hc), and this shell is not in one. Run the watch as a background task of your agent, or under a service: see docs/watch-command.md",
    );
    return 1;
  }

  // The file, checked as a start checks it: its permission, the
  // browser's kind, and each program as it is now. What was checked is
  // what the watcher is told to expect.
  const { "no-reconnect": noReconnect, ...runOptions } = given;
  const root = watchStateRoot({ env, home: homeDirectory });
  let plan;
  let passed;
  let state;
  try {
    plan = await readPlan(
      words,
      { ...runOptions, ...(noReconnect ? {} : { reconnect: true }) },
      { env, homeDirectory },
    );
    await checkPlan(plan);
    ({ passed, state } = settings(env, { root }));
    if (platform === "win32") {
      // Nothing there hands a setting to the terminal: the watcher has
      // herdr's own. Where one is set here it would be lost.
      if (passed.length > 0 || (env.MCP_BROWSER_STATE_DIR ?? "").trim()) {
        throw new Error(
          `the watcher would need ${[...passed.map((each) => each.split("=")[0]), ...((env.MCP_BROWSER_STATE_DIR ?? "").trim() ? ["MCP_BROWSER_STATE_DIR"] : [])].join(", ")} in its terminal, which cannot be given to it from here on Windows: set that for herdr itself, and not here`,
        );
      }
    } else if (execPath.includes("=")) {
      // The settings are handed over by env, which takes every word
      // with "=" in it for a setting until the first without: a node at
      // such a path would be taken for one, and the next word started.
      throw new Error(
        `this node is at a path with "=" in it (${execPath}), which cannot be told from a setting on the terminal's command line; run the watch without watch start`,
      );
    }
  } catch (error) {
    say(`watch start: ${error.message}`);
    return 1;
  }
  const terminal = `${TERMINAL_PREFIX}${plan.name}`;
  if (terminal.length > TERMINAL_CHARS || !isWatchName(plan.name)) {
    say(
      `watch start: a terminal of herdr is named in ${TERMINAL_CHARS} characters, so a watch that is started has a name of at most ${TERMINAL_CHARS - TERMINAL_PREFIX.length}; give --name`,
    );
    return 1;
  }
  try {
    if ((await watchHolder({ root, name: plan.name })).running) {
      say(
        `watch start: a watcher named ${plan.name} is running. Stop that one first (watch stop ${plan.name}), or give this one another --name`,
      );
      return 1;
    }
  } catch (error) {
    say(
      `watch start: the state directory cannot be used (${error.message}). It is ${root}; MCP_BROWSER_STATE_DIR names another`,
    );
    return 1;
  }

  // The watcher: this node, this install, that file by where it really
  // is, the content it had when it was checked, and a word to know this
  // very watcher by. Each a word of its own; nothing here is a line for a
  // shell.
  const launch = randomBytes(8).toString("hex");
  const watcher = [
    execPath,
    cliPath,
    "watch",
    plan.realFile,
    "--name",
    plan.name,
    "--expect",
    plan.sha256,
    "--launch",
    launch,
    ...(noReconnect ? [] : ["--reconnect"]),
    ...VALUE_OPTIONS.filter(
      (option) => option !== "name" && given[option] !== undefined,
    ).flatMap((option) => [`--${option}`, given[option]]),
    ...FLAG_OPTIONS.filter(
      (option) => option !== "no-reconnect" && given[option],
    ).map((option) => `--${option}`),
  ];
  const deadline = performance.now() + armedMs;
  const left = () => deadline - performance.now();
  const started = await host(
    hc,
    [
      "run",
      "--bg",
      "--json",
      // Not a child of the terminal that asked: it outlives the session.
      "--no-parent",
      "--name",
      terminal,
      "--label",
      "mbdt=watch",
      "--cwd",
      homeDirectory,
      "--",
      ...(platform === "win32" ? [] : ["/usr/bin/env", ...passed, state]),
      ...watcher,
    ],
    { timeoutMs: hostMs },
  );
  const launched = answerOf(started);
  const address =
    typeof launched?.address === "string" && ADDRESS.test(launched.address)
      ? launched.address
      : null;
  if (address === null) {
    // No terminal that can be named. herdr may have said why; either
    // way it may have started one before it failed, so nothing is tried
    // again, and where to look is said.
    const why =
      launched?.error && typeof launched.error.message === "string"
        ? ` It said: ${launched.error.message}.`
        : "";
    say(
      `watch start: herdr did not answer with the terminal ${terminal}.${why} Whether it was started is not certain. Look before trying again: hc ls --all, and mcp-browser-dev-tools watch ls. A terminal of that name that is left from before is removed with hc rm ${terminal}`,
    );
    return launched?.error && !started.error?.killed ? 1 : 2;
  }

  // Ready when this very watcher says so, in its own record: it has the
  // name, it is the one that was started here, and its watch is armed. A
  // record that a watcher before it left, or that another watcher of the
  // name wrote, is not its word. A terminal that has finished has a
  // watcher that ended first. What counts is what was seen by the
  // deadline: nothing that comes after it is taken.
  const unarmed = () => {
    say(
      `watch start: ${plan.name} was started in the herdr terminal ${terminal} (${address}) and had not said that it is armed after ${Math.round(armedMs / 1000)} s. It was left as it is: hc read ${address} shows what it says, and watch ls what became of it`,
    );
    return 2;
  };
  let lookAt = performance.now() + Math.min(2000, armedMs / 2);
  let lookedLast = false;
  for (;;) {
    let holder = null;
    try {
      holder = await watchHolder({ root, name: plan.name });
    } catch {
      // Looked at again.
    }
    if (left() <= 0) {
      return unarmed();
    }
    if (holder?.running && holder.armed && holder.launch === launch) {
      output.write(
        `${JSON.stringify({
          type: "started",
          name: plan.name,
          host: "herdr",
          terminal,
          address,
        })}\n`,
      );
      say(
        `watch start: ${plan.name} is watching, in the herdr terminal ${terminal}. Its lines: hc read ${terminal}. To stop it: mcp-browser-dev-tools watch stop ${plan.name}`,
      );
      return 0;
    }
    // The terminal that was started, by its address: its name may be
    // another's by now. Every two seconds, and once more near the end,
    // so that a watcher that ended late is not taken for one that is
    // still starting. Within the time that is left, and no longer.
    const last = !lookedLast && left() <= Math.min(1500, armedMs / 4);
    if (performance.now() >= lookAt || last) {
      lookedLast ||= last;
      // Short, so that the record is looked at again soon: the watcher
      // may say armed while herdr is slow to answer.
      const timeoutMs = Math.floor(Math.min(hostMs, 2000, left()));
      if (timeoutMs >= 1) {
        const got = answerOf(
          await host(hc, ["get", "--json", address], { timeoutMs }),
        );
        lookAt = performance.now() + 2000;
        if (left() <= 0) {
          return unarmed();
        }
        // Finished, or gone: known only from an answer that says so.
        // Any other leaves the wait as it was.
        if (got?.error?.kind === "not_found" || got?.state === "finished") {
          // (Another watcher's, where one says so in the record.)
          const other =
            holder?.running &&
            holder.launch !== null &&
            holder.launch !== launch;
          say(
            `watch start: the watcher ended before its watch was armed${other ? ` (another watcher has the name ${plan.name})` : ""}. What it said: hc read ${address}`,
          );
          return 1;
        }
      }
    }
    await sleep(Math.max(1, Math.min(pollMs, left())));
  }
}

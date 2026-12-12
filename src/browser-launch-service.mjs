import { execFile, spawn } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  stat,
} from "node:fs/promises";
import os from "node:os";
import process from "node:process";
import path from "node:path";
import { promisify } from "node:util";

import {
  assertLaunchUrl,
  buildBrowserLaunchArgs,
  findBrowserExecutable,
} from "./browser-launcher.mjs";
import { assertPageUrlAllowed, isLoopbackHost } from "./config.mjs";
import { collectDoctorReport } from "./doctor.mjs";
import { namesShare } from "./screenshot-output.mjs";

const FIREFOX_BIDI_SERVER_FILENAME = "WebDriverBiDiServer.json";
const execFileAsync = promisify(execFile);

function detectRuntimePlatform(env = process.env) {
  const release = os.release().toLowerCase();
  if (
    process.platform === "linux" &&
    (release.includes("microsoft") || env.WSL_INTEROP)
  ) {
    return "wsl";
  }

  return process.platform;
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function normalizeFirefoxDoctorHost(value) {
  const host = typeof value === "string" ? value.trim() : "";
  if (!host || host === "0.0.0.0" || host === "::" || host === "[::]") {
    return "127.0.0.1";
  }

  return host;
}

function normalizeFirefoxDoctorPath(value) {
  if (typeof value !== "string") {
    return "/";
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return "/";
  }

  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

function normalizeStringValue(value) {
  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function expandHomeDir(value) {
  if (value === "~") {
    return os.homedir();
  }

  return value?.startsWith("~/")
    ? path.join(os.homedir(), value.slice(2))
    : value;
}

function profileArgument(family, userDataDir) {
  return family === "firefox"
    ? `-profile ${userDataDir}`
    : `--user-data-dir=${userDataDir}`;
}

// Starting a browser binary on a profile that is already open does not start
// a second browser: the running instance just opens another window. Callers
// use this to reuse that instance instead.
// Executable names that identify browser processes, so a command line that
// merely mentions the profile (such as this broker's own CLI) is not mistaken
// for a running browser.
function isBrowserExecutable(family, executable) {
  const name = path.basename(executable).toLowerCase();
  const hints =
    family === "firefox"
      ? ["firefox"]
      : ["chrome", "chromium", "msedge", "microsoft edge", "microsoft-edge"];
  return hints.some((hint) => name.includes(hint));
}

function parsePidColumns(stdout) {
  const rows = new Map();
  for (const line of stdout.split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(.*)$/);
    if (match) {
      rows.set(match[1], match[2]);
    }
  }
  return rows;
}

function mentionsProfile(commandLine, needles) {
  return needles.some((needle) => {
    let index = commandLine.indexOf(needle);
    while (index !== -1) {
      const rest = commandLine.slice(index + needle.length);
      if (rest === "" || rest.startsWith(" ") || /^\/(\s|$)/.test(rest)) {
        return true;
      }
      index = commandLine.indexOf(needle, index + 1);
    }
    return false;
  });
}

// On Windows, a running browser keeps its profile's lock file open, so
// opening it fails with EBUSY. Chrome and Edge share <profile>\lockfile for
// reading, so only a write open shows it held, and delete it on exit. Firefox
// shares <profile>\parent.lock with nobody and leaves it behind, unlocked.
// The existence check takes no lock, so the brief open, which could get in
// the way of a browser starting on the profile at that moment, happens only
// when the file is there. Returns the held file, or null.
async function findHeldProfileLock(family, userDataDir, { openFn, statFn }) {
  const lockFile = path.join(
    userDataDir,
    family === "firefox" ? "parent.lock" : "lockfile",
  );
  try {
    await statFn(lockFile);
  } catch {
    return null;
  }
  try {
    const handle = await openFn(lockFile, family === "firefox" ? "r" : "r+");
    await handle.close();
    return null;
  } catch (error) {
    return error?.code === "EBUSY" ? lockFile : null;
  }
}

// Starting a browser binary on a profile that is already open does not start
// a second browser: the running instance just opens another window. Callers
// use this to reuse that instance instead. Returns what shows the profile in
// use: the browser command lines naming it, or on Windows its held lock file.
export async function findProfileProcesses(
  family,
  userDataDir,
  {
    env = process.env,
    execFileFn = execFileAsync,
    realpathFn = realpath,
    openFn = open,
    statFn = stat,
    platform = detectRuntimePlatform(env),
  } = {},
) {
  // Windows can show browser command lines only through slow WMI queries,
  // so the profile's lock file answers there.
  if (platform === "win32") {
    const lockFile = await findHeldProfileLock(family, userDataDir, {
      openFn,
      statFn,
    });
    return lockFile ? [lockFile] : [];
  }
  // WSL cannot see the command lines of the Windows browsers it launches.
  if (platform !== "darwin" && platform !== "linux") {
    return [];
  }

  let executables;
  let commandLines;
  try {
    const options = { maxBuffer: 8 * 1024 * 1024 };
    executables = parsePidColumns(
      (await execFileFn("ps", ["-A", "-o", "pid=,comm="], options)).stdout,
    );
    commandLines = parsePidColumns(
      (await execFileFn("ps", ["-A", "-o", "pid=,command="], options)).stdout,
    );
  } catch {
    return [];
  }

  const trimmed = userDataDir.replace(/\/+$/, "") || userDataDir;
  const spellings = [trimmed, path.resolve(trimmed)];
  try {
    spellings.push(await realpathFn(trimmed));
  } catch {
    // A profile directory that does not exist yet cannot be in use.
  }
  const needles = [
    ...new Set(spellings.map((dir) => profileArgument(family, dir))),
  ];

  return [...commandLines.entries()]
    .filter(
      ([pid, commandLine]) =>
        isBrowserExecutable(family, executables.get(pid) ?? "") &&
        mentionsProfile(commandLine, needles),
    )
    .map(([, commandLine]) => commandLine);
}

// The flags the launch sets itself, by name: the browsers take them with
// one dash or two, and Firefox takes its own in any case.
const MANAGED_UNSAFE_LAUNCH_ARGS = new Set([
  "remote-debugging-address",
  "remote-debugging-port",
  "remote-debugging-pipe",
  "user-data-dir",
  "profile",
  "p",
  "profilemanager",
  "new-instance",
]);

function normalizeIntegerValue(value, optionName, { minimum = 1 } = {}) {
  if (value === undefined || value === null || value === "") {
    return null;
  }

  const parsed =
    typeof value === "number" ? value : Number.parseInt(String(value), 10);
  if (!Number.isInteger(parsed) || parsed < minimum) {
    throw new Error(`${optionName} must be an integer >= ${minimum}`);
  }

  return String(parsed);
}

function normalizeUnsafeLaunchArgs(unsafeArgs) {
  if (unsafeArgs === undefined || unsafeArgs === null) {
    return [];
  }

  if (!Array.isArray(unsafeArgs)) {
    throw new Error("unsafeArgs must be an array of strings");
  }

  return unsafeArgs.map((value, index) => {
    if (typeof value !== "string") {
      throw new Error(`unsafeArgs[${index}] must be a string`);
    }

    const normalized = value.trim();
    if (!normalized) {
      throw new Error(`unsafeArgs[${index}] must not be empty`);
    }

    if (!normalized.startsWith("-")) {
      throw new Error(
        `unsafeArgs[${index}] must be a browser flag starting with "-"`,
      );
    }

    const name = normalized.toLowerCase().replace(/^-+/, "").split("=")[0];
    if (MANAGED_UNSAFE_LAUNCH_ARGS.has(name)) {
      throw new Error(
        `unsafeArgs[${index}] conflicts with broker-managed launch options`,
      );
    }

    return normalized;
  });
}

function resolveDefaultPort(config, family) {
  if (family === "firefox") {
    return new URL(config.firefoxBidiWsUrl).port || "9222";
  }

  return new URL(config.cdpBaseUrl).port || "9222";
}

function resolveDefaultAddress(config) {
  const host = new URL(config.cdpBaseUrl).hostname;
  return host || "127.0.0.1";
}

// How long a launch waits for the browser's endpoint unless told
// otherwise.
export const LAUNCH_WAIT_MS = 5_000;

// Whether a launch with this port and address listens where the server
// connects: with neither, or with the ones the server is set to. A port
// or address of its own is a browser the server may not reach, though it
// answers the launch's own check. The launch falls back to port 9222
// where the configured address names none; the server connects to the
// port that address means, so the two are compared as they are used.
// Firefox takes no address.
export function launchesOnConfiguredEndpoint(
  config,
  browserFamily,
  { port, address } = {},
) {
  try {
    const family = resolveLaunchFamily(config.browserFamily, browserFamily);
    const configured = new URL(
      family === "firefox" ? config.firefoxBidiWsUrl : config.cdpBaseUrl,
    );
    // A launched browser answers in the clear.
    if (family === "firefox") {
      // Firefox is started on this machine and has no session yet: an
      // address on another host, or one that names a session to go on
      // with, does not lead to it. The address may be written as http.
      const root = ["", "/"].includes(configured.pathname);
      if (
        !(
          (configured.protocol === "ws:" &&
            (root || configured.pathname === "/session")) ||
          (configured.protocol === "http:" && root)
        ) ||
        !isLoopbackHost(configured.hostname)
      ) {
        return false;
      }
    } else if (configured.protocol !== "http:") {
      return false;
    }
    const launchPort =
      normalizeIntegerValue(port, "port", { minimum: 1 }) ??
      resolveDefaultPort(config, family);
    if (launchPort !== (configured.port || "80")) {
      return false;
    }
    const givenAddress =
      family === "firefox" ? null : normalizeStringValue(address);
    return (
      !givenAddress ||
      givenAddress.toLowerCase() === resolveDefaultAddress(config).toLowerCase()
    );
  } catch {
    // What the launch itself refuses, with its reason.
    return false;
  }
}

function browserProcessMatchers(family) {
  if (family === "edge") {
    return [
      "msedge",
      "msedge.exe",
      "microsoft edge",
      "microsoft-edge",
      "microsoft-edge-stable",
    ];
  }

  if (family === "firefox") {
    return ["firefox", "firefox.exe", "firefox-bin"];
  }

  return [
    "chrome",
    "chrome.exe",
    "google chrome",
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium.exe",
    "chromium-browser",
  ];
}

function normalizeProcessEntry(value) {
  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim().replace(/^"+|"+$/g, "");
  if (!trimmed) {
    return null;
  }

  const lowered = trimmed.toLowerCase();
  const basename = lowered.split(/[\\/]/).pop();
  return basename || lowered;
}

function parsePsProcessList(stdout) {
  return String(stdout)
    .split(/\r?\n/)
    .map((line) => normalizeProcessEntry(line))
    .filter(Boolean);
}

function parseTasklistProcessList(stdout) {
  return String(stdout)
    .split(/\r?\n/)
    .map((line) => {
      const match = line.match(/^"([^"]+)"/);
      if (!match) {
        return null;
      }

      return normalizeProcessEntry(match[1]);
    })
    .filter(Boolean);
}

// On Windows a program named without a directory is looked for in the
// working directory before PATH, and the working directory is whatever
// folder the client started the server in. tasklist is therefore run by its
// full path there. Under WSL the lookup is Linux's, through PATH alone.
export function windowsTasklistPath(env = process.env) {
  // A copy of the environment is case-sensitive, unlike process.env on
  // Windows. A value that is not a folder on a local drive (relative, a
  // bare drive, a network share) is not used: joined, it would point back
  // into the working directory or at another machine.
  const names = Object.keys(env);
  const root = ["systemroot", "windir"]
    .map((wanted) => names.find((name) => name.toLowerCase() === wanted))
    .map((name) => (name ? path.win32.normalize(String(env[name]).trim()) : ""))
    .find((value) => /^[a-z]:\\/i.test(value));
  return path.win32.join(root ?? "C:\\Windows", "System32", "tasklist.exe");
}

export async function collectRunningProcesses(
  platform,
  { execFileFn = execFileAsync, env = process.env } = {},
) {
  const sources = [];
  const entries = [];
  const errors = [];

  const runSource = async (source, command, args, parser) => {
    try {
      const { stdout } = await execFileFn(command, args, {
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024,
      });
      sources.push(source);
      entries.push(...parser(stdout));
    } catch (error) {
      errors.push(`${source}: ${error?.message ?? String(error)}`);
    }
  };

  if (platform === "win32") {
    await runSource(
      "tasklist",
      windowsTasklistPath(env),
      ["/fo", "csv", "/nh"],
      parseTasklistProcessList,
    );
  } else {
    await runSource("ps", "ps", ["-A", "-o", "comm="], parsePsProcessList);
    if (platform === "wsl") {
      await runSource(
        "tasklist",
        "tasklist.exe",
        ["/fo", "csv", "/nh"],
        parseTasklistProcessList,
      );
    }
  }

  return {
    checked: sources.length > 0,
    sources,
    entries: [...new Set(entries)],
    error: errors.length > 0 ? errors.join("; ") : null,
  };
}

async function detectRunningBrowserProcess(
  family,
  { env = process.env, execFileFn = execFileAsync } = {},
) {
  const platform = detectRuntimePlatform(env);
  const processList = await collectRunningProcesses(platform, {
    execFileFn,
    env,
  });
  const matchers = browserProcessMatchers(family);
  const matches = processList.entries.filter((entry) =>
    matchers.includes(entry),
  );

  return {
    checked: processList.checked,
    detected: matches.length > 0,
    matches,
    sources: processList.sources,
    error: processList.error,
  };
}

async function maybeCreateAutomaticUserDataDir(
  family,
  normalizedUserDataDir,
  {
    env = process.env,
    execFileFn = execFileAsync,
    mkdtempFn = mkdtemp,
    tmpdirFn = os.tmpdir,
  } = {},
) {
  const existingBrowserProcess = await detectRunningBrowserProcess(family, {
    env,
    execFileFn,
  });

  if (
    (family === "chromium" || family === "edge") &&
    !normalizedUserDataDir &&
    existingBrowserProcess.detected
  ) {
    return {
      userDataDir: await mkdtempFn(
        path.join(tmpdirFn(), `mcp-browser-dev-tools-${family}-`),
      ),
      profileStrategy: "temporary",
      existingBrowserProcess,
    };
  }

  return {
    userDataDir: normalizedUserDataDir,
    profileStrategy: normalizedUserDataDir ? "provided" : "default",
    existingBrowserProcess,
  };
}

export function supportedLaunchFamilies(configuredFamily) {
  if (configuredFamily === "auto") {
    return ["chromium", "edge", "firefox"];
  }

  if (configuredFamily === "firefox") {
    return ["firefox"];
  }

  return ["chromium", "edge"];
}

export function resolveLaunchFamily(configuredFamily, requestedFamily) {
  const allowedFamilies = supportedLaunchFamilies(configuredFamily);
  if (!requestedFamily) {
    if (configuredFamily === "auto") {
      throw new Error(
        "browserFamily is required when multiple browser families are configured",
      );
    }

    return configuredFamily;
  }

  if (!allowedFamilies.includes(requestedFamily)) {
    throw new Error(
      `browserFamily must be one of: ${allowedFamilies.join(", ")}`,
    );
  }

  return requestedFamily;
}

export function parseFirefoxBidiServerInfo(contents) {
  const parsed = JSON.parse(contents);
  if (!parsed || typeof parsed !== "object") {
    return null;
  }

  const directUrl =
    parsed.webSocketUrl ??
    parsed.websocketUrl ??
    parsed.wsUrl ??
    parsed.ws_url ??
    null;
  if (typeof directUrl === "string" && directUrl.trim()) {
    return directUrl.trim().replace(/\/+$/, "");
  }

  const port =
    parsed.ws_port ?? parsed.port ?? parsed.remoteDebuggingPort ?? null;
  if (!Number.isInteger(port) && !/^\d+$/.test(String(port ?? "").trim())) {
    return null;
  }

  const host = normalizeFirefoxDoctorHost(
    parsed.ws_host ?? parsed.host ?? parsed.hostname ?? "127.0.0.1",
  );
  const protocol =
    parsed.protocol === "https" || parsed.protocol === "wss" ? "wss:" : "ws:";
  const endpoint = new URL(`${protocol}//${host}`);
  endpoint.port = String(port);
  endpoint.pathname = normalizeFirefoxDoctorPath(
    parsed.path ?? parsed.ws_path ?? "/",
  );
  return endpoint.toString().replace(/\/+$/, "");
}

export async function resolveFirefoxDoctorEndpoint(
  { userDataDir, fallbackPort },
  { readFileFn = readFile } = {},
) {
  if (!userDataDir) {
    return `ws://127.0.0.1:${fallbackPort}`;
  }

  try {
    const serverInfo = await readFileFn(
      path.join(userDataDir, FIREFOX_BIDI_SERVER_FILENAME),
      "utf8",
    );
    return (
      parseFirefoxBidiServerInfo(serverInfo) ?? `ws://127.0.0.1:${fallbackPort}`
    );
  } catch (error) {
    if (error?.code === "ENOENT") {
      return `ws://127.0.0.1:${fallbackPort}`;
    }

    return `ws://127.0.0.1:${fallbackPort}`;
  }
}

export async function launchBrowser(
  {
    config,
    browserFamily,
    url = "about:blank",
    port,
    address,
    userDataDir,
    unsafeArgs,
    waitMs = LAUNCH_WAIT_MS,
    skipDoctor = false,
    env = process.env,
  },
  {
    spawnProcess = spawn,
    mkdirFn = mkdir,
    mkdtempFn = mkdtemp,
    execFileFn = execFileAsync,
    tmpdirFn = os.tmpdir,
    findBrowserExecutableFn = findBrowserExecutable,
    collectDoctorReportFn = collectDoctorReport,
    resolveFirefoxDoctorEndpointFn = resolveFirefoxDoctorEndpoint,
    findProfileProcessesFn = findProfileProcesses,
    sleepFn = sleep,
    platform = detectRuntimePlatform(env),
  } = {},
) {
  const family = resolveLaunchFamily(config.browserFamily, browserFamily);
  const targetUrl = normalizeStringValue(url) ?? "about:blank";
  assertLaunchUrl(targetUrl);
  assertPageUrlAllowed(targetUrl, config);
  const resolvedPort =
    normalizeIntegerValue(port, "port", { minimum: 1 }) ??
    resolveDefaultPort(config, family);
  const normalizedUnsafeArgs = normalizeUnsafeLaunchArgs(unsafeArgs);
  const requestedAddress =
    family === "firefox" ? null : normalizeStringValue(address);

  if (normalizedUnsafeArgs.length > 0 && !config.enableUnsafeLaunchArgs) {
    throw new Error(
      "unsafeArgs requires MCP_BROWSER_ENABLE_UNSAFE_LAUNCH_ARGS=1",
    );
  }

  if (
    requestedAddress &&
    !isLoopbackHost(requestedAddress) &&
    !config.allowRemoteEndpoints
  ) {
    throw new Error(
      "--address must be loopback unless MCP_BROWSER_ALLOW_REMOTE_ENDPOINTS=1",
    );
  }

  // A Windows browser opens its profile folder where it is told, and the
  // server looks for the profile's lock file there first: on a network
  // share, either makes Windows sign in to that host, and the agent can be
  // talked into naming a host a page chose. A folder named in the call that
  // is spelt as a share or a device is refused before anything looks at
  // it, as for captures. The folder the user set (MCP_BROWSER_USER_DATA_DIR)
  // is theirs to choose, and so is a drive letter they mapped to a share.
  // From WSL the browser launched is a Windows one. The folder is checked
  // as named and as expanded: on WSL, ~/ followed by enough ../ and
  // \\host\share joins to /\host\share, which Windows reads as a share.
  const namedUserDataDir = normalizeStringValue(userDataDir);
  const expandedUserDataDir = expandHomeDir(namedUserDataDir);
  if (
    namedUserDataDir &&
    (platform === "win32" || platform === "wsl") &&
    (namesShare(namedUserDataDir, "win32") ||
      namesShare(expandedUserDataDir, "win32"))
  ) {
    throw new Error(
      "userDataDir must be on a drive, not on a network share or a device: opening a profile there makes Windows sign in to that host (map the share to a drive letter to keep a profile on it)",
    );
  }

  const executable = await findBrowserExecutableFn(family, env);
  if (!executable) {
    throw new Error(`No local ${family} browser executable found`);
  }

  const providedUserDataDir =
    expandedUserDataDir ??
    expandHomeDir(normalizeStringValue(config.userDataDir)) ??
    undefined;
  const {
    userDataDir: normalizedUserDataDir,
    profileStrategy,
    existingBrowserProcess,
  } = await maybeCreateAutomaticUserDataDir(family, providedUserDataDir, {
    env,
    execFileFn,
    mkdtempFn,
    tmpdirFn,
  });
  if (family === "firefox" && normalizedUserDataDir) {
    await mkdirFn(normalizedUserDataDir, { recursive: true });
  }

  const launchAddress = family === "firefox" ? null : requestedAddress;
  const endpointAddress =
    family === "firefox"
      ? null
      : (requestedAddress ?? resolveDefaultAddress(config));
  const args = buildBrowserLaunchArgs({
    family,
    url: targetUrl,
    remoteDebuggingPort: resolvedPort,
    remoteDebuggingAddress: launchAddress ?? undefined,
    userDataDir: normalizedUserDataDir,
    unsafeArgs: normalizedUnsafeArgs,
  });

  // Firefox started without a profile hands its command line to a Firefox
  // that is already running, which opens a window there and ignores the
  // debugging flag.
  const profileAlreadyRunning = normalizedUserDataDir
    ? (
        await findProfileProcessesFn(family, normalizedUserDataDir, {
          env,
          execFileFn,
        })
      ).length > 0
    : family === "firefox" && existingBrowserProcess.detected;

  let child = null;
  if (!profileAlreadyRunning) {
    child = spawnProcess(executable, args, {
      detached: true,
      stdio: "ignore",
    });
    child.unref?.();
  }

  const launchedAt = new Date().toISOString();
  const result = {
    browserFamily: family,
    url: targetUrl,
    executable,
    args,
    pid: child?.pid ?? null,
    launched: !profileAlreadyRunning,
    profileAlreadyRunning,
    launchedAt,
    endpoint:
      family === "firefox"
        ? `ws://127.0.0.1:${resolvedPort}`
        : `http://${endpointAddress}:${resolvedPort}`,
    userDataDir: normalizedUserDataDir ?? null,
    unsafeArgs: normalizedUnsafeArgs,
    profileStrategy,
    existingBrowserProcess,
    doctorReport: null,
  };

  if (skipDoctor) {
    return result;
  }

  const timeoutMs =
    Number.parseInt(
      normalizeIntegerValue(waitMs, "waitMs", { minimum: 0 }) ?? "5000",
      10,
    ) || 0;
  const startedAt = Date.now();
  const doctorEnv = {
    ...env,
    MCP_BROWSER_FAMILY: family,
  };

  if (family === "firefox") {
    doctorEnv.FIREFOX_BIDI_WS_URL = await resolveFirefoxDoctorEndpointFn({
      userDataDir: normalizedUserDataDir,
      fallbackPort: resolvedPort,
    });
  } else {
    doctorEnv.CDP_BASE_URL = result.endpoint;
  }

  // The doctor report checks the browser's endpoint only. The browser loads
  // the URL itself; requesting it from here too would hit the site again,
  // outside the browser, once per retry.
  let report = await collectDoctorReportFn({ env: doctorEnv });

  while (
    !report.browserStatus.available &&
    Date.now() - startedAt < timeoutMs
  ) {
    await sleepFn(250);
    if (family === "firefox") {
      doctorEnv.FIREFOX_BIDI_WS_URL = await resolveFirefoxDoctorEndpointFn({
        userDataDir: normalizedUserDataDir,
        fallbackPort: resolvedPort,
      });
    }

    report = await collectDoctorReportFn({ env: doctorEnv });
  }

  result.endpoint =
    family === "firefox"
      ? doctorEnv.FIREFOX_BIDI_WS_URL
      : doctorEnv.CDP_BASE_URL;
  result.doctorReport = report;

  if (profileAlreadyRunning && !report.browserStatus.available) {
    const running = normalizedUserDataDir
      ? `A browser is already running with profile ${normalizedUserDataDir}`
      : `${family} is already running`;
    throw new Error(
      `${running}, but its debugging endpoint ${result.endpoint} is not answering. Launching it again would only open another window in that browser, so nothing was launched. Quit that browser and retry, or restart it with remote debugging on port ${resolvedPort}.`,
    );
  }

  return result;
}

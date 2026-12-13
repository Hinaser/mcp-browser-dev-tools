import { access } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { constants } from "node:fs";

import { isFixedPath } from "./watch-state.mjs";

// An entry of PATH that does not name the same folder from every working
// directory (on Windows, one without its drive too) would mean a folder
// the client chooses: it is passed over.
export function splitPathEntries(value, platform = process.platform) {
  return value
    ? value
        .split(platform === "win32" ? ";" : ":")
        .filter((entry) => isFixedPath(entry, platform))
    : [];
}

async function isExecutable(filePath) {
  try {
    await access(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function detectPlatform(env = process.env) {
  const release = os.release().toLowerCase();
  if (
    process.platform === "linux" &&
    (release.includes("microsoft") || env.WSL_INTEROP)
  ) {
    return "wsl";
  }

  return process.platform;
}

function isAbsoluteExecutableCandidate(candidate) {
  return path.isAbsolute(candidate) || path.win32.isAbsolute(candidate);
}

export function getBrowserCandidates(
  family,
  env = process.env,
  platform = detectPlatform(env),
) {
  if (family === "edge") {
    if (platform === "darwin") {
      return [
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        "microsoft-edge",
      ];
    }

    if (platform === "wsl") {
      return [
        "microsoft-edge",
        "microsoft-edge-stable",
        "/mnt/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
        "/mnt/c/Program Files/Microsoft/Edge/Application/msedge.exe",
        "msedge.exe",
      ];
    }

    if (platform === "win32") {
      return [
        "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
        "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
        "msedge.exe",
        "microsoft-edge",
      ];
    }

    return ["microsoft-edge", "microsoft-edge-stable", "msedge"];
  }

  if (family === "firefox") {
    if (platform === "darwin") {
      return ["/Applications/Firefox.app/Contents/MacOS/firefox", "firefox"];
    }

    if (platform === "wsl") {
      return [
        "firefox",
        "/mnt/c/Program Files/Mozilla Firefox/firefox.exe",
        "firefox.exe",
      ];
    }

    if (platform === "win32") {
      return [
        "C:\\Program Files\\Mozilla Firefox\\firefox.exe",
        "firefox.exe",
        "firefox",
      ];
    }

    return ["firefox"];
  }

  if (platform === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "google-chrome",
      "chromium",
      "chromium-browser",
    ];
  }

  if (platform === "wsl") {
    return [
      "chromium-browser",
      "chromium",
      "google-chrome",
      "google-chrome-stable",
      "/mnt/c/Program Files/Google/Chrome/Application/chrome.exe",
      "/mnt/c/Program Files/Chromium/Application/chrome.exe",
      "google-chrome.exe",
      "chromium.exe",
    ];
  }

  if (platform === "win32") {
    return [
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files\\Chromium\\Application\\chrome.exe",
      "chrome.exe",
      "chromium.exe",
      "chromium-browser",
      "chromium",
      "google-chrome",
    ];
  }

  return [
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
  ];
}

export async function findBrowserExecutable(family, env = process.env) {
  const candidates = getBrowserCandidates(family, env);
  const pathEntries = splitPathEntries(env.PATH);

  for (const candidate of candidates) {
    if (isAbsoluteExecutableCandidate(candidate)) {
      if (await isExecutable(candidate)) {
        return candidate;
      }
      continue;
    }

    for (const pathEntry of pathEntries) {
      const resolved = path.join(pathEntry, candidate);
      if (await isExecutable(resolved)) {
        return resolved;
      }
    }
  }

  return null;
}

export async function detectInstalledBrowsers(env = process.env) {
  const chromium = await findBrowserExecutable("chromium", env);
  const edge = await findBrowserExecutable("edge", env);
  const firefox = await findBrowserExecutable("firefox", env);

  return {
    chromium,
    edge,
    firefox,
  };
}

// The schemes a browser is started on. A launch URL goes on the browser's
// command line, which reads more leniently than a navigation does: a value
// such as --flag, -flag, or (on Windows) /flag is a switch, C:\page.html is
// a file, Firefox corrects a mistyped scheme, so ile:///etc/passwd is a
// file too, and Chrome tries what it cannot read as a URL as a path under
// the working directory, so chrome:%00/../../notes.txt opened that file
// when a folder named chrome:%00 was there. Naming the schemes and shapes
// that are let through closes that kind of spelling for good; anything else
// can be opened with navigate once the browser runs.
const LAUNCH_PROTOCOLS = new Set([
  "http:",
  "https:",
  "about:",
  "data:",
  "file:",
  "chrome:",
  "edge:",
  "chrome-extension:",
]);

// The browser's own pages, which a URL parser takes in any shape and the
// browser does not: they must be written scheme://host, and the host a
// word such as version or an extension's id. Chrome reads a host that
// starts with a digit as an address, and one it cannot read, such as 08,
// makes the whole argument a path again.
const INTERNAL_PAGE_PROTOCOLS = new Set([
  "chrome:",
  "edge:",
  "chrome-extension:",
]);

const INTERNAL_PAGE_SHAPE =
  /^[a-z-]+:\/\/[a-z][a-z0-9]*(-[a-z0-9]+)*([/?#]|$)/i;

// C0 controls, DEL, and the C1 controls.
function hasControlCharacter(text) {
  return Array.from(text).some((character) => {
    const code = character.charCodeAt(0);
    return code < 0x20 || (code >= 0x7f && code <= 0x9f);
  });
}

// Web and file addresses may be written with any letters: they go on the
// command line in their ASCII form (launchUrlArgument). The browser's other
// URLs it reads as written, and Chrome takes one with a letter outside
// ASCII, such as data:text/html,é, for a path.
const INTERNATIONAL_PROTOCOLS = new Set(["http:", "https:", "file:"]);

function isAscii(text) {
  return Array.from(text).every((character) => character.charCodeAt(0) < 0x7f);
}

// Only an absolute URL that starts with its scheme gets on the command
// line, so its first character is a letter and it can never carry a switch
// past the unsafeArgs gate or the loopback check on the debugging address.
// No wrapper is taken, view-source: included: Chrome reads what follows it
// less carefully than the page alone. Whether a file: URL may be opened is
// assertPageUrlAllowed's to say.
export function assertLaunchUrl(url) {
  let wellFormed = false;
  if (
    typeof url === "string" &&
    !hasControlCharacter(url) &&
    /^[a-z][a-z0-9+.-]+:/i.test(url)
  ) {
    let protocol;
    try {
      ({ protocol } = new URL(url));
    } catch {
      protocol = null;
    }
    wellFormed =
      LAUNCH_PROTOCOLS.has(protocol) &&
      (INTERNATIONAL_PROTOCOLS.has(protocol) || isAscii(url)) &&
      (!INTERNAL_PAGE_PROTOCOLS.has(protocol) ||
        INTERNAL_PAGE_SHAPE.test(url)) &&
      // An about: page by its name, with a part of it after # at most.
      (protocol !== "about:" || /^about:[a-z-]+(#.*)?$/i.test(url));
  }
  if (!wellFormed) {
    throw new Error(
      "url must be an absolute URL that starts with its scheme, such as https://example.com or about:blank; a browser is launched on http, https, data, file, chrome://, edge:// and chrome-extension:// pages and on about: pages such as about:blank",
    );
  }
}

// What goes on the command line for a launch URL. A web or file address
// with a letter outside ASCII is written out the way the URL parser read
// it, in ASCII: the host in its xn-- form and everything else
// percent-encoded. As typed, Chrome took some of those for a path: a host
// holding a zero-width joiner or a soft hyphen is a URL to the parser here
// and not to Chrome. An address already in ASCII goes as typed.
export function launchUrlArgument(url) {
  assertLaunchUrl(url);
  return isAscii(url) ? url : new URL(url).href;
}

export function buildBrowserLaunchArgs({
  family,
  url,
  remoteDebuggingPort,
  remoteDebuggingAddress,
  userDataDir,
  unsafeArgs = [],
}) {
  if (!url) {
    throw new Error("A target URL is required");
  }
  const target = launchUrlArgument(url);

  const args = [];
  if (family === "firefox") {
    if (userDataDir) {
      args.push("-new-instance", "-profile", userDataDir);
    }
    if (remoteDebuggingPort) {
      args.push(`--remote-debugging-port=${remoteDebuggingPort}`);
    }
    args.push(...unsafeArgs);
    args.push(target);
    return args;
  }

  if (remoteDebuggingAddress) {
    args.push(`--remote-debugging-address=${remoteDebuggingAddress}`);
  }
  if (remoteDebuggingPort) {
    args.push(`--remote-debugging-port=${remoteDebuggingPort}`);
  }
  if (userDataDir) {
    args.push(`--user-data-dir=${userDataDir}`);
  }
  args.push(...unsafeArgs);
  args.push(target);
  return args;
}

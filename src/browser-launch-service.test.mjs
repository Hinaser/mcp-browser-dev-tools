import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import { loadConfig } from "./config.mjs";
import {
  findProfileProcesses,
  launchBrowser,
  launchesOnConfiguredEndpoint,
  resolveLaunchFamily,
  supportedLaunchFamilies,
} from "./browser-launch-service.mjs";

test("supportedLaunchFamilies matches the configured broker family", () => {
  assert.deepEqual(supportedLaunchFamilies("chromium"), ["chromium", "edge"]);
  assert.deepEqual(supportedLaunchFamilies("edge"), ["chromium", "edge"]);
  assert.deepEqual(supportedLaunchFamilies("firefox"), ["firefox"]);
  assert.deepEqual(supportedLaunchFamilies("auto"), [
    "chromium",
    "edge",
    "firefox",
  ]);
});

test("resolveLaunchFamily requires browserFamily in auto mode", () => {
  assert.throws(
    () => resolveLaunchFamily("auto", null),
    /browserFamily is required/,
  );
  assert.equal(resolveLaunchFamily("edge", "chromium"), "chromium");
  assert.throws(
    () => resolveLaunchFamily("firefox", "edge"),
    /browserFamily must be one of: firefox/,
  );
});

test("launchesOnConfiguredEndpoint tells a launch the server reaches from one on a port or address of its own", () => {
  const config = loadConfig({ CDP_BASE_URL: "http://localhost:9333" });
  const same = (family, options) =>
    launchesOnConfiguredEndpoint(config, family, options);
  assert.equal(same("chromium"), true);
  assert.equal(same("chromium", {}), true);
  assert.equal(same("chromium", { port: 9333 }), true);
  assert.equal(same("edge", { port: "9333", address: "LOCALHOST" }), true);
  assert.equal(same("chromium", { port: 9222 }), false);
  // The same machine under another name is another place to listen.
  assert.equal(same("chromium", { address: "127.0.0.1" }), false);
  assert.equal(same("chromium", { address: "0.0.0.0" }), false);
  // What the launch refuses is not vouched for here.
  assert.equal(same("chromium", { port: 0 }), false);
  assert.equal(same("safari", {}), false);

  // Firefox has a port of its own and takes no address.
  const auto = loadConfig({
    MCP_BROWSER_FAMILY: "auto",
    FIREFOX_BIDI_WS_URL: "ws://127.0.0.1:9444",
  });
  assert.equal(
    launchesOnConfiguredEndpoint(auto, "firefox", { port: 9444 }),
    true,
  );
  assert.equal(
    launchesOnConfiguredEndpoint(auto, "firefox", { address: "10.0.0.1" }),
    true,
  );
  assert.equal(
    launchesOnConfiguredEndpoint(auto, "firefox", { port: 9222 }),
    false,
  );
  assert.equal(launchesOnConfiguredEndpoint(auto, "chromium", {}), true);
  // In auto mode a launch must name its browser.
  assert.equal(launchesOnConfiguredEndpoint(auto, null, {}), false);

  // An address without a port means its scheme's own, where the server
  // connects; the launch would fall back to 9222, which is elsewhere.
  const portless = loadConfig({
    MCP_BROWSER_FAMILY: "auto",
    CDP_BASE_URL: "http://127.0.0.1:80",
    FIREFOX_BIDI_WS_URL: "ws://127.0.0.1",
  });
  for (const family of ["chromium", "firefox"]) {
    assert.equal(launchesOnConfiguredEndpoint(portless, family, {}), false);
    assert.equal(
      launchesOnConfiguredEndpoint(portless, family, { port: 9222 }),
      false,
    );
    assert.equal(
      launchesOnConfiguredEndpoint(portless, family, { port: 80 }),
      true,
    );
  }
  // Firefox's address may be written as http, or name the session path;
  // one that names a session to go on with, or another host, does not
  // lead to a browser started here.
  const firefoxAt = (url, env = {}) =>
    launchesOnConfiguredEndpoint(
      loadConfig({
        MCP_BROWSER_FAMILY: "firefox",
        FIREFOX_BIDI_WS_URL: url,
        ...env,
      }),
      "firefox",
      { port: 9444 },
    );
  assert.equal(firefoxAt("ws://127.0.0.1:9444"), true);
  assert.equal(firefoxAt("ws://localhost:9444/session"), true);
  assert.equal(firefoxAt("http://127.0.0.1:9444"), true);
  assert.equal(firefoxAt("ws://127.0.0.1:9444/session/old"), false);
  assert.equal(firefoxAt("http://127.0.0.1:9444/session"), false);
  assert.equal(firefoxAt("wss://127.0.0.1:9444"), false);
  assert.equal(
    firefoxAt("ws://192.0.2.7:9444", {
      MCP_BROWSER_ALLOW_REMOTE_ENDPOINTS: "1",
    }),
    false,
  );

  // A launched browser answers in the clear, on the port it was given.
  const secure = loadConfig({ CDP_BASE_URL: "https://127.0.0.1:9222" });
  assert.equal(
    launchesOnConfiguredEndpoint(secure, "chromium", { port: 9222 }),
    false,
  );
});

test("launchBrowser refuses a switch passed as the url before touching anything", async () => {
  let touched = false;
  await assert.rejects(
    launchBrowser(
      {
        config: loadConfig({}),
        browserFamily: "chromium",
        url: "--remote-debugging-address=0.0.0.0",
        waitMs: 0,
      },
      {
        execFileFn: async () => {
          touched = true;
          return { stdout: "" };
        },
        findBrowserExecutableFn: async () => {
          touched = true;
          return "/usr/bin/chromium";
        },
        spawnProcess: () => {
          touched = true;
          return { pid: 1, unref() {} };
        },
      },
    ),
    /absolute URL that starts with its scheme/,
  );
  assert.equal(touched, false);
});

test("launchBrowser refuses a file URL unless file URLs are allowed", async () => {
  await assert.rejects(
    launchBrowser({
      config: loadConfig({}),
      browserFamily: "chromium",
      url: "file:///etc/passwd",
      waitMs: 0,
    }),
    /MCP_BROWSER_ALLOW_FILE_URLS=1/,
  );
});

test("launchBrowser never sends the launch URL to the doctor check, retries included", async () => {
  const doctorUrls = [];
  let calls = 0;
  const result = await launchBrowser(
    {
      config: loadConfig({}),
      browserFamily: "chromium",
      url: "https://example.com/one-time-link",
      waitMs: 60_000,
    },
    {
      execFileFn: async () => ({ stdout: "" }),
      findBrowserExecutableFn: async () => "/usr/bin/chromium",
      spawnProcess: () => ({ pid: 1, unref() {} }),
      sleepFn: async () => {},
      collectDoctorReportFn: async (options) => {
        calls += 1;
        doctorUrls.push(options.url);
        return { browserStatus: { available: calls >= 3 } };
      },
    },
  );
  assert.equal(result.doctorReport.browserStatus.available, true);
  assert.equal(calls, 3);
  assert.deepEqual(doctorUrls, [undefined, undefined, undefined]);
});

test("launchBrowser launches a Chromium browser and returns a doctor report", async () => {
  let spawnOptions = null;
  let unrefCalled = false;
  let collectedDoctorEnv = null;
  let collectedDoctorUrl = null;

  const result = await launchBrowser(
    {
      config: loadConfig({}),
      browserFamily: "chromium",
      url: "https://example.com/app",
      waitMs: 0,
    },
    {
      execFileFn: async () => ({ stdout: "" }),
      findBrowserExecutableFn: async () => "/usr/bin/chromium",
      spawnProcess: (command, args, options) => {
        spawnOptions = { command, args, options };
        return {
          pid: 4321,
          unref() {
            unrefCalled = true;
          },
        };
      },
      collectDoctorReportFn: async ({ env, url }) => {
        collectedDoctorEnv = env;
        collectedDoctorUrl = url;
        return {
          browserStatus: {
            available: true,
          },
        };
      },
    },
  );

  assert.equal(spawnOptions.command, "/usr/bin/chromium");
  assert.deepEqual(spawnOptions.args, [
    "--remote-debugging-port=9222",
    "https://example.com/app",
  ]);
  assert.deepEqual(spawnOptions.options, {
    detached: true,
    stdio: "ignore",
  });
  assert.equal(unrefCalled, true);
  assert.equal(collectedDoctorEnv.MCP_BROWSER_FAMILY, "chromium");
  assert.equal(collectedDoctorEnv.CDP_BASE_URL, "http://127.0.0.1:9222");
  assert.equal(collectedDoctorUrl, undefined);
  assert.equal(result.browserFamily, "chromium");
  assert.equal(result.pid, 4321);
  assert.equal(result.endpoint, "http://127.0.0.1:9222");
  assert.equal(result.userDataDir, null);
  assert.equal(result.profileStrategy, "default");
  assert.equal(result.existingBrowserProcess.detected, false);
  assert.equal(result.doctorReport.browserStatus.available, true);
});

test("launchBrowser skips doctor checks when requested", async () => {
  let doctorCalled = false;

  const result = await launchBrowser(
    {
      config: loadConfig({ MCP_BROWSER_FAMILY: "firefox" }),
      browserFamily: "firefox",
      skipDoctor: true,
    },
    {
      execFileFn: async () => ({ stdout: "" }),
      findBrowserExecutableFn: async () => "/usr/bin/firefox",
      spawnProcess: () => ({
        pid: 99,
        unref() {},
      }),
      collectDoctorReportFn: async () => {
        doctorCalled = true;
        return {};
      },
    },
  );

  assert.equal(result.endpoint, "ws://127.0.0.1:9222");
  assert.equal(result.doctorReport, null);
  assert.equal(doctorCalled, false);
});

test("launchBrowser rejects unsafeArgs unless explicitly enabled", async () => {
  await assert.rejects(
    launchBrowser(
      {
        config: loadConfig({}),
        browserFamily: "chromium",
        unsafeArgs: ["--remote-allow-origins=http://localhost:9222"],
      },
      {
        execFileFn: async () => ({ stdout: "" }),
        findBrowserExecutableFn: async () => "/usr/bin/chromium",
      },
    ),
    /MCP_BROWSER_ENABLE_UNSAFE_LAUNCH_ARGS=1/,
  );
});

test("launchBrowser passes unsafeArgs through when explicitly enabled", async () => {
  let spawnOptions = null;

  const result = await launchBrowser(
    {
      config: loadConfig({
        MCP_BROWSER_ENABLE_UNSAFE_LAUNCH_ARGS: "1",
      }),
      browserFamily: "chromium",
      unsafeArgs: ["--remote-allow-origins=http://localhost:9222"],
      waitMs: 0,
    },
    {
      execFileFn: async () => ({ stdout: "" }),
      findBrowserExecutableFn: async () => "/usr/bin/chromium",
      spawnProcess: (command, args, options) => {
        spawnOptions = { command, args, options };
        return {
          pid: 88,
          unref() {},
        };
      },
      collectDoctorReportFn: async () => ({
        browserStatus: {
          available: true,
        },
      }),
    },
  );

  assert.deepEqual(spawnOptions.args, [
    "--remote-debugging-port=9222",
    "--remote-allow-origins=http://localhost:9222",
    "about:blank",
  ]);
  assert.deepEqual(result.unsafeArgs, [
    "--remote-allow-origins=http://localhost:9222",
  ]);
});

test("launchBrowser rejects unsafeArgs that conflict with broker-managed flags", async () => {
  await assert.rejects(
    launchBrowser(
      {
        config: loadConfig({
          MCP_BROWSER_ENABLE_UNSAFE_LAUNCH_ARGS: "1",
        }),
        browserFamily: "chromium",
        unsafeArgs: ["--remote-debugging-port=9333"],
      },
      {
        execFileFn: async () => ({ stdout: "" }),
        findBrowserExecutableFn: async () => "/usr/bin/chromium",
      },
    ),
    /conflicts with broker-managed launch options/,
  );
});

test("launchBrowser knows a managed flag by its name, however it is written", async () => {
  // The browsers take these with one dash or two, and in any case.
  for (const flag of [
    "-remote-debugging-port=9333",
    "-remote-debugging-address=0.0.0.0",
    "---user-data-dir=/tmp/other",
    "--User-Data-Dir=/tmp/other",
    "-profile",
    "--profile=/tmp/other",
    "-P",
    "--ProfileManager",
    "--new-instance",
    "-remote-debugging-pipe",
  ]) {
    await assert.rejects(
      launchBrowser(
        {
          config: loadConfig({ MCP_BROWSER_ENABLE_UNSAFE_LAUNCH_ARGS: "1" }),
          browserFamily: "chromium",
          unsafeArgs: [flag],
        },
        {
          execFileFn: async () => ({ stdout: "" }),
          findBrowserExecutableFn: async () => "/usr/bin/chromium",
        },
      ),
      /conflicts with broker-managed launch options/,
      flag,
    );
  }
});

// These model the process list of ps and its command lines. Windows goes
// by the profile's lock file and by tasklist, which the tests further
// down give it.
const READS_PS =
  process.platform === "win32" && "models ps, which Windows does not have";

test(
  "launchBrowser auto-creates a temporary Chromium profile when the browser is already running",
  { skip: READS_PS },
  async () => {
    let spawnOptions = null;

    const result = await launchBrowser(
      {
        config: loadConfig({}),
        browserFamily: "chromium",
        url: "https://example.com/app",
        waitMs: 0,
      },
      {
        execFileFn: async () => ({ stdout: "chrome\n" }),
        findBrowserExecutableFn: async () => "/usr/bin/chromium",
        mkdtempFn: async (prefix) => `${prefix}abcd1234`,
        tmpdirFn: () => "/tmp",
        spawnProcess: (command, args, options) => {
          spawnOptions = { command, args, options };
          return {
            pid: 77,
            unref() {},
          };
        },
        collectDoctorReportFn: async () => ({
          browserStatus: {
            available: true,
          },
        }),
      },
    );

    assert.equal(spawnOptions.command, "/usr/bin/chromium");
    assert.deepEqual(spawnOptions.args, [
      "--remote-debugging-port=9222",
      "--user-data-dir=/tmp/mcp-browser-dev-tools-chromium-abcd1234",
      "https://example.com/app",
    ]);
    assert.equal(
      result.userDataDir,
      "/tmp/mcp-browser-dev-tools-chromium-abcd1234",
    );
    assert.equal(result.profileStrategy, "temporary");
    assert.equal(result.existingBrowserProcess.detected, true);
    assert.deepEqual(result.existingBrowserProcess.matches, ["chrome"]);
  },
);

function launchDeps({ processes = [], available, spawned }) {
  const psColumns = (column) =>
    processes.map((entry) => `${entry.pid} ${entry[column]}`).join("\n");
  return {
    execFileFn: async (command, args = []) => {
      const format = args[2];
      if (command === "ps" && format === "pid=,comm=") {
        return { stdout: psColumns("comm") };
      }
      if (command === "ps" && format === "pid=,command=") {
        return { stdout: psColumns("command") };
      }
      return { stdout: processes.map((entry) => entry.name).join("\n") };
    },
    realpathFn: async (dir) => dir,
    findBrowserExecutableFn: async () => "/usr/bin/chromium",
    spawnProcess: (command, args) => {
      spawned.push(args);
      return { pid: 88, unref() {} };
    },
    collectDoctorReportFn: async () => ({
      browserStatus: { available },
    }),
    sleepFn: async () => {},
  };
}

const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

test("launchBrowser uses MCP_BROWSER_USER_DATA_DIR when no userDataDir is passed", async () => {
  const spawned = [];
  const deps = launchDeps({ available: true, spawned });

  const result = await launchBrowser(
    {
      config: loadConfig({ MCP_BROWSER_USER_DATA_DIR: "/profiles/debug" }),
      browserFamily: "chromium",
      waitMs: 0,
    },
    deps,
  );

  assert.equal(result.launched, true);
  assert.equal(result.profileStrategy, "provided");
  assert.ok(spawned[0].includes("--user-data-dir=/profiles/debug"));
});

test("launchBrowser refuses a profile folder named as a Windows network share before looking at it", async () => {
  const touched = [];
  const watched = (name, value) => async () => {
    touched.push(name);
    return value;
  };
  const deps = (platform) => ({
    ...launchDeps({ available: true, spawned: [] }),
    platform,
    findBrowserExecutableFn: watched("executable", "C:\\chrome.exe"),
    findProfileProcessesFn: watched("profile", []),
    mkdirFn: watched("mkdir"),
  });
  const launch = (userDataDir, platform, env = {}) =>
    launchBrowser(
      {
        config: loadConfig(env),
        browserFamily: "chromium",
        userDataDir,
        waitMs: 0,
        skipDoctor: true,
      },
      deps(platform),
    );

  for (const userDataDir of [
    "\\\\host\\share\\profile",
    "//host/share/profile",
    "\\\\?\\UNC\\host\\share\\profile",
    "\\\\.\\GLOBALROOT\\Device\\Mup\\host\\share",
  ]) {
    for (const platform of ["win32", "wsl"]) {
      await assert.rejects(
        launch(userDataDir, platform),
        /userDataDir must be on a drive, not on a network share or a device/,
        `${userDataDir} on ${platform}`,
      );
    }
  }
  // On WSL, ~/ and enough ../ join to /\\host\\share, a share to Windows.
  // (On a Windows host the same join stays on the home drive.)
  if (process.platform !== "win32") {
    await assert.rejects(
      launch(`~/${"../".repeat(12)}\\host\\share\\profile`, "wsl"),
      /userDataDir must be on a drive/,
    );
  }
  assert.deepEqual(touched, []);

  // A drive, a drive in its long form, and the WSL file system are this
  // machine; elsewhere such a name is no share.
  for (const [userDataDir, platform] of [
    ["C:\\profiles\\agent", "win32"],
    ["\\\\?\\C:\\profiles\\agent", "win32"],
    ["\\\\wsl.localhost\\Ubuntu\\home\\me\\p", "win32"],
    ["//host/share/profile", "darwin"],
  ]) {
    const result = await launch(userDataDir, platform);
    assert.equal(result.launched, true, `${userDataDir} on ${platform}`);
  }
  // The folder the user set is used as given.
  const configured = await launch(undefined, "win32", {
    MCP_BROWSER_USER_DATA_DIR: "\\\\host\\share\\profile",
  });
  assert.equal(configured.launched, true);
});

test(
  "launchBrowser reuses a running browser on the same profile instead of opening another window",
  { skip: READS_PS },
  async () => {
    const spawned = [];
    const deps = launchDeps({
      processes: [
        {
          pid: 501,
          name: "Google Chrome",
          comm: CHROME,
          command: `${CHROME} --remote-debugging-port=9222 --user-data-dir=/profiles/debug about:blank`,
        },
      ],
      available: true,
      spawned,
    });

    const result = await launchBrowser(
      {
        config: loadConfig({}),
        browserFamily: "chromium",
        userDataDir: "/profiles/debug/",
        waitMs: 0,
      },
      deps,
    );

    assert.deepEqual(spawned, []);
    assert.equal(result.launched, false);
    assert.equal(result.profileAlreadyRunning, true);
    assert.equal(result.pid, null);
  },
);

test(
  "launchBrowser refuses to relaunch a running profile whose endpoint is down",
  { skip: READS_PS },
  async () => {
    const spawned = [];
    const deps = launchDeps({
      processes: [
        {
          pid: 502,
          name: "chrome",
          comm: "chrome",
          command: "chrome --user-data-dir=/profiles/debug",
        },
      ],
      available: false,
      spawned,
    });

    await assert.rejects(
      launchBrowser(
        {
          config: loadConfig({}),
          browserFamily: "chromium",
          userDataDir: "/profiles/debug",
          waitMs: 0,
        },
        deps,
      ),
      /already running with profile \/profiles\/debug.*nothing was launched/,
    );
    assert.deepEqual(spawned, []);
  },
);

test(
  "launchBrowser does not treat a profile whose path only shares a prefix as running",
  { skip: READS_PS },
  async () => {
    const spawned = [];
    const deps = launchDeps({
      processes: [
        {
          pid: 503,
          name: "chrome",
          comm: "chrome",
          command: "chrome --user-data-dir=/profiles/debug-old",
        },
      ],
      available: true,
      spawned,
    });

    const result = await launchBrowser(
      {
        config: loadConfig({}),
        browserFamily: "chromium",
        userDataDir: "/profiles/debug",
        waitMs: 0,
      },
      deps,
    );

    assert.equal(result.launched, true);
    assert.equal(spawned.length, 1);
  },
);

test(
  "launchBrowser does not start Firefox without a profile while Firefox is running",
  { skip: READS_PS },
  async () => {
    const spawned = [];
    const deps = launchDeps({
      processes: [
        { pid: 504, name: "firefox", comm: "firefox", command: "firefox" },
      ],
      available: false,
      spawned,
    });
    deps.resolveFirefoxDoctorEndpointFn = async () => "ws://127.0.0.1:9222";

    await assert.rejects(
      launchBrowser(
        { config: loadConfig({}), browserFamily: "firefox", waitMs: 0 },
        deps,
      ),
      /firefox is already running.*nothing was launched/,
    );
    assert.deepEqual(spawned, []);
  },
);

test(
  "launchBrowser ignores non-browser processes that mention the profile",
  { skip: READS_PS },
  async () => {
    const spawned = [];
    const deps = launchDeps({
      processes: [
        {
          pid: 505,
          name: "node",
          comm: "node",
          command:
            "node /usr/lib/mcp-browser-dev-tools/cli.mjs open https://example.com --user-data-dir=/profiles/debug",
        },
      ],
      available: true,
      spawned,
    });

    const result = await launchBrowser(
      {
        config: loadConfig({}),
        browserFamily: "chromium",
        userDataDir: "/profiles/debug",
        waitMs: 0,
      },
      deps,
    );

    assert.equal(result.launched, true);
    assert.equal(spawned.length, 1);
  },
);

// Windows: a running browser holds its profile's lock file, so opening it
// for writing fails with EBUSY.
function lockOpener(codes) {
  const opened = [];
  const fail = (code) => {
    throw Object.assign(new Error(code), { code });
  };
  const openFn = async (file, flags) => {
    opened.push([file, flags]);
    const code = codes[path.basename(file)];
    if (code) {
      fail(code);
    }
    return { close: async () => {} };
  };
  const statFn = async (file) => {
    if (codes[path.basename(file)] === "ENOENT") {
      fail("ENOENT");
    }
    return {};
  };
  return { opened, openFn, statFn };
}

test("findProfileProcesses on Windows reports a held Chrome or Edge lockfile", async () => {
  const { opened, openFn, statFn } = lockOpener({ lockfile: "EBUSY" });

  const found = await findProfileProcesses("chromium", "C:/profiles/debug", {
    platform: "win32",
    openFn,
    statFn,
  });

  assert.deepEqual(found, [path.join("C:/profiles/debug", "lockfile")]);
  assert.deepEqual(opened, [
    [path.join("C:/profiles/debug", "lockfile"), "r+"],
  ]);
});

test("findProfileProcesses on Windows checks Firefox's parent.lock", async () => {
  const { opened, openFn, statFn } = lockOpener({ "parent.lock": "EBUSY" });

  assert.deepEqual(
    await findProfileProcesses("firefox", "C:/profiles/fx", {
      platform: "win32",
      openFn,
      statFn,
    }),
    [path.join("C:/profiles/fx", "parent.lock")],
  );
  // Firefox shares parent.lock with nobody, so a read open is enough.
  assert.deepEqual(opened, [[path.join("C:/profiles/fx", "parent.lock"), "r"]]);
});

test("findProfileProcesses on Windows treats a free, missing, or unreadable lock as not in use", async () => {
  for (const codes of [{}, { lockfile: "ENOENT" }, { lockfile: "EPERM" }]) {
    const { opened, openFn, statFn } = lockOpener(codes);
    assert.deepEqual(
      await findProfileProcesses("edge", "C:/profiles/debug", {
        platform: "win32",
        openFn,
        statFn,
      }),
      [],
    );
    // A missing lock file is never opened.
    assert.equal(opened.length, codes.lockfile === "ENOENT" ? 0 : 1);
  }
});

test("findProfileProcesses cannot tell from WSL", async () => {
  const { opened, openFn, statFn } = lockOpener({ lockfile: "EBUSY" });

  assert.deepEqual(
    await findProfileProcesses("chromium", "/mnt/c/profiles/debug", {
      platform: "wsl",
      openFn,
      statFn,
    }),
    [],
  );
  assert.deepEqual(opened, []);
});

test("on Windows the process list is taken with tasklist by its full path", async () => {
  const { collectRunningProcesses, windowsTasklistPath } =
    await import("./browser-launch-service.mjs");
  const ran = [];
  const execFileFn = async (command) => {
    ran.push(command);
    return { stdout: "" };
  };
  // A bare name would be looked for in the working directory first, which
  // is the folder the client started the server in.
  await collectRunningProcesses("win32", {
    execFileFn,
    env: { SystemRoot: "D:\\Win" },
  });
  assert.deepEqual(ran, ["D:\\Win\\System32\\tasklist.exe"]);
  assert.equal(windowsTasklistPath({}), "C:\\Windows\\System32\\tasklist.exe");
  // Only a folder on a local drive is used: anything else would point back
  // into the working directory or at another machine.
  for (const root of [".", "Windows", "C:", "   ", "\\\\attacker\\share"]) {
    assert.equal(
      windowsTasklistPath({ SystemRoot: root }),
      "C:\\Windows\\System32\\tasklist.exe",
      root,
    );
  }
  assert.equal(
    windowsTasklistPath({ SystemRoot: ".", windir: "E:\\Win" }),
    "E:\\Win\\System32\\tasklist.exe",
  );
  // A copy of the environment keeps whatever case the names had.
  assert.equal(
    windowsTasklistPath({ SYSTEMROOT: "D:\\Windows" }),
    "D:\\Windows\\System32\\tasklist.exe",
  );

  // Under WSL the lookup is Linux's, through PATH alone.
  ran.length = 0;
  await collectRunningProcesses("wsl", { execFileFn, env: {} });
  assert.deepEqual(ran, ["ps", "tasklist.exe"]);
});

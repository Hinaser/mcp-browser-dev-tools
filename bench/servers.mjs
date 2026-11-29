// The MCP servers the benchmark can drive. This server runs from the
// checkout. The others are pinned npm or PyPI releases, installed on first
// use into bench/.servers/ and run with their default settings, except that
// they attach to the runner's headless Chrome instead of launching their own.
// They run behind bench/mcp-proxy.mjs, which logs their tool calls in this
// server's timing-log format.

import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = new URL("../", import.meta.url);
const INSTALL_ROOT = fileURLToPath(new URL(".servers/", import.meta.url));
const PROXY = fileURLToPath(new URL("mcp-proxy.mjs", import.meta.url));

export const DEFAULT_SERVER = "mcp-browser-dev-tools";

export const SERVERS = {
  "mcp-browser-dev-tools": {
    title: "mcp-browser-dev-tools",
  },
  "playwright-mcp": {
    title: "Playwright MCP",
    package: "@playwright/mcp",
    version: "0.0.86",
    args: ({ cdpOrigin }) => ["--cdp-endpoint", cdpOrigin],
  },
  "chrome-devtools-mcp": {
    title: "Chrome DevTools MCP",
    package: "chrome-devtools-mcp",
    version: "1.14.0",
    // Opting out of Google's usage statistics changes no tool behavior.
    args: ({ cdpOrigin }) => [
      "--browserUrl",
      cdpOrigin,
      "--no-usage-statistics",
    ],
  },
  // A Python package; its MCP server's browser_exec runs Python the model
  // writes against the browser-harness helpers and raw CDP.
  "browser-use": {
    title: "browser-use",
    pypi: "browser-use",
    version: "1.0.8",
    bin: "browser-use",
    args: () => ["--cli-mcp"],
    // Telemetry off also makes its feedback tool send nothing. Each launch
    // gets its own harness name and home, so runs side by side never share
    // a harness daemon or touch the user's own browser-use settings.
    env: ({ cdpOrigin, home, runtime }) => ({
      BU_CDP_URL: cdpOrigin,
      ANONYMIZED_TELEMETRY: "false",
      BH_UPDATE_CHECK: "0",
      BROWSER_USE_NO_UPDATE_CHECK: "1",
      BU_NAME: `bench-${randomBytes(4).toString("hex")}`,
      BH_HOME: home,
      BH_RUNTIME_DIR: runtime,
    }),
    // Signing in to its cloud would open the user's browser, and feedback
    // goes to its maintainers: neither belongs in a benchmark run.
    disallowedTools: ["browser_login", "browser_feedback"],
  },
};

// Installs a pinned PyPI server once into its own virtual environment with
// uv, and returns the path of its executable.
async function installedPythonBin(server) {
  const prefix = path.join(INSTALL_ROOT, `${server.pypi}@${server.version}`);
  const python = path.join(prefix, "bin", "python");
  const installedVersion = () => {
    try {
      return execFileSync(
        python,
        [
          "-c",
          "import importlib.metadata, sys; print(importlib.metadata.version(sys.argv[1]))",
          server.pypi,
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
      ).trim();
    } catch {
      return null;
    }
  };
  // A venv whose install failed has Python but not the package: install again.
  if (installedVersion() === null) {
    if (!existsSync(python)) {
      execFileSync("uv", ["venv", prefix, "--python", "3.12", "--quiet"], {
        stdio: ["ignore", "ignore", "inherit"],
      });
    }
    execFileSync(
      "uv",
      [
        "pip",
        "install",
        "--python",
        python,
        `${server.pypi}==${server.version}`,
      ],
      { stdio: ["ignore", "ignore", "inherit"] },
    );
  }
  const version = installedVersion();
  if (version !== server.version) {
    throw new Error(
      `${server.pypi} in ${prefix} is ${version}, expected ${server.version}`,
    );
  }
  return path.join(prefix, "bin", server.bin);
}

// Installs a pinned server once and returns the path of its executable.
async function installedBin(server) {
  const prefix = path.join(INSTALL_ROOT, `${server.package}@${server.version}`);
  const packageDir = path.join(prefix, "node_modules", server.package);
  if (!existsSync(packageDir)) {
    await mkdir(prefix, { recursive: true });
    execFileSync(
      "pnpm",
      [
        "add",
        "--dir",
        prefix,
        "--ignore-workspace",
        "--save-exact",
        `${server.package}@${server.version}`,
      ],
      { stdio: ["ignore", "ignore", "inherit"] },
    );
  }
  const manifest = JSON.parse(
    await readFile(path.join(packageDir, "package.json"), "utf8"),
  );
  if (manifest.version !== server.version) {
    throw new Error(
      `${server.package} in ${prefix} is ${manifest.version}, expected ${server.version}`,
    );
  }
  const bin =
    typeof manifest.bin === "string"
      ? manifest.bin
      : Object.values(manifest.bin ?? {})[0];
  if (!bin) {
    throw new Error(`${server.package} declares no executable`);
  }
  return path.join(packageDir, bin);
}

// Returns how to start the named server for one run: { command, args, env }.
export async function serverLaunch(name, { cdpOrigin, timingLog }) {
  const server = SERVERS[name];
  if (!server) {
    throw new Error(
      `Unknown server ${name}; expected one of ${Object.keys(SERVERS).join(", ")}`,
    );
  }
  if (server.pypi) {
    // The harness's socket lives in runtime; macOS caps socket paths at 103
    // bytes, which the run directory under the temp folder exceeds. Its home
    // is the run's directory, or a folder in runtime when listing tools, so
    // stopServer removes it.
    const bin = await installedPythonBin(server);
    const runtime = await mkdtemp("/tmp/bh-");
    const home =
      timingLog === "/dev/null"
        ? path.join(runtime, "home")
        : path.dirname(timingLog);
    return {
      command: process.execPath,
      args: [PROXY, timingLog, bin, ...server.args({ cdpOrigin })],
      env: server.env({ cdpOrigin, home, runtime }),
    };
  }
  if (!server.package) {
    return {
      command: process.execPath,
      args: [fileURLToPath(new URL("cli.mjs", REPO_ROOT)), "serve"],
      env: {
        MCP_BROWSER_FAMILY: "chromium",
        CDP_BASE_URL: cdpOrigin,
        MCP_BROWSER_TIMING_LOG: timingLog,
      },
    };
  }
  return {
    command: process.execPath,
    args: [
      PROXY,
      timingLog,
      process.execPath,
      await installedBin(server),
      ...server.args({ cdpOrigin }),
    ],
    env: {},
  };
}

// Stops what a server left running after a run. browser-use's harness keeps
// a daemon that outlives its MCP server, and its own stop call cannot reach
// one that server started; the daemon writes its process id to a file in the
// runtime folder this launch was given. Never throws: a failed cleanup must
// not end a benchmark.
export async function stopServer(name, launch) {
  const runtime = launch.env?.BH_RUNTIME_DIR;
  if (!SERVERS[name].pypi || !runtime) {
    return;
  }
  try {
    for (const file of await readdir(runtime).catch(() => [])) {
      if (file.endsWith(".pid")) {
        const pid = Number.parseInt(
          await readFile(path.join(runtime, file), "utf8").catch(() => ""),
          10,
        );
        if (Number.isInteger(pid) && pid > 0 && isLaunchDaemon(pid, launch)) {
          await terminate(pid, launch);
        }
      }
    }
  } catch (error) {
    console.error(`stopping ${name} left something running: ${error.message}`);
  } finally {
    await rm(runtime, { recursive: true, force: true }).catch(() => {});
  }
}

// Whether pid is this launch's harness daemon: its command, and its harness
// name in its environment (ps -E, macOS), so a reused process id or another
// run's daemon is never signaled.
function isLaunchDaemon(pid, launch) {
  try {
    const line = execFileSync(
      "ps",
      ["-E", "-ww", "-o", "command=", "-p", String(pid)],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    return (
      line.includes("browser_harness.daemon") &&
      line.split(/\s+/).includes(`BU_NAME=${launch.env.BU_NAME}`)
    );
  } catch {
    return false;
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// SIGTERM, then SIGKILL if the same daemon is still there after 3 s.
async function terminate(pid, launch) {
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  const stillThere = () => isAlive(pid) && isLaunchDaemon(pid, launch);
  for (let waited = 0; waited < 3000 && stillThere(); waited += 100) {
    await new Promise((resolve) => {
      setTimeout(resolve, 100);
    });
  }
  if (stillThere()) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // It exited in between.
    }
  }
}

export function serverVersion(name, packageVersion) {
  return SERVERS[name].version ?? packageVersion;
}

// Starts the server, lists its tools, and stops it. The definitions are what
// a client sends the model on every turn.
export function listTools(launch) {
  return new Promise((resolve, reject) => {
    const child = spawn(launch.command, launch.args, {
      env: { ...process.env, ...launch.env },
      stdio: ["pipe", "pipe", "ignore"],
    });
    let buffer = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("the server did not list its tools within 60 s"));
    }, 60_000);
    const send = (message) => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    };
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message.id === 1) {
          send({ method: "notifications/initialized" });
          send({ id: 2, method: "tools/list", params: {} });
        } else if (message.id === 2) {
          clearTimeout(timer);
          child.kill();
          const tools = message.result?.tools ?? [];
          resolve({
            names: tools.map((tool) => tool.name),
            count: tools.length,
            chars: JSON.stringify(tools).length,
          });
        }
      }
    });
    send({
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "mcp-browser-bench", version: "1" },
      },
    });
  });
}

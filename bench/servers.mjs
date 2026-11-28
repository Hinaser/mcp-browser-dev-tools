// The MCP servers the benchmark can drive. This server runs from the
// checkout. The others are pinned npm releases, installed on first use into
// bench/.servers/ and run with their default settings, except that they
// attach to the runner's headless Chrome instead of launching their own.
// They run behind bench/mcp-proxy.mjs, which logs their tool calls in this
// server's timing-log format.

import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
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
};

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

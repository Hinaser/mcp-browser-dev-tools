// Runs a stdio MCP server and passes every byte between it and the client
// through unchanged, while appending one JSON line per tools/call to a log in
// the format of this server's MCP_BROWSER_TIMING_LOG. The benchmark wraps
// other servers in it, so their calls are measured the same way.
//
//   node bench/mcp-proxy.mjs <log file> <command> [args...]

import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";

const [logFile, command, ...args] = process.argv.slice(2);
if (!logFile || !command) {
  console.error(
    "usage: node bench/mcp-proxy.mjs <log file> <command> [args...]",
  );
  process.exit(2);
}

const child = spawn(command, args, { stdio: ["pipe", "pipe", "inherit"] });
// Request id to the tool it called and when.
const pending = new Map();

// Calls onMessage for every JSON-RPC message in a newline-delimited stream.
function messageReader(onMessage) {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  return (chunk) => {
    buffer += decoder.write(chunk);
    let end;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      for (const message of Array.isArray(parsed) ? parsed : [parsed]) {
        if (message && typeof message === "object") {
          onMessage(message);
        }
      }
    }
  };
}

const readRequests = messageReader((message) => {
  if (message.method === "tools/call" && message.id !== undefined) {
    pending.set(message.id, {
      tool: message.params?.name ?? null,
      startedAt: Date.now(),
    });
  }
});

const readResponses = messageReader((message) => {
  if (message.method !== undefined || !pending.has(message.id)) {
    return;
  }
  const { tool, startedAt } = pending.get(message.id);
  pending.delete(message.id);
  const content = message.result?.content ?? [];
  const entry = {
    ts: new Date(startedAt).toISOString(),
    tool,
    ms: Date.now() - startedAt,
    ok: message.error === undefined,
    responseChars: content
      .filter((block) => block.type === "text")
      .reduce((total, block) => total + (block.text?.length ?? 0), 0),
    images: content.filter((block) => block.type === "image").length,
  };
  try {
    appendFileSync(logFile, `${JSON.stringify(entry)}\n`);
  } catch (error) {
    console.error(`mcp-proxy: failed to write ${logFile}: ${error.message}`);
  }
});

process.stdin.on("data", (chunk) => {
  child.stdin.write(chunk);
  readRequests(chunk);
});
process.stdin.on("end", () => {
  child.stdin.end();
});
child.stdout.on("data", (chunk) => {
  process.stdout.write(chunk);
  readResponses(chunk);
});
// A client that has gone away closes the pipes; that is not an error here.
child.stdin.on("error", () => {});
process.stdout.on("error", () => {});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    child.kill(signal);
  });
}
child.on("error", (error) => {
  console.error(`mcp-proxy: ${command}: ${error.message}`);
  process.exit(1);
});
// close fires once the child's output has been read to the end; the exit
// then waits for that output to reach the client.
child.on("close", (code, signal) => {
  process.stdout.write("", () => {
    process.exit(code ?? (signal ? 1 : 0));
  });
});

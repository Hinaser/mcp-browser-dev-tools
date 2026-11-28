// PreToolUse hook for benchmark runs through the Antigravity CLI (agy): allows
// only the tools of the MCP server under test, named mcp_<server>_<tool> when
// loaded up front, and denies everything else, such as agy's own browser,
// shell, file, web, and subagent tools, and any other MCP server. bench/run.mjs
// installs it per run next to allowed-tools.json, which lists the server's
// name and tool names; agy runs hooks in the directory of hooks.json.
//
//   node bench/agy-hook.mjs   (reads the hook payload on stdin)

import { readFileSync } from "node:fs";

const { server, tools } = JSON.parse(
  readFileSync("allowed-tools.json", "utf8"),
);
let input = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) {
  input += chunk;
}

let call = {};
try {
  call = JSON.parse(input).toolCall ?? {};
} catch {
  // An unreadable payload is denied like any other tool.
}
const allowed =
  tools.some((tool) => call.name === `mcp_${server}_${tool}`) ||
  (call.name === "call_mcp_tool" &&
    call.args?.ServerName === server &&
    tools.includes(call.args?.ToolName));

process.stdout.write(
  JSON.stringify(
    allowed
      ? { decision: "allow" }
      : {
          decision: "deny",
          reason: `Only the ${server} MCP server's tools are available in this run.`,
        },
  ),
);

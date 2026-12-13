import process from "node:process";
import { fileURLToPath } from "node:url";

import { requestedBrowserFamily } from "../browser-requests.mjs";
import { isLoopbackHost, normalizeBaseUrl } from "../config.mjs";
import { validateValue } from "../json-schema.mjs";
import { conditionSchema, emptyObjectSchema } from "../tool-schemas.mjs";
import {
  MAX_PULL_TIMEOUT_MS,
  MAX_READY_TIMEOUT_MS,
  watchCallMode,
} from "../watches.mjs";

const READY_SCHEMA = conditionSchema({ expression: false });

// The watch command of this very install: this node and this package's
// cli.mjs, by their full paths. A server started by npx, or by a client
// with its own PATH, is often not on the PATH of the shell an agent runs
// commands in, and npx there may fetch another version. A client that
// runs the server in its own Electron app gives an execPath that starts
// the app, not node: plain node is named then, which must be on the PATH.
// line is the command as one line to paste, or null where no one line is
// literal in every shell it may go to.
export function watchCommand({
  execPath = process.execPath,
  cliPath = fileURLToPath(new URL("../../cli.mjs", import.meta.url)),
  platform = process.platform,
  electron = process.versions.electron !== undefined,
} = {}) {
  const parts = [electron ? "node" : execPath, cliPath, "watch"];
  const plain = (part) => /^[\w./:@+=,-]+$/.test(part);
  if (platform !== "win32") {
    return {
      parts,
      line: parts
        .map((part) =>
          plain(part) ? part : `'${part.replaceAll("'", "'\\''")}'`,
        )
        .join(" "),
    };
  }
  // Double quotes, for the spaces and for the backslashes, which Git Bash
  // takes as escapes outside quotes. Inside them Git Bash and PowerShell
  // still expand $ and `, cmd expands % and !, Git Bash takes \\ as one
  // backslash, and PowerShell takes curly double quotes as quotes: a path
  // with any of those has no one line.
  if (parts.some((part) => /[$`%!"\u201c\u201d\u201e]|\\\\/.test(part))) {
    return { parts, line: null };
  }
  return {
    parts,
    line: parts.map((part) => (plain(part) ? part : `"${part}"`)).join(" "),
  };
}

// How the watch tool's description says to run that command, with the
// browser settings of this server where they are not the defaults: the
// command takes them from its own environment, which is the agent's
// shell's, not this server's. An endpoint is written out only if it is a
// bare http(s) address on this machine: no user name or password, path,
// query or fragment, any of which may hold a token. One on another
// machine also needs the permission this server was given for it.
export function backgroundRun(command, config, platform = process.platform) {
  const run = command.line
    ? `${command.line} <file>`
    : `the program ${command.parts[0]} with the arguments ${command.parts[1]} watch <file>, quoted for your shell`;
  const settings = [];
  // A Firefox server does not use CDP_BASE_URL, so it says nothing of it.
  if (
    config.browserFamily !== "firefox" &&
    config.cdpBaseUrl !== normalizeBaseUrl()
  ) {
    const url = URL.parse(config.cdpBaseUrl);
    const bare =
      url !== null &&
      ["http:", "https:"].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      url.pathname === "/" &&
      !url.search &&
      !url.hash;
    settings.push(
      bare && isLoopbackHost(url.hostname)
        ? `CDP_BASE_URL=${url.origin}`
        : "CDP_BASE_URL as this server has it",
    );
    if (config.allowRemoteEndpoints && !(url && isLoopbackHost(url.hostname))) {
      settings.push("MCP_BROWSER_ALLOW_REMOTE_ENDPOINTS=1");
    }
  }
  if (config.browserFamily === "edge") {
    settings.push("MCP_BROWSER_FAMILY=edge");
  }
  return [
    run,
    " (same triggers, own tab), as a background command",
    settings.length ? ` with ${settings.join(" and ")} in its environment` : "",
    command.line && platform === "win32" ? ", & before it in PowerShell" : "",
    config.browserFamily === "firefox" ? "; it needs Chrome or Edge" : "",
  ].join("");
}

// Watches that outlive a call (see watches.mjs). They read a tab and queue
// what fires, and run no command. One is used up by its first item unless
// it is armed with once: false. One armed with reactions: "act" on a tab
// of its own also acts inside the items that fire.
export function watchTools(server, { command = watchCommand() } = {}) {
  const watches = server.watches;
  return [
    [
      "watch",
      {
        definition: {
          name: "watch",
          description:
            // The last sentence names the command by where it is: see
            // watchCommand and backgroundRun.
            'Watch a tab across calls for an item to appear, such as a new row. Arm: {name, tab: "attached", triggers: [{name, items: selector, fields: {subject: {selector: ".subject"}}, where: {subject: {includes: "invoice"}}}], ready: {selector: ".list"}} takes what is there as the baseline and returns a cursor; tab: "own" with url opens a background tab for the watch and closes it when the watch ends. Pull: {since: cursor, timeoutMs} returns the next event, waiting for one: a trigger that fired with its fields, a fault, dropped, or ended. Pass the returned cursor as since in the next pull: that acknowledges the event, which is returned again until then. The page is only read (unless reactions), when it changes; fields are page text. Its first item uses the watch up (ended "once"); once: false keeps it reporting every new item, which arming again does not: that misses what came in between. Also ends after 10 minutes without a pull, or with unwatch. Give ready (wait_for fields) when the items may not have rendered yet. To be told between calls, run this server\'s watch command, ' +
            `${backgroundRun(command, server.config)}: a JSON line per event; --help shows the file.`,
          inputSchema: {
            type: "object",
            properties: {
              name: { type: "string" },
              tab: { type: "string", enum: ["attached", "own"] },
              triggers: {
                type: "array",
                items: { type: "object" },
                description:
                  'Also key (field names, or "presence"), existing ("fire" for what is there at arming), refire, steps (if, return). Or a JSON endpoint of the page\'s site: {source: "fetch", fetch: {url}, items: "$.list", fields: {id: {path: "$.id"}}}.',
              },
              ready: { type: "object" },
              readyTimeoutMs: {
                type: "integer",
                minimum: 1,
                maximum: MAX_READY_TIMEOUT_MS,
              },
              sessionId: { type: "string" },
              url: { type: "string" },
              urlPrefix: {
                type: "string",
                description: "Read only pages at or under this URL's path.",
              },
              browserFamily: { type: "string" },
              reactions: {
                type: "string",
                enum: ["act"],
                description:
                  'On tab "own", if the server allows it: steps may also click, hover, type, select in the item. The page then reads as visible and focused. On tab "attached" only where the server allows that too: reactions run between calls on the tab (to react during one, give it handlers), its confirms are dismissed, and focus can move, so name the element in every call there.',
              },
              once: {
                type: "boolean",
                description: "Default true.",
              },
              since: { type: "string" },
              timeoutMs: {
                type: "integer",
                minimum: 0,
                maximum: MAX_PULL_TIMEOUT_MS,
                description: "Default 30000.",
              },
            },
            additionalProperties: false,
          },
        },
        validate: (args) => {
          watchCallMode(args);
          // Checked here and not in the listed schema, which every turn
          // pays for: ready takes the fields of wait_for, without
          // expression.
          if (args.ready !== undefined) {
            validateValue("arguments.ready", args.ready, READY_SCHEMA);
          }
        },
        handler: async (args, options) => {
          if (watchCallMode(args) === "pull") {
            return watches.pull(args, options);
          }
          // A watch armed through the tool is a wait for one thing unless
          // it says otherwise: its first item uses it up.
          const once = args.once ?? true;
          if (args.tab === "own") {
            // The browser to open the tab in, as new_tab chooses it: named
            // only on a server that runs both.
            const configured = server.config.browserFamily;
            if (configured !== "auto" && args.browserFamily !== undefined) {
              throw new Error(
                `browserFamily is for a server in auto mode; this one opens tabs in ${configured}`,
              );
            }
            // Input to a tab that is not in front is not known to arrive
            // in Firefox, so no watch acts there. Said before a tab is
            // opened for it.
            if (
              args.reactions !== undefined &&
              requestedBrowserFamily(configured, args.browserFamily) ===
                "firefox"
            ) {
              throw new Error(
                'reactions: "act" needs Chrome or Edge: acting on a background tab has not been checked in Firefox',
              );
            }
            // Nor is an endpoint asked there: said before a tab is opened.
            if (
              requestedBrowserFamily(configured, args.browserFamily) ===
                "firefox" &&
              Array.isArray(args.triggers) &&
              args.triggers.some((trigger) => trigger?.source === "fetch")
            ) {
              throw new Error(
                'a trigger that reads an endpoint ("source": "fetch") needs Chrome or Edge',
              );
            }
            // (A call without url is refused for that, further on.)
            if (
              configured === "auto" &&
              typeof args.url === "string" &&
              !["chromium", "firefox"].includes(args.browserFamily)
            ) {
              throw new Error(
                'browserFamily must be "chromium" or "firefox": this server runs both, and the watch has to open its tab in one',
              );
            }
            return watches.arm(
              {
                ...args,
                once,
                browserFamily: requestedBrowserFamily(
                  configured,
                  args.browserFamily,
                ),
              },
              options,
            );
          }
          // The session attached last, as for any session tool; a pull
          // needs none, since its cursor names the watch.
          return watches.arm(
            {
              ...args,
              once,
              sessionId: args.sessionId ?? server.defaultSessionId(),
            },
            options,
          );
        },
      },
    ],
    [
      "unwatch",
      {
        definition: {
          name: "unwatch",
          description:
            "End a watch armed with watch; unread counts the events never acknowledged.",
          inputSchema: {
            type: "object",
            properties: { name: { type: "string" } },
            required: ["name"],
            additionalProperties: false,
          },
        },
        handler: async (args) => watches.unwatchAndClose(args.name),
      },
    ],
    [
      "list_watches",
      {
        definition: {
          name: "list_watches",
          description:
            "The watches armed with watch: each one's tab, state, queued events, and the cursor of the last acknowledged event.",
          inputSchema: emptyObjectSchema(),
        },
        handler: async () => watches.list(),
      },
    ],
  ];
}

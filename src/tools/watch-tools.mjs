import { requestedBrowserFamily } from "../browser-requests.mjs";
import { validateValue } from "../json-schema.mjs";
import { conditionSchema, emptyObjectSchema } from "../tool-schemas.mjs";
import {
  MAX_PULL_TIMEOUT_MS,
  MAX_READY_TIMEOUT_MS,
  watchCallMode,
} from "../watches.mjs";

const READY_SCHEMA = conditionSchema({ expression: false });

// Watches that outlive a call (see watches.mjs). They read a tab and queue
// what fires; nothing here acts on a page or runs a command.
export function watchTools(server) {
  const watches = server.watches;
  return [
    [
      "watch",
      {
        definition: {
          name: "watch",
          description:
            'Watch a tab across calls for items to appear, such as a new row. Arm: {name, tab: "attached", triggers: [{name, items: selector, fields: {subject: {selector: ".subject"}}, where: {subject: {includes: "invoice"}}}], ready: {selector: ".list"}} takes what is there as the baseline and returns a cursor; tab: "own" with url opens a background tab for the watch and closes it when the watch ends. Pull: {since: cursor, timeoutMs} returns the next event, waiting for one: a trigger that fired with its fields, a fault, dropped, or ended. Pass the returned cursor as since in the next pull: that acknowledges the event, which is returned again until then. The page is only read, when it changes; fields are page text. Ends after 10 minutes without a pull, or with unwatch. Give ready (wait_for fields) when the items may not have rendered yet.',
          inputSchema: {
            type: "object",
            properties: {
              name: { type: "string" },
              tab: { type: "string", enum: ["attached", "own"] },
              triggers: {
                type: "array",
                items: { type: "object" },
                description:
                  'Also key (field names, or "presence"), existing ("fire" for what is there at arming), refire, steps (if and return only).',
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
          if (args.tab === "own") {
            // The browser to open the tab in, as new_tab chooses it: named
            // only on a server that runs both.
            const configured = server.config.browserFamily;
            if (configured !== "auto" && args.browserFamily !== undefined) {
              throw new Error(
                `browserFamily is for a server in auto mode; this one opens tabs in ${configured}`,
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

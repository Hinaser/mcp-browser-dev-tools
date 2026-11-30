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
            'Watch an attached tab across calls for items to appear, such as a new row. Arm: {name, tab: "attached", triggers: [{name, items: selector, fields: {subject: {selector: ".subject"}}, where: {subject: {includes: "invoice"}}}], ready: {selector: ".list"}} takes what is there as the baseline and returns a cursor. Pull: {since: cursor, timeoutMs} returns the next event, waiting for one: a trigger that fired with its fields, a fault, dropped, or ended. Pass the returned cursor as since in the next pull: that acknowledges the event, which is returned again until then. The page is only read, when it changes; fields are page text. Ends after 10 minutes without a pull, or with unwatch. Give ready (wait_for fields) when the items may not have rendered yet.',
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
        handler: async (args, options) =>
          watchCallMode(args) === "pull"
            ? watches.pull(args, options)
            : watches.arm(
                // The session attached last, as for any session tool; a
                // pull needs none, since its cursor names the watch.
                {
                  ...args,
                  sessionId: args.sessionId ?? server.defaultSessionId(),
                },
                options,
              ),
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
        handler: async (args) => watches.unwatch(args.name),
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

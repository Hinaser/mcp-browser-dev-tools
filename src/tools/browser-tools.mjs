import {
  requestedBrowserFamily,
  shouldCreateBrowserTab,
} from "../browser-requests.mjs";
import { CHANGE_NAVIGATION_MS } from "../action-changes.mjs";
import { PACKAGE_NAME, PACKAGE_VERSION } from "../package-info.mjs";
import {
  emptyObjectSchema,
  ensureBrowserInputSchema,
  launchBrowserInputSchema,
  newTabInputSchema,
} from "../tool-schemas.mjs";
import { DEFAULT_SNAPSHOT_NODES } from "./inspection-tools.mjs";

const SERVER_NAME = PACKAGE_NAME;
const SERVER_VERSION = PACKAGE_VERSION;

export function browserTools(server) {
  return [
    [
      "browser_status",
      {
        definition: {
          name: "browser_status",
          description:
            "Whether the browser endpoint answers, and the attached sessions.",
          inputSchema: emptyObjectSchema(),
        },
        handler: async () => ({
          serverName: SERVER_NAME,
          serverVersion: SERVER_VERSION,
          ...(await server.browserAdapter.getBrowserStatus()),
        }),
      },
    ],
    [
      "list_tabs",
      {
        definition: {
          name: "list_tabs",
          description: "List the browser's tabs.",
          inputSchema: emptyObjectSchema(),
        },
        handler: async () => ({
          tabs: await server.browserAdapter.listTargets(),
        }),
      },
    ],
    [
      "launch_browser",
      {
        definition: {
          name: "launch_browser",
          // unsafeArgs is only in the schema when enabled, so only name it
          // then.
          description: `Launch a debug-enabled browser, or reuse a reachable one unless ${
            server.config.enableUnsafeLaunchArgs
              ? "port, address, userDataDir, or unsafeArgs"
              : "port, address, or userDataDir"
          } is given; never a second browser on a profile in use (except from WSL). Prefer ensure_browser.`,
          inputSchema: launchBrowserInputSchema(
            server.config.browserFamily,
            server.config.enableUnsafeLaunchArgs,
          ),
        },
        handler: async (args) =>
          server.runExclusiveLaunch(async () => {
            const browserFamily = requestedBrowserFamily(
              server.config.browserFamily,
              args.browserFamily,
            );
            // A requested port, address, profile, or flags ask for a
            // specific browser, so only a plain launch may reuse the
            // running one.
            if (
              args.port === undefined &&
              args.address === undefined &&
              args.userDataDir === undefined &&
              args.unsafeArgs === undefined
            ) {
              const { status, available } =
                await server.probeBrowser(browserFamily);
              if (available) {
                const tab = shouldCreateBrowserTab(args)
                  ? await server.browserAdapter.createTab(args.url, {
                      browserFamily,
                    })
                  : null;
                return {
                  browserFamily,
                  launched: false,
                  reused: true,
                  status,
                  tab,
                };
              }
            }

            return server.launchUnlessPending(browserFamily, {
              config: server.config,
              browserFamily: args.browserFamily,
              url: args.url,
              port: args.port,
              address: args.address,
              userDataDir: args.userDataDir,
              unsafeArgs: args.unsafeArgs,
              waitMs: args.waitMs,
              skipDoctor: args.skipDoctor,
            });
          }),
      },
    ],
    [
      "ensure_browser",
      {
        definition: {
          name: "ensure_browser",
          description:
            "Reuse a reachable browser or launch one (with the MCP_BROWSER_USER_DATA_DIR profile when set), optionally opening url in a new tab. It never launches twice on one profile (except from WSL).",
          inputSchema: ensureBrowserInputSchema(
            server.config.browserFamily,
            server.config.enableUnsafeLaunchArgs,
          ),
        },
        handler: async (args) =>
          server.runExclusiveLaunch(() => server.ensureBrowser(args)),
      },
    ],
    [
      "list_sessions",
      {
        definition: {
          name: "list_sessions",
          description: "List attached sessions.",
          inputSchema: emptyObjectSchema(),
        },
        handler: async () => ({
          sessions: server.browserAdapter.listSessions(),
        }),
      },
    ],
    [
      "new_tab",
      {
        definition: {
          name: "new_tab",
          description:
            "Open a tab at url as the active tab. It does not attach: pass the returned targetId to attach_tab. For a tab already open, use attach_tab alone.",
          inputSchema: newTabInputSchema(server.config.browserFamily),
        },
        handler: async (args) =>
          server.browserAdapter.createTab(args.url, {
            browserFamily: args.browserFamily,
          }),
      },
    ],
    [
      "close_tab",
      {
        definition: {
          name: "close_tab",
          description:
            "Close a tab you are done with, for good, ending its sessions (listed in detachedSessions). To keep it open, detach_tab through more_tools. Closing the last tab may quit the browser.",
          inputSchema: {
            type: "object",
            properties: {
              targetId: {
                type: "string",
                description: "From list_tabs or new_tab.",
              },
            },
            required: ["targetId"],
            additionalProperties: false,
          },
        },
        handler: async (args) =>
          server.browserAdapter.closeTarget(args.targetId),
      },
    ],
    [
      "attach_tab",
      {
        definition: {
          name: "attach_tab",
          description:
            "Start here: attach to a tab by its url, or a targetId from list_tabs or new_tab. Returns the page's snapshot, one line per visible heading and control with a ref such as e12 (f1e3 inside an iframe), and buffers the tab's console and network events from now on. Later calls without sessionId act on the tab attached last.",
          inputSchema: {
            type: "object",
            properties: {
              targetId: {
                type: "string",
                description: "From list_tabs or new_tab.",
              },
              url: {
                type: "string",
                description:
                  "Instead of targetId: the tab whose URL is this, else the one whose URL contains it.",
              },
            },
            additionalProperties: false,
          },
        },
        handler: async (args) => attachTab(server, args),
      },
    ],
    [
      "detach_tab",
      {
        definition: {
          name: "detach_tab",
          description: "Detach a session; the tab stays open.",
          inputSchema: {
            type: "object",
            properties: {
              sessionId: { type: "string" },
            },
            required: ["sessionId"],
            additionalProperties: false,
          },
        },
        handler: async (args) =>
          server.browserAdapter.detachSession(args.sessionId),
      },
    ],
  ];
}

// Attaches by targetId, or by url: the tab whose URL equals it, else the one
// whose URL contains it. Several matches, or none, fail with the tabs to
// choose from, so the agent needs no list_tabs call to try again. The result
// carries the page's snapshot, so the agent can act without another call; a
// snapshot that fails leaves the attach in place and says why.
async function attachTab(server, { targetId, url }) {
  if ((targetId === undefined) === (url === undefined)) {
    throw new Error("attach_tab takes either targetId or url");
  }
  const session = await server.browserAdapter.attachToTarget(
    targetId ?? (await tabForUrl(server, url)),
  );
  // A session on a tab a watch opened for itself is never the default one,
  // so attaching to it leaves the default where it was.
  if (!server.watches?.ownsSession(session.sessionId, session.targetId)) {
    server.lastAttachedSessionId = session.sessionId;
  }
  await waitForTabDocument(server, session);
  const settled = await settleAfterAttach(server, session.sessionId);
  try {
    const snapshot = await server.browserAdapter.snapshotPage(
      session.sessionId,
      { limit: DEFAULT_SNAPSHOT_NODES, headings: true },
    );
    return {
      ...session,
      nodes: snapshot.nodes,
      ...(snapshot.more > 0 ? { nodesMore: snapshot.more } : {}),
      ...(settled?.settled === false ? { settled: false } : {}),
    };
  } catch (error) {
    return { ...session, snapshotError: error.message };
  }
}

const DOCUMENT_POLL_MS = 50;
// What a page state request can fail with while the document is replaced.
const DOCUMENT_REPLACED = /context|navigat|destroyed/i;

function withinMs(promise, ms) {
  let timer;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error("The page state did not arrive in time")),
      Math.max(0, ms),
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// A tab opened a moment ago can still show its first, blank document while
// its page loads. That load began before the attach, so the settle below
// cannot see it and would find the blank page quiet, and the snapshot would
// be empty. So first wait, for at most the navigation limit, until the
// document has left about:blank for the tab's URL and is past loading. Any
// error other than the document being replaced ends the wait; the snapshot
// that follows reports it.
async function waitForTabDocument(server, session) {
  const expectsPage =
    typeof session.url === "string" &&
    session.url !== "" &&
    session.url !== "about:blank";
  const deadline =
    Date.now() +
    (server.stepRunner?.changeTracker?.navigationMs ?? CHANGE_NAVIGATION_MS);
  for (;;) {
    let state = null;
    try {
      state = await withinMs(
        server.browserAdapter.getPageState(session.sessionId),
        deadline - Date.now(),
      );
    } catch (error) {
      if (!DOCUMENT_REPLACED.test(error?.message ?? "")) {
        return;
      }
    }
    const blank = expectsPage && state?.url === "about:blank";
    if (
      (state && !blank && state.readyState !== "loading") ||
      Date.now() >= deadline
    ) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, DOCUMENT_POLL_MS));
  }
}

// Waits for the page to settle before the snapshot, as a batch does before a
// step that reads the page: a page still loading or rendering is listed once
// its DOM has been quiet for a moment, for at most 2 s (10 s while it
// navigates). Work the page set going before the attach, such as a timer or
// a request already in flight, is not seen. Returns null when the page could
// not be watched.
async function settleAfterAttach(server, sessionId) {
  const runner = server.stepRunner;
  if (!runner?.changeTracker) {
    return null;
  }
  const context = { sessionId, settles: true };
  try {
    await runner.watchPage(context);
    const now = Date.now();
    context.settling = { endedAt: now, since: now };
    return await runner.settlePage(context);
  } catch {
    await runner.stopWatching(context).catch(() => {});
    return null;
  }
}

const MAX_LISTED_TABS = 10;

async function tabForUrl(server, url) {
  const tabs = (await server.browserAdapter.listTargets()).filter(
    (tab) =>
      (tab.type === undefined || tab.type === "page") &&
      typeof tab.url === "string",
  );
  const exact = tabs.filter((tab) => tab.url === url);
  const matches =
    exact.length > 0 ? exact : tabs.filter((tab) => tab.url.includes(url));
  if (matches.length === 1) {
    return matches[0].targetId;
  }
  const listed = (matches.length > 1 ? matches : tabs)
    .slice(0, MAX_LISTED_TABS)
    .map((tab) => `${tab.targetId} ${tab.url}`)
    .join("; ");
  throw new Error(
    matches.length > 1
      ? `${matches.length} tabs match ${url}; pass the targetId of one: ${listed}`
      : `No tab's URL contains ${url}. Open tabs: ${listed || "none"}`,
  );
}

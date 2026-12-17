import { ChangeTracker } from "./action-changes.mjs";
import { actionTools } from "./tools/action-tools.mjs";
import { browserTools } from "./tools/browser-tools.mjs";
import { inspectionTools } from "./tools/inspection-tools.mjs";
import { moreToolsTool } from "./tools/more-tools.mjs";
import { performanceTools } from "./tools/performance-tools.mjs";
import { stateTools } from "./tools/state-tools.mjs";
import { watchTools } from "./tools/watch-tools.mjs";
import { WatchRegistry } from "./watches.mjs";
import { appendFile } from "node:fs/promises";
import {
  LAUNCH_WAIT_MS,
  launchBrowser as launchLocalBrowser,
  launchesOnConfiguredEndpoint,
} from "./browser-launch-service.mjs";
import {
  requestedBrowserFamily,
  shouldCreateBrowserTab,
} from "./browser-requests.mjs";
import { assertPageUrlAllowed, isWebSocketUrl } from "./config.mjs";
import { MessageBuffer, encodeMessage } from "./json-rpc-stdio.mjs";
import { validateValue } from "./json-schema.mjs";
import { createLogger } from "./logger.mjs";
import { PACKAGE_NAME, PACKAGE_VERSION } from "./package-info.mjs";
import { StepRunner, runStepsTool, stepSchema } from "./run-steps.mjs";
import { TabTurns, withTurns } from "./tab-turns.mjs";
import { annotated } from "./tool-annotations.mjs";
import { TOOL_GROUPS } from "./tool-sets.mjs";
import { TabRunner, runTabsTool } from "./run-tabs.mjs";
import {
  asToolResult,
  summarizeElement,
  summarizeWaitedElement,
} from "./tool-results.mjs";

const SERVER_NAME = PACKAGE_NAME;

const SERVER_VERSION = PACKAGE_VERSION;

function formatChunkPreview(chunk, limit = 160) {
  const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  return buffer
    .subarray(0, limit)
    .toString("utf8")
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n");
}

function success(id, result) {
  return {
    jsonrpc: "2.0",
    id,
    result,
  };
}

function failure(id, code, message) {
  return {
    jsonrpc: "2.0",
    id,
    error: {
      code,
      message,
    },
  };
}

// The status of the browser that was asked for: in auto mode each family
// has its own, under the one that is returned.
function requestedStatus(status, configuredFamily, requestedFamily) {
  if (configuredFamily !== "auto" || !requestedFamily) {
    return status;
  }

  // Edge shares the Chromium adapter in auto mode.
  const adapterFamily =
    requestedFamily === "edge" ? "chromium" : requestedFamily;
  return status?.browsers?.[adapterFamily];
}

// The statuses, by family, of the browsers that are not to be asked
// again by the same call.
function heldStatuses(status) {
  return Object.fromEntries(
    Object.entries(status?.browsers ?? {}).filter(([, one]) => one?.noRetry),
  );
}

function isRequestedBrowserAvailable(
  status,
  configuredFamily,
  requestedFamily,
) {
  return Boolean(
    requestedStatus(status, configuredFamily, requestedFamily)?.available,
  );
}

const STATUS_PROBE_ATTEMPTS = 3;

const LAUNCH_GRACE_MS = 30_000;

const INSTRUCTIONS =
  "Start with attach_tab. To act, prefer run_steps: send the actions you already know, such as every field of a form, in one call.";

// The definition clients see: additionalProperties: false tells a model
// nothing it acts on, so it is left out of what every turn pays for, and
// sessionId is not required, since a call without it uses the default
// session (see defaultSessionId). Calls are still validated against the full
// schema once the default is filled in.
function advertisedDefinition(definition) {
  const strip = (value) => {
    if (Array.isArray(value)) {
      return value.map(strip);
    }
    if (!value || typeof value !== "object") {
      return value;
    }
    return Object.fromEntries(
      Object.entries(value)
        .filter(
          ([key, item]) => !(key === "additionalProperties" && item === false),
        )
        .map(([key, item]) => [key, strip(item)]),
    );
  };
  const advertised = strip(definition);
  const required = advertised.inputSchema?.required;
  if (required?.includes("sessionId")) {
    const rest = required.filter((name) => name !== "sessionId");
    advertised.inputSchema = { ...advertised.inputSchema, required: rest };
    if (rest.length === 0) {
      delete advertised.inputSchema.required;
    }
  }
  return advertised;
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export class McpBrowserDevToolsServer {
  constructor({
    config,
    browserAdapter,
    launchBrowser = launchLocalBrowser,
    spawnFfmpeg,
    statusProbeRetryMs = 500,
    input = process.stdin,
    output = process.stdout,
    errorOutput = process.stderr,
    logger = createLogger({
      level: config.logLevel,
      output: errorOutput,
      name: SERVER_NAME,
    }),
    onInputClosed = null,
  }) {
    this.onInputClosed = onInputClosed;
    // The tool calls being answered, by request id, each with the
    // controller that stops it.
    this.inflight = new Map();
    this.inputClosed = false;
    this.config = config;
    // How record_video starts ffmpeg: Node's spawn, unless a test stands
    // in for it.
    this.spawnFfmpeg = spawnFfmpeg;
    // Who has a tab's turn: the tools reach the browser through an
    // adapter that brings each call to the tabs it names, and a watch that
    // acts on a tab the caller attached acts only between such calls.
    this.turns = new TabTurns();
    this.directBrowserAdapter = browserAdapter;
    this.browserAdapter = withTurns(browserAdapter, this.turns);
    this.launchBrowser = launchBrowser;
    this.statusProbeRetryMs = statusProbeRetryMs;
    this.launchQueue = Promise.resolve();
    this.unconfirmedLaunches = new Map();
    this.input = input;
    this.output = output;
    this.errorOutput = errorOutput;
    this.logger = logger;
    this.messageBuffer = new MessageBuffer();
    this.tools = this.createTools();
  }

  // Runs launch decisions one at a time, so parallel tool calls see the browser
  // the first call started instead of each launching their own.
  runExclusiveLaunch(task) {
    const run = this.launchQueue.then(task, task);
    this.launchQueue = run.catch(() => {});
    return run;
  }

  // A busy browser can miss a single status check, and treating that as "not
  // running" would launch a second browser, so retry before giving up.
  // settled: what a browser that must not be asked twice said, by
  // family. With two browsers set, the other one's probes do not ask it
  // again, in this probe or in the one after a launch.
  async probeBrowser(browserFamily, settled = {}) {
    let status = null;
    for (let attempt = 0; attempt < STATUS_PROBE_ATTEMPTS; attempt += 1) {
      if (attempt > 0) {
        await sleep(this.statusProbeRetryMs);
      }

      status = await this.browserAdapter.getBrowserStatus({ settled });
      if (
        isRequestedBrowserAvailable(
          status,
          this.config.browserFamily,
          browserFamily,
        )
      ) {
        this.unconfirmedLaunches.delete(
          browserFamily ?? this.config.browserFamily,
        );
        return { status, available: true, settled };
      }
      // A browser reached by its own WebSocket that did not take the
      // connection: it was waited for, or its person may have refused
      // it, and asking again would have Chrome ask them again. Not a
      // check that a busy browser missed.
      if (
        requestedStatus(status, this.config.browserFamily, browserFamily)
          ?.noRetry
      ) {
        break;
      }
      settled = heldStatuses(status);
    }

    return { status, available: false, settled: heldStatuses(status) };
  }

  // A browser can take a while to expose its endpoint after launch. Launching
  // again in that window would start a second browser, so refuse until the
  // first one answers or the grace period passes.
  async launchUnlessPending(browserFamily, options) {
    const key = browserFamily ?? this.config.browserFamily;
    const launchedAt = this.unconfirmedLaunches.get(key);
    if (launchedAt !== undefined && Date.now() - launchedAt < LAUNCH_GRACE_MS) {
      const seconds = Math.round((Date.now() - launchedAt) / 1000);
      throw new Error(
        `A ${key} browser launched ${seconds}s ago has not exposed its debugging endpoint yet, so another one was not launched. Wait a few seconds and call ensure_browser again.`,
      );
    }

    const launch = await this.launchBrowser(options);
    const confirmed =
      launch?.launched === false ||
      launch?.doctorReport?.browserStatus?.available === true;
    if (confirmed) {
      this.unconfirmedLaunches.delete(key);
    } else {
      this.unconfirmedLaunches.set(key, Date.now());
    }
    return launch;
  }

  async ensureBrowser(args) {
    const browserFamily = requestedBrowserFamily(
      this.config.browserFamily,
      args.browserFamily,
    );
    const opensTab = shouldCreateBrowserTab(args);
    // When the page is opened below, in a tab of its own, the browser is
    // started on a blank page: given to the launch as well, the page loaded
    // twice, in two tabs, and a URL on the command line is read more
    // loosely than one opened over the debugging connection. Only when the
    // tab can be counted on, though: a launch that is not waited for, or
    // for less than the usual time, or on a port or address the server is
    // not set to, keeps the URL, so that the page opens though the browser
    // may not be reached afterwards. Such a launch is then the only one to
    // open the page.
    const onServerEndpoint = launchesOnConfiguredEndpoint(
      this.config,
      browserFamily,
      args,
    );
    const waitedFor =
      args.skipDoctor !== true &&
      (args.waitMs === undefined || args.waitMs >= LAUNCH_WAIT_MS);
    const opensOnBlank = opensTab && waitedFor && onServerEndpoint;
    const {
      status: currentStatus,
      available,
      settled,
    } = await this.probeBrowser(browserFamily);
    let launch = null;
    let status = currentStatus;

    if (!available) {
      // Where the server is set to one browser's own WebSocket, a browser
      // started here would be another one, which the server does not
      // reach: none is started.
      const oneBrowser =
        browserFamily !== "firefox" && isWebSocketUrl(this.config.cdpBaseUrl);
      if (args.launchIfMissing === false || oneBrowser) {
        return {
          browserFamily,
          available: false,
          launched: false,
          status,
          tab: null,
          ...(oneBrowser && args.launchIfMissing !== false
            ? {
                note: "CDP_BASE_URL is the address of one browser's WebSocket, and a browser started here would not be that one: none was started",
              }
            : {}),
        };
      }

      // The launch checks the URL it is given. Started on a blank page it
      // is given none, so the page is checked here: one that may not be
      // opened is refused before a browser is launched for it.
      if (opensOnBlank && typeof args.url === "string") {
        assertPageUrlAllowed(args.url.trim(), this.config);
      }
      launch = await this.launchUnlessPending(browserFamily, {
        config: this.config,
        browserFamily,
        url: opensOnBlank ? undefined : args.url,
        port: args.port,
        address: args.address,
        userDataDir: args.userDataDir,
        unsafeArgs: args.unsafeArgs,
        waitMs: args.waitMs,
        skipDoctor: args.skipDoctor,
      });
      ({ status } = await this.probeBrowser(browserFamily, settled));
    }

    let tab = null;
    let note;
    if (opensTab && launch && !opensOnBlank && launch.launched !== false) {
      // The browser was started on the page. Opening it here as well
      // would load it twice, which matters for a URL that acts or carries
      // a token that works once. Which of the browser's tabs the launch
      // opened cannot be told for sure: one that was restored may be on
      // the same address, and the page may have sent its own elsewhere.
      note = onServerEndpoint
        ? `The launch was given the url and opens it; the browser was not waited for (skipDoctor, or a waitMs under ${LAUNCH_WAIT_MS}), so its tab is not known yet. Find it with list_tabs; opening the url again would load the page twice.`
        : `The launch was given the url and opens it, at ${launch.endpoint ?? "the port and address it was given"}, which is not the endpoint this server is set to: its tabs are listed here only if the server reaches that endpoint. Opening the url again would load the page twice.`;
    } else if (opensTab) {
      try {
        tab = await this.browserAdapter.createTab(args.url, {
          browserFamily,
        });
      } catch (error) {
        if (!(launch && opensOnBlank)) {
          throw error;
        }
        // The browser was started on a blank page and the page was to
        // follow. Not tried again here: a tab that was made before the
        // failure would be made twice, and whether one was made is not
        // known, since the answer may be what was lost. The caller looks
        // before it asks again.
        throw new Error(
          `the browser was launched but opening the page in it failed (${error.message}). The page may have opened all the same: look with list_tabs, and call ensure_browser again only if it has not`,
          { cause: error },
        );
      }
    }

    return {
      browserFamily,
      available: isRequestedBrowserAvailable(
        status,
        this.config.browserFamily,
        browserFamily,
      ),
      launched: Boolean(launch) && launch.launched !== false,
      launch,
      status,
      tab,
      ...(note ? { note } : {}),
    };
  }

  createTools() {
    this.changeTracker = new ChangeTracker(this.browserAdapter);
    this.watches = new WatchRegistry({
      // Not the adapter the tools are given: a watch's readings are not
      // calls on its tab.
      browserAdapter: this.directBrowserAdapter,
      getTools: () => this.stepToolMap,
      allowReactions: this.config.enableWatchReactions === true,
      allowAttachedReactions: this.config.enableAttachedWatchReactions === true,
      turns: this.turns,
    });
    // config.tools is the set listed to clients (null for all). The others
    // stay reachable through more_tools and as run_steps and run_tabs
    // steps, which can use every session tool.
    const enabled = this.config.tools;
    // Tools that act on an element or wait for one describe it in one
    // line; inspect_element returns the full description.
    const all = [
      ...browserTools(this),
      ...stateTools(this),
      ...actionTools(this),
      ...inspectionTools(this),
      ...performanceTools(this),
      ...watchTools(this),
    ]
      .map(([name, tool]) => [
        name,
        name === "inspect_element"
          ? tool
          : {
              ...tool,
              handler: async (...args) =>
                (name === "wait_for"
                  ? summarizeWaitedElement
                  : summarizeElement)(await tool.handler(...args)),
            },
      ])
      .map((entry) => annotated(entry, this.config));
    const tools = all.filter(([name]) => !enabled || enabled.has(name));
    const hidden = new Map(
      all.filter(([name]) => enabled && !enabled.has(name)),
    );
    this.stepToolMap = new Map(all);

    const stepTools = all
      .filter(([, tool]) =>
        tool.definition.inputSchema.required?.includes("sessionId"),
      )
      .map(([name]) => name);
    this.stepRunner = new StepRunner({
      getTools: () => this.stepToolMap,
      browserAdapter: this.browserAdapter,
      changeTracker: this.changeTracker,
      stepSchema: stepSchema(stepTools),
      conditionOptions: { expression: this.config.enableEvaluate },
    });
    tools.push(annotated(runStepsTool(this.stepRunner), this.config));
    this.tabRunner = new TabRunner({
      stepRunner: this.stepRunner,
      browserAdapter: this.browserAdapter,
    });
    tools.push(
      annotated(
        runTabsTool(this.tabRunner, stepTools, this.config.browserFamily),
        this.config,
      ),
    );
    if (hidden.size > 0) {
      tools.push(
        annotated(
          moreToolsTool(hidden, advertisedDefinition, (schema, args) =>
            this.withDefaultSession(schema, args),
          ),
          this.config,
        ),
      );
    }

    return new Map(tools);
  }

  start() {
    let sawInput = false;

    this.input.on("data", (chunk) => {
      sawInput = true;
      if (this.config.debugStdio) {
        this.logger.log(
          "debug",
          `stdin chunk bytes=${chunk.length} preview="${formatChunkPreview(chunk)}"`,
          { force: true },
        );
      }

      let messages;
      try {
        messages = this.messageBuffer.push(chunk);
      } catch (error) {
        this.logger.error(`failed to parse incoming message: ${error.message}`);
        return;
      }

      for (const message of messages) {
        void this.dispatch(message);
      }
    });

    // The client is the other end of stdin. When it closes, nobody is left
    // to answer: stop what is running and let the app shut down. Without
    // this the open browser connections kept the process alive.
    for (const event of ["end", "close"]) {
      this.input.on(event, () => {
        if (this.config.debugStdio) {
          this.logger.log("debug", `stdin ${event} after_input=${sawInput}`, {
            force: true,
          });
        }
        this.handleInputClosed();
      });
    }

    if (typeof this.input.resume === "function") {
      this.input.resume();
    }

    this.logger.info(
      `listening on stdio for MCP messages; browser=${this.config.browserFamily}`,
    );
  }

  handleInputClosed() {
    if (this.inputClosed) {
      return;
    }
    this.inputClosed = true;
    // Nobody is left to pull: the watches end with the client.
    void this.watches?.closeAll();
    for (const controller of this.inflight.values()) {
      controller.abort(new Error("the client disconnected"));
    }
    this.onInputClosed?.();
  }

  // A tool call gets a controller before it starts, so that a cancel notice
  // for it, or the client going away, can stop it. A stopped call is not
  // answered.
  async dispatch(message) {
    const tracked =
      message?.method === "tools/call" && message.id !== undefined;
    const controller = tracked ? new AbortController() : null;
    if (tracked) {
      this.inflight.set(message.id, controller);
    }
    let response;
    try {
      response = await this.handleRequest(message, {
        signal: controller?.signal,
      });
    } finally {
      if (tracked && this.inflight.get(message.id) === controller) {
        this.inflight.delete(message.id);
      }
    }
    if (!response || controller?.signal.aborted) {
      return;
    }

    this.output.write(
      encodeMessage(
        response,
        this.messageBuffer.transportMode ?? "content-length",
      ),
    );
  }

  async handleRequest(message, options = {}) {
    const id = message?.id ?? null;

    if (message?.jsonrpc !== "2.0") {
      return failure(id, -32600, "Invalid Request");
    }

    try {
      switch (message.method) {
        case "initialize":
          return success(id, {
            protocolVersion: this.config.protocolVersion,
            capabilities: {
              tools: {},
            },
            serverInfo: {
              name: SERVER_NAME,
              version: SERVER_VERSION,
            },
            // One sentence: the rest of the guidance is in the tool
            // descriptions. The Codex CLI appends a server's instructions to
            // every one of its tools when the model lists them, so GPT
            // models pay for 24 copies; Claude Code gives them more weight
            // than a description, and without this one agents batched less.
            instructions: INSTRUCTIONS,
          });
        case "notifications/initialized":
          return null;
        case "notifications/cancelled":
          this.inflight
            .get(message.params?.requestId)
            ?.abort(new Error("the call was cancelled"));
          return null;
        case "ping":
          return success(id, {});
        case "tools/list":
          return success(id, {
            tools: Array.from(this.tools.values(), (tool) =>
              advertisedDefinition(tool.definition),
            ),
          });
        case "tools/call":
          return success(id, await this.callTool(message.params, options));
        default:
          if (message.id === undefined) {
            return null;
          }
          return failure(id, -32601, `Method not found: ${message.method}`);
      }
    } catch (error) {
      return failure(id, -32000, error.message);
    }
  }

  // A tool that needs a session and got none uses the tab attached last,
  // while it is still attached, else the only attached tab. Leaving the id
  // out saves the model writing it into every call.
  withDefaultSession(schema, args) {
    // Arguments that are not an object are left for validation to reject.
    if (
      !args ||
      typeof args !== "object" ||
      Array.isArray(args) ||
      args.sessionId !== undefined ||
      !schema?.required?.includes("sessionId")
    ) {
      return args;
    }
    return { ...args, sessionId: this.defaultSessionId() };
  }

  defaultSessionId() {
    // A tab a watch opened for itself is never the one a tool lands on by
    // default.
    const sessions = this.browserAdapter
      .listSessions()
      .filter(
        (session) =>
          !this.watches?.ownsSession(session.sessionId, session.targetId),
      );
    if (
      this.lastAttachedSessionId &&
      sessions.some(
        (session) => session.sessionId === this.lastAttachedSessionId,
      )
    ) {
      return this.lastAttachedSessionId;
    }
    if (sessions.length === 1) {
      return sessions[0].sessionId;
    }
    throw new Error(
      sessions.length === 0
        ? "No tab is attached: call attach_tab first"
        : `${sessions.length} tabs are attached and the one attached last is gone; pass the sessionId of one: ${sessions.map((session) => session.sessionId).join(", ")}`,
    );
  }

  async callTool(params = {}, { signal } = {}) {
    const startedAt = Date.now();
    let response = null;
    try {
      const tool = this.tools.get(params.name);
      if (!tool) {
        const group = Object.entries(TOOL_GROUPS).find(([, names]) =>
          names.includes(params.name),
        )?.[0];
        throw new Error(
          params.name === "evaluate_js" && !this.config.enableEvaluate
            ? "evaluate_js is turned off by MCP_BROWSER_ENABLE_EVAL=0"
            : group
              ? `${params.name} is not listed directly; call it through more_tools ({"name":"${params.name}","arguments":{...}}) or as a run_steps step, or list it with MCP_BROWSER_TOOLS=${group}`
              : `Unknown tool: ${params.name}`,
        );
      }

      const args = this.withDefaultSession(
        tool.definition.inputSchema,
        params.arguments ?? {},
      );
      validateValue("arguments", args, tool.definition.inputSchema);
      tool.validate?.(args);
      // The call is on every tab it asks something of, until its work has
      // ended: a watch that acts on such a tab waits for it.
      const result = await this.turns.runCall(
        () => tool.handler(args, { signal }),
        { signal },
      );
      response = (tool.formatResult ?? asToolResult)(result, args);
      return response;
    } finally {
      await this.logTiming(params.name, startedAt, response);
    }
  }

  // Appends one JSON line per tool call when MCP_BROWSER_TIMING_LOG is set.
  // responseChars and images approximate what the call costs the client.
  async logTiming(name, startedAt, response) {
    if (!this.config.timingLogFile) {
      return;
    }

    const content = response?.content ?? [];
    const entry = {
      ts: new Date(startedAt).toISOString(),
      tool: name ?? null,
      ms: Date.now() - startedAt,
      ok: response !== null,
      responseChars: content
        .filter((block) => block.type === "text")
        .reduce((total, block) => total + block.text.length, 0),
      images: content.filter((block) => block.type === "image").length,
    };
    // ok is whether the call returned; a batch that stopped at a failing
    // step still returns, so its own outcome is logged as stepsOk.
    if (name === "run_steps" && response?.structuredContent) {
      entry.steps = response.structuredContent.ranSteps;
      entry.stepsOk = response.structuredContent.ok;
    }

    try {
      await appendFile(
        this.config.timingLogFile,
        `${JSON.stringify(entry)}\n`,
        {
          mode: 0o600,
        },
      );
    } catch (error) {
      this.logger.error(`failed to write timing log: ${error.message}`);
    }
  }
}

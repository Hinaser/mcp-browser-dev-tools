import { ChangeTracker } from "./action-changes.mjs";
import { actionTools } from "./tools/action-tools.mjs";
import { browserTools } from "./tools/browser-tools.mjs";
import { inspectionTools } from "./tools/inspection-tools.mjs";
import { moreToolsTool } from "./tools/more-tools.mjs";
import { performanceTools } from "./tools/performance-tools.mjs";
import { stateTools } from "./tools/state-tools.mjs";
import { appendFile } from "node:fs/promises";
import { launchBrowser as launchLocalBrowser } from "./browser-launch-service.mjs";
import {
  requestedBrowserFamily,
  shouldCreateBrowserTab,
} from "./browser-requests.mjs";
import { MessageBuffer, encodeMessage } from "./json-rpc-stdio.mjs";
import { validateValue } from "./json-schema.mjs";
import { createLogger } from "./logger.mjs";
import { PACKAGE_NAME, PACKAGE_VERSION } from "./package-info.mjs";
import { StepRunner, runStepsTool, stepSchema } from "./run-steps.mjs";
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

function isRequestedBrowserAvailable(
  status,
  configuredFamily,
  requestedFamily,
) {
  if (configuredFamily !== "auto" || !requestedFamily) {
    return Boolean(status?.available);
  }

  // Edge shares the Chromium adapter in auto mode.
  const adapterFamily =
    requestedFamily === "edge" ? "chromium" : requestedFamily;
  return Boolean(status?.browsers?.[adapterFamily]?.available);
}

const STATUS_PROBE_ATTEMPTS = 3;

const LAUNCH_GRACE_MS = 30_000;

// The definition clients see: additionalProperties: false tells a model
// nothing it acts on, so it is left out of what every turn pays for. Calls
// are still validated against the full schema.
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
  return strip(definition);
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
    statusProbeRetryMs = 500,
    input = process.stdin,
    output = process.stdout,
    errorOutput = process.stderr,
    logger = createLogger({
      level: config.logLevel,
      output: errorOutput,
      name: SERVER_NAME,
    }),
  }) {
    this.config = config;
    this.browserAdapter = browserAdapter;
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
  async probeBrowser(browserFamily) {
    let status = null;
    for (let attempt = 0; attempt < STATUS_PROBE_ATTEMPTS; attempt += 1) {
      if (attempt > 0) {
        await sleep(this.statusProbeRetryMs);
      }

      status = await this.browserAdapter.getBrowserStatus();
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
        return { status, available: true };
      }
    }

    return { status, available: false };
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
    const { status: currentStatus, available } =
      await this.probeBrowser(browserFamily);
    let launch = null;
    let status = currentStatus;

    if (!available) {
      if (args.launchIfMissing === false) {
        return {
          browserFamily,
          available: false,
          launched: false,
          status,
          tab: null,
        };
      }

      launch = await this.launchUnlessPending(browserFamily, {
        config: this.config,
        browserFamily,
        url: args.url,
        port: args.port,
        address: args.address,
        userDataDir: args.userDataDir,
        unsafeArgs: args.unsafeArgs,
        waitMs: args.waitMs,
        skipDoctor: args.skipDoctor,
      });
      ({ status } = await this.probeBrowser(browserFamily));
    }

    let tab = null;
    if (shouldCreateBrowserTab(args)) {
      tab = await this.browserAdapter.createTab(args.url, {
        browserFamily,
      });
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
    };
  }

  createTools() {
    this.changeTracker = new ChangeTracker(this.browserAdapter);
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
    ].map(([name, tool]) => [
      name,
      name === "inspect_element"
        ? tool
        : {
            ...tool,
            handler: async (...args) =>
              (name === "wait_for" ? summarizeWaitedElement : summarizeElement)(
                await tool.handler(...args),
              ),
          },
    ]);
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
    tools.push(runStepsTool(this.stepRunner));
    this.tabRunner = new TabRunner({
      stepRunner: this.stepRunner,
      browserAdapter: this.browserAdapter,
    });
    tools.push(
      runTabsTool(this.tabRunner, stepTools, this.config.browserFamily),
    );
    if (hidden.size > 0) {
      tools.push(moreToolsTool(hidden, advertisedDefinition));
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

    if (this.config.debugStdio) {
      this.input.on("end", () => {
        this.logger.log("debug", `stdin ended after_input=${sawInput}`, {
          force: true,
        });
      });

      this.input.on("close", () => {
        this.logger.log("debug", `stdin closed after_input=${sawInput}`, {
          force: true,
        });
      });
    }

    if (typeof this.input.resume === "function") {
      this.input.resume();
    }

    this.logger.info(
      `listening on stdio for MCP messages; browser=${this.config.browserFamily}`,
    );
  }

  async dispatch(message) {
    const response = await this.handleRequest(message);
    if (!response) {
      return;
    }

    this.output.write(
      encodeMessage(
        response,
        this.messageBuffer.transportMode ?? "content-length",
      ),
    );
  }

  async handleRequest(message) {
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
            instructions: `Browser tools for Chromium (CDP) and Firefox (BiDi). Start with attach_tab, by the tab's url or a targetId from list_tabs or new_tab: it returns the sessionId other tools take and the page's snapshot, one line per visible heading and control (iframes too) with a ref such as e12 or f1e3. get_snapshot reads the page again, far cheaper than a screenshot. To act, prefer run_steps: send the actions you already know, such as every field of a form, in one call: {"sessionId":"<id>","steps":[{"tool":"type","arguments":{"selector":"ref=e3","text":"Ada"}},{"tool":"click","arguments":{"selector":"ref=e4"}}]}. Actions return what changed once the page settles (controls, new text such as a toast, URL, console errors, a new page's snapshot); that is usually the check, so add wait_for only for something later. Read several pages at once with run_tabs and read_text. Locators: ref=e12, until the page navigates; CSS, the first match; text=Foo and name=Foo, the first visible element whose text, or accessible name, equals, else contains, Foo (a label finds its control); role=button[name="Save"], by role and accessible name; a >> b, b inside a; has-text=Foo filters: tr >> has-text=Ada >> text=Delete. Case-sensitive; only refs reach into iframes. more_tools lists and calls the other tools (drag, cookies, request mocking, HAR, performance); they also work as run_steps steps.`,
          });
        case "notifications/initialized":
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
          return success(id, await this.callTool(message.params));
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

  async callTool(params = {}) {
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

      const args = params.arguments ?? {};
      validateValue("arguments", args, tool.definition.inputSchema);
      tool.validate?.(args);
      const result = await tool.handler(args);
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
      await appendFile(this.config.timingLogFile, `${JSON.stringify(entry)}\n`);
    } catch (error) {
      this.logger.error(`failed to write timing log: ${error.message}`);
    }
  }
}

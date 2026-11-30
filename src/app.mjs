import { createBrowserAdapter } from "./browser-adapter.mjs";
import { loadConfig } from "./config.mjs";
import { createLogger } from "./logger.mjs";
import { McpBrowserDevToolsServer } from "./mcp-server.mjs";
import { PACKAGE_NAME } from "./package-info.mjs";

// A fatal error is logged at every level, and an error message can quote a
// selector, URL, typed text, or page content, so only the error's type, code,
// and stack frames are kept.
export function describeFatalError(value) {
  if (!(value instanceof Error)) {
    return `non-Error value (${typeof value})`;
  }

  const code = value.code === undefined ? "" : ` [${value.code}]`;
  return [`${value.name}${code}`, ...stackFrames(value)].join("\n");
}

// The stack starts with "name: message", and the message can span lines that
// look like frames, so the frames are what follows that header. A stack that
// does not start with it gives none.
function stackFrames(error) {
  const stack = typeof error.stack === "string" ? error.stack : "";
  const message = String(error.message ?? "");
  const header =
    message === "" ? String(error.name) : `${error.name}: ${message}`;
  if (!stack.startsWith(`${header}\n`)) {
    return [];
  }

  return stack
    .slice(header.length + 1)
    .split("\n")
    .filter((line) => /^\s+at /.test(line));
}

export function createBrowserDevToolsApp({
  env = process.env,
  input = process.stdin,
  output = process.stdout,
  errorOutput = process.stderr,
  extraCloseHandlers = [],
} = {}) {
  const config = loadConfig(env);
  const logger = createLogger({
    level: config.logLevel,
    output: errorOutput,
    name: PACKAGE_NAME,
    filePath: config.logFile,
  });
  const browserAdapter = createBrowserAdapter(config);
  const server = new McpBrowserDevToolsServer({
    config,
    browserAdapter,
    input,
    output,
    errorOutput,
    logger,
    onInputClosed: () => closeAndExit("stdin closed", 0),
  });

  let closing = false;

  async function close(signal = "shutdown") {
    if (closing) {
      return;
    }

    closing = true;
    logger.info(`shutting down after ${signal}`);
    let firstError = null;

    try {
      // The tabs watches opened are closed while the browser still
      // listens.
      await server.watches?.closeAll();
      await browserAdapter.closeAll();
    } catch (error) {
      firstError = error;
    }

    for (const handler of extraCloseHandlers) {
      try {
        await handler(signal);
      } catch (error) {
        if (!firstError) {
          firstError = error;
        }
      }
    }

    if (firstError) {
      throw firstError;
    }
  }

  function start() {
    server.start();
  }

  let exitCode = null;

  // Closes once and exits with the highest code asked for meanwhile.
  function closeAndExit(signal, code) {
    const first = exitCode == null;
    exitCode = Math.max(exitCode ?? 0, code);
    if (first) {
      void close(signal).finally(() => process.exit(exitCode));
    }
  }

  let fatal = false;

  function handleFatal(signal, message) {
    // Only the first one is logged: a fatal error raised by the logging
    // itself would otherwise come back here forever.
    if (fatal) {
      return;
    }

    fatal = true;
    logger.error(message, { force: true });
    closeAndExit(signal, 1);
  }

  function handleStreamError(name, stream, error) {
    if (stream === errorOutput) {
      logger.disableOutput();
    }
    logger.info(
      `${name} failed: ${error?.code ?? (error instanceof Error ? error.name : typeof error)}`,
    );
    // EPIPE means the client closed its end, and without stdout the server
    // cannot answer it anyway.
    if (stream === output || error?.code === "EPIPE") {
      closeAndExit(`${name} error`, 0);
    }
  }

  function installSignalHandlers() {
    process.on("SIGINT", () => {
      closeAndExit("SIGINT", 0);
    });

    process.on("SIGTERM", () => {
      closeAndExit("SIGTERM", 0);
    });

    // Without a listener, a failed write to a closed pipe becomes an
    // uncaught exception.
    output.on?.("error", (error) => handleStreamError("stdout", output, error));
    errorOutput.on?.("error", (error) =>
      handleStreamError("stderr", errorOutput, error),
    );

    process.on("uncaughtException", (error) => {
      handleFatal(
        "uncaughtException",
        `uncaught exception: ${describeFatalError(error)}`,
      );
    });

    process.on("unhandledRejection", (reason) => {
      handleFatal(
        "unhandledRejection",
        `unhandled rejection: ${describeFatalError(reason)}`,
      );
    });

    process.on("exit", (code) => {
      if (code !== 0) {
        logger.error(`process exiting with code ${code}`, { force: true });
      }
    });
  }

  return {
    config,
    logger,
    browserAdapter,
    server,
    start,
    close,
    installSignalHandlers,
  };
}

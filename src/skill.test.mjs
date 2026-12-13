import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { loadConfig } from "./config.mjs";
import { McpBrowserDevToolsServer } from "./mcp-server.mjs";
import { callTool, createFakeManager } from "./mcp-test-support.mjs";
import { readWatchPlan } from "./watch-command.mjs";
import { readOn, readTriggerPrograms } from "./watch-exec.mjs";
import { WatchRegistry } from "./watches.mjs";

// The agent skill in skills/browser-watch teaches the watcher by example.
// An example the server would refuse teaches the wrong thing, so every
// JSON example in it is given to the server's own checks.

const SKILL = fileURLToPath(
  new URL("../skills/browser-watch/", import.meta.url),
);
const FILES = [
  "SKILL.md",
  "references/triggers.md",
  "references/watch-command.md",
];

// A file of the skill, with the line ends of any checkout.
async function skillFile(file) {
  return (await readFile(path.join(SKILL, file), "utf8")).replaceAll(
    "\r\n",
    "\n",
  );
}

// The fenced json blocks of a file, each parsed; a fragment such as
// `"on": { ... }` is read as the object it is a part of.
async function examples(file) {
  const text = await skillFile(file);
  return [...text.matchAll(/```json\n([\s\S]*?)```/g)].map(([, source]) => {
    const trimmed = source.trim();
    try {
      return JSON.parse(trimmed.startsWith("{") ? trimmed : `{${trimmed}}`);
    } catch (error) {
      throw new Error(`${file}: an example is not JSON:\n${trimmed}`, {
        cause: error,
      });
    }
  });
}

test("the skill has a name, a description, and the files it points to", async () => {
  const text = await skillFile("SKILL.md");
  const front = /^---\n([\s\S]*?)\n---\n/.exec(text);
  assert.ok(front, "SKILL.md starts with its front matter");
  const name = /^name: (.+)$/m.exec(front[1])?.[1];
  const description = /^description: (.+)$/m.exec(front[1])?.[1] ?? "";
  // The name is the folder's.
  assert.equal(name, "browser-watch");
  assert.ok(description.length > 100 && description.length <= 1024);
  for (const file of FILES) {
    for (const [, link] of (await skillFile(file)).matchAll(
      /\]\(([^)#]+\.md)(?:#[^)]*)?\)/g,
    )) {
      assert.ok(
        existsSync(path.resolve(SKILL, path.dirname(file), link)),
        `${file} links to ${link}`,
      );
    }
  }
});

test("every example in the skill is one the server accepts", async (t) => {
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({
      MCP_BROWSER_TOOLS: "all",
      MCP_BROWSER_FAMILY: "chromium",
    }),
    browserAdapter: createFakeManager(),
  });
  // The watch tool is called as a client calls it, so that everything it
  // refuses is refused here: the schema, a call that both arms and pulls,
  // a browser named on a server with one. Only the last step is left
  // out, which needs a tab: the definition is prepared, and nothing is
  // armed.
  const watchCalls = { arm: 0, pull: 0 };
  server.watches.arm = async (args) => {
    server.watches.prepare(args, args.sessionId);
    watchCalls.arm += 1;
    return { armed: true };
  };
  server.watches.pull = async () => {
    watchCalls.pull += 1;
    return { timedOut: true };
  };
  const call = async (tool, args, said) => {
    const response = await callTool(server, tool, args);
    assert.equal(
      response.error,
      undefined,
      `${said}: ${response.error?.message}`,
    );
  };
  // A watch file's triggers, prepared as the command prepares them.
  const prepareFile = (plan) =>
    new WatchRegistry({
      browserAdapter: createFakeManager(),
      getTools: () => server.stepToolMap,
      allowReactions: plan.acting,
    }).prepare(plan.arm, undefined);
  // A program's path is the system's own kind (an .exe on a drive, on
  // Windows), and the skill's examples are written for the other
  // systems: they are read as one of those reads them.
  const readPrograms = (on) => readOn(on, { platform: "linux" });

  const directory = await mkdtemp(path.join(tmpdir(), "skill-examples-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const checked = { batch: 0, file: 0, trigger: 0, on: 0 };
  const readFileExample = async (example) => {
    const watchFile = path.join(
      directory,
      `watch-${checked.file + checked.on}.json`,
    );
    await writeFile(watchFile, JSON.stringify(example));
    // A dry run needs no permission for what the file would do.
    const plan = await readWatchPlan([watchFile], { "dry-run": true });
    prepareFile(plan);
    return plan;
  };

  for (const file of FILES) {
    for (const example of await examples(file)) {
      const said = `${file}: ${JSON.stringify(example).slice(0, 80)}`;
      const has = (field) => Object.hasOwn(example, field);
      if (has("steps") && has("handlers")) {
        // A run_steps call: run against a fake tab, where a field the
        // server does not take is refused before anything else.
        await call("run_steps", { sessionId: "session-1", ...example }, said);
        checked.batch += 1;
      } else if (has("tab") || has("since")) {
        // The watch tool, arming or pulling.
        await call("watch", example, said);
      } else if (has("url") && has("triggers")) {
        // A watch file, as the command reads it.
        const { on, ...rest } = example;
        await readFileExample(rest);
        if (on !== undefined) {
          readPrograms(on);
        }
        checked.file += 1;
      } else if (has("on") && has("name") && has("items")) {
        // A trigger with a program of its own, which the command alone
        // reads: its on and its patterns are checked as the command
        // checks them, and what is left is a trigger the server takes.
        const { triggers, actions } = readTriggerPrograms([example], {
          platform: "linux",
        });
        assert.deepEqual(Object.keys(actions), [example.name], said);
        await call(
          "watch",
          { name: "example", tab: "attached", triggers },
          said,
        );
        checked.trigger += 1;
      } else if (has("on")) {
        // The part of a watch file that names programs.
        const { on, ...rest } = example;
        assert.deepEqual(rest, {}, said);
        assert.deepEqual(Object.keys(readPrograms(on)), Object.keys(on), said);
        checked.on += 1;
      } else if (has("name") && has("items")) {
        // A trigger by itself.
        await call(
          "watch",
          { name: "example", tab: "attached", triggers: [example] },
          said,
        );
        checked.trigger += 1;
      } else {
        assert.fail(`${said}: an example of a kind this test does not know`);
      }
    }
  }
  // The examples the skill is built around are all there, and each was
  // taken for what it is.
  assert.ok(checked.batch >= 2, "handlers and the watch step");
  assert.ok(watchCalls.arm - checked.trigger >= 1, "arming the watch tool");
  assert.ok(watchCalls.pull >= 1, "pulling from the watch tool");
  assert.ok(checked.file >= 1 && checked.on >= 1, "the watch command");
  assert.ok(checked.trigger >= 1, "a trigger");

  // The checks above do refuse: an example with a field too many, a call
  // that arms and pulls, and a file whose trigger has no name.
  const refused = async (tool, args) =>
    (await callTool(server, tool, args)).error?.message ?? "";
  const row = { name: "rows", items: ".row" };
  assert.match(
    await refused("run_steps", {
      sessionId: "session-1",
      steps: [{ tool: "click", arguments: { selector: "#go" } }],
      handlers: [{ ...row, sometimes: true }],
    }),
    /sometimes is not allowed/,
  );
  assert.match(
    await refused("watch", {
      name: "w",
      tab: "attached",
      triggers: [row],
      since: "c",
    }),
    /a call with since pulls events/,
  );
  assert.match(
    await refused("watch", {
      name: "w",
      tab: "own",
      url: "https://example.com/",
      browserFamily: "chromium",
      triggers: [row],
    }),
    /browserFamily is for a server in auto mode/,
  );
  await assert.rejects(
    readFileExample({
      url: "https://example.com/",
      triggers: [{ items: ".row" }],
    }),
    /name/,
  );
  assert.throws(
    () => readPrograms({ event: { exec: ["page-me"] } }),
    /absolute/,
  );
});

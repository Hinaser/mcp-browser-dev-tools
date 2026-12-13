import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { readWatchPlan } from "../../src/watch-command.mjs";
import { readTriggerPrograms, resolveAction } from "../../src/watch-exec.mjs";
import {
  main,
  readConfig,
  startWords,
  terminalName,
  ticketOf,
} from "./open-ticket.mjs";

const example = async (file) =>
  readFile(new URL(`./${file}`, import.meta.url), "utf8");

test("only a key of a known project opens a terminal, named after the ticket", async () => {
  const config = readConfig(await example("config.example.json"));
  assert.deepEqual(ticketOf("ABC-12", config.projects), {
    key: "ABC-12",
    project: "ABC",
    number: "12",
  });
  for (const key of [
    "XYZ-12",
    "abc-12",
    "ABC-0",
    "ABC-12x",
    "ABC-12 --help",
    "--help",
    "ABC",
    "",
    undefined,
    12,
  ]) {
    assert.equal(ticketOf(key, config.projects), null, String(key));
  }
  const ticket = ticketOf("ABC-12", config.projects);
  assert.equal(terminalName(ticket), "ticket-abc-12");
  assert.match(terminalName(ticket), /^[a-z0-9_-]{1,32}$/);
  assert.match(
    startWords(config.start, ticket)[1],
    /^Ticket ABC-12 was updated\./,
  );

  const asked = [];
  // hc answers in JSON, an error on stderr.
  const reply = (value) =>
    value?.error
      ? {
          error: new Error("exit 3"),
          stdout: "",
          stderr: JSON.stringify(value),
        }
      : { error: null, stdout: JSON.stringify(value ?? ""), stderr: "" };
  const host =
    (got, ran = { address: "t9" }) =>
    async (file, args) => {
      asked.push(args);
      const next = args[0] === "get" ? got : ran;
      return reply(typeof next === "function" ? next(asked.length) : next);
    };
  const said = [];
  const say = (text) => said.push(text);
  const gone = { error: { kind: "not_found" } };
  // Not a ticket of its projects: nothing is asked of herdr.
  assert.equal(await main(["OTHER-1"], { config, host: host({}), say }), 2);
  assert.deepEqual(asked, []);
  // A new ticket: its terminal, with no parent, and the key in the
  // agent's first words and nowhere else.
  assert.equal(await main(["ABC-12"], { config, host: host(gone), say }), 0);
  assert.deepEqual(asked[1], [
    "run",
    "--bg",
    "--json",
    "--no-parent",
    "--name",
    "ticket-abc-12",
    "--label",
    "ticket=ABC-12",
    "--cwd",
    config.cwd,
    "--",
    ...startWords(config.start, ticket),
  ]);
  // Updated again while its terminal is there: no second one. One that
  // has finished is not there: the ticket gets a new one.
  asked.length = 0;
  assert.equal(
    await main(["ABC-12"], { config, host: host({ state: "live" }), say }),
    0,
  );
  assert.deepEqual(
    asked.map((args) => args[0]),
    ["get"],
  );
  asked.length = 0;
  assert.equal(
    await main(["ABC-12"], { config, host: host({ state: "finished" }), say }),
    0,
  );
  assert.deepEqual(
    asked.map((args) => args[0]),
    ["get", "run"],
  );
  // Where herdr does not say whether it is there, nothing is started on
  // a guess.
  for (const unknown of [
    {},
    "garbage",
    { error: { kind: "busy" } },
    { state: "unknown" },
    { state: "" },
  ]) {
    asked.length = 0;
    assert.equal(
      await main(["ABC-12"], { config, host: host(unknown), say }),
      1,
    );
    assert.deepEqual(
      asked.map((args) => args[0]),
      ["get"],
    );
  }
  // A start that herdr does not confirm is no success, unless the
  // terminal is there after all: another update opened it first.
  for (const ran of [
    {},
    "garbage",
    { error: { kind: "name_taken" } },
    { address: "" },
    { address: "--help" },
    { address: "--bad/t7" },
  ]) {
    assert.equal(
      await main(["ABC-12"], { config, host: host(gone, ran), say }),
      1,
    );
  }
  assert.equal(
    await main(["ABC-12"], {
      config,
      host: host((calls) => (calls === 1 ? gone : { state: "live" }), {
        error: { kind: "name_taken" },
      }),
      say,
    }),
    0,
  );

  for (const bad of [
    "{}",
    '{"projects":["abc"],"start":["claude"],"cwd":"/x","hc":"/hc"}',
    '{"projects":["ABC"],"start":[],"cwd":"/x","hc":"/hc"}',
    '{"projects":["ABC"],"start":["claude"],"cwd":"x","hc":"/hc"}',
    '{"projects":["ABC"],"start":["claude"],"cwd":"/x","hc":"hc"}',
  ]) {
    assert.throws(() => readConfig(bad), /config\.json needs/, bad);
  }
});

test("the example watch file is one the command takes, and gives the script the key alone", async () => {
  const definition = JSON.parse(await example("board.example.json"));
  // A program's path is the system's own kind; the example is written
  // for macOS and Linux, and is read as one of those reads it.
  const { actions } = readTriggerPrograms(definition.triggers, {
    platform: "linux",
  });
  assert.deepEqual(resolveAction(actions.updated, { key: "ABC-12", at: "1" }), {
    args: ["/Users/me/watch-herdr/open-ticket.mjs", "ABC-12"],
    env: {},
  });
  assert.deepEqual(
    resolveAction(actions.updated, { key: "ABC-12; rm -rf ~", at: "1" }),
    { rejected: ["key"] },
  );
  assert.equal(actions.updated.stdin, "none");
  if (process.platform !== "win32") {
    // Read whole, as the command reads it for a dry run.
    const plan = await readWatchPlan(
      [fileURLToPath(new URL("./board.example.json", import.meta.url))],
      { "dry-run": true, name: "board" },
    );
    assert.equal(plan.name, "board");
    assert.deepEqual(Object.keys(plan.actions), ["updated"]);
    assert.equal(plan.afterGap, "fire");
  }
});

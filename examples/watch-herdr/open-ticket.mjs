#!/usr/bin/env node
// An example program for a trigger's "on" in a watch file: opens a herdr
// terminal for a ticket, once, and starts an agent in it with the
// ticket's key and nothing else of the page.
//
//   "on": { "exec": ["/path/to/node", "/path/to/open-ticket.mjs", "{key}"] }
//
// The watcher has already checked that the key is an id that matches the
// field's pattern. It was still chosen by whoever can write on the page,
// so this program checks it again, against the projects it is for, before
// it does anything. See README.md.

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// A ticket's key: a project and a number, as most trackers write them.
const KEY = /^([A-Z][A-Z0-9]{1,9})-([1-9][0-9]{0,6})$/;

// The key taken apart, or null where it is none or not of a project this
// program is for.
export function ticketOf(key, projects) {
  const match = typeof key === "string" ? KEY.exec(key) : null;
  return match && projects.includes(match[1])
    ? { key, project: match[1], number: match[2] }
    : null;
}

// The name of a ticket's terminal: herdr takes lower case, digits, - and
// _, at most 32. One ticket, one name, so one terminal.
export function terminalName(ticket) {
  return `ticket-${ticket.project.toLowerCase()}-${ticket.number}`;
}

// What is started in the terminal: the configured words, with {key} in
// place. The key is an id of a known project by now; nothing else of
// the page is here to be put anywhere.
export function startWords(start, ticket) {
  return start.map((word) => word.replaceAll("{key}", ticket.key));
}

export function readConfig(text) {
  const config = JSON.parse(text);
  const words = (value) =>
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((word) => typeof word === "string" && word !== "");
  if (
    !config ||
    !words(config.projects) ||
    !config.projects.every((project) => /^[A-Z][A-Z0-9]{1,9}$/.test(project)) ||
    !words(config.start) ||
    typeof config.cwd !== "string" ||
    !config.cwd.startsWith("/") ||
    typeof config.hc !== "string" ||
    !config.hc.startsWith("/")
  ) {
    throw new Error(
      "config.json needs projects (their keys), start (the program and its words), cwd and hc (full paths)",
    );
  }
  return config;
}

const run = (file, args) =>
  new Promise((resolve) => {
    execFile(file, args, { timeout: 15_000 }, (error, stdout, stderr) =>
      resolve({
        error,
        stdout: String(stdout ?? ""),
        stderr: String(stderr ?? ""),
      }),
    );
  });

// What hc answered: JSON on stdout, an error as JSON on stderr. Null
// where there is nothing that can be read.
export function answerOf({ stdout = "", stderr = "" }) {
  for (const text of [stdout, stderr]) {
    try {
      const answer = JSON.parse(text.trim().split("\n").at(-1));
      if (answer !== null && typeof answer === "object") {
        return answer;
      }
    } catch {
      // The other one, or none.
    }
  }
  return null;
}

// Whether a live terminal of that name is there: true, false (none, or
// one that has finished), or null where herdr did not say.
async function liveTerminal(config, name, host) {
  const answer = answerOf(await host(config.hc, ["get", "--json", name]));
  if (answer?.state === "live") {
    return true;
  }
  // Not there, or there and finished: only where herdr says exactly
  // that.
  return answer?.error?.kind === "not_found" || answer?.state === "finished"
    ? false
    : null;
}

export async function main(
  argv,
  { config, host = run, say = (text) => process.stderr.write(`${text}\n`) },
) {
  const ticket = ticketOf(argv[0], config.projects);
  if (!ticket) {
    say(
      "open-ticket: not a ticket of a project this is for; nothing was opened",
    );
    return 2;
  }
  const name = terminalName(ticket);
  // One live terminal for a ticket: asked first, so that a ticket that
  // is updated again while its terminal is there starts nothing. Where
  // herdr does not say, nothing is started on a guess.
  const there = await liveTerminal(config, name, host);
  if (there === true) {
    return 0;
  }
  if (there === null) {
    say(
      `open-ticket: herdr did not say whether ${name} is there; nothing was opened`,
    );
    return 1;
  }
  const started = answerOf(
    await host(config.hc, [
      "run",
      "--bg",
      "--json",
      "--no-parent",
      "--name",
      name,
      "--label",
      `ticket=${ticket.key}`,
      "--cwd",
      config.cwd,
      "--",
      ...startWords(config.start, ticket),
    ]),
  );
  // A terminal's address as herdr gives it: t7, or machine/t7.
  if (
    typeof started?.address === "string" &&
    /^(?:[A-Za-z0-9][A-Za-z0-9_-]{0,39}\/)?t[0-9a-z]{1,16}$/.test(
      started.address,
    )
  ) {
    return 0;
  }
  // Another update of the same ticket may have opened it a moment
  // earlier: then it is there, which is what was wanted.
  if ((await liveTerminal(config, name, host)) === true) {
    return 0;
  }
  say(`open-ticket: herdr did not open ${name}`);
  return 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const config = readConfig(
      await readFile(new URL("./config.json", import.meta.url), "utf8"),
    );
    process.exit(await main(process.argv.slice(2), { config }));
  } catch (error) {
    process.stderr.write(`open-ticket: ${error.message}\n`);
    process.exit(1);
  }
}

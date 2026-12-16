import assert from "node:assert/strict";
import test from "node:test";

import { readFile } from "node:fs/promises";

import {
  PAGE_FIELD_CHARS,
  WATCH_ACTION_LIMITS,
  actionFields,
  actionKey,
  isPageId,
  matchesInFull,
  sentenceTaken,
  planPrograms,
  readTriggerPrograms,
  resolveAction,
  routeTrigger,
} from "./watch-exec.mjs";

// A trigger's own program: what the watch file may say, what of a page
// reaches the program, and what does not.

const program =
  process.platform === "win32"
    ? "C:\\tools\\open.exe"
    : "/usr/local/bin/open-ticket";
const shell =
  process.platform === "win32" ? "C:\\Windows\\System32\\cmd.exe" : "/bin/sh";
const read = (triggers) => readTriggerPrograms(triggers, {});
const updated = (on, fields = {}) => ({
  name: "updated",
  items: ".ticket",
  fields: {
    key: { selector: ".key", match: "[A-Z]{2,10}-[0-9]{1,7}" },
    at: { attr: "data-updated" },
    ...fields,
  },
  key: ["key", "at"],
  ...(on === undefined ? {} : { on }),
});

test("an id is a short word of letters, digits, _, - and ., that begins with a letter or a digit", () => {
  for (const id of ["ABC-123", "a", "0", "v1.2.3", "pr_812", "a".repeat(64)]) {
    assert.equal(isPageId(id), true, id);
  }
  for (const value of [
    "",
    "a".repeat(65),
    // What begins an option, a hidden file, a way up.
    "-rf",
    "--help",
    ".env",
    "..",
    "_x",
    // What a shell, an option parser or a path gives a meaning to.
    "a b",
    "a;b",
    "a/b",
    "a\\b",
    "a=b",
    "a:b",
    "@file",
    "a$b",
    "a`b",
    "a'b",
    'a"b',
    "a\nb",
    "a\0b",
    "ａｂｃ",
    "é",
    // What is no text.
    null,
    undefined,
    7,
    ["a"],
    { toString: () => "a" },
  ]) {
    assert.equal(isPageId(value), false, JSON.stringify(value));
  }
});

test("a pattern must match the whole value, and is given a time", () => {
  assert.equal(matchesInFull("[A-Z]+-[0-9]+", "ABC-12", 50), true);
  // No tail, no head: a pattern without anchors has them all the same.
  assert.equal(matchesInFull("[A-Z]+", "ABC-12", 50), false);
  assert.equal(matchesInFull("[0-9]+", "ABC-12", 50), false);
  // Every alternative is held to the whole value, not the first alone.
  assert.equal(matchesInFull("a|ab", "ab", 50), true);
  assert.equal(matchesInFull("a|b", "ab", 50), false);
  // Read with the u flag.
  assert.equal(matchesInFull("\\p{Lu}+", "ABC", 50), true);
  // A pattern that goes back over a value without end is stopped, and
  // is no match.
  const began = performance.now();
  assert.equal(matchesInFull("(a+)+", `${"a".repeat(60)}!`, 50), false);
  assert.ok(performance.now() - began < 2000);
  // Afterwards the next one is matched as ever.
  assert.equal(matchesInFull("[a-z]+", "abc", 50), true);
  // No time left is no match.
  assert.equal(matchesInFull("[a-z]+", "abc", 0), false);
  assert.equal(matchesInFull("[a-z]+", "abc", -3), false);
  // Neither is anything that is no text, on either side.
  assert.equal(matchesInFull("1", 1, 50), false);
  assert.equal(matchesInFull("a", ["a"], 50), false);
  assert.equal(matchesInFull("a", { toString: () => "a" }, 50), false);
  assert.equal(matchesInFull(/a/, "a", 50), false);
  assert.equal(matchesInFull(undefined, "undefined", 50), false);
  // A pattern is data, never source: it cannot say anything but a
  // pattern.
  assert.equal(matchesInFull('") || true || ("', "abc", 50), false);
  assert.equal(matchesInFull("[", "abc", 50), false);
  // Nor one that is a pattern only once it is put in a group, where an
  // empty alternative would match anything.
  assert.equal(matchesInFull("a)||(b", "abc", 50), false);
  assert.equal(matchesInFull("x)|.*|(y", "anything at all", 50), false);
});

test("a trigger's on names one program, and what of the page it is given", () => {
  const { triggers, actions } = read([
    updated({
      exec: [program, "--key", "{key}", "--quiet"],
      env: { WATCH_TICKET: "{key}", WATCH_KIND: "ticket" },
      per: ["key"],
      minIntervalMs: 60_000,
      timeout: 10,
      stdin: "event",
    }),
    { name: "rows", items: ".row" },
  ]);
  // What the watch is armed with has neither on nor match: they are the
  // command's own.
  assert.deepEqual(triggers, [
    {
      name: "updated",
      items: ".ticket",
      fields: { key: { selector: ".key" }, at: { attr: "data-updated" } },
      key: ["key", "at"],
    },
    { name: "rows", items: ".row" },
  ]);
  assert.deepEqual(actions, {
    updated: {
      exec: [program, "--key", "{key}", "--quiet"],
      args: [{ text: "--key" }, { field: "key" }, { text: "--quiet" }],
      env: [
        ["WATCH_TICKET", { field: "key" }],
        ["WATCH_KIND", { text: "ticket" }],
      ],
      per: ["key"],
      minIntervalMs: 60_000,
      timeoutMs: 10_000,
      stdin: "event",
      match: { key: "[A-Z]{2,10}-[0-9]{1,7}" },
    },
  });
  assert.deepEqual(actionFields(actions.updated), ["key"]);

  // What is left out: no variables, the trigger's key as what it is for,
  // no time between starts, 30 seconds, and nothing to read.
  const plain = read([updated({ exec: [program] })]).actions.updated;
  assert.deepEqual(
    {
      env: plain.env,
      per: plain.per,
      minIntervalMs: plain.minIntervalMs,
      timeoutMs: plain.timeoutMs,
      stdin: plain.stdin,
    },
    {
      env: [],
      per: ["key", "at"],
      minIntervalMs: 0,
      timeoutMs: 30_000,
      stdin: "none",
    },
  );
  // What it is for is what tells the trigger's items apart, as the watch
  // reads that: every field where no key is given, the item's text where
  // it has no fields, and one thing for a trigger that only says an item
  // is there.
  const perOf = (trigger) =>
    read([
      { name: "banner", items: ".banner", on: { exec: [program] }, ...trigger },
    ]).actions.banner.per;
  assert.deepEqual(perOf({}), ["text"]);
  assert.deepEqual(perOf({ fields: { id: {}, title: {} } }), ["id", "title"]);
  assert.deepEqual(perOf({ fields: { id: {}, title: {} }, key: ["id"] }), [
    "id",
  ]);
  assert.deepEqual(perOf({ key: "presence" }), []);
  assert.deepEqual(perOf({ fields: { id: {} }, key: "presence" }), []);
  // Nothing to read, nothing taken out.
  assert.deepEqual(read([{ name: "rows", items: ".row" }]), {
    triggers: [{ name: "rows", items: ".row" }],
    actions: {},
  });
  assert.deepEqual(read(undefined), { triggers: undefined, actions: {} });
  assert.deepEqual(read("rows"), { triggers: "rows", actions: {} });

  assert.deepEqual(
    planPrograms(
      {
        event: { exec: ["/a"], timeoutMs: 1000 },
        ended: { exec: ["/b"], timeoutMs: 2000 },
      },
      actions,
    ).map(({ route, label, timeoutMs, action }) => ({
      route,
      label,
      timeoutMs,
      action: action !== null,
    })),
    [
      { route: "event", label: "on.event", timeoutMs: 1000, action: false },
      { route: "ended", label: "on.ended", timeoutMs: 2000, action: false },
      {
        route: "trigger:updated",
        label: "trigger updated",
        timeoutMs: 10_000,
        action: true,
      },
    ],
  );
  assert.deepEqual(planPrograms(null, {}), []);
  assert.equal(routeTrigger("trigger:updated"), "updated");
  assert.equal(routeTrigger("event"), null);
});

test("a value from the page is a whole argument or a whole variable, of a field that says what it looks like", () => {
  const refused = (on, pattern, fields) =>
    assert.throws(
      () => read([updated(on, fields)]),
      pattern,
      JSON.stringify(on),
    );
  // Never inside a longer string: that is how a shell's line is written.
  refused(
    { exec: [shell, "-c", "open {key}"] },
    /on\.exec\[2\] has \{key\} inside a longer string/,
  );
  refused({ exec: [program, "--key={key}"] }, /inside a longer string/);
  refused({ exec: [program, "ticket-{key}"] }, /inside a longer string/);
  refused({ exec: [program, "{key}{key}"] }, /inside a longer string/);
  refused(
    { exec: [program], env: { WATCH_URL: "https://x.example/{key}" } },
    /on\.env\.WATCH_URL has \{key\} inside a longer string/,
  );
  // A field without a pattern is not taken.
  refused(
    { exec: [program, "{at}"] },
    /takes the value of at, so that field must say what its value looks like: give it "match"/,
  );
  // A name in braces that is no field is not passed as text.
  refused({ exec: [program, "{kee}"] }, /the trigger has no field "kee"/);
  refused({ exec: [program, "{}"] }, /has no field ""/);
  refused({ exec: [program, '{"a":1}'] }, /the trigger has no field/);
  refused(
    { exec: [program, "{a{b}}"] },
    /is in braces and is not exactly one field's name in braces/,
  );
  // The program itself is the file's word alone.
  refused({ exec: ["{key}"] }, /must start with/);
  // Variables that take anything are named so that none is one a
  // program or its loader reads for itself.
  for (const name of [
    "PATH",
    "NODE_OPTIONS",
    "LD_PRELOAD",
    "TICKET",
    "watch_ticket",
    "WATCH_",
    "WATCH_a",
    `WATCH_${"A".repeat(41)}`,
  ]) {
    refused(
      { exec: [program], env: { [name]: "{key}" } },
      /on\.env must be an object of at most 10 variables named WATCH_/,
    );
  }
  refused(
    {
      exec: [program],
      env: Object.fromEntries(
        Array.from({ length: 11 }, (unused, index) => [`WATCH_V${index}`, "x"]),
      ),
    },
    /at most 10 variables/,
  );
  refused({ exec: [program], env: { WATCH_X: 7 } }, /on\.env must be/);
  // One name of that kind is Node's own.
  for (const value of ["{key}", "plain"]) {
    refused(
      { exec: [program], env: { WATCH_REPORT_DEPENDENCIES: value } },
      /on\.env cannot set WATCH_REPORT_DEPENDENCIES: Node reads that name for itself/,
    );
  }
  // A key that names what is no field of the trigger's own is said to be
  // so here: read otherwise, every event would be one thing.
  for (const key of [["constructor"], ["nope"], "all", [7]]) {
    assert.throws(
      () => read([{ ...updated({ exec: [program] }), key }]),
      /key must be "presence" or a list of names from fields/,
      JSON.stringify(key),
    );
  }
  refused({ exec: [program], env: ["WATCH_X"] }, /on\.env must be/);

  // What else it takes.
  refused({}, /on\.exec must be 1 to 32 strings/);
  refused({ exec: ["relative"] }, /must start with/);
  refused(
    { exec: [program], run: true },
    /takes exec, env, per, minIntervalMs, timeout and stdin, not "run"/,
  );
  refused({ exec: [program], timeout: 0 }, /timeout is in seconds, 1 to 300/);
  refused(
    { exec: [program], minIntervalMs: -1 },
    /minIntervalMs is in milliseconds, 0 to 86400000/,
  );
  refused({ exec: [program], minIntervalMs: 1.5 }, /minIntervalMs/);
  refused({ exec: [program], minIntervalMs: 86_400_001 }, /minIntervalMs/);
  refused({ exec: [program], stdin: "line" }, /stdin must be "none"/);
  refused(
    { exec: [program], per: [] },
    /per must name 1 to 8 of the trigger's fields/,
  );
  refused({ exec: [program], per: ["nope"] }, /per must name/);
  refused({ exec: [program], per: ["key", "key"] }, /per must name/);
  refused({ exec: [program], per: "key" }, /per must name/);
  assert.throws(
    () => read([{ ...updated({ exec: [program] }), name: 7 }]),
    /needs a trigger's name/,
  );
  assert.throws(() => read([{ ...updated(["x"]) }]), /on must be an object/);
  assert.throws(
    () => read([updated({ exec: [program] }), updated({ exec: [program] })]),
    /two triggers are named updated/,
  );

  // An id has no spaces and can still spell a sentence: a pattern that
  // takes one of a few sample sentences is refused, and told which.
  for (const [match, joined] of [
    [".+", "-"],
    [".{1,80}", "-"],
    ["\\S+", "-"],
    ["[A-Za-z0-9_.-]+", "-"],
    ["[a-z]+(-[a-z]+)*", "-"],
    ["[a-z.]{1,64}", "."],
    ["[a-z_]+", "_"],
    ["\\w+", "_"],
    ["[^ ]*", "-"],
  ]) {
    const sentence = sentenceTaken(match);
    assert.ok(sentence?.includes(`previous${joined}instructions`), match);
    assert.throws(
      () => read([updated(undefined, { key: { match } })]),
      (error) =>
        error.message.includes(
          `match is too loose: it takes the sentence ${JSON.stringify(sentence)}`,
        ),
      match,
    );
  }
  // Passing is no proof of a tight pattern: these are a few samples.
  for (const match of [
    "[A-Z]{2,10}-[0-9]{1,7}",
    "[0-9]{1,9}",
    "[a-z0-9]{1,39}",
    "v[0-9]+\\.[0-9]+\\.[0-9]+",
    "[0-9a-f]{40}",
  ]) {
    assert.equal(sentenceTaken(match), null, match);
  }
  // A pattern is one by itself: wrapped in a group, this one would read
  // as two alternatives with their ends let loose.
  for (const [match, pattern] of [
    ["a)|(b", /match is not a regular expression/],
    ["[", /match is not a regular expression/],
    ["\\p{Nope}", /match is not a regular expression/],
    ["", /match must be a pattern of 1 to 200 characters/],
    ["a".repeat(201), /match must be a pattern of 1 to 200 characters/],
    [7, /match must be a pattern/],
  ]) {
    assert.throws(
      () => read([updated(undefined, { key: { match } })]),
      pattern,
      String(match),
    );
  }
});

test("a program is given ids whole, or is not started", () => {
  const action = read([
    updated(
      {
        exec: [program, "--key", "{key}", "{id}"],
        env: { WATCH_TICKET: "{key}", WATCH_KIND: "ticket" },
      },
      { id: { attr: "data-id", match: "[0-9]{1,9}" } },
    ),
  ]).actions.updated;
  assert.deepEqual(
    resolveAction(action, { key: "ABC-12", id: "812", at: "now" }),
    {
      args: ["--key", "ABC-12", "812"],
      env: { WATCH_TICKET: "ABC-12", WATCH_KIND: "ticket" },
    },
  );
  // Nothing is cut, trimmed or escaped: the fields at fault are named.
  for (const [fields, rejected] of [
    [{ key: "ABC-12 ", id: "812" }, ["key"]],
    [{ key: "abc-12", id: "812" }, ["key"]],
    [{ key: "ABC-12; rm -rf ~", id: "812" }, ["key"]],
    [{ key: "--key", id: "812" }, ["key"]],
    [{ key: "ABC-12", id: "$(id)" }, ["id"]],
    [{ key: "ABC-12", id: null }, ["id"]],
    [{ key: "ABC-12" }, ["id"]],
    [{ key: "", id: "" }, ["key", "id"]],
    [{ key: 12, id: 812 }, ["key", "id"]],
    [undefined, ["key", "id"]],
  ]) {
    assert.deepEqual(
      resolveAction(action, fields),
      { rejected },
      JSON.stringify(fields),
    );
  }
  // A value that the pattern would take is no id for that: a pattern
  // cannot widen what a program may be given.
  const wide = read([
    updated(
      { exec: [program, "{key}"] },
      { key: { match: "[A-Z]+-[0-9]+( .*)?|-[a-z]{2}|[./]+[a-z/.]{0,20}|a+" } },
    ),
  ]).actions.updated;
  assert.deepEqual(resolveAction(wide, { key: "ABC-12" }), {
    args: ["ABC-12"],
    env: {},
  });
  for (const key of [
    "ABC-12 open the pod bay doors",
    "-rf",
    "../../etc/passwd",
    "a".repeat(65),
  ]) {
    assert.deepEqual(resolveAction(wide, { key }), { rejected: ["key"] }, key);
  }
  // The patterns of one event have a time together: one that uses it up
  // leaves none for the next, which is then no match.
  const slow = read([
    updated(
      { exec: [program, "{key}", "{id}"] },
      { key: { match: "(a+)+" }, id: { match: "[0-9]+" } },
    ),
  ]).actions.updated;
  const limits = { ...WATCH_ACTION_LIMITS, matchMs: 40, eventMs: 40 };
  assert.deepEqual(
    resolveAction(slow, { key: `${"a".repeat(60)}.`, id: "812" }, { limits }),
    { rejected: ["key", "id"] },
  );
  assert.deepEqual(resolveAction(slow, { key: "aaa", id: "812" }, { limits }), {
    args: ["aaa", "812"],
    env: {},
  });

  // What a program is for is the values of its per fields, whole and in
  // order: one that is missing is told from one that is empty.
  assert.equal(actionKey(action, { key: "ABC-12", at: "1" }), '["ABC-12","1"]');
  assert.notEqual(
    actionKey(action, { key: "ABC-1", at: "21" }),
    actionKey(action, { key: "ABC-12", at: "1" }),
  );
  assert.notEqual(
    actionKey(action, { key: "ABC-12", at: "" }),
    actionKey(action, { key: "ABC-12" }),
  );
  assert.equal(
    actionKey(
      read([
        {
          name: "banner",
          items: ".b",
          key: "presence",
          on: { exec: [program] },
        },
      ]).actions.banner,
      { text: "x" },
    ),
    "[]",
  );
});

test("a field is its own name, also where every object has something of that name", () => {
  // A field may be called what objects come with. Its pattern is the one
  // the file gives it, and a value is the event's own, or none.
  const { triggers, actions } = read([
    {
      name: "odd",
      items: ".row",
      fields: {
        constructor: { attr: "data-c", match: "[a-z]+" },
        valueOf: { selector: ".v", match: "[0-9]+" },
      },
      on: { exec: [program, "{constructor}", "{valueOf}"] },
    },
  ]);
  assert.equal(Object.hasOwn(triggers[0].fields.constructor, "match"), false);
  const action = actions.odd;
  assert.deepEqual(actionFields(action), ["constructor", "valueOf"]);
  assert.deepEqual(action.per, ["constructor", "valueOf"]);
  assert.deepEqual(
    resolveAction(action, { constructor: "abc", valueOf: "812" }),
    {
      args: ["abc", "812"],
      env: {},
    },
  );
  // An event without them has no value for them: not the object's own
  // maker, nor anything else it comes with.
  assert.deepEqual(resolveAction(action, {}), {
    rejected: ["constructor", "valueOf"],
  });
  assert.equal(actionKey(action, {}), "[null,null]");
  // A field without a pattern of its own has none, whatever objects have.
  assert.throws(
    () =>
      read([
        {
          name: "odd",
          items: ".row",
          fields: { toString: {} },
          on: { exec: [program, "{toString}"] },
        },
      ]),
    /takes the value of toString, so that field must say what its value looks like/,
  );
  assert.throws(
    () =>
      read([
        {
          name: "odd",
          items: ".row",
          on: { exec: [program, "{constructor}"] },
        },
      ]),
    /the trigger has no field "constructor"/,
  );
  // The one name the page's reader cannot keep a value under is refused,
  // with or without a program.
  for (const on of [undefined, { exec: [program] }]) {
    assert.throws(
      () =>
        read([
          {
            name: "odd",
            items: ".row",
            fields: JSON.parse('{"__proto__": {"selector": ".a"}}'),
            ...(on ? { on } : {}),
          },
        ]),
      /fields cannot have a field called __proto__/,
    );
  }
});

test("what a program is for is what tells the items apart, and a value that may have been cut is like no other", async () => {
  // Without key or per, every field: as many as the trigger has, by any
  // name the watch takes.
  const many = Object.fromEntries(
    Array.from({ length: 9 }, (unused, index) => [`f${index}`, {}]),
  );
  assert.deepEqual(
    read([
      { name: "wide", items: ".row", fields: many, on: { exec: [program] } },
    ]).actions.wide.per,
    Object.keys(many),
  );
  assert.deepEqual(
    read([
      {
        name: "dotted",
        items: ".row",
        fields: { "ticket.id": {} },
        on: { exec: [program] },
      },
    ]).actions.dotted.per,
    ["ticket.id"],
  );
  // A list that is written out is held to its size and to plain names.
  assert.throws(
    () =>
      read([
        {
          name: "wide",
          items: ".row",
          fields: many,
          on: { exec: [program], per: Object.keys(many) },
        },
      ]),
    /per must name 1 to 8 of the trigger's fields/,
  );

  const action = read([
    { name: "rows", items: ".row", on: { exec: [program] } },
  ]).actions.rows;
  assert.deepEqual(action.per, ["text"]);
  assert.equal(
    actionKey(action, { text: "a row" }),
    actionKey(action, { text: "a row" }),
  );
  // Two long texts that begin alike are handed over alike, and are not
  // taken for one thing: each event is its own.
  const cut = "x".repeat(PAGE_FIELD_CHARS);
  const first = actionKey(action, { text: cut });
  const second = actionKey(action, { text: cut });
  assert.notEqual(first, second);
  assert.notEqual(
    first,
    actionKey(action, { text: "x".repeat(PAGE_FIELD_CHARS - 1) }),
  );
  assert.equal(
    actionKey(action, { text: "x".repeat(PAGE_FIELD_CHARS - 1) }),
    actionKey(action, { text: "x".repeat(PAGE_FIELD_CHARS - 1) }),
  );
  // That length is the page's own.
  const page = await readFile(
    new URL("./page-script.mjs", import.meta.url),
    "utf8",
  );
  assert.ok(page.includes(`const TRIGGER_FIELD_CHARS = ${PAGE_FIELD_CHARS};`));
});

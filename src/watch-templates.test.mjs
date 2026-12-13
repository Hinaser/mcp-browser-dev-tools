import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  BUILTIN_TEMPLATES,
  fillTemplate,
  findTemplate,
  listTemplates,
  parseTemplate,
  readTemplate,
  readVerify,
  templateProbe,
} from "./watch-templates.mjs";
import { readWatchPlan } from "./watch-command.mjs";
import { WatchRegistry } from "./watches.mjs";
import { createFakeManager } from "./mcp-test-support.mjs";

// Templates: what one may say, what a parameter may fill, and where the
// filled-in address may lead.

const pulls = {
  template: {
    description: "A pull request's checks have finished",
    params: {
      repo: {
        description: "the repository, as owner/name",
        match: "[A-Za-z0-9_.-]{1,39}/[A-Za-z0-9_.-]{1,100}",
      },
      number: {
        description: "the pull request's number",
        match: "[1-9][0-9]{0,6}",
      },
      state: {
        description: "the state to report",
        match: "[a-z ]{1,20}",
        default: "failed",
      },
    },
    verified: { date: "2026-12-13", version: "0.7.0-beta.1" },
  },
  url: "https://github.com/${repo}/pull/${number}/checks",
  urlPrefix: "https://github.com/${repo}/pull/${number}",
  ready: { selector: ".check" },
  triggers: [
    {
      name: "checks",
      items: ".check",
      fields: { name: { selector: ".name" }, state: { attr: "data-state" } },
      key: ["name", "state"],
      where: { state: { includes: "${state}" } },
    },
  ],
  verify: { checks: { minRead: 1, fields: ["name"] } },
};
const parse = (definition, name = "pulls") =>
  parseTemplate(Buffer.from(JSON.stringify(definition)), { name });
const changed = (change) => {
  const copy = structuredClone(pulls);
  change(copy);
  return copy;
};

test("a template is a watch file with parameters where a value is data", () => {
  const template = parse(pulls);
  assert.equal(template.name, "pulls");
  assert.match(template.sha256, /^[0-9a-f]{64}$/);
  assert.equal(template.description, "A pull request's checks have finished");
  assert.deepEqual(Object.keys(template.params), ["repo", "number", "state"]);
  assert.deepEqual(template.verified, {
    date: "2026-12-13",
    version: "0.7.0-beta.1",
  });

  const made = fillTemplate(template, { repo: "me/my-app", number: "812" });
  assert.deepEqual(made, {
    from: {
      template: "pulls",
      sha256: template.sha256,
      // What was typed, and what was left to the template.
      params: { repo: "me/my-app", number: "812", state: "failed" },
    },
    url: "https://github.com/me/my-app/pull/812/checks",
    urlPrefix: "https://github.com/me/my-app/pull/812",
    ready: { selector: ".check" },
    triggers: [
      {
        name: "checks",
        items: ".check",
        fields: { name: { selector: ".name" }, state: { attr: "data-state" } },
        key: ["name", "state"],
        where: { state: { includes: "failed" } },
      },
    ],
    verify: { checks: { minRead: 1, fields: ["name"] } },
  });
  // The template itself is as it was.
  assert.equal(template.watch.url, pulls.url);
  assert.deepEqual(
    fillTemplate(template, {
      repo: "me/app",
      number: "1",
      state: "in progress",
    }).triggers[0].where,
    { state: { includes: "in progress" } },
  );
});

test("what a watch made from a template is, is a watch file the command takes", async (t) => {
  const made = fillTemplate(parse(pulls), { repo: "me/app", number: "812" });
  const directory = await mkdtemp(path.join(tmpdir(), "watch-made-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "pr-812.json");
  await writeFile(file, JSON.stringify(made));
  const plan = await readWatchPlan([file], {});
  assert.equal(plan.name, "pr-812");
  assert.equal(plan.template, "pulls");
  assert.deepEqual(plan.verify, { checks: { minRead: 1, fields: ["name"] } });
  // What the watch is armed with has neither from nor verify.
  assert.deepEqual(Object.keys(plan.arm).sort(), [
    "name",
    "ready",
    "tab",
    "triggers",
    "url",
    "urlPrefix",
  ]);
  new WatchRegistry({
    browserAdapter: createFakeManager(),
    getTools: () => new Map(),
  }).prepare(plan.arm, undefined);
  // For watch verify, every element is read, whatever where would keep.
  const verifying = await readWatchPlan(
    [file],
    { "dry-run": true },
    { verifying: true },
  );
  assert.equal(verifying.arm.triggers[0].where, undefined);
  // And told apart by every field that is checked and every field of the
  // key: an element that has them all is not passed over for an earlier
  // one that shares its key and lacks one.
  assert.deepEqual(verifying.arm.triggers[0].key, ["name", "state"]);
  assert.deepEqual(verifying.verifyFields, { checks: ["name", "state"] });
  assert.deepEqual(verifying.checkedTriggers[0].where, {
    state: { includes: "failed" },
  });
  assert.deepEqual(plan.arm.triggers[0].key, ["name", "state"]);
  assert.deepEqual(plan.arm.triggers[0].where, {
    state: { includes: "failed" },
  });

  // A from or a verify that is not what was written is said to be so.
  for (const [field, value, pattern] of [
    ["from", "pulls", /from in the watch file must be what "watch new" wrote/],
    [
      "from",
      { template: "../x", sha256: "0".repeat(64), params: {} },
      /from in the watch file/,
    ],
    [
      "from",
      { template: "pulls", sha256: "abc", params: {} },
      /from in the watch file/,
    ],
    [
      "from",
      { template: "pulls", sha256: ["0".repeat(64)], params: {} },
      /from in the watch file/,
    ],
    [
      "from",
      { template: "pulls", sha256: "0".repeat(64), params: { a: 1 } },
      /from in the watch file/,
    ],
    [
      "verify",
      {},
      /verify must be an object with one or more of the triggers' names/,
    ],
    [
      "verify",
      { nope: {} },
      /verify\.nope is for a trigger the file does not have/,
    ],
    [
      "verify",
      { checks: { minRead: 0 } },
      /minRead must be a number from 1 to 500/,
    ],
    [
      "verify",
      { checks: { fields: ["nope"] } },
      /fields must name one or more of the trigger's fields/,
    ],
    ["verify", { checks: { fields: [] } }, /fields must name/],
    [
      "verify",
      { checks: { most: 3 } },
      /verify\.checks takes minRead and fields/,
    ],
  ]) {
    await writeFile(file, JSON.stringify({ ...made, [field]: value }));
    await assert.rejects(
      readWatchPlan([file], {}),
      pattern,
      JSON.stringify(value),
    );
  }
});

test("a parameter is written into an address as its place takes it, and the address leads where the template says", () => {
  const at = (url, params, given) =>
    fillTemplate(
      parse({
        template: { description: "d", params },
        url,
        triggers: [{ name: "rows", items: ".row" }],
      }),
      given,
    ).url;
  const any = { description: "anything", match: "[^]{1,200}" };
  // In the path, the query and after #: percent-encoded, a path's
  // slashes kept.
  assert.equal(
    at(
      "https://x.example/a/${p}/b?q=${p}#${p}",
      { p: any },
      { p: "one two/thr&e" },
    ),
    "https://x.example/a/one%20two/thr%26e/b?q=one%20two%2Fthr%26e#one%20two%2Fthr%26e",
  );
  assert.equal(
    at(
      "https://x.example/search?q=${p}&page=1",
      { p: any },
      { p: "a=b&page=9#x" },
    ),
    "https://x.example/search?q=a%3Db%26page%3D9%23x&page=1",
  );
  // In the host: a host name, or a part of one.
  const host = { description: "the site", match: "[A-Za-z0-9.-]{1,60}" };
  assert.equal(
    at(
      "https://${site}.atlassian.net/browse",
      { site: host },
      { site: "Acme" },
    ),
    "https://acme.atlassian.net/browse",
  );
  assert.equal(
    at("https://${site}/board", { site: host }, { site: "tracker.example" }),
    "https://tracker.example/board",
  );
  const refused = (url, params, given, pattern) =>
    assert.throws(() => at(url, params, given), pattern, JSON.stringify(given));
  for (const site of ["a..b", "-a", "a-", ".a", "a."]) {
    refused(
      "https://${site}/board",
      { site: host },
      { site },
      /is no host name/,
    );
  }
  // A value that would move the address elsewhere is no host name, or is
  // encoded where it stands.
  for (const site of [
    "evil.example/x",
    "evil.example#",
    "evil.example?",
    "a@evil.example",
    "evil.example:8443",
    "a b",
  ]) {
    refused(
      "https://${site}.x.example/",
      { site: any },
      { site },
      /is no host name/,
    );
  }
  // A path cannot climb, nor have an empty piece.
  for (const p of ["..", "a/../b", ".", "a//b", "/a", "a/"]) {
    refused(
      "https://x.example/files/${p}",
      { p: any },
      { p },
      /has an empty piece, "\." or "\.\."/,
    );
  }
  assert.equal(
    at("https://x.example/files/${p}", { p: any }, { p: "..%2f..%2fetc" }),
    "https://x.example/files/..%252f..%252fetc",
  );

  // What an address would write differently is written that way from
  // the start, so that the address reads back as it was written.
  assert.equal(
    at("https://x.example/?q=${p}", { p: any }, { p: "O'Brien (x)!*" }),
    "https://x.example/?q=O%27Brien%20%28x%29%21%2A",
  );
  // A value may read like what stands in for a parameter while the
  // address is taken apart; a template may not hold such text itself.
  assert.equal(
    at(
      "https://x.example/${p}/${q}",
      { p: any, q: any },
      { p: "zzp1zz", q: "two" },
    ),
    "https://x.example/zzp1zz/two",
  );
  refused(
    "https://x.example/zzp0zz/${p}",
    { p: any },
    { p: "a" },
    /url cannot hold the text zzp<number>zz/,
  );
  // A value cannot finish a piece of the path that the template began:
  // "%2e" and a value of "2e" would be read as a step up, and the piece
  // before it taken away.
  const hex = { description: "two hex digits", match: "[0-9a-f]{2}" };
  refused(
    "https://x.example/team/%2e%${p}/end",
    { p: hex },
    { p: "2e" },
    /url would lead elsewhere once its parameters are filled in/,
  );
  assert.equal(
    at("https://x.example/team/%2e%${p}/end", { p: hex }, { p: "41" }),
    "https://x.example/team/%2e%41/end",
  );
  // A parameter is its own name: one called what every object has is
  // none of the template's.
  assert.throws(
    () =>
      fillTemplate(
        parse(pulls),
        Object.assign(Object.create(null), {
          repo: "me/app",
          number: "1",
          constructor: "x",
        }),
      ),
    /has no parameter constructor/,
  );
  // With a stand-in in each parameter's place a template's watch can be
  // checked without values.
  assert.deepEqual(
    templateProbe(
      parse({
        template: { description: "d", params: { p: hex, q: hex } },
        url: "https://x.example/${p}/${q}?a=${p}",
        triggers: [
          { name: "rows", items: ".row", where: { text: { equals: "${q}" } } },
        ],
      }),
    ),
    {
      url: "https://x.example/zzp0zz/zzp1zz?a=zzp2zz",
      triggers: [
        { name: "rows", items: ".row", where: { text: { equals: "${q}" } } },
      ],
    },
  );

  // What is typed must be what the parameter says, whole.
  const template = parse(pulls);
  for (const [given, pattern] of [
    [{ repo: "me/app" }, /needs --param number=…: the pull request's number/],
    [
      { repo: "me/app", number: "0" },
      /number must be the pull request's number/,
    ],
    [{ repo: "me/app/extra", number: "1" }, /repo must be the repository/],
    [
      { repo: "me/app", number: "1", branch: "main" },
      /has no parameter branch: it takes repo, number, state/,
    ],
    [{ repo: "me/app", number: 1 }, /number must be/],
    [{ repo: "me/app", number: "1", state: "a\nb" }, /state must be/],
    [{ repo: "me/app", number: "1", state: "" }, /state must be/],
  ]) {
    assert.throws(
      () => fillTemplate(template, given),
      pattern,
      JSON.stringify(given),
    );
  }
});

test("a template says only what a template may", () => {
  const refused = (definition, pattern) =>
    assert.throws(
      () => parse(definition),
      pattern,
      JSON.stringify(definition).slice(0, 120),
    );
  assert.throws(
    () => parseTemplate(Buffer.from("not json"), { name: "x" }),
    /the template is not JSON/,
  );
  refused([], /must hold a JSON object/);
  refused(
    { url: "https://x.example/", triggers: [] },
    /the template needs "template"/,
  );
  // Nothing that runs a program or acts, and nothing that is the owner's
  // to choose.
  refused(
    changed((it) => {
      it.on = { event: { exec: ["/bin/echo"] } };
    }),
    /has a field it does not take: "on"/,
  );
  refused(
    changed((it) => {
      it.afterGap = "fire";
    }),
    /has a field it does not take: "afterGap"/,
  );
  refused(
    changed((it) => {
      it.triggers[0].on = { exec: ["/bin/echo"] };
    }),
    /triggers\[0\]\.on: a template names no program/,
  );
  refused(
    changed((it) => {
      it.triggers[0].fields.name.match = "[a-z]+";
    }),
    /fields\.name\.match: a template gives no value to a program/,
  );
  refused(
    changed((it) => {
      it.triggers[0].steps = [
        { tool: "click", arguments: { selector: "button" } },
      ];
    }),
    /a template has no step that acts on the page/,
  );
  // A parameter stands only where a value is data.
  for (const change of [
    (it) => {
      it.triggers[0].items = ".check-${state}";
    },
    (it) => {
      it.triggers[0].fields.name.selector = "${state}";
    },
    (it) => {
      it.ready.selector = "#${state}";
    },
    (it) => {
      it.triggers[0].name = "${state}";
    },
    (it) => {
      it.triggers[0].fields["${state}"] = {};
    },
    (it) => {
      it.triggers[0].key = ["name", "${state}"];
    },
    (it) => {
      it.verify.checks.fields = ["${state}"];
    },
  ]) {
    refused(
      changed(change),
      /a parameter may stand only in url, urlPrefix, and the equals or includes of a where|fields must name/,
    );
  }
  refused(
    changed((it) => {
      it.url = "https://github.com/${repo}/pull/${nummer}";
    }),
    /url has \$\{nummer\}, which template\.params does not describe/,
  );
  refused(
    changed((it) => {
      it.template.params.extra = { description: "x", match: "a" };
    }),
    /template\.params\.extra is used nowhere in the template/,
  );
  // Not in the scheme, the user name, the password or the port.
  for (const url of [
    "${state}://github.com/${repo}/${number}",
    "https://${state}@github.com/${repo}/${number}",
    "https://me:${state}@github.com/${repo}/${number}",
    "https://github.com:${state}/${repo}/${number}",
  ]) {
    refused(
      changed((it) => {
        it.url = url;
      }),
      /is not an address|must be an http: or https: address|where no parameter may stand|cannot hold a user name or a password/,
    );
  }
  // Nor a user name or a password of the template's own.
  refused(
    changed((it) => {
      it.url = "https://me@github.com/${repo}/pull/${number}";
    }),
    /url cannot hold a user name or a password/,
  );
  refused(
    changed((it) => {
      it.url = "ftp://github.com/${repo}/${number}?${state}";
      delete it.urlPrefix;
      delete it.triggers[0].where;
    }),
    /url must be an http: or https: address/,
  );
  // What describes it.
  for (const [change, pattern] of [
    [(it) => delete it.template.description, /template\.description must say/],
    [
      (it) => (it.template.description = "a\u0007b"),
      /template\.description must say/,
    ],
    [
      (it) => (it.template.author = "me"),
      /template takes description, params and verified, not "author"/,
    ],
    [
      (it) => (it.template.params.Repo = it.template.params.repo),
      /a parameter's name is a lower-case letter/,
    ],
    [
      (it) => delete it.template.params.repo.match,
      /params\.repo\.match must be a pattern/,
    ],
    [
      (it) => (it.template.params.repo.match = "a)|(b"),
      /params\.repo\.match is not a regular expression/,
    ],
    [
      (it) => delete it.template.params.repo.description,
      /params\.repo\.description must say what to give/,
    ],
    [
      (it) => (it.template.params.repo.example = "me/app"),
      /params\.repo takes description, match and default/,
    ],
    [
      (it) => (it.template.params.state.default = "FAILED"),
      /params\.state\.default does not match the parameter's own match/,
    ],
    [
      (it) => (it.template.verified = { date: "yesterday", version: "0.7.0" }),
      /template\.verified must be/,
    ],
    [
      (it) => (it.verify = { other: {} }),
      /verify\.other is for a trigger the file does not have/,
    ],
    [(it) => delete it.url, /the template needs url/],
    [(it) => (it.triggers = []), /the template needs triggers/],
    [(it) => delete it.triggers, /the template needs triggers/],
  ]) {
    refused(changed(change), pattern);
  }
  assert.throws(
    () =>
      parse(
        changed((it) => {
          it.template.params = Object.fromEntries(
            Array.from({ length: 11 }, (unused, index) => [
              `p${index}`,
              { description: "x", match: "a" },
            ]),
          );
        }),
      ),
    /at most 10 parameters/,
  );
  // A verify is read the same for a template and for a watch file.
  assert.equal(readVerify(undefined, pulls.triggers), null);
  assert.deepEqual(readVerify({ checks: {} }, pulls.triggers), {
    checks: { minRead: 1 },
  });
  // A trigger without fields has its text.
  assert.deepEqual(
    readVerify({ rows: { fields: ["text"] } }, [
      { name: "rows", items: ".row" },
    ]),
    { rows: { minRead: 1, fields: ["text"] } },
  );
});

test("a template is found by its name in the home folder, then in the package, and listed with what is wrong with it", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "watch-templates-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const homeRoot = path.join(root, "home");
  const builtin = path.join(root, "builtin");
  const inHome = path.join(homeRoot, "templates");
  await mkdir(inHome, { recursive: true, mode: 0o700 });
  await mkdir(builtin);
  const write = (folder, name, definition) =>
    writeFile(
      path.join(folder, `${name}.json`),
      typeof definition === "string" ? definition : JSON.stringify(definition),
    );
  await write(builtin, "pulls", pulls);
  await write(builtin, "shipped", pulls);
  await write(
    inHome,
    "pulls",
    changed((it) => (it.template.description = "Mine")),
  );
  await write(inHome, "broken", "{");
  await write(inHome, "Not A Name", pulls);

  const find = (name) => findTemplate({ name, homeRoot, builtin });
  assert.deepEqual(await find("pulls"), {
    file: path.join(inHome, "pulls.json"),
    source: "home",
  });
  assert.deepEqual(await find("shipped"), {
    file: path.join(builtin, "shipped.json"),
    source: "builtin",
  });
  assert.equal(await find("absent"), null);
  assert.equal(await find("../builtin/pulls"), null);
  assert.equal(
    (await readTemplate((await find("pulls")).file, "pulls")).description,
    "Mine",
  );
  await assert.rejects(
    readTemplate(path.join(inHome, "absent.json"), "absent"),
    /the template could not be read \(ENOENT\)/,
  );

  const listed = await listTemplates({ homeRoot, builtin });
  assert.deepEqual(
    listed.map(({ name, source, overrides, template, error }) => ({
      name,
      source,
      overrides,
      description: template?.description,
      error,
    })),
    [
      {
        name: "broken",
        source: "home",
        overrides: undefined,
        description: undefined,
        error: "the template is not JSON",
      },
      {
        name: "pulls",
        source: "home",
        overrides: true,
        description: "Mine",
        error: undefined,
      },
      {
        name: "shipped",
        source: "builtin",
        overrides: undefined,
        description: "A pull request's checks have finished",
        error: undefined,
      },
    ],
  );
  // Without a home folder, the package's alone; and nothing is made by
  // looking.
  const bare = path.join(root, "no-home");
  assert.deepEqual(
    (await listTemplates({ homeRoot: bare, builtin })).map(({ name }) => name),
    ["pulls", "shipped"],
  );
  assert.equal(
    (await findTemplate({ name: "pulls", homeRoot: bare, builtin })).source,
    "builtin",
  );
});

test("every template the package comes with is one, verified on a day, and makes a watch the command takes", async (t) => {
  const listed = await listTemplates({
    homeRoot: path.join(tmpdir(), "no-such-home-folder"),
    builtin: BUILTIN_TEMPLATES,
  });
  assert.deepEqual(
    listed.map(({ name }) => name),
    ["chat-messages", "github-pr-checks", "gmail-from"],
  );
  // Each is in the package's file list, and the one the docs show is the
  // one the package has.
  const manifest = JSON.parse(
    await readFile(new URL("../package.json", import.meta.url), "utf8"),
  );
  const docs = await readFile(
    new URL("../docs/watch-command.md", import.meta.url),
    "utf8",
  );
  for (const { name } of listed) {
    assert.ok(manifest.files.includes(`templates/${name}.json`), name);
  }
  assert.ok(
    docs.includes(
      await readFile(
        path.join(BUILTIN_TEMPLATES, "github-pr-checks.json"),
        "utf8",
      ),
    ),
    "the docs show github-pr-checks as the package has it",
  );
  // What each is given in the docs, and a value at the edge of what its
  // patterns take.
  const examples = {
    "chat-messages": [
      { id: "AbCdEfGhIjK", account: "1" },
      { id: "a_b-C0d1E2f" },
    ],
    "github-pr-checks": [
      { repo: "me/app", number: "812" },
      { repo: "my-org/app.js", number: "1" },
    ],
    "gmail-from": [
      { sender: "billing@shop.example" },
      { sender: "o'connor+bills@shop.example", account: "2" },
    ],
  };
  const directory = await mkdtemp(path.join(tmpdir(), "watch-builtin-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const { name, template, error } of listed) {
    assert.equal(error, undefined, `${name}: ${error}`);
    assert.match(template.verified?.date ?? "", /^\d{4}-\d{2}-\d{2}$/, name);
    assert.ok(template.verify, `${name} says what it expects of its page`);
    // A watch made from it is one the command takes and the server arms,
    // and reports an item once.
    for (const [index, params] of examples[name].entries()) {
      const file = path.join(directory, `${name}-${index}.json`);
      await writeFile(file, JSON.stringify(fillTemplate(template, params)));
      const plan = await readWatchPlan([file], {});
      assert.equal(plan.template, name);
      new WatchRegistry({
        browserAdapter: createFakeManager(),
        getTools: () => new Map(),
      }).prepare(plan.arm, undefined);
      for (const trigger of plan.arm.triggers) {
        assert.equal(trigger.refire, "never", `${name}: ${trigger.name}`);
      }
    }
  }
  // A value that is no address, id or repository is refused.
  for (const [name, params] of [
    ["chat-messages", { id: "a/b" }],
    ["github-pr-checks", { repo: "me", number: "812" }],
    ["gmail-from", { sender: "two words" }],
  ]) {
    const { template } = listed.find((entry) => entry.name === name);
    assert.throws(() => fillTemplate(template, params), name);
  }
});

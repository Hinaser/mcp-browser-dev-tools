import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  COLLECTION_FETCH_MS,
  collectionNames,
  collectionPages,
  entryProblems,
  readCollection,
} from "./collection.mjs";

// The collection: what a template that someone sent in must be, and the
// page that is made from them.

const entry = {
  template: {
    description: "A row is added to a board",
    params: {
      board: {
        description: "the number of the board",
        match: "[1-9][0-9]{0,8}",
      },
    },
    verified: { date: "2026-12-13", version: "0.7.0" },
  },
  url: "https://tracker.example/board/${board}",
  ready: { selector: ".row" },
  triggers: [
    {
      name: "row",
      items: ".row",
      fields: { title: { selector: ".title" } },
      key: ["title"],
    },
  ],
  verify: { row: { minRead: 1, fields: ["title"] } },
};
const problems = (change = () => {}, name = "board-rows") => {
  const copy = structuredClone(entry);
  change(copy);
  return entryProblems(
    { name, bytes: Buffer.from(JSON.stringify(copy)) },
    { builtinNames: ["github-pr-checks"] },
  );
};

test("an entry is a template that says when it was seen to work and what it expects of its page", () => {
  assert.deepEqual(problems(), []);
  assert.match(
    problems((copy) => delete copy.template.verified)[0],
    /template\.verified must say when you last saw it work/,
  );
  assert.match(
    problems((copy) => delete copy.verify)[0],
    /verify must say what the watch expects of its page/,
  );
});

test("an entry reads one site, the one its card names, over https", () => {
  const at = (url, urlPrefix) =>
    problems((copy) => {
      copy.url = url;
      if (urlPrefix) {
        copy.urlPrefix = urlPrefix;
      }
    });
  for (const [url, urlPrefix] of [
    ["https://tracker.example/board/${board}"],
    ["https://tracker.example:8443/board/${board}"],
    ["https://tracker.example/board/${board}", "https://tracker.example"],
    ["https://tracker.example/board/${board}", "https://tracker.example/board"],
    ["https://${board}.tracker.example/", "https://${board}.tracker.example/"],
  ]) {
    assert.deepEqual(at(url, urlPrefix), [], `${url} ${urlPrefix}`);
  }
  for (const url of [
    "http://tracker.example/board/${board}",
    "https:///tracker.example/board/${board}",
    "https://tracker.example@other.example/board/${board}",
    "https://Tracker.example/board/${board}",
    "https://tracker.example?board=${board}",
    // To a browser these are 127.0.0.1, whatever the card would show.
    "https://0x7f000001/board/${board}",
    "https://2130706433/board/${board}",
    "https://127.0.0.1/board/${board}",
    "https://127.1/board/${board}",
    "https://localhost/board/${board}",
    "https://tracker.localhost/board/${board}",
    "https://tracker.example./board/${board}",
  ]) {
    assert.match(
      at(url).join("; "),
      /url must begin with https:\/\/|url cannot hold a user name/,
      url,
    );
  }
  // Where a watch goes is its user's to say, or the card's: never a
  // default that the card does not show as the site.
  assert.match(
    problems((copy) => {
      copy.url = "https://${board}.tracker.example/";
      copy.template.params.board = {
        description: "the host of the board",
        match: "[a-z0-9.]{1,40}",
        default: "localhost",
      };
    }).join("; "),
    /template\.params\.board stands in the host of url, and so has no default/,
  );
  // A default that an address would not take is found here, not by the
  // first person who leaves the value out.
  const withDefault = (value, change = () => {}) =>
    problems((copy) => {
      copy.template.params.board = {
        description: "the board",
        match: ".+",
        default: value,
      };
      change(copy);
    }).join("; ");
  for (const value of ["/all", "a/b", "..", ".", "a b", "a%2fb", "a?b"]) {
    assert.match(
      withDefault(value),
      /template\.params\.board\.default stands in an address/,
      value,
    );
  }
  for (const value of ["all", "v1.2", "a_b-c~d", "..."]) {
    assert.equal(withDefault(value), "", value);
  }
  // And one that only reads badly with what the template wrote around it,
  // or makes an address too long: the watch is made here as watch new
  // would make it, with each default in its place.
  assert.match(
    withDefault("2e", (copy) => {
      copy.url = "https://tracker.example/boards/%${board}%2e/list";
    }),
    /with its defaults, it makes no watch: url would lead elsewhere/,
  );
  assert.match(
    withDefault("a".repeat(200), (copy) => {
      copy.url = `https://tracker.example/${"${board}".repeat(11)}`;
      copy.urlPrefix = copy.url;
    }),
    /with its defaults, it makes no watch: /,
  );
  assert.match(
    withDefault("a".repeat(200), (copy) => {
      copy.url = `https://tracker.example/?q=${"${board}".repeat(330)}`;
    }),
    /with its defaults, it makes no watch: the watch file would be larger than 64 KB/,
  );
  // An escape that the template begins and a value ends.
  for (const url of [
    "https://tracker.example/boards/%${board}/list",
    "https://tracker.example/boards/%2${board}/list",
    "https://tracker.example/boards/%2g/${board}",
  ]) {
    assert.match(
      problems((copy) => {
        copy.url = url;
      }).join("; "),
      /url has a % that is not a whole escape/,
      url,
    );
  }
  // Nor what a browser takes out of an address before it reads it.
  for (const url of [
    "https://tracker.example/boards/%\t2${board}/list",
    "https://tracker.example/boards/a b/${board}",
    "https://tracker.example/boards/\u00e9/${board}",
  ]) {
    assert.match(
      problems((copy) => {
        copy.url = url;
      }).join("; "),
      /url is written in ASCII, with no space/,
      url,
    );
  }
  assert.equal(
    problems((copy) => {
      copy.url = "https://tracker.example/a%20b/${board}";
    }).join("; "),
    "",
  );
  // A value that its user gives is theirs to get right: a short one
  // stands for it, in the host too.
  assert.equal(
    problems((copy) => {
      copy.url = "https://${site}/boards/${board}";
      copy.template.params.site = {
        description: "the host of the tracker",
        match: "[a-z0-9.-]{4,60}\\.example",
      };
    }).join("; "),
    "",
  );
  // In a where, a default is data and may be anything a value may.
  assert.equal(
    withDefault("a/b c", (copy) => {
      copy.url = "https://tracker.example/boards";
      copy.triggers[0].where = { title: { includes: "${board}" } };
    }),
    "",
  );
  for (const urlPrefix of [
    "https://other.example/board",
    "http://tracker.example/board",
    "https://tracker.example.other.example/board",
    "https://tracker.example:8443/board",
  ]) {
    assert.match(
      at("https://tracker.example/board/${board}", urlPrefix).join("; "),
      /urlPrefix must be of the site of url, https:\/\/tracker\.example/,
      urlPrefix,
    );
  }
});

test("an entry's descriptions hold nothing that a shell reads as its own", () => {
  for (const [where, change] of [
    [
      "template.description",
      (copy) => {
        copy.template.description = "A row, such as $(id)";
      },
    ],
    [
      "template.params.board.description",
      (copy) => {
        copy.template.params.board.description = "the board, such as `id`";
      },
    ],
    [
      "template.params.board.description",
      (copy) => {
        copy.template.params.board.description = "the board, such as a\\b";
      },
    ],
    // A value that a description suggests is typed between single quotes:
    // one with a quote in it would end them.
    [
      "template.params.board.description",
      (copy) => {
        copy.template.params.board.description =
          "the board, such as abc' ; echo gone ; #";
      },
    ],
    [
      "template.params.board.description",
      (copy) => {
        copy.template.params.board.description = "the board\u2019s number";
      },
    ],
  ]) {
    assert.match(
      problems(change).join("; "),
      new RegExp(`${RegExp.escape(where)} must be plain words`),
    );
  }
});

test("an entry names no program, acts on nothing and runs no script, as any template", () => {
  assert.match(
    problems((copy) => {
      copy.on = { exec: ["/usr/bin/say", "row"] };
    })[0],
    /a field it does not take: "on"/,
  );
  assert.match(
    problems((copy) => {
      copy.triggers[0].on = { exec: ["/usr/bin/say", "row"] };
    })[0],
    /a template names no program/,
  );
  assert.match(
    problems((copy) => {
      copy.triggers[0].steps = [
        { tool: "click", arguments: { selector: ".row" } },
      ];
    })[0],
    /no step that acts on the page/,
  );
  assert.match(
    problems((copy) => {
      copy.triggers[0].steps = [
        {
          tool: "if",
          arguments: {
            condition: { expression: "fetch('/gone')" },
            then: [{ tool: "return", arguments: { value: 1 } }],
          },
        },
      ];
    })[0],
    /condition\.expression is not allowed/,
  );
  // What the command would refuse when the watch starts is refused here.
  assert.match(
    problems((copy) => {
      copy.triggers[0].key = ["price"];
    })[0],
    /key/,
  );
});

test("an entry asks a site's address once a minute at most", () => {
  const asking = (everyMs, fetch = {}) =>
    problems((copy) => {
      copy.triggers = [
        {
          name: "row",
          source: "fetch",
          fetch: {
            url: "/api/rows",
            ...(everyMs ? { everyMs } : {}),
            ...fetch,
          },
          items: "$.rows",
          fields: { title: { path: "$.title" } },
          key: ["title"],
        },
      ];
      delete copy.ready;
    });
  assert.deepEqual(asking(COLLECTION_FETCH_MS), []);
  assert.deepEqual(asking(undefined), []);
  assert.match(asking(10_000)[0], /more often than once a minute/);
  // Each trigger asks by itself: two share the minute.
  const two = (everyMs) =>
    problems((copy) => {
      two.triggers(copy, [everyMs, everyMs]);
    });
  two.triggers = (copy, each) => {
    copy.triggers = each.map((everyMs, index) => ({
      name: ["row", "other"][index],
      source: "fetch",
      fetch: { url: "/api/rows", everyMs },
      items: "$.rows",
      fields: { title: { path: "$.title" } },
      key: ["title"],
    }));
    delete copy.ready;
  };
  assert.match(two(COLLECTION_FETCH_MS)[0], /more often than once a minute/);
  assert.deepEqual(two(2 * COLLECTION_FETCH_MS), []);
  assert.match(
    problems((copy) => {
      two.triggers(copy, [119_900, 120_100]);
    })[0],
    /more often than once a minute/,
  );
  assert.deepEqual(
    problems((copy) => {
      two.triggers(copy, [90_000, 180_000]);
    }),
    [],
  );
  // A path of the entry's own site, and nowhere that urlPrefix keeps out.
  for (const url of ["https://tracker.example/api/rows", "//other.example/"]) {
    assert.match(
      asking(undefined, { url }).join("; "),
      /must ask a path of its site|must be a path from the site's root/,
      url,
    );
  }
  assert.match(
    asking(undefined, { outsidePrefix: true }).join("; "),
    /may not ask outside urlPrefix/,
  );
});

test("an entry's name is its file's, and not one that is taken", () => {
  assert.match(problems(undefined, "Board")[0], /the file's name must be/);
  assert.match(problems(undefined, "-rows")[0], /the file's name must be/);
  assert.match(problems(undefined, "con")[0], /the file's name must be/);
  assert.match(
    problems(undefined, "a".repeat(35))[0],
    /the file's name must be/,
  );
  assert.deepEqual(problems(undefined, "a".repeat(34)), []);
  assert.match(
    problems((copy) => {
      copy.template.description = "x".repeat(300);
      copy.padding = " ".repeat(64 * 1024);
    })[0],
    /larger than 64 KB/,
  );
  assert.match(problems(undefined, "verify")[0], /a word of the watch command/);
  assert.match(
    problems(undefined, "github-pr-checks")[0],
    /the package comes with a template called github-pr-checks/,
  );
});

test("the collection's folder holds its guide and plain template files, and nothing that would go unread", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "collection-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await writeFile(path.join(folder, "README.md"), "");
  await writeFile(path.join(folder, "b-rows.json"), "{}");
  await writeFile(path.join(folder, "a-rows.json"), "{}");
  assert.deepEqual(await collectionNames(folder), ["a-rows", "b-rows"]);

  await rm(path.join(folder, "README.md"));
  await assert.rejects(
    collectionNames(folder),
    /README\.md, the guide, is not/,
  );
  await writeFile(path.join(folder, "README.md"), "");
  await writeFile(path.join(folder, "page.html"), "");
  await assert.rejects(collectionNames(folder), /page\.html: the folder holds/);
  await rm(path.join(folder, "page.html"));
  await mkdir(path.join(folder, "more.json"));
  await assert.rejects(
    collectionNames(folder),
    /more\.json is not a plain file/,
  );
  await rm(path.join(folder, "more.json"), { recursive: true });
  // A link, to a file or to a folder (a junction where a link to a
  // folder needs a privilege).
  await mkdir(path.join(folder, "..", path.basename(folder) + "-out"));
  const outside = `${folder}-out`;
  t.after(() => rm(outside, { recursive: true, force: true }));
  await symlink(outside, path.join(folder, "c-rows.json"), "junction");
  await assert.rejects(
    collectionNames(folder),
    /c-rows\.json is not a plain file/,
  );
});

test("every template of the collection can be an entry, and none goes into the package", async () => {
  const names = await collectionNames();
  const { builtin, entries } = await readCollection();
  assert.deepEqual(
    entries.map(({ name }) => name),
    names,
  );
  assert.deepEqual(
    builtin.map(({ name }) => name),
    ["chat-messages", "github-pr-checks", "gmail-from"],
  );
  const manifest = JSON.parse(
    await readFile(new URL("../package.json", import.meta.url), "utf8"),
  );
  assert.deepEqual(
    manifest.files.filter(
      (file) =>
        file.startsWith("docs/collection") || file.startsWith("scripts"),
    ),
    [],
  );
});

test("the pages are what scripts/collection.mjs makes of the templates", async () => {
  const collection = await readCollection();
  const pages = collectionPages(collection);
  assert.deepEqual(
    [...pages.keys()],
    [
      "docs/collection.html",
      "docs/ja/collection.html",
      "docs/zh/collection.html",
    ],
  );
  for (const [file, html] of pages) {
    assert.equal(
      await readFile(new URL(`../${file}`, import.meta.url), "utf8"),
      html,
      `${file} is out of date: run node scripts/collection.mjs`,
    );
    // Every template has its card, and what a template says is text.
    for (const { name } of [...collection.entries, ...collection.builtin]) {
      assert.ok(html.includes(`<article id="${name}">`), `${file}: ${name}`);
    }
    for (const { name } of collection.entries) {
      assert.ok(
        html.includes(`collection/${name}.json" download="watch-${name}.json"`),
        name,
      );
    }
  }
});

test("no name an entry may have is an id of the page, and no command is the shell's to read", async () => {
  const { builtin } = await readCollection();
  const named = (name) => ({
    name,
    description: "Rows",
    params: { board: { description: "the board", match: "[0-9]+" } },
    watch: {
      url: "https://tracker.example/board/${board}",
      triggers: [{ name: "row" }],
    },
  });
  const entries = ["cmd-gmail-from", "add", "builtin", "community"].map(named);
  for (const html of collectionPages({ builtin, entries }).values()) {
    const ids = [...html.matchAll(/ id="([^"]*)"/g)].map(([, id]) => id);
    assert.equal(new Set(ids).size, ids.length, ids.join(" "));
    // What a Copy button copies is the commands of its own card.
    for (const [, id] of html.matchAll(/data-copy="([^"]*)"/g)) {
      assert.ok(html.includes(`<pre id="${id}">`), id);
    }
    const commands = [...html.matchAll(/<pre id="cmd\.[^"]*">([^<]*)<\/pre>/g)];
    assert.equal(commands.length, entries.length + builtin.length);
    for (const [, text] of commands) {
      assert.doesNotMatch(text, /[<>`$|;&\\"]/, text);
    }
    assert.ok(
      html.includes(
        "curl -fsSL -o watch-add.json https://hinaser.github.io/mcp-browser-dev-tools/collection/add.json\nmcp-browser-dev-tools watch new add --from ./watch-add.json --param 'board=…'</pre>",
      ),
    );
    // A trigger that names no fields reports its item's text.
    assert.ok(html.includes("<code>row</code>: <code>text</code>"));
  }
});

test("what a template says is written into the page as text", () => {
  const template = {
    name: "board-rows",
    description: 'A <b>row</b> & "more"',
    params: {
      board: { description: "<i>the board</i>", match: "[<>&]{1,3}" },
    },
    verified: { date: "2026-12-13", version: "<0.7.0>" },
    watch: {
      url: "https://tracker.example/board/${board}",
      triggers: [{ name: "row", fields: { title: {} } }],
    },
  };
  for (const html of collectionPages({
    builtin: [],
    entries: [template],
  }).values()) {
    assert.ok(html.includes("A &lt;b&gt;row&lt;/b&gt; &amp; &quot;more&quot;"));
    assert.ok(html.includes("&lt;i&gt;the board&lt;/i&gt;"));
    assert.ok(html.includes("<code>[&lt;&gt;&amp;]{1,3}</code>"));
    assert.ok(html.includes("&lt;0.7.0&gt;"));
    assert.ok(!html.includes("<b>row</b>"));
    assert.ok(!html.includes("<i>the board</i>"));
  }
});

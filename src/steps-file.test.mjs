import test from "node:test";

import assert from "node:assert/strict";

import {
  STEPS_FILE_LIMITS,
  bindParams,
  fillStepsFile,
  insideOrigins,
  parseStepsFile,
} from "./steps-file.mjs";

const ORDER = {
  url: "https://shop.example/orders/${id}?tab=${tab}",
  params: {
    id: { description: "The order's number", match: "[0-9]{1,10}" },
    tab: { default: "lines" },
    note: { default: "checked" },
  },
  steps: [
    {
      name: "the order is shown",
      tool: "expect",
      arguments: { selector: "h1", textIncludes: "Order ${id}" },
    },
    {
      tool: "if",
      arguments: {
        condition: { selector: ".banner", textIncludes: "${note}" },
        then: [
          {
            tool: "type",
            arguments: { selector: "name=Note", text: "${note} $${id}" },
          },
        ],
        elseIf: [
          {
            condition: { urlIncludes: "/orders/${id}" },
            then: [
              {
                tool: "repeat",
                arguments: {
                  steps: [
                    { tool: "click", arguments: { selector: "text=More" } },
                  ],
                  until: { selector: ".end", textEquals: "${note}" },
                },
              },
            ],
          },
        ],
        else: [
          {
            tool: "navigate",
            arguments: { url: "https://shop.example/find?q=${note}#${id}" },
          },
        ],
      },
    },
  ],
};
const parse = (file) => parseStepsFile(JSON.stringify(file));
const withStep = (step, extra = {}) => ({
  url: "https://shop.example/",
  steps: [step],
  ...extra,
});
const refused = (file, pattern) => assert.throws(() => parse(file), pattern);

test("a steps file is read with its parameters, and filled in one pass", () => {
  const file = parse(ORDER);
  assert.deepEqual(file.origins, ["https://shop.example"]);
  assert.deepEqual(Object.keys(file.params), ["id", "tab", "note"]);
  assert.equal(file.continueOnError, false);

  const values = bindParams(file, { id: "42", note: "a/b c&d=${id} $${x}" });
  assert.deepEqual(values, {
    id: "42",
    tab: "lines",
    note: "a/b c&d=${id} $${x}",
  });
  const filled = fillStepsFile(file, values);
  assert.equal(filled.url, "https://shop.example/orders/42?tab=lines");
  // As text, and never read again: a value that looks like a place, or
  // like the escape, stays as it was given.
  assert.equal(filled.steps[0].arguments.textIncludes, "Order 42");
  const branch = filled.steps[1].arguments;
  assert.equal(branch.condition.textIncludes, "a/b c&d=${id} $${x}");
  assert.equal(branch.then[0].arguments.text, "a/b c&d=${id} $${x} ${id}");
  assert.equal(branch.elseIf[0].condition.urlIncludes, "/orders/42");
  assert.equal(
    branch.elseIf[0].then[0].arguments.until.textEquals,
    "a/b c&d=${id} $${x}",
  );
  // In an address a value is one component.
  assert.equal(
    branch.else[0].arguments.url,
    "https://shop.example/find?q=a%2Fb%20c%26d%3D%24%7Bid%7D%20%24%24%7Bx%7D#42",
  );
  // The file itself is not changed by a run.
  assert.equal(ORDER.steps[0].arguments.textIncludes, "Order ${id}");
  assert.equal(filled.handlers, undefined);
});

test("a run's values are those the file declares, as it asks for them", () => {
  const file = parse(ORDER);
  assert.throws(
    () => bindParams(file, {}),
    /needs a value for id \(The order's number\): --param id=/,
  );
  assert.throws(
    () => bindParams(file, { id: "42", colour: "red" }),
    /--param colour: the file declares no parameter of that name \(it declares id, tab, note\)/,
  );
  // What is wrong is said without the value.
  for (const [value, pattern] of [
    ["4x2", /--param id does not match what the file asks of id/],
    [
      "1".repeat(STEPS_FILE_LIMITS.valueChars + 1),
      /longer than a value may be/,
    ],
    ["4\n2", /control character or a line break/],
    ["4\u00002", /control character/],
  ]) {
    assert.throws(
      () => bindParams(file, { id: value }),
      (error) => pattern.test(error.message) && !error.message.includes("4x2"),
    );
  }
  assert.throws(() => bindParams(file, { id: 42 }), /must be text/);
  // An empty value is a value.
  assert.equal(bindParams(file, { id: "7", note: "" }).note, "");
  // A value that would change the path is refused when it is put in.
  const path = parse({
    url: "https://shop.example/files/${name}/view",
    params: { name: {} },
    steps: [{ tool: "get_page_state" }],
  });
  for (const value of ["..", "."]) {
    assert.throws(
      () => fillStepsFile(path, bindParams(path, { name: value })),
      /is not the address the file wrote/,
    );
  }
  assert.equal(
    fillStepsFile(path, bindParams(path, { name: "../x" })).url,
    "https://shop.example/files/..%2Fx/view",
  );
  // Also at the end of the path, where a dot would leave the count of
  // segments as it was, and beside what the file wrote.
  for (const [url, value] of [
    ["https://shop.example/orders/${name}", "."],
    ["https://shop.example/orders/${name}", ".."],
    ["https://shop.example/${name}", ".."],
    ["https://shop.example/orders/.${name}", "."],
    ["https://shop.example/orders/${name}?x=1", ".."],
  ]) {
    const last = parse({
      url,
      params: { name: {} },
      steps: [{ tool: "get_page_state" }],
    });
    assert.throws(
      () => fillStepsFile(last, bindParams(last, { name: value })),
      /is not the address the file wrote/,
      url,
    );
  }
  // Dots that are part of a longer segment, or of the query, are data.
  const dotted = parse({
    url: "https://shop.example/files/item${name}?q=${name}",
    params: { name: {} },
    steps: [{ tool: "get_page_state" }],
  });
  assert.equal(
    fillStepsFile(dotted, bindParams(dotted, { name: ".." })).url,
    "https://shop.example/files/item..?q=..",
  );
  // An address is written as it is asked for: what would be read away,
  // or read as a slash, is refused.
  for (const url of [
    "https://shop.example/orders/${name} ",
    "https://shop.example/orders\\${name}",
    "https://shop.example/orders/${name}\t",
  ]) {
    assert.throws(
      () =>
        parse({
          url,
          params: { name: {} },
          steps: [{ tool: "get_page_state" }],
        }),
      /has a space, a control character or a backslash/,
      JSON.stringify(url),
    );
  }
  // An escape the file did not write cannot be made with a value.
  assert.throws(
    () =>
      parse({
        url: "https://shop.example/files/%${name}",
        params: { name: {} },
        steps: [{ tool: "get_page_state" }],
      }),
    /has a "%" right before a parameter/,
  );
});

test("a parameter stands only where a value is data", () => {
  const params = { id: {} };
  const use = { tool: "type", arguments: { selector: "#a", text: "${id}" } };
  const at = (step) => ({ ...withStep(step, { params }), steps: [use, step] });
  refused(
    at({ tool: "click", arguments: { selector: "text=${id}" } }),
    /steps\[1\]\.arguments\.selector has a parameter.*never be read as a locator/,
  );
  refused(
    at({ tool: "evaluate_js", arguments: { expression: "find('${id}')" } }),
    /arguments\.expression has a parameter/,
  );
  refused(
    at({ tool: "wait_for", arguments: { expression: "x === '${id}'" } }),
    /arguments\.expression has a parameter/,
  );
  refused(
    at({
      tool: "if",
      arguments: {
        condition: { selector: "#${id}" },
        then: [{ tool: "get_page_state" }],
      },
    }),
    /arguments\.condition\.selector has a parameter/,
  );
  refused(
    at({
      tool: "upload_file",
      arguments: { selector: "#f", paths: ["/tmp/${id}"] },
    }),
    /arguments\.paths\[0\] has a parameter/,
  );
  refused(
    at({ tool: "expect", arguments: { selector: "h1", message: "for ${id}" } }),
    /arguments\.message has a parameter/,
  );
  refused(
    at({
      tool: "drag",
      arguments: { selector: "#a", toSelector: "#slot-${id}" },
    }),
    /arguments\.toSelector has a parameter/,
  );
  refused(
    at({ tool: "drag", arguments: { selector: "#a", toSelector: "ref=e3" } }),
    /toSelector is a ref/,
  );
  refused(
    at({ tool: "press_key", arguments: { key: "${id}" } }),
    /arguments\.key has a parameter.*as a key/,
  );
  refused(
    at({ tool: "take_screenshot", arguments: { output: "${id}" } }),
    /arguments\.output has a parameter/,
  );
  refused(
    at({ tool: "take_screenshot", arguments: { output: "file" } }),
    /screenshot is not written to a file/,
  );
  // What is chosen and what is compared may be a value.
  parse(
    at({ tool: "select", arguments: { selector: "#speed", value: "${id}" } }),
  );
  parse(at({ tool: "wait_for", arguments: { urlIncludes: "/orders/${id}" } }));
  refused(
    at({ name: "order ${id}", tool: "get_page_state" }),
    /steps\[1\]\.name has a parameter/,
  );
  refused(
    {
      ...withStep(use, { params }),
      handlers: [
        {
          name: "banner",
          items: ".banner",
          where: { text: { includes: "${id}" } },
        },
      ],
    },
    /handlers has a parameter/,
  );
  // In an address only after the origin.
  for (const url of [
    "https://${id}.shop.example/",
    "https://shop.example:${id}/",
    "${id}://shop.example/",
    "https://shop.example${id}/",
  ]) {
    refused({ url, params, steps: [{ tool: "get_page_state" }] }, /url/);
  }
  // A place that names nothing, and a parameter that stands nowhere.
  refused(
    withStep({
      tool: "type",
      arguments: { selector: "#a", text: "${nobody}" },
    }),
    /has \$\{nobody\}, and the file declares no parameter "nobody".*\$\$\{/,
  );
  refused(
    withStep({ tool: "get_page_state" }, { params }),
    /params declares id, and nothing uses it/,
  );
  // The escape is no place, anywhere.
  const escaped = parse(
    withStep({ tool: "click", arguments: { selector: "text=$${id}" } }),
  );
  assert.equal(
    fillStepsFile(escaped, {}).steps[0].arguments.selector,
    "text=${id}",
  );
});

test("a file names tools from a fixed list, and its addresses are of its origins", () => {
  for (const tool of [
    "record_video",
    "record_trace",
    "set_network",
    "restore_session_snapshot",
    "capture_session_snapshot",
    "detach_tab",
    "close_tab",
    "get_har",
    "new_tab",
    "unwatch",
    "launch_browser",
  ]) {
    refused(withStep({ tool, arguments: {} }), /a steps file's step cannot be/);
  }
  // Also inside if and repeat.
  refused(
    withStep({
      tool: "if",
      arguments: {
        condition: { selector: "h1" },
        then: [{ tool: "record_video", arguments: { action: "start" } }],
      },
    }),
    /steps\[0\]\.arguments\.then\[0\]\.tool: a steps file's step cannot be "record_video"/,
  );
  refused(
    withStep({
      tool: "repeat",
      arguments: {
        steps: [{ tool: "set_network", arguments: {} }],
        until: { selector: "h1" },
      },
    }),
    /arguments\.steps\[0\]\.tool/,
  );
  refused(
    withStep({ tool: "take_screenshot", arguments: { path: "/tmp/a.png" } }),
    /screenshot is not written to a file/,
  );
  for (const tool of ["navigate", "reload"]) {
    for (const waitUntil of ["none", "interactive"]) {
      refused(
        withStep({
          tool,
          arguments: {
            ...(tool === "navigate" ? { url: "https://shop.example/a" } : {}),
            waitUntil,
          },
        }),
        /a steps file's navigation waits for the load/,
      );
    }
  }
  parse(
    withStep({
      tool: "navigate",
      arguments: { url: "https://shop.example/a", waitUntil: "complete" },
    }),
  );
  refused(
    withStep({ tool: "click", arguments: { selector: "ref=e12" } }),
    /is a ref, which is of the session that gave it/,
  );
  refused(
    withStep({
      tool: "navigate",
      arguments: { url: "https://other.example/" },
    }),
    /is of https:\/\/other\.example, which is not an origin of this file/,
  );
  const signIn = parse(
    withStep(
      { tool: "navigate", arguments: { url: "https://login.example/start" } },
      { origins: ["https://login.example"] },
    ),
  );
  assert.deepEqual(signIn.origins, [
    "https://shop.example",
    "https://login.example",
  ]);
  assert.equal(
    insideOrigins("https://login.example/a?b", signIn.origins),
    true,
  );
  assert.equal(
    insideOrigins("https://login.example.evil.example/", signIn.origins),
    false,
  );
  assert.equal(insideOrigins("about:blank", signIn.origins), false);
  for (const origins of [
    ["https://login.example/path"],
    ["login.example"],
    ["ftp://login.example"],
    "https://login.example",
    Array.from({ length: 6 }, (unused, index) => `https://h${index}.example`),
  ]) {
    refused(withStep({ tool: "get_page_state" }, { origins }), /origins/);
  }
});

test("what is not a steps file is refused in the file's own terms", () => {
  assert.throws(() => parseStepsFile("{"), /the steps file is not JSON/);
  assert.throws(() => parseStepsFile("[]"), /must be a JSON object/);
  refused({ steps: [{ tool: "get_page_state" }] }, /needs url/);
  refused({ url: "https://shop.example/" }, /needs steps/);
  refused({ url: "https://shop.example/", steps: [] }, /needs steps/);
  refused(
    { url: "file:///etc/passwd", steps: [{ tool: "get_page_state" }] },
    /url must be an http: or https: address/,
  );
  refused(
    {
      url: "https://user:word@shop.example/",
      steps: [{ tool: "get_page_state" }],
    },
    /must not hold a user name or a password/,
  );
  refused(
    withStep({ tool: "get_page_state" }, { on: {} }),
    /a field it does not take: "on"/,
  );
  refused(
    withStep({ tool: "get_page_state" }, { continueOnError: "yes" }),
    /continueOnError/,
  );
  refused(withStep("click"), /must be a step/);
  refused(
    withStep({ tool: "get_page_state" }, { handlers: false }),
    /handlers must be a list/,
  );
  refused(
    withStep({ tool: "get_page_state" }, { viewport: null }),
    /viewport must be an object/,
  );
  refused(
    withStep(
      { tool: "get_page_state" },
      { viewport: { width: 1, height: 1, sessionId: "x" } },
    ),
    /viewport takes no sessionId/,
  );
  refused(
    withStep({ tool: "get_page_state" }, { params: null }),
    /params must be an object/,
  );
  const use = {
    tool: "type",
    arguments: { selector: "#a", text: "${id}${Id}" },
  };
  for (const [params, pattern] of [
    [{ Id: {} }, /cannot be a parameter's name/],
    [{ id: { secret: true } }, /secret/],
    [{ id: { match: "(" } }, /match is not a pattern/],
    [{ id: { match: "" } }, /match must be a pattern/],
    [
      { id: { match: "[0-9]+", default: "abc" } },
      /params\.id\.default does not match/,
    ],
    [
      { id: { description: "x".repeat(201) } },
      /description allows at most 200/,
    ],
    [
      Object.fromEntries(
        Array.from({ length: 21 }, (unused, index) => [`p${index}`, {}]),
      ),
      /at most 20 parameters/,
    ],
    [[], /params must be an object/],
  ]) {
    refused(withStep(use, { params }), pattern);
  }
});

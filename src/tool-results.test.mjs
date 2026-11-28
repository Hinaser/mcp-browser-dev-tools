import test from "node:test";

import assert from "node:assert/strict";

import { loadConfig } from "./config.mjs";
import { McpBrowserDevToolsServer } from "./mcp-server.mjs";
import {
  callRunSteps,
  callTool,
  createFakeManager,
} from "./mcp-test-support.mjs";
import {
  elementLine,
  summarizeElement,
  summarizeWaitedElement,
} from "./tool-results.mjs";

// The description the page returns for an element, as describeElement
// builds it.
function node(fields) {
  return {
    tagName: "BUTTON",
    id: null,
    className: null,
    attributes: {},
    value: null,
    accessibleName: null,
    role: null,
    visible: true,
    disabled: false,
    checked: null,
    outerHTML: "<button>…</button>",
    ...fields,
  };
}

test("elementLine writes a control as get_snapshot does, without a ref", () => {
  assert.equal(
    elementLine(node({ role: "button", accessibleName: "Save" })),
    'button "Save"',
  );
  assert.equal(
    elementLine(
      node({ role: "button", accessibleName: "Saving…", disabled: true }),
    ),
    'button "Saving…" disabled',
  );
  assert.equal(
    elementLine(
      node({
        tagName: "INPUT",
        role: "textbox",
        accessibleName: "Email",
        value: "ada@example.com",
      }),
    ),
    'textbox "Email" value="ada@example.com"',
  );
  assert.equal(
    elementLine(
      node({
        tagName: "INPUT",
        role: "checkbox",
        accessibleName: "Weekly digest",
        checked: true,
      }),
    ),
    'checkbox "Weekly digest" checked',
  );
  assert.equal(
    elementLine(
      node({
        tagName: "DIV",
        role: "switch",
        accessibleName: "Dark mode",
        attributes: { "aria-checked": "false" },
      }),
    ),
    'switch "Dark mode" unchecked',
  );
});

test("elementLine leaves out a name that only repeats the value", () => {
  assert.equal(
    elementLine(
      node({
        tagName: "INPUT",
        role: "textbox",
        accessibleName: "ada@example.com",
        value: "ada@example.com",
      }),
    ),
    'textbox value="ada@example.com"',
  );
});

test("elementLine never writes a password, only whether it is filled", () => {
  const password = node({
    tagName: "INPUT",
    role: "textbox",
    attributes: { type: "password" },
    accessibleName: "Password",
    value: "hunter2",
  });
  assert.equal(elementLine(password), 'textbox "Password" filled');
  assert.equal(elementLine({ ...password, value: "" }), 'textbox "Password"');
});

test("elementLine names an element without a role by its tag and id or class", () => {
  assert.equal(
    elementLine(
      node({ tagName: "DIV", id: "toast", className: "ui-toast open" }),
    ),
    "div#toast",
  );
  assert.equal(
    elementLine(
      node({
        tagName: "LI",
        className: "ui-row selected",
        accessibleName: `${"long ".repeat(30)}text`,
        visible: false,
      }),
    ),
    `li.ui-row "${"long ".repeat(16)}..." hidden`,
  );
});

test("summarizeElement replaces node with element and leaves other results alone", () => {
  assert.deepEqual(
    summarizeElement({
      found: true,
      clicked: true,
      selector: "text=Save",
      node: node({ role: "button", accessibleName: "Save" }),
    }),
    {
      found: true,
      clicked: true,
      selector: "text=Save",
      element: 'button "Save"',
    },
  );
  // Only which element: a state read at the moment of the action is left
  // out, since the page may have moved on by the time the result is read.
  assert.equal(
    summarizeElement({
      found: true,
      node: node({
        role: "button",
        accessibleName: "Processing…",
        disabled: true,
      }),
    }).element,
    'button "Processing…"',
  );
  assert.equal(
    summarizeElement({
      found: true,
      node: node({
        tagName: "INPUT",
        role: "checkbox",
        accessibleName: "Weekly digest",
        checked: true,
      }),
    }).element,
    'checkbox "Weekly digest"',
  );
  assert.equal(
    summarizeElement({
      found: true,
      node: node({
        tagName: "INPUT",
        role: "textbox",
        accessibleName: "Email",
        value: "ada@example.com",
      }),
    }).element,
    'textbox "Email"',
  );
  const missing = { found: false, selector: "#gone" };
  assert.equal(summarizeElement(missing), missing);
  const other = { node: { nodeName: "DIV" } };
  assert.equal(summarizeElement(other), other);
});

test("summarizeWaitedElement writes the waited element as a line, or null", () => {
  assert.deepEqual(
    summarizeWaitedElement({
      matched: true,
      element: {
        selector: "#save",
        found: true,
        locator: { strategy: "css" },
        node: node({ role: "button", accessibleName: "Save" }),
      },
    }),
    { matched: true, element: 'button "Save"' },
  );
  assert.deepEqual(
    summarizeWaitedElement({
      matched: true,
      element: { selector: "#spinner", found: false, node: null },
    }),
    { matched: true, element: null },
  );
  const urlOnly = { matched: true, element: null };
  assert.equal(summarizeWaitedElement(urlOnly), urlOnly);
});

test("actions and waits return the element's line; inspect_element the full node", async () => {
  const manager = createFakeManager();
  const save = node({ role: "button", accessibleName: "Save" });
  manager.click = async (sessionId, selector) => ({
    selector,
    found: true,
    clicked: true,
    node: save,
  });
  manager.inspectElement = async (sessionId, selector) => ({
    selector,
    found: true,
    node: save,
  });
  manager.waitFor = async () => ({
    matched: true,
    element: { selector: "#save", found: true, node: save },
  });
  const server = new McpBrowserDevToolsServer({
    config: loadConfig({ MCP_BROWSER_TOOLS: "all" }),
    browserAdapter: manager,
  });

  const clicked = await callTool(server, "click", {
    sessionId: "session-1",
    selector: "#save",
  });
  assert.equal(clicked.result.structuredContent.element, 'button "Save"');
  assert.equal("node" in clicked.result.structuredContent, false);

  const waited = await callTool(server, "wait_for", {
    sessionId: "session-1",
    selector: "#save",
  });
  assert.equal(waited.result.structuredContent.element, 'button "Save"');

  const inspected = await callTool(server, "inspect_element", {
    sessionId: "session-1",
    selector: "#save",
  });
  assert.equal(
    inspected.result.structuredContent.node.outerHTML,
    save.outerHTML,
  );

  const batch = await callRunSteps(server, {
    sessionId: "session-1",
    steps: [
      { tool: "click", arguments: { selector: "#save" } },
      { tool: "inspect_element", arguments: { selector: "#save" } },
    ],
  });
  const [clickStep, inspectStep] = batch.result.structuredContent.steps;
  assert.equal(clickStep.result.element, 'button "Save"');
  assert.equal("node" in clickStep.result, false);
  assert.equal(inspectStep.result.node.tagName, "BUTTON");
});

export function asToolResult(value) {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(value, null, 2),
      },
    ],
    structuredContent: value,
  };
}

export function asImageToolResult({ value, images }) {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(value, null, 2),
      },
      ...images,
    ],
    structuredContent: value,
  };
}

export function moveScreenshotImage(screenshot, images) {
  if (typeof screenshot?.data !== "string") {
    return screenshot;
  }

  const { data, ...metadata } = screenshot;
  images.push({ type: "image", data, mimeType: screenshot.mimeType });
  return { ...metadata, image: images.length };
}

const ELEMENT_TEXT_LIMIT = 80;
const VALUE_ROLES = [
  "textbox",
  "searchbox",
  "combobox",
  "spinbutton",
  "slider",
];
const CHECK_ROLES = ["checkbox", "radio", "switch"];

function clipLineText(value) {
  const text =
    typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  return text.length > ELEMENT_TEXT_LIMIT
    ? `${text.slice(0, ELEMENT_TEXT_LIMIT)}...`
    : text;
}

// One line for an element, as get_snapshot writes them but without a ref:
// its role (or its tag with its id or first class), name, and state.
// Built from the full description the page returns for the element.
// Without state, only the role and name: enough to say which element.
export function elementLine(node, { state = true } = {}) {
  const tag = String(node.tagName ?? "").toLowerCase();
  const attributes = node.attributes ?? {};
  const password =
    tag === "input" &&
    String(attributes.type ?? "").toLowerCase() === "password";
  const firstClass = String(node.className ?? "")
    .split(/\s+/)
    .find(Boolean);
  const parts = [
    node.role ??
      tag + (node.id ? `#${node.id}` : firstClass ? `.${firstClass}` : ""),
  ];
  const valued =
    VALUE_ROLES.includes(node.role) &&
    typeof node.value === "string" &&
    !password;
  const name = clipLineText(node.accessibleName);
  // The accessible name of a field can fall back to its value.
  if (name && !(valued && name === clipLineText(node.value))) {
    parts.push(JSON.stringify(name));
  }
  if (!state) {
    return parts.join(" ");
  }
  if (valued) {
    parts.push(`value=${JSON.stringify(clipLineText(node.value))}`);
  }
  if (password && node.value) {
    parts.push("filled");
  }
  if (CHECK_ROLES.includes(node.role)) {
    const checked =
      typeof node.checked === "boolean" && tag === "input"
        ? node.checked
        : attributes["aria-checked"] === "true";
    parts.push(checked ? "checked" : "unchecked");
  }
  if (node.disabled) {
    parts.push("disabled");
  }
  if (node.visible === false) {
    parts.push("hidden");
  }
  return parts.join(" ");
}

// Replaces the full description of the element a tool acted on (node)
// with a line that says which element it was (element): its role and
// name, without its state. The description was read at the moment of the
// action, so a state in it, such as a button disabled while it works,
// would contradict the changes the action reports once the page has
// settled. inspect_element is the tool that returns the full description.
export function summarizeElement(result) {
  if (typeof result?.node?.tagName !== "string") {
    return result;
  }
  const { node, ...rest } = result;
  return { ...rest, element: elementLine(node, { state: false }) };
}

// The same for the element wait_for waited for: its line, or null when the
// condition held without the element being there.
export function summarizeWaitedElement(result) {
  if (!result?.element || typeof result.element !== "object") {
    return result;
  }
  const node = result.element.node;
  return {
    ...result,
    element: typeof node?.tagName === "string" ? elementLine(node) : null,
  };
}

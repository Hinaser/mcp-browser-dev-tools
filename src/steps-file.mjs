import { validateValue } from "./json-schema.mjs";
import { startsWithRef } from "./page-context.mjs";
import { matchesInFull } from "./watch-exec.mjs";

// A steps file: a batch of run_steps that the run command runs again
// without anybody at the other end. What it may hold is decided here,
// before a tab is opened: the tools its steps may name, where a parameter
// may stand, and the origins its run is held to.

export const STEPS_FILE_BYTES = 64 * 1024;
export const STEPS_FILE_LIMITS = {
  params: 20,
  descriptionChars: 200,
  matchChars: 200,
  valueChars: 2000,
  origins: 5,
  // The file once its parameters are filled in.
  filledBytes: 256 * 1024,
  matchMs: 100,
};

export const STEPS_FILE_FIELDS = [
  "url",
  "params",
  "viewport",
  "origins",
  "steps",
  "handlers",
  "continueOnError",
];

// The tools a file's steps may name. Not those that write files or start
// a program (record_video, record_trace, get_har, the session snapshot
// tools), that give the tab away (detach_tab, close_tab), or that take
// content the page would run (set_network).
export const STEPS_FILE_TOOLS = new Set([
  "navigate",
  "reload",
  "click",
  "hover",
  "drag",
  "type",
  "select",
  "press_key",
  "scroll",
  "upload_file",
  "set_viewport",
  "set_dialog_answers",
  "wait_for",
  "expect",
  "get_page_state",
  "get_snapshot",
  "read_text",
  "query_elements",
  "inspect_element",
  "take_screenshot",
  "evaluate_js",
  "sleep",
  "if",
  "repeat",
  "watch",
]);

const PARAM_NAME = /^[a-z][a-z0-9_]{0,31}$/;
// One pass over a string: "$${" is a literal "${", and "${name}" a place.
const PLACE = /\$\$\{|\$\{([^{}]*)\}/g;
// The keys under which a parameter may stand, wherever they are in a
// step's arguments: what is typed, what a check compares with, what is
// chosen. Under any other key a value could be read as something else: a
// locator (selector, toSelector), script (expression), a path, a key to
// press, where a screenshot goes.
const PLACE_KEYS = new Set([
  "text",
  "textEquals",
  "textIncludes",
  "textExcludes",
  "valueEquals",
  "valueIncludes",
  "url",
  "urlIncludes",
  "value",
  "label",
]);
// The keys that hold a locator.
const LOCATOR_KEYS = new Set(["selector", "toSelector"]);
// The keys of a step's arguments that hold steps, not data.
const STEP_LIST_KEYS = new Set(["then", "else", "steps"]);

const isObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function webOrigin(value, where) {
  let url;
  try {
    url = new URL(value);
  } catch {
    url = null;
  }
  if (!url || !["http:", "https:"].includes(url.protocol)) {
    throw new Error(`${where} must be an http: or https: address`);
  }
  if (url.username !== "" || url.password !== "") {
    throw new Error(`${where} must not hold a user name or a password`);
  }
  return url;
}

// The places of a string, in order: [{ name }] with what stands between
// them. Throws for a place that is no parameter's name.
function scanPlaces(text, where, declared) {
  const names = [];
  for (const match of text.matchAll(PLACE)) {
    if (match[0] === "$${") {
      continue;
    }
    const name = match[1];
    if (!Object.hasOwn(declared, name)) {
      throw new Error(
        `${where} has \${${name}}, and the file declares no parameter ${JSON.stringify(name)} in params. A literal \${ is written $\${`,
      );
    }
    names.push(name);
  }
  return names;
}

// A string with its places filled in: one pass, and a value that was put
// in is not read again.
function fill(text, values, encode = (value) => value) {
  return text.replace(PLACE, (whole, name) =>
    whole === "$${" ? "${" : encode(values[name]),
  );
}

// An address with places: they may stand only after the origin, and a
// value is put in as one component (encodeURIComponent), so that it is
// one path segment or one query value and nothing else of the address.
function checkAddress(text, where, declared) {
  const names = scanPlaces(text, where, declared);
  // What an address is read without, or as something else: a space at
  // its end would hide a segment from the check below, and a backslash
  // is read as a slash.
  if (/[\s\\\p{Cc}]/u.test(text)) {
    throw new Error(
      `${where} has a space, a control character or a backslash: write the address as it is asked for, with %20 for a space`,
    );
  }
  if (/%[0-9A-Fa-f]?\$\{/.test(text)) {
    throw new Error(
      `${where} has a "%" right before a parameter: with a value it could become an escape the file did not write`,
    );
  }
  // As written, with a plain word for each place: that must be an
  // address by itself, and its origin must not depend on a value.
  const stand = (word) => fill(text, new Proxy({}, { get: () => word }));
  const one = webOrigin(stand("x"), where);
  const other = webOrigin(stand("y.example"), where);
  if (one.origin !== other.origin) {
    throw new Error(
      `${where} has a parameter in its scheme, host or port: a parameter may stand only after the origin`,
    );
  }
  return {
    names,
    origin: one.origin,
    segments: one.pathname.split("/").length,
  };
}

function filledAddress(text, values, where, checked) {
  const filled = fill(text, values, encodeURIComponent);
  const url = webOrigin(filled, where);
  // The path as it was composed, before the address is read: a segment
  // that is "." or "..", however it came together, would be taken out.
  const composed = filled
    .slice(filled.indexOf("//") + 2)
    .replace(/[?#].*$/s, "")
    .split("/")
    .slice(1);
  const dots = composed.some((segment) => {
    let plain = segment;
    try {
      plain = decodeURIComponent(segment);
    } catch {
      // As written.
    }
    return plain === "." || plain === "..";
  });
  if (
    dots ||
    url.origin !== checked.origin ||
    url.pathname.split("/").length !== checked.segments
  ) {
    throw new Error(
      `${where}, with its parameters filled in, is not the address the file wrote: a value may not be "." or ".."`,
    );
  }
  return filled;
}

// Walks a step's arguments: data(value, where, key) for each string that
// is data, steps(list, where) for each list of steps inside it.
function walkArguments(value, where, key, visit) {
  if (typeof value === "string") {
    visit.data(value, where, key);
    return;
  }
  if (Array.isArray(value)) {
    if (STEP_LIST_KEYS.has(key)) {
      visit.steps(value, where);
      return;
    }
    value.forEach((each, index) =>
      walkArguments(each, `${where}[${index}]`, key, visit),
    );
    return;
  }
  if (isObject(value)) {
    for (const [name, each] of Object.entries(value)) {
      // elseIf: [{ condition, then }], whose then holds steps.
      walkArguments(each, `${where}.${name}`, name, visit);
    }
  }
}

// Reads a steps file's text. What comes back is the file as checked:
// { url, origins, params, viewport, steps, handlers, continueOnError,
// places } where places says which parameters are used. Its errors quote
// the file, which is its owner's.
export function parseStepsFile(text) {
  let file;
  try {
    file = JSON.parse(text);
  } catch (error) {
    throw new Error(`the steps file is not JSON (${error.message})`, {
      cause: error,
    });
  }
  if (!isObject(file)) {
    throw new Error("the steps file must be a JSON object");
  }
  for (const field of Object.keys(file)) {
    if (!STEPS_FILE_FIELDS.includes(field)) {
      throw new Error(
        `the steps file has a field it does not take: ${JSON.stringify(field)}. It takes ${STEPS_FILE_FIELDS.join(", ")}`,
      );
    }
  }
  if (typeof file.url !== "string") {
    throw new Error("the steps file needs url: the page its steps begin on");
  }
  if (!Array.isArray(file.steps) || file.steps.length === 0) {
    throw new Error("the steps file needs steps: at least one");
  }
  if (
    file.continueOnError !== undefined &&
    typeof file.continueOnError !== "boolean"
  ) {
    throw new Error("continueOnError must be true or false");
  }

  for (const [field, kind, ok] of [
    ["handlers", "a list of handlers", Array.isArray],
    ["viewport", "an object, as set_viewport takes it", isObject],
  ]) {
    if (file[field] !== undefined && !ok(file[field])) {
      throw new Error(`${field} must be ${kind}`);
    }
  }
  if (file.viewport?.sessionId !== undefined) {
    throw new Error("viewport takes no sessionId: the run has its own tab");
  }
  // The parameters it declares.
  const params = file.params === undefined ? {} : file.params;
  if (!isObject(params)) {
    throw new Error("params must be an object: a name for each parameter");
  }
  const limits = STEPS_FILE_LIMITS;
  if (Object.keys(params).length > limits.params) {
    throw new Error(`params allows at most ${limits.params} parameters`);
  }
  const declared = {};
  for (const [name, spec] of Object.entries(params)) {
    const where = `params.${name}`;
    if (!PARAM_NAME.test(name)) {
      throw new Error(
        `${JSON.stringify(name)} cannot be a parameter's name: a to z first, then a to z, 0 to 9 and _, at most 32 characters`,
      );
    }
    validateValue(where, spec, {
      type: "object",
      properties: {
        description: { type: "string" },
        match: { type: "string" },
        default: { type: "string" },
      },
      additionalProperties: false,
    });
    if ((spec.description ?? "").length > limits.descriptionChars) {
      throw new Error(
        `${where}.description allows at most ${limits.descriptionChars} characters`,
      );
    }
    if (spec.match !== undefined) {
      if (spec.match === "" || spec.match.length > limits.matchChars) {
        throw new Error(
          `${where}.match must be a pattern of 1 to ${limits.matchChars} characters`,
        );
      }
      try {
        new RegExp(`^(?:${spec.match})$`, "u");
        new RegExp(spec.match, "u");
      } catch {
        throw new Error(`${where}.match is not a pattern`);
      }
    }
    declared[name] = {
      description: spec.description ?? null,
      match: spec.match ?? null,
      default: spec.default ?? null,
    };
    if (spec.default !== undefined) {
      // A default that its own pattern refuses would fail every run that
      // relies on it.
      checkValue(name, spec.default, declared[name], `${where}.default`);
    }
  }

  // Where the run is held.
  const used = new Set();
  const note = (names) => names.forEach((name) => used.add(name));
  const address = checkAddress(file.url, "url", declared);
  note(address.names);
  const origins = new Set([address.origin]);
  if (file.origins !== undefined) {
    if (
      !Array.isArray(file.origins) ||
      file.origins.length > limits.origins ||
      file.origins.some((origin) => typeof origin !== "string")
    ) {
      throw new Error(
        `origins must be a list of at most ${limits.origins} origins, such as "https://login.example"`,
      );
    }
    for (const [index, origin] of file.origins.entries()) {
      const url = webOrigin(origin, `origins[${index}]`);
      if (origin !== url.origin) {
        throw new Error(
          `origins[${index}] must be an origin and nothing more: ${JSON.stringify(url.origin)}`,
        );
      }
      origins.add(url.origin);
    }
  }

  // Its steps: the tools they name, and where parameters stand.
  const addresses = [];
  const checkSteps = (steps, where) => {
    if (!Array.isArray(steps)) {
      throw new Error(`${where} must be a list of steps`);
    }
    steps.forEach((step, index) => {
      const at = `${where}[${index}]`;
      if (!isObject(step) || typeof step.tool !== "string") {
        throw new Error(`${at} must be a step: { "tool", "arguments" }`);
      }
      if (!STEPS_FILE_TOOLS.has(step.tool)) {
        throw new Error(
          `${at}.tool: a steps file's step cannot be ${JSON.stringify(step.tool)}. It can be ${[...STEPS_FILE_TOOLS].join(", ")}`,
        );
      }
      for (const [field, value] of Object.entries(step)) {
        if (field !== "arguments" && typeof value === "string") {
          if (scanPlaces(value, `${at}.${field}`, declared).length > 0) {
            throw new Error(
              `${at}.${field} has a parameter: one may stand only in a step's arguments and in url`,
            );
          }
        }
      }
      const args = step.arguments ?? {};
      if (
        step.tool === "take_screenshot" &&
        (args.path !== undefined || args.output === "file")
      ) {
        throw new Error(
          `${at}.arguments: a steps file's screenshot is not written to a file (path, or output "file"); the report has it`,
        );
      }
      if (
        (step.tool === "navigate" || step.tool === "reload") &&
        args.waitUntil !== undefined &&
        args.waitUntil !== "complete"
      ) {
        throw new Error(
          `${at}.arguments.waitUntil: a steps file's navigation waits for the load, so that where it ended is known before the next step`,
        );
      }
      if (step.tool === "navigate" && typeof args.url === "string") {
        const checked = checkAddress(args.url, `${at}.arguments.url`, declared);
        if (!origins.has(checked.origin)) {
          throw new Error(
            `${at}.arguments.url is of ${checked.origin}, which is not an origin of this file: its url's, or one of origins`,
          );
        }
        note(checked.names);
        addresses.push({ step, checked, where: `${at}.arguments.url` });
      }
      walkArguments(args, `${at}.arguments`, null, {
        steps: checkSteps,
        data: (text, place, key) => {
          if (LOCATOR_KEYS.has(key) && startsWithRef(text)) {
            throw new Error(
              `${place} is a ref, which is of the session that gave it: a steps file names its elements by a selector`,
            );
          }
          if (step.tool === "navigate" && key === "url") {
            return;
          }
          const names = scanPlaces(text, place, declared);
          if (names.length > 0 && !PLACE_KEYS.has(key)) {
            throw new Error(
              `${place} has a parameter, and a value must never be read as a locator, as script, as a path or as a key: one may stand under ${[...PLACE_KEYS].join(", ")}. Put it in the address, or check for it with textIncludes`,
            );
          }
          note(names);
        },
      });
    });
  };
  checkSteps(file.steps, "steps");
  if (file.handlers !== undefined) {
    // A handler is the file's own words throughout.
    const text = JSON.stringify(file.handlers);
    for (const match of text.matchAll(PLACE)) {
      if (match[0] !== "$${") {
        throw new Error(
          "handlers has a parameter: one may stand only in a step's arguments and in url",
        );
      }
    }
  }
  for (const name of Object.keys(declared)) {
    if (!used.has(name)) {
      throw new Error(
        `params declares ${name}, and nothing uses it: \${${name}} stands nowhere in url or in a step's arguments`,
      );
    }
  }
  return {
    url: file.url,
    address,
    origins: [...origins],
    params: declared,
    viewport: file.viewport ?? null,
    steps: file.steps,
    handlers: file.handlers ?? null,
    continueOnError: file.continueOnError === true,
  };
}

// A value as a parameter takes it. Throws in the owner's words, without
// the value.
function checkValue(name, value, spec, where = `--param ${name}`) {
  if (typeof value !== "string") {
    throw new Error(`${where} must be text`);
  }
  if (value.length > STEPS_FILE_LIMITS.valueChars) {
    throw new Error(
      `${where} is longer than a value may be (${STEPS_FILE_LIMITS.valueChars} characters)`,
    );
  }
  if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)) {
    throw new Error(`${where} has a control character or a line break`);
  }
  if (
    spec.match !== null &&
    !matchesInFull(spec.match, value, STEPS_FILE_LIMITS.matchMs)
  ) {
    throw new Error(
      `${where} does not match what the file asks of ${name} (${JSON.stringify(spec.match)})`,
    );
  }
}

// The values a run has for a file's parameters: those given, and the
// defaults for the rest. Throws for one that is missing, unknown, or
// refused.
export function bindParams(file, given = {}) {
  const values = {};
  for (const name of Object.keys(given)) {
    if (!Object.hasOwn(file.params, name)) {
      const names = Object.keys(file.params);
      throw new Error(
        `--param ${name}: the file declares no parameter of that name${names.length > 0 ? ` (it declares ${names.join(", ")})` : ""}`,
      );
    }
  }
  for (const [name, spec] of Object.entries(file.params)) {
    if (Object.hasOwn(given, name)) {
      checkValue(name, given[name], spec);
      values[name] = given[name];
    } else if (spec.default !== null) {
      values[name] = spec.default;
    } else {
      throw new Error(
        `the file needs a value for ${name}${spec.description ? ` (${spec.description})` : ""}: --param ${name}=...`,
      );
    }
  }
  return values;
}

// The file with its parameters filled in: what a run gives run_steps.
export function fillStepsFile(file, values) {
  const fillSteps = (steps) =>
    steps.map((step) => {
      if (step.arguments === undefined) {
        return step;
      }
      const filled = fillValue(step.arguments, null, step.tool);
      return { ...step, arguments: filled };
    });
  const fillValue = (value, key, tool) => {
    if (typeof value === "string") {
      return tool === "navigate" && key === "url"
        ? filledAddress(
            value,
            values,
            "a navigate step's url",
            checkAddress(value, "a navigate step's url", file.params),
          )
        : fill(value, values);
    }
    if (Array.isArray(value)) {
      return STEP_LIST_KEYS.has(key)
        ? fillSteps(value)
        : value.map((each) => fillValue(each, key, tool));
    }
    if (isObject(value)) {
      return Object.fromEntries(
        Object.entries(value).map(([name, each]) => [
          name,
          // (A navigate step's url is its own argument, not one of a
          // condition nested in another step.)
          fillValue(each, name, value === undefined ? null : tool),
        ]),
      );
    }
    return value;
  };
  const filled = {
    url: filledAddress(file.url, values, "url", file.address),
    steps: fillSteps(file.steps),
    ...(file.handlers ? { handlers: file.handlers } : {}),
    ...(file.continueOnError ? { continueOnError: true } : {}),
  };
  if (
    Buffer.byteLength(JSON.stringify(filled)) > STEPS_FILE_LIMITS.filledBytes
  ) {
    throw new Error(
      `the file with its parameters filled in is larger than ${STEPS_FILE_LIMITS.filledBytes / 1024} KB`,
    );
  }
  return filled;
}

// Whether an address is of one of a run's origins.
export function insideOrigins(address, origins) {
  try {
    return origins.includes(new URL(address).origin);
  } catch {
    return false;
  }
}

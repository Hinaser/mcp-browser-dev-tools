import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { WATCH_ACTION_LIMITS, matchesInFull } from "./watch-exec.mjs";
import { isHomeWatchName, readFileBytes, usableFolder } from "./watch-home.mjs";
import { triggersAct } from "./watches.mjs";

// Templates: watch files with places for parameters, from which the watch
// command makes a watch file ("watch new"). A parameter is what the user
// types when the watch is made, and it may stand only where a value is
// data: in the page's address, and in what a where compares with. A
// template names no program and has no step that acts: what runs or acts
// is added to the watch by its owner, never shipped.

export const TEMPLATE_BYTES = 64 * 1024;
export const TEMPLATE_LIMITS = {
  params: 10,
  descriptionChars: 300,
  matchChars: 200,
  valueChars: 200,
};

// The templates that come with the package.
export const BUILTIN_TEMPLATES = fileURLToPath(
  new URL("../templates/", import.meta.url),
);

const TEMPLATE_FIELDS = [
  "template",
  "url",
  "urlPrefix",
  "ready",
  "readyTimeoutMs",
  "triggers",
  "verify",
];
const PARAM_NAME = /^[a-z][a-z0-9_]{0,31}$/;
const PLACE = /\$\{([^{}]*)\}/g;
// What stands in for a parameter while an address is read, and a value
// written so that an address reads it back as it was written: everything
// but letters, digits, "-", ".", "_" and "~" percent-encoded.
const STAND_IN = /zzp(\d+)zz/;
const escaped = (text) =>
  encodeURIComponent(text).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
const HOST =
  /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i;

const plain = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
// Nothing a terminal would read as more than text: no control character.
const printable = (text) =>
  [...text].every((character) => {
    const code = character.codePointAt(0);
    return code > 0x1f && code !== 0x7f;
  });

// What a watch file's or a template's "verify" asks of a reading, checked:
// for a trigger's name, how many elements it must read at least and which
// fields one of them must have a value for. Throws in the owner's words.
export function readVerify(verify, triggers) {
  if (verify === undefined) {
    return null;
  }
  const named = new Map(
    (Array.isArray(triggers) ? triggers : [])
      .filter((trigger) => plain(trigger) && typeof trigger.name === "string")
      .map((trigger) => [trigger.name, trigger]),
  );
  if (!plain(verify) || Object.keys(verify).length === 0) {
    throw new Error(
      "verify must be an object with one or more of the triggers' names",
    );
  }
  const rules = {};
  for (const [name, rule] of Object.entries(verify)) {
    const trigger = named.get(name);
    if (!trigger) {
      throw new Error(`verify.${name} is for a trigger the file does not have`);
    }
    if (
      !plain(rule) ||
      Object.keys(rule).some(
        (field) => field !== "minRead" && field !== "fields",
      )
    ) {
      throw new Error(`verify.${name} takes minRead and fields`);
    }
    const { minRead = 1, fields } = rule;
    if (!Number.isInteger(minRead) || minRead < 1 || minRead > 500) {
      throw new Error(`verify.${name}.minRead must be a number from 1 to 500`);
    }
    const own = plain(trigger.fields) ? Object.keys(trigger.fields) : ["text"];
    if (
      fields !== undefined &&
      (!Array.isArray(fields) ||
        fields.length === 0 ||
        !fields.every(
          (field) => typeof field === "string" && own.includes(field),
        ))
    ) {
      throw new Error(
        `verify.${name}.fields must name one or more of the trigger's fields`,
      );
    }
    rules[name] = { minRead, ...(fields ? { fields: [...fields] } : {}) };
  }
  return rules;
}

// Every string of a value, with the path to it: keys too, since a key is
// read as a name.
function* strings(value, at) {
  if (typeof value === "string") {
    yield [value, at];
  } else if (Array.isArray(value)) {
    for (const [index, each] of value.entries()) {
      yield* strings(each, [...at, index]);
    }
  } else if (plain(value)) {
    for (const [key, each] of Object.entries(value)) {
      yield [key, [...at, key, "(name)"]];
      yield* strings(each, [...at, key]);
    }
  }
}

// Whether a string at that path is one a parameter may stand in.
function takesParams(at) {
  return (
    (at.length === 1 && (at[0] === "url" || at[0] === "urlPrefix")) ||
    (at.length === 5 &&
      at[0] === "triggers" &&
      typeof at[1] === "number" &&
      at[2] === "where" &&
      (at[4] === "equals" || at[4] === "includes"))
  );
}

// An address with parameters in it, taken apart: where each parameter
// stands. A stand-in that an address can hold anywhere is put in each
// parameter's place, and the address is read with those.
function addressPlaces(text, where) {
  if (STAND_IN.test(text)) {
    // What stands in for a parameter while the address is read.
    throw new Error(`${where} cannot hold the text zzp<number>zz`);
  }
  const names = [];
  const probe = text.replace(PLACE, (whole, name) => {
    names.push(name);
    return `zzp${names.length - 1}zz`;
  });
  let parsed;
  try {
    parsed = new URL(probe);
  } catch {
    throw new Error(`${where} is not an address`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${where} must be an http: or https: address`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error(`${where} cannot hold a user name or a password`);
  }
  const places = names.map((name, index) => {
    const token = `zzp${index}zz`;
    const part = parsed.hostname.includes(token)
      ? "host"
      : parsed.pathname.includes(token)
        ? "path"
        : parsed.search.includes(token)
          ? "query"
          : parsed.hash.includes(token)
            ? "hash"
            : null;
    if (part === null) {
      throw new Error(
        `${where} has \${${name}} where no parameter may stand: only in the host, the path, the query or what follows #`,
      );
    }
    return { name, part };
  });
  return { places, parsed };
}

// A template, read and checked. Throws what is wrong with it, in words
// that quote the template: its writer's own.
export function parseTemplate(bytes, { name }) {
  let definition;
  try {
    definition = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error("the template is not JSON");
  }
  if (!plain(definition)) {
    throw new Error("the template must hold a JSON object");
  }
  for (const field of Object.keys(definition)) {
    if (!TEMPLATE_FIELDS.includes(field)) {
      throw new Error(
        `the template has a field it does not take: ${JSON.stringify(field)}. It takes ${TEMPLATE_FIELDS.join(", ")}: what runs a program (on) or is the owner's choice (afterGap) is added to the watch that is made from it`,
      );
    }
  }
  const { template, verify, ...watch } = definition;
  if (!plain(template)) {
    throw new Error(
      'the template needs "template": { "description": ..., "params": { ... } }',
    );
  }
  for (const field of Object.keys(template)) {
    if (!["description", "params", "verified"].includes(field)) {
      throw new Error(
        `template takes description, params and verified, not ${JSON.stringify(field)}`,
      );
    }
  }
  const { description, params = {}, verified } = template;
  const { descriptionChars, matchChars, valueChars } = TEMPLATE_LIMITS;
  const text = (value, most) =>
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= most &&
    printable(value);
  if (!text(description, descriptionChars)) {
    throw new Error(
      `template.description must say in 1 to ${descriptionChars} characters what the watch reports`,
    );
  }
  if (!plain(params) || Object.keys(params).length > TEMPLATE_LIMITS.params) {
    throw new Error(
      `template.params must be an object of at most ${TEMPLATE_LIMITS.params} parameters`,
    );
  }
  const known = {};
  for (const [param, spec] of Object.entries(params)) {
    const where = `template.params.${param}`;
    if (!PARAM_NAME.test(param)) {
      throw new Error(
        `${where}: a parameter's name is a lower-case letter and up to 31 of a-z, 0-9 and _`,
      );
    }
    if (
      !plain(spec) ||
      Object.keys(spec).some(
        (field) => !["description", "match", "default"].includes(field),
      )
    ) {
      throw new Error(`${where} takes description, match and default`);
    }
    if (!text(spec.description, descriptionChars)) {
      throw new Error(`${where}.description must say what to give`);
    }
    if (!text(spec.match, matchChars)) {
      throw new Error(
        `${where}.match must be a pattern of 1 to ${matchChars} characters that the whole value must match`,
      );
    }
    try {
      new RegExp(spec.match, "u");
    } catch {
      throw new Error(
        `${where}.match is not a regular expression (it is read with the u flag)`,
      );
    }
    if (
      spec.default !== undefined &&
      !(
        text(spec.default, valueChars) &&
        matchesInFull(spec.match, spec.default, WATCH_ACTION_LIMITS.matchMs)
      )
    ) {
      throw new Error(
        `${where}.default does not match the parameter's own match`,
      );
    }
    known[param] = {
      description: spec.description,
      match: spec.match,
      ...(spec.default === undefined ? {} : { default: spec.default }),
    };
  }
  if (
    verified !== undefined &&
    !(
      plain(verified) &&
      Object.keys(verified).every((field) =>
        ["date", "version"].includes(field),
      ) &&
      typeof verified.date === "string" &&
      /^\d{4}-\d{2}-\d{2}$/.test(verified.date) &&
      text(verified.version, 40)
    )
  ) {
    throw new Error(
      'template.verified must be { "date": "2026-12-13", "version": "0.7.0" }',
    );
  }

  if (typeof watch.url !== "string") {
    throw new Error("the template needs url, the page to open");
  }
  if (!Array.isArray(watch.triggers) || watch.triggers.length === 0) {
    throw new Error("the template needs triggers, what the watch reports");
  }
  // Nothing that runs a program or acts on the page, anywhere in it.
  const triggers = Array.isArray(watch.triggers) ? watch.triggers : [];
  for (const [index, trigger] of triggers.entries()) {
    if (plain(trigger) && trigger.on !== undefined) {
      throw new Error(
        `triggers[${index}].on: a template names no program; the owner of the watch adds one`,
      );
    }
    for (const [field, spec] of Object.entries(
      plain(trigger?.fields) ? trigger.fields : {},
    )) {
      if (plain(spec) && spec.match !== undefined) {
        throw new Error(
          `triggers[${index}].fields.${field}.match: a template gives no value to a program; the owner of the watch says what an id looks like`,
        );
      }
    }
  }
  if (triggersAct(watch.triggers)) {
    throw new Error(
      "a template has no step that acts on the page (click, hover, type, select)",
    );
  }
  // A parameter stands only where a value is data.
  const used = new Set();
  for (const [string, at] of strings(watch, [])) {
    for (const [, param] of string.matchAll(PLACE)) {
      const where = at.join(".");
      if (!takesParams(at)) {
        throw new Error(
          `${where} has \${${param}}: a parameter may stand only in url, urlPrefix, and the equals or includes of a where`,
        );
      }
      if (!Object.hasOwn(known, param)) {
        throw new Error(
          `${where} has \${${param}}, which template.params does not describe`,
        );
      }
      used.add(param);
    }
  }
  for (const param of Object.keys(known)) {
    if (!used.has(param)) {
      throw new Error(
        `template.params.${param} is used nowhere in the template`,
      );
    }
  }
  for (const field of ["url", "urlPrefix"]) {
    if (typeof watch[field] === "string") {
      addressPlaces(watch[field], field);
    }
  }
  const rules = readVerify(verify, watch.triggers);
  return {
    name,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    description,
    params: known,
    ...(verified ? { verified: { ...verified } } : {}),
    watch,
    ...(rules ? { verify } : {}),
  };
}

// A template's watch as a start would check it, with a stand-in in each
// parameter's place: for telling, without values, whether what a template
// makes can be a watch at all.
export function templateProbe(template) {
  const watch = structuredClone(template.watch);
  for (const field of ["url", "urlPrefix"]) {
    if (typeof watch[field] === "string") {
      let index = 0;
      watch[field] = watch[field].replace(PLACE, () => {
        index += 1;
        return `zzp${index - 1}zz`;
      });
    }
  }
  return watch;
}

// An address with its parameters filled in. Each value is written as its
// place takes it: a host as it is, where it is one; a piece of the path,
// the query or the rest percent-encoded, a path's slashes kept. The
// result must be an address of the template's own kind, on the host the
// template and the values say and no other.
function fillAddress(text, values, where) {
  const { places, parsed } = addressPlaces(text, where);
  // Each value as it is written into its place.
  const encoded = places.map(({ name, part }) => {
    const value = values[name];
    if (part === "host") {
      if (!HOST.test(value)) {
        throw new Error(
          `${name} stands in the host of ${where}, and ${JSON.stringify(value)} is no host name`,
        );
      }
      return value.toLowerCase();
    }
    if (part === "path") {
      const segments = value.split("/");
      if (segments.some((segment) => ["", ".", ".."].includes(segment))) {
        throw new Error(
          `${name} stands in the path of ${where}, and ${JSON.stringify(value)} has an empty piece, "." or ".."`,
        );
      }
      return segments.map(escaped).join("/");
    }
    return escaped(value);
  });
  let index = 0;
  const filled = text.replace(PLACE, () => {
    index += 1;
    return encoded[index - 1];
  });
  let result;
  try {
    result = new URL(filled);
  } catch {
    throw new Error(
      `${where} is not an address once its parameters are filled in`,
    );
  }
  // The host that was meant: the template's own, with each value where
  // its parameter stood.
  const host = parsed.hostname.replace(
    new RegExp(STAND_IN.source, "g"),
    (whole, at) =>
      Number(at) < places.length
        ? values[places[Number(at)].name].toLowerCase()
        : whole,
  );
  // And the path, the query and the rest: the template's own, with each
  // value as it was written into its place. An address reads "%2e%2e" as
  // a step up and takes the piece before it away: a value that completes
  // such a piece, with what the template wrote around it, shows here.
  // (Each stand-in once, in one pass: a value may itself read like one.)
  const written = (part) =>
    part.replace(new RegExp(STAND_IN.source, "g"), (whole, at) =>
      Number(at) < encoded.length ? encoded[Number(at)] : whole,
    );
  if (
    result.protocol !== parsed.protocol ||
    result.hostname !== host ||
    result.port !== parsed.port ||
    result.username !== "" ||
    result.password !== "" ||
    result.pathname !== written(parsed.pathname) ||
    result.search !== written(parsed.search) ||
    result.hash !== written(parsed.hash)
  ) {
    throw new Error(
      `${where} would lead elsewhere once its parameters are filled in`,
    );
  }
  return filled;
}

// The watch file a template makes with these parameters: a plain watch
// file that runs by itself, with where it came from. given is what the
// user typed, by parameter. Throws in words that quote the template and
// what was typed.
export function fillTemplate(template, given) {
  const values = Object.create(null);
  for (const param of Object.keys(given)) {
    if (!Object.hasOwn(template.params, param)) {
      const names = Object.keys(template.params);
      throw new Error(
        `the template ${template.name} has no parameter ${param}${names.length > 0 ? `: it takes ${names.join(", ")}` : ": it takes none"}`,
      );
    }
  }
  for (const [param, spec] of Object.entries(template.params)) {
    const value = Object.hasOwn(given, param) ? given[param] : spec.default;
    if (value === undefined) {
      throw new Error(
        `the template ${template.name} needs --param ${param}=…: ${spec.description}`,
      );
    }
    if (
      typeof value !== "string" ||
      value.length < 1 ||
      value.length > TEMPLATE_LIMITS.valueChars ||
      !printable(value) ||
      !matchesInFull(spec.match, value, WATCH_ACTION_LIMITS.matchMs)
    ) {
      throw new Error(
        `${param} must be ${spec.description} (1 to ${TEMPLATE_LIMITS.valueChars} characters that match ${spec.match} in full)`,
      );
    }
    values[param] = value;
  }
  const fill = (text) => text.replace(PLACE, (whole, param) => values[param]);
  const watch = structuredClone(template.watch);
  for (const field of ["url", "urlPrefix"]) {
    if (typeof watch[field] === "string") {
      watch[field] = fillAddress(watch[field], values, field);
    }
  }
  for (const trigger of Array.isArray(watch.triggers) ? watch.triggers : []) {
    for (const condition of Object.values(
      plain(trigger?.where) ? trigger.where : {},
    )) {
      for (const field of ["equals", "includes"]) {
        if (typeof condition?.[field] === "string") {
          condition[field] = fill(condition[field]);
        }
      }
    }
  }
  return {
    // Not read by a run: where the watch came from, for whoever makes it
    // again when the template has changed.
    from: {
      template: template.name,
      sha256: template.sha256,
      params: { ...values },
    },
    ...watch,
    ...(template.verify ? { verify: structuredClone(template.verify) } : {}),
  };
}

// The names a folder has templates under: <name>.json in exactly that
// spelling.
async function templateNames(directory) {
  return (await readdir(directory).catch(() => []))
    .filter((entry) => entry.endsWith(".json"))
    .map((entry) => entry.slice(0, -".json".length))
    .filter(isHomeWatchName)
    .sort();
}

export function homeTemplatesDirectory(root) {
  return path.join(root, "templates");
}

async function homeTemplates(homeRoot, platform) {
  const directory = homeTemplatesDirectory(homeRoot);
  return (await usableFolder(homeRoot, platform)) &&
    (await usableFolder(directory, platform))
    ? directory
    : null;
}

// Where the template of a name is: the home folder's, which stands in
// for one of the package's of the same name, or the package's. Null when
// neither has it.
export async function findTemplate({
  name,
  homeRoot,
  platform,
  builtin = BUILTIN_TEMPLATES,
}) {
  if (!isHomeWatchName(name)) {
    return null;
  }
  const home = await homeTemplates(homeRoot, platform);
  if (home && (await templateNames(home)).includes(name)) {
    return { file: path.join(home, `${name}.json`), source: "home" };
  }
  if ((await templateNames(builtin)).includes(name)) {
    return { file: path.join(builtin, `${name}.json`), source: "builtin" };
  }
  return null;
}

// A template by its file.
export async function readTemplate(file, name) {
  let bytes;
  try {
    bytes = await readFileBytes(file, TEMPLATE_BYTES);
  } catch (error) {
    throw new Error(
      error.tooLarge
        ? `the template is larger than ${TEMPLATE_BYTES / 1024} KB`
        : `the template could not be read (${error.code})`,
      { cause: error },
    );
  }
  return parseTemplate(bytes, { name });
}

// Every template there is, in order: the package's and the home folder's,
// one of the home folder's standing in for the package's of that name.
// One that cannot be used is listed with what is wrong with it.
export async function listTemplates({
  homeRoot,
  platform,
  builtin = BUILTIN_TEMPLATES,
}) {
  const home = await homeTemplates(homeRoot, platform);
  const builtIn = await templateNames(builtin);
  const inHome = home ? await templateNames(home) : [];
  const listed = [];
  for (const name of [...new Set([...builtIn, ...inHome])].sort()) {
    const source = inHome.includes(name) ? "home" : "builtin";
    const file = path.join(source === "home" ? home : builtin, `${name}.json`);
    const entry = {
      name,
      source,
      file,
      ...(source === "home" && builtIn.includes(name)
        ? { overrides: true }
        : {}),
    };
    try {
      listed.push({ ...entry, template: await readTemplate(file, name) });
    } catch (error) {
      listed.push({ ...entry, error: error.message });
    }
  }
  return listed;
}

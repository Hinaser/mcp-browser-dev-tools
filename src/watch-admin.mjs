import { createHash, randomBytes } from "node:crypto";
import { open, stat, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { actionFields, inspectProgram, planPrograms } from "./watch-exec.mjs";
import {
  grantToken,
  readGrants,
  recordGrant,
  revokeGrants,
  samePrograms,
} from "./watch-grants.mjs";
import {
  isHomeWatchName,
  listHomeWatches,
  makeHomeFolder,
  readFileBytes,
  watchHomeRoot,
} from "./watch-home.mjs";
import { PACKAGE_VERSION } from "./package-info.mjs";
import {
  fillTemplate,
  findTemplate,
  listTemplates,
  readTemplate,
  templateProbe,
} from "./watch-templates.mjs";
import {
  forgetVerified,
  hasVerified,
  readVerified,
} from "./watch-verified.mjs";
import { actingStepCounts, isWatchName } from "./watches.mjs";
import {
  WatchNameTaken,
  inspectWatch,
  listWatchNames,
  removeWatch,
  requestWatchStop,
  replaceFile,
  watchHolder,
  watchStateRoot,
  watchStateRootIsFixed,
  withdrawWatchStop,
} from "./watch-state.mjs";

// watch ls, watch stop, watch rm and watch allow: what is kept for watch
// names, read and changed through the state directory. They never talk
// to a browser.

export const WATCH_ADMIN_COMMANDS = [
  "ls",
  "stop",
  "rm",
  "allow",
  "templates",
  "new",
];

// The largest watch file ls reads to say whether its content is allowed:
// the size a watch file may have.
const LISTED_FILE_BYTES = 64 * 1024;

const ADMIN_LIMITS = {
  // How long watch stop waits for the watcher to be gone, and how often
  // it looks. A watcher that runs programs says how long its ending may
  // take, and is waited for that long; told to stop now, it gets
  // stopNowWaitMs.
  stopWaitMs: 10_000,
  stopNowWaitMs: 20_000,
  stopPollMs: 100,
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Resolves with the exit code: 0 when it did what was asked. By then
// every line it printed was taken: the command exits right after, and a
// line that still waited for a slow reader would be lost.
export async function runWatchAdmin({ output = process.stdout, ...rest }) {
  const taken = [];
  const lines = {
    write(text) {
      taken.push(
        new Promise((resolve) => {
          try {
            output.write(text, () => resolve());
          } catch {
            // The reader has gone.
            resolve();
          }
        }),
      );
      return true;
    },
  };
  try {
    return await adminCommand({ ...rest, output: lines });
  } finally {
    await Promise.all(taken);
  }
}

async function adminCommand({
  positional,
  options = {},
  values = {},
  env = process.env,
  output,
  errorOutput = process.stderr,
  limits = {},
  // How a watch file is read, as a start reads it: the watch command's
  // own reader, handed in by it.
  readPlan = null,
  // What a start checks of a watch before it opens a tab.
  checkPlan = () => {},
  homeDirectory = os.homedir(),
  platform = process.platform,
}) {
  const { stopWaitMs, stopNowWaitMs, stopPollMs } = {
    ...ADMIN_LIMITS,
    ...limits,
  };
  const [command, ...rest] = positional;
  const say = (text) => {
    try {
      errorOutput.write(`${text}\n`);
    } catch {
      // Nobody reads the notices.
    }
  };
  // watch stop --now: without waiting for a program the watcher runs.
  const { now: nowOption, ...others } = command === "stop" ? options : {};
  const now = nowOption !== undefined;
  if (typeof nowOption === "string") {
    // The option parser gives a flag the word after it.
    rest.push(nowOption);
  }
  const root = watchStateRoot({ env, home: homeDirectory });
  if (command === "allow") {
    return allow({
      rest,
      options,
      root,
      env,
      homeDirectory,
      platform,
      readPlan,
      checkPlan,
      output,
      say,
    });
  }
  if (command === "templates" || command === "new") {
    const given = {
      rest,
      options,
      values,
      root,
      env,
      homeDirectory,
      platform,
      readPlan,
      checkPlan,
      output,
      say,
    };
    return command === "new" ? newWatch(given) : templates(given);
  }
  const [option] = Object.keys(command === "stop" ? others : options);
  if (option !== undefined) {
    say(`watch ${command} does not take --${option}`);
    return 1;
  }

  try {
    if (command === "ls") {
      if (rest.length > 0) {
        say("watch ls takes no name: it lists them all");
        return 1;
      }
      // The names that have something kept, and those that have a watch
      // file in the home folder and nothing kept yet.
      const kept = await listWatchNames(root);
      // The folder is read once, for every name.
      let inHome = {
        names: [],
        fileOf: async () => undefined,
        more: false,
        unreadable: [],
      };
      try {
        inHome = await listHomeWatches({
          root: watchHomeRoot({ env, home: homeDirectory, platform }),
          platform,
        });
      } catch (error) {
        say(`watch ls: the home folder is left out (${error.message})`);
        // What it holds is not known: no result is shown as current.
        inHome.failed = true;
      }
      if (inHome.more) {
        say(
          `watch ls: the home folder has more entries than were looked at, after ${inHome.names.length} watch files; a name with something kept is listed with its file all the same`,
        );
      }
      let grants = [];
      try {
        grants = watchStateRootIsFixed({ env, platform, home: homeDirectory })
          ? await readGrants(root)
          : [];
      } catch (error) {
        say(`watch ls: ${error.message}`);
      }
      const verified = await readVerified(root).catch(() => []);
      // A name that only watch verify knows, as a watch that is run by
      // its path and never ran, is listed for what was found.
      const names = [
        ...new Set([
          ...kept,
          ...inHome.names,
          ...verified.map((result) => result.name),
        ]),
      ].sort();
      for (const name of names) {
        const { instance: unused, ...inspected } = kept.includes(name)
          ? await inspectWatch({ root, name })
          : { name, state: "new" };
        void unused;
        const line = {
          ...inspected,
          ...(await homeFileFacts({
            file: await inHome.fileOf(name),
            // A file of the home folder that cannot be looked at.
            unreadable:
              inHome.failed === true || inHome.unreadable.includes(name),
            name,
            grants,
            verified: verified.find((result) => result.name === name),
          })),
        };
        output.write(`${JSON.stringify(line)}\n`);
        if (line.state === "dead") {
          say(
            `watch ls: the watcher named ${name} was killed; the tab it had opened may still be open in the browser`,
          );
        }
      }
      return 0;
    }

    const [name] = rest;
    if (rest.length !== 1 || !isWatchName(name)) {
      say(
        `give one watch name: mcp-browser-dev-tools watch ${command} <name> (watch ls lists them)`,
      );
      return 1;
    }

    if (command === "stop") {
      // One deadline for all of it, by a clock that does not jump. It
      // moves out once, when the watcher has said how long it may take.
      const started = performance.now();
      let waitMs = now ? stopNowWaitMs : stopWaitMs;
      let runsPrograms = false;
      const late = () => performance.now() >= started + waitMs;
      // The run to ask: the one that holds the name, once it has said
      // the same twice. A watcher that has just started holds the name a
      // moment before it says which run it is.
      let instance = null;
      for (let said = null; ;) {
        const holder = await watchHolder({ root, name });
        if (!holder.running) {
          say(`watch stop: no watcher named ${name} is running`);
          return 1;
        }
        if (holder.instance && holder.instance === said) {
          instance = said;
          runsPrograms = holder.stopWithin !== null;
          if (now) {
            waitMs = stopNowWaitMs;
          } else if (runsPrograms) {
            waitMs = holder.stopWithin * 1000;
          }
          break;
        }
        said = holder.instance;
        if (late()) {
          say(
            `watch stop: the watcher named ${name} has not said which run it is; try again`,
          );
          return 1;
        }
        await sleep(stopPollMs);
      }
      // (Not written when that run has gone this very moment.) The word
      // "now" is there before the request it goes with, so that a watcher
      // that sees the request sees both.
      if (now) {
        await requestWatchStop({ root, name, instance, now: true });
      }
      await requestWatchStop({ root, name, instance });
      // Gone when the lock is free, or when another run says it has the
      // name. A name that is held with nobody saying so is still that
      // run's: it writes its record off just before it lets go.
      for (;;) {
        await sleep(stopPollMs);
        const holder = await watchHolder({ root, name });
        if (
          !holder.running ||
          (holder.instance !== null && holder.instance !== instance)
        ) {
          // It may have gone before it saw the request.
          await withdrawWatchStop({ root, name, instance });
          say(`watch ${name}: stopped`);
          return 0;
        }
        if (late()) {
          say(
            `watch stop: the watcher named ${name} was asked to stop and is still running after ${waitMs / 1000} s${runsPrograms && !now ? `; "watch stop ${name} --now" does not wait for a program it runs` : ""}`,
          );
          return 1;
        }
      }
    }

    try {
      // What watch verify found for the name goes with it: a name whose
      // file is gone would be listed for it ever after. It goes first,
      // under the name's lock: where it cannot be forgotten now, the
      // name's saved keys are left as they are.
      const verified = await hasVerified(root, name);
      const removed = await removeWatch({
        root,
        name,
        ...(verified ? { forget: () => forgetVerified(root, name) } : {}),
      });
      // A permission is not among what is kept for a name's runs: it is
      // said where one stays, and where that could not be read, so that
      // neither "removed" nor "nothing" is read as "revoked".
      const permission = await readGrants(root).then(
        (grants) =>
          grants.some((grant) => grant.name === name)
            ? `; the permission kept with watch allow stays (watch allow --revoke ${name} takes it back)`
            : "",
        () =>
          "; whether a permission is kept with watch allow could not be read (watch allow --list)",
      );
      if (!removed) {
        say(`watch rm: nothing is kept for a watch named ${name}${permission}`);
        return 1;
      }
      say(`watch ${name}: what was kept for it is removed${permission}`);
      return 0;
    } catch (error) {
      if (error instanceof WatchNameTaken) {
        say(
          `watch rm: a watcher named ${name} is running; stop it first (watch stop ${name})`,
        );
        return 1;
      }
      throw error;
    }
  } catch (error) {
    say(
      `watch ${command}: the state directory cannot be used (${error.message}). It is ${root}; MCP_BROWSER_STATE_DIR names another`,
    );
    return 1;
  }
}

// For watch ls: the home folder's file of a name, what its content as it
// is now was allowed, and what watch verify last found for it. The file
// is read as a start reads it: never waited for, and never more of it
// than a watch file may hold.
async function homeFileFacts({ file, unreadable, name, grants, verified }) {
  // What a verify found, where the name has no file in the home folder
  // (a watch that is run by its path) as well.
  const found = (sha256) =>
    verified
      ? {
          verified: {
            ok: verified.ok,
            at: verified.at,
            version: verified.version,
            // For another content of the file than it has now, or by
            // another version of the package: to be done again.
            ...(sha256 !== verified.sha256 ||
            verified.version !== PACKAGE_VERSION
              ? { stale: true }
              : {}),
          },
        }
      : {};
  if (file === undefined) {
    // No file of the home folder to compare with: the result is for the
    // content it says. One that is there and cannot be looked at is not
    // what was checked.
    return found(unreadable ? null : verified?.sha256);
  }
  const grant = grants.find((candidate) => candidate.name === name);
  let sha256 = null;
  try {
    sha256 = createHash("sha256")
      .update(await readFileBytes(file, LISTED_FILE_BYTES))
      .digest("hex");
  } catch {
    // A file that cannot be read is allowed nothing.
  }
  const allowed =
    grant && sha256 === grant.sha256
      ? [...(grant.steps ? ["steps"] : []), ...(grant.exec ? ["exec"] : [])]
      : [];
  return {
    file,
    ...(allowed.length > 0 ? { allowed } : {}),
    ...found(sha256),
  };
}

// watch templates: every template there is, one JSON line each.
async function templates({
  rest,
  options,
  root,
  env,
  homeDirectory,
  platform,
  checkPlan,
  output,
  say,
}) {
  const [unknown] = Object.keys(options);
  if (unknown !== undefined || rest.length > 0) {
    say(
      unknown !== undefined
        ? `watch templates does not take --${unknown}`
        : "watch templates takes no name: it lists them all",
    );
    return 1;
  }
  let listed;
  try {
    listed = await listTemplates({
      homeRoot: watchHomeRoot({ env, home: homeDirectory, platform }),
      platform,
    });
  } catch (error) {
    say(`watch templates: ${error.message}`);
    return 1;
  }
  const verified = await readVerified(root).catch(() => []);
  for (const each of listed) {
    const { name, source, overrides, template } = each;
    let { error } = each;
    if (template) {
      // What it makes must be a watch a start would take: checked with a
      // stand-in for each parameter.
      try {
        checkPlan({
          acting: false,
          arm: { name: "template", tab: "own", ...templateProbe(template) },
        });
      } catch (problem) {
        error = problem.message;
      }
    }
    // The latest result among the watches that were made from it: from
    // this template as it is, or else to be taken with care.
    const here = verified
      .filter((result) => result.template === name)
      .reduce(
        (latest, result) =>
          latest === null || Date.parse(result.at) >= Date.parse(latest.at)
            ? result
            : latest,
        null,
      );
    output.write(
      `${JSON.stringify({
        type: "template",
        name,
        source,
        ...(overrides ? { overrides } : {}),
        ...(template && !error
          ? {
              description: template.description,
              params: template.params,
              ...(template.verified ? { verified: template.verified } : {}),
            }
          : { error }),
        ...(here
          ? {
              verifiedHere: {
                ok: here.ok,
                at: here.at,
                version: here.version,
                watch: here.name,
                // For the template as it was then, or by another version
                // of the package: to be done again.
                ...(here.templateSha256 !== template?.sha256 ||
                here.version !== PACKAGE_VERSION
                  ? { stale: true }
                  : {}),
              },
            }
          : {}),
      })}\n`,
    );
    if (error) {
      say(`watch templates: ${name} cannot be used: ${error}`);
    }
  }
  return 0;
}

// What the owner added to a watch that a template made, kept when the
// watch is made again: afterGap; the file's on, where the triggers are
// called what they were; and a trigger's own on with the patterns of the
// fields it takes, where the trigger reads the fields it read and tells
// its items apart as it did. An on whose input has changed is dropped,
// and said to be.
function carryOver(made, old) {
  const dropped = [];
  const result = { ...made };
  if (old.afterGap !== undefined) {
    result.afterGap = old.afterGap;
  }
  const list = (triggers) => (Array.isArray(triggers) ? triggers : []);
  const names = (triggers) =>
    list(triggers)
      .map((trigger) => trigger?.name)
      .sort();
  // A value as one text, whatever order its members were written in.
  const text = (value) =>
    JSON.stringify(value, (key, member) =>
      member !== null && typeof member === "object" && !Array.isArray(member)
        ? Object.fromEntries(
            Object.entries(member).sort(([one], [other]) =>
              one < other ? -1 : one > other ? 1 : 0,
            ),
          )
        : member,
    );
  if (old.on !== undefined) {
    if (text(names(made.triggers)) === text(names(old.triggers))) {
      result.on = old.on;
    } else {
      dropped.push("on");
    }
  }
  // A trigger's fields without the patterns the owner gave them, and
  // what tells its items apart, as the watch reads it.
  const fieldsOf = (trigger) => trigger.fields ?? { text: {} };
  const bare = (trigger) =>
    Object.fromEntries(
      Object.entries(fieldsOf(trigger)).map(([field, spec]) => {
        const { match: unused, ...rest } = spec ?? {};
        void unused;
        return [field, rest];
      }),
    );
  const keyOf = (trigger) => trigger.key ?? Object.keys(fieldsOf(trigger));
  result.triggers = list(made.triggers).map((trigger) => {
    const before = list(old.triggers).find(
      (candidate) => candidate?.name === trigger.name,
    );
    if (before?.on === undefined) {
      return trigger;
    }
    if (
      text(bare(before)) !== text(bare(trigger)) ||
      JSON.stringify(keyOf(before)) !== JSON.stringify(keyOf(trigger))
    ) {
      dropped.push(`triggers.${trigger.name}.on`);
      return trigger;
    }
    // The trigger as the template has it now, with the owner's pattern
    // on each field that had one: the fields stay in the template's
    // order, which is what tells the items apart where no key is given.
    // (A trigger without fields has its text: written out where the
    // owner gave that a pattern.)
    const patterned = Object.values(before.fields ?? {}).some(
      (spec) => typeof spec?.match === "string",
    );
    const fields = trigger.fields ?? (patterned ? { text: {} } : undefined);
    return {
      ...trigger,
      ...(fields === undefined
        ? {}
        : {
            fields: Object.fromEntries(
              Object.entries(fields).map(([field, spec]) => [
                field,
                typeof before.fields?.[field]?.match === "string"
                  ? { ...spec, match: before.fields[field].match }
                  : spec,
              ]),
            ),
          }),
      on: before.on,
    };
  });
  for (const before of list(old.triggers)) {
    if (
      before?.on !== undefined &&
      !names(made.triggers).includes(before.name)
    ) {
      dropped.push(`triggers.${before.name}.on`);
    }
  }
  // What differs from the file as it was, by its fields: as it is
  // written, since the order of a trigger's fields can be what tells its
  // items apart.
  const changed = [
    ...new Set([...Object.keys(old), ...Object.keys(result)]),
  ].filter(
    (field) => JSON.stringify(old[field]) !== JSON.stringify(result[field]),
  );
  return { result, dropped, changed };
}

// Takes a file of this command's own away: tried again for a while where
// another program has it open (Windows), and said where it stays. made
// is what the file was when this command created it: a file of that name
// that is another one by now is someone else's, and is left alone.
async function removeFile(file, made, what, say) {
  const giveUpAt = Date.now() + 1000;
  for (;;) {
    try {
      const now = await stat(file, { bigint: true });
      if (now.dev !== made.dev || now.ino !== made.ino) {
        return;
      }
      await unlink(file);
      return;
    } catch (error) {
      if (error.code === "ENOENT") {
        return;
      }
      if (Date.now() > giveUpAt) {
        say(
          `watch new: ${file}, ${what}, could not be removed (${error.code}); remove it yourself`,
        );
        return;
      }
      await sleep(25);
    }
  }
}

// watch new <name> --from <template> --param k=v: makes a watch file from
// a template, in the home folder's watches unless --out names a place.
async function newWatch({
  rest,
  options,
  values,
  env,
  homeDirectory,
  platform,
  readPlan,
  checkPlan,
  output,
  say,
}) {
  const usage =
    "mcp-browser-dev-tools watch new <name> --from <template or path> [--param name=value]... [--out FILE] [--replace] (watch templates lists the templates)";
  const { from, param, out, replace, ...others } = options;
  const [unknown] = Object.keys(others);
  const words = [...rest];
  if (typeof replace === "string") {
    // The option parser gives a flag the word after it.
    words.push(replace);
  }
  const [name] = words;
  if (
    unknown !== undefined ||
    words.length !== 1 ||
    typeof from !== "string" ||
    (out !== undefined && typeof out !== "string") ||
    (param !== undefined &&
      !(values.param ?? []).every((each) => typeof each === "string"))
  ) {
    say(
      unknown !== undefined
        ? `watch new does not take --${unknown}: ${usage}`
        : `give ${usage}`,
    );
    return 1;
  }
  if (!isHomeWatchName(name)) {
    say(
      "watch new: a watch's name is 1 to 40 characters of a-z, 0-9, - and _, not beginning with -, and none of the names Windows keeps for devices",
    );
    return 1;
  }
  // Each parameter once, split at the first "=" only. By its own name
  // and nothing else: a parameter may be called what every object has.
  const given = Object.create(null);
  for (const each of param === undefined ? [] : (values.param ?? [param])) {
    const at = each.indexOf("=");
    const key = at === -1 ? each : each.slice(0, at);
    if (at === -1 || Object.hasOwn(given, key)) {
      say(
        at === -1
          ? `watch new: --param takes name=value, not ${JSON.stringify(each)}`
          : `watch new: --param ${key} was given more than once`,
      );
      return 1;
    }
    given[key] = each.slice(at + 1);
  }

  try {
    const homeRoot = watchHomeRoot({ env, home: homeDirectory, platform });
    // A template by its name, the home folder's or the package's. A
    // bare name is never a file of the working directory: one elsewhere
    // is given by a path, which says where it comes from.
    const named = isHomeWatchName(from)
      ? await findTemplate({ name: from, homeRoot, platform })
      : null;
    if (isHomeWatchName(from) && named === null) {
      throw new Error(
        `no template is called ${from} (watch templates lists them; one elsewhere is given by its path, as ./${from}.json)`,
      );
    }
    const template = await readTemplate(
      named?.file ?? from,
      named ? from : path.basename(from, ".json"),
    ).catch((error) => {
      throw new Error(
        named
          ? `the template ${from} (${named.file}) cannot be used: ${error.message}`
          : error.message,
        { cause: error },
      );
    });
    if (!isHomeWatchName(template.name)) {
      throw new Error(
        "the template's file must be called as a watch may be: <name>.json",
      );
    }
    let made = fillTemplate(template, given);
    const file =
      out ??
      path.join(
        await makeHomeFolder({ root: homeRoot, folder: "watches", platform }),
        `${name}.json`,
      );
    let dropped = [];
    let changed = [];
    let old = null;
    if (replace !== undefined) {
      try {
        old = JSON.parse(
          (await readFileBytes(file, LISTED_FILE_BYTES)).toString("utf8"),
        );
      } catch (error) {
        if (error.code !== "ENOENT") {
          throw new Error(
            `the watch file that is there could not be read to keep what was added to it (${error.code ?? "it is not JSON"}); remove it, or give another name`,
            { cause: error },
          );
        }
      }
      if (old !== null) {
        ({ result: made, dropped, changed } = carryOver(made, old));
      }
    }
    const text = `${JSON.stringify(made, null, 2)}\n`;
    // What is written is a watch a start would take: checked as one, in a
    // place of its own beside where it goes, which is taken away again
    // whatever happens.
    const draft = `${file}.${randomBytes(6).toString("hex")}.new`;
    const handle = await open(draft, "wx", 0o600);
    // From here on the draft is this command's own to take away.
    const draftMade = await handle.stat({ bigint: true });
    try {
      try {
        await handle.writeFile(text);
        await handle.sync();
      } finally {
        await handle.close();
      }
      checkPlan(
        await readPlan(
          [draft],
          { "dry-run": true, name },
          { env, homeDirectory },
        ),
      );
    } finally {
      await removeFile(
        draft,
        draftMade,
        "which holds the watch file as it was being checked",
        say,
      );
    }
    if (replace !== undefined) {
      // Whole, or not at all, in place of what was there.
      await replaceFile(file, text);
    } else {
      // Never over a file that is there: made only where the name is
      // free, and taken away again if it could not be written whole.
      let handle;
      try {
        handle = await open(file, "wx", 0o600);
      } catch (error) {
        throw error.code === "EEXIST"
          ? new Error(
              `${file} is there already; --replace makes it again from the template and keeps the on and afterGap that were added to it`,
              { cause: error },
            )
          : error;
      }
      let made = null;
      try {
        made = await handle.stat({ bigint: true });
        await handle.writeFile(text);
        await handle.sync();
        await handle.close();
      } catch (error) {
        await handle.close().catch(() => {});
        if (made !== null) {
          await removeFile(
            file,
            made,
            "which could not be written whole and is no watch file",
            say,
          );
        } else {
          say(
            `watch new: ${file} could not be written whole and may be left as it is; look at it`,
          );
        }
        throw error;
      }
    }
    output.write(
      `${JSON.stringify({
        type: "watch",
        name,
        file,
        from: made.from,
        ...(old !== null ? { replaced: true, changed } : {}),
        ...(dropped.length > 0 ? { dropped } : {}),
      })}\n`,
    );
    for (const each of dropped) {
      say(
        `watch new: ${each} was not kept: what it is given has changed with the template. Add it again once you have looked at the new file`,
      );
    }
    // By its own path where it is not in the home folder, and under the
    // name it was made for.
    say(
      `watch new: ${file} is made from the template ${template.name}. Try it: mcp-browser-dev-tools watch verify ${out === undefined ? name : `<that file> --name ${name}`}`,
    );
    return 0;
  } catch (error) {
    say(`watch new: ${error.message}`);
    return 1;
  }
}

// watch allow: shows what a watch file may do, and records the permission
// for its name and content once the value that was shown is given back.
async function allow({
  rest,
  options,
  root,
  env,
  homeDirectory,
  platform,
  readPlan,
  checkPlan,
  output,
  say,
}) {
  const usage =
    "mcp-browser-dev-tools watch allow <file or name> [--name N] [--confirm VALUE], watch allow --list, or watch allow --revoke <name, id or hash>";
  const { confirm, name, list, revoke, ...others } = options;
  const [unknown] = Object.keys(others);
  if (unknown !== undefined) {
    say(`watch allow does not take --${unknown}: ${usage}`);
    return 1;
  }
  const print = (line) => output.write(`${JSON.stringify(line)}\n`);
  const unusable = (error) => {
    say(
      `watch allow: the state directory cannot be used (${error.message}). It is ${root}; MCP_BROWSER_STATE_DIR names another`,
    );
    return 1;
  };
  // A folder of the working directory is not where the user's word is
  // kept: a repository could bring one along, permissions and all.
  if (!watchStateRootIsFixed({ env, platform, home: homeDirectory })) {
    say(
      "watch allow: a state directory that is given by a relative path keeps no permissions; give MCP_BROWSER_STATE_DIR (or the variable the state directory comes from) a full path",
    );
    return 1;
  }

  if (list !== undefined || revoke !== undefined) {
    if (
      rest.length > 0 ||
      confirm !== undefined ||
      name !== undefined ||
      (list !== undefined && (list !== true || revoke !== undefined)) ||
      (revoke !== undefined && typeof revoke !== "string")
    ) {
      say(`give ${usage}`);
      return 1;
    }
    try {
      if (list !== undefined) {
        for (const grant of await readGrants(root)) {
          print({ type: "grant", ...grant });
        }
        return 0;
      }
      const removed = await revokeGrants(root, revoke);
      if (removed.length === 0) {
        say(`watch allow: nothing is allowed under ${revoke}`);
        return 1;
      }
      for (const grant of removed) {
        say(
          `watch allow: the watch named ${grant.name} is no longer allowed (a watcher that is running goes on: watch stop ${grant.name})`,
        );
      }
      return 0;
    } catch (error) {
      return unusable(error);
    }
  }

  const [word] = rest;
  if (
    rest.length !== 1 ||
    (confirm !== undefined && typeof confirm !== "string") ||
    (name !== undefined && typeof name !== "string")
  ) {
    say(`give ${usage}`);
    return 1;
  }

  // Read as a start reads it. A dry run needs no permission, so the file
  // is read whatever was allowed before.
  let plan;
  const programs = [];
  try {
    plan = await readPlan(
      [word],
      { "dry-run": true, ...(name === undefined ? {} : { name }) },
      { env, homeDirectory },
    );
    // Nothing is allowed that a start would refuse: a file that cannot
    // run must not take the place of a grant for one that can.
    checkPlan(plan);
    for (const { route, label, exec, action } of planPrograms(
      plan.on,
      plan.actions,
    )) {
      try {
        const found = await inspectProgram(exec[0], { platform });
        programs.push({
          on: route,
          path: found.path,
          sha256: found.sha256,
          // As the file has them: a field's name in braces is where that
          // field's value goes, when it is an id that matches its pattern.
          arguments: exec.slice(1),
          ...(action && action.env.length > 0
            ? {
                env: Object.fromEntries(
                  action.env.map(([variable, part]) => [
                    variable,
                    part.field === undefined ? part.text : `{${part.field}}`,
                  ]),
                ),
              }
            : {}),
          ...(action
            ? {
                fromPage: Object.fromEntries(
                  actionFields(action).map((field) => [
                    field,
                    action.match[field],
                  ]),
                ),
                stdin: action.stdin,
              }
            : {}),
        });
      } catch (error) {
        if (!error.refused) {
          throw error;
        }
        throw new Error(
          `the program of ${label}, ${exec[0]}, cannot be used: ${error.message}`,
          { cause: error },
        );
      }
    }
  } catch (error) {
    say(`watch allow: ${error.message}`);
    return 1;
  }
  const asked = {
    name: plan.name,
    sha256: plan.sha256,
    steps: plan.acting,
    exec: programs.length > 0,
    programs,
  };
  // What is shown: where the file really is, the pages it opens, and
  // everything it may do beyond reading them.
  const shown = {
    type: "grant",
    name: plan.name,
    // Where the file really is: the path it was read by.
    file: plan.realFile,
    sha256: plan.sha256,
    url: plan.arm.url,
    ...(plan.arm.urlPrefix === undefined
      ? {}
      : { urlPrefix: plan.arm.urlPrefix }),
    ...(plan.acting ? { steps: actingStepCounts(plan.arm.triggers) } : {}),
    ...(programs.length > 0 ? { programs } : {}),
  };
  if (!asked.steps && !asked.exec) {
    print({ ...shown, allowed: false });
    say(
      `watch allow: the watch file needs no permission: none of its steps acts on the page, and it starts no program`,
    );
    return confirm === undefined ? 0 : 1;
  }
  // The value that stands for all of that. Given back, it says that what
  // is allowed is what was shown: the name, the file, and each program as
  // it was found then.
  const token = grantToken(asked);
  try {
    if (confirm === undefined) {
      const held = (await readGrants(root)).find(
        (grant) =>
          grant.name === asked.name &&
          grant.sha256 === asked.sha256 &&
          grant.steps === asked.steps &&
          grant.exec === asked.exec &&
          samePrograms(grant.programs, programs),
      );
      print({ ...shown, confirm: token, allowed: Boolean(held) });
      say(
        held
          ? `watch allow: the watch named ${plan.name} is allowed all of the line above already; nothing was changed. watch allow --revoke=${plan.name} takes that back`
          : `watch allow: nothing was changed. The line above is what the watch named ${plan.name} may do beyond reading its page. If that is what you want, give the same command again with --confirm ${token}`,
      );
      return 0;
    }
    if (confirm !== token) {
      say(
        `watch allow: --confirm takes the value that watch allow shows for the file and its programs as they are now: ${token}. Nothing was allowed`,
      );
      return 1;
    }
    const grant = await recordGrant(root, asked);
    print({ ...shown, confirm: token, allowed: true, id: grant.id });
  } catch (error) {
    return unusable(error);
  }
  say(
    `watch allow: the watch named ${plan.name} may run with this content without --allow-steps or --allow-exec, until its file${programs.length > 0 ? " or one of its programs" : ""} changes. watch allow --revoke=${plan.name} takes that back`,
  );
  return 0;
}

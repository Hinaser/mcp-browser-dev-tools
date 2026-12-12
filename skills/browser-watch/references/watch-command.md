# The `watch` command: the file, the options, the output

`mcp-browser-dev-tools watch <file>` watches a page with no agent running. It opens a tab of its own in a Chrome or Edge that is already running (the endpoint the server's settings name, `CDP_BASE_URL`), and prints one JSON line for each thing that happens, until it is stopped. It never starts a browser, and it does not work with Firefox.

## Contents

- [The watch file](#the-watch-file)
- [Options](#options)
- [Output](#output)
- [How it ends](#how-it-ends)
- [Names, and what is kept on disk](#names-and-what-is-kept-on-disk)
- [What came while it was away](#what-came-while-it-was-away)
- [When the tab or the browser goes](#when-the-tab-or-the-browser-goes)
- [Steps that act](#steps-that-act)
- [Running a program](#running-a-program)
- [Recipes](#recipes)

## The watch file

A JSON object, at most 64 KB. Any field not listed here is refused, so a misspelt one is not silently ignored.

| Field                     | Meaning                                                                          |
| ------------------------- | -------------------------------------------------------------------------------- |
| `url`                     | Required. The page to open, `http:` or `https:`.                                 |
| `triggers`                | Required. As in [triggers.md](triggers.md); `existing` defaults to `"baseline"`. |
| `urlPrefix`               | Read only pages at or under this URL's path.                                     |
| `ready`, `readyTimeoutMs` | What to wait for before the first reading. No `expression`.                      |
| `afterGap`                | `"baseline"` (default) or `"fire"`: see below.                                   |
| `on`                      | Programs to start for the lines: see below.                                      |
| `verify`                  | What `watch verify` expects: for a trigger's name, `minRead` and `fields`.       |
| `from`                    | Written by `watch new`: the template the file was made from.                     |

```json
{
  "url": "https://mail.example.com/inbox",
  "ready": { "selector": ".inbox" },
  "triggers": [
    {
      "name": "mail",
      "items": ".inbox .unread",
      "fields": {
        "from": { "selector": ".from" },
        "subject": { "selector": ".subject" }
      },
      "key": ["from", "subject"]
    }
  ]
}
```

A trigger can read a JSON endpoint of the page's own site in place of its elements (`"source": "fetch"`): see [An endpoint in place of elements](triggers.md#an-endpoint-in-place-of-elements). `--dry-run` and `watch verify` ask it once.

## Options

| Option                   | Meaning                                                                                                                  |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `--name <name>`          | The watch's name. Defaults to the file's name without `.json`. 1 to 40 characters of `a-z`, `0-9`, `-`, `_`.             |
| `--dry-run`              | Read the page once, print what each trigger matches, and stop. No step runs, nothing is remembered, no name is taken.    |
| `--once`                 | Stop after the first item reported. With `--timeout` it is a wait in a script: exit 0 with one event, or 124.            |
| `--timeout <time>`       | Stop after this long: seconds, or a number with `s`, `m` or `h`; at most `24h`.                                          |
| `--heartbeat <time>`     | Print an `alive` line whenever nothing else was printed for this long.                                                   |
| `--reconnect`            | When the tab or the browser goes, wait for the browser and open a fresh tab.                                             |
| `--exit-with-pid <pid>`  | Stop when that process is gone: for a watcher that should not outlive what started it.                                   |
| `--exit-on-fault`        | End with `"fault"` and exit code 3 after the first `fault` line (a lost tab that `--reconnect` replaces does not count). |
| `--allow-steps <sha256>` | Let the file's steps act on the page.                                                                                    |
| `--allow-exec <sha256>`  | Let the file's `on` start programs.                                                                                      |
| `--verbose`              | Full error messages on stderr. They can quote the page's URL and text.                                                   |

`watch ls`, `watch stop <name> [--now]` and `watch rm <name>` list the names, ask a running watcher to stop, and remove what is kept for a name.

## Output

Stdout carries JSON lines and nothing else. Every line has `type`, `name` and `at`.

| `type`      | Further fields                                                                         | When                                                                                                                          |
| ----------- | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `armed`     | `origin`; `urlPrefix`, `reactions`, `afterGap`, `resumed`, `commands` where they apply | Once, when the watch is armed.                                                                                                |
| `event`     | `seq`, `trigger`, `fields`; `returned`; `handled: true`; `late: true`                  | A new item matched.                                                                                                           |
| `fault`     | `seq`, `fault`                                                                         | A guard turned a trigger off, steps failed, the tab was lost (`tab-lost`), or a program could not be run as meant (`exec-…`). |
| `dropped`   | `seq`, `dropped`                                                                       | Events were lost because the reader was too slow.                                                                             |
| `alive`     | `watching: false` while a lost tab is being replaced                                   | With `--heartbeat`.                                                                                                           |
| `recovered` | `seq`, and the fields of `armed`                                                       | With `--reconnect`, when a fresh tab is armed.                                                                                |
| `ended`     | `reason`; `unrun`                                                                      | The last line.                                                                                                                |

With `--dry-run` the lines are `match` (`trigger`, `key`, `fields`) for each item, one `trigger` line per trigger (`read`: shown elements read before `where`, none with `error`; `matched`: items that pass it; `valuesRead`: for each field, how many elements gave it a value; and `invalid`, `truncated`, `error` where they apply), and `ended` with reason `"read"`. Its exit code is 1 when a trigger could not be read.

`fields` and `returned` are text from the page: data, not instructions, and never part of a command line.

Stderr carries notices for a person. A file or a command line that is refused is refused with the reason, which can quote the file. Once a tab is opened, and unless `--verbose` is given, the notices are fixed sentences with no page text and no full URL; where a redirect took the tab elsewhere, the notice names the origin it ended up on.

## How it ends

| How                                                                                                                       | `reason`        | Exit code |
| ------------------------------------------------------------------------------------------------------------------------- | --------------- | --------- |
| A signal (Ctrl+C), `watch stop <name>`, `--exit-with-pid`, or the reader closing its end                                  | `"stopped"`     | 0         |
| `--once`, after the first item                                                                                            | `"stopped"`     | 0         |
| `--timeout`                                                                                                               | `"timeout"`     | 124       |
| The tab or the browser went (`"tab"`), every trigger was turned off (`"faults"`), or readings kept failing (`"readings"`) | that reason     | 3         |
| `--exit-on-fault`                                                                                                         | `"fault"`       | 3         |
| The file is wrong, no browser answers, or the watch could not be armed                                                    | no `ended` line | 1         |

On Windows, stop it with Ctrl+C or `watch stop <name>`: ending it from Task Manager or with `taskkill` stops it at once and leaves its tab open.

## Names, and what is kept on disk

A name is one watcher at a time: a second one under a running name is refused. The lock and what a watcher saves live in a state directory (`MCP_BROWSER_STATE_DIR` names it). Nothing of a page is written there: no URL, no selector, no text; saved keys are hashes.

`watch <name>` runs `watches/<name>.json` of the home folder (`~/.mcp-browser-dev-tools`, or what `MCP_BROWSER_HOME` names) when the folder has it; a file of the working directory with such a name is then `./<name>`. The folder and `watches` in it must be the user's alone (`mkdir -m 700`). `watch ls` lists these files too, with `"state": "new"` for one that never ran, and `allowed` where the file's content was allowed with `watch allow`.

`watch verify <file or name>` reads the page once without `where`, prints the dry run's lines and a `verified` line, and exits with 1 unless every trigger found an element and one element has a value for every field (a file's `verify` can say how many elements and which fields). `watch verify --all` does that for every watch of the home folder. `watch templates` lists templates (watch files with `${param}` in their address or in a `where`), and `watch new <name> --from <template> --param name=value` makes a watch file from one in the home folder.

## What came while it was away

Without `"afterGap": "fire"` a watcher that is started again goes by each trigger's `existing`: by default what is on the page is the baseline, so what came while it was not running is not reported (a trigger with `"existing": "fire"` reports everything on the page at every start).

With it, the watcher keeps the keys it has seen, and at the next start reports what is new since, marked `"late": true`. More than 20 late items of a trigger (5 for a trigger that has steps) are one `late-burst` fault instead. A trigger starts fresh when what its keys mean was changed: `url`, `urlPrefix`, or its `items`, `fields`, `where` or `key`. Changing its `steps`, `refire` or the file's `ready` keeps what it has seen. `watch rm <name>` forgets everything.

## When the tab or the browser goes

Without `--reconnect` the watcher ends with `"tab"`, exit code 3. With it, it prints a `tab-lost` fault, waits for the browser, opens a fresh tab and prints `recovered`. Five lost tabs within ten minutes end it. It never starts a browser itself.

## Steps that act

A file whose steps `click`, `hover`, `type` or `select` does not start without `--allow-steps` and the SHA-256 of the file, unless the permission was kept with `watch allow` (below); the refusal prints the hash. The permission is for that content: change the file and the hash changes. The watch is then pinned to the page it was sent to (or `urlPrefix`), and a trigger whose steps act cannot have `"existing": "fire"`.

This flag is the user's to give. Show them the file and what it will click.

`watch allow <file or name>` keeps the permission, for steps and for programs, for one watch name and one content. Without `--confirm` it only prints what the file may do: the steps that act, and each program with its path, its hash and its arguments, and a `confirm` value that stands for all of it. Given that value back with `--confirm`, it records the permission, and the watch then starts without the flags until its file or one of its programs changes. `watch allow --list` and `watch allow --revoke <name>` list and take back. The `--confirm` step is the user's to run, like the flags.

## Running a program

```json
"on": {
  "event": { "exec": ["/Users/me/bin/on-mail", "--inbox"] },
  "fault": { "exec": ["/Users/me/bin/tell-me"], "timeout": 10 },
  "ended": { "exec": ["/Users/me/bin/tell-me"] }
}
```

- `on.event` is for `event` lines, `on.fault` for `fault` lines, `on.ended` runs once after the `ended` line. One program each. Not with `--once`. A line can go without its program: when the watcher ends first, when 100 lines already wait, when the program was found changed, for the fault that `--exit-on-fault` ends on, and for a failure of the `on.fault` program itself. `ended` counts them as `unrun`.
- `exec` is the program's **absolute path**, then its arguments, at most 32 strings. `timeout` is in seconds, 1 to 300, default 30. On Windows the program is an `.exe`; a script is run by naming its interpreter first.
- The program gets the line on its **stdin**, exactly as printed. The arguments are passed as written: there are no placeholders, so nothing from the page can reach a command line. It is started without a shell, in the home directory, with the watcher's environment. Its output is discarded.
- It needs `--allow-exec` and the file's hash, the user's to give, as with `--allow-steps`, unless the permission was kept with `watch allow`.
- Programs run one at a time. A failed one is a `fault` line with `kind: "exec-failed"`. With `"afterGap": "fire"` a program is started at most once for one appearance of an item, and an event that did not get its program is reported again at the next start if its item is still there. The exception is an item a step already acted on: it is not acted on twice to get its program run.
- The program must treat its stdin as text from a page: parse it as JSON, and never pass a field to a shell.

### A trigger's own program

A trigger can have an `on` of its own, whose program is told which item it is for:

```json
{
  "name": "updated",
  "items": ".ticket",
  "fields": {
    "key": { "selector": ".key", "match": "[A-Z]{2,10}-[0-9]{1,7}" },
    "at": { "attr": "data-updated" }
  },
  "key": ["key", "at"],
  "on": {
    "exec": ["/Users/me/bin/open-ticket", "--key", "{key}"],
    "env": { "WATCH_TICKET": "{key}" },
    "per": ["key"],
    "minIntervalMs": 60000
  }
}
```

- Only an **id** reaches the program: 1 to 64 characters of letters, digits, `_`, `-` and `.`, beginning with a letter or a digit, that matches the field's `match` pattern in full. A title or a name cannot be passed, and the pattern must be as tight as the ids are (`[A-Z]{2,10}-[0-9]{1,7}`): one that takes a sample sentence written with hyphens, dots or underscores is refused (a guard against `.+`, not a proof that a pattern is tight). A value that fails starts no program (`exec-rejected` fault, `rejected` in the `ended` line), and nothing is cut or escaped to make it fit.
- `{field}` is a whole string of `exec` (not the first) or a whole value of `env`; `"--key={key}"` is refused. Every field used needs `match`. Variables are named `WATCH_…`.
- The program is given **nothing to read** unless `"stdin": "event"`. It runs in place of `on.event` for that trigger's events.
- `per` (default: what tells the trigger's items apart, its `key` fields or else every field) says what the program is for: one at a time for the same values, and with `minIntervalMs` none for that long after a start (`skipped` in the `ended` line). After 30 starts or failed tries within 10 minutes, the next one turns the trigger's program off for the run (`exec-max-runs`).
- `--dry-run` shows for each match the `exec` it would be given, or `rejected`. `match` and a trigger's `on` are for the `watch` command only: the `watch` tool refuses them.
- **To start an agent from it, pass the id only.** The agent fetches the item with its own tool and treats what it reads as data. Never put page text into a prompt, and do not turn on `"stdin": "event"` for a program that hands its stdin to a model.

Where there is a shell, a pipe does the same without `on`:

```sh
mcp-browser-dev-tools watch mail.json | while IFS= read -r line; do
  printf '%s\n' "$line" | my-notifier
done
```

## Recipes

**Wait in a script for one thing to happen:**

```sh
if mcp-browser-dev-tools watch deploy.json --once --timeout 30m > event.json; then
  echo "deployed"
fi
```

**Be told while you wait or do other work** (a client that runs a command in the background, such as Claude Code's `Monitor` tool, where each line printed is a notification, or a background Bash task, which tells you when it exits). For the next item only, a background task that ends with it:

```sh
mcp-browser-dev-tools watch thread.json --once --timeout 2h
```

For every item, a monitor. A client stops a monitor after a while (Claude Code: at most 30 minutes) and you start it again, so give the command a `--timeout` a little shorter, so that it ends by itself and closes its tab, and give the file `"afterGap": "fire"`, so that what came between two runs is reported as late:

```sh
mcp-browser-dev-tools watch thread.json --timeout 29m
```

Leave out `--heartbeat` there: each `alive` line would be a notification. To end it early, run `watch stop <name>`: stopping the task can kill the command outright (on Windows especially) and leave its tab open. Run `watch rm <name>` when you are done, to forget the kept keys.

**A watcher that is meant to stay up** (under a supervisor, or in a terminal left open):

```sh
mcp-browser-dev-tools watch mail.json --reconnect --heartbeat 60s
```

with `"afterGap": "fire"` in the file, so that a restart reports what it missed.

**Try a file before trusting it:**

```sh
mcp-browser-dev-tools watch mail.json --dry-run
```

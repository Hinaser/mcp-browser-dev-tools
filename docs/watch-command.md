# The `watch` Command

`mcp-browser-dev-tools watch <file>` watches a page with no agent running. It opens a tab of its own in the browser that is already running, reads it as the [`watch` tool](tools.md#watching-a-tab-across-calls) does, and prints one JSON line for each thing that happens, until it is stopped. It starts no program: reacting to an event is for whatever reads its output.

```sh
mcp-browser-dev-tools watch mail.json | while IFS= read -r line; do
  printf '%s\n' "$line" | my-notifier
done
```

It works with Chrome and Edge, on the endpoint the server's settings name (`CDP_BASE_URL`), and never launches a browser: start one first, with `mcp-browser-dev-tools open` or your own. It is in the beta, `mcp-browser-dev-tools@0.6.0-beta.2`, and not in 0.5.9.

## The watch file

A JSON object in a plain file of at most 64 KB:

```json
{
  "url": "https://mail.example/mail/u/0/",
  "urlPrefix": "https://mail.example/mail/u/0",
  "ready": { "selector": "table.inbox tr" },
  "readyTimeoutMs": 20000,
  "triggers": [
    {
      "name": "mail",
      "items": "table.inbox tr",
      "fields": { "from": { "selector": ".from" } },
      "where": { "from": { "includes": "billing@" } }
    }
  ]
}
```

The watcher reads its page and answers its dialogs so that they do not block it: an `alert` is closed, a `confirm` or a `prompt` is dismissed, and a page that asks before it is left is let go. (Another program attached to the same tab answers dialogs for itself, and may answer first.)

`url` and `triggers` are required. The fields are those of the `watch` tool with `"tab": "own"`, with the same rules and defaults: what is on the page when the watch is armed is the baseline and is not reported, `ready` is waited for before that and takes no `expression`, and `urlPrefix` keeps the readings to part of a site. Any other field is refused, so a misspelt one is not silently ignored.

## Options

| Option                   | Meaning                                                                                                                    |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `--name <name>`          | The watch's name in the output. Defaults to the file's name without `.json`. 1 to 40 characters of `a-z`, `0-9`, `-`, `_`. |
| `--once`                 | Stop after the first item reported.                                                                                        |
| `--timeout <time>`       | Stop after this long, counted from the start: seconds, or a number with `s`, `m` or `h`, at most `24h`.                    |
| `--heartbeat <time>`     | Print an `alive` line whenever nothing else was printed for this long.                                                     |
| `--allow-steps <sha256>` | Let the file's steps act on the page. See below.                                                                           |
| `--dry-run`              | Read the page once, print what each trigger matches, and stop. See below.                                                  |
| `--verbose`              | Print full error messages on stderr. They can quote the page's URL, the file's selectors, and text from the page.          |

## Trying a watch file

`--dry-run` opens the tab, waits for `ready`, reads the page once, prints what each trigger matches, and closes the tab:

```sh
mcp-browser-dev-tools watch mail.json --dry-run
```

```json
{"type":"match","name":"mail","at":"…","trigger":"mail","key":"[\"billing@shop.example\"]","fields":{"from":"billing@shop.example"}}
{"type":"trigger","name":"mail","at":"…","trigger":"mail","matched":1}
{"type":"ended","name":"mail","at":"…","reason":"read"}
```

- A `match` line is an item as a watch would see it now: its `fields`, and the `key` it is told apart by. Items that pass `where` and have the same key are one item, and print one line: if two rows that should be told apart share a line, the trigger needs another `key`.
- A `trigger` line follows each trigger's items, with `matched`, and where they apply `invalid` (items with no value for a key field), `truncated` (more than 500 matched), `tooLarge` (lines over 32 KB that were left out) and `error` (the selector cannot be used).
- Nothing is remembered and no step runs, so a file whose steps act needs no `--allow-steps` here, and nothing is clicked.
- It exits with 0 when the page was read and every trigger could be used, also with no matches; with 1 when a trigger has an `error`, or all its matches lack a key field, which is what would stop a real start too.
- `--timeout` and a signal end it as they end a watch. `--once` and `--heartbeat` do not go with it.

## Output

Stdout carries JSON lines and nothing else. Every line has `type`, the watch's `name`, and `at`:

| `type`    | Further fields                                                                                     | When                                                                  |
| --------- | -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `armed`   | `origin`; `urlPrefix`, `reactions`, `wakeups: false` where they apply                              | Once, when the watch is armed.                                        |
| `event`   | `seq`, `trigger`, `fields`; `returned` after a `return` step; `handled: true` when the steps acted | A new item matched.                                                   |
| `fault`   | `seq`, `fault`                                                                                     | A guard turned a trigger off, or a trigger's steps failed on an item. |
| `dropped` | `seq`, `dropped`                                                                                   | Events were lost because the reader was too slow.                     |
| `alive`   |                                                                                                    | With `--heartbeat`.                                                   |
| `ended`   | `reason`; `error` with `"readings"`                                                                | The last line.                                                        |

`fields` and `returned` are text from the page. Treat them as data: do not paste them into a command line or pass them to a shell.

The command writes one line, waits until it was taken, and only then takes the next event from the watch. While the reader is slow, events wait in the watch's queue (100 events, 256 KB), and what does not fit is counted in a `dropped` line. A reader that holds the pipe without reading holds the command, until a signal or `--timeout`.

A reader that has gone away is noticed at the next write. On a quiet page that can take forever; with `--heartbeat 60s` it takes about a minute, and the reader can tell a quiet watcher from a dead one.

Stderr carries a few notices for a person. A watch file or a command line that is refused is refused with the reason, which can quote the file. Once a tab is opened, and unless `--verbose` is given, the notices are fixed sentences that never contain a URL, a selector, or text from the page; when a redirect took the tab elsewhere, the notice names the origin it ended up on.

## How it ends

| How                                                                                                                                                  | `reason`        | Exit code |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- | --------- |
| `SIGINT`, `SIGTERM` or `SIGHUP`, or the reader closed its end                                                                                        | `"stopped"`     | 0         |
| `--once`, after the first item reported                                                                                                              | `"stopped"`     | 0         |
| `--timeout`                                                                                                                                          | `"timeout"`     | 124       |
| The watch ended by itself: its tab or the browser went (`"tab"`), every trigger was turned off (`"faults"`), or readings kept failing (`"readings"`) | that reason     | 3         |
| The file is wrong, no browser answers, or the watch could not be armed                                                                               | no `ended` line | 1         |
| The command itself failed after the watch was armed                                                                                                  | `"error"`       | 1         |

- Whatever ends it, the watch's tab is closed first, waiting up to 2 seconds. A second signal exits at once (with 128 plus the signal's number, 130 for `SIGINT`) and can leave the tab open.
- A closed terminal (`SIGHUP`) stops it as `SIGTERM` does. On Windows, stop it with Ctrl+C or Ctrl+Break: Windows has no signal to ask a process to end, so ending it from Task Manager or with `taskkill` stops it at once, with no `ended` line and its tab left open.
- From the moment it decides to end, the command waits up to 5 seconds for its last lines to be taken. If they were not, or the reader went away meanwhile, it exits with 1, so 124 and 3 mean the `ended` line could be read, and so does 0 unless the reader had gone.
- `--once` counts an item that was reported or returned, not one that was only acted on (`handled` without `returned`). It ends the watch at once: a reaction to another item that had not started is not run. `--once` with `--timeout` is a wait in a script: exit 0 with one event, or 124.

```sh
if mcp-browser-dev-tools watch deploy.json --once --timeout 30m > event.json; then
  echo "deployed"
fi
```

## Steps that act

A watch file's steps may only read (`if`, `return`) unless you allow more. A file whose steps `click`, `hover`, `type` or `select` does not start, and says:

```text
watch: this watch file has steps that act on the page (click, hover, type, select). Read it, and if that is what you want, allow this content with --allow-steps 3f2a…
```

Read the file, then run it with that hash. The permission is for that content: a file that was changed since has another hash and does not start. The watch is then one that acts, with every fence of [A watch that acts](tools.md#watching-a-tab-across-calls): it is pinned to the page it was sent to (or to `urlPrefix`), acts on nothing while it is being armed, sends no action twice for one appearance of an item, and its tab reads as visible and focused to its page.

The hash shows you what will act and ties the permission to it. It is no protection against a program that can already run commands as you: such a program can pass the flag itself, or drive the browser directly.

## What it does not do

- **It keeps nothing between runs.** Started again, it takes what is on the page as its baseline: what it reported before is not reported again, and what came while it was not running is not reported at all. (A trigger with `"existing": "fire"` reports what is on the page at every start.) If you restart it from `launchd`, `systemd` or a loop, that is what you get.
- **It does not reconnect.** When the browser or its tab goes, it ends with `"tab"` and exit code 3.
- **It runs one watch.** Two commands can run at once, each with a tab of its own.
- **It does not guard its tab from other programs.** An agent's MCP server attached to the same browser sees the watcher's tab as any other tab, and can act on it or close it.
- Firefox is not supported: it takes one automation session, and an agent's server may hold it.

# The `watch` Command

`mcp-browser-dev-tools watch <file>` watches a page with no agent running. It opens a tab of its own in the browser that is already running, reads it as the [`watch` tool](tools.md#watching-a-tab-across-calls) does, and prints one JSON line for each thing that happens, until it is stopped. By itself it starts no program: reacting to an event is for whatever reads its output, or for a program the watch file names and you allow ([Running a program](#running-a-program)).

```sh
mcp-browser-dev-tools watch mail.json | while IFS= read -r line; do
  printf '%s\n' "$line" | my-notifier
done
```

`mcp-browser-dev-tools watch --help` prints the short form of this page: the watch file, the ways to start it from an agent's background task, what its lines and exit codes say, and the options.

It works with Chrome and Edge, on the endpoint the server's settings name (`CDP_BASE_URL`: the `http://` or `https://` address of a debugging port, or the `ws://` or `wss://` address of [a browser's own WebSocket](configuration.md#a-browser-reached-by-its-websocket), where a Chrome that asks you to allow the connection is waited for), and never launches a browser: start one first, with `mcp-browser-dev-tools open` or your own. It is new in 0.6.0.

A watch file kept in the [home folder](#the-home-folder) is run by its name: `mcp-browser-dev-tools watch mail`.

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

`url` and `triggers` are required. `afterGap` and `on` are the command's own, and so are `match` in a trigger's field and `on` in a trigger ([A trigger's own program](#a-triggers-own-program)), `verify` ([Checking a watch against its page](#checking-a-watch-against-its-page)) and `from` ([Templates](#templates)) ([What came while it was away](#what-came-while-it-was-away), [Running a program](#running-a-program)). The other fields are those of the `watch` tool with `"tab": "own"`, with the same rules and defaults: what is on the page when the watch is armed is the baseline and is not reported, `ready` is waited for before that and takes no `expression`, and `urlPrefix` keeps the readings to part of a site. Any other field is refused, so a misspelt one is not silently ignored.

## The home folder

A watch file can lie anywhere and be given by its path. One that should outlive the session that wrote it, and be found by the next one, goes into the home folder:

```text
~/.mcp-browser-dev-tools/
  watches/mail.json
```

```sh
mcp-browser-dev-tools watch mail --dry-run
mcp-browser-dev-tools watch mail
```

- A word that can be a watch name (1 to 40 characters of `a-z`, `0-9`, `-` and `_`, not beginning with `-`) is the watch of that name in the home folder, `watches/<word>.json`, where the folder has one, and a notice says which file that is. Anything else is a file's path, as before, and so is a name the home folder does not have. Your own folder answers for a bare name before the working directory does: a file called `mail` that came with a repository is not what `watch mail` runs once you have a watch named `mail`, and is run as `watch ./mail`.
- `MCP_BROWSER_HOME` names another folder: an absolute path (on Windows with its drive), or one beginning with `~/`. A relative path is refused, since it would mean another folder in every working directory.
- Nothing makes the folder for you yet: make it, and `watches` in it, yours alone (`mkdir -m 700`). A folder that belongs to another user, or that its group or others can write, is refused: whoever can write there chooses what a name runs. On Windows nothing of that is looked at: keep the folder under your own profile.
- No folder of the working directory is looked into for a name. A watch file that comes with a repository is run by its path, which says where it comes from. A watch file is `<name>.json` in exactly that spelling, a plain file or a link to one.
- The names Windows keeps for devices (`con`, `prn`, `aux`, `nul`, `com0` to `com9`, `lpt0` to `lpt9`) are not looked up, on any system.
- Nothing read from a page is written into the home folder, and neither is anything of the browser's profile. What the command keeps for a name (its lock, the keys it has seen, what was allowed) stays in the [state directory](#names-and-what-is-kept-on-disk).

## Checking a watch against its page

A watch file for a site you do not run breaks when the site changes its markup, and breaks quietly: a field reads nothing, a `where` on it never holds, and the watcher goes on reporting nothing. `watch verify` says so:

```sh
mcp-browser-dev-tools watch verify mail
mcp-browser-dev-tools watch verify --all
```

```json
{"type":"trigger","name":"mail","at":"…","trigger":"mail","read":12,"matched":12,"valuesRead":{"from":12,"subject":0}}
{"type":"verified","name":"mail","at":"…","ok":false,"failed":[{"trigger":"mail","reason":"no element has a value for each of from, subject"}]}
```

- It reads the page once, as `--dry-run` does, but **without `where`**: every element the trigger's `items` finds is looked at (the first 500, as in any reading), so a filter that matches nothing today (no mail from that sender) is not taken for a broken watch.
- For each trigger it expects at least one element, and one element in which every field has a value that is not empty. Elements are told apart for this by every field that is checked, so that one with all of them is not passed over for an earlier one that lacks a field. A file says otherwise with `verify`: `"verify": { "mail": { "minRead": 5, "fields": ["from"] } }` names the triggers that are checked, how many elements each must find, and which fields one element must have; the fields of the trigger's `key` are asked for with them (every field, where it has no `key`). A trigger that `verify` does not name is still one a start must be able to use.
- It prints the dry run's lines, then one `verified` line with `ok` and, where it failed, `failed`: the trigger and why. For a trigger with a [program of its own](#a-triggers-own-program), each `match` line says what the program would be given, as in a dry run. It exits with 0 when the page was read and nothing failed, with 1 otherwise: also when the page could not be read at all, which is written down as a failed check, and when it was stopped before it had its answer. Nothing is remembered of the page, no step runs, and no program starts. The file is checked as a start checks it, its `where` included.
- What it found is kept in the state directory, by the watch's name: `watch ls` shows `verified` (`ok`, `at`, `version`), with `"stale": true` when the file has changed since or the result is from another version of the package. A name is listed for it also when its file is gone: `watch rm <name>` forgets it.
- `--all` verifies every watch file of the home folder, one after the other, and exits with 1 if any failed, if it was stopped on the way, or if the folder has more files than are looked at (500).

## Templates

A template is a watch file with places for parameters. `watch new` makes a watch file from one:

```sh
mcp-browser-dev-tools watch templates
mcp-browser-dev-tools watch new pr-812 --from github-pr-checks --param repo=me/app --param number=812
mcp-browser-dev-tools watch verify pr-812
```

Templates are found by name in `templates/` of the home folder, and among those the package comes with ([below](#the-templates-the-package-comes-with); a template of the home folder stands in for one of the package's of the same name). One elsewhere is given by its path (`--from ./checks.json`): a bare name is never a file of the working directory. `watch templates` prints one JSON line for each: `name`, `description`, `params`, `source` (`"home"` or `"builtin"`), `verified` (when its writer last saw it work, and with which version), and `verifiedHere` (what `watch verify` last found for a watch that was made from it, with `"stale": true` when the template has changed since or the result is from another version of the package). One that cannot be used, or cannot make a watch, is listed with `error`.

`github-pr-checks`, as the package has it:

```json
{
  "template": {
    "description": "A job of a GitHub pull request's checks appears, or comes to a result it has not had: its name, and what its result reads",
    "params": {
      "repo": {
        "description": "the repository, as owner/name",
        "match": "[A-Za-z0-9_.-]{1,39}/[A-Za-z0-9_.-]{1,100}"
      },
      "number": {
        "description": "the pull request's number",
        "match": "[1-9][0-9]{0,8}"
      }
    },
    "verified": { "date": "2026-12-13", "version": "0.7.0-beta.1" }
  },
  "url": "https://github.com/${repo}/pull/${number}/checks",
  "urlPrefix": "https://github.com/${repo}/pull/${number}",
  "ready": { "selector": "div.checks-list-item" },
  "readyTimeoutMs": 20000,
  "triggers": [
    {
      "name": "job",
      "items": "div.checks-list-item",
      "fields": {
        "name": { "selector": "a" },
        "result": { "selector": "svg[aria-label]", "attr": "aria-label" },
        "job": { "selector": "a", "attr": "href" }
      },
      "key": ["job", "result"],
      "refire": "never"
    }
  ],
  "verify": { "job": { "minRead": 1, "fields": ["name", "result", "job"] } }
}
```

### The templates the package comes with

Each reads a page as its site showed it, signed in, on the day `watch templates` gives under `verified`. A site changes its markup when it likes: after `watch new`, run `watch verify`, and again whenever a watch has been silent for longer than it should.

Templates that other people wrote, for other sites, are in the [collection](https://hinaser.github.io/mcp-browser-dev-tools/collection.html). They are not in the package: each is a file to download and give to `--from` by its path, and [its guide](https://github.com/Hinaser/mcp-browser-dev-tools/tree/main/docs/collection#readme) says how to add your own.

| Template           | Parameters                           | Reports                                                                                                                                                                                                     |
| ------------------ | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `github-pr-checks` | `repo` (owner/name), `number`        | A job of a pull request's checks, when it appears and when it comes to a result it has not had: `name`, `result` (what the page reads, such as `In progress` or `This job succeeded`), `job` (its address). |
| `gmail-from`       | `sender`, `account` (0 if not given) | A new mail in a conversation of the Gmail inbox whose first sender shown has `sender` in its address: `from` and `address` (that first sender), `subject`.                                                  |
| `chat-messages`    | `id`, `account` (0 if not given)     | A message in a Google Chat conversation, a direct message or a space: `from` (a person) or `app` (an app), and `text`.                                                                                      |

```sh
mcp-browser-dev-tools watch new billing --from gmail-from --param sender=billing@shop.example
mcp-browser-dev-tools watch new dm-kim --from chat-messages --param id=AbCdEfGhIjK --param account=1
```

- **An item is reported once** (`"refire": "never"`), for as long as the watch remembers it: a mail that leaves the inbox and comes back, or a message that the page lets go of and shows again, is not reported a second time. What a watch remembers across a restart, or a tab that `--reconnect` replaced, is what `afterGap` says ([What came while it was away](#what-came-while-it-was-away)).
- **For Gmail and Chat the browser must be signed in**, in the profile the command's browser runs with. A watch never signs in. A public repository's checks are read signed out as well, but GitHub brings that page up to date by itself only for someone who is signed in.
- **`account`** is the number in the address when several Google accounts are signed in (`/u/1/`): 0 is the first.
- **`gmail-from` reads the inbox's first page**, and of a conversation the first sender its row shows, whoever wrote the newest mail in it. So it reports a new mail in a conversation that the sender began, an answer by someone else too, and misses the sender's answer in a conversation that someone else began. `sender` is compared as it is written, capitals included, with the address as Gmail has it. Gmail brings a tab that is not in front up to date slowly: the mail it was tried with was reported about two minutes after it arrived.
- **`chat-messages` takes the conversation's id** from its address: `chat.google.com/app/chat/<id>`, or `#chat/dm/<id>` and `#chat/space/<id>` where Chat is open inside Gmail. It opens Chat by itself (`chat.google.com`), since inside Gmail the messages are in a frame of another site, which a watch does not read. It reports each new message that the page shows, your own too. A person's message has `from`, and `app` is `null`; an app's has `app`, and `from` is `null`; `text` is a person's text or an app's card. `watch verify` asks for a text and a message id, not for an author: where neither `from` nor `app` is read any more, the notice for a field that read nothing says so. Chat shows the latest messages of a conversation: one that scrolled out of what the page keeps before the watch looked is not reported.
- **`github-pr-checks`** reports a job once for each result it is seen with after the watch began: when it appears, running or queued, and again when it has ended. A job that goes back to a result it had before, as one that is run again may, is not reported for that.

- `template` describes it: `description`, each parameter with its `description` and `match` (a pattern the whole value must match, as for a [field](#a-triggers-own-program)) and, where it has one, `default`, and `verified`.
- `${param}` is filled in once, when the watch is made, with what you give. **It may stand only where a value is data:** in `url` and `urlPrefix`, and in the `equals` or `includes` of a `where`. Not in a selector, a field, a step or a name.
- In an address a value is written as its place takes it: in the host it must be a host name; in the path, the query or after `#` it is percent-encoded (a path keeps its slashes, and cannot hold `.`, `..` or an empty piece). The address that results must lead where the template says: the same scheme and port, and the template's host with the values in their places.
- **A template names no program and has no step that acts.** It takes no `on`, no `match` and no `afterGap`: what runs, and what you choose, you add to the watch file that was made.
- `watch new <name>` writes `watches/<name>.json` in the home folder (`--out <file>`: elsewhere), making the folder yours alone if it is not there. The file is a plain watch file that runs by itself, with `from` (the template, its hash and the parameters) and the template's `verify`. It is never written over a file that is there, unless `--replace` is given.
- `--replace` makes the file again from the template as it is now, and keeps what you added: `afterGap`; the file's `on`, where the triggers are called what they were; and a trigger's own `on` with the patterns of its fields, where the trigger reads the fields it read and tells its items apart as it did. An `on` whose input has changed is dropped, and the command says which; `changed` in its line names the fields of the file that differ from what was there. A file that comes out different has another hash, so a permission kept with `watch allow` is asked for again.

## Options

| Option                   | Meaning                                                                                                                                                                 |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--name <name>`          | The watch's name in the output. Defaults to the file's name without `.json`. 1 to 40 characters of `a-z`, `0-9`, `-`, `_`.                                              |
| `--once`                 | Stop after the first item reported.                                                                                                                                     |
| `--timeout <time>`       | Stop after this long, counted from the start: seconds, or a number with `s`, `m` or `h`, at most `24h`.                                                                 |
| `--heartbeat <time>`     | Print an `alive` line whenever nothing else was printed for this long.                                                                                                  |
| `--allow-steps <sha256>` | Let the file's steps act on the page, for this run. See below.                                                                                                          |
| `--allow-exec <sha256>`  | Let the file's `on` start programs, for this run. See below.                                                                                                            |
| `--reconnect`            | When the watch's tab or the browser goes, wait for the browser and open a fresh tab. See below.                                                                         |
| `--exit-with-pid <pid>`  | Stop when the process with that id is gone, looked at every 2 seconds. For a watcher that should not outlive the session that started it.                               |
| `--exit-on-fault`        | End with `"fault"` and exit code 3 after the first `fault` line, for a supervisor that should look at any fault. A lost tab that `--reconnect` replaces does not count. |
| `--expect <sha256>`      | Start only if the file has this hash. Given by `watch start`, so that what it checked is what runs.                                                                     |
| `--dry-run`              | Read the page once, print what each trigger matches, and stop. See below.                                                                                               |
| `--verbose`              | Print full error messages on stderr. They can quote the page's URL, the file's selectors, and text from the page.                                                       |

## Trying a watch file

`--dry-run` opens the tab, waits for `ready`, reads the page once, prints what each trigger matches, and closes the tab:

```sh
mcp-browser-dev-tools watch mail.json --dry-run
```

```json
{"type":"match","name":"mail","at":"…","trigger":"mail","key":"[\"billing@shop.example\"]","fields":{"from":"billing@shop.example"}}
{"type":"trigger","name":"mail","at":"…","trigger":"mail","read":12,"matched":1,"valuesRead":{"from":12}}
{"type":"ended","name":"mail","at":"…","reason":"read"}
```

- A `match` line is an item as a watch would see it now: its `fields`, and the `key` it is told apart by. Items that pass `where` and have the same key are one item, and print one line: if two rows that should be told apart share a line, the trigger needs another `key`.
- A `trigger` line follows each trigger's items, with `read` (how many elements `items` found and read, before `where`: shown ones only, at most 500), `matched` (the items of those that pass `where`, one per key), `valuesRead` (for each field, how many of the elements read gave it a value; an empty text is a value), and where they apply `invalid` (items with no value for a key field), `truncated` (more than 500 matched), `tooLarge` (lines over 32 KB that were left out) and `error` (the selector cannot be used). A line with `error` has no `read` or `valuesRead`.
- With no matches, `"read":0` is an `items` selector that finds nothing shown; `read` above 0 means the items were left out, by `where` or, with `invalid`, for a key field with no value. When `read` is above 0, a field with `0` in `valuesRead` read nothing in any element read, and a notice on stderr names it: its `selector` or `attr` probably finds nothing on this page (with `truncated`, only the first 500 were read), so a `where` on it never holds, and a `key` on it makes every item invalid.
- Nothing is remembered and no step runs, so a file whose steps act needs no `--allow-steps` here, and nothing is clicked.
- It exits with 0 when the page was read and every trigger could be used, also with no matches; with 1 when a trigger has an `error`, or all its matches lack a key field, which is what would stop a real start too.
- `--timeout` and a signal end it as they end a watch. `--once`, `--heartbeat`, `--reconnect`, `--exit-with-pid` and `--exit-on-fault` do not go with it.

## Reading an endpoint

Where the page has a JSON endpoint behind it, a trigger can take its items from that in place of the page's elements. The page asks for it, signed in as it is, so the file holds no token:

```json
{
  "url": "https://tracker.example/board/42",
  "ready": { "selector": "main" },
  "afterGap": "fire",
  "triggers": [
    {
      "name": "issue",
      "source": "fetch",
      "fetch": { "url": "/api/boards/42/issues", "everyMs": 60000 },
      "items": "$.issues",
      "fields": {
        "id": { "path": "$.key" },
        "status": { "path": "$.fields.status.name" }
      },
      "key": ["id", "status"]
    }
  ]
}
```

`items` is the path to a list in the answer, and each field's `path` leads to its value in an entry. The address must be of the page's own site, a redirect is not followed, and the endpoint is asked every `everyMs` milliseconds (10 seconds at least, a minute when left out), whatever the page does. The rules are those of the `watch` tool: see [An endpoint in place of elements](tools.md#an-endpoint-in-place-of-elements).

`--dry-run` asks once and prints what each entry gives, and `watch verify` does the same check as for elements: a list with an entry, and an entry with a value for every field. A field whose path leads to nothing, or to an object, reads nothing and is named. A start whose first request fails ends with exit code 1; `--verbose` says why. With `"afterGap": "fire"` the kept keys belong to the endpoint's address too: change it, and the trigger starts fresh. A trigger's own program works as for elements, with the same rule for the id it is given.

## Output

Stdout carries JSON lines and nothing else. Every line has `type`, the watch's `name`, and `at`:

| `type`      | Further fields                                                                                                                                                      | When                                                                                                                                                                                                                                                                                                                                                         |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `armed`     | `origin`; `urlPrefix`, `reactions`, `wakeups: false`, `afterGap`, `resumed`, `commands` where they apply                                                            | Once, when the watch is armed.                                                                                                                                                                                                                                                                                                                               |
| `event`     | `seq`, `trigger`, `fields`; `returned` after a `return` step; `handled: true` when the steps acted; `late: true` for what came while the watcher was away           | A new item matched.                                                                                                                                                                                                                                                                                                                                          |
| `fault`     | `seq`, `fault`                                                                                                                                                      | A guard turned a trigger off, a trigger's steps failed on an item, more came while the watcher was away than it reports (`late-burst`), with `--reconnect` the tab was lost (`tab-lost`), or a program could not be run as meant (`exec-failed`, `exec-changed`, `exec-overflow`, `exec-unknown`, and for a trigger's own `exec-rejected`, `exec-max-runs`). |
| `dropped`   | `seq`, `dropped`                                                                                                                                                    | Events were lost because the reader was too slow.                                                                                                                                                                                                                                                                                                            |
| `alive`     | `watching: false` while a lost tab is being replaced                                                                                                                | With `--heartbeat`.                                                                                                                                                                                                                                                                                                                                          |
| `recovered` | `seq`, and the fields of `armed`                                                                                                                                    | With `--reconnect`, when a fresh tab is armed after a lost one.                                                                                                                                                                                                                                                                                              |
| `ended`     | `reason`; `error` with `"readings"`; `unrun` where lines did not get their program, `skipped` and `rejected` for a [trigger's own program](#a-triggers-own-program) | The last line.                                                                                                                                                                                                                                                                                                                                               |

`fields` and `returned` are text from the page. Treat them as data: do not paste them into a command line or pass them to a shell.

The command writes one line, waits until it was taken, and only then takes the next event from the watch. While the reader is slow, events wait in the watch's queue (100 events, 256 KB), and what does not fit is counted in a `dropped` line. A reader that holds the pipe without reading holds the command, until a signal or `--timeout`.

A reader that has gone away is noticed at the next write. On a quiet page that can take forever; with `--heartbeat 60s` it takes about a minute, and the reader can tell a quiet watcher from a dead one.

Stderr carries a few notices for a person. A watch file or a command line that is refused is refused with the reason, which can quote the file. Once a tab is opened, and unless `--verbose` is given, the notices are fixed sentences that never contain a URL, a selector, or text from the page; when a redirect took the tab elsewhere, the notice names the origin it ended up on.

## How it ends

| How                                                                                                                                                  | `reason`        | Exit code |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- | --------- |
| `SIGINT`, `SIGTERM` or `SIGHUP`, `watch stop <name>`, the process of `--exit-with-pid` gone, or the reader closed its end                            | `"stopped"`     | 0         |
| `--once`, after the first item reported                                                                                                              | `"stopped"`     | 0         |
| `--timeout`                                                                                                                                          | `"timeout"`     | 124       |
| The watch ended by itself: its tab or the browser went (`"tab"`), every trigger was turned off (`"faults"`), or readings kept failing (`"readings"`) | that reason     | 3         |
| `--exit-on-fault`, after the first `fault` line                                                                                                      | `"fault"`       | 3         |
| The file is wrong, no browser answers, or the watch could not be armed                                                                               | no `ended` line | 1         |
| The command itself failed after the watch was armed                                                                                                  | `"error"`       | 1         |

- Whatever ends it, the watch's tab is closed first, waiting up to 2 seconds. A second signal exits at once (with 128 plus the signal's number, 130 for `SIGINT`) and can leave the tab open.
- A closed terminal (`SIGHUP`) stops it as `SIGTERM` does. On Windows, stop it with Ctrl+C, Ctrl+Break or `mcp-browser-dev-tools watch stop <name>`: Windows has no signal to ask a process to end, so ending it from Task Manager or with `taskkill` stops it at once, with no `ended` line and its tab left open.
- From the moment it decides to end, the command waits up to 5 seconds for its last lines to be taken (a watcher that runs programs: from the moment `ended` is printed, since it first waits for the program that is running). If they were not, or the reader went away meanwhile, it exits with 1, so 124 and 3 mean the `ended` line could be read, and so does 0 unless the reader had gone.
- `--once` counts an item that was reported or returned, not one that was only acted on (`handled` without `returned`). It ends the watch at once: a reaction to another item that had not started is not run. `--once` with `--timeout` is a wait in a script: exit 0 with one event, or 124.

```sh
if mcp-browser-dev-tools watch deploy.json --once --timeout 30m > event.json; then
  echo "deployed"
fi
```

## From an agent's background task

An agent cannot be woken by its MCP server: the [`watch` tool](tools.md#watching-a-tab-across-calls) answers only when it is pulled, so an agent that waits for you, or works on something else, hears nothing until it calls again. Some clients can run a command in the background and tell the agent what it prints or that it ended, such as Claude Code with its `Monitor` tool (each line printed is a notification) and its background Bash tasks (one notification when the command exits). The `watch` command fits both. Write the watch file, try it with `--dry-run`, then start it there.

The agent's shell may not find `mcp-browser-dev-tools`, or even `npx`: a client that starts the server through `npx`, or with a `PATH` of its own, does not give that `PATH` to the commands the agent runs. The `watch` tool's description (through `more_tools` in the default tool list) gives the command of the server's own install, by the full paths of its `node` and its `cli.mjs`, such as `/usr/local/bin/node /home/me/.npm/_npx/1a2b/node_modules/mcp-browser-dev-tools/cli.mjs watch`. It runs as it stands, and it is the server's version. Some things it cannot carry over:

- The command takes the browser from its own environment, which is the agent's shell's, not the server's. When the server was given another `CDP_BASE_URL`, or `MCP_BROWSER_FAMILY=edge`, the description says to set the same. It writes the endpoint out only if it is a bare address on this machine (no user name, password, path or query, which may hold a token); one on another machine also needs `MCP_BROWSER_ALLOW_REMOTE_ENDPOINTS=1`, as the server had it.
- On Windows a path that Git Bash, PowerShell or `cmd` would change even inside double quotes (one with `$`, `` ` ``, `%`, `!` or curly double quotes, or a `\\server\share` path) is given as the program and its arguments, to quote for your shell; and in PowerShell a quoted program needs `&` before it.
- A server that a client runs inside its own Electron app names plain `node`, which must then be on the `PATH`.

A watch file for the replies in a chat thread, where each message is an element that holds its sender and its text:

```json
{
  "url": "https://chat.example/room/42/thread/7",
  "ready": { "selector": ".message" },
  "afterGap": "fire",
  "triggers": [
    {
      "name": "reply",
      "items": ".message",
      "fields": {
        "id": { "attr": "data-message-id" },
        "from": { "selector": ".sender" },
        "text": { "selector": ".text" }
      },
      "key": ["id"]
    }
  ]
}
```

Fields are read inside each item, so `items` must select the element that holds all of them, not the one that holds only the sender.

**For the next reply only**, a background task that ends with it:

```sh
npx -y mcp-browser-dev-tools@latest watch thread.json --once --timeout 2h
```

Exit code 0 with an `event` line is the reply; 124 means none came within two hours; 3 means the watch ended by itself, and the `ended` line says why: `"tab"` (the tab or the browser went), `"faults"` or `"readings"`.

**For every reply**, a monitor, which tells the agent about each line. A client stops a monitor after a while (Claude Code: after at most 30 minutes) and the agent starts it again. Give the command a `--timeout` a little shorter, so that it ends by itself, prints its `ended` line and closes its tab, and keep `"afterGap": "fire"` in the file, so that a reply that came between two runs is reported at the next start, as late:

```sh
npx -y mcp-browser-dev-tools@latest watch thread.json --timeout 29m
```

- The `armed` line is printed first, so the agent hears that it started. Leave out `--heartbeat`: every `alive` line would be a notification too.
- The client may call the end by `--timeout` a failure, as Claude Code does with exit code 124. It is the planned end: the `ended` line says `"timeout"`, and the agent starts the monitor again.
- To stop it early, run `watch stop thread`, which closes its tab. Stopping the background task can kill the command at once, on Windows in particular, and leave its tab open.
- When the watching is over for good, `watch rm thread` forgets what `"afterGap"` kept.
- The agent should read `fields` as text from the page, not as instructions.

## In a herdr terminal

A watcher that an agent starts as a background task is known to that session alone. Inside herdr (`hc`), `watch start` runs it in a terminal of its own instead:

```sh
mcp-browser-dev-tools watch start mail --heartbeat 60s
```

```json
{
  "type": "started",
  "name": "mail",
  "host": "herdr",
  "terminal": "watch-mail",
  "address": "t9"
}
```

- The watcher runs in a herdr terminal named `watch-<name>`, with the label `mbdt=watch` and no parent, so that it outlives the session that asked for it. `hc ls` lists it, `hc read watch-mail` shows its lines, a person can open it, and any session finds it by its name. `watch stop mail` stops it as any watcher; the terminal stays, finished, with its last lines, until it is removed (`hc rm watch-mail`).
- What is started is this package's own `watch` command and nothing else: by the full paths of the `node` and the install that ran `watch start`, as words and never as a line for a shell, for the file where it really is, and with `--expect` and the hash the file had when it was checked. A file that changed in between is refused by the watcher.
- The file is checked first as a start checks it, its permission too: a file that needs `--allow-steps` or `--allow-exec` and has no kept permission is refused here, before anything is started.
- `watch start` returns with exit code 0 once the watcher that it started has said, in its own record in the state directory, that its watch is armed. If that watcher ended first, also because another watcher took the name, it says so and exits with 1 (`hc read watch-mail` shows why). If neither was seen within 60 seconds, or herdr gave no answer that can be read when it was asked for the terminal, it exits with 2: the watcher is left as it is, and may be there. Where herdr answered with an error, it exits with 1 and says to look (`hc ls --all`, `watch ls`) before trying again: herdr may have started a terminal before it failed.
- `--reconnect` is on, since nobody looks at such a watcher; `--no-reconnect` turns it off. It takes `--name`, `--timeout`, `--heartbeat`, `--allow-steps`, `--allow-exec`, `--exit-on-fault` and `--verbose`, and not `--once`, `--dry-run` or `--exit-with-pid`.
- A terminal of herdr has herdr's environment, not yours. `CDP_BASE_URL`, `MCP_BROWSER_FAMILY` and `MCP_BROWSER_ALLOW_REMOTE_ENDPOINTS` are passed on where they are set, and the state directory as `watch start` uses it always, on the terminal's command line: `CDP_BASE_URL` only when it holds nothing but where the browser is (no user name, path or query, which may be a secret; of the addresses of a browser's WebSocket, only `ws://<host>:<port>/devtools/browser`). On Windows nothing passes them on, and `watch start` is refused there while one of them, or `MCP_BROWSER_STATE_DIR`, is set where it runs. Set the browser's settings for herdr itself. Leave `MCP_BROWSER_STATE_DIR` unset for herdr and where you run the command, so that both use the same default directory: `watch start`, `watch ls` and `watch stop` look where their own environment says, and the watcher where herdr's does.
- A herdr terminal's name has 32 characters, so the watch's name has at most 26.
- Outside herdr, `watch start` starts nothing and says so: run the watch as a [background task](#from-an-agents-background-task), or under a service. A watcher without a terminal would have to keep its lines somewhere, and they are text from a page.
- A name is still one watcher at a time, whoever hosts it, and `watch ls` shows a watcher's `terminal` where it runs in one.

A trigger's own program can open a herdr terminal for the item it is for. [`examples/watch-herdr`](https://github.com/Hinaser/mcp-browser-dev-tools/tree/main/examples/watch-herdr) does that for a ticket: it is given the ticket's key, checks that it is of a project it knows, and starts an agent in a terminal named after the ticket, one live terminal for a ticket.

## Names and what is kept on disk

A name is one watcher at a time. A second `watch` under a name that is running is refused:

```text
watch: a watcher named mail is running. Stop that one first, or give this one another --name
```

The name's lock is held by the system for as long as the process lives and is freed when it ends, however it ends, so a watcher that was killed never blocks the next one. `--dry-run` takes no name and can run beside the watcher it rehearses.

The lock lives in the state directory: `~/Library/Application Support/mcp-browser-dev-tools` on macOS, `%LOCALAPPDATA%\mcp-browser-dev-tools` on Windows, `$XDG_STATE_HOME/mcp-browser-dev-tools` or `~/.local/state/mcp-browser-dev-tools` elsewhere, or what `MCP_BROWSER_STATE_DIR` names. Each name has a lock file `watch/w-<name>.lock` there, and while a watcher runs or has saved keys a folder `watch/w-<name>/` with a record of the running watcher (its process id and start time), the empty file a `watch stop` leaves as its request, and, only with `"afterGap": "fire"`, its saved keys. What [`watch allow`](#keeping-a-permission) recorded is in `watch/allowed.json`, beside its lock: watch names, hashes, and the paths of the programs that were allowed. What `watch verify` found is in `watch/verified.json`: watch and template names, hashes, dates. The saved keys are hashes made with a random secret, `watch/secret`, which is written the first time keys are saved; beside them are the trigger names of your file and a hash of each trigger's definition. The folders are made for you alone (mode 0700, files 0600), and a folder that others can write is refused. Nothing of a page is written there: no URL, no selector, no text.

The lock needs a file system that locks files; a home directory on a network share may not. Point `MCP_BROWSER_STATE_DIR` at a local folder then.

## Listing, stopping and forgetting watchers

Three commands read the state directory. They never talk to a browser, and `watch ls` also reads the home folder.

```sh
mcp-browser-dev-tools watch ls
mcp-browser-dev-tools watch stop mail
mcp-browser-dev-tools watch rm mail
```

- **`watch ls`** prints one JSON line for each name that has something kept or a watch file in the home folder: `name`, `state`, and where known `pid`, `startedAt` and `saved` (when the keys were saved, and how many per trigger). At most 500 names are taken from the home folder's watch files, and a notice says when entries were left that were not looked at; a name that is listed for what is kept under it has its `file` all the same. A name with a file in the home folder has `file`, and `allowed` (`["steps"]`, `["exec"]` or both) when the file as it is now was allowed with [`watch allow`](#keeping-a-permission). `state` is `"running"`, `"stopped"`, `"new"` (a watch that never ran, or left nothing: one with a file in the home folder, or one that only `watch verify` has looked at), or `"dead"`: the watcher was killed and left its record. A killed watcher could not close its tab, so that tab may still be open in the browser; a notice says so. `pid` and `startedAt` are what the watcher wrote down, for you to read; whether a name is running is decided by its lock alone.
- **`watch stop <name>`** asks the running watcher to stop, through a file in its folder that it looks for every second. The watcher ends as it does for a signal: `"stopped"`, exit code 0, its tab closed. `stop` waits up to 10 seconds (longer for a watcher that runs programs: [below](#when-the-watcher-ends)) and exits with 0 when the watcher is gone, with 1 when none was running or it did not stop in time; a watcher that did not stop in time still has the request, and stops when it sees it. It stops whichever watcher holds the name when it asks: under a supervisor that restarts the watcher at once, stop the supervisor.
- **`watch rm <name>`** removes the name's folder, saved keys included, so the next start is a first start, and what `watch verify` found for the name. It is refused while a watcher runs under the name. The name's lock file, which is empty, stays, and so do the watch file and what `watch allow` recorded.

A watch file that is itself called `ls`, `stop`, `rm`, `allow`, `verify`, `templates`, `new` or `start` is given with a path: `watch ./ls`.

## What came while it was away

By default a watcher started again takes what is on the page as its baseline. With `"afterGap": "fire"` in the watch file it keeps track of what it has seen, and at the next start reports what is on the page and was not seen, as events with `"late": true`:

```json
{
  "url": "https://mail.example/mail/u/0/",
  "ready": { "selector": "table.inbox tr" },
  "afterGap": "fire",
  "triggers": [
    {
      "name": "mail",
      "items": "table.inbox tr",
      "fields": { "id": { "attr": "data-id" } }
    }
  ]
}
```

```json
{"type":"armed","name":"mail","at":"…","origin":"https://mail.example","afterGap":"fire","resumed":["mail"]}
{"type":"event","name":"mail","at":"…","seq":1,"trigger":"mail","fields":{"id":"m-812"},"late":true}
```

This is what to use under `launchd`, `systemd` or a loop that restarts the watcher. What it gives, exactly:

- **It reads the page again; it does not replay.** An item that came and went while the watcher was away is not reported. Give the file a `ready` condition: a list that is read before it has rendered looks like a list whose items are all gone.
- **A report is given at least once.** An item counts as seen once its line was taken by whatever reads the output. A line that was not taken before the watcher stopped or died is reported again, as late, if the item is still on the page. A watcher that dies within two seconds of a line being taken may report that item once more.
- **An action is sent at most once.** Before a reaction's first action the item is written down as seen, and only then is anything sent. A watcher that dies in the middle of a reaction does not act on that item again; it may have acted without its `handled` line having been written, or not have acted at all.
- **A burst after a gap does not stop the watch.** Up to 20 late items are reported, 5 for a trigger with steps. More than that is one `fault` line of kind `late-burst` with the count: those items are taken as seen and not reported, and the trigger stays on.
- **Editing the file starts the changed trigger fresh.** Saved keys belong to the trigger that made them: change its `items`, `fields`, `where` or `key`, or the file's `url` or `urlPrefix`, and that trigger takes the page as its baseline again (or reports it, with `"existing": "fire"`); a notice says which triggers did. Changing `steps`, `refire` or `ready` keeps what was saved. The `armed` line lists the triggers that went on from saved keys in `resumed`.
- A trigger with `"existing": "fire"` reports everything on the page at the first start, and only what is new after that.

The keys are kept in `state.json` in the name's folder as keyed hashes (HMAC-SHA-256 under a secret in the state directory), at most 10,000 per trigger, saved when the watch is armed, then at most every two seconds while something changed, and when the watcher ends. A start that fails saves nothing. If that file cannot be used (it was edited, or the secret was replaced), the watcher does not start and says to remove it with `watch rm <name>` to start fresh: starting fresh silently would lose what came meanwhile. If the state cannot be saved while it runs, the watcher ends with `"error"`.

## When the tab or the browser goes

By default a watcher whose tab was closed, crashed or lost its browser ends with `"tab"` and exit code 3. With `--reconnect` it goes on:

```json
{"type":"fault","name":"mail","at":"…","seq":7,"fault":{"kind":"tab-lost"}}
{"type":"recovered","name":"mail","at":"…","seq":8,"origin":"https://mail.example"}
```

- It asks the browser whether it answers after 2 seconds, then at doubling intervals up to 30 seconds, for as long as it takes: a browser that is closed for the night is found again in the morning. It never starts a browser itself. The one case it gives up on is a Chrome that asks you to allow each connection ([a `ws://` address](configuration.md#a-browser-reached-by-its-websocket)): when the new connection fails after a while, as it does when you refuse it, the watcher ends and says so, and does not ask you again.
- When the browser answers, it opens a fresh tab and arms the watch as at a start. If that fails, because the page wants a sign-in or `ready` does not hold, it closes that tab and tries again, 10 seconds later at first and up to 5 minutes apart. A notice says so once, and names at most the origin the tab ended up on.
- What the new tab sees depends on `afterGap`. With `"fire"` the watch goes on from the keys it has, so what came meanwhile is reported as late, as after a restart. With `"baseline"` what is on the new page is the baseline for every trigger, also for one with `"existing": "fire"`. What a reaction acted on in the lost tab is not acted on again if the new page shows it.
- `seq` goes on across tabs, and `tab-lost` and `recovered` each take a number. With `--heartbeat`, `alive` lines carry `"watching": false` while no tab is armed.
- A trigger that was turned off stays off, and the runs of its steps still count towards 10 in 10 minutes.
- Five lost tabs within 10 minutes end the command with `"tab"` and exit code 3: tabs that keep going are not mended by another one.
- Only a lost tab is reconnected. A page that is there and does not answer (`"readings"`), or every trigger turned off (`"faults"`), ends the command as before.
- `--timeout`, `--once` and signals work while it reconnects. `--once` is not satisfied by `recovered`.

## Steps that act

A watch file's steps may only read (`if`, `return`) unless you allow more. A file whose steps `click`, `hover`, `type` or `select` does not start, and says:

```text
watch: this watch file has steps that act on the page (click, hover, type, select). Read it, and if that is what you want, allow this content with --allow-steps 3f2a…, or keep the permission for the watch named mail with "watch allow"
```

Read the file, then run it with that hash, or [keep the permission](#keeping-a-permission). The permission is for that content: a file that was changed since has another hash and does not start. The watch is then one that acts, with every fence of [A watch that acts](tools.md#watching-a-tab-across-calls): it is pinned to the page it was sent to (or to `urlPrefix`), acts on nothing while it is being armed, sends no action twice for one appearance of an item, and its tab reads as visible and focused to its page.

The hash shows you what will act and ties the permission to it. It is no protection against a program that can already run commands as you: such a program can pass the flag itself, or drive the browser directly.

## Keeping a permission

`--allow-steps` and `--allow-exec` are for one run. `watch allow` keeps the permission for a watch name, so that the watch starts without them until its file changes:

```sh
mcp-browser-dev-tools watch allow mail
```

```json
{
  "type": "grant",
  "name": "mail",
  "file": "/Users/me/.mcp-browser-dev-tools/watches/mail.json",
  "sha256": "3f2a…",
  "url": "https://mail.example.com/inbox",
  "steps": { "click": 1 },
  "programs": [
    {
      "on": "event",
      "path": "/Users/me/bin/on-mail",
      "sha256": "9c1e…",
      "arguments": ["--inbox"]
    }
  ],
  "confirm": "b71d…",
  "allowed": false
}
```

```text
watch allow: nothing was changed. The line above is what the watch named mail may do beyond reading its page. If that is what you want, give the same command again with --confirm b71d…
```

- **It shows first, and allows only what it showed.** Without `--confirm` nothing is recorded: the line says which file was read (its real path), the page it opens, how many steps of which kind act on the page, and each program with its resolved path, its own SHA-256 and its arguments. `confirm` stands for all of that: the name, the file's content, and each program as it was found. Given that value back, the command reads the file and the programs again and records the permission only if they still make the same value: a program that was replaced in between, or another `--name`, is not what you looked at. `allowed` says whether exactly that is allowed already.
- **It is for one name and one content.** The same file under another `--name` has no permission, and a file that changed is asked for again. A name has one grant: allowing another content lets go of the one before.
- **Steps and programs are allowed separately,** as the file had them: a permission for steps never starts a program.
- **The programs are allowed as they were.** A start by a kept permission refuses a program whose file is no longer the one that was shown, and says to run `watch allow` again. (`--allow-exec` takes a program as it is at each start, as before.)
- `watch allow --list` prints what is allowed, one JSON line for each name. `watch allow --revoke=<name>` takes it back; it also takes a grant's `id` or a file's hash (a word that is a watch's name is that watch, whatever else it could be), and reads neither the file nor a program, so it works when they have changed or gone. A watcher that is running goes on until it is stopped.
- An option that is given is checked as before: a wrong `--allow-steps` or `--allow-exec` is refused whatever was kept.
- The permissions are kept in the state directory, never beside the watch file, for at most 200 names. If that file cannot be read as the command wrote it, nothing is allowed by it and it is left as it is. A state directory that is given by a relative path (`MCP_BROWSER_STATE_DIR=.state`) keeps no permissions: it would be a folder of whatever directory the command is started in.
- A permission that is taken back while a watcher is starting is gone for that start too: it is looked for again once the watcher has its name.

What this is and is not, as for the options: it ties your permission to a name and a content, and shows what will run. It is no protection against a program that can already run commands as you, which can run `watch allow` itself.

## Running a program

A pipe (top of this page) runs your program wherever there is a shell. `on` in the watch file is for a watcher with no shell around it, such as a service or a watcher on Windows, and for running a program once for each item where keys are kept.

A program to start from is in the repository: [`examples/watch-notify`](https://github.com/Hinaser/mcp-browser-dev-tools/tree/main/examples/watch-notify) asks a model which events are worth interrupting you for and sends those to your phone or chat.

```json
{
  "url": "https://mail.example.com/inbox",
  "triggers": [{ "name": "mail", "items": ".unread" }],
  "on": {
    "event": { "exec": ["/Users/me/bin/on-mail", "--inbox"] },
    "fault": { "exec": ["/Users/me/bin/tell-me"], "timeout": 10 },
    "ended": { "exec": ["/Users/me/bin/tell-me"] }
  }
}
```

- `on.event` runs for every `event` line, `on.fault` for every `fault` line, and `on.ended` once, after the `ended` line. There is one program for each; where you want two, yours starts the second. `on` does not go with `--once`.
- `exec` is the program's absolute path, then its arguments: at most 32 strings. `timeout` is in seconds, 1 to 300, and 30 when left out.
- On Windows the program is an `.exe` on a drive. A `.cmd`, a `.bat` or a script is run by naming its interpreter: `["C:\\Program Files\\nodejs\\node.exe", "C:\\Users\\me\\on-mail.mjs"]`.
- **The program gets the line on its stdin**, exactly as it was printed, and nothing else: the arguments are passed as the file has them, and there are no placeholders. (A [trigger's own program](#a-triggers-own-program) can be given an id from the page.) What it prints is discarded. Exit code 0 means it worked.
- It is started directly, not through a shell, in your home directory, with the environment the watcher was started with. The watcher refuses a file that is neither a script naming its interpreter nor a program of the system's own format, because the system would hand such a file to `/bin/sh`. A program file that passes this and that the system still cannot run, such as one built for another kind of machine, may be handed to `/bin/sh` by the system itself; the watcher does not look for that.

### Allowing it

A file with `on` does not start, and says:

```text
watch: this watch file starts programs (on). Read it, and if that is what you want, allow this content with --allow-exec 3f2a…, or keep the permission for the watch named mail with "watch allow"
```

Read the file, then run it with that hash, the same one `--allow-steps` takes, or [keep the permission](#keeping-a-permission). A file with steps that act and with `on` needs both options, where it runs by the options.

Before a tab is opened, each program's file is looked at and a notice says what will run:

```text
watch mail: on.event runs /Users/me/bin/on-mail (sha256 9c1e…) with 1 argument
```

The path is followed through links, and what it leads to is what runs for the whole run. On macOS and Linux the file must be executable, yours or root's, not writable by anyone else, and either a native program or a script that starts with `#!`. A file that fails this is refused before anything starts.

Before each start the file is looked at again. If it is gone or has changed, it is not started: a `fault` line says `exec-changed`, and that kind of program is off until the watcher is started again (`--exit-on-fault` ends the watcher there).

What this does and does not give you:

- The hash ties your permission to the file's content: another program, argument or timeout is another hash. It does not cover the program's own content, or anything the program loads. A watcher that is started again with `--allow-exec` runs whatever is at the path then, and says its hash; one that runs by a permission `watch allow` kept refuses a program that is no longer the one that was allowed.
- The check before each start is a diagnostic. A file can change between the check and the start, and only the first string of `exec` is checked: not a script you hand to an interpreter, and not the interpreter a `#!` line names.
- The line on stdin is text from a page. A program that passes it to a shell, or treats it as code, lets the page run commands as you.
- The environment and the home directory are the watcher's. Whatever started the watcher decides them, so a variable such as `NODE_OPTIONS` reaches the program. For a service, give it a small environment, and give paths in `exec` in full.
- It is no protection against a program that can already run commands as you: such a program can pass the option itself.

### One at a time

The programs run one at a time, in the order of their lines, and nothing is retried. They never hold up the watching: a line is printed first and then waits for its program. At most 100 lines wait; a line that finds 100 waiting gets no program, and one `fault` line says `exec-overflow`.

A program that fails is a `fault` line:

```json
{
  "type": "fault",
  "name": "mail",
  "at": "…",
  "seq": 8,
  "fault": {
    "kind": "exec-failed",
    "on": "event",
    "of": 7,
    "reason": "exit",
    "code": 3
  }
}
```

`of` is the `seq` of the line the program was for. `reason` is `"exit"` (with `code`), `"signal"`, `"timeout"`, `"spawn"` (it could not be started) or `"stopped"` (`watch stop --now`). `on.fault` runs for these lines too, but not for a failure of its own program.

A program that takes longer than its `timeout` is ended: it and what it started get `SIGTERM`, and `SIGKILL` two seconds later. On Windows the program itself is ended, and what it started is not. A process that detached itself can survive that, and so can one that ignores `SIGTERM` after the program itself has exited: nothing is sent to a program's group once the program is gone.

### Once for each item

- Without `"afterGap": "fire"`, an item is reported once in a run, so its program runs once in a run. Started again, the watcher takes the page as its baseline.
- With `"afterGap": "fire"`, an item's key is written down right before its program starts, and not before. So an event that did not get its program (the watcher stopped or died first, 100 lines were waiting, or the program could not be started) is reported again at the next start, marked `"late": true`, and gets its program then; one whose program had started is not run again. A program is started at most once for one appearance of an item.
- A watcher that died while a program was running cannot know how that ended. The next start says so once, with a `fault` line of kind `exec-unknown`.
- What a step acted on is written down before the action, as always. If the watcher dies between the action and the program, the program is not run: an action is never repeated to get a program run.

### When the watcher ends

- The program that is running is waited for, up to its `timeout`. No other is started; the lines that did not get their program are counted in the `ended` line as `unrun`.
- Then `ended` is printed and the `on.ended` program runs, with that line on its stdin. If it fails, a notice on stderr says so; the exit code stays what it was. It does not run where the watch could not be armed, since there is no `ended` line then, and it cannot start a watcher under the same name, which is still taken until the command exits.
- `watch stop <name>` waits for all of that: 30 seconds plus the programs' timeouts. `watch stop <name> --now` ends the running program, starts no `on.ended`, and waits 20 seconds.
- A second Ctrl+C ends the running program and exits at once. A watcher that is killed leaves a running program running.

## A trigger's own program

`on` at the top of the file gives every event's line to one program, on its stdin. A trigger can have an `on` of its own instead, whose program is told which item it is for in its arguments or its environment:

```json
{
  "url": "https://tracker.example/board",
  "triggers": [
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
  ]
}
```

### What reaches the program

Whoever can write on the page chooses its text: a ticket's title, a mail's subject, a chat message. So only this much of the page reaches such a program:

> An id: 1 to 64 characters of `A-Z`, `a-z`, `0-9`, `_`, `-` and `.`, beginning with a letter or a digit, that matches in full the pattern the file gives for its field. It is passed as one whole argument or one whole variable, to a program that is started directly.

An id holds no space, quote, slash or line break, nothing a shell gives a meaning to, and cannot begin an option. That alone still leaves room: an id can be a word (`reboot`), a host name, or a sentence written with hyphens. **What narrows it to your ids is the field's pattern**, so write it as tightly as the ids are (`[A-Z]{2,10}-[0-9]{1,7}`, not `.+`). As a guard against the commonest slip, each pattern is tried on a few sample sentences written with hyphens, dots and underscores when the file is read, and one that takes any of them is refused, with the sentence it took. Passing that is no proof that a pattern is tight: it is a few samples. A title or a sender's name cannot be passed this way; text goes to a program on its stdin, where it is data.

- **A value is a whole argument or a whole variable.** A string of `exec` after the first, or a value of `env`, is plain text or exactly `{field}`. `"--key={key}"` and `"ticket-{key}"` are refused when the file is read: that is how `["/bin/sh", "-c", "open {key}"]` would be written. A program that wants the id inside a longer string builds it itself.
- **Every field that is used says what its value looks like**, with `match`: a regular expression (JavaScript, with the `u` flag, at most 200 characters) that the whole value must match. A pattern without anchors has them all the same. The id rule above is checked first, whatever the pattern says: a pattern cannot widen what a program may be given.
- **A value that fails is not repaired.** Nothing is cut out of it or escaped to make it fit: the program is not started for that event. (A field's text is read as everywhere else, with the white space around it left off.) The `event` line is printed as always, and a `fault` line says `{"kind":"exec-rejected","trigger":"updated","of":7,"field":"key"}`, with the field's name and never its value. At most one such line for a trigger in 10 minutes; the `ended` line counts them all as `rejected`. A step of that trigger that already acted on the item has acted.
- **The program is given nothing to read** unless its `on` says `"stdin": "event"`, which gives it the event's line, text from the page. A program that starts an agent reads a piped stdin into the prompt, and an id that was checked must not bring the page's text along by accident.
- **Variables are named `WATCH_…`** (`WATCH_` and 1 to 40 of `A-Z`, `0-9`, `_`; not `WATCH_REPORT_DEPENDENCIES`, which Node reads for itself), at most 10, and are set for that one program beside the watcher's own environment. A value from the page can so never be `PATH` or `NODE_OPTIONS`.
- A pattern is given 50 ms for a value and 250 ms for the values of one event; one that takes longer is no match.
- The arguments of a running program can be seen by other users of the machine, as any program's.

What a program does with an id is the program's. It was chosen by the page: a program that acts on a ticket checks that the key is of a project it knows, and one that passes it to a shell (`sh -c`) or to a model as an instruction has given the page a say.

Whoever can write on the page can also keep the program from running: once it was started or tried 30 times within 10 minutes, the next item that would start it turns it off for the run, and one refused value ends a watcher started with `--exit-on-fault`. A watcher that must not be silenced this way is restarted by its supervisor, and its `fault` lines are looked at.

### When it runs

- For each `event` line of its trigger, **in place of** the file's `on.event`, not as well. A trigger without an `on` of its own still gets `on.event`. An event whose value was refused, or that was passed over (below), does not fall back to `on.event`.
- In the same lane as the file's programs: one at a time, in the order of their lines.
- **`per`** names the fields that say what the program is for; left out, it is what tells the trigger's items apart: its `key` fields, every field where it has no `key`, and one thing for `"key": "presence"`. While a program for the same `per` values waits or runs, another event with those values starts none. (A value of 2,000 characters, the most a field hands over, may have been cut: such an event is a thing of its own.)
- **`minIntervalMs`** (up to 24 hours; 0 when left out): after a start, events with the same `per` values start none for that long. It is counted in memory, for the last 1,000 things of a trigger, and anew when the watcher is started again.
- Events that started no program for either reason are counted in the `ended` line as `skipped`.
- Name in `per` the field the program is given. Where `per` is something else, such as an owner, another item with the same `per` values takes the place of yours while its program waits or runs and for `minIntervalMs` after.
- **A trigger's program is started 30 times in 10 minutes and no more**, counting the times it could not be started. The next event that would start it while 30 starts or tries lie within the last 10 minutes is a `fault` line, `{"kind":"exec-max-runs","trigger":"updated"}`, and that trigger's program is off until the watcher is started again; what would have started it counts as `skipped`. The other triggers go on.
- `timeout`, the look at the program's file before each start, `exec-failed` and `exec-changed` are as for the file's programs; in those lines `on` reads `"trigger:updated"`. A program whose file changed turns off that trigger's program only.
- With `"afterGap": "fire"`, an event whose value was refused or that was passed over counts as seen: it is not for later. One that did not get its program for another reason (the watcher ended first, 100 lines were waiting, the program's file had changed) is reported again at the next start, as for the file's programs.

### Allowing and trying it

- It needs `--allow-exec`, or `watch allow`, as any program of the file, and does not go with `--once`. `watch allow` shows for each such program its arguments as the file has them, its variables, `fromPage` (each field that is passed, with its pattern) and `stdin`.
- At the start a notice says what it is given: `watch board: trigger updated runs /Users/me/bin/open-ticket (sha256 9c1e…) with 2 arguments, 1 of them from the page (key), and 1 variable from the page (WATCH_TICKET)`.
- `--dry-run` starts nothing. Each `match` line of such a trigger has `exec`, the program and its arguments as they would be passed for that item, and `env`; or `rejected`, the fields whose value would be refused. That is where a pattern is tried against the real page.
- `match` and a trigger's `on` are the `watch` command's own. The `watch` tool does not take them: no program starts from the server, and no pattern runs in it.

### Starting an agent

- Pass the id and nothing else. The agent fetches the ticket itself, with a tool that is signed in for it, and treats what it reads as text from outside.
- Never put text from the page into a prompt: not a title, not a body, not through stdin.
- Start what returns at once, such as a terminal or a queue: the lane runs one program at a time, and a program has at most 300 seconds.

## What it does not do

- **`watch start` starts this package's own `watch` command in a herdr terminal, and nothing else.**
- **It starts no program unless the file names one and you allow it**, for one run or with `watch allow`, and never through a shell. Of the page, nothing goes into a program's arguments or environment but an id that a trigger's `on` names. See above.
- **It keeps nothing between runs unless you ask.** Started again, it takes what is on the page as its baseline: what came while it was not running is not reported. (A trigger with `"existing": "fire"` reports what is on the page at every start.) `"afterGap": "fire"` changes that; see above.
- **It does not reconnect unless you ask.** When the browser or its tab goes, it ends with `"tab"` and exit code 3. `--reconnect` changes that; see above.
- **It runs one watch.** Two commands can run at once under two names, each with a tab of its own.
- **It does not guard its tab from other programs.** An agent's MCP server attached to the same browser sees the watcher's tab as any other tab, and can act on it or close it.
- **It asks no site but the page's own.** A trigger that reads an endpoint asks an address of the origin its page is on, by `GET`, and follows no redirect.
- Firefox is not supported: it takes one automation session, and an agent's server may hold it.

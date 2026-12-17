# Changelog

All notable changes to this project will be documented in this file.

The format is based on Keep a Changelog, and this file starts tracking
changes from the point it was introduced rather than reconstructing older
release history retroactively.

## [Unreleased]

### Added

- `CDP_BASE_URL` may be the `ws://` or `wss://` address of a browser's
  own WebSocket, for a browser with no debugging port to ask: the Chrome
  you use every day, with remote debugging turned on at
  `chrome://inspect/#remote-debugging` (Chrome 144 and later, at
  `ws://127.0.0.1:9222/devtools/browser`), or a hosted browser that gives
  one address. The server keeps one connection to such a browser and
  reaches every tab through it, so Chrome asks its person once. A call
  made while the browser has not answered comes back after 20 seconds
  and says so, and the next one waits for the same connection; the
  `watch` and `run` commands wait. `ensure_browser` starts no browser
  there. The address is shown without its path and query, and
  `watch start` passes on only the one that holds no id and no token.
  With `serve --bootstrap-wsl-relay` it stays a WebSocket address, at
  the relay. A host that is not this machine still needs
  `MCP_BROWSER_ALLOW_REMOTE_ENDPOINTS=1`.

### Changed

- **Breaking:** `take_screenshot`, `record_video` and `record_trace`
  write a file only inside the server's working directory, the system
  temp directory, `/tmp` (on macOS and Linux), and the directories
  listed in the new `MCP_BROWSER_OUTPUT_DIRS` (separated by `:`, by `;`
  on Windows; a directory listed there need not exist yet). They
  took any absolute path with the right extension before, so an agent
  that a page had talked into it could replace any `.json` file with a
  trace, or put files in any folder. To go on saving to a folder outside
  those, such as the Desktop, list it in `MCP_BROWSER_OUTPUT_DIRS`. The
  list is its own: `MCP_BROWSER_UPLOAD_DIRS` adds nothing to it. Folders
  on the way are followed through symlinks before the path is judged, a
  path with `..` in it or a slash at its end is refused, and the path is
  checked before the browser is asked for a screenshot or a recording is
  stopped, so a refused path costs neither. With no `path` the tools
  write to a new temp folder as before.

### Fixed

- On Windows, a folder whose name differs from an allowed directory's
  only by case is not taken for that directory, by `upload_file` and by
  the tools that write a file: a folder there can hold both names (one
  made case-sensitive, as WSL makes them).
- A `CDP_BASE_URL` that is neither kind of address is said to be
  neither where the address is asked: by the `watch` and `run` commands
  and `watch start` before they begin, and in place of `fetch failed`
  where a tool or `doctor` reports why no Chrome or Edge was reached.
  `watch` said `no browser answers` before. The message holds no
  address.
- A debugging port that answers 404 to `/json/version`, as Chrome does
  when remote debugging was turned on in `chrome://inspect`, is said to
  be that, with the address to set, in place of
  `CDP endpoint returned 404 Not Found`.
- The `run` command says without `--verbose` what is wrong with where
  the browser is (that address, an endpoint on another machine that was
  not allowed, or a connection the browser did not answer): those
  messages are fixed text. What it is told about another setting still
  waits for `--verbose`.

### Docs

- The settings reference and the guides of `run` and `watch` say which
  addresses `CDP_BASE_URL` takes, and that allowing remote endpoints is
  about the host only (#170).

## [0.7.0] - 2026-12-14

Watch files that are kept and found by name, and a command that runs
steps with no agent, released under npm's `latest` dist-tag. The package
is 0.7.0-beta.1 with its version and two lines of the README changed:
everything it holds is described in that beta's section below.
What is new since 0.6.4:

- **A home for watch files.** `mcp-browser-dev-tools watch mail` runs
  `watches/mail.json` of `~/.mcp-browser-dev-tools/` from any folder and
  any session, and `watch allow` keeps the permission that a file's steps
  and programs need, for that name and that content.
- **Templates.** `watch new <name> --from <template> --param name=value`
  makes a watch file from one with parameters. Three come with the
  package: `gmail-from`, `chat-messages` and `github-pr-checks`.
- **`watch verify`** reads a watch's page once and fails unless every
  trigger finds an element and one element has a value for every field,
  or what the file's `verify` asks: a site that changed its markup is
  noticed.
- **A trigger that reads a JSON endpoint** of the page's own site
  (`"source": "fetch"`), for pages that do not update themselves.
- **A program for each trigger**, told which item it is for: of the page,
  only an id reaches its arguments and environment (and the event's line
  its stdin, where the file asks for that).
- **`watch start`**, inside herdr: the watcher runs in a terminal of its
  own name and outlives the session that asked for it.
- **The `run` command** runs a batch of steps that was written down, with
  no agent: named steps, checks (`expect`) and a report.

### Added

- The [watch collection](https://hinaser.github.io/mcp-browser-dev-tools/collection.html): a page of templates for the `watch` command that people send in by pull request, with the ones the package comes with, in English, Japanese and Chinese. The templates are files in `docs/collection/` of the repository, not in the package: one is downloaded and given to `watch new --from` by its path. It begins with two that need no sign-in: `statuspage-incidents` (an incident on a status page that Atlassian Statuspage hosts) and `hacker-news-stories` (a story with a word in its title). Every file is read by the package's own template reader in the tests, so none names a program, acts on its page or runs a script in it; `docs/collection/README.md` says how to add one.

## [0.7.0-beta.1] - 2026-12-13

The first beta of 0.7.0, under npm's `beta` dist-tag: `@latest` stays on
0.6.4. To try it, pin the version, such as
`npx -y mcp-browser-dev-tools@0.7.0-beta.1`. What it adds may still
change before 0.7.0.

Watch files get a home folder, a permission that is kept, a program for
each trigger, templates and a check against the page; a trigger can read
a JSON endpoint; and a batch of steps that was written down runs with no
agent, with named steps, checks and a report.

### Added

- A home folder for watch files, `~/.mcp-browser-dev-tools/watches/` (`MCP_BROWSER_HOME` names another). `mcp-browser-dev-tools watch mail` runs `watches/mail.json` from it, from any folder and any session, where a watch file written to a temporary folder was gone after a restart and unknown to the next session. A word that can be a watch name is that watch where the home folder has one, and a file's path otherwise, as before; no folder of the working directory is looked into for a name, so a checked-out repository cannot answer for a name the home folder has. The folders must be the user's alone. `watch ls` lists the folder's watch files too, with `"state": "new"` for one that never ran. See [The home folder](docs/watch-command.md#the-home-folder).
- `watch allow <file or name>` keeps the permission that `--allow-steps` and `--allow-exec` give for one run. It first shows what the file may do beyond reading its page (the steps that act, and each program with its resolved path, its own hash and its arguments), with a value that stands for all of it, and records the permission only when that value is given back with `--confirm`. A permission is for one watch name and one content, for steps and programs separately, and for the programs as they were: a start by a kept permission refuses a program whose file has changed since. `watch allow --list` and `watch allow --revoke <name>` list and take back, without reading the watch file. `watch ls` shows `allowed` for a file whose content is allowed. See [Keeping a permission](docs/watch-command.md#keeping-a-permission).

- A trigger of a watch file can have a program of its own (`"on": { "exec": ["/path/open-ticket", "--key", "{key}"] }`), which is told which item it is for. Of the page, only an id reaches it: 1 to 64 characters of letters, digits, `_`, `-` and `.`, beginning with a letter or a digit, that matches in full the pattern its field gives with `match`, passed as one whole argument or one whole `WATCH_` variable. A value that fails starts no program and is never repaired (`exec-rejected`); a value inside a longer string (`"--key={key}"`) is refused when the file is read. The program is given nothing to read unless it asks for the event's line, runs in place of `on.event` for its trigger, one at a time for the same `per` values and not again within `minIntervalMs`, and is turned off by the next event once it was started, or tried and could not be started, 30 times within 10 minutes (`exec-max-runs`). A pattern that takes one of a few sample sentences written with hyphens, dots or underscores is refused when the file is read. `--dry-run` shows what it would be given for each match. See [A trigger's own program](docs/watch-command.md#a-triggers-own-program).

- `watch verify <file or name>` reads a watch's page once, without `where`, and fails unless every trigger finds an element and one element has a value for every field, or what the file's `verify` asks. A watch file for a site that changed its markup used to go on reporting nothing; on 2026-12-11 two fields of a chat watch read nothing in every element and nothing said so. `--all` verifies every watch of the home folder, and `watch ls` shows what was found, marked stale when the file has changed since. `watch rm <name>` forgets it. See [Checking a watch against its page](docs/watch-command.md#checking-a-watch-against-its-page).
- Templates: a watch file with parameters, from which `watch new <name> --from <template> --param name=value` makes a watch file in the home folder. A parameter may stand only where a value is data (the page's address, and what a `where` compares with), an address must lead where the template says once its parameters are filled in, and a template names no program and has no step that acts. `--replace` makes a watch again and keeps the `on` and `afterGap` its owner added, where what an `on` is given has not changed. `watch templates` lists them with the date each was last seen to work. The package comes with three, each seen to work in a signed-in browser on the day it says: `github-pr-checks` (a job of a pull request's checks appears, or comes to a result it has not had), `gmail-from` (a new mail in a conversation of the Gmail inbox that a sender leads) and `chat-messages` (a message in a Google Chat direct message or space, a person's or an app's). See [Templates](docs/watch-command.md#templates).

- `watch start <file or name>`, inside herdr (`hc`): runs the watcher in a herdr terminal named `watch-<name>`, with no parent, so that it outlives the session that asked for it and any session finds it by name. What is started is this package's own `watch` command, by full paths and as words, for the file as it was checked (`--expect`); it returns once the watcher's own record says its watch is armed. A watcher's record and `watch ls` show the herdr terminal it runs in. Outside herdr it starts nothing. See [In a herdr terminal](docs/watch-command.md#in-a-herdr-terminal), and [`examples/watch-herdr`](examples/watch-herdr/README.md) for a trigger's program that opens a terminal for each ticket that is updated.

- A watch's trigger can take its items from a JSON endpoint of the page's own site in place of the page's elements: `"source": "fetch"`, `"fetch": { "url": "/api/issues", "everyMs": 60000 }`, `"items": "$.issues"`, and fields by `{ "path": "$.key" }`. The page asks for it, signed in as it is, so no token is given to the server or written in a file; a list that shows only the rows in view, or markup that changes, no longer decides what a watch sees. Only an address of the page's own origin is asked (and under `urlPrefix`, unless the trigger says otherwise), by `GET`, with no redirect followed; the answer is JSON of at most 2 MB, read by plain paths without wildcards; and a trigger asks on a clock of its own, every 10 seconds at the soonest, with one address asked at most that often by one server. In the `watch` tool and the `watch` command, on Chrome and Edge. See [An endpoint in place of elements](docs/tools.md#an-endpoint-in-place-of-elements).

- A step of `run_steps` and `run_tabs` can have a `name`, which its entry in the result gives back, and there is a step for a check: `expect` takes the fields of a `wait_for` condition, and `count` (how many elements a selector matches, none included) or `valueEquals` / `valueIncludes` (a form control's value, compared whole). It checks until everything holds or its time is over (5 seconds unless `timeoutMs` says otherwise), and then fails with `expected`, `actual` and one sentence of both: `expected the text of #total to equal "42.00"; it was "41.00"`. `wait_for` cannot count elements or read a value, and what it saw when its time ran out is words in an error, not fields. See [Naming a step, and checking](docs/tools.md#naming-a-step-and-checking-name-and-expect).

- `mcp-browser-dev-tools run <file or name>`: runs a batch of steps that was written down, with no agent, in a tab of its own. A steps file is a `run_steps` batch with a `url` and, where it wants them, parameters (`--param id=42` for `${id}`, which may stand in an address and in a step's arguments, never in a selector or an expression). The command prints a JSON line for each top-level step and a last line with the verdict, and exits 0 when every step passed, 2 when one failed, 124 at `--timeout`, 130 when stopped, and 1 when it could not run or its tab went. A file names tools from a fixed list, and a run is held to the origins its file gives: a redirect to another site stops it before the next step. `--report <folder>` writes one HTML page with a screenshot after each named step, and `result.json`. Files kept in the home folder's `steps` are run by name. See [The `run` command](docs/run-command.md).

### Changed

- The rule that nothing of the page reaches a program's arguments or environment has one exception now, the id above. The file's own programs (`on.event`, `on.fault`, `on.ended`) are as they were: the line on stdin, and nothing in the arguments.
- The `watch` command's refusal of a file whose steps act, or that starts programs, names `watch allow` beside the option, and a watch file that cannot be found says where a watch of that name was looked for.
- A folder of `PATH` that is not the same from every working directory (a relative one, and on Windows one without its drive) is passed over when the server looks for `ffmpeg` or for a browser to launch: it would mean a folder the MCP client chooses. `watch start` already looked for `hc` that way.
- The README's Safety section says what this release adds: a permission kept with `watch allow`, the id a trigger's own program is given, a trigger that has its page ask an endpoint, `watch start` running `hc`, the files `watch allow`, `watch verify` and `watch new` write, and what the `run` command may do. It also says that the page's timer functions are wrapped while a tool's action is followed, that headers given to `set_network` can go with any request of the tab, to other sites too, where `upload_file` reads a path when the browser is on another machine, and what the log holds with `MCP_BROWSER_DEBUG_STDIO=1`.

### Fixed

- The command line keeps an option's value whole: `--name=a=b` was read as `a`, and what followed the second `=` was dropped. The `watch` command refuses an option that is given more than once, where the last one silently won.
- `watch ls` and the other commands that list wait for their lines to be taken before the command exits: through a slow pipe, the last lines of a long list were lost.
- `ensure_browser` with a `url` and `port`, `address`, `waitMs` or `skipDoctor` loads the page once when it has to launch a browser. With any of those the launch was given the URL and the page was then opened again in a second tab: it loaded twice, which matters for a URL that acts or carries a token that works once. Now only a launch that is not waited for as long as usual (`skipDoctor`, or a `waitMs` under 5000), or on a `port` or `address` other than the server's own, is given the URL, and it is then the only one to open the page: the answer's `tab` is null, and a `note` says to find the tab with `list_tabs`, or names the endpoint the browser is on. Such a call failed before when the browser did not answer yet. Any other launch starts on a blank page and opens the page in a tab of its own, as a call without those options does.
- When a browser was launched and opening the page in it then failed, `ensure_browser`'s error no longer says to call it again: the page may have opened though the answer was lost. It says to look with `list_tabs` first.

## [0.6.4] - 2026-12-12

A watch hears at once of a change in a tab that is not in front, its dry
run shows why a watch file finds nothing, and an agent finds the
background watcher with a command it can run.

### Added

- The `watch` command's `--dry-run` says, in each `trigger` line that could be read, how many shown elements `items` found before `where` (`read`), and for each field how many of them gave it a value (`valuesRead`). A `where` that keeps nothing (`"read":50,"matched":0`) is no longer told from an `items` selector that finds nothing only by trying the file again without `where`. A field that read nothing in any of the elements read is also named in a notice: its `selector` or `attr` probably finds nothing on that page, so a `where` on it would never hold. See [Trying a watch file](docs/watch-command.md#trying-a-watch-file).

### Changed

- An agent asked to say when something happens, without holding its session, finds the background watcher. `wait_for`, in the default tool list, points to the `watch` tool and its background command for a wait of minutes or more, and the `watch` tool's description gives that command as this server's install runs it: the full paths of its `node` and its `cli.mjs`, such as `/usr/local/bin/node /home/me/.npm/_npx/1a2b/node_modules/mcp-browser-dev-tools/cli.mjs watch`, where it read `mcp-browser-dev-tools watch`. That name, and `npx`, are often not on the `PATH` of the agent's shell when a client starts the server through `npx` or with a `PATH` of its own. Where the server was given another `CDP_BASE_URL` or `MCP_BROWSER_FAMILY=edge`, the description says to give the command the same. See [From an agent's background task](docs/watch-command.md#from-an-agents-background-task).
- The tool reference says that Chrome and Edge run a watch's own tab, which is not in front, at a lower priority: on a machine whose cores are all busy it may open, read and act late, and arming gives up on a tab that takes more than 15 seconds to open, or 15 more to attach. See [Watching a Tab Across Calls](docs/tools.md#watching-a-tab-across-calls).
- The `watch` command's notice for a trigger that starts fresh under `"afterGap": "fire"` names the trigger and says what it does with what is on the page now. It read `starting fresh, by existing, for rows: new in the watch file, or what their keys mean was changed`; it now reads, one line for each trigger, `trigger rows starts fresh, because it is new in the watch file or changed (its items, fields, where or key, or the file's url or urlPrefix): what is on the page now is its baseline and is not reported`, or, with `"existing": "fire"`, `what is on the page now is reported, as at a first start`.

- The README's Safety section says that the `watch` tool's description gives the full paths of the server's `node` and of its `cli.mjs`, which usually hold the user name, and that clients send tool descriptions to their model.

### Fixed

- A watch, and `wait_for`, hear of a change in a tab that is not in front, a watch's own tab included, as soon as the page makes it. The page's signal waited for a timer, and the browser runs a background tab's timers about once a second, or once a minute when the tab has been hidden a few minutes and the change comes from the page's own timer: each change reached the watch up to a second late, or a minute. Now only a change that comes less than 100 ms after the last signal still waits for a timer. Measured in a hidden tab, a change reaches the server in a few milliseconds, where it took about a second.

## [0.6.3] - 2026-12-11

What an action changed keeps more of its text, `text=` and `name=` act on
the element a text is in, and six more tools say what they do.

### Changed

- An action's `changes.text` keeps texts while they fit in 800 characters together, up to 20, in place of the first 5. Short texts that change with the content, such as an unread count or a sender's initial, no longer push it out: opening a mail in a webmail page listed the count, the sender and the initial, and left out the body. Five texts of the full 160 characters still fit, so nothing listed before is left out now, except a heading's text when its line in `added` or `updated` already gives it in full, as a control's text is left out for its line. See [What an Action Changed](docs/tools.md#what-an-action-changed).
- The descriptions of `close_tab`, `hover`, `more_tools`, `new_tab`, `read_text` and `take_screenshot`, the six tools Glama's tool-description score still rated B, say more about what each does and when to use it: closing a tab cannot be undone and `detach_tab` keeps it open; `new_tab` opens the active tab and does not attach; `read_text` leaves hidden text out, says when it cut the text, and gives `found: false` for an unmatched selector; `take_screenshot` takes the viewport and replaces a file only with `overwrite`; listing and describing with `more_tools` changes nothing. The default tool list grows from 19,772 to 20,579 characters.
- The README's Safety section also says that launching Chrome or Edge without a profile while one is running uses a new profile in the temp directory, which the server does not delete and `upload_file` can read. The configuration guide said so already.

### Fixed

- `text=` and `name=` no longer act on an element that only surrounds the text. A text is in every element around it too, and they took the first in the page: the outermost. `text=Release review`, part of a row in a mail list, clicked the middle of the page's `<main>`, where there was nothing, and `text=Settings` clicked a full-width list item past the end of its link. They now take the innermost elements that match, each moved to the innermost control or label around it that matches too, so both click the link, and `query_elements` lists one element for each place the text is, not every element around it. See [Locator Syntax](docs/tools.md#locator-syntax).

## [0.6.2] - 2026-12-09

Tool definitions that say more about what each tool does and may change,
and a new comparison run.

### Added

- Every tool declares an MCP annotation of what it may change: `readOnlyHint` for the tools that only read, and `destructiveHint`, false or true, for the others. Clients may use them to approve or run calls; they are hints, not a security boundary. See [Tools](docs/tools.md).

### Changed

- Fuller descriptions for `get_console_messages`, `get_network_requests`, `navigate`, `reload`, `evaluate_js`, `press_key`, and `scroll`: what each returns, what it leaves in place (reading the buffers does not clear them; a navigation ends the old refs), and when to use it. They were the lowest-rated tools in Glama's tool-description score. With the annotations, the default tool list grows from 17,785 to 19,772 characters; in a benchmark against 0.6.1 with Sonnet 5.5 and Haiku 5.5, turns and cost per task stayed level.
- The README's Measured section has a new comparison run on this release, against Playwright MCP 0.0.86 and Chrome DevTools MCP 1.15.0: 15.4 s, 5.1 turns, and $0.044 per task here, against 20.4 s, 7.6 turns, and $0.048, and 19.7 s, 7.7 turns, and $0.053.

## [0.6.1] - 2026-12-09

Two changes for an agent that waits on a page or uses the refs a snapshot
prints, and the documentation the package ships with.

### Changed

- `wait_for` on Chrome and Edge also checks its condition whenever the page says it may have changed, as the `watch` step and the `watch` tool already do, at most every 100 ms. An agent waiting a long time sets a slow `pollIntervalMs` (in recordings for the Pages gallery, Claude Haiku 5.5 chose 5000 every time), and the wait then answered seconds after the page changed. The interval stays as the fallback for changes the signal does not cover, and on Firefox.
- The README has a table of five errands from the Pages gallery, each one real run of Claude Haiku 5.5 in Claude Code, linked to its prompt and video.
- Every client example in `docs/configuration.md` sets `MCP_BROWSER_USER_DATA_DIR`, as the README's Quick Start does, so an agent that installs the server from the docs gives its browser a profile of its own.

### Fixed

- A ref given bare, as `get_snapshot` prints it (`e12`, or `f2e7` in a frame), is the same ref as `ref=e12`. It was read as a CSS type selector for an element named `e12`, which pages do not have: an action reported no match, and `wait_for` waited until its timeout. An element whose tag is named like a ref is selected with `css=e12`. In a recording for the Pages gallery, Claude Haiku 5.5 passed the bare ref of a heading to `wait_for` with a 30-minute timeout and was stopped after 5 minutes. A ref the page does not know now fails at once, as `ref=` did. Handler and `watch` selectors that may not be refs also refuse the bare form.

## [0.6.0] - 2026-12-08

The page watcher, released under npm's `latest` dist-tag. It holds
everything in 0.6.0-beta.1 to 0.6.0-beta.7, described in their sections
below, and the two fixes listed here. What is new since 0.5.9:

- **Reacting during a call.** `run_steps` takes `handlers`, for things that
  may appear while a batch runs, such as a cookie banner, and has a `watch`
  step that waits for one of them.
- **Watching across calls.** The `watch` tool, with `unwatch` and
  `list_watches`, reads a tab whenever the page changes and keeps what is
  new as events for the agent to pull. It works on a tab you attached or
  on a background tab of its own, can be pinned to part of a site with
  `urlPrefix`, and is used up by its first item unless armed with
  `"once": false`. Firefox has the `watch` tool too, reading on a timer.
- **Watching without an agent.** `mcp-browser-dev-tools watch <file>`
  watches a page from a terminal and prints a JSON line for each thing that
  happens. `watch --help` describes the file. The command can try a file
  (`--dry-run`), reconnect when the tab or the browser goes, report what came
  while it was stopped, and start a program the file names, only with
  `--allow-exec` and the file's hash. Chrome and Edge only.
- **Watches only read** unless the server is started with
  `MCP_BROWSER_ENABLE_WATCH_REACTIONS`: `1` lets a watch armed to act click
  and type in a background tab of its own, `attached` also in a tab you
  attached, between the calls on that tab.
- **Input to tabs that are not in front.** On Chrome and Edge, the first
  click or typing in a tab asks the browser to treat it as focused, so input
  arrives when the tab is in the background.
- **Hardening.** Paths spelt as a Windows network share are refused for
  captures, uploads and now profile folders; `upload_file` gives one error
  for every path it will not read; several ways past the `file://` guard at
  launch are closed. Every beta, and this release, was audited before it
  was tagged.
- **Beside the package**, the repository has an agent skill for the watcher
  (`skills/browser-watch`) and an example program for a watch file's `on`
  that tells you only what matters (`examples/watch-notify`).

### Security

- On Windows, and from WSL, `launch_browser`, `ensure_browser` and `mcp-browser-dev-tools open --user-data-dir` refuse a profile folder spelt as a network share (`\\host\share\…`) or as a device, as named or once a leading `~/` is expanded, before anything looks at it. The server looked for the profile's lock file there and the browser opened the profile there, and either made Windows sign in to that host, which a page could have talked the agent into naming. Captures and uploads already refused that spelling. A drive letter mapped to a share, and the folder set in `MCP_BROWSER_USER_DATA_DIR`, are used as given.

### Fixed

- `record_video` no longer cuts the end off a recording when the page stops changing before `stop`. Each frame's duration was rounded to the millisecond by itself, and over many frames the rounding could add up past the half frame before the end where the last frame is repeated. ffmpeg then dropped the repeat, and the video ended one frame after the page's last change instead of at `stop`. In one recording of 85 frames, 1.6 of the 11.4 seconds were lost. Frame times are now rounded from the first frame, and durations taken between them; a frame painted in the last half frame before `stop`, which would not show for a whole frame of the video, is left out.

## [0.6.0-beta.7] - 2026-12-06

The seventh beta, under npm's `beta` dist-tag: `@latest` stays on 0.5.9.
To try it, pin the version, such as
`npx -y mcp-browser-dev-tools@0.6.0-beta.7`. What it adds may still
change before 0.6.0.

`watch --help` now describes the watch file where only the package is
installed, and `upload_file`'s error no longer tells whether something is
at a path outside the folders it may read.

### Changed

- `mcp-browser-dev-tools watch --help` (or `help watch`) describes the watch file: its fields, an example for the replies in a chat thread, how to start it as a background command for the next item or for every item, what its lines and exit codes say, and its options, with a link to the page of the installed version. The `watch` tool's pointer to the command, the command's usage error and the general `--help` lead to it. The package holds no `docs` folder, so an agent sent to the command from the tool list had nothing to read where it was installed.

### Security

- `upload_file` gives one error for every absolute path it will not read: one where nothing is there, a folder, or a file outside the folders it may read. Its error used to differ between those, so for a path outside the folders it said whether a file or a folder was there, though not what it held. The error now reads "… is not a file in the directories upload_file may read", with the folders, in place of "No file at …", "Not a regular file: …" and "… is outside the directories …".

## [0.6.0-beta.6] - 2026-12-03

The sixth beta, under npm's `beta` dist-tag: `@latest` stays on 0.5.9.
To try it, pin the version, such as
`npx -y mcp-browser-dev-tools@0.6.0-beta.6`. What it adds may still
change before 0.6.0.

It changes no behavior: it makes the `watch` command easier to find for
an agent that should be told about a page while it waits.

### Changed

- `more_tools` names watching a page among the tools it holds, and the
  `watch` tool's description points to the `watch` command for an agent
  that should be told about a page between calls: a pull never wakes
  an agent, and a background command can.
- The docs and the skill show that use, in
  [From an agent's background task](docs/watch-command.md#from-an-agents-background-task):
  the `watch` command under a client's background task, such as Claude
  Code's `Monitor` tool, with `--once` for one item, and `--timeout`
  with `"afterGap": "fire"` for a monitor that is started again.

## [0.6.0-beta.5] - 2026-12-02

The fifth beta, under npm's `beta` dist-tag: `@latest` stays on 0.5.9.
To try it, pin the version, such as
`npx -y mcp-browser-dev-tools@0.6.0-beta.5`. What it adds may still
change before 0.6.0.

It changes what the `watch` tool does by default: a watch is now a wait
for one thing. If you arm a watch to follow a page, add `"once": false`.

### Changed

- A watch armed with the `watch` tool is used up by its first item: the
  reading that reports one is its last, its tab of its own is closed,
  and its last event is `ended: "once"`. Until now it reported every new
  item until `unwatch`; arm it with `"once": false` for that. From the
  first item on, a pull's reply says `"watching": false`. The `watch`
  step and the `watch` command are as before.

## [0.6.0-beta.4] - 2026-12-02

The fourth beta, under npm's `beta` dist-tag: `@latest` stays on 0.5.9.
To try it, pin the version, such as
`npx -y mcp-browser-dev-tools@0.6.0-beta.4`. What it adds may still
change before 0.6.0.

It lets a watch do something about what it sees. A watch file can name a
program to start for each line, and a watch can be let act on a tab you
attached. Beside the package, the repository gains an agent skill for
the watcher and an example program that tells you only what matters. A
run of the whole test suite on Windows led to several fixes there.

### Added

- `"on"` in a watch file: the `watch` command starts a program for every
  `event` line (`on.event`), for every `fault` line (`on.fault`), and once
  after the `ended` line (`on.ended`), where `--allow-exec` carries the
  file's hash. The program is started directly, never through a shell,
  with the line on its stdin and nothing of the page in its arguments;
  one runs at a time. With `"afterGap": "fire"` a program is started at
  most once for one appearance of an item, and an event that did not get
  its program is reported again at the next start. `watch <file>
  --dry-run` prints the programs a start would run.
- `MCP_BROWSER_ENABLE_WATCH_REACTIONS=attached`: a `watch` armed with
  `"reactions": "act"` and `"tab": "attached"` acts in a tab you attached.
  A reaction acts only while no tool call is on that tab, and a call that
  comes while one acts waits for it; the watch is pinned to the path the
  tab is on, one watch that acts per tab, and a `confirm` on the tab is
  dismissed while the watch lives. `1` keeps meaning a tab of the watch's
  own only. Chrome and Edge.
- `examples/watch-notify` in the repository (not in the npm package): a
  program for `on` in a watch file that asks a model which events are
  worth interrupting you for, and sends those to ntfy, a chat webhook or
  the Mac's notifications. The model is the Claude Code you are signed
  in to, started with every tool removed (no API key), or the Claude
  API. It tells of faults and of the watcher's end
  too. It only reads: the model gets no tools, and what is sent is cut to
  size and cleared of what a phone or a chat would make a link or a
  mention of.
- An agent skill for the watcher, in `skills/browser-watch` of the
  repository (not in the npm package): which of handlers, the `watch`
  step, the `watch` tool and the `watch` command fits a task, and how to
  write each. Copy the folder into your agent's skills folder.
- `watch stop <name> --now` ends the program a watcher is running instead
  of waiting for it. `watch stop` waits as long as the watcher's programs
  may take.

### Changed

- The files of `MCP_BROWSER_LOG_FILE` and `MCP_BROWSER_TIMING_LOG` are
  created readable and writable by the owner alone. A file that is already
  there keeps its permissions.
- `fault` lines can be about a program (`exec-failed`, `exec-changed`,
  `exec-overflow`, `exec-unknown`), and take a `seq` of their own like
  every other line. `ended` carries `unrun` where lines did not get their
  program, and `armed` carries `commands`.
- On Windows, `take_screenshot`, `record_trace` and `record_video`
  refuse a `path` spelt as a network share (`\\host\share\…`) or as a
  device: writing there made Windows sign in to that host, which a page
  could have chosen. A share mapped to a drive letter can still be
  written to, and so can the WSL file system (`\\wsl.localhost\…`).
- On Windows, `upload_file` refuses a path spelt as a network share
  (`\\host\share\…`) or as a device by that spelling, before the system
  contacts any host, unless the working directory, the temp directory or
  one of `MCP_BROWSER_UPLOAD_DIRS` is on that share. It was refused
  before too, but only after Windows had signed in to the host to look
  at the path. A drive letter mapped to a share is still looked at.

### Fixed

- A `run_steps` batch could read the page a moment too early after a step
  that changed it: when a timer the step had started fired while the page
  was being asked whether it had settled, neither the timer nor the
  request it began was seen, and the read returned what was there before.
  The page is now asked first and its requests are looked at after, and
  once a request or a timer is over the page gets its quiet time again
  before it counts as settled. The same wait is behind the `changes` an
  action reports.
- `take_screenshot` with a `selector`: when reaching the element scrolled
  the page, the picture could be taken before the browser had drawn the
  page where it now was, and showed what had been at that place before.
  The capture now waits for two frames after such a scroll (150 ms at most
  in a tab that draws none). Seen with Chrome on Windows.
- On Windows a path for a screenshot, a trace or a video with a colon
  after the drive, such as `name.cmd:x.png`, named a data stream of
  `name.cmd`: the capture went into the stream and an empty `name.cmd` was
  left behind, a file whose extension was never checked. Such a path is
  refused.
- A connection to the browser's debugging port that fails before
  anything was sent is made again, up to twice. On Windows about one
  `new_tab` or `attach_tab` in 150 in a tight loop failed with "fetch
  failed" or "Failed to connect to ws://…" although the browser was
  running.
- A `watch` step whose look was under way just as the page navigated
  failed with the browser's "Inspected target navigated or closed". Such
  a look is now made again a moment later, up to three times in a row,
  and finds the new page, or that the tab left its site.
- On Windows, the `ffmpegCommand` that `record_video` returns when it
  could not encode put every path in single quotes, which `cmd` does not
  read. Paths are now written as they are, and in double quotes where
  they hold a space.

## [0.6.0-beta.3] - 2026-12-01

The third beta, under npm's `beta` dist-tag: `@latest` stays on 0.5.9.
To try it, pin the version, such as
`npx -y mcp-browser-dev-tools@0.6.0-beta.3`. What it adds may still
change before 0.6.0.

It completes the `watch` command: a watch file can be tried without
running anything, a watcher can be left running across a closed tab or a
restarted browser, and one that is started again can report what came
while it was away. The tools are as in 0.6.0-beta.2.

### Added

- `mcp-browser-dev-tools watch <file> --dry-run` reads the page once, prints
  what each trigger of the watch file matches, and stops. It remembers
  nothing and runs no step, so a file can be tried before it is left alone.
- `"afterGap": "fire"` in a watch file: the `watch` command keeps the keys
  its triggers have seen, as keyed hashes in the state directory, and a
  watcher that is started again reports what came while it was away, marked
  `"late": true`. A report is given at least once and an action is sent at
  most once; more than 20 late items of a trigger (5 with steps) are one
  `late-burst` fault. `MCP_BROWSER_STATE_DIR` names the state directory.
- `mcp-browser-dev-tools watch <file> --reconnect`: when the watch's tab is
  closed or the browser goes, the command writes a `tab-lost` fault, waits
  for the browser, opens a fresh tab and writes `recovered`, instead of
  ending. It never starts a browser. Five lost tabs in ten minutes end it.
- `mcp-browser-dev-tools watch ls`, `watch stop <name>` and `watch rm
  <name>` list the watch names with what is kept for each, ask a running
  watcher to stop (the way to stop one on Windows without its console), and
  remove what is kept for a name.
- `--exit-with-pid <pid>` stops a watcher when that process is gone, and
  `--exit-on-fault` ends it after the first `fault` line.

### Changed

- A watch name is one watcher at a time: a second `watch` command under a
  name that is running is refused. The lock is held by the system (through
  Node's built-in SQLite) and freed when the process ends, however it ends.
  `--dry-run` takes no name.

### Fixed

- `set_network`: a request that matches a `block` or `mock` rule is failed
  when the browser refuses the block or the mock, such as a mock with a
  header the browser does not accept. It was let through to the network
  before.
- `--bootstrap-wsl-relay`: the PowerShell command that starts the relay
  doubles typographic quotes in the install path as it does the plain one.

## [0.6.0-beta.2] - 2026-12-01

The second beta, under npm's `beta` dist-tag: `@latest` stays on 0.5.9.
To try it, pin the version, such as
`npx -y mcp-browser-dev-tools@0.6.0-beta.2`. What it adds may still
change before 0.6.0.

It adds the parts of the page watcher that outlive a call: the `watch`
tool, watches with a tab of their own, watches that act, and the `watch`
command. They are for Chrome and Edge. In Firefox the `watch` tool works
too, reading on a timer (checked against Firefox on Windows); watches that
act and the `watch` command are not available there.

Audited before tagging, as the releases since 0.5.9 were. The first two
rounds each found something in the new watches, and one of them something
older in `get_events`, noted below as found by the release audit; the
third candidate came back clean from both agents.

### Added

- The `watch` tool, with `unwatch` and `list_watches`, in a new tool group
  `watch`: a watch on an attached tab that outlives the call. The server
  reads the tab when the page changes and queues what is new as events;
  the agent pulls them with a cursor, and an event is returned again until
  the next pull acknowledges it. Triggers are those of `run_steps`
  handlers, limited to steps that read (`if`, `return`): a watch only
  reads its page, unless it is armed to act (below), and runs no command.
  A watch is pinned to its tab and origin, treats an item's key as its
  identity across reloads, and ends with `unwatch`, after 10 minutes
  without a pull, or with the server. A fault that turns a trigger off is
  queued even when the queue is full, and `list_watches` names the
  triggers that are off. See "Watching A Tab Across Calls" in
  `docs/tools.md`.
- A watch can have a tab of its own: `"tab": "own"` with a `url` opens a
  background tab that the watch reads while the agent works elsewhere, and
  closes when the watch ends. It must end up on the origin it was sent to,
  so a redirect to a sign-in page fails arming and says where it went. No
  tool called without a `sessionId` lands on such a tab, and a `confirm`
  dialog raised there is dismissed, not accepted as in an attached tab (the
  release audit found that a watch that only reads was saying yes to them).
- `urlPrefix` on a watch, for either kind of tab: readings are taken only
  on pages at or under that URL's path, checked by the page before it
  reads.
- A watch can act. Armed with `"reactions": "act"`, on a tab of its own, a
  trigger's steps may `click`, `hover`, `type` and `select` inside the item
  that fired, and the watch goes on: a dialog that would end the session is
  answered while the agent works elsewhere. It is off unless the server is
  started with `MCP_BROWSER_ENABLE_WATCH_REACTIONS=1`, and works in Chrome
  and Edge only. Such a watch is pinned to the page it was sent to (or to
  `urlPrefix`), acts on nothing while it is being armed, sends no action
  twice for one appearance of an item, and sends nothing once it has ended.
  It begins no action while the browser reports its tab to be on a page
  outside the pin, and aims none into a frame (the page's own word is not
  taken for where the tab is; found by the release audit).
  Its tab is treated as focused by the browser, so that input arrives there
  in the background: the page reads as visible. A `confirm` there is
  dismissed, and the tab is never brought to the front. A reaction that
  acted queues an event with `handled: true`. See "A watch that acts" in
  `docs/tools.md`.
- A `watch` command: `mcp-browser-dev-tools watch <file>` watches a page
  with no agent running. It opens a background tab of its own in the Chrome
  or Edge that is running, reads it as the `watch` tool does, and prints
  each event as a JSON line until it is stopped, with `--once`, `--timeout`
  and `--heartbeat`. It starts no program; its exit code says how it ended.
  A watch file whose steps act on the page runs only with `--allow-steps`
  and the SHA-256 of the file. It keeps nothing between runs and does not
  reconnect. On Windows it is stopped with Ctrl+C or Ctrl+Break. See
  `docs/watch-command.md`.

### Changed

- `get_events` leaves out of the events it returns as the browser sent
  them anything named for headers, cookies, or a request's body. A
  request's raw headers, in `Network.…ExtraInfo` and WebSocket handshake
  events, hold cookies that a page's script cannot read, which
  `get_cookies` does not return either, and a paused request's body can
  hold a password. Found by the release audit.
- The `watch` step of `run_steps` looks at the page when the page says it
  may have changed, on Chromium, instead of only every `everyMs`: after a
  change to its elements, a new document, or a move inside the page. A goal
  is seen within a few tenths of a second of appearing, and a long wait on
  a quiet page costs one look a second, as before, as the fallback. The
  signal says only that something changed; it comes from a script in a
  world of its own that the page cannot see, and is removed when the step
  ends. On Firefox the step looks on `everyMs` alone and says so with
  `wakeups: false` in its result.

### Fixed

- On Chromium, `click` and `drag` on a tab that is not in front. Chrome
  moves the pointer there and drops the press, and the tool waited about
  5 seconds and then reported the click as done: the delivery check took
  the element being hovered for proof that the click had arrived. The
  first input on a tab now asks the browser to treat the tab as focused
  (`Emulation.setFocusEmulationEnabled`), until the tab is detached. Input
  then arrives as it does in the tab in front and the tab stays where it
  is, unless the input still does not arrive: the retry that brings the tab
  to the front is as before. The page reads as visible and focused for as
  long as the tab is attached. Hovering no longer counts as a click that arrived in a document
  that was not shown when the click was aimed.
- `ensure_browser` with a `url` opens the page once when it has to launch a
  browser. The URL was given to the launch and then opened again in a new
  tab, so the page loaded twice, in two tabs. The browser now starts on a
  blank page and the page opens in a tab of its own; a URL the server may
  not open is refused before a browser is launched for it, and if the
  launched browser does not take the page, the error says to call
  `ensure_browser` again. With `createTab: false`, `skipDoctor`, `waitMs`,
  or a `port` or `address` of its own, the launch still gets the URL, as
  before.

## [0.6.0-beta.1] - 2026-12-01

A beta, published under npm's `beta` dist-tag: `@latest` stays on 0.5.9.
To try it, pin the version, such as
`npx -y mcp-browser-dev-tools@0.6.0-beta.1`. What it adds may still
change before 0.6.0.

Audited before tagging, as 0.5.9 was. The audit found ways past the
`file://` guard that earlier rounds had missed, listed under Fixed below;
it was repeated on each new candidate until a round found nothing, and
each fix to the launch check was tested against a real browser.

### Added

- `run_steps` takes `handlers`: what to do when an element such as a cookie
  banner or a session dialog appears in the middle of a batch. A handler's
  steps act on that element and the batch goes on, leave it alone, or
  `return` to stop the batch with what they read. Handlers are checked
  before each step, each time an action finds its element missing or
  covered, and between the polls of `wait_for` and of an `if` with
  `timeoutMs`.

- `run_steps` has a `watch` step that waits for one of the batch's
  handlers to return, so a batch can start something and wait for its
  result in the same call while the other handlers deal with what gets in
  the way: `{"tool":"watch","arguments":{"until":["done"]}}`.

### Fixed

- On Windows, `tasklist.exe` is run by its full path. A program named
  without a directory is looked for in the working directory first there,
  so a `tasklist.exe` in the folder the client started the server in would
  have been run when a browser was launched. Found by the release audit.
- A Windows drive path such as `C:\page.html` is refused as a launch URL
  and treated as a local file elsewhere. It passed for a URL with the
  scheme `c:`, and the browser opened the file, past the `file://` guard.
  Found by the release audit.
- A URL the server is asked to open must be an absolute URL it can read.
  Strings it could not parse, such as `\\host\share\page.html`, were
  passed on, and a browser on Windows may turn them into file URLs. The
  check now also looks inside `blob:`, `filesystem:`, Firefox's
  `about:reader?url=` and Edge's `read:`, and refuses more than four
  wrappers where it used to stop looking. Found by the release audit.
- A browser is launched only on an `http`, `https`, `data` or `file` URL,
  on one of Chrome's or Edge's own pages or an extension's
  (`chrome-extension://`), written with a plain host as in
  `chrome://version`, or on an `about:` page such as `about:blank`. It
  takes no wrapper such as `view-source:`, no control characters, and,
  except in a web or file address, no letters outside ASCII. A browser's
  command line reads more leniently than a navigation: Firefox corrects a
  mistyped scheme, so `ile:///etc/passwd` opened that file, and Chrome
  tries what it cannot read as a URL as a path under the working
  directory, so `chrome:%00/../../notes.txt`, `chrome://08/../../notes.txt`
  and `data:é/../../notes.txt` opened that file when folders of those names
  were there. A web or file address with letters outside ASCII goes on the
  command line in its ASCII form (`https://münchen.de/` as
  `https://xn--mnchen-3ya.de/`), since Chrome also took some hosts for a
  path as typed, such as one holding a zero-width joiner. Other pages are
  opened with `navigate` once the browser runs.
  Found by the release audit, the reviews of its fixes, and tests against
  a real browser.
- With `MCP_BROWSER_ENABLE_UNSAFE_LAUNCH_ARGS=1`, the flags the launch sets
  itself are refused however they are written. `-remote-debugging-port=…`
  with one dash got past the check for `--remote-debugging-port`. Found by
  the release audit.
- `javascript:` URLs are refused by `navigate` and `new_tab`. One ran its
  script in the page even with `MCP_BROWSER_ENABLE_EVAL=0`.
- The server exits when its client closes stdin. With a tab attached, the
  open browser connection used to keep the process running after the
  client had gone.

### Changed

- A tool call stops when the client cancels it (`notifications/cancelled`)
  or goes away: a batch starts no further step, an action makes no further
  try, a `wait_for` stops looking, and no result is sent for it.

## [0.5.9] - 2026-11-29

Audited before tagging, the first release to be: the README's check
prompt, given to two agents with the release candidate, found no
malicious code and nothing to fix.

### Fixed

- `take_screenshot` with a `selector` in Chrome and Edge captured the wrong area on a scrolled page: the clip used the element's box relative to the viewport, which `Page.captureScreenshot` reads relative to the page, so the image showed the area above the element by the scroll offset. The clip now adds the page's scroll; the result's `clip` and `cssRect` stay in viewport pixels. Firefox was not affected.

### Changed

- The npm package no longer lists `browser-use` as a keyword: it is the name of another project.

## [0.5.8] - 2026-11-29

From a third round of audits, on 0.5.7, which again found no malicious
code and an npm package identical to its signed tag.

### Security

- `attach_tab` refuses a tab that is already on a `file://` page unless `MCP_BROWSER_ALLOW_FILE_URLS=1`, as opening one is. From such a tab, page script could move it to any other local file.

### Changed

- The README's Safety section recommends a dedicated profile through `MCP_BROWSER_USER_DATA_DIR`, says that a working directory of `/` makes every file uploadable and that `MCP_BROWSER_UPLOAD_DIRS` only adds folders, and calls the `file://` check a guardrail, not a sandbox.

## [0.5.7] - 2026-11-29

0.5.6 was tagged but never reached npm: the tests the publish run starts
with caught the `attach_tab` bug fixed here. 0.5.7 includes 0.5.6's
changes, listed below it.

### Fixed

- `attach_tab` on a tab opened a moment ago could return an empty snapshot: the tab already showed its page's URL while its document was still the first, blank one, and the load had started before the attach, so the page looked settled. It now waits, for at most 10 seconds, until the document has left `about:blank` for the tab's URL and is past loading.

## [0.5.6] - 2026-11-29 (not published)

Fixes from a second round of audits, on 0.5.5. Launching no longer fetches
the page from Node, and pages are not opened from `file://` unless
`MCP_BROWSER_ALLOW_FILE_URLS=1`: set it if your agent opens local HTML
files.

### Security

- Launching a browser at an `http` or `https` URL no longer requests that URL from the server process as well. The startup check fetched it from Node, outside the browser, once per retry until the browser answered, so a link with side effects could be hit several times. The check now covers only the browser's debugging endpoint.
- `navigate`, `new_tab`, `run_tabs`, `ensure_browser`, and `launch_browser` refuse `file://` URLs, also inside `view-source:` and Firefox's `jar:`, unless `MCP_BROWSER_ALLOW_FILE_URLS=1`. A local page shows any file the browser can read, which went around the folders `upload_file` is limited to. Playwright MCP blocks `file://` navigation by default too. Set the variable to keep opening local files.
- `doctor --url` makes one request that stops after 5 seconds and reports a redirect instead of following it.

## [0.5.5] - 2026-11-29

Security fixes from two independent audits of 0.5.4, which found no
malicious code and an npm package identical to its source. Upgrade if an
agent can call `launch_browser` or `ensure_browser` with a URL it read
from a web page.

### Security

- `launch_browser` and `ensure_browser` accept only an absolute URL that starts with its scheme, such as `https://…` or `about:blank`, as `url`. The URL goes on the browser's command line, so a value such as `--remote-debugging-address=0.0.0.0` used to reach the browser as a switch, past the `unsafeArgs` gate and the loopback check on the debugging address.
- Chromium endpoint discovery no longer follows redirects, and the debugger websocket the browser returns must be on this machine unless `MCP_BROWSER_ALLOW_REMOTE_ENDPOINTS=1`. Before, a service answering on the local debugging port could point the server at another machine.
- `relay` forwards only to a loopback `--target-host` unless `MCP_BROWSER_ALLOW_REMOTE_ENDPOINTS=1`, as `--listen-host` already did.
- The CI and publish workflows pin their actions to commits instead of movable version tags.

### Changed

- The README's Safety section says what `upload_file`, `navigate`, saved files, and `MCP_BROWSER_TOOLS` can reach, and gives a prompt for checking the package before installing it.
- The package description and keywords call it an MCP server for browser use.
- The install commands in the README and docs use `mcp-browser-dev-tools@latest`. Without a version, `npx -y mcp-browser-dev-tools` uses an already installed copy, such as a global one, so an old `npm install -g` kept clients on that version.

## [0.5.4] - 2026-11-29

The package carries the metadata for the Official MCP Registry, where it
is listed as `io.github.Hinaser/mcp-browser-dev-tools`. No change to the
server.

### Added

- The package can be listed in the [Official MCP Registry](https://github.com/modelcontextprotocol/registry) as `io.github.Hinaser/mcp-browser-dev-tools`: `package.json` has the matching `mcpName`, and `server.json` describes the npm package. A test keeps the two in step.

## [0.5.3] - 2026-11-29

GPT models through the Codex CLI read much less per task: the server
instructions are one sentence, since Codex repeats them for every tool,
and tool results are compact JSON. In the benchmark, GPT-6.1 Terra's cost
per task fell 30%.

### Changed

- The server instructions are one sentence, 127 characters instead of 1,095: start with `attach_tab`, and prefer `run_steps`. The rest of what they said is now in the descriptions of the tools it concerns: `attach_tab` (start here, by URL; later calls act on this tab), `run_steps` (batch what you already know), `wait_for` (actions already report what changed), and `click` (the locator rules). The Codex CLI appends a server's instructions to the description of every tool when the model lists them, so GPT models read 24 copies per task; in the benchmark this cut GPT-6.1 Terra's cost per task by 30%.
- Tool results are compact JSON instead of indented. Clients that show the model the text, as the Codex CLI does, no longer pay for the indentation.

## [0.5.2] - 2026-11-29

Agents write less into each call: `sessionId` can be left out, and
session ids are short. In the benchmark, Sonnet 5.5's cost per task fell
6% and Opus 5.5's 8%, with the same number of turns.

### Changed

- `sessionId` can be left out: a tool that needs a session works on the tab attached last while it is still attached, else on the only attached tab, and fails with the attached sessions to choose from when that is unclear. Tool definitions no longer list it as required. Every call an agent writes carried the id: in the comparison benchmark it was 29% of what Sonnet 5.5 wrote into its calls, and output tokens cost the most.
- Session ids are `s` and seven characters, such as `s4k2x9qa`, instead of UUIDs, so a call that does pass one stays short.
- The server instructions are 1,095 characters instead of 1,373: they leave out what the tool descriptions already say.

## [0.5.1] - 2026-11-28

An agent starts on a page that is already open in one call instead of
three: `attach_tab` finds the tab by URL and returns its snapshot. In
the benchmark, Opus 5.5 went from 7.8 to 4.7 turns per task.

### Changed

- `attach_tab` takes `url` as well as `targetId`: the tab whose URL is exactly `url`, else the one whose URL contains it. When several tabs match, or none, it fails and lists them with their target ids. It also returns the page's snapshot as `nodes`, the lines `get_snapshot` returns, taken once the page has settled as a batch waits before it reads, so starting on a page that is already open takes one call instead of three (`list_tabs`, `attach_tab`, `get_snapshot`). In the comparison benchmark these calls made the short tasks slower than with Playwright MCP and Chrome DevTools MCP, which act on the open tab at once.
- The server instructions are 1,373 characters instead of 1,600: they start from `attach_tab` by URL and drop what the tool definitions already say.

## [0.5.0] - 2026-11-28

This release cuts what a batch costs and what an agent has to write by
hand: locators can name an element by what contains it, action results
are about half the size, and a step that reads the page waits for the
page to settle. `if` steps can wait for a condition, a session can choose
how JavaScript dialogs are answered, and logs no longer quote tool
arguments or page content (#65). The default tool list is 23 tools:
`inspect_element` moves to the `state` group.

### Added

- `if` steps in `run_steps` and `run_tabs` take `timeoutMs` (at most 30000, default 0): when no branch condition holds, the conditions are checked again every 100ms until one does, and `else` runs only once the time has passed ([#63](https://github.com/Hinaser/mcp-browser-dev-tools/issues/63)). A branch that depends on a toast or a redirect after the previous action no longer needs a separate `wait_for` with `anyOf` repeating its conditions. The result then reports `attempts` and `waitedMs`. A `run_tabs` tab that times out stops the checks
- `set_dialog_answers` chooses how a session answers JavaScript dialogs ([#62](https://github.com/Hinaser/mcp-browser-dev-tools/issues/62)): `confirm` and `prompt` can each be accepted or dismissed, `promptText` sets what an accepted prompt returns, and `once: true` covers only the next dialog of each type, so the cancel path of a `confirm()` or a `prompt()` that needs input can be tested. Without it, dialogs are answered as before: `confirm` accepted, `prompt` dismissed, `alert` and `beforeunload` accepted. The answers belong to the tab, shared by every session attached to it. Chromium and Firefox. It is in the `input` group, not the default tool list
- Locators can be scoped: `a >> b` looks for `b` inside the elements `a` matches, and the part `has-text=Foo` keeps the elements whose text contains `Foo`. `[role=dialog] >> text=Delete` is the Delete button in the dialog rather than the one in a row behind it, and `tr >> has-text=Ada >> text=Delete` is the one in Ada's row. A ref, including a frame ref, can start a chain. Agents were clicking such buttons through `evaluate_js`, which skips the checks a real click makes: in real sessions, 85% of 422 scripted clicks picked their element by text or label inside a CSS scope.
- Inside `run_steps` and `run_tabs`, a step that reads the page (`evaluate_js`, `take_screenshot`, `get_snapshot`, `read_text`, the condition of a `repeat` or of an `if` whose `timeoutMs` is 0 or left out, and the other read-only tools) first waits for the page to settle when an earlier step acted on it, scrolled it, or navigated: no DOM mutations for 150 ms, the requests and short timers those steps started finished, and CSS transitions and animations with at most a second left done, for at most 2 s (10 s while a navigation an action started loads). The step reports `settledMs`. Until now only the end of a batch waited, so `click` then `take_screenshot` saw the page before it reacted and agents padded batches with `sleep`: a fifth of all steps in real sessions.
- `query_elements`, in the `state` group, lists every element a locator matches, each with a ref and a line as in `get_snapshot`, and on request its box, named attributes, and computed styles. It reads layout and styles when `MCP_BROWSER_ENABLE_EVAL=0` removes `evaluate_js`. It is not in the default tool set: in the benchmark, models given it still wrote one `evaluate_js` expression that relates each element to another, which one call of it cannot.

### Changed

- `click`, `hover`, `type`, `select`, `press_key`, `scroll`, `upload_file`, and `wait_for` name the element they acted on or waited for in one line, `element`, such as `button "Pay $42.00"`, instead of `node`, the full description with attributes, box, styles, and up to 1,200 characters of HTML. In real sessions that description was half of everything `run_steps` returned, about 1,500 characters per click. An action's line gives the role and name only, since a state read at the moment of the action can contradict the `changes` read after the page settled; `wait_for`'s line includes the state. `inspect_element` still returns the full description.
- An action's `changes` also wait for CSS transitions and animations that are running with at most a second left, so a look at the page straight after the action does not catch a layout in mid-transition. Endless animations are not waited for, and the 2 s limit is unchanged.
- `inspect_element` moves from the default tool set to the `state` group, where `more_tools` and `run_steps` still reach it. No agent called it in 35 real sessions, and 3 of 465 benchmark runs did. The default set is now 23 tools.

### Fixed

- `launch_browser`'s description named `unsafeArgs`, which is in its schema only with `MCP_BROWSER_ENABLE_UNSAFE_LAUNCH_ARGS=1`, so by default it named a parameter the model could not pass ([#64](https://github.com/Hinaser/mcp-browser-dev-tools/issues/64)). It now names it only when the parameter is exposed
- On Firefox, `confirm` dialogs were dismissed, not accepted as documented, because Firefox's WebDriver BiDi session dismissed dialogs itself before the server answered them. The server now asks, when it starts the session, for alert, beforeunload, confirm, and prompt dialogs to be left to it (`unhandledPromptBehavior: ignore`), retrying without that if Firefox rejects it. Checked on Windows with Firefox
- On Windows, `launch_browser` and `ensure_browser` no longer start a second Chrome, Edge, or Firefox on a profile that is already open ([#61](https://github.com/Hinaser/mcp-browser-dev-tools/issues/61)). Chrome and Edge handed such a launch to the running browser, which opened another window, and the result said `launched: true` even when the requested endpoint never answered because the running browser listened on another port; Firefox started a second process that kept running without the profile. The broker now checks whether the profile's lock file is held (`lockfile` for Chrome and Edge, `parent.lock` for Firefox) and, as on macOS and Linux, waits for the running browser's endpoint instead

### Security

- Logs no longer include text that can quote tool arguments or page content ([#65](https://github.com/Hinaser/mcp-browser-dev-tools/issues/65)). An incoming message that is not valid JSON is logged with its size and the position of the error instead of the `JSON.parse` message, which quoted part of it, and an uncaught exception or unhandled rejection is logged with the error's type, code, and stack frames, without its message. Both are logged at the default level. `docs/configuration.md` adds a "What gets logged" section, which names `MCP_BROWSER_DEBUG_STDIO=1` as the one setting that logs raw input

## [0.4.1] - 2026-10-22

This release fixes a server that never exited after its MCP client went
away and could fill the disk through `MCP_BROWSER_LOG_FILE` (#57).

### Fixed

- When the MCP client went away, a write to the closed `stderr` pipe failed with `EPIPE`, and logging that uncaught exception wrote to `stderr` again, so the server never exited and, with `MCP_BROWSER_LOG_FILE` set, appended a stack trace to the file until the disk filled ([#57](https://github.com/Hinaser/mcp-browser-dev-tools/issues/57)). `serve` now handles errors on `stdout` and `stderr`: `EPIPE` on either, or any error on `stdout`, shuts the server down with exit code 0, and after an error on `stderr` the logger writes only to the log file. A failing `stderr` write no longer throws from the logger, and only the first uncaught exception or unhandled rejection is logged. A shutdown runs once whatever starts it, so a signal during it no longer cuts cleanup short or turns exit code 1 into 0. The log file is also capped: past 10 MB it moves to `<file>.1` and a new file starts

### Changed

- `PERFORMANCE.md` adds Claude Haiku 5.5, measured on build `c4bbf40`, which lists the same default tools as the benchmark build: 11 of 12 runs passed at $0.003 per task, a fifteenth of Haiku 4.5's cost. `bench/report.mjs` charts up to 8 series

## [0.4.0] - 2026-10-10

This release adds `record_video`, which records what a Chromium tab shows
to an MP4 while an agent drives it. The default tool list is unchanged.

### Added

- `record_video` records what a Chromium tab shows to an MP4, for example a demo of a web UI while the agent drives it: `action: "start"`, act, then `action: "stop"`, which returns the file's `path`, `durationMs`, `frames`, `width`, and `height`. Chrome streams a JPEG of each repaint over `Page.startScreencast`; each frame is written to a private temp directory as it arrives with its time, and a screenshot taken at start is the first frame, so a page that never repaints still records. `stop` encodes with ffmpeg, found on `PATH` or named by the new `MCP_BROWSER_FFMPEG`, as H.264 at a constant frame rate (`fps`, default 30, at most 60), each frame lasting until the next and the last until the capture stopped. Without ffmpeg, or when it fails, `stop` keeps the frames and returns `framesDir`, the exact `ffmpegCommand` that encodes them, and `error`. `start` also takes `quality` (JPEG, default 80), `maxWidth` and `maxHeight` (default the viewport; for 1920x1080, call `set_viewport` first), and `maxDurationMs` (default 10 minutes, at most 30), after which capture stops by itself and the next `stop` encodes. Files are written like screenshots: readable only by the current user, never through a symlink, and over an existing file only with `overwrite: true`; the path is checked before the capture stops, and without `path` or when the file still cannot be written there, the video goes to a new private temp file, with `error` saying why. `warnings` reports a stretch of more than 5 s with no frame, as a hidden or minimised tab sends none. A tab that closes or a session that is detached while recording keeps its frames, named in the detach or close result, and `stop` with the same `sessionId` still encodes them (the 8 most recently ended recordings are kept this way). `record_video` is in the `performance` group. Firefox returns an error: WebDriver BiDi has no screencast

### Changed

- The full tool list (`MCP_BROWSER_TOOLS=all`) is 45 tools and 26.0k characters with `record_video`; its size test now allows 26.1k. The core set listed by default is unchanged

## [0.3.0] - 2026-10-04

This release changes the default tool list: see Changed. Actions now
report what they changed on the page, and new tools cover coordinates and
drag, file upload, network control, iframes, and performance. In the
benchmark in `PERFORMANCE.md`, every model tested costs less per task than
on the previous benchmark build, and six of seven need fewer turns.

### Added

- `get_snapshot` lists the page's visible headings and controls, one line each with a ref such as `e12`, and every tool accepts `ref=e12` as its selector. It is the cheapest way to see what a page offers before acting, replacing `get_document` or a screenshot in most cases. Refs belong to the document that issued them, and a new document continues the numbering, so a stale or unknown ref fails with an error that says to take a new snapshot instead of naming another element. `run_steps` failure reports include a `ref` for each control
- `click`, `hover`, `type`, `select`, `press_key`, `drag`, and `upload_file` return `changes`, what the action changed on the page: headings and controls added, removed, or updated, as `get_snapshot` lines with refs; text the action added, such as an error message or a toast; URL and title changes; console errors, uncaught exceptions, and dialogs; and, when the action loaded a new document, that document's snapshot. They first wait for the page to settle: until the DOM is quiet for 150 ms and the document, fetch, and XHR requests the action started have finished, for at most 2 s; after a navigation, until the new document is quiet and its own fetches are done, for at most 10 s. A `run_steps` batch containing these tools reports one `changes` for the whole batch. The wait also covers timers of 50 ms to 1 s the action sets, so a redirect a moment after a sign-in message, or search results behind a debounce, arrive in `changes`; timer loops (a timer set from a timer callback, or whose handler already ran) are not waited for, and the page's `setTimeout` is wrapped only while an action is tracked. Text that only repeats the controls inside it, such as a list item around a link, is left out of `text`. The server instructions and tool descriptions now present `changes` as the usual check after acting
- `get_snapshot` marks a filled password field `filled`, still without its value
- Headings (`h1` to `h6`) now have the inferred role `heading`, so `role=heading` locators and `inspect_element` report them
- `click` and `hover` take viewport coordinates, `x` and `y`, instead of a selector, and report the element found there with a ref. `click` takes `button` (`left`, `middle`, `right`) and `clickCount` for right, middle, double, and triple clicks
- `drag` presses on an element or point, moves in steps, and releases on another. HTML5 drag and drop works: Chromium hands the drag over to the server, which finishes it with drag events; on Firefox, which does not finish such a drag, it is dispatched from the page with a shared `DataTransfer`
- `upload_file` sets files on a file input (or its label, or an element holding one) and fires `input` and `change`; on Chromium it also takes the file chooser a button opens from script. Files can come only from the server's working directory, the system temp directory, and the new `MCP_BROWSER_UPLOAD_DIRS`, compared after resolving symlinks. Snapshots show a file input as `file` with its file names
- `get_snapshot` lists the controls inside iframes, same-origin or cross-origin and nested, with refs such as `f1e3`, and every tool accepts them: the page work runs inside the frame and points are moved into the top page's viewport, so clicks, typing, drag, screenshots, and waits work in embedded forms such as payment fields. Actions on frame elements report the frame's `changes`. Chromium reaches cross-origin frames by auto-attaching their targets in flatten mode; Firefox runs scripts in the frame's browsing context and sends its input there
- `get_performance` reports load timing, Web Vitals rated by their thresholds (TTFB, FCP, LCP with its element, CLS by session window, and the slowest interaction), long tasks, the slowest resources, and on Chromium the heap, DOM, layout, and script counters; `record_trace` records a Chromium trace with DevTools' categories to a JSON file the Performance panel opens. Both are in the new `performance` tool group
- `set_network` blocks or mocks requests by URL glob, adds request headers, and emulates offline and slow networks (throttling on Chromium only), reporting each rule's hits. Chromium pauses only matching requests through the Fetch domain; Firefox intercepts the tab's requests with `network.addIntercept` while rules or headers are set
- `scroll` with `x` and `y`, or with a `selector` and deltas, sends a real mouse wheel there, so it can scroll a list or map inside the page
- `take_screenshot` reports the image's `width` and `height`, `cssRect`, the viewport area it shows, and `scale`, image pixels per CSS pixel, so a point seen in the image converts to `click` coordinates

### Changed

- **Breaking:** the server lists the 24 tools of the core set, plus `more_tools`, by default instead of all 44, since every model turn pays for the definitions of every tool offered (17.0k characters instead of 24.9k). `MCP_BROWSER_TOOLS=all` restores the full list; a comma-separated list of groups (`input`, `network`, `state`, `compare`, `browser`, `performance`) or tool names adds to the core set. The others stay reachable without their definitions costing every turn: the new `more_tools` lists them, describes one, or calls one, and `run_steps` and `run_tabs` steps can use every session tool
- The tool definitions are trimmed, which every model turn pays for: the 40 tools there were before the trim went from 36.0k to 22.1k characters, and the server instructions from 1.9k to 1.5k. Descriptions say once what they repeated (locators, sessionId, timeouts, coordinates now live in the server instructions or a short line), `run_steps` and `run_tabs` keep one compact example each and no longer list every step tool, and the advertised schemas leave out `additionalProperties: false`; calls are still validated against the full schemas. Tests hold the core set to 17.2k characters, the full list to 25.5k, and the instructions to 1.6k

### Fixed

- Firefox sessions record requests that fail (`network.fetchError`), so `get_network_requests` and `get_har` report them as failed instead of unfinished
- Firefox network requests carry a `resourceType` (`Document`, `Fetch`, `XHR`, or the request's destination) where Firefox reports one, instead of none

## [0.2.2] - 2026-10-01

This release makes `click`, `type`, and `press_key` fail with an error
instead of reporting success when the browser never delivers their input.

### Fixed

- `click`, `type`, and `press_key` no longer report success for input the browser dropped. In the benchmark, Chrome sometimes acknowledged every click and key press to a tab after a login redirect without delivering any of them, so clicks on checkboxes and a Save button returned `clicked: true` while nothing changed. The server now counts trusted input events in each page from the start of the document, and the tools check that their input arrived; if it did not, they bring the tab to the front (Chromium) and send it once more, reporting `resent: true`, and otherwise fail with an error that says the input had no effect. On a page already loaded when the tab was attached, where page listeners could hide input from the count, a failure is reported without sending the input again

### Changed

- `click` returns the element's state after the click, so a checkbox's `checked` is its new value rather than the value before the click

## [0.2.1] - 2026-09-30

This release makes the tool definitions sent on every model turn about 30%
shorter, and explains `run_tabs` in the README.

### Changed

- The tool definitions are about 30% shorter (31.6k characters instead of 45.6k): the locator syntax is described once in the server instructions instead of in every tool that takes a selector, fields repeated inside `wait_for`'s `anyOf` and `run_tabs`'s steps no longer repeat their descriptions, and long descriptions are tighter. In the benchmark this saves about 4k input tokens per model turn, with no change in how agents use the tools
- The server instructions suggest `run_tabs` with `read_text` for reading several pages
- The README explains `run_tabs` with a diagram and an example, and the `run_tabs` example in `docs/tools.md` now gives `browserFamily`, which the default `auto` mode needs for tabs opened by URL

## [0.2.0] - 2026-09-30

This release lets an agent work in several tabs at once and read their
text, end waits on the outcome that actually happens, and retry inside a
batch, so browser tasks need fewer model turns.

### Added

- `run_tabs` runs step lists in several tabs at the same time (up to 8, all at once unless `concurrency` is lower), opening a tab for each URL and closing it afterwards unless `keepTabs` is true, and returns every tab's results in one reply; a failing or timed-out tab does not stop the others
- `read_text` returns the readable text of the page's main content or of one element, as plain lines up to `maxChars`, and with `links` the links inside it
- `run_steps` accepts a `repeat` step (`steps`, `until`, `max`) that runs its steps, checks `until` once, and repeats until it holds, at most `max` passes (default 5, at most 10), so retry and polling flows need no round trip per attempt
- `wait_for` and `run_steps` conditions accept `anyOf` to hold when any one of several conditions holds, reporting `matchedIndex`, and `textExcludes` to hold once a selector's text no longer contains a string
- `click`, `hover`, `type`, `select`, and `press_key` (with `selector`) retry while their element is missing, for up to `timeoutMs` (default 2000; `0` fails at once), and report `waitedMs` when they retried; `click` and `hover` also retry while it is covered or outside the viewport, and `click` while it is disabled
- `wait_for` and `run_steps` conditions accept `expression`, JavaScript that holds when its result (awaited if it is a promise) is truthy; an expression that throws fails at once with the error, and the field is left out when `MCP_BROWSER_ENABLE_EVAL=0`
- A failed `run_steps` batch returns a `page` field with the URL, title, and up to 40 visible controls, each with a locator the tools accept
- The benchmark can run GPT models through the Codex CLI and gains a `research` scenario that reads five slow pages from a results list; `PERFORMANCE.md` compares seven models

### Changed

- `click` on a disabled element (including one inside a disabled `<fieldset>`) now fails after its `timeoutMs` instead of sending a click that does nothing, and `inspect_element` reports such elements as disabled
- Form fields wrapped in a `<label>` take their accessible name from that label, so `role=` and `name=` locators find them by label text, and a password field never uses its value as its accessible name
- `name=` locators that match a `<label>` resolve to the control it labels when that control is visible, so `name=Username` types into the field instead of failing on its label
- Text conditions (`textEquals`, `textIncludes`, `textExcludes`) compare the element's full visible text in the page instead of the first 400 characters, so they work on long elements such as `body`; results still report text clipped to 400 characters

### Fixed

- On Chromium, closing a tab while `navigate` or `reload` waited for it to load no longer ends the server with an unhandled promise rejection
- On Chromium, `evaluate_js` awaits a promise the expression returns, as `awaitPromise` describes, instead of returning `{}`; a rejected promise is reported in `exceptionDetails`, and a thrown error leaves `result` null as on Firefox
- On Firefox, `evaluate_js` accepts top-level `await`, as it already did on Chromium: such code runs inside an async function that returns the value of its last expression statement
- With `MCP_BROWSER_FAMILY=auto` (the default), `evaluate_js` passes its `awaitPromise` and `returnByValue` options to the browser instead of dropping them
- On Chromium, an error thrown inside a page action (for example "No matching <option> found" from `select`) is reported with its message instead of "Uncaught"

## [0.1.0] - 2026-09-30

This release lets an agent act on a page and check the result in one tool
call, and turns `evaluate_js` on by default.

### Added

- `run_steps` MCP tool that runs several session tools (plus `sleep`) in order on one attached session in a single call, validates every step up front, stops at the first failure unless `continueOnError` is set, and returns screenshots as image content. An `if` step branches on page conditions checked once (the `wait_for` condition fields), with a flat `elseIf` list and `else`
- `wait_for` accepts `textEquals` and `textIncludes` to wait for a selector's visible text
- `MCP_BROWSER_TIMING_LOG` writes one JSON line per tool call with its duration, outcome, and response size
- A benchmark in `bench/` that measures agent task time, turns, and cost on fixed scenarios, with the method and results in `PERFORMANCE.md`

### Changed

- `evaluate_js` is now enabled by default, matching most browser MCP servers; set `MCP_BROWSER_ENABLE_EVAL=0` (or `false`) to turn it off. Existing `MCP_BROWSER_ENABLE_EVAL=1` configurations keep working
- `take_screenshot` accepts `output`: `image` returns the screenshot as image content instead of base64 text, and `file` (implied by `path`) writes it to an image file (absolute path with an image extension, or a new private temp file, created readable only by the current user) and returns the path; it does not replace an existing file unless `overwrite` is true. Without these arguments it returns base64 data as before
- The server instructions recommend `run_steps` with an example call, and `click`, `type`, `select`, and `press_key` point to it for checking their result in the same call

## [0.0.6] - 2026-09-27

This stable release rolls up the `0.0.6-beta.0` and `0.0.6-beta.1`
prerelease changes below with no further changes.

## [0.0.6-beta.1] - 2026-09-27

### Added

- `MCP_BROWSER_USER_DATA_DIR` sets the browser profile that `ensure_browser` and `launch_browser` use when they have to launch a browser

### Changed

- `launch_browser` reuses an already reachable browser (returning `reused: true`, and opening `url` in a new tab) instead of launching another one, unless `port`, `address`, `userDataDir`, or `unsafeArgs` is passed
- `ensure_browser` and `launch_browser` check the browser status three times before deciding to launch, handle launches one at a time, and do not launch the same browser again for 30 seconds while a browser they launched has not yet answered, so parallel or repeated calls cannot each start a browser
- On macOS and Linux, launching on a profile that is already open (or Firefox without a profile while Firefox is running) no longer opens another window in that browser: the broker waits for its endpoint instead, and fails with an explanation if the endpoint stays down
- `open` reports when it reused an already running browser instead of launching one

### Fixed

- `ensure_browser` in `auto` mode now finds an Edge or Chrome browser reachable through the Chromium adapter when asked for `edge`, instead of launching another browser or failing to open the tab

## [0.0.6-beta.0] - 2026-09-27

### Changed

- `click`, `hover`, `type`, and `press_key` now send trusted browser input (CDP `Input.*` on Chromium, WebDriver BiDi `input.performActions` on Firefox) instead of synthetic DOM events, so React `onChange`, form submission on Enter, focus movement on Tab, pointer-event-driven menus, CSS `:hover`, and `beforeinput`-based rich-text editors respond as they do to a person
- `click` and `hover` now fail with the covering element's description when another element (a modal, cookie banner, or overlay) sits on top of the target, instead of silently invoking the hidden element
- `press_key` accepts key combinations such as `Shift+Tab`, `Control+Enter`, and `Meta+a`, and rejects unknown key names instead of dispatching them silently
- `type` sets date, time, color, and range inputs through the native value setter so React state updates
- Every tool parameter now has a description, including the locator grammar for `selector` (matching rules, case sensitivity, and the iframe/shadow-root limit), defaults for optional parameters, and side effects such as automatic dialog handling on `click`/`press_key` and scrolling in `inspect_element`/`wait_for`

## [0.0.5] - 2026-03-14

### Added

- `MCP_BROWSER_LOG_FILE` environment variable to write all log output to a file in addition to stderr, useful for diagnosing crashes when the MCP client captures stderr inconsistently

## [0.0.4] - 2026-03-14

### Added

- Auto-dismiss JavaScript dialogs (`alert`, `confirm`, `prompt`) on attached CDP and Firefox BiDi sessions to prevent page-blocking modals from stalling the broker connection and causing MCP clients to deregister all tools
- Dialog events are captured in the session event buffer as `kind: "dialog"` entries so callers can observe that a dialog appeared even though it was auto-dismissed
- Firefox BiDi sessions now subscribe to `browsingContext.userPromptOpened` and `browsingContext.userPromptClosed` events
- Crash diagnostics: `uncaughtException` and `unhandledRejection` handlers log full stack traces to stderr before exit, and a `process.exit` handler logs non-zero exit codes — all with `force: true` so they appear regardless of the configured log level

## [0.0.3] - 2026-03-12

### Added

- `MCP_BROWSER_ENABLE_UNSAFE_LAUNCH_ARGS=1` to expose an `unsafeArgs` array on `launch_browser` and `ensure_browser` for opt-in browser flag passthrough without allowing broker-managed launch flags to be overridden

### Changed

- remove the npm beta badge from the README header now that the stable release line is current

## [0.0.2] - 2026-03-11

This stable release rolls up the `0.0.2-beta.0` and `0.0.2-beta.1`
prerelease changes below and adds the following final changes.

### Added

- `get_cookies` and `get_storage` MCP tools for bounded session-scoped cookie and storage inspection
- `capture_debug_report` for one-shot page state, storage summary, console, network, and screenshot capture
- `get_har` for bounded HAR-like exports from buffered session network activity
- `compare_page_state` and `compare_selector` for bounded cross-session and cross-browser checks
- `capture_session_snapshot` and `restore_session_snapshot` for bounded same-origin cookie and storage restore workflows
- loopback auto-discovery for default CDP and Firefox BiDi endpoints across ports `9222` through `9226`
- `launch_browser` MCP tool so agents can start a compatible local debug-enabled browser through the broker
- `ensure_browser` MCP tool so agents can make browser startup and initial tab creation a single workflow step
- `serve --bootstrap-wsl-relay` so a WSL broker can start the Windows-side CDP relay automatically before adapter startup

### Changed

- `MCP_BROWSER_FAMILY` now defaults to `auto` so agents can choose the browser family at runtime instead of starting in Chromium-only mode
- Chromium-family launches now auto-create a temporary profile when an already-running browser process would otherwise swallow the new debug flags

## [0.0.2-beta.1] - 2026-03-11

### Changed

- add npm version, beta, and download badges to the README header

## [0.0.2-beta.0] - 2026-03-11

### Added

- `new_tab` and `close_tab` MCP tools for browser tab lifecycle management
- `wait_for` MCP tool for selector, URL, and ready-state waits on attached sessions
- MIT `LICENSE` file and package license metadata
- changelog tracking for future releases
- `MCP_BROWSER_LOG_LEVEL` and `MCP_BROWSER_DEBUG_STDIO` for stderr-only broker diagnostics

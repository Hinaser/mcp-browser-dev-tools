# mcp-browser-dev-tools

[![npm version](https://img.shields.io/npm/v/mcp-browser-dev-tools?label=npm)](https://www.npmjs.com/package/mcp-browser-dev-tools)
[![npm downloads](https://img.shields.io/npm/dm/mcp-browser-dev-tools)](https://www.npmjs.com/package/mcp-browser-dev-tools)
[![Glama score](https://glama.ai/mcp/servers/Hinaser/mcp-browser-dev-tools/badges/score.svg)](https://glama.ai/mcp/servers/Hinaser/mcp-browser-dev-tools/score)

An MCP server for browser use: let an AI agent work in a real browser with fewer back-and-forths. It sends a whole sequence of clicks, typing, waits, and checks in one tool call and gets every result back together, in your Chrome, Edge, or Firefox. Against Playwright MCP and Chrome DevTools MCP, on six browser tasks with six models, it took the least time and the fewest turns with every model ([comparison](https://hinaser.github.io/mcp-browser-dev-tools/comparison.html)).

![One run_steps call dismisses a late cookie banner, fills a sign-up form, submits it, and waits for the confirmation code, with a sleep step between the actions; each step is marked as it runs. One reply, 4.4 seconds later, 3.3 of them the sleeps, reports all twelve steps ok and the new text on the page.](docs/images/demo.gif)

A real run, recorded with the server's own `record_video`: the agent sends every action of a sign-up in one call and gets one reply. The call pauses 650 ms between the actions so that you can follow them; without the pauses it takes about 1.1 s.

## What You Can Ask It

Five errands asked in plain words, each one real run of Claude Haiku 5.5 in Claude Code with this server. The [gallery](https://hinaser.github.io/mcp-browser-dev-tools/gallery.html) has the exact prompts and a video of each run.

<table>
  <tr>
    <td width="33%" valign="top"><a href="https://hinaser.github.io/mcp-browser-dev-tools/gallery.html#mail"><img src="docs/images/gallery/mail.jpg" alt=""><br><b>Answer a mail</b></a><br>Finds Grace's mail and replies that Friday at 10:00 works. 11 s.</td>
    <td width="33%" valign="top"><a href="https://hinaser.github.io/mcp-browser-dev-tools/gallery.html#form"><img src="docs/images/gallery/form.jpg" alt=""><br><b>Find out why a form won't save</b></a><br>Presses Save, reads network and console, names the bad field. 5 s.</td>
    <td width="33%" valign="top"><a href="https://hinaser.github.io/mcp-browser-dev-tools/gallery.html#compare"><img src="docs/images/gallery/compare.jpg" alt=""><br><b>Compare five pages at once</b></a><br>Opens five product pages together and returns a table. 7 s.</td>
  </tr>
  <tr>
    <td valign="top"><a href="https://hinaser.github.io/mcp-browser-dev-tools/gallery.html#ci"><img src="docs/images/gallery/ci.jpg" alt=""><br><b>Wait for a CI run, then report</b></a><br>Waits until the pipeline finishes and says how each stage went. 17 s.</td>
    <td valign="top"><a href="https://hinaser.github.io/mcp-browser-dev-tools/gallery.html#register"><img src="docs/images/gallery/register.jpg" alt=""><br><b>Fill in a form for three people</b></a><br>Registers three attendees in two batches of steps. 11 s.</td>
    <td valign="top"><b><a href="https://hinaser.github.io/mcp-browser-dev-tools/gallery.html">See the gallery</a></b><br>Each card has the prompt as given, what the agent did, its calls, turns, time and cost, and which take it is.</td>
  </tr>
</table>

## Quick Start

You need Node.js 24 or later. Give the agent a browser profile of its own, not your everyday one: set `MCP_BROWSER_USER_DATA_DIR` to a new folder, and browsers the agent launches use it. Register the server with your MCP client:

```bash
# Claude Code
claude mcp add browser-devtools --scope user \
  -e MCP_BROWSER_USER_DATA_DIR=~/.mcp-browser-profile \
  -- npx -y mcp-browser-dev-tools@latest serve

# Codex
codex mcp add browser-devtools \
  --env MCP_BROWSER_USER_DATA_DIR=~/.mcp-browser-profile \
  -- npx -y mcp-browser-dev-tools@latest serve
```

Cursor and other clients that use an `mcpServers` config:

```json
{
  "mcpServers": {
    "browser-devtools": {
      "command": "npx",
      "args": ["-y", "mcp-browser-dev-tools@latest", "serve"],
      "env": { "MCP_BROWSER_USER_DATA_DIR": "~/.mcp-browser-profile" }
    }
  }
}
```

The agent acts as whoever the browser profile is signed in as. In a profile of its own, you sign in only to the sites you want it to use, and your everyday sign-ins and saved passwords are not in it. Without the setting, launching a browser that is not running can open your everyday profile with a debugging port that any local program can use (see [Safety](#safety)). The server expands the leading `~/`.

`@latest` makes npx check for the current release when the client starts the server, reusing its cached copy when nothing changed; the check takes a moment and needs the npm registry or a cached answer. Without a version, npx uses an already installed copy, such as one from `npm install -g`, however old.

Then ask the agent for browser work, for example "open example.com and check the console for errors" or "attach to my open tab and find out why the form won't submit". The agent starts with `ensure_browser`, which reuses a browser that is already running with a debugging port, or launches one with that profile. See [Configuration](docs/configuration.md) for native Windows, WSL, and Firefox.

## What It Does

![An AI agent sends one run_steps call with five steps to the browser and gets one reply with every result](docs/images/overview.svg)

Your agent gets 50 browser tools over MCP: open or attach to tabs, click, type, drag, upload files, and navigate, read the console and network, block or mock requests, take screenshots, and save and restore sessions. At the center is `run_steps`: the agent sends a whole task, with branches and waits in it, and the server carries it out in the browser and replies once. `run_tabs` does the same in several tabs at the same time.

## Why This One

- **Fewer round trips.** Every model turn costs thinking time and tokens, so the agent does more with each call. In the benchmark, signing up through a form took 3.5 turns on average over six models, against 6.3 with Playwright MCP and 7.8 with Chrome DevTools MCP.
- **Actions say what they did.** A click, a typed value, or a whole batch comes back with what changed on the page once it settles: controls that appeared, disappeared, or changed, new text such as an error or a toast, console errors, and after a navigation the new page's controls. The agent can confirm the result without another look at the page.
- **Many pages at once.** Research over several pages happens side by side: `run_tabs` opens them together and `read_text` brings back what they say. In the benchmark, reading five slow pages took 14.9 s and 4.0 turns on average over six models, against 29.7 s and 10.3 with Playwright MCP.
- **Calm on real pages.** Waits end on whichever outcome shows up, actions wait out a covering banner or a button that isn't enabled yet, and if a step fails the reply lists the page's controls, so the next try is an informed one.
- **Right where you work.** It attaches to the browser you already use, with its logins, tabs, and extensions, and speaks to Chrome, Edge, and Firefox with the same tools.
- **A debugger at hand.** Console messages with stack traces, network requests and HAR export, cookies and storage, and a one-call debug report.

Against Playwright MCP and Chrome DevTools MCP, on the same tasks with six models, it took the least time and the fewest turns with every model, and cost the least on average and with three of the six: see the [comparison](https://hinaser.github.io/mcp-browser-dev-tools/comparison.html).

## One Call, Start To Finish

A `run_steps` call that dismisses a cookie banner if one is showing, fills in and submits a form, waits for either the success or the error message, and reads it:

```json
{
  "sessionId": "chromium:1f0c…",
  "steps": [
    {
      "tool": "if",
      "arguments": {
        "condition": { "selector": "text=Accept cookies" },
        "then": [
          {
            "tool": "click",
            "arguments": { "selector": "text=Accept cookies" }
          }
        ]
      }
    },
    {
      "tool": "type",
      "arguments": {
        "selector": "role=textbox[name=\"Email\"]",
        "text": "ada@example.com"
      }
    },
    {
      "tool": "click",
      "arguments": { "selector": "role=button[name=\"Sign up\"]" }
    },
    {
      "tool": "wait_for",
      "arguments": {
        "anyOf": [
          { "selector": "#message", "textIncludes": "Welcome" },
          { "selector": "#message", "textIncludes": "error" }
        ]
      }
    },
    { "tool": "inspect_element", "arguments": { "selector": "#message" } }
  ]
}
```

The result has each step's outcome: which branch the `if` took, which `anyOf` alternative matched, and the message element with its text. Because the batch has actions, the result also has `changes`: what the batch changed on the page, as described in [Tools](docs/tools.md#what-an-action-changed). Locators can be CSS, `text=`, `role=` with an accessible name, or `name=`. The full semantics of `run_steps`, `if`, `repeat`, and conditions are in [Tools](docs/tools.md#batched-steps).

## Many Pages At Once

![An AI agent sends one run_tabs call with four URLs, the browser loads and reads them side by side, and one reply comes back with every page's text](docs/images/run-tabs.svg)

A research step usually means opening several pages and reading each one. `read_text` with `links: true` collects the result links from a search page; then one `run_tabs` call opens them all and reads them side by side:

```json
{
  "browserFamily": "chromium",
  "tabs": [
    {
      "url": "https://docs.example.com/a",
      "steps": [{ "tool": "read_text", "arguments": { "maxChars": 4000 } }]
    },
    {
      "url": "https://blog.example.com/b",
      "steps": [{ "tool": "read_text", "arguments": { "maxChars": 4000 } }]
    },
    {
      "url": "https://news.example.com/d",
      "steps": [
        { "tool": "wait_for", "arguments": { "selector": "article" } },
        {
          "tool": "read_text",
          "arguments": { "selector": "article", "maxChars": 4000 }
        }
      ]
    }
  ]
}
```

The result lists every tab in the order given, each with its steps' results: here, each page's main text, cut to `maxChars`. Each tab opens a new tab, loads its URL, and runs its steps at the same time as the others, so the call takes about as long as the slowest page; the tabs close afterwards. Steps are the same as in `run_steps`, including `if` and `repeat`, and a tab that fails or runs past its `timeoutMs` does not stop the others. `browserFamily` picks the browser for the new tabs when the server runs in its default `auto` mode. The details are in [Tools](docs/tools.md#several-tabs-at-once).

## Record A Demo

`record_video` records what a Chromium tab shows while the agent drives it, as an MP4. For a 1920x1080 recording, set the viewport first, then start, act, and stop:

```json
{ "name": "set_viewport", "arguments": { "sessionId": "s1", "width": 1920, "height": 1080 } }
{ "name": "record_video", "arguments": { "sessionId": "s1", "action": "start" } }
{ "name": "click", "arguments": { "sessionId": "s1", "selector": "text=Open dashboard" } }
{ "name": "record_video", "arguments": { "sessionId": "s1", "action": "stop", "path": "/home/me/demo.mp4" } }
```

`stop` returns the file's `path`, `durationMs`, `frames`, `width`, and `height`. Chrome streams a frame on each repaint, and `stop` encodes them with ffmpeg (found on `PATH`, or named by `MCP_BROWSER_FFMPEG`) at a constant frame rate, each frame lasting as long as it was on screen. Without ffmpeg, `stop` keeps the frames and returns the command that encodes them. `record_video` is in the `performance` group, reached through `more_tools` or as a `run_steps` step. The details, including `fps`, `quality`, `maxWidth` and `maxHeight`, and `maxDurationMs`, are in [Tools](docs/tools.md#performance).

## Measured

Six models ran six browser tasks three times each with this server, Playwright MCP, and Chrome DevTools MCP, each server with its own headless Chrome and all three at the same time: 324 runs, all passed. The tasks are a sign-up behind a late cookie banner, a payment that fails until retried, settings behind a login redirect, five slow pages to read, one row to archive among identical buttons, and a layout to measure after a view switch. A run passes only if the page recorded the right outcome and the agent's reply has what the page showed.

| Per task, average over the six models | Time       | Turns   | Cost       |
| ------------------------------------- | ---------- | ------- | ---------- |
| mcp-browser-dev-tools 0.6.2           | **15.4 s** | **5.1** | **$0.044** |
| Playwright MCP 0.0.86                 | 20.4 s     | 7.6     | $0.048     |
| Chrome DevTools MCP 1.15.0            | 19.7 s     | 7.7     | $0.053     |

It took the least time and the fewest turns with every model. The lead comes from multi-step tasks; on the two shortest the turns are level, and Playwright MCP cost slightly less with Opus 5.5 and the two GPT models. With the three Claude models, browser-use's MCP server took 15.2 s per task against 10.1 s here.

The [comparison page](https://hinaser.github.io/mcp-browser-dev-tools/comparison.html) has every model and task, how each run works, and every run's record. [PERFORMANCE.md](PERFORMANCE.md) has the method, earlier runs, and a run with one action per call against batching.

## Tools

50 tools, described in [docs/tools.md](docs/tools.md). The server lists the core set by default, since every model turn pays for each tool listed, and `more_tools` lists, describes, and calls the rest; `MCP_BROWSER_TOOLS=all`, or a list of groups such as `network,state`, lists them too ([Tool Sets](docs/tools.md#tool-sets)).

- **Browser and tabs:** `browser_status`, `ensure_browser`, `launch_browser`, `list_tabs`, `new_tab`, `close_tab`, `attach_tab`, `detach_tab`, `list_sessions`
- **Act:** `navigate`, `reload`, `click`, `hover`, `drag`, `type`, `select`, `press_key`, `upload_file`, `scroll`, `set_viewport`, `set_dialog_answers`
- **Wait and batch:** `wait_for`, `run_steps`, `run_tabs`
- **Watch across calls:** `watch`, `unwatch`, `list_watches`
- **Inspect:** `get_page_state`, `get_snapshot`, `get_document`, `inspect_element`, `query_elements`, `read_text`, `take_screenshot`, `evaluate_js`
- **Console and network:** `get_console_messages`, `get_network_requests`, `get_events`, `get_har`, `set_network`
- **Performance:** `get_performance`, `record_trace`, `record_video`
- **Session state:** `get_cookies`, `get_storage`, `capture_session_snapshot`, `restore_session_snapshot`, `compare_page_state`, `compare_selector`, `capture_debug_report`

## Configuration

The defaults work for most setups: the server finds a Chromium or Firefox debugging endpoint on loopback ports 9222–9226, or launches a browser when asked. The settings people change most:

- `MCP_BROWSER_FAMILY`: `auto` (default), `chromium`, `edge`, or `firefox`
- `CDP_BASE_URL` and `FIREFOX_BIDI_WS_URL`: fixed browser endpoints
- `MCP_BROWSER_USER_DATA_DIR`: the profile to launch browsers with
- `MCP_BROWSER_ENABLE_EVAL=0`: turn off page JavaScript from the agent (`evaluate_js` and `expression` conditions)
- `MCP_BROWSER_ENABLE_WATCH_REACTIONS=1`: let a `watch` click and type in a background tab of its own while no call is running (off by default); `=attached` also lets it do so in a tab you attached

Every setting, per-client examples, and how the server reuses or launches browsers are in [docs/configuration.md](docs/configuration.md). WSL with a Windows browser, and other platform walkthroughs, are in [docs/setup.md](docs/setup.md).

## Safety

- The server only connects to loopback browser endpoints unless you set `MCP_BROWSER_ALLOW_REMOTE_ENDPOINTS=1` (or its older name, `MCP_BROWSER_ALLOW_REMOTE_CDP=1`) or start it with the WSL relay (`--bootstrap-wsl-relay`), which turns that on and listens on the WSL network adapter without authentication: see [Setup](docs/setup.md). `mcp-browser-dev-tools relay --wsl`, run on Windows, also listens on that adapter without authentication.
- Tools both read and act on the page: they click, type, navigate, and run page JavaScript through `evaluate_js`, as whoever the browser profile is signed in as. Point the server at a profile you are willing to let an agent use. Set `MCP_BROWSER_USER_DATA_DIR` to a dedicated profile: without it, launching a browser that is not running can open your everyday Edge, Chromium, or Firefox profile with a debugging port that any local program can use. If Chrome or Edge is already running, a launch without a profile uses a new one in the temp directory instead, which the server does not delete and `upload_file` can read. It is the default, not a limit: the agent can name another profile folder in a `launch_browser` or `ensure_browser` call. To tell whether a browser is already running, a launch lists the machine's processes by name (`ps`, or `tasklist` on Windows and from WSL), and on macOS and Linux it also reads their command lines to see whether one has the profile open (on Windows it looks at the profile's lock file). The launch reports which browsers it found, not the process list. On Windows, and from WSL, a folder the agent names that is spelt as a network share (`\\host\share\…`) or as a device is refused before anything looks at it, since opening a profile there would make Windows sign in to that host; the folder you set in `MCP_BROWSER_USER_DATA_DIR` is used as given.
- `MCP_BROWSER_ENABLE_EVAL=0` removes `evaluate_js` and the `expression` field of `wait_for` and `run_steps` conditions. This narrows the tool surface rather than drawing a security boundary: the other tools already read cookies and storage and can navigate anywhere. To approve page scripts one at a time, use your MCP client's tool permissions, and note that `wait_for` and `run_steps` calls can carry scripts too, and that a `set_network` mock can replace a page's own script with one the agent wrote.
- With `CDP_BASE_URL` set to [the WebSocket of the Chrome you use every day](docs/configuration.md#a-browser-reached-by-its-websocket), the agent acts in your own profile, on every site you are signed in to. Chrome asks you to allow the connection, once for as long as it lasts, and not each thing done through it.
- `upload_file` gives a page files from the server's working directory, the temp directory, and `MCP_BROWSER_UPLOAD_DIRS`. Your MCP client chooses the working directory: if it starts the server in your home folder, every file there qualifies, and in `/`, every file on the disk. `MCP_BROWSER_UPLOAD_DIRS` only adds folders, so keep the working directory narrow: have your client start the server in a project folder. On Windows a path spelt as a network share (`\\host\share\…`) or as a device is refused by that spelling, before the system contacts any host, unless one of those directories is on that share; a drive letter mapped to a share, or a link to one, is still looked at.
- `take_screenshot`, `record_video` and `record_trace` write a file only inside the server's working directory, the system temp directory, `/tmp` (on macOS and Linux), and `MCP_BROWSER_OUTPUT_DIRS`, whose list is its own and not `upload_file`'s. As with uploads, the working directory is your client's choice, and in `/` every folder you can write to qualifies. A file's extension is fixed (an image, `.mp4`, `.json`), and one that exists is replaced only with `overwrite: true`.
- `set_network`, one of the tools behind `more_tools`, can add headers to a tab's requests. They can go with any request the tab makes, to other sites the page loads from too, whatever address a rule of the same call names: do not put a token in them for a page that loads anything from elsewhere.
- With `MCP_BROWSER_ALLOW_REMOTE_ENDPOINTS=1` and a browser on another machine, `upload_file` checks its paths on the server's machine and the browser reads them on its own, where the same path can be another file.
- The server's log holds no tool arguments, typed text, addresses or page content. `MCP_BROWSER_DEBUG_STDIO=1` changes that: the log then holds the first 160 bytes of each chunk the client sends, typed text and tokens among them ([What gets logged](docs/configuration.md#what-gets-logged)).
- Where this section writes a setting as `=1`, `=true` turns it on too, and `=false` is read as `=0`.
- `take_screenshot`, `record_trace` and `record_video` write where the agent says: any absolute path with the right extension, over an existing file only with `overwrite: true`, and a symlink at that path is replaced, not written through. On Windows a path spelt as a network share (`\\host\share\shot.png`) or as a device is refused, since writing there would make Windows sign in to that host; a share you mapped to a drive letter can be written to, and so can the WSL file system (`\\wsl.localhost\…`, `\\wsl$\…`), which is this machine. Saved without a path, a screenshot, trace, or video goes to a new private folder in the temp directory, which the server does not delete. `record_video` also keeps its frames in such a folder while it records, and leaves them there after `stop` when ffmpeg is missing or fails. Images of signed-in pages can then stay there until the system clears its temp directory.
- Pages are not opened from `file://`, and tabs already on a local file are not attached, unless you set `MCP_BROWSER_ALLOW_FILE_URLS=1`, since a local page can show any file the browser can read. Like Playwright MCP's, this is a guardrail, not a sandbox: a tab that is moved to a local file after the agent attached stays usable, whether you move it or a script the agent runs in the page does, such as one that goes back in the tab's history. Screenshots, traces, and videos are saved to any absolute path the agent names, and replace an existing file of the same type only when the call passes `overwrite`.
- While a tab is attached, the server answers its JavaScript dialogs so that they do not block the page, also the ones you raise in that tab yourself: `alert` and `beforeunload` are accepted, `confirm` is accepted, and `prompt` is dismissed, until `set_dialog_answers` says otherwise for that tab ([Dialogs](docs/tools.md#dialogs)).
- `MCP_BROWSER_ENABLE_UNSAFE_LAUNCH_ARGS=1` lets the agent pass browser flags of its own when it launches a browser. Some browser flags name a program to run, so treat that setting as letting the agent run programs.
- A watch (the `watch` tool) goes on reading its tab between calls, until its first item (or, armed with `"once": false`, until `unwatch`), 10 minutes without a pull, or the client closing. It only reads: its page's elements, or, for a trigger with `"source": "fetch"`, a JSON endpoint that the page asks for, at an address of the page's own origin, by `GET`, signed in as the page is, with no redirect followed: once when the watch is armed or tried with `--dry-run`, then again every 10 seconds at the soonest. A site that does something for such a `GET`, or keeps a session alive by it, does so each time ([An endpoint in place of elements](docs/tools.md#an-endpoint-in-place-of-elements)). In a tab it opened a `confirm` dialog is dismissed (in a tab you attached, dialogs are answered as for any attached tab: `confirm` is accepted unless you set otherwise). It acts only if you start the server with `MCP_BROWSER_ENABLE_WATCH_REACTIONS=1`: then a watch armed with `"reactions": "act"` also clicks and types, in a background tab it opened, with no call in flight, and only while the browser reports that tab to be on the pages the watch was pinned to ([A watch that acts](docs/tools.md#watching-a-tab-across-calls)). With `MCP_BROWSER_ENABLE_WATCH_REACTIONS=attached`, and only then, a watch may also be armed to act in a tab you attached, which may be one you are using: between the calls on that tab, inside the same pin, with a `confirm` on that tab dismissed while the watch lives; its clicks and typing move the focus there ([on a tab you attached](docs/tools.md#a-watch-that-acts-on-a-tab-you-attached)). The [`watch` command](docs/watch-command.md) does the same from a terminal, with no agent: it acts only when you pass `--allow-steps` with the hash of the watch file, and it starts a program only when the watch file names one under `on` and you pass `--allow-exec` with that hash, or when you kept the same permission with `watch allow`: that shows what the file may do, and records the permission only when you give back the value it shows (`--confirm`), for that watch name and that content of the file, for steps and for programs separately. A kept permission for programs also holds each program's own file, the first word of its `exec`, to what it was then; `--allow-exec` takes the program that is there at the start. Neither looks at a script that a program is given as an argument ([Keeping a permission](docs/watch-command.md#keeping-a-permission)). `watch allow --revoke` takes it back for later starts, and does not stop a watcher that runs. A program is started directly, not through a shell (the watcher starts none; a program file the system cannot run may be handed to `/bin/sh` by the system itself), with the event on its stdin and the environment the watcher was started with ([Running a program](docs/watch-command.md#running-a-program)). A trigger's own program is given nothing on its stdin unless the file asks for the event there, and it may be given ids that were read from the page, each as one whole argument or one whole `WATCH_` variable: 1 to 64 characters of ASCII letters, digits, `_`, `-` and `.`, beginning with a letter or a digit, which must match in full the pattern the watch file gives for it; nothing else of a page reaches a program's arguments or environment ([A trigger's own program](docs/watch-command.md#a-triggers-own-program)). `watch start` starts this package's own `watch` command in a herdr terminal: it runs `hc`, the first one in an absolute folder of your `PATH`, which starts the watcher by full paths (through `/usr/bin/env`, except on Windows) and not through a shell. That terminal outlives the session that asked for it, and keeps what the watcher printed, the page's text in its events included, after the watcher has stopped ([In a herdr terminal](docs/watch-command.md#in-a-herdr-terminal)). It writes to its state directory (`MCP_BROWSER_STATE_DIR` names it): for each watch name a lock file and, while a watcher runs, its process id, an id of that run, its start time, the herdr terminal it runs in, the word `watch start` knew it by and the requests of `watch stop`; `allowed.json`, with what `watch allow` recorded (an id, the watch's name, the file's hash, each program's path and hash, and when); `verified.json`, with what `watch verify` found for a name (whether it passed, when, with which version, the hash of the file, and the name and hash of its template); a lock file beside each of those two; and, only for a watch file with `"afterGap": "fire"`, a random secret, the trigger names, a hash of each trigger's definition and hashes of the item keys seen, made with that secret. No address, selector or text of a page is written there ([Names and what is kept on disk](docs/watch-command.md#names-and-what-is-kept-on-disk)). `watch new` writes the watch file it makes from a template, with the values you gave, to the home folder (`~/.mcp-browser-dev-tools`, or what `MCP_BROWSER_HOME` names) or to the file `--out` names, and over a file that is there only with `--replace`. The `watch` tool's description, listed with the `watch` group or described by `more_tools`, gives the full paths of the `node` that runs the server and of this install's `cli.mjs`, so that an agent can run the `watch` command: those paths usually hold your user name, and your client sends tool descriptions to its model.
- The [`run` command](docs/run-command.md) runs the steps of a file you name, with no agent and with no permission by a hash: whoever wrote the file chooses what it does in your browser, so read a steps file that is not yours before you run it. It runs in a tab of its own, with a fixed list of tools, `evaluate_js` (unless `MCP_BROWSER_ENABLE_EVAL=0`) and `upload_file` (from the folders above only) among them, and it stops when it finds the tab outside the origins the file gives. It looks before each step, and wherever a step turns to the page after waiting for it: before the handlers look, before a condition is checked, before a later try of a step's own action that waits for its element (a handler's action is asked about before the handlers look, not between its tries), and before a screenshot is taken for the report. It does not watch a step while it runs, and between a look and what follows it a page can still move: what a step does and reads on a page it was taken to is done and read. It starts no program. Its lines on stdout say how each top-level step ended, and for a check that failed what was expected and what was found: text of the page and values of parameters, which a job's log keeps. What a step read is printed only with `--results`. `--report <folder>` writes `result.json` and `report.html` to that folder, with the parameters' values, each step's result and screenshots of the page. Nothing of the page or of a parameter's value goes to stderr unless you pass `--verbose`.
- On Chrome and Edge, once a tool has clicked or typed in a tab, the browser treats that tab as focused until it is detached, so that input also arrives when the tab is not in front. The tab stays where it is, but its page reads as visible, and may mark what it shows as read.
- Attaching to a tab adds a script to each document in it that counts the trusted pointer and keyboard events the page receives, so that `click`, `type`, and `press_key` can tell whether their input arrived. It keeps only how many events of each kind arrived, and when the page came back from the back/forward cache, with no keys, positions, or content. It sends nothing anywhere, but the page's own scripts can see it. While a tool's action is followed, the page's `setTimeout`, `clearTimeout` and `clearInterval` are wrapped, to know when the timers that action set have run: the wrappers pass every call through, and are taken off afterwards unless the page has wrapped them in turn.
- `get_events` returns the browser's protocol events: console, network and page events cut down to a few fields, and the rest as the browser sent them, without anything named for headers, cookies, or a request's body. The messages of a WebSocket or an EventSource are among the rest, as the page's own script sends and receives them. `get_cookies` returns the cookies a page's script can read; a session snapshot holds the same.
- `MCP_BROWSER_TOOLS` changes which tools are listed, not which can run: the others stay callable through `more_tools`.
- The install commands use `@latest`, so a new release runs on the next start. To run only a version you have checked, pin it, such as `mcp-browser-dev-tools@0.7.0`.

The server has no runtime dependencies and no install scripts (`prepare` sets up the repository's git hooks and does not run when you install from npm), and npm releases are built by GitHub Actions from signed tags, with [provenance](https://docs.npmjs.com/generating-provenance-statements). We ran this check on our own releases and fixed what it found: see the [security review](https://hinaser.github.io/mcp-browser-dev-tools/security-review.html). To check it yourself before installing, give your coding agent this prompt:

> Check https://github.com/Hinaser/mcp-browser-dev-tools for malicious or risky code before I install it. Look for network requests that leave this machine, data sent or saved outside the browser, downloaded code that gets run, and whether the npm package mcp-browser-dev-tools matches the source.

In Codex, allow network access when it asks; without it, Codex can only read GitHub through web search and cannot compare the npm package. Type the package name exactly: similarly named packages exist.

## Compared With Playwright

Playwright is the better choice for deterministic automation and end-to-end tests, with its assertions, tracing, and CI tooling. This server is for a different job: letting an AI agent inspect and operate a live browser through MCP. The agent calls a fixed set of tools instead of writing and running scripts, can work in the tab and session you already have open, and uses the same tools on Chromium and Firefox.

## Documentation

- [Tools](docs/tools.md): every tool, locator syntax, and `run_steps` in full
- [The `run` command](docs/run-command.md): run a batch of steps that was written down, with no agent: parameters, a line for each step, an exit code for a job or CI, and a one-page report with a screenshot after each named step. `mcp-browser-dev-tools run --help` prints the file and the options
- [The `watch` command](docs/watch-command.md): watch a page with no agent, and get what happens as JSON lines; run as a background task, it is also how an agent hears about a page while it waits ([From an agent's background task](docs/watch-command.md#from-an-agents-background-task)). Where only the package is installed, `mcp-browser-dev-tools watch --help` prints the watch file, the ways to start it and its options
- [The watch collection](https://hinaser.github.io/mcp-browser-dev-tools/collection.html): templates for the `watch` command that people sent in, each for one kind of page, and [how to add yours](docs/collection/README.md)
- [A skill for the watcher](skills/browser-watch/SKILL.md): teaches an agent which of handlers, the `watch` step, the `watch` tool and the `watch` command fits a task, and how to write each. It is not in the npm package: copy the `skills/browser-watch` folder into your agent's skills folder (Claude Code: `~/.claude/skills/`)
- [watch-notify](examples/watch-notify/README.md): an example program for `on` in a watch file. It asks a model (your Claude Code with every tool removed, or the Claude API) which of the watcher's events are worth interrupting you for and sends those to your phone or chat; it only reads, and is not in the npm package
- [watch-herdr](examples/watch-herdr/README.md): an example program for a trigger's own `on`. Given the key of a ticket that was updated, it opens a herdr terminal named after the ticket and starts an agent in it, once.
- [Configuration](docs/configuration.md): MCP clients, browser launching and profiles, environment variables
- [Manual Verification And Troubleshooting](docs/setup.md): Windows, WSL, Linux, and macOS walkthroughs
- [Performance](PERFORMANCE.md): how the benchmark works and runs, and earlier results; the latest are on the [comparison page](https://hinaser.github.io/mcp-browser-dev-tools/comparison.html)
- [Architecture](docs/architecture.md)
- [Changelog](CHANGELOG.md)
- Listings: [Glama](https://glama.ai/mcp/servers/Hinaser/mcp-browser-dev-tools), and the [Official MCP Registry](https://registry.modelcontextprotocol.io/) as `io.github.Hinaser/mcp-browser-dev-tools`

## Development

```bash
corepack enable
pnpm install
pnpm run check
pnpm run pack:check
```

The repository uses `pnpm` for development and CI; the package is published to npm. See [Publishing](PUBLISHING.md) and [Repository Settings](docs/repository-settings.md) for the release process.

# Configuration

How to register the server in each MCP client, how it finds or launches a browser, and every environment variable. For platform-specific walkthroughs (Windows, WSL with a Windows browser, Linux, macOS), see [Manual Verification And Troubleshooting](setup.md).

## MCP Clients

The same launch-profile advice applies to every MCP client config below: if you later ask the agent to launch Chrome or Edge, you can pass `userDataDir` to force a specific profile path, but if you omit it the broker can auto-create a temporary profile when an already-running Chromium-family browser would otherwise swallow the new debug flags. The config commands themselves still only launch `serve`; they do not carry browser launch arguments.

Every example runs `mcp-browser-dev-tools@latest`, so npx checks for the current release at start-up and reuses its cached copy when nothing changed. Without a version, npx uses an already installed copy, such as one from `npm install -g`, however old.

Every example also sets `MCP_BROWSER_USER_DATA_DIR`, so that the browsers the agent launches use a profile of their own, not your everyday one; the server expands the leading `~/`. Keep it: the README's [Safety](../README.md#safety) section says why.

### Codex

Minimal local setup:

```bash
codex mcp add browser-devtools --env MCP_BROWSER_USER_DATA_DIR=~/.mcp-browser-profile -- npx -y mcp-browser-dev-tools@latest serve
```

Equivalent `~/.codex/config.toml` entry:

```toml
[mcp_servers.browser-devtools]
command = "npx"
args = ["-y", "mcp-browser-dev-tools@latest", "serve"]

[mcp_servers.browser-devtools.env]
MCP_BROWSER_USER_DATA_DIR = "~/.mcp-browser-profile"
```

### Claude Code

Minimal local setup:

```bash
claude mcp add browser-devtools --scope user -e MCP_BROWSER_USER_DATA_DIR=~/.mcp-browser-profile -- npx -y mcp-browser-dev-tools@latest serve
```

On native Windows, wrap `npx` with `cmd /c`:

```powershell
claude mcp add browser-devtools --scope user -e MCP_BROWSER_USER_DATA_DIR=~/.mcp-browser-profile -- cmd /c npx -y mcp-browser-dev-tools@latest serve
```

Equivalent `.mcp.json` shape:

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

### Cursor

Minimal local setup:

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

## Browser Launching And Profiles

The agent should usually start with `ensure_browser`. That tool can confirm browser availability, launch one if needed, and optionally open the requested URL in one step.

Both `ensure_browser` and `launch_browser` try to keep one browser running instead of starting more:

- a browser that is already reachable is reused, whatever profile it runs on; `launch_browser` returns `reused: true` instead of launching when `port`, `address`, `userDataDir`, and `unsafeArgs` are all omitted, and opens `url` in a new tab of that browser
- before reusing or launching, the browser status is checked three times, so one slow answer does not trigger a launch
- after launching, the broker will not launch the same browser again for 30 seconds while it waits for the endpoint, and launches are handled one at a time, so parallel tool calls do not start one browser each
- the broker never launches a second browser on a profile that is already open (or, for Firefox without `userDataDir`, while any Firefox is running), because that only opens another window in the running browser; it waits for that browser's endpoint instead, and fails with an explanation if the endpoint stays down. On macOS and Linux it finds the browser processes whose command line names the profile; on Windows it checks whether the profile's lock file is held (`lockfile` for Chrome and Edge, `parent.lock` for Firefox), since a running browser keeps it open. From WSL it cannot tell which profile a running Windows browser uses; the Firefox check and the automatic temporary Chrome/Edge profile still apply there

To make every launch use the same profile, set `MCP_BROWSER_USER_DATA_DIR` in the MCP server environment instead of passing `userDataDir` on every call. It applies only when a browser actually has to be launched; a browser that is already reachable is reused as is.

If the agent launches Chrome or Edge without `userDataDir`, the broker checks whether the same browser family is already running. If it is, the broker automatically creates a temporary profile directory before launching so the new debug flags are not swallowed by the already-running profile.

That automatic profile is a new folder in the system temp directory, named `mcp-browser-dev-tools-<browser>-` and a random suffix, and the server does not delete it. `upload_file` can read the temp directory, so treat what the agent signs in to there accordingly.

If you would rather name a profile yourself, typical locations are:

- Windows broker: `%TEMP%\\mcp-browser-dev-tools-edge` or PowerShell `$env:TEMP\\mcp-browser-dev-tools-edge`
- macOS broker: `$HOME/Library/Caches/mcp-browser-dev-tools-profile`
- Linux or WSL broker: `$HOME/.cache/mcp-browser-dev-tools-profile`

Use a path that matches the OS running the broker process. If you want a stable or reusable profile path, still pass `userDataDir` explicitly. If a browser is already open and already exposing a debug endpoint, the broker can still attach to it. If Chrome or Edge is already open without a debug endpoint, the automatic temporary profile is the default safety path for launches initiated through `ensure_browser`, `launch_browser`, or the manual `open` command.

Example `ensure_browser` payload for Chrome or Edge:

```json
{
  "browserFamily": "edge",
  "url": "https://example.com"
}
```

Add `userDataDir` only if you want to force a specific profile path.

When the broker launches a browser, the result reports the selected `userDataDir`, `profileStrategy`, and `existingBrowserProcess` state so the agent can see whether a temporary profile was chosen automatically.

## Common Variants

The default broker mode is `auto`. If you want to pin the broker to one browser family or one set of endpoints, change the environment in your MCP client config.

Auto mode with both browsers attached to one MCP server:

```json
{
  "MCP_BROWSER_FAMILY": "auto",
  "CDP_BASE_URL": "http://127.0.0.1:9223",
  "FIREFOX_BIDI_WS_URL": "ws://127.0.0.1:9222"
}
```

Firefox:

```json
{
  "MCP_BROWSER_FAMILY": "firefox",
  "FIREFOX_BIDI_WS_URL": "ws://127.0.0.1:9222"
}
```

Microsoft Edge:

```json
{
  "MCP_BROWSER_FAMILY": "edge",
  "CDP_BASE_URL": "http://127.0.0.1:9222"
}
```

Manual Windows browser relay into WSL:

```json
{
  "MCP_BROWSER_FAMILY": "chromium",
  "MCP_BROWSER_ALLOW_REMOTE_ENDPOINTS": "1",
  "CDP_BASE_URL": "http://<windows-host-ip>:9223"
}
```

If you only want a single CDP browser, switch `MCP_BROWSER_FAMILY` back to `chromium` or `edge` and omit `FIREFOX_BIDI_WS_URL`.

Disable `evaluate_js`:

```json
{
  "MCP_BROWSER_ENABLE_EVAL": "0"
}
```

Enable unsafe browser launch args for `launch_browser` and `ensure_browser`:

```json
{
  "MCP_BROWSER_ENABLE_UNSAFE_LAUNCH_ARGS": "1"
}
```

If you use WSL with a Windows Chrome or Edge browser, prefer `serve --bootstrap-wsl-relay` in the configured args instead of manually wiring `relay`. If you use Windows Firefox from WSL, or `auto` mode with both Windows Firefox and Windows Chrome or Edge, run the broker on Windows instead. Full examples are in [docs/setup.md](setup.md).

## A browser reached by its WebSocket

`CDP_BASE_URL` may be the `ws://` or `wss://` address of a browser's own WebSocket. Two kinds of browser have nothing else to give:

- **The Chrome you use every day.** Chrome 144 and later can turn remote debugging on for the browser that is running, at `chrome://inspect/#remote-debugging`, with no flag and in your own profile. It then answers at `ws://127.0.0.1:9222/devtools/browser` and nowhere else, and asks you in a dialog to allow each new connection. 9222 is its usual port: the first line of the file `DevToolsActivePort` in the profile's folder is the one it took.

  ```json
  {
    "MCP_BROWSER_FAMILY": "chromium",
    "CDP_BASE_URL": "ws://127.0.0.1:9222/devtools/browser"
  }
  ```

  The agent then acts in that profile, as you, on every site you are signed in to: see the README's [Safety](../README.md#safety) section before you choose this over a profile of the agent's own.

- **A hosted browser**, where the service gives you one `wss://` address. It is on another machine, so `MCP_BROWSER_ALLOW_REMOTE_ENDPOINTS=1` is needed as well. A token goes in the address: the server sends no headers of yours. The address is dialled as you give it, to the last character.

What is different with such an address:

- The server keeps one connection to the browser, made at the first thing asked of it and kept until the server stops, and reaches every tab through it. Chrome's dialog is asked once for that connection. The `watch` and `run` commands and `doctor` are programs of their own, with a connection and a dialog each. When the connection is lost, the tabs that were attached are gone with it, and the next call makes a new one. A watcher with `--reconnect` makes a new one too when its browser comes back. At a `ws://` address it ends when that connection fails after a while, as it does when you refuse it; a refusal is also said to the next call without Chrome asking you again.
- While the browser has not answered (you have not answered the dialog), a tool call comes back after 20 seconds and says so. The connection goes on waiting, and the next call waits for the same one. `watch` and `run` wait for you, and say once that they do.
- `ensure_browser` starts no Chrome or Edge: one it started would not be the one the address names. Ports `9222` through `9226` are not probed for one either.
- The address is shown without its path and query, by `doctor`, in tool results and in every message: a hosted browser's holds a token, and the address of a browser started with a debugging port holds the id that lets a program connect. `watch start` puts on a terminal's command line only the address that holds neither, `ws://<host>:<port>/devtools/browser`.
- A browser on another machine is given the paths `upload_file` reads on this one, which name nothing there.
- What a hosted service lets through is its own matter. The server asks the browser itself for `Target.getTargets`, `Target.attachToTarget`, `Target.createTarget`, `Target.closeTarget` and `Browser.getVersion`.

Given the `http://` address of a port where Chrome answers this way only, the server says which address to set.

## Environment Variables

- `MCP_BROWSER_FAMILY` defaults to `auto`; set `chromium`, `edge`, or `firefox` to pin the broker to one browser family
- `CDP_BASE_URL` defaults to `http://127.0.0.1:9222`; when left at that default the broker probes loopback ports `9222` through `9226` for a reachable CDP browser endpoint. It is one of two kinds of address. The `http://` or `https://` address of a debugging port, the one where `/json/version` and `/json/list` answer: the broker asks there for the browser's WebSocket and for its tabs. Or the `ws://` or `wss://` address of a browser's own WebSocket, for a browser that has no such port to ask: see [A browser reached by its WebSocket](#a-browser-reached-by-its-websocket). Either kind names this machine unless `MCP_BROWSER_ALLOW_REMOTE_ENDPOINTS=1`, and that setting is only about which host the address may name
- `FIREFOX_BIDI_WS_URL` defaults to `ws://127.0.0.1:9222`; when left at that default the broker probes loopback ports `9222` through `9226`, and when pointed at the root Firefox remote debugging port it connects to the `/session` websocket and creates a BiDi session there
- in `auto` mode, assign CDP and Firefox different ports so both browsers can run at once
- `MCP_BROWSER_UPLOAD_DIRS` lists more directories `upload_file` may read files from, separated by `:` (`;` on Windows). Without it, `upload_file` reads only from the server's working directory and the system temp directory. Paths are compared after resolving symlinks, so a link inside an allowed directory cannot point outside it. This keeps a page that prompts the agent from getting it to upload files such as SSH keys
- `MCP_BROWSER_OUTPUT_DIRS` lists more directories `take_screenshot`, `record_video` and `record_trace` may write a file to when they are given a `path`, separated by `:` (`;` on Windows). Without it, they write only inside the server's working directory, the system temp directory and, on macOS and Linux, `/tmp`. A listed directory need not be there yet: it is made with the first file, like any folder on the way to one. A path that is not absolute is read from the working directory. Folders on the way are compared after resolving symlinks, so a link inside an allowed directory cannot lead outside it, and a path that goes up a folder (`..`) is refused as it is written. This keeps a page that prompts the agent from getting it to replace a settings file with a trace, or to fill a folder that another program reads. It is a list of its own: a directory listed for `upload_file` to read from is not one these tools may write to, nor the other way round. The working directory and the system temp directory are in both without being listed
- `MCP_BROWSER_STATE_DIR` names the directory the [`watch` command](watch-command.md#names-and-what-is-kept-on-disk) keeps its locks, its saved keys and what `watch allow` recorded in. It defaults to `~/Library/Application Support/mcp-browser-dev-tools` on macOS, `%LOCALAPPDATA%\mcp-browser-dev-tools` on Windows, and `$XDG_STATE_HOME/mcp-browser-dev-tools` or `~/.local/state/mcp-browser-dev-tools` elsewhere. The server itself keeps nothing there
- `MCP_BROWSER_HOME` names the [home folder](watch-command.md#the-home-folder), where the `watch` command finds a watch file by its name: an absolute path, or one beginning with `~/`. It defaults to `~/.mcp-browser-dev-tools`. The [`run` command](run-command.md) finds a steps file by its name there too, in `steps`. The server itself reads nothing there
- `MCP_BROWSER_USER_DATA_DIR` sets the browser profile directory that `ensure_browser` and `launch_browser` use when `userDataDir` is not passed; a leading `~/` expands to the home directory
- `MCP_BROWSER_EVENT_BUFFER_SIZE` sets the per-session buffered event limit
- `MCP_BROWSER_LOG_LEVEL` controls diagnostic logging to `stderr`: `error`, `warn`, `info`, or `debug`
- `MCP_BROWSER_LOG_FILE` names a file that also receives every diagnostic line logged at that level. When it would grow past 10 MB, it is renamed to `<file>.1`, replacing any older one, and a new file is started
- `MCP_BROWSER_DEBUG_STDIO=1` emits raw MCP stdio transport diagnostics to `stderr`, including tool arguments; see [What gets logged](#what-gets-logged)
- `MCP_BROWSER_FFMPEG` names the ffmpeg executable `record_video` encodes with; without it, the first `ffmpeg` on `PATH` is used, and without that, `record_video stop` keeps the frames and returns the command that encodes them
- `MCP_BROWSER_TIMING_LOG` names a file that gets one JSON line per tool call with the tool name, duration, success, and response size (text characters and image count); the benchmark in [PERFORMANCE.md](../PERFORMANCE.md) uses it
- `MCP_BROWSER_TOOLS` chooses the tools the server lists. By default it lists the core set, the 23 tools page work needs, since every model turn pays for the definitions of every tool listed; the others stay reachable through `more_tools` and as `run_steps` steps. Set it to `all`, or to a comma-separated list of groups (`input`, `network`, `state`, `compare`, `browser`, `performance`, `watch`) and tool names to add to the core set, for example `network,drag`; the groups are listed in [Tools](tools.md#tool-sets). An unknown name stops the server at startup
- `MCP_BROWSER_ENABLE_EVAL=0` (or `false`) disables `evaluate_js` and the `expression` field of `wait_for` and `run_steps` conditions, which are enabled by default
- `MCP_BROWSER_ENABLE_UNSAFE_LAUNCH_ARGS=1` exposes the `unsafeArgs` launch option on `launch_browser` and `ensure_browser`
- `MCP_BROWSER_ENABLE_WATCH_REACTIONS=1` lets a watch act: armed with `"reactions": "act"`, a `watch` clicks and types inside the items that fire, on a background tab of its own, with no call in flight. Off by default; without it a watch only reads. See [A watch that acts](tools.md#watching-a-tab-across-calls)
- `MCP_BROWSER_ENABLE_WATCH_REACTIONS=attached` lets a watch act on a tab you attached as well, between the calls on that tab: a tab that may be in use. It includes what `1` allows. `1` and `true` keep meaning a tab of the watch's own only. See [A watch that acts on a tab you attached](tools.md#a-watch-that-acts-on-a-tab-you-attached). _From 0.6.0._
- `MCP_BROWSER_ALLOW_FILE_URLS=1` lets `navigate`, `new_tab`, `run_tabs`, `ensure_browser`, and `launch_browser` open `file://` URLs, and `attach_tab` attach to a tab on one, which are refused by default because a local page shows any file the browser can read, outside `upload_file`'s folders
- `MCP_BROWSER_ALLOW_REMOTE_ENDPOINTS=1` allows non-loopback CDP or BiDi endpoints
- `MCP_BROWSER_ALLOW_REMOTE_CDP=1` is still accepted as a legacy alias
- `MCP_BROWSER_WINDOWS_NODE` optionally overrides the Windows `node` executable used by `serve --bootstrap-wsl-relay`
- `MCP_PROTOCOL_VERSION` overrides the advertised MCP protocol version

Unsafe browser launch flags are disabled by default. If you enable `MCP_BROWSER_ENABLE_UNSAFE_LAUNCH_ARGS=1`, pass only full flag strings such as `--remote-allow-origins=http://localhost:9222`. It still does not let callers replace broker-managed launch flags like `--remote-debugging-port` or `--user-data-dir`, with one dash or two. Everything else goes to the browser as written, and some browser flags name a program to run, so with this setting on an agent that can launch a browser can run programs as you.

## What gets logged

MCP clients often save a server's `stderr` to their own log files, so the server treats everything it writes to `stderr` or `MCP_BROWSER_LOG_FILE` as stored. At every `MCP_BROWSER_LOG_LEVEL`, its log lines report events such as startup, shutdown, and failures, and never include tool arguments, typed text, page URLs, or page content:

- An incoming message that is not valid JSON is logged with its size and the position of the error, not its text.
- An uncaught exception or unhandled rejection is logged with the error's type, code, and stack frames, not its message, since a message can quote a selector, a URL, or typed text.

`MCP_BROWSER_DEBUG_STDIO=1` is the one exception: it logs the first 160 bytes of every chunk the server reads from `stdin`, which includes tool arguments such as the text passed to `type`. Turn it on only to debug the transport, and delete the log afterwards.

`MCP_BROWSER_TIMING_LOG` records tool names, durations, and response sizes, never arguments or results. Both log files are created readable and writable by you alone; a file that is already there keeps the permissions it has.

## Browser Notes

- Chromium uses the standard DevTools endpoints at `/json/version` and `/json/list`, or, where `CDP_BASE_URL` is the address of the browser's own WebSocket, one connection to that
- Firefox support expects a direct BiDi websocket endpoint
- In WSL, Linux browser executables are preferred before Windows fallback paths
- For Windows Chrome or Edge + WSL, prefer the broker-managed relay path over changing the browser's remote debugging bind

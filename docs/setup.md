# Manual Verification And Troubleshooting

This guide is optional. Most users only need to add `mcp-browser-dev-tools` to their MCP client config and then let the agent drive the browser through `ensure_browser`.

Use this guide when you want to:

- manually verify that the broker can reach a browser debugging endpoint
- debug browser launch, relay, or WSL wiring issues
- exercise the standalone CLI commands directly

The agent-first setup lives in [README.md](../README.md).

Use the published package directly:

```bash
npx -y mcp-browser-dev-tools@latest --help
```

If you install the package globally or project-locally, use `mbdt` as the CLI command.

The main manual commands are:

- `open` to launch a local browser with remote debugging enabled
- `doctor` to verify browser reachability and optional page access
- `serve` to run the MCP broker directly
- `relay` to bridge Windows Chrome or Edge back into WSL

## Windows (PowerShell)

Chrome and Edge often ignore `--remote-debugging-port` when an existing browser process is reused. The broker now auto-creates a temporary profile for Chromium-family launches when it detects that case, but an explicit dedicated profile directory is still the safest path when you want a stable or reusable profile.

```powershell
npx -y mcp-browser-dev-tools@latest open about:blank --family chromium --user-data-dir "$env:TEMP\mcp-browser-dev-tools-profile"
```

For Firefox:

```powershell
npx -y mcp-browser-dev-tools@latest open about:blank --family firefox --user-data-dir "$env:TEMP\mcp-browser-dev-tools-firefox"
```

For Edge in `auto` mode alongside Firefox, use a separate CDP port:

```powershell
npx -y mcp-browser-dev-tools@latest open about:blank --family edge --port 9223 --user-data-dir "$env:TEMP\mcp-browser-dev-tools-edge"
```

What you want to see:

- `open` prints `launched chromium browser: ...`
- the doctor summary printed by `open` reports `adapter available: true`

If you also want to verify your app endpoint:

```powershell
npx -y mcp-browser-dev-tools@latest doctor --url http://localhost:3000
```

If `open` fails to report `adapter available: true`, use the raw endpoint check as troubleshooting:

```powershell
Invoke-WebRequest http://127.0.0.1:9222/json/version | Select-Object -Expand Content
```

## WSL Using A Windows Browser

This is the boundary case that usually needs the most explanation.

Recommended flow for generic browser access:

1. Launch Chrome or Edge on the Windows side with the normal loopback DevTools endpoint.
2. Either run `relay` on Windows yourself or let `serve --bootstrap-wsl-relay` do it for you.
3. Point the WSL MCP server at the relay.
4. Use mirrored networking only if you prefer changing WSL networking globally.

Recommended flow for Codex in WSL:

1. Launch the browser on Windows.
2. Either run the MCP broker on Windows, or run it in WSL with `serve --bootstrap-wsl-relay`.
3. Let Codex talk to that broker over stdio.

For Codex, a Windows broker is still the simplest choice when Firefox runs on Windows. For Chrome or Edge, `serve --bootstrap-wsl-relay` is the lighter-weight WSL path.

### Launch Chrome On Windows

Use PowerShell on Windows, or call it from WSL through `powershell.exe` if you prefer.

```powershell
npx -y mcp-browser-dev-tools@latest open about:blank --family chromium --user-data-dir "$env:TEMP\mcp-browser-dev-tools-profile"
```

### Launch Firefox Or Edge On Windows

Firefox:

```powershell
npx -y mcp-browser-dev-tools@latest open http://localhost:3000 --family firefox --user-data-dir "$env:TEMP\mcp-browser-dev-tools-firefox"
```

Edge with a dedicated CDP port:

```powershell
npx -y mcp-browser-dev-tools@latest open http://localhost:3000 --family edge --port 9223 --user-data-dir "$env:TEMP\mcp-browser-dev-tools-edge"
```

If you use `MCP_BROWSER_FAMILY=auto`, keep Firefox on `9222` and use `9223` for Chrome or Edge.

### Start The Relay On Windows

In a second Windows terminal:

```powershell
npx -y mcp-browser-dev-tools@latest relay --wsl
```

Expected output:

```text
relay listening on <windows-wsl-host-ip>:9223 -> 127.0.0.1:9222
for WSL use: CDP_BASE_URL=http://<windows-wsl-host-ip>:9223
```

`--wsl` binds the relay to the Windows WSL virtual interface instead of exposing it on every network interface. The relay has no authentication: anything that can reach that interface and port can control the browser, so use it only on a machine you trust.

### Automatic Relay Bootstrap From WSL

If your broker runs in WSL, the simpler path is to let `serve` start the Windows-side relay automatically:

```bash
npx -y mcp-browser-dev-tools@latest serve --bootstrap-wsl-relay
```

That mode is for CDP-backed browsers only. It starts the relay on Windows, rewrites `CDP_BASE_URL` for the broker process, and tears the relay down when the broker exits. Use `--target-port` if the Windows browser listens on a non-default CDP port such as Edge on `9223`, and use `--bridge-port` if you want the WSL-facing relay to listen on a different port. If Windows PowerShell cannot find `node`, set `MCP_BROWSER_WINDOWS_NODE` to the Windows Node executable name or full path first.

### Verify From WSL Through The Relay

From WSL:

```bash
WINDOWS_HOST=$(ip route show | awk '/default/ { print $3; exit }')
curl "http://${WINDOWS_HOST}:9223/json/version"
MCP_BROWSER_ALLOW_REMOTE_ENDPOINTS=1 \
CDP_BASE_URL="http://${WINDOWS_HOST}:9223" \
npx -y mcp-browser-dev-tools@latest doctor --url https://google.com
```

What you want to see:

- `curl` returns the usual DevTools JSON payload
- `doctor` reports `adapter available: true`

### Why Use The Relay

Normal headful Windows Chrome or Edge keeps the DevTools listener on loopback. In practice that means WSL NAT cannot reach it directly through the Windows host IP, even if Chrome was launched with a non-loopback debugging address. The relay solves that without changing Chrome's own bind address.

### Alternative: Mirrored Networking

If you prefer not to run a relay process, mirrored mode is the alternative:

In `%UserProfile%\.wslconfig` on Windows:

```ini
[wsl2]
networkingMode=mirrored
```

Then restart WSL from PowerShell:

```powershell
wsl --shutdown
```

After restarting WSL, use loopback directly:

```bash
curl http://127.0.0.1:9222/json/version
npx -y mcp-browser-dev-tools@latest doctor --url https://google.com
```

Mirrored mode changes WSL networking globally. The relay is narrower in scope.

### WSL Browser Selection Note

When you run `open` inside WSL, the tool prefers Linux browser executables before Windows fallback paths. If you explicitly want the Windows browser, launch it from the Windows side.

### Codex In WSL With A Windows Browser

If Codex runs in WSL but the browser runs on Windows, choose the broker placement based on browser family:

- For Chrome or Edge on Windows, you can keep the broker in WSL and use `serve --bootstrap-wsl-relay`.
- For Firefox on Windows, or `auto` mode with both Windows Firefox and Windows Chrome or Edge, run the broker on Windows so it can connect to Windows loopback directly.

Example `~/.codex/config.toml` entry for Chrome or Edge on Windows with a WSL broker and automatic relay bootstrap:

```toml
[mcp_servers.browser-devtools]
command = "npx"
args = [
  "-y",
  "mcp-browser-dev-tools@latest",
  "serve",
  "--bootstrap-wsl-relay",
  "--target-port",
  "9223",
]

[mcp_servers.browser-devtools.env]
MCP_BROWSER_FAMILY = "edge"
```

That path is for CDP-backed browsers only. If the Windows browser stays on the default CDP port `9222`, omit `--target-port`. Use `--bridge-port` too if you need the WSL-facing relay to listen on a different port.

Example `~/.codex/config.toml` entry for Firefox on Windows:

```toml
[mcp_servers.browser-devtools]
startup_timeout_sec = 30
command = "/mnt/c/nvm4w/nodejs/node.exe"
args = [
  "-e",
  "process.env.MCP_BROWSER_FAMILY='firefox';process.env.FIREFOX_BIDI_WS_URL='ws://127.0.0.1:9222';import('//wsl.localhost/<wsl-distro>/<repo-wsl-path>/src/cli.mjs').then(({ runCli }) => runCli(['serve'])).catch((error) => { console.error(error?.stack || String(error)); process.exit(1); });",
]
```

Example `auto` mode entry for Firefox plus Chrome or Edge:

```toml
[mcp_servers.browser-devtools]
startup_timeout_sec = 30
command = "/mnt/c/nvm4w/nodejs/node.exe"
args = [
  "-e",
  "process.env.MCP_BROWSER_FAMILY='auto';process.env.CDP_BASE_URL='http://127.0.0.1:9223';process.env.FIREFOX_BIDI_WS_URL='ws://127.0.0.1:9222';import('//wsl.localhost/<wsl-distro>/<repo-wsl-path>/src/cli.mjs').then(({ runCli }) => runCli(['serve'])).catch((error) => { console.error(error?.stack || String(error)); process.exit(1); });",
]
```

Replace `<wsl-distro>` and `<repo-wsl-path>` with your own values.

Why the Windows broker examples work:

- Firefox and Edge keep their loopback debugging sockets on Windows
- the broker runs on Windows and connects to those sockets directly
- Codex still launches the broker from WSL over stdio

After updating `config.toml`, restart Codex so it respawns the MCP server with the new command.

## Linux

If Chrome or Chromium is installed on Linux, the built-in `open` flow is usually enough:

```bash
npx -y mcp-browser-dev-tools@latest open https://google.com --family chromium --user-data-dir "$HOME/.cache/mcp-browser-dev-tools-profile"
npx -y mcp-browser-dev-tools@latest doctor --url https://google.com
```

## macOS

Use the same flow as Linux, but with a macOS-installed Chromium-family browser:

```bash
npx -y mcp-browser-dev-tools@latest open https://google.com --family chromium --user-data-dir "$HOME/Library/Caches/mcp-browser-dev-tools-profile"
npx -y mcp-browser-dev-tools@latest doctor --url https://google.com
```

## Manual MCP Client Wiring

Once `doctor` shows `adapter available: true`, point your MCP client at a stdio server command:

```bash
npx -y mcp-browser-dev-tools@latest serve
```

If you already installed the package, use:

```bash
mbdt serve
```

The most common client-specific examples are:

Codex:

```bash
codex mcp add browser-devtools -- npx -y mcp-browser-dev-tools@latest serve
```

Claude Code:

```bash
claude mcp add browser-devtools --scope user -- npx -y mcp-browser-dev-tools@latest serve
```

Cursor:

```json
{
  "mcpServers": {
    "browser-devtools": {
      "command": "npx",
      "args": ["-y", "mcp-browser-dev-tools@latest", "serve"]
    }
  }
}
```

The default broker mode is `auto`. To pin one browser family, switch `MCP_BROWSER_FAMILY` to `firefox`, `chromium`, or `edge`. For Firefox, also set `FIREFOX_BIDI_WS_URL`. For `auto` mode, use separate ports for CDP and Firefox. For manual WSL relay usage, set `MCP_BROWSER_ALLOW_REMOTE_ENDPOINTS=1` and point `CDP_BASE_URL` at the relay port. If you use `serve --bootstrap-wsl-relay`, the broker rewrites `CDP_BASE_URL` and sets the remote-endpoint allowance internally.

`serve` stays attached to stdio, so it should run in its own terminal or be spawned directly by the MCP client. More complete client examples live in [README.md](../README.md).

# AGENTS.md

## Project

- Package name: `mcp-browser-dev-tools`
- Purpose: local MCP server that bridges AI clients to Chromium CDP and Firefox BiDi
- Runtime: Node.js `24+`, ESM-only
- Package manager for development and CI: `pnpm`

## Core Commands

- `pnpm run check`: lint, format check, and tests
- `pnpm run pack:check`: verify npm tarball contents
- `pnpm test`: run the Node test suite
- `MCP_BROWSER_TEST_ENDPOINT=websocket node --test src/*.browser.test.mjs`: the browser tests again, reaching their Chrome by the address of its own WebSocket (one connection, `src/cdp-browser-link.mjs`); run it after changing how the server talks to Chrome

## Release And GitHub Rules

- Use signed commits.
- Publish is tag-driven only: pushing `v*` tags triggers npm publish.
- The publish workflow must not reintroduce `workflow_dispatch`.
- The publish job is gated by the `npm-release` environment.
- The repository is intended to keep these GitHub protections enabled:
  - signed commits on all branches
  - protected `main`
  - protected `v*` tags
  - squash merge disabled

Version-controlled ruleset definitions live in `.github/rulesets/`.

## Security Invariants

- Keep browser endpoints loopback-only by default.
- The address of a browser's own WebSocket (`CDP_BASE_URL` as `ws://` or `wss://`) may hold a token or the id that lets a program connect: it is shown and said without its path and query, never logged, and `watch start` puts on a command line only the one that holds neither (`ws://<host>:<port>/devtools/browser`).
- Do not allow non-loopback `open --address` unless `MCP_BROWSER_ALLOW_REMOTE_ENDPOINTS=1`.
- `evaluate_js` and `expression` conditions are on by default; keep `MCP_BROWSER_ENABLE_EVAL=0` working as the way to turn both off.
- A watch only reads its page. It acts (`"reactions": "act"`) only with `MCP_BROWSER_ENABLE_WATCH_REACTIONS=1`, on a tab of its own, inside the pages it is pinned to. On a tab the caller attached it acts only with `MCP_BROWSER_ENABLE_WATCH_REACTIONS=attached`, between the calls on that tab; `1` never means that. A trigger that reads an endpoint (`"source": "fetch"`) has the page ask an address of the page's own origin, by `GET`, with no redirect followed, and no other site.
- The server starts no program for a watch. `watch start` starts this package's own `watch` command in a herdr terminal (`hc`), by full paths and never through a shell, and nothing else. The `watch` command starts a program only where the watch file names it under `on` and the file's hash was allowed, by `--allow-exec` for that run or by `watch allow` for that name and content: directly, never through a shell. Nothing of the page goes into its arguments, environment or working directory, except an id that a trigger's `on` names: 1 to 64 characters of ASCII letters, digits, `_`, `-` and `.`, beginning with a letter or a digit, matching in full the pattern the file gives for its field, as one whole argument or one whole `WATCH_` variable.
- The `run` command runs the steps of a file that its user names, in a tab of its own, with a fixed list of tools, and stops when it finds the tab outside the origins the file gives: it asks before and after each step, and does not watch a step while it runs. It starts no program, writes nothing but the report folder it made or was told to replace, and puts nothing of the page or of a parameter's value on stderr unless `--verbose` asks.
- `upload_file` reads only from the server's working directory, the system temp directory, and `MCP_BROWSER_UPLOAD_DIRS`, comparing real paths so symlinks cannot reach outside them.
- `take_screenshot`, `record_video` and `record_trace` write a file only inside the server's working directory, the temp directories (the system's, and `/tmp` on macOS and Linux), and `MCP_BROWSER_OUTPUT_DIRS`, a list of its own: the folders on the way are compared by their real paths, a path with `..` in it or a slash at its end is refused, and the path is checked before the browser is asked or a recording is stopped.
- Keep inbound JSON-RPC/stdin message size bounded.
- Logs (`stderr` and `MCP_BROWSER_LOG_FILE`) never contain tool arguments, typed text, page URLs, or page content; `MCP_BROWSER_DEBUG_STDIO=1` is the only opt-in exception.
- Prefer trusted publishing over long-lived npm tokens.
- Keep `package-lock.json` out of the repo; `pnpm-lock.yaml` is the canonical lockfile.

## Public Repo Hygiene

- Do not commit local absolute filesystem paths.
- Do not add maintainer-local review helpers or private workflow scratch files back into the repo.
- `.codex-reviews/` is local-only and must stay ignored.
- Keep the npm package surface small; only runtime files belong in the published tarball.

## Current Repository Shape

- Public docs: `README.md`, `CHANGELOG.md`, `docs/tools.md`, `docs/configuration.md`, `docs/architecture.md`, `docs/setup.md`, `docs/repository-settings.md`, `PUBLISHING.md`
- Maintainer scripts: `scripts/`
- Watch collection: `docs/collection/` holds watch templates that people send in by pull request (not in the npm package; `docs/collection/README.md` is their guide), and `scripts/collection.mjs` makes `docs/collection.html` and its Japanese and Chinese versions from them and from `templates/`; `scripts/collection.test.mjs` gives every file to the package's own template reader and refuses a page that is not what the script makes, so run the script after changing a template in either folder
- Agent skill for the watcher: `skills/browser-watch/` (not in the npm package; `src/skill.test.mjs` gives every example in it to the server's own checks, so change the skill with the feature)
- Example program for `on` in a watch file: `examples/watch-notify/` (not in the npm package; it asks Claude Code with no tools by default; Anthropic's SDK, for its `"decide": "api"`, is installed in that folder by whoever uses that, never by the root install; `src/watch-command.browser.test.mjs` runs it through the real `watch` command)
- Example program for a trigger's own `on`: `examples/watch-herdr/` (not in the npm package; given a ticket's key, it opens a herdr terminal named after the ticket and starts an agent in it; its test reads its example watch file with the command's own reader)
- Benchmark: `bench/` (scenarios, fixture pages, runner) with the method, scenarios, and earlier runs in `PERFORMANCE.md` (the latest results live only on the comparison page, built from `docs/data/`); raw results in `bench/results/` stay uncommitted, and other servers install into the ignored `bench/.servers/`
- Comparison page: `docs/comparison.html` and its data in `docs/data/`, generated by `bench/site.mjs` from `bench/site-template.html` and comparison runs (`bench/run.mjs --server`); served by GitHub Pages from `docs/`, where `docs/index.html` introduces the project, with the demo videos in `docs/images/`, and lists every page under Write-ups, and `docs/gallery.html` shows real agent runs. Both are also in Japanese (`docs/ja/`) and Chinese, Simplified (`docs/zh/`), sharing `docs/css/` and `docs/js/` (`lang.js` sends a first visit to the browser's language), with their own recordings, made in their language, in `docs/images/ja/` and `docs/images/zh/`; change all three together. The other pages are English only
- Runtime source: `src/`
- GitHub automation: `.github/workflows/`
- Repo ruleset definitions: `.github/rulesets/`

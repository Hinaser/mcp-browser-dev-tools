# CLAUDE.md

This repository's canonical agent memory is in `AGENTS.md`. Keep both files aligned.

## Project Snapshot

- `mcp-browser-dev-tools` is a local MCP server for Chromium CDP and Firefox BiDi.
- Node.js `24+`, ESM-only.
- Main verification command: `pnpm run check`
- After changing how the server talks to Chrome: `MCP_BROWSER_TEST_ENDPOINT=websocket node --test src/*.browser.test.mjs` as well
- Development and CI use `pnpm`.

## Non-Negotiables

- Signed commits.
- Tag-only npm publish from `v*` tags.
- No `workflow_dispatch` publish path.
- `npm-release` environment gate for publish.
- Loopback-only browser/debug endpoints by default.
- The address of a browser's own WebSocket (`CDP_BASE_URL` as `ws://` or `wss://`) is shown and said without its path and query, and never logged.
- `evaluate_js` and `expression` conditions are on by default; `MCP_BROWSER_ENABLE_EVAL=0` turns both off.
- A watch only reads its page; it acts (`"reactions": "act"`) only with `MCP_BROWSER_ENABLE_WATCH_REACTIONS=1`, on a tab of its own, inside the pages it is pinned to. On a tab the caller attached it acts only with `MCP_BROWSER_ENABLE_WATCH_REACTIONS=attached`, between the calls on that tab; `1` never means that. A trigger that reads an endpoint (`"source": "fetch"`) has the page ask an address of the page's own origin, by `GET`, with no redirect followed, and no other site.
- The server starts no program for a watch. `watch start` starts this package's own `watch` command in a herdr terminal (`hc`), by full paths and never through a shell, and nothing else. The `watch` command starts a program only where the watch file names it under `on` and the file's hash was allowed, by `--allow-exec` for that run or by `watch allow` for that name and content: directly, never through a shell. Nothing of the page goes into its arguments, environment or working directory, except an id that a trigger's `on` names: 1 to 64 characters of ASCII letters, digits, `_`, `-` and `.`, beginning with a letter or a digit, matching in full the pattern the file gives for its field, as one whole argument or one whole `WATCH_` variable.
- The `run` command runs the steps of a file that its user names, in a tab of its own, with a fixed list of tools, and stops when it finds the tab outside the origins the file gives: it asks before and after each step, and does not watch a step while it runs. It starts no program, writes nothing but the report folder it made or was told to replace, and puts nothing of the page or of a parameter's value on stderr unless `--verbose` asks.
- `upload_file` reads only from the working directory, the temp directory, and `MCP_BROWSER_UPLOAD_DIRS`.
- `take_screenshot`, `record_video` and `record_trace` write a file only inside the working directory, the temp directories, and `MCP_BROWSER_OUTPUT_DIRS`, a list of its own.
- Logs never contain tool arguments, typed text, page URLs, or page content; only `MCP_BROWSER_DEBUG_STDIO=1` opts in.
- `.codex-reviews/` stays ignored and local-only.
- `pnpm-lock.yaml` is the canonical lockfile.

## Public Repo Hygiene

- No local absolute paths.
- No maintainer-only review helper scripts.
- Keep published npm contents limited to runtime files plus README.

## Pointers

- Repo memory and conventions: `AGENTS.md`
- Public usage docs: `README.md` (overview), `docs/tools.md` (tool reference), `docs/configuration.md` (clients and settings), `docs/watch-command.md` and `docs/run-command.md` (the two commands that need no agent)
- Benchmark method, scenarios, and earlier runs: `PERFORMANCE.md`; latest results and the comparison with other browser MCP servers: `docs/comparison.html` (built by `bench/site.mjs` from `docs/data/`); GitHub Pages index: `docs/index.html` (the introduction, with the demos, and the list of pages) and `docs/gallery.html`, each also in Japanese (`docs/ja/`) and Chinese (`docs/zh/`), with their own recordings in `docs/images/ja/` and `docs/images/zh/`: change all three together
- Watch collection: `docs/collection/` holds watch templates that people send in by pull request (not in the npm package; `docs/collection/README.md` is their guide), and `scripts/collection.mjs` makes `docs/collection.html` and its Japanese and Chinese versions from them and from `templates/`; `scripts/collection.test.mjs` gives every file to the package's own template reader and refuses a page that is not what the script makes, so run the script after changing a template in either folder
- Agent skill for the watcher: `skills/browser-watch/` (not in the npm package; `src/skill.test.mjs` gives every example in it to the server's own checks, so change the skill with the feature)
- Example program for `on` in a watch file: `examples/watch-notify/` (not in the npm package; it asks Claude Code with no tools by default; Anthropic's SDK, for its `"decide": "api"`, is installed in that folder by whoever uses that, never by the root install; `src/watch-command.browser.test.mjs` runs it through the real `watch` command)
- Example program for a trigger's own `on`: `examples/watch-herdr/` (not in the npm package; given a ticket's key, it opens a herdr terminal named after the ticket and starts an agent in it; its test reads its example watch file with the command's own reader)
- GitHub protection model: `docs/repository-settings.md`

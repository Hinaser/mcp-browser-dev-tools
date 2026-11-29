# Publishing

This repository is structured as an npm CLI package with the package name `mcp-browser-dev-tools` and the preferred binary name `mbdt`.

## Before The First Public Release

- Confirm the final package name or scope is available on npm
- Fill in the final `license`, `repository`, `homepage`, `bugs`, and `author` fields in [`package.json`](package.json)
- Verify the README examples match the package name you plan to publish

## Release Checklist

1. Update [`CHANGELOG.md`](CHANGELOG.md) for the release.
2. Update `version` in [`package.json`](package.json), and both `version` fields in [`server.json`](server.json) to the same value (a test checks this).
3. Run `corepack enable` if pnpm is not already available.
4. Run `pnpm install --frozen-lockfile`.
5. Run `pnpm test`.
6. Run `pnpm run pack:check`.
7. Inspect the tarball contents and confirm only the intended runtime files are included.
8. Smoke test the packaged CLI locally if you changed commands or packaging behavior.
9. Run the browser test files three times on the release commit (`node --test src/*.browser.test.mjs`). A race can pass one run, as the one that stopped 0.5.6's publish did.
10. Run the reader audit on the release candidate, before tagging: pack it with `npm pack`, as the Publish workflow's `npm publish` does (`pnpm pack` rewrites `package.json`, so its tarball is not the one npm will serve), and give the prompt in the README's Safety section, unchanged, to two agents on different models that know nothing else about the project (so far a fresh Claude agent and Codex with GPT-6.1 Sol), with the repository at the release commit and the packed tarball, never installed or run. Collect both agents' findings, check each against the code, and fix the real ones together; then audit again. Tag only when a round finds nothing the server does that the user did not ask for, and nothing that gets past a limit the README states. What the user turns on or calls is consent, not an issue: it belongs in the README's Safety section, not in another release. Add the round to [`docs/security-review.html`](docs/security-review.html).
11. Merge the release to `main`, then push a signed tag that matches the version, such as `git tag -s v0.5.4 -m v0.5.4 && git push origin v0.5.4`. The Publish workflow checks the tag against `package.json` and publishes to npm with provenance once the `npm-release` environment is approved; there is no manual `npm publish`. A prerelease version such as `0.0.1-beta.0` is published under its dist-tag, and a scoped package with `--access public`.
12. Once npm serves the new version, publish it to the [Official MCP Registry](https://github.com/modelcontextprotocol/registry) from the repository root: `mcp-publisher login github` (as the `Hinaser` GitHub account, which owns the `io.github.Hinaser/` namespace), then `mcp-publisher publish`. The registry checks that the npm package's `mcpName` matches `name` in `server.json`, so the version it publishes must already be on npm.
13. Once npm serves the new version, confirm that its files are the audited tarball's: unpack `npm pack mcp-browser-dev-tools@<version>` and the candidate, and compare them file by file.
14. Create the GitHub Release for the tag, with the version's `CHANGELOG.md` section as its notes: `gh release create v<version> --verify-tag --title v<version> --notes-file <section>`. Releases are immutable once published (see [`docs/repository-settings.md`](docs/repository-settings.md)), so check the notes first.

## Notes

- The published tarball is intentionally limited by the `files` field in [`package.json`](package.json).
- The root package export resolves to [`src/index.mjs`](src/index.mjs).
- Development and CI use `pnpm`; npm is still used for registry publishing and login flows.
- If the unscoped name `mcp-browser-dev-tools` is unavailable, publish under a scope such as `@your-scope/mcp-browser-dev-tools`.
- GitHub repository protections are described in [`docs/repository-settings.md`](docs/repository-settings.md).

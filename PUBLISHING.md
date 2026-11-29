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
9. Merge the release to `main`, then push a signed tag that matches the version, such as `git tag -s v0.5.4 -m v0.5.4 && git push origin v0.5.4`. The Publish workflow checks the tag against `package.json` and publishes to npm with provenance once the `npm-release` environment is approved; there is no manual `npm publish`. A prerelease version such as `0.0.1-beta.0` is published under its dist-tag, and a scoped package with `--access public`.
10. Once npm serves the new version, publish it to the [Official MCP Registry](https://github.com/modelcontextprotocol/registry) from the repository root: `mcp-publisher login github` (as the `Hinaser` GitHub account, which owns the `io.github.Hinaser/` namespace), then `mcp-publisher publish`. The registry checks that the npm package's `mcpName` matches `name` in `server.json`, so the version it publishes must already be on npm.
11. Once npm serves the new version, run the reader audit on it: give the prompt in the README's Safety section, unchanged, to two agents on different models that know nothing else about the project (so far a fresh Claude agent and Codex with GPT-6.1 Sol), with the repository and the npm tarball downloaded but never installed or run. Check every finding against the code, fix the real ones in the next release, and add the round to [`docs/security-review.html`](docs/security-review.html).

## Notes

- The published tarball is intentionally limited by the `files` field in [`package.json`](package.json).
- The root package export resolves to [`src/index.mjs`](src/index.mjs).
- Development and CI use `pnpm`; npm is still used for registry publishing and login flows.
- If the unscoped name `mcp-browser-dev-tools` is unavailable, publish under a scope such as `@your-scope/mcp-browser-dev-tools`.
- GitHub repository protections are described in [`docs/repository-settings.md`](docs/repository-settings.md).

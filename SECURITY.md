# Security Policy

## Reporting a vulnerability

Report it privately: open [a private vulnerability report](https://github.com/Hinaser/mcp-browser-dev-tools/security/advisories/new) (the repository's Security tab, then "Report a vulnerability"). Please do not open a public issue for it.

Include the version (`npx mcp-browser-dev-tools@latest --version`), your MCP client, the browser and operating system, and the steps or page that show the problem. This is a one-maintainer project; I aim to answer within a week.

## Supported versions

Fixes go into a new release; only the latest release is supported. If you pin a version, update to the release that carries the fix.

## What counts

A tool that lets an AI agent act in your browser is powerful by design, so the line is drawn where the server breaks its own word:

- something the server does that you did not ask for, such as a network request, a file write, or a process it starts on its own;
- a way around a limit the [README's Safety section](README.md#safety) states, such as debugging endpoints restricted to this machine, `file://` pages refused, uploads limited to the allowed folders, or `MCP_BROWSER_ENABLE_EVAL=0` turning off page JavaScript.

What the tools do when they are called, such as reading a page, typing into it, or saving a screenshot where the agent asks, is how the server works; the Safety section lists those behaviors and the setting for each.

## Checking a release yourself

npm releases are published by GitHub Actions from signed tags, with provenance. The README's Safety section has a prompt you can give your coding agent to check the code and the package before installing, and [the security review](https://hinaser.github.io/mcp-browser-dev-tools/security-review.html) lists what that check found in each release.

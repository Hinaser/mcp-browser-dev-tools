---
tags: [skill-creator]
max_turns: 20
timeout_seconds: 600
allowed_tools: [Read, Glob, Grep, Skill, Write, Edit, Bash]
---

I want something that keeps running tonight without you. Watch https://ci.example/builds, where each build is a `li.build` with its number in `.id` and its state in `.status`, and for every build whose status is "failed" run my script /Users/me/bin/page-me.

Chrome sometimes gets restarted by an update overnight, and I don't want to miss a failure that happened while it was down.

Write the watch file as builds.json and the exact command or commands I should run in run.md. Don't run anything.

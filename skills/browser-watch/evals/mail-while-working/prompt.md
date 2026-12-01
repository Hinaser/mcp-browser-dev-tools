---
tags: [skill-creator]
max_turns: 20
timeout_seconds: 600
allowed_tools: [Read, Glob, Grep, Skill, Write, Edit, Bash]
---

While we work on the report in my other tabs, keep an eye on https://mail.example/mail/u/0/ and tell me when a mail from billing@acme.example comes in. Each mail is a row, `table.inbox tr`, with the sender in `.from` and the subject in `.subject`. The list takes a second to render after the page loads. Don't touch the tab I'm using.

Write the calls you'd make as JSON in calls.json: an array of {"tool": "...", "arguments": {...}}, in order. I want the call that starts the watching and the call you'd repeat to check on it. Add a few lines in notes.md on how you'd use them. Don't run anything.

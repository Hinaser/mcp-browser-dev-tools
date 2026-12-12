# Triggers and handlers: the fields, the steps, the limits

A `run_steps` handler, a `watch` tool trigger and a trigger of a watch file are the same object. Where they differ is noted.

## Contents

- [Fields](#fields)
- [Steps](#steps)
- [What an item is: keys, baselines, returns](#what-an-item-is)
- [Guards and faults](#guards-and-faults)
- [The `watch` step](#the-watch-step)
- [The `watch` tool](#the-watch-tool)
- [An endpoint in place of elements](#an-endpoint-in-place-of-elements)
- [Limits](#limits)

## Fields

| Field      | Meaning                                                                                                                                                                                                                                                                                            | Default                                                                   |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `name`     | Names it in results and events. 1 to 64 characters: it starts with `a-z` or `0-9`, then `a-z`, `0-9`, `.`, `_`, `-`. Unique in its list.                                                                                                                                                           | required                                                                  |
| `items`    | Selector for the elements to react to, in the top document.                                                                                                                                                                                                                                        | required                                                                  |
| `fields`   | Named values read from each element: `{ "from": { "selector": "[email]", "attr": "email" } }`. Without `selector`, the element itself; otherwise the first match inside it. Without `attr`, its text with whitespace collapsed. Password fields give no value. Values are cut at 2,000 characters. | `{ "text": {} }`                                                          |
| `where`    | Keeps only elements whose fields pass: `{ "text": { "includes": "expire" } }`. Each field takes `equals` or `includes`, on the whole value. The others are not counted at all.                                                                                                                     | none                                                                      |
| `key`      | The field names that tell one element from another, or `"presence"` when any matching element is the same thing (the first one is used). An element with no value for a key field is left out.                                                                                                     | all fields                                                                |
| `existing` | `"fire"`: what is present at the first look fires. `"baseline"`: it is only remembered.                                                                                                                                                                                                            | `"fire"` in `run_steps`; `"baseline"` in the `watch` tool and the command |
| `refire`   | `"onReturn"`: fires again when the element comes back after being gone. `"never"`: once.                                                                                                                                                                                                           | `"onReturn"`                                                              |
| `steps`    | What to do when it fires. Left out: a handler returns as soon as it fires, and a watch reports the item with its `fields`.                                                                                                                                                                         | none                                                                      |

Selectors use the server's locator syntax: CSS, `text=Save`, `role=dialog`, `name=Email`, and `>>` to scope (`role=dialog >> text=Close`).

## Steps

A trigger's steps are a short list of their own, at most 20, with `if` nested at most 3 deep:

| Step             | Arguments                                                                         | Notes                                               |
| ---------------- | --------------------------------------------------------------------------------- | --------------------------------------------------- |
| `if`             | `condition`, `then`, optional `elseIf: [{ condition, then }]`, optional `else`    | No `timeoutMs` here.                                |
| `return`         | optional `read` (fields, as in `fields`), optional `value` (an object you supply) | Stops a batch, or reports the item with `returned`. |
| `click`, `hover` | `selector` (optional: the item itself)                                            | No `x`, `y`, `timeoutMs`.                           |
| `type`           | `selector`, `text`                                                                | In a watch that acts, one line only.                |
| `select`         | `selector`, and `value` or `label`                                                | A native `<select>` only.                           |

Conditions take `selector`, `state` (`visible`, `hidden`, `present`), `textEquals`, `textIncludes`, `textExcludes`. With no `selector` they apply to the item itself.

Where the action steps are allowed:

- `run_steps` handlers: always.
- `watch` tool triggers: only when armed with `"reactions": "act"`, which the server's owner must have allowed. Without it, steps may only be `if` and `return`.
- A watch file: only when the command is run with `--allow-steps` and the file's hash.

Before a trigger's first action, and before a `return`, the server checks that the element is still there and still the one it saw. If not, nothing is sent and the item counts as `stale`. No action is sent twice for one appearance of an item.

## What an item is

- **A key that was seen does not fire again.** In the `watch` tool and the command that holds across a reload or a move to another page of the same site. In a `run_steps` batch each new document starts afresh, so a banner that looks the same on the next page fires again unless `refire` is `"never"`. With the default `refire`, a key that was seen to go and comes back fires again.
- **A countdown or a counter in the text makes a new key every second.** Read the stable part into its own field and use that as the key, or use `"presence"`.
- **The baseline is taken at the first look.** If the list has not rendered by then, it is taken empty and everything in it then fires as new: in the `watch` tool and the command, give `ready` (the fields of `wait_for`, without `expression`) so that the first look waits for the list.
- **A goal that may already hold** (a status from the last run) needs `"existing": "baseline"`, or better a goal tied to this run, such as a build number.

## Guards and faults

| Fault `kind`    | Meaning                                                                                                                                          | Effect                     |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------- |
| `burst`         | More than 5 new items in one look: the key is probably unstable.                                                                                 | The trigger is turned off. |
| `max-runs`      | Its steps ran 10 times within 10 minutes and were due again: they bring their own trigger back.                                                  | Turned off.                |
| `invalid-items` | The `items` selector cannot be used, or every element lacks a key field.                                                                         | Turned off.                |
| `item-limit`    | More than 500 elements match; only the first 500 are read.                                                                                       | Reported once.             |
| `steps-failed`  | A step failed on an item. In a watch it carries the item's `fields`, and `handled: true` if an earlier action of the same reaction went through. | The item is done with.     |
| `late-burst`    | The command only: more came while the watcher was away than it reports.                                                                          | The trigger stays on.      |

In `run_steps` these are in the result's `handlerFaults`. In a watch they are `fault` events; one that turns a trigger off is never dropped. When every trigger of a watch is off, the watch ends with `"faults"`.

## The `watch` step

`{ "tool": "watch", "arguments": { "until": ["goal-name"], "timeoutMs": 30000, "everyMs": 1000 } }`

- A top-level step of `run_steps`, one per batch; needs `handlers`. `until` names the handlers whose return it waits for.
- `timeoutMs`: default 30000, at most 600000. `everyMs` (250 to 10000) is how often the page is looked at when nothing says it changed.

| While it waits                          | Result                                                                                       |
| --------------------------------------- | -------------------------------------------------------------------------------------------- |
| A goal returns                          | The step completes with `result.goal` (`name`, `fields`, `returned`), and the batch goes on. |
| Another handler returns                 | The batch stops with `stoppedByHandler`.                                                     |
| A handler acts or ignores               | The wait goes on.                                                                            |
| Time runs out                           | The step fails with `result.timedOut`.                                                       |
| Every goal was turned off by a fault    | It fails at once with `result.noGoal`.                                                       |
| The tab leaves the origin it started on | It fails with `result.leftOrigin`.                                                           |

If a goal returns before the step is reached, the steps still ahead of it are skipped and the step completes at once.

## The `watch` tool

Arming arguments:

| Field                     | Meaning                                                                                                                                                    |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                    | The watch's name: 1 to 40 characters of `a-z`, `0-9`, `-`, `_`. Arming a live name again with the same definition is answered as before (`already: true`). |
| `tab`                     | `"attached"` or `"own"`. Required.                                                                                                                         |
| `sessionId`               | With `"attached"`: the tab to watch. Left out, the tab attached last; give it.                                                                             |
| `url`                     | With `"own"`: the page to open, `http:` or `https:`. In a server in `auto` mode also give `browserFamily`.                                                 |
| `urlPrefix`               | Read only pages at or under this URL's path (no query or fragment).                                                                                        |
| `ready`, `readyTimeoutMs` | What to wait for before the first look (default 10000 ms, at most 60000).                                                                                  |
| `triggers`                | At least one, at most 5.                                                                                                                                   |
| `reactions`               | `"act"`, where the owner allowed it.                                                                                                                       |
| `once`                    | Default `true`: the watch ends with the reading that reports its first item (`ended: "once"`). `false`: it reports every new item until `unwatch`.         |

Pulling: `{ "since": "<cursor>", "timeoutMs": 30000 }` (at most 600000). `unwatch { "name" }` ends a watch; `list_watches {}` lists them.

| Event           | Fields                                                                                              |
| --------------- | --------------------------------------------------------------------------------------------------- |
| A trigger fired | `trigger`, `fields`; `returned` after a `return` step; `handled: true` when its steps acted         |
| A fault         | `fault`: `{ "trigger", "kind", ... }`                                                               |
| Dropped         | `dropped`: a count. The queue was full: 100 unacknowledged events, 256 KB, or one event over 32 KB. |
| Ended           | `ended`: `"once"`, `"idle"`, `"tab"`, `"faults"` or `"readings"`. The last event.                   |

Every event has `seq` and `at`.

A watch reads its tab only while the tab is on the origin it was armed on (and inside `urlPrefix`); elsewhere `list_watches` shows it as `away`. With `"tab": "own"` the reply has the tab's `sessionId`, which other tools can name (a screenshot of what the watch sees, say); a tool called without `sessionId` never lands on a watch's tab; the tab is closed when the watch ends.

## An endpoint in place of elements

In the `watch` tool and the command, on Chrome and Edge: a trigger can take its items from a JSON endpoint of the page's own site. Prefer it where the site has one: a list in the page shows only the rows in view, and its markup changes.

```json
{
  "name": "issue",
  "source": "fetch",
  "fetch": { "url": "/api/boards/42/issues", "everyMs": 60000 },
  "items": "$.issues",
  "fields": {
    "id": { "path": "$.key" },
    "status": { "path": "$.fields.status.name" }
  },
  "key": ["id", "status"]
}
```

| Field                                | Meaning                                                                                                                                                                                                |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `source`                             | `"fetch"`.                                                                                                                                                                                             |
| `fetch.url`                          | A path from the site's root, or a whole address: of the origin the watch is on, and under `urlPrefix` unless `fetch.outsidePrefix` is `true`. Another site is refused, and a redirect is not followed. |
| `fetch.everyMs`                      | How often it is asked: 10000 to 3600000, default 60000. A change of the page does not make it sooner.                                                                                                  |
| `items`                              | The path to a list in the answer: `$`, then at most 8 steps of `.name` or `[number]`. No wildcards or filters.                                                                                         |
| `fields`                             | Required. Each `{ "path": "$.a.b" }`, from an entry. A value is a string, `true`/`false` or a whole number written in digits (up to 2^53 − 1); anything else reads nothing, `1.0` and `1e2` included.  |
| `where`, `key`, `existing`, `refire` | As for elements.                                                                                                                                                                                       |

The page makes the request, signed in as it is, for as long as the watch lives (it counts against the site's rate limits, and repeats whatever a `GET` does there): a `GET` with its cookies, an answer of status 200 and a JSON type, at most 2 MB, within 8 seconds. No `steps`. The first request is part of arming and fails it with a reason; later, five failures in a row end the watch with `"readings"`. To find the endpoint, look at the page's requests (`get_network_requests`) while its list loads, and try the trigger with the command's `--dry-run`.

## Limits

- 5 handlers or triggers per list; 20 steps each; 500 items read per look.
- 20 live watches per server, 5 of them with a tab of their own.
- A watch ends with its first item unless `"once": false`, after 10 minutes without a pull, and when its tab, its browser or the server goes.
- Chrome and Edge get a signal when the page changes. Firefox is read every two seconds (`wakeups: false`), cannot run a watch that acts, and is not supported by the command.

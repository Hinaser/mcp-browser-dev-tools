# The `run` command

`run_steps` runs a batch of steps for an agent. The `run` command runs a batch that was written down, with no agent: the same steps every time, a line for each as it ends, and an exit code that says how it went. It is for what a scheduled job or a CI run needs.

```sh
mcp-browser-dev-tools run orders.json --param id=42 --report out/
```

It needs a Chrome or Edge that the server could reach too: `CDP_BASE_URL` is the `http://` or `https://` address of its debugging port, where `/json/version` answers, or the `ws://` or `wss://` address of [the browser's own WebSocket](configuration.md#a-browser-reached-by-its-websocket), on this machine unless [remote endpoints are allowed](configuration.md#environment-variables). A Chrome that asks you to allow the connection is waited for, for as long as the run may take.

## Contents

- [The steps file](#the-steps-file)
- [Parameters](#parameters)
- [Where it runs](#where-it-runs)
- [Options](#options)
- [Output](#output)
- [The verdict and the exit code](#the-verdict-and-the-exit-code)
- [The report](#the-report)
- [What it may do](#what-it-may-do)
- [What it does not do](#what-it-does-not-do)

## The steps file

A JSON object in a plain file of at most 64 KB:

```json
{
  "url": "https://shop.example/orders/${id}",
  "params": {
    "id": { "description": "The order's number", "match": "[0-9]{1,10}" },
    "note": { "default": "checked" }
  },
  "viewport": { "width": 1280, "height": 800 },
  "steps": [
    {
      "name": "the order is shown",
      "tool": "expect",
      "arguments": { "selector": "h1", "textIncludes": "${id}" }
    },
    {
      "name": "add a note",
      "tool": "type",
      "arguments": { "selector": "name=Note", "text": "${note}" }
    },
    {
      "name": "save",
      "tool": "click",
      "arguments": { "selector": "text=Save" }
    },
    {
      "name": "saved",
      "tool": "expect",
      "arguments": { "selector": ".toast", "textIncludes": "Saved" }
    }
  ]
}
```

`url` and `steps` are required. `steps`, `handlers` and `continueOnError` are those of [`run_steps`](tools.md#batched-steps), with its limits and its checks; `name` and the `expect` step are described [there](tools.md#naming-a-step-and-checking-name-and-expect). `viewport` is what `set_viewport` takes. Any other field is refused, so a misspelt one is not silently ignored. Everything that can be checked without a page is checked before a tab is opened; that a selector finds something is known only at the run.

**The tools a step may name** are a fixed list: `navigate`, `reload`, `click`, `hover`, `drag`, `type`, `select`, `press_key`, `scroll`, `upload_file`, `set_viewport`, `set_dialog_answers`, `wait_for`, `expect`, `get_page_state`, `get_snapshot`, `read_text`, `query_elements`, `inspect_element`, `take_screenshot` (without `path`), `evaluate_js` where evaluation is on, and `sleep`, `if`, `repeat`, `watch`. A file cannot name a tool that writes a file or starts a program (`record_video`, `record_trace`, `get_har`, the session snapshot tools), that gives the tab away (`detach_tab`, `close_tab`), or that takes content the page would run (`set_network`).

A selector that is a ref (`ref=e12`) is refused: a ref is of the session that gave it. Write the locator.

A file kept as `<name>.json` in the home folder's `steps` (`~/.mcp-browser-dev-tools/steps`, each folder yours alone; `MCP_BROWSER_HOME` names another home folder) is run by its name, from any folder: `mcp-browser-dev-tools run orders`. A word that can be a name is that file and nothing else: no file of the working folder answers for a name. A file elsewhere is given by its path (`./orders` for one called like a name). `run ls` lists the folder's files with the parameters each asks for.

## Parameters

`params` declares each parameter: `description`, `match` (a pattern its whole value must match) and `default`, all optional. A run gives values with `--param name=value`, once for each. A parameter without a default must be given; one the file does not declare is refused, and so is a declared parameter that nothing uses.

`${name}` may stand in `url`, in a `navigate` step's `url`, and in a step's `arguments`, at any depth, under these keys: `text` (what is typed), `textEquals`, `textIncludes`, `textExcludes`, `valueEquals`, `valueIncludes`, `url` and `urlIncludes` (what a check, or a condition of `if` and `repeat`, compares with), and `value` and `label` (what `select` chooses). Nowhere else:

- not in a `selector` or a `toSelector`, an `expression`, a path, the `key` of `press_key`, or any other argument: a value must never be read as a locator, as script, as a path or as a key;
- not in a handler, a `tool`, a `name`, or the `message` of an `expect`: those are the file's own words. (In a name and in a handler `$${` is not an escape either: it is written as it is.)

A value is put in as text, in one pass: it is never read again as a place, as JSON or as script, and `$${` writes a literal `${`. In an address a place may stand only after the origin, and its value is percent-encoded as one component, so that `a/b c` becomes `a%2Fb%20c`: one path segment or one query value, never more of the address. A value that makes a path segment `.` or `..` is refused, and so is a file whose address has a `%` right before a place, a space or a backslash.

**A value is not a secret.** It is shown in the report, stands in the tab's address where `url` has it, and is on the command line. Do not pass a password as a parameter: sign in in the browser's profile beforehand.

## Where it runs

The command opens a blank tab of its own in the background, sets `viewport`, goes to `url` and waits for the load as `navigate` does, runs the steps, and closes the tab it opened. Two runs are two tabs of one browser profile: they share its cookies and its storage.

A run is **held to its origins**: that of `url`, and those the file lists in `origins` (at most 5, each `scheme://host[:port]`), for a sign-in on another host that the steps are written for. The browser is asked where the tab is once the page has loaded, before each step at any depth, wherever a step turns to the page after waiting for it (before the handlers look, and before the condition of an `if`, of a `repeat`'s `until` or of an `expect` is looked at: once the page has settled, or at each poll of an `if` with `timeoutMs`, which does not wait for that), after a top-level step before a screenshot of it is taken for the report, and after the last step once the page has settled from it. Outside the origins the run stops there, also with `continueOnError`, with `"reason": "left-origins"`: no step, no handler and no screenshot follows, so a redirect to a sign-in page is not typed into, and a last step that leaves is not a pass. A `navigate` step's `url` must be of the origins when the file is read, and a navigation in a file waits for the load (`waitUntil` other than `complete` is refused), so that where it ended is known.

**This is a check between steps, not a wall.** A step is not watched while it runs: an action that waits for its element, or a handler that acts, can meet a page that has just changed, and what a page does during a step is the page's doing. Hold a run to pages you trust to stay where they are.

## Options

| Option               | Meaning                                                                                                                           |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `--param name=value` | A parameter's value. Once for each parameter.                                                                                     |
| `--timeout 5m`       | How long the run may take in all: seconds, or a number with `s`, `m` or `h`. Default 5 minutes, at most 1 hour.                   |
| `--report <folder>`  | Write `report.html` and `result.json` there ([The report](#the-report)). `--overwrite` replaces an earlier report in that folder. |
| `--results`          | Add each step's `result` to its line.                                                                                             |
| `--keep-tab`         | Leave the tab open when a step failed, for a person to look at.                                                                   |
| `--check`            | Read and check the file, with the values given if any, and open no tab. Prints what the file asks for.                            |
| `--verbose`          | Print full error messages, which can quote the page.                                                                              |

An option given twice is refused (except `--param`), and `--` ends the options.

## Output

One JSON object per line on stdout:

```json
{"type":"started","file":"orders","steps":4}
{"type":"step","index":0,"name":"the order is shown","tool":"expect","ok":true,"durationMs":212}
{"type":"step","index":1,"name":"add a note","tool":"type","ok":true,"durationMs":96}
{"type":"step","index":2,"name":"save","tool":"click","ok":false,"durationMs":5032,"failed":[{"path":"steps[2]","name":"save","tool":"click","error":"…"}]}
{"type":"ended","ok":false,"reason":"failed","exit":2,"ranSteps":3,"failed":{"path":"steps[2]","name":"save"}}
```

- A `step` line for each top-level step, as it ends. `index` and `durationMs` are those of the step's entry in a `run_steps` result. A step that was skipped for a goal that was reached has `skipped`.
- A failed step has `failed`: the steps that failed in it, innermost first, each with its `path` (`steps[3].then[0]`; `steps[2].runs[1].steps[0]` for the second pass of a `repeat`), its `name`, its `tool`, its `error`, and for an `expect` its `expected` and `actual`.
- The `ended` line is the last of a run, and a run always has one, also when it could not start. It names the first step that failed, and the report when there is one. (`--check` prints one `checked` line, and `run ls` one `steps` line for each file.)
- With `--results`, a step's `result` that is over 256 KB is left out of its line (`"resultLeftOut": true`); the report's `result.json` has it.

stdout is the run's data, and can quote the page. Notices on stderr say nothing of the page, an address, a value or an argument, except what is wrong with the file or the command line itself, and what `--verbose` adds. Nothing of a run is written to the server's log.

## The verdict and the exit code

| `reason`       | Exit code | When                                                                                                                              |
| -------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `passed`       | `0`       | Every top-level step ran, or was skipped for a goal that was reached; none failed; no handler failed, and none stopped the batch. |
| `failed`       | `2`       | A step failed (an `expect`, an action, a `watch` step whose time ran out), or a handler failed or stopped the batch.              |
| `left-origins` | `2`       | The tab was outside the run's origins before a step.                                                                              |
| `timeout`      | `124`     | `--timeout` was reached, whatever was running.                                                                                    |
| `stopped`      | `130`     | SIGINT or SIGTERM. No further step starts.                                                                                        |
| `tab`          | `1`       | The tab or the browser went.                                                                                                      |
| `error`        | `1`       | It could not start: the file, its parameters, the browser, the report folder.                                                     |

What ends a run from outside comes first, whatever the batch says: the time, a signal, a tab that went, a page outside the origins. A tab that was closed during the last step is not a pass, and with `continueOnError` a run that is ended at its time has `timeout`, though a step had failed before (that step is in the lines, and in `failed`). Input that was already sent is not taken back. A step that is under way when the run is to end is waited for 5 seconds, and then left: its line has `"interrupted": true`, whatever else it says, and it counts neither as run nor as failed; one that ends later adds no line.

## The report

`--report <folder>` writes two files when the run has ended, whatever its verdict:

- `report.html`: one page that opens by a double click, with no script and nothing fetched from anywhere. At the top the file's name, the verdict, when it ran, how long it took and its parameters. Then each top-level step: its name (or its place and its tool), passed, failed or skipped, how long it took, and for a failed one each failing step's path, its error and, for an `expect`, what was expected and what was there. The steps inside an `if` or a `repeat` are listed under it.
- `result.json`: the batch's result as `run_steps` returns it, the verdict, the parameters and the times. Its own `ranSteps` counts the steps that ran their course, as the last line does; `result.ranSteps` is the batch's count, which also has a step that was interrupted.

After each **named** top-level step that ran, and after one that failed, a screenshot of the viewport is taken at once, before the next step starts, and put into the page. At most 40, of at most 400 KB each and 16 MB together as they stand in the page: one that is over, or that cannot be taken, is left out, and the step says so. Taking one never fails the run, and none is taken once the run is to end. Set `viewport` in the file for screenshots of one size.

The folder must not exist yet: the run makes it, yours alone, so that two runs cannot share one (the folder it is made in must be there). With `--overwrite`, a folder of yours that holds an earlier report, both of its files and nothing else, is used again, and that report is taken away first; an empty folder is not one. A folder with anything else in it, and a link, are refused before a tab is opened. While a run has the folder it holds a file named `.report-in-progress`, so that no other run takes it; a folder that still holds one after a run that did not end is removed by hand. Both files are written as new files, into the folder that was claimed and no other, or neither is. If the report cannot be written, the last line has `"report": null`; the verdict stays as it was, and a run that had passed exits with 1 and `"ok": false`.

A step's arguments are not listed in the report, but a failed `expect` shows what it expected, `result.json` has what the steps read, and a screenshot shows what the page shows: the report of a signed-in page is as private as the page.

## What it may do

A steps file acts on a page with the session of the browser it runs in: that is what it is for. It is run by a person or a job that names it, so it asks for no stored permission, unlike a watch, which acts when a page says so. **Trust a steps file as you trust a script.**

- `evaluate_js` and `expression` are refused with `MCP_BROWSER_ENABLE_EVAL=0`, and `upload_file` reads from the allowed folders only, as in the server.
- It starts no program, and writes nothing but the report folder it is given.
- A file is never run because another file or a page says so: there is no `include`, and no step that runs a steps file.

## What it does not do

- **It is not a test runner.** No fixtures, retries, parallel runs or several browsers: one file, one tab, one verdict.
- **It keeps nothing between runs.**
- **A parameter is not a secret**, as said above.
- **It records no video.** `record_video` is not among the tools a file may name.
- There is no tool yet with which an agent saves a batch as a steps file: write the file.
- Firefox is not supported: it takes one automation session, and an agent's server may hold it.

# Tools

The server has 50 tools and lists 24 by default: the 23 of the core set, and `more_tools`, which lists, describes, and calls the others (see [Tool Sets](#tool-sets)). Tools that take `sessionId` work on a tab attached with `attach_tab`; call it first, by the tab's `url` or a `targetId`. Without a `sessionId`, a tool works on the tab attached last while it is still attached, else on the only attached tab; with none, or several and the last one gone, the call fails and says so. Session ids are short, such as `s4k2x9qa`.

Every tool declares one MCP annotation saying what it may change, for clients that approve or run calls by it, and a tool that may lose data is never called anything milder. `readOnlyHint: true` marks the tools that only read, without even scrolling. `destructiveHint: false` marks the few that change something without losing data, even through what they set up: `launch_browser` and `ensure_browser` (unless `MCP_BROWSER_ENABLE_UNSAFE_LAUNCH_ARGS` lets them take any browser flag, some of which start programs), `new_tab`, `hover`, `scroll`, `set_viewport`, and `inspect_element` and `compare_selector`, which scroll the element into view; what a page's own handlers do on a hover or a scroll is the page's, not the tool's. Every other tool has `destructiveHint: true`: besides real input and `evaluate_js`, `wait_for`'s conditions may run JavaScript, `navigate` and `reload` accept the page's beforeunload prompt, `attach_tab` makes the server accept the tab's confirm dialogs, a capture replaces a file when told to with `overwrite`, `set_network` can mock a save, and `detach_tab` and `unwatch` drop what the session or the watch buffered. These are hints, not a security boundary: see the README's [Safety](../README.md#safety) section.

## Tool Sets

Every model turn sends the definitions of every tool the server lists, so it lists only the core set unless told otherwise. The other tools are still there, without their definitions costing every turn:

- `more_tools` without arguments lists them, one line each with its group and first sentence; with `name`, it returns that tool's description and arguments; with `name` and `arguments`, it calls the tool, checking the arguments as a direct call would, and returns its result and `changes`.
- `run_steps` and `run_tabs` steps can use every tool that takes `sessionId`, listed or not, for example `{"tool":"set_network","arguments":{"offline":true}}`.
- Calling an unlisted tool directly fails with an error that says how to reach it.

Set `MCP_BROWSER_TOOLS` to `all`, or to a comma-separated list of groups and tool names to add to the list, for example `MCP_BROWSER_TOOLS=network,drag`, for tools an agent uses often enough to be worth their definitions; with every tool listed, `more_tools` is left out. An unknown name stops the server at startup. The setting chooses what is listed, not what can run: `MCP_BROWSER_ENABLE_EVAL=0` still removes `evaluate_js` everywhere.

| Group            | Tools                                                                                                                                                                                                                                                                                                                   |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `core` (default) | `ensure_browser`, `list_tabs`, `new_tab`, `close_tab`, `attach_tab`, `navigate`, `reload`, `click`, `hover`, `type`, `select`, `press_key`, `scroll`, `upload_file`, `wait_for`, `run_steps`, `run_tabs`, `get_snapshot`, `read_text`, `take_screenshot`, `evaluate_js`, `get_console_messages`, `get_network_requests` |
| `input`          | `drag`, `set_viewport`, `set_dialog_answers`                                                                                                                                                                                                                                                                            |
| `network`        | `set_network`, `get_har`, `get_events`                                                                                                                                                                                                                                                                                  |
| `state`          | `get_cookies`, `get_storage`, `capture_session_snapshot`, `restore_session_snapshot`, `capture_debug_report`, `get_page_state`, `get_document`, `inspect_element`, `query_elements`                                                                                                                                     |
| `compare`        | `compare_page_state`, `compare_selector`                                                                                                                                                                                                                                                                                |
| `browser`        | `browser_status`, `launch_browser`, `list_sessions`, `detach_tab`                                                                                                                                                                                                                                                       |
| `performance`    | `get_performance`, `record_trace`, `record_video`                                                                                                                                                                                                                                                                       |
| `watch`          | `watch`, `unwatch`, `list_watches`                                                                                                                                                                                                                                                                                      |

## Tool List

| Group               | Tool                                                         | What it does                                                                                                                                                       |
| ------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Browser and tabs    | `browser_status`                                             | Reports whether the browser endpoint answers and how many sessions are attached.                                                                                   |
|                     | `ensure_browser`                                             | Reuses a running browser or launches one, and can open a URL, in one call.                                                                                         |
|                     | `launch_browser`                                             | Launches a debug-enabled browser and can return a doctor report.                                                                                                   |
|                     | `list_tabs`, `new_tab`, `close_tab`                          | List, open, and close tabs.                                                                                                                                        |
|                     | `attach_tab`, `detach_tab`, `list_sessions`                  | Attach by target id or URL, returning the snapshot and buffering console and network events; detach; list sessions.                                                |
| Act                 | `navigate`, `reload`                                         | Load a URL or reload, waiting for interactive or complete load.                                                                                                    |
|                     | `click`, `hover`                                             | Real mouse input at the element's center or at `x`, `y`; any button, double clicks; waits for a covered element.                                                   |
|                     | `drag`                                                       | Press, move in steps, and release, between elements or points; handles HTML5 drag and drop.                                                                        |
|                     | `type`                                                       | Real text input, replacing the content unless `clear` is false. Date, time, color, and range inputs get their value set directly.                                  |
|                     | `select`                                                     | Picks an option in a `<select>` by value or label.                                                                                                                 |
|                     | `upload_file`                                                | Sets files on a file input, or the chooser a button opens (Chromium), from allowed directories.                                                                    |
|                     | `press_key`                                                  | Real key presses and combinations such as `Enter` or `Shift+Tab`.                                                                                                  |
|                     | `scroll`, `set_viewport`                                     | Scroll the page, an element into view, or with a real wheel at a point; override the viewport size.                                                                |
|                     | `set_dialog_answers`                                         | Chooses whether `confirm` and `prompt` dialogs are accepted or dismissed, and what a prompt returns.                                                               |
| Wait and batch      | `wait_for`                                                   | Waits for selector state, element text, URL, ready state, or a JavaScript expression, or for the first of several outcomes (`anyOf`).                              |
|                     | `run_steps`                                                  | Runs up to 50 steps in one call, with `sleep`, `if`/`elseIf`/`else`, `repeat … until`, `handlers` for what appears meanwhile, and `watch` to wait for one of them. |
|                     | `run_tabs`                                                   | Runs step lists in up to 8 tabs at once, opening tabs for URLs, and returns every tab's results together.                                                          |
| Inspect             | `get_page_state`                                             | URL, title, ready state, viewport, and scroll position.                                                                                                            |
|                     | `get_snapshot`                                               | The visible headings and controls, one line each with a ref (`e12`) that any tool accepts as `ref=e12`.                                                            |
|                     | `get_document`, `inspect_element`                            | The DOM tree, or one element's box, visibility, role, accessible name, and styles.                                                                                 |
|                     | `read_text`                                                  | The readable text of the page's main content or one element, and optionally its links.                                                                             |
|                     | `query_elements`                                             | Every element a locator matches, each with a ref and a line, and on request its box, attributes, and computed styles.                                              |
|                     | `take_screenshot`                                            | The page or one element, as base64, an image block, or a file.                                                                                                     |
|                     | `evaluate_js`                                                | Runs JavaScript in the page (on by default; `MCP_BROWSER_ENABLE_EVAL=0` removes it).                                                                               |
| Console and network | `get_console_messages`, `get_network_requests`, `get_events` | Buffered console messages, network requests (including ones the page made before it was attached), and events.                                                     |
|                     | `set_network`                                                | Blocks or mocks requests by URL pattern, adds request headers, or emulates offline and slow networks.                                                              |
| Performance         | `get_performance`                                            | Load timing, rated Web Vitals, long tasks, slowest resources, and Chromium's counters.                                                                             |
|                     | `record_trace`                                               | Records a Chromium trace to a file DevTools' Performance panel opens.                                                                                              |
|                     | `record_video`                                               | Records what a Chromium tab shows to an MP4, encoded with ffmpeg.                                                                                                  |
|                     | `get_har`                                                    | Buffered network activity as HAR-like JSON.                                                                                                                        |
| Session state       | `get_cookies`, `get_storage`                                 | Page-visible cookies and web storage.                                                                                                                              |
|                     | `capture_session_snapshot`, `restore_session_snapshot`       | Save cookies and storage, and restore them later on the same origin.                                                                                               |
|                     | `compare_page_state`, `compare_selector`                     | Compare two attached sessions, for example Chrome against Firefox.                                                                                                 |
|                     | `capture_debug_report`                                       | Page state, storage summary, recent console and network, and a screenshot in one bundle.                                                                           |
| Watching            | `watch`, `unwatch`, `list_watches`                           | Watch a tab across calls: new items are queued as events and pulled with a cursor.                                                                                 |

## Browser And Tab Tools

- `browser_status` returns broker metadata too: `serverName` and `serverVersion`
  In `auto` mode it also includes per-browser adapter status under `browsers`
  Protocol adapters may also include `attemptedEndpoint` when discovery retries or fallback probing occur
- `ensure_browser`
  Ensures a compatible browser is reachable, launches one if needed, and can open a tab for the requested URL in a single MCP call
  The page is loaded once. A browser that has to be launched starts on a blank page and the page is opened in a tab of its own, which is the answer's `tab`. A launch that is not waited for as long as usual (`skipDoctor`, or a `waitMs` under 5000), or on a `port` or `address` other than the server's own, is given the URL instead and is the only one to open it: `tab` is null, and `note` says to find its tab with `list_tabs`, or names the endpoint the browser is on
  In `auto` mode, pass `browserFamily`
  For Chrome or Edge launches, `userDataDir` is optional; if omitted, the broker auto-creates a temporary profile when an already-running browser process makes that necessary
  When `MCP_BROWSER_ENABLE_UNSAFE_LAUNCH_ARGS=1`, this tool also accepts `unsafeArgs` as an array of browser flags. Broker-managed launch flags such as the debug port and profile path still cannot be overridden.
- `launch_browser`
  Launches a local debug-enabled browser that matches the current broker configuration and can return an inline doctor report
  In `auto` mode, pass `browserFamily`
  For Chrome or Edge launches, `userDataDir` is optional; if omitted, the broker auto-creates a temporary profile when an already-running browser process makes that necessary
  When `MCP_BROWSER_ENABLE_UNSAFE_LAUNCH_ARGS=1`, this tool also accepts `unsafeArgs` as an array of browser flags. Broker-managed launch flags such as the debug port and profile path still cannot be overridden.
- `list_tabs`
  In `auto` mode each `targetId` is namespaced as `chromium:<id>` or `firefox:<id>`
- `new_tab`
  In `auto` mode, pass `browserFamily`
- `close_tab`
- `list_sessions`
  In `auto` mode each `sessionId` is namespaced the same way
- `attach_tab`
  Takes `targetId` (from `list_tabs` or `new_tab`) or `url`: the tab whose URL is exactly `url`, else the one whose URL contains it, so an agent told which page to use needs no `list_tabs` call. When several tabs match, or none, the call fails and lists them with their target ids (up to 10).
  The result has the session and the page's snapshot as `nodes`, the lines `get_snapshot` returns with its defaults (`nodesMore` counts the rest), so the agent can act right away. The snapshot waits for the page to settle as a batch does before a step that reads it, for at most 2 s (10 s while the page navigates), so a page that is still loading or rendering is listed once its DOM is quiet; `settled: false` says the wait ran out. Work the page started before the attach, such as a timer or a request already in flight, is not waited for. If the snapshot fails, the session stays attached and `snapshotError` says why.
- `detach_tab`

`evaluate_js` runs code in the page's main world and returns the value of its last expression statement, as a browser console does. Top-level `await` works on both Chromium and Firefox, and a returned promise is awaited unless `awaitPromise` is false. On Firefox, code that uses top-level `await` runs inside an async function, so its declarations stay local to that call; on Chromium they remain for later calls, as in a console. Store a value on `window` to keep it across calls on both.

`evaluate_js` is enabled by default, as page evaluation is in most browser MCP servers. Set `MCP_BROWSER_ENABLE_EVAL=0` to remove it from the tool list. Treat that as a way to narrow the tool surface, not as a security boundary: the other tools already read page content, cookies, and storage and can navigate anywhere, and any local process that reaches the debugging port can evaluate code through the browser protocol directly. To control page-side code execution per call, use your MCP client's tool permissions.

## Locator Syntax

Interaction and inspection tools accept these locator forms:

- a ref from `get_snapshot` such as `ref=e12`, or `e12` alone as the snapshot prints it (`f2e7` for a frame ref); to select an element whose tag is named like a ref, write `css=e12`
- CSS selectors such as `#app button.primary` or `css=.modal button`
- visible-text lookup such as `text=Open settings`
- role plus accessible name such as `role=button[name="Open settings"]`
- accessible-name lookup such as `name=Open settings`
- one locator inside another, such as `[role=dialog] >> text=Delete`

`text=` matches elements whose visible text is the given text, with whitespace collapsed, or, when none is, elements whose text contains it; `name=` does the same with accessible names. A text is also in every element around it, so a locator takes the innermost elements that match, each moved to the innermost control or label around it that matches too: `text=Settings` is the link, not the list item it fills, and `text=Release review`, part of a mail row's text, is the row's link, not the page's `<main>`. With `name=`, an element named by an attribute or a label rather than by its text also counts, even when something inside it has the name: `name=Labels` is a select with `aria-label="Labels"`, not its option of that text. Matches come in the order of the elements the text is in.

`a >> b` looks for `b` inside the elements `a` matches, so a button that shares its name with others can be named by what contains it: `[role=dialog] >> text=Delete` is the Delete button in the dialog, not the one in a row behind it. A part can be any locator form, and there can be more than two. `has-text=Foo` is a part that keeps the elements of the part before it whose visible text contains `Foo`, which picks one row of a list or table: `tr >> has-text=Ada Lovelace >> text=Delete` is the Delete button in Ada Lovelace's row. A ref can only be the first part, as in `ref=e12 >> text=Delete`, and a frame ref there searches inside its frame. Each part is trimmed, so a text that itself contains `>>` between spaces cannot be written.

`get_snapshot` is the cheapest way to see what a page offers. It lists the visible headings and controls in document order, one line each: the ref, the role (`h1` to `h6` for headings), the accessible name, and `value="…"`, `checked` or `unchecked`, and `disabled` where they apply, for example `e3 textbox "Email" value="ada@example.com"`. Pass `ref=e3` as the `selector` of any tool. An element keeps its ref across snapshots. Refs belong to the document that issued them: a new document gets new refs that continue the numbering, so an old ref never names a new element, and a document restored from the back/forward cache keeps its refs, which still name the same elements; a ref the page does not know, or whose element left the document, fails with an error that says to take a new snapshot. `limit` (default 100, at most 500) caps the lines and `more` counts the rest; `selector` restricts the snapshot to one element's subtree, and `headings: false` leaves headings out. Password fields never show their value; a filled one shows `filled`. Called directly, the lines come back as plain text; as a `run_steps` step, they are the `nodes` array.

Controls inside iframes, same-origin or cross-origin and nested, follow the top page's in the snapshot: each frame with controls gets a header line with its key, title, and URL, and its lines carry refs such as `f1e3`, element `e3` of frame `f1`:

```text
f1 frame "Card details" https://payments.example/card
f1e1 textbox "Card number" value=""
f1e2 button "Pay"
```

Any tool takes such a ref as its `selector`: the server runs the tool's page work inside that frame and moves the points it reports into the top page's viewport, so clicks, typing, hover, drag, element screenshots, `wait_for`, and `read_text` work across frames. An action on a frame element reports the frame's `changes`, with frame refs, and so does a `run_steps` batch whose actions all name elements of the same frame. A frame key lasts while its frame exists; a key from a frame that has gone fails with an error that says to take a new snapshot. CSS, `text=`, `role=`, and `name=` locators still search only the top document, and `get_snapshot` with a `selector` lists only inside that element. Up to 10 frames are listed; frames without a box (hidden) and frames with no headings or controls are left out. On Firefox, input for a frame element is sent to the frame's own browsing context, since Firefox does not route input sent to the top page into a cross-origin frame; for the same reason a Firefox `drag` must start and end in the same document. Frames scaled or rotated with a CSS `transform` are not supported: points are moved by the frame's position only.

A form field's accessible name comes from `aria-label`, `aria-labelledby`, a `<label for>`, or a `<label>` wrapped around it (not counting the field's own text).

`click`, `hover`, `drag`, `type`, `select`, and `press_key` with a `selector` keep retrying every 100 ms while the element is missing, for up to `timeoutMs` (default 2000, at most 30000; `0` fails at once). `click` and `hover` also retry while the element is covered by another element or outside the viewport, and `click` while it is disabled (including inside a disabled `<fieldset>`). So a late cookie banner or a button that is enabled a moment later does not need a `sleep`. A result that had to retry reports `waitedMs`. Invalid selectors and other errors fail at once, and a retry never repeats input that was already sent.

On Chromium, the first `click`, `hover`, `drag`, `type`, `press_key`, or wheel `scroll` on a tab (or `upload_file`, when it clicks to open a file chooser) asks the browser to treat that tab as focused, until the tab is detached. Chrome does not deliver a press to a tab that is not in front: the pointer moves there and the click is lost. Treated as focused, the tab gets input as the tab in front does, and it stays where it is: it does not come to the front, and the tab you are in keeps the keyboard. (The one exception is the retry described below, for input that still does not arrive.) The page then reads as visible and focused (`document.visibilityState`, `document.hasFocus()`) for as long as the tab is attached, also after you leave it. So a page that acts on being looked at, for example by marking a message as read or by holding back a notification, may do so; one that acts on being left, for example by saving or pausing when it loses the focus, does not; and the browser does not slow the tab's timers and animations down while it is in the background. _From 0.6.0. Up to 0.5.9 the browser is not asked, and a click on a tab that is not in front can be reported as done without having arrived._

`click`, `type`, and `press_key` also check that their input reached the page, because a browser can acknowledge input it never delivers: Chrome does this for a click on a tab that is not in front, and has been seen doing it for every click and key press to a tab after a navigation. The server counts trusted pointer and keyboard events in the page from the moment each document starts, before page scripts can stop them. If none arrive, the tool brings the tab to the front (Chromium only) and sends the input once more, reporting `resent: true` when that works, and otherwise fails with an error rather than reporting success. On a page that was already loaded when the tab was attached, the count starts at attach, so page listeners added earlier could hide input; there the tool reports the failure without sending the input again, so an action is never repeated. Input aimed at an iframe, and a click that navigates away before the check, are reported as sent. `click` returns the element it aimed at, as it was then; what the click made of it, such as a checkbox's new `checked`, is in `changes`.

`inspect_element` (in the `state` group) returns layout and accessibility-focused metadata including bounding box, visibility flags, interactivity flags, accessible name, inferred role, and a subset of computed styles. Invalid CSS selectors now return an explicit locator error instead of a generic DOM failure.

`click`, `hover`, `type`, `select`, `press_key`, `scroll`, and `upload_file` say which element they acted on in one line, `element`: its role (or, for an element without one, its tag with its id or first class) and its accessible name, for example `button "Pay $42.00"` or `textbox "Email"`. For `click` and `hover` it is the element as it was when the pointer was aimed at it. The line leaves out the element's state on purpose: a button may be disabled for a moment while it works, and what the element and the page turned into is in `changes`, read after the page settled. `wait_for` reports the element it waited for as `get_snapshot` would write its line, with its state but without a ref, for example `button "Save" disabled` (a password field shows `filled` instead of its value, and an element that is not visible ends in `hidden`), or `null` when the condition held without the element being there. The attributes, box, styles, and HTML are in `inspect_element`.

## Pointer Input

`click`, `hover`, and `drag` take a locator or viewport coordinates: `x` and `y` in CSS pixels from the top-left corner of the viewport, the coordinates the browser's input uses. Pass one or the other. A point outside the viewport fails, since coordinates never scroll. With a point, the result has `target`, the element found there: its tag, id, and class, its role and accessible name when it has a role, and a `ref` to act on it again. Coordinates suit canvases, maps, and charts, or a point read off a screenshot.

`click` takes `button` (`left`, `middle`, or `right`) and `clickCount` (2 for a double click, 3 for a triple click), sent as the browser reports them, so `dblclick` and `contextmenu` listeners run.

`drag` presses on `selector` (or at `x`, `y`), moves in `steps` (default 10) toward `toSelector` (or `toX`, `toY`), and releases there. The source is scrolled into view; the drop point is read without scrolling, so both must be visible at once. Pages that follow mouse or pointer events, such as sliders, sortable lists, and canvases, see a real press, moves, and release. For HTML5 drag and drop (`draggable` elements and `dataTransfer`), Chromium hands the drag over when the page starts one, and the server finishes it with the browser's own drag events; the result says `html5: true`. Firefox does not finish an HTML5 drag started this way, so there a drag from an HTML5-draggable element is dispatched from the page as drag events sharing one `DataTransfer`; links and images carry their URL as a real drag would, and the result says `synthetic: true` and `dropped`, whether the target took the drop by canceling `dragover` and `drop`; when it did not, the source's `dragend` sees `dropEffect` `none`. Those events are untrusted, which a few pages reject. A drag that fails partway releases the mouse button, so the next action does not start with it held.

`scroll` with `x` and `y`, or with a `selector` and deltas, sends a real mouse wheel at that point, which scrolls whatever is under the pointer, such as a list or map inside the page; a `selector` alone still scrolls its element into view, and deltas alone scroll the page. Firefox scrolls smoothly, so the new position settles over a few hundred milliseconds.

## File Upload

`upload_file` sets files on a file input and fires `input` and `change`, as a user picking files would. `selector` can be the `<input type="file">` itself (hidden ones work, which is how most upload buttons are built), a `<label>` for it, or an element with one inside, such as a styled drop area. On Chromium it can also be a button that opens a file chooser from script: the server clicks it, takes the chooser, and sets the files there (`chooser: true`). The browser does not say which click opened a chooser, so a chooser that something else opens in the same moment would get the files; uploads through choosers run one at a time per tab. Firefox cannot take such a chooser, so there pass the hidden input. `paths` are absolute paths; more than one needs an input with `multiple`, and `[]` clears the input. Files can come only from the server's working directory, the system temp directory, and the directories in `MCP_BROWSER_UPLOAD_DIRS` (see [Configuration](configuration.md)), so a page cannot talk the agent into uploading other files. In snapshots a file input shows as `file` with the names of its files, for example `e5 file "Attachments" value="notes.txt"`.

## Dialogs

JavaScript dialogs would block the page, so the server answers each one as it opens: `alert` and `beforeunload` are accepted, `confirm` is accepted, and `prompt` is dismissed. The dialogs an action opened are listed in its `changes`. `set_dialog_answers` changes the answers for its session: `confirm` and `prompt` take `accept` or `dismiss`, and `promptText` is what an accepted prompt returns (without it, the prompt's default value). Fields left out keep their answer. With `once: true`, the answers cover only the next dialog of each type given, after which the session's answers apply again, for example `{ "confirm": "dismiss", "once": true }` before clicking a delete button to test its cancel path. The result shows the answers in effect and any `once` answers not yet used. The answers belong to the tab: every session attached to it shares them, also for dialogs from its iframes, and they last until the last of those sessions is detached. The server sees dialogs only in tabs a session is attached to; others are left to the browser. On Firefox, the server asks Firefox to leave these dialogs to it (`unhandledPromptBehavior: ignore`) when it starts its WebDriver BiDi session; a Firefox that cannot do that answers them itself. It is not in the default tool list; reach it through `more_tools` or as a `run_steps` step.

## Screenshot Output

`take_screenshot` returns base64 image data plus metadata such as `mimeType`, `byteLength`, and `scope`. Pass `selector` to capture a single element instead of the full page. `width` and `height` are the image's pixel size, `cssRect` the area it shows in viewport CSS pixels, and `scale` the image pixels per CSS pixel, so a point at image pixel (`ix`, `iy`) is `x = cssRect.x + ix / scale`, `y = cssRect.y + iy / scale` for `click`. If your client shows a resized image, use proportions instead: `x = cssRect.x + cssRect.width * ix / shownWidth`.

`output` changes how the image comes back. `image` returns an MCP image content block, with only the metadata in the JSON. `file` writes the decoded image to a file and returns its `path` instead of base64 data; passing `path` implies `file`. `path` must be absolute and end in `.png`, `.jpg`, `.jpeg`, or `.webp` (not `.webp` on Firefox), which also sets the format; missing parent directories are created. It must be inside the server's working directory, the system temp directory, `/tmp` (on macOS and Linux), or a directory listed in [`MCP_BROWSER_OUTPUT_DIRS`](configuration.md), here and for `record_trace` and `record_video`: folders on the way are followed through symlinks before that is decided, and a path with `..` in it, or one that ends in a slash, is refused. On Windows it must be on a drive: a path spelt as a network share (`\\host\share\…`) or as a device is refused, here and for `record_trace` and `record_video`, since writing there would make Windows sign in to that host; a share mapped to a drive letter, and the WSL file system (`\\wsl.localhost\…`), can be written to. An existing file is only replaced with `overwrite: true`, and a symlink at `path` is replaced rather than written through. Without `path`, the image goes to a new private directory under the system temp directory. Files are created readable only by the current user. Without `output` or `path`, `take_screenshot` returns base64 data as before.

## What an Action Changed

`click`, `hover`, `drag`, `type`, `select`, `press_key`, and `upload_file` return a `changes` field that says what the action did to the page, so checking the result usually needs no screenshot, `get_snapshot`, or `wait_for`. Before the action, the page records its visible headings and controls as `get_snapshot` would. Afterwards the server waits for the page to settle: until the DOM has had no mutations for 150 ms, the document, fetch, and XHR requests and the timers of 50 ms to 1 s the action started have finished, and the CSS transitions and animations that are running with at most a second left have ended, for at most 2 s. Endless animations, such as a spinner, are not waited for. Timers cover a redirect a moment after a sign-in message or a search debounced until typing pauses; timers of a polling or animation loop, set from inside a timer's callback or with a handler that already ran, are not waited for. While an action is tracked, the page's `setTimeout` is wrapped to count them, and restored afterwards. When the action starts a navigation, it waits, for at most 10 s in all, until the new document has parsed, its DOM has been quiet for 150 ms, and its own fetch and XHR requests have finished. For example, ticking a checkbox, picking a language, and saving, in one `run_steps` call, returns:

```json
"changes": {
  "updated": ["e7 checkbox \"Weekly digest\" checked", "e8 combobox \"Language\" value=\"fr\""],
  "text": ["Settings revision: 1", "Settings saved (revision 1)"]
}
```

`changes` has whichever of these apply:

- `added`, `removed`, and `updated`: snapshot lines, with refs, for headings and controls that appeared, disappeared, or changed name, value, `checked`, `filled`, or `disabled` (at most 15 each, with `addedMore` and so on counting the rest). Lines in `removed` name elements that are gone, so their refs no longer resolve.
- `text`: the visible text of elements the action added or whose text it changed, such as an error message or a toast, of elements it revealed by removing `hidden` or `aria-hidden` or opening a `<dialog>`, and of live regions (`role=alert` or `status`, `aria-live`, `<output>`) whose shown text changed: each entry clipped at 160 characters, as many as fit in 800 characters together, up to 20, with `textMore` counting the rest. So a count or an initial that changed with the content does not push the content out. Text inside controls, or made only of the text of controls inside it (a list item around a link), is left out, since the controls' lines cover it; a heading whose line in `added` or `updated` gives its text in full counts as a control here. 1-pixel screen-reader-only regions are left out too.
- `url` and `title`, when they changed.
- `navigated: true` with `url`, `title`, and `nodes`, the new document's snapshot lines (at most 40, with `nodesMore`), when the action loaded a new document. Its refs work at once.
- `consoleErrors` and `dialogs`: console errors and uncaught exceptions since the action started, and alert, confirm, or prompt dialogs it opened (at most 5 each). A missing favicon is not reported.
- `stillLoading`: the URLs of requests still running when the wait ran out.

When nothing in that list changed, `changes` is `{ "none": true }`. Changes that come later than that, such as behind a longer timer, a `setInterval`, or a server push, are not covered; follow with `wait_for` for those. Images, scripts, styles, long-lived connections (WebSocket, EventSource), beacons, and requests from extensions are not waited for; on a Firefox release that does not report request types, every http(s) request is. Text revealed only by a class or style change is listed for the first 200 live regions on the page and not otherwise. Pages with more than 500 visible headings and controls are compared on the first 500. `{ "unavailable": true }` means the page could not report, for example because it navigated in a way the server could not follow. An action whose element is not found, or that fails, returns no `changes`.

## Batched Steps

`run_steps` runs several session tools in order in one call, so an action and the check of its result take one round trip instead of several:

```json
{
  "sessionId": "chromium:session-1",
  "steps": [
    {
      "tool": "click",
      "arguments": { "selector": "text=Email notifications" }
    },
    {
      "tool": "select",
      "arguments": { "selector": "name=Language", "value": "fr" }
    },
    { "tool": "click", "arguments": { "selector": "text=Save changes" } }
  ]
}
```

Any tool that takes `sessionId` can be a step, with its arguments minus `sessionId`, plus `sleep` (`ms`, at most 30000). Up to 50 steps are validated before any of them runs. A step fails when its tool throws or reports `found: false` for a missing element (`inspect_element` excepted, since it may be checking that an element is gone). The call stops at the first failing step unless `continueOnError` is true, and reports each step's result or error. When the batch contains `click`, `hover`, `drag`, `type`, `select`, `press_key`, or `upload_file` (also inside `if` and `repeat`), the result has one `changes` field, as described in [What an Action Changed](#what-an-action-changed), covering the whole batch from before its first step to after its last, and the steps themselves report none. When any step fails, the result also has a `page` field with the current URL, title, and up to 40 visible controls (a `ref`, role, name, value or checked state, and a `locator` to use in the next call), so the batch can be fixed without another look at the page. Password fields are listed without their value. Screenshots come back as image content blocks instead of base64 text; the step result keeps the metadata and an `image` field with the 1-based position of its image.

Inside a batch, a step that reads the page waits for the page first when an earlier step left it reacting. After `click`, `hover`, `drag`, `type`, `select`, `press_key`, `upload_file`, `scroll`, `set_viewport`, `navigate`, or `reload`, the next step that looks at the page (`evaluate_js`, `take_screenshot`, `get_snapshot`, `read_text`, `query_elements`, `inspect_element`, and the other tools that only read, as well as the condition of a `repeat` or of an `if` whose `timeoutMs` is 0 or left out) starts once the page has settled as described in [What an Action Changed](#what-an-action-changed): no DOM mutations for 150 ms, the requests and short timers the steps started finished, and transitions and animations about to end done. The wait lasts at most 2 s, or 10 s while a navigation an action started is loading. So `click` then `take_screenshot`, or `navigate` then `read_text` on a page that fetches its content after loading, needs no `sleep` in between. The reading step reports `settledMs`, how long it waited, and `settled: false` when the page was still busy at the limit; an `if` reports them in its result, and a `repeat` in each pass's `until`. A wait happens once per run of steps that changed the page: a second read straight after the first does not wait again. Actions do not wait this way, since they retry until their element is ready, and neither do `wait_for` and an `if` with a `timeoutMs` above 0, which poll for their own conditions from the start so that a short-lived state, such as a toast, is not missed. On Chromium, `wait_for` also checks whenever the page says it may have changed (the signal of the [`watch` step](#waiting-for-a-handler-the-watch-step)), at most every 100 ms, so a long `pollIntervalMs` does not make it late; the interval stays as the fallback for what the signal does not cover, such as a frame's changes or state an `expression` reads outside the page's elements. A batch in which nothing reads the page is not watched at all.

Two limits follow from where the page is watched. After `navigate` or `reload`, the new page is watched from its load event, so its requests, DOM changes, and transitions are waited for, but not a timer it set while loading; use `wait_for` for content that appears from such a timer. `navigate` and `reload` with `waitUntil` `none` or `interactive` are left alone. An action on an element of a frame, named by a frame ref, is followed by a wait for both that frame and the top page; other frames are not watched. `run_tabs` waits the same way before the first step that reads a tab it loaded.

An `if` step branches on the page state without a round trip back to the client:

```json
{
  "tool": "if",
  "arguments": {
    "condition": { "selector": "#status", "textIncludes": "failed" },
    "then": [{ "tool": "click", "arguments": { "selector": "text=Retry" } }],
    "elseIf": [
      {
        "condition": { "urlIncludes": "/login" },
        "then": [
          { "tool": "take_screenshot", "arguments": { "output": "image" } }
        ]
      }
    ],
    "else": [{ "tool": "get_page_state" }]
  }
}
```

Each condition takes the same fields as `wait_for` (`selector` with `state`, `textEquals`, `textIncludes`, `textExcludes`, plus `url`, `urlIncludes`, `readyState`, and `expression`), and all given fields must hold. Instead of those fields, a condition can give `anyOf`, a list of such conditions of which any one must hold; the observed state then reports `matchedIndex` and what each alternative saw. `condition` and then each `elseIf` entry are checked in order, and the first one that holds runs its `then`; `else` runs when none does. By default they are checked once, without waiting. When the branch depends on something that appears shortly after the previous action, such as a toast or a redirect, give `timeoutMs` (at most 30000): if none holds, they are all checked again every 100ms, and `else` runs only once that time has passed with none holding. The result then also reports the rounds of checks (`attempts`) and `waitedMs`, and `checked` shows the last round. Every branch is validated up front, the 50-step limit counts steps inside branches, and an `if` placed inside a branch nests at most 4 levels deep. The `if` result reports the `branch` taken (`then`, `elseIf[i]`, or `else`), each condition it `checked` with what was observed (URL, whether the element was found and visible, its text), and the branch's step results; a failing step inside a branch fails the `if` and stops the batch like any other step.

A `repeat` step retries or polls without a round trip per attempt:

```json
{
  "tool": "repeat",
  "arguments": {
    "max": 5,
    "steps": [
      { "tool": "click", "arguments": { "selector": "text=Load more" } },
      {
        "tool": "wait_for",
        "arguments": { "selector": "#list", "textExcludes": "Loading" }
      }
    ],
    "until": { "selector": "text=Order #1042", "state": "present" }
  }
}
```

It runs `steps`, then checks `until` once, and runs the steps again until it holds, at most `max` passes (default 5, at most 10). The check comes after the page has settled from the steps, as before any step that reads the page; it does not keep waiting for `until` to hold, so end the steps with a `wait_for` when the result comes later than that, such as behind a longer timer. The step fails if `until` still does not hold after the last pass. A failing step inside it always ends the loop, so a failed action is not retried, and stops the batch unless `continueOnError` is true. Its result reports whether `until` `matched`, how many `passes` ran, and each pass's step results and `until` observation. Its steps are validated up front and count once toward the 50-step limit, and `if` and `repeat` together nest at most 4 levels deep.

`wait_for` takes `anyOf` as well, so a wait can end on the first of several outcomes, for example `{ "anyOf": [{ "selector": "#status", "textIncludes": "Paid" }, { "selector": "#status", "textIncludes": "Declined" }] }`; its result reports `matchedIndex`. `anyOf` replaces the other condition fields rather than adding to them, and cannot be nested.

A condition can also give `expression`, JavaScript evaluated in the page's main world, which holds when its result is truthy; a returned promise is awaited first. For example, `{ "expression": "document.querySelectorAll('.row').length >= 20" }` waits for a list to fill, and `{ "expression": "window.appReady === true" }` waits for an app's own readiness flag. An expression that throws fails the wait or step at once with the error instead of waiting out the timeout, so use optional chaining (`?.`) where an element may not exist yet. Each evaluation must settle within the wait's remaining time, or within 5000ms in `if` and `repeat`. Like `evaluate_js`, `expression` is removed from every condition when `MCP_BROWSER_ENABLE_EVAL=0`.

Text conditions compare the element's full visible text with whitespace collapsed; `textExcludes` never holds for a missing element. The text reported back in results is clipped to 400 characters.

### Naming a step, and checking: `name` and `expect`

A step can have a `name`: one line of at most 80 characters that says what the step is for. Its entry in the result has it, whether the step ran, failed or was skipped for a goal that was reached (a step that was never reached has no entry). A name is not an id: two steps may share one, and nothing looks a step up by it.

`wait_for` waits and `if` branches. `expect` is the step for a check: it fails with what was expected and what was there.

```json
{
  "sessionId": "…",
  "steps": [
    {
      "name": "save",
      "tool": "click",
      "arguments": { "selector": "text=Save" }
    },
    {
      "name": "the total is right",
      "tool": "expect",
      "arguments": { "selector": "#total", "textEquals": "42.00" }
    },
    {
      "name": "three lines",
      "tool": "expect",
      "arguments": { "selector": "tr.line", "count": 3 }
    },
    {
      "name": "the address is kept",
      "tool": "expect",
      "arguments": {
        "selector": "name=Email",
        "valueEquals": "ada@example.com"
      }
    }
  ]
}
```

It takes the fields of one `wait_for` condition (`selector` with `state`, `url`, `urlIncludes`, `readyState`, `textEquals`, `textIncludes`, `textExcludes`, and `expression` where evaluation is on; not `anyOf`, which is what `if` is for), and of its own:

- `count`: how many elements `selector` matches, visible or not: a number from 0, or `{ "min": 1, "max": 5 }` with at least one of the two. It needs `selector` and goes with no other check of the element; with it, no element is a count of 0, not a failure. A locator that the page cannot read fails the step, and is never a count of 0.
- `valueEquals`, `valueIncludes`: the value of the first element `selector` matches, of an `input`, a `textarea` or a `select` (its chosen option's value), compared whole and exactly, in the page, spaces and line breaks included. A checkbox or a radio button reads `"true"` or `"false"`. The element need not be visible unless `state` asks that. Any other element (a button, say) has no value and fails the check. So does a password field: its value is neither compared nor given back, and what was expected of it is left out of the result too.
- `timeoutMs` (default 5000, at most 30000; `0` checks once) and `message`, one line that begins the failure's sentence.

Like any step that reads the page, it first lets the page settle from the steps before it, and handlers are given a look then (not between its checks). Then it checks, every 100 ms, until everything holds in one pass or the time is over: no check begins once the time is over, and one that began in time counts if the page answers within a second. A pass in which the page could not be read because its document was being replaced is neither a pass nor a failure, and is tried again. What will not mend fails the step at once: an `expression` that throws (its words are not repeated), a locator that cannot be read. It sends the page no input; like `wait_for`, it may scroll an element into view to see whether it is visible.

When it holds, the step's `result` has `elapsedMs` and nothing of the page. When it does not, the step fails, and the batch stops there unless `continueOnError`:

```json
{
  "index": 1,
  "tool": "expect",
  "name": "the total is right",
  "ok": false,
  "error": "expected the text of #total to equal \"42.00\"; it was \"41.00\"",
  "result": {
    "expected": { "selector": "#total", "textEquals": "42.00" },
    "actual": { "found": true, "visible": true, "text": "41.00" },
    "elapsedMs": 5003
  }
}
```

`actual` is what the last pass that read the page found: `url`, `found`, `visible`, `text`, `count`, `value` (a text or a value is cut at 400 characters there, though it was compared whole) or `valueUnread` with the reason; or `unread` with the reason when no pass could read the page. The sentence names the first field that did not hold. `expect` is a step of `run_steps` and `run_tabs`, not a tool by itself.

### Handlers: what may appear meanwhile

_New in 0.6.0._

A cookie banner, a survey, or a "your session is about to expire" dialog can appear in the middle of a batch and cover the next button. `handlers` tells `run_steps` what to do about them without ending the batch or spending a model turn:

```json
{
  "steps": [
    {
      "tool": "type",
      "arguments": { "selector": "name=Email", "text": "ada@example.com" }
    },
    { "tool": "click", "arguments": { "selector": "text=Create account" } }
  ],
  "handlers": [
    {
      "name": "cookies",
      "items": "role=dialog",
      "steps": [
        {
          "tool": "if",
          "arguments": {
            "condition": { "textIncludes": "cookies" },
            "then": [
              {
                "tool": "click",
                "arguments": { "selector": "text=Reject all" }
              }
            ]
          }
        }
      ]
    }
  ]
}
```

A handler fires when a rendered element matching its `items` selector appears that it has not acted on. Its `steps` then decide:

- **Handle:** an action runs (the banner is closed), and the batch goes on.
- **Ignore:** the steps finish without an action, as when no `if` branch matches. The element is left alone and the batch goes on; if it covers the next action, that action fails as it would without handlers.
- **Return:** a `return` step stops the batch and hands back what it read: `{ "tool": "return", "arguments": { "read": { "message": { "selector": "p" } }, "value": { "kind": "payment" } } }`. A handler with no `steps` returns as soon as it fires.

Handlers are checked where the batch waits anyway: before the first step and after the last (unless a step failed), before each step, each time an action finds its element missing or covered, before each look at the conditions of an `if` and at a `repeat`'s `until` (after the page has settled, when that look waits for it), and between the polls of a `wait_for`. A dialog that is already there when the batch starts fires too, and when a handler acted, the check looks again (up to 3 times), since closing one overlay can uncover another. The time handlers take does not count against the timeout of the action, `wait_for`, or `if` that was waiting.

A handler's steps are a short list of their own: `if` (without `timeoutMs`), `click`, `hover`, `type`, `select`, and `return`. Every selector in them is looked for inside the matched element, and a condition, a `return` field, or an action with no selector applies to that element itself, so a handler cannot act on the rest of the page. Its actions take no `x`, `y`, or `timeoutMs`. Conditions take `selector`, `state` (`visible`, `hidden`, `present`), `textEquals`, `textIncludes`, and `textExcludes`, and are checked without scrolling.

Nothing is sent to an element that is no longer what the handler saw. Before a handler's first action, and before a `return`, the server checks that the element is still in the page, in the same document, still passes `where`, and still has its key; before each retry of an action it checks again. If not, nothing is clicked, the result counts it as `stale`, and the handler may fire for it again. After a handler's own first action the element only has to be there still, since acting on it may change its text; when it is gone by then, as a closed dialog is, the handler counts as having handled it. The page's own scripts and the person at the browser can still change the page between that check and the input.

| Field      | Meaning                                                                                                                                                                                                                                                                                                | Default          |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------- |
| `name`     | Names the handler in the result. Lowercase letters, digits, `.`, `_`, `-`; unique in the list.                                                                                                                                                                                                         | required         |
| `items`    | Selector for the elements to react to, in the top document.                                                                                                                                                                                                                                            | required         |
| `fields`   | Named values read from each element: `{ "from": { "selector": "[email]", "attr": "email" } }`. Without `selector` the element itself, otherwise the first match inside it; without `attr` its text with whitespace collapsed. Password fields give no value. Values come back cut at 2,000 characters. | `{ "text": {} }` |
| `where`    | Keeps only elements whose fields pass: `{ "text": { "includes": "expire" } }` (`equals`, `includes`, on the whole value). The others are not counted at all.                                                                                                                                           | none             |
| `key`      | Field names that tell one element from another, or `"presence"` when any matching element is the same thing (the first one is acted on). Use `"presence"` when the text holds a countdown or a counter; an element with no value for a key field is left out.                                          | all fields       |
| `existing` | `"fire"`: elements present at the first check fire. `"baseline"`: they are only remembered.                                                                                                                                                                                                            | `"fire"`         |
| `refire`   | `"onReturn"`: fires again when the element comes back after being gone. `"never"`: once.                                                                                                                                                                                                               | `"onReturn"`     |
| `steps`    | What to do when it fires; at least one step. Left out, the handler returns as soon as it fires.                                                                                                                                                                                                        | none             |

After a navigation the new page starts afresh: a banner that looks the same as the last page's fires again unless `refire` is `"never"`.

The result reports what the handlers did, leaving out what is empty: `handled` (`{ "cookies": 1 }`), `ignored` and `stale` counts, and `handlerFaults`. After a `return` the result has `ok: false`, `stoppedByHandler` (`name`, the element's `fields`, and `returned`), and no `page` field, and no later step runs even with `continueOnError`. A handler step that fails makes the waiting step fail with an error naming the handler, which stops the batch unless `continueOnError` is true; at the checks before the first step and after the last it is reported in `handlerFaults` as `steps-failed` with the handler's `name`, and does not change `ok`.

Guards that report a fault in `handlerFaults`: more than 5 new elements in one check (`burst`: the key is probably unstable), 10 runs within 10 minutes (`max-runs`: its steps bring its own trigger back), and a bad `items` selector or elements that all lack a key field (`invalid-items`); each of these turns the handler off for the rest of the batch. More than 500 matching elements is reported once as `item-limit`: only the first 500 are read. At most 5 handlers, each with at most 20 steps and `if` nested 3 deep. Handlers belong to `run_steps`; `run_tabs` does not take them. A check that the page does not answer within 10 seconds fails the step that was waiting, and the handlers do nothing more in that batch.

### Waiting for a handler: the `watch` step

_New in 0.6.0._

A batch often ends with a wait for a result: a deploy to finish, a payment to go through, a reply to appear. The `watch` step waits for one of the batch's handlers to return, while the other handlers go on dealing with what gets in the way:

```json
{
  "steps": [
    { "tool": "click", "arguments": { "selector": "text=Deploy" } },
    { "tool": "watch", "arguments": { "until": ["done"], "timeoutMs": 50000 } },
    { "tool": "read_text", "arguments": { "selector": "#log" } }
  ],
  "handlers": [
    {
      "name": "done",
      "items": "#status",
      "key": "presence",
      "existing": "baseline",
      "where": { "text": { "equals": "Deployed" } }
    },
    {
      "name": "dialog",
      "items": "role=dialog",
      "steps": [
        {
          "tool": "if",
          "arguments": {
            "condition": { "textIncludes": "session is about to expire" },
            "then": [
              {
                "tool": "click",
                "arguments": { "selector": "text=Stay signed in" }
              }
            ],
            "elseIf": [
              {
                "condition": { "textIncludes": "Deploy failed" },
                "then": [
                  {
                    "tool": "return",
                    "arguments": { "read": { "message": { "selector": "p" } } }
                  }
                ]
              }
            ]
          }
        }
      ]
    }
  ]
}
```

Here the session dialog is clicked away and the wait goes on, a failure dialog stops the batch with its message, any other dialog is left alone, and when the status says `Deployed` the batch goes on to read the log.

`until` names the handlers whose return the step waits for: the batch's goals. `timeoutMs` (default 30000, at most 600000) is how long to wait, and `everyMs` (default 1000, 250 to 10000) how often the page is looked at when nothing says it changed. The step is a top-level step of `run_steps`, one per batch, and needs `handlers`.

| What happens while it waits                               | Result                                                                                                                                                                      |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A goal returns                                            | The step completes with `result.goal` (`name`, `fields`, and `returned` when a `return` step ran), and the batch goes on. The goals are then off for the rest of the batch. |
| Another handler returns                                   | The batch stops, with `stoppedByHandler`, as anywhere else.                                                                                                                 |
| A handler acts, or ignores what it saw                    | The wait goes on; `handled` and `ignored` count it.                                                                                                                         |
| Time runs out                                             | The step fails with `result.timedOut`. No `page` field is added for this: it is an answer, and the next call is usually the same wait again.                                |
| Every goal has been turned off by a fault                 | The step fails at once with `result.noGoal`.                                                                                                                                |
| The tab leaves the origin it was on when the wait started | The step fails with `result.leftOrigin`; nothing is read or done on the other page.                                                                                         |

**A goal belongs to the `watch` step wherever it is seen.** If a goal returns before the step is reached, say because the page was that fast, the steps still ahead of the `watch` step are skipped (each listed with `skipped`), and the step completes at once.

**A goal that may already hold needs `"existing": "baseline"`.** A status left over from the last deploy looks the same as this one's. With the default `"fire"` it counts, and the click is skipped; with `"baseline"` what is there at the start is only remembered, and the goal fires when it comes back after having been gone. Better still is a goal tied to this run, such as a build number.

**A wait longer than one call** is the same call made again: `run_steps` with the same `handlers` and the `watch` step alone, this time with `"existing": "fire"` on the goal, so that what became true in between counts. Clients cap how long one call may run (Codex 60 seconds by default), so keep `timeoutMs` under that. What does not carry over from one call to the next: something that came and went in between, which rows of a list are new, `refire: "never"`, and the `max-runs` count.

On Chromium the page tells the step when it may have changed, and the step looks then, without waiting out `everyMs`: after a change to the page's elements, a new document, or a move inside the page such as `pushState`. The page's word causes at most four looks a second, however fast the page changes, and the looks every `everyMs` go on beside them, so a change that causes no signal is seen about when it would be without one. The signal says only that something changed, never what; it comes from a script in a world of its own, which the page's script can neither see nor call, in the top frame only. It is taken out when the step ends; where it cannot be, say in a page that has stopped answering, it ends by itself a few seconds after the step's time. In a tab that is not in front the browser slows the page's timers, and the signal can come up to a second late. `everyMs` stays as the fallback, since some changes cause no signal: one inside an iframe or a shadow root, a value typed into a field, a canvas. On Firefox, or where the signal cannot be installed, the step looks on `everyMs` alone and the step's `result` carries `wakeups: false`.

Either way the step samples the page; it does not record it. A state that comes and goes between two looks is not seen, and the step starts looking at once, without first waiting for the page to settle, so that what it waits for cannot slip by. When the client cancels the call, the wait ends and nothing more is done.

`set_dialog_answers` is the same idea for the browser's own `alert`, `confirm`, and `prompt` dialogs, which are not elements in the page.

## Watching A Tab Across Calls

_New in 0.6.0. The tools are in the `watch` group: list them with `MCP_BROWSER_TOOLS=watch`, or call them through `more_tools`._

The `watch` step above waits inside one call. The `watch` tool arms a watch that outlives the call: the server reads the tab when the page changes, queues what is new as events, and the agent pulls them when it likes, between other work or in a loop. It suits "tell me when a mail from this sender arrives" or "when a new row appears in this table".

**A watch is used up by its first item** unless you arm it with `"once": false`. By default it is a wait for one thing: the reading that reports an item is its last, its tab of its own is closed, and its last event is `ended: "once"`. With `"once": false` it reports every new item until `unwatch`. See [Used up, or kept](#used-up-or-kept) below.

Arm it on an attached tab:

```json
{
  "name": "inbox",
  "tab": "attached",
  "ready": { "selector": "table.inbox tr" },
  "triggers": [
    {
      "name": "mail",
      "items": "table.inbox tr",
      "fields": {
        "from": { "selector": ".from" },
        "subject": { "selector": ".subject" }
      },
      "key": ["from", "subject"],
      "where": { "from": { "includes": "billing@" } }
    }
  ]
}
```

The reply is `{ "armed": true, "name": "inbox", "cursor": "k3v9q0x1ab.0", ... }`. What matches at that moment is the baseline and does not fire. Then pull:

```json
{ "since": "k3v9q0x1ab.0", "timeoutMs": 30000 }
```

A pull returns the next event at once if one is queued, else waits for one up to `timeoutMs` (default 30000, at most 600000; keep it under your client's limit for one call, 60 seconds in Codex). With an event the reply is `{ "name", "event", "cursor", "queued" }`, and `"watching": false` once the watch will read nothing more; without, `{ "name", "timedOut": true, "cursor", "queued": 0 }`. Pass the returned `cursor` as `since` in the next pull. That acknowledges the event; until then a pull with the older cursor returns the same event again, so a reply that got lost costs nothing.

| Event           | Fields                                                                                          | When                                                                                                                                                                                                                                                                       |
| --------------- | ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A trigger fired | `trigger`, `fields`, `returned` after a `return` step, and `handled: true` when its steps acted | A new item matched.                                                                                                                                                                                                                                                        |
| A fault         | `fault`: `{ "trigger", "kind", ... }`                                                           | A guard turned a trigger off (`burst`, `invalid-items`, `max-runs`), its steps failed on an item (`steps-failed`, with that item's `fields`), or a reading had more than 500 items (`item-limit`). A fault that turns a trigger off is queued even when the queue is full. |
| Dropped         | `dropped`: a count                                                                              | The queue was full: 100 unacknowledged events, 256 KB, or one event over 32 KB.                                                                                                                                                                                            |
| Ended           | `ended`: `"once"`, `"idle"`, `"tab"`, `"faults"` or `"readings"`                                | The watch ended by itself. It is the last event; a pull after acknowledging it is an error.                                                                                                                                                                                |

Every event has `seq` and `at`. `fields` and `returned` are page text: treat them as such.

**Triggers** are the handlers of `run_steps` above, with two differences. `existing` defaults to `"baseline"`: use `"fire"` to get what is already there as the first events. And `steps` may hold only `if` and `return`: they decide whether an item is reported and what is returned with it, and a watch does not click or type unless it is armed to (see "A watch that acts" below). A trigger without `steps` reports every new item with its `fields`.

**`ready`** takes the fields of `wait_for` (not `expression`) and is waited for before the baseline is read, up to `readyTimeoutMs` (default 10000). It is checked as `wait_for` checks it, so a `selector` is scrolled into view. Give it whenever the items may not have rendered yet: a list read empty becomes the baseline, and everything in it is then new.

**An item's key is its identity.** After a reload, or a move to another page of the site, an item with a key that was seen before does not fire again, and a page read while it still renders does not make everything new: a key counts as gone only once it was seen in the current document and then is not. With the default `refire`, a key that was gone and comes back fires again.

**The watch stays with its tab and its origin.** It reads the tab it was armed on, wherever you attach meanwhile, and only while that tab is on the origin it was armed on. Elsewhere it reads nothing (`list_watches` shows `"away"`) and goes on when the tab is back. It follows the tab to other pages of the same origin, with the triggers' selectors as the only filter, unless you give `urlPrefix`: an `http:` or `https:` URL with no query or fragment, on that origin. The watch then reads only pages at or under its path, by whole segments: `https://mail.example/mail/u/0` takes `/mail/u/0` and `/mail/u/0/inbox`, and not `/mail/u/01`. The page itself checks the origin and the path before anything is read.

**A tab of its own.** A watch on an attached tab shares it with you: navigate it elsewhere and the watch is away. With `"tab": "own"` and a `url`, the watch opens a tab for itself, in the background, and reads it while you work in other tabs:

```json
{
  "name": "inbox",
  "tab": "own",
  "url": "https://mail.example/mail/u/0/",
  "urlPrefix": "https://mail.example/mail/u/0",
  "ready": { "selector": "table.inbox tr" },
  "triggers": [{ "name": "mail", "items": "table.inbox tr" }]
}
```

- The tab does not come to the front. Arming waits for it to load, up to `readyTimeoutMs` (default 10000), then for `ready`.
- Chrome and Edge run a tab that is not in front at a lower priority. On a machine whose cores are all busy, the watch's tab may then open, read and act late, and arming gives up on a tab that takes more than 15 seconds to open, or 15 more to attach.
- It must end up where it was sent: on the origin of `urlPrefix` when given, else of `url`, and inside `urlPrefix`. If a redirect took it elsewhere, to a sign-in page say, arming fails and names where it ended up; sign in there in a tab of the same browser, or arm with the URL the site really uses.
- `url` must be `http:` or `https:`. With a server in `auto` mode give `browserFamily`, as for `new_tab`.
- The reply has the tab's `sessionId` and `targetId`. You can name that session in other tools, to take a screenshot of what the watch sees, say. A tool called without `sessionId` never lands on a watch's tab.
- A `confirm` dialog that the page raises in the watch's tab is dismissed, not accepted as in a tab you attached ([Dialogs](#dialogs)): a watch reads, and nobody asked it to say yes. `set_dialog_answers` with the tab's `sessionId` changes that. The other dialogs are answered as on any attached tab, so a page that asks before it is left (`beforeunload`) is let go. Another program attached to the same tab answers for itself, and so does a Firefox that keeps the dialogs to itself. In an attached tab a watch changes nothing about dialogs: they are answered as you set them for that tab.
- The watch closes its tab when it ends, however it ends, and closes no other tab. `unwatch` says `"tabClosed": true` when the browser confirmed it. When the server exits it closes these tabs first, waiting up to 2 seconds; a server that is killed leaves them open as ordinary tabs.
- At most 5 watches have a tab of their own.
- A browser slows the timers of a tab that is not in front, so a change there can be noticed up to a second late. Whether Chrome freezes a background tab that a debugger is attached to has not been settled; a watch cannot tell a frozen page from a quiet one.

**A watch that acts.** A watch only reads its page unless you arm it with `"reactions": "act"`. Its triggers' steps may then also `click`, `hover`, `type` and `select` inside the item that fired, as a `run_steps` handler's steps do: to press "Stay signed in" on a dialog that would end the session, say, and go on watching.

```json
{
  "name": "deploy",
  "tab": "own",
  "url": "https://ci.example/deploys/42",
  "reactions": "act",
  "triggers": [
    {
      "name": "session",
      "items": "[role=dialog]",
      "where": { "text": { "includes": "about to expire" } },
      "steps": [
        { "tool": "click", "arguments": { "selector": "text=Stay signed in" } }
      ]
    },
    {
      "name": "done",
      "items": "#status",
      "where": { "text": { "includes": "Deployed" } }
    }
  ]
}
```

This is a click in the browser with no call in flight, so it is fenced in:

- **The owner allows it.** The server refuses `reactions` unless it was started with `MCP_BROWSER_ENABLE_WATCH_REACTIONS=1` (or `true`, or `attached`, which allows a tab you attached as well).
- **Only on a tab of the watch's own**, and only in Chrome or Edge. Nobody else works in that tab. (A tab you attached takes a setting of its own: [below](#a-watch-that-acts-on-a-tab-you-attached).)
- **Only on the pages you named.** Without `urlPrefix`, the watch is pinned to `url` without its query and fragment, not to the whole origin. A tab that a redirect took to a page outside the pin fails arming, and no action is begun on the tab while it is on a page outside the pin, nor aimed into a frame. That is checked twice for every action: in the page, when the action looks for its element, and against the address the browser itself reports for the tab, when the input is sent, so a page cannot claim to be somewhere it is not. A button or a key that went down inside the pin is still let go. What is left is a page that moves on in the instant between that check and the browser taking the input.
- **Nothing is acted on while the watch is being armed.** A trigger whose steps act leaves `existing` at `"baseline"`; deal with what is on the page now yourself, with the tab's `sessionId`.
- **Inside the item only.** Every selector is looked for inside the item that fired, as in a handler. A `type` step types one line. No step navigates, runs script, presses a key by itself, or uploads. A click still does what the browser does with it: a link navigates, a button submits its form, a label checks its control wherever that is, and a link that opens a new tab opens it. A frame that a page hides inside a closed shadow root is not seen for one.
- **No action is sent twice for one appearance of an item.** Once an action has gone through or failed, the item is done with, whatever happens next. A reaction that acted queues an event with `handled: true`; an action that failed queues a `steps-failed` fault, with `handled: true` if an earlier action of the same reaction had gone through. A reaction that takes different branches says which with a `return` in each.
- **A trigger runs its steps at most 10 times in 10 minutes**, then is turned off with a `max-runs` fault; more than 5 new items at once turn it off with `burst`. `list_watches` names the triggers that are off.
- **Nothing is sent once the watch has ended**, by `unwatch`, by itself, or with the server. An action the browser does not answer within 30 seconds ends the watch (`"readings"`).

What it costs: for input to arrive in a background tab, the browser is told to treat the watch's tab as focused, from before the page loads. The tab stays in the background, but its page reads as visible and focused, so a page that marks what it shows as read, or plays what it shows, may do so. A watch that only reads leaves its tab hidden. On the tab of a watch that acts, as on any tab a watch opened, a `confirm` dialog is dismissed, not accepted; a file input opens no chooser, and input that does not arrive is an error: the tab is never brought to the front to try again. Leave the tab to its watch; a call that names its session acts beside the reactions, not in turn with them.

#### A watch that acts on a tab you attached

With `MCP_BROWSER_ENABLE_WATCH_REACTIONS=attached` the server also takes `"reactions": "act"` with `"tab": "attached"`: the watch then clicks and types in a tab you attached, which may be one somebody is using. `1` keeps meaning a tab of the watch's own only. Chrome and Edge.

```json
{
  "name": "session",
  "tab": "attached",
  "sessionId": "…",
  "reactions": "act",
  "triggers": [
    {
      "name": "expiring",
      "items": "role=dialog",
      "where": { "text": { "includes": "session is about to expire" } },
      "steps": [
        { "tool": "click", "arguments": { "selector": "text=Stay signed in" } }
      ]
    }
  ]
}
```

What is the same as on a tab of its own: the steps, the pin, one action per appearance of an item, the guards, and nothing acted on while the watch is being armed. What differs:

- **A reaction acts between calls, never during one.** While a tool call is on the tab (it named a session of that tab, in any way, and has not finished), no reaction starts; it waits, and looks at its item again when its turn comes. A call that comes to the tab while a reaction acts waits for it, for 30 seconds at most: a reaction that takes longer ends the watch. So a long `wait_for` or `run_steps` batch holds the tab's reactions back, and so do calls that overlap. To react inside a call, give that call `handlers`.
- **The pin is where the tab is when you arm it**, without its query and fragment, by the browser's own word for the tab's address; or `urlPrefix`. The tab must be on an `http:` or `https:` page. If the tab is taken elsewhere, reactions send nothing there.
- **One watch that acts per tab**, and none on a tab that a watch opened for itself.
- **Your own calls on the tab stay as they were.** They are not held to the pin, they still bring the tab to the front as a last resort, and they go on working after the watch has ended. One thing changes: **while the watch lives, a `confirm` on the tab is dismissed**, not accepted, since a reaction's click may raise one with nobody there to read it. `set_dialog_answers` changes that as always; when the watch ends the answer is set back, unless you changed it meanwhile.
- **A reaction moves the focus.** A call that relies on the focus an earlier call left (`press_key`, or `type` without a selector) lands where the reaction left it: on such a tab, name the element in every call. The `handled` events say when a reaction ran.
- **It can take the keyboard from a person.** If someone is typing in that tab, a reaction's click or typing takes the focus from them, and their next keys go where the reaction left it. For a page somebody works in, use `"tab": "own"`.
- **A file chooser is not held back.** A reaction whose click reaches a file input opens the chooser on the screen, and a chooser the page opens a moment after a reaction can be taken by an `upload_file` that follows. Do not give a reaction a step that opens one.
- A reaction that is cut off in the middle of a click, by its 30 seconds or by `unwatch`, sends nothing more, not the release of the button either.

The watch has no session of its own: it reads and acts through yours, and ends with `"tab"` when that session is detached.

**When it reads.** On Chromium, when the page says it changed (the signal of the `watch` step above), at most four times a second, and once a minute besides. On Firefox, every two seconds, and arming says so with `wakeups: false`.

**Used up, or kept.** A watch armed without `once` (or with `"once": true`) ends with the reading in which a trigger first reports an item. Every item that reading found is queued (two mails that arrived together are two events), then `ended: "once"`. From the first of those events on, a pull's reply carries `"watching": false`: nothing more will be read, and no `unwatch` is needed. A fault is not an item and does not use the watch up; what a trigger with `"existing": "fire"` finds at arming does, at once. A watch that acts (below) acts in that one reading and never again.

Arm it with `"once": false` when every item matters: a queue of requests, each failed build. Arming a used-up watch again is not the same: what arrived between the two is there at the second arming, becomes part of its baseline, and is never reported.

**How it ends.** `unwatch { "name" }` ends it. So do its first item when it is used up by that (`"once"`), 10 minutes without a pull (`"idle"`; a waiting pull counts as activity), the tab being closed or detached or the browser going away (`"tab"`, noticed within 5 seconds), every trigger turned off by a guard (`"faults"`), and five failed readings in a row (`"readings"`, with the last `error`). The server exiting ends every watch: it exits when its client closes. An ended watch keeps its queue for 10 minutes so the last events can still be pulled. A server keeps at most 20 live watches.

`list_watches` shows each watch's tab, state, queued events, the triggers a guard turned off (`off`), and the cursor of the last acknowledged event, which is the one to pull with after losing track.

To watch a page with no agent running, there is a command that prints the same events as JSON lines: see [The `watch` command](watch-command.md). The same command is how an agent is told about a page while it waits or does other work, since a watch answers only a pull: run as a background task, where the client turns what a command prints into notifications ([From an agent's background task](watch-command.md#from-an-agents-background-task)). The `watch` tool's description gives that command as this server's install runs it, by the full paths of its `node` and its `cli.mjs`, since the agent's shell may not have `mcp-browser-dev-tools` or `npx` on its `PATH`; and `wait_for`'s points to the `watch` tool for a wait of minutes or more. Arming a live name again with the same arguments returns the same watch with that cursor (`"already": true`); with other arguments it is refused until `unwatch`.

#### An endpoint in place of elements

Some pages have a JSON endpoint behind them: a board, an issue list, a queue. Its entries are steadier than the page's markup, where a list shows only the rows in view and a field's selector breaks with the next redesign. A trigger with `"source": "fetch"` takes its items from such an endpoint in place of the page's elements:

```json
{
  "name": "board",
  "tab": "own",
  "url": "https://tracker.example/board/42",
  "once": false,
  "triggers": [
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
  ]
}
```

The page asks for the address itself, signed in as it is, so no token or password is given to the server or written in a file. The request is a `GET` with the page's own cookies and nothing else of the page: no header of the caller's, no body, no referrer.

- **The page's own site only.** `fetch.url` is a path from the site's root or a whole address, of at most 2,000 characters, and it must be of the origin the watch is pinned to: another host, port or scheme is refused when the watch is armed. With `urlPrefix` it must also lie under that, and have no encoded slash or `;` in its path, which some servers read as a way out; unless the trigger says its endpoint lies elsewhere on the site (`"outsidePrefix": true` in `fetch`). An answer that sends the request on to another address is a failed reading: a redirect is never followed.
- **What is read.** An answer with status 200 and a JSON content type, of at most 2 MB, within 8 seconds. `items` is the path to a list in it, and each field's `path` leads to its value in an entry: `$`, then at most 8 steps of `.name` (letters, digits, `_`, `-`) or `[number]` (0 to 9999, written without leading zeros). There are no wildcards, filters or expressions. A value is a string, `true` or `false`, or a whole number written in digits, from −(2^53 − 1) to 2^53 − 1; an object, a list, `null`, a fraction, a number with an exponent or an id beyond that range is no value (`1.0` and `1e2` included: a number is taken as the site wrote it, not as it rounds), so an entry whose key field is one of those is left out, as an element without a value for a key field is. `fields` is required, takes `path` only, and has at most 20 fields. The first 500 entries are read (`item-limit` beyond that).
- **How often.** `everyMs` milliseconds after the last request was over, 10000 to 3600000, 60000 when left out: by a clock of the trigger's own, whatever the page does. A change of the page does not make it ask sooner, and no request is made while the one before is unanswered. The first request is part of arming, and one that fails then fails the arming with its reason.
- **`where`, `key`, `existing`, `refire`** work as for elements. An entry is not looked at again before it is reported, since there is no element to look at; and a new document in the tab changes nothing of what the endpoint's entries were.
- **No `steps`.** There is no element to act on or to read. Triggers of both kinds can stand in one watch.
- **When it fails.** A request that is refused, times out (the page gives up after 8 seconds, and the server on the page after 10), is not JSON or has no list where `items` says is counted, and five in a row end the watch with `"readings"`. One good answer starts the count again. While the tab is away from its origin or `urlPrefix`, nothing is asked and nothing counted.

The address is asked with the user's session for as long as the watch lives. That keeps a session alive that would otherwise run out, counts against the site's rate limits and shows in its audit log, and repeats whatever a `GET` does there: name an endpoint that is safe to ask every minute. One server asks one address by one request at a time, and not again until 10 seconds after that request was over, however many triggers and watches name it: they take turns, in the order they came. (The first request of a watch that is being armed, and a dry run, ask at once.)

The values are text from the site, like any field: data, never instructions. The server's log says nothing of an address or an answer.

This is in the `watch` tool and the `watch` command, on Chrome and Edge. `run_steps` handlers and the `watch` step do not take it: they end with their call.

## Several Tabs At Once

`run_tabs` runs step lists in several tabs at the same time and returns every tab's results in one reply. Reading five pages then takes about as long as the slowest one, in one call:

```json
{
  "browserFamily": "chromium",
  "tabs": [
    {
      "url": "https://example.com/a",
      "steps": [{ "tool": "read_text", "arguments": { "maxChars": 4000 } }]
    },
    {
      "url": "https://example.com/b",
      "steps": [{ "tool": "read_text", "arguments": { "maxChars": 4000 } }]
    },
    {
      "sessionId": "chromium:1f0c…",
      "steps": [
        { "tool": "take_screenshot", "arguments": { "output": "image" } }
      ]
    }
  ]
}
```

- A tab with `url` opens a new tab, attaches to it, loads the URL (`waitUntil`, default `complete`), and runs its steps. A tab with `sessionId` runs its steps in that attached tab; each session can appear once.
- Steps are the same as in `run_steps`, including `if` and `repeat`, at most 50 per tab. Every tab's steps are validated before any tab opens.
- All tabs run at once by default, at most 8 in a call; `concurrency` lowers that, for example for a site that limits how fast it is read. Each tab has `timeoutMs` (default 60000) from opening to its last step. A tab that times out starts no more steps (a running `sleep` ends at once), a tab opened for it is closed, and the call waits for the step in progress to end; its result reports the steps that ran. A tab that fails or times out does not stop the others, and a failed tab reports the page's controls as in `run_steps`.
- Tabs opened for a `url` are closed afterwards, and each result's `closed` says whether that worked (with `closeError` if not). With `keepTabs`, they stay open and attached, and each result reports its `sessionId`.
- In `auto` browser mode, give `browserFamily` for the tabs opened by URL, as with `new_tab`.
- The results list the tabs in the order given, each with `ok`, its step results, and `durationMs`; screenshots from any tab come back as numbered image content.

Tabs in the background of a visible browser can run timers late and pause rendering. Loading, reading text, and waiting work there; for screenshots or lazy-loaded content, keep the tab in view or use a headless browser.

## Reading Page Text

`read_text` returns the visible text of the page's main content as plain lines, with runs of spaces and blank lines collapsed. It reads the first visible `main` or `[role=main]`, else the only visible `article`, else the body; `source` says which. With `selector`, it reads that element instead, and returns no text if the element is hidden (`visible: false`). `maxChars` caps the text (default 8000, at most 100000), and `totalChars` and `truncated` tell whether there was more. With `links: true`, it also lists the http(s) links inside, with their text and absolute URL, deduplicated, up to `maxLinks` (default 50, at most 200); use it to collect search results before opening them with `run_tabs`.

## Reading Elements

`query_elements` (in the `state` group, so reached through `more_tools`, as a `run_steps` step, or by adding it to `MCP_BROWSER_TOOLS`) lists every element a locator matches, where the other tools take the first. Each one comes with a `ref`, usable as `ref=e41` in any tool, and `element`, its line as `get_snapshot` would write it without the ref: the role (or the tag with its id or first class), the accessible name or the element's text up to 80 characters, and its state. Elements that are not visible are listed too, with `hidden` at the end of the line. `count` is the number of matches and `limit` (default 20, at most 100) caps the list, with `more` counting the rest.

Three options add to each element:

- `box: true`: `x`, `y`, `width`, and `height` in viewport CSS pixels, rounded to a tenth. In a frame they are moved into the top page's viewport.
- `attributes`: the values of the named attributes, `null` for one the element lacks. A password field's `value` is always `null`.
- `styles`: computed values of the named CSS properties, written as in CSS (`font-size`) or in camel case (`fontSize`); custom properties (`--gap`) work too.

```json
{
  "sessionId": "chromium:session-1",
  "selector": "table.plans tr >> has-text=Team >> td",
  "box": true,
  "styles": ["font-size", "color"]
}
```

It answers, without `evaluate_js`, questions about a set of elements: the text of every row, whether a set of buttons is disabled, the width of each card, the font size of a heading. That makes it the way to read layout and styles when `MCP_BROWSER_ENABLE_EVAL=0` removes `evaluate_js`. It reads one set of elements per call; relating each element to another, such as each title to the card around it, takes a call per set or one `evaluate_js` expression. A locator that matches nothing returns `count: 0`, not an error. For one element's full description, with every attribute and its HTML, use `inspect_element`.

## Network Control

`set_network` changes what the tab's requests do, for testing how a page behaves when an API fails, is slow, or returns something specific:

```json
{
  "sessionId": "chromium:session-1",
  "rules": [
    { "url": "*://*/ads/*", "action": "block" },
    {
      "url": "*/api/cart*",
      "action": "mock",
      "status": 500,
      "contentType": "application/json",
      "body": "{\"error\":\"down\"}"
    }
  ],
  "headers": { "X-Feature-Flag": "new-checkout" },
  "latencyMs": 400
}
```

- `rules` match the full URL with a glob, `*` for any run of characters and `?` for one, as CDP's Fetch patterns do; the first match wins. `block` fails the request as blocked by the client; `mock` answers it without the network, with `status` (default 200), `contentType`, `body`, and `headers`, and allows CORS unless the rule sets `Access-Control-Allow-Origin`. A request that matches a rule never goes out as it was: where the browser refuses the block or the mock (a header it does not accept, say), the request is failed. The result lists each rule with `hits`, how many requests it has matched.
- `headers` adds request headers to every request of the tab.
- `offline` takes the tab offline. `latencyMs`, `downloadKbps`, and `uploadKbps` throttle it, on Chromium only: WebDriver BiDi has no throttling.
- A call replaces the fields it gives and keeps the others; `rules: []` and `headers: {}` clear those, and `reset: true` clears everything. The settings last until the session detaches.

On Chromium only requests that match a rule are paused, so others are not slowed. On Firefox, whose BiDi URL patterns cannot express globs, every request of the tab is intercepted while rules or headers are set and matched by the server, which adds a local round trip to each.

## Performance

The three tools are in the `performance` group, which `MCP_BROWSER_TOOLS=performance` adds.

`get_performance` reports on the current page:

- `navigation`: the navigation type, protocol, redirects, `domContentLoadedMs`, `loadMs`, and transfer size.
- `vitals`, each with a `value` and a `rating` of `good`, `needs-improvement`, or `poor` by the Web Vitals thresholds: `ttfb`, `fcp`, `lcp` (with its element or image URL), `cls` (the worst session window of layout shifts not caused by input), and `inp`, estimated as the Web Vitals library does (the interaction at the 98th percentile, dropping one outlier per 50 interactions), with `slowestMs` and the number of `interactions`. Browsers keep only interactions of 104 ms or more from before the call, so `inp` covers those. TTFB, FCP, and LCP of a prerendered page count from when it was shown. After a restore from the back/forward cache, `restoredFromCache` is true, the load metrics are `null`, and the others cover only the time since the restore. Values the browser does not expose are `null`; Firefox has no layout shifts or long tasks.
- `longTasks`: count, total, and longest.
- `resources`: count and transfer size, by initiator type, and the five slowest.
- `metrics` (Chromium): JS heap, DOM nodes, event listeners, layouts and style recalculations with their time, and script and task time, counted since the session attached.

`record_trace` records a Chromium trace with the categories DevTools' Performance panel uses: `action: "start"` (with `screenshots: true` for a filmstrip), then act, then `action: "stop"`, which writes the trace as JSON to `path` (absolute, ending in `.json`, inside the directories `take_screenshot` may write to) or a new private temp file, and returns `path`, `bytes`, and `durationMs`. Open the file in the Performance panel. Files are written readable only by the current user, and an existing file is replaced only with `overwrite: true`; the path is checked before the trace stops, and a trace that still cannot be written there goes to a temp file, with `error` saying why. Firefox has no tracing over WebDriver BiDi.

`record_video` records what a Chromium tab shows, for example a demo of a web UI while the agent drives it: `action: "start"`, then act, then `action: "stop"`, which encodes an MP4 and returns `path`, `durationMs`, `frames`, `width`, and `height`. Chrome streams a JPEG of each repaint (`Page.startScreencast`); each frame is written to a private temp directory as it arrives with its time, and the first frame is a screenshot, so a page that never repaints still records. `start` takes `fps` (the output frame rate, default 30, at most 60), `quality` (JPEG, 1 to 100, default 80), `maxWidth` and `maxHeight` (frames are scaled to fit them; default the viewport in device pixels), and `maxDurationMs` (default 10 minutes, at most 30), after which capture stops by itself, keeping the frames for `stop` to encode. One recording per session; `start` returns `{ recording: true, dir }`. The video plays at the page's real pace: each frame lasts until the next, and the last until the capture stopped. For a 1920x1080 video, call `set_viewport` with `width: 1920, height: 1080` first; `maxWidth` and `maxHeight` then only reduce it, for example to 1280x720.

Encoding needs ffmpeg, found on `PATH` or named by `MCP_BROWSER_FFMPEG`: H.264 (`libx264`, `yuv420p`) at a constant frame rate with the index at the front, so browsers and players open it. Without ffmpeg, or when it fails, `stop` keeps the frames and returns `framesDir`, `ffmpegCommand` (the exact command that encodes them), and `error`. `stop` writes to `path` (absolute, ending in `.mp4`) or a new private temp file, readable only by the current user and never through a symlink; an existing file is replaced only with `overwrite: true`, the path is checked before the capture stops, and a video that still cannot be written there goes to a temp file with `error` saying why. The frame directory is deleted after a successful encode. `warnings` reports a stretch of more than 5 s with no frame: the page did not repaint, or the tab was hidden or minimised, which stops Chrome's frames, so the video holds one frame there. If the tab closes or the session is detached while recording, the capture stops and the frames are kept: the detach or close result names `framesDir`, and `record_video stop` with the same `sessionId` still encodes them; the frames of the 8 most recently ended recordings are kept this way, and older ones are deleted. Each frame is acknowledged to Chrome once it is on disk, so a slow disk lowers the frame rate instead of filling memory. Firefox has no screencast over WebDriver BiDi.

## Session State And Network

- `get_cookies` returns bounded page-visible cookies from the attached page context
- `get_storage` returns bounded `localStorage` and `sessionStorage` entries and can filter to one storage area
- `capture_debug_report` bundles page state, cookie/storage summaries, recent console messages, recent network requests, and an optional screenshot
- `capture_session_snapshot` exports bounded page-visible cookies plus local and session storage for later reuse
- `restore_session_snapshot` restores a captured snapshot onto the current origin and can optionally clear storage first
- `get_har` exports buffered network activity in a bounded HAR-like JSON structure
- `compare_page_state` and `compare_selector` compare bounded state across two attached sessions, which is especially useful in `auto` mode

## Debugging Notes

- `attach_tab` now seeds network history from the Performance API so already-loaded pages still show useful requests
- console buffers include source URL, line and column where the browser reports them, plus stack frames when available
- `get_page_state` reports the current URL, title, viewport, and scroll position without enabling `evaluate_js`
- broker diagnostics write to `stderr` so `stdout` stays reserved for MCP protocol traffic

// MCP tool annotations: what a tool may change, as hints for clients, which
// may use them to approve or parallelize calls. Each tool gets the one hint
// that says it, and a tool that may lose data is never called anything
// milder:
// - readOnlyHint: reads the page or the server and changes nothing, not even
//   the scroll position.
// - destructiveHint false: changes something without losing data, even
//   through what it sets up: a browser launched, a tab opened, the page
//   scrolled or resized, the pointer moved. What a page's own handlers do
//   on a hover or a scroll is the page's, not the tool's.
// - destructiveHint true: may lose data. Real input acts on the page (a click
//   can press Delete); JavaScript, which wait_for's conditions may also run,
//   can do anything; leaving or reloading a page accepts its beforeunload
//   prompt, so unsaved input goes; attaching makes the server accept the
//   tab's confirm dialogs, and set_dialog_answers sets how; a mocked request
//   can tell the page a save worked; a capture replaces a file when told to
//   with overwrite; detaching or unwatch drops what the session or the
//   watch buffered (detaching may also delete an old recording's frames,
//   and unwatch close the watch's tab); and batches, more_tools, and a
//   watch that may act can hold any of these.
// They are hints, not a security boundary: the README's Safety section is.

const READ_ONLY = Object.freeze({ readOnlyHint: true });
const NOT_DESTRUCTIVE = Object.freeze({ destructiveHint: false });
const DESTRUCTIVE = Object.freeze({ destructiveHint: true });

export const TOOL_ANNOTATIONS = Object.freeze({
  // Reading the browser, the page, and the server.
  browser_status: READ_ONLY,
  list_tabs: READ_ONLY,
  list_sessions: READ_ONLY,
  get_page_state: READ_ONLY,
  compare_page_state: READ_ONLY,
  get_snapshot: READ_ONLY,
  get_document: READ_ONLY,
  read_text: READ_ONLY,
  query_elements: READ_ONLY,
  get_console_messages: READ_ONLY,
  get_network_requests: READ_ONLY,
  get_events: READ_ONLY,
  get_har: READ_ONLY,
  get_performance: READ_ONLY,
  get_cookies: READ_ONLY,
  get_storage: READ_ONLY,
  capture_debug_report: READ_ONLY,
  capture_session_snapshot: READ_ONLY,
  list_watches: READ_ONLY,

  // Changing something without losing data.
  launch_browser: NOT_DESTRUCTIVE,
  ensure_browser: NOT_DESTRUCTIVE,
  new_tab: NOT_DESTRUCTIVE,
  hover: NOT_DESTRUCTIVE,
  scroll: NOT_DESTRUCTIVE,
  set_viewport: NOT_DESTRUCTIVE,
  // They scroll the element into view to measure it.
  inspect_element: NOT_DESTRUCTIVE,
  compare_selector: NOT_DESTRUCTIVE,

  // Able to lose data.
  attach_tab: DESTRUCTIVE,
  close_tab: DESTRUCTIVE,
  detach_tab: DESTRUCTIVE,
  navigate: DESTRUCTIVE,
  reload: DESTRUCTIVE,
  wait_for: DESTRUCTIVE,
  click: DESTRUCTIVE,
  type: DESTRUCTIVE,
  select: DESTRUCTIVE,
  press_key: DESTRUCTIVE,
  drag: DESTRUCTIVE,
  upload_file: DESTRUCTIVE,
  evaluate_js: DESTRUCTIVE,
  take_screenshot: DESTRUCTIVE,
  record_trace: DESTRUCTIVE,
  record_video: DESTRUCTIVE,
  set_network: DESTRUCTIVE,
  set_dialog_answers: DESTRUCTIVE,
  restore_session_snapshot: DESTRUCTIVE,
  watch: DESTRUCTIVE,
  unwatch: DESTRUCTIVE,
  run_steps: DESTRUCTIVE,
  run_tabs: DESTRUCTIVE,
  // It calls any tool it describes.
  more_tools: DESTRUCTIVE,
});

// With MCP_BROWSER_ENABLE_UNSAFE_LAUNCH_ARGS, launching takes any browser
// flag, and some flags start programs: then these may lose data too.
const UNSAFE_LAUNCH = new Set(["launch_browser", "ensure_browser"]);

// A tool with its definition's annotations, for the server's config. A tool
// missing from the table is an error, so a new tool cannot ship without a
// decision.
export function annotated([name, tool], config = {}) {
  let annotations = TOOL_ANNOTATIONS[name];
  if (!annotations) {
    throw new Error(`${name} has no entry in TOOL_ANNOTATIONS`);
  }
  if (config.enableUnsafeLaunchArgs === true && UNSAFE_LAUNCH.has(name)) {
    annotations = DESTRUCTIVE;
  }
  return [name, { ...tool, definition: { ...tool.definition, annotations } }];
}

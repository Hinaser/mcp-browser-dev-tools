// MCP tool annotations: what a tool may change, as hints for clients, which
// may use them to approve or parallelize calls. Each tool gets the one hint
// that says it:
// - readOnlyHint: reads the page or the server and changes nothing; at most
//   it scrolls an element into view to look at it.
// - destructiveHint false: changes something without losing data, such as a
//   tab opened, the page scrolled, a network rule set, or a capture written
//   (a capture replaces a file only when told to with overwrite).
// - destructiveHint true: may lose data. Real input acts on the page (a click
//   can press Delete), JavaScript can do anything, a batch can hold either,
//   and closing a tab, restoring storage, or a watch that may act are not
//   undone.
// They are hints, not a security boundary: the README's Safety section is.

const READ_ONLY = Object.freeze({ readOnlyHint: true });
const NOT_DESTRUCTIVE = Object.freeze({ destructiveHint: false });
const DESTRUCTIVE = Object.freeze({ destructiveHint: true });

export const TOOL_ANNOTATIONS = Object.freeze({
  // Browser and tabs.
  browser_status: READ_ONLY,
  list_tabs: READ_ONLY,
  list_sessions: READ_ONLY,
  launch_browser: NOT_DESTRUCTIVE,
  ensure_browser: NOT_DESTRUCTIVE,
  new_tab: NOT_DESTRUCTIVE,
  attach_tab: NOT_DESTRUCTIVE,
  detach_tab: NOT_DESTRUCTIVE,
  close_tab: DESTRUCTIVE,

  // Reading the page.
  get_page_state: READ_ONLY,
  compare_page_state: READ_ONLY,
  compare_selector: READ_ONLY,
  get_snapshot: READ_ONLY,
  get_document: READ_ONLY,
  inspect_element: READ_ONLY,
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
  // Its conditions may run JavaScript.
  wait_for: NOT_DESTRUCTIVE,

  // Captures, which may write a file.
  take_screenshot: NOT_DESTRUCTIVE,
  record_trace: NOT_DESTRUCTIVE,
  record_video: NOT_DESTRUCTIVE,

  // Moving around and setting the session up.
  navigate: NOT_DESTRUCTIVE,
  reload: NOT_DESTRUCTIVE,
  hover: NOT_DESTRUCTIVE,
  scroll: NOT_DESTRUCTIVE,
  set_viewport: NOT_DESTRUCTIVE,
  set_dialog_answers: NOT_DESTRUCTIVE,
  set_network: NOT_DESTRUCTIVE,
  unwatch: NOT_DESTRUCTIVE,

  // Acting on the page, or able to.
  click: DESTRUCTIVE,
  type: DESTRUCTIVE,
  select: DESTRUCTIVE,
  press_key: DESTRUCTIVE,
  drag: DESTRUCTIVE,
  upload_file: DESTRUCTIVE,
  evaluate_js: DESTRUCTIVE,
  restore_session_snapshot: DESTRUCTIVE,
  watch: DESTRUCTIVE,
  run_steps: DESTRUCTIVE,
  run_tabs: DESTRUCTIVE,
  // It calls any tool it describes.
  more_tools: DESTRUCTIVE,
});

// A tool with its definition's annotations. A tool missing from the table is
// an error, so a new tool cannot ship without a decision.
export function annotated([name, tool]) {
  const annotations = TOOL_ANNOTATIONS[name];
  if (!annotations) {
    throw new Error(`${name} has no entry in TOOL_ANNOTATIONS`);
  }
  return [name, { ...tool, definition: { ...tool.definition, annotations } }];
}

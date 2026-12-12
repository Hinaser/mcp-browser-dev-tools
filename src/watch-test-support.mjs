import { createFakeManager } from "./mcp-test-support.mjs";

// What the watch tests share: a fake tab for a WatchRegistry to read.

export const item = (ref, fields = { text: `text of ${ref}` }) => ({
  ref,
  key: `["${ref}"]`,
  fields,
});

// A fake tab: items(name, reading) says what each trigger sees at each
// reading, counted from 1. signal() is what the browser calls when the
// page changed.
export function tab(items) {
  const adapter = createFakeManager();
  Object.assign(adapter, {
    readings: 0,
    origin: "https://example.com",
    documentId: "doc-1",
    installed: 0,
    removed: 0,
    signal: () => {},
  });
  // What each reading was pinned to.
  adapter.pins = [];
  // The triggers each reading asked for.
  adapter.readNames = [];
  adapter.readTriggers = async (sessionId, triggers, pin) => {
    adapter.pins.push(pin);
    adapter.readNames.push(triggers.map(({ name }) => name));
    adapter.readings += 1;
    const reading = adapter.readings;
    return {
      documentId: adapter.documentId,
      origin: adapter.origin,
      triggers: triggers.map(({ name, fields }) => {
        const found = items(name, reading) ?? [];
        return {
          name,
          invalid: 0,
          // A dry run's counts, as if every element read passed where.
          ...(pin?.counts
            ? {
                read: found.length,
                valuesRead: Object.fromEntries(
                  Object.keys(fields).map((field) => [
                    field,
                    found.filter(
                      (each) => typeof each.fields[field] === "string",
                    ).length,
                  ]),
                ),
              }
            : {}),
          items: found,
        };
      }),
    };
  };
  adapter.readTriggerItem = async (sessionId, ref) => ({
    found: true,
    documentId: adapter.documentId,
    passes: true,
    matched: true,
    key: `["${ref}"]`,
    fields: { text: `text of ${ref}` },
  });
  adapter.getPageState = async () => ({ url: `${adapter.origin}/inbox` });
  adapter.watchChanges = async (sessionId, onChange) => {
    adapter.installed += 1;
    adapter.signal = onChange;
    return {
      stop: async () => {
        adapter.removed += 1;
      },
    };
  };
  // Tabs a watch opens for itself.
  adapter.opened = [];
  adapter.closed = [];
  adapter.createTab = async (url, options) => {
    adapter.opened.push({ url, ...options });
    return { targetId: `own-${adapter.opened.length}`, url };
  };
  adapter.attachToTarget = async (targetId) => ({
    sessionId: `session-of-${targetId}`,
    targetId,
  });
  // The dialog answers set on a tab, in order, with what was done next.
  adapter.dialogs = [];
  adapter.setDialogAnswers = async (sessionId, options) => {
    adapter.dialogs.push({ sessionId, ...options });
    return options;
  };
  adapter.navigated = [];
  adapter.navigate = async (sessionId, url, options) => {
    adapter.dialogs.push("navigate");
    adapter.navigated.push({ sessionId, url, ...options });
    return { url };
  };
  adapter.closeTarget = async (targetId) => {
    adapter.closed.push(targetId);
    return { closed: true };
  };
  adapter.listSessions = () => [
    { sessionId: "session-1", targetId: "tab-1" },
    ...adapter.opened
      .map((tab, index) => `own-${index + 1}`)
      .filter((targetId) => !adapter.closed.includes(targetId))
      .map((targetId) => ({ sessionId: `session-of-${targetId}`, targetId })),
  ];
  return adapter;
}

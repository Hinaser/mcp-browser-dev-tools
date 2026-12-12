// Runs inside the page, not in Node: the broker serializes this function with
// toString() and evaluates it in the page context with a JSON payload. It must
// not reference anything outside itself except browser globals.
export function pageScript(payload) {
  const TEXT_LIMIT = 400;
  const VALUE_ONLY_INPUT_TYPES = [
    "date",
    "time",
    "datetime-local",
    "month",
    "week",
    "color",
    "range",
  ];

  function clipText(value, limit = TEXT_LIMIT) {
    if (typeof value !== "string") {
      return value ?? null;
    }

    return value.length > limit ? `${value.slice(0, limit)}...` : value;
  }

  function normalizeText(value) {
    return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  }

  function getVisibleText(element) {
    if (!element) {
      return "";
    }

    if (typeof element.innerText === "string" && element.innerText.trim()) {
      return element.innerText;
    }

    return element.textContent ?? "";
  }

  // Compares the element's full visible text, with whitespace collapsed,
  // so text conditions are not limited by the clipped text in the node.
  function checkElementText(element, checks) {
    const text = normalizeText(
      typeof element.innerText === "string"
        ? element.innerText
        : element.textContent,
    );
    return checks.map(
      (check) =>
        (typeof check.textEquals !== "string" || text === check.textEquals) &&
        (typeof check.textIncludes !== "string" ||
          text.includes(check.textIncludes)) &&
        (typeof check.textExcludes !== "string" ||
          !text.includes(check.textExcludes)),
    );
  }

  function getLabelTextForControl(element) {
    if (!element || !element.id) {
      return "";
    }

    const label = document.querySelector(
      `label[for="${CSS.escape(element.id)}"]`,
    );
    return label ? normalizeText(getVisibleText(label)) : "";
  }

  // Text of a <label> wrapped around the control, leaving out the control
  // itself (a <select> would otherwise add every option's text).
  function getImplicitLabelText(element) {
    if (
      typeof element.closest !== "function" ||
      !["INPUT", "SELECT", "TEXTAREA"].includes(element.tagName)
    ) {
      return "";
    }

    const label = element.closest("label");
    if (!label) {
      return "";
    }

    const parts = [];
    const collect = (node) => {
      if (node === element) {
        return;
      }
      if (node.nodeType === 3) {
        parts.push(node.textContent);
        return;
      }
      if (
        node.nodeType !== 1 ||
        ["INPUT", "SELECT", "TEXTAREA"].includes(node.tagName)
      ) {
        return;
      }
      if (typeof node.contains === "function" && node.contains(element)) {
        for (const child of node.childNodes ?? []) {
          collect(child);
        }
        return;
      }
      parts.push(getVisibleText(node));
    };
    for (const node of label.childNodes ?? []) {
      collect(node);
    }
    return normalizeText(parts.join(""));
  }

  // By what the element is, whatever the case of its tag (an XHTML
  // document writes it in lower case) and of its type.
  function isPassword(element) {
    return (
      String(element.localName || element.tagName || "").toLowerCase() ===
        "input" &&
      (String(element.type || "").toLowerCase() === "password" ||
        (element.getAttribute("type") || "").toLowerCase() === "password")
    );
  }

  function getAccessibleName(element) {
    if (!element) {
      return "";
    }
    return getOwnName(element) ?? normalizeText(getVisibleText(element));
  }

  // The name an element's attributes, labels or value give it, or null when
  // it is named by its text.
  function getOwnName(element) {
    const ariaLabel = element.getAttribute("aria-label");
    if (ariaLabel) {
      return normalizeText(ariaLabel);
    }

    const labelledBy = element.getAttribute("aria-labelledby");
    if (labelledBy) {
      const text = labelledBy
        .split(/\s+/)
        .map((id) => document.getElementById(id))
        .filter(Boolean)
        .map((node) => normalizeText(getVisibleText(node)))
        .filter(Boolean)
        .join(" ");
      if (text) {
        return text;
      }
    }

    const labelText =
      getLabelTextForControl(element) || getImplicitLabelText(element);
    if (labelText) {
      return labelText;
    }

    const alt = element.getAttribute("alt");
    if (alt) {
      return normalizeText(alt);
    }

    const title = element.getAttribute("title");
    if (title) {
      return normalizeText(title);
    }

    if (
      element instanceof HTMLInputElement ||
      element instanceof HTMLTextAreaElement
    ) {
      return isPassword(element) ? "" : normalizeText(element.value);
    }

    return null;
  }

  function inferRole(element) {
    if (!element) {
      return null;
    }

    const explicitRole = element.getAttribute("role");
    if (explicitRole) {
      return explicitRole;
    }

    const tag = element.tagName.toLowerCase();
    if (tag === "a" && element.hasAttribute("href")) return "link";
    if (tag === "button") return "button";
    if (tag === "dialog") return "dialog";
    if (tag === "img") return "img";
    if (/^h[1-6]$/.test(tag)) return "heading";
    if (tag === "select") return "combobox";
    if (tag === "textarea") return "textbox";
    if (tag === "option") return "option";
    if (tag === "ul" || tag === "ol") return "list";
    if (tag === "li") return "listitem";
    if (tag === "input") {
      const type = (element.getAttribute("type") || "text").toLowerCase();
      if (type === "button" || type === "submit" || type === "reset")
        return "button";
      if (type === "checkbox") return "checkbox";
      if (type === "radio") return "radio";
      if (type === "range") return "slider";
      // Not an ARIA role: it tells an agent to use upload_file, since a
      // click opens a native file dialog.
      if (type === "file") return "file";
      return "textbox";
    }

    return null;
  }

  function isVisible(element) {
    if (!element) {
      return false;
    }

    const style = getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    if (
      element.hidden ||
      element.getAttribute("aria-hidden") === "true" ||
      style.display === "none" ||
      style.visibility === "hidden" ||
      style.visibility === "collapse" ||
      style.pointerEvents === "none"
    ) {
      return false;
    }

    return rect.width > 0 && rect.height > 0;
  }

  // :disabled covers controls inside a disabled <fieldset>, whose own
  // disabled property stays false.
  function isDisabled(element) {
    return Boolean(
      element &&
      (element.disabled === true ||
        element.getAttribute("aria-disabled") === "true" ||
        (typeof element.matches === "function" &&
          element.matches(":disabled"))),
    );
  }

  function isEditable(element) {
    return Boolean(
      element &&
      (element.isContentEditable ||
        element instanceof HTMLTextAreaElement ||
        (element instanceof HTMLInputElement &&
          !["button", "submit", "reset", "checkbox", "radio", "file"].includes(
            (element.type || "text").toLowerCase(),
          ))),
    );
  }

  function isFocusable(element) {
    if (!element || isDisabled(element)) {
      return false;
    }

    if (typeof element.tabIndex === "number" && element.tabIndex >= 0) {
      return true;
    }

    const tag = element.tagName.toLowerCase();
    return ["a", "button", "input", "select", "textarea"].includes(tag);
  }

  function isClickable(element) {
    if (!element || isDisabled(element)) {
      return false;
    }

    const role = inferRole(element);
    const tag = element.tagName.toLowerCase();
    return (
      ["button", "link", "checkbox", "radio", "option"].includes(role) ||
      ["button", "a", "summary", "option"].includes(tag) ||
      typeof element.onclick === "function"
    );
  }

  function isScrollable(element) {
    if (!element) {
      return false;
    }

    return (
      element.scrollHeight > element.clientHeight ||
      element.scrollWidth > element.clientWidth
    );
  }

  function toAttributeObject(element) {
    return Object.fromEntries(
      Array.from(element.attributes, (attribute) => [
        attribute.name,
        attribute.value,
      ]),
    );
  }

  function summarizeLocator(locator) {
    if (!locator || typeof locator !== "object") {
      return null;
    }

    const summary = {};
    for (const key of [
      "locator",
      "strategy",
      "query",
      "role",
      "name",
      "error",
    ]) {
      if (locator[key] !== undefined) {
        summary[key] = locator[key];
      }
    }

    return summary;
  }

  function describeElement(element, locator) {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    const role = inferRole(element);
    const accessibleName = getAccessibleName(element);

    return {
      locator: summarizeLocator(locator),
      tagName: element.tagName,
      id: element.getAttribute("id"),
      className: element.getAttribute("class"),
      childElementCount: element.childElementCount,
      attributes: toAttributeObject(element),
      textContent: clipText(element.textContent ?? null),
      innerText: clipText(
        typeof element.innerText === "string" ? element.innerText : null,
      ),
      value:
        "value" in element && typeof element.value === "string"
          ? clipText(element.value)
          : null,
      accessibleName: accessibleName || null,
      role,
      visible: isVisible(element),
      disabled: isDisabled(element),
      focused: document.activeElement === element,
      editable: isEditable(element),
      focusable: isFocusable(element),
      clickable: isClickable(element),
      scrollable: isScrollable(element),
      checked: "checked" in element ? Boolean(element.checked) : null,
      selected: "selected" in element ? Boolean(element.selected) : null,
      open: "open" in element ? Boolean(element.open) : null,
      box: {
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
        left: rect.left,
      },
      styles: {
        display: style.display,
        visibility: style.visibility,
        position: style.position,
        zIndex: style.zIndex,
        overflowX: style.overflowX,
        overflowY: style.overflowY,
        opacity: style.opacity,
        pointerEvents: style.pointerEvents,
      },
      outerHTML: clipText(element.outerHTML, 1200),
    };
  }

  // Refs (e12) name elements across calls: get_snapshot hands them out and
  // ref= locators look them up. The registry lives on the window, so it
  // lasts until the page navigates, and an element keeps its ref between
  // snapshots. Numbering continues from payload.refStart, which the server
  // carries across navigations, so a ref from an earlier page never names
  // an element on a later one. Elements that left the document are dropped
  // at each snapshot, so the registry does not keep an SPA's old trees alive.
  const REF_REGISTRY_KEY = "__mcpBrowserDevToolsRefs";

  function refRegistry() {
    let registry = window[REF_REGISTRY_KEY];
    if (!registry) {
      registry = { next: 1, byRef: new Map(), byElement: new WeakMap() };
      Object.defineProperty(window, REF_REGISTRY_KEY, {
        value: registry,
        enumerable: false,
        configurable: true,
        writable: false,
      });
    }
    const start = Number(payload.refStart);
    if (start > registry.next) {
      registry.next = start;
    }
    return registry;
  }

  function pruneRefs(registry) {
    for (const [ref, element] of registry.byRef) {
      if (!element.isConnected) {
        registry.byRef.delete(ref);
        registry.byElement.delete(element);
      }
    }
  }

  function refFor(element) {
    const registry = refRegistry();
    let ref = registry.byElement.get(element);
    if (!ref) {
      ref = "e" + registry.next++;
      registry.byElement.set(element, ref);
      registry.byRef.set(ref, element);
    }
    return ref;
  }

  function resolveRef(query) {
    const registry = window[REF_REGISTRY_KEY];
    const element = registry?.byRef.get(query) ?? null;
    if (!element) {
      return {
        element: null,
        error:
          "Unknown ref " +
          query +
          ": refs come from get_snapshot on this page and a navigation invalidates them; call get_snapshot again",
      };
    }
    if (!element.isConnected) {
      return {
        element: null,
        error:
          "Stale ref " +
          query +
          ": its element left the document; call get_snapshot again",
      };
    }
    return { element };
  }

  function parseRoleLocator(value) {
    const match = value.match(
      /^([^[]+?)(?:\[name=(?:"([^"]*)"|'([^']*)')\])?$/,
    );
    if (!match) {
      return {
        role: normalizeText(value) || null,
        name: null,
      };
    }

    return {
      role: normalizeText(match[1]) || null,
      name: normalizeText(match[2] ?? match[3] ?? "") || null,
    };
  }

  function collectCandidates() {
    return Array.from(document.querySelectorAll("body *"));
  }

  const SNAPSHOT_LIMIT = 40;
  const SNAPSHOT_TEXT_LIMIT = 80;
  const CONTROL_ROLES = [
    "button",
    "link",
    "checkbox",
    "radio",
    "switch",
    "textbox",
    "searchbox",
    "combobox",
    "spinbutton",
    "slider",
    "tab",
    "menuitem",
    "option",
    "file",
  ];

  function resolvesTo(locator, element) {
    try {
      return resolveLocator(locator).element === element;
    } catch {
      return false;
    }
  }

  // Suggests a locator the tools accept that resolves back to this element:
  // its id, its form field name (and value), or its role and accessible
  // name. Returns null when none of them does.
  function suggestLocator(element, role, name) {
    const id = element.getAttribute("id");
    if (
      id &&
      /^[A-Za-z][A-Za-z0-9_-]*$/.test(id) &&
      resolvesTo("#" + id, element)
    ) {
      return "#" + id;
    }

    const tag = element.tagName.toLowerCase();
    const fieldName = element.getAttribute("name");
    if (fieldName && ["input", "select", "textarea"].includes(tag)) {
      const selector = tag + '[name="' + CSS.escape(fieldName) + '"]';
      if (resolvesTo(selector, element)) {
        return selector;
      }
      const value = element.getAttribute("value");
      if (value && !isPassword(element)) {
        const withValue = selector + '[value="' + CSS.escape(value) + '"]';
        if (resolvesTo(withValue, element)) {
          return withValue;
        }
      }
    }

    if (role && name && !name.includes('"')) {
      const byRole = "role=" + role + '[name="' + name + '"]';
      if (resolvesTo(byRole, element)) {
        return byRole;
      }
    }
    return null;
  }

  // Finding a locator resolves candidates against the whole page, so the
  // line-based snapshots, which do not print it, skip it.
  function describeControl(element, role, options = {}) {
    const name = normalizeText(getAccessibleName(element));
    const control = { ref: refFor(element) };
    if (options.locators !== false) {
      control.locator = suggestLocator(element, role, name);
    }
    control.role = role;
    if (name) {
      control.name = clipText(name, SNAPSHOT_TEXT_LIMIT);
    }
    if (
      ["textbox", "searchbox", "combobox", "spinbutton", "slider"].includes(
        role,
      ) &&
      "value" in element &&
      typeof element.value === "string" &&
      !isPassword(element)
    ) {
      control.value = clipText(element.value, SNAPSHOT_TEXT_LIMIT);
      // The accessible name of a field can fall back to its value.
      if (name && name === normalizeText(element.value)) {
        delete control.name;
      }
    }
    if (role === "file" && element.files) {
      control.value = clipText(
        Array.from(element.files, (file) => file.name).join(", "),
        SNAPSHOT_TEXT_LIMIT,
      );
    }
    // A password's value stays out, but whether it is filled is shown, so
    // typing one is visible in the snapshot and in an action's changes.
    if (isPassword(element) && typeof element.value === "string") {
      control.filled = element.value.length > 0;
    }
    if (role === "checkbox" || role === "radio" || role === "switch") {
      control.checked =
        "checked" in element
          ? Boolean(element.checked)
          : element.getAttribute("aria-checked") === "true";
    }
    if (isDisabled(element)) {
      control.disabled = true;
    }
    return control;
  }

  function describeHeading(element) {
    const tag = element.tagName.toLowerCase();
    const level = /^h[1-6]$/.test(tag)
      ? Number(tag.slice(1))
      : Number(element.getAttribute("aria-level")) || 2;
    return {
      ref: refFor(element),
      role: "heading",
      level,
      name: clipText(
        normalizeText(getAccessibleName(element)),
        SNAPSHOT_TEXT_LIMIT,
      ),
    };
  }

  // Lists the visible controls on the page (and its headings, when asked),
  // in document order, so an agent can decide what to do next, or fix a
  // failed step, without another round trip to look around.
  function snapshotControls(options = {}) {
    pruneRefs(refRegistry());
    const limit = options.limit ?? SNAPSHOT_LIMIT;
    const root = options.root ?? document;
    const candidates =
      root === document
        ? collectCandidates()
        : Array.from(root.querySelectorAll("*"));
    if (root !== document && root !== document.body) {
      candidates.unshift(root);
    }
    const controls = [];
    let more = 0;
    for (const element of candidates) {
      const role = inferRole(element);
      const editable =
        element.hasAttribute("contenteditable") && element.isContentEditable;
      const heading = options.headings && role === "heading";
      if (
        !(CONTROL_ROLES.includes(role) || editable || heading) ||
        !isVisible(element)
      ) {
        continue;
      }
      if (controls.length >= limit) {
        more += 1;
        options.beyond?.add(element);
        continue;
      }
      controls.push(
        heading
          ? describeHeading(element)
          : describeControl(element, role ?? "textbox", options),
      );
    }
    return { controls, moreControls: more, nextRef: refRegistry().next };
  }

  // One line per node, compact enough to send on every turn:
  //   e3 textbox "Email" value="ada@example.com"
  //   e4 checkbox "Accept terms" checked
  function formatSnapshotLine(node) {
    const parts = [
      node.ref,
      node.role === "heading" ? "h" + node.level : node.role,
    ];
    if (node.name) {
      parts.push(JSON.stringify(node.name));
    }
    if (node.value !== undefined) {
      parts.push("value=" + JSON.stringify(node.value));
    }
    if (node.filled) {
      parts.push("filled");
    }
    if (node.checked !== undefined) {
      parts.push(node.checked ? "checked" : "unchecked");
    }
    if (node.disabled) {
      parts.push("disabled");
    }
    return parts.join(" ");
  }

  function snapshotPage() {
    const result = {
      browserFamily: payload.browserFamily,
      url: location.href,
      title: document.title,
    };
    let root = document;
    if (payload.selector) {
      const resolved = ensureResolved(payload.selector);
      if (!resolved.element) {
        return { ...result, ...resolved };
      }
      root = resolved.element;
    }
    const { controls, moreControls, nextRef } = snapshotControls({
      root,
      limit: payload.limit,
      headings: payload.headings !== false,
      locators: false,
    });
    return {
      ...result,
      found: true,
      nodes: controls.map(formatSnapshotLine),
      more: moreControls,
      nextRef,
    };
  }

  // Whether a form control's value is as a check expects it: of an
  // input, a textarea or a select as it is, and "true" or "false" for a
  // checkbox or a radio button. Anything else has no value to check.
  function expectedValue(element, wanted) {
    if (!element) {
      return { found: false };
    }
    if (isPassword(element)) {
      return {
        found: true,
        password: true,
        unread: "a password field's value is not read",
      };
    }
    const tag = String(element.localName || "").toLowerCase();
    const type =
      tag === "input" ? String(element.type || "").toLowerCase() : "";
    let text = null;
    if (tag === "input" && (type === "checkbox" || type === "radio")) {
      text = String(element.checked === true);
    } else if (
      (tag === "input" || tag === "textarea" || tag === "select") &&
      typeof element.value === "string"
    ) {
      text = element.value;
    }
    if (text === null) {
      return {
        found: true,
        unread:
          "the element has no value: it is not an input, a textarea or a select",
      };
    }
    return {
      found: true,
      holds:
        typeof wanted.equals === "string"
          ? text === wanted.equals
          : text.indexOf(String(wanted.includes)) !== -1,
      preview: clipText(text),
    };
  }

  // The elements a locator matches, each with a ref and what its line
  // needs, and on request its box, attributes, and computed styles.
  function queryElements() {
    const result = {
      browserFamily: payload.browserFamily,
      selector: payload.selector,
    };
    const { elements: matches, ...resolved } = resolveLocatorAll(
      payload.selector,
    );
    if (resolved.error) {
      return {
        ...result,
        found: false,
        locator: summarizeLocator(resolved),
        error: resolved.error,
      };
    }
    if (payload.expect) {
      // For a check (the expect step): how many elements there are, and
      // whether the first one's value is as expected. Compared here, on
      // the whole value, so that no value leaves the page but a short
      // piece to show, and a password's not at all.
      return {
        ...result,
        count: matches.length,
        ...(payload.expect.value
          ? { value: expectedValue(matches[0], payload.expect.value) }
          : {}),
      };
    }
    pruneRefs(refRegistry());
    const names = (list) => (Array.isArray(list) ? list.map(String) : []);
    const attributes = names(payload.attributes);
    const styles = names(payload.styles);
    const tenth = (value) => Math.round(value * 10) / 10;
    return {
      ...result,
      count: matches.length,
      elements: matches.slice(0, payload.limit).map((element) => {
        const entry = {
          ref: refFor(element),
          node: {
            tagName: element.tagName,
            id: element.getAttribute("id"),
            className: element.getAttribute("class"),
            attributes: {
              type: element.getAttribute("type"),
              "aria-checked": element.getAttribute("aria-checked"),
            },
            // A password's value stays in the page; the line says filled.
            value:
              "value" in element && typeof element.value === "string"
                ? isPassword(element)
                  ? element.value && "filled"
                  : clipText(element.value)
                : null,
            accessibleName:
              clipText(normalizeText(getAccessibleName(element))) || null,
            role: inferRole(element),
            visible: isVisible(element),
            disabled: isDisabled(element),
            checked: "checked" in element ? Boolean(element.checked) : null,
          },
        };
        if (payload.box) {
          const rect = element.getBoundingClientRect();
          entry.box = {
            x: tenth(rect.x),
            y: tenth(rect.y),
            width: tenth(rect.width),
            height: tenth(rect.height),
          };
        }
        if (attributes.length > 0) {
          entry.attributes = Object.fromEntries(
            attributes.map((name) => [
              name,
              isPassword(element) && name.toLowerCase() === "value"
                ? null
                : element.getAttribute(name),
            ]),
          );
        }
        if (styles.length > 0) {
          const computed = getComputedStyle(element);
          entry.styles = Object.fromEntries(
            styles.map((name) => [
              name,
              computed
                .getPropertyValue(
                  name.startsWith("--")
                    ? name
                    : name.replace(
                        /[A-Z]/g,
                        (letter) => "-" + letter.toLowerCase(),
                      ),
                )
                .trim(),
            ]),
          );
        }
        return entry;
      }),
      nextRef: refRegistry().next,
    };
  }

  // Actions report what they changed. change_baseline records the visible
  // headings and controls, and the text of live regions, before the action
  // and watches the DOM; change_status tells the server how long the DOM has
  // been quiet; change_report diffs against the baseline and lists the text
  // the action added or revealed. Each action keeps its own state, keyed by
  // its change id, so overlapping actions do not disturb each other; each
  // baseline drops the states its server no longer tracks.
  // A navigation brings a new window with a new document id; on it,
  // change_status watches the new document for quiet and change_report
  // returns its snapshot.
  const CHANGE_KEY = "__mcpBrowserDevToolsChanges";
  const DOCUMENT_KEY = "__mcpBrowserDevToolsDocument";
  const CHANGE_CONTROL_LIMIT = 500;
  const CHANGE_LINE_LIMIT = 15;
  // Texts are clipped at CHANGE_TEXT_CHARS each and kept while they fit in
  // CHANGE_TEXT_BUDGET together, so short labels (a count, an avatar's
  // letter) do not push out a long text as a count of entries would.
  const CHANGE_TEXT_LIMIT = 20;
  const CHANGE_TEXT_CHARS = 160;
  const CHANGE_TEXT_BUDGET = 800;
  const CHANGE_WATCH_LIMIT = 200;
  const CHANGE_MESSAGE_LIMIT = 200;
  // States of another server (another MCP client on the tab) are dropped
  // when this old, in case that server went away mid-action.
  const CHANGE_STALE_MS = 3_600_000;
  const MESSAGE_SELECTOR =
    '[role="alert"], [role="status"], [role="alertdialog"], [aria-live], output';
  // Attributes whose change can reveal an element without adding nodes.
  const REVEAL_ATTRIBUTES = ["hidden", "aria-hidden", "open"];

  function defineHidden(key, value) {
    Object.defineProperty(window, key, {
      value,
      enumerable: false,
      configurable: true,
      writable: false,
    });
    return value;
  }

  function documentId() {
    return (
      window[DOCUMENT_KEY] ??
      defineHidden(
        DOCUMENT_KEY,
        Math.random().toString(36).slice(2) + Date.now().toString(36),
      )
    );
  }

  function changeStates() {
    return window[CHANGE_KEY] ?? defineHidden(CHANGE_KEY, new Map());
  }

  // Keeps the distinct elements that gained nodes or text, and apart from
  // them those whose hiding attribute changed, to read their text later.
  // Each set is capped, so a page that rebuilds itself stays cheap.
  function remember(set, element) {
    if (element && set.size < CHANGE_WATCH_LIMIT) {
      set.add(element);
    }
  }

  function recordMutations(state, records) {
    state.lastMutationAt = Date.now();
    for (const record of records) {
      if (record.type === "attributes") {
        if (REVEAL_ATTRIBUTES.includes(record.attributeName)) {
          remember(state.revealed, record.target);
        }
      } else if (record.type === "characterData") {
        remember(state.touched, record.target.parentElement);
      } else if (record.type === "childList") {
        for (const node of record.addedNodes) {
          remember(
            state.touched,
            node.nodeType === 1 ? node : node.parentElement,
          );
        }
      }
    }
  }

  // Changes often come a moment after the action, from a timer: a redirect
  // 300 ms after "Signed in", a search debounced until typing pauses. While
  // an action is tracked, setTimeout is wrapped to count the timers set with
  // delays from TIMER_MIN_MS to TIMER_MAX_MS, so the server waits for them
  // as it does for requests. Loops (polling, animation) would keep a page
  // from settling, so a timer is not counted when it is set from inside
  // another timer's callback, or when its handler already ran while the
  // action was tracked. The wrappers are put over whatever the page has at
  // the time and put back when no action is tracked, unless the page has
  // since wrapped them in turn; they then stay, passing calls through.
  const TIMER_KEY = "__mcpBrowserDevToolsTimers";
  const TIMER_MIN_MS = 50;
  const TIMER_MAX_MS = 1000;

  // A delay as the browser would read it, without calling a page object's
  // valueOf, which could differ between calls.
  function timerDelay(delay) {
    if (delay === undefined) {
      return 0;
    }
    if (typeof delay === "number" || typeof delay === "string") {
      return Number(delay);
    }
    return Number.NaN;
  }

  function timerWatch() {
    return (
      window[TIMER_KEY] ??
      defineHidden(TIMER_KEY, {
        timers: new Map(),
        ran: new WeakSet(),
        callbacks: new WeakSet(),
        users: 0,
        inTimer: false,
        installed: {},
      })
    );
  }

  // Fresh wrappers for each period of tracking, each calling the function
  // it was put over. One a page saved earlier may still be in its chain;
  // a new one cannot be, so calls never loop back into it.
  function timerWrappers(watch, natives) {
    const call = (name, args) => natives[name].apply(window, args);
    const wrappers = {
      setTimeout(handler, delay, ...args) {
        // A callback of ours, passed on by a newer wrapper through a page's
        // chain, was counted (or not) there already.
        if (typeof handler !== "function" || watch.callbacks.has(handler)) {
          return call("setTimeout", [handler, delay, ...args]);
        }
        const ms = timerDelay(delay);
        const counted =
          watch.users > 0 &&
          !watch.inTimer &&
          !watch.ran.has(handler) &&
          ms >= TIMER_MIN_MS &&
          ms <= TIMER_MAX_MS;
        let id;
        const callback = function (...callbackArgs) {
          watch.timers.delete(id);
          if (watch.users > 0) {
            watch.ran.add(handler);
          }
          const outer = watch.inTimer;
          watch.inTimer = true;
          try {
            return handler.apply(this, callbackArgs);
          } finally {
            watch.inTimer = outer;
          }
        };
        watch.callbacks.add(callback);
        id = call("setTimeout", [callback, delay, ...args]);
        if (counted) {
          watch.timers.set(id, Date.now());
        }
        return id;
      },
    };
    // Timeouts and intervals share ids, so either can cancel a timeout.
    for (const name of ["clearTimeout", "clearInterval"]) {
      wrappers[name] = function (id) {
        watch.timers.delete(id);
        return call(name, [id]);
      };
    }
    return wrappers;
  }

  function watchTimers() {
    const watch = timerWatch();
    watch.users += 1;
    if (watch.users > 1) {
      return;
    }
    const names = ["setTimeout", "clearTimeout", "clearInterval"];
    const natives = Object.fromEntries(
      names.map((name) => [name, window[name]]),
    );
    const wrappers = timerWrappers(watch, natives);
    for (const name of names) {
      window[name] = wrappers[name];
      watch.installed[name] = {
        native: natives[name],
        wrapper: wrappers[name],
      };
    }
  }

  function unwatchTimers() {
    const watch = window[TIMER_KEY];
    if (!watch || watch.users === 0) {
      return;
    }
    watch.users -= 1;
    if (watch.users > 0) {
      return;
    }
    watch.timers.clear();
    watch.ran = new WeakSet();
    for (const [name, { native, wrapper }] of Object.entries(watch.installed)) {
      if (window[name] === wrapper) {
        window[name] = native;
      }
    }
    watch.installed = {};
  }

  // Timers counted since the state's baseline that have not fired.
  function pendingTimers(state) {
    let pending = 0;
    for (const createdAt of window[TIMER_KEY]?.timers.values() ?? []) {
      if (createdAt >= state.createdAt) {
        pending += 1;
      }
    }
    return pending;
  }

  // A state that holds no snapshot is of no use once its document is left:
  // the new document gets its own. Ending it then keeps a document in the
  // back/forward cache from holding an observer and a count on the timers.
  function stopWhenLeft(state) {
    state.onLeave = () => stopChangeTracking(state);
    window.addEventListener("pagehide", state.onLeave, { once: true });
  }

  function startChangeTracking(state) {
    watchTimers();
    if (typeof MutationObserver === "function") {
      state.observer = new MutationObserver((records) =>
        recordMutations(state, records),
      );
      state.observer.observe(document, {
        subtree: true,
        childList: true,
        attributes: true,
        characterData: true,
      });
    }
    changeStates().set(state.id, state);
  }

  function stopChangeTracking(state) {
    state.observer?.disconnect();
    if (state.onLeave) {
      window.removeEventListener("pagehide", state.onLeave);
      state.onLeave = null;
    }
    const states = window[CHANGE_KEY];
    if (states?.get(state.id) === state) {
      states.delete(state.id);
      unwatchTimers();
    }
  }

  // Lines for the first CHANGE_CONTROL_LIMIT visible headings and controls,
  // and the set of visible ones past it, so the diff does not mistake an
  // element crossing the limit for one that appeared or disappeared.
  function changeSnapshot() {
    const beyond = new Set();
    const { controls } = snapshotControls({
      headings: true,
      limit: CHANGE_CONTROL_LIMIT,
      locators: false,
      beyond,
    });
    return {
      lines: new Map(
        controls.map((control) => [control.ref, formatSnapshotLine(control)]),
      ),
      beyond,
    };
  }

  // The 1px, clipped live regions that announce to screen readers, which
  // extensions such as password managers add as the page is used.
  function isScreenReaderOnly(element) {
    const rect = element.getBoundingClientRect();
    return rect.width < 2 || rect.height < 2;
  }

  // isShown, unlike isVisible, keeps text under pointer-events: none, such
  // as a toast.
  function shownText(element) {
    return isShown(element) && !isScreenReaderOnly(element)
      ? normalizeText(getVisibleText(element))
      : "";
  }

  // A live region or alert can be revealed by a class or style change alone,
  // which adds no nodes, so its text is compared with the baseline.
  function messageTexts() {
    const texts = new Map();
    const elements = Array.from(document.querySelectorAll(MESSAGE_SELECTOR));
    for (const element of elements.slice(0, CHANGE_MESSAGE_LIMIT)) {
      texts.set(element, shownText(element));
    }
    return texts;
  }

  function dropAbandonedStates() {
    const active = Array.isArray(payload.active) ? payload.active : [];
    for (const state of Array.from(changeStates().values())) {
      const abandoned =
        state.owner === payload.owner
          ? !active.includes(state.id)
          : Date.now() - state.createdAt > CHANGE_STALE_MS;
      if (abandoned) {
        stopChangeTracking(state);
      }
    }
  }

  function changeBaseline() {
    dropAbandonedStates();
    // A watch only tells when the page is quiet, so it takes no snapshot.
    // It follows a new action, so a timer handler that ran under an earlier
    // watch counts again.
    if (payload.watchOnly) {
      startChangeTracking({
        id: payload.changeId,
        owner: payload.owner,
        createdAt: Date.now(),
        touched: new Set(),
        revealed: new Set(),
        lastMutationAt: Date.now(),
        observer: null,
      });
      stopWhenLeft(changeStates().get(payload.changeId));
      timerWatch().ran = new WeakSet();
      return { documentId: documentId() };
    }
    pruneRefs(refRegistry());
    const { lines, beyond } = changeSnapshot();
    startChangeTracking({
      id: payload.changeId,
      owner: payload.owner,
      createdAt: Date.now(),
      url: location.href,
      title: document.title,
      lines,
      beyond,
      messages: messageTexts(),
      touched: new Set(),
      revealed: new Set(),
      lastMutationAt: Date.now(),
      observer: null,
    });
    return { documentId: documentId(), nextRef: refRegistry().next };
  }

  // CSS transitions and animations that are running and end within a
  // second: a page showing one has not reached the state it is moving to.
  // Endless ones, such as a spinner, never count.
  const ANIMATION_WAIT_MS = 1000;

  function finishingAnimations() {
    if (typeof document.getAnimations !== "function") {
      return 0;
    }
    try {
      return document.getAnimations().filter((animation) => {
        const end = animation.effect?.getComputedTiming?.().endTime;
        const now = animation.currentTime;
        const rate = animation.playbackRate;
        if (
          animation.playState !== "running" ||
          typeof end !== "number" ||
          typeof now !== "number" ||
          !rate
        ) {
          return false;
        }
        // Time left on the clock: played backwards, it ends at zero.
        const left = rate > 0 ? (end - now) / rate : now / -rate;
        return left <= ANIMATION_WAIT_MS;
      }).length;
    } catch {
      return 0;
    }
  }

  function changeStatus() {
    const states = changeStates();
    if (documentId() !== payload.documentId) {
      let watcher = states.get(payload.changeId);
      if (!watcher) {
        watcher = {
          id: payload.changeId,
          owner: payload.owner,
          createdAt: Date.now(),
          touched: new Set(),
          revealed: new Set(),
          lastMutationAt: Date.now(),
          observer: null,
        };
        startChangeTracking(watcher);
        stopWhenLeft(watcher);
      }
      return {
        document: "new",
        readyState: document.readyState,
        quietMs: Date.now() - watcher.lastMutationAt,
        timers: pendingTimers(watcher),
        animations: finishingAnimations(),
      };
    }
    const state = states.get(payload.changeId);
    if (!state) {
      return { document: "same", lost: true };
    }
    return {
      document: "same",
      quietMs: Date.now() - state.lastMutationAt,
      timers: pendingTimers(state),
      animations: finishingAnimations(),
    };
  }

  function changeStop() {
    const state = changeStates().get(payload.changeId);
    if (state) {
      stopChangeTracking(state);
    }
    return { stopped: Boolean(state) };
  }

  // Controls have lines of their own, and so do the headings in headings:
  // those whose line the report gives.
  function hasLine(element, headings) {
    return CONTROL_ROLES.includes(inferRole(element)) || headings.has(element);
  }

  // A heading's line gives its text when its name is that text, whole: not
  // an aria-label in its place, nor clipped.
  function lineGivesText(element) {
    const text = shownText(element);
    return (
      text.length <= SNAPSHOT_TEXT_LIMIT &&
      normalizeText(getAccessibleName(element)) === text
    );
  }

  // A list item wrapping a link says nothing the link's line does not.
  function onlyLineText(element, headings) {
    if (typeof element.querySelectorAll !== "function") {
      return false;
    }
    const lined = Array.from(element.querySelectorAll("*")).filter((node) =>
      hasLine(node, headings),
    );
    // A link inside a heading is read once, with the heading.
    const outer = lined.filter(
      (node) =>
        !lined.some(
          (other) =>
            other !== node &&
            headings.has(other) &&
            typeof other.contains === "function" &&
            other.contains(node),
        ),
    );
    if (outer.length === 0) {
      return false;
    }
    const lineText = outer
      .map((node) => normalizeText(getVisibleText(node)))
      .join(" ");
    return normalizeText(lineText) === shownText(element);
  }

  function insideLine(element, headings) {
    for (let node = element; node; node = node.parentElement) {
      if (hasLine(node, headings)) {
        return true;
      }
    }
    return false;
  }

  // The visible text of the outermost elements the action added, changed
  // the text of, or revealed, skipping what has a line in the diff:
  // controls, and the headings in headings. They are kept in the order the
  // page made them, while they fit in the budget.
  function addedText(state, headings) {
    const candidates = new Set(
      [...state.touched, ...state.revealed].filter(
        (element) => element.isConnected,
      ),
    );
    for (const [element, before] of state.messages) {
      const now = element.isConnected ? shownText(element) : "";
      if (now && now !== before) {
        candidates.add(element);
      }
    }
    const elements = Array.from(candidates);
    const outermost = elements.filter(
      (element) =>
        !elements.some(
          (other) =>
            other !== element &&
            typeof other.contains === "function" &&
            other.contains(element),
        ),
    );
    const items = [];
    let more = 0;
    let room = CHANGE_TEXT_BUDGET;
    for (const element of outermost) {
      if (insideLine(element, headings) || onlyLineText(element, headings)) {
        continue;
      }
      const text = clipText(shownText(element), CHANGE_TEXT_CHARS);
      if (!text || items.includes(text)) {
        continue;
      }
      // The "..." of a clipped text is not counted, so five texts of the
      // full length always fit.
      const size = Math.min(text.length, CHANGE_TEXT_CHARS);
      if (items.length >= CHANGE_TEXT_LIMIT || size > room) {
        more += 1;
        continue;
      }
      items.push(text);
      room -= size;
    }
    return { items, more };
  }

  function capLines(lines) {
    return {
      lines: lines.slice(0, CHANGE_LINE_LIMIT),
      more: Math.max(0, lines.length - CHANGE_LINE_LIMIT),
    };
  }

  function changeReport() {
    const page = { url: location.href, title: document.title };
    const state = changeStates().get(payload.changeId);
    if (documentId() !== payload.documentId) {
      if (state) {
        stopChangeTracking(state);
      }
      const { controls, moreControls, nextRef } = snapshotControls({
        headings: true,
        limit: payload.limit,
        locators: false,
      });
      return {
        newDocument: true,
        ...page,
        nodes: controls.map(formatSnapshotLine),
        more: moreControls,
        nextRef,
      };
    }
    if (!state) {
      return { lost: true, ...page };
    }

    if (state.observer) {
      const records = state.observer.takeRecords();
      if (records.length > 0) {
        recordMutations(state, records);
      }
    }
    stopChangeTracking(state);
    const registry = refRegistry();
    pruneRefs(registry);
    const after = changeSnapshot();
    const added = [];
    const updated = [];
    const removed = [];
    for (const [ref, line] of after.lines) {
      const before = state.lines.get(ref);
      if (before === undefined) {
        if (!state.beyond.has(registry.byRef.get(ref))) {
          added.push([ref, line]);
        }
      } else if (before !== line) {
        updated.push([ref, line]);
      }
    }
    // The headings whose text the report's added and updated lines give,
    // within their caps.
    const headings = new Set();
    for (const [ref] of [
      ...added.slice(0, CHANGE_LINE_LIMIT),
      ...updated.slice(0, CHANGE_LINE_LIMIT),
    ]) {
      const element = registry.byRef.get(ref);
      if (
        element &&
        inferRole(element) === "heading" &&
        lineGivesText(element)
      ) {
        headings.add(element);
      }
    }
    for (const [ref, line] of state.lines) {
      const element = registry.byRef.get(ref);
      if (!after.lines.has(ref) && !(element && after.beyond.has(element))) {
        removed.push(line);
      }
    }
    return {
      newDocument: false,
      ...page,
      urlChanged: page.url !== state.url,
      titleChanged: page.title !== state.title,
      added: capLines(added.map(([, line]) => line)),
      removed: capLines(removed),
      updated: capLines(updated.map(([, line]) => line)),
      text: addedText(state, headings),
      nextRef: registry.next,
    };
  }

  function describePage() {
    return {
      url: location.href,
      title: document.title,
      readyState: document.readyState,
      visibilityState: document.visibilityState,
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
        devicePixelRatio: window.devicePixelRatio,
      },
      scroll: {
        x: window.scrollX,
        y: window.scrollY,
      },
    };
  }

  function parseDocumentCookies() {
    const COOKIE_LIMIT = 100;
    const NAME_LIMIT = 120;
    const VALUE_LIMIT = 300;
    const cookieText =
      typeof document.cookie === "string" ? document.cookie.trim() : "";

    if (!cookieText) {
      return {
        totalEntries: 0,
        returnedEntries: 0,
        truncated: false,
        entries: [],
        source: "document.cookie",
      };
    }

    const rawEntries = cookieText
      .split(";")
      .map((entry) => entry.trim())
      .filter(Boolean);
    const entries = rawEntries.slice(0, COOKIE_LIMIT).map((entry) => {
      const separatorIndex = entry.indexOf("=");
      const name =
        separatorIndex === -1 ? entry : entry.slice(0, separatorIndex);
      const value =
        separatorIndex === -1 ? "" : entry.slice(separatorIndex + 1);
      return {
        name: clipText(name, NAME_LIMIT),
        value: clipText(value, VALUE_LIMIT),
      };
    });

    return {
      totalEntries: rawEntries.length,
      returnedEntries: entries.length,
      truncated: rawEntries.length > COOKIE_LIMIT,
      entries,
      source: "document.cookie",
    };
  }

  function snapshotStorage(storage, type) {
    const STORAGE_LIMIT = 100;
    const KEY_LIMIT = 200;
    const VALUE_LIMIT = 300;

    try {
      const totalEntries = storage.length;
      const entries = [];
      const limit = Math.min(totalEntries, STORAGE_LIMIT);

      for (let index = 0; index < limit; index += 1) {
        const key = storage.key(index);
        if (key === null) {
          continue;
        }

        entries.push({
          key: clipText(key, KEY_LIMIT),
          value: clipText(storage.getItem(key), VALUE_LIMIT),
        });
      }

      return {
        type,
        totalEntries,
        returnedEntries: entries.length,
        truncated: totalEntries > STORAGE_LIMIT,
        entries,
      };
    } catch (error) {
      return {
        type,
        totalEntries: 0,
        returnedEntries: 0,
        truncated: false,
        entries: [],
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  function summarizeStorage(storage, type) {
    const SAMPLE_LIMIT = 20;
    const KEY_LIMIT = 80;

    try {
      const totalEntries = storage.length;
      const sampleKeys = [];
      const limit = Math.min(totalEntries, SAMPLE_LIMIT);

      for (let index = 0; index < limit; index += 1) {
        const key = storage.key(index);
        if (key !== null) {
          sampleKeys.push(clipText(key, KEY_LIMIT));
        }
      }

      return {
        type,
        totalEntries,
        sampleKeys,
        truncated: totalEntries > SAMPLE_LIMIT,
      };
    } catch (error) {
      return {
        type,
        totalEntries: 0,
        sampleKeys: [],
        truncated: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  // The elements one part of a locator matches, in document order. scopes
  // are the elements the part before it matched (null for the whole page):
  // the part then looks inside them. Without all, the search stops at the
  // first match.
  function matchLocatorPart(part, scopes, all) {
    const candidates = () =>
      scopes
        ? scopes.flatMap((scope) => Array.from(scope.querySelectorAll("*")))
        : collectCandidates();
    const pick = (list, test) => {
      if (all) {
        return Array.from(new Set(list.filter(test)));
      }
      const first = list.find(test);
      return first ? [first] : [];
    };
    // A text is in every element around it too, so elements nested in one
    // another can all pass a text test. This keeps, for each innermost
    // element that passes, the innermost control or label around it that
    // passes too, or else the element itself: not the page's <main> or a
    // full-width <li> around a link, whose center can be empty. An element
    // that passes by more than its content (a name= match through
    // aria-label) is kept as well. In the order of the elements the text is
    // in; without all, the first.
    const pickInnermost = (list, test, byContent) => {
      let pool = list;
      if (!all) {
        const first = list.find(test);
        if (!first) {
          return [];
        }
        // No element before the first passes, so the first innermost one
        // is inside it.
        pool =
          typeof first.querySelectorAll === "function"
            ? [first, ...first.querySelectorAll("*")]
            : [first];
      }
      const matches = new Set(pool.filter(test));
      const around = new Set();
      for (const element of matches) {
        for (
          let parent = element.parentElement;
          parent && !around.has(parent);
          parent = parent.parentElement
        ) {
          around.add(parent);
        }
      }
      const picked = new Set();
      for (const element of matches) {
        if (around.has(element) && byContent(element)) {
          continue;
        }
        let target = element;
        for (
          let node = element;
          node && matches.has(node);
          node = node.parentElement
        ) {
          // A label forwards a click to its control, and name= maps it to
          // the control.
          if (
            node.tagName === "LABEL" ||
            CONTROL_ROLES.includes(inferRole(node))
          ) {
            target = node;
            break;
          }
        }
        picked.add(target);
        if (!all) {
          break;
        }
      }
      return Array.from(picked);
    };
    // Prefers elements that pass exact; falls back to those that pass loose.
    const pickEither = (list, exact, loose, byContent = () => true) => {
      const matches = pickInnermost(list, exact, byContent);
      return matches.length > 0
        ? matches
        : pickInnermost(list, loose, byContent);
    };

    // A ref: ref=e3, or the bare e3 the snapshot prints. An element named
    // e3 is legal HTML but no real page's; css=e3 selects one by its tag.
    const bareRef = /^e\d+$/.test(part);
    if (bareRef || part.startsWith("ref=")) {
      const query = bareRef ? part : part.slice(4).trim();
      if (scopes) {
        return {
          strategy: "ref",
          query,
          elements: [],
          error: "ref= can only start a locator",
        };
      }
      const { element, error } = resolveRef(query);
      return {
        strategy: "ref",
        query,
        elements: element ? [element] : [],
        ...(error ? { error } : {}),
      };
    }

    if (part.startsWith("has-text=")) {
      const query = normalizeText(part.slice(9));
      if (!scopes) {
        return {
          strategy: "has-text",
          query,
          elements: [],
          error:
            "has-text= filters the elements of the locator before it, for example tr >> has-text=Foo",
        };
      }
      return {
        strategy: "has-text",
        query,
        elements: pick(scopes, (element) =>
          normalizeText(getVisibleText(element)).includes(query),
        ),
      };
    }

    if (part.startsWith("text=")) {
      const query = normalizeText(part.slice(5));
      return {
        strategy: "text",
        query,
        elements: pickEither(
          candidates(),
          (element) =>
            isVisible(element) &&
            normalizeText(getVisibleText(element)) === query,
          (element) => {
            const text = normalizeText(getVisibleText(element));
            return isVisible(element) && text && text.includes(query);
          },
        ),
      };
    }

    if (part.startsWith("role=")) {
      const { role, name } = parseRoleLocator(part.slice(5).trim());
      return {
        strategy: "role",
        role,
        name,
        elements: pick(candidates(), (element) => {
          const elementRole = normalizeText(inferRole(element) ?? "");
          if (!elementRole || elementRole !== role) {
            return false;
          }
          if (!name) {
            return true;
          }
          const accessibleName = normalizeText(getAccessibleName(element));
          return accessibleName === name || accessibleName.includes(name);
        }),
      };
    }

    if (part.startsWith("name=")) {
      const query = normalizeText(part.slice(5));
      const found = pickEither(
        candidates(),
        (element) =>
          isVisible(element) &&
          normalizeText(getAccessibleName(element)) === query,
        (element) => {
          const accessibleName = normalizeText(getAccessibleName(element));
          return (
            isVisible(element) &&
            accessibleName &&
            accessibleName.includes(query)
          );
        },
        // Named by its text, which is also in what is inside it, and not
        // by an attribute or a label.
        (element) => getOwnName(element) === null,
      );
      // A label's text names its control, so act on the control when it is
      // visible; a styled checkbox hides its input and leaves the label.
      // Inside a scope, only a control that is inside it too.
      return {
        strategy: "name",
        query,
        elements: Array.from(
          new Set(
            found.map((element) =>
              element.tagName === "LABEL" &&
              element.control &&
              isVisible(element.control) &&
              (!scopes ||
                scopes.some((scope) => scope.contains(element.control)))
                ? element.control
                : element,
            ),
          ),
        ),
      };
    }

    const cssSelector = part.startsWith("css=") ? part.slice(4) : part;
    try {
      const roots = scopes ?? [document];
      const elements =
        all || scopes
          ? Array.from(
              new Set(
                roots.flatMap((root) =>
                  Array.from(root.querySelectorAll(cssSelector)),
                ),
              ),
            )
          : [document.querySelector(cssSelector)].filter(Boolean);
      return { strategy: "css", query: cssSelector, elements };
    } catch (error) {
      return {
        strategy: "css",
        query: cssSelector,
        elements: [],
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  // Splits a locator at each >> that has whitespace on both sides. One
  // inside square brackets belongs to a quoted value, as in
  // [title="a >> b"] or role=button[name="a >> b"], and is left alone;
  // quotes only count there, so an apostrophe in text=Don't is just text.
  function splitLocatorParts(locator) {
    const parts = [];
    let start = 0;
    let depth = 0;
    let quote = null;
    for (let index = 0; index < locator.length; index += 1) {
      const char = locator[index];
      if (quote) {
        if (char === "\\") {
          index += 1;
        } else if (char === quote) {
          quote = null;
        }
      } else if (char === "[") {
        depth += 1;
      } else if (char === "]") {
        depth = Math.max(0, depth - 1);
      } else if (depth > 0 && (char === '"' || char === "'")) {
        quote = char;
      } else if (depth === 0 && char === ">" && locator[index + 1] === ">") {
        const before = /\s$/.test(locator.slice(start, index));
        const after = /^\s/.test(locator.slice(index + 2));
        if (before && after && locator.slice(start, index).trim()) {
          parts.push(locator.slice(start, index).trim());
          start = index + 2;
          index += 1;
        }
      }
    }
    parts.push(locator.slice(start).trim());
    return parts;
  }

  // Resolves a locator to its elements. a >> b looks for b inside the
  // elements a matches, and has-text= keeps the ones containing a text, so
  // tr >> has-text=Ada >> text=Delete is the Delete button of Ada's row.
  // Without all, only the first element is looked for.
  function resolveLocatorAll(rawLocator, all = true) {
    const locator = typeof rawLocator === "string" ? rawLocator.trim() : "";
    if (!locator) {
      throw new Error("selector must be a non-empty string");
    }

    const parts = splitLocatorParts(locator);
    if (parts.length === 1) {
      return { locator, ...matchLocatorPart(locator, null, all) };
    }

    let scopes = null;
    for (const [index, part] of parts.entries()) {
      const last = index === parts.length - 1;
      const matched = part
        ? matchLocatorPart(part, scopes, all || !last)
        : { elements: [], error: "empty part" };
      if (matched.error) {
        return {
          locator,
          strategy: "chain",
          query: locator,
          elements: [],
          error: 'Part "' + part + '" of the locator: ' + matched.error,
        };
      }
      scopes = matched.elements;
      if (scopes.length === 0) {
        break;
      }
    }
    return { locator, strategy: "chain", query: locator, elements: scopes };
  }

  function resolveLocator(rawLocator) {
    const { elements, ...resolved } = resolveLocatorAll(rawLocator, false);
    return { ...resolved, element: elements[0] ?? null };
  }

  function ensureResolved(rawLocator) {
    const resolved = resolveLocator(rawLocator);
    if (resolved.error) {
      return {
        browserFamily: payload.browserFamily,
        selector: rawLocator,
        found: false,
        locator: summarizeLocator(resolved),
        error: resolved.error,
      };
    }

    if (!resolved.element) {
      return {
        browserFamily: payload.browserFamily,
        selector: rawLocator,
        found: false,
        locator: summarizeLocator(resolved),
      };
    }

    return resolved;
  }

  function dispatchInputEvents(element) {
    element.dispatchEvent(
      new Event("input", { bubbles: true, composed: true }),
    );
    element.dispatchEvent(
      new Event("change", { bubbles: true, composed: true }),
    );
  }

  // Assigning element.value directly also updates the value tracker React
  // keeps on the instance, so React would treat the next input event as a
  // no-op. The prototype setter bypasses that tracker.
  function setNativeValue(element, value) {
    const prototype = Object.getPrototypeOf(element);
    const descriptor = prototype
      ? Object.getOwnPropertyDescriptor(prototype, "value")
      : null;
    if (descriptor?.set) {
      descriptor.set.call(element, value);
    } else {
      element.value = value;
    }
  }

  function maybeScrollIntoView(element) {
    if (!element || payload.scrollIntoView === false) {
      return;
    }

    element.scrollIntoView({
      block: "center",
      inline: "center",
      behavior: "instant",
    });
  }

  // The element under a point, short: a ref to act on it again, and its
  // role and name when it has a role (a plain element's name would be all
  // of its text).
  function describePointTarget(element) {
    const target = { ref: refFor(element), ...summarizeTarget(element) };
    const role = inferRole(element);
    if (role) {
      target.role = role;
      const name = normalizeText(getAccessibleName(element));
      if (name) {
        target.name = clipText(name, SNAPSHOT_TEXT_LIMIT);
      }
    }
    if (isDisabled(element)) {
      target.disabled = true;
    }
    return target;
  }

  // Firefox starts a native HTML5 drag from WebDriver input but does not
  // finish it, so there an HTML5 drag runs as drag events dispatched here,
  // sharing one DataTransfer as a real drag would. The events are untrusted.
  // check only says whether the element under from is HTML5-draggable.
  function allowedOperations(allowed) {
    if (allowed === "all" || allowed === "uninitialized") {
      return ["copy", "link", "move"];
    }
    return ["copy", "link", "move"].filter((operation) =>
      allowed.toLowerCase().includes(operation),
    );
  }

  // Load timing, the Web Vitals the browser exposes, long tasks, and the
  // heaviest resources. LCP, layout shifts, interactions, and long tasks
  // are only readable through buffered observers, which deliver after a
  // task, hence the short wait. Ratings follow the Web Vitals thresholds.
  const VITAL_THRESHOLDS = {
    ttfb: [800, 1800],
    fcp: [1800, 3000],
    lcp: [2500, 4000],
    cls: [0.1, 0.25],
    inp: [200, 500],
  };

  function rated(name, value) {
    if (value === null || value === undefined) {
      return null;
    }
    const [good, poor] = VITAL_THRESHOLDS[name];
    const rating =
      value <= good ? "good" : value <= poor ? "needs-improvement" : "poor";
    return {
      value:
        name === "cls" ? Math.round(value * 1000) / 1000 : Math.round(value),
      rating,
    };
  }

  function observeBuffered(type) {
    return new Promise((resolve) => {
      if (
        typeof PerformanceObserver !== "function" ||
        !PerformanceObserver.supportedEntryTypes?.includes(type)
      ) {
        resolve(null);
        return;
      }
      const entries = [];
      let observer;
      try {
        observer = new PerformanceObserver((list) =>
          entries.push(...list.getEntries()),
        );
        observer.observe({
          type,
          buffered: true,
          ...(type === "event" ? { durationThreshold: 16 } : {}),
        });
      } catch {
        resolve(null);
        return;
      }
      setTimeout(() => {
        entries.push(...observer.takeRecords());
        observer.disconnect();
        resolve(entries);
      }, 50);
    });
  }

  // The largest sum of layout shifts in a session window, as the Web
  // Vitals library computes it: a shift joins the window when it is less
  // than 1 s after the previous one and less than 5 s after the first;
  // shifts right after input do not count.
  function cumulativeLayoutShift(shifts) {
    let worst = 0;
    let windowValue = 0;
    let first = null;
    let previous = null;
    for (const shift of shifts) {
      if (shift.hadRecentInput) {
        continue;
      }
      if (
        windowValue &&
        shift.startTime - previous.startTime < 1000 &&
        shift.startTime - first.startTime < 5000
      ) {
        windowValue += shift.value;
      } else {
        windowValue = shift.value;
        first = shift;
      }
      previous = shift;
      worst = Math.max(worst, windowValue);
    }
    return worst;
  }

  function describeEntryElement(element) {
    if (!element) {
      return null;
    }
    const id = element.id ? "#" + element.id : "";
    const text = clipText(normalizeText(getVisibleText(element)), 60);
    return element.tagName.toLowerCase() + id + (text ? ' "' + text + '"' : "");
  }

  async function performanceReport() {
    const round = (value) =>
      value === null || value === undefined ? null : Math.round(value);
    const nav = performance.getEntriesByType("navigation")[0] ?? null;
    const fcp = performance.getEntriesByName("first-contentful-paint")[0];
    // After a back/forward-cache restore, only what came after it counts,
    // and the load metrics of the earlier visit do not apply.
    const recorder = window[Symbol.for("mcp-browser-dev-tools.inputRecorder")];
    const restoredAt = recorder?.restoredAt ?? null;
    const since = (entries) =>
      entries && restoredAt !== null
        ? entries.filter((entry) => (entry.startTime ?? 0) >= restoredAt)
        : entries;
    const [lcps, shifts, events, longTasks] = (
      await Promise.all(
        ["largest-contentful-paint", "layout-shift", "event", "longtask"].map(
          observeBuffered,
        ),
      )
    ).map(since);
    // A prerendered page's times count from when it was shown.
    const activation = nav?.activationStart || 0;
    const fromActivation = (time) =>
      time === undefined || time === null || restoredAt !== null
        ? null
        : Math.max(0, time - activation);
    const lcp = lcps?.at(-1) ?? null;

    // INP as the Web Vitals library estimates it: each interaction (a click,
    // tap, or key press) by its longest event, then the one at the 98th
    // percentile of the page's interactions, which drops one outlier per 50.
    // Browsers buffer only events of 104 ms or more from before the
    // observer, so faster interactions are not seen.
    const interactions = new Map();
    for (const event of events ?? []) {
      if (event.interactionId) {
        interactions.set(
          event.interactionId,
          Math.max(interactions.get(event.interactionId) ?? 0, event.duration),
        );
      }
    }
    const durations = Array.from(interactions.values()).sort((x, y) => y - x);
    // Counted from the restore, after one.
    const interactionCount = Math.max(
      (performance.interactionCount ?? 0) -
        (restoredAt !== null ? (recorder.interactionsBeforeRestore ?? 0) : 0),
      durations.length,
    );
    const inp = durations.length
      ? durations[
          Math.min(durations.length - 1, Math.floor(interactionCount / 50))
        ]
      : null;

    const resources = performance.getEntriesByType("resource");
    const byType = {};
    for (const entry of resources) {
      const type = entry.initiatorType || "other";
      byType[type] ??= { count: 0, transferBytes: 0 };
      byType[type].count += 1;
      byType[type].transferBytes += entry.transferSize || 0;
    }

    return {
      browserFamily: payload.browserFamily,
      url: location.href,
      navigation: nav
        ? {
            type: nav.type,
            protocol: nav.nextHopProtocol || null,
            redirects: nav.redirectCount,
            domContentLoadedMs: round(nav.domContentLoadedEventEnd),
            loadMs: round(nav.loadEventEnd) || null,
            transferBytes: nav.transferSize ?? null,
          }
        : null,
      vitals: {
        ttfb: rated("ttfb", fromActivation(nav?.responseStart)),
        fcp: rated("fcp", fromActivation(fcp?.startTime)),
        lcp: lcp
          ? {
              ...rated("lcp", Math.max(0, lcp.startTime - activation)),
              element: describeEntryElement(lcp.element),
              url: lcp.url ? clipText(lcp.url, 120) : null,
            }
          : null,
        cls: shifts ? rated("cls", cumulativeLayoutShift(shifts)) : null,
        inp:
          inp === null
            ? null
            : {
                ...rated("inp", inp),
                slowestMs: Math.round(durations[0]),
                interactions: interactionCount,
              },
      },
      ...(restoredAt !== null ? { restoredFromCache: true } : {}),
      longTasks: longTasks
        ? {
            count: longTasks.length,
            totalMs: round(
              longTasks.reduce((sum, task) => sum + task.duration, 0),
            ),
            longestMs: round(
              Math.max(0, ...longTasks.map((task) => task.duration)),
            ),
          }
        : null,
      resources: {
        count: resources.length,
        transferBytes: resources.reduce(
          (sum, entry) => sum + (entry.transferSize || 0),
          0,
        ),
        byType,
        slowest: resources
          .slice()
          .sort((a, b) => b.duration - a.duration)
          .slice(0, 5)
          .map((entry) => ({
            url: clipText(entry.name, 120),
            type: entry.initiatorType || "other",
            durationMs: round(entry.duration),
            transferBytes: entry.transferSize ?? null,
          })),
      },
    };
  }

  // upload_file takes the file input itself, a <label> for one, or an
  // element with one inside (a styled upload area). The input is left on
  // the window under the upload's token for the server to take a handle
  // to, since only the browser protocol can set files.
  const FILE_TARGET_KEY = "__mcpBrowserDevToolsFileTargets";

  function fileInput() {
    const resolved = ensureResolved(payload.selector);
    if (!resolved.element) {
      return resolved;
    }
    const element = resolved.element;
    const isFileInput = (node) =>
      node?.tagName === "INPUT" && node.type === "file";
    const input = isFileInput(element)
      ? element
      : isFileInput(element.control)
        ? element.control
        : (element.querySelector?.('input[type="file"]') ?? null);
    const result = {
      browserFamily: payload.browserFamily,
      selector: payload.selector,
      found: true,
      fileInput: Boolean(input),
    };
    if (!input) {
      return result;
    }
    // Clearing is done here, so both browsers fire input and change.
    if (payload.clear) {
      input.value = "";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
      return { ...result, cleared: true };
    }
    (window[FILE_TARGET_KEY] ?? defineHidden(FILE_TARGET_KEY, new Map())).set(
      payload.token,
      input,
    );
    return {
      ...result,
      multiple: Boolean(input.multiple),
      accept: input.accept || null,
      disabled: isDisabled(input),
    };
  }

  // The operation the browser proposes on dragenter and dragover for the
  // operations the source allows, per the HTML drag-and-drop model.
  function defaultDropEffect(allowed, isLink) {
    if (allowed === "none") {
      return "none";
    }
    if (allowed === "link" || allowed === "linkMove") {
      return "link";
    }
    if (allowed === "move") {
      return "move";
    }
    if (allowed === "uninitialized" && isLink) {
      return "link";
    }
    return "copy";
  }

  function html5Drag() {
    const draggable = hitTest(payload.from)?.closest?.(
      '[draggable="true"], a[href]:not([draggable="false"]), img:not([draggable="false"])',
    );
    if (!draggable || payload.check) {
      return { html5: Boolean(draggable) };
    }
    const dataTransfer = new DataTransfer();
    // As in a real drag, dragstart handlers may say which operations they
    // allow, and the browser fills in a link's or image's URL first.
    dataTransfer.effectAllowed = "uninitialized";
    const url =
      draggable.tagName === "A"
        ? draggable.href
        : draggable.tagName === "IMG"
          ? draggable.src
          : null;
    if (url) {
      dataTransfer.setData("text/uri-list", url);
      dataTransfer.setData("text/plain", url);
    }
    const fire = (element, type, point) =>
      element.dispatchEvent(
        new DragEvent(type, {
          bubbles: true,
          cancelable: true,
          composed: true,
          clientX: point.x,
          clientY: point.y,
          dataTransfer,
        }),
      );
    if (!fire(draggable, "dragstart", payload.from)) {
      return { html5: true, dropped: false, canceled: true };
    }
    fire(draggable, "drag", payload.from);
    // Read after dragstart, whose handlers may have changed what is there.
    const target = hitTest(payload.to) ?? document.body;
    const effect = defaultDropEffect(
      dataTransfer.effectAllowed,
      draggable.tagName === "A",
    );
    dataTransfer.dropEffect = effect;
    fire(target, "dragenter", payload.to);
    dataTransfer.dropEffect = effect;
    // A target accepts by canceling dragover with an operation the source
    // allows, and takes the drop by canceling drop; otherwise the source
    // sees dropEffect none, as after a real drop nobody took.
    const accepted =
      !fire(target, "dragover", payload.to) &&
      allowedOperations(dataTransfer.effectAllowed).includes(
        dataTransfer.dropEffect,
      );
    const dropped = accepted && !fire(target, "drop", payload.to);
    if (!accepted) {
      fire(target, "dragleave", payload.to);
    }
    if (!dropped) {
      dataTransfer.dropEffect = "none";
    }
    fire(draggable, "dragend", payload.to);
    return { html5: true, dropped };
  }

  function summarizeTarget(element) {
    return element
      ? {
          tagName: element.tagName,
          id: element.getAttribute("id"),
          className: element.getAttribute("class"),
        }
      : null;
  }

  function getDeepActiveElement() {
    let active = document.activeElement;
    while (active?.shadowRoot?.activeElement) {
      active = active.shadowRoot.activeElement;
    }
    return active;
  }

  function focusElement(element) {
    if (typeof element.focus === "function") {
      element.focus();
    }

    const active = getDeepActiveElement();
    return Boolean(
      active &&
      (active === element ||
        (element.isContentEditable &&
          typeof active.contains === "function" &&
          active.contains(element))),
    );
  }

  function findClickablePoint(element) {
    const rects =
      typeof element.getClientRects === "function"
        ? Array.from(element.getClientRects())
        : [];
    if (rects.length === 0) {
      rects.push(element.getBoundingClientRect());
    }

    for (const rect of rects) {
      const left = Math.max(rect.left, 0);
      const top = Math.max(rect.top, 0);
      const right = Math.min(rect.right, window.innerWidth);
      const bottom = Math.min(rect.bottom, window.innerHeight);
      if (right - left >= 1 && bottom - top >= 1) {
        return { x: (left + right) / 2, y: (top + bottom) / 2 };
      }
    }

    return null;
  }

  function hitTest(point) {
    let hit = document.elementFromPoint(point.x, point.y);
    while (hit?.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(point.x, point.y);
      if (!inner || inner === hit) {
        break;
      }
      hit = inner;
    }
    return hit;
  }

  function receivesPointerAt(element, hit) {
    for (let node = hit; node; node = node.parentNode ?? node.host ?? null) {
      if (node === element) {
        return true;
      }
    }

    // Styled checkboxes often hide the input behind its <label>, which
    // forwards the click to the control.
    const label =
      typeof hit?.closest === "function" ? hit.closest("label") : null;
    return Boolean(label && label.control === element);
  }

  // Tells input the browser silently dropped apart from input the page
  // received, from the trusted events inputRecorder counted between arming
  // the probe and reading it. A recorder installed when the document started
  // runs before every page listener, so no count means nothing arrived. One
  // installed later can miss events that earlier page listeners stopped, so
  // a click also counts as delivered when the element under the pointer
  // becomes hovered (in Chrome, only in a document that was shown when the
  // click was aimed), and typing when the field's content changes: the
  // browser does both before any page listener runs.
  const INPUT_PROBE_KEY = Symbol.for("mcp-browser-dev-tools.inputProbe");
  const INPUT_RECORDER_KEY = Symbol.for("mcp-browser-dev-tools.inputRecorder");

  // Input aimed at a frame goes to the frame's own document, whose events
  // this window does not see.
  function hostsDocument(element) {
    return ["IFRAME", "FRAME", "OBJECT", "EMBED"].includes(element?.tagName);
  }

  function isHovered(element) {
    try {
      return element.matches(":hover");
    } catch {
      return false;
    }
  }

  function editedContent(element) {
    if (!element) {
      return null;
    }
    return typeof element.value === "string"
      ? element.value
      : element.textContent;
  }

  function armInputProbe(token, kind, options = {}) {
    const recorder = window[INPUT_RECORDER_KEY];
    if (!recorder) {
      delete window[INPUT_PROBE_KEY];
      return;
    }
    // Hovering shows only that the pointer moved there, and in Chrome a
    // tab that is not in front gets the move without the press: in a
    // document that is not shown, it is no sign of a click there.
    const moveOnly =
      payload.browserFamily !== "firefox" &&
      document.visibilityState === "hidden";
    const hovered = moveOnly ? null : (options.pointerAt ?? null);
    window[INPUT_PROBE_KEY] = {
      token,
      kind,
      count: recorder[kind],
      early: recorder.early,
      element: options.element ?? null,
      locator: options.locator ?? null,
      hovered: hovered && !isHovered(hovered) ? hovered : null,
      edited: options.edited ?? null,
      content: editedContent(options.edited),
    };
  }

  // Unarmed means delivery cannot be checked, for example after the page
  // navigated. conclusive says whether "not delivered" can be trusted.
  function readInputProbe(token, disarm) {
    const probe = window[INPUT_PROBE_KEY];
    const recorder = window[INPUT_RECORDER_KEY];
    if (!probe || probe.token !== token || !recorder) {
      return { armed: false, delivered: false, conclusive: false };
    }
    const delivered =
      recorder[probe.kind] > probe.count ||
      Boolean(probe.hovered && isHovered(probe.hovered)) ||
      (probe.edited !== null && editedContent(probe.edited) !== probe.content);
    if (disarm || delivered) {
      delete window[INPUT_PROBE_KEY];
    }
    return {
      armed: true,
      delivered,
      conclusive: probe.early,
      node:
        delivered && probe.element?.isConnected
          ? describeElement(probe.element, probe.locator)
          : null,
    };
  }

  // Whether the page renders the element at all. innerText falls back to the
  // raw text content for an element inside display: none, which the page
  // does not show; unlike isVisible, size and pointer events do not matter.
  function isRendered(element) {
    for (let node = element; node; node = node.parentElement) {
      if (getComputedStyle(node).display === "none") {
        return false;
      }
    }
    return true;
  }

  // Rendered and not hidden by visibility, for choosing the main content and
  // links; computed visibility already reflects hidden ancestors.
  function isShown(element) {
    const visibility = getComputedStyle(element).visibility;
    return (
      isRendered(element) &&
      visibility !== "hidden" &&
      visibility !== "collapse"
    );
  }

  // Readable text of one element, or of the page's main content: main or
  // role=main, else a single article, else the body. Lines keep their
  // breaks with runs of spaces and blank lines collapsed.
  function readText() {
    let root;
    let source;
    if (payload.selector) {
      const resolved = ensureResolved(payload.selector);
      if (!resolved.element) {
        return resolved;
      }
      root = resolved.element;
      source = "selector";
    } else {
      const main = [...document.querySelectorAll("main, [role=main]")].find(
        isShown,
      );
      const articles = [...document.querySelectorAll("article")].filter(
        isShown,
      );
      if (main) {
        root = main;
        source = "main";
      } else if (articles.length === 1) {
        root = articles[0];
        source = "article";
      } else {
        root = document.body ?? document.documentElement;
        source = "body";
      }
    }

    const shown = source !== "selector" || isRendered(root);
    const raw = !shown
      ? ""
      : typeof root.innerText === "string"
        ? root.innerText
        : root.textContent;
    const text = (raw ?? "")
      .split("\n")
      .map((line) => line.replace(/[ \t\u00a0]+/g, " ").trim())
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    const result = {
      browserFamily: payload.browserFamily,
      url: location.href,
      title: document.title,
      source,
      ...(payload.selector
        ? { selector: payload.selector, found: true, visible: shown }
        : {}),
      text: text.slice(0, payload.maxChars),
      totalChars: text.length,
      truncated: text.length > payload.maxChars,
    };

    if (payload.links) {
      const seen = new Set();
      const links = [];
      for (const anchor of root.querySelectorAll("a[href]")) {
        const href = anchor.href;
        if (!/^https?:/i.test(href) || seen.has(href) || !isShown(anchor)) {
          continue;
        }
        seen.add(href);
        links.push({
          text: normalizeText(
            anchor.innerText || anchor.getAttribute("aria-label") || "",
          ),
          href,
        });
      }
      result.links = links.slice(0, payload.maxLinks);
      result.moreLinks = Math.max(0, links.length - payload.maxLinks);
    }

    return result;
  }

  // run_steps handlers. A trigger's items are the elements its selector
  // matches that are rendered and not hidden; pointer-events: none does not
  // hide one, since an overlay's wrapper often has it.
  const TRIGGER_ITEM_LIMIT = 500;
  const TRIGGER_FIELD_CHARS = 2000;
  const TRIGGER_KEY_CHARS = 200;

  function isTriggerItem(element) {
    return isShown(element) && element.getClientRects().length > 0;
  }

  // The first element a locator matches among an element's descendants.
  function resolveInside(element, rawLocator) {
    const parts = splitLocatorParts(String(rawLocator).trim());
    let scopes = [element];
    for (const [index, part] of parts.entries()) {
      const matched = part
        ? matchLocatorPart(part, scopes, index < parts.length - 1)
        : { elements: [], error: "empty part" };
      if (matched.error) {
        return { element: null, error: matched.error };
      }
      scopes = matched.elements;
      if (scopes.length === 0) {
        break;
      }
    }
    return { element: scopes[0] ?? null };
  }

  // Each field is the text, with whitespace collapsed, or an attribute, of
  // the item or of the first element a selector finds inside it; null when
  // that element or attribute is missing. A password's value and text stay
  // in the page.
  function readItemFields(element, fields) {
    const values = {};
    for (const [name, spec] of Object.entries(fields)) {
      let target = element;
      if (spec.selector) {
        const inside = resolveInside(element, spec.selector);
        if (inside.error) {
          return { error: "field " + name + ": " + inside.error };
        }
        target = inside.element;
      }
      let value = null;
      if (target && !isPassword(target)) {
        value = spec.attr
          ? target.getAttribute(spec.attr)
          : normalizeText(getVisibleText(target));
      }
      values[name] = typeof value === "string" ? value : null;
    }
    return { values };
  }

  // What is sent back is cut; where and the key use the whole value.
  function clipFields(values) {
    return Object.fromEntries(
      Object.entries(values).map(([name, value]) => [
        name,
        typeof value === "string" ? value.slice(0, TRIGGER_FIELD_CHARS) : null,
      ]),
    );
  }

  // A long key is replaced by a 53-bit hash of it and its length.
  function triggerKey(parts) {
    const raw = JSON.stringify(parts);
    if (raw.length <= TRIGGER_KEY_CHARS) {
      return raw;
    }
    let high = 0xdeadbeef;
    let low = 0x41c6ce57;
    for (let index = 0; index < raw.length; index += 1) {
      const code = raw.charCodeAt(index);
      high = Math.imul(high ^ code, 2654435761);
      low = Math.imul(low ^ code, 1597334677);
    }
    high =
      Math.imul(high ^ (high >>> 16), 2246822507) ^
      Math.imul(low ^ (low >>> 13), 3266489909);
    low =
      Math.imul(low ^ (low >>> 16), 2246822507) ^
      Math.imul(high ^ (high >>> 13), 3266489909);
    const hash = 4294967296 * (2097151 & low) + (high >>> 0);
    return "#" + hash.toString(36) + ":" + raw.length;
  }

  // Whether an item passes the trigger's where, and its key: the values of
  // the key fields, or "presence" when any item counts as the same one. An
  // item missing a key field is invalid. values are the fields as read,
  // before where.
  function triggerItemState(element, trigger) {
    const { values, error } = readItemFields(element, trigger.fields);
    if (error) {
      return { error };
    }
    return valuesState(values, trigger);
  }

  // The same for values however they were read: from an element, or from
  // an entry of a list an endpoint answered with.
  function valuesState(values, trigger) {
    const passes = Object.entries(trigger.where ?? {}).every(([name, test]) => {
      const value = values[name];
      return (
        typeof value === "string" &&
        (typeof test.equals !== "string" || value === test.equals) &&
        (typeof test.includes !== "string" || value.includes(test.includes))
      );
    });
    if (!passes) {
      return { passes: false, values };
    }
    if (trigger.key === "presence") {
      return {
        passes: true,
        fields: clipFields(values),
        key: "presence",
        values,
      };
    }
    const parts = trigger.key.map((name) => values[name]);
    if (parts.some((part) => part === null)) {
      return { passes: true, invalid: true, values };
    }
    return {
      passes: true,
      fields: clipFields(values),
      key: triggerKey(parts),
      values,
    };
  }

  // One reading: for each trigger, the items that pass its where, one per
  // key (the first in document order), each with a ref the server acts
  // through. truncated says that more elements matched than were read, so
  // a key missing from the list is not known to be gone. With counts, also
  // how many elements were read, before where, and for each field how many
  // of them it read a value from: a selector that finds nothing shows
  // there, where where would hide it.
  // Whether this page is one the reading is pinned to: its origin, and
  // with urlPrefix the start of its URL.
  function outsidePin(pin = payload) {
    if (pin.origin && location.origin !== pin.origin) {
      return true;
    }
    if (!pin.urlPrefix) {
      return false;
    }
    // At or under the prefix's path, by whole segments: /mail/u/0 takes
    // /mail/u/0/inbox and not /mail/u/01. The server sends the prefix as
    // its origin followed by its path, so it is taken apart as text here.
    const origin = location.origin;
    const prefix = pin.urlPrefix;
    if (prefix.slice(0, origin.length + 1) !== origin + "/") {
      return true;
    }
    const path = prefix.slice(origin.length);
    const base = path.charAt(path.length - 1) === "/" ? path : path + "/";
    const here = location.pathname;
    return !(here === path || here.slice(0, base.length) === base);
  }

  function readTriggers() {
    // Pinned, a page outside the pin is not read at all.
    if (outsidePin()) {
      return {
        browserFamily: payload.browserFamily,
        documentId: documentId(),
        origin: location.origin,
        outside: true,
        triggers: [],
      };
    }
    pruneRefs(refRegistry());
    const triggers = payload.triggers.map((trigger) => {
      const { elements, ...resolved } = resolveLocatorAll(trigger.items);
      if (resolved.error) {
        return { name: trigger.name, error: resolved.error, items: [] };
      }
      const shown = elements.filter(isTriggerItem);
      const items = [];
      const keys = new Set();
      let invalid = 0;
      const read = shown.slice(0, TRIGGER_ITEM_LIMIT);
      // Counted only for a dry run: a live watch reads as before.
      const valuesRead = payload.counts
        ? Object.fromEntries(
            Object.keys(trigger.fields).map((name) => [name, 0]),
          )
        : {};
      for (const element of read) {
        const state = triggerItemState(element, trigger);
        if (state.error) {
          return { name: trigger.name, error: state.error, items: [] };
        }
        if (payload.counts) {
          for (const name of Object.keys(valuesRead)) {
            if (state.values[name] !== null) {
              valuesRead[name] += 1;
            }
          }
        }
        if (!state.passes) {
          continue;
        }
        if (state.invalid) {
          invalid += 1;
          continue;
        }
        if (!keys.has(state.key)) {
          keys.add(state.key);
          items.push({
            ref: refFor(element),
            key: state.key,
            fields: state.fields,
          });
        }
      }
      return {
        name: trigger.name,
        invalid,
        truncated: shown.length > TRIGGER_ITEM_LIMIT,
        ...(payload.counts ? { read: read.length, valuesRead } : {}),
        items,
      };
    });
    return {
      browserFamily: payload.browserFamily,
      documentId: documentId(),
      origin: location.origin,
      triggers,
      nextRef: refRegistry().next,
    };
  }

  // What a path leads to in what an endpoint answered: by an object's own
  // members and a list's places, and nothing else.
  function walkPath(value, steps) {
    let at = value;
    for (const step of steps) {
      if (at === null || typeof at !== "object") {
        return undefined;
      }
      if (
        Array.isArray(at) !== (typeof step === "number") ||
        !Object.prototype.hasOwnProperty.call(at, step)
      ) {
        return undefined;
      }
      at = at[step];
    }
    return at;
  }

  // For JSON.parse: a number stays only where the answer wrote it as a
  // whole number in digits, and it is held exactly. A fraction that
  // rounds to a whole number (1.0000000000000001), a number with an
  // exponent, and one too large are no value, so none can pass for
  // another entry's id. The browser gives the text a number was written
  // as; one that does not takes no number at all.
  function wholeNumbers(name, value, context) {
    if (typeof value !== "number") {
      return value;
    }
    return context &&
      typeof context.source === "string" &&
      /^-?(?:0|[1-9][0-9]*)$/.test(context.source) &&
      Number.isSafeInteger(value)
      ? value
      : undefined;
  }

  // A value an endpoint gave, as a field's text: a string, true or false,
  // or a whole number that is written out exactly. Anything else is no
  // value: an id that is a large number must be a string in the answer.
  function scalarText(value) {
    if (typeof value === "string") {
      return value;
    }
    if (typeof value === "boolean") {
      return String(value);
    }
    return typeof value === "number" && Number.isSafeInteger(value)
      ? String(value)
      : null;
  }

  // One reading of a trigger whose items are the entries of a list that
  // an endpoint of the page's own site answers with: asked for by this
  // page, with the session it is signed in with, by GET, and never
  // followed to another address. The answer is JSON of a size, read as
  // it arrives and given up beyond that. What comes back is a trigger's
  // reading as readTriggers gives it, without refs: there is no element.
  // What went wrong is said in words of this script's own, never the
  // endpoint's.
  async function readEndpoint() {
    const base = {
      browserFamily: payload.browserFamily,
      origin: location.origin,
    };
    // Pinned, a page outside the pin asks for nothing.
    if (outsidePin()) {
      return { ...base, outside: true };
    }
    const trigger = payload.trigger;
    let url;
    try {
      url = new URL(payload.url);
    } catch {
      return { ...base, failed: "its address cannot be read" };
    }
    if (url.origin !== location.origin || url.username || url.password) {
      return { ...base, failed: "it is not an address of this page's site" };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), payload.timeoutMs);
    try {
      const response = await fetch(url.href, {
        method: "GET",
        mode: "same-origin",
        credentials: "same-origin",
        // A redirect is a failed reading: where the answer came from
        // would be known only after the other address was asked.
        redirect: "error",
        cache: "no-store",
        referrerPolicy: "no-referrer",
        headers: { accept: "application/json" },
        signal: controller.signal,
      });
      if (response.status !== 200) {
        return {
          ...base,
          failed: "it answered with status " + response.status,
        };
      }
      const type = (response.headers.get("content-type") || "")
        .split(";")[0]
        .trim()
        .toLowerCase();
      if (!(
        type === "application/json" ||
        /^[a-z0-9.-]+\/[a-z0-9.+-]*\+json$/.test(type)
      )) {
        return { ...base, failed: "its answer is not JSON" };
      }
      const chunks = [];
      let bytes = 0;
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        bytes += value.byteLength;
        if (bytes > payload.maxBytes) {
          await reader.cancel();
          return { ...base, failed: "its answer is larger than is read" };
        }
        chunks.push(value);
      }
      const whole = new Uint8Array(bytes);
      let offset = 0;
      for (const chunk of chunks) {
        whole.set(chunk, offset);
        offset += chunk.byteLength;
      }
      let data;
      try {
        data = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(whole),
          wholeNumbers,
        );
      } catch {
        return { ...base, failed: "its answer is not JSON" };
      }
      // The page may have left while the answer came: then it is not
      // this reading's any more.
      if (outsidePin()) {
        return { ...base, outside: true, asked: true };
      }
      const list = walkPath(data, trigger.items);
      if (!Array.isArray(list)) {
        return { ...base, failed: "its answer has no list where items says" };
      }
      const items = [];
      const keys = new Set();
      let invalid = 0;
      const read = list.slice(0, TRIGGER_ITEM_LIMIT);
      const names = Object.keys(trigger.fields);
      const valuesRead = payload.counts
        ? Object.fromEntries(names.map((name) => [name, 0]))
        : {};
      for (const entry of read) {
        const values = {};
        for (const name of names) {
          values[name] = scalarText(walkPath(entry, trigger.fields[name]));
          if (payload.counts && values[name] !== null) {
            valuesRead[name] += 1;
          }
        }
        const state = valuesState(values, trigger);
        if (!state.passes) {
          continue;
        }
        if (state.invalid) {
          invalid += 1;
          continue;
        }
        if (!keys.has(state.key)) {
          keys.add(state.key);
          items.push({ key: state.key, fields: state.fields });
        }
      }
      return {
        ...base,
        trigger: {
          name: trigger.name,
          invalid,
          truncated: list.length > TRIGGER_ITEM_LIMIT,
          ...(payload.counts ? { read: read.length, valuesRead } : {}),
          items,
        },
      };
    } catch {
      return {
        ...base,
        failed: controller.signal.aborted
          ? "it did not answer in time"
          : "the request failed, or was sent on to another address",
      };
    } finally {
      clearTimeout(timer);
      // Whatever is still arriving is given up: an answer that was
      // refused for its status or its type is not read to its end.
      controller.abort();
    }
  }

  // An item seen in an earlier reading, as it is now: gone, or its fields
  // and key by the trigger given. With a condition, whether it holds for
  // the item, or for the first element its selector finds inside the item.
  function readTriggerItem() {
    // Pinned, nothing of a page outside the pin is read.
    if (outsidePin()) {
      return { browserFamily: payload.browserFamily, found: false };
    }
    const { element } = resolveRef(payload.ref);
    if (!element || !isTriggerItem(element)) {
      return { browserFamily: payload.browserFamily, found: false };
    }
    const result = {
      browserFamily: payload.browserFamily,
      found: true,
      documentId: documentId(),
    };
    if (payload.trigger) {
      const state = triggerItemState(element, payload.trigger);
      if (state.error) {
        return { ...result, error: state.error };
      }
      result.passes = state.passes === true && !state.invalid;
      result.key = state.key ?? null;
      result.fields = state.fields ?? null;
    }
    if (payload.condition) {
      const condition = payload.condition;
      let target = element;
      if (condition.selector) {
        const inside = resolveInside(element, condition.selector);
        if (inside.error) {
          return { ...result, error: inside.error };
        }
        target = inside.element;
      }
      const visible = Boolean(target) && isTriggerItem(target);
      const state = condition.state ?? "visible";
      result.matched =
        state === "hidden"
          ? !visible
          : (state === "present" ? Boolean(target) : visible) &&
            checkElementText(target, [condition])[0];
    }
    return result;
  }

  function outsidePinResult() {
    return {
      browserFamily: payload.browserFamily,
      selector: payload.selector,
      found: false,
      error:
        "the tab is outside the pages its watch is pinned to, so nothing is sent to it there",
    };
  }

  // On the tab of a watch that acts, a pointer is not aimed at a frame:
  // what is under it there is another document, which the pin says
  // nothing about.
  function refusedFrameTarget(hit) {
    return payload.actWithin && hostsDocument(hit)
      ? {
          browserFamily: payload.browserFamily,
          selector: payload.selector,
          found: false,
          error:
            "the tab belongs to a watch that acts, and nothing is sent into a frame there",
        }
      : null;
  }

  function runAction() {
    // On the tab of a watch that acts, nothing is aimed or set outside the
    // pages the watch is pinned to: the page may have moved on since the
    // item was last looked at.
    if (
      payload.actWithin &&
      [
        "pointer_target",
        "point_target",
        "prepare_type",
        "select",
        "focus",
        "html5_drag",
        "file_input",
      ].indexOf(payload.action) !== -1 &&
      outsidePin(payload.actWithin)
    ) {
      return outsidePinResult();
    }
    switch (payload.action) {
      case "read_text":
        return readText();
      case "triggers":
        return readTriggers();
      case "trigger_item":
        return readTriggerItem();
      case "endpoint":
        return readEndpoint();
      case "snapshot":
        return snapshotPage();
      case "query":
        return queryElements();
      case "change_baseline":
        return changeBaseline();
      case "change_status":
        return changeStatus();
      case "change_report":
        return changeReport();
      case "change_stop":
        return changeStop();
      case "controls_snapshot":
        return {
          browserFamily: payload.browserFamily,
          url: location.href,
          title: document.title,
          ...snapshotControls(),
        };
      case "page_state":
        return {
          browserFamily: payload.browserFamily,
          page: describePage(),
        };
      case "inspect": {
        const resolved = ensureResolved(payload.selector);
        if (!resolved.element) {
          return resolved;
        }

        maybeScrollIntoView(resolved.element);

        return {
          browserFamily: payload.browserFamily,
          selector: payload.selector,
          found: true,
          node: describeElement(resolved.element, resolved),
          ...(Array.isArray(payload.textChecks)
            ? {
                textMatches: checkElementText(
                  resolved.element,
                  payload.textChecks,
                ),
              }
            : {}),
        };
      }
      case "pointer_target": {
        const resolved = ensureResolved(payload.selector);
        if (!resolved.element) {
          return resolved;
        }

        maybeScrollIntoView(resolved.element);
        const point = findClickablePoint(resolved.element);
        const hit = point ? hitTest(point) : null;
        const intoFrame = refusedFrameTarget(hit);
        if (intoFrame) {
          return intoFrame;
        }
        const receivesEvents = Boolean(
          hit && receivesPointerAt(resolved.element, hit),
        );
        if (
          receivesEvents &&
          typeof payload.inputProbe === "string" &&
          !hostsDocument(hit) &&
          !isDisabled(resolved.element)
        ) {
          armInputProbe(payload.inputProbe, "pointer", {
            element: resolved.element,
            locator: resolved,
            pointerAt: hit,
          });
        }

        return {
          browserFamily: payload.browserFamily,
          selector: payload.selector,
          found: true,
          point,
          receivesEvents,
          obscuredBy: receivesEvents ? null : summarizeTarget(hit),
          node: describeElement(resolved.element, resolved),
        };
      }
      case "point_target": {
        // Coordinates are CSS pixels from the viewport's top-left corner, as
        // the browser's input takes them.
        const point = { x: Number(payload.x), y: Number(payload.y) };
        const result = {
          browserFamily: payload.browserFamily,
          point,
          viewport: { width: window.innerWidth, height: window.innerHeight },
        };
        if (
          !(point.x >= 0 && point.x < window.innerWidth) ||
          !(point.y >= 0 && point.y < window.innerHeight)
        ) {
          return {
            ...result,
            found: false,
            error:
              "Point (" +
              point.x +
              ", " +
              point.y +
              ") is outside the viewport (" +
              window.innerWidth +
              "x" +
              window.innerHeight +
              "); scroll first, or use a selector",
          };
        }
        const hit = hitTest(point);
        const intoFrame = refusedFrameTarget(hit);
        if (intoFrame) {
          return intoFrame;
        }
        if (
          hit &&
          typeof payload.inputProbe === "string" &&
          !hostsDocument(hit) &&
          !isDisabled(hit)
        ) {
          armInputProbe(payload.inputProbe, "pointer", {
            element: hit,
            pointerAt: hit,
          });
        }
        return {
          ...result,
          found: true,
          target: hit ? describePointTarget(hit) : null,
          nextRef: refRegistry().next,
        };
      }
      case "html5_drag":
        return html5Drag();
      case "file_input":
        return fileInput();
      case "performance":
        return performanceReport();
      case "input_probe":
        return readInputProbe(payload.token, payload.disarm === true);
      case "prepare_type": {
        const resolved = ensureResolved(payload.selector);
        if (!resolved.element) {
          return resolved;
        }

        const element = resolved.element;
        const clear = payload.clear !== false;
        maybeScrollIntoView(element);

        const isTextControl =
          element instanceof HTMLInputElement ||
          element instanceof HTMLTextAreaElement;
        if (!isEditable(element) || isDisabled(element)) {
          throw new Error("Resolved element is not editable");
        }
        if (element.readOnly === true) {
          throw new Error("Resolved element is read-only");
        }

        // Pickers such as date or color inputs do not accept typed text, so
        // their value is set directly.
        if (
          element instanceof HTMLInputElement &&
          VALUE_ONLY_INPUT_TYPES.includes((element.type || "").toLowerCase())
        ) {
          focusElement(element);
          // Focusing runs the page's own listeners, which may have moved
          // it on: asked once more before the value is set.
          if (payload.actWithin && outsidePin(payload.actWithin)) {
            return outsidePinResult();
          }
          setNativeValue(element, payload.text);
          dispatchInputEvents(element);
          return {
            browserFamily: payload.browserFamily,
            selector: payload.selector,
            found: true,
            method: "value",
            typedText: payload.text,
            node: describeElement(element, resolved),
          };
        }

        if (!focusElement(element)) {
          throw new Error("Could not focus the resolved element");
        }

        if (isTextControl) {
          if (clear) {
            element.select();
          } else {
            const end = element.value.length;
            try {
              element.setSelectionRange(end, end);
            } catch {
              // email and number inputs do not support selection ranges.
            }
          }
        } else {
          const range = document.createRange();
          range.selectNodeContents(element);
          if (!clear) {
            range.collapse(false);
          }
          const selection = window.getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
        }

        if (typeof payload.inputProbe === "string") {
          armInputProbe(payload.inputProbe, "keyboard", {
            element,
            locator: resolved,
            edited: element,
          });
        }

        return {
          browserFamily: payload.browserFamily,
          selector: payload.selector,
          found: true,
          method: "native",
          node: describeElement(element, resolved),
        };
      }
      case "select": {
        const resolved = ensureResolved(payload.selector);
        if (!resolved.element) {
          return resolved;
        }

        if (!(resolved.element instanceof HTMLSelectElement)) {
          throw new Error("Resolved element is not a <select>");
        }

        const option =
          Array.from(resolved.element.options).find(
            (candidate) =>
              (payload.value &&
                (candidate.value === payload.value ||
                  candidate.text === payload.value)) ||
              (payload.label &&
                normalizeText(candidate.text).includes(
                  normalizeText(payload.label),
                )),
          ) ?? null;

        if (!option) {
          throw new Error("No matching <option> found");
        }

        resolved.element.value = option.value;
        dispatchInputEvents(resolved.element);

        return {
          browserFamily: payload.browserFamily,
          selector: payload.selector,
          found: true,
          selectedValue: option.value,
          selectedLabel: option.text,
          node: describeElement(resolved.element, resolved),
        };
      }
      case "focus": {
        if (payload.selector) {
          const resolved = ensureResolved(payload.selector);
          if (!resolved.element) {
            return resolved;
          }

          maybeScrollIntoView(resolved.element);
          if (!focusElement(resolved.element)) {
            throw new Error("Could not focus the resolved element");
          }
        }

        const focused = getDeepActiveElement() ?? document.body;
        // Keys go to what has the focus, and in a frame that is another
        // document.
        const intoFrame = refusedFrameTarget(focused);
        if (intoFrame) {
          return intoFrame;
        }
        if (typeof payload.inputProbe === "string" && !hostsDocument(focused)) {
          armInputProbe(payload.inputProbe, "keyboard", {
            edited: isEditable(focused) ? focused : null,
          });
        }

        return {
          browserFamily: payload.browserFamily,
          selector: payload.selector ?? null,
          found: true,
          target: summarizeTarget(focused),
        };
      }
      case "scroll": {
        if (payload.selector) {
          const resolved = ensureResolved(payload.selector);
          if (!resolved.element) {
            return resolved;
          }

          resolved.element.scrollIntoView({
            block: payload.block || "center",
            inline: "nearest",
          });

          return {
            browserFamily: payload.browserFamily,
            selector: payload.selector,
            found: true,
            scrolled: true,
            node: describeElement(resolved.element, resolved),
          };
        }

        window.scrollBy({
          left: Number.isFinite(payload.deltaX) ? payload.deltaX : 0,
          top: Number.isFinite(payload.deltaY) ? payload.deltaY : 0,
          behavior: "instant",
        });

        return {
          browserFamily: payload.browserFamily,
          scrolled: true,
          pageXOffset: window.pageXOffset,
          pageYOffset: window.pageYOffset,
          viewport: {
            width: window.innerWidth,
            height: window.innerHeight,
          },
        };
      }
      case "network_snapshot": {
        const entries = [
          ...performance.getEntriesByType("navigation"),
          ...performance.getEntriesByType("resource"),
        ].map((entry, index) => ({
          requestId: `snapshot-${index + 1}-${entry.name || "entry"}`,
          url: entry.name || location.href,
          method: entry.entryType === "navigation" ? "GET" : "GET",
          resourceType: entry.initiatorType || entry.entryType || null,
          startedAt: entry.startTime ?? 0,
          completedAt: (entry.startTime ?? 0) + (entry.duration ?? 0),
          duration: entry.duration ?? null,
          transferSize:
            typeof entry.transferSize === "number" ? entry.transferSize : null,
          encodedBodySize:
            typeof entry.encodedBodySize === "number"
              ? entry.encodedBodySize
              : null,
          decodedBodySize:
            typeof entry.decodedBodySize === "number"
              ? entry.decodedBodySize
              : null,
        }));

        return {
          browserFamily: payload.browserFamily,
          entries,
        };
      }
      case "cookie_snapshot":
        return {
          browserFamily: payload.browserFamily,
          cookies: parseDocumentCookies(),
        };
      case "storage_snapshot":
        return {
          browserFamily: payload.browserFamily,
          storage: {
            localStorage: snapshotStorage(localStorage, "localStorage"),
            sessionStorage: snapshotStorage(sessionStorage, "sessionStorage"),
          },
        };
      case "debug_report": {
        const cookies = parseDocumentCookies();
        return {
          browserFamily: payload.browserFamily,
          page: describePage(),
          cookies: {
            totalEntries: cookies.totalEntries,
            returnedEntries: cookies.returnedEntries,
            truncated: cookies.truncated,
            sampleNames: cookies.entries.map((entry) => entry.name),
          },
          storage: {
            localStorage: summarizeStorage(localStorage, "localStorage"),
            sessionStorage: summarizeStorage(sessionStorage, "sessionStorage"),
          },
        };
      }
      case "restore_snapshot": {
        const snapshot = payload.snapshot ?? {};
        const clearStorage = payload.clearStorage === true;
        const snapshotUrl = snapshot.page?.url ?? null;
        const snapshotOrigin = snapshotUrl ? new URL(snapshotUrl).origin : null;
        const currentOrigin = location.origin;

        if (snapshotOrigin && snapshotOrigin !== currentOrigin) {
          throw new Error(
            "Snapshot origin " +
              snapshotOrigin +
              " does not match current origin " +
              currentOrigin,
          );
        }

        const restoreEntries = (storage, entries) => {
          const safeEntries = Array.isArray(entries)
            ? entries.slice(0, 100)
            : [];
          if (clearStorage) {
            storage.clear();
          }

          for (const entry of safeEntries) {
            if (!entry || typeof entry.key !== "string") {
              continue;
            }

            storage.setItem(
              entry.key,
              typeof entry.value === "string" ? entry.value : "",
            );
          }

          return safeEntries.length;
        };

        const restoreCookies = (entries) => {
          const safeEntries = Array.isArray(entries)
            ? entries.slice(0, 100)
            : [];
          for (const entry of safeEntries) {
            if (!entry || typeof entry.name !== "string") {
              continue;
            }

            const encodedName = encodeURIComponent(entry.name);
            const encodedValue = encodeURIComponent(
              typeof entry.value === "string" ? entry.value : "",
            );
            document.cookie =
              encodedName + "=" + encodedValue + "; path=/; SameSite=Lax";
          }

          return safeEntries.length;
        };

        return {
          browserFamily: payload.browserFamily,
          restoredAt: new Date().toISOString(),
          clearStorage,
          snapshotOrigin: snapshotOrigin ?? currentOrigin,
          currentOrigin,
          restored: {
            cookies: restoreCookies(snapshot.cookies?.entries),
            localStorage: restoreEntries(
              localStorage,
              snapshot.storage?.localStorage?.entries,
            ),
            sessionStorage: restoreEntries(
              sessionStorage,
              snapshot.storage?.sessionStorage?.entries,
            ),
          },
          page: describePage(),
        };
      }
      default:
        throw new Error(`Unsupported page action: ${payload.action}`);
    }
  }

  return runAction();
}

// Counts trusted pointer and keyboard events in the page from the moment it
// runs, for the input probe in pageScript. Registered to run when each new
// document starts (early), it sees every event before page listeners can
// stop it; run on a document that is already loaded, it misses what
// listeners added before it stop. Like pageScript, it is serialized with
// toString() and must not reference anything outside itself.
export function inputRecorder(early) {
  const key = Symbol.for("mcp-browser-dev-tools.inputRecorder");
  if (window[key]) {
    return;
  }
  const counts = { pointer: 0, keyboard: 0, early };
  const kinds = {
    pointer: ["pointerdown", "mousedown", "pointerup", "mouseup", "click"],
    keyboard: ["keydown", "keyup", "beforeinput", "input"],
  };
  for (const [kind, types] of Object.entries(kinds)) {
    for (const type of types) {
      window.addEventListener(
        type,
        (event) => {
          if (event.isTrusted) {
            counts[kind] += 1;
          }
        },
        true,
      );
    }
  }
  // A page restored from the back/forward cache keeps its window, and its
  // performance entries, from the earlier visit; the report measures from
  // the restore.
  window.addEventListener(
    "pageshow",
    (event) => {
      if (event.persisted) {
        counts.restoredAt = performance.now();
        counts.interactionsBeforeRestore = performance.interactionCount ?? 0;
      }
    },
    true,
  );
  Object.defineProperty(window, key, { value: counts });
}

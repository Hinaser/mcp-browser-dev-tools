import assert from "node:assert/strict";
import test from "node:test";

import { inputRecorder, pageScript } from "./page-script.mjs";

// Runs the page script's input probe against a bare window: an EventTarget
// that receives "trusted" keyboard events, standing in for the browser.
class TrustedEvent extends Event {
  get isTrusted() {
    return true;
  }
}

function withWindow(run) {
  const saved = { window: globalThis.window, document: globalThis.document };
  globalThis.window = new EventTarget();
  globalThis.document = { activeElement: null, body: null };
  try {
    return run(globalThis.window);
  } finally {
    globalThis.window = saved.window;
    globalThis.document = saved.document;
  }
}

function swallowKeys(target) {
  for (const type of ["keydown", "keyup", "beforeinput", "input"]) {
    target.addEventListener(
      type,
      (event) => event.stopImmediatePropagation(),
      true,
    );
  }
}

const arm = (token) => pageScript({ action: "focus", inputProbe: token });
const read = (token, disarm = false) =>
  pageScript({ action: "input_probe", token, disarm });

test("an early recorder counts input that page listeners stop", () => {
  withWindow((page) => {
    inputRecorder(true);
    swallowKeys(page);
    arm("probe-1");

    assert.deepEqual(read("probe-1"), {
      armed: true,
      delivered: false,
      conclusive: true,
      node: null,
    });
    page.dispatchEvent(new TrustedEvent("keydown"));
    assert.equal(read("probe-1").delivered, true);
    // Delivered input removes the probe.
    assert.equal(read("probe-1").armed, false);
  });
});

test("a recorder added after page listeners cannot rule out hidden input", () => {
  withWindow((page) => {
    swallowKeys(page);
    inputRecorder(false);
    arm("probe-2");
    page.dispatchEvent(new TrustedEvent("keydown"));

    const reading = read("probe-2", true);
    assert.equal(reading.delivered, false);
    assert.equal(reading.conclusive, false);
    assert.equal(read("probe-2").armed, false);
  });
});

test("the probe ignores untrusted events and other tokens", () => {
  withWindow((page) => {
    inputRecorder(true);
    inputRecorder(true);
    arm("probe-3");
    page.dispatchEvent(new Event("keydown"));

    assert.equal(read("probe-3").delivered, false);
    assert.equal(read("other").armed, false);
  });
});

test("without a recorder the probe is not armed", () => {
  withWindow(() => {
    arm("probe-4");
    assert.equal(read("probe-4").armed, false);
  });
});

// A pointer probe at a point, with a stand-in for the element under it.
function withElementAt(run, { visibility = "visible" } = {}) {
  return withWindow((page) => {
    const element = {
      tagName: "BUTTON",
      hovered: false,
      isConnected: false,
      getAttribute: () => null,
      matches(selector) {
        return selector === ":hover" && this.hovered;
      },
    };
    page.innerWidth = 800;
    page.innerHeight = 600;
    globalThis.document = {
      activeElement: null,
      body: null,
      visibilityState: visibility,
      elementFromPoint: () => element,
    };
    return run(page, element);
  });
}

// The page's answer about the point needs more of a document than the
// stand-in has; the probe is armed before it is put together.
function armAtPoint(token, browserFamily = "chromium") {
  try {
    pageScript({
      action: "point_target",
      x: 10,
      y: 10,
      inputProbe: token,
      browserFamily,
    });
  } catch {
    // Only the arming is under test.
  }
}

test("a pointer that only moved is not a click that arrived in a document that is not shown", () => {
  withElementAt(
    (page, element) => {
      inputRecorder(true);
      armAtPoint("probe-5");
      // What a tab that is not in front gets: the move, and no press.
      element.hovered = true;

      const reading = read("probe-5");
      assert.equal(reading.delivered, false);
      assert.equal(reading.conclusive, true);
      page.dispatchEvent(new TrustedEvent("pointerdown"));
      assert.equal(read("probe-5").delivered, true);
    },
    { visibility: "hidden" },
  );
});

test("in a document that is shown, hovering counts as a click that arrived", () => {
  for (const early of [true, false]) {
    withElementAt((page, element) => {
      inputRecorder(early);
      armAtPoint("probe-6");
      assert.equal(read("probe-6").delivered, false);
      element.hovered = true;
      assert.equal(read("probe-6").delivered, true);
    });
  }
});

test("a document hidden after the click was aimed still takes hovering for it", () => {
  withElementAt((page, element) => {
    inputRecorder(false);
    armAtPoint("probe-7");
    // The click opened a tab in front of this one.
    document.visibilityState = "hidden";
    element.hovered = true;
    assert.equal(read("probe-7").delivered, true);
  });
});

test("in Firefox, hovering counts in a document that is not shown too", () => {
  withElementAt(
    (page, element) => {
      inputRecorder(false);
      armAtPoint("probe-8", "firefox");
      element.hovered = true;
      assert.equal(read("probe-8").delivered, true);
    },
    { visibility: "hidden" },
  );
});

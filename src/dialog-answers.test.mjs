import test from "node:test";
import assert from "node:assert/strict";

import {
  answerDialog,
  createDialogAnswers,
  describeDialogAnswers,
  reserveDialogAnswers,
  setDialogAnswers,
} from "./dialog-answers.mjs";

test("dialogs keep the old answers by default", () => {
  const answers = createDialogAnswers();

  assert.deepEqual(answerDialog(answers, "alert"), { accept: true });
  assert.deepEqual(answerDialog(answers, "beforeunload"), { accept: true });
  assert.deepEqual(answerDialog(answers, "confirm"), { accept: true });
  assert.deepEqual(answerDialog(answers, "prompt", "x"), { accept: false });
  assert.deepEqual(describeDialogAnswers(answers), {
    confirm: "accept",
    prompt: "dismiss",
    once: {},
  });
});

test("session answers apply to every later dialog of their type", () => {
  const answers = createDialogAnswers();

  assert.deepEqual(
    setDialogAnswers(answers, {
      confirm: "dismiss",
      prompt: "accept",
      promptText: "Ada",
    }),
    { confirm: "dismiss", prompt: "accept", promptText: "Ada", once: {} },
  );
  for (let index = 0; index < 2; index += 1) {
    assert.deepEqual(answerDialog(answers, "confirm"), { accept: false });
    assert.deepEqual(answerDialog(answers, "prompt", "default"), {
      accept: true,
      text: "Ada",
    });
  }
  assert.deepEqual(answerDialog(answers, "alert"), { accept: true });
});

test("an accepted prompt without promptText returns its default value", () => {
  const answers = createDialogAnswers();
  setDialogAnswers(answers, { prompt: "accept" });

  assert.deepEqual(answerDialog(answers, "prompt", "default"), {
    accept: true,
    text: "default",
  });
  assert.deepEqual(answerDialog(answers, "prompt"), { accept: true, text: "" });
});

test("a once answer covers only the next dialog of its type", () => {
  const answers = createDialogAnswers();

  assert.deepEqual(
    setDialogAnswers(answers, {
      confirm: "dismiss",
      prompt: "accept",
      promptText: "Ada",
      once: true,
    }),
    {
      confirm: "accept",
      prompt: "dismiss",
      once: { confirm: "dismiss", prompt: "accept", promptText: "Ada" },
    },
  );
  assert.deepEqual(answerDialog(answers, "alert"), { accept: true });
  assert.deepEqual(answerDialog(answers, "confirm"), { accept: false });
  assert.deepEqual(answerDialog(answers, "confirm"), { accept: true });
  assert.deepEqual(describeDialogAnswers(answers).once, {
    prompt: "accept",
    promptText: "Ada",
  });
  assert.deepEqual(answerDialog(answers, "prompt"), {
    accept: true,
    text: "Ada",
  });
  assert.deepEqual(answerDialog(answers, "prompt"), { accept: false });
  assert.deepEqual(describeDialogAnswers(answers).once, {});
});

test("setDialogAnswers rejects a call that sets nothing or a stray promptText", () => {
  const answers = createDialogAnswers();

  assert.throws(
    () => setDialogAnswers(answers, {}),
    /requires confirm or prompt/,
  );
  assert.throws(
    () => setDialogAnswers(answers, { prompt: "dismiss", promptText: "x" }),
    /promptText requires prompt: "accept"/,
  );
  assert.throws(
    () => setDialogAnswers(answers, { confirm: "dismiss", promptText: "x" }),
    /promptText requires prompt: "accept"/,
  );
  assert.deepEqual(describeDialogAnswers(answers), {
    confirm: "accept",
    prompt: "dismiss",
    once: {},
  });
});

test("attaches to one tab share its answers while in flight and after", () => {
  const sessions = new Map();
  const attaching = new Map();

  const first = reserveDialogAnswers(sessions, attaching, "tab-1");
  const second = reserveDialogAnswers(sessions, attaching, "tab-1");
  const other = reserveDialogAnswers(sessions, attaching, "tab-2");
  first.release();
  sessions.set("s2", {
    target: { targetId: "tab-1" },
    dialogAnswers: second.answers,
  });
  second.release();
  other.release();
  const third = reserveDialogAnswers(sessions, attaching, "tab-1");
  third.release();

  assert.equal(first.answers, second.answers);
  assert.equal(third.answers, first.answers);
  assert.notEqual(other.answers, first.answers);
  assert.equal(attaching.size, 0);
});

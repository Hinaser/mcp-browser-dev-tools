// How a session answers JavaScript dialogs, which would otherwise block the
// page. alert and beforeunload are always accepted. confirm is accepted and
// prompt dismissed unless set_dialog_answers says otherwise; a once answer
// covers only the next dialog of its type.
export function createDialogAnswers() {
  return {
    confirm: { accept: true },
    prompt: { accept: false, text: null },
    once: {},
  };
}

function toAnswer(choice, text) {
  return choice === "accept"
    ? { accept: true, text: text ?? null }
    : { accept: false, text: null };
}

export function validateDialogAnswers({ confirm, prompt, promptText }) {
  if (confirm === undefined && prompt === undefined) {
    throw new Error("set_dialog_answers requires confirm or prompt");
  }
  if (promptText !== undefined && prompt !== "accept") {
    throw new Error('set_dialog_answers promptText requires prompt: "accept"');
  }
}

export function setDialogAnswers(answers, options) {
  validateDialogAnswers(options);
  const target = options.once ? answers.once : answers;
  if (options.confirm !== undefined) {
    target.confirm = { accept: options.confirm === "accept" };
  }
  if (options.prompt !== undefined) {
    target.prompt = toAnswer(options.prompt, options.promptText);
  }
  return describeDialogAnswers(answers);
}

function describe({ confirm, prompt }) {
  return {
    ...(confirm ? { confirm: confirm.accept ? "accept" : "dismiss" } : {}),
    ...(prompt ? { prompt: prompt.accept ? "accept" : "dismiss" } : {}),
    ...(prompt?.text != null ? { promptText: prompt.text } : {}),
  };
}

export function describeDialogAnswers(answers) {
  return { ...describe(answers), once: describe(answers.once) };
}

// Dialog answers belong to the tab, so its sessions share one object, also
// while several of them are still attaching: attaching maps a tab to that
// object and the number of attaches in progress. Call release once the
// session is in sessions, or has failed to attach.
export function reserveDialogAnswers(sessions, attaching, targetId) {
  const entry = attaching.get(targetId);
  const answers =
    [...sessions.values()].find(
      (session) => session.target.targetId === targetId,
    )?.dialogAnswers ??
    entry?.answers ??
    createDialogAnswers();
  attaching.set(targetId, { answers, count: (entry?.count ?? 0) + 1 });
  return {
    answers,
    release() {
      const current = attaching.get(targetId);
      if (current.count > 1) {
        current.count -= 1;
      } else {
        attaching.delete(targetId);
      }
    },
  };
}

// The answer for a dialog of type, using up a once answer for that type. An
// accepted prompt without promptText keeps the prompt's default value.
export function answerDialog(answers, type, defaultValue) {
  if (type !== "confirm" && type !== "prompt") {
    return { accept: true };
  }

  const answer = answers.once[type] ?? answers[type];
  delete answers.once[type];
  if (type === "confirm" || !answer.accept) {
    return { accept: answer.accept };
  }
  return { accept: true, text: answer.text ?? defaultValue ?? "" };
}

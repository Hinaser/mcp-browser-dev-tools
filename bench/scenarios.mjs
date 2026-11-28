// Benchmark scenarios. Each one opens a fixture page served by
// fixture-server.mjs, gives the agent one task prompt, and judges success
// from what the fixture server recorded plus the agent's final reply, so a
// run only passes when the page flow really completed.

export const SCENARIOS = [
  {
    id: "signup",
    title: "Sign up behind a late cookie banner",
    path: "/signup",
    summary:
      "A consent banner covers the form 500 ms after load. The agent has to dismiss it, fill a name, an email, and a plan select, tick the terms checkbox, submit, wait for the account to be created (800 ms), and read the confirmation code.",
    task: 'Sign up with the full name "Ada Lovelace", the email "ada@example.com", and the Pro plan, accepting the terms. Deal with anything that gets in the way. Reply with only the confirmation code shown after signing up.',
    check({ state, reply }) {
      const signup = state.signup;
      if (!signup) {
        return { ok: false, detail: "no signup was submitted" };
      }
      if (
        signup.name !== "Ada Lovelace" ||
        signup.email !== "ada@example.com" ||
        signup.plan !== "pro" ||
        signup.terms !== true
      ) {
        return {
          ok: false,
          detail: `wrong signup ${JSON.stringify(signup)}`,
        };
      }
      if (!reply.includes(signup.code)) {
        return { ok: false, detail: "reply lacks the confirmation code" };
      }
      return { ok: true, detail: `signups=${state.signupAttempts}` };
    },
  },
  {
    id: "payment-retry",
    title: "Retry a failing payment until it succeeds",
    path: "/payment",
    summary:
      "Each payment attempt takes 1.2 s and the first two are declined. The agent has to pay, notice the failure, retry without paying twice at once, and read the receipt number from the third attempt.",
    task: "Pay for the order. The payment may fail temporarily; retry until it succeeds, but never start a new attempt while one is still processing. Reply with only the receipt number.",
    check({ state, reply }) {
      const pay = state.pay;
      if (!pay.receipt) {
        return { ok: false, detail: `not paid after ${pay.attempts} attempts` };
      }
      if (pay.overlaps > 0) {
        return { ok: false, detail: `${pay.overlaps} overlapping attempts` };
      }
      if (!reply.includes(pay.receipt)) {
        return { ok: false, detail: "reply lacks the receipt number" };
      }
      return { ok: true, detail: `attempts=${pay.attempts}` };
    },
  },
  {
    id: "settings-login",
    title: "Change settings behind a login redirect",
    path: "/app/settings",
    summary:
      "The settings page redirects to a login form. The agent has to sign in, come back to settings, change two checkboxes and a language select, save (600 ms), and report the revision shown after saving; the save toast disappears after 2.5 s.",
    task: 'Sign in with the username "demo" and the password "hunter2" if asked. Then turn off email notifications, turn on the weekly digest, set the language to Japanese, and save. Reply with only the settings revision number shown after saving.',
    check({ state, reply }) {
      const { settings, revision } = state;
      if (revision === 0) {
        return { ok: false, detail: "settings were never saved" };
      }
      if (
        settings.email !== false ||
        settings.digest !== true ||
        settings.language !== "ja"
      ) {
        return {
          ok: false,
          detail: `wrong settings ${JSON.stringify(settings)}`,
        };
      }
      if (!new RegExp(`\\b${revision}\\b`).test(reply)) {
        return { ok: false, detail: `reply lacks revision ${revision}` };
      }
      return { ok: true, detail: `saves=${revision}` };
    },
  },
  {
    id: "research",
    title: "Read five slow pages from a results list",
    path: "/research",
    tabs: true,
    summary:
      "A results page lists five articles; each takes 1.5 s to load and states a random release codename near its end. The agent has to open every article and report the five codenames in the listed order.",
    task: "The results page lists five component overviews. Find the current release codename of each component. Reply with only the five codenames, in the order the results are listed, separated by commas.",
    check({ state, reply }) {
      const { codenames, opened } = state.research;
      const positions = codenames.map((codename) => reply.indexOf(codename));
      const found = positions.filter((position) => position >= 0).length;
      if (found < codenames.length) {
        return {
          ok: false,
          detail: `reply has ${found} of ${codenames.length} codenames`,
        };
      }
      if (
        positions.some((position, i) => i > 0 && position < positions[i - 1])
      ) {
        return { ok: false, detail: "codenames are out of order" };
      }
      return { ok: true, detail: `articles opened=${opened.length}` };
    },
  },
  {
    id: "board-archive",
    title: "Archive one task among rows with the same buttons",
    path: "/board",
    summary:
      'A board loads six tasks after 700 ms; every row has the same Edit and Archive buttons. Archive opens a confirmation dialog 200 ms later, appended after the table, whose confirm button is also named Archive; confirming takes 800 ms and redraws the list. The agent has to archive only "Quarterly report", whose row differs per run, and report the codes of the remaining tasks that are in review.',
    task: 'Archive the task titled "Quarterly report", and only that one. Then reply with only the codes of the remaining tasks whose status is "In review", separated by commas.',
    check({ state, reply }) {
      const { tasks, archived } = state.board;
      const target = tasks.find((task) => task.title === "Quarterly report");
      if (archived.length !== 1 || archived[0] !== target.id) {
        const titles = archived.map(
          (id) => tasks.find((task) => task.id === id)?.title ?? id,
        );
        return { ok: false, detail: `archived ${JSON.stringify(titles)}` };
      }
      const remaining = tasks.filter((task) => task.id !== target.id);
      const expected = remaining.filter((task) => task.status === "In review");
      const missing = expected.filter((task) => !reply.includes(task.code));
      const extra = tasks.filter(
        (task) => !expected.includes(task) && reply.includes(task.code),
      );
      if (missing.length > 0 || extra.length > 0) {
        return {
          ok: false,
          detail: `reply misses ${missing.length} codes and has ${extra.length} wrong ones`,
        };
      }
      return { ok: true, detail: `in review=${expected.length}` };
    },
  },
  {
    id: "compact-layout",
    title: "Measure a layout after switching its view",
    path: "/plans",
    summary:
      "Four plan cards load after 500 ms. A Compact view button changes each card's width and title size over a 400 ms transition; the values differ per card and per run. The agent has to switch the view and report each card's final width and title font size.",
    task: "Switch the page to compact view. Then reply with only, for each plan card in the order shown: the plan name, the card's width in pixels, and the font size of its title in pixels.",
    check({ state, reply }) {
      const { plans, compact } = state.plans;
      if (!compact) {
        return { ok: false, detail: "the page is not in compact view" };
      }
      // The first two numbers after a plan's name must be its width and
      // title size, whatever separates them.
      const wrong = plans.filter(
        (plan) =>
          !new RegExp(
            `${plan.name}\\D+${plan.width}(?:\\.0+)?(?!\\d|\\.\\d)\\D+${plan.title}(?:\\.0+)?(?!\\d|\\.\\d)`,
          ).test(reply),
      );
      if (wrong.length > 0) {
        return {
          ok: false,
          detail: `wrong or missing: ${wrong.map((plan) => `${plan.name} ${plan.width}/${plan.title}`).join(", ")}`,
        };
      }
      return { ok: true, detail: "4 cards" };
    },
  },
];

// The prompt names only the tab's URL, in words that fit every server under
// test: each finds the tab its own way (list_tabs, list_pages, browser_tabs).
export function scenarioPrompt(scenario, { url, hint }) {
  return [
    `A Chrome tab is already open at ${url}.`,
    scenario.tabs
      ? "Use the browser tools to start in that tab. You may open other tabs."
      : "Use the browser tools to complete the task in that tab. Do not open other tabs.",
    ...(hint ? [hint] : []),
    ...(hint && scenario.tabs
      ? [
          "To read several pages, prefer the run_tabs tool, which works in several tabs at once.",
        ]
      : []),
    "",
    `Task: ${scenario.task}`,
  ].join("\n");
}

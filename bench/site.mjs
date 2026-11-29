// Builds the comparison page served by GitHub Pages from the result files of
// bench/run.mjs runs with --server: it fills the {{markers}} in the template
// with the measured numbers, tables, and charts, and copies the records to
// --data so readers can check every number.
//
//   node bench/site.mjs --template bench/site-template.html --out docs/comparison.html \
//     --data docs/data/comparison-2026-11-28.jsonl bench/results/comparison-2026-11-28/*.jsonl
//
// A model's number for a server is the average over the scenarios of each
// scenario's median, as in PERFORMANCE.md; a server's headline number is the
// average of its models' numbers, so every model counts the same.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

import { SCENARIOS } from "./scenarios.mjs";
import { SERVERS } from "./servers.mjs";

const { values: options, positionals: files } = parseArgs({
  allowPositionals: true,
  options: {
    template: { type: "string" },
    out: { type: "string" },
    data: { type: "string" },
  },
});
if (!options.template || !options.out || files.length === 0) {
  throw new Error(
    "usage: node bench/site.mjs --template <html> --out <html> [--data <jsonl>] <result files>",
  );
}

const MODELS = {
  "claude-opus-5-5": "Opus 5.5",
  "claude-sonnet-5-5": "Sonnet 5.5",
  "claude-haiku-5-5": "Haiku 5.5",
  "gpt-6.2-sol": "GPT-6.2 Sol",
  "gpt-6.1-terra": "GPT-6.1 Terra",
  "gemini-4-neon": "Gemini 4 Neon",
};
const AGENTS = {
  claude: "Claude Code",
  codex: "Codex CLI",
  agy: "Antigravity CLI",
};

const records = [];
for (const file of files) {
  for (const line of (await readFile(file, "utf8")).split("\n")) {
    if (line.trim()) {
      records.push(JSON.parse(line));
    }
  }
}

const servers = Object.keys(SERVERS).filter((name) =>
  records.some((record) => record.serverName === name),
);
const models = Object.keys(MODELS).filter((model) =>
  records.some((record) => record.model === model),
);
const unknown = records.find((record) => !MODELS[record.model]);
if (unknown) {
  throw new Error(`No display name for model ${unknown.model}`);
}
const scenarios = SCENARIOS.filter((scenario) =>
  records.some((record) => record.scenario === scenario.id),
);

const present = (values) =>
  values.filter((value) => value !== null && value !== undefined);

function median(values) {
  const sorted = present(values).sort((a, b) => a - b);
  if (sorted.length === 0) {
    return null;
  }
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

function mean(values) {
  const known = present(values);
  return known.length
    ? known.reduce((total, value) => total + value, 0) / known.length
    : null;
}

const METRICS = {
  wall: { label: "Wall time", read: (run) => run.wallMs / 1000 },
  turns: { label: "Turns", read: (run) => run.numTurns },
  calls: {
    label: "Tool calls",
    read: (run) =>
      Object.values(run.toolCalls).reduce((total, count) => total + count, 0),
  },
  chars: { label: "Tool output", read: (run) => run.server.responseChars },
  input: {
    label: "Input tokens",
    read: (run) =>
      run.tokens.input + run.tokens.cacheCreation + run.tokens.cacheRead,
  },
  cost: { label: "Cost", read: (run) => run.costUsd },
};

function runsOf(model, server, scenario) {
  return records.filter(
    (record) =>
      record.model === model &&
      record.serverName === server &&
      (!scenario || record.scenario === scenario),
  );
}

// One model with one server: pass count, and per metric the average over
// the scenarios of each scenario's median.
function cell(model, server) {
  const runs = runsOf(model, server);
  const missing = scenarios.filter(
    (scenario) => runsOf(model, server, scenario.id).length === 0,
  );
  if (missing.length > 0) {
    throw new Error(
      `${model} with ${server} has no runs of ${missing.map((s) => s.id).join(", ")}`,
    );
  }
  const values = {};
  for (const [key, metric] of Object.entries(METRICS)) {
    values[key] = mean(
      scenarios.map((scenario) =>
        median(runsOf(model, server, scenario.id).map(metric.read)),
      ),
    );
  }
  return {
    ok: runs.filter((run) => run.ok).length,
    total: runs.length,
    estimated: runs.some((run) => run.costEstimated),
    ...values,
  };
}

const cells = new Map();
for (const model of models) {
  for (const server of servers) {
    cells.set(`${model}|${server}`, cell(model, server));
  }
}
const cellOf = (model, server) => cells.get(`${model}|${server}`);

const summary = Object.fromEntries(
  servers.map((server) => {
    const list = models.map((model) => cellOf(model, server));
    const values = Object.fromEntries(
      Object.keys(METRICS).map((key) => [
        key,
        mean(list.map((entry) => entry[key])),
      ]),
    );
    return [
      server,
      {
        ok: list.reduce((total, entry) => total + entry.ok, 0),
        total: list.reduce((total, entry) => total + entry.total, 0),
        ...values,
      },
    ];
  }),
);

const format = {
  wall: (v) => `${v.toFixed(1)} s`,
  turns: (v) => v.toFixed(1),
  calls: (v) => v.toFixed(1),
  chars: (v) => `${(v / 1000).toFixed(1)}k`,
  input: (v) => `${(v / 1000).toFixed(0)}k`,
  cost: (v) => (v < 0.01 ? `$${v.toFixed(4)}` : `$${v.toFixed(3)}`),
};

function escape(text) {
  return String(text).replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c],
  );
}

const serverIndex = (server) => servers.indexOf(server);
const serverTitle = (server) => SERVERS[server].title;
const serverVersion = (server) =>
  records.find((record) => record.serverName === server).serverVersion;
const toolDefinitions = (server) =>
  records.find((record) => record.serverName === server).toolDefinitions;

// The smallest value in a list gets marked as the best; ties mark them all.
function bestIndexes(values) {
  const known = present(values);
  if (known.length < 2) {
    return new Set();
  }
  const low = Math.min(...known);
  return new Set(
    values.flatMap((value, i) =>
      value !== null && value <= low * 1.000001 ? [i] : [],
    ),
  );
}

function summaryCards() {
  return servers
    .map((server) => {
      const entry = summary[server];
      const tools = toolDefinitions(server);
      const rows = [
        ["Passed", `${entry.ok} of ${entry.total}`],
        ["Wall time per task", format.wall(entry.wall)],
        ["Model turns per task", format.turns(entry.turns)],
        ["Cost per task", format.cost(entry.cost)],
        ["Tools listed", `${tools.count}`],
        ["Tool definitions", `${(tools.chars / 1000).toFixed(1)}k chars`],
      ];
      return `<article class="card">
  <h3><span class="dot s${serverIndex(server)}" aria-hidden="true"></span>${escape(serverTitle(server))} <span class="version">${escape(serverVersion(server))}</span></h3>
  <dl>
${rows.map(([term, value]) => `    <div><dt>${term}</dt><dd>${value}</dd></div>`).join("\n")}
  </dl>
</article>`;
    })
    .join("\n");
}

function modelTable() {
  const columns = ["wall", "turns", "calls", "chars", "input", "cost"];
  const head = `<tr><th scope="col">Model</th><th scope="col">Server</th><th scope="col" class="num">Passed</th>${columns
    .map((key) => `<th scope="col" class="num">${METRICS[key].label}</th>`)
    .join("")}</tr>`;
  const body = models
    .map((model) => {
      const list = servers.map((server) => cellOf(model, server));
      const best = Object.fromEntries(
        columns.map((key) => [key, bestIndexes(list.map((e) => e[key]))]),
      );
      return servers
        .map((server, i) => {
          const entry = list[i];
          const first = i === 0;
          const agent = AGENTS[runsOf(model, server)[0].agent];
          return `<tr${first ? ' class="group-start"' : ""}>${
            first
              ? `<th scope="rowgroup" rowspan="${servers.length}">${escape(MODELS[model])}<span class="via">${escape(agent)}</span></th>`
              : ""
          }<td><span class="dot s${i}" aria-hidden="true"></span>${escape(serverTitle(server))}</td><td class="num${entry.ok < entry.total ? " warn" : ""}">${entry.ok}/${entry.total}</td>${columns
            .map((key) => {
              const text =
                key === "cost" && entry.estimated
                  ? `${format[key](entry[key])}*`
                  : format[key](entry[key]);
              return `<td class="num${best[key].has(i) ? " best" : ""}">${text}</td>`;
            })
            .join("")}</tr>`;
        })
        .join("\n");
    })
    .join("\n");
  return `<table class="data">
<thead>${head}</thead>
<tbody>
${body}
</tbody>
</table>`;
}

function scenarioTables() {
  return scenarios
    .map((scenario) => {
      const head = `<tr><th scope="col">Model</th>${servers
        .map(
          (server, i) =>
            `<th scope="col" class="num"><span class="dot s${i}" aria-hidden="true"></span>${escape(serverTitle(server))}</th>`,
        )
        .join("")}</tr>`;
      const body = models
        .map((model) => {
          const entries = servers.map((server) => {
            const runs = runsOf(model, server, scenario.id);
            return {
              ok: runs.filter((run) => run.ok).length,
              total: runs.length,
              wall: median(runs.map(METRICS.wall.read)),
              turns: median(runs.map(METRICS.turns.read)),
            };
          });
          const best = bestIndexes(entries.map((entry) => entry.wall));
          return `<tr><th scope="row">${escape(MODELS[model])}</th>${entries
            .map(
              (entry, i) =>
                `<td class="num${best.has(i) ? " best" : ""}">${format.wall(entry.wall)} · ${format.turns(entry.turns).replace(/\.0$/, "")}${
                  entry.ok < entry.total
                    ? ` <span class="warn">${entry.ok}/${entry.total}</span>`
                    : ""
                }</td>`,
            )
            .join("")}</tr>`;
        })
        .join("\n");
      return `<section class="scenario" id="scenario-${scenario.id}">
<h3>${escape(scenario.title)} <code>${escape(scenario.id)}</code></h3>
<p>${escape(scenario.summary)}</p>
<div class="table-wrap"><table class="data compact">
<thead>${head}</thead>
<tbody>
${body}
</tbody>
</table></div>
</section>`;
    })
    .join("\n");
}

function niceCeiling(value) {
  const magnitude = 10 ** Math.floor(Math.log10(value));
  for (const step of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) {
    if (value <= step * magnitude) {
      return step * magnitude;
    }
  }
  return 10 * magnitude;
}

// A grouped bar chart: one group per model, one bar per server.
function chart(key, { title, unit, scale = 1, label }) {
  const values = models.map((model) =>
    servers.map((server) => cellOf(model, server)[key] * scale),
  );
  // Four gridlines at a round step: 0, 4, 8, 12, 16 rather than 0, 3.75, …
  const top = niceCeiling((Math.max(...values.flat()) || 1) / 4) * 4;
  const width = 880;
  const left = 48;
  const right = 16;
  const headroom = 24;
  const plotHeight = 220;
  const bottom = 44;
  const height = headroom + plotHeight + bottom;
  const groupWidth = (width - left - right) / models.length;
  const barWidth = Math.min(36, (groupWidth * 0.78) / servers.length);
  const y = (v) => headroom + plotHeight - (v / top) * plotHeight;
  const description = models
    .map(
      (model, m) =>
        `${MODELS[model]}: ${servers.map((server, s) => `${serverTitle(server)} ${label(values[m][s])}`).join(", ")}`,
    )
    .join(". ");
  const parts = [
    `<figure class="chart">`,
    `<figcaption>${escape(title)}${unit ? ` <span class="unit">(${escape(unit)})</span>` : ""}</figcaption>`,
    `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${escape(`${title}. ${description}`)}">`,
  ];
  for (let t = 0; t <= 4; t += 1) {
    const v = (top / 4) * t;
    parts.push(
      `<line class="grid" x1="${left}" x2="${width - right}" y1="${y(v)}" y2="${y(v)}" />`,
      `<text class="tick" x="${left - 8}" y="${y(v) + 4}" text-anchor="end">${Number.isInteger(v) ? v : v.toFixed(1)}</text>`,
    );
  }
  models.forEach((model, m) => {
    const groupLeft =
      left + m * groupWidth + (groupWidth - barWidth * servers.length) / 2;
    servers.forEach((server, s) => {
      const v = values[m][s];
      const x = groupLeft + s * barWidth;
      parts.push(
        `<rect class="bar s${s}" x="${(x + 2).toFixed(1)}" y="${y(v).toFixed(1)}" width="${(barWidth - 4).toFixed(1)}" height="${Math.max(1, y(0) - y(v)).toFixed(1)}" rx="3"><title>${escape(`${MODELS[model]}, ${serverTitle(server)}: ${label(v)}`)}</title></rect>`,
        `<text class="value" x="${(x + barWidth / 2).toFixed(1)}" y="${(y(v) - 5).toFixed(1)}" text-anchor="middle">${label(v)}</text>`,
      );
    });
    parts.push(
      `<text class="group" x="${(left + m * groupWidth + groupWidth / 2).toFixed(1)}" y="${height - bottom + 24}" text-anchor="middle">${escape(MODELS[model])}</text>`,
    );
  });
  parts.push("</svg>", "</figure>");
  return parts.join("\n");
}

function legend() {
  return `<ul class="legend">${servers
    .map(
      (server, i) =>
        `<li><span class="dot s${i}" aria-hidden="true"></span>${escape(serverTitle(server))}</li>`,
    )
    .join("")}</ul>`;
}

const dates = [...new Set(records.map((record) => record.date.slice(0, 10)))];
const builds = [...new Set(records.map((record) => record.commit))];
const chrome = [...new Set(records.map((record) => record.chrome))];
const agentVersions = [
  ...new Set(
    records.map((record) => `${AGENTS[record.agent]} ${record.agentVersion}`),
  ),
];
const totalCost = records.reduce((total, run) => total + (run.costUsd ?? 0), 0);

const fills = {
  runs: `${records.length}`,
  passed: `${records.filter((record) => record.ok).length}`,
  "model-count": `${models.length}`,
  "scenario-count": `${scenarios.length}`,
  repeats: `${Math.max(...records.map((record) => record.repeat))}`,
  dates: dates.join(" to "),
  builds: builds.join(", "),
  chrome: chrome.join(", "),
  agents: agentVersions.join(", "),
  "total-cost": `$${totalCost.toFixed(2)}`,
  "summary-cards": summaryCards(),
  legend: legend(),
  "chart-wall": chart("wall", {
    title: "Wall time per task",
    unit: "seconds",
    label: (v) => v.toFixed(1),
  }),
  "chart-turns": chart("turns", {
    title: "Model turns per task",
    label: (v) => v.toFixed(1),
  }),
  "chart-cost": chart("cost", {
    title: "Cost per task",
    unit: "US cents",
    scale: 100,
    label: (v) => (v < 1 ? v.toFixed(2) : v.toFixed(1)),
  }),
  "model-table": modelTable(),
  "scenario-tables": scenarioTables(),
  "data-file": options.data
    ? escape(path.basename(options.data))
    : "results.jsonl",
};
for (const server of servers) {
  const tools = toolDefinitions(server);
  fills[`version:${server}`] = escape(serverVersion(server));
  fills[`tools:${server}`] =
    `${tools.count} tools, ${tools.chars.toLocaleString("en-US")} characters`;
}

const template = await readFile(options.template, "utf8");
const page = template.replace(/\{\{([a-z:-]+)\}\}/g, (match, key) => {
  if (!(key in fills)) {
    throw new Error(`The template uses {{${key}}}, which has no value`);
  }
  return fills[key];
});
await writeFile(options.out, page);
console.log(`wrote ${options.out}`);

if (options.data) {
  await mkdir(path.dirname(options.data), { recursive: true });
  await writeFile(
    options.data,
    `${records.map((record) => JSON.stringify(record)).join("\n")}\n`,
  );
  console.log(`wrote ${options.data}`);
}

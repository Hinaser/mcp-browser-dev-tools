// Builds the comparison page served by GitHub Pages from the result files of
// bench/run.mjs runs with --server: it fills the {{markers}} in the template
// with the measured numbers, tables, and charts, and copies the records to
// --data so readers can check every number.
//
//   node bench/site.mjs --template bench/site-template.html --out docs/comparison.html \
//     --data docs/data/comparison-2026-11-28.jsonl bench/results/comparison-2026-11-28/*.jsonl
//
// --extra names a published records file of a second, smaller round, such as
// browser-use's server beside this one with the Claude models only, which
// the template shows in a section of its own ({{extra-...}} markers).
//
// A model's number for a server is the average over the scenarios of each
// scenario's median, as in PERFORMANCE.md; a server's headline number is the
// average of its models' numbers, so every model counts the same.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

import { SCENARIOS, scenarioPrompt } from "./scenarios.mjs";
import { SERVERS } from "./servers.mjs";

const { values: options, positionals: files } = parseArgs({
  allowPositionals: true,
  options: {
    template: { type: "string" },
    out: { type: "string" },
    data: { type: "string" },
    extra: { type: "string" },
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

async function readRecords(paths) {
  const list = [];
  for (const file of paths) {
    for (const line of (await readFile(file, "utf8")).split("\n")) {
      if (line.trim()) {
        list.push(JSON.parse(line));
      }
    }
  }
  return list;
}

const records = await readRecords(files);
const extra = options.extra ? await readRecords([options.extra]) : null;

const servers = Object.keys(SERVERS).filter((name) =>
  records.some((record) => record.serverName === name),
);
const models = Object.keys(MODELS).filter((model) =>
  records.some((record) => record.model === model),
);
const unknown = [...records, ...(extra ?? [])].find(
  (record) => !MODELS[record.model],
);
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

const serverIndex = (server) => Object.keys(SERVERS).indexOf(server);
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
          }<td><span class="dot s${serverIndex(server)}" aria-hidden="true"></span>${escape(serverTitle(server))}</td><td class="num${entry.ok < entry.total ? " warn" : ""}">${entry.ok}/${entry.total}</td>${columns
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
          (server) =>
            `<th scope="col" class="num"><span class="dot s${serverIndex(server)}" aria-hidden="true"></span>${escape(serverTitle(server))}</th>`,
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
        `<rect class="bar s${serverIndex(server)}" x="${(x + 2).toFixed(1)}" y="${y(v).toFixed(1)}" width="${(barWidth - 4).toFixed(1)}" height="${Math.max(1, y(0) - y(v)).toFixed(1)}" rx="3"><title>${escape(`${MODELS[model]}, ${serverTitle(server)}: ${label(v)}`)}</title></rect>`,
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

// The findings section draws each claim instead of listing its numbers.
// A bar strip has one row per model or scenario and one thin bar per server,
// so whose bar is shortest shows at a glance.
function barStrip({
  title,
  unit,
  rows,
  mono = false,
  width = 440,
  tick,
  labels,
  baseline,
  series = servers,
}) {
  const known = rows.flatMap((row) => present(row.values));
  if (known.length === 0) {
    return "";
  }
  // The axis always includes zero, where every bar starts.
  const low = Math.min(0, ...known);
  const high = Math.max(0, ...known);
  const step = niceCeiling((high - low) / 4 || 1);
  const lo = Math.floor(low / step) * step;
  const hi = Math.max(Math.ceil(high / step) * step, lo + step);
  const left = mono ? 128 : 112;
  const right = 36;
  const top = baseline ? 28 : 10;
  const rowHeight = 40;
  const plotBottom = top + rows.length * rowHeight;
  const height = plotBottom + 28;
  const x = (v) => left + ((v - lo) / (hi - lo)) * (width - left - right);
  // Servers with a bar in this chart; the baseline server has none.
  const shown = series.flatMap((_, s) =>
    rows.some((row) => row.values[s] !== null) ? [s] : [],
  );
  const description = rows
    .map(
      (row) =>
        `${row.label}: ${series
          .flatMap((server, s) =>
            row.values[s] === null
              ? []
              : [`${serverTitle(server)} ${row.text(row.values[s])}`],
          )
          .join(", ")}`,
    )
    .join(". ");
  const parts = [
    `<figure class="chart strip">`,
    `<figcaption>${escape(title)}${unit ? ` <span class="unit">(${escape(unit)})</span>` : ""}</figcaption>`,
    `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${escape(`${title}. ${description}`)}">`,
  ];
  for (let v = lo; v <= hi + step / 1000; v += step) {
    parts.push(
      `<line class="grid" x1="${x(v).toFixed(1)}" x2="${x(v).toFixed(1)}" y1="${top}" y2="${plotBottom}" />`,
      `<text class="tick" x="${x(v).toFixed(1)}" y="${plotBottom + 18}" text-anchor="middle">${tick(Number(v.toFixed(6)))}</text>`,
    );
  }
  if (baseline) {
    parts.push(
      `<line class="baseline" x1="${x(0).toFixed(1)}" x2="${x(0).toFixed(1)}" y1="${top - 6}" y2="${plotBottom}" />`,
      `<text class="value" x="${(x(0) + 6).toFixed(1)}" y="${top - 12}">${escape(baseline)}</text>`,
    );
  }
  rows.forEach((row, r) => {
    const cy = top + r * rowHeight + rowHeight / 2;
    // One thin bar per server, each on its own lane of the row.
    const lane = (s) => cy + (shown.indexOf(s) - (shown.length - 1) / 2) * 11;
    parts.push(
      `<text class="group${mono ? " mono" : ""}" x="${left - 12}" y="${cy + 4}" text-anchor="end">${escape(row.label)}</text>`,
    );
    row.values.forEach((v, s) => {
      if (v !== null) {
        const from = Math.min(x(0), x(v));
        parts.push(
          `<rect class="bar s${serverIndex(series[s])}" x="${from.toFixed(1)}" y="${lane(s) - 4}" width="${Math.max(1, Math.abs(x(v) - x(0))).toFixed(1)}" height="8" rx="2"><title>${escape(`${row.label}, ${serverTitle(series[s])}: ${row.text(v)}`)}</title></rect>`,
        );
      }
    });
    for (const s of labels(row)) {
      const v = row.values[s];
      const place =
        v < 0
          ? `x="${(x(v) - 6).toFixed(1)}" text-anchor="end"`
          : `x="${(x(v) + 6).toFixed(1)}"`;
      parts.push(
        `<text class="value strong" ${place} y="${lane(s) + 4}">${row.text(v)}</text>`,
      );
    }
  });
  parts.push("</svg>", "</figure>");
  return parts.join("\n");
}

const scenarioValue = (server, scenario, key) =>
  mean(
    models.map((model) =>
      median(runsOf(model, server, scenario).map(METRICS[key].read)),
    ),
  );

function findingsByModel() {
  const strip = (key, title, unit, text) =>
    barStrip({
      title,
      unit,
      rows: models.map((model) => ({
        label: MODELS[model],
        values: servers.map((server) => cellOf(model, server)[key]),
        text,
      })),
      tick: (v) => `${v}`,
      labels: () => [0],
    });
  return `<div class="pair">
${strip("wall", "Wall time per task", "seconds", (v) => v.toFixed(1))}
${strip("turns", "Model turns per task", "", (v) => v.toFixed(1))}
</div>`;
}

// Scenarios in order of how many turns the first server saved against the
// others, so the multi-step flows come first.
function findingsByScenario() {
  const gap = (scenario) =>
    mean(
      servers
        .slice(1)
        .map((server) => scenarioValue(server, scenario.id, "turns")),
    ) - scenarioValue(servers[0], scenario.id, "turns");
  const ordered = [...scenarios].sort((a, b) => gap(b) - gap(a));
  const strip = (key, title, unit) =>
    barStrip({
      title,
      unit,
      mono: true,
      rows: ordered.map((scenario) => ({
        label: scenario.id,
        values: servers.map((server) =>
          scenarioValue(server, scenario.id, key),
        ),
        text: (v) => v.toFixed(1),
      })),
      tick: (v) => `${v}`,
      labels: () => [0],
    });
  return `<div class="pair">
${strip("wall", "Wall time per run, by scenario", "seconds")}
${strip("turns", "Model turns per run, by scenario", "")}
</div>`;
}

// Cost against the first server's for the same model, since the models'
// prices differ forty-fold.
function findingsCost() {
  const percent = (v) =>
    `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(0)}%`;
  return barStrip({
    title: `Cost per task compared with ${serverTitle(servers[0])}`,
    unit: "",
    width: 560,
    baseline: `${serverTitle(servers[0])}`,
    rows: models.map((model) => {
      const base = cellOf(model, servers[0]).cost;
      return {
        label: MODELS[model],
        values: servers.map((server, s) =>
          s === 0 || !(base > 0) || cellOf(model, server).cost === null
            ? null
            : (cellOf(model, server).cost / base - 1) * 100,
        ),
        text: percent,
      };
    }),
    tick: (v) => (v === 0 ? "0" : percent(v)),
    labels: (row) =>
      row.values.flatMap((v, s) => (v !== null && v < 0 ? [s] : [])),
  });
}

// Tools that take several actions, tabs, or form fields in one call, and the
// share of runs that used them.
const BATCHING = [
  { server: "mcp-browser-dev-tools", tool: "run_steps" },
  { server: "mcp-browser-dev-tools", tool: "run_tabs", scenario: "research" },
  { server: "playwright-mcp", tool: "browser_fill_form" },
  { server: "chrome-devtools-mcp", tool: "fill_form" },
  { server: "playwright-mcp", tool: "browser_run_code_unsafe" },
];

function findingsBatching() {
  const rows = BATCHING.filter((entry) => servers.includes(entry.server)).map(
    (entry) => {
      const runs = records.filter(
        (record) =>
          record.serverName === entry.server &&
          (!entry.scenario || record.scenario === entry.scenario),
      );
      const used = runs.filter((run) => (run.toolCalls[entry.tool] ?? 0) > 0);
      return { ...entry, used: used.length, total: runs.length };
    },
  );
  return `<ul class="share">
${rows
  .map((row) => {
    const s = serverIndex(row.server);
    const share = (row.used / row.total) * 100;
    return `<li><span class="share-label"><span class="dot s${s}" aria-hidden="true"></span><code>${escape(row.tool)}</code><span class="via">${escape(serverTitle(row.server))}</span></span><span class="share-track" aria-hidden="true"><span class="share-fill s${s}" style="width: ${share.toFixed(1)}%"></span></span><span class="share-count">${row.used} of ${row.total} ${row.scenario ? `${escape(row.scenario)} runs` : "runs"}</span></li>`;
  })
  .join("\n")}
</ul>`;
}

// How each run began: its first call, and the next one when the first only
// listed the tabs.
const LISTING_TOOLS = new Set(["list_tabs", "list_pages", "browser_tabs"]);

function findingsFirstCalls() {
  return `<ul class="openings">
${servers
  .map((server) => {
    const runs = records.filter((record) => record.serverName === server);
    const counts = new Map();
    for (const run of runs) {
      const [first = "none", second] = run.server.entries.map(
        (entry) => entry.tool,
      );
      const key = (
        LISTING_TOOLS.has(first) && second ? [first, second] : [first]
      ).join(" ");
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const [[top, count], ...rest] = [...counts].sort((a, b) => b[1] - a[1]);
    const calls = top
      .split(" ")
      .map((tool) => `<code class="call">${escape(tool)}</code>`)
      .join(`<span class="then" aria-label="then">→</span>`);
    const otherwise = rest
      .map(([key, n]) => `${key.split(" ").join(" → ")} (${n})`)
      .join(", ");
    return `<li><span class="opening-server"><span class="dot s${serverIndex(server)}" aria-hidden="true"></span>${escape(serverTitle(server))}</span><span class="opening-calls">${calls}</span><span class="opening-count">${count} of ${runs.length} runs${otherwise ? `<span class="via">otherwise ${escape(otherwise)}</span>` : ""}</span></li>`;
  })
  .join("\n")}
</ul>`;
}

function legend(list = servers) {
  return `<ul class="legend">${list
    .map(
      (server) =>
        `<li><span class="dot s${serverIndex(server)}" aria-hidden="true"></span>${escape(serverTitle(server))}</li>`,
    )
    .join("")}</ul>`;
}

// The second round's section: time and turns per model, and cost against the
// first server, from the --extra records only.
function extraFills() {
  if (!extra) {
    return {};
  }
  const list = Object.keys(SERVERS).filter((name) =>
    extra.some((record) => record.serverName === name),
  );
  const extraModels = Object.keys(MODELS).filter((model) =>
    extra.some((record) => record.model === model),
  );
  const extraScenarios = SCENARIOS.filter((scenario) =>
    extra.some((record) => record.scenario === scenario.id),
  );
  const value = (model, server, key) =>
    mean(
      extraScenarios.map((scenario) =>
        median(
          extra
            .filter(
              (record) =>
                record.model === model &&
                record.serverName === server &&
                record.scenario === scenario.id,
            )
            .map(METRICS[key].read),
        ),
      ),
    );
  const strip = (key, title, unit) =>
    barStrip({
      title,
      unit,
      series: list,
      rows: extraModels.map((model) => ({
        label: MODELS[model],
        values: list.map((server) => value(model, server, key)),
        text: (v) => v.toFixed(1),
      })),
      tick: (v) => `${v}`,
      labels: () => [0],
    });
  const percent = (v) =>
    `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(0)}%`;
  const [base, ...others] = list;
  const cost = barStrip({
    title: `Cost per task compared with ${serverTitle(base)}`,
    unit: "",
    width: 560,
    baseline: serverTitle(base),
    series: list,
    rows: extraModels.map((model) => {
      const baseCost = value(model, base, "cost");
      return {
        label: MODELS[model],
        values: list.map((server, s) =>
          s === 0 || !(baseCost > 0) || value(model, server, "cost") === null
            ? null
            : (value(model, server, "cost") / baseCost - 1) * 100,
        ),
        text: percent,
      };
    }),
    tick: (v) => (v === 0 ? "0" : percent(v)),
    labels: (row) => row.values.flatMap((v, s) => (v === null ? [] : [s])),
  });
  return {
    "extra-legend": legend(list),
    "extra-models": `<div class="pair">
${strip("wall", "Wall time per task", "seconds")}
${strip("turns", "Model turns per task", "")}
</div>`,
    "extra-cost": cost,
    "extra-runs": `${extra.length}`,
    "extra-passed": `${extra.filter((record) => record.ok).length}`,
    "extra-repeats": `${Math.max(...extra.map((record) => record.repeat))}`,
    "extra-version": escape(
      extra.find((record) => record.serverName === others[0]).serverVersion,
    ),
    "extra-dates": [
      ...new Set(extra.map((record) => record.date.slice(0, 10))),
    ].join(" to "),
    "extra-total-cost": `$${extra
      .reduce((total, run) => total + (run.costUsd ?? 0), 0)
      .toFixed(2)}`,
    "extra-data-file": escape(path.basename(options.extra)),
  };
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
  "findings-models": findingsByModel(),
  "findings-scenarios": findingsByScenario(),
  "findings-batching": findingsBatching(),
  "findings-first-calls": findingsFirstCalls(),
  "findings-cost": findingsCost(),
  "chart-cost": chart("cost", {
    title: "Cost per task",
    unit: "US cents",
    scale: 100,
    label: (v) => (v < 1 ? v.toFixed(2) : v.toFixed(1)),
  }),
  "model-table": modelTable(),
  "scenario-tables": scenarioTables(),
  // The prompt the runner gives for the first scenario, with an example of
  // the URL it opens.
  "example-scenario": escape(scenarios[0].id),
  "example-prompt": escape(
    scenarioPrompt(scenarios[0], {
      url: `http://127.0.0.1:53412${scenarios[0].path}?run=3f9c2a1b7d4e`,
    }),
  ),
  "data-file": options.data
    ? escape(path.basename(options.data))
    : "results.jsonl",
  ...extraFills(),
};
for (const server of servers) {
  const tools = toolDefinitions(server);
  fills[`version:${server}`] = escape(serverVersion(server));
  fills[`tools:${server}`] =
    `${tools.count} tools, ${tools.chars.toLocaleString("en-US")} characters`;
}

// Without --extra, the parts of the template about the second round go.
const template = (await readFile(options.template, "utf8")).replace(
  extra ? /<!-- \/?extra -->/g : /<!-- extra -->[\s\S]*?<!-- \/extra -->/g,
  "",
);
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

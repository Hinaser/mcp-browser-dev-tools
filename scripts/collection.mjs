// The collection: watch templates that people sent in, in docs/collection/,
// and the page that shows them with the ones the package comes with, in
// English, Japanese and Chinese.
//
//   node scripts/collection.mjs
//
// writes docs/collection.html, docs/ja/collection.html and
// docs/zh/collection.html. Run it after adding or changing a template:
// the tests refuse a page that is not what this makes.
import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { WATCH_FILE_BYTES, checkWatchPlan } from "../src/watch-command.mjs";
import { isHomeWatchName } from "../src/watch-home.mjs";
import {
  BUILTIN_TEMPLATES,
  TEMPLATE_BYTES,
  fillTemplate,
  parseTemplate,
  templateProbe,
} from "../src/watch-templates.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const COLLECTION = path.join(ROOT, "docs", "collection");
const SITE = "https://hinaser.github.io/mcp-browser-dev-tools/";
const REPO = "https://github.com/Hinaser/mcp-browser-dev-tools";

// What an entry may be called: what a watch may, without the words the
// watch command reads as its own. Its file is saved as watch-<name>.json
// by whoever takes it, which must itself be a name a watch may have, and
// is no file that something else of theirs is likely to be.
const ENTRY_NAME = /^[a-z0-9][a-z0-9-]{0,33}$/;
const savedAs = (name) => `watch-${name}.json`;
const COMMAND_WORDS = [
  "ls",
  "stop",
  "rm",
  "allow",
  "verify",
  "templates",
  "new",
  "start",
];
// A site that is not the reader's own is asked no more often than this.
export const COLLECTION_FETCH_MS = 60_000;
// The site of an entry, as its url writes it: https, a host in lower case
// with a parameter where it has one, a port where it has one, and nothing
// that a reader of the card could take for another site.
const SITE_OF =
  /^https:\/\/((?:[a-z0-9.-]|\$\{[a-z][a-z0-9_]*\})+(?::[0-9]{1,5})?)(?=\/|$)/;

// Whether a host, as an entry writes it, is a name that a browser reads
// as it stands: not an address in numbers, in whatever form (0x7f000001
// is 127.0.0.1 to a browser), and not this computer. A parameter's value
// is its user's to give.
function plainHost(written) {
  const host = written
    .replace(/:[0-9]+$/, "")
    .replaceAll(/\$\{[a-z][a-z0-9_]*\}/g, "p");
  let read;
  try {
    read = new URL(`https://${host}/`).hostname;
  } catch {
    return false;
  }
  const last = host.split(".").at(-1);
  return (
    read === host &&
    !host.endsWith(".") &&
    host !== "localhost" &&
    last !== "localhost" &&
    (written.includes("${") || /^[a-z][a-z0-9-]*$/.test(last)) &&
    !/^(?:0x[0-9a-f]*|[0-9]+)$/.test(last)
  );
}

async function templatesIn(directory) {
  const names = (await readdir(directory))
    .filter((file) => file.endsWith(".json"))
    .map((file) => file.slice(0, -".json".length))
    .sort();
  return Promise.all(
    names.map(async (name) => ({
      name,
      bytes: await readFile(path.join(directory, `${name}.json`)),
    })),
  );
}

// The names of the collection's templates. Its folder holds README.md and
// one plain .json file for each: a folder, a link or anything else in it
// is refused, so that nothing there goes unread.
export async function collectionNames(directory = COLLECTION) {
  const names = [];
  const entries = await readdir(directory, { withFileTypes: true });
  if (!entries.some((entry) => entry.name === "README.md")) {
    throw new Error("docs/collection/README.md, the guide, is not there");
  }
  for (const entry of entries) {
    if (!entry.isFile()) {
      throw new Error(
        `docs/collection/${entry.name} is not a plain file: the folder holds README.md and one .json file for each template`,
      );
    }
    if (entry.name.endsWith(".json")) {
      names.push(entry.name.slice(0, -".json".length));
    } else if (entry.name !== "README.md") {
      throw new Error(
        `docs/collection/${entry.name}: the folder holds README.md and one .json file for each template`,
      );
    }
  }
  return names.sort();
}

// What is wrong with a template as an entry of the collection, in words
// for its writer; nothing when it can be one. The package's own reader
// says first whether it is a template at all: one names no program, has
// no step that acts and runs no script in the page.
export function entryProblems({ name, bytes }, { builtinNames }) {
  if (!ENTRY_NAME.test(name) || !isHomeWatchName(name)) {
    return [
      "the file's name must be 1 to 34 of a-z, 0-9 and -, beginning with a letter or a digit, and end in .json",
    ];
  }
  if (bytes.length > TEMPLATE_BYTES) {
    return [`the template is larger than ${TEMPLATE_BYTES / 1024} KB`];
  }
  if (COMMAND_WORDS.includes(name)) {
    return [`${name} is a word of the watch command`];
  }
  if (builtinNames.includes(name)) {
    return [`the package comes with a template called ${name}`];
  }
  let template;
  try {
    template = parseTemplate(bytes, { name });
    checkWatchPlan(
      {
        acting: false,
        arm: { name: "template", tab: "own", ...templateProbe(template) },
      },
      { env: {} },
    );
  } catch (error) {
    return [error.message];
  }
  const problems = [];
  // A description is read beside commands that its reader fills in.
  for (const [where, text] of [
    ["template.description", template.description],
    ...Object.entries(template.params).flatMap(([param, spec]) => [
      [`template.params.${param}.description`, spec.description],
      ...(spec.default === undefined
        ? []
        : [[`template.params.${param}.default`, spec.default]]),
    ]),
  ]) {
    if (/[`$\\'\u2018-\u201b]/.test(text)) {
      problems.push(
        `${where} must be plain words: no quote ('), \`, $ or backslash, which a shell reads as its own`,
      );
    }
  }
  if (!template.verified) {
    problems.push(
      "template.verified must say when you last saw it work, and with which version",
    );
  }
  if (!template.verify) {
    problems.push(
      "verify must say what the watch expects of its page, so that watch verify can tell when the site has changed",
    );
  }
  // One site, the one the card names: where the page is, where the watch
  // may read, and what a trigger asks.
  const { url, urlPrefix, triggers } = template.watch;
  const site = SITE_OF.exec(url)?.[0];
  // A parameter of the host is given by whoever makes the watch: with a
  // default, the entry itself would say where the watch goes, unread.
  for (const [, param] of (site ?? "").matchAll(/\$\{([a-z][a-z0-9_]*)\}/g)) {
    if (template.params[param]?.default !== undefined) {
      problems.push(
        `template.params.${param} stands in the host of url, and so has no default`,
      );
    }
  }
  // A default in an address is tried by nobody until a watch is made
  // without the value: it must be one that any place of an address takes.
  for (const [param, spec] of Object.entries(template.params)) {
    if (
      spec.default !== undefined &&
      [url, urlPrefix].some((address) => address?.includes(`\${${param}}`)) &&
      !/^(?!\.{1,2}$)[A-Za-z0-9._~-]+$/.test(spec.default)
    ) {
      problems.push(
        `template.params.${param}.default stands in an address: it is letters, digits, - _ . and ~ only, and not . or ..`,
      );
    }
  }
  // An address is read as it is written: nothing in it that a browser
  // takes out (a tab, a line's end) or writes another way, and no escape
  // that a value would complete (%${a}, %2${a}), which reads as the
  // template's own for one value and as the value's for the next.
  for (const [field, address] of [
    ["url", url],
    ["urlPrefix", urlPrefix],
  ]) {
    if (/[^\x21-\x7e]/.test(address ?? "")) {
      problems.push(
        `${field} is written in ASCII, with no space: escape what is not (%20)`,
      );
    }
    if (/%(?![0-9A-Fa-f]{2})/.test(address ?? "")) {
      problems.push(
        `${field} has a % that is not a whole escape (% and two of 0-9, a-f): a parameter may not complete one`,
      );
    }
  }
  // And the watch it makes is one: with each default where it stands,
  // and a short value for what its user gives, as watch new would fill it.
  if (site) {
    const inHost = [...site.matchAll(/\$\{([a-z][a-z0-9_]*)\}/g)].map(
      ([, param]) => param,
    );
    const asked = Object.entries(template.params).filter(
      ([, spec]) => spec.default === undefined,
    );
    try {
      const filled = fillTemplate(
        {
          ...template,
          // As the card's commands name it: by the file they save.
          name: savedAs(name).slice(0, -".json".length),
          params: Object.fromEntries(
            Object.entries(template.params).map(([param, spec]) => [
              param,
              spec.default === undefined ? { ...spec, match: "[a-z.]+" } : spec,
            ]),
          ),
        },
        Object.fromEntries(
          asked.map(([param]) => [
            param,
            inHost.includes(param) ? "zz.example" : "zz",
          ]),
        ),
      );
      if (
        Buffer.byteLength(`${JSON.stringify(filled, null, 2)}\n`) >
        WATCH_FILE_BYTES
      ) {
        throw new Error(
          `the watch file would be larger than ${WATCH_FILE_BYTES / 1024} KB`,
        );
      }
      const made = { ...filled };
      delete made.from;
      delete made.verify;
      checkWatchPlan(
        { acting: false, arm: { name: "template", tab: "own", ...made } },
        { env: {} },
      );
    } catch (error) {
      problems.push(`with its defaults, it makes no watch: ${error.message}`);
    }
  }
  if (!site || !plainHost(SITE_OF.exec(url)[1])) {
    problems.push(
      "url must begin with https:// and a host by its name, in lower case, as a browser would write it: no user name, no address in numbers, no localhost",
    );
  } else if (
    urlPrefix !== undefined &&
    urlPrefix !== site &&
    !urlPrefix.startsWith(`${site}/`)
  ) {
    problems.push(`urlPrefix must be of the site of url, ${site}`);
  }
  // Each such trigger asks by itself: what counts is all of them together.
  const intervals = [];
  for (const trigger of triggers) {
    if (trigger.source !== "fetch") {
      continue;
    }
    const { url: asked, everyMs, outsidePrefix } = trigger.fetch ?? {};
    intervals.push(BigInt(everyMs ?? COLLECTION_FETCH_MS));
    if (typeof asked !== "string" || !/^\/(?!\/)/.test(asked)) {
      problems.push(
        `the trigger ${trigger.name} must ask a path of its site: fetch.url begins with one /`,
      );
    }
    if (outsidePrefix !== undefined) {
      problems.push(
        `the trigger ${trigger.name} may not ask outside urlPrefix (fetch.outsidePrefix)`,
      );
    }
  }
  // The sum of 1/everyMs against 1/minute, in whole numbers.
  const all = intervals.reduce((product, ms) => product * ms, 1n);
  if (
    intervals.reduce((sum, ms) => sum + all / ms, 0n) *
      BigInt(COLLECTION_FETCH_MS) >
    all
  ) {
    problems.push(
      `its triggers ask the site more often than once a minute between them: give one trigger fetch.everyMs of ${COLLECTION_FETCH_MS} or more, two of ${2 * COLLECTION_FETCH_MS} or more each, and so on`,
    );
  }
  return problems;
}

// The templates of the collection and of the package, read. Throws for a
// file in the collection that cannot be an entry.
export async function readCollection() {
  const builtin = (await templatesIn(BUILTIN_TEMPLATES)).map(
    ({ name, bytes }) => parseTemplate(bytes, { name }),
  );
  const builtinNames = builtin.map(({ name }) => name);
  const entries = [];
  for (const name of await collectionNames()) {
    const file = {
      name,
      bytes: await readFile(path.join(COLLECTION, `${name}.json`)),
    };
    const problems = entryProblems(file, { builtinNames });
    if (problems.length > 0) {
      throw new Error(
        `docs/collection/${file.name}.json: ${problems.join("; ")}`,
      );
    }
    entries.push(parseTemplate(file.bytes, { name: file.name }));
  }
  return { builtin, entries };
}

const esc = (text) =>
  String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const LANGUAGES = {
  en: {
    tag: "en",
    folder: "",
    label: "English",
    title: "Watch collection",
    metaDescription:
      "Templates for the watch command of mcp-browser-dev-tools, sent in by the people who use them: each waits on one kind of page and reports what is new on it. Take one, give it your values, and send your own by pull request.",
    languages: "Language",
    lead: "Templates for the <code>watch</code> command, written by the people who use them. Each waits on one kind of page and tells you when it has something new: take one, give it your values, and check it against your own page. A template only reads. It names no program, and has no step that clicks or types.",
    useTitle: "Using one",
    use: [
      "Copy the commands on a template's card, and put your own value wherever they have <code>…</code>. The first one downloads the template's file (in Windows PowerShell 5, write <code>curl.exe</code>).",
      "<code>watch new</code> makes a watch file from it with your values, in the home folder. The commands call the watch as its template is called: give it a name of your own when you make more than one.",
      "<code>mcp-browser-dev-tools watch verify &lt;name&gt;</code> opens the page once and says whether the watch reads what it expects. A site changes its markup when it likes, so run it before you rely on a watch, and again when one has been silent for too long.",
      "<code>mcp-browser-dev-tools watch &lt;name&gt;</code> runs it, and prints one JSON line for each thing that happens.",
    ],
    useNote: (docs) =>
      `Templates need version 0.7.0 or later, and a Chrome or Edge that listens on a debugging port. <a href="${docs}">The <code>watch</code> command</a> has the rest: running a program on an event, keeping a watcher in a terminal, and writing a template.`,
    communityTitle: "The collection",
    communityLead:
      "Each came in by pull request, and was last seen working by its writer on the day and with the version it gives.",
    builtinTitle: "With the package",
    builtinLead:
      "These come with the package: there is nothing to download, and <code>watch templates</code> lists them.",
    give: "You give",
    nothingToGive: "Nothing",
    reports: "It reports",
    reads: "It reads",
    readsPage: "the page's elements, as the page changes them",
    readsFetch: (every) => `an address of the site, ${every}`,
    minutes: (n) => (n === 1 ? "every minute" : `every ${n} minutes`),
    seconds: (n) => `every ${n} seconds`,
    seen: "Last seen working",
    seenWith: (date, version) => `${date}, with ${version}`,
    match: "must match",
    fallback: "if not given:",
    copy: "Copy",
    copied: "Copied",
    copyFailed: "Copy failed",
    download: "Download",
    source: "Source",
    history: "History",
    addTitle: "Add yours",
    add: (guide) =>
      `A watch you wrote for a site that other people use belongs here. Send a pull request with its file and the pages made from it: <a href="${guide}">how to add a template</a> says what the file must hold, how the pages are made and what is checked. Nothing of your own goes into it, no address, id or account: what differs from one person to the next is a parameter.`,
    more: (intro, gallery) =>
      `The <a href="${intro}">introduction</a> explains the server and its watcher, and the <a href="${gallery}">gallery</a> shows what an agent does with it.`,
    entryLanguage: null,
  },
  ja: {
    tag: "ja",
    folder: "ja/",
    label: "日本語",
    title: "ウォッチのテンプレート集",
    metaDescription:
      "mcp-browser-dev-tools の watch コマンド用のテンプレート集です。使っている人が書いたもので、それぞれが 1 種類のページを見張り、新しく現れたものを知らせます。値を入れて使い、自分のテンプレートはプルリクエストで送れます。",
    languages: "言語",
    lead: "<code>watch</code> コマンド用のテンプレートを、使っている人たちが書いて持ち寄る場所です。それぞれが 1 種類のページを見張り、新しいものが現れたら知らせます。気に入ったものに自分の値を入れ、自分のページで確かめてから使ってください。テンプレートはページを読むだけです。プログラムを起動せず、クリックや入力をするステップも持ちません。",
    useTitle: "使い方",
    use: [
      "テンプレートのカードにあるコマンドをコピーし、<code>…</code> のところに自分の値を入れます。1 行目がテンプレートのファイルをダウンロードします (Windows PowerShell 5 では <code>curl.exe</code> と書きます)。",
      "<code>watch new</code> が、自分の値を入れたウォッチファイルをホームフォルダに作ります。コマンドではウォッチにテンプレートと同じ名前を付けています。2 つ以上作るときは、それぞれに好きな名前を付けてください。",
      "<code>mcp-browser-dev-tools watch verify &lt;名前&gt;</code> はページを 1 度だけ開き、ウォッチが期待どおりに読めるかを答えます。サイトのマークアップは予告なく変わるので、使い始める前と、長く何も知らせてこないときに実行してください。",
      "<code>mcp-browser-dev-tools watch &lt;名前&gt;</code> で動かします。起きたことごとに JSON を 1 行出力します。",
    ],
    useNote: (docs) =>
      `テンプレートにはバージョン 0.7.0 以降と、デバッグポートを開いた Chrome か Edge が必要です。イベントでプログラムを動かす方法、ウォッチャーをターミナルに置く方法、テンプレートの書き方は <a href="${docs}" hreflang="en"><code>watch</code> コマンドの説明</a> (英語) にあります。`,
    communityTitle: "テンプレート集",
    communityLead:
      "どれもプルリクエストで加わったものです。書いた人が最後に動作を確かめた日とバージョンを、それぞれに記しています。",
    builtinTitle: "パッケージに入っているもの",
    builtinLead:
      "パッケージに同梱されています。ダウンロードは不要で、<code>watch templates</code> で一覧できます。",
    give: "渡す値",
    nothingToGive: "なし",
    reports: "知らせる内容",
    reads: "読むもの",
    readsPage: "ページの要素 (ページが書き換えるたびに)",
    readsFetch: (every) => `サイト自身のアドレス (${every})`,
    minutes: (n) => `${n} 分ごと`,
    seconds: (n) => `${n} 秒ごと`,
    seen: "最後に動作を確認",
    seenWith: (date, version) => `${date}、${version} で`,
    match: "形式",
    fallback: "省略時:",
    copy: "コピー",
    copied: "コピーしました",
    copyFailed: "コピーできませんでした",
    download: "ダウンロード",
    source: "ソース",
    history: "履歴",
    addTitle: "自分のテンプレートを追加する",
    add: (guide) =>
      `ほかの人も使うサイトのために書いたウォッチは、ここに置けます。そのファイルと、そこから作り直したページを入れたプルリクエストを送ってください。何を書くか、ページをどう作るか、何が検査されるかは <a href="${guide}" hreflang="en">テンプレートの追加方法</a> (英語) にあります。自分のアドレスや ID、アカウントは入れません。人によって違うものはパラメーターにします。`,
    more: (intro, gallery) =>
      `サーバーと見張りのしくみは<a href="${intro}">紹介ページ</a>で、エージェントに頼めることは<a href="${gallery}">ギャラリー</a>で説明しています。`,
    entryLanguage:
      "テンプレートの説明は、書いた人の言葉 (英語) のまま載せています。",
  },
  zh: {
    tag: "zh-Hans",
    folder: "zh/",
    label: "中文",
    title: "监视模板集",
    metaDescription:
      "mcp-browser-dev-tools 的 watch 命令模板集，由使用者编写：每个模板监视一类页面，并报告其中新出现的内容。填入自己的值即可使用，也可以通过拉取请求提交自己的模板。",
    languages: "语言",
    lead: "这里收集 <code>watch</code> 命令的模板，由使用它的人编写。每个模板监视一类页面，有新内容时通知你：选一个，填入自己的值，先在自己的页面上验证再使用。模板只读取页面，不启动任何程序，也没有点击或输入的步骤。",
    useTitle: "用法",
    use: [
      "复制模板卡片上的命令，把其中的 <code>…</code> 换成你自己的值。第一行下载模板文件（在 Windows PowerShell 5 中请写 <code>curl.exe</code>）。",
      "<code>watch new</code> 用你的值在主文件夹中生成监视文件。命令里监视与模板同名；要生成多个时，请各自另起名称。",
      "<code>mcp-browser-dev-tools watch verify &lt;名称&gt;</code> 打开页面一次，告诉你监视是否读到了预期的内容。网站随时可能改动标记，所以在依赖一个监视之前，以及它长时间没有动静时，都请运行一次。",
      "<code>mcp-browser-dev-tools watch &lt;名称&gt;</code> 运行它，每发生一件事输出一行 JSON。",
    ],
    useNote: (docs) =>
      `模板需要 0.7.0 或更高版本，以及开放调试端口的 Chrome 或 Edge。事件发生时运行程序、把监视器放在终端里、编写模板的方法，见 <a href="${docs}" hreflang="en"><code>watch</code> 命令的说明</a>（英文）。`,
    communityTitle: "模板集",
    communityLead:
      "每个模板都通过拉取请求加入，并注明了作者最后一次确认可用的日期和版本。",
    builtinTitle: "随包附带",
    builtinLead:
      "这些模板随包附带，无需下载，可用 <code>watch templates</code> 列出。",
    give: "需要提供",
    nothingToGive: "无",
    reports: "报告内容",
    reads: "读取对象",
    readsPage: "页面元素（页面更新时）",
    readsFetch: (every) => `网站自身的一个地址（${every}）`,
    minutes: (n) => `每 ${n} 分钟`,
    seconds: (n) => `每 ${n} 秒`,
    seen: "最后确认可用",
    seenWith: (date, version) => `${date}，版本 ${version}`,
    match: "格式",
    fallback: "未提供时：",
    copy: "复制",
    copied: "已复制",
    copyFailed: "复制失败",
    download: "下载",
    source: "源文件",
    history: "历史",
    addTitle: "添加你的模板",
    add: (guide) =>
      `为别人也在用的网站写的监视，可以放在这里。提交一个包含该文件和由它重新生成的页面的拉取请求即可：<a href="${guide}" hreflang="en">如何添加模板</a>（英文）说明了文件要包含什么、如何生成页面、会检查什么。不要写入你自己的地址、ID 或账号：因人而异的内容都作为参数。`,
    more: (intro, gallery) =>
      `服务器和监视的原理见<a href="${intro}">介绍页</a>，代理能做的事见<a href="${gallery}">示例集</a>。`,
    entryLanguage: "模板的说明保留作者的原文（英文）。",
  },
};

function every(ms, text) {
  return ms % 60_000 === 0
    ? text.minutes(ms / 60_000)
    : text.seconds(ms / 1000);
}

function card(template, { text, builtin }) {
  const { name, description, params, verified, watch } = template;
  // The site, with a parameter's name where the host has one.
  const host = (SITE_OF.exec(watch.url)?.[1] ?? "").replaceAll(
    /\$\{(\w+)\}/g,
    "<$1>",
  );
  const required = Object.entries(params).filter(
    ([, spec]) => spec.default === undefined,
  );
  // Nothing in the commands is the shell's own to read: a value stands in
  // single quotes, where sh and PowerShell take it as it is written, with
  // … where the reader puts theirs. They make the watch and stop there:
  // pasted whole, they run no watch, and so not one that was there under
  // the name already.
  const from = builtin ? name : `./${savedAs(name)}`;
  const given = required.map(([param]) => ` --param '${param}=…'`);
  const commands = [
    ...(builtin
      ? []
      : [`curl -fsSL -o ${savedAs(name)} ${SITE}collection/${name}.json`]),
    `mcp-browser-dev-tools watch new ${name} --from ${from}${given.join("")}`,
  ];
  const own = text.entryLanguage ? ' lang="en"' : "";
  const paramRows = Object.entries(params).map(
    ([param, spec]) =>
      `              <li><code>${esc(param)}</code>: <span${own}>${esc(spec.description)}</span> <small>${text.match} <code>${esc(spec.match)}</code>${
        spec.default === undefined
          ? ""
          : ` · ${text.fallback} <code>${esc(spec.default)}</code>`
      }</small></li>`,
  );
  const reads = [
    ...new Set(
      watch.triggers.map((trigger) =>
        trigger.source === "fetch"
          ? text.readsFetch(
              every(trigger.fetch?.everyMs ?? COLLECTION_FETCH_MS, text),
            )
          : text.readsPage,
      ),
    ),
  ];
  const reported = watch.triggers.map(
    (trigger) =>
      `<code>${esc(trigger.name)}</code>: ${Object.keys(
        trigger.fields ?? { text: {} },
      )
        .map((field) => `<code>${esc(field)}</code>`)
        .join(", ")}`,
  );
  const file = builtin
    ? `templates/${name}.json`
    : `docs/collection/${name}.json`;
  const links = [
    ...(builtin
      ? []
      : [
          `<a href="${text.folder ? "../" : ""}collection/${name}.json" download="${savedAs(name)}">${text.download}</a>`,
        ]),
    `<a href="${REPO}/blob/main/${file}">${text.source}</a>`,
    `<a href="${REPO}/commits/main/${file}">${text.history}</a>`,
  ];
  return `          <article id="${name}">
            <header>
              <h3><a href="#${name}"><code>${name}</code></a></h3>
              <span class="site">${esc(host)}</span>
            </header>
            <p class="what"${own}>${esc(description)}</p>
            <dl>
              <dt>${text.give}</dt>
              <dd>${
                paramRows.length > 0
                  ? `\n            <ul class="params">\n${paramRows.join("\n")}\n            </ul>\n              `
                  : text.nothingToGive
              }</dd>
              <dt>${text.reports}</dt>
              <dd>${reported.join("<br />")}</dd>
              <dt>${text.reads}</dt>
              <dd>${reads.join("<br />")}</dd>${
                verified
                  ? `\n              <dt>${text.seen}</dt>\n              <dd>${text.seenWith(esc(verified.date), esc(verified.version))}</dd>`
                  : ""
              }
            </dl>
            <div class="cmd">
              <pre id="cmd.${name}">${esc(commands.join("\n"))}</pre>
              <button class="copy" type="button" data-done="${text.copied}" data-failed="${text.copyFailed}" data-copy="cmd.${name}">${text.copy}</button>
            </div>
            <p class="links">${links.join(" · ")}</p>
          </article>`;
}

function page({ builtin, entries }, language) {
  const text = LANGUAGES[language];
  const up = text.folder ? "../" : "";
  const address = (name) => `${SITE}${LANGUAGES[name].folder}collection.html`;
  const alternates = [
    ...Object.entries(LANGUAGES).map(([name, { tag }]) => [tag, address(name)]),
    ["x-default", address("en")],
  ]
    .map(
      ([tag, href]) =>
        `    <link rel="alternate" hreflang="${tag}" href="${href}" />`,
    )
    .join("\n");
  const buttons = Object.entries(LANGUAGES)
    .map(([name, { tag, folder, label }]) => {
      const href =
        name === language
          ? `collection.html?lang=${name}`
          : `${up}${folder}collection.html?lang=${name}`;
      return `<a href="${href}" lang="${tag}" hreflang="${tag}" data-lang="${name}"${
        name === language ? ' aria-current="page"' : ""
      }>${label}</a>`;
    })
    .join("");
  const cards = (templates, options) =>
    templates.map((template) => card(template, options)).join("\n");
  const docs = `${REPO}/blob/main/docs/watch-command.md#templates`;
  const guide = `${REPO}/tree/main/docs/collection#readme`;
  return `<!doctype html>
<!-- Made by scripts/collection.mjs from docs/collection/ and templates/: change those, not this file. -->
<html lang="${text.tag}">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${text.title} · mcp-browser-dev-tools</title>
    <meta name="description" content="${esc(text.metaDescription)}" />
    <meta property="og:type" content="website" />
    <meta property="og:title" content="${text.title} · mcp-browser-dev-tools" />
    <meta property="og:description" content="${esc(text.metaDescription)}" />
    <meta property="og:image" content="${SITE}images/demo-watch.jpg" />
    <meta name="twitter:card" content="summary_large_image" />
${alternates}
    <script src="${up}js/lang.js"></script>
    <link rel="stylesheet" href="${up}css/gallery.css" />
    <link rel="stylesheet" href="${up}css/lang.css" />
    <link rel="stylesheet" href="${up}css/collection.css" />
  </head>
  <body>
    <header class="top">
      <div class="wrap">
        <div class="topbar">
          <p class="eyebrow"><a href="./">mcp-browser-dev-tools</a></p>
          <nav class="langs" aria-label="${text.languages}">${buttons}</nav>
        </div>
        <h1>${text.title}</h1>
        <p class="lead">${text.lead}</p>
      </div>
    </header>

    <main>
      <div class="wrap">
        <section class="use">
          <h2>${text.useTitle}</h2>
          <ol>
${text.use.map((step) => `            <li>${step}</li>`).join("\n")}
          </ol>
          <p>${text.useNote(docs)}</p>
        </section>

        <section>
          <h2>${text.communityTitle}</h2>
          <p class="note">${text.communityLead}${
            text.entryLanguage ? ` ${text.entryLanguage}` : ""
          }</p>
          <div class="grid">
${cards(entries, { text, builtin: false })}
          </div>
        </section>

        <section>
          <h2>${text.builtinTitle}</h2>
          <p class="note">${text.builtinLead}</p>
          <div class="grid">
${cards(builtin, { text, builtin: true })}
          </div>
        </section>

        <section class="more">
          <h2>${text.addTitle}</h2>
          <p>${text.add(guide)}</p>
          <p>${text.more("./", "gallery.html")}</p>
        </section>
      </div>
    </main>

    <script src="${up}js/copy.js"></script>
  </body>
</html>
`;
}

// Each page of the collection, by its path under the repository.
export function collectionPages(collection) {
  return new Map(
    Object.entries(LANGUAGES).map(([language, { folder }]) => [
      `docs/${folder}collection.html`,
      page(collection, language),
    ]),
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  for (const [file, html] of collectionPages(await readCollection())) {
    await writeFile(path.join(ROOT, file), html);
    console.log(file);
  }
}

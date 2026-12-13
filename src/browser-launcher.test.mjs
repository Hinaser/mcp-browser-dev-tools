import test from "node:test";
import assert from "node:assert/strict";

import {
  assertLaunchUrl,
  buildBrowserLaunchArgs,
  findBrowserExecutable,
  getBrowserCandidates,
  splitPathEntries,
} from "./browser-launcher.mjs";

test("buildBrowserLaunchArgs refuses a url the browser would read as a switch", () => {
  for (const family of ["chromium", "edge", "firefox"]) {
    for (const url of [
      "--remote-debugging-address=0.0.0.0",
      "-new-instance",
      "/no-sandbox",
      " --flag",
      "javascript:alert(1)",
      "example.com",
    ]) {
      assert.throws(
        () => buildBrowserLaunchArgs({ family, url }),
        /absolute URL that starts with its scheme/,
        `${family} ${url}`,
      );
    }
  }
});

test("assertLaunchUrl accepts the URLs a browser opens at launch", () => {
  for (const url of [
    "http://127.0.0.1:3000",
    "https://example.com/app?q=1",
    "file:///tmp/page.html",
    "about:blank",
    "data:text/html,<p>hi</p>",
    "chrome://version",
    "edge://settings",
    "chrome-extension://abcdefghijklmnop/page.html",
    "about:preferences#privacy",
    "about:debugging#/runtime/this-firefox",
    "chrome://new-tab-page/",
    "chrome-extension://abcdefghijklmnopabcdefghijklmnop/popup.html",
    "chrome://settings/passwords?search=x#top",
    // What a page's own query or content holds is the page's business.
    "https://regex101.com/?regex=\\d%2B",
    "https://example.org/?value=%00",
    'data:text/html,<script>console.log("a\\nb")</script>',
    "http://user:pass@127.0.0.1:3000",
    "http://[::1]:3000",
    "https://münchen.de/",
    "https://example.com/straße?q=é#é",
    "data:text/html,<p>caf%C3%A9 au lait</p>",
  ]) {
    assert.doesNotThrow(() => assertLaunchUrl(url), url);
  }
});

test("assertLaunchUrl refuses a Windows path, which the browser would open as a file", () => {
  for (const url of [
    "C:\\Users\\me\\page.html",
    "c:/Users/me/page.html",
    "D:page.html",
    "javascript:alert(1)",
    "--remote-debugging-address=0.0.0.0",
    "/tmp/page.html",
    "view-source:javascript:alert(1)",
    "about:READER?url=javascript:alert(1)",
    // Firefox corrects a mistyped scheme on its command line.
    "ile:///etc/passwd",
    "le:///etc/passwd",
    "view-source:ile:///etc/passwd",
    "ttp://example.com",
    "mailto:someone@example.com",
    // Chrome tries what it cannot read as a URL as a path under the
    // working directory: with a folder named chrome:%00 there, this
    // opened the file.
    "chrome:%00/../../secret.txt",
    "chrome-extension:%00/../../secret.txt",
    "chrome:version",
    "chrome://%00/../../secret.txt",
    "edge:x/../../secret.txt",
    "about:%00/../../secret.txt",
    "about:blank/../../secret.txt",
    "view-source:chrome:%00/../../secret.txt",
    // Chrome reads a host that starts with a digit as an address, and one
    // it cannot read makes the argument a path: these opened the file.
    "chrome://08/../../../secret.txt",
    "chrome://4294967296/../../../secret.txt",
    "chrome://0x100000000/../../../secret.txt",
    "chrome://1.2.3.4.5/../../../secret.txt",
    "chrome-extension://08/../../../secret.txt",
    "chrome://xn--a/../../../secret.txt",
    "chrome://a--b/",
    "chrome://a-/",
    "moz-extension://0a1b2c3d/page.html",
    "about:blank?x",
    "https://example.com/\u007fdel",
    // Chrome takes a data: URL with a letter outside ASCII for a path:
    // these opened the file.
    "data:é/../../../secret.txt",
    "data:text/html;charset=utf-8,é",
    "DATA:a\u00a0b",
    "about:blank#é",
    "chrome://version/é",
    "https://example.com/\u0085c1",
    "https://example.com/\ttab",
    // The wrappers other than one view-source: are not pages to start on.
    "filesystem:https://example.com/../../secret.txt",
    "filesystem:data:,/../../secret.txt",
    "blob:https://example.com/0b1c2d3e",
    "blob:null/550e8400-e29b-41d4-a716-446655440000",
    "jar:file:///tmp/a.jar!/page.html",
    "about:reader?url=https%3A%2F%2Fexample.com",
    "read://https_example.com/?url=https%3A%2F%2Fexample.com",
    "view-source:view-source:https://example.com",
    // Not even one view-source: with a letter outside ASCII behind it,
    // Chrome took the whole argument for a path and opened the file.
    "view-source:https://example.com",
    "view-source:https://example.com/é/../../../secret.txt",
    "view-source:chrome://version",
    "view-source:C:\\Users\\me\\page.html",
    "view-source:view-source:view-source:view-source:view-source:about:blank",
  ]) {
    assert.throws(() => assertLaunchUrl(url), /absolute URL/, url);
  }
});

test("a launch URL with letters outside ASCII goes on the command line in ASCII", () => {
  const last = (url) =>
    buildBrowserLaunchArgs({ family: "chromium", url }).at(-1);
  // As typed, Chrome took a host with a zero-width joiner for a path.
  assert.equal(last("https://münchen.de/"), "https://xn--mnchen-3ya.de/");
  assert.equal(
    last("https://example.com/straße?q=é#é"),
    "https://example.com/stra%C3%9Fe?q=%C3%A9#%C3%A9",
  );
  assert.equal(last("file:///tmp/é.html"), "file:///tmp/%C3%A9.html");
  for (const url of [
    "https://a\u200db.example/",
    "https://\u{e0001}.example/",
    "https://\u2488.example/",
  ]) {
    let argument = null;
    try {
      argument = last(url);
    } catch {
      // Refused is as good as rewritten.
    }
    assert.ok(
      argument === null || /^[\x21-\x7e]+$/.test(argument),
      `${JSON.stringify(url)} went on as ${JSON.stringify(argument)}`,
    );
  }
  // An address already in ASCII goes as typed.
  assert.equal(last("http://127.0.0.1:3000"), "http://127.0.0.1:3000");
  assert.equal(
    buildBrowserLaunchArgs({
      family: "firefox",
      url: "https://münchen.de/",
    }).at(-1),
    "https://xn--mnchen-3ya.de/",
  );
});

test("getBrowserCandidates includes WSL Chrome paths for Chromium", () => {
  const candidates = getBrowserCandidates(
    "chromium",
    {
      PATH: "/usr/bin",
      WSL_INTEROP: "/run/WSL/1_interop",
    },
    "wsl",
  );

  assert.deepEqual(candidates.slice(0, 2), ["chromium-browser", "chromium"]);
  assert.equal(
    candidates.includes(
      "/mnt/c/Program Files/Google/Chrome/Application/chrome.exe",
    ),
    true,
  );
});

test("getBrowserCandidates uses native Windows executable paths on win32", () => {
  const candidates = getBrowserCandidates("chromium", {}, "win32");

  assert.equal(
    candidates.includes(
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    ),
    true,
  );
  assert.equal(
    candidates.includes(
      "/mnt/c/Program Files/Google/Chrome/Application/chrome.exe",
    ),
    false,
  );
});

test("getBrowserCandidates includes native Windows Edge paths on win32", () => {
  const candidates = getBrowserCandidates("edge", {}, "win32");

  assert.equal(
    candidates.includes(
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    ),
    true,
  );
  assert.equal(
    candidates.includes(
      "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    ),
    true,
  );
});

test("buildBrowserLaunchArgs builds Chromium args", () => {
  assert.deepEqual(
    buildBrowserLaunchArgs({
      family: "chromium",
      url: "http://127.0.0.1:3000",
      remoteDebuggingPort: "9222",
      remoteDebuggingAddress: "127.0.0.1",
      userDataDir: "/tmp/profile",
    }),
    [
      "--remote-debugging-address=127.0.0.1",
      "--remote-debugging-port=9222",
      "--user-data-dir=/tmp/profile",
      "http://127.0.0.1:3000",
    ],
  );
});

test("buildBrowserLaunchArgs builds Edge args like Chromium", () => {
  assert.deepEqual(
    buildBrowserLaunchArgs({
      family: "edge",
      url: "http://127.0.0.1:3000",
      remoteDebuggingPort: "9222",
      remoteDebuggingAddress: "127.0.0.1",
      userDataDir: "/tmp/profile",
    }),
    [
      "--remote-debugging-address=127.0.0.1",
      "--remote-debugging-port=9222",
      "--user-data-dir=/tmp/profile",
      "http://127.0.0.1:3000",
    ],
  );
});

test("buildBrowserLaunchArgs appends unsafe flags before the target URL", () => {
  assert.deepEqual(
    buildBrowserLaunchArgs({
      family: "chromium",
      url: "http://127.0.0.1:3000",
      remoteDebuggingPort: "9222",
      unsafeArgs: ["--remote-allow-origins=http://localhost:9222"],
    }),
    [
      "--remote-debugging-port=9222",
      "--remote-allow-origins=http://localhost:9222",
      "http://127.0.0.1:3000",
    ],
  );
});

test("buildBrowserLaunchArgs builds Firefox args", () => {
  assert.deepEqual(
    buildBrowserLaunchArgs({
      family: "firefox",
      url: "http://127.0.0.1:3000",
      remoteDebuggingPort: "9222",
    }),
    ["--remote-debugging-port=9222", "http://127.0.0.1:3000"],
  );
});

test("buildBrowserLaunchArgs uses a dedicated Firefox profile when requested", () => {
  assert.deepEqual(
    buildBrowserLaunchArgs({
      family: "firefox",
      url: "http://127.0.0.1:3000",
      remoteDebuggingPort: "9222",
      userDataDir: "/tmp/profile",
    }),
    [
      "-new-instance",
      "-profile",
      "/tmp/profile",
      "--remote-debugging-port=9222",
      "http://127.0.0.1:3000",
    ],
  );
});

test("findBrowserExecutable passes over a folder of PATH that is not absolute", async (t) => {
  if (process.platform === "win32") {
    t.skip("a program found by name is an .exe there");
    return;
  }
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const path = (await import("node:path")).default;
  const dir = await mkdtemp(path.join(tmpdir(), "browser-path-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const name of ["firefox", "google-chrome", "chromium"]) {
    await writeFile(path.join(dir, name), "#!/bin/sh\nexit 0\n", {
      mode: 0o755,
    });
  }
  const relative = path.relative(process.cwd(), dir);
  for (const family of ["firefox", "chromium"]) {
    // One that is installed where the system keeps it may be found; the
    // one in the relative folder is not.
    const found = await findBrowserExecutable(family, { PATH: relative });
    assert.ok(found === null || path.isAbsolute(found), String(found));
    assert.ok(found === null || !found.startsWith(dir), String(found));
  }
});

test("a folder of PATH is one that is the same from every working directory", () => {
  assert.deepEqual(
    splitPathEntries("/usr/bin:bin:.::./tools:/opt/x", "linux"),
    ["/usr/bin", "/opt/x"],
  );
  // On Windows a folder without its drive is another on each drive.
  assert.deepEqual(
    splitPathEntries(
      "C:\\Windows;\\bin;bin;.;C:tools;\\\\server\\share\\bin;d:/apps",
      "win32",
    ),
    ["C:\\Windows", "\\\\server\\share\\bin", "d:/apps"],
  );
});

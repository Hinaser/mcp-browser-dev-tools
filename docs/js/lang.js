// The site's languages: English at the top level, Japanese in ja/ and
// Chinese (Simplified) in zh/, each page under the same file name.
//
// The language buttons link with ?lang=, which is kept as the visitor's
// choice, also when the link is opened in a new tab. Until they choose, a
// visitor who comes to an English page from outside the site is sent on to
// the version their browser asks for first. navigator.languages is the list
// the browser also sends as Accept-Language, which a static site cannot read.
// A page in Japanese or Chinese is never redirected: its address was chosen.
// Loaded in <head>, so the redirect comes before the page is drawn.
(() => {
  const KEY = "mcp-browser-dev-tools.lang";
  const FOLDERS = { en: "", ja: "ja/", zh: "zh/" };
  const known = (name) => (Object.hasOwn(FOLDERS, name) ? name : null);
  // A browser's language tag. Chinese in Traditional script (zh-Hant, or
  // Taiwan, Hong Kong and Macau) is not offered the Simplified pages; the
  // browser's next language decides.
  const fromBrowser = (tag) => {
    const lower = String(tag).toLowerCase();
    if (/^zh-(?:hant|tw|hk|mo)(?:-|$)/.test(lower) || lower.includes("-hant")) {
      return null;
    }
    return known(lower.split("-")[0]);
  };

  const here = known(document.documentElement.lang.split("-")[0]) ?? "en";
  const folder = location.pathname.slice(
    0,
    location.pathname.lastIndexOf("/") + 1,
  );
  const root = folder.slice(0, folder.length - FOLDERS[here].length);
  const file = location.pathname.slice(folder.length);

  let chosen = null;
  try {
    chosen = known(localStorage.getItem(KEY));
  } catch {
    // Storage can be blocked; ?lang= still counts for the page it opens.
  }
  const params = new URLSearchParams(location.search);
  const asked = known(params.get("lang"));
  if (asked) {
    chosen = asked;
    try {
      localStorage.setItem(KEY, asked);
    } catch {
      // Not kept.
    }
    params.delete("lang");
    const query = params.toString();
    history.replaceState(
      history.state,
      "",
      location.pathname + (query ? `?${query}` : "") + location.hash,
    );
  }

  if (here === "en") {
    let fromSite = false;
    try {
      const from = new URL(document.referrer);
      fromSite =
        from.origin === location.origin && from.pathname.startsWith(root);
    } catch {
      // No referrer, or one that is not a URL: the visit came from outside.
    }
    const preferred = (navigator.languages ?? [navigator.language])
      .map(fromBrowser)
      .find(Boolean);
    const target = chosen ?? (fromSite ? null : preferred);
    if (target && target !== "en") {
      location.replace(
        root + FOLDERS[target] + file + location.search + location.hash,
      );
      return;
    }
  }

  // The language buttons keep the place on the page, also when opened in a
  // new tab.
  const keepPlace = () => {
    for (const link of document.querySelectorAll("a[data-lang]")) {
      link.hash = location.hash;
    }
  };
  document.addEventListener("DOMContentLoaded", keepPlace);
  addEventListener("hashchange", keepPlace);
})();

// Whether url is on prefix's origin and at or under its path: /mail/u/0
// takes /mail/u/0 and /mail/u/0/inbox, and not /mail/u/01. The page makes
// the same check before a reading (outsidePin in page-script.mjs).

export function webUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

export function withinUrlPrefix(url, prefix) {
  const at = webUrl(url);
  const under = webUrl(prefix);
  if (!at || !under || at.origin !== under.origin) {
    return false;
  }
  const base = under.pathname.endsWith("/")
    ? under.pathname
    : `${under.pathname}/`;
  return at.pathname === under.pathname || at.pathname.startsWith(base);
}

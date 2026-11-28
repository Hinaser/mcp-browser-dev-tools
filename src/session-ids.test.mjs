import assert from "node:assert/strict";
import test from "node:test";

import { newSessionId } from "./session-ids.mjs";

test("session ids are short and unique", () => {
  const ids = Array.from({ length: 2000 }, () => newSessionId());
  for (const id of ids) {
    assert.match(id, /^s[0-9a-z]{7}$/);
  }
  assert.equal(new Set(ids).size, ids.length);
});

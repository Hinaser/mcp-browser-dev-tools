// Session ids go into nearly every tool call an agent writes, and the tokens
// a model writes cost the most, so they are short: "s" and seven base-36
// characters, unique within the process. A stale id from an earlier process
// is very unlikely to name a live session.
const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";
const LENGTH = 7;
const issued = new Set();

export function newSessionId() {
  for (;;) {
    let id = "s";
    while (id.length <= LENGTH) {
      for (const byte of crypto.getRandomValues(new Uint8Array(LENGTH))) {
        // 252 is the largest multiple of 36 below 256, so every character
        // is equally likely.
        if (byte < 252 && id.length <= LENGTH) {
          id += ALPHABET[byte % 36];
        }
      }
    }
    if (!issued.has(id)) {
      issued.add(id);
      return id;
    }
  }
}

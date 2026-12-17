// One connection to a browser's own WebSocket, shared by everything this
// server does in that browser.
//
// A debugging port gives every tab a WebSocket of its own. A browser that
// is reached by the address of its WebSocket alone gives none: a hosted
// browser hands out one address, and Chrome with "allow remote debugging
// for this browser" turned on in chrome://inspect answers nothing else,
// and asks its person about every new connection. So the one connection
// stays open, a tab is reached through a session on it
// (Target.attachToTarget, flatten), and a TabChannel gives that session
// the shape of a tab's own WebSocket, which is what CdpSession speaks to.

const CONNECTING = 0;
const OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;

// How long one call waits for the connection to open. The connection is
// not given up when a call stops waiting: the next call waits for the
// same one, so a person who is asked to allow it is asked once.
export const LINK_OPEN_WAIT_MS = 20_000;

// A connection that fails this soon was not refused by a person reading a
// dialog, and is made again (see CONNECT_RETRY_MS in cdp-client.mjs: on
// Windows a connection to a running browser now and then fails at once).
// One that fails later is not: making it again would ask the person again.
const QUICK_FAILURE_MS = 1_000;

// What is said of this connection is fixed text. The address is never in
// it: it may hold a token.
export const LINK_WAITING_MESSAGE =
  "The browser has not answered the connection yet. If it is Chrome asking whether to allow remote debugging, allow it there, then call again";
export const LINK_FAILED_MESSAGE =
  "The browser's WebSocket did not open: nothing answers at the address of CDP_BASE_URL, or the browser refused the connection";
export const LINK_CLOSED_MESSAGE = "The connection to the browser closed";
export const LINK_SILENT_MESSAGE =
  "The browser took the connection and did not answer what was asked on it";

// How long a command of the browser's own (its version, its tabs, a
// session for a tab) is waited for. A command of a tab has the limits of
// whatever sent it, as on a tab's own WebSocket.
export const LINK_COMMAND_MS = 15_000;

// How long the answer to a command that was given up on is still
// listened for, where it would leave something to undo.
const LATE_ANSWER_MS = 60_000;

// For how long after a connection that may have been refused the same is
// said to whoever asks, with nothing dialled: longer than a caller that
// probes a few times for a busy browser takes.
const REFUSAL_HOLD_MS = 5_000;
// A refusal that nobody heard is told to whoever asks next, but not for
// ever: after this long the one who asks makes the connection anew.
const REFUSAL_KEPT_MS = 10 * 60_000;

// How long a program that is stopping waits for the answer to a command
// it gave up on a moment ago, where that answer leaves something to undo.
const LATE_GRACE_MS = 2_000;

// What stands in an error message of the browser's where the address
// was, or a part of it that may be a secret.
const SCRUBBED = "[address]";

// A part of the address this long is taken for an id or a token.
const SECRET_PART_CHARS = 8;

// A text as it reads however it was written: as its bytes, with every
// %XX in them made the byte it stands for, and what that gives made so
// again until nothing more is (a % may itself be written %25, and so may
// its digits), and, where asked, a + as the space it stands for in a
// query. With it, for each byte of the reading, where in the text it
// was written.
//
// Bytes and not characters: a character of several bytes may be written
// with some of them after a % and some not, and is the same character.
// The bytes are kept as a string, one character for each, to be looked
// through with indexOf. Whatever order the escapes are undone in, the
// end is the same: no escape lies across another, so undoing one never
// spoils another, and each makes the text shorter.
const PERCENT = 0x25;
const isHexDigit = (byte) =>
  (byte >= 0x30 && byte <= 0x39) ||
  (byte >= 0x41 && byte <= 0x46) ||
  (byte >= 0x61 && byte <= 0x66);

// The bytes of one character in UTF-8; of half a pair, those of the
// mark that stands for what is no character.
function bytesOf(point) {
  if (point < 0x80) {
    return [point];
  }
  if (point < 0x800) {
    return [0xc0 | (point >> 6), 0x80 | (point & 0x3f)];
  }
  if (point >= 0xd800 && point <= 0xdfff) {
    return [0xef, 0xbf, 0xbd];
  }
  if (point < 0x10000) {
    return [
      0xe0 | (point >> 12),
      0x80 | ((point >> 6) & 0x3f),
      0x80 | (point & 0x3f),
    ];
  }
  return [
    0xf0 | (point >> 18),
    0x80 | ((point >> 12) & 0x3f),
    0x80 | ((point >> 6) & 0x3f),
    0x80 | (point & 0x3f),
  ];
}

function reading(text, plusAsSpace) {
  const bytes = [];
  const from = [];
  const to = [];
  for (let at = 0; at < text.length;) {
    const point = text.codePointAt(at);
    const end = at + (point > 0xffff ? 2 : 1);
    for (const byte of bytesOf(point)) {
      bytes.push(byte);
      from.push(at);
      to.push(end);
      // An escape that is whole now is the byte it stands for, and that
      // byte may make whole an escape that began before it.
      for (
        let top = bytes.length;
        top >= 3 &&
        bytes[top - 3] === PERCENT &&
        isHexDigit(bytes[top - 2]) &&
        isHexDigit(bytes[top - 1]);
        top = bytes.length
      ) {
        bytes[top - 3] = Number.parseInt(
          String.fromCharCode(bytes[top - 2], bytes[top - 1]),
          16,
        );
        to[top - 3] = to[top - 1];
        bytes.length = top - 2;
        from.length = top - 2;
        to.length = top - 2;
      }
    }
    at = end;
  }
  let read = "";
  for (let at = 0; at < bytes.length; at += 8192) {
    read += String.fromCharCode(...bytes.slice(at, at + 8192));
  }
  return { read: plusAsSpace ? read.replaceAll("+", " ") : read, from, to };
}

// What a reading says, for counting its characters and its blanks.
const BYTES_AS_TEXT = new TextDecoder("utf-8", { ignoreBOM: true });
const said = (read) =>
  BYTES_AS_TEXT.decode(Uint8Array.from(read, (byte) => byte.charCodeAt(0)));

const lowerAscii = (text) =>
  text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

// What is taken out of an error message of the browser's, each as it
// reads (reading, above), so that it is found however the browser
// writes it: as it was given, decoded, or decoded in part.
//
// - The address, with its host: also with the port that goes without
//   saying, and without its scheme. With the host in them these are no
//   words of a message, whatever their length, and a host is the same
//   host in either case of its letters.
// - What follows the host, and the query, where they are long.
// - Each part of the path, each value of the query, the user name and
//   the password, where it is long and has no blank in it: an id or a
//   token. It is looked for as it stands, a + being a + there: a value
//   such as "No+target" is words, and the same words in a message of
//   the browser's are not the address.
//
// A shorter part is no secret worth the name, and taking every "true" or
// "v1" out of what the browser says would spoil the message: it goes
// when the browser quotes the address or the query, and stays where it
// stands alone. Lengths are of what a part reads as: "%20" is one space.
function secretsOf(address) {
  const whole = (text) => reading(text, true).read;
  let url;
  try {
    url = new URL(address);
  } catch {
    return [{ text: whole(address), anyCase: false, plusAsSpace: true }];
  }
  const long = (read) => said(read).trim().length >= SECRET_PART_CHARS;
  const tail = `${url.pathname}${url.search}`;
  const query = url.search.slice(1);
  const port = url.port || (url.protocol === "wss:" ? "443" : "80");
  return [
    ...[
      address,
      url.href,
      `${url.protocol}//${url.hostname}:${port}${tail}`,
      `${url.host}${tail}`,
      `${url.hostname}:${port}${tail}`,
    ].map((text) => ({
      text: lowerAscii(whole(text)),
      anyCase: true,
      plusAsSpace: true,
    })),
    ...[...(tail.length > "/devtools/browser".length ? [tail] : []), query]
      .map(whole)
      .filter(long)
      .map((text) => ({ text, anyCase: false, plusAsSpace: true })),
    ...[
      ...query.split("&").map((pair) => pair.slice(pair.indexOf("=") + 1)),
      ...url.pathname.split("/"),
      url.username,
      url.password,
    ]
      .map((piece) => reading(piece, false).read)
      .filter(
        (read) => long(read) && !/\s/.test(said(read)) && read !== "devtools",
      )
      .map((text) => ({ text, anyCase: false, plusAsSpace: false })),
  ].filter(({ text }) => said(text).trim().length > 0);
}

// What stands for the words of an error that the browser sent without
// any, or with something that is not text in their place.
const NO_WORDS = "The browser gave an error without words";

// What Chrome answers for a session that is gone, said here for a command
// that was on its way to a frame's session when the frame went: the
// browser says nothing more of it.
const SESSION_GONE = {
  code: -32001,
  message: "Session with given id not found.",
};

function linkError(message, flags = {}) {
  const error = new Error(message);
  // CdpSession does not open a tab again for one of these: the link has
  // made the attempts that may be made.
  error.noRetry = true;
  return Object.assign(error, flags);
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

const decoder = new TextDecoder();

function readFrame(data) {
  if (typeof data === "string") {
    return data;
  }
  if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
    return decoder.decode(data);
  }
  return null;
}

// A tab's session on the link, in the shape of a WebSocket to the tab:
// "open", "message", "error" and "close" events, readyState, send and
// close. What CdpSession sends without a session id goes to the tab's
// session; what the tab's session says arrives without one, and what the
// sessions under it (cross-site iframes) say arrives with theirs.
export class TabChannel extends EventTarget {
  constructor(link, targetId) {
    super();
    this.link = link;
    this.targetId = targetId;
    this.sessionId = null;
    this.readyState = CONNECTING;
    // Why the channel did not open, for the one that waits for it.
    this.failure = null;
    void this.attach();
  }

  async attach() {
    try {
      await this.link.whenOpen();
      if (this.readyState !== CONNECTING) {
        return;
      }
      const result = await this.link.send(
        "Target.attachToTarget",
        { targetId: this.targetId, flatten: true },
        // A session the browser gives after it was given up on is given
        // back: nothing here would hear it.
        {
          onLate: (late) => {
            if (late?.sessionId) {
              this.link.detach(late.sessionId);
            }
          },
        },
      );
      if (!result?.sessionId) {
        throw linkError("The browser gave no session for the tab");
      }
      if (this.readyState !== CONNECTING) {
        // Closed while it was attaching: the session is given back.
        this.link.detach(result.sessionId);
        return;
      }
      this.sessionId = result.sessionId;
      this.link.routes.set(this.sessionId, this);
      this.link.channels.add(this);
      this.readyState = OPEN;
      this.dispatchEvent(new Event("open"));
    } catch (error) {
      if (this.readyState !== CONNECTING) {
        return;
      }
      this.failure = error;
      this.readyState = CLOSED;
      this.dispatchEvent(new Event("error"));
      this.dispatchEvent(new Event("close"));
    }
  }

  // One command of the tab's session, or of a session under it. The link
  // numbers every command on the connection itself, and the answer comes
  // back under the number the session gave.
  sendCommand(message) {
    if (this.readyState !== OPEN) {
      throw new Error("The tab's session on the browser connection is closed");
    }
    this.link.forward(this, message);
  }

  send(payload) {
    this.sendCommand(JSON.parse(payload));
  }

  deliver(message) {
    if (this.readyState !== OPEN) {
      return;
    }
    const event = new Event("message");
    // Already read: the session does not read it a second time.
    event.message = message;
    this.dispatchEvent(event);
  }

  close() {
    if (this.readyState >= CLOSING) {
      return;
    }
    const wasConnecting = this.readyState === CONNECTING;
    this.readyState = CLOSING;
    if (this.sessionId) {
      this.link.detach(this.sessionId);
    }
    if (wasConnecting) {
      this.failure = linkError("The tab's session was closed while it opened");
    }
    queueMicrotask(() => this.ended());
  }

  // The session is over: the tab closed, the session was detached, or the
  // connection went away.
  ended() {
    if (this.readyState === CLOSED) {
      return;
    }
    this.readyState = CLOSED;
    this.link.forget(this);
    this.dispatchEvent(new Event("close"));
  }
}

export class BrowserLink {
  constructor(url, options = {}) {
    this.url = url;
    this.openWaitMs = options.openWaitMs ?? LINK_OPEN_WAIT_MS;
    this.connectRetryMs = options.connectRetryMs ?? [];
    this.quickFailureMs = options.quickFailureMs ?? QUICK_FAILURE_MS;
    this.commandMs = options.commandMs ?? LINK_COMMAND_MS;
    this.createSocket = options.createSocket ?? ((at) => new WebSocket(at));
    this.refusalHoldMs = options.refusalHoldMs ?? REFUSAL_HOLD_MS;
    this.refusalKeptMs = options.refusalKeptMs ?? REFUSAL_KEPT_MS;
    // The commands that were given up on and whose answer is still
    // listened for.
    this.late = new Set();
    this.secrets = secretsOf(url);
    // Chrome's own switch answers in the clear. A connection over TLS is
    // a hosted browser's, which has no person to refuse it: a failure of
    // it is a failure of the network, and is tried again as one.
    this.asksPerson = !/^wss:/i.test(url);
    // How many callers are waiting for the connection now, and the last
    // connection that may have been refused: { error, at, heard }.
    this.waiters = 0;
    this.refused = null;
    this.websocket = null;
    // The socket of a connection that is being made, until it opens or
    // fails.
    this.dialling = null;
    // Set by close(): a connection that fails is not made again for it.
    this.shut = false;
    // The connection being made or made: a promise that every caller
    // shares, and that is forgotten when it fails or the connection closes.
    this.opening = null;
    this.nextId = 1;
    // id on the connection -> who waits for the answer: { resolve, reject }
    // for a command of the browser's own, { channel, id, sessionId } for
    // a tab's.
    this.pending = new Map();
    // session id -> the channel of the tab it belongs to: the tab's own
    // session and every session under it.
    this.routes = new Map();
    // session id of a frame -> the session it was attached under.
    this.parents = new Map();
    this.channels = new Set();
  }

  get isOpen() {
    return this.websocket?.readyState === OPEN;
  }

  // Makes the connection if there is none, and resolves when it is open.
  open() {
    if (!this.opening) {
      this.shut = false;
      const opening = this.dial();
      this.opening = opening;
      opening.catch((error) => {
        if (this.opening === opening) {
          this.opening = null;
        }
        // A refusal that nobody was waiting to hear is kept for whoever
        // asks next: asking would otherwise make the connection again,
        // and have the person asked again.
        if (error?.declined) {
          this.refused = { error, at: Date.now(), heard: this.waiters > 0 };
        }
      });
    }
    return this.opening;
  }

  async dial() {
    for (let attempt = 0; ; attempt += 1) {
      const startedAt = Date.now();
      try {
        await this.openSocket();
        return;
      } catch (error) {
        const pause = this.connectRetryMs[attempt];
        const late = Date.now() - startedAt >= this.quickFailureMs;
        if (late && !this.shut && this.asksPerson) {
          // Not at once: a person may have said no. Whoever would ask
          // again on its own (a watcher that waits for its browser to
          // come back) does not.
          error.declined = true;
        }
        if (pause === undefined || this.shut || late) {
          throw error;
        }
        await sleep(pause);
        if (this.shut) {
          throw error;
        }
      }
    }
  }

  openSocket() {
    const websocket = this.createSocket(this.url);
    websocket.binaryType = "arraybuffer";
    this.dialling = websocket;
    return new Promise((resolve, reject) => {
      let settled = false;
      let open = false;
      const fail = () => {
        if (settled) {
          return;
        }
        settled = true;
        if (this.dialling === websocket) {
          this.dialling = null;
        }
        reject(linkError(LINK_FAILED_MESSAGE));
      };
      websocket.addEventListener(
        "open",
        () => {
          if (settled) {
            return;
          }
          settled = true;
          open = true;
          this.dialling = null;
          this.websocket = websocket;
          resolve();
        },
        { once: true },
      );
      websocket.addEventListener("error", fail, { once: true });
      websocket.addEventListener("close", () => {
        if (open) {
          this.closed(websocket);
        }
        fail();
      });
      websocket.addEventListener("message", (event) => {
        const raw = readFrame(event.data);
        if (raw === null) {
          return;
        }
        let message;
        try {
          message = JSON.parse(raw);
        } catch {
          return;
        }
        this.dispatch(message);
      });
    });
  }

  // Waits for the connection for as long as one call may. When that time
  // passes the connection is still being made, and the next call waits
  // for the same one.
  async whenOpen(waitMs = this.openWaitMs) {
    // A connection that may just have been refused is not made again by
    // the next one who asks, nor by those who ask right after: they are
    // told of the refusal.
    const refused = this.refused;
    if (refused && !this.opening && !this.isOpen) {
      const age = Date.now() - refused.at;
      if (
        age < this.refusalHoldMs ||
        (!refused.heard && age < this.refusalKeptMs)
      ) {
        refused.heard = true;
        throw refused.error;
      }
      this.refused = null;
    }
    const opening = this.open();
    let timer;
    const waited = new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(linkError(LINK_WAITING_MESSAGE, { waiting: true })),
        waitMs,
      );
    });
    this.waiters += 1;
    try {
      await Promise.race([opening, waited]);
    } finally {
      this.waiters -= 1;
      clearTimeout(timer);
    }
  }

  // A command of the browser's own, not of a tab. onLate is given what
  // the browser answered after the command was given up on, where that
  // answer leaves something to undo.
  send(method, params = {}, { onLate = null } = {}) {
    if (!this.isOpen) {
      return Promise.reject(linkError(LINK_CLOSED_MESSAGE));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      // A browser that took the connection and says nothing is not
      // waited for without end.
      const timer = setTimeout(() => {
        if (onLate) {
          // Listened for a while longer, and then no more: a browser
          // that never answers must not be remembered for good.
          const over = () => {
            this.late.delete(id);
            this.pending.delete(id);
          };
          this.late.add(id);
          this.pending.set(id, {
            resolve: (answer) => {
              over();
              onLate(answer);
            },
            reject: over,
          });
          setTimeout(over, LATE_ANSWER_MS).unref?.();
        } else {
          this.pending.delete(id);
        }
        reject(linkError(LINK_SILENT_MESSAGE));
      }, this.commandMs);
      // A deadline alone does not keep the program alive.
      timer.unref?.();
      const settle = (settled) => (value) => {
        clearTimeout(timer);
        settled(value);
      };
      this.pending.set(id, {
        resolve: settle(resolve),
        reject: settle(reject),
      });
      try {
        this.websocket.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        this.pending.delete(id);
        settle(reject)(error);
      }
    });
  }

  // The same, waiting first for the connection.
  async command(method, params = {}, options = {}) {
    await this.whenOpen();
    return this.send(method, params, options);
  }

  // An error message of the browser's with the address taken out of it,
  // should a browser put it there: what the browser says of a command is
  // passed on, and the address never is.
  scrub(text) {
    const message = String(text);
    // Where each secret stands in the message as it reads, and from
    // that, where it stands as it was written.
    const readings = new Map();
    const spans = [];
    for (const { text: secret, anyCase, plusAsSpace } of this.secrets) {
      if (!readings.has(plusAsSpace)) {
        const { read, from, to } = reading(message, plusAsSpace);
        readings.set(plusAsSpace, { read, lower: lowerAscii(read), from, to });
      }
      const { read, lower, from, to } = readings.get(plusAsSpace);
      const within = anyCase ? lower : read;
      for (
        let at = within.indexOf(secret);
        at !== -1;
        at = within.indexOf(secret, at + 1)
      ) {
        spans.push([from[at], to[at + secret.length - 1]]);
      }
    }
    if (spans.length === 0) {
      return message;
    }
    // One mark for stretches that overlap or touch.
    spans.sort((a, b) => a[0] - b[0]);
    let scrubbed = "";
    let position = 0;
    let covered = -1;
    for (const [start, end] of spans) {
      if (start > covered) {
        scrubbed += message.slice(position, start) + SCRUBBED;
        covered = end;
      } else {
        covered = Math.max(covered, end);
      }
      position = covered;
    }
    return scrubbed + message.slice(position);
  }

  forward(channel, message) {
    if (!this.isOpen) {
      throw linkError(LINK_CLOSED_MESSAGE);
    }
    const id = this.nextId++;
    const sessionId = message.sessionId ?? channel.sessionId;
    this.pending.set(id, { channel, id: message.id, sessionId });
    try {
      this.websocket.send(JSON.stringify({ ...message, id, sessionId }));
    } catch (error) {
      this.pending.delete(id);
      throw error;
    }
  }

  detach(sessionId) {
    if (this.isOpen) {
      this.send("Target.detachFromTarget", { sessionId }).catch(() => {});
    }
  }

  openTab(targetId) {
    return new TabChannel(this, targetId);
  }

  dispatch(message) {
    if (message.error !== undefined && message.error !== null) {
      // An error is a number and words. What a browser sends in their
      // place is not passed on, nor is anything else of the error: the
      // address could stand in any of it, written in a way of its own.
      const { code, message: words } = Object(message.error);
      message.error = {
        code: Number.isInteger(code) ? code : 0,
        message: typeof words === "string" ? this.scrub(words) : NO_WORDS,
      };
    }
    if (message.id !== undefined) {
      const waiting = this.pending.get(message.id);
      if (!waiting) {
        return;
      }
      this.pending.delete(message.id);
      if (waiting.channel) {
        message.id = waiting.id;
        waiting.channel.deliver(message);
        return;
      }
      if (message.error) {
        waiting.reject(
          new Error(`${message.error.message} (code ${message.error.code})`),
        );
        return;
      }
      waiting.resolve(message.result ?? {});
      return;
    }

    if (!message.method) {
      return;
    }

    if (!message.sessionId) {
      // Said to the connection itself: the only thing kept is that a
      // tab's session ended, which is how a closed tab is known.
      if (message.method === "Target.detachedFromTarget") {
        const channel = this.routes.get(message.params?.sessionId);
        if (channel?.sessionId === message.params.sessionId) {
          channel.ended();
        }
      }
      return;
    }

    const channel = this.routes.get(message.sessionId);
    if (!channel) {
      return;
    }
    // A session under the tab's (a cross-site iframe) is the tab's too.
    const child = message.params?.sessionId;
    let gone = null;
    if (child && message.method === "Target.attachedToTarget") {
      this.routes.set(child, channel);
      this.parents.set(child, message.sessionId);
    } else if (child && message.method === "Target.detachedFromTarget") {
      gone = this.forgetFrame(child);
    }
    if (message.sessionId === channel.sessionId) {
      delete message.sessionId;
    }
    channel.deliver(message);
    if (gone) {
      // The sessions under the frame went with it: said to the tab's
      // session in the browser's own form, each as detached from the one
      // it was under, so that it forgets them as it forgets the frame.
      for (const [under, parent] of gone.under) {
        channel.deliver({
          method: "Target.detachedFromTarget",
          ...(parent === channel.sessionId ? {} : { sessionId: parent }),
          params: { sessionId: under },
        });
      }
      // What was on its way to the frame, or to one under it, is
      // answered as the browser answers for a session that is gone: it
      // will say nothing more of it.
      for (const [id, sessionId] of gone.stranded) {
        channel.deliver({ id, sessionId, error: { ...SESSION_GONE } });
      }
    }
  }

  // Forgets a frame's session and those under it. Returns the sessions
  // that were under it, as [session, the one it was under], and the
  // commands that were on their way to any of them, as [the session's
  // own id, session].
  forgetFrame(sessionId) {
    const sessions = new Set([sessionId]);
    const under = [];
    // Parents are attached before their children, so one pass in the
    // order they were added finds every session under this one.
    for (const [child, parent] of this.parents) {
      if (sessions.has(parent)) {
        sessions.add(child);
        under.push([child, parent]);
      }
    }
    for (const session of sessions) {
      this.routes.delete(session);
      this.parents.delete(session);
    }
    const stranded = [];
    for (const [id, waiting] of this.pending) {
      if (waiting.channel && sessions.has(waiting.sessionId)) {
        this.pending.delete(id);
        stranded.push([waiting.id, waiting.sessionId]);
      }
    }
    return { under, stranded };
  }

  forget(channel) {
    this.channels.delete(channel);
    for (const [sessionId, owner] of this.routes) {
      if (owner === channel) {
        this.routes.delete(sessionId);
        this.parents.delete(sessionId);
      }
    }
    for (const [id, waiting] of this.pending) {
      if (waiting.channel === channel) {
        this.pending.delete(id);
      }
    }
  }

  // The connection went away: every tab's session went with it.
  closed(websocket) {
    if (this.websocket !== websocket) {
      return;
    }
    this.websocket = null;
    this.opening = null;
    for (const channel of [...this.channels]) {
      channel.ended();
    }
    const pending = [...this.pending.values()];
    this.pending.clear();
    this.late.clear();
    this.routes.clear();
    this.parents.clear();
    for (const waiting of pending) {
      waiting.reject?.(linkError(LINK_CLOSED_MESSAGE));
    }
  }

  // Waits a moment for the answers to commands that were given up on,
  // while there are any: a program that stops right after giving up on
  // opening a tab still closes the tab the browser opens a moment later.
  async lateAnswers(graceMs = LATE_GRACE_MS) {
    const until = Date.now() + graceMs;
    while (this.late.size > 0 && this.isOpen && Date.now() < until) {
      await sleep(25);
    }
  }

  // Ends the connection, and one that is still being made, for a server
  // that is stopping: a browser that never answered must not keep the
  // program alive.
  close() {
    this.shut = true;
    for (const websocket of [this.websocket, this.dialling]) {
      if (websocket && websocket.readyState < CLOSING) {
        websocket.close();
      }
    }
  }
}

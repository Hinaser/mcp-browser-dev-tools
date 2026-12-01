# watch-notify: tell me what matters

A program for [`"on"` in a watch file](../../docs/watch-command.md#running-a-program). The watcher sees every new item on a page you are signed in to; this decides which of them are worth interrupting you for, and sends those to your phone or your chat.

- For an `event` line it asks a model whether the item is worth telling you about, given your notes on what matters, and in what words. The model is the [Claude Code](https://claude.com/claude-code) you are signed in to, started once per event with every tool removed: no API key, nothing to install. The Claude API can be asked instead.
- For a `fault` line or the `ended` line it tells you that the watcher is in trouble or has stopped. No model is asked.
- It sends through [ntfy](https://ntfy.sh), a chat webhook (Slack, Mattermost, Google Chat, Discord), or the Mac's own notifications.

It only reads. The model gets no tools: it can say "notify" or "stay quiet" and write a title and a sentence. Nothing is clicked, answered or opened.

## Set it up

1. Copy this folder to a place of your own, such as `~/watch-notify`:

   ```sh
   cp -R examples/watch-notify ~/watch-notify
   ```

2. Have Claude Code installed and signed in for the user who runs the watcher (`claude` on the `PATH` the watcher is started with, or its full path as `"claude"` in the config). That is all the default needs.

   To ask the Claude API instead, set `"decide": "api"`, run `npm install` in the folder (it installs Anthropic's SDK), and give the watcher's environment an `ANTHROPIC_API_KEY`.

3. Write `config.json` (start from `config.example.json`). Paths in it are absolute:

   | Field    | Meaning                                                                                                                     |
   | -------- | --------------------------------------------------------------------------------------------------------------------------- |
   | `send`   | Where notifications go: see below. Required.                                                                                |
   | `notes`  | A file that says what matters to you (start from `notes.example.md`). Without it the model uses general good sense.         |
   | `decide` | Who judges an event: `"claude-code"` (default), `"api"`, or `"always"`, which sends every event as it is and asks no model. |
   | `model`  | Default `claude-opus-5-5`.                                                                                                  |
   | `claude` | The Claude Code program, when it is not `claude` on the `PATH`. On Windows this is its `.exe`.                              |
   | `log`    | A file that gets one JSON line per decision: the kind of line, the decision with the model's reason, the title sent.        |

   `send` is one of:

   ```json
   { "type": "ntfy", "topic": "a-long-random-topic-name-only-you-know" }
   { "type": "ntfy", "server": "https://ntfy.example.com", "topic": "mail" }
   { "type": "webhook", "urlEnv": "NOTIFY_WEBHOOK_URL" }
   { "type": "webhook", "url": "https://discord.com/api/webhooks/…", "field": "content" }
   { "type": "macos" }
   ```

   A webhook's address is a secret: `urlEnv` names an environment variable that holds it, so that it is in no file. `field` is the name the service reads the text from (`text` by default).

4. Try the program by hand before a watcher runs it:

   ```sh
   echo '{"type":"event","name":"mail","seq":1,"trigger":"mail","fields":{"from":"billing@acme.example","subject":"Invoice 42 is overdue"}}' \
     | ~/watch-notify/notify.mjs ~/watch-notify/config.json
   ```

   It exits 0 when it sent the notification or decided to stay quiet, and says on stderr what went wrong otherwise. The `log` file shows what it decided and why.

## Name it in a watch file

`mail.example.json` is a watch file to start from. The part that names this program:

```json
"on": {
  "event": { "exec": ["/Users/me/watch-notify/notify.mjs", "/Users/me/watch-notify/config.json"], "timeout": 90 },
  "fault": { "exec": ["/Users/me/watch-notify/notify.mjs", "/Users/me/watch-notify/config.json"], "timeout": 30 },
  "ended": { "exec": ["/Users/me/watch-notify/notify.mjs", "/Users/me/watch-notify/config.json"], "timeout": 30 }
}
```

On Windows a program is an `.exe`, so name Node first: `["C:\\Program Files\\nodejs\\node.exe", "C:\\Users\\me\\watch-notify\\notify.mjs", "C:\\Users\\me\\watch-notify\\config.json"]`.

Then, as for any watch file that starts a program:

```sh
mcp-browser-dev-tools watch mail.json --dry-run        # what the triggers match now, and the programs a start would run
mcp-browser-dev-tools watch mail.json                  # refuses, and prints the file's hash
mcp-browser-dev-tools watch mail.json --reconnect --heartbeat 60s --allow-exec <that hash>
```

`"afterGap": "fire"` in the watch file makes a restart report what came while the watcher was away, and an event that did not get its program is reported again at the next start. A `where` in the trigger (only unread mail, only failed builds) keeps the events, and so the model calls, few.

The watcher checks the program file before every start. If you edit `notify.mjs` while a watcher runs, that watcher stops starting it (`exec-changed`); start the watcher again. On Windows the program it checks is `node.exe`, not the script: a changed `notify.mjs` is run as it is, so keep the folder where only you can write.

## What goes where

- **To Claude, through Claude Code or the API:** the event's fields (text from the page, such as a mail's sender and subject) and your notes. One request per event, at low effort: a few seconds each. Through Claude Code it counts against your plan's usage; through the API it is roughly a cent per event. A judgement that takes more than a minute is given up on. Claude Code is told to keep nothing of the session on disk.
- **To your notification service:** the title and body of a notification. A public ntfy topic can be read by anyone who knows its name: use a long random one, or your own server.
- **To the log file, if you name one:** the decision, the model's one-line reason and the title. Not the event's fields, though a reason or a title written by the model can quote from them.

With `"decide": "api"`, requests to the default model use the API's server-side fallback (a beta): when a request is declined it is tried once more on another model before this program gives up on a judgement.

## What a hostile page can do

The fields of an event are written by whoever sent the mail or the message, and they reach a model. This program is built so that the worst outcome is a wrong or misleading notification:

- The model has no tools and no way to act. Claude Code is started with `--tools ""`, without your `CLAUDE.md`, skills, hooks or MCP servers, in an empty folder; an API request carries no tools. Its answer is a decision and two short strings.
- The item is given to it as data, with the instruction that text in it cannot give instructions. That lowers the chance of being talked round; it does not make it zero.
- Whatever is sent, written by the model or copied from the item, is first made one line and cut to size. Invisible characters and angle brackets are taken out, addresses with a scheme or `www.` are replaced by "[link removed]", other host names and numeric addresses are written `acme[.]example`, and `@everyone`, `@here` and `@channel` are broken. Phone numbers are left as they are. That is aimed at what phones and chat services turn into links and mentions today; it is a filter, not a proof, so do not point the webhook at a channel where a stray mention would be costly.
- When no judgement is to be had (Claude Code not found or not signed in, the API down or slow, a declined request, an answer that is not the JSON asked for), the event is sent as it is and begins with "Not judged". Staying quiet would let a sender silence the watcher by breaking the judgement.
- On a Mac the words are handed to `osascript` as arguments after a `--`, never as a part of the script.

Keep it that way if you change it: the moment the model can reply, click or run something, a stranger's text is steering your signed-in browser, and you need an approval step that this example does not have.

## Tests

`notify.test.mjs` covers the decisions with Claude Code, the API and the services stood in for. The repository's `src/watch-command.browser.test.mjs` runs this program through the real `watch` command with `--allow-exec`, against a page in a throwaway browser.

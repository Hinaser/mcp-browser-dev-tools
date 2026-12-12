# watch-herdr: a terminal for each ticket that is updated

An example for a trigger's own program in a watch file ([A trigger's own program](../../docs/watch-command.md#a-triggers-own-program)). When a ticket on a tracker's board is updated, `open-ticket.mjs` opens a herdr terminal (`hc`) named after the ticket and starts an agent in it. A ticket that is updated again while its terminal is live opens no second one; once that terminal has finished, the next update opens a new one.

It is not in the npm package. Copy the folder, then:

1. Copy `config.example.json` to `config.json` beside the script and fill it in: the keys of the projects it is for, the full path of `hc`, the folder the agent starts in, and what to start. `{key}` in a word of `start` is replaced by the ticket's key.
2. Copy `board.example.json` to `~/.mcp-browser-dev-tools/watches/board.json` and make it your tracker's: the address, the selectors, and the `match` of `key`, as tight as your keys are. Give `exec` the full paths of your `node` and of the script.
3. Try it: `mcp-browser-dev-tools watch verify board`, then `mcp-browser-dev-tools watch board --dry-run`, whose `match` lines show what the script would be given.
4. Allow it and start it: `mcp-browser-dev-tools watch allow board` shows what the file may do, and with the value it shows, `--confirm` keeps the permission. Then `mcp-browser-dev-tools watch start board` runs the watcher in a herdr terminal of its own.

## What reaches the agent

Only the ticket's key. The watcher passes it as one argument, after checking that it is an id that matches the file's pattern; the script checks again that it is a key of one of its projects, and makes the terminal's name and the agent's first words from it. The ticket's title and text never pass through here: the agent reads the ticket itself, with a tool that is signed in for it, and is told to treat what it reads as text from outside.

A key is still chosen by whoever can write on the board. Keep `projects` to the projects you mean, and `start` to words that do nothing unwise with a key that exists but is not yours to act on.

The script does not type into a terminal that is already there (`hc send`): if the agent in it had exited, the words would go to a shell.

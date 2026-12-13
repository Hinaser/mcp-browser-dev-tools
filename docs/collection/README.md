# The watch collection

Templates for the [`watch` command](../watch-command.md#templates) that people sent in, shown on the [collection page](https://hinaser.github.io/mcp-browser-dev-tools/collection.html). Each file here is one template: `watch new <name> --from ./<file>.json` makes a watch from it. The page gives the commands for each: they save the template as `watch-<its name>.json` and make a watch called as the template is.

The files are not part of the npm package. The templates the package comes with are in [`templates/`](../../templates).

## Adding a template

A template you wrote for a site that other people use is welcome. Send a pull request that adds one file here, and the three pages made from it.

1. **Write it and see it work.** [Templates](../watch-command.md#templates) says what a template holds. Make a watch from your file and check it against the live page, in the browser you are signed in with:

   ```sh
   mcp-browser-dev-tools watch new try-it --from ./my-template.json --param ...
   mcp-browser-dev-tools watch verify try-it
   mcp-browser-dev-tools watch try-it --dry-run
   ```

2. **Name the file** for the site and what it reports, such as `gitlab-pipeline-jobs.json`: 1 to 34 of `a-z`, `0-9` and `-`.
3. **Put it in `docs/collection/`** of your fork, and make the pages:

   ```sh
   node scripts/collection.mjs
   node --test scripts/collection.test.mjs
   ```

   The first writes `docs/collection.html` and its Japanese and Chinese versions; the second checks your file and those pages. Neither needs anything installed but Node.js 24 or later.

4. **Open the pull request** with the template and the three pages, and say in it how you checked the template: which kind of page, signed in or not.

## What a template here must be

The tests check these, and a pull request that fails them is not merged:

- **It is a template as the package reads one.** So it names no program (`on`), has no step that clicks, types or runs a script in the page, and takes parameters only where a value is data.
- **`template.verified`** says the day you last saw it work and the version you ran: `{ "date": "2026-12-13", "version": "0.7.0" }`.
- **`verify`** says what the watch expects of its page, so that `watch verify` can tell its users when the site has changed.
- **It reads one site, over `https`**: the one its `url` names, by its name in lower case (no address in numbers, no `localhost`). `urlPrefix`, where it has one, is of that site. A parameter that stands in the host has no default. A default that stands elsewhere in an address is letters, digits, `-`, `_`, `.` and `~` only, and the template makes a watch with its defaults as they are. An address is written in ASCII with no space, and each `%` in it is a whole escape (`%20`): none is left for a parameter to complete.
- **A trigger that asks an address** (`"source": "fetch"`) asks a path of that site (`"url": "/api/..."`), and not outside `urlPrefix`. The triggers of a template ask no more often than once a minute between them: `everyMs` of 60000 or more for one, of 120000 or more each for two.
- **The folder holds nothing else**: `README.md`, and one plain `.json` file of at most 64 KB for each template.
- **Its descriptions are plain words**, with no quote (`'`), `` ` ``, `$` or backslash: they stand beside commands that their reader fills in, and a value they suggest is typed between single quotes.
- **Its name** is not a template's that the package comes with, and not a word of the `watch` command.

A reviewer checks what no test can:

- **Nothing of your own is in it.** No address, id, account, organization or name of yours, in the file or in its description: what differs from one person to the next is a parameter, with a `match` as narrow as the value allows.
- **The description says what is reported**, and whether the browser must be signed in. A value it suggests is one that can be typed between single quotes as it is.
- **An address that is asked is safe to ask** every minute, for as long as a watch runs: it only reads, and the site allows it.
- **It reads a page that many people have.** A watch for your own company's internal tool belongs in your home folder.

## After it is merged

A site changes its markup when it likes. When your template stops reading its page, or you see one here that has, send a pull request that mends it and gives `template.verified` the new day and version. A template that no longer works and that nobody mends is taken out.

What you send is published under the repository's [license](../../LICENSE).

# Contributing to Git Spirit

Thanks for helping. Bug reports, ideas and pull requests are all welcome.

## Reporting a bug

Open an issue with your OS, VS Code version, `git --version`, what you did, what you
expected and what happened. A screenshot helps. If the graph looks wrong, the output of
`git log --graph --oneline -30` for that part of history helps more.

## Running from source

Node 22 or newer and git 2.24 or newer.

```bash
git clone https://github.com/kiakimov/vscode-git-spirit
cd vscode-git-spirit
npm install
npm run watch        # rebuilds dist/ on change
```

Then press `F5` in VS Code to start an Extension Development Host with Git Spirit loaded.

## Tests

```bash
npm test
```

The tests build a demo repository (`scripts/demo-repo.mjs`) and run against it:

- `test/graph.test.mjs` checks that every line in the graph is continuous and leads to
  the right parent, across pages too, and the parsing of log records, status and file counts.
- `test/host.test.mjs` drives the extension host code against a throwaway clone with a
  mocked VS Code API: branching, switching, smart switch, cherry-pick (whole commits and one
  file), revert, reset, merge and rebase conflicts, what the review tab is given (commits,
  ranges, comparisons, uncommitted files), and refusal of crafted revisions, paths and URIs.

To run them against a repository of your own (read-only for the graph tests, a
throwaway clone for the host tests):

```bash
GIT_SPIRIT_TEST_REPO=/path/to/repo npm test
```

## End-to-end tests

`test/e2e/run.mjs` installs the packaged extension into a throwaway VS Code profile, opens
a generated demo repository, and clicks through Git Spirit as a user would: the side bar view,
selecting commits and merges (the review tab), filters, hover hints, branch actions, cherry-pick,
revert, reset, conflicts and the merge editor, push and auto-refresh. VS Code runs headless, so it
doesn't take over your screen. Linux only (it uses Chromium's headless mode), Node 22+, with
`code` on your `PATH` (or set `VSCODE_CLI` and `VSCODE_BIN`):

```bash
npm run test:e2e
```

It leaves screenshots of any failing step, and the Git Spirit log (View → Output →
Git Spirit), in the temporary profile it prints.

## Resource use

Git Spirit should stay light. `npm run test:perf` generates a 20,000-commit repository and
opens it in VS Code twice, with and without Git Spirit, measuring the extension host's heap,
the log webview's heap and DOM size, and the CPU used while loading, scrolling, committing
and idling. Run it before and after a change that touches loading, refreshing or rendering.
Each headless VS Code uses several inotify instances: if runs fail with `EMFILE`, close
other VS Code windows first.

## The icon

Git Spirit's mark is VS Code's Source Control mark everywhere. The status bar shows the built-in
`$(source-control)` icon, and the side bar the same drawing (`webview/icons.ts`). The side bar view's
icon (`media/view-icon.svg`, one colour as VS Code draws it), the store icon (`media/icon.svg`, rendered with `rsvg-convert -w 256 -h 256 media/icon.svg -o media/icon.png`)
and the log tab icon (`media/tab.svg`) are VS Code's Source Control mark, the `source-control` codicon
([vscode-codicons](https://github.com/microsoft/vscode-codicons), CC BY 4.0); the last two with the line in
blue and the branch in red. `media/tab-dirty-*.svg` is the orange dot a log tab shows while its repository has uncommitted files.

## Working on the UI in a browser

`scripts/preview-ui.mjs` runs the real extension host code and serves the real webview, so you can
iterate on the UI with browser devtools:

```bash
npm run demo -- /tmp/demo              # or /tmp/demo --conflict
npm run preview -- /tmp/demo           # builds, then serves the UI
# http://localhost:7799/?theme=light&select=merge&text=sync    the log tab
# http://localhost:7799/?mode=sidebar                           the side bar view
# headless screenshot: google-chrome --headless=new --virtual-time-budget=8000 --screenshot=out.png <url>
```

## Layout

| Path | |
| --- | --- |
| `src/extension.ts` | Activation: views, commands, status bar |
| `src/view.ts` | Finds the repositories and routes each view's messages to one |
| `src/session.ts` | One repository: its log, watchers and every action |
| `src/review.ts` | The review tab: VS Code's multi-file diff editor beside the log |
| `src/git.ts` | Every git command, and parsing |
| `src/graph.ts` | Lane layout for the graph |
| `src/blame.ts` | Blame annotations in the editor |
| `src/content.ts` | Serves files at a revision (or staged) for diffs, a few at a time |
| `src/protocol.ts` | Message types shared with the webview |
| `webview/` | The UI: plain TypeScript and CSS, no framework |
| `media/` | Icons: the mark, the store icon and its SVG source, the status bar font |
| `scripts/` | Build, demo repository, UI preview, icon font |
| `test/` | Unit tests against a demo repository; `test/e2e/` drives a real VS Code |
| `images/` | Screenshots for the README |

## Pull requests

- Keep each PR to one change, and say why in the description.
- Run `npm run typecheck` and `npm test`. Typecheck also fails on unused locals and parameters.
- For UI changes, include before and after screenshots in light and dark themes.
- Any new git call that takes a revision from the UI goes through `assertRev` and
  `--end-of-options`.

By contributing you agree that your contribution is licensed under the MIT license.

<p align="center">
  <img src="media/icon.png" width="96" alt="Git Spirit logo">
</p>

<h1 align="center">Git Spirit</h1>

<p align="center"><b>Your repository as a metro map.</b><br>
Commit graph, branches, every change of a commit in one review tab, and conflict resolution in VS Code.</p>

<p align="center">
  <a href="https://github.com/kiakimov/vscode-git-spirit/blob/main/CHANGELOG.md">Changelog</a> ·
  <a href="https://github.com/kiakimov/vscode-git-spirit/blob/main/CONTRIBUTING.md">Contributing</a>
</p>

> Git Spirit is a continuation of the original [GitMetro](https://github.com/heyliamme/gitmetro)
> ([VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=heyliam.gitmetro),
> [Open VSX](https://open-vsx.org/extension/heyliam/gitmetro)), with the extension ID
> `kiakimov.git-spirit`. Don't install both: they do the same job.

![Git Spirit in VS Code: branches in the side bar, the commit graph as a tab, and a diff beside it](images/vscode.png)

Every branch is a coloured line and every commit a station. Double-click any station to see
what changed. A branch keeps its colour everywhere: in the graph, in its label and in
the sidebar, so you can follow one line through a busy history.

Free and open source. No account and no telemetry. It runs the `git` already on your
machine.

## What it does

### A graph you can actually read

- Lines curve where branches fork and merge. A commit is a hollow station, a merge is
  an interchange, and HEAD glows.
- Old branches don't take up columns forever. An edge that runs a long way folds into a
  short dashed tail; click it to jump to the other end.
- Branch and tag labels sit on the commit in the line's colour. A local branch that
  matches its upstream shows as one label with a ☁ mark. Every tag shows; branches that
  don't fit fold into `+N`, which names them on hover.
- Under its subject, a commit shows its author and time on a small line. The View menu in the
  toolbar shows or hides that line, the commit's description and the hash column, in every log
  tab of the workspace at once. A badge says how many files it changed.
- Files not committed yet get a row of their own at the top: how many are staged and unstaged,
  and on which branch. Double-click it (or select it and press `Enter`) to review them: what
  is not staged (untracked files too) at the top, what is staged below it. A staged file shows
  as `[staged] <name>`, in `<repository> (staged)`; a file changed in both shows in both.
- Right-click that row and choose **Commit Staged (N)…** to write the commit message right there,
  in a form under the row: a summary and a description. It isn't a dialog: go and copy something,
  come back. Closed with `Escape`, the form keeps what you wrote; `Cmd+Enter` (`Ctrl+Enter`)
  commits what is staged, and only that.
- **Amend Last Commit with Staged (N)…**, in the same menu, opens the form with the last commit's
  message: **Amend** puts what is staged into that commit, with the message as you leave it.
  **Amend Message…** on the last commit opens it too, above the commits when nothing is
  uncommitted, and changes only the summary and description; what is staged stays staged. Both
  refuse when the last commit is no longer the one the form opened for. A commit already pushed
  then needs **Push (Force with Lease)**.
- History loads in pages as you scroll. Tested on a repository with 26,000 commits and
  11,000 merges.

### Every change of a commit in one tab

Double-click a commit (or select it and press `Enter`) and its changes open beside the log in
one tab (double-click a branch label on it instead to switch to that branch, or a tag label to
check the tag out): every changed file, one after another, in VS Code's own diff editor, with go to
definition and your settings. Selecting a commit alone doesn't open it. Files
start collapsed: click one to open its diff, or Expand All. The tab lists the files, collapses or expands them all, switches between side-by-side and
inline diffs, and opens any file. Open another commit and the same tab shows it. Several
selected commits show as one range, and a merge commit shows what it brought into its branch:
its changes against the first parent. Which of these controls the tab has depends on your VS
Code version; the file list needs a recent one. A button in the tab's toolbar collapses every file, or expands them all
when they are collapsed. VS Code may show its own pair of such buttons too: right-click one in
the toolbar to hide it. The wrap button beside it wraps long
lines so the tab needs less sideways scrolling. VS Code has no such option for one tab, so it sets
your user setting `diffEditor.wordWrap`, which every diff follows. More specific settings still
win: a workspace's own value (the button says so and leaves it), or one for a language or folder.

Right-click inside a diff for **Show File History in Git Spirit**, **Open This Version**,
**Restore This Version to Working Tree…** (what is staged stays) and, on the right side,
**Cherry-Pick This File’s Change**. A deleted file has no right side, and a root commit no
change to cherry-pick from. Uncommitted files can be opened and their history shown, but not
restored or cherry-picked.

The review of uncommitted changes works on its files as [Flat Review](https://github.com/kiakimov/vscode-flat-review)
does. Right-click inside a file's diff for **Stage File**, **Unstage File**, **Discard Unstaged
Changes** (an untracked file goes to the trash), **Stash File…**, **Open File** and **Comment
on File**. The review then shows the files as they are.

Each file's header in that review has buttons of its own, next to VS Code's Open File:
**Comment on File**, **Discard Unstaged Changes** and **Stage or Unstage File**, which stages a
file of the unstaged block and unstages a file of the staged block. VS Code shows the same
buttons on every header: Discard refuses on a file of the staged block, whose unstaged change shows
in the other block, and on a file with nothing to discard. The tab's title bar has **Stage All
Changes** while there is something to stage, and **Unstage All Changes** while something is
staged; both leave files in conflict alone. None of these buttons show in the review of a commit.

The header buttons use a VS Code API that is still a proposal (`contribMultiDiffEditorMenus`):
VS Code shows them only once told to, in `~/.vscode/argv.json` (**Preferences: Configure Runtime
Arguments**), and restarted:

```jsonc
"enable-proposed-api": ["kiakimov.git-spirit"]
```

Without it, the right-click menu and the title bar buttons still work.

Stash File puts all of the file's changes, staged or not, in the stash under the message you
give. It refuses while another file is staged (git would stash that file's staged change too) and
for a staged deletion or rename (git can't take those out alone): stash every change instead. With [OpenCode](https://github.com/kiakimov/vscode-opencode) (`kiakimov.opencode`)
installed, the changed lines of a diff take review comments (the + in the gutter): each goes to
the OpenCode chat draft at once, quoting the lines, and leaves the diff when OpenCode sends it, when
you delete it, or when its diff changes. OpenCode takes comments on uncommitted changes only, not
on commits. With Flat Review installed, it comments on the working files and Git Spirit on the
staged and index versions.

With OpenCode installed, **OpenCode: New Chat Here** starts an OpenCode chat in a repository: last in the
menu of a repository in the repository list, and, with several repositories, last in the log
tab's "…" menu for the tab's own repository. With one repository, start it from the OpenCode
chat panel. OpenCode starts chats only in folders of the open workspace. VS Code does not tell
which tab's "…" menu was used: with several log tabs in view, Git Spirit asks which repository.

### Conflicts without the guesswork

![A merge stopped on a conflict, with keep ours / keep theirs and continue / abort](images/conflicts.png)

When a merge, rebase, cherry-pick, revert or stash pop stops on a conflict, a banner
lists every conflicted file:

- **Resolve…** opens VS Code's three-way merge editor.
- **Keep ours / Keep theirs** take one side. The banner shows real branch names, since
  during a rebase "ours" and "theirs" are the opposite of what most people expect.
- **Mark resolved** stages the file, and warns you if conflict markers are still in it.
- **Continue / Skip / Abort** the operation from the same place.

### Branches at a glance

- The current branch shows its commits to push ↑ and to pull ↓. A local branch with no upstream
  (usually never pushed) shows a cloud with an arrow up instead, as VS Code's Publish Branch, and
  how many of its commits no remote-tracking branch has; the repository list shows it for the
  current branch too. Not in a repository without remote branches.
  **Fetch All** (in the
  side bar's toolbar) fetches every repository in the workspace, a few at a time, under one progress
  notification. The log toolbar's Fetch fetches only its own repository; **Fetch Tags (Force)**
  next to it takes every tag from its remotes and replaces local tags that differ. **Reload**, the last
  button of the side bar's toolbar, looks for repositories again, reloads the logs shown and asks
  GitHub for the Actions runs of every GitHub repository again, unless GitHub's rate limit says to
  wait (as the `Git Spirit: Reload` command does).
- **Pinned**, **Branches**, **Remotes** and **Tags**, with `feature/…`-style folders
  and a filter box.
- Click a branch to show only its history, its tip selected. Double-click it, or press `Enter`,
  to open the tip in the review tab too.
- Right-click to switch, branch, merge (also without a fast-forward, or squashed), rebase,
  pull (fast-forward, merge or rebase), push, force push (with lease), fetch one remote
  branch, rename, tag its tip, copy its name or delete it. See *what's new since* your branch,
  or what a pull would bring from the upstream (as of the last fetch), in the review tab. Open a branch on GitHub,
  GitLab or Bitbucket, or start a pull request from it. **Create Pull Request** fills in the
  branch it goes into: git does not record where a branch started, so Git Spirit takes the
  remote's branch with the fewest of its commits missing (the default branch on a tie); change it
  on the page if the guess is wrong. Another branch than the current one also offers **Create
  Pull Request into** the current one. A tag's menu also has **Delete Tag
  Locally and on Remote…**: it deletes the tag on the default remote, then here (if the remote
  fails, the local tag stays). Right-click a branch or tag label in the log for the same menu;
  a label lights up under the pointer to show it has one.

### Several repositories at once

In a multi-root workspace, the side bar lists every repository with its branch, ↑↓ and any
conflicts, like the Source Control view. The repository the views show has the log tab's
coloured mark in place of the plain one, or a yellow dot while it has files not committed yet. An orange dot in place of
the mark shows another repository with files not committed yet; its log tab's icon shows it too; the log's repository list puts [?] after its name. Each repository gets its own log tab, so you can keep
two open side by side, each with its own filters. Right-click a repository and pick **Open on
Remote** to open its page on GitHub, GitLab or Bitbucket, or **Reveal in Explorer View** to
select its folder in the Explorer; the log toolbar's file-with-arrow button does the same for the
tab's repository. A repository opened by a subfolder selects that subfolder, the highest folder
the Explorer shows; a repository that is the only folder of the window shows the Explorer
without a selection, as the Explorer has no row for it. A click on the icon before a
repository's name opens its page too, and the rest of the row its log: under the pointer, the
icon turns into a globe. With `git-spirit.openRemote.fromIcon` off, the icon opens the log as
well. `git-spirit.openRemote.target` picks the page: the repository's home (the
default), its pull requests, or its GitHub Actions runs (merge requests and pipelines on GitLab,
pipelines on Bitbucket). With one repository, the globe in the view's title bar, next to ↗,
opens that page; with several, the title bar has neither, as each repository's row opens its log
and its page. The globe in the log toolbar opens the page of the tab's repository.

Right-click a repository and pick **Color…** to give its name one of 4 colours in the list, so
you can tell repositories apart at a glance; **No Color** takes it off. VS Code keeps the
colours for the workspace. The colours are purple, magenta, teal and brown: far apart, and none of
those Git Spirit already uses to mark something (red, orange, yellow, green and blue).

The side bar's search box then searches every repository: it lists those whose name, a branch
(local or remote) or tag name, or a commit message on the current branch holds the text, in any
case. Repository names match as you type; branches, tags and commit messages are asked of git
once typing pauses: a list of names and one `git log --grep` per repository, which stops at
the first match. The search runs again when a repository changes branch or commit, and on
**Reload**. The branches and tags of the repository shown are filtered as before.

Web pages (a repository, a branch, a commit, a pull request, a GitHub Actions run) open in VS
Code's integrated browser when your VS Code has one, otherwise in your default browser.

### GitHub Actions

Turn on `git-spirit.githubActions.enabled` to watch the GitHub Actions runs of the workspace's
repositories hosted on github.com. Git Spirit uses the GitHub account you sign in to VS Code with,
and asks you to sign in when you turn the setting on: no token to paste.

A **GitHub Actions** section in the side bar lists the latest run of each branch and workflow;
with several GitHub repositories, under one node each, named `owner/repo`. With several
repositories in the workspace, turn on `git-spirit.githubActions.showUnderRepositories` to list
each repository's runs under it in the **Repositories** section instead; its chevron folds them,
and a folded repository still shows a dot for its most urgent run. A run under way has a spinning ring (as OpenCode
marks a running session), a failed run a blinking red dot, a successful run a steady green one, and a run that ended otherwise
(cancelled, skipped) a grey one; its tooltip says how it ended. Each run says how long
ago it started (`5m ago`, `2h ago`, `3d ago`) and, once finished, how long it took (`90s`, `13m`). The ▷ button in the side bar's toolbar hides or shows the runs
for now, without changing any setting. Click a run to open it:
a failed run opens the log of its failed job. Finished runs stay listed for the time set in
`git-spirit.githubActions.window` (an hour by default); runs under way are always listed. Turn on
`git-spirit.githubActions.showLastSuccess` to keep each repository's latest successful run listed
however long ago it finished. To take a run off the list sooner, point at it and click its ×,
or select it and press `Delete`. It stays hidden in this workspace; a re-run of it, or a newer
run of its branch and workflow, is listed again.

Git Spirit can notify you when a run fails (on by default) or succeeds, optionally only for the
runs you started.

Git Spirit asks GitHub about each repository every 15 seconds while one of its runs is under way,
otherwise every minute. It asks while the side bar is on screen in the focused window, and all
the time when a notification is turned on. When GitHub fails for a moment (an error 5xx or a timeout), the runs listed stay and Git Spirit asks
again at its next turn. A repository GitHub refuses (no access, Actions off) is not asked again
until **Reload**.

### Blame, file history and line history

- **Toggle Blame Annotations** (editor or line-number context menu) puts author and date down
  the left of every line, shaded by age. Hover for the commit, click through to it in the log.
  It follows your edits, unsaved ones included.
- **Show File History** follows the file across renames.
- **Show History for Selection** lists the commits that touched the selected lines.

### Worktrees

A **Worktrees** section lists every worktree with its branch. Create one from a branch or a
commit, open it in a new window, lock, remove or prune it. Branches checked out in another
worktree say where.

### Stash

Right-click the uncommitted-changes row of the log to stash under the message you give (left
empty, git names the entry after the last commit):

- **Stash All Changes…**: every file not committed yet, untracked ones too.
- **Stash All Changes, Keeping Staged in Place…**: the same entry, but the staged changes also
  stay staged in the working tree (git's `--keep-index`). Handy to test or commit just what is
  staged; unstash once it is committed.
- **Stash Staged Only…**: what is staged; the rest stays (git's `--staged`, git 2.35 or newer).

One file goes from the review of uncommitted changes.

Once the stash holds an entry, a **Stashes** section lists it under the branches, newest first,
with its branch and age. A click shows the entry in the log as a branch's tip: its row, marked
`stash@{n}`, on the history of the commit it was made on. Double-click it (or press `Enter`) to see
its changes in the review tab, untracked files included. Right-click it, in the list or in the
log, to **Unstash (Pop)** it, apply it and keep it, create a branch from it, or drop it (`Delete`
in the list, after a confirmation). Unstashed changes come back unstaged, as with `git stash pop`.
Once the entry is gone, the log shows the whole history again.

### Search and filters

![Searching commit messages, with the matches highlighted](images/search.png)

Search messages or jump to a hash, with match-case and regex toggles. The Filter button
filters by branch, author (including **Me**), date and path; each filter set shows as a chip
that changes or clears it. Right-click a file anywhere and pick
**Show File History in Git Spirit**.

### Everyday actions

Cherry-pick (merges included, optionally noting the source with `-x`, or just one file's
change from the review tab), revert, reset (soft, mixed, hard or keep), interactive
rebase, rebase the current branch onto any commit, amend the last message, uncommit, branch or tag from any commit, check out a
commit, diff any commit or branch against your working tree, export a patch, and open a
commit on GitHub, GitLab or Bitbucket.

The log's toolbar pulls (fast-forward) and pushes the current branch, and creates a branch at
the selected commit (or HEAD) and switches to it. Its buttons come in groups: create a branch;
pull and push; fetch and fetch tags; then the View menu, Open on Remote (the globe), reveal in
the Explorer and reload.
Right-click a commit to switch to a branch
on it, a remote one included (a local branch tracking it is created; one already tracking it
from behind is switched to and pulled up to it), or to check out the commit itself.

Switching branches with uncommitted work? **Smart switch** stashes, switches and
re-applies the changes for you.

### Light or dark

Git Spirit takes its colours from your VS Code theme. The graph's line colours come in two
palettes: **metro** (the default) and **atom**, Atom's One Dark colours, which switch to
One Light in light themes.

![The same view in a light theme](images/overview-light.png)

## Getting started

1. Build the extension with `npm install && npm run package`. Install the resulting
   `git-spirit-<version>.vsix` with **Extensions: Install from VSIX…**, or run
   `code --install-extension git-spirit-<version>.vsix`. Uninstall `heyliam.gitmetro` and `kiakimov.gitmetro` first.
2. Open a folder that is a Git repository.
3. Click **Git Spirit** in the Activity Bar. Your branches show in the side bar. Click a branch to open the log as an editor tab
   with only its history; double-click it to review its last commit. ↗ in the view's title bar
   opens the whole log, and the globe next to it the repository's page on its remote. With several
   repositories, the view lists them instead of these two buttons: click one to open its log. To open the log whenever the view is shown, turn on `git-spirit.openLogFromSidebar`.

Drag **Git Spirit** to the Secondary Side Bar to keep the branches beside the log, or use **Move To**
in its context menu; VS Code remembers where you put it. In the Secondary Side Bar, the same menu's
**Show Icons** / **Show Labels** switches between the name and the icon. The log is always an
editor tab, with the window to itself.

You can also open the log from **Git Spirit** in the status bar, or with **Git Spirit: Open Git
Log**. To bind a key, assign one to `git-spirit.openEditor` in Keyboard Shortcuts.

## Keyboard

| In the log | |
| --- | --- |
| `↑` `↓` `PgUp` `PgDn` `Home` `End` | Move; hold `Shift` to select a range |
| `Ctrl`/`Cmd`+click | Add a commit to the selection (several commits are reviewed as one range) |
| `→` / `←` | Go to parent / child |
| `Enter` | Open the selection in the review tab and move there |
| `Ctrl`/`Cmd`+`C` | Copy hash |
| `Ctrl`/`Cmd`+`F` | Search |

## Settings

| Setting | Default | |
| --- | --- | --- |
| `git-spirit.pageSize` | `3000` | Commits loaded per page |
| `git-spirit.order` | `date` | `date` interleaves branches by time; `topo` keeps each branch together |
| `git-spirit.gitPath` | `git` | Path to the git executable |
| `git-spirit.palette` | `metro` | Line colours: `metro` (saturated) or `atom` (One Dark, One Light in light themes) |
| `git-spirit.statusBar` | `true` | Show the Git Spirit button in the status bar |
| `git-spirit.openLogFromSidebar` | `false` | Open the log tab when the side bar view is shown |
| `git-spirit.openRemote.target` | `home` | The page **Open on Remote** shows: `home`, `pullRequests` or `actions` |
| `git-spirit.openRemote.fromIcon` | `true` | With several repositories, a click on the icon before a repository's name opens its page on the remote instead of its log |
| `git-spirit.githubActions.enabled` | `false` | List the GitHub Actions runs of the workspace's github.com repositories in the side bar |
| `git-spirit.githubActions.window` | `1h` | How long a finished run stays listed: `15m`, `1h`, `6h` or `24h` |
| `git-spirit.githubActions.showLastSuccess` | `false` | Keep each repository's latest successful run listed, however long ago it finished |
| `git-spirit.githubActions.showUnderRepositories` | `false` | With several repositories, list the runs under each repository instead of in their own section |
| `git-spirit.githubActions.notifyOnFailure` | `true` | Notify when a run fails |
| `git-spirit.githubActions.notifyOnSuccess` | `false` | Notify when a run succeeds |
| `git-spirit.githubActions.notifyOnlyMine` | `false` | Notify only about the runs you started or re-ran |

## Requirements

- VS Code 1.106 or newer, or a compatible editor that installs from Open VSX
- Git 2.24 or newer on your `PATH`

## Privacy and security

Git Spirit runs local `git` commands. It makes no network requests of its own unless you turn
on `git-spirit.githubActions.enabled`; Fetch, Pull and Push are git doing what you asked. With
GitHub Actions on, it asks `api.github.com` for the workflow runs of your github.com
repositories, with the GitHub sign-in VS Code keeps; Git Spirit stores no token. It stays off in
[Restricted Mode](https://code.visualstudio.com/docs/editor/workspace-trust), because
running git in a repository you don't trust can run that repository's hooks.

Found a vulnerability? See [SECURITY.md](SECURITY.md).

## Contributing

Bug reports, ideas and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md)
explains how to run the extension from source, and how to preview the UI in a browser
against a generated demo repository.

## License

[MIT](LICENSE)

The icon is the `source-control` icon of [VS Code Codicons](https://github.com/microsoft/vscode-codicons)
by Microsoft, recoloured, under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).

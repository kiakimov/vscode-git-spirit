# Changelog

## 2.4.0

- In the review of uncommitted changes, each file's header has **Comment on File**, **Discard
  Unstaged Changes** and **Stage or Unstage File** (staged from the unstaged block, unstaged
  from the staged one). They need VS Code to allow a proposed API: add
  `"enable-proposed-api": ["kiakimov.git-spirit"]` to `~/.vscode/argv.json` and restart.
- The tab's title bar has **Stage All Changes** and **Unstage All Changes**, each only while it
  has something to do; files in conflict are left alone. The per-file buttons that title bar
  showed for the file in front are gone: they are on the files' headers and in the right-click
  menu.
- Discard Unstaged Changes refuses on a file of the staged block: its unstaged change shows in
  the other block.
- Unstage File takes a staged rename out of the index whole, also with `status.renames` off; it
  used to leave the old path's deletion staged. A rename in the working tree (its new path added
  with `git add -N`) no longer shows up as a made-up file named after the end of its old path.

## 2.3.0

- A click on a stash entry in the side bar shows it in the log as a branch's tip: its row,
  marked `stash@{n}`, on the history of the commit it was made on (git's index and
  untracked-files commits of the entry are left out). Its row in the log has the stash's menu,
  with **Unstash (Pop)**; Enter or a double click reviews it as the stash, untracked files
  included. Once the entry is popped or dropped, the log shows the whole history again.
- The uncommitted-changes row's menu stashes all changes; all of them while the staged ones
  also stay in place (git's `--keep-index`); or only the staged ones (git 2.35 or newer).
- A stash entry's row counts its untracked files too. Several entries of one commit show
  together on its row, each with its own items in the menu.

## 2.2.0

- Stash: **Stash Changes…** in the menu of the log's uncommitted-changes row puts every file not
  committed yet, untracked ones too, in the stash; **Stash File…** in the review of uncommitted
  changes stashes one file, unless another file is staged or the file's staged change is a
  deletion or a rename. Both ask for a message, which may be left empty.
- Once the stash holds an entry, the side bar lists it in a **Stashes** section under the
  branches. Double-click or `Enter` shows an entry's changes in the review tab; its menu applies,
  pops, drops (`Delete`) or makes a branch of it.

## 2.1.0

- During a merge, rebase or cherry-pick with conflicts, the **Uncommitted changes** review tab
  shows each file in conflict once, as HEAD (ours) to the working copy with its markers. It used
  to list such a file twice with the same versions, and VS Code hung when it was opened; it also
  showed it as staged, against an empty index version.
- A local branch with no upstream (usually never pushed) shows a cloud with an arrow up and how
  many of its commits no remote-tracking branch has, in the branch list and, for the current
  branch, in the repository list. It used to show nothing, as if it were in step with the remote.
- The badges of the side bar's rows line up with the section counts on the right.
- A GitHub Actions run that ended otherwise than in success or failure (cancelled, skipped) has a
  grey dot instead of `[cancelled]` before its time, and every run's name lines up with the
  others', a long one too.
- `git-spirit.openRemote.target` picks the page **Open on Remote** shows for a repository: its
  home (the default, as before), its pull requests, or its GitHub Actions runs (merge requests
  and pipelines on GitLab, pipelines on Bitbucket).
- With several repositories, a click on the icon before a repository's name in the list opens its
  page on the remote; under the pointer, the icon turns into a globe
  (`git-spirit.openRemote.fromIcon`, on by default; off, the icon opens the log as the rest of the
  row does).
- With one repository, the side bar's title bar has an **Open on Remote** globe next to **Open
  Git Log**. With several, it has neither: each repository's row opens its log and its page.
- A repository's context menu in the list has **Color…**: its name takes one of 4 colours in the
  list (purple, magenta, teal, brown), kept for the workspace.
- With one repository, the log tab's "…" menu no longer has **OpenCode: New Chat Here**: the
  OpenCode chat panel starts new chats.
- The log toolbar's buttons are grouped: create a branch; pull and push; fetch and fetch tags;
  the View menu, **Open on Remote** (a globe, new), reveal in the Explorer and reload.

## 2.0.1

- GitHub Actions: a run that finished months ago no longer shows up as just finished, with a
  duration of thousands of hours, and no longer brings a notification. GitHub changes such a
  run's `updated_at` long after it ended; a run is now taken as finished at most 35 days (the
  longest a workflow run can last) after it started.

## 2.0.0

- GitMetro is now Git Spirit, at kiakimov/vscode-git-spirit: the extension ID is now
  `kiakimov.git-spirit`. Uninstall `kiakimov.gitmetro` before installing this one.
  Settings are renamed from `gitmetro.*` to `git-spirit.*` (for example
  `git-spirit.githubActions.enabled`); copy yours over. Commands and context keys are renamed the
  same way: assign keybindings to `git-spirit.openEditor` and the other commands again.
  VS Code keeps workspace state per extension ID, so pin your branches again and pick the
  repository again if you use several.
- The side bar view and its container are titled **Git Spirit** (they were **Git**), and so is
  the terminal that runs git commands.
- **Git Spirit** starts in the Activity Bar (it started in the Secondary Side Bar). Drag it to the
  Secondary Side Bar, or use **Move To**, to keep it there: VS Code remembers where you put it.

## 1.1.0

- GitHub Actions: a run under way has a spinning ring, as OpenCode marks a running session (it
  had a blinking green dot), and a successful run a steady green dot (it had none). A failed run still blinks red; a cancelled or skipped one has
  no dot.

- A commit's menu has **Rebase <current branch> onto This Commit** (`git rebase <commit>`).
- Double-click a branch label in the log to switch to that branch (a remote one: its local
  branch, tracking it), or a tag label to check the tag out (detached); double-clicking the rest
  of the row opens the commit as before.

- A repository's menu in the repository list no longer has Open Git Log: clicking the repository
  opens its log.

- The uncommitted-changes row's menu has **Amend Last Commit with Staged (N)…**: the commit form
  opens with the last commit's message, and **Amend** puts what is staged into that commit.
- **Amend Message…** on the last commit opens the same form (summary and description) instead of
  a one-line box that dropped the description; it changes only the message.

- **Reveal in Explorer View** selects a repository's folder in the Explorer and shows the
  Explorer: in a repository's menu in the repository list, and as a button in the log toolbar for
  the tab's repository.

- With several repositories, the side bar's search box searches all of them: a repository is
  listed when its name, a branch or tag name, or a commit message on its current branch holds the
  text, in any case.

- **Create Pull Request** opens the page with the branch it goes into filled in, not the
  website's default branch: the remote's branch with the fewest of the branch's commits missing,
  the default branch on a tie. Branches other than the current one also offer **Create Pull
  Request into** the current one (when it has a branch on the same remote).

- Branch and tag labels in the log light up under the pointer: right-click one for its own menu.

- **Fetch Tags (Force)**, a button next to Fetch in the log toolbar, fetches
  `+refs/tags/*:refs/tags/*` from each remote: every tag, replacing local tags that differ.
  Branches are not forced and no local tag is pruned.
- A tag's menu has **Delete Tag Locally and on Remote…**: one confirmation deletes the tag on the
  default remote, then here. If the remote fails, the local tag stays. The push never takes other
  tags along, even with `push.followTags` set.
- Push Tag pushes that tag only: with `push.followTags` set, it also pushed annotated tags of
  older commits that the remote did not have.

- Review comments and **OpenCode: New Chat Here** now work with
  [OpenCode](https://github.com/kiakimov/vscode-opencode) (`kiakimov.opencode`). Git Spirit no
  longer looks for the extension ID `koltyakov.varro`.

- GitHub Actions: an error of GitHub (5xx, timeout) no longer stops watching a repository until
  Reload; its runs stay listed and it is asked again at its next turn. **Reload** is now the last
  button of the side bar's toolbar too.

- A GitHub Actions run in the side bar shows a × on hover (and when selected): click it, or
  press `Delete`, to hide that run now instead of waiting for it to age out. It stays hidden
  in the workspace; a re-run of it, or a newer run of its branch and workflow, shows again.

- GitHub Actions: turn on `git-spirit.githubActions.enabled` and the side bar lists the latest run
  of each branch and workflow of the workspace's github.com repositories, in a **GitHub
  Actions** section. A blinking green dot marks a run under way, a blinking red one a failed
  run. Click a run to open it; a failed run opens its failed job's log. Finished runs stay
  listed for `git-spirit.githubActions.window` (an hour by default). Git Spirit uses the GitHub
  account you sign in to VS Code with.
- Each run says how long ago it started (`5m ago`, `2h ago`, `3d ago`), how long it took once finished
  (`90s`, `13m`), and whether it was cancelled or skipped (`[cancelled]`).
  `git-spirit.githubActions.showLastSuccess` keeps each repository's latest successful run listed
  outside the time window. A button in the side bar's toolbar
  hides or shows the runs for now, without changing a setting.
- The repository the views show is marked in the repository list with the log tab's coloured
  mark instead of a blue dot (still a yellow dot while it has files not committed yet).
- Ticks in menus (the log's View menu, the filters) take the menu's text colour: themes with a
  transparent focus border hid them.
- The side bar view is titled just **Git**, whichever repository it shows.
- A commit shows all its tags: only branch labels that don't fit fold into `+N`.
- The log's View menu is one choice for every log tab of the workspace: change it in one
  repository's tab and the others follow. Commits show their author and date by default; their
  descriptions and the hash column are off until turned on.
- HEAD's glow is larger, still clear of the neighbouring lines.
- The commit form takes Copy, Cut, Paste, Undo and Select All again, and so do keyboard tools
  that use them (layout switchers such as RuSwitcher).
- The side bar's toolbar no longer has a Create Branch button: the branch and commit menus,
  and the log's toolbar, create branches.
- With several repositories, `git-spirit.githubActions.showUnderRepositories` lists each
  repository's runs under it in the Repositories section instead.
- Notifications when a GitHub Actions run fails (`git-spirit.githubActions.notifyOnFailure`, on by
  default) or succeeds (`git-spirit.githubActions.notifyOnSuccess`), optionally only for your own
  runs (`git-spirit.githubActions.notifyOnlyMine`).
- The repository list's context menu has **Open on Remote**.
- Web pages (repositories, branches, commits, pull requests, runs) open in VS Code's integrated
  browser when there is one.

## 1.0.0

- Continued as kiakimov/vscode-gitmetro under the publisher `kiakimov`: the extension ID is now
  `kiakimov.gitmetro`. Uninstall `heyliam.gitmetro` before installing this one.
  VS Code keeps workspace state per extension ID, so pin your branches again and pick the
  repository again if you use several. `gitmetro.*` settings stay as they are.
- The commit inspector is gone. A commit double-clicked (or selected, then `Enter`) opens in a
  review tab beside the log: VS Code's multi-file diff editor with every changed file, a file
  list, collapse and expand all, side-by-side or inline diffs, and Open File. Selecting a
  commit alone, by mouse or keyboard, leaves the tab as it is; opening another commit shows
  it in the same tab. Files start collapsed. A merge commit shows its
  changes against the first parent. Diff Against Working Tree and branch comparisons open there too.
- The review tab's toolbar has a collapse/expand toggle: it collapses every file, or expands them
  all once they are collapsed (VS Code's own pair of buttons, when not hidden, does the same).
- The review tab's toolbar has a wrap button: long lines wrap, so the tab needs less sideways
  scrolling. It toggles the user setting `diffEditor.wordWrap`, which every diff follows (VS Code
  has no option for one tab). A workspace's own value is left alone, with a message saying so;
  language or folder settings still win.
- Inside the review tab, the editor's context menu shows the file's history, opens that
  version, restores it to the working tree, or (on the right side) cherry-picks the file's
  change. The "In branches" list went with the inspector; images show as binary files.
- The Author and When columns are gone: the author and date (now with the time) show in small
  type under each commit subject, and the commit's description on a line of its own. The
  View menu in the toolbar shows or hides them, and the hash column. A badge on each commit
  says how many files it changed.
- The toolbar fits on one line: one Filter button takes the place of the Branch, Author, Date
  and Path chips, and only the filters set show as chips. Clear All Filters clears them at once
  and keeps a search still being typed.
- In the branch list, a click shows the branch with its tip selected, without opening the
  review tab; a double click or `Enter` opens the tip there too.
  Double clicks in the list now work: the list redraws between the two clicks,
  which used to swallow them; that also opens a worktree on a double click. Clicking one branch
  after another no longer says the tip is hidden by the filters, and the tip is scrolled to
  where the filtered log shows it.
- A local branch's menu force pushes (with lease) any branch, not only the current one.
- Right-clicking a branch or tag label in the log opens that ref's menu, the one the branch
  list shows (delete, rename, merge, push and the rest); the rest of the row keeps the commit's
  menu.
- A local branch whose upstream was deleted on the remote is greyed out: its name in the branch
  list and its label in the log (the hint says why).
- More in the branch menus: Copy Branch Name (Copy Tag Name), Tag Tip…, Merge (No
  Fast-Forward) and Squash Merge besides Merge, Pull (Merge) and Pull (Rebase) for the current
  branch besides Pull (Fast-Forward), Fetch Branch for a remote branch, What's New on the
  upstream (what a pull would bring as of the last fetch, in the review tab), and Open on
  Remote and Create Pull Request on GitHub, GitLab or Bitbucket. A long menu scrolls in a
  short view.
- Security: a remote can publish a branch or tag named like a git option (`--upload-pack=…`).
  Branch and tag actions now give git full ref names and refspecs (`refs/heads/…`), and take a
  remote branch's remote from the configured remotes, so such a name never reaches git as an
  option. Merges and rebases name the branch in full, so a tag of the same name isn't merged
  instead. A pull of the current branch checks it is still current and uses its configured
  upstream. GitLab and Bitbucket links are chosen by the host name only.
- The log's toolbar pulls (fast-forward) and pushes the current branch, and creates a branch at
  the selected commit (or HEAD). A commit's menu switches to a branch on it, or to a remote
  branch with no local one yet (tracking it), above Check Out Commit (Detached). For a remote
  branch whose local branch tracks it from behind, Switch to … and Pull (Fast-Forward) switches
  to the local branch and brings it up to the remote one.
- Menus take the keyboard focus and tell screen readers what they hold and which options are
  on; closing one puts the focus back where it was. Tab closes a menu, and the first ↑ goes
  to its last item.
- Buttons show hover hints again. Electron on macOS rarely shows native title tooltips in
  webviews, so Git Spirit draws its own. Fetch says it fetches this repository from its remotes.
- Files not committed yet show as a row at the top ("1 staged file, 7 unstaged files", and the
  branch); a double click or `Enter` reviews what is not staged (untracked files included), and
  below it what is. A staged file shows as `[staged] <name>`, in `<repository> (staged)`;
  a file with both kinds of change shows in both.
- Commit Staged (N)… in that row's menu opens a form in the log, under the row, like a comment on
  a line of code: a summary, a description and Commit (`Cmd+Enter` / `Ctrl+Enter`). It is not a
  dialog, so you can go and copy something meanwhile; closed, it keeps the message, for each
  repository. It commits what is staged and only that, with the repository's hooks.
- A commit shown in the review tab without the keyboard moving there (a branch's tip
  double-clicked in the branch list) opens at most 300 files; `Enter` in the log opens any number.
- Restore This Version replaces the working copy only: what is staged stays.
- The review of uncommitted changes stages, unstages and discards a file, opens it, and takes
  review comments for the OpenCode chat, as Flat Review does. After a change it shows the files
  as they are, without collapsing them again.
- With OpenCode installed, OpenCode: New Chat Here starts an OpenCode chat in a repository: last in a
  repository's menu in the repository list, and last in the log tab's "…" menu (with several log
  tabs in view, it asks which repository).
- The current-branch card is gone from the Git view. Its
  Fetch is now Fetch All, next to Create branch: it fetches every repository in the workspace, a
  few at a time, under one progress notification, and tells all failures at once. Open Git Log
  stays in the view's title bar; Pull and Push in the log toolbar and the current branch's menu.
- The Git view is titled as the log tab of the repository it shows: `rsm-billing [main]`.
  Its container is called Git, so the title reads `Git: rsm-billing [main]`.
- Showing the Git view no longer opens the log tab: it shows the repositories and
  branches, and you pick what to open. `git-spirit.openLogFromSidebar` turns the old way back on.
- The Git view starts in the Secondary Side Bar, beside the log; drag it to the Activity Bar to
  keep it on the left. A window whose layout VS Code already saved keeps the view where it was
  until **View: Reset View Locations**. Needs VS Code 1.106 or later.
- The bottom panel's Git Spirit view is gone: the log is an editor tab, the branches are in the
  Git view. A log tab shows only the log: its branch column and Toggle Branches are gone too.
  **Git Spirit: Open Git Log** opens the log tab (it took the place of Open Git Log in Editor).
- A log tab's title has the branch: `rsm-billing [main]`.
- A new icon: VS Code's Source Control mark with the line in blue and the branch in red. The
  Git view's icon, the status bar and the branch list show the same mark in one colour. The log
  tab shows it on no background, or an orange dot while the repository has uncommitted files.
- A file version's URI must name the file it shows: one naming another file in its query, or
  leaving the repository with `..\`, is refused.
- File versions carry the working copy's path, so a diff against the working copy shows one
  file, not a rename with the name struck through. Staged versions in the review of
  uncommitted changes are the exception: `<repository> (staged)/…/[staged] <name>`, so they sort
  last and read as staged.
- In the repository list, a dot takes the mark's place. The repository the views show: yellow
  while it has files not committed yet, blue once everything is committed. Another repository:
  orange with files not committed yet. A log tab's icon is the orange dot while
  its repository has uncommitted files. The log toolbar's repository list puts [?] after its name.
- In a narrow list, the conflict buttons wrap under the file name instead of hiding it.
- A log tab is titled with just the repository's folder name, without "Git Spirit"; the tab
  icon still marks it.
- Lighter on git: an edit or a save recounts only the uncommitted files, and only in
  repositories a view shows, instead of reloading branches, worktrees and status everywhere.
  The review tab loads each file version with one git run, and skips the ones VS Code no
  longer wants. The repository on screen loads first; the others follow a few at a time.
  Exporting patches or cherry-picking many commits runs a few git commands at a time, not
  one per commit at once. Opening a filtered log no longer loads it twice.
- A branch's upstream changed outside Git Spirit (`git branch --set-upstream-to`) is picked up:
  Push goes where git would push.

## 0.2.2

- Branches are grouped in one Branches section, with **Local** and **Remote**
  folders side by side (Remote holds each remote, such as origin).
- Clicking a branch shows only that branch's history, with its tip selected. A local branch
  behind its upstream no longer shows the commits it hasn't pulled. Clear the Branch chip to
  see every branch again; arrow keys still just move through the list.

## 0.2.1

- The side bar now follows the log tab in front: switching tabs, or picking another
  repository in a log tab, moves the branches and the current-branch card with it.
- The highlighted row in Repositories always matches the repository shown.
- A folder that holds several repositories (opened as one workspace folder) no longer loses
  the Git Spirit icon: repositories VS Code's Git finds while it scans, or that are created
  later, now show up without a reload, and the status bar button counts them too.

## 0.2.0

First public release.

- Commit graph drawn as a metro map: curved lines, stations, interchanges for merges.
  Long edges fold into dashed tails you can click to follow.
- Branch sidebar with a current-branch card (upstream, ↑ to push, ↓ to pull, Pull /
  Push / Fetch), pinned branches, folders, remotes and tags.
- Merge commits compared with each parent (**vs P1 / vs P2**); files edited during the
  merge are marked.
- Conflict banner for merge, rebase, cherry-pick, revert and stash pop: open in the
  merge editor, keep ours or theirs, mark resolved, continue, skip or abort.
- Search by message or hash (regex, match case); filter by branch, author, date, path.
- Actions: switch (with smart stash), branch, tag, merge, rebase, pull, push, rename,
  delete, cherry-pick, revert, reset, interactive rebase, amend message, uncommit,
  export patch, compare with working tree, open on GitHub / GitLab / Bitbucket.
- Activity Bar icon: branches in the side bar, the log as an editor tab beside them.
  Also opens from the status bar, or as a bottom-panel tab.
- Multi-root workspaces: every repository in the side bar, a log tab per repository.
- Blame annotations for the whole file, shaded by age, linked to the log.
- File history follows renames; history of selected lines (`git log -L`).
- Worktrees: list, create from a branch or commit, open, lock, remove, prune.
- Cherry-pick with `-x`, and cherry-pick a single file's change from a commit.
- File history from the Explorer and editor context menus.
- `git-spirit.palette`: metro or Atom One Dark / One Light line colours.
- Diffs and patches opened from the log tab open beside it, so the log stays in view;
  in a narrow log the commit details move under the list.
- View → Output → Git Spirit logs refreshes and git commands, for bug reports.
- Light on resources: until Git Spirit is opened it only checks for a repository; hidden side views release
  their process, the log renders only the rows on screen, and refreshes only reload when
  refs move.
- Off in Restricted Mode; refuses revisions that could be read as git options.
- Works with workspaces opened through a symlink.

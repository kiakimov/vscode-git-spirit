# Changelog

## 1.0.0

- Continued as kiakimov/vscode-gitmetro under the publisher `kiakimov`: the extension ID is now
  `kiakimov.gitmetro`. Uninstall `heyliam.gitmetro` before installing this one.
  VS Code keeps workspace state per extension ID, so pin your branches again and pick the
  repository again if you use several. `gitmetro.*` settings stay as they are.
- The commit inspector is gone. A selected commit opens in a review tab beside the log: VS
  Code's multi-file diff editor with every changed file, a file list, collapse and expand
  all, side-by-side or inline diffs, and Open File. Selecting another commit updates the same
  tab; `Enter` moves the keyboard into it. Files start collapsed. A merge commit shows its
  changes against the first parent. Diff Against Working Tree and branch comparisons open there too.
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
- Menus take the keyboard focus and tell screen readers what they hold and which options are
  on; closing one puts the focus back where it was. Tab closes a menu, and the first ↑ goes
  to its last item.
- Buttons show hover hints again. Electron on macOS rarely shows native title tooltips in
  webviews, so GitMetro draws its own. Fetch says it fetches this repository from its remotes.
- Files not committed yet show as a row at the top ("1 staged file, 7 unstaged files", and the
  branch); selecting it reviews what is staged, then what is not, untracked files included.
- A review that just follows the selection opens at most 300 files; `Enter` opens any number.
- Restore This Version replaces the working copy only: what is staged stays.
- The current branch and repository in the side bar line up with the rest: the current-branch
  card's padding and border no longer leak onto them.
- The review of uncommitted changes stages, unstages and discards a file, opens it, and takes
  review comments for the Varro chat, as Flat Review does. After a change it shows the files
  as they are, without collapsing them again.
- A log tab's title has the branch: `rsm-billing [main]`.
- A new icon: VS Code's Source Control mark with the line in blue and the branch in red. The
  activity bar, the status bar and the side bar show the same mark in one colour. The log
  tab shows it on no background, or a blue dot while the repository has uncommitted files.
- A file version's URI must name the file it shows: one naming another file in its query, or
  leaving the repository with `..\`, is refused.
- File versions carry the working copy's path, so a diff against the working copy shows one
  file, not a rename with the name struck through.
- A blue dot marks a repository with files not committed yet: by its name in the repository
  list and on its log tab's icon.
- The current-branch card is a line shorter: the upstream ("tracks origin/…") sits in small
  type on the branch's own line.
- In a narrow list, the conflict buttons wrap under the file name instead of hiding it.
- A log tab is titled with just the repository's folder name, without "GitMetro"; the tab
  icon still marks it.
- Lighter on git: an edit or a save recounts only the uncommitted files, and only in
  repositories a view shows, instead of reloading branches, worktrees and status everywhere.
  The review tab loads each file version with one git run, and skips the ones VS Code no
  longer wants. The repository on screen loads first; the others follow a few at a time.
  Exporting patches or cherry-picking many commits runs a few git commands at a time, not
  one per commit at once. Opening a filtered log no longer loads it twice.
- A branch's upstream changed outside GitMetro (`git branch --set-upstream-to`) is picked up:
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
  the GitMetro icon: repositories VS Code's Git finds while it scans, or that are created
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
- `gitmetro.palette`: metro or Atom One Dark / One Light line colours.
- Diffs and patches opened from the log tab open beside it, so the log stays in view;
  in a narrow log the commit details move under the list.
- View → Output → GitMetro logs refreshes and git commands, for bug reports.
- Light on resources: until GitMetro is opened it only checks for a repository; hidden side views release
  their process, the log renders only the rows on screen, and refreshes only reload when
  refs move.
- Off in Restricted Mode; refuses revisions that could be read as git options.
- Works with workspaces opened through a symlink.

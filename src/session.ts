import { createHash } from 'crypto';
import { promises as fs } from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import { openWebPage } from './browser';
import { Layer, revUri, shortRef, WORKTREE } from './content';
import { assertRev, type FileState, Git, GitError, INDEX, parseNameStatus, readableGitError } from './git';
import { GraphLayout } from './graph';
import type { Commit, FileChange, LogFilter, Palette, Ref, RemotePage, RepoState, RepoSummary, Stash, StashAction, StashMode, ToHost, ToView, Worktree } from './protocol';

export const FAVORITES_KEY = 'git-spirit.favorites';
/** For git commands given a single file: its path is a name, never a pattern or a magic pathspec. */
const LITERAL_PATHS = { GIT_LITERAL_PATHSPECS: '1' };
/** git runs at a time for an action on many commits. */
const GIT_PARALLEL = 6;

/** Maps items with at most `limit` calls under way at once; results keep the items' order. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * Network commands can hang on a remote that never answers: git and ssh give up on a dead
 * connection rather than wait forever.
 */
function networkEnv(extra?: Record<string, string>): Record<string, string> {
  return { GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? 'ssh -o BatchMode=yes -o ConnectTimeout=20', GIT_HTTP_LOW_SPEED_LIMIT: '1', GIT_HTTP_LOW_SPEED_TIME: '60', ...extra };
}

/** The most files a review opens just because a commit was selected; more takes Enter. */
const MAX_FOLLOWED_FILES = 300;

/** One file in the review tab: the URI that names it, then the left and the right side (none for an added or deleted file). */
export type ReviewResource = [vscode.Uri, vscode.Uri | undefined, vscode.Uri | undefined];
/**
 * Starts a review; call it before running git. The function it returns shows the files in the
 * review tab, unless a later review was started meanwhile. `focus`: move the keyboard there.
 * `local`: the repository whose uncommitted changes it shows, which its files can be staged in.
 */
export type ReviewOpener = () => (title: string, resources: ReviewResource[], focus?: boolean, local?: string) => Promise<void>;


export interface Config {
  pageSize: number;
  order: 'date' | 'topo';
  gitPath: string;
  palette: Palette;
}

/** What a session needs from the provider: shared services and the views showing it. */
export interface SessionHost {
  readonly ctx: vscode.ExtensionContext;
  readonly log: vscode.LogOutputChannel;
  config(): Config;
  /** Posts to every view currently showing this session's repository. */
  post(session: RepoSession, msg: ToView): void;
  visible(session: RepoSession): boolean;
  /** A view shows this repository's commit list (not just its branches): the uncommitted-files row is on screen. */
  showsLog(session: RepoSession): boolean;
  /** The review tab in front shows this repository's uncommitted changes: its title buttons follow them. */
  reviewsLocal(session: RepoSession): boolean;
  /** A repository's branch, ahead/behind or conflict state changed. */
  summaryChanged(): void;
  /** git can't be run for this repository any more (or at all). */
  repoProblem(session: RepoSession, message: string): void;
  /**
   * The uncommitted files may have changed (a status run finished): their diffs, which review
   * comments are on, are read again. `byGitSpirit`: a file was staged or discarded from Git Spirit.
   */
  filesChanged(session: RepoSession, byGitSpirit: boolean): Promise<void>;
}

/**
 * Everything about one repository: its git, the log's filter and graph, file watching, and
 * every action. One per repository in the workspace; any number of views can show it.
 */
export class RepoSession implements vscode.Disposable {
  readonly git: Git;
  filter: LogFilter = {};
  summary?: RepoSummary;
  private layout = new GraphLayout();
  private loaded = 0;
  private hasMore = false;
  private generation = 0;
  private refs: Ref[] = [];
  private watchers: vscode.Disposable[] = [];
  private refreshTimer?: NodeJS.Timeout;
  /** Fresh loads (not "load more") in flight: more pages would be based on the old one. */
  private resetting = 0;
  /** Title of the git command running for this repository, if any. */
  private busy?: string;
  private worktreeList: Worktree[] = [];
  private headHash = '';
  /** The uncommitted-files counts as of the last status run that listed untracked files. */
  private local = { staged: 0, unstaged: 0 };
  /** The repository's shared git directory, the same for all its worktrees; known once started. */
  commonDir?: string;

  constructor(readonly root: string, private readonly host: SessionHost) {
    this.git = new Git(root, host.config().gitPath);
  }

  get name(): string {
    return path.basename(this.root);
  }

  private get ctx() {
    return this.host.ctx;
  }

  private get log() {
    return this.host.log;
  }

  private config(): Config {
    return this.host.config();
  }

  private post(msg: ToView): void {
    this.host.post(this, msg);
  }

  private anyVisible(): boolean {
    return this.host.visible(this);
  }

  private fail(e: unknown): void {
    const message = e instanceof Error ? e.message : String(e);
    this.log.error(`${this.name}: ${message}`);
    this.post({ type: 'busy', busy: false });
    // The repository went away (.git deleted, folder moved): let the provider re-check.
    if (/not a git repository|no longer exists|ENOENT/.test(message)) this.host.repoProblem(this, message);
    else vscode.window.showErrorMessage(`Git Spirit (${this.name}): ${readableGitError(message)}`);
  }

  /** Starts watching and loads the summary. */
  async start(): Promise<void> {
    await this.watch(this.root);
    await this.loadState();
  }

  dispose(): void {
    this.watchers.forEach((d) => d.dispose());
    this.watchers = [];
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    if (this.localTimer) clearTimeout(this.localTimer);
  }

  private async watch(root: string): Promise<void> {
    const git = this.git;
    const common = path.resolve(root, (await git.run(['rev-parse', '--git-common-dir'])).trim());
    this.commonDir = common;
    const gitDir = await git.gitDir(); // cached: the operation banner reads from it too
    const patterns = [
      new vscode.RelativePattern(vscode.Uri.file(gitDir), '{HEAD,index,config.worktree,MERGE_HEAD,REBASE_HEAD,CHERRY_PICK_HEAD,REVERT_HEAD,rebase-merge/**,rebase-apply/**}'),
      // config: a branch's upstream (where Push goes) can change with no ref moving.
      // logs/refs/stash: dropping an older stash entry changes only the stash's reflog.
      new vscode.RelativePattern(vscode.Uri.file(common), '{packed-refs,FETCH_HEAD,config,refs/**,worktrees/*,logs/refs/stash}'),
    ];
    for (const p of patterns) {
      const w = vscode.workspace.createFileSystemWatcher(p);
      const go = (uri: vscode.Uri) => {
        this.log.trace(`changed: ${path.relative(root, uri.fsPath)}`);
        this.scheduleRefresh(400);
      };
      w.onDidChange(go);
      w.onDidCreate(go);
      w.onDidDelete(go);
      this.watchers.push(w);
    }
  }

  /** Refs and HEAD as of the last loadState, and as of the last time the log was loaded. */
  private lastHeadKey = '';
  private logKey = '';

  private localTimer?: NodeJS.Timeout;
  /** Status runs started. Only the latest run's counts are kept: an older one finishing later can't overwrite them. */
  private statusRuns = 0;
  /** The conflicts as of the last status run, to notice ones VS Code's Git sees before Git Spirit's watchers do. */
  private conflictsKey = '[]';
  private conflictCount = 0;
  /** It has files not committed yet: the dot by its name in the repository list. */
  private dirty = false;

  /**
   * Changes the dot in the repository list. `run`: the status run it comes from (or the number
   * taken for a change VS Code's Git saw); an older one than the latest is dropped.
   */
  private setDirty(dirty: boolean, run: number): void {
    if (run !== this.statusRuns || dirty === this.dirty) return;
    this.dirty = dirty;
    if (!this.summary) return;
    this.summary = { ...this.summary, dirty };
    this.host.summaryChanged();
  }

  /**
   * VS Code's Git saw the repository change (an edit, a save). Usually only the uncommitted-file
   * counts moved: recount those with one git status, not the whole state. A full refresh already
   * due does it instead; changed conflicts call for one. `seen`: what VS Code's Git sees (conflicts,
   * any change), which is all a repository whose log nobody looks at needs checking, for its
   * conflicts and its dot in the repository list.
   */
  scheduleLocalRefresh(delay: number, seen: () => { conflicts: number; changed: boolean }): void {
    if (this.refreshTimer) return;
    if (this.localTimer) clearTimeout(this.localTimer);
    this.localTimer = setTimeout(() => {
      this.localTimer = undefined;
      if (!this.host.showsLog(this) && !this.host.reviewsLocal(this)) {
        const { conflicts, changed } = seen();
        if (conflicts !== this.conflictCount) this.scheduleRefresh(0);
        // A change seen marks the repository; no change seen is checked with git, as VS Code's Git
        // may not list untracked files (git.untrackedChanges, older VS Code).
        else if (changed) this.setDirty(true, ++this.statusRuns);
        else if (this.dirty) this.recheckDirty().catch((e) => this.log.warn(`${this.name}: ${e instanceof Error ? e.message : e}`));
        return;
      }
      this.refreshLocal().catch((e) => this.log.warn(`${this.name}: ${e instanceof Error ? e.message : e}`));
    }, delay);
  }

  /** The repository looked clean to VS Code's Git: whether it is, untracked files included. */
  private async recheckDirty(): Promise<void> {
    const run = ++this.statusRuns;
    const status = await this.git.status('normal');
    this.setDirty(status.staged + status.unstaged > 0, run);
  }

  /** `notify`: tell the host the files may have changed; a file action does that itself, once. */
  private async refreshLocal(notify = true): Promise<void> {
    const run = ++this.statusRuns;
    const status = await this.git.status('all');
    if (run !== this.statusRuns) return;
    if (JSON.stringify(status.conflicts) !== this.conflictsKey) {
      this.scheduleRefresh(0);
      return;
    }
    this.setDirty(status.staged + status.unstaged > 0, run);
    if (notify) void this.host.filesChanged(this, false);
    if (status.staged === this.local.staged && status.unstaged === this.local.unstaged) return;
    this.local = { staged: status.staged, unstaged: status.unstaged };
    this.post({ type: 'local', local: this.local });
  }

  scheduleRefresh(delay: number): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    // The full refresh recounts the uncommitted files too.
    if (this.localTimer) clearTimeout(this.localTimer);
    this.localTimer = undefined;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      // Nobody is looking at this repo's log: keep its summary (branch, ahead/behind) current only.
      if (!this.anyVisible()) {
        this.loadState().catch((e) => this.log.warn(`${this.name}: ${e instanceof Error ? e.message : e}`));
        return;
      }
      this.refreshIfChanged().catch((e) => this.fail(e));
    }, delay);
  }

  /** Reloads the log only when refs moved since it was loaded, so index churn does not reset it. */
  private async refreshIfChanged(): Promise<void> {
    await this.loadState();
    const moved = this.lastHeadKey !== this.logKey;
    this.log.debug(`${this.name}: refresh: refs ${moved ? 'moved, reloading the log' : 'unchanged'}`);
    if (moved) await this.reloadLog();
  }

  async reload(): Promise<void> {
    await this.loadState();
    await this.reloadLog();
  }

  async loadState(): Promise<void> {
    const git = this.git;
    // One status run for the conflicts and the uncommitted-files row. Listing every untracked file
    // only while the row is on screen; a failing status must not hide the rest.
    const showsLog = this.host.showsLog(this);
    const run = ++this.statusRuns;
    // The stash only for a view on screen: the repository list doesn't show it, and a view shown again loads the state anew.
    const stashRun = this.anyVisible() ? ++this.stashRuns : 0;
    const [head, refs, me, worktrees, status, read] = await Promise.all([
      git.head(),
      git.refs(),
      git.me(),
      git.worktrees(),
      git.status(showsLog ? 'all' : 'normal').catch(() => undefined),
      // A stash that can't be read leaves the rest of the state, and the list the views have: logged only.
      stashRun ? git.stashes().catch((e) => void this.log.warn(`${this.name}: stash list: ${e instanceof Error ? e.message : e}`)) : Promise.resolve(undefined),
    ]);
    // Only the latest read counts: an older one finishing last would bring an old list back.
    const stashes = stashRun && stashRun === this.stashRuns && read ? read : undefined;
    await this.countUnpublished(refs);
    if (status) {
      this.conflictsKey = JSON.stringify(status.conflicts);
      this.conflictCount = status.conflicts.length;
      // Counts and the dot from a status run that a later one overtook are dropped: the later one has them.
      if (run === this.statusRuns) {
        this.dirty = status.staged + status.unstaged > 0;
        if (showsLog) this.local = { staged: status.staged, unstaged: status.unstaged };
      }
      void this.host.filesChanged(this, false);
    }
    const operation = await git.operation(head.branch, status?.conflicts);
    // Conflicts from our own per-file cherry-pick: name the commit, not a stash.
    if (operation?.kind === 'conflicts' && this.applying) operation.theirs = `the change from ${this.applying}`;
    if (!operation?.conflicts.length) this.applying = undefined;
    this.refs = refs;
    const favorites = this.favorites();
    if (!this.ctx.workspaceState.get(FAVORITES_KEY + ':' + git.root + ':init')) {
      for (const r of refs) {
        if ((r.kind === 'local' || r.kind === 'remote') && /(^|\/)(main|master)$/.test(r.name) && !favorites.includes(r.full)) favorites.push(r.full);
      }
      await this.ctx.workspaceState.update(FAVORITES_KEY + ':' + git.root, favorites);
      await this.ctx.workspaceState.update(FAVORITES_KEY + ':' + git.root + ':init', true);
    }
    if (stashes) this.stashesRead(stashes);
    this.lastHeadKey = head.hash + head.branch + refs.map((r) => r.full + r.hash).join() + worktrees.map((w) => w.path + w.branch + w.head).join();
    this.worktreeList = worktrees;
    this.headHash = head.hash;
    const state: RepoState = { root: git.root, head: head.hash, branch: head.branch, refs, favorites: this.favorites(), me, operation, worktrees, local: this.local, stashes };
    this.post({ type: 'state', state });
    const cur = refs.find((r) => r.current);
    const summary: RepoSummary = {
      root: git.root,
      name: this.name,
      branch: head.branch,
      head: head.hash,
      ahead: cur?.ahead ?? 0,
      behind: cur?.behind ?? 0,
      operation: operation?.kind,
      conflicts: operation?.conflicts.length ?? 0,
      dirty: this.dirty,
      unpublished: cur?.unpublished,
    };
    if (JSON.stringify(summary) !== JSON.stringify(this.summary)) {
      this.summary = summary;
      this.host.summaryChanged();
    }
  }

  /**
   * Marks the local branches with no upstream with how many of their commits no remote-tracking
   * branch has, as ahead counts need an upstream. Not where there are no remote branches: there,
   * every branch would say so. Out of sight, only the current branch: the repository list shows
   * just that one, and a branch list shown again loads the state anew.
   */
  private async countUnpublished(refs: Ref[]): Promise<void> {
    if (!refs.some((r) => r.kind === 'remote')) return;
    const all = this.anyVisible();
    const local = refs.filter((r) => r.kind === 'local' && !r.upstream && (all || r.current));
    await mapLimit(local, GIT_PARALLEL, async (r) => {
      // allowFail: a branch deleted meanwhile counts nothing.
      const n = (await this.git.run(['rev-list', '--count', r.full, '--not', '--remotes'], { allowFail: true })).trim();
      if (/^\d+$/.test(n)) r.unpublished = +n;
    });
  }

  private favorites(): string[] {
    return [...(this.ctx.workspaceState.get<string[]>(FAVORITES_KEY + ':' + this.git.root) ?? [])];
  }

  // ------------------------------------------------------------------ log

  /** Filters whose results aren't a closed graph: only parents within the results are drawn. */
  private isGraphFilter(f: LogFilter): boolean {
    return !!(f.text || f.authors?.length || f.since || f.until || f.lines || f.follow);
  }

  /** The stash entries as of the last read of the list, by commit. */
  private stashByHash = new Map<string, Stash>();
  /** git's index and untracked-files commits of every stash entry: bookkeeping the log never shows. */
  private stashParts = new Set<string>();
  /** Reads of the stash list started: only the latest one's list is taken. */
  private stashRuns = 0;

  /**
   * Takes a new stash list. A log filtered to an entry gone since (popped, dropped) keeps the rest
   * of its filter, or shows the whole log: git would still find the commit until it is collected.
   */
  private stashesRead(stashes: Stash[]): void {
    const gone = new Set([...this.stashByHash.keys()].filter((h) => !stashes.some((s) => s.hash === h)));
    this.stashByHash = new Map(stashes.map((s) => [s.hash, s]));
    this.stashParts = new Set(stashes.flatMap((s) => s.parents.slice(1)));
    const { branches, ...rest } = this.filter;
    if (!branches?.some((b) => gone.has(b))) return;
    const kept = branches.filter((b) => !gone.has(b));
    this.filter = kept.length ? { ...rest, branches: kept } : rest;
    this.post({ type: 'filterSync', filter: this.filter });
    // The next refresh reloads the log.
    this.logKey = '';
  }

  /**
   * A stash entry shows as one row on the commit it was made on: its index and untracked-files
   * commits are left out, wherever a filter or a search finds them, and so are its links to them.
   */
  private foldStashes(commits: Commit[]): Commit[] {
    if (!this.stashParts.size) return commits;
    const out: Commit[] = [];
    for (const c of commits) {
      if (this.stashParts.has(c.hash)) continue;
      if (this.stashByHash.has(c.hash)) c.parents = c.parents.filter((p) => !this.stashParts.has(p));
      out.push(c);
    }
    return out;
  }

  async reloadLog(): Promise<void> {
    this.logKey = this.lastHeadKey;
    this.loaded = 0;
    this.layout = new GraphLayout();
    this.resetting++;
    try {
      await this.loadPage(false);
    } finally {
      this.resetting--;
    }
  }

  async loadPage(append: boolean): Promise<void> {
    const git = this.git;
    if (!append && !this.headHash && !this.refs.some((r) => r.kind !== 'tag') && !this.filter.branches?.length) {
      // A fresh `git init`: nothing to log, and git would only say "bad revision HEAD".
      this.post({ type: 'log', rows: [], append: false, hasMore: false, filtered: false });
      this.post({ type: 'empty', message: 'No commits yet. Make the first commit and it shows up here.' });
      this.post({ type: 'busy', busy: false });
      return;
    }
    const gen = ++this.generation;
    const { pageSize, order } = this.config();
    const filter = this.filter;
    this.post({ type: 'busy', busy: true });
    let commits: Commit[];
    try {
      commits = await git.log(filter, order, this.loaded, pageSize, !!this.headHash);
    } catch (e) {
      this.log.warn(`git log failed: ${e instanceof Error ? e.message : e}`);
      if (gen !== this.generation) return;
      // Bad revision in the branch filter or a bad regex: show nothing rather than break the view.
      this.post({ type: 'log', rows: [], append: false, hasMore: false, filtered: true });
      this.post({ type: 'busy', busy: false });
      if (e instanceof GitError) vscode.window.showWarningMessage(`Git log: ${e.message.split('\n')[0]}`);
      return;
    }
    if (gen !== this.generation) {
      this.log.debug(`log page ${gen} superseded`);
      return;
    }
    this.log.debug(`log page ${gen}: ${commits.length} commits${append ? ' (more)' : ''}`);
    this.hasMore = commits.length === pageSize;
    this.loaded += commits.length;

    if (!append && filter.text && /^[0-9a-f]{4,40}$/i.test(filter.text.trim())) {
      const hash = await git.resolve(filter.text.trim());
      if (hash && !commits.some((c) => c.hash === hash)) {
        const c = await git.commit(hash);
        if (c) commits.unshift(c);
      }
    }
    // After counting: the pages go by what git listed.
    commits = this.foldStashes(commits);

    if (this.isGraphFilter(filter)) {
      if (!append) this.layout = new GraphLayout(new Set());
      for (const c of commits) this.layout.known!.add(c.hash);
    }
    const rows = this.layout.add(commits);
    if (gen !== this.generation) return;
    this.post({
      type: 'log',
      rows,
      append,
      hasMore: this.hasMore,
      filtered: !!(this.isGraphFilter(filter) || filter.paths?.length || filter.branches?.length || filter.lines),
    });
    this.post({ type: 'busy', busy: false });
  }

  // --------------------------------------------------------------- review

  /**
   * Shows commits in the review tab: one commit against its first parent, several as everything
   * from the oldest one's parent to the newest one, including the commits between them.
   */
  async review(hashes: string[], open: ReviewOpener, reply: (msg: ToView) => void, focus = false): Promise<void> {
    if (hashes.length === 0) return;
    const show = open();
    const git = this.git;
    // hashes arrive in log order: newest first.
    const newest = await git.commit(hashes[0]);
    const oldest = hashes.length === 1 ? newest : await git.commit(hashes[hashes.length - 1]);
    if (!newest || !oldest) return;
    const base = oldest.parents[0] ?? '';
    const files = await git.diffFiles(base, newest.hash);
    const title = hashes.length === 1 ? `${shortRef(newest.hash)} ${newest.subject}` : `${hashes.length} commits: ${base ? shortRef(base) : 'start'}..${shortRef(newest.hash)}`;
    if (this.tooManyToShow(files.length, focus, reply)) return;
    await show(title, this.reviewFiles(base, newest.hash, files), focus);
  }

  /**
   * A review that just follows the selection doesn't open thousands of files: VS Code loads every
   * file of the tab at once. Enter (`focus`) opens it whatever its size.
   */
  private tooManyToShow(count: number, focus: boolean, reply: (msg: ToView) => void): boolean {
    if (focus || count <= MAX_FOLLOWED_FILES) return false;
    reply({ type: 'error', message: `${count.toLocaleString()} files changed: press Enter to review them all.` });
    return true;
  }

  /**
   * Shows the files not committed yet in the review tab, as git keeps them: what is not staged (the
   * index to the working tree, untracked files too), then what is (HEAD to the index), its paths
   * marked "(staged)" (see revUri). A file changed in both shows twice, so nothing going into the
   * next commit hides behind an edit. A file in conflict shows once, as HEAD (ours) to the working
   * copy with its markers: the index has no version of it, and git diff lists it more than once,
   * which the changes editor can't show (it hangs on two files with the same versions).
   */
  async reviewLocal(open: ReviewOpener, reply: (msg: ToView) => void, focus = false): Promise<void> {
    const show = open();
    const git = this.git;
    // '' before the first commit: then everything staged counts as added.
    const base = (await git.head()).hash;
    // The conflicts from a status run that fails loudly: none read by mistake would bring the duplicates back.
    const [staged, unstaged, untracked, { conflicts }] = await Promise.all([git.diffStaged(base), git.diffUnstaged(), git.untracked(), git.status('no')]);
    const conflicted = new Set(conflicts.map((c) => c.path));
    // Each git run reads the index on its own: a file whose conflict is undone meanwhile may be in several lists.
    const settled = (f: FileChange) => f.status !== 'U' && !conflicted.has(f.path);
    const inConflict = (
      await Promise.all(
        conflicts.map(async ({ path: p, code }): Promise<FileChange | undefined> => {
          // The status's first letter is HEAD's side: D (deleted by us) or UA (added by them) has no HEAD version.
          const inHead = code[0] !== 'D' && code !== 'UA';
          const inWorktree = await fs.lstat(path.join(git.root, p)).then(
            () => true,
            (e: NodeJS.ErrnoException) => e.code !== 'ENOENT' && e.code !== 'ENOTDIR',
          );
          if (!inHead && !inWorktree) return undefined;
          return { status: !inHead ? 'A' : !inWorktree ? 'D' : 'M', path: p };
        }),
      )
    ).filter((f) => !!f);
    const files = [
      ...this.reviewFiles(base, WORKTREE, inConflict, false, 'unstaged'),
      ...this.reviewFiles(INDEX, WORKTREE, [...unstaged.filter(settled), ...untracked.filter((p) => !conflicted.has(p)).map((p) => ({ status: 'A' as const, path: p }))], false, 'unstaged'),
      ...this.reviewFiles(base, INDEX, staged.filter(settled), true, 'staged'),
    ];
    if (this.tooManyToShow(files.length, focus, reply)) return;
    await show('Uncommitted changes', files, focus, this.root);
  }

  /**
   * The review tab's files. The first URI names each file in the tab: by its working-copy path, or
   * by its version when `byVersion` (the staged block, so a file in both blocks stays two files).
   * VS Code's Open File opens the right side, or the left one for a deleted file.
   */
  private reviewFiles(base: string, target: string, files: FileChange[], byVersion = false, layer?: Layer): ReviewResource[] {
    const root = this.git.root;
    // Only a commit's change can be cherry-picked; the index or the working tree has none.
    const commit = !!base && base !== INDEX && target !== INDEX && target !== WORKTREE;
    return files.map((f) => {
      const left = f.status === 'A' || !base ? undefined : revUri(root, base, f.oldPath ?? f.path, undefined, layer);
      // The old path only for a rename: a copy's source is a different file, with its own change.
      const change = commit ? { base, ...(f.status === 'R' && f.oldPath ? { renamedFrom: f.oldPath } : {}) } : undefined;
      const right = f.status === 'D' ? undefined : revUri(root, target, f.path, change, layer);
      const name = f.status === 'D' || byVersion ? (right ?? left ?? revUri(root, base, f.path, undefined, layer)) : vscode.Uri.file(path.join(root, f.path));
      return [name, left, right];
    });
  }

  /**
   * Cherry-picks one file: its change from `base` to `target`, applied to the working tree with a
   * three-way merge so it still lands when the file has moved on since. The file and its rename
   * come from a URI anyone can make, so git has to confirm them first: that very file (not a
   * folder, not a pattern) changed between the two revisions, renamed from that path if so said.
   */
  async applyFileChange(base: string, target: string, file: string, renamedFrom?: string): Promise<void> {
    const paths = [...(renamedFrom ? [renamedFrom] : []), file];
    const changes = parseNameStatus(
      await this.git.run(['diff', '--name-status', '-z', '-M', '--end-of-options', assertRev(base), assertRev(target), '--', ...paths], { env: LITERAL_PATHS }),
    );
    const change = changes.find((c) => c.path === file && (renamedFrom ? c.status === 'R' && c.oldPath === renamedFrom : c.status !== 'D'));
    if (!change) {
      vscode.window.showInformationMessage(`${shortRef(target)} doesn't change ${path.basename(file)}: nothing to apply.`);
      return;
    }
    // Fixed prefixes and no external diff tool, whatever the user's diff settings are.
    const patch = await this.git.run(
      [
        'diff', '--binary', '-M', '--no-ext-diff', '--no-color', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', '--no-relative',
        '--end-of-options', base, target, '--', ...paths,
      ],
      { env: LITERAL_PATHS },
    );
    this.applying = shortRef(target);
    // --3way needs the file to match the index; with unstaged edits, apply on top of them instead.
    const dirty = await this.git.run(['diff', '--quiet', '--', file], { env: LITERAL_PATHS }).then(() => false, () => true);
    await this.exec(`Apply ${path.basename(file)} from ${shortRef(target)}`, ['apply', ...(dirty ? [] : ['--3way']), '--whitespace=nowarn', '-'], { input: patch });
  }
  /** The commit a per-file cherry-pick came from, while its conflicts are open. */
  private applying?: string;

  /**
   * Replaces the working copy of a file with its version at a revision; what is staged stays.
   * Only a file that revision has: not a folder or a pattern, which would replace many files.
   */
  async restoreFile(ref: string, file: string): Promise<void> {
    const kind = (await this.git.run(['cat-file', '-t', '--end-of-options', `${assertRev(ref)}:${file}`], { allowFail: true })).trim();
    if (kind !== 'blob') {
      vscode.window.showInformationMessage(`${shortRef(ref)} has no file ${file} to restore.`);
      return;
    }
    if (await this.confirm(`Replace local ${file} with the version from ${shortRef(ref)}? What is staged stays as it is.`, 'Replace'))
      await this.exec(`Restore ${file}`, ['restore', `--source=${ref}`, '--worktree', '--', file], { env: LITERAL_PATHS });
  }

  // ---------------------------------------------------- uncommitted files

  /**
   * Stages every change of a file, a deletion included; the working copy stays as it is. A file in
   * conflict with its markers still in it is staged only once the user says so.
   */
  async stageFile(file: string): Promise<void> {
    const state = await this.git.fileState(file);
    if (!state?.unstaged) return nothingTo('stage', file);
    file = state.path;
    if (!(await this.onePath('Stage', file, true))) return;
    if (state.conflicted && (await hasConflictMarkers(path.join(this.root, file))) && !(await this.confirm(`${file} still contains conflict markers. Stage it anyway?`, 'Stage'))) return;
    await this.fileAction(`Stage ${file}`, () => this.git.run(['--literal-pathspecs', 'add', '-A', '--', file]));
  }

  /**
   * Moves a file's staged change back to the working tree, which stays as it is. A staged rename
   * gives its old path back too; a copy leaves its source alone. Before the first commit, the file
   * just leaves the index.
   */
  async unstageFile(file: string): Promise<void> {
    const state = await this.git.fileState(file);
    if (!state?.staged) return nothingTo('unstage', file);
    file = state.path;
    const paths = unstagePaths(state);
    for (const p of paths) if (!(await this.onePath('Unstage', p, false))) return;
    await this.fileAction(`Unstage ${file}`, () => this.git.run(['--literal-pathspecs', 'reset', '--quiet', '--', ...paths]));
  }

  /**
   * Stages every unstaged change, untracked files included. A file in conflict is left alone: its
   * markers are checked one file at a time (stageFile).
   */
  async stageAll(): Promise<void> {
    const { settled, conflicted } = await this.uncommittedFiles();
    const files = settled.filter((f) => f.unstaged).map((f) => f.path);
    if (files.length) await this.fileAction('Stage all changes', () => this.withPaths(['add', '-A'], files));
    else if (!conflicted.length) vscode.window.showInformationMessage('Nothing to stage.');
    skippedConflicts(conflicted);
  }

  /**
   * Moves every staged change back to the working tree, which stays as it is; a staged rename gives
   * its old path back too. A file in conflict is left alone: git reset would end its conflict.
   */
  async unstageAll(): Promise<void> {
    const { settled, conflicted } = await this.uncommittedFiles();
    const files = settled.filter((f) => f.staged).flatMap(unstagePaths);
    if (files.length) await this.fileAction('Unstage all changes', () => this.withPaths(['reset', '--quiet'], files));
    else if (!conflicted.length) vscode.window.showInformationMessage('Nothing to unstage.');
    skippedConflicts(conflicted);
  }

  /** The uncommitted files, those in conflict apart. */
  private async uncommittedFiles(): Promise<{ settled: FileState[]; conflicted: string[] }> {
    const all = [...(await this.git.uncommitted()).values()];
    return { settled: all.filter((f) => !f.conflicted), conflicted: all.filter((f) => f.conflicted).map((f) => f.path) };
  }

  /**
   * Runs a git command on these very paths: several runs for many paths, as a command line has a
   * length limit (about 32K characters on Windows). Not --pathspec-from-file: that needs git 2.25.
   */
  private async withPaths(args: string[], paths: string[]): Promise<void> {
    for (let i = 0; i < paths.length; ) {
      const chunk: string[] = [];
      for (let length = 0; i < paths.length && (!chunk.length || length + paths[i].length < 24000); i++) {
        chunk.push(paths[i]);
        length += paths[i].length + 1;
      }
      await this.git.run(['--literal-pathspecs', ...args, '--', ...chunk]);
    }
  }

  /**
   * Drops a file's unstaged change: the working copy goes back to the staged version, which stays.
   * An untracked file goes to the trash. Nothing happens if the file changed while the user decided:
   * its state, its staged version and its content are compared, right before the change.
   */
  async discardFile(file: string): Promise<void> {
    const state = await this.git.fileState(file);
    if (!state?.unstaged) return nothingTo('discard', file);
    file = state.path;
    if (state.conflicted) {
      vscode.window.showInformationMessage(`${file} is in conflict: resolve it first.`);
      return;
    }
    const before = await this.discardKey(file);
    const keeps = state.staged ? ' The staged change is kept.' : '';
    const confirmed = state.untracked
      ? await this.confirm(`Delete the untracked file ${file}? It is moved to the trash.`, 'Delete File')
      : await this.confirm(`Discard the unstaged changes in ${file}?${keeps} This cannot be undone.`, 'Discard Changes');
    if (!confirmed) return;
    const target = vscode.Uri.file(path.join(this.root, file));
    await this.fileAction(`Discard ${file}`, async () => {
      if ((await this.discardKey(file)) !== before) throw new Error(`${file} changed while the confirmation was open. Nothing was discarded; review it again.`);
      if (state.untracked) return vscode.workspace.fs.delete(target, { useTrash: true });
      await assertRestorable(this.root, file);
      await this.git.run(['--literal-pathspecs', 'checkout', '--', file]);
    });
  }

  /** What a discard depends on: the file's state, its staged version, and what the working copy holds. */
  private async discardKey(file: string): Promise<string> {
    const full = path.join(this.root, file);
    const stat = await fs.lstat(full).catch(() => undefined);
    const content = !stat ? 'missing' : stat.isSymbolicLink() ? `link ${await fs.readlink(full)}` : stat.isFile() ? hashOf(await fs.readFile(full)) : `kind ${stat.mode}`;
    const [state, index] = await Promise.all([this.git.fileState(file), this.git.run(['--literal-pathspecs', 'ls-files', '-s', '--', file])]);
    return JSON.stringify([state, index, content]);
  }

  /**
   * Refuses a file action on a path that now stands for several files: a folder in place of a
   * file, in the working tree, the index or HEAD, which git would take whole. A submodule is one.
   */
  private async onePath(action: string, file: string, worktree: boolean): Promise<boolean> {
    try {
      await this.assertOnePath(file, worktree);
      return true;
    } catch (e) {
      void vscode.window.showErrorMessage(`${action} ${file} failed: ${e instanceof Error ? e.message : e}`);
      return false;
    }
  }

  private async assertOnePath(file: string, worktree: boolean): Promise<void> {
    const git = this.git;
    const [index, head] = await Promise.all([
      git.run(['--literal-pathspecs', 'ls-files', '-s', '-z', '--', file]),
      git.run(['--literal-pathspecs', 'ls-tree', '-r', '-z', '--full-tree', 'HEAD', '--', file], { allowFail: true }),
    ]);
    // Each line ends with its path after a tab: only this very path, in any conflict stage.
    const paths = (out: string) => out.split('\0').filter(Boolean).map((l) => l.slice(l.indexOf('\t') + 1));
    const gitlink = /^160000 /.test(index) || /^160000 /.test(head);
    if ([...paths(index), ...paths(head)].some((p) => p !== file)) throw new Error(`${file} holds several files now; Git Spirit stages one file at a time`);
    if (worktree && !gitlink && (await fs.lstat(path.join(this.root, file)).catch(() => undefined))?.isDirectory()) {
      throw new Error(`${file} is a folder now; Git Spirit stages one file at a time`);
    }
  }

  /** Runs a quick change to one uncommitted file, then shows the files as they are now. */
  private async fileAction(title: string, run: () => Promise<unknown>): Promise<void> {
    if (this.busy) {
      vscode.window.setStatusBarMessage(`Git Spirit: ${this.busy} is still running`, 3000);
      return;
    }
    this.busy = title;
    try {
      await run();
    } catch (e) {
      this.log.error(`${title}: ${e instanceof Error ? e.message : e}`);
      void vscode.window.showErrorMessage(`${title} failed: ${readableGitError(e instanceof Error ? e.message : String(e))}`);
    } finally {
      this.busy = undefined;
      // One recount, and one look at the files after it (not one per step).
      await this.refreshLocal(false).catch((e) => this.fail(e));
      await this.host.filesChanged(this, true);
    }
  }

  // ---------------------------------------------------------------- stash

  /** The stash entry's message, or undefined when the user cancels. `value`: what the box starts with. */
  private askStashMessage(value = ''): Thenable<string | undefined> {
    return vscode.window.showInputBox({ prompt: 'Stash message (optional)', value, placeHolder: 'Left empty, git names it after the last commit' });
  }

  /** Puts changes not committed yet in the stash: all of them, untracked files too, with or without the staged ones staying in place, or only those staged. */
  async stashPush(mode: StashMode): Promise<void> {
    const { staged, unstaged } = await this.git.status('normal');
    const nothing = mode === 'staged' ? !staged : mode === 'keepStaged' ? !unstaged : !staged && !unstaged;
    if (nothing) {
      vscode.window.showInformationMessage(mode === 'staged' ? 'Nothing is staged to stash.' : mode === 'keepStaged' ? 'Nothing unstaged to stash.' : 'Nothing to stash: every file is committed.');
      return;
    }
    const message = (await this.askStashMessage())?.trim();
    if (message === undefined) return;
    const how = { all: ['--include-untracked'], keepStaged: ['--keep-index', '--include-untracked'], staged: ['--staged'] }[mode];
    const title = { all: 'Stash changes', keepStaged: 'Stash changes, keeping staged', staged: 'Stash staged changes' }[mode];
    await this.exec(title, ['stash', 'push', ...how, ...(message ? ['-m', message] : [])]);
    // Even a failed stash may have taken some files out.
    await this.host.filesChanged(this, true);
  }

  /**
   * Puts every uncommitted change of one file in the stash, staged or not; an untracked file too.
   * Checked right before git runs, as the file may change while the message is asked for.
   */
  async stashFile(file: string): Promise<void> {
    try {
      file = await this.stashablePath(file);
    } catch (e) {
      vscode.window.showInformationMessage(e instanceof Error ? e.message : String(e));
      return;
    }
    const message = (await this.askStashMessage(file))?.trim();
    if (message === undefined) return;
    await this.fileAction(`Stash ${file}`, async () => {
      if ((await this.stashablePath(file)) !== file) throw new Error(`${file} changed while the message was asked for. Nothing was stashed; try again.`);
      await this.git.run(['--literal-pathspecs', 'stash', 'push', '--include-untracked', ...(message ? ['-m', message] : []), '--', file]);
    });
    // The new entry in the branch list, without waiting for the file watcher.
    await this.loadState().catch((e) => this.fail(e));
  }

  /**
   * The path a stash of one file acts on; throws, saying why, when git would get it wrong. git
   * builds a path-limited stash from the whole index, so any other staged file would go into the
   * entry too. And it takes a stashed path out with `git add`, which fails on a path gone from the
   * index and the working tree (a staged deletion, a rename's old path) after the entry is made.
   */
  private async stashablePath(file: string): Promise<string> {
    const all = await this.git.uncommitted();
    const state = all.get(file) ?? [...all.values()].find((s) => s.staged === 'R' && s.stagedFrom === file);
    if (!state) throw new Error(`${file} has no changes to stash.`);
    if (state.conflicted) throw new Error(`${state.path} is in conflict: resolve it first.`);
    if (state.staged === 'D' || state.staged === 'R') {
      throw new Error(`${state.path} has a staged ${state.staged === 'D' ? 'deletion' : 'rename'}, which git can't stash on its own. Unstage it first, or stash every change from the log.`);
    }
    const others = [...all.values()].filter((s) => s.path !== state.path && s.staged).map((s) => s.path);
    if (others.length) {
      throw new Error(`Other files are staged (${others.slice(0, 3).join(', ')}${others.length > 3 ? '…' : ''}): git would stash their staged changes too. Unstage them first, or stash every change from the log.`);
    }
    await this.assertOnePath(state.path, true);
    return state.path;
  }

  /**
   * The name of the stash entry whose commit is `hash`, at its place now: entries shift as others
   * are pushed or dropped. Of several entries of that commit, the one at `index`, else the first:
   * they hold the same changes. Undefined, after saying so, when it is gone.
   */
  private async stashRef(hash: string, index?: number): Promise<{ ref: string; stash: Stash } | undefined> {
    const same = (await this.git.stashes()).filter((s) => s.hash === hash);
    const stash = same.find((s) => s.index === index) ?? same[0];
    if (stash) return { ref: `stash@{${stash.index}}`, stash };
    vscode.window.showInformationMessage('That stash entry is gone. The list shows the stash as it is now.');
    // The log too, when it showed that entry.
    await this.refreshIfChanged();
    return undefined;
  }

  /**
   * Applies and makes branches by the entry's commit, which can't shift; git drops an entry only
   * by its place, so pop and branch drop it in a step of their own, once applied, at its place then.
   */
  private async stashAction(action: StashAction, hash: string, index: number | undefined, review: ReviewOpener, focus = false): Promise<void> {
    // Reserved before running git, so a review asked for later wins.
    const show = action === 'review' ? review() : undefined;
    // Only an entry git lists: the hash comes from the webview.
    const found = await this.stashRef(hash, index);
    if (!found) return;
    const { ref, stash } = found;
    switch (action) {
      case 'review':
        return this.reviewStash(ref, stash, show!, focus);
      case 'apply':
      case 'pop': {
        const applied = await this.exec(`${action === 'pop' ? 'Pop' : 'Apply'} ${ref}`, ['stash', 'apply', stash.hash], { refreshLog: action === 'apply' });
        // A conflict keeps the entry, as git's own pop does.
        if (action === 'pop') await this.dropApplied(applied, stash);
        // The files changed, even when the entry stopped on a conflict.
        await this.host.filesChanged(this, true);
        return;
      }
      case 'drop': {
        if (!(await this.confirm(`Drop ${ref}?`, 'Drop', `${stash.message}\n\nIts changes are lost.`))) return;
        // Looked up again: the entry may have moved while the confirmation was open.
        const now = await this.stashRef(hash, stash.index);
        if (now) await this.exec(`Drop ${now.ref}`, ['stash', 'drop', now.ref]);
        return;
      }
      case 'branch': {
        const name = await this.askName(`New branch from ${ref}: made where the stash was, with its changes applied and the entry dropped`);
        if (!name) return;
        // By its commit, git applies it without dropping it.
        const made = await this.exec(`Branch ${name} from ${ref}`, ['stash', 'branch', name, stash.hash], { refreshLog: false });
        await this.dropApplied(made, stash);
        await this.host.filesChanged(this, true);
        return;
      }
    }
  }

  /** Drops `stash` at its place now, once its changes are `applied`; reloads either way. */
  private async dropApplied(applied: boolean, stash: Stash): Promise<void> {
    const now = applied && (await this.stashRef(stash.hash, stash.index));
    if (now) await this.exec(`Drop ${now.ref}`, ['stash', 'drop', now.ref]);
    else await this.reload().catch((e) => this.fail(e));
  }

  /**
   * Shows a stash entry in the review tab: its tracked files against the commit it was made on
   * (what was staged and what was not, together), then its untracked files, when it kept some.
   */
  private async reviewStash(ref: string, stash: Stash, show: ReturnType<ReviewOpener>, focus: boolean): Promise<void> {
    const [base, , untrackedCommit] = stash.parents;
    const [tracked, untracked] = await Promise.all([this.git.diffFiles(base, stash.hash), untrackedCommit ? this.git.treeFiles(untrackedCommit) : Promise.resolve([])]);
    await show(`${ref}: ${stash.message}`, [...this.reviewFiles(base, stash.hash, tracked), ...(untrackedCommit ? this.reviewFiles('', untrackedCommit, untracked) : [])], focus);
  }

  /** A stash entry's row counts its untracked files too, as its review shows them. */
  private async countStashUntracked(counts: Record<string, number>): Promise<void> {
    await mapLimit(Object.keys(counts), GIT_PARALLEL, async (hash) => {
      const untracked = this.stashByHash.get(hash)?.parents[2];
      if (untracked) counts[hash] += (await this.git.treeFiles(untracked).catch(() => [])).length;
    });
  }

  // -------------------------------------------------------------- actions

  private async exec(title: string, args: string[], opts: { refreshLog?: boolean; env?: Record<string, string>; input?: string } = {}): Promise<boolean> {
    const git = this.git;
    // One command at a time per repository: a double-click on Push must not push twice.
    if (this.busy) {
      vscode.window.setStatusBarMessage(`Git Spirit: ${this.busy} is still running`, 3000);
      return false;
    }
    this.busy = title;
    this.log.debug(`${title}: started`);
    // Network commands can hang on a remote that never answers: let the user cancel them too.
    const network = ['fetch', 'pull', 'push'].includes(args[0]);
    const env = network ? networkEnv(opts.env) : opts.env;
    try {
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: network }, (_p, token) => {
        const abort = new AbortController();
        token?.onCancellationRequested(() => abort.abort());
        return git.run(args, { env, input: opts.input, signal: abort.signal });
      });
      return true;
    } catch (e) {
      if (e instanceof Error && e.name === 'AbortError') {
        vscode.window.setStatusBarMessage(`Git Spirit: ${title} cancelled`, 3000);
        return false;
      }
      const msg = readableGitError(e instanceof Error ? e.message : String(e));
      this.log.error(`${title}: ${e instanceof Error ? e.message : e}`);
      const { branch } = await git.head();
      const op = await git.operation(branch);
      if (op?.conflicts.length) {
        vscode.window.showWarningMessage(`${title} stopped: ${op.conflicts.length} conflict${op.conflicts.length === 1 ? '' : 's'} to resolve. They are listed at the top of the Git log.`);
        vscode.commands.executeCommand('git-spirit.openEditor', this.root);
      } else if (/is now empty|nothing to commit/.test(msg) && op && op.kind !== 'conflicts') {
        // The change is already there: the only way on is to skip it.
        const skip = await vscode.window.showWarningMessage(`${title}: this commit changes nothing here, it is already applied.`, 'Skip It', 'Abort');
        if (skip) {
          this.busy = undefined;
          await this.exec(`${skip === 'Skip It' ? 'Skip' : 'Abort'} ${op.kind}`, [op.kind as string, skip === 'Skip It' ? '--skip' : '--abort'], { env: { GIT_EDITOR: 'true' } });
        }
      } else {
        void vscode.window.showErrorMessage(`${title} failed: ${msg}`, 'Show Log').then((b) => b && this.log.show());
      }
      return false;
    } finally {
      this.busy = undefined;
      if (opts.refreshLog !== false) await this.reload().catch((e) => this.fail(e));
    }
  }

  /**
   * Switches to `target`; true once it is checked out with nothing left to sort out (not when
   * cancelled, failed, or switched with the user's changes clashing). The trailing `--` keeps git
   * from taking a name for a path when no such branch is left (it would restore the files there).
   */
  private async checkout(target: string, extra: string[] = []): Promise<boolean> {
    const git = this.git;
    if (this.busy) {
      vscode.window.setStatusBarMessage(`Git Spirit: ${this.busy} is still running`, 3000);
      return false;
    }
    try {
      this.busy = `Checkout ${target}`;
      try {
        await git.run(['checkout', ...extra, target, '--']);
      } finally {
        this.busy = undefined;
      }
      return true;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/would be overwritten|commit your changes or stash/i.test(msg)) {
        const pick = await vscode.window.showWarningMessage(
          'Your local changes would be overwritten by checkout.',
          { modal: true, detail: msg },
          'Smart Checkout',
          'Force Checkout',
        );
        if (pick === 'Smart Checkout') {
          if (!(await this.exec('Smart checkout', ['stash', 'push', '--include-untracked', '-m', `git-spirit smart checkout to ${target}`], { refreshLog: false }))) return false;
          const ok = await this.exec(`Checkout ${target}`, ['checkout', ...extra, target, '--'], { refreshLog: false });
          if (!ok) {
            // Don't leave the user's work in the stash because the switch failed.
            await git.run(['stash', 'pop'], { allowFail: true });
            return false;
          }
          try {
            await git.run(['stash', 'pop']);
          } catch {
            vscode.window.showWarningMessage(
              `Switched to ${target}, but your changes clash with it. The clashing files are listed at the top of the Git log; your changes also stay in the stash until you drop it.`,
            );
            return false;
          }
          return true;
        }
        // The finally below refreshes once, after the checkout.
        if (pick === 'Force Checkout') return await this.exec(`Checkout ${target}`, ['checkout', '-f', ...extra, target, '--'], { refreshLog: false });
        return false;
      }
      vscode.window.showErrorMessage(`Checkout failed: ${msg}`);
      return false;
    } finally {
      await this.reload();
    }
  }

  private async askName(prompt: string, value = ''): Promise<string | undefined> {
    const name = await vscode.window.showInputBox({
      prompt,
      value,
      validateInput: async (v) => (!v.trim() ? 'Required' : (await this.git.isValidBranchName(v.trim())) ? undefined : 'Not a valid branch or tag name'),
    });
    return name?.trim();
  }

  private async confirm(message: string, action: string, detail?: string): Promise<boolean> {
    return (await vscode.window.showWarningMessage(message, { modal: true, detail }, action)) === action;
  }

  private terminal(cmd: string): void {
    const t = vscode.window.createTerminal({ name: 'Git Spirit', cwd: this.git.root });
    t.show();
    t.sendText(cmd);
  }

  private async commitAction(action: string, hashes: string[], viewColumn: vscode.ViewColumn, review: ReviewOpener, expected?: string): Promise<void> {
    const git = this.git;
    const h = hashes[0];
    const short = h.slice(0, 8);
    switch (action) {
      case 'copyHash':
        await vscode.env.clipboard.writeText(hashes.join(' '));
        vscode.window.setStatusBarMessage(`Copied ${hashes.length > 1 ? hashes.length + ' hashes' : short}`, 2000);
        return;
      case 'copySubject': {
        const out = await git.run(['show', '-s', '--format=%B', ...hashes]);
        await vscode.env.clipboard.writeText(out.trim());
        return;
      }
      case 'checkout':
        await this.checkout(h, ['--detach']);
        return;
      case 'newBranch': {
        const name = await this.askName(`New branch from ${short}`);
        if (name) await this.checkout(h, ['-b', name]);
        return;
      }
      case 'newTag': {
        const name = await this.askName(`New tag on ${short}`);
        if (name) await this.exec(`Tag ${name}`, ['tag', name, h]);
        return;
      }
      case 'cherryPick':
      case 'cherryPickX':
        // log order is newest first; apply oldest first. -x records where each came from.
        await this.exec(`Cherry-pick ${hashes.length === 1 ? short : hashes.length + ' commits'}`, ['cherry-pick', ...(action === 'cherryPickX' ? ['-x'] : []), ...(await this.mainline(hashes)), ...[...hashes].reverse()]);
        return;
      case 'revert':
        await this.exec(`Revert ${hashes.length === 1 ? short : hashes.length + ' commits'}`, ['revert', '--no-edit', ...(await this.mainline(hashes)), ...hashes]);
        return;
      case 'reset': {
        const mode = await vscode.window.showQuickPick(
          [
            { label: 'Soft', mode: '--soft', detail: 'Files and index stay as they are; the reset commits become staged changes.' },
            { label: 'Mixed', mode: '--mixed', detail: 'Files stay as they are; the index is reset.' },
            { label: 'Hard', mode: '--hard', detail: 'Files and index are reset. Uncommitted changes are lost.' },
            { label: 'Keep', mode: '--keep', detail: 'Like hard, but aborts if local changes would be lost.' },
          ],
          { title: `Reset current branch to ${short}` },
        );
        if (!mode) return;
        if (mode.mode === '--hard' && !(await this.confirm(`Hard reset to ${short}?`, 'Reset', 'Uncommitted changes will be lost.'))) return;
        await this.exec(`Reset ${mode.label.toLowerCase()} to ${short}`, ['reset', mode.mode, h]);
        return;
      }
      case 'rebaseOnto': {
        // The current branch's own commits since it left this one go on top of it.
        const { branch } = await git.head();
        if (!branch) {
          vscode.window.showInformationMessage('HEAD is detached: switch to the branch to rebase first.');
          return;
        }
        // Only the branch the menu named: HEAD may have moved to another one since.
        if (branch !== expected) {
          vscode.window.showInformationMessage(`The current branch is now ${branch}. Open the menu again.`);
          return;
        }
        await this.exec(`Rebase ${branch} onto ${short}`, ['rebase', h]);
        return;
      }
      case 'undoCommit':
        await this.exec('Undo commit', ['reset', '--soft', 'HEAD~1']);
        return;
      case 'interactiveRebase': {
        const d = await git.commit(h);
        if (!d || !/^[0-9a-f]{40}$/.test(d.hash)) return;
        // ~1 rather than ^: ^ is an escape in cmd.exe and a glob in zsh.
        const gitPath = this.config().gitPath;
        if (/["`$]/.test(gitPath)) return;
        // PowerShell runs a quoted path only behind the call operator.
        const bin = gitPath === 'git' ? 'git' : `${/pwsh|powershell/i.test(vscode.env.shell) ? '& ' : ''}"${gitPath}"`;
        this.terminal(d.parents.length ? `${bin} rebase -i ${d.hash}~1` : `${bin} rebase -i --root`);
        return;
      }
      case 'compareWithLocal': {
        const show = review(); // a review of the selection still in flight must not replace this
        const files = await git.diffFiles(h, '');
        await show(`${short} ↔ Local`, this.reviewFiles(h, WORKTREE, files));
        return;
      }
      case 'newWorktree':
        return this.newWorktree(h, short, false);
      case 'createPatch': {
        // Oldest first, a few git runs at a time: Ctrl+A can select thousands of commits.
        const parts = await mapLimit([...hashes].reverse(), GIT_PARALLEL, (x) => git.run(['format-patch', '--stdout', '-1', '--end-of-options', assertRev(x)]));
        const out = parts.join('');
        const doc = await vscode.workspace.openTextDocument({ content: out, language: 'diff' });
        await vscode.window.showTextDocument(doc, { viewColumn });
        return;
      }
      case 'browse': {
        const url = await this.remoteCommitUrl(h);
        if (url) await openWebPage(url);
        else vscode.window.showInformationMessage('No supported remote URL for this repository.');
        return;
      }
    }
  }

  /** Merges can only be cherry-picked or reverted relative to a parent: use the first (the branch merged into). */
  /** `-m 1` when any of the commits is a merge: cherry-pick and revert need a mainline then. One git run for them all. */
  private async mainline(hashes: string[]): Promise<string[]> {
    const listed = await this.git.run(['rev-list', '--no-walk=unsorted', '--parents', '--stdin'], { input: hashes.map(assertRev).join('\n') + '\n' });
    return listed.split('\n').some((l) => l.trim().split(' ').length > 2) ? ['-m', '1'] : [];
  }

  private async remoteCommitUrl(hash: string): Promise<string | undefined> {
    const remote = await this.git.defaultRemote();
    const url = remote && (await this.git.remoteWebUrl(remote));
    if (!url) return undefined;
    const host = webHost(url);
    if (host === 'gitlab') return `${url}/-/commit/${hash}`;
    if (host === 'bitbucket') return `${url}/commits/${hash}`;
    return `${url}/commit/${hash}`;
  }

  private async worktreeAction(action: 'open' | 'openHere' | 'remove' | 'lock' | 'unlock' | 'prune', wtPath: string): Promise<void> {
    if (action === 'prune') {
      await this.exec('Prune worktrees', ['worktree', 'prune']);
      return;
    }
    // Only paths git itself listed: the message comes from the webview.
    const wt = (await this.git.worktrees()).find((w) => w.path === wtPath);
    if (!wt) return;
    switch (action) {
      case 'open':
      case 'openHere':
        await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(wt.path), { forceNewWindow: action === 'open' });
        return;
      case 'lock':
        await this.exec(`Lock ${path.basename(wt.path)}`, ['worktree', 'lock', '--end-of-options', wt.path]);
        return;
      case 'unlock':
        await this.exec(`Unlock ${path.basename(wt.path)}`, ['worktree', 'unlock', '--end-of-options', wt.path]);
        return;
      case 'remove': {
        if (wt.main || wt.current) return;
        if (!(await this.confirm(`Remove the worktree at ${wt.path}?`, 'Remove', 'Its folder will be deleted. The branch is kept.'))) return;
        try {
          await this.git.run(['worktree', 'remove', '--end-of-options', wt.path]);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          const dirty = /contains modified or untracked files|is dirty/.test(msg);
          if (dirty && (await this.confirm(`${path.basename(wt.path)} has uncommitted changes. Remove it anyway?`, 'Remove Anyway', 'Those changes are lost.'))) {
            await this.exec(`Remove ${path.basename(wt.path)}`, ['worktree', 'remove', '--force', '--end-of-options', wt.path]);
          } else if (!dirty) vscode.window.showErrorMessage(`Remove worktree failed: ${msg}`);
        }
        await this.reload();
        return;
      }
    }
  }

  /** Checks out a branch (or a new one from a commit) in a new folder next to this repository. */
  private async newWorktree(ref: string, label: string, isBranch: boolean, branchName?: string): Promise<void> {
    const parent = path.dirname(this.root);
    const suggested = path.join(parent, `${this.name}-${(branchName ?? label).replace(/[\\/]/g, '-')}`);
    const where = await vscode.window.showInputBox({ prompt: `Folder for a worktree of ${label}`, value: suggested, valueSelection: [parent.length + 1, suggested.length] });
    if (!where) return;
    const target = path.resolve(this.root, where);
    // git would create the branch first and only then refuse the folder.
    const used = await fs.readdir(target).then((f) => f.length > 0, () => false);
    if (used) {
      vscode.window.showWarningMessage(`${target} already exists and is not empty. Pick another folder.`);
      return;
    }
    let args: string[];
    if (isBranch) {
      args = ['worktree', 'add', '--end-of-options', target, ref];
    } else {
      // For a remote branch, the local branch is named after it (origin/x → x), unless that's taken.
      const free = branchName && !this.refs.some((r) => r.kind === 'local' && r.name === branchName);
      const name = await this.askName(`New branch for the worktree at ${path.basename(target)}`, free ? branchName : path.basename(target));
      if (!name) return;
      args = ['worktree', 'add', '-b', name, '--end-of-options', target, ref];
    }
    if (!(await this.exec(`Create worktree ${path.basename(target)}`, args))) return;
    const pick = await vscode.window.showInformationMessage(`Worktree created at ${target}.`, 'Open in New Window', 'Open Here');
    if (pick) await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(target), { forceNewWindow: pick === 'Open in New Window' });
  }

  /**
   * This repository's part of Fetch All, which shows one progress and one summary for all of
   * them: no notification of its own. Skips a repository with no remote, or one that runs another
   * command. Throws git's error.
   */
  async fetchForAll(signal: AbortSignal): Promise<'fetched' | 'busy' | 'noRemote'> {
    if (this.busy) return 'busy';
    this.busy = 'Fetch';
    let ran = false;
    try {
      if (!(await this.git.defaultRemote())) return 'noRemote';
      ran = true;
      await this.git.run(['fetch', '--all', '--prune'], { env: networkEnv(), signal });
      return 'fetched';
    } finally {
      this.busy = undefined;
      // Even a failed fetch may have brought some remotes up to date. The log only for a view that
      // shows it, and only if refs moved; a repository nobody looks at needs its summary only.
      if (ran) await (this.anyVisible() ? this.refreshIfChanged() : this.loadState()).catch((e) => this.fail(e));
    }
  }

  private async needRemote(): Promise<string | undefined> {
    const r = await this.git.defaultRemote();
    if (!r) vscode.window.showInformationMessage(`${this.name} has no remote. Add one with git remote add.`);
    return r;
  }

  private findRef(full: string): Ref | undefined {
    return this.refs.find((r) => r.full === full);
  }

  /**
   * Splits a remote branch's short name (origin/feature/x) into its remote, one of those configured
   * (the longest that fits, as a remote's name may hold '/'), and its branch on that remote.
   */
  private async remoteBranch(name: string): Promise<{ remote: string; branch: string } | undefined> {
    const remote = (await this.git.remotes()).filter((r) => name.startsWith(r + '/')).sort((a, b) => b.length - a.length)[0];
    if (!remote || remote.startsWith('-')) {
      vscode.window.showInformationMessage(`${name} is not a branch of a configured remote.`);
      return undefined;
    }
    return { remote, branch: name.slice(remote.length + 1) };
  }

  /**
   * The branch a pull request from `srcFull` (refs/remotes/<remote>/…) most likely goes into, on
   * `remote`: git does not record where a branch started, so it is the remote's branch with the
   * fewest of the source's commits missing. Branches that hold all of them, or share no history
   * with it, are not candidates; ties go to the remote's default branch, then to the one with fewer
   * commits of its own. None when nothing fits: the website picks its default branch then.
   */
  private async guessPrBase(remote: string, srcFull: string): Promise<string | undefined> {
    const git = this.git;
    const prefix = `refs/remotes/${remote}/`;
    // Read now, not from the last refresh: a fetch may have pruned some. Not those of a remote
    // whose name extends this one's (origin/team under origin).
    const others = (await git.remotes()).filter((r) => r.startsWith(`${remote}/`)).map((r) => `refs/remotes/${r}/`);
    const candidates = (await git.run(['for-each-ref', '--format=%(refname)', prefix]))
      .split('\n')
      .filter((full) => full && full !== srcFull && full !== `${prefix}HEAD` && !others.some((o) => full.startsWith(o)));
    if (!candidates.length) return undefined;
    const defaultBranch = (await git.run(['symbolic-ref', '-q', `${prefix}HEAD`], { allowFail: true })).trim();
    // One rev-list per branch: for-each-ref's ahead-behind needs git 2.41, Git Spirit supports 2.24.
    // A branch that went away meanwhile counts nothing and drops out.
    const counted = await mapLimit(candidates, GIT_PARALLEL, async (full) => {
      const [own, missing] = (await git.run(['rev-list', '--count', '--left-right', `${full}...${srcFull}`], { allowFail: true })).trim().split(/\s+/).map(Number);
      return { full, own, missing };
    });
    const ranked = counted
      .filter((c) => c.missing > 0)
      .sort((a, b) => a.missing - b.missing || Number(b.full === defaultBranch) - Number(a.full === defaultBranch) || a.own - b.own);
    // Without a common commit (an orphan branch such as gh-pages) it can't be where the source started.
    for (const c of ranked) {
      if ((await git.run(['merge-base', c.full, srcFull], { allowFail: true })).trim()) return c.full.slice(prefix.length);
    }
    return undefined;
  }

  /**
   * The branch on `remote` of the current branch, which the menu named `expected`, for a pull
   * request into it from `src`; undefined, after saying why, when there is none.
   */
  private async currentBranchOn(remote: string, src: string, expected: string | undefined): Promise<string | undefined> {
    // Read now: HEAD may have moved since the menu showed its name.
    const head = await this.headRef();
    const name = head.slice('refs/heads/'.length);
    if (!head || name !== expected) {
      vscode.window.showInformationMessage(`${head ? `The current branch is now ${name}` : 'HEAD is detached now'}. Open the menu again.`);
      return undefined;
    }
    // A ref name has no spaces.
    const [upstream, track] = (await this.git.run(['for-each-ref', '--format=%(upstream:short) %(upstream:track)', head])).trim().split(' ');
    const up = upstream?.startsWith(`${remote}/`) && !track?.includes('gone') ? await this.remoteBranch(upstream) : undefined;
    if (!up || up.remote !== remote) {
      vscode.window.showInformationMessage(`${name} has no branch on ${remote}. Push it first.`);
      return undefined;
    }
    if (up.branch === src) {
      vscode.window.showInformationMessage(`${name} is that branch on ${remote}: a pull request needs two branches.`);
      return undefined;
    }
    return up.branch;
  }

  /** The current branch's full name (refs/heads/…), '' when HEAD is detached. Not --short: a tag of the same name would make it heads/…. */
  private async headRef(): Promise<string> {
    return (await this.git.run(['symbolic-ref', '-q', 'HEAD'], { allowFail: true })).trim();
  }

  private upstreamGone(ref: Ref): void {
    vscode.window.showInformationMessage(`${ref.name}'s upstream ${ref.upstream} was deleted on the remote. Push to recreate it, or delete the local branch.`);
  }

  private async refAction(action: string, full: string, reply: (msg: ToView) => void, review: ReviewOpener, into?: string): Promise<void> {
    const git = this.git;
    // The ref may have been created outside the view since the last refresh.
    if (!this.findRef(full) && full !== 'HEAD') this.refs = await git.refs();
    const ref = this.findRef(full) ?? (full === 'HEAD' ? { name: 'HEAD', full: 'HEAD', kind: 'head' as const, hash: '' } : undefined);
    if (!ref) return;
    const name = ref.name;
    const { branch } = await git.head();
    switch (action) {
      case 'checkout': {
        if (ref.kind === 'remote') {
          // The local branch is named as the branch on its remote (a remote's own name may hold '/').
          const rb = await this.remoteBranch(name);
          if (!rb) return;
          const existing = this.refs.find((r) => r.kind === 'local' && r.name === rb.branch);
          // A local branch of that name that tracks something else has its own history: ask first.
          if (existing && existing.upstream !== name && !(await this.confirm(`A local branch ${rb.branch} already exists and does not track ${name}. Switch to it?`, `Switch to ${rb.branch}`))) return;
          if (existing) await this.checkout(rb.branch);
          else await this.checkout(name, ['-b', rb.branch, '--track']);
          return;
        }
        // A tag comes from a remote and could be named like an option: its full name can't be.
        await this.checkout(ref.kind === 'tag' ? ref.full : name, ref.kind === 'tag' ? ['--detach'] : []);
        return;
      }
      case 'checkoutUpdate': {
        // A local branch behind its upstream: switch to it, then bring it up to date.
        if (ref.kind !== 'local') return;
        if ((await this.checkout(name)) && (await this.headRef()) === ref.full) await this.exec(`Update ${name}`, ['pull', '--no-rebase', '--ff-only']);
        return;
      }
      case 'newBranch': {
        const base = ref.kind === 'remote' ? name.slice(name.indexOf('/') + 1) : '';
        const nb = await this.askName(`New branch from ${name}`, base ? `${base}-copy` : '');
        if (nb) await this.checkout(ref.kind === 'tag' ? ref.full : name, ['-b', nb]);
        return;
      }
      // The full ref name: a tag and a branch can share a short name, and a short name could read as an option.
      case 'merge':
        await this.exec(`Merge ${name} into ${branch || 'HEAD'}`, ['merge', '--no-edit', ref.full]);
        return;
      case 'rebase':
        await this.exec(`Rebase ${branch || 'HEAD'} onto ${name}`, ['rebase', ref.full]);
        return;
      case 'checkoutRebase':
        if (await this.exec(`Checkout ${name}`, ['checkout', name, '--'], { refreshLog: false }))
          await this.exec(`Rebase ${name} onto ${branch}`, ['rebase', branch]);
        else await this.reload();
        return;
      case 'mergeSquash': {
        if ((await git.run(['rev-list', '--count', `HEAD..${ref.full}`])).trim() === '0') {
          vscode.window.showInformationMessage(`${name} is already in ${branch || 'HEAD'}: nothing to squash.`);
          return;
        }
        // --ff: merge.ff=false in the config would mean --no-ff, which git refuses with --squash.
        if (await this.exec(`Squash ${name} into ${branch || 'HEAD'}`, ['merge', '--squash', '--ff', ref.full]))
          vscode.window.showInformationMessage(`${name}'s changes are staged as one change. Commit them to finish the squash merge.`);
        return;
      }
      case 'mergeNoFf':
        await this.exec(`Merge ${name} into ${branch || 'HEAD'}`, ['merge', '--no-ff', '--no-edit', ref.full]);
        return;
      case 'pullMerge':
      case 'pullRebase': {
        const mode = action === 'pullRebase' ? '--rebase' : '--no-rebase';
        if (ref.kind === 'local') {
          // The current branch from its upstream, as git has it configured.
          if ((await this.headRef()) !== ref.full) {
            vscode.window.showInformationMessage(`${name} is not the current branch any more.`);
            return;
          }
          if (ref.gone) return this.upstreamGone(ref);
          await this.exec(`Pull ${name}`, ['pull', mode]);
          return;
        }
        // A remote branch into the current one.
        const rb = await this.remoteBranch(name);
        if (rb) await this.exec(`Pull ${name}`, ['pull', mode, rb.remote, `refs/heads/${rb.branch}`]);
        return;
      }
      case 'fetchBranch': {
        const rb = await this.remoteBranch(name);
        if (rb) await this.exec(`Fetch ${name}`, ['fetch', rb.remote, `+refs/heads/${rb.branch}:${ref.full}`]);
        return;
      }
      case 'copyName':
        await vscode.env.clipboard.writeText(name);
        vscode.window.setStatusBarMessage(`Copied ${name}`, 2000);
        return;
      case 'browse':
      case 'createPR':
      case 'createPRInto': {
        // The branch on its remote: a remote branch itself, or a local branch's upstream.
        if (ref.gone) return this.upstreamGone(ref);
        const src = ref.kind === 'remote' ? name : ref.kind === 'local' ? ref.upstream : undefined;
        if (!src) {
          vscode.window.showInformationMessage(`${name} has no upstream yet. Push it first.`);
          return;
        }
        const rb = await this.remoteBranch(src);
        const web = rb && (await this.git.remoteWebUrl(rb.remote));
        if (!rb || !web) {
          vscode.window.showInformationMessage(`No supported web address for ${src}.`);
          return;
        }
        if (action === 'browse') return openWebPage(branchWebUrl(web, rb.branch, false));
        const base = action === 'createPRInto' ? await this.currentBranchOn(rb.remote, rb.branch, into) : await this.guessPrBase(rb.remote, `refs/remotes/${src}`);
        // Into the current branch, and it has no branch on that remote: say so, open nothing.
        if (action === 'createPRInto' && !base) return;
        await openWebPage(branchWebUrl(web, rb.branch, true, base));
        return;
      }
      case 'update': {
        if (ref.gone) return this.upstreamGone(ref);
        if (ref.current) {
          // Still the current branch? It may have been switched outside VS Code since the last refresh.
          if ((await this.headRef()) !== ref.full) {
            vscode.window.showInformationMessage(`${name} is not the current branch any more.`);
            return;
          }
          // --no-rebase: with pull.rebase set, some git versions would rebase despite --ff-only.
          await this.exec(`Update ${name}`, ['pull', '--no-rebase', '--ff-only']);
        } else if (ref.upstream) {
          const rb = await this.remoteBranch(ref.upstream);
          if (rb) await this.exec(`Update ${name}`, ['fetch', rb.remote, `refs/heads/${rb.branch}:${ref.full}`]);
        }
        return;
      }
      case 'push':
      case 'forcePush': {
        const force = action === 'forcePush';
        if (force && !(await this.confirm(`Force push ${name}?`, 'Force Push', 'Uses --force-with-lease.'))) return;
        const flags = force ? ['--force-with-lease'] : [];
        const rb = ref.upstream ? await this.remoteBranch(ref.upstream) : undefined;
        if (ref.upstream && !rb) {
          vscode.window.showInformationMessage(`${name} tracks ${ref.upstream}, which is not a remote branch: nothing to push to.`);
        } else if (rb) {
          await this.exec(`${force ? 'Force push' : 'Push'} ${name}`, ['push', ...flags, rb.remote, `${ref.full}:refs/heads/${rb.branch}`]);
        } else {
          const remote = await this.needRemote();
          if (remote) await this.exec(`${force ? 'Force push' : 'Push'} ${name}`, ['push', ...flags, '-u', remote, ref.full]);
        }
        return;
      }
      case 'rename': {
        const nn = await this.askName(`Rename ${name}`, name);
        if (nn && nn !== name) await this.exec(`Rename ${name}`, ['branch', '-m', name, nn]);
        return;
      }
      case 'delete': {
        if (ref.kind === 'local') {
          if (!(await this.confirm(`Delete branch ${name}?`, 'Delete'))) return;
          try {
            await git.run(['branch', '-d', name]);
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            if (/not fully merged/.test(msg) && (await this.confirm(`${name} is not fully merged. Delete anyway?`, 'Force Delete'))) {
              await this.exec(`Delete ${name}`, ['branch', '-D', name]);
              return;
            }
            if (!/not fully merged/.test(msg)) vscode.window.showErrorMessage(msg);
          }
          await this.reload();
        } else if (ref.kind === 'remote') {
          if (!(await this.confirm(`Delete remote branch ${name}?`, 'Delete', 'This pushes the deletion to the remote.'))) return;
          const rb = await this.remoteBranch(name);
          if (rb) await this.exec(`Delete ${name}`, ['push', rb.remote, '--delete', `refs/heads/${rb.branch}`]);
        } else if (ref.kind === 'tag') {
          if (!(await this.confirm(`Delete tag ${name}?`, 'Delete'))) return;
          await this.exec(`Delete tag ${name}`, ['tag', '-d', '--', name]);
        }
        return;
      }
      case 'newWorktree': {
        // A remote branch gets a local tracking branch in the new worktree.
        if (ref.kind === 'remote') return this.newWorktree(ref.full, name, false, name.slice(name.indexOf('/') + 1));
        const checkedOut = this.worktreeList.find((w) => w.branch === name);
        if (checkedOut) {
          vscode.window.showInformationMessage(`${name} is already checked out in ${checkedOut.path}.`);
          return;
        }
        return this.newWorktree(name, name, ref.kind === 'local');
      }
      case 'deleteTagEverywhere': {
        if (ref.kind !== 'tag') return;
        const remote = await this.needRemote();
        if (!remote) return;
        if (!(await this.confirm(`Delete tag ${name} here and on ${remote}?`, 'Delete', 'This pushes the deletion to the remote.'))) return;
        // The remote first: when it fails, the local tag stays, so the user can try again.
        // --no-follow-tags: push.followTags would publish other local tags along with the deletion.
        if (!(await this.exec(`Delete tag ${name} on ${remote}`, ['push', '--no-follow-tags', remote, '--delete', ref.full], { refreshLog: false }))) return;
        // A tag refspec in the remote's fetch config may have deleted it here already: update-ref does not mind.
        await this.exec(`Delete tag ${name}`, ['update-ref', '--no-deref', '-d', ref.full]);
        return;
      }
      case 'pushTag': {
        const remote = await this.needRemote();
        // --no-follow-tags: push.followTags would publish other annotated tags along with this one.
        if (remote) await this.exec(`Push tag ${name}`, ['push', '--no-follow-tags', remote, `refs/tags/${name}`]);
        return;
      }
      case 'compare': {
        const show = review();
        const base = (await git.run(['merge-base', 'HEAD', ref.full])).trim();
        const files = await git.diffFiles(base, ref.full);
        reply({ type: 'setFilter', filter: { ...this.filter, branches: [`HEAD..${ref.full}`] } });
        await show(`${name} since it left ${branch || 'HEAD'}`, this.reviewFiles(base, ref.hash, files));
        return;
      }
      case 'diffWorktree': {
        const show = review();
        const files = await git.diffFiles(ref.full, '');
        await show(`${name} ↔ Local`, this.reviewFiles(ref.hash, WORKTREE, files));
        return;
      }
      case 'compareUpstream': {
        // What a pull would bring: the upstream's changes since the branch left it.
        if (ref.kind !== 'local' || !ref.upstream) return;
        const show = review();
        // The upstream as git resolves it now (a remote or a local branch), read once: a fetch
        // meanwhile can't give the file list and the file contents different commits.
        // Full names only (refs/…), so nothing here can read as an option.
        const up = (await git.run(['for-each-ref', '--format=%(upstream)', ref.full])).trim();
        if (!up.startsWith('refs/')) return;
        const tip = (await git.run(['rev-parse', '--verify', `${up}^{commit}`])).trim();
        const base = (await git.run(['merge-base', ref.full, tip])).trim();
        const files = await git.diffFiles(base, tip);
        reply({ type: 'setFilter', filter: { ...this.filter, branches: [`${ref.full}..${up}`] } });
        await show(`${ref.upstream} since ${name}`, this.reviewFiles(base, tip, files));
        return;
      }
    }
  }

  // ------------------------------------------------------------ conflicts

  private async conflictAction(action: 'open' | 'ours' | 'theirs' | 'resolved', file: string): Promise<void> {
    const git = this.git;
    const conflict = (await git.conflicts()).find((c) => c.path === file);
    const uri = vscode.Uri.file(path.join(git.root, file));
    switch (action) {
      case 'open':
        try {
          // VS Code's own three-way merge editor, from the built-in Git extension.
          await vscode.commands.executeCommand('git.openMergeEditor', uri);
        } catch {
          await vscode.window.showTextDocument(uri);
        }
        return;
      case 'ours':
      case 'theirs': {
        if (!conflict) return;
        // DU: deleted on our side, UD: deleted on theirs. Keeping the deleting side removes the file.
        const deleted = action === 'ours' ? conflict.code[0] === 'D' : conflict.code[1] === 'D';
        if (deleted) await this.exec(`Keep deletion of ${file}`, ['rm', '-q', '--', file]);
        else {
          if (await this.exec(`Keep ${action} for ${file}`, ['checkout', `--${action}`, '--', file], { refreshLog: false })) await this.exec(`Mark ${file} resolved`, ['add', '--', file]);
          else await this.reload();
        }
        return;
      }
      case 'resolved': {
        let text = '';
        try {
          text = new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
        } catch {
          // Deleted in the working tree: staging the deletion resolves it.
          await this.exec(`Mark ${file} resolved`, ['rm', '-q', '--cached', '--', file]);
          return;
        }
        if (/^(<{7}|>{7})( |$)/m.test(text) && !(await this.confirm(`${file} still contains conflict markers. Mark it resolved anyway?`, 'Mark Resolved'))) return;
        await this.exec(`Mark ${file} resolved`, ['add', '--', file]);
        return;
      }
    }
  }

  private async operationAction(action: 'continue' | 'skip' | 'abort'): Promise<void> {
    const git = this.git;
    const { branch } = await git.head();
    const op = await git.operation(branch);
    if (!op || op.kind === 'conflicts') return this.reload();
    if (action === 'abort' && !(await this.confirm(`Abort the ${op.kind}?`, 'Abort', 'Everything goes back to how it was before it started; resolutions made so far are discarded.'))) return;
    if (action === 'continue' && op.conflicts.length) {
      vscode.window.showWarningMessage(`Resolve the remaining ${op.conflicts.length} conflict${op.conflicts.length === 1 ? '' : 's'} first.`);
      return;
    }
    if (action === 'skip' && op.kind === 'merge') return;
    // Continue would open an editor for the message: take git's prepared one.
    await this.exec(`${action[0].toUpperCase()}${action.slice(1)} ${op.kind}`, [op.kind as string, `--${action}`], { env: { GIT_EDITOR: 'true' } });
  }

  /**
   * Commits what is staged, and only that, with the message written in the log; true once made.
   * `amend`: puts what is staged into the last commit instead, with this message; `reword`:
   * changes only the last commit's message. Both only while HEAD is `head`, the commit the form
   * was opened for, checked just before git runs (separate git calls can't lock out other
   * processes). `root`: the repository the form was written for, which must be this one (the view
   * may have switched since). Git runs the repository's hooks as usual; the message goes on stdin,
   * so no editor opens.
   */
  async commitStaged(root: unknown, message: unknown, mode: unknown = 'commit', head?: unknown): Promise<boolean> {
    if (root !== this.root || typeof message !== 'string' || !message.trim()) return false;
    if (mode !== 'commit' && mode !== 'amend' && mode !== 'reword') return false;
    try {
      if (mode !== 'reword' && !(await this.git.status('no')).staged) {
        vscode.window.showInformationMessage(`Nothing is staged to ${mode === 'amend' ? 'amend the last commit with' : 'commit'}.`);
        return false;
      }
      if (mode !== 'commit') {
        const now = (await this.git.run(['rev-parse', '-q', '--verify', 'HEAD'], { allowFail: true })).trim();
        if (!now || now !== head) {
          vscode.window.showInformationMessage('The last commit changed since the form opened. Open it again.');
          return false;
        }
      }
      // --only with no paths: the message alone, whatever is staged stays staged.
      if (mode === 'reword') return await this.exec('Edit commit message', ['commit', '--amend', '--only', '--file=-'], { input: message });
      if (mode === 'amend') return await this.exec('Amend commit', ['commit', '--amend', '--file=-'], { input: message });
      return await this.exec('Commit', ['commit', '--file=-'], { input: message });
    } catch (e) {
      this.fail(e);
      return false;
    }
  }

  // ------------------------------------------------------------- messages

  /**
   * Messages about this repository, from a view showing it. `column`: where editors it opens
   * should go. `reply`: to that view only (its selection). `others`: every other view showing
   * this repository. `review`: shows files in the review tab, next to that view.
   */
  async handle(m: ToHost, column: vscode.ViewColumn, reply: (msg: ToView) => void, others: (msg: ToView) => void, review: ReviewOpener): Promise<void> {
    switch (m.type) {
      case 'headMessage': {
        // Always answered, so the form never waits: an empty hash when there is no last commit.
        const out = await this.git.run(['show', '-s', '--format=%H%n%B', 'HEAD'], { allowFail: true });
        const nl = out.indexOf('\n');
        const seq = Number.isSafeInteger(m.seq) ? m.seq : 0;
        // The message as it is, but for the newlines git ends it with.
        reply(nl > 0 ? { type: 'headMessage', seq, hash: out.slice(0, nl), message: out.slice(nl + 1).replace(/\n+$/, '') } : { type: 'headMessage', seq, hash: '', message: '' });
        return;
      }
      case 'refresh':
        await this.reload();
        return;
      case 'fetch':
        if (!(await this.needRemote())) return;
        await this.exec('Fetch', ['fetch', '--all', '--prune']);
        return;
      case 'fetchTags': {
        if (!(await this.needRemote())) return;
        // Forced only for tags: `--force` would force the configured refspecs too, and no pruning deletes local tags.
        for (const remote of (await this.git.remotes()).filter((r) => !r.startsWith('-'))) {
          await this.exec(`Fetch tags from ${remote}`, ['fetch', '--no-prune', remote, '+refs/tags/*:refs/tags/*'], { refreshLog: false });
        }
        await this.reload();
        return;
      }
      case 'loadMore':
        if (this.hasMore && this.resetting === 0) await this.loadPage(true);
        return;
      case 'setFilter':
        this.filter = m.filter;
        others({ type: 'filterSync', filter: m.filter });
        await this.reloadLog();
        return;
      case 'review':
        await this.review(m.hashes, review, reply, m.focus).catch((e) => this.fail(e));
        return;
      case 'reviewLocal':
        await this.reviewLocal(review, reply, m.focus).catch((e) => this.fail(e));
        return;
      case 'fileCounts': {
        // Counts are extra: when git can't tell, the rows just go without them.
        const counts = await this.git.fileCounts(m.hashes).catch((e) => void this.log.warn(`file counts: ${e instanceof Error ? e.message : e}`));
        if (counts) {
          await this.countStashUntracked(counts);
          reply({ type: 'fileCounts', counts });
        }
        return;
      }
      case 'commitAction':
        await this.commitAction(m.action, m.hashes, column, review, typeof m.branch === 'string' ? m.branch : undefined);
        return;
      case 'refAction':
        await this.refAction(m.action, m.ref, reply, review, typeof m.into === 'string' ? m.into : undefined);
        return;
      case 'toggleFavorite': {
        const favs = this.favorites();
        const i = favs.indexOf(m.ref);
        if (i >= 0) favs.splice(i, 1);
        else favs.push(m.ref);
        await this.ctx.workspaceState.update(FAVORITES_KEY + ':' + this.git.root, favs);
        await this.loadState();
        return;
      }
      case 'conflict':
        await this.conflictAction(m.action, m.path);
        return;
      case 'operation':
        await this.operationAction(m.action);
        return;
      case 'worktree':
        await this.worktreeAction(m.action, m.path);
        return;
      // Only for the repository whose state the view showed: it may have switched since, and worktrees share one stash.
      case 'stashPush':
        if (m.root === this.root && (m.mode === 'all' || m.mode === 'keepStaged' || m.mode === 'staged')) await this.stashPush(m.mode);
        return;
      case 'stashAction':
        if (m.root === this.root && typeof m.hash === 'string') await this.stashAction(m.action, m.hash, Number.isSafeInteger(m.index) ? m.index : undefined, review, m.focus === true);
        return;
      case 'pickPaths': {
        const picked = await vscode.window.showOpenDialog({
          defaultUri: vscode.Uri.file(this.git.root),
          canSelectFiles: true,
          canSelectFolders: true,
          canSelectMany: true,
          title: 'Show history of',
        });
        if (!picked) return;
        const paths = picked.map((u) => path.relative(this.git.root, u.fsPath) || '.').filter((p) => !p.startsWith('..'));
        reply({ type: 'setFilter', filter: { ...this.filter, paths } });
        return;
      }
      case 'pickDate': {
        const since = await vscode.window.showInputBox({ prompt: 'Show commits since (e.g. 2026-10-01, "2 weeks ago")', value: this.filter.since ?? '' });
        if (since === undefined) return;
        const until = await vscode.window.showInputBox({ prompt: 'Until (leave empty for now)', value: this.filter.until ?? '' });
        if (until === undefined) return;
        reply({ type: 'setFilter', filter: { ...this.filter, since: since || undefined, until: until || undefined } });
        return;
      }
    }
  }
}

/** Whether a file still has a line that starts a conflict's ours or theirs part. */
async function hasConflictMarkers(file: string): Promise<boolean> {
  const text = await fs.readFile(file, 'utf8').catch(() => '');
  return /^(<{7}|>{7})( |$)/m.test(text);
}

const hashOf = (content: string | Uint8Array): string => createHash('sha1').update(content).digest('hex');

/** The paths an unstage of a file resets: a staged rename's old path too; a copy leaves its source alone. */
function unstagePaths(state: FileState): string[] {
  return [state.path, ...(state.staged === 'R' && state.stagedFrom ? [state.stagedFrom] : [])];
}

/** Says which files in conflict Stage All or Unstage All left alone. */
function skippedConflicts(files: string[]): void {
  if (!files.length) return;
  const which = files.length === 1 ? `${files[0]} is` : `${files.length} files are`;
  void vscode.window.showWarningMessage(`${which} in conflict and left as ${files.length === 1 ? 'it is' : 'they are'}: stage each one on its own once resolved.`);
}

/** Says a file has nothing a file action could act on. */
function nothingTo(action: string, file: string): void {
  vscode.window.showInformationMessage(`${file} has no ${action === 'unstage' ? 'staged' : 'unstaged'} changes to ${action}.`);
}

/**
 * Refuses a restore that would make git remove a folder in the file's place: git deletes it with
 * everything in it, untracked files too, and nothing goes to the trash.
 */
async function assertRestorable(root: string, file: string): Promise<void> {
  const parts = file.split('/');
  for (let i = 1; i < parts.length; i++) {
    const parent = parts.slice(0, i).join('/');
    const stat = await fs.lstat(path.join(root, parent)).catch(() => undefined);
    if (stat && !stat.isDirectory()) throw new Error(`${parent} is no longer a folder; restoring ${file} would remove it`);
  }
  if ((await fs.lstat(path.join(root, file)).catch(() => undefined))?.isDirectory()) {
    throw new Error(`${file} is a folder now (or a submodule); restoring it as a file would remove the folder with its contents`);
  }
}

/**
 * A branch's page on its remote's website, or (`pr`) the page that opens a pull request (merge
 * request) from it: GitLab's and Bitbucket's forms, GitHub's for any other host. `base`: the
 * branch the pull request goes into; without it, the website picks its default branch.
 */
function branchWebUrl(web: string, branch: string, pr: boolean, base?: string): string {
  const segsOf = (b: string) => b.split('/').map(encodeURIComponent).join('/');
  const segs = segsOf(branch);
  const host = webHost(web);
  if (host === 'gitlab') {
    const into = base ? `&merge_request%5Btarget_branch%5D=${encodeURIComponent(base)}` : '';
    return pr ? `${web}/-/merge_requests/new?merge_request%5Bsource_branch%5D=${encodeURIComponent(branch)}${into}` : `${web}/-/tree/${segs}`;
  }
  if (host === 'bitbucket') return pr ? `${web}/pull-requests/new?source=${encodeURIComponent(branch)}${base ? `&dest=${encodeURIComponent(base)}` : ''}` : `${web}/branch/${segs}`;
  return pr ? `${web}/compare/${base ? `${segsOf(base)}...` : ''}${segs}?expand=1` : `${web}/tree/${segs}`;
}

/** A page of a repository's website: its home, its pull requests, or its CI runs (GitHub Actions or the host's pipelines). */
export function repoPageUrl(web: string, page: RemotePage): string {
  if (page === 'home') return web;
  // A remote URL may end in a slash (…/widgets.git/), which webUrlOf leaves as it is.
  const base = web.replace(/\/+$/, '').replace(/\.git$/, '');
  const host = webHost(base);
  if (host === 'gitlab') return `${base}/-/${page === 'pullRequests' ? 'merge_requests' : 'pipelines'}`;
  if (host === 'bitbucket') return `${base}/${page === 'pullRequests' ? 'pull-requests' : 'pipelines'}`;
  return `${base}/${page === 'pullRequests' ? 'pulls' : 'actions'}`;
}

/** Which website's URL forms to use, by the host name only (a repository's own name may say "gitlab"). */
function webHost(web: string): 'gitlab' | 'bitbucket' | 'other' {
  let host = '';
  try {
    host = new URL(web).hostname;
  } catch {
    return 'other';
  }
  return /gitlab/.test(host) ? 'gitlab' : /bitbucket/.test(host) ? 'bitbucket' : 'other';
}

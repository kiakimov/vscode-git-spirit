import { randomBytes } from 'crypto';
import * as path from 'path';
import * as vscode from 'vscode';
import { ActionsMonitor } from './actions';
import { openWebPage } from './browser';
import { ReviewComments } from './comments';
import { Change, isRepoPath, Layer, readRevision, SCHEME, WORKTREE } from './content';
import { assertRev, Git, INDEX, isSafeRev, readableGitError, setGitTrace } from './git';
import type { LogFilter, LogViewOptions, Palette, RemotePage, RepoSummary, ToHost, ToView } from './protocol';
import { REPO_COLORS } from './repoColors';
import { ReviewTab } from './review';
import { Config, mapLimit, RepoSession, repoPageUrl, ReviewOpener, SessionHost } from './session';
import { OpenCodeSink } from './opencode';

const REPO_KEY = 'git-spirit.repo';
/** What commit rows show, shared by every log tab of the workspace. */
const LOG_VIEW_KEY = 'git-spirit.logView';
const DEFAULT_LOG_VIEW: LogViewOptions = { showHash: false, showMeta: true, showBody: false };
/** The colour picked for each repository's name in the repository list, by root: an index into REPO_COLORS. */
const REPO_COLORS_KEY = 'git-spirit.repoColors';
const REMOTE_PAGES: readonly RemotePage[] = ['home', 'pullRequests', 'actions'];
/** Repositories starting at once in the background: each runs several git commands. */
const SESSION_STARTS = 4;
/** Repositories fetching at once in Fetch All. */
const FETCH_ALL_PARALLEL = 4;
/** Repositories searched at once for a commit message. */
const REPO_SEARCH_PARALLEL = 6;

/** One spelling per repository: on Windows the git extension says c:\\ where git says C:\\. */
function norm(p: string): string {
  const r = path.resolve(p);
  return process.platform === 'win32' && /^[a-z]:/.test(r) ? r[0].toUpperCase() + r.slice(1) : r;
}

/** 'sidebar': the side bar view, branches only; 'log': a log tab, the log only. */
type Mode = 'sidebar' | 'log';

/** Compares tab icons, which are a URI or a light and a dark one. */
function iconKey(icon: vscode.WebviewPanel['iconPath']): string {
  if (!icon) return '';
  return icon instanceof vscode.Uri ? icon.toString() : `${icon.light.toString()} ${icon.dark.toString()}`;
}

/**
 * What VS Code's Git sees: its conflicts, and whether anything changed. Read only when needed: each
 * of these getters builds a new array. No change seen proves nothing about untracked files (VS Code
 * may not list them), so only a change seen is taken as is.
 */
function builtinView(s: BuiltinRepoState): { conflicts: number; changed: boolean } {
  const conflicts = s.mergeChanges?.length ?? 0;
  return { conflicts, changed: conflicts > 0 || !!s.indexChanges?.length || !!s.workingTreeChanges?.length || !!s.untrackedChanges?.length };
}

/** Restore and cherry-pick act on a file version from a commit, not on the working copy or what is staged. */
function notACommitVersion(action: 'restore' | 'cherry-pick'): void {
  vscode.window.showInformationMessage(`Git Spirit can only ${action} a file version from a commit: this side is the working copy or what is staged.`);
}

/** A Git Spirit webview: the side bar view or a log tab. */
interface View {
  webview: vscode.Webview;
  mode: Mode;
  visible: () => boolean;
  session?: RepoSession;
  /** A log tab belongs to one repository for good. */
  fixedRoot?: string;
  pendingFilter?: LogFilter;
  pendingReveal?: { hash: string; review?: boolean };
  /** Posts to this view only. One function per view: sessions key per-view state on it. */
  reply: (msg: ToView) => void;
  /** Bumped by every bind, so a slow bind can't overwrite a later one. */
  bindGen: number;
  /** Told there is no repository yet: bound as soon as discovery finds one. */
  waiting?: boolean;
  /** Gives this view the keyboard back after the review tab opened. */
  focus?: () => void;
  /** A log tab's editor group, so the review tab opens to its right. */
  column?: () => vscode.ViewColumn | undefined;
}

/**
 * Owns the views and the repositories. Each repository in the workspace gets a RepoSession;
 * each view shows one of them. The side bar follows the "active" repository,
 * a log tab stays on the repository it was opened for, so several repositories can be open
 * side by side.
 */
/** A repository's state as VS Code's Git sees it: what changed, and when that does. */
interface BuiltinRepoState {
  readonly onDidChange: vscode.Event<void>;
  readonly mergeChanges?: readonly unknown[];
  readonly indexChanges?: readonly unknown[];
  readonly workingTreeChanges?: readonly unknown[];
  /** Only when git.untrackedChanges is 'separate'; otherwise among the working-tree changes. */
  readonly untrackedChanges?: readonly unknown[];
}

/** The part of VS Code's Git extension API Git Spirit uses. */
interface BuiltinGit {
  readonly state: 'uninitialized' | 'initialized';
  readonly repositories: readonly { readonly rootUri: vscode.Uri; readonly state: BuiltinRepoState }[];
  readonly onDidOpenRepository: vscode.Event<unknown>;
  readonly onDidCloseRepository: vscode.Event<unknown>;
  readonly onDidChangeState: vscode.Event<unknown>;
}

export class LogViewProvider implements vscode.WebviewViewProvider, vscode.Disposable, SessionHost {
  private readonly views = new Map<vscode.Webview, View>();
  private readonly sessions = new Map<string, RepoSession>();
  private readonly editors = new Map<string, vscode.WebviewPanel>();
  private repos: string[] = [];
  private active?: string;
  private discovering?: Promise<void>;
  private discoverAgain = false;
  /** VS Code's Git hasn't finished its first scan: "no repository" isn't known yet. */
  private scanning = false;
  private discoverTimer?: NodeJS.Timeout;
  private gitApi?: BuiltinGit;
  /**
   * Listeners to VS Code Git's status changes, by repository root. By root, not by object: VS Code
   * hands out a new wrapper object for the same repository every time it is asked.
   */
  private readonly followed = new Map<string, vscode.Disposable>();
  private summaryTimer?: NodeJS.Timeout;
  private readonly disposables: vscode.Disposable[] = [];
  /** Called after each discovery with the number of repositories (the status bar listens). */
  onReposChanged?: (count: number) => void;

  get repoCount(): number {
    return this.repos.length;
  }
  private gitMissingShown = false;
  /** Fetch All runs: a second click waits for it rather than fetching everything twice. */
  private fetchingAll = false;
  /** The repository search under way, per view: a newer query stops it. */
  private readonly repoSearches = new Map<vscode.Webview, AbortController>();
  /** View → Output → Git Spirit: what refreshed and why, and every git command that failed. */
  readonly log = vscode.window.createOutputChannel('Git Spirit', { log: true });
  /** One review tab for every view: the changes of the commits last selected in any of them. */
  private readonly reviewTab = new ReviewTab(this.log);
  /** Review comments on the uncommitted changes in the review tab, for the OpenCode chat, as Flat Review makes them. */
  readonly comments: ReviewComments;
  /** OpenCode, when installed: the log tab and the repository list offer a new chat in a repository. */
  private readonly openCode = new OpenCodeSink();
  /** Of several checks of the review's files under way, only the last one sets the context keys. */
  private reviewStateRun = 0;
  /** The GitHub Actions runs of the workspace's GitHub repositories, for the side bar view. */
  readonly actions: ActionsMonitor;

  constructor(readonly ctx: vscode.ExtensionContext) {
    setGitTrace((line) => this.log.trace(line));
    this.actions = new ActionsMonitor({
      log: this.log,
      roots: () => this.repos,
      webUrl: (root) => this.webUrl(root),
      shown: () => [...this.views.values()].some((v) => v.mode === 'sidebar' && v.visible()),
      changed: () => {
        for (const v of this.views.values()) if (v.mode === 'sidebar') v.reply(this.actionsMessage());
      },
      store: ctx.workspaceState,
    });
    void this.actions.restart();
    const sink = this.openCode;
    this.comments = new ReviewComments(
      {
        repoAt: (root) => (this.repos.includes(norm(root)) ? norm(root) : undefined),
        git: (root) => this.sessions.get(root)?.git ?? new Git(root, this.gitBin()),
        localReview: () => this.reviewTab.local,
      },
      sink,
      this.log,
    );
    this.reviewTab.onDidChange = () => void this.syncReviewState();
    this.openCodeChanged();
    this.disposables.push(
      this.actions,
      sink,
      this.comments,
      vscode.extensions.onDidChange(() => this.openCodeChanged()),
      this.log,
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.discover()),
      vscode.workspace.onDidChangeConfiguration((e) => this.configChanged(e)),
      // A safety net for file watching (it can fail, e.g. out of inotify instances): coming back
      // to the window checks for changes. Cheap: the log only reloads when refs moved.
      vscode.window.onDidChangeWindowState((w) => w.focused && this.sessions.forEach((s) => this.visible(s) && s.scheduleRefresh(100))),
    );
  }

  /** A repository's index may have changed: the extension has open staged versions read again. */
  onIndexChanged?: (root: string) => void;

  /** `refocus`: the review tab shows the files again, and the keyboard goes back there (a log view). */
  async filesChanged(session: RepoSession, byGitSpirit: boolean, refocus?: () => void): Promise<void> {
    this.onIndexChanged?.(session.root);
    void this.comments.repoChanged(session.root);
    if (session.root === this.reviewTab.local) void this.syncReviewState();
    // Staged, discarded or committed by Git Spirit: the review tab shows the files as they are now.
    if (byGitSpirit && this.reviewTab.local === session.root) {
      const since = this.reviewTab.mark();
      await session.reviewLocal(() => (_title, resources) => this.reviewTab.refresh(resources, since, refocus), () => {}, true).catch((e) => this.log.warn(`review: ${e instanceof Error ? e.message : e}`));
    }
  }

  repoProblem(session: RepoSession, message: string): void {
    if (/ENOENT/.test(message) && !/no longer exists/.test(message)) {
      this.gitMissing();
      return;
    }
    // .git deleted, folder moved: look again, and tell its views.
    this.log.warn(`${session.root}: ${message}`);
    session.dispose();
    this.sessions.delete(session.root);
    for (const v of this.views.values()) if (v.session === session) v.session = undefined;
    // A log tab stays on its own repository: bind() shows it as gone rather than running git in
    // another one under the old tab's title.
    void this.discover().then(() => {
      for (const v of this.views.values()) if (!v.session) void this.bind(v, v.fixedRoot ?? this.active);
    });
  }

  /** The configured git can't be started: say so once, with the way to fix it. */
  private gitMissing(): void {
    if (this.gitMissingShown) return;
    this.gitMissingShown = true;
    void vscode.window.showErrorMessage(`Git Spirit: git was not found at "${this.gitBin()}". Install git, or set git-spirit.gitPath.`, 'Open Settings').then((b) => {
      if (b) void vscode.commands.executeCommand('workbench.action.openSettings', 'git-spirit.gitPath');
    });
  }

  private settings(): ToView {
    const view = { ...DEFAULT_LOG_VIEW, ...this.ctx.workspaceState.get<Partial<LogViewOptions>>(LOG_VIEW_KEY) };
    const openRemoteFromIcon = vscode.workspace.getConfiguration('git-spirit.openRemote').get<boolean>('fromIcon', true);
    return { type: 'settings', palette: this.config().palette, openCode: this.openCode.available(), view, openRemoteFromIcon };
  }

  private repoColors(): Record<string, number> {
    return { ...this.ctx.workspaceState.get<Record<string, number>>(REPO_COLORS_KEY) };
  }

  /** Colours a repository's name in the repository list, or (null) takes its colour off; every view follows. */
  private async setRepoColor(root: string, color: unknown): Promise<void> {
    if (color !== null && !(typeof color === 'number' && Number.isInteger(color) && color >= 0 && color < REPO_COLORS.length)) return;
    const colors = this.repoColors();
    if (color === null) delete colors[root];
    else colors[root] = color;
    await this.ctx.workspaceState.update(REPO_COLORS_KEY, colors);
    for (const v of this.views.values()) this.postRepos(v);
  }

  /** One log tab's View menu changed what commit rows show: every view follows. */
  private async setViewOptions(view: unknown): Promise<void> {
    const v = view as Partial<Record<keyof LogViewOptions, unknown>> | null;
    if (!v || typeof v !== 'object') return;
    const { showHash, showMeta, showBody } = v;
    if (typeof showHash !== 'boolean' || typeof showMeta !== 'boolean' || typeof showBody !== 'boolean') return;
    await this.ctx.workspaceState.update(LOG_VIEW_KEY, { showHash, showMeta, showBody } satisfies LogViewOptions);
    const msg = this.settings();
    for (const o of this.views.values()) o.webview.postMessage(msg);
  }

  private actionsMessage(): ToView {
    const underRepos = vscode.workspace.getConfiguration('git-spirit.githubActions').get<boolean>('showUnderRepositories', false);
    return { type: 'actions', groups: this.actions.groups, underRepos };
  }

  /** OpenCode installed or removed: the menus offer a new chat in a repository, or stop. */
  private openCodeChanged(): void {
    void vscode.commands.executeCommand('setContext', 'git-spirit.hasOpenCode', this.openCode.available());
    for (const v of this.views.values()) v.webview.postMessage(this.settings());
  }

  /** Starts an OpenCode chat in a repository: the given one, or the one of a log tab in view. */
  async newOpenCodeChat(root?: string): Promise<void> {
    if (!this.openCode.available()) {
      vscode.window.showInformationMessage('Git Spirit: OpenCode is not installed.');
      return;
    }
    const target = root ?? (await this.shownLogRepo());
    if (!target) return;
    await vscode.commands.executeCommand('opencode.chat.newSessionHere', vscode.Uri.file(target));
  }

  /** A repository's web address on its default remote (origin, else the first). */
  private async webUrl(root: string): Promise<string | undefined> {
    const git = this.sessions.get(root)?.git ?? new Git(root, this.gitBin());
    const remote = await git.defaultRemote();
    return remote ? git.remoteWebUrl(remote) : undefined;
  }

  /** Opens a repository's page on its remote's website: the one `git-spirit.openRemote.target` names. */
  private async openRemote(root: string): Promise<void> {
    const web = await this.webUrl(root);
    if (!web) {
      vscode.window.showInformationMessage(`${path.basename(root)} has no remote with a web address.`);
      return;
    }
    const target = vscode.workspace.getConfiguration('git-spirit.openRemote').get<string>('target', 'home');
    await openWebPage(repoPageUrl(web, REMOTE_PAGES.find((p) => p === target) ?? 'home'));
  }

  /** The side bar title's Open on Remote, there with one repository: that repository's page. */
  async openActiveRemote(): Promise<void> {
    if (this.active) await this.openRemote(this.active);
  }

  /**
   * The repository of the log tab whose "…" menu was used. VS Code names that tab's editor group
   * only by an id the API does not expose, and the menu works without making its group active:
   * with several log tabs in view, ask rather than guess.
   */
  private async shownLogRepo(): Promise<string | undefined> {
    const shown = [...this.editors].filter(([, p]) => p.visible).map(([r]) => r);
    if (shown.length < 2) return shown[0];
    const items = shown.map((r) => ({ label: this.tabTitle(r), description: r, root: r }));
    return (await vscode.window.showQuickPick(items, { placeHolder: 'Start an OpenCode chat in which repository?' }))?.root;
  }

  /**
   * Tells the view which repositories have a branch (local or remote) or tag whose name holds
   * `query`, or a commit on their current branch whose message does, ignoring case. The names
   * first, then `git log --grep`, a few repositories at a time. A newer query from the same view,
   * an empty one included, stops this one, which then answers nothing.
   */
  private async searchRepos(query: string, seq: number, v: View): Promise<void> {
    this.repoSearches.get(v.webview)?.abort();
    this.repoSearches.delete(v.webview);
    if (!query) return;
    const abort = new AbortController();
    this.repoSearches.set(v.webview, abort);
    const { signal } = abort;
    const roots = [...this.repos];
    const needle = query.toLowerCase();
    const matches = async (root: string): Promise<boolean> => {
      if (signal.aborted) return false;
      const git = this.sessions.get(root)?.git ?? new Git(root, this.gitBin());
      try {
        // Names as the branch list shows them: origin/x for a remote branch; not origin/HEAD.
        const refs = await git.run(['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes', 'refs/tags'], { allowFail: true, signal });
        const named = refs
          .split('\n')
          .filter((full) => full && !(full.startsWith('refs/remotes/') && full.endsWith('/HEAD')))
          .some((full) => full.replace(/^refs\/(heads|remotes|tags)\//, '').toLowerCase().includes(needle));
        if (named) return true;
        // allowFail: a repository without commits has no HEAD.
        const out = await git.run(['log', '-1', '--format=%H', '--fixed-strings', '--regexp-ignore-case', `--grep=${query}`, 'HEAD', '--'], { allowFail: true, signal });
        return !!out.trim();
      } catch (e) {
        // One repository that can't be read (its folder deleted) leaves the others' answers.
        if (!signal.aborted) this.log.error(`Repository search in ${root}: ${e instanceof Error ? e.message : e}`);
        return false;
      }
    };
    const found = await mapLimit(roots, REPO_SEARCH_PARALLEL, matches);
    if (this.repoSearches.get(v.webview) === abort) this.repoSearches.delete(v.webview);
    if (!signal.aborted) v.reply({ type: 'repoMatches', query, seq, roots: roots.filter((_, i) => found[i]) });
  }

  /**
   * Fetches every repository Git Spirit found, a few at a time, under one progress notification;
   * failures, and repositories left out because they were busy, are told once, at the end.
   */
  private async fetchAll(): Promise<void> {
    if (this.fetchingAll) {
      vscode.window.setStatusBarMessage('Git Spirit: Fetch All is still running', 3000);
      return;
    }
    // Taken before anything is awaited: two quick clicks start one Fetch All.
    this.fetchingAll = true;
    try {
      if (!this.repos.length) await this.discover();
      const roots = [...this.repos];
      if (!roots.length) return;
      const failed: { root: string; message: string }[] = [];
      const busy: string[] = [];
      let fetched = 0;
      let cancelled = false;
      // Worktrees of one repository share its remote-tracking refs: one fetch updates them all, and
      // two at once could fail on a ref lock. Keyed by the shared git directory.
      const shared = new Map<string, Promise<'fetched' | 'busy' | 'noRemote'>>();
      const title = `Fetching ${roots.length} ${roots.length === 1 ? 'repository' : 'repositories'}`;
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: true }, async (progress, token) => {
        const abort = new AbortController();
        token.onCancellationRequested(() => abort.abort());
        let done = 0;
        await mapLimit(roots, FETCH_ALL_PARALLEL, async (root) => {
          try {
            // A repository dropped from the workspace while it waited its turn is not fetched, nor
            // given a new session.
            if (!abort.signal.aborted && this.repos.includes(root)) {
              const session = await this.session(root);
              if (this.sessions.get(root) === session && !abort.signal.aborted) {
                const key = session.commonDir ?? root;
                let run = shared.get(key);
                if (!run) shared.set(key, (run = session.fetchForAll(abort.signal)));
                const result = await run;
                if (result === 'fetched') fetched++;
                else if (result === 'busy') busy.push(root);
              }
            }
          } catch (e) {
            if (e instanceof Error && e.name === 'AbortError') cancelled = true;
            else {
              const message = e instanceof Error ? e.message : String(e);
              this.log.error(`Fetch ${root}: ${message}`);
              failed.push({ root, message });
            }
          }
          progress.report({ message: `${++done} of ${roots.length}`, increment: 100 / roots.length });
        });
        cancelled ||= abort.signal.aborted;
      });
      if (failed.some((f) => /spawn .*ENOENT/.test(f.message))) return this.gitMissing();
      const names = (rs: string[]) => rs.map((r) => path.basename(r)).join(', ');
      if (failed.length) {
        void vscode.window.showErrorMessage(`Fetch failed in ${names(failed.map((f) => f.root))}: ${readableGitError(failed[0].message)}`, 'Show Log').then((b) => b && this.log.show());
      }
      if (busy.length) vscode.window.showInformationMessage(`Git Spirit: not fetched, busy with another command: ${names(busy)}. Fetch again when it is done.`);
      vscode.window.setStatusBarMessage(`Git Spirit: fetched ${fetched} of ${roots.length} ${roots.length === 1 ? 'repository' : 'repositories'}${cancelled ? ' (cancelled)' : ''}`, 5000);
    } finally {
      this.fetchingAll = false;
    }
  }

  private configChanged(e: vscode.ConfigurationChangeEvent): void {
    this.actions.configChanged(e);
    if (e.affectsConfiguration('git-spirit.githubActions.showUnderRepositories')) {
      for (const v of this.views.values()) if (v.mode === 'sidebar') v.reply(this.actionsMessage());
    }
    if (e.affectsConfiguration('git-spirit.palette') || e.affectsConfiguration('git-spirit.openRemote.fromIcon')) {
      for (const v of this.views.values()) v.webview.postMessage(this.settings());
    }
    if (e.affectsConfiguration('git-spirit.gitPath')) {
      this.gitMissingShown = false;
      void this.rebuildSessions();
    } else if (e.affectsConfiguration('git-spirit.pageSize') || e.affectsConfiguration('git-spirit.order')) {
      for (const s of this.sessions.values()) if (this.visible(s)) void s.reloadLog();
    }
  }

  dispose(): void {
    if (this.summaryTimer) clearTimeout(this.summaryTimer);
    if (this.discoverTimer) clearTimeout(this.discoverTimer);
    this.repoSearches.forEach((a) => a.abort());
    this.sessions.forEach((s) => s.dispose());
    this.disposables.forEach((d) => d.dispose());
    this.followed.forEach((d) => d.dispose());
    this.reviewTab.dispose();
  }

  config(): Config {
    const c = vscode.workspace.getConfiguration('git-spirit');
    return {
      pageSize: Math.max(100, Number.isFinite(+c.get<number>('pageSize', 3000)) ? Math.floor(+c.get<number>('pageSize', 3000)) : 3000),
      order: c.get<'date' | 'topo'>('order', 'date'),
      gitPath: c.get<string>('gitPath', 'git'),
      palette: c.get<Palette>('palette', 'metro'),
    };
  }

  gitBin(): string {
    return this.config().gitPath;
  }

  /** The repository shown by the first view, for tests and simple callers. */
  get git(): Git | undefined {
    return [...this.views.values()][0]?.session?.git;
  }

  // ------------------------------------------------------------ sessions

  post(session: RepoSession, msg: ToView): void {
    for (const v of this.views.values()) if (v.session === session) v.webview.postMessage(msg);
  }

  visible(session: RepoSession): boolean {
    return [...this.views.values()].some((v) => v.session === session && v.visible());
  }

  showsLog(session: RepoSession): boolean {
    return [...this.views.values()].some((v) => v.session === session && v.visible() && v.mode !== 'sidebar');
  }

  reviewsLocal(session: RepoSession): boolean {
    return this.reviewTab.active && this.reviewTab.local === session.root;
  }

  summaryChanged(): void {
    // Batches the burst from several repositories refreshing at once.
    if (this.summaryTimer) return;
    this.summaryTimer = setTimeout(() => {
      this.summaryTimer = undefined;
      for (const v of this.views.values()) this.postRepos(v);
      for (const [root, panel] of this.editors) {
        const icon = this.tabIcon(root);
        if (iconKey(panel.iconPath) !== iconKey(icon)) panel.iconPath = icon;
        // The branch in the title follows a checkout.
        const title = this.tabTitle(root);
        if (panel.title !== title) panel.title = title;
      }
    }, 150);
  }

  /**
   * A log tab's icon, on no background: Git Spirit's mark, or the repository list's orange dot while the
   * repository has files not committed yet. One for light themes, one for dark.
   */
  private tabIcon(root: string): { light: vscode.Uri; dark: vscode.Uri } {
    const icon = (file: string) => vscode.Uri.joinPath(this.ctx.extensionUri, 'media', file);
    if (this.sessions.get(root)?.summary?.dirty) return { light: icon('tab-dirty-light.svg'), dark: icon('tab-dirty-dark.svg') };
    // The mark's blue and red read on light and dark themes alike.
    return { light: icon('tab.svg'), dark: icon('tab.svg') };
  }

  private summaries(): RepoSummary[] {
    const colors = this.repoColors();
    return this.repos.map((root) => {
      const s = this.sessions.get(root)?.summary ?? { root, name: path.basename(root), branch: '', head: '', ahead: 0, behind: 0, conflicts: 0, dirty: false };
      // A colour the palette no longer has (it was longer once) counts as none.
      const color = colors[root];
      return color === undefined || color >= REPO_COLORS.length ? s : { ...s, color };
    });
  }

  /** With several repositories, the view lists them, and their rows open each one's log and remote page: the view's title has neither button. */
  private syncMultiRepo(): void {
    void vscode.commands.executeCommand('setContext', 'git-spirit.multiRepo', this.repos.length > 1);
  }

  /** Lists a repository found outside discovery: a restored tab's, or the one of a file opened. */
  private addRepo(root: string): void {
    // Its callers looked before awaiting `allowed()`: another of them may have listed it meanwhile.
    if (this.repos.includes(root)) return;
    this.repos.push(root);
    this.syncMultiRepo();
  }

  private postRepos(v: View): void {
    if (v.session) v.webview.postMessage({ type: 'repos', repos: this.summaries(), current: v.session.root } satisfies ToView);
  }

  private async rebuildSessions(): Promise<void> {
    this.sessions.forEach((s) => s.dispose());
    this.sessions.clear();
    await this.discover();
    for (const v of this.views.values()) if (v.session) await this.bind(v, v.session.root);
  }

  /** Finds the workspace's repositories; keeps one session per repository. */
  discover(): Promise<void> {
    // Asked again while looking (VS Code's Git found another repository meanwhile): look once more
    // after this pass, or the newcomer would be missed.
    if (this.discovering) {
      this.discoverAgain = true;
      return this.discovering;
    }
    this.discovering = (async () => {
      do {
        this.discoverAgain = false;
        await this.doDiscover();
      } while (this.discoverAgain);
    })().finally(() => (this.discovering = undefined));
    return this.discovering;
  }

  /** Batches the bursts VS Code's Git sends while it scans (one event per repository). */
  private scheduleDiscover(): void {
    if (this.discoverTimer) clearTimeout(this.discoverTimer);
    this.discoverTimer = setTimeout(() => void this.discover(), 300);
  }

  /**
   * VS Code's Git extension, started if it hasn't yet; undefined when it is disabled. It finds
   * repositories over time (scanning subfolders, a repository created later), so Git Spirit
   * follows its events rather than asking once at startup, when it may not have looked yet.
   */
  private async builtinGit(): Promise<BuiltinGit | undefined> {
    if (this.gitApi) return this.gitApi;
    try {
      const ext = vscode.extensions.getExtension<{ getAPI(version: 1): BuiltinGit }>('vscode.git');
      if (!ext) return undefined;
      const api = (ext.isActive ? ext.exports : await ext.activate()).getAPI(1);
      this.gitApi = api;
      const again = () => this.scheduleDiscover();
      this.disposables.push(api.onDidOpenRepository(again), api.onDidCloseRepository(again), api.onDidChangeState(again));
      return api;
    } catch (e) {
      // Disabled (git.enabled: false) or failed to start: the workspace folders are enough.
      this.log.debug(`vscode.git unavailable: ${e instanceof Error ? e.message : e}`);
      return undefined;
    }
  }

  private async doDiscover(): Promise<void> {
    const found = new Set<string>();
    // VS Code's Git knows about nested repositories (a folder holding several projects).
    const builtin = await this.builtinGit();
    const builtinRoots = new Set<string>();
    for (const r of builtin?.repositories ?? []) {
      const root = norm(r.rootUri.fsPath);
      found.add(root);
      builtinRoots.add(root);
      // VS Code's Git watches the working tree: its status changes tell Git Spirit that files
      // were edited, so the uncommitted-changes row stays current.
      if (!this.followed.has(root)) this.followed.set(root, r.state.onDidChange(() => this.sessions.get(root)?.scheduleLocalRefresh(300, () => builtinView(r.state))));
    }
    for (const [root, listener] of this.followed) {
      if (builtinRoots.has(root)) continue;
      listener.dispose();
      this.followed.delete(root);
    }
    for (const f of vscode.workspace.workspaceFolders ?? []) {
      const top = await Git.toplevel(f.uri.fsPath, this.gitBin());
      if (top) found.add(norm(top));
    }
    const dropped: string[] = [];
    for (const root of this.repos) if (this.sessions.has(root) && !found.has(root) && ![...this.views.values()].some((v) => v.fixedRoot === root)) {
      this.sessions.get(root)!.dispose();
      this.sessions.delete(root);
      dropped.push(root);
    }
    this.repos = [...new Set([...found, ...this.sessions.keys()])].sort((a, b) => path.basename(a).localeCompare(path.basename(b)));
    // Views and menus only show where there is a repository to show.
    void vscode.commands.executeCommand('setContext', 'git-spirit.hasRepo', this.repos.length > 0);
    this.syncMultiRepo();
    // The views use the inverse: before activation they must count as shown, or VS Code
    // won't restore the side bar on reload. And only "no repository" once VS Code's Git has
    // finished scanning, or the icon would vanish for a moment and close the side bar.
    const settled = !builtin || builtin.state === 'initialized';
    this.scanning = !settled;
    this.log.debug(`repositories: ${this.repos.length}${settled ? '' : ' (VS Code Git still scanning)'}`);
    if (this.repos.length || settled) void vscode.commands.executeCommand('setContext', 'git-spirit.noRepo', this.repos.length === 0);
    this.onReposChanged?.(this.repos.length);
    const saved = this.ctx.workspaceState.get<string>(REPO_KEY);
    if (!this.active || !this.repos.includes(this.active)) this.active = (saved && this.repos.includes(saved) ? saved : undefined) ?? this.repoOfActiveEditor() ?? this.repos[0];
    // Sessions (a watcher and a few git commands each) only once Git Spirit is on screen: at
    // startup the status bar just needs to know there is a repository. The repositories on screen
    // first; the rest (their branch and ahead/behind for the list) a few at a time, behind them.
    if (this.views.size) {
      const shown = new Set([this.active, ...[...this.views.values()].map((v) => v.fixedRoot ?? v.session?.root)].filter((r): r is string => !!r && this.repos.includes(r)));
      await Promise.all([...shown].map((root) => this.session(root)));
      void mapLimit(this.repos.filter((r) => !shown.has(r)), SESSION_STARTS, (root) => this.session(root));
    }
    // Views that showed a repository no longer in the workspace move to the active one.
    for (const v of this.views.values()) if (v.session && dropped.includes(v.session.root)) void this.bind(v, this.active);
    // Views opened before any repository was found (VS Code's Git still scanning) take one now;
    // views still empty once the scan is over say so.
    if (this.repos.length || settled) for (const v of this.views.values()) if (v.waiting) void this.bind(v, v.fixedRoot ?? this.active);
    this.summaryChanged();
    void this.actions.reposChanged();
  }

  private async session(root: string): Promise<RepoSession> {
    let s = this.sessions.get(root);
    if (!s) {
      s = new RepoSession(root, this);
      this.sessions.set(root, s);
      await s.start().catch((e) => this.log.warn(`${root}: ${e instanceof Error ? e.message : e}`));
    }
    return s;
  }

  private repoOfActiveEditor(): string | undefined {
    const uri = vscode.window.activeTextEditor?.document.uri;
    if (uri?.scheme !== 'file') return undefined;
    const file = norm(uri.fsPath);
    return this.repos.filter((r) => file === r || file.startsWith(r + path.sep)).sort((a, b) => b.length - a.length)[0];
  }

  /** Shows `root` in a view. */
  private async bind(v: View, root: string | undefined): Promise<void> {
    const gen = ++v.bindGen;
    if (root && !this.repos.includes(root)) {
      // A restored tab or a stale root: only bind to a repository that is still in the workspace.
      if (await this.allowed(root)) {
        this.addRepo(root);
        this.summaryChanged();
      } else root = undefined;
    }
    if (gen !== v.bindGen) return;
    if (!root) {
      v.session = undefined;
      v.waiting = true;
      v.webview.postMessage({ type: 'empty', message: this.scanning ? 'Looking for Git repositories…' : 'No Git repository in this workspace.', noRepo: true } satisfies ToView);
      return;
    }
    const session = await this.session(root);
    if (gen !== v.bindGen) return; // a later bind (setRepo) won
    const switched = !!v.session && v.session !== session;
    v.session = session;
    v.waiting = false;
    if (v.pendingFilter) {
      session.filter = v.pendingFilter;
      v.pendingFilter = undefined;
      // A new filter for the repository: its other views show it too.
      for (const o of this.views.values()) if (o !== v && o.session === session) o.webview.postMessage({ type: 'filterSync', filter: session.filter } satisfies ToView);
    }
    this.postRepos(v);
    // filterSync, not setFilter: the view shows the filter without sending it back, which would
    // load the log a second time right after the reload below. Another repository's filter, even
    // none, replaces the chips of the one shown before.
    if (switched || Object.keys(v.session.filter).length) v.webview.postMessage({ type: 'filterSync', filter: v.session.filter } satisfies ToView);
    await v.session.reload();
    if (v.pendingReveal) {
      v.webview.postMessage({ type: 'reveal', ...v.pendingReveal } satisfies ToView);
      v.pendingReveal = undefined;
    }
  }

  // --------------------------------------------------------------- views

  /** The side bar view (git-spirit.branches): the repositories and branches. */
  resolveWebviewView(view: vscode.WebviewView): void {
    const v = this.attach(view.webview, () => view.visible, view.onDidChangeVisibility, view.onDidDispose, 'sidebar');
    v.focus = () => view.show(false);
    // The side bar is too narrow for the log: showing it can bring up the log tab too, when the
    // user asks for it (git-spirit.openLogFromSidebar). By default it shows only the repositories
    // and branches, and the user picks what to open.
    const openLog = () => {
      if (view.visible && !this.editors.size && vscode.workspace.getConfiguration('git-spirit').get('openLogFromSidebar', false)) void this.openInEditor(undefined, true);
    };
    openLog();
    const sub = view.onDidChangeVisibility(() => {
      openLog();
      // Back on screen: the GitHub Actions runs are asked for again. Hidden: no more asking, unless for notifications.
      this.actions.kick(view.visible);
    });
    view.onDidDispose(() => sub.dispose());
  }

  /** A log tab's title: the repository's folder name and its branch, 'rsm-billing [main]'; the Git Spirit icon marks the tab. */
  private tabTitle(root: string): string {
    const s = this.sessions.get(root)?.summary;
    const where = s?.branch || (s?.head ? `detached ${s.head.slice(0, 7)}` : '');
    return where ? `${path.basename(root)} [${where}]` : path.basename(root);
  }

  /**
   * Opens (or brings forward) the log tab for a repository: the given one, the one holding
   * the active editor's file, or the active one.
   */
  async openInEditor(root?: string, preserveFocus = false): Promise<View | undefined> {
    if (!this.repos.length) await this.discover();
    let target: string | undefined = (root && norm(root)) || this.repoOfActiveEditor() || this.active || this.repos[0];
    if (target && !this.repos.includes(target) && !(await this.allowed(target))) target = undefined;
    if (!target) {
      vscode.window.showInformationMessage('Git Spirit: no Git repository in this workspace.');
      return undefined;
    }
    const open = this.editors.get(target);
    if (open) {
      open.reveal(undefined, preserveFocus);
      return this.views.get(open.webview);
    }
    const dist = vscode.Uri.joinPath(this.ctx.extensionUri, 'dist');
    const panel = vscode.window.createWebviewPanel('git-spirit.editor', this.tabTitle(target), { viewColumn: vscode.ViewColumn.Active, preserveFocus }, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [dist],
    });
    panel.iconPath = this.tabIcon(target);
    this.editors.set(target, panel);
    panel.onDidDispose(() => this.forgetEditor(panel));
    this.followWhenActive(panel);
    return this.attachPanel(panel, target);
  }

  /** Attaches a log tab; the review tab opens next to it and gives the keyboard back to it. */
  private attachPanel(panel: vscode.WebviewPanel, root: string): View {
    const v = this.attach(panel.webview, () => panel.visible, panel.onDidChangeViewState, panel.onDidDispose, 'log', root);
    v.focus = () => panel.reveal(panel.viewColumn, false);
    v.column = () => panel.viewColumn;
    return v;
  }

  /**
   * What the Explorer can show for a repository: its folder, or, when a workspace folder lies inside
   * the repository (a subfolder was opened), that workspace folder: the Explorer shows nothing above
   * its workspace folders.
   */
  private explorerFolder(root: string): string {
    const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => norm(f.uri.fsPath));
    if (folders.some((w) => root === w || root.startsWith(w + path.sep))) return root;
    return folders.find((w) => w.startsWith(root + path.sep)) ?? root;
  }

  /** A repository root Git Spirit may run git in: the top of a repository inside a workspace folder. */
  private async allowed(root: string): Promise<boolean> {
    const inside = (vscode.workspace.workspaceFolders ?? []).some((f) => {
      const w = norm(f.uri.fsPath);
      return root === w || root.startsWith(w + path.sep) || w.startsWith(root + path.sep);
    });
    if (!inside) return false;
    const top = await Git.toplevel(root, this.gitBin());
    return !!top && norm(top) === root;
  }

  /** The side bar shows the repository of the log tab in front, like VS Code's views follow the editor. */
  private async follow(root: string): Promise<void> {
    if (!this.repos.includes(root)) return;
    if (this.active !== root) {
      this.active = root;
      await this.ctx.workspaceState.update(REPO_KEY, root);
    }
    for (const v of this.views.values()) if (!v.fixedRoot && v.session?.root !== root) await this.bind(v, root);
  }

  private followWhenActive(panel: vscode.WebviewPanel): void {
    panel.onDidChangeViewState((e) => {
      if (!e.webviewPanel.active) return;
      // Look the root up by identity: the tab may have switched repository since it opened.
      const root = [...this.editors].find(([, p]) => p === panel)?.[0];
      if (root) void this.follow(root);
    });
  }

  /** A tab can change repository, so find it by identity rather than by the root it opened on. */
  private forgetEditor(panel: vscode.WebviewPanel): void {
    for (const [root, p] of this.editors) if (p === panel) this.editors.delete(root);
  }

  private attach(webview: vscode.Webview, visible: () => boolean, onVisibility: vscode.Event<unknown>, onDispose: vscode.Event<void>, mode: Mode, fixedRoot?: string): View {
    const dist = vscode.Uri.joinPath(this.ctx.extensionUri, 'dist');
    webview.options = { enableScripts: true, localResourceRoots: [dist] };
    webview.html = this.html(webview, dist, mode);
    const v: View = { webview, mode, visible, fixedRoot, reply: (msg) => void webview.postMessage(msg), bindGen: 0 };
    this.views.set(webview, v);
    const subs = [
      webview.onDidReceiveMessage((m: ToHost) => this.onMessage(m, webview).catch((e) => this.fail(e))),
      onVisibility(() => {
        if (visible()) v.session?.scheduleRefresh(0);
      }),
    ];
    onDispose(() => {
      this.views.delete(webview);
      this.repoSearches.get(webview)?.abort();
      this.repoSearches.delete(webview);
      subs.forEach((d) => d.dispose());
    });
    return v;
  }

  private html(webview: vscode.Webview, dist: vscode.Uri, mode: Mode): string {
    const nonce = randomBytes(16).toString('base64');
    const js = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'webview.js'));
    const css = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'webview.css'));
    return `<!doctype html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src ${webview.cspSource} data:;">
<link rel="stylesheet" href="${css}">
</head><body data-mode="${mode}"><div id="app"></div><script nonce="${nonce}" src="${js}"></script></body></html>`;
  }

  private fail(e: unknown): void {
    const message = e instanceof Error ? e.message : String(e);
    this.log.error(message);
    if (/spawn .*ENOENT/.test(message)) return this.gitMissing();
    vscode.window.showErrorMessage(`Git Spirit: ${readableGitError(message)}`);
  }

  /** Where a diff should open: beside the log when the log is itself an editor tab, so it stays in view. */
  private diffColumn(v: View | undefined): vscode.ViewColumn {
    return v?.fixedRoot ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active;
  }

  // ------------------------------------------------------------- messages

  private async onMessage(m: ToHost, from?: vscode.Webview): Promise<void> {
    // The webview renders repository content; treat what it sends back as untrusted.
    const revs: string[] = [];
    if (m.type === 'review' || m.type === 'commitAction') revs.push(...m.hashes);
    if (m.type === 'fileCounts') revs.push(...m.hashes);
    if (m.type === 'refAction' || m.type === 'toggleFavorite') revs.push(m.ref);
    if (m.type === 'setFilter') revs.push(...(m.filter.branches ?? []));
    if (m.type === 'openLog') revs.push(...(m.reveal ? [m.reveal] : []), ...(m.filter?.branches ?? []));
    for (const r of revs) if (r && r !== WORKTREE) assertRev(r);
    const ps = m.type === 'conflict' ? [m.path] : m.type === 'setFilter' ? [m.filter.lines?.path] : [];
    // Paths only ever reach git after `--` or inside rev:path, so a leading '-' is harmless.
    for (const p of ps) if (p !== undefined && (typeof p !== 'string' || path.isAbsolute(p) || p.split(/[\\/]/).includes('..') || p.includes('\0'))) return;
    const lines = m.type === 'setFilter' ? m.filter.lines : undefined;
    if (lines && !(Number.isInteger(lines.start) && Number.isInteger(lines.end) && lines.start > 0)) return;
    if ((m.type === 'setRepo' || m.type === 'openCodeChat' || m.type === 'setRepoColor' || ((m.type === 'revealRepo' || m.type === 'openRemote') && m.root !== undefined)) && (typeof m.root !== 'string' || !this.repos.includes(norm(m.root)))) return;
    if (m.type === 'openCodeChat') return this.newOpenCodeChat(norm(m.root));
    if (m.type === 'openRemote' && m.root !== undefined) return this.openRemote(norm(m.root));
    if (m.type === 'setRepoColor') return this.setRepoColor(norm(m.root), m.color);
    if (m.type === 'fetchAll') return this.fetchAll();
    if (m.type === 'reloadAll') return this.reload();
    if (m.type === 'setViewOptions') return this.setViewOptions(m.view);
    // Only a run the monitor listed opens, and only at the address GitHub gave for it.
    if (m.type === 'openRun') return Number.isSafeInteger(m.id) ? this.actions.openRun(m.id) : undefined;
    if (m.type === 'hideRun') return this.actions.hideRun(m.id, m.attempt);

    const v = (from && this.views.get(from)) ?? [...this.views.values()][0];
    if (!v) return;
    if (m.type === 'revealRepo') {
      const root = m.root !== undefined ? norm(m.root) : v.session?.root;
      if (root) await vscode.commands.executeCommand('revealInExplorer', vscode.Uri.file(this.explorerFolder(root)));
      return;
    }
    if (m.type === 'openRemote') {
      // The log toolbar's: the tab's repository. fixedRoot follows a switch as soon as it is asked
      // for, while the session (and what the tab knows) follow only once the new one has started.
      const root = v.fixedRoot ?? v.session?.root;
      if (root && this.repos.includes(root)) await this.openRemote(root);
      return;
    }
    if (m.type === 'searchRepos') return typeof m.query === 'string' && Number.isSafeInteger(m.seq) ? this.searchRepos(m.query.trim(), m.seq, v) : undefined;
    // No repository yet (none found, or git init since): Refresh looks again.
    if (m.type === 'refresh' && !v.session) {
      await this.discover();
      await this.bind(v, v.fixedRoot ?? this.active);
      return;
    }
    switch (m.type) {
      case 'ready':
        v.webview.postMessage(this.settings());
        if (v.mode === 'sidebar') v.reply(this.actionsMessage());
        await this.discover();
        await this.bind(v, v.fixedRoot ?? v.session?.root ?? this.active);
        return;
      case 'setRepo': {
        const root = norm(m.root);
        if (v.fixedRoot) {
          // A log tab switching repository becomes that repository's tab.
          const panel = this.editors.get(v.fixedRoot);
          if (panel && !this.editors.has(root)) {
            this.editors.delete(v.fixedRoot);
            this.editors.set(root, panel);
            v.fixedRoot = root;
            panel.title = this.tabTitle(root);
            panel.iconPath = this.tabIcon(root);
          } else if (panel) {
            // That repository has its own tab: go there, and this tab's list shows its own again.
            this.postRepos(v);
            this.editors.get(root)!.reveal();
            await this.follow(root);
            return;
          }
        } else {
          this.active = root;
          await this.ctx.workspaceState.update(REPO_KEY, root);
        }
        await this.bind(v, root);
        if (v.fixedRoot) await this.follow(root);
        if (m.openLog) await this.openLogFor(root);
        return;
      }
      case 'openLog': {
        const root = v.session?.root ?? this.active;
        // Revealing a branch's tip from the side bar keeps the keyboard there, so arrow keys go on
        // walking the branch list.
        if (root) await this.openLogFor(root, m.filter, m.reveal, !!m.reveal, m.review !== false);
        return;
      }
    }
    // Always answered, so the form never waits: no repository shown commits nothing.
    if (m.type === 'commit') {
      const session = v.session;
      const ok = !!session && (await session.commitStaged(m.root, m.message, m.mode, m.head));
      v.reply({ type: 'committed', ok });
      // An open review of the uncommitted files shows them as they are now; the keyboard stays in the log.
      if (ok) await this.filesChanged(session!, true, () => this.views.has(v.webview) && v.focus?.());
      return;
    }
    if (v.session) {
      const session = v.session;
      const reply = v.reply;
      const others = (msg: ToView) => {
        for (const o of this.views.values()) if (o !== v && o.session === session) o.webview.postMessage(msg);
      };
      const review: ReviewOpener = () => {
        const ticket = this.reviewTab.reserve();
        return (title, resources, focus = false, local) =>
          // A view closed meanwhile gets no keyboard back.
          this.reviewTab.open({ ticket, title, resources, focus, local, logColumn: v.column?.(), refocus: () => this.views.has(v.webview) && v.focus?.() });
      };
      await session.handle(m, this.diffColumn(v), reply, others, review);
    }
  }

  /** Opens a repository's log tab and hands it a filter or a commit to show (`review`: in the review tab too). */
  private async openLogFor(root: string, filter?: LogFilter, reveal?: string, preserveFocus = false, review = true): Promise<void> {
    const existed = this.editors.has(root);
    const tab = await this.openInEditor(root, preserveFocus);
    if (!tab) return;
    if (existed && tab.session) {
      // A reveal still waiting for the tab's first load is older than this one: drop it, or it
      // would come after this one (a click's select-only after a double click's review).
      if (reveal) tab.pendingReveal = undefined;
      // In order: the filter first (the webview reloads and keeps a pending reveal across it).
      if (filter) tab.webview.postMessage({ type: 'setFilter', filter } satisfies ToView);
      if (reveal) tab.webview.postMessage({ type: 'reveal', hash: reveal, review } satisfies ToView);
    } else {
      tab.pendingFilter = filter;
      tab.pendingReveal = reveal ? { hash: reveal, review } : undefined;
    }
  }

  // ------------------------------------------------------------- commands

  /** The repository holding a file, added to the list if it wasn't there yet. */
  private async repoOf(target: vscode.Uri): Promise<string | undefined> {
    if (target.scheme !== 'file') return undefined;
    const top = await Git.toplevel(path.dirname(target.fsPath), this.gitBin());
    if (!top) {
      vscode.window.showInformationMessage('Not inside a Git repository.');
      return undefined;
    }
    const root = norm(top);
    if (!this.repos.includes(root)) {
      if (!(await this.allowed(root))) {
        vscode.window.showInformationMessage('Git Spirit only opens repositories inside the workspace.');
        return undefined;
      }
      this.addRepo(root);
      await this.session(root);
    }
    return root;
  }

  /**
   * The repository, revision and file of a file version Git Spirit shows (a side of the review tab),
   * when it belongs to a repository of this workspace.
   */
  private revisionOf(uri: vscode.Uri | undefined): { root: string; ref: string; file: string; change?: Change } | undefined {
    const r = uri && readRevision(uri);
    if (!r) return undefined;
    const root = norm(r.root);
    if (!this.repos.includes(root)) return undefined;
    const { ref, file } = r;
    // The change only when every part of it is sound; the rest of the URI still works without it.
    const c = r.query.change as { base?: unknown; renamedFrom?: unknown } | undefined;
    const change = c && typeof c.base === 'string' && isSafeRev(c.base) && (c.renamedFrom === undefined || isRepoPath(c.renamedFrom))
      ? { base: c.base, ...(c.renamedFrom ? { renamedFrom: c.renamedFrom } : {}) }
      : undefined;
    return { root, ref, file, change };
  }

  /** Applies the change of one file shown in the review tab to the working tree. */
  async cherryPickFile(uri: vscode.Uri | undefined): Promise<void> {
    const r = this.revisionOf(uri ?? vscode.window.activeTextEditor?.document.uri);
    if (!r || r.ref === INDEX) return notACommitVersion('cherry-pick');
    if (!r.change) {
      vscode.window.showInformationMessage('Cherry-pick a file from the right side of its diff: the version the change led to.');
      return;
    }
    await (await this.session(r.root)).applyFileChange(r.change.base, r.ref, r.file, r.change.renamedFrom);
  }

  // ------------------------------------------------ uncommitted changes in review

  /**
   * The uncommitted file a command from the review tab acts on: a side of a diff the review of
   * uncommitted changes shows, the one the menu was opened on; from a file's header button, its
   * right side (its left one for a deletion). Without one, the file in front of the tab. Any other
   * file is refused: the menus' context keys are the window's, so a command may come from another
   * editor. `layer`: the change of that side.
   */
  private localFileOf(arg: unknown): { root: string; file: string; layer: Layer } | undefined {
    const root = this.reviewTab.local;
    const fromMenu = arg instanceof vscode.Uri && (arg.scheme === SCHEME || arg.scheme === 'file');
    const uri = fromMenu ? arg : this.reviewTab.active ? vscode.window.activeTextEditor?.document.uri : undefined;
    const found = root && uri && this.reviewTab.shows(uri) ? this.localSide(root, uri) : undefined;
    if (!found) vscode.window.showInformationMessage('Git Spirit acts on the files of the review of uncommitted changes: right-click inside one of its diffs.');
    return found;
  }

  private localSide(root: string, uri: vscode.Uri): { root: string; file: string; layer: Layer } | undefined {
    if (uri.scheme === SCHEME) {
      const r = readRevision(uri);
      const layer = r?.query.layer;
      if (!r || norm(r.root) !== root || (layer !== 'staged' && layer !== 'unstaged')) return undefined;
      return { root, file: r.file, layer };
    }
    // The working copy: the unstaged diff's right side.
    const file = path.relative(root, uri.fsPath).split(path.sep).join('/');
    return isRepoPath(file) ? { root, file, layer: 'unstaged' } : undefined;
  }

  async stageFile(arg: unknown): Promise<void> {
    const f = this.localFileOf(arg);
    if (f) await (await this.session(f.root)).stageFile(f.file);
  }

  async unstageFile(arg: unknown): Promise<void> {
    const f = this.localFileOf(arg);
    if (f) await (await this.session(f.root)).unstageFile(f.file);
  }

  /** The file's header button: what its block shows moves to the other block. */
  async toggleStaged(arg: unknown): Promise<void> {
    const f = this.localFileOf(arg);
    if (!f) return;
    const session = await this.session(f.root);
    await (f.layer === 'unstaged' ? session.stageFile(f.file) : session.unstageFile(f.file));
  }

  async stageAll(): Promise<void> {
    const root = this.localRoot();
    if (root) await (await this.session(root)).stageAll();
  }

  async unstageAll(): Promise<void> {
    const root = this.localRoot();
    if (root) await (await this.session(root)).unstageAll();
  }

  /** The repository whose uncommitted changes the review tab shows; says so when it shows none. */
  private localRoot(): string | undefined {
    const root = this.reviewTab.local;
    if (!root) vscode.window.showInformationMessage('Git Spirit stages and unstages all files from the review of uncommitted changes.');
    return root;
  }

  /**
   * Drops the unstaged change of a file. Not from its staged block: that change shows in the other
   * block, and the user would discard what they don't see.
   */
  async discardFile(arg: unknown): Promise<void> {
    const f = this.localFileOf(arg);
    if (!f) return;
    if (f.layer === 'staged') {
      vscode.window.showInformationMessage(`Discard drops unstaged changes: use it on ${f.file} in the unstaged block.`);
      return;
    }
    await (await this.session(f.root)).discardFile(f.file);
  }

  async stashFile(arg: unknown): Promise<void> {
    const f = this.localFileOf(arg);
    if (f) await (await this.session(f.root)).stashFile(f.file);
  }

  /** Opens the working copy, which the staged change shows only as its read-only index version. */
  async openWorkingFile(arg: unknown): Promise<void> {
    const f = this.localFileOf(arg);
    if (!f) return;
    const uri = vscode.Uri.file(path.join(f.root, f.file));
    try {
      await vscode.workspace.fs.stat(uri);
    } catch {
      vscode.window.showInformationMessage(`${f.file} is deleted in the working tree: there is no file to open.`);
      return;
    }
    await vscode.commands.executeCommand('vscode.open', uri, { preview: false });
  }

  async commentOnFile(arg: unknown): Promise<void> {
    const f = this.localFileOf(arg);
    if (f) await this.comments.commentOnFile(f.root, f.file, f.layer);
  }

  /**
   * git-spirit.reviewHasUnstaged and git-spirit.reviewHasStaged: whether the repository the review
   * of uncommitted changes shows has files Stage All or Unstage All would act on, for its title
   * buttons. Files in conflict count for neither: those buttons leave them alone.
   */
  private async syncReviewState(): Promise<void> {
    const run = ++this.reviewStateRun;
    const local = this.reviewTab.active ? this.reviewTab.local : undefined;
    const files = local ? await this.sessions.get(local)?.git.uncommitted().catch(() => undefined) : undefined;
    const settled = [...(files?.values() ?? [])].filter((f) => !f.conflicted);
    if (run !== this.reviewStateRun) return;
    void vscode.commands.executeCommand('setContext', 'git-spirit.reviewHasUnstaged', settled.some((f) => !!f.unstaged));
    void vscode.commands.executeCommand('setContext', 'git-spirit.reviewHasStaged', settled.some((f) => !!f.staged));
  }

  /** Opens a file version from the review tab in an editor of its own; the working copy as it is. */
  async openRevision(uri: vscode.Uri | undefined): Promise<void> {
    const target = uri ?? vscode.window.activeTextEditor?.document.uri;
    if (target && (target.scheme === 'file' || this.revisionOf(target))) await vscode.window.showTextDocument(target, { preview: true });
  }

  /** Replaces the working copy of a file with the version shown in the review tab. */
  async restoreRevision(uri: vscode.Uri | undefined): Promise<void> {
    const r = this.revisionOf(uri ?? vscode.window.activeTextEditor?.document.uri);
    if (r && r.ref !== INDEX) await (await this.session(r.root)).restoreFile(r.ref, r.file);
    else notACommitVersion('restore');
  }

  /** History of a file (following renames) or a folder; also of a file version from the review tab. */
  async showFileHistory(uri: vscode.Uri | undefined): Promise<void> {
    const target = uri ?? vscode.window.activeTextEditor?.document.uri;
    if (!target) return;
    const revision = this.revisionOf(target);
    if (revision) return this.openLogFor(revision.root, { paths: [revision.file], follow: true });
    const root = await this.repoOf(target);
    if (!root) return;
    const rel = path.relative(root, target.fsPath) || '.';
    let isFile = false;
    try {
      isFile = (await vscode.workspace.fs.stat(target)).type === vscode.FileType.File;
    } catch {
      /* deleted: plain path history */
    }
    await this.openLogFor(root, isFile ? { paths: [rel], follow: true } : { paths: [rel] });
  }

  /** History of the selected lines (or the line under the cursor) of the active editor. */
  async showLineHistory(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) return;
    const root = await this.repoOf(editor.document.uri);
    if (!root) return;
    const sel = editor.selection;
    const start = Math.min(sel.start.line, sel.end.line) + 1;
    // A selection ending at column 0 of the next line doesn't include that line.
    const endLine = Math.max(sel.start.line, sel.end.line) + 1 - (sel.end.character === 0 && sel.end.line > sel.start.line ? 1 : 0);
    const file = path.relative(root, editor.document.uri.fsPath).split(path.sep).join('/');
    // git log -L numbers lines as HEAD has them: map the editor's lines over any edits since.
    const lines = await new Git(root, this.gitBin()).linesInHead(file, editor.document.getText(), start, Math.max(start, endLine));
    if (lines === 'untracked' || lines === 'uncommitted') {
      vscode.window.showInformationMessage(lines === 'untracked' ? `${path.basename(file)} isn't committed yet: it has no history.` : 'These lines are not committed yet: they have no history.');
      return;
    }
    await this.openLogFor(root, { lines: { path: file, ...lines } });
  }

  /** Brings up a repository's log at a commit (from blame annotations). */
  async revealCommit(root: string, hash: string): Promise<void> {
    if (!/^[0-9a-f]{40}$/.test(hash)) return;
    let r = norm(root);
    if (!this.repos.includes(r)) {
      // Blame works on any workspace file; its repository may not be listed yet.
      if (!(await this.allowed(r))) return;
      this.addRepo(r);
      this.summaryChanged();
    }
    // The commit may be hidden by whatever filter the log has: clear it.
    await this.openLogFor(r, {}, hash);
  }

  async reload(): Promise<void> {
    await this.discover();
    if (!this.repos.length) {
      vscode.window.showInformationMessage('Git Spirit: no Git repository in this workspace.');
      return;
    }
    for (const v of this.views.values()) if (!v.session) await this.bind(v, v.fixedRoot ?? this.active);
    this.actions.refresh();
    await Promise.all([...this.sessions.values()].filter((s) => this.visible(s)).map((s) => s.reload()));
    // The repository list too (branch, ↑↓, the dot), a few at a time: without VS Code's Git, or
    // with its auto refresh off, nothing else tells Git Spirit about files edited there.
    void mapLimit([...this.sessions.values()].filter((s) => !this.visible(s)), SESSION_STARTS, (s) => s.loadState().catch(() => undefined));
  }

  /** A log tab VS Code restored after a reload. */
  restoreEditor(panel: vscode.WebviewPanel, state: unknown): void {
    const root = typeof (state as { root?: unknown })?.root === 'string' ? norm((state as { root: string }).root) : undefined;
    const target = root ?? this.active ?? this.repos[0];
    if (!target || this.editors.has(target)) {
      panel.dispose();
      return;
    }
    panel.iconPath = this.tabIcon(target);
    panel.title = this.tabTitle(target);
    this.editors.set(target, panel);
    panel.onDidDispose(() => this.forgetEditor(panel));
    this.followWhenActive(panel);
    this.attachPanel(panel, target);
  }
}

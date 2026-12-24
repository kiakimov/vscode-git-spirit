import * as vscode from 'vscode';
import { openWebPage } from './browser';
import type { ActionGroup } from './protocol';
import { ApiRun, attemptKey, FinishWatch, githubRepo, isFailure, isGithubPage, isMine, latestRuns, runState, toActionRun, WINDOWS } from './runs';
import { mapLimit } from './session';

const API = 'https://api.github.com';
/** How often a repository is asked again: soon while a run is under way, less often otherwise. */
const BUSY_EVERY = 15_000;
const IDLE_EVERY = 60_000;
/** Coming back to the window or the side bar asks again, but not more often than this. */
const FRESH = 5_000;
const PARALLEL = 4;
const TIMEOUT = 20_000;
/** More runs finishing at once than this are told about in one notification. */
const MANY = 3;
/** The runs the user hid from the side bar, kept for the workspace. */
const HIDDEN_KEY = 'git-spirit.githubActions.hidden';
/** Hidden runs kept. The oldest hidden is dropped first; still listed by GitHub, it would show again. */
const HIDDEN_MAX = 500;

/** What the monitor needs from the provider. */
export interface ActionsHost {
  readonly log: vscode.LogOutputChannel;
  /** The repositories Git Spirit found in the workspace. */
  roots(): string[];
  /** A repository's web address on its default remote. */
  webUrl(root: string): Promise<string | undefined>;
  /** The side bar view is on screen. */
  shown(): boolean;
  /** The runs to list changed. */
  changed(): void;
  /** Where the hidden runs are kept: the workspace state. */
  readonly store: vscode.Memento;
}

/** One GitHub repository Git Spirit watches: several workspace repositories (worktrees) may share it. */
interface Watched {
  /** owner/repo, in lower case. */
  key: string;
  /** The workspace's repositories with it as their remote. */
  roots: string[];
  /** GitHub's ETag for the last answer: an unchanged list costs none of the hourly requests. */
  etag?: string;
  runs: ApiRun[];
  watch: FinishWatch;
  /** When it is next asked, and when it last was, in ms. */
  next: number;
  last: number;
  /** GitHub refused it (no access, Actions off): not asked again until a reload. */
  skipped?: boolean;
}

function settings() {
  const c = vscode.workspace.getConfiguration('git-spirit.githubActions');
  return {
    enabled: c.get<boolean>('enabled', false),
    window: WINDOWS[c.get<string>('window', '1h')] ?? WINDOWS['1h'],
    lastSuccess: c.get<boolean>('showLastSuccess', false),
    failure: c.get<boolean>('notifyOnFailure', true),
    success: c.get<boolean>('notifyOnSuccess', false),
    onlyMine: c.get<boolean>('notifyOnlyMine', false),
  };
}

/**
 * Watches the GitHub Actions runs of the workspace's repositories hosted on github.com, through
 * the GitHub account the user signed in to VS Code with: the side bar lists them, and finished
 * runs are told about if the user asks for it.
 */
export class ActionsMonitor implements vscode.Disposable {
  /** The runs the side bar lists. */
  groups: ActionGroup[] = [];
  private session?: vscode.AuthenticationSession;
  private watched = new Map<string, Watched>();
  /** Each repository's owner/repo on github.com, or undefined when it is not there. */
  private slugs = new Map<string, string | undefined>();
  private timer?: NodeJS.Timeout;
  private polling = false;
  /** GitHub's rate limit was hit: nothing is asked before then (ms). */
  private pausedUntil = 0;
  /** Bumped by every restart (and a refused sign-in), so the answers of an older one are dropped. */
  private gen = 0;
  /** Bumped by every look at the repositories' remotes: only the latest one is kept. */
  private syncs = 0;
  /** Reload asked to try the repositories GitHub refused again, once their remotes are read again. */
  private retrySkipped = false;
  private disposed = false;
  /** The sign-in was offered once since the feature was turned on: not again on every restart. */
  private offeredSignIn = false;
  private refusedShown = false;
  /** Attempts the user hid (`runKey`), oldest first: a re-run, or a newer run, is listed again. */
  private readonly hidden: Set<string>;
  private readonly disposables: vscode.Disposable[];

  constructor(private readonly host: ActionsHost) {
    this.hidden = new Set(host.store.get<string[]>(HIDDEN_KEY) ?? []);
    this.disposables = [
      // Other extensions' GitHub sign-ins change the sessions too: start over only when the one Git Spirit would use changed.
      vscode.authentication.onDidChangeSessions(async (e) => {
        if (e.provider.id !== 'github' || !settings().enabled) return;
        const now = await vscode.authentication.getSession('github', ['repo'], { silent: true }).then(undefined, () => undefined);
        if (now?.accessToken !== this.session?.accessToken) void this.restart();
      }),
      vscode.window.onDidChangeWindowState((w) => this.kick(w.focused)),
    ];
  }

  dispose(): void {
    this.disposed = true;
    this.gen++;
    this.session = undefined;
    if (this.timer) clearTimeout(this.timer);
    this.disposables.forEach((d) => d.dispose());
  }

  /** Signs in (`signIn`: asks for it, or for a new sign-in) and starts watching, or stops when the feature is off. */
  async restart(signIn?: 'ask' | 'force'): Promise<void> {
    if (this.disposed) return;
    const gen = ++this.gen;
    if (this.timer) clearTimeout(this.timer);
    this.watched.clear();
    this.slugs.clear();
    this.session = undefined;
    if (!settings().enabled) {
      this.setGroups([]);
      return;
    }
    const session = await this.signIn(signIn);
    if (gen !== this.gen) return;
    this.session = session;
    if (!session) {
      this.setGroups([]);
      return;
    }
    this.refusedShown = false;
    await this.syncRepos(gen);
    if (gen === this.gen) this.kick();
  }

  configChanged(e: vscode.ConfigurationChangeEvent): void {
    if (e.affectsConfiguration('git-spirit.githubActions.enabled')) {
      this.offeredSignIn = false;
      void this.restart();
    } else if (e.affectsConfiguration('git-spirit.githubActions')) {
      // Another window, or notifications turned on or off (which keeps asking in the background, or stops).
      this.kick();
    }
  }

  /** The workspace's repositories changed: watch the GitHub ones among them. */
  async reposChanged(): Promise<void> {
    if (!this.session) return;
    const gen = this.gen;
    await this.syncRepos(gen);
    if (gen === this.gen) this.kick();
  }

  /**
   * Reload: remotes are read again, then every repository is asked now, those GitHub refused
   * too. Nothing is asked before the remotes are read: a replaced origin is not asked once more.
   */
  refresh(): void {
    if (!this.session) return;
    this.slugs.clear();
    this.retrySkipped = true;
    void this.reposChanged();
  }

  /**
   * Lists the runs again (finished ones age out) and asks GitHub for the repositories due.
   * `fresh`: the user is back (the window, the side bar): ask now, unless just asked.
   */
  kick(fresh = false): void {
    if (!this.session) return;
    this.regroup();
    if (fresh) for (const w of this.watched.values()) w.next = Math.min(w.next, w.last + FRESH);
    this.schedule(0);
  }

  /** Opens a listed run in the browser: the log of its failed job when it failed. */
  async openRun(id: number): Promise<void> {
    for (const w of this.watched.values()) {
      const run = w.runs.find((r) => r.id === id);
      if (run) return this.open(w, run);
    }
  }

  /**
   * Takes a run off the side bar before it ages out: the attempt the side bar lists, which a
   * newer answer from GitHub may already have replaced. A re-run shows again.
   */
  async hideRun(id: number, attempt: number): Promise<void> {
    // Strict comparison against what was listed: a webview's message is untrusted.
    if (!this.groups.some((g) => g.runs.some((r) => r.id === id && r.attempt === attempt))) return;
    this.hidden.add(attemptKey(id, attempt));
    if (this.hidden.size > HIDDEN_MAX) this.hidden.delete(this.hidden.values().next().value!);
    this.regroup();
    await this.host.store.update(HIDDEN_KEY, [...this.hidden]);
  }

  private async signIn(mode?: 'ask' | 'force'): Promise<vscode.AuthenticationSession | undefined> {
    const scopes = ['repo'];
    try {
      if (mode === 'force') return await vscode.authentication.getSession('github', scopes, { forceNewSession: { detail: 'Git Spirit lists the GitHub Actions runs of your repositories.' } });
      if (mode === 'ask') return await vscode.authentication.getSession('github', scopes, { createIfNone: true });
      const session = await vscode.authentication.getSession('github', scopes, { silent: true });
      if (session || this.offeredSignIn) return session;
      this.offeredSignIn = true;
      void vscode.window.showInformationMessage('Git Spirit: sign in to GitHub to see the GitHub Actions runs of your repositories.', 'Sign In').then((b) => b && this.restart('ask'), (e) => this.warn('sign-in', e));
    } catch (e) {
      this.host.log.warn(`GitHub sign-in: ${e instanceof Error ? e.message : e}`);
    }
    return undefined;
  }

  /** Watches one entry per GitHub repository of the workspace, keeping what is known of those already watched. */
  private async syncRepos(gen: number): Promise<void> {
    const sync = ++this.syncs;
    const roots = this.host.roots();
    const slugs = new Map(this.slugs);
    await mapLimit(
      roots.filter((r) => !slugs.has(r)),
      PARALLEL,
      async (root) => {
        const web = await this.host.webUrl(root).catch(() => undefined);
        slugs.set(root, web ? githubRepo(web) : undefined);
      },
    );
    // A later look, or a restart, knows better: this one's answers are dropped.
    if (gen !== this.gen || sync !== this.syncs) return;
    this.slugs = slugs;
    const byKey = new Map<string, string[]>();
    for (const root of roots) {
      const key = slugs.get(root);
      if (key) byKey.set(key, [...(byKey.get(key) ?? []), root]);
    }
    const watched = new Map<string, Watched>();
    for (const [key, rs] of byKey) {
      const had = this.watched.get(key);
      if (had) had.roots = rs;
      watched.set(key, had ?? { key, roots: rs, runs: [], watch: new FinishWatch(Date.now()), next: 0, last: 0 });
    }
    if (this.retrySkipped) {
      this.retrySkipped = false;
      for (const w of watched.values()) {
        w.skipped = false;
        w.next = 0;
      }
    }
    this.watched = watched;
  }

  /** Asks in the background only when finished runs are to be told about; otherwise while the side bar is on screen. */
  private active(): boolean {
    const s = settings();
    return !!this.session && (s.failure || s.success || (this.host.shown() && vscode.window.state.focused));
  }

  private schedule(delay: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.disposed || !this.active() || this.polling) return;
    this.timer = setTimeout(() => void this.tick().catch((e) => this.warn('poll', e)), Math.max(delay, this.pausedUntil - Date.now(), 0));
  }

  /** Nothing more is asked in this round: restarted, signed out, out of view, or GitHub's rate limit hit. */
  private stopped(gen: number): boolean {
    return gen !== this.gen || !this.active() || Date.now() < this.pausedUntil;
  }

  private async tick(): Promise<void> {
    const gen = this.gen;
    const token = this.session?.accessToken;
    if (!token || this.polling) return;
    if (this.stopped(gen)) {
      // A timer may fire a moment before GitHub's wait ends: try again then, or asking would stop for good.
      if (gen === this.gen && Date.now() < this.pausedUntil) this.schedule(0);
      return;
    }
    this.polling = true;
    try {
      const now = Date.now();
      const due = [...this.watched.values()].filter((w) => !w.skipped && w.next <= now);
      const finished: { w: Watched; run: ApiRun }[] = [];
      await mapLimit(due, PARALLEL, async (w) => {
        for (const run of await this.poll(w, token, gen)) finished.push({ w, run });
      });
      if (gen !== this.gen) return;
      this.regroup();
      this.tell(finished);
    } finally {
      this.polling = false;
      // Restarted meanwhile: the new start's repositories are asked, as its kick could not while this round ran.
      if (!this.disposed) {
        const next = Math.min(...[...this.watched.values()].filter((w) => !w.skipped).map((w) => w.next));
        if (Number.isFinite(next)) this.schedule(next - Date.now());
      }
    }
  }

  /** Asks GitHub for a repository's latest runs; returns those that finished since it was last asked. */
  private async poll(w: Watched, token: string, gen: number): Promise<ApiRun[]> {
    // Checked before every request: a 401 or a rate limit in this round stops the rest of it.
    if (this.stopped(gen)) return [];
    w.last = Date.now();
    const running = () => w.runs.some((r) => r.status !== 'completed');
    w.next = w.last + (running() ? BUSY_EVERY : IDLE_EVERY);
    try {
      const res = await this.get(`/repos/${w.key}/actions/runs?per_page=100`, token, w.etag);
      if (gen !== this.gen || res.status === 304 || !this.usable(res)) return [];
      if (res.status >= 500 || res.status === 408) {
        // A passing failure of GitHub: what is listed stays, and the repository is asked again on schedule.
        this.host.log.warn(`GitHub Actions ${w.key}: GitHub answered ${res.status}; asking again later.`);
        return [];
      }
      if (!res.ok) {
        // What it listed can't be brought up to date: a run shown as under way would blink for good.
        w.skipped = true;
        w.runs = [];
        w.etag = undefined;
        this.host.log.warn(`GitHub Actions ${w.key}: GitHub answered ${res.status}; not asked again until Reload.`);
        return [];
      }
      const body = (await res.json()) as { workflow_runs?: ApiRun[] };
      if (gen !== this.gen) return [];
      w.etag = res.headers.get('etag') ?? undefined;
      w.runs = body.workflow_runs ?? [];
      w.next = Date.now() + (running() ? BUSY_EVERY : IDLE_EVERY);
      return w.watch.update(w.runs);
    } catch (e) {
      this.warn(w.key, e);
      return [];
    }
  }

  /** False for a refused sign-in or a rate limit, which stop all asking. */
  private usable(res: Response): boolean {
    if (res.status === 401) {
      this.refused();
      return false;
    }
    return !this.limited(res);
  }

  private warn(what: string, e: unknown): void {
    this.host.log.warn(`GitHub Actions ${what}: ${e instanceof Error ? e.message : e}`);
  }

  private get(api: string, token: string, etag?: string): Promise<Response> {
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'git-spirit',
    };
    if (etag) headers['If-None-Match'] = etag;
    return fetch(API + api, { headers, signal: AbortSignal.timeout(TIMEOUT) });
  }

  /** GitHub's rate limit was hit: wait for it to reset. */
  private limited(res: Response): boolean {
    if (res.status !== 403 && res.status !== 429) return false;
    const retry = Number(res.headers.get('retry-after'));
    const reset = Number(res.headers.get('x-ratelimit-reset'));
    if (res.headers.get('x-ratelimit-remaining') !== '0' && !retry) return false;
    // Several answers of one round may say so: the latest end wins, never an earlier one.
    const until = retry ? Date.now() + retry * 1000 : reset ? reset * 1000 : Date.now() + IDLE_EVERY;
    this.pausedUntil = Math.max(this.pausedUntil, until);
    this.host.log.warn(`GitHub Actions: rate limit reached; asking again at ${new Date(this.pausedUntil).toLocaleTimeString()}.`);
    return true;
  }

  /** GitHub refused the sign-in (revoked, expired): stop, drop what this round still brings, and offer a new one once. */
  private refused(): void {
    this.gen++;
    this.session = undefined;
    this.watched.clear();
    this.slugs.clear();
    if (this.timer) clearTimeout(this.timer);
    this.setGroups([]);
    if (this.refusedShown) return;
    this.refusedShown = true;
    void vscode.window.showWarningMessage('Git Spirit: GitHub refused the sign-in. Sign in again to see GitHub Actions runs.', 'Sign In').then((b) => b && this.restart('force'), (e) => this.warn('sign-in', e));
  }

  private regroup(): void {
    const { window, lastSuccess } = settings();
    const now = Date.now();
    // Repositories with no runs to list too: the side bar groups by the repositories watched, not by those with runs.
    const groups = [...this.watched.values()]
      .map((w) => ({ key: w.key, roots: w.roots, runs: latestRuns(w.runs, now, window, lastSuccess, this.hidden).map(toActionRun) }))
      .sort((a, b) => a.key.localeCompare(b.key));
    this.setGroups(groups);
  }

  private setGroups(groups: ActionGroup[]): void {
    if (JSON.stringify(groups) === JSON.stringify(this.groups)) return;
    this.groups = groups;
    this.host.changed();
  }

  /** Tells the user about the finished runs they asked to hear about. */
  private tell(finished: { w: Watched; run: ApiRun }[]): void {
    const s = settings();
    const me = this.session?.account.label;
    const told = finished.filter(({ run }) => {
      const failed = isFailure(run.conclusion);
      const wanted = failed ? s.failure : run.conclusion === 'success' && s.success;
      return wanted && (!s.onlyMine || isMine(run, me));
    });
    const text = ({ w, run }: { w: Watched; run: ApiRun }) => `${w.key} · ${run.head_branch ?? ''} · ${run.name ?? 'workflow'} ${isFailure(run.conclusion) ? 'failed' : 'succeeded'}`;
    for (const f of told) this.host.log.info(`GitHub Actions: ${text(f)} (${f.run.html_url})`);
    if (told.length > MANY) {
      const failed = told.filter(({ run }) => isFailure(run.conclusion)).length;
      const parts = [failed && `${failed} failed`, told.length - failed && `${told.length - failed} succeeded`].filter(Boolean).join(', ');
      void notify(failed > 0, `GitHub Actions: ${told.length} runs finished: ${parts}.`, 'Show').then(
        (b) => b && vscode.commands.executeCommand('git-spirit.branches.focus'),
        (e) => this.warn('notification', e),
      );
      return;
    }
    for (const f of told) {
      void notify(isFailure(f.run.conclusion), `GitHub Actions: ${text(f)}`, 'Open').then(
        (b) => (b ? this.open(f.w, f.run) : undefined),
        (e) => this.warn('notification', e),
      ).then(undefined, (e) => this.warn(f.w.key, e));
    }
  }

  private async open(w: Watched, run: ApiRun): Promise<void> {
    let url = run.html_url;
    const token = this.session?.accessToken;
    // The failed job's log needs one more request: not while GitHub's rate limit lasts.
    if (runState(run) === 'failed' && token && Date.now() >= this.pausedUntil) {
      try {
        const res = await this.get(`/repos/${w.key}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`, token);
        if (res.ok) {
          const jobs = ((await res.json()) as { jobs?: { conclusion: string | null; html_url: string }[] }).jobs ?? [];
          url = jobs.find((j) => isFailure(j.conclusion))?.html_url ?? url;
        } else this.usable(res);
      } catch (e) {
        this.warn(w.key, e);
      }
    }
    if (isGithubPage(url)) await openWebPage(url);
  }
}

/** A failure as an error, anything else as information. */
function notify(failed: boolean, message: string, button: string): Thenable<string | undefined> {
  return failed ? vscode.window.showErrorMessage(message, button) : vscode.window.showInformationMessage(message, button);
}

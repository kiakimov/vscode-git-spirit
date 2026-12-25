// GitHub Actions runs: which ones the side bar lists, and which ones finished. No vscode here, for the tests.
import type { ActionRun } from './protocol';

/** The fields Git Spirit reads of a workflow run in GitHub's REST API. */
export interface ApiRun {
  id: number;
  /** The workflow's name. */
  name?: string | null;
  /** The commit message or pull request title GitHub shows for the run. */
  display_title?: string | null;
  workflow_id: number;
  head_branch: string | null;
  /** requested, queued, waiting, pending, in_progress or completed. */
  status: string | null;
  /** Set once completed: success, failure, cancelled, timed_out… */
  conclusion: string | null;
  run_attempt?: number;
  /** When this attempt started: later than created_at for a re-run. */
  run_started_at?: string | null;
  created_at: string;
  updated_at: string;
  html_url: string;
  actor?: { login: string } | null;
  triggering_actor?: { login: string } | null;
}

/** How long a finished run stays listed, by the git-spirit.githubActions.window setting. */
export const WINDOWS: Record<string, number> = {
  '15m': 15 * 60_000,
  '1h': 60 * 60_000,
  '6h': 6 * 60 * 60_000,
  '24h': 24 * 60 * 60_000,
};

/** GitHub cancels a workflow run after 35 days, waiting and approval included: none finishes later. */
const MAX_RUN = 35 * 24 * 60 * 60_000;

/**
 * When a run last changed, in ms: when it finished, once completed. GitHub also changes
 * `updated_at` of a run finished months ago (seen over 90 days after it ran), so a time
 * later than the run could have lasted is not taken.
 */
function finishedAt(run: ApiRun): number {
  return Math.min(Date.parse(run.updated_at), Date.parse(run.run_started_at || run.created_at) + MAX_RUN);
}

const FAILED = new Set(['failure', 'timed_out', 'startup_failure']);

/** A run or job that ended in a failure worth a look (not one cancelled or skipped). */
export function isFailure(conclusion: string | null | undefined): boolean {
  return FAILED.has(conclusion ?? '');
}

/** One attempt of a run: a re-run is a new attempt of the same run. */
export function runKey(run: ApiRun): string {
  return attemptKey(run.id, run.run_attempt ?? 1);
}

export function attemptKey(id: number, attempt: number): string {
  return `${id}:${attempt}`;
}

export function runState(run: ApiRun): ActionRun['state'] {
  if (run.status !== 'completed') return 'running';
  return isFailure(run.conclusion) ? 'failed' : 'done';
}

/**
 * The runs to list: the latest of each branch and workflow, unless it finished longer than
 * `windowMs` ago. Running first, then failed, then the rest; the most recently changed first.
 * `lastSuccess`: the most recent of them that succeeded is listed whenever it finished, so the
 * repository's last green run stays in view. `hidden`: attempts the user hid (by `runKey`); an
 * older run of the same branch and workflow doesn't take a hidden one's place.
 */
export function latestRuns(runs: ApiRun[], now: number, windowMs: number, lastSuccess = false, hidden: ReadonlySet<string> = new Set()): ApiRun[] {
  const latest = new Map<string, ApiRun>();
  for (const run of runs) {
    const key = `${run.head_branch ?? ''}\0${run.workflow_id}`;
    const had = latest.get(key);
    const newer = !had || Date.parse(run.created_at) > Date.parse(had.created_at) || (run.created_at === had.created_at && run.id > had.id);
    if (newer) latest.set(key, run);
  }
  const green = lastSuccess
    ? [...latest.values()].filter((run) => run.conclusion === 'success').sort((a, b) => finishedAt(b) - finishedAt(a))[0]
    : undefined;
  const rank = { running: 0, failed: 1, done: 2 };
  return [...latest.values()]
    .filter((run) => !hidden.has(runKey(run)) && (run === green || run.status !== 'completed' || now - finishedAt(run) <= windowMs))
    .sort((a, b) => rank[runState(a)] - rank[runState(b)] || finishedAt(b) - finishedAt(a));
}

export function toActionRun(run: ApiRun): ActionRun {
  return {
    id: run.id,
    attempt: run.run_attempt ?? 1,
    branch: run.head_branch ?? '',
    workflow: run.name || `Workflow ${run.workflow_id}`,
    state: runState(run),
    status: run.status === 'completed' ? run.conclusion ?? 'completed' : run.status ?? 'queued',
    started: Math.floor(Date.parse(run.run_started_at || run.created_at) / 1000),
    updated: Math.floor(finishedAt(run) / 1000),
    actor: run.triggering_actor?.login ?? run.actor?.login,
    title: run.display_title ?? undefined,
  };
}

/**
 * owner/repo of a github.com web address, in lower case as GitHub ignores case there (two
 * spellings are one repository); none for another host or another kind of page.
 */
export function githubRepo(web: string): string | undefined {
  let url: URL;
  try {
    url = new URL(web);
  } catch {
    return undefined;
  }
  if (!/^(www\.)?github\.com$/i.test(url.hostname)) return undefined;
  const parts = url.pathname.split('/').filter(Boolean);
  const name = /^[\w.-]+$/;
  return parts.length === 2 && name.test(parts[0]) && name.test(parts[1]) ? `${parts[0]}/${parts[1]}`.toLowerCase() : undefined;
}

/** A page on github.com: the only addresses Git Spirit opens for a run. */
export function isGithubPage(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && /^(www\.)?github\.com$/i.test(u.hostname);
  } catch {
    return false;
  }
}

/** The user started the run, or this attempt of it. */
export function isMine(run: ApiRun, login: string | undefined): boolean {
  if (!login) return false;
  const me = login.toLowerCase();
  return run.actor?.login.toLowerCase() === me || run.triggering_actor?.login.toLowerCase() === me;
}

/**
 * Notices runs that finish, so each is told about once: a run seen running that has finished
 * since, or one first seen finished after watching started (it ran between two looks). Runs that
 * finished before watching started are not news. A re-run is a new attempt, told about again.
 */
export class FinishWatch {
  private readonly running = new Set<string>();
  /**
   * Attempts already told about, kept while watching: one may leave GitHub's first page and come
   * back to it (newer runs deleted). Those that finished before watching started are never news,
   * so they need no keeping.
   */
  private readonly told = new Set<string>();

  constructor(private readonly since: number) {}

  /** The runs of GitHub's latest answer that finished since the last one. */
  update(runs: ApiRun[]): ApiRun[] {
    const finished: ApiRun[] = [];
    const listed = new Set<string>();
    for (const run of runs) {
      const key = runKey(run);
      listed.add(key);
      if (run.status !== 'completed') {
        this.running.add(key);
        continue;
      }
      // Never seen running, with an updated_at later than it could have lasted: when it finished is unknown, so not news.
      const updated = Date.parse(run.updated_at);
      if (this.told.has(key) || !(this.running.has(key) || (updated > this.since && updated === finishedAt(run)))) continue;
      this.told.add(key);
      finished.push(run);
    }
    // A run under way that left the page is news anyway if it comes back finished: it finished after `since`.
    for (const key of this.running) if (!listed.has(key)) this.running.delete(key);
    return finished;
  }
}

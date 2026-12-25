import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { FinishWatch, githubRepo, isGithubPage, isMine, latestRuns, runKey, runState, toActionRun, WINDOWS } = require('../dist/core/runs.js');

const NOW = Date.parse('2026-12-22T12:00:00Z');
const ago = (min) => new Date(NOW - min * 60_000).toISOString();
let ids = 0;
/** A workflow run as GitHub's API gives it: finished successfully a minute ago, unless told otherwise. */
const run = (o = {}) => ({
  id: ++ids,
  name: 'CI',
  workflow_id: 1,
  head_branch: 'main',
  status: 'completed',
  conclusion: 'success',
  run_attempt: 1,
  created_at: ago(2),
  updated_at: ago(1),
  html_url: `https://github.com/acme/widgets/actions/runs/${ids}`,
  actor: { login: 'someone' },
  ...o,
});

test('states: under way, failed (not cancelled), ended', () => {
  for (const status of ['queued', 'in_progress', 'waiting', 'requested', 'pending']) assert.equal(runState(run({ status, conclusion: null })), 'running', status);
  for (const conclusion of ['failure', 'timed_out', 'startup_failure']) assert.equal(runState(run({ conclusion })), 'failed', conclusion);
  for (const conclusion of ['success', 'cancelled', 'skipped', 'neutral', 'action_required']) assert.equal(runState(run({ conclusion })), 'done', conclusion);
});

test('the latest run of each branch and workflow; finished ones only within the window; running, then failed, then the rest', () => {
  const old = run({ created_at: ago(30), updated_at: ago(29) });
  const latest = run({ status: 'in_progress', conclusion: null, created_at: ago(3), updated_at: ago(3) });
  const otherWorkflow = run({ workflow_id: 2, name: 'Lint', conclusion: 'failure', created_at: ago(10), updated_at: ago(8) });
  const otherBranch = run({ head_branch: 'feature/x', created_at: ago(6), updated_at: ago(5) });
  const stale = run({ head_branch: 'stale', created_at: ago(120), updated_at: ago(90) });
  // Started long ago and still running: listed, whatever the window.
  const long = run({ head_branch: 'long', status: 'in_progress', conclusion: null, created_at: ago(300), updated_at: ago(200) });
  const listed = latestRuns([old, latest, otherWorkflow, otherBranch, stale, long], NOW, WINDOWS['1h']);
  assert.deepEqual(listed.map((r) => r.id), [latest.id, long.id, otherWorkflow.id, otherBranch.id]);
  assert.deepEqual(latestRuns([stale], NOW, WINDOWS['24h']).map((r) => r.id), [stale.id], 'a longer window keeps it');
  // The last success, whenever it finished: the most recent of the pairs' latest runs that succeeded.
  const oldGreen = run({ head_branch: 'release', created_at: ago(600), updated_at: ago(590) });
  const olderGreen = run({ head_branch: 'old', created_at: ago(900), updated_at: ago(890) });
  const oldRed = run({ head_branch: 'broken', conclusion: 'failure', created_at: ago(300), updated_at: ago(290) });
  // Succeeded once, failed since: its pair's latest run is the failure.
  const superseded = run({ head_branch: 'broken', created_at: ago(400), updated_at: ago(395) });
  const all = [stale, oldGreen, olderGreen, oldRed, superseded, latest];
  assert.deepEqual(latestRuns(all, NOW, WINDOWS['1h'], true).map((r) => r.id), [latest.id, stale.id], 'stale is the latest green');
  assert.deepEqual(latestRuns(all, NOW, WINDOWS['1h']).map((r) => r.id), [latest.id], 'only when asked for');
  assert.deepEqual(latestRuns([oldRed, superseded], NOW, WINDOWS['1h'], true), [], 'never a run its pair has moved on from');
  // The newest of a pair hides an older one, even a failure.
  assert.deepEqual(latestRuns([run({ conclusion: 'failure', created_at: ago(9) }), latest], NOW, WINDOWS['1h']).map((r) => r.id), [latest.id]);
});

test('a run finished months ago that GitHub touched since is not taken as just finished', () => {
  const DAY = 24 * 60;
  const sec = (iso) => Math.floor(Date.parse(iso) / 1000);
  // Seen on GitHub: started 101 days ago, updated_at half an hour ago.
  const touched = run({ head_branch: 'feature/old', created_at: ago(101 * DAY), run_started_at: ago(101 * DAY), updated_at: ago(30) });
  assert.deepEqual(latestRuns([touched], NOW, WINDOWS['1h']), [], 'not within the window');
  assert.equal(toActionRun(touched).updated, sec(ago(66 * DAY)), 'at most 35 days after it started');
  // The last success: a run that did finish lately comes first.
  const green = run({ head_branch: 'release', created_at: ago(600), updated_at: ago(590) });
  assert.deepEqual(latestRuns([touched, green], NOW, WINDOWS['1h'], true).map((r) => r.id), [green.id]);
  // A re-run: 35 days from when this attempt started.
  const rerun = run({ created_at: ago(101 * DAY), run_started_at: ago(20), updated_at: ago(10) });
  assert.deepEqual(latestRuns([rerun], NOW, WINDOWS['1h']).map((r) => r.id), [rerun.id]);
  assert.deepEqual(new FinishWatch(NOW - 60 * 60_000).update([touched]), [], 'not news');
  assert.deepEqual(new FinishWatch(NOW - 70 * DAY).update([touched]), [], 'nor when watching started before the 35 days ended');
});

test('a run the user hid is not listed, nor an older one in its place; a re-run of it is', () => {
  const older = run({ created_at: ago(20), updated_at: ago(19) });
  const failed = run({ conclusion: 'failure', created_at: ago(5), updated_at: ago(4) });
  const other = run({ head_branch: 'feature/x' });
  const hidden = new Set([runKey(failed)]);
  assert.equal(runKey(failed), `${failed.id}:1`);
  assert.deepEqual(latestRuns([older, failed, other], NOW, WINDOWS['1h'], false, hidden).map((r) => r.id), [other.id]);
  const rerun = { ...failed, run_attempt: 2, status: 'in_progress', conclusion: null };
  assert.deepEqual(latestRuns([older, rerun, other], NOW, WINDOWS['1h'], false, hidden).map((r) => r.id), [rerun.id, other.id]);
  // The last success too: no older green run takes its place.
  const green = run({ head_branch: 'release', created_at: ago(600), updated_at: ago(590) });
  const olderGreen = run({ head_branch: 'old', created_at: ago(900), updated_at: ago(890) });
  assert.deepEqual(latestRuns([green, olderGreen], NOW, WINDOWS['1h'], true).map((r) => r.id), [green.id]);
  assert.deepEqual(latestRuns([green, olderGreen], NOW, WINDOWS['1h'], true, new Set([runKey(green)])), []);
});

test('what the side bar gets of a run', () => {
  const r = run({ status: 'in_progress', conclusion: null, display_title: 'Fix the build', triggering_actor: { login: 'me' } });
  const sec = (iso) => Math.floor(Date.parse(iso) / 1000);
  assert.deepEqual(toActionRun(r), { id: r.id, attempt: 1, branch: 'main', workflow: 'CI', state: 'running', status: 'in_progress', started: sec(r.created_at), updated: sec(r.updated_at), actor: 'me', title: 'Fix the build' });
  assert.equal(toActionRun(run({ run_started_at: ago(1) })).started, sec(ago(1)), 'a re-run: when this attempt started');
  assert.equal(toActionRun(run({ conclusion: 'timed_out' })).status, 'timed_out');
  assert.equal(toActionRun(run({ name: null, workflow_id: 7 })).workflow, 'Workflow 7');
});

test('owner/repo only of github.com repository pages; only github.com pages are opened', () => {
  assert.equal(githubRepo('https://github.com/acme/widgets'), 'acme/widgets');
  assert.equal(githubRepo('https://www.github.com/acme/my.repo-1'), 'acme/my.repo-1');
  assert.equal(githubRepo('https://github.com/Acme/Widgets'), 'acme/widgets', 'one repository whatever the case');
  assert.equal(githubRepo('https://gitlab.com/acme/widgets'), undefined);
  assert.equal(githubRepo('https://github.com.evil.example/acme/widgets'), undefined);
  assert.equal(githubRepo('https://github.com/acme'), undefined);
  assert.equal(githubRepo('https://github.com/acme/widgets/tree/main'), undefined);
  assert.equal(githubRepo('not a url'), undefined);
  assert.ok(isGithubPage('https://github.com/acme/widgets/actions/runs/1/job/2'));
  assert.ok(!isGithubPage('http://github.com/acme/widgets'));
  assert.ok(!isGithubPage('https://example.com/acme/widgets'));
  assert.ok(!isGithubPage('javascript:alert(1)'));
});

test('mine: started, or this attempt re-run, by the signed-in user', () => {
  assert.ok(isMine(run({ actor: { login: 'Me' } }), 'me'));
  assert.ok(isMine(run({ triggering_actor: { login: 'me' } }), 'me'));
  assert.ok(!isMine(run(), 'me'));
  assert.ok(!isMine(run({ actor: null }), undefined));
});

test('finished runs are told about once: seen running, or finished after watching started; a re-run again', () => {
  const watch = new FinishWatch(NOW);
  const before = run({ updated_at: ago(5) });
  const going = run({ status: 'in_progress', conclusion: null, updated_at: ago(5) });
  assert.deepEqual(watch.update([before, going]), [], 'nothing finished yet; one finished before watching started');
  // Finished, with GitHub's time a little behind the local clock: seen running, so still told.
  const done = { ...going, status: 'completed', conclusion: 'failure', updated_at: ago(1) };
  // Never seen running: started and finished between two looks.
  const quick = run({ updated_at: new Date(NOW + 30_000).toISOString() });
  assert.deepEqual(watch.update([before, done, quick]).map((r) => r.id), [done.id, quick.id]);
  assert.deepEqual(watch.update([before, done, quick]), [], 'not twice');
  const rerun = { ...done, run_attempt: 2, conclusion: 'success', updated_at: new Date(NOW + 60_000).toISOString() };
  assert.deepEqual(watch.update([before, rerun, quick]).map((r) => r.id), [done.id], 'the re-run is news');
  // Off the first page, then back on it (newer runs deleted): not news again.
  assert.deepEqual(watch.update([before]), []);
  assert.deepEqual(watch.update([before, rerun, quick]), [], 'told about once, even after leaving the page');
});

// Drives the real extension host code against a throwaway clone, with a mocked VS Code API.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync, appendFileSync, realpathSync, renameSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import Module, { createRequire } from 'module';

const require = createRequire(import.meta.url);
import { testRepo } from './fixture.mjs';
const SOURCE = testRepo();
const tmp = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'git-spirit-')));
const repo = path.join(tmp, 'repo');
execFileSync('git', ['clone', '-q', SOURCE, repo]);
const g = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
g('config', 'user.name', 'Tester');
g('config', 'user.email', 't@example.com');

process.env.NODE_PATH = path.resolve('test/stubs');
Module._initPaths();
const vscode = require('vscode');
globalThis.__folders = [{ uri: vscode.Uri.file(repo) }];
vscode.workspace.workspaceFolders = globalThis.__folders;
const { activate } = require('../dist/extension.js');

const store = new Map();
const ctx = {
  subscriptions: [],
  extensionUri: vscode.Uri.file(path.resolve('.')),
  workspaceState: { get: (k) => store.get(k), update: (k, v) => (store.set(k, v), Promise.resolve()) },
};
activate(ctx);
const provider = globalThis.__providers['git-spirit.branches'];
const content = globalThis.__providers['git-spirit'];
let msgs = [];
// The side bar view: most tests talk to the host through it (send() without a view goes to the first one).
const webview = { options: {}, html: '', cspSource: 'vscode-resource:', asWebviewUri: (u) => u, postMessage: (m) => msgs.push(m), onDidReceiveMessage: () => ({ dispose() {} }) };
provider.resolveWebviewView({ viewType: 'git-spirit.branches', title: 'Branches', webview, visible: true, show() {}, onDidChangeVisibility: () => ({ dispose() {} }), onDidDispose: () => ({ dispose() {} }) });
/** The title and files Git Spirit last showed in the review tab. */
const reviewed = () => globalThis.__changes;
const query = (u) => JSON.parse(u.query);
/** The right side of a file in the review tab: a version, and the change that led to it. */
const changeUri = (ref, file, base, renamedFrom) =>
  vscode.Uri.from({ scheme: 'git-spirit', path: '/' + file, query: JSON.stringify({ root: repo, ref, change: { base, ...(renamedFrom ? { renamedFrom } : {}) } }) });

/**
 * Runs `fn` with `repo`'s log tab open and loaded, as the user opens it: what only a shown log
 * needs (the exact uncommitted-file counts) is kept up to date then. `fn` gets what the tab was
 * sent. Closes the tab if it opened it.
 */
async function withLogTab(fn) {
  const opened = !provider.editors.has(repo);
  const tab = await globalThis.__commands['git-spirit.openEditor'](repo);
  try {
    await provider.onMessage({ type: 'ready' }, tab.webview);
    await fn(tab.webview.sent);
  } finally {
    if (opened) provider.editors.get(repo)?.dispose();
  }
}
const lastIn = (sent, type) => [...sent].reverse().find((m) => m.type === type);

const send = async (m) => {
  msgs = [];
  await provider.onMessage(m);
  return msgs;
};
const last = (type) => [...msgs].reverse().find((m) => m.type === type);
const answer = (...xs) => globalThis.__answers.push(...xs);
const vlog = globalThis.__vscodeLog;
/** deepEqual that puts `what` before the diff of the values, rather than in place of it. */
const eq = (a, b, what) => {
  try {
    assert.deepEqual(a, b);
  } catch (e) {
    // The test runner prints the stack, which already holds the message.
    if (what) {
      const diff = e.message;
      e.message = `${what}\n${diff}`;
      // A function: a `$` in the values must not act as a replacement pattern.
      e.stack = e.stack.replace(diff, () => e.message);
    }
    throw e;
  }
};
const ok = (v, what) => assert.ok(v, what);

// Windows can hold the folder a moment longer (git, the file watcher stub): retry, and never fail the run on cleanup.
test.after(() => {
  try {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    /* left in the temp dir */
  }
});

test('webview html carries a CSP and the bundle', () => {
  assert.match(webview.html, /Content-Security-Policy/);
  assert.match(webview.html, /webview\.js/);
});

test('ready loads repo, refs and the log', async () => {
  await send({ type: 'ready' });
  assert.equal(last('repos').current, repo);
  const st = last('state').state;
  assert.ok(st.refs.length > 0);
  assert.equal(st.head, g('rev-parse', 'HEAD'));
  if (st.refs.some((r) => /^(master|main)$/.test(r.name))) assert.ok(st.favorites.some((f) => /master|main/.test(f)), 'main/master starts as a favourite');
  const log = last('log');
  assert.equal(log.rows.length, +g('rev-list', '--count', '--branches', '--remotes', '--tags', 'HEAD'));
});

test('what commit rows show is one choice for every view, kept for the workspace', async () => {
  await send({ type: 'ready' });
  eq(last('settings').view, { showHash: false, showMeta: true, showBody: false }, 'author and date only, by default');
  await withLogTab(async (sent) => {
    const view = { showHash: true, showMeta: false, showBody: true };
    msgs = [];
    sent.length = 0;
    await provider.onMessage({ type: 'setViewOptions', view }, webview);
    eq(last('settings').view, view, 'the view that changed it');
    eq(lastIn(sent, 'settings').view, view, 'and the log tab');
    eq(store.get('git-spirit.logView'), view, 'kept in the workspace state');
    // What a webview sends is untrusted: anything but three booleans changes nothing.
    sent.length = 0;
    await provider.onMessage({ type: 'setViewOptions', view: { showHash: 'yes', showMeta: true, showBody: true } }, webview);
    await provider.onMessage({ type: 'setViewOptions', view: null }, webview);
    eq(lastIn(sent, 'settings'), undefined, 'nothing sent');
    eq(store.get('git-spirit.logView'), view, 'nothing kept');
    msgs = [];
    await provider.onMessage({ type: 'ready' }, webview);
    eq(last('settings').view, view, 'a view that loads later starts with it');
  });
  store.delete('git-spirit.logView');
});

test('reviewing a merge shows its changes against the first parent', async () => {
  const merge = g('rev-list', '--merges', 'HEAD').split('\n').find((m) => g('diff', '--name-only', `${m}^1`, m));
  const [p1] = g('show', '-s', '--format=%P', merge).split(' ');
  globalThis.__changes = undefined;
  await send({ type: 'review', hashes: [merge] });
  const { title, resources } = reviewed();
  ok(title.startsWith(merge.slice(0, 8)), `titled with the commit: ${title}`);
  eq(resources.length, g('diff', '--name-only', '-M', '-C', p1, merge).split('\n').length);
  const [name, left, right] = resources.find(([, l, r]) => l && r);
  eq([query(left).ref, query(right).ref], [p1, merge]);
  eq(query(right).change.base, p1, 'the right side knows its change, for a per-file cherry-pick');
  eq(name.path, path.join(repo, query(right).file), 'each file is named by its working-copy path');
  eq([left.path, right.path], [path.join(repo, query(left).file), name.path], 'versions carry the working-copy path: one file, not a rename');
  assert.equal(await content.provideTextDocumentContent(left), g('show', `${p1}:${query(left).file}`) + '\n');
});

test('several selected commits are reviewed as one range', async () => {
  const hs = g('rev-list', '--first-parent', '-n3', 'HEAD').split('\n');
  const base = g('rev-parse', `${hs[2]}^`);
  await send({ type: 'review', hashes: hs });
  const { title, resources } = reviewed();
  ok(title.startsWith('3 commits:'), title);
  eq(resources.length, g('diff', '--name-only', '-M', '-C', base, hs[0]).split('\n').length);
  ok(resources.every(([, l, r]) => (!l || query(l).ref === base) && (!r || query(r).ref === hs[0])), 'from the oldest one\'s parent to the newest');
});

test('text, user and path filters', async () => {
  const word = g('log', '-1', '--format=%s', '--no-merges').split(/\s+/).find((w) => w.length > 4);
  await send({ type: 'setFilter', filter: { text: word } });
  let rows = last('log').rows;
  assert.ok(rows.length > 0 && rows.every((r) => r.subject.toLowerCase().includes(word.toLowerCase())), 'every row matches the search');
  const hash = g('rev-parse', 'HEAD~2');
  await send({ type: 'setFilter', filter: { text: hash.slice(0, 8) } });
  assert.ok(last('log').rows.some((r) => r.hash === hash), 'hash search finds the commit');
  await send({ type: 'setFilter', filter: { authors: ['Nobody Atall'] } });
  assert.equal(last('log').rows.length, 0);
  const file = g('log', '-1', '--name-only', '--format=', '--no-merges').split('\n')[0];
  await send({ type: 'setFilter', filter: { paths: [file] } });
  rows = last('log').rows;
  assert.equal(rows.length, +g('rev-list', '--count', '--full-history', '--simplify-merges', '--branches', '--remotes', '--tags', 'HEAD', '--', file));
  await send({ type: 'setFilter', filter: {} });
});

test('new branch from a commit, checkout back, delete', async () => {
  const base = g('symbolic-ref', '--short', 'HEAD');
  const at = g('rev-parse', 'HEAD~3');
  answer('git-spirit-test');
  await send({ type: 'commitAction', action: 'newBranch', hashes: [at] });
  assert.equal(g('symbolic-ref', '--short', 'HEAD'), 'git-spirit-test');
  assert.equal(g('rev-parse', 'HEAD'), at);
  await send({ type: 'refAction', action: 'checkout', ref: `refs/heads/${base}` });
  assert.equal(g('symbolic-ref', '--short', 'HEAD'), base);
  answer('Delete');
  await send({ type: 'refAction', action: 'delete', ref: 'refs/heads/git-spirit-test' });
  assert.equal(g('branch', '--list', 'git-spirit-test'), '');
});

test('remote branch checkout creates a tracking branch', async () => {
  const remote = g('for-each-ref', '--format=%(refname)', 'refs/remotes/origin').split('\n').find((r) => !r.endsWith('/HEAD') && !/\/(master|main)$/.test(r));
  if (!remote) return;
  await send({ type: 'refAction', action: 'checkout', ref: remote });
  const name = remote.replace('refs/remotes/origin/', '');
  assert.equal(g('symbolic-ref', '--short', 'HEAD'), name);
  assert.equal(g('rev-parse', '--abbrev-ref', '@{u}'), `origin/${name}`);
  await send({ type: 'refAction', action: 'checkout', ref: 'refs/heads/' + g('rev-parse', '--abbrev-ref', 'origin/HEAD').replace('origin/', '') });
});

test('smart checkout keeps local changes', async () => {
  const head = g('rev-parse', 'HEAD');
  const file = g('diff', '--name-only', 'HEAD~1', 'HEAD').split('\n')[0];
  g('branch', 'git-spirit-old', 'HEAD~1');
  appendFileSync(path.join(repo, file), '\n// local edit\n');
  answer('Smart Checkout');
  await send({ type: 'refAction', action: 'checkout', ref: 'refs/heads/git-spirit-old' });
  assert.equal(g('symbolic-ref', '--short', 'HEAD'), 'git-spirit-old');
  assert.match(readFileSync(path.join(repo, file), 'utf8'), /local edit/);
  // If the edit clashes with the target, the pop leaves conflicts for the banner instead of failing.
  await send({ type: 'refresh' });
  const op = last('state').state.operation;
  if (op) assert.equal(op.kind, 'conflicts');
  g('reset', '-q', '--hard');
  g('stash', 'clear');
  g('checkout', '-q', '-f', head);
  g('checkout', '-q', '-');
});

test('compare with local lists working tree changes', async () => {
  const file = g('ls-files').split('\n')[0];
  appendFileSync(path.join(repo, file), '\nchanged\n');
  await send({ type: 'commitAction', action: 'compareWithLocal', hashes: [g('rev-parse', 'HEAD')] });
  const { title, resources } = reviewed();
  ok(title.endsWith('↔ Local'), title);
  ok(resources.some(([, , r]) => r.scheme === 'file' && r.path === path.join(repo, file)), 'the working copy is the right side');
  g('checkout', '--', file);
});

test('commit actions: copy, cherry-pick, revert, hard reset, tag', async () => {
  await send({ type: 'commitAction', action: 'copyHash', hashes: [g('rev-parse', 'HEAD')] });
  assert.equal(await vscode.env.clipboard.readText(), g('rev-parse', 'HEAD'));
  const start = g('rev-parse', 'HEAD');
  await send({ type: 'commitAction', action: 'revert', hashes: [start] });
  assert.equal(g('rev-parse', 'HEAD~1'), start);
  assert.match(g('log', '-1', '--format=%s'), /^Revert/);
  answer(2, 'Reset');
  await send({ type: 'commitAction', action: 'reset', hashes: [start] });
  assert.equal(g('rev-parse', 'HEAD'), start);
  answer('v-git-spirit');
  await send({ type: 'commitAction', action: 'newTag', hashes: [start] });
  assert.equal(g('rev-parse', 'v-git-spirit^{commit}'), start);
  answer('Delete');
  await send({ type: 'refAction', action: 'delete', ref: 'refs/tags/v-git-spirit' });
  assert.equal(g('tag', '-l', 'v-git-spirit'), '');
});

test('Fetch Tags (Force) replaces a local tag that differs, and only tags; a tag is deleted here and on the remote at once', async () => {
  const bare = path.join(tmp, 'tags-remote.git');
  execFileSync('git', ['clone', '-q', '--bare', repo, bare]);
  const b = (...a) => execFileSync('git', a, { cwd: bare, encoding: 'utf8' }).trim();
  const realUrl = g('remote', 'get-url', 'origin');
  const head = g('rev-parse', '--abbrev-ref', 'HEAD');
  const tags = ['gmt-moved', 'gmt-both', 'gmt-ann', 'gmt-pushed', 'gmt-local'];
  g('remote', 'set-url', 'origin', bare);
  // A refspec that maps a remote branch onto a local one: a forced fetch of everything would overwrite it.
  g('config', '--add', 'remote.origin.fetch', `refs/heads/${head}:refs/heads/gmt-side`);
  const side = g('commit-tree', 'HEAD^{tree}', '-m', 'only here');
  g('branch', 'gmt-side', side);
  try {
    await send({ type: 'ready' });
    b('tag', 'gmt-moved', 'HEAD~1');
    g('tag', 'gmt-moved', 'HEAD');
    await send({ type: 'fetchTags' });
    eq(g('rev-parse', 'gmt-moved^{commit}'), b('rev-parse', 'HEAD~1'), 'the remote tag wins');
    eq(g('rev-parse', 'gmt-side'), side, 'a branch stays as it is');

    // push.followTags would publish the annotated tag along with the deletion.
    g('config', 'push.followTags', 'true');
    g('tag', '-a', 'gmt-ann', '-m', 'not for the remote yet');
    g('tag', 'gmt-both');
    g('push', '-q', '--no-follow-tags', 'origin', 'refs/tags/gmt-both');
    answer('Delete');
    await send({ type: 'refAction', action: 'deleteTagEverywhere', ref: 'refs/tags/gmt-both' });
    eq([g('tag', '-l', 'gmt-both'), b('tag', '-l', 'gmt-both')], ['', ''], 'gone here and on the remote');
    eq(b('tag', '-l', 'gmt-ann'), '', 'no other tag pushed');
    g('tag', 'gmt-pushed');
    await send({ type: 'refAction', action: 'pushTag', ref: 'refs/tags/gmt-pushed' });
    eq([b('tag', '-l', 'gmt-pushed'), b('tag', '-l', 'gmt-ann')], ['gmt-pushed', ''], 'Push Tag pushes that tag only');

    // The remote cannot be reached: the push fails, and the local tag stays to try again.
    g('tag', 'gmt-local');
    g('remote', 'set-url', 'origin', path.join(tmp, 'nowhere'));
    const from = vlog.length;
    answer('Delete');
    await send({ type: 'refAction', action: 'deleteTagEverywhere', ref: 'refs/tags/gmt-local' });
    eq(g('tag', '-l', 'gmt-local'), 'gmt-local');
    const errors = vlog.slice(from).filter((l) => l[0] === 'error');
    eq(errors.length, 1, 'the failed push is reported');
    vlog.splice(vlog.indexOf(errors[0]), 1);
  } finally {
    g('remote', 'set-url', 'origin', realUrl);
    g('config', '--unset', 'remote.origin.fetch', 'gmt-side');
    if (g('config', '--get', '--default=', 'push.followTags')) g('config', '--unset', 'push.followTags');
    g('branch', '-D', 'gmt-side');
    for (const t of tags) if (g('tag', '-l', t)) g('tag', '-d', t);
    await send({ type: 'refresh' });
  }
});

test('compare branch with current shows its changes and filters the log', async () => {
  const home = g('rev-parse', '--abbrev-ref', 'HEAD');
  g('checkout', '-q', '-b', 'e2e/compare');
  writeFileSync(path.join(repo, 'compare.txt'), 'only on the branch\n');
  g('add', 'compare.txt');
  g('commit', '-q', '-m', 'compare commit');
  g('checkout', '-q', home);
  await send({ type: 'refresh' });
  await send({ type: 'refAction', action: 'compare', ref: 'refs/heads/e2e/compare' });
  const { title, resources } = reviewed();
  ok(title.includes('e2e/compare'), 'titled with the branch');
  eq(resources.map(([, , r]) => query(r).file), ['compare.txt']);
  assert.deepEqual(last('setFilter').filter.branches, ['HEAD..refs/heads/e2e/compare']);
  g('branch', '-q', '-D', 'e2e/compare');
});

test('branch menu: copy the name, open the branch and a pull request on the remote website', async () => {
  // GitHub's forms, though the repository's name says gitlab: the host decides.
  g('remote', 'add', 'web', 'git@github.com:acme/gitlab-notes.git');
  g('update-ref', 'refs/remotes/web/feature/x#1', 'HEAD');
  g('branch', '-q', 'gm-web', 'HEAD');
  g('branch', '-q', '-u', 'web/feature/x#1', 'gm-web');
  g('branch', '-q', 'gm-noup', 'HEAD');
  await send({ type: 'refresh' });
  await send({ type: 'refAction', action: 'copyName', ref: 'refs/heads/gm-web' });
  eq(await vscode.env.clipboard.readText(), 'gm-web');
  // Opened as strings (vscode.open), which VS Code passes on with their escapes as they are.
  const opened = () => vlog.filter(([k, id]) => k === 'command' && id === 'vscode.open').map(([, , u]) => u);
  const before = opened().length;
  await send({ type: 'refAction', action: 'browse', ref: 'refs/remotes/web/feature/x#1' });
  await send({ type: 'refAction', action: 'createPR', ref: 'refs/heads/gm-web' }); // through its upstream
  g('remote', 'set-url', 'web', 'https://someone@gitlab.com/acme/notes.git');
  await send({ type: 'refAction', action: 'createPR', ref: 'refs/remotes/web/feature/x#1' });
  eq(opened().slice(before), [
    'https://github.com/acme/gitlab-notes/tree/feature/x%231',
    'https://github.com/acme/gitlab-notes/compare/feature/x%231?expand=1',
    'https://gitlab.com/acme/notes/-/merge_requests/new?merge_request%5Bsource_branch%5D=feature%2Fx%231',
  ]);
  await send({ type: 'refAction', action: 'browse', ref: 'refs/heads/gm-noup' });
  ok(vlog.some(([k, m]) => k === 'info' && /gm-noup has no upstream/.test(m)), 'a branch with no upstream says to push it first');
  eq(opened().length, before + 3, 'and opens nothing');
  g('branch', '-q', '-D', 'gm-web', 'gm-noup');
  g('remote', 'remove', 'web');
});

test('a pull request goes into the branch it most likely started from, or into the current branch', async () => {
  g('remote', 'add', 'web', 'git@github.com:acme/notes.git');
  // A remote whose name extends web's: its branches are not web's. git remote add refuses such a
  // name now, older git and the config file do not.
  g('config', 'remote.web/team.url', 'git@github.com:acme/team.git');
  const commit = (parent, m) => g('commit-tree', 'HEAD^{tree}', '-p', parent, '-m', m);
  const d1 = commit('HEAD', 'develop');
  const f0 = commit(d1, 'feature, first');
  const f1 = commit(f0, 'feature, second');
  const remote = {
    main: 'HEAD', // the default branch, missing all three commits of feature
    'dev/a#b&c': d1, // missing two: where feature started
    'feature/x': f1,
    later: commit(f1, 'on top of feature'), // holds all of feature: not a candidate
    copy: 'HEAD', // level with main: the default branch wins the tie
    hotfix: commit('HEAD', 'hotfix'),
    merged: 'HEAD', // held by every other branch
    pages: g('commit-tree', 'HEAD^{tree}', '-m', 'orphan'), // shares no history
  };
  for (const [b, at] of Object.entries(remote)) g('update-ref', `refs/remotes/web/${b}`, g('rev-parse', at));
  g('update-ref', 'refs/remotes/web/team/near', f0); // missing one only, but on web/team
  g('symbolic-ref', 'refs/remotes/web/HEAD', 'refs/remotes/web/main');
  const home = g('symbolic-ref', '--short', 'HEAD');
  const upstream = g('for-each-ref', '--format=%(upstream:short)', `refs/heads/${home}`);
  const restoreUpstream = () => {
    if (upstream) g('branch', '-q', '-u', upstream, home);
    else if (g('for-each-ref', '--format=%(upstream)', `refs/heads/${home}`)) g('branch', '-q', '--unset-upstream', home);
  };
  const opened = () => vlog.filter(([k, id]) => k === 'command' && id === 'vscode.open').map(([, , u]) => u);
  const pr = (action, ref, into) => send({ type: 'refAction', action, ref, ...(into ? { into } : {}) });
  try {
    await send({ type: 'refresh' });
    // Gone since the last refresh: not a candidate, and no error.
    g('update-ref', '-d', 'refs/remotes/web/copy');
    const before = opened().length;
    await pr('createPR', 'refs/remotes/web/feature/x');
    await pr('createPR', 'refs/remotes/web/hotfix');
    await pr('createPR', 'refs/remotes/web/merged');
    // The current branch, through its upstream.
    g('branch', '-q', '-u', 'web/feature/x', home);
    await send({ type: 'refresh' });
    await pr('createPR', `refs/heads/${home}`);
    g('branch', '-q', '-u', 'web/main', home);
    await send({ type: 'refresh' });
    await pr('createPRInto', 'refs/remotes/web/feature/x', home);
    g('remote', 'set-url', 'web', 'https://gitlab.com/acme/notes.git');
    await pr('createPR', 'refs/remotes/web/feature/x');
    g('remote', 'set-url', 'web', 'https://bitbucket.org/acme/notes.git');
    await pr('createPR', 'refs/remotes/web/feature/x');
    eq(opened().slice(before), [
      'https://github.com/acme/notes/compare/dev/a%23b%26c...feature/x?expand=1',
      'https://github.com/acme/notes/compare/main...hotfix?expand=1',
      'https://github.com/acme/notes/compare/merged?expand=1',
      'https://github.com/acme/notes/compare/dev/a%23b%26c...feature/x?expand=1',
      'https://github.com/acme/notes/compare/main...feature/x?expand=1',
      'https://gitlab.com/acme/notes/-/merge_requests/new?merge_request%5Bsource_branch%5D=feature%2Fx&merge_request%5Btarget_branch%5D=dev%2Fa%23b%26c',
      'https://bitbucket.org/acme/notes/pull-requests/new?source=feature%2Fx&dest=dev%2Fa%23b%26c',
    ]);
    const says = async (into, text) => {
      const from = vlog.length;
      await pr('createPRInto', 'refs/remotes/web/feature/x', into);
      ok(vlog.slice(from).some(([k, m]) => k === 'info' && m === text), text);
    };
    // The menu named another branch than the current one now.
    await says('gm-elsewhere', `The current branch is now ${home}. Open the menu again.`);
    // The current branch on another remote: no pull request between the two.
    restoreUpstream();
    await send({ type: 'refresh' });
    await says(home, `${home} has no branch on web. Push it first.`);
    eq(opened().length, before + 7, 'and opens nothing');
  } finally {
    restoreUpstream();
    g('config', '--remove-section', 'remote.web/team');
    g('update-ref', '-d', 'refs/remotes/web/team/near');
    g('remote', 'remove', 'web');
    await send({ type: 'refresh' });
  }
});

test("a repository's menu and the log toolbar select its folder in the Explorer view, only for a repository Git Spirit shows", async () => {
  const mk = (dir) => {
    execFileSync('git', ['init', '-q', '-b', 'main', dir]);
    mkdirSync(path.join(dir, 'pkg'), { recursive: true });
    writeFileSync(path.join(dir, 'pkg', 'a.txt'), 'a\n');
    execFileSync('git', ['add', '.'], { cwd: dir });
    execFileSync('git', ['commit', '-q', '-m', 'first'], { cwd: dir });
    return dir;
  };
  const other = mk(path.join(tmp, 'reveal-other'));
  // Opened by a subfolder: the Explorer shows nothing above it, so that folder is the one selected.
  const outer = mk(path.join(tmp, 'reveal-outer'));
  const saved = vscode.workspace.workspaceFolders;
  vscode.workspace.workspaceFolders = [...saved, { uri: vscode.Uri.file(other) }, { uri: vscode.Uri.file(path.join(outer, 'pkg')) }];
  const reveals = (from) => vlog.slice(from).filter(([k, id]) => k === 'command' && id === 'revealInExplorer').map(([, , u]) => u);
  let tab;
  try {
    await send({ type: 'ready' });
    const from = vlog.length;
    await send({ type: 'revealRepo', root: other });
    await send({ type: 'revealRepo', root: outer });
    await send({ type: 'revealRepo', root: tmp }); // not a repository Git Spirit shows
    // The log toolbar's button: the repository of its own tab, not the side bar's.
    tab = await globalThis.__commands['git-spirit.openEditor'](other);
    await provider.onMessage({ type: 'ready' }, tab.webview);
    await provider.onMessage({ type: 'revealRepo' }, tab.webview);
    eq(reveals(from), [`file:${other}`, `file:${path.join(outer, 'pkg')}`, `file:${other}`]);
  } finally {
    if (tab) provider.editors.get(other)?.dispose();
    vscode.workspace.workspaceFolders = saved;
    await send({ type: 'ready' });
  }
});

test('the search box finds repositories by a branch or tag name, or a commit message on their current branch', async () => {
  const mk = (name, ...messages) => {
    const dir = path.join(tmp, name);
    execFileSync('git', ['init', '-q', '-b', 'main', dir]);
    for (const m of messages) execFileSync('git', ['commit', '-q', '--allow-empty', '-m', m], { cwd: dir });
    return dir;
  };
  const hit = mk('search-hit', 'first', 'Fix the Needle.Parser crash');
  const other = mk('search-other', 'first');
  // Only on another branch: not the current one's history.
  execFileSync('git', ['checkout', '-q', '-b', 'side'], { cwd: other });
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'Needle.Parser on a side branch'], { cwd: other });
  execFileSync('git', ['checkout', '-q', 'main'], { cwd: other });
  const empty = mk('search-empty'); // no commits, no HEAD
  const refs = mk('search-refs', 'first');
  const r = (...a) => execFileSync('git', a, { cwd: refs });
  r('branch', 'feature/Login-Form');
  r('tag', 'release-2026');
  r('update-ref', 'refs/remotes/upstream/hotfix-77', 'HEAD');
  // origin/HEAD is no branch: its name says only the remote's.
  r('update-ref', 'refs/remotes/zorigin/main', 'HEAD');
  r('symbolic-ref', 'refs/remotes/zorigin/HEAD', 'refs/remotes/zorigin/main');
  const saved = vscode.workspace.workspaceFolders;
  vscode.workspace.workspaceFolders = [...saved, ...[hit, other, empty, refs].map((d) => ({ uri: vscode.Uri.file(d) }))];
  try {
    await send({ type: 'ready' });
    let seq = 0;
    const found = async (query) => (await send({ type: 'searchRepos', query, seq: ++seq })).find((m) => m.type === 'repoMatches');
    eq(await found('needle.parser'), { type: 'repoMatches', query: 'needle.parser', seq, roots: [hit] }, 'any case, the current branch only');
    eq((await found('needle.*parser')).roots, [], 'the text as it is, not a pattern');
    // Among these repositories: the one under test may have such a commit too.
    eq((await found('first')).roots.filter((x) => x.includes('search-')).sort(), [hit, other, refs].sort());
    eq((await found('login-form')).roots, [refs], 'a local branch');
    eq((await found('ELEASE-20')).roots, [refs], 'a tag');
    eq((await found('upstream/hotfix')).roots, [refs], 'a remote branch, by its name in the list');
    eq((await found('zorigin/head')).roots, [], 'not origin/HEAD');
    eq(await found(''), undefined, 'an empty query only stops the search');
    // A repository whose folder went away: the others still answer, and it is logged, not shown.
    rmSync(other, { recursive: true, force: true });
    eq((await found('needle')).roots, [hit]);
  } finally {
    vscode.workspace.workspaceFolders = saved;
    await send({ type: 'ready' });
  }
});

test("Open on Remote shows the page git-spirit.openRemote.target names, from the repository list and the view's title", async () => {
  const origin = g('remote', 'get-url', 'origin');
  const opened = (from) => vlog.slice(from).filter(([k, id]) => k === 'command' && id === 'vscode.open').map(([, , u]) => u);
  const page = async (url, target) => {
    g('remote', 'set-url', 'origin', url);
    if (target) globalThis.__config['git-spirit.openRemote.target'] = target;
    else delete globalThis.__config?.['git-spirit.openRemote.target'];
    const from = vlog.length;
    await send({ type: 'openRemote', root: repo });
    return opened(from)[0];
  };
  globalThis.__config ??= {};
  try {
    eq(
      [
        await page('git@github.com:acme/widgets.git'),
        await page('git@github.com:acme/widgets.git', 'home'),
        await page('git@github.com:acme/widgets.git', 'pullRequests'),
        await page('git@github.com:acme/widgets.git', 'actions'),
        await page('https://gitlab.com/acme/notes.git', 'pullRequests'),
        await page('https://gitlab.com/acme/notes.git', 'actions'),
        await page('https://bitbucket.org/acme/notes.git', 'pullRequests'),
        await page('https://bitbucket.org/acme/notes.git', 'actions'),
        await page('https://git.example.com/acme/notes.git', 'pullRequests'),
        await page('https://github.com/acme/widgets.git/', 'actions'),
        await page('git@github.com:acme/widgets.git', 'bogus'),
      ],
      [
        'https://github.com/acme/widgets',
        'https://github.com/acme/widgets',
        'https://github.com/acme/widgets/pulls',
        'https://github.com/acme/widgets/actions',
        'https://gitlab.com/acme/notes/-/merge_requests',
        'https://gitlab.com/acme/notes/-/pipelines',
        'https://bitbucket.org/acme/notes/pull-requests',
        'https://bitbucket.org/acme/notes/pipelines',
        'https://git.example.com/acme/notes/pulls',
        'https://github.com/acme/widgets/actions',
        'https://github.com/acme/widgets',
      ],
      'home by default and for an unknown value; the host decides the URL forms',
    );
    // The view title's button, there with one repository: the same page of the repository shown.
    g('remote', 'set-url', 'origin', 'git@github.com:acme/widgets.git');
    globalThis.__config['git-spirit.openRemote.target'] = 'pullRequests';
    const from = vlog.length;
    await globalThis.__commands['git-spirit.sidebar.openRemote']();
    eq(opened(from), ['https://github.com/acme/widgets/pulls']);
  } finally {
    delete globalThis.__config['git-spirit.openRemote.target'];
    g('remote', 'set-url', 'origin', origin);
  }
});

test("the log toolbar's Open on Remote opens the tab's repository, the one it switched to even before that one has started", async () => {
  const other = path.join(tmp, 'remote-other');
  execFileSync('git', ['init', '-q', '-b', 'main', other]);
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.x', 'commit', '-q', '--allow-empty', '-m', 'first'], { cwd: other });
  execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:acme/other.git'], { cwd: other });
  const origin = g('remote', 'get-url', 'origin');
  g('remote', 'set-url', 'origin', 'git@github.com:acme/widgets.git');
  const opened = (from) => vlog.slice(from).filter(([k, id]) => k === 'command' && id === 'vscode.open').map(([, , u]) => u);
  const saved = vscode.workspace.workspaceFolders;
  vscode.workspace.workspaceFolders = [...saved, { uri: vscode.Uri.file(other) }];
  let tab;
  try {
    await send({ type: 'ready' });
    tab = await globalThis.__commands['git-spirit.openEditor'](repo);
    await provider.onMessage({ type: 'ready' }, tab.webview);
    let from = vlog.length;
    await provider.onMessage({ type: 'openRemote' }, tab.webview);
    eq(opened(from), ['https://github.com/acme/widgets']);
    // Clicked right after picking the other repository in the tab, before the host answers.
    from = vlog.length;
    const switching = provider.onMessage({ type: 'setRepo', root: other }, tab.webview);
    await provider.onMessage({ type: 'openRemote' }, tab.webview);
    await switching;
    eq(opened(from), ['https://github.com/acme/other'], 'the repository switched to');
  } finally {
    provider.editors.get(other)?.dispose();
    provider.editors.get(repo)?.dispose();
    g('remote', 'set-url', 'origin', origin);
    vscode.workspace.workspaceFolders = saved;
    await send({ type: 'ready' });
  }
});

test('several repositories: the view title drops Open Git Log and Open on Remote; repository names take a colour kept for the workspace', async () => {
  const other = path.join(tmp, 'colour-other');
  execFileSync('git', ['init', '-q', '-b', 'main', other]);
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.x', 'commit', '-q', '--allow-empty', '-m', 'first'], { cwd: other });
  const multi = () => vlog.filter(([k, id, key]) => k === 'command' && id === 'setContext' && key === 'git-spirit.multiRepo').at(-1)?.[3];
  const saved = vscode.workspace.workspaceFolders;
  try {
    await send({ type: 'ready' });
    eq(multi(), 'false', 'one repository: the title has both buttons');
    eq(last('settings').openRemoteFromIcon, true, "a repository's icon opens its page, by default");
    // Turned off: the views follow at once, without being reloaded.
    globalThis.__config = { ...globalThis.__config, 'git-spirit.openRemote.fromIcon': false };
    msgs = [];
    provider.configChanged({ affectsConfiguration: (key) => key === 'git-spirit.openRemote.fromIcon' });
    eq(last('settings')?.openRemoteFromIcon, false, 'or its log, when turned off');
    delete globalThis.__config['git-spirit.openRemote.fromIcon'];

    vscode.workspace.workspaceFolders = [...saved, { uri: vscode.Uri.file(other) }];
    await send({ type: 'ready' });
    eq(multi(), 'true', 'several: neither');
    // Without remote branches nothing is published, so no branch is marked as not published.
    let otherSummary;
    for (let i = 0; i < 100 && !(otherSummary = last('repos').repos.find((r) => r.root === other && r.branch)); i++) await new Promise((r) => setTimeout(r, 20));
    eq([otherSummary?.branch, otherSummary?.unpublished], ['main', undefined], 'a repository with no remote');
    const colour = (root, sent = msgs) => lastIn(sent, 'repos').repos.find((r) => r.root === root)?.color;
    await withLogTab(async (tabSent) => {
      await send({ type: 'setRepoColor', root: other, color: 3 });
      eq([colour(other), colour(repo)], [3, undefined], 'the side bar gets the colour at once');
      eq(colour(other, tabSent), 3, 'and the log tab');
    });
    eq(store.get('git-spirit.repoColors'), { [other]: 3 }, 'kept in the workspace state');
    // Refused: a folder Git Spirit doesn't list, and anything but a palette index or null.
    for (const m of [{ root: tmp, color: 1 }, { root: other, color: 4 }, { root: other, color: -1 }, { root: other, color: 1.5 }, { root: other, color: '3' }, { root: other }]) {
      eq(await send({ type: 'setRepoColor', ...m }), [], JSON.stringify(m));
    }
    eq(store.get('git-spirit.repoColors'), { [other]: 3 }, 'nothing changed');
    // Stored when the palette was longer: no colour now.
    store.set('git-spirit.repoColors', { [other]: 7 });
    await send({ type: 'ready' });
    eq(colour(other), undefined, 'a colour the palette no longer has');
    await send({ type: 'setRepoColor', root: other, color: null });
    eq(colour(other), undefined, 'No Color takes it off');
    eq(store.get('git-spirit.repoColors'), {});
  } finally {
    vscode.workspace.workspaceFolders = saved;
    await send({ type: 'ready' });
  }
  eq(multi(), 'false', 'back to one');

  // A repository listed outside discovery (a restored tab's, in a folder discovery doesn't look into) counts too.
  const holder = path.join(tmp, 'colour-holder');
  const inner = path.join(holder, 'inner');
  mkdirSync(holder, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', inner]);
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.x', 'commit', '-q', '--allow-empty', '-m', 'first'], { cwd: inner });
  vscode.workspace.workspaceFolders = [...saved, { uri: vscode.Uri.file(holder) }];
  const panel = vscode.window.createWebviewPanel('git-spirit.editor', 'inner');
  try {
    await send({ type: 'ready' });
    eq(multi(), 'false', 'discovery alone does not find it');
    await globalThis.__providers['serializer:git-spirit.editor'].deserializeWebviewPanel(panel, { root: inner });
    await provider.onMessage({ type: 'ready' }, panel.webview);
    eq(panel.webview.sent.filter((m) => m.type === 'repos').pop()?.repos.map((r) => r.root).sort(), [inner, repo].sort());
    eq(multi(), 'true', 'listed by the restored tab: several');
  } finally {
    panel.dispose();
    vscode.workspace.workspaceFolders = saved;
    await provider.reload();
    await send({ type: 'ready' });
  }
});

test('a local branch never pushed counts the commits no remote branch has, in its badge and the repository list', async () => {
  const home = g('symbolic-ref', '--short', 'HEAD');
  const saved = vscode.workspace.workspaceFolders;
  const other = path.join(tmp, 'unpub-other');
  execFileSync('git', ['init', '-q', '-b', 'main', other]);
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.x', 'commit', '-q', '--allow-empty', '-m', 'first'], { cwd: other });
  const one = g('commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'only here');
  g('branch', 'unpub-none', 'HEAD');
  g('branch', 'unpub-one', one);
  try {
    await send({ type: 'refresh' });
    const ref = (name) => last('state').state.refs.find((r) => r.name === name);
    const tracking = last('state').state.refs.find((r) => r.kind === 'local' && r.upstream);
    ok(tracking, 'a branch with an upstream to compare with');
    eq([ref('unpub-none')?.unpublished, ref('unpub-one')?.unpublished, tracking.unpublished], [0, 1, undefined], 'none yet, one, and a branch with an upstream');
    // Checked out: the repository list says so too.
    g('checkout', '-q', 'unpub-one');
    await send({ type: 'refresh' });
    eq(provider.summaries().find((s) => s.root === repo)?.unpublished, 1);
    // Out of sight (the side bar shows another repository), only the current branch is counted.
    vscode.workspace.workspaceFolders = [...saved, { uri: vscode.Uri.file(other) }];
    await send({ type: 'ready' });
    await send({ type: 'setRepo', root: other });
    const session = provider.sessions.get(repo);
    await session.loadState();
    const hidden = (name) => session.refs.find((r) => r.name === name)?.unpublished;
    eq([hidden('unpub-one'), hidden('unpub-none')], [1, undefined], 'the current branch only');
    eq(provider.summaries().find((s) => s.root === repo)?.unpublished, 1, 'still in the repository list');
  } finally {
    vscode.workspace.workspaceFolders = saved;
    await send({ type: 'ready' });
    await send({ type: 'setRepo', root: repo });
    g('checkout', '-q', home);
    g('branch', '-D', 'unpub-none', 'unpub-one');
    await send({ type: 'refresh' });
  }
});

test('rebase the current branch onto a commit', async () => {
  const home = g('symbolic-ref', '--short', 'HEAD');
  const start = g('rev-parse', 'HEAD');
  // A commit elsewhere, on top of start; the branch to rebase left start's parent.
  const onto = g('commit-tree', `${start}^{tree}`, '-p', start, '-m', 'elsewhere');
  try {
    g('checkout', '-q', '-b', 'gm-rebase-onto', 'HEAD~1');
    writeFileSync(path.join(repo, 'rebased.txt'), 'mine\n');
    g('add', 'rebased.txt');
    g('commit', '-q', '-m', 'mine');
    await send({ type: 'refresh' });
    // The menu named another branch than the current one now: nothing is rebased.
    const before = g('rev-parse', 'HEAD');
    await send({ type: 'commitAction', action: 'rebaseOnto', hashes: [onto], branch: home });
    eq(g('rev-parse', 'HEAD'), before, 'another branch');
    ok(vlog.some(([k, m]) => k === 'info' && m === 'The current branch is now gm-rebase-onto. Open the menu again.'), 'says why');
    await send({ type: 'commitAction', action: 'rebaseOnto', hashes: [onto], branch: 'gm-rebase-onto' });
    eq([g('rev-parse', 'HEAD~1'), g('log', '-1', '--format=%s'), g('symbolic-ref', '--short', 'HEAD')], [onto, 'mine', 'gm-rebase-onto']);
  } finally {
    g('checkout', '-q', '-f', home);
    g('branch', '-q', '-D', 'gm-rebase-onto');
    await send({ type: 'refresh' });
  }
});

test('merge a branch without a fast-forward, or squashed', async () => {
  const home = g('symbolic-ref', '--short', 'HEAD');
  const start = g('rev-parse', 'HEAD');
  g('checkout', '-q', '-b', 'gm-feature');
  writeFileSync(path.join(repo, 'feature.txt'), 'feature\n');
  g('add', 'feature.txt');
  g('commit', '-q', '-m', 'feature commit');
  const tip = g('rev-parse', 'HEAD');
  g('checkout', '-q', home);
  // A tag of the same name, on another commit: git would take it for the short name.
  g('tag', 'gm-feature', start);
  await send({ type: 'refresh' });
  await send({ type: 'refAction', action: 'mergeNoFf', ref: 'refs/heads/gm-feature' });
  eq(g('rev-list', '--parents', '-n1', 'HEAD').split(' '), [g('rev-parse', 'HEAD'), start, tip], 'a merge commit of the branch, though a fast-forward was possible');
  g('reset', '-q', '--hard', start);
  await send({ type: 'refAction', action: 'mergeSquash', ref: 'refs/heads/gm-feature' });
  eq(g('rev-parse', 'HEAD'), start, 'no commit yet');
  eq(g('diff', '--cached', '--name-only'), 'feature.txt', 'the changes are staged');
  g('reset', '-q', '--hard', start);
  await send({ type: 'refAction', action: 'mergeSquash', ref: 'refs/tags/gm-feature' });
  ok(vlog.some(([k, m]) => k === 'info' && /nothing to squash/.test(m)), 'a ref already in HEAD has nothing to squash');
  g('tag', '-d', 'gm-feature');
  g('branch', '-q', '-D', 'gm-feature');
});

test('a remote branch named like an option reaches git as a ref, not as an option', async () => {
  // A remote can publish such a name; fetched, it becomes origin/--version. Taken for an option,
  // `git fetch origin --version` would succeed without fetching anything.
  g('update-ref', 'refs/remotes/origin/--version', 'HEAD');
  await send({ type: 'refresh' });
  const errors = vlog.filter(([k]) => k === 'error').length;
  await send({ type: 'refAction', action: 'fetchBranch', ref: 'refs/remotes/origin/--version' });
  ok(vlog.filter(([k]) => k === 'error').length > errors, 'git looked for the branch --version on the remote, and found none');
  g('update-ref', '-d', 'refs/remotes/origin/--version');
});

test("what's new on the upstream, then pull it with a rebase or a merge", async () => {
  const home = g('symbolic-ref', '--short', 'HEAD');
  const start = g('rev-parse', 'HEAD');
  g('checkout', '-q', '-b', 'gm-up');
  writeFileSync(path.join(repo, 'upstream.txt'), 'upstream work\n');
  g('add', 'upstream.txt');
  g('commit', '-q', '-m', 'upstream work');
  const tip = g('rev-parse', 'HEAD');
  // A remote that is this repository: gm-behind tracks self/gm-up, one commit behind it.
  g('remote', 'add', 'self', repo);
  g('fetch', '-q', 'self', 'gm-up');
  g('checkout', '-q', '-b', 'gm-behind', start);
  g('branch', '-q', '-u', 'self/gm-up');
  await send({ type: 'refresh' });
  await send({ type: 'refAction', action: 'compareUpstream', ref: 'refs/heads/gm-behind' });
  const { title, resources } = reviewed();
  ok(title.includes('self/gm-up since gm-behind'), title);
  eq(resources.map(([, , r]) => query(r).file), ['upstream.txt']);
  eq(last('setFilter').filter.branches, ['refs/heads/gm-behind..refs/remotes/self/gm-up']);
  // A commit of its own too: the branches diverge, so a rebase and a merge differ.
  writeFileSync(path.join(repo, 'local.txt'), 'local work\n');
  g('add', 'local.txt');
  g('commit', '-q', '-m', 'local work');
  const own = g('rev-parse', 'HEAD');
  await send({ type: 'refAction', action: 'pullRebase', ref: 'refs/heads/gm-behind' });
  eq(g('rev-parse', 'HEAD~1'), tip, 'rebased onto the upstream');
  eq(g('rev-list', '--parents', '-n1', 'HEAD').split(' ').length, 2, 'linear');
  ok(existsSync(path.join(repo, 'local.txt')), 'its own change kept');
  g('reset', '-q', '--hard', own);
  await send({ type: 'refAction', action: 'pullMerge', ref: 'refs/heads/gm-behind' });
  eq(g('rev-list', '--parents', '-n1', 'HEAD').split(' ').slice(1), [own, tip], 'merged the upstream');
  g('checkout', '-q', home);
  g('branch', '-q', '-D', 'gm-up', 'gm-behind');
  g('remote', 'remove', 'self');
  await send({ type: 'setFilter', filter: {} });
});

test('switch to a local branch behind its upstream and pull it up to date', async () => {
  const home = g('symbolic-ref', '--short', 'HEAD');
  const start = g('rev-parse', 'HEAD');
  g('checkout', '-q', '-b', 'gm-src');
  writeFileSync(path.join(repo, 'ahead.txt'), 'ahead\n');
  g('add', 'ahead.txt');
  g('commit', '-q', '-m', 'ahead');
  const tip = g('rev-parse', 'HEAD');
  g('checkout', '-q', home);
  // gm-local tracks self/gm-src from one commit behind.
  g('remote', 'add', 'self', repo);
  g('fetch', '-q', 'self', 'gm-src');
  g('branch', '-q', 'gm-local', start);
  g('branch', '-q', '-u', 'self/gm-src', 'gm-local');
  // A tag of the branch's name makes `symbolic-ref --short HEAD` say heads/gm-local; pull.rebase
  // must not turn the fast-forward into a rebase.
  g('tag', 'gm-local', start);
  g('config', 'pull.rebase', 'true');
  await send({ type: 'refresh' });
  await send({ type: 'refAction', action: 'checkoutUpdate', ref: 'refs/heads/gm-local' });
  eq([g('symbolic-ref', 'HEAD'), g('rev-parse', 'HEAD')], ['refs/heads/gm-local', tip]);
  g('config', '--unset', 'pull.rebase');
  g('checkout', '-q', home);
  g('tag', '-d', 'gm-local');
  g('branch', '-q', '-D', 'gm-src', 'gm-local');
  g('remote', 'remove', 'self');
});

test('fetch one remote branch', async () => {
  const remote = g('for-each-ref', '--format=%(refname)', 'refs/remotes/origin')
    .split('\n')
    .find((r) => !r.endsWith('/HEAD') && g('rev-list', '--count', r) !== '1');
  const real = g('rev-parse', remote);
  g('update-ref', remote, `${real}~1`);
  await send({ type: 'refresh' });
  await send({ type: 'refAction', action: 'fetchBranch', ref: remote });
  eq(g('rev-parse', remote), real);
});

test("the review tab's collapse/expand toggle runs VS Code's own commands, on the toolbar's editor", async () => {
  const before = vlog.length;
  // The toolbar's arguments: the editor's resource and its group.
  const uri = vscode.Uri.parse('multi-diff-editor:/review');
  await globalThis.__commands['git-spirit.collapseAllDiffs'](uri, { groupId: 2 });
  await globalThis.__commands['git-spirit.expandAllDiffs'](uri, { groupId: 2 });
  eq(vlog.slice(before).filter(([k]) => k === 'command'), [
    ['command', 'multiDiffEditor.collapseAll', String(uri), '{"groupId":2}'],
    ['command', 'multiDiffEditor.expandAll', String(uri), '{"groupId":2}'],
  ]);
});

test("the review tab's wrap button sets the user's diffEditor.wordWrap, never the workspace's", async () => {
  const config = () => vlog.filter(([k]) => k === 'config').map(([, ...a]) => a);
  const before = config().length;
  await globalThis.__commands['git-spirit.wrapDiffLines']();
  await globalThis.__commands['git-spirit.unwrapDiffLines']();
  eq(config().slice(before), [
    ['diffEditor.wordWrap', 'on', vscode.ConfigurationTarget.Global],
    ['diffEditor.wordWrap', 'off', vscode.ConfigurationTarget.Global],
  ]);
  // A workspace's own value wins over the user's: the project's setting is left alone, and said so.
  globalThis.__workspaceConfig = { 'diffEditor.wordWrap': 'off' };
  await globalThis.__commands['git-spirit.wrapDiffLines']();
  delete globalThis.__workspaceConfig;
  delete globalThis.__config['diffEditor.wordWrap'];
  eq(config().length, before + 2, 'nothing written');
  ok(vlog.some(([k, m]) => k === 'info' && /workspace's settings set diffEditor\.wordWrap/.test(m)));
});

test('file history command sets a path filter', async () => {
  const file = path.join(repo, g('ls-files').split('\n')[0]);
  await send({ type: 'ready' });
  globalThis.__panel = undefined;
  await provider.showFileHistory(vscode.Uri.file(file));
  // It opens (or reuses) the repository's log tab and filters it once the tab is ready.
  const panel = globalThis.__panel;
  assert.ok(panel, 'log tab opened');
  await provider.onMessage({ type: 'ready' }, panel.webview);
  assert.deepEqual(panel.webview.sent.find((m) => m.type === 'filterSync')?.filter.paths, [path.relative(repo, file)]);
  assert.deepEqual(last('filterSync')?.filter.paths, [path.relative(repo, file)], 'the side views of the repository show it too');
  await provider.onMessage({ type: 'setFilter', filter: {} }, panel.webview);
  panel.dispose();
});

function conflictSetup() {
  const base = g('symbolic-ref', '--short', 'HEAD');
  writeFileSync(path.join(repo, 'conflict.txt'), 'line one\n');
  g('add', 'conflict.txt');
  g('commit', '-qm', 'add conflict.txt');
  for (const [b, text] of [['side-a', 'from a\n'], ['side-b', 'from b\n'], ['side-c', 'from c\n']]) {
    g('checkout', '-qb', b, base);
    writeFileSync(path.join(repo, 'conflict.txt'), text);
    g('commit', '-qam', `change on ${b}`);
  }
  g('checkout', '-q', 'side-a');
  return base;
}

test('merge conflict: detected, keep ours, continue', async () => {
  conflictSetup();
  await send({ type: 'refAction', action: 'merge', ref: 'refs/heads/side-b' });
  await send({ type: 'refresh' });
  const op = last('state').state.operation;
  assert.equal(op.kind, 'merge');
  assert.equal(op.ours, 'side-a');
  assert.match(op.theirs, /side-b/);
  assert.deepEqual(op.conflicts, [{ path: 'conflict.txt', code: 'UU' }]);
  await send({ type: 'operation', action: 'continue' });
  assert.ok(g('rev-parse', '-q', '--verify', 'MERGE_HEAD'), 'continue refused while conflicts remain');
  await send({ type: 'conflict', action: 'ours', path: 'conflict.txt' });
  assert.equal(readFileSync(path.join(repo, 'conflict.txt'), 'utf8'), 'from a\n');
  await send({ type: 'operation', action: 'continue' });
  assert.equal(g('show', '-s', '--format=%P', 'HEAD').split(' ').length, 2, 'merge commit created');
  await send({ type: 'refresh' });
  assert.equal(last('state').state.operation, undefined);
});

test('rebase conflict: labels sides, keep theirs, continue', async () => {
  g('checkout', '-q', 'side-c');
  await send({ type: 'refAction', action: 'rebase', ref: 'refs/heads/side-b' });
  await send({ type: 'refresh' });
  const op = last('state').state.operation;
  assert.equal(op.kind, 'rebase');
  assert.match(op.ours, /side-b.*rebasing onto/);
  assert.match(op.theirs, /side-c/);
  await send({ type: 'conflict', action: 'theirs', path: 'conflict.txt' });
  assert.equal(readFileSync(path.join(repo, 'conflict.txt'), 'utf8'), 'from c\n', '"theirs" during a rebase is the commit being replayed');
  await send({ type: 'operation', action: 'continue' });
  assert.equal(g('rev-parse', 'HEAD~1'), g('rev-parse', 'side-b'));
  assert.equal(g('symbolic-ref', '--short', 'HEAD'), 'side-c');
});

test('merge conflict: mark resolved warns on markers, abort restores', async () => {
  g('checkout', '-qb', 'side-d', 'side-b~1');
  writeFileSync(path.join(repo, 'conflict.txt'), 'from d\n');
  g('commit', '-qam', 'change on side-d');
  const before = g('rev-parse', 'HEAD');
  await send({ type: 'refAction', action: 'merge', ref: 'refs/heads/side-b' });
  assert.equal((await provider.git.conflicts()).length, 1);
  answer(undefined); // decline "still contains conflict markers"
  await send({ type: 'conflict', action: 'resolved', path: 'conflict.txt' });
  assert.equal((await provider.git.conflicts()).length, 1, 'not staged while markers remain');
  answer('Abort');
  await send({ type: 'operation', action: 'abort' });
  assert.equal(g('rev-parse', 'HEAD'), before);
  assert.throws(() => g('rev-parse', '-q', '--verify', 'MERGE_HEAD'), 'no merge in progress');
});

test('crafted revision URIs and webview messages are refused', async () => {
  const evil = vscode.Uri.from({ scheme: 'git-spirit', path: '/x', query: JSON.stringify({ root: repo, ref: '--output=/tmp/git-spirit-pwned' }) });
  assert.equal(await content.provideTextDocumentContent(evil), '');
  const outside = vscode.Uri.from({ scheme: 'git-spirit', path: '/etc/passwd', query: JSON.stringify({ root: '/', ref: 'HEAD' }) });
  assert.equal(await content.provideTextDocumentContent(outside), '');
  await assert.rejects(provider.onMessage({ type: 'review', hashes: ['--output=/tmp/x'] }));
  // A URI showing one file but naming another in its query: nothing is served, nothing applied.
  const head = g('rev-parse', 'HEAD');
  const [shownFile, otherFile] = g('ls-files').split('\n');
  const swapped = vscode.Uri.file(path.join(repo, shownFile)).with({ scheme: 'git-spirit', query: JSON.stringify({ root: repo, ref: head, file: otherFile, change: { base: 'HEAD~1' } }) });
  eq(await content.provideTextDocumentContent(swapped), '');
  vlog.length = 0;
  await globalThis.__commands['git-spirit.cherryPickFile'](swapped);
  ok(!vlog.some((l) => l[0] === 'progress'), 'a URI that names another file than it shows runs nothing');
  const back = vscode.Uri.from({ scheme: 'git-spirit', path: '/x', query: JSON.stringify({ root: repo, ref: head, file: '..\\..\\etc\\passwd' }) });
  eq(await content.provideTextDocumentContent(back), '', 'a .. with a backslash is refused too');
  mkdirSync(path.join(repo, 'not-a-root'), { recursive: true });
  const inner = vscode.Uri.file(path.join(repo, 'not-a-root', shownFile)).with({ scheme: 'git-spirit', query: JSON.stringify({ root: path.join(repo, 'not-a-root'), ref: head, file: shownFile }) });
  eq(await content.provideTextDocumentContent(inner), '', 'a folder inside the repository is not a root: git would read the file of the top folder');
  rmSync(path.join(repo, 'not-a-root'), { recursive: true, force: true });
  vlog.length = 0;
  await globalThis.__commands['git-spirit.cherryPickFile'](changeUri('HEAD', 'README.md', '--output=/tmp/git-spirit-pwned'));
  ok(!vlog.some((l) => l[0] === 'progress'), 'a crafted base runs no git command');
  await globalThis.__commands['git-spirit.cherryPickFile'](changeUri('HEAD', '../../etc/passwd', 'HEAD~1'));
  ok(!vlog.some((l) => l[0] === 'progress'), 'a path outside the repository runs no git command');
  await assert.rejects(provider.onMessage({ type: 'fileCounts', hashes: ['--output=/tmp/x'] }));
  await assert.rejects(provider.onMessage({ type: 'setFilter', filter: { branches: ['--exec=touch /tmp/x'] } }));
});

test('the log also opens as an editor tab; views of the same repository share its log', async () => {
  await send({ type: 'setFilter', filter: { authors: ['Nobody Atall'] } });
  await globalThis.__commands['git-spirit.openEditor']();
  const panel = globalThis.__panel;
  assert.match(panel.webview.html, /Content-Security-Policy/);
  assert.match(panel.webview.html, /data-mode="log"/, 'a log tab shows the log only');
  await provider.onMessage({ type: 'ready' }, panel.webview);
  assert.deepEqual(panel.webview.sent.find((m) => m.type === 'filterSync')?.filter, { authors: ['Nobody Atall'] }, 'a view that opens later joins the current filter, without sending it back');
  assert.ok(panel.webview.sent.some((m) => m.type === 'log'), 'editor tab receives the log');
  msgs = [];
  await provider.onMessage({ type: 'setFilter', filter: {} }, panel.webview);
  assert.ok(msgs.some((m) => m.type === 'log'), 'the side bar view gets the log too (its branch dots take the log\'s colours)');
  panel.dispose();
});


test('several repositories: one session each, a log tab per repository', async () => {
  const second = path.join(tmp, 'second');
  execFileSync('git', ['init', '-q', '-b', 'main', second]);
  const g2 = (...a) => execFileSync('git', a, { cwd: second, encoding: 'utf8' }).trim();
  g2('config', 'user.name', 'T'); g2('config', 'user.email', 't@e.x');
  g2('commit', '-q', '--allow-empty', '-m', 'only commit in second');
  const saved = vscode.workspace.workspaceFolders;
  vscode.workspace.workspaceFolders = [...saved, { uri: vscode.Uri.file(second) }];
  await send({ type: 'ready' });
  assert.deepEqual(last('repos').repos.map((r) => r.root).sort(), [repo, second].sort(), 'both repositories listed');
  // A repository not on screen starts in the background; its branch follows in a later list.
  let entry;
  for (let i = 0; i < 100 && !(entry = last('repos').repos.find((r) => r.root === second && r.branch)); i++) await new Promise((r) => setTimeout(r, 20));
  eq([entry?.name, entry?.branch], ['second', 'main']);
  // Each repository's log tab shows only its own commits.
  await globalThis.__commands['git-spirit.openEditor'](second);
  const tab2 = globalThis.__panel;
  await provider.onMessage({ type: 'ready' }, tab2.webview);
  eq(tab2.title, 'second [main]', 'the repository and its branch');
  eq(tab2.webview.sent.filter((m) => m.type === 'log').pop().rows.map((r) => r.subject), ['only commit in second']);
  await globalThis.__commands['git-spirit.openEditor'](repo);
  const tab1 = globalThis.__panel;
  assert.notEqual(tab1, tab2, 'a second tab, not the same one');
  await provider.onMessage({ type: 'ready' }, tab1.webview);
  ok(tab1.webview.sent.filter((m) => m.type === 'log').pop().rows.length > 1, 'first repository log');
  // The side views switch repository; the log tabs stay put.
  tab2.webview.sent = [];
  await send({ type: 'setRepo', root: second });
  eq(last('repos').current, second);
  ok(!tab2.webview.sent.some((m) => m.type === 'repos' && m.current !== second), 'tab 2 unchanged');
  // An action in one repository leaves the other alone.
  const before = g('rev-parse', 'HEAD');
  await provider.onMessage({ type: 'commitAction', action: 'newTag', hashes: [g2('rev-parse', 'HEAD')] }, tab2.webview).catch(() => {});
  eq(g('rev-parse', 'HEAD'), before);
  await send({ type: 'setRepo', root: repo });
  // Picking a repository in a log tab moves the side bar along with it.
  tab1.webview.sent = [];
  await provider.onMessage({ type: 'setRepo', root: second }, tab1.webview);
  eq(last('repos').current, second);
  // That repository has its own tab: tab 1 stays on its own, and its list says so again.
  eq(tab1.webview.sent.filter((m) => m.type === 'repos').pop()?.current, repo, "tab 1's repository list back on its own");
  await send({ type: 'setRepo', root: repo });
  // A filtered tab switching to a repository with no filter: the old chips go.
  tab2.dispose();
  await provider.onMessage({ type: 'setFilter', filter: { authors: ['Nobody Atall'] } }, tab1.webview);
  tab1.webview.sent = [];
  await provider.onMessage({ type: 'setRepo', root: second }, tab1.webview);
  eq(tab1.webview.sent.find((m) => m.type === 'filterSync')?.filter, {}, "second's filter, none, replaces the first one's");
  await provider.onMessage({ type: 'setRepo', root: repo }, tab1.webview);
  await provider.onMessage({ type: 'setFilter', filter: {} }, tab1.webview);
  await send({ type: 'setRepo', root: repo });
  vscode.workspace.workspaceFolders = saved;
  tab1.dispose();
});

test('with OpenCode installed, a repository in the list and a log tab in view start an OpenCode chat there', async () => {
  const second = path.join(tmp, 'second');
  const saved = vscode.workspace.workspaceFolders;
  vscode.workspace.workspaceFolders = [...saved, { uri: vscode.Uri.file(second) }];
  const chats = (from) => vlog.slice(from).filter((l) => l[0] === 'command' && l[1] === 'opencode.chat.newSessionHere');
  const chat = (root) => ['command', 'opencode.chat.newSessionHere', `file:${root}`];
  const installed = vscode.extensions.getExtension;
  vscode.extensions.getExtension = (id) => (id === 'kiakimov.opencode' ? {} : undefined);
  try {
    await send({ type: 'ready' });
    eq(last('settings').openCode, true, 'the repository menu offers the chat');
    let from = vlog.length;
    await send({ type: 'openCodeChat', root: second });
    eq(chats(from), [chat(second)], 'the repository clicked');
    from = vlog.length;
    await send({ type: 'openCodeChat', root: tmp });
    eq(chats(from), [], 'only a repository Git Spirit shows');
    // The "…" menu: the log tab in view, whichever editor group is active.
    await globalThis.__commands['git-spirit.openEditor'](repo);
    const tab1 = globalThis.__panel;
    tab1.visible = false;
    from = vlog.length;
    await globalThis.__commands['git-spirit.newOpenCodeChat']();
    eq(chats(from), [], 'no log tab in view');
    tab1.visible = true;
    await globalThis.__commands['git-spirit.newOpenCodeChat']();
    eq(chats(from), [chat(repo)], "the log tab's repository");
    // Two log tabs in view: the menu does not tell which, so the user picks.
    await globalThis.__commands['git-spirit.openEditor'](second);
    const tab2 = globalThis.__panel;
    from = vlog.length;
    answer(1);
    await globalThis.__commands['git-spirit.newOpenCodeChat']();
    eq(chats(from), [chat(second)], 'the repository picked');
    tab1.dispose();
    tab2.dispose();
  } finally {
    vscode.extensions.getExtension = installed;
    vscode.workspace.workspaceFolders = saved;
  }
  await send({ type: 'ready' });
  eq(last('settings').openCode, false, 'without OpenCode, no chat in the menu');
  const from = vlog.length;
  await send({ type: 'openCodeChat', root: repo });
  eq(vlog.slice(from), [['info', 'Git Spirit: OpenCode is not installed.']]);
});

/**
 * Repositories for Fetch All, beside `repo`, sorted by name before it: two clones with a remote,
 * one with none, a worktree of the first clone, and a clone that leaves the workspace mid-run.
 */
function fetchAllRepos() {
  const at = (name) => path.join(tmp, name);
  const clone = (name) => {
    if (!existsSync(at(name))) execFileSync('git', ['clone', '-q', SOURCE, at(name)]);
    return at(name);
  };
  const a = clone('fa-a');
  const b = clone('fa-b');
  const c = at('fa-c');
  if (!existsSync(c)) {
    execFileSync('git', ['init', '-q', '-b', 'main', c]);
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.x', 'commit', '-q', '--allow-empty', '-m', 'no remote'], { cwd: c });
  }
  const d = at('fa-d');
  if (!existsSync(d)) execFileSync('git', ['worktree', 'add', '-q', '-b', 'fa-worktree', d], { cwd: a });
  const e = clone('fa-e');
  return { a, b, c, d, e };
}
const trackingRef = (root) =>
  execFileSync('git', ['for-each-ref', '--format=%(refname)', 'refs/remotes/origin'], { cwd: root, encoding: 'utf8' }).trim().split('\n').find((r) => !r.endsWith('/HEAD'));
const hasRef = (root, ref) => execFileSync('git', ['for-each-ref', '--format=%(refname)', ref], { cwd: root, encoding: 'utf8' }).trim() === ref;
const dropRef = (root, ref) => execFileSync('git', ['update-ref', '-d', ref], { cwd: root });
/** Runs `fn` with the workspace holding `repo` and the Fetch All repositories. */
async function withFetchAllRepos(fn) {
  const repos = fetchAllRepos();
  const saved = vscode.workspace.workspaceFolders;
  vscode.workspace.workspaceFolders = [...saved, ...Object.values(repos).map((r) => ({ uri: vscode.Uri.file(r) }))];
  try {
    await send({ type: 'ready' });
    // Every session started (their shared git directory known), not only the one on screen.
    for (let i = 0; i < 100 && Object.values(repos).some((r) => !provider.sessions.get(r)?.commonDir); i++) await new Promise((r) => setTimeout(r, 20));
    await fn(repos, last('repos').repos.length);
  } finally {
    vscode.workspace.workspaceFolders = saved;
    await send({ type: 'ready' });
  }
}

test('Fetch All fetches every repository with a remote, once per shared git directory, under one progress', async () => {
  await withFetchAllRepos(async ({ a, b, c, d, e }, count) => {
    eq(count, 6, 'repo and the five Fetch All repositories');
    const proto = Object.getPrototypeOf(provider.sessions.get(repo));
    const fetchForAll = proto.fetchForAll;
    const calls = [];
    proto.fetchForAll = function (signal) {
      calls.push(this.root);
      // The first fetch takes the last repository out of the workspace while it waits its turn.
      if (calls.length === 1) {
        vscode.workspace.workspaceFolders = vscode.workspace.workspaceFolders.filter((f) => f.uri.fsPath !== e);
        provider.repos = provider.repos.filter((r) => r !== e);
        provider.sessions.get(e)?.dispose();
        provider.sessions.delete(e);
      }
      return fetchForAll.call(this, signal);
    };
    const refs = Object.fromEntries([repo, a, b].map((r) => [r, trackingRef(r)]));
    for (const [r, ref] of Object.entries(refs)) dropRef(r, ref);
    const from = vlog.length;
    try {
      await Promise.all([provider.onMessage({ type: 'fetchAll' }), provider.onMessage({ type: 'fetchAll' })]);
    } finally {
      proto.fetchForAll = fetchForAll;
    }
    for (const [r, ref] of Object.entries(refs)) ok(hasRef(r, ref), `${path.basename(r)}: the remote branch is back`);
    eq(calls.filter((r) => r === a || r === d).length, 1, 'one fetch for a repository and its worktree');
    ok(calls.includes(c) && calls.includes(b) && calls.includes(repo), 'every other repository asked');
    ok(!calls.includes(e) && !provider.sessions.has(e), 'the repository that left the workspace: no fetch, no new session');
    const seen = vlog.slice(from);
    eq(seen.filter((l) => l[0] === 'progress'), [['progress', 'Fetching 6 repositories']], 'one progress for all');
    ok(seen.some((l) => l[0] === 'status' && l[1] === 'Git Spirit: Fetch All is still running'), 'the second click waits');
    ok(seen.some((l) => l[0] === 'status' && l[1] === 'Git Spirit: fetched 4 of 6 repositories'), 'repo, fa-a with its worktree and fa-b; not fa-c (no remote) nor fa-e');
    eq(seen.filter((l) => l[0] === 'info' || l[0] === 'error'), [], 'no message about the repository without a remote');
  });
});

test('Fetch All names busy repositories and failures once, and stops when cancelled', async () => {
  await withFetchAllRepos(async ({ a, b }) => {
    const realUrl = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: a, encoding: 'utf8' }).trim();
    execFileSync('git', ['remote', 'set-url', 'origin', path.join(tmp, 'nowhere')], { cwd: a });
    const busySession = provider.sessions.get(b);
    busySession.busy = 'Push';
    let from = vlog.length;
    try {
      await provider.onMessage({ type: 'fetchAll' });
    } finally {
      busySession.busy = undefined;
      execFileSync('git', ['remote', 'set-url', 'origin', realUrl], { cwd: a });
    }
    let seen = vlog.slice(from);
    const errors = seen.filter((l) => l[0] === 'error');
    eq(errors.length, 1, 'one message for the failures');
    assert.match(errors[0][1], /^Fetch failed in fa-a, fa-d: /, 'the repository and its worktree');
    eq(seen.filter((l) => l[0] === 'info'), [['info', 'Git Spirit: not fetched, busy with another command: fa-b. Fetch again when it is done.']]);

    // Cancelled before any repository's turn: none is fetched.
    const ref = trackingRef(b);
    dropRef(b, ref);
    const withProgress = vscode.window.withProgress;
    vscode.window.withProgress = (o, f) => (vlog.push(['progress', o.title]), f({ report() {} }, { isCancellationRequested: true, onCancellationRequested: (cb) => (cb(), { dispose() {} }) }));
    from = vlog.length;
    try {
      await provider.onMessage({ type: 'fetchAll' });
    } finally {
      vscode.window.withProgress = withProgress;
    }
    seen = vlog.slice(from);
    ok(!hasRef(b, ref), 'nothing fetched');
    ok(seen.some((l) => l[0] === 'status' && /^Git Spirit: fetched 0 of \d+ repositories \(cancelled\)$/.test(l[1])), 'said so');
    await provider.onMessage({ type: 'fetchAll' });
    ok(hasRef(b, ref), 'the next Fetch All brings it back');
  });
});

test('diffs work when the workspace is opened through a symlink', async () => {
  const link = path.join(tmp, 'link');
  try {
    (await import('fs')).symlinkSync(repo, link, 'junction');
  } catch {
    return; // no symlink permission (Windows without developer mode)
  }
  const saved = vscode.workspace.workspaceFolders;
  vscode.workspace.workspaceFolders = [{ uri: vscode.Uri.file(link) }];
  const file = g('ls-files').split('\n')[0];
  const uri = vscode.Uri.from({ scheme: 'git-spirit', path: '/' + file, query: JSON.stringify({ root: repo, ref: 'HEAD' }) });
  assert.equal(await content.provideTextDocumentContent(uri), g('show', `HEAD:${file}`) + '\n');
  vscode.workspace.workspaceFolders = saved;
});

test('side bar view: showing it shows only the branches; a click on a branch opens the log tab at its tip, a double click reviews it', async () => {
  const sideView = () => {
    const webview = { options: {}, html: '', cspSource: '', asWebviewUri: (u) => u, sent: [], postMessage(m) { this.sent.push(m); }, onDidReceiveMessage: () => ({ dispose() {} }) };
    // Closed at the end, so the view leaves the provider and later tests don't post to it.
    const disposed = new vscode.EventEmitter();
    return { viewType: 'git-spirit.branches', title: 'Branches', webview, visible: true, onDidChangeVisibility: () => ({ dispose() {} }), onDidDispose: disposed.event, dispose: () => disposed.fire() };
  };
  // Asked for in the settings: the log tab comes up with the side bar, as before.
  globalThis.__panel = undefined;
  globalThis.__config = { openLogFromSidebar: true };
  const asked = sideView();
  try {
    provider.resolveWebviewView(asked);
    await new Promise((r) => setTimeout(r, 50));
  } finally {
    delete globalThis.__config;
  }
  ok(globalThis.__panel, 'log tab opened with the sidebar when asked for');
  globalThis.__panel.dispose();
  asked.dispose();

  globalThis.__panel = undefined;
  const view = sideView();
  const side = view.webview;
  provider.resolveWebviewView(view);
  assert.match(side.html, /data-mode="sidebar"/);
  await new Promise((r) => setTimeout(r, 50));
  eq(globalThis.__panel, undefined, 'by default no log tab: the user picks what to open');
  await provider.onMessage({ type: 'ready' }, side);
  eq(globalThis.__panel, undefined, 'not once the view is loaded either');
  // The view keeps its own title: VS Code shows it as the container's, "Git Spirit".
  const initialTitle = view.title;
  const titleStays = async (what) => {
    await new Promise((r) => setTimeout(r, 200));
    eq(view.title, initialTitle, what);
  };
  await titleStays('not named after the repository shown');
  const tip = g('rev-parse', 'HEAD~1');
  // A click opens the log tab and selects the tip without opening the review tab, also while the tab is still loading.
  await provider.onMessage({ type: 'openLog', reveal: tip, review: false }, side);
  const panel = globalThis.__panel;
  ok(panel, 'the click opened the log tab');
  await provider.onMessage({ type: 'ready' }, panel.webview); // the new tab's webview finishing its load
  const reveals = () => panel.webview.sent.filter((m) => m.type === 'reveal').map((m) => [m.hash, m.review]);
  assert.deepEqual(reveals(), [[tip, false]]);
  panel.webview.sent = [];
  // A double click opens it in the review tab too; the tab is open, so it is revealed right away.
  await provider.onMessage({ type: 'openLog', reveal: tip }, side);
  assert.deepEqual(reveals(), [[tip, true]]);
  panel.dispose();

  // Neither another repository, a checkout, nor no repository at all changes the title.
  const second = path.join(tmp, 'second');
  const saved = vscode.workspace.workspaceFolders;
  try {
    vscode.workspace.workspaceFolders = [...saved, { uri: vscode.Uri.file(second) }];
    await provider.onMessage({ type: 'ready' }, side);
    await provider.onMessage({ type: 'setRepo', root: second }, side);
    await titleStays('another repository shown');
    execFileSync('git', ['checkout', '-q', '-b', 'title-follows'], { cwd: second });
    await provider.reload();
    await titleStays('a checkout');
    execFileSync('git', ['checkout', '-q', 'main'], { cwd: second });
    execFileSync('git', ['branch', '-q', '-D', 'title-follows'], { cwd: second });
    vscode.workspace.workspaceFolders = [];
    await provider.onMessage({ type: 'ready' }, side);
    await titleStays('no repository');
    ok(side.sent.some((m) => m.type === 'empty' && m.noRepo), 'and the list says why');
  } finally {
    vscode.workspace.workspaceFolders = saved;
    await provider.onMessage({ type: 'ready' }, side);
    await provider.onMessage({ type: 'setRepo', root: repo }, side);
  }
  await titleStays('back on the first repository');
  view.dispose();
});

test('the review tab opens right of the log tab; from the side bar view, in the active editor group', async () => {
  await globalThis.__commands['git-spirit.openEditor']();
  const panel = globalThis.__panel;
  panel.viewColumn = 1;
  let refocused = 0;
  panel.reveal = () => refocused++;
  await provider.onMessage({ type: 'ready' }, panel.webview);
  const commands = () => vlog.filter((l) => l[0] === 'command' && l[1] !== 'setContext').map((l) => l[1]);
  vlog.length = 0;
  await provider.onMessage({ type: 'review', hashes: [g('rev-parse', 'HEAD')] }, panel.webview);
  eq(commands(), ['workbench.action.focusSecondEditorGroup', 'vscode.changes', 'multiDiffEditor.collapseAll'], 'opens beside the log, files collapsed');
  eq(refocused, 1, 'the keyboard goes back to the log');
  vlog.length = 0;
  await provider.onMessage({ type: 'review', hashes: [g('rev-parse', 'HEAD~1')] }, webview);
  eq(commands(), ['vscode.changes', 'multiDiffEditor.collapseAll']);
  vlog.length = 0;
  await provider.onMessage({ type: 'review', hashes: [g('rev-parse', 'HEAD')], focus: true }, panel.webview);
  eq(refocused, 1, 'Enter keeps the keyboard in the review tab');
  panel.dispose();
});

test('the review tab loads many file versions a few at a time', async () => {
  const head = g('rev-parse', 'HEAD');
  const files = g('ls-tree', '-r', '--name-only', head).split('\n').slice(0, 20);
  // Count git processes running at once while every version is asked for together.
  const cp = require('child_process');
  let running = 0;
  let peak = 0;
  const original = cp.spawn;
  cp.spawn = (...a) => {
    const p = original(...a);
    peak = Math.max(peak, ++running);
    p.on('close', () => running--);
    return p;
  };
  try {
    const texts = await Promise.all(files.map((f) => content.provideTextDocumentContent(vscode.Uri.from({ scheme: 'git-spirit', path: '/' + f, query: JSON.stringify({ root: repo, ref: head }) }))));
    eq(texts.map((t, i) => t === g('show', `${head}:${files[i]}`) + '\n' || t.startsWith('Binary file')).every(Boolean), true);
  } finally {
    cp.spawn = original;
  }
  ok(peak > 0 && peak <= 6, `at most 6 loads at once, saw ${peak} git processes`);
});

test('file versions VS Code no longer wants are not loaded', async () => {
  const head = g('rev-parse', 'HEAD');
  const files = g('ls-tree', '-r', '--name-only', head).split('\n').slice(0, 20);
  const cp = require('child_process');
  const spawn = cp.spawn;
  let runs = 0;
  cp.spawn = (...a) => (runs++, spawn(...a));
  const cancelled = { isCancellationRequested: true };
  try {
    // The first six take the free slots before anything is cancelled; the rest wait, and are.
    const asked = files.map((f, i) => content.provideTextDocumentContent(vscode.Uri.from({ scheme: 'git-spirit', path: '/' + f, query: JSON.stringify({ root: repo, ref: head }) }), i < 6 ? undefined : cancelled));
    const texts = await Promise.all(asked);
    eq(texts.slice(6).every((t) => t === ''), true);
  } finally {
    cp.spawn = spawn;
  }
  ok(runs <= 12, `the 14 cancelled ones ran no git (saw ${runs} runs for 6 files)`);
});

test('files are collapsed only in the review tab just opened, never in another tab of that title', async () => {
  const groups = vscode.window.tabGroups;
  // An older "Uncommitted changes" tab (another repository's) the user switches to while git runs.
  const older = { label: 'Uncommitted changes', isActive: true, group: { viewColumn: 1, isActive: true } };
  groups.all = [{ tabs: [older] }];
  const original = vscode.commands.executeCommand;
  vscode.commands.executeCommand = (id, ...a) => {
    const done = original(id, ...a);
    if (id === 'vscode.changes') groups.activeTabGroup.activeTab = older;
    return done;
  };
  appendFileSync(path.join(repo, 'README.md'), 'local\n');
  try {
    vlog.length = 0;
    await send({ type: 'reviewLocal', focus: true });
    ok(vlog.some((l) => l[0] === 'command' && l[1] === 'vscode.changes'), 'the review opened');
    ok(!vlog.some((l) => l[0] === 'command' && l[1] === 'multiDiffEditor.collapseAll'), 'the older tab was not collapsed');
  } finally {
    vscode.commands.executeCommand = original;
    groups.all = [];
    g('checkout', '--', 'README.md');
  }
});

test('of two reviews under way, only the one asked for last opens, whichever git finishes first', async () => {
  const hs = g('rev-list', '--first-parent', '-n8', 'HEAD').split('\n');
  vlog.length = 0;
  // A range (more git work) first, then one commit: the range must not land over it.
  await Promise.all([send({ type: 'review', hashes: hs }), send({ type: 'review', hashes: [hs[0]] })]);
  const titles = vlog.filter((l) => l[0] === 'command' && l[1] === 'vscode.changes').map((l) => l[2]);
  eq(titles.length, 1);
  ok(titles[0].startsWith(hs[0].slice(0, 8) + ' '), titles[0]);
});

test('uncommitted files: counted in the state, reviewed as git keeps them', () => withLogTab(async (tabSent) => {
  const [a, b, c] = g('ls-files').split('\n');
  try {
    appendFileSync(path.join(repo, a), 'staged\n');
    g('add', a);
    appendFileSync(path.join(repo, b), 'unstaged\n');
    writeFileSync(path.join(repo, 'brand-new.txt'), 'untracked\n');
    // Staged, then put back in the working copy: HEAD to the working copy shows nothing, yet the
    // next commit would change it.
    const original = readFileSync(path.join(repo, c));
    appendFileSync(path.join(repo, c), 'staged, then undone in the working copy\n');
    g('add', c);
    writeFileSync(path.join(repo, c), original);
    await send({ type: 'refresh' });
    eq(lastIn(tabSent, 'state').state.local, { staged: 2, unstaged: 3 }, 'the log tab shows the counts');
    await send({ type: 'reviewLocal', focus: true });
    const { title, resources } = reviewed();
    eq(title, 'Uncommitted changes');
    const staged = resources.filter(([, , r]) => r?.scheme === 'git-spirit');
    const unstaged = resources.filter(([, , r]) => r?.scheme === 'file');
    eq(staged.map(([, , r]) => query(r).file).sort(), [a, c].sort(), 'the staged block: HEAD to the index');
    ok(unstaged.every(([, l, r]) => !l || l.path === r.path), 'the index and the working copy have the same path: no rename');
    ok(staged.every(([, l, r]) => query(l).ref === g('rev-parse', 'HEAD') && query(r).ref === ':index' && !query(r).change), 'no cherry-pick from the index');
    eq(unstaged.map(([, , r]) => path.relative(repo, r.path)).sort(), [b, c, 'brand-new.txt'].sort(), 'the unstaged block: the index to the working copy');
    ok(!unstaged.find(([, , r]) => r.path.endsWith('brand-new.txt'))[1], 'an untracked file shows as added');
    eq(new Set(resources.map(([n]) => n.toString())).size, resources.length, 'a file in both blocks stays two files');
    // Unstaged first, staged below: VS Code orders the files by path, so the staged versions'
    // paths are in a folder beside the repository's, which sorts after it, named "[staged] …".
    eq(resources.map(([, , r]) => r?.scheme), [...unstaged.map(() => 'file'), ...staged.map(() => 'git-spirit')], 'the unstaged block first');
    const stagedPath = (f) => path.join(`${repo} (staged)`, path.dirname(f), `[staged] ${path.basename(f)}`);
    ok(staged.every(([n, l, r]) => [n, l, r].every((u) => u.path === stagedPath(query(r).file))), 'staged versions: "<repo> (staged)/…/[staged] <name>"');
    // A staged version an earlier build made (the working copy's path), as a restored tab keeps it.
    const old = vscode.Uri.file(path.join(repo, c)).with({ scheme: 'git-spirit', query: JSON.stringify({ root: repo, ref: ':index', file: c, layer: 'staged' }) });
    eq(await content.provideTextDocumentContent(old), g('show', `:${c}`) + '\n', 'an old staged version is still served');
    const index = staged.find(([, , r]) => query(r).file === c)[2];
    eq(await content.provideTextDocumentContent(index), g('show', `:${c}`) + '\n', 'the staged version is served');
  } finally {
    g('reset', '-q', '--hard');
    rmSync(path.join(repo, 'brand-new.txt'), { force: true });
  }
  await send({ type: 'refresh' });
  eq(lastIn(tabSent, 'state').state.local, { staged: 0, unstaged: 0 });
}));

test('uncommitted files in a merge conflict: each conflicted file once, HEAD to the working copy', async () => {
  const start = g('symbolic-ref', '--short', 'HEAD');
  const w = (f, text) => writeFileSync(path.join(repo, f), text);
  try {
    g('checkout', '-qb', 'mc-ours');
    w('mc-uu.txt', 'a\nb\nc\n');
    w('mc-du.txt', 'base\n');
    w('mc-ud.txt', 'base\n');
    g('add', 'mc-uu.txt', 'mc-du.txt', 'mc-ud.txt');
    g('commit', '-qm', 'mc base');
    g('checkout', '-qb', 'mc-theirs');
    w('mc-uu.txt', 'a\nTHEIRS\nc\n');
    w('mc-du.txt', 'theirs\n');
    w('mc-aa.txt', 'theirs\n');
    w('mc-clean.txt', 'clean\n');
    g('rm', '-q', 'mc-ud.txt');
    g('add', 'mc-uu.txt', 'mc-du.txt', 'mc-aa.txt', 'mc-clean.txt');
    g('commit', '-qm', 'mc theirs');
    g('checkout', '-q', 'mc-ours');
    w('mc-uu.txt', 'a\nOURS\nc\n');
    w('mc-ud.txt', 'ours\n');
    w('mc-aa.txt', 'ours\n');
    g('rm', '-q', 'mc-du.txt');
    g('add', 'mc-uu.txt', 'mc-ud.txt', 'mc-aa.txt');
    g('commit', '-qm', 'mc ours');
    const head = g('rev-parse', 'HEAD');
    assert.throws(() => execFileSync('git', ['merge', '-q', 'mc-theirs'], { cwd: repo, stdio: 'ignore' }), 'the merge stops on conflicts');

    await send({ type: 'reviewLocal', focus: true });
    const { resources } = reviewed();
    const keys = resources.map((r) => JSON.stringify(r.map((u) => u?.toString())));
    eq(new Set(keys).size, keys.length, 'no two files with the same versions: the changes editor hangs on them');
    const local = (f) => resources.filter(([n]) => n.scheme === 'file' && path.relative(repo, n.path) === f);
    for (const f of ['mc-uu.txt', 'mc-du.txt', 'mc-ud.txt', 'mc-aa.txt']) {
      eq(local(f).length, 1, `${f} shows once`);
      ok(!resources.some(([, , r]) => r?.scheme === 'git-spirit' && query(r).file === f), `${f} is not in the staged block`);
      const [, left, right] = local(f)[0];
      eq(right.scheme, 'file', `${f}: the working copy on the right`);
      if (f === 'mc-du.txt') eq(left, undefined, 'deleted by us: no HEAD version, shown as added');
      else eq([query(left).ref, query(left).file], [head, f], `${f}: HEAD (ours) on the left`);
    }
    ok(resources.some(([, , r]) => r?.scheme === 'git-spirit' && query(r).file === 'mc-clean.txt'), 'a file merged cleanly is staged');

    rmSync(path.join(repo, 'mc-uu.txt'));
    await send({ type: 'reviewLocal', focus: true });
    const gone = reviewed().resources.filter((r) => r.some((u) => u && path.relative(repo, u.path) === 'mc-uu.txt'));
    eq(gone.length, 1, 'deleted in the working copy: still once');
    eq([query(gone[0][1]).ref, gone[0][2]], [head, undefined], 'HEAD on the left, nothing on the right');
  } finally {
    g('reset', '-q', '--hard');
    g('checkout', '-q', start);
    g('branch', '-qD', 'mc-ours', 'mc-theirs');
  }
});

test('commit what is staged with the message written in the log; what is not staged stays', async () => {
  const [a, b] = g('ls-files').split('\n');
  const start = g('rev-parse', 'HEAD');
  try {
    appendFileSync(path.join(repo, a), 'to commit\n');
    g('add', a);
    appendFileSync(path.join(repo, b), 'not staged\n');
    const refused = async (m, why) => {
      await send({ type: 'commit', ...m });
      eq(last('committed'), { type: 'committed', ok: false }, why);
      eq(g('rev-parse', 'HEAD'), start, why);
      eq(g('diff', '--cached', '--name-only'), a, `${why}: still staged`);
    };
    await refused({ root: repo, message: '   ' }, 'a blank message');
    await refused({ root: `${repo}-other`, message: 'feat: x' }, 'written for another repository');
    // A hook that refuses: nothing is made, and the same message goes through once it agrees.
    const hook = path.join(repo, '.git', 'hooks', 'pre-commit');
    writeFileSync(hook, '#!/bin/sh\necho "lint failed" >&2\nexit 1\n', { mode: 0o755 });
    await refused({ root: repo, message: 'feat: a summary' }, 'a refusing hook');
    rmSync(hook);
    await send({ type: 'commit', root: repo, message: 'feat: a summary\n\nWhy, in a description.' });
    eq(last('committed'), { type: 'committed', ok: true });
    eq(g('log', '-1', '--format=%B'), 'feat: a summary\n\nWhy, in a description.');
    eq(g('diff', '--name-only', 'HEAD~1', 'HEAD'), a, 'only the staged file');
    eq(g('diff', '--name-only'), b, 'the unstaged change stays');
    await send({ type: 'commit', root: repo, message: 'nothing to commit' });
    eq(last('committed'), { type: 'committed', ok: false });
    ok(vlog.some(([k, m]) => k === 'info' && /Nothing is staged/.test(m)), 'says why');
  } finally {
    rmSync(path.join(repo, '.git', 'hooks', 'pre-commit'), { force: true });
    g('reset', '-q', '--hard', start);
  }
});

test('the form amends the last commit with what is staged, or edits only its message, while HEAD is the commit it opened for', async () => {
  const [a, b] = g('ls-files').split('\n');
  const start = g('rev-parse', 'HEAD');
  const parent = g('rev-parse', 'HEAD~1');
  try {
    // The form asks for the last commit's whole message.
    eq((await send({ type: 'headMessage', seq: 7 })).find((m) => m.type === 'headMessage'), { type: 'headMessage', seq: 7, hash: start, message: g('log', '-1', '--format=%B') });
    appendFileSync(path.join(repo, a), 'amended in\n');
    g('add', a);
    appendFileSync(path.join(repo, b), 'not staged\n');
    // A mode the host doesn't know, or null, makes no commit even with files staged.
    for (const mode of ['rewrite', null]) {
      await send({ type: 'commit', root: repo, message: 'feat: x', mode, head: start });
      eq([last('committed').ok, g('rev-parse', 'HEAD')], [false, start], `mode ${mode}`);
    }
    // HEAD moved since the form opened: nothing is rewritten.
    await send({ type: 'commit', root: repo, message: 'feat: amended', mode: 'amend', head: parent });
    eq([last('committed').ok, g('rev-parse', 'HEAD')], [false, start], 'another HEAD');
    ok(vlog.some(([k, m]) => k === 'info' && /last commit changed since the form opened/.test(m)), 'says why');
    // Amend: the staged file goes into the last commit, with the new message.
    await send({ type: 'commit', root: repo, message: 'feat: amended\n\nWith a description.', mode: 'amend', head: start });
    eq(last('committed'), { type: 'committed', ok: true });
    eq([g('rev-parse', 'HEAD~1'), g('log', '-1', '--format=%B')], [parent, 'feat: amended\n\nWith a description.'], 'the same parent, the new message');
    ok(g('diff', '--name-only', 'HEAD~1', 'HEAD').split('\n').includes(a), 'the staged file is in it');
    eq([g('diff', '--cached', '--name-only'), g('diff', '--name-only')], ['', b], 'nothing staged left; the unstaged change stays');
    // Reword: only the message; what is staged stays staged.
    const amended = g('rev-parse', 'HEAD');
    const tree = g('rev-parse', 'HEAD^{tree}');
    g('add', b);
    await send({ type: 'commit', root: repo, message: 'feat: reworded\n\nA new description.', mode: 'reword', head: amended });
    eq(last('committed'), { type: 'committed', ok: true });
    eq([g('rev-parse', 'HEAD~1'), g('rev-parse', 'HEAD^{tree}'), g('log', '-1', '--format=%B')], [parent, tree, 'feat: reworded\n\nA new description.']);
    eq(g('diff', '--cached', '--name-only'), b, 'still staged');
    // Amend with nothing staged: refused.
    g('reset', '-q');
    await send({ type: 'commit', root: repo, message: 'feat: x', mode: 'amend', head: g('rev-parse', 'HEAD') });
    eq(last('committed').ok, false);
  } finally {
    g('reset', '-q', '--hard', start);
  }
});

/** Makes each review VS Code opens an open, active tab, as the review tab looks for it; undo with the result. */
function liveReviewTabs() {
  const groups = vscode.window.tabGroups;
  const original = vscode.commands.executeCommand;
  vscode.commands.executeCommand = (id, ...a) => {
    const done = original(id, ...a);
    if (id === 'vscode.changes') {
      const tab = { label: a[0], isActive: true, group: { viewColumn: 2, isActive: true } };
      groups.activeTabGroup.activeTab = tab;
      groups.all = [{ tabs: [tab] }];
    }
    return done;
  };
  return () => {
    vscode.commands.executeCommand = original;
    groups.all = [];
  };
}

test('from the review of uncommitted changes: stage, unstage and discard a file; the review shows the files as they are then', async () => {
  const restore = liveReviewTabs();
  const file = g('ls-files').split('\n')[0];
  const sides = () => {
    const rs = reviewed().resources;
    return {
      staged: rs.find(([, , r]) => r?.scheme === 'git-spirit' && query(r).file === file),
      unstaged: rs.find(([, , r]) => r?.scheme === 'file' && r.path === path.join(repo, file)),
    };
  };
  try {
    appendFileSync(path.join(repo, file), 'an edit\n');
    writeFileSync(path.join(repo, 'untracked-one.txt'), 'new\n');
    await send({ type: 'reviewLocal', focus: true });
    const [, left, right] = sides().unstaged;
    eq(query(left).layer, 'unstaged', 'the index as the unstaged diff\x27s left side');
    vlog.length = 0;
    await globalThis.__commands['git-spirit.stageFile'](right);
    eq(g('diff', '--cached', '--name-only'), file);
    ok(sides().staged && !sides().unstaged, 'the review shows it staged now');
    ok(!vlog.some((l) => l[1] === 'multiDiffEditor.collapseAll'), 'without collapsing the files again');
    const stagedRight = sides().staged[2];
    eq([query(stagedRight).ref, query(stagedRight).layer], [':index', 'staged']);
    await globalThis.__commands['git-spirit.unstageFile'](stagedRight);
    eq(g('diff', '--cached', '--name-only'), '');
    ok(sides().unstaged && !sides().staged, 'and unstaged again');
    await globalThis.__commands['git-spirit.unstageFile'](sides().unstaged[2]);
    ok(vlog.some((l) => l[0] === 'info' && /no staged changes to unstage/.test(l[1])), 'nothing staged: says so');
    answer('Discard Changes');
    await globalThis.__commands['git-spirit.discardFile'](sides().unstaged[2]);
    eq(g('status', '--porcelain', '--', file), '', 'the edit is gone');
    answer('Delete File');
    await globalThis.__commands['git-spirit.discardFile'](vscode.Uri.file(path.join(repo, 'untracked-one.txt')));
    ok(!existsSync(path.join(repo, 'untracked-one.txt')), 'an untracked file is deleted (to the trash in VS Code)');
  } finally {
    restore();
    g('reset', '-q', '--hard');
    rmSync(path.join(repo, 'untracked-one.txt'), { force: true });
  }
});

test('a file header in the review of uncommitted changes: stage or unstage by its block; discard only from the unstaged block', async () => {
  const restore = liveReviewTabs();
  const [a, b] = g('ls-files').split('\n').filter((f) => !f.includes('/'));
  const info = () => vlog.filter((l) => l[0] === 'info').map((l) => l[1]).join('\n');
  const cached = () => g('diff', '--cached', '--name-only').split('\n').filter(Boolean).sort();
  /** What a file's header button gets: its right side, its left one for a deletion (VS Code's modifiedUri ?? originalUri). */
  const header = (file, layer) => {
    const sideOf = (u) => (u.scheme === 'file' ? { layer: 'unstaged', file: path.relative(repo, u.path) } : query(u));
    const found = reviewed().resources.map(([, l, r]) => r ?? l).find((u) => u && sideOf(u).layer === layer && sideOf(u).file === file);
    ok(found, `${file} in the ${layer} block`);
    return found;
  };
  const toggle = (file, layer) => globalThis.__commands['git-spirit.toggleStaged'](header(file, layer));
  try {
    appendFileSync(path.join(repo, a), 'an edit\n');
    await send({ type: 'reviewLocal', focus: true });
    await toggle(a, 'unstaged');
    eq(cached(), [a], 'staged from the unstaged block');
    await toggle(a, 'staged');
    eq(cached(), [], 'unstaged from the staged block');

    // Partly staged: from the staged block it all goes back, from the unstaged one the rest is staged.
    g('add', a);
    appendFileSync(path.join(repo, a), 'a second edit\n');
    await send({ type: 'reviewLocal', focus: true });
    await toggle(a, 'staged');
    eq([cached(), g('diff', '--name-only')], [[], a], 'nothing staged, the working copy as it was');
    g('add', a);
    appendFileSync(path.join(repo, a), 'a third edit\n');
    await send({ type: 'reviewLocal', focus: true });
    await toggle(a, 'unstaged');
    eq([cached(), g('diff', '--name-only')], [[a], ''], 'the rest staged too');

    // Discard from the staged block: the unstaged change it would drop shows in the other block.
    appendFileSync(path.join(repo, a), 'unstaged tail\n');
    await send({ type: 'reviewLocal', focus: true });
    vlog.length = 0;
    await globalThis.__commands['git-spirit.discardFile'](header(a, 'staged'));
    ok(readFileSync(path.join(repo, a), 'utf8').endsWith('unstaged tail\n'), 'the unstaged change stays');
    ok(/Discard drops unstaged changes/.test(info()), 'says why');
    g('reset', '-q', '--hard');

    // A deletion: the header gives its left side.
    rmSync(path.join(repo, b));
    await send({ type: 'reviewLocal', focus: true });
    await toggle(b, 'unstaged');
    eq(cached(), [b], 'the deletion is staged');
    await toggle(b, 'staged');
    eq(cached(), [], 'and unstaged');
    g('reset', '-q', '--hard');

    // A staged rename unstages whole even where git status doesn't look for renames: no deletion left staged.
    g('config', 'status.renames', 'false');
    g('mv', a, 'header-moved.txt');
    await send({ type: 'reviewLocal', focus: true });
    await toggle('header-moved.txt', 'staged');
    eq(cached(), [], 'both paths left the index');
  } finally {
    restore();
    try {
      g('config', '--unset', 'status.renames');
    } catch {
      // Never set: the test stopped before.
    }
    g('reset', '-q', '--hard');
    rmSync(path.join(repo, 'header-moved.txt'), { force: true });
  }
});

test('Stage All and Unstage All in the review of uncommitted changes: files in conflict left alone; title buttons by what there is', async () => {
  const restore = liveReviewTabs();
  const [a, b] = g('ls-files').split('\n').filter((f) => !f.includes('/'));
  const branch = g('symbolic-ref', '--short', 'HEAD');
  const head = g('rev-parse', 'HEAD');
  const untracked = path.join(repo, 'stage-all-new.txt');
  const said = (kind) => vlog.filter((l) => l[0] === kind).map((l) => l[1]).join('\n');
  const cached = () => g('diff', '--cached', '--name-only').split('\n').filter(Boolean).sort();
  /** The title buttons' context keys, as last set: [Stage All shows, Unstage All shows]. */
  const keys = async () => {
    vlog.length = 0;
    await provider.syncReviewState();
    const set = (k) => vlog.find((l) => l[0] === 'command' && l[1] === 'setContext' && l[2] === k)?.[3];
    return [set('git-spirit.reviewHasUnstaged'), set('git-spirit.reviewHasStaged')];
  };
  try {
    appendFileSync(path.join(repo, a), 'an edit\n');
    rmSync(path.join(repo, b));
    writeFileSync(untracked, 'new\n');
    await send({ type: 'reviewLocal', focus: true });
    eq(await keys(), ['true', 'false'], 'Stage All only');
    await globalThis.__commands['git-spirit.stageAll']();
    eq([cached(), g('diff', '--name-only')], [[a, b, 'stage-all-new.txt'].sort(), ''], 'an edit, a deletion and an untracked file');
    ok(!reviewed().resources.some(([, , r]) => r?.scheme === 'file'), 'the review shows them staged');
    eq(await keys(), ['false', 'true'], 'Unstage All only');
    await globalThis.__commands['git-spirit.unstageAll']();
    eq(cached(), [], 'all unstaged');
    ok(existsSync(untracked) && readFileSync(path.join(repo, a), 'utf8').endsWith('an edit\n'), 'the working tree stays');
    g('reset', '-q', '--hard');
    rmSync(untracked);

    // A staged rename gives its old path back; with both kinds of change, both buttons.
    g('mv', a, 'stage-all-renamed.txt');
    appendFileSync(path.join(repo, b), 'unstaged\n');
    await send({ type: 'reviewLocal', focus: true });
    eq(await keys(), ['true', 'true']);
    await globalThis.__commands['git-spirit.unstageAll']();
    eq(cached(), [], 'both paths left the index');
    ok(existsSync(path.join(repo, 'stage-all-renamed.txt')), 'the renamed file stays');
    g('reset', '-q', '--hard');
    rmSync(path.join(repo, 'stage-all-renamed.txt'));

    // A rename in the working tree (git add -N): both paths staged, no made-up path from the old one.
    renameSync(path.join(repo, a), path.join(repo, 'stage-all-intent.txt'));
    g('add', '-N', 'stage-all-intent.txt');
    eq([...(await provider.sessions.get(repo).git.uncommitted()).keys()].sort(), [a, 'stage-all-intent.txt'].sort(), 'the old path is a file of its own');
    await send({ type: 'reviewLocal', focus: true });
    await globalThis.__commands['git-spirit.stageAll']();
    const bothPaths = g('diff', '--cached', '--name-only', '--no-renames').split('\n').sort();
    eq([bothPaths, g('diff', '--name-only')], [[a, 'stage-all-intent.txt'].sort(), ''], 'the rename is staged');
    g('reset', '-q', '--hard');
    rmSync(path.join(repo, 'stage-all-intent.txt'), { force: true });

    // An untracked file made outside, with no log on screen: Stage All shows, from VS Code Git's notice alone.
    appendFileSync(path.join(repo, a), 'staged\n');
    g('add', a);
    await send({ type: 'reviewLocal', focus: true });
    eq(await keys(), ['false', 'true']);
    writeFileSync(untracked, 'new\n');
    vlog.length = 0;
    provider.sessions.get(repo).scheduleLocalRefresh(0, () => ({ conflicts: 0, changed: true }));
    const shown = () => vlog.some((l) => l[1] === 'setContext' && l[2] === 'git-spirit.reviewHasUnstaged' && l[3] === 'true');
    for (let i = 0; i < 100 && !shown(); i++) await new Promise((r) => setTimeout(r, 20));
    ok(shown(), 'Stage All shows');
    g('reset', '-q', '--hard');
    rmSync(untracked);

    // Nothing to act on: says so.
    vlog.length = 0;
    await globalThis.__commands['git-spirit.stageAll']();
    await globalThis.__commands['git-spirit.unstageAll']();
    ok(/Nothing to stage\./.test(said('info')) && /Nothing to unstage\./.test(said('info')), said('info'));
    eq(await keys(), ['false', 'false'], 'no title buttons');

    // A file in conflict: neither stages it (its markers) nor unstages it (git reset would end the conflict).
    g('checkout', '-qb', 'stage-all-side');
    writeFileSync(path.join(repo, a), 'side\n');
    g('commit', '-qam', 'side');
    g('checkout', '-q', branch);
    writeFileSync(path.join(repo, a), 'main\n');
    g('commit', '-qam', 'main');
    assert.throws(() => execFileSync('git', ['merge', '-q', 'stage-all-side'], { cwd: repo, stdio: 'ignore' }), 'the merge stops on a conflict');
    appendFileSync(path.join(repo, b), 'edit\n');
    await send({ type: 'reviewLocal', focus: true });
    vlog.length = 0;
    const stagedEdits = () => g('diff', '--cached', '--name-only', '--diff-filter=M').split('\n');
    await globalThis.__commands['git-spirit.stageAll']();
    ok(stagedEdits().includes(b), `${b} staged`);
    eq(g('diff', '--name-only', '--diff-filter=U'), a, 'still in conflict');
    ok(/is in conflict and left as it is/.test(said('warning')), 'says which was left');
    await globalThis.__commands['git-spirit.unstageAll']();
    ok(!stagedEdits().includes(b), `${b} unstaged`);
    eq(g('diff', '--name-only', '--diff-filter=U'), a, 'still in conflict');
    eq(await keys(), ['true', 'false'], 'the conflict counts for neither button');
  } finally {
    restore();
    g('reset', '-q', '--hard', head);
    if (g('branch', '--list', 'stage-all-side')) g('branch', '-q', '-D', 'stage-all-side');
    rmSync(untracked, { force: true });
    rmSync(path.join(repo, 'stage-all-renamed.txt'), { force: true });
    rmSync(path.join(repo, 'stage-all-intent.txt'), { force: true });
  }
});

test('the review of a commit: no file buttons, and its files are not acted on', async () => {
  const restore = liveReviewTabs();
  const file = g('ls-files').split('\n')[0];
  const info = () => vlog.filter((l) => l[0] === 'info').map((l) => l[1]).join('\n');
  try {
    appendFileSync(path.join(repo, file), 'an edit\n');
    await send({ type: 'review', hashes: [g('rev-parse', 'HEAD')], focus: true });
    const [, left, right] = reviewed().resources[0];
    vlog.length = 0;
    await globalThis.__commands['git-spirit.toggleStaged'](right ?? left);
    await globalThis.__commands['git-spirit.discardFile'](right ?? left);
    await globalThis.__commands['git-spirit.stageAll']();
    await globalThis.__commands['git-spirit.unstageAll']();
    eq([g('diff', '--cached', '--name-only'), g('diff', '--name-only')], ['', file], 'nothing staged, nothing discarded');
    ok(/acts on the files of the review of uncommitted changes/.test(info()) && /from the review of uncommitted changes/.test(info()), info());
    vlog.length = 0;
    await provider.syncReviewState();
    eq(vlog.filter((l) => l[1] === 'setContext' && /^git-spirit\.reviewHas/.test(l[2])).map((l) => l[3]), ['false', 'false'], 'no title buttons');

    // Every new button needs the review of uncommitted changes in front.
    const { menus } = JSON.parse(readFileSync('package.json', 'utf8')).contributes;
    const buttons = [...menus['multiDiffEditor/resource/title'], ...menus['editor/title'].filter((i) => /^git-spirit\.(un)?stageAll$/.test(i.command))];
    eq(buttons.length, 5);
    for (const i of buttons) ok(/(^| && )git-spirit\.reviewUncommitted( && |$)/.test(i.when), `${i.command}: ${i.when}`);
  } finally {
    restore();
    g('reset', '-q', '--hard');
  }
});

test('stash: every uncommitted file, or one from the review; listed in the state; reviewed, applied, popped, branched and dropped', async () => {
  const restore = liveReviewTabs();
  const [a, b] = g('ls-files').split('\n').filter((f) => !f.includes('/'));
  const branch = g('symbolic-ref', '--short', 'HEAD');
  const stashes = () => last('state').state.stashes;
  const info = () => vlog.filter((l) => l[0] === 'info' || l[0] === 'error').map((l) => l[1]).join('\n');
  try {
    g('stash', 'clear');
    await send({ type: 'refresh' });
    eq(stashes(), [], 'no stash, no entries');
    appendFileSync(path.join(repo, a), 'stashed edit\n');
    writeFileSync(path.join(repo, 'untracked-stash.txt'), 'new\n');
    answer('all of it');
    await send({ type: 'stashPush', root: repo, mode: 'all' });
    eq(g('status', '--porcelain'), '', 'the working tree is clean, untracked files included');
    eq(stashes().map((s) => [s.index, s.message]), [[0, `On ${branch}: all of it`]], 'the entry is in the state');
    const hash = stashes()[0].hash;
    eq(hash, g('rev-parse', 'stash@{0}'));

    await send({ type: 'stashAction', action: 'review', hash, root: repo });
    ok(reviewed().title.startsWith('stash@{0}: '), reviewed().title);
    const files = reviewed().resources.map(([n]) => path.relative(repo, n.path)).sort();
    eq(files, [a, 'untracked-stash.txt'].sort(), 'tracked and untracked files of the entry');

    // In the log, as a branch's tip: one row on the commit it was made on, its index and untracked-files commits left out.
    await send({ type: 'setFilter', filter: { branches: [hash] } });
    const logged = last('log').rows;
    eq(logged[0].hash, hash);
    eq(logged[0].parents, [g('rev-parse', 'HEAD')], 'on the commit it was made on');
    const parts = g('rev-parse', `${hash}^2`, `${hash}^3`).split('\n');
    ok(!logged.some((r) => parts.includes(r.hash)), 'no bookkeeping commits');
    // Nor where a search finds them alone, by their messages or a hash.
    for (const text of ['index on', 'untracked files on', parts[0]]) {
      await send({ type: 'setFilter', filter: { branches: [hash], text } });
      ok(!last('log').rows.some((r) => parts.includes(r.hash)), `no bookkeeping commits for "${text}"`);
    }
    // Its row counts its untracked files too, as its review shows them.
    await send({ type: 'fileCounts', hashes: [hash] });
    eq(last('fileCounts').counts[hash], 2, 'the edit and the untracked file');
    await send({ type: 'setFilter', filter: { branches: [hash] } });

    await send({ type: 'stashAction', action: 'apply', hash, root: repo });
    ok(readFileSync(path.join(repo, a), 'utf8').endsWith('stashed edit\n'), 'applied');
    eq(stashes().length, 1, 'apply keeps the entry');
    g('reset', '-q', '--hard');
    rmSync(path.join(repo, 'untracked-stash.txt'));
    await send({ type: 'stashAction', action: 'pop', hash, root: repo });
    ok(existsSync(path.join(repo, 'untracked-stash.txt')), 'popped, untracked file too');
    eq(stashes(), [], 'pop drops the entry');
    // The log showed it: the whole log again, in every view.
    eq(provider.sessions.get(repo).filter, {}, 'the filter on the entry is gone');
    eq(last('filterSync')?.filter, {}, 'the views are told');
    ok(!last('log').rows.some((r) => r.hash === hash), 'the log no longer shows it');
    g('reset', '-q', '--hard');
    rmSync(path.join(repo, 'untracked-stash.txt'));

    // Unstaged only (--keep-index): the staged change stays. Staged only (--staged): the unstaged one stays.
    const split = () => {
      appendFileSync(path.join(repo, a), 'staged part\n');
      g('add', a);
      appendFileSync(path.join(repo, b), 'unstaged part\n');
    };
    split();
    answer('unstaged');
    await send({ type: 'stashPush', root: repo, mode: 'keepStaged' });
    eq([g('diff', '--cached', '--name-only'), g('diff', '--name-only')], [a, ''], 'the staged change stays, the unstaged one is stashed');
    eq(g('stash', 'show', '--name-only', 'stash@{0}').split('\n').sort(), [a, b].sort(), 'as git does, the entry records the staged change too');
    g('reset', '-q', '--hard');
    g('stash', 'clear');
    split();
    answer('staged');
    await send({ type: 'stashPush', root: repo, mode: 'staged' });
    eq([g('diff', '--cached', '--name-only'), g('diff', '--name-only')], ['', b], 'the staged change is stashed, the unstaged one stays');
    eq(g('stash', 'show', '--name-only', 'stash@{0}'), a, 'only the staged change');
    vlog.length = 0;
    await send({ type: 'stashPush', root: repo, mode: 'staged' });
    ok(/Nothing is staged to stash/.test(info()), 'nothing staged: says so');
    g('reset', '-q', '--hard');
    g('stash', 'clear');

    // One file from the review of uncommitted changes: the others stay.
    appendFileSync(path.join(repo, a), 'stashed edit\n');
    appendFileSync(path.join(repo, b), 'other edit\n');
    await send({ type: 'reviewLocal', focus: true });
    answer('only a');
    await globalThis.__commands['git-spirit.stashFile'](vscode.Uri.file(path.join(repo, a)));
    eq(g('stash', 'show', '--name-only', 'stash@{0}'), a, 'only that file is stashed');
    eq(g('status', '--porcelain', '--', a), '', 'its edit left the working tree');
    ok(g('status', '--porcelain', '--', b), 'the other edit stays');
    eq(g('log', '-1', '--format=%gs', '-g', 'refs/stash'), `On ${branch}: only a`);
    ok(!reviewed().resources.some(([n]) => n.path === path.join(repo, a)), 'the review shows the files as they are then');
    const entries = () => g('stash', 'list').split('\n').filter(Boolean).length;

    // Another file staged: git would put its staged change in the entry too, so nothing is stashed.
    appendFileSync(path.join(repo, a), 'again\n');
    g('add', b);
    await send({ type: 'reviewLocal', focus: true });
    vlog.length = 0;
    await globalThis.__commands['git-spirit.stashFile'](vscode.Uri.file(path.join(repo, a)));
    ok(/Other files are staged \(/.test(info()), 'says why');
    eq(entries(), 1, 'nothing stashed with another file staged');
    // A staged deletion: git would make the entry, then fail to take the file out.
    g('reset', '-q', '--hard');
    g('rm', '-q', b);
    await send({ type: 'reviewLocal', focus: true });
    vlog.length = 0;
    const [, deleted] = reviewed().resources.find(([, l]) => l && query(l).file === b);
    await globalThis.__commands['git-spirit.stashFile'](deleted);
    ok(/staged deletion/.test(info()), 'says why');
    eq(entries(), 1, 'nothing stashed for a staged deletion');
    g('reset', '-q', '--hard');
    // A view that showed another repository's state: nothing runs in this one.
    appendFileSync(path.join(repo, b), 'other edit\n');
    await send({ type: 'stashPush', root: path.join(tmp, 'elsewhere'), mode: 'all' });
    eq(entries(), 1, 'nothing stashed for another root');

    msgs = [];
    await provider.onMessage({ type: 'refresh' });
    const fileEntry = stashes()[0].hash;

    // An entry that is gone: nothing runs, the user is told.
    vlog.length = 0;
    await send({ type: 'stashAction', action: 'apply', hash: 'f'.repeat(40), root: repo });
    ok(/stash entry is gone/.test(info()), 'says so');

    // An entry pushed while the confirmation is open moves the one picked: that one is dropped, at its place then.
    const original = vscode.window.showWarningMessage;
    vscode.window.showWarningMessage = () => (g('stash', 'push', '-q', '-m', 'pushed meanwhile'), Promise.resolve('Drop'));
    try {
      await send({ type: 'stashAction', action: 'drop', hash: fileEntry, root: repo });
    } finally {
      vscode.window.showWarningMessage = original;
    }
    eq(g('stash', 'list', '--format=%gs'), `On ${branch}: pushed meanwhile`, 'the entry picked is dropped');
    g('stash', 'drop', '-q');

    // Two entries of one commit (git stash store): the one picked, by its place.
    appendFileSync(path.join(repo, a), 'first\n');
    g('stash', 'push', '-q', '-m', 'first');
    appendFileSync(path.join(repo, b), 'second\n');
    g('stash', 'push', '-q', '-m', 'second');
    g('stash', 'store', '-m', 'first again', g('rev-parse', 'stash@{1}'));
    await send({ type: 'refresh' });
    eq(stashes().map((s) => s.message), ['first again', `On ${branch}: second`, `On ${branch}: first`]);
    const picked = stashes()[2];
    answer('Drop');
    await send({ type: 'stashAction', action: 'drop', hash: picked.hash, index: picked.index, root: repo });
    eq(g('stash', 'list', '--format=%gs').split('\n'), ['first again', `On ${branch}: second`], 'the entry at its place is dropped');
    g('stash', 'clear');

    g('reset', '-q', '--hard');
    rmSync(path.join(repo, 'untracked-stash.txt'), { force: true });
    appendFileSync(path.join(repo, a), 'for a branch\n');
    answer('');
    await send({ type: 'stashPush', root: repo, mode: 'all' });
    ok(/^WIP on /.test(stashes()[0].message), 'an empty message: git names the entry');
    answer('from-stash');
    await send({ type: 'stashAction', action: 'branch', hash: stashes()[0].hash, root: repo });
    eq(g('symbolic-ref', '--short', 'HEAD'), 'from-stash', 'on the new branch');
    ok(readFileSync(path.join(repo, a), 'utf8').endsWith('for a branch\n'), 'with the changes');
    eq(g('stash', 'list'), '', 'and the entry dropped');
  } finally {
    restore();
    g('reset', '-q', '--hard');
    g('checkout', '-q', branch);
    if (g('branch', '--list', 'from-stash')) g('branch', '-q', '-D', 'from-stash');
    g('stash', 'clear');
    rmSync(path.join(repo, 'untracked-stash.txt'), { force: true });
  }
});

test('file actions in the review: only its files, renames whole, no folders, nothing discarded that changed meanwhile', async () => {
  const restore = liveReviewTabs();
  const [a, b] = g('ls-files').split('\n').filter((f) => !f.includes('/'));
  const cached = () => g('diff', '--cached', '--name-status');
  const info = () => vlog.filter((l) => l[0] === 'info' || l[0] === 'error').map((l) => l[1]).join('\n');
  const local = () => reviewed().resources;
  try {
    // A file not in the review is not acted on, whatever the menu hands over.
    appendFileSync(path.join(repo, a), 'edit\n');
    await send({ type: 'reviewLocal', focus: true });
    writeFileSync(path.join(repo, 'outsider.txt'), 'x\n');
    vlog.length = 0;
    await globalThis.__commands['git-spirit.stageFile'](vscode.Uri.file(path.join(repo, 'outsider.txt')));
    eq(cached(), '', 'a file the review does not show is not staged');
    ok(/acts on the files of the review/.test(info()));
    rmSync(path.join(repo, 'outsider.txt'));
    // Discard: the file changes during the confirmation, its status does not.
    const original = vscode.window.showWarningMessage;
    vscode.window.showWarningMessage = (...x) => (appendFileSync(path.join(repo, a), 'newer edit\n'), Promise.resolve('Discard Changes'));
    try {
      await globalThis.__commands['git-spirit.discardFile'](local().find(([, , r]) => r?.scheme === 'file')[2]);
    } finally {
      vscode.window.showWarningMessage = original;
    }
    ok(readFileSync(path.join(repo, a), 'utf8').endsWith('newer edit\n'), 'the newer edit stays');
    ok(/changed while the confirmation was open/.test(info()));
    g('checkout', '--', a);
    // A staged rename unstages whole, from its HEAD side (which names the old path).
    g('mv', a, 'renamed.txt');
    await send({ type: 'reviewLocal', focus: true });
    const [, headSide] = local().find(([, , r]) => r && query(r).file === 'renamed.txt');
    eq(query(headSide).file, a);
    await globalThis.__commands['git-spirit.unstageFile'](headSide);
    eq(cached(), '', 'both paths left the index');
    g('reset', '-q', '--hard');
    rmSync(path.join(repo, 'renamed.txt'), { force: true });
    // A deletion staged, the file back as untracked: both states.
    g('rm', '-q', '--cached', b);
    const s = await provider.sessions.get(repo).git.fileState(b);
    eq([s.staged, s.untracked], ['D', true]);
    g('reset', '-q', '--hard');
    // A folder in place of a file is not staged as a whole.
    rmSync(path.join(repo, b));
    mkdirSync(path.join(repo, b));
    writeFileSync(path.join(repo, b, 'inside.txt'), 'x\n');
    await send({ type: 'reviewLocal', focus: true });
    vlog.length = 0;
    await globalThis.__commands['git-spirit.stageFile'](local().find(([n]) => n.path === path.join(repo, b))[1]);
    eq(cached(), '', 'nothing staged');
    ok(/is a folder now/.test(info()));
  } finally {
    restore();
    rmSync(path.join(repo, b), { recursive: true, force: true });
    g('reset', '-q', '--hard');
    rmSync(path.join(repo, 'renamed.txt'), { force: true });
    rmSync(path.join(repo, 'outsider.txt'), { force: true });
  }
});

test('a refresh of the review after a file action never replaces a review asked for since; staged versions are read again', async () => {
  const restore = liveReviewTabs();
  const file = g('ls-files').split('\n')[0];
  try {
    appendFileSync(path.join(repo, file), 'edit\n');
    await send({ type: 'reviewLocal', focus: true });
    const since = provider.reviewTab.mark();
    await send({ type: 'review', hashes: [g('rev-parse', 'HEAD')], focus: true });
    const commit = reviewed();
    await provider.reviewTab.refresh([], since);
    eq(reviewed(), commit, 'the commit review stays, with its files');
    // An open staged version hears that the index moved.
    await send({ type: 'reviewLocal', focus: true });
    const working = reviewed().resources.find(([, , r]) => r?.scheme === 'file')[2];
    // A staged version's path is in a folder beside the repository's.
    const index = vscode.Uri.file(path.join(`${repo} (staged)`, path.dirname(file), `[staged] ${path.basename(file)}`)).with({ scheme: 'git-spirit', query: JSON.stringify({ root: repo, ref: ':index', file, layer: 'staged' }) });
    vscode.workspace.textDocuments.push({ uri: index });
    const fired = [];
    const sub = content.onDidChange((u) => fired.push(String(u)));
    await globalThis.__commands['git-spirit.stageFile'](working);
    sub.dispose();
    ok(fired.includes(String(index)), 'the staged version is read again');
  } finally {
    vscode.workspace.textDocuments.length = 0;
    restore();
    g('reset', '-q', '--hard');
  }
});

// Runs before the test below replaces the sink: this one checks OpenCode's real extension ID, commands and API.
test("review comments reach OpenCode through its commands, and leave when its API says they were sent", async () => {
  const file = g('ls-files').split('\n')[0];
  const full = path.join(repo, file);
  const calls = [];
  const api = new vscode.EventEmitter();
  let activations = 0;
  const installed = vscode.extensions.getExtension;
  const original = vscode.commands.executeCommand;
  vscode.extensions.getExtension = (id) =>
    id === 'kiakimov.opencode' ? { activate: async () => (activations++, { apiVersion: 1, onDidChangeReviewComments: api.event }) } : undefined;
  vscode.commands.executeCommand = (id, ...a) => {
    if (!id.startsWith('opencode.chat.')) return original(id, ...a);
    calls.push([id, a[0]]);
    return Promise.resolve(id === 'opencode.chat.addReviewComments' ? { accepted: a[0].map((i) => i.id), rejected: [] } : undefined);
  };
  const settle = () => Promise.all(provider.comments.all().map((c) => c.queue));
  try {
    appendFileSync(full, 'unstaged line\n');
    answer('First');
    await provider.comments.commentOnFile(repo, file, 'unstaged');
    await settle();
    const [first] = provider.comments.all();
    eq(calls.map(([id, items]) => [id, items.map((i) => i.comment)]), [['opencode.chat.addReviewComments', ['First']]]);
    await provider.comments.delete(first);
    eq(calls.at(-1), ['opencode.chat.removeReviewComments', [first.input.id]], 'a deleted comment leaves the chat draft');
    answer('Second');
    await provider.comments.commentOnFile(repo, file, 'unstaged');
    await settle();
    const [second] = provider.comments.all();
    api.fire({ ids: [second.input.id], state: 'sent' });
    eq(provider.comments.all().length, 0, 'OpenCode sent it');
    eq(activations, 1, 'OpenCode is activated once');
  } finally {
    vscode.extensions.getExtension = installed;
    vscode.commands.executeCommand = original;
    for (const c of provider.comments.all()) c.thread.dispose();
    g('checkout', '--', file);
    await send({ type: 'refresh' });
  }
});

test('review comments on uncommitted changes go to the OpenCode chat draft, and leave when their diff changes', async () => {
  const restore = liveReviewTabs();
  const added = [];
  const sent = new vscode.EventEmitter();
  provider.comments.useSink({ available: () => true, add: async (items) => (added.push(...items), { accepted: items.map((i) => i.id), rejected: [] }), remove: async () => {}, onDidChange: sent.event });
  const file = g('ls-files').split('\n')[0];
  const full = path.join(repo, file);
  const threads = globalThis.__commentController.threads;
  try {
    appendFileSync(full, 'staged line\n');
    g('add', file);
    appendFileSync(full, 'unstaged line\n');
    await send({ type: 'reviewLocal', focus: true });
    const rs = reviewed().resources;
    const stagedRight = rs.find(([, , r]) => r?.scheme === 'git-spirit' && query(r).file === file)[2];
    const [, unstagedLeft, working] = rs.find(([, , r]) => r?.scheme === 'file' && r.path === full);
    ok(stagedRight.toString() !== unstagedLeft.toString(), 'the index is two documents, one per diff');
    const t = (u) => { const x = provider.comments.target(u); return x && [x.layer, x.side]; };
    eq([t(stagedRight), t(unstagedLeft), t(working)], [['staged', 'new'], ['unstaged', 'old'], ['unstaged', 'new']]);
    const lines = readFileSync(full, 'utf8').split('\n').length - 1;
    const ranges = await provider.comments.commentingRanges({ uri: working });
    ok(ranges.enableFileComments && ranges.ranges.some((r) => r.start.line <= lines - 1 && r.end.line >= lines - 1), 'the changed lines take comments');
    // A comment on the last line, the unstaged one.
    const thread = provider.comments.controller.createCommentThread(working, new vscode.Range(lines - 1, 0, lines - 1, 0), []);
    await provider.comments.add({ thread, text: 'Why this line?' });
    await Promise.all(provider.comments.all().map((c) => c.queue));
    eq(added.map(({ source, side, lineRanges, comment, path: p }) => ({ source, side, lineRanges, comment, p })), [
      { source: 'unstaged', side: 'new', lineRanges: [{ startLine: lines, endLine: lines }], comment: 'Why this line?', p: full },
    ]);
    ok(/\+unstaged line/.test(added[0].excerpt), 'it quotes the line');
    eq(thread.label, 'Unstaged change, new side');
    // A comment on the whole file, from the menu on the staged side.
    answer('The staged part looks off');
    await globalThis.__commands['git-spirit.commentOnFile'](stagedRight);
    await Promise.all(provider.comments.all().map((c) => c.queue));
    eq([added[1].source, added[1].lineRanges, added[1].comment], ['staged', [], 'The staged part looks off']);
    const fileThread = threads.at(-1);
    eq(fileThread.uri.toString(), stagedRight.toString(), 'on the side the review shows');
    // The unstaged diff changes: its comment is outdated; the staged one stays.
    appendFileSync(full, 'another line\n');
    await provider.sessions.get(repo).refreshLocal();
    for (let i = 0; i < 50 && !thread.disposed; i++) await new Promise((r) => setTimeout(r, 20));
    ok(thread.disposed && !fileThread.disposed, 'only the comment whose diff changed left');
    // OpenCode sent the other one with a message.
    sent.fire({ ids: [added[1].id], state: 'sent' });
    ok(fileThread.disposed && provider.comments.all().length === 0);
  } finally {
    restore();
    g('reset', '-q', '--hard');
    await send({ type: 'refresh' });
  }
});

test('an edit seen by VS Code Git recounts the uncommitted files only, and says so only when they moved', () => withLogTab(async (tabSent) => {
  await send({ type: 'refresh' });
  const session = provider.sessions.get(repo);
  try {
    tabSent.length = 0;
    await session.refreshLocal();
    eq(tabSent.filter((m) => m.type === 'local' || m.type === 'state').length, 0, 'nothing changed: nothing sent');
    appendFileSync(path.join(repo, 'README.md'), 'edited\n');
    await session.refreshLocal();
    eq(tabSent.map((m) => m.type).filter((t) => t === 'local' || t === 'state' || t === 'log'), ['local'], 'the counts only, not the whole state');
    eq(lastIn(tabSent, 'local').local.unstaged, 1);
  } finally {
    g('checkout', '--', 'README.md');
    await send({ type: 'refresh' });
  }
}));

test('a repository with uncommitted files gets a dot in the list and on its log tab', async () => {
  await globalThis.__commands['git-spirit.openEditor'](repo);
  const panel = globalThis.__panel;
  await provider.onMessage({ type: 'ready' }, panel.webview);
  // The list comes a moment after a change: summaries are batched.
  const listed = () => last('repos')?.repos.find((r) => r.root === repo);
  const dotted = () => String(panel.iconPath.dark).endsWith('tab-dirty-dark.svg');
  // The list may also come from a view binding, before the batch that sets the tab icon: wait for both.
  const settle = async (dirty) => {
    for (let i = 0; i < 50 && (listed()?.dirty !== dirty || dotted() !== dirty); i++) await new Promise((r) => setTimeout(r, 20));
  };
  try {
    appendFileSync(path.join(repo, 'README.md'), 'edited\n');
    await provider.sessions.get(repo).refreshLocal();
    await settle(true);
    eq(listed().dirty, true);
    ok(String(panel.iconPath.dark).endsWith('tab-dirty-dark.svg'), 'the tab icon has the dot');
    g('checkout', '--', 'README.md');
    await provider.sessions.get(repo).refreshLocal();
    await settle(false);
    eq(listed().dirty, false);
    ok(String(panel.iconPath.dark).endsWith('tab.svg'), 'and loses it');
  } finally {
    g('checkout', '--', 'README.md');
    panel.dispose();
  }
});

test('the dot of a repository no log shows: VS Code Git seeing nothing is checked with git; a tab switching repository takes the icon of the new one', async () => {
  const other = path.join(tmp, 'dot-other');
  execFileSync('git', ['init', '-q', '-b', 'main', other]);
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.x', 'commit', '-q', '--allow-empty', '-m', 'first'], { cwd: other });
  const saved = vscode.workspace.workspaceFolders;
  vscode.workspace.workspaceFolders = [...saved, { uri: vscode.Uri.file(other) }];
  await send({ type: 'ready' });
  const entry = () => last('repos').repos.find((r) => r.root === other);
  const until = async (cond) => {
    for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 20));
  };
  await until(() => entry()?.branch);
  const session = provider.sessions.get(other);
  try {
    // Only an untracked file: VS Code Git (untracked files hidden) reports no change.
    writeFileSync(path.join(other, 'new.txt'), 'x\n');
    await session.loadState();
    await until(() => entry()?.dirty);
    eq(entry().dirty, true);
    session.scheduleLocalRefresh(0, () => ({ conflicts: 0, changed: false }));
    await new Promise((r) => setTimeout(r, 300));
    eq(entry().dirty, true, 'still marked: git sees the untracked file');
    rmSync(path.join(other, 'new.txt'));
    session.scheduleLocalRefresh(0, () => ({ conflicts: 0, changed: false }));
    await until(() => entry()?.dirty === false);
    eq(entry().dirty, false, 'cleared once git confirms');
    // A log tab of a dirty repository switching to the clean one, which has no tab yet.
    appendFileSync(path.join(repo, 'README.md'), 'edited\n');
    await globalThis.__commands['git-spirit.openEditor'](repo);
    const panel = globalThis.__panel;
    await provider.onMessage({ type: 'ready' }, panel.webview);
    await provider.sessions.get(repo).refreshLocal();
    await until(() => String(panel.iconPath.dark).endsWith('tab-dirty-dark.svg'));
    await provider.onMessage({ type: 'setRepo', root: other }, panel.webview);
    ok(String(panel.iconPath.dark).endsWith('tab.svg'), 'the tab now shows the clean repository: no dot');
    panel.dispose();
  } finally {
    g('checkout', '--', 'README.md');
    vscode.workspace.workspaceFolders = saved;
    await provider.reload();
  }
});

test('an older status run finishing last does not bring back old counts', async () => {
  await send({ type: 'refresh' });
  const session = provider.sessions.get(repo);
  const status = session.git.status;
  let firstRead;
  const read = new Promise((r) => (firstRead = r));
  let calls = 0;
  // The full refresh's status reads the clean tree, then is slow to come back.
  session.git.status = async function (untracked) {
    const result = await status.call(this, untracked);
    if (++calls === 1) {
      firstRead();
      await new Promise((r) => setTimeout(r, 150));
    }
    return result;
  };
  try {
    const full = session.loadState();
    await read;
    appendFileSync(path.join(repo, 'README.md'), 'edited\n');
    await session.refreshLocal();
    await full;
    eq(last('state').state.local.unstaged, 1, 'the state carries the newer counts');
    eq(session.local.unstaged, 1);
    eq(session.summary.dirty, true, 'and the dot stays');
  } finally {
    session.git.status = status;
    g('checkout', '--', 'README.md');
    await send({ type: 'refresh' });
  }
});

test('a review that follows the selection opens at most 300 files; Enter opens any number', async () => {
  const dir = path.join(repo, 'many');
  require('fs').mkdirSync(dir);
  try {
    for (let i = 0; i < 301; i++) writeFileSync(path.join(dir, `f${i}.txt`), `${i}\n`);
    globalThis.__changes = undefined;
    msgs = [];
    await send({ type: 'reviewLocal' });
    eq(globalThis.__changes, undefined, 'not opened just by selecting the row');
    ok(/301 files changed: press Enter/.test(last('error')?.message ?? ''), 'the user is told how to open it');
    await send({ type: 'reviewLocal', focus: true });
    eq(reviewed().resources.length, 301);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('file counts for the rows on screen', async () => {
  const [h, p] = g('rev-list', '--no-merges', '-n1', '--parents', 'HEAD').split(' ');
  await send({ type: 'fileCounts', hashes: [h] });
  eq(last('fileCounts').counts, { [h]: g('diff', '--name-only', '-M', '-C', p, h).split('\n').length });
});

test('authors with regex characters and non-ASCII searches are found', async () => {
  for (const [who, msg] of [['Bob (CI)', 'ci: release'], ['Ann+Lee', 'docs: notes'], ['Lê Văn', 'Đã sửa lỗi đăng nhập']]) {
    g('-c', `user.name=${who}`, 'commit', '-q', '--allow-empty', '-m', msg);
  }
  for (const who of ['Bob (CI)', 'Ann+Lee']) {
    await send({ type: 'setFilter', filter: { authors: [who] } });
    eq(last('log').rows.map((r) => r.author), [who]);
  }
  // Case-insensitive search must fold non-ASCII letters (git runs with the user's charset).
  await send({ type: 'setFilter', filter: { text: 'đã sửa' } });
  eq(last('log').rows.map((r) => r.subject), ['Đã sửa lỗi đăng nhập']);
  await send({ type: 'setFilter', filter: {} });
});

test('a "load more" racing a reload never duplicates rows', async () => {
  for (let i = 0; i < 230; i++) g('commit', '-q', '--allow-empty', '-m', `bulk ${i}`);
  globalThis.__config = { pageSize: 100 };
  // Replay what the webview does with each log message.
  let rows = [];
  const apply = () => {
    for (const m of msgs) if (m.type === 'log') rows = m.append ? rows.concat(m.rows) : m.rows;
  };
  msgs = [];
  await provider.onMessage({ type: 'refresh' });
  apply();
  msgs = [];
  // setFilter resets the log at once (unlike refresh, which reads refs first), then "load more"
  // arrives while that first page is still being read: the window the bug lived in.
  await Promise.all([provider.onMessage({ type: 'setFilter', filter: {} }), provider.onMessage({ type: 'loadMore' })]);
  apply();
  ok(rows.length >= 100, `rows: ${rows.length}`);
  const hashes = rows.map((r) => r.hash);
  eq(new Set(hashes).size, hashes.length);
  delete globalThis.__config;
  await send({ type: 'refresh' });
});

test('history of selected lines matches git log -L', async () => {
  const file = 'src/sync/queue.ts';
  const expected = g('log', '-L1,2:' + file, '--no-patch', '--format=%H', 'HEAD').split('\n').filter(Boolean);
  await send({ type: 'setFilter', filter: { lines: { path: file, start: 1, end: 2 } } });
  eq(last('log').rows.map((r) => r.hash), expected);
  ok(expected.length > 0, 'the range has history');
  await send({ type: 'setFilter', filter: {} });
});

test('line history maps editor lines over edits not committed yet', async () => {
  const { Git } = require('../dist/core/git.js');
  const file = 'src/sync/queue.ts';
  const head = g('show', `HEAD:${file}`) + '\n';
  const git = new Git(repo);
  // Three new lines on top: editor line 5 is HEAD line 2.
  eq(await git.linesInHead(file, 'a\nb\nc\n' + head, 4, 5), { start: 1, end: 2 });
  eq(await git.linesInHead(file, 'a\nb\nc\n' + head, 1, 3), 'uncommitted');
  eq(await git.linesInHead(file, head, 1, 2), { start: 1, end: 2 });
  eq(await git.linesInHead(file, head.replace(/\n/g, '\r\n'), 2, 2), { start: 2, end: 2 });
  eq(await git.linesInHead('not-there.ts', 'x\n', 1, 1), 'untracked');
});

test('file history follows a rename', async () => {
  g('mv', 'src/sync/replay.ts', 'src/sync/replayer.ts');
  g('commit', '-qm', 'Rename replay to replayer');
  // Every commit that touched the old path, the rename itself included (it deletes that path).
  const before = +g('rev-list', '--count', 'HEAD', '--', 'src/sync/replay.ts');
  await send({ type: 'setFilter', filter: { paths: ['src/sync/replayer.ts'], follow: true } });
  const rows = last('log').rows;
  eq(rows[0].subject, 'Rename replay to replayer');
  eq(rows.length, before);
  ok(rows.some((r) => r.subject === 'Replay queued edits on reconnect'), 'commits from before the rename are there');
  await send({ type: 'setFilter', filter: {} });
});

test('worktrees: create from a commit, listed in the state, removed', async () => {
  const target = path.join(tmp, 'wt-docs');
  const at = g('log', '-1', '--format=%H', ':/Docs: explain the sync design');
  answer(target, 'e2e/wt-docs', undefined); // folder, branch name, then dismiss "open it?"
  await send({ type: 'commitAction', action: 'newWorktree', hashes: [at] });
  const wts = last('state').state.worktrees;
  // git prints forward slashes on Windows: compare resolved paths.
  const same = (a, b) => path.resolve(a) === path.resolve(b);
  const w = wts.find((x) => same(x.path, target));
  ok(w, `worktree listed: ${JSON.stringify(wts)}`);
  eq([w.branch, w.head], ['e2e/wt-docs', at]);
  answer('Remove');
  // The view sends back the path exactly as git listed it.
  await send({ type: 'worktree', action: 'remove', path: w.path });
  ok(!last('state').state.worktrees.some((x) => same(x.path, target)), 'removed');
  // Paths git didn't list are ignored.
  await send({ type: 'worktree', action: 'remove', path: '/' });
  g('branch', '-D', 'e2e/wt-docs');
});

test('blame attributes each line, and marks edits not committed yet', async () => {
  const { Git } = require('../dist/core/git.js');
  const file = 'src/sync/queue.ts';
  const text = readFileSync(path.join(repo, file), 'utf8');
  const git = new Git(repo);
  const lines = await git.blame(file, text);
  eq(lines.length, text.split('\n').filter((x, i, a) => i < a.length - 1 || x).length);
  const firstCommit = g('log', '--format=%H', '--diff-filter=A', '--', file).split('\n').pop();
  eq(lines[0].commit.hash, firstCommit);
  const edited = await git.blame(file, 'brand new first line\n' + text);
  ok(/^0{40}$/.test(edited[0].commit.hash), 'edit not committed');
  eq(edited[1].commit.hash, firstCommit);
});

test('cherry-pick one file of a commit from the review tab', async () => {
  // A commit on a side branch that changes two files; take only one of them.
  const before = g('rev-parse', 'HEAD');
  const home = g('symbolic-ref', '--short', 'HEAD');
  g('checkout', '-q', '-b', 'e2e/two-files');
  appendFileSync(path.join(repo, 'README.md'), 'readme change\n');
  appendFileSync(path.join(repo, 'src/app.ts'), '// app change\n');
  g('commit', '-qam', 'Touch README and app');
  const pick = g('rev-parse', 'HEAD');
  g('checkout', '-q', home);
  await globalThis.__commands['git-spirit.cherryPickFile'](changeUri(pick, 'src/app.ts', g('rev-parse', `${pick}~1`)));
  eq(g('rev-parse', 'HEAD'), before); // applied to the working tree, not committed
  const changed = g('status', '--porcelain').split('\n').map((l) => l.slice(3));
  eq(changed, ['src/app.ts']);
  ok(readFileSync(path.join(repo, 'src/app.ts'), 'utf8').endsWith('// app change\n'), 'change applied');
  g('reset', '-q', '--hard');
  // The left side has no change to apply: nothing happens, and the user is told where to click.
  vlog.length = 0;
  await globalThis.__commands['git-spirit.cherryPickFile'](vscode.Uri.from({ scheme: 'git-spirit', path: '/src/app.ts', query: JSON.stringify({ root: repo, ref: pick }) }));
  ok(vlog.some((l) => l[0] === 'info' && /right side/.test(l[1])), 'explained');
  eq(g('status', '--porcelain'), '');
  g('branch', '-q', '-D', 'e2e/two-files');
});

test('cherry-picking a copied file leaves its source alone', async () => {
  const home = g('rev-parse', '--abbrev-ref', 'HEAD');
  const before = g('rev-parse', 'HEAD');
  g('checkout', '-q', '-b', 'e2e/copy');
  writeFileSync(path.join(repo, 'orig.txt'), Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n') + '\n');
  g('add', 'orig.txt');
  g('commit', '-qm', 'orig');
  const base = g('rev-parse', 'HEAD');
  writeFileSync(path.join(repo, 'copy.txt'), readFileSync(path.join(repo, 'orig.txt')));
  writeFileSync(path.join(repo, 'orig.txt'), readFileSync(path.join(repo, 'orig.txt'), 'utf8').replace('line 0', 'line 0 CHANGED'));
  g('add', '-A');
  g('commit', '-qm', 'copy and edit');
  const pick = g('rev-parse', 'HEAD');
  g('checkout', '-q', home);
  g('checkout', '-q', base, '--', 'orig.txt');
  g('reset', '-q');
  await globalThis.__commands['git-spirit.cherryPickFile'](changeUri(pick, 'copy.txt', base));
  ok(existsSync(path.join(repo, 'copy.txt')), 'copy applied');
  ok(!readFileSync(path.join(repo, 'orig.txt'), 'utf8').includes('CHANGED'), 'source untouched');
  g('reset', '-q', '--hard', before);
  rmSync(path.join(repo, 'orig.txt'), { force: true });
  g('clean', '-qfd');
  g('branch', '-q', '-D', 'e2e/copy');
});

test('per-file actions take the path as a name: no patterns, folders or made-up renames', async () => {
  const head = g('rev-parse', 'HEAD');
  const parent = g('rev-parse', 'HEAD~1');
  const changed = g('diff', '--name-only', parent, head).split('\n')[0];
  const progress = () => vlog.filter((l) => l[0] === 'progress').length;
  const before = progress();
  // A glob, a folder and a rename that the diff doesn't have: nothing is applied.
  await globalThis.__commands['git-spirit.cherryPickFile'](changeUri(head, '*', parent));
  await globalThis.__commands['git-spirit.cherryPickFile'](changeUri(head, path.dirname(changed) === '.' ? 'src' : path.dirname(changed), parent));
  await globalThis.__commands['git-spirit.cherryPickFile'](changeUri(head, changed, parent, 'README.md'));
  eq(progress(), before);
  eq(g('status', '--porcelain'), '');
  // Restore refuses a folder or a pattern; it never gets as far as asking.
  for (const p of ['src', ':(glob)**']) {
    vlog.length = 0;
    await globalThis.__commands['git-spirit.restoreRevision'](vscode.Uri.from({ scheme: 'git-spirit', path: '/' + p, query: JSON.stringify({ root: repo, ref: head }) }));
    ok(!vlog.some((l) => l[0] === 'warning'), `no confirmation for ${p}`);
  }
});

test('restore replaces the working copy only; what is staged stays', async () => {
  const file = 'README.md';
  const old = g('rev-parse', `HEAD~1`);
  appendFileSync(path.join(repo, file), 'staged line\n');
  g('add', file);
  const staged = g('show', `:${file}`);
  appendFileSync(path.join(repo, file), 'unstaged line\n');
  answer('Replace');
  await globalThis.__commands['git-spirit.restoreRevision'](vscode.Uri.from({ scheme: 'git-spirit', path: '/' + file, query: JSON.stringify({ root: repo, ref: old }) }));
  eq(readFileSync(path.join(repo, file), 'utf8'), g('show', `${old}:${file}`) + '\n');
  eq(g('show', `:${file}`), staged, 'the index keeps the staged version');
  g('reset', '-q', '--hard');
});

test('actions on many commits: patches oldest first, a few git runs at a time; a merge gets -m 1', async () => {
  const hs = g('rev-list', '--first-parent', '-n12', 'HEAD').split('\n');
  const cp = require('child_process');
  const spawn = cp.spawn;
  let running = 0;
  let peak = 0;
  cp.spawn = (...a) => {
    const p = spawn(...a);
    peak = Math.max(peak, ++running);
    p.on('close', () => running--);
    return p;
  };
  try {
    vlog.length = 0;
    await send({ type: 'commitAction', action: 'createPatch', hashes: hs });
  } finally {
    cp.spawn = spawn;
  }
  const patch = vlog.find((l) => l[0] === 'openTextDocument')[1].content;
  eq([...patch.matchAll(/^From ([0-9a-f]{40}) /gm)].map((m) => m[1]), [...hs].reverse());
  ok(peak <= 6, `at most 6 git runs at once, saw ${peak}`);
  // A merge among the commits: revert needs a mainline.
  const merge = g('rev-list', '--merges', '-n1', 'HEAD');
  const before = g('rev-parse', 'HEAD');
  await send({ type: 'commitAction', action: 'revert', hashes: [merge] });
  ok(g('log', '-1', '--format=%s').startsWith('Revert'), 'the merge was reverted against its first parent');
  g('reset', '-q', '--hard', before);
});

test('cherry-pick with -x notes the source', async () => {
  const before = g('rev-parse', 'HEAD');
  const home = g('symbolic-ref', '--short', 'HEAD');
  g('checkout', '-q', '-b', 'e2e/two-files');
  appendFileSync(path.join(repo, 'README.md'), 'readme change\n');
  appendFileSync(path.join(repo, 'src/app.ts'), '// app change\n');
  g('commit', '-qam', 'Touch README and app');
  const pick = g('rev-parse', 'HEAD');
  g('checkout', '-q', home);
  await send({ type: 'commitAction', action: 'cherryPickX', hashes: [pick] });
  ok(g('log', '-1', '--format=%B').includes(`(cherry picked from commit ${pick})`), 'source noted');
  g('reset', '-q', '--hard', before);
  g('branch', '-q', '-D', 'e2e/two-files');
});

test('errors read like sentences: fatal line first, hints dropped', async () => {
  const { readableGitError } = require('../dist/core/git.js');
  eq(readableGitError('hint: a\nhint: b\nfatal: Not possible to fast-forward, aborting.'), 'Not possible to fast-forward, aborting.');
  eq(readableGitError('To origin\n ! [rejected] main -> main (fetch first)\nerror: failed to push some refs\nhint: Updates were rejected'), 'The remote has commits you do not have yet. Pull (or fetch and merge) first, then push again.');
  eq(readableGitError("fatal: 'main' is already used by worktree at '/w/main'"), 'main is checked out in another worktree (/w/main). Open that worktree, or pick another branch.');
});

test('a second action while one runs is refused, not run twice', async () => {
  const count = () => vlog.filter((l) => l[0] === 'progress' && l[1] === 'Fetch').length;
  const before = count();
  const first = provider.onMessage({ type: 'fetch' });
  const second = provider.onMessage({ type: 'fetch' });
  await Promise.all([first, second]);
  eq(count() - before, 1);
});

test('a restored log tab comes back on its repository', async () => {
  const second = path.join(tmp, 'restored');
  execFileSync('git', ['init', '-q', '-b', 'main', second]);
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.x', 'commit', '-q', '--allow-empty', '-m', 'restored commit'], { cwd: second });
  const saved = vscode.workspace.workspaceFolders;
  vscode.workspace.workspaceFolders = [...saved, { uri: vscode.Uri.file(second) }];
  const ser = globalThis.__providers['serializer:git-spirit.editor'];
  ok(ser, 'serializer registered');
  const listeners = [];
  // Saved by an older version, with the "GitMetro:" prefix.
  const panel = { title: 'GitMetro: restored', visible: true, reveal() {}, onDidChangeViewState: () => ({ dispose() {} }), onDidDispose: (f) => (listeners.push(f), { dispose() {} }), dispose: () => listeners.forEach((f) => f()), webview: { options: {}, html: '', cspSource: '', asWebviewUri: (u) => u, sent: [], postMessage(m) { this.sent.push(m); }, onDidReceiveMessage: () => ({ dispose() {} }) } };
  await ser.deserializeWebviewPanel(panel, { root: second });
  eq(panel.title, 'restored', 'restored tab titled with its repository only');
  await provider.onMessage({ type: 'ready' }, panel.webview);
  eq(panel.webview.sent.filter((m) => m.type === 'repos').pop()?.current, second);
  eq(panel.webview.sent.filter((m) => m.type === 'log').pop()?.rows.map((r) => r.subject), ['restored commit']);
  panel.dispose();
  // A tab saved on a folder that is not in the workspace does not run git there.
  vscode.workspace.workspaceFolders = saved;
  await provider.reload();
  const outside = { ...panel, webview: { ...panel.webview, sent: [], postMessage(m) { this.sent.push(m); } } };
  await ser.deserializeWebviewPanel(outside, { root: second });
  await provider.onMessage({ type: 'ready' }, outside.webview);
  ok(!outside.webview.sent.some((m) => m.type === 'log' && m.rows.some((r) => r.subject === 'restored commit')), 'outside repository not shown');
  outside.dispose();
});

test('a log tab whose repository is deleted does not switch to another repository', async () => {
  const gone = path.join(tmp, 'vanishing');
  execFileSync('git', ['init', '-q', '-b', 'main', gone]);
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.x', 'commit', '-q', '--allow-empty', '-m', 'vanishing commit'], { cwd: gone });
  const saved = vscode.workspace.workspaceFolders;
  vscode.workspace.workspaceFolders = [...saved, { uri: vscode.Uri.file(gone) }];
  await send({ type: 'ready' });
  await globalThis.__commands['git-spirit.openEditor'](gone);
  const tab = globalThis.__panel;
  await provider.onMessage({ type: 'ready' }, tab.webview);
  eq(tab.webview.sent.filter((m) => m.type === 'log').pop()?.rows.map((r) => r.subject), ['vanishing commit']);
  rmSync(gone, { recursive: true, force: true });
  tab.webview.sent = [];
  provider.repoProblem(provider.sessions.get(gone), 'no longer exists: not a git repository');
  for (let i = 0; i < 100 && !tab.webview.sent.some((m) => m.type === 'empty' || m.type === 'log'); i++) await new Promise((r) => setTimeout(r, 20));
  ok(tab.webview.sent.some((m) => m.type === 'empty'), 'the tab says its repository is gone');
  ok(!tab.webview.sent.some((m) => m.type === 'log'), 'the tab does not show another repository');
  assert.match(tab.title, /^vanishing\b/);
  tab.dispose();
  vscode.workspace.workspaceFolders = saved;
  await provider.reload();
});

test('a deleted repository folder is not reported as git missing', async () => {
  const { Git } = require('../dist/core/git.js');
  const gone = path.join(tmp, 'deleted-repo');
  await assert.rejects(new Git(gone).run(['status']), /no longer exists: not a git repository/);
});

test('repositories that VS Code Git finds after startup are picked up', async () => {
  const late = path.join(tmp, 'late');
  execFileSync('git', ['init', '-q', '-b', 'main', late]);
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.x', 'commit', '-q', '--allow-empty', '-m', 'late commit'], { cwd: late });
  const opened = [];
  // Like VS Code: a new wrapper object for the same repository every time it is asked for.
  let roots = [];
  let listening = 0;
  const wrapper = (root) => ({ rootUri: vscode.Uri.file(root), state: { onDidChange: () => (listening++, { dispose: () => listening-- }) } });
  const api = { get repositories() { return roots.map(wrapper); }, onDidOpenRepository: (f) => (opened.push(f), { dispose() {} }), onDidCloseRepository: (f) => (opened.push(f), { dispose() {} }), onDidChangeState: () => ({ dispose() {} }) };
  vscode.extensions.getExtension = (id) => (id === 'vscode.git' ? { isActive: true, exports: { getAPI: () => api } } : undefined);
  await send({ type: 'ready' });
  ok(!last('repos').repos.some((r) => r.root === late), 'not known yet');
  // Git finishes scanning and reports a nested repository: no reload needed.
  roots = [late];
  opened.forEach((f) => f());
  await new Promise((r) => setTimeout(r, 900));
  ok(last('repos').repos.some((r) => r.root === late), 'picked up');
  // Looking again finds new wrappers of the same repository: still one listener for it.
  opened.forEach((f) => f());
  await new Promise((r) => setTimeout(r, 900));
  eq(listening, 1, 'one status listener per repository');
  roots = [];
  opened.forEach((f) => f());
  await new Promise((r) => setTimeout(r, 900));
  ok(!last('repos').repos.some((r) => r.root === late), 'dropped when Git closes it');
  eq(listening, 0, 'its listener goes with it');
});

test('GitHub Actions: the latest runs listed in the side bar, opened in the browser, finished ones told about', async () => {
  const until = async (f, what) => {
    for (let i = 0; i < 300; i++) {
      const v = f();
      if (v) return v;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.fail(what);
  };
  const origin = g('remote', 'get-url', 'origin');
  g('remote', 'set-url', 'origin', 'git@github.com:acme/widgets.git');
  const savedFetch = globalThis.fetch;
  const now = Date.now();
  const iso = (min) => new Date(now + min * 60_000).toISOString();
  const run = (id, o) => ({ id, name: 'CI', workflow_id: 1, head_branch: 'main', status: 'completed', conclusion: 'success', run_attempt: 1, created_at: iso(-2), updated_at: iso(-1), html_url: `https://github.com/acme/widgets/actions/runs/${id}`, actor: { login: 'me' }, ...o });
  let runs = [
    run(1, { created_at: iso(-10), updated_at: iso(-9) }),
    run(2, { status: 'in_progress', conclusion: null }),
    run(3, { head_branch: 'feature/x', workflow_id: 2, name: 'Lint', conclusion: 'failure', created_at: iso(-3), updated_at: iso(-2) }),
    run(4, { head_branch: 'feature/x', created_at: iso(-200), updated_at: iso(-180) }),
    run(5, { head_branch: 'main', workflow_id: 2, name: 'Lint', conclusion: 'cancelled', created_at: iso(-6), updated_at: iso(-5) }),
  ];
  let etag = '"1"';
  const requests = [];
  globalThis.fetch = async (url, init) => {
    requests.push({ url, headers: init.headers });
    if (url.includes('/jobs')) return Response.json({ jobs: [{ conclusion: 'success', html_url: 'https://github.com/acme/widgets/actions/runs/3/job/30' }, { conclusion: 'failure', html_url: 'https://github.com/acme/widgets/actions/runs/3/job/31' }] });
    if (init.headers['If-None-Match'] === etag) return new Response(null, { status: 304 });
    return Response.json({ workflow_runs: runs }, { headers: { etag } });
  };
  globalThis.__githubSession = { accessToken: 'token-1', account: { label: 'me' } };
  globalThis.__config = { ...globalThis.__config, 'git-spirit.githubActions.enabled': true };
  const groups = () => last('actions')?.groups;
  try {
    msgs = [];
    await provider.actions.restart();
    const listed = await until(() => groups()?.[0]?.runs.length && groups(), 'the runs were listed');
    eq(listed.map((gr) => [gr.key, gr.roots, gr.runs.map((r) => [r.id, r.state])]), [['acme/widgets', [repo], [[2, 'running'], [3, 'failed'], [5, 'done']]]]);
    eq(last('actions').underRepos, false, 'in a section of their own by default');
    globalThis.__config['git-spirit.githubActions.showUnderRepositories'] = true;
    await send({ type: 'ready' });
    eq(last('actions').underRepos, true, 'or under the repositories, when asked for');
    delete globalThis.__config['git-spirit.githubActions.showUnderRepositories'];
    eq(requests[0].url, 'https://api.github.com/repos/acme/widgets/actions/runs?per_page=100');
    eq(requests[0].headers.Authorization, 'Bearer token-1', "the VS Code GitHub sign-in's token");

    // A failed run opens its failed job's log; others their page. In the integrated browser where there is one.
    const opened = (from) => vlog.slice(from).filter(([k, id]) => k === 'command' && (id === 'vscode.open' || id === 'workbench.action.browser.open')).map(([, id, u]) => [id, u]);
    let from = vlog.length;
    await send({ type: 'openRun', id: 3 });
    globalThis.__builtinCommands = ['workbench.action.browser.open'];
    await send({ type: 'openRun', id: 2 });
    await send({ type: 'openRun', id: 999 });
    await send({ type: 'openRun', id: '2' });
    eq(opened(from), [
      ['vscode.open', 'https://github.com/acme/widgets/actions/runs/3/job/31'],
      ['workbench.action.browser.open', 'https://github.com/acme/widgets/actions/runs/2'],
    ]);
    // The repository list's Open on Remote: the repository's page, only for a repository listed.
    from = vlog.length;
    await send({ type: 'openRemote', root: repo });
    await send({ type: 'openRemote', root: tmp });
    await send({ type: 'openRemote', root: null });
    eq(opened(from), [['workbench.action.browser.open', 'https://github.com/acme/widgets']]);
    globalThis.__builtinCommands = undefined;

    // Run 2 fails: told once, as an error with a button to its log. Run 3 failed before watching started: not news.
    from = vlog.length;
    runs = runs.map((r) => (r.id === 2 ? { ...r, status: 'completed', conclusion: 'failure', updated_at: iso(0) } : r));
    etag = '"2"';
    provider.actions.refresh();
    await until(() => vlog.slice(from).some(([k]) => k === 'error'), 'the failure was told');
    eq(requests.at(-1).headers['If-None-Match'], '"1"', 'asked with the last answer\'s ETag');
    eq(vlog.slice(from).filter(([k]) => k === 'error' || k === 'info'), [['error', 'GitHub Actions: acme/widgets · main · CI failed', 'Open']]);
    await until(() => groups()?.[0]?.runs[0]?.state === 'failed' && groups()[0].runs[0].id === 2, 'run 2 listed as failed');
    eq(groups()[0].runs.map((r) => [r.id, r.state]), [[2, 'failed'], [3, 'failed'], [5, 'done']], 'the latest failure first');

    // Only mine: someone else's failure is not told; a success is told only when asked for.
    globalThis.__config['git-spirit.githubActions.notifyOnlyMine'] = true;
    globalThis.__config['git-spirit.githubActions.notifyOnSuccess'] = true;
    runs = [...runs, run(6, { head_branch: 'other', status: 'in_progress', conclusion: null, actor: { login: 'someone' } }), run(7, { head_branch: 'mine', status: 'queued', conclusion: null })];
    etag = '"3"';
    provider.actions.refresh();
    await until(() => groups()?.[0]?.runs.some((r) => r.id === 7), 'the new runs were listed');
    from = vlog.length;
    runs = runs.map((r) => (r.id === 6 ? { ...r, status: 'completed', conclusion: 'failure', updated_at: iso(1) } : r.id === 7 ? { ...r, status: 'completed', conclusion: 'success', updated_at: iso(1) } : r));
    etag = '"4"';
    provider.actions.refresh();
    await until(() => vlog.slice(from).some(([k]) => k === 'info'), 'the success was told');
    eq(vlog.slice(from).filter(([k]) => k === 'error' || k === 'info'), [['info', 'GitHub Actions: acme/widgets · mine · CI succeeded', 'Open']]);

    // Hidden: the attempt listed goes, kept for the workspace; only a listed attempt hides; a re-run is listed again.
    await send({ type: 'hideRun', id: '5', attempt: 1 });
    await send({ type: 'hideRun', id: 999, attempt: 1 });
    await send({ type: 'hideRun', id: 5, attempt: 2 });
    await send({ type: 'hideRun', id: 5 });
    eq(store.get('git-spirit.githubActions.hidden'), undefined, 'nothing hidden');
    await send({ type: 'hideRun', id: 3, attempt: 1 });
    eq(groups()[0].runs.map((r) => r.id).includes(3), false, 'run 3 hidden');
    ok(groups()[0].runs.some((r) => r.id === 5), 'run 5 still listed');
    eq(store.get('git-spirit.githubActions.hidden'), ['3:1']);
    runs = runs.map((r) => (r.id === 3 ? { ...r, run_attempt: 2, status: 'in_progress', conclusion: null, updated_at: iso(2) } : r));
    etag = '"5"';
    provider.actions.refresh();
    await until(() => groups()?.[0]?.runs.some((r) => r.id === 3), 'the re-run listed again');

    // Turned off: the section goes.
    globalThis.__config['git-spirit.githubActions.enabled'] = false;
    await provider.actions.restart();
    eq(groups(), []);
  } finally {
    globalThis.fetch = savedFetch;
    globalThis.__githubSession = undefined;
    globalThis.__builtinCommands = undefined;
    for (const k of ['enabled', 'notifyOnlyMine', 'notifyOnSuccess']) delete globalThis.__config[`git-spirit.githubActions.${k}`];
    store.delete('git-spirit.githubActions.hidden');
    await provider.actions.restart();
    g('remote', 'set-url', 'origin', origin);
    // The failure notifications this test asked for are not errors of Git Spirit.
    for (let i = vlog.length - 1; i >= 0; i--) if (vlog[i][0] === 'error' && /^GitHub Actions:/.test(vlog[i][1])) vlog.splice(i, 1);
  }
});

test('GitHub Actions: rate limit and a refused sign-in stop the round; a restart mid-round goes on; broken answers and a replaced remote', async () => {
  const until = async (f, what, tries = 400) => {
    for (let i = 0; i < tries; i++) {
      const v = f();
      if (v) return v;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.fail(what);
  };
  const settle = () => new Promise((r) => setTimeout(r, 60));
  // Five GitHub repositories; gh-6 is gh-1's repository spelled in another case.
  const roots = [1, 2, 3, 4, 5, 6].map((i) => path.join(tmp, `gh-${i}`));
  roots.forEach((root, i) => {
    execFileSync('git', ['init', '-q', '-b', 'main', root]);
    execFileSync('git', ['remote', 'add', 'origin', i === 5 ? 'https://github.com/ACME/R1.git' : `git@github.com:acme/r${i + 1}.git`], { cwd: root });
  });
  const saved = vscode.workspace.workspaceFolders;
  vscode.workspace.workspaceFolders = [...saved, ...roots.map((r) => ({ uri: vscode.Uri.file(r) }))];
  const savedFetch = globalThis.fetch;
  let mode = 'ok';
  let hung = [];
  let requests = [];
  // Each repository's If-None-Match on its latest request.
  const sentEtag = {};
  const answer = (key) =>
    key === 'acme/r2' && mode === 'broken'
      ? new Response('not json')
      : Response.json({ workflow_runs: [{ id: requests.length + 1000, name: 'CI', workflow_id: 1, head_branch: 'main', status: 'in_progress', conclusion: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), html_url: `https://github.com/${key}/actions/runs/1` }] }, { headers: { etag: `"${key}-${requests.length}"` } });
  globalThis.fetch = (url, init) => {
    const key = url.match(/repos\/([^/]+\/[^/]+)\/actions/)[1];
    requests.push(key);
    sentEtag[key] = init?.headers?.['If-None-Match'];
    if (mode === '429') return Promise.resolve(new Response('{}', { status: 429, headers: { 'retry-after': '1' } }));
    if (mode === '401') return Promise.resolve(new Response('{}', { status: 401 }));
    if (mode === '404' && key === 'acme/r3') return Promise.resolve(new Response('{}', { status: 404 }));
    if ((mode === '503' || mode === '408') && key === 'acme/r3') return Promise.resolve(new Response('{}', { status: Number(mode) }));
    if (mode === 'hang') return new Promise((resolve) => hung.push(() => resolve(answer(key))));
    return Promise.resolve(answer(key));
  };
  const rejections = [];
  const onRejection = (e) => rejections.push(e);
  process.on('unhandledRejection', onRejection);
  globalThis.__githubSession = { accessToken: 'token-2', account: { label: 'me' } };
  globalThis.__config = { ...globalThis.__config, 'git-spirit.githubActions.enabled': true };
  const keys = ['acme/r1', 'acme/r2', 'acme/r3', 'acme/r4', 'acme/r5'];
  try {
    await send({ type: 'ready' });
    await provider.actions.restart();
    await until(() => keys.every((k) => requests.includes(k)), 'every GitHub repository asked');
    await settle();
    eq([...requests].sort(), keys, 'once each: two spellings of one repository are one');

    // A rate limit in the first answers: the fifth repository is not asked in that round.
    mode = '429';
    requests = [];
    provider.actions.refresh();
    await until(() => requests.length >= 4, 'asked again');
    await settle();
    eq(requests.length, 4, 'nothing more asked once GitHub said to wait');
    mode = 'ok';
    await until(() => requests.length === 5, 'the rest asked once the wait is over', 300);

    // A refused sign-in: the round stops, the list empties and stays empty.
    mode = '401';
    requests = [];
    provider.actions.refresh();
    await until(() => requests.length >= 4, 'asked again');
    await settle();
    eq(requests.length, 4, 'nothing more asked once GitHub refused the sign-in');
    eq(provider.actions.groups, []);
    eq(vlog.filter(([k, m]) => k === 'warning' && /GitHub refused the sign-in/.test(m)).length, 1, 'said once');

    // A restart while a round waits for GitHub: the new start is asked once the old round ends.
    mode = 'hang';
    requests = [];
    await provider.actions.restart();
    await until(() => hung.length === 4, 'the round under way');
    await provider.actions.restart();
    mode = 'ok';
    hung.forEach((f) => f());
    hung = [];
    await until(() => keys.every((k) => requests.slice(4).includes(k)), 'every repository asked after the restart');
    await until(() => provider.actions.groups.length === 5 && provider.actions.groups.every((gr) => gr.runs.length), 'listed');

    // A broken answer from one repository: the others are listed, nothing is left unhandled.
    mode = 'broken';
    requests = [];
    provider.actions.refresh();
    await until(() => requests.length === 5, 'asked again');
    await settle();
    eq(rejections, []);
    ok(provider.actions.groups.length === 5 && provider.actions.groups.every((gr) => gr.runs.length), 'the broken answer keeps what was listed');

    // The repositories' next turn, without a Reload: the clock moved past every interval, further each turn.
    let skew = 0;
    const nextTurn = async (asked) => {
      const now = Date.now;
      skew += 61_000;
      Date.now = () => now() + skew;
      try {
        requests = [];
        provider.actions.kick();
        await until(() => requests.length === asked, 'asked on schedule');
        await settle();
      } finally {
        Date.now = now;
      }
    };
    const r3Runs = () => provider.actions.groups.find((gr) => gr.key === 'acme/r3')?.runs.length;

    // GitHub fails for a moment (an error, a timeout): what is listed stays, and the repository is asked again on schedule.
    const warnings = [];
    const warn = provider.log.warn;
    provider.log.warn = (m) => warnings.push(m);
    try {
      for (const status of ['503', '408']) {
        mode = 'ok';
        await nextTurn(5);
        const etag = `"acme/r3-${requests.indexOf('acme/r3') + 1}"`;
        warnings.length = 0;
        mode = status;
        await nextTurn(5);
        ok(r3Runs(), `${status}: the failing repository keeps what was listed`);
        eq(warnings.filter((m) => m.includes('acme/r3')), [`GitHub Actions acme/r3: GitHub answered ${status}; asking again later.`]);
        mode = 'ok';
        await nextTurn(5);
        ok(requests.includes('acme/r3'), `${status}: the failing repository asked again with no Reload`);
        eq(sentEtag['acme/r3'], etag, `${status}: asked with the ETag of its last answer`);
      }
    } finally {
      provider.log.warn = warn;
    }

    // GitHub refuses one repository: its runs, one under way among them, are no longer listed, nor is it asked.
    mode = '404';
    requests = [];
    provider.actions.refresh();
    await until(() => requests.length === 5, 'asked again');
    await until(() => r3Runs() === 0, 'the refused repository lists nothing');
    mode = 'ok';
    await nextTurn(4);
    ok(!requests.includes('acme/r3'), 'the refused repository not asked again');

    // The side bar's Reload asks it again.
    requests = [];
    await send({ type: 'reloadAll' });
    await until(() => requests.includes('acme/r3'), "the side bar's Reload asks the refused repository");
    await until(() => r3Runs(), 'listed again');

    // A remote replaced, then Reload: the new repository is asked, never the old one.
    mode = 'ok';
    execFileSync('git', ['remote', 'set-url', 'origin', 'git@github.com:acme/moved.git'], { cwd: roots[4] });
    requests = [];
    await globalThis.__commands['git-spirit.refresh']();
    await until(() => requests.includes('acme/moved'), 'the new remote asked');
    await settle();
    ok(!requests.includes('acme/r5'), 'the replaced remote not asked');
    eq(rejections, []);
  } finally {
    process.off('unhandledRejection', onRejection);
    globalThis.fetch = savedFetch;
    globalThis.__githubSession = undefined;
    delete globalThis.__config['git-spirit.githubActions.enabled'];
    await provider.actions.restart();
    vscode.workspace.workspaceFolders = saved;
    await send({ type: 'ready' });
  }
});

test('no errors were shown', () => {
  assert.deepEqual(vlog.filter((l) => l[0] === 'error'), []);
});

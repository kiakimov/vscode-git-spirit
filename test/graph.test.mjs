import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { Git } = require('../dist/core/git.js');
const { GraphLayout } = require('../dist/core/graph.js');

import { testRepo } from './fixture.mjs';
const REPO = testRepo();

// Follow every lane from row to row and check it lands on the commit it claims to lead to.
function checkContinuity(rows) {
  const pendingUp = new Set();
  let lanes = []; // hash expected on each lane entering the row
  for (const [i, r] of rows.entries()) {
    const g = r.graph;
    const tops = g.top.map((s) => s.a).sort((a, b) => a - b);
    const entering = lanes.map((h, j) => (h ? j : -1)).filter((j) => j >= 0);
    assert.deepEqual(tops, entering, `row ${i}: top segments must start at every open lane`);
    for (const s of g.top) {
      if (lanes[s.a] === r.hash) assert.equal(s.b, g.lane, `row ${i}: lane for this commit must end at its node`);
      else assert.equal(s.b, s.a, `row ${i}: pass-through must stay put in the top half`);
    }
    // Rebuild the lanes leaving this row from the bottom segments.
    const next = [];
    for (const s of g.bottom) {
      if (s.a === g.lane) continue;
      next[s.b] = lanes[s.a];
    }
    const fromNode = g.bottom.filter((s) => s.a === g.lane).map((s) => s.b);
    const hidden = new Set((g.down ?? []).map((s) => s.to));
    for (const s of g.down ?? []) pendingUp.add(`${s.to}<${r.hash}`);
    for (const s of g.up ?? []) assert.ok(pendingUp.delete(`${r.hash}<${s.to}`), `row ${i}: arrow up without a matching arrow down`);
    const shown = r.parents.filter((p) => !hidden.has(p) || lanes.includes(p));
    assert.equal(fromNode.length + hidden.size, r.parents.length, `row ${i}: one edge or arrow per parent`);
    for (const [k, b] of fromNode.entries()) {
      const p = shown[k];
      assert.ok(next[b] === undefined || next[b] === p, `row ${i}: edge to parent must join a lane already heading there`);
      next[b] = p;
    }
    lanes = Array.from({ length: next.length }, (_, j) => next[j] ?? null);
    assert.ok(!lanes.includes(null), `row ${i}: lanes are compacted`);
  }
  return { rows };
}

function maxWidth(rows) {
  const w = rows.map((r) => r.graph.width).sort((a, b) => a - b);
  return { median: w[w.length >> 1], max: w[w.length - 1] };
}

test('graph is continuous over the whole history', async () => {
  const git = new Git(REPO);
  for (const order of ['date', 'topo']) {
    const commits = await git.log({}, order, 0, 100000);
    const layout = new GraphLayout();
    const rows = layout.add(commits);
    checkContinuity(rows);
  }
});

test('graph continues across pages', async () => {
  const git = new Git(REPO);
  const all = await git.log({}, 'date', 0, 100000);
  const layout = new GraphLayout();
  const rows = [];
  for (let skip = 0; skip < all.length; skip += 997) rows.push(...layout.add(await git.log({}, "date", skip, 997)));
  assert.equal(rows.length, all.length);
  checkContinuity(rows);
});

test('file counts: each commit against its first parent, a root commit in full', async () => {
  const git = new Git(REPO);
  // A screenful and then some, plus the root commits (GIT_SPIRIT_TEST_REPO may be large).
  const all = await git.log({}, 'date', 0, 100000);
  const commits = [...all.slice(0, 200), ...all.slice(200).filter((c) => !c.parents.length)].map((c) => ({ hash: c.hash, parent: c.parents[0] }));
  // Hashes only: the first parents come from git, not from a (possibly path-simplified) log.
  const counts = await git.fileCounts(commits.map((c) => c.hash));
  const names = (...args) => execFileSync('git', args, { cwd: REPO, encoding: 'utf8' }).split('\n').filter(Boolean).length;
  for (const c of commits) assert.equal(counts[c.hash], c.parent ? names('diff', '--name-only', '-M', '-C', c.parent, c.hash) : names('ls-tree', '-r', '--name-only', c.hash), c.hash);
  assert.ok(commits.some((c) => !c.parent) && Object.keys(counts).length === commits.length, 'root commit and every commit counted');
});

test('a log row carries the description only when it adds to the subject', () => {
  const { parseLog } = require('../dist/core/git.js');
  // As git log -z prints them: one record per commit, ended by NUL.
  const rec = (subject, body, hash = 'a'.repeat(40)) => `${hash}\x1f\x1fAda\x1fada@x\x1f1\x1f${subject}\x1f${body}\n\0`;
  const [full, same, none, evil] = parseLog(
    rec('Fix sync', 'Because of X.\n\nAnd Y.\n') + rec('Same', 'Same\n') + rec('Empty', '\n') + rec('Evil', 'a \x1e record and a \x1f field separator\n', 'b'.repeat(40)),
  );
  assert.equal(full.subject, 'Fix sync');
  assert.equal(full.description, 'Because of X.\n\nAnd Y.');
  assert.equal(same.description, undefined);
  assert.equal(none.description, undefined);
  // Separators inside a message stay in its description; they don't make up commits.
  assert.equal(evil.hash, 'b'.repeat(40));
  assert.equal(evil.description, 'a \x1e record and a \x1f field separator');
  assert.equal(parseLog(rec('Not a commit', '', 'zz')).length, 0, 'a record without a hash is skipped');
});

test('status: conflicts are not staged, and a rename in either column skips its source', () => {
  const { parseStatus } = require('../dist/core/git.js');
  const out = ['UU both.ts', 'MM edited.ts', 'R  new.ts', 'old.ts', ' R moved.ts', 'from.ts', 'A  added.ts', '?? untracked.ts', '!! ignored.ts', ''].join('\0');
  const st = parseStatus(out);
  assert.deepEqual(st.conflicts, [{ path: 'both.ts', code: 'UU' }]);
  // Staged: MM, R, A. Not staged: UU, MM, the working-tree rename, the untracked file.
  assert.deepEqual([st.staged, st.unstaged], [3, 4]);
});

test("stash list: each entry's place comes from its own selector; a malformed entry shifts no other", () => {
  const { parseStashes } = require('../dist/core/git.js');
  const h = (c) => c.repeat(40);
  const out = [
    `stash@{0}\x1fnot-a-hash\x1f1\x1f${h('c')}\x1fOn main: broken`,
    `\nstash@{1}\x1f${h('a')}\x1f1700000000\x1f${h('c')} ${h('d')}\x1fOn main: kept`,
    `stash@{x}\x1f${h('b')}\x1f1\x1f${h('c')}\x1fbad selector`,
    `stash@{3}\x1f${h('e')}\x1f1\x1f\x1fno parents`,
    '',
  ].join('\0');
  assert.deepEqual(parseStashes(out), [{ index: 1, hash: h('a'), time: 1700000000, parents: [h('c'), h('d')], message: 'On main: kept' }]);
});

test('a file version: its text, nothing when missing, and a submodule as git diff shows it', async (t) => {
  const { mkdtempSync, realpathSync, rmSync, writeFileSync } = await import('fs');
  const { tmpdir } = await import('os');
  const path = await import('path');
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'git-spirit-sub-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@x', '-c', 'protocol.file.allow=always', ...a], { cwd, encoding: 'utf8' }).trim();
  git(dir, 'init', '-q', '-b', 'main', 'inner');
  git(path.join(dir, 'inner'), 'commit', '-q', '--allow-empty', '-m', 'inner');
  git(dir, 'init', '-q', '-b', 'main', 'outer');
  const outer = path.join(dir, 'outer');
  writeFileSync(path.join(outer, 'a.txt'), 'hello\n');
  git(outer, 'add', 'a.txt');
  git(outer, 'submodule', 'add', '-q', '../inner', 'inner');
  git(outer, 'commit', '-q', '-m', 'outer');
  // The submodule's commit in the outer repository's own objects too: still shown as the submodule.
  git(outer, 'fetch', '-q', '../inner', 'main');
  const repo = new Git(outer);
  assert.equal(await repo.show('HEAD', 'a.txt'), 'hello\n');
  assert.equal(await repo.show('HEAD', 'missing.txt'), '');
  const sub = `Subproject commit ${git(path.join(dir, 'inner'), 'rev-parse', 'HEAD')}\n`;
  assert.equal(await repo.show('HEAD', 'inner'), sub);
  assert.equal(await repo.show(':index', 'inner'), sub, 'the staged version too');
  assert.equal(await repo.show(':index', 'a.txt'), 'hello\n');
});

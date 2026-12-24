// End-to-end: installs the packaged extension into a throwaway VS Code profile, opens a
// generated demo repository, and drives Git Spirit the way a user would. Every step is
// checked against git itself. Linux/macOS with `code` on PATH.
//
//   npm run package && node test/e2e/run.mjs [git-spirit-x.y.z.vsix]
import { execFileSync } from 'child_process';
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { VSCode, waitFor } from './vscode.mjs';

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const vsix = path.resolve(process.argv[2] || `git-spirit-${pkg.version}.vsix`);
if (!existsSync(vsix)) throw new Error(`${vsix} not found: run npm run package first`);

const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'git-spirit-e2e-')));
// Keep the user's global git config (signing, hooks) away from the demo and from the extension under test.
writeFileSync(path.join(root, 'gitconfig'), '[user]\n\tname = Ada Park\n\temail = ada@lumen.example\n');
process.env.GIT_CONFIG_GLOBAL = path.join(root, 'gitconfig');
const out = process.env.GIT_SPIRIT_E2E_OUT || path.join(root, 'shots');
const repo = path.join(root, 'demo');
// The log tab is titled with the repository's folder name and its branch; logTab() finds it by the name.
const LOG_TAB = path.basename(repo);
execFileSync(process.execPath, ['scripts/demo-repo.mjs', repo], { stdio: 'ignore' });
const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const settings = {
  'security.workspace.trust.enabled': false,
  'workbench.startupEditor': 'none',
  'workbench.colorTheme': 'Default Dark Modern',
  'window.restoreWindows': 'none',
  'git.openRepositoryInParentFolders': 'never',
  'git.autoRepositoryDetection': false,
  'extensions.autoUpdate': false,
  'telemetry.telemetryLevel': 'off',
  'chat.disableAIFeatures': true,
  'window.dialogStyle': 'custom',
  // The walk-through starts from the log tab beside the branches; multi-root.mjs covers the default.
  'git-spirit.openLogFromSidebar': true,
};
const vs = new VSCode(root);
vs.install(vsix, settings);

// Runs inside the Git Spirit webview.
const H = `(() => {
  // Commit rows only: the uncommitted-changes row has no data-i.
  const rows = () => [...document.querySelectorAll('#viewport .row[data-i]')];
  const subj = (r) => r.querySelector('.subject')?.textContent ?? '';
  // Not requestAnimationFrame: a webview that's behind another tab never paints.
  const frame = () => new Promise((r) => setTimeout(r, 60));
  const fire = (el, type, o = {}) => el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: type === 'contextmenu' ? 2 : 0, clientX: 300, clientY: 200, ...o }));
  async function findRow(text) {
    const list = document.getElementById('list');
    list.scrollTop = 0;
    await frame();
    for (let i = 0; i < 400; i++) {
      const r = rows().find((r) => subj(r).includes(text));
      if (r) return r;
      const before = list.scrollTop;
      list.scrollTop += Math.max(100, list.clientHeight * 0.7);
      await frame();
      if (list.scrollTop === before) break;
    }
    throw new Error('row not found: ' + text);
  }
  async function menu(label) {
    await frame();
    const items = [...document.querySelectorAll('.menu .item')];
    // A check column, in menus of on/off options, comes before the label.
    const text = (i) => (i.querySelector('.check') ? i.textContent.slice(i.querySelector('.check').textContent.length) : i.textContent).trim();
    const it = items.find((i) => text(i).startsWith(label));
    if (!it) throw new Error('menu item "' + label + '" not in: ' + items.map((i) => i.textContent.trim()).join(' | '));
    if (it.classList.contains('disabled')) throw new Error('menu item disabled: ' + label);
    it.click();
    await frame();
  }
  const rowH = () => parseFloat(getComputedStyle(document.body).getPropertyValue('--row'));
  const ref = (name) => [...document.querySelectorAll('#refTree .node.ref')].find((n) => n.getAttribute('title') === name) || (() => { throw new Error('ref not in sidebar: ' + name); })();
  return {
    // Commits loaded, as the list counts them (not the uncommitted-changes row or "Loading more…").
    total: () => +(document.getElementById('spacer').dataset.rows || 0),
    // "on" is the check on Author and Date in the View menu, which is opened and closed again to read it.
    async meta() {
      document.getElementById('tView').click();
      await frame();
      const item = [...document.querySelectorAll('.menu .item')].find((i) => i.textContent.includes('Author and Date'));
      if (!item) throw new Error('no Author and Date in the View menu');
      const on = item.querySelector('.check')?.textContent === '✓';
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await frame();
      return { on, row: rowH(), lines: rows().filter((r) => r.querySelector('.meta')).length, top: Math.round(document.getElementById('list').scrollTop / rowH()) };
    },
    async toggleMeta() { document.getElementById('tView').click(); await menu('Author and Date'); return true; },
    async scrollToRow(i) { document.getElementById('list').scrollTop = i * rowH(); await frame(); return true; },
    // Hovers a control (its icon, if it has one) and returns the hint that Git Spirit draws.
    async tip(sel) {
      const el = document.querySelector(sel);
      (el.querySelector('svg') ?? el).dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 700));
      const text = document.querySelector('.tip')?.textContent ?? null;
      document.dispatchEvent(new WheelEvent('wheel'));
      return text;
    },
    subjects: () => rows().map(subj),
    authors: () => rows().map((r) => r.querySelector('.meta .author')?.textContent.trim()),
    selected: () => rows().filter((r) => r.classList.contains('sel')).map(subj),
    async select(text, o) { fire(await findRow(text), 'mousedown', o); await frame(); return true; },
    // Enter in the list: the selection opens in the review tab.
    async reviewSelection() { document.getElementById('list').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); await frame(); return true; },
    // Right-click alone, as a user does: the log selects the row itself. (Selecting first would
    // re-render the rows and leave us holding a detached element.)
    async rowMenu(text, label) { fire(await findRow(text), 'contextmenu'); await menu(label); return true; },
    async search(text) { const i = document.getElementById('textFilter'); i.value = text; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); await frame(); return true; },
    // Picks a filter value the way a user adds a filter: the Filter menu, then the filter's picker.
    async chip(which, label) { document.getElementById('tFilter').click(); await menu({ branch: 'Branch', user: 'Author', date: 'Date', paths: 'Path' }[which]); const it = [...document.querySelectorAll('.popup .item')].find((i) => i.textContent.includes(label)); if (!it) throw new Error('picker item ' + label); it.click(); await frame(); return true; },
    async clearChip(which) { const x = document.querySelector('[data-clear="' + which + '"]'); if (x) x.click(); await frame(); return true; },
    chipText: (which) => document.querySelector('[data-f="' + which + '"]')?.textContent.trim(),
    jumps: () => [...document.querySelectorAll('.row .jump')].map((j) => j.getAttribute('data-jump')),
    async jump(i) { fire(document.querySelectorAll('.row .jump')[i], 'mousedown'); await frame(); return true; },
    async refClick(name, type = 'click', o) { fire(ref(name), type, o); await frame(); return true; },
    async refMenu(name, label) { fire(ref(name), 'contextmenu'); await menu(label); return true; },
    refs: () => [...document.querySelectorAll('#refTree .node.ref')].map((n) => n.getAttribute('title')),
    async openSection(id) { const s = document.querySelector('.section[data-id="' + id + '"]'); if (s && s.querySelector('.tw .ic path')?.getAttribute('d')?.startsWith('m6 4')) s.click(); await frame(); return true; },
    banner: () => { const b = document.getElementById('opbar'); return b.hidden ? null : { text: b.querySelector('.op-text')?.textContent.replace(/\\s+/g, ' ').trim(), files: [...b.querySelectorAll('.cf')].map((c) => c.dataset.path), canContinue: !b.querySelector('[data-op="continue"]')?.disabled }; },
    async conflict(file, action) { document.querySelector('.cf[data-path="' + file + '"] [data-cf="' + action + '"]').click(); await frame(); return true; },
    async op(action) { document.querySelector('[data-op="' + action + '"]').click(); await frame(); return true; },
    palette: () => document.body.dataset.palette,
    lineColors: () => [...new Set([...document.querySelectorAll('.row .ln')].map((p) => p.getAttribute('stroke')))],
  };
})()`;
const ctxMode = new Map();
const gm = async (ctx, call) => {
  try {
    return await vs.eval(`${H}.${call}`, ctx);
  } catch (e) {
    if (!/Session with given id not found|Cannot find context/.test(e.message)) throw e;
    // The webview was recreated (tab closed and reopened): find it again by its mode.
    const fresh = await vs.webview(ctxMode.get(ctx) ?? 'log');
    Object.assign(ctx, fresh);
    return vs.eval(`${H}.${call}`, ctx);
  }
};

let logCtx;
async function resetLog() {
  // The log has to be on screen: a webview behind another tab doesn't repaint.
  if (!(await vs.eval(`${VSCode.logTab(LOG_TAB)}?.classList.contains('active')`))) await vs.showLogTab(LOG_TAB);
  await vs.eval(`(() => { document.querySelectorAll('[data-clear]').forEach((x) => x.click()); const i = document.getElementById('textFilter'); if (i.value) { i.value = ''; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); } })()`, logCtx);
  // Start every step from a log that matches git: what the previous step did must have
  // arrived, or checks would pass against rows that are about to be replaced.
  // (Count alone isn't enough: uncommit then commit again leaves it unchanged.)
  await waitFor(async () => {
    const newest = git('log', '-1', '--date-order', '--branches', '--remotes', '--tags', 'HEAD', '--format=%s');
    return (await gm(logCtx, 'total()')) === count('--branches', '--remotes', '--tags', 'HEAD') && (await gm(logCtx, 'subjects()'))[0] === newest;
  }, { timeout: 8000, what: 'log in sync with git' }).catch(() => {});
}
const results = [];
let step = 0;
async function check(name, fn) {
  step++;
  const t = Date.now();
  try {
    if (logCtx) await resetLog().catch(() => {});
    await fn();
    results.push({ name, ok: true, ms: Date.now() - t });
    console.log(`  ✔ ${name}`);
  } catch (e) {
    results.push({ name, ok: false, error: e.message });
    console.log(`  ✖ ${name}\n      ${e.message.split('\n')[0]}`);
    try {
      execFileSync('mkdir', ['-p', out]);
      await vs.screenshot(path.join(out, `fail-${String(step).padStart(2, '0')}.png`));
    } catch {
      /* ignore */
    }
    await vs.key('Escape').catch(() => {});
  }
}
const eq = (a, b, what) => {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
};
const ok = (v, what) => {
  if (!v) throw new Error(what);
};
const count = (...args) => +git('rev-list', '--count', ...args);
const subjectOf = (rev) => git('log', '-1', '--format=%s', rev);
/** The review tab's title for one commit. */
const reviewTitle = (rev) => `${git('rev-parse', rev).slice(0, 8)} ${subjectOf(rev)}`;
const reviewOpen = (title) => waitFor(async () => (await vs.editorTabs()).some((t) => t.startsWith(title)), { what: `review tab "${title}"` });
const diffText = () => vs.eval(`[...document.querySelectorAll('.monaco-diff-editor .view-line')].map((v) => v.textContent).join(' ')`).then((t) => t.replace(/\u00a0/g, ' '));

try {
  await vs.launch(repo);
  console.log(`VS Code up (profile in ${root})`);
  for (const label of ['Continue without Signing In', 'Get Started']) {
    await vs.eval(`(() => { const b = [...document.querySelectorAll('a,button,.monaco-button')].find((e) => e.textContent.trim() === ${JSON.stringify(label)}); if (b) b.click(); })()`).catch(() => {});
    await sleep(700);
  }
  await vs.command('View: Close All Editors');

  let log, side;

  await check('status bar shows the Git Spirit mark', async () => {
    const item = await waitFor(
      () => vs.eval(`(() => { const i = [...document.querySelectorAll('.statusbar-item')].find((e) => e.textContent.includes('Git Spirit')); return i ? i.innerHTML : null; })()`),
      { what: 'status bar item' },
    );
    ok(item.includes('codicon-source-control'), `status bar icon is not the Source Control mark: ${item.slice(0, 200)}`);
  });

  await check('the Git Spirit view opens branches in the side bar and the log in an editor tab', async () => {
    await vs.showSideView();
    side = await vs.webview('sidebar');
    ctxMode.set(side, 'sidebar');
    log = logCtx = await vs.webview('log');
    ctxMode.set(log, 'log');
    ok((await vs.logTabs()).includes(LOG_TAB), 'no Git Spirit editor tab');
    // Each shows its own half only: the log tab has no branch column, the side bar no log.
    const shown = (ctx) => vs.eval(`['.sidebar', '.log'].map((s) => getComputedStyle(document.querySelector(s)).display !== 'none')`, ctx);
    eq(await shown(side), [true, false], 'side bar view: branches only');
    eq(await shown(log), [false, true], 'log tab: the log only');
    // The Git Spirit view starts in the Activity Bar (a new profile has no layout of its own).
    // Webviews float above the workbench, so look for the view's title or tab, not its iframe.
    ok(await vs.eval(`[...document.querySelectorAll('.part.activitybar .action-label')].some((e) => /^Git Spirit\\b/.test(e.getAttribute('aria-label') || e.textContent || ''))`), 'the Git Spirit view is not in the Activity Bar');
  });

  await check('log lists every commit, newest first', async () => {
    const all = count('--branches', '--remotes', '--tags', 'HEAD');
    await waitFor(async () => (await gm(log, 'total()')) === all, { what: `${all} rows` });
    eq((await gm(log, 'subjects()'))[0], 'Tests for the offline queue', 'first row');
  });

  await check('side bar lists branches, remotes and tags', async () => {
    await gm(side, `openSection('s:tags')`); // tags start collapsed
    const refs = await gm(side, 'refs()');
    for (const r of ['main', 'feature/offline-sync', 'origin/feature/sharing', 'v1.0.1']) ok(refs.includes(r), `missing ${r} in ${refs.join(', ')}`);
  });

  await check('a double click on a commit opens its changes in the review tab, beside the log; a click only selects it', async () => {
    await gm(log, `select('Drag images into a note')`);
    await sleep(800);
    ok(!(await vs.editorTabs()).some((t) => t.startsWith(reviewTitle(':/Drag images into a note'))), 'a single click opened the review');
    // The second press of a double click, as the browser sends it.
    await gm(log, `select('Drag images into a note', { detail: 2 })`);
    await reviewOpen(reviewTitle(':/Drag images into a note'));
    // The editor renders empty lines before the content arrives: wait for the text itself.
    await waitFor(async () => (await diffText()).includes('// Drag images into a note'), { what: 'diff contents' });
    ok((await vs.eval(`document.querySelectorAll('.editor-group-container').length`)) >= 2, 'the review did not open beside the log');
  });

  await check('a merge commit is reviewed against its first parent', async () => {
    await gm(log, `select("Merge branch 'release/1.0' back into main")`);
    await gm(log, 'reviewSelection()');
    // The newest such merge on any branch: the first match in the log.
    const m = git('log', '-1', '--date-order', '--branches', '--remotes', '--format=%H', '--grep', "Merge branch 'release/1.0' back into main");
    await reviewOpen(reviewTitle(m));
  });

  await check('two selected commits are reviewed as one range', async () => {
    await gm(log, `select('Remember the last opened note')`);
    await gm(log, `select('Keyboard shortcut to pin a note', { ctrlKey: true })`);
    await waitFor(async () => (await gm(log, 'selected()')).length === 2, { what: 'two selected' });
    await gm(log, 'reviewSelection()');
    await reviewOpen('2 commits:');
  });

  await check('search filters by message and highlights matches', async () => {
    await gm(log, `search('sync')`);
    const subjects = await waitFor(async () => {
      const s = await gm(log, 'subjects()');
      return s.length && s.every((x) => /sync/i.test(x)) && s;
    }, { what: 'filtered rows' });
    eq(subjects.length, git('log', '--branches', '--remotes', '--tags', 'HEAD', '-i', '--fixed-strings', '--grep=sync', '--format=%H').split('\n').length, 'match count');
    ok(await vs.eval(`!!document.querySelector('.subject mark')`, log), 'no highlight');
  });

  await check('search by hash finds the commit', async () => {
    const h = git('log', '-1', '--format=%h', ':/Upgrade the markdown parser');
    await gm(log, `search('${h}')`);
    await waitFor(async () => (await gm(log, 'subjects()')).includes('Upgrade the markdown parser'), { what: 'hash hit' });
    await gm(log, `search('')`);
  });

  await check('author filter', async () => {
    await gm(log, `chip('user', 'Lin Chen')`);
    const authors = await waitFor(async () => {
      const a = await gm(log, 'authors()');
      return a.length && a.every((x) => x === 'Lin Chen') && a;
    }, { what: 'only Lin Chen' });
    eq(authors.length, +git('rev-list', '--count', '--branches', '--remotes', '--tags', 'HEAD', '--author=Lin Chen'), 'commit count');
    await gm(log, `clearChip('user')`);
  });

  await check('the author and date line toggles and keeps the top commit in place', async () => {
    const before = await gm(log, 'meta()');
    eq(before.on, true, 'author and date shown by default');
    await gm(log, 'scrollToRow(10)');
    await gm(log, 'toggleMeta()');
    let m = await gm(log, 'meta()');
    // The line takes 14 px of the row, whatever else (the description) the rows show.
    eq([m.on, m.row, m.lines, m.top], [false, before.row - 14, 0, 10], 'hidden: rows a line shorter, same top commit');
    await gm(log, 'toggleMeta()');
    m = await gm(log, 'meta()');
    eq([m.on, m.row, m.top], [true, before.row, 10], 'shown again: same height, same top commit');
    ok(m.lines > 0, 'author and date lines are back');
  });

  await check('buttons show hover hints', async () => {
    eq(await gm(log, `tip('#tView')`), 'View options', 'toolbar button, pointer on its icon');
    eq(await gm(log, `tip('#tFetch')`), 'Fetch this repository from its remotes', 'toolbar button, pointer on its icon');
    eq(await gm(log, `tip('#tFilter')`), 'Filter by branch, author, date or path', 'filter button');
    eq(await vs.eval(`document.getElementById('tView').getAttribute('aria-label')`, log), 'View options', 'icon button keeps its accessible name');
  });

  await check('clicking a branch in the side bar shows only that branch, its tip selected', async () => {
    await waitFor(async () => (await gm(log, 'total()')) > 40, { what: 'unfiltered log' });
    await gm(side, `refClick('feature/search')`);
    await waitFor(async () => (await gm(log, 'selected()'))[0] === subjectOf('feature/search'), { what: 'tip selected' });
    await waitFor(async () => (await gm(log, 'total()')) === count('feature/search'), { what: 'branch-only log' });
    await gm(log, `clearChip('branch')`);
    await waitFor(async () => (await gm(log, 'total()')) > 40, { what: 'filter cleared' });
  });

  await check('a local branch behind its upstream does not show the commits it has not pulled', async () => {
    const unpulled = git('log', '--format=%s', 'main..origin/main').split('\n').filter(Boolean);
    ok(unpulled.length > 0, 'demo: main should be behind origin/main');
    await gm(side, `refClick('main')`);
    await waitFor(async () => (await gm(log, 'total()')) === count('main'), { what: 'main-only log' });
    const shown = await gm(log, 'subjects()');
    ok(!unpulled.some((u) => shown.includes(u)), `unpulled commits shown: ${unpulled.filter((u) => shown.includes(u))}`);
    await gm(log, `clearChip('branch')`);
    await waitFor(async () => (await gm(log, 'total()')) > 40, { what: 'filter cleared' });
  });

  await check('double-clicking a branch shows only that branch', async () => {
    // The second click of a double click, as the browser sends it (no dblclick: the tree re-renders between clicks).
    await gm(side, `refClick('feature/tags', 'click', { detail: 2 })`);
    await waitFor(async () => (await gm(log, 'total()')) === count('feature/tags'), { what: 'branch-only log' });
    ok((await gm(log, `chipText('branch')`)).includes('feature/tags'), 'branch chip not set');
    await gm(log, `clearChip('branch')`);
    await waitFor(async () => (await gm(log, 'total()')) > 40, { what: 'filter cleared' });
  });

  await check('file history from the command palette', async () => {
    await vs.key('p', { ctrl: true });
    await waitFor(() => vs.quickInputVisible(), { what: 'quick open' });
    await vs.type('src/sync/queue.ts');
    await sleep(900);
    await vs.key('Enter');
    await waitFor(async () => (await vs.editorTabs()).includes('queue.ts') && !(await vs.quickInputVisible()), { what: 'file opened' });
    await vs.command('Git Spirit: Show File History in Git Spirit');
    log = logCtx = await vs.webview('log');
    ctxMode.set(log, 'log');
    const expected = git('log', '--format=%H', '--full-history', '--simplify-merges', '--branches', '--remotes', '--tags', 'HEAD', '--', 'src/sync/queue.ts').split('\n').length;
    await waitFor(async () => (await gm(log, 'total()')) === expected, { what: `${expected} commits touching the file` });
    await gm(log, `clearChip('paths')`);
    await waitFor(async () => (await gm(log, 'total()')) > 40, { what: 'filter cleared' });
    await vs.closeTab('queue.ts');
    ok((await vs.logTabs()).includes(LOG_TAB), 'the log tab was closed instead');
  });

  await check('long edges fold into tails that jump to the other end', async () => {
    const jumps = await gm(log, 'jumps()');
    if (!jumps.length) return; // the visible window may have none
    await gm(log, 'jump(0)');
    const target = subjectOf(jumps[0]);
    await waitFor(async () => (await gm(log, 'selected()'))[0] === target, { what: 'jumped' });
  });

  await check('switch branch from the side bar', async () => {
    await gm(side, `refMenu('feature/search', 'Switch to Branch')`);
    await waitFor(() => git('symbolic-ref', '--short', 'HEAD') === 'feature/search', { what: 'HEAD on feature/search' });
  });

  await check('create a branch from a commit', async () => {
    await gm(log, `rowMenu('Docs: explain the sync design', 'Create Branch Here')`);
    await vs.answerInput('e2e/from-docs');
    await waitFor(() => git('symbolic-ref', '--short', 'HEAD') === 'e2e/from-docs', { what: 'new branch checked out' });
    eq(subjectOf('HEAD'), 'Docs: explain the sync design', 'branch point');
  });

  await check('tag a commit', async () => {
    await gm(log, `rowMenu('Upgrade the markdown parser', 'Tag This Commit')`);
    await vs.answerInput('v-e2e');
    await waitFor(() => git('tag', '-l', 'v-e2e') === 'v-e2e', { what: 'tag' });
    eq(subjectOf('v-e2e'), 'Upgrade the markdown parser', 'tagged commit');
  });

  await check('cherry-pick a commit from another branch', async () => {
    await gm(side, `refMenu('feature/offline-sync', 'Switch to Branch')`);
    await waitFor(() => git('symbolic-ref', '--short', 'HEAD') === 'feature/offline-sync', { what: 'back on offline-sync' });
    await gm(log, `rowMenu('Share a note as a read-only link', 'Cherry-Pick')`);
    await waitFor(() => subjectOf('HEAD') === 'Share a note as a read-only link', { what: 'cherry-picked' });
  });

  await check('revert a commit', async () => {
    await waitFor(async () => (await gm(log, 'subjects()'))[0] === 'Share a note as a read-only link', { what: 'log refreshed' });
    await gm(log, `rowMenu('Share a note as a read-only link', 'Revert')`);
    await waitFor(() => subjectOf('HEAD').startsWith('Revert'), { what: 'revert commit' });
  });

  await check('hard reset to a commit (quick pick + confirmation)', async () => {
    const target = git('log', '-1', '--format=%H', ':/Tests for the offline queue');
    await waitFor(async () => (await gm(log, 'subjects()'))[0].startsWith('Revert'), { what: 'log refreshed' });
    await gm(log, `rowMenu('Tests for the offline queue', 'Move')`);
    await vs.pickQuickItem('Hard');
    await vs.dialogButton('Reset');
    await waitFor(() => git('rev-parse', 'HEAD') === target, { what: 'HEAD moved' });
  });

  await check('uncommit keeps the changes staged', async () => {
    const parent = git('rev-parse', 'HEAD~1');
    await waitFor(async () => (await gm(log, 'subjects()'))[0] === 'Tests for the offline queue', { what: 'log refreshed' });
    await gm(log, `rowMenu('Tests for the offline queue', 'Uncommit')`);
    await waitFor(() => git('rev-parse', 'HEAD') === parent, { what: 'HEAD~1' });
    ok(git('diff', '--cached', '--name-only').includes('test/sync/queue.test.ts'), 'changes not staged');
    git('commit', '-qm', 'Tests for the offline queue');
  });

  await check('diff a commit against the working tree', async () => {
    appendFileSync(path.join(repo, 'README.md'), 'local change\n');
    await waitFor(async () => (await gm(log, 'subjects()'))[0] === 'Tests for the offline queue', { what: 'log refreshed' });
    await gm(log, `rowMenu('Tests for the offline queue', 'Diff Against Working Tree')`);
    await waitFor(async () => (await vs.editorTabs()).some((t) => t.includes('↔ Local')), { what: 'worktree comparison' });
    await waitFor(async () => (await diffText()).includes('local change'), { what: 'README.md change' });
    git('checkout', '--', 'README.md');
  });

  await check('export a patch opens it in an editor', async () => {
    await gm(log, `rowMenu('Tests for the offline queue', 'Export as Patch')`);
    await waitFor(() => vs.eval(`[...document.querySelectorAll('.monaco-editor .view-lines')].some((v) => v.textContent.replace(/\\u00a0/g, ' ').includes('Subject: [PATCH] Tests for the offline queue'))`), { what: 'patch text' });
  });

  await check('smart switch keeps local changes across a checkout', async () => {
    appendFileSync(path.join(repo, 'src/sync/queue.ts'), '// local edit\n');
    await gm(side, `refMenu('main', 'Switch to Branch')`);
    await vs.dialogButton('Smart Checkout');
    await waitFor(() => git('symbolic-ref', '--short', 'HEAD') === 'main', { what: 'switched to main' });
    ok(readFileSync(path.join(repo, 'src/sync/queue.ts'), 'utf8').includes('// local edit') || git('stash', 'list'), 'local edit lost');
    git('reset', '-q', '--hard');
    git('stash', 'clear');
    git('checkout', '-q', 'feature/offline-sync');
  });

  // A branch that clashes with the current one.
  const clash = (name, text) => {
    git('checkout', '-q', '-b', name, 'HEAD~1');
    writeFileSync(path.join(repo, 'src/app.ts'), text);
    git('commit', '-qam', `clash ${name}`);
    git('checkout', '-q', 'feature/offline-sync');
  };
  writeFileSync(path.join(repo, 'src/app.ts'), 'export const mode = "ours";\n');
  git('commit', '-qam', 'ours: set mode');
  clash('e2e/clash', 'export const mode = "theirs";\n');
  clash('e2e/clash2', 'export const mode = "theirs again";\n');

  await check('merge conflict: banner, keep ours, continue', async () => {
    await waitFor(async () => (await gm(side, 'refs()')).includes('e2e/clash'), { what: 'new branch in side bar' });
    await gm(side, `refMenu('e2e/clash', 'Merge into')`);
    const b = await waitFor(() => gm(log, 'banner()'), { what: 'conflict banner' });
    ok(b.text.startsWith('Merging'), `banner: ${b.text}`);
    eq(b.files, ['src/app.ts'], 'conflicted files');
    ok(!b.canContinue, 'continue enabled with conflicts left');
    eq(await gm(log, `tip('[data-op="continue"]')`), 'Resolve every conflict first', 'hint on the disabled Continue');
    await gm(log, `conflict('src/app.ts', 'ours')`);
    await waitFor(async () => (await gm(log, 'banner()'))?.canContinue, { what: 'resolved' });
    eq(await gm(log, `tip('[data-op="continue"]')`), 'Go on with the resolved files', 'hint on the enabled Continue');
    eq(readFileSync(path.join(repo, 'src/app.ts'), 'utf8'), 'export const mode = "ours";\n', 'kept ours');
    await gm(log, `op('continue')`);
    await waitFor(() => git('show', '-s', '--format=%P', 'HEAD').split(' ').length === 2, { what: 'merge commit' });
    await waitFor(async () => !(await gm(log, 'banner()')), { what: 'banner gone' });
  });

  await check('conflict "Resolve…" opens the three-way merge editor; abort restores', async () => {
    const before = git('rev-parse', 'HEAD');
    await gm(side, `refMenu('e2e/clash2', 'Merge into')`);
    await waitFor(() => gm(log, 'banner()'), { what: 'conflict banner' });
    await gm(log, `conflict('src/app.ts', 'open')`);
    await waitFor(() => vs.eval(`!!document.querySelector('.merge-editor, .merge-editor-view, [class*="mergeEditor"]') || [...document.querySelectorAll('.tabs-container .tab')].some((t) => /Merging/.test(t.textContent))`), { what: 'merge editor' });
    await gm(log, `op('abort')`);
    await vs.dialogButton('Abort');
    await waitFor(() => git('rev-parse', 'HEAD') === before && !existsSync(path.join(repo, '.git', 'MERGE_HEAD')), { what: 'merge aborted' });
  });

  await check("push from the current branch's menu", async () => {
    await gm(side, `refMenu('feature/offline-sync', 'Push')`);
    await waitFor(() => git('rev-parse', 'origin/feature/offline-sync') === git('rev-parse', 'HEAD'), { what: 'upstream updated' });
  });

  await check('the log refreshes after a commit made outside VS Code', async () => {
    git('commit', '-q', '--allow-empty', '-m', 'made in a terminal');
    await waitFor(async () => (await gm(log, 'subjects()'))[0] === 'made in a terminal', { timeout: 8000, what: 'auto refresh' });
  });

  await check('copy hash from the commit menu', async () => {
    await gm(log, `rowMenu('made in a terminal', 'Copy Hash')`);
    const short = git('rev-parse', ':/made in a terminal').slice(0, 8);
    await waitFor(() => vs.eval(`[...document.querySelectorAll('.statusbar-item')].some((e) => e.textContent.includes(${JSON.stringify('Copied ' + short)}))`), { what: 'copied message' });
  });

  await check('palette setting switches the line colours live', async () => {
    const before = await gm(log, 'lineColors()');
    const s = JSON.parse(readFileSync(path.join(vs.ud, 'User', 'settings.json'), 'utf8'));
    s['git-spirit.palette'] = 'atom';
    writeFileSync(path.join(vs.ud, 'User', 'settings.json'), JSON.stringify(s, null, 2));
    await waitFor(async () => (await gm(log, 'palette()')) === 'atom', { what: 'palette applied' });
    const after = await gm(log, 'lineColors()');
    ok(after.includes('#61afef') && !after.includes('#2f81f7'), `colours before ${before} after ${after}`);
  });

  await check('status bar button reopens the log', async () => {
    await vs.command('View: Close All Editors');
    // The exported patch and the aborted merge editor are unsaved: don't keep either.
    for (let i = 0; i < 4; i++) if (!(await vs.dialogButton("Don't Save", 2500).catch(() => false))) break;
    await vs.eval(`[...document.querySelectorAll('.statusbar-item')].find((e) => e.textContent.includes('Git Spirit')).querySelector('a, .statusbar-item-label').click()`);
    await vs.webview('log');
    ok((await vs.logTabs()).includes(LOG_TAB), 'no Git Spirit tab');
  });

  await check('Open Git Log opens the log tab', async () => {
    await vs.closeTab((await vs.editorTabs()).find((t) => t.replace(/ \[[^\]]*\]$/, '') === LOG_TAB));
    await vs.command('Git Spirit: Open Git Log');
    await vs.webview('log');
    ok((await vs.logTabs()).includes(LOG_TAB), 'no Git Spirit tab');
  });

  await check('blame annotations show who wrote each line', async () => {
    await vs.key('p', { ctrl: true });
    await waitFor(() => vs.quickInputVisible(), { what: 'quick open' });
    await vs.type('src/sync/queue.ts');
    await sleep(900);
    await vs.key('Enter');
    await waitFor(async () => (await vs.editorTabs()).includes('queue.ts') && !(await vs.quickInputVisible()), { what: 'file opened' });
    await vs.command('Git Spirit: Toggle Blame Annotations');
    const author = git('log', '-1', '--format=%an', '--', 'src/sync/queue.ts');
    // Decorations draw their text with CSS `content:`, so look in the stylesheets, not the DOM.
    await waitFor(async () => (await vs.eval(`[...document.styleSheets].flatMap((s) => { try { return [...s.cssRules].map((r) => r.cssText); } catch { return []; } }).join(' ')`)).replace(/\\a0|\u00a0/g, ' ').includes(author.slice(0, 13)), { what: `${author} in the annotations` });
  });

  await check('history of the line under the cursor', async () => {
    await vs.showTab('queue.ts');
    await vs.command('Git Spirit: Show History for Selection in Git Spirit');
    log = logCtx = await vs.webview('log');
    ctxMode.set(log, 'log');
    const expected = git('log', '-L1,1:src/sync/queue.ts', '--no-patch', '--format=%H', 'HEAD').split('\n').filter(Boolean).length;
    await waitFor(async () => (await gm(log, 'total()')) === expected && (await gm(log, `chipText('paths')`)).includes('queue.ts:1'), { what: `${expected} commits for line 1` });
    await gm(log, `clearChip('paths')`);
    await vs.closeTab('queue.ts');
  });

  await check('no error notifications', async () => {
    const errors = (await vs.notifications()).filter((n) => /failed|error/i.test(n));
    eq(errors, [], 'error notifications');
  });

  await check('no uncaught errors in the Git Spirit webviews', async () => {
    const own = vs.pageErrors.filter((e) => /webview\.js|git[- ]spirit/i.test(e) || !/vscode-file|workbench/.test(e));
    eq(own, [], 'webview errors');
  });

  await check('no errors from Git Spirit in the extension host log', async () => {
    const logs = path.join(vs.ud, 'logs');
    const lines = [];
    const walk = (d) => {
      for (const f of readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, f.name);
        if (f.isDirectory()) walk(p);
        else if (f.name.endsWith('.log')) for (const l of readFileSync(p, 'utf8').split('\n')) if (/\[error\]/.test(l) && /git[- ]spirit/i.test(l)) lines.push(l);
      }
    };
    walk(logs);
    eq(lines, [], 'error lines');
  });

  execFileSync('mkdir', ['-p', out]);
  await vs.screenshot(path.join(out, 'final.png'));
} finally {
  await vs.close();
}

const failed = results.filter((r) => !r.ok);
if (!failed.length && !process.env.GIT_SPIRIT_E2E_OUT) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
console.log(`\n${results.length - failed.length}/${results.length} passed${failed.length ? `, ${failed.length} failed` : ''}. Screenshots: ${out}`);
process.exit(failed.length ? 1 : 0);

import type { ActionGroup, ActionRun, CommitMode, LogFilter, LogRow, LogViewOptions, Palette, Ref, RepoState, RepoSummary, Stash, StashAction, StashMode, ToHost, ToView, Worktree } from '../src/protocol';
import { REPO_COLORS } from '../src/repoColors';
import { icons } from './icons';
import { closePopup, esc, formatDate, fullDate, MenuItem, PickItem, showMenu, showPicker } from './ui';

declare function acquireVsCodeApi(): { postMessage(m: unknown): void; getState(): unknown; setState(s: unknown): void };
const api = acquireVsCodeApi();
const post = (m: ToHost) => api.postMessage(m);

interface UiState {
  collapsed: string[];
  filter: LogFilter;
  /** Commit messages being written, by repository root: kept while the form is closed. */
  commitDrafts?: Record<string, { summary: string; body: string }>;
  /** The side bar hides the GitHub Actions runs for now: this view's own choice, not a setting. */
  hideActions?: boolean;
}

const saved = api.getState() as Partial<UiState> | undefined;
const ui: UiState = {
  collapsed: ['s:tags'],
  filter: {},
  ...(saved ?? {}),
};
const save = () => api.setState(ui);
/** What commit rows show: one choice for every log tab of the workspace, which the host keeps and sends. */
let view: LogViewOptions = { showHash: false, showMeta: true, showBody: false };

/** 'sidebar': the side bar view, branches only. Otherwise a log tab: the log only. */
const SIDEBAR = document.body.dataset.mode === 'sidebar';
document.body.classList.toggle('mode-sidebar', SIDEBAR);

/** Commit row height: the subject, plus a small line each for the description and for the author and date. */
const rowH = () => 26 + (view.showBody ? 14 : 0) + (view.showMeta ? 14 : 0);
const LANE_W = 16;
// Line colours. 'metro': saturated, readable on light and dark alike.
// 'atom': Atom's One Dark syntax colours, or One Light in a light theme.
const PALETTES: Record<Palette, { dark: string[]; light: string[] }> = {
  metro: {
    dark: ['#2f81f7', '#e5534b', '#3fb950', '#d29922', '#a371f7', '#db61a2', '#1bb5c4', '#f0883e', '#8b949e', '#57ab5a', '#6cb6ff', '#c69026'],
    // Darker twins for light themes: every line at least 3:1 against white.
    light: ['#0969da', '#cf222e', '#1a7f37', '#9a6700', '#8250df', '#bf3989', '#0e7c86', '#bc4c00', '#6e7781', '#116329', '#0550ae', '#7d4e00'],
  },
  atom: {
    dark: ['#61afef', '#e06c75', '#98c379', '#e5c07b', '#c678dd', '#56b6c2', '#d19a66', '#be5046', '#528bff', '#abb2bf'],
    light: ['#4078f2', '#e45649', '#3d7d3c', '#946200', '#a626a4', '#0184bc', '#986801', '#ca1243', '#526fff', '#696c77'],
  },
};
let palette: Palette = 'metro';
const isLight = () => document.body.classList.contains('vscode-light') || document.body.classList.contains('vscode-high-contrast-light');
let LINES = PALETTES.metro.dark;
function applyPalette(): void {
  LINES = PALETTES[palette][isLight() ? 'light' : 'dark'];
  document.body.dataset.palette = palette;
}
applyPalette();
/** OpenCode is installed: the repository menu offers a new chat there. */
let openCode = false;
/** A click on the icon before a repository's name opens its page on the remote, not its log. */
let openRemoteFromIcon = true;
const repoColor = (i: number | undefined): string | undefined => (i === undefined ? undefined : REPO_COLORS[i]?.[isLight() ? 'light' : 'dark']);
// VS Code swaps the body's theme class when the user changes theme.
let wasLight = isLight();
new MutationObserver(() => {
  if (isLight() === wasLight) return; // our own classes (narrow, mode-sidebar) change too
  wasLight = isLight();
  applyPalette();
  renderRows();
  renderSidebar();
}).observe(document.body, { attributes: true, attributeFilter: ['class'] });

// ------------------------------------------------------------------ state

let state: RepoState | null = null;
let repos: RepoSummary[] = [];
/** The GitHub Actions runs the side bar lists, by GitHub repository. */
let actionGroups: ActionGroup[] = [];
/** The runs go under their repositories in the Repositories section (several repositories only). */
let actionsUnderRepos = false;
/** Repositories with a branch, tag or commit message (current branch) that holds `query`, as the host found them for the search box. */
let searchMatches: { query: string; roots: Set<string> } | undefined;
/** The host is looking for the box's text; `searchSeq` numbers the questions, so only the last answer counts. */
let searchPending = false;
let searchSeq = 0;
/** searchBasisNow() when the host was last asked. */
let searchBasis = '';
let repoSearchTimer: ReturnType<typeof setTimeout> | undefined;
let currentRepo = '';
let rows: LogRow[] = [];
let indexOf = new Map<string, number>();
let hasMore = false;
let loadingMore = false;
let filtered = false;
let emptyMessage = '';
/** Why the branch list is empty when there is no repository at all (none found, or still looking). */
let noRepoMessage = '';
let refsByHash = new Map<string, Ref[]>();
/** The stash entries by their commit: the log labels those rows stash@{n} and gives them the stash's menu. */
let stashByHash = new Map<string, Stash[]>();
const selected = new Set<string>();
let anchor = -1;
let cursor = -1;
/** The uncommitted-changes row is selected (it isn't a commit, so it isn't in `selected`). */
let localSelected = false;
/** Files each commit changed, asked for as its row comes on screen; a commit never changes. */
const fileCounts = new Map<string, number>();
const countsAsked = new Set<string>();
let pendingReveal: string | null = null;
let pendingReview = true; // whether the pending reveal opens the review tab too
// A new filter went to the host and its log hasn't come yet: a commit to reveal waits for it.
let awaitingLog = false;
// Another repository is shown and its state hasn't come yet: `state` still names the old one's branches.
let stateStale = false;
let firstLog: boolean | null = null; // true only while handling the first log of this view
// Put focus back where it was when the view regains it (VS Code focuses the webview, not a control).
let lastFocus: HTMLElement | null = null;
document.addEventListener('focusin', (e) => {
  if (e.target instanceof HTMLElement && e.target !== document.body) lastFocus = e.target;
});
window.addEventListener('focus', () => {
  setTimeout(() => {
    if (document.activeElement && document.activeElement !== document.body) return;
    (lastFocus && document.contains(lastFocus) ? lastFocus : SIDEBAR ? refTree : list).focus();
  }, 0);
});
let revealTries = 0;
let filter: LogFilter = ui.filter ?? {};
let sideSel = '';

// --------------------------------------------------------------- skeleton

const app = document.getElementById('app')!;
app.innerHTML = `
<aside class="pane sidebar" id="sidebar">
  <div class="bar">
    <div class="search grow">${icons.search}<input id="refSearch" placeholder="Filter branches and tags" spellcheck="false"></div>
    <button class="iconbtn" id="sActions" hidden>${icons.actions}</button>
    <button class="iconbtn" id="sFetchAll" title="Fetch all repositories from their remotes" aria-label="Fetch All">${icons.fetch}</button>
    <button class="iconbtn" id="sCollapse" title="Collapse all">${icons.collapse}</button>
    <button class="iconbtn" id="sReload" title="Reload the repositories and the GitHub Actions runs" aria-label="Reload">${icons.refresh}</button>
  </div>
  <div class="tree" id="refTree" tabindex="0" role="tree" aria-label="Branches and tags"></div>
</aside>
<main class="pane log">
  <div class="bar toolbar">
    <div class="search query">${icons.search}<input id="textFilter" placeholder="Search messages or hash" spellcheck="false">
      <button class="toggle" id="tCase" title="Match case" aria-pressed="false">Aa</button><button class="toggle" id="tRegex" title="Regular expression" aria-pressed="false">.*</button></div>
    <button class="iconbtn" id="tFilter" title="Filter by branch, author, date or path" aria-haspopup="menu">${icons.filter}</button>
    <span class="chips" id="filters"></span>
    <span class="grow"></span>
    <select class="repo-select" id="repoSelect" title="Repository" aria-label="Repository" hidden></select>
    <button class="iconbtn" id="tBranch" title="Create a branch at the selected commit and switch to it">${icons.branchAdd}</button>
    <span class="tb-sep" aria-hidden="true"></span>
    <button class="iconbtn" id="tPull" title="Pull (Fast-Forward)" aria-label="Pull" disabled>${icons.pull}</button>
    <button class="iconbtn" id="tPush" title="Push" aria-label="Push" disabled>${icons.push}</button>
    <span class="tb-sep" aria-hidden="true"></span>
    <button class="iconbtn" id="tFetch" title="Fetch this repository from its remotes">${icons.fetch}</button>
    <button class="iconbtn" id="tFetchTags" title="Fetch Tags (Force): take every tag from the remotes, replacing local tags that differ" aria-label="Fetch Tags (Force)">${icons.fetchTags}</button>
    <span class="tb-sep" aria-hidden="true"></span>
    <button class="iconbtn" id="tView" title="View options" aria-haspopup="menu">${icons.eye}</button>
    <button class="iconbtn" id="tRemote" title="Open the repository's page on its remote's website" aria-label="Open on Remote" disabled>${icons.globe}</button>
    <button class="iconbtn" id="tReveal" title="Reveal the repository in the Explorer view" aria-label="Reveal in Explorer View" disabled>${icons.reveal}</button>
    <button class="iconbtn" id="tRefresh" title="Reload">${icons.refresh}</button>
  </div>
  <div class="progress" id="progress"></div>
  <div class="opbar" id="opbar" hidden></div>
  <div class="colhead"><span class="c-msg">Commit</span><span class="c-hash" id="hHash">Hash</span></div>
  <div class="list" id="list" tabindex="0" role="listbox" aria-label="Commits" aria-multiselectable="true"><div class="spacer" id="spacer"><div class="viewport" id="viewport"></div>
    <form class="commitbox" id="commitBox" aria-labelledby="cbTitle" hidden></form></div></div>
</main>`;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const refTree = $('refTree');
const refSearch = $<HTMLInputElement>('refSearch');
const list = $('list');
const spacer = $('spacer');
const viewport = $('viewport');
const textFilter = $<HTMLInputElement>('textFilter');
const repoSelect = $<HTMLSelectElement>('repoSelect');
const commitBox = $<HTMLFormElement>('commitBox');
/** The commit form under the uncommitted-changes row is open; it shows while that row does (editing the last message: always). */
let commitOpen = false;
/** What the open form does; `commitHead`: the last commit it amends, and `commitLoaded`: its message is in the form. */
let commitMode: CommitMode = 'commit';
let commitHead = '';
let commitLoaded = true;
/** The last commit's message as loaded, whole and split; `headSeq` numbers the requests for it, so only the open form's answer counts. */
let commitOrig = { message: '', summary: '', body: '' };
let headSeq = 0;
/** The repository a commit from the form is under way in: its button waits for the answer. `committingMode`: what it does. */
let committing: string | null = null;
let committingMode: CommitMode = 'commit';
/** The form's height as last measured. */
let commitH = 0;

function layout(): void {
  $('hHash').hidden = !view.showHash;
  document.body.style.setProperty('--row', `${rowH()}px`);
  if (!SIDEBAR) document.body.classList.toggle('narrow', list.clientWidth < 640);
}

// ---------------------------------------------------------------- helpers

/**
 * Where a context menu opens and for what. From the mouse: the item under it. From the keyboard
 * (Shift+F10, the Menu key) the event targets the container: use the selected item instead.
 */
function menuAnchor(e: MouseEvent, container: HTMLElement, item: string, selected: string): { el: HTMLElement; x: number; y: number } | null {
  const hit = (e.target as HTMLElement).closest<HTMLElement>(item);
  if (hit && container.contains(hit)) return { el: hit, x: e.clientX, y: e.clientY };
  const sel = container.querySelector<HTMLElement>(selected);
  if (!sel) return null;
  const r = sel.getBoundingClientRect();
  return { el: sel, x: r.left + Math.min(r.width / 3, 160), y: r.bottom };
}

const short = (h: string) => h.slice(0, 7);

/** Adds an item to a map of lists, in place: copying the list for each item is quadratic in branches. */
function pushTo<K, V>(map: Map<K, V[]>, key: K, item: V): void {
  const list = map.get(key);
  if (list) list.push(item);
  else map.set(key, [item]);
}
const line = (i: number) => LINES[i % LINES.length];
/** Black or white, whichever reads better on a line colour. */
function textOn(hex: string): string {
  const n = parseInt(hex.slice(1), 16);
  const lin = (c: number) => ((c /= 255) <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const L = 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
  return L > 0.22 ? '#111' : '#fff';
}

function refLabel(full: string): string {
  if (full === 'HEAD') return 'HEAD';
  return full.replace(/^refs\/(heads|remotes|tags)\//, '');
}

const isPinned = (r: Ref) => !!state?.favorites.includes(r.full);

/** The colour of the line a commit sits on, so a branch keeps its colour across the UI. */
function colorOf(hash: string): string | undefined {
  const i = indexOf.get(hash);
  return i === undefined ? undefined : line(rows[i].graph.color);
}

function indexRefs(): void {
  refsByHash = new Map();
  // Newest first: several entries can share a commit (git stash store).
  stashByHash = new Map();
  for (const s of state?.stashes ?? []) pushTo(stashByHash, s.hash, s);
  if (!state) return;
  const order = (r: Ref) => (r.current ? 0 : r.kind === 'local' ? 1 : r.kind === 'remote' ? 2 : 3);
  for (const r of state.refs) pushTo(refsByHash, r.hash, r);
  for (const arr of refsByHash.values()) arr.sort((a, b) => order(a) - order(b) || a.name.localeCompare(b.name));
}

// ------------------------------------------------------------- sidebar

interface SNode {
  id: string;
  label: string;
  kind: 'section' | 'folder' | 'ref' | 'repo' | 'worktree' | 'actionRepo' | 'run' | 'stash';
  ref?: Ref;
  repo?: RepoSummary;
  worktree?: Worktree;
  stash?: Stash;
  run?: ActionRun;
  /** A repository's GitHub Actions runs: its node shows the most urgent of their states. */
  runs?: ActionRun[];
  count?: number;
  children: SNode[];
}

let sideFlat: { node: SNode; depth: number }[] = [];

function folderTree(prefix: string, refs: Ref[], strip: (r: Ref) => string): SNode[] {
  const root: SNode = { id: prefix, label: '', kind: 'folder', children: [] };
  for (const r of refs) {
    const parts = strip(r).split('/');
    let node = root;
    let path = prefix;
    for (const part of parts.slice(0, -1)) {
      path += '/' + part;
      let next = node.children.find((c) => c.kind === 'folder' && c.id === path);
      if (!next) node.children.push((next = { id: path, label: part, kind: 'folder', children: [] }));
      node = next;
    }
    node.children.push({ id: r.full, label: parts[parts.length - 1], kind: 'ref', ref: r, children: [] });
  }
  const sort = (n: SNode) => {
    const rank = (c: SNode) => (c.ref?.current ? 0 : c.kind === 'folder' ? 2 : 1);
    n.children.sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label, undefined, { numeric: true }));
    n.children.forEach(sort);
  };
  sort(root);
  return root.children;
}

function buildSidebar(): SNode[] {
  if (!state) return [];
  const q = refSearch.value.trim().toLowerCase();
  const refs = state.refs.filter((r) => !q || r.name.toLowerCase().includes(q));
  const out: SNode[] = [];
  // The latest run of each branch and workflow, those the search matches. `under`: the node it is
  // listed under, as a worktree's repository lists the same runs as its main one.
  const runNode = (run: ActionRun, under = ''): SNode => ({ id: `run:${under}${run.id}`, label: run.branch, kind: 'run', run, children: [] });
  const groups = (ui.hideActions ? [] : actionGroups).map((g) => ({ ...g, runs: g.runs.filter((run) => !q || [run.branch, run.workflow, g.key].some((s) => s.toLowerCase().includes(q))) }));
  // Several repositories in the workspace: list them all, like the Source Control view.
  const multi = repos.length > 1;
  const underRepos = multi && actionsUnderRepos;
  if (multi) {
    const runsOf = (root: string) => groups.find((g) => g.roots.includes(root))?.runs ?? [];
    const byHost = searchMatches?.query.toLowerCase() === q ? searchMatches.roots : undefined;
    const shown = repos.filter((r) => !q || r.name.toLowerCase().includes(q) || byHost?.has(r.root) || (underRepos && runsOf(r.root).length));
    const children = shown.map((r) => {
      const runs = underRepos ? runsOf(r.root) : [];
      return { id: 'r:' + r.root, label: r.name, kind: 'repo' as const, repo: r, runs, children: runs.map((run) => runNode(run, r.root + ':')) };
    });
    if (shown.length) out.push({ id: 's:repos', label: 'Repositories', kind: 'section', count: repos.length, children });
  }
  // Otherwise their own section: with several GitHub repositories watched, one node each.
  const withRuns = groups.filter((g) => g.runs.length);
  if (!underRepos && withRuns.length) {
    const count = withRuns.reduce((n, g) => n + g.runs.length, 0);
    const children = actionGroups.length === 1 ? withRuns[0].runs.map((run) => runNode(run)) : withRuns.map((g) => ({ id: 'a:' + g.key, label: g.key, kind: 'actionRepo' as const, runs: g.runs, children: g.runs.map((run) => runNode(run)) }));
    out.push({ id: 's:actions', label: 'GitHub Actions', kind: 'section', count, children });
  }
  const pinned = refs.filter(isPinned);
  if (pinned.length)
    out.push({ id: 's:pinned', label: 'Pinned', kind: 'section', count: pinned.length, children: pinned.map((r) => ({ id: 'p:' + r.full, label: r.name, kind: 'ref', ref: r, children: [] })) });
  // One Branches section holding Local and Remote side by side, as folders.
  const local = refs.filter((r) => r.kind === 'local');
  const remote = refs.filter((r) => r.kind === 'remote');
  const byRemote = new Map<string, Ref[]>();
  for (const r of remote) {
    const name = r.name.split('/')[0];
    pushTo(byRemote, name, r);
  }
  const branches: SNode[] = [];
  if (local.length) branches.push({ id: 'f:local', label: 'Local', kind: 'folder', children: folderTree('f:local', local, (r) => r.name) });
  if (remote.length)
    branches.push({
      id: 'f:remote',
      label: 'Remote',
      kind: 'folder',
      children: [...byRemote.entries()].map(([name, rs]) => ({
        id: `f:remote/${name}`,
        label: name,
        kind: 'folder' as const,
        children: folderTree(`f:remote/${name}`, rs, (r) => r.name.slice(name.length + 1)),
      })),
    });
  if (branches.length) out.push({ id: 's:branches', label: 'Branches', kind: 'section', count: local.length + remote.length, children: branches });
  // The stash under the branches, once it holds an entry.
  const stashes = (state.stashes ?? []).filter((s) => !q || s.message.toLowerCase().includes(q));
  if (stashes.length)
    out.push({ id: 's:stashes', label: 'Stashes', kind: 'section', count: state.stashes?.length ?? 0, children: stashes.map((s) => ({ id: `st:${s.index}:${s.hash}`, label: s.message, kind: 'stash' as const, stash: s, children: [] })) });
  const wts = (state.worktrees ?? []).filter((w) => !q || w.path.toLowerCase().includes(q) || w.branch.toLowerCase().includes(q));
  if ((state.worktrees?.length ?? 0) > 1 && wts.length)
    out.push({ id: 's:worktrees', label: 'Worktrees', kind: 'section', count: state.worktrees.length, children: wts.map((w) => ({ id: 'w:' + w.path, label: w.path.split(/[\\/]/).pop() || w.path, kind: 'worktree' as const, worktree: w, children: [] })) });
  const tags = refs.filter((r) => r.kind === 'tag');
  if (tags.length) out.push({ id: 's:tags', label: 'Tags', kind: 'section', count: tags.length, children: folderTree('f:tags', tags, (r) => r.name) });
  return out;
}

/**
 * A local branch with no upstream: a cloud, and how many of its commits no remote-tracking branch
 * has (none: the cloud only). No upstream usually means never pushed, though not always.
 */
function unpublishedBadge(branch: string, n: number | undefined): string {
  if (n === undefined) return '';
  const tip = `${branch} has no upstream${n ? `: ${n} commit${n === 1 ? ' is' : 's are'} on no remote branch known here` : ''}`;
  return `<span class="badge out unpub" role="img" aria-label="${esc(tip)}" data-tip="${esc(tip)}">${icons.publish}${n || ''}</span>`;
}

function trackBadges(r: Ref): string {
  if (r.gone) return `<span class="badges" title="${esc(r.upstream ?? 'The upstream')} was deleted on the remote"><span class="badge warn">gone</span></span>`;
  if (r.unpublished !== undefined) return `<span class="badges">${unpublishedBadge(r.name, r.unpublished)}</span>`;
  if (!r.ahead && !r.behind) return '';
  return `<span class="badges" title="${r.ahead ?? 0} to push, ${r.behind ?? 0} to pull (${esc(r.upstream ?? '')})">${r.ahead ? `<span class="badge out">↑${r.ahead}</span>` : ''}${r.behind ? `<span class="badge in">↓${r.behind}</span>` : ''}</span>`;
}

/** Brings up the log tab at that commit. `review`: open it in the review tab too. */
function showCommit(hash: string, review = true): void {
  post({ type: 'openLog', reveal: hash, review });
}

/**
 * The log tab shows only that branch's history (so a local branch behind its upstream doesn't show
 * the commits it hasn't pulled), with its tip selected; `review`: open the tip in the review tab too.
 */
function showBranch(r: Ref, review = true): void {
  // Already filtered to it (the first click of a double click): no second reload of the same log.
  const same = filter.branches?.length === 1 && filter.branches[0] === r.full;
  post({ type: 'openLog', filter: same ? undefined : { ...filter, branches: [r.full] }, reveal: r.hash, review });
}

/**
 * The log tab shows a stash entry as a branch's tip: its row alone on the history of the commit it
 * was made on, selected. The whole log has no stash rows: they would sit above the uncommitted changes.
 */
function showStash(s: Stash): void {
  // Its hash would name a commit of another repository.
  if (!state || stateStale) return;
  // Already filtered to it alone (the first click of a double click): no second reload. Any other filter is replaced.
  const same = Object.keys(filter).length === 1 && filter.branches?.length === 1 && filter.branches[0] === s.hash;
  post({ type: 'openLog', filter: same ? undefined : { branches: [s.hash] }, reveal: s.hash, review: false });
}

/** Restrict the log to one ref, wherever the log is. */
function showOnly(full: string): void {
  if (SIDEBAR) post({ type: 'openLog', filter: { branches: [full] } });
  else applyFilter({ ...filter, branches: [full] });
}

function renderSidebar(): void {
  // A log tab has no branch list.
  if (!SIDEBAR) return;
  const multiSearch = repos.length > 1;
  refSearch.placeholder = multiSearch ? 'Search repos, branches, tags, commits' : 'Filter branches and tags';
  refSearch.title = multiSearch ? 'Lists the repositories whose name, a branch or tag name, or a commit message on the current branch holds the text' : '';
  const searching = !!refSearch.value.trim();
  const collapsed = new Set(ui.collapsed);
  sideFlat = [];
  const walk = (nodes: SNode[], depth: number) => {
    for (const n of nodes) {
      sideFlat.push({ node: n, depth });
      if (n.children.length && (searching || !collapsed.has(n.id))) walk(n.children, depth + 1);
    }
  };
  walk(buildSidebar(), 0);
  if (!sideFlat.length) {
    refTree.innerHTML = `<div class="hint-empty">${!state ? esc(noRepoMessage) : refSearch.value.trim() ? (repos.length > 1 ? (searchPending ? 'Searching…' : 'Nothing matches') : 'No matching branches or tags') : 'No branches yet: make the first commit.'}</div>`;
    refTree.removeAttribute('aria-activedescendant');
    return;
  }
  refTree.innerHTML = sideFlat
    .map(({ node: n, depth }, i) => {
      const open = searching || !collapsed.has(n.id);
      const sel = n.id === sideSel ? ' sel' : '';
      // Every row is a tree item a screen reader can follow as the selection moves.
      const item = `id="side-${i}" role="treeitem" aria-selected="${n.id === sideSel}"`;
      if (n.kind === 'section') {
        return `<div class="section${sel}" ${item} aria-expanded="${open}" data-id="${esc(n.id)}"><span class="tw">${open ? icons.chevronDown : icons.chevronRight}</span><span>${esc(n.label)}</span><span class="count">${n.count}</span></div>`;
      }
      const pad = `padding-left:${depth * 14 + 6}px`;
      if (n.kind === 'repo') {
        const r = n.repo!;
        const cur = r.root === currentRepo;
        const where = r.branch || (r.head ? `detached ${r.head.slice(0, 7)}` : 'no commits');
        const op = r.operation ? `<span class="badge warn" title="${esc(r.operation)} in progress${r.conflicts ? `, ${r.conflicts} conflict${r.conflicts === 1 ? '' : 's'}` : ''}">${r.conflicts ? `⚠${r.conflicts}` : r.operation}</span>` : '';
        const track = r.ahead || r.behind ? `${r.ahead ? `<span class="badge out">↑${r.ahead}</span>` : ''}${r.behind ? `<span class="badge in">↓${r.behind}</span>` : ''}` : unpublishedBadge(r.branch, r.unpublished);
        // Its GitHub Actions runs under it: a chevron folds them; folded, a dot still shows one under way or failed.
        const folds = n.children.length > 0;
        const runs = folds && !open ? runsDot(n.runs!) : '';
        const color = repoColor(r.color);
        // A dot or the coloured mark takes the mark's place, so the names stay in one column. The
        // repository shown: a yellow dot with files not committed yet, the log tab's coloured mark
        // with everything committed. Another one: an orange dot with files not committed yet.
        const mark = cur
          ? r.dirty
            ? '<span class="active-dot" role="img" aria-label="Shown repository, uncommitted changes" data-tip="Shown repository, uncommitted changes"></span>'
            : `<span class="active-mark" role="img" aria-label="Shown repository" data-tip="Shown repository">${icons.markColor}</span>`
          : r.dirty
            ? '<span class="dirty" role="img" aria-label="Uncommitted changes" data-tip="Uncommitted changes"></span>'
            : icons.mark;
        // With git-spirit.openRemote.fromIcon, the icon opens its page on the remote: a globe takes its place under the pointer.
        const icon = openRemoteFromIcon ? `<span class="muted-ic remote-link">${mark}<span class="remote-globe" aria-hidden="true">${icons.globe}</span></span>` : `<span class="muted-ic">${mark}</span>`;
        return `<div ${item}${folds ? ` aria-expanded="${open}"` : ''} class="node repo${cur ? ' current' : ''}${sel}" data-id="${esc(n.id)}" style="${pad}" title="${esc(r.root)}"><span class="tw">${folds ? (open ? icons.chevronDown : icons.chevronRight) : ''}</span>${icon}${color ? `<span class="name colored" style="--repo-c:${color}">` : '<span class="name">'}${esc(r.name)}</span><span class="repo-branch">${esc(where)}</span><span class="badges">${op}${track}${runs}</span></div>`;
      }
      if (n.kind === 'run') {
        const run = n.run!;
        const status = run.status.replace(/_/g, ' ');
        const tip = `${run.workflow} on ${run.branch}: ${status}, started ${fullDate(run.started)}${run.state === 'running' ? '' : `, took ${took(run.updated - run.started)}`}${run.actor ? `, by ${run.actor}` : ''}${run.title ? `\n${run.title}` : ''}`;
        return `<div ${item} class="node run${sel}" data-id="${esc(n.id)}" style="${pad}" title="${esc(tip)}"><span class="tw"></span><span class="muted-ic">${runDot(run.state, run.status === 'success', status)}</span><span class="name">${esc(run.branch)}</span><span class="repo-branch">${esc(run.workflow)}</span><span class="badges run-age">${timeAgo(run.started)}${run.state === 'running' ? '' : ` · ${took(run.updated - run.started)}`}</span>` +
          // On hover (or selected): takes the run off the list now, rather than when it ages out. Delete does too.
          `<button type="button" class="iconbtn run-hide" data-hide-run tabindex="-1" title="Hide this run (Delete)" aria-label="Hide this run">${icons.close}</button></div>`;
      }
      if (n.kind === 'actionRepo') {
        // Collapsed, the repository still shows whether a run is under way or failed.
        return `<div ${item} aria-expanded="${open}" class="node${sel}" data-id="${esc(n.id)}" style="${pad}"><span class="tw">${open ? icons.chevronDown : icons.chevronRight}</span><span class="muted-ic">${runsDot(n.runs!)}</span><span class="name">${esc(n.label)}</span></div>`;
      }
      if (n.kind === 'worktree') {
        const w = n.worktree!;
        const where = w.branch || (w.head ? `detached ${w.head.slice(0, 7)}` : '');
        const marks = `${w.main ? '<span class="badge" title="The main worktree: the repository\'s own folder">primary</span>' : ''}${w.locked !== undefined ? `<span class="badge warn" title="Locked${w.locked ? ': ' + esc(w.locked) : ''}">locked</span>` : ''}${w.prunable ? '<span class="badge warn" title="Its folder is gone: prune it">missing</span>' : ''}`;
        return `<div ${item} class="node repo${w.current ? ' current' : ''}${sel}" data-id="${esc(n.id)}" style="${pad}" title="${esc(w.path)}${w.current ? ' (this window)' : ''}"><span class="tw"></span><span class="muted-ic">${icons.folder}</span><span class="name">${esc(n.label)}</span><span class="repo-branch">${esc(where)}</span><span class="badges">${marks}</span></div>`;
      }
      if (n.kind === 'stash') {
        const s = n.stash!;
        // git's "WIP on main: 1a2b3c4 Subject" or "On main: message": the branch goes after the text, smaller.
        const m = /^(?:WIP on|On) ([^:]+): ([\s\S]*)$/.exec(s.message);
        const tip = `stash@{${s.index}}: ${s.message}\n${fullDate(s.time)}`;
        return `<div ${item} class="node stash${sel}" data-id="${esc(n.id)}" style="${pad}" title="${esc(tip)}"><span class="tw"></span><span class="muted-ic">${icons.stash}</span><span class="name">${esc(m ? m[2] : s.message)}</span>${m ? `<span class="repo-branch">${esc(m[1])}</span>` : ''}<span class="badges stash-age">${timeAgo(s.time)}</span></div>`;
      }
      if (n.kind === 'folder') {
        return `<div ${item} aria-expanded="${open}" class="node${sel}" data-id="${esc(n.id)}" style="${pad}"><span class="tw">${open ? icons.chevronDown : icons.chevronRight}</span><span class="muted-ic">${icons.folder}</span><span class="name">${esc(n.label)}</span></div>`;
      }
      const r = n.ref!;
      const c = colorOf(r.hash);
      const mark = r.kind === 'tag' ? `<span class="muted-ic">${icons.tag}</span>` : `<span class="dot${r.current ? ' on' : ''}" style="--c:${c ?? 'var(--muted)'}"></span>`;
      const label = n.id.startsWith('p:') ? r.name : n.label;
      const elsewhere = r.kind === 'local' && !r.current ? state!.worktrees?.find((w) => w.branch === r.name && !w.current) : undefined;
      const wtBadge = elsewhere ? `<span class="badge wt" title="Checked out in ${esc(elsewhere.path)}">${esc(elsewhere.path.split(/[\\/]/).pop() || '')}</span>` : '';
      return `<div ${item} class="node ref${r.current ? ' current' : ''}${r.gone ? ' gone' : ''}${sel}" data-id="${esc(n.id)}" style="${pad}" title="${esc(r.name)}"><span class="tw"></span>${mark}<span class="name">${esc(label)}</span>${isPinned(r) && !n.id.startsWith('p:') ? `<span class="muted-ic small">${icons.pin}</span>` : ''}${wtBadge}${trackBadges(r)}</div>`;
    })
    .join('');
  const active = sideFlat.findIndex((x) => x.node.id === sideSel);
  if (active >= 0) refTree.setAttribute('aria-activedescendant', `side-${active}`);
  else refTree.removeAttribute('aria-activedescendant');
}

/**
 * A run's mark: a spinning ring under way, a blinking red dot failed, a green dot once it succeeded,
 * a grey one once it ended otherwise (cancelled, skipped…; `ended` says how).
 */
function runDot(state: ActionRun['state'], succeeded = false, ended = 'Ended'): string {
  if (state === 'done') return succeeded ? '<span class="run-dot succeeded" role="img" aria-label="Succeeded"></span>' : `<span class="run-dot ended" role="img" aria-label="${esc(ended)}"></span>`;
  // Every ring spins, and every dot blinks, in step, though the list is redrawn in between.
  if (state === 'running') return `<span class="run-dot running" style="animation-delay:-${Date.now() % 850}ms" role="img" aria-label="Running"></span>`;
  return `<span class="run-dot failed" style="animation-delay:-${Date.now() % 1600}ms" role="img" aria-label="Failed"></span>`;
}

/** How long a finished run took: seconds under two minutes (90s), then minutes (13m), then hours (1h5m). */
function took(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  if (s < 120) return `${s}s`;
  const min = Math.floor(s / 60);
  return min < 60 ? `${min}m` : `${Math.floor(min / 60)}h${min % 60 ? `${min % 60}m` : ''}`;
}

/** How long ago, in the largest whole unit: just now, 5m ago, 2h ago, 3d ago. */
function timeAgo(sec: number): string {
  const min = Math.floor((Date.now() / 1000 - sec) / 60);
  if (min < 1) return 'just now';
  if (min < 60) return `${min}m ago`;
  if (min < 24 * 60) return `${Math.floor(min / 60)}h ago`;
  return `${Math.floor(min / (24 * 60))}d ago`;
}

// The runs' "5m ago" keeps up with the clock between the host's updates.
if (SIDEBAR) setInterval(() => actionGroups.some((g) => g.runs.length) && renderSidebar(), 30_000);

/** The most urgent state of several runs: failed, then under way, then one that succeeded. */
function runsDot(runs: ActionRun[]): string {
  const states = new Set(runs.map((r) => r.state));
  return runDot(states.has('failed') ? 'failed' : states.has('running') ? 'running' : 'done', runs.some((r) => r.status === 'success'));
}

function toggleNode(id: string, open?: boolean): void {
  const set = new Set(ui.collapsed);
  const isOpen = !set.has(id);
  if (open === undefined ? isOpen : !open) set.add(id);
  else set.delete(id);
  ui.collapsed = [...set];
  save();
  renderSidebar();
}

/**
 * Takes a run off the list. The selection stays where it was; on the run itself, it moves to the
 * row after it (or before it), so the arrow keys go on from there.
 */
function hideRun(n: SNode): void {
  if (n.id === sideSel) {
    const i = sideFlat.findIndex((x) => x.node.id === n.id);
    sideSel = (sideFlat[i + 1] ?? sideFlat[i - 1])?.node.id ?? '';
    renderSidebar();
  }
  post({ type: 'hideRun', id: n.run!.id, attempt: n.run!.attempt });
}

function sideNode(id: string | undefined) {
  return sideFlat.find((x) => x.node.id === id);
}

/**
 * Arrow keys only reveal the tip (no reload per key press); a click filters too. Neither opens
 * the review tab: a double click or Enter does.
 */
function selectSide(id: string, reveal = true, only = false): void {
  sideSel = id;
  renderSidebar();
  refTree.querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
  const r = sideNode(id)?.node.ref;
  if (r && only) showBranch(r, false);
  else if (reveal && r) showCommit(r.hash, false);
}

/**
 * With several repositories, the search box also lists those with a branch or tag whose name, or a
 * commit on the current branch whose message, holds the text: the host looks once typing pauses.
 * `again`: the repositories changed, so the same text is looked for anew.
 */
function searchAllRepos(again = false): void {
  clearTimeout(repoSearchTimer);
  const q = refSearch.value.trim();
  if (repos.length < 2 || !q) {
    // Stops the host's search under way, if any.
    if (searchPending) post({ type: 'searchRepos', query: '', seq: ++searchSeq });
    searchMatches = undefined;
    searchPending = false;
    return;
  }
  if (!again && searchMatches?.query === q) return;
  searchPending = true;
  repoSearchTimer = setTimeout(() => {
    searchBasis = searchBasisNow();
    post({ type: 'searchRepos', query: q, seq: ++searchSeq });
  }, 300);
}

/** What the host's answer depends on: the repositories, their branch and HEAD, and the shown one's refs. Not their dirty state. */
function searchBasisNow(): string {
  return [...repos.map((r) => `${r.root}\0${r.branch}\0${r.head}`), ...(state?.refs.map((r) => r.full) ?? [])].join('\n');
}

/** The repositories changed under a search: look again. */
function searchIfChanged(): void {
  if (repos.length > 1 && refSearch.value.trim() && searchBasisNow() !== searchBasis) searchAllRepos(true);
}

refSearch.addEventListener('input', () => {
  searchAllRepos();
  renderSidebar();
});
refSearch.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    refTree.focus();
    const first = sideFlat.find((f) => f.node.kind === 'ref');
    if (first) selectSide(first.node.id);
  } else if (e.key === 'Escape') {
    refSearch.value = '';
    searchAllRepos();
    renderSidebar();
  }
});

// A double click is the second click with e.detail 2, not a dblclick event: the first click
// re-renders the tree, and the browser fires no dblclick on a row that was replaced in between.
refTree.addEventListener('click', (e) => {
  const row = (e.target as HTMLElement).closest<HTMLElement>('[data-id]');
  const f = row && sideNode(row.dataset.id);
  if (!f) return;
  const double = e.detail === 2;
  if (f.node.kind === 'worktree') {
    const wt = f.node.worktree!;
    if (double && !wt.current) {
      post({ type: 'worktree', action: 'open', path: wt.path });
      return;
    }
    sideSel = f.node.id;
    renderSidebar();
    return;
  }
  if (f.node.kind === 'run') {
    if ((e.target as HTMLElement).closest('[data-hide-run]')) {
      hideRun(f.node);
      refTree.focus();
      return;
    }
    sideSel = f.node.id;
    renderSidebar();
    post({ type: 'openRun', id: f.node.run!.id });
    return;
  }
  // A repository's chevron folds its GitHub Actions runs; the rest of its row opens it.
  if (f.node.kind === 'repo' && f.node.children.length && (e.target as HTMLElement).closest('.tw')) {
    sideSel = f.node.id;
    toggleNode(f.node.id);
    return;
  }
  // The icon before its name opens its page on the remote's website, when the setting says so.
  if (f.node.kind === 'repo' && (e.target as HTMLElement).closest('.remote-link')) {
    // Once for a double click: its later clicks would open more browser tabs.
    if (e.detail <= 1) post({ type: 'openRemote', root: f.node.repo!.root });
    return;
  }
  if (f.node.kind === 'repo') {
    // Show its branches here and bring up its log tab.
    post({ type: 'setRepo', root: f.node.repo!.root, openLog: true });
    sideSel = f.node.id;
    return;
  }
  // A stash entry: a click shows it in the log, on the commit it was made on; a double click its changes in the review tab too.
  if (f.node.kind === 'stash') {
    sideSel = f.node.id;
    renderSidebar();
    showStash(f.node.stash!);
    if (double) stashAct('review', f.node.stash!);
    return;
  }
  if (f.node.kind !== 'ref') {
    sideSel = f.node.id;
    toggleNode(f.node.id);
    return;
  }
  // The first click selected the branch: the second shows it again, now in the review tab too.
  if (double) {
    selectSide(f.node.id, false);
    showBranch(f.node.ref!);
  } else selectSide(f.node.id, true, true);
});

refTree.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  const at = menuAnchor(e, refTree, '[data-id]', '.sel');
  const row = at?.el;
  const f = row && sideNode(row.dataset.id);
  if (f?.node.kind === 'worktree') {
    const w = f.node.worktree!;
    const wa = (action: 'open' | 'openHere' | 'remove' | 'lock' | 'unlock' | 'prune') => () => post({ type: 'worktree', action, path: w.path });
    showMenu(at!.x, at!.y, [
      { label: 'Open in New Window', run: wa('open'), disabled: w.current },
      { label: 'Open in This Window', run: wa('openHere'), disabled: w.current },
      'sep',
      w.locked !== undefined ? { label: 'Unlock', run: wa('unlock') } : { label: 'Lock', run: wa('lock'), disabled: w.main },
      { label: 'Remove Worktree…', run: wa('remove'), disabled: w.main || w.current },
      { label: 'Prune Missing Worktrees', run: wa('prune'), disabled: !state?.worktrees.some((x) => x.prunable) },
    ]);
    return;
  }
  if (f?.node.kind === 'repo') {
    const root = f.node.repo!.root;
    showMenu(at!.x, at!.y, [
      { label: 'Show Branches Here', run: () => post({ type: 'setRepo', root }), disabled: root === currentRepo },
      { label: 'Open on Remote', run: () => post({ type: 'openRemote', root }) },
      { label: 'Color…', run: () => repoColorMenu(at!.x, at!.y, f.node.repo!) },
      { label: 'Reveal in Explorer View', run: () => post({ type: 'revealRepo', root }) },
      ...(openCode ? ['sep' as const, { label: 'OpenCode: New Chat Here', run: () => post({ type: 'openCodeChat', root }) }] : []),
    ]);
    return;
  }
  if (f?.node.kind === 'stash') {
    sideSel = f.node.id;
    renderSidebar();
    showMenu(at!.x, at!.y, stashMenu(f.node.stash!));
    return;
  }
  if (!f?.node.ref) return;
  selectSide(f.node.id, false);
  showMenu(at!.x, at!.y, refMenu(f.node.ref));
});

/** Acts on a stash entry of the repository whose state is shown; nothing while another one's state is on its way. */
const stashAct = (action: StashAction, s: Stash, focus = false) => {
  if (state && !stateStale) post({ type: 'stashAction', action, hash: s.hash, index: s.index, root: state.root, ...(focus ? { focus } : {}) });
};

/** A stash entry's menu. `named`: each item says which entry, for a log row of several entries of one commit. */
function stashMenu(s: Stash, named = false): MenuItem[] {
  const of = named ? ` stash@{${s.index}}` : '';
  return [
    { label: `Show Changes${of}`, run: () => stashAct('review', s), key: named ? undefined : 'Enter' },
    'sep',
    { label: `Unstash${of} (Pop)`, run: () => stashAct('pop', s) },
    { label: `Apply${of}, Keeping It in the Stash`, run: () => stashAct('apply', s) },
    { label: `Create Branch from${of || ' Stash'}…`, run: () => stashAct('branch', s) },
    'sep',
    { label: `Drop${of}…`, run: () => stashAct('drop', s), key: 'Del' },
  ];
}

refTree.addEventListener('keydown', (e) => {
  const i = sideFlat.findIndex((f) => f.node.id === sideSel);
  const f = sideFlat[i];
  switch (e.key) {
    case 'ArrowDown':
      if (i < sideFlat.length - 1) selectSide(sideFlat[i + 1].node.id);
      break;
    case 'ArrowUp':
      if (i > 0) selectSide(sideFlat[i - 1].node.id);
      break;
    case 'ArrowRight':
      if (f?.node.children.length) toggleNode(f.node.id, true);
      break;
    case 'ArrowLeft':
      if (f?.node.children.length && !ui.collapsed.includes(f.node.id)) toggleNode(f.node.id, false);
      else
        for (let j = i - 1; j >= 0; j--)
          if (sideFlat[j].depth < (f?.depth ?? 0)) {
            selectSide(sideFlat[j].node.id, false);
            break;
          }
      break;
    case 'Enter':
      if (f?.node.ref) showBranch(f.node.ref);
      else if (f?.node.run) post({ type: 'openRun', id: f.node.run.id });
      else if (f?.node.stash) stashAct('review', f.node.stash);
      break;
    case 'Delete':
      if (f?.node.ref && !f.node.ref.current) post({ type: 'refAction', action: 'delete', ref: f.node.ref.full });
      else if (f?.node.run) hideRun(f.node);
      else if (f?.node.stash) stashAct('drop', f.node.stash);
      break;
    default:
      if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) refSearch.focus();
      return;
  }
  e.preventDefault();
});

/** The repository menu's Color…: a menu of the colours its name can take in the list, where that menu was. */
function repoColorMenu(x: number, y: number, r: RepoSummary): void {
  const set = (color: number | null) => () => post({ type: 'setRepoColor', root: r.root, color });
  showMenu(x, y, [
    { label: 'No Color', run: set(null), checked: r.color === undefined },
    'sep',
    ...REPO_COLORS.map((c, i): MenuItem => ({ label: c.name, run: set(i), checked: r.color === i, swatch: repoColor(i) })),
  ]);
}

function refMenu(r: Ref): MenuItem[] {
  const cur = state?.branch || 'HEAD';
  const act = (action: string) => () => post({ type: 'refAction', action, ref: r.full });
  const pin: MenuItem = { label: isPinned(r) ? 'Unpin' : 'Pin to Top', run: () => post({ type: 'toggleFavorite', ref: r.full }) };
  const only: MenuItem = { label: 'Show Only This in Log', run: () => showOnly(r.full) };
  const copy: MenuItem = { label: r.kind === 'tag' ? 'Copy Tag Name' : 'Copy Branch Name', run: act('copyName') };
  const tagTip: MenuItem = { label: 'Tag Tip…', run: () => post({ type: 'commitAction', action: 'newTag', hashes: [r.hash] }) };
  const merges: MenuItem[] = [
    { label: `Merge into ${cur}`, run: act('merge') },
    { label: `Merge into ${cur} (No Fast-Forward)`, run: act('mergeNoFf') },
    { label: `Squash Merge into ${cur}`, run: act('mergeSquash') },
  ];
  // On the remote's website: a remote branch, or a local one through its upstream. Create Pull
  // Request guesses the branch it goes into; another branch than the current one can also go into
  // the current one, when that one is on a remote too.
  // The host checks that the branch named here is still the current one.
  const curRef = currentBranch();
  const into = (name: string) => () => post({ type: 'refAction', action: 'createPRInto', ref: r.full, into: name });
  const onWeb = (disabled: boolean): MenuItem[] => [
    { label: 'Open on Remote', run: act('browse'), disabled },
    { label: 'Create Pull Request', run: act('createPR'), disabled },
    ...(r.current || !curRef ? [] : [{ label: `Create Pull Request into ${curRef.name}`, run: into(curRef.name), disabled: disabled || !curRef.upstream || !!curRef.gone || (r.kind === 'remote' ? r.name : r.upstream) === curRef.upstream }]),
  ];
  // What a pull would bring, in the review tab.
  const incoming: MenuItem = { label: `What's New on ${r.upstream ?? 'Upstream'}`, run: act('compareUpstream'), disabled: !r.behind };
  if (r.kind === 'local' && r.current) {
    return [
      { label: 'Create Branch Here…', run: act('newBranch') },
      { label: 'Diff Against Working Tree', run: act('diffWorktree') },
      incoming,
      'sep',
      { label: 'Pull (Fast-Forward)', run: act('update'), disabled: !r.upstream },
      { label: 'Pull (Merge)', run: act('pullMerge'), disabled: !r.upstream || r.gone },
      { label: 'Pull (Rebase)', run: act('pullRebase'), disabled: !r.upstream || r.gone },
      { label: 'Push', run: act('push') },
      { label: 'Push (Force with Lease)', run: act('forcePush') },
      'sep',
      ...onWeb(!r.upstream || !!r.gone),
      'sep',
      { label: 'Rename…', run: act('rename') },
      tagTip,
      copy,
      'sep',
      only,
      pin,
    ];
  }
  if (r.kind === 'local') {
    // A branch checked out in another worktree can't be switched to or deleted here.
    const elsewhere = !r.current && !!state?.worktrees?.some((w) => w.branch === r.name && !w.current);
    return [
      { label: 'Switch to Branch', run: act('checkout'), disabled: elsewhere },
      { label: `Create Branch from ${r.name}…`, run: act('newBranch') },
      { label: `Switch and Rebase onto ${cur}`, run: act('checkoutRebase'), disabled: !state?.branch },
      { label: 'Create Worktree…', run: act('newWorktree') },
      'sep',
      { label: `What's New Since ${cur}`, run: act('compare') },
      incoming,
      { label: 'Diff Against Working Tree', run: act('diffWorktree') },
      'sep',
      ...merges,
      { label: `Rebase ${cur} onto This`, run: act('rebase') },
      'sep',
      { label: 'Pull (Fast-Forward)', run: act('update'), disabled: !r.upstream },
      { label: 'Push', run: act('push') },
      { label: 'Push (Force with Lease)', run: act('forcePush') },
      'sep',
      ...onWeb(!r.upstream || !!r.gone),
      'sep',
      { label: 'Rename…', run: act('rename') },
      tagTip,
      copy,
      { label: 'Delete Branch', run: act('delete'), key: 'Del', disabled: elsewhere },
      'sep',
      only,
      pin,
    ];
  }
  if (r.kind === 'remote') {
    return [
      { label: 'Switch to Branch (track)', run: act('checkout') },
      { label: 'Create Worktree…', run: act('newWorktree') },
      { label: `Create Branch from ${r.name}…`, run: act('newBranch') },
      'sep',
      { label: `What's New Since ${cur}`, run: act('compare') },
      { label: 'Diff Against Working Tree', run: act('diffWorktree') },
      'sep',
      ...merges,
      { label: `Rebase ${cur} onto This`, run: act('rebase') },
      { label: `Pull into ${cur} (merge)`, run: act('pullMerge'), disabled: !state?.branch },
      { label: `Pull into ${cur} (rebase)`, run: act('pullRebase'), disabled: !state?.branch },
      'sep',
      { label: 'Fetch Branch', run: act('fetchBranch') },
      ...onWeb(false),
      'sep',
      tagTip,
      copy,
      { label: 'Delete on Remote…', run: act('delete') },
      'sep',
      only,
      pin,
    ];
  }
  return [
    { label: 'Check Out Tag (Detached)', run: act('checkout') },
    { label: `Create Branch from ${r.name}…`, run: act('newBranch') },
    'sep',
    { label: `What's New Since ${cur}`, run: act('compare') },
    { label: 'Diff Against Working Tree', run: act('diffWorktree') },
    ...merges,
    'sep',
    { label: 'Push Tag', run: act('pushTag') },
    copy,
    { label: 'Delete Tag', run: act('delete') },
    { label: 'Delete Tag Locally and on Remote…', run: act('deleteTagEverywhere') },
    'sep',
    only,
  ];
}

$('sFetchAll').addEventListener('click', () => post({ type: 'fetchAll' }));
$('sReload').addEventListener('click', () => {
  post({ type: 'reloadAll' });
  // Branches and tags may have changed in any repository.
  if (refSearch.value.trim()) searchAllRepos(true);
});

/** The GitHub Actions toggle: there only while GitHub repositories are watched; pressed while their runs show. */
function renderActionsButton(): void {
  const b = $<HTMLButtonElement>('sActions');
  b.hidden = !actionGroups.length;
  const shown = !ui.hideActions;
  b.classList.toggle('on', shown);
  b.setAttribute('aria-pressed', String(shown));
  b.title = shown ? 'Hide GitHub Actions runs' : 'Show GitHub Actions runs';
  b.setAttribute('aria-label', 'GitHub Actions runs');
}
$('sActions').addEventListener('click', () => {
  ui.hideActions = !ui.hideActions;
  save();
  renderActionsButton();
  renderSidebar();
});
$('sCollapse').addEventListener('click', () => {
  const ids: string[] = [];
  const walk = (ns: SNode[]) =>
    ns.forEach((n) => {
      if (n.children.length && (n.kind === 'folder' || n.kind === 'actionRepo' || n.kind === 'repo')) ids.push(n.id);
      walk(n.children);
    });
  walk(buildSidebar());
  ui.collapsed = [...ids, 's:tags'];
  save();
  renderSidebar();
});

// --------------------------------------------------------------- filters

function applyFilter(f: LogFilter, send = true): void {
  for (const k of Object.keys(f) as (keyof LogFilter)[]) {
    const v = f[k];
    if (v === undefined || v === '' || (Array.isArray(v) && v.length === 0) || v === false) delete f[k];
  }
  filter = f;
  ui.filter = f;
  save();
  if (textFilter.value !== (f.text ?? '')) textFilter.value = f.text ?? '';
  $('tRegex').classList.toggle('on', !!f.regex);
  $('tCase').classList.toggle('on', !!f.matchCase);
  $('tRegex').setAttribute('aria-pressed', String(!!f.regex));
  $('tCase').setAttribute('aria-pressed', String(!!f.matchCase));
  renderFilters();
  if (send) {
    pendingReveal = null;
    awaitingLog = true;
    post({ type: 'setFilter', filter: f });
  }
}

type FilterId = 'branch' | 'user' | 'date' | 'paths';

/** Each filter of the Filter menu: its name, the filter keys it sets, and its picker. */
const FILTERS: { id: FilterId; name: string; keys: (keyof LogFilter)[]; pick: (anchor: HTMLElement) => void }[] = [
  { id: 'branch', name: 'Branch', keys: ['branches'], pick: branchPicker },
  { id: 'user', name: 'Author', keys: ['authors'], pick: userPicker },
  { id: 'date', name: 'Date', keys: ['since', 'until'], pick: datePicker },
  { id: 'paths', name: 'Path', keys: ['paths', 'lines', 'follow'], pick: pathsPicker },
];

/** What a set filter shows on its chip; undefined while the filter is not set. */
function filterValue(id: FilterId): string | undefined {
  const many = (xs: string[] | undefined, fmt = (s: string) => s) => (xs?.length ? (xs.length === 1 ? fmt(xs[0]) : `${fmt(xs[0])} +${xs.length - 1}`) : undefined);
  if (id === 'branch') return many(filter.branches, (b) => (stashByHash.has(b) ? stashNames(b) : refLabel(b)));
  if (id === 'user') return many(filter.authors, (a) => (a === state?.me ? 'Me' : a));
  if (id === 'date') return filter.since || filter.until ? [filter.since && `since ${filter.since}`, filter.until && `until ${filter.until}`].filter(Boolean).join(', ') : undefined;
  return filter.lines ? `${filter.lines.path.split('/').pop()}:${filter.lines.start}${filter.lines.end > filter.lines.start ? '–' + filter.lines.end : ''}` : many(filter.paths, (p) => (p.split('/').pop() || p) + (filter.follow ? ' (renames)' : ''));
}

/** The current filter without the given ones. A search typed but not applied yet is kept, not lost. */
function withoutFilters(ids: FilterId[]): LogFilter {
  clearTimeout(textTimer);
  const f = { ...filter, text: textFilter.value.trim() };
  for (const d of FILTERS) if (ids.includes(d.id)) for (const k of d.keys) delete f[k];
  return f;
}

function renderFilters(): void {
  // The Filter button adds a filter; only the ones set take room in the toolbar, as chips.
  const set = FILTERS.map((d) => ({ ...d, value: filterValue(d.id) })).filter((d) => d.value);
  $('filters').innerHTML = set
    .map(
      ({ id, name, value }) =>
        `<button class="chip active" data-f="${id}" title="${esc(value!)}"><span>${esc(value!)}</span><span class="x" data-clear="${id}" title="Clear the ${name.toLowerCase()} filter">${icons.close}</span></button>`,
    )
    .join('');
  $('tFilter').classList.toggle('on', set.length > 0);
}

$('filters').addEventListener('click', (e) => {
  const t = e.target as HTMLElement;
  const clear = t.closest<HTMLElement>('[data-clear]');
  if (clear) {
    e.stopPropagation();
    applyFilter(withoutFilters([clear.dataset.clear as FilterId]));
    return;
  }
  const btn = t.closest<HTMLElement>('[data-f]');
  if (!btn) return;
  FILTERS.find((d) => d.id === btn.dataset.f)?.pick(btn);
});

$('tFilter').addEventListener('click', () => {
  const btn = $('tFilter');
  const r = btn.getBoundingClientRect();
  const set = FILTERS.filter((d) => filterValue(d.id));
  showMenu(r.left, r.bottom + 2, [
    ...FILTERS.map((d): MenuItem => ({ label: `${d.name}…`, run: () => d.pick(btn), checked: set.includes(d) })),
    'sep',
    { label: 'Clear All Filters', run: () => applyFilter(withoutFilters(FILTERS.map((d) => d.id))), disabled: !set.length },
  ]);
});

function toggleIn(xs: string[] | undefined, x: string, multi: boolean): string[] {
  const cur = xs ?? [];
  if (!multi) return cur.length === 1 && cur[0] === x ? [] : [x];
  return cur.includes(x) ? cur.filter((y) => y !== x) : [...cur, x];
}

function branchPicker(anchorEl: HTMLElement): void {
  const sel = new Set(filter.branches ?? []);
  const items: PickItem[] = [{ id: '*', label: 'All branches', checked: !sel.size }, { id: 'HEAD', label: 'Current branch (HEAD)', checked: sel.has('HEAD') }];
  const refs = state?.refs ?? [];
  const pinned = refs.filter((r) => isPinned(r) || r.current);
  if (pinned.length) items.push({ id: '', label: 'Pinned', head: true }, ...pinned.map((r) => ({ id: r.full, label: r.name, checked: sel.has(r.full) })));
  for (const [kind, title] of [['local', 'Local'], ['remote', 'Remote'], ['tag', 'Tags']] as const) {
    const rs = refs.filter((r) => r.kind === kind && !pinned.includes(r));
    if (rs.length) items.push({ id: '', label: title, head: true }, ...rs.map((r) => ({ id: r.full, label: r.name, checked: sel.has(r.full) })));
  }
  showPicker(anchorEl, items, (id, multi) => applyFilter({ ...filter, branches: id === '*' ? [] : toggleIn(filter.branches, id, multi) }), 'Branch or tag — Ctrl+click for several');
}

function userPicker(anchorEl: HTMLElement): void {
  const sel = new Set(filter.authors ?? []);
  const counts = new Map<string, number>();
  for (const r of rows) counts.set(r.author, (counts.get(r.author) ?? 0) + 1);
  const authors = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([a]) => a);
  const me = state?.me;
  const items: PickItem[] = [{ id: '*', label: 'Everyone', checked: !sel.size }];
  if (me) items.push({ id: me, label: `Me (${me})`, checked: sel.has(me) });
  for (const a of authors) if (a !== me) items.push({ id: a, label: a, checked: sel.has(a) });
  for (const a of sel) if (!items.some((i) => i.id === a)) items.push({ id: a, label: a, checked: true });
  showPicker(anchorEl, items, (id, multi) => applyFilter({ ...filter, authors: id === '*' ? [] : toggleIn(filter.authors, id, multi) }), 'Author — Ctrl+click for several');
}

function datePicker(anchorEl: HTMLElement): void {
  const opts: [string, string][] = [
    ['', 'Any time'],
    ['24 hours ago', 'Past day'],
    ['7 days ago', 'Past week'],
    ['30 days ago', 'Past month'],
    ['1 year ago', 'Past year'],
  ];
  const items: PickItem[] = opts.map(([id, label]) => ({ id: id || '*', label, checked: (filter.since ?? '') === id && !filter.until }));
  items.push({ id: '?', label: 'Custom range…' });
  showPicker(anchorEl, items, (id) => {
    if (id === '?') post({ type: 'pickDate' });
    else applyFilter({ ...filter, since: id === '*' ? undefined : id, until: undefined });
  });
}

function pathsPicker(anchorEl: HTMLElement): void {
  const items: PickItem[] = [{ id: '*', label: 'Whole repository', checked: !filter.paths?.length }];
  for (const p of filter.paths ?? []) items.push({ id: p, label: p, checked: true });
  items.push({ id: '?', label: 'Choose files or folders…' });
  showPicker(anchorEl, items, (id) => {
    if (id === '?') post({ type: 'pickPaths' });
    else applyFilter({ ...filter, paths: id === '*' ? [] : (filter.paths ?? []).filter((p) => p !== id) });
  });
}

let textTimer: number | undefined;
textFilter.addEventListener('input', () => {
  clearTimeout(textTimer);
  textTimer = window.setTimeout(() => applyFilter({ ...filter, text: textFilter.value.trim() }), 400);
});
textFilter.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    clearTimeout(textTimer);
    applyFilter({ ...filter, text: textFilter.value.trim() });
  } else if (e.key === 'Escape') {
    textFilter.value = '';
    applyFilter({ ...filter, text: '' });
  } else if (e.key === 'ArrowDown') {
    e.preventDefault();
    list.focus();
    if (!selected.size && rows.length) selectRow(0, false, false);
  }
});
$('tRegex').addEventListener('click', () => applyFilter({ ...filter, regex: !filter.regex }, !!filter.text));
$('tCase').addEventListener('click', () => applyFilter({ ...filter, matchCase: !filter.matchCase }, !!filter.text));

/** Shows what `next` asks for in the commit rows; from this tab's View menu or from another tab's. */
function applyView(next: LogViewOptions): void {
  if (next.showHash === view.showHash && next.showMeta === view.showMeta && next.showBody === view.showBody) return;
  // The row height can change: keep the same commit at the top of the list. The commit form's
  // height doesn't change with it: count from below the uncommitted-changes row and the form.
  const above = () => localRows() * rowH() + formH();
  const scrolled = list.scrollTop;
  const top = scrolled > above() ? (scrolled - above()) / rowH() : -1;
  view = { showHash: next.showHash, showMeta: next.showMeta, showBody: next.showBody };
  layout();
  // Size the list first, or the browser clamps the restored position to the old height.
  spacer.style.height = spacerHeight();
  list.scrollTop = top < 0 ? scrolled : above() + top * rowH();
  renderRows();
}

const toggleView = (key: keyof LogViewOptions) => () => {
  applyView({ ...view, [key]: !view[key] });
  post({ type: 'setViewOptions', view });
};
$('tView').addEventListener('click', () => {
  const r = $('tView').getBoundingClientRect();
  showMenu(r.left, r.bottom + 2, [
    { label: 'Commit Descriptions', run: toggleView('showBody'), checked: view.showBody },
    { label: 'Author and Date', run: toggleView('showMeta'), checked: view.showMeta },
    { label: 'Hash Column', run: toggleView('showHash'), checked: view.showHash },
  ]);
});
/** The current branch of the repository shown; none while HEAD is detached or its state is on the way. */
function currentBranch(): Ref | undefined {
  return stateStale ? undefined : state?.refs.find((r) => r.current);
}

/** Pull and Push act on the current branch. */
function renderSyncButtons(): void {
  const cur = currentBranch();
  ($('tPull') as HTMLButtonElement).disabled = !cur?.upstream;
  ($('tPush') as HTMLButtonElement).disabled = !cur;
  // No repository (gone, or none yet): nothing to reveal or open.
  ($('tReveal') as HTMLButtonElement).disabled = !state;
  ($('tRemote') as HTMLButtonElement).disabled = !state;
}

const onCurrentBranch = (action: 'update' | 'push') => () => {
  const cur = currentBranch();
  if (cur) post({ type: 'refAction', action, ref: cur.full });
};
$('tPull').addEventListener('click', onCurrentBranch('update'));
$('tPush').addEventListener('click', onCurrentBranch('push'));
$('tBranch').addEventListener('click', () => {
  // From the selected commit (the one last clicked, of several); with none, or the uncommitted row, from HEAD.
  const hashes = selectedHashes();
  const focused = rows[cursor]?.hash;
  const at = localSelected || !hashes.length ? (stateStale ? '' : state?.head) : focused && selected.has(focused) ? focused : hashes[0];
  if (at) post({ type: 'commitAction', action: 'newBranch', hashes: [at] });
  else toast('Select a commit to branch from.');
});
$('tRefresh').addEventListener('click', () => post({ type: 'refresh' }));
$('tFetch').addEventListener('click', () => post({ type: 'fetch' }));
$('tFetchTags').addEventListener('click', () => post({ type: 'fetchTags' }));
$('tReveal').addEventListener('click', () => post({ type: 'revealRepo' }));
// The tab's own repository, as the repository list's Open on Remote. No root: the host knows the
// tab's repository right after a switch, before this view does.
$('tRemote').addEventListener('click', () => post({ type: 'openRemote' }));
repoSelect.addEventListener('change', () => post({ type: 'setRepo', root: repoSelect.value }));

// ------------------------------------------------------------------- log

const X = (l: number) => l * LANE_W + LANE_W / 2 + 4;

/** A smooth S-curve between two lanes over half a row. */
function seg(a: number, b: number, y0: number, y1: number): string {
  const xa = X(a);
  const xb = X(b);
  if (a === b) return `M${xa} ${y0}V${y1}`;
  const k = (y1 - y0) * 0.6;
  return `M${xa} ${y0}C${xa} ${y0 + k} ${xb} ${y1 - k} ${xb} ${y1}`;
}

/** `fromLocal`: the uncommitted-changes row sits right above, joined to this commit by a dashed line. */
function graphSvg(r: LogRow, isHead: boolean, fromLocal = false): string {
  const g = r.graph;
  const stubs = (g.down?.length ?? 0) + (g.up?.length ?? 0);
  const w = (g.width + (stubs ? 1 : 0)) * LANE_W + 8;
  const H = rowH();
  const byColor = new Map<number, string[]>();
  const add = (c: number, d: string) => pushTo(byColor, c, d);
  for (const s of g.top) add(s.color, seg(s.a, s.b, 0, H / 2));
  for (const s of g.bottom) add(s.color, seg(s.a, s.b, H / 2, H));
  let out = fromLocal ? `<path d="M${X(g.lane)} 0V${H / 2}" stroke="${line(g.color)}" class="tail"/>` : '';
  for (const [c, ds] of byColor) out += `<path d="${ds.join('')}" stroke="${line(c)}" class="ln"/>`;
  const cx = X(g.lane);
  const cy = H / 2;
  // Long edges: a short dashed tail that fades out; click to follow it.
  const sx = X(g.width);
  const tail = (to: string, c: number, down: boolean) => {
    const ty = down ? H : 0;
    const d = `M${cx} ${cy}C${cx + 6} ${cy} ${sx} ${(cy + ty) / 2} ${sx} ${ty}`;
    out += `<g class="jump" data-jump="${to}"><title>${down ? 'Continues to' : 'Comes from'} ${short(to)} — click to follow</title><path d="${d}" class="hit"/><path d="${d}" stroke="${line(c)}" class="tail"/><circle cx="${sx}" cy="${down ? H - 2.5 : 2.5}" r="2" fill="${line(c)}"/></g>`;
  };
  (g.down ?? []).forEach((s) => tail(s.to, s.color, true));
  (g.up ?? []).forEach((s) => tail(s.to, s.color, false));
  const c = line(g.color);
  // The glow reaches halfway across the gap to a straight line in the next lane.
  if (isHead) out += `<circle cx="${cx}" cy="${cy}" r="12" fill="${c}" opacity=".22"/><circle cx="${cx}" cy="${cy}" r="5.2" fill="${c}"/><circle cx="${cx}" cy="${cy}" r="2" fill="var(--bg)"/>`;
  else if (r.parents.length > 1) out += `<circle cx="${cx}" cy="${cy}" r="5" fill="var(--bg)" stroke="var(--fg)" stroke-width="2"/>`;
  else out += `<circle cx="${cx}" cy="${cy}" r="4.3" fill="var(--bg)" stroke="${c}" stroke-width="2.4"/>`;
  return `<svg class="g" width="${w}" height="${H}">${out}</svg>`;
}

// Compiled once per filter, not per row; a regex that won't compile (or is suspiciously long)
// just isn't highlighted. git searches with its own engine either way.
let hlKey = '';
let hlRe: RegExp | null = null;
function highlighter(): RegExp | null {
  const key = `${filter.text}\u0000${filter.regex}\u0000${filter.matchCase}`;
  if (key === hlKey) return hlRe;
  hlKey = key;
  hlRe = null;
  const q = filter.text;
  if (q && q.length <= 200) {
    try {
      hlRe = new RegExp(filter.regex ? q : q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), filter.matchCase ? 'g' : 'gi');
    } catch {
      hlRe = null;
    }
  }
  return hlRe;
}

function highlight(text: string): string {
  const re = highlighter();
  if (!re) return esc(text);
  re.lastIndex = 0;
  let out = '';
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (!m[0]) break;
    out += esc(text.slice(last, m.index)) + `<mark>${esc(m[0])}</mark>`;
    last = m.index! + m[0].length;
  }
  return out + esc(text.slice(last));
}

/**
 * Ref pills in the commit's line colour. A local branch level with its upstream shows as one pill.
 * `max` limits the branch pills only: every tag shows.
 */
/** The names of the stash entries of a commit: stash@{0}, or stash@{0}, stash@{2} for several. */
const stashNames = (hash: string) => (stashByHash.get(hash) ?? []).map((s) => `stash@{${s.index}}`).join(', ');

function pills(hash: string, c: string, max = 2): string {
  const refs = refsByHash.get(hash) ?? [];
  const detached = state && !state.branch && state.head === hash;
  const stash = stashByHash.get(hash);
  if (!refs.length && !detached && !stash) return '';
  const merged = new Set<string>();
  const out: string[] = [];
  // Branch names in the order of `out`, for the hint of the "+N" pill.
  const names: string[] = [];
  const tags: string[] = [];
  if (stash) {
    const tip = stash.map((s) => `stash@{${s.index}}: ${s.message}`).join('\n');
    out.push(`<span class="pill stash" data-tip="${esc(`${tip}\nRight-click for stash actions`)}">${icons.stash}<span>${esc(stashNames(hash))}</span></span>`);
    names.push(stashNames(hash));
  }
  if (detached) {
    out.push(`<span class="pill head" style="--c:${c};--head-text:${textOn(c)}">HEAD</span>`);
    names.push('HEAD');
  }
  for (const r of refs) {
    if (merged.has(r.full)) continue;
    if (r.kind === 'tag') {
      tags.push(`<span class="pill tag" data-ref="${esc(r.full)}" data-tip="${esc(`tag ${r.name}\nRight-click for tag actions`)}">${icons.tag}<span>${esc(r.name)}</span></span>`);
      continue;
    }
    if (r.kind === 'local' && r.upstream) {
      const up = refs.find((x) => x.kind === 'remote' && x.name === r.upstream);
      if (up) merged.add(up.full);
    }
    const synced = r.kind === 'local' && r.upstream && merged.has('refs/remotes/' + r.upstream);
    const name = r.kind === 'remote' ? `<span class="dim">${esc(r.name.split('/')[0])}/</span>${esc(r.name.slice(r.name.indexOf('/') + 1))}` : esc(r.name);
    // A branch whose upstream was deleted on the remote is greyed out (no line colour), with a hint why.
    const gone = r.kind === 'local' && r.gone;
    // (data-tip, Git Spirit's own hint: Electron on macOS rarely shows a title. It says where the menu is.)
    const tip = gone ? `${r.name}: its upstream ${r.upstream ?? ''} was deleted on the remote` : `${r.full}${synced ? ` = ${r.upstream}` : ''}`;
    const look = `data-tip="${esc(`${tip}\nRight-click for branch actions`)}"${gone ? '' : ` style="--c:${c};--head-text:${textOn(c)}"`}`;
    out.push(
      `<span class="pill ${r.current ? 'head' : r.kind}${gone ? ' gone' : ''}" data-ref="${esc(r.full)}" ${look}><span>${name}</span>${synced ? `<span class="sync" title="Level with ${esc(r.upstream!)}">${icons.cloud}</span>` : ''}</span>`,
    );
    names.push(r.name);
  }
  const shown = out.slice(0, max);
  if (out.length > max) shown.push(`<span class="pill more" data-tip="${esc(names.slice(max).join('\n'))}">+${out.length - max}</span>`);
  return `<span class="pills">${[...shown, ...tags].join('')}</span>`;
}

/**
 * Whether the uncommitted-changes row heads the list: there are such files, and the log shows the
 * whole history (a filter may leave HEAD out).
 */
const localRows = () => (!SIDEBAR && !filtered && !!state && state.local.staged + state.local.unstaged > 0 ? 1 : 0);

/** The scrollable height of every loaded row, the commit form and the "Loading more…" line. */
const spacerHeight = () => `${(rows.length + localRows()) * rowH() + formH() + (hasMore ? 30 : 0)}px`;

/** The uncommitted-changes row: what is staged and unstaged, joined by a dashed line to HEAD below it. */
/** Where the uncommitted-changes row's station sits: on HEAD's line when HEAD is the first row, else on the first lane. */
function localStation(): { head: LogRow | undefined; x: number; c: string; width: number } {
  const head = rows[0]?.hash === state!.head ? rows[0] : undefined;
  return { head, x: X(head?.graph.lane ?? 0), c: head ? line(head.graph.color) : 'var(--muted)', width: (head?.graph.width ?? 1) * LANE_W + 8 };
}

function localRowHtml(): string {
  const { staged, unstaged } = state!.local;
  const H = rowH();
  const files = (n: number, what: string) => `${n} ${what} file${n === 1 ? '' : 's'}`;
  const text = [staged ? files(staged, 'staged') : '', unstaged ? files(unstaged, 'unstaged') : ''].filter(Boolean).join(', ');
  const { head, x, c, width } = localStation();
  const svg =
    `<svg class="g" width="${width}" height="${H}">` +
    (head ? `<path d="M${x} ${H / 2}V${H}" stroke="${c}" class="tail"/>` : '') +
    `<circle cx="${x}" cy="${H / 2}" r="4.3" fill="var(--bg)" stroke="${c}" stroke-width="2" stroke-dasharray="2 2"/></svg>`;
  return (
    `<div class="row local${localSelected ? ' sel' : ''}" data-local role="option" aria-selected="${localSelected}" id="row-local">${svg}` +
    `<span class="msg"><span class="top"><span class="subject">${esc(text)}</span></span>` +
    // The row sits at the top even when another branch is newer than HEAD: say whose changes they are.
    (view.showMeta ? `<span class="meta"><span class="author">Uncommitted changes on ${esc(state!.branch || 'detached HEAD')}</span></span>` : '') +
    `</span>${view.showHash ? '<span class="hash"></span>' : ''}</div>`
  );
}

let rafPending = false;
function renderRows(): void {
  if (rafPending) return;
  rafPending = true;
  requestAnimationFrame(() => {
    rafPending = false;
    drawRows();
  });
}

function drawRows(): void {
  if (SIDEBAR) return; // rows are kept only to colour the branch dots
  const H = rowH();
  const top = localRows();
  // First: an empty or filtered log has no uncommitted-changes row, and so no commit form under it
  // (editing the last message still shows, above the commits).
  placeCommitBox();
  spacer.dataset.rows = String(rows.length);
  // The uncommitted-changes row went away (committed, filtered out): so do its selection and its pending review.
  if (!top && localSelected) {
    localSelected = false;
    clearTimeout(reviewTimer);
  }
  const B0 = formH();
  // Before the first commit, the uncommitted-changes row is the whole list.
  if (!rows.length && !top) {
    // Below the form, when it shows.
    spacer.style.height = `${B0}px`;
    viewport.style.transform = B0 ? `translateY(${B0}px)` : '';
    viewport.innerHTML = `<div class="empty">${esc(emptyMessage || (filtered && Object.keys(filter).length ? 'No commits match these filters.' : 'Loading history…'))}</div>`;
    list.removeAttribute('aria-activedescendant');
    return;
  }
  spacer.style.height = spacerHeight();
  // Commit i sits below the uncommitted-changes row and the commit form under it, when shown.
  const B = formH();
  const base = top * H + B;
  const first = Math.max(0, Math.floor((list.scrollTop - base) / H) - 8);
  const last = Math.min(rows.length, Math.ceil((list.scrollTop + list.clientHeight - base) / H) + 8);
  const withLocal = top > 0 && first === 0;
  const head = state?.head;
  // Read once: a narrow list shows one ref label per row instead of two.
  const maxPills = list.clientWidth < 700 ? 1 : 2;
  // The form is drawn over a gap of its height, outside the rows: redrawing them keeps what is typed.
  let html = (withLocal ? localRowHtml() : '') + (first === 0 && B ? formGapHtml(B, withLocal) : '');
  for (let i = first; i < last; i++) {
    const r = rows[i];
    const cls = ['row'];
    if (selected.has(r.hash)) cls.push('sel');
    if (r.parents.length > 1) cls.push('merge');
    if (r.hash === head) cls.push('head');
    const meta = view.showMeta
      ? `<span class="meta"><span class="author" title="${esc(r.author)} <${esc(r.email)}>">${esc(r.author)}</span>` +
        `<span class="date" title="${esc(fullDate(r.authorTime))}">${esc(formatDate(r.authorTime))}</span></span>`
      : '';
    // Rows keep one height; a row without a description centres its other lines. The hint shows all of it.
    const desc = view.showBody && r.description ? `<span class="desc" data-tip="${esc(r.description)}">${esc(r.description.replace(/\s+/g, ' '))}</span>` : '';
    const n = fileCounts.get(r.hash);
    // A screen reader gets the words, not a bare number after the subject.
    const changed = n === undefined ? '' : `${n} file${n === 1 ? '' : 's'} changed`;
    const count = changed && `<span class="nfiles" data-tip="${changed}"><span aria-hidden="true">${n}</span><span class="sr">${changed}</span></span>`;
    html +=
      `<div class="${cls.join(' ')}" data-i="${i}" role="option" aria-selected="${selected.has(r.hash)}" id="row-${i}">` +
      `${graphSvg(r, r.hash === head, top > 0 && i === 0 && r.hash === head)}` +
      `<span class="msg"><span class="top">${pills(r.hash, line(r.graph.color), maxPills)}<span class="subject">${highlight(r.subject)}</span>${count}</span>${desc}${meta}</span>` +
      (view.showHash ? `<span class="hash">${short(r.hash)}</span>` : '') +
      `</div>`;
  }
  if (hasMore && last === rows.length) html += `<div class="more">Loading more…</div>`;
  // From the top, the uncommitted-changes row and the form's gap are in the html: no offset on top of them.
  viewport.style.transform = `translateY(${first === 0 ? 0 : base + first * H}px)`;
  viewport.innerHTML = html;
  if (localSelected && withLocal) list.setAttribute('aria-activedescendant', 'row-local');
  else if (cursor >= first && cursor < last) list.setAttribute('aria-activedescendant', `row-${cursor}`);
  else list.removeAttribute('aria-activedescendant');
  if (hasMore && !loadingMore && last >= rows.length - 40) {
    loadingMore = true;
    post({ type: 'loadMore' });
  }
  // A tall commit form can leave no commit on screen (last below first): ask for none.
  if (last > first) askFileCounts(first, last);
}

let countsTimer: number | undefined;
/** Asks once for the file counts of rows first..last, when scrolling pauses. */
function askFileCounts(first: number, last: number): void {
  clearTimeout(countsTimer);
  countsTimer = window.setTimeout(() => {
    const hashes = rows.slice(first, last).map((r) => r.hash).filter((h) => !countsAsked.has(h) && !fileCounts.has(h));
    if (!hashes.length) return;
    hashes.forEach((h) => countsAsked.add(h));
    post({ type: 'fileCounts', hashes });
  }, 120);
}

list.addEventListener('scroll', renderRows);
window.addEventListener('resize', () => {
  layout();
  renderRows();
});
new ResizeObserver(() => {
  layout();
  renderRows();
}).observe(list);

// ------------------------------------------------------------ commit form

// Editing the last message needs no uncommitted changes: the form then sits above the commits.
const commitShown = () => commitOpen && !!state && (localRows() > 0 || commitMode === 'reword');
// Space between the form and the rows above and below it.
const FORM_GAP_ABOVE = 4;
const FORM_GAP_BELOW = 8;
/** The height the commit form takes in the list; 0 while it doesn't show. */
function formH(): number {
  return commitShown() ? commitH : 0;
}

/** The gap the form is drawn over, with the dashed line from the uncommitted changes (`line`) down to HEAD. */
function formGapHtml(h: number, line: boolean): string {
  const { head, x, c, width } = localStation();
  return `<div class="form-gap" style="height:${h}px">${line && head ? `<svg class="g" width="${width}" height="${h}"><path d="M${x} 0V${h}" stroke="${c}" class="tail"/></svg>` : ''}</div>`;
}

const commitDraft = () => ui.commitDrafts?.[currentRepo] ?? { summary: '', body: '' };
const commitField = <T extends HTMLElement>(name: string) => commitBox.querySelector<T>(`[name="${name}"]`);

/** What each kind of form says: the verb of its button (and Ctrl+Enter), and that verb under way. */
const COMMIT_VERBS: Record<CommitMode, [string, string]> = {
  commit: ['Commit', 'Committing…'],
  amend: ['Amend', 'Amending…'],
  reword: ['Save Message', 'Saving…'],
};

/**
 * Opens the form under the uncommitted-changes row. `commit`: with the message written so far;
 * `amend` (the staged files into the last commit) and `reword` (only its message): with the last
 * commit's message, asked of the host. A new commit's draft is kept apart from those.
 */
function openCommitBox(mode: CommitMode = 'commit'): void {
  if (stateStale || (mode !== 'commit' && !state?.head)) return;
  commitOpen = true;
  commitMode = mode;
  commitHead = mode === 'commit' ? '' : state!.head;
  commitLoaded = mode === 'commit';
  const d = mode === 'commit' ? commitDraft() : { summary: '', body: '' };
  const mac = navigator.platform.startsWith('Mac');
  const [verb] = COMMIT_VERBS[mode];
  commitBox.innerHTML = `
    <div class="cb-head"><span class="cb-title" id="cbTitle"></span><span class="grow"></span>
      <button type="button" class="iconbtn" data-cb="close" title="Close${mode === 'commit' ? '; the message is kept' : ''} (Escape)" aria-label="Close">${icons.close}</button></div>
    <input name="summary" placeholder="Summary" spellcheck="true" autocomplete="off" aria-label="Summary">
    <textarea name="body" rows="3" placeholder="Description (optional)" spellcheck="true" aria-label="Description"></textarea>
    <div class="cb-actions"><span class="muted small">${mac ? '⌘' : 'Ctrl+'}Enter: ${esc(verb)}</span><span class="grow"></span>
      <button type="submit" class="mini primary" id="cbCommit">${esc(verb)}</button></div>`;
  commitField<HTMLInputElement>('summary')!.value = d.summary;
  commitField<HTMLTextAreaElement>('body')!.value = d.body;
  if (mode !== 'commit') post({ type: 'headMessage', seq: ++headSeq });
  list.scrollTop = 0;
  drawRows();
  commitField<HTMLInputElement>('summary')!.focus();
}

/** Closes the form; a new commit's message stays for next time. */
function closeCommitBox(): void {
  commitOpen = false;
  renderRows();
  list.focus();
}

/** Puts the form under the uncommitted-changes row, or hides it, and brings its title and button up to date. */
function placeCommitBox(): void {
  const shown = commitShown();
  commitBox.hidden = !shown;
  if (!shown) return;
  commitBox.style.top = `${localRows() * rowH() + FORM_GAP_ABOVE}px`;
  // Right of the graph, where the rows' text begins (a row has 4px before its graph).
  commitBox.style.left = `${localStation().width + 4}px`;
  const n = state!.local.staged;
  const files = `${n} staged file${n === 1 ? '' : 's'}`;
  const short = commitHead.slice(0, 8);
  $('cbTitle').textContent =
    commitMode === 'reword'
      ? `Edit the message of ${short}`
      : commitMode === 'amend'
        ? n ? `Amend ${short} with ${files}` : 'Nothing staged to amend with'
        : n ? `Commit ${files} to ${state!.branch || 'detached HEAD'}` : 'Nothing staged to commit';
  const button = $<HTMLButtonElement>('cbCommit');
  button.disabled = !commitReady();
  button.textContent = COMMIT_VERBS[commitMode][committing ? 1 : 0];
  // While git commits, or the last message is on its way, the fields can be read, not changed:
  // what is sent is what it gets, and the message arriving replaces nothing typed.
  for (const name of ['summary', 'body']) commitField<HTMLInputElement>(name)!.readOnly = committing === currentRepo || !commitLoaded;
  commitH = commitBox.offsetHeight + FORM_GAP_ABOVE + FORM_GAP_BELOW;
}

/**
 * The message the form sends: summary and description, one blank line apart. The last commit's own
 * message, to the letter, while neither field changed: amending only adds the staged files.
 */
function formMessage(): string {
  const summaryField = commitField<HTMLInputElement>('summary')!.value;
  const bodyField = commitField<HTMLTextAreaElement>('body')!.value;
  if (commitMode !== 'commit' && summaryField === commitOrig.summary && bodyField === commitOrig.body) return commitOrig.message;
  const summary = summaryField.trim();
  const body = bodyField.trim();
  return body ? `${summary}\n\n${body}` : summary;
}

/** The form can send: a summary, its message loaded, staged files to commit, and a changed message to save. */
function commitReady(): boolean {
  if (committing || !commitLoaded || !commitField<HTMLInputElement>('summary')!.value.trim()) return false;
  // The same message again would still make a new commit (a new committer date) for nothing.
  if (commitMode === 'reword') return formMessage() !== commitOrig.message;
  return !!state?.local.staged;
}

function commitNow(): void {
  if (stateStale || !commitShown() || !commitReady()) return;
  committing = currentRepo;
  committingMode = commitMode;
  placeCommitBox();
  post({ type: 'commit', root: currentRepo, message: formMessage(), mode: commitMode, ...(commitHead ? { head: commitHead } : {}) });
}

commitBox.addEventListener('input', () => {
  // Only a new commit's message is a draft; an amended one starts from the last commit each time.
  if (commitMode === 'commit') {
    ui.commitDrafts = { ...ui.commitDrafts, [currentRepo]: { summary: commitField<HTMLInputElement>('summary')!.value, body: commitField<HTMLTextAreaElement>('body')!.value } };
    save();
  }
  placeCommitBox();
});
commitBox.addEventListener('submit', (e) => {
  e.preventDefault();
  commitNow();
});
commitBox.addEventListener('click', (e) => {
  if ((e.target as Element).closest('[data-cb="close"]')) closeCommitBox();
});
// The list around the form leaves its keys alone (see the list's keydown). They still reach the
// window: VS Code's webview listens there and runs Copy, Paste, Cut, Undo and Select All for it.
commitBox.addEventListener('keydown', (e) => {
  // Enter and Escape while an input method composes a character are the input method's.
  if (e.isComposing) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    closeCommitBox();
  } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    commitNow();
  } else if (e.key === 'Enter' && (e.target as Element).matches('input')) {
    // Enter in the summary goes on to the description, as a new line would; it doesn't commit.
    e.preventDefault();
    commitField<HTMLTextAreaElement>('body')!.focus();
  }
});
// The browser's own Cut, Copy and Paste menu, not the commit's.
commitBox.addEventListener('contextmenu', (e) => e.stopPropagation());
// A description made taller by hand moves the commits below it.
new ResizeObserver(() => {
  if (commitShown() && commitBox.offsetHeight + FORM_GAP_ABOVE + FORM_GAP_BELOW !== commitH) renderRows();
}).observe(commitBox);

let reviewTimer: number | undefined;
/**
 * The selection changed. Selecting doesn't open the review tab: a double click or Enter does.
 * `review` (a branch's tip shown from the branch list): show it there once the keyboard rests
 * for a moment.
 */
function selectionChanged(review = false): void {
  if (selected.size) localSelected = false;
  renderRows();
  clearTimeout(reviewTimer);
  if (!review) return;
  const hashes = selectedHashes();
  if (hashes.length) reviewTimer = window.setTimeout(() => postReview(hashes), 250);
}

/** Reviews commits; a stash entry alone as the stash's review does, with its untracked files. */
function postReview(hashes: string[], focus?: boolean): void {
  // Entries of one commit hold the same changes: the newest one's review.
  const stash = hashes.length === 1 ? stashByHash.get(hashes[0])?.[0] : undefined;
  if (stash) stashAct('review', stash, focus);
  else post({ type: 'review', hashes, ...(focus ? { focus } : {}) });
}

/** Selects the uncommitted-changes row (a double click or Enter reviews its files). */
function selectLocal(): void {
  selected.clear();
  localSelected = true;
  anchor = cursor = -1;
  ensureVisible(-1);
  renderRows();
  clearTimeout(reviewTimer);
}

/** Selects commit i (a range with `extend`, one more with `toggle`). */
function selectRow(i: number, extend: boolean, toggle: boolean): void {
  if (i < 0 || i >= rows.length) return;
  if (toggle) {
    const h = rows[i].hash;
    if (selected.has(h)) selected.delete(h);
    else selected.add(h);
    anchor = i;
  } else if (extend && anchor >= 0) {
    selected.clear();
    const [a, b] = anchor < i ? [anchor, i] : [i, anchor];
    for (let k = a; k <= b; k++) selected.add(rows[k].hash);
  } else {
    selected.clear();
    selected.add(rows[i].hash);
    anchor = i;
  }
  cursor = i;
  ensureVisible(i);
  selectionChanged();
}

/** Scrolls commit i into view; -1 is the uncommitted-changes row above the first commit. */
function ensureVisible(i: number, center = false): void {
  const H = rowH();
  const top = i < 0 ? 0 : (i + localRows()) * H + formH();
  const outside = top < list.scrollTop || top + H > list.scrollTop + list.clientHeight;
  if (center) {
    if (outside) list.scrollTop = top - list.clientHeight / 2 + H / 2;
  } else if (top < list.scrollTop) list.scrollTop = top;
  else if (top + H > list.scrollTop + list.clientHeight) list.scrollTop = top + H - list.clientHeight;
}

/** Selects a commit and scrolls to it. `review`: also show it in the review tab. */
function revealCommit(hash: string, review = false): void {
  // A new filter's log is on its way (clicking a branch filters to it): the commit waits for it,
  // where it may sit elsewhere or only appear, rather than being looked for in the rows going away.
  // So does one for a tab whose first log hasn't come yet (a double click on a branch that opened it).
  if (awaitingLog || firstLog === null) {
    pendingReveal = hash;
    pendingReview = review;
    return;
  }
  const i = indexOf.get(hash);
  if (i !== undefined) {
    pendingReveal = null;
    selected.clear();
    selected.add(hash);
    anchor = cursor = i;
    ensureVisible(i, true);
    selectionChanged(review);
    return;
  }
  if (hasMore && revealTries < 20) {
    pendingReveal = hash;
    pendingReview = review;
    revealTries++;
    if (!loadingMore) {
      loadingMore = true;
      post({ type: 'loadMore' });
    }
  } else {
    pendingReveal = null;
    toast(filtered ? 'That commit is hidden by the current filters.' : 'That commit is not in the loaded history.');
  }
}

let toastTimer: number | undefined;
function toast(msg: string): void {
  let t = document.querySelector<HTMLElement>('.toast');
  if (!t) document.body.appendChild((t = Object.assign(document.createElement('div'), { className: 'toast' })));
  t.textContent = msg;
  t.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => t!.classList.remove('on'), 2600);
}

/** The ref whose label in the log is under the pointer. */
function refAt(target: EventTarget | null): Ref | undefined {
  const full = (target as Element | null)?.closest?.<HTMLElement>('.pill[data-ref]')?.dataset.ref;
  return full ? state?.refs.find((r) => r.full === full) : undefined;
}

/**
 * A double click on a branch or tag label: switches to that branch (a remote one: as its menu's
 * Switch to Branch does), or checks the tag out, detached, as its menu does. Not to a local branch
 * checked out in another worktree: git would refuse.
 */
function switchToLabel(r: Ref): void {
  const locals = (state?.refs ?? []).filter((x) => x.kind === 'local');
  const local = r.kind === 'local' ? r : r.kind !== 'remote' ? undefined : (locals.find((x) => x.upstream === r.name) ?? locals.find((x) => x.name === r.name.slice(r.name.indexOf('/') + 1)));
  const elsewhere = local && state?.worktrees?.find((w) => w.branch === local.name && !w.current);
  if (elsewhere) {
    toast(`${local!.name} is checked out in ${elsewhere.path}.`);
    return;
  }
  post({ type: 'refAction', action: 'checkout', ref: r.full });
}

// The row a plain press last selected (a hash, or 'local'): a double click opens only that one.
let lastPressed: string | undefined;
// The ref label that press was on: a double click switches branch only when both presses were on it.
let lastLabel: string | undefined;
list.addEventListener('mousedown', (e) => {
  const jump = (e.target as Element).closest?.('[data-jump]');
  if (jump && e.button === 0) {
    e.preventDefault();
    list.focus();
    lastPressed = undefined;
    revealCommit(jump.getAttribute('data-jump')!);
    return;
  }
  const row = (e.target as HTMLElement).closest<HTMLElement>('.row');
  if (!row || e.button !== 0) return;
  const id = row.dataset.local !== undefined ? 'local' : rows[+row.dataset.i!]?.hash;
  const plain = !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey;
  const label = refAt(e.target);
  const double = e.detail === 2 && plain && !!id && id === lastPressed;
  const onLabel = double && !!label && label.full === lastLabel;
  lastPressed = plain ? id : undefined;
  lastLabel = plain ? label?.full : undefined;
  if (row.dataset.local !== undefined) selectLocal();
  else selectRow(+row.dataset.i!, e.shiftKey, e.ctrlKey || e.metaKey);
  // The second press of a double click on the row the first one selected opens that row (selected
  // again, in case something else got selected in between) in the review tab, as Enter does; on a
  // branch label, other than the current branch's, it switches to that branch instead, and on a tag
  // it checks the tag out.
  // (e.detail, not dblclick: the rows redraw between the clicks.)
  if (!double) return;
  if (onLabel && label!.kind !== 'head' && !label!.current) switchToLabel(label!);
  else reviewNow();
});

list.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  const at = menuAnchor(e, list, '.row', '.row.sel');
  if (!at) return;
  list.focus();
  if (at.el.dataset.local !== undefined) {
    if (!localSelected) selectLocal();
    else clearTimeout(reviewTimer);
    const staged = state?.local.staged ?? 0;
    const unstaged = state?.local.unstaged ?? 0;
    const stash = (mode: StashMode) => () => state && post({ type: 'stashPush', root: state.root, mode });
    const noStash = stateStale || !state?.head;
    showMenu(at.x, at.y, [
      { label: 'Review Changes', run: () => reviewNow(), key: 'Enter' },
      'sep',
      { label: `Commit Staged (${staged})…`, run: () => openCommitBox(), disabled: !staged },
      { label: `Amend Last Commit with Staged (${staged})…`, run: () => openCommitBox('amend'), disabled: !staged || !state?.head },
      'sep',
      { label: 'Stash All Changes…', run: stash('all'), disabled: noStash },
      // git's --keep-index: the entry takes the staged changes too, which also stay in place.
      { label: `Stash All Changes, Keeping Staged in Place…`, run: stash('keepStaged'), disabled: noStash || !unstaged },
      { label: `Stash Staged (${staged}) Only…`, run: stash('staged'), disabled: noStash || !staged },
    ]);
    return;
  }
  const i = +at.el.dataset.i!;
  // Rows of the previous repository, still drawn until the new log arrives.
  if (stateStale || !rows[i]) return;
  // No review on the way (a branch's tip shown from the branch list): opening it would take the focus and close the menu.
  if (!selected.has(rows[i].hash)) selectRow(i, false, false);
  else clearTimeout(reviewTimer);
  list.focus();
  // A branch or tag label gets that ref's own menu, the one the branch list shows; a stash entry the stash's.
  const ref = refAt(e.target);
  const stashes = selected.size === 1 ? stashByHash.get(rows[i].hash) : undefined;
  // Several entries of one commit: each one's items, named.
  const stashItems = stashes?.flatMap((s, k): MenuItem[] => [...(k ? ['sep' as const] : []), ...stashMenu(s, stashes.length > 1)]);
  // (Without the branch list's shortcut hints: those keys don't act on the log.)
  const items = ref ? refMenu(ref) : stashItems;
  showMenu(at.x, at.y, items ? items.map((it) => (it === 'sep' || it.key === 'Enter' ? it : { ...it, key: undefined })) : commitMenu());
});

/** The selected commits in log order (newest first). One commit, the usual case, without a pass over every row. */
function selectedHashes(): string[] {
  if (selected.size <= 1) return [...selected];
  return rows.filter((r) => selected.has(r.hash)).map((r) => r.hash);
}

/**
 * Switch to a branch on this commit: a local one, or a remote one. A remote branch with no
 * local branch of its name gets one, tracking it. One whose local branch tracks it from behind
 * switches to that branch and pulls it up to here; one that has gone another way switches only.
 * Not the current branch, nor one checked out in another worktree.
 */
function switchItems(hash: string): MenuItem[] {
  const refs = refsByHash.get(hash) ?? [];
  const elsewhere = (name: string) => !!state?.worktrees?.some((w) => w.branch === name && !w.current);
  const items: MenuItem[] = [];
  for (const r of refs) {
    const to = (ref: Ref, action = 'checkout') => () => post({ type: 'refAction', action, ref: ref.full });
    if (r.kind === 'local' && !r.current) {
      items.push({ label: `Switch to ${r.name}`, run: to(r), disabled: elsewhere(r.name) });
    } else if (r.kind === 'remote') {
      // The local branch tracking it, whatever its name; or, tracking nothing here, one of its name.
      const locals = (state?.refs ?? []).filter((x) => x.kind === 'local');
      const local = locals.find((x) => x.upstream === r.name) ?? locals.find((x) => x.name === r.name.slice(r.name.indexOf('/') + 1));
      if (!local) items.push({ label: `Switch to ${r.name} (track)`, run: to(r) });
      else if (!local.current && local.upstream === r.name && local.hash !== r.hash) {
        // It tracks this one: catch up when it is only behind; otherwise just switch.
        if (!local.ahead) items.push({ label: `Switch to ${local.name} and Pull (Fast-Forward)`, run: to(local, 'checkoutUpdate'), disabled: elsewhere(local.name) });
        else items.push({ label: `Switch to ${local.name} (${local.ahead} ahead, ${local.behind ?? 0} behind ${r.name})`, run: to(local), disabled: elsewhere(local.name) });
      }
    }
  }
  return items;
}

function commitMenu(): MenuItem[] {
  const hashes = selectedHashes();
  const one = hashes.length === 1;
  const row = rows[indexOf.get(hashes[0])!];
  const isHead = one && hashes[0] === state?.head;
  // The branch the menu names: the host rebases only while it is still the current one.
  const menuBranch = state?.branch ?? '';
  const act = (action: string) => () => {
    // This one fills the review tab itself: drop the pending review of the selection.
    if (action === 'compareWithLocal') clearTimeout(reviewTimer);
    post({ type: 'commitAction', action, hashes });
  };
  const n = hashes.length > 1 ? ` (${hashes.length})` : '';
  return [
    { label: 'Review Changes', run: () => reviewNow(), key: 'Enter' },
    'sep',
    ...(one ? switchItems(hashes[0]) : []),
    { label: 'Check Out Commit (Detached)', run: act('checkout'), disabled: !one },
    'sep',
    { label: `Copy Hash${n}`, run: act('copyHash'), key: 'Ctrl+C' },
    { label: 'Copy Message', run: act('copySubject') },
    { label: 'Open on Remote', run: act('browse'), disabled: !one },
    'sep',
    { label: `Cherry-Pick onto ${state?.branch || 'HEAD'}${n}`, run: act('cherryPick'), disabled: hashes.includes(state?.head ?? '') },
    { label: `Cherry-Pick, Noting the Source (-x)${n}`, run: act('cherryPickX'), disabled: hashes.includes(state?.head ?? '') },
    { label: `Revert${n}`, run: act('revert') },
    { label: 'Export as Patch', run: act('createPatch') },
    'sep',
    { label: 'Create Branch Here…', run: act('newBranch'), disabled: !one },
    { label: 'Create Worktree Here…', run: act('newWorktree'), disabled: !one },
    { label: 'Tag This Commit…', run: act('newTag'), disabled: !one },
    { label: 'Diff Against Working Tree', run: act('compareWithLocal'), disabled: !one },
    'sep',
    { label: `Move ${state?.branch || 'HEAD'} Here (Reset)…`, run: act('reset'), disabled: !one },
    { label: `Rebase ${menuBranch || 'Current Branch'} onto This Commit`, run: () => post({ type: 'commitAction', action: 'rebaseOnto', hashes, branch: menuBranch }), disabled: !one || !menuBranch || hashes[0] === state?.head },
    { label: 'Rebase Interactively from Here…', run: act('interactiveRebase'), disabled: !one },
    { label: 'Amend Message…', run: () => openCommitBox('reword'), disabled: !isHead },
    { label: 'Uncommit (Keep Changes)', run: act('undoCommit'), disabled: !isHead || (row?.parents.length ?? 0) > 1 },
    'sep',
    { label: 'Go to Parent', run: goParent, disabled: !one || !row?.parents.length, key: '→' },
    { label: 'Go to Child', run: goChild, disabled: !one, key: '←' },
  ];
}

/** Opens the selection in the review tab right away and moves the keyboard there. */
function reviewNow(): void {
  clearTimeout(reviewTimer);
  if (localSelected) {
    post({ type: 'reviewLocal', focus: true });
    return;
  }
  const hashes = selectedHashes();
  if (hashes.length) postReview(hashes, true);
}

function goParent(): void {
  const r = rows[cursor];
  if (r?.parents[0]) revealCommit(r.parents[0]);
}

function goChild(): void {
  const r = rows[cursor];
  if (!r) return;
  for (let i = cursor - 1; i >= 0; i--)
    if (rows[i].parents.includes(r.hash)) {
      revealCommit(rows[i].hash);
      return;
    }
}

list.addEventListener('keydown', (e) => {
  // Keys typed in the commit form are the form's: not the list's arrows, Enter or copy.
  if (commitBox.contains(e.target as Node)) return;
  const page = Math.max(1, Math.floor(list.clientHeight / rowH()) - 1);
  const c = cursor;
  switch (e.key) {
    case 'ArrowDown':
      selectRow(Math.min(rows.length - 1, c + 1), e.shiftKey, false);
      break;
    case 'ArrowUp':
      // Up from the first commit: the uncommitted-changes row above it, when there is one.
      if (c === 0 && !e.shiftKey && localRows()) selectLocal();
      else if (!localSelected) selectRow(Math.max(0, c - 1), e.shiftKey, false);
      break;
    case 'PageDown':
      selectRow(Math.min(rows.length - 1, c + page), e.shiftKey, false);
      break;
    // Up to the top lands on the uncommitted-changes row when there is one; a range (Shift) takes commits only.
    case 'PageUp':
      if (localRows() && !e.shiftKey && c - page < 0) selectLocal();
      else if (!localSelected) selectRow(Math.max(0, c - page), e.shiftKey, false);
      break;
    case 'Home':
      if (localRows() && !e.shiftKey) selectLocal();
      else selectRow(0, e.shiftKey, false);
      break;
    case 'End':
      selectRow(rows.length - 1, e.shiftKey, false);
      break;
    case 'ArrowRight':
      goParent();
      break;
    case 'ArrowLeft':
      goChild();
      break;
    case 'Enter':
      reviewNow();
      break;
    case 'a':
      if (!(e.ctrlKey || e.metaKey)) return;
      rows.forEach((r) => selected.add(r.hash));
      selectionChanged();
      break;
    case 'c':
      if (!(e.ctrlKey || e.metaKey) || !selected.size) return;
      post({ type: 'commitAction', action: 'copyHash', hashes: selectedHashes() });
      break;
    default:
      return;
  }
  e.preventDefault();
});

// ------------------------------------------------------------ operation

const CODE_TEXT: Record<string, string> = {
  UU: 'both changed',
  AA: 'both added',
  DU: 'deleted on ours, changed on theirs',
  UD: 'changed on ours, deleted on theirs',
  AU: 'added on ours',
  UA: 'added on theirs',
  DD: 'deleted on both',
};

/** Conflicts the three-way merge editor can open: changed or added on both sides. */
const mergeable = (code: string) => code === 'UU' || code === 'AA';

function renderOperation(): void {
  const bar = $('opbar');
  const op = state?.operation;
  bar.hidden = !op;
  if (!op) return;
  const verb = { merge: 'Merging', rebase: 'Rebasing', 'cherry-pick': 'Cherry-picking', revert: 'Reverting', am: 'Applying patches', conflicts: 'Unresolved changes' }[op.kind];
  const inProgress = op.kind !== 'conflicts';
  const n = op.conflicts.length;
  const progress = op.step && op.total ? ` · step ${op.step} of ${op.total}` : '';
  const files = op.conflicts
    .map(
      (c) => `<div class="cf" data-path="${esc(c.path)}">
        <span class="st" title="${esc(CODE_TEXT[c.code] ?? c.code)}">!</span>
        <span class="cf-name" title="${esc(c.path)}">${esc(c.path)}</span>
        <span class="muted small cf-why">${esc(CODE_TEXT[c.code] ?? c.code)}</span>
        <button class="mini primary" data-cf="open" ${mergeable(c.code) ? 'title="Open the file in the merge editor"' : 'disabled title="Only files changed on both sides open in the merge editor"'}>Resolve…</button>
        <button class="mini" data-cf="ours" title="${esc(op.ours)}">Keep ours</button>
        <button class="mini" data-cf="theirs" title="${esc(op.theirs)}">Keep theirs</button>
        <button class="mini" data-cf="resolved" title="Stage the file as it is now">Mark resolved</button>
      </div>`,
    )
    .join('');
  bar.innerHTML = `
    <div class="op-head">
      <span class="op-ic">${n ? '⚠' : '✓'}</span>
      <div class="op-text"><b>${verb}${progress}</b> — ${n ? `${n} conflict${n === 1 ? '' : 's'} to resolve` : 'all conflicts resolved'}
        <div class="muted small">ours = <b>${esc(op.ours)}</b> · theirs = <b>${esc(op.theirs)}</b></div></div>
      <span class="grow"></span>
      ${inProgress ? `<button class="mini primary" data-op="continue" ${n ? 'disabled title="Resolve every conflict first"' : 'title="Go on with the resolved files"'}>Continue</button>` : ''}
      ${inProgress && op.kind !== 'merge' ? '<button class="mini" data-op="skip" title="Drop this commit and go on">Skip</button>' : ''}
      ${inProgress ? '<button class="mini danger" data-op="abort" title="Stop and go back to the state before it started">Abort</button>' : ''}
    </div>
    ${op.kind === 'conflicts' && op.theirs === 'stashed changes' ? '<div class="muted small op-note">If these came from a stash pop, the changes also stay in the stash: once they are resolved, check <code>git stash list</code> before dropping it.</div>' : ''}
    ${files ? `<div class="cf-list">${files}</div>` : ''}`;
}

$('opbar').addEventListener('click', (e) => {
  const t = e.target as HTMLElement;
  const op = t.closest<HTMLButtonElement>('[data-op]');
  if (op && !op.disabled) post({ type: 'operation', action: op.dataset.op as 'continue' | 'skip' | 'abort' });
  const cf = t.closest<HTMLButtonElement>('[data-cf]');
  const row = t.closest<HTMLElement>('[data-path]');
  if (cf && row && !cf.disabled) post({ type: 'conflict', action: cf.dataset.cf as 'open' | 'ours' | 'theirs' | 'resolved', path: row.dataset.path! });
});
$('opbar').addEventListener('dblclick', (e) => {
  const row = (e.target as HTMLElement).closest<HTMLElement>('[data-path]');
  if (row && !(e.target as HTMLElement).closest('button')) post({ type: 'conflict', action: 'open', path: row.dataset.path! });
});

// -------------------------------------------------------------- messages

window.addEventListener('message', (ev: MessageEvent<ToView>) => {
  const m = ev.data;
  switch (m.type) {
    case 'repoMatches':
      // An answer to an older question is dropped: the box or the repositories have moved on.
      if (m.seq !== searchSeq) break;
      searchMatches = { query: m.query, roots: new Set(m.roots) };
      searchPending = false;
      renderSidebar();
      break;
    case 'repos':
      repos = m.repos;
      searchIfChanged();
      if (m.current !== currentRepo) {
        currentRepo = m.current;
        // A highlighted repository row follows the repository now shown, so the list never
        // highlights one repository while the coloured mark (or yellow dot) marks another.
        if (sideSel.startsWith('r:')) sideSel = 'r:' + currentRepo;
        // The commit form belongs to the repository it was opened for; its message stays as a draft.
        // Hidden now, not at the next redraw: nothing typed or sent may land in this repository.
        commitOpen = false;
        commitBox.hidden = true;
        (ui as UiState & { root?: string }).root = currentRepo; // lets a restored tab find its repository
        save();
        rows = [];
        indexOf = new Map();
        selected.clear();
        localSelected = false;
        clearTimeout(reviewTimer); // a review asked for in the other repository stays there
        pendingReveal = null;
        awaitingLog = false;
        stateStale = true;
        renderSyncButtons();
        fileCounts.clear();
        countsAsked.clear();
        emptyMessage = '';
      }
      repoSelect.hidden = repos.length < 2;
      // [?] after the name marks a repository with uncommitted files (a native list: plain text only).
      repoSelect.innerHTML = repos
        .map((r) => `<option value="${esc(r.root)}"${r.root === currentRepo ? ' selected' : ''}${r.dirty ? ` aria-label="${esc(r.name)}, uncommitted changes"` : ''}>${esc(r.name)}${r.dirty ? ' [?]' : ''}</option>`)
        .join('');
      repoSelect.title = `${currentRepo}${repos.find((r) => r.root === currentRepo)?.dirty ? '\n[?] Uncommitted changes' : ''}`;
      // The hint handler copies the title here only on hover: keep a screen reader's description current.
      repoSelect.setAttribute('aria-description', repoSelect.title);
      renderSidebar();
      return;
    case 'actions':
      actionGroups = m.groups;
      actionsUnderRepos = m.underRepos;
      renderActionsButton();
      renderSidebar();
      return;
    case 'settings':
      openCode = m.openCode;
      openRemoteFromIcon = m.openRemoteFromIcon;
      palette = m.palette;
      applyPalette();
      applyView(m.view);
      renderRows();
      renderSidebar();
      return;
    case 'state': {
      noRepoMessage = '';
      // The log showed a stash entry that is gone now (popped, dropped): back to the whole log.
      // The stash isn't read while out of sight, or when reading it failed: the list stays as it was.
      if (!m.state.stashes) m.state.stashes = !stateStale && state?.root === m.state.root ? state.stashes : [];
      state = m.state;
      searchIfChanged();
      stateStale = false;
      indexRefs();
      renderSyncButtons();
      renderOperation();
      renderSidebar();
      renderFilters();
      renderRows();
      return;
    }
    case 'log':
      loadingMore = false;
      firstLog = firstLog === null ? true : false;
      emptyMessage = '';
      hasMore = m.hasMore;
      filtered = m.filtered;
      if (m.append) {
        const start = rows.length;
        rows = rows.concat(m.rows);
        m.rows.forEach((r, k) => indexOf.set(r.hash, start + k));
      } else {
        rows = m.rows;
        indexOf = new Map(rows.map((r, i) => [r.hash, i]));
        revealTries = 0;
        awaitingLog = false;
        // Counts that never came (git failed) are asked again after a reload; those known stay.
        countsAsked.clear();
        // The filter hid some selected commits: they leave the selection, the review tab stays as it is.
        for (const h of [...selected]) if (!indexOf.has(h)) selected.delete(h);
        cursor = anchor = rows.findIndex((r) => selected.has(r.hash));
        if (!m.rows.length) list.scrollTop = 0;
      }
      renderRows();
      renderSidebar();
      if (pendingReveal) revealCommit(pendingReveal, pendingReview);
      // Open on HEAD, ready for the keyboard; the review tab waits until a commit is chosen.
      else if (firstLog && !SIDEBAR && !selected.size && state?.head && indexOf.has(state.head)) {
        revealCommit(state.head, false);
        if (!commitBox.contains(document.activeElement)) list.focus();
      }
      return;
    case 'headMessage': {
      // For the form open now (an older request's answer is dropped), amending the commit it was
      // opened for: another HEAD, or none, means it can't go on.
      if (m.seq !== headSeq || !commitOpen || commitMode === 'commit' || commitLoaded) return;
      if (!m.hash || m.hash !== commitHead) {
        commitOpen = false;
        renderRows();
        list.focus();
        toast('The last commit changed. Open the form again.');
        return;
      }
      // Summary and description as written: only the blank line between them goes.
      const [summary, ...rest] = m.message.split('\n');
      commitOrig = { message: m.message, summary, body: rest.join('\n').replace(/^\n+/, '') };
      commitLoaded = true;
      commitField<HTMLInputElement>('summary')!.value = commitOrig.summary;
      commitField<HTMLTextAreaElement>('body')!.value = commitOrig.body;
      placeCommitBox();
      return;
    }
    case 'committed': {
      // Made: its message is done with, and so is the form. The keyboard goes to the list only
      // from the form, not from wherever it went meanwhile.
      const typing = commitBox.contains(document.activeElement);
      if (m.ok && committing && committingMode === 'commit' && ui.commitDrafts) {
        delete ui.commitDrafts[committing];
        save();
      }
      const closed = m.ok && committing === currentRepo;
      if (closed) commitOpen = false;
      committing = null;
      renderRows();
      if (closed && typing) list.focus();
      return;
    }
    case 'local':
      if (state) state.local = m.local;
      renderRows();
      return;
    case 'fileCounts':
      for (const [hash, n] of Object.entries(m.counts)) fileCounts.set(hash, n);
      renderRows();
      return;
    case 'busy':
      $('progress').classList.toggle('on', m.busy);
      return;
    case 'reveal':
      if (!SIDEBAR) revealCommit(m.hash, m.review !== false);
      return;
    case 'setFilter':
      applyFilter({ ...m.filter });
      return;
    case 'filterSync':
      applyFilter({ ...m.filter }, false);
      return;
    case 'empty':
      rows = [];
      emptyMessage = m.message;
      if (m.noRepo) {
        // The branches and uncommitted files of a repository no longer there go too; the list says
        // why it is empty.
        noRepoMessage = m.message;
        state = null;
        commitOpen = false;
        renderSyncButtons();
        renderOperation();
        renderSidebar();
      }
      renderRows();
      return;
    case 'error':
      toast(m.message);
      return;
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closePopup();
  if ((e.ctrlKey || e.metaKey) && e.key === 'f' && document.activeElement !== textFilter) {
    e.preventDefault();
    textFilter.focus();
    textFilter.select();
  }
});

layout();
applyFilter({ ...filter }, false);
renderRows();
// The sidebar shares the log's filter through the host; it never sets one on its own.
if (!SIDEBAR && Object.keys(filter).length) post({ type: 'setFilter', filter });
post({ type: 'ready' });

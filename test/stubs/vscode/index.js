// Stand-in for the 'vscode' module (resolved through NODE_PATH): just enough of the VS Code API to drive the extension host code in node.
const path = require('path');
const log = (globalThis.__vscodeLog = []);
const answers = (globalThis.__answers = []); // queued replies for input boxes / pickers / modals
class Uri {
  constructor(o) { Object.assign(this, { scheme: 'file', path: '', query: '', ...o }); }
  get fsPath() { return this.path; }
  static file(p) { return new Uri({ scheme: 'file', path: p }); }
  static from(o) { return new Uri(o); }
  static parse(s) { return new Uri({ scheme: 'https', path: s }); }
  static joinPath(u, ...ps) { return new Uri({ ...u, path: path.join(u.path, ...ps) }); }
  with(o) { return new Uri({ ...this, ...o }); }
  toString() { return `${this.scheme}:${this.path}${this.query ? '?' + this.query : ''}`; }
}
const ev = () => () => ({ dispose() {} });
const reply = (kind, ...args) => { log.push([kind, ...args]); return Promise.resolve(answers.length ? answers.shift() : undefined); };
const providers = (globalThis.__providers = {});
const commands = (globalThis.__commands = {});
let clip = '';
const tabGroups = { all: [], activeTabGroup: { activeTab: undefined }, close: () => Promise.resolve(true), onDidChangeTabs: ev(), onDidChangeTabGroups: ev() };
class EventEmitter {
  constructor() { this.listeners = []; this.event = (f) => (this.listeners.push(f), { dispose: () => (this.listeners = this.listeners.filter((g) => g !== f)) }); }
  fire(e) { this.listeners.forEach((f) => f(e)); }
  dispose() {}
}
module.exports = {
  Uri,
  EventEmitter,
  version: '1.106.0',
  CommentMode: { Editing: 0, Preview: 1 },
  CommentThreadCollapsibleState: { Collapsed: 0, Expanded: 1 },
  // The review comments' controller, with the threads it made (globalThis.__commentController).
  comments: {
    createCommentController: (id, label) => (globalThis.__commentController = {
      id, label, threads: [],
      createCommentThread(uri, range, comments) { const t = { uri, range, comments, dispose() { t.disposed = true; } }; this.threads.push(t); return t; },
      dispose() {},
    }),
  },
  RelativePattern: class { constructor(b, p) { this.base = b; this.pattern = p; } },
  ProgressLocation: { Notification: 15 },
  ColorThemeKind: { Light: 1, Dark: 2, HighContrast: 3, HighContrastLight: 4 },
  FileType: { File: 1, Directory: 2 },
  ThemeColor: class { constructor(id) { this.id = id; } },
  MarkdownString: class { constructor(v = '') { this.value = v; } appendMarkdown(t) { this.value += t; return this; } },
  Range: class { constructor(a, b, c, d) { Object.assign(this, { a, b, c, d, start: { line: a, character: b }, end: { line: c, character: d } }); } },
  StatusBarAlignment: { Left: 1, Right: 2 },
  ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
  ViewColumn: { Active: -1, Beside: -2 },
  workspace: {
    workspaceFolders: globalThis.__folders,
    // UTF-8 only: VS Code also honours files.encoding.
    decode: (bytes) => Promise.resolve(Buffer.from(bytes).toString('utf8')),
    // globalThis.__config: settings a test wants, keyed without the 'git-spirit.' prefix (others in full).
    // update() writes there too and logs ['config', key, value, target].
    getConfiguration: (section) => {
      const key = (k) => (section && section !== 'git-spirit' ? `${section}.${k}` : k);
      const has = (k) => !!globalThis.__config && key(k) in globalThis.__config;
      return {
        get: (k, d) => (has(k) ? globalThis.__config[key(k)] : d),
        // globalThis.__workspaceConfig: the workspace's own values, in full keys.
        inspect: (k) => ({ globalValue: has(k) ? globalThis.__config[key(k)] : undefined, workspaceValue: globalThis.__workspaceConfig?.[key(k)] }),
        update: (k, v, target) => {
          globalThis.__config ??= {};
          if (v === undefined) delete globalThis.__config[key(k)];
          else globalThis.__config[key(k)] = v;
          log.push(['config', key(k), v, target]);
          return Promise.resolve();
        },
      };
    },
    onDidChangeWorkspaceFolders: ev(),
    onDidChangeConfiguration: ev(),
    onDidChangeTextDocument: ev(),
    onDidCloseTextDocument: ev(),
    onDidSaveTextDocument: ev(),
    textDocuments: [],
    asRelativePath: (p) => String(p),
    createFileSystemWatcher: () => ({ onDidChange: ev(), onDidCreate: ev(), onDidDelete: ev(), dispose() {} }),
    registerTextDocumentContentProvider: (s, p) => ((providers[s] = p), { dispose() {} }),
    fs: { stat: (u) => require('fs').promises.stat(u.fsPath).then((st) => ({ type: st.isDirectory() ? 2 : 1 })), readFile: (u) => require('fs').promises.readFile(u.fsPath).then((b) => new Uint8Array(b)), delete: (u) => require('fs').promises.rm(u.fsPath) },
    // A file:// document has its lines, enough for a review comment on them.
    openTextDocument: (o) => {
      log.push(['openTextDocument', o]);
      if (!(o instanceof Uri) || o.scheme !== 'file') return Promise.resolve(o);
      const lines = require('fs').readFileSync(o.fsPath, 'utf8').split('\n');
      return Promise.resolve({ uri: o, lineCount: lines.length, lineAt: (i) => ({ text: lines[i] }) });
    },
  },
  window: {
    registerWebviewViewProvider: (id, p) => ((providers[id] = p), { dispose() {} }),
    registerWebviewPanelSerializer: (id, s) => ((providers['serializer:' + id] = s), { dispose() {} }),
    showErrorMessage: (...a) => reply('error', ...a),
    showWarningMessage: (m, o, ...items) => reply('warning', m, ...items),
    showInformationMessage: (...a) => reply('info', ...a),
    showInputBox: (o) => reply('input', o.prompt),
    showQuickPick: (items, o) => reply('quickPick', o?.title).then((a) => (typeof a === 'number' ? items[a] : a)),
    showOpenDialog: () => reply('openDialog'),
    showTextDocument: (d) => (log.push(['showTextDocument', String(d)]), Promise.resolve()),
    withProgress: (o, f) => (log.push(['progress', o.title]), f({ report() {} }, { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) })),
    setStatusBarMessage: (m) => log.push(['status', m]),
    createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
    createTextEditorDecorationType: () => ({ dispose() {} }),
    onDidChangeVisibleTextEditors: ev(),
    onDidChangeActiveColorTheme: ev(),
    onDidChangeWindowState: ev(),
    state: { focused: true },
    onDidChangeActiveTextEditor: ev(),
    activeTextEditor: undefined,
    activeColorTheme: { kind: 2 },
    visibleTextEditors: [],
    createOutputChannel: () => Object.fromEntries(['trace', 'debug', 'info', 'warn', 'error', 'appendLine', 'show', 'dispose'].map((k) => [k, () => {}])),
    createWebviewPanel: (id, title) => {
      const listeners = [];
      const panel = (globalThis.__panel = {
        title,
        visible: true,
        reveal() {},
        onDidChangeViewState: () => ({ dispose() {} }),
        onDidDispose: (f) => (listeners.push(f), { dispose() {} }),
        dispose: () => listeners.forEach((f) => f()),
        webview: { options: {}, html: '', cspSource: '', asWebviewUri: (u) => u, sent: [], postMessage(m) { this.sent.push(m); }, onDidReceiveMessage: () => ({ dispose() {} }) },
      });
      return panel;
    },
    createTerminal: (o) => ({ show() {}, sendText: (t) => log.push(['terminal', t]) }),
    tabGroups,
  },
  // globalThis.__githubSession: the GitHub sign-in a test wants; none by default.
  authentication: {
    getSession: (provider, scopes, o) => (log.push(['getSession', provider, scopes.join(' '), JSON.stringify(o)]), Promise.resolve(globalThis.__githubSession)),
    onDidChangeSessions: ev(),
  },
  commands: {
    registerCommand: (id, f) => ((commands[id] = f), { dispose() {} }),
    // globalThis.__builtinCommands: VS Code's own commands a test wants to exist.
    getCommands: () => Promise.resolve([...Object.keys(commands), ...(globalThis.__builtinCommands ?? [])]),
    executeCommand: (id, ...a) => {
      // The review tab's title and files, as given; the log keeps them only as text.
      // Like VS Code, the changes editor opens as the active tab, titled as asked.
      if (id === 'vscode.changes') {
        globalThis.__changes = { title: a[0], resources: a[1] };
        tabGroups.activeTabGroup.activeTab = { label: a[0], isActive: true };
      }
      log.push(['command', id, ...a.map((x) => (x && typeof x === 'object' && !(x instanceof Uri) ? JSON.stringify(x) : String(x)))]);
      return Promise.resolve();
    },
  },
  extensions: { getExtension: () => undefined, onDidChange: ev() },
  env: { shell: '/bin/bash', clipboard: { writeText: (t) => ((clip = t), Promise.resolve()), readText: () => Promise.resolve(clip) }, openExternal: (u) => log.push(['openExternal', String(u)]) },
};

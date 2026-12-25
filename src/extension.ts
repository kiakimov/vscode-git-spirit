import * as vscode from 'vscode';
import { BlameAnnotations } from './blame';
import type { ReviewComment } from './comments';
import { RevisionContentProvider, SCHEME } from './content';
import { LogViewProvider } from './view';

export function activate(ctx: vscode.ExtensionContext): void {
  const provider = new LogViewProvider(ctx);
  const content = new RevisionContentProvider(() => provider.gitBin());
  provider.onIndexChanged = (root) => content.indexChanged(root);
  ctx.subscriptions.push(
    provider,
    // The side bar view is rebuilt from the host's state when shown again, so it doesn't keep a
    // renderer process alive while hidden. Log tabs do (scroll and selection).
    vscode.window.registerWebviewViewProvider('git-spirit.branches', provider),
    content,
    vscode.workspace.registerTextDocumentContentProvider(SCHEME, content),
    vscode.commands.registerCommand('git-spirit.openEditor', (root?: unknown) => provider.openInEditor(typeof root === 'string' ? root : undefined)),
    vscode.commands.registerCommand('git-spirit.refresh', () => provider.reload()),
    // The repository list's menu, elsewhere: the side bar's title (one repository) and the log tab's "…" menu.
    vscode.commands.registerCommand('git-spirit.sidebar.openRemote', () => provider.repoAction('openRemote', 'sidebar')),
    vscode.commands.registerCommand('git-spirit.sidebar.newOpenCodeChat', () => provider.repoAction('openCodeChat', 'sidebar')),
    vscode.commands.registerCommand('git-spirit.logTab.showBranches', () => provider.repoAction('showBranches', 'logTab')),
    vscode.commands.registerCommand('git-spirit.logTab.openRemote', () => provider.repoAction('openRemote', 'logTab')),
    vscode.commands.registerCommand('git-spirit.logTab.color', () => provider.repoAction('color', 'logTab')),
    vscode.commands.registerCommand('git-spirit.logTab.reveal', () => provider.repoAction('reveal', 'logTab')),
    // The log tab's "…" menu passes no repository: the chat starts in the tab's own.
    vscode.commands.registerCommand('git-spirit.newOpenCodeChat', () => provider.newOpenCodeChat()),
    vscode.commands.registerCommand('git-spirit.fileHistory', (uri?: vscode.Uri) => provider.showFileHistory(uri)),
    vscode.commands.registerCommand('git-spirit.openRevision', (uri?: vscode.Uri) => provider.openRevision(uri)),
    vscode.commands.registerCommand('git-spirit.restoreRevision', (uri?: vscode.Uri) => provider.restoreRevision(uri)),
    vscode.commands.registerCommand('git-spirit.cherryPickFile', (uri?: vscode.Uri) => provider.cherryPickFile(uri)),
    // The uncommitted changes in the review tab: per-file actions and review comments, as in Flat Review.
    vscode.commands.registerCommand('git-spirit.stageFile', (uri?: unknown) => provider.stageFile(uri)),
    vscode.commands.registerCommand('git-spirit.unstageFile', (uri?: unknown) => provider.unstageFile(uri)),
    vscode.commands.registerCommand('git-spirit.discardFile', (uri?: unknown) => provider.discardFile(uri)),
    vscode.commands.registerCommand('git-spirit.openWorkingFile', (uri?: unknown) => provider.openWorkingFile(uri)),
    vscode.commands.registerCommand('git-spirit.commentOnFile', (uri?: unknown) => provider.commentOnFile(uri)),
    vscode.commands.registerCommand('git-spirit.addComment', (reply: vscode.CommentReply) => provider.comments.add(reply)),
    vscode.commands.registerCommand('git-spirit.cancelNewComment', (reply: vscode.CommentReply) => reply.thread.dispose()),
    vscode.commands.registerCommand('git-spirit.editComment', (comment: ReviewComment) => provider.comments.edit(comment)),
    vscode.commands.registerCommand('git-spirit.saveComment', (comment: ReviewComment) => provider.comments.save(comment)),
    vscode.commands.registerCommand('git-spirit.cancelEditComment', (comment: ReviewComment) => provider.comments.cancelEdit(comment)),
    vscode.commands.registerCommand('git-spirit.deleteComment', (comment: ReviewComment) => provider.comments.delete(comment)),
    vscode.commands.registerCommand('git-spirit.lineHistory', () => provider.showLineHistory()),
    vscode.commands.registerCommand('git-spirit.revealCommit', (root: unknown, hash: unknown) => typeof root === 'string' && typeof hash === 'string' && provider.revealCommit(root, hash)),
    // The review tab's own collapse/expand toggle. The toolbar's arguments name its editor group:
    // without them VS Code's command acts on the active editor, which may be another group's.
    vscode.commands.registerCommand('git-spirit.collapseAllDiffs', (...args: unknown[]) => vscode.commands.executeCommand('multiDiffEditor.collapseAll', ...args)),
    vscode.commands.registerCommand('git-spirit.expandAllDiffs', (...args: unknown[]) => vscode.commands.executeCommand('multiDiffEditor.expandAll', ...args)),
    vscode.commands.registerCommand('git-spirit.wrapDiffLines', () => setDiffWordWrap(true)),
    vscode.commands.registerCommand('git-spirit.unwrapDiffLines', () => setDiffWordWrap(false)),
  );
  // Log tabs come back after a window reload.
  ctx.subscriptions.push(
    vscode.window.registerWebviewPanelSerializer('git-spirit.editor', {
      deserializeWebviewPanel: async (panel, state) => provider.restoreEditor(panel, state),
    }),
  );
  const blame = new BlameAnnotations(() => provider.gitBin(), provider.log);
  ctx.subscriptions.push(blame, vscode.commands.registerCommand('git-spirit.toggleBlame', (uri?: vscode.Uri) =>
    blame.toggle(uri instanceof vscode.Uri ? vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === uri.toString()) : undefined)));

  void provider.discover();

  // A way in that doesn't depend on finding the side bar view.
  const item = vscode.window.createStatusBarItem('git-spirit.status', vscode.StatusBarAlignment.Left, -100);
  item.name = 'Git Spirit';
  // VS Code's own Source Control icon: Git Spirit's mark everywhere.
  item.text = '$(source-control) Git Spirit';
  item.tooltip = 'Open the Git Spirit log in an editor tab';
  item.command = 'git-spirit.openEditor';
  // Only in windows that have a repository (nested ones count: Git Spirit's own count, not the
  // workspace folders), and only if the user wants it.
  const sync = () => {
    if (vscode.workspace.getConfiguration('git-spirit').get('statusBar', true) && provider.repoCount > 0) item.show();
    else item.hide();
  };
  sync();
  provider.onReposChanged = sync;
  ctx.subscriptions.push(
    item,
    vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration('git-spirit') && sync()),
  );
}

/**
 * Wraps long lines in diffs, or stops, so the review tab needs no horizontal scrolling. VS Code
 * has no such option for one tab: this sets the user's diffEditor.wordWrap, for every diff.
 * A workspace's own value would win, and is the project's: it is left alone, and said so.
 */
async function setDiffWordWrap(on: boolean): Promise<void> {
  const config = vscode.workspace.getConfiguration('diffEditor');
  const own = config.inspect('wordWrap');
  if (own?.workspaceValue !== undefined || own?.workspaceFolderValue !== undefined) {
    vscode.window.showInformationMessage(`This workspace's settings set diffEditor.wordWrap to "${own.workspaceFolderValue ?? own.workspaceValue}". Change it there.`);
    return;
  }
  await config.update('wordWrap', on ? 'on' : 'off', vscode.ConfigurationTarget.Global);
}

export function deactivate(): void {}

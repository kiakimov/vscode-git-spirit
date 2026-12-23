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
    vscode.window.registerWebviewViewProvider('gitmetro.branches', provider),
    content,
    vscode.workspace.registerTextDocumentContentProvider(SCHEME, content),
    // gitmetro.show opened the bottom panel, which is gone: kept so keybindings to it open the log tab.
    vscode.commands.registerCommand('gitmetro.show', () => provider.openInEditor()),
    vscode.commands.registerCommand('gitmetro.openEditor', (root?: unknown) => provider.openInEditor(typeof root === 'string' ? root : undefined)),
    vscode.commands.registerCommand('gitmetro.refresh', () => provider.reload()),
    // The log tab's "…" menu passes no repository: the chat starts in the tab's own.
    vscode.commands.registerCommand('gitmetro.newOpenCodeChat', () => provider.newOpenCodeChat()),
    vscode.commands.registerCommand('gitmetro.fileHistory', (uri?: vscode.Uri) => provider.showFileHistory(uri)),
    vscode.commands.registerCommand('gitmetro.openRevision', (uri?: vscode.Uri) => provider.openRevision(uri)),
    vscode.commands.registerCommand('gitmetro.restoreRevision', (uri?: vscode.Uri) => provider.restoreRevision(uri)),
    vscode.commands.registerCommand('gitmetro.cherryPickFile', (uri?: vscode.Uri) => provider.cherryPickFile(uri)),
    // The uncommitted changes in the review tab: per-file actions and review comments, as in Flat Review.
    vscode.commands.registerCommand('gitmetro.stageFile', (uri?: unknown) => provider.stageFile(uri)),
    vscode.commands.registerCommand('gitmetro.unstageFile', (uri?: unknown) => provider.unstageFile(uri)),
    vscode.commands.registerCommand('gitmetro.discardFile', (uri?: unknown) => provider.discardFile(uri)),
    vscode.commands.registerCommand('gitmetro.openWorkingFile', (uri?: unknown) => provider.openWorkingFile(uri)),
    vscode.commands.registerCommand('gitmetro.commentOnFile', (uri?: unknown) => provider.commentOnFile(uri)),
    vscode.commands.registerCommand('gitmetro.addComment', (reply: vscode.CommentReply) => provider.comments.add(reply)),
    vscode.commands.registerCommand('gitmetro.cancelNewComment', (reply: vscode.CommentReply) => reply.thread.dispose()),
    vscode.commands.registerCommand('gitmetro.editComment', (comment: ReviewComment) => provider.comments.edit(comment)),
    vscode.commands.registerCommand('gitmetro.saveComment', (comment: ReviewComment) => provider.comments.save(comment)),
    vscode.commands.registerCommand('gitmetro.cancelEditComment', (comment: ReviewComment) => provider.comments.cancelEdit(comment)),
    vscode.commands.registerCommand('gitmetro.deleteComment', (comment: ReviewComment) => provider.comments.delete(comment)),
    vscode.commands.registerCommand('gitmetro.lineHistory', () => provider.showLineHistory()),
    vscode.commands.registerCommand('gitmetro.revealCommit', (root: unknown, hash: unknown) => typeof root === 'string' && typeof hash === 'string' && provider.revealCommit(root, hash)),
    // The review tab's own collapse/expand toggle. The toolbar's arguments name its editor group:
    // without them VS Code's command acts on the active editor, which may be another group's.
    vscode.commands.registerCommand('gitmetro.collapseAllDiffs', (...args: unknown[]) => vscode.commands.executeCommand('multiDiffEditor.collapseAll', ...args)),
    vscode.commands.registerCommand('gitmetro.expandAllDiffs', (...args: unknown[]) => vscode.commands.executeCommand('multiDiffEditor.expandAll', ...args)),
    vscode.commands.registerCommand('gitmetro.wrapDiffLines', () => setDiffWordWrap(true)),
    vscode.commands.registerCommand('gitmetro.unwrapDiffLines', () => setDiffWordWrap(false)),
  );
  // Log tabs come back after a window reload.
  ctx.subscriptions.push(
    vscode.window.registerWebviewPanelSerializer('gitmetro.editor', {
      deserializeWebviewPanel: async (panel, state) => provider.restoreEditor(panel, state),
    }),
  );
  const blame = new BlameAnnotations(() => provider.gitBin(), provider.log);
  ctx.subscriptions.push(blame, vscode.commands.registerCommand('gitmetro.toggleBlame', (uri?: vscode.Uri) =>
    blame.toggle(uri instanceof vscode.Uri ? vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === uri.toString()) : undefined)));

  void provider.discover();

  // A way in that doesn't depend on finding the side bar view.
  const item = vscode.window.createStatusBarItem('gitmetro.status', vscode.StatusBarAlignment.Left, -100);
  item.name = 'GitMetro';
  // VS Code's own Source Control icon: GitMetro's mark everywhere.
  item.text = '$(source-control) GitMetro';
  item.tooltip = 'Open the GitMetro log in an editor tab';
  item.command = 'gitmetro.openEditor';
  // Only in windows that have a repository (nested ones count: GitMetro's own count, not the
  // workspace folders), and only if the user wants it.
  const sync = () => {
    if (vscode.workspace.getConfiguration('gitmetro').get('statusBar', true) && provider.repoCount > 0) item.show();
    else item.hide();
  };
  sync();
  provider.onReposChanged = sync;
  ctx.subscriptions.push(
    item,
    vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration('gitmetro') && sync()),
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

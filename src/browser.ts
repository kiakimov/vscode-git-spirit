import * as vscode from 'vscode';

/** VS Code's integrated browser; older VS Code versions have none. */
const INTEGRATED_BROWSER = 'workbench.action.browser.open';

/**
 * Opens a web page in VS Code's integrated browser when this VS Code has one, otherwise as VS Code
 * opens links (the system's browser). A string, not a Uri, either way: VS Code would decode and
 * re-encode a Uri's escapes (a '#' in a branch name).
 */
export async function openWebPage(url: string): Promise<void> {
  const integrated = (await vscode.commands.getCommands(true)).includes(INTEGRATED_BROWSER);
  await vscode.commands.executeCommand(integrated ? INTEGRATED_BROWSER : 'vscode.open', url);
}

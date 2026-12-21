import { realpathSync } from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { Git, INDEX, isSafeRev } from './git';

export const SCHEME = 'gitmetro';
/** Stands for the working tree on the right-hand side of a diff. */
export const WORKTREE = 'WORKTREE';

interface Query {
  root: string;
  ref: string;
  /** The file, from the repository root. */
  file?: string;
  /** The right side of a review diff: what it is compared with, so its change can be cherry-picked. */
  change?: Change;
}

/** A file's change in the review tab: from `base`, and from `renamedFrom` when the file was renamed. */
export interface Change {
  base: string;
  renamedFrom?: string;
}

export function revUri(root: string, ref: string, file: string, change?: Change): vscode.Uri {
  if (ref === WORKTREE) return vscode.Uri.file(path.join(root, file));
  const q: Query = change ? { root, ref, file, change } : { root, ref, file };
  // The working copy's own path, as VS Code's Git does: the editor picks the language from it, and
  // a diff against the working copy (or between two versions) shows one file, not a rename.
  return vscode.Uri.file(path.join(root, file)).with({ scheme: SCHEME, query: JSON.stringify(q) });
}

function real(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

/** Workspace folders' real paths, worked out once each: a review tab asks about hundreds of files. */
const realFolders = new Map<string, string>();
function realFolder(p: string): string {
  let r = realFolders.get(p);
  if (r === undefined) realFolders.set(p, (r = real(p)));
  return r;
}

export class RevisionContentProvider implements vscode.TextDocumentContentProvider {
  constructor(private readonly gitBin: () => string) {}

  /**
   * Anyone can hand VS Code a URI with this scheme (a link in a document, another
   * extension), so only serve repositories that are open in the workspace.
   */
  async provideTextDocumentContent(uri: vscode.Uri, token?: vscode.CancellationToken): Promise<string> {
    let q: Query;
    try {
      q = JSON.parse(uri.query) as Query;
    } catch {
      return '';
    }
    // A revision, or the index (what is staged).
    if (typeof q.root !== 'string' || typeof q.ref !== 'string' || (q.ref !== INDEX && !isSafeRev(q.ref))) return '';
    // Compare real paths: a workspace opened through a symlink (or macOS's /var -> /private/var)
    // still owns the repository git reports.
    const root = real(q.root);
    const inWorkspace = (vscode.workspace.workspaceFolders ?? []).some((f) => {
      const folder = realFolder(f.uri.fsPath);
      const inside = (from: string, to: string) => {
        const rel = path.relative(from, to);
        return !rel.startsWith('..') && !path.isAbsolute(rel);
      };
      return inside(root, folder) || inside(folder, root);
    });
    if (!inWorkspace) return '';
    const file = typeof q.file === 'string' ? q.file : uri.path.slice(1);
    return limited(() => new Git(q.root, this.gitBin()).show(q.ref, file), token);
  }
}

/** File versions loading at once: the review tab asks for every file of a commit together. */
const MAX_LOADS = 6;
let loads = 0;
const waiting: (() => void)[] = [];

/**
 * Runs a load when one of MAX_LOADS slots is free; a finished load hands its slot to the next.
 * A load VS Code no longer wants (its tab closed or replaced) is skipped when its turn comes.
 */
async function limited(load: () => Promise<string>, token?: vscode.CancellationToken): Promise<string> {
  if (loads < MAX_LOADS) loads++;
  else await new Promise<void>((resolve) => waiting.push(resolve));
  try {
    if (token?.isCancellationRequested) return '';
    return await load();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else loads--;
  }
}

export function shortRef(ref: string): string {
  if (!ref) return 'empty';
  if (ref === WORKTREE) return 'Local';
  return /^[0-9a-f]{40}$/.test(ref) ? ref.slice(0, 8) : ref;
}

import { existsSync, realpathSync } from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { Git, INDEX, isSafeRev } from './git';

export const SCHEME = 'git-spirit';
/** Stands for the working tree on the right-hand side of a diff. */
export const WORKTREE = 'WORKTREE';

interface Query {
  root: string;
  ref: string;
  /** The file, from the repository root. */
  file?: string;
  /** The right side of a review diff: what it is compared with, so its change can be cherry-picked. */
  change?: Change;
  /**
   * A side of the uncommitted changes: the staged diff (HEAD to the index) or the unstaged one (the
   * index to the working tree). The index is a side of both: two documents, so a comment knows its diff.
   */
  layer?: Layer;
}

/** Uncommitted changes as git keeps them: staged (HEAD to the index), or not (the index to the working tree). */
export type Layer = 'staged' | 'unstaged';

/** A file's change in the review tab: from `base`, and from `renamedFrom` when the file was renamed. */
export interface Change {
  base: string;
  renamedFrom?: string;
}

export function revUri(root: string, ref: string, file: string, change?: Change, layer?: Layer): vscode.Uri {
  if (ref === WORKTREE) return vscode.Uri.file(path.join(root, file));
  const q: Query = { root, ref, file, ...(change ? { change } : {}), ...(layer ? { layer } : {}) };
  // The working copy's own path, as VS Code's Git does (a staged version's differs, see ownPath): the
  // editor picks the language from it, and a diff against the working copy (or between two
  // versions) shows one file, not a rename.
  return vscode.Uri.file(ownPath(root, file, layer)).with({ scheme: SCHEME, query: JSON.stringify(q) });
}

/**
 * A version's path: the working copy's, or for the staged changes "[staged] <name>" in a folder
 * named after the repository's, beside it. VS Code orders the review tab's files by path: the
 * staged ones come after all the others, and the name, which a narrow tab never cuts, says staged.
 * (A language known by the whole file name, a Dockerfile, isn't recognised there: the extension is.)
 */
function ownPath(root: string, file: string, layer?: unknown): string {
  if (layer !== 'staged') return path.join(root, file);
  return path.join(`${path.resolve(root)} (staged)`, path.dirname(file), `[staged] ${path.basename(file)}`);
}

/** A file version's repository, revision, file and raw query, read from a URI Git Spirit made. */
export interface Revision {
  root: string;
  ref: string;
  file: string;
  query: Record<string, unknown>;
}

/** A path inside a repository: relative, no '..' with either separator, no NUL. */
export function isRepoPath(p: unknown): p is string {
  return typeof p === 'string' && !!p && !p.includes('\0') && !path.isAbsolute(p) && !/^[a-zA-Z]:/.test(p) && !p.split(/[\\/]/).includes('..');
}

/** A URI path with its drive letter in lower case, as VS Code writes it when it stores a URI. */
export const driveCase = (p: string) => p.replace(/^\/([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}:`);

/**
 * Reads a file version's URI. Anyone can make one (a link in a document, another extension): the
 * revision must be one (or the index), the file a path inside the repository, and the URI's path
 * the file's own, so what an editor shows is the file a command acts on. A URI made before the file
 * moved to the query names the file by its path.
 */
export function readRevision(uri: vscode.Uri): Revision | undefined {
  if (uri.scheme !== SCHEME) return undefined;
  let q: Record<string, unknown>;
  try {
    q = JSON.parse(uri.query) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (!q || typeof q.root !== 'string' || typeof q.ref !== 'string' || (q.ref !== INDEX && !isSafeRev(q.ref))) return undefined;
  const file = q.file === undefined ? uri.path.slice(1) : q.file;
  if (!isRepoPath(file)) return undefined;
  // A staged version made by an earlier build, as a restored tab keeps it, has the working copy's path.
  const owns = [ownPath(q.root, file, q.layer), ...(q.layer === 'staged' ? [path.join(q.root, file)] : [])].map((p) => vscode.Uri.file(p));
  if (q.file !== undefined && !owns.some((own) => driveCase(uri.path) === driveCase(own.path) && uri.authority === own.authority)) return undefined;
  // A repository's top folder: git reads the file from the top, so a folder inside the repository
  // as the root would show another file than the one named.
  if (!existsSync(path.join(q.root, '.git'))) return undefined;
  return { root: q.root, ref: q.ref, file, query: q };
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

export class RevisionContentProvider implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.changed.event;

  constructor(private readonly gitBin: () => string) {}

  /**
   * A repository's index may have changed (a file was staged): VS Code reads its open staged
   * versions again. A commit's versions never change.
   */
  indexChanged(root: string): void {
    const repo = real(root);
    for (const d of vscode.workspace.textDocuments) {
      const r = d.uri.scheme === SCHEME ? readRevision(d.uri) : undefined;
      if (r?.ref === INDEX && real(r.root) === repo) this.changed.fire(d.uri);
    }
  }

  dispose(): void {
    this.changed.dispose();
  }

  /**
   * Anyone can hand VS Code a URI with this scheme (a link in a document, another
   * extension), so only serve repositories that are open in the workspace.
   */
  async provideTextDocumentContent(uri: vscode.Uri, token?: vscode.CancellationToken): Promise<string> {
    const q = readRevision(uri);
    if (!q) return '';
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
    return limited(() => new Git(q.root, this.gitBin()).show(q.ref, q.file), token);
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

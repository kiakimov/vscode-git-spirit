import { createHash, randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { isRepoPath, Layer, readRevision, revUri, SCHEME } from './content';
import { FileState, Git, INDEX } from './git';
import { addedFileHunks, DiffSide, excerpt, Hunk, hunkSpans, parseHunks } from './hunks';
import { mapLimit } from './session';
import { ReviewCommentInput, ReviewCommentSink } from './varro';

export const COMMENT_CONTROLLER_ID = 'gitmetro.comments';
/** Flat Review comments on working files itself; GitMetro then leaves them to it. */
const FLAT_REVIEW_ID = 'kiakimov.flat-review';
/** VS Code 1.97 and later take comments on a whole file (a thread with no range); before, only on lines. */
const FILE_COMMENTS = (() => {
  const [major, minor] = vscode.version.split('.').map(Number);
  return major > 1 || minor >= 97;
})();

/** What a commenting range provider returns since VS Code 1.97 (GitMetro builds against 1.90). */
interface CommentingRanges {
  enableFileComments: boolean;
  ranges: vscode.Range[];
}

/** An untracked file larger than this is quoted by no line: the agent can read it itself. */
const MAX_NEW_FILE = 4 * 1024 * 1024;

/** The diff and side a review comment is on: a side of the uncommitted changes in the review tab. */
export interface CommentTarget {
  root: string;
  /** From the repository root. */
  file: string;
  layer: Layer;
  side: DiffSide;
}

/** What comments need from the extension: the repositories, their git, and what the review tab shows. */
export interface CommentHost {
  /** The repository at this root, as GitMetro lists it, if it does. */
  repoAt(root: string): string | undefined;
  git(root: string): Git;
  /** The repository whose uncommitted changes the review tab shows. */
  localReview(): string | undefined;
}

/** The diff of one side of a file's uncommitted change: its hunks, and a hash that changes with it. */
interface LayerDiff {
  /** The file's path now: the new one of a staged rename, whose HEAD side names the old one. */
  path: string;
  /** Lines to comment on; a binary file, a conflict or a link has none. */
  hunks: Hunk[];
  /** A hash of the diff as git prints it with full object names, or of a new file itself. */
  snapshot: string;
}

/** A comment on the whole file is on the side the file still has: the old one for a deletion. */
const fileSide = (change: string): DiffSide => (change === 'D' ? 'old' : 'new');
const keyOf = (t: CommentTarget): string => JSON.stringify([t.root, t.layer, t.file]);
const hashOf = (content: string | Uint8Array): string => createHash('sha1').update(content).digest('hex');
const layerTitle = (layer: Layer): string => (layer === 'staged' ? 'Staged' : 'Unstaged');
const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The only comment of a thread, with what Varro received, so a changed text replaces it in the chat draft. */
export class ReviewComment implements vscode.Comment {
  body: string | vscode.MarkdownString;
  mode = vscode.CommentMode.Preview;
  readonly author = { name: 'Review comment' };
  readonly contextValue = 'gitmetro.comment';
  label: string | undefined;
  /** The text of the last version Varro accepted; the chat draft holds it until Varro accepts another. */
  accepted: string | undefined;
  /** Varro calls for the comment run in order, so an older call never answers after a newer one. */
  queue: Promise<void> = Promise.resolve();

  constructor(
    /** What Varro gets; `comment` is the saved text, which Cancel puts back in the editor. */
    public input: ReviewCommentInput,
    readonly thread: vscode.CommentThread,
    /** The diff when the comment was made; another diff makes the comment outdated. */
    readonly snapshot: string,
    readonly target: CommentTarget,
  ) {
    this.body = input.comment;
  }

  /** The text the comment's editor holds now. */
  get text(): string {
    return typeof this.body === 'string' ? this.body : this.body.value;
  }
}

/**
 * Review comments on the uncommitted changes in the review tab, as Flat Review makes them: each goes
 * to the Varro chat draft at once and is never sent from here. A comment leaves the diff when Varro
 * sends or drops it, when it is deleted, or when its diff changes. They live only in this window.
 */
export class ReviewComments implements vscode.Disposable {
  readonly controller: vscode.CommentController;
  private readonly comments = new Map<string, ReviewComment>();
  /** Each file side's diff, or nothing when it has no change; a status run of its repository drops it. */
  private readonly diffs = new Map<string, Promise<LayerDiff | undefined>>();
  /** Each repository's uncommitted files, read once for all its diffs until it changes. */
  private readonly states = new Map<string, Promise<Map<string, FileState>>>();
  private readonly rangeProvider: vscode.CommentingRangeProvider = {
    // Older VS Code takes the lines only.
    provideCommentingRanges: async (document) => {
      const r = await this.commentingRanges(document);
      return FILE_COMMENTS ? (r as unknown as vscode.Range[]) : r.ranges;
    },
  };
  private sinkSubscription: vscode.Disposable;
  private readonly subscriptions: vscode.Disposable[];
  private flatReview = false;
  /** Asks for what a comment on the whole file needs; tests answer instead of the user. */
  ask = {
    layer: async (file: string): Promise<Layer | undefined> => {
      const parts = [
        { label: 'Unstaged change', layer: 'unstaged' as const },
        { label: 'Staged change', layer: 'staged' as const },
      ];
      return (await vscode.window.showQuickPick(parts, { placeHolder: `Which change to ${file} is the comment on?` }))?.layer;
    },
    text: (file: string): Thenable<string | undefined> =>
      vscode.window.showInputBox({ prompt: `Comment on ${file} for the agent`, placeHolder: 'The comment goes to the Varro chat draft; it is not sent.' }),
  };

  constructor(
    private readonly host: CommentHost,
    private sink: ReviewCommentSink,
    private readonly log: vscode.LogOutputChannel,
  ) {
    this.controller = vscode.comments.createCommentController(COMMENT_CONTROLLER_ID, 'GitMetro');
    this.controller.options = { prompt: 'Comment for the agent', placeHolder: 'The comment goes to the Varro chat draft; it is not sent.' };
    this.controller.commentingRangeProvider = this.rangeProvider;
    this.sinkSubscription = sink.onDidChange(({ ids }) => ids.forEach((id) => this.forget(id)));
    this.subscriptions = [
      vscode.extensions.onDidChange(() => this.updateContext()),
      // A saved working file has a new unstaged diff.
      vscode.workspace.onDidSaveTextDocument((d) => d.uri.scheme === 'file' && this.fileSaved(d.uri.fsPath)),
    ];
    this.updateContext();
  }

  /** Comments are offered only when they can go somewhere; the editors ask for their ranges again. */
  private updateContext(): void {
    this.flatReview = !!vscode.extensions.getExtension(FLAT_REVIEW_ID);
    void vscode.commands.executeCommand('setContext', 'gitmetro.canComment', this.sink.available());
    this.controller.commentingRangeProvider = this.rangeProvider;
  }

  /** Replaces where the comments go; tests use a fake instead of Varro. */
  useSink(sink: ReviewCommentSink): void {
    this.sinkSubscription.dispose();
    this.sink = sink;
    this.sinkSubscription = sink.onDidChange(({ ids }) => ids.forEach((id) => this.forget(id)));
    this.updateContext();
  }

  all(): ReviewComment[] {
    return [...this.comments.values()];
  }

  /**
   * The diff and side a document shows, when it is a side of the uncommitted changes in the review
   * tab. The working copy too, unless Flat Review is there to comment on it.
   */
  target(uri: vscode.Uri): CommentTarget | undefined {
    if (uri.scheme === SCHEME) {
      const r = readRevision(uri);
      const layer = r?.query.layer;
      if (!r || (layer !== 'staged' && layer !== 'unstaged')) return undefined;
      const root = this.host.repoAt(r.root);
      // The unstaged diff's left side is the index; the staged diff has HEAD on the left, the index on the right.
      if (!root || (layer === 'unstaged' && r.ref !== INDEX)) return undefined;
      return { root, file: r.file, layer, side: layer === 'staged' && r.ref === INDEX ? 'new' : 'old' };
    }
    const root = this.host.localReview();
    if (uri.scheme !== 'file' || this.flatReview || !root) return undefined;
    const file = path.relative(root, uri.fsPath).split(path.sep).join('/');
    return isRepoPath(file) ? { root, file, layer: 'unstaged', side: 'new' } : undefined;
  }

  /** The hunks of a document's diff, with their context lines, take comments, and so does the whole file. */
  async commentingRanges(document: vscode.TextDocument): Promise<CommentingRanges> {
    const target = this.sink.available() ? this.target(document.uri) : undefined;
    const read = target && (await this.currentDiff(target).catch(() => undefined));
    if (!target || typeof read !== 'object') return { enableFileComments: false, ranges: [] };
    const ranges = hunkSpans(read.diff.hunks, target.side).map((span) => new vscode.Range(span.start - 1, 0, span.end - 1, 0));
    return { enableFileComments: true, ranges };
  }

  /**
   * A comment on a whole file, from the review tab's menu. It asks for the text instead of opening a
   * comment box: a binary file or the missing side of a deleted file has no editor to put one in.
   * `layer`: the change the menu was opened on; asked for when the file has both and it is not known.
   */
  async commentOnFile(root: string, file: string, layer?: Layer): Promise<void> {
    if (!this.sink.available()) {
      void vscode.window.showWarningMessage('GitMetro: review comments go to the Varro chat; install Varro first.');
      return;
    }
    const git = this.host.git(root);
    const state = await git.fileState(file);
    // The HEAD side of a staged rename names the old path; the comment is on the file as it is now.
    if (state) file = state.path;
    const changed = (['unstaged', 'staged'] as const).filter((l) => (l === 'staged' ? state?.staged : state?.unstaged));
    if (!changed.length) {
      void vscode.window.showInformationMessage(`${file} has no uncommitted changes to comment on.`);
      return;
    }
    const chosen = layer && changed.includes(layer) ? layer : changed.length === 1 ? changed[0] : await this.ask.layer(file);
    const text = chosen && (await this.ask.text(file));
    if (!chosen || !text?.trim()) return;
    const change = (chosen === 'staged' ? state?.staged : state?.unstaged) ?? 'M';
    // The thread is on the side the review tab shows for the file: its right one, or the left one of a deletion.
    const head = chosen === 'staged' && change === 'D' ? (await git.head()).hash : '';
    const uri =
      chosen === 'staged'
        ? revUri(root, change === 'D' ? head : INDEX, file, undefined, 'staged')
        : change === 'D'
          ? revUri(root, INDEX, file, undefined, 'unstaged')
          : vscode.Uri.file(path.join(root, file));
    const thread = this.controller.createCommentThread(uri, new vscode.Range(0, 0, 0, 0), []);
    // Before VS Code 1.97 a thread has a range: it stays at the top of the file.
    if (FILE_COMMENTS) (thread as { range?: vscode.Range }).range = undefined;
    await this.add({ thread, text }, { root, file, layer: chosen, side: fileSide(change) }, true);
    if (!this.all().some((c) => c.thread === thread)) thread.dispose();
  }

  /** Makes the comment of a new thread and puts it in the chat draft; `wholeFile` from Comment on File. */
  async add({ thread, text }: vscode.CommentReply, known?: CommentTarget, wholeFile = false): Promise<void> {
    if (!text.trim()) return;
    const target = known ?? this.target(thread.uri);
    const range = wholeFile ? undefined : (thread.range as vscode.Range | undefined);
    // A comment on the whole file needs no document: a binary file or a missing side has no text.
    const [document, read] = target
      ? await Promise.all([range ? vscode.workspace.openTextDocument(thread.uri) : undefined, this.currentDiff(target).catch(() => undefined)])
      : [];
    if (!target || typeof read !== 'object' || !this.isCurrent(target, read.pending)) {
      void vscode.window.showWarningMessage('GitMetro: this file is no longer part of a change. Open the review again.');
      return;
    }
    const { root, layer, side } = target;
    const full = path.join(root, read.diff.path);
    const base = { repository: root, path: full, relativePath: vscode.workspace.asRelativePath(full), source: layer, comment: text };
    if (!range || !document) {
      const input = { ...base, id: newId(), side, lineRanges: [], excerpt: '' };
      await this.start(input, thread, read.diff.snapshot, `${layerTitle(layer)} change, whole file`, target);
      return;
    }
    const spans = hunkSpans(read.diff.hunks, side);
    const inHunk = (line: number) => spans.some((hunk) => line >= hunk.start && line <= hunk.end);
    // A selection of whole lines ends at the start of the next line, which is not selected. VS Code
    // also clips a selection to the start of a hunk's last line, so that line stays.
    const { start, end } = range;
    const endsBeforeLine = end.character === 0 && end.line > start.line && !spans.some((hunk) => hunk.end === end.line + 1);
    const span = { start: start.line + 1, end: end.line + (endsBeforeLine ? 0 : 1) };
    if (span.end > document.lineCount || !inHunk(span.start) || !inHunk(span.end)) {
      void vscode.window.showWarningMessage('GitMetro: comment the lines of a change; the selection starts or ends outside of it.');
      return;
    }
    const lineAt = (line: number) => (line <= document.lineCount ? document.lineAt(line - 1).text : undefined);
    const input = { ...base, id: newId(), side, lineRanges: [{ startLine: span.start, endLine: span.end }], excerpt: excerpt(read.diff.hunks, side, span, lineAt) };
    await this.start(input, thread, read.diff.snapshot, `${layerTitle(layer)} change, ${side} side`, target);
  }

  /** Shows the comment as the only one of its thread and puts it in the chat draft. */
  private start(input: ReviewCommentInput, thread: vscode.CommentThread, snapshot: string, label: string, target: CommentTarget): Promise<void> {
    const comment = new ReviewComment(input, thread, snapshot, target);
    this.comments.set(input.id, comment);
    thread.comments = [comment];
    thread.canReply = false;
    thread.label = label;
    thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
    return this.send(comment);
  }

  edit(comment: ReviewComment): void {
    comment.mode = vscode.CommentMode.Editing;
    this.show(comment);
  }

  /** Saves the edited text and replaces the comment in the chat draft with it. */
  async save(comment: ReviewComment): Promise<void> {
    if (this.comments.get(comment.input.id) !== comment) return;
    if (!comment.text.trim()) {
      void vscode.window.showWarningMessage('GitMetro: a review comment needs text. Delete the comment instead.');
      return;
    }
    comment.input = { ...comment.input, comment: comment.text };
    comment.mode = vscode.CommentMode.Preview;
    this.show(comment);
    await this.send(comment);
  }

  cancelEdit(comment: ReviewComment): void {
    comment.body = comment.input.comment;
    comment.mode = vscode.CommentMode.Preview;
    this.show(comment);
  }

  /** Deletes the comment here and, once its pending Varro calls end, from the chat draft. */
  delete(comment: ReviewComment): Promise<void> {
    if (this.comments.get(comment.input.id) !== comment) return comment.queue;
    this.forget(comment.input.id);
    return this.enqueue(comment, async () => {
      if (comment.accepted === undefined) return;
      try {
        await this.sink.remove([comment.input.id]);
      } catch (e) {
        void vscode.window.showErrorMessage(`GitMetro: could not remove the comment from the chat draft: ${messageOf(e)}`);
      }
    });
  }

  /** Puts the saved text in the chat draft after the earlier calls for the comment. */
  private send(comment: ReviewComment): Promise<void> {
    return this.enqueue(comment, async () => {
      // Deleted, sent or outdated before its turn.
      if (this.comments.get(comment.input.id) !== comment) return;
      const { input } = comment;
      let problem: string | undefined;
      try {
        const result = await this.sink.add([input]);
        problem = result.accepted.includes(input.id) ? undefined : (result.rejected.find((r) => r.id === input.id)?.reason ?? 'Varro did not accept it.');
      } catch (e) {
        problem = messageOf(e);
      }
      if (problem === undefined) comment.accepted = input.comment;
      // Deleted while Varro was answering: the removal queued after this call takes it out again.
      if (this.comments.get(input.id) !== comment) return;
      const previous = comment.accepted !== undefined && comment.accepted !== input.comment;
      comment.label = problem === undefined ? 'In chat draft' : previous ? 'Previous version in chat draft' : 'Not in chat';
      this.show(comment);
      if (problem !== undefined) {
        const where = previous ? 'The chat draft keeps the previous version of the comment' : 'The comment is not in the chat draft';
        void vscode.window.showWarningMessage(`GitMetro: ${where}: ${problem} Edit and save it to try again.`);
      }
    });
  }

  private enqueue(comment: ReviewComment, call: () => Promise<void>): Promise<void> {
    comment.queue = comment.queue.then(call).catch((e: unknown) => this.log.error(`Review comment ${comment.input.id}: ${messageOf(e)}`));
    return comment.queue;
  }

  /** Shows the changed comment; a thread updates only when its comments are set again. */
  private show(comment: ReviewComment): void {
    if (this.comments.get(comment.input.id) === comment) comment.thread.comments = [comment];
  }

  /** Removes a comment from the diff only; the chat draft keeps what it holds. */
  private forget(id: string): void {
    const comment = this.comments.get(id);
    if (!comment) return;
    this.comments.delete(id);
    comment.thread.dispose();
  }

  /** The side's diff, read once until its repository changes; nothing when the file has no such change. */
  private diffOf(target: CommentTarget): Promise<LayerDiff | undefined> {
    const key = keyOf(target);
    let diff = this.diffs.get(key);
    if (!diff) {
      const git = this.host.git(target.root);
      let states = this.states.get(target.root);
      if (!states) this.states.set(target.root, (states = git.uncommitted()));
      // A failed status run is not kept either.
      states.catch(() => this.states.get(target.root) === states && this.states.delete(target.root));
      const pending = readLayerDiff(git, states, target.file, target.layer);
      // A failed read is not kept: the next one tries again.
      pending.catch((e: unknown) => {
        this.log.warn(`Could not read the diff of ${target.file}: ${messageOf(e)}`);
        if (this.diffs.get(key) === pending) this.diffs.delete(key);
      });
      diff = pending;
      this.diffs.set(key, diff);
    }
    return diff;
  }

  /** Whether no status run dropped the diff a read gave, so it is still the file's diff. */
  private isCurrent(target: CommentTarget, pending: Promise<LayerDiff | undefined>): boolean {
    return this.diffs.get(keyOf(target)) === pending;
  }

  /**
   * The diff as it is now: one a status run replaced during the read is read again. 'gone': the
   * file has no such change now. Nothing: it kept changing; throws when git fails.
   */
  private async currentDiff(target: CommentTarget): Promise<{ diff: LayerDiff; pending: Promise<LayerDiff | undefined> } | 'gone' | undefined> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const pending = this.diffOf(target);
      const diff = await pending;
      if (!this.isCurrent(target, pending)) continue;
      return diff ? { diff, pending } : 'gone';
    }
    return undefined;
  }

  /**
   * A repository's files may have changed: its diffs are read again, the editors ask for their
   * ranges again, and comments whose diff is gone or changed leave. One that can't be read stays.
   */
  async repoChanged(root: string, file?: string): Promise<void> {
    // The status is the whole repository's, whichever file changed.
    let dropped = this.states.delete(root);
    for (const key of [...this.diffs.keys()]) {
      const [r, , f] = JSON.parse(key) as string[];
      if (r === root && (file === undefined || f === file)) {
        this.diffs.delete(key);
        dropped = true;
      }
    }
    const mine = this.all().filter((c) => c.target.root === root && (file === undefined || c.target.file === file));
    if (!dropped && !mine.length) return;
    // Setting the provider again is how an extension tells VS Code that the ranges changed.
    this.controller.commentingRangeProvider = this.rangeProvider;
    // A few git runs at a time; a comment whose diff can't be read now stays until the next change.
    await mapLimit(mine, 4, async (comment) => {
      const read = await this.currentDiff(comment.target).catch(() => undefined);
      const outdated = read === 'gone' || (typeof read === 'object' && read.diff.snapshot !== comment.snapshot);
      if (outdated && this.comments.get(comment.input.id) === comment) this.forget(comment.input.id);
    });
  }

  private fileSaved(fsPath: string): void {
    const root = this.all().find((c) => isInside(c.target.root, fsPath))?.target.root ?? [...this.diffs.keys()].map((k) => (JSON.parse(k) as string[])[0]).find((r) => isInside(r, fsPath));
    if (root) void this.repoChanged(root, path.relative(root, fsPath).split(path.sep).join('/'));
  }

  dispose(): void {
    this.sinkSubscription.dispose();
    this.subscriptions.forEach((s) => s.dispose());
    this.controller.dispose();
  }
}

const newId = (): string => `gitmetro:${randomUUID()}`;

function isInside(root: string, file: string): boolean {
  const rel = path.relative(root, file);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** Turns a file's bytes into text as the editor does: in its encoding setting, where VS Code can tell (1.100+). */
async function decode(bytes: Uint8Array, file: string): Promise<string> {
  const workspace = vscode.workspace as { decode?: (content: Uint8Array, options: { uri: vscode.Uri }) => Thenable<string> };
  return workspace.decode ? workspace.decode(bytes, { uri: vscode.Uri.file(file) }) : Buffer.from(bytes).toString('utf8');
}

/**
 * Reads the diff of one side of a file's uncommitted change, or nothing when it has none: what
 * is staged (HEAD to the index) or not (the index to the working tree, a new file as all added).
 * `file` may be the old path of a staged rename (its HEAD side): the diff is the rename's.
 */
async function readLayerDiff(git: Git, states: Promise<Map<string, FileState>>, file: string, layer: Layer): Promise<LayerDiff | undefined> {
  const all = await states;
  // The HEAD side of a staged rename names the old path.
  const state = all.get(file) ?? (layer === 'staged' ? [...all.values()].find((s) => s.staged === 'R' && s.stagedFrom === file) : undefined);
  const change = layer === 'staged' ? state?.staged : state?.unstaged;
  if (!state || !change) return undefined;
  const full = path.join(git.root, state.path);
  if (state.conflicted) return { path: state.path, hunks: [], snapshot: hashOf(`conflict ${JSON.stringify(state)}`) };
  if (layer === 'unstaged') {
    const stat = await fs.lstat(full).catch(() => undefined);
    // Git diffs a link's target path, while an editor shows the file it points to.
    if (stat?.isSymbolicLink()) return { path: state.path, hunks: [], snapshot: hashOf(`link ${await fs.readlink(full)}`) };
    if (state.untracked) {
      if (!stat?.isFile() || stat.size > MAX_NEW_FILE) return { path: state.path, hunks: [], snapshot: hashOf(`file ${stat?.size} ${stat?.mtimeMs}`) };
      const bytes = await fs.readFile(full);
      return { path: state.path, hunks: bytes.includes(0) ? [] : addedFileHunks(await decode(bytes, full)), snapshot: hashOf(bytes) };
    }
  }
  // A rename's diff has both its paths; a copy's source keeps its own change, so a copy shows as added.
  const paths = layer === 'staged' && state.staged === 'R' && state.stagedFrom ? [state.stagedFrom, state.path] : [state.path];
  const out = await git.runRaw([
    '--literal-pathspecs', 'diff', ...(layer === 'staged' ? ['--cached', '-M'] : []), '--no-color', '--no-ext-diff', '--no-textconv', '--full-index', '-U3', '--', ...paths,
  ]);
  return { path: state.path, hunks: parseHunks(await decode(out, full)), snapshot: hashOf(out) };
}

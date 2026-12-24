import * as vscode from 'vscode';
import { driveCase } from './content';
import type { ReviewResource } from './session';

/** VS Code's commands that focus an editor group by its position; one past the last group creates it. */
const FOCUS_GROUP = ['First', 'Second', 'Third', 'Fourth', 'Fifth', 'Sixth', 'Seventh', 'Eighth'].map((n) => `workbench.action.focus${n}EditorGroup`);

/** The multi-file diff editor's tab input; VS Code before 1.88 reports that tab with no input at all. */
const MultiDiffInput = (vscode as unknown as { TabInputTextMultiDiff?: abstract new (...args: never[]) => object }).TabInputTextMultiDiff;

const openTabs = (): vscode.Tab[] => vscode.window.tabGroups.all.flatMap((group) => group.tabs);

/** A multi-file diff editor's tab with this title (VS Code may add a file count to it). */
const isReview = (tab: vscode.Tab | undefined, title: string): tab is vscode.Tab =>
  !!tab && tab.label.startsWith(title) && (MultiDiffInput ? tab.input instanceof MultiDiffInput : tab.input === undefined);

/** What the review tab showed, and the last review asked for, at one moment. */
export interface ReviewMark {
  shown: ReviewRequest | undefined;
  issued: number;
}

/** What one review shows, and where the log that asked for it is. */
export interface ReviewRequest {
  /** From `reserve()`, taken before git ran: a later reservation makes this request stale. */
  ticket: number;
  title: string;
  resources: ReviewResource[];
  /** The log tab's editor group: the review opens in the group to its right. None: asked for from the side bar view. */
  logColumn?: vscode.ViewColumn;
  /** Move the keyboard to the review tab; otherwise it goes back to the log. */
  focus: boolean;
  /** Gives the keyboard back to the log. */
  refocus(): void;
  /** The repository whose uncommitted changes it shows: its files can be staged, discarded, commented on. */
  local?: string;
  /** The same review again after a change to its files: files stay as they are, not all collapsed. */
  keepLayout?: boolean;
}

/**
 * The one tab with every file a commit (or a comparison) changed: VS Code's multi-file diff
 * editor, with its own file list, collapse and expand, and inline or side-by-side diffs. A new
 * review replaces the previous one. The tab is found again by its title and kind, as VS Code may
 * replace a tab's object when tabs move; only a tab like that is ever closed.
 */
export class ReviewTab implements vscode.Disposable {
  private title: string | undefined;
  /** What the open tab shows, so selecting the same commits again opens nothing. */
  private key = '';
  private issued = 0;
  private requested: ReviewRequest | undefined;
  /** The last review opened: shown again, with new files, after a file in it is staged or discarded. */
  private shown: ReviewRequest | undefined;
  private opening: Promise<void> | undefined;
  private readonly subscriptions: vscode.Disposable[];

  constructor(private readonly log: vscode.LogOutputChannel) {
    // The editor context menu offers Git Spirit's file actions while the review tab is in front.
    const sync = () => {
      const tab = this.find();
      const active = !!tab?.isActive && tab.group.isActive;
      void vscode.commands.executeCommand('setContext', 'git-spirit.reviewActive', active);
      void vscode.commands.executeCommand('setContext', 'git-spirit.reviewUncommitted', active && !!this.shown?.local);
      this.onDidChange?.();
    };
    this.sync = sync;
    this.subscriptions = [vscode.window.tabGroups.onDidChangeTabs(sync), vscode.window.tabGroups.onDidChangeTabGroups(sync)];
  }

  private readonly sync: () => void;
  /** The review tab came to the front, went behind, or shows something else. */
  onDidChange?: () => void;

  /** The repository whose uncommitted changes the open review tab shows, if it does. */
  get local(): string | undefined {
    return this.find() ? this.shown?.local : undefined;
  }

  /** Whether the review tab is the editor in front. */
  get active(): boolean {
    const tab = this.find();
    return !!tab?.isActive && tab.group.isActive;
  }

  /** Taken before git reads the files for `refresh`: what the tab shows then, and the last review asked for. */
  mark(): ReviewMark {
    return { shown: this.shown, issued: this.issued };
  }

  /**
   * Shows the open review again with new files (a file was staged): where it is, in the same
   * layout. Only if nothing else was asked for or shown since `mark`: that one wins. `refocus`:
   * puts the keyboard back where it was (a commit made in the log), instead of in the tab.
   */
  refresh(resources: ReviewResource[], since: ReviewMark, refocus?: () => void): Promise<void> {
    const last = this.shown;
    if (!last || last !== since.shown || this.issued !== since.issued || !this.find()) return Promise.resolve();
    return this.open({ ...last, ticket: this.reserve(), resources, logColumn: undefined, focus: !refocus, keepLayout: true, refocus: refocus ?? (() => {}) });
  }

  /** Whether the open review tab shows this file version (or working copy). */
  shows(uri: vscode.Uri): boolean {
    // VS Code writes a drive letter in lower case when it hands a URI back.
    const keyOf = (u: vscode.Uri) => `${u.scheme}:${driveCase(u.path)}?${u.query}`;
    const key = keyOf(uri);
    return !!this.find() && !!this.shown?.resources.some((r) => r.some((u) => !!u && keyOf(u) === key));
  }

  dispose(): void {
    this.subscriptions.forEach((s) => s.dispose());
  }

  /** A place in line, taken before git runs: of several reviews under way, only the last one asked for opens. */
  reserve(): number {
    return ++this.issued;
  }

  /** Shows a review; while one is opening, only the last request is shown after it. */
  open(request: ReviewRequest): Promise<void> {
    if (request.ticket !== this.issued) return this.opening ?? Promise.resolve();
    this.requested = request;
    this.opening ??= this.drain();
    return this.opening;
  }

  private async drain(): Promise<void> {
    try {
      while (this.requested) {
        const request = this.requested;
        this.requested = undefined;
        if (request.ticket === this.issued) await this.show(request);
      }
    } finally {
      this.opening = undefined;
    }
  }

  /** The review tab Git Spirit opened last, if it is still open. */
  private find(): vscode.Tab | undefined {
    const title = this.title;
    if (!title) return undefined;
    return openTabs().find((t) => isReview(t, title));
  }

  private async show(r: ReviewRequest): Promise<void> {
    const previous = this.find();
    const key = JSON.stringify([r.title, r.resources.map((x) => x.map((u) => u?.toString()))]);
    // Already in front: nothing to do. Hidden behind another tab: open it again, which shows it.
    if (previous?.isActive && key === this.key && !r.focus) return;
    // VS Code's changes editor opens in the active group: make that the review's group first, or
    // the group right of the log tab (created when there is none), never the log's own group.
    let column = previous?.group.viewColumn;
    if (r.logColumn !== undefined && (column === undefined || column === r.logColumn)) column = r.logColumn + 1;
    const focusGroup = column !== undefined ? FOCUS_GROUP[column - 1] : undefined;
    if (focusGroup) await vscode.commands.executeCommand(focusGroup);
    const before = new Set(openTabs());
    await vscode.commands.executeCommand('vscode.changes', r.title, r.resources);
    const opened = vscode.window.tabGroups.activeTabGroup.activeTab;
    this.title = isReview(opened, r.title) ? r.title : undefined;
    // Files start collapsed: the list first, each diff a click away (or Expand All). VS Code's
    // Collapse All acts on the active editor: only when that is the tab just opened, not another
    // one with the same title that the user switched to meanwhile.
    if (this.title && !before.has(opened!) && !r.keepLayout) await vscode.commands.executeCommand('multiDiffEditor.collapseAll').then(undefined, (e) => this.log.debug(`review: collapse all: ${e instanceof Error ? e.message : e}`));
    this.key = this.title ? key : '';
    this.shown = this.title ? r : undefined;
    this.sync();
    if (previous && previous !== opened && openTabs().includes(previous) && !(await vscode.window.tabGroups.close(previous, true))) {
      this.log.warn(`review: the previous review tab "${previous.label}" did not close`);
    }
    if (!r.focus) r.refocus();
  }
}

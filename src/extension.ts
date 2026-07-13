import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import {
  BranchInfo,
  FileEntry,
  collectBranch,
  collectChanges,
  discardFile,
  getCommitDiff,
  gitRoot,
} from './git';

const REFRESH_DEBOUNCE_MS = 300;
const MAX_EVENTS = 50;

interface TickerEvent {
  time: number;
  kind: 'created' | 'modified' | 'deleted' | 'commit';
  text: string;
  path?: string;
  watched?: boolean;
}

function globToRegex(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        re += '.*';
        i++;
        if (glob[i + 1] === '/') i++;
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/, '\\$&');
    }
  }
  return new RegExp('^' + re + '$');
}

function watchedMatcher(): (p: string) => boolean {
  const globs = vscode.workspace
    .getConfiguration('babysitAgent')
    .get<string[]>('watchedGlobs', []);
  const matchers = globs.map((g) => ({ re: globToRegex(g), baseOnly: !g.includes('/') }));
  return (p: string) => {
    const base = path.posix.basename(p);
    return matchers.some((m) => m.re.test(p) || (m.baseOnly && m.re.test(base)));
  };
}

class ChangesPanel {
  static current: ChangesPanel | undefined;

  private readonly panel: vscode.WebviewPanel;
  private readonly root: string;
  private readonly disposables: vscode.Disposable[] = [];
  private refreshTimer: NodeJS.Timeout | undefined;
  private refreshing = false;
  private refreshQueued = false;

  private prevDiffs: Map<string, string> | undefined;
  private prevHead: string | undefined;
  private events: TickerEvent[] = [];
  private lastActivity: { time: number; text: string } | undefined;
  private activityWhileHidden = false;
  private lastCount = 0;

  static show(context: vscode.ExtensionContext, root: string): void {
    if (ChangesPanel.current) {
      ChangesPanel.current.panel.reveal();
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      'babysitAgent.changes',
      'Babysit Agent',
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')],
      }
    );
    ChangesPanel.current = new ChangesPanel(panel, context, root);
  }

  private constructor(
    panel: vscode.WebviewPanel,
    context: vscode.ExtensionContext,
    root: string
  ) {
    this.panel = panel;
    this.root = root;
    this.panel.webview.html = this.getHtml(context);

    this.panel.webview.onDidReceiveMessage(
      (msg) => this.onMessage(msg),
      undefined,
      this.disposables
    );
    this.panel.onDidDispose(() => this.dispose(), undefined, this.disposables);
    this.panel.onDidChangeViewState(
      () => {
        if (this.panel.visible && this.activityWhileHidden) {
          this.activityWhileHidden = false;
          this.updateTitle();
        }
      },
      undefined,
      this.disposables
    );

    const watcher = vscode.workspace.createFileSystemWatcher('**/*');
    watcher.onDidChange(() => this.scheduleRefresh(), undefined, this.disposables);
    watcher.onDidCreate(() => this.scheduleRefresh(), undefined, this.disposables);
    watcher.onDidDelete(() => this.scheduleRefresh(), undefined, this.disposables);
    this.disposables.push(watcher);

    vscode.workspace.onDidChangeConfiguration(
      (e) => {
        if (e.affectsConfiguration('babysitAgent')) this.scheduleRefresh();
      },
      undefined,
      this.disposables
    );

    // The VS Code watcher excludes .git by default; watch it directly so
    // stage/commit operations (which only touch .git) also refresh the view.
    try {
      const gitDirWatcher = fs.watch(path.join(root, '.git'), () => this.scheduleRefresh());
      this.disposables.push({ dispose: () => gitDirWatcher.close() });
    } catch {
      // .git may be a file (worktree) or unwatchable; the workspace watcher still covers edits
    }
  }

  private onMessage(msg: {
    type: string;
    path?: string;
    line?: number;
    status?: string;
    hash?: string;
  }): void {
    switch (msg.type) {
      case 'ready':
      case 'refresh':
        this.scheduleRefresh();
        break;
      case 'open':
        if (msg.path) this.openFile(msg.path, msg.line);
        break;
      case 'discard':
        if (msg.path) this.discard(msg.path, msg.status === 'new' ? 'new' : 'changed');
        break;
      case 'commitDiff':
        if (msg.hash) this.sendCommitDiff(msg.hash);
        break;
    }
  }

  private openFile(rel: string, line?: number): void {
    const uri = vscode.Uri.file(path.join(this.root, rel));
    const options: vscode.TextDocumentShowOptions = { preview: false };
    if (typeof line === 'number' && line > 0) {
      const pos = new vscode.Position(line - 1, 0);
      options.selection = new vscode.Range(pos, pos);
    }
    vscode.window.showTextDocument(uri, options).then(undefined, () => {
      vscode.window.showWarningMessage(`Babysit Agent: cannot open ${rel}`);
    });
  }

  private async discard(rel: string, status: 'new' | 'changed'): Promise<void> {
    const verb = status === 'new' ? `Delete new file ${rel}?` : `Discard changes to ${rel}?`;
    const choice = await vscode.window.showWarningMessage(
      `${verb} This cannot be undone.`,
      { modal: true },
      'Discard'
    );
    if (choice !== 'Discard') return;
    try {
      await discardFile(this.root, rel, status);
    } catch (err) {
      vscode.window.showErrorMessage(
        `Babysit Agent: discard failed — ${err instanceof Error ? err.message : err}`
      );
    }
    this.scheduleRefresh();
  }

  private async sendCommitDiff(hash: string): Promise<void> {
    try {
      const files = await getCommitDiff(this.root, hash);
      this.panel.webview.postMessage({ type: 'commitDiff', hash, files });
    } catch (err) {
      this.panel.webview.postMessage({
        type: 'commitDiff',
        hash,
        files: [],
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private scheduleRefresh(): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => this.refresh(), REFRESH_DEBOUNCE_MS);
  }

  private computeEvents(files: FileEntry[], branch: BranchInfo): void {
    const now = Date.now();
    const added: TickerEvent[] = [];

    if (this.prevDiffs) {
      for (const f of files) {
        const prev = this.prevDiffs.get(f.path);
        if (prev === f.diff) continue;
        const kind: TickerEvent['kind'] =
          prev === undefined
            ? f.status === 'new'
              ? 'created'
              : f.status === 'deleted'
                ? 'deleted'
                : 'modified'
            : 'modified';
        added.push({
          time: now,
          kind,
          text: `${kind} ${f.path} (+${f.additions} −${f.deletions})`,
          path: f.path,
          watched: f.watched,
        });
      }
    }
    this.prevDiffs = new Map(files.map((f) => [f.path, f.diff]));

    const head = branch.commits[0]?.hash;
    if (this.prevHead && head && head !== this.prevHead) {
      const fresh: TickerEvent[] = [];
      for (const c of branch.commits) {
        if (c.hash === this.prevHead) break;
        fresh.push({ time: now, kind: 'commit', text: `commit ${c.short} “${c.subject}”` });
        if (fresh.length >= 10) break;
      }
      added.push(...fresh.reverse());
    }
    if (head) this.prevHead = head;

    if (added.length > 0) {
      this.events = [...this.events, ...added].slice(-MAX_EVENTS);
      const last = added[added.length - 1];
      this.lastActivity = { time: last.time, text: last.path ?? last.text };
      if (!this.panel.visible) this.activityWhileHidden = true;
    }
  }

  private updateTitle(): void {
    const dot = this.activityWhileHidden ? '● ' : '';
    this.panel.title = `${dot}Babysit Agent (${this.lastCount})`;
  }

  private async refresh(): Promise<void> {
    if (this.refreshing) {
      this.refreshQueued = true;
      return;
    }
    this.refreshing = true;
    try {
      const isWatched = watchedMatcher();
      const [files, branch] = await Promise.all([
        collectChanges(this.root),
        collectBranch(this.root),
      ]);
      for (const f of files) f.watched = isWatched(f.path);
      this.computeEvents(files, branch);
      this.lastCount = files.length;
      this.updateTitle();
      this.panel.webview.postMessage({
        type: 'update',
        files,
        branch,
        events: this.events,
        lastActivity: this.lastActivity ?? null,
      });
    } catch (err) {
      this.panel.webview.postMessage({
        type: 'update',
        files: [],
        branch: null,
        events: this.events,
        lastActivity: this.lastActivity ?? null,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.refreshing = false;
      if (this.refreshQueued) {
        this.refreshQueued = false;
        this.scheduleRefresh();
      }
    }
  }

  private dispose(): void {
    ChangesPanel.current = undefined;
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    for (const d of this.disposables) d.dispose();
  }

  private getHtml(context: vscode.ExtensionContext): string {
    const webview = this.panel.webview;
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(context.extensionUri, 'media', 'main.js')
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(context.extensionUri, 'media', 'style.css')
    );
    const nonce = [...Array(32)]
      .map(() => 'abcdefghijklmnopqrstuvwxyz0123456789'[Math.floor(Math.random() * 36)])
      .join('');
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy"
        content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link href="${styleUri}" rel="stylesheet">
  <title>Babysit Agent</title>
</head>
<body>
  <div id="header">
    <span id="heartbeat">waiting for git…</span>
    <span id="watched-alert" class="hidden" title="A watched file has uncommitted changes">⚠ watched file</span>
    <button id="ticker-toggle" class="flat-btn" title="Recent activity">activity ▾</button>
  </div>
  <div id="ticker" class="hidden"></div>

  <div id="top-section" class="section">
    <div class="section-bar">
      <button class="collapse-btn" id="top-collapse">▾</button>
      <span class="section-title">Uncommitted changes</span>
      <span class="spacer"></span>
      <button id="mark-btn" class="flat-btn" title="Snapshot current state as reviewed">mark reviewed</button>
      <button id="since-mark-btn" class="flat-btn hidden" title="Only show files changed since the mark">since mark</button>
    </div>
    <div id="top-toolbar">
      <div id="filters" class="segmented"></div>
      <input id="path-filter" type="text" placeholder="filter path…" spellcheck="false">
      <select id="sort" title="Sort order">
        <option value="latest">Latest change</option>
        <option value="oldest">Oldest change</option>
        <option value="alpha">A–Z</option>
        <option value="changes">Most changes</option>
      </select>
      <button id="expand-all" class="flat-btn" title="Expand all">＋</button>
      <button id="collapse-all" class="flat-btn" title="Collapse all">－</button>
    </div>
    <div id="list" class="scroll-area"></div>
  </div>

  <div id="divider" title="Drag to resize"></div>

  <div id="bottom-section" class="section">
    <div class="section-bar">
      <button class="collapse-btn" id="bottom-collapse">▾</button>
      <span class="section-title" id="branch-title">Branch</span>
      <span id="branch-overview"></span>
    </div>
    <div id="commits" class="scroll-area"></div>
  </div>

  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}

export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('babysitAgent.showChanges', async () => {
      // Prefer the workspace folder; fall back to the active editor's file so the
      // command also works in a window with a file open but no folder.
      const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      const activeFile = vscode.window.activeTextEditor?.document.uri;
      const startDir =
        folder ??
        (activeFile?.scheme === 'file' ? path.dirname(activeFile.fsPath) : undefined);
      if (!startDir) {
        vscode.window.showErrorMessage(
          'Babysit Agent: open a folder in this window first (File > Open Folder).'
        );
        return;
      }
      const root = await gitRoot(startDir);
      if (!root) {
        vscode.window.showErrorMessage(`Babysit Agent: ${startDir} is not in a git repository.`);
        return;
      }
      ChangesPanel.show(context, root);
    })
  );
}

export function deactivate(): void {}

import * as vscode from 'vscode';
import * as cp from 'child_process';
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
import { SessionTail, findLatestSession, transcriptDir } from './claude';
import { collectOob, namespaceDirs, oobHome } from './oob';
import {
  PromptStore,
  extractTokens,
  fillTokens,
  formatPromptsMarkdown,
  hasInlineMarker,
} from './prompts';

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

function config<T>(key: string, fallback: T): T {
  return vscode.workspace.getConfiguration('babysitAgent').get<T>(key, fallback);
}

/** Fire-and-forget sound playback; failures are logged, never surfaced to the user. */
function playSound(): void {
  const command = config('soundCommand', '').trim();
  if (!command) return;
  const [shell, flag] =
    process.platform === 'win32' ? [process.env.ComSpec || 'cmd.exe', '/c'] : ['/bin/sh', '-c'];
  cp.execFile(shell, [flag, command], (err) => {
    if (err) console.error('Babysit Agent: sound command failed —', err.message);
  });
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
  private idleTimer: NodeJS.Timeout | undefined;
  private promptsTimer: NodeJS.Timeout | undefined;

  private session: SessionTail | undefined;
  private sessionTimer: NodeJS.Timeout | undefined;
  private sessionWatcher: fs.FSWatcher | undefined;

  /** oob home dirs currently being watched, keyed by absolute path */
  private readonly oobWatchers = new Map<string, fs.FSWatcher>();

  private readonly promptStore: PromptStore;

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

  /** Re-attach to a panel VS Code restored after a window reload. */
  static restore(
    panel: vscode.WebviewPanel,
    context: vscode.ExtensionContext,
    root: string
  ): void {
    ChangesPanel.current = new ChangesPanel(panel, context, root);
  }

  private constructor(
    panel: vscode.WebviewPanel,
    context: vscode.ExtensionContext,
    root: string
  ) {
    this.panel = panel;
    this.root = root;
    this.promptStore = new PromptStore(context.globalStorageUri.fsPath);
    this.promptStore.load().then(() => this.postPrompts());
    this.watchPrompts();
    // set options explicitly: restored panels (serializer path) need them re-applied
    this.panel.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')],
    };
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
        if (!e.affectsConfiguration('babysitAgent')) return;
        this.scheduleRefresh();
        // pick up a new idleNotifyMinutes without waiting for the next event
        if (this.lastActivity) this.armIdleTimer();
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

    this.setupSessionWatch();
  }

  /** Watch Claude Code's transcript folder for this workspace and tail the newest session. */
  private setupSessionWatch(): void {
    if (this.sessionWatcher) return;
    try {
      this.sessionWatcher = fs.watch(transcriptDir(this.root), () => this.scheduleSessionRefresh());
      this.disposables.push({ dispose: () => this.sessionWatcher?.close() });
    } catch {
      // no transcript folder (yet) — retried from refresh()
    }
    this.scheduleSessionRefresh();
  }

  /**
   * Watch the oob namespace directories so edits made outside the workspace
   * (Claude writing via the oob MCP server) refresh the panel. Watchers are
   * (re)established each refresh, picking up namespace dirs created after open.
   * Non-recursive: catches adds/removes/edits of a namespace's own files, which
   * is where oob files usually live; deeper nested edits ride the next refresh.
   */
  private setupOobWatch(repo: string, branch: string | undefined): void {
    const dirs = namespaceDirs(oobHome(), repo, branch).map((d) => d.dir);
    for (const dir of dirs) {
      if (this.oobWatchers.has(dir)) continue;
      try {
        const watcher = fs.watch(dir, () => this.scheduleRefresh());
        // a deleted/recreated dir (e.g. `oob prune`) kills the watcher; drop it
        // so the next refresh re-establishes one, and swallow the error event.
        watcher.on('error', () => {
          watcher.close();
          this.oobWatchers.delete(dir);
        });
        this.oobWatchers.set(dir, watcher);
      } catch {
        // dir does not exist yet; retried on the next refresh
      }
    }
  }

  private scheduleSessionRefresh(): void {
    if (this.sessionTimer) clearTimeout(this.sessionTimer);
    this.sessionTimer = setTimeout(() => this.refreshSession(), REFRESH_DEBOUNCE_MS);
  }

  private async refreshSession(): Promise<void> {
    const latest = findLatestSession(this.root);
    if (!latest) {
      this.panel.webview.postMessage({ type: 'session', session: null });
      return;
    }
    if (!this.session || this.session.file !== latest) {
      this.session = new SessionTail(latest);
    }
    await this.session.readNew();
    this.postSession();
  }

  private postSession(): void {
    if (!this.session) return;
    this.panel.webview.postMessage({
      type: 'session',
      session: {
        id: this.session.id,
        title: this.session.title,
        startIndex: this.session.startIndex,
        messages: this.session.messages,
      },
    });
  }

  private onMessage(msg: {
    type: string;
    path?: string;
    line?: number;
    status?: string;
    hash?: string;
    id?: string;
    title?: string;
    text?: string;
    ids?: string[];
    fill?: boolean;
  }): void {
    switch (msg.type) {
      case 'ready':
      case 'refresh':
        this.scheduleRefresh();
        this.scheduleSessionRefresh();
        this.postPrompts();
        break;
      case 'copy':
        if (msg.fill) this.copyFilled(msg.text ?? '', msg.title ?? '');
        else vscode.env.clipboard.writeText(msg.text ?? '');
        break;
      case 'clipboardRead':
        this.sendClipboard();
        break;
      case 'promptAdd':
        this.promptStore.add(msg.title ?? '', msg.text ?? '').then(() => this.postPrompts());
        break;
      case 'promptUpdate':
        if (msg.id) {
          this.promptStore
            .update(msg.id, msg.title ?? '', msg.text ?? '')
            .then(() => this.postPrompts());
        }
        break;
      case 'promptDelete':
        if (msg.id) this.deletePrompt(msg.id, msg.title ?? '');
        break;
      case 'promptImport':
        this.importPrompts();
        break;
      case 'promptExport':
        this.exportPrompts();
        break;
      case 'promptReorder':
        if (Array.isArray(msg.ids)) {
          this.promptStore.reorder(msg.ids).then(() => this.postPrompts());
        }
        break;
      case 'open':
        if (msg.path) this.openFile(msg.path, msg.line);
        break;
      case 'openPath':
        if (msg.path) this.openAbs(msg.path);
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

  /** Open a file by absolute path (oob files live outside the workspace). */
  private openAbs(abs: string): void {
    vscode.window.showTextDocument(vscode.Uri.file(abs), { preview: false }).then(undefined, () => {
      vscode.window.showWarningMessage(`Babysit Agent: cannot open ${abs}`);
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

  /**
   * prompts.json lives in global storage, so every VS Code window edits the same file.
   * Watch it and re-post, or a prompt added in one window stays invisible in the others
   * until they reload.
   */
  private watchPrompts(): void {
    const file = this.promptStore.filePath;
    const dir = path.dirname(file);
    try {
      fs.mkdirSync(dir, { recursive: true }); // the file may not exist yet; the dir must
      const watcher = fs.watch(dir, (_event, name) => {
        if (!name || name === path.basename(file)) this.schedulePromptsReload();
      });
      this.disposables.push({ dispose: () => watcher.close() });
    } catch (err) {
      console.error('Babysit Agent: cannot watch the prompt library —', err);
    }
  }

  private schedulePromptsReload(): void {
    if (this.promptsTimer) clearTimeout(this.promptsTimer);
    this.promptsTimer = setTimeout(async () => {
      if (await this.promptStore.reloadIfChanged()) this.postPrompts();
    }, REFRESH_DEBOUNCE_MS);
  }

  private postPrompts(): void {
    this.panel.webview.postMessage({ type: 'prompts', prompts: this.promptStore.prompts });
  }

  private toast(text: string): void {
    this.panel.webview.postMessage({ type: 'toast', text });
  }

  /** Read the system clipboard and hand it to the webview's clipboard modal. */
  private async sendClipboard(): Promise<void> {
    const text = await vscode.env.clipboard.readText();
    this.panel.webview.postMessage({ type: 'clipboard', text });
  }

  /**
   * Copy a prompt, asking for a value for each distinct {{token}} first. The webview
   * toasts for token-free prompts itself; token prompts are toasted from here because
   * the outcome isn't known until the input boxes resolve. If the copied text still
   * carries inline [MARKER] placeholders, the clipboard modal opens over the webview
   * with the first marker selected, so typing replaces it in place.
   */
  private async copyFilled(text: string, title: string): Promise<void> {
    const tokens = extractTokens(text);
    let filled = text;
    if (tokens.length > 0) {
      const values: Record<string, string> = {};
      for (const token of tokens) {
        const value = await vscode.window.showInputBox({ prompt: token, ignoreFocusOut: true });
        if (value === undefined) {
          this.toast('Copy cancelled');
          return;
        }
        values[token] = value;
      }
      filled = fillTokens(text, values);
      this.toast(title ? `Copied “${title}”` : 'Copied prompt');
    }
    await vscode.env.clipboard.writeText(filled);
    if (hasInlineMarker(filled)) {
      this.panel.webview.postMessage({ type: 'clipboard', text: filled, selectMarker: true });
    }
  }

  private async exportPrompts(): Promise<void> {
    const target = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(path.join(this.root, 'prompts.md')),
      saveLabel: 'Export prompts',
      filters: { Markdown: ['md', 'markdown'] },
    });
    if (!target) return;
    const count = this.promptStore.prompts.length;
    try {
      await fs.promises.writeFile(
        target.fsPath,
        formatPromptsMarkdown(this.promptStore.prompts),
        'utf8'
      );
      this.toast(`Exported ${count} prompt${count === 1 ? '' : 's'}`);
    } catch (err) {
      vscode.window.showErrorMessage(
        `Babysit Agent: export failed — ${err instanceof Error ? err.message : err}`
      );
    }
  }

  private async importPrompts(): Promise<void> {
    const picked = await vscode.window.showOpenDialog({
      canSelectMany: false,
      openLabel: 'Import prompts',
      filters: { Markdown: ['md', 'markdown', 'txt'] },
    });
    if (!picked?.[0]) return;
    try {
      const md = await fs.promises.readFile(picked[0].fsPath, 'utf8');
      const count = await this.promptStore.importMarkdown(md);
      this.postPrompts();
      this.panel.webview.postMessage({
        type: 'toast',
        text: count > 0 ? `Imported ${count} prompt${count === 1 ? '' : 's'}` : 'No prompts found in that file',
      });
    } catch (err) {
      vscode.window.showErrorMessage(
        `Babysit Agent: import failed — ${err instanceof Error ? err.message : err}`
      );
    }
  }

  private async deletePrompt(id: string, title: string): Promise<void> {
    const choice = await vscode.window.showWarningMessage(
      `Delete prompt “${title}”? This cannot be undone.`,
      { modal: true },
      'Delete'
    );
    if (choice !== 'Delete') return;
    await this.promptStore.remove(id);
    this.postPrompts();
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
      if (added.some((e) => e.watched) && config('soundOnWatched', false)) playSound();
      this.armIdleTimer();
    }
  }

  /**
   * (Re)start the "agent went quiet" countdown. Called on every burst of activity, so
   * the warning fires at most once per idle stretch and re-arms when work resumes.
   */
  private armIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    const minutes = config('idleNotifyMinutes', 0);
    if (!(minutes > 0)) return;
    this.idleTimer = setTimeout(() => this.notifyIdle(minutes), minutes * 60_000);
  }

  private notifyIdle(minutes: number): void {
    this.idleTimer = undefined;
    playSound();
    vscode.window
      .showWarningMessage(
        `Babysit Agent: no activity for ${minutes}m — agent done or stuck?`,
        'Show panel'
      )
      .then((choice) => {
        if (choice === 'Show panel') this.panel.reveal();
      });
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
    this.setupSessionWatch(); // retries if the transcript folder appeared after open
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
      const repo = path.basename(this.root);
      const oob = collectOob(repo, branch.name);
      this.setupOobWatch(repo, branch.name);
      this.panel.webview.postMessage({
        type: 'update',
        files,
        branch,
        oob,
        events: this.events,
        lastActivity: this.lastActivity ?? null,
      });
    } catch (err) {
      this.panel.webview.postMessage({
        type: 'update',
        files: [],
        branch: null,
        oob: [],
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
    if (this.sessionTimer) clearTimeout(this.sessionTimer);
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.promptsTimer) clearTimeout(this.promptsTimer);
    for (const w of this.oobWatchers.values()) w.close();
    this.oobWatchers.clear();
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
    <button id="clipboard-toggle" class="flat-btn" title="View and edit the clipboard">clipboard</button>
    <button id="prompts-toggle" class="flat-btn" title="Prompt library">prompts</button>
  </div>
  <div id="ticker" class="hidden"></div>

  <div id="main-row">
  <div id="left-col">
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

  <div id="divider" class="divider" title="Drag to resize"></div>

  <div id="bottom-section" class="section">
    <div class="section-bar">
      <button class="collapse-btn" id="bottom-collapse">▾</button>
      <span class="section-title" id="branch-title">Branch</span>
      <span id="branch-overview"></span>
    </div>
    <div id="commits" class="scroll-area"></div>
  </div>

  <div id="divider2" class="divider" title="Drag to resize"></div>

  <div id="session-section" class="section">
    <div class="section-bar">
      <button class="collapse-btn" id="session-collapse">▾</button>
      <span class="section-title">Claude session</span>
      <span id="session-title"></span>
      <span class="spacer"></span>
      <span id="session-pos"></span>
    </div>
    <div id="scrubber-row">
      <button id="msg-prev-user" class="flat-btn" title="Previous user message">◀❙</button>
      <button id="msg-prev" class="flat-btn" title="Previous message">◀</button>
      <input id="scrubber" type="range" min="0" max="0" value="0" step="1">
      <button id="msg-next" class="flat-btn" title="Next message">▶</button>
      <button id="msg-next-user" class="flat-btn" title="Next user message">❙▶</button>
      <span id="follow-badge" title="Following the latest message">live</span>
    </div>
    <div id="message-card" class="scroll-area"></div>
  </div>

  <div id="divider3" class="divider" title="Drag to resize"></div>

  <div id="oob-section" class="section">
    <div class="section-bar">
      <button class="collapse-btn" id="oob-collapse">▾</button>
      <span class="section-title">oob files</span>
      <span id="oob-overview"></span>
    </div>
    <div id="oob-list" class="scroll-area"></div>
  </div>
  </div>

  <div id="vdivider" class="hidden" title="Drag to resize"></div>

  <div id="prompts-panel" class="hidden">
    <div class="section-bar">
      <span class="section-title">Prompts</span>
      <span class="spacer"></span>
      <button id="prompt-import" class="flat-btn" title="Bulk-import prompts from a markdown file (headings become titles, each paragraph becomes a prompt)">import</button>
      <button id="prompt-export" class="flat-btn" title="Export all prompts to a markdown file">export</button>
      <button id="prompt-new" class="flat-btn" title="Add a prompt">＋ new</button>
    </div>
    <div id="prompts-toolbar">
      <input id="prompt-search" type="text" placeholder="search prompts…" spellcheck="false">
      <button id="prompt-search-clear" class="flat-btn" title="Clear filter" disabled>✕</button>
    </div>
    <div id="prompts-list" class="scroll-area"></div>
  </div>
  </div>

  <div id="clip-overlay" class="hidden">
    <div id="clip-modal">
      <div class="section-bar">
        <span class="section-title">Clipboard</span>
        <span class="spacer"></span>
        <button id="clip-close" class="flat-btn" title="Close (Esc)">✕</button>
      </div>
      <textarea id="clip-text" spellcheck="false" placeholder="(clipboard is empty)"></textarea>
      <div id="clip-actions">
        <span id="clip-hint" class="hidden">Tab selects the next [MARKER]</span>
        <button id="clip-save" class="seg-btn active">save to clipboard</button>
        <button id="clip-cancel" class="seg-btn">close</button>
      </div>
    </div>
  </div>

  <div id="toast" class="hidden"></div>

  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}

async function resolveRoot(): Promise<string | undefined> {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const activeFile = vscode.window.activeTextEditor?.document.uri;
  const startDir =
    folder ?? (activeFile?.scheme === 'file' ? path.dirname(activeFile.fsPath) : undefined);
  return startDir ? gitRoot(startDir) : undefined;
}

export function activate(context: vscode.ExtensionContext): void {
  // revive the panel after a window reload (VS Code discards webviews otherwise)
  context.subscriptions.push(
    vscode.window.registerWebviewPanelSerializer('babysitAgent.changes', {
      async deserializeWebviewPanel(panel: vscode.WebviewPanel): Promise<void> {
        const root = await resolveRoot();
        if (!root || ChangesPanel.current) {
          panel.dispose();
          return;
        }
        ChangesPanel.restore(panel, context, root);
      },
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('babysitAgent.showChanges', async () => {
      // resolveRoot prefers the workspace folder and falls back to the active
      // editor's file, so the command also works with no folder open.
      const root = await resolveRoot();
      if (!root) {
        vscode.window.showErrorMessage(
          'Babysit Agent: open a folder inside a git repository first (File > Open Folder).'
        );
        return;
      }
      ChangesPanel.show(context, root);
    })
  );
}

export function deactivate(): void {}

// @ts-check
(function () {
  const vscode = acquireVsCodeApi();

  // ---------- state ----------
  const saved = vscode.getState() || {};
  const state = {
    sort: saved.sort || 'latest',
    filter: saved.filter || 'all',
    pathQuery: saved.pathQuery || '',
    sinceMark: saved.sinceMark || false,
    tickerOpen: saved.tickerOpen || false,
    topPct: typeof saved.topPct === 'number' ? saved.topPct : 50,
    topCollapsed: saved.topCollapsed || false,
    bottomCollapsed: saved.bottomCollapsed || false,
    mark: saved.mark || null, // { head, hashes: {path: diffHash} }
  };
  const expanded = new Set(saved.expanded || []);
  const expandedCommits = new Set(saved.expandedCommits || []);
  /** @type {Map<string, string>} path -> last diff-hash the user has "seen" */
  const seen = new Map(Object.entries(saved.seen || {}));

  /** current data from the extension */
  let files = [];
  let branch = null;
  let events = [];
  let lastActivity = null;
  let error = '';
  /** diff-hash per path from the previous update, to flash rows that changed */
  let prevHashes = new Map();
  /** commit diff cache: hash -> {files, error} (commits are immutable) */
  const commitCache = new Map();
  const pendingCommits = new Set();

  function saveState() {
    vscode.setState({
      sort: state.sort,
      filter: state.filter,
      pathQuery: state.pathQuery,
      sinceMark: state.sinceMark,
      tickerOpen: state.tickerOpen,
      topPct: state.topPct,
      topCollapsed: state.topCollapsed,
      bottomCollapsed: state.bottomCollapsed,
      mark: state.mark,
      expanded: [...expanded],
      expandedCommits: [...expandedCommits],
      seen: Object.fromEntries(seen),
    });
  }

  // ---------- helpers ----------
  function hashStr(s) {
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return String(h);
  }

  function fmtRel(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    if (s < 60) return s + 's';
    const m = Math.floor(s / 60);
    if (m < 60) return m + 'm';
    const h = Math.floor(m / 60);
    if (h < 48) return h + 'h';
    return Math.floor(h / 24) + 'd';
  }

  function fmtClock(t) {
    const d = new Date(t);
    const p = (n) => String(n).padStart(2, '0');
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }

  function el(tag, className, text) {
    const e = document.createElement(tag);
    if (className) e.className = className;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  const OPEN_ICON =
    '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">' +
    '<path d="M6 1h8v8h-1V2.7L6.85 8.85l-.7-.7L12.3 2H6V1z"/>' +
    '<path d="M2 3h3v1H3v9h9v-2h1v3H2V3z"/></svg>';
  const TRASH_ICON =
    '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">' +
    '<path d="M6 2V1h4v1h4v1h-1v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3H2V2h4zm-2 1v11h8V3H4zm2 2h1v7H6V5zm3 0h1v7H9V5z"/></svg>';

  // ---------- static elements ----------
  const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));
  const heartbeatEl = $('heartbeat');
  const watchedAlertEl = $('watched-alert');
  const tickerToggleEl = $('ticker-toggle');
  const tickerEl = $('ticker');
  const topSection = $('top-section');
  const bottomSection = $('bottom-section');
  const dividerEl = $('divider');
  const filtersEl = $('filters');
  const pathFilterEl = /** @type {HTMLInputElement} */ ($('path-filter'));
  const sortEl = /** @type {HTMLSelectElement} */ ($('sort'));
  const listEl = $('list');
  const commitsEl = $('commits');
  const branchTitleEl = $('branch-title');
  const branchOverviewEl = $('branch-overview');
  const markBtn = $('mark-btn');
  const sinceMarkBtn = $('since-mark-btn');

  // ---------- toolbar wiring (built once; only counts change per update) ----------
  const FILTERS = [
    { key: 'all', label: 'All' },
    { key: 'new', label: 'New' },
    { key: 'changed', label: 'Changed' },
    { key: 'deleted', label: 'Deleted' },
  ];
  const filterButtons = new Map();
  for (const f of FILTERS) {
    const btn = el('button', 'seg-btn');
    btn.append(el('span', '', f.label + ' '), el('span', 'count', '0'));
    btn.addEventListener('click', () => {
      state.filter = f.key;
      renderTop();
    });
    filtersEl.appendChild(btn);
    filterButtons.set(f.key, btn);
  }

  sortEl.value = state.sort;
  sortEl.addEventListener('change', () => {
    state.sort = sortEl.value;
    renderTop();
  });

  pathFilterEl.value = state.pathQuery;
  pathFilterEl.addEventListener('input', () => {
    state.pathQuery = pathFilterEl.value;
    renderTop();
  });

  $('expand-all').addEventListener('click', () => {
    for (const f of visibleFiles()) expanded.add(f.path);
    renderTop();
  });
  $('collapse-all').addEventListener('click', () => {
    expanded.clear();
    renderTop();
  });

  markBtn.addEventListener('click', () => {
    state.mark = {
      head: branch && branch.commits[0] ? branch.commits[0].hash : null,
      hashes: Object.fromEntries(files.map((f) => [f.path, hashStr(f.diff)])),
    };
    renderTop();
    renderCommits();
  });

  sinceMarkBtn.addEventListener('click', () => {
    state.sinceMark = !state.sinceMark;
    renderTop();
  });

  tickerToggleEl.addEventListener('click', () => {
    state.tickerOpen = !state.tickerOpen;
    renderTicker();
    saveState();
  });

  // ---------- split layout ----------
  $('top-collapse').addEventListener('click', () => {
    state.topCollapsed = !state.topCollapsed;
    applyLayout();
    saveState();
  });
  $('bottom-collapse').addEventListener('click', () => {
    state.bottomCollapsed = !state.bottomCollapsed;
    applyLayout();
    saveState();
  });

  function applyLayout() {
    topSection.classList.toggle('collapsed', state.topCollapsed);
    bottomSection.classList.toggle('collapsed', state.bottomCollapsed);
    $('top-collapse').textContent = state.topCollapsed ? '▸' : '▾';
    $('bottom-collapse').textContent = state.bottomCollapsed ? '▸' : '▾';
    const bothOpen = !state.topCollapsed && !state.bottomCollapsed;
    dividerEl.style.display = bothOpen ? '' : 'none';
    if (state.topCollapsed) {
      topSection.style.flex = '0 0 auto';
      bottomSection.style.flex = state.bottomCollapsed ? '0 0 auto' : '1 1 0';
    } else if (state.bottomCollapsed) {
      topSection.style.flex = '1 1 0';
      bottomSection.style.flex = '0 0 auto';
    } else {
      topSection.style.flex = `0 0 ${state.topPct}%`;
      bottomSection.style.flex = '1 1 0';
    }
  }

  dividerEl.addEventListener('mousedown', (e) => {
    e.preventDefault();
    document.body.classList.add('dragging');
    const onMove = (ev) => {
      const total = document.body.clientHeight;
      const headerH = tickerEl.offsetTop + tickerEl.offsetHeight;
      const pct = ((ev.clientY - headerH) / Math.max(1, total - headerH)) * 100;
      state.topPct = Math.min(85, Math.max(10, pct));
      applyLayout();
    };
    const onUp = () => {
      document.body.classList.remove('dragging');
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      saveState();
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  });

  // ---------- header: heartbeat / alert / ticker ----------
  function renderHeartbeat() {
    if (lastActivity) {
      heartbeatEl.textContent = `last change ${fmtRel(Date.now() - lastActivity.time)} ago · ${lastActivity.text}`;
      heartbeatEl.classList.remove('idle');
    } else {
      heartbeatEl.textContent = 'no activity observed yet';
      heartbeatEl.classList.add('idle');
    }
  }
  setInterval(renderHeartbeat, 1000);

  function renderTicker() {
    tickerToggleEl.textContent = state.tickerOpen ? 'activity ▴' : 'activity ▾';
    tickerEl.classList.toggle('hidden', !state.tickerOpen);
    if (!state.tickerOpen) return;
    tickerEl.textContent = '';
    if (events.length === 0) {
      tickerEl.appendChild(el('div', 'ticker-row idle', 'no events yet this session'));
      return;
    }
    for (const ev of [...events].reverse()) {
      const row = el('div', 'ticker-row tick-' + ev.kind);
      if (ev.watched) row.classList.add('watched');
      row.append(el('span', 'tick-time', fmtClock(ev.time)), el('span', 'tick-text', ev.text));
      tickerEl.appendChild(row);
    }
  }

  // ---------- diff rendering (shared by both sections) ----------
  /**
   * Render a unified diff. Rows carry data-line (new-file line number) so a click
   * can open the editor at that line.
   */
  function renderDiff(diffText, binary, clickPath) {
    const container = el('div', 'diff');
    if (binary) {
      container.textContent = 'Binary file — no text diff.';
      container.classList.add('diff-note');
      return container;
    }
    if (!diffText.trim()) {
      container.textContent = 'No content changes (rename or mode change).';
      container.classList.add('diff-note');
      return container;
    }
    let inHunks = false;
    let newLine = 0;
    for (const line of diffText.split('\n')) {
      const isHunk = line.startsWith('@@');
      if (isHunk) inHunks = true;
      if (!inHunks) continue;
      const row = el('div', 'diff-line');
      if (isHunk) {
        row.classList.add('hunk');
        const m = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)/);
        if (m) newLine = parseInt(m[1], 10);
      } else if (line.startsWith('+')) {
        row.classList.add('add');
        row.dataset.line = String(newLine);
        newLine++;
      } else if (line.startsWith('-')) {
        row.classList.add('del');
        row.dataset.line = String(newLine);
      } else {
        row.dataset.line = String(newLine);
        newLine++;
      }
      row.textContent = line === '' ? ' ' : line;
      container.appendChild(row);
    }
    if (!inHunks) container.textContent = diffText;
    if (clickPath) {
      container.classList.add('clickable');
      container.addEventListener('click', (e) => {
        const t = /** @type {HTMLElement} */ (e.target);
        const row = t.closest ? t.closest('.diff-line') : null;
        if (row && /** @type {HTMLElement} */ (row).dataset.line) {
          vscode.postMessage({
            type: 'open',
            path: clickPath,
            line: parseInt(/** @type {HTMLElement} */ (row).dataset.line, 10),
          });
        }
      });
    }
    return container;
  }

  function statsSpan(additions, deletions, binary) {
    const stats = el('span', 'stats');
    if (binary) {
      stats.textContent = 'binary';
    } else {
      stats.append(el('span', 'stat-add', '+' + additions), ' ', el('span', 'stat-del', '−' + deletions));
    }
    return stats;
  }

  function iconButton(className, title, iconHtml, onClick) {
    const btn = el('button', 'icon-btn ' + className);
    btn.title = title;
    btn.innerHTML = iconHtml;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      onClick();
    });
    return btn;
  }

  // ---------- top section: uncommitted changes ----------
  const COMPARATORS = {
    latest: (a, b) => b.mtime - a.mtime || a.path.localeCompare(b.path),
    oldest: (a, b) => a.mtime - b.mtime || a.path.localeCompare(b.path),
    alpha: (a, b) => a.path.localeCompare(b.path),
    changes: (a, b) =>
      b.additions + b.deletions - (a.additions + a.deletions) || a.path.localeCompare(b.path),
  };

  function changedSinceMark(f) {
    if (!state.mark) return true;
    const marked = state.mark.hashes[f.path];
    return marked === undefined || marked !== hashStr(f.diff);
  }

  function visibleFiles() {
    const q = state.pathQuery.trim().toLowerCase();
    return files
      .filter((f) => state.filter === 'all' || f.status === state.filter)
      .filter((f) => !q || f.path.toLowerCase().includes(q))
      .filter((f) => !state.sinceMark || !state.mark || changedSinceMark(f))
      .sort(COMPARATORS[state.sort] || COMPARATORS.latest);
  }

  function renderFileEntry(f) {
    const diffHash = hashStr(f.diff);
    const entry = el('div', 'entry');
    if (f.watched) entry.classList.add('watched');
    const isOpen = expanded.has(f.path);
    const justChanged = prevHashes.has(f.path) && prevHashes.get(f.path) !== diffHash;
    if (justChanged) entry.classList.add('flash');

    const header = el('div', 'header');
    header.title = f.path;

    const chevron = el('span', 'chevron' + (isOpen ? ' open' : ''), '›');

    const unseen = el('span', 'unseen-dot');
    const isSeen = seen.get(f.path) === diffHash || isOpen;
    if (isOpen) seen.set(f.path, diffHash); // visible diff counts as seen
    unseen.classList.toggle('hidden', isSeen);

    const name = el('span', 'path', f.path);
    const badge = el('span', 'badge badge-' + f.status, f.status);

    header.append(chevron, unseen, name, badge, statsSpan(f.additions, f.deletions, f.binary));

    header.appendChild(
      iconButton('discard-btn', f.status === 'new' ? 'Delete new file' : 'Discard changes', TRASH_ICON, () =>
        vscode.postMessage({ type: 'discard', path: f.path, status: f.status })
      )
    );
    if (f.status !== 'deleted') {
      header.appendChild(
        iconButton('open-btn', 'Open in editor', OPEN_ICON, () =>
          vscode.postMessage({ type: 'open', path: f.path })
        )
      );
    }

    const body = el('div', 'body');
    if (isOpen) {
      body.appendChild(renderDiff(f.diff, f.binary, f.status !== 'deleted' ? f.path : null));
    } else {
      body.style.display = 'none';
    }

    header.addEventListener('click', () => {
      if (expanded.has(f.path)) {
        expanded.delete(f.path);
      } else {
        expanded.add(f.path);
        seen.set(f.path, diffHash);
      }
      renderTop();
    });

    entry.append(header, body);
    return entry;
  }

  function renderTop() {
    saveState();

    for (const f of FILTERS) {
      const btn = filterButtons.get(f.key);
      const count = f.key === 'all' ? files.length : files.filter((x) => x.status === f.key).length;
      btn.querySelector('.count').textContent = String(count);
      btn.classList.toggle('active', state.filter === f.key);
    }
    sinceMarkBtn.classList.toggle('hidden', !state.mark);
    sinceMarkBtn.classList.toggle('active', state.sinceMark);
    markBtn.textContent = state.mark ? 're-mark reviewed' : 'mark reviewed';
    watchedAlertEl.classList.toggle('hidden', !files.some((f) => f.watched));

    const scrollTop = listEl.scrollTop;
    listEl.textContent = '';

    if (error) {
      listEl.appendChild(el('div', 'message error', error));
      return;
    }
    const visible = visibleFiles();
    if (visible.length === 0) {
      listEl.appendChild(
        el(
          'div',
          'message',
          files.length === 0
            ? 'Working tree clean — no uncommitted changes.'
            : 'No files match the current filters.'
        )
      );
    } else {
      for (const f of visible) listEl.appendChild(renderFileEntry(f));
    }
    listEl.scrollTop = scrollTop;
    saveState(); // seen may have been updated while rendering expanded entries
  }

  // ---------- bottom section: branch commits ----------
  function commitIsSinceMark(hash) {
    if (!state.mark) return false;
    if (!state.mark.head) return true;
    if (!branch) return false;
    const idx = branch.commits.findIndex((c) => c.hash === state.mark.head);
    if (idx === -1) return true;
    return branch.commits.findIndex((c) => c.hash === hash) < idx;
  }

  function renderCommitBody(body, hash) {
    body.textContent = '';
    const cached = commitCache.get(hash);
    if (!cached) {
      body.appendChild(el('div', 'message', 'Loading diff…'));
      if (!pendingCommits.has(hash)) {
        pendingCommits.add(hash);
        vscode.postMessage({ type: 'commitDiff', hash });
      }
      return;
    }
    if (cached.error) {
      body.appendChild(el('div', 'message error', cached.error));
      return;
    }
    for (const cf of cached.files) {
      const fileHead = el('div', 'commit-file-head');
      fileHead.append(el('span', 'path', cf.path), statsSpan(cf.additions, cf.deletions, cf.binary));
      fileHead.appendChild(
        iconButton('open-btn', 'Open in editor', OPEN_ICON, () =>
          vscode.postMessage({ type: 'open', path: cf.path })
        )
      );
      body.append(fileHead, renderDiff(cf.diff, cf.binary, cf.path));
    }
    if (cached.files.length === 0) {
      body.appendChild(el('div', 'message', 'Empty diff (merge commit?)'));
    }
  }

  function renderCommits() {
    const scrollTop = commitsEl.scrollTop;
    commitsEl.textContent = '';

    if (!branch) {
      branchTitleEl.textContent = 'Branch';
      branchOverviewEl.textContent = '';
      commitsEl.appendChild(el('div', 'message', error || 'No branch information.'));
      return;
    }

    branchTitleEl.textContent = branch.name === 'HEAD' ? '(detached HEAD)' : branch.name;
    const parts = [];
    parts.push(
      branch.baseRef
        ? `${branch.commits.length} commit${branch.commits.length === 1 ? '' : 's'} ahead of ${branch.baseRef}`
        : `last ${branch.commits.length} commits`
    );
    if (branch.commits.length > 0) {
      parts.push(`${branch.filesTouched} files`);
    }
    branchOverviewEl.textContent = ' · ' + parts.join(' · ') + ' · ';
    branchOverviewEl.appendChild(
      statsSpan(branch.totalAdditions, branch.totalDeletions, false)
    );

    if (branch.commits.length === 0) {
      commitsEl.appendChild(el('div', 'message', 'No commits on this branch yet.'));
      return;
    }

    for (const c of branch.commits) {
      const entry = el('div', 'entry commit-entry');
      const isOpen = expandedCommits.has(c.hash);

      const header = el('div', 'header');
      header.title = c.subject;
      const chevron = el('span', 'chevron' + (isOpen ? ' open' : ''), '›');
      header.appendChild(chevron);
      if (commitIsSinceMark(c.hash)) {
        header.appendChild(el('span', 'unseen-dot', ''));
      }
      header.append(
        el('span', 'commit-hash', c.short),
        el('span', 'path', c.subject),
        el('span', 'commit-time', fmtRel(Date.now() - c.time) + ' ago'),
        el('span', 'commit-files', c.fileCount + ' file' + (c.fileCount === 1 ? '' : 's')),
        statsSpan(c.additions, c.deletions, false)
      );

      const body = el('div', 'body');
      if (isOpen) {
        renderCommitBody(body, c.hash);
      } else {
        body.style.display = 'none';
      }

      header.addEventListener('click', () => {
        if (expandedCommits.has(c.hash)) expandedCommits.delete(c.hash);
        else expandedCommits.add(c.hash);
        renderCommits();
        saveState();
      });

      entry.append(header, body);
      commitsEl.appendChild(entry);
    }
    commitsEl.scrollTop = scrollTop;
  }

  // ---------- messages from the extension ----------
  window.addEventListener('message', (e) => {
    const msg = e.data;
    if (msg.type === 'update') {
      const newHashes = new Map(msg.files.map((f) => [f.path, hashStr(f.diff)]));
      // drop seen entries for files no longer in the change set (committed/reverted)
      for (const p of [...seen.keys()]) {
        if (!newHashes.has(p)) seen.delete(p);
      }
      files = msg.files;
      branch = msg.branch;
      events = msg.events || [];
      lastActivity = msg.lastActivity;
      error = msg.error || '';
      renderHeartbeat();
      renderTicker();
      renderTop();
      renderCommits();
      prevHashes = newHashes;
    } else if (msg.type === 'commitDiff') {
      pendingCommits.delete(msg.hash);
      commitCache.set(msg.hash, { files: msg.files || [], error: msg.error || '' });
      renderCommits();
    }
  });

  // ---------- boot ----------
  applyLayout();
  renderHeartbeat();
  renderTicker();
  renderTop();
  renderCommits();
  vscode.postMessage({ type: 'ready' });
})();

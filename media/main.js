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
    topPct: typeof saved.topPct === 'number' ? saved.topPct : 40,
    botPct: typeof saved.botPct === 'number' ? saved.botPct : 30,
    sessionPct: typeof saved.sessionPct === 'number' ? saved.sessionPct : 25,
    oobPct: typeof saved.oobPct === 'number' ? saved.oobPct : 20,
    topCollapsed: saved.topCollapsed || false,
    bottomCollapsed: saved.bottomCollapsed || false,
    sessionCollapsed: saved.sessionCollapsed || false,
    oobCollapsed: saved.oobCollapsed || false,
    promptsOpen: saved.promptsOpen || false,
    promptsPct: typeof saved.promptsPct === 'number' ? saved.promptsPct : 35,
    promptSearch: saved.promptSearch || '',
    mark: saved.mark || null, // { head, hashes: {path: diffHash} }
  };
  const expanded = new Set(saved.expanded || []);
  const expandedCommits = new Set(saved.expandedCommits || []);
  /** @type {Set<string>} absolute paths of expanded oob files */
  const oobExpanded = new Set(saved.oobExpanded || []);
  /** @type {Map<string, string>} path -> last diff-hash the user has "seen" */
  const seen = new Map(Object.entries(saved.seen || {}));

  /** current data from the extension */
  let files = [];
  let branch = null;
  /** oob file groups from the extension: [{namespace, label, dir, files}] */
  let oobGroups = [];
  let events = [];
  let lastActivity = null;
  let error = '';
  /** diff-hash per path from the previous update, to flash rows that changed */
  let prevHashes = new Map();
  /** commit diff cache: hash -> {files, error} (commits are immutable) */
  const commitCache = new Map();
  const pendingCommits = new Set();

  /** Claude session state: follow=true pins the scrubber to the latest message */
  let session = null; // {id, title, startIndex, messages}
  let follow = true;
  let anchorAbs = 0; // absolute message index when not following

  /** prompt library */
  let prompts = [];
  let editingPromptId = null; // prompt id, or 'new' for a draft

  function saveState() {
    vscode.setState({
      sort: state.sort,
      filter: state.filter,
      pathQuery: state.pathQuery,
      sinceMark: state.sinceMark,
      tickerOpen: state.tickerOpen,
      topPct: state.topPct,
      botPct: state.botPct,
      sessionPct: state.sessionPct,
      oobPct: state.oobPct,
      topCollapsed: state.topCollapsed,
      bottomCollapsed: state.bottomCollapsed,
      sessionCollapsed: state.sessionCollapsed,
      oobCollapsed: state.oobCollapsed,
      promptsOpen: state.promptsOpen,
      promptsPct: state.promptsPct,
      promptSearch: state.promptSearch,
      mark: state.mark,
      expanded: [...expanded],
      expandedCommits: [...expandedCommits],
      oobExpanded: [...oobExpanded],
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
  const COPY_ICON =
    '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">' +
    '<path d="M4 1h7l3 3v7h-1V5h-3V2H5v9H4V1zm1 4h6v10H2V5h3zm-2 1v8h7V6H3z"/></svg>';

  /** Distinct {{name}} placeholders in a prompt (mirrors extractTokens in src/prompts.ts). */
  function promptTokens(text) {
    const found = [];
    for (const m of text.matchAll(/\{\{([^{}]*)\}\}/g)) {
      const name = m[1].trim();
      if (name && !found.includes(name)) found.push(name);
    }
    return found;
  }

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

  // ---------- split layout (four sections, three dividers) ----------
  const sessionSection = $('session-section');
  const oobSection = $('oob-section');
  const divider2El = $('divider2');
  const divider3El = $('divider3');

  // ordered top-to-bottom; DIVIDERS[i] sits between SECTIONS[i] and SECTIONS[i+1]
  const SECTIONS = [
    { el: topSection, collapse: 'top-collapse', collapsedKey: 'topCollapsed', pctKey: 'topPct' },
    { el: bottomSection, collapse: 'bottom-collapse', collapsedKey: 'bottomCollapsed', pctKey: 'botPct' },
    { el: sessionSection, collapse: 'session-collapse', collapsedKey: 'sessionCollapsed', pctKey: 'sessionPct' },
    { el: oobSection, collapse: 'oob-collapse', collapsedKey: 'oobCollapsed', pctKey: 'oobPct' },
  ];
  const DIVIDERS = [dividerEl, divider2El, divider3El];

  for (const s of SECTIONS) {
    // the whole bar toggles the section; controls sitting in it (mark reviewed,
    // since mark, …) do their own thing — only the chevron button falls through
    $(s.collapse).closest('.section-bar').addEventListener('click', (e) => {
      const t = /** @type {HTMLElement} */ (e.target);
      if (t.closest('button, input, select, a') && !t.closest('.collapse-btn')) return;
      state[s.collapsedKey] = !state[s.collapsedKey];
      applyLayout();
      saveState();
    });
  }

  // The pct values are relative weights: every open section is sized to its
  // share of the open sections' total, so the column is always fully split
  // between them (no single section absorbs the remainder and starves).
  function openWeightSum() {
    let s = 0;
    SECTIONS.forEach((sec) => {
      if (!state[sec.collapsedKey]) s += state[sec.pctKey];
    });
    return s || 1;
  }

  function applyLayout() {
    const openFlags = SECTIONS.map((s) => !state[s.collapsedKey]);
    const sum = openWeightSum();
    SECTIONS.forEach((s, i) => {
      const open = openFlags[i];
      s.el.classList.toggle('collapsed', !open);
      $(s.collapse).textContent = open ? '▾' : '▸';
      s.el.style.flex = open ? `1 1 ${(state[s.pctKey] / sum) * 100}%` : '0 0 auto';
    });
    DIVIDERS.forEach((d, i) => {
      const anyLaterOpen = openFlags.slice(i + 1).some(Boolean);
      d.style.display = openFlags[i] && anyLaterOpen ? '' : 'none';
    });
  }

  // A divider is a two-pane splitter: dragging it moves the boundary between the
  // section above it and the next open section below, transferring weight only
  // between that pair, so the other sections keep their sizes.
  function dragDivider(divider, aboveIdx) {
    divider.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const above = SECTIONS[aboveIdx];
      let belowIdx = -1;
      for (let i = aboveIdx + 1; i < SECTIONS.length; i++) {
        if (!state[SECTIONS[i].collapsedKey]) {
          belowIdx = i;
          break;
        }
      }
      if (belowIdx === -1) return; // nothing open below; divider is hidden anyway
      const below = SECTIONS[belowIdx];
      const parent = above.el.parentElement;
      const parentH = parent ? parent.clientHeight : 1;
      const sum = openWeightSum();
      const top = above.el.getBoundingClientRect().top;
      const pairWeight = state[above.pctKey] + state[below.pctKey];
      const pairPx = (pairWeight / sum) * parentH;
      const minPx = 30;

      document.body.classList.add('dragging');
      const onMove = (ev) => {
        let abovePx = ev.clientY - top;
        abovePx = Math.max(minPx, Math.min(pairPx - minPx, abovePx));
        const aboveWeight = (abovePx / Math.max(1, parentH)) * sum;
        state[above.pctKey] = aboveWeight;
        state[below.pctKey] = pairWeight - aboveWeight;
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
  }
  dragDivider(dividerEl, 0);
  dragDivider(divider2El, 1);
  dragDivider(divider3El, 2);

  // ---------- prompts panel (right column) ----------
  const promptsPanelEl = $('prompts-panel');
  const vdividerEl = $('vdivider');
  const promptsToggleEl = $('prompts-toggle');
  const promptsListEl = $('prompts-list');
  const promptSearchEl = /** @type {HTMLInputElement} */ ($('prompt-search'));
  const toastEl = $('toast');
  let toastTimer;

  function toast(text) {
    toastEl.textContent = text;
    toastEl.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.add('hidden'), 1600);
  }

  function applyPromptsLayout() {
    promptsPanelEl.classList.toggle('hidden', !state.promptsOpen);
    vdividerEl.classList.toggle('hidden', !state.promptsOpen);
    promptsToggleEl.classList.toggle('active', state.promptsOpen);
    promptsPanelEl.style.flex = `0 0 ${state.promptsPct}%`;
  }

  promptsToggleEl.addEventListener('click', () => {
    state.promptsOpen = !state.promptsOpen;
    applyPromptsLayout();
    saveState();
  });

  vdividerEl.addEventListener('mousedown', (e) => {
    e.preventDefault();
    document.body.classList.add('dragging-h');
    const onMove = (ev) => {
      const w = document.body.clientWidth;
      state.promptsPct = Math.min(70, Math.max(15, ((w - ev.clientX) / Math.max(1, w)) * 100));
      applyPromptsLayout();
    };
    const onUp = () => {
      document.body.classList.remove('dragging-h');
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      saveState();
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  });

  const promptSearchClearEl = /** @type {HTMLButtonElement} */ ($('prompt-search-clear'));

  function syncSearchClear() {
    promptSearchClearEl.disabled = promptSearchEl.value === '';
  }

  promptSearchEl.value = state.promptSearch;
  syncSearchClear();
  promptSearchEl.addEventListener('input', () => {
    state.promptSearch = promptSearchEl.value;
    syncSearchClear();
    renderPrompts();
  });

  promptSearchClearEl.addEventListener('click', () => {
    promptSearchEl.value = '';
    state.promptSearch = '';
    syncSearchClear();
    renderPrompts();
    promptSearchEl.focus();
  });

  $('prompt-import').addEventListener('click', () => vscode.postMessage({ type: 'promptImport' }));
  $('prompt-export').addEventListener('click', () => vscode.postMessage({ type: 'promptExport' }));

  $('prompt-new').addEventListener('click', () => {
    editingPromptId = 'new';
    if (!state.promptsOpen) {
      state.promptsOpen = true;
      applyPromptsLayout();
    }
    renderPrompts();
  });

  const PENCIL_ICON =
    '<svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">' +
    '<path d="M12.9 1.1a1.5 1.5 0 0 1 2.1 2.1l-.9.9-2.1-2.1.9-.9zM10.9 3.1 2 12v2.1h2.1l8.9-8.9-2.1-2.1z"/></svg>';

  function promptEditor(prompt) {
    const wrap = el('div', 'prompt-editor');
    const titleInput = /** @type {HTMLInputElement} */ (el('input', 'prompt-title-input'));
    titleInput.type = 'text';
    titleInput.placeholder = 'title';
    titleInput.value = prompt ? prompt.title : '';
    const textArea = /** @type {HTMLTextAreaElement} */ (el('textarea', 'prompt-textarea'));
    textArea.placeholder = 'prompt text…';
    textArea.value = prompt ? prompt.text : '';
    textArea.rows = 8;

    const actions = el('div', 'prompt-actions');
    const save = el('button', 'seg-btn active', 'save');
    const cancel = el('button', 'seg-btn', 'cancel');
    save.addEventListener('click', () => {
      const text = textArea.value.trim();
      if (!text) {
        toast('Prompt text is empty — not saved');
        return;
      }
      if (prompt) {
        vscode.postMessage({ type: 'promptUpdate', id: prompt.id, title: titleInput.value, text });
      } else {
        vscode.postMessage({ type: 'promptAdd', title: titleInput.value, text });
        scrollPromptsToEnd = true; // reveal it when the extension posts the new list
      }
      editingPromptId = null;
      // list re-renders when the extension posts the updated prompts
    });
    cancel.addEventListener('click', () => {
      editingPromptId = null;
      renderPrompts();
    });
    actions.append(save, cancel);
    wrap.append(titleInput, textArea, actions);
    return wrap;
  }

  let dragPromptId = null;
  let scrollPromptsToEnd = false;

  function clearDropMarkers() {
    for (const c of promptsListEl.querySelectorAll('.drop-above, .drop-below')) {
      c.classList.remove('drop-above', 'drop-below');
    }
  }

  function wirePromptDrag(card, p) {
    card.draggable = true;
    card.addEventListener('dragstart', (e) => {
      dragPromptId = p.id;
      card.classList.add('dragging-card');
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', p.id);
    });
    card.addEventListener('dragend', () => {
      dragPromptId = null;
      card.classList.remove('dragging-card');
      clearDropMarkers();
    });
    card.addEventListener('dragover', (e) => {
      if (!dragPromptId || dragPromptId === p.id) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      const rect = card.getBoundingClientRect();
      clearDropMarkers();
      card.classList.add(e.clientY < rect.top + rect.height / 2 ? 'drop-above' : 'drop-below');
    });
    card.addEventListener('dragleave', () => card.classList.remove('drop-above', 'drop-below'));
    card.addEventListener('drop', (e) => {
      e.preventDefault();
      if (!dragPromptId || dragPromptId === p.id) return;
      const rect = card.getBoundingClientRect();
      const before = e.clientY < rect.top + rect.height / 2;
      const ids = prompts.map((x) => x.id).filter((x) => x !== dragPromptId);
      ids.splice(ids.indexOf(p.id) + (before ? 0 : 1), 0, dragPromptId);
      const byId = new Map(prompts.map((x) => [x.id, x]));
      prompts = ids.map((x) => byId.get(x)); // optimistic; extension confirms with a prompts message
      dragPromptId = null;
      renderPrompts();
      vscode.postMessage({ type: 'promptReorder', ids });
    });
  }

  function renderPromptCard(p) {
    const card = el('div', 'prompt-card');
    if (editingPromptId === p.id) {
      card.appendChild(promptEditor(p));
      return card;
    }
    // reordering a filtered or mid-edit list is ambiguous — only drag the full list
    if (!state.promptSearch.trim() && !editingPromptId) wirePromptDrag(card, p);

    const tokens = promptTokens(p.text);
    const head = el('div', 'prompt-head');
    head.appendChild(el('span', 'prompt-title', p.title));
    if (tokens.length > 0) {
      const badge = el('span', 'badge badge-tokens', '{{ }} ' + tokens.length);
      badge.title = 'Asks for a value when copied: ' + tokens.join(', ');
      head.appendChild(badge);
    }
    head.appendChild(
      iconButton('edit-btn', 'Edit prompt', PENCIL_ICON, () => {
        editingPromptId = p.id;
        renderPrompts();
      })
    );
    head.appendChild(
      iconButton('discard-btn', 'Delete prompt', TRASH_ICON, () =>
        vscode.postMessage({ type: 'promptDelete', id: p.id, title: p.title })
      )
    );

    const body = el('div', 'prompt-body');
    body.innerHTML = renderMarkdown(p.text);
    body.title = 'Click to copy';

    card.addEventListener('click', (e) => {
      const t = /** @type {HTMLElement} */ (e.target);
      if (t.closest('.icon-btn') || t.closest('a')) return;
      // fill:true lets the extension prompt for {{token}} values before copying;
      // it toasts the outcome itself in that case, since it may end in a cancel
      vscode.postMessage({ type: 'copy', text: p.text, title: p.title, fill: true });
      if (tokens.length === 0) toast('Copied “' + p.title + '”');
    });

    card.append(head, body);
    return card;
  }

  function renderPrompts() {
    saveState();
    promptsListEl.textContent = '';

    const q = state.promptSearch.trim().toLowerCase();
    const visible = prompts.filter(
      (p) => !q || p.title.toLowerCase().includes(q) || p.text.toLowerCase().includes(q)
    );
    if (visible.length === 0 && editingPromptId !== 'new') {
      promptsListEl.appendChild(
        el('div', 'message', prompts.length === 0 ? 'No prompts yet — click “＋ new”.' : 'No prompts match the search.')
      );
      return;
    }
    for (const p of visible) promptsListEl.appendChild(renderPromptCard(p));

    // a new prompt is appended to the library, so draft it at the bottom — and scroll
    // there, or the editor opens off-screen in a long list
    if (editingPromptId === 'new') {
      const card = promptsListEl.appendChild(el('div', 'prompt-card'));
      const editor = card.appendChild(promptEditor(null));
      const title = editor.querySelector('.prompt-title-input');
      if (title) /** @type {HTMLInputElement} */ (title).focus();
    }
    if (editingPromptId === 'new' || scrollPromptsToEnd) {
      scrollPromptsToEnd = false;
      promptsListEl.scrollTop = promptsListEl.scrollHeight;
    }
  }

  // ---------- clipboard modal ----------
  const clipOverlayEl = $('clip-overlay');
  const clipTextEl = /** @type {HTMLTextAreaElement} */ ($('clip-text'));
  const clipHintEl = $('clip-hint');

  /** Inline [MARKER] placeholder; `](` is a markdown link (mirrors INLINE_MARKER_RE in src/prompts.ts). */
  const MARKER_RE = /\[[A-Z][A-Z0-9 _-]*\](?!\()/g;

  /** Select the next [MARKER] at or after pos, wrapping to the start; false when there is none. */
  function selectNextMarker(pos) {
    const text = clipTextEl.value;
    MARKER_RE.lastIndex = pos;
    let m = MARKER_RE.exec(text);
    if (!m && pos > 0) {
      MARKER_RE.lastIndex = 0;
      m = MARKER_RE.exec(text);
    }
    if (!m) return false;
    clipTextEl.setSelectionRange(m.index, m.index + m[0].length);
    return true;
  }

  function openClipModal(text, selectMarker) {
    clipTextEl.value = text;
    clipOverlayEl.classList.remove('hidden');
    clipTextEl.focus();
    const onMarker = selectMarker && selectNextMarker(0);
    if (!onMarker) clipTextEl.setSelectionRange(0, 0);
    MARKER_RE.lastIndex = 0;
    clipHintEl.classList.toggle('hidden', !MARKER_RE.test(text));
  }

  function closeClipModal() {
    clipOverlayEl.classList.add('hidden');
  }

  $('clipboard-toggle').addEventListener('click', () =>
    vscode.postMessage({ type: 'clipboardRead' })
  );
  $('clip-close').addEventListener('click', closeClipModal);
  $('clip-cancel').addEventListener('click', closeClipModal);
  $('clip-save').addEventListener('click', () => {
    vscode.postMessage({ type: 'copy', text: clipTextEl.value });
    closeClipModal();
    toast('Clipboard updated');
  });
  clipOverlayEl.addEventListener('click', (e) => {
    if (e.target === clipOverlayEl) closeClipModal();
  });
  clipTextEl.addEventListener('keydown', (e) => {
    // Tab hops to the next [MARKER] so several placeholders can be filled in a row
    if (e.key === 'Tab' && !e.shiftKey && selectNextMarker(clipTextEl.selectionEnd)) {
      e.preventDefault();
    }
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !clipOverlayEl.classList.contains('hidden')) closeClipModal();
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
    // every line of a new file's diff is an addition, so the "+" gutter is pure noise —
    // the green background already says it; drop it and show the file as it reads
    const isNewFile = /^new file mode /m.test(diffText);
    let inHunks = false;
    let newLine = 0;
    for (const line of diffText.split('\n')) {
      const isHunk = line.startsWith('@@');
      if (isHunk) inHunks = true;
      if (!inHunks) continue;
      const row = el('div', 'diff-line');
      let text = line;
      if (isHunk) {
        row.classList.add('hunk');
        const m = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)/);
        if (m) newLine = parseInt(m[1], 10);
      } else if (line.startsWith('+')) {
        row.classList.add('add');
        row.dataset.line = String(newLine);
        newLine++;
        if (isNewFile) text = line.slice(1);
      } else if (line.startsWith('-')) {
        row.classList.add('del');
        row.dataset.line = String(newLine);
      } else {
        row.dataset.line = String(newLine);
        newLine++;
      }
      row.textContent = text === '' ? ' ' : text;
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

  // ---------- oob section: out-of-band files ----------
  const oobListEl = $('oob-list');
  const oobOverviewEl = $('oob-overview');

  /** Plain (uncolored) file body — the changes accordion viewer, minus the diff coloring. */
  function renderOobBody(f) {
    if (f.binary) {
      const note = el('div', 'diff-note', 'Binary file — no preview.');
      return note;
    }
    const container = el('div', 'diff oob-plain clickable');
    if (!f.content) {
      container.appendChild(el('div', 'diff-line', ' '));
    } else {
      for (const line of f.content.split('\n')) {
        container.appendChild(el('div', 'diff-line', line === '' ? ' ' : line));
      }
    }
    if (f.truncated) container.appendChild(el('div', 'diff-note', '… (truncated)'));
    container.addEventListener('click', () => vscode.postMessage({ type: 'openPath', path: f.fsPath }));
    return container;
  }

  function renderOobEntry(f) {
    const entry = el('div', 'entry');
    const isOpen = oobExpanded.has(f.fsPath);

    const header = el('div', 'header');
    header.title = f.fsPath;
    const chevron = el('span', 'chevron' + (isOpen ? ' open' : ''), '›');
    const name = el('span', 'path', f.path);
    header.append(chevron, name, el('span', 'spacer'));
    header.appendChild(
      iconButton('open-btn', 'Open in editor', OPEN_ICON, () =>
        vscode.postMessage({ type: 'openPath', path: f.fsPath })
      )
    );

    const body = el('div', 'body');
    if (isOpen) body.appendChild(renderOobBody(f));
    else body.style.display = 'none';

    header.addEventListener('click', () => {
      if (oobExpanded.has(f.fsPath)) oobExpanded.delete(f.fsPath);
      else oobExpanded.add(f.fsPath);
      renderOob();
    });

    entry.append(header, body);
    return entry;
  }

  function renderOob() {
    const scrollTop = oobListEl.scrollTop;
    oobListEl.textContent = '';
    const total = oobGroups.reduce((n, g) => n + g.files.length, 0);
    oobOverviewEl.textContent = total ? `${total} file${total === 1 ? '' : 's'}` : '';

    for (const g of oobGroups) {
      oobListEl.appendChild(el('div', 'oob-group', g.label));
      if (g.files.length === 0) {
        oobListEl.appendChild(el('div', 'oob-empty', '(none)'));
      } else {
        for (const f of g.files) oobListEl.appendChild(renderOobEntry(f));
      }
    }
    oobListEl.scrollTop = scrollTop;
    saveState();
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
      commitsEl.appendChild(el('div', 'message', error || 'No commits on this branch yet.'));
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

  // ---------- markdown (escape-first: all HTML is escaped before formatting) ----------
  function escapeHtml(s) {
    return s
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function inlineMd(s) {
    return s
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[\s(])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2">$1</a>');
  }

  /** Minimal markdown -> HTML. Input is escaped first, so no raw HTML survives. */
  function renderMarkdown(text) {
    const out = [];
    const lines = escapeHtml(text).split('\n');
    let i = 0;
    let listTag = null;
    const closeList = () => {
      if (listTag) {
        out.push('</' + listTag + '>');
        listTag = null;
      }
    };
    while (i < lines.length) {
      const line = lines[i];
      const fence = line.match(/^```/);
      if (fence) {
        closeList();
        const code = [];
        i++;
        while (i < lines.length && !lines[i].startsWith('```')) code.push(lines[i++]);
        i++; // closing fence
        out.push('<pre class="md-code">' + code.join('\n') + '</pre>');
        continue;
      }
      const heading = line.match(/^(#{1,4})\s+(.*)$/);
      if (heading) {
        closeList();
        const level = Math.min(4, heading[1].length + 2); // h3..h4 sizes, chat-scale
        out.push(`<div class="md-h md-h${level}">` + inlineMd(heading[2]) + '</div>');
        i++;
        continue;
      }
      const bullet = line.match(/^\s*[-*]\s+(.*)$/);
      const numbered = line.match(/^\s*\d+[.)]\s+(.*)$/);
      if (bullet || numbered) {
        const tag = bullet ? 'ul' : 'ol';
        if (listTag !== tag) {
          closeList();
          out.push('<' + tag + '>');
          listTag = tag;
        }
        out.push('<li>' + inlineMd((bullet || numbered)[1]) + '</li>');
        i++;
        continue;
      }
      closeList();
      const quote = line.match(/^&gt;\s?(.*)$/);
      if (quote) {
        out.push('<div class="md-quote">' + inlineMd(quote[1]) + '</div>');
      } else if (line.trim() === '') {
        out.push('<div class="md-gap"></div>');
      } else {
        out.push('<div>' + inlineMd(line) + '</div>');
      }
      i++;
    }
    closeList();
    return out.join('');
  }

  // ---------- Claude session scrubber ----------
  const scrubberEl = /** @type {HTMLInputElement} */ ($('scrubber'));
  const messageCardEl = $('message-card');
  const sessionTitleEl = $('session-title');
  const sessionPosEl = $('session-pos');
  const followBadgeEl = $('follow-badge');

  const KIND_LABEL = { user: 'You', assistant: 'Claude', thinking: 'Claude (thinking)', tool: 'Tool' };
  const prevUserBtn = /** @type {HTMLButtonElement} */ ($('msg-prev-user'));
  const nextUserBtn = /** @type {HTMLButtonElement} */ ($('msg-next-user'));

  function sessionTotal() {
    return session ? session.startIndex + session.messages.length : 0;
  }

  function currentAbs() {
    const total = sessionTotal();
    if (total === 0) return 0;
    return follow ? total - 1 : Math.min(anchorAbs, total - 1);
  }

  /** Absolute index of the nearest user message in `dir` (-1/+1), or -1 if there is none. */
  function findUserMessage(dir) {
    if (!session) return -1;
    const total = sessionTotal();
    for (let abs = currentAbs() + dir; abs >= session.startIndex && abs < total; abs += dir) {
      const msg = session.messages[abs - session.startIndex];
      if (msg && msg.kind === 'user') return abs;
    }
    return -1;
  }

  function jumpToUser(dir) {
    const abs = findUserMessage(dir);
    if (abs >= 0) scrubTo(abs); // scrubTo drops follow mode unless we land on the latest
  }

  function renderSession() {
    prevUserBtn.disabled = findUserMessage(-1) < 0;
    nextUserBtn.disabled = findUserMessage(1) < 0;
    if (!session || session.messages.length === 0) {
      sessionTitleEl.textContent = '';
      sessionPosEl.textContent = '';
      followBadgeEl.classList.add('hidden');
      scrubberEl.max = '0';
      scrubberEl.value = '0';
      messageCardEl.textContent = '';
      messageCardEl.appendChild(
        el('div', 'message', 'No Claude Code session found for this folder yet.')
      );
      return;
    }

    sessionTitleEl.textContent = session.title ? '· ' + session.title : '';
    const total = sessionTotal();
    const abs = currentAbs();
    scrubberEl.max = String(total - 1);
    scrubberEl.value = String(abs);
    sessionPosEl.textContent = `${abs + 1}/${total}`;
    followBadgeEl.classList.toggle('hidden', !follow);

    const msg = session.messages[abs - session.startIndex];
    messageCardEl.textContent = '';
    if (!msg) {
      messageCardEl.appendChild(
        el('div', 'message', 'Message no longer available (session window moved).')
      );
      return;
    }

    const head = el('div', 'msg-head');
    head.append(
      el('span', 'msg-role msg-role-' + msg.kind, msg.tool ? 'Tool · ' + msg.tool : KIND_LABEL[msg.kind] || msg.kind),
      el('span', 'msg-time', msg.time ? fmtClock(msg.time) : ''),
      el('span', 'spacer'),
      iconButton('copy-btn', 'Copy message', COPY_ICON, () => {
        vscode.postMessage({ type: 'copy', text: msg.text || '' });
        toast('Copied message');
      })
    );
    messageCardEl.appendChild(head);

    const body = el('div', 'msg-body msg-' + msg.kind);
    if (msg.kind === 'tool') {
      body.textContent = msg.text || '(no summary)';
    } else if (msg.kind === 'thinking') {
      body.textContent = msg.text;
    } else {
      body.innerHTML = renderMarkdown(msg.text);
    }
    messageCardEl.appendChild(body);
  }

  function scrubTo(abs) {
    const total = sessionTotal();
    if (total === 0) return;
    const clamped = Math.max(0, Math.min(total - 1, abs));
    follow = clamped === total - 1; // far right always means "latest"
    anchorAbs = clamped;
    renderSession();
  }

  scrubberEl.addEventListener('input', () => scrubTo(parseInt(scrubberEl.value, 10)));
  $('msg-prev').addEventListener('click', () => scrubTo(currentAbs() - 1));
  $('msg-next').addEventListener('click', () => scrubTo(currentAbs() + 1));
  prevUserBtn.addEventListener('click', () => jumpToUser(-1));
  nextUserBtn.addEventListener('click', () => jumpToUser(1));
  window.addEventListener('keydown', (e) => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
    if (e.key === 'ArrowLeft') scrubTo(currentAbs() - 1);
    else if (e.key === 'ArrowRight') scrubTo(currentAbs() + 1);
  });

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
      oobGroups = msg.oob || [];
      events = msg.events || [];
      lastActivity = msg.lastActivity;
      error = msg.error || '';
      renderHeartbeat();
      renderTicker();
      renderTop();
      renderCommits();
      renderOob();
      prevHashes = newHashes;
    } else if (msg.type === 'commitDiff') {
      pendingCommits.delete(msg.hash);
      commitCache.set(msg.hash, { files: msg.files || [], error: msg.error || '' });
      renderCommits();
    } else if (msg.type === 'session') {
      const prevId = session && session.id;
      session = msg.session;
      if (session && session.id !== prevId) follow = true; // new session: jump to live
      renderSession();
    } else if (msg.type === 'prompts') {
      prompts = msg.prompts || [];
      renderPrompts();
    } else if (msg.type === 'clipboard') {
      openClipModal(msg.text || '', !!msg.selectMarker);
    } else if (msg.type === 'toast') {
      toast(msg.text || '');
    }
  });

  // ---------- boot ----------
  applyLayout();
  applyPromptsLayout();
  renderHeartbeat();
  renderTicker();
  renderTop();
  renderCommits();
  renderSession();
  renderOob();
  renderPrompts();
  vscode.postMessage({ type: 'ready' });
})();

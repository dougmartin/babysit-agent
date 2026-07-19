# Babysit Agent

A VS Code extension for watching what an AI agent is doing to your repo while it works. A live,
auto-refreshing panel stacks the uncommitted changes, the branch's commits, the current Claude
Code session, and the repo's out-of-band files — each an accordion you expand to read inline.
Alongside it sit a reusable prompt library, a clipboard editor, and watch/idle/heartbeat cues
that tell you at a glance whether the agent is still working, done, or stuck.

## Usage

Run **Babysit Agent: Show Changes** from the command palette (F1). The panel is split in two
(draggable divider; clicking anywhere on a section's header bar collapses/expands it — except
on the controls sitting in that bar, which do their own thing):

**Top — uncommitted changes.** Every file that differs from `HEAD` (staged, unstaged, and
untracked):

- Accordion headers show the relative path, a status badge (new / changed / deleted), a
  `+added −deleted` summary, a discard button (revert to HEAD, with confirmation), and an
  open-in-editor icon. Expanding shows a unified inline diff; clicking a diff line opens the
  file at that line.
- **Filters**: All (default), New, Changed, Deleted — plus a path text filter and
  expand/collapse-all.
- **Sort**: Latest change (default), Oldest change, A–Z, Most changes.
- A blue dot marks files whose diff changed since you last expanded them; rows flash on
  live updates.

**Bottom — the branch.** An overview line (branch name, commits ahead of its base, files
touched, total +/−) above an accordion of commits, latest first. Expanding a commit lazily
loads its per-file diffs (cached; commits are immutable).

The base is the branch this one was cut from — the nearest other local branch tip in `HEAD`'s
own history — so a branch stacked on another shows only its own commits rather than repeating
the whole stack's, and a branch you just created (still sitting at its parent's tip) correctly
reports no commits yet. When no branch is an ancestor of `HEAD`, it falls back to the
merge-base with `@{upstream}`, `origin/main`, `origin/master`, `main`, or `master`, and to the
last 30 commits when nothing diverges (e.g. sitting on `main` itself).

**Third section — the Claude session.** Live view of the most recent Claude Code chat for this
folder (tailed from `~/.claude/projects/<folder>/`). One message at a time with a range
scrubber: the far right always means the latest message, and when the thumb is at the far
right the card follows new messages live ("live" badge); scrub left to anchor on a historical
message (◀/▶ buttons and arrow keys single-step; ◀❙/❙▶ jump to the previous/next *user*
message, and grey out when there is none in that direction). A copy icon on the message card
header copies the raw message text. Assistant/user text renders as markdown; tool calls show
the tool name plus a one-line input summary; thinking is dimmed. Switches automatically when a
new session starts.

**Fourth section — oob files.** Lists the [out-of-band files](https://github.com/dougmartin/oob)
related to this repo, read straight from `~/oob` (honouring `OOB_HOME`): the current branch's
files first, then the repo's, then all global files, each under a namespace header. It reuses
the same accordion viewer as the changes list — expand a row to read the file inline — but the
text is shown plain, without diff coloring. Click the body or the open icon to open the real
file in an editor. The oob directories are watched, so files Claude writes through the oob MCP
server show up live.

**Prompt library.** The "prompts" button in the header toggles a right-hand column (draggable
vertical divider) holding a reusable prompt library, stored in the extension's global storage
(`prompts.json`) and shared across all workspaces. Click a prompt to copy it to the clipboard
(toast confirms); pencil edits in place (title + textarea), trash deletes with confirmation,
"＋ new" appends a prompt (the editor opens at the bottom of the list), drag reorders, and a
search box filters by title/text. The library file is watched, so a prompt added or edited in
one VS Code window shows up in every other open window without a reload.

- **Placeholders.** A prompt may contain `{{name}}` tokens. Cards with tokens show a `{{ }}`
  badge; copying one asks for a value per distinct token (in order of first appearance —
  repeated tokens are asked once) and copies the filled text. Cancelling any input box aborts
  the copy with a "Copy cancelled" toast and leaves the clipboard untouched.
- **import** bulk-loads prompts from a markdown file: `#`/`##` headings become titles and each
  blank-line-separated paragraph becomes its own prompt (multi-paragraph headings get "(2)",
  "(3)" suffixes).
- **export** writes every prompt, in the current order, to a markdown file in that same format
  (`## title`, blank line, text). Import and export round-trip. Caveat: because the importer
  splits paragraphs, a prompt whose *text* contains blank lines comes back as several prompts
  ("Title", "Title (2)", …) on re-import.

**Clipboard modal.** The "clipboard" button in the header opens a modal (80% of the window)
with the current clipboard in a textarea; "save to clipboard" writes the edited text back,
"close"/Esc/clicking the backdrop dismisses it. Copying a prompt that contains an inline
all-caps `[MARKER]` (e.g. `[STORY]` — distinct from `{{name}}` tokens, which are asked for
via input boxes) opens the modal automatically with the first marker selected, so typing
replaces it in place; Tab selects the next marker (wrapping around).

**Watching features:**

- **Heartbeat** header: "last change Ns ago · path" so you can tell whether the agent is
  still working.
- **Activity ticker**: collapsible log of the last 50 events (created/modified/deleted files,
  commits) with timestamps.
- **Watched paths**: files matching `babysitAgent.watchedGlobs` (defaults include `.env*`,
  lockfiles, `.github/**`, migrations) get a red edge and a header alert when touched.
- **Mark reviewed**: snapshot the current state; a "since mark" filter then shows only files
  changed after the mark, and newer commits are dotted.
- The panel tab title shows the change count and a ● when activity happened while the tab
  was hidden.
- **Idle notification**: set `babysitAgent.idleNotifyMinutes` (default `0` = off) and, once
  activity has been observed, N minutes of silence raise a warning — "no activity for Nm —
  agent done or stuck?" — with a **Show panel** action. It fires once per quiet stretch and
  re-arms when the agent starts working again.
- **Sound**: `babysitAgent.soundCommand` (default empty) is a shell command played on the idle
  notification, e.g. `paplay /usr/share/sounds/freedesktop/stereo/complete.oga`. Set
  `babysitAgent.soundOnWatched` to also play it — sound only, no popup — when a watched path is
  touched. Playback errors are logged, never popped up.

The view refreshes automatically as files change on disk and as git state changes
(stage/commit).

## Development

```sh
npm install
npm run compile   # or: npm run watch
npm test          # node tests for the pure logic in src/prompts.ts, run against out/
```

Press F5 ("Run Extension (test-workspace)") — it opens the Extension Development Host on
`test-workspace/`, a local git repo with sample modified/new/deleted files (gitignored;
recreate it with a few commits and edits if it goes missing).

To install for real use:

```sh
npx @vscode/vsce package --allow-missing-repository
code --install-extension babysit-agent-0.0.1.vsix
```

then reload any open VS Code windows ("Developer: Reload Window").

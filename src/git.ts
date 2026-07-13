import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const MAX_DIFF_CHARS = 200_000;

export type Status = 'new' | 'changed' | 'deleted';

export interface FileEntry {
  path: string;
  status: Status;
  additions: number;
  deletions: number;
  binary: boolean;
  mtime: number;
  diff: string;
  watched?: boolean;
}

export interface CommitEntry {
  hash: string;
  short: string;
  subject: string;
  time: number;
  additions: number;
  deletions: number;
  fileCount: number;
}

export interface BranchInfo {
  name: string;
  baseRef?: string;
  commits: CommitEntry[];
  totalAdditions: number;
  totalDeletions: number;
  filesTouched: number;
}

export interface CommitFileDiff {
  path: string;
  additions: number;
  deletions: number;
  binary: boolean;
  diff: string;
}

export function git(args: string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    cp.execFile(
      'git',
      args,
      { cwd, maxBuffer: 64 * 1024 * 1024 },
      (err, stdout) => {
        // `git diff` exits 1 when differences exist (with --no-index); that is not an error
        if (err && (err as cp.ExecFileException).code !== 1) {
          reject(err);
        } else {
          resolve(stdout);
        }
      }
    );
  });
}

export async function gitRoot(folder: string): Promise<string | undefined> {
  try {
    return (await git(['rev-parse', '--show-toplevel'], folder)).trim();
  } catch {
    return undefined;
  }
}

function parseStatus(statusOut: string): Map<string, Status> {
  const entries = new Map<string, Status>();
  const tokens = statusOut.split('\0').filter((t) => t.length > 0);
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.length < 4) continue;
    const xy = t.slice(0, 2);
    const p = t.slice(3);
    if (xy[0] === 'R' || xy[0] === 'C') i++; // next token is the original path
    let status: Status;
    if (xy === '??') status = 'new';
    else if (xy.includes('D')) status = 'deleted';
    else if (xy[0] === 'A') status = 'new';
    else status = 'changed';
    entries.set(p, status);
  }
  return entries;
}

function parseNumstat(numstatOut: string): Map<string, { a: number; d: number; binary: boolean }> {
  const counts = new Map<string, { a: number; d: number; binary: boolean }>();
  const tokens = numstatOut.split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const m = tokens[i].match(/^(-|\d+)\t(-|\d+)\t(.*)$/s);
    if (!m) continue;
    let p = m[3];
    if (p === '') {
      // rename record: counts\t\t NUL oldpath NUL newpath
      p = tokens[i + 2];
      i += 2;
    }
    counts.set(p, {
      a: m[1] === '-' ? 0 : parseInt(m[1], 10),
      d: m[2] === '-' ? 0 : parseInt(m[2], 10),
      binary: m[1] === '-',
    });
  }
  return counts;
}

function parseDiffs(diffOut: string): Map<string, string> {
  const diffs = new Map<string, string>();
  for (const chunk of diffOut.split(/^(?=diff --git )/m)) {
    if (!chunk.startsWith('diff --git')) continue;
    let p: string | undefined;
    const plus = chunk.match(/^\+\+\+ b\/(.*)$/m);
    if (plus) p = plus[1];
    if (!p) {
      const minus = chunk.match(/^--- a\/(.*)$/m);
      if (minus) p = minus[1];
    }
    if (!p) {
      const hdr = chunk.match(/^diff --git a\/.* b\/(.*)$/m);
      if (hdr) p = hdr[1];
    }
    if (p) diffs.set(p, chunk);
  }
  return diffs;
}

/** Revert a file to its HEAD state (or delete it if it is new). */
export async function discardFile(root: string, p: string, status: Status): Promise<void> {
  if (status === 'new') {
    // removes staged-new files from index and disk; a plain untracked file is
    // untouched by rm --ignore-unmatch, so delete it directly afterwards
    await git(['rm', '-f', '--ignore-unmatch', '--', p], root);
    await fs.promises.rm(path.join(root, p), { force: true });
  } else {
    await git(['checkout', 'HEAD', '--', p], root);
  }
}

/** How far back in HEAD's history to look for the branch it was forked from. */
const PARENT_SEARCH_DEPTH = 2000;

/**
 * The branch this one is stacked on: the nearest other local branch tip in HEAD's own
 * history. Git records no parent branch, so this is inferred — but it is what makes a
 * branch stacked on another show only its own commits instead of repeating the stack's.
 *
 * A branch just created off another sits *at* HEAD, and is still the right base: the
 * branch then correctly reports zero commits of its own. Walking `rev-list HEAD` once
 * (newest first) finds the nearest tip without a merge-base call per branch, which
 * matters in repos with hundreds of branches.
 */
async function nearestParentBranch(
  root: string,
  current: string
): Promise<{ ref: string; mergeBase: string } | undefined> {
  let refs: string;
  let history: string;
  try {
    [refs, history] = await Promise.all([
      git(['for-each-ref', '--format=%(objectname) %(refname:short)', 'refs/heads'], root),
      git(['rev-list', '-n', String(PARENT_SEARCH_DEPTH), 'HEAD'], root),
    ]);
  } catch {
    return undefined;
  }

  const tips = new Map<string, string>(); // commit -> branch at that commit
  for (const line of refs.split('\n')) {
    const sep = line.indexOf(' ');
    if (sep === -1) continue;
    const sha = line.slice(0, sep);
    const ref = line.slice(sep + 1).trim();
    if (!ref || ref === current || tips.has(sha)) continue;
    tips.set(sha, ref);
  }
  if (tips.size === 0) return undefined;

  // rev-list only walks ancestors, so the first tip it hits is the nearest parent
  for (const sha of history.split('\n')) {
    const ref = tips.get(sha.trim());
    if (ref) return { ref, mergeBase: sha.trim() };
  }
  return undefined;
}

/**
 * Commits unique to the current branch: everything since the merge-base with its base —
 * the nearest branch it is stacked on, else the first resolvable of upstream, main,
 * master. Falls back to the last 30 commits when no base diverges (e.g. sitting on main).
 */
export async function collectBranch(root: string): Promise<BranchInfo> {
  let name = 'HEAD';
  try {
    name = (await git(['rev-parse', '--abbrev-ref', 'HEAD'], root)).trim();
  } catch {
    // ignore; shown as detached
  }
  const empty: BranchInfo = {
    name,
    commits: [],
    totalAdditions: 0,
    totalDeletions: 0,
    filesTouched: 0,
  };

  let head: string;
  try {
    head = (await git(['rev-parse', '--verify', 'HEAD'], root)).trim();
  } catch {
    return empty; // no commits yet
  }

  let baseRef: string | undefined;
  let range: string | undefined;

  const parent = await nearestParentBranch(root, name);
  if (parent) {
    baseRef = parent.ref;
    range = `${parent.mergeBase}..HEAD`;
  } else {
    for (const cand of ['@{upstream}', 'origin/main', 'origin/master', 'main', 'master']) {
      try {
        const mb = (await git(['merge-base', 'HEAD', cand], root)).trim();
        if (mb && mb !== head) {
          baseRef = cand;
          range = `${mb}..HEAD`;
          break;
        }
      } catch {
        // candidate ref doesn't exist; try the next
      }
    }
  }

  const args = ['log', '--format=%x01%H%x00%h%x00%s%x00%at', '--numstat', '-M'];
  if (range) {
    args.push('-n', '200', range);
  } else {
    args.push('-n', '30');
  }
  const out = await git(args, root);

  const commits: CommitEntry[] = [];
  const paths = new Set<string>();
  let totalAdditions = 0;
  let totalDeletions = 0;
  for (const block of out.split('\x01')) {
    if (!block.trim()) continue;
    const nl = block.indexOf('\n');
    const header = nl === -1 ? block : block.slice(0, nl);
    const body = nl === -1 ? '' : block.slice(nl + 1);
    const [hash, short, subject, at] = header.split('\x00');
    if (!hash) continue;
    let additions = 0;
    let deletions = 0;
    let fileCount = 0;
    for (const line of body.split('\n')) {
      const m = line.match(/^(-|\d+)\t(-|\d+)\t(.+)$/);
      if (!m) continue;
      if (m[1] !== '-') additions += parseInt(m[1], 10);
      if (m[2] !== '-') deletions += parseInt(m[2], 10);
      fileCount++;
      paths.add(m[3]);
    }
    commits.push({
      hash,
      short: short ?? hash.slice(0, 7),
      subject: subject ?? '',
      time: (parseInt(at, 10) || 0) * 1000,
      additions,
      deletions,
      fileCount,
    });
    totalAdditions += additions;
    totalDeletions += deletions;
  }

  return { name, baseRef, commits, totalAdditions, totalDeletions, filesTouched: paths.size };
}

/** Per-file diffs for a single commit, for lazy loading on accordion expand. */
export async function getCommitDiff(root: string, hash: string): Promise<CommitFileDiff[]> {
  const [numstatOut, diffOut] = await Promise.all([
    git(['show', '--numstat', '-z', '--format=', '-M', hash], root),
    git(['show', '--patch', '--format=', '-M', hash], root),
  ]);
  const counts = parseNumstat(numstatOut);
  const diffs = parseDiffs(diffOut);
  return [...counts].map(([p, c]) => {
    let diff = diffs.get(p) ?? '';
    if (diff.length > MAX_DIFF_CHARS) {
      diff = diff.slice(0, MAX_DIFF_CHARS) + '\n… diff truncated …';
    }
    return { path: p, additions: c.a, deletions: c.d, binary: c.binary, diff };
  });
}

export async function collectChanges(root: string): Promise<FileEntry[]> {
  let base = 'HEAD';
  try {
    await git(['rev-parse', '--verify', 'HEAD'], root);
  } catch {
    base = EMPTY_TREE; // repo with no commits yet
  }

  const [statusOut, numstatOut, diffOut] = await Promise.all([
    git(['status', '--porcelain=v1', '-z', '--untracked-files=all'], root),
    git(['diff', '--numstat', '-z', '-M', base], root),
    git(['diff', '-M', base], root),
  ]);

  const entries = parseStatus(statusOut);
  const counts = parseNumstat(numstatOut);
  const diffs = parseDiffs(diffOut);

  return Promise.all(
    [...entries].map(async ([p, status]): Promise<FileEntry> => {
      let diff = diffs.get(p) ?? '';
      let c = counts.get(p);

      if (!c && status === 'new') {
        // untracked file: diff against /dev/null
        try {
          diff = await git(['diff', '--no-index', '--', '/dev/null', p], root);
        } catch {
          diff = '';
        }
        const binary = /^Binary files /m.test(diff);
        let a = 0;
        if (!binary) {
          for (const line of diff.split('\n')) {
            if (line.startsWith('+') && !line.startsWith('+++')) a++;
          }
        }
        c = { a, d: 0, binary };
      }

      let mtime = 0;
      try {
        mtime = (await fs.promises.stat(path.join(root, p))).mtimeMs;
      } catch {
        // deleted files have no mtime
      }

      if (diff.length > MAX_DIFF_CHARS) {
        diff = diff.slice(0, MAX_DIFF_CHARS) + '\n… diff truncated …';
      }

      return {
        path: p,
        status,
        additions: c?.a ?? 0,
        deletions: c?.d ?? 0,
        binary: c?.binary ?? false,
        mtime,
        diff,
      };
    })
  );
}

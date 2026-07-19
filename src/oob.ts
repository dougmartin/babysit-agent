import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const MAX_CONTENT_CHARS = 200_000;

export type OobNamespace = 'branch' | 'repo' | 'global';

export interface OobFile {
  /** namespace-relative path, posix-style (e.g. "notes/todo.md") */
  path: string;
  namespace: OobNamespace;
  /** absolute path on disk, for opening in an editor */
  fsPath: string;
  mtime: number;
  content: string;
  binary: boolean;
  truncated: boolean;
}

export interface OobGroup {
  namespace: OobNamespace;
  /** header label shown above the group, e.g. "branch — main" */
  label: string;
  dir: string;
  files: OobFile[];
}

/** Base oob home, honouring OOB_HOME exactly as the Go server does. */
export function oobHome(): string {
  const env = process.env.OOB_HOME?.trim();
  return env && env.length > 0 ? env : path.join(os.homedir(), 'oob');
}

/**
 * Resolve the three namespace directories for a repo/branch, mirroring the
 * server layout: global, repos/<repo>, branches/<repo>/<branch…>. The branch
 * may contain slashes (feature/foo), which nest as directories.
 */
export function namespaceDirs(
  home: string,
  repo: string,
  branch: string | undefined
): { namespace: OobNamespace; label: string; dir: string }[] {
  const dirs: { namespace: OobNamespace; label: string; dir: string }[] = [];
  if (branch) {
    dirs.push({
      namespace: 'branch',
      label: `branch — ${branch}`,
      dir: path.join(home, 'branches', repo, ...branch.split('/')),
    });
  }
  dirs.push({ namespace: 'repo', label: `repo — ${repo}`, dir: path.join(home, 'repos', repo) });
  dirs.push({ namespace: 'global', label: 'global', dir: path.join(home, 'global') });
  return dirs;
}

/** Recursively list files under dir, returning posix-relative paths, sorted A–Z. */
function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (abs: string, rel: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      return; // dir missing or unreadable
    }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue; // skip dotfiles/dirs (e.g. stray .git)
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        walk(path.join(abs, e.name), childRel);
      } else if (e.isFile()) {
        out.push(childRel);
      }
    }
  };
  walk(dir, '');
  return out.sort((a, b) => a.localeCompare(b));
}

function readFile(fsPath: string, namespace: OobNamespace, rel: string): OobFile {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(fsPath);
  } catch {
    return { path: rel, namespace, fsPath, mtime: 0, content: '', binary: false, truncated: false };
  }
  let buf: Buffer;
  try {
    buf = fs.readFileSync(fsPath);
  } catch {
    return {
      path: rel,
      namespace,
      fsPath,
      mtime: stat.mtimeMs,
      content: '',
      binary: false,
      truncated: false,
    };
  }
  const binary = buf.subarray(0, 8000).includes(0);
  let content = '';
  let truncated = false;
  if (!binary) {
    content = buf.toString('utf8');
    if (content.length > MAX_CONTENT_CHARS) {
      content = content.slice(0, MAX_CONTENT_CHARS);
      truncated = true;
    }
  }
  return { path: rel, namespace, fsPath, mtime: stat.mtimeMs, content, binary, truncated };
}

/**
 * Collect oob files related to a repo: branch files, then repo files, then all
 * global files. Groups are always returned in that order (branch omitted when
 * no branch is known), even when empty, so the panel can show every namespace.
 */
export function collectOob(repo: string, branch: string | undefined): OobGroup[] {
  const home = oobHome();
  return namespaceDirs(home, repo, branch).map(({ namespace, label, dir }) => ({
    namespace,
    label,
    dir,
    files: listFiles(dir).map((rel) => readFile(path.join(dir, rel), namespace, rel)),
  }));
}

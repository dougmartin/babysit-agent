// Tests for src/git.ts base-ref selection, run against the compiled out/git.js.
// Builds throwaway repos in os.tmpdir(); no VS Code involved.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { collectBranch } = require('../out/git');

/** A repo with `main` (2 commits), `feature` on main (1), `stacked` on feature (1). */
function makeRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'babysit-git-'));
  const run = (...args) => cp.execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  run('init', '-q', '-b', 'main');
  run('config', 'user.email', 'test@example.com');
  run('config', 'user.name', 'Test');
  const commit = (file, subject) => {
    fs.writeFileSync(path.join(root, file), subject + '\n');
    run('add', '-A');
    run('commit', '-q', '-m', subject);
  };
  commit('a.txt', 'main one');
  commit('b.txt', 'main two');
  run('checkout', '-q', '-b', 'feature');
  commit('c.txt', 'feature one');
  run('checkout', '-q', '-b', 'stacked');
  commit('d.txt', 'stacked one');
  return { root, run };
}

test('on main: no base diverges, so the last commits are listed with no baseRef', async () => {
  const { root, run } = makeRepo();
  run('checkout', '-q', 'main');
  const info = await collectBranch(root);
  assert.equal(info.name, 'main');
  assert.equal(info.baseRef, undefined);
  assert.deepEqual(
    info.commits.map((c) => c.subject),
    ['main two', 'main one']
  );
});

test('branch off main: base is main, listing only that branch commits', async () => {
  const { root, run } = makeRepo();
  run('checkout', '-q', 'feature');
  const info = await collectBranch(root);
  assert.equal(info.name, 'feature');
  assert.equal(info.baseRef, 'main');
  assert.deepEqual(
    info.commits.map((c) => c.subject),
    ['feature one']
  );
});

test('branch stacked on a branch: base is the nearest parent, not main', async () => {
  const { root, run } = makeRepo();
  run('checkout', '-q', 'stacked');
  const info = await collectBranch(root);
  assert.equal(info.name, 'stacked');
  assert.equal(info.baseRef, 'feature'); // not 'main' — the stack is not repeated
  assert.deepEqual(
    info.commits.map((c) => c.subject),
    ['stacked one']
  );
});

test('a fresh branch with no commits of its own falls back past its own tip', async () => {
  const { root, run } = makeRepo();
  run('checkout', '-q', 'stacked');
  run('checkout', '-q', '-b', 'stacked-2'); // same tip as `stacked`
  const info = await collectBranch(root);
  assert.equal(info.name, 'stacked-2');
  // `stacked` sits at HEAD, so it cannot be the base; the next nearest ancestor is used
  assert.equal(info.baseRef, 'feature');
  assert.deepEqual(
    info.commits.map((c) => c.subject),
    ['stacked one']
  );
});

test('sibling branches are ignored: only ancestors of HEAD can be the base', async () => {
  const { root, run } = makeRepo();
  run('checkout', '-q', 'main');
  run('checkout', '-q', '-b', 'sibling');
  cp.execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'sibling one'], { cwd: root });
  run('checkout', '-q', 'feature');
  const info = await collectBranch(root);
  assert.equal(info.baseRef, 'main'); // `sibling` is not an ancestor of feature
  assert.deepEqual(
    info.commits.map((c) => c.subject),
    ['feature one']
  );
});

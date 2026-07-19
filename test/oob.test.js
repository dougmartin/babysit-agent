// Tests for src/oob.ts, run against the compiled out/oob.js.
// Builds a throwaway ~/oob layout in os.tmpdir() via OOB_HOME; no VS Code involved.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { collectOob, namespaceDirs, oobHome } = require('../out/oob');

/** Lay out global/repo/branch files under a fresh OOB_HOME and point the module at it. */
function makeHome(repo, branch) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'babysit-oob-'));
  const write = (rel, body) => {
    const abs = path.join(home, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  };
  write('global/g.md', 'global note\n');
  write(path.join('repos', repo, 'r.md'), 'repo note\n');
  write(path.join('repos', repo, 'sub', 'nested.md'), 'nested repo note\n');
  write(path.join('branches', repo, branch, 'b.md'), 'branch note\n');
  process.env.OOB_HOME = home;
  return home;
}

test('oobHome honours OOB_HOME', () => {
  process.env.OOB_HOME = '/some/where/oob';
  assert.equal(oobHome(), '/some/where/oob');
  delete process.env.OOB_HOME;
});

test('namespaceDirs nests a slashed branch and orders branch, repo, global', () => {
  const dirs = namespaceDirs('/home/x/oob', 'myrepo', 'feature/foo');
  assert.deepEqual(
    dirs.map((d) => d.namespace),
    ['branch', 'repo', 'global']
  );
  assert.equal(dirs[0].dir, path.join('/home/x/oob', 'branches', 'myrepo', 'feature', 'foo'));
  assert.equal(dirs[1].dir, path.join('/home/x/oob', 'repos', 'myrepo'));
  assert.equal(dirs[2].dir, path.join('/home/x/oob', 'global'));
});

test('collectOob returns branch, repo, global groups with their files', () => {
  makeHome('myrepo', 'main');
  const groups = collectOob('myrepo', 'main');
  assert.deepEqual(
    groups.map((g) => g.namespace),
    ['branch', 'repo', 'global']
  );
  assert.deepEqual(groups[0].files.map((f) => f.path), ['b.md']);
  // recursive listing, sorted A–Z
  assert.deepEqual(groups[1].files.map((f) => f.path), ['r.md', 'sub/nested.md']);
  assert.deepEqual(groups[2].files.map((f) => f.path), ['g.md']);
  assert.equal(groups[1].files[0].content, 'repo note\n');
  assert.equal(groups[0].files[0].fsPath.endsWith(path.join('main', 'b.md')), true);
  delete process.env.OOB_HOME;
});

test('collectOob omits the branch group when no branch is known', () => {
  makeHome('myrepo', 'main');
  const groups = collectOob('myrepo', undefined);
  assert.deepEqual(
    groups.map((g) => g.namespace),
    ['repo', 'global']
  );
  delete process.env.OOB_HOME;
});

test('collectOob yields empty groups (not errors) for a repo with no oob files', () => {
  makeHome('myrepo', 'main');
  const groups = collectOob('other-repo', 'other-branch');
  assert.equal(groups.length, 3);
  assert.deepEqual(groups[0].files, []);
  assert.deepEqual(groups[1].files, []);
  // global is shared, so it still has the file
  assert.deepEqual(groups[2].files.map((f) => f.path), ['g.md']);
  delete process.env.OOB_HOME;
});

test('collectOob flags binary files and skips their content', () => {
  const home = makeHome('myrepo', 'main');
  fs.writeFileSync(path.join(home, 'global', 'logo.bin'), Buffer.from([0x89, 0x00, 0x01, 0x02]));
  const groups = collectOob('myrepo', 'main');
  const bin = groups[2].files.find((f) => f.path === 'logo.bin');
  assert.equal(bin.binary, true);
  assert.equal(bin.content, '');
  delete process.env.OOB_HOME;
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { DirectoryTree } = require('../src/directories');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mmax-directories-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const model = path.join(root, 'models');
  fs.mkdirSync(model);
  const tree = new DirectoryTree(root, model);
  return { root, model, tree };
}

test('directory trees create children, open existing folders and preserve unrelated files', t => {
  const { root, tree } = fixture(t);
  const parent = tree.create(root, '创作');
  const child = tree.create(parent.path, '片段');
  const file = path.join(child.path, 'notes.txt');
  fs.writeFileSync(file, 'keep');
  const workspace = tree.open(child.path);
  assert.equal(workspace.name, '片段');
  assert.equal(workspace.settings.format, 'mp4');
  assert.equal(tree.open(child.path).root, child.path);
  assert.equal(fs.readFileSync(file, 'utf8'), 'keep');
  assert.deepEqual(tree.list(parent.path).children, [{ ...child, workspace: true }]);
  assert.deepEqual(tree.list(child.path).children, []);
  assert.throws(() => tree.remove(child.path), /非本应用文件/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'keep');
  const empty = tree.create(parent.path, '空目录');
  tree.remove(empty.path);
  assert.equal(fs.existsSync(empty.path), false);
  assert.equal(fs.existsSync(child.path), true);
});

test('directory initialization refuses conflicting jobs and invalid names', t => {
  const { root, tree } = fixture(t);
  const folder = tree.create(root, 'existing');
  fs.mkdirSync(path.join(folder.path, 'jobs'));
  fs.writeFileSync(path.join(folder.path, 'jobs', 'keep.txt'), 'original');
  assert.throws(() => tree.open(folder.path), /已有 jobs/);
  assert.equal(fs.existsSync(path.join(folder.path, '.mmax-workspace.json')), false);
  for (const name of ['', ' ', '.', '..', '.hidden', '../escape', 'a/b', 'a\\b', 'a\0b', 'x'.repeat(101)]) {
    assert.throws(() => tree.create(root, name), /名称/);
  }
  assert.equal(fs.readFileSync(path.join(folder.path, 'jobs', 'keep.txt'), 'utf8'), 'original');
});

test('directory workspaces are usable before the model installation exists', t => {
  const { root } = fixture(t);
  const model = path.join(root, 'not-installed', 'minimax');
  const tree = new DirectoryTree(root, model);
  const directory = tree.create(root, 'first-workspace');
  assert.equal(tree.open(directory.path).root, directory.path);
  assert.equal(fs.existsSync(model), false);
  tree.remove(directory.path);
  assert.equal(fs.existsSync(directory.path), false);
});

test('tree boundaries reject escapes, symlinks, model directories and managed job folders', t => {
  const { root, model, tree } = fixture(t);
  const folder = tree.create(root, 'workspace');
  tree.open(folder.path);
  fs.symlinkSync(folder.path, path.join(root, 'link'));
  assert.deepEqual(tree.list().children.map(item => item.name), ['workspace']);
  for (const directory of [path.dirname(root), path.join(root, 'link'), model, path.join(folder.path, 'jobs')]) {
    assert.throws(() => tree.open(directory), /目录/);
    assert.throws(() => tree.remove(directory), /目录/);
  }
  assert.throws(() => tree.list('workspace'), /路径/);
  assert.throws(() => tree.remove(root), /根目录/);
});

test('model ancestors and protected application paths cannot be initialized or removed', t => {
  const { root, model } = fixture(t);
  const app = path.join(root, 'application');
  fs.mkdirSync(app);
  const tree = new DirectoryTree(root, model, [app]);
  for (const directory of [root, app]) {
    assert.throws(() => tree.open(directory), /系统|模型/);
    assert.throws(() => tree.remove(directory), /根目录|应用/);
  }
  assert.equal(fs.existsSync(path.join(root, 'jobs')), false);
});

test('workspace deletion revalidates contents and preserves siblings', t => {
  const { root, tree } = fixture(t);
  const folder = tree.create(root, 'owned');
  const sibling = tree.create(root, 'sibling');
  tree.open(folder.path);
  const id = randomUUID();
  const job = path.join(folder.path, 'jobs', id);
  fs.mkdirSync(job);
  fs.writeFileSync(path.join(job, 'job.json'), JSON.stringify({
    ...tree.open(folder.path).settings, id, status: 'failed', prompt: 'fixture', createdAt: new Date().toISOString()
  }));
  fs.writeFileSync(path.join(job, 'generation.log'), 'fixture');
  fs.writeFileSync(path.join(job, 'video.mp4'), 'fixture');
  assert.equal(tree.removal(folder.path).workspace, true);
  fs.writeFileSync(path.join(job, 'personal.txt'), 'keep');
  assert.throws(() => tree.remove(folder.path), /未识别文件/);
  fs.unlinkSync(path.join(job, 'personal.txt'));
  tree.remove(folder.path);
  assert.equal(fs.existsSync(folder.path), false);
  assert.equal(fs.existsSync(sibling.path), true);
});

test('unrecognized and symlinked workspace content is never recursively deleted', t => {
  const { root, tree } = fixture(t);
  const folder = tree.create(root, 'owned');
  tree.open(folder.path);
  const target = tree.create(root, 'target');
  fs.writeFileSync(path.join(target.path, 'keep.txt'), 'keep');
  fs.symlinkSync(target.path, path.join(folder.path, '.mmax-canvas.json'));
  assert.throws(() => tree.remove(folder.path), /非本应用文件/);
  fs.unlinkSync(path.join(folder.path, '.mmax-canvas.json'));
  fs.mkdirSync(path.join(folder.path, 'jobs', 'unrecognized'));
  assert.throws(() => tree.remove(folder.path), /未识别文件/);
  assert.equal(fs.readFileSync(path.join(target.path, 'keep.txt'), 'utf8'), 'keep');
});

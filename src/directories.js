'use strict';

const fs = require('node:fs');
const path = require('node:path');
const workspace = require('./workspace');

const MARKER = '.mmax-workspace.json';
const inside = (parent, child) => {
  const relative = path.relative(parent, child);
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
};

class DirectoryTree {
  constructor(root, modelRoot, protectedPaths = []) {
    this.root = fs.realpathSync(root);
    this.modelRoot = fs.existsSync(modelRoot) ? fs.realpathSync(modelRoot) : path.resolve(modelRoot);
    this.protectedPaths = [...protectedPaths.map(item => fs.existsSync(item) ? fs.realpathSync(item) : path.resolve(item)), this.modelRoot];
    this.resolve(this.root);
  }

  resolve(input) {
    if (typeof input !== 'string' || !path.isAbsolute(input)) throw new Error('目录路径无效。');
    const resolved = fs.realpathSync(input);
    if (!inside(this.root, resolved) || path.resolve(input) !== resolved || !fs.statSync(resolved).isDirectory()) {
      throw new Error('只能操作所选目录树内的真实目录，不支持符号链接。');
    }
    if (inside(this.modelRoot, resolved)) throw new Error('不能将模型目录作为工作区操作。');
    for (let cursor = resolved; inside(this.root, cursor); cursor = path.dirname(cursor)) {
      if (path.basename(cursor) === 'jobs' && fs.existsSync(path.join(path.dirname(cursor), MARKER))) {
        throw new Error('不能操作工作区内部的任务目录。');
      }
      if (cursor === this.root) break;
    }
    return resolved;
  }

  list(input = this.root) {
    const directory = this.resolve(input);
    const managed = fs.existsSync(path.join(directory, MARKER));
    const children = fs.readdirSync(directory, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && !entry.name.startsWith('.') && !(managed && entry.name === 'jobs'))
      .filter(entry => !inside(this.modelRoot, path.join(directory, entry.name)))
      .map(entry => ({
        path: path.join(directory, entry.name), name: entry.name,
        workspace: fs.existsSync(path.join(directory, entry.name, MARKER))
      }))
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));
    return { path: directory, name: path.basename(directory) || directory, children };
  }

  create(parent, name) {
    parent = this.resolve(parent);
    if (typeof name !== 'string' || !name.trim() || name.trim().startsWith('.') || name.trim().length > 100 || /[\/\\\x00-\x1f]/.test(name)) {
      throw new Error('目录名称无效，不能以点开头或包含路径分隔符。');
    }
    const directory = path.join(parent, name.trim());
    fs.mkdirSync(directory);
    return { path: directory, name: name.trim(), workspace: false };
  }

  open(input) {
    const directory = this.resolve(input);
    if (directory === path.parse(directory).root || this.protectedPaths.some(item => inside(directory, item))) {
      throw new Error('请选择普通子目录作为工作区，不要使用系统、应用或模型目录的上级目录。');
    }
    return workspace.openDirectory(directory, this.modelRoot);
  }

  removal(input) {
    const directory = this.resolve(input);
    if (directory === this.root || this.protectedPaths.some(item => inside(directory, item))) {
      throw new Error('不能删除目录树根目录、系统目录、应用目录或模型目录的上级目录。');
    }
    const entries = fs.readdirSync(directory, { withFileTypes: true });
    if (!entries.length) return { path: directory, workspace: false };
    const owned = new Set([MARKER, '.mmax-canvas.json', 'jobs']);
    if (!fs.existsSync(path.join(directory, MARKER)) ||
        entries.some(entry => !owned.has(entry.name) || (entry.name === 'jobs' ? !entry.isDirectory() : !entry.isFile()))) {
      throw new Error('该目录包含非本应用文件，不能直接删除。请先移走文件或使用文件管理器处理。');
    }
    const current = workspace.workspaceAt(directory, this.modelRoot);
    const jobs = new Set(workspace.loadJobs(current).map(job => job.id));
    const outputs = new Set(['job.json', 'generation.log', 'original.webm', 'video.webm', 'video.mp4', 'image.png']);
    if (fs.readdirSync(path.join(directory, 'jobs'), { withFileTypes: true }).some(entry =>
      !entry.isDirectory() || !jobs.has(entry.name) ||
      fs.readdirSync(path.join(directory, 'jobs', entry.name), { withFileTypes: true }).some(file => !file.isFile() || !outputs.has(file.name)))) {
      throw new Error('任务目录中包含未识别文件，不能删除。');
    }
    return { path: directory, workspace: true };
  }

  remove(input) {
    const target = this.removal(input);
    if (target.workspace) fs.rmSync(target.path, { recursive: true });
    else fs.rmdirSync(target.path);
    return target.path;
  }
}

module.exports = { DirectoryTree };

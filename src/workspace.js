'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync, execFile } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const deployment = require('./deployment');
const { validateConnections, videoChains } = require('./graph.mjs');

const MARKER = '.mmax-workspace.json';
const CANVAS = '.mmax-canvas.json';
const DEFAULTS = { width: 640, height: 384, seed: -1, duration: 5, format: 'mp4', audio: true };
const FPS = 24;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function writeJson(file, value) {
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
  fs.renameSync(tmp, file);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function validateSettings(settings, forGeneration = false) {
  if (!settings || typeof settings !== 'object') throw new Error('生成设置无效。');
  const image = settings.kind === 'image';
  if (settings.kind !== undefined && !['image', 'video'].includes(settings.kind)) throw new Error('画面类型无效。');
  const maxSize = image ? 2048 : forGeneration ? 1344 : 1920;
  const minSize = image ? 512 : 256;
  for (const key of ['width', 'height']) {
    if (!Number.isInteger(settings[key]) || settings[key] < minSize || settings[key] > maxSize || settings[key] % 32 !== 0) {
      throw new Error(`宽度和高度必须是 ${minSize} 到 ${maxSize} 之间的 32 的倍数。`);
    }
  }
  if (!Number.isInteger(settings.seed) || settings.seed < -1 || settings.seed > 2147483647) {
    throw new Error('种子必须是 -1 或 0 到 2147483647 之间的整数。');
  }
  if (image) return { kind: 'image', width: settings.width, height: settings.height, seed: settings.seed, duration: 0, format: 'png', audio: false };
  const { duration = DEFAULTS.duration, format = forGeneration ? DEFAULTS.format : 'webm', audio = DEFAULTS.audio } = settings;
  if (!(forGeneration ? [5, 10, 14] : [5, 10, 14, 15]).includes(duration)) {
    throw new Error(forGeneration ? '视频时长必须为 5、10 或 14 秒；旧的 15 秒记录仍可查看。' : '视频时长无效。');
  }
  if (!['webm', 'mp4'].includes(format)) throw new Error('视频格式必须为 WebM 或 MP4。');
  if (typeof audio !== 'boolean') throw new Error('音频设置无效。');
  return { width: settings.width, height: settings.height, seed: settings.seed, duration, format, audio };
}

function framesForDuration(duration) {
  return Math.ceil((duration * FPS - 5) / 17) * 17 + 5;
}

function validatePrompt(prompt) {
  if (typeof prompt !== 'string' || !prompt.trim() || [...prompt].length > 7000) {
    throw new Error('请输入 1 到 7000 个字符的提示词。');
  }
  return prompt.trim();
}

function isFile(file, executable = false) {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (executable) fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) return false;
    throw error;
  }
}

function ffmpegEnvironment(root, ffmpeg, tmpdir) {
  const env = { ...process.env };
  if (tmpdir) env.TMPDIR = tmpdir;
  if (ffmpeg === path.join(root, 'build-deps/root/usr/bin/ffmpeg')) {
    const libs = path.join(root, 'build-deps/root/usr/lib/x86_64-linux-gnu');
    env.LD_LIBRARY_PATH = [libs, process.env.LD_LIBRARY_PATH].filter(Boolean).join(':');
  }
  return env;
}

function findFfmpeg(root, custom = '') {
  const bundled = path.join(root, 'build-deps/root/usr/bin/ffmpeg');
  const candidates = new Set(custom ? [deployment.resolvePath(root, custom)] :
    [bundled, ...(process.env.PATH || '').split(path.delimiter).filter(Boolean).map(dir => path.resolve(dir, 'ffmpeg'))]);
  const failures = [];
  for (const file of candidates) {
    if (!isFile(file, true)) continue;
    const result = spawnSync(file, ['-version'], { cwd: root, env: ffmpegEnvironment(root, file), encoding: 'utf8', timeout: 5000 });
    if (!result.error && result.status === 0) return { file };
    failures.push(`${file}：${result.error ? result.error.message : result.stderr.trim() || (result.signal ? `信号 ${result.signal}` : `退出码 ${result.status}`)}`);
  }
  return {
    file: null,
    error: failures.length ? `FFmpeg 无法运行：${failures.join('；')}` : custom ? `FFmpeg 不存在或不可执行：${custom}` : 'FFmpeg（请安装到 PATH 或放入 build-deps/root/usr/bin/ffmpeg）'
  };
}

function inspectModelRoot(modelRoot, inputOptions = deployment.DEFAULT_OPTIONS, image = false) {
  const options = deployment.validateOptions(inputOptions);
  let root;
  try {
    root = fs.realpathSync(modelRoot);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      return { root: modelRoot, files: {}, missing: [modelRoot] };
    }
    throw error;
  }
  const ffmpeg = image ? { file: null } : findFfmpeg(root, options.ffmpeg);
  const files = {
    script: path.join(root, 'generate.sh'),
    deploy: path.join(root, 'deploy.py'),
    ffmpeg: ffmpeg.file
  };
  const missing = [];
  for (const file of [files.script, files.deploy]) {
    if (!isFile(file)) missing.push(file);
  }
  if (!image && !files.ffmpeg) missing.push(ffmpeg.error);
  if (isFile(files.script) && isFile(files.deploy)) {
    const output = path.join(os.tmpdir(), `mmax-check-${crypto.randomUUID()}.${image ? 'png' : 'webm'}`);
    const args = image ? ['generate-image', 'MMax image check', output, '--dry-run'] :
      ['generate', 'MMax deployment check', output, '--profile', options.profile, '--steps', String(options.steps), '--dry-run'];
    const result = spawnSync('python3', [files.deploy, ...args], {
      cwd: root, env: deployment.environment(root, options), encoding: 'utf8', timeout: 10000
    });
    if (result.error) {
      missing.push(`部署检查无法运行：${result.error.message}`);
    } else if (result.status !== 0) {
      missing.push(`部署检查失败：${result.stderr.trim() || result.stdout.trim() || (result.signal ? `信号 ${result.signal}` : `退出码 ${result.status}`)}`);
    } else {
      try {
        const command = JSON.parse(result.stdout);
        const index = Array.isArray(command) ? command.indexOf('--diffusion-model') : -1;
        if (index < 0 || typeof command[index + 1] !== 'string') missing.push('部署检查未返回扩散模型路径。');
        else files.model = command[index + 1];
      } catch (error) {
        missing.push(`部署检查返回无效结果：${error.message}`);
      }
    }
  }
  return { root, files, missing };
}

function modelFiles(modelRoot, options, image = false) {
  const status = inspectModelRoot(modelRoot, options, image);
  if (status.missing.length) throw new Error(`缺少运行文件：${status.missing.join('、')}`);
  return { root: status.root, ...status.files };
}

function assertOutsideModel(root, modelRoot) {
  let modelReal;
  try {
    modelReal = fs.realpathSync(modelRoot);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) return;
    throw error;
  }
  const relative = path.relative(modelReal, fs.realpathSync(root));
  if (relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))) {
    throw new Error('工作区不能位于 MiniMax 模型目录内。');
  }
}

function workspaceAt(root, modelRoot) {
  root = fs.realpathSync(root);
  assertOutsideModel(root, modelRoot);
  const marker = readJson(path.join(root, MARKER));
  if (marker.version !== 1 || typeof marker.name !== 'string') throw new Error('不是有效的 MMax Video Studio 工作区。');
  const settings = validateSettings(marker.settings);
  const jobsDir = path.join(root, 'jobs');
  if (!fs.statSync(jobsDir).isDirectory() || path.dirname(fs.realpathSync(jobsDir)) !== root) {
    throw new Error('工作区任务目录无效或指向工作区外。');
  }
  return { root, name: marker.name, settings };
}

function createWorkspace(parent, name, modelRoot) {
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 100 ||
      name.trim() === '.' || name.trim() === '..' || /[\/\\\x00-\x1f]/.test(name)) {
    throw new Error('工作区名称无效，不能包含路径分隔符。');
  }
  parent = fs.realpathSync(parent);
  assertOutsideModel(parent, modelRoot);
  const root = path.join(parent, name.trim());
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(root, 'jobs'));
  writeJson(path.join(root, MARKER), { version: 1, name: name.trim(), settings: DEFAULTS });
  return workspaceAt(root, modelRoot);
}

function openDirectory(directory, modelRoot) {
  directory = fs.realpathSync(directory);
  assertOutsideModel(directory, modelRoot);
  if (fs.existsSync(path.join(directory, MARKER))) return workspaceAt(directory, modelRoot);
  const jobs = path.join(directory, 'jobs');
  if (fs.existsSync(jobs)) throw new Error('目录中已有 jobs 文件或目录，不能初始化工作区以免覆盖现有内容。');
  fs.mkdirSync(jobs);
  try { writeJson(path.join(directory, MARKER), { version: 1, name: path.basename(directory), settings: DEFAULTS }); }
  catch (error) { fs.rmdirSync(jobs); throw error; }
  return workspaceAt(directory, modelRoot);
}

function saveSettings(workspace, settings) {
  settings = validateSettings(settings, true);
  writeJson(path.join(workspace.root, MARKER), { version: 1, name: workspace.name, settings });
  workspace.settings = settings;
  return settings;
}

function jobDir(workspace, id) {
  if (!ID.test(id)) throw new Error('无效的任务编号。');
  const jobs = fs.realpathSync(path.join(workspace.root, 'jobs'));
  if (path.dirname(jobs) !== workspace.root) throw new Error('工作区任务目录无效。');
  const dir = path.join(jobs, id);
  if (fs.existsSync(dir) && path.dirname(fs.realpathSync(dir)) !== jobs) throw new Error('任务目录无效。');
  return dir;
}

function loadJobs(workspace) {
  return fs.readdirSync(path.join(workspace.root, 'jobs'), { withFileTypes: true })
    .filter(entry => entry.isDirectory() && ID.test(entry.name))
    .map(entry => {
      const job = readJson(path.join(jobDir(workspace, entry.name), 'job.json'));
      if (job.id !== entry.name) throw new Error('任务编号与目录不一致。');
      return { ...job, ...validateSettings(job) };
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function processStillRunning(job, dir) {
  if (!Number.isInteger(job.pid) || job.pid <= 0) return false;
  try {
    const args = fs.readFileSync(`/proc/${job.pid}/cmdline`, 'utf8').split('\0');
    return args.includes(path.join(dir, 'original.webm')) || args.includes(path.join(dir, videoFilename(job)));
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return false;
    throw error;
  }
}

function reconcileJobs(workspace) {
  for (const job of loadJobs(workspace)) {
    if (job.status !== 'running') continue;
    const dir = jobDir(workspace, job.id);
    if (!processStillRunning(job, dir)) {
      job.status = 'interrupted';
      job.error = '应用退出时任务未完成，请查看日志并重新生成。';
      job.finishedAt = new Date().toISOString();
      writeJson(path.join(dir, 'job.json'), job);
    }
  }
}

function videoFilename(job) {
  if (job.kind === 'image') return 'image.png';
  const { format } = validateSettings(job);
  return `video.${format}`;
}

function jobFile(workspace, id, type) {
  if (!['video', 'log'].includes(type)) throw new Error('无效的文件类型。');
  const dir = jobDir(workspace, id);
  const job = readJson(path.join(dir, 'job.json'));
  if (job.id !== id) throw new Error('任务编号与目录不一致。');
  if (type === 'video' && job.status !== 'completed') throw new Error('该任务没有可播放的视频。');
  const file = path.join(dir, type === 'video' ? videoFilename(job) : 'generation.log');
  if (path.dirname(fs.realpathSync(file)) !== fs.realpathSync(dir)) throw new Error('任务文件路径无效。');
  return file;
}

function videoUrl(workspace, id) {
  return pathToFileURL(jobFile(workspace, id, 'video')).href;
}

function deleteJob(workspace, id) {
  const dir = jobDir(workspace, id);
  const job = readJson(path.join(dir, 'job.json'));
  if (job.id !== id) throw new Error('任务编号与目录不一致。');
  if (job.status === 'running') throw new Error('画面正在生成，不能删除。');
  const canvas = loadCanvas(workspace);
  fs.rmSync(dir, { recursive: true });
  saveCanvas(workspace, {
    nodes: canvas.nodes.filter(node => node.id !== id),
    connections: canvas.connections.filter(edge => edge.from !== id && edge.to !== id)
  });
}

function validateCanvas(workspace, canvas) {
  if (!canvas || !Array.isArray(canvas.nodes)) throw new Error('画布节点数据无效。');
  const jobs = new Map(loadJobs(workspace).map(job => [job.id, job]));
  const ids = new Set();
  const nodes = canvas.nodes.map(node => {
    if (!node || typeof node.id !== 'string' || ids.has(node.id) ||
        (!ID.test(node.id) && node.id !== 'draft' && !(node.id.startsWith('draft-') && ID.test(node.id.slice(6))))) {
      throw new Error('画布节点编号无效或重复。');
    }
    ids.add(node.id);
    if (![node.x, node.y].every(value => Number.isFinite(value) && Math.abs(value) <= 1e9)) throw new Error('画布节点位置无效。');
    if (node.id.startsWith('draft')) {
      if (typeof node.prompt !== 'string' || [...node.prompt].length > 7000) throw new Error('草稿提示词最多 7000 个字符。');
      return { id: node.id, x: node.x, y: node.y, prompt: node.prompt, settings: validateSettings(node.settings) };
    }
    if (!jobs.has(node.id)) throw new Error('画布引用了不存在的创作记录。');
    return { id: node.id, x: node.x, y: node.y };
  });
  const descriptors = nodes.map(node => ({ id: node.id, kind: node.settings?.kind || jobs.get(node.id)?.kind || 'video' }));
  return { nodes, connections: validateConnections(descriptors, canvas.connections) };
}

function loadCanvas(workspace) {
  const file = path.join(workspace.root, CANVAS);
  if (!fs.existsSync(file)) return { nodes: [], connections: [] };
  return validateCanvas(workspace, readJson(file));
}

function saveCanvas(workspace, canvas) {
  const validated = validateCanvas(workspace, canvas);
  writeJson(path.join(workspace.root, CANVAS), validated);
  return validated;
}

function replaceCanvasDraft(workspace, draft, id) {
  const canvas = loadCanvas(workspace);
  if (!canvas.nodes.some(node => node.id === draft && node.id.startsWith('draft'))) throw new Error('找不到生成来源草稿。');
  canvas.nodes = canvas.nodes.map(node => node.id === draft ? { id, x: node.x, y: node.y } : node);
  canvas.connections = canvas.connections.map(edge => ({
    from: edge.from === draft ? id : edge.from, to: edge.to === draft ? id : edge.to
  }));
  return saveCanvas(workspace, canvas);
}

function exportPlan(workspace) {
  const jobs = loadJobs(workspace);
  const canvas = loadCanvas(workspace);
  const all = [...jobs, ...canvas.nodes.filter(node => node.settings).map(node => ({ ...node.settings, id: node.id, status: 'draft' }))];
  const byId = new Map(all.map(node => [node.id, node]));
  const chains = videoChains(all, canvas.connections).filter(chain => {
    if (chain.length > 1 && chain.some(id => byId.get(id).status !== 'completed')) {
      throw new Error('连接中的视频尚未全部生成完成，请完成生成或断开连接后再导出。');
    }
    return byId.get(chain[0]).status === 'completed';
  });
  if (!chains.length) throw new Error('没有可导出的已完成视频。');
  return chains.map(chain => chain.map(id => ({ ...byId.get(id), file: jobFile(workspace, id, 'video') })));
}

function runFfmpeg(file, args, options) {
  return new Promise((resolve, reject) => {
    execFile(file, ['-hide_banner', '-loglevel', 'error', '-nostdin', ...args], { ...options, maxBuffer: 1024 * 1024 },
      (error, _stdout, stderr) => {
        if (error) reject(new Error(`视频导出失败：${stderr.trim() || error.message}`));
        else resolve();
      });
  });
}

async function exportVideos(workspace, parent, modelRoot, options = deployment.DEFAULT_OPTIONS) {
  const plan = exportPlan(workspace);
  parent = fs.realpathSync(parent);
  assertOutsideModel(parent, modelRoot);
  const needsMerge = plan.some(chain => chain.length > 1);
  const ffmpeg = needsMerge ? findFfmpeg(modelRoot, options.ffmpeg) : null;
  if (ffmpeg && !ffmpeg.file) throw new Error(ffmpeg.error);
  const directory = fs.mkdtempSync(path.join(parent, 'MMax-export-'));
  const files = [];
  try {
    for (const [index, chain] of plan.entries()) {
      const name = `${String(index + 1).padStart(2, '0')}-${chain.length > 1 ? 'sequence' : chain[0].id}.${chain.length > 1 ? 'mp4' : chain[0].format}`;
      const target = path.join(directory, name);
      if (chain.length === 1) {
        fs.copyFileSync(chain[0].file, target, fs.constants.COPYFILE_EXCL);
      } else {
        const temporary = fs.mkdtempSync(path.join(directory, '.merge-'));
        const { width, height } = chain[0];
        const audio = chain.some(job => job.audio);
        const processOptions = { cwd: temporary, env: ffmpegEnvironment(modelRoot, ffmpeg.file, temporary) };
        for (const [clip, job] of chain.entries()) {
          const args = ['-i', job.file];
          if (audio && !job.audio) args.push('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo');
          args.push('-map', '0:v:0');
          if (audio) args.push('-map', job.audio ? '0:a:0' : '1:a:0', '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-af', 'apad', '-shortest');
          else args.push('-an');
          args.push('-vf', `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1`,
            '-r', String(FPS), '-c:v', 'libx264', '-preset', 'fast', '-crf', '18', '-pix_fmt', 'yuv420p', `${clip}.mp4`);
          await runFfmpeg(ffmpeg.file, args, processOptions);
        }
        fs.writeFileSync(path.join(temporary, 'clips.txt'), chain.map((_job, clip) => `file '${clip}.mp4'`).join('\n') + '\n');
        await runFfmpeg(ffmpeg.file, ['-f', 'concat', '-safe', '1', '-i', 'clips.txt', '-c', 'copy', '-movflags', '+faststart', target], processOptions);
        fs.rmSync(temporary, { recursive: true });
      }
      if (!fs.statSync(target).size) throw new Error('视频导出失败：输出文件为空。');
      files.push({ path: target, ids: chain.map(job => job.id) });
    }
    return { directory, files };
  } catch (error) {
    fs.rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

function groupIsRunning(group, owned) {
  let running = false;
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    let stat;
    try { stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8'); }
    catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ESRCH') continue;
      throw error;
    }
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (Number(fields[2]) === group) {
      owned?.add(Number(entry));
      if (!['Z', 'X'].includes(fields[0])) running = true;
    }
  }
  return running;
}

async function terminateGroup(group, owned) {
  const signal = name => {
    try { process.kill(-group, name); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  };
  if (!groupIsRunning(group, owned)) return;
  signal('SIGTERM');
  const started = Date.now();
  while (groupIsRunning(group, owned)) {
    if (Date.now() - started >= 1500) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  if (!groupIsRunning(group, owned)) return;
  signal('SIGKILL');
  const deadline = Date.now() + 3000;
  while (groupIsRunning(group, owned)) {
    if (Date.now() >= deadline) throw new Error('生成进程树尚未退出，资源清理未完成；请再次终止，暂不能开始新任务。');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

function stopGroups(task) {
  return Promise.all([...task.groups].map(group => {
    if (!task.terminations.has(group)) {
      const pending = terminateGroup(group, task.processes).then(() => task.groups.delete(group))
        .finally(() => task.terminations.delete(group));
      task.terminations.set(group, pending);
    }
    return task.terminations.get(group);
  }));
}

async function waitForGpuRelease(task, log) {
  if (!fs.existsSync('/dev/nvidiactl') && !fs.existsSync('/dev/dxg')) return;
  log.write(`\n[cleanup] Owned process IDs: ${[...task.processes].join(', ')}\n`);
  const deadline = Date.now() + 15000;
  while (true) {
    const output = await new Promise((resolve, reject) => {
      execFile('nvidia-smi', ['--query-compute-apps=pid', '--format=csv,noheader,nounits'],
        { encoding: 'utf8', timeout: 3000 }, (error, stdout) => {
          if (error) reject(new Error(`无法确认 GPU 资源已释放：${error.message}`));
          else resolve(stdout);
        });
    });
    const lines = output.trim().split('\n').filter(Boolean);
    if (lines.some(line => !/^\d+$/.test(line.trim()))) throw new Error('GPU 进程列表格式无效，无法确认资源已释放。');
    const remaining = lines.filter(line => task.processes.has(Number(line.trim())));
    log.write(`[cleanup] Remaining GPU process IDs: ${remaining.join(', ') || 'none'}\n`);
    if (!remaining.length) return;
    if (Date.now() >= deadline) throw new Error('本任务 GPU 资源尚未释放，暂不能开始新任务；请再次终止以重试清理。');
    await new Promise(resolve => setTimeout(resolve, 200));
  }
}

function runProcess(command, args, options, log, onOutput, onPid, task) {
  return new Promise((resolve, reject) => {
    if (task.cancelled) { reject(new Error('生成已终止。')); return; }
    const child = spawn(command, args, { ...options, detached: true });
    if (child.pid) task.groups.add(child.pid);
    let processError;
    let stderr = '';
    const fail = error => {
      if (!processError) processError = error;
      stopGroups(task).catch(reject);
    };
    child.on('error', fail);
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8');
      stream.on('error', fail);
      stream.on('data', chunk => {
        try {
          if (child.pid) groupIsRunning(child.pid, task.processes);
          log.write(chunk);
          if (stream === child.stderr) stderr = (stderr + chunk.toString('utf8')).slice(-4096);
          onOutput(chunk.toString('utf8'));
        } catch (error) {
          fail(error);
        }
      });
    }
    child.on('close', async (code, signal) => {
      try { await stopGroups(task); }
      catch (error) { reject(error); return; }
      if (processError) reject(processError);
      else if (code === 0) resolve();
      else {
        const details = stderr.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').split(/[\r\n]+/)
          .map(line => line.trim()).filter(Boolean).slice(-3).join('；');
        reject(new Error(`进程失败（${signal ? `信号 ${signal}` : `退出码 ${code}`}）${details ? `：${details}。` : '，请查看任务日志。'}`));
      }
    });
    try { onPid(child.pid); } catch (error) { fail(error); }
  });
}

class Generator {
  constructor(modelRoot, notify) {
    this.modelRoot = modelRoot;
    this.notify = notify;
    this.active = false;
    this.options = deployment.validateOptions();
    this.task = null;
  }

  start(workspace, prompt, input) {
    if (this.active) throw new Error('已有任务正在运行，请等待完成。');
    reconcileJobs(workspace);
    if (loadJobs(workspace).some(job => job.status === 'running')) {
      throw new Error('此工作区的前一个任务仍在运行，请等待其结束后重新打开工作区。');
    }
    prompt = validatePrompt(prompt);
    const settings = validateSettings(input, true);
    const image = settings.kind === 'image';
    const options = deployment.validateOptions(this.options);
    const { root: modelRoot, script, ffmpeg, model } = modelFiles(this.modelRoot, options, image);
    const id = crypto.randomUUID();
    const dir = jobDir(workspace, id);
    fs.mkdirSync(dir);
    const job = {
      id, prompt, ...settings, frames: image ? 1 : framesForDuration(settings.duration), fps: image ? 0 : FPS,
      profile: image ? 'image' : options.profile, steps: image ? 6 : options.steps, model,
      status: 'running', stage: 'preparing', samplingStep: 0, phase: '加载模型与提示词', createdAt: new Date().toISOString()
    };
    writeJson(path.join(dir, 'job.json'), job);
    this.active = true;
    const task = { job, workspace, groups: new Set(), processes: new Set(), terminations: new Map(), cancelled: false, finalized: false, finished: false };
    task.cancellationGate = new Promise(resolve => { task.releaseCancellation = resolve; });
    this.task = task;
    task.completion = this.execute(workspace, job, dir, modelRoot, script, ffmpeg, options, task).catch(error => {
      task.error = error;
      console.error('Unable to finalize generation:', error);
      this.notify({ type: 'error', message: `任务清理或状态保存失败：${error.message}` });
    }).finally(() => {
      task.finished = true;
      if (task.finalized) this.release(task);
    });
    return job;
  }

  release(task) {
    if (this.task !== task) return;
    this.task = null;
    this.active = false;
    this.notify({ type: 'changed' });
  }

  async cancel(workspace, id) {
    const task = this.task;
    if (!task || task.job.id !== id || task.workspace.root !== workspace.root) throw new Error('不能终止：该任务不是本次应用启动的当前生成任务。');
    if (task.stopping) return task.stopping;
    const retry = task.finished;
    task.cancelled = true;
    task.job.status = 'running';
    task.job.stage = 'cancelling';
    task.job.phase = '正在终止生成并清理资源';
    task.stopping = (async () => {
      try { task.update(); }
      finally {
        await stopGroups(task);
        task.releaseCancellation();
      }
      await task.completion;
      if (!task.finalized) {
        if (!retry) throw task.error;
        await task.finalize();
        this.release(task);
      }
    })().finally(() => { task.stopping = null; });
    return task.stopping;
  }

  async execute(workspace, job, dir, modelRoot, script, ffmpeg, options, task) {
    const metadata = path.join(dir, 'job.json');
    const log = fs.createWriteStream(path.join(dir, 'generation.log'), { flags: 'a' });
    let logError;
    log.on('error', error => { logError = error; });
    const update = () => { writeJson(metadata, job); this.notify({ type: 'changed', job: { ...job } }); };
    task.update = update;
    const setPid = pid => { job.pid = pid || null; update(); };
    let buffer = '';
    const onOutput = text => {
      if (task.cancelled) return;
      buffer = (buffer + text).slice(-4096);
      const latestOutput = buffer.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
        .split(/[\r\n]+/).map(line => line.trim()).filter(Boolean).at(-1)?.slice(-400) || '';
      let phase = job.phase;
      let stage = job.stage;
      let samplingStep = job.samplingStep;
      if (!['decoding', 'encoding'].includes(stage) && buffer.includes('sampling completed')) {
        phase = job.kind === 'image' ? '解码图片' : '解码视频和音频';
        stage = 'decoding';
        samplingStep = job.steps;
      }
      else if (!['decoding', 'encoding'].includes(stage)) {
        const matches = [...buffer.matchAll(new RegExp(`\\|\\s*(\\d+)\\/${job.steps}\\s*-\\s*[\\d.]+\\s*(?:s/it|it/s)`, 'g'))];
        if (matches.length && stage !== 'decoding') {
          samplingStep = Math.min(job.steps, Math.max(samplingStep, ...matches.map(match => Number(match[1]))));
          phase = `采样 ${samplingStep}/${job.steps}`;
          stage = 'sampling';
        }
        else if (buffer.includes('generate_video ')) phase = '准备采样';
      }
      if (phase !== job.phase || stage !== job.stage || samplingStep !== job.samplingStep || latestOutput !== job.latestOutput) {
        Object.assign(job, { phase, stage, samplingStep, latestOutput });
        update();
      }
    };
    const image = job.kind === 'image';
    const raw = path.join(dir, image ? 'image.png' : 'original.webm');
    const final = path.join(dir, videoFilename(job));
    let closingLog;
    task.finalize = async () => {
      if (task.cancelled) await task.cancellationGate;
      if (!task.resourcesReleased) {
        await stopGroups(task);
        if (task.cancelled) {
          job.phase = '进程已退出，正在确认 GPU 资源释放';
          update();
        }
        await waitForGpuRelease(task, log);
        task.resourcesReleased = true;
      }
      closingLog ||= new Promise(resolve => {
        if (log.destroyed) resolve();
        else log.end(resolve);
      });
      await closingLog;
      if (task.cancelled) {
        const owned = jobDir(workspace, job.id);
        for (const entry of fs.readdirSync(owned)) {
          if (!['job.json', 'generation.log'].includes(entry)) fs.rmSync(path.join(owned, entry), { recursive: true });
        }
        job.status = 'cancelled';
        job.stage = 'cancelled';
        job.phase = '已终止，资源已清理';
        delete job.error;
      }
      if (logError) {
        job.status = 'failed';
        job.stage = 'failed';
        job.error = `日志写入失败：${logError.message}`;
      }
      job.pid = null;
      job.finishedAt = new Date().toISOString();
      update();
      task.finalized = true;
    };
    try {
      const env = { ...deployment.environment(modelRoot, options), TMPDIR: dir };
      const args = image ? [path.join(modelRoot, 'deploy.py'), 'generate-image', '--width', String(job.width), '--height', String(job.height),
        '--seed', String(job.seed), '--', job.prompt, raw] :
        [script, '--profile', job.profile, '--steps', String(job.steps), '--width', String(job.width), '--height', String(job.height),
          '--video-frames', String(job.frames), '--seed', String(job.seed), '--', job.prompt, raw];
      await runProcess(image ? 'python3' : 'bash', args,
      { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] }, log, onOutput, setPid, task);
      if (task.cancelled) throw new Error('生成已终止。');
      if (logError) throw logError;
      if (!fs.existsSync(raw) || fs.statSync(raw).size === 0) throw new Error('推理结束但没有生成输出文件。');
      if (image) {
        job.status = 'completed';
        job.stage = 'completed';
        job.phase = '图片已生成';
        return;
      }
      job.phase = `导出 ${job.format.toUpperCase()}${job.audio ? '（含声音）' : '（仅画面）'}`;
      job.stage = 'encoding';
      update();
      const ffenv = ffmpegEnvironment(modelRoot, ffmpeg, dir);
      const videoArgs = job.format === 'mp4'
        ? ['-c:v', 'libx264', '-preset', 'fast', '-crf', '20', '-pix_fmt', 'yuv420p', '-movflags', '+faststart']
        : ['-c:v', 'copy'];
      const audioArgs = job.audio
        ? ['-map', '0:a:0', '-c:a', job.format === 'mp4' ? 'aac' : 'libopus', '-b:a', '128k']
        : ['-an'];
      await runProcess(ffmpeg, ['-v', 'error', '-n', '-i', raw, '-t', String(job.duration),
        '-map', '0:v:0', ...videoArgs, ...audioArgs, final],
      { cwd: dir, env: ffenv, stdio: ['ignore', 'pipe', 'pipe'] }, log, onOutput, setPid, task);
      if (task.cancelled) throw new Error('生成已终止。');
      if (logError) throw logError;
      if (!fs.existsSync(final) || fs.statSync(final).size === 0) throw new Error('格式转换后没有生成视频。');
      job.status = 'completed';
      job.stage = 'completed';
      job.phase = '已完成';
    } catch (error) {
      if (!task.cancelled) {
        job.status = 'failed';
        job.stage = 'failed';
        job.phase = '失败';
        job.error = error.message;
      }
    } finally {
      await task.finalize();
    }
  }
}

module.exports = { DEFAULTS, Generator, createWorkspace, workspaceAt, saveSettings, loadJobs, reconcileJobs, videoUrl, jobFile, deleteJob, validateSettings, validatePrompt, modelFiles, inspectModelRoot, framesForDuration,
  loadCanvas, saveCanvas, replaceCanvasDraft, exportPlan, exportVideos, openDirectory };

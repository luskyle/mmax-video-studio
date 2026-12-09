'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { DEFAULTS, createWorkspace, workspaceAt, saveSettings, loadJobs, reconcileJobs, videoUrl, jobFile, deleteJob, Generator, modelFiles, inspectModelRoot, validateSettings, validatePrompt } = require('../src/workspace');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mmax-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const model = path.join(root, 'model');
  fs.mkdirSync(path.join(model, 'models/diffusion_models'), { recursive: true });
  fs.mkdirSync(path.join(model, 'build-deps/root/usr/bin'), { recursive: true });
  fs.writeFileSync(path.join(model, 'models/diffusion_models/minimax_h3_fl2va_hyperflow_flash_14b-Q4_K_M.gguf'), 'model');
  fs.writeFileSync(path.join(model, 'deploy.py'),
    'import json, sys\nassert "--dry-run" in sys.argv and sys.argv[sys.argv.index("--profile") + 1] == "hyperflow"\nprint(json.dumps(["sd-cli", "--diffusion-model", "/configured/hyperflow.gguf"]))\n');
  return { root, model };
}

function waitForCompletion(generator) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { clearInterval(interval); reject(new Error('generation timed out')); }, 10000);
    const interval = setInterval(() => {
      if (!generator.active) { clearTimeout(timer); clearInterval(interval); resolve(); }
    }, 20);
  });
}

test('image jobs use dedicated CLI, bypass FFmpeg and retain PNG history', async t => {
  const { root, model } = fixture(t);
  fs.writeFileSync(path.join(model, 'generate.sh'), '#!/bin/sh\nexit 99\n');
  fs.writeFileSync(path.join(model, 'deploy.py'), `import json,sys,pathlib
assert sys.argv[1] == "generate-image"
if "--dry-run" in sys.argv:
 print(json.dumps(["sd-cli","--diffusion-model","/configured/image.gguf"]))
else:
 pathlib.Path("image-args.json").write_text(json.dumps(sys.argv[1:]))
 pathlib.Path(sys.argv[-1]).write_bytes(b"PNG fixture")
`);
  const options = { profile: 'standard', steps: 20, env: {}, ffmpeg: '/not-installed' };
  assert.equal(inspectModelRoot(model, options, true).missing.length, 0);
  assert.notEqual(inspectModelRoot(model, options).missing.length, 0);
  const workspace = createWorkspace(root, 'images', model);
  const settings = { kind: 'image', width: 1024, height: 1024, seed: 42 };
  for (const change of [{ width: 480 }, { height: 2080 }, { width: 513 }]) {
    assert.throws(() => validateSettings({ ...settings, ...change }, true), /32/);
  }
  const generator = new Generator(model, () => {});
  generator.options = options;
  const job = generator.start(workspace, '--a fox', settings);
  assert.throws(() => generator.start(workspace, 'video', DEFAULTS), /正在运行/);
  await waitForCompletion(generator);
  const restored = workspaceAt(workspace.root, model);
  const [finished] = loadJobs(restored);
  assert.equal(finished.status, 'completed', finished.error);
  assert.equal(finished.kind, 'image');
  assert.equal(finished.profile, 'image');
  assert.equal(finished.steps, 6);
  assert.equal(finished.format, 'png');
  const file = jobFile(restored, job.id, 'video');
  assert.match(file, /image\.png$/);
  const args = JSON.parse(fs.readFileSync(path.join(path.dirname(file), 'image-args.json'), 'utf8'));
  assert.equal(args[0], 'generate-image');
  assert.deepEqual(args.slice(-3), ['--', '--a fox', file]);
  assert.equal(args.includes('--video-frames'), false);
  assert.match(videoUrl(restored, job.id), /image\.png$/);
  deleteJob(restored, job.id);
  assert.equal(fs.existsSync(file), false);
});

test('workspaces persist settings and reject invalid locations and dimensions', t => {
  const { root, model } = fixture(t);
  const missingModel = path.join(root, 'missing-model');
  const workspaceWithoutModel = createWorkspace(root, '未配置模型', missingModel);
  assert.equal(workspaceWithoutModel.name, '未配置模型');
  const workspace = createWorkspace(root, '测试空间', model);
  const settings = { width: 1088, height: 608, seed: 42, duration: 10, format: 'mp4', audio: false };
  saveSettings(workspace, settings);
  assert.deepEqual(workspaceAt(workspace.root, model).settings, settings);
  assert.throws(() => saveSettings(workspace, { width: 1080, height: 608, seed: 42 }), /32/);
  assert.throws(() => saveSettings(workspace, { ...settings, width: 1376 }), /1344/);
  assert.throws(() => saveSettings(workspace, { ...settings, duration: 15 }), /14/);
  assert.throws(() => createWorkspace(model, 'unsafe', model), /MiniMax/);
  assert.throws(() => createWorkspace(root, '../escape', model), /名称/);
  assert.throws(() => createWorkspace(root, '测试空间', model));
  for (const invalid of [{ duration: 6 }, { duration: null }, { format: 'avi' }, { format: '../mp4' }, { audio: 'false' }]) {
    assert.throws(() => validateSettings({ ...settings, ...invalid }), /时长|格式|音频/);
  }
});

test('old workspace settings and jobs retain playable WebM outputs', t => {
  const { root, model } = fixture(t);
  const workspace = createWorkspace(root, 'legacy', model);
  const settings = { width: 640, height: 384, seed: 42 };
  fs.writeFileSync(path.join(workspace.root, '.mmax-workspace.json'), JSON.stringify({ version: 1, name: 'legacy', settings }));
  const id = crypto.randomUUID();
  const dir = path.join(workspace.root, 'jobs', id);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify({ id, ...settings, status: 'completed', prompt: 'legacy', createdAt: new Date().toISOString() }));
  fs.writeFileSync(path.join(dir, 'video.webm'), 'legacy video');
  assert.deepEqual(workspaceAt(workspace.root, model).settings, { ...DEFAULTS, ...settings, format: 'webm' });
  const [job] = loadJobs(workspace);
  assert.equal(job.audio, true);
  assert.equal(job.duration, 5);
  assert.equal(job.format, 'webm');
  assert.equal(jobFile(workspace, id, 'video'), path.join(dir, 'video.webm'));
  assert.match(videoUrl(workspace, id), /video\.webm$/);
});

test('legacy 15-second and large videos remain readable but cannot be submitted as new jobs', t => {
  const { root, model } = fixture(t);
  const workspace = createWorkspace(root, 'legacy-large', model);
  const settings = { ...DEFAULTS, width: 1920, duration: 15, format: 'mp4' };
  fs.writeFileSync(path.join(workspace.root, '.mmax-workspace.json'), JSON.stringify({ version: 1, name: workspace.name, settings }));
  const id = crypto.randomUUID();
  const dir = path.join(workspace.root, 'jobs', id);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify({
    id, ...settings, status: 'completed', prompt: 'legacy', createdAt: new Date().toISOString()
  }));
  fs.writeFileSync(path.join(dir, 'video.mp4'), 'legacy video');
  const restored = workspaceAt(workspace.root, model);
  assert.deepEqual(restored.settings, settings);
  assert.equal(loadJobs(restored)[0].duration, 15);
  assert.equal(loadJobs(restored)[0].width, 1920);
  assert.equal(jobFile(restored, id, 'video'), path.join(dir, 'video.mp4'));
  const generator = new Generator(model, () => {});
  assert.throws(() => generator.start(restored, 'new scene', settings), /1344/);
  assert.throws(() => generator.start(restored, 'new scene', { ...settings, width: 640 }), /14/);
  assert.equal(loadJobs(restored).length, 1);
});

test('prompt length follows the deployment limit in Unicode characters', () => {
  assert.equal(validatePrompt('🦊'.repeat(7000)), '🦊'.repeat(7000));
  assert.throws(() => validatePrompt('🦊'.repeat(7001)), /7000/);
});

test('MiniMax directory must contain the files needed to generate video', t => {
  const { model } = fixture(t);
  const script = path.join(model, 'generate.sh');
  const ffmpeg = path.join(model, 'build-deps/root/usr/bin/ffmpeg');
  assert.notEqual(inspectModelRoot(model).missing.length, 0);
  fs.writeFileSync(script, '');
  fs.writeFileSync(ffmpeg, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  assert.equal(modelFiles(model).root, fs.realpathSync(model));
  assert.equal(inspectModelRoot(model).missing.length, 0);
  fs.rmSync(path.join(model, 'deploy.py'));
  assert.throws(() => modelFiles(model), /缺少运行文件/);
});

test('deployment preflight reports configuration errors and respects a system FFmpeg', t => {
  const { root, model } = fixture(t);
  fs.writeFileSync(path.join(model, 'generate.sh'), '');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  const ffmpeg = path.join(bin, 'ffmpeg');
  fs.writeFileSync(ffmpeg, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const originalPath = process.env.PATH;
  t.after(() => { process.env.PATH = originalPath; });
  process.env.PATH = `${bin}${path.delimiter}${originalPath}`;
  assert.equal(modelFiles(model).ffmpeg, ffmpeg);
  fs.writeFileSync(path.join(model, 'build-deps/root/usr/bin/ffmpeg'),
    '#!/bin/sh\necho "missing shared library" >&2\nexit 1\n', { mode: 0o755 });
  assert.equal(modelFiles(model).ffmpeg, ffmpeg);
  fs.writeFileSync(path.join(model, 'deploy.py'), 'import sys\nsys.stderr.write("missing text encoder\\n")\nsys.exit(1)\n');
  assert.throws(() => modelFiles(model), /missing text encoder/);
  fs.writeFileSync(path.join(model, 'deploy.py'), 'print("null")\n');
  assert.throws(() => modelFiles(model), /未返回扩散模型路径/);
  fs.writeFileSync(ffmpeg, '#!/bin/sh\necho "broken system FFmpeg" >&2\nexit 1\n');
  process.env.PATH = bin;
  assert.match(inspectModelRoot(model).missing.join(' '), /FFmpeg 无法运行.*missing shared library.*broken system FFmpeg/);
});

test('successful jobs keep all outputs and logs in the workspace', async t => {
  const { root, model } = fixture(t);
  fs.writeFileSync(path.join(model, 'generate.sh'), '#!/bin/bash\nprintf "sampling completed\\n"\nprintf "raw" > "${@: -1}"\n');
  const ffmpeg = path.join(model, 'build-deps/root/usr/bin/ffmpeg');
  fs.writeFileSync(ffmpeg, '#!/bin/bash\nif [ "$1" = "-version" ]; then exit 0; fi\nprintf "converted" > "${@: -1}"\n', { mode: 0o755 });
  const workspace = createWorkspace(root, 'videos', model);
  const generator = new Generator(model, () => {});
  const job = generator.start(workspace, 'a panda', { width: 640, height: 384, seed: 42 });
  assert.throws(() => generator.start(workspace, 'another', workspace.settings), /正在运行/);
  await waitForCompletion(generator);
  const [finished] = loadJobs(workspace);
  assert.equal(finished.status, 'completed');
  const dir = path.join(workspace.root, 'jobs', job.id);
  assert.equal(fs.readFileSync(path.join(dir, 'video.mp4'), 'utf8'), 'converted');
  assert.match(fs.readFileSync(path.join(dir, 'generation.log'), 'utf8'), /sampling completed/);
  assert.match(videoUrl(workspace, job.id), /video\.mp4$/);
  assert.deepEqual(fs.readdirSync(model).sort(), ['build-deps', 'deploy.py', 'generate.sh', 'models']);
  assert.throws(() => videoUrl(workspace, '../escape'), /编号/);
});

test('duration, format and audio choices control inference and export arguments', async t => {
  for (const settings of [
    { ...DEFAULTS, duration: 5, format: 'webm', audio: true },
    { ...DEFAULTS, duration: 10, format: 'mp4', audio: false },
    { ...DEFAULTS, duration: 14, format: 'mp4', audio: true },
    { ...DEFAULTS, duration: 14, format: 'webm', audio: false }
  ]) {
    await t.test(`${settings.duration}s ${settings.format} audio=${settings.audio}`, async t => {
      const { root, model } = fixture(t);
      fs.writeFileSync(path.join(model, 'generate.sh'), '#!/bin/bash\nprintf "%s\\n" "$@" > inference-args.txt\nprintf "raw" > "${@: -1}"\n');
      fs.writeFileSync(path.join(model, 'build-deps/root/usr/bin/ffmpeg'),
        '#!/bin/bash\nif [ "$1" = "-version" ]; then exit 0; fi\nprintf "%s\\n" "$@" > export-args.txt\nprintf "converted" > "${@: -1}"\n', { mode: 0o755 });
      const workspace = createWorkspace(root, 'videos', model);
      const generator = new Generator(model, () => {});
      const job = generator.start(workspace, 'a scene', settings);
      await waitForCompletion(generator);
      const dir = path.join(workspace.root, 'jobs', job.id);
      const inference = fs.readFileSync(path.join(dir, 'inference-args.txt'), 'utf8').trim().split('\n');
      const exported = fs.readFileSync(path.join(dir, 'export-args.txt'), 'utf8').trim().split('\n');
      const frames = Number(inference[inference.indexOf('--video-frames') + 1]);
      assert.equal(frames % 17, 5);
      assert.ok(frames >= settings.duration * 24 && frames < settings.duration * 24 + 17);
      assert.ok(frames <= 345);
      assert.equal(inference[inference.indexOf('--profile') + 1], 'hyperflow');
      assert.equal(inference[inference.indexOf('--steps') + 1], '6');
      for (const flag of ['--fps', '--sampling-method', '--sigmas']) assert.equal(inference.includes(flag), false);
      assert.equal(exported[exported.indexOf('-t') + 1], String(settings.duration));
      assert.equal(exported[exported.indexOf('-c:v') + 1], settings.format === 'mp4' ? 'libx264' : 'copy');
      assert.equal(exported.includes('0:a:0'), settings.audio);
      assert.equal(exported.includes('-an'), !settings.audio);
      if (settings.audio) assert.equal(exported[exported.indexOf('-c:a') + 1], settings.format === 'mp4' ? 'aac' : 'libopus');
      const [finished] = loadJobs(workspace);
      assert.equal(finished.status, 'completed');
      assert.equal(finished.frames, frames);
      assert.equal(finished.audio, settings.audio);
      assert.equal(jobFile(workspace, job.id, 'video'), path.join(dir, `video.${settings.format}`));
    });
  }
});

test('generation preserves configured model paths and passes hyphen-prefixed prompts literally', async t => {
  const { root, model } = fixture(t);
  const original = process.env.MINIMAX_H3_DIFFUSION_MODEL;
  t.after(() => {
    if (original === undefined) delete process.env.MINIMAX_H3_DIFFUSION_MODEL;
    else process.env.MINIMAX_H3_DIFFUSION_MODEL = original;
  });
  process.env.MINIMAX_H3_DIFFUSION_MODEL = '/configured/custom-hyperflow.gguf';
  fs.writeFileSync(path.join(model, 'generate.sh'),
    '#!/bin/bash\nprintf "%s\\n" "$@" > inference-args.txt\nprintf "%s" "$MINIMAX_H3_DIFFUSION_MODEL" > model-path.txt\nprintf "raw" > "${@: -1}"\n');
  fs.writeFileSync(path.join(model, 'build-deps/root/usr/bin/ffmpeg'),
    '#!/bin/bash\nif [ "$1" = "-version" ]; then exit 0; fi\nprintf "video" > "${@: -1}"\n', { mode: 0o755 });
  const workspace = createWorkspace(root, 'configured', model);
  const generator = new Generator(model, () => {});
  const job = generator.start(workspace, '--a scene', DEFAULTS);
  await waitForCompletion(generator);
  const dir = path.join(workspace.root, 'jobs', job.id);
  const inference = fs.readFileSync(path.join(dir, 'inference-args.txt'), 'utf8').trim().split('\n');
  assert.deepEqual(inference.slice(-3), ['--', '--a scene', path.join(dir, 'original.webm')]);
  assert.equal(fs.readFileSync(path.join(dir, 'model-path.txt'), 'utf8'), '/configured/custom-hyperflow.gguf');
  assert.equal(loadJobs(workspace)[0].status, 'completed');
});

test('sampling progress survives split output and remains separate from decoding and export', async t => {
  const { root, model } = fixture(t);
  fs.writeFileSync(path.join(model, 'generate.sh'),
    '#!/bin/bash\nprintf "| 6/6 - 100MB/s\\n| 2/"\nsleep 0.04\nprintf "6 - 1.0s/it\\r| 1/6 - 1.0s/it\\r"\nsleep 0.04\nprintf "sampling completed\\n"\nprintf "raw" > "${@: -1}"\n');
  fs.writeFileSync(path.join(model, 'build-deps/root/usr/bin/ffmpeg'),
    '#!/bin/bash\nif [ "$1" = "-version" ]; then exit 0; fi\nprintf "converted" > "${@: -1}"\n', { mode: 0o755 });
  const workspace = createWorkspace(root, 'progress', model);
  const states = [];
  const generator = new Generator(model, () => states.push(loadJobs(workspace)[0]));
  generator.start(workspace, 'a scene', DEFAULTS);
  await waitForCompletion(generator);
  assert.ok(states.some(job => job.stage === 'sampling' && job.samplingStep === 2));
  assert.ok(states.some(job => job.stage === 'decoding' && job.samplingStep === 6));
  assert.ok(states.some(job => job.stage === 'encoding' && job.status === 'running'));
  assert.equal(states.at(-1).stage, 'completed');
});

test('standard profile uses configured steps, paths and correct progress without changing old jobs', async t => {
  const { root, model } = fixture(t);
  fs.writeFileSync(path.join(model, 'deploy.py'),
    'import json,sys,os\nassert sys.argv[sys.argv.index("--profile")+1] == "standard"\nassert os.environ["MINIMAX_H3_MODEL_DIR"] == "custom-models"\nprint(json.dumps(["sd-cli","--diffusion-model","/configured/standard.gguf"]))\n');
  fs.writeFileSync(path.join(model, 'generate.sh'),
    '#!/bin/bash\nprintf "%s\\n" "$@" > inference-args.txt\nprintf "| 10/20 - 1.0s/it\\r"\nsleep 0.04\nprintf "sampling completed\\n"\nprintf "raw" > "${@: -1}"\n');
  fs.writeFileSync(path.join(model, 'build-deps/root/usr/bin/ffmpeg'),
    '#!/bin/bash\nif [ "$1" = "-version" ]; then exit 0; fi\nprintf "video" > "${@: -1}"\n', { mode: 0o755 });
  const workspace = createWorkspace(root, 'standard', model);
  const states = [];
  const generator = new Generator(model, () => states.push(loadJobs(workspace)[0]));
  generator.options = { profile: 'standard', steps: 20, env: { MINIMAX_H3_MODEL_DIR: 'custom-models' }, ffmpeg: '' };
  const job = generator.start(workspace, 'scene', DEFAULTS);
  generator.options = { profile: 'hyperflow', steps: 6, env: {}, ffmpeg: '' };
  await waitForCompletion(generator);
  assert.ok(states.some(item => item.samplingStep === 10 && item.phase === '采样 10/20'));
  const finished = loadJobs(workspace)[0];
  assert.equal(finished.status, 'completed');
  assert.equal(finished.profile, 'standard');
  assert.equal(finished.steps, 20);
  assert.equal(finished.model, '/configured/standard.gguf');
  const args = fs.readFileSync(path.join(workspace.root, 'jobs', job.id, 'inference-args.txt'), 'utf8').trim().split('\n');
  assert.equal(args[args.indexOf('--profile') + 1], 'standard');
  assert.equal(args[args.indexOf('--steps') + 1], '20');
});

test('deleting a record removes only its files and rejects running jobs and escaped paths', t => {
  const { root, model } = fixture(t);
  const workspace = createWorkspace(root, 'delete', model);
  const id = crypto.randomUUID();
  const dir = path.join(workspace.root, 'jobs', id);
  fs.mkdirSync(dir);
  const job = { id, ...DEFAULTS, status: 'running', prompt: 'scene', createdAt: new Date().toISOString() };
  fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify(job));
  fs.writeFileSync(path.join(dir, 'video.webm'), 'video');
  fs.writeFileSync(path.join(dir, 'generation.log'), 'log');
  const keep = path.join(root, 'keep.txt');
  fs.writeFileSync(keep, 'keep');
  assert.throws(() => deleteJob(workspace, id), /不能删除/);
  assert.throws(() => deleteJob(workspace, '../..'), /编号/);
  const alias = crypto.randomUUID();
  fs.symlinkSync(root, path.join(workspace.root, 'jobs', alias));
  assert.throws(() => deleteJob(workspace, alias), /目录无效/);
  fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify({ ...job, status: 'completed' }));
  deleteJob(workspace, id);
  assert.equal(fs.existsSync(dir), false);
  assert.equal(fs.readFileSync(keep, 'utf8'), 'keep');
  assert.ok(fs.existsSync(path.join(workspace.root, '.mmax-workspace.json')));
});

test('recovery recognizes a still-running MP4 export', async t => {
  const { root, model } = fixture(t);
  const workspace = createWorkspace(root, 'recovery', model);
  const id = crypto.randomUUID();
  const dir = path.join(workspace.root, 'jobs', id);
  fs.mkdirSync(dir);
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)', path.join(dir, 'video.mp4')]);
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  });
  await once(child, 'spawn');
  fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify({
    id, ...DEFAULTS, format: 'mp4', status: 'running', pid: child.pid, prompt: 'scene', createdAt: new Date().toISOString()
  }));
  reconcileJobs(workspace);
  assert.equal(loadJobs(workspace)[0].status, 'running');
  assert.throws(() => deleteJob(workspace, id), /不能删除/);
});

test('failed and interrupted jobs are recorded without success-shaped outputs', async t => {
  const { root, model } = fixture(t);
  fs.writeFileSync(path.join(model, 'generate.sh'), '#!/bin/bash\necho "GPU failure" >&2\nexit 2\n');
  fs.writeFileSync(path.join(model, 'build-deps/root/usr/bin/ffmpeg'), '#!/bin/bash\nexit 0\n', { mode: 0o755 });
  const workspace = createWorkspace(root, 'videos', model);
  const generator = new Generator(model, () => {});
  const job = generator.start(workspace, 'a panda', workspace.settings);
  await waitForCompletion(generator);
  let [failed] = loadJobs(workspace);
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /退出码 2/);
  assert.match(failed.error, /GPU failure/);
  assert.throws(() => videoUrl(workspace, job.id), /没有可播放/);
  failed.status = 'running';
  failed.pid = 2147483647;
  fs.writeFileSync(path.join(workspace.root, 'jobs', job.id, 'job.json'), JSON.stringify(failed));
  reconcileJobs(workspace);
  [failed] = loadJobs(workspace);
  assert.equal(failed.status, 'interrupted');
});

test('cancelling inference, image decoding and export kills descendants, cleans outputs and permits the next job', async t => {
  for (const stage of ['video', 'image', 'export', 'cleanup-retry']) await t.test(stage, async t => {
    const { root, model } = fixture(t);
    const worker = path.join(root, 'worker.cjs');
    fs.writeFileSync(worker, `
const fs = require('node:fs');
const { spawn } = require('node:child_process');
process.on('SIGTERM', () => {});
fs.writeFileSync(process.argv.at(-1), 'partial media');
fs.mkdirSync('temporary');
fs.writeFileSync('temporary/partial.tmp', 'partial buffer');
const child = spawn(process.execPath, ['-e', \`
  process.on('SIGTERM', () => {});
  require('node:fs').writeFileSync('descendant.pid', String(process.pid));
  setInterval(() => {}, 1000);
\`], { stdio: 'inherit' });
console.log('| 1/6 - 1.0 s/it');
console.log('latest generation output');
setInterval(() => {}, 1000);
`);
    const slow = `#!/bin/sh\nif [ "$1" = "-version" ]; then exit 0; fi\nexec "${process.execPath}" "${worker}" "$@"\n`;
    const fast = '#!/bin/sh\nfor last do :; done\nprintf "complete media" > "$last"\n';
    fs.writeFileSync(path.join(model, 'generate.sh'), stage === 'export' ? fast : slow);
    fs.writeFileSync(path.join(model, 'build-deps/root/usr/bin/ffmpeg'), stage === 'export' ? slow : fast, { mode: 0o755 });
    if (stage === 'image') fs.writeFileSync(path.join(model, 'deploy.py'), `
import json,os,sys
if "--dry-run" in sys.argv:
 print(json.dumps(["sd-cli","--diffusion-model","/configured/image.gguf"]))
else:
 os.execv(${JSON.stringify(process.execPath)}, [${JSON.stringify(process.execPath)}, ${JSON.stringify(worker)}] + sys.argv[1:])
`);
    const workspace = createWorkspace(root, 'cancel', model);
    const keep = path.join(workspace.root, 'keep.txt');
    fs.writeFileSync(keep, 'unrelated file');
    const outsider = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    await once(outsider, 'spawn');
    t.after(async () => { const exit = once(outsider, 'exit'); outsider.kill(); await exit; });
    const generator = new Generator(model, () => {});
    const job = generator.start(workspace, 'cancel this scene', stage === 'image'
      ? { kind: 'image', width: 512, height: 512, seed: -1 } : DEFAULTS);
    const dir = path.join(workspace.root, 'jobs', job.id);
    const ready = path.join(dir, 'descendant.pid');
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(ready) || !loadJobs(workspace)[0].latestOutput?.includes('latest generation output')) {
      assert.ok(Date.now() < deadline, 'worker must start');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const descendant = Number(fs.readFileSync(ready, 'utf8'));
    const leader = loadJobs(workspace)[0].pid;
    if (stage === 'export') assert.equal(loadJobs(workspace)[0].stage, 'encoding');
    await assert.rejects(generator.cancel(workspace, crypto.randomUUID()), /不能终止/);
    let blockCleanup = stage === 'cleanup-retry';
    if (blockCleanup) {
      const remove = fs.rmSync;
      t.mock.method(fs, 'rmSync', (file, options) => {
        if (blockCleanup && file === path.join(dir, 'temporary')) throw new Error('fixture cleanup failure');
        return remove(file, options);
      });
    }
    const stopping = generator.cancel(workspace, job.id);
    assert.equal(generator.active, true);
    assert.throws(() => generator.start(workspace, 'too soon', DEFAULTS), /正在运行/);
    if (blockCleanup) {
      await assert.rejects(stopping, /fixture cleanup failure/);
      assert.equal(generator.active, true);
      blockCleanup = false;
      await generator.cancel(workspace, job.id);
    } else await stopping;
    for (const pid of [leader, descendant]) {
      try {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        assert.ok(['Z', 'X'].includes(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0]), `process ${pid} must have exited`);
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    assert.equal(outsider.exitCode, null);
    assert.equal(outsider.signalCode, null);
    assert.equal(fs.readFileSync(keep, 'utf8'), 'unrelated file');
    assert.equal(generator.active, false);
    assert.equal(loadJobs(workspace)[0].status, 'cancelled');
    assert.equal(loadJobs(workspace)[0].pid, null);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['generation.log', 'job.json']);
    assert.throws(() => videoUrl(workspace, job.id), /没有可播放/);
    fs.writeFileSync(path.join(model, 'generate.sh'), fast);
    fs.writeFileSync(path.join(model, 'build-deps/root/usr/bin/ffmpeg'), fast, { mode: 0o755 });
    const next = generator.start(workspace, 'next scene', DEFAULTS);
    await waitForCompletion(generator);
    assert.equal(loadJobs(workspace).find(item => item.id === next.id).status, 'completed');
  });
});

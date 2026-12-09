'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { DEFAULTS, createWorkspace, workspaceAt, saveCanvas, loadCanvas, replaceCanvasDraft, deleteJob, exportPlan, exportVideos } = require('../src/workspace');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mmax-export-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const model = path.join(root, 'model');
  fs.mkdirSync(model);
  return { root, model, workspace: createWorkspace(root, '导出 空间', model) };
}

function addJob(workspace, settings = {}) {
  const job = { ...DEFAULTS, id: randomUUID(), status: 'completed', prompt: 'video', createdAt: new Date().toISOString(), ...settings };
  const dir = path.join(workspace.root, 'jobs', job.id);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify(job));
  return { ...job, file: path.join(dir, `video.${job.format}`) };
}

function node(job, x = 0) {
  return { id: job.id, x, y: 120 };
}

function writeClip(job, color) {
  const args = ['-v', 'error', '-f', 'lavfi', '-i', `color=c=${color}:s=${job.width}x${job.height}:r=24`];
  if (job.audio) args.push('-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100');
  args.push('-t', '0.5', '-c:v', job.format === 'mp4' ? 'libx264' : 'libvpx-vp9');
  if (job.audio) args.push('-c:a', job.format === 'mp4' ? 'aac' : 'libopus');
  execFileSync('ffmpeg', [...args, job.file], { stdio: 'pipe' });
}

test('canvas saves independent drafts and positions and retains links when a draft becomes a job', t => {
  const { workspace, model } = fixture(t);
  const video = addJob(workspace);
  const imageId = `draft-${randomUUID()}`;
  const canvas = {
    nodes: [node(video, -250), { id: 'draft', x: 700, y: -40, prompt: '下一镜头', settings: DEFAULTS },
      { id: imageId, x: -800, y: 500, prompt: '图片草稿', settings: { kind: 'image', width: 1024, height: 1024, seed: -1 } }],
    connections: [{ from: video.id, to: 'draft' }]
  };
  const saved = saveCanvas(workspace, canvas);
  assert.deepEqual(loadCanvas(workspaceAt(workspace.root, model)), saved);
  assert.throws(() => saveCanvas(workspace, { ...canvas, connections: [{ from: video.id, to: imageId }] }), /只有视频/);
  assert.throws(() => saveCanvas(workspace, { ...canvas, nodes: [...canvas.nodes, node(video)] }), /重复/);
  assert.throws(() => exportPlan(workspace), /尚未全部生成/);
  const generated = addJob(workspace);
  replaceCanvasDraft(workspace, 'draft', generated.id);
  assert.deepEqual(loadCanvas(workspace).connections, [{ from: video.id, to: generated.id }]);
  assert.deepEqual(loadCanvas(workspace).nodes.find(item => item.id === generated.id), { id: generated.id, x: 700, y: -40 });
  deleteJob(workspace, video.id);
  assert.deepEqual(loadCanvas(workspace).connections, []);
  assert.equal(loadCanvas(workspace).nodes.some(item => item.id === imageId), true);
});

for (const withAudio of [true, false]) {
  test(`export merges in port order with mixed dimensions/formats, audio=${withAudio}, and copies isolated videos`, async t => {
    const { workspace, model, root } = fixture(t);
    const red = addJob(workspace, { width: 256, height: 256, format: 'webm', audio: false });
    const blue = addJob(workspace, { width: 320, height: 256, audio: withAudio });
    const isolated = addJob(workspace, { audio: false });
    writeClip(red, 'red');
    writeClip(blue, 'blue');
    fs.writeFileSync(isolated.file, 'isolated original bytes');
    saveCanvas(workspace, { nodes: [node(red), node(blue), node(isolated)], connections: [{ from: blue.id, to: red.id }] });
    const result = await exportVideos(workspace, root, model);
    assert.equal(result.files.length, 2);
    const merged = result.files.find(file => file.ids.length === 2);
    assert.deepEqual(merged.ids, [blue.id, red.id]);
    const copied = result.files.find(file => file.ids.length === 1);
    assert.deepEqual(fs.readFileSync(copied.path), fs.readFileSync(isolated.file));
    const info = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', merged.path], { encoding: 'utf8' }));
    assert.equal(info.streams.find(stream => stream.codec_type === 'video').width, 320);
    assert.equal(info.streams.some(stream => stream.codec_type === 'audio'), withAudio);
    assert.ok(Number(info.format.duration) >= 1 && Number(info.format.duration) < 1.15, info.format.duration);
    for (const [time, dominant] of [['0.1', 2], ['0.7', 0]]) {
      const pixel = execFileSync('ffmpeg', ['-v', 'error', '-ss', time, '-i', merged.path,
        '-vf', 'crop=2:2:(iw-2)/2:(ih-2)/2,scale=1:1,format=rgb24', '-frames:v', '1', '-f', 'rawvideo', 'pipe:1']);
      assert.equal(pixel.length, 3);
      assert.ok(pixel[dominant] > 200 && pixel[(dominant + 1) % 3] < 30, `wrong clip at ${time}: ${[...pixel]}`);
    }
    assert.equal(fs.readdirSync(result.directory).some(name => name.startsWith('.merge-')), false);
  });
}

test('export reports missing FFmpeg or corrupt video and removes only its incomplete export folder', async t => {
  const { workspace, model, root } = fixture(t);
  const first = addJob(workspace, { audio: false });
  const second = addJob(workspace, { audio: false });
  fs.writeFileSync(first.file, 'corrupt fixture');
  fs.writeFileSync(second.file, 'another corrupt fixture');
  saveCanvas(workspace, { nodes: [node(first), node(second)], connections: [{ from: first.id, to: second.id }] });
  await assert.rejects(exportVideos(workspace, root, model, { ffmpeg: '/missing/ffmpeg' }), /FFmpeg/);
  await assert.rejects(exportVideos(workspace, root, model), /视频导出失败/);
  assert.equal(fs.readdirSync(root).some(name => name.startsWith('MMax-export-')), false);
  assert.equal(fs.readFileSync(first.file, 'utf8'), 'corrupt fixture');
  assert.equal(loadCanvas(workspace).connections.length, 1);
});

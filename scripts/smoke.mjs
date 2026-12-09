import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';
import workspaceApi from '../src/workspace.js';
import deployment from '../src/deployment.js';
import http from 'node:http';
import { once } from 'node:events';

const root = fileURLToPath(new URL('../', import.meta.url));
const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const source = process.env.MMAX_SMOKE_SOURCE === '1';
const binary = process.env.MMAX_SMOKE_BINARY || (source ? path.join(root, 'node_modules/electron/dist/electron') :
  path.join(root, `dist/mmax-video-studio-${version}-linux-x64/mmax-video-studio`));
const launchArgs = [...(source ? [root] : []), '--disable-gpu', '--force-device-scale-factor=1'];
if (!fs.existsSync(binary)) throw new Error('Run npm run package:linux before the smoke test.');
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'mmax-release-smoke-'));
const config = path.join(temporary, 'config');
const profile = path.join(config, 'mmax-video');
const model = path.join(temporary, 'model');
fs.mkdirSync(profile, { recursive: true });
fs.mkdirSync(path.join(model, 'build-deps/root/usr/bin'), { recursive: true });
fs.writeFileSync(path.join(model, 'deploy.py'),
  `import json,sys,os,time
profile = sys.argv[sys.argv.index("--profile")+1] if "--profile" in sys.argv else "hyperflow"
if sys.argv[1] == "inspect":
 print(json.dumps({"schema_version":1,"settings":dict.fromkeys(${JSON.stringify(deployment.PATH_KEYS)}, "/configured/path") | {"profile":profile},"engine_commit":"smoke","capabilities":{"backend":"cuda","fps":24,"width_height":{"min":256,"max":1344,"multiple":32},"frames":{"min":124,"max":345},"max_prompt_characters":7000}}))
elif sys.argv[1] == "generate":
 print(json.dumps(["sd-cli","--diffusion-model","/configured/"+profile+".gguf"]))
elif sys.argv[1] == "generate-image":
 if "--dry-run" in sys.argv:
  print(json.dumps(["sd-cli","--diffusion-model","/configured/image.gguf"]))
 else:
  import base64,pathlib
  pathlib.Path(sys.argv[-1]).write_bytes(base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aC1sAAAAASUVORK5CYII="))
else:
 print("operation", sys.argv[1:], flush=True)
 print("models", os.environ.get("MINIMAX_H3_MODEL_DIR"), flush=True)
 time.sleep(1)
`);
fs.writeFileSync(path.join(model, 'generate.sh'), `#!/bin/sh
printf "%s\\n" "$@" > inference-args.txt
for last do :; done
printf "raw" > "$last"
for arg do
 if [ "$arg" = "Stop smoke scene" ]; then
  printf "| 1/6 - 1.0 s/it\\n"
  printf "${'最新进度内容'.repeat(60)} latest cancellation progress\\n"
  while :; do sleep 1; done
 fi
done
`);
fs.writeFileSync(path.join(model, 'build-deps/root/usr/bin/ffmpeg'),
  '#!/bin/sh\nif [ "$1" = "-version" ]; then exit 0; fi\nfor last do :; done\nprintf "video" > "$last"\n', { mode: 0o755 });
const workspace = workspaceApi.createWorkspace(temporary, 'Smoke test', model);
fs.writeFileSync(path.join(profile, 'model-root.json'), JSON.stringify({ root: model }));
fs.writeFileSync(path.join(profile, 'last-workspace.json'), JSON.stringify({ root: workspace.root }));
for (let index = 0; index < 12; index++) {
  const id = randomUUID();
  const dir = path.join(workspace.root, 'jobs', id);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify({
    ...workspace.settings, ...(index === 0 ? { width: 1920, duration: 15 } : {}),
    id, prompt: `Smoke scene ${index + 1}`, status: 'failed',
    error: 'Smoke fixture: no GPU inference is performed.', createdAt: new Date(1700000000000 + index * 1000).toISOString()
  }));
}

let application;
let chatCount = 0;
let chatStream;
const creativeReply = JSON.stringify({
  message: '分镜建议：雨后森林探险。', prompt: 'A fox explores a forest after rain.',
  shots: [{ title: '狐狸出发', description: '低机位跟随镜头。', prompt: 'Tracking shot of a fox in a forest.' }]
});
const writeFrame = frame => chatStream.write(JSON.stringify(frame) + '\n');
const assistantServer = http.createServer(async (req, res) => {
  let text = '';
  for await (const chunk of req) text += chunk;
  const body = text ? JSON.parse(text) : {};
  res.setHeader('Content-Type', 'application/json');
  if (req.url === '/api/tags') res.end(JSON.stringify({ models: [{ name: 'qwen3:8b' }] }));
  else if (req.url === '/api/show') res.end(JSON.stringify({ capabilities: ['completion', 'thinking'] }));
  else {
    chatCount++;
    assert.equal(body.options.num_gpu, 0);
    assert.equal(body.keep_alive, 0);
    assert.equal(body.stream, true);
    assert.equal(body.think, true);
    if (chatCount === 2) {
      res.writeHead(500);
      res.end(JSON.stringify({ error: 'Smoke assistant failure' }));
    } else {
      chatStream = res;
      res.setHeader('Content-Type', 'application/x-ndjson');
      writeFrame({ message: { thinking: '先确定狐狸角色与森林光线。' }, done: false });
    }
  }
});
assistantServer.listen(0, '127.0.0.1');
await once(assistantServer, 'listening');
fs.writeFileSync(path.join(profile, 'assistant.json'), JSON.stringify({
  endpoint: `http://127.0.0.1:${assistantServer.address().port}`, model: 'qwen3:8b'
}));
try {
  application = await electron.launch({
    executablePath: binary, args: launchArgs,
    env: { ...process.env, XDG_CONFIG_HOME: config }, timeout: 30000
  });
  const page = await application.firstWindow();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.waitForFunction(() => document.getElementById('workspace-name')?.textContent === 'Smoke test');
  assert.equal(await page.title(), 'MMax Video Studio');
  assert.equal(await page.locator('#toggle-view, #new-scene, #chat-panel, .workspace-sidebar, .timeline-heading').count(), 0);
  for (const width of [900, 1260]) {
    const size = await application.evaluate(({ BrowserWindow }, width) => {
      const window = BrowserWindow.getAllWindows()[0];
      window.setSize(width, 850);
      return window.getContentSize();
    }, width);
    await page.waitForFunction(([width, height]) => innerWidth === width && innerHeight === height, size);
    const content = await page.locator('.content').boundingBox();
    assert.equal(content.x, 0);
    assert.equal(content.width, size[0]);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  }
  assert.equal(await page.locator('.timeline-node').count(), 13);
  assert.equal(await page.locator('#timeline-links path').count(), 0);
  await page.locator('#canvas-fit').click();
  const first = page.locator('.timeline-node').first();
  await first.locator('.timeline-open').click();
  assert.equal(await page.locator('#prompt').inputValue(), 'Smoke scene 1');
  assert.equal(await page.locator('#width').inputValue(), '1920');
  assert.equal(await page.locator('#duration').inputValue(), '15');
  assert.equal(await page.locator('#duration option[value="15"]').isDisabled(), true);
  const draft = page.locator('.timeline-node[data-job-id="draft"]');
  const editDraft = async () => {
    await page.locator('#canvas-fit').click();
    await draft.locator('.timeline-placeholder').click();
    await page.waitForFunction(() => !document.getElementById('generate').disabled);
  };
  await editDraft();
  await page.locator('#prompt').fill('Keep tree draft');
  await application.evaluate(({ dialog, shell }, directory) => {
    globalThis.smokeNative = { directory, response: 0, canceled: false, prompts: [] };
    dialog.showOpenDialog = async () => ({
      canceled: globalThis.smokeNative.canceled, filePaths: [globalThis.smokeNative.directory]
    });
    dialog.showMessageBox = async (_window, options) => {
      globalThis.smokeNative.prompts.push(options);
      return { response: globalThis.smokeNative.response };
    };
    shell.showItemInFolder = () => {};
  }, temporary);

  const treeRow = directory => page.locator(`#directory-tree [data-path=${JSON.stringify(directory)}]`);
  const openTree = async () => {
    await page.locator('#workspace-browser').click();
    await page.waitForFunction(() => document.getElementById('directory-open').disabled === false);
  };
  const createFolder = async name => {
    await page.locator('#directory-add').click();
    await page.locator('#directory-name').fill(name);
    await page.locator('#directory-create-form button').click();
  };
  await openTree();
  assert.equal(await page.locator('#directory-root-path').textContent(), temporary);
  assert.equal(await treeRow(model).count(), 0, 'model folders must be hidden');
  assert.equal(await treeRow(path.join(workspace.root, 'jobs')).count(), 0, 'internal jobs are not tree workspaces');
  await treeRow(temporary).locator(':scope > .directory-row').click();
  assert.equal(await page.locator('#directory-delete').isDisabled(), true);
  await application.evaluate(() => { globalThis.smokeNative.canceled = true; });
  await page.locator('#directory-root').click();
  await page.waitForFunction(() => !document.getElementById('directory-root').disabled);
  assert.equal(await page.locator('#directory-root-path').textContent(), temporary);
  await application.evaluate(() => { globalThis.smokeNative.canceled = false; });
  await page.locator('#directory-root').click();
  await page.waitForFunction(() => !document.getElementById('directory-root').disabled);
  await treeRow(temporary).locator(':scope > .directory-row').click();
  await createFolder('../unsafe');
  await page.locator('#directory-error').waitFor();
  assert.match(await page.locator('#directory-error').textContent(), /名称/);
  await page.locator('#directory-name').fill('Tree project');
  await page.locator('#directory-create-form button').click();
  const project = path.join(temporary, 'Tree project');
  await treeRow(project).waitFor();
  assert.equal(await treeRow(project).getAttribute('aria-selected'), 'true');
  assert.equal(fs.existsSync(path.join(project, '.mmax-workspace.json')), false);
  await page.locator('#directory-open').click();
  await page.waitForFunction(() => document.getElementById('workspace-name').textContent === 'Tree project');
  assert.equal(await page.locator('.timeline-node').count(), 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(project, '.mmax-workspace.json'))).name, 'Tree project');
  await editDraft();
  assert.equal(await page.locator('#prompt').inputValue(), '');
  await page.locator('#prompt').fill('Other workspace draft');
  await openTree();
  await createFolder('Child');
  const child = path.join(project, 'Child');
  await treeRow(child).waitFor();
  await treeRow(child).press('Enter');
  await page.waitForFunction(() => document.getElementById('workspace-name').textContent === 'Child');
  await openTree();
  await page.locator('#directory-delete').click();
  await page.waitForFunction(() => !document.getElementById('directory-delete').disabled);
  assert.equal(fs.existsSync(child), true, 'cancel must preserve the workspace');
  await application.evaluate(() => { globalThis.smokeNative.response = 1; });
  await page.locator('#directory-delete').click();
  await treeRow(child).waitFor({ state: 'detached' });
  assert.equal(await page.locator('#workspace-name').textContent(), '选择工作区目录');
  assert.equal(fs.existsSync(child), false);
  assert.equal(await page.locator('#generate').isDisabled(), true);
  fs.writeFileSync(path.join(project, 'notes.txt'), 'preserve user content');
  await page.locator('#directory-delete').click();
  await page.locator('#directory-error').waitFor();
  assert.match(await page.locator('#directory-error').textContent(), /非本应用文件/);
  assert.equal(fs.readFileSync(path.join(project, 'notes.txt'), 'utf8'), 'preserve user content');
  fs.unlinkSync(path.join(project, 'notes.txt'));
  await page.locator('#directory-delete').click();
  await treeRow(project).waitFor({ state: 'detached' });
  assert.equal(fs.existsSync(project), false);
  assert.equal(fs.existsSync(workspace.root), true);
  await treeRow(workspace.root).locator(':scope > .directory-row').dblclick();
  await page.waitForFunction(() => document.getElementById('workspace-name').textContent === 'Smoke test');
  await editDraft();
  assert.equal(await page.locator('#prompt').inputValue(), 'Keep tree draft');
  await openTree();
  await page.locator('#directory-tree').press('Escape');
  assert.equal(await page.locator('#workspace-dialog').isVisible(), false);
  assert.equal(await page.locator('#node-editor').isVisible(), true, 'closing the tree must not collapse node editing');
  if (process.env.MMAX_TREE_SCREENSHOT) {
    await openTree();
    await page.screenshot({ path: process.env.MMAX_TREE_SCREENSHOT });
    await page.locator('#directory-close').click();
  }

  await page.locator('#prompt').fill('test');
  await page.locator('#width').fill('1376');
  await page.locator('#generate').click();
  await page.waitForFunction(() => document.getElementById('notice').textContent.includes('1344'));
  await page.locator('#width').fill('640');
  await page.locator('#prompt').fill('🦊'.repeat(7000));
  assert.equal(await page.locator('#prompt-count').textContent(), '7000 / 7000');
  await page.locator('#prompt').fill('x'.repeat(7001));
  await page.locator('#generate').click();
  await page.waitForFunction(() => document.getElementById('notice').textContent.includes('7000'));
  const completed = async prompt => page.waitForFunction(prompt => [...document.querySelectorAll('.timeline-node')].some(node =>
    node.querySelector('.timeline-card-title').textContent === prompt && node.querySelector('.timeline-card').dataset.status === 'completed'), prompt);
  await page.locator('#prompt').fill('Keep my draft');
  await page.locator('#duration').selectOption('14');
  await page.locator('#generate').click();
  await completed('Keep my draft');
  const generated = workspaceApi.loadJobs(workspace).find(job => job.prompt === 'Keep my draft');
  assert.equal(generated.frames, 345);
  assert.equal(generated.duration, 14);
  await page.locator('#export-videos').click();
  await page.waitForFunction(() => document.getElementById('notice').textContent.includes('已导出 1 个视频文件'));
  const exportedDirectory = fs.readdirSync(temporary).find(name => name.startsWith('MMax-export-'));
  const exportedFile = path.join(temporary, exportedDirectory, fs.readdirSync(path.join(temporary, exportedDirectory))[0]);
  assert.deepEqual(fs.readFileSync(exportedFile), fs.readFileSync(workspaceApi.jobFile(workspace, generated.id, 'video')));
  await editDraft();
  await page.locator('#prompt').fill('Stop smoke scene');
  await page.locator('#generate').click();
  const running = page.locator('.timeline-card[data-status="running"]');
  await page.waitForFunction(() => document.querySelector('.is-generating .node-progress-output')?.textContent.includes('latest cancellation progress'));
  assert.equal(await running.locator('.node-progress-output').evaluate(node => node.scrollTop + node.clientHeight >= node.scrollHeight - 1), true);
  await application.evaluate(() => { globalThis.smokeNative.response = 0; });
  await running.locator('.node-cancel').click();
  await page.waitForFunction(() => !document.querySelector('.node-cancel:not(:disabled)')?.disabled);
  assert.equal(workspaceApi.loadJobs(workspace).find(job => job.prompt === 'Stop smoke scene').status, 'running');
  await application.evaluate(() => { globalThis.smokeNative.response = 1; });
  await running.locator('.node-cancel').click();
  await page.locator('.timeline-card[data-status="cancelled"]').waitFor();
  const cancelledJob = workspaceApi.loadJobs(workspace).find(job => job.prompt === 'Stop smoke scene');
  assert.deepEqual(fs.readdirSync(path.join(workspace.root, 'jobs', cancelledJob.id)).sort(), ['generation.log', 'job.json']);
  assert.equal(fs.existsSync(workspaceApi.jobFile(workspace, generated.id, 'video')), true);

  await page.locator('#open-settings').click();
  await page.waitForFunction(() => document.getElementById('model-status')?.classList.contains('ready'));
  await page.locator('#profile').selectOption('standard');
  await page.locator('#steps').fill('12');
  await page.locator('#MINIMAX_H3_MODEL_DIR').fill('custom-models');
  await page.locator('#save').click();
  await page.waitForFunction(() => document.getElementById('save-state')?.textContent === '已保存');
  await page.locator('#doctor').click();
  assert.equal(await page.locator('#save').isDisabled(), true);
  const blocked = await page.evaluate(async () => {
    try { await window.mmax.start('blocked', { width: 640, height: 384, seed: -1 }); return ''; }
    catch (error) { return error.message; }
  });
  assert.match(blocked, /正在运行/);
  await page.locator('#back').click();
  await page.locator('#open-settings').click();
  await page.waitForFunction(() => document.getElementById('operation-status')?.textContent.includes('完成'));
  assert.match(await page.locator('#operation-log').textContent(), /custom-models/);
  await page.locator('#profile').selectOption('hyperflow');
  assert.equal(await page.locator('#steps').inputValue(), '6');
  await page.locator('#discard').click();
  assert.equal(await page.locator('#profile').inputValue(), 'standard');
  await page.locator('#back').click();
  await editDraft();
  await page.locator('#prompt').fill('Standard scene');
  await page.locator('#generate').click();
  await completed('Standard scene');
  const standard = workspaceApi.loadJobs(workspace).find(job => job.prompt === 'Standard scene');
  assert.equal(standard.profile, 'standard');
  assert.equal(standard.steps, 12);
  const inferenceArgs = fs.readFileSync(path.join(workspace.root, 'jobs', standard.id, 'inference-args.txt'), 'utf8').trim().split('\n');
  assert.equal(inferenceArgs[inferenceArgs.indexOf('--steps') + 1], '12');

  await page.locator('#timeline-canvas').click({ button: 'right', position: { x: 20, y: 170 } });
  await page.locator('#canvas-new').click();
  await page.locator('#canvas-add-image').click();
  assert.equal(await page.locator('#node-model').inputValue(), 'image');
  await page.locator('#prompt').fill('Image smoke scene');
  await page.locator('#generate').click();
  await completed('Image smoke scene');
  const imageJob = workspaceApi.loadJobs(workspace).find(job => job.prompt === 'Image smoke scene');
  assert.equal(imageJob.kind, 'image');
  assert.equal(imageJob.format, 'png');
  assert.equal(imageJob.steps, 6);
  const imageNode = page.locator(`.timeline-node[data-job-id="${imageJob.id}"]`);
  await imageNode.locator('img').waitFor({ state: 'visible' });
  await page.waitForFunction(id => document.querySelector(`[data-job-id="${id}"] img`)?.naturalWidth > 0, imageJob.id);
  await imageNode.locator('.timeline-open').click();
  await application.evaluate(() => { globalThis.smokeNative.response = 0; });
  await page.locator('#reset-scene').click();
  await page.waitForFunction(() => !document.getElementById('reset-scene').disabled);
  assert.equal(fs.existsSync(path.join(workspace.root, 'jobs', imageJob.id)), true);
  await application.evaluate(() => { globalThis.smokeNative.response = 1; });
  await page.locator('#reset-scene').click();
  await page.waitForFunction(() => !document.getElementById('generate').disabled);
  assert.equal(await page.locator('#prompt').inputValue(), 'Image smoke scene');
  assert.equal(await page.locator('#node-model').inputValue(), 'image');
  assert.equal(fs.existsSync(path.join(workspace.root, 'jobs', imageJob.id)), false);
  await page.locator('#prompt').fill('Revised image scene');
  await page.locator('#generate').click();
  await completed('Revised image scene');

  await editDraft();
  await page.locator('#prompt').fill('帮我优化森林狐狸的提示词');
  await page.locator('#node-polish').waitFor();
  await page.locator('#node-polish').click();
  const thinking = page.locator('#node-assistant-thinking');
  await page.waitForFunction(() => document.getElementById('node-assistant-thinking')?.open);
  assert.match(await thinking.textContent(), /确定狐狸/);
  writeFrame({ message: { thinking: '\n' + '正在规划画面细节。\n'.repeat(50) + '思考最新内容' }, done: false });
  await page.waitForFunction(() => document.querySelector('#node-assistant-thinking pre')?.textContent.includes('思考最新内容'));
  assert.equal(await thinking.locator('pre').evaluate(node => node.scrollTop + node.clientHeight >= node.scrollHeight - 1), true);
  chatStream.end(JSON.stringify({ message: { content: creativeReply }, done: true }) + '\n');
  await page.locator('#node-assistant-apply').waitFor();
  assert.equal(await thinking.evaluate(node => node.open), false);
  await page.locator('#node-assistant-apply').click();
  assert.equal(await page.locator('#prompt').inputValue(), 'A fox explores a forest after rain.');
  await page.locator('#node-polish').waitFor();
  await page.locator('#node-polish').click();
  await page.waitForFunction(() => document.getElementById('notice')?.textContent.includes('Smoke assistant failure'));
  assert.equal(await page.locator('#prompt').inputValue(), 'A fox explores a forest after rain.');
  assert.match(await page.locator('#node-assistant-status').textContent(), /优化失败/);

  await page.locator('#open-settings').click();
  await page.waitForFunction(() => document.getElementById('profile')?.value === 'standard');
  assert.equal(await page.locator('#steps').inputValue(), '12');
  await page.locator('#assistant-check').click();
  await page.waitForFunction(() => document.getElementById('assistant-status')?.textContent.includes('已就绪'));
  await page.locator('#assistant-endpoint').fill('http://example.com');
  await page.locator('#assistant-save').click();
  assert.match(await page.locator('#notice').textContent(), /本机/);
  await page.locator('#assistant-endpoint').fill(`http://127.0.0.1:${assistantServer.address().port}`);
  await page.locator('#assistant-save').click();
  for (const [button, pattern] of [['build', /build.*--jobs.*2/], ['image-doctor', /doctor.*--profile.*image/]]) {
    await page.locator(`#${button}`).click();
    await page.waitForFunction(() => document.getElementById('operation-status')?.textContent.includes('完成'));
    assert.match(await page.locator('#operation-log').textContent(), pattern);
  }
  await page.locator('#accept-license').check();
  await page.locator('#download-profile').selectOption('image');
  await page.locator('#download').click();
  await page.waitForFunction(() => document.getElementById('operation-status')?.textContent.includes('完成'));
  assert.match(await page.locator('#operation-log').textContent(), /download.*image.*--accept-license/);
  await application.close();
  application = await electron.launch({
    executablePath: binary, args: launchArgs,
    env: { ...process.env, XDG_CONFIG_HOME: config }, timeout: 30000
  });
  const restarted = await application.firstWindow();
  restarted.on('pageerror', error => errors.push(error.message));
  await restarted.waitForFunction(() => document.getElementById('workspace-name')?.textContent === 'Smoke test');
  await restarted.locator('#open-settings').click();
  await restarted.waitForFunction(() => document.getElementById('profile')?.value === 'standard');
  assert.equal(await restarted.locator('#steps').inputValue(), '12');
  assert.equal(await restarted.locator('#MINIMAX_H3_MODEL_DIR').inputValue(), 'custom-models');
  assert.equal(await restarted.locator('#assistant-endpoint').inputValue(), `http://127.0.0.1:${assistantServer.address().port}`);
  assert.deepEqual(errors, [], 'Electron renderer must not throw');
  console.log('Electron smoke passed: canvas-only layout, directory tree create/open/delete/cancel/protection/isolation, generation, cancellation, export, inline AI polish, reset/regenerate and persisted settings.');
} finally {
  try { if (application) await application.close(); }
  finally {
    await new Promise(resolve => assistantServer.close(resolve));
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

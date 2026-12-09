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
const launchArgs = [...(source ? [root] : []), '--force-device-scale-factor=1'];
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
const onlineRequests = [];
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
  if (req.url.startsWith('/v1/')) {
    onlineRequests.push({ route: req.url, body, authorization: req.headers.authorization });
    if (req.url === '/v1/models') res.end(JSON.stringify({ data: [{ id: 'fixture-online' }] }));
    else {
      res.setHeader('Content-Type', 'text/event-stream');
      res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: creativeReply }, finish_reason: null }] })}\n\n` +
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
    }
  }
  else if (req.url === '/api/tags') res.end(JSON.stringify({ models: [{ name: 'qwen3:8b' }] }));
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

  await page.locator('#prompt').fill('');
  const editorBeforeError = await page.locator('#node-editor').boundingBox();
  await page.locator('#generate').click();
  await page.waitForFunction(() => document.getElementById('notice').textContent === '请输入 1 到 7000 个字符的提示词。');
  const notice = page.locator('#notice');
  const errorBounds = await notice.boundingBox();
  assert.ok(errorBounds.width <= 360 && errorBounds.height <= 56, JSON.stringify(errorBounds));
  assert.equal(await notice.evaluate(node => getComputedStyle(node).pointerEvents), 'none');
  assert.deepEqual(await page.locator('#node-editor').boundingBox(), editorBeforeError);
  await notice.waitFor({ state: 'hidden', timeout: 6000 });
  assert.equal(await page.locator('#node-editor').isVisible(), true);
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
  assert.equal(await page.locator('[role="tabpanel"]:visible').count(), 1);
  assert.equal(await page.locator('#settings-group-assistant').isVisible(), true);
  await page.locator('#settings-tab-generation').click();
  await page.locator('#profile').selectOption('standard');
  await page.locator('#steps').fill('12');
  await page.locator('#settings-tab-runtime').click();
  await page.locator('#MINIMAX_H3_MODEL_DIR').fill('custom-models');
  await page.locator('#save').click();
  await page.waitForFunction(() => document.getElementById('save-state')?.textContent === '已保存');
  await page.locator('#settings-tab-maintenance').click();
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
  await page.locator('#settings-tab-generation').click();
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

  await page.evaluate(async ({ from, to }) => {
    const state = await window.mmax.state();
    await window.mmax.saveCanvas(state.workspace.root, {
      ...state.canvas, connections: [{ from, to }, { from: to, to: 'draft' }]
    });
  }, { from: generated.id, to: standard.id });
  await page.reload();
  await page.locator('#timeline-links path').nth(1).waitFor();
  await page.locator('#canvas-fit').click();
  const generatedNode = page.locator(`.timeline-node[data-job-id="${generated.id}"]`);
  assert.equal(await generatedNode.locator('.node-delete svg').count(), 1);
  await application.evaluate(() => { globalThis.smokeNative.response = 0; });
  await generatedNode.locator('.node-delete').click();
  await page.waitForFunction(() => !document.querySelector('.node-delete').disabled);
  assert.equal(fs.existsSync(path.join(workspace.root, 'jobs', generated.id)), true);
  assert.equal(await page.locator('#timeline-links path').count(), 2);
  assert.equal(await page.locator('#node-editor').isVisible(), false, 'delete button must not open the editor or start dragging');
  await application.evaluate(() => { globalThis.smokeNative.response = 1; });
  await generatedNode.locator('.node-delete').click();
  await generatedNode.waitFor({ state: 'detached' });
  assert.equal(fs.existsSync(path.join(workspace.root, 'jobs', generated.id)), false);
  assert.equal(fs.existsSync(workspaceApi.jobFile(workspace, standard.id, 'video')), true);
  assert.deepEqual(workspaceApi.loadCanvas(workspace).connections, [{ from: standard.id, to: 'draft' }]);
  await page.locator('#canvas-fit').click();
  await draft.locator('.timeline-placeholder').click();
  await draft.locator('.node-delete').click();
  await draft.waitFor({ state: 'detached' });
  assert.equal(await page.locator('#node-editor').isVisible(), false);
  assert.equal(await page.locator('#timeline-links path').count(), 0);
  assert.equal(workspaceApi.loadCanvas(workspace).nodes.some(node => node.id === 'draft'), false);
  await page.reload();
  await page.waitForFunction(() => document.getElementById('workspace-name')?.textContent === 'Smoke test');
  assert.equal(await draft.count(), 0, 'deleted default draft must not reappear after reload');
  assert.equal(await generatedNode.count(), 0);
  assert.equal(await page.locator('#timeline-links path').count(), 0);

  await page.locator('#open-settings').click();
  await page.waitForFunction(() => document.getElementById('profile')?.value === 'standard');
  assert.equal(await page.locator('#steps').inputValue(), '12');
  await page.locator('#assistant-check').click();
  await page.waitForFunction(() => document.getElementById('assistant-status')?.textContent.includes('已就绪'));
  await page.locator('#assistant-endpoint').fill('http://example.com');
  await page.locator('#assistant-save').click();
  assert.match(await page.locator('#notice').textContent(), /本机/);
  assert.doesNotMatch(await page.locator('#notice').textContent(), /Error invoking remote method/);
  const settingsNotice = await page.locator('#notice').boundingBox();
  assert.ok(settingsNotice.width <= 360 && settingsNotice.height <= 56);
  assert.equal(await page.locator('#notice').evaluate(node => getComputedStyle(node).position), 'fixed');
  await page.locator('#assistant-endpoint').fill(`http://127.0.0.1:${assistantServer.address().port}`);
  await page.locator('#assistant-save').click();
  await page.waitForFunction(() => !document.getElementById('assistant-save').disabled);

  await application.evaluate((_electron, endpoint) => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (url, init) => {
      const request = new URL(url);
      return originalFetch(request.origin === 'https://studio-online.example.test' ? endpoint + request.pathname : url, init);
    };
  }, `http://127.0.0.1:${assistantServer.address().port}`);
  await page.locator('#assistant-provider').selectOption('custom');
  await page.locator('#assistant-endpoint').fill('https://studio-online.example.test/v1');
  await page.locator('#assistant-model').fill('fixture-online');
  await page.locator('#assistant-key').fill('fixture-not-a-real-key');
  assert.equal(await page.locator('#assistant-key').getAttribute('type'), 'password');
  await page.locator('#assistant-save').click();
  await page.waitForFunction(() => document.getElementById('notice').textContent.includes('确认在线'));
  assert.equal(onlineRequests.length, 0, 'online service must not be contacted before consent');
  await page.locator('#assistant-online-consent').check();
  await page.locator('#assistant-save').click();
  await page.waitForFunction(() => document.getElementById('assistant-key').value === '' &&
    document.getElementById('assistant-key-status').textContent.includes('已有 Key'));
  assert.equal(fs.readFileSync(path.join(profile, 'assistant.json'), 'utf8').includes('fixture-not-a-real-key'), false);
  assert.equal(await page.evaluate(async () => JSON.stringify(await window.mmax.state()).includes('fixture-not-a-real-key')), false);
  await page.locator('#assistant-check').click();
  await page.waitForFunction(() => document.getElementById('assistant-status').textContent.includes('在线模型已就绪'));
  assert.equal(onlineRequests[0].authorization, 'Bearer fixture-not-a-real-key');
  await page.locator('#settings-tab-about').click();
  assert.match(await page.locator('#settings-group-about').textContent(), /已集成官方 @microsoft\/copilot-sdk/);
  await page.locator('#settings-tab-assistant').focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(await page.locator('#settings-tab-generation').getAttribute('aria-selected'), 'true');
  await page.locator('#settings-tab-assistant').click();
  assert.equal(await page.locator('#assistant-model').inputValue(), 'fixture-online', 'category switching must preserve field values');
  if (process.env.MMAX_SETTINGS_SCREENSHOT) await page.screenshot({ path: process.env.MMAX_SETTINGS_SCREENSHOT });
  await page.locator('#back').click();
  await page.locator('#timeline-canvas').click({ button: 'right', position: { x: 20, y: 170 } });
  await page.locator('#canvas-new').click();
  await page.locator('#canvas-add-video').click();
  await page.locator('#prompt').fill('Online fox scene');
  await page.locator('#node-polish').waitFor();
  await page.locator('#node-polish').click();
  await page.locator('#node-assistant-apply').waitFor();
  await page.locator('#node-assistant-apply').click();
  assert.equal(await page.locator('#prompt').inputValue(), 'A fox explores a forest after rain.');
  assert.equal(onlineRequests.at(-1).route, '/v1/chat/completions');
  assert.equal(onlineRequests.at(-1).body.messages.length, 2, 'switching provider must not leak previous provider history');
  assert.equal(onlineRequests.at(-1).body.messages[0].content.includes('Online fox scene'), true);
  await page.locator('#open-settings').click();
  await page.waitForFunction(() => document.getElementById('assistant-model')?.value === 'fixture-online');
  assert.equal(await page.locator('#assistant-key').inputValue(), '');
  await page.locator('#assistant-endpoint').fill('https://other.example.test/v1');
  await page.locator('#assistant-online-consent').check();
  await page.locator('#assistant-save').click();
  await page.waitForFunction(() => document.getElementById('notice').textContent.includes('请输入在线模型 API Key'));
  const nativeCopilot = await application.evaluate(async ({ app }) => {
    const { createRequire } = process.getBuiltinModule('node:module');
    const path = process.getBuiltinModule('node:path');
    const require = createRequire(path.join(app.getAppPath(), 'package.json'));
    const { CopilotClient, RuntimeConnection } = require('@microsoft/copilot-sdk');
    const directory = path.join(app.getPath('userData'), 'copilot-native-fixture');
    const { CopilotAssistant } = require('./src/copilot-assistant');
    const service = new CopilotAssistant(directory, root => new CopilotClient({
      mode: 'empty', runtime: RuntimeConnection.forInProcess({ baseDirectory: root }),
      github: { useLoggedInUser: false }
    }));
    try {
      const client = await service.client();
      const status = await service.status();
      const session = await client.createSession(service.sessionOptions());
      await client.deleteSession(session.sessionId);
      return { authenticated: status.authenticated, version: (await client.getStatus()).version };
    } finally { await service.stop(); }
  });
  assert.equal(nativeCopilot.authenticated, false, 'native test must not use ambient GitHub credentials');
  assert.equal(typeof nativeCopilot.version, 'string', 'the packaged native runtime must start inside Electron');
  await application.evaluate(async ({ app, shell }, reply) => {
    const { createRequire } = process.getBuiltinModule('node:module');
    const path = process.getBuiltinModule('node:path');
    const require = createRequire(path.join(app.getAppPath(), 'package.json'));
    const { CopilotAssistant } = require('./src/copilot-assistant');
    const fixture = globalThis.smokeCopilot = { authenticated: false, sends: [], deleted: [], opened: [] };
    const originalOpen = shell.openExternal;
    shell.openExternal = async url => { fixture.opened.push(url); };
    fixture.restore = () => { shell.openExternal = originalOpen; };
    let sequence = 0;
    const client = {
      getAuthStatus: async () => ({ isAuthenticated: fixture.authenticated, login: 'fixture-copilot' }),
      listModels: async () => [{ id: 'fixture-copilot-model', name: 'Copilot fixture model' }],
      createSession: async options => {
        assertTextOnly(options);
        const sessionId = `copilot-smoke-${++sequence}`;
        let progress;
        return {
          sessionId,
          rpc: { accounts: { login: {
            begin: async () => ({ flowId: 'private-smoke-flow', step: {
              kind: 'device-code', userCode: 'TEST-CODE', verificationUri: 'https://github.com/login/device', expiresIn: 600
            } }),
            advance: async () => {
              fixture.authenticated = true;
              return { kind: 'completed', result: { status: 'completed' } };
            },
            cancel: async () => {}
          } } },
          on: callback => { progress = callback; return () => {}; },
          abort: async () => {},
          sendAndWait: async request => {
            fixture.sends.push({ options, request });
            progress({ type: 'assistant.reasoning_delta', data: { deltaContent: 'Copilot fixture reasoning.' } });
            progress({ type: 'assistant.message_delta', data: { deltaContent: reply } });
            return { data: { content: reply } };
          }
        };
      },
      deleteSession: async id => { fixture.deleted.push(id); }
    };
    function assertTextOnly(options) {
      if (options.tools.availableTools.length || !options.instructions.skipCustomInstructions ||
          options.state.enableCrossSessionStore || options.git.enableHostGitOperations) throw new Error('Copilot isolation failed');
    }
    CopilotAssistant.prototype.client = async () => client;
  }, creativeReply);
  await page.locator('#assistant-provider').selectOption('copilot');
  assert.equal(await page.locator('#assistant-endpoint').isVisible(), false);
  assert.equal(await page.locator('#assistant-key').isVisible(), false);
  assert.equal(await page.locator('#assistant-model').inputValue(), 'auto');
  await page.locator('#assistant-save').click();
  await page.waitForFunction(() => document.getElementById('notice').textContent.includes('确认在线'));
  await page.locator('#copilot-status').click();
  await page.waitForFunction(() => document.getElementById('copilot-account').textContent.includes('尚未登录'));
  await page.locator('#copilot-login').click();
  await page.locator('#copilot-device').waitFor();
  assert.equal(await page.locator('#copilot-code').textContent(), 'TEST-CODE');
  await page.locator('#copilot-open').click();
  await page.waitForFunction(() => !document.getElementById('copilot-open').disabled);
  assert.deepEqual(await application.evaluate(() => globalThis.smokeCopilot.opened), ['https://github.com/login/device']);
  await page.locator('#copilot-cancel').click();
  await page.locator('#copilot-device').waitFor({ state: 'hidden' });
  await page.locator('#copilot-login').click();
  await page.locator('#copilot-device').waitFor();
  await page.locator('#copilot-finish').click();
  await page.waitForFunction(() => document.getElementById('copilot-account').textContent.includes('已登录 GitHub Copilot'));
  await page.locator('#copilot-refresh').click();
  await page.waitForFunction(() => document.querySelectorAll('#copilot-models option').length === 2);
  await page.locator('#assistant-model').fill('fixture-copilot-model');
  await page.locator('#copilot-consent').check();
  await page.locator('#assistant-save').click();
  await page.waitForFunction(() => !document.getElementById('assistant-save').disabled);
  await page.locator('#assistant-check').click();
  await page.waitForFunction(() => document.getElementById('assistant-status').textContent.includes('Copilot模型已就绪'));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(profile, 'assistant.json'), 'utf8')), {
    provider: 'copilot', model: 'fixture-copilot-model'
  });
  await page.locator('#back').click();
  await page.locator('#timeline-canvas').click({ button: 'right', position: { x: 20, y: 170 } });
  await page.locator('#canvas-new').click();
  await page.locator('#canvas-add-video').click();
  await page.locator('#prompt').fill('Copilot fox scene');
  await page.locator('#node-polish').waitFor();
  await page.locator('#node-polish').click();
  await page.locator('#node-assistant-apply').waitFor();
  await page.locator('#node-assistant-apply').click();
  assert.equal(await page.locator('#prompt').inputValue(), 'A fox explores a forest after rain.');
  const copilotRequests = await application.evaluate(() => globalThis.smokeCopilot.sends);
  assert.equal(copilotRequests.length, 1);
  assert.equal(JSON.parse(copilotRequests[0].request.prompt).conversation.length, 1,
    'Copilot must not receive the previous provider history');
  assert.equal(copilotRequests[0].options.systemMessage.content.includes('Copilot fox scene'), true);
  await application.evaluate(() => globalThis.smokeCopilot.restore());
  await page.locator('#open-settings').click();
  await page.waitForFunction(() => document.getElementById('assistant-provider')?.value === 'copilot');
  await page.locator('#assistant-provider').selectOption('ollama');
  await page.locator('#assistant-endpoint').fill(`http://127.0.0.1:${assistantServer.address().port}`);
  await page.locator('#assistant-save').click();
  await page.waitForFunction(() => !document.getElementById('assistant-save').disabled);
  await page.locator('#settings-tab-maintenance').click();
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
  console.log('Electron smoke passed: canvas, directories, generation/export, inline AI polish, online providers, Copilot device login/models/inference isolation, real native SDK startup/cleanup and persisted settings.');
} finally {
  try { if (application) await application.close(); }
  finally {
    await new Promise(resolve => assistantServer.close(resolve));
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

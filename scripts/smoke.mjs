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
const binary = process.env.MMAX_SMOKE_BINARY || path.join(root, `dist/mmax-video-studio-${version}-linux-x64/mmax-video-studio`);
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
for (let index = 0; index < 6; index++) {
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
    executablePath: binary, args: ['--disable-gpu', '--force-device-scale-factor=1'],
    env: { ...process.env, XDG_CONFIG_HOME: config }, timeout: 30000
  });
  const page = await application.firstWindow();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.waitForFunction(() => document.getElementById('workspace-name')?.textContent === 'Smoke test');
  assert.equal(await page.title(), 'MMax Video Studio');
  assert.equal(await page.locator('.header-actions button').last().getAttribute('id'), 'toggle-chat');
  const expandedIcon = await page.locator('#chat-toggle-direction').getAttribute('d');
  const sizeWindow = async (width, height) => {
    const size = await application.evaluate(({ BrowserWindow }, [width, height]) => {
      const window = BrowserWindow.getAllWindows()[0];
      window.setSize(width, height);
      return window.getContentSize();
    }, [width, height]);
    await page.waitForFunction(([width, height]) => innerWidth === width && innerHeight === height, size);
  };
  for (const width of [900, 1260]) {
    await sizeWindow(width, 850);
    const left = await page.locator('.workspace-sidebar').boundingBox();
    const center = await page.locator('.content').boundingBox();
    const right = await page.locator('#chat-panel').boundingBox();
    assert.ok(left.x + left.width <= center.x + 1 && center.x + center.width <= right.x + 1);
    assert.ok(right.width >= 290 && right.y === left.y);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.locator('#toggle-chat').click();
    assert.equal(await page.locator('#chat-panel').isVisible(), false);
    assert.notEqual(await page.locator('#chat-toggle-direction').getAttribute('d'), expandedIcon);
    const expanded = await page.locator('.content').boundingBox();
    assert.ok(Math.abs(expanded.width - center.width - right.width) < 1);
    assert.ok(Math.abs(expanded.x + expanded.width - width) < 1);
    await page.locator('#toggle-chat').click();
    assert.equal(await page.locator('#chat-toggle-direction').getAttribute('d'), expandedIcon);
    const area = page.locator('.content');
    await page.waitForFunction(() => document.querySelector('.content').id);
    const thumb = page.locator(`.overlay-scrollbar[data-scroll-area="${await area.getAttribute('id')}"][data-axis="vertical"]`);
    assert.equal(await area.evaluate(node => node.offsetWidth - node.clientWidth), 0);
    const clientWidth = await area.evaluate(node => node.clientWidth);
    await page.mouse.move(center.x + 5, center.y + 5);
    await page.waitForFunction(id => {
      const thumb = document.querySelector(`.overlay-scrollbar[data-scroll-area="${id}"][data-axis="vertical"]`);
      return !thumb.hidden && getComputedStyle(thumb).opacity === '1';
    }, await area.getAttribute('id'));
    assert.equal(await thumb.evaluate(node => getComputedStyle(node).transitionDuration), '0s');
    const grip = await thumb.boundingBox();
    await page.mouse.move(grip.x + 3, grip.y + grip.height / 2);
    await page.mouse.down();
    await page.mouse.move(grip.x + 3, grip.y + grip.height / 2 + 60, { steps: 5 });
    await page.mouse.up();
    assert.ok(await area.evaluate(node => node.scrollTop > 0));
    assert.equal(await area.evaluate(node => node.clientWidth), clientWidth);
    await area.evaluate(node => { node.scrollTop = 0; });
    await page.mouse.move(10, 10);
    await page.waitForFunction(id => {
      const opacity = Number(getComputedStyle(document.querySelector(`.overlay-scrollbar[data-scroll-area="${id}"][data-axis="vertical"]`)).opacity);
      return opacity > 0 && opacity < 1;
    }, await area.getAttribute('id'));
    await page.waitForFunction(id => getComputedStyle(document.querySelector(`.overlay-scrollbar[data-scroll-area="${id}"][data-axis="vertical"]`)).opacity === '0', await area.getAttribute('id'));
    await sizeWindow(width, 680);
    await page.locator('#history').hover();
    const sidebarThumb = page.locator('.overlay-scrollbar[data-scroll-area="history"][data-axis="vertical"]');
    await page.waitForFunction(() => {
      const thumb = document.querySelector('.overlay-scrollbar[data-scroll-area="history"][data-axis="vertical"]');
      return !thumb.hidden && getComputedStyle(thumb).opacity === '1';
    });
    const sidebarGrip = await sidebarThumb.boundingBox();
    const sidebarBox = await page.locator('.workspace-sidebar').boundingBox();
    for (const card of await page.locator('.history-item').all()) {
      const box = await card.boundingBox();
      assert.ok(sidebarGrip.x >= box.x + box.width + 2, 'sidebar scrollbar must not overlap scene cards');
    }
    assert.ok(sidebarGrip.x + sidebarGrip.width <= sidebarBox.x + sidebarBox.width - 2);
    const cardWidth = (await page.locator('.history-item').first().boundingBox()).width;
    await page.mouse.move(sidebarGrip.x + 3, sidebarGrip.y + sidebarGrip.height / 2);
    await page.mouse.down();
    await page.mouse.move(sidebarGrip.x + 3, sidebarGrip.y + sidebarGrip.height / 2 + 40, { steps: 5 });
    await page.mouse.up();
    assert.ok(await page.locator('#history').evaluate(node => node.scrollTop > 0));
    assert.equal((await page.locator('.history-item').first().boundingBox()).width, cardWidth);
    await page.locator('#history').evaluate(node => { node.scrollTop = 0; });
    await sizeWindow(width, 850);
  }
  assert.equal(await page.locator('#collapse-chat, #expand-chat, #chat-form button').count(), 0);
  await page.locator('#toggle-view').click();
  assert.equal(await page.locator('.timeline-node').count(), 6);
  assert.equal(await page.locator('#timeline-links path').count(), 5);
  const positions = await page.locator('.timeline-node').evaluateAll(nodes => nodes.map(node => new DOMMatrix(node.style.transform).f));
  assert.ok(new Set(positions).size > 1, 'canvas layout must be two-dimensional');
  const scale = () => page.locator('#timeline-world').evaluate(node => new DOMMatrix(getComputedStyle(node).transform).a);
  const before = await scale();
  await page.locator('#canvas-zoom-in').click();
  assert.ok(await scale() > before);
  await page.locator('#canvas-reset').click();
  assert.equal(await scale(), 1);
  await page.locator('#canvas-fit').click();
  const viewport = await page.locator('#timeline-canvas').boundingBox();
  for (const node of await page.locator('.timeline-node').all()) {
    const rect = await node.boundingBox();
    assert.ok(rect.x >= viewport.x && rect.y >= viewport.y && rect.x + rect.width <= viewport.x + viewport.width + 1 && rect.y + rect.height <= viewport.y + viewport.height + 1);
  }
  const handle = await page.locator('.canvas-drag').first().boundingBox();
  const first = page.locator('.timeline-node').first();
  const original = await first.getAttribute('style');
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle.x + 70, handle.y + 40, { steps: 5 });
  await page.mouse.up();
  assert.notEqual(await first.getAttribute('style'), original);
  await page.locator('#canvas-fit').click();
  await page.locator('.timeline-open').first().click();
  assert.equal(await page.locator('#prompt').inputValue(), 'Smoke scene 1');
  assert.equal(await page.locator('#width').inputValue(), '1920');
  assert.equal(await page.locator('#duration').inputValue(), '15');
  assert.equal(await page.locator('#width').getAttribute('max'), '1344');
  assert.equal(await page.locator('#duration option[value="15"]').isDisabled(), true);
  await page.locator('#new-scene').click();
  assert.equal(await page.locator('#kind-video').isChecked(), true);
  assert.equal(await page.locator('select#kind').count(), 0);
  await page.locator('#prompt').fill('test');
  await page.locator('#width').fill('1376');
  await page.locator('#generate').click();
  assert.match(await page.locator('#notice').textContent(), /1344/);
  await page.locator('#width').fill('640');
  await page.locator('#prompt').fill('🦊'.repeat(7000));
  assert.equal(await page.locator('#prompt-count').textContent(), '7000 / 7000');
  assert.equal((await page.locator('#prompt').inputValue()).length, 14000);
  await page.locator('#prompt').fill('x'.repeat(7001));
  assert.equal(await page.locator('#prompt-count').textContent(), '7001 / 7000');
  await page.locator('#generate').click();
  assert.match(await page.locator('#notice').textContent(), /7000/);
  await page.locator('#prompt').fill('Keep my draft');
  await page.locator('#toggle-view').click();
  await page.locator('#toggle-view').click();
  assert.equal(await page.locator('#prompt').inputValue(), 'Keep my draft');
  await page.locator('#duration').selectOption('14');
  await page.locator('#generate').click();
  await page.waitForFunction(() => document.getElementById('scene-status')?.textContent.includes('已完成'));
  const generated = workspaceApi.loadJobs(workspace).find(job => job.prompt === 'Keep my draft');
  assert.equal(generated.duration, 14);
  assert.equal(generated.frames, 345);
  assert.equal(generated.status, 'completed');
  await page.locator('#new-scene').click();
  await page.locator('#prompt').fill('Stop smoke scene');
  await page.locator('#generate').click();
  await page.waitForFunction(() => document.getElementById('progress-latest')?.textContent.includes('latest cancellation progress'));
  assert.equal(await page.locator('#progress-latest').evaluate(node => node.scrollTop + node.clientHeight >= node.scrollHeight - 1), true);
  const stopButton = await page.locator('#cancel-generation').boundingBox();
  const progressCard = await page.locator('#generation-progress').boundingBox();
  assert.equal(stopButton.width, stopButton.height);
  assert.equal(await page.locator('#cancel-generation').evaluate(node => getComputedStyle(node).borderRadius), '50%');
  assert.ok(stopButton.x > progressCard.x + progressCard.width / 2 && stopButton.y > progressCard.y + progressCard.height / 2);
  await application.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 0 }); });
  await page.locator('#cancel-generation').click();
  await page.waitForFunction(() => !document.getElementById('cancel-generation').disabled);
  const cancelledJob = workspaceApi.loadJobs(workspace).find(job => job.prompt === 'Stop smoke scene');
  assert.equal(cancelledJob.status, 'running');
  await application.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1 }); });
  await page.locator('#cancel-generation').click();
  await page.waitForFunction(() => document.getElementById('scene-status')?.textContent.includes('已终止'));
  assert.equal(await page.locator('#generation-progress').isVisible(), false);
  assert.deepEqual(fs.readdirSync(path.join(workspace.root, 'jobs', cancelledJob.id)).sort(), ['generation.log', 'job.json']);
  assert.equal(fs.existsSync(workspaceApi.jobFile(workspace, generated.id, 'video')), true);
  await page.locator('#new-scene').click();
  await page.locator('#prompt').fill('After stop smoke scene');
  await page.locator('#generate').click();
  await page.waitForFunction(() => document.getElementById('scene-status')?.textContent.includes('已完成'));
  await page.locator('#open-settings').click();
  await page.waitForFunction(() => document.getElementById('model-status')?.classList.contains('ready'));
  assert.match(await page.locator('#model-status').textContent(), /\/configured\/hyperflow\.gguf/);
  await page.locator('#profile').selectOption('standard');
  assert.equal(await page.locator('#steps').inputValue(), '20');
  assert.equal(await page.locator('#steps').isDisabled(), false);
  await page.locator('#steps').fill('12');
  await page.locator('#MINIMAX_H3_MODEL_DIR').fill('custom-models');
  assert.equal(await page.locator('#doctor').isDisabled(), true);
  await page.locator('#save').click();
  await page.waitForFunction(() => document.getElementById('save-state')?.textContent === '已保存');
  assert.equal(JSON.parse(fs.readFileSync(path.join(profile, 'model-root.json'), 'utf8')).options.steps, 12);
  await page.locator('#doctor').click();
  assert.equal(await page.locator('#save').isDisabled(), true);
  assert.equal(await page.locator('#choose-model').isDisabled(), true);
  const blocked = await page.evaluate(async () => {
    try { await window.mmax.start('blocked', { width: 640, height: 384, seed: -1 }); return ''; }
    catch (error) { return error.message; }
  });
  assert.match(blocked, /正在运行/);
  await page.locator('#back').click();
  await page.locator('#open-settings').click();
  await page.waitForFunction(() => document.getElementById('operation-status')?.textContent.includes('完成'));
  assert.match(await page.locator('#operation-log').textContent(), /custom-models/);
  assert.equal(await page.locator('#download').isDisabled(), true);
  await page.locator('#profile').selectOption('hyperflow');
  assert.equal(await page.locator('#steps').inputValue(), '6');
  assert.equal(await page.locator('#steps').isDisabled(), true);
  await page.locator('#discard').click();
  assert.equal(await page.locator('#profile').inputValue(), 'standard');
  await page.locator('#back').click();
  await page.waitForSelector('#toggle-view');
  assert.match(await page.locator('#deployment-summary').textContent(), /standard.*12/);
  await page.locator('#new-scene').click();
  await page.locator('#prompt').fill('Standard scene');
  await page.locator('#generate').click();
  await page.waitForFunction(() => document.getElementById('scene-status')?.textContent.includes('已完成'));
  const standard = workspaceApi.loadJobs(workspace).find(job => job.prompt === 'Standard scene');
  assert.equal(standard.profile, 'standard');
  assert.equal(standard.steps, 12);
  const inferenceArgs = fs.readFileSync(path.join(workspace.root, 'jobs', standard.id, 'inference-args.txt'), 'utf8').trim().split('\n');
  assert.equal(inferenceArgs[inferenceArgs.indexOf('--profile') + 1], 'standard');
  assert.equal(inferenceArgs[inferenceArgs.indexOf('--steps') + 1], '12');
  await page.locator('#new-scene').click();
  await page.locator('#kind-image').check();
  assert.equal(await page.locator('.output-settings').isVisible(), false);
  assert.equal(await page.locator('#width').inputValue(), '1024');
  await page.locator('#prompt').fill('Image smoke scene');
  await page.locator('#generate').click();
  await page.waitForFunction(() => document.getElementById('image-preview')?.naturalWidth > 0);
  assert.equal(await page.locator('#preview').isVisible(), false);
  const imageJob = workspaceApi.loadJobs(workspace).find(job => job.prompt === 'Image smoke scene');
  assert.equal(imageJob.kind, 'image');
  assert.equal(imageJob.steps, 6);
  assert.equal(imageJob.format, 'png');
  await page.locator('#toggle-view').click();
  const imageNode = page.locator('.timeline-node').filter({ hasText: 'Image smoke scene' });
  await imageNode.locator('img').waitFor({ state: 'visible' });
  assert.equal(await imageNode.locator('video').isVisible(), false);
  await page.locator('#toggle-view').click();
  await page.locator('#chat-input').fill('帮我设计森林狐狸的分镜');
  await page.locator('#chat-input').press('Shift+Enter');
  assert.equal(await page.locator('#chat-input').inputValue(), '帮我设计森林狐狸的分镜\n');
  for (const options of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }]) {
    await page.locator('#chat-input').dispatchEvent('keydown', { key: 'Enter', ...options });
    assert.equal(await page.locator('#chat-input').isEnabled(), true);
  }
  assert.equal(chatCount, 0);
  await page.locator('#chat-input').fill('帮我设计森林狐狸的分镜');
  await page.locator('#chat-input').press('Enter');
  const thinking = page.locator('#chat-stream details');
  await page.waitForFunction(() => document.querySelector('#chat-stream details')?.open);
  assert.match(await thinking.textContent(), /确定狐狸/);
  writeFrame({ message: { thinking: '\n' + '正在规划画面细节。\n'.repeat(50) + '思考最新内容' }, done: false });
  await page.waitForFunction(() => document.querySelector('#chat-stream pre')?.textContent.includes('思考最新内容'));
  assert.equal(await thinking.locator('pre').evaluate(node => node.scrollTop > 0 && node.scrollTop + node.clientHeight >= node.scrollHeight - 1), true);
  await thinking.locator('pre').evaluate(node => { node.scrollTop = 0; });
  await page.locator('#chat-history').evaluate(node => { node.scrollTop = 0; });
  writeFrame({ message: { thinking: '\n继续显示最新思考内容' }, done: false });
  await page.waitForFunction(() => document.querySelector('#chat-stream pre')?.textContent.includes('继续显示最新'));
  assert.equal(await thinking.locator('pre').evaluate(node => node.scrollTop + node.clientHeight >= node.scrollHeight - 1), true);
  assert.equal(await page.locator('#chat-history').evaluate(node => node.scrollTop + node.clientHeight >= node.scrollHeight - 1), true);
  await thinking.locator('summary').click();
  writeFrame({ message: { thinking: '继续规划三个镜头。' }, done: false });
  await page.waitForFunction(() => document.querySelector('#chat-stream pre')?.textContent.includes('三个镜头'));
  assert.equal(await thinking.evaluate(node => node.open), false);
  const centerWidth = (await page.locator('.content').boundingBox()).width;
  await page.locator('#toggle-chat').click();
  assert.equal(await page.locator('#chat-panel').isVisible(), false);
  assert.ok((await page.locator('.content').boundingBox()).width > centerWidth + 250);
  writeFrame({ message: { thinking: '折叠面板时也继续接收思考内容。' }, done: false });
  await page.waitForFunction(() => document.querySelector('#chat-stream pre')?.textContent.includes('折叠面板'));
  await page.locator('#toggle-chat').click();
  assert.equal(await page.locator('#chat-input').inputValue(), '帮我设计森林狐狸的分镜');
  assert.equal(await thinking.evaluate(node => node.open), false);
  await thinking.locator('summary').click();
  writeFrame({ message: { content: creativeReply.slice(0, 40) }, done: false });
  await page.waitForFunction(() => document.querySelector('#chat-stream')?.dataset.phase === 'answering');
  assert.equal(await thinking.evaluate(node => node.open), false);
  assert.equal(await page.locator('.use-prompt').count(), 0);
  chatStream.end(JSON.stringify({ message: { content: creativeReply.slice(40) }, done: true }) + '\n');
  await page.locator('.use-prompt').first().waitFor();
  assert.match(await page.locator('#chat-history').textContent(), /森林狐狸.*分镜建议/s);
  const completedThinking = page.locator('#chat-history > .assistant .thinking-process');
  assert.equal(await completedThinking.evaluate(node => node.open), false);
  await completedThinking.locator('summary').click();
  assert.match(await completedThinking.locator('pre').textContent(), /确定狐狸.*三个镜头.*折叠面板/s);
  await completedThinking.locator('summary').click();
  await page.locator('.use-prompt').first().click();
  assert.equal(await page.locator('#prompt').inputValue(), 'A fox explores a forest after rain.');
  assert.equal(await page.locator('#kind-image').isChecked(), true);
  assert.equal(fs.existsSync(workspaceApi.jobFile(workspace, imageJob.id, 'video')), true);
  await page.locator('#chat-input').fill('失败后保留这条消息');
  await page.locator('#chat-input').press('Enter');
  await page.waitForFunction(() => document.getElementById('notice')?.textContent.includes('Smoke assistant failure'));
  assert.equal(await page.locator('#chat-input').inputValue(), '失败后保留这条消息');
  assert.equal(await page.locator('#chat-history > .chat-message').count(), 2);
  assert.match(await page.locator('#chat-stream .stream-error').textContent(), /Smoke assistant failure/);
  assert.equal(await page.locator('#chat-input').isEnabled(), true);
  await page.locator('.history-item').filter({ hasText: 'Image smoke scene' }).click();
  await application.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 0 }); });
  await page.locator('#reset-scene').click();
  assert.equal(await page.locator('#image-preview').isVisible(), true);
  assert.equal(fs.existsSync(workspaceApi.jobFile(workspace, imageJob.id, 'video')), true);
  await application.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1 }); });
  await page.locator('#reset-scene').click();
  assert.equal(await page.locator('#prompt').inputValue(), 'Image smoke scene');
  assert.equal(await page.locator('#kind-image').isChecked(), true);
  assert.equal(await page.locator('#generate').isEnabled(), true);
  assert.equal(await page.locator('#image-preview').isVisible(), false);
  assert.equal(fs.existsSync(path.join(workspace.root, 'jobs', imageJob.id)), false);
  assert.equal(fs.existsSync(workspaceApi.jobFile(workspace, standard.id, 'video')), true);
  await page.locator('#prompt').fill('Revised image scene');
  await page.locator('#generate').click();
  await page.waitForFunction(() => document.getElementById('image-preview')?.naturalWidth > 0);
  assert.equal(workspaceApi.loadJobs(workspace).find(job => job.prompt === 'Revised image scene').status, 'completed');
  await page.locator('#new-scene').click();
  assert.equal(await page.locator('#kind-video').isChecked(), true);
  await page.locator('#prompt').fill('clear this draft');
  await page.locator('#clear-prompt').click();
  assert.equal(await page.locator('#prompt').inputValue(), '');
  await page.locator('#open-settings').click();
  await page.waitForFunction(() => document.getElementById('profile')?.value === 'standard');
  assert.equal(await page.locator('#steps').inputValue(), '12');
  assert.equal(await page.locator('#MINIMAX_H3_MODEL_DIR').inputValue(), 'custom-models');
  await page.locator('#assistant-check').click();
  await page.waitForFunction(() => document.getElementById('assistant-status')?.textContent.includes('已就绪'));
  await page.locator('#assistant-endpoint').fill('http://example.com');
  await page.locator('#assistant-save').click();
  assert.match(await page.locator('#notice').textContent(), /本机/);
  await page.locator('#assistant-endpoint').fill(`http://127.0.0.1:${assistantServer.address().port}`);
  await page.locator('#assistant-save').click();
  await application.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1 }); });
  await page.locator('#build').click();
  await page.waitForFunction(() => document.getElementById('operation-status')?.textContent.includes('完成'));
  assert.match(await page.locator('#operation-log').textContent(), /build.*--jobs.*2/);
  await page.locator('#accept-license').check();
  await page.locator('#download-profile').selectOption('all');
  await page.locator('#download').click();
  await page.waitForFunction(() => document.getElementById('operation-status')?.textContent.includes('完成'));
  assert.match(await page.locator('#operation-log').textContent(), /download.*all.*--accept-license/);
  await page.locator('#image-doctor').click();
  await page.waitForFunction(() => document.getElementById('operation-status')?.textContent.includes('完成'));
  assert.match(await page.locator('#operation-log').textContent(), /doctor.*--profile.*image/);
  await page.locator('#download-profile').selectOption('image');
  await page.locator('#download').click();
  await page.waitForFunction(() => document.getElementById('operation-status')?.textContent.includes('完成'));
  assert.match(await page.locator('#operation-log').textContent(), /download.*image.*--accept-license/);
  await application.close();
  application = await electron.launch({
    executablePath: binary, args: ['--disable-gpu', '--force-device-scale-factor=1'],
    env: { ...process.env, XDG_CONFIG_HOME: config }, timeout: 30000
  });
  const restarted = await application.firstWindow();
  restarted.on('pageerror', error => errors.push(error.message));
  await restarted.locator('#open-settings').click();
  await restarted.waitForFunction(() => document.getElementById('profile')?.value === 'standard');
  assert.equal(await restarted.locator('#steps').inputValue(), '12');
  assert.equal(await restarted.locator('#MINIMAX_H3_MODEL_DIR').inputValue(), 'custom-models');
  assert.equal(await restarted.locator('#assistant-endpoint').inputValue(), `http://127.0.0.1:${assistantServer.address().port}`);
  assert.deepEqual(errors, [], 'packaged renderer must not throw');
  console.log('Packaged Electron smoke test passed: generation, canvas, local chat, radios, reset/regenerate and persisted settings.');
} finally {
  try { if (application) await application.close(); }
  finally {
    await new Promise(resolve => assistantServer.close(resolve));
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

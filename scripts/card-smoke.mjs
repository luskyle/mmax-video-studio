import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { _electron as electron } from 'playwright-core';

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('../', import.meta.url));
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'mmax-card-smoke-'));
let application;
try {
  application = await electron.launch({
    executablePath: require('electron'), args: [root],
    env: { ...process.env, XDG_CONFIG_HOME: temporary }, timeout: 30000
  });
  const page = await application.firstWindow();
  if (process.platform === 'linux') {
    const gpu = await application.evaluate(({ app }) => app.getGPUFeatureStatus());
    assert.match(gpu.gpu_compositing, /^disabled/, 'Linux must use the production software-rendering path');
  }
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const draft = page.locator('.timeline-node[data-job-id="draft"]');
  await draft.waitFor();
  assert.equal(await page.locator('.workspace-sidebar').isVisible(), false);
  assert.equal(await page.locator('#chat-panel').isVisible(), false);
  assert.equal(await page.locator('#workspace-browser').isVisible(), true);
  assert.equal(await page.locator('#new-workspace, #open-workspace, #new-scene, #toggle-view, .timeline-heading').count(), 0);
  assert.equal(await page.locator('#node-editor').isVisible(), false);
  await draft.locator('.timeline-placeholder').click();
  assert.equal(await page.locator('#node-editor-layer #node-editor').isVisible(), true);
  assert.equal(await page.locator('#generate').isDisabled(), true);
  assert.equal(await page.locator('#node-workspace-hint').isVisible(), true);
  assert.equal(await page.locator('#node-polish').isVisible(), true);
  assert.equal(await page.locator('#node-polish').isDisabled(), true);

  // Keep this desktop interaction test independent of a GPU, deployment and Ollama.
  await application.evaluate(({ ipcMain, BrowserWindow }) => {
    const state = {
      workspace: { root: '/card-smoke/workspace', name: '节点创作测试',
        settings: { width: 640, height: 384, seed: -1, duration: 5, format: 'webm', audio: true } },
      jobs: [], canvas: { nodes: [], connections: [] }, active: false, generation: { id: null },
      assistant: { options: { model: 'qwen3:8b' }, messages: [], pending: null }
    };
    const fixture = { state, starts: [], requests: [], resolveAssistant: null };
    globalThis.cardSmoke = fixture;
    for (const name of ['state', 'assistant:chat', 'generation:start', 'generation:cancel', 'canvas:save']) ipcMain.removeHandler(name);
    ipcMain.handle('state', () => state);
    ipcMain.handle('canvas:save', (_event, root, canvas) => {
      if (root !== state.workspace.root) throw new Error('工作区不匹配');
      state.canvas = canvas;
      return canvas;
    });
    ipcMain.handle('assistant:chat', async (_event, input) => {
      fixture.requests.push(input);
      state.active = true;
      state.assistant.pending = { text: input.text, phase: 'thinking', thinking: '补充光线与镜头。' };
      BrowserWindow.getAllWindows()[0].webContents.send('assistant:event', {
        type: 'started', root: state.workspace.root, pending: state.assistant.pending
      });
      return await new Promise((resolve, reject) => {
        fixture.resolveAssistant = (fail = false) => {
          state.active = false;
          state.assistant.pending = null;
          if (fail) reject(new Error('测试助手连接失败'));
          else resolve({ message: '已优化镜头和光线，请确认后应用。', prompt: '0–5秒：狐狸走进森林，镜头低位跟随。\n5–10秒：阳光穿过树梢，镜头缓缓推近。', shots: [] });
        };
      });
    });
    ipcMain.handle('generation:start', (_event, prompt, settings, sourceId) => {
      fixture.starts.push({ prompt, settings });
      const job = {
        ...settings, id: `job-${fixture.starts.length}`, prompt, status: 'running',
        stage: 'sampling', samplingStep: 2, steps: 6, phase: '正在采样',
        createdAt: new Date().toISOString(), latestOutput: 'Sampling 2 / 6'
      };
      state.jobs.unshift(job);
      state.active = true;
      state.generation.id = job.id;
      state.canvas.nodes = state.canvas.nodes.map(node => node.id === sourceId ? { id: job.id, x: node.x, y: node.y } : node);
      state.canvas.connections = state.canvas.connections.map(edge => ({
        from: edge.from === sourceId ? job.id : edge.from, to: edge.to === sourceId ? job.id : edge.to
      }));
      return { ...state, startedId: job.id };
    });
    ipcMain.handle('generation:cancel', (_event, id) => {
      const job = state.jobs.find(item => item.id === id);
      job.status = 'cancelled';
      state.active = false;
      state.generation.id = null;
      return state;
    });
  });
  await page.reload();
  await page.waitForFunction(() => document.getElementById('workspace-name').textContent === '节点创作测试');
  const originalCard = await draft.locator('.timeline-card').boundingBox();
  const originalScale = await page.locator('#canvas-reset').textContent();
  await draft.locator('.timeline-placeholder').click();
  const model = page.locator('#node-model');
  assert.deepEqual(await model.locator('option').evaluateAll(options => options.map(option => option.value)), ['video']);
  assert.equal(await page.locator('#format').inputValue(), 'mp4');
  const editor = page.locator('#node-editor');
  const beforeZoom = await editor.boundingBox();
  const scaleBeforeZoom = await page.locator('#canvas-reset').textContent();
  const promptFont = await page.locator('#prompt').evaluate(node => getComputedStyle(node).fontSize);
  await page.locator('#canvas-zoom-out').click();
  const afterZoom = await editor.boundingBox();
  assert.notEqual(await page.locator('#canvas-reset').textContent(), scaleBeforeZoom);
  assert.ok(Math.abs(beforeZoom.width - afterZoom.width) < 0.1);
  assert.ok(Math.abs(beforeZoom.height - afterZoom.height) < 0.1);
  assert.equal(await page.locator('#prompt').evaluate(node => getComputedStyle(node).fontSize), promptFont);
  const beforeDrag = await editor.boundingBox();
  const cardBeforeDrag = await draft.locator('.timeline-card').boundingBox();
  const handle = await draft.locator('.canvas-drag').boundingBox();
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle.x + handle.width / 2 + 40, handle.y + handle.height / 2 + 25, { steps: 5 });
  await page.mouse.up();
  const afterDrag = await editor.boundingBox();
  const cardAfterDrag = await draft.locator('.timeline-card').boundingBox();
  assert.ok(Math.abs(afterDrag.x - beforeDrag.x - 40) < 1, JSON.stringify({ beforeDrag, afterDrag, cardBeforeDrag, cardAfterDrag }));
  assert.ok(Math.abs(afterDrag.y - beforeDrag.y - 25) < 1);
  assert.ok(Math.abs(cardAfterDrag.x - cardBeforeDrag.x - 40) < 1);
  const title = await draft.locator('.timeline-card-title').boundingBox();
  await page.mouse.move(title.x + title.width / 2, title.y + title.height / 2);
  await page.mouse.down();
  await page.mouse.move(title.x + title.width / 2 - 30, title.y + title.height / 2 - 15, { steps: 5 });
  await page.mouse.up();
  const afterHeaderDrag = await editor.boundingBox();
  assert.ok(Math.abs(afterHeaderDrag.x - afterDrag.x + 30) < 1, 'dragging the header must not reopen or recenter the editor');
  assert.ok(Math.abs(afterHeaderDrag.y - afterDrag.y + 15) < 1);
  await page.locator('#timeline-canvas').click({ position: { x: 20, y: 170 } });
  assert.equal(await editor.isVisible(), false);
  assert.equal(await page.locator('#canvas-reset').textContent(), originalScale);
  assert.ok(Math.abs((await draft.locator('.timeline-card').boundingBox()).width - originalCard.width) < 0.1);
  assert.equal(await page.locator('#timeline-canvas').evaluate(node => getComputedStyle(node).boxShadow), 'none');
  await draft.locator('.timeline-placeholder').click();
  assert.equal(await editor.isVisible(), true);
  assert.equal(await draft.locator('.timeline-card').evaluate(node => getComputedStyle(node).borderColor), 'rgb(133, 133, 133)');
  assert.doesNotMatch(await draft.locator('.timeline-placeholder').evaluate(node => getComputedStyle(node).outlineColor), /182, 168, 255/);

  await page.locator('#prompt').fill('狐狸走进雨后的森林');
  await page.locator('#preset').selectOption('960x544');
  assert.equal(await page.locator('#width').inputValue(), '960');
  assert.equal(await page.locator('#height').inputValue(), '544');
  await page.locator('#duration').selectOption('10');
  await page.locator('#format').selectOption('mp4');
  await page.locator('#audio').selectOption('off');
  const transform = await page.locator('#timeline-world').getAttribute('style');
  await page.locator('#prompt').click();
  await page.keyboard.type('，柔和的光线');
  await page.mouse.wheel(0, 100);
  assert.equal(await page.locator('#timeline-world').getAttribute('style'), transform);
  assert.equal(await page.locator('#prompt').evaluate(node => node === document.activeElement), true);

  await draft.locator('.node-info').hover();
  const tooltip = draft.locator('[role="tooltip"]');
  assert.equal(await tooltip.isVisible(), true);
  assert.match(await tooltip.textContent(), /MiniMax H3/);
  assert.match(await tooltip.textContent(), /狐狸走进雨后的森林/);
  assert.doesNotMatch(await tooltip.textContent(), /MiniMax H3 Image/);
  await page.locator('#prompt').click();
  await page.locator('#prompt').dispatchEvent('compositionstart');
  await page.locator('#prompt').fill('中文输入法正在组词');
  assert.equal(await page.locator('#node-polish').isVisible(), true, 'polishing remains visible during IME composition');
  assert.equal(await page.locator('#node-polish').isDisabled(), true, 'unfinished IME composition must not be sent');
  await page.locator('#prompt').dispatchEvent('compositionend');
  assert.equal(await page.locator('#node-polish').isEnabled(), true);
  await page.locator('#prompt').fill('');
  assert.equal(await page.locator('#node-polish').isVisible(), true);
  assert.equal(await page.locator('#node-polish').isDisabled(), true);
  await page.locator('#prompt').fill('狐狸走进雨后的森林，柔和的光线');
  assert.equal(await page.locator('#node-polish').isEnabled(), true, 'polishing is available immediately after typing');
  await page.locator('#node-polish').click();
  await page.waitForFunction(() => document.getElementById('node-assistant-status').textContent.includes('正在思考'));
  const polishRequest = await application.evaluate(() => globalThis.cardSmoke.requests.at(-1));
  assert.equal(polishRequest.kind, 'video');
  assert.equal(polishRequest.duration, 10);
  assert.equal(polishRequest.audio, false);
  assert.match(polishRequest.text, /完整分镜脚本/);
  assert.equal(await page.locator('#node-assistant-thinking').isVisible(), true);
  assert.equal(await page.locator('#generate').isDisabled(), true);
  assert.equal(await page.locator('#node-polish').isVisible(), true);
  assert.equal(await page.locator('#node-polish').isDisabled(), true);
  await application.evaluate(() => globalThis.cardSmoke.resolveAssistant());
  await page.locator('#node-assistant-apply').waitFor();
  await page.waitForFunction(() => !document.getElementById('node-assistant-apply').disabled);
  assert.match(await page.locator('#prompt').inputValue(), /狐狸/);
  assert.equal(await application.evaluate(() => globalThis.cardSmoke.starts.length), 0);
  await page.locator('#node-assistant-apply').click();
  assert.match(await page.locator('#prompt').inputValue(), /^0–5秒：狐狸走进森林/);
  if (process.env.MMAX_CARD_SCREENSHOT) await page.screenshot({ path: process.env.MMAX_CARD_SCREENSHOT });
  await page.locator('#prompt').press('End');
  await page.locator('#prompt').press('Space');
  await page.locator('#node-polish').waitFor({ state: 'visible' });
  await page.locator('#node-polish').click();
  await page.waitForFunction(() => document.getElementById('node-assistant-status').textContent.includes('正在思考'));
  await application.evaluate(() => globalThis.cardSmoke.resolveAssistant(true));
  await page.waitForFunction(() => document.getElementById('node-assistant-status').textContent.includes('优化失败'));
  assert.equal(await page.locator('#notice.error').isVisible(), true);
  assert.match(await page.locator('#prompt').inputValue(), /^0–5秒：狐狸走进森林/);
  await page.waitForFunction(() => !document.getElementById('generate').disabled);
  for (const [width, height] of [[900, 760], [1260, 850]]) {
    await application.evaluate(({ BrowserWindow }, [width, height]) => {
      BrowserWindow.getAllWindows()[0].setSize(width, height);
    }, [width, height]);
    await page.waitForFunction(() => {
      const editor = document.getElementById('node-editor').getBoundingClientRect();
      return editor.left >= 0 && editor.right <= innerWidth && editor.width <= 600;
    });
    assert.equal(await page.locator('.workspace-sidebar').isVisible(), false);
    assert.equal(await page.locator('#chat-panel').isVisible(), false);
  }
  await page.locator('#generate').click();
  const running = page.locator('.timeline-card[data-status="running"]');
  await running.waitFor();
  assert.equal(await running.locator('.node-delete').isDisabled(), true);
  assert.equal(await running.locator('.node-progress').isVisible(), true);
  assert.equal(await running.evaluate(node => getComputedStyle(node).animationName), 'node-generating');
  const submitted = await application.evaluate(() => globalThis.cardSmoke.starts[0]);
  assert.deepEqual(submitted.settings, { kind: 'video', width: 960, height: 544, seed: -1, duration: 10, format: 'mp4', audio: false });
  assert.match(submitted.prompt, /^0–5秒：狐狸走进森林/);
  const progress = running.locator('[role="progressbar"]');
  assert.equal(await progress.getAttribute('aria-valuenow'), '30');
  await application.evaluate(({ BrowserWindow }) => {
    const job = globalThis.cardSmoke.state.jobs[0];
    Object.assign(job, { stage: 'decoding', phase: '正在解码', latestOutput: 'Decoding frames' });
    BrowserWindow.getAllWindows()[0].webContents.send('generation:event', { type: 'progress', job });
  });
  await page.waitForFunction(() => document.querySelector('.node-progress-track').getAttribute('aria-valuenow') === '80');
  assert.equal(await page.locator('#chat-panel').isVisible(), false);
  await running.locator('.node-cancel').click();
  await page.locator('.timeline-card[data-status="cancelled"]').waitFor();
  assert.equal(await page.locator('.timeline-card.is-generating').count(), 0);
  await page.locator('#canvas-fit').click();
  await draft.locator('.timeline-placeholder').click();
  await page.locator('#prompt').fill('Keep the video draft');
  await page.locator('#duration').selectOption('14');
  await page.locator('#timeline-canvas').click({ button: 'right', position: { x: 30, y: 170 } });
  assert.equal(await page.locator('#canvas-new-menu').isVisible(), false);
  await page.locator('#canvas-new').click();
  for (const id of ['canvas-new', 'canvas-add-video', 'canvas-add-image']) {
    assert.equal(await page.locator(`#${id} > .button-icon[aria-hidden="true"]`).count() >= 1, true);
  }
  const menuViewport = await page.locator('#timeline-view').boundingBox();
  for (const position of [
    { x: 12, y: 12 }, { x: menuViewport.width - 12, y: 12 },
    { x: 12, y: menuViewport.height - 12 }, { x: menuViewport.width - 12, y: menuViewport.height - 12 }
  ]) {
    await page.locator('#timeline-canvas').click({ button: 'right', position });
    await page.locator('#canvas-new').hover();
    const menuBox = await page.locator('#canvas-context-menu').boundingBox();
    const submenuBox = await page.locator('#canvas-new-menu').boundingBox();
    assert.ok(menuBox.width <= 160 && menuBox.height <= 46, `oversized menu: ${JSON.stringify(menuBox)}`);
    assert.ok(submenuBox.width <= 160 && submenuBox.height <= 80, `oversized submenu: ${JSON.stringify(submenuBox)}`);
    assert.ok(submenuBox.x >= menuBox.x + menuBox.width + 5 || submenuBox.x + submenuBox.width <= menuBox.x - 5,
      'menu panels must have a visible gap rather than overlapping');
    for (const box of [menuBox, submenuBox]) {
      assert.ok(box.x >= menuViewport.x + 7 && box.y >= menuViewport.y + 7 &&
        box.x + box.width <= menuViewport.x + menuViewport.width - 7 &&
        box.y + box.height <= menuViewport.y + menuViewport.height - 7, `menu escaped viewport: ${JSON.stringify(box)}`);
    }
  }
  await page.locator('#canvas-new').press('ArrowDown');
  assert.equal(await page.locator('#canvas-add-video').evaluate(node => node === document.activeElement), true);
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.locator('#canvas-add-image').evaluate(node => node === document.activeElement), true);
  await page.keyboard.press('ArrowLeft');
  assert.equal(await page.locator('#canvas-new-menu').isVisible(), false);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#canvas-context-menu').isVisible(), false);
  assert.equal(await editor.isVisible(), true, 'dismissing the menu must not close node editing');
  await page.locator('#timeline-canvas').click({ button: 'right', position: { x: 30, y: 170 } });
  await page.locator('#canvas-new').hover();
  if (process.env.MMAX_MENU_SCREENSHOT) await page.screenshot({ path: process.env.MMAX_MENU_SCREENSHOT });
  await page.locator('#canvas-add-image').click();
  const imageDraft = page.locator('.timeline-node[data-job-id^="draft-"]').last();
  await imageDraft.waitFor();
  assert.equal(await draft.count(), 1);
  assert.equal(await model.inputValue(), 'image');
  assert.deepEqual(await model.locator('option').evaluateAll(options => options.map(option => option.value)), ['image']);
  assert.equal(await page.locator('#width').inputValue(), '1024');
  assert.equal(await page.locator('.output-settings').isVisible(), false);
  assert.equal(await imageDraft.locator('.node-input').isVisible(), false);
  assert.equal(await page.locator('#timeline-links path').count(), 0, 'new image nodes must not be automatically connected');
  await page.locator('#prompt').fill('A watercolor fox');
  await page.locator('#canvas-fit').click();
  await draft.locator('.timeline-placeholder').click();
  assert.equal(await page.locator('#prompt').inputValue(), 'Keep the video draft');
  assert.equal(await page.locator('#duration').inputValue(), '14');
  assert.equal(await model.inputValue(), 'video');
  await page.locator('#canvas-fit').click();
  await imageDraft.locator('.timeline-placeholder').click();
  assert.equal(await page.locator('#prompt').inputValue(), 'A watercolor fox');
  await page.locator('#node-polish').click();
  await page.waitForFunction(() => document.getElementById('node-assistant-status').textContent.includes('正在思考'));
  const imagePolish = await application.evaluate(() => globalThis.cardSmoke.requests.at(-1));
  assert.equal(imagePolish.kind, 'image');
  assert.match(imagePolish.text, /静态画面描述/);
  assert.equal('duration' in imagePolish, false);
  assert.equal('audio' in imagePolish, false);
  await application.evaluate(() => globalThis.cardSmoke.resolveAssistant());
  await page.waitForFunction(() => !document.getElementById('generate').disabled);
  await page.locator('#generate').click();
  const imageRequest = await application.evaluate(() => globalThis.cardSmoke.starts[1]);
  assert.equal(imageRequest.settings.kind, 'image');
  assert.equal(imageRequest.settings.width, 1024);
  await page.locator('.timeline-card[data-status="running"] .node-cancel').click();
  await page.locator('#timeline-canvas').click({ button: 'right', position: { x: 30, y: 170 } });
  await page.locator('#canvas-new').click();
  await page.locator('#canvas-add-video').click();
  const addedVideo = page.locator('.timeline-node[data-job-id^="draft-"][data-kind="video"]').last();
  const addedVideoId = await addedVideo.getAttribute('data-job-id');
  assert.equal(await model.inputValue(), 'video');
  await page.locator('#prompt').fill('Connected second video');
  await page.locator('#finish-node-edit').click();
  assert.equal(await editor.isVisible(), false);
  await page.locator('#canvas-arrange').click();
  assert.equal(await page.locator('#timeline-links path').count(), 0);
  const output = await draft.locator('.node-output').boundingBox();
  const input = await addedVideo.locator('.node-input').boundingBox();
  await page.mouse.move(output.x + output.width / 2, output.y + output.height / 2);
  await page.mouse.down();
  await page.mouse.move(input.x + input.width / 2, input.y + input.height / 2, { steps: 10 });
  await page.mouse.up();
  assert.equal(await page.locator('#timeline-links path:not(.pending)').count(), 1, JSON.stringify({
    output, input, notice: await page.locator('#notice').textContent(),
    connecting: await page.locator('.node-port.is-connecting').count(),
    inputAfter: await addedVideo.locator('.node-input').boundingBox()
  }));
  const connectionLayer = await addedVideo.locator('.node-input').evaluate(port => {
    const svg = document.querySelector('.canvas-connections');
    const path = document.querySelector('#timeline-links path');
    const end = path.getPointAtLength(path.getTotalLength() - port.offsetWidth / 4);
    const screen = new DOMPoint(end.x, end.y).matrixTransform(path.getScreenCTM());
    const point = [screen.x, screen.y];
    const portClickable = document.elementFromPoint(...point) === port;
    svg.style.pointerEvents = 'auto';
    try {
      return { portClickable, arrowOnTop: Boolean(document.elementFromPoint(...point)?.closest('.canvas-connections')) };
    } finally { svg.style.removeProperty('pointer-events'); }
  });
  assert.deepEqual(connectionLayer, { portClickable: true, arrowOnTop: true }, 'arrows must paint above ports without blocking them');
  const connectedPath = await page.locator('#timeline-links path').getAttribute('d');
  const connectedHandle = await addedVideo.locator('.canvas-drag').boundingBox();
  await page.mouse.move(connectedHandle.x + connectedHandle.width / 2, connectedHandle.y + connectedHandle.height / 2);
  await page.mouse.down();
  await page.mouse.move(connectedHandle.x + connectedHandle.width / 2 + 25, connectedHandle.y + connectedHandle.height / 2 + 15, { steps: 5 });
  await page.mouse.up();
  assert.notEqual(await page.locator('#timeline-links path').getAttribute('d'), connectedPath, 'wires must follow moved video ports');
  await draft.locator('.node-output').click();
  await addedVideo.locator('.node-input').click();
  const hint = page.locator('#notice.canvas-hint');
  assert.match(await hint.textContent(), /只能有一个输入和一个输出/);
  assert.equal(await hint.evaluate(node => node.classList.contains('error')), false);
  const hintBox = await hint.boundingBox();
  assert.ok(hintBox.width <= 360 && hintBox.height <= 90, `oversized connection hint: ${JSON.stringify(hintBox)}`);
  assert.equal(await hint.evaluate(node => {
    const rect = node.getBoundingClientRect();
    return node.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
  }), false, 'connection hints must not intercept canvas interactions');
  await page.locator('#notice').waitFor({ state: 'hidden', timeout: 5000 });
  assert.equal(await page.locator('#timeline-links path:not(.pending)').count(), 1);
  await addedVideo.locator('.node-output').click();
  await draft.locator('.node-input').click();
  assert.match(await page.locator('#notice').textContent(), /循环/);
  assert.equal(await page.locator('#timeline-links path:not(.pending)').count(), 1);
  await draft.locator('.node-output').click({ button: 'right' });
  assert.equal(await page.locator('#timeline-links path').count(), 0);
  assert.equal(await page.locator('#notice').isVisible(), false, 'a successful connection edit must dismiss the old hint');
  await draft.locator('.node-output').click();
  await addedVideo.locator('.node-input').click();
  await page.waitForTimeout(400);
  const savedCanvas = await application.evaluate(() => globalThis.cardSmoke.state.canvas);
  assert.deepEqual(savedCanvas.connections, [{ from: 'draft', to: addedVideoId }]);
  await page.reload();
  await page.waitForFunction(() => document.querySelectorAll('#timeline-links path').length === 1);
  if (process.env.MMAX_CARD_SCREENSHOT) await page.screenshot({ path: process.env.MMAX_CARD_SCREENSHOT });
  assert.equal(await addedVideo.locator('.timeline-card-title').textContent(), 'Connected second video');
  assert.deepEqual(await draft.evaluate(node => ({ x: new DOMMatrix(node.style.transform).e, y: new DOMMatrix(node.style.transform).f })),
    { x: savedCanvas.nodes.find(node => node.id === 'draft').x, y: savedCanvas.nodes.find(node => node.id === 'draft').y });
  await page.locator('#canvas-fit').click();
  await draft.locator('.timeline-placeholder').click();
  assert.equal(await page.locator('#prompt').inputValue(), 'Keep the video draft');
  await page.locator('#generate').click();
  await page.locator('.timeline-card[data-status="running"]').waitFor();
  await page.waitForTimeout(400);
  assert.deepEqual(await application.evaluate(() => globalThis.cardSmoke.state.canvas.connections), [{ from: 'job-3', to: addedVideoId }]);
  await page.locator('.timeline-card[data-status="running"] .node-cancel').click();
  assert.equal(await page.locator('.workspace-sidebar, #chat-panel, #toggle-view, #new-scene, .timeline-heading').count(), 0);

  const clip = path.join(temporary, 'preview.webm');
  const ffmpeg = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=64x64:r=10',
    '-t', '1', '-c:v', 'libvpx', '-pix_fmt', 'yuv420p', '-an', '-y', clip], { encoding: 'utf8' });
  assert.equal(ffmpeg.status, 0, ffmpeg.stderr || ffmpeg.error?.message);
  await application.evaluate(({ ipcMain, BrowserWindow }, url) => {
    const fixture = globalThis.cardSmoke;
    fixture.previewResolvers = {};
    ipcMain.removeHandler('generation:video');
    ipcMain.handle('generation:video', (_event, id) => new Promise(resolve => {
      fixture.previewResolvers[id] = () => resolve(url);
    }));
    for (const id of ['preview-1', 'preview-2']) {
      fixture.state.jobs.push({
        id, prompt: id, kind: 'video', width: 640, height: 384, seed: -1,
        duration: 5, format: 'webm', audio: false, status: 'completed', createdAt: new Date().toISOString()
      });
    }
    BrowserWindow.getAllWindows()[0].webContents.send('generation:event', { type: 'updated' });
  }, pathToFileURL(clip).href);
  const firstPreview = page.locator('.timeline-node[data-job-id="preview-1"]');
  const secondPreview = page.locator('.timeline-node[data-job-id="preview-2"]');
  await firstPreview.waitFor();
  await secondPreview.waitFor();
  await page.locator('#canvas-fit').click();
  const firstVideo = firstPreview.locator('video');
  const secondVideo = secondPreview.locator('video');
  assert.equal(await firstVideo.evaluate(video => video.muted && video.loop && video.controls), true);
  await firstVideo.evaluate(video => {
    video.addEventListener('timeupdate', () => {
      if (video.currentTime < (video.previousTime || 0) - 0.3) video.loopCount = (video.loopCount || 0) + 1;
      video.previousTime = video.currentTime;
    });
  });
  await firstPreview.locator('.timeline-card').hover();
  await application.evaluate(() => globalThis.cardSmoke.previewResolvers['preview-1']());
  await page.waitForFunction(() => {
    const video = document.querySelector('[data-job-id="preview-1"] video');
    return !video.paused && video.currentTime > 0;
  });
  await page.waitForFunction(() => document.querySelector('[data-job-id="preview-1"] video').loopCount >= 1);
  await secondPreview.locator('.timeline-card').hover();
  assert.equal(await firstVideo.evaluate(video => video.paused), true);
  const pausedTime = await firstVideo.evaluate(video => video.currentTime);
  await page.waitForTimeout(350);
  assert.ok(Math.abs(await firstVideo.evaluate(video => video.currentTime) - pausedTime) < 0.1);
  await page.mouse.move(2, 60);
  await application.evaluate(() => globalThis.cardSmoke.previewResolvers['preview-2']());
  await page.waitForFunction(() => document.querySelector('[data-job-id="preview-2"] video').readyState >= 1);
  assert.equal(await secondVideo.evaluate(video => video.paused), true, 'late media must not start after pointer leaves');
  await secondPreview.locator('.timeline-card').hover();
  await page.waitForFunction(() => {
    const video = document.querySelector('[data-job-id="preview-2"] video');
    return !video.paused && video.currentTime > 0;
  });
  assert.equal(await firstVideo.evaluate(video => video.paused), true);
  await page.mouse.move(2, 60);
  assert.equal(await secondVideo.evaluate(video => video.paused), true);
  await application.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].webContents.send('generation:event', {
      type: 'error', message: "Error invoking remote method 'generation:start': Error: " + '很长的错误信息。'.repeat(100)
    });
  });
  const longNotice = page.locator('#notice.error');
  await longNotice.waitFor();
  assert.doesNotMatch(await longNotice.textContent(), /Error invoking remote method/);
  const longNoticeBounds = await longNotice.boundingBox();
  assert.ok(longNoticeBounds.width <= 360 && longNoticeBounds.height <= 56, JSON.stringify(longNoticeBounds));
  assert.equal(await longNotice.evaluate(node => {
    const rect = node.getBoundingClientRect();
    return node.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
  }), false, 'even long errors must not block canvas interactions');
  await longNotice.waitFor({ state: 'hidden', timeout: 6000 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.equal(await draft.locator('.timeline-card').evaluate(node => getComputedStyle(node).animationName), 'none');
  assert.deepEqual(errors, []);
  console.log('Card workflow smoke passed: hover video preview and looping, scale restoration, node menus, connections, AI polish, generation and cancellation.');
} catch (error) {
  if (process.env.MMAX_CARD_SCREENSHOT && application) {
    await (await application.firstWindow()).screenshot({ path: process.env.MMAX_CARD_SCREENSHOT });
  }
  throw error;
} finally {
  await application?.close();
  fs.rmSync(temporary, { recursive: true, force: true });
}

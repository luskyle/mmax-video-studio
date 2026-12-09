'use strict';

import { SceneCanvas, initialPosition } from './canvas.mjs';
import { validateConnections } from './graph.mjs';
import { WorkspaceTree } from './workspace-tree.mjs';
import { createNotice, noticeText } from './notices.mjs';

const $ = id => document.getElementById(id);
const message = createNotice($('notice'));
const settingInputs = ['preset', 'width', 'height', 'seed', 'duration', 'format', 'audio'];
const presets = { video: ['640x384', '960x544', '1088x608'], image: ['1024x1024', '1344x768', '768x1344', '512x512'] };
const draftId = 'draft';
const drafts = new Map();
drafts.set(draftId, { prompt: '', settings: newDraftSettings(null) });
const timelineEntries = new Map();
const sceneCanvas = new SceneCanvas($('timeline-view'));
const editor = $('node-editor');
let current = { workspace: null, jobs: [], active: false };
let selectedId = null;
let activeDraftId = draftId;
let loadedPage = null;
let mediaKind = 'video';
let busy = false;
let refreshPending = false;
let nodeExpanded = false;
let optimizedPrompt = '';
let nodeAssistantBusy = false;
let composingPrompt = false;
let contextPoint = null;
let editingScale = null;
let canvasPositions = null;
let canvasSaveTimer = null;
let canvasSaving = Promise.resolve();
let progressJob = null;
let progressUnits = 0;

$('node-editor-layer').append(editor);
new ResizeObserver(positionNodeEditor).observe(editor);
const workspaceTree = new WorkspaceTree({ beforeChange: saveCanvasNow, onOpen: render, workspace: () => current.workspace });
$('workspace-browser').addEventListener('click', () => workspaceTree.open().catch(error => message(error.message, true)));
$('timeline-view').addEventListener('canvas:change', positionNodeEditor);
$('timeline-view').addEventListener('canvas:select', event => selectScene(event.detail));
$('timeline-view').addEventListener('canvas:layout', queueCanvasSave);
$('timeline-view').addEventListener('canvas:connect', event => changeConnections([...sceneCanvas.connections, event.detail]));
$('timeline-view').addEventListener('canvas:disconnect', event => {
  const { id, port } = event.detail;
  changeConnections(sceneCanvas.connections.filter(edge => (port === 'output' ? edge.from : edge.to) !== id));
});
$('timeline-view').addEventListener('canvas:blank', () => { finishNodeEdit(); render(current); });

function selectedNodeId() {
  return selectedId || activeDraftId;
}

function settings() {
  return { kind: mediaKind, width: Number($('width').value), height: Number($('height').value), seed: Number($('seed').value),
    duration: Number($('duration').value), format: $('format').value, audio: $('audio').value === 'on' };
}

function newDraftSettings(workspace) {
  return !workspace || workspace.settings.kind === 'image'
    ? { kind: 'video', width: 640, height: 384, seed: -1, duration: 5, format: 'mp4', audio: true }
    : { ...workspace.settings, kind: 'video', format: 'mp4' };
}

function setSettings(value) {
  mediaKind = value.kind || 'video';
  for (const id of ['width', 'height', 'seed', 'duration', 'format']) $(id).value = value[id];
  $('audio').value = value.audio ? 'on' : 'off';
  const model = document.createElement('option');
  model.value = mediaKind;
  model.textContent = mediaKind === 'image' ? 'MiniMax H3 Image' : 'MiniMax H3';
  $('node-model').replaceChildren(model);
  $('preset').replaceChildren(...[...presets[mediaKind], 'custom'].map(value => {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = value === 'custom' ? '自定义' : value.replace('x', ' × ');
    return option;
  }));
  for (const id of ['width', 'height']) {
    $(id).min = mediaKind === 'image' ? '512' : '256';
    $(id).max = mediaKind === 'image' ? '2048' : '1344';
  }
  document.querySelector('.output-settings').classList.toggle('hidden', mediaKind === 'image');
  updatePreset();
}

function updatePreset() {
  const value = `${$('width').value}x${$('height').value}`;
  $('preset').value = presets[mediaKind].includes(value) ? value : 'custom';
}

function saveDraft() {
  if (selectedId === null && drafts.has(activeDraftId)) drafts.set(activeDraftId, { prompt: $('prompt').value, settings: settings() });
}

function canvasSnapshot() {
  saveDraft();
  const all = [...current.jobs.map(job => ({ id: job.id })), ...Array.from(drafts, ([id, draft]) => ({ id, ...draft }))];
  return { nodes: all.map((node, index) => {
    const point = sceneCanvas.nodes.get(node.id) || initialPosition(index);
    return { ...node, x: point.x, y: point.y };
  }), connections: sceneCanvas.connections };
}

function saveCanvasNow() {
  clearTimeout(canvasSaveTimer);
  if (!current.workspace) return Promise.resolve();
  const root = current.workspace.root;
  const canvas = canvasSnapshot();
  const request = canvasSaving.then(() => window.mmax.saveCanvas(root, canvas));
  canvasSaving = request.then(() => {}, error => message(`画布保存失败：${error.message}`, true));
  return request;
}

function queueCanvasSave() {
  clearTimeout(canvasSaveTimer);
  if (current.workspace) canvasSaveTimer = setTimeout(() => {
    saveCanvasNow().catch(error => message(`画布保存失败：${error.message}`, true));
  }, 250);
}

function changeConnections(connections) {
  if (busy) return;
  try {
    const nodes = [...current.jobs, ...Array.from(drafts, ([id, draft]) => ({ id, kind: draft.settings.kind }))];
    sceneCanvas.setConnections(validateConnections(nodes, connections));
    if ($('notice').classList.contains('canvas-hint')) message('');
    queueCanvasSave();
  } catch (error) { message(error.message, false, true); }
}

function positionNodeEditor() {
  if (!nodeExpanded) return;
  const card = timelineEntries.get(selectedNodeId())?.card;
  if (!card) return;
  const rect = card.getBoundingClientRect();
  const viewport = $('timeline-view').getBoundingClientRect();
  editor.style.left = `${Math.max(12, Math.min(viewport.width - editor.offsetWidth - 12, rect.left + rect.width / 2 - viewport.left - editor.offsetWidth / 2))}px`;
  editor.style.top = `${rect.bottom - viewport.top + 12}px`;
  editor.style.maxHeight = `${Math.max(180, Math.min(440, viewport.height * 0.52))}px`;
}

function focusNodeEditor() {
  if (editingScale === null) editingScale = sceneCanvas.view.scale;
  sceneCanvas.focus(selectedNodeId(), Math.min(440, $('timeline-canvas').clientHeight * 0.52) + 32);
  positionNodeEditor();
}

function finishNodeEdit() {
  sceneCanvas.cancelConnection();
  if (editingScale !== null) {
    const card = timelineEntries.get(selectedNodeId())?.card.getBoundingClientRect();
    const viewport = $('timeline-canvas').getBoundingClientRect();
    sceneCanvas.zoom(editingScale, card
      ? { x: card.left + card.width / 2 - viewport.left, y: card.top + card.height / 2 - viewport.top } : undefined);
  }
  editingScale = null;
  nodeExpanded = false;
  queueCanvasSave();
}

function selectScene(id) {
  if (busy) return;
  saveDraft();
  if (drafts.has(id)) { activeDraftId = id; selectedId = null; }
  else selectedId = id;
  nodeExpanded = true;
  render(current);
  focusNodeEditor();
}

function setBusy(value) {
  busy = value;
  const locked = busy || current.active;
  $('workspace-browser').disabled = locked;
  $('open-settings').disabled = busy || (current.active && !current.maintenance?.running);
  $('export-videos').disabled = locked || !current.workspace || !current.jobs.some(job => job.status === 'completed' && job.kind !== 'image');
  $('generate').disabled = locked || !current.workspace || selectedId !== null;
  $('generate').classList.toggle('hidden', selectedId !== null);
  $('reset-scene').disabled = locked || !current.workspace;
  $('reset-scene').classList.toggle('hidden', selectedId === null);
  $('clear-prompt').classList.toggle('hidden', selectedId !== null);
  $('clear-prompt').disabled = locked || !current.workspace;
  const readonly = locked || selectedId !== null || !current.workspace;
  $('prompt').readOnly = readonly;
  for (const id of settingInputs) $(id).disabled = readonly;
  $('node-model').disabled = readonly;
  $('node-polish').disabled = readonly || composingPrompt || !$('prompt').value.trim();
  $('node-assistant-apply').disabled = readonly;
  $('node-workspace-hint').classList.toggle('hidden', Boolean(current.workspace));
  for (const button of document.querySelectorAll('.node-cancel')) button.disabled = busy || !current.generation?.id;
  for (const button of document.querySelectorAll('.node-port')) button.disabled = busy;
  for (const button of document.querySelectorAll('.node-delete')) button.disabled = locked || !current.workspace;
}

function statusText(job) {
  return { draft: '待创作', running: job.phase || '生成中', completed: '已完成', failed: '生成失败', interrupted: '已中断', cancelled: '已终止' }[job.status] || job.status;
}

function mediaDescription(job) {
  return job.kind === 'image' ? '图片 · PNG' : `${job.duration} 秒 · ${job.format.toUpperCase()} · ${job.audio ? '有声' : '无声'}`;
}

function removeTimelineEntry(id) {
  const entry = timelineEntries.get(id);
  timelineEntries.delete(id);
  entry.video.pause();
  entry.video.removeAttribute('src');
  entry.video.load();
  entry.image.removeAttribute('src');
  entry.node.remove();
}

function playPreview(entry) {
  if (!entry.mediaKey || !entry.video.getAttribute('src') || entry.video.classList.contains('hidden')) return;
  entry.video.play().catch(error => {
    if (error.name !== 'AbortError' && timelineEntries.get(entry.node.dataset.jobId) === entry) {
      message(`视频预览播放失败：${error.message}`, true);
    }
  });
}

function renderTimeline() {
  const root = current.workspace?.root;
  const jobs = [...current.jobs].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  saveDraft();
  for (const [id, draft] of drafts) jobs.push({ ...draft.settings, id, prompt: draft.prompt, status: 'draft' });
  const ids = new Set(jobs.map(job => job.id));
  for (const id of timelineEntries.keys()) if (!ids.has(id)) removeTimelineEntry(id);
  jobs.forEach((job, index) => {
    let entry = timelineEntries.get(job.id);
    if (!entry) {
      const node = $('timeline-card-template').content.firstElementChild.cloneNode(true);
      node.dataset.jobId = job.id;
      entry = { node, card: node.querySelector('.timeline-card'), open: node.querySelector('.timeline-open'),
        video: node.querySelector('video'), image: node.querySelector('img'), placeholder: node.querySelector('.timeline-placeholder'),
        mediaKey: null, mediaError: null };
      timelineEntries.set(job.id, entry);
      entry.card.addEventListener('click', event => {
        if (!event.target.closest('video, .canvas-drag, .node-cancel, .node-info, .node-port, .node-delete')) selectScene(job.id);
      });
      entry.node.querySelector('.node-delete').addEventListener('click', () => action(async () => {
        await saveCanvasNow();
        const result = await window.mmax.deleteNode(job.id);
        if (result.removed) {
          if (selectedNodeId() === job.id) finishNodeEdit();
          drafts.delete(job.id);
          sceneCanvas.setConnections(result.state.canvas?.connections || []);
          if (selectedNodeId() === job.id) {
            selectedId = null;
            activeDraftId = drafts.keys().next().value || draftId;
            loadedPage = null;
          }
          clearTimeout(canvasSaveTimer);
        }
        return result.state;
      }));
      entry.node.querySelector('.node-cancel').addEventListener('click', () => cancelGeneration());
      if (job.status !== 'draft') entry.card.addEventListener('contextmenu', event => {
        event.preventDefault();
        window.mmax.recordMenu(job.id).catch(error => message(error.message, true));
      });
      const tooltipId = `node-info-${job.id}`;
      node.querySelector('.node-info-tooltip').id = tooltipId;
      node.querySelector('.node-info').setAttribute('aria-describedby', tooltipId);
      entry.video.addEventListener('play', () => {
        for (const other of timelineEntries.values()) if (other !== entry) other.video.pause();
      });
      entry.card.addEventListener('pointerenter', event => {
        if (event.pointerType === 'mouse') playPreview(entry);
      });
      entry.card.addEventListener('pointerleave', event => {
        if (event.pointerType === 'mouse') entry.video.pause();
      });
      const mediaFailed = text => {
        if (timelineEntries.get(job.id) !== entry || current.workspace?.root !== root) return;
        entry.mediaError = noticeText(text);
        entry.placeholder.textContent = entry.mediaError;
        entry.placeholder.classList.remove('hidden');
        entry.video.classList.add('hidden');
        entry.image.classList.add('hidden');
      };
      entry.video.addEventListener('error', () => { if (entry.mediaKey) mediaFailed('视频无法播放，请通过「显示文件」检查作品。'); });
      entry.image.addEventListener('error', () => { if (entry.mediaKey) mediaFailed('图片无法加载，请通过「显示文件」检查作品。'); });
      entry.mediaFailed = mediaFailed;
    }
    if ($('timeline-track').children[index] !== entry.node) $('timeline-track').insertBefore(entry.node, $('timeline-track').children[index] || null);
    entry.card.dataset.status = job.status;
    entry.node.dataset.kind = job.kind || 'video';
    const selected = selectedNodeId() === job.id && nodeExpanded;
    entry.card.classList.toggle('selected', selected);
    entry.node.classList.toggle('is-selected', selected);
    entry.open.setAttribute('aria-expanded', String(selected));
    entry.open.setAttribute('aria-label', `打开节点：${job.prompt}`);
    entry.open.title = `打开节点：${job.prompt}`;
    entry.node.querySelector('.canvas-drag').setAttribute('aria-label', `移动节点：${job.prompt}`);
    entry.node.querySelector('.timeline-index').textContent = String(index + 1).padStart(2, '0');
    entry.node.querySelector('.timeline-node-label-text').textContent = `${job.kind === 'image' ? '图片' : '视频'}节点 ${index + 1}`;
    entry.node.querySelector('.timeline-card-title').textContent = job.prompt || '点击节点，开始创作';
    entry.node.querySelector('.node-info-model').textContent = `模型：${job.kind === 'image' ? 'MiniMax H3 Image' : 'MiniMax H3'}`;
    entry.node.querySelector('.node-info-prompt').textContent = `提示词：${job.prompt || '尚未填写'}`;
    entry.node.querySelector('.timeline-meta').textContent = `${job.width} × ${job.height} · ${mediaDescription(job)}`;
    const time = entry.node.querySelector('time');
    time.dateTime = job.createdAt || '';
    time.textContent = job.createdAt ? new Date(job.createdAt).toLocaleString('zh-CN') : '新建草稿';
    const status = entry.node.querySelector('.timeline-status');
    status.textContent = job.error || statusText(job);
    status.title = status.textContent;
    if (job.status === 'completed') {
      const key = `${root}/${job.id}/${job.format}`;
      if (entry.mediaKey !== key) {
        entry.mediaKey = key;
        entry.mediaError = null;
        window.mmax.video(job.id).then(url => {
          if (timelineEntries.get(job.id) === entry && entry.mediaKey === key && current.workspace?.root === root &&
              current.jobs.some(item => item.id === job.id && item.status === 'completed')) {
            (job.kind === 'image' ? entry.image : entry.video).src = url;
            if (job.kind !== 'image' && entry.card.matches(':hover')) playPreview(entry);
          }
        }).catch(error => { if (entry.mediaKey === key) entry.mediaFailed(error.message); });
      }
      entry.video.classList.toggle('hidden', job.kind === 'image' || Boolean(entry.mediaError));
      entry.image.classList.toggle('hidden', job.kind !== 'image' || Boolean(entry.mediaError));
      entry.placeholder.classList.toggle('hidden', !entry.mediaError);
      if (entry.mediaError) entry.placeholder.textContent = entry.mediaError;
    } else {
      if (entry.mediaKey) {
        entry.mediaKey = null;
        entry.video.pause();
        entry.video.removeAttribute('src');
        entry.video.load();
        entry.image.removeAttribute('src');
        entry.mediaError = null;
      }
      entry.video.classList.add('hidden');
      entry.image.classList.add('hidden');
      entry.placeholder.classList.remove('hidden');
      entry.placeholder.textContent = job.status === 'draft'
        ? `${job.kind === 'image' ? '图片' : '视频'}创作\n点击填写提示词与生成参数` : job.error || statusText(job);
    }
    renderNodeProgress(entry, job);
  });
  editor.classList.toggle('hidden', !nodeExpanded);
  sceneCanvas.sync(jobs.map(job => timelineEntries.get(job.id).node));
  if (canvasPositions) {
    for (const node of canvasPositions) sceneCanvas.moveTo(node.id, node, false);
    canvasPositions = null;
  }
  const connections = sceneCanvas.connections.filter(edge => ids.has(edge.from) && ids.has(edge.to) &&
    timelineEntries.get(edge.from).node.dataset.kind !== 'image' && timelineEntries.get(edge.to).node.dataset.kind !== 'image');
  if (connections.length !== sceneCanvas.connections.length) { sceneCanvas.setConnections(connections); queueCanvasSave(); }
  positionNodeEditor();
}

function renderNodeProgress(entry, job) {
  const running = job.status === 'running';
  entry.node.querySelector('.node-progress').classList.toggle('hidden', !running);
  entry.card.classList.toggle('is-generating', running);
  if (!running) return;
  const units = job.id === progressJob ? progressUnits : 1;
  const progress = entry.node.querySelector('[role="progressbar"]');
  progress.setAttribute('aria-valuenow', String(units * 10));
  progress.setAttribute('aria-valuetext', statusText(job));
  entry.node.querySelector('.node-progress-fill').style.width = `${units * 10}%`;
  entry.node.querySelector('.node-progress-heading strong').textContent = statusText(job);
  entry.node.querySelector('.node-progress-caption').textContent = job.stage === 'cancelling'
    ? '正在清理本任务的资源，完成前不能开始新生成'
    : job.stage === 'sampling' ? `采样 ${job.samplingStep || 0} / ${job.steps || 6} 步 · 后续解码与导出` : '按实际处理阶段推进，并非剩余时间';
  const output = entry.node.querySelector('.node-progress-output');
  output.textContent = job.latestOutput || '';
  output.classList.toggle('hidden', !job.latestOutput);
  output.scrollTop = output.scrollHeight;
}

function updateElapsed() {
  const job = current.jobs.find(item => item.status === 'running');
  const elapsed = job && timelineEntries.get(job.id)?.node.querySelector('.node-elapsed');
  if (!elapsed) return;
  const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(job.createdAt)) / 1000));
  elapsed.textContent = `已用时 ${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

function renderProgress() {
  const job = current.jobs.find(item => item.status === 'running');
  if (!job) { progressJob = null; progressUnits = 0; return; }
  if (progressJob !== job.id) { progressJob = job.id; progressUnits = 0; }
  const steps = job.steps || 6;
  const units = { preparing: 1, sampling: 1 + 6 * Math.max(0, Math.min(steps, job.samplingStep || 0)) / steps, decoding: 8, encoding: 9 };
  progressUnits = Math.max(progressUnits, units[job.stage] || 1);
  const entry = timelineEntries.get(job.id);
  if (entry) renderNodeProgress(entry, job);
  updateElapsed();
}

function render(state) {
  const rootChanged = current.workspace?.root !== state.workspace?.root;
  current = state;
  $('workspace-name').textContent = state.workspace?.name || '选择工作区目录';
  $('workspace-browser').title = state.workspace?.root || '打开工作区目录树';
  if (rootChanged) {
    clearTimeout(canvasSaveTimer);
    closeCanvasMenu();
    for (const id of timelineEntries.keys()) removeTimelineEntry(id);
    sceneCanvas.reset();
    drafts.clear();
    for (const node of state.canvas?.nodes || []) if (node.settings) drafts.set(node.id, { prompt: node.prompt, settings: node.settings });
    if (!state.canvasSaved && !drafts.has(draftId)) drafts.set(draftId, { prompt: '', settings: newDraftSettings(state.workspace) });
    canvasPositions = state.canvas?.nodes || null;
    sceneCanvas.setConnections(state.canvas?.connections || []);
    editingScale = null;
    activeDraftId = draftId;
    selectedId = state.jobs.find(job => job.status === 'running')?.id || null;
    nodeExpanded = false;
    loadedPage = null;
    progressJob = null;
    progressUnits = 0;
  }
  if (selectedId !== null && !state.jobs.some(job => job.id === selectedId)) selectedId = null;
  if (selectedId === null && !drafts.has(activeDraftId)) activeDraftId = drafts.keys().next().value || draftId;
  const job = state.jobs.find(item => item.id === selectedId);
  const page = `${state.workspace?.root || ''}/${selectedNodeId()}`;
  if (loadedPage !== page) {
    const values = job ? { prompt: job.prompt, settings: job } : drafts.get(activeDraftId) || { prompt: '', settings: newDraftSettings(state.workspace) };
    $('prompt').value = values.prompt;
    setSettings(values.settings);
    $('prompt-count').textContent = `${[...$('prompt').value].length} / 7000`;
    optimizedPrompt = '';
    $('node-assistant-result').classList.add('hidden');
    loadedPage = page;
  }
  $('show-video').classList.toggle('hidden', job?.status !== 'completed');
  renderProgress();
  renderTimeline();
  sceneCanvas.setVisible(true);
  setBusy(busy);
}

async function refreshState() {
  if (busy) { refreshPending = true; return; }
  refreshPending = false;
  try { render(await window.mmax.state()); }
  catch (error) { message(error.message, true); }
}

async function action(callback) {
  if (busy) return;
  setBusy(true);
  message('');
  try { render(await callback()); }
  catch (error) { message(error.message, true); }
  finally { setBusy(false); if (refreshPending) refreshState(); }
}

$('prompt').addEventListener('input', () => {
  $('prompt-count').textContent = `${[...$('prompt').value].length} / 7000`;
  setBusy(busy);
  renderTimeline();
  queueCanvasSave();
});
$('prompt').addEventListener('compositionstart', () => { composingPrompt = true; setBusy(busy); });
$('prompt').addEventListener('compositionend', () => { composingPrompt = false; setBusy(busy); });
editor.addEventListener('change', () => { renderTimeline(); queueCanvasSave(); });
$('preset').addEventListener('change', event => {
  if (event.target.value === 'custom') return;
  [$('width').value, $('height').value] = event.target.value.split('x');
});
for (const id of ['width', 'height']) $(id).addEventListener('input', updatePreset);
$('finish-node-edit').addEventListener('click', () => { finishNodeEdit(); render(current); });

function closeCanvasMenu() {
  $('canvas-context-menu').classList.add('hidden');
  $('canvas-new-menu').classList.add('hidden');
  $('canvas-new').setAttribute('aria-expanded', 'false');
}

function openCanvasSubmenu() {
  const submenu = $('canvas-new-menu');
  submenu.classList.remove('hidden');
  const bounds = $('timeline-view').getBoundingClientRect();
  const menu = $('canvas-context-menu');
  const parent = menu.getBoundingClientRect();
  const host = submenu.parentElement.getBoundingClientRect();
  const opensLeft = parent.right + 6 + submenu.offsetWidth > bounds.right - 8;
  const left = opensLeft ? parent.left - 6 - submenu.offsetWidth : parent.right + 6;
  const top = Math.max(bounds.top + 8, Math.min(parent.top, bounds.bottom - submenu.offsetHeight - 8));
  submenu.style.left = `${left - host.left}px`;
  submenu.style.top = `${top - host.top}px`;
  menu.classList.toggle('opens-left', opensLeft);
  $('canvas-new').setAttribute('aria-expanded', 'true');
}

$('canvas-new').addEventListener('click', openCanvasSubmenu);
$('canvas-new').addEventListener('pointerenter', openCanvasSubmenu);
$('canvas-new').addEventListener('keydown', event => {
  if (event.key === 'ArrowRight' || event.key === 'ArrowDown') { event.preventDefault(); openCanvasSubmenu(); $('canvas-add-video').focus(); }
});
$('canvas-new-menu').addEventListener('keydown', event => {
  const items = [...$('canvas-new-menu').querySelectorAll('button:not(:disabled)')];
  if (event.key === 'ArrowLeft') {
    event.preventDefault();
    $('canvas-new-menu').classList.add('hidden');
    $('canvas-new').setAttribute('aria-expanded', 'false');
    $('canvas-new').focus({ preventScroll: true });
  } else if (items.length && ['ArrowDown', 'ArrowUp'].includes(event.key)) {
    event.preventDefault();
    const direction = event.key === 'ArrowDown' ? 1 : -1;
    items[(items.indexOf(document.activeElement) + direction + items.length) % items.length].focus({ preventScroll: true });
  }
});
window.addEventListener('resize', closeCanvasMenu);
$('timeline-canvas').addEventListener('contextmenu', event => {
  if (event.target.closest('.timeline-node')) return;
  event.preventDefault();
  sceneCanvas.cancelConnection();
  contextPoint = sceneCanvas.worldPoint({ x: event.clientX, y: event.clientY });
  const bounds = $('timeline-view').getBoundingClientRect();
  const menu = $('canvas-context-menu');
  closeCanvasMenu();
  for (const id of ['canvas-add-image', 'canvas-add-video']) {
    $(id).disabled = busy || current.active || !current.workspace;
    $(id).title = current.workspace ? '' : '请先选择工作区目录';
  }
  menu.classList.remove('hidden', 'opens-left');
  menu.style.left = `${Math.max(8, Math.min(event.clientX - bounds.left, bounds.width - menu.offsetWidth - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(event.clientY - bounds.top, bounds.height - menu.offsetHeight - 8))}px`;
  $('canvas-new').focus({ preventScroll: true });
});
function addCanvasNode(kind) {
  saveDraft();
  activeDraftId = `draft-${crypto.randomUUID()}`;
  drafts.set(activeDraftId, { prompt: '', settings: kind === 'image'
    ? { kind: 'image', width: 1024, height: 1024, seed: -1, duration: 0, format: 'png', audio: false } : newDraftSettings(current.workspace) });
  selectedId = null;
  nodeExpanded = true;
  closeCanvasMenu();
  render(current);
  sceneCanvas.moveTo(activeDraftId, { x: contextPoint.x - 300, y: contextPoint.y - 54 });
  focusNodeEditor();
  $('prompt').focus({ preventScroll: true });
  queueCanvasSave();
}
$('canvas-add-image').addEventListener('click', () => addCanvasNode('image'));
$('canvas-add-video').addEventListener('click', () => addCanvasNode('video'));
document.addEventListener('pointerdown', event => { if (!event.target.closest('#canvas-context-menu')) closeCanvasMenu(); }, true);
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  if (!$('canvas-context-menu').classList.contains('hidden')) {
    event.preventDefault();
    closeCanvasMenu();
    $('timeline-canvas').focus({ preventScroll: true });
  } else if (nodeExpanded && !event.target.closest('textarea, input, select')) { finishNodeEdit(); render(current); }
});
$('open-settings').addEventListener('click', () => saveCanvasNow().then(() => window.mmax.openSettings()).catch(error => message(error.message, true)));
$('export-videos').addEventListener('click', () => action(async () => {
  await saveCanvasNow();
  $('export-videos').textContent = '正在导出…';
  try {
    const result = await window.mmax.exportVideos();
    if (result) message(`已导出 ${result.files.length} 个视频文件：${result.directory}`);
    return await window.mmax.state();
  } finally { $('export-videos').textContent = '导出视频'; }
}));
$('reset-scene').addEventListener('click', () => action(async () => {
  await saveCanvasNow();
  const state = await window.mmax.resetScene(selectedId);
  if (state.resetDraft) {
    activeDraftId = `draft-${crypto.randomUUID()}`;
    drafts.set(activeDraftId, state.resetDraft);
    selectedId = null;
    loadedPage = null;
    queueCanvasSave();
  }
  return state;
}));
$('clear-prompt').addEventListener('click', () => { $('prompt').value = ''; $('prompt').dispatchEvent(new Event('input')); $('prompt').focus(); });
$('node-polish').addEventListener('click', () => action(async () => {
  nodeAssistantBusy = true;
  optimizedPrompt = '';
  $('node-assistant-result').classList.remove('hidden');
  $('node-assistant-apply').classList.add('hidden');
  $('node-assistant-prompt').textContent = '';
  $('node-assistant-thinking').classList.add('hidden');
  $('node-assistant-status').textContent = '正在连接创作助手…';
  try {
    const reply = await window.mmax.chat({
      text: mediaKind === 'video'
        ? '请将当前提示词扩写为可直接生成单个视频的完整分镜脚本，丰富画面和镜头细节，保留原意。'
        : '请将当前提示词扩写为可直接生成单张图片的完整静态画面描述，丰富视觉细节，保留原意。',
      kind: mediaKind, prompt: $('prompt').value,
      ...(mediaKind === 'video' ? { duration: Number($('duration').value), audio: $('audio').value === 'on' } : {})
    });
    optimizedPrompt = reply.prompt || '';
    $('node-assistant-status').textContent = reply.message;
    $('node-assistant-prompt').textContent = optimizedPrompt;
    $('node-assistant-apply').classList.toggle('hidden', !optimizedPrompt);
    $('node-assistant-thinking').open = false;
    return await window.mmax.state();
  } catch (error) {
    $('node-assistant-status').textContent = `优化失败：${noticeText(error.message)}`;
    $('node-assistant-thinking').open = false;
    throw error;
  } finally { nodeAssistantBusy = false; }
}));
$('node-assistant-apply').addEventListener('click', () => {
  if (busy || current.active || selectedId !== null || !optimizedPrompt) return;
  $('prompt').value = optimizedPrompt;
  $('prompt').dispatchEvent(new Event('input'));
  $('node-assistant-status').textContent = '已应用优化提示词；确认参数后手动开始生成。';
  $('prompt').focus();
});
$('generate').addEventListener('click', () => action(async () => {
  const source = sceneCanvas.nodes.get(activeDraftId);
  const position = source ? { x: source.x, y: source.y } : null;
  await saveCanvasNow();
  const state = await window.mmax.start($('prompt').value, settings(), activeDraftId);
  finishNodeEdit();
  const wasVideoDraft = activeDraftId === draftId;
  sceneCanvas.connections = sceneCanvas.connections.map(edge => ({
    from: edge.from === activeDraftId ? state.startedId : edge.from, to: edge.to === activeDraftId ? state.startedId : edge.to
  }));
  selectedId = state.startedId;
  drafts.delete(activeDraftId);
  if (!drafts.has(draftId)) drafts.set(draftId, { prompt: '', settings: newDraftSettings(state.workspace) });
  activeDraftId = draftId;
  render(state);
  if (position) {
    const generated = sceneCanvas.nodes.get(selectedId);
    if (wasVideoDraft && generated) sceneCanvas.moveTo(draftId, { x: generated.x, y: generated.y });
    sceneCanvas.moveTo(selectedId, position);
  }
  queueCanvasSave();
  return state;
}));
function cancelGeneration() {
  const id = current.generation?.id;
  if (!id) return;
  return action(async () => {
    const state = await window.mmax.cancelGeneration(id);
    if (state.generationNotice) message(state.generationNotice);
    return state;
  });
}
$('show-video').addEventListener('click', () => window.mmax.show(selectedId, 'video').catch(error => message(error.message, true)));
window.mmax.onEvent(event => {
  if (event.type === 'error') message(event.message, true);
  if (event.job) {
    const job = current.jobs.find(item => item.id === event.job.id);
    if (job) { Object.assign(job, event.job); renderProgress(); }
  }
  refreshState();
});
window.mmax.onDeploymentEvent(() => refreshState());
window.mmax.onAssistantEvent(event => {
  if (event.root !== current.workspace?.root || !current.assistant) return;
  const assistant = current.assistant;
  if (event.type === 'started') assistant.pending = event.pending;
  else if (assistant.pending && event.type === 'progress') {
    assistant.pending.phase = event.phase;
    if (event.text) assistant.pending.thinking += event.text;
  } else if (assistant.pending && event.type === 'failed') {
    assistant.pending.phase = 'failed';
    assistant.pending.error = event.error;
  }
  if (nodeAssistantBusy && assistant.pending) {
    $('node-assistant-status').textContent = { connecting: '正在连接创作助手…', thinking: '正在思考并优化提示词…',
      answering: '正在整理优化结果…', failed: assistant.pending.error }[assistant.pending.phase];
    const details = $('node-assistant-thinking');
    details.classList.toggle('hidden', !assistant.pending.thinking);
    details.querySelector('pre').textContent = assistant.pending.thinking;
    details.querySelector('pre').scrollTop = details.querySelector('pre').scrollHeight;
    details.open = assistant.pending.phase === 'thinking';
  }
});
refreshState();
setInterval(() => { if (current.active) refreshState(); }, 2000);
setInterval(updateElapsed, 1000);

const MIN_SCALE = 0.01;
const MAX_SCALE = 16;
const clampScale = scale => Math.max(MIN_SCALE, Math.min(MAX_SCALE, scale));

export function zoomAt(view, scale, point) {
  scale = clampScale(scale);
  const ratio = scale / view.scale;
  return { x: point.x - (point.x - view.x) * ratio, y: point.y - (point.y - view.y) * ratio, scale };
}

export function fitView(bounds, size) {
  const scale = clampScale(Math.min(1, Math.max(1, size.width - 64) / bounds.width, Math.max(1, size.height - 64) / bounds.height));
  return {
    x: size.width / 2 - (bounds.x + bounds.width / 2) * scale,
    y: size.height / 2 - (bounds.y + bounds.height / 2) * scale,
    scale
  };
}

export function initialPosition(index) {
  const row = Math.floor(index / 3);
  return { x: (row % 2 ? 2 - index % 3 : index % 3) * 700, y: row * 960 };
}

export class SceneCanvas {
  constructor(root) {
    this.root = root;
    this.viewport = root.querySelector('#timeline-canvas');
    this.world = root.querySelector('#timeline-world');
    this.links = root.querySelector('#timeline-links');
    this.controls = Object.fromEntries(['zoom-out', 'zoom-in', 'reset', 'fit', 'arrange'].map(name => [name, root.querySelector(`#canvas-${name}`)]));
    this.nodes = new Map();
    this.connections = [];
    this.visible = false;
    this.reset();
    this.controls['zoom-out'].addEventListener('click', () => this.zoom(this.view.scale / 1.25));
    this.controls['zoom-in'].addEventListener('click', () => this.zoom(this.view.scale * 1.25));
    this.controls.reset.addEventListener('click', () => this.zoom(1));
    this.controls.fit.addEventListener('click', () => this.fit());
    this.controls.arrange.addEventListener('click', () => {
      [...this.nodes.values()].forEach((entry, index) => Object.assign(entry, initialPosition(index)));
      this.nextSlot = this.nodes.size;
      this.positionNodes();
      this.root.dispatchEvent(new Event('canvas:layout'));
      this.fit();
    });
    this.viewport.addEventListener('wheel', event => {
      if (event.target.closest('textarea, input, select, .node-assistant-result, .node-progress-output')) return;
      event.preventDefault();
      if (this.drag) return;
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? this.viewport.clientHeight : 1;
      if (event.shiftKey && !event.ctrlKey) {
        this.view.x -= event.deltaX * unit;
        this.view.y -= event.deltaY * unit;
        this.applyView();
      } else {
        const delta = Math.max(-800, Math.min(800, event.deltaY * unit));
        const rect = this.viewport.getBoundingClientRect();
        this.zoom(this.view.scale * Math.exp(-delta * (event.ctrlKey ? 0.01 : 0.002)), { x: event.clientX - rect.left, y: event.clientY - rect.top });
      }
    }, { passive: false });
    this.viewport.addEventListener('pointerdown', event => this.startDrag(event), true);
    this.viewport.addEventListener('pointermove', event => this.moveDrag(event));
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      this.viewport.addEventListener(type, event => {
        if (event.pointerId === this.wire?.pointerId) this.endConnection(event, type === 'pointerup');
        if (event.pointerId === this.drag?.pointerId) this.endDrag(type === 'pointerup');
      });
    }
    this.viewport.addEventListener('contextmenu', event => {
      const port = event.target.closest('.node-port');
      if (!port) return;
      event.preventDefault();
      event.stopPropagation();
      this.cancelConnection();
      this.root.dispatchEvent(new CustomEvent('canvas:disconnect', {
        detail: { id: port.closest('.timeline-node').dataset.jobId, port: port.dataset.port }
      }));
    });
    this.viewport.addEventListener('click', event => {
      const port = event.target.closest('.node-port');
      if (port && event.detail === 0) this.startConnection(port);
    });
    this.viewport.addEventListener('keydown', event => this.keydown(event));
    this.viewport.addEventListener('focusin', event => {
      if (!event.target.matches(':focus-visible')) return;
      const entry = this.nodes.get(event.target.closest('.timeline-node')?.dataset.jobId);
      if (!entry) return;
      const rect = entry.node.getBoundingClientRect();
      const viewport = this.viewport.getBoundingClientRect();
      if (rect.left < viewport.left || rect.right > viewport.right || rect.top < viewport.top || rect.bottom > viewport.bottom) {
        const fitted = fitView(this.bounds([entry]), this.size());
        this.view = { ...fitted, scale: Math.min(this.view.scale, fitted.scale) };
        this.view.x = viewport.width / 2 - (entry.x + entry.node.offsetWidth / 2) * this.view.scale;
        this.view.y = viewport.height / 2 - (entry.y + entry.node.offsetHeight / 2) * this.view.scale;
        this.applyView();
      }
    });
    window.addEventListener('keyup', event => { if (event.code === 'Space') this.releaseSpace(); });
    window.addEventListener('blur', () => { this.releaseSpace(); this.endDrag(); this.cancelConnection(); });
    this.observer = new ResizeObserver(() => {
      const size = this.size();
      if (!this.visible || !size.width || !size.height) return;
      if (this.lastSize) {
        this.view.x += (size.width - this.lastSize.width) / 2;
        this.view.y += (size.height - this.lastSize.height) / 2;
      }
      this.lastSize = size;
      this.applyView();
    });
    this.observer.observe(this.viewport);
  }

  size() {
    return { width: this.viewport.clientWidth, height: this.viewport.clientHeight };
  }

  reset() {
    this.endDrag();
    this.cancelConnection();
    this.releaseSpace();
    this.nodes.clear();
    this.connections = [];
    this.nextSlot = 0;
    this.framed = false;
    this.lastSize = null;
    this.view = { x: 32, y: 32, scale: 1 };
    this.links.replaceChildren();
    this.applyView();
  }

  setVisible(visible) {
    this.visible = visible;
    if (visible) {
      if (!this.framed) this.fit();
    } else {
      this.endDrag();
      this.cancelConnection();
      this.releaseSpace();
    }
  }

  sync(nodes) {
    this.nodes = new Map(nodes.map(node => {
      const id = node.dataset.jobId;
      return [id, this.nodes.get(id) || { node, ...initialPosition(this.nextSlot++) }];
    }));
    if (this.drag?.entry && !this.nodes.has(this.drag.entry.node.dataset.jobId)) this.endDrag();
    if (!this.nodes.size) { this.nextSlot = 0; this.framed = false; }
    this.positionNodes();
    this.controls.fit.disabled = this.controls.arrange.disabled = this.nodes.size === 0;
    if (this.visible && !this.framed) this.fit();
  }

  positionNodes() {
    for (const entry of this.nodes.values()) entry.node.style.transform = `translate(${entry.x}px, ${entry.y}px)`;
    const paths = this.connections.filter(edge => this.nodes.has(edge.from) && this.nodes.has(edge.to)).map(edge =>
      this.connectionPath(this.portPoint(edge.from, 'output'), this.portPoint(edge.to, 'input')));
    if (this.wire && this.nodes.has(this.wire.id)) {
      const anchor = this.portPoint(this.wire.id, this.wire.port);
      const point = this.wire.point || anchor;
      const path = this.connectionPath(this.wire.port === 'output' ? anchor : point, this.wire.port === 'input' ? anchor : point);
      path.classList.add('pending');
      paths.push(path);
    }
    this.links.replaceChildren(...paths);
    this.root.dispatchEvent(new Event('canvas:change'));
  }

  connectionPath(a, b) {
    const distance = Math.max(60, Math.abs(b.x - a.x) / 2);
    const line = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    line.setAttribute('d', `M ${a.x} ${a.y} C ${a.x + distance} ${a.y}, ${b.x - distance} ${b.y}, ${b.x} ${b.y}`);
    line.setAttribute('marker-end', 'url(#canvas-arrow)');
    return line;
  }

  portPoint(id, side) {
    const entry = this.nodes.get(id);
    const port = entry.node.querySelector(`[data-port="${side}"]`);
    return { x: entry.x + port.offsetLeft + port.offsetWidth / 2, y: entry.y + port.offsetTop + port.offsetHeight / 2 };
  }

  setConnections(connections) {
    this.connections = connections;
    this.positionNodes();
  }

  startConnection(port, event) {
    const id = port.closest('.timeline-node').dataset.jobId;
    const side = port.dataset.port;
    if (this.wire) {
      const wire = this.wire;
      this.cancelConnection();
      if (wire.port !== side) this.proposeConnection(wire, { id, port: side });
      return;
    }
    this.wire = { id, port: side, pointerId: event?.pointerId, point: this.portPoint(id, side) };
    port.classList.add('is-connecting');
    if (event) this.viewport.setPointerCapture(event.pointerId);
    this.positionNodes();
  }

  proposeConnection(a, b) {
    this.root.dispatchEvent(new CustomEvent('canvas:connect', {
      detail: a.port === 'output' ? { from: a.id, to: b.id } : { from: b.id, to: a.id }
    }));
  }

  endConnection(event, commit) {
    const wire = this.wire;
    const port = document.elementFromPoint(event.clientX, event.clientY)?.closest('.node-port');
    if (commit && port && port.dataset.port === wire.port && port.closest('.timeline-node').dataset.jobId === wire.id) {
      wire.pointerId = null;
      if (this.viewport.hasPointerCapture(event.pointerId)) this.viewport.releasePointerCapture(event.pointerId);
      return;
    }
    this.cancelConnection();
    if (commit && port && port.dataset.port !== wire.port) {
      this.proposeConnection(wire, { id: port.closest('.timeline-node').dataset.jobId, port: port.dataset.port });
    }
  }

  cancelConnection() {
    const wire = this.wire;
    this.wire = null;
    if (!wire) return;
    if (wire.pointerId !== null && wire.pointerId !== undefined && this.viewport.hasPointerCapture(wire.pointerId)) this.viewport.releasePointerCapture(wire.pointerId);
    this.viewport.querySelectorAll('.node-port.is-connecting').forEach(port => port.classList.remove('is-connecting'));
    this.positionNodes();
  }

  bounds(entries = [...this.nodes.values()]) {
    const x = Math.min(...entries.map(entry => entry.x));
    const y = Math.min(...entries.map(entry => entry.y));
    return {
      x, y,
      width: Math.max(...entries.map(entry => entry.x + entry.node.offsetWidth)) - x,
      height: Math.max(...entries.map(entry => entry.y + entry.node.offsetHeight)) - y
    };
  }

  fit() {
    if (!this.nodes.size || !this.viewport.clientWidth || !this.viewport.clientHeight) return;
    this.view = fitView(this.bounds(), this.size());
    this.framed = true;
    this.lastSize = this.size();
    this.applyView();
  }

  focus(id, bottomSpace = 0) {
    const entry = this.nodes.get(id);
    if (!entry) return;
    const size = this.size();
    this.view = fitView(this.bounds([entry]), { width: size.width, height: Math.max(1, size.height - bottomSpace - 64) });
    this.view.y += 16;
    this.applyView();
  }

  worldPoint(point) {
    const rect = this.viewport.getBoundingClientRect();
    return { x: (point.x - rect.left - this.view.x) / this.view.scale, y: (point.y - rect.top - this.view.y) / this.view.scale };
  }

  moveTo(id, point, notify = true) {
    const entry = this.nodes.get(id);
    if (!entry) return;
    Object.assign(entry, point);
    this.positionNodes();
    if (notify) this.root.dispatchEvent(new Event('canvas:layout'));
  }

  zoom(scale, point = { x: this.viewport.clientWidth / 2, y: this.viewport.clientHeight / 2 }) {
    this.view = zoomAt(this.view, scale, point);
    this.applyView();
  }

  applyView() {
    const { x, y, scale } = this.view;
    this.world.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
    let spacing = 24 * scale;
    while (spacing < 16) spacing *= 4;
    while (spacing > 64) spacing /= 4;
    this.viewport.style.backgroundSize = `${spacing}px ${spacing}px`;
    this.viewport.style.backgroundPosition = `${x % spacing}px ${y % spacing}px`;
    this.controls.reset.textContent = `${Math.round(scale * 100)}%`;
    this.controls['zoom-out'].disabled = scale <= MIN_SCALE;
    this.controls['zoom-in'].disabled = scale >= MAX_SCALE;
    this.root.dispatchEvent(new Event('canvas:change'));
  }

  startDrag(event) {
    if (this.drag || !event.isPrimary || (event.button !== 0 && event.button !== 1)) return;
    const port = event.target.closest('.node-port');
    if (port) {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      port.focus({ preventScroll: true });
      this.startConnection(port, event);
      return;
    }
    this.cancelConnection();
    if (event.target.closest('.node-info, .node-info-tooltip, .node-delete')) return;
    const handle = event.target.closest('.canvas-drag, .timeline-card-heading, .timeline-placeholder');
    const pan = event.button === 1 || this.spaceHeld || !event.target.closest('.timeline-node');
    if (!pan && !handle) return;
    const entry = pan ? null : this.nodes.get(handle.closest('.timeline-node').dataset.jobId);
    event.preventDefault();
    event.stopPropagation();
    if (pan) this.viewport.focus({ preventScroll: true });
    else (handle.closest('button') || handle.querySelector('button') || handle).focus({ preventScroll: true });
    this.drag = {
      pointerId: event.pointerId, entry, clientX: event.clientX, clientY: event.clientY,
      x: entry ? entry.x : this.view.x, y: entry ? entry.y : this.view.y,
      moved: false, blank: pan && event.button === 0 && !this.spaceHeld
    };
    this.viewport.setPointerCapture(event.pointerId);
    this.viewport.classList.add('is-dragging');
    entry?.node.classList.add('is-moving');
  }

  moveDrag(event) {
    if (this.wire) {
      this.wire.point = this.worldPoint({ x: event.clientX, y: event.clientY });
      this.positionNodes();
      return;
    }
    const drag = this.drag;
    if (!drag || event.pointerId !== drag.pointerId) return;
    const dx = event.clientX - drag.clientX;
    const dy = event.clientY - drag.clientY;
    if (Math.hypot(dx, dy) > 4) drag.moved = true;
    if (!drag.moved) return;
    if (drag.entry) {
      drag.entry.x = drag.x + dx / this.view.scale;
      drag.entry.y = drag.y + dy / this.view.scale;
      this.positionNodes();
    } else {
      this.view.x = drag.x + dx;
      this.view.y = drag.y + dy;
      this.applyView();
    }
  }

  endDrag(select = false) {
    const drag = this.drag;
    this.drag = null;
    if (!drag) return;
    drag.entry?.node.classList.remove('is-moving');
    this.viewport.classList.remove('is-dragging');
    if (this.viewport.hasPointerCapture(drag.pointerId)) this.viewport.releasePointerCapture(drag.pointerId);
    if (drag.entry && drag.moved) this.root.dispatchEvent(new Event('canvas:layout'));
    if (select && !drag.moved) {
      if (drag.entry) this.root.dispatchEvent(new CustomEvent('canvas:select', { detail: drag.entry.node.dataset.jobId }));
      else if (drag.blank) this.root.dispatchEvent(new Event('canvas:blank'));
    }
  }

  releaseSpace() {
    this.spaceHeld = false;
    this.viewport.classList.remove('space-pan');
  }

  keydown(event) {
    if (event.key === 'Escape') { this.endDrag(); this.releaseSpace(); this.cancelConnection(); return; }
    if (this.drag) return;
    const handle = event.target.closest('.canvas-drag');
    if (event.target !== this.viewport && !handle) return;
    if (event.code === 'Space') {
      event.preventDefault();
      this.spaceHeld = true;
      this.viewport.classList.add('space-pan');
      return;
    }
    const direction = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
    if (direction) {
      event.preventDefault();
      if (handle) {
        const entry = this.nodes.get(handle.closest('.timeline-node').dataset.jobId);
        entry.x += direction[0] * (event.shiftKey ? 40 : 10);
        entry.y += direction[1] * (event.shiftKey ? 40 : 10);
        this.positionNodes();
        this.root.dispatchEvent(new Event('canvas:layout'));
      } else {
        this.view.x += direction[0] * 80;
        this.view.y += direction[1] * 80;
        this.applyView();
      }
    } else if (['+', '=', '-', '0', 'Home'].includes(event.key)) {
      event.preventDefault();
      if (event.key === 'Home') this.fit();
      else this.zoom(event.key === '0' ? 1 : this.view.scale * (event.key === '-' ? 0.8 : 1.25));
    }
  }
}

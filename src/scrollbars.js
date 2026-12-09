'use strict';

(() => {
  const selector = '.content, .history, .chat-history, #node-editor, .thinking-process pre, .progress-latest, .deployment-log, textarea';
  const areas = new Map();
  let frame = 0;
  let nextId = 0;

  function schedule() {
    if (!frame) frame = requestAnimationFrame(update);
  }

  const resize = new ResizeObserver(schedule);

  function attach(area) {
    const thumbs = ['vertical', 'horizontal'].map(axis => {
      const thumb = document.createElement('div');
      thumb.className = 'overlay-scrollbar';
      thumb.dataset.axis = axis;
      thumb.dataset.scrollArea = area.id || (area.id = `scroll-area-${++nextId}`);
      thumb.setAttribute('aria-hidden', 'true');
      document.body.append(thumb);
      let drag = null;
      thumb.addEventListener('pointerdown', event => {
        if (event.button !== 0) return;
        event.preventDefault();
        const vertical = axis === 'vertical';
        drag = {
          pointer: event.pointerId,
          start: vertical ? event.clientY : event.clientX,
          scroll: vertical ? area.scrollTop : area.scrollLeft,
          ratio: Number(thumb.dataset.ratio)
        };
        thumb.setPointerCapture(event.pointerId);
        thumb.classList.add('dragging');
        schedule();
      });
      thumb.addEventListener('pointermove', event => {
        if (!drag || drag.pointer !== event.pointerId) return;
        const vertical = axis === 'vertical';
        area[vertical ? 'scrollTop' : 'scrollLeft'] =
          drag.scroll + ((vertical ? event.clientY : event.clientX) - drag.start) * drag.ratio;
      });
      thumb.addEventListener('lostpointercapture', () => {
        drag = null;
        thumb.classList.remove('dragging');
        schedule();
      });
      thumb.addEventListener('pointerup', event => {
        if (thumb.hasPointerCapture(event.pointerId)) thumb.releasePointerCapture(event.pointerId);
      });
      return thumb;
    });
    areas.set(area, thumbs);
    resize.observe(area);
  }

  function update() {
    frame = 0;
    for (const [area, thumbs] of areas) {
      if (!area.isConnected) {
        thumbs.forEach(thumb => thumb.remove());
        resize.unobserve(area);
        areas.delete(area);
      }
    }
    for (const area of [document.scrollingElement, ...document.querySelectorAll(selector)]) {
      if (area && !areas.has(area)) attach(area);
    }
    for (const [area, thumbs] of areas) {
      const root = area === document.scrollingElement;
      const rect = root ? { left: 0, top: 0, right: innerWidth, bottom: innerHeight } : area.getBoundingClientRect();
      const style = getComputedStyle(area);
      const sidebar = area.id === 'history' ? area.closest('.workspace-sidebar') : null;
      const clip = { left: Math.max(0, rect.left), top: Math.max(0, rect.top),
        right: Math.min(innerWidth, sidebar ? sidebar.getBoundingClientRect().right - 2 : rect.right),
        bottom: Math.min(innerHeight, rect.bottom) };
      for (let parent = area.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
        const parentStyle = getComputedStyle(parent);
        const box = parent.getBoundingClientRect();
        if (parentStyle.overflowX !== 'visible') {
          clip.left = Math.max(clip.left, box.left);
          clip.right = Math.min(clip.right, box.right);
        }
        if (parentStyle.overflowY !== 'visible') {
          clip.top = Math.max(clip.top, box.top);
          clip.bottom = Math.min(clip.bottom, box.bottom);
        }
      }
      for (const thumb of thumbs) {
        const vertical = thumb.dataset.axis === 'vertical';
        const viewport = vertical ? area.clientHeight : area.clientWidth;
        const total = vertical ? area.scrollHeight : area.scrollWidth;
        const overflow = vertical ? style.overflowY : style.overflowX;
        const track = viewport - 4;
        const length = Math.min(track, Math.max(24, track * viewport / total));
        const range = total - viewport;
        const travel = track - length;
        const offset = travel * (vertical ? area.scrollTop : area.scrollLeft) / range;
        const left = vertical ? (sidebar ? rect.right + 6 : rect.right - (parseFloat(style.borderRightWidth) || 0) - 8) :
          rect.left + (parseFloat(style.borderLeftWidth) || 0) + 2 + offset;
        const top = vertical ? rect.top + (parseFloat(style.borderTopWidth) || 0) + 2 + offset :
          rect.bottom - (parseFloat(style.borderBottomWidth) || 0) - 8;
        const width = vertical ? 6 : length;
        const height = vertical ? length : 6;
        thumb.hidden = range <= 1 || travel <= 0 || (!root && !['auto', 'scroll'].includes(overflow)) ||
          !area.getClientRects().length || left >= clip.right || left + width <= clip.left || top >= clip.bottom || top + height <= clip.top;
        if (thumb.hidden) continue;
        Object.assign(thumb.style, {
          left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px`,
          clipPath: `inset(${Math.max(0, clip.top - top)}px ${Math.max(0, left + width - clip.right)}px ${Math.max(0, top + height - clip.bottom)}px ${Math.max(0, clip.left - left)}px)`
        });
        thumb.dataset.ratio = String(range / travel);
        thumb.classList.toggle('visible', (sidebar || area).matches(':hover') || thumb.matches(':hover') || thumb.classList.contains('dragging'));
      }
    }
  }

  new MutationObserver(records => {
    if (records.some(record => !record.target.closest?.('.overlay-scrollbar'))) schedule();
  }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'open'] });
  for (const event of ['scroll', 'input', 'pointerover', 'pointerout']) document.addEventListener(event, schedule, true);
  window.addEventListener('resize', schedule);
  schedule();
})();

import { noticeText } from './notices.mjs';

const $ = id => document.getElementById(id);

export class WorkspaceTree {
  constructor({ beforeChange, onOpen, workspace }) {
    this.beforeChange = beforeChange;
    this.onOpen = onOpen;
    this.workspace = workspace;
    this.dialog = $('workspace-dialog');
    this.selected = null;
    this.busy = false;
    $('directory-close').addEventListener('click', () => this.dialog.close());
    this.dialog.addEventListener('keydown', event => event.stopPropagation());
    this.dialog.addEventListener('cancel', event => { if (this.busy) event.preventDefault(); });
    $('directory-root').addEventListener('click', () => this.run(() => this.loadRoot(true)));
    $('directory-add').addEventListener('click', () => {
      $('directory-create-form').classList.toggle('hidden');
      if (!$('directory-create-form').classList.contains('hidden')) $('directory-name').focus();
    });
    $('directory-create-form').addEventListener('submit', event => {
      event.preventDefault();
      this.run(async () => {
        const parent = this.selected;
        const child = await window.mmax.createDirectory(parent.dataset.path, $('directory-name').value);
        await this.expand(parent, true);
        this.select([...parent.querySelector(':scope > ul').children].find(row => row.dataset.path === child.path));
        $('directory-create-form').classList.add('hidden');
        $('directory-name').value = '';
      });
    });
    $('directory-open').addEventListener('click', () => this.run(() => this.openSelected()));
    $('directory-delete').addEventListener('click', () => this.run(async () => {
      const selected = this.selected;
      const parent = selected.parentElement.closest('[role="treeitem"]');
      await this.beforeChange();
      const result = await window.mmax.deleteDirectory(selected.dataset.path);
      if (!result.removed) return;
      this.onOpen(result.state);
      await this.expand(parent, true);
      this.select(parent);
    }));
    $('directory-tree').addEventListener('keydown', event => {
      if (!this.selected || this.busy || !['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp', 'Enter', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const selected = this.selected;
      if (event.key === 'Enter') this.run(() => this.openSelected());
      else if (event.key === 'ArrowRight') this.run(async () => {
        if (selected.getAttribute('aria-expanded') !== 'true') await this.expand(selected);
        else if (selected.querySelector(':scope > ul > li')) this.select(selected.querySelector(':scope > ul > li'));
      });
      else if (event.key === 'ArrowLeft') {
        if (selected.getAttribute('aria-expanded') === 'true') this.collapse(selected);
        else if (selected.parentElement.closest('[role="treeitem"]')) this.select(selected.parentElement.closest('[role="treeitem"]'));
      } else {
        const visible = [...$('directory-tree').querySelectorAll('[role="treeitem"]')].filter(row => row.getClientRects().length);
        const index = visible.indexOf(selected);
        this.select(visible[event.key === 'Home' ? 0 : event.key === 'End' ? visible.length - 1
          : Math.max(0, Math.min(visible.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))]);
      }
    });
  }

  controls() {
    for (const button of this.dialog.querySelectorAll('button, input')) button.disabled = this.busy;
    $('directory-open').disabled = this.busy || !this.selected;
    $('directory-add').disabled = this.busy || !this.selected;
    $('directory-delete').disabled = this.busy || !this.selected || this.selected === $('directory-tree').firstElementChild;
    this.dialog.setAttribute('aria-busy', String(this.busy));
  }

  async run(callback) {
    if (this.busy) return;
    this.busy = true;
    $('directory-error').classList.add('hidden');
    this.controls();
    try { await callback(); }
    catch (error) {
      $('directory-error').textContent = noticeText(error.message);
      $('directory-error').classList.remove('hidden');
    } finally { this.busy = false; this.controls(); }
  }

  async open() {
    this.dialog.showModal();
    await this.run(() => this.loadRoot(false));
    if (this.selected) this.selected.focus();
  }

  async loadRoot(choose) {
    const root = await window.mmax.directoryRoot(choose);
    if (!root) return;
    const row = this.row(root);
    $('directory-root-path').textContent = root.path;
    $('directory-root-path').title = root.path;
    $('directory-tree').replaceChildren(row);
    this.children(row, root.children);
    this.select(row, false);
    const active = this.workspace()?.root;
    let cursor = row;
    while (active && cursor.dataset.path !== active) {
      const next = [...cursor.querySelector(':scope > ul').children].find(child =>
        active === child.dataset.path || active.startsWith(child.dataset.path + '/') || active.startsWith(child.dataset.path + '\\'));
      if (!next) break;
      await this.expand(next);
      cursor = next;
      this.select(cursor, false);
    }
  }

  row(directory) {
    const row = $('directory-row-template').content.firstElementChild.cloneNode(true);
    row.dataset.path = directory.path;
    row.querySelector('.directory-label').textContent = directory.name;
    row.querySelector('.directory-badge').classList.toggle('hidden', !directory.workspace);
    row.querySelector('.directory-row').title = directory.path;
    row.querySelector('.directory-row').addEventListener('click', () => { if (!this.busy) this.select(row); });
    row.querySelector('.directory-row').addEventListener('dblclick', event => {
      if (event.target.closest('.directory-expand') || this.busy) return;
      this.select(row);
      this.run(() => this.openSelected());
    });
    row.querySelector('.directory-expand').addEventListener('click', event => {
      event.stopPropagation();
      if (this.busy) return;
      this.select(row);
      if (row.getAttribute('aria-expanded') === 'true') this.collapse(row);
      else this.run(() => this.expand(row));
    });
    return row;
  }

  select(row, focus = true) {
    if (this.selected) { this.selected.setAttribute('aria-selected', 'false'); this.selected.tabIndex = -1; }
    this.selected = row;
    row.setAttribute('aria-selected', 'true');
    row.tabIndex = 0;
    $('directory-selected').textContent = row.dataset.path;
    if (focus) row.focus({ preventScroll: true });
    this.controls();
  }

  children(row, directories) {
    row.querySelector(':scope > ul').replaceChildren(...directories.map(directory => this.row(directory)));
    row.querySelector(':scope > ul').classList.remove('hidden');
    row.setAttribute('aria-expanded', 'true');
    row.querySelector('.directory-expand').setAttribute('aria-label', '折叠目录');
    row.dataset.loaded = 'true';
  }

  collapse(row) {
    row.setAttribute('aria-expanded', 'false');
    row.querySelector(':scope > ul').classList.add('hidden');
    row.querySelector('.directory-expand').setAttribute('aria-label', '展开目录');
  }

  async expand(row, refresh = false) {
    if (refresh || !row.dataset.loaded) this.children(row, (await window.mmax.listDirectories(row.dataset.path)).children);
    else {
      row.setAttribute('aria-expanded', 'true');
      row.querySelector(':scope > ul').classList.remove('hidden');
      row.querySelector('.directory-expand').setAttribute('aria-label', '折叠目录');
    }
  }

  async openSelected() {
    await this.beforeChange();
    this.onOpen(await window.mmax.openDirectory(this.selected.dataset.path));
    this.dialog.close();
  }
}

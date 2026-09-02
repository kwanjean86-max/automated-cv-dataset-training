/*
 * DirBrowser — a Windows-Explorer-style folder picker rendered in the page.
 *
 * The browser sandbox can't return an absolute path from a native dialog,
 * so this modal navigates the *server's* filesystem via /api/fs/list and
 * hands the chosen absolute path back to the caller.
 *
 * Usage:
 *   DirBrowser.open({
 *     initialPath: 'C:\\data',        // optional; falls back to home
 *     onSelect: (path) => { ... },    // called with the absolute path
 *   });
 */
window.DirBrowser = (() => {
  const LIST_URL = '/api/fs/list';
  const MKDIR_URL = '/api/fs/mkdir';

  const FOLDER_ICON =
    '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">' +
    '<path fill="#ffca5f" d="M10 4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h6z"/>' +
    '<path fill="#ffb52e" d="M2 9h20v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V9z"/></svg>';
  const DRIVE_ICON =
    '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">' +
    '<rect x="2" y="8" width="20" height="9" rx="2" fill="#9aa4b2"/>' +
    '<circle cx="18.2" cy="12.5" r="1.4" fill="#dfe4ea"/></svg>';
  const PLACE_ICON =
    '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">' +
    '<path fill="#4c8ede" d="M10 4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h6z"/></svg>';
  const FILE_ICON =
    '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">' +
    '<path fill="#7c8aa0" d="M6 2h8l4 4v16a0 0 0 0 1 0 0H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2z"/>' +
    '<path fill="#aeb8c7" d="M14 2l4 4h-4z"/></svg>';

  let overlay = null;
  let els = {};

  let sep = '/';
  let currentPath = '';
  let parentPath = null;
  let selectedPath = null;
  let selectedName = '';
  let selectedIsFile = false;
  let pickFiles = null;   // array of extensions when picking a file, else null
  let backStack = [];
  let fwdStack = [];
  let onSelectCb = null;
  let sidebarBuilt = false;

  // ---------- DOM ----------

  function buildDom() {
    overlay = document.createElement('div');
    overlay.className = 'dbx-overlay';
    overlay.hidden = true;
    overlay.innerHTML = `
      <div class="dbx-window" role="dialog" aria-modal="true" aria-label="Select folder">
        <div class="dbx-titlebar">
          <span class="dbx-title">${FOLDER_ICON} <span class="dbx-title-text">Select Folder</span></span>
          <button class="dbx-x" type="button" title="Close" aria-label="Close">&#10005;</button>
        </div>
        <div class="dbx-toolbar">
          <button class="dbx-nav dbx-back" type="button" title="Back" aria-label="Back">&#8592;</button>
          <button class="dbx-nav dbx-fwd" type="button" title="Forward" aria-label="Forward">&#8594;</button>
          <button class="dbx-nav dbx-up" type="button" title="Up one level" aria-label="Up one level">&#8593;</button>
          <div class="dbx-crumbs" title="Click a folder name to jump to it"></div>
        </div>
        <div class="dbx-body">
          <div class="dbx-sidebar">
            <div class="dbx-side-head">Quick access</div>
            <div class="dbx-side-places"></div>
            <div class="dbx-side-head dbx-side-head--pc" hidden>This PC</div>
            <div class="dbx-side-drives"></div>
          </div>
          <div class="dbx-main" tabindex="0"></div>
        </div>
        <div class="dbx-status" hidden></div>
        <div class="dbx-footer">
          <span class="dbx-folder-lbl">Folder:</span>
          <span class="dbx-folder-name"></span>
          <button class="dbx-btn dbx-newfolder" type="button">New folder</button>
          <button class="dbx-btn dbx-btn--primary dbx-select" type="button">Select Folder</button>
          <button class="dbx-btn dbx-cancel" type="button">Cancel</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);

    els = {
      win: overlay.querySelector('.dbx-window'),
      close: overlay.querySelector('.dbx-x'),
      back: overlay.querySelector('.dbx-back'),
      fwd: overlay.querySelector('.dbx-fwd'),
      up: overlay.querySelector('.dbx-up'),
      crumbs: overlay.querySelector('.dbx-crumbs'),
      places: overlay.querySelector('.dbx-side-places'),
      pcHead: overlay.querySelector('.dbx-side-head--pc'),
      drives: overlay.querySelector('.dbx-side-drives'),
      main: overlay.querySelector('.dbx-main'),
      status: overlay.querySelector('.dbx-status'),
      titleText: overlay.querySelector('.dbx-title-text'),
      folderName: overlay.querySelector('.dbx-folder-name'),
      newFolder: overlay.querySelector('.dbx-newfolder'),
      select: overlay.querySelector('.dbx-select'),
      cancel: overlay.querySelector('.dbx-cancel'),
    };

    els.close.addEventListener('click', close);
    els.cancel.addEventListener('click', close);
    els.back.addEventListener('click', goBack);
    els.fwd.addEventListener('click', goForward);
    els.up.addEventListener('click', () => { if (parentPath) navigate(parentPath); });
    els.select.addEventListener('click', confirmSelection);
    els.newFolder.addEventListener('click', createFolder);
    overlay.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') close();
      if (e.key === 'Enter' && document.activeElement !== els.newFolder) confirmSelection();
    });
  }

  // ---------- Server ----------

  async function fetchDir(path) {
    const res = await fetch(LIST_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path, exts: pickFiles || [] }),
    });
    return res.json();
  }

  async function navigate(path, { push = true, fallbackToHome = false } = {}) {
    setStatus('');
    let data;
    try {
      data = await fetchDir(path);
    } catch (err) {
      setStatus('Could not reach the server.');
      return;
    }
    if (!data.ok) {
      // The typed path may not exist yet — start the picker at home instead.
      if (fallbackToHome && path) {
        navigate('', { push: false });
        return;
      }
      setStatus(data.error || 'Could not open that folder.');
      return;
    }

    if (push && currentPath && currentPath !== data.path) {
      backStack.push(currentPath);
      fwdStack = [];
    }
    currentPath = data.path;
    parentPath = data.parent;
    sep = data.sep;
    selectedPath = null;
    selectedName = '';
    selectedIsFile = false;

    renderCrumbs(data.path);
    if (!sidebarBuilt) {
      renderSidebar(data);
      sidebarBuilt = true;
    }
    renderList(data.entries, data.files || []);
    updateNavButtons();
    updateFooter();
  }

  // ---------- Rendering ----------

  function renderCrumbs(path) {
    els.crumbs.innerHTML = '';
    const parts = path.split(sep).filter(Boolean);
    // On Windows "C:" alone isn't a valid path — jump targets need the slash.
    let acc = '';
    const targets = parts.map((part, i) => {
      acc = i === 0 ? part + sep : acc + (acc.endsWith(sep) ? '' : sep) + part;
      return acc;
    });
    if (sep === '/') {
      addCrumb('This PC', '/');
    }
    parts.forEach((part, i) => {
      if (i > 0 || sep === '/') {
        const chev = document.createElement('span');
        chev.className = 'dbx-crumb-sep';
        chev.textContent = '›';
        els.crumbs.appendChild(chev);
      }
      addCrumb(part, targets[i]);
    });
    els.crumbs.scrollLeft = els.crumbs.scrollWidth;
  }

  function addCrumb(label, target) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'dbx-crumb';
    btn.textContent = label;
    btn.addEventListener('click', () => navigate(target));
    els.crumbs.appendChild(btn);
  }

  function renderSidebar(data) {
    els.places.innerHTML = '';
    (data.places || []).forEach((p) => els.places.appendChild(sideItem(PLACE_ICON, p)));
    els.drives.innerHTML = '';
    const drives = data.drives || [];
    els.pcHead.hidden = drives.length === 0;
    drives.forEach((d) => els.drives.appendChild(sideItem(DRIVE_ICON, d)));
  }

  function sideItem(icon, entry) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'dbx-side-item';
    btn.innerHTML = `${icon}<span></span>`;
    btn.querySelector('span').textContent = entry.name;
    btn.title = entry.path;
    btn.addEventListener('click', () => navigate(entry.path));
    return btn;
  }

  function renderList(entries, files) {
    els.main.innerHTML = '';
    files = files || [];
    if (!entries.length && !files.length) {
      const empty = document.createElement('div');
      empty.className = 'dbx-empty';
      empty.textContent = pickFiles
        ? 'No matching files or subfolders here.'
        : 'This folder has no subfolders. Click "Select Folder" to use it.';
      els.main.appendChild(empty);
      return;
    }

    const selectRow = (row, path, name, isFile) => {
      els.main.querySelectorAll('.dbx-row.is-selected').forEach((r) => r.classList.remove('is-selected'));
      row.classList.add('is-selected');
      selectedPath = path;
      selectedName = name;
      selectedIsFile = isFile;
      updateFooter();
    };

    entries.forEach((entry) => {
      const row = document.createElement('div');
      row.className = 'dbx-row';
      row.innerHTML = `${FOLDER_ICON}<span class="dbx-row-name"></span>`;
      row.querySelector('.dbx-row-name').textContent = entry.name;
      row.title = entry.path;
      row.addEventListener('click', () => selectRow(row, entry.path, entry.name, false));
      row.addEventListener('dblclick', () => navigate(entry.path));
      els.main.appendChild(row);
    });

    // Files only appear in file-pick mode.
    files.forEach((file) => {
      const row = document.createElement('div');
      row.className = 'dbx-row dbx-row--file';
      row.innerHTML = `${FILE_ICON}<span class="dbx-row-name"></span>`;
      row.querySelector('.dbx-row-name').textContent = file.name;
      row.title = file.path;
      row.addEventListener('click', () => selectRow(row, file.path, file.name, true));
      row.addEventListener('dblclick', confirmSelection);
      els.main.appendChild(row);
    });
  }

  function updateNavButtons() {
    els.back.disabled = backStack.length === 0;
    els.fwd.disabled = fwdStack.length === 0;
    els.up.disabled = !parentPath;
  }

  function updateFooter() {
    els.folderName.textContent = selectedName || lastSegment(currentPath);
  }

  function lastSegment(path) {
    const parts = path.split(sep).filter(Boolean);
    return parts.length ? parts[parts.length - 1] : path;
  }

  function setStatus(msg) {
    els.status.textContent = msg;
    els.status.hidden = !msg;
  }

  // ---------- Actions ----------

  function goBack() {
    if (!backStack.length) return;
    fwdStack.push(currentPath);
    navigate(backStack.pop(), { push: false });
  }

  function goForward() {
    if (!fwdStack.length) return;
    backStack.push(currentPath);
    navigate(fwdStack.pop(), { push: false });
  }

  async function createFolder() {
    const name = window.prompt('Name for the new folder:', 'New folder');
    if (name === null) return;
    let data;
    try {
      const res = await fetch(MKDIR_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: currentPath, name }),
      });
      data = await res.json();
    } catch (err) {
      setStatus('Could not reach the server.');
      return;
    }
    if (!data.ok) {
      setStatus(data.error || 'Could not create the folder.');
      return;
    }
    navigate(currentPath, { push: false });
  }

  function confirmSelection() {
    // In file-pick mode you must actually choose a file.
    if (pickFiles && !selectedIsFile) {
      setStatus('Select a video file, or double-click one.');
      return;
    }
    const path = selectedPath || currentPath;
    const cb = onSelectCb;
    close();
    if (cb) cb(path);
  }

  function close() {
    overlay.hidden = true;
    onSelectCb = null;
  }

  // ---------- Public API ----------

  function open({ initialPath = '', onSelect = null, pickFiles: exts = null } = {}) {
    if (!overlay) buildDom();
    onSelectCb = onSelect;
    pickFiles = (exts && exts.length) ? exts.map((e) => e.toLowerCase()) : null;
    els.titleText.textContent = pickFiles ? 'Select File' : 'Select Folder';
    els.select.textContent = pickFiles ? 'Select' : 'Select Folder';
    els.newFolder.style.display = pickFiles ? 'none' : '';
    backStack = [];
    fwdStack = [];
    currentPath = '';
    overlay.hidden = false;
    els.win.focus?.();
    els.main.focus();
    navigate(initialPath || '', { push: false, fallbackToHome: true });
  }

  return { open, close };
})();

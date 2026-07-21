(() => {
  const WORKSPACE_BASE = window.WORKSPACE_BASE || '/datasets';
  const dsName = document.getElementById('dsName');
  const dsClasses = document.getElementById('dsClasses');
  const dsCreateHint = document.getElementById('dsCreateHint');
  const btnCreateDataset = document.getElementById('btnCreateDataset');
  const dsGrid = document.getElementById('dsGrid');
  const dsEmpty = document.getElementById('dsEmpty');

  // Dataset Studio-only toolbar (absent on the Training Mode pages).
  const dsFilter = document.getElementById('dsFilter');
  const dsSort = document.getElementById('dsSort');
  const btnSelectMode = document.getElementById('btnSelectMode');
  const btnDeleteSelected = document.getElementById('btnDeleteSelected');
  const dsListError = document.getElementById('dsListError');

  let allDatasets = [];
  let filterMode = 'all';
  let sortMode = 'name';
  let selecting = false;
  const selectedNames = new Set();

  async function loadDatasets() {
    const res = await fetch('/api/datasets');
    const data = await res.json();
    allDatasets = (data.ok && data.datasets) || [];
    renderDatasets();
  }

  function visibleDatasets() {
    let list = allDatasets;
    if (filterMode !== 'all') {
      list = list.filter((ds) => (ds.capture_mode || 'video') === filterMode);
    }
    const byName = (a, b) => a.name.localeCompare(b.name);
    const created = (ds) => Date.parse(ds.created_at || 0) || 0;
    list = [...list];
    if (sortMode === 'name') list.sort(byName);
    else if (sortMode === 'newest') list.sort((a, b) => created(b) - created(a) || byName(a, b));
    else if (sortMode === 'oldest') list.sort((a, b) => created(a) - created(b) || byName(a, b));
    else if (sortMode === 'type') {
      list.sort((a, b) =>
        (a.capture_mode || 'video').localeCompare(b.capture_mode || 'video') || byName(a, b));
    }
    return list;
  }

  function renderDatasets() {
    const datasets = visibleDatasets();
    dsGrid.innerHTML = '';
    dsGrid.classList.toggle('is-selecting', selecting);

    if (!datasets.length) {
      const empty = document.createElement('p');
      empty.className = 'clip-log-empty';
      empty.textContent = allDatasets.length
        ? `No ${filterMode === 'snapshot' ? 'snapshot' : 'video'} datasets.`
        : dsEmpty.textContent;
      dsGrid.appendChild(empty);
      updateDeleteButton();
      return;
    }

    datasets.forEach((ds) => {
      const card = document.createElement('a');
      card.className = 'mode-card ds-card';
      card.href = `${WORKSPACE_BASE}/${encodeURIComponent(ds.name)}`;
      const counts = ds.counts || {};
      const isSnapshot = ds.capture_mode === 'snapshot';
      card.innerHTML = `
        <span class="ds-check" aria-hidden="true"></span>
        <span class="ds-tag ${isSnapshot ? 'ds-tag--snapshot' : 'ds-tag--video'}"
              title="${isSnapshot ? 'Built from still snapshots' : 'Built from recorded video clips'}">
          ${isSnapshot ? '📷 Snapshots' : '🎬 Video'}
        </span>
        <h3></h3>
        <p class="ds-card-classes"></p>
        <p class="field-hint">
          ${counts.images_train || 0} train / ${counts.images_val || 0} val labeled
          &middot; ${counts.frames_pending || 0} pending &middot; ${(ds.models || []).length} model(s)
        </p>
        <span class="mode-card-cta">Open workspace →</span>
      `;
      card.querySelector('h3').textContent = ds.name;
      card.querySelector('.ds-card-classes').textContent = ds.classes.join(', ');
      if (selectedNames.has(ds.name)) card.classList.add('is-checked');
      card.addEventListener('click', (e) => {
        if (!selecting) return;
        e.preventDefault();
        if (selectedNames.has(ds.name)) selectedNames.delete(ds.name);
        else selectedNames.add(ds.name);
        card.classList.toggle('is-checked', selectedNames.has(ds.name));
        updateDeleteButton();
      });
      dsGrid.appendChild(card);
    });
    updateDeleteButton();
  }

  function updateDeleteButton() {
    if (!btnDeleteSelected) return;
    btnDeleteSelected.hidden = !selecting;
    btnDeleteSelected.disabled = selectedNames.size === 0;
    btnDeleteSelected.textContent = selectedNames.size
      ? `Delete selected (${selectedNames.size})`
      : 'Delete selected';
  }

  function showListError(message) {
    if (!dsListError) return;
    dsListError.textContent = message;
    dsListError.hidden = !message;
  }

  if (dsFilter) {
    dsFilter.addEventListener('click', (e) => {
      const chip = e.target.closest('.ds-chip');
      if (!chip) return;
      filterMode = chip.dataset.filter;
      dsFilter.querySelectorAll('.ds-chip').forEach((c) => c.classList.toggle('is-active', c === chip));
      renderDatasets();
    });
  }

  if (dsSort) {
    dsSort.addEventListener('change', () => {
      sortMode = dsSort.value;
      renderDatasets();
    });
  }

  if (btnSelectMode) {
    btnSelectMode.addEventListener('click', () => {
      selecting = !selecting;
      btnSelectMode.textContent = selecting ? 'Cancel' : 'Select…';
      if (!selecting) selectedNames.clear();
      showListError('');
      renderDatasets();
    });
  }

  if (btnDeleteSelected) {
    btnDeleteSelected.addEventListener('click', async () => {
      const names = [...selectedNames];
      if (!names.length) return;
      const ok = window.confirm(
        `Delete ${names.length} dataset${names.length === 1 ? '' : 's'} (${names.join(', ')})?\n\n` +
        'This permanently removes their clips, frames, labels, and trained models.',
      );
      if (!ok) return;
      btnDeleteSelected.disabled = true;
      showListError('');
      const failures = [];
      for (const name of names) {
        try {
          const res = await fetch(`/api/datasets/${encodeURIComponent(name)}`, { method: 'DELETE' });
          const data = await res.json();
          if (data.ok) selectedNames.delete(name);
          else failures.push(`${name}: ${data.error || 'unknown error'}`);
        } catch (err) {
          failures.push(`${name}: could not reach the server`);
        }
      }
      if (failures.length) {
        showListError(`Could not delete — ${failures.join(' · ')}`);
      } else {
        selecting = false;
        btnSelectMode.textContent = 'Select…';
      }
      await loadDatasets();
    });
  }

  // The Dataset Studio page is list-only; creation lives on the Training
  // Mode pages, which are the only ones that render these fields.
  if (btnCreateDataset) btnCreateDataset.addEventListener('click', async () => {
    const name = dsName.value.trim();
    const classes = dsClasses.value.split(',').map((c) => c.trim()).filter(Boolean);
    if (!name || !classes.length) {
      dsCreateHint.textContent = 'Enter a name and at least one class.';
      dsCreateHint.className = 'field-hint is-error';
      return;
    }
    btnCreateDataset.disabled = true;
    const studyTypeEl = document.getElementById('dsStudyType');
    try {
      const res = await fetch('/api/datasets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name,
          classes,
          capture_mode: window.DATASET_CREATE_MODE || 'video',
          study_type: studyTypeEl ? studyTypeEl.value : '',
        }),
      });
      const data = await res.json();
      if (data.ok) {
        window.location.href = `${WORKSPACE_BASE}/${encodeURIComponent(data.dataset.name)}`;
      } else {
        dsCreateHint.textContent = data.error || 'Could not create that dataset.';
        dsCreateHint.className = 'field-hint is-error';
      }
    } catch (err) {
      dsCreateHint.textContent = 'Could not reach the server.';
      dsCreateHint.className = 'field-hint is-error';
    } finally {
      btnCreateDataset.disabled = false;
    }
  });

  loadDatasets();
})();

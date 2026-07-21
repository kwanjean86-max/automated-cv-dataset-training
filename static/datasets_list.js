(() => {
  const WORKSPACE_BASE = window.WORKSPACE_BASE || '/datasets';
  const dsName = document.getElementById('dsName');
  const dsClasses = document.getElementById('dsClasses');
  const dsCreateHint = document.getElementById('dsCreateHint');
  const btnCreateDataset = document.getElementById('btnCreateDataset');
  const dsGrid = document.getElementById('dsGrid');
  const dsEmpty = document.getElementById('dsEmpty');

  async function loadDatasets() {
    const res = await fetch('/api/datasets');
    const data = await res.json();
    renderDatasets(data.datasets || []);
  }

  function renderDatasets(datasets) {
    dsGrid.innerHTML = '';
    if (!datasets.length) {
      dsGrid.appendChild(dsEmpty);
      return;
    }
    datasets.forEach((ds) => {
      const card = document.createElement('a');
      card.className = 'mode-card ds-card';
      card.href = `${WORKSPACE_BASE}/${encodeURIComponent(ds.name)}`;
      const counts = ds.counts || {};
      const isSnapshot = ds.capture_mode === 'snapshot';
      card.innerHTML = `
        <span class="ds-tag ${isSnapshot ? 'ds-tag--snapshot' : 'ds-tag--video'}"
              title="${isSnapshot ? 'Built from still snapshots' : 'Built from recorded video clips'}">
          ${isSnapshot ? '📷 Snapshots' : '🎬 Video'}
        </span>
        <h3>${ds.name}</h3>
        <p>${ds.classes.join(', ')}</p>
        <p class="field-hint">
          ${counts.images_train || 0} train / ${counts.images_val || 0} val labeled
          &middot; ${counts.frames_pending || 0} pending &middot; ${(ds.models || []).length} model(s)
        </p>
        <span class="mode-card-cta">Open workspace →</span>
      `;
      dsGrid.appendChild(card);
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
    try {
      const res = await fetch('/api/datasets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, classes, capture_mode: window.DATASET_CREATE_MODE || 'video' }),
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

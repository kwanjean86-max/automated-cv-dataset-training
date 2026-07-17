(() => {
  const video = document.getElementById('preview');
  const frame = document.getElementById('frame');
  const overlay = document.getElementById('overlay');
  const octx = overlay.getContext('2d');
  const cameraStatus = document.getElementById('cameraStatus');
  const cameraSelect = document.getElementById('cameraSelect');
  const btnCamera = document.getElementById('btnCamera');
  const btnDetect = document.getElementById('btnDetect');
  const datasetSelect = document.getElementById('datasetSelect');
  const modelSelect = document.getElementById('modelSelect');
  const detectionList = document.getElementById('detectionList');
  const detectionEmpty = document.getElementById('detectionEmpty');
  const inferStatus = document.getElementById('inferStatus');
  const confRange = document.getElementById('confRange');
  const confValue = document.getElementById('confValue');

  confRange.addEventListener('input', () => {
    confValue.textContent = `${confRange.value}%`;
  });

  let stream = null;
  let detecting = false;
  let captureCanvas = document.createElement('canvas');
  let loopHandle = null;
  let inFlight = false;

  // ---------- Camera ----------

  CameraKit.watchDeviceChanges(cameraSelect);
  CameraKit.refreshCameraList(cameraSelect);

  btnCamera.addEventListener('click', async () => {
    if (stream) {
      stopDetecting();
      CameraKit.stopCamera(stream);
      stream = null;
      video.srcObject = null;
      frame.classList.remove('is-active');
      cameraStatus.innerHTML = '<span class="dot dot--off"></span> Camera off';
      btnCamera.textContent = 'Turn on camera';
      btnDetect.disabled = true;
      return;
    }
    try {
      stream = await CameraKit.startCamera({ deviceId: cameraSelect.value, audio: false });
      video.srcObject = stream;
      frame.classList.add('is-active');
      cameraStatus.innerHTML = '<span class="dot dot--on"></span> Camera on';
      btnCamera.textContent = 'Turn off camera';
      btnDetect.disabled = !datasetSelect.value;
      CameraKit.refreshCameraList(cameraSelect);
    } catch (err) {
      cameraStatus.innerHTML = '<span class="dot dot--off"></span> Camera access denied';
      alert('Could not access the camera: ' + err.message);
    }
  });

  // ---------- Dataset / model selection ----------

  async function loadDatasets() {
    const res = await fetch('/api/datasets');
    const data = await res.json();
    const withModels = (data.datasets || []).filter((d) => (d.models || []).length > 0);
    datasetSelect.innerHTML = '';
    if (!withModels.length) {
      datasetSelect.innerHTML = '<option value="">No trained models yet</option>';
      modelSelect.innerHTML = '';
      return;
    }
    withModels.forEach((d) => {
      const opt = document.createElement('option');
      opt.value = d.name;
      opt.textContent = d.name;
      opt.dataset.models = JSON.stringify(d.models);
      datasetSelect.appendChild(opt);
    });
    populateModels();
  }

  function populateModels() {
    const opt = datasetSelect.selectedOptions[0];
    modelSelect.innerHTML = '';
    if (!opt || !opt.value) return;
    const models = JSON.parse(opt.dataset.models || '[]');
    models.forEach((m) => {
      const o = document.createElement('option');
      o.value = m.run_name;
      o.textContent = m.run_name;
      modelSelect.appendChild(o);
    });
    modelSelect.value = models.length ? models[models.length - 1].run_name : '';
    btnDetect.disabled = !stream || !datasetSelect.value;
  }

  datasetSelect.addEventListener('change', populateModels);

  // ---------- Detection loop ----------

  btnDetect.addEventListener('click', () => {
    if (detecting) {
      stopDetecting();
    } else {
      startDetecting();
    }
  });

  function startDetecting() {
    detecting = true;
    btnDetect.textContent = 'Stop detecting';
    setInferStatus('');
    resizeOverlay();
    loopHandle = setInterval(captureAndInfer, 400);
  }

  function stopDetecting() {
    detecting = false;
    btnDetect.textContent = 'Start detecting';
    clearInterval(loopHandle);
    loopHandle = null;
    octx.clearRect(0, 0, overlay.width, overlay.height);
  }

  function resizeOverlay() {
    overlay.width = video.videoWidth || video.clientWidth;
    overlay.height = video.videoHeight || video.clientHeight;
  }

  async function captureAndInfer() {
    if (inFlight || !stream || !video.videoWidth) return;
    inFlight = true;
    try {
      captureCanvas.width = video.videoWidth;
      captureCanvas.height = video.videoHeight;
      const cctx = captureCanvas.getContext('2d');
      cctx.drawImage(video, 0, 0, captureCanvas.width, captureCanvas.height);

      const blob = await new Promise((resolve) => captureCanvas.toBlob(resolve, 'image/jpeg', 0.8));
      if (!blob) return;

      const form = new FormData();
      form.append('image', blob, 'frame.jpg');
      form.append('dataset', datasetSelect.value);
      form.append('run_name', modelSelect.value);
      form.append('conf', (confRange.value / 100).toString());

      const res = await fetch('/api/infer', { method: 'POST', body: form });
      const data = await res.json();
      if (data.ok) {
        drawDetections(data.detections);
        if (!data.detections.length && data.top_conf != null) {
          setInferStatus(
            `Model's best guess is ${(data.top_conf * 100).toFixed(0)}% — below the ${confRange.value}% threshold. ` +
            'Lower the slider to see it, or train with more labeled images/epochs.',
            'info',
          );
        } else if (!data.detections.length && data.top_conf == null) {
          setInferStatus('Model found no candidates at all in this frame (even at 5% confidence).', 'info');
        } else {
          setInferStatus('');
        }
      } else {
        // A server-side failure (e.g. the model can't be loaded) will fail
        // on every frame — stop the loop and show the reason instead of
        // silently drawing nothing.
        stopDetecting();
        setInferStatus(data.error || 'Detection failed on the server (see the app.py terminal).');
      }
    } catch (err) {
      // Transient network hiccups shouldn't stop the loop; just skip a frame.
      setInferStatus('Could not reach the server — is app.py still running?');
    } finally {
      inFlight = false;
    }
  }

  function setInferStatus(message, kind = 'error') {
    inferStatus.textContent = message;
    inferStatus.className = message && kind === 'error' ? 'field-hint is-error' : 'field-hint';
  }

  function drawDetections(detections) {
    resizeOverlay();
    octx.clearRect(0, 0, overlay.width, overlay.height);
    octx.lineWidth = 3;
    octx.font = '15px monospace';

    detectionList.innerHTML = '';
    if (!detections.length) {
      detectionList.appendChild(detectionEmpty);
    }

    detections.forEach((d) => {
      const x = d.x * overlay.width;
      const y = d.y * overlay.height;
      const w = d.width * overlay.width;
      const h = d.height * overlay.height;
      octx.strokeStyle = '#e11d48';
      octx.strokeRect(x, y, w, h);
      const label = `${d.label} ${(d.confidence * 100).toFixed(0)}%`;
      const textWidth = octx.measureText(label).width;
      octx.fillStyle = '#e11d48';
      octx.fillRect(x, Math.max(0, y - 20), textWidth + 10, 20);
      octx.fillStyle = '#fff';
      octx.fillText(label, x + 5, Math.max(14, y - 5));

      const li = document.createElement('li');
      li.className = 'clip-item';
      li.innerHTML = `<span class="clip-item-name">${d.label}</span><span class="clip-item-meta">${(d.confidence * 100).toFixed(0)}% confidence</span>`;
      detectionList.appendChild(li);
    });
  }

  loadDatasets();
})();

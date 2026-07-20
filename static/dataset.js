(() => {
  const DATASET_NAME = window.DATASET_NAME;
  const DATASET_CLASSES = window.DATASET_CLASSES || [];
  const apiBase = `/api/datasets/${encodeURIComponent(DATASET_NAME)}`;

  // ---------- Tabs ----------

  const tabs = document.querySelectorAll('.ds-tab');
  const panels = document.querySelectorAll('.ds-tab-panel');
  tabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      tabs.forEach((t) => t.classList.remove('is-active'));
      tab.classList.add('is-active');
      panels.forEach((p) => { p.hidden = p.dataset.panel !== tab.dataset.tab; });
      if (tab.dataset.tab === 'label') loadNextFrame();
      if (tab.dataset.tab === 'train') loadModels();
    });
  });

  // ---------- Capture tab (video recording OR snapshot burst) ----------

  const CAPTURE_MODE = window.CAPTURE_MODE || 'video';
  const video = document.getElementById('preview');
  const frame = document.getElementById('frame');
  const cameraStatus = document.getElementById('cameraStatus');
  const cameraSelect = document.getElementById('cameraSelect');
  const btnCamera = document.getElementById('btnCamera');
  const hudTime = document.getElementById('hudTime');
  const clipLog = document.getElementById('clipLog');
  const clipLogEmpty = document.getElementById('clipLogEmpty');

  let stream = null;
  let captureBusy = false; // recording in progress OR snapshot burst running

  CameraKit.watchDeviceChanges(cameraSelect);
  CameraKit.refreshCameraList(cameraSelect);

  btnCamera.addEventListener('click', async () => {
    if (stream) {
      turnOffCamera();
      return;
    }
    try {
      stream = await CameraKit.startCamera({
        deviceId: cameraSelect.value,
        audio: CAPTURE_MODE === 'video',
      });
      video.srcObject = stream;
      frame.classList.add('is-active');
      cameraStatus.innerHTML = '<span class="dot dot--on"></span> Camera on';
      btnCamera.textContent = 'Turn off camera';
      onCameraReady(true);
      CameraKit.refreshCameraList(cameraSelect);
    } catch (err) {
      cameraStatus.innerHTML = '<span class="dot dot--off"></span> Camera access denied';
      alert('Could not access the camera: ' + err.message);
    }
  });

  function turnOffCamera() {
    if (captureBusy) {
      alert('Finish or cancel the current capture before turning off the camera.');
      return;
    }
    CameraKit.stopCamera(stream);
    stream = null;
    video.srcObject = null;
    frame.classList.remove('is-active');
    cameraStatus.innerHTML = '<span class="dot dot--off"></span> Camera off';
    btnCamera.textContent = 'Turn on camera';
    onCameraReady(false);
  }

  function addToLog(name, meta) {
    if (clipLogEmpty.parentNode) clipLogEmpty.remove();
    const li = document.createElement('li');
    li.className = 'clip-item';
    li.innerHTML = `<span class="clip-item-name">${name}</span><span class="clip-item-meta">${meta}</span>`;
    clipLog.prepend(li);
  }

  let onCameraReady = () => {};

  if (CAPTURE_MODE === 'snapshot') {
    // ----- Snapshot burst: stills go straight into the labeling queue -----
    const btnCapture = document.getElementById('btnCapture');
    const btnCancel = document.getElementById('btnCancel');
    const btnGoLabel = document.getElementById('btnGoLabel');
    const snapCount = document.getElementById('snapCount');
    const snapInterval = document.getElementById('snapInterval');
    const captureCanvas = document.createElement('canvas');
    let cancelRequested = false;

    btnGoLabel.addEventListener('click', () => {
      btnGoLabel.hidden = true;
      document.querySelector('.ds-tab[data-tab="label"]').click();
    });

    onCameraReady = (ready) => { btnCapture.disabled = !ready; };

    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    function takeSnapshotBlob() {
      captureCanvas.width = video.videoWidth;
      captureCanvas.height = video.videoHeight;
      captureCanvas.getContext('2d').drawImage(video, 0, 0, captureCanvas.width, captureCanvas.height);
      return new Promise((resolve) => captureCanvas.toBlob(resolve, 'image/jpeg', 0.92));
    }

    btnCapture.addEventListener('click', async () => {
      if (!stream || captureBusy) return;
      const total = Math.max(1, Math.min(500, parseInt(snapCount.value, 10) || 10));
      const intervalMs = Math.max(200, Math.round((parseFloat(snapInterval.value) || 1) * 1000));
      const now = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const batch = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;

      captureBusy = true;
      cancelRequested = false;
      btnCapture.disabled = true;
      btnCancel.disabled = false;
      btnCamera.disabled = true;
      btnGoLabel.hidden = true;

      let saved = 0;
      let failed = 0;
      for (let i = 1; i <= total; i++) {
        if (cancelRequested) break;
        hudTime.textContent = `${i} / ${total}`;
        try {
          const blob = await takeSnapshotBlob();
          const form = new FormData();
          form.append('image', blob, 'snapshot.jpg');
          form.append('batch', batch);
          form.append('seq', i);
          const res = await fetch(`${apiBase}/snapshot`, { method: 'POST', body: form });
          const data = await res.json();
          if (data.ok) {
            saved += 1;
            addToLog(data.filename, `${(data.size_bytes / 1024).toFixed(0)} KB · queued for labeling`);
          } else {
            failed += 1;
            addToLog(`Snapshot ${i} failed`, data.error || 'unknown error');
          }
        } catch (err) {
          failed += 1;
          addToLog(`Snapshot ${i} failed`, 'could not reach the server');
        }
        if (i < total && !cancelRequested) await sleep(intervalMs);
      }

      captureBusy = false;
      btnCapture.disabled = false;
      btnCancel.disabled = true;
      btnCamera.disabled = false;
      hudTime.textContent = `${saved} saved${failed ? `, ${failed} failed` : ''}`;
      if (saved > 0) {
        btnGoLabel.textContent = `${saved} snapshot${saved === 1 ? '' : 's'} ready — label ${saved === 1 ? 'it' : 'them'} now →`;
        btnGoLabel.hidden = false;
      }
    });

    btnCancel.addEventListener('click', () => {
      if (captureBusy) cancelRequested = true;
    });
  } else {
    // ----- Video recording (mirrors static/app.js, posts into this dataset) -----
    const btnRecord = document.getElementById('btnRecord');
    const btnPause = document.getElementById('btnPause');
    const btnStop = document.getElementById('btnStop');

    let recorder = null;
    let chunks = [];
    let mimeType = 'video/webm';
    let startedAt = 0;
    let pausedAccum = 0;
    let pauseStartedAt = 0;
    let timerHandle = null;

    onCameraReady = (ready) => { btnRecord.disabled = !ready; };

    btnRecord.addEventListener('click', () => {
      if (!stream) return;
      chunks = [];
      mimeType = CameraKit.pickMimeType();
      recorder = new MediaRecorder(stream, { mimeType });
      recorder.ondataavailable = (e) => { if (e.data && e.data.size > 0) chunks.push(e.data); };
      recorder.onstop = handleStop;
      recorder.start(1000);
      startedAt = Date.now();
      pausedAccum = 0;
      startTimer();
      captureBusy = true;
      btnRecord.disabled = true;
      btnPause.disabled = false;
      btnPause.textContent = 'Pause';
      btnStop.disabled = false;
      btnCamera.disabled = true;
    });

    btnPause.addEventListener('click', () => {
      if (!recorder) return;
      if (recorder.state === 'recording') {
        recorder.pause();
        pauseStartedAt = Date.now();
        btnPause.textContent = 'Resume';
        stopTimer();
      } else if (recorder.state === 'paused') {
        recorder.resume();
        pausedAccum += Date.now() - pauseStartedAt;
        btnPause.textContent = 'Pause';
        startTimer();
      }
    });

    btnStop.addEventListener('click', () => {
      if (!recorder || recorder.state === 'inactive') return;
      recorder.stop();
      stopTimer();
      captureBusy = false;
      btnRecord.disabled = false;
      btnPause.disabled = true;
      btnStop.disabled = true;
      btnCamera.disabled = false;
    });

    async function handleStop() {
      const blob = new Blob(chunks, { type: mimeType });
      chunks = [];
      const form = new FormData();
      form.append('video', blob, 'clip.webm');
      form.append('prefix', 'clip');
      try {
        const res = await fetch(`${apiBase}/record`, { method: 'POST', body: form });
        const data = await res.json();
        if (data.ok) {
          addToLog(data.filename, 'saved just now');
        } else {
          alert('Could not save the recording: ' + data.error);
        }
      } catch (err) {
        alert('Could not reach the server to save the recording.');
      }
    }

    function startTimer() {
      stopTimer();
      timerHandle = setInterval(() => {
        const elapsedMs = Date.now() - startedAt - pausedAccum;
        const totalSec = Math.max(0, Math.floor(elapsedMs / 1000));
        const h = String(Math.floor(totalSec / 3600)).padStart(2, '0');
        const m = String(Math.floor((totalSec % 3600) / 60)).padStart(2, '0');
        const s = String(totalSec % 60).padStart(2, '0');
        hudTime.textContent = `${h}:${m}:${s}`;
      }, 250);
    }

    function stopTimer() {
      clearInterval(timerHandle);
      timerHandle = null;
    }
  }

  // ---------- Label tab ----------

  const btnExtractFrames = document.getElementById('btnExtractFrames');
  const extractStatus = document.getElementById('extractStatus');
  const annotateCanvas = document.getElementById('annotateCanvas');
  const annotateCanvasWrap = document.getElementById('annotateCanvasWrap');
  const noFramesHint = document.getElementById('noFramesHint');
  const frameRemaining = document.getElementById('frameRemaining');
  const classPicker = document.getElementById('classPicker');
  const btnAddBox = document.getElementById('btnAddBox');
  const btnDeleteBox = document.getElementById('btnDeleteBox');
  const btnSaveLabel = document.getElementById('btnSaveLabel');
  const annotateLoading = document.getElementById('annotateLoading');
  const annotateLoadingText = document.getElementById('annotateLoadingText');
  const annotateLoadingSub = document.getElementById('annotateLoadingSub');
  const btnGoTrain = document.getElementById('btnGoTrain');

  btnGoTrain.addEventListener('click', () => {
    btnGoTrain.hidden = true;
    document.querySelector('.ds-tab[data-tab="train"]').click();
  });

  async function maybeOfferTraining() {
    // Only steer the user to Train & Test if there is actually labeled
    // data to train on.
    try {
      const res = await fetch(apiBase);
      const data = await res.json();
      const counts = (data.ok && data.dataset && data.dataset.counts) || {};
      const labeled = (counts.images_train || 0) + (counts.images_val || 0);
      if (labeled > 0) {
        btnGoTrain.textContent = `${labeled} frame${labeled === 1 ? '' : 's'} labeled — train & test →`;
        btnGoTrain.hidden = false;
      }
    } catch (err) {
      // Purely a convenience — stay quiet if the check fails.
    }
  }

  const btnPrevFrame = document.getElementById('btnPrevFrame');

  let currentFrameFilename = null;
  let loadingFrame = false;
  const labelHistory = []; // filenames saved this session, most recent last
  let labeledThisSession = 0; // drives the "X of Y" progress on the overlay
  let knownTotal = 0; // labeled this session + pending, refreshed per response

  function updatePrevButton() {
    btnPrevFrame.disabled = labelHistory.length === 0;
  }

  const FRAME_NOUN = CAPTURE_MODE === 'snapshot' ? 'snapshot' : 'frame';

  function progressLoadingText() {
    const n = labeledThisSession + 1;
    return knownTotal > 0 && n <= knownTotal
      ? `Preparing ${FRAME_NOUN} ${n} of ${knownTotal}…`
      : `Preparing ${FRAME_NOUN} for labeling…`;
  }

  async function refreshQueueTotal() {
    // The slow request is /frames/next (it runs the suggestion model);
    // the dataset-info request is cheap, so use it to fill in the
    // "X of Y" numbers while the frame is still being prepared.
    try {
      const res = await fetch(apiBase);
      const data = await res.json();
      const counts = (data.ok && data.dataset && data.dataset.counts) || {};
      if (counts.frames_pending > 0) {
        knownTotal = labeledThisSession + counts.frames_pending;
        if (loadingFrame) annotateLoadingText.textContent = progressLoadingText();
      }
    } catch (err) {
      // Cosmetic only — the generic text stays if this fails.
    }
  }

  function showLoading(text, sub) {
    annotateLoadingText.textContent = text;
    annotateLoadingSub.textContent = sub || '';
    annotateLoading.hidden = false;
    noFramesHint.style.display = 'none';
  }

  function hideLoading() {
    annotateLoading.hidden = true;
  }

  BoxAnnotator.init(annotateCanvas, DATASET_CLASSES);
  DATASET_CLASSES.forEach((c, i) => {
    const opt = document.createElement('option');
    opt.value = i;
    opt.textContent = c;
    classPicker.appendChild(opt);
  });

  BoxAnnotator.onSelectionChange = (box) => {
    if (box) {
      classPicker.value = box.class_id;
      classPicker.disabled = false;
    } else {
      classPicker.disabled = true;
    }
  };

  classPicker.addEventListener('change', () => {
    BoxAnnotator.setSelectedClass(parseInt(classPicker.value, 10));
  });
  btnAddBox.addEventListener('click', () => BoxAnnotator.addBox());
  btnDeleteBox.addEventListener('click', () => BoxAnnotator.deleteSelected());

  if (btnExtractFrames) {
    // Video mode only: snapshots skip extraction since they're already frames.
    btnExtractFrames.addEventListener('click', async () => {
      btnExtractFrames.disabled = true;
      extractStatus.textContent = 'Extracting…';
      showLoading('Extracting frames from clips…', 'Sampling about one frame per second from each new clip.');
      try {
        const res = await fetch(`${apiBase}/extract_frames`, { method: 'POST' });
        const data = await res.json();
        if (data.ok) {
          extractStatus.textContent = `Extracted ${data.frames_written} new frame(s).`;
          loadNextFrame();
        } else {
          hideLoading();
          extractStatus.textContent = data.error || 'Extraction failed.';
        }
      } catch (err) {
        hideLoading();
        extractStatus.textContent = 'Could not reach the server.';
      } finally {
        btnExtractFrames.disabled = false;
      }
    });
  }

  async function loadNextFrame() {
    if (loadingFrame) return;
    loadingFrame = true;
    btnSaveLabel.disabled = true;
    btnGoTrain.hidden = true;
    frameRemaining.textContent = 'Loading…';
    showLoading(
      progressLoadingText(),
      `Generating suggested boxes — the first ${FRAME_NOUN} can take a while when the suggestion model loads.`,
    );
    refreshQueueTotal();
    try {
      const res = await fetch(`${apiBase}/frames/next`);
      const data = await res.json();
      if (!data.ok || !data.frame) {
        currentFrameFilename = null;
        BoxAnnotator.clear();
        annotateCanvas.style.display = 'none';
        hideLoading();
        noFramesHint.style.display = 'block';
        frameRemaining.textContent = 'No pending frames.';
        maybeOfferTraining();
        return;
      }
      annotateCanvas.style.display = 'block';
      currentFrameFilename = data.frame.filename;
      knownTotal = labeledThisSession + data.frame.remaining;
      frameRemaining.textContent = `${data.frame.remaining} frame(s) left to label.`;
      await BoxAnnotator.loadImage(data.frame.url, data.frame.suggestions);
      hideLoading();
      noFramesHint.style.display = 'none';
      btnSaveLabel.disabled = false;
    } catch (err) {
      hideLoading();
      currentFrameFilename = null;
      frameRemaining.textContent = 'Could not reach the server — is app.py still running?';
    } finally {
      loadingFrame = false;
    }
  }

  btnSaveLabel.addEventListener('click', async () => {
    if (!currentFrameFilename) return;
    btnSaveLabel.disabled = true;
    try {
      const boxes = BoxAnnotator.getBoxesNormalized();
      const res = await fetch(`${apiBase}/frames/${encodeURIComponent(currentFrameFilename)}/label`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ boxes }),
      });
      const data = await res.json();
      if (data.ok) {
        labelHistory.push(currentFrameFilename);
        labeledThisSession += 1;
        updatePrevButton();
      } else {
        alert('Could not save label: ' + data.error);
      }
    } catch (err) {
      alert('Could not reach the server to save the label.');
    } finally {
      btnSaveLabel.disabled = false;
      loadNextFrame();
    }
  });

  btnPrevFrame.addEventListener('click', async () => {
    if (!labelHistory.length || loadingFrame) return;
    const filename = labelHistory.pop();
    updatePrevButton();
    loadingFrame = true;
    btnSaveLabel.disabled = true;
    btnGoTrain.hidden = true;
    showLoading('Reopening previous frame…', 'Restoring the boxes you saved so you can adjust them.');
    try {
      const res = await fetch(`${apiBase}/frames/${encodeURIComponent(filename)}/unlabel`, { method: 'POST' });
      const data = await res.json();
      if (!data.ok || !data.frame) {
        hideLoading();
        frameRemaining.textContent = data.error || 'Could not reopen that frame.';
        return;
      }
      annotateCanvas.style.display = 'block';
      currentFrameFilename = data.frame.filename;
      labeledThisSession = Math.max(0, labeledThisSession - 1);
      knownTotal = labeledThisSession + data.frame.remaining;
      frameRemaining.textContent = `${data.frame.remaining} frame(s) left to label.`;
      await BoxAnnotator.loadImage(data.frame.url, data.frame.suggestions);
      hideLoading();
      noFramesHint.style.display = 'none';
      btnSaveLabel.disabled = false;
    } catch (err) {
      hideLoading();
      frameRemaining.textContent = 'Could not reach the server — is app.py still running?';
    } finally {
      loadingFrame = false;
    }
  });

  // ---------- Train tab ----------

  const trainRunName = document.getElementById('trainRunName');
  const trainEpochs = document.getElementById('trainEpochs');
  const trainImgsz = document.getElementById('trainImgsz');
  const trainBaseModel = document.getElementById('trainBaseModel');
  const btnStartTrain = document.getElementById('btnStartTrain');
  const trainProgress = document.getElementById('trainProgress');
  const trainProgressFill = document.getElementById('trainProgressFill');
  const trainStatusText = document.getElementById('trainStatusText');
  const modelList = document.getElementById('modelList');
  const modelListEmpty = document.getElementById('modelListEmpty');

  let pollHandle = null;

  btnStartTrain.addEventListener('click', async () => {
    btnStartTrain.disabled = true;
    try {
      const res = await fetch(`${apiBase}/train`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          run_name: trainRunName.value,
          epochs: parseInt(trainEpochs.value, 10) || 50,
          imgsz: parseInt(trainImgsz.value, 10) || 640,
          base_model: trainBaseModel.value,
        }),
      });
      const data = await res.json();
      if (data.ok) {
        trainProgress.hidden = false;
        pollTrainStatus();
      } else {
        alert('Could not start training: ' + data.error);
        btnStartTrain.disabled = false;
      }
    } catch (err) {
      alert('Could not reach the server.');
      btnStartTrain.disabled = false;
    }
  });

  async function pollTrainStatus() {
    clearTimeout(pollHandle);
    const res = await fetch(`${apiBase}/train/status`);
    const data = await res.json();
    const job = data.job;
    if (!job) return;

    const pct = job.epochs ? Math.min(100, Math.round((job.current_epoch / job.epochs) * 100)) : 0;
    trainProgressFill.style.width = `${pct}%`;

    const runLabel = job.run_name ? `"${job.run_name}"` : '';
    if (job.status === 'running') {
      trainStatusText.textContent = `Training ${runLabel}… epoch ${job.current_epoch}/${job.epochs}`;
      pollHandle = setTimeout(pollTrainStatus, 2000);
    } else if (job.status === 'done') {
      trainStatusText.textContent = `Training ${runLabel} complete.`;
      btnStartTrain.disabled = false;
      loadModels();
    } else if (job.status === 'error') {
      trainStatusText.textContent = `Training failed: ${job.error}`;
      btnStartTrain.disabled = false;
    }
  }

  async function loadModels() {
    const res = await fetch(`${apiBase}/models`);
    const data = await res.json();
    const models = (data.ok && data.models) || [];
    modelList.innerHTML = '';
    if (!models.length) {
      modelList.appendChild(modelListEmpty);
      return;
    }
    models.forEach((m) => {
      const li = document.createElement('li');
      li.className = 'clip-item';
      li.innerHTML = `<span class="clip-item-name">${m.run_name}</span><span class="clip-item-meta">${m.path}</span>`;
      modelList.appendChild(li);
    });
  }

  loadModels();
})();

(() => {
  const video = document.getElementById('preview');
  const frame = document.getElementById('frame');
  const cameraStatus = document.getElementById('cameraStatus');

  const cameraSelect = document.getElementById('cameraSelect');
  const btnCamera = document.getElementById('btnCamera');
  const btnRecord = document.getElementById('btnRecord');
  const btnPause = document.getElementById('btnPause');
  const btnStop = document.getElementById('btnStop');

  const hudRec = document.getElementById('hudRec');
  const recLabel = document.getElementById('recLabel');
  const hudTime = document.getElementById('hudTime');
  const hudPath = document.getElementById('hudPath');

  const saveDirInput = document.getElementById('saveDir');
  const dirHint = document.getElementById('dirHint');
  const filePrefixInput = document.getElementById('filePrefix');

  const clipLog = document.getElementById('clipLog');
  const clipLogEmpty = document.getElementById('clipLogEmpty');

  let stream = null;
  let recorder = null;
  let chunks = [];
  let startedAt = 0;
  let pausedAccum = 0;
  let pauseStartedAt = 0;
  let timerHandle = null;
  let mimeType = 'video/webm';

  // ---------- Directory field ----------

  let dirCheckTimeout = null;
  function scheduleDirCheck() {
    clearTimeout(dirCheckTimeout);
    dirCheckTimeout = setTimeout(checkDir, 400);
  }

  async function checkDir() {
    try {
      const res = await fetch('/api/check_dir', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ save_dir: saveDirInput.value }),
      });
      const data = await res.json();
      if (data.ok) {
        hudPath.textContent = data.resolved;
        dirHint.textContent = data.writable
          ? `Will save to: ${data.resolved}`
          : `Folder exists but is not writable: ${data.resolved}`;
        dirHint.className = data.writable ? 'field-hint is-ok' : 'field-hint is-error';
      } else {
        dirHint.textContent = data.error || 'Could not use that folder.';
        dirHint.className = 'field-hint is-error';
      }
    } catch (err) {
      dirHint.textContent = 'Could not reach the server to check this folder.';
      dirHint.className = 'field-hint is-error';
    }
  }

  saveDirInput.addEventListener('input', scheduleDirCheck);
  checkDir(); // show default on load

  const btnBrowse = document.getElementById('btnBrowse');
  if (btnBrowse && window.DirBrowser) {
    btnBrowse.addEventListener('click', () => {
      DirBrowser.open({
        initialPath: saveDirInput.value.trim(),
        onSelect: (path) => {
          saveDirInput.value = path;
          checkDir();
        },
      });
    });
  }

  // ---------- Camera enumeration ----------

  // Labels are only populated once the user has granted camera access at
  // least once in this browser (a privacy feature), so the first listing
  // may show generic names like "Camera 1" until then.
  function refreshCameraList() {
    return CameraKit.refreshCameraList(cameraSelect);
  }

  // Detect USB cameras being plugged/unplugged while the page is open.
  CameraKit.watchDeviceChanges(cameraSelect);
  refreshCameraList();

  // ---------- Camera ----------

  async function startCamera() {
    stream = await CameraKit.startCamera({ deviceId: cameraSelect.value, audio: true });
    video.srcObject = stream;
    frame.classList.add('is-active');
    cameraStatus.innerHTML = '<span class="dot dot--on"></span> Camera on';
    btnCamera.textContent = 'Turn off camera';
    btnRecord.disabled = false;

    // Now that permission is granted, device labels become available.
    refreshCameraList();
  }

  btnCamera.addEventListener('click', async () => {
    if (stream) {
      turnOffCamera();
      return;
    }
    try {
      await startCamera();
    } catch (err) {
      cameraStatus.innerHTML = '<span class="dot dot--off"></span> Camera access denied';
      alert('Could not access the camera/microphone: ' + err.message);
    }
  });

  // Switching the dropdown while the camera is already on restarts the
  // stream with the newly chosen device (blocked mid-recording).
  cameraSelect.addEventListener('change', async () => {
    if (!stream) return;
    if (recorder && recorder.state !== 'inactive') {
      alert('Stop the current recording before switching cameras.');
      return;
    }
    CameraKit.stopCamera(stream);
    try {
      await startCamera();
    } catch (err) {
      alert('Could not switch to that camera: ' + err.message);
    }
  });

  function turnOffCamera() {
    if (recorder && recorder.state !== 'inactive') {
      alert('Stop the current recording before turning off the camera.');
      return;
    }
    CameraKit.stopCamera(stream);
    stream = null;
    video.srcObject = null;
    frame.classList.remove('is-active');
    cameraStatus.innerHTML = '<span class="dot dot--off"></span> Camera off';
    btnCamera.textContent = 'Turn on camera';
    btnRecord.disabled = true;
  }

  // ---------- Recording ----------

  btnRecord.addEventListener('click', () => {
    if (!stream) return;
    chunks = [];
    mimeType = CameraKit.pickMimeType();
    recorder = new MediaRecorder(stream, { mimeType });

    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) chunks.push(e.data);
    };
    recorder.onstop = handleStop;

    recorder.start(1000); // gather data every second, keeps memory steady
    startedAt = Date.now();
    pausedAccum = 0;
    startTimer();

    setHudState('recording');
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
      setHudState('paused');
      btnPause.textContent = 'Resume';
      stopTimer();
    } else if (recorder.state === 'paused') {
      recorder.resume();
      pausedAccum += Date.now() - pauseStartedAt;
      setHudState('recording');
      btnPause.textContent = 'Pause';
      startTimer();
    }
  });

  btnStop.addEventListener('click', () => {
    if (!recorder || recorder.state === 'inactive') return;
    recorder.stop();
    stopTimer();
    setHudState('idle');
    btnRecord.disabled = false;
    btnPause.disabled = true;
    btnStop.disabled = true;
    btnCamera.disabled = false;
  });

  async function handleStop() {
    const blob = new Blob(chunks, { type: mimeType });
    chunks = [];
    const ext = mimeType.includes('webm') ? 'webm' : 'mp4';

    const form = new FormData();
    form.append('video', blob, `clip.${ext}`);
    form.append('save_dir', saveDirInput.value);
    form.append('prefix', filePrefixInput.value || 'clip');
    form.append('ext', ext);

    recLabel.textContent = 'SAVING…';

    try {
      const res = await fetch('/api/save', { method: 'POST', body: form });
      const data = await res.json();
      if (data.ok) {
        addClipToLog(data);
        recLabel.textContent = 'STANDBY';
      } else {
        recLabel.textContent = 'SAVE FAILED';
        alert('Could not save the recording: ' + data.error);
      }
    } catch (err) {
      recLabel.textContent = 'SAVE FAILED';
      alert('Could not reach the server to save the recording.');
    }
  }

  // ---------- HUD helpers ----------

  function setHudState(state) {
    hudRec.classList.remove('is-recording', 'is-paused');
    if (state === 'recording') {
      hudRec.classList.add('is-recording');
      recLabel.textContent = 'REC';
    } else if (state === 'paused') {
      hudRec.classList.add('is-paused');
      recLabel.textContent = 'PAUSED';
    } else {
      recLabel.textContent = 'STANDBY';
    }
  }

  function startTimer() {
    stopTimer();
    timerHandle = setInterval(updateTimer, 250);
    updateTimer();
  }

  function stopTimer() {
    clearInterval(timerHandle);
    timerHandle = null;
  }

  function updateTimer() {
    const elapsedMs = Date.now() - startedAt - pausedAccum;
    hudTime.textContent = formatTime(elapsedMs);
  }

  function formatTime(ms) {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const h = String(Math.floor(totalSec / 3600)).padStart(2, '0');
    const m = String(Math.floor((totalSec % 3600) / 60)).padStart(2, '0');
    const s = String(totalSec % 60).padStart(2, '0');
    return `${h}:${m}:${s}`;
  }

  function addClipToLog(data) {
    clipLogEmpty.remove();
    const li = document.createElement('li');
    li.className = 'clip-item';
    const sizeKb = (data.size_bytes / 1024).toFixed(0);
    li.innerHTML = `
      <span class="clip-item-name">${data.filename}</span>
      <span class="clip-item-meta">${sizeKb} KB · saved just now</span>
    `;
    clipLog.prepend(li);
  }
})();

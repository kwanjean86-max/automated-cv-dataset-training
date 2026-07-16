/* Shared getUserMedia helpers used by the recorder, Dataset Studio's
   Record tab, and Test Mode's live-inference view. */
window.CameraKit = (() => {
  async function refreshCameraList(selectEl) {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const cams = devices.filter((d) => d.kind === 'videoinput');

      const previousValue = selectEl.value;
      selectEl.innerHTML = '';

      const defaultOpt = document.createElement('option');
      defaultOpt.value = '';
      defaultOpt.textContent = `Default camera${cams.length > 1 ? ` (${cams.length} detected)` : ''}`;
      selectEl.appendChild(defaultOpt);

      cams.forEach((cam, i) => {
        const opt = document.createElement('option');
        opt.value = cam.deviceId;
        opt.textContent = cam.label || `Camera ${i + 1}`;
        selectEl.appendChild(opt);
      });

      if ([...selectEl.options].some((o) => o.value === previousValue)) {
        selectEl.value = previousValue;
      }
    } catch (err) {
      // enumerateDevices can fail before any permission has ever been
      // granted on some browsers; the default option remains usable.
    }
  }

  function watchDeviceChanges(selectEl) {
    if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
      navigator.mediaDevices.addEventListener('devicechange', () => refreshCameraList(selectEl));
    }
  }

  async function startCamera({ deviceId, audio = true } = {}) {
    const videoConstraints = { width: { ideal: 1280 }, height: { ideal: 720 } };
    if (deviceId) videoConstraints.deviceId = { exact: deviceId };
    return navigator.mediaDevices.getUserMedia({ video: videoConstraints, audio });
  }

  function stopCamera(stream) {
    if (stream) stream.getTracks().forEach((t) => t.stop());
  }

  function pickMimeType() {
    const candidates = [
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8,opus',
      'video/webm',
    ];
    for (const c of candidates) {
      if (window.MediaRecorder && MediaRecorder.isTypeSupported(c)) return c;
    }
    return 'video/webm';
  }

  return { refreshCameraList, watchDeviceChanges, startCamera, stopCamera, pickMimeType };
})();

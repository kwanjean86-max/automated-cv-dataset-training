/* Canvas bounding-box editor used by Dataset Studio's Label tab.
   Boxes are kept in canvas-pixel space while editing and only converted
   to normalized [0,1] top-left/width/height (the form dataset_store.py's
   save_label expects) when the caller asks for them. */
window.BoxAnnotator = (() => {
  const HANDLE_SIZE = 10;

  let canvas = null;
  let ctx = null;
  let classes = [];
  let boxes = [];
  let selected = -1;
  let bgImage = null;

  let dragMode = null; // 'draw' | 'move' | 'resize-tl' | 'resize-tr' | 'resize-bl' | 'resize-br'
  let dragStart = null;
  let dragOrigBox = null;

  let onSelectionChange = null;

  function init(canvasEl, classList) {
    canvas = canvasEl;
    ctx = canvas.getContext('2d');
    classes = classList || [];
    canvas.addEventListener('mousedown', onDown);
    canvas.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }

  function setClasses(classList) {
    classes = classList || [];
    render();
  }

  function toCanvasPoint(evt) {
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    return { x: (evt.clientX - rect.left) * scaleX, y: (evt.clientY - rect.top) * scaleY };
  }

  function handlePositions(b) {
    return [
      { type: 'resize-tl', x: b.x, y: b.y },
      { type: 'resize-tr', x: b.x + b.width, y: b.y },
      { type: 'resize-bl', x: b.x, y: b.y + b.height },
      { type: 'resize-br', x: b.x + b.width, y: b.y + b.height },
    ];
  }

  function hitTest(pt) {
    if (selected >= 0 && boxes[selected]) {
      for (const h of handlePositions(boxes[selected])) {
        if (Math.abs(pt.x - h.x) <= HANDLE_SIZE && Math.abs(pt.y - h.y) <= HANDLE_SIZE) {
          return { type: h.type, index: selected };
        }
      }
    }
    for (let i = boxes.length - 1; i >= 0; i--) {
      const b = boxes[i];
      if (pt.x >= b.x && pt.x <= b.x + b.width && pt.y >= b.y && pt.y <= b.y + b.height) {
        return { type: 'move', index: i };
      }
    }
    return null;
  }

  function onDown(evt) {
    if (!canvas) return;
    const pt = toCanvasPoint(evt);
    const hit = hitTest(pt);
    if (hit) {
      selected = hit.index;
      dragMode = hit.type;
      dragStart = pt;
      dragOrigBox = { ...boxes[selected] };
    } else {
      const box = { class_id: 0, x: pt.x, y: pt.y, width: 0, height: 0, label: classes[0] || '' };
      boxes.push(box);
      selected = boxes.length - 1;
      dragMode = 'draw';
      dragStart = pt;
      dragOrigBox = { ...box };
    }
    render();
    notifySelectionChange();
  }

  function clamp(v, min, max) {
    return Math.max(min, Math.min(max, v));
  }

  function onMove(evt) {
    if (!dragMode || selected < 0) return;
    const pt = toCanvasPoint(evt);
    const b = boxes[selected];
    const dx = pt.x - dragStart.x;
    const dy = pt.y - dragStart.y;

    if (dragMode === 'draw') {
      b.x = Math.min(dragStart.x, pt.x);
      b.y = Math.min(dragStart.y, pt.y);
      b.width = Math.abs(pt.x - dragStart.x);
      b.height = Math.abs(pt.y - dragStart.y);
    } else if (dragMode === 'move') {
      b.x = clamp(dragOrigBox.x + dx, 0, canvas.width - b.width);
      b.y = clamp(dragOrigBox.y + dy, 0, canvas.height - b.height);
    } else if (dragMode.startsWith('resize')) {
      let x1 = dragOrigBox.x;
      let y1 = dragOrigBox.y;
      let x2 = dragOrigBox.x + dragOrigBox.width;
      let y2 = dragOrigBox.y + dragOrigBox.height;
      if (dragMode === 'resize-tl') { x1 += dx; y1 += dy; }
      if (dragMode === 'resize-tr') { x2 += dx; y1 += dy; }
      if (dragMode === 'resize-bl') { x1 += dx; y2 += dy; }
      if (dragMode === 'resize-br') { x2 += dx; y2 += dy; }
      b.x = Math.min(x1, x2);
      b.y = Math.min(y1, y2);
      b.width = Math.abs(x2 - x1);
      b.height = Math.abs(y2 - y1);
    }
    render();
  }

  function onUp() {
    if (dragMode === 'draw' && selected >= 0 && boxes[selected] &&
        boxes[selected].width < 4 && boxes[selected].height < 4) {
      boxes.splice(selected, 1);
      selected = boxes.length ? boxes.length - 1 : -1;
    }
    dragMode = null;
    dragStart = null;
    dragOrigBox = null;
    render();
    notifySelectionChange();
  }

  function notifySelectionChange() {
    if (onSelectionChange) onSelectionChange(selected >= 0 ? boxes[selected] : null);
  }

  function loadImage(url, suggestions) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        bgImage = img;
        boxes = (suggestions || []).map((s) => {
          // Restored boxes carry the class the user already assigned;
          // COCO suggestions only have a label to fuzzy-match against.
          let idx;
          if (typeof s.class_id === 'number' && s.class_id >= 0 && s.class_id < classes.length) {
            idx = s.class_id;
          } else {
            idx = classes.findIndex((c) => c.toLowerCase() === (s.coco_label || '').toLowerCase());
            if (idx < 0) idx = 0;
          }
          return {
            class_id: idx,
            x: s.x * canvas.width,
            y: s.y * canvas.height,
            width: s.width * canvas.width,
            height: s.height * canvas.height,
            label: s.coco_label || classes[idx],
          };
        });
        selected = boxes.length ? 0 : -1;
        render();
        notifySelectionChange();
        resolve();
      };
      img.onerror = reject;
      img.src = url;
    });
  }

  function clear() {
    bgImage = null;
    boxes = [];
    selected = -1;
    if (ctx && canvas) ctx.clearRect(0, 0, canvas.width, canvas.height);
  }

  function render() {
    if (!ctx || !canvas) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (bgImage) ctx.drawImage(bgImage, 0, 0, canvas.width, canvas.height);

    boxes.forEach((b, i) => {
      const color = i === selected ? '#e11d48' : '#1d4ed8';
      ctx.strokeStyle = color;
      ctx.lineWidth = 3;
      ctx.strokeRect(b.x, b.y, b.width, b.height);

      const label = classes[b.class_id] || b.label || '';
      if (label) {
        ctx.font = '16px monospace';
        const textWidth = ctx.measureText(label).width;
        const labelY = Math.max(0, b.y - 20);
        ctx.fillStyle = color;
        ctx.fillRect(b.x, labelY, textWidth + 10, 20);
        ctx.fillStyle = '#fff';
        ctx.fillText(label, b.x + 5, labelY + 15);
      }

      if (i === selected) {
        ctx.fillStyle = color;
        handlePositions(b).forEach((h) => {
          ctx.fillRect(h.x - HANDLE_SIZE / 2, h.y - HANDLE_SIZE / 2, HANDLE_SIZE, HANDLE_SIZE);
        });
      }
    });
  }

  function addBox() {
    if (!canvas) return;
    const box = {
      class_id: 0,
      x: canvas.width * 0.4,
      y: canvas.height * 0.4,
      width: canvas.width * 0.2,
      height: canvas.height * 0.2,
      label: classes[0] || '',
    };
    boxes.push(box);
    selected = boxes.length - 1;
    render();
    notifySelectionChange();
  }

  function deleteSelected() {
    if (selected < 0) return;
    boxes.splice(selected, 1);
    selected = boxes.length ? boxes.length - 1 : -1;
    render();
    notifySelectionChange();
  }

  function setSelectedClass(classId) {
    if (selected < 0 || !boxes[selected]) return;
    boxes[selected].class_id = classId;
    boxes[selected].label = classes[classId];
    render();
  }

  function getBoxesNormalized() {
    if (!canvas) return [];
    return boxes
      .filter((b) => b.width > 2 && b.height > 2)
      .map((b) => ({
        class_id: b.class_id,
        x: b.x / canvas.width,
        y: b.y / canvas.height,
        width: b.width / canvas.width,
        height: b.height / canvas.height,
      }));
  }

  function getSelected() {
    return selected >= 0 ? boxes[selected] : null;
  }

  return {
    init, setClasses, loadImage, clear, addBox, deleteSelected, setSelectedClass,
    getBoxesNormalized, getSelected,
    set onSelectionChange(fn) { onSelectionChange = fn; },
  };
})();

"""
Live inference for Test Mode: given a captured webcam frame and a trained
dataset model, return bounding-box detections for the browser to overlay.
Nothing here writes to disk -- consistent with Test Mode's "try things out
without saving anything" intent.
"""

import os
import traceback

import cv2
import numpy as np
from flask import Blueprint, jsonify, request

import dataset_store as store

bp = Blueprint("inference", __name__)


def _detections_from_result(result):
    """Convert an Ultralytics result into normalized detection dicts."""
    dets = []
    names = result.names
    h, w = result.orig_shape
    for box in result.boxes:
        x1, y1, x2, y2 = box.xyxy[0].tolist()
        dets.append({
            "label": names[int(box.cls[0])],
            "confidence": float(box.conf[0]),
            "x": x1 / w,
            "y": y1 / h,
            "width": (x2 - x1) / w,
            "height": (y2 - y1) / h,
        })
    return dets

_model_cache = {}  # weights path -> loaded YOLO model


def _load_model(weights_path):
    model = _model_cache.get(weights_path)
    if model is None:
        from ultralytics import YOLO

        model = YOLO(weights_path)
        _model_cache[weights_path] = model
    return model


@bp.route("/api/infer", methods=["POST"])
def api_infer():
    dataset = request.form.get("dataset", "")
    run_name = request.form.get("run_name", "")
    if "image" not in request.files:
        return jsonify({"ok": False, "error": "No image received."}), 400

    try:
        info = store.get_dataset_info(dataset)
    except store.DatasetError as exc:
        return jsonify({"ok": False, "error": str(exc)}), 404

    weights_path = None
    for m in info["models"]:
        if m["run_name"] == run_name:
            weights_path = m["path"]
            break
    if weights_path is None and info["models"]:
        weights_path = info["models"][-1]["path"]
        run_name = info["models"][-1]["run_name"]
    if weights_path is None:
        return jsonify({"ok": False, "error": "This dataset has no trained models yet."}), 400

    raw = request.files["image"].read()
    arr = np.frombuffer(raw, np.uint8)
    img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if img is None:
        return jsonify({"ok": False, "error": "Could not decode the image."}), 400

    conf = float(request.form.get("conf", 0.4))

    try:
        model = _load_model(weights_path)
        # Predict at a low floor and filter to the requested threshold
        # ourselves, so we can also report the best below-threshold
        # candidate — that's what tells an undertrained model ("best guess
        # 12%") apart from one that sees nothing at all.
        floor = min(conf, 0.05)
        results = model.predict(img, conf=floor, verbose=False)
    except Exception as exc:
        # Surface the full traceback in the server terminal — the browser
        # only gets the one-line summary, which is often not enough to
        # diagnose a model-load failure.
        traceback.print_exc()
        return jsonify({"ok": False, "error": f"Inference failed: {exc}"}), 500

    detections = []
    top_conf = None
    if results:
        result = results[0]
        names = result.names
        h, w = result.orig_shape
        for box in result.boxes:
            confidence = float(box.conf[0])
            if top_conf is None or confidence > top_conf:
                top_conf = confidence
            if confidence < conf:
                continue
            x1, y1, x2, y2 = box.xyxy[0].tolist()
            detections.append({
                "label": names[int(box.cls[0])],
                "confidence": confidence,
                "x": x1 / w,
                "y": y1 / h,
                "width": (x2 - x1) / w,
                "height": (y2 - y1) / h,
            })

    return jsonify({"ok": True, "detections": detections, "run_name": run_name, "top_conf": top_conf})


@bp.route("/api/analyze_clip", methods=["POST"])
def api_analyze_clip():
    """Run a chosen (species) detector over a recorded clip, sampling frames
    and returning per-frame detections. This is the perception pass the
    pellet-capture behavior rule is built on — it only detects; it doesn't
    decide 'capture' (that's the next stage) and writes nothing to disk."""
    data = request.get_json(silent=True) or {}
    clip_dataset = data.get("clip_dataset", "")
    clip = os.path.basename(data.get("clip", ""))
    clip_path_in = (data.get("clip_path") or "").strip()  # absolute path from Browse
    model_dataset = data.get("model_dataset", "")
    model_run = data.get("model_run", "")
    conf = float(data.get("conf", 0.4))
    sample_fps = float(data.get("sample_fps", 5))

    try:
        model_info = store.get_dataset_info(model_dataset)
    except store.DatasetError as exc:
        return jsonify({"ok": False, "error": str(exc)}), 404

    weights_path = None
    for m in model_info["models"]:
        if m["run_name"] == model_run:
            weights_path = m["path"]
            break
    if weights_path is None:
        return jsonify({"ok": False, "error": "Selected detector model was not found."}), 400

    # A clip can come from this dataset's recordings (clip) or any video file
    # the user browsed to on disk (clip_path).
    if clip_path_in:
        clip_path = os.path.abspath(os.path.expanduser(clip_path_in))
        if not os.path.isfile(clip_path):
            return jsonify({"ok": False, "error": "That video file was not found."}), 404
    else:
        try:
            clip_path = os.path.join(store.dataset_dir(clip_dataset), "raw_clips", clip)
        except store.DatasetError as exc:
            return jsonify({"ok": False, "error": str(exc)}), 404
        if not clip or not os.path.isfile(clip_path):
            return jsonify({"ok": False, "error": "Recorded clip was not found."}), 404

    try:
        model = _load_model(weights_path)
    except Exception as exc:
        traceback.print_exc()
        return jsonify({"ok": False, "error": f"Could not load the detector: {exc}"}), 500

    cap = cv2.VideoCapture(clip_path)
    if not cap.isOpened():
        cap.release()
        return jsonify({"ok": False, "error": "Could not open the clip for reading."}), 400

    src_fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    step = max(int(round(src_fps / max(sample_fps, 0.1))), 1)

    frames = []
    class_counts = {}
    idx = 0
    try:
        while True:
            ok, frame = cap.read()
            if not ok:
                break
            if idx % step == 0:
                results = model.predict(frame, conf=conf, verbose=False)
                dets = _detections_from_result(results[0]) if results else []
                for d in dets:
                    class_counts[d["label"]] = class_counts.get(d["label"], 0) + 1
                frames.append({"t": round(idx / src_fps, 3), "frame_index": idx, "detections": dets})
            idx += 1
    except Exception as exc:
        traceback.print_exc()
        cap.release()
        return jsonify({"ok": False, "error": f"Detection failed while reading the clip: {exc}"}), 500
    cap.release()

    detector_classes = list(getattr(model, "names", {}).values())

    return jsonify({
        "ok": True,
        "src_fps": src_fps,
        # Effective rate of the sampled frames (src_fps / step) — the client's
        # capture rule uses this to turn "gone for X seconds" into a frame count.
        "sample_fps": round(src_fps / step, 3),
        "total_frames": idx,
        "sampled_frames": len(frames),
        "class_counts": class_counts,
        "classes": detector_classes,
        "frames": frames,
    })

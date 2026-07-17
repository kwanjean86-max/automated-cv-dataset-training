"""
Live inference for Test Mode: given a captured webcam frame and a trained
dataset model, return bounding-box detections for the browser to overlay.
Nothing here writes to disk -- consistent with Test Mode's "try things out
without saving anything" intent.
"""

import traceback

import cv2
import numpy as np
from flask import Blueprint, jsonify, request

import dataset_store as store

bp = Blueprint("inference", __name__)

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

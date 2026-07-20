"""
Background YOLO training jobs.

Training runs in a daemon thread so the Flask dev server stays responsive
for status polling. Only one job runs at a time across the whole app (a
single local CPU is assumed) -- a module-level lock enforces that.
"""

import os
import shutil
import threading
import time
import traceback
from datetime import datetime

from flask import Blueprint, jsonify, request

import dataset_store as store

bp = Blueprint("training", __name__)

_lock = threading.Lock()
_jobs = {}  # dataset name -> job status dict


def _resolve_run_name(name, requested):
    """Sanitize the user's model name (falling back to a timestamp name)
    and de-collide it against existing runs/models of this dataset."""
    safe = store.NAME_RE.sub("_", (requested or "").strip()).strip("_")
    run_name = safe or f"run_{datetime.now().strftime('%Y%m%d_%H%M%S')}"

    root = store.dataset_dir(name)
    base = run_name
    counter = 2
    while os.path.exists(os.path.join(root, "models", run_name)) or \
            os.path.exists(os.path.join(root, "_runs", run_name)):
        run_name = f"{base}_{counter}"
        counter += 1
    return run_name


def _run_training(name, epochs, imgsz, base_model, run_name):
    job = _jobs[name]
    try:
        from ultralytics import YOLO

        data_yaml = store.write_data_yaml(name)
        model = YOLO(base_model)

        def on_epoch_end(trainer):
            try:
                current = trainer.epoch + 1
                job["current_epoch"] = current
                job["log"].append(f"epoch {current}/{epochs} complete")
                job["log"] = job["log"][-20:]
            except Exception:
                pass

        try:
            model.add_callback("on_train_epoch_end", on_epoch_end)
        except Exception:
            pass  # progress just won't tick per-epoch; training still runs

        root = store.dataset_dir(name)
        project_dir = os.path.join(root, "_runs")
        model.train(
            data=data_yaml,
            epochs=epochs,
            imgsz=imgsz,
            project=project_dir,
            name=run_name,
            verbose=False,
        )

        best_src = os.path.join(project_dir, run_name, "weights", "best.pt")
        if os.path.isfile(best_src):
            models_dir = os.path.join(root, "models", run_name)
            os.makedirs(models_dir, exist_ok=True)
            best_dst = os.path.join(models_dir, "best.pt")
            shutil.copy2(best_src, best_dst)
            job["best_weights"] = best_dst
            job["run_name"] = run_name

        job["status"] = "done"
    except Exception as exc:
        job["status"] = "error"
        job["error"] = str(exc)
        job["log"].append(traceback.format_exc()[-2000:])
    finally:
        job["finished_at"] = time.time()
        _lock.release()


@bp.route("/api/datasets/<name>/train", methods=["POST"])
def api_start_training(name):
    try:
        store.load_meta(name)
    except store.DatasetError as exc:
        return jsonify({"ok": False, "error": str(exc)}), 404

    data = request.get_json(silent=True) or {}
    epochs = max(1, int(data.get("epochs", 50)))
    imgsz = max(64, int(data.get("imgsz", 640)))
    base_model = data.get("base_model", "yolov8n.pt")
    run_name = _resolve_run_name(name, data.get("run_name", ""))

    existing = _jobs.get(name)
    if existing and existing["status"] == "running":
        return jsonify({"ok": False, "error": "A training job is already running for this dataset."}), 409

    if not _lock.acquire(blocking=False):
        return jsonify({
            "ok": False,
            "error": "Another dataset is currently training. Only one training job can run at a time.",
        }), 409

    _jobs[name] = {
        "status": "running",
        "epochs": epochs,
        "current_epoch": 0,
        "log": ["training started"],
        "started_at": time.time(),
        "finished_at": None,
        "best_weights": None,
        "run_name": run_name,
        "error": None,
    }

    thread = threading.Thread(target=_run_training, args=(name, epochs, imgsz, base_model, run_name), daemon=True)
    thread.start()

    return jsonify({"ok": True, "job": _jobs[name]})


@bp.route("/api/datasets/<name>/train/status")
def api_training_status(name):
    return jsonify({"ok": True, "job": _jobs.get(name)})


@bp.route("/api/datasets/<name>/models")
def api_list_models(name):
    try:
        info = store.get_dataset_info(name)
    except store.DatasetError as exc:
        return jsonify({"ok": False, "error": str(exc)}), 404
    return jsonify({"ok": True, "models": info["models"]})

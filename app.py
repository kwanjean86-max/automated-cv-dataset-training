"""
Webcam Capture Studio
----------------------
A tiny local Flask server that:
  1. Serves a browser UI which accesses the webcam and records video
     (start / pause / resume / stop) using the MediaRecorder API.
  2. Accepts the finished recording as a file upload and writes it to
     a directory path YOU specify on disk (so it can double as a
     training-data capture tool).

Run with:  python app.py
Then open: http://localhost:5000
"""

import os
import re
import time
from datetime import datetime

from flask import Flask, request, jsonify, render_template, send_from_directory

from blueprints.datasets import bp as datasets_bp
from blueprints.training import bp as training_bp
from blueprints.inference import bp as inference_bp
from blueprints.fsbrowse import bp as fsbrowse_bp

app = Flask(__name__)
app.register_blueprint(datasets_bp)
app.register_blueprint(training_bp)
app.register_blueprint(inference_bp)
app.register_blueprint(fsbrowse_bp)

# Fallback directory used only if the user leaves the "Save to" field empty.
DEFAULT_SAVE_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "recordings")
os.makedirs(DEFAULT_SAVE_DIR, exist_ok=True)

# Only allow a conservative set of characters in filenames to avoid path
# traversal / injection issues (e.g. "../../etc").
SAFE_NAME_RE = re.compile(r"[^A-Za-z0-9_\-]+")


def sanitize_component(text: str, fallback: str) -> str:
    text = (text or "").strip()
    text = SAFE_NAME_RE.sub("_", text)
    text = text.strip("_")
    return text or fallback


def resolve_save_dir(user_path: str) -> str:
    """Resolve and validate the directory the user typed in the UI.

    The directory is created if it doesn't exist. We only refuse paths
    that clearly aren't usable (empty after expansion, etc). This tool
    is meant to run locally for the person who owns the machine, so we
    trust the path they type, but we still normalize it safely.
    """
    user_path = (user_path or "").strip()
    if not user_path:
        return DEFAULT_SAVE_DIR

    # Expand ~ and environment variables, then make absolute.
    expanded = os.path.expanduser(os.path.expandvars(user_path))
    abs_path = os.path.abspath(expanded)
    os.makedirs(abs_path, exist_ok=True)
    return abs_path


@app.route("/")
def menu():
    return render_template("menu.html")


@app.route("/training")
def training():
    return render_template("training_menu.html")


@app.route("/training/species")
def training_species():
    """Entry point for the new-fish-species pipeline: create (or reopen) a
    dataset, then move through snapshots -> label -> train -> test."""
    return render_template("species_datasets.html")


@app.route("/training/behavior")
def training_behavior():
    """Step 1 of the new-fish-behavior pipeline: pick a study type
    (palatability or attractability)."""
    from dataset_store import STUDY_LABELS
    return render_template("behavior_study.html", studies=STUDY_LABELS)


@app.route("/training/behavior/recorder")
def behavior_recorder():
    """The original ad hoc recorder: saves clips straight to a folder on
    disk without creating a dataset."""
    return render_template("training.html", default_dir=DEFAULT_SAVE_DIR)


@app.route("/test")
def test_mode():
    return render_template("test.html")


@app.route("/api/save", methods=["POST"])
def save_recording():
    if "video" not in request.files:
        return jsonify({"ok": False, "error": "No video file received."}), 400

    video_file = request.files["video"]
    save_dir_input = request.form.get("save_dir", "")
    prefix = sanitize_component(request.form.get("prefix", ""), "clip")
    ext = request.form.get("ext", "webm")
    ext = SAFE_NAME_RE.sub("", ext) or "webm"

    try:
        save_dir = resolve_save_dir(save_dir_input)
    except OSError as exc:
        return jsonify({"ok": False, "error": f"Could not create/access that folder: {exc}"}), 400

    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    filename = f"{prefix}_{timestamp}.{ext}"
    full_path = os.path.join(save_dir, filename)

    # Avoid overwriting an existing file in the unlikely event of a collision.
    counter = 1
    base_full_path = full_path
    while os.path.exists(full_path):
        name, extension = os.path.splitext(base_full_path)
        full_path = f"{name}_{counter}{extension}"
        counter += 1

    video_file.save(full_path)
    size_bytes = os.path.getsize(full_path)

    return jsonify({
        "ok": True,
        "path": full_path,
        "filename": os.path.basename(full_path),
        "directory": save_dir,
        "size_bytes": size_bytes,
    })


@app.route("/api/check_dir", methods=["POST"])
def check_dir():
    """Lets the UI verify/create a directory as soon as the user types it,
    before any recording happens, so they get instant feedback."""
    data = request.get_json(silent=True) or {}
    try:
        save_dir = resolve_save_dir(data.get("save_dir", ""))
        writable = os.access(save_dir, os.W_OK)
        return jsonify({"ok": True, "resolved": save_dir, "writable": writable})
    except OSError as exc:
        return jsonify({"ok": False, "error": str(exc)}), 400


if __name__ == "__main__":
    print(f"Default save directory: {DEFAULT_SAVE_DIR}")
    # use_reloader=False: Dataset Studio's training jobs run in a background
    # thread inside this process; the debug reloader would spawn a second
    # process and kill any in-flight training on the next file save.
    app.run(host="127.0.0.1", port=5000, debug=True, use_reloader=False)

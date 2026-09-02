"""
Routes for creating datasets, recording clips into them, extracting frames,
and semi-automatic bounding-box labeling.
"""

import os

from flask import Blueprint, jsonify, render_template, request, url_for

import dataset_store as store

bp = Blueprint("datasets", __name__)


@bp.route("/datasets")
def datasets_page():
    return render_template("datasets.html")


@bp.route("/datasets/<name>")
def dataset_workspace_page(name):
    info = store.get_dataset_info(name)
    return render_template(
        "dataset_workspace.html", dataset=info,
        capture_mode=info.get("capture_mode", "video"),
        back_url=url_for("datasets.datasets_page"), back_label="All datasets",
        workspace_base="/datasets",
    )


@bp.route("/training/species/<name>")
def species_workspace_page(name):
    """Same workspace as Dataset Studio, but the capture tab takes still
    snapshots (which land directly in the labeling queue) instead of
    recording video clips. The capture mode follows the dataset itself,
    so a video dataset opened from this list still records video."""
    info = store.get_dataset_info(name)
    return render_template(
        "dataset_workspace.html", dataset=info,
        capture_mode=info.get("capture_mode", "snapshot"),
        back_url=url_for("training_species"), back_label="Species datasets",
        workspace_base="/training/species",
    )


@bp.route("/training/behavior/select/<study_type>")
def behavior_select_page(study_type):
    """Step 2: pick a single behavior under the chosen study type."""
    if study_type not in store.STUDY_BEHAVIORS:
        return render_template("behavior_study.html", studies=store.STUDY_LABELS), 404
    label, blurb = store.STUDY_LABELS[study_type]
    behaviors = [
        {"name": b, "enabled": (study_type, b) in store.ENABLED_BEHAVIORS}
        for b in store.STUDY_BEHAVIORS[study_type]
    ]
    return render_template(
        "behavior_choose.html",
        study_type=study_type, study_label=label, study_blurb=blurb,
        behaviors=behaviors,
    )


@bp.route("/api/datasets/behavior_start", methods=["POST"])
def api_behavior_start():
    """Step 3 hand-off: create/open the dataset for a behavior pick and
    return the workspace URL to record into."""
    data = request.get_json(silent=True) or {}
    try:
        name = store.start_behavior_dataset(data.get("study_type", ""), data.get("behavior", ""))
    except store.DatasetError as exc:
        return jsonify({"ok": False, "error": str(exc)}), 400
    return jsonify({"ok": True, "name": name, "url": url_for("datasets.behavior_workspace_page", name=name)})


@bp.route("/training/behavior/<name>")
def behavior_workspace_page(name):
    """Workspace for the new-fish-behavior pipeline (video datasets)."""
    info = store.get_dataset_info(name)
    return render_template(
        "dataset_workspace.html", dataset=info,
        capture_mode=info.get("capture_mode", "video"),
        back_url=url_for("training_behavior"), back_label="Behavior datasets",
        workspace_base="/training/behavior",
    )


@bp.route("/api/datasets", methods=["GET"])
def api_list_datasets():
    return jsonify({"ok": True, "datasets": store.list_datasets()})


@bp.route("/api/datasets", methods=["POST"])
def api_create_dataset():
    data = request.get_json(silent=True) or {}
    name = data.get("name", "")
    classes = data.get("classes", [])
    capture_mode = data.get("capture_mode", "video")
    study_type = data.get("study_type", "")
    try:
        meta = store.create_dataset(name, classes, capture_mode, study_type)
    except store.DatasetError as exc:
        return jsonify({"ok": False, "error": str(exc)}), 400
    return jsonify({"ok": True, "dataset": meta})


@bp.route("/api/datasets/<name>", methods=["DELETE"])
def api_delete_dataset(name):
    # Refuse while this dataset is training — the background thread would
    # keep writing into the deleted directory.
    from blueprints.training import _jobs
    job = _jobs.get(name)
    if job and job.get("status") == "running":
        return jsonify({"ok": False, "error": "This dataset is currently training — wait for it to finish."}), 409
    try:
        store.delete_dataset(name)
    except store.DatasetError as exc:
        return jsonify({"ok": False, "error": str(exc)}), 404
    return jsonify({"ok": True})


@bp.route("/api/datasets/<name>")
def api_get_dataset(name):
    try:
        info = store.get_dataset_info(name)
    except store.DatasetError as exc:
        return jsonify({"ok": False, "error": str(exc)}), 404
    return jsonify({"ok": True, "dataset": info})


@bp.route("/api/datasets/<name>/record", methods=["POST"])
def api_record_clip(name):
    if "video" not in request.files:
        return jsonify({"ok": False, "error": "No video file received."}), 400
    try:
        store.load_meta(name)  # 404 if the dataset doesn't exist
        path = store.save_uploaded_clip(name, request.files["video"], request.form.get("prefix", "clip"))
    except store.DatasetError as exc:
        return jsonify({"ok": False, "error": str(exc)}), 404
    return jsonify({"ok": True, "path": path, "filename": os.path.basename(path)})


@bp.route("/api/datasets/<name>/snapshot", methods=["POST"])
def api_save_snapshot(name):
    if "image" not in request.files:
        return jsonify({"ok": False, "error": "No image received."}), 400
    try:
        store.load_meta(name)
        path = store.save_snapshot_frame(
            name,
            request.files["image"],
            batch=request.form.get("batch", ""),
            seq=int(request.form.get("seq", 1) or 1),
        )
    except store.DatasetError as exc:
        return jsonify({"ok": False, "error": str(exc)}), 404
    except ValueError:
        return jsonify({"ok": False, "error": "Invalid sequence number."}), 400
    return jsonify({
        "ok": True,
        "filename": os.path.basename(path),
        "size_bytes": os.path.getsize(path),
    })


_VIDEO_EXTS = (".mp4", ".webm", ".mov", ".avi", ".mkv", ".m4v")


@bp.route("/api/clip_video")
def api_clip_video():
    """Stream a clip to the browser for the Analyze replay — either a
    recorded clip (dataset+clip) or any video file the user browsed to
    (path). Range requests are enabled so the <video> element can seek."""
    from flask import send_file, abort
    path = (request.args.get("path") or "").strip()
    dataset = request.args.get("dataset", "")
    clip = os.path.basename(request.args.get("clip", ""))
    if path:
        full = os.path.abspath(os.path.expanduser(path))
    elif dataset and clip:
        try:
            full = os.path.join(store.dataset_dir(dataset), "raw_clips", clip)
        except store.DatasetError:
            abort(404)
    else:
        abort(400)
    if not os.path.isfile(full) or not full.lower().endswith(_VIDEO_EXTS):
        abort(404)
    return send_file(full, conditional=True)


@bp.route("/api/datasets/<name>/clips")
def api_list_clips(name):
    """List the recorded video clips in a dataset (for the Analyze step)."""
    try:
        store.load_meta(name)
    except store.DatasetError as exc:
        return jsonify({"ok": False, "error": str(exc)}), 404
    clips_dir = os.path.join(store.dataset_dir(name), "raw_clips")
    clips = []
    if os.path.isdir(clips_dir):
        clips = sorted(f for f in os.listdir(clips_dir) if f.lower().endswith((".webm", ".mp4")))
    return jsonify({"ok": True, "clips": clips})


@bp.route("/api/datasets/<name>/extract_frames", methods=["POST"])
def api_extract_frames(name):
    try:
        store.load_meta(name)
        written = store.extract_frames(name)
    except store.DatasetError as exc:
        return jsonify({"ok": False, "error": str(exc)}), 404
    return jsonify({"ok": True, "frames_written": written})


@bp.route("/api/datasets/<name>/import_images", methods=["POST"])
def api_import_images(name):
    """Copy images from a folder on disk into this dataset's labeling queue."""
    data = request.get_json(silent=True) or {}
    try:
        store.load_meta(name)
        count = store.import_images_from_folder(name, data.get("folder", ""))
    except store.DatasetError as exc:
        return jsonify({"ok": False, "error": str(exc)}), 400
    return jsonify({"ok": True, "imported": count})


@bp.route("/api/datasets/<name>/frames/next")
def api_next_frame(name):
    try:
        store.load_meta(name)
        pending = store.list_pending_frames(name)
    except store.DatasetError as exc:
        return jsonify({"ok": False, "error": str(exc)}), 404

    if not pending:
        return jsonify({"ok": True, "frame": None})

    frame_filename = pending[0]
    frame_path = os.path.join(store.dataset_dir(name), "frames_pending", frame_filename)
    try:
        suggestions = store.suggest_boxes(frame_path)
    except Exception:
        # The suggestion model is a convenience, not a hard requirement --
        # labeling still works with an empty suggestion list if it fails
        # (e.g. no internet on first run to download the COCO weights).
        suggestions = []

    return jsonify({
        "ok": True,
        "frame": {
            "filename": frame_filename,
            "url": f"/datasets/{name}/frames_pending/{frame_filename}",
            "remaining": len(pending),
            "suggestions": suggestions,
        },
    })


@bp.route("/datasets/<name>/frames_pending/<path:filename>")
def serve_pending_frame(name, filename):
    from flask import send_from_directory
    root = store.dataset_dir(name)
    return send_from_directory(os.path.join(root, "frames_pending"), filename)


@bp.route("/api/datasets/<name>/frames/<path:frame_filename>/unlabel", methods=["POST"])
def api_unlabel_frame(name, frame_filename):
    """Move an already-labeled frame back into the pending queue so the
    user can redo it; returns the frame with its saved boxes restored."""
    try:
        result = store.unlabel_frame(name, frame_filename)
        pending = store.list_pending_frames(name)
    except store.DatasetError as exc:
        return jsonify({"ok": False, "error": str(exc)}), 400
    return jsonify({
        "ok": True,
        "frame": {
            "filename": result["filename"],
            "url": f"/datasets/{name}/frames_pending/{result['filename']}",
            "remaining": len(pending),
            "suggestions": result["boxes"],
        },
    })


@bp.route("/api/datasets/<name>/frames/<path:frame_filename>/label", methods=["POST"])
def api_save_label(name, frame_filename):
    data = request.get_json(silent=True) or {}
    boxes = data.get("boxes", [])
    try:
        result = store.save_label(name, frame_filename, boxes)
    except store.DatasetError as exc:
        return jsonify({"ok": False, "error": str(exc)}), 400
    return jsonify({"ok": True, **result})

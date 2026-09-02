"""
Dataset Studio data layer
-------------------------
Filesystem helpers for the object-detection dataset pipeline: creating
datasets, extracting frames from recorded clips, and writing YOLO-format
labels. Kept separate from Flask routing (see blueprints/) so it can be
unit-tested without a request context.
"""

import json
import os
import re
import shutil
import time
import uuid
from datetime import datetime, timezone

import cv2
import yaml

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATASETS_DIR = os.path.join(BASE_DIR, "datasets")
os.makedirs(DATASETS_DIR, exist_ok=True)

NAME_RE = re.compile(r"[^A-Za-z0-9_\-]+")

# Every Nth labeled image goes to the validation split instead of train.
VAL_SPLIT_EVERY = 10

# Behavior study types for the "new fish behavior" pipeline, and the
# predefined behaviors under each. Shared by the select page and the
# server-side validation so they can't drift apart.
STUDY_BEHAVIORS = {
    "palatability": [
        "Approach without capture",
        "Pellet capture",
        "Pellet rejection/spitting",
        "Successful ingestion",
        "Repeated capture/rejection",
    ],
    "attractability": [
        "Exploration",
        "Approach to Zone B1",
        "Approach to Zone B2",
        "Feed-Zone Occupancy",
        "No approach",
    ],
}

STUDY_LABELS = {
    "palatability": ("Palatability", "How fish handle and ingest pellets"),
    "attractability": ("Attractability", "How fish move toward the feed zone"),
}

# Behaviors that are actually implemented today. Everything else in
# STUDY_BEHAVIORS is shown as "coming soon" and can't be opened yet.
ENABLED_BEHAVIORS = {
    ("palatability", "Pellet capture"),
}

# Lazily-loaded pretrained COCO model used only to suggest boxes while labeling.
_coco_model = None
# If the model can't be loaded (e.g. no internet to download the weights),
# remember that and stop retrying — labeling works fine without suggestions,
# and retrying the download on every frame would make the Label tab crawl.
_coco_model_failed = False


class DatasetError(ValueError):
    """Raised for invalid dataset names/paths or missing datasets."""


def sanitize_dataset_name(name: str) -> str:
    name = (name or "").strip()
    name = NAME_RE.sub("_", name).strip("_")
    if not name:
        raise DatasetError("Dataset name must contain at least one letter, number, - or _.")
    return name


def dataset_dir(name: str) -> str:
    """Resolve a dataset's directory, guarding against path traversal."""
    safe_name = sanitize_dataset_name(name)
    path = os.path.abspath(os.path.join(DATASETS_DIR, safe_name))
    if os.path.dirname(path) != os.path.abspath(DATASETS_DIR):
        raise DatasetError("Invalid dataset name.")
    return path


def _subdirs(root: str) -> dict:
    return {
        "raw_clips": os.path.join(root, "raw_clips"),
        "frames_pending": os.path.join(root, "frames_pending"),
        "images_train": os.path.join(root, "images", "train"),
        "images_val": os.path.join(root, "images", "val"),
        "labels_train": os.path.join(root, "labels", "train"),
        "labels_val": os.path.join(root, "labels", "val"),
        "models": os.path.join(root, "models"),
    }


def list_datasets() -> list:
    if not os.path.isdir(DATASETS_DIR):
        return []
    out = []
    for name in sorted(os.listdir(DATASETS_DIR)):
        meta_path = os.path.join(DATASETS_DIR, name, "meta.json")
        if os.path.isfile(meta_path):
            out.append(get_dataset_info(name))
    return out


def create_dataset(name: str, classes: list, capture_mode: str = "video",
                   study_type: str = "") -> dict:
    safe_name = sanitize_dataset_name(name)
    root = dataset_dir(safe_name)
    if os.path.isdir(root):
        raise DatasetError(f"A dataset named '{safe_name}' already exists.")

    classes = [c.strip() for c in classes if c.strip()]
    if not classes:
        raise DatasetError("Provide at least one class name.")

    if capture_mode not in ("video", "snapshot"):
        capture_mode = "video"
    if study_type not in ("palatability", "attractability"):
        study_type = ""

    os.makedirs(root, exist_ok=True)
    for d in _subdirs(root).values():
        os.makedirs(d, exist_ok=True)

    meta = {
        "name": safe_name,
        "classes": classes,
        "capture_mode": capture_mode,
        "study_type": study_type,
        "behavior": classes[0] if study_type else "",
        "created_at": datetime.now(timezone.utc).isoformat(),
    }
    save_meta(safe_name, meta)
    write_data_yaml(safe_name)
    return meta


def start_behavior_dataset(study_type: str, behavior: str) -> str:
    """Resolve the dataset for a (study type, behavior) pick, creating it
    on first use and reusing it afterward so repeated recordings of the
    same behavior accumulate. Returns the dataset name."""
    if study_type not in STUDY_BEHAVIORS:
        raise DatasetError("Unknown study type.")
    if behavior not in STUDY_BEHAVIORS[study_type]:
        raise DatasetError("Unknown behavior for this study type.")
    if (study_type, behavior) not in ENABLED_BEHAVIORS:
        raise DatasetError("This behavior isn't available yet — coming soon.")

    safe = sanitize_dataset_name(f"{study_type}_{behavior}")
    root = dataset_dir(safe)
    if not os.path.isfile(os.path.join(root, "meta.json")):
        create_dataset(safe, [behavior], "video", study_type)
    return safe


def delete_dataset(name: str) -> None:
    """Permanently remove a dataset: clips, frames, labels, and models.
    dataset_dir() already guards against path traversal."""
    root = dataset_dir(name)
    if not os.path.isdir(root) or not os.path.isfile(os.path.join(root, "meta.json")):
        raise DatasetError(f"No such dataset: {name}")
    shutil.rmtree(root)


def meta_path(name: str) -> str:
    return os.path.join(dataset_dir(name), "meta.json")


def load_meta(name: str) -> dict:
    path = meta_path(name)
    if not os.path.isfile(path):
        raise DatasetError(f"No such dataset: {name}")
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def save_meta(name: str, meta: dict) -> None:
    with open(meta_path(name), "w", encoding="utf-8") as f:
        json.dump(meta, f, indent=2)


def write_data_yaml(name: str) -> str:
    root = dataset_dir(name)
    meta = load_meta(name)
    data = {
        "path": root,
        "train": "images/train",
        "val": "images/val",
        "nc": len(meta["classes"]),
        "names": meta["classes"],
    }
    path = os.path.join(root, "data.yaml")
    with open(path, "w", encoding="utf-8") as f:
        yaml.safe_dump(data, f, sort_keys=False)
    return path


def _count_files(path: str, exts) -> int:
    if not os.path.isdir(path):
        return 0
    return sum(1 for f in os.listdir(path) if f.lower().endswith(exts))


def _infer_capture_mode(sub: dict) -> str:
    """Best-effort capture mode for datasets created before the mode was
    stored in meta.json: clips mean video; snapshot-named frames mean
    snapshot; otherwise assume video (Dataset Studio's original mode)."""
    if _count_files(sub["raw_clips"], (".webm", ".mp4")) > 0:
        return "video"
    for d in (sub["frames_pending"], sub["images_train"], sub["images_val"]):
        if os.path.isdir(d) and any(f.startswith("snap_") for f in os.listdir(d)):
            return "snapshot"
    return "video"


def get_dataset_info(name: str) -> dict:
    meta = load_meta(name)
    root = dataset_dir(name)
    sub = _subdirs(root)
    if meta.get("capture_mode") not in ("video", "snapshot"):
        meta["capture_mode"] = _infer_capture_mode(sub)
    meta["counts"] = {
        "clips": _count_files(sub["raw_clips"], (".webm", ".mp4")),
        "frames_pending": _count_files(sub["frames_pending"], (".jpg", ".jpeg", ".png")),
        "images_train": _count_files(sub["images_train"], (".jpg", ".jpeg", ".png")),
        "images_val": _count_files(sub["images_val"], (".jpg", ".jpeg", ".png")),
    }
    models = []
    if os.path.isdir(sub["models"]):
        for run_name in sorted(os.listdir(sub["models"])):
            weight = os.path.join(sub["models"], run_name, "best.pt")
            if os.path.isfile(weight):
                models.append({"run_name": run_name, "path": weight})
    meta["models"] = models
    return meta


def save_uploaded_clip(name: str, file_storage, prefix: str = "clip") -> str:
    root = dataset_dir(name)
    clips_dir = _subdirs(root)["raw_clips"]
    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    safe_prefix = NAME_RE.sub("_", (prefix or "clip").strip()).strip("_") or "clip"
    filename = f"{safe_prefix}_{timestamp}.webm"
    full_path = os.path.join(clips_dir, filename)
    counter = 1
    base_full_path = full_path
    while os.path.exists(full_path):
        base, ext = os.path.splitext(base_full_path)
        full_path = f"{base}_{counter}{ext}"
        counter += 1
    file_storage.save(full_path)
    return full_path


def save_snapshot_frame(name: str, file_storage, batch: str = "", seq: int = 1) -> str:
    """Save a still snapshot straight into frames_pending/ — snapshots are
    already single frames, so they skip the clip/extract step and are
    immediately ready for labeling."""
    root = dataset_dir(name)
    frames_dir = _subdirs(root)["frames_pending"]
    batch = NAME_RE.sub("_", (batch or "").strip()).strip("_") or datetime.now().strftime("%Y%m%d_%H%M%S")
    frame_id = f"snap_{batch}_{int(seq):03d}_{uuid.uuid4().hex[:6]}"
    path = os.path.join(frames_dir, f"{frame_id}.jpg")
    file_storage.save(path)
    return path


def _load_coco_model():
    global _coco_model, _coco_model_failed
    if os.environ.get("DISABLE_BOX_SUGGESTIONS"):
        # Escape hatch for offline machines: without it, the first labeling
        # request can stall for a long time while Ultralytics tries (and
        # fails) to download the suggestion weights.
        raise RuntimeError("Box suggestions disabled via DISABLE_BOX_SUGGESTIONS.")
    if _coco_model_failed:
        raise RuntimeError("Box-suggestion model is unavailable (weights could not be loaded).")
    if _coco_model is None:
        try:
            from ultralytics import YOLO

            _coco_model = YOLO("yolov8n.pt")
        except Exception:
            _coco_model_failed = True
            raise
    return _coco_model


def suggest_boxes(image_path: str, conf: float = 0.35) -> list:
    """Run the pretrained COCO model on a frame to pre-fill candidate boxes.

    Returns normalized [0,1] boxes with the COCO class name attached, so the
    labeling UI can offer them as a starting point (the user picks which of
    the dataset's own classes each box corresponds to, or discards it).
    """
    model = _load_coco_model()
    results = model.predict(image_path, conf=conf, verbose=False)
    boxes = []
    if not results:
        return boxes
    result = results[0]
    names = result.names
    h, w = result.orig_shape
    for box in result.boxes:
        x1, y1, x2, y2 = box.xyxy[0].tolist()
        boxes.append({
            "coco_label": names[int(box.cls[0])],
            "confidence": float(box.conf[0]),
            "x": x1 / w,
            "y": y1 / h,
            "width": (x2 - x1) / w,
            "height": (y2 - y1) / h,
        })
    return boxes


def extract_frames(name: str, fps: float = 1.0) -> int:
    """Sample frames from any clip in raw_clips/ not yet extracted, writing
    them into frames_pending/. Returns the number of new frames written.

    A clip is considered "processed" once a sidecar marker file
    (`<clip>.extracted`) exists next to it, so re-running extraction is
    idempotent and doesn't re-sample the same clip twice.
    """
    root = dataset_dir(name)
    sub = _subdirs(root)
    clips_dir = sub["raw_clips"]
    out_dir = sub["frames_pending"]
    if not os.path.isdir(clips_dir):
        return 0

    written = 0
    for clip_name in sorted(os.listdir(clips_dir)):
        if not clip_name.lower().endswith((".webm", ".mp4")):
            continue
        clip_path = os.path.join(clips_dir, clip_name)
        marker_path = clip_path + ".extracted"
        if os.path.exists(marker_path):
            continue

        cap = cv2.VideoCapture(clip_path)
        if not cap.isOpened():
            cap.release()
            continue

        source_fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
        step = max(int(round(source_fps / fps)), 1)
        clip_stem = os.path.splitext(clip_name)[0]

        frame_idx = 0
        saved_idx = 0
        while True:
            ok, frame = cap.read()
            if not ok:
                break
            if frame_idx % step == 0:
                frame_id = f"{clip_stem}_{saved_idx:04d}_{uuid.uuid4().hex[:6]}"
                out_path = os.path.join(out_dir, f"{frame_id}.jpg")
                cv2.imwrite(out_path, frame)
                saved_idx += 1
                written += 1
            frame_idx += 1
        cap.release()

        with open(marker_path, "w") as f:
            f.write(str(time.time()))

    return written


IMPORT_IMAGE_EXTS = (".jpg", ".jpeg", ".png", ".bmp", ".webp")


def import_images_from_folder(name: str, folder: str) -> int:
    """Copy image files from a folder on disk into a dataset's labeling
    queue (frames_pending/). Used to bring in externally-sourced images
    (e.g. a downloaded dataset) for labeling. Returns the count imported."""
    root = dataset_dir(name)  # validates the dataset name / path
    frames_dir = _subdirs(root)["frames_pending"]
    os.makedirs(frames_dir, exist_ok=True)

    folder = os.path.abspath(os.path.expanduser(os.path.expandvars((folder or "").strip())))
    if not folder or not os.path.isdir(folder):
        raise DatasetError("That folder does not exist on this computer.")

    imported = 0
    for fn in sorted(os.listdir(folder)):
        if not fn.lower().endswith(IMPORT_IMAGE_EXTS):
            continue
        src = os.path.join(folder, fn)
        if not os.path.isfile(src):
            continue
        stem, ext = os.path.splitext(fn)
        safe = NAME_RE.sub("_", stem).strip("_") or "img"
        dst = os.path.join(frames_dir, f"import_{safe}_{uuid.uuid4().hex[:6]}{ext.lower()}")
        shutil.copy2(src, dst)
        imported += 1

    return imported


def list_pending_frames(name: str) -> list:
    root = dataset_dir(name)
    frames_dir = _subdirs(root)["frames_pending"]
    if not os.path.isdir(frames_dir):
        return []
    return sorted(f for f in os.listdir(frames_dir) if f.lower().endswith((".jpg", ".jpeg", ".png")))


def save_label(name: str, frame_filename: str, boxes: list) -> dict:
    """Write a YOLO-format label file for a pending frame and move the
    image+label pair into the train or val split, removing it from
    frames_pending/.

    `boxes` items: {"class_id": int, "x": float, "y": float, "width": float,
    "height": float} — all in normalized [0,1] top-left + size form, which
    this function converts to YOLO's center-x/center-y/width/height form.
    """
    root = dataset_dir(name)
    sub = _subdirs(root)
    frame_filename = os.path.basename(frame_filename)
    src_path = os.path.join(sub["frames_pending"], frame_filename)
    if not os.path.isfile(src_path):
        raise DatasetError(f"No such pending frame: {frame_filename}")

    meta = load_meta(name)
    num_classes = len(meta["classes"])

    lines = []
    for b in boxes:
        class_id = int(b["class_id"])
        if not (0 <= class_id < num_classes):
            raise DatasetError(f"Invalid class_id {class_id} for dataset with {num_classes} classes.")
        cx = b["x"] + b["width"] / 2
        cy = b["y"] + b["height"] / 2
        lines.append(f"{class_id} {cx:.6f} {cy:.6f} {b['width']:.6f} {b['height']:.6f}")

    existing = _count_files(sub["images_train"], (".jpg", ".jpeg", ".png")) + \
        _count_files(sub["images_val"], (".jpg", ".jpeg", ".png"))
    split = "val" if (existing + 1) % VAL_SPLIT_EVERY == 0 else "train"

    stem = os.path.splitext(frame_filename)[0]
    dst_image = os.path.join(sub[f"images_{split}"], frame_filename)
    dst_label = os.path.join(sub[f"labels_{split}"], f"{stem}.txt")

    os.rename(src_path, dst_image)
    with open(dst_label, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + ("\n" if lines else ""))

    return {"split": split, "image": dst_image, "label": dst_label, "box_count": len(lines)}


def unlabel_frame(name: str, frame_filename: str) -> dict:
    """Reverse save_label for one frame: move the image out of its
    train/val split back into frames_pending/ and delete its label file,
    returning the boxes that were saved so the UI can restore them for
    re-editing (same normalized top-left form save_label accepts).
    """
    root = dataset_dir(name)
    sub = _subdirs(root)
    frame_filename = os.path.basename(frame_filename)
    stem = os.path.splitext(frame_filename)[0]

    for split in ("train", "val"):
        img_path = os.path.join(sub[f"images_{split}"], frame_filename)
        if not os.path.isfile(img_path):
            continue

        boxes = []
        lbl_path = os.path.join(sub[f"labels_{split}"], f"{stem}.txt")
        if os.path.isfile(lbl_path):
            with open(lbl_path, "r", encoding="utf-8") as f:
                for line in f:
                    parts = line.split()
                    if len(parts) != 5:
                        continue
                    class_id = int(parts[0])
                    cx, cy, w, h = (float(p) for p in parts[1:])
                    boxes.append({
                        "class_id": class_id,
                        "x": cx - w / 2,
                        "y": cy - h / 2,
                        "width": w,
                        "height": h,
                    })
            os.remove(lbl_path)

        os.rename(img_path, os.path.join(sub["frames_pending"], frame_filename))
        return {"filename": frame_filename, "boxes": boxes}

    raise DatasetError(f"No labeled frame named {frame_filename} was found.")

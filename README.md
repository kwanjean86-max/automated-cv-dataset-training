# Capture Studio — local webcam recorder

A small local web app for recording webcam video as training data. Runs entirely
on your machine: a Flask server serves the page, and finished recordings are
written straight to a folder path you type in — no cloud, no upload elsewhere.

## Setup

```bash
cd webcam-recorder
python -m venv venv
source venv/bin/activate      # Windows: venv\Scripts\activate
pip install -r requirements.txt
```

## Run

```bash
python app.py
```

Then open **http://localhost:5000** in Chrome, Edge, or Firefox.

## Using it

Training Mode offers two capture workflows:

- **New fish species** — a guided end-to-end pipeline: create a dataset (name + the
  species classes to recognize), capture a burst of still snapshots (you choose how
  many and the interval), label them with bounding boxes, then train a YOLO model and
  try it in Test Mode. Snapshots go straight into the labeling queue — no frame
  extraction step needed.
- **New fish behavior** — the same guided pipeline for video: create a dataset (name +
  behavior classes), record webcam clips into it, extract and label frames, then train
  and test. A quick recorder (linked from that page) still saves ad hoc clips straight
  to a folder without a dataset.

For ad hoc video recording (the quick recorder):

1. Click **Turn on camera** and allow camera/microphone access when your browser asks.
2. Type the folder you want clips saved to in **Save location** (e.g. `/Users/you/datasets/faces`
   or `C:\data\clips`), or click **Browse…** to pick it in a Windows-Explorer-style folder
   picker (navigate drives and folders, create a new folder, then click *Select Folder*).
   Typed paths are created automatically if they don't exist yet. Leave the field blank to use
   the default `recordings/` folder next to `app.py`.
3. Optionally set a **filename prefix** — files save as `prefix_YYYYMMDD_HHMMSS.webm`.
4. Click **Record** to start. **Pause** freezes recording without cutting the clip;
   **Resume** continues the same clip. **Stop & save** finalizes the clip and uploads
   it to the server, which writes it to your chosen folder.
5. Saved clips appear in the **Session log** on the right.

## Notes on how it works

- Video capture and recording happen in the browser via `getUserMedia` +
  `MediaRecorder` (format: WebM, VP9/VP8 + Opus audio, whatever your browser supports).
- Pause/resume uses `MediaRecorder`'s native pause — it's the same clip and file,
  not separate segments.
- On **Stop**, the browser assembles the recorded chunks into one file and uploads
  it once to `/api/save`, which writes it to disk under the folder you specified.
- Because file saving happens through the local Flask server rather than the
  browser's file-system sandbox, you can point it at any folder on disk
  (e.g. your ML training-data directory) rather than only your Downloads folder.

## Dataset Studio: build a dataset and train an object detector

Beyond ad hoc recording, **Dataset Studio** (linked from the menu) automates the whole
path from webcam footage to a trained detector, entirely on localhost:

1. **Create a dataset** at `/datasets` — give it a name and a comma-separated list of
   classes to detect (e.g. `hammer, wrench, screwdriver`).
2. **Record** clips for that dataset in the workspace's Record tab. They're saved into
   `datasets/<name>/raw_clips/`.
3. **Label** — click "Extract frames from clips" to sample still frames from your
   footage (~1/sec) into a labeling queue. Each frame is shown with boxes *suggested*
   by a general pretrained model (COCO), which you can drag/resize/delete, reassign to
   one of your own classes, or add new boxes for objects the pretrained model doesn't
   recognize. Saving a frame writes a YOLO-format label and files it into a train/val
   split automatically.
4. **Train** — set epochs/image size/base model and click Start training. Training
   (via [Ultralytics](https://docs.ultralytics.com/) YOLOv8, fine-tuned from a small
   pretrained checkpoint) runs in the background; progress is polled live. The best
   checkpoint is saved under `datasets/<name>/models/<run>/best.pt`.
5. **Test** — open Test Mode, pick your dataset and a trained run, turn on the camera,
   and click "Start detecting" to see live bounding boxes over your webcam feed. Test
   Mode doesn't save anything to disk.

**Setup cost:** `pip install -r requirements.txt` now also pulls in Ultralytics/PyTorch
and OpenCV (a few hundred MB). The first time you label or train, Ultralytics
downloads a small pretrained checkpoint (`yolov8n.pt`) from the internet — a one-time
step; everything after that runs fully offline. Training runs on CPU by default (fine
for small datasets); a GPU with PyTorch/CUDA installed will be used automatically if
present.

## Converting to another format for training

Clips save as `.webm`. If your training pipeline needs `.mp4` or raw frames, convert
with `ffmpeg`, e.g.:

```bash
ffmpeg -i clip_20260708_120000.webm -c:v libx264 -c:a aac clip_20260708_120000.mp4
```

## Troubleshooting

- **Camera doesn't turn on**: most browsers only allow camera access on `localhost`
  or `https://`, which `http://localhost:5000` already satisfies. Check the browser's
  address-bar permissions icon if you previously blocked access.
- **"Folder exists but is not writable"**: the server process doesn't have permission
  to write there — pick a folder your user account owns, or fix folder permissions.
- **Nothing saves on Stop**: check the terminal running `app.py` for errors, and
  confirm the folder path you typed is valid for your OS (forward slashes on
  macOS/Linux, `C:\...` or `C:/...` on Windows both work).

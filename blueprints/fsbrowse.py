"""
Folder browsing endpoints backing the "Browse..." folder picker in the UI.

The browser sandbox can't reveal absolute paths from a native file dialog,
so the picker is rendered by the page and navigates the server's filesystem
through these endpoints instead. Like the rest of the app this assumes a
trusted local user on their own machine: we list directories they ask for,
but never files, and never modify anything except explicit "new folder"
requests.
"""

import os
import string

from flask import Blueprint, jsonify, request

bp = Blueprint("fsbrowse", __name__, url_prefix="/api/fs")

# Characters Windows forbids in folder names; also rejected on other OSes
# to keep datasets portable.
_BAD_NAME_CHARS = set('\\/:*?"<>|')


def _list_drives():
    """Available drive roots on Windows (C:\\, D:\\, ...); empty elsewhere."""
    if os.name != "nt":
        return []
    drives = []
    for letter in string.ascii_uppercase:
        root = f"{letter}:\\"
        if os.path.exists(root):
            drives.append({"name": f"Local Disk ({letter}:)", "path": root})
    return drives


def _quick_access():
    """Home plus the common user folders that actually exist."""
    home = os.path.expanduser("~")
    places = [{"name": "Home", "path": home}]
    for label in ("Desktop", "Documents", "Downloads", "Pictures", "Videos"):
        candidate = os.path.join(home, label)
        if os.path.isdir(candidate):
            places.append({"name": label, "path": candidate})
    if os.name != "nt":
        places.append({"name": "This PC (/)", "path": os.path.abspath(os.sep)})
    return places


@bp.route("/list", methods=["POST"])
def list_dir():
    """List the subfolders of a directory (never files).

    Empty/missing path starts at the user's home folder. The response also
    carries drives + quick-access places so the picker can render its
    sidebar from a single request.
    """
    data = request.get_json(silent=True) or {}
    raw = (data.get("path") or "").strip()
    if not raw:
        raw = os.path.expanduser("~")

    # When picking a file, the caller passes the extensions to show
    # (e.g. [".mp4", ".webm"]); otherwise only folders are listed.
    exts = tuple(e.lower() for e in (data.get("exts") or []))

    path = os.path.abspath(os.path.expanduser(os.path.expandvars(raw)))
    if not os.path.isdir(path):
        return jsonify({"ok": False, "error": f"Not a folder: {path}"}), 400

    try:
        names = os.listdir(path)
    except PermissionError:
        return jsonify({"ok": False, "error": f"Permission denied: {path}"}), 403
    except OSError as exc:
        return jsonify({"ok": False, "error": str(exc)}), 400

    entries = []
    files = []
    for name in sorted(names, key=str.lower):
        # Skip hidden/system clutter (.git, $RECYCLE.BIN, ...). The user can
        # still reach a hidden folder by typing its path in the text field.
        if name.startswith((".", "$")):
            continue
        full = os.path.join(path, name)
        try:
            if os.path.isdir(full) and not os.path.islink(full):
                entries.append({"name": name, "path": full})
            elif exts and os.path.isfile(full) and name.lower().endswith(exts):
                files.append({"name": name, "path": full})
        except OSError:
            continue

    parent = os.path.dirname(path)
    if parent == path:  # already at a root like C:\ or /
        parent = None

    return jsonify({
        "ok": True,
        "path": path,
        "parent": parent,
        "sep": os.sep,
        "entries": entries,
        "files": files,
        "drives": _list_drives(),
        "places": _quick_access(),
    })


@bp.route("/mkdir", methods=["POST"])
def make_dir():
    """Create a single new subfolder inside an existing directory."""
    data = request.get_json(silent=True) or {}
    parent = (data.get("path") or "").strip()
    name = (data.get("name") or "").strip().rstrip(". ")

    if not name or _BAD_NAME_CHARS & set(name):
        return jsonify({"ok": False, "error": 'Folder names cannot contain \\ / : * ? " < > |'}), 400
    if not parent or not os.path.isdir(parent):
        return jsonify({"ok": False, "error": "Parent folder does not exist."}), 400

    new_path = os.path.join(os.path.abspath(parent), name)
    try:
        os.makedirs(new_path, exist_ok=False)
    except FileExistsError:
        return jsonify({"ok": False, "error": "A folder with that name already exists."}), 400
    except OSError as exc:
        return jsonify({"ok": False, "error": str(exc)}), 400

    return jsonify({"ok": True, "path": new_path})

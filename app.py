import math
import sqlite3  # Direct database access with explicit transaction and locking control
import uuid  # Generates temporary unique names so renamed views can be swapped
from contextlib import contextmanager  # Builds the managed database connection helper
from pathlib import Path  # Resolves the database file location

from flask import Flask, request, json, jsonify, render_template, make_response
from werkzeug.exceptions import RequestEntityTooLarge  # Flask uses this exception when a request exceeds MAX_CONTENT_LENGTH.

# Configure application
app = Flask(__name__)

# Ensure templates are auto-reloaded
app.config["TEMPLATES_AUTO_RELOAD"] = True

# Shared render size and limits passed from Flask through the browser to the workers and WASM module
CANVAS_WIDTH = 1000  # Full resolution on Retina 2x screen with a 500x500px canvas display size
CANVAS_HEIGHT = 1000
MIN_X_MB = -2.0
MAX_X_MB = 0.5
MIN_Y_MB = -1.25
MAX_Y_MB = 1.25
C_INT_MAX = 2_147_483_647  # Maximum signed int passed through the WASM interface
MIN_ZOOM_FACTOR = 1
MAX_ZOOM_FACTOR = 100_000_000_000_000  # Hard cap with 64-bit precision
MIN_MAX_ITER = 10_000
MAX_MAX_ITER = C_INT_MAX
MAX_VIEW_NAME_LENGTH = 30
PIXEL_COUNT = CANVAS_WIDTH * CANVAS_HEIGHT
INT_ARRAY_BYTES = PIXEL_COUNT * 4
FLOAT_ARRAY_BYTES = PIXEL_COUNT * 8
ITERATION_DATA_BYTES = INT_ARRAY_BYTES + FLOAT_ARRAY_BYTES
# Allow a small amount of multipart form overhead while bounding request memory use
app.config["MAX_CONTENT_LENGTH"] = ITERATION_DATA_BYTES + 100_000

# SQLite database file holding saved views and their iteration data
DATABASE_PATH = Path(__file__).resolve().with_name("mandelbrot.db")
if not DATABASE_PATH.is_file():
    raise RuntimeError(f"Database file not found: {DATABASE_PATH}")


@contextmanager
def open_database():
    """Yield a short-lived connection; commit on success, roll back on any exception, and always close it."""
    # mode=rw opens the existing file only, so a missing database is an error instead of a silently created empty one
    connection = sqlite3.connect(f"{DATABASE_PATH.as_uri()}?mode=rw", uri=True, timeout=5)
    connection.row_factory = sqlite3.Row  # Rows can be read by column name and converted to dicts
    try:
        # Foreign keys are off by default in SQLite and must be enabled on every connection for the deletion cascade
        connection.execute("PRAGMA foreign_keys = ON")
        with connection:
            yield connection
    finally:
        connection.close()


def bad_request(message):
    """Return client validation errors in the JSON shape expected by the frontend."""
    return jsonify({"success": False, "error": message}), 400


def parse_view_parameters(form):
    """Validate form values and return normalized parameters or a JSON error response."""
    required_fields = (
        "name", "cr", "ci", "colorset", "colorplot",
        "huefactor", "huestart", "zoomfactor", "maxiter"
    )
    if any(form.get(field) is None for field in required_fields):
        return None, bad_request("All parameters are required")

    name = form.get("name").strip()
    if not name:
        return None, bad_request("Name is required")
    if len(name) > MAX_VIEW_NAME_LENGTH:
        return None, bad_request(
            f"Name must be {MAX_VIEW_NAME_LENGTH} characters or less"
        )

    colorset = form.get("colorset")
    colorplot = form.get("colorplot")
    if colorset not in {"rainbow", "custom"}:
        return None, bad_request("Invalid color set")
    if colorplot not in {"smooth", "bands"}:
        return None, bad_request("Invalid color plot")

    try:
        cr = float(form.get("cr"))
        ci = float(form.get("ci"))
        zoomfactor = float(form.get("zoomfactor"))
        huefactor = int(form.get("huefactor"))
        huestart = int(form.get("huestart"))
        maxiter = int(form.get("maxiter"))
    except (TypeError, ValueError, OverflowError):
        return None, bad_request("Invalid parameter format")

    # Explicit finiteness checks are required because NaN can evade ordinary range comparisons
    if not math.isfinite(cr) or not MIN_X_MB <= cr <= MAX_X_MB:
        return None, bad_request(f"cr must be finite and between {MIN_X_MB} and {MAX_X_MB}")
    if not math.isfinite(ci) or not MIN_Y_MB <= ci <= MAX_Y_MB:
        return None, bad_request(f"ci must be finite and between {MIN_Y_MB} and {MAX_Y_MB}")
    if not math.isfinite(zoomfactor) or not MIN_ZOOM_FACTOR <= zoomfactor <= MAX_ZOOM_FACTOR:
        return None, bad_request(
            f"Zoom factor must be finite and between {MIN_ZOOM_FACTOR} and {MAX_ZOOM_FACTOR:,}"
        )
    if not 1 <= huefactor <= 50:
        return None, bad_request("Hue factor must be between 1 and 50")
    if not 0 <= huestart <= 360:
        return None, bad_request("Hue start must be between 0 and 360")
    if not MIN_MAX_ITER <= maxiter <= MAX_MAX_ITER:
        return None, bad_request(
            f"Max iterations must be between {MIN_MAX_ITER:,} and {MAX_MAX_ITER:,}"
        )

    return {
        "name": name,
        "cr": cr,
        "ci": ci,
        "colorset": colorset,
        "colorplot": colorplot,
        "huefactor": huefactor,
        "huestart": huestart,
        "zoomfactor": zoomfactor,
        "maxiter": maxiter,
    }, None


def get_json_object():
    """Require a valid JSON object before route handlers access request fields."""
    if not request.is_json:
        return None, bad_request("A JSON request body is required")
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return None, bad_request("Request body must be a JSON object")
    return data, None


@app.errorhandler(RequestEntityTooLarge)
def handle_request_too_large(_):
    # Keep oversized-upload failures in the same JSON format as other API errors
    return jsonify({"success": False, "error": "Request is too large"}), 413


# Standard route for homepage, renders the main interface
@app.route("/", methods=["GET"])
def index():
    return render_template(
        "index.html",
        canvas_width=CANVAS_WIDTH,
        canvas_height=CANVAS_HEIGHT,
        min_x_mb=MIN_X_MB,
        max_x_mb=MAX_X_MB,
        min_y_mb=MIN_Y_MB,
        max_y_mb=MAX_Y_MB,
        c_int_max=C_INT_MAX,
        min_zoom_factor=MIN_ZOOM_FACTOR,
        max_zoom_factor=MAX_ZOOM_FACTOR,
        min_max_iter=MIN_MAX_ITER,
        max_max_iter=MAX_MAX_ITER,
        max_view_name_length=MAX_VIEW_NAME_LENGTH,
    )


# Route to pull all saved views as JSON data to list in the pull-down menu and in the modal table
@app.route("/list_views", methods=["GET"])
def get_views():
    try:
        # Sort explicitly by id so the newest saved view comes last; without ORDER BY, SQLite does not guarantee row order
        with open_database() as connection:
            rows = connection.execute("SELECT id, name, cr, ci, colorset, colorplot, huefactor, huestart, zoomfactor, maxiter FROM mandelbrot ORDER BY id").fetchall()
        return jsonify([dict(row) for row in rows])
    except Exception:
        # Log diagnostics server-side, but don't expose database details to the client
        app.logger.exception("Failed to list saved views")
        return jsonify({"success": False, "error": "Could not load saved views"}), 500


# Route to download the full set of parameters, settings and binary blobs of iteration data for a specific view, identified by its id in the URL path, and stream it out as a single binary response
@app.route("/download_view/<int:mb_id>", methods=["GET"])  # Dynamically extract id from URL
def download_view(mb_id):
    try:
        with open_database() as connection:
            db_data = connection.execute("""
                SELECT m.cr, m.ci, m.colorset, m.colorplot, m.huefactor, m.huestart, m.zoomfactor, m.maxiter, b.int_array, b.float_array
                FROM mandelbrot m
                INNER JOIN array_blobs b ON m.id = b.data_id
                WHERE m.id = ?
            """, (mb_id,)).fetchone()
        if db_data is None:
            return jsonify({"success": False, "error": "View not found"}), 404

        int_blob = db_data["int_array"]
        float_blob = db_data["float_array"]
        # Reject corrupted or incomplete records before returning bytes the browser will interpret as typed arrays of fixed dimensions
        if (not isinstance(int_blob, (bytes, bytearray)) or len(int_blob) != INT_ARRAY_BYTES or
                not isinstance(float_blob, (bytes, bytearray)) or len(float_blob) != FLOAT_ARRAY_BYTES):
            # Keep the error response generic while retaining diagnostics in the server log
            app.logger.error("Saved view %s has invalid iteration data", mb_id)
            return jsonify({"success": False, "error": "Saved view data is invalid"}), 500

        metadata = {
            "cr": db_data["cr"],
            "ci": db_data["ci"],
            "colorset": db_data["colorset"],
            "colorplot": db_data["colorplot"],
            "huefactor": db_data["huefactor"],
            "huestart": db_data["huestart"],
            "zoomfactor": db_data["zoomfactor"],
            "maxiter": db_data["maxiter"]
        }
        metadata_bytes = (json.dumps(metadata) + "\n").encode("utf-8")
        response = make_response(metadata_bytes + int_blob + float_blob)
        response.headers["Content-Type"] = "application/octet-stream"
        return response
    except Exception:
        # Keep the error response generic while retaining diagnostics in the server log
        app.logger.exception("Failed to download saved view %s", mb_id)
        return jsonify({"success": False, "error": "Could not load saved view"}), 500


# Route to upload the full set of parameters, settings and iteration data arrays for the view currently being displayed to the database
@app.route("/upload_view", methods=["POST"])
def upload_view():
    # Treat all form fields as untrusted; browser-side validation is not sufficient
    parameters, error_response = parse_view_parameters(request.form)
    if error_response:
        return error_response

    # Get the iteration data and transform them into Binary Large Objects (BLOBs)
    if "iterationData" not in request.files:
        return bad_request("Iteration data is required")
    # Read at most one byte beyond the expected size so oversized files are detected without loading an arbitrarily large upload into memory
    raw_bytes = request.files["iterationData"].read(ITERATION_DATA_BYTES + 1)
    if len(raw_bytes) != ITERATION_DATA_BYTES:
        return bad_request("Iteration data has an invalid size")
    # Split the binary payload into the exact typed-array buffers used by the client
    int_blob = raw_bytes[:INT_ARRAY_BYTES]
    float_blob = raw_bytes[INT_ARRAY_BYTES:]

    # Insert the new view data into the database
    try:
        # Keep the view and its iteration blobs in one transaction so either both rows persist or neither does
        with open_database() as connection:
            connection.execute("BEGIN IMMEDIATE")  # Take the write lock before checking the name, so concurrent uploads cannot race
            existing = connection.execute(
                "SELECT id FROM mandelbrot WHERE name = ?",
                (parameters["name"],)
            ).fetchone()
            if existing:
                return bad_request("A view with this name already exists")

            cursor = connection.execute("""
                INSERT INTO mandelbrot
                    (name, cr, ci, colorset, colorplot, huefactor, huestart, zoomfactor, maxiter)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """, (
                parameters["name"], parameters["cr"], parameters["ci"],
                parameters["colorset"], parameters["colorplot"],
                parameters["huefactor"], parameters["huestart"],
                parameters["zoomfactor"], parameters["maxiter"]
            ))
            mb_id = cursor.lastrowid
            connection.execute(
                """INSERT INTO array_blobs
                    (data_id, int_array, float_array) VALUES (?, ?, ?)""",
                (mb_id, int_blob, float_blob)
            )
        return jsonify({"success": True})
    except Exception:
        # Keep the error response generic while retaining diagnostics in the server log
        app.logger.exception("Failed to save uploaded view")
        return jsonify({"success": False, "error": "Could not save view"}), 500


# Apply all staged saved-view deletions and renames as one all-or-nothing operation
@app.route("/update_views", methods=["POST"])
def update_views():
    data, error_response = get_json_object()
    if error_response:
        return error_response

    deletions = data.get("deletions")
    renames = data.get("renames")
    if not isinstance(deletions, list) or not isinstance(renames, list):
        return bad_request("Deletions and renames must be lists")

    if any(isinstance(view_id, bool) or not isinstance(view_id, int) or view_id <= 0
           for view_id in deletions):
        return bad_request("Deletion IDs must be positive integers")
    if len(set(deletions)) != len(deletions):
        return bad_request("Deletion IDs must not be repeated")

    rename_by_id = {}
    for rename in renames:
        if not isinstance(rename, dict):
            return bad_request("Each rename must contain an ID and name")
        view_id = rename.get("id")
        name = rename.get("name")
        if isinstance(view_id, bool) or not isinstance(view_id, int) or view_id <= 0:
            return bad_request("Rename IDs must be positive integers")
        if view_id in rename_by_id:
            return bad_request("Rename IDs must not be repeated")
        if view_id in deletions:
            return bad_request("A view cannot be renamed and deleted in the same batch")
        if not isinstance(name, str) or not name.strip():
            return bad_request("View names cannot be empty")
        name = name.strip()
        if len(name) > MAX_VIEW_NAME_LENGTH:
            return bad_request(
                f"Name must be {MAX_VIEW_NAME_LENGTH} characters or less"
            )
        rename_by_id[view_id] = name

    proposed_names = list(rename_by_id.values())
    if len(set(proposed_names)) != len(proposed_names):
        return bad_request("Renamed views must have unique names")
    if not deletions and not rename_by_id:
        return jsonify({"success": True})

    try:
        # One connection holds the write lock for the whole batch, so all changes commit together or roll back together
        with open_database() as connection:
            connection.execute("BEGIN IMMEDIATE")

            changed_ids = set(deletions) | set(rename_by_id)
            existing_rows = connection.execute(
                "SELECT id, name FROM mandelbrot"
            ).fetchall()
            existing_ids = {row[0] for row in existing_rows}
            if not changed_ids.issubset(existing_ids):
                missing_ids = changed_ids - existing_ids
                return jsonify({
                    "success": False,
                    "error": f"Saved view not found: {min(missing_ids)}"
                }), 404

            # Check requested names against rows that will remain unchanged
            if proposed_names:
                unchanged_names = {
                    row[1] for row in existing_rows if row[0] not in changed_ids
                }
                if unchanged_names.intersection(proposed_names):
                    return bad_request("A view with this name already exists")

            if deletions:
                connection.executemany(
                    "DELETE FROM mandelbrot WHERE id = ?",
                    ((view_id,) for view_id in deletions)
                )

            if rename_by_id:
                # Move renamed rows to unique temporary names first, allowing valid name swaps without violating the database's UNIQUE name constraint
                for view_id in rename_by_id:
                    temporary_name = f"__pending_{uuid.uuid4().hex}"
                    connection.execute(
                        "UPDATE mandelbrot SET name = ? WHERE id = ?",
                        (temporary_name, view_id)
                    )

                for view_id, name in rename_by_id.items():
                    connection.execute(
                        "UPDATE mandelbrot SET name = ? WHERE id = ?",
                        (name, view_id)
                    )

        return jsonify({"success": True})
    except Exception:
        # Log diagnostics server-side, but don't expose database details to the client
        app.logger.exception("Failed to apply saved-view batch update")
        return jsonify({"success": False, "error": "Could not save changes"}), 500

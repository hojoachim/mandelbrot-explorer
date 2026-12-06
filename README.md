# MANDELBROT SET EXPLORER
Harvard CS50X Final Project<br> © Hans-Oliver Joachim, December 2026

An interactive Mandelbrot explorer built with Flask, Web Workers, and C
compiled to WebAssembly. Explore and recolor the fractal, save views locally, and export high-resolution images.

**[Watch the video demo](https://youtu.be/JjHgFi-R0Fc)**

### Deployment status

The current version is intended for local use. A public deployment with
read-only saved views is planned; no live demo is linked yet. The current
application allows anyone who can reach the server to add, rename, and delete
saved views, so it should not be exposed publicly as-is.

### Overview

This work is inspired by my long-time interest in fractals and the famous 
Mandelbrot set—a pattern that keeps revealing infinite detail at every zoom 
level. It is named after mathematician Benoit Mandelbrot and defined as the 
set of complex values `c` for which the sequence <code>z<sub>n+1</sub> = 
z<sub>n</sub><sup>2</sup> + c</code>, starting with <code>z<sub>0</sub> = 
0</code>, remains bounded. Mapping the complex plane to a canvas and coloring 
points by how quickly their sequences escape a chosen radius shows the beautiful 
complexity that can emerge from a suprisingly simple mathematical rule.

The project is implemented as a single-page Flask application that lets users 
explore the Mandelbrot set, save views, and export images.

### Features

- Interactive rendering with zoom, pan, iteration, and color controls.
- Parallel computation in browser Web Workers using C compiled to WebAssembly.
- Saved views stored in SQLite, including the per-pixel iteration data needed
  to redraw a saved view with different colors without recomputing it.
- A high-resolution (3000 × 3000 pixels) export, rendered offscreen and saved 
  as an image.
- A responsive interface with keyboard shortcuts, progress feedback, and
  dialogs for managing saved views.

The full keyboard shortcut guide is available in the app by clicking the
“here” link above the controls.

### Run the application

Install Python 3, Git, and [Git LFS](https://git-lfs.com/). Initialize Git LFS,
clone the repository, and download the saved-view database:

```bash
git lfs install
git clone https://github.com/hojoachim/mandelbrot-explorer.git
cd mandelbrot-explorer
git lfs pull
```

Git LFS stores `mandelbrot.db` in the repository; after download it is a
normal SQLite file locally. Saving, renaming, or deleting a view changes this
local database.

Create a virtual environment and start the development server (macOS/Linux):

```bash
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
flask --app app run
```

Open the local address printed by Flask. The checked-in
`static/mandelbrot_engine.js` and `static/mandelbrot_engine.wasm` files are
needed for rendering; rebuilding them is not required to run the application.
On Windows, activate the environment with `.venv\Scripts\activate` instead.

### Browser requirements

The app requires a browser that supports WebAssembly and JavaScript module
Web Workers. The rendering workers run as ES modules so they can load the
worker script and WebAssembly engine; without module-worker support, rendering
will not work. Canvas 2D support is also required to draw the interactive view
and exported image.

Open the app through the URL served by Flask, not directly as a `file://` page.
The app loads its worker and WebAssembly files and calls its API routes from
the server.

The File System Access API is optional: browsers that support it can show a
native save dialog for the exported PNG, while other browsers use the standard
download behavior.

### How the application works

1. Flask renders `templates/index.html` and provides the initial rendering
   limits and settings to the page.
2. `static/mandelbrot.js` handles the interface, translates canvas coordinates
   to complex coordinates, prepares work, and manages the render state.
3. Before dispatching work, the main thread excludes points known to be inside
   the main cardioid or period-2 bulb. It sends remaining row tasks to a pool 
   of Web Workers.
4. `static/workers.js` initializes the WebAssembly engine and calls the C
   calculation in `static/mandelbrot.c`. The workers return typed-array results 
   to the main thread.
5. The main thread colors and draws results progressively, so completed rows
   appear while other work is still in progress.
6. Saved-view requests go to Flask, which validates the data and reads or 
   writes the SQLite database.

### Application and development files

| File | Purpose |
| --- | --- |
| [`README.md`](./README.md) | Project overview, setup instructions, and implementation documentation (this file). |
| [`.gitattributes`](./.gitattributes) | Git LFS tracking rule for the saved-view database. |
| [`requirements.txt`](./requirements.txt) | Pinned Python dependencies. |
| [`app.py`](./app.py) | Flask application, routes, server-side validation, and database operations. |
| [`mandelbrot.db`](./mandelbrot.db) | SQLite database containing saved-view metadata and iteration-data blobs. |
| [`templates/index.html`](./templates/index.html) | Main page structure and initial settings passed from Flask to the browser. |
| [`static/mandelbrot.js`](./static/mandelbrot.js) | Browser-side application state, interaction, rendering coordination, saved views, and export. |
| [`static/workers.js`](./static/workers.js) | Web Worker implementation and bridge between JavaScript and WebAssembly. |
| [`static/mandelbrot.c`](./static/mandelbrot.c) | Mandelbrot iteration and per-pixel calculation compiled to WebAssembly. |
| [`static/mandelbrot_engine.js`](./static/mandelbrot_engine.js) | Generated Emscripten JavaScript loader for the WebAssembly module. |
| [`static/mandelbrot_engine.wasm`](./static/mandelbrot_engine.wasm) | Compiled WebAssembly module loaded by the workers. |
| [`static/mandelbrot.css`](./static/mandelbrot.css) | Page layout, canvas sizing, controls, dialogs, focus states, and status UI. |
| [`static/web-app-manifest-192x192.png`](./static/web-app-manifest-192x192.png) | Mandelbrot image used in the page and saved-view previews. |
| [`static/mandelbrot_favicon.ico`](./static/mandelbrot_favicon.ico) | Favicon linked by the main page. |
| [`static/apple-touch-icon.png`](./static/apple-touch-icon.png) | Touch icon linked by the main page for Apple devices. |

### File-by-file details

#### `app.py` — Flask application and persistence

`app.py` is the server entry point. Its page route renders the main template
and supplies the canvas dimensions, complex-plane bounds, and other initial
limits used by the browser.

The API routes support listing, uploading, downloading, renaming, and deleting
saved views. Input is validated on the server, including view names, numeric
settings, identifiers, and binary payload sizes. This protects the database
even when a request does not originate from the application's own controls.

The application stores view settings in the `mandelbrot` table and the binary
arrays in `array_blobs`. Uploading a view writes its metadata and arrays as one
transaction, so a failed array write does not leave a partially saved view.
Batch renames are also transactional; temporary names allow two saved views
to exchange names without violating the database's unique-name constraint.
Deleting a view removes its associated array record through the foreign-key
cascade.

#### `templates/index.html` — page structure

This Jinja template defines the controls, canvases, saved-view table, dialogs,
and status elements used by the application. It also exposes initial server
settings as HTML data attributes for the JavaScript to read.

The template loads the active stylesheet and application script and links the
current favicon and Apple touch icon.

#### `static/mandelbrot.js` — browser application

This file coordinates the interactive experience:

- Reads the page settings and initializes canvases, controls, and workers.
- Converts between canvas pixels and complex-plane coordinates.
- Handles zoom, panning, color and iteration controls, keyboard shortcuts,
  focus behavior, and validation.
- Tracks render state and cancels or supersedes obsolete work when the view
  changes.
- Skips known interior regions before dispatching rows to workers.
- Draws completed results in progressive animation frames instead of blocking
  the page until the entire image is ready.
- Uses saved iteration arrays to recolor a view without running the
  calculation again.
- Coordinates saved-view operations with Flask and manages high-resolution
  image export.

During ordinary interactive zooming, the app uses an empirical power-law 
relationship for adaptive iteration scaling: `maxIter` grows approximately in 
proportion to `zoomFactor` raised to 0.3. This heuristic adds calculation detail 
as the user zooms in. The automatically calculated `maxIter` is capped at 500 
million for performance; this takes effect near a zoom of 260 million. Deeper 
zooms then use the constant max of 500 million iterations. Testing found this 
cap sufficient for the supported zoom range, including boundary regions that 
require many iterations. When zoom settings are applied manually, the supplied 
iteration limit is used for that render, subject to the C interface’s signed 
integer maximum.

The high-resolution export uses an offscreen 3000 × 3000 pixel canvas and two
workers. It does not replace the interactive canvas. Export work is coordinated 
with interactive rendering so the two operations do not compete without control.

#### `static/workers.js` — worker and WebAssembly bridge

Each worker initializes the generated Emscripten module and processes row
tasks. It validates task data, allocates memory for the inputs and outputs,
calls the exported C function, copies the results into typed arrays, and frees
the WebAssembly allocations. Result buffers are transferred back to the main
thread rather than copied, reducing the cost of moving large pixel arrays.

The worker and C function share a fixed argument order and data layout. 
Changes to the C interface must be reflected in the JavaScript call.

#### `static/mandelbrot.c` — pixel calculations

The C implementation performs the per-point iteration and produces the
iteration and smooth-escape values used for coloring. It also performs
cycle checks and updates counters used to report calculation statistics. To
avoid iterating to the full limit on points that settle into a repeating
pattern, it periodically saves the current orbit point and compares later
points against it. A point that returns to the saved value within a small
tolerance is treated as inside the set. The tolerance shrinks with the zoom
level, capped at a tenth of the pixel spacing; a fixed tolerance would exceed
the pixel spacing at deep zoom and could wrongly classify slowly escaping
points as inside. The calculation is kept in C and compiled to WebAssembly so
the pixel work can run in parallel in browser workers without blocking
interface events.

The main-thread cardioid and period-2 bulb checks complement this calculation:
they identify points known to be inside the set before worker tasks are
created, so workers only process the remaining pixels.

Zoom precision is limited by the 64-bit double-precision numbers used for
coordinates in both JavaScript (`Number`) and C (`double`). Although the
configured maximum zoom factor is set to 100 trillion, finite precision 
means nearby pixel coordinates eventually round to the same value. A meaningful 
zoom limit is approximately 10–50 trillion depending on location; beyond it, 
increasing the zoom factor leads to evident pixelation and does, therefore, 
not reveal finer detail.

#### `static/mandelbrot_engine.js` and `static/mandelbrot_engine.wasm`

These are generated build outputs, not hand-maintained source. The JavaScript
file initializes the Emscripten module and loads the `.wasm` binary. The pair
must come from the same build and remain together in `static/`; editing one
without rebuilding the other can break worker initialization or the C
interface.

#### `static/mandelbrot.css` — layout and visual states

The stylesheet controls the page layout, controls, canvases, saved-view table,
dialogs, tooltips, toasts, and progress indicators. The canvas uses a fixed 
1000 × 1000 pixel backing buffer and is displayed at 500 × 500 CSS pixels. 
This 2× backing resolution provides a crisp image on high-density displays, 
where each CSS pixel maps to a 2 × 2 block of physical pixels. On displays with 
a different pixel ratio, the browser scales the canvas to fit.

The page uses a fixed design layout that scales to fit narrower viewports.
Focus and disabled states are styled explicitly so keyboard navigation and
validation state are visible; slider clicks focus the control without
unintentionally changing its value.

#### `mandelbrot.db` — saved-view database

The SQLite database has two application tables:

- `mandelbrot` stores each view's unique name and rendering settings, such as
  its complex-plane position, zoom, iteration limit, and color parameters.
- `array_blobs` stores the corresponding per-pixel calculation data. Its
  foreign key links each array record to a view and cascades on deletion.

For the standard 1000 × 1000 pixel canvas, the two arrays contain one 32-bit 
value and one 64-bit value per pixel. Keeping these values makes it possible to
recolor a saved image without repeating the expensive Mandelbrot calculation.

#### Dependencies

[`requirements.txt`](./requirements.txt) pins Flask and Werkzeug, the web
framework and request-handling packages used by the server. Database access
uses Python's built-in `sqlite3` module, so no additional database package is
needed.

#### Emscripten build notes

Emscripten is needed only to rebuild the engine from `static/mandelbrot.c`; it
is not required to run the app. Keep the generated JavaScript and WebAssembly
files together when rebuilding.

### Implementation choices

- **Keep the UI responsive:** Calculation runs in Web Workers rather than on
  the main browser thread. Results are drawn incrementally as workers finish.
- **Use C/WebAssembly for the hot loop:** The calculation is isolated behind a
  small worker-facing interface, while the rest of the UI remains JavaScript.
- **Avoid known interior calculations:** The main cardioid and period-2 bulb
  are checked before dispatching rows because points inside them are known to
  remain bounded.
- **Separate calculation from coloring:** Workers return numeric arrays, while
  the browser applies colors. This allows color changes and saved-view
  recoloring without rerunning the calculation.
- **Keep saved metadata and arrays consistent:** Database transactions ensure
  a view is saved or renamed as a complete operation rather than partially.
- **Keep high-resolution export offscreen:** A separate canvas avoids changing
  the interactive canvas dimensions while an export is produced.
- **Target local use:** For this project, the Flask setup is kept local and has 
  no user accounts or access control, so anyone who can reach the server can add,
  rename, or delete saved views. It is not prepared for public deployment, where
  the database should be read-only (or the write routes protected) and served
  by a production WSGI server instead of `flask run`. A read-only database can
  be included with the deployment; writable data needs persistent storage.

### Use of AI

AI tools were used during development to support debugging, evaluate
implementation options, review code, and refine documentation. Suggestions were
reviewed and selectively adapted; the final design decisions, integration, and
responsibility for the project remain mine.

### Closing

Building on the knowledge I gained in CS50's Introduction to Computer Science,
I expanded my skills to create this application, bringing together fractal
mathematics, Flask, parallel browser workers, C compiled to WebAssembly, and saved
views stored in a SQLite database. I hope it makes the Mandelbrot set enjoyable to 
explore and shows how much visual structure can emerge from a simple iterative rule.


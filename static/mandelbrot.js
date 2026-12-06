/**
 * INTERACTIVE WEB-BASED MANDELBROT SET EXPLORER
 *
 * This file is the main client-side application in a Flask web application
 * It controls:
 * - Rendering of views with parallel Web Workers, which use compiled WebAssembly code for heavy math
 * - Interactive canvas navigation (recenter, zoom, plot)
 * - Real-time color and coloring algorithm customization
 * - Database handling to save views and download or edit saved views
 * - Progress tracking and UI updates
**/

/**
 * AI assistance was used for the following functionality:
 * - JS Web Workers setup and management
 * - Client-side error handling
 * - requestAnimationFrame scheduling and ImageData manipulation
 * - Iteration data formatting for database storage
 * - Modal dialog popup table handling
 * - Hi-res image export
**/

// *** Setup of Web Worker pool - Start ***

// Reserve one logical processor for the browser UI when possible
function getSafePoolSize() {
    const totalThreads = navigator.hardwareConcurrency || 4;  // hardwareConcurrency reports logical processors; default to 4 if unavailable
    return Math.max(1, totalThreads - 1);  // Keep at least one worker on single-processor devices
    // return totalThreads;  // Use all available logical processors
    // return 4;  // For testing
}

// Define Web Worker pool class
class WorkerPool {
    constructor(scriptName, poolSize = getSafePoolSize()) {
        this.scriptName = scriptName;  // Keep the worker URL so a failed worker can be recreated
        this.workers = [];  // Keep a list of worker objects
        this.taskQueue = [];  // Store tasks waiting for an available worker
        this.activeWorkers = new Set();  // Track which workers are currently busy
        this.tasksDone = 0;  // Count of completed tasks
        this.workerRestarts = 0;  // Count replacements to stop repeatedly starting a failing worker script
        this.maxWorkerRestarts = poolSize;  // Bound retries if the worker script itself keeps failing
        this.workerStartupError = null;

        for (let i = 0; i < poolSize; i++) {
            try {
                this.createWorker();
            } catch (error) {
                this.workerStartupError = error;
                console.error('Could not initialize Web Worker:', error);
                break;  // Keep any workers already created
            }
        }
    }

    // Create and register a worker with the pool's standard event handlers
    createWorker() {
        // Module mode lets the worker use ES module imports, including the WASM loader
        const worker = new Worker(this.scriptName, { type: 'module' });
        worker.onmessage = (e) => this.handleWorkerResult(worker, e);
        worker.onerror = (e) => this.handleWorkerError(worker, e);
        this.workers.push(worker);
        this.workerStartupError = null;
        return worker;
    }

    // Start a new task and return a Promise that resolves when the task is done
    executeTask(data, buffers = []) {
        return new Promise((resolve, reject) => {
            const task = { data, buffers, resolve, reject };  // Wrap the task with its callback functions

            // If no workers are available, reject immediately rather than leaving this task pending
            if (this.workers.length === 0) {
                reject(this.workerStartupError || new Error('No workers are available to process this task.'));
                return;
            }
            // Look for a worker that is not busy
            const idleWorker = this.workers.find((w) => !this.activeWorkers.has(w));
            if (idleWorker) {  // If a worker is available, run the task immediately
                this.runTask(idleWorker, task);
            } else {  // If all workers are busy, add the task to the queue
                this.taskQueue.push(task);
            }
        });
    }

    // Start a task on a specific worker
    runTask(worker, task) {
        this.activeWorkers.add(worker);  // Mark the worker as busy
        worker.currentTask = task;  // Store the task on the worker object for later retrieval
        worker.postMessage(task.data, task.buffers);  // Send the work data to the worker thread
    }

    // Runs when the worker posts a result or a worker-level error message
    handleWorkerResult(worker, e) {
        if (!this.workers.includes(worker)) return;  // Ignore events from workers already removed after failure

        const task = worker.currentTask;  // Get the task that was assigned to the worker
        this.activeWorkers.delete(worker);  // Free the worker for the next task
        worker.currentTask = null;  // Clear the assignment

        if (e.data?.type === 'worker_error') {
            task?.reject(new Error(e.data.message));  // Reject this task so renderView's existing error handler reports it
        } else if (task) {
            this.tasksDone++;  // Completed task counter
            task.resolve(e.data);  // Resolve the Promise with the worker's result
        }
        this.next(worker);  // Start the next task in the queue if any exists
    }

    // Runs when the worker encounters an error
    handleWorkerError(worker, e) {
        if (!this.workers.includes(worker)) return;  // Ignore duplicate errors from a worker already removed

        const task = worker.currentTask;  // Get the task of that worker, if any
        this.activeWorkers.delete(worker);  // Remove the worker from the set of workers currently marked busy
        worker.currentTask = null;  // Clear the worker's reference to its task

        // A worker with an uncaught error may not be safe to reuse, so remove and stop it
        this.workers = this.workers.filter((w) => w !== worker);  // Remove the failed worker so it cannot receive more tasks
        worker.terminate();  // Stop the failed worker and release its resources
        e.preventDefault();  // This handler reports the failure and performs recovery

        if (task) {  // If the worker had a task to report an error for
            task.reject(e.error || new Error(`Worker execution failed: ${e.message}`));  // Reject that task’s Promise with the error from the event; if e.error isn’t available, it creates an Error using the event’s message
        }

        // Replace the failed worker only within the retry budget; a script-wide failure should not create an endless loop
        if (this.workerRestarts < this.maxWorkerRestarts) {
            this.workerRestarts++;
            try {
                this.createWorker();
            } catch (replacementError) {
                this.workerStartupError = replacementError;
                console.error('Could not replace failed worker:', replacementError);
            }
        } else {
            console.error('Worker restart limit reached; continuing with remaining workers.');
        }

        if (this.workers.length === 0) {
            // No worker can take queued work, so reject it instead of leaving its promises unresolved
            const queueError = new Error('All workers failed and no replacement could be started.');
            this.taskQueue.forEach((queuedTask) => queuedTask.reject(queueError));
            this.taskQueue = [];
            return;
        }

        this.dispatchQueuedTasks();
    }

    // Pull the next waiting task from the queue
    next(worker) {
        if (this.taskQueue.length > 0 &&
            this.workers.includes(worker) &&
            !this.activeWorkers.has(worker)) {  // Only dispatch to a live, idle worker
            const nextTask = this.taskQueue.shift();  // Remove the next task from the queue
            this.runTask(worker, nextTask);  // Give that task to the worker
        }
    }

    // Use all currently idle workers to drain queued work after a worker failure
    dispatchQueuedTasks() {
        for (const worker of this.workers) {
            if (this.taskQueue.length === 0) return;
            this.next(worker);
        }
    }

    // Terminates the worker pool and rejects all pending tasks
    terminate() {
        const error = new Error('Worker pool terminated');
        const workers = this.workers;
        this.workers = [];  // Ignore any late events from terminated workers
        workers.forEach((w) => {  // Loops over every worker in the pool
            w.terminate();  // Stop that worker immediately
            w.currentTask?.reject(error);  // If the worker has a task in progress, reject that task’s Promise with the error (?. means “only do this if currentTask exists”)
            w.currentTask = null;  // Clear the worker's reference to this task
        });
        this.taskQueue.forEach((task) => task.reject(error));  // Reject every task that was waiting in the queue
        this.activeWorkers.clear();  // Marks all workers as no longer active
        this.taskQueue = [];  // Empties the queue
        this.tasksDone = 0;  // Resets the completed-task counter
    }
}

let pool = new WorkerPool('/static/workers.js');  // Initialize Web Worker pool with the script that contains the worker code

// *** Setup of Web Worker pool - End ***


// *** Initial parameters - Start ***

// Set canvas
const canvas = document.getElementById('mbCanvas');  // HTML <canvas> element
const ctx = canvas.getContext('2d');  // Get the canvas’s 2D drawing context, which provides methods for drawing and updating pixels on the canvas

// Canvas internal pixel resolution from app.py via index.html; built-in numeric properties that the browser converts to numbers
const width = canvas.width;
const height = canvas.height;
const pixelCount = width * height;
// Canvas complex plane bounds from app.py via index.html; custom settings stored in data-* attributes on the canvas element, canvas.dataset exposes them as strings, so Number conversion is required
const minXMb = Number(canvas.dataset.minXMb);  // Minimum real coordinate of the Mandelbrot view (-2.0)
const maxXMb = Number(canvas.dataset.maxXMb);  // Maximum real coordinate of the Mandelbrot view (0.5)
const minYMb = Number(canvas.dataset.minYMb);  // Minimum imaginary coordinate of the Mandelbrot view (-1.25)
const maxYMb = Number(canvas.dataset.maxYMb);  // Maximum imaginary coordinate of the Mandelbrot view (1.25)
const cIntMax = Number(canvas.dataset.cIntMax);
const widthMb = maxXMb - minXMb;  // Horizontal span of the initial view in the complex plane
const heightMb = maxYMb - minYMb;  // Vertical span of the initial view in the complex plane
const scaleFactor = widthMb / width;  // Complex-plane distance represented by one canvas pixel before zoom
const centerXInit = minXMb + widthMb / 2;  // Real coordinate at the midpoint of the initial view
const centerYInit = minYMb + heightMb / 2;  // Imaginary coordinate at the midpoint of the initial view
const minZoomFactor = Number(canvas.dataset.minZoomFactor);
const zoomFactorInit = minZoomFactor;
const maxZoomFactor = Number(canvas.dataset.maxZoomFactor);
const zoomStep = 2;
const minMaxIter = Number(canvas.dataset.minMaxIter);  // Minimum allowed iteration count
const maxMaxIter = Number(canvas.dataset.maxMaxIter);  // Maximum allowed iteration count (32-bit INT limit)
const maxIterInit = minMaxIter;  // Initial maximum iterations, will be adjusted dynamically based on zoom level
const maxIterLimit = 500_000_000;  // Maximum limit for automatically calculated iterations based on zoom level

const rowsPerWorker = 1;  // Number of rows each worker will process in one task

// *** Initial parameters - End ***


// *** Color settings - Start ***

// Default settings for coloring
// Reading the radio inputs marked with the checked attribute in index.html; use [checked] here to select the default, :checked instead reads the current selection
const colorSetInit = document.querySelector('input[name="colorSet"][checked]').value;
const colorPlotInit = document.querySelector('input[name="colorPlot"][checked]').value;

// Get input elements from DOM
const radioButtonsColorSet = document.querySelectorAll('input[name="colorSet"]');
const radioButtonsColorPlot = document.querySelectorAll('input[name="colorPlot"]');
const hueFactorSlider = document.getElementById('hueFactor');
const hueStartSlider = document.getElementById('hueStart');
const hueFactorInit = Number(hueFactorSlider.value);
const hueStartInit = Number(hueStartSlider.value);
const saturationInit = 100;
const lightnessInit = 50;

// Get display span elements from DOM
const hueFactorDisplay = document.getElementById('hueFactorValue');
const hueStartDisplay = document.getElementById('hueStartValue');
hueFactorDisplay.textContent = hueFactorInit;
hueStartDisplay.textContent = hueStartInit;

// RGB colors for custom coloring
// (from https://stackoverflow.com/questions/16500656/which-color-gradient-is-used-to-color-mandelbrot-in-wikipedia)
const customColors = [
    [66, 30, 15],     // brown 3 (Index 0 / starts at 0°)
    [25, 7, 26],      // dark violet
    [9, 1, 47],       // darkest blue
    [4, 4, 73],       // blue 5
    [0, 7, 100],      // blue 4
    [12, 44, 138],    // blue 3
    [24, 82, 177],    // blue 2
    [57, 125, 209],   // blue 1
    [134, 181, 229],  // blue 0
    [211, 236, 248],  // lightest blue
    [241, 233, 191],  // lightest yellow
    [248, 201, 95],   // light yellow
    [255, 170, 0],    // dirty yellow
    [204, 128, 0],    // brown 0
    [153, 87, 0],     // brown 1
    [106, 52, 3]      // brown 2 (Index 15 / starts at 337.5°)
];

// Write interpolated custom-color RGB values directly into one ImageData pixel
/* pixelData is the canvas’s RGBA pixel buffer, offset is the position of this pixel’s Red channel in that buffer, with Green and Blue at the next two positions; hue is a color position expressed in degrees */
function writeCustomColor(pixelData, offset, hue) {
    hue = ((hue % 360) + 360) % 360;  // Normalize hue to the [0, 360) degree range
    const exactIndex = (hue / 360) * customColors.length;  // Map the hue to a position in the custom color palette

    // Find the two palette colors surrounding this hue
    const index1 = Math.floor(exactIndex) % customColors.length;
    const index2 = (index1 + 1) % customColors.length;

    // Calculate the interpolation amount between the two colors
    const mixRatio = exactIndex - Math.floor(exactIndex);  // Fractional part for interpolation
    const color1 = customColors[index1];
    const color2 = customColors[index2];

    // Interpolate each RGB channel and write it into the ImageData buffer (alpha is set elsewhere to 255 for opaque)
    pixelData[offset] = Math.round(color1[0] * (1 - mixRatio) + color2[0] * mixRatio);  // Red channel
    pixelData[offset + 1] = Math.round(color1[1] * (1 - mixRatio) + color2[1] * mixRatio);  // Green channel
    pixelData[offset + 2] = Math.round(color1[2] * (1 - mixRatio) + color2[2] * mixRatio);  // Blue channel
}

// Write RGB values converted from rainbow-color HSL directly into one ImageData pixel
function writeRainbowColor(pixelData, offset, hue, saturation, lightness) {
    const h = hue / 60;  // Convert hue from degrees to a 0-6 range for easier calculation
    const s = saturation / 100;  // Convert saturation from percentage to a 0-1 range
    const l = lightness / 100;  // Convert lightness from percentage to a 0-1 range
    const chroma = (1 - Math.abs(2 * l - 1)) * s;  // Calculate chroma, the difference between the strongest and weakest RGB channels for this HSL color, based on saturation and lightness
    const x = chroma * (1 - Math.abs((h % 2) - 1));  // Calculates the intermediate channel that rises or falls as the hue moves through its current 60-degree sector
    const match = l - chroma / 2;  // Calculates an amount added equally to all three channels to achieve the requested lightness
    let red;
    let green;
    let blue;

    if (h < 1) {  // Sector 0 (Red is at chroma, Green grows from zero to chroma, Blue is at zero)
        red = chroma;
        green = x;
        blue = 0;
    } else if (h < 2) {  // Sector 1 (Green is at chroma, Red falls from chroma to zero, Blue is at zero)
        red = x;
        green = chroma;
        blue = 0;
    } else if (h < 3) {  // Sector 2 (Green is at chroma, Blue grows from zero to chroma, Red is at zero)
        red = 0;
        green = chroma;
        blue = x;
    } else if (h < 4) {  // Sector 3 (Blue is at chroma, Green falls from chroma to zero, Red is at zero)
        red = 0;
        green = x;
        blue = chroma;
    } else if (h < 5) {  // Sector 4 (Blue is at chroma, Red grows from zero to chroma, Green is at zero)
        red = x;
        green = 0;
        blue = chroma;
    } else {  // Sector 5 (Red is at chroma, Blue falls from chroma to zero, Green is at zero)
        red = chroma;
        green = 0;
        blue = x;
    }

    // Add the lightness adjustment to each channel and scale from the 0–1 range to 0–255, the range used by RGB pixel channels; the Uint8ClampedArray backing the image data converts these results to byte values
    pixelData[offset] = (red + match) * 255;
    pixelData[offset + 1] = (green + match) * 255;
    pixelData[offset + 2] = (blue + match) * 255;
}

// *** Color settings - End ***


// Format large numbers compactly with suffixes like K, M, B
const formatter = new Intl.NumberFormat('en-US', {
    notation: 'compact',
    compactDisplay: 'short'
});

// Format coordinates as plain decimal text (no exponent notation) with exactly 15 decimal places, keeping trailing zeros so the available precision is visible
const coordinateFormatter = new Intl.NumberFormat('en-US', {
    useGrouping: false,
    minimumFractionDigits: 15,
    maximumFractionDigits: 15
});

// Format large numbers with , for thousands, millions, billions
const integerFormatter = new Intl.NumberFormat('en-US', {
    maximumFractionDigits: 0
});


// *** Global variables - Start ***

// DOM elements
const editButton = document.getElementById('editButton');
const viewModal = document.getElementById('viewModal');  // For the saved-views modal table
const addButton = document.getElementById('addButton');
const addNameDialog = document.getElementById('addNameDialog');
const addNameInput = document.getElementById('addNameInput');
const exportButton = document.getElementById('exportButton');
const resetButton = document.getElementById('resetButton');
const info = document.getElementById('info');  // For info.textContent
const applyButton = document.getElementById('applyButton');
const toast = document.getElementById('toast');
let toastTimer;

const zoomCrInput = document.getElementById('zoomCr');
const zoomCiInput = document.getElementById('zoomCi');
const zoomFactorInput = document.getElementById('zoomFactor');
const zoomFactorDisplay = document.getElementById('zoomFactorValue');
const maxIterInput = document.getElementById('maxIter');
const maxIterDisplay = document.getElementById('maxIterValue');

let centerX = centerXInit;
let centerY = centerYInit;
let lastCr = 0;  // Last mouse position in complex coordinates
let lastCi = 0;
let zoomFactor = zoomFactorInit;
let maxIter = maxIterInit;

let c2bCounter = 0;  // Counter for points inside the cardioid or period-2 bulb
let cycleCounter = 0;  // Counter for inside points with cycle check
let bfCounter = 0;  // Counter for inside points with brute-force iteration

let colorSet = colorSetInit;
let colorPlot = colorPlotInit;
let hueFactor = hueFactorInit;
let hueStart = hueStartInit;
let saturation = saturationInit;
let lightness = lightnessInit;

let savedViews = [];  // Array to hold saved views with parameters for dropdown and modal table

// Typed arrays for storing iteration data
let iterationDataEscape = new Uint32Array(pixelCount);  // Positive integers for escape iterations, 0 for inside points
let iterationDataSmooth = new Float64Array(pixelCount);  // Floating-point numbers for smooth continuous coloring, 0 for inside points

// Reusable RGBA canvas buffer
const imageData = ctx.createImageData(width, height);
const imagePixels = imageData.data;

let zoomSetUpdated = false;  // Flag to indicate if zoom settings have been updated
let renderingInProgress = false;  // Flag to indicate if view rendering is in progress
let renderId = 0;  // Unique identifier for each render to prevent race conditions when multiple renders are requested in quick succession
let maxUsedIterCached = 0;  // Cache for the maximum iteration value used in the current view

// Variables for queuing pixel batches and tracking their position as animation frames consume them for progressive worker results rendering or full redraws
const pendingPixelBatches = [];  // Queue of pixel-index arrays received from workers, each batch representing a chunk of pixels ready to be colored and drawn progressively
let pendingBatchIndex = 0;  // Index of the next batch in that queue to be processed
let pendingPixelIndex = 0;  // Index of the next pixel in the current batch
let drawFrameHandle = null;  // ID returned by requestAnimationFrame when a drawing callback is scheduled, null means no callback is currently scheduled
let fullRedrawPending = false;  // Flag to indicate whether a full redraw of the canvas has been requested or is ongoing, if true, progressive rendering of the worker results is temporarily suspended until the full redraw is complete
let fullRedrawIndex = 0;  // Track the next pixel in that full redraw, so that the full redraw can be paused and resumed across multiple animation frames
const drawFrameBudgetMs = 8;  // Time window for each animation frame, 8ms is roughly half of a 16.67ms frame at 60fps, leaving time for the browser to handle other tasks, may be adjusted based on performance testing

// *** Global variables - End ***


// *** Keyboard shortcuts functionality - Start ***

const keyboardShortcutsButton = document.getElementById('keyboardShortcutsButton');  // Trigger button
const keyboardShortcutsPopover = document.getElementById('keyboardShortcutsPopover');  // Popover
const keyboardShortcutsContainer = document.querySelector('.keyboard-shortcuts-container');  // Shared container
let keyboardShortcutsPopoverCloseTimeoutId;  // Timeout ID for delayed popover closing
let keyboardShortcutsPopoverPinned = false;  // Flag to keep the popover open until the trigger is clicked again
let suppressKeyboardShortcutsHover = false;  // Flag to prevent hover from reopening the popover after it is closed

// Cancel any pending close and show the shortcuts popover
function showKeyboardShortcutsPopover() {
    clearTimeout(keyboardShortcutsPopoverCloseTimeoutId);
    keyboardShortcutsPopover.hidden = false;
}

// Cancel the timer, unpin and hide the popover, and blur focus from the trigger if it has focus
function closeKeyboardShortcutsPopover() {
    clearTimeout(keyboardShortcutsPopoverCloseTimeoutId);
    keyboardShortcutsPopoverPinned = false;
    suppressKeyboardShortcutsHover =
        keyboardShortcutsButton.matches(':hover') || keyboardShortcutsPopover.matches(':hover');
    keyboardShortcutsPopover.hidden = true;
    if (document.activeElement === keyboardShortcutsButton) {
        keyboardShortcutsButton.blur();
    }
}

// Keep the shortcuts popover open for 150ms while the pointer moves between the trigger and the popover
function scheduleKeyboardShortcutsPopoverClose() {
    clearTimeout(keyboardShortcutsPopoverCloseTimeoutId);
    keyboardShortcutsPopoverCloseTimeoutId = setTimeout(() => {
        const pointerOverTriggerOrPopover =
            keyboardShortcutsButton.matches(':hover') || keyboardShortcutsPopover.matches(':hover');
        if (!pointerOverTriggerOrPopover) {
            suppressKeyboardShortcutsHover = false;
            if (!keyboardShortcutsPopoverPinned) {
                closeKeyboardShortcutsPopover();
            }
        }
    }, 150);
}

// Keep the shortcuts popover open on hover unless hover was suppressed after closing it
keyboardShortcutsButton.addEventListener('mouseenter', () => {
    if (!suppressKeyboardShortcutsHover) {
        showKeyboardShortcutsPopover();
    }
});

// Click handler for pinning and closing the shortcuts popover
keyboardShortcutsButton.addEventListener('mouseleave', scheduleKeyboardShortcutsPopoverClose);
keyboardShortcutsPopover.addEventListener('mouseenter', showKeyboardShortcutsPopover);
keyboardShortcutsPopover.addEventListener('mouseleave', scheduleKeyboardShortcutsPopoverClose);

keyboardShortcutsButton.addEventListener('click', () => {
    if (keyboardShortcutsPopover.hidden) {  // If popover is hidden, pin and open it
        keyboardShortcutsPopoverPinned = true;
        showKeyboardShortcutsPopover();
    } else if (keyboardShortcutsPopoverPinned) {  // If popover is pinned open, close it
        closeKeyboardShortcutsPopover();
    } else {  // If popover is open (because of hover) but not pinned, pin it
        keyboardShortcutsPopoverPinned = true;
    }
});

// Dismiss the shortcuts popover when keyboard focus leaves it
keyboardShortcutsContainer.addEventListener('focusout', (e) => {
    if (!keyboardShortcutsContainer.contains(e.relatedTarget)) {
        closeKeyboardShortcutsPopover();
    }
});

// Dismiss the popover when a click lands outside it and its trigger
document.addEventListener('click', (e) => {
    if (!keyboardShortcutsPopover.hidden &&
        !keyboardShortcutsPopover.contains(e.target) &&
        !keyboardShortcutsButton.contains(e.target)) {
        closeKeyboardShortcutsPopover();
    }
});

// Two-key shortcuts for the color, zoom, and button controls
const twoKeyShortcutsMap = {
    // Click these buttons without explicitly moving focus
    A: {
        D: () => addButton.click(),
        P: () => applyButton.click()
    },
    C: {
        A: () => {
            if (exportState === 'rendering') exportButton.click();
        },
        R: () => clickRadioShortcut('rainbow'),
        C: () => clickRadioShortcut('custom'),
        S: () => clickRadioShortcut('smooth'),
        B: () => clickRadioShortcut('bands')
    },
    E: {
        D: () => editButton.click(),
        X: () => {
            if (exportState === 'idle') exportButton.click();
        }
    },
    H: {
        F: () => hueFactorSlider.focus(),
        S: () => hueStartSlider.focus()
    },
    // Focus each zoom input with its matching two-key shortcut
    Z: {
        R: () => zoomCrInput.focus(),
        I: () => zoomCiInput.focus(),
        F: () => zoomFactorInput.focus(),
        M: () => maxIterInput.focus()
    },
    R: {
        E: () => resetButton.click()
    },
    S: {
        A: () => {
            if (exportState === 'ready') exportButton.click();
        }
    }
};

let pendingControlShortcut = '';
let controlShortcutTimeoutId;

document.addEventListener('keydown', (e) => {
    // Close the shortcuts panel before handling other keyboard behavior
    if (!keyboardShortcutsPopover.hidden) {
        if (e.key === 'Escape' || e.key === 'Enter') {
            e.preventDefault();
            closeKeyboardShortcutsPopover();
        }
        return;
    }

    if (addNameDialog.open || viewModal.open) return;  // Let the dialogs handle their own keyboard input

    const target = e.target;
    if (!(target instanceof Element)) return;  // Ignore non-element event targets

    // Leave Escape behavior for focused controls to the general keyboard handler
    if (e.key === 'Escape' && target.matches('button, input, textarea, select')) return;

    // Permit Z-prefixed shortcuts in zoom fields without intercepting other input typing
    const isZoomInput = target.matches('.zoom input[type="number"]');
    const key = e.key.toUpperCase();
    const isZoomShortcut = isZoomInput && (key === 'Z' || pendingControlShortcut === 'Z');

    // Let inputs, selects, and editable content keep their normal typing behavior
    if (target.isContentEditable ||
        (target.matches('textarea, select, input:not([type="radio"]):not([type="range"])') &&
            !isZoomShortcut)) {
        clearTimeout(controlShortcutTimeoutId);
        pendingControlShortcut = '';
        return;
    }

    // Preserve browser/system shortcuts and ignore keys held down for repeat
    if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) {
        clearTimeout(controlShortcutTimeoutId);
        pendingControlShortcut = '';
        return;
    }

    if (pendingControlShortcut) {
        // Run a matching action; otherwise allow this key to start another sequence
        const action = twoKeyShortcutsMap[pendingControlShortcut][key];
        clearTimeout(controlShortcutTimeoutId);
        pendingControlShortcut = '';
        if (action) {
            e.preventDefault();
            action();
            return;
        }
    }

    if (twoKeyShortcutsMap[key]) {
        e.preventDefault();
        pendingControlShortcut = key;
        // Require the second key within one second
        controlShortcutTimeoutId = setTimeout(() => {
            pendingControlShortcut = '';
        }, 1000);
    }
});

// *** Keyboard shortcuts functionality - End ***


// *** General keyboard focus behavior - Start ***

document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.key !== 'Escape' || viewModal.open || addNameDialog.open) return;

    const target = e.target;
    if (!(target instanceof Element)) return;

    // Zoom inputs restore their own value and remain focused on Escape
    if (target.matches('.zoom input[type="number"]')) return;

    if (target.matches('select')) {
        // Let the browser close or cancel the open selection before removing focus
        setTimeout(() => target.blur(), 0);
        return;
    }

    // Escape releases focus from buttons and form inputs after any input-specific handling
    if (target.matches('button, input, textarea')) {
        e.preventDefault();
        target.blur();
    }
});

// *** General keyboard focus behavior - End ***


// *** Client side Error handling functionality - Start ***

// Function to display a toast message with a specific type (success, warning, error)
function showToast(message, type) {
    clearTimeout(toastTimer);  // Cancel the previous toast’s hide timer, so it won’t disappear unexpectedly when a new toast is shown

    const icons = {  // JS object as lookup table to map each toast type to its icon
        success: '✓',
        warning: '⚠',
        error: '✕'
    };
    toast.replaceChildren();  // Remove any content from the previous toast

    const icon = document.createElement('span');  // Creates a <span> for the icon
    icon.className = 'toast-icon';  // and assigns it a CSS class for styling
    icon.textContent = icons[type] ?? '';  // Set the icon to the symbol for this toast type; ?? '' uses an empty string if no icon is mapped to that type

    const text = document.createElement('span');  // Create a <span> for the message,
    text.className = 'toast-message';  // style it with a CSS class,
    text.textContent = message;  // and keep the message as text rather than markup

    toast.append(icon, text);  // Add the icon and message to the toast element
    toast.className = `toast toast-${type}`;  // Apply the base toast CSS class and a type-specific class, such as toast-success
    toast.hidden = false;  // Make the toast visible

    // Hide the toast after four seconds; a new toast can cancel this timer
    toastTimer = setTimeout(() => {
        toast.hidden = true;
    }, 4000);
}

// Set custom browser validation messages and re-report invalid messages while typing
function watchInputValidity(input, getMessage) {
    const refresh = (reportError = false) => {  // Define an internal function to recheck the input; by default, it updates validation but doesn’t ask the browser to display a message
        const message = getMessage(input.validity);  // Pass the input’s current validity information to getMessage and get back a message (or an empty string if valid)
        input.setCustomValidity(message);  // Set that message as the input’s custom validation error; an empty string means there is no custom error

        // Re-report invalid messages when a browser dismisses its validation bubble during typing
        if (reportError && message) {
            input.reportValidity();
        }
    };
    input.addEventListener('input', () => refresh(true));  // Recheck validity and report persistent errors on every edit

    return {  // Return an object with two functions the rest of the app can call
        refresh: () => refresh(),  // Let callers recheck validity without automatically displaying the browser’s message
        reset: () => {  // Clear the custom error and return validation to its initial state
            input.setCustomValidity('');
        }
    };
}

// Apply shared validation and invalid-outline handling to a view-name input
function watchViewNameInput(input) {
    const getMessage = () => getViewNameValidationMessage(input.value);
    const validity = watchInputValidity(input, getMessage);

    input.addEventListener('input', () => {
        input.classList.toggle('validation-visible', !input.validity.valid);
    });
    input.addEventListener('invalid', () => {
        input.classList.add('validation-visible');
    });

    return validity;
}

// Validate Add-view and saved-view table names plus Zoom Settings (cr, ci, zoom factor & max iteration, limits taken from HTML min, max, step)

const maxViewNameLength = Number(addNameInput.dataset.maxLength);

// Count code points (Unicode value representing a character) to match Python's len() check on the server
// JS .length counts UTF-16 code units, so Array.from() is used to count code points instead
function getViewNameLength(name) {
    return Array.from(name).length;
}

// Share blank-name and name-length check helpers across the Add-view name dialog and saved-views table

function isViewNameBlank(name) {
    return !name.trim();
}

function isViewNameTooLong(name) {
    return getViewNameLength(name.trim()) > maxViewNameLength;
}

function getViewNameValidationMessage(name) {
    if (isViewNameBlank(name)) return 'Enter a name for this view';
    if (isViewNameTooLong(name)) return `Name must be ${maxViewNameLength} characters or less`;
    return '';
}

// Clear an overlong view name and show the refreshed validation message
function clearViewNameAndReportValidity(input, validity) {
    input.value = '';
    validity.refresh();
    input.focus();
    input.reportValidity();
}

const zoomInputValidityWatchers = [
    watchInputValidity(zoomCrInput, (validity) => {
        if (validity.valueMissing) return 'Enter a center point (cr)';
        if (validity.badInput) return 'Enter a valid number for center point (cr)';
        if (validity.rangeUnderflow || validity.rangeOverflow) {
            return `Center point (cr) must be between ${minXMb} and ${maxXMb}`;
        }
        return '';
    }),

    watchInputValidity(zoomCiInput, (validity) => {
        if (validity.valueMissing) return 'Enter a center point (ci)';
        if (validity.badInput) return 'Enter a valid number for center point (ci)';
        if (validity.rangeUnderflow || validity.rangeOverflow) {
            return `Center point (ci) must be between ${minYMb} and ${maxYMb}`;
        }
        return '';
    }),

    watchInputValidity(zoomFactorInput, (validity) => {
        if (validity.valueMissing) return 'Enter a zoom factor';
        if (validity.badInput) return 'Enter a valid zoom factor';
        if (validity.rangeUnderflow) {
            return `Zoom factor must be at least ${minZoomFactor}`;
        }
        if (validity.rangeOverflow) {
            return `Zoom factor is capped at ${maxZoomFactor.toLocaleString()}`;
        }
        return '';
    }),

    watchInputValidity(maxIterInput, (validity) => {
        if (validity.valueMissing) return 'Enter a maximum iteration limit';
        if (validity.badInput) return 'Enter a whole-number iteration limit';
        if (validity.rangeUnderflow) return `Maximum iteration limit must be at least ${minMaxIter.toLocaleString()}`;
        if (validity.rangeOverflow) return `Maximum iteration limit exceeds ${maxMaxIter.toLocaleString()}`;
        if (validity.stepMismatch) return 'Maximum iteration limit must be a whole number';
        return '';
    })
];

// *** Client side Error handling functionality - End ***


// *** Canvas operations - Start ***

// Convert canvas-local event offsets to the canvas's internal pixel coordinates
function getMousePositionOnCanvas(event) {
    const x = event.offsetX / canvas.clientWidth * width;
    const y = event.offsetY / canvas.clientHeight * height;
    return screenToComplex(x, y);
}

// Detecting mouse move on the canvas, get complex coordinates position, and display in info field
canvas.addEventListener('mousemove', (e) => {
    if (viewModal.open) return;

    const [cr, ci] = getMousePositionOnCanvas(e);

    lastCr = cr;
    lastCi = ci;
    updateInfo();
});

// Recenter on canvas clicks, clamp to bounds, warn if needed, and render the view
// Remember when a canvas press should only dismiss the shortcuts panel
let dismissShortcutsOnCanvasClick = false;
canvas.addEventListener('pointerdown', () => {
    dismissShortcutsOnCanvasClick = !document.getElementById('keyboardShortcutsPopover').hidden;
});

canvas.addEventListener('click', (e) => {
    if (viewModal.open) return;

    const [cr, ci] = getMousePositionOnCanvas(e);

    if (dismissShortcutsOnCanvasClick) {
        dismissShortcutsOnCanvasClick = false;
        return;
    }

    const boundedCr = Math.max(minXMb, Math.min(maxXMb, cr));
    const boundedCi = Math.max(minYMb, Math.min(maxYMb, ci));
    if (cr !== boundedCr || ci !== boundedCi) {
        // Warn when the clicked center must be clamped to the supported bounds
        showToast('View center cannot be\nout of bounds', 'warning');
    }

    centerX = boundedCr;
    centerY = boundedCi;
    plotLocationDot();
    renderView();
});

// Zooming functionality

// Apply one zoom step while keeping the zoom factor within its supported range
function changeZoom(zoomIn) {
    if (zoomIn) {
        if (zoomFactor >= maxZoomFactor) {
            showToast('Zoom factor limited\nby 64-bit precision', 'warning');
            return;
        }
        zoomFactor = Math.min(zoomFactor * zoomStep, maxZoomFactor);
    } else {
        const alreadyAtMinimum = zoomFactor <= minZoomFactor;
        const nextZoomFactor = zoomFactor / zoomStep;
        if (nextZoomFactor < minZoomFactor) {
            // Clamp the step that reaches the minimum, but ignore further steps once already there
            zoomFactor = minZoomFactor;
            showToast(`Zoom factor cannot\nbe less than ${minZoomFactor}`, 'warning');
            if (alreadyAtMinimum) return;
        } else {
            zoomFactor = nextZoomFactor;
        }
    }

    renderView();
}

// Mouse or trackpad zooming
canvas.addEventListener('wheel', (e) => {
    if (viewModal.open) return;  // Ignore wheel events if the view modal is open
    e.preventDefault();  // Keep the wheel gesture from scrolling or zooming the page
    changeZoom(e.deltaY < 0);  // true means zoom in
}, { passive: false });  // A non-passive listener lets preventDefault() cancel browser scrolling and trackpad page zoom

// Keyboard zooming
document.addEventListener('keydown', (e) => {
    // Ignore page-level zoom shortcuts while the saved-views modal is open
    if (viewModal.open) return;
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;  // Only respond to up and down arrow keys
    const activeElement = document.activeElement;
    // Keep arrow keys available to focused controls; zoom only when the page itself has focus
    if ((activeElement !== document.body && activeElement !== document.documentElement) ||
        activeElement.isContentEditable) return;
    changeZoom(e.key === 'ArrowDown');  // Down zooms in; up zooms out
});

// Location dot functionality

// Calculate percentage positions of the center point within the Mandelbrot range for the location dot
function calculateLocationDot(cr, ci) {
    const pctX = (cr - (minXMb)) / widthMb;  // Map cr from [-2, 0.5] to [0, 1]
    const pctY = 1 - (ci - (minYMb)) / heightMb;  // Map ci from [-1.25, 1.25] to [0, 1], invert because complex plane goes up but web pixels go down

    // Clamp values between 0% and 100%
    const clampedPctX = Math.max(0, Math.min(1, pctX)) * 100;
    const clampedPctY = Math.max(0, Math.min(1, pctY)) * 100;

    return [clampedPctX, clampedPctY];
}

function plotLocationDot() {
    const dot = document.getElementById('location-dot');
    if (!dot) return;  // Exit if dot element is not found

    // Apply CSS percentages
    const [clampedPctX, clampedPctY] = calculateLocationDot(centerX, centerY);
    dot.style.left = `${clampedPctX}%`;
    dot.style.top = `${clampedPctY}%`;
}

// Main function to render a Mandelbrot set view, employing Web Workers for parallel processing, update info field and zoom settings, and schedule progressive plotting to the canvas
async function renderView() {
    const currentRenderId = ++renderId;  // Increment the renderId for this render and store it in a local variable to check for race conditions

    // Cancel any pending progressive canvas draws and terminate Web Workers pool if a new render has been requested while the previous render was still in progress
    clearPendingCanvasDraws();
    if (renderingInProgress) {
        pool.terminate();  // Existing pool is stopped
        pool = new WorkerPool('/static/workers.js');  // New pool is initiated
    }
    const renderPool = pool;  // Store the current pool in a local variable to ensure that the correct pool is used for this render, even if a new render is requested while this one is still in progress

    renderingInProgress = true;  // Rendering in progress
    addButton.disabled = true;  // Disable Add button during render
    pool.tasksDone = 0;  // Initialize task counter

    iterationDataEscape.fill(0);  // Clear previous iteration data
    iterationDataSmooth.fill(0);

    imagePixels.fill(0);  // Clear the pixel buffer to transparent black before setting every pixel opaque
    for (let i = 3; i < imagePixels.length; i += 4) {
        imagePixels[i] = 255;  // Set alpha channel to 255 (fully opaque) for all pixels
    }
    ctx.putImageData(imageData, 0, 0);  // and write the buffer to the canvas

    maxUsedIterCached = 0;  // Reset cached maximum iteration value for this render
    c2bCounter = 0;  // Clear counters
    cycleCounter = 0;
    bfCounter = 0;

    document.getElementById('inProgressSpinner').classList.add('active');  // Start the spinning wheel to indicate rendering is in progress

    if (!zoomSetUpdated) {  // Unless the zoom settings have been updated, calculate maxIter
        // Empirical max iterations calculation
        // const maxIterCalc = Math.floor(85000000 * Math.log10(zoomFactor)) + maxIterInit;  // Very steep increase for low zoom factors
        // const maxIterCalc = Math.floor(maxIterInit * Math.pow(zoomFactor, 0.542));  // Very slow increase
        const maxIterCalc = Math.floor(1500000 * (Math.pow(zoomFactor, 0.3) - 1)) + maxIterInit;  // Between the two above
        maxIter = Math.min(maxIterLimit, maxIterCalc);  // Clamp at maxIterLimit to prevent excessive iterations
    }
    zoomSetUpdated = false;  // The manual setting applies to this render only, even if it is superseded or fails before finishing

    updateInfo();
    updateZoomSettings();

    // Main thread "pruning": Go through the whole view and use the main cardioid and period-2 bulb geometric checks to find pixels inside the set, mark them with 0 in the data arrays, and build an array of rows which only contain the remaining pixels to be sent to the Web Workers for iterations

    const targetRows = [];  // Array of rows for Web Workers

    for (let y = 0; y < height; y++) {
        const targetXs = [];  // Array of x-coordinates of pixels in the current row that are outside the main cardioid and period-2 bulb

        for (let x = 0; x < width; x++) {
            const [cr, ci] = screenToComplex(x, y);

            if (isInsideMainBody(cr, ci)) {  // If pixel is inside the main cardioid or period-2 bulb, mark it with 0 in the iteration arrays
                const arrayIndex = y * width + x;
                iterationDataEscape[arrayIndex] = 0;
                iterationDataSmooth[arrayIndex] = 0;
                c2bCounter++;
            } else {  // If not, add it to the list of target pixels for this row
                targetXs.push(x);
            }
        }

        if (targetXs.length > 0) {  // If there are target pixels in the current row, add the row and pixels to the list of rows
            targetRows.push({
                y,
                xs: targetXs
            });
        }
    }

    // Build tasks for the Web Worker pool, each task containing a chunk of rows to be processed

    const tasks = [];  // Array for final worker tasks
    let chunk = [];  // Temporary bucket for rows waiting to be grouped together into a single task for a worker (use let because it will be reassigned!)

    for (const row of targetRows) {  // Loop over target rows
        chunk.push(row);  // Add current row to the chunk

        if (chunk.length >= rowsPerWorker) {  // If the chunk has reached the maximum number of rows per task, push it to the tasks array and reset the chunk
            tasks.push(chunk);
            chunk = [];
        }
    }

    if (chunk.length > 0) {  // Final push of remainder chunk
        tasks.push(chunk);
    }

    // Dispatch tasks to the Web Worker pool and wait for them to complete

    const workPromises = tasks.map(async (task) => {
        const workerResult = await renderPool.executeTask({
            type: 'mandelbrot_rows',
            task,
            width,
            height,
            minXMb,
            maxXMb,
            minYMb,
            maxYMb,
            cIntMax,
            minZoomFactor,
            minMaxIter,
            maxMaxIter,
            maxZoomFactor,
            centerX,
            centerY,
            zoomFactor,
            maxIter
        });

        if (currentRenderId !== renderId) return;  // Ignore results from superseded renders

        // Apply Web Workers results
        const {
            pixelIndices,
            escapeIterations,
            smoothValues,
            taskCycleCounter = 0,
            taskBfCounter = 0
        } = workerResult;

        // Unpack each typed-array result into its flat full-canvas position
        for (let i = 0; i < pixelIndices.length; i++) {
            const arrayIndex = pixelIndices[i];
            iterationDataEscape[arrayIndex] = escapeIterations[i];
            maxUsedIterCached = Math.max(maxUsedIterCached, escapeIterations[i]);  // Update cached maximum iteration value for this render
            iterationDataSmooth[arrayIndex] = smoothValues[i];
        }
        scheduleProgressiveDraw(pixelIndices);  // Queue pixel indices when worker results arrive for progressive drawing to the canvas

        // Add task counters to total counters
        cycleCounter += taskCycleCounter;
        bfCounter += taskBfCounter;
        updateInfo();

    });

    try {
        await Promise.all(workPromises);
    } catch (error) {
        // Keep Add disabled: the iteration arrays are only partly filled after a failed render, and saving them would store an incomplete view
        if (currentRenderId !== renderId) return;  // Ignore results from superseded renders

        ++renderId;  // Invalidate results from other tasks in this failed render
        clearPendingCanvasDraws();
        renderPool.terminate();
        pool = new WorkerPool('/static/workers.js');
        renderingInProgress = false;
        document.getElementById('inProgressSpinner').classList.remove('active');
        console.error('Error rendering Mandelbrot view:', error);
        showToast('Failed to render Mandelbrot view', 'error');
        return;
    }

    if (currentRenderId !== renderId) return;  // Ignore results from superseded renders

    renderingInProgress = false;  // Rendering complete
    addButton.disabled = false;  // Restore Add button after render
    document.getElementById('inProgressSpinner').classList.remove('active');  // Stop the spinning wheel to indicate rendering is done

    updateInfo();
}

// Checks if a coordinate is inside the main cardioid or period-2 bulb
function isInsideMainBody(x, y) {
    const y2 = y * y;
    // For q = (x - 1/4)^2 + y^2, this inequality tests the main cardioid interior
    const qMinusX = x - 0.25;
    const q = qMinusX * qMinusX + y2;
    if (q * (q + qMinusX) < 0.25 * y2) {
        return true;
    }
    // The period-2 bulb is the disk of radius 1/4 centered at (-1, 0)
    const xPlus1 = x + 1.0;
    if (xPlus1 * xPlus1 + y2 < 0.0625) {  // 0.0625 is 1/16
        return true;
    }
    return false;
}

function screenToComplex(x, y) {
    // Map each canvas pixel relative to the view center; subtract y because canvas coordinates increase downward
    const r = centerX + (x - width / 2) * (scaleFactor / zoomFactor);
    const i = centerY - (y - height / 2) * (scaleFactor / zoomFactor);
    return [r, i];
}

// *** Canvas operations - End ***


// *** Plotting functionality - Start ***

// Configure color settings once per frame
function configurePixelColors() {
    // Ternary operator as "syntactic sugar" for if-else statement
    const values = colorPlot === 'bands' ? iterationDataEscape : iterationDataSmooth;
    const factor = hueFactor;
    const start = hueStart;
    const saturationValue = saturation;
    const lightnessValue = lightness;
    const writeColor = colorSet === 'rainbow'
        ? (offset, hue) => writeRainbowColor(imagePixels, offset, hue, saturationValue, lightnessValue)
        : (offset, hue) => writeCustomColor(imagePixels, offset, hue);

    return (arrayIndex) => {
        const offset = arrayIndex * 4;
        const value = values[arrayIndex];

        if (value === 0) {  // Zero-valued = inside-the-set pixels colored black
            imagePixels[offset] = 0;
            imagePixels[offset + 1] = 0;
            imagePixels[offset + 2] = 0;
        } else {
            const hue = ((value * factor + start) % 360 + 360) % 360;
            writeColor(offset, hue);  // Write the pixel color based on the selected color set and plot type
        }

        imagePixels[offset + 3] = 255;  // Set alpha channel to opaque for all pixels
    };
}

// Cancel stale drawing work when a new render or saved view replaces the image
function clearPendingCanvasDraws() {
    if (drawFrameHandle !== null) {
        cancelAnimationFrame(drawFrameHandle);
        drawFrameHandle = null;
    }

    pendingPixelBatches.length = 0;
    pendingBatchIndex = 0;
    pendingPixelIndex = 0;
    fullRedrawPending = false;
    fullRedrawIndex = 0;
}

// Schedule the drawing work to be done in the next animation frame
function requestCanvasDraw() {
    if (drawFrameHandle === null) {  // Check whether a callback is already scheduled to prevent many updates from creating many callbacks for the same upcoming frame
        drawFrameHandle = requestAnimationFrame(flushCanvasDrawFrame);  // Ask the browser to call flushCanvasDrawFrame before a repaint, and save the returned handle so the callback can be identified or canceled
    }
}

// Queue pixel batches with pixelIndices when worker results arrive, then request a draw
function scheduleProgressiveDraw(pixelIndices) {
    if (pixelIndices.length === 0) return;  // Ignore empty batches
    pendingPixelBatches.push(pixelIndices);  // Add the new batch of pixel indices to the queue
    requestCanvasDraw();  // Request a canvas drawing callback
}

// A full view redraw from saved data, superseding queued partial batches
function scheduleFullRedraw() {
    pendingPixelBatches.length = 0;  // Discard any queued partial batches, since a full redraw will overwrite them
    pendingBatchIndex = 0;  // Reset the cursor into the partial-draw batch queue
    pendingPixelIndex = 0;  // Reset the cursor into the current partial-draw batch
    fullRedrawPending = true;  // Flag that a full redraw is requested
    fullRedrawIndex = 0;  // Starts the redraw from the first pixel
    requestCanvasDraw();  // Request a canvas drawing callback
}

// Callback that does the drawing work, processing as much work as fits its time budget, updates the canvas, then schedules another frame if work remains
function flushCanvasDrawFrame() {
    drawFrameHandle = null;  // Marks the scheduled callback as running, so a later request can schedule another one
    const writePixel = configurePixelColors();  // Get the function to write pixel colors based on the current color settings
    const startTime = performance.now();  // Record the start time of this frame to enforce the time budget
    let processed = 0;  // Counter for pixels processed in this frame

    // "Dirty" rectangle means the area of the canvas that has changed and needs to be updated; the initial values are deliberately outside the valid bounds, so the first drawn pixel establishes the rectangle
    let dirtyLeft = width;
    let dirtyTop = height;
    let dirtyRight = -1;
    let dirtyBottom = -1;

    // Track changed bounds so putImageData uploads only the "dirty" rectangle
    const drawIndex = (arrayIndex) => {
        const x = arrayIndex % width;  // Converts the flat index into a horizontal canvas coordinate
        const y = Math.floor(arrayIndex / width);  // Converts the flat index into a vertical canvas coordinate
        writePixel(arrayIndex);  // Writes the pixel’s RGBA color into the in-memory imagePixels buffer

        // Expand the "dirty" rectangle to include this pixel
        dirtyLeft = Math.min(dirtyLeft, x);
        dirtyTop = Math.min(dirtyTop, y);
        dirtyRight = Math.max(dirtyRight, x);
        dirtyBottom = Math.max(dirtyBottom, y);

        processed++;  // Count the pixel toward this frame’s work
    };

    if (fullRedrawPending) {  // If a full redraw is requested, it takes priority over queued partial batches
        const totalPixels = pixelCount;
        while (fullRedrawIndex < totalPixels) {  // Continues from fullRedrawIndex, the saved position in the full redraw
            drawIndex(fullRedrawIndex++);  // Colors that pixel and advances the position for the next callback

            // Check the elapsed time every 256 pixels; if this callback has used at least drawFrameBudgetMs, it stops for now so the browser can handle other work
            if (processed % 256 === 0 && performance.now() - startTime >= drawFrameBudgetMs) {
                break;
            }
        }
        if (fullRedrawIndex === totalPixels) {  // Once every pixel has been processed, mark the full redraw as finished
            fullRedrawPending = false;
        }
    } else {  // Otherwise, process progressive batches of pixels from the workers
        while (pendingBatchIndex < pendingPixelBatches.length) {  // As long as there are batches to process
            const batch = pendingPixelBatches[pendingBatchIndex];  // Get the current batch of pixel indices
            while (pendingPixelIndex < batch.length) {  // As long as there are pixels in the current batch to process
                drawIndex(batch[pendingPixelIndex++]);  // Colors that pixel and advances the position for the next callback
                // Check the elapsed time every 256 pixels; if this callback has used at least drawFrameBudgetMs, it stops for now so the browser can handle other work
                if (processed % 256 === 0 && performance.now() - startTime >= drawFrameBudgetMs) {
                    break;
                }
            }
            if (pendingPixelIndex < batch.length) break;  // If the batch wasn’t finished, leave the cursors where they are and stop; the next callback can resume from that pixel
            pendingBatchIndex++;  // If the batch was finished, advance to the next batch
            pendingPixelIndex = 0;  // and reset the within-batch cursor
            // Even if the current batch just finished, stop if the frame’s time budget has been reached
            if (processed % 256 === 0 && performance.now() - startTime >= drawFrameBudgetMs) {
                break;
            }
        }

        if (pendingBatchIndex === pendingPixelBatches.length) {  // If all queued batches are complete,
            pendingPixelBatches.length = 0;  // clear the queue
            pendingBatchIndex = 0;  // and reset its cursors for future batches
            pendingPixelIndex = 0;
        }
    }

    // Upload the changed pixels to the canvas
    if (dirtyRight >= dirtyLeft && dirtyBottom >= dirtyTop) {  // If at least one pixel was drawn
        ctx.putImageData(  // Copy the changed rectangle from imageData to the canvas
            imageData,
            0,
            0,
            dirtyLeft,
            dirtyTop,
            dirtyRight - dirtyLeft + 1,  // The +1 includes the pixel at the right and bottom edges
            dirtyBottom - dirtyTop + 1
        );
    }

    // If a full redraw or queued batch is unfinished, request another callback; that callback resumes from the saved pixel or batch indices
    if (fullRedrawPending || pendingBatchIndex < pendingPixelBatches.length) {
        requestCanvasDraw();
    }
}

// Plot a full view from the saved iteration data arrays through the same renderer used for worker results (used in color settings changes or when loading a saved view)
function plot() {
    scheduleFullRedraw();
}

// *** Plotting functionality - End ***


// *** Info field update and Reset functionality - Start ***

// Get maximum iteration value from current view
function getMaxUsedIterations() {
    let maxUsedIterations = 0;
    for (let i = 0; i < iterationDataEscape.length; i++) {
        const iterations = iterationDataEscape[i];
        if (iterations > maxUsedIterations) {  // New max found
            maxUsedIterations = iterations;  // Update max
        }
    }
    return maxUsedIterations;
}

function updateInfo() {
    // Progress counters
    const queued = pool ? pool.taskQueue.length : 0;  // Number of tasks waiting in the queue
    const active = pool ? pool.activeWorkers.size : 0;  // Number of workers currently processing tasks
    const done = pool ? pool.tasksDone : 0;  // Number of tasks completed
    const maxUsedIter = integerFormatter.format(maxUsedIterCached);  // Maximum iteration value used in the current view; formatted for display (add thousands separators)
    const formatCounter = (counter) =>  // Format counter values, showing '-' if null
        counter === null ? '-' : integerFormatter.format(counter);

    // Use info.textContent rather than innerHTML to update the info field with plain text, avoiding potential HTML injection issues
    info.textContent = `Mouse position: c = ${lastCr.toPrecision(15)} + ${lastCi.toPrecision(15)}i
    Web Worker tasks queued: ${queued}, active: ${active}, done: ${done}
    Max escape point iterations: ${maxUsedIter}
    Set points in cardioid check: ${formatCounter(c2bCounter)}, cycle check: ${formatCounter(cycleCounter)}, brute-force: ${formatCounter(bfCounter)}`;
}

// Track watchers whose custom validation messages are cleared by Reset
const inputValidityWatchers = [...zoomInputValidityWatchers];

// Reset everything to initial state
resetButton.addEventListener('click', () => {
    // Clear custom validation messages before restoring the default view
    inputValidityWatchers.forEach((watcher) => watcher.reset());

    // Reload initial parameters
    centerX = centerXInit;
    centerY = centerYInit;
    colorSet = colorSetInit;
    colorPlot = colorPlotInit;
    hueFactor = hueFactorInit;
    hueStart = hueStartInit;
    zoomFactor = zoomFactorInit;
    maxIter = maxIterInit;

    // Update location dot and color controls, and render view with default parameters
    plotLocationDot();
    updateColorControls();
    renderView();
});

// *** Info field update and Reset functionality - End ***


// *** Color and Zoom setting functionality - Start ***

// Radio button functionality

[...radioButtonsColorPlot, ...radioButtonsColorSet].forEach((radio) => {
    // Remove pointer focus while keeping Tab focus for native radio arrow navigation
    radio.addEventListener('click', (e) => {
        if (e.detail > 0) radio.blur();
    });
});

radioButtonsColorPlot.forEach((radio) => {  // Looping through both radio buttons
    radio.addEventListener('change', (e) => {  // Listen for change
        if (e.target.checked) {
            colorPlot = e.target.value;  // Assign value of the checked button
        }
        plot();  // Plot a full view from the saved iteration data arrays
    });
});

radioButtonsColorSet.forEach((radio) => {
    radio.addEventListener('change', (e) => {
        if (e.target.checked) {
            colorSet = e.target.value;
        }
        plot();
    });
});

// Click a radio button through its shortcut and blur the active element so arrows zoom
const clickRadioShortcut = (id) => {
    const radio = document.getElementById(id);
    radio.click();
    document.activeElement.blur();
};

// Color slider functionality

setupSlider(hueFactorSlider, hueFactorDisplay, (val) => hueFactor = val);  // JS arrow function that assigns val to hueFactor
setupSlider(hueStartSlider, hueStartDisplay, (val) => hueStart = val);

function setupSlider(slider, display, updateFn) {
    let pointerValue;
    let suppressPointerInput = false;

    slider.addEventListener('input', (e) => {  // Listens for slide movement in real time
        if (suppressPointerInput) {
            slider.value = pointerValue;
            return;
        }
        const value = parseFloat(e.target.value);  // Captures the slider's current position and converts it into a decimal number
        updateFn(value);  // Passes the new numerical value to a custom callback function
        display.textContent = value;  // Updates a text element (<span>) to show the exact number to the user
        plot();  // Plot a full view from the saved iteration data arrays
    });
    // Keep track clicks focus-only while allowing deliberate pointer drags to change the value
    slider.addEventListener('pointerdown', () => {
        pointerValue = slider.value;
        suppressPointerInput = true;
        setTimeout(() => {
            suppressPointerInput = false;
            slider.focus();
        }, 0);
    });
    // Prevent the label's default pointer activation; focus the slider explicitly afterward
    if (slider.id) {
        const connectedLabel = document.querySelector(`label[for="${slider.id}"]`);
        if (connectedLabel) {
            connectedLabel.addEventListener('pointerdown', (e) => {
                e.preventDefault();  // Avoid duplicate label activation while the slider is focused explicitly
                setTimeout(() => slider.focus(), 0);
            });
        }
    }
}

// Update radio buttons and sliders

function updateColorControls() {
    radioButtonsColorPlot.forEach((radio) => {  // looping through both radio buttons
        if (radio.value === colorPlot) {
            radio.checked = true;  // Set the radio's current checked state
        }
    });
    radioButtonsColorSet.forEach((radio) => {
        if (radio.value === colorSet) {
            radio.checked = true;
        }
    });
    hueFactorSlider.value = hueFactor;
    hueFactorDisplay.textContent = hueFactor;
    hueStartSlider.value = hueStart;
    hueStartDisplay.textContent = hueStart;
}

// Zoom settings functionality

// Get all number input fields within the zoom settings section
const zoomInputs = [...document.querySelectorAll('.zoom input[type="number"]')];  // ... is JS spread syntax, here it converts the NodeList into a regular array
let zoomInputAfterEnter = null;  // Remember where Tab should continue after Enter blurs a zoom input

// Enable or disable the Apply button based on zoom input validity
function updateApplyButtonState() {
    applyButton.disabled = zoomInputs.some((input) => !input.checkValidity());
}

// Keep the displayed zoom values in sync with valid input and show a dash for invalid values
function updateZoomValueDisplays() {
    zoomFactorDisplay.textContent = zoomFactorInput.validity.valid
        ? formatter.format(Number(zoomFactorInput.value))
        : '-';
    maxIterDisplay.textContent = maxIterInput.validity.valid
        ? formatter.format(Number(maxIterInput.value))
        : '-';
}

// Inputs update their value displays and the Apply button state as they change
zoomInputs.forEach((input) => input.addEventListener('input', () => {
    updateApplyButtonState();
    updateZoomValueDisplays();
}));
updateApplyButtonState();
updateZoomValueDisplays();

// Keyboard and wheel behavior for Zoom inputs
zoomInputs.forEach((input) => {
    let valueOnFocus = input.value;

    input.addEventListener('focus', () => {
        valueOnFocus = input.value;  // Remember the starting value each time it gets focus
    });

    input.addEventListener('keydown', (e) => {
        // Enter applies valid zoom settings and leaves the input; invalid entries stay focused
        if (e.key === 'Enter') {
            e.preventDefault();
            if (!applyButton.disabled) {  // Apply only when all zoom inputs are valid
                applyButton.click();
                zoomInputAfterEnter = input;  // Keep this field as the next Tab's starting point
                input.blur();
            }
            return;
        }

        if (e.key === 'Escape') {
            e.preventDefault();
            if (input.value === valueOnFocus) {
                input.blur();
            } else {
                input.value = valueOnFocus;  // Restore the value saved on focus
                input.dispatchEvent(new Event('input', { bubbles: true }));  // bubbles: true makes this synthetic event propagate from the field up through its parent elements, like a normal input event
            }
            return;
        }

        if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
            e.preventDefault();  // Prevent number inputs from stepping by one
            return;
        }

    });

    input.addEventListener('wheel', (e) => {
        if (document.activeElement === input) {
            e.preventDefault();  // Prevent wheel-based number stepping while editing
        }
    }, { passive: false });
});

// Continue Tab navigation from the zoom field that was just applied with Enter
document.addEventListener('keydown', (e) => {
    if (!zoomInputAfterEnter || e.target === zoomInputAfterEnter) return;

    const previousInput = zoomInputAfterEnter;
    zoomInputAfterEnter = null;
    // Safari may restart Tab navigation at the page start after focus returns to body
    if (e.key === 'Tab' && document.activeElement === document.body) {
        // Continue through the zoom inputs, then move to Apply after the last one
        const nextIndex = zoomInputs.indexOf(previousInput) + (e.shiftKey ? -1 : 1);
        const nextTarget = zoomInputs[nextIndex] ||
            (!e.shiftKey && previousInput === maxIterInput ? applyButton : null);
        if (nextTarget) {
            e.preventDefault();
            nextTarget.focus();
        }
    }
});

// Pointer clicks release focus from buttons and discard a saved Tab position
document.addEventListener('click', (e) => {
    if (e.detail > 0) zoomInputAfterEnter = null;
    if (e.detail === 0 || !(e.target instanceof Element)) return;

    const clickedButton = e.target.closest('button');
    if (!clickedButton ||
        clickedButton === keyboardShortcutsButton ||
        document.activeElement !== clickedButton) return;

    clickedButton.blur();
});

// Text last written to the center fields; if it is unchanged when Apply is clicked, the exact stored center is used instead of the rounded text
let displayedCenterText = { cr: '', ci: '' };

// Zoom settings update
function updateZoomSettings() {
    // The fields show the center rounded to 15 digits to avoid noise digits, while centerX and centerY keep full double precision
    displayedCenterText = {
        cr: coordinateFormatter.format(centerX),
        ci: coordinateFormatter.format(centerY)
    };
    zoomCrInput.value = displayedCenterText.cr;
    zoomCiInput.value = displayedCenterText.ci;
    zoomFactorInput.value = zoomFactor;
    maxIterInput.value = maxIter;
    zoomInputValidityWatchers.forEach((watcher) => watcher.refresh());
    updateApplyButtonState();
    updateZoomValueDisplays();
}

// Apply zoom settings from input fields
applyButton.addEventListener('click', () => {
    if (!zoomInputs.every((input) => input.checkValidity())) return;

    // Parse a center field only if the user edited it; otherwise keep the exact value so Apply cannot shift the view
    let newCr = zoomCrInput.value === displayedCenterText.cr ? centerX : parseFloat(zoomCrInput.value);
    let newCi = zoomCiInput.value === displayedCenterText.ci ? centerY : parseFloat(zoomCiInput.value);
    let newZoom = parseFloat(zoomFactorInput.value);
    let newIter = Number(maxIterInput.value);

    centerX = newCr;
    centerY = newCi;
    zoomFactor = newZoom;
    maxIter = newIter;
    zoomSetUpdated = true;

    plotLocationDot();
    renderView();
});

// *** Color and Zoom setting functionality - End ***


// Rendering the initial view after its controls and handlers are initialized
renderView();


// *** Database functionality - Start ***

const escapeDataByteLength = pixelCount * Uint32Array.BYTES_PER_ELEMENT;  // 4 bytes per pixel for escape data
const smoothDataByteLength = pixelCount * Float64Array.BYTES_PER_ELEMENT;  // 8 bytes per pixel for smooth data

// Keep the binary pixel-data layout identical for saved-view uploads and downloads
function packIterationData(escapeData, smoothData) {
    if (escapeData.length !== pixelCount || smoothData.length !== pixelCount) {
        throw new Error('Iteration data has an unexpected size.');
    }

    const buffer = new ArrayBuffer(escapeDataByteLength + smoothDataByteLength);
    new Uint32Array(buffer, 0, pixelCount).set(escapeData);
    new Float64Array(buffer, escapeDataByteLength, pixelCount).set(smoothData);
    return buffer;
}

function unpackIterationData(buffer, offset = 0) {
    const expectedByteLength = offset + escapeDataByteLength + smoothDataByteLength;
    if (buffer.byteLength !== expectedByteLength) {
        throw new Error('The saved view data is incomplete or has an invalid size.');
    }

    const escapeDataEnd = offset + escapeDataByteLength;
    const smoothDataEnd = escapeDataEnd + smoothDataByteLength;

    // Slicing gives each typed array an aligned buffer, even if the metadata line ends at an unaligned offset
    return {
        escapeData: new Uint32Array(buffer.slice(offset, escapeDataEnd)),
        smoothData: new Float64Array(buffer.slice(escapeDataEnd, smoothDataEnd))
    };
}

// Validate every metadata value used by the UI before replacing the current view
function isValidSavedViewMetadata(metadata) {
    return metadata !== null &&
        typeof metadata === 'object' &&
        !Array.isArray(metadata) &&
        Number.isFinite(metadata.cr) &&
        metadata.cr >= minXMb &&
        metadata.cr <= maxXMb &&
        Number.isFinite(metadata.ci) &&
        metadata.ci >= minYMb &&
        metadata.ci <= maxYMb &&
        (metadata.colorset === 'rainbow' || metadata.colorset === 'custom') &&
        (metadata.colorplot === 'smooth' || metadata.colorplot === 'bands') &&
        Number.isInteger(metadata.huefactor) &&
        metadata.huefactor >= 1 &&
        metadata.huefactor <= 50 &&
        Number.isInteger(metadata.huestart) &&
        metadata.huestart >= 0 &&
        metadata.huestart <= 360 &&
        Number.isFinite(metadata.zoomfactor) &&
        metadata.zoomfactor >= minZoomFactor &&
        metadata.zoomfactor <= maxZoomFactor &&
        Number.isInteger(metadata.maxiter) &&
        metadata.maxiter >= minMaxIter &&
        metadata.maxiter <= maxMaxIter;
}

// Turn network failures, HTTP errors, and non-JSON server responses into useful messages
async function fetchJSON(url, options = {}) {
    let response;
    try {
        response = await fetch(url, options);
    } catch {
        throw new Error('Could not connect to the server. Check your connection and try again.');
    }

    let result;
    try {
        result = await response.json();
    } catch {
        if (!response.ok) {
            throw new Error(`The server returned an error (HTTP ${response.status}).`);
        }
        throw new Error('The server returned an invalid response.');
    }

    if (!response.ok || result?.success === false) {
        throw new Error(result?.error || `The request failed (HTTP ${response.status}).`);
    }
    if (!Array.isArray(result) &&
        (!result || typeof result !== 'object' || result.success !== true)) {
        throw new Error('The server returned an unexpected response.');
    }
    return result;
}

// Load list of saved views with parameters but without binary data from the database
async function loadSavedViews(updateDropdown = true) {
    try {
        const views = await fetchJSON('/list_views');
        if (!Array.isArray(views)) {
            throw new Error('The server returned an invalid saved-views list.');
        }
        savedViews = views;  // Replace the current list only after a successful, valid response

        if (updateDropdown) {
            const select = document.getElementById('database');
            // Show a placeholder when views exist, or a "No saved views yet" message when the list is empty
            select.innerHTML = savedViews.length
                ? '<option value="">-- Select a view to plot --</option>'
                : '<option value="" disabled selected>-- No saved views yet --</option>';

            // Add all view names from the database to the dropdown menu
            savedViews.forEach((view) => {
                const option = document.createElement('option');
                option.value = view.id;
                option.textContent = view.name;
                select.appendChild(option);
            });
        }
        return { loaded: true };
    } catch (error) {
        console.error('Error loading views:', error);
        return { loaded: false, error: error.message };
    }
}

loadSavedViews().then((result) => {  // Populate the dropdown on page load
    if (!result.loaded) showToast('Could not load\nsaved views', 'error');
});

// Select a view from the dropdown and load it onto the canvas
document.getElementById('database').addEventListener('change', (e) => {
    const selectedId = e.target.value;
    if (!selectedId) return;  // Nothing selected

    // Search through list of views loaded from database and find the one with the matching id
    const view = savedViews.find((v) => String(v.id) === selectedId);  // Ensure strict comparison by converting id to string
    if (view) {
        loadView(view);
        e.target.blur();  // Remove focus from dropdown
        // Reset to default option so dropdown always opens from the top
        e.target.value = '';
    }
});

// Identifies the newest saved-view request so slower, older downloads cannot overwrite a later selection
let viewLoadId = 0;

// Load a view from the database with parameters, settings, and binary data and plot it
async function loadView(view) {
    const currentLoadId = ++viewLoadId;
    try {
        let response;
        let combinedBinary;
        try {
            response = await fetch(`/download_view/${view.id}`);
            if (response.ok) combinedBinary = await response.arrayBuffer();
        } catch {
            throw new Error('Could not connect to the server. Check your connection and try again.');
        }
        if (!response.ok) {
            let serverMessage = '';
            try {
                serverMessage = (await response.json()).error || '';
            } catch {
                // The server may return an HTML error page instead of JSON
            }
            throw new Error(serverMessage || `The request failed (HTTP ${response.status}).`);
        }

        if (currentLoadId !== viewLoadId) return;  // A newer selection superseded this download; nothing awaits after this point, so the rest runs uninterrupted

        // Download and validate the full response before changing the current view or stopping its rendering
        const byteView = new Uint8Array(combinedBinary);
        const newLineIndex = byteView.indexOf(10);
        if (newLineIndex === -1) {
            throw new Error('The saved view data is missing its metadata delimiter.');
        }

        const textDecoder = new TextDecoder();
        const metadataString = textDecoder.decode(byteView.subarray(0, newLineIndex));
        const metadata = JSON.parse(metadataString);
        if (!isValidSavedViewMetadata(metadata)) {
            throw new Error('The saved view metadata is invalid.');
        }

        const binaryStartOffset = newLineIndex + 1;
        // The downloaded payload stores the packed pixel arrays after the JSON metadata line
        const {
            escapeData: nextIterationDataEscape,
            smoothData: nextIterationDataSmooth
        } = unpackIterationData(combinedBinary, binaryStartOffset);

        // Only stop the current rendering after the replacement view has downloaded and passed validation
        if (renderingInProgress) {
            clearPendingCanvasDraws();
            ++renderId;
            pool.terminate();
            pool = new WorkerPool('/static/workers.js');
            renderingInProgress = false;
            document.getElementById('inProgressSpinner').classList.remove('active');
        }

        ({
            cr: centerX,
            ci: centerY,
            colorset: colorSet,
            colorplot: colorPlot,
            huefactor: hueFactor,
            huestart: hueStart,
            zoomfactor: zoomFactor,
            maxiter: maxIter,
        } = metadata);

        iterationDataEscape = nextIterationDataEscape;
        iterationDataSmooth = nextIterationDataSmooth;
        addButton.disabled = false;  // The loaded arrays are complete, including after an earlier failed render left Add disabled
        maxUsedIterCached = getMaxUsedIterations();
        c2bCounter = null;
        cycleCounter = null;
        bfCounter = null;
        pool.tasksDone = 0;

        updateInfo();
        updateColorControls();
        updateZoomSettings();
        plotLocationDot();
        plot();
    } catch (error) {
        if (currentLoadId !== viewLoadId) return;  // Do not report a failure for a superseded load

        console.error('Error loading saved view:', error);
        showToast('Could not load\nselected view', 'error');
    }
}

// Apply shared name validation and invalid styling to the Add-view name input
const addNameValidity = watchViewNameInput(addNameInput);

// Add this watcher to Reset's custom validation-message cleanup
inputValidityWatchers.push(addNameValidity);

// Collect a view name using a custom dialog styled like the confirmation dialog
function showAddNamePrompt() {
    const page = document.querySelector('.page-container');
    addNameDialog.returnValue = '';
    addNameInput.value = '';
    addNameInput.classList.remove('validation-visible');  // Removes the class that shows the red invalid-input styling
    addNameValidity.refresh();  // Recalculate validity through the configured callback without displaying a browser message

    return new Promise((resolve) => {  // Promise won't resolve until the dialog closes
        const positionOverPage = () => {  // Center the dialog over the page container
            const bounds = page.getBoundingClientRect();
            addNameDialog.style.left = `${bounds.left + bounds.width / 2}px`;
            addNameDialog.style.top = `${bounds.top + bounds.height / 2}px`;
        };

        positionOverPage();
        window.addEventListener('resize', positionOverPage);  // Recenter the dialog if the window is resized
        addNameDialog.addEventListener('close', () => {  // Handler for when the dialog closes
            window.removeEventListener('resize', positionOverPage);  // Remove the resize listener
            resolve(addNameDialog.returnValue === 'confirm' ? addNameInput.value.trim() : null);  // Resolve the Promise with the trimmed input if the dialog was confirmed; otherwise, resolve with null
            requestAnimationFrame(() => addButton.blur());  // Remove focus from the Add button at next browser animation frame
        }, { once: true });  // Close the close-event handler after it runs once

        addNameDialog.showModal();  // Open the dialog as a modal
        addNameInput.focus();  // Move focus to the input field
    });
}

document.getElementById('addNameForm').addEventListener('submit', (e) => {
    e.preventDefault();
    addNameDialog.close('confirm');
});

document.getElementById('addNameCancelButton').addEventListener('click', () => {
    addNameDialog.close('cancel');
});

addNameDialog.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    if (isViewNameTooLong(addNameInput.value)) {
        addNameInput.classList.add('validation-visible');  // Enable the red invalid-input styling if name is too long
        clearViewNameAndReportValidity(addNameInput, addNameValidity);  // Call the helper that clears the overlong name, refreshes validity, focuses the field, and displays its validation message
        return;
    }

    addNameDialog.close('cancel');
});

// Upload the current view to the database
addButton.addEventListener('click', async () => {
    const name = await showAddNamePrompt();
    if (!name) return;

    // Handle parameters and settings using FormData API
    const formData = new FormData();
    formData.append('name', name);
    formData.append('cr', centerX);
    formData.append('ci', centerY);
    formData.append('colorset', colorSet);
    formData.append('colorplot', colorPlot);
    formData.append('huefactor', hueFactor);
    formData.append('huestart', hueStart);
    formData.append('zoomfactor', zoomFactor);
    formData.append('maxiter', maxIter);

    try {
        // Match the binary layout used by the download path
        const combinedBuffer = packIterationData(iterationDataEscape, iterationDataSmooth);
        const dataBlob = new Blob([combinedBuffer], { type: 'application/octet-stream' });
        // Append the Blob to FormData with a filename (required by the browser's network layer)
        formData.append('iterationData', dataBlob, 'iterationData.bin');

        await fetchJSON('/upload_view', {
            method: 'POST',
            body: formData
        });
        const refresh = await loadSavedViews();
        if (refresh.loaded) {
            showToast('Current view saved successfully', 'success');
        } else {
            showToast('Current view saved, but list refresh failed', 'error');
        }
    } catch (error) {
        console.error('Error saving view:', error);
        showToast('Could not save\ncurrent view', 'error');
    }
});

// *** Database functionality - End ***


// *** Edit Modal functionality - Start ***

// Track changes for batch update
let editedViews = {};  // { id: newName }
let deletedViews = new Set();  // IDs to delete


// Open modal with all views
editButton.addEventListener('click', async () => {
    // Reset tracking
    editedViews = {};
    deletedViews = new Set();

    // Load metadata only; this table does not use saved pixel data
    const refresh = await loadSavedViews(false);
    if (!refresh.loaded) {
        showToast('Could not load views into the edit table', 'error');
        return;
    }

    // Populate table
    populateEditTable();

    // Show modal
    viewModal.showModal();
    viewModal.focus();  // Put focus directly on the dialog (modal table), not the first input field
});

// Populate the table, only the name field is editable
function populateEditTable() {
    const tbody = document.getElementById('viewsTableBody');
    tbody.replaceChildren();  // Clear the previous rows before rebuilding from the current savedViews data

    savedViews.forEach((view) => {
        // Skip deleted views
        if (deletedViews.has(view.id)) return;

        const row = document.createElement('tr');
        row.dataset.id = view.id;  // Keep the database ID on the row for inspection and future row-level operations

        // Calculate the preview dot position once; both coordinate columns use the same view center
        const [clampedPctX, clampedPctY] = calculateLocationDot(view.cr, view.ci);

        // Build the editable name cell using DOM APIs (= the browser's JS interface for creating and changing page elements, e.g., document.createElement(...))
        // Assigning the saved name through dataset and input.value treats it strictly as text instead of parsing it as HTML
        const nameCell = document.createElement('td');
        const nameTooltip = document.createElement('div');
        nameTooltip.className = 'tooltip name-tooltip';
        nameTooltip.dataset.title = view.name;
        const nameInput = document.createElement('input');
        nameInput.className = 'view-name-input';
        nameInput.type = 'text';
        nameInput.required = true;
        nameInput.value = view.name;
        nameInput.dataset.id = view.id;
        nameInput.dataset.original = view.name;

        // Apply shared name validation and invalid styling
        const nameInputValidity = watchViewNameInput(nameInput);
        nameInputValidity.refresh();
        nameInput.classList.toggle('validation-visible', !nameInput.validity.valid);
        nameInput.addEventListener('keydown', (e) => {
            if (e.key !== 'Escape' || !isViewNameTooLong(nameInput.value)) return;

            e.preventDefault();
            clearViewNameAndReportValidity(nameInput, nameInputValidity);
        });
        nameTooltip.append(nameInput);
        nameCell.append(nameTooltip);
        row.append(nameCell);

        // Reuse the same complex-coordinate label in the cr and ci hover tooltips
        const locationLabel = `c = ${view.cr.toPrecision(15)} + ${view.ci.toPrecision(15)}i`;

        // Build the two coordinate cells with their preview image and location dot; the class names and DOM hierarchy match the existing table CSS and hover behavior
        for (const [className, coordinate] of [
            ['cr-tooltip', view.cr],
            ['ci-tooltip', view.ci]
        ]) {
            const cell = document.createElement('td');
            const tooltip = document.createElement('div');
            tooltip.className = `tooltip ${className}`;
            tooltip.dataset.title = locationLabel;

            // Display the coordinate as text with the same precision as before
            const value = document.createElement('span');
            value.textContent = coordinate.toFixed(15);

            const overview = document.createElement('div');
            overview.className = 'hover-overview';
            const image = document.createElement('img');
            image.src = '/static/web-app-manifest-192x192.png';
            const dot = document.createElement('div');
            dot.className = 'location-dot';
            dot.style.left = `${clampedPctX}%`;
            dot.style.top = `${clampedPctY}%`;

            overview.append(image, dot);
            tooltip.append(value, overview);
            cell.append(tooltip);
            row.append(cell);
        }

        // Add the remaining read-only settings; use textContent so saved strings are not interpreted as markup
        for (const value of [
            view.colorset,
            view.colorplot,
            view.huefactor,
            view.huestart,
            formatter.format(view.zoomfactor),
            formatter.format(view.maxiter)
        ]) {
            const cell = document.createElement('td');
            cell.textContent = value;
            row.append(cell);
        }

        // Create the Delete/Undo control separately so its label and ID are kept out of HTML strings
        const actionsCell = document.createElement('td');
        const deleteBtn = document.createElement('button');
        deleteBtn.type = 'button';
        deleteBtn.className = 'delete-btn';
        deleteBtn.dataset.id = view.id;
        deleteBtn.textContent = 'Delete';
        actionsCell.append(deleteBtn);
        row.append(actionsCell);

        // Track name changes until Update
        nameInput.addEventListener('input', (e) => {
            const id = Number(e.target.dataset.id);
            const newName = e.target.value.trim();

            if (deletedViews.has(id) || !newName || newName === e.target.dataset.original) {
                delete editedViews[id];
            } else {
                editedViews[id] = newName;
            }
        });

        // Deletions are staged until Update; clicking Undo restores the row
        deleteBtn.addEventListener('click', (e) => {
            const id = Number(e.target.dataset.id);
            const markedForDeletion = deletedViews.has(id);

            if (markedForDeletion) {
                deletedViews.delete(id);
                row.classList.remove('pending-delete');
                nameInput.disabled = false;
                deleteBtn.textContent = 'Delete';
            } else {
                deletedViews.add(id);
                delete editedViews[id];
                row.classList.add('pending-delete');
                nameInput.disabled = true;
                deleteBtn.textContent = 'Undo';
            }

            deleteBtn.blur();
        });

        tbody.appendChild(row);
    });
}

// Display a custom confirmation dialog replacing browser-native confirmation prompts
function showConfirmation(message, positionTarget = document.querySelector('#viewModal .modal-content-large')) {
    const dialog = document.getElementById('confirmationDialog');
    document.getElementById('confirmationMessage').textContent = message;  // Put supplied text into the confirmation dialog
    dialog.returnValue = '';  // Clear the return value from any earlier use of the dialog

    return new Promise((resolve) => {  // Resolve after the user chooses Continue, Cancel, or Escape

        // Center the dialog over its caller's target, whether that is the saved-view table or the main page
        const positionOverTarget = () => {
            const bounds = positionTarget.getBoundingClientRect();
            dialog.style.left = `${bounds.left + bounds.width / 2}px`;  // Set horizontal
            dialog.style.top = `${bounds.top + bounds.height / 2}px`;  // and vertical center positions
        };

        // Keep it centered also if the page/viewport size changes
        positionOverTarget();  // Position the confirmation dialog immediately before displaying it
        window.addEventListener('resize', positionOverTarget);  // Reposition it if the browser window is resized while the confirmation is open

        const handleCancel = (e) => {  // Treat the dialog's native cancel event as the user choosing Cancel
            e.preventDefault();  // Prevent the default close so the return value is set explicitly
            dialog.close('cancel');  // Close the dialog and set its return value to "cancel"
        };
        dialog.addEventListener('cancel', handleCancel, { once: true });  // Remove the listener after its first invocation

        dialog.addEventListener('close', () => {  // Clean up and resolve after the dialog closes
            dialog.removeEventListener('cancel', handleCancel);  // Remove the listener if a button closed the dialog
            window.removeEventListener('resize', positionOverTarget);  // Remove the resize listener
            resolve(dialog.returnValue === 'confirm');  // Resolve true only for "confirm"; all other values resolve false
        }, { once: true });  // Remove the listener after its first invocation

        dialog.showModal();  // Display the confirmation dialog as modal
    });
}

document.getElementById('confirmationContinueButton').addEventListener('click', () => {
    document.getElementById('confirmationDialog').close('confirm');
});
document.getElementById('confirmationCancelButton').addEventListener('click', () => {
    document.getElementById('confirmationDialog').close('cancel');
});


// Update button - save all changes after double confirmation
document.getElementById('updateButton').addEventListener('click', async () => {
    const nameInputs = [...document.querySelectorAll('#viewsTableBody input[data-id]')];
    const invalidNameInput = nameInputs.find((input) => !input.disabled && !input.checkValidity());
    if (invalidNameInput) {
        // Keep invalid renames out of the confirmation and save flow, and show their browser message
        invalidNameInput.focus();
        invalidNameInput.reportValidity();
        return;
    }

    editedViews = {};  // Clear the pending rename map before rebuilding it from table inputs
    // Capture all current input values and get ID as number
    nameInputs.forEach((input) => {
        const id = Number(input.dataset.id);
        const newName = input.value.trim();  // .trim removes leading and trailing whitespace
        // Add name to the editedViews list only if the view isn’t marked for deletion, the name isn’t empty, and it differs from the original name; this catches edits even if the input hasn’t lost focus yet
        if (!deletedViews.has(id) && newName && newName !== input.dataset.original) {
            editedViews[id] = newName;
        }
    });

    const pendingRenameCount = Object.keys(editedViews).length;  // Count the pending name changes
    const pendingChanges = [];  // List of changes

    if (deletedViews.size > 0) {  // If there are any views marked for deletion
        const viewsLabel = deletedViews.size === 1 ? 'view' : 'views';
        pendingChanges.push(`${deletedViews.size} saved ${viewsLabel} will be deleted`);
    }
    if (pendingRenameCount > 0) {  // If there are any name changes
        const nameLabel = pendingRenameCount === 1 ? 'name' : 'names';
        pendingChanges.push(`${pendingRenameCount} view ${nameLabel} will be changed`);
    }
    // Awaiting 1st user choice before saving
    if (pendingChanges.length > 0 &&
        !await showConfirmation(`${pendingChanges.join(' and\n')}. \nContinue?`)) return;  // Return if the user cancels or presses Escape

    // Require a second confirmation only when saved views will be permanently deleted
    const deletionLabel = deletedViews.size === 1 ? 'saved view' : 'saved views';
    if (deletedViews.size > 0 &&
        !await showConfirmation(
            `Do you want to delete ${deletedViews.size} ${deletionLabel}? This cannot be undone.`
        )) return;

    try {
        const hasChanges = deletedViews.size > 0 || pendingRenameCount > 0;
        if (hasChanges) {
            // Send all staged operations together so the server can commit or roll back as a unit
            await fetchJSON('/update_views', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    deletions: [...deletedViews],
                    renames: Object.entries(editedViews).map(([id, name]) => ({
                        id: Number(id),
                        name
                    }))
                })
            });
        }

        // Refresh the dropdown after the server has committed the batch
        const refresh = await loadSavedViews();

        // Close modal
        viewModal.close();

        if (hasChanges && refresh.loaded) {
            showToast('Updates saved successfully', 'success');
        } else if (hasChanges) {
            showToast('Updates saved,\nbut list refresh failed', 'error');
        }

    } catch (error) {
        console.error('Error saving changes:', error);
        editedViews = {};
        deletedViews = new Set();
        viewModal.close();  // Discard staged changes and close before showing the toast in its usual location
        showToast('Could not save updates', 'error');
    }
});

// Cancel button - discard changes
document.getElementById('cancelButton').addEventListener('click', () => {
    // Reset tracking
    editedViews = {};
    deletedViews = new Set();

    // Close modal
    viewModal.close();
});

// Close button (X)
document.getElementById('closeViewModal').addEventListener('click', () => {
    viewModal.close();
});

// Close on outside click
viewModal.addEventListener('click', (e) => {
    if (e.target === viewModal) {
        viewModal.close();
    }
});

// Prevent Space from immediately activating Edit again after the dialog closes
viewModal.addEventListener('close', () => {
    requestAnimationFrame(() => {
        if (document.activeElement === editButton) {
            editButton.blur();
        }
    });
});

// *** Edit Modal functionality - End ***


// *** Hi-Res image saving functionality - Start ***

// Keep export state and buffers separate from the interactive canvas render
const exportWidth = 3000;  // Export resolution, independent of the interactive canvas
const exportHeight = 3000;
const exportWorkerCount = 2;
const exportRowsPerTask = 4;  // Small batches limit memory use and let interactive work take priority
const exportButtonLabel = document.getElementById('exportButtonLabel');
const exportButtonTooltip = document.getElementById('exportButtonTooltip');
const exportProgressLabel = document.getElementById('exportProgressLabel');
const defaultExportProgressLabel = exportProgressLabel.textContent;

// Read the initial text from the HTML so the default copy has only one source
const defaultExportButtonContent = {
    label: exportButtonLabel.textContent,
    tooltip: exportButtonTooltip.textContent
};

// Adjust the export button content and tooltip for the rendering and ready-to-save states
const exportButtonContent = {
    rendering: {
        label: 'Cancel',
        tooltip: 'Cancel the high-resolution image rendering'
    },
    ready: {
        label: 'Save',
        tooltip: 'Save the rendered view as a PNG image file'
    },
};

let exportState = 'idle';  // idle, rendering, ready to save, or saving
let exportJobId = 0;
let exportWorkerPool = null;
let exportCanvas = null;
let exportBlob = null;

// Keep the button label and its existing tooltip in sync across export states
function setExportButtonContent(state) {
    const content = state === 'idle' ? defaultExportButtonContent : exportButtonContent[state];
    exportButtonLabel.textContent = content.label;
    exportButtonTooltip.textContent = content.tooltip;
}

// Keep the progress text and blue fill in sync, restoring the default label when progress is cleared
function setExportProgress(progress, isRendering = false) {
    exportProgressLabel.style.setProperty('--export-progress', `${progress}%`);
    exportProgressLabel.textContent = isRendering
        ? `Rendering progress ${Math.round(progress)}%`
        : defaultExportProgressLabel;
}

exportButton.addEventListener('click', () => {
    if (exportState === 'rendering') {
        cancelExport();
    } else if (exportState === 'ready') {
        saveExport();
    } else if (exportState === 'idle') {
        startExport();
    }
});

async function startExport() {
    // Invalidate late worker responses from any export job that was canceled or replaced
    const currentJobId = ++exportJobId;
    // Keep the export consistent if the user changes the live view while it renders
    const snapshot = {
        width: exportWidth,
        height: exportHeight,
        minXMb,
        maxXMb,
        minYMb,
        maxYMb,
        cIntMax,
        minZoomFactor,
        minMaxIter,
        maxMaxIter,
        maxZoomFactor,
        centerX,
        centerY,
        zoomFactor,
        maxIter,
        colorSet,
        colorPlot,
        hueFactor,
        hueStart,
        saturation,
        lightness
    };

    exportState = 'rendering';
    exportButton.disabled = false;
    setExportButtonContent('rendering');
    setExportProgress(0, true);

    try {
        // Render off-screen so the live canvas and its iteration data remain available to the user
        exportCanvas = document.createElement('canvas');
        exportCanvas.width = snapshot.width;
        exportCanvas.height = snapshot.height;
        const exportContext = exportCanvas.getContext('2d');
        if (!exportContext) {
            throw new Error('Unable to create the export canvas context.');
        }

        const exportScaleFactor =
            (snapshot.maxXMb - snapshot.minXMb) / snapshot.width / snapshot.zoomFactor;
        // Two workers render export batches; the foreground render check pauses new batches when needed
        exportWorkerPool = new WorkerPool('/static/workers.js', exportWorkerCount);
        const writeColor = snapshot.colorSet === 'rainbow'
            ? (data, offset, hue) => writeRainbowColor(data, offset, hue, snapshot.saturation, snapshot.lightness)
            : (data, offset, hue) => writeCustomColor(data, offset, hue);

        const renderExportBatch = async (startRow) => {
            const batchHeight = Math.min(exportRowsPerTask, snapshot.height - startRow);
            // Reuse the interactive renderer's geometric check before assigning pixels to a worker
            const task = [];
            for (let y = startRow; y < startRow + batchHeight; y++) {
                const ci = snapshot.centerY - (y - snapshot.height / 2) * exportScaleFactor;
                const xs = [];
                for (let x = 0; x < snapshot.width; x++) {
                    const cr = snapshot.centerX + (x - snapshot.width / 2) * exportScaleFactor;
                    if (!isInsideMainBody(cr, ci)) {
                        xs.push(x);
                    }
                }
                if (xs.length > 0) {
                    task.push({ y, xs });
                }
            }

            const result = task.length > 0
                ? await exportWorkerPool.executeTask({
                    type: 'mandelbrot_rows',
                    task,
                    ...snapshot
                })
                : null;

            return { startRow, batchHeight, result };
        };

        const rowsPerWorkerGroup = exportRowsPerTask * exportWorkerCount;
        for (let startRow = 0; startRow < snapshot.height; startRow += rowsPerWorkerGroup) {
            if (currentJobId !== exportJobId) return;

            // Let interactive renders take priority; only the current pair of batches can still be running
            while (renderingInProgress) {
                await new Promise((resolve) => setTimeout(resolve, 50));
                if (currentJobId !== exportJobId) return;
            }

            const batchStarts = Array.from(
                { length: Math.min(exportWorkerCount, Math.ceil((snapshot.height - startRow) / exportRowsPerTask)) },
                (_, workerIndex) => startRow + workerIndex * exportRowsPerTask
            );
            const batches = await Promise.all(batchStarts.map(renderExportBatch));
            if (currentJobId !== exportJobId) return;

            for (const { startRow: batchStartRow, batchHeight, result } of batches) {
                // Store only this batch's RGBA pixels instead of allocating full-frame iteration arrays
                const batchImageData = exportContext.createImageData(snapshot.width, batchHeight);
                const pixelData = batchImageData.data;
                // New ImageData is transparent; make even black, uncomputed set pixels fully opaque
                for (let offset = 3; offset < pixelData.length; offset += 4) {
                    pixelData[offset] = 255;
                }

                if (result) {
                    // Use the same iteration values as the selected color-plot mode
                    const values = snapshot.colorPlot === 'bands' ? result.escapeIterations : result.smoothValues;
                    for (let i = 0; i < result.pixelIndices.length; i++) {
                        const value = values[i];
                        // Zero denotes an inside-the-set pixel, which remains black in the export
                        if (value === 0) continue;

                        // Worker indices address the full image; convert each to this batch's RGBA buffer
                        const offset = (result.pixelIndices[i] - batchStartRow * snapshot.width) * 4;
                        // Wrap the calculated hue into the palette's [0, 360) range
                        const hue = ((value * snapshot.hueFactor + snapshot.hueStart) % 360 + 360) % 360;
                        writeColor(pixelData, offset, hue);
                    }
                }

                exportContext.putImageData(batchImageData, 0, batchStartRow);
            }

            // Progress reflects all rows completed by this group of up to two workers
            const completedRows = Math.min(startRow + batchStarts.length * exportRowsPerTask, snapshot.height);
            const progress = (completedRows / snapshot.height) * 100;
            setExportProgress(progress, true);
            // Yield between batches so the browser can process user input and new interactive renders
            await new Promise((resolve) => setTimeout(resolve, 0));
        }

        // Encode the completed off-screen canvas once all row batches have been drawn
        const blob = await new Promise((resolve) => exportCanvas.toBlob(resolve, 'image/png'));
        if (currentJobId !== exportJobId) return;
        if (!blob) {
            throw new Error('The browser could not encode the export as a PNG.');
        }

        exportBlob = blob;
        releaseExportResources();
        exportState = 'ready';
        exportButton.disabled = false;
        setExportButtonContent('ready');
    } catch (error) {
        if (currentJobId !== exportJobId) return;

        releaseExportResources();
        exportBlob = null;
        exportState = 'idle';
        exportButton.disabled = false;
        setExportButtonContent('idle');
        setExportProgress(0);
        console.error('Error rendering high-resolution image:', error);
        showToast('Failed to render high-resolution image', 'error');
    }
}

function cancelExport() {
    // Change the job ID before terminating workers so their rejected promises are treated as canceled work
    ++exportJobId;
    releaseExportResources();
    exportBlob = null;
    exportState = 'idle';
    exportButton.disabled = false;
    setExportButtonContent('idle');
    setExportProgress(0);
}

// Release worker and canvas memory on cancellation, failure, or successful rendering
function releaseExportResources() {
    if (exportWorkerPool) {
        exportWorkerPool.terminate();
        exportWorkerPool = null;
    }
    if (exportCanvas) {
        exportCanvas.width = 0;
        exportCanvas.height = 0;
        exportCanvas = null;
    }
}

async function saveExport() {
    if (!exportBlob) return;

    exportState = 'saving';
    exportButton.disabled = true;
    // The disabled button cannot show a tooltip while the native save dialog is open
    exportButtonLabel.textContent = 'Saving';
    setExportProgress(100, true);
    let imageStatusMessage = 'High-resolution image download started';

    try {
        if (typeof window.showSaveFilePicker === 'function') {
            // The native picker requires this separate, fresh user click after rendering completes
            const fileHandle = await window.showSaveFilePicker({
                suggestedName: 'mandelbrot.png',
                types: [{
                    description: 'PNG image',
                    accept: { 'image/png': ['.png'] }
                }]
            });
            const writable = await fileHandle.createWritable();
            await writable.write(exportBlob);
            await writable.close();
            imageStatusMessage = 'High-resolution image saved successfully';
        } else {
            // Browsers without the File System Access API use their standard download behavior
            const downloadUrl = URL.createObjectURL(exportBlob);
            const downloadLink = document.createElement('a');
            downloadLink.href = downloadUrl;
            downloadLink.download = 'mandelbrot.png';
            document.body.appendChild(downloadLink);
            downloadLink.click();
            downloadLink.remove();
            window.setTimeout(() => URL.revokeObjectURL(downloadUrl), 1000);
        }

        exportBlob = null;
        exportState = 'idle';
        exportButton.disabled = false;
        setExportButtonContent('idle');
        setExportProgress(0);
        showToast(imageStatusMessage, 'success');
    } catch (error) {
        exportState = 'ready';
        exportButton.disabled = false;
        setExportButtonContent('ready');
        setExportProgress(100, true);
        if (error?.name === 'AbortError') {
            // Let the user keep the completed image or discard it after closing the native picker
            const keepImage = await showConfirmation(
                'Save cancelled. Continue to keep the\nrendered image? Cancel discards it.',
                document.querySelector('.page-container')
            );
            if (!keepImage) cancelExport();
            return;
        }

        console.error('Error saving high-resolution image:', error);
        showToast('Failed to save high-resolution image', 'error');
    }
}

// *** Hi-Res image saving functionality - End ***

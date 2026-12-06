/**
 * C code for Mandelbrot iteration and cycle check
 *
 * Compiled to WebAssembly using Emscripten (needs to be installed on the system)
 * AI assistance was used for implementation

 * Compiler command
   - run from static/; quote the -s values so zsh does not expand the [ ] brackets
   - add -msimd128 along with -O3 and use -o mandelbrot_SIMD.js for the SIMD build
 
   emcc mandelbrot.c -O3 \
      -s "EXPORTED_FUNCTIONS=['_compute_task','_get_cycle_counter','_get_bf_counter','_malloc','_free']" \
      -s "EXPORTED_RUNTIME_METHODS=['cwrap','HEAP32','HEAPF64']" \
      -s ALLOW_MEMORY_GROWTH=1 \
      -s MODULARIZE=1 \
      -s EXPORT_ES6=1 \
      -o mandelbrot_engine.js
**/


#include <emscripten.h>
#include <math.h>
#include <stdint.h>

// Error return codes for compute_task
enum {
    COMPUTE_OK = 0,
    COMPUTE_INVALID_ARGUMENT = 1,
    COMPUTE_INVALID_COORDINATE = 2
};

// Global counters for statistics
int cycle_counter = 0;
int bf_counter = 0;

// Application binary interface (ABI): Number, names, order and types of arguments MUST match the workers.js list exactly!
EMSCRIPTEN_KEEPALIVE
int compute_task(
    int num_pixels,
    int* x_array,
    int* y_array,
    int* out_escape_iter,   // Dynamic output buffer for Ints
    double* out_smooth_n,   // Dynamic output buffer for Doubles
    int x_count,
    int y_count,
    int escape_count,
    int smooth_count,
    int width,
    int height,
    double center_x,
    double center_y,
    double zoom_factor,
    double min_zoom_factor,
    double max_zoom_factor,
    int max_iter,
    double escape_threshold_squared,
    int period_max_initial,
    int period_max_limit,
    double min_x_mb,
    double max_x_mb,
    double min_y_mb,
    double max_y_mb,
    int min_max_iter
) {
    // Validate input parameters
    if (num_pixels < 0 ||
        width <= 0 ||
        height <= 0 ||
        (int64_t)num_pixels > (int64_t)width * height ||
        x_count != num_pixels ||
        y_count != num_pixels ||
        escape_count != num_pixels ||
        smooth_count != num_pixels ||
        !isfinite(min_x_mb) || !isfinite(max_x_mb) ||
        min_x_mb >= max_x_mb ||
        !isfinite(min_y_mb) || !isfinite(max_y_mb) ||
        min_y_mb >= max_y_mb ||
        !isfinite(center_x) || center_x < min_x_mb || center_x > max_x_mb ||
        !isfinite(center_y) || center_y < min_y_mb || center_y > max_y_mb ||
        !isfinite(min_zoom_factor) || min_zoom_factor <= 0 ||
        !isfinite(max_zoom_factor) || max_zoom_factor < min_zoom_factor ||
        !isfinite(zoom_factor) || zoom_factor < min_zoom_factor ||
        zoom_factor > max_zoom_factor ||
        min_max_iter < 1 || max_iter < min_max_iter ||
        !isfinite(escape_threshold_squared) || escape_threshold_squared < 4 ||
        period_max_initial <= 0 ||
        period_max_limit < period_max_initial) {
        return COMPUTE_INVALID_ARGUMENT;
    }

    if (num_pixels > 0 &&
        (!x_array || !y_array || !out_escape_iter || !out_smooth_n)) {
        return COMPUTE_INVALID_ARGUMENT;
    }

    // Validate all coordinates before writing results
    for (int i = 0; i < num_pixels; i++) {
        if (x_array[i] < 0 || x_array[i] >= width ||
            y_array[i] < 0 || y_array[i] >= height) {
            return COMPUTE_INVALID_COORDINATE;
        }
    }

    // Reset global counters for the current execution block
    cycle_counter = 0;
    bf_counter = 0;
    double complex_factor = (max_x_mb - min_x_mb) / width / zoom_factor;
    if (!isfinite(complex_factor) || complex_factor <= 0) {
        return COMPUTE_INVALID_ARGUMENT;
    }

    // Squared distance below which an orbit point counts as a repeat of the saved one; capped at 10% of the pixel pitch
    double cycle_tolerance = 0.1 * complex_factor;
    double cycle_tolerance_squared = fmin(1e-30, cycle_tolerance * cycle_tolerance);

    // Start the main loop over all pixels
    for (int i = 0; i < num_pixels; i++) {
        int x = x_array[i];
        int y = y_array[i];

        // Matching the JavaScript screenToComplex function
        double cr = center_x + (x - width / 2.0) * complex_factor;
        double ci = center_y - (y - height / 2.0) * complex_factor;

        double zr = 0.0;  // Z in Mandelbrot equation
        double zi = 0.0;
        double zr_old = 0.0;  // For cycle check
        double zi_old = 0.0;
        int period = 0;
        int period_max = period_max_initial;
        int escaped = 0;
        int cycle = 0;
        int escape_iter = 0;
        double smooth_n = 0.0;

        // Mandelbrot iteration loop for the current pixel
        for (int n = 0; n < max_iter; n++) {

            // Calculate Mandelbrot equation: Z = Z^2 + C
            double zr2 = zr * zr;  // Square first to reduce number of multiplications
            double zi2 = zi * zi;
            double dist2 = zr2 + zi2;  // Distance from origin squared

            // Escape time threshold check
            if (dist2 > escape_threshold_squared) {
                escape_iter = n;
                smooth_n = (double)n + 1.0 - log(log(sqrt(dist2))) / log(2.0);
                escaped = 1;
                break;  // Stop the iteration loop and continue with the next line after the loop
            }

            zi = 2.0 * zr * zi + ci;  // Next step in iteration
            zr = zr2 - zi2 + cr;

            // Cycle check
            double delta_zr = zr - zr_old;
            double delta_zi = zi - zi_old;

            if (delta_zr * delta_zr + delta_zi * delta_zi < cycle_tolerance_squared) {
                escape_iter = 0;
                smooth_n = 0.0;
                cycle_counter++;
                cycle = 1;
                break;  // Stop the iteration loop and continue with the next line after the loop
            }

            period++;
            if (period == period_max) {
                zr_old = zr;
                zi_old = zi;
                period = 0;
                // Double period_max without letting it exceed period_max_limit
                if (period_max < period_max_limit) {
                    if (period_max > period_max_limit / 2) {
                        period_max = period_max_limit;
                    } else {
                        period_max *= 2;
                    }
                }
            }
        }  // End of iteration loop

        if (!escaped && !cycle) {  // Hit max iterations without escaping or cycling
            bf_counter++;
        }

        // Assign results directly to the memory addresses passed by JavaScript
        out_escape_iter[i] = escape_iter;
        out_smooth_n[i] = smooth_n;
    }  // End of pixel loop

    return COMPUTE_OK;
}

EMSCRIPTEN_KEEPALIVE int get_cycle_counter(void) { return cycle_counter; }
EMSCRIPTEN_KEEPALIVE int get_bf_counter(void) { return bf_counter; }

# zfscalculator.online

A static page for planning ZFS pools. Enter the drives and layout, and it estimates usable space, speed, failure tolerance and resilver time.

There is no build step and there are no dependencies. Open `index.html` in a browser, or upload `index.html`, `style.css`, `calc.js` and `app.js` to any static host.

- `calc.js`: the maths, with no DOM access. Drive presets are in `MEDIA` at the top.
- `app.js`: form, results and shareable links. The plan is stored in the URL fragment.
- `tests/calc.test.js`: checks for the maths.

## Tests

With Node:

    node tests/calc.test.js

On macOS without Node:

    /System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc tests/calc.test.js

## Accuracy

Space follows the OpenZFS allocation code (RAIDZ parity and padding, and the slop reserve). It leaves out compression, metadata and metaslab rounding. Speed and risk are planning estimates built on typical drive figures. The page explains the assumptions, and visitors can replace the drive figures. dRAID, special vdevs, SLOG and L2ARC are not modelled.

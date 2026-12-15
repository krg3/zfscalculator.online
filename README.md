# zfscalculator.online

A static page for planning ZFS pools. Enter the drives and layout, and it estimates usable space, speed, failure tolerance and resilver time.

There is no build step and there are no dependencies. Open `index.html` in a browser, or upload `index.html`, `style.css`, `calc.js`, `drives.js` and `app.js` to any static host.

- `calc.js`: the maths, with no DOM access. Drive presets are in `MEDIA` at the top.
- `drives.js`: writes the read-only script that finds drives on a server, and reads back its output.
- `app.js`: form, results and shareable links. The plan is stored in the URL fragment.
- `tests/calc.test.js`: checks for the maths.
- `tests/drives.test.js`: checks for the drive script's text and for reading its output.
- `tests/script.test.sh`: runs the drive script against made-up hardware.

## Tests

With Node:

    node tests/calc.test.js
    node tests/drives.test.js

On macOS without Node:

    /System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc tests/calc.test.js

The script test uses `node` or macOS `jsc`:

    sh tests/script.test.sh

## Accuracy

Space follows the OpenZFS allocation code (RAIDZ parity and padding, and the slop reserve). It leaves out compression, metadata and metaslab rounding. Speed and risk are planning estimates built on typical drive figures. The page explains the assumptions, and visitors can replace the drive figures. dRAID, special vdevs, SLOG and L2ARC are not modelled.

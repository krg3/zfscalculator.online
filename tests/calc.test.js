// Run with `node tests/calc.test.js`, or with macOS's built-in jsc (see README).
if (typeof require === 'function') require('../calc.js'); else load('calc.js');
const Z = globalThis.ZfsCalc;
const out = typeof console === 'object' ? (s) => console.log(s) : print;
let failed = 0;
function check(name, actual, expected, rel = 1e-9) {
  const ok = typeof expected === 'number'
    ? Math.abs(actual - expected) <= Math.max(Math.abs(expected) * rel, 1e-12)
    : actual === expected;
  if (!ok) failed++;
  out(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `: got ${actual}, expected ${expected}`}`);
}
const drive = { readIops: 80, writeIops: 80, readMBps: 200, writeMBps: 200, afr: 1.4 };
const base = { disks: 12, spares: 0, vdevs: 2, layout: 'raidz2', sizeTB: 16, recordsize: 131072, ashift: 12, replaceHours: 24, drive };
const plan = (o) => Z.plan({ ...base, ...o });

// Allocation, worked by hand from the OpenZFS formula.
check('raidz2 6-wide 128K: 32 data + 16 parity', Z.allocatedSize('raidz2', 6, 131072, 12) / 4096, 48);
check('raidz1 5-wide 128K: 32 + 8', Z.allocatedSize('raidz1', 5, 131072, 12) / 4096, 40);
check('raidz2 8-wide 128K: 32 + 12, padded to 45', Z.allocatedSize('raidz2', 8, 131072, 12) / 4096, 45);
check('raidz1 4K block takes 2 sectors', Z.allocatedSize('raidz1', 8, 4096, 12) / 4096, 2);
check('raidz2 4K block takes 3 sectors', Z.allocatedSize('raidz2', 8, 4096, 12) / 4096, 3);
check('3-way mirror', Z.allocatedSize('mirror', 3, 131072, 12), 393216);
check('4K block on 8K sectors', Z.allocatedSize('stripe', 1, 4096, 13), 8192);

// Reserve.
check('reserve is 1/32 on small pools', Z.slopSpace(2 * Z.TIB), 64 * Z.GIB);
check('reserve stops at 128 GiB', Z.slopSpace(100 * Z.TIB), 128 * Z.GIB);

// Capacity.
let p = plan({});
check('width', p.width, 6);
check('raidz2 2x6 usable', p.capacity.usable, 192e12 * (2 / 3) * (1 - 128 * Z.GIB / (192e12 * 341 / 512)));
check('parts add up to raw', p.capacity.usable + p.capacity.redundancy + p.capacity.overhead, 192e12);
check('mirror usable', plan({ layout: 'mirror', vdevs: 6 }).capacity.usable, 96e12 - 128 * Z.GIB);

// Performance rules.
const m = plan({ layout: 'mirror', vdevs: 6 }).performance.factors;
check('mirror reads from all drives', m.readIops, 12);
check('mirror writes once per vdev', m.writeIops, 6);
check('raidz random reads once per vdev', p.performance.factors.readIops, 2);
check('raidz sequential uses data drives', p.performance.readMBps, 1600);
check('stripe writes to every drive in wide vdevs', plan({ layout: 'stripe', vdevs: 1 }).performance.factors.writeIops, 12);
check('4K on mirror gives rated IOPS', plan({ layout: 'mirror', vdevs: 6, recordsize: 4096 }).performance.readIops, 960);

// Resiliency.
const s = Z.survival(2, 6, 1, 8);
check('mirror pairs survive 1', s[1], 1);
check('mirror pairs survive 2 of 12', s[2], 10 / 11);
check('mirror pairs never survive 7', s[7], 0);
check('raidz2 2x6 survives 3', Z.survival(6, 2, 2, 8)[3], 1 - 40 / 220);
check('stripe annual loss is any drive failing', plan({ layout: 'stripe', vdevs: 12 }).resiliency.annualLoss, 1 - 0.986 ** 12);
check('more parity, less risk', plan({ layout: 'raidz3' }).resiliency.annualLoss < p.resiliency.annualLoss, true);
check('a spare lowers risk for the same vdevs', plan({ disks: 13, spares: 1 }).resiliency.annualLoss < p.resiliency.annualLoss, true);

// Layout handling.
check('explicit width is used', plan({ disks: 24, vdevs: 3, width: 7 }).unused, 3);
check('width over the total is an error', !!plan({ vdevs: 2, width: 7 }).error, true);
check('width below the minimum is an error', !!plan({ vdevs: 1, width: 2 }).error, true);
check('blank width is an error', !!plan({ width: NaN }).error, true);
check('alternatives ignore the current width', Z.alternatives({ ...base, width: 6 }).length, Z.alternatives(base).length);
check('leftover drives', plan({ disks: 13 }).unused, 1);
check('too many vdevs is an error', !!plan({ vdevs: 12 }).error, true);
check('fractional drives is an error', !!plan({ disks: 2.5 }).error, true);
check('blank input is an error', !!plan({ disks: NaN }).error, true);
check('mirror suggestion pairs drives', Z.suggestVdevs('mirror', 12), 6);
check('500 drives suggests no leftovers', plan({ disks: 500, vdevs: Z.suggestVdevs('raidz2', 500) }).unused, 0);
let bad = 0;
for (let d = 1; d <= 500; d++) {
  for (const layout of Object.keys(Z.LAYOUTS)) {
    const vdevs = Z.suggestVdevs(layout, d);
    const r = plan({ disks: d, layout, vdevs });
    if (!r.error && !Object.values({ ...r.capacity, l: r.resiliency.annualLoss, ...r.performance.factors }).every((n) => Number.isFinite(n) && n >= 0)) bad++;
  }
  for (const a of Z.alternatives({ ...base, disks: d })) if (!(a.capacity.usable > 0)) bad++;
}
check('every drive count from 1 to 500 gives finite results', bad, 0);
check('command', Z.command(plan({ disks: 5, spares: 1, layout: 'mirror' }), (n) => `d${n}`),
  'zpool create -o ashift=12 -O recordsize=128K tank \\\n  mirror d1 d2 \\\n  mirror d3 d4 \\\n  spare d5');

out(failed ? `${failed} FAILED` : 'All passed');
if (failed) { if (typeof process === 'object') process.exitCode = 1; else quit(1); }

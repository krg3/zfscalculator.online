/*
 * ZFS pool maths. No DOM access, so it can be tested on its own.
 * Space accounting follows OpenZFS: vdev_raidz_psize_to_asize(),
 * vdev_set_deflate_ratio() and spa_get_slop_space().
 * Performance and risk figures are planning estimates.
 */
(function (root) {
  'use strict';

  const KIB = 1024, MIB = KIB ** 2, GIB = KIB ** 3, TIB = KIB ** 4;
  const HOURS_PER_YEAR = 8760;
  const MAX_DISKS = 500;

  const INTERFACES = {
    sata6: { label: 'SATA 6Gb/s' },
    sas6: { label: 'SAS 6Gb/s' },
    sas12: { label: 'SAS 12Gb/s' },
    sas24: { label: 'SAS 24Gb/s' },
    nvme3: { label: 'NVMe PCIe 3.0 x4' },
    nvme4: { label: 'NVMe PCIe 4.0 x4' },
    nvme5: { label: 'NVMe PCIe 5.0 x4' },
  };

  // [read IOPS, write IOPS, read MB/s, write MB/s]: sustained, per drive.
  const same = (keys, spec) => Object.fromEntries(keys.map((k) => [k, spec]));
  const MEDIA = {
    hdd5400: { label: 'HDD 5,400 rpm', hdd: true, afr: 1.4, specs: same(['sata6'], [60, 60, 150, 150]) },
    hdd7200: { label: 'HDD 7,200 rpm', hdd: true, afr: 1.4, specs: same(['sata6', 'sas6', 'sas12'], [80, 80, 200, 200]) },
    hdd10k: { label: 'HDD 10,000 rpm', hdd: true, afr: 1.4, specs: same(['sas6', 'sas12'], [140, 140, 200, 200]) },
    hdd15k: { label: 'HDD 15,000 rpm', hdd: true, afr: 1.4, specs: same(['sas6', 'sas12'], [190, 190, 250, 250]) },
    ssdEnt: {
      label: 'SSD, enterprise', hdd: false, afr: 1.0, specs: {
        sata6: [90000, 30000, 540, 500],
        sas6: [90000, 40000, 540, 500],
        sas12: [200000, 80000, 1050, 1000],
        sas24: [400000, 150000, 2100, 2000],
        nvme3: [600000, 100000, 3200, 2000],
        nvme4: [1000000, 200000, 6800, 4000],
        nvme5: [2000000, 400000, 13500, 8000],
      },
    },
    ssdCon: {
      label: 'SSD, consumer', hdd: false, afr: 1.0, specs: {
        sata6: [80000, 10000, 540, 350],
        nvme3: [300000, 25000, 3200, 800],
        nvme4: [600000, 40000, 6500, 1500],
        nvme5: [1000000, 60000, 12000, 2500],
      },
    },
  };

  const LAYOUTS = {
    stripe: { label: 'Stripe (no redundancy)', short: 'stripe', parity: 0 },
    mirror: { label: 'Mirror', short: 'mirror' },
    raidz1: { label: 'RAIDZ1 (single parity)', short: 'RAIDZ1', parity: 1 },
    raidz2: { label: 'RAIDZ2 (double parity)', short: 'RAIDZ2', parity: 2 },
    raidz3: { label: 'RAIDZ3 (triple parity)', short: 'RAIDZ3', parity: 3 },
  };

  const isRaidz = (layout) => layout.startsWith('raidz');

  /** Drives a vdev can lose and keep its data. */
  const tolerance = (layout, width) => (layout === 'mirror' ? width - 1 : LAYOUTS[layout].parity);

  /** Bytes allocated on disk to store one block of psize bytes. */
  function allocatedSize(layout, width, psize, ashift) {
    const sector = 2 ** ashift;
    let sectors = Math.ceil(psize / sector);
    if (layout === 'mirror') return sectors * width * sector;
    if (layout === 'stripe') return sectors * sector;
    const p = LAYOUTS[layout].parity;
    sectors += p * Math.ceil(sectors / (width - p));
    return Math.ceil(sectors / (p + 1)) * (p + 1) * sector;
  }

  /** Reserve ZFS holds back from users, given deflated pool space. */
  function slopSpace(dspace) {
    return Math.max(Math.min(dspace / 32, 128 * GIB), Math.min(dspace / 2, 128 * MIB));
  }

  function capacity({ layout, width, vdevs, sizeTB, recordsize, ashift }) {
    const driveBytes = sizeTB * 1e12;
    const raw = driveBytes * width * vdevs;
    // ZFS always reports free space as if every block were 128K.
    const alloc128 = allocatedSize(layout, width, 128 * KIB, ashift);
    const deflate = layout === 'mirror'
      ? 1 / width
      : Math.floor((128 * KIB) / (alloc128 / 512)) / 512;
    const dspace = raw * deflate;
    const slop = slopSpace(dspace);
    const slopShare = slop / dspace;
    const efficiency = recordsize / allocatedSize(layout, width, recordsize, ashift);
    const usable = raw * efficiency * (1 - slopShare);
    const ideal = layout === 'mirror' ? 1 / width : (width - LAYOUTS[layout].parity) / width;
    const redundancy = raw * (1 - ideal);
    return {
      raw, usable, redundancy,
      overhead: Math.max(0, raw - redundancy - usable), // padding + reserve
      reported: dspace - slop,
      comfortable: usable * 0.8,
      efficiency, ideal,
    };
  }

  function performance({ layout, width, vdevs, recordsize, ashift, drive }) {
    const sector = 2 ** ashift;
    const p = tolerance(layout, width);
    const dataDisks = isRaidz(layout) ? width - p : 1;
    const ioBytes = Math.ceil(Math.ceil(recordsize / sector) / dataDisks) * sector;
    // Seek/command time plus time to move the data.
    const driveIops = (iops, mbps) => 1 / (1 / iops + Math.max(0, ioBytes - 4096) / (mbps * 1e6));
    const r = driveIops(drive.readIops, drive.readMBps);
    const w = driveIops(drive.writeIops, drive.writeMBps);
    const seqData = layout === 'stripe' ? width : layout === 'mirror' ? 1 : width - p;
    const readers = isRaidz(layout) ? 1 : width;
    const writers = layout === 'stripe' ? width : 1;
    return {
      readIops: r * readers * vdevs,
      writeIops: w * writers * vdevs,
      readMBps: drive.readMBps * vdevs * (isRaidz(layout) ? seqData : width),
      writeMBps: drive.writeMBps * vdevs * seqData,
      factors: {
        readIops: readers * vdevs, writeIops: writers * vdevs,
        readMBps: vdevs * (isRaidz(layout) ? seqData : width), writeMBps: vdevs * seqData,
      },
    };
  }

  function choose(n, k) {
    if (k < 0 || k > n) return 0;
    let out = 1;
    for (let i = 1; i <= k; i++) out = (out * (n - k + i)) / i;
    return out;
  }

  /** Chance the pool survives k simultaneous failures at random, for k = 0..kMax. */
  function survival(width, vdevs, tol, kMax) {
    let ways = [1];
    for (let v = 0; v < vdevs; v++) {
      const next = new Array(Math.min(ways.length - 1 + tol, kMax) + 1).fill(0);
      ways.forEach((c, i) => {
        for (let j = 0; j <= tol && i + j <= kMax; j++) next[i + j] += c * choose(width, j);
      });
      ways = next;
    }
    const out = [];
    for (let k = 0; k <= Math.min(kMax, width * vdevs); k++) {
      out.push((ways[k] || 0) / choose(width * vdevs, k));
    }
    return out;
  }

  function resiliency({ layout, width, vdevs, sizeTB, spares, drive, replaceHours }) {
    const tol = tolerance(layout, width);
    // Assumes a pool 80% full; a busy pool is taken to resilver at a quarter speed.
    const rate = Math.min(drive.writeMBps, 1000) * 1e6;
    const resilverBest = (sizeTB * 1e12 * 0.8) / rate / 3600;
    const resilverBusy = resilverBest * 4;
    const exposure = resilverBusy + (spares > 0 ? 0 : replaceHours);
    // Standard Markov estimate with independent failures and one repair at a time.
    const lambda = -Math.log(1 - drive.afr / 100) / HOURS_PER_YEAR;
    let rateOfLoss = width * lambda;
    for (let i = 1; i <= tol; i++) rateOfLoss *= Math.min(1, (width - i) * lambda * exposure);
    const annualLoss = -Math.expm1(-rateOfLoss * vdevs * HOURS_PER_YEAR);
    return {
      tolerance: tol,
      bestCase: tol * vdevs,
      resilverBest, resilverBusy, exposure, annualLoss,
      drivesLostPerYear: ((width * vdevs + spares) * drive.afr) / 100,
      survival: survival(width, vdevs, tol, 8),
    };
  }

  function minWidth(layout) {
    return layout === 'stripe' ? 1 : layout === 'mirror' ? 2 : LAYOUTS[layout].parity + 1;
  }

  function validate(c) {
    const whole = (n) => Number.isInteger(n);
    if (!whole(c.disks) || c.disks < 1 || c.disks > MAX_DISKS) return `Enter a number of drives from 1 to ${MAX_DISKS}.`;
    if (!whole(c.spares) || c.spares < 0) return 'Hot spares must be 0 or more.';
    if (c.spares >= c.disks) return 'Every drive is set aside as a spare. Lower the spares or add drives.';
    if (!whole(c.vdevs) || c.vdevs < 1) return 'Enter at least 1 vdev.';
    if (!(c.sizeTB > 0 && c.sizeTB <= 1000)) return 'Enter a drive size between 0 and 1,000 TB.';
    const d = c.drive;
    if (![d.readIops, d.writeIops, d.readMBps, d.writeMBps].every((n) => n > 0 && Number.isFinite(n))) return 'Drive speeds must be greater than 0.';
    if (!(d.afr > 0 && d.afr < 100)) return 'Annual failure rate must be between 0 and 100%.';
    if (!(c.replaceHours >= 0 && Number.isFinite(c.replaceHours))) return 'Replacement time must be 0 hours or more.';
    const data = c.disks - c.spares;
    const min = minWidth(c.layout);
    const width = c.width ?? Math.floor(data / c.vdevs);
    if (!whole(width)) return 'Enter the number of drives in each vdev.';
    if (width < min) {
      const name = LAYOUTS[c.layout].short;
      const most = Math.floor(data / min);
      return most < 1
        ? `A ${name} vdev needs at least ${min} drives, and you have ${data} after spares.`
        : `A ${name} vdev needs at least ${min} ${min === 1 ? 'drive' : 'drives'}. With ${data} after spares, you can have ${most === 1 ? '1 vdev' : `up to ${most} vdevs`}.`;
    }
    if (width * c.vdevs > data) {
      return `${c.vdevs} ${c.vdevs === 1 ? 'vdev' : 'vdevs'} of ${width} drives ${c.vdevs === 1 ? 'needs' : 'need'} ${width * c.vdevs} drives, and you have ${data} after spares.`;
    }
    return null;
  }

  function plan(config) {
    const error = validate(config);
    if (error) return { error };
    const data = config.disks - config.spares;
    const c = { ...config, width: config.width ?? Math.floor(data / config.vdevs) };
    return {
      config: c,
      width: c.width,
      unused: data - c.width * c.vdevs,
      capacity: capacity(c),
      performance: performance(c),
      resiliency: resiliency(c),
    };
  }

  /** vdev counts worth considering: sensible widths, fewest leftover drives. */
  function candidateVdevs(layout, data) {
    if (layout === 'stripe') return data >= 1 ? [data] : [];
    if (layout === 'mirror') {
      return [2, 3].filter((w) => data >= w).map((w) => Math.floor(data / w));
    }
    const p = LAYOUTS[layout].parity;
    const found = new Map();
    for (let v = 1; v <= data; v++) {
      const width = Math.floor(data / v);
      if (width < p + 2) break;
      // Later counts of the same width leave fewer drives over, so they win.
      if (width <= 12) found.set(width, { v, left: data - width * v });
    }
    const all = [...found.values()];
    const least = Math.min(...all.map((x) => x.left));
    let best = all.filter((x) => x.left === least).map((x) => x.v);
    // Awkward drive counts: accept up to 10% left over to offer a real choice.
    if (best.length < 3) best = all.filter((x) => x.left <= Math.max(least, data * 0.1)).map((x) => x.v);
    if (best.length <= 3) return best;
    return [best[0], best[Math.floor((best.length - 1) / 2)], best[best.length - 1]];
  }

  /** A sensible vdev count to start from when the layout changes. */
  function suggestVdevs(layout, data) {
    const options = candidateVdevs(layout, data);
    if (!options.length) return 1;
    if (!isRaidz(layout)) return options[0];
    const target = LAYOUTS[layout].parity * 2 + 3;
    const gap = (v) => Math.abs(Math.floor(data / v) - target);
    return options.reduce((a, b) => (gap(b) < gap(a) ? b : a));
  }

  function alternatives(config) {
    const data = config.disks - config.spares;
    return ['mirror', 'raidz1', 'raidz2', 'raidz3'].flatMap((layout) =>
      candidateVdevs(layout, data).map((vdevs) => plan({ ...config, layout, vdevs, width: undefined })))
      .filter((p) => !p.error);
  }

  function command(p, names) {
    const { layout, vdevs, recordsize, ashift, spares } = p.config;
    const rs = recordsize >= MIB ? `${recordsize / MIB}M` : `${recordsize / KIB}K`;
    const lines = [`zpool create -o ashift=${ashift} -O recordsize=${rs} tank`];
    let n = 1;
    const take = (count) => Array.from({ length: count }, () => names(n++)).join(' ');
    for (let v = 0; v < vdevs; v++) lines.push(`${layout === 'stripe' ? '' : `${layout} `}${take(p.width)}`);
    if (spares) lines.push(`spare ${take(spares)}`);
    return lines.join(' \\\n  ');
  }

  root.ZfsCalc = {
    KIB, MIB, GIB, TIB, INTERFACES, MEDIA, LAYOUTS, isRaidz, tolerance, allocatedSize,
    slopSpace, survival, plan, suggestVdevs, alternatives, command,
  };
})(globalThis);

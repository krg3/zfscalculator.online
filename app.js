(function () {
  'use strict';
  const Z = globalThis.ZfsCalc;
  const D = globalThis.ZfsDrives;
  const $ = (id) => document.getElementById(id);
  const form = $('form');
  const f = form.elements;
  const SPEC = ['readIops', 'writeIops', 'readMBps', 'writeMBps', 'afr'];
  const DEFAULTS = {
    disks: 12, sizeTB: 16, media: 'hdd7200', iface: 'sata6', layout: 'raidz2', vdevs: 2, width: 6,
    spares: 0, recordsize: 131072, ashift: 12, replaceHours: 24,
  };

  let failed = new Set();
  let current = null;
  let drives = []; // from the pasted script output; .use starts off for drives that hold data
  let pasteError = '';
  let shape = '';

  // ---------- helpers ----------
  function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) if (v != null) node.setAttribute(k, v);
    node.append(...children);
    return node;
  }
  const fill = (id, ...children) => $(id).replaceChildren(...children);
  const number = (n, digits = 0) => n.toLocaleString('en-US', { maximumFractionDigits: digits });
  const plural = (n, word) => `${number(n)} ${word}${n === 1 ? '' : 's'}`;
  const digitsFor = (n) => (n < 10 ? 2 : n < 1000 ? 1 : 0);

  function tib(bytes) {
    const [value, unit] = bytes >= 1024 * Z.TIB ? [bytes / Z.TIB / 1024, 'PiB']
      : bytes >= Z.TIB ? [bytes / Z.TIB, 'TiB'] : [bytes / Z.GIB, 'GiB'];
    return `${number(value, digitsFor(value))} ${unit}`;
  }
  function tb(bytes) {
    const [value, unit] = bytes >= 1e15 ? [bytes / 1e15, 'PB'] : bytes >= 1e12 ? [bytes / 1e12, 'TB'] : [bytes / 1e9, 'GB'];
    return `${number(value, digitsFor(value))} ${unit}`;
  }
  /** Two significant figures: these are estimates. */
  const rough = (n) => Number(n.toPrecision(2));
  function iops(n) {
    const r = rough(n);
    return r >= 1e6 ? `${number(r / 1e6, 1)}M` : r >= 1e4 ? `${number(r / 1e3)}K` : number(r, r < 10 ? 1 : 0);
  }
  function speed(n) {
    const r = rough(n);
    return r >= 1000 ? `${number(r / 1000, 1)} GB/s` : `${number(r)} MB/s`;
  }
  function hours(h) {
    if (h < 1) return `${number(Math.max(1, h * 60))} min`;
    return h < 48 ? `${number(h, h < 10 ? 1 : 0)} h` : `${number(h / 24, 1)} days`;
  }
  function risk(p) {
    if (p >= 0.1) return `${number(p * 100)}%`;
    return p < 1e-6 ? 'under 1 in 1M' : `1 in ${number(rough(1 / p))}`;
  }
  function percent(p) {
    if (p > 0.999 && p < 1) return '99.9%';
    if (p > 0 && p < 0.001) return '<0.1%';
    return `${number(p * 100, p === 1 || p === 0 ? 0 : 1)}%`;
  }
  function describe(layout, width, vdevs) {
    if (layout === 'stripe') return `stripe of ${width * vdevs}`;
    const kind = layout === 'mirror' ? `${width}-way mirror` : `${width}-wide ${Z.LAYOUTS[layout].short}`;
    return `${vdevs} × ${kind}`;
  }

  // ---------- form ----------
  const options = (select, list) => select.replaceChildren(...list.map(([value, label]) => el('option', { value }, label)));

  function fillInterfaces(preferred) {
    const keys = Object.keys(Z.MEDIA[f.media.value].specs);
    options(f.iface, keys.map((k) => [k, Z.INTERFACES[k].label]));
    f.iface.value = keys.includes(preferred) ? preferred : keys[0];
  }
  function presetFor(media, iface) {
    const m = Z.MEDIA[media];
    const [readIops, writeIops, readMBps, writeMBps] = m.specs[iface];
    return { readIops, writeIops, readMBps, writeMBps, afr: m.afr };
  }
  function applyPreset() {
    for (const [k, v] of Object.entries(presetFor(f.media.value, f.iface.value))) f[k].value = v;
  }
  const dataDrives = () => f.disks.valueAsNumber - (f.spares.valueAsNumber || 0);

  /** Keep vdevs x drives per vdev within the total. The field just edited wins. */
  function linkLayout(edited) {
    const data = dataDrives();
    const stripe = f.layout.value === 'stripe';
    f.vdevs.disabled = f.width.disabled = stripe;
    if (!(data >= 1 && data <= 500)) return;
    if (stripe) { // in a stripe, every drive is its own vdev
      f.vdevs.value = data;
      f.width.value = 1;
      return;
    }
    if (edited === 'layout') f.vdevs.value = Z.suggestVdevs(f.layout.value, data);
    const from = edited === 'layout' || edited === 'vdevs' ? f.vdevs : f.width;
    const to = from === f.vdevs ? f.width : f.vdevs;
    const value = Math.floor(data / from.valueAsNumber);
    // Out-of-range entries are left alone, and the plan explains what is wrong.
    if (value >= 1 && Number.isFinite(value)) to.value = value;
  }
  function readForm() {
    const num = (name) => f[name].valueAsNumber;
    return {
      disks: num('disks'), sizeTB: num('sizeTB'), vdevs: num('vdevs'), width: num('width'), spares: num('spares'),
      media: f.media.value, iface: f.iface.value, layout: f.layout.value,
      recordsize: Number(f.recordsize.value), ashift: Number(f.ashift.value), replaceHours: num('replaceHours'),
      drive: Object.fromEntries(SPEC.map((k) => [k, num(k)])),
    };
  }

  // The plan lives in the URL fragment, so a link reproduces it and nothing is sent to a server.
  function toHash(c) {
    const q = new URLSearchParams();
    for (const k of Object.keys(DEFAULTS)) q.set(k, c[k]);
    const preset = presetFor(c.media, c.iface);
    for (const k of SPEC) if (c.drive[k] !== preset[k]) q.set(k, c.drive[k]);
    return `#${q}`;
  }
  function loadHash() {
    const q = new URLSearchParams(location.hash.slice(1));
    const setSelect = (name, value) => {
      f[name].value = [...f[name].options].some((o) => o.value === value) ? value : DEFAULTS[name];
    };
    const setNumber = (name, fallback) => {
      const raw = q.get(name);
      f[name].value = raw && Number.isFinite(Number(raw)) ? raw : fallback;
    };
    for (const k of ['media', 'layout', 'recordsize', 'ashift']) setSelect(k, q.get(k) ?? String(DEFAULTS[k]));
    fillInterfaces(q.get('iface') ?? DEFAULTS.iface);
    for (const k of ['disks', 'sizeTB', 'vdevs', 'spares', 'replaceHours']) setNumber(k, DEFAULTS[k]);
    // Links made before this field existed have no width.
    setNumber('width', q.has('vdevs') ? Math.max(1, Math.floor(dataDrives() / f.vdevs.valueAsNumber) || 1) : DEFAULTS.width);
    if (f.layout.value === 'stripe') linkLayout('layout');
    else f.vdevs.disabled = f.width.disabled = false;
    const preset = presetFor(f.media.value, f.iface.value);
    for (const k of SPEC) setNumber(k, preset[k]);
  }

  // ---------- results ----------
  function renderSpace(p) {
    const c = p.capacity;
    $('usable').textContent = tib(c.usable);
    $('usable-tb').textContent = `${tb(c.usable)}, from ${tb(c.raw)} in the pool`;
    const differs = Math.abs(c.reported / c.usable - 1) > 0.02;
    $('space-note').textContent = `Plan to store up to ${tib(c.comfortable)}. Above about 80% full, writes slow down as free space fragments.`
      + (differs ? ` ZFS will report ${tib(c.reported)} on the empty pool, because it always assumes 128K records.` : '');
    const parts = [
      ['Room to fill', c.comfortable, '--use'],
      ['Last 20%, best left free', c.usable - c.comfortable, '--headroom'],
      [p.config.layout === 'mirror' ? 'Mirror copies' : 'Parity', c.redundancy, '--redundancy'],
      ['Padding and ZFS reserve', c.overhead, '--overhead'],
    ].filter(([, bytes]) => bytes > 0);
    fill('space-bar', ...parts.map(([name, bytes, colour]) =>
      el('span', { style: `flex-grow:${bytes / c.raw};background:var(${colour})`, title: `${name}: ${tib(bytes)}` })));
    fill('space-key', ...parts.map(([name, bytes, colour]) =>
      el('li', {}, el('i', { style: `background:var(${colour})` }), el('span', {}, name),
        el('b', {}, `${tib(bytes)} (${number((bytes / c.raw) * 100, 1)}%)`))));
  }

  function renderBays(p) {
    const { layout, vdevs, spares } = p.config;
    const key = [layout, vdevs, p.width, spares, p.unused].join();
    if (key !== shape) {
      shape = key;
      failed = new Set();
      const groups = [];
      let n = 0;
      for (let v = 0; v < vdevs; v++) {
        const slots = el('div', { class: 'slots' });
        for (let i = 0; i < p.width; i++, n++) {
          slots.append(el('button', { type: 'button', class: 'drive', 'data-drive': n, 'aria-label': `Drive ${n + 1} failed` }, String(n + 1)));
        }
        const name = layout === 'stripe' ? `stripe-${v}` : `${layout}-${v}`;
        groups.push(el('div', { class: 'vdev', role: 'group', 'aria-label': name },
          el('header', {}, name, el('span', { class: 'word' })), slots));
      }
      for (const [name, count] of [['spares', spares], ['unused', p.unused]]) {
        if (!count) continue;
        const slots = el('div', { class: 'slots' });
        for (let i = 0; i < count; i++, n++) slots.append(el('span', { class: 'drive idle' }, String(n + 1)));
        groups.push(el('div', { class: 'vdev' }, el('header', {}, name), slots));
      }
      fill('bays', ...groups);
    }
    updateFailures();
  }

  function updateFailures() {
    const { width, resiliency: r, config: { vdevs } } = current;
    const counts = new Array(vdevs).fill(0);
    failed.forEach((d) => counts[Math.floor(d / width)]++);
    $('bays').querySelectorAll('[data-drive]').forEach((b) => b.setAttribute('aria-pressed', failed.has(Number(b.dataset.drive))));
    const stateOf = (n) => (n === 0 ? 'online' : n <= r.tolerance ? 'degraded' : 'lost');
    const groups = $('bays').children;
    counts.forEach((n, v) => {
      groups[v].dataset.state = stateOf(n);
      groups[v].querySelector('.word').textContent = { online: 'ONLINE', degraded: 'DEGRADED', lost: 'FAULTED' }[stateOf(n)];
    });
    const worst = Math.max(...counts);
    const state = stateOf(worst);
    const atLimit = counts.filter((n) => n === r.tolerance).length;
    $('pool-state').dataset.state = state;
    const text = {
      online: 'Pool online. Select drives to fail them.',
      degraded: `Pool degraded but running with ${plural(failed.size, 'failed drive')}. `
        + (atLimit ? `${plural(atLimit, 'vdev')} cannot lose another drive.` : 'Every vdev can still lose another drive.'),
      lost: `Pool lost. ${plural(counts.filter((n) => n > r.tolerance).length, 'vdev')} lost more drives than the layout can cover, and that takes the whole pool with it.`,
    }[state];
    $('pool-state').textContent = text;
    $('fail-reset').disabled = failed.size === 0;
    $('fail-random').disabled = failed.size === width * vdevs;
  }

  function renderResiliency(p) {
    const r = p.resiliency;
    $('tolerance').textContent = r.tolerance === 0
      ? 'No redundancy. Losing any one drive loses the whole pool.'
      : p.config.vdevs === 1
        ? `Survives any ${plural(r.tolerance, 'drive failure')}. One more loses the pool.`
        : `Always survives ${plural(r.tolerance, 'drive failure')}. Can survive up to ${r.bestCase} if no vdev loses more than ${r.tolerance}.`;
    const rows = [];
    for (let k = 1; k < r.survival.length; k++) {
      const s = r.survival[k];
      rows.push(el('div', { class: 'odds' }, el('span', {}, plural(k, 'drive')),
        el('div', { class: 'track', title: `${plural(k, 'drive')}: ${percent(s)} chance of survival` },
          el('div', { class: 'fill', style: `width:${s * 100}%` })), el('b', {}, percent(s))));
      if (s < 0.005) break;
    }
    fill('survival', ...rows);
    const facts = [
      ['Yearly chance of pool loss', risk(r.annualLoss)],
      ['Drive failures to expect', r.drivesLostPerYear >= 1 ? `${number(r.drivesLostPerYear, 1)} a year` : `1 every ${number(1 / r.drivesLostPerYear, 1)} years`],
      ['Resilver after a failure', r.tolerance ? `${hours(r.resilverBest)} to ${hours(r.resilverBusy)}` : 'Not possible'],
    ];
    fill('risk', ...facts.map(([k, v]) => el('div', {}, el('dt', {}, k), el('dd', {}, v))));
  }

  const head = (...cells) => el('thead', {}, el('tr', {}, ...cells.map((c) => el('th', { scope: 'col' }, c))));

  function renderSpeed(p) {
    const s = p.performance;
    const rs = f.recordsize.selectedOptions[0].text.split(' ')[0];
    const rows = [
      [`Random read, ${rs}`, `${iops(s.readIops)} IOPS`, s.factors.readIops],
      [`Random write, ${rs}`, `${iops(s.writeIops)} IOPS`, s.factors.writeIops],
      ['Sequential read', speed(s.readMBps), s.factors.readMBps],
      ['Sequential write', speed(s.writeMBps), s.factors.writeMBps],
    ];
    fill('speed', head('Workload', 'Whole pool', 'Vs. one drive'),
      el('tbody', {}, ...rows.map(([name, value, x]) => el('tr', {}, el('th', { scope: 'row' }, name), el('td', {}, value), el('td', {}, `${number(x)}×`)))));
    $('speed-note').textContent = 'Uncached estimates with many requests in flight. A single file copy usually reaches less, and reads served from RAM are much faster.';
  }

  function notesFor(p) {
    const c = p.config;
    const media = Z.MEDIA[c.media];
    const raidz = Z.isRaidz(c.layout);
    const list = [];
    const add = (state, text) => list.push([state, text]);
    if (c.layout === 'stripe') add('lost', 'A stripe has no protection. Use it only for data you can recreate.');
    if (c.layout === 'raidz1' && media.hdd && c.sizeTB >= 4) add('degraded', `RAIDZ1 has no protection left while it resilvers, which could take ${hours(p.resiliency.resilverBest)} to ${hours(p.resiliency.resilverBusy)} on these drives. RAIDZ2 is the safer choice.`);
    if (c.layout === 'mirror' && p.width > 3) add('degraded', `Each vdev is a ${p.width}-way mirror, so ${p.width - 1} of every ${p.width} drives hold copies. For more space, set drives per vdev to 2.`);
    if (raidz && p.width > 12) add('degraded', `${p.width} drives is wide for one RAIDZ vdev. Resilvers take longer and random speed stays at about one drive. Consider splitting into vdevs of 12 or fewer.`);
    if (raidz && p.width <= Z.LAYOUTS[c.layout].parity + 1) add('degraded', 'Each vdev has only one drive of data. A mirror gives the same space and protection, and is faster.');
    if (p.unused) add('degraded', `${plural(p.unused, 'drive')} left over, because ${c.disks - c.spares} drives don't divide evenly into vdevs of ${p.width}. ${p.unused === 1 ? 'It' : 'They'} could be ${p.unused === 1 ? 'a hot spare' : 'hot spares'}.`);
    if (raidz && p.capacity.efficiency < p.capacity.ideal * 0.9) add('degraded', `At this record size, RAIDZ stores data at ${number(p.capacity.efficiency * 100)}% efficiency instead of ${number(p.capacity.ideal * 100)}%, because small blocks need extra parity and padding. Use larger records, or mirrors.`);
    if (c.ashift === 9) add('degraded', 'ashift 9 is very slow on drives with 4K physical sectors, and you cannot change it later on an existing vdev. Use 12 unless every drive is truly 512-byte.');
    if (c.media === 'hdd5400' || c.media === 'hdd7200') add('info', 'Check that the drives are CMR, not SMR. SMR drives can resilver extremely slowly and may drop out of the pool.');
    if (c.media === 'ssdCon') add('info', 'Most consumer SSDs lack power-loss protection, so sync writes (databases, NFS, VMs) can be many times slower than shown.');
    if (media.hdd) add('info', 'Sync writes (databases, NFS, VMs) will be slower than shown. A separate log device (SLOG) with power-loss protection helps.');
    if (c.iface.startsWith('nvme')) {
      add('info', `At full width, ${plural(c.disks, 'NVMe drive')} need${c.disks === 1 ? 's' : ''} ${c.disks * 4} PCIe lanes. Check what your CPU, backplane and any PCIe switches provide.`);
      add('info', 'On NVMe, CPU and memory bandwidth often limit ZFS before the drives do. Treat these speeds as a ceiling.');
    }
    if (media.hdd && c.disks >= 60) add('info', 'With this many hard drives, look at dRAID too. It resilvers much faster using distributed spares. This calculator does not model it.');
    if (!c.spares && c.disks >= 24 && c.layout !== 'stripe') add('info', 'There is no hot spare. With this many drives, one lets a resilver start without waiting for someone to swap a drive.');
    if (c.layout !== 'stripe') add('info', `To grow the pool later, add another vdev of ${p.width} drives, or replace every drive in a vdev with a larger one.`);
    add('info', 'Redundancy is not a backup. It does not cover deletion, ransomware, theft or fire.');
    const order = { lost: 0, degraded: 1, info: 2 };
    return list.sort((a, b) => order[a[0]] - order[b[0]]);
  }

  function renderNotes(p) {
    const words = { lost: 'Danger:', degraded: 'Caution:' };
    fill('notes', ...notesFor(p).map(([state, text]) =>
      el('li', { 'data-state': state }, ...(words[state] ? [el('strong', {}, words[state]), ' '] : []), text)));
  }

  function renderCompare(p) {
    const c = p.config;
    const list = Z.alternatives(c);
    const isCurrent = (a) => a.config.layout === c.layout && a.config.vdevs === c.vdevs && a.width === p.width;
    if (!list.some(isCurrent)) list.unshift(p);
    const rows = list.map((a) => {
      const label = describe(a.config.layout, a.width, a.config.vdevs) + (a.unused ? `, ${a.unused} unused` : '');
      return el('tr', { 'aria-current': isCurrent(a) ? 'true' : null },
        el('th', { scope: 'row' }, el('button', { type: 'button', 'data-layout': a.config.layout, 'data-vdevs': a.config.vdevs, 'data-width': a.width }, label)),
        el('td', {}, tib(a.capacity.usable)),
        el('td', {}, iops(a.performance.readIops)),
        el('td', {}, iops(a.performance.writeIops)),
        el('td', {}, speed(a.performance.writeMBps)),
        el('td', {}, plural(a.resiliency.tolerance, 'failure')),
        el('td', {}, risk(a.resiliency.annualLoss)));
    });
    fill('compare', head('Layout', 'Usable', 'Read IOPS', 'Write IOPS', 'Seq. write', 'Always survives', 'Yearly loss risk'), el('tbody', {}, ...rows));
  }

  /** Rebuilt only on paste, so ticking a box keeps its focus. */
  function renderPicks() {
    $('picks').hidden = drives.length === 0;
    fill('picks', ...drives.map((d, i) => {
      const box = el('input', { type: 'checkbox', 'data-pick': i });
      box.checked = d.use;
      return el('li', {}, el('label', {}, box, el('span', {}, d.id),
        el('small', {}, `${d.dev}, ${tb(d.bytes)}${d.data ? `, has data: ${d.data}` : ''}`)));
    }));
  }

  function renderCommand(p) {
    const need = D.drivesNeeded(p);
    $('need').textContent = `${plural(need, 'drive')} of about ${number(p.config.sizeTB, 2)} TB`;
    $('script').textContent = D.script(p);

    const chosen = drives.filter((d) => d.use);
    const ready = chosen.length === need;
    const status = $('paste-status');
    status.dataset.state = pasteError ? 'lost' : '';
    status.textContent = pasteError || (!drives.length ? ''
      : ready ? `${need === 1 ? 'The 1 drive' : `All ${need} drives`} your plan needs ${need === 1 ? 'is' : 'are'} selected.`
        : `Your plan needs ${plural(need, 'drive')} and ${chosen.length} ${chosen.length === 1 ? 'is' : 'are'} selected. `
          + (chosen.length > need ? `Untick ${chosen.length - need}.`
            : drives.length >= need ? `Tick ${need - chosen.length} more. Drives that already hold data start unticked.` : 'Change the plan to match, or run the script again.'));

    const cautions = [];
    const withData = chosen.filter((d) => d.data).length;
    if (withData) cautions.push(`${plural(withData, 'selected drive')} already ${withData === 1 ? 'has' : 'have'} partitions or data on ${withData === 1 ? 'it' : 'them'}. Make sure you no longer need what's there. ZFS may refuse to use ${withData === 1 ? 'the drive' : 'those drives'} until you wipe ${withData === 1 ? 'it' : 'them'}.`);
    const pooled = chosen.filter((d) => (d.data || '').includes('zfs_member')).length;
    if (pooled) cautions.push(`${plural(pooled, 'selected drive')} ${pooled === 1 ? 'has' : 'have'} a ZFS label and may belong to an existing pool.`);
    if (chosen.some((d) => !D.sizeMatches(d, p.config.sizeTB))) cautions.push(`Some selected drives are not ${number(p.config.sizeTB, 2)} TB, so the space shown above will be wrong.`);
    $('paste-caution').hidden = !cautions.length;
    fill('paste-caution', el('strong', {}, 'Caution:'), ` ${cautions.join(' ')}`);

    const placeholders = !drives.length && !pasteError;
    const show = ready || placeholders;
    $('command-box').hidden = !show;
    $('copy-command').disabled = !show;
    $('command').textContent = show ? Z.command(p, (n) => `/dev/disk/by-id/${ready ? chosen[n - 1].id : `DRIVE${n}`}`) : '';
    $('command-note').textContent = ready
      ? 'Run this as root. It erases every drive it names. To preview the layout without changing anything, add -n after "create".'
      : placeholders ? 'The DRIVE names are placeholders until you paste your drive list above.'
        : 'The command appears here once the right number of drives is selected.';
  }

  function render() {
    const config = readForm();
    const p = Z.plan(config);
    $('error').hidden = !p.error;
    $('results').hidden = !!p.error;
    if (p.error) {
      $('error').textContent = p.error;
      $('shape').textContent = '';
      return;
    }
    current = p;
    $('shape').textContent = `Makes ${describe(config.layout, p.width, config.vdevs)}${p.unused ? `, with ${plural(p.unused, 'drive')} left over` : ''}.`;
    renderSpace(p);
    renderBays(p);
    renderResiliency(p);
    renderSpeed(p);
    renderNotes(p);
    renderCompare(p);
    renderCommand(p);
    try { history.replaceState(null, '', toHash(config)); } catch { /* some browsers limit how often this runs */ }
  }

  // ---------- events ----------
  /** Browsers hide navigator.clipboard on plain HTTP, such as a LAN address. */
  function copyWithoutClipboardApi(text) {
    const box = el('textarea', { readonly: '', style: 'position:fixed;top:0;opacity:0' });
    box.value = text;
    document.body.append(box);
    box.select();
    const copied = document.execCommand('copy');
    box.remove();
    return copied;
  }
  async function copy(button, text) {
    const label = button.dataset.label ??= button.textContent;
    let copied;
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch {
      copied = copyWithoutClipboardApi(text);
      button.focus({ preventScroll: true });
    }
    button.textContent = copied ? 'Copied' : 'Copy failed';
    setTimeout(() => { button.textContent = label; }, 1800);
  }

  form.addEventListener('submit', (e) => e.preventDefault());
  form.addEventListener('input', (e) => {
    const name = e.target.name;
    if (name === 'media') fillInterfaces(f.iface.value);
    if (name === 'media' || name === 'iface') applyPreset();
    if (['disks', 'spares', 'layout', 'vdevs', 'width'].includes(name)) linkLayout(name);
    render();
  });
  $('bays').addEventListener('click', (e) => {
    const b = e.target.closest('[data-drive]');
    if (!b) return;
    const d = Number(b.dataset.drive);
    if (!failed.delete(d)) failed.add(d);
    updateFailures();
  });
  $('fail-random').addEventListener('click', () => {
    const healthy = Array.from({ length: current.width * current.config.vdevs }, (_, i) => i).filter((i) => !failed.has(i));
    failed.add(healthy[Math.floor(Math.random() * healthy.length)]);
    updateFailures();
  });
  $('fail-reset').addEventListener('click', () => { failed.clear(); updateFailures(); });
  $('compare').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    f.layout.value = b.dataset.layout;
    f.vdevs.value = b.dataset.vdevs;
    f.width.value = b.dataset.width;
    f.vdevs.disabled = f.width.disabled = b.dataset.layout === 'stripe';
    render();
    $('compare').querySelector('[aria-current] button')?.focus({ preventScroll: true });
  });
  $('paste').addEventListener('input', () => {
    const result = D.parse($('paste').value);
    pasteError = result.error || '';
    drives = result.drives.map((d) => ({ ...d, use: !d.data }));
    renderPicks();
    renderCommand(current);
  });
  $('picks').addEventListener('change', (e) => {
    drives[Number(e.target.dataset.pick)].use = e.target.checked;
    renderCommand(current);
  });
  $('copy-script').addEventListener('click', (e) => copy(e.currentTarget, $('script').textContent));
  $('share').addEventListener('click', (e) => copy(e.currentTarget, location.href));
  $('copy-command').addEventListener('click', (e) => copy(e.currentTarget, $('command').textContent));
  window.addEventListener('hashchange', () => { loadHash(); render(); });

  options(f.media, Object.entries(Z.MEDIA).map(([k, m]) => [k, m.label]));
  options(f.layout, Object.entries(Z.LAYOUTS).map(([k, l]) => [k, l.label]));
  loadHash();
  render();
})();

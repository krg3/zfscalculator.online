// Run with `node tests/drives.test.js`, or with macOS's built-in jsc (see README).
if (typeof require === 'function') { require('../calc.js'); require('../drives.js'); } else { load('calc.js'); load('drives.js'); }
const D = globalThis.ZfsDrives;
const out = typeof console === 'object' ? (s) => console.log(s) : print;
let failed = 0;
const check = (name, ok) => { if (!ok) failed++; out(`${ok ? 'ok  ' : 'FAIL'} ${name}`); };
const plan = { width: 6, config: { vdevs: 2, spares: 1, sizeTB: 16 } };
const s = D.script(plan);
check('no exclamation marks, which interactive bash would expand', !s.includes('!'));
check('no tabs, which would trigger completion', !s.includes('\t'));
check('no exit, which could close the shell', !/\bexit\b/.test(s));
check('asks for vdev drives plus spares', s.includes('WANT=13\n'));
check('size in bytes', s.includes('SIZE=16000000000000\n'));
check('no template markers left', !/@[A-Z]+@/.test(s));
const wrap = (...l) => ['----- BEGIN ZFS DRIVE LIST -----', ...l, '----- END ZFS DRIVE LIST -----'].join('\n');
const good = D.parse(`noise\n${wrap('drive ata-B_2 200 sdb empty', '  drive ata-A_1 100 sda ntfs,vfat\r')}\nroot@nas:~# `);
check('reads drives, ignores surrounding text', !good.error && good.drives.length === 2);
check('smallest first', good.drives[0].id === 'ata-A_1');
check('keeps the data flag', good.drives[0].data === 'ntfs,vfat' && good.drives[1].data === null);
check('blank paste is not an error', !D.parse('  ').error);
for (const [name, text] of Object.entries({
  'no list': 'hello',
  'missing end': '----- BEGIN ZFS DRIVE LIST -----\ndrive a 1 sda empty',
  'command substitution': wrap('drive $(reboot) 1 sda empty'),
  'semicolon': wrap('drive a;reboot 1 sda empty'),
  'path traversal': wrap('drive ../../sda 1 sda empty'),
  'leading dash': wrap('drive -f 1 sda empty'),
  'partition': wrap('drive ata-A-part1 1 sda empty'),
  'repeated name': wrap('drive a 1 sda empty', 'drive a 1 sdb empty'),
  'repeated device': wrap('drive a 1 sda empty', 'drive b 1 sda empty'),
  'empty list': wrap(),
})) check(`refuses: ${name}`, !!D.parse(text).error && D.parse(text).drives.length === 0);
check('16 TB drive matches', D.sizeMatches({ bytes: 16000900661248 }, 16));
check('960 GB is not 1 TB', !D.sizeMatches({ bytes: 960197124096 }, 1));
out(failed ? `${failed} FAILED` : 'All passed');
if (failed) { if (typeof process === 'object') process.exitCode = 1; else quit(1); }

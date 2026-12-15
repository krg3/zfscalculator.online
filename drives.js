/*
 * Drive discovery: writes the script a visitor runs on their server, and reads
 * back what it prints. No DOM access, so it can be tested on its own.
 */
(function (root) {
  'use strict';

  const BEGIN = '----- BEGIN ZFS DRIVE LIST -----';
  const END = '----- END ZFS DRIVE LIST -----';
  const TOLERANCE = 0.02; // makers round sizes, so accept 2% either way

  /*
   * This gets pasted into an interactive shell, so it must not contain tabs (which
   * trigger completion) or exclamation marks (which trigger history expansion), and
   * must not call exit. Plain POSIX sh; needs only lsblk and coreutils.
   */
  const TEMPLATE = String.raw`sh <<'ZFSCALC'
# Finds free drives for a ZFS pool. Read-only: it changes nothing.
WANT=@WANT@
SIZE=@SIZE@
DIR=/dev/disk/by-id
PATH=$PATH:/usr/sbin:/sbin:/usr/local/sbin # where zpool lives, often missing for normal users

say() { printf '%s\n' "$*" >&2; }
lines() { printf '%s\n' "$1" | grep -c .; }

# One "kernel-name by-id-name" per device, preferring names with model and serial.
best_names() {
  ls "$DIR" | grep -Ev -e '-part[0-9]+$' | grep -E '^[A-Za-z0-9._:+@=-]+$' |
  while read -r id; do
    case $id in
      ata-*) rank=1 ;;
      nvme-eui.*|nvme-nvme.*) rank=6 ;;
      nvme-*) rank=1 ;;
      scsi-S*) rank=2 ;;
      scsi-*) rank=4 ;;
      wwn-*) rank=5 ;;
      usb-*) rank=7 ;;
      *) rank=3 ;;
    esac
    dev=$(readlink -f "$DIR/$id")
    printf '%s %s %s %s\n' "$(basename "$dev")" "$rank" "$(printf %s "$id" | wc -c)" "$id"
  done | sort -k1,1 -k2,2n -k3,3n -k4,4 | awk 'seen[$1]++ == 0 { print $1, $4 }'
}

# Disks behind every imported pool.
pool_disks() {
  zpool status -LP 2>/dev/null | awk '$1 ~ "^/dev/" { print $1 }' |
  while read -r path; do
    lsblk -nrso NAME,TYPE "$path" 2>/dev/null | awk '$2 == "disk" { print $1 }'
  done
}

# Prints: bytes by-id-name kernel-name state
scan() {
  pooled=$(pool_disks)
  best_names | while read -r dev id; do
    case $dev in zd*|loop*|ram*|zram*) continue ;; esac
    [ "$(lsblk -dnro TYPE "/dev/$dev" 2>/dev/null)" = disk ] || continue
    bytes=$(lsblk -dnbro SIZE "/dev/$dev")
    [ "$bytes" -gt 0 ] 2>/dev/null || continue
    if printf '%s\n' "$pooled" | grep -qx "$dev"; then state=IN-USE
    elif lsblk -nro MOUNTPOINT "/dev/$dev" | grep -q '[^[:space:]]'; then state=IN-USE
    elif lsblk -nro TYPE "/dev/$dev" | grep -Evqx 'disk|part'; then state=IN-USE
    else
      state=$(lsblk -nro FSTYPE "/dev/$dev" | grep '[^[:space:]]' | sort -u | paste -sd, -)
      if [ -z "$state" ]; then
        state=empty
        lsblk -nro TYPE "/dev/$dev" | grep -qx part && state=partitions
      fi
    fi
    printf '%s %s %s %s\n' "$bytes" "$id" "$dev" "$state"
  done | sort -k1,1nr -k2,2
}

main() {
  command -v lsblk >/dev/null 2>&1 || {
    say "This script needs lsblk, so it only works on Linux."
    return 1
  }
  [ -d "$DIR" ] || {
    say "There is no $DIR here. Run this on the storage server itself, not in a container."
    return 1
  }

  all=$(scan)
  free=$(printf '%s\n' "$all" | grep -v ' IN-USE$')
  used=$(( $(lines "$all") - $(lines "$free") ))
  match=$(printf '%s\n' "$free" | awk -v s="$SIZE" 'NF && $1 >= s * 0.98 && $1 <= s * 1.02')
  found=$(lines "$match")
  groups=$(printf '%s\n' "$free" | awk 'NF { n[sprintf("%.2f", $1 / 1e12)]++ } END { for (s in n) print s, n[s] }' | sort -k1,1nr)
  label=$(awk -v s="$SIZE" 'BEGIN { printf "%.2f TB", s / 1e12 }')

  say ""
  say "Free drives by size:"
  if [ -n "$groups" ]; then
    printf '%s\n' "$groups" | awk '{ printf "  %3d x %s TB\n", $2, $1 }' >&2
  else
    say "  none"
  fi
  [ "$used" -gt 0 ] && say "Skipped $used in use (mounted, swap, RAID, LVM, encrypted, multipath or in a pool)."
  say ""

  if [ "$found" -lt "$WANT" ]; then
    say "Your plan needs $WANT free drives of about $label, and this machine has $found."
    printf '%s\n' "$groups" | awk -v w="$WANT" 'NF && $2 == w {
      printf "It does have %d of %s TB. To use those, change the drive size on the page and copy the script again.\n", $2, $1 }' >&2
    return 1
  fi
  if [ "$found" -eq "$WANT" ]; then
    say "Found all $WANT drives. Copy the list below into the page."
  else
    say "Found $found drives and your plan needs $WANT. Copy the list below into the page, then choose which to use."
  fi
  say ""
  printf '%s\n' "@BEGIN@"
  printf '%s\n' "$match" | awk '{ print "drive", $2, $1, $3, $4 }'
  printf '%s\n' "@END@"
}
main </dev/null
ZFSCALC
`;

  /** The plan's drive count, leaving out any that don't fit the layout. */
  const drivesNeeded = (p) => p.width * p.config.vdevs + p.config.spares;

  function script(p) {
    const values = { WANT: drivesNeeded(p), SIZE: Math.round(p.config.sizeTB * 1e12), BEGIN, END };
    return TEMPLATE.replace(/@(WANT|SIZE|BEGIN|END)@/g, (_, key) => values[key]);
  }

  /**
   * Reads pasted script output. Names end up in a shell command, so anything
   * outside a strict character set is refused.
   */
  function parse(text) {
    if (!text.trim()) return { drives: [] };
    const start = text.lastIndexOf(BEGIN);
    const end = text.indexOf(END, start);
    if (start < 0 || end < 0) {
      return { drives: [], error: 'No drive list found. Paste everything from the BEGIN line to the END line.' };
    }
    const drives = [];
    const seen = new Set();
    for (const raw of text.slice(start + BEGIN.length, end).split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      const m = /^drive ([A-Za-z0-9][A-Za-z0-9._:+@=-]*) (\d{1,18}) ([A-Za-z0-9]+) ([A-Za-z0-9_,.+-]+)$/.exec(line);
      if (!m || /-part\d+$/.test(m[1])) {
        return { drives: [], error: `This line doesn't look right: "${line.slice(0, 80)}". Copy the list again without changing it.` };
      }
      const [, id, bytes, dev, state] = m;
      if (seen.has(id) || seen.has(`/${dev}`)) return { drives: [], error: `${id} is listed twice. Run the script again and paste its output.` };
      seen.add(id).add(`/${dev}`);
      drives.push({ id, dev, bytes: Number(bytes), data: state === 'empty' ? null : state });
    }
    if (!drives.length) return { drives: [], error: 'The drive list is empty.' };
    // Smallest first: spares are taken from the end, and a spare must not be smaller than the drive it replaces.
    drives.sort((a, b) => a.bytes - b.bytes || (a.id < b.id ? -1 : 1));
    return { drives };
  }

  const sizeMatches = (drive, sizeTB) => Math.abs(drive.bytes / (sizeTB * 1e12) - 1) <= TOLERANCE;

  root.ZfsDrives = { script, parse, drivesNeeded, sizeMatches };
})(globalThis);

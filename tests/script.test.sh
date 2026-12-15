#!/bin/sh
# Runs the generated drive script against made-up hardware: fake lsblk and zpool, fake by-id links.
cd "$(dirname "$0")/.." || exit 1
T=$(mktemp -d) || exit 1
trap 'rm -rf "$T"' EXIT
JSC=/System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc
mkdir "$T/bin" "$T/dev" "$T/by-id"
bad=0

generate() { # want size-in-TB
  js="globalThis.ZfsDrives.script({width:$1,config:{vdevs:1,spares:0,sizeTB:$2}})"
  if command -v node >/dev/null; then node -e "require('./drives.js');process.stdout.write($js)"
  else echo "load('drives.js');print($js)" > "$T/gen.js"; "$JSC" "$T/gen.js"; fi |
    sed "s#^DIR=.*#DIR=$T/by-id#"
}
# kernel name, size, mountpoint, extra child type, fstype ("-" for none), then by-id names
disk() {
  echo "$1 $2 $3 $4 $5" >> "$T/disks"; : > "$T/dev/$1"; d=$1; shift 5
  for id; do ln -s "$T/dev/$d" "$T/by-id/$id"; ln -s "$T/dev/$d" "$T/by-id/$id-part1"; done
}
cat > "$T/bin/lsblk" <<F
#!/bin/sh
for a; do last=\$a; done
awk -v d="\$(basename "\$last")" -v a="\$*" '
  function v(x) { return x == "-" ? "" : x }
  \$1 == d {
    if (a ~ /NAME,TYPE/) print d, "disk"
    else if (a ~ /SIZE/) print \$2
    else if (a ~ /MOUNTPOINT/) { print ""; print v(\$3) }
    else if (a ~ /FSTYPE/) { print ""; print v(\$5) }
    else if (a ~ /TYPE/) { print "disk"; if (a ~ /-nro/ && \$4 != "-") print \$4 }
  }' "$T/disks"
F
printf '#!/bin/sh\nprintf "  pool: old\\n  /dev/sdp ONLINE 0 0 0\\n"\n' > "$T/bin/zpool"
chmod +x "$T/bin/"*

disk sda 16000900661248 - - - ata-BIG_A wwn-0x1
disk sdb 16000900661248 - - - wwn-0x2 scsi-35000 scsi-SVENDOR_B
disk nvme0n1 16000900661248 - - - nvme-eui.01 nvme-FAST_C_1 nvme-FAST_C
disk sdd 16000900661248 - part ntfs ata-OLD_D
disk sdm 16000900661248 / part ext4 ata-MOUNTED
disk sdl 16000900661248 - lvm LVM2_member ata-LVM
disk sdp 16000900661248 - part zfs_member ata-POOLED
disk sdx 8001563222016 - - - ata-SMALL_X
disk sdy 8001563222016 - - - ata-SMALL_Y
disk zd0 16000900661248 - - - virtual-ZVOL

run() { generate "$1" "$2" > "$T/s.sh"; PATH="$T/bin:$PATH" sh "$T/s.sh" > "$T/out" 2> "$T/err"; }
check() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; bad=1; cat "$T/out" "$T/err"; fi; }

run 4 16
check 'looks for zpool in sbin' 'grep -q "^PATH=.*:/usr/sbin" "$T/s.sh"'
check 'finds the 4 free drives' '[ "$(grep -c "^drive " "$T/out")" = 4 ] && grep -q "Found all 4" "$T/err"'
check 'prefers model and serial names' 'grep -q "drive ata-BIG_A " "$T/out" && grep -q "drive scsi-SVENDOR_B " "$T/out" && grep -q "drive nvme-FAST_C " "$T/out"'
check 'flags existing data' 'grep -q "drive ata-OLD_D 16000900661248 sdd ntfs" "$T/out"'
check 'skips mounted, LVM and pooled drives' '[ "$(grep -cE "MOUNTED|LVM|POOLED|ZVOL" "$T/out")" = 0 ] && grep -q "Skipped 3 in use" "$T/err"'
run 3 16
check 'too many: lists all and says to choose' 'grep -q "Found 4 drives and your plan needs 3" "$T/err" && [ "$(grep -c "^drive " "$T/out")" = 4 ]'
run 5 16
check 'too few: prints no list' '[ "$(wc -c < "$T/out" | tr -d " ")" = 0 ] && grep -q "needs 5 free drives of about 16.00 TB, and this machine has 4" "$T/err"'
run 2 4
check 'suggests another size with the right count' 'grep -q "It does have 2 of 8.00 TB" "$T/err"'
[ $bad = 0 ] && echo 'All passed'
exit $bad

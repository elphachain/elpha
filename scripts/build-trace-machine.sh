#!/usr/bin/env bash
set -euo pipefail
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
kernel=$(realpath -- "${1:?Usage: build-trace-machine.sh CARTESI_KERNEL SNAPSHOT_DIRECTORY}")
destination=$(realpath -m -- "${2:?Specify a new snapshot directory}")
cartesi=${CARTESI_MACHINE:-cartesi-machine}
[[ -f $kernel && -x "$root/build/elpha-randomx-guest" && ! -e $destination ]]

scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
mkdir -p "$scratch/tree/usr/sbin" "$scratch/tree/dev"
install -m 0755 "$root/build/elpha-randomx-guest" "$scratch/tree/usr/sbin/cartesi-init"
mkfs.ext2 -q -F -d "$scratch/tree" "$scratch/rootfs.ext2" 8192

"$cartesi" --ram-length=384Mi --ram-image="$kernel" \
    --flash-drive="label:root,data_filename:$scratch/rootfs.ext2" \
    --flash-drive="label:elpha-input,start:0x100000000,length:4096,mke2fs:false,mount:false" \
    --flash-drive="label:elpha-output,start:0x200000000,length:4096,mke2fs:false,mount:false" \
    --max-mcycle=0 --store="$destination"

#!/usr/bin/env bash
set -euo pipefail
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
build_dir="$root/build"
if [[ -z ${RANDOMX_SOURCE:-} ]]; then
    git -C "$root" submodule update --init --checkout -- vendor/RandomX
    source_dir="$root/vendor/RandomX"
    cmake_dir="$build_dir/randomx-pinned"
else
    source_dir="$RANDOMX_SOURCE"
    cmake_dir="$build_dir/randomx"
fi

library=${RANDOMX_LIB:-"$cmake_dir/librandomx.a"}
mkdir -p "$build_dir"
if [[ -z ${RANDOMX_LIB:-} ]]; then
    cmake -S "$source_dir" -B "$cmake_dir" -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF
    cmake --build "$cmake_dir" --target randomx --parallel 2
fi

link_flags=()
if [[ $(uname -s) == Linux ]]; then link_flags+=(-Wl,-z,noexecstack); fi
output=$(mktemp "$build_dir/.elpha-randomx.XXXXXXXX")
trap 'rm -f -- "$output"' EXIT
c++ "${link_flags[@]}" -O2 -std=c++17 -Wall -Wextra -Werror -pthread -I "$source_dir/src" \
    "$root/native/hash.cpp" "$library" -o "$output"
chmod +x "$output"
mv -f -- "$output" "$build_dir/elpha-randomx"

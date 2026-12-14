#!/usr/bin/env bash
set -euo pipefail
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
: "${RANDOMX_SOURCE:?Set RANDOMX_SOURCE to your RandomX source checkout}"
library=${RANDOMX_LIB:-"$root/build/randomx/librandomx.a"}
mkdir -p "$root/build"
if [[ -z ${RANDOMX_LIB:-} ]]; then
    cmake -S "$RANDOMX_SOURCE" -B "$root/build/randomx" -DCMAKE_BUILD_TYPE=Release
    cmake --build "$root/build/randomx" --target randomx --parallel 2
fi
link_flags=()
if [[ $(uname -s) == Linux ]]; then link_flags+=(-Wl,-z,noexecstack); fi
c++ "${link_flags[@]}" -O2 -std=c++17 -Wall -Wextra -Werror -pthread -I "$RANDOMX_SOURCE/src" \
    "$root/native/hash.cpp" "$library" -o "$root/build/elpha-randomx"

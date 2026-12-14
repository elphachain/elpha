#!/usr/bin/env bash
set -euo pipefail
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
build="$root/build/randomx-guest"
cc=${ELP_GUEST_CC:-riscv64-linux-gnu-gcc}
cxx=${ELP_GUEST_CXX:-riscv64-linux-gnu-g++}

git -C "$root" submodule update --init --checkout -- vendor/RandomX
cmake -S "$root/vendor/RandomX" -B "$build" -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF \
    -DCMAKE_SYSTEM_NAME=Linux -DCMAKE_SYSTEM_PROCESSOR=riscv64 -DCMAKE_TRY_COMPILE_TARGET_TYPE=STATIC_LIBRARY \
    -DCMAKE_C_COMPILER="$cc" -DCMAKE_CXX_COMPILER="$cxx"
cmake --build "$build" --target randomx --parallel 2
"$cxx" -static -O2 -std=c++17 -Wall -Wextra -Werror -pthread -I "$root/vendor/RandomX/src" \
    "$root/native/randomx-trace-guest.cpp" "$build/librandomx.a" -o "$root/build/elpha-randomx-guest"

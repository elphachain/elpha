#include <array>
#include <cerrno>
#include <cstdio>
#include <memory>
#include <sys/mount.h>
#include <sys/reboot.h>
#include <unistd.h>

#include "randomx.h"

int calculate(FILE* input, FILE* output) {
    std::array<unsigned char, 32> seed{};
    std::array<unsigned char, 76> work{};
    if (std::fread(seed.data(), 1, seed.size(), input) != seed.size() ||
        std::fread(work.data(), 1, work.size(), input) != work.size()) return 1;

    constexpr randomx_flags flags = RANDOMX_FLAG_DEFAULT;
    const std::unique_ptr<randomx_cache, decltype(&randomx_release_cache)> cache(
        randomx_alloc_cache(flags), randomx_release_cache);
    if (!cache) return 1;
    randomx_init_cache(cache.get(), seed.data(), seed.size());
    const std::unique_ptr<randomx_vm, decltype(&randomx_destroy_vm)> vm(
        randomx_create_vm(flags, cache.get(), nullptr), randomx_destroy_vm);
    if (!vm) return 1;

    std::array<unsigned char, RANDOMX_HASH_SIZE> result{};
    randomx_calculate_hash(vm.get(), work.data(), work.size(), result.data());
    constexpr char marker[32] = "ELPHA_RANDOMX_RESULT_V1";
    if (std::fwrite(result.data(), 1, result.size(), output) != result.size() ||
        std::fwrite(marker, 1, sizeof(marker), output) != sizeof(marker)) return 1;
    return std::fflush(output) == 0 && !std::ferror(output) ? 0 : 1;
}

int main() {
    if (getpid() != 1) return calculate(stdin, stdout);
    if (mount("devtmpfs", "/dev", "devtmpfs", 0, nullptr) != 0 && errno != EBUSY) {
        std::perror("mount devtmpfs");
        return 1;
    }
    const auto close_file = [](FILE* stream) { std::fclose(stream); };
    const std::unique_ptr<FILE, decltype(close_file)> input(std::fopen("/dev/pmem1", "rb"), close_file);
    const std::unique_ptr<FILE, decltype(close_file)> output(std::fopen("/dev/pmem2", "r+b"), close_file);
    if (!input || !output || calculate(input.get(), output.get()) != 0 || fsync(fileno(output.get())) != 0) {
        std::perror("RandomX guest input or output");
        return 1;
    }
    return reboot(RB_POWER_OFF);
}

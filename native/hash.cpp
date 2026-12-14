#include <array>
#include <cstdint>
#include <iostream>
#include <stdexcept>
#include <string>

#include "randomx.h"

int nibble(char digit) {
    if (digit >= '0' && digit <= '9') return digit - '0';
    if (digit >= 'a' && digit <= 'f') return digit - 'a' + 10;
    throw std::runtime_error("invalid hex digit");
}

template <size_t Size>
std::array<uint8_t, Size> decode(const std::string& value) {
    if (value.size() != 2 * Size) throw std::runtime_error("invalid hex length");
    std::array<uint8_t, Size> output{};
    for (size_t index = 0; index < Size; ++index) {
        output[index] = 16 * nibble(value[index * 2]) + nibble(value[index * 2 + 1]);
    }
    return output;
}

int main() {
    const auto flags = static_cast<randomx_flags>(randomx_get_flags() &
        (RANDOMX_FLAG_HARD_AES | RANDOMX_FLAG_JIT | RANDOMX_FLAG_ARGON2));
    auto* cache = randomx_alloc_cache(flags);
    if (!cache) return 1;
    randomx_vm* machine = nullptr;
    std::string request;
    std::string seed;
    while (std::getline(std::cin, request)) {
        try {
            if (request.size() != 217 || request[64] != ' ') throw std::runtime_error("invalid request");
            const auto key = request.substr(0, 64);
            const auto keyBytes = decode<32>(key);
            const auto blob = decode<76>(request.substr(65));
            if (key != seed) {
                randomx_init_cache(cache, keyBytes.data(), keyBytes.size());
                if (!machine) {
                    machine = randomx_create_vm(flags, cache, nullptr);
                    if (!machine) throw std::runtime_error("could not allocate RandomX VM");
                } else randomx_vm_set_cache(machine, cache);
                seed = key;
            }
            std::array<uint8_t, RANDOMX_HASH_SIZE> hash{};
            randomx_calculate_hash(machine, blob.data(), blob.size(), hash.data());
            for (auto byte : hash) {
                constexpr char hex[] = "0123456789abcdef";
                std::cout << hex[byte >> 4] << hex[byte & 15];
            }
            std::cout << std::endl;
        } catch (const std::exception&) {
            std::cout << "error" << std::endl;
        }
    }
    if (machine) randomx_destroy_vm(machine);
    randomx_release_cache(cache);
}

-- SPDX-License-Identifier: MIT
-- Uses the Cartesi Machine v0.22 Lua bindings and the pinned v0.16 on-chain stepper.
local cartesi = require("cartesi")
local command, snapshot, input_path, index_arg = table.unpack(arg)
local input_address = 0x100000000
local output_address = 0x200000000
local micro_bits = 20
local micro_mask = (1 << micro_bits) - 1
local marker_text = "ELPHA_RANDOMX_RESULT_V1"
local output_marker = marker_text .. string.rep("\0", 32 - #marker_text)

local function hex(bytes)
    return cartesi.tohex(bytes)
end

local function siblings(proof)
    local hashes = {}
    for i, hash in ipairs(proof.sibling_hashes) do hashes[i] = hex(hash) end
    return hashes
end

-- Cartesi's wire format uses raw words for leaf accesses and hashes for region writes.
local function encode_log(log, chunks)
    for _, access in ipairs(log.accesses) do
        if access.log2_size == 3 then
            chunks[#chunks + 1] = assert(access.read)
        else
            if access.type == "read" then
                assert(access.read and #access.read == 32, "invalid region read")
                chunks[#chunks + 1] = access.read
            end
            chunks[#chunks + 1] = access.read_hash
        end
        for _, hash in ipairs(access.sibling_hashes) do chunks[#chunks + 1] = hash end
    end
end

assert(snapshot, "usage: trace.lua template SNAPSHOT or trace.lua state|result|witness SNAPSHOT INPUT INDEX")
local machine = cartesi.machine(snapshot, { htif = { no_console_putchar = true } })
assert(machine:read_reg("mcycle") == 0 and machine:read_reg("uarch_cycle") == 0, "snapshot must start at cycle zero")

if command == "template" then
    local proof = machine:get_proof(input_address, 7)
    io.write(cartesi.tojson({ templateRoot = hex(proof.root_hash), inputSiblings = siblings(proof) }), "\n")
    return
end

assert(command == "state" or command == "result" or command == "witness", "unknown trace command")
local index = math.tointeger(index_arg)
assert(index and index >= 0, "invalid transition index")
local input_file = assert(io.open(input_path, "rb"))
local input = input_file:read("a")
input_file:close()
assert(#input == 108, "expected the 108-byte RandomX input")
machine:write_memory(input_address, input)
local initial = command == "result" and hex(machine:get_root_hash()) or nil

local completed = machine:run(index >> micro_bits)
assert(completed == cartesi.BREAK_REASON_HALTED or completed == cartesi.BREAK_REASON_REACHED_TARGET_MCYCLE,
    "machine yielded or failed before the requested cycle")
local micro = index & micro_mask
if micro > 0 then
    local reached = machine:run_uarch(micro)
    assert(reached ~= cartesi.UARCH_BREAK_REASON_UARCH_CYCLE_OVERFLOW, "microcycle overflow")
end

local state = hex(machine:get_root_hash())
if command == "result" then
    assert(micro == 0 and completed == cartesi.BREAK_REASON_HALTED, "guest must halt within the configured trace length")
    local output = machine:read_memory(output_address, 64)
    assert(output:sub(33) == output_marker, "guest did not complete RandomX")
    io.write(cartesi.tojson({ initialState = initial, state = state, result = hex(output:sub(1, 32)),
        outputSiblings = siblings(machine:get_proof(output_address, 6)) }), "\n")
elseif command == "witness" then
    local chunks = {}
    encode_log(machine:log_step_uarch(), chunks)
    if micro == micro_mask then encode_log(machine:log_reset_uarch(), chunks) end
    io.write(cartesi.tojson({ state = state, nextState = hex(machine:get_root_hash()),
        witness = hex(table.concat(chunks)) }), "\n")
else
    io.write(cartesi.tojson({ state = state }), "\n")
end

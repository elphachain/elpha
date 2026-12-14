// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IRandomXTraceVerifier} from "./IRandomXTraceVerifier.sol";

interface ICartesiStep {
    function transitionState(bytes32 state, uint64 index, bytes calldata proof)
        external view returns (bytes32);
}

/// Uses a fixed single-run Cartesi machine and no CMIO inputs.
/// The only state change before step zero is a 108-byte write to the input drive.
contract CartesiRandomXVerifier is IRandomXTraceVerifier {
    uint64 public constant INPUT_ADDRESS = 0x100000000;
    uint64 public constant OUTPUT_ADDRESS = 0x200000000;
    bytes32 public constant OUTPUT_MARKER = bytes32("ELPHA_RANDOMX_RESULT_V1");
    uint8 private constant UARCH_CYCLE_BITS = 20;

    ICartesiStep public immutable machine;
    bytes32 public immutable machineCodeHash;
    bytes32 public immutable templateRoot;
    uint64 public immutable traceLength;
    bytes32[] private inputSiblings;

    error InvalidMachine();
    error InvalidInput();
    error InvalidProof();

    /// Input siblings are ordered from the 128-byte input region up to the machine root.
    constructor(ICartesiStep stepMachine, bytes32 expectedCodeHash, bytes32 pristineRoot,
        bytes32[] memory pristineInputSiblings, uint8 log2Cycles)
    {
        if (address(stepMachine).code.length == 0 || address(stepMachine).codehash != expectedCodeHash ||
            log2Cycles <= UARCH_CYCLE_BITS || log2Cycles > 62 || pristineInputSiblings.length != 57)
            revert InvalidMachine();
        bytes32 emptyWord = keccak256(abi.encode(bytes32(0)));
        bytes32 emptyPair = join(emptyWord, emptyWord);
        if (fold(join(emptyPair, emptyPair), INPUT_ADDRESS >> 7, pristineInputSiblings) != pristineRoot)
            revert InvalidProof();
        machine = stepMachine;
        machineCodeHash = expectedCodeHash;
        templateRoot = pristineRoot;
        inputSiblings = pristineInputSiblings;
        traceLength = uint64(1) << log2Cycles;
    }

    function initialState(bytes calldata input) external view returns (bytes32) {
        if (input.length != 108) revert InvalidInput();
        bytes32 firstHalf = join(keccak256(input[:32]), keccak256(input[32:64]));
        bytes32 secondHalf = join(keccak256(input[64:96]), keccak256(abi.encodePacked(input[96:], bytes20(0))));
        return fold(join(firstHalf, secondHalf), INPUT_ADDRESS >> 7, inputSiblings);
    }

    /// The machine writes the digest and completion marker into the first 64 bytes of its output drive.
    function verifyResult(bytes32 state, bytes32 result, bytes calldata outputProof) external pure returns (bool) {
        if (outputProof.length != 60 * 32) revert InvalidProof();
        bytes32[] memory siblings = abi.decode(outputProof, (bytes32[]));
        if (siblings.length != 58) revert InvalidProof();
        bytes32 output = join(keccak256(abi.encode(result)), keccak256(abi.encode(OUTPUT_MARKER)));
        return fold(output, OUTPUT_ADDRESS >> 6, siblings) == state;
    }

    function step(uint64 index, bytes32 beforeState, bytes calldata witness) external view returns (bytes32) {
        if (index >= traceLength || address(machine).codehash != machineCodeHash) revert InvalidMachine();
        return machine.transitionState(beforeState, index, witness);
    }

    function fold(bytes32 value, uint64 position, bytes32[] memory siblings) private pure returns (bytes32) {
        for (uint256 i; i < siblings.length; ++i) {
            value = (position & 1) == 0 ? join(value, siblings[i]) : join(siblings[i], value);
            position >>= 1;
        }
        return value;
    }

    function join(bytes32 left, bytes32 right) private pure returns (bytes32) {
        return keccak256(abi.encode(left, right));
    }
}

// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// A deterministic machine running a pinned RandomX rx/0 program.
/// Implementations must authenticate the initial program/input, terminal output and each step witness.
interface IRandomXTraceVerifier {
    function traceLength() external view returns (uint64);

    function initialState(bytes calldata input) external view returns (bytes32);

    function verifyResult(bytes32 state, bytes32 result, bytes calldata outputProof) external view returns (bool);

    /// Revert on invalid evidence. The index names the input state, starting at zero.
    function step(uint64 index, bytes32 beforeState, bytes calldata witness) external view returns (bytes32);
}

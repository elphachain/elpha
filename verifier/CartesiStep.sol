// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {AccessLogs} from "step/src/AccessLogs.sol";
import {Buffer} from "step/src/Buffer.sol";
import {MetaStep} from "step/src/MetaStep.sol";

/// Adapts Cartesi's compute-only microarchitecture step to a zero-based transition index.
contract CartesiStep {
    function transitionState(bytes32 state, uint64 index, bytes calldata proof) external pure returns (bytes32) {
        AccessLogs.Context memory access = AccessLogs.Context(state, Buffer.Context(proof, 0));
        MetaStep.step(uint256(index) + 1, access);
        return access.currentRootHash;
    }
}

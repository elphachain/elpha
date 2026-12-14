// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Elpha} from "./Elpha.sol";

/// Canonical input for the pinned RandomX rx/0 program: 32 seed bytes and the 76-byte mining header.
contract RandomXWork {
    bytes32 private constant WORK_DOMAIN = keccak256("ELPHA_RANDOMX_WORK_V5");
    bytes32 private constant NULL_RCT_HASH = keccak256(hex"00");

    error InvalidWorkTimestamp();

    function encode(Elpha.MinedBlock calldata work) external view returns (bytes memory) {
        bytes32 tip = keccak256(abi.encode(WORK_DOMAIN, block.chainid, msg.sender, work.height,
            work.parent, work.round, work.timestamp, work.target, work.seed, work.checkpoint, work.securityEpoch));
        bytes memory timestamp = varint(work.timestamp);
        if (timestamp.length != 5) revert InvalidWorkTimestamp();
        bytes32 key = keccak256(abi.encode(tip, work.miner));
        bytes32 coinbase = keccak256(abi.encodePacked(hex"020001ff", varint(work.height), hex"010002",
            key, hex"4301", key, hex"0220", work.salt));
        bytes32 root = keccak256(abi.encodePacked(coinbase, NULL_RCT_HASH, bytes32(0)));
        return abi.encodePacked(work.seed, hex"1010", timestamp, tip, work.nonce, root, hex"01");
    }

    function varint(uint64 value) private pure returns (bytes memory result) {
        bytes memory digits = new bytes(10);
        uint256 size;
        while (value > 127) {
            digits[size++] = bytes1(uint8(value & 127) | 128);
            value >>= 7;
        }
        digits[size++] = bytes1(uint8(value));
        assembly ("memory-safe") { mstore(digits, size) }
        return digits;
    }
}

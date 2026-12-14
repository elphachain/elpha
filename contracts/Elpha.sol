// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {HelperCommittee} from "./HelperCommittee.sol";

/// Elpha settles RandomX work certified by its helper committee on BNB Smart Chain.
contract Elpha is ERC20, HelperCommittee {
    uint256 public constant CAP = 700_000_000 ether;
    uint256 public constant BLOCK_REWARD = 300 ether;
    uint256 public constant MINER_REWARD = 150 ether;
    uint256 public constant HELPERS_REWARD = 110 ether;
    uint256 public constant CLEANER_REWARD = 40 ether;
    uint256 public constant HELPER_BOND = 10_000 ether;
    uint64 public constant HELPER_EXIT_DELAY = 7 days;
    uint64 public constant BOOTSTRAP_BLOCKS = 2_000;
    uint64 public constant TARGET_SECONDS = 120;
    uint64 public constant MIN_SECONDS = 15;
    uint64 public constant RETARGET_BLOCKS = 32;
    uint64 public constant SEED_BLOCKS = 64;
    uint64 public constant CHECKPOINT_BLOCKS = 32;
    uint64 public constant CONTROL_WINDOW = 30 minutes;
    uint64 public constant EASIEST_TARGET = type(uint64).max / 16;
    bytes32 public constant BLOCK_TYPEHASH = keccak256(
        "MinedBlock(uint64 height,bytes32 parent,uint64 round,uint64 timestamp,uint64 target,bytes32 seed,bytes32 checkpoint,uint64 securityEpoch,address miner,bytes32 salt,bytes4 nonce,bytes32 powHash)"
    );

    bytes32 public constant CHECKPOINT_TYPEHASH = keccak256(
        "ElphaCheckpoint(uint256 chainId,address settlement,uint64 height,bytes32 head,bytes32 previous,uint256 settlementBlock,bytes32 settlementParent,uint64 timestamp,uint64 nextTarget,bytes32 nextSeed,uint256 issued,bytes32 committee,uint64 epoch)"
    );
    bytes32 public constant CONTROL_TYPEHASH = keccak256(
        "MiningControl(uint64 nonce,bool pause,bytes32 checkpoint,uint64 validUntil)"
    );

    struct MinedBlock {
        uint64 height;
        bytes32 parent;
        uint64 round;
        uint64 timestamp;
        uint64 target;
        bytes32 seed;
        bytes32 checkpoint;
        uint64 securityEpoch;
        address miner;
        bytes32 salt;
        bytes4 nonce;
        bytes32 powHash;
    }

    struct Checkpoint {
        uint64 height;
        bytes32 head;
        bytes32 previous;
        uint256 settlementBlock;
        bytes32 settlementParent;
        uint64 timestamp;
        uint64 nextTarget;
        bytes32 nextSeed;
        uint256 issued;
        bytes32 committee;
        uint64 epoch;
        bytes32 digest;
    }

    struct MiningHeader {
        bytes32 id;
        uint64 timestamp;
        uint64 target;
        uint128 minerReward;
    }

    struct HelperBond {
        uint64 registeredAt;
        uint64 withdrawalAt;
    }

    struct MiningControl {
        uint64 nonce;
        bool pause;
        bytes32 checkpoint;
        uint64 validUntil;
    }

    mapping(uint64 => Checkpoint) public checkpoints;
    mapping(uint64 => MiningHeader) public miningHeaders;
    mapping(address => HelperBond) private helperBonds;
    address public immutable cleaner;
    uint64 public height;
    uint64 public target;
    uint64 public lastMinedAt;
    uint64 private retargetStartedAt;
    uint64 private roundStartedAt;
    uint64 private pausedAt;
    uint64 public checkpointHeight;
    uint64 public securityEpoch;
    bytes32 public checkpointHash;
    bytes32 public head;
    bytes32 public seed;

    error BadConfiguration();
    error MiningComplete();
    error BootstrapLimitReached();
    error StaleWork();
    error TooEarly();
    error BelowDifficulty();
    error MiningPaused();
    error InvalidMiningControl();
    error BondAlreadyRegistered();
    error InsufficientHelperBond(uint256 balance, uint256 required);
    error HelperBondRequired(address helper);
    error ActiveHelperBondLocked();
    error InvalidHelperExit();
    error HelperBondCoolingDown(uint64 withdrawalAt);
    error UseHelperRegistration();

    event HelperPaid(uint64 indexed height, address indexed helper, uint256 amount);
    event TargetChanged(uint64 indexed height, uint64 target);
    event CheckpointRecorded(uint64 indexed height, bytes32 indexed digest, bytes32 indexed head, bytes32 previous);
    event MiningControlChanged(uint64 indexed securityEpoch, bool paused, bytes32 indexed checkpoint);
    event HelperRegistered(address indexed helper, uint256 bond);
    event HelperExitRequested(address indexed helper, uint64 withdrawalAt);
    event HelperExitCancelled(address indexed helper);
    event HelperBondWithdrawn(address indexed helper, uint256 amount);
    event BlockMined(
        uint64 indexed height,
        bytes32 indexed blockId,
        address indexed miner,
        bytes32 powHash,
        uint64 timestamp,
        uint256 minerReward,
        uint256 helpersReward,
        uint256 cleanerReward
    );

    constructor(address cleanerAddress, address[] memory helpers, uint64 initialTarget)
        ERC20("Elpha", "ELPHA") HelperCommittee(helpers)
    {
        if (cleanerAddress == address(0) || cleanerAddress == address(this) || initialTarget == 0 || initialTarget > EASIEST_TARGET)
            revert BadConfiguration();
        cleaner = cleanerAddress;
        target = initialTarget;
        lastMinedAt = uint64(block.timestamp);
        retargetStartedAt = lastMinedAt;
        roundStartedAt = lastMinedAt;
        head = keccak256(abi.encode("ELPHA_GENESIS_V1", block.chainid, address(this)));
        seed = keccak256(abi.encode("ELPHA_RANDOMX_SEED_V1", head));
        miningHeaders[0] = MiningHeader(head, lastMinedAt, target, 0);
        recordCheckpoint();
    }

    function miningState() external view returns (
        uint64 nextHeight, bytes32 parent, uint64 round, uint64 miningTarget,
        bytes32 miningSeed, uint64 earliest, uint64 expires, uint256 remaining,
        uint64 recordedHeight, bytes32 checkpoint, uint64 controlNonce, bool paused,
        bytes32 committee, uint8 requiredHelpers, bool bootstrap, uint64 bootstrapRemaining
    ) {
        round = currentRound();
        return (height + 1, head, round, target, seed, roundStartedAt + MIN_SECONDS,
            roundStartedAt + (round + 1) * TARGET_SECONDS, CAP - totalSupply(),
            checkpointHeight, checkpointHash, securityEpoch, miningPaused(), committeeHash, quorum,
            bootstrapCommittee, bootstrapBlocksRemaining());
    }

    function bootstrapBlocksRemaining() public view returns (uint64) {
        return bootstrapCommittee && height < BOOTSTRAP_BLOCKS ? BOOTSTRAP_BLOCKS - height : 0;
    }

    function currentRound() public view returns (uint64) {
        uint64 nowAt = miningPaused() ? pausedAt : uint64(block.timestamp);
        return (nowAt - roundStartedAt) / TARGET_SECONDS;
    }

    function blockDigest(MinedBlock calldata work) public view returns (bytes32) {
        bytes32 body = keccak256(abi.encode(
            BLOCK_TYPEHASH, work.height, work.parent, work.round, work.timestamp, work.target,
            work.seed, work.checkpoint, work.securityEpoch, work.miner, work.salt, work.nonce, work.powHash
        ));
        return _hashTypedDataV4(body);
    }

    function powScore(bytes32 hash) public pure returns (uint64 score) {
        // XMRig's rx/0 submission threshold uses the last 64 bits read in little-endian order.
        for (uint256 i; i < 8; ++i) {
            score |= uint64(uint256(uint8(hash[24 + i])) << (8 * i));
        }
    }

    function miningPaused() public view returns (bool) {
        return pausedAt != 0;
    }

    function controlDigest(MiningControl calldata control) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(
            CONTROL_TYPEHASH, control.nonce, control.pause, control.checkpoint, control.validUntil
        )));
    }

    function setMiningControl(MiningControl calldata control, bytes[] calldata signatures) external {
        if (control.nonce != securityEpoch || control.checkpoint != checkpointHash ||
            control.pause == miningPaused() || control.validUntil < block.timestamp ||
            control.validUntil > block.timestamp + CONTROL_WINDOW) revert InvalidMiningControl();
        committeeSigners(controlDigest(control), signatures);
        ++securityEpoch;
        uint64 nowAt = uint64(block.timestamp);
        if (control.pause) {
            pausedAt = nowAt;
        } else {
            retargetStartedAt += nowAt - pausedAt;
            pausedAt = 0;
            roundStartedAt = nowAt;
        }
        emit MiningControlChanged(securityEpoch, control.pause, checkpointHash);
    }

    function finalize(MinedBlock calldata work, bytes[] calldata signatures) external virtual {
        validateWork(work);
        bytes32 id = blockDigest(work);
        mintWork(work, id, committeeSigners(id, signatures));
    }

    function validateWork(MinedBlock calldata work) internal view {
        if (miningPaused()) revert MiningPaused();
        if (bootstrapCommittee && bootstrapBlocksRemaining() == 0) revert BootstrapLimitReached();
        if (totalSupply() == CAP) revert MiningComplete();
        if (work.height != height + 1 || work.parent != head || work.round != currentRound() ||
            work.timestamp != roundStartedAt + work.round * TARGET_SECONDS || work.target != target || work.seed != seed || work.checkpoint != checkpointHash ||
            work.securityEpoch != securityEpoch || work.miner == address(0) || work.miner == address(this)) revert StaleWork();
        if (block.timestamp < roundStartedAt + MIN_SECONDS) revert TooEarly();
        if (powScore(work.powHash) >= target) revert BelowDifficulty();
    }

    function mintWork(MinedBlock calldata work, bytes32 id, address[] memory signers) internal {
        uint256 remaining = CAP - totalSupply();
        height = work.height;
        head = id;
        lastMinedAt = uint64(block.timestamp);
        roundStartedAt = lastMinedAt;
        if (height % SEED_BLOCKS == 0) {
            seed = keccak256(abi.encode("ELPHA_RANDOMX_SEED_V1", id));
        }
        if (height % RETARGET_BLOCKS == 0) adjustTarget();

        uint256 issued = remaining < BLOCK_REWARD ? remaining : BLOCK_REWARD;
        uint256 minerAmount = issued * MINER_REWARD / BLOCK_REWARD;
        uint256 helperAmount = issued * HELPERS_REWARD / BLOCK_REWARD;
        uint256 cleanerAmount = issued - minerAmount - helperAmount;
        miningHeaders[height] = MiningHeader(id, lastMinedAt, work.target, uint128(minerAmount));
        _mint(work.miner, minerAmount);
        uint256 each = helperAmount / signers.length;
        uint256 extra = helperAmount % signers.length;
        for (uint256 i; i < signers.length; ++i) {
            uint256 payment = each + (i < extra ? 1 : 0);
            _mint(signers[i], payment);
            emit HelperPaid(height, signers[i], payment);
        }
        _mint(cleaner, cleanerAmount);
        emit BlockMined(height, id, work.miner, work.powHash, lastMinedAt, minerAmount, helperAmount, cleanerAmount);
        if (height % CHECKPOINT_BLOCKS == 0 || issued == remaining) recordCheckpoint();
    }

    function helperRegistration(address helper) external view returns (
        uint256 bonded, uint64 registeredAt, uint64 withdrawalAt, bool active, bool eligible
    ) {
        HelperBond memory bond = helperBonds[helper];
        return (bond.registeredAt == 0 ? 0 : HELPER_BOND, bond.registeredAt, bond.withdrawalAt,
            isHelper[helper], bond.registeredAt != 0 && bond.withdrawalAt == 0);
    }

    function registerHelper() external {
        if (helperBonds[msg.sender].registeredAt != 0) revert BondAlreadyRegistered();
        uint256 balance = balanceOf(msg.sender);
        if (balance < HELPER_BOND) revert InsufficientHelperBond(balance, HELPER_BOND);
        helperBonds[msg.sender] = HelperBond(uint64(block.timestamp), 0);
        // Only explicit registrations may deposit tokens into the contract's bond escrow.
        super._update(msg.sender, address(this), HELPER_BOND);
        emit HelperRegistered(msg.sender, HELPER_BOND);
    }

    function requestHelperExit() external {
        if (isHelper[msg.sender]) revert ActiveHelperBondLocked();
        HelperBond storage bond = helperBonds[msg.sender];
        if (bond.registeredAt == 0 || bond.withdrawalAt != 0) revert InvalidHelperExit();
        bond.withdrawalAt = uint64(block.timestamp) + HELPER_EXIT_DELAY;
        emit HelperExitRequested(msg.sender, bond.withdrawalAt);
    }

    function cancelHelperExit() external {
        HelperBond storage bond = helperBonds[msg.sender];
        if (bond.withdrawalAt == 0) revert InvalidHelperExit();
        bond.withdrawalAt = 0;
        emit HelperExitCancelled(msg.sender);
    }

    function withdrawHelperBond() external {
        if (isHelper[msg.sender]) revert ActiveHelperBondLocked();
        uint64 withdrawalAt = helperBonds[msg.sender].withdrawalAt;
        if (withdrawalAt == 0) revert InvalidHelperExit();
        if (block.timestamp < withdrawalAt) revert HelperBondCoolingDown(withdrawalAt);
        delete helperBonds[msg.sender];
        _transfer(address(this), msg.sender, HELPER_BOND);
        emit HelperBondWithdrawn(msg.sender, HELPER_BOND);
    }

    function _update(address from, address to, uint256 amount) internal override {
        if (to == address(this)) revert UseHelperRegistration();
        super._update(from, to, amount);
    }

    function checkHelperBonds(address[] calldata helpers) internal view override {
        for (uint256 i; i < helpers.length; ++i) {
            HelperBond storage bond = helperBonds[helpers[i]];
            if (bond.registeredAt == 0 || bond.withdrawalAt != 0) revert HelperBondRequired(helpers[i]);
        }
    }

    function onCommitteeRotation() internal override {
        ++securityEpoch;
    }

    function recordCheckpoint() private {
        bytes32 previous = checkpointHash;
        bytes32 settlementParent = blockhash(block.number - 1);
        uint256 issued = totalSupply();
        bytes32 digest = keccak256(abi.encode(
            CHECKPOINT_TYPEHASH, block.chainid, address(this), height, head, previous,
            block.number, settlementParent, lastMinedAt, target, seed, issued, committeeHash, securityEpoch
        ));
        checkpoints[height] = Checkpoint(
            height, head, previous, block.number, settlementParent, lastMinedAt, target, seed, issued, committeeHash, securityEpoch, digest
        );
        checkpointHeight = height;
        checkpointHash = digest;
        emit CheckpointRecorded(height, digest, head, previous);
    }

    function adjustTarget() private {
        uint256 expected = uint256(RETARGET_BLOCKS) * TARGET_SECONDS;
        uint256 elapsed = lastMinedAt - retargetStartedAt;
        if (elapsed < expected / 4) elapsed = expected / 4;
        if (elapsed > expected * 4) elapsed = expected * 4;
        uint256 revised = uint256(target) * elapsed / expected;
        if (revised == 0) revised = 1;
        if (revised > EASIEST_TARGET) revised = EASIEST_TARGET;
        target = uint64(revised);
        retargetStartedAt = lastMinedAt;
        emit TargetChanged(height, target);
    }
}

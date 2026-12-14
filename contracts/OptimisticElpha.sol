// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Elpha} from "./Elpha.sol";
import {IRandomXTraceVerifier} from "./IRandomXTraceVerifier.sol";
import {RandomXWork} from "./RandomXWork.sol";

/// Experimental settlement contract. A claim's helper signatures authorize escrow, never minting.
contract OptimisticElpha is Elpha {
    bytes32 public constant CLAIM_TYPEHASH = keccak256(
        "RandomXClaim(uint256 claimId,bytes32 blockId,address proposer,bytes32 initialState,bytes32 finalState)"
    );

    enum ClaimStatus { None, Pending, Rejected, Settled, Stale, AwaitingTrace }
    enum Turn { None, Defender, Challenger, Step }

    struct Terms {
        uint96 claimBond;
        uint96 signerBond;
        uint96 challengeBond;
        uint32 traceWindow;
        uint32 challengeWindow;
        uint32 moveWindow;
    }

    struct Claim {
        address proposer;
        uint64 deadline;
        ClaimStatus status;
        uint32 openChallenges;
        uint64 epoch;
        bytes32 blockId;
        bytes32 result;
        bytes32 initialState;
        bytes32 finalState;
    }

    struct Challenge {
        bytes32 startState;
        bytes32 endState;
        bytes32 midpointState;
        uint64 lo;
        uint64 hi;
        uint64 deadline;
        Turn turn;
    }

    IRandomXTraceVerifier public immutable verifier;
    RandomXWork private immutable workEncoder;
    uint64 public immutable traceLength;
    uint96 public immutable claimBond;
    uint96 public immutable signerBond;
    uint96 public immutable challengeBond;
    uint32 private immutable traceWindow;
    uint32 private immutable challengeWindow;
    uint32 private immutable moveWindow;

    uint256 public activeClaim;
    uint256 private claimCount;
    uint256 public forfeited;
    mapping(uint256 => Claim) public claims;
    mapping(uint256 => address[]) private claimSigners;
    mapping(uint256 => mapping(address => Challenge)) public challenges;
    mapping(address => uint256) public signerStake;
    mapping(address => uint256) public credits;

    error UseOptimisticSettlement();
    error InvalidClaim();
    error ClaimPending();
    error InvalidChallenge();
    error InvalidTurn();
    error InvalidBond();
    error TransferFailed();

    event RandomXAnnounced(uint256 indexed claimId, bytes32 indexed blockId, address indexed proposer,
        bytes32 initialState, uint64 traceDeadline, bytes input, bytes32 result);
    event RandomXClaimed(uint256 indexed claimId, bytes32 finalState, uint64 challengeUntil, address[] signers);
    event ChallengeOpened(uint256 indexed claimId, address indexed challenger, uint64 deadline);
    event MidpointPosted(uint256 indexed claimId, address indexed challenger, uint64 index, bytes32 state);
    event IntervalSelected(uint256 indexed claimId, address indexed challenger, uint64 lo, uint64 hi, uint64 deadline);
    event ChallengeResolved(uint256 indexed claimId, address indexed challenger, bool claimRejected, uint256 reward);
    event ClaimClosed(uint256 indexed claimId, ClaimStatus status);

    constructor(address cleanerAddress, address[] memory helpers, uint64 initialTarget,
        IRandomXTraceVerifier stepVerifier, Terms memory terms) Elpha(cleanerAddress, helpers, initialTarget)
    {
        if (address(stepVerifier).code.length == 0 || terms.claimBond == 0 || terms.signerBond == 0 ||
            terms.challengeBond == 0 || terms.traceWindow == 0 || terms.challengeWindow == 0 || terms.moveWindow == 0)
            revert BadConfiguration();
        uint64 length = stepVerifier.traceLength();
        if (length == 0) revert BadConfiguration();
        verifier = stepVerifier;
        workEncoder = new RandomXWork();
        traceLength = length;
        claimBond = terms.claimBond;
        signerBond = terms.signerBond;
        challengeBond = terms.challengeBond;
        traceWindow = terms.traceWindow;
        challengeWindow = terms.challengeWindow;
        moveWindow = terms.moveWindow;
    }

    function finalize(MinedBlock calldata, bytes[] calldata) external pure override {
        revert UseOptimisticSettlement();
    }

    function randomXInput(MinedBlock calldata work) public view returns (bytes memory) {
        return workEncoder.encode(work);
    }

    function claimDigest(uint256 claimId, bytes32 endState) public view returns (bytes32) {
        Claim storage claim = claims[claimId];
        return _hashTypedDataV4(keccak256(abi.encode(CLAIM_TYPEHASH, claimId, claim.blockId, claim.proposer,
            claim.initialState, endState)));
    }

    function depositSignerStake() external payable {
        if (msg.value == 0) revert InvalidBond();
        signerStake[msg.sender] += msg.value;
    }

    function withdrawSignerStake(uint256 amount) external {
        if (amount == 0 || signerStake[msg.sender] < amount) revert InvalidBond();
        signerStake[msg.sender] -= amount;
        credits[msg.sender] += amount;
    }

    function withdrawCredit(address payable recipient) external {
        uint256 amount = credits[msg.sender];
        if (amount == 0 || recipient == address(0)) revert InvalidBond();
        credits[msg.sender] = 0;
        (bool delivered,) = recipient.call{value: amount}("");
        if (!delivered) revert TransferFailed();
    }

    function announce(MinedBlock calldata work) external payable returns (uint256 claimId) {
        if (msg.value != claimBond) revert InvalidBond();
        if (activeClaim != 0) revert ClaimPending();
        validateWork(work);
        bytes memory input = randomXInput(work);
        bytes32 startState = verifier.initialState(input);
        bytes32 blockId = blockDigest(work);
        claimId = ++claimCount;
        uint64 deadline = uint64(block.timestamp) + traceWindow;
        claims[claimId] = Claim(msg.sender, deadline, ClaimStatus.AwaitingTrace, 0, work.securityEpoch, blockId,
            work.powHash, startState, bytes32(0));
        activeClaim = claimId;
        emit RandomXAnnounced(claimId, blockId, msg.sender, startState, deadline, input, work.powHash);
    }

    function certifyClaim(uint256 claimId, bytes32 endState, bytes calldata outputProof, bytes[] calldata signatures) external {
        Claim storage claim = claims[claimId];
        if (claim.status != ClaimStatus.AwaitingTrace || claim.proposer != msg.sender || claim.epoch != securityEpoch ||
            block.timestamp >= claim.deadline || !verifier.verifyResult(endState, claim.result, outputProof)) revert InvalidClaim();
        address[] memory signers = committeeSigners(claimDigest(claimId, endState), signatures);
        for (uint256 i; i < signers.length; ++i) {
            uint256 available = signerStake[signers[i]];
            if (available < signerBond) revert InvalidBond();
            signerStake[signers[i]] = available - signerBond;
        }
        claimSigners[claimId] = signers;
        claim.status = ClaimStatus.Pending;
        claim.deadline = uint64(block.timestamp) + challengeWindow;
        claim.finalState = endState;
        emit RandomXClaimed(claimId, endState, claim.deadline, signers);
    }

    function closeAnnouncement(uint256 claimId) external {
        Claim storage claim = claims[claimId];
        bool stale = claim.epoch != securityEpoch;
        if (claim.status != ClaimStatus.AwaitingTrace || (!stale && block.timestamp < claim.deadline)) revert InvalidClaim();
        if (stale) credits[claim.proposer] += claimBond;
        else forfeited += claimBond;
        claim.status = stale ? ClaimStatus.Stale : ClaimStatus.Rejected;
        activeClaim = 0;
        emit ClaimClosed(claimId, claim.status);
    }

    function openChallenge(uint256 claimId) external payable {
        Claim storage claim = claims[claimId];
        if (msg.value != challengeBond) revert InvalidBond();
        if (claim.status != ClaimStatus.Pending || block.timestamp >= claim.deadline || msg.sender == claim.proposer ||
            challenges[claimId][msg.sender].deadline != 0) revert InvalidChallenge();
        uint64 deadline = uint64(block.timestamp) + moveWindow;
        challenges[claimId][msg.sender] = Challenge(claim.initialState, claim.finalState, bytes32(0), 0, traceLength,
            deadline, traceLength == 1 ? Turn.Step : Turn.Defender);
        ++claim.openChallenges;
        emit ChallengeOpened(claimId, msg.sender, deadline);
    }

    function postMidpoint(uint256 claimId, address challenger, bytes32 state) external {
        Claim storage claim = claims[claimId];
        Challenge storage challenge = challenges[claimId][challenger];
        checkTurn(claim, challenge, Turn.Defender);
        if (msg.sender != claim.proposer) revert InvalidTurn();
        challenge.midpointState = state;
        challenge.turn = Turn.Challenger;
        challenge.deadline = uint64(block.timestamp) + moveWindow;
        emit MidpointPosted(claimId, challenger, midpoint(challenge), state);
    }

    function selectInterval(uint256 claimId, bool disputeLeft) external {
        Claim storage claim = claims[claimId];
        Challenge storage challenge = challenges[claimId][msg.sender];
        checkTurn(claim, challenge, Turn.Challenger);
        uint64 mid = midpoint(challenge);
        if (disputeLeft) {
            challenge.hi = mid;
            challenge.endState = challenge.midpointState;
        } else {
            challenge.lo = mid;
            challenge.startState = challenge.midpointState;
        }
        challenge.turn = challenge.hi - challenge.lo == 1 ? Turn.Step : Turn.Defender;
        challenge.deadline = uint64(block.timestamp) + moveWindow;
        emit IntervalSelected(claimId, msg.sender, challenge.lo, challenge.hi, challenge.deadline);
    }

    function proveStep(uint256 claimId, address challenger, bytes calldata witness) external {
        Claim storage claim = claims[claimId];
        Challenge storage challenge = challenges[claimId][challenger];
        checkTurn(claim, challenge, Turn.Step);
        bytes32 actual = verifier.step(challenge.lo, challenge.startState, witness);
        resolveChallenge(claimId, challenger, actual != challenge.endState);
    }

    function resolveTimeout(uint256 claimId, address challenger) external {
        Claim storage claim = claims[claimId];
        Challenge storage challenge = challenges[claimId][challenger];
        Turn turn = challenge.turn;
        if (claim.status != ClaimStatus.Pending || turn == Turn.None || block.timestamp < challenge.deadline)
            revert InvalidTurn();
        resolveChallenge(claimId, challenger, turn != Turn.Challenger);
    }

    function refundSupersededChallenge(uint256 claimId) external {
        Challenge storage challenge = challenges[claimId][msg.sender];
        if (claims[claimId].status != ClaimStatus.Rejected || challenge.turn == Turn.None) revert InvalidChallenge();
        challenge.turn = Turn.None;
        --claims[claimId].openChallenges;
        credits[msg.sender] += challengeBond;
    }

    function settleClaim(uint256 claimId, MinedBlock calldata work) external {
        Claim storage claim = claims[claimId];
        if (claim.status != ClaimStatus.Pending || block.timestamp < claim.deadline || claim.openChallenges != 0 ||
            claim.blockId != blockDigest(work)) revert InvalidClaim();
        bool stale = work.securityEpoch != securityEpoch || work.parent != head || work.height != height + 1 || miningPaused();
        activeClaim = 0;
        claim.status = stale ? ClaimStatus.Stale : ClaimStatus.Settled;
        address[] memory signers = claimSigners[claimId];
        delete claimSigners[claimId];
        for (uint256 i; i < signers.length; ++i) signerStake[signers[i]] += signerBond;
        credits[claim.proposer] += claimBond;
        if (!stale) mintWork(work, claim.blockId, signers);
        emit ClaimClosed(claimId, claim.status);
    }

    function checkTurn(Claim storage claim, Challenge storage challenge, Turn turn) private view {
        if (claim.status != ClaimStatus.Pending || challenge.turn != turn || block.timestamp >= challenge.deadline)
            revert InvalidTurn();
    }

    function midpoint(Challenge storage challenge) private view returns (uint64) {
        return challenge.lo + (challenge.hi - challenge.lo) / 2;
    }

    function resolveChallenge(uint256 claimId, address challenger, bool rejected) private {
        Claim storage claim = claims[claimId];
        challenges[claimId][challenger].turn = Turn.None;
        --claim.openChallenges;
        uint256 reward;
        if (rejected) {
            claim.status = ClaimStatus.Rejected;
            activeClaim = 0;
            uint256 slashed = uint256(claimBond) + claimSigners[claimId].length * signerBond;
            delete claimSigners[claimId];
            reward = slashed / 2;
            forfeited += slashed - reward;
            credits[challenger] += uint256(challengeBond) + reward;
            emit ClaimClosed(claimId, ClaimStatus.Rejected);
        } else {
            credits[claim.proposer] += challengeBond;
        }
        emit ChallengeResolved(claimId, challenger, rejected, reward);
    }
}

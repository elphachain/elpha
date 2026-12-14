// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";

/// Quorum-governed helper membership. There is no privileged rotation key.
abstract contract HelperCommittee is EIP712 {
    uint64 public constant ROTATION_DELAY = 1 days;
    uint64 public constant ROTATION_WINDOW = 7 days;
    uint64 public constant ROTATION_SIGNING_WINDOW = 30 minutes;
    bytes32 public constant ROTATION_TYPEHASH = keccak256(
        "CommitteeRotation(uint64 nonce,bytes32 currentCommittee,bytes32 nextCommittee,uint64 validUntil)"
    );
    bytes32 public constant APPROVAL_TYPEHASH = keccak256(
        "CommitteeApproval(uint64 nonce,bytes32 currentCommittee,bytes32 nextCommittee,uint64 readyAt,uint64 expiresAt,bool accept)"
    );

    struct CommitteeRotation {
        uint64 nonce;
        bytes32 currentCommittee;
        bytes32 nextCommittee;
        uint64 validUntil;
    }

    struct PendingCommittee {
        uint64 nonce;
        bytes32 commitment;
        uint64 readyAt;
        uint64 expiresAt;
    }

    mapping(address => bool) public isHelper;
    address[] private members;
    bytes32 public committeeHash;
    uint8 public helperCount;
    uint8 public quorum;
    uint64 public rotationNonce;
    bool public bootstrapCommittee = true;
    PendingCommittee public pendingCommittee;

    error InvalidCommittee();
    error InvalidRotation();
    error RotationNotReady();

    event HelperConfigured(address indexed helper);
    event CommitteeScheduled(uint64 indexed nonce, bytes32 indexed nextCommittee, uint64 readyAt, uint64 expiresAt, address[] helpers);
    event CommitteeCancelled(uint64 indexed nonce, bytes32 indexed nextCommittee);
    event CommitteeActivated(uint64 indexed nonce, bytes32 indexed previousCommittee, bytes32 indexed newCommittee);
    event BondedCommitteeActivated(bytes32 indexed committee);

    constructor(address[] memory helpers) EIP712("Elpha Mining", "5") {
        installCommittee(helpers, validateCommittee(helpers));
    }

    function activeHelpers() external view returns (address[] memory) {
        return members;
    }

    function rotationDigest(CommitteeRotation calldata request) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(
            ROTATION_TYPEHASH, request.nonce, request.currentCommittee, request.nextCommittee, request.validUntil
        )));
    }

    function committeeApprovalDigest(bool accept) public view returns (bytes32) {
        PendingCommittee memory pending = pendingCommittee;
        return _hashTypedDataV4(keccak256(abi.encode(
            APPROVAL_TYPEHASH, pending.nonce, committeeHash, pending.commitment,
            pending.readyAt, pending.expiresAt, accept
        )));
    }

    function scheduleCommittee(CommitteeRotation calldata request, address[] calldata helpers, bytes[] calldata signatures) external {
        bytes32 proposed = validateCommittee(helpers);
        if ((pendingCommittee.readyAt != 0 && block.timestamp <= pendingCommittee.expiresAt) ||
            request.nonce != rotationNonce || request.currentCommittee != committeeHash ||
            request.nextCommittee != proposed || (proposed == committeeHash && !bootstrapCommittee) ||
            request.validUntil < block.timestamp || request.validUntil > block.timestamp + ROTATION_SIGNING_WINDOW)
            revert InvalidRotation();
        checkHelperBonds(helpers);
        committeeSigners(rotationDigest(request), signatures);
        uint64 readyAt = uint64(block.timestamp) + ROTATION_DELAY;
        uint64 expiresAt = readyAt + ROTATION_WINDOW;
        pendingCommittee = PendingCommittee(rotationNonce, proposed, readyAt, expiresAt);
        emit CommitteeScheduled(rotationNonce++, proposed, readyAt, expiresAt, helpers);
    }

    function cancelCommittee(bytes[] calldata signatures) external {
        PendingCommittee memory pending = liveProposal();
        committeeSigners(committeeApprovalDigest(false), signatures);
        delete pendingCommittee;
        emit CommitteeCancelled(pending.nonce, pending.commitment);
    }

    function activateCommittee(address[] calldata helpers, bytes[] calldata signatures) external {
        PendingCommittee memory pending = liveProposal();
        if (block.timestamp < pending.readyAt) revert RotationNotReady();
        if (validateCommittee(helpers) != pending.commitment) revert InvalidRotation();
        checkHelperBonds(helpers);
        address[] memory signers = orderedSigners(committeeApprovalDigest(true), signatures, helpers.length);
        uint256 next;
        for (uint256 i; i < signers.length; ++i) {
            while (next < helpers.length && helpers[next] < signers[i]) ++next;
            if (next == helpers.length || helpers[next] != signers[i]) revert InvalidCommittee();
        }
        bytes32 previous = committeeHash;
        delete pendingCommittee;
        installCommittee(helpers, pending.commitment);
        if (bootstrapCommittee) {
            bootstrapCommittee = false;
            emit BondedCommitteeActivated(committeeHash);
        }
        onCommitteeRotation();
        emit CommitteeActivated(pending.nonce, previous, committeeHash);
    }

    function liveProposal() private view returns (PendingCommittee memory pending) {
        pending = pendingCommittee;
        if (pending.readyAt == 0 || block.timestamp > pending.expiresAt) revert InvalidRotation();
    }

    function committeeSigners(bytes32 digest, bytes[] calldata signatures) internal view returns (address[] memory signers) {
        signers = orderedSigners(digest, signatures, helperCount);
        for (uint256 i; i < signers.length; ++i) {
            if (!isHelper[signers[i]]) revert InvalidCommittee();
        }
    }

    function orderedSigners(bytes32 digest, bytes[] calldata signatures, uint256 count) private pure returns (address[] memory signers) {
        if (signatures.length < quorumFor(count) || signatures.length > count) revert InvalidCommittee();
        signers = new address[](signatures.length);
        address previous;
        for (uint256 i; i < signatures.length; ++i) {
            address signer = ECDSA.recover(digest, signatures[i]);
            if (signer <= previous) revert InvalidCommittee();
            signers[i] = signer;
            previous = signer;
        }
    }

    function validateCommittee(address[] memory helpers) private view returns (bytes32) {
        if (helpers.length < 4 || helpers.length > 16) revert InvalidCommittee();
        address previous;
        for (uint256 i; i < helpers.length; ++i) {
            if (helpers[i] <= previous || helpers[i] == address(this)) revert InvalidCommittee();
            previous = helpers[i];
        }
        return keccak256(abi.encode(helpers));
    }

    function installCommittee(address[] memory helpers, bytes32 commitment) private {
        for (uint256 i; i < members.length; ++i) delete isHelper[members[i]];
        members = helpers;
        for (uint256 i; i < helpers.length; ++i) {
            isHelper[helpers[i]] = true;
            emit HelperConfigured(helpers[i]);
        }
        committeeHash = commitment;
        helperCount = uint8(helpers.length);
        quorum = uint8(quorumFor(helpers.length));
    }

    function quorumFor(uint256 count) private pure returns (uint256) {
        return count * 2 / 3 + 1;
    }

    function checkHelperBonds(address[] calldata helpers) internal view virtual;

    function onCommitteeRotation() internal virtual;
}

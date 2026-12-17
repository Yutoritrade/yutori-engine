// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {HyperCore} from "./HyperCore.sol";
import {YutoriBook} from "./YutoriBook.sol";

/// @title  An option given as a gift
/// @notice One gift: a box that owns one account on the book. The giver funds the account on
///         Hyperliquid and opens an option in it; whoever holds the gift link claims the box, and
///         from then on only they can close the option and take the money out, to themselves.
///         The link carries a one-time key (`claimKey`); a claim is that key's signature over the
///         claimer's own address, so a claim seen in the mempool cannot be redirected.
///         Once its option is open the gift is given for good: the giver can no longer cancel or
///         replace the link, close the option or take any money out. Until then (made, maybe funded,
///         not opened) it is still the giver's.
/// @dev    The book sees the box as the account's and the option's owner. One option per gift,
///         opened by the giver before the claim (whose fuel the engine charges: `payer`). Only the
///         holder closes it early; the keeper closes it at expiry or at its floor, as any option.
contract GiftBox {
    YutoriBook public book;
    GiftFactory public factory;
    address public giver;
    /// The address of the one-time key in the gift link; zero once claimed or cancelled.
    address public claimKey;
    /// Who claimed it; zero until then.
    address public holder;
    address public account;
    /// Options opened in this gift, oldest first.
    uint256[] internal _options;

    error Initialized();
    error NotController();
    error NotGiver();
    error Claimed();
    error NotClaimable();
    error BadClaim();
    error WrongAccount();
    error Given();
    error NotAll();

    event Opened(uint256 indexed id);
    event GiftClaimed(address indexed holder);
    event Cancelled();
    event Relinked(address claimKey);

    /// The implementation is never a gift itself: only its clones are.
    constructor() {
        giver = address(0xdead);
    }

    function init(YutoriBook book_, address giver_, address claimKey_) external {
        if (giver != address(0)) revert Initialized();
        book = book_;
        factory = GiftFactory(msg.sender);
        giver = giver_;
        claimKey = claimKey_;
        account = book_.newAccount();
    }

    /// Who acts for the gift now: the holder once claimed, until then the giver.
    function controller() public view returns (address) {
        return holder != address(0) ? holder : giver;
    }

    /// Whose fuel runs the gift's options: always the giver (they opened them).
    function payer() external view returns (address) {
        return giver;
    }

    function options() external view returns (uint256[] memory) {
        return _options;
    }

    modifier onlyController() {
        if (msg.sender != controller()) revert NotController();
        _;
    }

    // ── the giver, before the claim ──────────────────────────────────────────

    /// Open an option in the gift's account (funded on Hyperliquid first, as any account).
    function open(YutoriBook.OpenArgs calldata a) external returns (uint256 id) {
        if (msg.sender != giver) revert NotGiver();
        if (holder != address(0)) revert Claimed();
        if (a.account != account) revert WrongAccount();
        if (_options.length != 0) revert Given();
        id = book.open(a);
        _options.push(id);
        emit Opened(id);
    }

    /// Take the link back before the option opens: the gift stays the giver's.
    function cancel() external {
        if (msg.sender != giver) revert NotGiver();
        if (_options.length != 0) revert Given();
        if (holder != address(0) || claimKey == address(0)) revert NotClaimable();
        claimKey = address(0);
        emit Cancelled();
    }

    /// A new link for a gift not opened yet (the old one lost, or cancelled): the old link claims nothing
    /// after. Once opened the link is final: a new one would let the giver claim the gift back.
    function relink(address claimKey_) external {
        if (msg.sender != giver) revert NotGiver();
        if (_options.length != 0) revert Given();
        if (holder != address(0)) revert Claimed();
        if (claimKey_ == address(0)) revert BadClaim();
        claimKey = claimKey_;
        emit Relinked(claimKey_);
    }

    // ── the claim ────────────────────────────────────────────────────────────

    /// What the link's key signs (EIP-191) to give the gift to `to`.
    function claimDigest(address to) public view returns (bytes32) {
        return MessageHashUtils.toEthSignedMessageHash(keccak256(abi.encode("yutori gift", block.chainid, address(this), to)));
    }

    /// Anyone may send it; the gift goes to `to`, as the link's key signed.
    function claim(address to, bytes calldata signature) external {
        if (holder != address(0) || claimKey == address(0)) revert NotClaimable();
        if (to == address(0) || to == address(this)) revert BadClaim();
        (address signer, ECDSA.RecoverError err, ) = ECDSA.tryRecover(claimDigest(to), signature);
        if (err != ECDSA.RecoverError.NoError || signer != claimKey) revert BadClaim();
        holder = to;
        claimKey = address(0);
        factory.noteClaim(to);
        emit GiftClaimed(to);
    }

    // ── the owner's calls on the book ────────────────────────────────────────

    /// An early close is the holder's alone (the giver's option is given; at expiry the keeper closes it).
    function close(uint256 id) external {
        if (msg.sender != holder || holder == address(0)) revert NotController();
        book.close(id);
    }

    function forceSettle(uint256 id) external {
        if (msg.sender != holder || holder == address(0)) revert NotController();
        book.forceSettle(id);
    }

    /// Money leaves the account only to the controller. Once claimed anyone may send it (the engine
    /// does, so a holder new to HyperEVM needs no gas): it can only ever reach the holder. Anyone but
    /// the holder takes it all at once (perps and spot, within $1), so nobody can hold the account
    /// busy with withdrawals of a few cents.
    /// Before the claim only the giver, and only while nothing is opened: after that the money waits for the holder.
    function withdraw(uint32 dex, uint256 amount) external {
        if (holder == address(0) && (msg.sender != giver || _options.length != 0)) revert NotController();
        if (holder != address(0) && msg.sender != holder) {
            int256 total = book.totalOf(account, 0);
            if (dex != HyperCore.SPOT_DEX || int256(amount) + 1e6 < total) revert NotAll();
        }
        book.withdraw(account, dex, amount, controller());
    }

    function forget(uint256 index) external onlyController {
        book.forget(account, index);
    }
}

/// @title  Makes gift boxes and keeps the list
/// @notice No owner. Each gift is a fresh clone of one GiftBox; the engine and the site know a gift
///         by `isGift`, a giver's gifts by `giftsBy`, a holder's by `giftsTo`.
contract GiftFactory {
    YutoriBook public immutable book;
    address public immutable boxImpl;
    mapping(address => bool) public isGift;
    mapping(address => address[]) internal _by;
    mapping(address => address[]) internal _to;

    error NotGift();

    event GiftCreated(address indexed box, address indexed giver, address account, address claimKey);
    event GiftClaimed(address indexed box, address indexed holder);

    constructor(YutoriBook book_) {
        book = book_;
        boxImpl = address(new GiftBox());
    }

    /// A new gift for the caller; `claimKey` is the address of the link's one-time key.
    function create(address claimKey) external returns (GiftBox box) {
        if (claimKey == address(0)) revert GiftBox.BadClaim();
        box = GiftBox(Clones.clone(boxImpl));
        isGift[address(box)] = true;
        box.init(book, msg.sender, claimKey);
        _by[msg.sender].push(address(box));
        emit GiftCreated(address(box), msg.sender, box.account(), claimKey);
    }

    /// A box tells it who claimed it (for `giftsTo`).
    function noteClaim(address holder) external {
        if (!isGift[msg.sender]) revert NotGift();
        _to[holder].push(msg.sender);
        emit GiftClaimed(msg.sender, holder);
    }

    function giftsBy(address giver) external view returns (address[] memory) {
        return _by[giver];
    }

    function giftsTo(address holder) external view returns (address[] memory) {
        return _to[holder];
    }
}

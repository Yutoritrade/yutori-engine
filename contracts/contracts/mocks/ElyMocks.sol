// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Hop, PoolKey, SwapParams, V4} from "../elysium/V4.sol";

/// A plain token with any decimals and a free mint (tests).
contract MockToken is ERC20 {
    uint8 private immutable _dec;

    constructor(string memory name_, uint8 dec_) ERC20(name_, name_) {
        _dec = dec_;
    }

    function decimals() public view override returns (uint8) {
        return _dec;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/**
 * A stand-in for the v4 PoolManager (tests): pools at a price the test sets, filled at that price
 * less the pool's fee, with v4's flash accounting (every coin owed or due must net to zero by the
 * end of `unlock`). `extsload` serves each pool's Slot0 at the slot the real one keeps it.
 */
contract MockV4 {
    mapping(bytes32 => bytes32) internal _slots;
    mapping(bytes32 => uint256) public feeBps; // by pool id
    mapping(bytes32 => uint256) public shortBps; // takes this much less input than asked (a price limit hit)
    mapping(bytes32 => uint256) public skimBps; // pays out this much less (a hook's cut)
    mapping(address => int256) internal _delta;
    address[] internal _touched;
    address internal _synced;
    uint256 internal _syncedBalance;
    bool internal _unlocked;

    error NotSettled(address currency, int256 delta);

    receive() external payable {}

    function setPrice(PoolKey calldata key, uint160 sqrtPriceX96) external {
        bytes32 slot = keccak256(abi.encode(V4.id(key), V4.POOLS_SLOT));
        _slots[slot] = bytes32(uint256(sqrtPriceX96) | (uint256(1) << 200)); // something in the upper bits, as a real Slot0
    }

    function setFee(PoolKey calldata key, uint256 bps) external {
        feeBps[V4.id(key)] = bps;
    }

    function setShort(PoolKey calldata key, uint256 bps) external {
        shortBps[V4.id(key)] = bps;
    }

    function setSkim(PoolKey calldata key, uint256 bps) external {
        skimBps[V4.id(key)] = bps;
    }

    function extsload(bytes32 slot) external view returns (bytes32) {
        return _slots[slot];
    }

    function unlock(bytes calldata data) external returns (bytes memory ret) {
        require(!_unlocked, "locked");
        _unlocked = true;
        (bool ok, bytes memory r) = msg.sender.call(abi.encodeWithSignature("unlockCallback(bytes)", data));
        if (!ok) {
            assembly {
                revert(add(r, 32), mload(r))
            }
        }
        ret = abi.decode(r, (bytes));
        for (uint256 i; i < _touched.length; i++) {
            int256 d = _delta[_touched[i]];
            if (d != 0) revert NotSettled(_touched[i], d);
        }
        delete _touched;
        _unlocked = false;
    }

    function _account(address c, int256 d) internal {
        if (_delta[c] == 0) _touched.push(c);
        _delta[c] += d;
    }

    function swap(PoolKey memory key, SwapParams memory p, bytes calldata) external returns (int256) {
        require(_unlocked, "not unlocked");
        require(p.amountSpecified < 0, "exact in only");
        bytes32 pid = V4.id(key);
        uint256 sp = uint160(uint256(_slots[keccak256(abi.encode(pid, V4.POOLS_SLOT))]));
        require(sp != 0, "no pool");
        uint256 amountIn = uint256(-p.amountSpecified);
        amountIn -= (amountIn * shortBps[pid]) / 10_000;
        uint256 price = V4.mulDiv(sp, sp, 1 << 64); // currency1 per currency0, Q128
        uint256 out = p.zeroForOne ? V4.mulDiv(amountIn, price, V4.Q128) : V4.mulDiv(amountIn, V4.Q128, price);
        out -= (out * (feeBps[pid] + skimBps[pid])) / 10_000;
        int128 a0;
        int128 a1;
        if (p.zeroForOne) {
            a0 = -int128(int256(amountIn));
            a1 = int128(int256(out));
            _account(key.currency0, -int256(amountIn));
            _account(key.currency1, int256(out));
        } else {
            a1 = -int128(int256(amountIn));
            a0 = int128(int256(out));
            _account(key.currency1, -int256(amountIn));
            _account(key.currency0, int256(out));
        }
        return (int256(a0) << 128) | int256(uint256(uint128(a1)));
    }

    function sync(address currency) external {
        _synced = currency;
        _syncedBalance = currency == address(0) ? 0 : IERC20(currency).balanceOf(address(this));
    }

    function settle() external payable returns (uint256 paid) {
        address c = _synced;
        if (c == address(0)) {
            paid = msg.value;
        } else {
            paid = IERC20(c).balanceOf(address(this)) - _syncedBalance;
        }
        _account(c, int256(paid));
        _synced = address(0);
    }

    function take(address currency, address to, uint256 amount) external {
        _account(currency, -int256(amount));
        if (currency == address(0)) {
            (bool ok,) = to.call{value: amount}("");
            require(ok);
        } else {
            IERC20(currency).transfer(to, amount);
        }
    }
}

interface IRouteFeed {
    function route(uint32 id) external view returns (Hop[] memory);
}

interface IPM {
    function unlock(bytes calldata data) external returns (bytes memory);
    function swap(PoolKey memory key, SwapParams memory params, bytes calldata hookData) external returns (int256 delta);
    function sync(address currency) external;
    function settle() external payable returns (uint256 paid);
    function take(address currency, address to, uint256 amount) external;
}

/// Swaps any amount along a feed's route, either way, for whoever calls (fork rehearsals: a big
/// trade that pushes the pools, to see the feed and the book hold).
contract RouteSwapper {
    IPM public immutable pm;
    IRouteFeed public immutable feed;

    constructor(IPM pm_, IRouteFeed feed_) {
        pm = pm_;
        feed = feed_;
    }

    function swap(uint32 id, bool buy, uint256 amountIn) external returns (uint256 out) {
        out = abi.decode(pm.unlock(abi.encode(id, buy, amountIn, msg.sender)), (uint256));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        require(msg.sender == address(pm));
        (uint32 id, bool buy, uint256 amountIn, address who) = abi.decode(data, (uint32, bool, uint256, address));
        Hop[] memory hops = feed.route(id);
        uint256 n = hops.length;
        uint256 amount = amountIn;
        address coinIn;
        address coinOut;
        for (uint256 i; i < n; i++) {
            Hop memory h = hops[buy ? n - 1 - i : i];
            bool z = buy ? !h.zeroForOne : h.zeroForOne;
            int256 delta = pm.swap(h.key, SwapParams(z, -int256(amount), z ? V4.MIN_SQRT_PRICE_PLUS_ONE : V4.MAX_SQRT_PRICE_MINUS_ONE), "");
            int128 got = z ? int128(delta) : int128(delta >> 128);
            if (i == 0) coinIn = z ? h.key.currency0 : h.key.currency1;
            coinOut = z ? h.key.currency1 : h.key.currency0;
            amount = uint256(uint128(got));
        }
        pm.sync(coinIn);
        IERC20(coinIn).transferFrom(who, address(pm), amountIn);
        pm.settle();
        pm.take(coinOut, who, amount);
        return abi.encode(amount);
    }
}

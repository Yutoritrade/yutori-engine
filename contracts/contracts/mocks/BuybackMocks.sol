// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {PoolKey, SwapParams} from "../YutoriBuyBurn.sol";

interface IUnlockCallback {
    function unlockCallback(bytes calldata data) external returns (bytes memory);
}

interface IMintable {
    function transfer(address to, uint256 amount) external returns (bool);
}

/// A Safe for tests: owners are left out; modules are enabled by the test, and a module's call is
/// made from the Safe's own address, as Safe's `execTransactionFromModule` does.
contract MockSafe {
    mapping(address => bool) public isModuleEnabled;

    function enableModule(address m) external {
        isModuleEnabled[m] = true;
    }

    function disableModule(address m) external {
        isModuleEnabled[m] = false;
    }

    function execTransactionFromModule(address to, uint256 value, bytes calldata data, uint8 operation) external returns (bool ok) {
        require(isModuleEnabled[msg.sender], "GS104");
        require(operation == 0, "call only");
        (ok,) = to.call{value: value}(data);
    }
}

/// A v4 PoolManager for tests: one pool, native HYPE in, tokens out at `rate` per HYPE (1e18),
/// less a hook's cut of `hookBps`. It holds tokens to pay out and checks that the caller settles
/// what it owes before the lock ends, as the real one does.
contract MockPoolManager {
    uint256 public rate = 1000e18; // tokens per HYPE, 1e18
    uint256 public hookBps;
    bytes32 public lastId;
    int256 private owedHype; // what the locker still has to pay
    int256 private owedTokens; // what the locker may still take
    bool private unlocked;
    address public token;

    constructor(address token_) {
        token = token_;
    }

    function set(uint256 rate_, uint256 hookBps_) external {
        rate = rate_;
        hookBps = hookBps_;
    }

    function unlock(bytes calldata data) external returns (bytes memory out) {
        unlocked = true;
        out = IUnlockCallback(msg.sender).unlockCallback(data);
        require(owedHype == 0 && owedTokens == 0, "CurrencyNotSettled");
        unlocked = false;
    }

    function swap(PoolKey memory key, SwapParams memory p, bytes calldata) external returns (int256) {
        require(unlocked, "locked");
        require(key.currency0 == address(0) && key.currency1 == token && p.zeroForOne && p.amountSpecified < 0, "bad swap");
        lastId = keccak256(abi.encode(key));
        uint256 inHype = uint256(-p.amountSpecified);
        uint256 out = (inHype * rate) / 1e18;
        out -= (out * hookBps) / 10_000;
        owedHype += int256(inHype);
        owedTokens += int256(out);
        return (int256(-int128(int256(inHype))) << 128) | int256(uint256(uint128(int128(int256(out)))));
    }

    function settle() external payable returns (uint256) {
        owedHype -= int256(msg.value);
        return msg.value;
    }

    function take(address currency, address to, uint256 amount) external {
        require(currency == token, "currency");
        owedTokens -= int256(amount);
        IMintable(token).transfer(to, amount);
    }
}

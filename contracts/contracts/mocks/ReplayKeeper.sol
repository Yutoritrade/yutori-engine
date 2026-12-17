// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {YutoriBook} from "../onchain/YutoriBook.sol";
import {MockHyperCore, FixedVolPricing, MOCK_CORE} from "./MockHyperCore.sol";

/// Replay driver (test/Replay.ts): one call is one keeper tick on one market. It sets the mock's
/// price, opens the options asked for, then does what a keeper does for every live option
/// (rebalance; close once Closing; observe when asked), and lets HyperCore fill what was sent.
/// It owns every account it opens, so it is also each option's owner: it never calls close on an
/// Active option, which would be an early close.
contract ReplayKeeper {
    MockHyperCore internal constant core = MockHyperCore(MOCK_CORE);
    YutoriBook public immutable book;
    FixedVolPricing public immutable pricing;
    address public immutable hedge;
    uint32 public immutable marketId;
    uint32 public immutable readId;
    uint8 public immutable lev; // what BookOps.required divides the notional by

    struct Req {
        bool isCall;
        uint256 moneyness;
        uint64 term;
        uint256 vol;
        uint256 budget;
        uint32 tag;
    }

    uint256[] public live;
    address internal spare; // an account whose open failed, used for the next one
    mapping(uint256 => uint64) public closedAt;
    mapping(uint256 => uint32) public closeCalls; // close calls made while Closing
    // what reverted, by call: 0 rebalance, 1 close, 2 observe
    mapping(uint8 => mapping(bytes4 => uint256)) public errs;
    uint256 public ticks;

    event OpenTried(uint32 indexed tag, uint256 id, bytes4 err);

    constructor(YutoriBook book_, FixedVolPricing pricing_, address hedge_, uint32 marketId_, uint32 readId_, uint8 lev_) {
        book = book_;
        pricing = pricing_;
        hedge = hedge_;
        marketId = marketId_;
        readId = readId_;
        lev = lev_;
    }

    function liveCount() external view returns (uint256) {
        return live.length;
    }

    function tick(uint64 px, bool obs, Req[] calldata reqs) external {
        ticks++;
        core.setPx(readId, px, px);
        for (uint256 r; r < reqs.length; r++) _open(reqs[r]);
        uint256 n = live.length;
        uint256 i;
        while (i < n) {
            if (_keep(live[i], obs)) {
                live[i] = live[n - 1];
                live.pop();
                n--;
            } else {
                i++;
            }
        }
        core.process();
    }

    function _open(Req calldata q) private {
        pricing.set(q.vol, 1e18);
        address acct = spare;
        if (acct == address(0)) {
            acct = book.newAccount();
            // budget·1.05 plus the largest hedge's margin, and a little over
            uint256 maxX = book.market(marketId).maxSizeX;
            core.fund(acct, 0, int256((q.budget * 105) / 100 + (maxX * q.budget) / lev + 5e6));
        }
        YutoriBook.OpenArgs memory a = YutoriBook.OpenArgs(acct, marketId, q.isCall, q.moneyness, uint64(block.timestamp) + q.term, q.budget, address(pricing), hedge, false, 0);
        try book.open(a) returns (uint256 id) {
            spare = address(0);
            live.push(id);
            emit OpenTried(q.tag, id, bytes4(0));
        } catch (bytes memory e) {
            spare = acct;
            emit OpenTried(q.tag, type(uint256).max, _sel(e));
        }
    }

    /// One keeper visit. True once the option is settled (or void) and needs no more visits.
    function _keep(uint256 id, bool obs) private returns (bool) {
        try book.rebalance(id) {
            return false;
        } catch (bytes memory e) {
            bytes4 s = _sel(e);
            if (s == YutoriBook.NothingToDo.selector || s == YutoriBook.InFlight.selector) {
                if (s == YutoriBook.InFlight.selector) errs[0][s]++;
                if (obs) {
                    try book.observe(id) {} catch (bytes memory e2) {
                        errs[2][_sel(e2)]++;
                    }
                }
                return false;
            }
            if (s != YutoriBook.NotActive.selector) {
                errs[0][s]++; // NoPrice, PriceGap, LowGas, anything else
                return false;
            }
        }
        // Closing (or already done): push the close on.
        closeCalls[id]++;
        try book.close(id) {} catch (bytes memory e3) {
            bytes4 s3 = _sel(e3);
            if (s3 != YutoriBook.NotActive.selector) errs[1][s3]++;
        }
        YutoriBook.Status st = book.option(id).status;
        if (st == YutoriBook.Status.Closed || st == YutoriBook.Status.Void) {
            closedAt[id] = uint64(block.timestamp);
            return true;
        }
        return false;
    }

    function _sel(bytes memory e) private pure returns (bytes4 s) {
        if (e.length < 4) return bytes4(0xffffffff);
        assembly ("memory-safe") {
            s := mload(add(e, 32))
        }
    }
}

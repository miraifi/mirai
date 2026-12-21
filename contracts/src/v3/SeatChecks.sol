// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {LoanStatus, Loan, Line} from "../MiraiTypes.sol";
import {ISeatMarket} from "../interfaces/ISeatMarket.sol";
import {ISeatSeller} from "../interfaces/ISeatSeller.sol";
import {Book, Rules, Stop, SeatEnv, SeatState, ISeatErrors} from "./SeatTypes.sol";

/// @title SeatChecks
/// @notice The arithmetic of the second seat vault: what a stake covers, what an agent may draw, when a stake is
///         thin, how much of it a default takes, and the floor of every sale. A library: it runs inside the vault
///         and holds neither money nor state of its own.
library SeatChecks {
    using SafeERC20 for IERC20;

    uint256 internal constant BPS = 10_000;
    uint256 internal constant PRICE_SCALE = 1e12;
    uint256 internal constant EPOCH = 7 days;
    uint256 internal constant LINE_STEP = 5e6;

    /// @notice Everything that decides a draw, in one place, so that `drawable` and `draw` cannot disagree.
    function limit(SeatState storage s, SeatEnv memory e, uint256 agentId)
        external
        view
        returns (uint256 available, Stop why, uint256 price)
    {
        Book storage b = s.books[agentId];
        if (!b.open || b.defaulted) return (0, Stop.NoBook, 0);
        if (e.registry.ownerOf(agentId) != b.owner) return (0, Stop.OwnerChanged, 0);
        if (!e.pool.isAuthorized(agentId, address(this))) return (0, Stop.NotApproved, 0);
        {
            uint256[] storage loans = s.openLoans[agentId];
            uint256 openCount;
            for (uint256 i; i < loans.length; ++i) {
                Loan memory ln = e.pool.loans(loans[i]);
                if (ln.status != LoanStatus.Open) continue;
                if (block.timestamp > ln.dueAt) return (0, Stop.Overdue, 0);
                openCount += 1;
            }
            if (openCount >= s.rules.maxOpenLoans) return (0, Stop.TooManyLoans, 0);
        }
        if (breakerTripped(s)) return (0, Stop.Breaker, 0);
        uint256 supported;
        {
            bool calm;
            bool live;
            (price, calm, live) = s.market.lendingPrice();
            if (!live) return (0, Stop.Price, price);
            supported = Math.min(_covered(s.rules, e.unit, b.staked - b.pendingRelease, price, calm), ceiling(b.tier));
        }
        Line memory l = e.pool.lines(agentId);
        if (!l.active || l.sponsorId != e.sponsorId) return (0, Stop.NoBook, price);
        if (l.delegatedIn <= l.principalOut) return (0, Stop.LineUsed, price);
        if (supported <= l.principalOut) return (0, Stop.Cover, price);
        uint256 out = s.totals.principalOut;
        uint256 cap = s.market.depth() * s.rules.depthShareBps / BPS;
        if (cap <= out) return (0, Stop.Depth, price);
        available = Math.min(Math.min(supported, l.delegatedIn) - l.principalOut, cap - out);
    }

    /// @notice What `amount` of stake covers now: its value over the cover that applies.
    function covers(SeatState storage s, uint256 unit, uint256 amount) external view returns (uint256 line, bool live) {
        uint256 price;
        bool calm;
        (price, calm, live) = s.market.lendingPrice();
        line = _covered(s.rules, unit, amount, price, calm);
    }

    /// @notice What `amount` of stake covers at the steady price: one trade in the pool cannot move this one.
    function coversSteady(SeatState storage s, uint256 unit, uint256 amount) external view returns (uint256) {
        (, bool calm,) = s.market.lendingPrice();
        return _covered(s.rules, unit, amount, s.market.steadyPrice(), calm);
    }

    /// @notice What the stake is worth in the market, what the agent owes on seat loans, and whether that is thin.
    function health(SeatState storage s, SeatEnv memory e, uint256 agentId)
        external
        view
        returns (uint256 value, uint256 owed, bool thin)
    {
        value = _value(s.books[agentId].staked, _marketPrice(s.market), e.unit);
        uint256[] storage loans = s.openLoans[agentId];
        for (uint256 i; i < loans.length; ++i) {
            Loan memory ln = e.pool.loans(loans[i]);
            if (ln.status == LoanStatus.Open) owed += uint256(ln.principal) + ln.fee + ln.premium;
        }
        thin = owed != 0 && value * BPS < owed * s.rules.rescueBps;
    }

    /// @notice Sell the vault's stake tokens for USDG: never for less than the market price minus `maxSlipBps`,
    ///         never tokens worth over 25% more than `need`.
    function sell(SeatState storage s, SeatEnv memory e, uint256 amountIn, uint256 minUsdgOut, uint256 need)
        external
        returns (uint256 got)
    {
        ISeatSeller seller = s.seller;
        if (address(seller) == address(0) || amountIn == 0) revert ISeatErrors.NothingToDo();
        uint256 value = _value(amountIn, _marketPrice(s.market), e.unit);
        if (value * 4 > need * 5) revert ISeatErrors.SoldTooMuch();
        uint256 floor = Math.max(minUsdgOut, value * (BPS - s.rules.maxSlipBps) / BPS);
        uint256 before = e.usdg.balanceOf(address(this));
        e.token.forceApprove(address(seller), amountIn);
        seller.sell(amountIn, floor);
        got = e.usdg.balanceOf(address(this)) - before;
        if (got < floor) revert ISeatErrors.PriceTooLow();
    }

    /// @notice How much more stake a default takes: `seizeBps` of the whole stake, or enough to sell for what the
    ///         book has cost plus 20%, whichever is more. With no price to go by, all of it.
    function toSeize(SeatState storage s, uint256 unit, uint256 agentId) external view returns (uint256) {
        Book storage b = s.books[agentId];
        uint256 price;
        try s.market.postedPrice() returns (uint256 p, uint256) {
            price = p;
        } catch {}
        if (price == 0) return b.staked;
        uint256 target = Math.max(
            (b.staked + b.seized) * s.rules.seizeBps / BPS,
            Math.mulDiv(b.lost * 12_000 / BPS, unit * PRICE_SCALE, price, Math.Rounding.Ceil)
        );
        return target > b.seized ? Math.min(target - b.seized, b.staked) : 0;
    }

    function setRules(SeatState storage s, Rules calldata r) external {
        if (
            r.calmCoverBps < 15_000 || r.strictCoverBps < r.calmCoverBps || r.rescueBps < BPS
                || uint256(r.rescueBps) * 5 > uint256(r.calmCoverBps) * 4 || r.maxSlipBps > 3_000 || r.seizeBps > BPS
                || r.bookFeeBps > BPS || r.depthShareBps > BPS || r.minOpenLine < LINE_STEP
                || r.minOpenLine > ceiling(1) || r.loansPerTier == 0 || r.maxOpenLoans == 0 || r.maxOpenLoans > 8
                || r.minCountedTerm > r.maxCountedTerm || r.maxLoanTerm < 1 days || r.maxLoanTerm > 30 days
                || r.callDelay > 1 days || r.releaseDelay > 30 days || r.idleAfter < 7 days
        ) revert ISeatErrors.BadRules();
        s.rules = r;
    }

    /// @notice True while recent defaults keep the vault from lending: this week and the four before it together
    ///         reach both the floor and the share of everything ever repaid.
    function breakerTripped(SeatState storage s) internal view returns (bool) {
        uint256 week = block.timestamp / EPOCH;
        uint256 sum;
        for (uint256 i; i < 5; ++i) {
            sum += s.defaultedInWeek[week - i];
        }
        return sum != 0 && sum >= Math.max(s.rules.breakerFloor, s.totals.repaid * s.rules.breakerBps / BPS);
    }

    /// @notice Line ceiling of a tier: $50, $100, $175, $300, $500.
    function ceiling(uint8 tier) internal pure returns (uint256) {
        if (tier <= 1) return 50e6;
        if (tier == 2) return 100e6;
        if (tier == 3) return 175e6;
        if (tier == 4) return 300e6;
        return 500e6;
    }

    /// @dev The market price of the stake: the higher of the posted and the live pool price. A sale needs both to
    ///      have fallen, and is held to the better of the two, so neither one alone can force a cheap sale.
    function _marketPrice(ISeatMarket market) private view returns (uint256) {
        (uint256 posted, uint256 at) = market.postedPrice();
        if (posted == 0 || block.timestamp - at > 1 days) revert ISeatErrors.NoPrice();
        return Math.max(posted, market.spotPrice());
    }

    function _covered(Rules storage r, uint256 unit, uint256 amount, uint256 price, bool calm)
        private
        view
        returns (uint256)
    {
        return _value(amount, price, unit) * BPS / (calm ? r.calmCoverBps : r.strictCoverBps);
    }

    function _value(uint256 amount, uint256 price, uint256 unit) private pure returns (uint256) {
        return Math.mulDiv(amount, price, unit * PRICE_SCALE);
    }
}

"""Account of the improvement system: gains pay for expenses, or it stops."""

from __future__ import annotations

from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from uuid import UUID

import pytest
from studio_client.outbox import OutboxStore
from studio_client.usage.local import improvement_account as account
from studio_client.usage.local.improvement_account import ExpenseKind, Observed
from studio_contracts.local.improvement_account import SpendingRefusal

START = datetime(2027, 1, 1, tzinfo=UTC)
STUDIO, OTHER = UUID(int=1), UUID(int=2)
ANALYSIS, TEST = ExpenseKind.ANALYSIS, ExpenseKind.TEST


@pytest.fixture
def store(tmp_path: Path) -> Iterator[OutboxStore]:
    with account.open_account(tmp_path) as opened:
        yield opened


def day(number: int) -> datetime:
    return START + timedelta(days=number)


def spend(
    store: OutboxStore, at: int, usd: str | None, kind: ExpenseKind = TEST, name: str | None = None
) -> None:
    cost = None if usd is None else Decimal(usd)
    account.record_expense(store, name or f"{kind}-{at}", kind, day(at), cost)


def gain(store: OutboxStore, at: int, usd: str, cause: str = "c", studio: UUID = STUDIO) -> bool:
    return account.record_gain(store, studio, cause, day(at), Decimal(usd))


def refusal(
    store: OutboxStore,
    at: int,
    cost: str = "1",
    possible: str | None = "100",
    kind: ExpenseKind = ANALYSIS,
) -> SpendingRefusal | None:
    possible_gain = None if possible is None else Decimal(possible)
    return account._spending_refusal(store, kind, day(at), Decimal(cost), possible_gain)


def test_an_empty_account_allows_a_first_analysis(store: OutboxStore) -> None:
    view = account.account_view(store, START)
    assert (view.periods, view.analyses_blocked_by) == ([], None)
    assert refusal(store, 0, "8.45", "25.35") is None
    assert refusal(store, 0, "35.01", "200") is SpendingRefusal.BUDGET_EXHAUSTED


def test_an_abandoned_work_stays_an_expense(store: OutboxStore) -> None:
    spend(store, 0, "8.45", ANALYSIS, "a")  # the estimate, recorded before the work
    spend(store, 1, "2.10", TEST, "b")  # abandoned: nothing else ever comes
    spend(store, 29, "6.00", ANALYSIS, "a")  # the measured cost
    period = account.account_view(store, day(40)).periods[-1]
    assert (period.spent_usd, period.balance_usd) == ("8.10", "-8.10")
    assert account.account_view(store, day(40)).periods[0].spent_usd == "0.00"


def test_one_cause_counts_one_gain_per_studio(store: OutboxStore) -> None:
    spend(store, 0, "5")
    assert gain(store, 2, "10")
    assert not gain(store, 3, "12")
    assert gain(store, 3, "4", studio=OTHER)
    assert account.account_view(store, day(5)).periods[0].proven_gain_usd == "14.00"


def test_the_envelope_follows_the_proven_gains(store: OutboxStore) -> None:
    spend(store, 0, "20")
    spend(store, 31, "20")
    gain(store, 45, "50")
    envelopes = [p.envelope_usd for p in account.account_view(store, day(95)).periods]
    assert envelopes == ["35.00", "15.00", "35.00", "35.00"]
    assert refusal(store, 65, "15") is None
    assert refusal(store, 65, "15.01") is SpendingRefusal.BUDGET_EXHAUSTED
    assert refusal(store, 95, "35", kind=TEST) is None
    assert refusal(store, 95, "35.01", kind=TEST) is SpendingRefusal.BUDGET_EXHAUSTED


def test_after_a_stop_the_owner_can_really_resume(store: OutboxStore) -> None:
    spend(store, 0, "5")
    gain(store, 1, "50")
    spend(store, 31, "5")
    spend(store, 61, "5")
    assert refusal(store, 91) is SpendingRefusal.STOPPED
    account.resume(store, day(91))
    assert refusal(store, 91, "35", kind=TEST) is None


def test_two_lost_periods_stop_the_analyses_until_the_owner_resumes(store: OutboxStore) -> None:
    spend(store, 0, "5")
    assert refusal(store, 35) is None
    spend(store, 35, "5")
    assert refusal(store, 59) is None
    for at in (60, 95, 400):  # without analyses nothing is lost any more: it still holds
        assert refusal(store, at) is SpendingRefusal.STOPPED
        assert refusal(store, at, kind=TEST) is SpendingRefusal.STOPPED
    view = account.account_view(store, day(60))
    assert view.analyses_blocked_by is SpendingRefusal.STOPPED

    account.resume(store, day(61))
    assert refusal(store, 61) is None
    spend(store, 62, "5")
    assert refusal(store, 90) is None
    spend(store, 91, "5")
    assert refusal(store, 120) is SpendingRefusal.STOPPED


def test_a_stop_is_only_lifted_by_the_owner(store: OutboxStore) -> None:
    spend(store, 0, "5")
    spend(store, 35, "5")
    spend(store, 61, None, name="test-35")  # measured late, and unknown
    gain(store, 61, "500")
    assert refusal(store, 62) is SpendingRefusal.STOPPED
    account.resume(store, day(62))
    assert refusal(store, 62) is not SpendingRefusal.STOPPED


def test_repeated_unknown_costs_stop_too(store: OutboxStore) -> None:
    spend(store, 0, None)
    spend(store, 35, None)
    assert refusal(store, 61) is SpendingRefusal.STOPPED


def test_resuming_without_a_stop_forgets_no_loss(store: OutboxStore) -> None:
    spend(store, 0, "5")
    account.resume(store, day(45))
    spend(store, 46, "5")
    assert refusal(store, 61) is SpendingRefusal.STOPPED


def test_two_works_never_share_the_same_budget(tmp_path: Path) -> None:
    def start(name: str) -> SpendingRefusal | None:
        with account.open_account(tmp_path) as own:
            return account.start_expense(own, name, TEST, START, Decimal(20))

    with ThreadPoolExecutor(4) as pool:
        answers = list(pool.map(start, "abcd"))
    assert sorted(map(str, answers)) == ["None", *["budget_exhausted"] * 3]
    with account.open_account(tmp_path) as own:
        assert account.account_view(own, START).periods[0].spent_usd == "20.00"


def test_a_known_expense_is_never_started_again(store: OutboxStore) -> None:
    assert account.start_expense(store, "a", TEST, START, Decimal(8)) is None
    account.record_expense(store, "a", TEST, START, Decimal(12))
    with pytest.raises(ValueError, match="already recorded"):
        account.start_expense(store, "a", TEST, START, Decimal(8))
    assert account.account_view(store, START).periods[0].spent_usd == "12.00"


def test_a_gain_between_two_losses_avoids_the_stop(store: OutboxStore) -> None:
    spend(store, 0, "5")
    spend(store, 31, "5")
    gain(store, 40, "20")
    spend(store, 61, "5")
    assert refusal(store, 90) is not SpendingRefusal.STOPPED


def test_an_unknown_cost_is_never_zero(store: OutboxStore) -> None:
    spend(store, 0, None)
    gain(store, 1, "50")
    period = account.account_view(store, day(2)).periods[0]
    assert (period.spent_usd, period.unknown_costs, period.balance_usd) == ("0.00", 1, None)
    assert refusal(store, 2) is SpendingRefusal.UNKNOWN_COST
    spend(store, 0, "60")  # known at last
    assert account.account_view(store, day(2)).periods[0].balance_usd == "-10.00"


def test_an_unknown_cost_only_deepens_a_known_loss(store: OutboxStore) -> None:
    spend(store, 0, "5")
    spend(store, 1, None)
    assert account.account_view(store, day(2)).periods[0].balance_usd == "-5.00"


def test_an_analysis_needs_three_times_its_cost_and_one_day(store: OutboxStore) -> None:
    assert refusal(store, 0, "8.45", "25.34") is SpendingRefusal.GAIN_TOO_LOW
    assert refusal(store, 0, "8.45", None) is SpendingRefusal.GAIN_TOO_LOW
    spend(store, 0, "1", ANALYSIS)
    now = START + timedelta(hours=23)
    args = (Decimal(1), Decimal(9))
    daily = account._spending_refusal(store, ANALYSIS, now, *args)
    assert daily is SpendingRefusal.DAILY_LIMIT
    assert account._spending_refusal(store, TEST, now, *args) is None
    assert refusal(store, 1) is None


def test_quality_and_laboratory_are_apart_and_forbidden_for_now(store: OutboxStore) -> None:
    for kind in (ExpenseKind.QUALITY, ExpenseKind.LABORATORY):
        assert refusal(store, 0, kind=kind) is SpendingRefusal.ENVELOPE_NOT_SET
    spend(store, 0, "3", ExpenseKind.LABORATORY)
    spend(store, 0, None, ExpenseKind.QUALITY)
    view = account.account_view(store, day(1))
    assert (view.periods, view.laboratory_usd, view.quality_spent_usd) == ([], "3.00", "0.00")
    assert (view.unknown_costs_apart, view.quality_envelope_usd) == (1, None)


def test_a_quality_envelope_is_a_ceiling(
    store: OutboxStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(account, "QUALITY_ENVELOPE", Decimal(10))
    spend(store, 0, "6", ExpenseKind.QUALITY)
    assert refusal(store, 1, "4", kind=ExpenseKind.QUALITY) is None
    exceeded = refusal(store, 1, "4.01", kind=ExpenseKind.QUALITY)
    assert exceeded is SpendingRefusal.BUDGET_EXHAUSTED


def test_human_time_is_not_money(store: OutboxStore) -> None:
    spend(store, 0, "5")
    account.record_human_time(store, "review-1", day(1), 20)
    account.record_human_time(store, "review-2", day(2), 15)
    period = account.account_view(store, day(3)).periods[0]
    assert (period.human_minutes, period.spent_usd, period.balance_usd) == (35, "5.00", "-5.00")


@pytest.mark.parametrize(
    ("before", "after", "expected"),
    [
        ((Decimal(20), 100), (Decimal(5), 100), "15.00"),
        ((Decimal(20), 100), (Decimal(5), 50), "5.00"),  # a quiet month is not a saving
        ((Decimal(20), 100), (Decimal(5), 300), "15.00"),  # nor is a busy one a bigger gain
        ((Decimal(5), 100), (Decimal(20), 100), None),
        ((None, 100), (Decimal(5), 100), None),
        ((Decimal(20), 100), (None, 100), None),
        ((Decimal(20), 100), (Decimal(0), 0), None),
    ],
)
def test_only_the_low_estimate_of_a_gain_counts(
    before: tuple[Decimal | None, int], after: tuple[Decimal | None, int], expected: str | None
) -> None:
    found = account.observed_gain(Observed(*before), Observed(*after))
    assert found == (None if expected is None else Decimal(expected))


def test_avoided_rework_counts_at_its_measured_mean_cost() -> None:
    costs = {"linked_fixes": [Decimal(2), Decimal(4)] * 5 + [None], "reviews": [Decimal(1)] * 9}
    found = account.quality_gain({"linked_fixes": 3, "reviews": 5, "reopenings": 0}, costs)
    assert found == (Decimal("9.00"), {"reviews"})


def test_impossible_amounts_are_refused(store: OutboxStore) -> None:
    with pytest.raises(ValueError):
        spend(store, 0, "-1")
    with pytest.raises(ValueError):
        gain(store, 0, "0")
    with pytest.raises(ValueError):
        account.record_human_time(store, "x", START, -1)

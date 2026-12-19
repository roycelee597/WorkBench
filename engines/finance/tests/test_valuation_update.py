"""用合成数据验证已有缓存自动补齐新增指数。"""

import io
import json
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace

import pytest
import respx

from finance_engine import __version__
from finance_engine.datasets import stock_daily
from finance_engine.engine import IndexBackfill, Update, update
from finance_engine.indicators.base import ComputeContext
from finance_engine.indicators.index_valuation import IndexValuation
from finance_engine.protocol import Protocol
from finance_engine.sources.tushare import URL

from .conftest import TOKEN, request_body, response

ORIGINAL_CODES = ("000300.SH", "000001.SH", "399006.SZ")
DIVIDEND_CODE = "H30269.CSI"
HISTORY_STARTS = {
    "000905.SH": 20070115,
    "000852.SH": 20141017,
    "000688.SH": 20200723,
    DIVIDEND_CODE: 20131219,
}
MARKET_DAYS = (
    20050104,
    20070112,
    20070115,
    20131218,
    20131219,
    20141016,
    20141017,
    20141020,
    20161216,
    20161219,
    20161220,
    20161221,
    20200722,
    20200723,
    20200724,
    20220722,
    20260724,
    20260727,
    20260728,
)
TODAY = MARKET_DAYS[-1]
NOW = datetime.fromisoformat("2026-07-28T20:00:00+08:00")
PROGRESS_CONTRACT = Path(__file__).with_name("fixtures") / "valuation-backfill-progress.json"


def valuation_quote(code, day):
    pe_ttm = 15 if day == TODAY else 25
    if code == DIVIDEND_CODE:
        pe_ttm = {20161220: 0, 20161221: -1}.get(day, pe_ttm)
    return {
        "ts_code": code,
        "trade_date": str(day),
        "pe": 20,
        "pe_ttm": pe_ttm,
        "pb": 1.5 if day == TODAY else (2 if day == HISTORY_STARTS.get(code) else 1),
    }


def mock_valuation_update(output, calls):
    def handler(request):
        body = request_body(request)
        api, params, fields = body["api_name"], body["params"], body["fields"].split(",")
        if api == "trade_cal":
            rows = [{"cal_date": str(day), "is_open": 1} for day in MARKET_DAYS]
        elif api == "index_dailybasic":
            code = params["ts_code"]
            stage = next(
                event["stage"]
                for line in reversed(output.getvalue().splitlines())
                if (event := json.loads(line))["type"] == "stage"
            )
            calls.append((stage, code, int(params["start_date"]), int(params["end_date"])))
            assert {"pe_ttm", "pb"} <= set(fields)
            assert params["limit"] == 3000
            rows = [
                valuation_quote(code, day)
                for day in MARKET_DAYS
                if max(HISTORY_STARTS.get(code, 20050101), int(params["start_date"]))
                <= day
                <= int(params["end_date"])
            ]
        elif api == "index_daily":
            rows = [
                {"ts_code": params["ts_code"], "trade_date": str(day), "close": 1000}
                for day in MARKET_DAYS
                if int(params["start_date"]) <= day <= int(params["end_date"])
            ]
        elif api == "stock_basic":
            rows = (
                [
                    {
                        "ts_code": "600001.SH",
                        "name": "合成",
                        "exchange": "SSE",
                        "market": "主板",
                        "list_date": "20100101",
                        "list_status": "L",
                    }
                ]
                if params["list_status"] == "L"
                else []
            )
        else:
            rows = [
                {
                    "ts_code": "600001.SH",
                    "trade_date": params["trade_date"],
                    "close": 12,
                    "amount": 1000,
                    "adj_factor": 1,
                }
            ]
        return response(fields, rows)

    respx.post(URL).mock(side_effect=handler)


@respx.mock
def test_update_existing_cache_fetches_new_index_histories_once(db, client):
    with db.conn:
        db.conn.execute("UPDATE meta SET value='0.1.1' WHERE key='engine_version'")
        for code in ORIGINAL_CODES:
            for day in MARKET_DAYS:
                db.conn.execute(
                    "INSERT INTO index_valuation VALUES (?,?,?,?,?,?)",
                    (code, day, 10, 11, 12, "tushare"),
                )
                db.mark("index_valuation." + code, day, "ok", 1)

    output = io.StringIO()
    calls = []
    mock_valuation_update(output, calls)
    assert update(db.path, client, Protocol(output, TOKEN), NOW) == 0
    assert {code for stage, code, *_ in calls if stage == "index"} == {
        *ORIGINAL_CODES,
        *HISTORY_STARTS,
    }
    assert [call for call in calls if call[0] == "backfill_valuation"] == [
        (
            "backfill_valuation",
            code,
            HISTORY_STARTS[DIVIDEND_CODE] if code == DIVIDEND_CODE else MARKET_DAYS[0],
            MARKET_DAYS[-4],
        )
        for code in HISTORY_STARTS
    ]
    events = [json.loads(line) for line in output.getvalue().splitlines()]
    assert events[-1]["status"] == "ok"
    assert db.conn.execute("SELECT value FROM meta WHERE key='engine_version'").fetchone()[0] == (
        __version__
    )

    for code, first in HISTORY_STARTS.items():
        assert (
            db.conn.execute(
                "SELECT min(trade_date) FROM index_valuation WHERE ts_code=?", (code,)
            ).fetchone()[0]
            == first
        )
        assert set(
            events[-1]["through"][f"valuation.{code}.{metric}.raw"] for metric in ("pb", "pe_ttm")
        ) == {str(TODAY)}
        if code != DIVIDEND_CODE:
            assert (
                db.conn.execute(
                    "SELECT status FROM dataset_status WHERE dataset=? AND trade_date=?",
                    ("index_valuation." + code, MARKET_DAYS[0]),
                ).fetchone()[0]
                == "empty"
            )

    latest = dict(
        db.conn.execute(
            "SELECT series_key,value FROM indicator_values "
            "WHERE series_key LIKE 'valuation.000688.SH.%' AND trade_date=?",
            (TODAY,),
        ).fetchall()
    )
    assert latest["valuation.000688.SH.pe_ttm.raw"] == 15
    assert latest["valuation.000688.SH.pb.raw"] == 1.5
    assert latest["valuation.000688.SH.pe_ttm.pct_10y"] == pytest.approx(100 / 6)
    assert latest["valuation.000688.SH.pb.pct_10y"] == pytest.approx(500 / 6)
    assert latest["valuation.000688.SH.pe_ttm.pct_5y"] == 25

    # 模拟早先构建已写入不满三年的分位，且历史已有完成记录。正常更新会校正缓存。
    kochuang50_first = HISTORY_STARTS["000688.SH"]
    kochuang50_percentiles = "valuation.000688.SH.*.pct_*"
    with db.conn:
        updated = db.conn.execute(
            "UPDATE indicator_values SET value=100 WHERE series_key GLOB ? AND trade_date=?",
            (kochuang50_percentiles, kochuang50_first),
        ).rowcount
        assert updated == 6

    calls.clear()
    output.seek(0)
    output.truncate(0)
    assert update(db.path, client, Protocol(output, TOKEN), NOW) == 0
    assert len(calls) == 7
    assert all(stage == "index" and first == MARKET_DAYS[-3] for stage, _, first, _ in calls)
    assert json.loads(output.getvalue().splitlines()[-1])["new_dates"] == {}
    assert [
        row[0]
        for row in db.conn.execute(
            "SELECT value FROM indicator_values WHERE series_key GLOB ? AND trade_date=?",
            (kochuang50_percentiles, kochuang50_first),
        )
    ] == [None] * 6


@respx.mock
def test_upgrade_six_index_cache_backfills_dividend_only_and_preserves_existing_data(db, client):
    existing = (*ORIGINAL_CODES, *(code for code in HISTORY_STARTS if code != DIVIDEND_CODE))
    with db.conn:
        db.conn.execute("UPDATE meta SET value='0.1.2' WHERE key='engine_version'")
        for code in existing:
            for day in MARKET_DAYS:
                if day < HISTORY_STARTS.get(code, MARKET_DAYS[0]):
                    db.mark(f"index_valuation.{code}", day, "empty", 0)
                    continue
                quote = valuation_quote(code, day)
                db.conn.execute(
                    "INSERT INTO index_valuation VALUES (?,?,?,?,?,?)",
                    (code, day, quote["pe"], quote["pe_ttm"], quote["pb"], "tushare"),
                )
                db.mark(f"index_valuation.{code}", day, "ok", 1)
    db.points(
        IndexValuation().compute(ComputeContext(db.conn, list(MARKET_DAYS)), list(MARKET_DAYS))
    )
    old_quotes = "SELECT * FROM index_valuation WHERE ts_code<>? ORDER BY ts_code,trade_date"
    old_points = (
        "SELECT series_key,trade_date,value,extra_json FROM indicator_values "
        "WHERE series_key LIKE 'valuation.%' AND series_key NOT LIKE ? "
        "ORDER BY series_key,trade_date"
    )
    dividend_series = f"valuation.{DIVIDEND_CODE}.%"
    quotes_before = db.conn.execute(old_quotes, (DIVIDEND_CODE,)).fetchall()
    points_before = db.conn.execute(old_points, (dividend_series,)).fetchall()
    assert {row["ts_code"] for row in quotes_before} == set(existing)
    assert len({row["series_key"] for row in points_before}) == 48

    output = io.StringIO()
    calls = []
    mock_valuation_update(output, calls)
    assert update(db.path, client, Protocol(output, TOKEN), NOW) == 0
    assert [call for call in calls if call[0] == "backfill_valuation"] == [
        ("backfill_valuation", DIVIDEND_CODE, 20131219, MARKET_DAYS[-4])
    ]
    assert db.conn.execute(old_quotes, (DIVIDEND_CODE,)).fetchall() == quotes_before
    assert db.conn.execute(old_points, (dividend_series,)).fetchall() == points_before
    prices = db.conn.execute(
        "SELECT trade_date,pe_ttm,pb,source FROM index_valuation "
        "WHERE ts_code=? AND trade_date <= 20161221 ORDER BY trade_date",
        (DIVIDEND_CODE,),
    ).fetchall()
    assert tuple(prices[0]) == (20131219, 25, 2, "tushare")
    assert [tuple(row) for row in prices[-2:]] == [
        (20161220, 0, 1, "tushare"),
        (20161221, -1, 1, "tushare"),
    ]
    assert db.conn.execute(
        "SELECT trade_date,status FROM dataset_status WHERE dataset=? ORDER BY trade_date LIMIT 1",
        (f"index_valuation.{DIVIDEND_CODE}",),
    ).fetchone()[:] == (20131219, "ok")

    prefix = f"valuation.{DIVIDEND_CODE}."
    values = {
        (row["series_key"].removeprefix(prefix), row["trade_date"]): row["value"]
        for row in db.conn.execute(
            "SELECT series_key,trade_date,value FROM indicator_values "
            "WHERE series_key LIKE ? AND trade_date BETWEEN 20161216 AND 20161221",
            (dividend_series,),
        )
    }
    for metric in ("pe_ttm", "pb"):
        for window in ("5y", "10y", "all"):
            assert values[f"{metric}.pct_{window}", 20161216] is None
            assert values[f"{metric}.pct_{window}", 20161219] is not None
    for invalid in (20161220, 20161221):
        assert values["pe_ttm.raw", invalid] is None
        assert all(
            values[f"pe_ttm.pct_{window}", invalid] is None for window in ("5y", "10y", "all")
        )
        assert values["pb.raw", invalid] == 1
        assert values["pb.pct_all", invalid] is not None
    assert json.loads(output.getvalue().splitlines()[-1])["status"] == "ok"


@respx.mock
def test_progress_contract_reports_actual_index_dates_and_separate_stock_counts(
    db, client, monkeypatch
):
    # 固定预计剩余秒数，让宿主测试使用本次引擎真实输出的可复现样例。
    monkeypatch.setattr("finance_engine.engine.time", SimpleNamespace(monotonic=lambda: 0))
    monkeypatch.setattr(stock_daily, "refresh", lambda *_args, **_kwargs: True)
    returned = {
        "000905.SH": (20220721, 20220718),
        "000852.SH": (20220722, 20220719),
        "000688.SH": (20220720, 20220718),
        DIVIDEND_CODE: (20220718,),
    }

    def handler(request):
        body = request_body(request)
        code = body["params"]["ts_code"]
        assert body["params"]["end_date"] == "20220722"
        if body["api_name"] == "index_daily":
            assert code == DIVIDEND_CODE
            return response(
                body["fields"].split(","),
                [{"ts_code": code, "trade_date": "20220719", "close": 1000}],
            )
        return response(
            body["fields"].split(","), [valuation_quote(code, day) for day in returned[code]]
        )

    respx.post(URL).mock(side_effect=handler)
    output = io.StringIO()
    job = Update(db, client, Protocol(output), datetime.fromisoformat("2026-07-28T20:00:00+08:00"))
    common_dates = [20220718, 20220719, 20220720, 20220721, 20220722]
    job.backfill(
        [],
        [
            IndexBackfill(code, common_dates, common_dates if code == DIVIDEND_CODE else [])
            for code in returned
        ],
        common_dates[:2],
    )
    events = [json.loads(line) for line in output.getvalue().splitlines()]
    assert [event for event in events if event["type"] in ("stage", "progress")] == json.loads(
        PROGRESS_CONTRACT.read_text(encoding="utf-8")
    )


@respx.mock
def test_empty_index_backfill_reports_no_date(db, client):
    respx.post(URL).mock(
        side_effect=lambda request: response(request_body(request)["fields"].split(","), [])
    )
    output = io.StringIO()
    job = Update(db, client, Protocol(output), datetime.fromisoformat("2026-07-28T20:00:00+08:00"))
    job.backfill([], [IndexBackfill("000688.SH", [20220722], [])], [])
    assert json.loads(output.getvalue().splitlines()[-1]) == {
        "type": "progress",
        "stage": "backfill_valuation",
        "index": "000688.SH",
        "done": 1,
        "total": 1,
        "current": None,
        "eta_seconds": 0,
    }

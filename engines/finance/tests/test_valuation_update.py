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
from finance_engine.engine import Update, update
from finance_engine.protocol import Protocol
from finance_engine.sources.tushare import URL

from .conftest import TOKEN, request_body, response

ORIGINAL_CODES = ("000300.SH", "000001.SH", "399006.SZ")
HISTORY_STARTS = {"000905.SH": 20070115, "000852.SH": 20141017, "000688.SH": 20200723}
MARKET_DAYS = (
    20050104,
    20070112,
    20070115,
    20141016,
    20141017,
    20141020,
    20200722,
    20200723,
    20200724,
    20220722,
    20260724,
    20260727,
    20260728,
)
TODAY = MARKET_DAYS[-1]
PROGRESS_CONTRACT = Path(__file__).with_name("fixtures") / "valuation-backfill-progress.json"


def valuation_quote(code, day):
    return {
        "ts_code": code,
        "trade_date": str(day),
        "pe": 20,
        "pe_ttm": 15 if day == TODAY else 25,
        "pb": 1.5 if day == TODAY else (2 if day == HISTORY_STARTS.get(code) else 1),
    }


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
    now = datetime.fromisoformat("2026-07-28T20:00:00+08:00")
    assert update(db.path, client, Protocol(output, TOKEN), now) == 0
    assert {code for stage, code, *_ in calls if stage == "index"} == {
        *ORIGINAL_CODES,
        *HISTORY_STARTS,
    }
    assert [call for call in calls if call[0] == "backfill_valuation"] == [
        ("backfill_valuation", code, MARKET_DAYS[0], MARKET_DAYS[-4]) for code in HISTORY_STARTS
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
    assert update(db.path, client, Protocol(output, TOKEN), now) == 0
    assert len(calls) == 6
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
    }

    def handler(request):
        body = request_body(request)
        code = body["params"]["ts_code"]
        assert body["params"]["end_date"] == "20220722"
        return response(
            body["fields"].split(","), [valuation_quote(code, day) for day in returned[code]]
        )

    respx.post(URL).mock(side_effect=handler)
    output = io.StringIO()
    job = Update(db, client, Protocol(output), datetime.fromisoformat("2026-07-28T20:00:00+08:00"))
    common_dates = [20220718, 20220719, 20220720, 20220721, 20220722]
    job.backfill([], [(code, common_dates) for code in returned], common_dates[:2])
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
    job.backfill([], [("000688.SH", [20220722])], [])
    assert json.loads(output.getvalue().splitlines()[-1]) == {
        "type": "progress",
        "stage": "backfill_valuation",
        "index": "000688.SH",
        "done": 1,
        "total": 1,
        "current": None,
        "eta_seconds": 0,
    }

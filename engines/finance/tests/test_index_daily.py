"""合成行情验证每只指数的收盘起点、分片及旧库续传。"""

import io
import json
from datetime import datetime

import pandas as pd
import respx

from finance_engine.datasets import index_daily
from finance_engine.engine import update
from finance_engine.protocol import Protocol
from finance_engine.sources.tushare import URL

from .conftest import TOKEN, request_body, response

FIRST_REQUEST_DAYS = {
    "000300.SH": 20050104,
    "000905.SH": 20050104,
    "000852.SH": 20050104,
    "000001.SH": 20050104,
    "399006.SZ": 20100531,
    "000688.SH": 20191231,
    "H30269.CSI": 20051230,
}
MARKET_DAYS = [
    20050104,
    20051229,
    20051230,
    20100528,
    20100531,
    20141231,
    20150105,
    20191230,
    20191231,
    20260721,
    20260724,
    20260727,
    20260728,
]
LATEST = MARKET_DAYS[-1]
NOW = datetime.fromisoformat("2026-07-28T20:00:00+08:00")


@respx.mock
def test_upgrade_preserves_existing_rows_and_backfills_all_seven_overlay_histories(db, client):
    delayed_index = "000852.SH"
    gap = 20191231
    old_close = 6543
    with db.conn:
        db.conn.execute("UPDATE meta SET value='0.1.3' WHERE key='engine_version'")
        db.conn.execute(
            "INSERT INTO index_daily VALUES ('000300.SH', 20150105, ?, 'tushare')", (old_close,)
        )
        db.mark("index_daily.000300.SH", 20150105, "ok", 1, fetched_at=12345)
        for code in FIRST_REQUEST_DAYS:
            for day in MARKET_DAYS:
                db.conn.execute(
                    "INSERT INTO index_valuation VALUES (?,?,10,11,12,'tushare')", (code, day)
                )
                db.mark(f"index_valuation.{code}", day, "ok", 1)
    valuations_before = db.conn.execute(
        "SELECT * FROM index_valuation ORDER BY ts_code,trade_date"
    ).fetchall()
    output = io.StringIO()
    close_requests = []
    gap_available = False
    point_values = {code: 1100 + i for i, code in enumerate(FIRST_REQUEST_DAYS)}

    def handler(request):
        body = request_body(request)
        api, params, fields = body["api_name"], body["params"], body["fields"].split(",")
        if api == "trade_cal":
            rows = [{"cal_date": day, "is_open": 1} for day in MARKET_DAYS]
        elif api in ("index_daily", "index_dailybasic"):
            code = params["ts_code"]
            start, end = int(params["start_date"]), int(params["end_date"])
            days = [day for day in MARKET_DAYS if start <= day <= end]
            if api == "index_daily":
                stage = next(
                    event["stage"]
                    for line in reversed(output.getvalue().splitlines())
                    if (event := json.loads(line))["type"] == "stage"
                )
                close_requests.append((stage, code, start, end))
                rows = [
                    {"ts_code": code, "trade_date": day, "close": point_values[code]}
                    for day in days
                    if code != delayed_index or (day >= 20100531 and (day != gap or gap_available))
                ]
            else:
                rows = [
                    {"ts_code": code, "trade_date": day, "pe": 10, "pe_ttm": 11, "pb": 12}
                    for day in days
                ]
        elif api == "stock_basic":
            rows = (
                [
                    {
                        "ts_code": "600001.SH",
                        "name": "合成",
                        "market": "主板",
                        "exchange": "SSE",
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
    assert update(db.path, client, Protocol(output, TOKEN), NOW) == 0
    assert {
        code: min(start for _, asked, start, _ in close_requests if asked == code)
        for code in FIRST_REQUEST_DAYS
    } == FIRST_REQUEST_DAYS
    assert [
        (code, start, end) for stage, code, start, end in close_requests if stage == "index"
    ] == [(code, MARKET_DAYS[-3], LATEST) for code in FIRST_REQUEST_DAYS]
    assert (
        dict(db.conn.execute("SELECT ts_code,close FROM index_daily WHERE trade_date=?", (LATEST,)))
        == point_values
    )
    assert (
        db.conn.execute(
            "SELECT close FROM index_daily WHERE ts_code='000300.SH' AND trade_date=20050104"
        ).fetchone()[0]
        == point_values["000300.SH"]
    )
    assert db.conn.execute(
        "SELECT close,source FROM index_daily WHERE ts_code='000300.SH' AND trade_date=20150105"
    ).fetchone()[:] == (old_close, "tushare")
    assert (
        db.conn.execute(
            "SELECT fetched_at FROM dataset_status "
            "WHERE dataset='index_daily.000300.SH' AND trade_date=20150105"
        ).fetchone()[0]
        == 12345
    )
    assert (
        db.conn.execute("SELECT * FROM index_valuation ORDER BY ts_code,trade_date").fetchall()
        == valuations_before
    )
    assert (
        db.conn.execute("SELECT value FROM meta WHERE key='engine_version'").fetchone()[0]
        == "0.1.4"
    )

    events = [json.loads(line) for line in output.getvalue().splitlines()]
    assert events[-1]["status"] == "partial"
    first_values = next(i for i, event in enumerate(events) if event["type"] == "indicator_updated")
    history_started = events.index({"type": "stage", "stage": "backfill_valuation"})
    assert first_values < history_started
    reports = [
        event
        for event in events
        if event["type"] == "progress" and event["stage"] == "backfill_valuation"
    ]
    assert [(event["index"], event["done"], event["total"]) for event in reports] == [
        (code, step, 7) for step, code in enumerate(FIRST_REQUEST_DAYS, 1)
    ]

    dataset = f"index_daily.{delayed_index}"
    states_sql = (
        "SELECT trade_date,status,attempts FROM dataset_status WHERE dataset=? "
        "AND trade_date IN (?,?) ORDER BY trade_date"
    )
    state_params = (dataset, MARKET_DAYS[0], gap)
    assert [tuple(row) for row in db.conn.execute(states_sql, state_params)] == [
        (MARKET_DAYS[0], "empty", 1),
        (gap, "pending", 1),
    ]

    gap_available = True
    close_requests.clear()
    output.seek(0)
    output.truncate(0)
    assert update(db.path, client, Protocol(output, TOKEN), NOW) == 0
    assert [row for row in close_requests if row[0] == "backfill_valuation"] == [
        ("backfill_valuation", delayed_index, gap, gap)
    ]
    assert [tuple(row) for row in db.conn.execute(states_sql, state_params)] == [
        (MARKET_DAYS[0], "empty", 1),
        (gap, "ok", 2),
    ]
    assert json.loads(output.getvalue().splitlines()[-1])["status"] == "ok"


@respx.mock
def test_yearly_requests_cover_long_history_even_when_provider_truncates_at_300_rows(db, client):
    days = [int(day.strftime("%Y%m%d")) for day in pd.bdate_range("2005-01-03", "2026-12-31")]
    requested = []
    code = "000001.SH"

    def handler(request):
        body = request_body(request)
        params = body["params"]
        start, end = int(params["start_date"]), int(params["end_date"])
        requested.append((start, end))
        # 合成接口静默截断到 300 行，通过分片在达到上限之前完成请求。
        rows = [
            {"ts_code": code, "trade_date": day, "close": 1200}
            for day in days
            if start <= day <= end
        ][:300]
        return response(index_daily.FIELDS, rows)

    respx.post(URL).mock(side_effect=handler)
    assert index_daily.refresh(db, client, code, days, historical=True) == (True, days[-1])
    assert len(days) > 5000
    assert len(requested) == 22
    assert all(first // 10000 == last // 10000 for first, last in requested)
    assert db.conn.execute(
        "SELECT count(*),min(trade_date),max(trade_date) FROM index_daily WHERE ts_code=?", (code,)
    ).fetchone()[:] == (len(days), days[0], days[-1])
    assert db.conn.execute(
        "SELECT count(*) FROM dataset_status WHERE dataset=? AND status='ok'",
        (f"index_daily.{code}",),
    ).fetchone()[0] == len(days)


@respx.mock
def test_recent_missing_stays_pending_until_history_and_earlier_rows_reopen_empty_days(db, client):
    code = "000852.SH"
    dataset = f"index_daily.{code}"
    dates = [20261109, 20261110, 20261111, 20261112, 20261113]
    response_days = [dates[-1]]

    def handler(_request):
        return response(
            index_daily.FIELDS,
            [{"ts_code": code, "trade_date": day, "close": 2100} for day in response_days],
        )

    respx.post(URL).mock(side_effect=handler)
    assert index_daily.refresh(db, client, code, dates[-3:]) == (False, dates[-1])
    assert (
        db.conn.execute(
            "SELECT status FROM dataset_status WHERE dataset=? AND trade_date=?",
            (dataset, dates[-3]),
        ).fetchone()[0]
        == "pending"
    )

    # 有实际返回的历史批次可把首条历史收盘之前的日期记为「无数据」。
    response_days[:] = [dates[-2]]
    assert index_daily.refresh(db, client, code, dates[:-1], historical=True) == (True, dates[-2])
    # 某次回补如果实际拿到更早的数据，恢复起点变化带来的中间缺口。
    response_days[:] = [dates[1], dates[-2]]
    assert index_daily.refresh(db, client, code, [dates[0], dates[-2]], historical=True) == (
        False,
        dates[-2],
    )
    assert [
        row[0]
        for row in db.conn.execute(
            "SELECT status FROM dataset_status WHERE dataset=? ORDER BY trade_date", (dataset,)
        )
    ] == ["empty", "ok", "pending", "ok", "ok"]


@respx.mock
def test_entirely_empty_backfill_retries_earlier_days_from_a_legacy_cache(db, client):
    code = index_daily.HS300
    dates = [20050104, 20141231]
    with db.conn:
        db.conn.execute("INSERT INTO index_daily VALUES ('000300.SH',20150105,4500,'tushare')")
    response_days = []

    def handler(request):
        params = request_body(request)["params"]
        return response(
            index_daily.FIELDS,
            [
                {"ts_code": code, "trade_date": day, "close": 1000}
                for day in response_days
                if int(params["start_date"]) <= day <= int(params["end_date"])
            ],
        )

    respx.post(URL).mock(side_effect=handler)
    assert index_daily.refresh(db, client, code, dates, historical=True) == (False, None)
    assert [
        row[0] for row in db.conn.execute("SELECT status FROM dataset_status ORDER BY trade_date")
    ] == ["pending", "pending"]
    response_days.extend(dates)
    assert index_daily.refresh(db, client, code, dates, historical=True) == (True, dates[-1])
    assert [
        tuple(row)
        for row in db.conn.execute("SELECT trade_date,close FROM index_daily ORDER BY trade_date")
    ] == [(20050104, 1000), (20141231, 1000), (20150105, 4500)]

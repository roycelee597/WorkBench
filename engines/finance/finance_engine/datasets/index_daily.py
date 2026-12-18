"""按指数和交易日维护收盘缓存。"""

import math
from itertools import groupby

from ..db import Database
from ..errors import EngineError
from ..sources.akshare_fallback import AkshareFallback, allows_fallback
from ..sources.tushare import TushareClient

FIELDS = ["ts_code", "trade_date", "close"]
HS300 = "000300.SH"
HISTORY_STARTS = {
    HS300: 20050101,
    "000905.SH": 20050101,
    "000852.SH": 20050101,
    "000001.SH": 20050101,
    "399006.SZ": 20100531,
    "000688.SH": 20191231,
    "H30269.CSI": 20051230,
}


def refresh(
    db: Database,
    client: TushareClient,
    code: str,
    dates: list[int],
    *,
    historical: bool = False,
    fallback: AkshareFallback | None = None,
) -> tuple[bool, int | None]:
    if not dates:
        return True, None
    dates = sorted(set(dates))
    closes: dict[int, float] = {}
    try:
        # 一个指数每天最多一条。按公历年分片，单次至多跨 366 天，避免触及接口行数上限。
        for _, year in groupby(dates, key=lambda day: day // 10000):
            days = list(year)
            start, end = days[0], days[-1]
            rows = client.fetch(
                "index_daily",
                {"ts_code": code, "start_date": str(start), "end_date": str(end)},
                FIELDS,
                limit=10000,
            )
            closes.update(validate_rows(code, rows, start, end))
    except EngineError as error:
        if code != HS300 or not allows_fallback(error) or fallback is None:
            raise
        rows = fallback.index(dates)
        if rows is None:
            raise
        fallback.warn(error)
        return store_fallback(db, rows, dates)
    return store(db, code, closes, dates, historical=historical, source="tushare")


def validate_rows(code: str, rows: list[dict], start: int, end: int) -> dict[int, float]:
    closes: dict[int, float] = {}
    try:
        for row in rows:
            day, close = int(row["trade_date"]), float(row["close"])
            if (
                row["ts_code"] != code
                or not start <= day <= end
                or day in closes
                or not math.isfinite(close)
                or close <= 0
            ):
                raise ValueError
            closes[day] = close
    except (TypeError, ValueError, OverflowError, KeyError):
        raise EngineError("UPSTREAM_SCHEMA", "指数日线代码、日期或收盘值校验失败") from None
    return closes


def store_fallback(db: Database, rows: list[dict], dates: list[int]) -> tuple[bool, int | None]:
    closes = validate_rows(HS300, rows, min(dates), max(dates))
    return store(db, HS300, closes, dates, historical=False, source="akshare")


def store(
    db: Database,
    code: str,
    closes: dict[int, float],
    dates: list[int],
    *,
    historical: bool,
    source: str,
) -> tuple[bool, int | None]:
    dataset = f"index_daily.{code}"
    cached = {}
    first = None
    if source == "akshare":
        cached = dict(
            db.conn.execute(
                "SELECT trade_date,source FROM index_daily WHERE ts_code=?", (code,)
            ).fetchall()
        )
    # 只有所有历史区间成功返回后，才把全序列首个收盘点之前的日期标记为无数据。
    if historical and closes:
        known = db.conn.execute(
            "SELECT MIN(trade_date) FROM index_daily WHERE ts_code=?", (code,)
        ).fetchone()[0]
        previously_empty = {
            row[0]
            for row in db.conn.execute(
                "SELECT trade_date FROM dataset_status WHERE dataset=? AND status='empty'",
                (dataset,),
            )
        }
        dates = sorted(set(dates) | (closes.keys() & previously_empty))
        first = min(closes)
        if known is not None:
            first = min(first, known)
    complete = True
    with db.conn:
        for day in dates:
            close = closes.get(day)
            if (
                source == "akshare"
                and day in cached
                and (close is None or cached[day] == "tushare")
            ):
                # 备用源不覆盖主源，也不把已有数据重新标为缺失。
                continue
            if close is not None:
                db.conn.execute(
                    "INSERT OR REPLACE INTO index_daily VALUES (?,?,?,?)",
                    (code, day, close, source),
                )
            status = (
                "ok"
                if close is not None
                else "empty"
                if first is not None and day < first
                else "pending"
            )
            db.mark(dataset, day, status, int(close is not None), source=source)
            complete &= status != "pending"
        if first is not None:
            # 主源若补出了更早的可用行，原起点之前的日期可能已变为历史中间的缺口。
            reopened = db.conn.execute(
                "UPDATE dataset_status SET status='pending' "
                "WHERE dataset=? AND status='empty' AND trade_date>=?",
                (dataset, first),
            ).rowcount
            complete &= reopened == 0
    return complete, max(closes, default=None)

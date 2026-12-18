"""更新编排：先发布最新值，再回补历史；业务逻辑与桌面端无关。"""

import json
import sqlite3
import time
import uuid
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path

from . import __version__
from .datasets import adj_factor, index_daily, index_valuation, stock_basic, stock_daily, trade_cal
from .db import Database, database_lock, timestamp
from .errors import EngineError, redact
from .indicators import INDICATORS
from .indicators.base import ComputeContext, SeriesPoint
from .indicators.index_valuation import INDICES
from .planner import SHANGHAI, STOCK_START, VALUATION_START, day_number, plan_stock, ready_days
from .protocol import Protocol
from .sources.akshare_fallback import AkshareFallback, allows_fallback
from .sources.tushare import TushareClient


@dataclass
class IndexBackfill:
    code: str
    valuations: list[int]
    closes: list[int]


def verify(client: TushareClient) -> None:
    client.request("trade_cal", {"exchange": "SSE", "limit": 1}, trade_cal.FIELDS)
    client.request(
        "adj_factor", {"ts_code": "000001.SZ", "limit": 1}, ["ts_code", "trade_date", "adj_factor"]
    )


class Update:
    def __init__(
        self,
        db: Database,
        client: TushareClient,
        protocol: Protocol,
        now: datetime,
        fallback: AkshareFallback | None = None,
    ):
        self.db, self.client, self.protocol, self.now = db, client, protocol, now
        self.days: list[int] = []
        self.partial = False
        self.fallback = fallback
        if fallback is not None:
            fallback.warn = self.warn
        self.fresh: dict[str, set[str]] = {}
        self.stock_indicators = [
            indicator for indicator in INDICATORS if "stock_daily" in indicator.depends_on
        ]
        self.index_indicators = [
            indicator for indicator in INDICATORS if "stock_daily" not in indicator.depends_on
        ]

    def warn(self, error: EngineError, **fields: object) -> None:
        self.partial = True
        self.protocol.error(error, warning=True, **fields)

    def states(self) -> dict[tuple[str, int], str]:
        return {
            (row[0], row[1]): row[2]
            for row in self.db.conn.execute("SELECT dataset,trade_date,status FROM dataset_status")
        }

    def stage(self, name: str) -> None:
        self.client.check_cancelled()
        self.protocol.emit("stage", stage=name)

    def publish(self, indicator, dates: list[int]) -> None:
        self.client.check_cancelled()
        ctx = ComputeContext(self.db.conn, self.days)
        states = self.states()
        if indicator.id == "top5_turnover_share":
            dates = [day for day in dates if states.get(("stock_daily", day)) == "ok"]
        points = indicator.compute(ctx, dates)
        self.client.check_cancelled()
        if indicator.id == "new_high_60d_share":
            market = [day for day in self.days if day >= STOCK_START]
            positions = {day: i for i, day in enumerate(market)}
            for i, point in enumerate(points):
                pos = positions[point.day]
                if pos >= 59 and any(
                    states.get(("stock_daily", day)) != "ok" for day in market[pos - 59 : pos + 1]
                ):
                    points[i] = SeriesPoint(point.key, point.day, None, {"status": "pending"})
                # 复权因子由计算函数按当日实际入选的股票检查。
                if points[i].extra.get("status") == "pending":
                    self.partial = True
        fresh = self.db.points(points)
        for key, days in fresh.items():
            self.fresh.setdefault(key, set()).update(days)
        self.announce_indicator(indicator.id)

    def announce_indicator(self, indicator_id: str) -> None:
        through = self.db.through()
        matching = [
            day
            for key, day in through.items()
            if key == indicator_id
            or (indicator_id == "index_valuation" and key.startswith("valuation."))
        ]
        if matching:
            self.protocol.emit("indicator_updated", indicator=indicator_id, through=max(matching))

    def refresh_valuation(self, code: str, dates: list[int], today: int) -> int | None:
        dataset = "index_valuation." + code
        try:
            complete, latest = index_valuation.refresh(self.db, self.client, code, dates, today)
            if not complete:
                self.warn(
                    EngineError("DATA_NOT_READY", "指数估值尚未完整发布", retryable=True),
                    dataset=dataset,
                )
            return latest
        except EngineError as error:
            if error.code in ("TOKEN_INVALID", "PERMISSION_DENIED", "CANCELLED"):
                raise
            self.warn(error, dataset=dataset)
            return None

    def refresh_index_closes(
        self, code: str, dates: list[int], *, historical: bool = False
    ) -> int | None:
        dataset = f"index_daily.{code}"
        try:
            complete, latest = index_daily.refresh(
                self.db, self.client, code, dates, historical=historical, fallback=self.fallback
            )
            if not complete:
                self.warn(
                    EngineError("DATA_NOT_READY", "指数收盘尚未补齐", retryable=True),
                    dataset=dataset,
                )
            return latest
        except EngineError as error:
            if error.code in ("TOKEN_INVALID", "PERMISSION_DENIED", "CANCELLED"):
                raise
            self.warn(error, dataset=dataset)
            return None

    def publish_indices(self, dates: list[int]) -> None:
        for indicator in self.index_indicators:
            self.publish(indicator, dates)

    def indices(self) -> tuple[list[int], list[IndexBackfill]]:
        self.stage("index")
        available = ready_days(self.days, self.now, 19, VALUATION_START)
        states = self.states()
        today = day_number(self.now)
        if self.days and self.days[-1] == today and self.now.astimezone(SHANGHAI).hour < 19:
            self.warn(EngineError("DATA_NOT_READY", "今日指数数据尚未发布", retryable=True))
        backfill = []
        for code in INDICES:
            start = index_valuation.HISTORY_STARTS.get(code, VALUATION_START)
            code_days = [day for day in available if day >= start]
            missing_valuations = [
                day
                for day in code_days[:-3]
                if states.get(("index_valuation." + code, day)) not in ("ok", "empty")
            ]
            close_days = [day for day in available if day >= index_daily.HISTORY_STARTS[code]]
            missing_closes = [
                day
                for day in close_days[:-3]
                if states.get((f"index_daily.{code}", day)) not in ("ok", "empty")
            ]
            if missing_valuations or missing_closes:
                backfill.append(IndexBackfill(code, missing_valuations, missing_closes))
            self.refresh_valuation(code, code_days[-3:], today)
            self.refresh_index_closes(code, close_days[-3:])
        # 现有用户缺少新指数历史时，同样走历史回补。先避免只用最近三天发布临时分位。
        if not any(batch.valuations for batch in backfill):
            self.publish_indices(available)
        return available, backfill

    def report_progress(
        self,
        stage: str,
        done: int,
        total: int,
        current: int | None,
        started: float,
        *,
        index: str | None = None,
    ) -> None:
        elapsed = time.monotonic() - started
        self.protocol.emit(
            "progress",
            stage=stage,
            done=done,
            total=total,
            current=str(current) if current is not None else None,
            eta_seconds=int(elapsed / done * (total - done)),
            **({"index": index} if index is not None else {}),
        )

    def stocks(self, stage: str, dates: list[int]) -> None:
        self.stage(stage)
        started = time.monotonic()
        total = len(dates)
        for done, day in enumerate(dates, 1):
            try:
                if not stock_daily.refresh(
                    self.db,
                    self.client,
                    day,
                    day_number(self.now),
                    now=self.now,
                    warn=lambda notice, day=day: self.protocol.error(
                        notice, warning=True, dataset="stock_daily", trade_date=str(day)
                    ),
                ):
                    dataset, status, message = self.db.conn.execute(
                        "SELECT dataset,status,last_error FROM dataset_status "
                        "WHERE trade_date=? AND dataset IN ('stock_daily','adj_factor') "
                        "AND status<>'ok' ORDER BY dataset='stock_daily' DESC LIMIT 1",
                        (day,),
                    ).fetchone()
                    self.warn(
                        EngineError("DATA_NOT_READY", message, retryable=status == "pending"),
                        dataset=dataset,
                        trade_date=str(day),
                    )
            except EngineError as error:
                if allows_fallback(error) and self.fallback and self.fallback.available():
                    # 主源不可用时不逐日重试整段历史；仅处理允许的备用数据。
                    raise
                if error.code in (
                    "TOKEN_INVALID",
                    "PERMISSION_DENIED",
                    "UPSTREAM_SCHEMA",
                    "CANCELLED",
                ):
                    raise
                stock_daily.mark_fetch_failure(
                    self.db, day, "error", redact(error, self.client.token)
                )
                self.warn(error, dataset="stock_daily", trade_date=str(day))
            self.report_progress(stage, done, total, day, started)

    def backfill(
        self, index_days: list[int], indices: list[IndexBackfill], stocks: list[int]
    ) -> None:
        if indices:
            stage = "backfill_valuation"
            self.stage(stage)
            started = time.monotonic()
            for done, batch in enumerate(indices, 1):
                self.client.check_cancelled()
                valuation_day = self.refresh_valuation(
                    batch.code, batch.valuations, day_number(self.now)
                )
                close_day = self.refresh_index_closes(batch.code, batch.closes, historical=True)
                latest = max(
                    (day for day in (valuation_day, close_day) if day is not None), default=None
                )
                self.report_progress(stage, done, len(indices), latest, started, index=batch.code)
            if any(batch.valuations for batch in indices):
                self.publish_indices(index_days)
            else:
                self.announce_indicator("index_valuation")
        if stocks:
            self.stocks("backfill", stocks)

    def run(self, calendar_rows: list[dict]) -> None:
        self.partial |= any(row.get("source") == "akshare" for row in calendar_rows)
        trade_cal.store(self.db, calendar_rows)
        self.days = [
            int(row[0])
            for row in self.db.conn.execute(
                "SELECT cal_date FROM trade_calendar WHERE is_open=1 AND cal_date<=? "
                "ORDER BY cal_date",
                (day_number(self.now),),
            )
        ]
        if not self.days:
            raise EngineError("UPSTREAM_SCHEMA", "交易日历没有可用开市日")
        self.stage("stock_basic")
        try:
            stock_basic.refresh(self.db, self.client)
            self.metadata()
            self.primary_run()
        except EngineError as error:
            if not allows_fallback(error) or not self.fallback or not self.fallback.available():
                raise
            self.warn(error)
            self.metadata()
            self.fallback_only()

    def metadata(self) -> None:
        with self.db.conn:
            for indicator in INDICATORS:
                self.db.conn.execute(
                    "INSERT OR REPLACE INTO indicator_meta VALUES (?,?,?)",
                    (indicator.id, json.dumps(indicator.meta(), ensure_ascii=False), timestamp()),
                )
            self.db.conn.execute(
                "UPDATE meta SET value=? WHERE key='engine_version'", (__version__,)
            )

    def primary_run(self) -> None:
        index_days, indices = self.indices()
        available = ready_days(self.days, self.now, 16, STOCK_START)
        exhausted_daily = stock_daily.exhausted_days(self.db)
        plan = plan_stock(
            self.days,
            self.states(),
            self.now,
            exhausted_daily=exhausted_daily,
            exhausted_factors=adj_factor.exhausted_days(self.db),
        )
        if exhausted_daily.intersection(available):
            self.partial = True
        if self.days[-1] == day_number(self.now) and self.now.astimezone(SHANGHAI).hour < 16:
            self.warn(EngineError("DATA_NOT_READY", "今日个股日线尚未发布", retryable=True))
        self.stocks("recent", plan.recent)
        if available:
            for indicator in self.stock_indicators:
                self.publish(indicator, available[-1:])
        self.backfill(index_days, indices, plan.backfill)
        self.stage("compute")
        changed = set(plan.recent + plan.backfill)
        affected = set()
        for index, day in enumerate(available):
            if day in changed:
                affected.update(available[index : index + 60])
        # 原始数据提交后可能中断，缺少结果和仍未就绪的点都要重新检查。
        for indicator in self.stock_indicators:
            written = {
                row[0]
                for row in self.db.conn.execute(
                    "SELECT trade_date FROM indicator_values WHERE series_key=? "
                    "AND (value IS NOT NULL "
                    "OR json_extract(extra_json,'$.status') IS NOT 'pending')",
                    (indicator.id,),
                )
            }
            self.publish(indicator, sorted(affected | (set(available) - written)))

    def fallback_only(self) -> None:
        """主源失败后只补白名单数据，不向个股日线或估值表写入备用内容。"""
        assert self.fallback is not None
        self.stage("index")
        close_days = ready_days(
            self.days, self.now, 19, index_daily.HISTORY_STARTS[index_daily.HS300]
        )
        states = self.states()
        pending = [
            day
            for day in close_days
            if day in close_days[-3:]
            or states.get((f"index_daily.{index_daily.HS300}", day)) not in ("ok", "empty")
        ]
        rows = self.fallback.index(pending)
        if rows is not None:
            index_daily.store_fallback(self.db, rows, pending)
        index_days = ready_days(self.days, self.now, 19, STOCK_START)
        stock_days = ready_days(self.days, self.now, 16, STOCK_START)
        with self.db.conn:
            for datasets, days in (
                (["stock_daily", "adj_factor"], stock_days),
                (["index_valuation." + code for code in INDICES], index_days),
            ):
                if days:
                    for dataset in datasets:
                        if (dataset, days[-1]) not in states:
                            self.db.mark(dataset, days[-1], "pending", error="主数据源暂不可用")
        self.stage("recent")
        if stock_days:
            day = stock_days[-1]
            cached = self.db.conn.execute(
                "SELECT value,json_extract(extra_json,'$.source') FROM indicator_values "
                "WHERE series_key='top5_turnover_share' AND trade_date=?",
                (day,),
            ).fetchone()
            if cached is None or cached[0] is None or cached[1] == "akshare":
                point = self.fallback.turnover(day)
                if point is not None:
                    for key, days in self.db.points([point]).items():
                        self.fresh.setdefault(key, set()).update(days)
                    self.protocol.emit("indicator_updated", indicator=point.key, through=str(day))


def update(
    path: Path,
    client: TushareClient,
    protocol: Protocol,
    now: datetime,
    mode: str = "auto",
    *,
    fallback: AkshareFallback | None = None,
) -> int:
    with database_lock(path):
        db = Database(path)
        run_id, started = str(uuid.uuid4()), timestamp()
        status, failure, job = "failed", None, None
        try:
            with db.conn:
                db.conn.execute(
                    "INSERT INTO run_log VALUES (?,?,NULL,?,'running',NULL,NULL,NULL)",
                    (run_id, started, mode),
                )
            protocol.emit("stage", stage="calendar")
            # 首个请求失败时，除了 run_log 不改任何现有行情、元数据或完成标记。
            try:
                calendar_rows = trade_cal.fetch(client, now.astimezone(SHANGHAI).year)
            except EngineError as error:
                if not allows_fallback(error) or fallback is None:
                    raise
                calendar_rows = fallback.calendar(now.astimezone(SHANGHAI).year)
                if calendar_rows is None:
                    raise
                protocol.error(error, warning=True, dataset="trade_cal")
            if not calendar_rows:
                raise EngineError("UPSTREAM_SCHEMA", "交易日历为空，拒绝开始更新")
            if mode == "full-rebuild":
                db.close()
                try:
                    for target in (
                        path,
                        path.with_name(path.name + "-wal"),
                        path.with_name(path.name + "-shm"),
                    ):
                        target.unlink(missing_ok=True)
                finally:
                    # 删除失败时重新连接已有库，仍能记录失败并返回受控错误。
                    db = Database(path)
            job = Update(db, client, protocol, now, fallback)
            job.run(calendar_rows)
            status = "partial" if job.partial else "ok"
        except EngineError as error:
            failure = error
            protocol.error(error)
        except (sqlite3.Error, OSError) as error:
            failure = EngineError("DB_ERROR", redact(error, client.token))
            protocol.error(failure)
        except Exception as error:
            failure = EngineError("INTERNAL", redact(error, client.token))
            protocol.error(failure)
        finally:
            summary = {
                "calls": dict(client.calls),
                "upstream_errors": client.errors,
                "elapsed_seconds": (timestamp() - started) / 1000,
                "new_dates": {key: sorted(days) for key, days in job.fresh.items()} if job else {},
                "through": db.through(),
            }
            try:
                with db.conn:
                    db.conn.execute(
                        "INSERT OR REPLACE INTO run_log VALUES (?,?,?,?,?,?,?,?)",
                        (
                            run_id,
                            started,
                            timestamp(),
                            mode,
                            status,
                            failure.code if failure else None,
                            redact(failure, client.token) if failure else None,
                            redact(json.dumps(summary, ensure_ascii=False), client.token),
                        ),
                    )
                protocol.emit(
                    "done",
                    status=status,
                    new_dates={key: sorted(days) for key, days in job.fresh.items()} if job else {},
                    through=db.through(),
                )
            finally:
                db.close()
        return failure.exit_code if failure else 0

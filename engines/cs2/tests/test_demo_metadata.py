import os
import sys
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace

import pytest

from cs2_engine.demo_metadata import guess_platform, read_demo_metadata, read_imported_demo_metadata


@pytest.mark.parametrize(
    ("header", "filename", "expected"),
    [
        ({"server_name": "Valve Counter-Strike 2"}, "session.dem", "官匹"),
        ({"is_valve_dedicated_server": "true"}, "session.dem", "官匹"),
        ({"is_matchmaking": True, "server_name": "完美世界"}, "session.dem", "官匹"),
        ({"server_name": "完美世界竞技服"}, "g123-session.dem", "完美"),
        ({}, "g123-session.dem", "5E"),
        ({"server_name": "FACEIT.com register to play here"}, "session.dem", "FACEIT"),
        ({"server_name": "My Faceit practice room"}, "session.dem", "其他"),
        ({"server_name": "faceit.com.example arena"}, "session.dem", "其他"),
        ({"is_matchmaking": "false"}, "session.dem", "其他"),
        ({}, "unrelated-g123-session.dem", "其他"),
    ],
)
def test_guess_platform_only_uses_recognized_evidence(header, filename, expected):
    assert guess_platform(header, filename) == expected


def _varint(value: int) -> bytes:
    if value < 128:
        return bytes([value])
    return bytes([0x80 | (value & 0x7F)]) + _varint(value >> 7)


@pytest.fixture
def demo(tmp_path):
    demo = tmp_path / "g123-录像.dem"
    demo.write_bytes(b"synthetic")
    stamp = datetime(2026, 12, 1, 21, 30).timestamp()
    os.utime(demo, (stamp, stamp))
    return demo


def test_same_stem_sidecar_takes_priority_and_skips_other_fields(demo):
    sidecar = demo.with_suffix(".dem.info")
    match_time = int(datetime(2026, 11, 28, 18, 15).timestamp())
    sidecar.write_bytes(b"\x08\x04\x1a\x02xy\x10" + _varint(match_time) + b"\x2d\x00\x00\x00\x00")
    assert read_demo_metadata(demo) == {
        "platform": "5E",
        "matchTime": "2026-11-28_1815",
        "timeSource": "match",
    }


def test_imported_demo_prefers_info_to_archive_time_and_uses_name_hints(demo):
    assert read_imported_demo_metadata(demo, "fixture.dem", "g123-fixture.zip") == {
        "platform": "5E",
        "matchTime": "2026-12-01_2130",
        "timeSource": "archive",
    }
    match_time = int(datetime(2026, 11, 28, 18, 15).timestamp())
    demo.with_suffix(".dem.info").write_bytes(b"\x10" + _varint(match_time))
    assert read_imported_demo_metadata(demo, "g234-fixture.dem", "fixture.zip") == {
        "platform": "5E",
        "matchTime": "2026-11-28_1815",
        "timeSource": "match",
    }


def test_native_parser_reads_a_synthetic_cs2_header(tmp_path):
    path = tmp_path / "仅合成头部.dem"
    server = b"Valve Test Server"
    # PBDEMS2、头部帧（命令 1、tick 0）和空的停止帧。
    header = b"\x0a\x08PBDEMS2\0\x1a" + bytes([len(server)]) + server
    path.write_bytes(b"PBDEMS2\0" + bytes(8) + bytes([1, 0, len(header)]) + header + bytes(3))
    assert read_demo_metadata(path)["platform"] == "官匹"


@pytest.mark.parametrize(
    "info",
    [
        None,
        b"\x10\x80",
        b"\x10\x00",
        b"\x10\x01\x1a\x07broken",
        b"\x10" + _varint(2**32),
        b"\x10\x01" * (1024**2 // 2 + 1),
    ],
    ids=["missing", "invalid-varint", "zero", "truncated", "out-of-range", "oversized"],
)
def test_missing_or_bad_sidecar_falls_back_to_file_time(demo, info):
    if info is not None:
        demo.with_suffix(".dem.info").write_bytes(info)
    assert read_demo_metadata(demo) == {
        "platform": "5E",
        "matchTime": "2026-12-01_2130",
        "timeSource": "file",
    }


def test_unrecognized_header_samples_matchmaking_properties(monkeypatch, tmp_path):
    demo = tmp_path / "g123-session.dem"
    demo.write_bytes(b"PBDEMS2\0synthetic")

    class Parser:
        def __init__(self, path):
            assert Path(path) == demo

        def parse_header(self):
            return {"server_name": "Synthetic"}

        def parse_event(self, event, *, other):
            assert (event, other) == (
                "round_start",
                ["is_valve_dedicated_server", "is_matchmaking"],
            )
            return SimpleNamespace(to_dict=lambda _: [{"is_matchmaking": True}])

    monkeypatch.setitem(sys.modules, "demoparser2", SimpleNamespace(DemoParser=Parser))
    assert read_demo_metadata(demo)["platform"] == "官匹"

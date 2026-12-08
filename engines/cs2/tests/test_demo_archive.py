import bz2
import gzip
import io
import os
import zipfile
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace

import pytest

from cs2_engine import demo_archive, demo_metadata
from cs2_engine.demo_archive import extract_archive, list_archive
from cs2_engine.module_control import module_cancellation
from cs2_engine.record_task import RecordError


@pytest.fixture
def payload():
    return b"PBDEMS2\0" + os.urandom(260)


@pytest.fixture
def cache(tmp_path):
    directory = tmp_path / "cache"
    directory.mkdir()
    return directory


def _zip(path: Path, entries: dict[str, bytes]) -> Path:
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for name, data in entries.items():
            archive.writestr(name, data)
    return path


def _select(path, cache, entry_id=0):
    return extract_archive(path, entry_id, cache, lambda _: None)


def test_zip_lists_without_opening_entries_and_extracts_only_the_selection(
    tmp_path, cache, payload, monkeypatch
):
    archive = _zip(
        tmp_path / "demos.ZIP",
        {
            "first.dem": payload,
            "rounds/半决赛/FINAL.DEM": payload + b"selected",
            "rounds/半决赛/FINAL.DEM.INFO": b"fixture-sidecar",
            "rounds/other/FINAL.DEM.INFO": b"unrelated",
            "__MACOSX/EXTRA.DEM": b"metadata",
            "rounds/.hidden/deep.dem": b"hidden",
            ".secret.dem": b"hidden",
        },
    )
    original = archive.read_bytes()
    timestamp = archive.stat().st_mtime_ns
    with monkeypatch.context() as context:
        context.setattr(zipfile.ZipFile, "open", lambda *_: pytest.fail("目录读取不应打开内容"))
        entries = list_archive(archive)
    assert entries == [
        {"id": 0, "name": "first.dem", "sizeBytes": len(payload)},
        {"id": 1, "name": "rounds/半决赛/FINAL.DEM", "sizeBytes": len(payload) + 8},
    ]
    assert not list(cache.iterdir())
    progress = []
    assert extract_archive(archive, 1, cache, progress.append) == "FINAL.DEM"
    assert (cache / "demo.dem").read_bytes() == payload + b"selected"
    assert (cache / "demo.dem.info").read_bytes() == b"fixture-sidecar"
    assert sorted(file.name for file in cache.iterdir()) == ["demo.dem", "demo.dem.info"]
    assert progress == [0, 99, 100]
    assert archive.stat().st_mtime_ns == timestamp and archive.read_bytes() == original


def test_zip_recovers_legacy_gbk_display_path(tmp_path, cache, payload):
    class GbkMember(zipfile.ZipInfo):
        def _encodeFilenameFlags(self):
            return self.filename.encode("gbk"), self.flag_bits & ~0x800

    path = tmp_path / "legacy.zip"
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr(GbkMember("比赛/中文.DEM"), payload)
    assert list_archive(path) == [{"id": 0, "name": "比赛/中文.DEM", "sizeBytes": len(payload)}]
    assert _select(path, cache) == "中文.DEM"
    assert (cache / "demo.dem").read_bytes() == payload


def test_zip_falls_back_to_the_original_name_when_gbk_recovery_fails(tmp_path):
    class LegacyMember(zipfile.ZipInfo):
        def _encodeFilenameFlags(self):
            return self.filename.encode("cp437"), self.flag_bits & ~0x800

    path = tmp_path / "legacy.zip"
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr(LegacyMember("é.dem"), b"fixture")
    assert list_archive(path) == [{"id": 0, "name": "é.dem", "sizeBytes": 7}]


def test_zip_ignores_path_traversal_and_does_not_use_member_names_for_output(
    tmp_path, cache, payload
):
    path = _zip(
        tmp_path / "paths.zip",
        {
            "../outside.dem": payload,
            "folder/../elsewhere.DEM": payload,
            "/top-level.dem": payload,
            "C:/folder/absolute.dem": payload,
            "safe/a/b/demo.dem": payload,
        },
    )
    assert [entry["id"] for entry in list_archive(path)] == [4]
    with pytest.raises(RecordError, match="重新选择"):
        _select(path, cache)
    assert _select(path, cache, 4) == "demo.dem"
    assert [file.name for file in cache.iterdir()] == ["demo.dem"]
    assert sorted(file.name for file in tmp_path.iterdir()) == ["cache", "paths.zip"]


@pytest.mark.parametrize(
    ("name", "message"),
    [
        ("notes.txt", "压缩包里没有 .dem 文件"),
        ("nested/inner.7Z", "不支持压缩包里套压缩包，请先解开外层"),
        ("nested/inner.DEM.GZ", "不支持压缩包里套压缩包，请先解开外层"),
    ],
)
def test_zip_reports_no_demo_or_nested_archive(tmp_path, name, message):
    path = _zip(tmp_path / "non-demo.zip", {name: b"synthetic"})
    with pytest.raises(RecordError, match=message):
        list_archive(path)


@pytest.mark.parametrize(
    ("field", "value", "message"),
    [
        ("flag_bits", 1, "压缩包有密码，暂不支持"),
        ("compress_type", 202, "这个压缩包的压缩方式暂不支持，请先解压后再拖入 .dem"),
    ],
)
def test_selected_bad_compression_or_encryption_is_a_localized_error(
    tmp_path, cache, payload, monkeypatch, field, value, message
):
    path = _zip(tmp_path / "unsupported.zip", {"fixture.dem": payload})
    list_entries = zipfile.ZipFile.infolist

    def entry_flags(archive):
        entries = list_entries(archive)
        setattr(entries[0], field, value)
        return entries

    monkeypatch.setattr(zipfile.ZipFile, "infolist", entry_flags)
    assert len(list_archive(path)) == 1
    with pytest.raises(RecordError, match=message):
        _select(path, cache)
    assert not list(cache.iterdir())


def test_zip_reports_overrun_despite_declaration_and_removes_partial_file(
    tmp_path, cache, payload, monkeypatch
):
    path = _zip(tmp_path / "synthetic.zip", {"fixture.dem": payload})

    def overrun(_archive, metadata, *_args, **_kwargs):
        assert metadata.file_size == len(payload) + 1
        return io.BytesIO(payload + b"x")

    monkeypatch.setattr(zipfile.ZipFile, "open", overrun)
    with pytest.raises(RecordError, match="压缩包已损坏"):
        _select(path, cache)
    assert not list(cache.iterdir())


@pytest.mark.parametrize(
    ("suffix", "compress"), [("DEM.GZ", gzip.compress), ("DEM.BZ2", bz2.compress)]
)
def test_single_compressed_demo_is_accepted(tmp_path, cache, payload, suffix, compress):
    path = tmp_path / f"fixture.{suffix}"
    path.write_bytes(compress(payload))
    assert list_archive(path) == [{"id": 0, "name": "fixture.DEM", "sizeBytes": None}]
    assert _select(path, cache) == "fixture.DEM"
    assert (cache / "demo.dem").read_bytes() == payload
    assert not (cache / "demo.dem.info").exists()


@pytest.mark.parametrize("suffix", ["rar", "7Z", "zst", "tar", "tar.gz", "bz2"])
def test_unsupported_compressed_formats_have_the_requested_prompt(tmp_path, suffix):
    with pytest.raises(RecordError, match="暂不支持这种压缩格式，请先解压后再拖入 .dem"):
        list_archive(tmp_path / f"fixture.{suffix}")


@pytest.mark.parametrize("kind", ["zip", "gz", "bz2"])
def test_demo_limit_is_enforced_without_a_large_fixture(
    tmp_path, cache, payload, monkeypatch, kind
):
    monkeypatch.setattr(demo_archive, "_DEMO_LIMIT", len(payload) - 1)
    path = tmp_path / ("demos.zip" if kind == "zip" else f"fixture.dem.{kind}")
    if kind == "zip":
        _zip(path, {"fixture.dem": payload})
    else:
        path.write_bytes(gzip.compress(payload) if kind == "gz" else bz2.compress(payload))
    with pytest.raises(RecordError, match="超过 4 GB"):
        _select(path, cache)
    assert not list(cache.iterdir())


def test_zip_checks_declared_size_and_reserve_before_extraction(
    tmp_path, cache, payload, monkeypatch
):
    path = _zip(tmp_path / "synthetic.zip", {"fixture.dem": payload})
    monkeypatch.setattr(
        demo_archive, "disk_usage", lambda _: SimpleNamespace(free=demo_archive._FREE_MARGIN)
    )
    with pytest.raises(RecordError, match="磁盘空间不足，解压需要约"):
        _select(path, cache)
    assert not list(cache.iterdir())


def test_unknown_size_periodically_checks_free_space_and_cleans_up(
    tmp_path, cache, payload, monkeypatch
):
    path = tmp_path / "fixture.dem.bz2"
    path.write_bytes(bz2.compress(payload))
    monkeypatch.setattr(demo_archive, "_SPACE_INTERVAL", 32)
    monkeypatch.setattr(demo_archive, "_CHUNK_SIZE", 8)
    calls = iter([10**9, 10**9, 0])
    monkeypatch.setattr(demo_archive, "disk_usage", lambda _: SimpleNamespace(free=next(calls)))
    with pytest.raises(RecordError, match="磁盘空间不足"):
        _select(path, cache)
    assert not list(cache.iterdir())


def test_invalid_header_is_rejected_and_removes_extracted_files(tmp_path, cache):
    path = _zip(
        tmp_path / "synthetic.zip",
        {"fixture.dem": b"not a demo", "fixture.dem.info": b"fixture sidecar"},
    )
    with pytest.raises(RecordError, match="压缩包里的文件不是 CS2 demo"):
        _select(path, cache)
    assert not list(cache.iterdir())


@pytest.mark.parametrize(
    ("suffix", "encode"), [("zip", None), ("dem.gz", gzip.compress), ("dem.bz2", bz2.compress)]
)
def test_cancelling_extraction_cleans_partial_files(tmp_path, cache, payload, suffix, encode):
    path = tmp_path / f"fixture.{suffix}"
    if encode is None:
        _zip(path, {"demo.dem": payload})
    else:
        path.write_bytes(encode(payload))
    marker = tmp_path / "cancel"

    def cancel(value):
        if value:
            marker.touch()

    with module_cancellation(marker), pytest.raises(KeyboardInterrupt):
        extract_archive(path, 0, cache, cancel)
    assert marker.is_file()
    assert not list(cache.iterdir())


def _varint(value: int) -> bytes:
    result = []
    while value >= 0x80:
        result.append((value & 0x7F) | 0x80)
        value >>= 7
    return bytes([*result, value])


@pytest.mark.parametrize("with_info", [False, True])
def test_match_info_precedes_zip_entry_time_and_archive_mtime(
    tmp_path, cache, payload, monkeypatch, with_info
):
    zip_date = datetime(2025, 5, 20, 12, 45)
    match_date = datetime(2024, 8, 5, 21, 15)
    original_date = datetime(2026, 5, 10, 1, 30)
    path = tmp_path / "fixture.zip"
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr(zipfile.ZipInfo("rounds/demo.dem", zip_date.timetuple()[:6]), payload)
        if with_info:
            match_time = b"\x10" + _varint(int(match_date.timestamp()))
            archive.writestr("rounds/demo.dem.info", match_time)
    os.utime(path, (original_date.timestamp(), original_date.timestamp()))
    _select(path, cache)
    monkeypatch.setattr(demo_metadata, "_header_and_rules", lambda _: {})
    assert demo_metadata.read_demo_metadata(cache / "demo.dem") == {
        "platform": "其他",
        "matchTime": match_date.strftime("%Y-%m-%d_%H%M")
        if with_info
        else zip_date.strftime("%Y-%m-%d_%H%M"),
        "timeSource": "match" if with_info else "file",
    }


@pytest.mark.parametrize("kind, has_mtime", [("gz", True), ("gz", False), ("bz2", False)])
def test_gzip_header_mtime_and_archive_mtime_fallback(tmp_path, cache, payload, kind, has_mtime):
    path = tmp_path / f"fixture.dem.{kind}"
    header_time = int(datetime(2024, 4, 30, 18, 0).timestamp())
    source_time = int(datetime(2025, 5, 10, 11, 0).timestamp())
    path.write_bytes(
        gzip.compress(payload, mtime=header_time if has_mtime else 0)
        if kind == "gz"
        else bz2.compress(payload)
    )
    os.utime(path, (source_time, source_time))
    _select(path, cache)
    assert (cache / "demo.dem").stat().st_mtime == (header_time if has_mtime else source_time)

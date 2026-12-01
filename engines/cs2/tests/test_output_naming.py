from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from cs2_engine.output_naming import BatchNaming, create_batch_directory, windows_component


def test_new_output_is_a_direct_child_with_chinese_name(tmp_path):
    naming = BatchNaming.from_fields("官匹", "2026-12-01_2130")
    parent = tmp_path / "成品"
    assert create_batch_directory(parent, naming) == parent / "官匹_2026-12-01_2130"


def test_existing_folders_and_files_survive_concurrent_batches(tmp_path):
    naming = BatchNaming.from_fields("完美", "2026-12-01_2130")
    first = tmp_path / naming.folder
    first.mkdir()
    video = first / "高光合集.mp4"
    video.write_bytes(b"verified synthetic video")
    second = tmp_path / f"{naming.folder}_2"
    second.write_bytes(b"existing synthetic file")
    with ThreadPoolExecutor(max_workers=2) as pool:
        created = set(pool.map(lambda _: create_batch_directory(tmp_path, naming), range(2)))
    assert created == {tmp_path / f"{naming.folder}_3", tmp_path / f"{naming.folder}_4"}
    assert video.read_bytes() == b"verified synthetic video"
    assert second.read_bytes() == b"existing synthetic file"


def test_existing_directory_link_is_never_followed(tmp_path):
    naming = BatchNaming.from_fields("FACEIT", "2026-12-01_2130")
    other = tmp_path / "已有目录"
    other.mkdir()
    try:
        (tmp_path / naming.folder).symlink_to(other, target_is_directory=True)
    except OSError:
        pytest.skip("当前系统不允许创建测试目录链接")
    assert create_batch_directory(tmp_path, naming) == tmp_path / f"{naming.folder}_2"
    assert not list(other.iterdir())


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        ("高光:<测试>\\片段? .", "高光__测试__片段_"),
        ("AUX.mp4", "_AUX.mp4"),
        (".. ", "_"),
        ("合集", "合集"),
    ],
)
def test_windows_components_clean_illegal_and_reserved_names(value, expected):
    component = windows_component(value)
    assert component == expected
    assert Path(component).name == component

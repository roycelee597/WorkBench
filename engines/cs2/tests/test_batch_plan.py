import pytest

from cs2_engine import __main__ as cli
from cs2_engine import batch
from cs2_engine.batch_plan import (
    format_highlights,
    number_highlights,
    plan_batch,
    select_highlights,
)
from cs2_engine.models import Demo, Kill, Player, Round
from cs2_engine.record_task import RecordError
from cs2_engine.rules import Rules
from cs2_engine.scoring import RecordingContent, score_demo


def _highlight(round_number: int, start: int, end: int, *types: str) -> dict:
    return {
        "round": round_number,
        "types": list(types),
        "tags": ["3K"],
        "start_tick": start,
        "end_tick": end,
        "duration_s": (end - start) / 64,
        "victim_povs": [],
    }


def _kill(tick: int, victim_id: str | None) -> Kill:
    return Kill(tick, "target", victim_id, 2, 3, "deagle")


def test_rewind_diagnostic_uses_round_ends_and_skips_an_incomplete_round():
    demo = Demo(
        64,
        (),
        (
            Round(1, 0, 300, 2, clip_end_tick=300),
            Round(2, 320, 500, None, clip_end_tick=510),
            Round(3, 520, 700, None, clip_end_tick=700),
        ),
    )
    assert cli._round_end_ticks(demo) == (300, 500)


def test_numbering_list_and_selection_match_existing_clip_positions():
    original = [
        _highlight(2, 100, 164, "multikill"),
        _highlight(4, 200, 264, "onetap"),
        _highlight(7, 400, 480, "quick_kills", "special"),
    ]
    numbered = number_highlights(original)

    assert all("id" not in item for item in original)
    assert numbered == number_highlights(original)
    assert [item["id"] for item in numbered] == [1, 2, 3]
    assert select_highlights(numbered, "3, 1, 1", False) == [numbered[0], numbered[2]]
    assert select_highlights(numbered, None, True) == numbered
    assert format_highlights(numbered).splitlines() == [
        "编号\t回合\t类型 / 标签\t时长",
        "1\t2\tmultikill / 3K\t1.00 秒",
        "2\t4\tonetap / 3K\t1.00 秒",
        "3\t7\tquick_kills, special / 3K\t1.25 秒",
    ]


@pytest.mark.parametrize("selection", ["", "1,,2", "a", "１", "0,9", "1,8"])
def test_invalid_selection_reports_valid_ids(selection):
    highlights = number_highlights([_highlight(1, 100, 200), _highlight(2, 300, 500)])

    with pytest.raises(RecordError, match="可选编号为 1, 2") as result:
        select_highlights(highlights, selection, False)

    assert result.value.code == "INVALID_TASK"


def test_empty_highlights_has_a_readable_message_and_no_default_selection():
    assert format_highlights([]) == "没有可选高光。"
    with pytest.raises(RecordError, match="没有可选高光"):
        select_highlights([], None, True)


def test_victim_windows_allow_round_end_animation_but_clip_at_next_round_and_demo_end():
    round_one = Round(
        1, 100, 270, 2, kills=(_kill(145, "first"), _kill(270, "bot:9")), clip_end_tick=320
    )
    round_two = Round(2, 300, 420, 2, kills=(_kill(420, "last"),), clip_end_tick=440)
    highlights = number_highlights(
        [_highlight(1, 140, 278, "multikill"), _highlight(2, 370, 438, "onetap")]
    )

    clips = plan_batch(
        Demo(64.0, (), (round_two, round_one)),
        "target",
        list(reversed(highlights)),
        victim_before=1.5,
        victim_after=1,
    )

    players, victims = clips[:2], clips[2:]
    assert [clip.segment.index for clip in players] == [1, 2]
    assert [clip.perspective for clip in clips] == [
        "player",
        "player",
        "victim",
        "victim",
        "victim",
    ]
    assert [(clip.segment.start_tick, clip.segment.end_tick) for clip in victims] == [
        (100, 209),
        (174, 299),
        (324, 440),
    ]
    assert [clip.target_id for clip in victims] == ["first", "bot:9", "last"]
    assert [clip.death_tick for clip in victims] == [145, 270, 420]
    assert [clip.kill_index for clip in victims] == [1, 2, 1]
    assert victims[1].segment.duration_s == (299 - 174) / 64
    assert victims[1].filename == "001-r01-multikill-victim-02.mp4"


def test_overlapping_highlights_include_each_enemy_death_once_and_keep_unknown_victims():
    round_ = Round(
        4,
        20,
        200,
        2,
        kills=(
            _kill(121, "one"),
            _kill(121, "one"),
            _kill(121, "two"),
            Kill(124, "target", "teammate", 2, 2, "deagle"),
            Kill(125, "opponent", "other", 3, 2, "deagle"),
            _kill(130, None),
        ),
        clip_end_tick=245,
    )
    highlights = number_highlights([_highlight(4, 70, 123), _highlight(4, 110, 145)])

    clips = plan_batch(
        Demo(64.0, (), (round_,)),
        "target",
        highlights,
        victim_before=3,
        victim_after=0,
    )

    victims = [clip for clip in clips if clip.perspective == "victim"]
    assert [(clip.target_id, clip.death_tick, clip.segment.index) for clip in victims] == [
        ("one", 121, 1),
        ("two", 121, 1),
        (None, 130, 2),
    ]
    assert all(clip.segment.start_tick == 20 for clip in victims)


@pytest.mark.parametrize("victim_compilation", [False, True])
def test_extra_clips_keep_numbering_and_chronology_and_use_only_their_own_kills(victim_compilation):
    round_ = Round(
        4,
        80,
        950,
        2,
        kills=(
            _kill(400, "same-tick-unscheduled"),
            Kill(400, "target", "sniper-victim", 2, 3, "awp"),
            _kill(650, "first-generic-victim"),
            _kill(660, "second-generic-victim"),
            _kill(800, "highlight-victim"),
        ),
    )
    highlight = _highlight(4, 690, 890, "onetap")
    sniper = dict(_highlight(4, 210, 500, "sniper"), kill_indices=[1], kill_ticks=[400])
    generic = dict(_highlight(4, 455, 750, "kill"), kill_indices=[2, 3], kill_ticks=[650, 660])
    selected = number_highlights([highlight, sniper, generic])
    clips = plan_batch(
        Demo(64, (), (round_,)),
        "target",
        selected,
        victim_before=3,
        victim_after=1,
        victim_compilation=victim_compilation,
        xray_by_highlight={1: False, 2: True},
    )

    # 列表的现有高光编号在前，录制及拼接仍按实际时间排列。
    assert [entry["id"] for entry in selected] == [1, 2, 3]
    players = [clip for clip in clips if clip.perspective == "player"]
    assert [clip.segment.index for clip in players] == [2, 3, 1]
    assert [clip.kind for clip in players] == ["sniper", "kill", "onetap"]
    assert [clip.filename for clip in players] == [
        "002-r04-狙杀.mp4",
        "003-r04-击杀.mp4",
        "001-r04-onetap.mp4",
    ]
    assert [clip.segment.duration_s for clip in players] == [290 / 64, 295 / 64, 200 / 64]
    assert [clip.xray for clip in players] == [True, None, False]
    victims = [clip for clip in clips if clip.perspective == "victim"]
    if not victim_compilation:
        assert not victims
        return
    assert [(clip.segment.index, clip.kill_index, clip.target_id) for clip in victims] == [
        (2, 1, "sniper-victim"),
        (3, 1, "first-generic-victim"),
        (3, 2, "second-generic-victim"),
        (1, 1, "highlight-victim"),
    ]
    assert [(clip.segment.start_tick, clip.segment.end_tick) for clip in victims] == [
        (208, 464),
        (458, 714),
        (468, 724),
        (608, 864),
    ]
    assert [clip.filename for clip in victims[:2]] == [
        "002-r04-狙杀-victim-01.mp4",
        "003-r04-击杀-victim-01.mp4",
    ]
    assert all(clip.xray is None for clip in victims)


def test_combined_clips_plan_absorbed_victim_once_and_exclude_other_deaths_at_same_tick():
    demo = Demo(
        64,
        (),
        (
            Round(
                4,
                1000,
                3000,
                2,
                kills=(
                    Kill(1500, "target", "earlier-sniper", 2, 3, "awp"),
                    Kill(2000, "target", "first-highlight", 2, 3, "deagle", penetrated=1),
                    _kill(2096, "highlight-end"),
                    _kill(2110, "other-weapon-at-same-tick"),
                    Kill(2110, "target", "absorbed-sniper", 2, 3, "awp"),
                    _kill(2120, "other-death-in-padding"),
                    _kill(2138, "next-highlight-start"),
                    Kill(2330, "target", "second-highlight", 2, 3, "deagle", penetrated=1),
                ),
            ),
        ),
    )
    rules = Rules(merge_gap_s=0)
    original = number_highlights(score_demo(demo, "target", ("special",), rules))
    combined = number_highlights(
        score_demo(demo, "target", ("special",), rules, content=RecordingContent(snipers=True))
    )
    assert [(clip["id"], clip["start_tick"], clip["end_tick"]) for clip in original] == [
        (1, 1808, 2096),
        (2, 2138, 2426),
    ]
    assert [(clip["id"], clip["start_tick"], clip["end_tick"]) for clip in combined] == [
        (1, 1808, 2138),
        (2, 2138, 2426),
        (3, 1308, 1596),
    ]

    def plan(highlights):
        return plan_batch(demo, "target", highlights, victim_before=3, victim_after=1)

    original_clips = plan(original)
    combined_clips = plan(combined)
    players = [clip for clip in combined_clips if clip.perspective == "player"]
    assert [clip.filename for clip in players] == [
        "003-r04-狙杀.mp4",
        *[clip.filename for clip in original_clips if clip.perspective == "player"],
    ]
    assert players[1].segment.duration_s == (2138 - 1808) / 64
    assert [clip.target_id for clip in original_clips if clip.perspective == "victim"] == [
        "first-highlight",
        "highlight-end",
        "next-highlight-start",
        "second-highlight",
    ]
    victims = [clip for clip in combined_clips if clip.perspective == "victim"]
    assert [(clip.segment.index, clip.target_id) for clip in victims] == [
        (3, "earlier-sniper"),
        (1, "first-highlight"),
        (1, "highlight-end"),
        (1, "absorbed-sniper"),
        (2, "next-highlight-start"),
        (2, "second-highlight"),
    ]


@pytest.mark.parametrize("before, after", [(-1, 1), (0, 1), (float("nan"), 1), (1, float("inf"))])
def test_invalid_victim_timing_is_rejected(before, after):
    with pytest.raises(RecordError, match="死亡前秒数须大于零"):
        plan_batch(Demo(64.0, (), ()), "target", [], victim_before=before, victim_after=after)


@pytest.mark.parametrize(
    "flags, xray, windows",
    [
        ([], False, (128, 384)),
        (["--xray"], True, (128, 384)),
        (["--no-xray", "--victim-before", "2", "--victim-after", "0.5"], False, (192, 352)),
    ],
)
@pytest.mark.parametrize(
    "explicit_work, keep_raw, success",
    [(False, False, True), (False, True, True), (True, False, True), (False, False, False)],
    ids=["empty-default", "kept-raw", "explicit-work", "failed-recording"],
)
def test_batch_cli_victim_defaults_xray_and_work_directory(
    tmp_path, monkeypatch, flags, xray, windows, explicit_work, keep_raw, success
):
    player = Player("target", "Synthetic")
    demo = Demo(64.0, (player,), (Round(1, 0, 500, 2, kills=(_kill(320, "victim"),)),))
    monkeypatch.setattr(cli, "_parse_demo", lambda _: demo)
    monkeypatch.setattr(cli, "score_demo", lambda *_args, **_kwargs: [_highlight(1, 250, 350)])
    work = tmp_path / ("work" if explicit_work else ".cs2-work")

    def record_batch(template, clips, *_args, round_end_ticks, on_take_warning):
        assert template.xray is xray
        assert template.work_dir == work
        assert template.output_dir == tmp_path
        assert template.keep_raw is keep_raw
        assert tuple(round_end_ticks) == (500,)
        assert callable(on_take_warning)
        player_clip, victim_clip = clips
        assert player_clip.perspective == "player"
        assert victim_clip.perspective == "victim"
        assert (victim_clip.segment.start_tick, victim_clip.segment.end_tick) == windows
        assert victim_clip.segment.duration_s == (windows[1] - windows[0]) / 64
        work.mkdir()
        if keep_raw:
            (work / "batch-raw-test").mkdir()
        return {"output_dir": str(tmp_path), "compilations": {"player": {}} if success else {}}

    monkeypatch.setattr(batch, "record_batch", record_batch)
    storage_flags = ["--work-dir", str(work)] if explicit_work else []
    if keep_raw:
        storage_flags.append("--keep-raw")
    assert cli.main(
        [
            "record-batch",
            "--demo",
            str(tmp_path / "demo.dem"),
            "--player",
            "Synthetic",
            "--all",
            "--output-dir",
            str(tmp_path),
            "--cs2-path",
            str(tmp_path),
            "--hlae-path",
            str(tmp_path),
            "--ffmpeg-path",
            str(tmp_path),
            *flags,
            *storage_flags,
        ]
    ) == (0 if success else 1)
    assert work.exists() == (explicit_work or keep_raw or not success)


def test_list_help_explains_which_inspect_numbers_match(capsys):
    with pytest.raises(SystemExit) as result:
        cli.main(["list-highlights", "--help"])

    assert result.value.code == 0
    help_text = capsys.readouterr().out
    assert "使用相同选项与规则时，编号与 inspect 一致" in help_text
    assert all(flag in help_text for flag in ("--no-highlights", "--all-snipers", "--all-kills"))

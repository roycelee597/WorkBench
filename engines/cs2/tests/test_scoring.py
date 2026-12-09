"""合成事件覆盖高光判定及其时间窗口边界。"""

from dataclasses import replace
from itertools import pairwise
from random import Random
from unittest.mock import patch

import pytest

from cs2_engine import scoring
from cs2_engine.models import AliveState, Demo, Kill, Player, Round, Shot
from cs2_engine.rules import HIGHLIGHT_TYPES, Rules, parse_rules
from cs2_engine.scoring import HighlightPreview, RecordingContent, recording_choices, score_demo

TARGET = "target"
TEAMMATE = "teammate"
ENEMIES = ("enemy-a", "enemy-b", "enemy-c", "enemy-d", "enemy-e")
TICK_RATE = 10.0
DEFAULT_RULES = Rules()
DEFAULT_CONTENT = RecordingContent()


def enemy_kill(tick: int, victim: str, weapon: str = "ak47") -> Kill:
    return Kill(tick, TARGET, victim, 2, 3, weapon)


def score(
    *rounds: Round,
    types: tuple[str, ...] = HIGHLIGHT_TYPES,
    rules: Rules = DEFAULT_RULES,
    victim_pov: bool = False,
    content: RecordingContent = DEFAULT_CONTENT,
    tick_rate: float = TICK_RATE,
) -> list[HighlightPreview]:
    demo = Demo(tick_rate, (Player(TARGET, "合成玩家"),), rounds)
    return score_demo(demo, TARGET, types, rules, victim_pov=victim_pov, content=content)


def windows(clips: list[HighlightPreview]) -> list[tuple[int, int, int]]:
    return [(clip["round"], clip["start_tick"], clip["end_tick"]) for clip in clips]


def test_merges_types_and_keeps_victim_povs_in_kill_order():
    first = replace(enemy_kill(200, ENEMIES[0], "knife_karambit"), penetrated=1)
    second = enemy_kill(223, ENEMIES[1], "taser")
    third = enemy_kill(270, ENEMIES[2])
    round_ = Round(1, 100, 600, 2, (first, second, third))

    clips = score(round_, victim_pov=True)

    assert windows(clips) == [(1, 170, 285)]
    assert clips[0]["duration_s"] == 11.5
    assert set(clips[0]["types"]) == {"multikill", "quick_kills", "special", "knife", "zeus"}
    assert set(clips[0]["tags"]) == {"3K", "quick_kills", "wallbang", "knife", "zeus"}
    assert clips[0]["victim_povs"] == [
        {
            "steamid64": victim,
            "death_tick": tick,
            "start_tick": tick - 20,
            "end_tick": tick + 5,
            "duration_s": 2.5,
        }
        for victim, tick in zip(ENEMIES[:3], (200, 223, 270), strict=True)
    ]
    assert score(round_)[0]["victim_povs"] == []


def test_ignores_teamkills_suicides_unknown_teams_and_other_players():
    enemy = enemy_kill(205, ENEMIES[0], "knife")
    kills = (
        enemy,
        replace(enemy, tick=207, victim_id=TEAMMATE, victim_team=2),
        replace(enemy, tick=209, victim_id=TARGET),
        replace(enemy, tick=212, victim_id=ENEMIES[1], victim_team=None),
        replace(enemy, tick=216, attacker_id=TEAMMATE, victim_id=ENEMIES[2]),
    )
    round_ = Round(1, 100, 600, 2, kills)

    clips = score(round_, victim_pov=True)

    assert windows(clips) == [(1, 175, 220)]
    assert set(clips[0]["types"]) == {"knife", "special"}
    assert [pov["steamid64"] for pov in clips[0]["victim_povs"]] == [ENEMIES[0]]


@pytest.mark.parametrize(("kill_count", "tag"), [(3, "3K"), (4, "4K"), (5, "ACE")])
def test_multikill_covers_first_to_last_kill(kill_count, tag):
    kills = tuple(enemy_kill(200 + i * 70, ENEMIES[i]) for i in range(kill_count))
    round_ = Round(1, 100, 600, 2, kills)

    clips = score(round_, types=("multikill",))

    assert windows(clips) == [(1, 170, kills[-1].tick + 15)]
    assert clips[0]["tags"] == [tag]
    assert "parts" not in clips[0]


@pytest.mark.parametrize(
    ("second_tick", "parts", "duration"),
    [
        (300, None, 17.5),
        (301, [{"start_tick": 170, "end_tick": 215}, {"start_tick": 271, "end_tick": 345}], 11.9),
    ],
)
def test_multikill_only_skips_gaps_strictly_over_ten_seconds(second_tick, parts, duration):
    ticks = (200, second_tick, 330)
    kills = tuple(enemy_kill(tick, victim) for tick, victim in zip(ticks, ENEMIES[:3], strict=True))
    round_ = Round(1, 100, 600, 2, kills)

    clips = score(round_, victim_pov=True)

    assert windows(clips) == [(1, 170, 345)]
    assert clips[0].get("parts") == parts
    assert clips[0]["duration_s"] == duration
    assert [
        (pov["death_tick"], pov["start_tick"], pov["end_tick"]) for pov in clips[0]["victim_povs"]
    ] == [(tick, tick - 20, tick + 5) for tick in ticks]


def test_other_highlights_keep_long_gaps():
    kills = (enemy_kill(200, ENEMIES[0], "knife"), enemy_kill(350, ENEMIES[1], "knife"))
    round_ = Round(1, 100, 600, 2, kills)

    clips = score(round_, types=("knife",), rules=replace(DEFAULT_RULES, merge_gap_s=11))

    assert windows(clips) == [(1, 170, 365)]
    assert "parts" not in clips[0]
    assert clips[0]["duration_s"] == 19.5


def test_duplicate_kill_rows_do_not_inflate_counts_or_duplicate_povs():
    first = enemy_kill(200, ENEMIES[0], "knife")
    second = enemy_kill(220, ENEMIES[1], "taser")
    round_ = Round(1, 100, 600, 2, (first, first, second))

    clips = score(round_, victim_pov=True)

    assert windows(clips) == [(1, 170, 235)]
    assert "multikill" not in clips[0]["types"]
    assert [pov["steamid64"] for pov in clips[0]["victim_povs"]] == list(ENEMIES[:2])


@pytest.mark.parametrize(("second_tick", "expected"), [(230, [(1, 170, 245)]), (231, [])])
def test_quick_kills_include_exact_window_limit(second_tick, expected):
    kills = (enemy_kill(200, ENEMIES[0]), enemy_kill(second_tick, ENEMIES[1]))
    round_ = Round(1, 100, 600, 2, kills)

    assert windows(score(round_, types=("quick_kills",))) == expected


def test_fractional_configured_window_keeps_exact_tick_boundary():
    kills = (enemy_kill(200, ENEMIES[0]), enemy_kill(229, ENEMIES[1]))
    round_ = Round(1, 100, 600, 2, kills)
    demo = Demo(100.0, (Player(TARGET, "合成玩家"),), (round_,))
    rules = parse_rules({"quick_kills_window_s": 0.29, "pre_s": 0, "post_s": 0})

    assert windows(score_demo(demo, TARGET, ("quick_kills",), rules)) == [(1, 200, 229)]


@pytest.mark.parametrize(
    ("weapon", "flags", "category", "tag"),
    [
        ("ak47", {"penetrated": 2}, "special", "wallbang"),
        ("ak47", {"attacker_in_air": True}, "special", "airborne"),
        ("ak47", {"attacker_blind": True}, "special", "blind"),
        ("ak47", {"through_smoke": True}, "special", "through_smoke"),
        ("knife_m9_bayonet", {}, "knife", "knife"),
        ("taser", {}, "zeus", "zeus"),
        ("awp", {"noscope": True}, "noscope", "noscope"),
        ("ssg08", {"noscope": True}, "noscope", "noscope"),
    ],
)
def test_individual_kill_types(weapon, flags, category, tag):
    kill = replace(enemy_kill(200, ENEMIES[0], weapon), **flags)
    round_ = Round(1, 100, 600, 2, (kill,))

    clips = score(round_, types=(category,))

    assert windows(clips) == [(1, 170, 215)]
    assert tag in clips[0]["tags"]


def test_selected_category_controls_windows_but_matching_tags_are_retained():
    first = enemy_kill(192, ENEMIES[0])
    second = replace(enemy_kill(225, ENEMIES[1], "ssg08"), noscope=True, penetrated=1)
    round_ = Round(1, 100, 600, 2, (first, second))
    rules = parse_rules({"quick_kills_window_s": 4})

    clips = score(round_, types=("noscope",), rules=rules, victim_pov=True)

    assert windows(clips) == [(1, 195, 240)]
    assert {"noscope", "wallbang"}.issubset(clips[0]["tags"])
    assert [pov["steamid64"] for pov in clips[0]["victim_povs"]] == [ENEMIES[1]]
    assert score(round_, types=()) == []


@pytest.mark.parametrize("weapon", ["ak47", "deagle"])
def test_onetap_requires_single_matching_fire_event(weapon):
    kill = replace(enemy_kill(200, ENEMIES[0], weapon), headshot=True)
    round_ = Round(1, 100, 600, 2, (kill,))
    shot = Shot(200, TARGET, weapon)
    unrelated = (Shot(189, TARGET, weapon), Shot(197, TEAMMATE, weapon), Shot(196, TARGET, "glock"))

    clips = score(replace(round_, shots=(*unrelated, shot)), types=("onetap",))

    assert clips[0]["tags"] == ["onetap"]
    no_fire = score(replace(round_, shots=unrelated), types=("onetap",))
    two_fires = score(replace(round_, shots=(Shot(190, TARGET, weapon), shot)), types=("onetap",))
    bodyshot = score(
        replace(round_, kills=(replace(kill, headshot=False),), shots=(shot,)), types=("onetap",)
    )
    assert no_fire == two_fires == bodyshot == []


@pytest.mark.parametrize(
    ("enemy_count", "winner", "expected"),
    [(2, 2, [(1, 190, 380)]), (1, 2, []), (2, 3, []), (2, None, [])],
)
def test_clutch_requires_becoming_last_alive_with_multiple_enemies_and_winning(
    enemy_count, winner, expected
):
    states = (
        AliveState(100, {2: frozenset((TARGET, TEAMMATE)), 3: frozenset(ENEMIES[:3])}),
        AliveState(190, {2: frozenset((TARGET,)), 3: frozenset(ENEMIES[:enemy_count])}),
    )
    kills = (enemy_kill(140, ENEMIES[2]), enemy_kill(220, ENEMIES[0]))
    round_ = Round(1, 100, 380, winner, kills, alive_states=states)

    clips = score(round_, types=("clutch",), victim_pov=True)

    assert windows(clips) == expected
    if expected:
        assert clips[0]["tags"] == ["1v2"]
        assert [pov["steamid64"] for pov in clips[0]["victim_povs"]] == [ENEMIES[0]]


def test_clutch_can_be_won_by_objective_without_a_kill():
    state = AliveState(190, {2: frozenset((TARGET,)), 3: frozenset(ENEMIES[:2])})
    round_ = Round(1, 100, 380, 2, alive_states=(state,))

    clips = score(round_, types=("clutch",), victim_pov=True)

    assert windows(clips) == [(1, 190, 380)]
    assert clips[0]["victim_povs"] == []


@pytest.mark.parametrize("types", [("clutch",), ("clutch", "multikill")])
def test_long_clutch_keeps_the_whole_round_ending_window(types):
    state = AliveState(150, {2: frozenset((TARGET,)), 3: frozenset(ENEMIES[:2])})
    ticks = (220, 390, 510)
    kills = tuple(enemy_kill(tick, victim) for tick, victim in zip(ticks, ENEMIES[:3], strict=True))
    round_ = Round(1, 100, 600, 2, kills, alive_states=(state,))

    clips = score(round_, types=types, victim_pov=True)

    assert windows(clips) == [(1, 150, 600)]
    assert clips[0]["duration_s"] == 45
    assert "parts" not in clips[0]
    assert "1v2" in clips[0]["tags"]
    assert [pov["death_tick"] for pov in clips[0]["victim_povs"]] == list(ticks)


@pytest.mark.parametrize(
    ("start", "parts", "duration"),
    [
        (330, [(110, 155), (230, 720)], 53.5),
        (420, [(110, 155), (230, 275), (420, 720)], 39.0),
    ],
)
def test_multikill_skips_only_long_gaps_before_clutch(start, parts, duration):
    states = (
        AliveState(100, {2: frozenset((TARGET, TEAMMATE)), 3: frozenset(ENEMIES[:4])}),
        AliveState(start, {2: frozenset((TARGET,)), 3: frozenset(ENEMIES[2:4])}),
    )
    ticks = (140, 260, 510, 680)
    kills = tuple(enemy_kill(tick, victim) for tick, victim in zip(ticks, ENEMIES[:4], strict=True))
    round_ = Round(1, 100, 720, 2, kills, alive_states=states)

    clips = score(round_, victim_pov=True)

    assert windows(clips) == [(1, 110, 720)]
    assert {"clutch", "multikill"}.issubset(clips[0]["types"])
    assert {"4K", "1v2"}.issubset(clips[0]["tags"])
    assert clips[0]["parts"] == [{"start_tick": first, "end_tick": last} for first, last in parts]
    assert clips[0]["duration_s"] == duration
    assert [pov["death_tick"] for pov in clips[0]["victim_povs"]] == list(ticks)


@pytest.mark.parametrize(
    ("second_tick", "expected"),
    [(184, [(1, 100, 199)]), (185, [(1, 100, 135), (1, 155, 200)])],
)
def test_merge_gap_is_strictly_less_than_configured_limit(second_tick, expected):
    kills = (enemy_kill(120, ENEMIES[0], "knife"), enemy_kill(second_tick, ENEMIES[1], "knife"))
    round_ = Round(1, 100, 200, 2, kills)

    assert windows(score(round_, types=("knife",))) == expected


def test_windows_and_victim_povs_are_clamped_to_their_round():
    round_1 = Round(1, 100, 200, 2, (enemy_kill(198, ENEMIES[0], "knife"),))
    round_2 = Round(2, 201, 300, 2, (enemy_kill(203, ENEMIES[0], "knife"),))

    clips = score(round_1, round_2, types=("knife",), victim_pov=True)

    assert windows(clips) == [(1, 168, 200), (2, 201, 218)]
    assert [(p["start_tick"], p["end_tick"]) for c in clips for p in c["victim_povs"]] == [
        (178, 200),
        (201, 208),
    ]


def test_round_ending_kill_can_include_post_roll_before_next_round():
    kills = (enemy_kill(200, ENEMIES[0], "knife"), enemy_kill(201, ENEMIES[1], "knife"))
    round_ = Round(1, 100, 200, 2, kills, clip_end_tick=212)

    clips = score(round_, types=("knife",), victim_pov=True)

    assert windows(clips) == [(1, 170, 212)]
    assert [(pov["death_tick"], pov["end_tick"]) for pov in clips[0]["victim_povs"]] == [
        (200, 205),
    ]


def test_task_rules_can_change_thresholds_window_lengths_and_special_labels():
    kills = (enemy_kill(200, ENEMIES[0], "knife"), enemy_kill(240, ENEMIES[1], "taser"))
    round_ = Round(1, 100, 600, 2, kills)
    rules = parse_rules(
        {
            "quick_kills_window_s": 4,
            "pre_s": 1,
            "post_s": 2,
            "victim_pre_s": 0.5,
            "victim_post_s": 1,
            "knife_as_special": False,
            "zeus_as_special": False,
        }
    )

    clips = score(round_, types=("quick_kills",), rules=rules, victim_pov=True)

    assert windows(clips) == [(1, 190, 260)]
    assert "special" not in clips[0]["types"]
    assert [pov["duration_s"] for pov in clips[0]["victim_povs"]] == [1.5, 1.5]


@pytest.mark.parametrize(
    "invalid",
    [[], {"pre_s": True}, {"pre_s": -0.1}, {"post_s": float("inf")}, {"unknown": 1}],
)
def test_invalid_rule_values_are_rejected(invalid):
    with pytest.raises(ValueError):
        parse_rules(invalid)


def test_default_recording_content_preserves_legacy_output():
    round_ = Round(
        1,
        100,
        600,
        2,
        (enemy_kill(200, ENEMIES[0], "knife"), enemy_kill(300, ENEMIES[1], "awp")),
    )
    demo = Demo(TICK_RATE, (Player(TARGET, "合成玩家"),), (round_,))

    assert score_demo(demo, TARGET, HIGHLIGHT_TYPES, DEFAULT_RULES) == [
        {
            "round": 1,
            "start_tick": 170,
            "end_tick": 215,
            "duration_s": 4.5,
            "types": ["knife", "special"],
            "tags": ["knife"],
            "victim_povs": [],
        }
    ]
    assert score_demo(demo, TARGET, (), DEFAULT_RULES) == []
    with pytest.raises(ValueError, match="请至少选择一种录制内容"):
        RecordingContent(highlights=False)


def test_snipers_normalize_weapon_names_and_ignore_auto_snipers_and_non_enemy_kills():
    first = enemy_kill(200, ENEMIES[0], " Weapon_AWP ")
    kills = (
        first,
        enemy_kill(270, ENEMIES[1], "SSG08"),
        enemy_kill(340, ENEMIES[2], "scar20"),
        enemy_kill(410, ENEMIES[3], "g3sg1"),
        replace(first, tick=480, victim_id=TEAMMATE, victim_team=2),
        replace(first, tick=550, victim_id=TARGET),
        replace(first, tick=620, attacker_id=TEAMMATE),
    )
    round_ = Round(1, 100, 700, 2, kills)

    clips = score(round_, content=RecordingContent(highlights=False, snipers=True))

    assert [clip["kill_ticks"] for clip in clips] == [[200], [270]]
    assert [clip["types"] for clip in clips] == [["sniper"], ["sniper"]]
    all_kills = score(round_, content=RecordingContent(highlights=False, kills=True))
    assert [clip["kill_ticks"] for clip in all_kills] == [[200], [270], [340], [410]]
    assert all(clip["types"] == ["kill"] for clip in all_kills)
    custom = parse_rules({"sniper_weapons": ["weapon_SCAR20"]})
    assert custom.sniper_weapons == ("scar20",)
    assert [
        clip["kill_ticks"]
        for clip in score(
            round_, rules=custom, content=RecordingContent(highlights=False, snipers=True)
        )
    ] == [[340]]


def test_extra_clips_merge_overlapping_windows_keep_sniper_priority_and_stay_in_round():
    first = Round(
        1,
        190,
        245,
        2,
        (
            enemy_kill(200, ENEMIES[0]),
            enemy_kill(220, ENEMIES[1], "awp"),
            enemy_kill(241, ENEMIES[2]),
        ),
        clip_end_tick=248,
    )
    second = Round(2, 249, 300, 2, (enemy_kill(250, ENEMIES[0], "ssg08"),))

    clips = score(second, first, content=RecordingContent(False, True, True), victim_pov=True)

    assert windows(clips) == [(1, 190, 248), (2, 249, 265)]
    assert [clip["duration_s"] for clip in clips] == [5.8, 1.6]
    assert [clip["types"] for clip in clips] == [["sniper"], ["sniper"]]
    assert [clip["kill_ticks"] for clip in clips] == [[200, 220, 241], [250]]
    assert [pov["death_tick"] for pov in clips[0]["victim_povs"]] == [200, 220, 241]
    assert all("parts" not in clip for clip in clips)


@pytest.mark.parametrize(
    ("second_tick", "expected"),
    [
        (221, [(1, 170, 236)]),
        (244, [(1, 170, 259)]),
        (245, [(1, 170, 260)]),
        (246, [(1, 170, 261)]),
        (264, [(1, 170, 279)]),
        (265, [(1, 170, 215), (1, 235, 280)]),
    ],
)
def test_extra_window_gap_uses_same_merge_boundary_as_legacy_highlights(second_tick, expected):
    kills = (enemy_kill(200, ENEMIES[0]), enemy_kill(second_tick, ENEMIES[1], "awp"))
    round_ = Round(1, 100, 600, 2, kills)

    assert windows(score(round_, content=RecordingContent(False, True, True))) == expected


@pytest.mark.parametrize(
    ("second_tick", "expected"),
    [(207, [(1, 197, 209)]), (208, [(1, 197, 202), (1, 205, 210)])],
)
def test_extra_window_rounds_padding_and_merge_gap_up_with_fractional_tick_rate(
    second_tick, expected
):
    kills = (enemy_kill(200, ENEMIES[0]), enemy_kill(second_tick, ENEMIES[1]))
    round_ = Round(1, 100, 600, 2, kills)
    rules = parse_rules({"pre_s": 0.22, "post_s": 0.13, "merge_gap_s": 0.22})

    clips = score(round_, rules=rules, content=RecordingContent(False, False, True), tick_rate=9.5)

    assert windows(clips) == expected
    assert [clip["duration_s"] for clip in clips] == [
        (end - start) / 9.5 for _, start, end in expected
    ]


def test_sniper_only_preserves_exact_membership_for_two_kills_at_same_tick():
    kills = (enemy_kill(200, ENEMIES[0]), enemy_kill(200, ENEMIES[1], "awp"))
    round_ = Round(1, 100, 600, 2, kills)

    [clip] = score(round_, content=RecordingContent(False, True), victim_pov=True)

    assert clip["kill_indices"] == [1]
    assert clip["kill_ticks"] == [200]
    assert [pov["steamid64"] for pov in clip["victim_povs"]] == [ENEMIES[1]]


def test_multikill_takes_priority_over_all_its_kills_when_enabled():
    kills = (
        enemy_kill(200, ENEMIES[0], "awp"),
        enemy_kill(400, ENEMIES[1]),
        enemy_kill(480, ENEMIES[2], "ssg08"),
    )
    round_ = Round(1, 100, 600, 2, kills)

    [high] = score(round_, content=RecordingContent(True, True, True))
    extras = score(round_, content=RecordingContent(False, True, True))

    assert high["types"] == ["multikill"]
    assert "parts" in high
    assert [clip["kill_ticks"] for clip in extras] == [[200], [400], [480]]


def test_clutch_has_priority_at_both_window_boundaries_and_keeps_extra_after_highlights():
    kills = (
        enemy_kill(199, ENEMIES[0], "awp"),
        enemy_kill(200, ENEMIES[1], "awp"),
        enemy_kill(340, ENEMIES[2]),
    )
    two_opponents = AliveState(200, {2: frozenset({TARGET}), 3: frozenset(ENEMIES[1:3])})
    round_ = Round(1, 100, 340, 2, kills, alive_states=(two_opponents,))

    clips = score(round_, types=("clutch",), content=RecordingContent(True, True, True))
    extras = score(round_, types=("clutch",), content=RecordingContent(False, True, True))

    assert clips[0]["start_tick"] == 200
    assert clips[0]["end_tick"] == 340
    assert [clip["kill_ticks"] for clip in clips[1:]] == [[199]]
    assert [clip["kill_ticks"] for clip in extras] == [[199, 200], [340]]


def test_knife_window_excludes_other_kills_in_padding_even_without_matching_tags():
    kills = (
        enemy_kill(169, ENEMIES[0], "awp"),
        enemy_kill(170, ENEMIES[1], "awp"),
        enemy_kill(200, ENEMIES[2], "knife"),
        enemy_kill(215, ENEMIES[3]),
        enemy_kill(216, ENEMIES[4]),
    )
    round_ = Round(1, 100, 500, 2, kills)

    clips = score(round_, types=("knife",), content=RecordingContent(True, True, True))
    extras = score(round_, types=("knife",), content=RecordingContent(False, True, True))

    assert windows(clips) == [(1, 170, 215), (1, 139, 170), (1, 215, 231)]
    assert [clip["kill_ticks"] for clip in clips[1:]] == [[169], [216]]
    assert [clip["kill_ticks"] for clip in extras] == [[169, 170, 200, 215, 216]]


def test_extra_window_is_clipped_to_both_highlight_edges_and_keeps_its_kill():
    kills = (
        enemy_kill(200, ENEMIES[0], "knife"),
        enemy_kill(237, ENEMIES[1], "awp"),
        enemy_kill(280, ENEMIES[2], "knife"),
    )
    round_ = Round(1, 100, 600, 2, kills)
    kwargs = {"types": ("knife",), "victim_pov": True}

    clips = score(round_, **kwargs, content=RecordingContent(True, True))

    assert clips[:2] == score(round_, **kwargs)
    assert windows(clips) == [(1, 170, 215), (1, 250, 295), (1, 215, 250)]
    extra = clips[2]
    assert extra["duration_s"] == 3.5
    assert extra["kill_ticks"] == [237]
    assert [pov["death_tick"] for pov in extra["victim_povs"]] == [237]


@pytest.mark.parametrize(
    ("middle_tick", "next_knife", "expected", "recipient"),
    [
        (216, 253, [(1, 170, 223), (1, 223, 268)], 0),
        (219, 253, [(1, 170, 223), (1, 223, 268)], 0),
        (222, 253, [(1, 170, 215), (1, 215, 268)], 1),
        (221, 255, [(1, 170, 215), (1, 225, 270), (1, 215, 225)], 2),
    ],
)
def test_clipped_extra_under_one_second_is_absorbed_by_the_nearest_highlight(
    middle_tick, next_knife, expected, recipient
):
    kills = (
        enemy_kill(200, ENEMIES[0], "knife"),
        enemy_kill(middle_tick, ENEMIES[1], "awp"),
        enemy_kill(next_knife, ENEMIES[2], "knife"),
    )
    round_ = Round(1, 100, 600, 2, kills)
    rules = replace(DEFAULT_RULES, merge_gap_s=0)
    legacy = score(round_, types=("knife",), rules=rules, victim_pov=True)

    clips = score(
        round_, types=("knife",), rules=rules, victim_pov=True, content=RecordingContent(True, True)
    )

    assert windows(clips) == expected
    assert [
        index
        for index, clip in enumerate(clips)
        if any(pov["death_tick"] == middle_tick for pov in clip["victim_povs"])
    ] == [recipient]
    if recipient < 2:
        assert clips[1 - recipient] == legacy[1 - recipient]
        assert clips[recipient]["types"] == legacy[recipient]["types"]
        assert clips[recipient]["tags"] == legacy[recipient]["tags"]
        assert clips[recipient]["absorbed_kill_indices"] == [1]
        assert clips[recipient]["highlight_ticks"] == (
            legacy[recipient]["start_tick"],
            legacy[recipient]["end_tick"],
        )
        expected_victims = sorted([middle_tick, [200, next_knife][recipient]])
        assert [pov["death_tick"] for pov in clips[recipient]["victim_povs"]] == expected_victims
    else:
        assert clips[:2] == legacy
        assert clips[2]["duration_s"] == 1.0
        assert clips[2]["kill_ticks"] == [middle_tick]


def test_short_extra_touching_only_round_edge_is_retained():
    round_ = Round(1, 200, 205, 2, (enemy_kill(203, ENEMIES[0]),))

    [clip] = score(round_, content=RecordingContent(True, False, True))

    assert windows([clip]) == [(1, 200, 205)]
    assert clip["kill_ticks"] == [203]


def test_absorbing_short_extra_extends_last_capture_part_without_filling_internal_skip():
    kills = (
        enemy_kill(200, ENEMIES[0], "knife"),
        enemy_kill(500, ENEMIES[1], "knife"),
        enemy_kill(518, ENEMIES[2], "awp"),
    )
    round_ = Round(1, 100, 520, 2, kills)
    rules = replace(DEFAULT_RULES, merge_gap_s=30)

    [legacy] = score(round_, types=("knife",), rules=rules, victim_pov=True)
    [clip] = score(
        round_, types=("knife",), rules=rules, victim_pov=True, content=RecordingContent(True, True)
    )

    assert legacy["parts"] == [
        {"start_tick": 170, "end_tick": 215},
        {"start_tick": 470, "end_tick": 515},
    ]
    assert windows([clip]) == [(1, 170, 520)]
    assert clip["parts"] == [
        {"start_tick": 170, "end_tick": 215},
        {"start_tick": 470, "end_tick": 520},
    ]
    assert clip["duration_s"] == 9.5
    assert [pov["death_tick"] for pov in clip["victim_povs"]] == [200, 500, 518]


def test_recording_choices_reuse_enemy_kills_and_legacy_preview_scoring():
    kills = (enemy_kill(200, ENEMIES[0], "knife"), enemy_kill(300, ENEMIES[1], "awp"))
    first = Round(1, 100, 500, 2, kills)
    second = Round(2, 501, 800, 2, (enemy_kill(600, ENEMIES[0]),))
    demo = Demo(TICK_RATE, (Player(TARGET, "合成玩家"),), (first, second))
    types = ("knife",)

    with (
        patch.object(scoring, "_enemy_kills", wraps=scoring._enemy_kills) as enemy_kills,
        patch.object(scoring, "_score_round", wraps=scoring._score_round) as score_round,
    ):
        choices = recording_choices(demo, TARGET, types, DEFAULT_RULES)

    assert enemy_kills.call_count == score_round.call_count == 2
    assert set(choices) == {"h", "s", "k", "hs", "hk", "sk", "hsk"}
    for key, clips in choices.items():
        content = RecordingContent("h" in key, "s" in key, "k" in key)
        assert clips == score_demo(demo, TARGET, types, DEFAULT_RULES, content=content)


def test_all_six_nondefault_combinations_have_nonoverlapping_windows_in_each_round():
    rng = Random(365271)
    for fixture in range(360):
        rounds = []
        for number in (1, 2, 3):
            start = number * 1000
            end = start + rng.randint(16, 250)
            ticks = sorted(rng.choices(range(start, end + 1), k=rng.randrange(len(ENEMIES) + 1)))
            kills = tuple(
                enemy_kill(tick, enemy, rng.choice(("awp", "ssg08", "ak47", "knife", "taser")))
                for tick, enemy in zip(ticks, ENEMIES, strict=False)
            )
            alive_states = ()
            if rng.randrange(4) == 0:
                lone_tick = rng.randint(start, end)
                alive_states = (
                    AliveState(lone_tick, {2: frozenset({TARGET}), 3: frozenset(ENEMIES)}),
                )
            rounds.append(
                Round(
                    number, start, end, 2, kills, alive_states=alive_states, clip_end_tick=end + 5
                )
            )
        rules = replace(
            DEFAULT_RULES,
            pre_s=rng.choice((0, 0.22, 1.5, 3)),
            post_s=rng.choice((0, 0.13, 1.5, 3)),
            merge_gap_s=rng.choice((0, 0.22, 0.5, 2, 5)),
        )
        types = tuple(kind for kind in HIGHLIGHT_TYPES if rng.choice((True, False)))
        demo = Demo(rng.choice((9.5, 10, 64)), (), tuple(rounds))

        choices = recording_choices(demo, TARGET, types, rules, victim_pov=True)

        assert choices["h"] == score_demo(demo, TARGET, types, rules, victim_pov=True)
        for key in ("s", "k", "hs", "hk", "sk", "hsk"):
            for round_ in rounds:
                clips = sorted(
                    (clip for clip in choices[key] if clip["round"] == round_.number),
                    key=lambda clip: (clip["start_tick"], clip["end_tick"]),
                )
                assert all(
                    previous["end_tick"] <= following["start_tick"]
                    for previous, following in pairwise(clips)
                ), (fixture, key, windows(clips))
                assigned: set[int] = set()
                for clip in clips:
                    indices = clip.get("kill_indices", clip.get("absorbed_kill_indices", []))
                    assert assigned.isdisjoint(indices), (fixture, key, clip)
                    assigned.update(indices)
                    assert all(
                        clip["start_tick"] <= round_.kills[index].tick <= clip["end_tick"]
                        for index in indices
                    ), (fixture, key, clip)

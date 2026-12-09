from bisect import bisect_left, bisect_right
from collections import defaultdict
from collections.abc import Collection, Iterable, Iterator
from dataclasses import dataclass
from decimal import Decimal
from itertools import pairwise
from math import ceil, floor, isfinite
from typing import NotRequired, TypedDict

from .models import Demo, Kill, Round
from .rules import Rules, weapon_name

_OPPONENT_TEAM = {2: 3, 3: 2}
_MULTIKILL_GAP_S = 10


class VictimPreview(TypedDict):
    steamid64: str | None
    death_tick: int
    start_tick: int
    end_tick: int
    duration_s: float


class CapturePart(TypedDict):
    start_tick: int
    end_tick: int


class HighlightPreview(CapturePart):
    round: int
    types: list[str]
    tags: list[str]
    duration_s: float
    victim_povs: list[VictimPreview]
    parts: NotRequired[list[CapturePart]]
    kill_ticks: NotRequired[list[int]]
    kill_indices: NotRequired[list[int]]
    highlight_ticks: NotRequired[tuple[int, int]]
    absorbed_kill_indices: NotRequired[list[int]]


@dataclass(frozen=True, slots=True)
class RecordingContent:
    highlights: bool = True
    snipers: bool = False
    kills: bool = False

    def __post_init__(self) -> None:
        if not (self.highlights or self.snipers or self.kills):
            raise ValueError("请至少选择一种录制内容。")


_RECORDING_CHOICES = {
    "h": RecordingContent(),
    "s": RecordingContent(highlights=False, snipers=True),
    "k": RecordingContent(highlights=False, kills=True),
    "hs": RecordingContent(snipers=True),
    "hk": RecordingContent(kills=True),
    "sk": RecordingContent(highlights=False, snipers=True, kills=True),
    "hsk": RecordingContent(snipers=True, kills=True),
}


@dataclass(frozen=True, slots=True)
class _Candidate:
    kind: str
    tags: tuple[str, ...]
    start_tick: int
    end_tick: int
    kill_indices: range


def _tick_distance(seconds: float, rate: float) -> Decimal:
    # 保留 JSON 小数的边界含义，例如 0.29 秒乘 100 tick 恰好是 29 tick。
    return Decimal(str(seconds)) * Decimal(str(rate))


def _clip_end(round_: Round) -> int:
    # 回合结束动画仍可用于击杀后的画面，只有逻辑回合内的事件参与评分。
    return round_.end_tick if round_.clip_end_tick is None else round_.clip_end_tick


def _enemy_kills(round_: Round, player_id: str) -> list[Kill]:
    kills = []
    seen: set[tuple[int, str]] = set()
    for kill in sorted(round_.kills, key=lambda item: item.tick):
        if (
            kill.attacker_id != player_id
            or kill.victim_id == player_id
            or kill.attacker_team not in _OPPONENT_TEAM
            or kill.victim_team not in _OPPONENT_TEAM
            or kill.attacker_team == kill.victim_team
            or not round_.start_tick <= kill.tick <= round_.end_tick
        ):
            continue
        if kill.victim_id is not None:
            key = (kill.tick, kill.victim_id)
            if key in seen:
                continue
            seen.add(key)
        kills.append(kill)
    return kills


def _clutch_start(round_: Round, player_id: str, rules: Rules) -> tuple[int, int] | None:
    if round_.winner_team not in _OPPONENT_TEAM:
        return None
    previous_team = None
    for state in sorted(round_.alive_states, key=lambda item: item.tick):
        if not round_.start_tick <= state.tick <= round_.end_tick:
            continue
        lone_team = next(
            (team for team in _OPPONENT_TEAM if state.players_by_team.get(team) == {player_id}),
            None,
        )
        became_lone = lone_team != previous_team
        previous_team = lone_team
        if not became_lone or lone_team is None:
            continue
        if lone_team != round_.winner_team and not rules.clutch_include_losses:
            continue
        opponent_count = len(state.players_by_team.get(_OPPONENT_TEAM[lone_team], ()))
        if opponent_count >= rules.clutch_min_enemies:
            return state.tick, opponent_count
    return None


def _single_kill_tags(
    kill: Kill, rules: Rules, shots: dict[str, list[int]], onetap_ticks: int
) -> Iterator[tuple[str, tuple[str, ...]]]:
    weapon = weapon_name(kill.weapon)
    knife = weapon in rules.knife_weapons or weapon.startswith(rules.knife_weapon_prefixes)
    zeus = weapon in rules.zeus_weapons
    conditions = {
        "wallbang": kill.penetrated >= rules.special_min_penetrations,
        "airborne": kill.attacker_in_air,
        "blind": kill.attacker_blind,
        "through_smoke": kill.through_smoke,
    }
    special = [tag for tag in rules.special_conditions if conditions[tag]]
    if knife:
        yield "knife", ("knife",)
        if rules.knife_as_special:
            special.append("knife")
    if zeus:
        yield "zeus", ("zeus",)
        if rules.zeus_as_special:
            special.append("zeus")
    if special:
        yield "special", tuple(special)
    if kill.noscope and weapon in rules.noscope_weapons:
        yield "noscope", ("noscope",)
    if kill.headshot and weapon in rules.onetap_weapons:
        fire_ticks = shots.get(weapon, [])
        first = bisect_left(fire_ticks, kill.tick - onetap_ticks)
        after_last = bisect_right(fire_ticks, kill.tick)
        if after_last - first == 1:
            yield "onetap", ("onetap",)


def _candidates(
    round_: Round, kills: list[Kill], player_id: str, rules: Rules, rate: float
) -> Iterator[_Candidate]:
    kill_ticks = [kill.tick for kill in kills]
    pre = ceil(_tick_distance(rules.pre_s, rate))
    post = ceil(_tick_distance(rules.post_s, rate))
    quick_window = floor(_tick_distance(rules.quick_kills_window_s, rate))
    onetap_window = floor(_tick_distance(rules.onetap_window_s, rate))

    def kill_window(kind: str, tags: tuple[str, ...], indices: range) -> _Candidate:
        return _Candidate(
            kind,
            tags,
            max(round_.start_tick, kill_ticks[indices.start] - pre),
            min(_clip_end(round_), kill_ticks[indices.stop - 1] + post),
            indices,
        )

    if len(kills) >= rules.multikill_min_kills:
        tag = "ACE" if len(kills) >= rules.ace_min_kills else f"{len(kills)}K"
        yield kill_window("multikill", (tag,), range(len(kills)))

    clutch = _clutch_start(round_, player_id, rules)
    if clutch is not None:
        start_tick, opponent_count = clutch
        tags = (f"1v{opponent_count}",)
        first = bisect_left(kill_ticks, start_tick)
        yield _Candidate("clutch", tags, start_tick, round_.end_tick, range(first, len(kills)))

    shots: dict[str, list[int]] = defaultdict(list)
    for shot in sorted(round_.shots, key=lambda item: item.tick):
        if shot.player_id == player_id and round_.start_tick <= shot.tick <= round_.end_tick:
            shots[weapon_name(shot.weapon)].append(shot.tick)

    for first, kill in enumerate(kills):
        after_last = bisect_right(kill_ticks, kill.tick + quick_window, lo=first)
        if after_last - first >= rules.quick_kills_min_kills:
            yield kill_window("quick_kills", ("quick_kills",), range(first, after_last))
        for kind, tags in _single_kill_tags(kill, rules, shots, onetap_window):
            yield kill_window(kind, tags, range(first, first + 1))


def _victim_previews(
    round_: Round, kills: list[Kill], indices: set[int], rules: Rules, rate: float
) -> list[VictimPreview]:
    pre = ceil(_tick_distance(rules.victim_pre_s, rate))
    post = ceil(_tick_distance(rules.victim_post_s, rate))
    previews: list[VictimPreview] = []
    for index in sorted(indices):
        kill = kills[index]
        start = max(round_.start_tick, kill.tick - pre)
        end = min(_clip_end(round_), kill.tick + post)
        victim_id = kill.victim_id
        if victim_id is not None and victim_id.startswith("bot:"):
            victim_id = None
        previews.append(
            {
                "steamid64": victim_id,
                "death_tick": kill.tick,
                "start_tick": start,
                "end_tick": end,
                "duration_s": (end - start) / rate,
            }
        )
    return previews


def _merge_candidates(
    candidates: Iterable[_Candidate], merge_gap: int
) -> Iterator[list[_Candidate]]:
    clip: list[_Candidate] = []
    end_tick = 0
    for candidate in candidates:
        gap = candidate.start_tick - end_tick
        if clip and gap > 0 and gap >= merge_gap:
            yield clip
            clip = []
        clip.append(candidate)
        end_tick = max(end_tick, candidate.end_tick)
    if clip:
        yield clip


def _multikill_parts(
    kill_ticks: list[int],
    start_tick: int,
    end_tick: int,
    clutch_start: int | None,
    rules: Rules,
    rate: float,
) -> list[CapturePart]:
    limit = _tick_distance(_MULTIKILL_GAP_S, rate)
    pre = ceil(_tick_distance(rules.pre_s, rate))
    post = ceil(_tick_distance(rules.post_s, rate))
    first = bisect_left(kill_ticks, start_tick)
    after_last = bisect_right(kill_ticks, end_tick)
    parts: list[CapturePart] = []
    part_start = start_tick
    for previous, following in pairwise(kill_ticks[first:after_last]):
        # 只跳残局开始前的空档，下一段必须覆盖残局的起点。
        before_clutch = following if clutch_start is None else min(following, clutch_start)
        if before_clutch - previous <= limit:
            continue
        part_end = previous + post
        next_start = min(following - pre, before_clutch)
        # 自定义前后窗口可能相接或重叠。
        if part_start < part_end < next_start < end_tick:
            parts.append({"start_tick": part_start, "end_tick": part_end})
            part_start = next_start
    if parts:
        parts.append({"start_tick": part_start, "end_tick": end_tick})
    return parts


def _score_round(
    round_: Round,
    kills: list[Kill],
    player_id: str,
    highlights: Collection[str],
    rules: Rules,
    rate: float,
    victim_pov: bool,
) -> Iterator[HighlightPreview]:
    kill_ticks = [kill.tick for kill in kills]
    candidates = sorted(
        _candidates(round_, kills, player_id, rules, rate), key=lambda item: item.start_tick
    )
    clutch_start = next((item.start_tick for item in candidates if item.kind == "clutch"), None)
    matching_types: dict[int, set[str]] = defaultdict(set)
    matching_tags: dict[int, set[str]] = defaultdict(set)
    for candidate in candidates:
        for index in candidate.kill_indices:
            matching_types[index].add(candidate.kind)
            matching_tags[index].update(candidate.tags)

    selected = (candidate for candidate in candidates if candidate.kind in highlights)
    merge_gap = ceil(_tick_distance(rules.merge_gap_s, rate))
    for clip in _merge_candidates(selected, merge_gap):
        types = {item.kind for item in clip}
        tags = {tag for item in clip for tag in item.tags}
        indices = {index for item in clip for index in item.kill_indices}
        # 未勾选的类型仍可描述片段里的击杀，但不会拉长片段。
        for index in indices:
            types.update(matching_types[index])
            tags.update(matching_tags[index])
        start_tick = clip[0].start_tick
        end_tick = max(item.end_tick for item in clip)
        victim_povs = _victim_previews(round_, kills, indices, rules, rate) if victim_pov else []
        preview: HighlightPreview = {
            "round": round_.number,
            "types": sorted(types),
            "tags": sorted(tags),
            "start_tick": start_tick,
            "end_tick": end_tick,
            "duration_s": (end_tick - start_tick) / rate,
            "victim_povs": victim_povs,
        }
        if "multikill" in types:
            parts = _multikill_parts(kill_ticks, start_tick, end_tick, clutch_start, rules, rate)
            if parts:
                preview["parts"] = parts
                preview["duration_s"] = (
                    sum(part["end_tick"] - part["start_tick"] for part in parts) / rate
                )
        yield preview


def _extend_highlight(
    highlight: HighlightPreview,
    round_: Round,
    kills: list[Kill],
    indices: list[int],
    start: int,
    end: int,
    rules: Rules,
    rate: float,
    victim_pov: bool,
) -> HighlightPreview:
    extended = highlight.copy()
    original = highlight.get("highlight_ticks", (highlight["start_tick"], highlight["end_tick"]))
    extended["highlight_ticks"] = original
    extended["absorbed_kill_indices"] = sorted(highlight.get("absorbed_kill_indices", []) + indices)
    extended["start_tick"] = min(start, highlight["start_tick"])
    extended["end_tick"] = max(end, highlight["end_tick"])
    if parts := highlight.get("parts"):
        # 扩展首尾录制窗口，保留原有的内部剪辑点。
        expanded = [part.copy() for part in parts]
        expanded[0]["start_tick"] = extended["start_tick"]
        expanded[-1]["end_tick"] = extended["end_tick"]
        extended["parts"] = expanded
        ticks = sum(part["end_tick"] - part["start_tick"] for part in expanded)
    else:
        ticks = extended["end_tick"] - extended["start_tick"]
    extended["duration_s"] = ticks / rate
    if victim_pov:
        extended["victim_povs"] = sorted(
            highlight["victim_povs"] + _victim_previews(round_, kills, set(indices), rules, rate),
            key=lambda pov: pov["death_tick"],
        )
    return extended


def _score_extra_round(
    round_: Round,
    kills: list[Kill],
    snipers: set[int],
    content: RecordingContent,
    highlights: list[HighlightPreview],
    rules: Rules,
    rate: float,
    victim_pov: bool,
) -> tuple[list[HighlightPreview], list[HighlightPreview]]:
    merge_gap = ceil(_tick_distance(rules.merge_gap_s, rate))
    pre = ceil(_tick_distance(rules.pre_s, rate))
    post = ceil(_tick_distance(rules.post_s, rate))
    round_end = _clip_end(round_)
    starts = [highlight["start_tick"] for highlight in highlights]
    candidates: dict[int, list[_Candidate]] = defaultdict(list)
    for index, kill in enumerate(kills):
        if not content.kills and index not in snipers:
            continue
        gap = bisect_right(starts, kill.tick)
        left = highlights[gap - 1]["end_tick"] if gap else round_.start_tick
        right = starts[gap] if gap < len(starts) else round_end
        if gap and kill.tick <= left:
            continue
        kind = "sniper" if content.snipers and index in snipers else "kill"
        # 在合并前裁到相邻高光之间，避免合并跨过任何高光。
        candidates[gap].append(
            _Candidate(
                kind,
                (),
                max(left, kill.tick - pre),
                min(right, kill.tick + post),
                range(index, index + 1),
            )
        )

    adjusted = highlights.copy()
    extras: list[HighlightPreview] = []
    for gap, in_gap in candidates.items():
        for clip in _merge_candidates(in_gap, merge_gap):
            start, end = clip[0].start_tick, max(item.end_tick for item in clip)
            indices = [index for item in clip for index in item.kill_indices]
            ticks = [kills[index].tick for index in indices]
            cut_left = gap > 0 and start > max(round_.start_tick, ticks[0] - pre)
            cut_right = gap < len(starts) and end < min(round_end, ticks[-1] + post)
            if end - start < ceil(rate) and (cut_left or cut_right):
                # 两侧都裁剪时归入离击杀更近的高光，相同距离优先前一段。
                previous = cut_left and (not cut_right or ticks[0] - start <= end - ticks[-1])
                owner = gap - 1 if previous else gap
                adjusted[owner] = _extend_highlight(
                    adjusted[owner], round_, kills, indices, start, end, rules, rate, victim_pov
                )
                continue
            extras.append(
                {
                    "round": round_.number,
                    "types": ["sniper" if any(item.kind == "sniper" for item in clip) else "kill"],
                    "tags": [],
                    "start_tick": start,
                    "end_tick": end,
                    "duration_s": (end - start) / rate,
                    "victim_povs": _victim_previews(round_, kills, set(indices), rules, rate)
                    if victim_pov
                    else [],
                    "kill_ticks": ticks,
                    "kill_indices": indices,
                }
            )
    return adjusted, extras


def _score_contents(
    demo: Demo,
    player_id: str,
    highlights: Collection[str],
    rules: Rules,
    choices: dict[str, RecordingContent],
    victim_pov: bool,
) -> dict[str, list[HighlightPreview]]:
    rate = demo.tick_rate
    if not isfinite(rate) or rate <= 0:
        raise ValueError("demo 的 tick 频率必须大于零")

    want_highlights = bool(highlights) and any(choice.highlights for choice in choices.values())
    want_extras = any(choice.snipers or choice.kills for choice in choices.values())
    high_previews: dict[str, list[HighlightPreview]] = {name: [] for name in choices}
    extras: dict[str, list[HighlightPreview]] = {name: [] for name in choices}
    if not want_highlights and not want_extras:
        return extras

    for round_ in sorted(demo.rounds, key=lambda item: (item.start_tick, item.number)):
        kills = _enemy_kills(round_, player_id)
        round_highlights = (
            list(_score_round(round_, kills, player_id, highlights, rules, rate, victim_pov))
            if want_highlights
            else []
        )
        snipers = {
            index
            for index, kill in enumerate(kills if want_extras else ())
            if weapon_name(kill.weapon) in rules.sniper_weapons
        }
        for name, choice in choices.items():
            selected_highlights = round_highlights if choice.highlights else []
            if kills and (choice.snipers or choice.kills):
                selected_highlights, additional = _score_extra_round(
                    round_, kills, snipers, choice, selected_highlights, rules, rate, victim_pov
                )
                extras[name].extend(additional)
            high_previews[name].extend(selected_highlights)

    for name in choices:
        extras[name].sort(key=lambda clip: (clip["round"], clip["start_tick"]))
        extras[name] = high_previews[name] + extras[name]
    return extras


def recording_choices(
    demo: Demo,
    player_id: str,
    highlights: Collection[str],
    rules: Rules,
    *,
    victim_pov: bool = False,
) -> dict[str, list[HighlightPreview]]:
    return _score_contents(demo, player_id, highlights, rules, _RECORDING_CHOICES, victim_pov)


def score_demo(
    demo: Demo,
    player_id: str,
    highlights: Collection[str],
    rules: Rules,
    *,
    victim_pov: bool = False,
    content: RecordingContent = RecordingContent(),
) -> list[HighlightPreview]:
    return _score_contents(demo, player_id, highlights, rules, {"selected": content}, victim_pov)[
        "selected"
    ]

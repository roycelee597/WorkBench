import re
from typing import TypedDict

_ALPHABET = "ABCDEFGHJKLMNOPQRSTUVWXYZabcdefhijkmnopqrstuvwxyz23456789"
_LEGACY = re.compile(rf"CSGO(?:-[{_ALPHABET}]{{5}}){{5}}")
_CURRENT = re.compile(rf"CS[{_ALPHABET}]{{44}}")


class CrosshairCandidate(TypedDict):
    code: str
    rgb: tuple[int, int, int]


def normalize_crosshair_code(value: object) -> str | None:
    if isinstance(value, str):
        code = value.strip()
        if _LEGACY.fullmatch(code) or _CURRENT.fullmatch(code):
            return code
    return None


def crosshair_candidate(value: object) -> CrosshairCandidate | None:
    """仅解出用于导入后读回校验的 RGB，准星设置仍由 CS2 原生导入。"""
    code = normalize_crosshair_code(value)
    if code is None:
        return None
    legacy = code.startswith("CSGO-")
    digits = code[5:].replace("-", "") if legacy else code[2:]
    # 大端字节转为 Base57 后，分享码按最低位到最高位排列字符。
    # https://github.com/akiver/csgo-sharecode/blob/main/src/share-code.ts
    number = 0
    for digit in reversed(digits):
        number = number * len(_ALPHABET) + _ALPHABET.index(digit)
    try:
        decoded = number.to_bytes(18 if legacy else 32, "big")
    except OverflowError:
        return None
    if decoded[0] != sum(decoded[1:]) % 256:
        return None
    version = decoded[1]
    if legacy and version in (1, 3, 4):
        red = 4 if version == 1 else 3
    elif not legacy and version == 1 and (decoded[2] or decoded[3]):
        red = 5
    else:
        return None
    return {"code": code, "rgb": (decoded[red], decoded[red + 1], decoded[red + 2])}

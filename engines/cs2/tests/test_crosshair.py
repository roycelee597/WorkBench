import pytest

from cs2_engine.crosshair import crosshair_candidate, normalize_crosshair_code

_TEST_ALPHABET = "ABCDEFGHJKLMNOPQRSTUVWXYZabcdefhijkmnopqrstuvwxyz23456789"
_SYNTHETIC_RGB = (23, 131, 209)


def _encode(payload: bytearray, *, legacy: bool) -> str:
    number = int.from_bytes(payload, "big")
    digits = []
    for _ in range(25 if legacy else 44):
        number, digit = divmod(number, len(_TEST_ALPHABET))
        digits.append(_TEST_ALPHABET[digit])
    text = "".join(digits)
    if legacy:
        return "CSGO-" + "-".join(text[start : start + 5] for start in range(0, 25, 5))
    return "CS" + text


def _synthetic_payload(version: int, *, legacy: bool) -> bytearray:
    payload = bytearray(18 if legacy else 32)
    payload[1] = version
    if legacy:
        offset = 4 if version == 1 else 3
    else:
        payload[2:4] = (1080).to_bytes(2, "little")
        offset = 5
    payload[offset : offset + 3] = bytes(_SYNTHETIC_RGB)
    payload[0] = sum(payload[1:]) % 256
    return payload


@pytest.mark.parametrize(("legacy", "version"), [(True, 1), (True, 3), (True, 4), (False, 1)])
def test_crosshair_validation_reads_rgb_for_native_import_confirmation(legacy, version):
    code = _encode(_synthetic_payload(version, legacy=legacy), legacy=legacy)
    candidate = crosshair_candidate(f" {code} ")
    matches = candidate == {"code": code, "rgb": _SYNTHETIC_RGB}
    assert matches


@pytest.mark.parametrize("legacy", [True, False])
def test_crosshair_candidate_rejects_invalid_checksum(legacy):
    payload = _synthetic_payload(1, legacy=legacy)
    payload[0] ^= 1
    missing = crosshair_candidate(_encode(payload, legacy=legacy)) is None
    assert missing


@pytest.mark.parametrize(("legacy", "version"), [(True, 2), (True, 5), (False, 2)])
def test_crosshair_candidate_rejects_unknown_revision(legacy, version):
    code = _encode(_synthetic_payload(version, legacy=legacy), legacy=legacy)
    missing = crosshair_candidate(code) is None
    assert missing


def test_crosshair_candidate_rejects_missing_current_screen_height():
    payload = _synthetic_payload(1, legacy=False)
    payload[2:4] = bytes(2)
    payload[0] = sum(payload[1:]) % 256
    missing = crosshair_candidate(_encode(payload, legacy=False)) is None
    assert missing


@pytest.mark.parametrize("suffix", ['"', "; quit", "\nquit", "人", "0"])
def test_crosshair_normalization_rejects_invalid_characters(suffix):
    missing = normalize_crosshair_code("CS" + "A" * 43 + suffix) is None
    assert missing


@pytest.mark.parametrize("legacy", [True, False])
def test_crosshair_candidate_rejects_encoded_integer_overflow(legacy):
    code = "CSGO-" + "-".join(["9" * 5] * 5) if legacy else "CS" + "9" * 44
    missing = crosshair_candidate(code) is None
    assert missing

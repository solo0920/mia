"""Montage / reference metadata and spatial electrode grouping (Phase 2 5.5).

Spatial grouping is derived from channel names and optional context metadata
(for example ``montage`` / ``reference`` / ``referenceElectrode`` supplied by
the snapshot or a caller). It does not re-reference, re-montage or rewrite raw
signals; it only provides reproducible spatial context for quality checks,
artifact evidence, detector channel grouping and traceable parameters.
"""

from __future__ import annotations

import re
from typing import Any, Iterable

SPATIAL_RULES_VERSION = "spatial-1.0.0"

SUPPORTED_REFERENCE_TYPES = (
    "raw",
    "average",
    "bipolar",
    "referential",
    "linked_reference",
    "custom",
)

_PREFIX_TO_REGION = {
    "FP": ("frontal_pole", "anterior"),
    "AF": ("frontal", "anterior"),
    "F": ("frontal", "anterior"),
    "FC": ("frontocentral", "anterior"),
    "FT": ("frontotemporal", "anterior"),
    "C": ("central", "central"),
    "CP": ("centroparietal", "central"),
    "T": ("temporal", "central"),
    "TP": ("temporoparietal", "posterior"),
    "P": ("parietal", "posterior"),
    "PO": ("parietooccipital", "posterior"),
    "O": ("occipital", "posterior"),
    "I": ("occipital", "posterior"),
    "A": ("mastoid", "other"),
    "M": ("mastoid", "other"),
}
_PREFIX_ORDER = sorted(_PREFIX_TO_REGION, key=len, reverse=True)
_ELECTRODE_PATTERN = re.compile(r"^([A-Za-z]+?)(z|\d+)?$")
_SEPARATOR_PATTERN = re.compile(r"-{1,2}")
FRONTAL_REGIONS = ("frontal", "frontal_pole", "frontocentral")


def _parse_electrode_token(token: str) -> dict[str, Any] | None:
    cleaned = token.strip().rstrip(".")
    if not cleaned:
        return None
    match = _ELECTRODE_PATTERN.match(cleaned)
    if not match:
        return None
    prefix = match.group(1).upper()
    suffix = (match.group(2) or "").lower()
    if suffix == "":
        # Require a digit or z suffix so arbitrary short channel labels such as
        # "A"/"B"/"C" are not misclassified as standard electrodes.
        return None
    region = None
    anterior_posterior = "other"
    for candidate in _PREFIX_ORDER:
        if prefix.startswith(candidate):
            region, anterior_posterior = _PREFIX_TO_REGION[candidate]
            break
    if region is None:
        return None
    if suffix == "z":
        hemisphere = "midline"
    else:
        try:
            last_digit = int(suffix[-1])
        except ValueError:
            return None
        hemisphere = "left" if last_digit % 2 == 1 else "right"
    return {
        "electrode": cleaned,
        "prefix": prefix,
        "suffix": suffix,
        "region": region,
        "hemisphere": hemisphere,
        "anteriorPosterior": anterior_posterior,
    }


def _unknown_channel(name: str) -> dict[str, Any]:
    return {
        "channel": name,
        "electrode": name,
        "referenceElectrode": None,
        "region": "other",
        "hemisphere": "unknown",
        "anteriorPosterior": "other",
        "group": "other",
        "bipolar": False,
        "electrodeKnown": False,
    }


def parse_channel_spatial(channel_name: str) -> dict[str, Any]:
    """Parse one channel name into deterministic spatial descriptors."""

    raw = str(channel_name).strip()
    if not raw:
        return _unknown_channel(raw)
    parts = [part for part in _SEPARATOR_PATTERN.split(raw) if part.strip()]
    if len(parts) >= 2:
        first = _parse_electrode_token(parts[0])
        last = parts[-1].strip()
        if first is not None:
            parsed_last = _parse_electrode_token(last)
            reference_electrode = parsed_last["electrode"] if parsed_last else last
            return {
                "channel": raw,
                "electrode": first["electrode"],
                "referenceElectrode": reference_electrode,
                "region": first["region"],
                "hemisphere": first["hemisphere"],
                "anteriorPosterior": first["anteriorPosterior"],
                "group": f"{first['hemisphere']}_{first['region']}",
                "bipolar": True,
                "electrodeKnown": True,
            }
    parsed = _parse_electrode_token(raw)
    if parsed is None:
        return _unknown_channel(raw)
    return {
        "channel": raw,
        "electrode": parsed["electrode"],
        "referenceElectrode": None,
        "region": parsed["region"],
        "hemisphere": parsed["hemisphere"],
        "anteriorPosterior": parsed["anteriorPosterior"],
        "group": f"{parsed['hemisphere']}_{parsed['region']}",
        "bipolar": False,
        "electrodeKnown": True,
    }


def _normalize_reference(context: dict[str, Any], montage_bipolar: bool) -> dict[str, Any]:
    raw_reference = context.get("reference")
    reference_text = str(raw_reference).strip() if raw_reference is not None else "raw"
    if reference_text == "":
        reference_text = "raw"
    lower = reference_text.lower()
    reference_electrode = context.get("referenceElectrode")
    if isinstance(reference_electrode, str):
        reference_electrode = reference_electrode.strip() or None
    else:
        reference_electrode = None

    if lower in ("average", "car", "common-average", "common_average"):
        return {
            "raw": reference_text,
            "label": "average",
            "type": "average",
            "electrode": reference_electrode,
        }
    if lower in ("bipolar", "derivation"):
        return {
            "raw": reference_text,
            "label": "bipolar",
            "type": "bipolar",
            "electrode": None,
        }
    if lower.startswith("linked") or lower in ("a1a2", "m1m2"):
        return {
            "raw": reference_text,
            "label": reference_text,
            "type": "linked_reference",
            "electrode": reference_electrode,
        }
    if lower in ("raw", "none"):
        if montage_bipolar:
            return {
                "raw": reference_text,
                "label": "bipolar",
                "type": "bipolar",
                "electrode": None,
            }
        if reference_electrode:
            return {
                "raw": reference_text,
                "label": reference_electrode,
                "type": "referential",
                "electrode": reference_electrode,
            }
        return {
            "raw": reference_text,
            "label": "raw",
            "type": "raw",
            "electrode": None,
        }
    parsed_reference = _parse_electrode_token(reference_text)
    if parsed_reference is not None:
        return {
            "raw": reference_text,
            "label": reference_text,
            "type": "referential",
            "electrode": parsed_reference["electrode"],
        }
    return {
        "raw": reference_text,
        "label": reference_text,
        "type": "custom",
        "electrode": reference_electrode,
    }


def _resolve_montage(
    context: dict[str, Any], channels: Iterable[dict[str, Any]], parsed_channels: dict[str, dict[str, Any]]
) -> dict[str, Any]:
    supplied = context.get("montage")
    bipolar_count = sum(1 for item in parsed_channels.values() if item["bipolar"])
    known_count = sum(1 for item in parsed_channels.values() if item["electrodeKnown"])
    channel_list = [str(item.get("name", "")) for item in channels if isinstance(item, dict)]
    if isinstance(supplied, dict):
        name = str(supplied.get("name") or supplied.get("kind") or "provided")
        return {
            "name": name,
            "type": "bipolar" if bipolar_count > 0 else "referential",
            "source": "provided",
            "channelCount": int(supplied.get("channelCount", len(channel_list)) or len(channel_list)),
            "bipolar": bipolar_count > 0 or str(name).lower().startswith("bipolar"),
        }
    if isinstance(supplied, str) and supplied.strip() != "":
        name = supplied.strip()
        return {
            "name": name,
            "type": "bipolar" if name.lower().startswith("bipolar") or bipolar_count > 0 else "referential",
            "source": "provided",
            "channelCount": len(channel_list),
            "bipolar": name.lower().startswith("bipolar") or bipolar_count > 0,
        }
    if bipolar_count > 0 and bipolar_count >= max(1, len(channel_list) // 2):
        return {
            "name": "bipolar-inferred",
            "type": "bipolar",
            "source": "channel-name-inferred",
            "channelCount": len(channel_list),
            "bipolar": True,
        }
    if known_count > 0:
        return {
            "name": "standard-10-20-labels",
            "type": "referential",
            "source": "channel-name-inferred",
            "channelCount": len(channel_list),
            "bipolar": False,
        }
    return {
        "name": "unknown",
        "type": "unknown",
        "source": "unknown",
        "channelCount": len(channel_list),
        "bipolar": False,
    }


def build_spatial_context(context: dict[str, Any] | None) -> dict[str, Any]:
    """Resolve montage, reference and spatial groups from context/channel names."""

    ctx = context or {}
    channels = [item for item in ctx.get("channels", []) if isinstance(item, dict)]
    parsed_channels = {
        str(item.get("name", "")): parse_channel_spatial(str(item.get("name", "")))
        for item in channels
        if str(item.get("name", ""))
    }
    montage = _resolve_montage(ctx, channels, parsed_channels)
    reference = _normalize_reference(ctx, bool(montage["bipolar"]))
    groups: dict[str, list[str]] = {}
    for name, info in parsed_channels.items():
        groups.setdefault(info["group"], []).append(name)
    regions: dict[str, dict[str, list[str]]] = {}
    for name, info in parsed_channels.items():
        if not info["electrodeKnown"] or info["hemisphere"] == "unknown":
            continue
        region_entry = regions.setdefault(info["region"], {"left": [], "right": [], "midline": []})
        region_entry[info["hemisphere"]].append(name)
    bilateral_pairs = [
        {
            "region": region,
            "left": sorted(values["left"]),
            "right": sorted(values["right"]),
        }
        for region, values in sorted(regions.items())
        if values["left"] and values["right"]
    ]
    return {
        "rulesVersion": SPATIAL_RULES_VERSION,
        "montage": montage,
        "reference": reference,
        "channels": parsed_channels,
        "groups": {key: sorted(value) for key, value in sorted(groups.items())},
        "bilateralPairs": bilateral_pairs,
        "recognizedChannels": sorted(
            name for name, info in parsed_channels.items() if info["electrodeKnown"]
        ),
    }


def channel_spatial_info(
    channel: str, spatial_context: dict[str, Any] | None = None
) -> dict[str, Any]:
    if spatial_context is not None:
        info = spatial_context.get("channels", {}).get(channel)
        if isinstance(info, dict):
            return info
    return parse_channel_spatial(channel)


def groups_for_channels(
    channels: Iterable[str], spatial_context: dict[str, Any] | None = None
) -> list[str]:
    return sorted(
        {
            str(channel_spatial_info(str(channel), spatial_context)["group"])
            for channel in channels
            if str(channel) != ""
        }
    )


def has_bilateral_support(
    channels: Iterable[str], spatial_context: dict[str, Any] | None = None
) -> bool:
    """Return True when channels cover left/right hemispheres of a region."""

    left_regions: set[str] = set()
    right_regions: set[str] = set()
    fallback_left = False
    fallback_right = False
    for channel in channels:
        info = channel_spatial_info(str(channel), spatial_context)
        if info["electrodeKnown"]:
            if info["hemisphere"] == "left":
                left_regions.add(info["region"])
            elif info["hemisphere"] == "right":
                right_regions.add(info["region"])
        digits = "".join(ch for ch in str(channel) if ch.isdigit())
        if digits:
            if int(digits[-1]) % 2 == 1:
                fallback_left = True
            else:
                fallback_right = True
    if left_regions and right_regions and (left_regions & right_regions):
        return True
    # Preserve the earlier channel-name approximation when no paired region
    # could be resolved from a montage/standard naming convention.
    if not left_regions or not right_regions:
        return fallback_left and fallback_right
    return False


def spatial_parameters() -> dict[str, Any]:
    """Static spatial-grouping / montage support description for parameters."""

    return {
        "rulesVersion": SPATIAL_RULES_VERSION,
        "supportedReferenceTypes": list(SUPPORTED_REFERENCE_TYPES),
        "montageSources": ["provided", "channel-name-inferred", "unknown"],
        "grouping": "hemisphere-region",
        "reReferenceApplied": False,
        "triphasicWaveDetector": "backlog",
    }

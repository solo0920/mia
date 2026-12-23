from __future__ import annotations

import copy
import hashlib
import json
from pathlib import Path

import pytest

from backend.eeg_analysis.errors import EegAnalysisError
from backend.eeg_analysis.recipe import (
    OPERATOR_CATALOG_VERSION,
    canonical_dumps,
    canonical_recipe_json,
    canonical_recipe_sha256,
    canonicalize_recipe,
    parse_json_strict,
    recipe_sha256,
    run_step_order_rules,
    validate_recipe,
)

SHA = "a" * 64


def make_recipe(**overrides):
    recipe = {
        "schema_version": 1,
        "operator_catalog_version": OPERATOR_CATALOG_VERSION,
        "input": {"sha256": SHA, "format": "EDF"},
        "excluded_channels": ["Cz"],
        "steps": [
            {
                "id": "step-1",
                "op": "filter",
                "op_version": "1",
                "params": {"high_pass_hz": 1.0, "low_pass_hz": 40.0, "notch_hz": [60.0]},
            },
            {
                "id": "step-2",
                "op": "average_reference",
                "op_version": "1",
                "params": {},
            },
        ],
    }
    recipe.update(overrides)
    return recipe


def test_recipe_schema_accepts_valid_and_expands_defaults():
    raw = make_recipe()
    normalized = validate_recipe(raw)
    assert normalized["schema_version"] == 1
    assert normalized["operator_catalog_version"] == OPERATOR_CATALOG_VERSION
    assert normalized["excluded_channels"] == ["Cz"]
    assert normalized["steps"][0]["params"] == {
        "high_pass_hz": 1.0,
        "low_pass_hz": 40.0,
        "notch_hz": [60.0],
    }
    assert normalized["steps"][1]["params"] == {}

    minimal = {
        "schema_version": 1,
        "operator_catalog_version": OPERATOR_CATALOG_VERSION,
        "input": {"sha256": SHA, "format": "EDF"},
        "steps": [
            {"id": "s1", "op": "average_reference", "op_version": "1"},
        ],
    }
    normalized_min = validate_recipe(minimal)
    assert normalized_min["excluded_channels"] == []
    assert normalized_min["steps"][0]["params"] == {}


def test_recipe_schema_rejects_unknown_fields_and_empty_steps():
    bad = make_recipe(extra=True)
    with pytest.raises(EegAnalysisError) as exc:
        validate_recipe(bad)
    assert exc.value.code == "UNKNOWN_FIELD"

    bad_step = make_recipe()
    bad_step["steps"][0]["params"]["unknown_hz"] = 10
    with pytest.raises(EegAnalysisError) as exc:
        validate_recipe(bad_step)
    assert exc.value.code == "UNKNOWN_FIELD"

    empty = make_recipe(steps=[])
    with pytest.raises(EegAnalysisError) as exc:
        validate_recipe(empty)
    assert exc.value.code == "INVALID_RECIPE"

    dup_id = make_recipe()
    dup_id["steps"][1]["id"] = "step-1"
    with pytest.raises(EegAnalysisError) as exc:
        validate_recipe(dup_id)
    assert exc.value.code == "DUPLICATE_STEP_ID"


def test_canonical_key_order_whitespace_and_hash_equivalence():
    recipe = make_recipe()
    text = json.dumps(recipe, ensure_ascii=False, indent=4)
    shuffled = {
        "steps": recipe["steps"],
        "excluded_channels": ["Cz", "Cz"],
        "input": {"format": "EDF", "sha256": SHA},
        "operator_catalog_version": OPERATOR_CATALOG_VERSION,
        "schema_version": 1,
    }
    canonical_a = canonical_recipe_json(text)
    canonical_b = canonical_recipe_json(shuffled)
    assert canonical_a == canonical_b
    assert " " not in canonical_a
    assert recipe_sha256(text) == recipe_sha256(shuffled)
    assert canonical_recipe_sha256(recipe) == hashlib.sha256(canonical_a.encode("utf-8")).hexdigest()
    assert len(recipe_sha256(recipe)) == 64


def test_canonical_unicode_nfc_normalization():
    composed = make_recipe(excluded_channels=["Café"])
    decomposed = make_recipe(excluded_channels=["Cafe\u0301"])
    assert canonical_recipe_json(composed) == canonical_recipe_json(decomposed)
    assert recipe_sha256(composed) == recipe_sha256(decomposed)
    assert "Café" in canonical_recipe_json(decomposed)


def test_canonical_number_normalization_and_duplicate_rejection():
    a = make_recipe()
    a["steps"][0]["params"]["high_pass_hz"] = 1
    a["steps"][0]["params"]["low_pass_hz"] = 40
    b = make_recipe()
    b["steps"][0]["params"]["high_pass_hz"] = 1.0
    b["steps"][0]["params"]["low_pass_hz"] = 40.0
    assert canonical_recipe_json(a) == canonical_recipe_json(b)
    assert recipe_sha256(a) == recipe_sha256(b)
    assert canonical_dumps({"value": -0.0}) == '{"value":0.0}'

    duplicate_text = '{"schema_version":1,"schema_version":1}'
    with pytest.raises(EegAnalysisError) as exc:
        parse_json_strict(duplicate_text)
    assert exc.value.code == "DUPLICATE_KEY"
    with pytest.raises(EegAnalysisError) as exc:
        canonical_recipe_json(duplicate_text)
    assert exc.value.code == "DUPLICATE_KEY"

    for token in ("NaN", "Infinity", "-Infinity"):
        bad = json.dumps(make_recipe()).replace("1.0", token, 1)
        with pytest.raises(EegAnalysisError) as exc:
            canonical_recipe_json(bad)
        assert exc.value.code == "NON_FINITE_NUMBER"


def test_hash_changes_with_params_order_versions_and_excluded_members():
    base = recipe_sha256(make_recipe())
    changed_param = make_recipe()
    changed_param["steps"][0]["params"]["low_pass_hz"] = 30.0
    assert recipe_sha256(changed_param) != base

    reordered = make_recipe()
    reordered["steps"] = list(reversed(reordered["steps"]))
    assert recipe_sha256(reordered) != base

    changed_excluded = make_recipe(excluded_channels=["Pz"])
    assert recipe_sha256(changed_excluded) != base

    changed_input = make_recipe(input={"sha256": "b" * 64, "format": "EDF"})
    assert recipe_sha256(changed_input) != base

    changed_catalog = make_recipe(operator_catalog_version="eeg-analysis-foundation-99")
    with pytest.raises(EegAnalysisError) as exc:
        recipe_sha256(changed_catalog)
    assert exc.value.code == "UNSUPPORTED_OPERATOR_CATALOG_VERSION"


def test_canonical_hash_has_no_non_python_duplicate_implementation():
    root = Path(__file__).resolve().parents[2]
    for path in list((root / "src").rglob("*.ts")) + list((root / "src").rglob("*.tsx")):
        text = path.read_text(encoding="utf-8")
        assert "recipe_sha256" not in text or "createHash" not in text.split("recipe_sha256")[-1][:200]
    source = (root / "backend" / "eeg_analysis" / "recipe.py").read_text(encoding="utf-8")
    assert "allow_nan=False" in source
    assert "ensure_ascii=False" in source


def test_operator_filter_validation_and_versions():
    for params in (
        {"high_pass_hz": 1.0},
        {"low_pass_hz": 40.0},
        {"high_pass_hz": 1.0, "low_pass_hz": 40.0},
        {"notch_hz": [50.0, 60.0]},
    ):
        recipe = make_recipe()
        recipe["steps"][0]["params"] = params
        validate_recipe(recipe, sfreq=160.0)

    bad_cases = [
        {"high_pass_hz": 0},
        {"high_pass_hz": -1},
        {"high_pass_hz": 40.0, "low_pass_hz": 40.0},
        {"high_pass_hz": 50.0, "low_pass_hz": 40.0},
        {"notch_hz": [60.0, 60.0]},
        {"notch_hz": []},
        {},
    ]
    for params in bad_cases:
        recipe = make_recipe()
        recipe["steps"][0]["params"] = params
        with pytest.raises(EegAnalysisError) as exc:
            validate_recipe(recipe, sfreq=160.0)
        assert exc.value.code == "INVALID_FILTER_PARAMS"

    # Nyquist rejection
    recipe = make_recipe()
    recipe["steps"][0]["params"] = {"low_pass_hz": 80.0}
    with pytest.raises(EegAnalysisError) as exc:
        validate_recipe(recipe, sfreq=160.0)
    assert exc.value.code == "INVALID_FILTER_PARAMS"
    recipe["steps"][0]["params"] = {"notch_hz": [80.0]}
    with pytest.raises(EegAnalysisError) as exc:
        validate_recipe(recipe, sfreq=160.0)
    assert exc.value.code == "INVALID_FILTER_PARAMS"

    bad_type = make_recipe()
    bad_type["steps"][0]["params"]["high_pass_hz"] = "1"
    with pytest.raises(EegAnalysisError) as exc:
        validate_recipe(bad_type)
    assert exc.value.code == "INVALID_FILTER_PARAMS"


def test_operator_unsupported_and_versions():
    for op in ("resample", "interpolate_bads", "bipolar_reference", "ica", "epochs", "psd"):
        recipe = make_recipe()
        recipe["steps"][0]["op"] = op
        with pytest.raises(EegAnalysisError) as exc:
            validate_recipe(recipe)
        assert exc.value.code == "UNSUPPORTED_OPERATOR"

    recipe = make_recipe()
    recipe["steps"][0]["op_version"] = "2"
    with pytest.raises(EegAnalysisError) as exc:
        validate_recipe(recipe)
    assert exc.value.code == "UNSUPPORTED_OPERATOR_VERSION"

    recipe = make_recipe(schema_version=2)
    with pytest.raises(EegAnalysisError) as exc:
        validate_recipe(recipe)
    assert exc.value.code == "UNSUPPORTED_RECIPE_VERSION"

    recipe = make_recipe(operator_catalog_version="unknown")
    with pytest.raises(EegAnalysisError) as exc:
        validate_recipe(recipe)
    assert exc.value.code == "UNSUPPORTED_OPERATOR_CATALOG_VERSION"


def test_excluded_channels_exist_and_are_eeg_type():
    recipe = make_recipe(excluded_channels=["Cz", "Pz", "Cz"])
    normalized = validate_recipe(
        recipe,
        channel_types={"Cz": "eeg", "Pz": "eeg", "Fz": "eeg", "Stim": "stim"},
    )
    assert normalized["excluded_channels"] == ["Cz", "Pz"]

    missing = make_recipe(excluded_channels=["NoSuch"])
    with pytest.raises(EegAnalysisError) as exc:
        validate_recipe(missing, channel_types={"Cz": "eeg", "Stim": "stim"})
    assert exc.value.code == "INVALID_EXCLUDED_CHANNEL"

    non_eeg = make_recipe(excluded_channels=["Stim"])
    with pytest.raises(EegAnalysisError) as exc:
        validate_recipe(non_eeg, channel_types={"Cz": "eeg", "Stim": "stim"})
    assert exc.value.code == "INVALID_EXCLUDED_CHANNEL"


def test_step_order_hook_is_reserved_and_can_reject():
    recipe = make_recipe()
    steps = validate_recipe(recipe)["steps"]
    run_step_order_rules(steps)  # no constraint in phase 1

    from backend.eeg_analysis import recipe as recipe_module

    called = []

    def rule(items):
        called.append([item["op"] for item in items])
        raise EegAnalysisError("STEP_ORDER_NOT_ALLOWED", "not allowed")

    recipe_module.STEP_ORDER_RULES.append(rule)
    try:
        with pytest.raises(EegAnalysisError) as exc:
            validate_recipe(recipe)
        assert exc.value.code == "STEP_ORDER_NOT_ALLOWED"
        assert called
    finally:
        recipe_module.STEP_ORDER_RULES.remove(rule)


def test_canonical_dumps_orders_keys_and_rejects_nonfinite():
    assert canonical_dumps({"b": 1, "a": 2}) == '{"a":2,"b":1}'
    with pytest.raises(EegAnalysisError):
        canonical_dumps({"a": float("nan")})

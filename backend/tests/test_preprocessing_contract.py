from __future__ import annotations

import copy
import math

import numpy as np
import pytest
from scipy.signal import sosfilt, sosfilt_zi

from backend.preprocessing_contract import (
    DEFAULT_RELATIVE_EIGEN_FLOOR,
    DEFAULT_RELATIVE_PSD_TOLERANCE,
    LEGACY_STATUS,
    PreprocessingContractError,
    StatefulCausalFilter,
    apply_frozen_ea,
    apply_reference,
    build_ea_transform_from_covariance,
    canonical_contract_json,
    canonical_dumps,
    classify_model_metadata,
    compute_stats_sha256,
    contract_sha256,
    contracts_numerically_parity_compatible,
    convert_to_microvolts,
    default_contract,
    design_causal_sos,
    ensure_contracts_match,
    estimate_calibration_covariance,
    freeze_ea_calibration,
    gate_eligibility,
    mne_epoch_to_half_open,
    parse_json_strict,
    require_contract_for_strict_pipeline,
    resolve_preprocessing_metadata,
    sha256_canonical,
    slice_half_open_window,
    validate_contract,
)

SHA_A = "a" * 64
SHA_B = "b" * 64


def _contract(n_channels: int = 4, **overrides):
    channels = overrides.pop("channel_names", [f"E{index + 1}" for index in range(n_channels)])
    contract = default_contract(channel_names=channels, sampling_rate_hz=160.0)
    contract.update(overrides)
    return contract


def _ea_contract(
    n_channels: int = 6,
    *,
    policy: str = "truncate",
    order: str = "reference_before_ea",
    reference_type: str = "average_reference",
    relative_eigen_floor: float = DEFAULT_RELATIVE_EIGEN_FLOOR,
    relative_psd_tolerance: float = DEFAULT_RELATIVE_PSD_TOLERANCE,
):
    channels = [f"E{index + 1}" for index in range(n_channels)]
    contract = default_contract(channel_names=channels, sampling_rate_hz=160.0)
    contract["reference"] = {"type": reference_type, "channels": []}
    contract["spatial_alignment"] = {
        "enabled": True,
        "order": order,
        "eigenvalue_policy": policy,
        "relative_eigen_floor": relative_eigen_floor,
        "relative_psd_tolerance": relative_psd_tolerance,
        "calibration": None,
    }
    if order == "reference_before_ea":
        contract["pipeline_steps"] = [
            {"id": "step-reference", "op": "reference", "op_version": "1"},
            {"id": "step-ea", "op": "ea", "op_version": "1"},
            {"id": "step-epoch", "op": "epoch", "op_version": "1"},
            {"id": "step-normalization", "op": "normalization", "op_version": "1"},
        ]
    else:
        contract["pipeline_steps"] = [
            {"id": "step-ea", "op": "ea", "op_version": "1"},
            {"id": "step-reference", "op": "reference", "op_version": "1"},
            {"id": "step-epoch", "op": "epoch", "op_version": "1"},
            {"id": "step-normalization", "op": "normalization", "op_version": "1"},
        ]
    return validate_contract(contract)


def _calibration_source(**overrides):
    source = {
        "dataset_id": "eegmmidb",
        "version": "1.0.0",
        "split": "pilot_development",
        "subject_ids": ["S001", "S002"],
        "file_sha256s": [SHA_A],
    }
    source.update(overrides)
    return source


# ---------------------------------------------------------------------------
# Contract schema, canonicalization, hashes
# ---------------------------------------------------------------------------


def test_default_contract_is_valid_and_has_half_open_window():
    contract = validate_contract(default_contract(channel_names=["Fp1", "Fp2", "C3", "C4"]))
    assert contract["schema_version"] == 1
    assert contract["unit"] == "uV"
    assert contract["source_unit"] == "V"
    assert contract["conversion_factor"] == 1_000_000.0
    assert contract["epoch"]["n_times"] == 640
    assert contract["epoch"]["endpoint_inclusive"] is False
    assert contract["epoch"]["tmin_sec"] == 0.0
    assert contract["epoch"]["tmax_sec"] == 4.0
    assert contract["model_input"]["shape"] == [1, 1, 4, 640]
    assert contract["normalization"]["profile"] == "none"


def test_canonical_hash_is_reproducible_and_sensitive():
    contract = _contract()
    reordered = {key: contract[key] for key in reversed(list(contract))}
    assert canonical_contract_json(contract) == canonical_contract_json(reordered)
    assert contract_sha256(contract) == contract_sha256(reordered)

    # Unicode NFC equivalence in strings
    nfc_contract = _contract(channel_names=["Caf\u00e9", "E2", "E3", "E4"])
    nfd_contract = _contract(channel_names=["Cafe\u0301", "E2", "E3", "E4"])
    normalized_nfc = validate_contract(nfc_contract)
    normalized_nfd = validate_contract(nfd_contract)
    assert canonical_contract_json(normalized_nfc) == canonical_contract_json(normalized_nfd)
    assert contract_sha256(normalized_nfc) == contract_sha256(normalized_nfd)
    assert canonical_dumps({"z": 1, "a": "Cafe\u0301"}) == canonical_dumps({"a": "Caf\u00e9", "z": 1})
    digest = contract_sha256(contract)
    assert len(digest) == 64 and digest == digest.lower()
    int(digest, 16)

    # Changing contract semantics changes the hash
    changed = copy.deepcopy(contract)
    changed["normalization"] = {
        "profile": "frozen_train_zscore",
        "fit_scope": "train_only",
        "stats_sha256": SHA_A,
    }
    assert contract_sha256(changed) != contract_sha256(contract)

    # External statistics have an independent hash
    stats_a = {"channel_means": [0.0, 0.0, 0.0, 0.0], "channel_stds": [1.0, 1.0, 1.0, 1.0]}
    stats_b = {"channel_means": [0.1, 0.0, 0.0, 0.0], "channel_stds": [1.0, 1.0, 1.0, 1.0]}
    assert compute_stats_sha256(stats_a) == compute_stats_sha256({"channel_stds": stats_a["channel_stds"], "channel_means": stats_a["channel_means"]})
    assert compute_stats_sha256(stats_a) != compute_stats_sha256(stats_b)


def test_contract_rejects_unknown_fields_missing_unit_and_bad_sources():
    contract = _contract()
    with pytest.raises(PreprocessingContractError) as exc:
        validate_contract({**contract, "unknown_field": True})
    assert exc.value.code == "UNKNOWN_FIELD"

    missing_unit = copy.deepcopy(contract)
    del missing_unit["unit"]
    with pytest.raises(PreprocessingContractError) as exc:
        validate_contract(missing_unit)
    assert exc.value.code == "INVALID_CONTRACT"

    bad_unit = copy.deepcopy(contract)
    bad_unit["unit"] = "V"
    with pytest.raises(PreprocessingContractError) as exc:
        validate_contract(bad_unit)
    assert exc.value.code == "UNIT_MISMATCH"

    bad_factor = copy.deepcopy(contract)
    bad_factor["conversion_factor"] = 1.0
    with pytest.raises(PreprocessingContractError) as exc:
        validate_contract(bad_factor)
    assert exc.value.code == "UNIT_MISMATCH"


def test_contract_rejects_bad_window_and_pipeline_order():
    contract = _contract()
    inclusive = copy.deepcopy(contract)
    inclusive["epoch"]["endpoint_inclusive"] = True
    with pytest.raises(PreprocessingContractError) as exc:
        validate_contract(inclusive)
    assert exc.value.code == "INVALID_WINDOW"

    wrong_n = copy.deepcopy(contract)
    wrong_n["epoch"]["n_times"] = 641
    with pytest.raises(PreprocessingContractError) as exc:
        validate_contract(wrong_n)
    assert exc.value.code == "INVALID_WINDOW"

    bad_order = copy.deepcopy(contract)
    bad_order["filters"] = [
        {"kind": "bandpass", "family": "iir", "phase": "causal", "low_hz": 1.0, "high_hz": 40.0, "order": 4}
    ]
    bad_order["resample"] = {"enabled": True, "target_hz": 128.0}
    bad_order["pipeline_steps"] = [
        {"id": "step-resample", "op": "resample", "op_version": "1"},
        {"id": "step-filter", "op": "filter", "op_version": "1"},
        {"id": "step-epoch", "op": "epoch", "op_version": "1"},
        {"id": "step-normalization", "op": "normalization", "op_version": "1"},
    ]
    with pytest.raises(PreprocessingContractError) as exc:
        validate_contract(bad_order)
    assert exc.value.code == "INVALID_STEP_ORDER"

    bad_epoch_order = copy.deepcopy(contract)
    bad_epoch_order["pipeline_steps"] = [
        {"id": "step-normalization", "op": "normalization", "op_version": "1"},
        {"id": "step-epoch", "op": "epoch", "op_version": "1"},
    ]
    with pytest.raises(PreprocessingContractError) as exc:
        validate_contract(bad_epoch_order)
    assert exc.value.code == "INVALID_STEP_ORDER"


def test_contract_rejects_unsupported_version_unknown_operator_and_nonfinite():
    with pytest.raises(PreprocessingContractError) as exc:
        validate_contract(_contract(schema_version=2))
    assert exc.value.code == "UNSUPPORTED_CONTRACT_VERSION"

    with pytest.raises(PreprocessingContractError) as exc:
        validate_contract(
            _contract(
                pipeline_steps=[
                    {"id": "step-ica", "op": "ica", "op_version": "1"},
                    {"id": "step-epoch", "op": "epoch", "op_version": "1"},
                ]
            )
        )
    assert exc.value.code == "UNSUPPORTED_OPERATOR"

    missing_phase = copy.deepcopy(_contract())
    missing_phase["filters"] = [
        {"kind": "bandpass", "family": "iir", "low_hz": 1.0, "high_hz": 40.0, "order": 4}
    ]
    with pytest.raises(PreprocessingContractError) as exc:
        validate_contract(missing_phase)
    assert exc.value.code == "INVALID_FILTER"
    assert exc.value.details["field"] == "filters[0].phase"

    wrong_cutoff = copy.deepcopy(_contract())
    wrong_cutoff["filters"] = [
        {"kind": "highpass", "family": "iir", "phase": "causal", "high_hz": 40.0, "order": 4}
    ]
    with pytest.raises(PreprocessingContractError) as exc:
        validate_contract(wrong_cutoff)
    assert exc.value.code == "INVALID_FILTER"

    non_finite = copy.deepcopy(_contract())
    non_finite["sampling_rate_hz"] = float("nan")
    with pytest.raises(PreprocessingContractError) as exc:
        validate_contract(non_finite)
    assert exc.value.code == "NON_FINITE_NUMBER"

    bad_floor = copy.deepcopy(_contract())
    bad_floor["spatial_alignment"]["relative_eigen_floor"] = 1e-13
    with pytest.raises(PreprocessingContractError) as exc:
        validate_contract(bad_floor)
    assert exc.value.code == "INVALID_CONTRACT"


def test_canonical_parser_precision_and_normalization_profiles():
    contract = _contract()
    canonical_text = canonical_contract_json(contract)
    assert contract_sha256(canonical_text) == contract_sha256(contract)
    assert canonical_dumps({"value": -0.0}) == '{"value":0.0}'

    with pytest.raises(PreprocessingContractError) as exc:
        parse_json_strict('{"a":1,"a":2}')
    assert exc.value.code == "DUPLICATE_KEY"
    for bad_text in ('{"a":1e400}', '{"a":NaN}', '{"a":Infinity}'):
        with pytest.raises(PreprocessingContractError) as exc:
            parse_json_strict(bad_text)
        assert exc.value.code == "NON_FINITE_NUMBER"

    # Schema precision is applied before serialization: equivalent values hash equal.
    filters_hi = [
        {
            "kind": "bandpass",
            "family": "iir",
            "phase": "causal",
            "low_hz": 1.0000004,
            "high_hz": 40.0,
            "order": 4,
            "padding": "reflect",
        }
    ]
    filters_lo = [
        {
            "kind": "bandpass",
            "family": "iir",
            "phase": "causal",
            "low_hz": 1.0,
            "high_hz": 40.0,
            "order": 4,
            "padding": "reflect",
        }
    ]
    steps = [
        {"id": "step-filter", "op": "filter", "op_version": "1"},
        {"id": "step-epoch", "op": "epoch", "op_version": "1"},
        {"id": "step-normalization", "op": "normalization", "op_version": "1"},
    ]
    assert contract_sha256(_contract(filters=filters_hi, pipeline_steps=steps)) == contract_sha256(
        _contract(filters=filters_lo, pipeline_steps=steps)
    )

    for profile in ("none", "per_trial_zscore"):
        candidate = copy.deepcopy(contract)
        candidate["normalization"] = {"profile": profile, "fit_scope": "not_applicable", "stats_sha256": None}
        assert validate_contract(candidate)["normalization"]["profile"] == profile
    for profile in ("frozen_train_zscore", "robust_scaler"):
        candidate = copy.deepcopy(contract)
        candidate["normalization"] = {"profile": profile, "fit_scope": "train_only", "stats_sha256": SHA_A}
        assert validate_contract(candidate)["normalization"]["stats_sha256"] == SHA_A
        missing_stats = copy.deepcopy(candidate)
        missing_stats["normalization"]["stats_sha256"] = None
        with pytest.raises(PreprocessingContractError) as exc:
            validate_contract(missing_stats)
        assert exc.value.code == "INVALID_CONTRACT"
        bad_scope = copy.deepcopy(candidate)
        bad_scope["normalization"]["fit_scope"] = "all_data"
        with pytest.raises(PreprocessingContractError) as exc:
            validate_contract(bad_scope)
        assert exc.value.code == "INVALID_CONTRACT"
    assert validate_contract(default_contract())["normalization"]["profile"] == "none"


def test_contract_rejects_missing_or_invalid_ea_policy():
    contract = _ea_contract()
    missing_policy = copy.deepcopy(contract)
    del missing_policy["spatial_alignment"]["eigenvalue_policy"]
    with pytest.raises(PreprocessingContractError) as exc:
        validate_contract(missing_policy)
    assert exc.value.code == "EA_POLICY_REQUIRED"

    missing_order = copy.deepcopy(contract)
    del missing_order["spatial_alignment"]["order"]
    with pytest.raises(PreprocessingContractError) as exc:
        validate_contract(missing_order)
    assert exc.value.code == "EA_POLICY_REQUIRED"

    invalid_policy = copy.deepcopy(contract)
    invalid_policy["spatial_alignment"]["eigenvalue_policy"] = "nearest"
    with pytest.raises(PreprocessingContractError) as exc:
        validate_contract(invalid_policy)
    assert exc.value.code == "EA_POLICY_REQUIRED"

    bad_ea_order = copy.deepcopy(contract)
    bad_ea_order["spatial_alignment"]["order"] = "ea_before_reference_experimental"
    with pytest.raises(PreprocessingContractError) as exc:
        validate_contract(bad_ea_order)
    assert exc.value.code == "INVALID_STEP_ORDER"


# ---------------------------------------------------------------------------
# Window, units, causal parity
# ---------------------------------------------------------------------------


def test_mne_endpoint_641_is_converted_to_half_open_640():
    contract = validate_contract(default_contract(channel_names=["A", "B", "C", "D"], sampling_rate_hz=160.0))
    mne_epoch = np.arange(2 * 641, dtype=np.float64).reshape(2, 641)
    converted = mne_epoch_to_half_open(mne_epoch, contract)
    assert converted.shape == (2, 640)
    np.testing.assert_array_equal(converted, mne_epoch[:, :640])

    with pytest.raises(PreprocessingContractError) as exc:
        mne_epoch_to_half_open(np.zeros((2, 639)), contract)
    assert exc.value.code == "WINDOW_LENGTH_MISMATCH"

    signal = np.arange(700, dtype=np.float64).reshape(1, 700)
    window = slice_half_open_window(signal, contract, 30)
    assert window.shape == (1, 640)
    np.testing.assert_array_equal(window, signal[:, 30:670])
    with pytest.raises(PreprocessingContractError) as exc:
        slice_half_open_window(signal, contract, 61)
    assert exc.value.code == "WINDOW_OUT_OF_RANGE"


def test_unit_conversion_is_explicit_and_scale_safe():
    volts = np.array([[1e-4, -2e-4], [3e-4, 0.0]], dtype=np.float64)
    micro = convert_to_microvolts(volts, "V")
    np.testing.assert_allclose(micro, volts * 1e6, rtol=0.0, atol=1e-12)
    np.testing.assert_allclose(convert_to_microvolts(micro, "uV"), micro, rtol=0.0, atol=0.0)

    with pytest.raises(PreprocessingContractError) as exc:
        convert_to_microvolts(volts, "mV")
    assert exc.value.code == "UNIT_MISMATCH"


def test_stateful_causal_filter_matches_full_stream_for_different_chunks():
    sfreq = 160.0
    sos = design_causal_sos(sfreq, low_hz=1.0, high_hz=40.0, order=4)
    rng = np.random.default_rng(20261222)
    data = rng.normal(0.0, 50.0, size=(4, 2000)).astype(np.float64)
    initial_state = sosfilt_zi(sos)[:, None, :] * data[None, :, 0:1]
    expected, _ = sosfilt(sos, data, axis=-1, zi=initial_state)

    for chunk_size in (17, 100, 320):
        stateful = StatefulCausalFilter(sos, num_channels=4)
        chunks = [stateful.process(data[:, start : start + chunk_size]) for start in range(0, data.shape[1], chunk_size)]
        actual = np.concatenate(chunks, axis=-1)
        np.testing.assert_allclose(actual, expected, rtol=0.0, atol=1e-8)
        assert float(np.max(np.abs(actual - expected))) <= 1e-3
        # Feature tolerance (A0 <= 1e-4): channel mean/std after filtering.
        feature_diff = np.max(
            np.abs(
                np.concatenate([actual.mean(axis=1), actual.std(axis=1)])
                - np.concatenate([expected.mean(axis=1), expected.std(axis=1)])
            )
        )
        assert float(feature_diff) <= 1e-4

    with pytest.raises(PreprocessingContractError) as exc:
        StatefulCausalFilter(sos, num_channels=4).process(np.zeros((3, 32), dtype=np.float64))
    assert exc.value.code == "INVALID_SIGNAL_SHAPE"
    with pytest.raises(PreprocessingContractError) as exc:
        StatefulCausalFilter(sos, num_channels=4).process(np.zeros((4, 0), dtype=np.float64))
    assert exc.value.code == "INVALID_SIGNAL_SHAPE"
    with pytest.raises(PreprocessingContractError) as exc:
        StatefulCausalFilter(sos, num_channels=4).process(np.full((4, 16), np.nan))
    assert exc.value.code == "INVALID_SIGNAL_SHAPE"


def test_contract_parity_applicability_and_mismatch_rejection():
    causal = _contract(
        filters=[{"kind": "bandpass", "family": "iir", "phase": "causal", "low_hz": 1.0, "high_hz": 40.0, "order": 4}],
        pipeline_steps=[
            {"id": "step-filter", "op": "filter", "op_version": "1"},
            {"id": "step-epoch", "op": "epoch", "op_version": "1"},
            {"id": "step-normalization", "op": "normalization", "op_version": "1"},
        ],
    )
    causal = validate_contract(causal)
    zero_phase = _contract(
        filters=[{"kind": "bandpass", "family": "fir", "phase": "zero_phase", "low_hz": 1.0, "high_hz": 40.0, "order": 4}],
        pipeline_steps=[
            {"id": "step-filter", "op": "filter", "op_version": "1"},
            {"id": "step-epoch", "op": "epoch", "op_version": "1"},
            {"id": "step-normalization", "op": "normalization", "op_version": "1"},
        ],
    )
    zero_phase = validate_contract(zero_phase)

    assert contracts_numerically_parity_compatible(causal, copy.deepcopy(causal)) is True
    assert contracts_numerically_parity_compatible(causal, zero_phase) is False
    with pytest.raises(PreprocessingContractError) as exc:
        ensure_contracts_match(causal, zero_phase)
    assert exc.value.code == "CONTRACT_MISMATCH"


# ---------------------------------------------------------------------------
# EA: frozen calibration, rank deficiency, truncate/floor, condition numbers
# ---------------------------------------------------------------------------


def test_ea_frozen_calibration_and_evaluation_data_isolation():
    contract = _ea_contract()
    rng = np.random.default_rng(7)
    calibration_raw = rng.normal(size=(6, 3000)).astype(np.float64)
    calibration = freeze_ea_calibration(
        calibration_raw,
        contract=contract,
        calibration_source=_calibration_source(),
        evaluation_subject_ids=["S009", "S010"],
    )
    meta = calibration.metadata
    assert meta["rbar_dtype"] == "float64"
    assert meta["rbar_frozen"] is True
    assert len(meta["rbar_sha256"]) == 64
    assert len(meta["calibration_sha256"]) == 64
    assert meta["calibration_sha256"] == compute_stats_sha256(_calibration_source())
    assert meta["rbar_sha256"] == sha256_canonical(calibration.matrix.tolist())
    assert meta["contract_sha256"] == contract_sha256(contract)
    assert calibration.matrix.dtype == np.float64
    assert calibration.matrix.shape == (6, 6)
    assert np.allclose(calibration.matrix, calibration.matrix.T)

    eval_a = rng.normal(size=(6, 640)).astype(np.float64)
    eval_b = rng.normal(size=(6, 640)).astype(np.float64)
    res_a = apply_frozen_ea(eval_a, contract, calibration)
    res_shared = apply_frozen_ea(eval_a, contract, calibration)
    res_b = apply_frozen_ea(eval_b, contract, calibration)

    assert res_a.data.shape == eval_a.shape
    assert np.all(np.isfinite(res_a.data))
    np.testing.assert_allclose(res_a.data, res_shared.data, rtol=0.0, atol=0.0)
    assert res_a.metadata["rbar_sha256"] == res_b.metadata["rbar_sha256"] == meta["rbar_sha256"]
    assert res_a.metadata["calibration_sha256"] == res_b.metadata["calibration_sha256"] == meta["calibration_sha256"]
    assert res_a.metadata["rbar_dtype"] == "float64"
    assert res_a.metadata["rbar_frozen"] is True

    # A different calibration segment changes the matrix hash; eval data never does.
    calibration_other = freeze_ea_calibration(
        rng.normal(size=(6, 3000)).astype(np.float64),
        contract=contract,
        calibration_source=_calibration_source(subject_ids=["S003", "S004"]),
    )
    assert calibration_other.metadata["rbar_sha256"] != meta["rbar_sha256"]

    with pytest.raises(PreprocessingContractError) as exc:
        freeze_ea_calibration(
            calibration_raw,
            contract=contract,
            calibration_source=_calibration_source(subject_ids=["S009"]),
            evaluation_subject_ids=["S009"],
        )
    assert exc.value.code == "EA_CALIBRATION_LEAKAGE"

    with pytest.raises(PreprocessingContractError) as exc:
        freeze_ea_calibration(
            calibration_raw,
            contract=contract,
            calibration_source=_calibration_source(split="final_holdout"),
        )
    assert exc.value.code == "EA_CALIBRATION_LEAKAGE"

    with pytest.raises(PreprocessingContractError) as exc:
        freeze_ea_calibration(
            calibration_raw,
            contract=contract,
            calibration_source={"dataset_id": "eegmmidb"},
        )
    assert exc.value.code == "EA_INVALID_CALIBRATION_SOURCE"


def test_ea_average_reference_rank_deficiency_truncate_and_floor():
    rng = np.random.default_rng(11)
    data = rng.normal(size=(6, 3000)).astype(np.float64)
    truncate_contract = _ea_contract(policy="truncate")
    floor_contract = _ea_contract(policy="floor")

    referenced = apply_reference(data, truncate_contract)
    assert referenced.shape == data.shape
    np.testing.assert_allclose(referenced.mean(axis=0), 0.0, atol=1e-12)

    truncate_cal = freeze_ea_calibration(data, contract=truncate_contract, calibration_source=_calibration_source())
    floor_cal = freeze_ea_calibration(data, contract=floor_contract, calibration_source=_calibration_source())
    assert truncate_cal.metadata["rbar_sha256"] == floor_cal.metadata["rbar_sha256"]

    eval_data = rng.normal(size=(6, 640)).astype(np.float64)
    res_truncate = apply_frozen_ea(eval_data, truncate_contract, truncate_cal)
    res_floor = apply_frozen_ea(eval_data, floor_contract, floor_cal)
    mt = res_truncate.metadata
    mf = res_floor.metadata

    assert mt["eigenvalue_policy"] == "truncate"
    assert mf["eigenvalue_policy"] == "floor"
    assert mt["effective_rank"] == 5
    assert mf["effective_rank"] == 5
    assert mt["truncated_eigenvalue_count"] == 1
    assert mt["floored_eigenvalue_count"] == 0
    assert mf["truncated_eigenvalue_count"] == 0
    assert mf["floored_eigenvalue_count"] == 1
    assert mt["structural_rank_deficiency"] is True
    assert mf["structural_rank_deficiency"] is True
    assert math.isfinite(mt["effective_condition_number"])
    assert math.isfinite(mf["effective_condition_number"])
    # Average-referenced inputs are orthogonal to the dropped common-mode
    # direction, so the transforms differ in that null direction (covered by
    # the covariance edge-case test) without changing the projected output.
    assert np.all(np.isfinite(res_truncate.data))
    assert np.all(np.isfinite(res_floor.data))

    for result in (res_truncate, res_floor):
        metadata = result.metadata
        assert metadata["ea_metadata_version"] == "ea-meta-1"
        assert len(metadata["ea_metadata_sha256"]) == 64
        without_hash = {key: value for key, value in metadata.items() if key != "ea_metadata_sha256"}
        assert metadata["ea_metadata_sha256"] == sha256_canonical(without_hash)
        assert metadata["raw_condition_number"] is None or math.isfinite(metadata["raw_condition_number"])
        assert metadata["effective_condition_number"] >= 1.0
        assert metadata["rbar_sha256"] == truncate_cal.metadata["rbar_sha256"]
        assert metadata["calibration_sha256"] == truncate_cal.metadata["calibration_sha256"]


def test_ea_metadata_serialization_and_scale_invariance():
    rng = np.random.default_rng(13)
    data = rng.normal(0.0, 50.0, size=(4, 256)).astype(np.float64)
    contract = _ea_contract(n_channels=4)
    calibration = freeze_ea_calibration(data, contract=contract, calibration_source=_calibration_source())
    first = apply_frozen_ea(data, contract, calibration)
    second = apply_frozen_ea(data, contract, calibration)
    assert canonical_dumps(first.metadata) == canonical_dumps(second.metadata)
    assert first.metadata["ea_metadata_sha256"] == second.metadata["ea_metadata_sha256"]

    # Scaling both the calibration segment and input by the same factor must not alter
    # the whitened result (scale-invariant EA covariance).
    scaled = freeze_ea_calibration(data * 10.0, contract=contract, calibration_source=_calibration_source())
    scaled_result = apply_frozen_ea(data * 10.0, contract, scaled)
    np.testing.assert_allclose(scaled_result.data, first.data, rtol=0.0, atol=1e-8)
    assert scaled.metadata["rbar_sha256"] != calibration.metadata["rbar_sha256"]


def test_ea_covariance_policy_edge_cases_and_non_psd_rejection():
    contract = _ea_contract(n_channels=3)
    truncate_contract = _ea_contract(n_channels=3, policy="truncate")
    floor_contract = _ea_contract(n_channels=3, policy="floor")

    cov = np.diag([4.0, 1.0, 1e-9]).astype(np.float64)
    transform_t, meta_t = build_ea_transform_from_covariance(cov, contract=truncate_contract)
    transform_f, meta_f = build_ea_transform_from_covariance(cov, contract=floor_contract)
    assert transform_t.shape == (3, 3)
    assert transform_f.shape == (3, 3)
    assert meta_t["effective_rank"] == 2
    assert meta_t["truncated_eigenvalue_count"] == 1
    assert meta_t["floored_eigenvalue_count"] == 0
    assert meta_f["effective_rank"] == 2
    assert meta_f["truncated_eigenvalue_count"] == 0
    assert meta_f["floored_eigenvalue_count"] == 1
    assert meta_t["raw_condition_number"] == pytest.approx(4.0 / 1e-9)
    assert meta_t["effective_condition_number"] == pytest.approx(4.0 / 1.0)
    assert meta_f["effective_condition_number"] == pytest.approx(4.0 / (DEFAULT_RELATIVE_EIGEN_FLOOR * 4.0))
    assert not np.allclose(transform_t, transform_f)

    zero_cov = np.zeros((3, 3), dtype=np.float64)
    with pytest.raises(PreprocessingContractError) as exc:
        build_ea_transform_from_covariance(zero_cov, contract=truncate_contract)
    assert exc.value.code == "EA_ZERO_COVARIANCE"

    non_psd = np.diag([1.0, -0.5, 0.2]).astype(np.float64)
    with pytest.raises(PreprocessingContractError) as exc:
        build_ea_transform_from_covariance(non_psd, contract=truncate_contract)
    assert exc.value.code == "EA_NON_PSD_COVARIANCE"

    tiny_negative = np.diag([4.0, 1.0, -1e-12]).astype(np.float64)
    _, meta_neg = build_ea_transform_from_covariance(tiny_negative, contract=truncate_contract)
    assert meta_neg["negative_eigenvalue_count"] == 1
    assert meta_neg["minimum_eigenvalue_before_policy"] == pytest.approx(-1e-12, abs=1e-15)
    assert meta_neg["effective_rank"] == 2


def test_ea_v_to_uv_equivalence_contract_binding_and_experimental_order():
    rng = np.random.default_rng(19)
    channels = ["E1", "E2", "E3", "E4"]
    uv_contract = _ea_contract(n_channels=4, reference_type="none")
    v_source_contract = validate_contract(
        default_contract(channel_names=channels, sampling_rate_hz=160.0)
    )
    v_source_contract = copy.deepcopy(v_source_contract)
    v_source_contract["reference"] = copy.deepcopy(uv_contract["reference"])
    v_source_contract["spatial_alignment"] = copy.deepcopy(uv_contract["spatial_alignment"])
    v_source_contract["pipeline_steps"] = copy.deepcopy(uv_contract["pipeline_steps"])
    v_source_contract = validate_contract(v_source_contract)
    u_source_contract = copy.deepcopy(v_source_contract)
    u_source_contract["source_unit"] = "uV"
    u_source_contract["conversion_factor"] = 1.0
    u_source_contract = validate_contract(u_source_contract)

    signal_uv = rng.normal(0.0, 50.0, size=(4, 512)).astype(np.float64)
    signal_v = signal_uv * 1e-6
    assert u_source_contract["source_unit"] == "uV"
    assert v_source_contract["source_unit"] == "V"
    ingress_v = convert_to_microvolts(signal_v, v_source_contract["source_unit"])
    ingress_uv = convert_to_microvolts(signal_uv, u_source_contract["source_unit"])
    np.testing.assert_allclose(ingress_v, ingress_uv, rtol=0.0, atol=1e-12)

    cal_v = freeze_ea_calibration(
        ingress_v, contract=v_source_contract, calibration_source=_calibration_source()
    )
    cal_uv = freeze_ea_calibration(
        ingress_uv, contract=u_source_contract, calibration_source=_calibration_source()
    )
    np.testing.assert_allclose(cal_v.matrix, cal_uv.matrix, rtol=0.0, atol=1e-12)
    res_v = apply_frozen_ea(ingress_v, v_source_contract, cal_v)
    res_uv = apply_frozen_ea(ingress_uv, u_source_contract, cal_uv)
    np.testing.assert_allclose(res_v.data, res_uv.data, rtol=0.0, atol=1e-12)
    assert cal_v.metadata["contract_sha256"] != cal_uv.metadata["contract_sha256"]

    changed = copy.deepcopy(u_source_contract)
    changed["normalization"] = {"profile": "per_trial_zscore", "fit_scope": "not_applicable", "stats_sha256": None}
    changed = validate_contract(changed)
    with pytest.raises(PreprocessingContractError) as exc:
        apply_frozen_ea(ingress_uv, changed, cal_uv)
    assert exc.value.code == "EA_CONTRACT_MISMATCH"

    # Experimental EA -> reference order is only explicit and recorded in metadata.
    experimental = _ea_contract(
        n_channels=4, reference_type="average_reference", order="ea_before_reference_experimental"
    )
    default_order = _ea_contract(n_channels=4, reference_type="average_reference", order="reference_before_ea")
    cal_experimental = freeze_ea_calibration(
        signal_uv, contract=experimental, calibration_source=_calibration_source()
    )
    res_experimental = apply_frozen_ea(signal_uv, experimental, cal_experimental)
    assert res_experimental.metadata["reference_policy"] == "ea_before_reference_experimental"
    cal_default = freeze_ea_calibration(
        signal_uv, contract=default_order, calibration_source=_calibration_source()
    )
    res_default = apply_frozen_ea(signal_uv, default_order, cal_default)
    assert res_default.metadata["reference_policy"] == "reference_before_ea"
    assert not np.allclose(res_experimental.data, res_default.data)


# ---------------------------------------------------------------------------
# Legacy compatibility and mismatch rejection
# ---------------------------------------------------------------------------


def test_legacy_model_is_readonly_unversioned_and_cannot_enter_strict_pipeline():
    legacy = {
        "schema_version": 1,
        "entry_class": "EEGNet",
        "preprocessing": {
            "schema_version": 1,
            "frozen": True,
            "fit_scope": "train_only",
            "method": "zscore_per_channel_train_fit",
            "channel_count": 4,
            "channel_means": [0.0] * 4,
            "channel_stds": [1.0] * 4,
        },
    }
    original = copy.deepcopy(legacy)

    status = classify_model_metadata(legacy)
    assert status["status"] == LEGACY_STATUS
    assert status["read_only"] is True
    assert status["strict_eligible"] is False
    assert legacy == original

    with pytest.raises(PreprocessingContractError) as exc:
        require_contract_for_strict_pipeline(legacy)
    assert exc.value.code == "CONTRACT_MISSING"

    eligibility = gate_eligibility(legacy)
    assert eligibility["eligible"] is False
    assert eligibility["reason"] == LEGACY_STATUS

    resolved = resolve_preprocessing_metadata(legacy)
    assert resolved["status"] == LEGACY_STATUS
    assert resolved["source"] == "legacy_preprocessing"
    assert resolved["preprocessing"] == original["preprocessing"]
    assert "contract_sha256" not in legacy
    assert legacy == original

    # A legacy record stays legacy even if unrelated new defaults exist.
    legacy_with_defaults = {**copy.deepcopy(legacy), "contract_version": "eeg-preprocessing-contract-1.0.0"}
    assert classify_model_metadata(legacy_with_defaults)["status"] == LEGACY_STATUS

    # Existing PyTorch 385-sample (0.5-3.5 s @128 Hz, MNE inclusive) legacy metadata
    # remains readable/read-only and is never backfilled or strict-eligible.
    legacy_385 = {
        "entry_class": "EEGNet",
        "channels": ["Fp1", "Fp2", "C3", "C4"],
        "samples": 385,
        "config": {"sampling_rate_hz": 128.0, "tmin": 0.5, "tmax": 3.5},
        "preprocessing": {
            "schema_version": 1,
            "frozen": True,
            "fit_scope": "train_only",
            "method": "zscore_per_channel_train_fit",
            "channel_count": 4,
            "channel_means": [0.0] * 4,
            "channel_stds": [1.0] * 4,
        },
    }
    original_385 = copy.deepcopy(legacy_385)
    resolved_385 = resolve_preprocessing_metadata(legacy_385)
    assert resolved_385["status"] == LEGACY_STATUS
    assert resolved_385["read_only"] is True
    assert resolved_385["strict_eligible"] is False
    assert legacy_385["samples"] == 385
    assert legacy_385 == original_385
    assert gate_eligibility(legacy_385) == {"eligible": False, "reason": LEGACY_STATUS}
    with pytest.raises(PreprocessingContractError) as exc:
        require_contract_for_strict_pipeline(legacy_385)
    assert exc.value.code == "CONTRACT_MISSING"


def test_contract_bound_stats_hash_binding():
    contract = copy.deepcopy(_contract())
    contract["normalization"] = {
        "profile": "frozen_train_zscore",
        "fit_scope": "train_only",
        "stats_sha256": SHA_A,
    }
    contract = validate_contract(contract)
    meta = {
        "contract_sha256": contract_sha256(contract),
        "preprocessing_contract": contract,
        "stats_sha256": SHA_A,
    }
    assert classify_model_metadata(meta)["status"] == "contract_bound"
    assert require_contract_for_strict_pipeline(meta)["stats_sha256"] == SHA_A

    with pytest.raises(PreprocessingContractError) as exc:
        classify_model_metadata({**meta, "stats_sha256": SHA_B})
    assert exc.value.code == "CONTRACT_MISMATCH"

    missing_stats = {"contract_sha256": meta["contract_sha256"], "preprocessing_contract": contract}
    with pytest.raises(PreprocessingContractError) as exc:
        classify_model_metadata(missing_stats)
    assert exc.value.code == "CONTRACT_MISMATCH"


def test_contract_bound_metadata_requires_matching_hash_and_rejects_mixed_legacy_fields():
    contract = validate_contract(_contract())
    contract_hash = contract_sha256(contract)
    new_meta = {
        "schema_version": 1,
        "contract_sha256": contract_hash,
        "preprocessing_contract": contract,
        "stats_sha256": None,
    }
    assert classify_model_metadata(new_meta)["status"] == "contract_bound"
    assert require_contract_for_strict_pipeline(new_meta)["contract_sha256"] == contract_hash
    assert gate_eligibility(new_meta)["eligible"] is True

    missing_contract = {key: value for key, value in new_meta.items() if key != "preprocessing_contract"}
    with pytest.raises(PreprocessingContractError) as exc:
        classify_model_metadata(missing_contract)
    assert exc.value.code == "CONTRACT_BINDING_INVALID"

    mismatched = {**new_meta, "contract_sha256": SHA_B}
    with pytest.raises(PreprocessingContractError) as exc:
        classify_model_metadata(mismatched)
    assert exc.value.code == "CONTRACT_MISMATCH"

    mixed = {
        **new_meta,
        "preprocessing": {
            "schema_version": 1,
            "frozen": True,
            "fit_scope": "train_only",
            "method": "zscore_per_channel_train_fit",
            "channel_count": 4,
            "channel_means": [0.0] * 4,
            "channel_stds": [1.0] * 4,
        },
    }
    with pytest.raises(PreprocessingContractError) as exc:
        resolve_preprocessing_metadata(mixed)
    assert exc.value.code == "LEGACY_METADATA_MIXED"


def test_frozen_calibration_rejects_contract_policy_change_and_hash_tampering():
    contract = _ea_contract(policy="truncate")
    data = np.random.default_rng(17).normal(size=(6, 512)).astype(np.float64)
    calibration = freeze_ea_calibration(data, contract=contract, calibration_source=_calibration_source())

    other_contract = _ea_contract(policy="floor")
    with pytest.raises(PreprocessingContractError) as exc:
        apply_frozen_ea(data, other_contract, calibration)
    assert exc.value.code == "EA_CONTRACT_MISMATCH"

    tampered = copy.deepcopy(calibration)
    tampered.metadata["rbar_sha256"] = SHA_B
    with pytest.raises(PreprocessingContractError) as exc:
        apply_frozen_ea(data, contract, tampered)
    assert exc.value.code == "EA_CALIBRATION_HASH_MISMATCH"

    # Missing calibration source / invalid stats hash handling lives in validation helpers.
    with pytest.raises(PreprocessingContractError) as exc:
        estimate_calibration_covariance(np.zeros((6, 1)), covariance_estimator="center_sample")
    assert exc.value.code == "EA_INVALID_CALIBRATION_DATA"

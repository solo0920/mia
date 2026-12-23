from __future__ import annotations

import numpy as np
import pytest

from backend.denoising import (
    ASRProcessor,
    DenoisingError,
    apply_ica_clean,
    empirical_mode_decomposition,
    find_artifact_components,
    fit_ica,
    ica_sources,
    regress_reference,
    wavelet_denoise,
)


def test_regression_removes_reference_artifact():
    rng = np.random.default_rng(3)
    t = np.arange(2000) / 160.0
    reference = 50.0 * np.sin(2 * np.pi * 2 * t) + rng.normal(0, 2, size=2000)
    neural = rng.normal(0, 5, size=(3, 2000))
    data = neural + np.array([[1.0], [0.4], [-0.5]]) * reference[None, :]
    result = regress_reference(data, reference)
    assert result["method"] == "ols"
    assert result["betas"].shape == (3, 1)
    assert result["after_rms"] < result["before_rms"]
    residual_corr = abs(float(np.corrcoef(result["data"][0], reference)[0, 1]))
    assert residual_corr < 0.1

    lms = regress_reference(data, reference, method="lms", learning_rate=0.01, iterations=30)
    assert lms["betas"].shape == (3, 1)
    assert lms["after_rms"] < lms["before_rms"]

    with pytest.raises(DenoisingError) as exc:
        regress_reference(data, reference[:-5])
    assert exc.value.code == "SHAPE_MISMATCH"


def test_ica_fit_exclude_and_clean_artifact_component():
    rng = np.random.default_rng(11)
    n = 2400
    t = np.arange(n)
    neural = 5.0 * np.sin(2 * np.pi * 9 * t / 160.0)
    neural2 = 4.0 * np.sin(2 * np.pi * 13 * t / 160.0 + 0.3)
    blink = np.zeros(n)
    blink[600:680] = 120.0 * np.hanning(80)
    blink[1500:1580] = -90.0 * np.hanning(80)
    sources = np.vstack([neural, neural2, blink])
    mixing = np.array([[1.0, 0.3, 0.4], [0.2, 1.0, 0.3], [0.3, 0.2, 1.0], [0.1, 0.4, 0.2]])
    data = mixing @ sources
    model = fit_ica(data, channel_names=["Fp1", "Fz", "Cz", "Pz"], n_components=3, seed=42)
    assert model.components.shape == (3, 4)
    reconstructed_sources = ica_sources(model, data)
    assert reconstructed_sources.shape == (3, n)

    review = find_artifact_components(model, data, eog_data=blink)
    flagged = review["flagged_components"]
    assert flagged
    assert any(item["max_eog_correlation"] > 0.8 for item in review["components"] if item["flagged"])
    cleaned = apply_ica_clean(model, data, exclude=flagged)
    assert cleaned["data"].shape == data.shape
    assert cleaned["after_rms"] < cleaned["before_rms"]
    # Blink correlation in a channel heavily weighted by the blink must drop.
    before_corr = abs(float(np.corrcoef(data[0], blink)[0, 1]))
    after_corr = abs(float(np.corrcoef(cleaned["data"][0], blink)[0, 1]))
    assert after_corr < before_corr * 0.5


def test_asr_calibration_and_artifact_suppression():
    sfreq = 160.0
    t = np.arange(1600) / sfreq
    calibration = np.vstack(
        [
            10.0 * np.sin(2 * np.pi * 8 * t) + 1.0 * np.sin(2 * np.pi * 21 * t),
            8.0 * np.sin(2 * np.pi * 10 * t + 0.4) + 0.8 * np.sin(2 * np.pi * 25 * t),
        ]
    )
    processor = ASRProcessor(sfreq=sfreq, cutoff=6.0, window_sec=0.5)
    model = processor.fit(calibration)
    assert model.calibration_sha256
    # Clean chunk stays close to input.
    clean_chunk = calibration[:, 200:500]
    clean_result = processor.process(clean_chunk)
    np.testing.assert_allclose(clean_result["data"], clean_chunk, atol=1.0)

    artifact = np.vstack(
        [
            np.concatenate([np.zeros(110), 250.0 * np.hanning(80), np.zeros(110)]),
            np.concatenate([np.zeros(110), 200.0 * np.hanning(80), np.zeros(110)]),
        ]
    )
    noisy_chunk = clean_chunk + artifact
    result = processor.process(noisy_chunk)
    assert artifact.max() > clean_chunk.max()
    assert result["rejected_component_samples"] > 0
    assert result["after_rms"] < result["before_rms"]
    assert np.all(np.isfinite(result["data"]))

    uncalibrated = ASRProcessor()
    with pytest.raises(DenoisingError) as exc:
        uncalibrated.process(clean_chunk)
    assert exc.value.code == "ASR_NOT_CALIBRATED"


def test_wavelet_denoise_reduces_noise_and_emd_reconstructs():
    rng = np.random.default_rng(7)
    n = 512
    t = np.arange(n) / 160.0
    clean = 20.0 * np.sin(2 * np.pi * 6 * t)
    noisy = clean + rng.normal(0, 6.0, size=n)
    result = wavelet_denoise(noisy, level=3)
    assert result["data"].shape == (1, n)
    assert result["after_rms"] < result["before_rms"]
    assert np.all(np.isfinite(result["data"]))
    assert np.corrcoef(result["data"][0], clean)[0, 1] > np.corrcoef(noisy, clean)[0, 1]

    two_tone = 10.0 * np.sin(2 * np.pi * 4 * t) + 5.0 * np.sin(2 * np.pi * 17 * t)
    emd = empirical_mode_decomposition(two_tone, max_imfs=4, max_sift=6)
    assert emd["imf_count"] >= 1
    assert emd["reconstruction_error"] < 1e-6
    reconstructed = np.sum(emd["imfs"], axis=0) + emd["residue"] + emd["input_mean"]
    np.testing.assert_allclose(reconstructed, two_tone, atol=1e-5)

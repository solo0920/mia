from __future__ import annotations

import json
from pathlib import Path

from eeg_demo import cli


def test_cli_analyze_summary_and_report(sample_path: Path, tmp_path: Path, capsys) -> None:
    report_path = tmp_path / "report.json"
    exit_code = cli.main(["analyze", str(sample_path), "--report-out", str(report_path)])
    assert exit_code == 0
    summary = json.loads(capsys.readouterr().out)
    assert summary["input"] == "S030R04.edf"
    assert summary["ica_mode"] == "flagged"
    assert summary["ica_excluded_components"]
    assert summary["psd_ml"]["predicted"] in ("T1", "T2")
    assert summary["eegnet"]["predicted"] in ("T1", "T2")
    assert len(summary["result_fingerprint"]) == 64

    report = json.loads(report_path.read_text(encoding="utf-8"))
    assert report["input"]["filename"] == "S030R04.edf"
    assert report["result_fingerprint"] == summary["result_fingerprint"]
    assert report["predictions"]["eegnet"]["mean_probabilities"] == summary["eegnet"]["probabilities"]


def test_cli_analyze_json_mode(sample_path: Path, capsys) -> None:
    exit_code = cli.main(["analyze", str(sample_path), "--ica-mode", "none", "--json"])
    assert exit_code == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["report"]["ica"]["mode"] == "none"
    assert payload["report"]["ica"]["excluded_components"] == []
    assert payload["report"]["review_only"] is True
    assert payload["report"]["predictions"] is None
    assert payload["report"]["psd"] is None
    assert "visuals" in payload and "waveforms" in payload["visuals"]
    assert payload["visuals"]["predictions"] is None


def test_cli_none_summary_reports_review_only(sample_path: Path, capsys) -> None:
    exit_code = cli.main(["analyze", str(sample_path), "--ica-mode", "none"])
    assert exit_code == 0
    summary = json.loads(capsys.readouterr().out)
    assert summary["review_only"] is True
    assert summary["psd_ml"] is None and summary["eegnet"] is None
    assert summary["ica_mode"] == "none"
    assert summary["ica_excluded_components"] == []


def test_cli_errors_return_nonzero(tmp_path: Path, capsys) -> None:
    missing = tmp_path / "missing.edf"
    code = cli.main(["analyze", str(missing)])
    assert code == 2
    err = json.loads(capsys.readouterr().err)
    assert err["error"]["code"] == "FILE_NOT_FOUND"

    text = tmp_path / "file.txt"
    text.write_text("x", encoding="utf-8")
    code = cli.main(["analyze", str(text)])
    assert code == 2
    err = json.loads(capsys.readouterr().err)
    assert err["error"]["code"] == "UNSUPPORTED_FORMAT"

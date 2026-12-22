"""PHASE 1A 2.1 EXPERIMENTAL SPIKE — discardable.

This package currently contains only the backend-only asynchronous sidecar
spike/benchmark scaffolding for ``add-eeg-pattern-search``. It deliberately
contains no EEG pattern detectors. Formal detector, contract, and cache work
belongs to later phases and must not import this spike blindly.
"""

from __future__ import annotations

SPIKE_PACKAGE_VERSION = "phase-1a-2.1"

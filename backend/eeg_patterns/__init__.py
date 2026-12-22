"""EEG pattern search backend modules.

Phase 1A 2.2 formal per-job process detection worker foundation:
contracts, snapshot acquisition, worker entry, and process controller.
No EEG pattern detectors are implemented yet; later Phase 1A tasks add
quality, features, detectors, ranking, fingerprint, and shared contracts.
Historical spike validation evidence is retained in the two PHASE_1A_2_*.md
reports; the experimental spike scripts have been retired.
"""

from __future__ import annotations

PATTERN_BACKEND_VERSION = "2.2.0"

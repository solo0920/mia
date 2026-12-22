"""EEG pattern search backend modules.

Phase 1A implements the formal per-job process worker architecture:
contracts, bounded snapshot acquisition, channel quality/features, six
candidate detectors (four priority, two experimental), same-kind NMS/ranking,
fingerprint/cache, process controller, and reproducible float32 precision /
performance benchmark. Shared contracts (2.6) and final Phase 1D split
decision (2.12) remain for later tasks. Historical spike validation evidence
is retained in the PHASE_1A_2_*.md reports; the experimental spike scripts
have been retired.
"""

from __future__ import annotations

PATTERN_BACKEND_VERSION = "2.2.0"

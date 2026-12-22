"""EEG pattern search backend modules.

Phase 1A implements the formal per-job process worker architecture:
contracts, bounded snapshot acquisition, channel quality/features, six
candidate detectors (four priority, two experimental), fingerprint/cache,
and the process controller. Candidate ranking/NMS and shared contracts are
handled by remaining Phase 1A tasks. Historical spike validation evidence is
retained in the two PHASE_1A_2_*.md reports; the experimental spike scripts
have been retired.
"""

from __future__ import annotations

PATTERN_BACKEND_VERSION = "2.2.0"

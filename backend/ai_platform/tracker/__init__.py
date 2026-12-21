"""Tracker runtime public API.

The tracker package provides a replaceable Tracker interface, a stdlib SQLite
event spool (LocalTracker), a runtime TelemetrySanitizer adapter and controlled
local artifact staging. It deliberately does not depend on MLflow, a database
server, FastAPI or any new third-party package.
"""

from .interface import Tracker, TrackerError, next_tracking_status, validate_tracking_status_transition
from .sanitizer import TelemetrySanitizer, sanitize_telemetry
from .spool import LocalTracker
from .staging import LocalArtifactStager

__all__ = [
    "LocalArtifactStager",
    "LocalTracker",
    "TelemetrySanitizer",
    "Tracker",
    "TrackerError",
    "next_tracking_status",
    "sanitize_telemetry",
    "validate_tracking_status_transition",
]

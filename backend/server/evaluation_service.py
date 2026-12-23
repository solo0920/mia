"""Dedicated evaluation-plane ASGI entrypoint (MIA_BACKEND_SERVICE_ROLE=evaluation)."""

from __future__ import annotations

import os

os.environ.setdefault("MIA_BACKEND_SERVICE_ROLE", "evaluation")

from .app import app  # noqa: E402

__all__ = ["app"]

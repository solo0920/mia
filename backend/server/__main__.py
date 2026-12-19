"""Run the MIA remote backend locally with uvicorn."""

from __future__ import annotations

import os

import uvicorn


def main() -> None:
    host = os.environ.get("MIA_BACKEND_HOST", "0.0.0.0")
    try:
        port = int(os.environ.get("MIA_BACKEND_PORT", "8787"))
    except ValueError:
        port = 8787
    uvicorn.run("backend.server.app:app", host=host, port=port, log_level="info")


if __name__ == "__main__":
    main()

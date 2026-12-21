"""Entry point for the loopback-only MIA local EEG streaming FastAPI server.

Usage:
    python -u -m backend.streaming.server --host 127.0.0.1 --port <port>

The high-entropy API token is read from the first line of stdin and is never
accepted on the command line, environment or URL. The parent process keeps
the stdin pipe open; when stdin reaches EOF (parent gone), the server cleans up
all sessions, closes WebSockets, releases the port and exits within 1 second.
"""

from __future__ import annotations

import argparse
import asyncio
import os
import sys
import threading
from typing import Any


LOOPBACK_HOST = "127.0.0.1"


def _write_stderr(message: str) -> None:
    try:
        sys.stderr.write(message.rstrip("\n") + "\n")
        sys.stderr.flush()
    except Exception:
        pass


def _valid_token(token: str) -> bool:
    if len(token) < 32 or len(token) > 256:
        return False
    allowed = set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-")
    return all(ch in allowed for ch in token)


def _read_token() -> str | None:
    try:
        line = sys.stdin.buffer.readline()
    except Exception:
        return None
    if not line:
        return None
    try:
        token = line.decode("utf-8").strip()
    except Exception:
        return None
    if not _valid_token(token):
        return None
    return token


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--host", default=LOOPBACK_HOST)
    parser.add_argument("--port", type=int, default=0)
    return parser


def main(argv: list[str] | None = None) -> int:
    try:
        args = build_parser().parse_args(argv)
    except SystemExit:
        _write_stderr("啟動參數無效；只允許 --host 127.0.0.1 與 --port <動態埠>")
        return 2
    if args.host != LOOPBACK_HOST:
        _write_stderr("拒絕啟動：本機串流服務只允許綁定 127.0.0.1 loopback")
        return 2
    if args.port < 0 or args.port > 65535:
        _write_stderr("拒絕啟動：埠號超出範圍")
        return 2

    token = _read_token()
    if token is None:
        _write_stderr("拒絕啟動：無法從 stdin 讀取有效的本機 API Token")
        return 2

    try:
        import uvicorn

        from . import __version__
        from .app import create_stream_app
        from .session import SessionConfig
    except Exception as exc:
        _write_stderr(f"本機串流服務缺少必要 Python 套件：{exc}")
        return 2

    fixture_path = os.environ.get("MIA_STREAM_FIXTURE_PATH", "").strip()
    config = SessionConfig(fixture_path=fixture_path or None)
    app = create_stream_app(token=token, config=config)

    force_exit_armed = {"done": False}

    def arm_force_exit() -> None:
        if force_exit_armed["done"]:
            return
        force_exit_armed["done"] = True

        def force() -> None:
            _write_stderr("本機串流服務關閉逾時，強制退出")
            os._exit(0)

        timer = threading.Timer(0.6, force)
        timer.daemon = True
        timer.start()

    async def run() -> int:
        uv_config = uvicorn.Config(
            app,
            host=LOOPBACK_HOST,
            port=args.port,
            log_level="warning",
            access_log=False,
            lifespan="on",
            timeout_graceful_shutdown=1,
            server_header=False,
            date_header=False,
        )
        server = uvicorn.Server(uv_config)
        loop = asyncio.get_running_loop()
        eof_seen = asyncio.Event()

        def request_shutdown() -> None:
            if eof_seen.is_set():
                return
            eof_seen.set()
            try:
                arm_force_exit()
                registry = getattr(app.state, "registry", None)
                if registry is not None:
                    registry.shutdown_all()
                    for ws in registry.take_closing_websockets():
                        try:
                            loop.create_task(ws.close(code=1001))
                        except Exception:
                            pass
                server.should_exit = True
            except Exception:
                pass

        def watch_stdin() -> None:
            try:
                stream = sys.stdin.buffer
                while True:
                    data = stream.read(1)
                    if not data:
                        break
            except Exception:
                pass
            try:
                loop.call_soon_threadsafe(request_shutdown)
            except Exception:
                arm_force_exit()

        watcher = threading.Thread(target=watch_stdin, name="mia-stream-stdin-eof", daemon=True)
        watcher.start()
        try:
            await server.serve()
        finally:
            try:
                registry = getattr(app.state, "registry", None)
                if registry is not None:
                    registry.shutdown_all()
                    registry.take_closing_websockets()
            except Exception:
                pass
        return 0

    try:
        return asyncio.run(run())
    except KeyboardInterrupt:
        return 0
    except Exception as exc:
        _write_stderr(f"本機串流服務啟動失敗：{type(exc).__name__}")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())

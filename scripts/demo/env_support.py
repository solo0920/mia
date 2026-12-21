#!/usr/bin/env python3
"""Credential bootstrap/validation helpers for the local Demo scripts.

Secrets are never printed. Generated values come from Python's secrets module
and the .env file is created atomically (O_EXCL) with mode 0600.
"""

from __future__ import annotations

import argparse
import os
import re
import secrets
import shlex
import stat
import sys
from pathlib import Path

REQUIRED_KEYS = ("ORTHANC_PASSWORD", "MIA_BACKEND_API_TOKEN")
OPTIONAL_KEYS = (
    "ORTHANC_HTTP_PORT",
    "ORTHANC_DICOM_PORT",
    "MIA_DEMO_BACKEND_PORT",
    "MIA_BACKEND_MAX_UPLOAD_MB",
    "MIA_BACKEND_MAX_ANALYZE_SECONDS",
    "MIA_BACKEND_MAX_CHANNELS",
    "MIA_BACKEND_DEVICE",
    "MIA_DEMO_ORTHANC_URL",
    "ORTHANC_USERNAME",
)
EXPORT_KEYS = REQUIRED_KEYS + OPTIONAL_KEYS
WEAK_VALUES = {"dev-token", "changeme", "password", "orthanc", "admin"}
KEY_RE = re.compile(r"^[A-Z][A-Z0-9_]*$")


def parse_env_file(path: Path) -> dict[str, str]:
    text = path.read_text(encoding="utf-8")
    values: dict[str, str] = {}
    for lineno, raw in enumerate(text.splitlines(), start=1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if "=" not in line:
            raise ValueError(f".env 第 {lineno} 行格式無效")
        key, value = line.split("=", 1)
        key = key.strip()
        if not KEY_RE.match(key):
            raise ValueError(f".env 第 {lineno} 行變數名稱無效")
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
            value = value[1:-1]
        values[key] = value
    return values


def validate_env_file(path: Path) -> dict[str, str]:
    if not path.is_file() or path.is_symlink():
        raise ValueError(f"找不到 .env：{path}")
    mode = stat.S_IMODE(path.stat().st_mode)
    if mode != 0o600:
        raise ValueError(f".env 權限必須為 0600（目前為 {mode:04o}）")
    values = parse_env_file(path)
    missing = [key for key in REQUIRED_KEYS if not values.get(key, "").strip()]
    if missing:
        raise ValueError("缺少必要變數：" + ", ".join(missing))
    for key in REQUIRED_KEYS:
        value = values[key]
        lowered = value.strip().lower()
        if lowered in WEAK_VALUES or "dev-token" in lowered or len(value.strip()) < 8:
            raise ValueError(f"{key} 不可使用弱值或過短的值")
    for key in ("ORTHANC_HTTP_PORT", "ORTHANC_DICOM_PORT", "MIA_DEMO_BACKEND_PORT"):
        if key in values:
            if not values[key].isdigit() or not (1 <= int(values[key]) <= 65535):
                raise ValueError(f"{key} 必須是 1-65535 的埠號")
    return values


def write_new_env_file(path: Path) -> None:
    if path.exists() or path.is_symlink():
        raise ValueError(f"{path} 已存在，拒絕覆寫")
    path.parent.mkdir(parents=True, exist_ok=True)
    password = secrets.token_urlsafe(32)
    token = secrets.token_urlsafe(32)
    while token == password:
        token = secrets.token_urlsafe(32)
    content = f"ORTHANC_PASSWORD={password}\nMIA_BACKEND_API_TOKEN={token}\n"
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    fd = os.open(path, flags, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(path, 0o600)
    except Exception:
        try:
            path.unlink()
        except OSError:
            pass
        raise


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="MIA Demo .env helper")
    sub = parser.add_subparsers(dest="command", required=True)
    for name in ("write", "validate", "export-shell"):
        command = sub.add_parser(name)
        command.add_argument("env_file")
    args = parser.parse_args(argv)
    path = Path(args.env_file)
    try:
        if args.command == "write":
            write_new_env_file(path)
            return 0
        values = validate_env_file(path)
        if args.command == "validate":
            return 0
        if args.command == "export-shell":
            for key in EXPORT_KEYS:
                if key in values:
                    print(f"export {key}={shlex.quote(values[key])}")
            return 0
    except ValueError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1
    return 1


if __name__ == "__main__":
    raise SystemExit(main())

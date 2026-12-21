"""Small stdlib-only JSON Schema validator for the Foundation schema bundle.

The bundle intentionally uses a small, well-defined subset of JSON Schema
Draft 2020-12: ``$ref`` (local JSON Pointer), ``type``, ``properties``,
``required``, ``additionalProperties``, ``items``, ``enum``, ``const``,
``pattern``, ``minLength``, ``maxLength``, ``minimum``, ``maximum``,
``minItems`` and ``uniqueItems``. No third-party package is required.
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

SCHEMA_FILE = Path(__file__).resolve().parent / "schemas" / "ai-platform-foundation.schema.json"


class ContractError(ValueError):
    """Domain or contract validation error with a stable code."""

    def __init__(self, code: str, message: str, *, path: str | None = None) -> None:
        self.code = code
        self.message = message
        self.path = path
        full = f"{code}: {message}"
        if path:
            full = f"{full} [{path}]"
        super().__init__(full)

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {"ok": False, "code": self.code, "message": self.message}
        if self.path:
            payload["path"] = self.path
        return payload


def load_schema() -> dict[str, Any]:
    return json.loads(SCHEMA_FILE.read_text(encoding="utf-8"))


_SCHEMA_CACHE: dict[str, Any] | None = None


def get_schema() -> dict[str, Any]:
    global _SCHEMA_CACHE
    if _SCHEMA_CACHE is None:
        _SCHEMA_CACHE = load_schema()
    return _SCHEMA_CACHE


def definition_names() -> list[str]:
    return sorted(get_schema()["$defs"].keys())


def _resolve_pointer(root: dict[str, Any], ref: str) -> dict[str, Any]:
    if not ref.startswith("#/"):
        raise ContractError("SCHEMA_REF_UNSUPPORTED", f"只支援本地 $ref：{ref}")
    target: Any = root
    for raw_part in ref[2:].split("/"):
        part = raw_part.replace("~1", "/").replace("~0", "~")
        if not isinstance(target, dict) or part not in target:
            raise ContractError("SCHEMA_REF_INVALID", f"找不到 $ref：{ref}")
        target = target[part]
    if not isinstance(target, dict):
        raise ContractError("SCHEMA_REF_INVALID", f"$ref 目標不是 schema：{ref}")
    return target


def _type_ok(value: Any, expected: str) -> bool:
    if expected == "object":
        return isinstance(value, dict)
    if expected == "array":
        return isinstance(value, list)
    if expected == "string":
        return isinstance(value, str)
    if expected == "integer":
        return isinstance(value, int) and not isinstance(value, bool)
    if expected == "number":
        return isinstance(value, (int, float)) and not isinstance(value, bool)
    if expected == "boolean":
        return isinstance(value, bool)
    if expected == "null":
        return value is None
    return False


def validate_against_schema(instance: Any, schema: dict[str, Any], *, path: str = "$") -> list[str]:
    errors: list[str] = []
    _validate(instance, schema, get_schema(), path, errors)
    return errors


def _validate(instance: Any, schema: dict[str, Any], root: dict[str, Any], path: str, errors: list[str]) -> None:
    if "$ref" in schema:
        target = _resolve_pointer(root, schema["$ref"])
        _validate(instance, target, root, path, errors)
        return

    if "type" in schema:
        expected = schema["type"]
        types = expected if isinstance(expected, list) else [expected]
        if not any(_type_ok(instance, item) for item in types):
            errors.append(f"{path}: type 應為 {types}")
            return

    if "const" in schema and instance != schema["const"]:
        errors.append(f"{path}: 必須等於 {schema['const']!r}")

    if "enum" in schema and instance not in schema["enum"]:
        errors.append(f"{path}: 不在允許值內 {schema['enum']!r}")

    if isinstance(instance, str):
        if "minLength" in schema and len(instance) < int(schema["minLength"]):
            errors.append(f"{path}: 長度小於 {schema['minLength']}")
        if "maxLength" in schema and len(instance) > int(schema["maxLength"]):
            errors.append(f"{path}: 長度大於 {schema['maxLength']}")
        if "pattern" in schema and not re.search(schema["pattern"], instance):
            errors.append(f"{path}: 不符合 pattern {schema['pattern']}")

    if isinstance(instance, (int, float)) and not isinstance(instance, bool):
        if "minimum" in schema and instance < schema["minimum"]:
            errors.append(f"{path}: 小於 minimum {schema['minimum']}")
        if "maximum" in schema and instance > schema["maximum"]:
            errors.append(f"{path}: 大於 maximum {schema['maximum']}")

    if isinstance(instance, list):
        if "minItems" in schema and len(instance) < int(schema["minItems"]):
            errors.append(f"{path}: 項目數小於 {schema['minItems']}")
        if schema.get("uniqueItems") is True:
            serialized = [json.dumps(item, ensure_ascii=False, sort_keys=True) for item in instance]
            if len(serialized) != len(set(serialized)):
                errors.append(f"{path}: 項目必須唯一")
        if "items" in schema:
            for index, item in enumerate(instance):
                _validate(item, schema["items"], root, f"{path}[{index}]", errors)

    if isinstance(instance, dict):
        properties = schema.get("properties", {})
        for key in schema.get("required", []):
            if key not in instance:
                errors.append(f"{path}: 缺少必要欄位 {key}")
        if schema.get("additionalProperties") is False:
            extras = sorted(set(instance.keys()) - set(properties.keys()))
            if extras:
                errors.append(f"{path}: 不允許額外欄位 {extras}")
        for key, value in instance.items():
            if key in properties:
                _validate(value, properties[key], root, f"{path}.{key}", errors)
            elif isinstance(schema.get("additionalProperties"), dict):
                _validate(value, schema["additionalProperties"], root, f"{path}.{key}", errors)


def validate_definition(definition: str, instance: Any) -> dict[str, Any]:
    root = get_schema()
    if definition not in root["$defs"]:
        raise ContractError("SCHEMA_DEFINITION_UNKNOWN", f"未知 schema definition：{definition}")
    referenced = {"$ref": f"#/$defs/{definition}"}
    errors = validate_against_schema(instance, referenced)
    if errors:
        raise ContractError("SCHEMA_VALIDATION", "; ".join(errors[:8]), path="$")
    return instance

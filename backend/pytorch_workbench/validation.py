"""Static safety validation for user-supplied PyTorch model source.

The workbench executes edited model source on the backend in a separate,
time-limited worker process. Before it is persisted or executed the source is
checked against a strict AST allowlist: only PyTorch tensor/module APIs and a
small set of pure standard-library helpers are accepted. File, process,
network, dynamic import and reflection builtins are rejected.
"""

from __future__ import annotations

import ast
import re
from dataclasses import dataclass
from typing import Any

from .errors import WorkbenchError

MAX_SOURCE_BYTES = 256 * 1024
MAX_AST_NODES = 8000

ALLOWED_IMPORT_ROOTS = {
    "__future__",
    "torch",
    "math",
    "typing",
    "dataclasses",
    "collections",
    "functools",
    "itertools",
}

FORBIDDEN_NAMES = {
    "eval",
    "exec",
    "compile",
    "open",
    "input",
    "breakpoint",
    "help",
    "globals",
    "locals",
    "vars",
    "dir",
    "getattr",
    "setattr",
    "delattr",
    "__import__",
    "memoryview",
    "exit",
    "quit",
    "os",
    "sys",
    "subprocess",
    "socket",
    "pathlib",
    "shutil",
    "importlib",
    "builtins",
    "pickle",
    "ctypes",
    "requests",
    "urllib",
    "http",
    "inspect",
    "marshal",
    "shelve",
    "tempfile",
    "signal",
    "threading",
    "multiprocessing",
    "webbrowser",
}

FORBIDDEN_ATTRIBUTES = {
    "__class__",
    "__bases__",
    "__subclasses__",
    "__globals__",
    "__builtins__",
    "__code__",
    "__closure__",
    "__dict__",
    "__getattribute__",
    "__reduce__",
    "__reduce_ex__",
    "__loader__",
    "__spec__",
    "__import__",
}

ALLOWED_DUNDER_ATTRIBUTES = {"__init__"}


@dataclass(frozen=True)
class SourceInfo:
    sha256: str
    classes: list[str]
    entry_class: str | None
    uses_nn_module: bool


def _call_name(node: ast.Call) -> str:
    func = node.func
    if isinstance(func, ast.Name):
        return func.id
    if isinstance(func, ast.Attribute):
        return func.attr
    return ""


def validate_model_source(source: str, *, entry_class: str | None = None) -> SourceInfo:
    if not isinstance(source, str) or source.strip() == "":
        raise WorkbenchError("SOURCE_INVALID", "模型原始碼不可為空")
    raw = source.encode("utf-8", errors="replace")
    if len(raw) > MAX_SOURCE_BYTES:
        raise WorkbenchError("SOURCE_TOO_LARGE", f"模型原始碼超過 {MAX_SOURCE_BYTES} bytes 上限", 413)
    try:
        tree = ast.parse(source, filename="submitted_model.py")
    except SyntaxError as exc:
        raise WorkbenchError("SOURCE_SYNTAX_ERROR", f"Python 語法錯誤（第 {exc.lineno or '?'} 行）：{exc.msg}") from exc
    nodes = list(ast.walk(tree))
    if len(nodes) > MAX_AST_NODES:
        raise WorkbenchError("SOURCE_TOO_COMPLEX", "模型原始碼 AST 節點過多")

    errors: list[str] = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                root = alias.name.split(".")[0]
                if root not in ALLOWED_IMPORT_ROOTS:
                    errors.append(f"不允許匯入模組：{alias.name}")
        elif isinstance(node, ast.ImportFrom):
            root = (node.module or "").split(".")[0]
            if node.level > 0 or root not in ALLOWED_IMPORT_ROOTS:
                errors.append(f"不允許匯入：{node.module or '.'}")
        elif isinstance(node, ast.Name):
            if node.id in FORBIDDEN_NAMES or (node.id.startswith("__") and node.id not in {"__name__", "__future__"}):
                errors.append(f"不允許使用識別字：{node.id}")
        elif isinstance(node, ast.Attribute):
            attr = node.attr
            if attr in FORBIDDEN_ATTRIBUTES or (
                attr.startswith("__") and attr.endswith("__") and attr not in ALLOWED_DUNDER_ATTRIBUTES
            ):
                errors.append(f"不允許存取屬性：{attr}")
        elif isinstance(node, ast.Call):
            name = _call_name(node)
            if name in FORBIDDEN_NAMES:
                errors.append(f"不允許呼叫：{name}")
            if isinstance(node.func, ast.Name) and node.func.id in {"type", "object"} and len(node.args) > 1:
                errors.append(f"不允許動態建立型別：{node.func.id}")
        elif isinstance(node, ast.Global) or isinstance(node, ast.Nonlocal):
            errors.append("不允許 global/nonlocal 陳述")
        elif isinstance(node, ast.While):
            errors.append("不允許 while 迴圈（為避免訓練 worker 逾時）")
        elif isinstance(node, ast.Try):
            # Try/except around tensor ops is fine; only raising is restricted elsewhere.
            pass

    # Also block names that only occur as attribute roots (os.system etc.).
    if re.search(r"\b(os|sys|subprocess|socket|pathlib|shutil|importlib|builtins|ctypes|requests|urllib)\s*\.", source):
        errors.append("不允許呼叫系統、檔案或網路模組")

    classes: list[str] = []
    uses_nn_module = False
    forward_classes: set[str] = set()
    for node in tree.body:
        if not isinstance(node, ast.ClassDef):
            continue
        classes.append(node.name)
        base_names = [
            base.attr if isinstance(base, ast.Attribute) else base.id if isinstance(base, ast.Name) else ""
            for base in node.bases
        ]
        is_module = any(name in {"Module", "Sequential", "ModuleList"} for name in base_names)
        if is_module:
            uses_nn_module = True
            if any(isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)) and item.name == "forward" for item in node.body):
                forward_classes.add(node.name)
    if not uses_nn_module:
        errors.append("找不到繼承 torch.nn.Module 的模型類別")
    if classes and not forward_classes:
        errors.append("模型類別缺少 forward() 方法")

    resolved_entry: str | None = None
    if entry_class:
        if entry_class not in classes:
            errors.append(f"找不到入口類別：{entry_class}")
        elif entry_class not in forward_classes:
            errors.append(f"入口類別 {entry_class} 不是含 forward() 的 nn.Module")
        else:
            resolved_entry = entry_class
    elif len(forward_classes) == 1:
        resolved_entry = next(iter(forward_classes))
    elif len(forward_classes) > 1:
        # Prefer non-helper classes: first defined nn.Module with forward.
        resolved_entry = next((name for name in classes if name in forward_classes), None)

    if errors:
        deduped = list(dict.fromkeys(errors))
        message = "；".join(deduped[:6])
        raise WorkbenchError("SOURCE_REJECTED", f"模型原始碼未通過安全／結構檢查：{message}")

    import hashlib

    return SourceInfo(
        sha256=hashlib.sha256(raw).hexdigest(),
        classes=classes,
        entry_class=resolved_entry,
        uses_nn_module=uses_nn_module,
    )


def validate_source_allows_training(source: str, *, entry_class: str | None = None) -> dict[str, Any]:
    info = validate_model_source(source, entry_class=entry_class)
    return {
        "sha256": info.sha256,
        "classes": info.classes,
        "entryClass": info.entry_class,
        "usesNnModule": info.uses_nn_module,
    }

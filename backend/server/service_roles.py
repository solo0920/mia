"""Optional training/evaluation service separation and per-service tokens.

Default role is ``all`` so existing single-process and dev workflows keep
working. Set ``MIA_BACKEND_SERVICE_ROLE=training`` or ``evaluation`` to deny
paths belonging to the other role. Optional ``MIA_TRAINING_SERVICE_TOKEN`` and
``MIA_EVALUATION_SERVICE_TOKEN`` scope Bearer credentials to their paths.
"""

from __future__ import annotations

import hmac
import os
import re
from typing import Any, Callable

ROLE_ALL = "all"
ROLE_TRAINING = "training"
ROLE_EVALUATION = "evaluation"
ROLES = (ROLE_ALL, ROLE_TRAINING, ROLE_EVALUATION)

_EVAL_SUFFIX_RE = re.compile(r"/training-jobs/[^/]+/(export|benchmark|adapt)$")
_EVAL_PATH_PREFIXES = (
    "/api/v1/pytorch/workbench/evaluations",
    "/api/v1/pytorch/workbench/comparison",
    "/api/v1/model-trust",
    "/api/v1/interpretability/workbench",
    "/api/v1/model-registry",
    "/api/v1/pytorch/workbench/automation/evaluations",
    "/api/v1/pytorch/workbench/automation/promotions",
    "/api/v1/pytorch/workbench/automation/deploy",
)
_TRAIN_PATH_PREFIXES = (
    "/api/v1/pytorch/workbench/training-jobs",
    "/api/v1/pytorch/workbench/experiments",
    "/api/v1/pytorch/workbench/automation/hpo",
    "/api/v1/pytorch/workbench/automation/triggers",
)
_SHARED_PREFIXES = (
    "/health",
    "/updates/",
    "/api/v1/service/status",
    "/api/v1/pytorch/models",
    "/api/v1/pytorch/workbench/context",
    "/api/v1/pytorch/workbench/datasets",
    "/api/v1/datasets",
    "/api/v1/pytorch/workbench/automation/context",
    "/api/v1/pytorch/workbench/automation/provenance",
    "/api/v1/pytorch/workbench/automation/quality",
)


def configured_role(env: dict[str, str] | None = None) -> str:
    source = os.environ if env is None else env
    raw = (source.get("MIA_BACKEND_SERVICE_ROLE") or source.get("MIA_SERVICE_ROLE") or "").strip().lower()
    return raw if raw in ROLES else ROLE_ALL


def service_token(role: str, env: dict[str, str] | None = None) -> str:
    source = os.environ if env is None else env
    key = {
        ROLE_TRAINING: "MIA_TRAINING_SERVICE_TOKEN",
        ROLE_EVALUATION: "MIA_EVALUATION_SERVICE_TOKEN",
    }.get(role)
    if key is None:
        return ""
    return (source.get(key) or "").strip()


def path_role(path: str) -> str:
    if any(path == prefix or path.startswith(prefix) for prefix in _SHARED_PREFIXES):
        return "shared"
    if _EVAL_SUFFIX_RE.search(path):
        return ROLE_EVALUATION
    if any(path.startswith(prefix) for prefix in _EVAL_PATH_PREFIXES):
        return ROLE_EVALUATION
    if any(path.startswith(prefix) for prefix in _TRAIN_PATH_PREFIXES):
        return ROLE_TRAINING
    return "shared"


def all_configured_tokens(env: dict[str, str] | None = None) -> list[str]:
    source = os.environ if env is None else env
    tokens: list[str] = []
    for key in ("MIA_BACKEND_API_TOKEN", "MIA_TRAINING_SERVICE_TOKEN", "MIA_EVALUATION_SERVICE_TOKEN"):
        value = (source.get(key) or "").strip()
        if value:
            tokens.append(value)
    return tokens


def service_status(env: dict[str, str] | None = None) -> dict[str, Any]:
    source = os.environ if env is None else env
    role = configured_role(source)
    return {
        "role": role,
        "availableRoles": [role],
        "trainingTokenConfigured": bool(service_token(ROLE_TRAINING, source)),
        "evaluationTokenConfigured": bool(service_token(ROLE_EVALUATION, source)),
        "globalTokenConfigured": bool((source.get("MIA_BACKEND_API_TOKEN") or "").strip()),
        "roles": {
            ROLE_TRAINING: role in (ROLE_ALL, ROLE_TRAINING),
            ROLE_EVALUATION: role in (ROLE_ALL, ROLE_EVALUATION),
        },
    }


def bearer_value(authorization: str | None) -> str | None:
    if not isinstance(authorization, str):
        return None
    scheme, _, provided = authorization.partition(" ")
    provided = provided.strip()
    if scheme.lower() != "bearer" or provided == "":
        return None
    return provided


def check_service_access(
    path: str,
    authorization: str | None,
    env: dict[str, str] | None = None,
) -> tuple[int, str, str] | None:
    """Return (status, code, message) when the request must be rejected."""
    source = os.environ if env is None else env
    role = configured_role(source)
    required = path_role(path)
    if required in (ROLE_TRAINING, ROLE_EVALUATION) and role != ROLE_ALL and role != required:
        return (403, "SERVICE_ROLE_FORBIDDEN", f"此服務角色（{role}）不可存取 {required} 路徑")
    if required in (ROLE_TRAINING, ROLE_EVALUATION):
        expected = service_token(required, source)
        if expected:
            provided = bearer_value(authorization)
            if provided is None:
                return (401, "SERVICE_TOKEN_REQUIRED", f"{required} 路徑需要 Bearer service token")
            if not hmac.compare_digest(provided.encode("utf-8"), expected.encode("utf-8")):
                return (401, "SERVICE_TOKEN_INVALID", f"{required} 路徑的 service token 無效")
    return None


def evaluate_path_role_for_tests(path: str) -> str:
    return path_role(path)

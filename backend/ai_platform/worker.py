"""Single-host Training Worker runtime: register, claim, heartbeat, train, upload.

The Worker uses only the control-plane API (or an in-process adapter for tests)
and a per-job Docker container (or a local subprocess for tests) that reads only
the materialized train/validation projection. Staged artifacts are always
created through LocalTracker + LocalArtifactStager before upload authorization
and fenced finalization.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import signal
import subprocess
import sys
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Mapping

from .canonical import canonical_hash, canonical_json, sha256_file, sha256_text
from .container import TrainingContainerSpec, build_training_docker_command, verify_docker_available
from .control_plane import ROOT, ControlPlane
from .domain import is_safe_relative_path
from .errors import PlatformError
from .tracker import LocalArtifactStager, LocalTracker

DEFAULT_IMAGE_DIGEST = "sha256:" + "0" * 64


def _now_utc() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def worker_credential_fingerprint(worker_id: str, token: str | None = None) -> str:
    secret = token if token is not None else os.environ.get("MIA_BACKEND_API_TOKEN", "")
    return sha256_text(f"{worker_id}:{secret}")


# ---------------------------------------------------------------------------
# Control plane clients
# ---------------------------------------------------------------------------


class HttpControlPlaneClient:
    """Minimal stdlib HTTP client for the /api/v1/ai Worker endpoints."""

    def __init__(self, base_url: str, token: str | None = None, *, timeout: float = 120.0) -> None:
        import urllib.request

        self.base_url = base_url.rstrip("/")
        self.token = token if token is not None else os.environ.get("MIA_BACKEND_API_TOKEN", "")
        self.timeout = float(timeout)
        self._urlopen = urllib.request.urlopen

    def _headers(self) -> dict[str, str]:
        headers: dict[str, str] = {}
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        return headers

    def _parse(self, raw: bytes, status: int) -> Any:
        try:
            payload = json.loads(raw.decode("utf-8"))
        except Exception as exc:
            raise PlatformError("WORKER_API_INVALID_RESPONSE", f"控制平面回應無法解析（HTTP {status}）") from exc
        if status >= 400:
            detail = payload.get("detail") if isinstance(payload, dict) else None
            code = payload.get("code") if isinstance(payload, dict) else None
            message = payload.get("message") if isinstance(payload, dict) else None
            if isinstance(detail, dict):
                code = code or detail.get("code")
                message = message or detail.get("message")
            raise PlatformError(str(code or f"HTTP_{status}"), str(message or f"控制平面回傳 HTTP {status}"))
        return payload

    def request(self, method: str, path: str, payload: Any | None = None, *, raw_body: bytes | None = None, content_type: str | None = None) -> Any:
        import urllib.error
        import urllib.request

        url = self.base_url + path
        headers = self._headers()
        data: bytes | None = raw_body
        if payload is not None:
            data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            headers["Content-Type"] = "application/json"
        elif content_type is not None:
            headers["Content-Type"] = content_type
        request = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with self._urlopen(request, timeout=self.timeout) as response:
                return self._parse(response.read(), int(response.status))
        except urllib.error.HTTPError as exc:
            body = exc.read() if hasattr(exc, "read") else b""
            return self._parse(body, int(exc.code))
        except (urllib.error.URLError, OSError) as exc:
            raise PlatformError("WORKER_API_UNAVAILABLE", "控制平面 API 無法連線") from exc

    def register(self, payload: Mapping[str, Any]) -> dict[str, Any]:
        return self.request("POST", "/api/v1/ai/workers/register", dict(payload))

    def claim(self, *, worker_id: str, job_id: str | None = None, lease_seconds: int | None = None) -> dict[str, Any]:
        body: dict[str, Any] = {"worker_id": worker_id}
        if job_id is not None:
            body["job_id"] = job_id
        if lease_seconds is not None:
            body["lease_seconds"] = int(lease_seconds)
        return self.request("POST", "/api/v1/ai/jobs/claim", body)

    def heartbeat(self, *, lease_id: str, worker_id: str, fencing_token: int, lease_seconds: int | None = None) -> dict[str, Any]:
        body: dict[str, Any] = {"worker_id": worker_id, "fencing_token": int(fencing_token)}
        if lease_seconds is not None:
            body["lease_seconds"] = int(lease_seconds)
        return self.request("POST", f"/api/v1/ai/leases/{lease_id}/heartbeat", body)

    def update_run(
        self,
        *,
        run_id: str,
        worker_id: str,
        lease_id: str,
        fencing_token: int,
        status: str,
        exit_reason: str | None = None,
    ) -> dict[str, Any]:
        body: dict[str, Any] = {
            "worker_id": worker_id,
            "lease_id": lease_id,
            "fencing_token": int(fencing_token),
            "status": status,
        }
        if exit_reason is not None:
            body["exit_reason"] = exit_reason
        return self.request("POST", f"/api/v1/ai/runs/{run_id}", body)

    def authorize_artifact(
        self,
        *,
        worker_id: str,
        run_id: str,
        lease_id: str,
        fencing_token: int,
        artifact_type: str,
        filename: str,
        size_bytes: int,
        source_path_class: str = "approved_run_workspace",
    ) -> dict[str, Any]:
        return self.request(
            "POST",
            "/api/v1/ai/artifacts/authorize",
            {
                "worker_id": worker_id,
                "run_id": run_id,
                "lease_id": lease_id,
                "fencing_token": int(fencing_token),
                "artifact_type": artifact_type,
                "filename": filename,
                "size_bytes": int(size_bytes),
                "source_path_class": source_path_class,
            },
        )

    def upload_artifact(
        self,
        *,
        upload_id: str,
        filename: str,
        content: bytes,
        worker_id: str,
        lease_id: str,
        fencing_token: int,
    ) -> dict[str, Any]:
        boundary = f"----mia-worker-{uuid.uuid4().hex}"
        pieces: list[bytes] = []
        for name, value in (
            ("worker_id", worker_id),
            ("lease_id", lease_id),
            ("fencing_token", str(int(fencing_token))),
        ):
            pieces.append(
                f"--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n".encode("utf-8")
            )
        pieces.append(
            (
                f"--{boundary}\r\n"
                f"Content-Disposition: form-data; name=\"file\"; filename=\"{filename}\"\r\n"
                "Content-Type: application/octet-stream\r\n\r\n"
            ).encode("utf-8")
        )
        pieces.append(content)
        pieces.append(f"\r\n--{boundary}--\r\n".encode("utf-8"))
        return self.request(
            "POST",
            f"/api/v1/ai/artifacts/{upload_id}/upload",
            raw_body=b"".join(pieces),
            content_type=f"multipart/form-data; boundary={boundary}",
        )

    def finalize_artifact(self, upload_id: str, payload: Mapping[str, Any]) -> dict[str, Any]:
        return self.request("POST", f"/api/v1/ai/artifacts/{upload_id}/finalize", dict(payload))


class LocalControlPlaneClient:
    """In-process adapter exercising the same ControlPlane operations as HTTP."""

    def __init__(self, control_plane: ControlPlane, *, token: str | None = None) -> None:
        self.cp = control_plane
        self.token = token
        self._lock = control_plane.store.lock

    def register(self, payload: Mapping[str, Any]) -> dict[str, Any]:
        with self._lock:
            record = self.cp.register_worker(
                worker_id=payload["worker_id"],
                display_name=payload["display_name"],
                device=payload["device"],
                gpu_model=payload["gpu_model"],
                cpu_cores=payload["cpu_cores"],
                ram_gb=payload["ram_gb"],
                credential_fingerprint=payload["credential_fingerprint"],
                timestamp=payload.get("timestamp"),
            )
            return {"ok": True, "worker": record}

    def claim(self, *, worker_id: str, job_id: str | None = None, lease_seconds: int | None = None) -> dict[str, Any]:
        with self._lock:
            result = self.cp.claim_job(worker_id=worker_id, job_id=job_id, lease_seconds=lease_seconds)
            manifest = result["manifest"]
            manifest_id = manifest["execution_manifest_id"]
            projection = self.cp.build_training_projection(manifest_id, actor=worker_id)
            specs = self.cp.get_snapshot_specs(manifest["dataset_snapshot_id"])
            return {
                **result,
                "projection": projection,
                "model_spec": self.cp.get_manifest_model_spec(manifest_id),
                "label_spec": specs["label_spec"],
                "preprocessing_spec": specs["preprocessing_spec"],
            }

    def heartbeat(self, *, lease_id: str, worker_id: str, fencing_token: int, lease_seconds: int | None = None) -> dict[str, Any]:
        with self._lock:
            return self.cp.heartbeat(
                worker_id=worker_id,
                lease_id=lease_id,
                fencing_token=int(fencing_token),
                lease_seconds=lease_seconds,
            )

    def update_run(
        self,
        *,
        run_id: str,
        worker_id: str,
        lease_id: str,
        fencing_token: int,
        status: str,
        exit_reason: str | None = None,
    ) -> dict[str, Any]:
        with self._lock:
            return self.cp.update_run(
                run_id=run_id,
                worker_id=worker_id,
                lease_id=lease_id,
                fencing_token=int(fencing_token),
                status=status,
                exit_reason=exit_reason,
                actor=worker_id,
            )

    def authorize_artifact(
        self,
        *,
        worker_id: str,
        run_id: str,
        lease_id: str,
        fencing_token: int,
        artifact_type: str,
        filename: str,
        size_bytes: int,
        source_path_class: str = "approved_run_workspace",
    ) -> dict[str, Any]:
        with self._lock:
            auth = self.cp.artifacts.authorize_upload(
                worker_id=worker_id,
                run_id=run_id,
                lease_id=lease_id,
                fencing_token=int(fencing_token),
                artifact_type=artifact_type,
                filename=filename,
                size_bytes=int(size_bytes),
                source_path_class=source_path_class,
                actor=worker_id,
            )
            return {"ok": True, "authorization": auth, **auth}

    def upload_artifact(
        self,
        *,
        upload_id: str,
        filename: str,
        content: bytes,
        worker_id: str,
        lease_id: str,
        fencing_token: int,
    ) -> dict[str, Any]:
        with self._lock:
            return self.cp.artifacts.receive_upload(
                upload_id,
                content,
                worker_id=worker_id,
                lease_id=lease_id,
                fencing_token=int(fencing_token),
                actor=worker_id,
            )

    def finalize_artifact(self, upload_id: str, payload: Mapping[str, Any]) -> dict[str, Any]:
        with self._lock:
            return self.cp.artifacts.finalize_upload(
                upload_id,
                job_id=payload.get("job_id"),
                run_id=payload.get("run_id"),
                worker_id=payload["worker_id"],
                lease_id=payload["lease_id"],
                fencing_token=int(payload["fencing_token"]),
                sha256=payload["sha256"],
                size_bytes=int(payload["size_bytes"]),
                actor=payload["worker_id"],
            )


# ---------------------------------------------------------------------------
# Worker
# ---------------------------------------------------------------------------


def _append_tracker_event(tracker: LocalTracker, run_id: str, event_type: str, payload: Mapping[str, Any]) -> None:
    events = tracker.get_events(run_id=run_id)
    sequence = len(events) + 1
    payload_dict = dict(payload)
    event = {
        "schema_version": 1,
        "event_id": str(uuid.uuid5(uuid.NAMESPACE_URL, f"mia-worker/{run_id}/{sequence}/{event_type}/{canonical_hash(payload_dict)}")),
        "run_id": run_id,
        "sequence_number": sequence,
        "event_type": event_type,
        "timestamp": _now_utc(),
        "payload": payload_dict,
        "payload_hash": canonical_hash(payload_dict),
    }
    tracker.append_event(event)


class TrainingWorker:
    """Single Worker polling/execution runtime."""

    def __init__(
        self,
        client: Any,
        *,
        worker_id: str,
        display_name: str = "x570 training worker",
        device: str = "cuda",
        gpu_model: str = "unknown",
        cpu_cores: int = 8,
        ram_gb: float = 32.0,
        credential_fingerprint: str | None = None,
        data_root: Path | str | None = None,
        workspace_root: Path | str | None = None,
        runtime: str = "docker",
        image_digest: str | None = None,
        template_id: str = "TPL-0001",
        poll_interval: float = 1.0,
        heartbeat_interval: float = 5.0,
        lease_seconds: int = 60,
        training_device: str = "auto",
        docker_bin: str = "docker",
        runtime_command: Callable[[dict[str, Any]], list[str]] | None = None,
        snapshot_root: Path | str | None = None,
        staging_root: Path | str | None = None,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        self.client = client
        self.worker_id = worker_id
        self.display_name = display_name
        self.device = device
        self.gpu_model = gpu_model
        self.cpu_cores = int(cpu_cores)
        self.ram_gb = float(ram_gb)
        self.credential_fingerprint = credential_fingerprint or worker_credential_fingerprint(worker_id, getattr(client, "token", None))
        self.repo_root = ROOT
        base = Path(
            data_root
            or os.environ.get("MIA_DATA_ROOT", "")
            or (self.repo_root / "var" / "mia-data")
        ).expanduser()
        self.data_root = base if base.name == "ai-platform" else base / "ai-platform"
        self.data_root_parent = base if base.name != "ai-platform" else base.parent
        self.ai_root = self.data_root
        self.workspace = Path(workspace_root).expanduser() if workspace_root else (self.ai_root / "workers")
        self.jobs_dir = self.workspace / "jobs"
        self.jobs_dir.mkdir(parents=True, exist_ok=True)
        self.runtime = runtime
        self.image_digest = image_digest or os.environ.get("MIA_WORKER_IMAGE_DIGEST", "") or DEFAULT_IMAGE_DIGEST
        self.template_id = template_id
        self.poll_interval = float(poll_interval)
        self.heartbeat_interval = float(heartbeat_interval)
        self.lease_seconds = int(lease_seconds)
        self.training_device = training_device
        self.docker_bin = docker_bin
        self.runtime_command = runtime_command
        self.snapshot_root = Path(snapshot_root).expanduser() if snapshot_root else None
        self.staging_root = Path(staging_root).expanduser() if staging_root else None
        self._sleep = sleep
        self._registered = False
        self._registered_record: dict[str, Any] | None = None
        self._stop_requested = False
        self._stop_event = threading.Event()
        self._lease_lost: PlatformError | None = None
        self._active_process: subprocess.Popen[Any] | None = None
        self._active_container_name: str | None = None
        self._process_lock = threading.Lock()
        self._lock_path: Path | None = None

    # -- registration / lifecycle -------------------------------------------
    def register(self) -> dict[str, Any]:
        self._cleanup_stale_locks()
        payload = {
            "worker_id": self.worker_id,
            "display_name": self.display_name,
            "device": self.device,
            "gpu_model": self.gpu_model,
            "cpu_cores": self.cpu_cores,
            "ram_gb": self.ram_gb,
            "credential_fingerprint": self.credential_fingerprint,
        }
        response = self.client.register(payload)
        self._registered = True
        self._registered_record = response.get("worker", response)
        return self._registered_record

    def _ensure_registered(self) -> None:
        if not self._registered:
            self.register()

    def install_signal_handlers(self) -> None:
        def _handler(signum: int, frame: Any) -> None:
            self.request_stop(signum)

        try:
            signal.signal(signal.SIGTERM, _handler)
            signal.signal(signal.SIGINT, _handler)
        except ValueError:
            # Only main thread may install handlers; tests can call request_stop directly.
            pass

    def request_stop(self, signum: int | None = None) -> None:
        self._stop_requested = True
        self._stop_event.set()
        self._terminate_active_process()
        self._release_lock()

    def _cleanup_stale_locks(self) -> None:
        for lock_file in self.workspace.glob("*.lock"):
            try:
                payload = json.loads(lock_file.read_text(encoding="utf-8"))
                pid = int(payload.get("pid", 0))
            except Exception:
                lock_file.unlink(missing_ok=True)
                continue
            alive = False
            if pid > 0:
                try:
                    os.kill(pid, 0)
                    alive = True
                except ProcessLookupError:
                    alive = False
                except PermissionError:
                    alive = True
            if alive and pid == os.getpid():
                continue
            if not alive:
                container_name = payload.get("container_name")
                if container_name:
                    try:
                        subprocess.run(
                            [self.docker_bin, "rm", "-f", str(container_name)],
                            capture_output=True,
                            text=True,
                            check=False,
                            timeout=10,
                        )
                    except Exception:
                        pass
                try:
                    lock_file.unlink(missing_ok=True)
                except OSError:
                    pass

    def _acquire_lock(self, run_id: str, container_name: str | None) -> None:
        self._lock_path = self.workspace / f"{self.worker_id}.lock"
        payload = {"pid": os.getpid(), "run_id": run_id, "container_name": container_name}
        temp = self._lock_path.with_name(f".{self._lock_path.name}.tmp")
        temp.write_text(canonical_json(payload), encoding="utf-8")
        os.replace(temp, self._lock_path)

    def _update_lock_container(self, container_name: str | None) -> None:
        if self._lock_path is not None and self._lock_path.exists():
            try:
                payload = json.loads(self._lock_path.read_text(encoding="utf-8"))
                payload["container_name"] = container_name
                self._lock_path.write_text(canonical_json(payload), encoding="utf-8")
            except Exception:
                pass

    def _release_lock(self) -> None:
        if self._lock_path is not None:
            try:
                self._lock_path.unlink(missing_ok=True)
            except OSError:
                pass
            self._lock_path = None

    def _terminate_active_process(self) -> None:
        with self._process_lock:
            proc = self._active_process
            container_name = self._active_container_name
        if proc is not None and proc.poll() is None:
            try:
                proc.terminate()
            except OSError:
                pass
            try:
                proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                try:
                    proc.kill()
                except OSError:
                    pass
        if container_name:
            try:
                subprocess.run(
                    [self.docker_bin, "rm", "-f", str(container_name)],
                    capture_output=True,
                    text=True,
                    check=False,
                    timeout=10,
                )
            except Exception:
                pass

    # -- projection workspace ------------------------------------------------
    def _prepare_projection_inputs(
        self,
        projection: Mapping[str, Any],
        snapshot_id: str,
        input_train: Path,
        input_validation: Path,
    ) -> None:
        snapshot_dir = self.snapshot_root or (self.ai_root / "snapshots" / snapshot_id / "files")
        snapshot_root = Path(snapshot_dir).resolve()
        if not snapshot_root.is_dir():
            raise PlatformError("WORKER_SNAPSHOT_NOT_MATERIALIZED", "找不到 materialized snapshot files 目錄")
        train_ids = set(projection["train_subject_ids"])
        val_ids = set(projection["validation_subject_ids"])
        for base in (input_train, input_validation):
            base.mkdir(parents=True, exist_ok=True)
        for item in projection["files"]:
            relative = item["path"]
            if not is_safe_relative_path(relative):
                raise PlatformError("TRAINING_ACCESS_DENIED", "projection 含不安全路徑")
            subject = item["subject_id"]
            if subject in train_ids:
                destination_base = input_train
            elif subject in val_ids:
                destination_base = input_validation
            else:
                raise PlatformError("TRAINING_ACCESS_DENIED", "projection 含 train/validation 以外 subject")
            source = snapshot_root / relative
            try:
                resolved = source.resolve(strict=True)
                resolved.relative_to(snapshot_root)
            except FileNotFoundError as exc:
                raise PlatformError("TRAINING_ACCESS_DENIED", "找不到 projection 來源檔案") from exc
            except ValueError as exc:
                raise PlatformError("TRAINING_ACCESS_DENIED", "projection 來源路徑越界") from exc
            if source.is_symlink() or not resolved.is_file():
                raise PlatformError("TRAINING_ACCESS_DENIED", "projection 來源必須為一般檔案")
            if resolved.stat().st_size != int(item["size_bytes"]) or sha256_file(resolved) != item["sha256"]:
                raise PlatformError("TRAINING_DATA_HASH_MISMATCH", "物化 snapshot 檔案與 projection hash 不符")
            destination = destination_base / relative
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(resolved, destination)
            os.chmod(destination, 0o644)

    # -- lease-loss aware process execution ---------------------------------
    def _resolved_training_device(self, manifest: Mapping[str, Any]) -> str:
        requested = str(self.training_device or "auto").strip().lower()
        if requested == "auto":
            req = manifest.get("worker_requirements") or {}
            if req.get("device") == "cuda":
                # Container image supports CPU fallback when GPU kernels are unavailable.
                requested = "cuda" if self.runtime == "docker" and self.device == "cuda" else "cpu"
            else:
                requested = "cpu"
        return requested

    def _build_command(
        self,
        *,
        run_id: str,
        run_dir: Path,
        output_dir: Path,
        output_run: Path,
        input_train: Path,
        input_validation: Path,
        manifest: Mapping[str, Any],
    ) -> tuple[list[str], str | None]:
        container_name: str | None = None
        if self.runtime_command is not None:
            context = {
                "run_id": run_id,
                "run_dir": run_dir,
                "output_dir": output_dir,
                "artifact_dir": output_run,
                "train_dir": input_train,
                "validation_dir": input_validation,
                "manifest": manifest,
            }
            return list(self.runtime_command(context)), None
        if self.runtime == "local":
            job_dir = output_dir / "job"
            return (
                [
                    sys.executable,
                    "-m",
                    "backend.ai_platform.training_runner",
                    "--manifest",
                    str(job_dir / "manifest.json"),
                    "--projection",
                    str(job_dir / "projection.json"),
                    "--label-spec",
                    str(job_dir / "label_spec.json"),
                    "--preprocessing-spec",
                    str(job_dir / "preprocessing_spec.json"),
                    "--model-spec",
                    str(job_dir / "model_spec.json"),
                    "--train-dir",
                    str(input_train),
                    "--validation-dir",
                    str(input_validation),
                    "--output",
                    str(output_run),
                    "--device",
                    self._resolved_training_device(manifest),
                ],
                None,
            )
        if self.runtime == "docker":
            container_name = f"mia-train-{run_id.lower()}-{uuid.uuid4().hex[:6]}"
            spec = TrainingContainerSpec(
                image_digest=self.image_digest,
                train_dir=input_train,
                validation_dir=input_validation,
                output_dir=output_dir,
                resource_limits=dict(manifest["resource_limits"]),
                timeout_seconds=int(manifest["timeout_policy"]["timeout_seconds"]),
                device=self._resolved_training_device(manifest),
                worker_requirements=dict(manifest.get("worker_requirements") or {}),
                container_name=container_name,
                environment_lock_hash=manifest["environment"].get("environment_lock_hash"),
            )
            verify_docker_available(spec, docker_bin=self.docker_bin)
            command = build_training_docker_command(spec, docker_bin=self.docker_bin)
            try:
                os.chmod(output_dir, 0o777)
                os.chmod(output_run, 0o777)
            except OSError:
                pass
            return command, container_name
        raise PlatformError("WORKER_RUNTIME_UNAVAILABLE", f"不支援的 Worker runtime：{self.runtime}")

    def _run_heartbeat_loop(self, *, lease_id: str, fencing_token: int, stop_event: threading.Event) -> None:
        while not stop_event.wait(self.heartbeat_interval):
            try:
                response = self.client.heartbeat(
                    lease_id=lease_id,
                    worker_id=self.worker_id,
                    fencing_token=int(fencing_token),
                    lease_seconds=self.lease_seconds,
                )
            except PlatformError as exc:
                self._lease_lost = exc
                stop_event.set()
                self._terminate_active_process()
                return
            except Exception as exc:  # pragma: no cover - defensive network boundary
                self._lease_lost = PlatformError("WORKER_API_UNAVAILABLE", "heartbeat 失敗")
                stop_event.set()
                self._terminate_active_process()
                return
            if not response.get("accepted", False):
                self._lease_lost = PlatformError("LEASE_INACTIVE", "heartbeat 未被控制平面接受")
                stop_event.set()
                self._terminate_active_process()
                return

    # -- execution ----------------------------------------------------------
    def run_once(self) -> dict[str, Any]:
        self._ensure_registered()
        try:
            claimed = self.client.claim(
                worker_id=self.worker_id,
                lease_seconds=self.lease_seconds,
            )
        except PlatformError as exc:
            if exc.code == "NO_QUEUED_JOB":
                return {"ok": True, "claimed": False}
            raise
        return self._execute_claimed(claimed)

    def run_forever(self, *, once: bool = False, max_polls: int | None = None) -> list[dict[str, Any]]:
        self._ensure_registered()
        results: list[dict[str, Any]] = []
        polls = 0
        while not self._stop_requested:
            if max_polls is not None and polls >= max_polls:
                break
            polls += 1
            result = self.run_once()
            results.append(result)
            if result.get("claimed"):
                if once:
                    break
            elif once:
                break
            else:
                self._sleep(self.poll_interval)
        return results

    def _execute_claimed(self, claimed: Mapping[str, Any]) -> dict[str, Any]:
        job = claimed["job"]
        run = claimed["run"]
        lease_id = claimed["lease_id"]
        fencing_token = int(claimed["fencing_token"])
        run_id = claimed["run_id"]
        job_id = claimed["job_id"]
        manifest = claimed["manifest"]
        projection = claimed["projection"]
        model_spec = claimed["model_spec"]
        label_spec = claimed["label_spec"]
        preprocessing_spec = claimed["preprocessing_spec"]
        input_train = self.jobs_dir / run_id / "input" / "train"
        input_validation = self.jobs_dir / run_id / "input" / "validation"
        run_dir = self.jobs_dir / run_id
        output_dir = run_dir / "output"
        output_run = output_dir / "run"
        job_dir = output_dir / "job"
        for path in (run_dir, input_train, input_validation, output_dir, output_run, job_dir):
            path.mkdir(parents=True, exist_ok=True)
        for name, payload in (
            ("manifest.json", manifest),
            ("projection.json", projection),
            ("label_spec.json", label_spec),
            ("preprocessing_spec.json", preprocessing_spec),
            ("model_spec.json", model_spec),
        ):
            (job_dir / name).write_text(canonical_json(payload), encoding="utf-8")
        self._prepare_projection_inputs(projection, manifest["dataset_snapshot_id"], input_train, input_validation)

        tracker = LocalTracker(data_root=str(self.data_root_parent), name=f"worker-{run_id}")
        try:
            tracker.start_run(
                run_id,
                attempt=int(run["attempt"]),
                execution_manifest_id=manifest["execution_manifest_id"],
            )
            training_cfg = model_spec.get("training") or {}
            params: dict[str, Any] = {"model_name": "EEGNet", "optimizer": "Adam"}
            if training_cfg.get("batch_size") is not None:
                params["batch_size"] = int(training_cfg["batch_size"])
            if training_cfg.get("learning_rate") is not None:
                params["learning_rate"] = float(training_cfg["learning_rate"])
            if training_cfg.get("epochs") is not None:
                params["epochs"] = int(training_cfg["epochs"])
            seed = int(training_cfg.get("seed", manifest["environment"].get("random_seed", 42)))
            params["seed"] = seed
            tracker.log_params(run_id, params)
            tracker.set_tags(
                run_id,
                {
                    "dataset_snapshot_id": manifest["dataset_snapshot_id"],
                    "execution_manifest_id": manifest["execution_manifest_id"],
                    "model_name": "EEGNet",
                    "code_bundle_hash": manifest["code_bundle_hash"],
                    "template_id": self.template_id,
                },
            )
            self.client.update_run(
                run_id=run_id,
                worker_id=self.worker_id,
                lease_id=lease_id,
                fencing_token=fencing_token,
                status="running",
            )
            stop_event = threading.Event()
            self._stop_event = stop_event
            self._lease_lost = None
            heartbeat_thread = threading.Thread(
                target=self._run_heartbeat_loop,
                kwargs={"lease_id": lease_id, "fencing_token": fencing_token, "stop_event": stop_event},
                daemon=True,
            )
            heartbeat_thread.start()
            process: subprocess.Popen[Any] | None = None
            timed_out = False
            try:
                command, container_name = self._build_command(
                    run_id=run_id,
                    run_dir=run_dir,
                    output_dir=output_dir,
                    output_run=output_run,
                    input_train=input_train,
                    input_validation=input_validation,
                    manifest=manifest,
                )
                self._active_container_name = container_name
                self._acquire_lock(run_id, container_name)
                process_log = run_dir / "process.log"
                with process_log.open("wb") as log_handle:
                    process = subprocess.Popen(
                        command,
                        cwd=str(self.repo_root),
                        stdout=log_handle,
                        stderr=subprocess.STDOUT,
                        stdin=subprocess.DEVNULL,
                    )
                    with self._process_lock:
                        self._active_process = process
                    timeout_seconds = int(manifest["timeout_policy"]["timeout_seconds"])
                    try:
                        process.wait(timeout=timeout_seconds)
                    except subprocess.TimeoutExpired:
                        timed_out = True
                        self._terminate_active_process()
                        try:
                            process.wait(timeout=5)
                        except Exception:
                            pass
            except PlatformError:
                stop_event.set()
                heartbeat_thread.join(timeout=2)
                raise
            finally:
                with self._process_lock:
                    self._active_process = None

            if self._lease_lost is not None:
                stop_event.set()
                heartbeat_thread.join(timeout=2)
                raise self._lease_lost
            if self._stop_requested:
                stop_event.set()
                heartbeat_thread.join(timeout=2)
                _append_tracker_event(tracker, run_id, "run_failed", {"error_code": "WORKER_TERMINATED"})
                try:
                    self.client.update_run(
                        run_id=run_id,
                        worker_id=self.worker_id,
                        lease_id=lease_id,
                        fencing_token=fencing_token,
                        status="aborted",
                        exit_reason="WORKER_TERMINATED",
                    )
                except PlatformError:
                    pass
                raise PlatformError("WORKER_TERMINATED", "Worker 收到終止訊號")
            if timed_out:
                stop_event.set()
                heartbeat_thread.join(timeout=2)
                _append_tracker_event(tracker, run_id, "run_failed", {"error_code": "TRAINING_TIMEOUT"})
                try:
                    self.client.update_run(
                        run_id=run_id,
                        worker_id=self.worker_id,
                        lease_id=lease_id,
                        fencing_token=fencing_token,
                        status="failed",
                        exit_reason="TRAINING_TIMEOUT",
                    )
                except PlatformError:
                    pass
                raise PlatformError("TRAINING_TIMEOUT", "training 執行超過 manifest timeout")
            if process is None or process.returncode != 0:
                stop_event.set()
                heartbeat_thread.join(timeout=2)
                _append_tracker_event(tracker, run_id, "run_failed", {"error_code": "TRAINING_FAILED"})
                try:
                    self.client.update_run(
                        run_id=run_id,
                        worker_id=self.worker_id,
                        lease_id=lease_id,
                        fencing_token=fencing_token,
                        status="failed",
                        exit_reason="TRAINING_FAILED",
                    )
                except PlatformError:
                    pass
                raise PlatformError("TRAINING_FAILED", f"training process 結束碼 {process.returncode if process else -1}")
            if not (output_run / "model_package_manifest.json").is_file():
                stop_event.set()
                heartbeat_thread.join(timeout=2)
                try:
                    self.client.update_run(
                        run_id=run_id,
                        worker_id=self.worker_id,
                        lease_id=lease_id,
                        fencing_token=fencing_token,
                        status="failed",
                        exit_reason="WORKER_OUTPUT_INVALID",
                    )
                except PlatformError:
                    pass
                raise PlatformError("WORKER_OUTPUT_INVALID", "training 未產生 model_package_manifest.json")

            metrics_payload = json.loads((output_run / "metrics.json").read_text(encoding="utf-8"))
            tracker.log_metrics(
                run_id,
                {
                    "epoch": int(metrics_payload.get("epochs", 1)),
                    "train_loss": float(metrics_payload.get("train_loss", 0.0)),
                    "validation_accuracy": float(metrics_payload.get("validation_accuracy", 0.0)),
                    "balanced_accuracy": float(metrics_payload.get("balanced_accuracy", 0.0)),
                    "macro_f1": float(metrics_payload.get("macro_f1", 0.0)),
                    "cohen_kappa": float(metrics_payload.get("cohen_kappa", 0.0)),
                },
            )

            policy = manifest["artifact_upload_policy"]
            allowed_types = set(policy["allowed_artifact_types"])
            max_size = int(policy["max_size_bytes"])
            worker_staging = self.staging_root or (self.ai_root / "staging" / "worker" / run_id)
            stager = LocalArtifactStager(
                worker_staging,
                tracker=tracker,
                max_size_bytes=max_size,
                allowed_artifact_types=allowed_types,
                workspace_root=output_run,
                approved_workspace_root=output_run,
            )
            candidates = [
                ("fold-0.pt", "checkpoint"),
                ("weights.pt", "checkpoint"),
                ("metrics.json", "metrics"),
                ("training.log", "log"),
                ("model_package_manifest.json", "model_artifact"),
                ("model_spec.json", "model_artifact"),
                ("preprocessing_state.json", "model_artifact"),
                ("model_card_stub.json", "model_artifact"),
            ]
            uploaded: list[dict[str, Any]] = []
            for relative, artifact_type in candidates:
                source = output_run / relative
                if not source.is_file() or artifact_type not in allowed_types:
                    continue
                staged = stager.stage(
                    relative,
                    artifact_type,
                    workspace_root=output_run,
                    filename=source.name,
                    run_id=run_id,
                    tracker=tracker,
                )
                content = source.read_bytes()
                auth_response = self.client.authorize_artifact(
                    worker_id=self.worker_id,
                    run_id=run_id,
                    lease_id=lease_id,
                    fencing_token=fencing_token,
                    artifact_type=artifact_type,
                    filename=source.name,
                    size_bytes=len(content),
                    source_path_class="approved_run_workspace",
                )
                auth = auth_response.get("authorization", auth_response) if isinstance(auth_response, dict) else auth_response
                upload_response = self.client.upload_artifact(
                    upload_id=auth["upload_id"],
                    filename=source.name,
                    content=content,
                    worker_id=self.worker_id,
                    lease_id=lease_id,
                    fencing_token=fencing_token,
                )
                if int(upload_response.get("size_bytes", -1)) != len(content):
                    raise PlatformError("ARTIFACT_SIZE_MISMATCH", "upload 回傳 size 不一致")
                finalize_response = self.client.finalize_artifact(
                    auth["upload_id"],
                    {
                        "schema_version": 1,
                        "upload_id": auth["upload_id"],
                        "job_id": job_id,
                        "run_id": run_id,
                        "worker_id": self.worker_id,
                        "lease_id": lease_id,
                        "fencing_token": fencing_token,
                        "sha256": hashlib_sha256(content),
                        "size_bytes": len(content),
                    },
                )
                record = finalize_response.get("artifact", finalize_response)
                _append_tracker_event(
                    tracker,
                    run_id,
                    "artifact_registered",
                    {
                        "artifact_id": str(record["artifact_id"]),
                        "artifact_type": str(record["artifact_type"]),
                    },
                )
                uploaded.append(
                    {
                        "artifact_id": record["artifact_id"],
                        "artifact_type": record["artifact_type"],
                        "filename": source.name,
                        "sha256": record["sha256"],
                        "status": record["status"],
                    }
                )
                if self._lease_lost is not None:
                    stop_event.set()
                    heartbeat_thread.join(timeout=2)
                    raise self._lease_lost
            stop_event.set()
            heartbeat_thread.join(timeout=2)
            if self._lease_lost is not None:
                raise self._lease_lost
            self.client.update_run(
                run_id=run_id,
                worker_id=self.worker_id,
                lease_id=lease_id,
                fencing_token=fencing_token,
                status="completed",
                exit_reason="COMPLETED",
            )
            tracker.end_run(run_id, "completed")
            self._release_lock()
            return {
                "ok": True,
                "claimed": True,
                "job_id": job_id,
                "run_id": run_id,
                "lease_id": lease_id,
                "fencing_token": fencing_token,
                "status": "completed",
                "artifacts": uploaded,
                "workspace": str(run_dir),
                "staging_root": str(worker_staging),
            }
        except PlatformError as exc:
            self._stop_event.set()
            _append_tracker_event_best_effort(tracker, run_id, "run_failed", {"error_code": exc.code})
            if exc.code not in {"FENCING_TOKEN_REJECTED", "LEASE_INACTIVE", "LEASE_EXPIRED", "WORKER_TERMINATED"}:
                try:
                    self.client.update_run(
                        run_id=run_id,
                        worker_id=self.worker_id,
                        lease_id=lease_id,
                        fencing_token=fencing_token,
                        status="failed",
                        exit_reason=exc.code,
                    )
                except PlatformError:
                    pass
            self._release_lock()
            raise
        finally:
            try:
                tracker.close()
            except Exception:
                pass


def hashlib_sha256(content: bytes) -> str:
    import hashlib

    return hashlib.sha256(content).hexdigest()


def _append_tracker_event_best_effort(
    tracker: LocalTracker, run_id: str, event_type: str, payload: Mapping[str, Any]
) -> None:
    try:
        _append_tracker_event(tracker, run_id, event_type, payload)
    except Exception:
        pass


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="MIA Training Worker")
    parser.add_argument("--api-url", help="控制平面 API base URL（例如 http://127.0.0.1:8787）")
    parser.add_argument("--store", help="本機模式 control-plane SQLite 路徑（測試／無 HTTP 模式）")
    parser.add_argument("--token", help="Bearer token（預設 MIA_BACKEND_API_TOKEN）")
    parser.add_argument("--worker-id", default="x570-worker")
    parser.add_argument("--display-name", default="x570 training worker")
    parser.add_argument("--device", default="cuda", choices=["cuda", "cpu", "mps"])
    parser.add_argument("--gpu-model", default="unknown")
    parser.add_argument("--cpu-cores", type=int, default=8)
    parser.add_argument("--ram-gb", type=float, default=32.0)
    parser.add_argument("--credential-fingerprint")
    parser.add_argument("--data-root", help="MIA data root（預設 MIA_DATA_ROOT）")
    parser.add_argument("--runtime", choices=["docker", "local"], default="docker")
    parser.add_argument("--image-digest", help="training image sha256 digest")
    parser.add_argument("--training-device", default=os.environ.get("MIA_TRAINING_DEVICE", "auto"))
    parser.add_argument("--docker-bin", default="docker")
    parser.add_argument("--poll-interval", type=float, default=1.0)
    parser.add_argument("--heartbeat-interval", type=float, default=5.0)
    parser.add_argument("--lease-seconds", type=int, default=60)
    parser.add_argument("--once", action="store_true", default=False)
    parser.add_argument("--max-polls", type=int)
    parser.add_argument("--template-id", default="TPL-0001")
    args = parser.parse_args(argv)
    data_root = args.data_root or os.environ.get("MIA_DATA_ROOT", "") or str(ROOT / "var" / "mia-data")
    cp: ControlPlane | None = None
    if args.api_url:
        client: Any = HttpControlPlaneClient(args.api_url, token=args.token)
    else:
        cp = ControlPlane(store_path=args.store or None, data_root=None if args.store else data_root, workspace_root=ROOT)
        client = LocalControlPlaneClient(cp, token=args.token)
    worker = TrainingWorker(
        client,
        worker_id=args.worker_id,
        display_name=args.display_name,
        device=args.device,
        gpu_model=args.gpu_model,
        cpu_cores=args.cpu_cores,
        ram_gb=args.ram_gb,
        credential_fingerprint=args.credential_fingerprint,
        data_root=data_root,
        runtime=args.runtime,
        image_digest=args.image_digest,
        template_id=args.template_id,
        poll_interval=args.poll_interval,
        heartbeat_interval=args.heartbeat_interval,
        lease_seconds=args.lease_seconds,
        training_device=args.training_device,
        docker_bin=args.docker_bin,
    )
    worker.install_signal_handlers()
    try:
        results = worker.run_forever(once=args.once, max_polls=args.max_polls)
        print(json.dumps({"ok": True, "results": results}, ensure_ascii=False, indent=2, sort_keys=True))
        return 0
    except PlatformError as exc:
        print(json.dumps(exc.to_dict(), ensure_ascii=False), file=sys.stderr)
        return 2
    finally:
        if cp is not None:
            cp.close()


if __name__ == "__main__":
    raise SystemExit(main())

__all__ = [
    "HttpControlPlaneClient",
    "LocalControlPlaneClient",
    "TrainingWorker",
    "worker_credential_fingerprint",
    "main",
]

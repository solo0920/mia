from __future__ import annotations

import io
import json
import threading
import urllib.error
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import pydicom


class FakeResponse:
    def __init__(self, status: int, body: bytes = b"") -> None:
        self.status = status
        self._body = body

    def __enter__(self) -> "FakeResponse":
        return self

    def __exit__(self, *_args: object) -> None:
        return None

    def read(self) -> bytes:
        return self._body


def _tag(value: str, vr: str) -> dict[str, Any]:
    return {"vr": vr, "Value": [value]} if value != "" else {"vr": vr}


class FakeOrthanc:
    """Small urllib-level Orthanc fake for seed / verify / script tests."""

    def __init__(self) -> None:
        self.instances: dict[str, dict[str, Any]] = {}
        self.by_sop: dict[str, list[str]] = {}
        self.counter = 0
        self.requests: list[tuple[str, str]] = []

    def add_bytes(self, data: bytes, *, allow_duplicate: bool = False) -> str:
        dataset = pydicom.dcmread(io.BytesIO(data), stop_before_pixels=True, force=False)
        sop = str(dataset.SOPInstanceUID)
        if sop in self.by_sop and not allow_duplicate:
            return self.by_sop[sop][0]
        self.counter += 1
        instance_id = f"fake-instance-{self.counter:04d}"
        self.instances[instance_id] = {
            "bytes": data,
            "sop": sop,
            "study": str(dataset.StudyInstanceUID),
            "series": str(dataset.SeriesInstanceUID),
            "sop_class": str(getattr(dataset, "SOPClassUID", "") or ""),
            "modality": str(getattr(dataset, "Modality", "") or ""),
            "series_description": str(getattr(dataset, "SeriesDescription", "") or ""),
            "study_description": str(getattr(dataset, "StudyDescription", "") or ""),
            "study_date": str(getattr(dataset, "StudyDate", "") or ""),
            "patient_id": str(getattr(dataset, "PatientID", "") or ""),
            "instance_number": str(getattr(dataset, "InstanceNumber", "") or ""),
            "series_number": str(getattr(dataset, "SeriesNumber", "") or ""),
        }
        self.by_sop.setdefault(sop, []).append(instance_id)
        return instance_id

    def post_instance_count(self) -> int:
        return sum(1 for method, path in self.requests if method == "POST" and path == "/instances")

    def statistics(self) -> dict[str, int]:
        studies = {item["study"] for item in self.instances.values()}
        series = {item["series"] for item in self.instances.values()}
        return {
            "CountStudies": len(studies),
            "CountSeries": len(series),
            "CountInstances": len(self.instances),
        }

    def _qido_studies(self, query: dict[str, list[str]]) -> list[dict[str, Any]]:
        study_uid = (query.get("StudyInstanceUID") or [""])[0]
        modality = (query.get("Modality") or [""])[0].upper()
        patient_id = (query.get("PatientID") or [""])[0]
        results: dict[str, dict[str, Any]] = {}
        for item in self.instances.values():
            if study_uid and item["study"] != study_uid:
                continue
            if modality and item["modality"].upper() != modality:
                continue
            if patient_id and item["patient_id"] != patient_id:
                continue
            if item["study"] in results:
                continue
            results[item["study"]] = {
                "0020000D": _tag(item["study"], "UI"),
                "00100020": _tag(item["patient_id"], "LO"),
                "00081030": _tag(item["study_description"], "LO"),
                "00080020": _tag(item["study_date"], "DA"),
                "00080061": _tag(item["modality"], "CS"),
            }
        return list(results.values())

    def _qido_series(self, query: dict[str, list[str]]) -> list[dict[str, Any]]:
        study_uid = (query.get("StudyInstanceUID") or [""])[0]
        series_uid = (query.get("SeriesInstanceUID") or [""])[0]
        modality = (query.get("Modality") or [""])[0].upper()
        results: dict[str, dict[str, Any]] = {}
        for item in self.instances.values():
            if study_uid and item["study"] != study_uid:
                continue
            if series_uid and item["series"] != series_uid:
                continue
            if modality and item["modality"].upper() != modality:
                continue
            if item["series"] in results:
                continue
            results[item["series"]] = {
                "0020000D": _tag(item["study"], "UI"),
                "0020000E": _tag(item["series"], "UI"),
                "00080060": _tag(item["modality"], "CS"),
                "0008103E": _tag(item["series_description"], "LO"),
                "00200011": _tag(item["series_number"], "IS"),
                "00100020": _tag(item["patient_id"], "LO"),
            }
        return list(results.values())

    def _qido_instances(self, query: dict[str, list[str]]) -> list[dict[str, Any]]:
        study_uid = (query.get("StudyInstanceUID") or [""])[0]
        series_uid = (query.get("SeriesInstanceUID") or [""])[0]
        results: list[dict[str, Any]] = []
        for item in self.instances.values():
            if study_uid and item["study"] != study_uid:
                continue
            if series_uid and item["series"] != series_uid:
                continue
            results.append(
                {
                    "0020000D": _tag(item["study"], "UI"),
                    "0020000E": _tag(item["series"], "UI"),
                    "00080018": _tag(item["sop"], "UI"),
                    "00080016": _tag(item["sop_class"], "UI"),
                    "00080060": _tag(item["modality"], "CS"),
                    "0008103E": _tag(item["series_description"], "LO"),
                    "00200013": _tag(item["instance_number"], "IS"),
                }
            )
        return results

    def handle(
        self,
        method: str,
        path: str,
        *,
        body: bytes = b"",
        authorization: str | None = None,
        query: dict[str, list[str]] | None = None,
    ) -> tuple[int, bytes]:
        query = query or {}
        self.requests.append((method, path))
        if not authorization or not authorization.startswith("Basic "):
            return 401, b'{"error":"unauthorized"}'
        if method == "POST" and path == "/tools/find":
            payload = json.loads(body.decode("utf-8"))
            q = payload.get("Query") or {}
            sop = str(q.get("SOPInstanceUID") or "")
            if not sop:
                ids = sorted(self.instances)
                return 200, json.dumps(ids).encode("utf-8")
            return 200, json.dumps(self.by_sop.get(sop, [])).encode("utf-8")
        if method == "POST" and path == "/instances":
            dataset = pydicom.dcmread(io.BytesIO(body), stop_before_pixels=True, force=False)
            sop = str(dataset.SOPInstanceUID)
            if sop in self.by_sop:
                existing_id = self.by_sop[sop][0]
                return 200, json.dumps({"ID": existing_id, "Status": "AlreadyStored"}).encode("utf-8")
            instance_id = self.add_bytes(body)
            return 200, json.dumps({"ID": instance_id, "Status": "Success"}).encode("utf-8")
        if method == "GET" and path.startswith("/instances/") and path.endswith("/file"):
            instance_id = urllib.parse.unquote(path.split("/")[2])
            instance = self.instances.get(instance_id)
            if instance is None:
                return 404, b'{"error":"not found"}'
            return 200, instance["bytes"]
        if method == "DELETE" and path.startswith("/instances/"):
            instance_id = urllib.parse.unquote(path.split("/")[2])
            instance = self.instances.pop(instance_id, None)
            if instance is None:
                return 404, b'{"error":"not found"}'
            sop = instance["sop"]
            ids = [item for item in self.by_sop.get(sop, []) if item != instance_id]
            if ids:
                self.by_sop[sop] = ids
            else:
                self.by_sop.pop(sop, None)
            return 200, b"{}"
        if method == "GET" and path == "/statistics":
            return 200, json.dumps(self.statistics()).encode("utf-8")
        if method == "GET" and path == "/system":
            return 200, json.dumps({"Name": "FakeOrthanc"}).encode("utf-8")
        if method == "GET" and path == "/dicom-web/studies":
            return 200, json.dumps(self._qido_studies(query)).encode("utf-8")
        if method == "GET" and path == "/dicom-web/series":
            return 200, json.dumps(self._qido_series(query)).encode("utf-8")
        if method == "GET" and path == "/dicom-web/instances":
            return 200, json.dumps(self._qido_instances(query)).encode("utf-8")
        return 404, b'{"error":"not found"}'

    def urlopen(self, request: Any, timeout: int = 30) -> FakeResponse:
        method = request.get_method() or "GET"
        parsed = urllib.parse.urlparse(request.full_url)
        status, body = self.handle(
            method,
            parsed.path,
            body=request.data or b"",
            authorization=request.get_header("Authorization"),
            query=urllib.parse.parse_qs(parsed.query),
        )
        if status >= 400:
            raise urllib.error.HTTPError(request.full_url, status, "error", None, None)
        return FakeResponse(status, body)


class _FakeOrthancHandler(BaseHTTPRequestHandler):
    fake: FakeOrthanc

    def log_message(self, _format: str, *_args: object) -> None:
        return None

    def _handle(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        length = int(self.headers.get("Content-Length") or "0")
        body = self.rfile.read(length) if length else b""
        status, response_body = self.fake.handle(
            self.command,
            parsed.path,
            body=body,
            authorization=self.headers.get("Authorization"),
            query=urllib.parse.parse_qs(parsed.query),
        )
        self.send_response(status)
        if parsed.path.startswith("/dicom-web/"):
            content_type = "application/dicom+json"
        else:
            content_type = "application/json"
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(response_body)))
        self.end_headers()
        try:
            self.wfile.write(response_body)
        except BrokenPipeError:
            pass

    def do_GET(self) -> None:  # noqa: N802
        self._handle()

    def do_POST(self) -> None:  # noqa: N802
        self._handle()

    def do_DELETE(self) -> None:  # noqa: N802
        self._handle()


class FakeOrthancHTTPServer:
    def __init__(self, fake: FakeOrthanc | None = None) -> None:
        self.fake = fake or FakeOrthanc()
        handler = type("BoundFakeOrthancHandler", (_FakeOrthancHandler,), {"fake": self.fake})
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        self.port = int(self.server.server_address[1])
        self.url = f"http://127.0.0.1:{self.port}"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    def start(self) -> "FakeOrthancHTTPServer":
        self.thread.start()
        return self

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=5)

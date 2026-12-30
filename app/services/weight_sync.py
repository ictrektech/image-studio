"""Send Image Studio model weights through the deployment's Scheduler channel."""

from __future__ import annotations

import asyncio
import json
import logging
import re
from contextlib import ExitStack
from pathlib import Path
from functools import lru_cache
from time import monotonic
from typing import Callable

import httpx
from fastapi import HTTPException
from pydantic import ValidationError

from app.config import settings
from app.services.models import assert_model_hub_ready, get_model_def, model_path_for, runtime_paths_for
from app.services.weight_transfers import MAX_CHUNK_BYTES, WeightFile, WeightManifest, sha256_file


Progress = Callable[[str, int, int], None]
_CHANNEL_ERRORS = {"BACKEND_CHANNEL_UNAVAILABLE", "COMPUTE_SCHEDULER_UNAVAILABLE"}
logger = logging.getLogger("image-studio.compute")


@lru_cache(maxsize=1024)
def _source_hash(path: Path, fingerprint: tuple[int, ...]) -> str:
    snapshot = next((parent for parent in path.parents if parent.parent.name == "snapshots"), None)
    if snapshot is not None:
        try:
            record = json.loads((snapshot / ".vos-weight-checksums.lock").read_text())[path.relative_to(snapshot).as_posix()]
            if record["fingerprint"] == list(fingerprint) and re.fullmatch(r"[0-9a-f]{64}", record["sha256"]):
                return record["sha256"]
        except (OSError, ValueError, KeyError, TypeError):
            pass
    digest = sha256_file(path)
    if _file_revision(path) != fingerprint:
        raise OSError("Model weight changed during primary verification")
    return digest


def _file_revision(path: Path) -> tuple[int, ...]:
    stat = path.stat()
    mtime, mtime_ns = divmod(stat.st_mtime_ns, 1_000_000_000)
    ctime, ctime_ns = divmod(stat.st_ctime_ns, 1_000_000_000)
    return stat.st_dev, stat.st_ino, stat.st_size, mtime, mtime_ns, ctime, ctime_ns


def bundle_revision(key: str, variant: str) -> str:
    paths = [model_path_for(key, variant), *runtime_paths_for(key, variant).values()]
    return repr([(str(path.resolve(strict=True)), _file_revision(path)) for path in paths])


def describe_bundle(
    key: str, variant: str, progress: Progress | None = None, *,
    modelhub_root: Path | None = None, read_only_scope: Path | None = None,
) -> tuple[WeightManifest, dict[str, Path], dict[str, str]]:
    root = modelhub_root or settings.modelhub_root
    resolved_scope = (read_only_scope or root).resolve(strict=True)
    paths = {
        "model": model_path_for(key, variant, modelhub_root=modelhub_root),
        **runtime_paths_for(key, variant, modelhub_root=modelhub_root),
    }
    files = []
    sources = {}
    shared_paths = {}
    sizes = {}
    for file_id, path in paths.items():
        resolved = path.resolve(strict=True)
        if not resolved.is_relative_to(resolved_scope) or not resolved.is_file():
            raise ValueError("Model weight is outside the shared storage")
        sizes[file_id] = resolved.stat().st_size
        sources[file_id] = resolved
        location = path.parent.resolve(strict=True) / path.name if read_only_scope else path
        shared_paths[file_id] = location.relative_to(root.resolve() if read_only_scope else root).as_posix()
    checked = 0
    total = sum(sizes.values())
    for file_id, path in paths.items():
        def update(size: int) -> None:
            if progress:
                progress("source_check", checked + size, total)

        files.append(WeightFile(
            file_id=file_id, path=path.name, size_bytes=sizes[file_id],
            sha256=_source_hash(sources[file_id], _file_revision(sources[file_id])),
        ))
        update(sizes[file_id])
        checked += sizes[file_id]
    model_id = f"{key}@{variant}" if variant else key
    return WeightManifest(model_id=model_id, files=files), sources, shared_paths


def deployment_client() -> httpx.AsyncClient:
    if not settings.scheduler_url or not settings.scheduler_token:
        raise HTTPException(503, "COMPUTE_SCHEDULER_UNAVAILABLE")
    return httpx.AsyncClient(
        base_url=settings.scheduler_url.rstrip("/") + "/",
        headers={"Authorization": "Bearer " + settings.scheduler_token},
        follow_redirects=False,
        timeout=httpx.Timeout(30, connect=5),
    )


async def deployment_request(client: httpx.AsyncClient, method: str, path: str, **kwargs) -> dict:
    try:
        response = await client.request(method, path, **kwargs)
        envelope = response.json()
    except (httpx.HTTPError, ValueError):
        raise HTTPException(503, "COMPUTE_SCHEDULER_UNAVAILABLE") from None
    if not isinstance(envelope, dict):
        raise HTTPException(503, "COMPUTE_SCHEDULER_INVALID_RESPONSE")
    if response.is_error:
        code = envelope.get("code")
        detail = code if isinstance(code, str) and re.fullmatch(r"[A-Z][A-Z0-9_]{1,95}", code) else "COMPUTE_SCHEDULER_REJECTED"
        logger.warning("compute scheduler rejected %s %s: %s %s", method, path, response.status_code, detail)
        raise HTTPException(response.status_code, detail)
    data = envelope.get("data")
    if envelope.get("code") != "OK" or not isinstance(data, dict):
        raise HTTPException(503, "COMPUTE_SCHEDULER_INVALID_RESPONSE")
    return data


async def _begin(client: httpx.AsyncClient, path: str, manifest: WeightManifest) -> tuple[str, dict]:
    response = await deployment_request(
        client, "POST", f"{path}/transfers", json=manifest.model_dump(exclude_defaults=True),
    )
    transfer_id = response.get("transfer_id")
    if not isinstance(transfer_id, str) or not re.fullmatch(r"[0-9a-f]{64}", transfer_id):
        raise HTTPException(503, "WEIGHT_SYNC_INVALID_RESPONSE")
    return transfer_id, response


async def _complete(
    client: httpx.AsyncClient, path: str, transfer_id: str, manifest: WeightManifest,
    supports_progress: bool, progress: Progress | None,
) -> None:
    transfer = f"{path}/transfers/{transfer_id}"
    total = sum(item.size_bytes for item in manifest.files)
    if progress:
        progress("target_check", 0, total)
    if supports_progress:
        verified = await _follow_verification(client, transfer, total, progress)
    else:
        verified = await deployment_request(client, "POST", f"{transfer}/complete", timeout=300)
    if verified.get("verified") is not True or verified.get("model_id") != manifest.model_id:
        raise HTTPException(503, "WEIGHT_SYNC_NOT_VERIFIED")
    if progress:
        progress("registering", total, total)


async def _follow_verification(client: httpx.AsyncClient, transfer: str, total: int, progress: Progress | None) -> dict:
    completion = asyncio.create_task(deployment_request(client, "POST", f"{transfer}/complete", timeout=300))
    last_change = monotonic()
    last_size = 0
    pending_error = None
    try:
        while True:
            if completion.done() and pending_error is None:
                try:
                    return completion.result()
                except HTTPException as exc:
                    if exc.detail not in _CHANNEL_ERRORS:
                        raise
                    pending_error = exc
            try:
                status = await deployment_request(client, "GET", transfer, timeout=10)
            except HTTPException as exc:
                if exc.detail not in _CHANNEL_ERRORS:
                    raise
                if pending_error and monotonic() - last_change >= 60:
                    raise pending_error
                await asyncio.sleep(2)
                continue
            check = status.get("verification", {})
            size = check.get("bytes")
            if type(size) is not int or not 0 <= size <= total:
                raise HTTPException(503, "WEIGHT_SYNC_INVALID_RESPONSE")
            if status.get("verified") is True:
                return status
            if pending_error and check.get("state") == "failed":
                if check.get("error") == "WEIGHT_SHARED_UNAVAILABLE":
                    raise HTTPException(409, "BACKEND_SHARED_MODEL_HUB_UNAVAILABLE")
                raise HTTPException(409, "WEIGHT_SYNC_NOT_VERIFIED")
            if size > last_size:
                last_change, last_size = monotonic(), size
                if progress:
                    progress("target_check", size, total)
            if pending_error and (check.get("state") != "verifying" or monotonic() - last_change >= 60):
                raise pending_error
            if completion.done():
                await asyncio.sleep(2)
            else:
                await asyncio.wait({completion}, timeout=2)
    finally:
        if not completion.done():
            completion.cancel()
        await asyncio.gather(completion, return_exceptions=True)


class TargetNotReady(HTTPException):
    def __init__(self, transfer_id: str, weight_source: str):
        super().__init__(409, "BACKEND_EXECUTOR_TARGET_NOT_READY")
        self.transfer_id = transfer_id
        self.weight_source = weight_source


async def _register(client: httpx.AsyncClient, path: str, transfer_id: str, model_id: str, weight_source: str) -> dict:
    registration = await deployment_request(
        client, "POST", f"{path}/models", json={"model_id": model_id, "transfer_id": transfer_id},
    )
    return {**registration, "transfer_id": transfer_id, "weight_source": weight_source}


async def _register_or_pending(
    client: httpx.AsyncClient, path: str, transfer_id: str, model_id: str, weight_source: str,
) -> dict:
    try:
        return await _register(client, path, transfer_id, model_id, weight_source)
    except HTTPException as exc:
        if exc.detail == "BACKEND_EXECUTOR_TARGET_NOT_READY":
            raise TargetNotReady(transfer_id, weight_source) from None
        raise


async def register_prepared(deployment_id: str, model_id: str, transfer_id: str, weight_source: str) -> dict:
    if not re.fullmatch(r"[0-9a-f]{32}", deployment_id):
        raise HTTPException(422, "INVALID_BACKEND_DEPLOYMENT_ID")
    if not re.fullmatch(r"[0-9a-f]{64}", transfer_id) or weight_source not in {"copy", "shared", "local"}:
        raise HTTPException(422, "INVALID_WEIGHT_TRANSFER")
    async with deployment_client() as client:
        return await _register_or_pending(
            client, f"backend-deployments/{deployment_id}", transfer_id, model_id, weight_source,
        )


def target_sources_ready(sources: list[dict], ready: dict[str, dict]) -> bool:
    return bool(sources) and all(
        (model := ready.get(f"{spec['source']}://{spec['model_id']}")) is not None
        and (not spec.get("files") or set(spec["files"]).issubset(model.get("files") or []))
        for spec in sources
    )


async def target_models(client: httpx.AsyncClient, path: str) -> dict[str, dict]:
    data = await deployment_request(client, "GET", f"{path}/model-hub/models")
    return {row["model_id"]: row for row in data["items"]}


async def _download_on_target(
    client: httpx.AsyncClient, path: str, sources: list[dict], progress: Progress | None,
) -> None:
    ready = await target_models(client, path)
    downloads = f"{path}/model-hub/downloads"
    for spec in sources:
        if target_sources_ready([spec], ready):
            continue
        model_id = f"{spec['source']}://{spec['model_id']}"
        tasks = await deployment_request(client, "GET", downloads)
        current = next((row for row in tasks["items"] if row["model_id"] == model_id
                        and row["phase"] not in {"READY", "FAILED"}), None)
        if current is None:
            current = await deployment_request(client, "POST", downloads, json={
                key: spec[key] for key in ("source", "model_id", "files") if spec.get(key)
            })
        deadline = monotonic() + 6 * 60 * 60
        while monotonic() < deadline:
            tasks = await deployment_request(client, "GET", downloads)
            row = next((row for row in tasks["items"] if row["task_id"] == current["task_id"]), {})
            if row.get("phase") == "FAILED":
                raise HTTPException(409, "COMPUTE_TARGET_MODEL_DOWNLOAD_FAILED")
            if progress:
                progress("downloading", row.get("bytes_received") or 0, row.get("bytes_total") or 0)
            ready = await target_models(client, path)
            if target_sources_ready([spec], ready):
                break
            if row.get("phase") == "READY":
                raise HTTPException(409, "COMPUTE_TARGET_MODEL_FILES_MISSING")
            await asyncio.sleep(3)
        else:
            raise HTTPException(504, "COMPUTE_TARGET_MODEL_DOWNLOAD_PENDING")


async def sync_weights(
    deployment_id: str,
    model_key: str,
    model_variant: str = "",
    progress: Progress | None = None,
    *,
    allow_target_download: bool = True,
) -> dict:
    if not re.fullmatch(r"[0-9a-f]{32}", deployment_id):
        raise HTTPException(422, "INVALID_BACKEND_DEPLOYMENT_ID")
    model_variant = model_variant.strip()
    path = f"backend-deployments/{deployment_id}"
    async with deployment_client() as client:
        model_hub = await deployment_request(client, "GET", f"{path}/model-hub")
        if model_hub.get("state") not in {"ready", "unavailable"}:
            raise HTTPException(503, "WEIGHT_SYNC_INVALID_RESPONSE")
        transport = model_hub.get("weight_transport")
        configured = model_hub.get("configured_transport")
        if configured in {"local", "nfs"} and (model_hub["state"] != "ready" or transport != configured):
            raise HTTPException(409, "BACKEND_SHARED_MODEL_HUB_UNAVAILABLE")
        local = transport == "local"
        if model_hub["state"] == "ready" and (local or (configured is None and transport == "nfs")):
            model_id = f"{model_key}@{model_variant}" if model_variant else model_key
            try:
                observed = await deployment_request(client, "GET", f"{path}/model-hub/models/{model_id}/manifest", timeout=300)
            except HTTPException as exc:
                if not local or not allow_target_download or exc.detail != "BACKEND_SHARED_MODEL_HUB_UNAVAILABLE":
                    raise
                await _download_on_target(client, path, get_model_def(model_key, model_variant)["sources"], progress)
                observed = await deployment_request(client, "GET", f"{path}/model-hub/models/{model_id}/manifest", timeout=300)
            try:
                shared = WeightManifest.model_validate(observed)
            except ValidationError:
                raise HTTPException(503, "WEIGHT_SYNC_INVALID_RESPONSE") from None
            if shared.model_id != model_id or shared.source != "shared":
                raise HTTPException(503, "WEIGHT_SYNC_INVALID_RESPONSE")
            return await _prepare_shared(client, path, shared, progress, "local" if local else "shared")

        try:
            await assert_model_hub_ready(model_key, model_variant)
            loop = asyncio.get_running_loop()

            def source_progress(phase: str, received: int, total: int) -> None:
                if progress:
                    loop.call_soon_threadsafe(progress, phase, received, total)

            manifest, sources, shared_paths = await asyncio.to_thread(describe_bundle, model_key, model_variant, source_progress)
        except (OSError, KeyError, ValueError):
            raise HTTPException(409, "WEIGHT_SOURCE_NOT_READY") from None
        if model_hub["state"] == "ready" and transport in {None, "nfs"}:
            shared = manifest.model_copy(update={
                "source": "shared",
                "files": [file.model_copy(update={"shared_path": shared_paths[file.file_id]}) for file in manifest.files],
            })
            try:
                return await _prepare_shared(client, path, shared, progress)
            except HTTPException as exc:
                if configured is not None or exc.detail != "BACKEND_SHARED_MODEL_HUB_UNAVAILABLE":
                    raise

        total = sum(file.size_bytes for file in manifest.files)
        with ExitStack() as stack:
            return await _copy_weights(client, stack, path, manifest, sources, total, progress)


async def _prepare_shared(
    client: httpx.AsyncClient, path: str, shared: WeightManifest, progress: Progress | None,
    weight_source: str = "shared",
) -> dict:
    transfer_id, receipt = await _begin(client, path, shared)
    await _complete(client, path, transfer_id, shared, "verification" in receipt, progress)
    return await _register_or_pending(client, path, transfer_id, shared.model_id, weight_source)


async def _copy_weights(
    client: httpx.AsyncClient,
    stack: ExitStack,
    path: str,
    manifest: WeightManifest,
    sources: dict[str, Path],
    total: int,
    progress: Progress | None,
) -> dict:
    try:
        streams = {file_id: stack.enter_context(source.open("rb")) for file_id, source in sources.items()}
    except OSError:
        raise HTTPException(409, "WEIGHT_SOURCE_NOT_READY") from None
    transfer_id, transfer = await _begin(client, path, manifest)
    transfer_path = f"{path}/transfers/{transfer_id}"
    records = transfer.get("files")
    if not isinstance(records, list) or not all(isinstance(row, dict) for row in records):
        raise HTTPException(503, "WEIGHT_SYNC_INVALID_RESPONSE")
    offsets = {row["file_id"]: row.get("received_bytes") for row in records if isinstance(row.get("file_id"), str)}
    for file in manifest.files:
        offset = offsets.get(file.file_id)
        if type(offset) is not int or not 0 <= offset <= file.size_bytes:
            raise HTTPException(503, "WEIGHT_SYNC_INVALID_RESPONSE")
    received = sum(offsets[file.file_id] for file in manifest.files)
    if progress:
        progress("copying", received, total)
    for file in manifest.files:
        offset = offsets[file.file_id]
        stream = streams[file.file_id]
        stream.seek(offset)
        while offset < file.size_bytes:
            chunk = await asyncio.to_thread(stream.read, min(MAX_CHUNK_BYTES, file.size_bytes - offset))
            if not chunk:
                raise HTTPException(409, "WEIGHT_SOURCE_CHANGED")
            receipt = await deployment_request(
                client, "PUT", f"{transfer_path}/files/{file.file_id}",
                params={"offset": offset}, content=chunk,
                headers={"Content-Type": "application/octet-stream"},
            )
            next_offset = receipt.get("received_bytes")
            if type(next_offset) is not int or not offset + len(chunk) <= next_offset <= file.size_bytes:
                raise HTTPException(503, "WEIGHT_SYNC_INVALID_RESPONSE")
            received += next_offset - offset
            offset = next_offset
            stream.seek(offset)
            if progress:
                progress("copying", received, total)
    await _complete(client, path, transfer_id, manifest, "verification" in transfer, progress)
    return await _register_or_pending(client, path, transfer_id, manifest.model_id, "copy")

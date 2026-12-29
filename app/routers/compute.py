"""Administrator controls for Image Studio compute deployments."""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
from hashlib import sha256
from pathlib import Path
from time import monotonic
from typing import Annotated, Literal
from urllib.parse import quote
from uuid import uuid4

import httpx
from fastapi import APIRouter, Depends, Header, HTTPException
from fastapi import Path as RoutePath
from pydantic import BaseModel, ConfigDict, Field

from app.config import settings
from app.services.scheduler import APPLICATION_PARAMETER_POLICY, RUNTIME_PARAMETER_FIELDS, _atomic, direct_remote_policy, valid_parameter_policy
from app.services.models import get_model_def, list_model_defs
from app.services.weight_sync import (
    bundle_revision, deployment_client, deployment_request, register_prepared, sync_weights, target_models,
    target_sources_ready,
)
from app.services.weight_transfers import MODEL_ID_PATTERN
from app.worker import WORKER_MODE, WORKER_PROFILES

APP_ID = "com.ictrek.image-studio"
_DEPLOYMENT_ID = r"^[0-9a-f]{32}$"
_pending: dict[tuple[str, str], asyncio.Task] = {}
_changing: set[str] = set()
_reconciler: asyncio.Task | None = None
_retry_after: dict[tuple[str, str], float] = {}
_upgrade_tasks: dict[str, asyncio.Task] = {}
_upgrading_targets: set[tuple[str, str]] = set()
_version_cache: dict[str, tuple[float, str | None]] = {}
_UPGRADE_DELETE_TIMEOUT = 600.0
_UPGRADE_POLL_INTERVAL = 5.0
_UPGRADE_RETRY_INTERVAL = 3.0
_UPGRADE_MAX_RETRIES = 5
_AUTO_ENQUEUE_PER_ROUND = 2
logger = logging.getLogger(__name__)
DeploymentState = Literal["pending", "running", "failed", "stopping", "deleting", "stopped", "removed", "cleanup_failed"]


async def require_compute_admin(authorization: str = Header(default="")) -> None:
    pieces = authorization.split()
    if len(pieces) != 2 or pieces[0].lower() != "bearer":
        raise HTTPException(401, "COMPUTE_VOS_LOGIN_REQUIRED")
    try:
        async with httpx.AsyncClient(timeout=5, follow_redirects=False) as client:
            response = await client.get(settings.vos_userinfo_url, headers={"Authorization": authorization})
            payload = response.json()
    except (ValueError, httpx.HTTPError):
        raise HTTPException(503, "COMPUTE_VOS_AUTH_UNAVAILABLE") from None
    if not response.is_success or not isinstance(payload, dict) or payload.get("code") in (10001, 10099):
        raise HTTPException(401, "COMPUTE_VOS_LOGIN_REQUIRED")
    identity = payload.get("data", payload)
    if (
        payload.get("code", 0) != 0
        or not isinstance(identity, dict)
        or identity.get("role_code") != "system_admin"
        or identity.get("enable") not in (1, True)
        or identity.get("delete") in (1, True)
        or not any(isinstance(identity.get(field), str) and identity[field] for field in ("id", "sub"))
    ):
        raise HTTPException(403, "COMPUTE_ADMIN_REQUIRED")


router = APIRouter(prefix="/api/v1/compute", dependencies=[Depends(require_compute_admin)])
placement_router = APIRouter(prefix="/api/v1/compute")


class DeployRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: Literal["ssh", "cluster"]
    node_id: str = Field(pattern=r"^[A-Za-z0-9_.-]{1,96}$")
    request_key: str = Field(pattern=r"^[A-Za-z0-9_.-]{1,96}$")


class PrepareModelRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    model_key: str = Field(pattern=r"^[a-z0-9_.-]{1,96}$")
    model_variant: str = Field(default="", pattern=r"^[a-z0-9_.-]{0,96}$")


class ComputeTarget(BaseModel):
    kind: Literal["ssh", "cluster"]
    node_id: str
    name: str
    profile: str
    runtime_profile: str
    image: str
    app_version: str = ""
    app_model_hub_local: bool = False
    app_model_hub_nfs: bool = Field(
        default=False,
        description="The SSH target is configured to prefer primary Model Hub NFS. 实际挂载可用性由目标后端校验。",
    )


class DeployReceipt(BaseModel):
    id: str
    state: DeploymentState


class ComputeAgent(BaseModel):
    node_id: str
    state: str
    last_error: str | None = None
    source: Literal["auto", "manual"] | None = None


class ComputeDeployment(DeployReceipt):
    target_kind: Literal["ssh", "cluster"]
    target_id: str
    node_name: str | None = Field(default=None, description="Deployment target display name when available. 可发现时返回部署节点显示名称。")
    profile: str
    image: str
    app_version: str | None = None
    last_error: str | None
    compute_agent: ComputeAgent | None = None


class Preparation(BaseModel):
    deployment_id: str
    model_id: str
    state: Literal["transferring", "waiting_agent", "interrupted", "registered", "failed"]
    phase: Literal["source_check", "copying", "downloading", "target_check", "registering"] | None = Field(
        default=None, description="Current preparation step. Progress bytes are relative to this step. 当前准备阶段，字节进度按阶段计算。",
    )
    received_bytes: int
    total_bytes: int
    executor_id: str | None
    node_id: str | None
    error: str | None
    weight_source: Literal["copy", "shared", "local"] | None = None


class ComputeUpgrade(BaseModel):
    deployment_id: str
    target_kind: Literal["ssh", "cluster"]
    target_id: str
    state: Literal["running", "succeeded", "failed"]
    phase: Literal["deleting", "creating"] | None = None
    new_deployment_id: str | None = None
    error: str | None = None


class ComputeOverview(BaseModel):
    targets: list[ComputeTarget]
    deployments: list[ComputeDeployment]
    preparations: list[Preparation]
    upgrades: list[ComputeUpgrade] = Field(default_factory=list)


class DeleteModelReceipt(BaseModel):
    deleted_transfers: int = Field(ge=0)


class ModelPlacement(BaseModel):
    deployment_id: str
    model_id: str
    node_id: str = Field(description="The V-Scheduler node assigned to this deployment. 部署绑定的 V-Scheduler 节点 ID。")
    node_name: str | None = Field(default=None, description="Display name of the deployment target, when discoverable. 可发现时返回部署节点显示名称。")
    executor_id: str = Field(description="The registered V-Scheduler executor. 已注册的 V-Scheduler 执行器 ID。")
    profile: str
    runtime_parameters: dict[str, str | int | float | bool]
    has_reference: bool | None


def _catalog() -> dict:
    try:
        catalog = json.loads(os.environ.get("IMAGE_STUDIO_BACKEND_IMAGES", "{}"))
        if not isinstance(catalog, dict) or any(
            not isinstance(entry, dict)
            or not isinstance(entry.get("profile"), str)
            or entry["profile"] not in WORKER_PROFILES
            or not isinstance(entry.get("image"), str)
            for entry in catalog.values()
        ):
            raise ValueError()
        return catalog
    except ValueError:
        raise HTTPException(503, "COMPUTE_IMAGE_CATALOG_INVALID") from None


def _node_name(node: dict) -> str | None:
    return next((value for key in ("name", "hostname") if isinstance(value := node.get(key), str)
                 and value.strip() and value != node["id"]), None)


def _node_names(inventory: dict) -> dict[tuple[str, str], str | None]:
    return {(kind, node["id"]): _node_name(node) for kind, field in (("ssh", "items"), ("cluster", "cluster_nodes"))
            for node in inventory.get(field, [])}


async def _targets(client: httpx.AsyncClient, inventory: dict | None = None) -> list[dict]:
    catalog = _catalog()
    if not catalog:
        return []
    if inventory is None:
        inventory = await deployment_request(client, "GET", "managed-nodes")
    grant = await deployment_request(client, "GET", f"backend-deployment-access/{APP_ID}")
    authorized = {(row["kind"], row["id"], row["profile"]) for row in grant["targets"]}
    targets = []
    for kind, rows in (("ssh", inventory["items"]), ("cluster", inventory.get("cluster_nodes", []))):
        for node in rows:
            profile = node.get("profile")
            image_profile = "jetson-thor" if profile == "dgx-spark" and profile not in catalog else profile
            entry = catalog.get(image_profile)
            if not entry or (kind, node["id"], profile) not in authorized:
                continue
            declared_images = grant.get("images") if isinstance(grant.get("images"), dict) else {}
            declared_image = declared_images.get(profile)
            image = declared_image if isinstance(declared_image, str) and declared_image else entry["image"]
            if image.rsplit(":", 1)[0] not in grant["repositories"]:
                continue
            targets.append({
                "kind": kind, "node_id": node["id"], "name": _node_name(node) or profile,
                "profile": profile, "runtime_profile": entry["profile"], "image": image,
                "app_version": settings.app_version,
                "app_model_hub_local": kind == "ssh" and node.get("app_model_hub_local") is True,
                "app_model_hub_nfs": kind == "ssh" and node.get("app_model_hub_nfs") is True,
            })
    return targets


def _preparations() -> Path:
    return settings.data_dir / "compute" / "preparations"


def _preparation_path(deployment_id: str, model_id: str) -> Path:
    key = sha256(json.dumps([deployment_id, model_id]).encode()).hexdigest()
    return _preparations() / f"{key}.json"


def _upgrades_dir() -> Path:
    return settings.data_dir / "compute" / "upgrades"


def _upgrade_path(deployment_id: str) -> Path:
    return _upgrades_dir() / f"{deployment_id}.json"


def registered_compute_model(deployment_id: str, model_id: str) -> dict:
    path = _preparation_path(deployment_id, model_id).with_suffix(".registered")
    try:
        record = json.loads(path.read_text())
    except (OSError, ValueError):
        raise HTTPException(409, "COMPUTE_MODEL_NOT_REGISTERED") from None
    if record.get("state") != "registered":
        raise HTTPException(409, "COMPUTE_MODEL_NOT_REGISTERED")
    return record


async def _ready_models(client: httpx.AsyncClient, deployment_id: str) -> dict[str, str]:
    try:
        data = await deployment_request(client, "GET", f"backend-deployments/{deployment_id}/models")
    except HTTPException as exc:
        if exc.status_code in (404, 409, 503):
            return {}
        raise
    return {row["model_id"]: row["executor_id"] for row in data["items"]}


def _node_key(value: object) -> str:
    return str(value or "").removeprefix("compute-")


def _valid_calibration(limits: object, parameters: object) -> bool:
    return (limits is None or isinstance(limits, dict)) and isinstance(parameters, dict) and bool(parameters)


def _reconcile_registrations(ready: dict[str, dict[str, str]], running_rows: list[dict]) -> None:
    """Align local registration receipts with bindings already active in the controller.

    The controller derives executor_id from the current deployment configuration. A stored
    binding made with an older configuration cannot be re-registered (BACKEND_MODEL_BINDING_CONFLICT),
    so trust the controller's active executor_id and rebuild the local receipt from available metadata.
    """
    profiles = {row["id"]: row.get("config", {}).get("profile") or "" for row in running_rows}
    targets = {row["id"]: row.get("target_id") or "" for row in running_rows}
    calibrated = []
    for file in _preparations().glob("*.registered"):
        try:
            row = json.loads(file.read_text())
        except (OSError, ValueError):
            continue
        if _valid_calibration(row.get("model_limits"), row.get("model_parameters")):
            calibrated.append(row)
    for deployment_id, models in ready.items():
        for model_id, executor_id in models.items():
            key = (deployment_id, model_id)
            if key in _pending:
                continue
            path = _preparation_path(deployment_id, model_id)
            registered_path = path.with_suffix(".registered")
            if registered_path.with_suffix(".disabled").exists():
                continue
            try:
                registered = json.loads(registered_path.read_text()) if registered_path.exists() else {}
                current = json.loads(path.read_text()) if path.exists() else {}
            except (OSError, ValueError):
                registered, current = {}, {}
            base = registered or current or {}
            limits, parameters = base.get("model_limits") or {}, base.get("model_parameters")
            if not _valid_calibration(limits, parameters):
                node_id = base.get("node_id") or targets.get(deployment_id) or ""
                runtime_profile = base.get("runtime_profile") or profiles.get(deployment_id) or ""
                limits, parameters = {}, {"policy": "direct"}
                for row in calibrated:
                    if (row.get("model_id") == model_id
                            and _node_key(row.get("node_id")) == _node_key(node_id)
                            and row.get("runtime_profile") == runtime_profile):
                        limits, parameters = row.get("model_limits") or {}, row["model_parameters"]
                        break
            if (registered.get("executor_id") == executor_id
                    and registered.get("state") == "registered"
                    and _valid_calibration(registered.get("model_limits"), registered.get("model_parameters"))):
                if current.get("state") in ("failed", "interrupted"):
                    current.update(state="registered", phase=None, error=None, executor_id=executor_id,
                                   model_limits=limits, model_parameters=parameters)
                    _atomic(path, current)
                continue
            model_key, _, variant = model_id.partition("@")
            try:
                source_revision = base.get("source_revision") or bundle_revision(model_key, variant)
            except (OSError, KeyError, ValueError):
                source_revision = base.get("source_revision") or ""
            record = {
                "deployment_id": deployment_id, "model_id": model_id,
                "state": "registered", "phase": None, "error": None,
                "executor_id": executor_id,
                "node_id": base.get("node_id") or targets.get(deployment_id) or "",
                "runtime_profile": base.get("runtime_profile") or profiles.get(deployment_id) or "",
                "source_revision": source_revision,
                "weight_source": base.get("weight_source"),
                "model_limits": limits,
                "model_parameters": parameters,
                "received_bytes": base.get("received_bytes", 0),
                "total_bytes": base.get("total_bytes", 0),
                "transfer_id": base.get("transfer_id"),
            }
            _atomic(path, record)
            _atomic(registered_path, record)


@placement_router.get("/placements", response_model=list[ModelPlacement])
async def compute_placements(authorization: str = Header(default="")):
    from app.services.session import verify_vos_identity

    parts = authorization.split()
    if len(parts) != 2 or parts[0].lower() != "bearer" or not await verify_vos_identity(parts[1]):
        raise HTTPException(401, "COMPUTE_VOS_LOGIN_REQUIRED")
    if not _catalog():
        return []
    async with deployment_client() as client:
        data = await deployment_request(client, "GET", "backend-deployments")
        try:
            inventory = await deployment_request(client, "GET", "managed-nodes")
        except HTTPException:
            inventory = {}
        running = {row["id"]: row for row in data["items"] if row["app_id"] == APP_ID and row["state"] == "running"
                   and row.get("endpoint") and not row.get("weight_reconfiguring") and not row.get("last_error")}
        ready = dict(zip(running, await asyncio.gather(*(_ready_models(client, key) for key in running))))
    _reconcile_registrations(ready, list(running.values()))
    registrations = [json.loads(file.read_text()) for file in _preparations().glob("*.registered")]
    if not registrations:
        return []
    candidate_ids = set(running)
    names = _node_names(inventory)
    return [
        {
            "deployment_id": row["deployment_id"], "model_id": row["model_id"], "profile": row["runtime_profile"],
            "node_id": row["node_id"], "executor_id": row["executor_id"],
            "node_name": names.get((running[row["deployment_id"]].get("target_kind"), running[row["deployment_id"]].get("target_id"))),
            "runtime_parameters": {key: value for key, value in row["model_parameters"].items()
                                   if key in RUNTIME_PARAMETER_FIELDS},
            "has_reference": None if direct_remote_policy(row.get("model_limits"), row["model_parameters"])
            else (None if row.get("model_limits", {}).get("reference_allowed") is True else False)
            if row["model_parameters"] == APPLICATION_PARAMETER_POLICY
            else row["model_parameters"].get("has_reference") is True,
        }
        for row in registrations if ready.get(row["deployment_id"], {}).get(row["model_id"]) == row["executor_id"]
    ]


async def _worker_app_version(endpoint: str) -> str | None:
    cached = _version_cache.get(endpoint)
    if cached and cached[0] > monotonic():
        return cached[1]
    version = None
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(2.0, connect=1.0)) as client:
            response = await client.get(endpoint.rstrip("/") + "/health")
        if response.is_success:
            value = response.json().get("version")
            if isinstance(value, str) and value and value != "0.0.0":
                version = value
    except (httpx.HTTPError, ValueError):
        version = None
    _version_cache[endpoint] = (monotonic() + (30.0 if version else 10.0), version)
    return version


async def _deployment_app_version(row: dict, target_image: str | None) -> str | None:
    if target_image and row.get("image") == target_image:
        return settings.app_version
    if row.get("state") != "running" or not row.get("endpoint"):
        return None
    return await _worker_app_version(row["endpoint"])


@router.get("", response_model=ComputeOverview)
async def compute_overview():
    if not _catalog():
        return {"targets": [], "deployments": [], "preparations": [], "upgrades": []}
    async with deployment_client() as client:
        inventory = await deployment_request(client, "GET", "managed-nodes")
        targets = await _targets(client, inventory)
        result = await deployment_request(client, "GET", "backend-deployments")
        running = [row["id"] for row in result["items"] if row.get("app_id") == APP_ID
                   and row.get("state") == "running" and row.get("endpoint")
                   and not row.get("weight_reconfiguring") and not row.get("last_error")]
        ready = dict(zip(running, await asyncio.gather(*(_ready_models(client, key) for key in running))))
    _reconcile_registrations(ready, [row for row in result["items"] if row["id"] in running])
    names = _node_names(inventory)
    target_images = {(row["kind"], row["node_id"]): row["image"] for row in targets}
    visible_rows = [row for row in result["items"] if row.get("app_id") == APP_ID and row.get("config", {}).get("mode") == WORKER_MODE]
    versions = await asyncio.gather(*(
        _deployment_app_version(row, target_images.get((row["target_kind"], row["target_id"])))
        for row in visible_rows
    ))
    fields = ("id", "target_kind", "target_id", "profile", "image", "state", "last_error")
    deployments = [
        {**{key: row.get(key) for key in fields}, "node_name": names.get((row["target_kind"], row["target_id"])),
         "app_version": version, "compute_agent": row.get("compute_agent")}
        for row, version in zip(visible_rows, versions)
    ]
    visible = {row["id"] for row in deployments}
    preparations = []
    for path in _preparations().glob("*.json"):
        record = json.loads(path.read_text())
        if record["deployment_id"] in visible:
            key = (record["deployment_id"], record["model_id"])
            ready_for_dep = ready.get(record["deployment_id"], {})
            if record["state"] == "transferring" and key not in _pending:
                record.update(state="interrupted", error="COMPUTE_TRANSFER_INTERRUPTED")
            if record["state"] == "registered" and record["model_id"] not in ready_for_dep:
                record.update(state="interrupted", phase=None, error="WEIGHT_SOURCE_NOT_READY")
            preparations.append(record)
    upgrades = _collect_upgrades()
    return {"targets": targets, "deployments": deployments, "preparations": preparations, "upgrades": upgrades}


@router.post("/deployments", response_model=DeployReceipt)
async def deploy_backend(payload: DeployRequest):
    async with deployment_client() as client:
        target = next((
            row for row in await _targets(client)
            if (row["kind"], row["node_id"]) == (payload.kind, payload.node_id)
        ), None)
        if target is None:
            raise HTTPException(403, "COMPUTE_TARGET_NOT_APPROVED")
        if (payload.kind, payload.node_id) in _upgrading_targets:
            raise HTTPException(409, "COMPUTE_UPGRADE_BUSY")
        record = await deployment_request(client, "POST", "backend-deployments", json={
            "request_key": payload.request_key,
            "target": {"kind": payload.kind, "id": payload.node_id, "profile": target["profile"]},
            "image": target["image"],
            "container_port": 5000,
            "config": {"mode": WORKER_MODE, "profile": target["runtime_profile"], "app_version": settings.app_version},
        })
    for old_upgrade in _upgrades_dir().glob("*.json"):
        try:
            old_record = json.loads(old_upgrade.read_text())
        except (OSError, ValueError):
            continue
        if (old_record.get("state") == "failed"
                and (old_record.get("target_kind"), old_record.get("target_id")) == (payload.kind, payload.node_id)):
            old_upgrade.unlink(missing_ok=True)
    return {"id": record["id"], "state": record["state"]}


async def _deployment_not_ready(deployment_id: str) -> bool:
    try:
        async with deployment_client() as client:
            row = await deployment_request(client, "GET", f"backend-deployments/{deployment_id}")
    except HTTPException:
        return True
    return bool(row.get("state") != "running" or row.get("last_error") or row.get("weight_reconfiguring"))


async def _prepare(path: Path, record: dict, model: PrepareModelRequest, *, allow_target_download: bool) -> None:
    last_reported = 0.0
    reported_bytes = record["received_bytes"]

    def progress(phase: str, received: int, total: int) -> None:
        nonlocal last_reported, reported_bytes
        now = monotonic()
        changed = record.get("phase") != phase or record["total_bytes"] != total
        record.update(phase=phase, received_bytes=received, total_bytes=total)
        if changed or (received != reported_bytes and (now - last_reported >= 1 or received == total)):
            _atomic(path, record)
            last_reported = now
            reported_bytes = received

    try:
        if record.get("transfer_id") and record.get("weight_source"):
            result = await register_prepared(
                record["deployment_id"], record["model_id"], record["transfer_id"], record["weight_source"],
            )
        else:
            result = await sync_weights(record["deployment_id"], model.model_key, model.model_variant, progress,
                                        allow_target_download=allow_target_download)
        if (
            not isinstance(result.get("model_limits"), dict)
            or not isinstance(result.get("model_parameters"), dict)
            or (not direct_remote_policy(result["model_limits"], result["model_parameters"])
                and not valid_parameter_policy(result["model_parameters"]))
        ):
            raise HTTPException(503, "COMPUTE_CALIBRATION_RECEIPT_INVALID")
        record.update(
            state="registered", executor_id=result["executor_id"], node_id=result["node_id"],
            transfer_id=result["transfer_id"], model_limits=result["model_limits"],
            model_parameters=result["model_parameters"], weight_source=result["weight_source"],
        )
        _atomic(path.with_suffix(".registered"), record)
    except asyncio.CancelledError:
        record.update(state="interrupted", phase=None, error="COMPUTE_PREPARATION_CANCELLED")
        raise
    except HTTPException as exc:
        if exc.detail == "BACKEND_EXECUTOR_TARGET_NOT_READY":
            record.update(state="waiting_agent", phase=None, error=exc.detail)
            transfer_id = getattr(exc, "transfer_id", None)
            if isinstance(transfer_id, str):
                record["transfer_id"] = transfer_id
                record["weight_source"] = getattr(exc, "weight_source", record.get("weight_source"))
        elif exc.detail == "BACKEND_STATE_CONFLICT" and await _deployment_not_ready(record["deployment_id"]):
            record.update(state="waiting_agent", phase=None, error=exc.detail)
        else:
            record.update(state="failed", error=exc.detail)
    except (KeyError, ValueError, OSError):
        record.update(state="failed", error="COMPUTE_TRANSFER_FAILED")
    finally:
        try:
            _atomic(path, record)
        finally:
            key = (record["deployment_id"], record["model_id"])
            _pending.pop(key, None)
            if record["state"] == "failed":
                _retry_after[key] = monotonic() + 120
            elif record["state"] == "waiting_agent":
                _retry_after[key] = monotonic() + 5
            else:
                _retry_after.pop(key, None)


@router.post("/deployments/{deployment_id}/models", status_code=202, response_model=Preparation)
async def prepare_backend_model(deployment_id: str, payload: PrepareModelRequest):
    if not re.fullmatch(_DEPLOYMENT_ID, deployment_id):
        raise HTTPException(422, "INVALID_BACKEND_DEPLOYMENT_ID")
    async with deployment_client() as client:
        deployment = await _worker_deployment(client, deployment_id)
    if deployment_id in _changing:
        raise HTTPException(409, "COMPUTE_DEPLOYMENT_BUSY")
    if deployment["state"] != "running" or not deployment.get("endpoint"):
        raise HTTPException(409, "COMPUTE_BACKEND_NOT_RUNNING")
    return _enqueue(deployment, payload)


def _enqueue(deployment: dict, payload: PrepareModelRequest, *,
             automatic: bool = False, source_revision: str | None = None) -> dict:
    deployment_id = deployment["id"]
    model_id = f"{payload.model_key}@{payload.model_variant}" if payload.model_variant else payload.model_key
    path = _preparation_path(deployment_id, model_id)
    key = (deployment_id, model_id)
    if key in _pending:
        return json.loads(path.read_text())
    if not automatic:
        _retry_after.pop(key, None)
        path.with_suffix(".disabled").unlink(missing_ok=True)
    previous = {}
    try:
        if path.exists():
            previous = json.loads(path.read_text())
    except (OSError, ValueError):
        previous = {}
    record = {
        "deployment_id": deployment_id, "model_id": model_id, "state": "transferring",
        "phase": "source_check",
        "received_bytes": 0, "total_bytes": 0, "executor_id": None, "node_id": None, "error": None,
        "runtime_profile": deployment["config"]["profile"],
        "source_revision": source_revision,
    }
    if previous.get("state") == "waiting_agent" and isinstance(previous.get("transfer_id"), str):
        record.update(
            phase="registering",
            received_bytes=previous.get("received_bytes", 0),
            total_bytes=previous.get("total_bytes", 0),
            transfer_id=previous["transfer_id"],
            weight_source=previous.get("weight_source"),
        )
    _atomic(path, record)
    _pending[key] = asyncio.create_task(_prepare(path, record, payload, allow_target_download=not automatic))
    return record


async def _reconcile() -> None:
    async with deployment_client() as client:
        data = await deployment_request(client, "GET", "backend-deployments")
        for deployment in data["items"]:
            key = deployment["id"]
            agent = deployment.get("compute_agent")
            if (deployment.get("app_id") != APP_ID or deployment.get("config", {}).get("mode") != WORKER_MODE
                or deployment.get("state") != "running" or deployment.get("last_error")
                or not deployment.get("endpoint") or deployment.get("weight_reconfiguring")
                or key in _changing or any(deployment_id == key for deployment_id, _ in _pending)
                or (isinstance(agent, dict) and agent.get("state") != "ready")):
                continue
            path = f"backend-deployments/{key}"
            try:
                hub = await deployment_request(client, "GET", f"{path}/model-hub")
                ready = await _ready_models(client, key)
                mode = hub.get("configured_transport", hub["weight_transport"])
                if mode in {"nfs", "local"} and (hub["state"] != "ready" or hub["weight_transport"] != mode):
                    continue
                _reconcile_registrations({key: ready}, [deployment])
                models = await target_models(client, path) if mode == "local" else {}
                candidates = [
                    (model.key, variant)
                    for model in list_model_defs()
                    for variant in ["", *(item["id"] for item in model.variants)]
                ]
                queued = 0
                for model_key, variant_id in candidates:
                    if queued >= _AUTO_ENQUEUE_PER_ROUND:
                        break
                    if _schedule_model(deployment, ready, mode, models, model_key, variant_id):
                        queued += 1
            except HTTPException as exc:
                logger.debug("Unable to reconcile image models for %s: %s", key, exc.detail)


def _schedule_model(deployment: dict, ready: dict[str, str], mode: str,
                    models: dict[str, dict], key: str, variant: str) -> bool:
    deployment_id = deployment["id"]
    model_id = f"{key}@{variant}" if variant else key
    path = _preparation_path(deployment_id, model_id)
    previous = path.with_suffix(".registered")
    if ((deployment_id, model_id) in _pending or path.with_suffix(".disabled").exists()
            or _retry_after.get((deployment_id, model_id), 0) > monotonic()):
        return False
    try:
        record = json.loads(previous.read_text()) if previous.exists() else {}
        current = json.loads(path.read_text()) if path.exists() else {}
        if mode == "local":
            sources = get_model_def(key, variant)["sources"]
            if not target_sources_ready(sources, models):
                return False
            revision = repr([models[f"{spec['source']}://{spec['model_id']}"].get("version") for spec in sources])
        elif mode == "nfs" or record or current.get("state") == "waiting_agent":
            revision = bundle_revision(key, variant)
        else:
            return False
    except (OSError, KeyError, ValueError):
        return False
    bound = ready.get(model_id)
    if bound and record.get("executor_id") == bound and record.get("state") == "registered":
        return False
    _enqueue(deployment, PrepareModelRequest(model_key=key, model_variant=variant),
             automatic=True, source_revision=revision)
    return True


async def _reconcile_loop() -> None:
    while True:
        try:
            await _reconcile()
        except (HTTPException, OSError, ValueError, KeyError) as exc:
            logger.debug("Unable to reconcile image models: %s", exc)
        await asyncio.sleep(15)


def start_reconciliation() -> None:
    global _reconciler
    if settings.scheduler_url and settings.scheduler_token and _catalog():
        _reconciler = asyncio.create_task(_reconcile_loop())


def _collect_upgrades() -> list[dict]:
    records = []
    for path in _upgrades_dir().glob("*.json"):
        record = json.loads(path.read_text())
        task = _upgrade_tasks.get(record["deployment_id"])
        if record["state"] == "running" and (task is None or task.done()):
            record.update(state="failed", phase=None, error="COMPUTE_UPGRADE_INTERRUPTED")
            _atomic(path, record)
            _upgrade_tasks.pop(record["deployment_id"], None)
            _changing.discard(record["deployment_id"])
            _upgrading_targets.discard((record["target_kind"], record["target_id"]))
        records.append(record)
    return records


async def stop_reconciliation() -> None:
    tasks = [task for task in (_reconciler, *_pending.values(), *_upgrade_tasks.values()) if task is not None]
    for task in tasks:
        task.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)
    _collect_upgrades()


async def _worker_deployment(client: httpx.AsyncClient, deployment_id: str) -> dict:
    row = await deployment_request(client, "GET", f"backend-deployments/{deployment_id}")
    if row.get("app_id") != APP_ID or row.get("config", {}).get("mode") != WORKER_MODE:
        raise HTTPException(404, "COMPUTE_DEPLOYMENT_NOT_FOUND")
    return row


@router.delete("/deployments/{deployment_id}/models/{model_id}", response_model=DeleteModelReceipt)
async def remove_backend_model(
    deployment_id: Annotated[str, RoutePath(pattern=_DEPLOYMENT_ID)],
    model_id: Annotated[str, RoutePath(pattern=MODEL_ID_PATTERN)],
):
    if (deployment_id, model_id) in _pending:
        raise HTTPException(409, "COMPUTE_MODEL_PREPARATION_ACTIVE")
    if deployment_id in _changing:
        raise HTTPException(409, "COMPUTE_DEPLOYMENT_BUSY")
    _changing.add(deployment_id)
    try:
        async with deployment_client() as client:
            deployment = await _worker_deployment(client, deployment_id)
            if deployment["state"] != "running" or not deployment.get("endpoint"):
                raise HTTPException(409, "COMPUTE_BACKEND_NOT_RUNNING")
            receipt = await deployment_request(client, "DELETE", f"backend-deployments/{deployment_id}/models/{quote(model_id, safe='')}")
        deleted = receipt.get("deleted_transfers")
        if type(deleted) is not int or deleted < 0:
            raise HTTPException(503, "COMPUTE_SCHEDULER_INVALID_RESPONSE")
        path = _preparation_path(deployment_id, model_id)
        _atomic(path.with_suffix(".disabled"), {"model_id": model_id})
        path.with_suffix(".registered").unlink(missing_ok=True)
        path.unlink(missing_ok=True)
        return {"deleted_transfers": deleted}
    finally:
        _changing.discard(deployment_id)


async def _cancel_preparations(deployment_id: str) -> None:
    tasks = []
    for key, task in list(_pending.items()):
        if key[0] != deployment_id:
            continue
        _pending.pop(key, None)
        task.cancel()
        tasks.append(task)
    if tasks:
        await asyncio.gather(*tasks, return_exceptions=True)


async def _change_deployment(deployment_id: str, action: Literal["start", "stop", "remove"]):
    if not re.fullmatch(_DEPLOYMENT_ID, deployment_id):
        raise HTTPException(422, "INVALID_BACKEND_DEPLOYMENT_ID")
    if deployment_id in _changing:
        raise HTTPException(409, "COMPUTE_DEPLOYMENT_BUSY")
    _changing.add(deployment_id)
    try:
        if action != "start":
            await _cancel_preparations(deployment_id)
        async with deployment_client() as client:
            await _worker_deployment(client, deployment_id)
            path = f"backend-deployments/{deployment_id}"
            row = await (
                deployment_request(client, "DELETE", path) if action == "remove"
                else deployment_request(client, "POST", f"{path}/{action}")
            )
        return {"id": row["id"], "state": row["state"]}
    finally:
        _changing.discard(deployment_id)


def _cleanup_deployment_preparations(deployment_id: str) -> None:
    for path in _preparations().glob("*.json"):
        try:
            record = json.loads(path.read_text())
        except (OSError, ValueError):
            continue
        if record.get("deployment_id") == deployment_id:
            path.unlink(missing_ok=True)
            path.with_suffix(".registered").unlink(missing_ok=True)
            path.with_suffix(".disabled").unlink(missing_ok=True)


async def _run_upgrade(deployment_id: str, target: dict, old_row: dict) -> None:
    path = _upgrade_path(deployment_id)
    record = {
        "deployment_id": deployment_id, "target_kind": old_row["target_kind"], "target_id": old_row["target_id"],
        "state": "running", "phase": "deleting", "new_deployment_id": None, "error": None,
    }

    def save() -> None:
        _atomic(path, record)

    try:
        save()
        await _cancel_preparations(deployment_id)
        async with deployment_client() as client:
            api_path = f"backend-deployments/{deployment_id}"
            deleted = False
            for attempt in range(_UPGRADE_MAX_RETRIES + 1):
                try:
                    await deployment_request(client, "DELETE", api_path)
                    deleted = True
                    break
                except HTTPException as exc:
                    if exc.status_code == 404:
                        deleted = True
                        break
                    if exc.detail in ("BACKEND_BUSY", "BACKEND_STATE_CONFLICT") and attempt < _UPGRADE_MAX_RETRIES:
                        await asyncio.sleep(_UPGRADE_RETRY_INTERVAL)
                        continue
                    if exc.detail in ("BACKEND_BUSY", "BACKEND_STATE_CONFLICT"):
                        raise HTTPException(409, "COMPUTE_UPGRADE_DELETE_CONFLICT") from None
                    raise
            if deleted:
                deadline = monotonic() + _UPGRADE_DELETE_TIMEOUT
                while True:
                    try:
                        current = await deployment_request(client, "GET", api_path)
                    except HTTPException as exc:
                        if exc.status_code == 404:
                            break
                        raise
                    if current.get("state") == "removed":
                        break
                    if current.get("state") == "cleanup_failed":
                        try:
                            await deployment_request(client, "DELETE", api_path)
                        except HTTPException:
                            pass
                    if monotonic() >= deadline:
                        raise HTTPException(504, "COMPUTE_UPGRADE_DELETE_TIMEOUT")
                    await asyncio.sleep(_UPGRADE_POLL_INTERVAL)
            _cleanup_deployment_preparations(deployment_id)

            record.update(phase="creating")
            save()
            body = {
                "request_key": f"upgrade-{uuid4().hex}",
                "target": {"kind": target["kind"], "id": target["node_id"], "profile": target["profile"]},
                "image": target["image"],
                "container_port": 5000,
                "config": {"mode": WORKER_MODE, "profile": target["runtime_profile"], "app_version": settings.app_version},
            }
            created = None
            for attempt in range(_UPGRADE_MAX_RETRIES + 1):
                try:
                    created = await deployment_request(client, "POST", "backend-deployments", json=body)
                    break
                except HTTPException as exc:
                    if exc.status_code == 409 and attempt < _UPGRADE_MAX_RETRIES:
                        await asyncio.sleep(_UPGRADE_RETRY_INTERVAL)
                        continue
                    raise
            record.update(state="succeeded", phase=None, new_deployment_id=created["id"], error=None)
            save()
    except asyncio.CancelledError:
        record.update(state="failed", phase=None, error="COMPUTE_UPGRADE_INTERRUPTED")
        save()
        raise
    except HTTPException as exc:
        record.update(state="failed", phase=None, error=str(exc.detail))
        save()
    except Exception:
        logger.exception("Compute deployment upgrade failed: %s", deployment_id)
        record.update(state="failed", phase=None, error="COMPUTE_UPGRADE_FAILED")
        save()
    finally:
        _changing.discard(deployment_id)
        _upgrade_tasks.pop(deployment_id, None)
        _upgrading_targets.discard((old_row["target_kind"], old_row["target_id"]))


# 必须声明在 /deployments/{deployment_id}/{action} 之前，避免被 {action} 捕获。
@router.post("/deployments/{deployment_id}/upgrade", status_code=202, response_model=ComputeUpgrade)
async def upgrade_backend(deployment_id: str):
    if not re.fullmatch(_DEPLOYMENT_ID, deployment_id):
        raise HTTPException(422, "INVALID_BACKEND_DEPLOYMENT_ID")
    if deployment_id in _upgrade_tasks or deployment_id in _changing:
        raise HTTPException(409, "COMPUTE_UPGRADE_BUSY")
    _changing.add(deployment_id)
    try:
        async with deployment_client() as client:
            old_row = await _worker_deployment(client, deployment_id)
            target = next((
                row for row in await _targets(client)
                if (row["kind"], row["node_id"]) == (old_row["target_kind"], old_row["target_id"])
            ), None)
        if target is None:
            raise HTTPException(409, "COMPUTE_TARGET_NOT_APPROVED")
        target_key = (old_row["target_kind"], old_row["target_id"])
        if target_key in _upgrading_targets:
            raise HTTPException(409, "COMPUTE_UPGRADE_BUSY")
        path = _upgrade_path(deployment_id)
        record = {
            "deployment_id": deployment_id, "target_kind": old_row["target_kind"], "target_id": old_row["target_id"],
            "state": "succeeded" if old_row["image"] == target["image"] else "running",
            "phase": None, "new_deployment_id": deployment_id if old_row["image"] == target["image"] else None, "error": None,
        }
        _atomic(path, record)
        if record["state"] == "running":
            _upgrading_targets.add(target_key)
            try:
                task = asyncio.create_task(_run_upgrade(deployment_id, target, old_row))
            except BaseException:
                _upgrading_targets.discard(target_key)
                raise
            _upgrade_tasks[deployment_id] = task
        return record
    finally:
        if deployment_id not in _upgrade_tasks:
            _changing.discard(deployment_id)


@router.post("/deployments/{deployment_id}/{action}", response_model=DeployReceipt)
async def change_backend(deployment_id: str, action: Literal["start", "stop"]):
    return await _change_deployment(deployment_id, action)


@router.delete("/deployments/{deployment_id}", response_model=DeployReceipt)
async def remove_backend(deployment_id: str):
    return await _change_deployment(deployment_id, "remove")

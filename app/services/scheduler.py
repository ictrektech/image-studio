"""Optional V-Scheduler submission outbox and authenticated execution adapter.

Business routes remain unchanged. Never fall back to local execution on broker failure.
"""
from __future__ import annotations
import asyncio
import hmac
import json
import os
import re
import time
from pathlib import Path
import httpx
from fastapi import APIRouter, Header, HTTPException
from app.config import settings
from app.models import JobRecord
from app.services.storage import load_job, read_job_record, save_job

router = APIRouter(prefix="/api/v1/scheduler")
_loop: asyncio.Task | None = None
_executions: dict[str, asyncio.Task] = {}
_locks: dict[str, asyncio.Lock] = {}
_submission_lock = asyncio.Lock()
RUNTIME_PARAMETER_FIELDS = ("weight_type", "tensor_type_rules", "cache_mode", "cache_option", "qwen_image_layers", "vae_tiling", "vae_tile_size", "vae_tile_overlap", "temporal_tiling", "temporal_tile_frames", "temporal_tile_overlap", "max_vram", "stream_layers", "auto_fit", "clip_on_cpu", "offload_to_cpu", "vae_cpu_fallback", "backend", "params_backend")
APPLICATION_PARAMETER_POLICY = {"policy": "application"}
# The V-Scheduler status probe can briefly close the channel while a remote
# worker loads model weights over NFS. Give the native process grace beyond
# the controller's 30s lease so a transient channel conflict does not kill it.
WORKER_LEASE_GRACE_SECONDS = 45
WORKER_LEASE_MAX_SECONDS = 90


def _atomic(path: Path, value: dict, *, durable: bool = True) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + ".tmp")
    with temporary.open("w") as stream:
        json.dump(value, stream)
        stream.flush()
        if durable:
            os.fsync(stream.fileno())
    temporary.replace(path)


def _path(attempt: str) -> Path:
    if not re.fullmatch(r"[a-f0-9-]{36}", attempt):
        raise HTTPException(422, "invalid attempt ID")
    return settings.data_dir / "scheduler" / f"{attempt}.json"


def _read(path: Path) -> dict:
    return json.loads(path.read_text()) if path.exists() else {}


def _authorize(authorization: str) -> None:
    token = authorization.removeprefix("Bearer ")
    if not settings.scheduler_executor_token or not hmac.compare_digest(token, settings.scheduler_executor_token):
        raise HTTPException(401, "executor authentication required")


async def _controller(method: str, path: str, **kwargs) -> dict:
    if not settings.scheduler_token:
        raise HTTPException(503, "scheduler service credential missing")
    async with httpx.AsyncClient(timeout=8) as client:
        headers = {"Authorization": f"Bearer {settings.scheduler_token}", **kwargs.pop("headers", {})}
        response = await client.request(method, settings.scheduler_url + path, headers=headers, **kwargs)
        if response.is_error:
            try:
                code = response.json().get("code", "SCHEDULER_REQUEST_FAILED")
            except (ValueError, AttributeError):
                code = "SCHEDULER_REQUEST_FAILED"
            raise HTTPException(response.status_code, "V-Scheduler: " + str(code))
        return response.json()["data"]


def model_id(job: JobRecord) -> str:
    return job.model_key + ("@" + job.model_variant if job.model_variant else "")


def has_reference(job: JobRecord) -> bool:
    return bool(job.metadata.get("init_input_id") or (job.metadata.get("init_job_id") and job.metadata.get("init_filename")))


def runtime_parameters(job: JobRecord) -> dict:
    return {**{field: getattr(job, field) for field in RUNTIME_PARAMETER_FIELDS}, "has_reference": has_reference(job)}


def validate_limits(job: JobRecord) -> None:
    if job.metadata.get("compute_deployment_id"):
        from .remote_execution import compute_policy
        policy = compute_policy(job)
        validate_remote_job(job, policy["model_limits"], policy["model_parameters"])
        return
    if not settings.scheduler_required:
        return
    from app.services.scheduler_binding import execution_settings
    if settings.scheduler_config.get("execution_settings") != execution_settings():
        raise HTTPException(503, "Runtime settings no longer match calibrated binding")
    model = model_id(job)
    validate_calibrated_job(
        job, settings.scheduler_model_limits.get(model, {}),
        settings.scheduler_model_parameters.get(model),
        reference_allowed=model in settings.scheduler_reference_models,
    )


def direct_remote_policy(limits: dict | None, parameters: dict) -> bool:
    return (limits, parameters) == ({}, {"policy": "direct"})


def valid_parameter_policy(parameters: object) -> bool:
    return parameters == APPLICATION_PARAMETER_POLICY or (
        isinstance(parameters, dict) and set(parameters) == set(RUNTIME_PARAMETER_FIELDS) | {"has_reference"}
    )


def validate_remote_job(job: JobRecord, limits: dict, parameters: dict) -> None:
    if not direct_remote_policy(limits, parameters):
        allowed = None
        if parameters == APPLICATION_PARAMETER_POLICY:
            allowed = isinstance(limits, dict) and limits.get("reference_allowed") is True
        validate_calibrated_job(job, limits, parameters, reference_allowed=allowed)


def validate_calibrated_job(job: JobRecord, limits: dict, parameters: dict | None, *, reference_allowed: bool | None = None) -> None:
    if parameters != APPLICATION_PARAMETER_POLICY:
        runtime = runtime_parameters(job)
        expected = parameters
        if reference_allowed is not None:
            if not isinstance(parameters, dict):
                expected = None
            else:
                expected = {key: value for key, value in parameters.items() if key != "has_reference"}
                runtime = {key: value for key, value in runtime.items() if key != "has_reference"}
        if expected != runtime:
            raise HTTPException(422, "Runtime parameters are not calibrated for this model")
    if reference_allowed is not None and has_reference(job) and not reference_allowed:
        raise HTTPException(422, "Reference image is not calibrated for this model")
    for field in ("width", "height", "steps", "batch_count", "video_frames"):
        maximum = limits.get(field)
        if type(maximum) is not int or maximum < 0 or getattr(job, field) > maximum:
            raise HTTPException(422, f"Job exceeds calibrated model limit: {field} (requested={getattr(job, field)}, maximum={maximum})")
    for field in ("prompt", "negative_prompt"):
        maximum = limits.get(field + "_characters")
        if type(maximum) is not int or len(getattr(job, field)) > maximum:
            raise HTTPException(422, "Job exceeds calibrated text limit: " + field)
    if job.hires:
        width = job.hires_width or int(job.width * job.hires_scale)
        height = job.hires_height or int(job.height * job.hires_scale)
        for field, value in (("hires_width", width), ("hires_height", height), ("hires_steps", job.hires_steps or job.steps)):
            maximum = limits.get(field)
            if type(maximum) is not int or value > maximum:
                raise HTTPException(422, f"Job exceeds calibrated model limit: {field} (requested={value}, maximum={maximum})")


async def submit(job: JobRecord, operator_authorization: str = "") -> None:
    # Rebinding must not race a controller request whose receipt is not saved yet.
    async with _submission_lock:
        remote_executor = job.metadata.get("compute_executor_id")
        if not remote_executor and settings.scheduler_config.get("lifecycle_protocol_version") == 1:
            from .scheduler_lifecycle import LifecycleError
            try:
                await asyncio.to_thread(application_lifecycle().ensure, settings.scheduler_config)
            except (LifecycleError, OSError):
                raise HTTPException(503, "Application lifecycle unavailable") from None
        validate_limits(job)
        executor = remote_executor or settings.scheduler_models.get(model_id(job))
        if not executor:
            if settings.scheduler_required:
                raise HTTPException(503, "Model executor is not approved")
            executor = settings.scheduler_executor_id
        from .scheduling_options import operator_headers
        options = job.metadata.get("scheduling", {})
        task = await _controller("POST", "/tasks", headers={"Idempotency-Key": job.job_id, **operator_headers(options, operator_authorization)}, json={
            "protocol_version": 1, "app_task_id": job.job_id,
            "executor": {"id": executor, "contract_version": "1", "task_type": "video.generate" if job.video_frames else "image.generate"},
            "parameters": {"user_key": job.user_key, "job_id": job.job_id}, "inputs": [],
            **({"scheduling": options} if options else {}),
        })
        # Reload so an execution finishing during submission cannot be overwritten by queued state.
        current = load_job(job.user_key, job.job_id)
        if current:
            current.metadata["scheduler_task_id"] = task["task_id"]
            save_job(current)


def _submission_rejected(job: JobRecord, exc: HTTPException) -> bool:
    # A stale receipt can outlive the worker's advertised model. This is
    # an explicit refusal, unlike a timeout with an unknown outcome.
    if (job.metadata.get("compute_executor_id") and exc.status_code == 409
            and exc.detail == "V-Scheduler: BACKEND_STATE_CONFLICT"):
        job.error = "COMPUTE_MODEL_NOT_REGISTERED: Refresh the worker and its model registration before resubmitting. 请刷新分节点并重新注册模型后再提交。"
    elif exc.status_code == 422:
        job.error = str(exc.detail)
    else:
        return False
    job.status = "failed"
    job.metadata["scheduler_state"] = "failed"
    job.metadata["scheduler_submission_rejected"] = True
    save_job(job)
    return True


async def prepare(job: JobRecord, operator_authorization: str = "") -> None:
    if settings.scheduler_required and not (job.metadata.get("compute_executor_id") or settings.scheduler_models.get(model_id(job))):
        raise HTTPException(503, "V-Scheduler model binding required")
    validate_limits(job)
    job.metadata["scheduler_managed"] = True
    job.metadata["scheduler_state"] = "queued"
    save_job(job)  # durable local outbox before trying the remote controller
    try:
        await submit(job, operator_authorization=operator_authorization)
    except (httpx.HTTPError, HTTPException) as exc:
        if isinstance(exc, HTTPException) and _submission_rejected(job, exc):
            if exc.status_code == 409:
                raise HTTPException(409, "COMPUTE_MODEL_NOT_REGISTERED") from exc
            raise
        if job.metadata.get("scheduling", {}).get("force_admission"):
            job.metadata["scheduler_authorization_required"] = True
            job.error = "强制调度提交未获确认，请重新授权后提交；管理员凭证不会保存"
            save_job(job)
            raise
        pass  # startup/background outbox replays the same idempotency key


async def request_cancel(user_key: str, job_id: str) -> bool:
    job = load_job(user_key, job_id)
    if not job:
        return False
    job.metadata["scheduler_cancel_requested"] = True
    save_job(job)
    if not job.metadata.get("scheduler_task_id"):
        if job.metadata.get("scheduler_submission_rejected"):
            return True  # 控制器明确拒绝过提交，未创建任务或启动原生进程。
        await submit(job)
        job = load_job(user_key, job_id)
    task_id = job.metadata["scheduler_task_id"]
    await _controller("POST", f"/tasks/{task_id}/cancel", json={})
    for _ in range(12):
        state = await _controller("GET", f"/tasks/{task_id}")
        if state["status"] in {"cancelled", "succeeded", "failed"}:
            if state["status"] == "cancelled":
                # 只在控制器确认取消时打标；succeeded/failed 由 _outbox 与执行端落盘。
                current = load_job(user_key, job_id)
                if current is not None:
                    current.metadata["cancelled"] = True
                    save_job(current)
            return True
        await asyncio.sleep(1)
    raise HTTPException(409, "任务尚未确认停止，已保留任务与输出，请稍后重试")


async def _outbox() -> None:
    while True:
        for path in settings.jobs_dir.glob("*/*.json"):
            try:
                job = read_job_record(path)
                if job is None:
                    continue
                if not job.metadata.get("scheduler_managed") or (job.status == "failed" and not job.metadata.get("scheduler_task_id")):
                    continue
                if not job.metadata.get("scheduler_task_id"):
                    try:
                        # 已受理的幂等回执不需要保存或重放管理员凭证。
                        await submit(job)
                    except HTTPException as exc:
                        if _submission_rejected(job, exc):
                            continue
                        elif exc.status_code == 403 and job.metadata.get("scheduling", {}).get("force_admission"):
                            job.status = "failed"
                            job.error = "强制调度需要管理员重新授权，请重新提交任务"
                            job.metadata["scheduler_authorization_required"] = True
                            save_job(job)
                        raise
                    job = load_job(job.user_key, job.job_id)
                task_id = job.metadata["scheduler_task_id"]
                if job.metadata.get("scheduler_cancel_requested"):
                    await _controller("POST", f"/tasks/{task_id}/cancel", json={})
                state = await _controller("GET", f"/tasks/{task_id}")
                current = load_job(job.user_key, job.job_id)
                if not current:
                    continue
                current.metadata["scheduler_state"] = state["status"]
                current.metadata["scheduler_wait_reasons"] = state.get("wait_reasons", [])
                if state["status"] == "queued" and isinstance(state.get("result"), dict) and state["result"].get("reason") == "preempted_restart":
                    current.status, current.progress, current.error, current.outputs = "queued", 0, "", []
                if state["status"] in {"cancelled", "failed"}:
                    current.status = "failed"
                    current.outputs = []
                    current.error = "调度任务已取消" if state["status"] == "cancelled" else "调度执行失败，请查看执行记录"
                save_job(current)
            except (OSError, ValueError, httpx.HTTPError, HTTPException):
                continue
        await asyncio.sleep(2)


async def start() -> None:
    global _loop
    if settings.scheduler_required and (settings.scheduler_models or settings.scheduler_config.get("gateway_executors")):
        application_lifecycle().start()
    if _loop and not _loop.done():
        return
    if settings.scheduler_url:
        if len(settings.scheduler_token) < 32 or len(settings.scheduler_executor_token) < 32:
            raise RuntimeError("V-Scheduler enabled but scoped credentials are missing/too short")
        _loop = asyncio.create_task(_outbox())


async def stop() -> None:
    if _lifecycle is not None:
        await asyncio.to_thread(_lifecycle.close)
    if _loop:
        _loop.cancel()
        await asyncio.gather(_loop, return_exceptions=True)
    for task in list(_executions.values()):
        task.cancel()
    await asyncio.gather(*list(_executions.values()), return_exceptions=True)


def _lease(path: Path, seconds: int) -> None:
    # A monotonic lease is ephemeral. Atomic replacement is required, but forcing
    # a durable disk flush can stall renewal behind unrelated image/model I/O.
    _atomic(path.with_suffix(".lease"), {"deadline": time.monotonic() + seconds}, durable=False)


def _worker_lease_seconds(body: dict) -> int:
    requested = max(1, int(body.get("lease_seconds", 30)))
    return min(WORKER_LEASE_MAX_SECONDS, requested + WORKER_LEASE_GRACE_SECONDS)


def _marker(path: Path) -> dict:
    return _read(path.with_suffix(".process"))


def _alive(marker: dict) -> bool:
    if marker.get("stopped"):
        return False
    for prefix in ("", "child_"):
        pid = marker.get(prefix + "pid")
        if not pid:
            continue
        try:
            text = Path(f"/proc/{pid}/stat").read_text()
            if text.rsplit(")", 1)[1].split()[19] == marker.get(prefix + "birth"):
                return True
        except (OSError, IndexError):
            pass
    return False


async def _execute(path: Path, record: dict, job: JobRecord) -> None:
    from app.services.generation import run_job, cancel_job
    async def watchdog() -> None:
        while True:
            await asyncio.sleep(0.5)
            if _read(path.with_suffix(".lease")).get("deadline", 0) <= time.monotonic():
                running = _executions.get(record["attempt_id"])
                if running:
                    running.cancel()
                return
    watcher = asyncio.create_task(watchdog())
    try:
        await run_job(job)
        state = load_job(job.user_key, job.job_id)
        cancelled = _read(path).get("cancel_requested", False)
        expired = _read(path.with_suffix(".lease")).get("deadline", 0) <= time.monotonic()
        record["status"] = "cancelled" if cancelled else "failed" if expired else (state.status if state and state.status in {"succeeded", "failed"} else "failed")
        record["result"] = {"job_id": job.job_id, "outputs": state.outputs if state else [], "error": state.error if state else "job unavailable"}
        if expired and not cancelled:
            record["result"].update(code="NATIVE_LEASE_EXPIRED", retryable=True, error="Native execution lease expired; retry requires confirmed native exit")
    except asyncio.CancelledError:
        # run_job handles cancellation and terminates its child; do not report stopped before this returns.
        await cancel_job(job.user_key, job.job_id, local_only=True)
        cancelled = _read(path).get("cancel_requested", False)
        record["status"] = "cancelled" if cancelled else "failed"
        if not cancelled:
            expired = _read(path.with_suffix(".lease")).get("deadline", 0) <= time.monotonic()
            record["result"] = {"code": "NATIVE_LEASE_EXPIRED" if expired else "EXECUTOR_SHUTDOWN", "retryable": True, "error": "Execution interrupted; retry requires confirmed native exit"}
    finally:
        watcher.cancel()
        await asyncio.gather(watcher, return_exceptions=True)
        marker = _marker(path)
        record["stopped"] = not _alive(marker)
        if record["stopped"] and _read(path).get("preempted"):
            record.update(status="failed", preempted=True, result={"code": "SCHEDULER_PREEMPTED", "retryable": True})
        if not record["stopped"]:
            record["status"] = "unknown"
        _atomic(path, record)


@router.post("/executions/{attempt}/start")
async def execute(attempt: str, body: dict, authorization: str = Header(default="")):
    _authorize(authorization)
    path = _path(attempt)
    async with _locks.setdefault(attempt, asyncio.Lock()):
        old = _read(path)
        if old:
            if old["fence"] != body.get("fence") or old["parameters"] != body.get("parameters"):
                raise HTTPException(409, "attempt conflict")
            if old.get("compute_deployment_id"):
                from .remote_execution import start_remote
                if old["executor_id"] != body.get("executor_id") or old["task_id"] != body.get("task_id"):
                    raise HTTPException(409, "COMPUTE_ATTEMPT_BINDING_CONFLICT")
                job = load_job(old["parameters"]["user_key"], old["parameters"]["job_id"])
                if not job:
                    raise HTTPException(409, "job unavailable")
                return await start_remote(attempt, job, body, old)
            if old["status"] == "running" and attempt in _executions and not _executions[attempt].done():
                _lease(path, _worker_lease_seconds(body))
            return await inspect(attempt, body, authorization)
        parameters = body.get("parameters") or {}
        user, job_id = parameters.get("user_key", ""), parameters.get("job_id", "")
        if not re.fullmatch(r"[A-Za-z0-9_-]+", user) or not re.fullmatch(r"[A-Za-z0-9_-]+", job_id):
            raise HTTPException(422, "invalid job reference")
        job = load_job(user, job_id)
        if not job or not job.metadata.get("scheduler_managed"):
            raise HTTPException(409, "job unavailable")
        previous = job.metadata.get("scheduler_attempt_id")
        if previous:
            previous_record = _read(_path(previous))
            if not previous_record.get("stopped") or previous_record.get("status") != "failed" or body.get("fence", 0) <= previous_record.get("fence", 0):
                raise HTTPException(409, "previous attempt not safely retryable")
            job.status, job.progress, job.outputs, job.error = "queued", 0, [], ""
            job.metadata.pop("scheduler_cancel_requested", None)
        if job.metadata.get("scheduler_task_id") != body.get("task_id"):
            raise HTTPException(409, "task/job binding conflict")
        if job.model_key.startswith("v-router/"):
            raise HTTPException(422, "Executor accepts local jobs only")
        validate_limits(job)
        record = {"attempt_id": attempt, "fence": body["fence"], "parameters": parameters, "status": "running", "stopped": False, "result": {}}
        if job.metadata.get("compute_deployment_id"):
            from .remote_execution import start_remote
            executor_id = job.metadata["compute_executor_id"]
            if executor_id != body.get("executor_id"):
                raise HTTPException(409, "COMPUTE_ATTEMPT_BINDING_CONFLICT")
            record.update(compute_deployment_id=job.metadata["compute_deployment_id"], executor_id=executor_id, task_id=body["task_id"])
            _atomic(path, record)
            job.metadata["scheduler_attempt_id"] = attempt
            save_job(job)
            return await start_remote(attempt, job, body, record)
        _atomic(path, record)
        _lease(path, _worker_lease_seconds(body))
        job.metadata["scheduler_attempt_id"] = attempt
        job.metadata["_scheduler_lease_path"] = str(path.with_suffix(".lease"))
        save_job(job)
        _executions[attempt] = asyncio.create_task(_execute(path, record, job))
        return {"status": "running", "stopped": False, "progress": {"percent": 0}}


@router.post("/executions/{attempt}/inspect")
async def inspect(attempt: str, body: dict, authorization: str = Header(default="")):
    _authorize(authorization)
    path = _path(attempt)
    record = _read(path)
    if not record:
        return {"status": "unknown", "stopped": False}
    if record["fence"] != body.get("fence"):
        raise HTTPException(409, "stale fence")
    if record.get("compute_deployment_id"):
        from .remote_execution import inspect_remote
        if record["executor_id"] != body.get("executor_id") or record["task_id"] != body.get("task_id"):
            raise HTTPException(409, "COMPUTE_ATTEMPT_BINDING_CONFLICT")
        result = await inspect_remote(attempt, body, record)
        if result.get("stopped") and result.get("status") in {"succeeded", "failed", "cancelled"}:
            _atomic(path, {**record, "status": result["status"], "stopped": True, "remote_receipt": result})
        elif result.get("status") == "running":
            job = load_job(record["parameters"]["user_key"], record["parameters"]["job_id"])
            if job and job.status not in {"failed", "succeeded"}:
                job.status = "running"
                job.progress = result.get("progress", {}).get("percent", job.progress)
                save_job(job)
        return result
    running = _executions.get(attempt)
    if record["status"] == "running" and (not running or running.done()):
        # A restart never blindly replays a job. Surviving wrapper stops on its own lease.
        marker = _marker(path)
        if not marker or _alive(marker) or (not marker.get("child_pid") and not marker.get("stopped")):
            return {"status": "unknown", "stopped": False}
        record.update(status="failed", stopped=True, result={"error": "executor restarted; old execution confirmed stopped", "code": "EXECUTOR_RESTARTED", "retryable": True})
        _atomic(path, record)
    if record["status"] == "unknown" and _marker(path).get("stopped"):
        record.update(status="cancelled" if record.get("cancel_requested") and not record.get("preempted") else "failed", stopped=True)
        if record["status"] == "failed":
            record["result"] = {"error": "execution stopped after recovery", "retryable": True}
        _atomic(path, record)
    job = load_job(record["parameters"]["user_key"], record["parameters"]["job_id"])
    return {"status": record["status"], "stopped": record["stopped"], "progress": {"percent": job.progress if job else 0}, "result": record.get("result", {})}


@router.post("/executions/{attempt}/cancel")
async def cancel(attempt: str, body: dict, authorization: str = Header(default="")):
    _authorize(authorization)
    path = _path(attempt)
    async with _locks.setdefault(attempt, asyncio.Lock()):
        record = _read(path)
        if not record:
            record = {"attempt_id": attempt, "fence": body["fence"], "parameters": body["parameters"], "status": "cancelled", "stopped": True, "result": {}}
            _atomic(path, record)
        if record["fence"] != body.get("fence"):
            raise HTTPException(409, "stale fence")
        if record.get("compute_deployment_id"):
            from .remote_execution import cancel_remote
            if record["executor_id"] != body.get("executor_id") or record["task_id"] != body.get("task_id"):
                raise HTTPException(409, "COMPUTE_ATTEMPT_BINDING_CONFLICT")
            return await cancel_remote(attempt, body, record)
        record["cancel_requested"] = True
        record["preempted"] = body.get("preempted") is True
        _atomic(path, record)
        _lease(path, 0)
        task = _executions.get(attempt)
        if task and not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        return await inspect(attempt, body, authorization)


_lifecycle = None

def application_lifecycle():
    global _lifecycle
    if _lifecycle is None:
        from .scheduler_lifecycle import Lifecycle
        _lifecycle = Lifecycle(lambda: settings.scheduler_config, settings.data_dir / "scheduler.lifecycle.json")
    return _lifecycle

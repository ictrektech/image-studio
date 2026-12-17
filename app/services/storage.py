from __future__ import annotations

import json
import os
import shutil
import tempfile
import uuid
from datetime import datetime
from pathlib import Path

from pydantic import ValidationError

from app.config import settings
from app.models import JobRecord

INPUT_EXTENSIONS = {".png", ".jpg", ".jpeg", ".webp"}
MAX_INPUT_BYTES = 20 * 1024 * 1024
SUPPORTED_LANGUAGES = {"auto", "zh-CN", "zh-TW", "en"}


def ensure_storage() -> None:
    settings.sessions_dir.mkdir(parents=True, exist_ok=True)
    settings.jobs_dir.mkdir(parents=True, exist_ok=True)
    reconcile_orphaned_active_jobs()


def user_dir(user_key: str) -> Path:
    path = settings.sessions_dir / user_key
    path.mkdir(parents=True, exist_ok=True)
    return path


def job_dir(user_key: str, job_id: str) -> Path:
    path = user_dir(user_key) / job_id
    path.mkdir(parents=True, exist_ok=True)
    return path


def job_path(user_key: str, job_id: str) -> Path:
    path = settings.jobs_dir / user_key
    path.mkdir(parents=True, exist_ok=True)
    return path / f"{job_id}.json"


def save_job(job: JobRecord) -> None:
    job.updated_at = datetime.utcnow()
    path = job_path(job.user_key, job.job_id)
    # Concurrent writers must never truncate another writer's published file.
    with tempfile.NamedTemporaryFile(dir=path.parent, suffix=".tmp", delete=False) as stream:
        temporary = Path(stream.name)
        try:
            stream.write(job.model_dump_json(indent=2).encode())
            stream.flush()
            os.fsync(stream.fileno())
            stream.close()
            temporary.replace(path)
            directory = os.open(path.parent, os.O_RDONLY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
        finally:
            temporary.unlink(missing_ok=True)


def read_job_record(path: Path) -> JobRecord | None:
    try:
        return JobRecord.model_validate_json(path.read_bytes())
    except (FileNotFoundError, ValidationError):
        # Retain damaged records for diagnosis. Other I/O errors must not
        # silently make a mounted job store appear idle.
        return None


def load_job(user_key: str, job_id: str) -> JobRecord | None:
    return read_job_record(job_path(user_key, job_id))


def list_jobs(user_key: str) -> list[JobRecord]:
    path = settings.jobs_dir / user_key
    if not path.exists():
        return []
    jobs = [job for item in path.glob("*.json") if (job := read_job_record(item)) is not None]
    return sorted(jobs, key=lambda job: job.created_at, reverse=True)


def reconcile_orphaned_active_jobs() -> None:
    if not settings.jobs_dir.exists():
        return
    for path in settings.jobs_dir.glob("*/*.json"):
        job = read_job_record(path)
        if job is None:
            continue
        if job.metadata.get("scheduler_managed"):
            continue
        if job.status not in {"queued", "running"}:
            continue
        job.status = "failed"
        job.progress = 0
        job.error = "服务重启后已清理未完成任务，请重新提交。"
        save_job(job)


def delete_job(user_key: str, job_id: str) -> bool:
    item = load_job(user_key, job_id)
    if not item:
        return False
    path = job_path(user_key, job_id)
    if path.exists():
        path.unlink()
    output_dir = user_dir(user_key) / job_id
    if output_dir.exists():
        shutil.rmtree(output_dir)
    return True


def settings_path(user_key: str) -> Path:
    return user_dir(user_key) / "settings.json"


def _load_settings_raw(user_key: str) -> dict:
    path = settings_path(user_key)
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def load_settings(user_key: str) -> dict:
    data = _load_settings_raw(user_key)
    language = data.get("language")
    return {"language": language if language in SUPPORTED_LANGUAGES else "auto"}


def save_settings(user_key: str, data: dict) -> dict:
    current = _load_settings_raw(user_key)
    language = data.get("language")
    if language in SUPPORTED_LANGUAGES:
        current["language"] = language
    settings_path(user_key).write_text(json.dumps(current, ensure_ascii=False, indent=2), encoding="utf-8")
    return load_settings(user_key)


def load_settings_file(user_key: str) -> dict:
    """读取用户 settings.json 原始内容（领域模块用，如 Immich 设置）。"""
    return _load_settings_raw(user_key)


def save_settings_file(user_key: str, data: dict) -> None:
    """整体写回用户 settings.json，与语言设置共用同一文档。"""
    settings_path(user_key).write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


def inputs_dir(user_key: str) -> Path:
    path = user_dir(user_key) / "inputs"
    path.mkdir(parents=True, exist_ok=True)
    return path


def save_input(user_key: str, filename: str, data: bytes) -> dict:
    """保存上传的参考图，返回列表条目。扩展名白名单外的文件抛 ValueError。"""
    suffix = Path(filename).suffix.lower()
    if suffix not in INPUT_EXTENSIONS:
        raise ValueError(f"unsupported image type: {suffix or '(none)'}, expect png/jpg/jpeg/webp")
    if len(data) > MAX_INPUT_BYTES:
        raise ValueError("image too large (max 20MB)")
    input_id = f"in_{datetime.utcnow().strftime('%Y%m%d_%H%M%S')}_{uuid.uuid4().hex[:6]}"
    stored = inputs_dir(user_key) / f"{input_id}{suffix}"
    stored.write_bytes(data)
    return {
        "input_id": input_id,
        "filename": filename,
        "size": len(data),
        "created_at": datetime.utcnow().isoformat(),
        "url": f"/api/v1/inputs/{input_id}",
    }


def list_inputs(user_key: str) -> list[dict]:
    result = []
    for path in sorted(inputs_dir(user_key).glob("in_*.*"), reverse=True):
        stat = path.stat()
        result.append({
            "input_id": path.stem,
            "filename": path.name,
            "size": stat.st_size,
            "created_at": datetime.utcfromtimestamp(stat.st_mtime).isoformat(),
            "url": f"/api/v1/inputs/{path.stem}",
        })
    return result


def input_path(user_key: str, input_id: str) -> Path | None:
    if not input_id.startswith("in_") or "/" in input_id or "\\" in input_id:
        return None
    for path in inputs_dir(user_key).glob(f"{input_id}.*"):
        return path
    return None


def delete_input(user_key: str, input_id: str) -> bool:
    path = input_path(user_key, input_id)
    if not path:
        return False
    path.unlink()
    return True

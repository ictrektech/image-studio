import asyncio
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import AsyncMock, patch

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from app.config import settings
from app.models import JobRecord
from app.routers import api
from app.services import generation
from app.services.storage import job_dir, job_path, load_job, save_job


def _job(job_id: str = "job_20261229_090000_abcdef01", status: str = "queued", metadata: dict | None = None) -> JobRecord:
    now = datetime.now(timezone.utc)
    return JobRecord(
        job_id=job_id,
        user_key="user",
        status=status,
        prompt="a cat",
        model_key="sd15",
        model_path="/models/sd15",
        width=512,
        height=512,
        steps=20,
        cfg_scale=7.0,
        sampler="euler_a",
        seed=42,
        batch_count=1,
        created_at=now,
        updated_at=now,
        metadata=metadata or {},
    )


class LocalCancelPersistenceTest(unittest.IsolatedAsyncioTestCase):
    def _patch_obj(self, target, name, value):
        p = patch.object(target, name, value)
        self.addCleanup(p.stop)
        return p.start()

    async def asyncSetUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self._patch_obj(settings, "data_dir", Path(self._tmp.name))
        self._patch_obj(generation, "_semaphore", asyncio.Semaphore(1))
        self._patch_obj(generation, "_router_semaphore", asyncio.Semaphore(1))
        self._patch_obj(generation, "_job_tasks", {})
        self._patch_obj(generation, "_job_processes", {})
        self.addCleanup(self._cleanup_tasks)

    def _cleanup_tasks(self):
        for task in list(generation._job_tasks.values()):
            if not task.done():
                task.cancel()

    async def test_cancel_queued_task_writes_failed_and_cancelled_flag(self):
        job = _job()
        save_job(job)
        blocker = asyncio.Event()

        async def hold_semaphore():
            async with generation._semaphore:
                await blocker.wait()

        with patch.object(generation, "get_model_def", return_value={"runtime": {"mode": "image"}}):
            holder = asyncio.create_task(hold_semaphore())
            await asyncio.sleep(0.01)
            task = asyncio.create_task(generation.run_job(job))
            generation._job_tasks[(job.user_key, job.job_id)] = task
            await asyncio.sleep(0.01)
            self.assertTrue(await generation.cancel_job("user", job.job_id))
            blocker.set()
            await holder

        stored = load_job("user", job.job_id)
        self.assertIsNotNone(stored)
        self.assertEqual(stored.status, "failed")
        self.assertEqual(stored.error, "任务已取消")
        self.assertIs(stored.metadata.get("cancelled"), True)
        self.assertTrue(task.done())

    async def test_cancel_running_task_writes_cancelled_flag(self):
        job = _job()
        save_job(job)
        started = asyncio.Event()

        async def fake_sd(*args, **kwargs):
            started.set()
            await asyncio.Event().wait()
            return None

        with patch.object(generation, "get_model_def", return_value={"runtime": {"mode": "image"}}), \
                patch.object(generation.shutil, "which", return_value="/usr/bin/sd-cli"), \
                patch.object(generation, "run_sd_cpp", side_effect=fake_sd):
            task = asyncio.create_task(generation.run_job(job))
            generation._job_tasks[(job.user_key, job.job_id)] = task
            await asyncio.wait_for(started.wait(), timeout=2)
            self.assertEqual(load_job("user", job.job_id).status, "running")
            self.assertTrue(await generation.cancel_job("user", job.job_id))

        stored = load_job("user", job.job_id)
        self.assertEqual(stored.status, "failed")
        self.assertIs(stored.metadata.get("cancelled"), True)

    async def test_non_user_task_cancellation_does_not_set_user_flag(self):
        job = _job()
        save_job(job)
        started = asyncio.Event()

        async def fake_sd(*args, **kwargs):
            started.set()
            await asyncio.Event().wait()
            return None

        with patch.object(generation, "get_model_def", return_value={"runtime": {"mode": "image"}}), \
                patch.object(generation.shutil, "which", return_value="/usr/bin/sd-cli"), \
                patch.object(generation, "run_sd_cpp", side_effect=fake_sd):
            task = asyncio.create_task(generation.run_job(job))
            generation._job_tasks[(job.user_key, job.job_id)] = task
            await asyncio.wait_for(started.wait(), timeout=2)
            task.cancel()
            await task

        stored = load_job("user", job.job_id)
        self.assertEqual(stored.status, "failed")
        self.assertNotIn("cancelled", stored.metadata)

    async def test_cancel_succeeded_job_is_noop(self):
        job = _job(status="succeeded")
        job.outputs = ["output.png"]
        save_job(job)
        self.assertTrue(await generation.cancel_job("user", job.job_id))
        stored = load_job("user", job.job_id)
        self.assertEqual(stored.status, "succeeded")
        self.assertNotIn("cancelled", stored.metadata)

    async def test_scheduler_cancel_confirmed_sets_user_flag_only(self):
        job = _job(metadata={"scheduler_managed": True, "scheduler_task_id": "t-1"})
        save_job(job)
        controller = AsyncMock(return_value={"status": "cancelled"})

        with patch("app.services.scheduler._controller", new=controller):
            self.assertTrue(await generation.cancel_job("user", job.job_id))

        stored = load_job("user", job.job_id)
        self.assertIs(stored.metadata.get("cancelled"), True)
        # 本地任务状态只由 _outbox 按控制器状态改写。
        self.assertEqual(stored.status, "queued")

    async def test_scheduler_cancel_racing_natural_failure_is_not_marked_cancelled(self):
        job = _job(metadata={"scheduler_managed": True, "scheduler_task_id": "t-1"})
        save_job(job)
        controller = AsyncMock(return_value={"status": "failed"})

        with patch("app.services.scheduler._controller", new=controller):
            self.assertTrue(await generation.cancel_job("user", job.job_id))

        stored = load_job("user", job.job_id)
        self.assertNotIn("cancelled", stored.metadata)
        self.assertEqual(stored.status, "queued")

    async def test_run_v_router_job_cancellation_persists_failed_without_user_flag(self):
        job = _job()
        save_job(job)
        started = asyncio.Event()

        async def fake_call(*args, **kwargs):
            started.set()
            await asyncio.Event().wait()
            return {}

        with patch.object(generation, "_v_router_endpoint_for_job", return_value="images/generations"), \
                patch.object(generation, "_call_v_router_generation", side_effect=fake_call):
            task = asyncio.create_task(generation.run_v_router_job(job))
            generation._job_tasks[(job.user_key, job.job_id)] = task
            await asyncio.wait_for(started.wait(), timeout=2)
            task.cancel()
            await task

        stored = load_job("user", job.job_id)
        self.assertEqual(stored.status, "failed")
        self.assertNotIn("cancelled", stored.metadata)

    async def test_scheduler_cancel_409_does_not_set_user_flag(self):
        job = _job(metadata={"scheduler_managed": True, "scheduler_task_id": "t-1"})
        save_job(job)
        with patch("app.services.scheduler.request_cancel", new=AsyncMock(side_effect=HTTPException(409, "任务尚未确认停止"))):
            with self.assertRaises(HTTPException) as ctx:
                await generation.cancel_job("user", job.job_id)
        self.assertEqual(ctx.exception.status_code, 409)
        self.assertNotIn("cancelled", load_job("user", job.job_id).metadata)


class CancelJobRouteTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        for target, kwargs in (
            ((settings, "data_dir"), {"new": Path(self._tmp.name)}),
            ((api, "current_user_key"), {"new": AsyncMock(return_value="user")}),
        ):
            p = patch.object(*target, **kwargs)
            self.addCleanup(p.stop)
            p.start()
        app = FastAPI()
        app.include_router(api.router)
        self.client = TestClient(app)

    def test_cancel_keeps_job_file_and_outputs(self):
        job = _job()
        save_job(job)
        out_dir = job_dir("user", job.job_id)
        out_dir.mkdir(parents=True, exist_ok=True)
        output = out_dir / "partial.png"
        output.write_bytes(b"png")

        resp = self.client.post(f"/api/v1/jobs/{job.job_id}/cancel")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.json()["status"], "failed")
        self.assertIs(resp.json()["metadata"].get("cancelled"), True)
        self.assertTrue(job_path("user", job.job_id).is_file())
        self.assertTrue(output.is_file())

    def test_cancel_missing_job_returns_404(self):
        resp = self.client.post("/api/v1/jobs/job_missing/cancel")
        self.assertEqual(resp.status_code, 404)

    def test_cancel_succeeded_job_keeps_succeeded(self):
        job = _job(status="succeeded")
        save_job(job)
        resp = self.client.post(f"/api/v1/jobs/{job.job_id}/cancel")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.json()["status"], "succeeded")
        self.assertNotIn("cancelled", resp.json()["metadata"])

    def test_only_queued_skips_running_job(self):
        job = _job(status="running")
        save_job(job)
        with patch.object(api, "cancel_job", new=AsyncMock(return_value=True)) as mock_cancel:
            resp = self.client.post(f"/api/v1/jobs/{job.job_id}/cancel?only_queued=true")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.json()["status"], "running")
        mock_cancel.assert_not_called()

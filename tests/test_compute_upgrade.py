import asyncio
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from fastapi import HTTPException

from app.config import settings
from app.models import JobRecord
from app.routers import compute

OLD_IMAGE = "registry.example.test/ictrek/image-studio-backend:thor_20261223"
NEW_IMAGE = "registry.example.test/ictrek/image-studio-backend:thor_20261223_qwen21"
LOCAL_CATALOG_IMAGE = "registry.example.test/ictrek/image-studio-backend:thor_20261217_weights94"


def _deployment_row(state="running", image=OLD_IMAGE, deployment_id="a" * 32):
    return {
        "id": deployment_id, "app_id": compute.APP_ID, "target_kind": "ssh", "target_id": "node-thor",
        "profile": "jetson-thor", "image": image, "state": state, "last_error": None,
        "endpoint": "http://worker.test:42000", "weight_reconfiguring": False,
        "config": {"mode": compute.WORKER_MODE, "profile": "thor"},
    }


class ComputeUpgradeTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.enterContext(patch.object(settings, "data_dir", Path(self._tmp.name)))
        self.enterContext(patch.object(settings, "scheduler_url", "http://scheduler.test/api/v1"))
        self.enterContext(patch.object(settings, "scheduler_token", "fixture-token"))
        self._clean_state()
        self.addCleanup(self._clean_state)

    def enterContext(self, cm):
        value = cm.__enter__()
        self.addCleanup(cm.__exit__, None, None, None)
        return value

    def _clean_state(self):
        compute._pending.clear()
        compute._changing.clear()
        compute._retry_after.clear()
        for task in list(compute._upgrade_tasks.values()):
            if not task.done():
                task.cancel()
        compute._upgrade_tasks.clear()
        compute._upgrading_targets.clear()
        compute._version_cache.clear()

    def _write_prep(self, deployment_id, model_id, record, *, registered=False):
        path = compute._preparation_path(deployment_id, model_id)
        compute._atomic(path, {"deployment_id": deployment_id, "model_id": model_id, **record})
        if registered:
            compute._atomic(path.with_suffix(".registered"), {"deployment_id": deployment_id, "model_id": model_id, **record})
        return path

    def test_targets_prefer_declared_images_from_grant_with_catalog_fallback(self):
        catalog = {"jetson-thor": {"image": LOCAL_CATALOG_IMAGE, "profile": "thor"}}
        grant = {
            "targets": [{"kind": "ssh", "id": "node-thor", "profile": "jetson-thor"}],
            "repositories": ["registry.example.test/ictrek/image-studio-backend"],
            "images": {"jetson-thor": NEW_IMAGE},
        }
        inventory = {"items": [{"id": "node-thor", "profile": "jetson-thor"}], "cluster_nodes": []}
        with (
            patch.dict("os.environ", {"IMAGE_STUDIO_BACKEND_IMAGES": json.dumps(catalog)}),
            patch.object(compute, "deployment_request", new=AsyncMock(return_value=grant)),
        ):
            targets = asyncio.run(compute._targets(None, inventory))
        self.assertEqual(targets[0]["image"], NEW_IMAGE)
        self.assertEqual(targets[0]["runtime_profile"], "thor")

        grant.pop("images")
        with (
            patch.dict("os.environ", {"IMAGE_STUDIO_BACKEND_IMAGES": json.dumps(catalog)}),
            patch.object(compute, "deployment_request", new=AsyncMock(return_value=grant)),
        ):
            targets = asyncio.run(compute._targets(None, inventory))
        self.assertEqual(targets[0]["image"], LOCAL_CATALOG_IMAGE)

    def test_successful_upgrade_deletes_polls_recreates_and_cleans_old_files(self):
        old = _deployment_row()
        old_prep = self._write_prep(old["id"], "sd-turbo", {"state": "registered"}, registered=True)
        old_prep.with_suffix(".disabled").write_text("{}")
        new_id = "b" * 32
        state = {"deleted": False, "polls": 0, "posted": []}
        grant = {
            "targets": [{"kind": "ssh", "id": "node-thor", "profile": "jetson-thor"}],
            "repositories": ["registry.example.test/ictrek/image-studio-backend"],
            "images": {"jetson-thor": NEW_IMAGE},
        }
        catalog = {"jetson-thor": {"image": LOCAL_CATALOG_IMAGE, "profile": "thor"}}

        async def fake_request(client, method, url, **kwargs):
            if url == "managed-nodes":
                return {"items": [{"id": "node-thor", "profile": "jetson-thor"}], "cluster_nodes": []}
            if url.startswith("backend-deployment-access/"):
                return grant
            if url == f"backend-deployments/{old['id']}":
                if method == "DELETE":
                    state["deleted"] = True
                    return {"id": old["id"], "state": "deleting"}
                state["polls"] += 1
                return _deployment_row(state="deleting" if state["polls"] < 2 else "removed")
            if url == "backend-deployments" and method == "POST":
                state["posted"].append(kwargs["json"])
                return _deployment_row(state="pending", image=NEW_IMAGE, deployment_id=new_id)
            raise AssertionError(f"unexpected request {method} {url}")

        async def run():
            with (
                patch.dict("os.environ", {"IMAGE_STUDIO_BACKEND_IMAGES": json.dumps(catalog)}),
                patch.object(compute, "deployment_request", side_effect=fake_request),
                patch.object(compute, "_UPGRADE_POLL_INTERVAL", 0),
            ):
                receipt = await compute.upgrade_backend(old["id"])
                self.assertEqual(receipt["state"], "running")
                task = compute._upgrade_tasks[old["id"]]
                await task

        asyncio.run(run())
        self.assertTrue(state["deleted"])
        self.assertGreaterEqual(state["polls"], 2)
        self.assertEqual(len(state["posted"]), 1)
        self.assertEqual(state["posted"][0]["image"], NEW_IMAGE)
        self.assertEqual(state["posted"][0]["config"]["app_version"], settings.app_version)
        self.assertNotEqual(state["posted"][0]["request_key"], "old-key")
        self.assertFalse(old_prep.exists())
        self.assertFalse(old_prep.with_suffix(".registered").exists())
        self.assertFalse(old_prep.with_suffix(".disabled").exists())
        saved = json.loads(compute._upgrade_path(old["id"]).read_text())
        self.assertEqual(saved["state"], "succeeded")
        self.assertEqual(saved["new_deployment_id"], new_id)
        self.assertIsNone(saved["error"])
        self.assertNotIn(old["id"], compute._changing)
        self.assertNotIn(old["id"], compute._upgrade_tasks)

    def test_upgrade_is_idempotent_when_image_already_matches(self):
        old = _deployment_row(image=NEW_IMAGE)
        grant = {
            "targets": [{"kind": "ssh", "id": "node-thor", "profile": "jetson-thor"}],
            "repositories": ["registry.example.test/ictrek/image-studio-backend"],
            "images": {"jetson-thor": NEW_IMAGE},
        }
        calls = []

        async def fake_request(client, method, url, **kwargs):
            calls.append((method, url))
            if url == "managed-nodes":
                return {"items": [{"id": "node-thor", "profile": "jetson-thor"}]}
            if url.startswith("backend-deployment-access/"):
                return grant
            if url == f"backend-deployments/{old['id']}":
                return old
            raise AssertionError(f"unexpected {method} {url}")

        catalog = {"jetson-thor": {"image": NEW_IMAGE, "profile": "thor"}}
        with (
            patch.dict("os.environ", {"IMAGE_STUDIO_BACKEND_IMAGES": json.dumps(catalog)}),
            patch.object(compute, "deployment_request", side_effect=fake_request),
        ):
            result = asyncio.run(compute.upgrade_backend(old["id"]))
        self.assertEqual(result["state"], "succeeded")
        self.assertFalse(any(m == "DELETE" for m, _ in calls))
        self.assertFalse(any(m == "POST" for m, _ in calls))
        self.assertNotIn(old["id"], compute._changing)

    def test_upgrade_active_tasks_failure_keeps_old_deployment_and_records_error(self):
        old = _deployment_row()
        posted = []

        async def fake_request(client, method, url, **kwargs):
            if method == "DELETE":
                raise HTTPException(409, "BACKEND_TASKS_ACTIVE")
            if method == "POST":
                posted.append(kwargs)
            raise AssertionError(f"unexpected {method} {url}")

        with (
            patch.object(compute, "deployment_request", side_effect=fake_request),
            patch.object(compute, "_targets", new=AsyncMock(return_value=[{
                "kind": "ssh", "node_id": "node-thor", "profile": "jetson-thor", "runtime_profile": "thor", "image": NEW_IMAGE,
            }])),
        ):
            async def run():
                with patch.object(compute, "_worker_deployment", new=AsyncMock(return_value=old)):
                    await compute.upgrade_backend(old["id"])
                    await compute._upgrade_tasks[old["id"]]
            asyncio.run(run())

        self.assertEqual(posted, [])
        saved = json.loads(compute._upgrade_path(old["id"]).read_text())
        self.assertEqual(saved["state"], "failed")
        self.assertEqual(saved["error"], "BACKEND_TASKS_ACTIVE")
        self.assertNotIn(old["id"], compute._changing)

    def test_upgrade_delete_timeout_marks_failed_without_creating_new(self):
        old = _deployment_row()
        calls = []

        async def fake_request(client, method, url, **kwargs):
            calls.append(method)
            if method == "DELETE":
                return {"id": old["id"], "state": "deleting"}
            if method == "GET":
                return _deployment_row(state="deleting")
            raise AssertionError(f"unexpected {method} {url}")

        with (
            patch.object(compute, "deployment_request", side_effect=fake_request),
            patch.object(compute, "_UPGRADE_DELETE_TIMEOUT", 0),
            patch.object(compute, "_UPGRADE_POLL_INTERVAL", 0),
            patch.object(compute, "_cancel_preparations", new=AsyncMock()),
        ):
            record = {
                "deployment_id": old["id"], "target_kind": "ssh", "target_id": "node-thor",
                "state": "running", "phase": "deleting", "new_deployment_id": None, "error": None,
            }
            target = {"kind": "ssh", "node_id": "node-thor", "runtime_profile": "thor", "image": NEW_IMAGE}
            with patch.object(compute, "deployment_client", side_effect=lambda: _NullAsyncClient()):
                asyncio.run(compute._run_upgrade(old["id"], target, old))
        saved = json.loads(compute._upgrade_path(old["id"]).read_text())
        self.assertEqual(saved["state"], "failed")
        self.assertEqual(saved["error"], "COMPUTE_UPGRADE_DELETE_TIMEOUT")
        self.assertEqual(calls.count("POST"), 0)

    def test_overview_heals_stale_failed_preparation_and_marks_orphaned_upgrade(self):
        old = _deployment_row()
        prep = self._write_prep(old["id"], "sd15@q4_0", {
            "state": "failed", "phase": "source_check", "error": "BACKEND_STATE_CONFLICT",
            "received_bytes": 1, "total_bytes": 1,
        }, registered=True)
        compute._atomic(prep.with_suffix(".registered"), {
            "deployment_id": old["id"], "model_id": "sd15@q4_0", "state": "registered",
            "executor_id": "exec-old", "node_id": "node-thor", "weight_source": "shared",
        })
        orphan_dep = "c" * 32
        compute._atomic(compute._upgrade_path(orphan_dep), {
            "deployment_id": orphan_dep, "target_kind": "ssh", "target_id": "node-thor",
            "state": "running", "phase": "deleting", "new_deployment_id": None, "error": None,
        })
        grant = {
            "targets": [], "repositories": [], "images": {},
        }
        catalog = {"jetson-thor": {"image": NEW_IMAGE, "profile": "thor"}}

        async def fake_request(client, method, url, **kwargs):
            if url == "managed-nodes":
                return {"items": [], "cluster_nodes": []}
            if url.startswith("backend-deployment-access/"):
                return grant
            if url == "backend-deployments":
                return {"items": [old]}
            if url.endswith("/models"):
                return {"items": [{"model_id": "sd15@q4_0", "executor_id": "exec-ready"}]}
            raise AssertionError(url)

        with (
            patch.dict("os.environ", {"IMAGE_STUDIO_BACKEND_IMAGES": json.dumps(catalog)}),
            patch.object(compute, "deployment_request", side_effect=fake_request),
            patch.object(compute, "_worker_app_version", new=AsyncMock(return_value=None)),
        ):
            overview = asyncio.run(compute.compute_overview())

        healed = next(p for p in overview["preparations"] if p["model_id"] == "sd15@q4_0")
        self.assertEqual(healed["state"], "registered")
        self.assertIsNone(healed["error"])
        self.assertIsNone(healed["phase"])
        self.assertEqual(healed["executor_id"], "exec-ready")
        disk = json.loads(prep.read_text())
        self.assertEqual(disk["state"], "registered")
        orphan = next(u for u in overview["upgrades"] if u["deployment_id"] == orphan_dep)
        self.assertEqual(orphan["state"], "failed")
        self.assertEqual(orphan["error"], "COMPUTE_UPGRADE_INTERRUPTED")

    def test_overview_does_not_treat_stopped_deployment_as_ready(self):
        stopped = _deployment_row(state="stopped")
        self._write_prep(stopped["id"], "sd-turbo", {"state": "registered", "phase": None}, registered=True)
        catalog = {"jetson-thor": {"image": NEW_IMAGE, "profile": "thor"}}
        grant = {"targets": [], "repositories": [], "images": {}}
        model_calls = []

        async def fake_request(client, method, url, **kwargs):
            if url == "managed-nodes":
                return {"items": [], "cluster_nodes": []}
            if url.startswith("backend-deployment-access/"):
                return grant
            if url == "backend-deployments":
                return {"items": [stopped]}
            if url.endswith("/models"):
                model_calls.append(url)
                return {"items": [{"model_id": "sd-turbo", "executor_id": "exec-1"}]}
            raise AssertionError(url)

        with (
            patch.dict("os.environ", {"IMAGE_STUDIO_BACKEND_IMAGES": json.dumps(catalog)}),
            patch.object(compute, "deployment_request", side_effect=fake_request),
            patch.object(compute, "_worker_app_version", new=AsyncMock(return_value=None)),
        ):
            overview = asyncio.run(compute.compute_overview())
        self.assertEqual(model_calls, [])
        self.assertEqual(overview["preparations"][0]["state"], "interrupted")

    def test_prepare_classifies_state_conflict_by_live_deployment_state(self):
        for not_ready, expected in ((True, "waiting_agent"), (False, "failed")):
            with self.subTest(not_ready=not_ready), tempfile.TemporaryDirectory() as directory:
                path = Path(directory) / "r.json"
                record = {"deployment_id": "a" * 32, "model_id": "sd-turbo", "state": "transferring", "received_bytes": 0, "total_bytes": 0}
                with (
                    patch.object(compute, "sync_weights", new=AsyncMock(side_effect=HTTPException(409, "BACKEND_STATE_CONFLICT"))),
                    patch.object(compute, "_deployment_not_ready", new=AsyncMock(return_value=not_ready)),
                    patch.object(compute, "monotonic", return_value=10),
                ):
                    asyncio.run(compute._prepare(path, record, compute.PrepareModelRequest(model_key="sd-turbo"), allow_target_download=True))
                saved = json.loads(path.read_text())
                self.assertEqual(saved["state"], expected)
                self.assertIsNone(saved.get("phase"))

    def test_manual_enqueue_clears_retry_cooldown(self):
        dep = _deployment_row()
        key = (dep["id"], "sd-turbo")
        compute._retry_after[key] = compute.monotonic() + 120
        async def run():
            fake_task = asyncio.create_task(asyncio.sleep(0.01))
            try:
                def fake_create_task(coro):
                    coro.close()
                    return fake_task
                with (
                    patch.object(compute, "_atomic"),
                    patch("asyncio.create_task", side_effect=fake_create_task),
                ):
                    compute._enqueue(dep, compute.PrepareModelRequest(model_key="sd-turbo"), automatic=False)
                self.assertNotIn(key, compute._retry_after)
            finally:
                compute._pending.pop(key, None)
                fake_task.cancel()
        asyncio.run(run())

    def test_reconcile_skips_non_running_or_error_and_avoids_head_of_line_blocking(self):
        dep = _deployment_row()
        bad_dep = {**_deployment_row(deployment_id="d" * 32, state="stopped")}
        error_dep = {**_deployment_row(deployment_id="e" * 32), "last_error": "BACKEND_IMAGE_PULL_FAILED"}
        # 给第一个候选模型设置冷却，第二个不应被队头阻塞
        first_key = (dep["id"], "sd-turbo")
        compute._retry_after[first_key] = compute.monotonic() + 120
        enqueued = []

        fake_model_1 = type("M", (), {"key": "sd-turbo", "variants": []})()
        fake_model_2 = type("M", (), {"key": "sd15", "variants": []})()

        async def fake_request(client, method, url, **kwargs):
            if url == "backend-deployments":
                return {"items": [dep, bad_dep, error_dep]}
            if url.endswith("/model-hub"):
                return {"state": "ready", "weight_transport": "nfs", "configured_transport": "nfs"}
            if url.endswith("/models"):
                return {"items": []}
            raise AssertionError(url)


        # 用真实 _schedule_model 验证冷却中的模型被跳过且不阻塞后续模型
        real_enqueued = []

        def fake_enqueue(deployment, payload, **kwargs):
            real_enqueued.append(payload.model_key)
            compute._pending[(deployment["id"], payload.model_key)] = object()
            return {}

        with (
            patch.object(compute, "deployment_request", side_effect=fake_request),
            patch.object(compute, "list_model_defs", return_value=[fake_model_1, fake_model_2]),
            patch.object(compute, "_enqueue", side_effect=fake_enqueue),
            patch.object(compute, "bundle_revision", return_value="rev"),
        ):
            # 清掉 _pending 以便 _schedule_model 不拦截 fake_enqueue 结果
            for k in list(compute._pending):
                compute._pending.pop(k, None)
            asyncio.run(compute._reconcile())
        self.assertEqual(real_enqueued, ["sd15"])


class _NullAsyncClient:
    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        return False


class ComputeUpgradeRouteTests(unittest.TestCase):
    def test_upgrade_http_route_returns_202_not_captured_by_action_route(self):
        compute._upgrading_targets.clear()
        compute._changing.clear()
        compute._upgrade_tasks.clear()
        from fastapi import FastAPI
        from fastapi.testclient import TestClient

        app = FastAPI()
        app.include_router(compute.router)
        app.dependency_overrides[compute.require_compute_admin] = lambda: None
        deployment_id = "a" * 32
        old = _deployment_row(image=NEW_IMAGE)
        grant = {
            "targets": [{"kind": "ssh", "id": "node-thor", "profile": "jetson-thor"}],
            "repositories": ["registry.example.test/ictrek/image-studio-backend"],
            "images": {"jetson-thor": NEW_IMAGE},
        }
        catalog = {"jetson-thor": {"image": NEW_IMAGE, "profile": "thor"}}

        async def fake_request(client, method, url, **kwargs):
            if url == f"backend-deployments/{deployment_id}":
                return old
            if url == "managed-nodes":
                return {"items": [{"id": "node-thor", "profile": "jetson-thor"}]}
            if url.startswith("backend-deployment-access/"):
                return grant
            raise AssertionError(url)

        with (
            tempfile.TemporaryDirectory() as directory,
            patch.object(settings, "data_dir", Path(directory)),
            patch.object(settings, "scheduler_url", "http://scheduler.test/api/v1"),
            patch.object(settings, "scheduler_token", "token"),
            patch.dict("os.environ", {"IMAGE_STUDIO_BACKEND_IMAGES": json.dumps(catalog)}),
            patch.object(compute, "deployment_request", side_effect=fake_request),
            TestClient(app) as client,
        ):
            resp = client.post(f"/api/v1/compute/deployments/{deployment_id}/upgrade")
            self.assertEqual(resp.status_code, 202, resp.text)
            self.assertEqual(resp.json()["state"], "succeeded")
            self.assertEqual(compute._upgrade_tasks, {})


class ComputeAppVersionTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        for patcher in (
            patch.object(settings, "data_dir", Path(self._tmp.name)),
            patch.object(settings, "scheduler_url", "http://scheduler.test/api/v1"),
            patch.object(settings, "scheduler_token", "token"),
        ):
            value = patcher.start()
            self.addCleanup(patcher.stop)
        compute._upgrading_targets.clear()
        compute._upgrade_tasks.clear()
        compute._version_cache.clear()

    def test_same_image_uses_local_app_version_without_http_probe(self):
        with (
            patch.object(settings, "app_version", "0.0.97"),
            patch.object(compute, "_worker_app_version", new=AsyncMock()) as probe,
        ):
            value = asyncio.run(compute._deployment_app_version(
                _deployment_row(image=NEW_IMAGE), NEW_IMAGE,
            ))
        self.assertEqual(value, "0.0.97")
        probe.assert_not_awaited()

    def test_old_image_reads_version_from_worker_health_and_caches(self):
        compute._version_cache.clear()
        calls = []

        class FakeResponse:
            is_success = True

            def json(self):
                return {"status": "ok", "version": "0.0.96"}

        class FakeClient:
            async def __aenter__(self):
                return self

            async def __aexit__(self, *args):
                return False

            async def get(self, url):
                calls.append(url)
                return FakeResponse()

        with patch.object(compute.httpx, "AsyncClient", return_value=FakeClient()):
            first = asyncio.run(compute._worker_app_version("http://worker.test:42000"))
            second = asyncio.run(compute._worker_app_version("http://worker.test:42000"))
        self.assertEqual(first, "0.0.96")
        self.assertEqual(second, "0.0.96")
        self.assertEqual(len(calls), 1)

    def test_worker_health_version_ignores_zero_placeholder_and_reads_config_version(self):
        import base64
        from app import worker as worker_module

        for health_version, expected in (("0.0.0", None), ("0.0.97", "0.0.97")):
            compute._version_cache.clear()

            class FakeResponse:
                is_success = True

                def json(self):
                    return {"status": "ok", "version": health_version}

            class FakeClient:
                async def __aenter__(self):
                    return self

                async def __aexit__(self, *args):
                    return False

                async def get(self, url):
                    return FakeResponse()

            with patch.object(compute.httpx, "AsyncClient", return_value=FakeClient()):
                self.assertEqual(asyncio.run(compute._worker_app_version("http://w.test")), expected)

        encoded = base64.b64encode(json.dumps({
            "mode": worker_module.WORKER_MODE, "profile": "thor", "app_version": "0.0.98",
        }).encode()).decode()
        original_version = settings.app_version
        import inspect
        with patch.dict("os.environ", {"V_SCHEDULER_BACKEND_CONFIG_B64": encoded}):
            worker_app = worker_module.deployed_worker()
            try:
                self.assertEqual(settings.app_version, "0.0.98")
                self.assertIsNotNone(worker_app)
                route = next(r for r in worker_app.routes if getattr(r, "path", None) == "/health")
                health_result = asyncio.run(route.endpoint()) if inspect.iscoroutinefunction(route.endpoint) else route.endpoint()
                self.assertEqual(health_result["version"], "0.0.98")
            finally:
                settings.app_version = original_version

    def test_deploy_and_second_upgrade_rejected_for_target_while_upgrading(self):
        old = _deployment_row()
        catalog = {"jetson-thor": {"image": NEW_IMAGE, "profile": "thor"}}
        grant = {
            "targets": [{"kind": "ssh", "id": "node-thor", "profile": "jetson-thor"}],
            "repositories": ["registry.example.test/ictrek/image-studio-backend"],
            "images": {"jetson-thor": NEW_IMAGE},
        }
        calls = []

        async def fake_request(client, method, url, **kwargs):
            calls.append((method, url))
            if url == f"backend-deployments/{old['id']}":
                return old
            if url == "managed-nodes":
                return {"items": [{"id": "node-thor", "profile": "jetson-thor"}]}
            if url.startswith("backend-deployment-access/"):
                return grant
            if method == "POST":
                return {"id": "f" * 32, "state": "pending"}
            raise AssertionError(f"unexpected {method} {url}")

        async def run():
            with (
                patch.dict("os.environ", {"IMAGE_STUDIO_BACKEND_IMAGES": json.dumps(catalog)}),
                patch.object(settings, "scheduler_url", "http://scheduler.test/api/v1"),
                patch.object(settings, "scheduler_token", "token"),
                patch.object(compute, "deployment_request", side_effect=fake_request),
            ):
                first = await compute.upgrade_backend(old["id"])
                self.assertEqual(first["state"], "running")
                with self.assertRaises(HTTPException) as second_err:
                    await compute.upgrade_backend(old["id"])
                self.assertEqual(second_err.exception.detail, "COMPUTE_UPGRADE_BUSY")

                with self.assertRaises(HTTPException) as deploy_err:
                    await compute.deploy_backend(compute.DeployRequest(kind="ssh", node_id="node-thor", request_key="manual-1"))
                self.assertEqual(deploy_err.exception.detail, "COMPUTE_UPGRADE_BUSY")

                # 停机取消后台升级任务并落盘中断状态
                await compute.stop_reconciliation()
            saved = json.loads(compute._upgrade_path(old["id"]).read_text())
            self.assertEqual(saved["state"], "failed")
            self.assertEqual(saved["error"], "COMPUTE_UPGRADE_INTERRUPTED")
            self.assertEqual(compute._upgrading_targets, set())
            self.assertEqual(compute._upgrade_tasks, {})
            self.assertFalse(any(m == "POST" and u == "backend-deployments" for m, u in calls))

        asyncio.run(run())


class ComputeRegistrationReconcileTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        for patcher in (
            patch.object(settings, "data_dir", Path(self._tmp.name)),
            patch.object(settings, "scheduler_url", "http://scheduler.test/api/v1"),
            patch.object(settings, "scheduler_token", "token"),
        ):
            value = patcher.start()
            self.addCleanup(patcher.stop)
        compute._pending.clear()
        compute._changing.clear()
        compute._retry_after.clear()
        compute._upgrading_targets.clear()
        compute._upgrade_tasks.clear()
        compute._version_cache.clear()

    def test_overview_and_placements_rebuild_registration_from_controller_binding(self):
        from fastapi import FastAPI
        from fastapi.testclient import TestClient

        deployment_id = "c" * 32
        dep = {
            "id": deployment_id, "app_id": compute.APP_ID, "target_kind": "ssh", "target_id": "node-thor",
            "profile": "thor", "image": "registry.example.test/ictrek/image-studio-backend:thor_20261223",
            "state": "running", "last_error": None, "endpoint": "http://worker.test", "weight_reconfiguring": False,
            "config": {"mode": compute.WORKER_MODE, "profile": "thor"},
        }
        compute._atomic(compute._preparation_path(deployment_id, "sd-turbo"), {
            "deployment_id": deployment_id, "model_id": "sd-turbo", "state": "failed", "phase": "source_check",
            "error": "BACKEND_MODEL_BINDING_CONFLICT", "executor_id": None, "node_id": "compute-thor",
            "runtime_profile": "thor", "source_revision": "rev-1", "weight_source": "shared",
            "received_bytes": 0, "total_bytes": 0,
        })

        async def fake_request(client, method, url, **kwargs):
            if url == "managed-nodes":
                return {"items": [], "cluster_nodes": []}
            if url.startswith("backend-deployment-access/"):
                return {"targets": [], "repositories": [], "images": {}}
            if url == "backend-deployments":
                return {"items": [dep]}
            if url == f"backend-deployments/{deployment_id}/models":
                return {"items": [{"model_id": "sd-turbo", "executor_id": "exec-new",
                                   "node_id": "compute-thor", "profile": "thor"}]}
            raise AssertionError(url)

        catalog = {"jetson-thor": {"image": dep["image"], "profile": "thor"}}
        with (
            patch.dict("os.environ", {"IMAGE_STUDIO_BACKEND_IMAGES": json.dumps(catalog)}),
            patch.object(compute, "deployment_request", side_effect=fake_request),
            patch.object(compute, "_worker_app_version", new=AsyncMock(return_value=None)),
        ):
            overview = asyncio.run(compute.compute_overview())
            prepared = next(p for p in overview["preparations"] if p["model_id"] == "sd-turbo")
            self.assertEqual(prepared["state"], "registered")
            self.assertIsNone(prepared["error"])

            registered_path = compute._preparation_path(deployment_id, "sd-turbo").with_suffix(".registered")
            saved = json.loads(registered_path.read_text())
            self.assertEqual(saved["executor_id"], "exec-new")
            self.assertEqual(saved["source_revision"], "rev-1")
            self.assertEqual(saved["weight_source"], "shared")
            self.assertEqual(saved["runtime_profile"], "thor")
            self.assertEqual(saved["model_parameters"], {"policy": "direct"})
            self.assertEqual(saved["model_limits"], {})

            app = FastAPI()
            app.include_router(compute.placement_router)
            with (
                patch("app.services.session.verify_vos_identity", new=AsyncMock(return_value=True)),
                TestClient(app) as client,
            ):
                resp = client.get("/api/v1/compute/placements", headers={"Authorization": "Bearer vos"})
            self.assertEqual(resp.status_code, 200, resp.text)
            self.assertEqual(len(resp.json()), 1)
            self.assertEqual(resp.json()[0]["deployment_id"], deployment_id)
            self.assertEqual(resp.json()[0]["executor_id"], "exec-new")
            self.assertIsNone(resp.json()[0]["has_reference"])

    def test_reconcile_inherits_calibration_from_same_node_and_profile(self):
        from app.services.scheduler import RUNTIME_PARAMETER_FIELDS, validate_remote_job

        old_deployment = "a" * 32
        deployment_id = "c" * 32
        limits = {
            "width": 1024, "height": 1024, "steps": 50, "batch_count": 1,
            "video_frames": 0, "prompt_characters": 4000, "negative_prompt_characters": 4000,
            "hires_width": 0, "hires_height": 0, "hires_steps": 0, "reference_allowed": True,
        }
        compute._atomic(compute._preparation_path(old_deployment, "sd-turbo").with_suffix(".registered"), {
            "deployment_id": old_deployment, "model_id": "sd-turbo", "state": "registered",
            "executor_id": "exec-old", "node_id": "compute-thor", "runtime_profile": "thor",
            "model_limits": limits, "model_parameters": {"policy": "application"},
        })
        compute._atomic(compute._preparation_path(deployment_id, "sd-turbo"), {
            "deployment_id": deployment_id, "model_id": "sd-turbo", "state": "failed",
            "error": "BACKEND_MODEL_BINDING_CONFLICT", "node_id": "thor", "runtime_profile": "thor",
            "model_limits": {}, "model_parameters": {},
        })
        dep = {"id": deployment_id, "target_id": "thor", "config": {"profile": "thor"}}
        compute._reconcile_registrations({deployment_id: {"sd-turbo": "exec-new"}}, [dep])

        saved = json.loads(compute._preparation_path(deployment_id, "sd-turbo").with_suffix(".registered").read_text())
        self.assertEqual(saved["executor_id"], "exec-new")
        self.assertEqual(saved["model_parameters"], {"policy": "application"})
        self.assertEqual(saved["model_limits"], limits)

        job = SimpleNamespace(
            metadata={}, prompt="a cup", negative_prompt="", width=512, height=512,
            steps=10, batch_count=1, video_frames=0, hires=False, hires_width=0,
            hires_height=0, hires_steps=0, init_input_id=None, init_job_id=None,
            **{field: JobRecord.model_fields[field].default for field in RUNTIME_PARAMETER_FIELDS},
        )
        validate_remote_job(job, saved["model_limits"], saved["model_parameters"])

    def test_reconcile_repairs_existing_binding_with_empty_calibration(self):
        deployment_id = "e" * 32
        path = compute._preparation_path(deployment_id, "sd-turbo")
        broken = {
            "deployment_id": deployment_id, "model_id": "sd-turbo", "state": "registered",
            "executor_id": "exec-new", "node_id": "thor", "runtime_profile": "thor",
            "model_limits": {}, "model_parameters": {},
        }
        compute._atomic(path.with_suffix(".registered"), broken)
        compute._atomic(path, {**broken, "state": "failed", "error": "BACKEND_MODEL_BINDING_CONFLICT"})

        compute._reconcile_registrations({deployment_id: {"sd-turbo": "exec-new"}}, [])

        registered = json.loads(path.with_suffix(".registered").read_text())
        current = json.loads(path.read_text())
        self.assertEqual(registered["model_parameters"], {"policy": "direct"})
        self.assertEqual(current["model_parameters"], {"policy": "direct"})
        self.assertEqual(current["state"], "registered")

    def test_schedule_model_skips_bound_binding_and_respects_disabled(self):
        deployment_id = "d" * 32
        dep = {"id": deployment_id}
        path = compute._preparation_path(deployment_id, "sd-turbo")
        compute._atomic(path.with_suffix(".registered"), {
            "deployment_id": deployment_id, "model_id": "sd-turbo", "state": "registered",
            "executor_id": "exec-new", "source_revision": "outdated-revision",
        })
        with (
            patch.object(compute, "_enqueue") as enqueue,
            patch.object(compute, "bundle_revision", return_value="rev-now"),
        ):
            self.assertFalse(compute._schedule_model(dep, {"sd-turbo": "exec-new"}, "nfs", {}, "sd-turbo", ""))
            enqueue.assert_not_called()
            self.assertTrue(compute._schedule_model(dep, {"sd-turbo": "exec-old"}, "nfs", {}, "sd-turbo", ""))
            enqueue.assert_called_once()

        compute._atomic(path.with_suffix(".disabled"), {"model_id": "sd-turbo"})
        compute._reconcile_registrations({deployment_id: {"sd-turbo": "exec-other"}}, [dep])
        self.assertEqual(json.loads(path.with_suffix(".registered").read_text())["executor_id"], "exec-new")


if __name__ == "__main__":
    unittest.main()

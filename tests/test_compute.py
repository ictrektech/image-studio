import asyncio
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import ANY, AsyncMock, patch

import httpx
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from app.config import settings
from app.routers import compute
from app.services.weight_sync import TargetNotReady


class ComputeTests(unittest.TestCase):
    def test_preparation_persists_progress_below_one_percent(self):
        with tempfile.TemporaryDirectory() as directory:
            receipt = Path(directory) / "progress.json"
            record = {
                "deployment_id": "a" * 32, "model_id": "sd-turbo", "state": "transferring",
                "phase": "source_check", "received_bytes": 0, "total_bytes": 0,
            }

            async def sync(deployment_id, model_key, variant, progress, **kwargs):
                progress("copying", 0, 5_000_000_000)
                progress("copying", 1_048_576, 5_000_000_000)
                self.assertEqual(json.loads(receipt.read_text())["received_bytes"], 0)
                progress("copying", 2_097_152, 5_000_000_000)
                self.assertEqual(json.loads(receipt.read_text())["received_bytes"], 2_097_152)
                raise HTTPException(503, "COMPUTE_SCHEDULER_UNAVAILABLE")

            with (
                patch.object(compute, "sync_weights", side_effect=sync),
                patch.object(compute, "monotonic", side_effect=[10, 10.5, 11.5, 11.5]),
            ):
                asyncio.run(compute._prepare(receipt, record, compute.PrepareModelRequest(model_key="sd-turbo"),
                                             allow_target_download=True))
            self.assertEqual(json.loads(receipt.read_text())["state"], "failed")

    def test_target_not_ready_waits_and_keeps_verified_transfer(self):
        with tempfile.TemporaryDirectory() as directory:
            receipt = Path(directory) / "waiting.json"
            record = {
                "deployment_id": "a" * 32, "model_id": "sd-turbo", "state": "transferring",
                "phase": "registering", "received_bytes": 10, "total_bytes": 10,
            }
            error = TargetNotReady("b" * 64, "shared")
            with (
                patch.object(compute, "sync_weights", new=AsyncMock(side_effect=error)),
                patch.object(compute, "monotonic", return_value=10),
            ):
                asyncio.run(compute._prepare(receipt, record, compute.PrepareModelRequest(model_key="sd-turbo"),
                                             allow_target_download=True))
            saved = json.loads(receipt.read_text())
            self.assertEqual(saved["state"], "waiting_agent")
            self.assertEqual(saved["error"], "BACKEND_EXECUTOR_TARGET_NOT_READY")
            self.assertEqual(saved["transfer_id"], "b" * 64)
            self.assertEqual(saved["weight_source"], "shared")
            self.assertIsNone(saved["phase"])

    def test_cancelled_preparation_is_marked_interrupted(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "cancelled.json"
            record = {
                "deployment_id": "a" * 32, "model_id": "sd-turbo", "state": "transferring",
                "phase": "target_check", "received_bytes": 0, "total_bytes": 1,
            }
            async def run():
                started = asyncio.Event()
                async def wait(deployment_id, model_key, variant, progress, **kwargs):
                    started.set()
                    await asyncio.Event().wait()
                with patch.object(compute, "sync_weights", side_effect=wait):
                    task = asyncio.create_task(compute._prepare(
                        path, record, compute.PrepareModelRequest(model_key="sd-turbo"),
                        allow_target_download=True,
                    ))
                    await started.wait()
                    compute._pending[("a" * 32, "sd-turbo")] = task
                    await compute._cancel_preparations("a" * 32)
                self.assertTrue(task.cancelled())
            asyncio.run(run())
            saved = json.loads(path.read_text())
            self.assertEqual(saved["state"], "interrupted")
            self.assertEqual(saved["phase"], None)
            self.assertEqual(saved["error"], "COMPUTE_PREPARATION_CANCELLED")
            self.assertNotIn(("a" * 32, "sd-turbo"), compute._pending)

    def test_reconcile_skips_deployment_when_compute_agent_not_ready(self):
        deployment_id = "a" * 32
        deployment = {
            "id": deployment_id, "app_id": compute.APP_ID, "config": {"mode": compute.WORKER_MODE},
            "endpoint": "http://worker.test", "weight_reconfiguring": False,
            "compute_agent": {"node_id": "voice", "state": "failed", "last_error": "NODE_REVOKED"},
        }
        with (
            tempfile.TemporaryDirectory() as directory,
            patch.object(settings, "data_dir", Path(directory)),
            patch.object(settings, "scheduler_url", "http://scheduler.test/api/v1"),
            patch.object(settings, "scheduler_token", "fixture-service"),
            patch.object(compute, "deployment_request", new=AsyncMock(
                return_value={"items": [deployment]},
            )) as upstream,
        ):
            asyncio.run(compute._reconcile())
            upstream.assert_awaited_once_with(ANY, "GET", "backend-deployments")
            preparations = Path(directory, "compute", "preparations")
            self.assertEqual(list(preparations.glob("*.json")) if preparations.exists() else [], [])

    def test_waiting_preparation_retries_registration_without_copying_again(self):
        with tempfile.TemporaryDirectory() as directory:
            receipt = Path(directory) / "waiting.json"
            record = {
                "deployment_id": "a" * 32, "model_id": "sd-turbo", "state": "transferring",
                "phase": "registering", "received_bytes": 10, "total_bytes": 10,
                "transfer_id": "c" * 64, "weight_source": "local",
            }
            result = {
                "executor_id": "executor", "node_id": "node", "transfer_id": "c" * 64,
                "weight_source": "local", "model_limits": {}, "model_parameters": {"policy": "direct"},
            }
            with (
                patch.object(compute, "register_prepared", new=AsyncMock(return_value=result)) as register,
                patch.object(compute, "sync_weights", new=AsyncMock()) as sync,
            ):
                asyncio.run(compute._prepare(receipt, record, compute.PrepareModelRequest(model_key="sd-turbo"),
                                             allow_target_download=True))
            register.assert_awaited_once_with("a" * 32, "sd-turbo", "c" * 64, "local")
            sync.assert_not_awaited()
            saved = json.loads(receipt.read_text())
            self.assertEqual(saved["state"], "registered")
            self.assertEqual(saved["executor_id"], "executor")

    def test_delete_remote_model_clears_receipts_only_after_scheduler_confirms(self):
        app = FastAPI()
        app.include_router(compute.router)
        app.dependency_overrides[compute.require_compute_admin] = lambda: None
        deployment_id = "b" * 32
        model_id = "sd-turbo"
        deployment = {
            "app_id": compute.APP_ID, "config": {"mode": compute.WORKER_MODE},
            "state": "running", "endpoint": "http://worker.test:42000",
        }
        route = f"/api/v1/compute/deployments/{deployment_id}/models/{model_id}"
        with (
            tempfile.TemporaryDirectory() as directory,
            patch.object(settings, "data_dir", Path(directory)),
            patch.object(compute, "deployment_client", side_effect=httpx.AsyncClient),
            patch.object(compute, "deployment_request", new_callable=AsyncMock) as call,
            TestClient(app) as client,
        ):
            path = compute._preparation_path(deployment_id, model_id)
            path.parent.mkdir(parents=True)
            path.write_text("{}")
            registered = path.with_suffix(".registered")
            registered.write_text("{}")
            call.side_effect = [deployment, HTTPException(409, "BACKEND_TASKS_ACTIVE")]
            self.assertEqual(client.delete(route).json(), {"detail": "BACKEND_TASKS_ACTIVE"})
            self.assertTrue(path.is_file())
            self.assertTrue(registered.is_file())
            call.side_effect = [deployment, {"deleted_transfers": 2}]
            self.assertEqual(client.delete(route).json(), {"deleted_transfers": 2})
            self.assertEqual(call.await_args.args[1:], ("DELETE", f"backend-deployments/{deployment_id}/models/{model_id}"))
            self.assertFalse(path.exists())
            self.assertFalse(registered.exists())

    def test_deployment_uses_authorized_fixed_profile_and_packaged_image(self):
        app = FastAPI()
        app.include_router(compute.router)
        image = "registry.example.test/team/backend:orin"
        catalog = {"jetson-orin": {"image": image, "profile": "l4t"}}
        env = {"IMAGE_STUDIO_BACKEND_IMAGES": json.dumps(catalog)}
        target = {"kind": "ssh", "id": "node-orin", "profile": "jetson-orin"}
        received = []
        new_client = httpx.AsyncClient

        def scheduler(request):
            self.assertEqual(request.headers["Authorization"], "Bearer fixture-application")
            if request.url.path.endswith("/managed-nodes"):
                data = {"items": [{"id": "node-orin", "profile": "jetson-orin", "name": "Orin", "app_model_hub_nfs": True}]}
            elif request.url.path.endswith(f"/backend-deployment-access/{compute.APP_ID}"):
                data = {"targets": [target], "repositories": [image.rsplit(":", 1)[0]]}
            elif request.method == "GET":
                self.assertTrue(request.url.path.endswith("/backend-deployments"))
                data = {"items": []}
            else:
                received.append(json.loads(request.content))
                data = {"id": "a" * 32, "state": "pending"}
            return httpx.Response(200, json={"code": "OK", "data": data})

        response = {"code": 0, "data": {"id": "operator", "enable": 1, "delete": 0, "role_code": "normal_user"}}
        identity = AsyncMock(return_value=httpx.Response(200, json=response))
        with (
            patch.dict(os.environ, env),
            patch.object(settings, "scheduler_url", "http://scheduler.test/api/v1"),
            patch.object(settings, "scheduler_token", "fixture-application"),
            patch("app.routers.compute.deployment_client", side_effect=lambda: new_client(
                base_url=settings.scheduler_url + "/", headers={"Authorization": "Bearer " + settings.scheduler_token},
                transport=httpx.MockTransport(scheduler),
            )),
            patch.object(httpx.AsyncClient, "get", identity),
            TestClient(app) as api,
        ):
            request = {"kind": "ssh", "node_id": "node-orin", "request_key": "first-deploy"}
            route = "/api/v1/compute/deployments"
            self.assertEqual(api.post(route, json=request).status_code, 401)
            headers = {"Authorization": "Bearer fixture-vos"}
            self.assertEqual(api.post(route, json=request, headers=headers).status_code, 403)
            self.assertEqual(received, [])
            response["data"]["role_code"] = "system_admin"
            identity.return_value = httpx.Response(200, json=response)
            overview = api.get("/api/v1/compute", headers=headers)
            self.assertEqual(overview.status_code, 200, overview.text)
            self.assertIs(overview.json()["targets"][0]["app_model_hub_nfs"], True)
            self.assertEqual(api.post(route, json={**request, "node_id": "ungranted"}, headers=headers).status_code, 403)
            reply = api.post(route, json=request, headers=headers)
            self.assertEqual(reply.status_code, 200, reply.text)
            self.assertEqual(received, [{
                "request_key": "first-deploy", "target": target, "image": image, "container_port": 5000,
                "config": {"mode": "image-studio-worker-v1", "profile": "l4t", "app_version": settings.app_version},
            }])

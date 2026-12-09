from unittest.mock import AsyncMock, patch

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from app.routers import api as studio
from app.services.session import SCHEDULER_KEY_PREFIX, sanitize


def test_key_job_reads_require_verified_app_and_the_original_subject(tmp_path):
    app = FastAPI()
    app.include_router(studio.router)
    route = "/api/v1/scheduler/key-deployments/jobs/job_20261209_140000_12345678"
    first = "a" * 64
    second = "b" * 64
    owner = SCHEDULER_KEY_PREFIX + first
    assert sanitize(owner) != owner

    async def authenticate(authorization):
        if authorization != "Bearer verified-app":
            raise HTTPException(403, "V-Scheduler application identity required")

    def load_job(candidate, _job_id):
        if candidate == owner:
            from types import SimpleNamespace

            return SimpleNamespace(status="succeeded", outputs=["image.png"])

    (tmp_path / "image.png").write_bytes(b"fixture")
    with (
        patch("app.services.scheduler_binding.verify_scheduler_identity", side_effect=authenticate),
        patch.object(studio, "load_job", side_effect=load_job),
        patch.object(studio, "job_dir", return_value=tmp_path),
        TestClient(app) as client,
    ):
        def headers(subject, token="verified-app"):
            return {"Authorization": f"Bearer {token}", "x-vscheduler-key-subject": subject}

        assert client.get(route, headers=headers(first, "ordinary-admin")).status_code == 403
        assert client.get(route, headers=headers("../invalid")).status_code == 400
        assert client.get(route, headers=headers(second)).status_code == 404
        assert client.get(route + "/image.png", headers=headers(second)).status_code == 404
        assert client.get(route, headers=headers(first)).json()["status"] == "succeeded"
        assert client.get(route + "/alternate.png", headers=headers(first)).status_code == 404
        result = client.get(route + "/image.png", headers=headers(first))
        assert result.content == b"fixture"
        assert result.headers["cache-control"] == "private, no-store"


def test_generation_requires_a_registered_target_and_uses_its_own_owner():
    app = FastAPI()
    app.include_router(studio.router)
    route = "/api/v1/scheduler/key-deployments/generate"
    subject = "c" * 64
    headers = {"Authorization": "Bearer verified-app", "x-vscheduler-key-subject": subject}
    with (
        patch("app.services.scheduler_binding.verify_scheduler_identity", new_callable=AsyncMock),
        patch.object(studio, "create_job", new_callable=AsyncMock, return_value={"status": "queued"}) as create,
        TestClient(app) as client,
    ):
        assert client.post(route, json={"prompt": "fixture"}, headers=headers).status_code == 400
        data = {"prompt": "fixture", "compute_deployment_id": "a" * 32}
        assert client.post(route, json={**data, "init_job_id": "existing"}, headers=headers).status_code == 400
        assert client.post(route, json=data, headers=headers).json()["status"] == "queued"
        owner, payload, token = create.await_args.args
        assert owner == SCHEDULER_KEY_PREFIX + subject
        assert payload.compute_deployment_id == data["compute_deployment_id"]
        assert token == "verified-app"

from datetime import datetime
import json
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.config import settings
from app.services import scheduler_binding as binding
from app.services.scheduler import RUNTIME_PARAMETER_FIELDS
from app.models import JobRecord
from app.services.storage import save_job, load_job


class BindingTests(unittest.TestCase):
    def test_verified_scheduler_can_bind_remote_only_coordinator(self):
        app = FastAPI()
        app.include_router(binding.router)
        config = {
            "protocol_version": 1, "binding_revision": 1, "lifecycle_protocol_version": 1,
            "app_id": binding.APP_ID, "url": binding.URL, "upstream_url": binding.UPSTREAM,
            "token": "a" * 32, "executor_token": "b" * 32, "models": {}, "gateway_executors": {},
            "model_limits": {}, "model_parameters": {}, "execution_settings": binding.execution_settings(),
        }
        identity = AsyncMock()
        identity.__aenter__.return_value = identity
        identity.get.return_value = httpx.Response(
            200, json={"sub": "com.ictrek.v-scheduler", "enable": 1},
            request=httpx.Request("GET", "http://identity/userinfo"),
        )
        changes = {field: getattr(settings, field) for field in (
            "scheduler_url", "scheduler_token", "scheduler_executor_token", "scheduler_config",
            "scheduler_models", "scheduler_model_limits", "scheduler_model_parameters", "scheduler_reference_models",
        )}
        with (
            tempfile.TemporaryDirectory() as directory,
            patch.multiple(settings, data_dir=Path(directory), **changes),
            patch.object(binding, "config_path", return_value=Path(directory) / "scheduler.json"),
            patch.object(binding.httpx, "AsyncClient", return_value=identity),
            patch.object(binding, "controller", return_value=[]),
            patch("app.services.scheduler.start", new_callable=AsyncMock),
            patch.dict(os.environ, {"VOS_USERINFO_URL": "http://identity/userinfo"}),
            TestClient(app) as api,
        ):
            folder = settings.jobs_dir / "fixture"
            folder.mkdir(parents=True)
            damaged = [b"", b'{"status":', b"{}", b"\xff"]
            for index, raw in enumerate(damaged):
                (folder / f"{index}.json").write_bytes(raw)
            response = api.post("/api/v1/scheduler/binding", json=config, headers={"Authorization": "Bearer fixture"})
            self.assertEqual(response.status_code, 200, response.text)
            status = api.get("/api/v1/scheduler/binding").json()
            self.assertTrue(status["configured"])
            self.assertEqual(status["approved_model_count"], 0)
            self.assertEqual(settings.scheduler_models, {})
            self.assertEqual(settings.scheduler_url, binding.URL)

            for index, raw in enumerate(damaged):
                self.assertEqual((folder / f"{index}.json").read_bytes(), raw)
            now = datetime.utcnow()
            job = JobRecord(
                job_id="active", user_key="fixture", status="running", model_key="sd15",
                model_path="fixture", prompt="test", width=512, height=512, steps=1,
                cfg_scale=1, sampler="euler", seed=0, batch_count=1, created_at=now, updated_at=now,
                metadata={"scheduler_managed": True, "scheduler_task_id": "active"},
            )
            save_job(job)
            job.status = "failed"
            with patch("os.fsync", side_effect=OSError), self.assertRaises(OSError):
                save_job(job)
            self.assertEqual(load_job("fixture", "active").status, "running")
            self.assertFalse(list(folder.glob("*.tmp")))
            response = api.post("/api/v1/scheduler/binding", json=config, headers={"Authorization": "Bearer fixture"})
            self.assertEqual(response.status_code, 409, response.text)

    def test_legacy_vos_application_identity_is_checked_not_bypassed(self):
        app = FastAPI()
        app.include_router(binding.router)
        for case in ['scheduler', 'admin', 'other-app', 'disabled', 'deleted', 'expired']:
            with self.subTest(case=case):
                user = {'id': 'context-user', 'username': 'com.ictrek.v-scheduler', 'role_code': 'system_admin', 'enable': 1, 'delete': 0}
                code = 0
                if case == 'admin': user['username'] = 'admin'
                if case == 'other-app': user['username'] = 'com.ictrek.other'
                if case == 'disabled': user['enable'] = 0
                if case == 'deleted': user['delete'] = 1
                if case == 'expired': code = 10001
                client = AsyncMock()
                client.__aenter__.return_value = client
                client.get.side_effect = [
                    httpx.Response(401, json={'error': 'invalid_token'}, request=httpx.Request('GET', 'http://identity/v1000/oauth2/userinfo')),
                    httpx.Response(200, json={'code': code, 'data': user}, request=httpx.Request('GET', 'http://identity/v1000/user/check')),
                ]
                with patch.object(binding.httpx, 'AsyncClient', return_value=client), patch.dict(os.environ, {'VOS_USERINFO_URL': 'http://identity/v1000/oauth2/userinfo'}), TestClient(app) as api:
                    response = api.post('/api/v1/scheduler/binding', json={}, headers={'Authorization':'Bearer fixture'})
                    self.assertEqual(response.status_code, 422 if case == 'scheduler' else 403)
                    self.assertEqual(client.get.call_args_list[1].args[0], 'http://identity/v1000/user/check')

    def test_native_scheduler_origin_is_not_an_openai_v1_endpoint(self):
        self.assertEqual(binding.UPSTREAM, 'http://image-studio-backend:5000')

    def test_binding_requires_scheduler_identity_and_preserves_revision(self):
        app = FastAPI()
        app.include_router(binding.router)
        config = {'protocol_version': 1, 'binding_revision': 2, 'app_id': binding.APP_ID, 'url': binding.URL, 'upstream_url': binding.UPSTREAM, 'token': 'a' * 32, 'executor_token': 'b' * 32, 'models': {'model': 'app.model'}, 'model_limits': {'model': {'width': 512, 'height': 512, 'steps': 10, 'batch_count': 1, 'video_frames': 0}}}
        config['execution_settings'] = binding.execution_settings()
        config['model_limits']['model'].update(prompt_characters=32, negative_prompt_characters=32)
        config['model_parameters'] = {'model': {**{field: JobRecord.model_fields[field].default for field in RUNTIME_PARAMETER_FIELDS}, 'has_reference': False}}
        client = AsyncMock()
        client.__aenter__.return_value = client
        executor = {'id': 'app.model', 'app_id': binding.APP_ID, 'contract_version': '1', 'task_type': 'image.generate', 'upstream_urls': [binding.UPSTREAM]}
        with patch("app.services.scheduler.start", new_callable=AsyncMock), patch.object(settings, "scheduler_url", ""), patch.object(settings, "scheduler_token", ""), patch.object(settings, "scheduler_executor_token", ""), patch.object(settings, "scheduler_models", {}), patch.object(settings, "scheduler_model_limits", {}), patch.object(settings, "scheduler_reference_models", []), tempfile.TemporaryDirectory() as directory, patch.object(binding, 'config_path', return_value=Path(directory) / 'binding.json'), patch.object(binding.httpx, 'AsyncClient', return_value=client), patch.object(binding, 'controller', return_value=[executor]), patch.dict(os.environ, {'VOS_USERINFO_URL': 'http://identity/userinfo'}):
            client.get.return_value = httpx.Response(200, json={'sub': 'ordinary-user', 'enable': 1}, request=httpx.Request('GET', 'http://identity/userinfo'))
            with TestClient(app) as api:
                self.assertEqual(api.post('/api/v1/scheduler/binding', json=config).status_code, 403)
                client.get.return_value = httpx.Response(200, json={'sub': 'com.ictrek.v-scheduler', 'enable': 1}, request=httpx.Request('GET', 'http://identity/userinfo'))
                legacy = binding.config_path()
                legacy.write_text(json.dumps({'url': 'http://v-scheduler:38120/api/v1', 'token': 'x' * 32, 'executor_token': 'y' * 32}))
                legacy.chmod(0o600)
                self.assertEqual(api.get('/api/v1/scheduler/binding').json()['configured'], False)
                response = api.post('/api/v1/scheduler/binding', json=config)
                self.assertEqual(response.status_code, 200, response.text)
                saved = binding.config_path()
                self.assertEqual(saved.stat().st_mode & 0o777, 0o600)
                self.assertEqual(json.loads(saved.read_text()), config)
                self.assertEqual(api.post('/api/v1/scheduler/binding', json=config).status_code, 200)
                self.assertNotIn(config['token'], api.get('/api/v1/scheduler/binding').text)
                self.assertEqual(api.post('/api/v1/scheduler/binding', json={**config, 'binding_revision': 1}).status_code, 409)
                saved.write_text(json.dumps({**config, 'execution_settings': {'profile': 'old'}}))
                self.assertEqual(api.get('/api/v1/scheduler/binding').json()['configured'], False)
                self.assertEqual(api.post('/api/v1/scheduler/binding', json={**config, 'binding_revision': 3}).status_code, 200)
                pending = SimpleNamespace(status="queued", metadata={"scheduler_managed": True})
                with patch('app.services.storage.read_job_record', return_value=pending), patch.object(Path, 'glob', return_value=[Path('owned/pending.json')]):
                    response = api.post('/api/v1/scheduler/binding', json={**config, 'binding_revision': 4})
                    self.assertEqual(response.status_code, 200, response.text)
                    pending.metadata['scheduler_task_id'] = 'accepted'
                    self.assertEqual(api.post('/api/v1/scheduler/binding', json={**config, 'binding_revision': 5}).status_code, 409)
                    pending.status = 'failed'
                    self.assertEqual(api.post('/api/v1/scheduler/binding', json={**config, 'binding_revision': 5}).status_code, 200)
                policy = {**config, 'binding_revision': 6, 'model_parameters': {'model': {'policy': 'application'}}, 'reference_models': ['model']}
                response = api.post('/api/v1/scheduler/binding', json=policy)
                self.assertEqual(response.status_code, 200, response.text)
                self.assertEqual(settings.scheduler_model_parameters, policy['model_parameters'])
                self.assertEqual(settings.scheduler_reference_models, ['model'])
                invalid = {**policy, 'binding_revision': 7, 'reference_models': ['missing']}
                self.assertEqual(api.post('/api/v1/scheduler/binding', json=invalid).status_code, 422)
                invalid = {**policy, 'binding_revision': 8, 'model_parameters': {'model': {'policy': 'other'}}}
                self.assertEqual(api.post('/api/v1/scheduler/binding', json=invalid).status_code, 422)
                saved.chmod(0o644)
                self.assertEqual(api.post('/api/v1/scheduler/binding', json={**config, 'binding_revision': 4}).status_code, 503)

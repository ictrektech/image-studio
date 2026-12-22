import asyncio
import json
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from app.config import settings
from app.models import GenerateRequest, JobRecord
from app.routers import api
from app.services import generation, templates


def _job(**overrides) -> JobRecord:
    now = datetime.now(timezone.utc)
    fields = dict(
        job_id="job_1",
        user_key="user",
        status="succeeded",
        prompt="a cat",
        model_key="sd15",
        model_path="/models/sd15.gguf",
        width=512,
        height=512,
        steps=20,
        cfg_scale=7.0,
        sampler="euler_a",
        seed=-1,
        batch_count=1,
        outputs=["output.png"],
        created_at=now,
        updated_at=now,
    )
    fields.update(overrides)
    return JobRecord(**fields)


class ParameterSnapshotTests(unittest.IsolatedAsyncioTestCase):
    async def test_local_create_job_records_submitted_effective_ignored_and_source(self):
        runtime = {
            "mode": "image",
            "defaults": {"steps": 8, "cfg_scale": 5.0},
            "parameters": {"strength": False, "negative_prompt": False},
        }
        def fake_task(coro):
            coro.close()
            return SimpleNamespace(add_done_callback=lambda cb: None)

        with (
            patch.object(generation, "get_model_def", return_value={"runtime": runtime}),
            patch.object(generation, "assert_model_hub_ready", new=AsyncMock()),
            patch.object(generation, "model_path_for", return_value=Path("/models/sd15.gguf")),
            patch.object(generation, "save_job"),
            patch.object(generation.asyncio, "create_task", side_effect=fake_task),
            patch.object(settings, "scheduler_url", ""),
            patch.object(settings, "scheduler_required", False),
        ):
            job = await generation.create_job(
                "user",
                GenerateRequest(prompt="a cup", model_key="sd15", strength=0.8, scheduler="karras", seed=42),
            )

        params = job.metadata["parameters"]
        self.assertEqual(params["schema_version"], 1)
        self.assertEqual(params["source"], "local")
        # submitted 保留用户原始输入；effective 是模型生效值
        self.assertEqual(params["submitted"]["strength"], 0.8)
        self.assertEqual(params["submitted"]["scheduler"], "karras")
        self.assertEqual(params["effective"]["strength"], 0)
        self.assertEqual(params["effective"]["scheduler"], "karras")
        self.assertEqual(params["effective"]["steps"], 8)
        self.assertEqual(set(params["ignored"]), {"strength", "negative_prompt"})
        self.assertIn("scheduler", params["recorded_fields"])
        self.assertIn("steps", params["recorded_fields"])

    async def test_v_router_job_records_partial_recorded_fields(self):
        v_router_models = [{
            "model_id": "flux",
            "resolved_path": "http://v-router:8080",
            "v_router": {"endpoints": ["images/generations"]},
        }]
        def fake_task(coro):
            coro.close()
            return SimpleNamespace(add_done_callback=lambda cb: None)

        with (
            patch.object(generation, "fetch_v_router_generation_models", new=AsyncMock(return_value=v_router_models)),
            patch.object(generation, "save_job"),
            patch.object(generation.asyncio, "create_task", side_effect=fake_task),
        ):
            job = await generation.create_v_router_job(
                "user",
                GenerateRequest(prompt="a cup", model_key="v-router/flux", steps=4, width=1024, height=1024),
            )

        params = job.metadata["parameters"]
        self.assertEqual(params["source"], "v-router")
        self.assertIn("steps", params["recorded_fields"])
        self.assertNotIn("scheduler", params["recorded_fields"])
        self.assertNotIn("hires", params["recorded_fields"])
        self.assertEqual(params["submitted"]["steps"], 4)

    async def test_run_job_batch_writes_outputs_meta_with_seed_offsets(self):
        job = _job(seed=42, batch_count=3, outputs=[])
        calls = []

        def fake_mock(_job, output):
            calls.append(output.name)
            Path(output).write_bytes(b"x")

        def fake_save(saved):
            job.metadata = saved.metadata

        with tempfile.TemporaryDirectory() as tmp, \
                patch.object(generation, "_semaphore", asyncio.Semaphore(4)), \
                patch.object(generation, "load_job", return_value=job), \
                patch.object(generation, "save_job", side_effect=fake_save), \
                patch.object(generation, "job_dir", return_value=Path(tmp)), \
                patch.object(generation, "get_model_def", return_value={"runtime": {"mode": "image", "defaults": {}, "parameters": {}}}), \
                patch.object(generation.shutil, "which", return_value=None), \
                patch.object(settings, "mock_when_runtime_missing", True), \
                patch.object(generation, "write_mock_svg_as_png_named", side_effect=fake_mock):
            await generation.run_job(job)

        self.assertEqual(job.status, "succeeded")
        self.assertEqual(job.outputs, ["output_01.png", "output_02.png", "output_03.png"])
        self.assertEqual(job.metadata["outputs_meta"], [
            {"filename": "output_01.png", "seed": 42, "seed_resolved": True},
            {"filename": "output_02.png", "seed": 43, "seed_resolved": True},
            {"filename": "output_03.png", "seed": 44, "seed_resolved": True},
        ])

    async def test_jobs_summary_hides_parameters_and_heavy_fields(self):
        job = _job(metadata={"parameters": {"schema_version": 1, "submitted": {"steps": 20}}})
        summary = api.job_summary(job)
        self.assertEqual(summary["job_id"], "job_1")
        self.assertEqual(summary["outputs"], ["output.png"])
        self.assertIn("immich_uploads", summary)
        self.assertNotIn("metadata", summary)
        self.assertNotIn("scheduler", summary)
        self.assertNotIn("steps_count", summary)

        with (
            patch.object(api, "current_user_key", new=AsyncMock(return_value="user")),
            patch.object(api, "list_jobs", return_value=[job]),
        ):
            rows = await api.jobs(None, fields="summary")
            full = await api.jobs(None, fields="full")
        self.assertEqual(rows[0]["job_id"], "job_1")
        self.assertNotIn("metadata", rows[0])
        self.assertEqual(full, [job])


class OutputSeedTests(unittest.TestCase):
    def test_effective_seed_prefers_fixed_formula_then_parsed_random(self):
        fixed = _job(seed=42)
        self.assertEqual(generation._effective_seed(fixed, 2, None), (44, True))
        random = _job(seed=-1)
        self.assertEqual(generation._effective_seed(random, 0, 987654), (987654, True))
        self.assertEqual(generation._effective_seed(random, 0, None), (None, False))

    def test_record_output_meta_dedupes_by_filename(self):
        job = _job(metadata={})
        generation._record_output_meta(job, "output.png", 10, True)
        generation._record_output_meta(job, "output_02.png", None, False)
        generation._record_output_meta(job, "output.png", 11, True)
        self.assertEqual(job.metadata["outputs_meta"], [
            {"filename": "output.png", "seed": 11, "seed_resolved": True},
            {"filename": "output_02.png", "seed": None, "seed_resolved": False},
        ])

    def test_parse_seed_from_sd_cli_output(self):
        self.assertEqual(generation._sd_cli_seed_from_text("[INFO] using seed 123456"), 123456)
        self.assertEqual(generation._sd_cli_seed_from_text("sampling seed: 77"), 77)
        self.assertIsNone(generation._sd_cli_seed_from_text("seed: -1"))
        self.assertIsNone(generation._sd_cli_seed_from_text("step 3 / 20"))
        hits: list[int] = []
        job = _job(seed=-1)
        generation._consume_sd_cli_text(job, generation.deque(maxlen=10), "using seed 555\n", 0.1, 0.87, hits)
        self.assertEqual(hits, [555])

    def test_v_router_outputs_record_seed_meta(self):
        job = _job(
            metadata={"v_router_model": "flux", "v_router_endpoints": ["images/generations"]},
            model_key="v-router/flux",
            seed=42,
        )
        item = {"url": "https://cdn.example.test/result.png", "seed": 99}
        with tempfile.TemporaryDirectory() as tmp, \
                patch.object(generation, "_save_v_router_item", new=AsyncMock(return_value="output.png")), \
                patch.object(generation, "save_job"):
            outputs = asyncio.run(generation._save_v_router_outputs(job, {"data": [item]}, Path(tmp), "token"))
        self.assertEqual(outputs, ["output.png"])
        self.assertEqual(job.metadata["outputs_meta"], [
            {"filename": "output.png", "seed": 99, "seed_resolved": True},
        ])


class TemplateP1Tests(unittest.TestCase):
    def test_save_template_keeps_full_parameter_set_and_writes_schema_version(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(settings, "data_dir", Path(tmp)):
            templates.save_template("full", {
                "model_key": "sd15", "steps": 12, "cfg_scale": 4.5, "scheduler": "karras",
                "seed": 42, "hires": True, "weight_type": "q8_0",
                "init_job_id": "job_src", "init_filename": "output.png",
                "scheduling": {"priority": "high"},
            })
            data = json.loads((Path(tmp) / "templates.json").read_text(encoding="utf-8"))
            self.assertEqual(data["schema_version"], 2)
            payload = data["templates"][0]["payload"]
            self.assertEqual(payload["scheduler"], "karras")
            self.assertEqual(payload["seed"], 42)
            self.assertTrue(payload["hires"])
            self.assertEqual(payload["weight_type"], "q8_0")
            self.assertNotIn("init_job_id", payload)
            self.assertNotIn("scheduling", payload)

    def test_v1_template_file_is_filtered_by_legacy_whitelist(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(settings, "data_dir", Path(tmp)):
            (Path(tmp) / "templates.json").write_text(json.dumps({
                "templates": [{
                    "id": "old", "name": "旧模板", "description": "",
                    "payload": {
                        "model_key": "sd15", "steps": 10, "sampler": "euler_a",
                        "scheduler": "karras", "seed": 7, "hires": True,
                    },
                }],
            }, ensure_ascii=False), encoding="utf-8")
            listed = templates.list_templates()
            self.assertEqual(set(listed[0]["payload"]), {"model_key", "steps", "sampler"})
            # 再保存一次会升级为 schema_version 2 且保留完整字段
            templates.save_template("新模板", {"steps": 20, "scheduler": "karras", "seed": 9})
            data = json.loads((Path(tmp) / "templates.json").read_text(encoding="utf-8"))
            self.assertEqual(data["schema_version"], 2)
            old = next(item for item in data["templates"] if item["name"] == "旧模板")
            self.assertNotIn("scheduler", old["payload"])
            new = next(item for item in data["templates"] if item["name"] == "新模板")
            self.assertEqual(new["payload"]["scheduler"], "karras")
            self.assertEqual(new["payload"]["seed"], 9)

    def test_update_template_merges_payload_and_edits_metadata(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(settings, "data_dir", Path(tmp)):
            saved = templates.save_template("tpl", {
                "model_key": "sd15", "steps": 10, "seed": 42, "scheduler": "karras",
            })
            updated = templates.update_template(
                saved["id"],
                name="新名字",
                description="说明",
                payload={"steps": 20, "sampler": "euler_a", "init_job_id": "blocked"},
            )
            self.assertIsNotNone(updated)
            self.assertEqual(updated["name"], "新名字")
            self.assertEqual(updated["description"], "说明")
            # payload 整体替换：提交的保留，未提交的删除，被排除字段忽略
            self.assertEqual(set(updated["payload"]), {"steps", "sampler"})
            self.assertEqual(updated["payload"]["steps"], 20)
            self.assertEqual(updated["payload"]["sampler"], "euler_a")
            # 不提交 payload 时只改元数据，参数保持不变
            renamed = templates.update_template(saved["id"], name="再改名")
            self.assertEqual(renamed["payload"], updated["payload"])
            # 落盘后再次读取结果一致
            listed = templates.list_templates()
            self.assertEqual(listed[0]["name"], "再改名")
            self.assertEqual(listed[0]["payload"]["steps"], 20)
            self.assertIsNone(templates.update_template("missing", name="x"))


if __name__ == "__main__":
    unittest.main()

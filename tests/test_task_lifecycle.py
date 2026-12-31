import asyncio
import base64
import tempfile
import unittest
from collections import deque
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import AsyncMock, patch

from app.models import JobRecord
from app.services import generation, hf_downloader
from app.services.models import MODEL_DEFS, MODEL_SCOPE_FILES, MODEL_SIZES, MODEL_VARIANTS, get_model_def, merge_model_hub_state, model_info


class ModelRegistryTest(unittest.TestCase):
    def test_model_catalog_sources_are_consistent(self):
        self.assertEqual(len(MODEL_DEFS), 46)
        for item in MODEL_DEFS:
            key = item["key"]
            primary = item["sources"][0]
            with self.subTest(key=key):
                self.assertEqual(item["source"], "ms")
                self.assertEqual(item["source"], primary["source"])
                self.assertEqual(item["model_id"], primary["model_id"])
                self.assertEqual(item["files"], primary.get("files") or [])
                expected_files: list[str] = []
                for source in item["sources"]:
                    for filename in source.get("files") or []:
                        if filename not in expected_files:
                            expected_files.append(filename)
                self.assertEqual(item["expected_files"], expected_files)
                self.assertGreater(MODEL_SIZES[key], 0)

                info = model_info(item)
                self.assertEqual(info.source, "ms")
                self.assertEqual(info.model_id, primary["model_id"])
                self.assertEqual(info.total_bytes, MODEL_SIZES[key])

                files = set(item["expected_files"])
                for role_path in (item["runtime"].get("roles") or {}).values():
                    self.assertIn(role_path, files)

        dedicated = [item for item in MODEL_DEFS if item["key"] in MODEL_SCOPE_FILES and item["sources"] == [{
            "source": "ms",
            "model_id": f"vivibit/image-studio-{item['key']}",
            "files": MODEL_SCOPE_FILES[item["key"]],
        }]]
        self.assertGreaterEqual(len(dedicated), len(MODEL_DEFS) - 1)
        qwen21 = get_model_def("qwen-image-2.1")
        self.assertEqual(qwen21["sources"], [
            {"source": "ms", "model_id": "leejet/Qwen-Image-2.1-GGUF", "files": ["qwen_image_2.1-Q4_K.gguf"]},
            {"source": "ms", "model_id": "Comfy-Org/Qwen-Image-2.1", "files": ["vae/qwen_image_2.1_vae_bf16.safetensors"]},
            {"source": "ms", "model_id": "Qwen/Qwen3-VL-8B-Instruct-GGUF", "files": ["Qwen3VL-8B-Instruct-Q4_K_M.gguf", "mmproj-Qwen3VL-8B-Instruct-F16.gguf"]},
        ])
        self.assertEqual(ModelRegistryTest._role_files(qwen21), {
            "vae": "vae/qwen_image_2.1_vae_bf16.safetensors",
            "llm": "Qwen3VL-8B-Instruct-Q4_K_M.gguf",
            "llm_vision": "mmproj-Qwen3VL-8B-Instruct-F16.gguf",
        })
        self.assertEqual(MODEL_SIZES["qwen-image-2.1"], 11059819128)
        self.assertEqual(qwen21["runtime"]["model_flag"], "--diffusion-model")
        self.assertEqual(qwen21["runtime"]["ref_flag"], "-r")
        self.assertTrue(qwen21["runtime"]["parameters"]["reference_image"])
        self.assertFalse(qwen21["runtime"]["parameters"]["strength"])

    @staticmethod
    def _role_files(item):
        return item["runtime"].get("roles") or {}

    def test_ready_model_hub_state_wins_over_stale_task_progress(self):
        info = model_info(MODEL_DEFS[0]).model_dump()
        info["status"] = "ready"
        info["size"] = MODEL_SIZES[MODEL_DEFS[0]["key"]]

        merge_model_hub_state(
            {
                "status": "ready",
                "size": MODEL_SIZES[MODEL_DEFS[0]["key"]],
                "progress": 1.0,
            },
            info,
        )

        self.assertEqual(info["status"], "ready")
        self.assertIsNone(info.get("progress"))

    def test_quantized_variants_preserve_model_count_and_runtime_roles(self):
        self.assertEqual(len(MODEL_DEFS), 46)
        self.assertGreaterEqual(sum(len(items) for items in MODEL_VARIANTS.values()), 30)

        for item in MODEL_DEFS:
            info = model_info(item)
            with self.subTest(key=item["key"]):
                self.assertEqual(info.key, item["key"])
                self.assertEqual(info.model_id, item["model_id"])
                for variant in info.variants:
                    effective = get_model_def(item["key"], variant["id"])
                    self.assertNotEqual(effective["expected_files"], [])
                    self.assertEqual(variant["model_id"], effective["model_id"])
                    files = set(effective["expected_files"])
                    for role_path in (effective["runtime"].get("roles") or {}).values():
                        self.assertIn(role_path, files)

        wan22 = get_model_def("wan22-t2v-a14b", "q4_k_m")
        self.assertEqual(wan22["files"][0], "LowNoise/Wan2.2-T2V-A14B-LowNoise-Q4_K_M.gguf")
        self.assertEqual(
            wan22["runtime"]["roles"]["high_noise"],
            "HighNoise/Wan2.2-T2V-A14B-HighNoise-Q4_K_M.gguf",
        )
        self.assertEqual(wan22["runtime"]["roles"]["t5xxl"], "umt5-xxl-encoder-Q4_K_M.gguf")


class DownloadLifecycleTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        hf_downloader._tasks.clear()
        hf_downloader._workers.clear()
        hf_downloader._restart_tasks.clear()
        hf_downloader._bridges.clear()
        hf_downloader._repo_locks.clear()

    async def asyncTearDown(self):
        pending = [
            *hf_downloader._workers.values(),
            *hf_downloader._restart_tasks.values(),
        ]
        for task in pending:
            task.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)

    async def test_force_waits_for_old_worker_before_restart(self):
        old_release = asyncio.Event()
        restarted = asyncio.Event()

        async def fake_run(key, sources, force=False):
            if force:
                restarted.set()
                return
            await old_release.wait()

        sources = [{"source": "hf", "model_id": "org/repo", "files": ["model.gguf"]}]
        with patch.object(hf_downloader, "_run", fake_run):
            self.assertEqual(await hf_downloader.start_download("model", sources), "started")
            self.assertEqual(
                await hf_downloader.start_download("model", sources, force=True),
                "waiting",
            )
            await asyncio.sleep(0)
            self.assertFalse(restarted.is_set())
            old_release.set()
            await asyncio.wait_for(restarted.wait(), timeout=1)

    async def test_pending_restart_blocks_a_second_worker(self):
        gate = asyncio.Event()

        async def pending_restart():
            await gate.wait()

        restart = asyncio.create_task(pending_restart())
        hf_downloader._restart_tasks["model"] = restart
        self.assertEqual(await hf_downloader.start_download("model", []), "active")
        self.assertEqual(
            await hf_downloader.start_download("model", [], force=True),
            "waiting",
        )
        self.assertNotIn("model", hf_downloader._workers)
        gate.set()
        await restart

    async def test_stop_cancels_pending_restart(self):
        restart = asyncio.create_task(asyncio.Event().wait())
        hf_downloader._restart_tasks["model"] = restart
        self.assertTrue(hf_downloader.request_cancel("model"))
        await asyncio.gather(restart, return_exceptions=True)
        self.assertTrue(restart.cancelled())

    async def test_restart_cancel_does_not_cancel_old_worker(self):
        old_release = asyncio.Event()

        async def old_worker():
            await old_release.wait()

        worker = asyncio.create_task(old_worker())
        restart = asyncio.create_task(
            hf_downloader._restart_after_worker("model", [], worker)
        )
        await asyncio.sleep(0)
        restart.cancel()
        await asyncio.gather(restart, return_exceptions=True)
        self.assertFalse(worker.cancelled())
        self.assertFalse(worker.done())
        old_release.set()
        await worker

    def test_force_download_preserves_repository_and_replaces_one_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            shared = root / "shared-encoder.gguf"
            shared.write_bytes(b"ready")
            captured = {}

            def fake_download(**kwargs):
                captured.update(kwargs)
                return str(root / kwargs["filename"])

            with patch.object(hf_downloader, "hf_hub_download", fake_download):
                hf_downloader._download_file(
                    "org/repo",
                    "selected.gguf",
                    root,
                    force=True,
                )
            self.assertTrue(shared.exists())
            self.assertTrue(captured["force_download"])


class GenerationLifecycleTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        generation._job_tasks.clear()
        generation._job_processes.clear()

    def _v_router_job(self) -> JobRecord:
        return JobRecord(
            job_id="job_v_router",
            user_key="user",
            status="running",
            prompt="prompt",
            model_key="v-router/ai.kie.api/nano-banana-2",
            model_path="http://v-router:8080",
            width=1024,
            height=1024,
            steps=1,
            cfg_scale=1.0,
            sampler="",
            seed=-1,
            batch_count=1,
            created_at=datetime.now(timezone.utc),
            updated_at=datetime.now(timezone.utc),
        )

    async def test_v_router_absolute_image_url_is_downloaded(self):
        job = self._v_router_job()
        response = type(
            "Response",
            (),
            {
                "content": b"image-bytes",
                "headers": {"Content-Type": "image/png"},
                "raise_for_status": lambda self: None,
            },
        )()
        client = AsyncMock()
        client.get = AsyncMock(return_value=response)
        client.__aenter__.return_value = client
        client.__aexit__.return_value = None

        with tempfile.TemporaryDirectory() as tmp, patch.object(
            generation.httpx, "AsyncClient", return_value=client
        ), patch.object(generation, "save_job"):
            outputs = await generation._save_v_router_outputs(
                job,
                {"data": [{"url": "https://cdn.example.test/result.png"}]},
                Path(tmp),
                "secret-token",
            )

            self.assertEqual(outputs, ["output.png"])
            self.assertEqual((Path(tmp) / "output.png").read_bytes(), b"image-bytes")
        client.get.assert_awaited_once_with(
            "https://cdn.example.test/result.png",
            headers={},
        )

    async def test_cloud_forwarding_does_not_wait_for_local_compute_slot(self):
        job = self._v_router_job()
        job.metadata["v_router_endpoints"] = ["images/generations"]
        local_slots = asyncio.Semaphore(1)
        with tempfile.TemporaryDirectory() as tmp, patch.object(
            generation, "_semaphore", local_slots
        ), patch.object(generation, "_router_semaphore", asyncio.Semaphore(1)), patch.object(
            generation, "load_job", return_value=job
        ), patch.object(generation, "save_job"), patch.object(
            generation, "job_dir", return_value=Path(tmp)
        ), patch.object(generation, "_call_v_router_generation", new=AsyncMock(return_value={"data": []})), patch.object(
            generation, "_save_v_router_outputs", new=AsyncMock(return_value=["output.png"])
        ):
            async with local_slots:
                await asyncio.wait_for(generation.run_v_router_job(job, "token"), 1)
        self.assertEqual(job.status, "succeeded")

    async def test_result_connection_retry_does_not_repeat_generation(self):
        job = self._v_router_job()
        response = type("Response", (), {
            "content": b"image-bytes", "headers": {"Content-Type": "image/png"},
            "raise_for_status": lambda self: None,
        })()
        client = AsyncMock()
        client.get.side_effect = [generation.httpx.ConnectError("temporary CDN connection failure"), response]
        client.__aenter__.return_value = client
        with tempfile.TemporaryDirectory() as tmp, patch.object(
            generation.httpx, "AsyncClient", return_value=client
        ), patch.object(generation.asyncio, "sleep", new=AsyncMock()):
            name = await generation._save_v_router_item(
                job, {"url": "https://cdn.example.test/result.png"}, Path(tmp), 1, "secret-token"
            )
            self.assertEqual((Path(tmp) / name).read_bytes(), b"image-bytes")
        self.assertEqual(client.get.await_count, 2)

    async def test_v_router_relative_image_url_uses_model_base_url(self):
        job = self._v_router_job()
        response = type(
            "Response",
            (),
            {
                "content": b"image-bytes",
                "headers": {"Content-Type": "image/webp"},
                "raise_for_status": lambda self: None,
            },
        )()
        client = AsyncMock()
        client.get = AsyncMock(return_value=response)
        client.__aenter__.return_value = client
        client.__aexit__.return_value = None

        with tempfile.TemporaryDirectory() as tmp, patch.object(
            generation.httpx, "AsyncClient", return_value=client
        ), patch.object(generation, "save_job"):
            outputs = await generation._save_v_router_outputs(
                job,
                {"data": [{"url": "files/result.webp"}]},
                Path(tmp),
                "",
            )

        self.assertEqual(outputs, ["output.webp"])
        client.get.assert_awaited_once_with(
            "http://v-router:8080/files/result.webp",
            headers={},
        )

    async def test_v_router_b64_image_is_saved_without_http(self):
        job = self._v_router_job()
        encoded = "iVBORw0KGgo="

        with tempfile.TemporaryDirectory() as tmp, patch.object(generation, "save_job"):
            outputs = await generation._save_v_router_outputs(
                job,
                {"data": [{"b64_json": encoded}]},
                Path(tmp),
                "secret-token",
            )

            self.assertEqual(outputs, ["output.png"])
            self.assertEqual((Path(tmp) / "output.png").read_bytes(), base64.b64decode(encoded))

    async def test_v_router_video_url_keeps_extension_and_authorization(self):
        job = self._v_router_job()
        response = type(
            "Response",
            (),
            {
                "content": b"video-bytes",
                "headers": {"Content-Type": "video/mp4"},
                "raise_for_status": lambda self: None,
            },
        )()
        client = AsyncMock()
        client.get = AsyncMock(return_value=response)
        client.__aenter__.return_value = client
        client.__aexit__.return_value = None

        with tempfile.TemporaryDirectory() as tmp, patch.object(
            generation.httpx, "AsyncClient", return_value=client
        ), patch.object(generation, "save_job"):
            outputs = await generation._save_v_router_outputs(
                job,
                {"data": [{"video_url": "/files/result.mp4"}]},
                Path(tmp),
                "secret-token",
            )

        self.assertEqual(outputs, ["output.mp4"])
        client.get.assert_awaited_once_with(
            "http://v-router:8080/files/result.mp4",
            headers={"Authorization": "Bearer secret-token"},
        )

    async def test_cancel_job_waits_for_task_completion(self):
        finished = asyncio.Event()

        async def worker():
            try:
                await asyncio.Event().wait()
            finally:
                finished.set()

        task = asyncio.create_task(worker())
        await asyncio.sleep(0)
        generation._job_tasks[("user", "job")] = task
        with patch.object(generation, "load_job", return_value=None):
            self.assertTrue(await generation.cancel_job("user", "job"))
        self.assertTrue(task.done())
        self.assertTrue(finished.is_set())

    async def test_process_lookup_race_is_ignored(self):
        class ExitedProcess:
            returncode = None

            def terminate(self):
                raise ProcessLookupError

        await generation._terminate_process(ExitedProcess())

    async def test_sd_cli_progress_parser_reads_runtime_output(self):
        self.assertEqual(generation._sd_cli_progress_from_text("step 3/20"), 0.15)
        self.assertEqual(generation._sd_cli_progress_from_text("frame 12/120"), 0.1)
        self.assertEqual(generation._sd_cli_progress_from_text("sampling 42%"), 0.42)
        self.assertEqual(generation._sd_cli_progress_from_text("  |====>     | 1/4 - 60.30it/s"), 0.25)
        self.assertEqual(generation._sd_cli_progress_from_text("  |====>     | 1/4 - 0.50s/it"), 0.25)
        self.assertIsNone(generation._sd_cli_progress_from_text("loading 832x480 model"))
        self.assertIsNone(generation._sd_cli_progress_from_text("  |####      | 4/686 - 0.61MB/s"))
        self.assertIsNone(generation._sd_cli_progress_from_text("  |##########| 686/686 - 3.22GB/s"))
        self.assertIsNone(generation._sd_cli_progress_from_text("loading model 50%"))

    async def test_sd_cli_progress_updates_job_monotonically(self):
        job = JobRecord(
            job_id="job_progress",
            user_key="user",
            status="running",
            prompt="prompt",
            model_key="sd15",
            model_path="/models/sd15.safetensors",
            width=512,
            height=512,
            steps=20,
            cfg_scale=7.0,
            sampler="euler",
            seed=-1,
            batch_count=1,
            progress=0.1,
            created_at=datetime.now(timezone.utc),
            updated_at=datetime.now(timezone.utc),
        )
        stored = job.model_copy(deep=True)
        saved = []

        def fake_save(next_job):
            nonlocal stored
            stored = next_job.model_copy(deep=True)
            saved.append(stored.progress)

        with (
            patch.object(generation, "load_job", side_effect=lambda *_: stored),
            patch.object(generation, "save_job", side_effect=fake_save),
        ):
            generation._apply_sd_cli_progress(job, 0.5, 0.1, 0.87)
            generation._apply_sd_cli_progress(job, 0.4, 0.1, 0.87)

        self.assertAlmostEqual(saved[0], 0.535)
        self.assertEqual(len(saved), 1)
        self.assertAlmostEqual(job.progress, 0.535)

    async def test_sd_cli_stream_consumer_keeps_error_tail_and_writes_progress(self):
        job = JobRecord(
            job_id="job_stream",
            user_key="user",
            status="running",
            prompt="prompt",
            model_key="sd15",
            model_path="/models/sd15.safetensors",
            width=512,
            height=512,
            steps=20,
            cfg_scale=7.0,
            sampler="euler",
            seed=-1,
            batch_count=1,
            progress=0.1,
            created_at=datetime.now(timezone.utc),
            updated_at=datetime.now(timezone.utc),
        )
        stored = job.model_copy(deep=True)
        tail = deque(maxlen=80)

        def fake_save(next_job):
            nonlocal stored
            stored = next_job.model_copy(deep=True)

        with (
            patch.object(generation, "load_job", side_effect=lambda *_: stored),
            patch.object(generation, "save_job", side_effect=fake_save),
        ):
            pending = generation._consume_sd_cli_text(job, tail, "step 2/20\rpartial", 0.1, 0.87)
            pending = generation._consume_sd_cli_text(job, tail, pending + " line\nframe 30/120\n", 0.1, 0.87)

        self.assertEqual(list(tail), ["step 2/20", "partial line", "frame 30/120"])
        self.assertEqual(pending, "")
        self.assertGreater(stored.progress, 0.3)

    async def test_sd_cli_progress_waits_for_real_sampling_output(self):
        job = JobRecord(
            job_id="job_estimate_gate",
            user_key="user",
            status="running",
            prompt="prompt",
            model_key="sd15",
            model_path="/models/sd15.safetensors",
            width=512,
            height=512,
            steps=4,
            cfg_scale=1.0,
            sampler="euler_a",
            seed=-1,
            batch_count=1,
            progress=0,
            created_at=datetime.now(timezone.utc),
            updated_at=datetime.now(timezone.utc),
        )
        tail = deque(maxlen=80)
        stored = job.model_copy(deep=True)

        def fake_save(next_job):
            nonlocal stored
            stored = next_job.model_copy(deep=True)

        with (
            patch.object(generation, "load_job", side_effect=lambda *_: stored),
            patch.object(generation, "save_job", side_effect=fake_save),
        ):
            pending = generation._consume_sd_cli_text(
                job, tail,
                "loading model\n  |####      | 4/686 - 0.61MB/s\n  |##########| 686/686 - 3.22GB/s\n",
                0.0, 0.95, None,
            )
            self.assertAlmostEqual(stored.progress, 0)
            self.assertFalse(hasattr(generation, "_estimate_sd_cli_progress"))
            generation._consume_sd_cli_text(job, tail, pending + "  |====>     | 1/4 - 60.30it/s\n", 0.0, 0.95, None)
            self.assertAlmostEqual(stored.progress, 0.25 * 0.95)

    async def test_run_job_batch_progress_covers_all_outputs(self):
        job = JobRecord(
            job_id="job_batch_progress",
            user_key="user",
            status="queued",
            prompt="prompt",
            model_key="sd15",
            model_path="/models/sd15.safetensors",
            width=512,
            height=512,
            steps=4,
            cfg_scale=1.0,
            sampler="euler_a",
            seed=42,
            batch_count=2,
            progress=0,
            created_at=datetime.now(timezone.utc),
            updated_at=datetime.now(timezone.utc),
        )
        stored = job.model_copy(deep=True)
        calls = []
        saved_progress = []

        def fake_save(next_job):
            nonlocal stored
            stored = next_job.model_copy(deep=True)
            saved_progress.append(round(next_job.progress, 4))

        async def fake_sd(_job, output, seed_offset=0, progress_base=0.0, progress_span=1.0, **kwargs):
            calls.append((Path(output).name, seed_offset, progress_base, progress_span))
            return None

        with tempfile.TemporaryDirectory() as tmp,                 patch.object(generation, "load_job", side_effect=lambda *_: stored),                 patch.object(generation, "save_job", side_effect=fake_save),                 patch.object(generation, "job_dir", return_value=Path(tmp)),                 patch.object(generation, "get_model_def", return_value={"runtime": {"mode": "image"}}),                 patch.object(generation.shutil, "which", return_value="/usr/bin/sd-cli"),                 patch.object(generation, "run_sd_cpp", side_effect=fake_sd):
            await generation.run_job(job)

        self.assertEqual(calls, [
            ("output_01.png", 0, 0.0, 0.475),
            ("output_02.png", 1, 0.475, 0.475),
        ])
        self.assertEqual(saved_progress, [0.0, 0.475, 0.95, 1.0])
        self.assertEqual(stored.status, "succeeded")

    async def test_webm_output_rejects_avi_payload(self):
        with tempfile.TemporaryDirectory() as tmp:
            output = Path(tmp) / "output.webm"
            output.write_bytes(b"RIFFxxxxAVI ")

            with self.assertRaisesRegex(RuntimeError, "AVI data"):
                generation._ensure_browser_playable_video(output)

    async def test_webm_output_accepts_webm_doctype(self):
        with tempfile.TemporaryDirectory() as tmp:
            output = Path(tmp) / "output.webm"
            output.write_bytes(b"\x1a\x45\xdf\xa3\xa3\x42\x82\x84webm\x86V_VP8")

            generation._ensure_browser_playable_video(output)

    async def test_webm_output_remuxes_matroska_doctype(self):
        with tempfile.TemporaryDirectory() as tmp:
            output = Path(tmp) / "output.webm"
            output.write_bytes(b"\x1a\x45\xdf\xa3\xa3\x42\x82\x88matroska\x86V_VP8")

            def fake_run(cmd, **kwargs):
                Path(cmd[-1]).write_bytes(b"\x1a\x45\xdf\xa3\xa3\x42\x82\x84webm\x86V_VP8")

            with patch.object(generation.shutil, "which", return_value="/usr/bin/ffmpeg"), patch.object(generation.subprocess, "run", fake_run):
                generation._ensure_browser_playable_video(output)

            self.assertEqual(generation._webm_doc_type(output.read_bytes()), b"webm")

    async def test_webm_output_rejects_matroska_without_ffmpeg(self):
        with tempfile.TemporaryDirectory() as tmp:
            output = Path(tmp) / "output.webm"
            output.write_bytes(b"\x1a\x45\xdf\xa3\xa3\x42\x82\x88matroska\x86V_VP8")

            with patch.object(generation.shutil, "which", return_value=None):
                with self.assertRaisesRegex(RuntimeError, "ffmpeg is not available"):
                    generation._ensure_browser_playable_video(output)

    async def test_backend_dockerfiles_enable_webm_for_video_outputs(self):
        root = Path(__file__).resolve().parents[1]
        dockerfiles = [
            root / "docker" / name
            for name in ("Dockerfile.cpu", "Dockerfile.amd-cuda", "Dockerfile.arm-cuda", "Dockerfile.thor", "Dockerfile.l4t")
        ]
        for dockerfile in dockerfiles:
            with self.subTest(dockerfile=dockerfile.name):
                text = dockerfile.read_text(encoding="utf-8")
                self.assertIn("-DSD_WEBP=ON", text)
                self.assertIn("-DSD_WEBM=ON", text)
                self.assertIn("-DSD_USE_SYSTEM_WEBP=ON", text)
                self.assertIn("libwebp", text)
                self.assertIn("pkg-config", text)
                self.assertIn("libwebpmux3", text)
                self.assertIn("ffmpeg", text)
                self.assertNotIn("-DSD_WEBP=OFF", text)
                self.assertNotIn("-DSD_WEBM=OFF", text)
        install_script = (root / "docker" / "install_sd_cpp.sh").read_text(encoding="utf-8")
        self.assertIn("LIBWEBM_REF", install_script)
        self.assertIn("thirdparty/libwebm", install_script)

    async def test_video_args_include_base_and_video_parameters(self):
        job = JobRecord(
            job_id="job_video",
            user_key="user",
            status="queued",
            prompt="a dancer",
            negative_prompt="",
            model_key="wan21",
            model_path="/models/wan.safetensors",
            width=832,
            height=480,
            steps=20,
            cfg_scale=6.0,
            strength=0.75,
            sampler="euler",
            seed=42,
            batch_count=4,
            flow_shift=3.0,
            video_frames=120,
            fps=24,
            vae_tiling=True,
            max_vram=-2.0,
            stream_layers=True,
            created_at=datetime.now(timezone.utc),
            updated_at=datetime.now(timezone.utc),
        )

        with patch.object(generation, "runtime_paths_for", return_value={}):
            args = generation.build_sd_args(job, Path("/tmp/output.webm"))

        self.assertIn("-M", args)
        self.assertIn("vid_gen", args)
        self.assertEqual(args[args.index("-o") + 1], "/tmp/output.webm")
        self.assertEqual(args[args.index("--width") + 1], "832")
        self.assertEqual(args[args.index("--height") + 1], "480")
        self.assertEqual(args[args.index("--steps") + 1], "20")
        self.assertEqual(args[args.index("--cfg-scale") + 1], "6.0")
        self.assertEqual(args[args.index("--sampling-method") + 1], "euler")
        self.assertEqual(args[args.index("--seed") + 1], "42")
        self.assertEqual(args[args.index("--video-frames") + 1], "120")
        self.assertEqual(args[args.index("--fps") + 1], "24")
        self.assertEqual(args[args.index("--flow-shift") + 1], "3.0")
        self.assertEqual(args[args.index("--max-vram") + 1], "-2.0")
        self.assertIn("--vae-tiling", args)
        self.assertIn("--stream-layers", args)
        self.assertNotIn("--offload-to-cpu", args)
        self.assertNotIn("--strength", args)

        job.clip_on_cpu = True
        job.offload_to_cpu = True
        with patch.object(generation, "runtime_paths_for", return_value={}):
            args = generation.build_sd_args(job, Path("/tmp/output.webm"))
        self.assertIn("--clip-on-cpu", args)
        self.assertIn("--offload-to-cpu", args)

    async def test_runtime_specs_do_not_hide_user_controlled_flags(self):
        user_controlled_flags = {
            "--scheduler", "--clip-skip", "--guidance", "--img-cfg-scale", "--eta", "--flow-shift",
            "--high-noise-steps", "--high-noise-cfg-scale", "--high-noise-sampling-method",
            "--slg-scale", "--skip-layer-start", "--skip-layer-end", "--rng", "--sampler-rng",
            "--prediction", "--type", "--tensor-type-rules", "--cache-mode", "--cache-option",
            "--qwen-image-layers", "--hires", "--hires-scale", "--hires-width", "--hires-height",
            "--hires-steps", "--hires-denoising-strength", "--video-frames", "--fps",
            "--vae-tiling", "--vae-tile-size", "--vae-tile-overlap", "--temporal-tiling",
            "--extra-tiling-args", "--max-vram", "--stream-layers", "--auto-fit", "--clip-on-cpu",
            "--offload-to-cpu", "--backend", "--params-backend", "--width", "--height", "--steps",
            "--cfg-scale", "--sampling-method", "--seed", "--strength", "-n", "-i", "-r",
        }
        for item in MODEL_DEFS:
            extra = item["runtime"].get("extra_args") or []
            blocked = [arg for arg in extra if arg in user_controlled_flags]
            self.assertEqual(blocked, [], item["key"])

    async def test_create_job_normalizes_unsupported_parameters(self):
        async def fake_run(_job):
            return None

        with (
            patch.object(generation, "assert_model_hub_ready"),
            patch.object(generation, "model_path_for", return_value=Path("/models/wan.safetensors")),
            patch.object(generation, "run_job", fake_run),
            patch.object(generation, "save_job"),
        ):
            job = await generation.create_job(
                "user",
                generation.GenerateRequest(
                    prompt="a dancer",
                    model_key="wan21",
                    negative_prompt="ignored",
                    cfg_scale=9,
                    strength=0.75,
                    batch_count=4,
                    video_frames=120,
                    fps=24,
                ),
            )

        self.assertEqual(job.negative_prompt, "ignored")
        self.assertEqual(job.cfg_scale, 9)
        self.assertEqual(job.strength, 0)
        self.assertEqual(job.batch_count, 1)
        self.assertEqual(job.video_frames, 120)
        self.assertEqual(job.fps, 24)

    async def test_model_runtime_defaults_are_reflected_in_job_fields(self):
        async def fake_run(_job):
            return None

        with (
            patch.object(generation, "assert_model_hub_ready"),
            patch.object(generation, "model_path_for", return_value=Path("/models/model.safetensors")),
            patch.object(generation, "run_job", fake_run),
            patch.object(generation, "save_job"),
        ):
            sd3 = await generation.create_job("user", generation.GenerateRequest(prompt="a cabin", model_key="sd3"))
            minimax = await generation.create_job("user", generation.GenerateRequest(prompt="a dancer", model_key="minimax-h3"))

        self.assertTrue(sd3.clip_on_cpu)
        self.assertTrue(sd3.vae_tiling)
        self.assertFalse(sd3.offload_to_cpu)
        self.assertEqual(minimax.rng, "cpu")
        self.assertFalse(minimax.offload_to_cpu)

    async def test_image_job_ignores_video_parameters(self):
        async def fake_run(_job):
            return None

        with (
            patch.object(generation, "assert_model_hub_ready"),
            patch.object(generation, "model_path_for", return_value=Path("/models/sd15.safetensors")),
            patch.object(generation, "run_job", fake_run),
            patch.object(generation, "save_job"),
        ):
            job = await generation.create_job(
                "user",
                generation.GenerateRequest(
                    prompt="a cabin",
                    model_key="sd15",
                    init_input_id="in_1",
                    strength=0.6,
                    batch_count=2,
                    video_frames=48,
                    fps=24,
                ),
            )

        self.assertEqual(job.strength, 0.6)
        self.assertEqual(job.batch_count, 2)
        self.assertEqual(job.video_frames, 0)
        self.assertEqual(job.fps, 0)
        self.assertEqual(job.metadata["init_input_id"], "in_1")

    async def test_fixed_cfg_model_uses_runtime_default(self):
        job = JobRecord(
            job_id="job_flux",
            user_key="user",
            status="queued",
            prompt="a cabin",
            negative_prompt="ignored negative",
            model_key="flux-schnell",
            model_path="/models/flux.gguf",
            width=1024,
            height=1024,
            steps=4,
            cfg_scale=7.0,
            strength=0.75,
            sampler="euler",
            seed=-1,
            batch_count=1,
            created_at=datetime.now(timezone.utc),
            updated_at=datetime.now(timezone.utc),
            metadata={"init_input_id": "in_1"},
        )

        with patch.object(generation, "runtime_paths_for", return_value={}):
            args = generation.build_sd_args(job, Path("/tmp/output.png"))

        self.assertEqual(args[args.index("--cfg-scale") + 1], "1.0")
        self.assertNotIn("-n", args)
        self.assertNotIn("-i", args)
        self.assertNotIn("--strength", args)

    async def test_all_model_runtime_specs_build_expected_command_shape(self):
        now = datetime.now(timezone.utc)
        for item in MODEL_DEFS:
            runtime = item["runtime"]
            defaults = runtime.get("defaults") or {}
            video_mode = runtime.get("mode") == "video"
            params = runtime.get("parameters") or {}
            job = JobRecord(
                job_id=f"job_{item['key']}",
                user_key="user",
                status="queued",
                prompt="prompt",
                negative_prompt="negative",
                model_key=item["key"],
                model_path="/models/main.safetensors",
                width=int(defaults.get("width", 768)),
                height=int(defaults.get("height", 768)),
                steps=int(defaults.get("steps", 20)),
                cfg_scale=float(defaults.get("cfg_scale", 7.0)),
                strength=0.75,
                sampler=str(defaults.get("sampler", "euler")),
                seed=1,
                batch_count=2,
                video_frames=int(defaults.get("video_frames", 0)),
                fps=int(defaults.get("fps", 0)),
                vae_tiling=bool(defaults.get("vae_tiling", False)),
                temporal_tiling=bool(defaults.get("temporal_tiling", False)),
                max_vram=float(defaults.get("max_vram", 0.0)),
                stream_layers=bool(defaults.get("stream_layers", False)),
                created_at=now,
                updated_at=now,
                metadata={"init_input_id": "in_1"},
            )
            output = Path("/tmp/output.webm" if video_mode else "/tmp/output.png")

            with self.subTest(key=item["key"]):
                with (
                    patch.object(generation, "runtime_paths_for", return_value={}),
                    patch.object(generation, "init_image_path", return_value=Path("/tmp/input.png")),
                ):
                    args = generation.build_sd_args(job, output)
                self.assertEqual(args[args.index("-o") + 1], str(output))
                if video_mode:
                    self.assertIn("-M", args)
                    self.assertIn("vid_gen", args)
                    self.assertIn("--video-frames", args)
                    self.assertIn("--fps", args)
                    self.assertIn("--vae-tiling", args)
                    self.assertIn("--max-vram", args)
                else:
                    self.assertNotIn("vid_gen", args)
                if params.get("negative_prompt", runtime.get("negative", True)):
                    self.assertIn("-n", args)
                else:
                    self.assertNotIn("-n", args)
                if params.get("reference_image", False):
                    self.assertIn(runtime.get("ref_flag", "-i"), args)
                else:
                    self.assertNotIn("-i", args)
                    self.assertNotIn("-r", args)


if __name__ == "__main__":
    unittest.main()

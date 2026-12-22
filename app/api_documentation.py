"""OpenAPI metadata only: preserve existing handlers and response serialization."""
from __future__ import annotations

from copy import deepcopy
from fastapi.openapi.utils import get_openapi
from fastapi.routing import APIRoute
from pydantic import TypeAdapter

from app.models import JobRecord, ModelInfo

S = {"type": "string"}
I = {"type": "integer"}
B = {"type": "boolean"}


def obj(properties: dict, required: list[str] | None = None) -> dict:
    return {"type": "object", "properties": deepcopy(properties), "required": list(properties) if required is None else required, "additionalProperties": True}


def array(items: dict) -> dict:
    return {"type": "array", "items": items}


def reference(name: str) -> dict:
    return {"$ref": f"#/components/schemas/{name}"}


def build_openapi(app) -> dict:
    if app.openapi_schema:
        return app.openapi_schema
    spec = get_openapi(title=app.title, version=app.version, routes=app.routes, servers=[{"url": "."}])
    components = spec.setdefault("components", {}).setdefault("schemas", {})
    for model in (JobRecord, ModelInfo):
        schema = TypeAdapter(model).json_schema(ref_template="#/components/schemas/{model}")
        components.update(schema.pop("$defs", {}))
        components[model.__name__] = schema
    template = obj({"id": S, "name": S, "description": S, "payload": {"type": "object", "description": "Generation template parameters, limited to the template whitelist."}})
    input_file = obj({"input_id": S, "filename": S, "size": I, "created_at": S, "url": S})
    output = obj({"job_id": S, "filename": S, "url": S, "size": I, "created_at": {"type": "string", "format": "date-time"}, "prompt": S})
    progress = obj({"percent": {"type": "number", "minimum": 0, "maximum": 1}}, [])
    execution = obj({"status": S, "stopped": B, "progress": progress, "result": {"type": "object", "description": "Native execution result, including output references or a retryable failure."}}, ["status", "stopped"])
    binding = obj({"protocol_version": I, "configured": B, "binding_revision": I, "approved_model_count": I}, ["protocol_version", "configured"])
    registration_model = obj({"id": S, "endpoints": array(S), "capabilities": array(S), "model_kind": S})
    schemas = {
        "TemplateRecord": template,
        "InputFile": input_file,
        "GeneratedOutput": output,
        "ExecutionStatus": execution,
        "SchedulerBindingStatus": binding,
        "DownloadSourceSubmission": obj({"status": S, "model_id": S, "detail": S, "task": {"type": "object", "properties": {"task_id": S}, "description": "Original weight-management task submission; poll the returned task through V-Scheduler."}}, ["status", "model_id"]),
    }
    components.update(schemas)
    template["properties"]["payload"] = obj({key: deepcopy(components["GenerateRequest"]["properties"][key]) for key in ("model_key", "model_variant", "width", "height", "steps", "cfg_scale", "sampler", "vae_tiling", "vae_tile_size", "negative_prompt")}, [])
    responses = {
        "about": obj({"app_id": S, "app_version": S, "profile": S, "data_dir": S, "modelhub_root": S, "model_hub_api_url": S, "sd_cpp_bin": S, "max_concurrency": I}),
        "templates_list": obj({"templates": array(reference("TemplateRecord")), "default_template": {"type": ["string", "null"]}}),
        "templates_create": reference("TemplateRecord"), "templates_update": reference("TemplateRecord"), "templates_delete": obj({"ok": B}),
        "me": obj({"user_key": S, "authenticated": {"type": "boolean", "description": "Indicates token presence, not proof that the token was verified."}}),
        "settings": obj({"language": {"type": "string", "enum": ["auto", "zh-CN", "zh-TW", "en"]}}),
        "update_settings": obj({"language": {"type": "string", "enum": ["auto", "zh-CN", "zh-TW", "en"]}}),
        "generate": reference("JobRecord"), "jobs": array(reference("JobRecord")), "job": reference("JobRecord"),
        "scheduler_key_placements": array({"allOf": [
            reference("ModelPlacement"),
            obj({
                "endpoints": array({"type": "string", "enum": ["images/generations", "images/edits", "videos/generations"]}),
                "capabilities": array({"type": "string", "enum": ["image_generation", "image_edit", "video_generation"]}),
                "model_kind": {"type": "string", "const": "unknown"},
            }),
        ]}),
        "scheduler_key_generate": reference("JobRecord"),
        "scheduler_key_input": reference("InputFile"),
        "scheduler_key_job": reference("JobRecord"),
        "upload_job_to_immich": reference("JobRecord"), "retry_job_immich_upload": reference("JobRecord"),
        "delete_generation_job": obj({"deleted": B, "job_id": S}), "outputs": array(reference("GeneratedOutput")),
        "photocraft_handoff": obj({"url": S, "expires_at": {"type": "number", "description": "Unix seconds; fractional seconds are retained. The ticket expires after 300 seconds."}}),
        "upload_input": reference("InputFile"), "inputs": array(reference("InputFile")), "remove_input": obj({"deleted": B, "input_id": S}),
        "models": array(reference("ModelInfo")), "model": reference("ModelInfo"),
        "v_router_registration": obj({"service_id": S, "name": S, "visibility": S, "protocol": S, "base_url": S, "model_kind": S, "models": array(registration_model), "ttl_seconds": I, "scheduler": obj({"protocol_version": I, "lifecycle_protocol_version": I, "preemption_modes": array(S), "app_id": S, "binding_endpoint": S, "executor_base_url": S, "upstream_url": S, "async_models": array(obj({"id": S, "task_type": S})), "execution_settings": {"type": "object"}, "binding": reference("SchedulerBindingStatus")})}),
        "v_router_status": obj({"configured": B, "reachable": B, "api_url": S, "eligible_models": I, "error": S}),
        "pull": obj({"status": S, "model_id": S, "variant": S, "sources": array(reference("DownloadSourceSubmission"))}),
        "stop": obj({"status": S, "model_id": S, "variant": S, "tasks": array({"description": "Original weight-management cancellation result for each active download."})}, ["status", "model_id", "variant"]),
        "sync": obj({"synced": I, "hf_added": I, "ms_added": I, "ollama_added": I, "message": S}),
        "binding_status": reference("SchedulerBindingStatus"), "bind": obj({"configured": B, "binding_revision": I}),
        "execute": reference("ExecutionStatus"), "inspect": reference("ExecutionStatus"), "cancel": reference("ExecutionStatus"),
        "health": obj({"status": S, "app": S, "version": S}),
    }
    request_fields = {
        "templates_create": obj({"name": S, "description": S, "payload": {"type": "object", "minProperties": 1, "description": "Allowed keys: model_key, model_variant, width, height, steps, cfg_scale, sampler, vae_tiling, vae_tile_size, negative_prompt."}}, ["payload"]),
        "templates_update": obj({"name": S, "description": S, "payload": {"type": "object", "description": "Replaces the template payload; limited to the template whitelist."}}, []),
        "update_settings": obj({"language": {"type": "string", "enum": ["auto", "zh-CN", "zh-TW", "en"]}}, []),
        "photocraft_handoff": obj({"filename": S}, ["filename"]),
        "execute": obj({"fence": I, "parameters": obj({"user_key": S, "job_id": S}), "lease_seconds": I, "preempted": B}, ["fence", "parameters"]),
        "inspect": obj({"fence": I}, ["fence"]),
        "cancel": obj({"fence": I, "parameters": obj({"user_key": S, "job_id": S}), "preempted": B}, ["fence", "parameters"]),
    }
    from app.services.scheduler import RUNTIME_PARAMETER_FIELDS
    from app.services.scheduler_binding import URL, UPSTREAM, APP_ID
    parameter_properties = {name: deepcopy(components["JobRecord"]["properties"][name]) for name in RUNTIME_PARAMETER_FIELDS}
    parameter_properties["has_reference"] = B
    model_limit = obj({name: {"type": "integer", "minimum": 0} for name in ("width", "height", "steps", "batch_count", "video_frames", "prompt_characters", "negative_prompt_characters")})
    request_fields["bind"] = obj({
        "protocol_version": {"type": "integer", "const": 1},
        "binding_revision": {"type": "integer", "minimum": 1},
        "app_id": {"type": "string", "const": APP_ID},
        "url": {"type": "string", "const": URL, "description": "Application binding snapshot; this legacy alias is not a caller-selected provider address."},
        "upstream_url": {"type": "string", "const": UPSTREAM},
        "token": {"type": "string", "minLength": 32, "maxLength": 4096, "writeOnly": True, "description": "Provisioned Scheduler service identity, never an upstream vendor key."},
        "executor_token": {"type": "string", "minLength": 32, "maxLength": 4096, "writeOnly": True},
        "models": {"type": "object", "additionalProperties": S, "maxProperties": 512, "description": "Approved main-node models. An empty object enables remote coordination with no local compute approval. 空对象表示只启用远端协调，没有本机计算批准。"},
        "gateway_executors": {"type": "object", "additionalProperties": S, "maxProperties": 512},
        "reference_models": {"type": "array", "items": S, "uniqueItems": True, "maxItems": 512, "default": []},
        "model_limits": {"type": "object", "additionalProperties": model_limit},
        "model_parameters": {"type": "object", "description": 'Image Studio 在匹配的节点、硬件和任务类型下优先使用原生模型 ID（含 @变体）的专属校准；没有专属条目时使用公共校准。公共策略 model_parameters={"policy":"application"} 由 Image Studio 按模型目录选择量化、VAE 等运行参数，不要求沿用 sd-turbo 的设置。模型须已上报且权重就绪。模型与上游 → Image Studio → 测试可验证调用。图片生成单批 1 张，最多 50 步，Thor 和 AMD CUDA 最大 1024×1024，Orin 和 ARM CPU 最大 512×512，公共策略关闭高清放大。422 超限时按报错中的字段、请求值和上限调整。专属严格条目仍校验完整参数。绑定接口 POST /api/v1/scheduler/binding 通过 reference_models 授权本机参考图。分节点注册返回的 model_limits.reference_allowed 仅在布尔值为 true 时允许公共策略使用参考图。GET /api/v1/compute/placements 的 has_reference 为 null 时可选参考图，为 false 时仅文生图。已有分节点注册需重新同步以获取新策略。接口地址和认证方式不变。指定分节点提交 POST /api/v1/generate 时，若调度器拒绝已失效的后端或模型注册，返回 HTTP 409（COMPUTE_MODEL_NOT_REGISTERED）。任务标为失败，停止自动重试。请在算力管理中检查分节点状态与权重，重新注册模型后再提交。网络超时仍按原任务 ID 重试。\n\nImage Studio uses the exact native model ID (including @variant) first, then a shared calibration for matching hardware, profile and task. With model_parameters={"policy":"application"}, Image Studio selects quantization and VAE settings from its catalog. Models must be advertised and weights ready. Use Models & Upstreams → Image Studio → Test. Shared image generation allows one image, up to 50 steps and no high-resolution pass. Maximum dimensions are 1024×1024 on Thor and AMD CUDA, 512×512 on Orin and ARM CPU. For HTTP 422, check the named field, requested value and maximum. Strict overrides still compare the full parameter set. POST /api/v1/scheduler/binding grants local reference access via reference_models. For remote application policies only model_limits.reference_allowed=true permits reference images. GET /api/v1/compute/placements returns has_reference=null for optional references and false for text-only generation. Sync existing remote registrations again to apply new rules. Routes and authentication are unchanged. When the scheduler rejects a stale worker or model registration, POST /api/v1/generate with compute_deployment_id returns HTTP 409 (COMPUTE_MODEL_NOT_REGISTERED). The job fails and stops retrying. Check worker readiness and weights in compute management, register the model again and resubmit. Network timeouts still retry with the original job ID.', "additionalProperties": {"oneOf": [
            {**obj(parameter_properties), "additionalProperties": False},
            {**obj({"policy": {"const": "application"}}), "additionalProperties": False},
        ]}},
        "execution_settings": obj({"profile": S, "runtime": S, "logical_cpu_count": {"type": ["integer", "null"]}, "max_concurrency": I, "sd_cpp_extra_args_sha256": S}),
    }, ["protocol_version", "binding_revision", "app_id", "url", "upstream_url", "token", "executor_token", "models", "model_limits", "model_parameters", "execution_settings"])
    spec["components"]["securitySchemes"] = {
        "VOSBearer": {"type": "http", "scheme": "bearer", "description": "VOS user token for stable user attribution. Trusted-network legacy fallbacks are not a public authentication boundary."},
        "VOSComputeAdmin": {"type": "http", "scheme": "bearer", "description": "Verified and enabled VOS system administrator for compute deployments and weight preparation."},
        "SchedulerApplication": {"type": "http", "scheme": "bearer", "description": "Verified V-Scheduler application identity only; ordinary users, model keys and vendor keys are insufficient."},
        "ExecutorBearer": {"type": "http", "scheme": "bearer", "description": "Separately provisioned executor_token from the accepted binding."},
    }
    files = {"output_file", "input_file", "photocraft_output", "scheduler_key_output"}
    from app.routers.api import router as application_router
    from app.routers.compute import placement_router, router as deployment_router
    from app.services.scheduler import router as execution_router
    from app.services.scheduler_binding import router as binding_router
    routes = [route for router in (application_router, deployment_router, placement_router, execution_router, binding_router, app) for route in router.routes]
    documented = set()
    for route in routes:
        if not isinstance(route, APIRoute) or not route.include_in_schema:
            continue
        name = route.endpoint.__name__
        for method in route.methods:
            if (method, route.path) in documented:
                continue
            documented.add((method, route.path))
            operation = spec["paths"][route.path][method.lower()]
            code = str(route.status_code or 200)
            if name in responses:
                operation["responses"][code] = {"description": "Successful application JSON response; not wrapped in a Scheduler envelope.", "content": {"application/json": {"schema": responses[name]}}}
            elif name in files:
                operation["responses"][code] = {"description": "Binary file. Inspect Content-Type; errors remain JSON. PhotoCraft handoffs require the expiring ticket in the URL.", "content": {"*/*": {"schema": {"type": "string", "format": "binary"}}}}
            if name in request_fields:
                operation["requestBody"] = {"required": True, "content": {"application/json": {"schema": request_fields[name]}}}
            if name == "bind":
                operation["security"] = [{"SchedulerApplication": []}]
            elif name == "scheduler_key_placements":
                operation["security"] = [{"VOSBearer": []}, {"SchedulerApplication": []}]
                operation["description"] = "List ready Image Studio placements and the registered model's supported endpoints and capabilities. Requires a verified VOS bearer."
            elif name.startswith("scheduler_key_"):
                operation["security"] = [{"SchedulerApplication": []}]
                operation.setdefault("parameters", []).append({
                    "name": "X-VScheduler-Key-Subject", "in": "header", "required": True,
                    "schema": {"type": "string", "pattern": "^[0-9a-f]{64}$"},
                    "description": "Gateway-generated subject scoped to one key and deployment. Requires the verified V-Scheduler app bearer.",
                })
                operation["description"] = (
                    "Internal delegation for V-Scheduler. Jobs and reference uploads are isolated by key and deployment. "
                    "A generation must name a registered compute deployment. Read jobs and output files with the same subject."
                )
            elif name in {"execute", "inspect", "cancel"}:
                operation["security"] = [{"ExecutorBearer": []}]
                operation["parameters"] = [parameter for parameter in operation.get("parameters", []) if parameter.get("name", "").lower() != "authorization"]
            elif route.path.startswith("/api/v1/compute"):
                operation["security"] = [{("VOSBearer" if name == "compute_placements" else "VOSComputeAdmin"): []}]
                operation["parameters"] = [parameter for parameter in operation.get("parameters", []) if parameter.get("name", "").lower() != "authorization"]
            elif name in {"me", "settings", "update_settings", "generate", "jobs", "job", "delete_generation_job", "outputs", "output_file", "photocraft_handoff", "upload_input", "inputs", "input_file", "remove_input", "upload_job_to_immich", "retry_job_immich_upload"}:
                operation["security"] = [{"VOSBearer": []}, {}]
            else:
                operation["security"] = []
            operation["responses"].setdefault("default", {
                "description": "Application HTTP errors use detail (message or validation errors). Unexpected server/gateway failures can be plain text. Check status and Content-Type before decoding.",
                "content": {"application/json": {"schema": obj({"detail": {"description": "FastAPI error message or structured validation details."}})}, "text/plain": {"schema": S}},
            })
            operation["x-contract-source"] = f"{route.endpoint.__module__}.{name}"
    spec["paths"]["/api/v1/immich"]["get"]["description"] = "Immich connection status; no credentials are returned. See the five states in ImmichStatusResponse."
    spec["paths"]["/api/v1/inputs"]["post"]["description"] = "Upload an img2img/edit reference (png/jpg/jpeg/webp, at most 20 MiB); returns an input_id for generation."
    components["ImmichStatusResponse"]["description"] = "Immich connectivity state without credentials."
    spec["info"]["description"] = (
        "Image Studio application API; successful JSON is not wrapped in a Scheduler envelope. "
        "Business routes attribute data to the current user; legacy trusted-network header/token/IP fallbacks remain supported. "
        "Use a verified VOS Bearer token for stable same-account ownership. V-Scheduler inference keys are not Image Studio management credentials. "
        "Scheduler binding accepts only the verified V-Scheduler application identity; execution callbacks require its separately provisioned executor token. "
        "Do not expose trusted-network fallback routes as an independent public account-authentication boundary."
    )
    spec["info"]["description"] += " 在 Image Studio 的模型列表或 GET /api/v1/models 中检查变体。仅当 current 下指定的主权重和所需组件均非空时才可就绪，Q4 与 Q8 不互相替代。缺少本机权重时 POST /api/v1/generate 返回 409，请补齐对应文件再提交。 POST /api/v1/scheduler/binding 保留并跳过空白或损坏的历史任务记录。已接收的未结束任务仍会阻止重新绑定（409），请等待任务结束再试。"
    spec["info"]["description"] += " Check variants in Image Studio or GET /api/v1/models. Readiness requires the named primary weight under current and all required components to be nonempty. Q4 and Q8 are distinct. If POST /api/v1/generate returns 409 for missing local weights, install the requested files and retry. POST /api/v1/scheduler/binding skips empty or corrupt historical job records without deleting them. Accepted active jobs still block rebinding (409). Retry after completion."
    app.openapi_schema = spec
    return spec

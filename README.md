# Image Studio

Scheduler 许可使用原生服务根地址 `http://image-studio-backend:5000`，
任务 API 仍为 `/api/v1`；该执行器不是 OpenAI `/v1` 上游，不能追加 `/v1`。

Image Studio is a VOS app for local Stable Diffusion / `stable-diffusion.cpp`
image generation. It provides a browser workspace for text-to-image requests,
job tracking, generated-file access, and Model Hub backed model management.

For an SSH compute deployment, Image Studio selects the published backend image
for the node's Profile. V-Scheduler prepares that image. Keep polling while the
deployment is pending, and prepare models after it is running. If image preparation
fails, check Image Hub upstream authentication and node connectivity in V-Scheduler.

When V-Scheduler mounts the target node's Model Hub export at `/modelhub-shared/export`, the worker can build a manifest for catalog models directly from the target node and verify it before registration. No main-node weights are required for this path. If the selected weights or mount are unavailable, preparation can fall back to copying from a ready model on the main node.

## Scope

- Generate images from prompts and continue from previously generated images
  through a local `sd-cli` compatible runtime.
- Keep VOS user sessions, language preference, and generated files separated
  under the app data path.
- Use VOS OIDC Fastpath when available, then verify tokens through VOS
  `/v1000/oauth2/userinfo`; legacy token probing is only a compatibility path.
- Expose HTTP APIs that same-account VOS apps can call through the VOS gateway.
- Manage required diffusion model files through Model Hub paths and APIs.
- Package as a VOS pull-mode app with `amd`, `amd-cuda`, `arm`, `arm-cuda`,
  `l4t`, and `thor` profiles.

## Runtime API

The VOS gateway exposes the backend at:

```text
/api/com.ictrek.image-studio
```

Main endpoints:

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/health` | Service health |
| `GET` | `/api/v1/about` | Runtime and path information |
| `GET` | `/api/v1/me` | Current session user key (who the token belongs to) |
| `GET` | `/api/v1/settings` | Current VOS user's app settings |
| `PUT` | `/api/v1/settings` | Save current VOS user's language preference |
| `POST` | `/api/v1/generate` | Create a generation job (non-blocking, returns job record) |
| `GET` | `/api/v1/jobs` | List current user's jobs |
| `GET` | `/api/v1/jobs/{job_id}` | Read one job |
| `DELETE` | `/api/v1/jobs/{job_id}` | Stop an active runtime, then delete the job and its generated files |
| `GET` | `/api/v1/outputs` | List generated files for current user |
| `GET` | `/api/v1/outputs/{job_id}/{filename}` | Download one generated file |
| `POST` | `/api/v1/inputs` | Upload an img2img / edit reference image (png/jpg/jpeg/webp, ≤20MB), returns `input_id` |
| `GET` | `/api/v1/inputs` | List current user's uploaded reference images |
| `GET` | `/api/v1/inputs/{input_id}` | Download one uploaded reference image |
| `DELETE` | `/api/v1/inputs/{input_id}` | Delete one uploaded reference image |
| `GET` | `/api/v1/models` | List managed model definitions and state |
| `GET` | `/api/v1/v-router/registration` | Registration payload for V-Router to discover Image Studio's own ready local models |
| `POST` | `/api/v1/models/{key}/pull` | Trigger Model Hub pull from ModelScope |
| `POST` | `/api/v1/models/{key}/stop` | Stop an in-flight download (resumable) |
| `POST` | `/api/v1/models/{key}/sync` | Ask Model Hub to sync local model registry |
| `GET` | `/api/v1/immich` | Read per-user Immich settings (never returns the API key) |
| `PUT` | `/api/v1/immich` | Save per-user Immich base URL / API key (key is stored server-side, never returned) |
| `POST` | `/api/v1/jobs/{job_id}/immich-upload` | Queue a succeeded job's outputs for upload to Immich (`?force=true` re-queues already completed outputs) |
| `POST` | `/api/v1/jobs/{job_id}/immich-upload/retry` | Re-queue failed outputs |

## Immich Integration

Image Studio can upload completed images and videos to a self-hosted Immich
instance. The browser never talks to Immich directly — the backend holds the
credentials and performs the upload.

- **Zero-touch mode (no API key application needed)**: users never create or
  paste an Immich API key, and there is no Immich settings form or persisted
  credential of any kind — vos-exchange is the only path. On the first upload
  the backend posts the caller's VOS access token to Immich's
  `POST /oauth/vos-exchange` endpoint, which verifies the token (issuer,
  audience and JWKS signature), resolves or creates the matching Immich user,
  and returns a dedicated key limited to `asset.upload`. The key lives only in
  the backend's process memory: the upload queue, retries and background
  workers reuse it, it never touches disk, and a backend restart simply
  exchanges a fresh key on the next upload (the user must be present with a
  valid VOS token). No Immich admin credentials are involved anywhere.
  `GET /api/v1/immich` reports a connectivity status for the UI
  (`disabled` / `pending` / `connected` / `unreachable` / `error`, plus a
  `detail` reason), probed with a live Immich `server/ping`; requests without
  a VOS token are rejected with `409`, and disabling
  `IMAGE_STUDIO_IMMICH_AUTO_PROVISION` turns the feature (and Immich uploads)
  off.
- The Immich address goes through the platform internal gateway (Traefik
  `web-internal`, plain HTTP without TLS) and is addressed by app path prefix,
  so no per-app host port has to be memorised:
  `http://172.17.0.1:1182/app/com.ictrek.ai-album/api`. It is derived from
  `VOS_HOST_GW_IP` and `VOS_API_GW_PORT_INTERNAL` (default `172.17.0.1:1182`);
  set `IMAGE_STUDIO_IMMICH_API_URL` only to point somewhere else. The VOS
  userinfo endpoints used for token verification are derived the same way.
- Keys never touch disk and are never returned by any endpoint; the settings
  files carry no Immich fields at all.
- A cached key can stop being accepted by Immich — typically after Immich is
  redeployed/reinstalled and the same VOS identity maps to a different Immich
  user. A `401`/`403` while uploading is therefore treated as a stale-credential
  signal, not a final failure: the backend drops the cached key, re-runs
  `POST /oauth/vos-exchange` once with the remembered VOS token, and retries the
  same request with the new key. Only a rejection after that re-exchange (or a
  failed re-exchange) marks the upload as failed, so a redeployed Immich does
  not require a backend restart and the user does not need to retry by hand.
  Each upload attempt re-exchanges at most once, which keeps a failing exchange
  from looping.
- HTTPS certificate verification is on by default; set
  `IMAGE_STUDIO_IMMICH_VERIFY_SSL=false` only for a self-signed HTTPS Immich
  endpoint (disabling it exposes uploads to man-in-the-middle interception —
  prefer installing the Immich CA certificate instead). The internal gateway
  address is plain HTTP, where this flag has no effect.
- A generation job must be `succeeded` before its outputs can be uploaded.
  Each output is uploaded through:
  1. `POST /assets/bulk-upload-check` (SHA-1 dedupe),
  2. `POST /assets` only when the server reports the asset is new.
- Uploads run in a single background worker with a bounded retry for transient
  errors; status is persisted on the `JobRecord` (`immich_uploads`), and
  unfinished uploads are re-queued after a restart.
- Deleting a job removes its local queued uploads but never deletes remote
  Immich assets.
- Duplicate detection has three layers:
  1. Outputs already `queued`, `uploading`, `uploaded`, or `duplicate` on the
     `JobRecord` are skipped without contacting Immich.
  2. The SHA-1 checksum is checked with `POST /assets/bulk-upload-check`, so
     byte-identical outputs from *different* jobs are only stored once.
  3. Immich itself keys assets by `(deviceId, deviceAssetId)`.
- Because layer 1 is local state, deleting an asset in Immich does not make the
  job re-uploadable by default. Pass `?force=true` (the frontend asks for
  confirmation first) to re-queue completed outputs.

### Authentication and user isolation

Every request is resolved to a VOS user and all jobs, outputs, and settings
are stored under that user's key:

- **Inside VOS (recommended):** same-account apps call through the VOS
  gateway with the logged-in user's `Authorization: Bearer <token>`. The
  backend verifies the token through VOS OIDC/userinfo and attributes the
  data to that account automatically.
- **Outside VOS:** obtain an access token for the target VOS account, then
  call `https://<vos-host>/api/com.ictrek.image-studio/...` with the same
  `Authorization` header. The token's account owns whatever it creates.
  Output files also accept `?access_token=` for browser/image-tag usage.
- **No token:** the request falls into an anonymous bucket derived from the
  origin fingerprint; data is tied to no account and should only be used
  for quick tests.

## Model Sources And Model Hub Integration

`stable-diffusion.cpp` is not limited to SD 1.5. Image Studio's backend model
registry exposes the sd.cpp-supported image, image-edit, and video model
families. The UI shows every managed entry with its family, capabilities,
shared path, and download/sync actions.
The model management page can filter entries by supported capabilities such as
text-to-image, image-to-image, text-to-video, and image-to-video. Selecting
multiple capabilities uses AND semantics, so only model entries that support
every selected capability remain visible.

Most built-in entries are pulled by Model Hub from dedicated ModelScope runtime
repositories under `vivibit/image-studio-*`. Each repository contains the
curated file list Image Studio needs for exactly one model key: diffusion
weights plus required VAE, text encoder, vision encoder, tokenizer/config
files, or GGUF quants where the sd.cpp runtime expects them. The
`qwen-image-2.1` entry pulls its Q4_K GGUF, matching VAE, Qwen3-VL-8B text
encoder and F16 vision projector directly from the upstream ModelScope
repositories. Multi-source entries resolve each role file from the listed
repositories.

ModelScope downloads use the Model Hub compatible layout, so both sides stay in
sync:

```text
<shared>/export/ms/vivibit/image-studio-<key>/current/<repo-relative files>
```

`force=true` asks Model Hub to refresh the selected runtime repository. Image
Studio reads Model Hub's registry and task list to display pull progress,
local readiness, expected total size, and the resolved shared path.

All models resolve through the same shared-root convention:
```text
/modelhub/export/ms/vivibit/image-studio-<key>/current/
```

Quantized alternatives are exposed as model variants, not extra top-level
models: `GET /api/v1/models` still returns the 46 base model entries, and each
entry may include a `variants` list. Pass `model_variant` to generation or
`variant` to pull/stop APIs to use one of those quantized variants. Empty means
the default full-precision model. Variants can point to one or more ModelScope
repositories when a GGUF main model needs separate VAE or text-encoder files.
The frontend expands base models and variants into separate selectable entries
so quantized versions are visible and ordered independently.

When a model is ready, Image Studio resolves the named primary model file
under that directory (`.safetensors`, `.ckpt`, `.pt`, `.pth`, or `.gguf`) and
passes it to `sd-cli`.

`qwen-image-2.1` uses the selected text-to-image and image-editing combination:
`leejet/Qwen-Image-2.1-GGUF` (`qwen_image_2.1-Q4_K.gguf`),
`Comfy-Org/Qwen-Image-2.1` (`vae/qwen_image_2.1_vae_bf16.safetensors`) and
`Qwen/Qwen3-VL-8B-Instruct-GGUF` (`Qwen3VL-8B-Instruct-Q4_K_M.gguf` plus
`mmproj-Qwen3VL-8B-Instruct-F16.gguf`). The catalog entry declares the Qwen
VAE, text encoder and vision projector roles, supports `txt2img`, `img2img`
and `edit`, and expects 11,059,819,128 bytes in total. The worker image must
include an `sd-cli` build with Qwen Image 2.1 support, which passes the
projector through `--llm_vision` for reference-image editing.

## V-Router Integration

Image Studio has two separate V-Router integrations:

1. **Image Studio as a provider.** V-Router can discover or register Image
   Studio's own ready local models through `GET /api/v1/models` or
   `GET /api/v1/v-router/registration`. These models are exposed to V-Router
   with the `image-studio/` prefix and the `image_studio` protocol.
2. **Image Studio as a consumer.** Image Studio can read models already
   configured in V-Router from `IMAGE_STUDIO_V_ROUTER_API_URL`
   (default `http://v-router:8080`). Image Studio tries the `v-router` and
   `v-router-backend` aliases on `vos_default` first, then falls back to
   `IMAGE_STUDIO_V_ROUTER_HOST_API_URL` (default
   `http://host.docker.internal:22888`). It reports V-Router as unavailable
   only after every candidate fails. It adds eligible image/video
   entries to the generation picker with a `v-router/` key, calls V-Router's
   `/v1/images/generations`, `/v1/images/edits`, or `/v1/videos/generations`,
   and saves returned files into the normal Image Studio job output directory.

In the web UI, open **Models** to see a dedicated **V-Router cloud models**
section. It shows connection health and the number of eligible models, links to
V-Router for adding or editing providers through the current VOS shell route
(`/#/app/app-drawer/com.ictrek.v-router/v-router`, preserving the current
origin), and lists remote models separately
from models downloaded locally through Model Hub. The generation model picker
uses the same local/cloud grouping. A V-Router model is eligible when its model
row has an ID (`qualified` or `id`) and declares at least one of
`images/generations`, `images/edits`, `images/variations`, or
`videos/generations` in `endpoints`.

The consumer path filters out `image-studio/` rows returned by V-Router. This
prevents a routing loop where Image Studio calls V-Router, and V-Router routes
the request back into the same Image Studio instance.

`IMAGE_STUDIO_V_ROUTER_BASE_URL` is a different setting: it is the Image Studio
backend URL that V-Router should call when Image Studio is acting as a provider
(default `http://image-studio-backend:5000`). Do not set it to the V-Router API
URL.

## Video Generation

Video families (`wan21`, `wan22`, `wan21-t2v-14b`, `wan21-i2v-14b`,
`wan22-t2v-a14b`, `wan22-i2v-a14b`, `ltx-video`, `hunyuan-video`,
`hunyuan-i2v-720p`, `hunyuan-t2v-480p`, `minimax-h3`, `minimax-ref2va`,
`lingbot-video`) generate through the same job pipeline: the backend appends
`-M vid_gen`, passes the supported base parameters (`width`, `height`, `steps`,
`cfg_scale`, `sampler`, `seed`) plus `--video-frames` / `--fps`, and produces a
single browser-playable `output.webm`.
If sd-cli writes WebM-compatible VP8/VP9/AV1 frames with a Matroska container
doctype, the backend remuxes the file with ffmpeg before exposing it to the
browser; invalid AVI or non-WebM video payloads fail the job instead of being
served as `output.webm`.

Each model's `runtime.parameters` is the shared contract used by both frontend
controls and backend sd-cli argument assembly. Pure T2V models do not accept a
reference image; I2V/TI2V/Ref2VA models opt into `-i` or `-r` explicitly.
`--strength` and `batch_count` are not applied to video jobs. Families without
negative prompt support, or fixed-CFG families such as FLUX/turbo/MiniMax, have
those inputs disabled in the UI and normalized to runtime defaults on submit.
The same `runtime.parameters` contract covers advanced sd-cli controls exposed
in the UI/API: scheduler, clip skip, guidance, eta, flow shift, SLG, highres
fix, cache, RNG/prediction overrides, Qwen layered output, VAE tiling, temporal
tiling, VRAM budget, streaming, auto-fit, CPU offload, and backend assignment.
The generation workspace keeps model selection and common image controls in a
compact top toolbar, uses a wide generation canvas with a narrow task
inspector, and groups advanced and VRAM/runtime controls into expandable
sections. Video-specific controls only appear for video models.
The selected model entry and each model entry's last-used generation parameters
are stored in browser local storage. The reset action restores the current
model entry's runtime defaults without switching back to the first model.
Video jobs default to VAE tiling plus graph-split streaming with `max_vram=-2`
and retry VAE decode once on CPU when sd-cli reports CUDA/VAE allocation
failure.
Video jobs use a separate, much longer timeout
(`IMAGE_STUDIO_VIDEO_TIMEOUT_SECONDS`, default 3600).

Deleting a running generation job first terminates and waits for its `sd-cli`
process, then removes metadata and outputs. On service startup, persisted jobs
left in `queued` or `running` by an earlier process are reconciled to `failed`
with a retry message.

Notes:

- The Model Hub shared root must be mounted writable (the VOS package mounts
  it at `/modelhub` without `:ro`) so ModelScope downloads can land in
  `export/ms`.
- Multi-file families (FLUX, Qwen-Image, Wan, SeFi, Ideogram, ...) fetch only
  the Image Studio-selected runtime files; expect roughly 4-70 GB per family.

## Development

VOS development uses the V-Scheduler Model Hub at `http://v-scheduler-model-hub:6005` and gateway at `http://v-scheduler:8080` on `vos_default`. Override `MODEL_HUB_API_URL` when running outside that network or against a standalone Model Hub. To use another gateway in VOS development, set `IMAGE_STUDIO_V_ROUTER_API_URL`.

Backend:

```bash
pip install -r requirements.txt
uvicorn app.main:app --host 0.0.0.0 --port 5000 --reload
```

Frontend:

```bash
cd frontend
npm install
npm run dev
```

## Docker Images

The Dockerfiles default to ictrek mirrored base images rather than direct
Docker Hub names. Before building on a new target, mirror the base images on
the matching host:

| Profile | Host | Base image tags |
| --- | --- | --- |
| `amd`, `amd-cuda` | `tc232` | image tags `amd_YYYYMMDD` / `amd_cu128_YYYYMMDD` |
| `arm`, `arm-cuda` | `tc35` | image tags `arm_YYYYMMDD` / `arm_cu128_YYYYMMDD` |
| `l4t` | `tc192` | image tag `l4t_YYYYMMDD` |
| `thor` | explicit Thor build host only | image tag `thor_YYYYMMDD` |

Build script entrypoint:

```bash
./docker/build_image.sh --sheet AMD_with_cuda
./docker/build_image.sh --sheet AMD_with_mxn100
./docker/build_image.sh --sheet ARM_with_cuda
./docker/build_image.sh --sheet ARM_without_cuda
./docker/build_image.sh --sheet l4t
./docker/build_image.sh --sheet thor_spark
```

Backend tags remain profile-specific. The frontend is architecture-only: one
`amd_<date>` image is written to every selected AMD sheet, and one `arm_<date>`
image is written to every selected ARM, L4T, Thor, and SOPHON sheet. The L4T
host check only applies when building the backend; frontend-only runs may update
the shared ARM frontend tag for L4T and Thor sheets from an ARM build host.

## VOS Package

### Profile caps

The package declares VOS 1.1+ profile caps:

- `amd`: `arch: amd64`
- `amd-cuda`: `arch: amd64`, `software: [cuda]`
- `arm`: `arch: arm64`
- `arm-cuda`: `device-type: generic`, `arch: arm64`, `software: [cuda]`
- `l4t`: `device-type` any of `l4t` or `jetson`, `arch: arm64`,
  `software: [cuda]`
- `thor`: `device-type` any of `thor-spark` or `thor`, `arch: arm64`,
  `software: [cuda]`

Hosts that should enable the dedicated Jetson/L4T or Thor profiles must expose
the matching `/etc/vos/caps/*.yaml` `device-type` value; generic ARM CUDA
hosts should use `device-type: generic`.

```bash
cd ictrek.app
./scripts/package.sh
```

The package is written to `ictrek.app/dist/image_studio_<version>_pull.tar`.
For formal releases, use `ictrek.app/scripts/update_version.sh`; GitHub Actions
is the authoritative package builder and VOS App Store publisher.

The top-right **About** dialog reports the VOS app version, frontend and backend
image references, and the active deployment profile. These values are injected
by the VOS package at container startup, so they match the installed profile.


## Optional V-Scheduler admission

VOS packages require scheduling for local image and video jobs. `POST /api/v1/scheduler/binding` accepts only the verified VOS identity of V-Scheduler, preflights approved executors, and atomically saves a private `/data/scheduler.json` binding with a monotonically increasing revision. The binding contains separate app/executor credentials, a `models` map from native model or `model@variant` to executor ID, and calibrated `model_limits` for width, height, steps, batch count and video frames. High-resolution jobs also require approved high-resolution dimensions and steps. Missing bindings return 503; jobs exceeding calibrated limits return 422. Explicitly configured standalone deployments retain the existing optional scheduling mode.

Native local jobs use a durable local outbox and application job ID as the scheduler idempotency key, with `image.generate` or `video.generate` according to the actual job. Submission failure leaves the job queued for retry; it does not fall back to unscheduled computation. Executor start/inspect/cancel endpoints under `/api/v1/scheduler/executions` require the dedicated executor token and only accept bound local job references and calibrated inputs. A Linux lease supervisor stops and reaps the sd-cli child independently of Agent availability. Retry is allowed only after the previous attempt is confirmed stopped; outputs remain owned by Image Studio.

Bindings also match the complete stable `execution_settings` object. Local scheduler bindings support two `model_parameters` modes for each model: a full calibration object matches the job's 19 memory-affecting backend, precision, cache, tiling and offload fields from `RUNTIME_PARAMETER_FIELDS` in `app/services/scheduler.py`, while `{"policy":"application"}` delegates runtime parameter checks to Image Studio's model catalog. Local calibration comparisons do not use `has_reference`; reference-image jobs are allowed only for models listed in the binding's `reference_models`. An absent or empty `reference_models` list denies reference-image jobs. Text lengths are bounded by `prompt_characters` and `negative_prompt_characters`. An uncalibrated runtime combination or oversized input is rejected before job execution, even when its model and image dimensions are approved. Remote compute registrations continue to match their full registered parameter set, including reference-input presence.

During upgrades, an authenticated, executor-approved binding may replace the private legacy standalone scheduler configuration, or a lower-revision binding whose runtime settings have changed. Neither legacy nor stale settings authorize inference; insecure files and revision rollback remain rejected. Existing jobs and model files are preserved.

This adapter supports native local image generation, not local video jobs. V-Router jobs retain their route, with local upstream admission configured once in V-Router; cloud upstreams bypass local scheduling. Before deleting a managed Image Studio job, cancellation must reach a stopped terminal state.

Image Studio's own local model jobs go directly through its Scheduler adapter, including jobs submitted by another app to its native model API. Other apps may also reach that same adapter through V-Router. Remote forwarding uses a separate concurrency pool and does not hold a local compute slot. Cloud result downloads retry temporary connection/CDN failures without submitting another generation; VOS authorization is sent only to result URLs on the V-Router origin.
# V-Scheduler 接入

VOS 的 `SD_CPP_EXTRA_ARGS` 默认 `--threads 4`，由现有生成器真实传给原生 sd-cli；其完整字符串的 SHA-256 进入 `execution_settings`。修改线程或其他原生参数后必须重新校准，不能沿用旧资源预算。此配置不等于已经证明峰值低于四核，最终授权仍以实测为准。

VOS 安装依赖统一应用 `com.ictrek.v-scheduler`，打包时从已发布的 GitHub Release 或应用商店解析依赖版本，查询失败则停止打包。模型管理默认地址为 `http://v-scheduler-model-hub:6005`；保留 `MODEL_HUB_API_URL` 配置键供现有安装升级使用，已有安装需将该参数切换到新地址。

共享模型目录继续使用 `MODEL_HUB_SHARED_MODELS_PATH`（默认 `/data/vos_workspace/model_hub`），保留现有模型、导出路径和下载记录。统一模型网关仍使用 `http://v-router:8080/v1`；资源调度接口为 `http://v-router:8080/scheduler/api/v1`。接入及资源授权契约见 [V-Scheduler 接入指南](https://github.com/ictrektech/V-Scheduler/blob/main/docs/application-integration.md)。模型目录可见不代表本地推理已获调度授权。

## 应用生命周期与资源停止

VOS 安装后，应用通过 Scheduler 的可信绑定获得 `lifecycle_protocol_version=1`，自动登记已批准的执行器并定时上报应用心跳；节点遥测仍由 V-Scheduler 的内置组件采集，不需要用户安装 Agent。正式入口为 `http://v-scheduler:38120/api/v1`，兼容别名继续可用。模型目录、原有安装参数和模型下载方式不变。

在 V-Scheduler「节点管理 → 应用统一接入」可查看实际节点、批准预算和运行中的执行。同步计算使用「停止并卸载」，异步任务使用「取消」；停止请求本身不释放预算。应用确认原生调用/子进程退出并卸载权重后才提交原执行的停止证明。未知执行或确认失败继续保留预约，避免把仍在运行的计算当成空闲；确认回执保存在应用私有目录，可在重启后重试。阻塞式原生调用须等待其实际返回，不能承诺立即中断。

完整流程、身份和接口见 [V-Scheduler 统一接入指南](https://github.com/ictrektech/V-Scheduler/blob/main/docs/application-integration.md#unified-lifecycle)。

仅应用层变更可在对应架构构建机设置 `IMAGE_STUDIO_APPLICATION_BASE_IMAGE=<已核验的同 profile 发布镜像>`，再运行原有 `docker/build_image.sh --sheet <sheet> --component backend`。此方式保留原生依赖与已校准的运行环境，只替换当前 `app/`；变更原生依赖或推理参数时仍须完整构建。

同一天需要再次发布前端时，在 `--component frontend` 构建中设置 `IMAGE_STUDIO_FRONTEND_TAG_SUFFIX` 生成新镜像标签，已发应用包仍使用原标签。 For a second frontend release on the same date, set `IMAGE_STUDIO_FRONTEND_TAG_SUFFIX` with `--component frontend` to give the new image its own tag.

打包时，同一次飞书查表的结果写入主节点 Compose 服务的 `image` 和后端容器的 `IMAGE_STUDIO_BACKEND_IMAGES`。该环境变量是 JSON 对象，以 V-Scheduler 节点固定 Profile 为键，每项包含 Image Studio 的运行 Profile（`profile`）和发布时选定的完整镜像引用（`image`）。

| V-Scheduler 节点 Profile | Image Studio 运行 Profile |
| --- | --- |
| `amd-cpu` | `amd` |
| `amd-cuda` | `amd-cuda` |
| `arm-cpu` | `arm` |
| `arm-cuda` | `arm-cuda` |
| `jetson-orin` | `l4t` |
| `jetson-thor` | `thor` |

### 远端计算后端

1. 在 V-Scheduler 添加计算节点并设置固定 Profile。Scheduler 从已安装包的镜像清单匹配节点，自动开放这些部署目标。目标权重校验通过后即可注册。已有的匹配校准继续应用。任务在所选节点排队，资源和后端空闲后开始执行。
2. 以 VOS 系统管理员打开 Image Studio「模型 → 远端计算后端 → 管理部署」，选择节点并点「部署后端」。运行中后，NFS 节点会自动登记主节点已校验且分节点可读取的模型。节点使用自管理 Model Hub 时，选择模型并点「在此节点下载并登记」。复制模式下，从主节点已准备的模型中选择，点击「准备模型并注册」。
3. 部署面板显示下载或复制的进度和权重来源。NFS 不可读时检查主节点 Model Hub 和分节点挂载状态。复制中断后可重提同一部署和模型续传。修改节点权重设置后，旧登记停止接受新任务，已接收任务结束后按新来源重新登记。
4. 在「生成 → 计算节点」选择该部署。任务、参考图和下载仍使用当前 VOS 用户上下文。详细字段见[中文 API 参考](ictrek.app/docs/api-reference.zh.md)和[英文 API 参考](ictrek.app/docs/api-reference.en.md)，应用内可打开「API → 完整接口与请求/响应字段」。

在运行中的节点模型行点击「删除远端模型」并确认。应用清理该模型在目标部署中的未完成与已校验副本，解除 V-Scheduler 登记。主节点、NFS 和目标 Model Hub 的共享权重会保留。模型准备尚在运行时等待结束，仍有排队和执行任务时等待任务结束。目标或通道中断后，可重试同一删除。部署需要支持删除的计算后端镜像。

As a VOS administrator, open **Models → Remote compute backends → Manage deployments**, choose a node and select **Deploy backend**. On primary NFS, models register after primary verification and target readability checks. On a node-managed Model Hub, use **Download on this node and register**. For copy mode, choose a model prepared on the primary and use **Prepare and register**. Open **Generate → Compute node** to select a registered placement. A policy change withdraws placements based on the previous source until the backend is idle and matching weights become ready.

管理员通过 `GET /api/v1/compute` 查看 `targets[].app_model_hub_nfs`。该布尔值默认是 `false`，SSH 节点配置为优先使用主节点只读 NFS 时为 `true`，实际可用性在准备模型时校验。Administrators can use `GET /api/v1/compute` to read `targets[].app_model_hub_nfs`. It defaults to `false` and is `true` for SSH targets configured to prefer primary read-only NFS. Model preparation verifies mount availability.

主节点可只协调远端任务。V-Scheduler 可以下发空的本机批准模型列表，建立部署和任务服务身份。本机生成仍要求对应模型的本机批准。

API 调用方可在 `GET /api/v1/compute/placements` 用 `node_id` 和 `model_id` 查找部署，再在 `POST /api/v1/generate` 传入该部署的 `compute_deployment_id`。返回的 `executor_id` 对应 V-Scheduler 执行器。未采用实测校准的部署返回空 `runtime_parameters` 和 `has_reference: null`，调用方可使用模型正常支持的生成参数和参考图模式。任务下发后可用 `metadata.scheduler_task_id` 核对调度实际执行的节点。

### Scheduling options

`POST /api/v1/generate` accepts an optional `scheduling` object:
```json
{"priority":"high","preemptible":false,"allow_preemption":true,"force_admission":false}
```
The default is background priority with all flags off. A low-priority job with
`preemptible:true` may yield to a consenting higher-priority request. Native exit
must be confirmed before release; restart uses a new attempt and fence and starts
from the beginning, with at most three attempts. User cancellation wins over restart;
a generation that already succeeded is never duplicated. Administrator force admission
uses the current request's Bearer identity without persisting it. An accepted task can
recover its idempotent receipt after restart; an unaccepted force request requires fresh
authorization. Force does not bypass hard budgets, stale telemetry or stop confirmation.
The V-Scheduler gateway accepts the equivalent `X-VScheduler-*` headers and passes the
options to this first-party executor. See the [unified guide](https://github.com/ictrektech/V-Scheduler/blob/main/docs/application-integration.md).

L4T SD-Turbo defaults to Q4 weights, `max_vram=1.5`, 128×128 VAE tiles and
`clip_on_cpu=true` from the original shared checkpoint. The short- and maximum-
length prompt cases completed under a 2304 MiB calibration cgroup ceiling; the
approved unified-memory budget is 2304 MiB, with node safety headroom retained.
The model list and generation API
both expose the effective profile defaults, including 512×512 and 4 steps for
SD-Turbo. Omitted API fields use those defaults; explicitly supplied dimensions
and runtime settings retain their normal calibration checks. The VOS package
uses fixed internal Model Hub / V-Scheduler service URLs.
The old generic SD-Turbo precision/VRAM/tile preset cached on L4T is corrected
on first load; prompts, dimensions and other saved settings are preserved.
Generated images can be opened with **Edit in PhotoCraft** in both the generation
conversation and job history. The handoff passes a same-origin output path;
`POST /api/v1/jobs/{job_id}/photocraft` uses the same account/session ownership as
generation and downloading, and returns a five-minute
ticket for that image only. PhotoCraft can fetch it with its own app identity;
the handoff does not expose or reuse the Image Studio user's VOS bearer token.
Tickets expire on timeout or backend restart, and deleted outputs remain unavailable.
These settings match its measured calibration; AMD CUDA retains its own
profile settings and calibration. Oversized or altered execution settings require a
matching approved calibration.

Scheduler validation errors (HTTP 422) are returned immediately and the rejected
job is marked failed, rather than retried forever in the local outbox. Deleting a
rejected, unaccepted job never submits new work. A preempted job waiting for its
next attempt is shown as queued.

Unaccepted durable outbox jobs may follow a refreshed approved binding. Rebinding
and submission share a lock so an in-flight submission cannot lose its receipt.
Accepted tasks and native execution still block binding changes until stopped.

自动接入同时兼容新版 VOS 身份接口和旧版 VOS 的 `user/check` 应用身份核验；只接受 V-Scheduler 的精确已启用服务身份，普通用户及其他应用不能交接授权。用户无需手工配置服务令牌，既有共享目录和兼容地址继续保留。

模型页面统一显示 V-Scheduler，添加云端模型入口打开 `com.ictrek.v-scheduler`；内部 `v-router` 协议标识及旧 API 路径仅用于兼容，不依赖单独的 V-Router 应用。

VOS 登录态同时支持直接存储和旧版 `{value: ...}` 包装的 access store；沿用用户令牌，不把应用 context 身份提升为用户身份。统一推理入口默认 `http://v-scheduler:8080`，旧 `v-router` / `v-router-backend` 继续回退，自定义网关地址优先级保持不变。


### 调度租约与冷调用

执行租约使用原子更新，续期不等待持久化磁盘刷写；任务状态和原生进程停止证明仍持久化。租约失效会标为可重试的执行失败，确认原生进程退出后，按已批准的 attempt/fence 和次数限制重跑；用户取消不重跑。

## Complete API reference

The in-app API page links to the complete interactive reference and OpenAPI JSON, including generation/job/input/output schemas, templates/settings, model downloads, PhotoCraft/Immich handoffs and the protected Scheduler binding/execution callbacks. The Swagger spec URL is relative so VOS reverse-proxy prefixes work. [English reference](ictrek.app/docs/api-reference.en.md) / [中文参考](ictrek.app/docs/api-reference.zh.md) include all 36 operations, shared field schemas, ownership boundaries, errors and a complete polling/download example. OpenAPI metadata does not add response filtering or alter existing handlers. This source-only documentation update is deferred to the next Image Studio release.

### Model access keys for remote deployments

In V-Scheduler, open **Models & Upstreams → Image Studio → Model settings** on the row for the target node. A VOS administrator can set domains, select capabilities supported by that deployment, and manage a model access key. Copy the complete `image-studio/<model>[@<variant>]@deployment-<id>` model ID. Use it with `POST /v1/images/generations`, `POST /v1/images/edits`, or `POST /v1/videos/generations` as listed by the model, and send the V-Scheduler key as a Bearer token. Use the returned ID with `GET /v1/images/jobs/{id}?model=<encoded-model-id>`; on success download each entry in `outputs` from `GET /v1/images/jobs/{id}/{filename}?model=<encoded-model-id>`. Use the same key and deployment ID for both steps. For request schemas, expected response fields, and errors, open **API documentation** in V-Scheduler.

### Image Studio · 校准策略 / Calibration policies

Image Studio 在匹配的节点、硬件和任务类型下优先使用原生模型 ID（含 @变体）的专属校准；没有专属条目时使用公共校准。公共策略 model_parameters={"policy":"application"} 由 Image Studio 按模型目录选择量化、VAE 等运行参数，不要求沿用 sd-turbo 的设置。模型须已上报且权重就绪。模型与上游 → Image Studio → 测试可验证调用。图片生成单批 1 张，最多 50 步，Thor 和 AMD CUDA 最大 1024×1024，Orin 和 ARM CPU 最大 512×512，公共策略关闭高清放大。422 超限时按报错中的字段、请求值和上限调整。专属严格条目仍校验完整参数。绑定接口 POST /api/v1/scheduler/binding 通过 reference_models 授权本机参考图。分节点注册返回的 model_limits.reference_allowed 仅在布尔值为 true 时允许公共策略使用参考图。GET /api/v1/compute/placements 的 has_reference 为 null 时可选参考图，为 false 时仅文生图。已有分节点注册需重新同步以获取新策略。接口地址和认证方式不变。

Image Studio uses the exact native model ID (including @variant) first, then a shared calibration for matching hardware, profile and task. With model_parameters={"policy":"application"}, Image Studio selects quantization and VAE settings from its catalog. Models must be advertised and weights ready. Use Models & Upstreams → Image Studio → Test. Shared image generation allows one image, up to 50 steps and no high-resolution pass. Maximum dimensions are 1024×1024 on Thor and AMD CUDA, 512×512 on Orin and ARM CPU. For HTTP 422, check the named field, requested value and maximum. Strict overrides still compare the full parameter set. POST /api/v1/scheduler/binding grants local reference access via reference_models. For remote application policies only model_limits.reference_allowed=true permits reference images. GET /api/v1/compute/placements returns has_reference=null for optional references and false for text-only generation. Sync existing remote registrations again to apply new rules. Routes and authentication are unchanged.

指定分节点提交 POST /api/v1/generate 时，若调度器拒绝已失效的后端或模型注册，返回 HTTP 409（COMPUTE_MODEL_NOT_REGISTERED）。任务标为失败，停止自动重试。请在算力管理中检查分节点状态与权重，重新注册模型后再提交。网络超时仍按原任务 ID 重试。

When the scheduler rejects a stale worker or model registration, POST /api/v1/generate with compute_deployment_id returns HTTP 409 (COMPUTE_MODEL_NOT_REGISTERED). The job fails and stops retrying. Check worker readiness and weights in compute management, register the model again and resubmit. Network timeouts still retry with the original job ID.

## 权重识别和任务绑定

在 Image Studio 的模型列表或 GET /api/v1/models 中检查变体。仅当 current 下指定的主权重和所需组件均非空时才可就绪，Q4 与 Q8 不互相替代。缺少本机权重时 POST /api/v1/generate 返回 409，请补齐对应文件再提交。

POST /api/v1/scheduler/binding 保留并跳过空白或损坏的历史任务记录。已接收的未结束任务仍会阻止重新绑定（409），请等待任务结束再试。

## Weight detection and job binding

Check variants in Image Studio or GET /api/v1/models. Readiness requires the named primary weight under current and all required components to be nonempty. Q4 and Q8 are distinct. If POST /api/v1/generate returns 409 for missing local weights, install the requested files and retry.

POST /api/v1/scheduler/binding skips empty or corrupt historical job records without deleting them. Accepted active jobs still block rebinding (409). Retry after completion.

### VAI build notifications

GitHub Actions reports new VAI product builds to the VAI Feishu group using repository secrets `FEISHU_APP_ID`, `FEISHU_APP_SECRET` and `VAI_FEISHU_CHAT_ID`. Failures include job and step details when available, plus a link to the run. VOS store publication is reported separately by vos-publisher.

For image builds, sync `.github/vai_notify.py` with the source and install Python 3. The build host uses `~/.feishu.json` and resolves the unique VAI group unless `VAI_FEISHU_CHAT_ID` is set. Notification failures preserve the build exit code. Covered scripts: `docker/build_image.sh`.

# Image Studio

## Offline startup

Once installation has completed and the images are present locally, booting or restarting the app offline reuses those images, and the platform stops contacting the external registry.

Whether the app starts is still decided by the platform's external-resource readiness gate: containers start only after the app storage space and other required resources are ready and the platform has created the `/var/run/vos/apps/com.ictrek.image-studio` runtime directory. The app package does not create that directory itself and does not disable the gate, so data is not written to the system disk before the storage volume is mounted. Local dependencies such as V-Scheduler and the shared model directory must still be ready, and the target images must be prepared before first installation or an upgrade.

This startup behavior does not change Image Studio API paths, authentication, requests, or responses.

When upgrading, keep the app storage and select the canonical Profile for the current backend. Map `amd` to `amd-cpu`, `arm` to `arm-cpu` and `l4t` to `jetson-orin`. Map `thor` to `jetson-thor` or `dgx-spark` according to the device. If it only advertises the legacy `thor-spark` identifier, select `jetson-thor`. Submit the new `profiles` explicitly for API upgrades. Select the matching old Profile when rolling back. Inference API requests stay the same.

Image Studio is a local image generation workspace powered by
`stable-diffusion.cpp`. It provides prompt-based generation, job history,
generated-file access, and model management.

> ⚠️ **Prerequisite: Model Hub**
>
> This app uses the Model Hub included in V-Scheduler. Make sure V-Scheduler is installed and ready before installing Image Studio.
>
> At install time, set `MODEL_HUB_SHARED_MODELS_PATH` to the same shared directory used by Model Hub. Most built-in Image Studio models are pulled by Model Hub from dedicated `vivibit/image-studio-*` ModelScope runtime repositories. `qwen-image-2.1` pulls its main weights, VAE, text encoder and vision projector directly from upstream ModelScope repositories. Use the Models tab to trigger pull or sync.

## Features

- Submit text-to-image jobs from the VOS page.
- Separate jobs and generated files automatically by current VOS user context.
- Same-account apps can call `/api/com.ictrek.image-studio`.
- Model files are owned by Model Hub and mounted through the same shared model directory.
- The UI supports Chinese and English, and saves the language choice in the
  current VOS user's app settings.
- The app prefers VOS OIDC Fastpath for the current platform user. Jobs,
  language settings, and generated files are separated by user context without
  exposing internal user directories in the UI.

## Model

Default model: `vivibit/image-studio-sd15`.

Expected path:

```text
/modelhub/export/ms/vivibit/image-studio-sd15/current/v1-5-pruned-emaonly.safetensors
```

If the model is missing, use the Models tab to trigger Model Hub pull or sync.

`qwen-image-2.1` supports text-to-image generation and reference-image editing. It needs the Q4_K diffusion weights, `qwen_image_2.1_vae_bf16.safetensors`, the Qwen3-VL-8B Q4_K_M text encoder and the F16 vision projector, 11.06 GB in total. The worker image must contain an `sd-cli` build with Qwen Image 2.1 support.

## Remote Compute

A system administrator opens **Models → Remote compute backends → Manage deployments** and deploys to a node matched by V-Scheduler. Choose **Prepare and register** for a model. A compatible worker generates the manifest and opens the files directly from its read-only `/modelhub-shared` mount. Use the primary application’s weights for chunked copy when shared files are unavailable. Registration requires verified weights and an approved configuration for the actual target. To resume an interrupted copy, select the same deployment and model.

Administrators can use `GET /api/v1/compute` to read `targets[].app_model_hub_nfs`. It defaults to `false` and is `true` for SSH targets configured to prefer primary read-only NFS. Model preparation verifies mount availability.

Signed-in users can select a registered deployment under **Generate → Compute node**. API callers send `compute_deployment_id` to `POST /api/v1/generate` and use the existing job and output routes. Use the approved dimensions, step count, reference mode and runtime settings for the target. Open **API → Complete API and request/response fields** for the contract.

On a running node, click Delete remote model on the model row and confirm. The app removes staged and verified copies of that model from the target deployment and removes its V-Scheduler registration. It keeps main-node and NFS files. Wait for preparation and queued or running jobs to finish. Retry the same deletion after a target or channel interruption. The compute backend image must support model deletion.

The preparation panel shows the current step. Source verification, copying, and target verification each show the processed and total MiB alongside the percentage. Older compute backends need an updated image to report verification progress.

## Install-Time Choices

After uploading the package, the installer shows the install location,
compute profile, and runtime parameters.

### Main Runtime Parameters

| Parameter | Default | Description |
| --- | --- | --- |
| `MODEL_HUB_SHARED_MODELS_PATH` | `/data/vos_workspace/model_hub` | Model Hub shared model root; select the same public directory as Model Hub |
| `MODEL_HUB_API_URL` | `http://v-scheduler-model-hub:6005` | V-Scheduler model-management API inside the VOS network; compatible configuration key |

User sessions, generation jobs, uploaded references, and outputs are stored in `${VOS_APP_STORAGE_PATH}/data`, assigned by VOS, and are no longer exposed as a public directory in the install form.

### Model access keys for remote deployments

In V-Scheduler, open **Models & Upstreams → Image Studio → Model settings** on the row for the target node. A VOS administrator can set domains, select capabilities supported by that deployment, and manage a model access key. Copy the complete `image-studio/<model>[@<variant>]@deployment-<id>` model ID. Use it with `POST /v1/images/generations`, `POST /v1/images/edits`, or `POST /v1/videos/generations` as listed by the model, and send the V-Scheduler key as a Bearer token. Use the returned ID with `GET /v1/images/jobs/{id}?model=<encoded-model-id>`; on success download each entry in `outputs` from `GET /v1/images/jobs/{id}/{filename}?model=<encoded-model-id>`. Use the same key and deployment ID for both steps. For request schemas, expected response fields, and errors, open **API documentation** in V-Scheduler.

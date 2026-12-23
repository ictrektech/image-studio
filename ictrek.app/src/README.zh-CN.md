# Image Studio

## 离线启动

安装完成且镜像已在本机后，断网开机或重启应用会复用本地镜像，平台不再向外部镜像仓库发起拉取。

应用是否启动仍由平台的外部资源就绪门控决定：应用存储空间等必需资源就绪、平台创建 `/var/run/vos/apps/com.ictrek.image-studio` 运行时目录之后，容器才会启动。应用包不自行创建该目录，也不关闭这项门控，避免应用早于存储挂载启动、把数据写入系统盘。V-Scheduler、共享模型目录等本地依赖仍需就绪；首次安装和升级须先准备目标版本镜像。

此启动行为不改变 Image Studio API 的路径、鉴权和请求响应。

从旧版升级时保留应用存储，选择原后端对应的标准 Profile。`amd` 选 `amd-cpu`，`arm` 选 `arm-cpu`，`l4t` 选 `jetson-orin`。`thor` 按设备选择 `jetson-thor` 或 `dgx-spark`，设备仅报告旧 `thor-spark` 标识时选择 `jetson-thor`。API 升级须显式提交新 `profiles`。回退选择旧包对应的 Profile。推理 API 保持一致。

Image Studio 是基于 `stable-diffusion.cpp` 的本地图像生成工作台，提供文生图、
任务记录、输出文件访问和模型管理。

> ⚠️ **前置依赖：Model Hub**
>
> 本应用使用 V-Scheduler 内置的 Model Hub。请在安装 Image Studio 前确认 V-Scheduler 已安装并就绪。
>
> 安装时 `MODEL_HUB_SHARED_MODELS_PATH` 应选择与 Model Hub 相同的共享目录。多数内置模型由 Model Hub 从 `vivibit/image-studio-*` ModelScope 独立运行仓库拉取，`qwen-image-2.1` 直接从上游 ModelScope 仓库拉取主权重、VAE、文本编码器和视觉投影；首次使用时可在“模型管理”页面触发下载或同步。

## 功能

- 在 VOS 页面中输入 prompt 并提交生成任务。
- 生成任务和输出文件按当前 VOS 用户上下文自动隔离。
- 同账户应用可通过 `/api/com.ictrek.image-studio` 调用生成 API。
- 模型文件由 Model Hub 管理，Image Studio 挂载同一个共享模型目录。
- 页面支持中文和 English，用户切换后会保存到当前 VOS 用户的应用设置。
- 应用优先使用 VOS OIDC Fastpath 识别当前平台用户；生成任务、语言设置和
  输出文件会自动按用户上下文分隔，界面不显示内部用户目录。

## 模型

默认模型为 `vivibit/image-studio-sd15`，预期路径：

```text
/modelhub/export/ms/vivibit/image-studio-sd15/current/v1-5-pruned-emaonly.safetensors
```

如模型未就绪，可在“模型管理”标签页触发 Model Hub 下载或同步。

`qwen-image-2.1` 提供文生图和参考图编辑。它需要 Q4_K 扩散权重、`qwen_image_2.1_vae_bf16.safetensors`、Qwen3-VL-8B Q4_K_M 文本编码器和 F16 视觉投影，共 11.06 GB。运行镜像必须包含支持 Qwen Image 2.1 的 `sd-cli`。

## 远端计算

系统管理员打开「模型 → 远端计算后端 → 管理部署」，选择 V-Scheduler 匹配的节点并部署后端。后端运行后选择模型，点击「准备模型并注册」。兼容的 worker 直接从只读挂载 `/modelhub-shared` 生成清单并读取权重。共享不可用时，从主应用分块复制。权重校验通过且目标节点匹配批准配置后，模型会自动登记。复制中断后可为同一部署再次准备该模型以续传。

管理员可通过 `GET /api/v1/compute` 查询 `targets[].app_model_hub_nfs`。该布尔值默认是 `false`，SSH 节点配置为优先使用主节点只读 NFS 时为 `true`。准备模型时校验实际挂载。

已登录的用户可在「生成 → 计算节点」选择已登记的部署。API 调用者在 `POST /api/v1/generate` 中传 `compute_deployment_id`，任务和产物继续通过原接口获取。按目标节点批准的尺寸、步数、参考图模式和运行配置提交。请求字段和状态见应用内「API → 完整接口与请求/响应字段」。

在运行中的节点模型行点击「删除远端模型」并确认。应用清理该模型在目标部署中的未完成与已校验副本，解除 V-Scheduler 登记。主节点和 NFS 上的文件会保留。模型准备尚在运行时等待结束，仍有排队和执行任务时等待任务结束。目标或通道中断后，可重试同一删除。部署需要支持删除的计算后端镜像。

准备面板显示当前阶段。主节点校验、复制和目标节点校验分别显示已处理和总 MiB，以及百分比。旧计算后端需要更新镜像才能上报完整校验进度。

## 安装时需要选择的内容

上传安装包后，安装界面会展示安装位置、计算平台 profile 和运行参数。

### 主要运行参数

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `MODEL_HUB_SHARED_MODELS_PATH` | `/data/vos_workspace/model_hub` | Model Hub 共享模型根目录；安装时应选择与 Model Hub 相同的公共目录 |
| `MODEL_HUB_API_URL` | `http://v-scheduler-model-hub:6005` | VOS 网络内 V-Scheduler 模型管理 API，保留兼容参数名 |

用户会话、生成任务、上传参考图和输出文件写入 VOS 自动分配的 `${VOS_APP_STORAGE_PATH}/data`，不再作为公共目录显示在安装表单中。

### 分节点模型访问 Key

在 V-Scheduler 打开「模型与上游 → Image Studio」，展开目标节点一行的「模型设置」。VOS 管理员可设置领域、选择部署支持的能力并管理模型访问 Key。复制完整的 `image-studio/<model>[@<variant>]@deployment-<id>`，按目录端点通过 `POST /v1/images/generations`、`POST /v1/images/edits` 或 `POST /v1/videos/generations` 提交请求，使用 V-Scheduler Key 作为 Bearer 凭据。提交后用同一把 Key 调用 `GET /v1/images/jobs/{id}?model=<编码后的模型 ID>` 查询状态，成功后按 `outputs` 的文件名调用 `GET /v1/images/jobs/{id}/{filename}?model=<编码后的模型 ID>` 下载。请求字段、状态和错误详见 V-Scheduler 的「API 文档」。

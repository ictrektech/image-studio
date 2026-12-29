# Spec: 计算后端镜像更新与 BACKEND_STATE_CONFLICT 治理

> 状态：已实现
> 分支：`main`（基于 `feat/matrix-resume-cancel` 合并后的 `main`）
> 代码基线：`app/routers/compute.py`、`app/services/weight_sync.py`、`frontend/src/pages/RemoteComputePanel.tsx`

## 1. 目标与范围

### 1.1 背景问题

1. 本地 Image Studio 应用更新后，远端计算节点的 Worker 镜像不会更新，「计算后端」面板也没有更新入口。
   - 控制器不支持原地修改部署镜像：`backend-deployments/{id}` 无 `PATCH`/`PUT`；`start` 固定使用原批准镜像。
   - 控制器要求部署 `image` 必须等于当前发布声明镜像（`backend-deployment-access/{app_id}` 返回的 `images[profile]`），否则报 `BACKEND_IMAGE_NOT_PUBLISHED`。
   - `docker/.env.dev` 中 `IMAGE_STUDIO_BACKEND_IMAGES` 为硬编码旧 tag，与平台当前声明镜像不一致。
2. 面板出现 `BACKEND_STATE_CONFLICT` 红字且不消失：
   - 本地 `.json` 记录在某次部署重启/权重重配置窗口内拿到控制器 409 `BACKEND_STATE_CONFLICT` 后标记为 `failed`；控制器随后已把模型激活，但 `.json` 不再被刷新。
   - `_schedule_model` 只看 `.registered` 判断无需重试；`compute_overview` 只修正 `transferring` 和 `registered`，不修正 `failed`。
   - 控制器在 `POST /transfers`、`POST /models` 等接口要求部署满足 `state='running' AND last_error IS NULL AND NOT weight_reconfiguring`，不满足即返回 409 `BACKEND_STATE_CONFLICT`。
   - 前端错误映射表未覆盖 `BACKEND_STATE_CONFLICT` 等错误码，统一显示「远端计算操作失败。」。

### 1.2 本次范围

- 包含：
  - 目标镜像优先取平台声明镜像（`grant.images`），本地 catalog 仅作回退。
  - 后端新增异步「更新镜像」接口（删除旧部署并重建新部署），持久化升级记录并在总览中返回。
  - 前端「计算后端」面板新增更新镜像按钮、确认弹窗、升级中/失败状态展示。
  - `BACKEND_STATE_CONFLICT` 自愈（总览状态对齐控制器真实激活状态）、自动 reconcile 条件收紧与防队头阻塞、部署未就绪导致的冲突归入 `waiting_agent` 自动重试、失败模型手动「重试」按钮、前端错误码友好文案与错误码透出。
- 不包含：
  - 修改 V-Scheduler 控制器（其不支持原地换镜像）。
  - 跨应用统一发布配置中心的改造；不改动打包脚本生成 catalog 的方式。
  - 不做自动强杀任务（遇到 `BACKEND_TASKS_ACTIVE` 直接失败退出并提示用户）。

## 2. 执行命令

```bash
# 后端全量单测
uv run python -m unittest discover -s tests

# 后端指定测试
uv run python -m unittest tests.test_compute tests.test_compute_upgrade

# 前端单测与构建
cd frontend
bun run test
bun run typecheck
bun run build
```

## 3. 文件职责

- `app/routers/compute.py`：目标镜像解析、升级接口与后台升级流程、总览自愈、reconcile 条件、冲突分类。
- `tests/test_compute.py`：现有测试（保持兼容）。
- `tests/test_compute_upgrade.py`：镜像声明优先、升级成功/幂等/失败/并发、总览自愈、reconcile 防阻塞与手动重试清冷却。
- `frontend/src/api/client.ts`：`ComputeUpgrade` 类型、`ComputeOverview.upgrades`、`api.upgradeCompute`。
- `frontend/src/lib/compute/remoteCompute.ts`：纯函数（镜像版本展示、镜像差异判断、节点活跃升级查询、错误码文案映射），供面板与单测共用。
- `frontend/src/lib/compute/remoteCompute.test.ts`：vitest 单测。
- `frontend/src/pages/RemoteComputePanel.tsx`：更新镜像 UI、模型重试按钮、状态轮询与错误提示。
- `frontend/src/i18n/index.ts`：简体中文、繁体中文、英文三语文案。

## 4. 核心契约与数据模型

### 4.1 目标镜像解析（`_targets`）

- 保留 `_catalog()` 非空作为计算后端启用开关；`entry` 提供 `runtime_profile`。
- 从 `GET backend-deployment-access/{APP_ID}` 响应取 `grant.get("images")`（形如 `{"jetson-thor": "registry/...:thor_20261223_qwen21", ...}`）。
- 对授权节点，`image = declared.get(profile) if isinstance(declared.get(profile), str) and declared.get(profile) else entry["image"]`。
- 每个 target 附带 `app_version = settings.app_version`（目标声明镜像对应的当前应用版本）。
- 仍校验 `image.rsplit(":", 1)[0] in grant["repositories"]`。
- 效果：生产、`main`、各 worktree 与 `make vos-dev` 下发给控制器的 `image` 始终与平台当前声明一致，不再因本地 `.env` 旧 tag 报 `BACKEND_IMAGE_NOT_PUBLISHED`。

### 4.2 升级记录 `ComputeUpgrade`

存储文件：`settings.data_dir / "compute" / "upgrades" / f"{deployment_id}.json"`，原子写入。

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `deployment_id` | string | 被升级的原部署 ID（32 位十六进制） |
| `target_kind` | `"ssh" \| "cluster"` | 目标类型 |
| `target_id` | string | 目标节点 ID |
| `state` | `"running" \| "succeeded" \| "failed"` | 升级记录状态 |
| `phase` | `"deleting" \| "creating" \| null` | `running` 时的当前阶段 |
| `new_deployment_id` | string \| null | 新部署创建成功后的 ID |
| `error` | string \| null | 失败原因错误码 |

进程内守卫：
- `_upgrade_tasks: dict[str, asyncio.Task]` 记录本进程运行中的升级任务。
- `_changing` 在升级全程包含 `deployment_id`，复用其阻止 `_reconcile`、模型准备/删除、启停/删除等并发操作。

总览接口 `GET /api/v1/compute` 响应新增 `upgrades: list[ComputeUpgrade]`：
- 扫描 `upgrades/*.json` 全部返回。
- 若磁盘记录为 `running` 但 `deployment_id not in _upgrade_tasks`（后端进程重启导致中断），改为 `state="failed"`、`error="COMPUTE_UPGRADE_INTERRUPTED"` 并落盘。
- 若镜像已一致而未执行升级，直接写入并返回一条 `state="succeeded"` 记录。

### 4.3 升级接口与流程

`POST /api/v1/compute/deployments/{deployment_id}/upgrade`，返回 202 + `ComputeUpgrade`。

**路由顺序约束**：该路由必须声明在 `@router.post("/deployments/{deployment_id}/{action}")` 之前，避免被 `{action}` 捕获导致 422。

同步预检（失败立即返回 HTTP 错误，不启动后台任务）：
1. `deployment_id` 不匹配 `_DEPLOYMENT_ID` → 422 `INVALID_BACKEND_DEPLOYMENT_ID`。
2. `deployment_id` 在 `_upgrade_tasks` 或 `_changing` 中 → 409 `COMPUTE_UPGRADE_BUSY`。
3. 调用 `_worker_deployment` 确认归属（非本应用或非 worker 模式 → 404 `COMPUTE_DEPLOYMENT_NOT_FOUND`）。
4. 在 `_targets` 中查找与 `(deployment["target_kind"], deployment["target_id"])` 匹配的 target；不存在 → 409 `COMPUTE_TARGET_NOT_APPROVED`。
5. 若 `deployment["image"] == target["image"]`：写 `state="succeeded"`、`phase=None`、`error=None` 记录并返回（幂等，不删旧实例）。

后台任务 `_run_upgrade`（不在请求内阻塞数分钟）：
1. `phase="deleting"` 落盘；`_cancel_preparations(deployment_id)`。
2. 调用控制器 `DELETE backend-deployments/{id}`：
   - 404 视为已删除，进入轮询。
   - `BACKEND_TASKS_ACTIVE` 立即抛出，外层记为 `failed`。
   - `BACKEND_BUSY` / `BACKEND_STATE_CONFLICT` 最多重试 5 次（每次间隔 `_UPGRADE_RETRY_INTERVAL` = 3 秒）；仍失败抛 `COMPUTE_UPGRADE_DELETE_CONFLICT`。
3. 轮询 `GET backend-deployments/{id}` 直到 `state == "removed"` 或 404（超时 `_UPGRADE_DELETE_TIMEOUT` = 600 秒，间隔 `_UPGRADE_POLL_INTERVAL` = 5 秒）：
   - `cleanup_failed` 状态再发一次 `DELETE` 尝试重试清理。
   - 超时 → 抛 `COMPUTE_UPGRADE_DELETE_TIMEOUT`，升级记录标 `failed`。旧实例可能仍在，前端恢复可点状态。
4. 删除控制器确认 `removed` 后，清理本地属于旧 `deployment_id` 的 preparation 文件（`.json`、`.registered`、`.disabled`）。
5. `phase="creating"` 落盘；调用 `POST backend-deployments`，body 与 `deploy_backend` 相同，但 `request_key` 为新生成的 `upgrade-<32hex>`，`image` 为 `target["image"]`（`config` 携带 `"app_version": settings.app_version`）：
   - 409（如 `BACKEND_PORT_IN_USE`、`BACKEND_BUSY`、`BACKEND_STATE_CONFLICT`）最多重试 5 次（间隔 5 秒）。
   - 成功 → 写 `state="succeeded"`、`new_deployment_id=created["id"]`。
   - 失败 → 写 `state="failed"`、`error=<错误码>`；若旧部署已删且新部署未建成，节点回到未部署状态，前端普通「部署后端」按钮可用作兜底。
6. 新部署进入 `running` 后由现有 `_reconcile` 自动准备并注册模型（NFS/shared 模式只需校验与注册，无需重传大权重文件；本地拷贝模式会重新拷贝权重）。

`compute_overview` 部署列表原有逻辑不变（`removed` 的前端过滤在前端完成），新部署会自动出现在 `deployments` 中。

## 5. 功能需求与验收标准

### FR-1 目标镜像跟随平台声明

- Given 平台 `grant.images["jetson-thor"]` 为 `:thor_20261223_qwen21`，本地 catalog 为 `:thor_20261217_weights94`，When 调 `_targets` 或 `compute_overview`，Then `target.image` 为 `:thor_20261223_qwen21`。
- Given `grant` 未返回 `images`，When 调 `_targets`，Then `target.image` 回退为本地 catalog 的 `entry["image"]`。

### FR-2 镜像版本展示与差异提示

- 版本标签优先显示 app 版本而非时间：
  - `ComputeTarget.app_version` 为当前应用版本（`settings.app_version`）。
  - `ComputeDeployment.app_version`：若 `row.image == target.image` 直接取 `settings.app_version`（不发请求）；否则对 `running` 且有 `endpoint` 的部署请求 `GET {endpoint}/health` 的 `version` 字段并缓存（命中缓存 30 秒，失败/无版本缓存 10 秒）。
  - 版本传递链路（评审后修订）：Worker 镜像内没有 `IMAGE_STUDIO_APP_VERSION` 环境变量（默认会是 `"0.0.0"`），因此部署请求 `deploy_backend` 与 `_run_upgrade` 都在 `config` 中传 `"app_version": settings.app_version`。控制器将 `config` 原样编码进 `V_SCHEDULER_BACKEND_CONFIG_B64` 传给 Worker。
- `app/worker.py` 的 `deployed_worker()` 读取 `config.app_version`（非空且不为 `"0.0.0"` 时写入 `settings.app_version`），`/health` 返回 `{"version": settings.app_version, ...}`；老版本 Worker 镜像的 `/health` 无 `version` 字段，返回 `None`；`_worker_app_version` 忽略 `"0.0.0"`。
- 节点级互斥：`_upgrading_targets`（`(target_kind, target_id)` 集合）在升级任务运行时占位。升级期间同一节点再次调用 `upgrade_backend` 或普通 `deploy_backend` 均返回 409 `COMPUTE_UPGRADE_BUSY`。检查与占位之间无 `await`，单进程 asyncio 下原子。
- 停机清理：`stop_reconciliation` 一并取消 `_upgrade_tasks` 并等待结束，随后调用 `_collect_upgrades()` 将磁盘仍为 `running` 但任务已不存在或已结束的记录落盘为 `COMPUTE_UPGRADE_INTERRUPTED` 并释放对应锁（覆盖「任务创建后尚未调度即被取消」的边界）。
- 前端展示优先级：`row.app_version` →（镜像与 target 相同时 `target.app_version`）→ 回退 `imageVersion(row.image)`（tag 日期与后缀，如 `2026-12-23 · qwen21`）。标签前缀文案为「应用版本」（`remoteComputeAppVersion`）。更新目标提示显示 `target.app_version`（如 `→ 0.0.97`）。
- Given 某节点存在非 `removed` 部署且存在匹配的 `target`，且 `row.image !== target.image`，When 无进行中升级，Then 卡片显示「更新镜像」按钮与版本差异提示。
- Given 点击「更新镜像」，When 用户在确认框确认，Then 调用 `api.upgradeCompute(row.id)` 并开始轮询；若返回幂等 `succeeded`，提示已是最新并 `refresh()`。

### FR-3 升级过程状态与操作互斥

- Given 节点存在 `state="running"` 的 upgrade 记录，Then 前端显示「正在更新镜像」及当前阶段（删除旧实例 / 创建新实例），并禁用该节点的部署、更新、启停、移除、模型准备/删除/重试按钮。
- Given 节点存在 `state="failed"` 的 upgrade 记录，Then 前端显示失败 Alert 和友好错误原因；旧部署仍存在时「更新镜像」可再次点击，旧部署已删除时普通「部署后端」可用。
- Given 后端升级过程中再次收到同 deployment 的 upgrade 请求，Then 返回 409 `COMPUTE_UPGRADE_BUSY`。
- Given 旧部署有活跃任务（控制器返回 `BACKEND_TASKS_ACTIVE`），When 升级执行 DELETE 失败，Then upgrade 记为 `failed` 且 `error="BACKEND_TASKS_ACTIVE"`，旧部署保留不删、不创建新部署，前端显示「存在活跃任务」提示。

### FR-4 总览自愈、绑定对账与 reconcile 条件收紧

- 控制器绑定对账 `_reconcile_registrations(ready, running_rows)` 在 `compute_overview`、`compute_placements` 和 `_reconcile` 中调用，不增加额外 HTTP 请求：
  - 对控制器 `GET .../models` 中每个已激活绑定，若本地 `.registered` 缺失或其 `executor_id` 与控制器不一致，且不在 `_pending`、无 `.disabled` 标记，则以控制器当前 `executor_id` 为准重建 `.registered` 与 `.json`，沿用本地 `source_revision`、`weight_source`，并补齐 `node_id`、`runtime_profile`。
  - 校准回执不得为空字典：优先沿用当前记录的合法 `model_limits`/`model_parameters`；否则从同一 `(node_id, model_id, runtime_profile)` 的旧 `.registered`（`node_id` 忽略 `compute-` 前缀）继承合法校准回执；仍无合法回执时使用未校准兜底 `model_limits: {}`、`model_parameters: {"policy": "direct"}`，使 placements 返回空 `runtime_parameters` 与 `has_reference: null`，避免提交时触发 `Runtime parameters are not calibrated for this model`。
  - `.registered` 与控制器 `executor_id` 一致但校准回执非法时，按上述规则修复 `.registered` 和 `.json`；仅 `.json` 为 `failed`/`interrupted` 时，把 `.json` 修正为 `registered`。
  - 手动删除模型产生的 `.disabled` 标记不会被动账覆盖。
- `_schedule_model` 优先核对控制器绑定：当 `ready[model_id] == .registered.executor_id` 且 `.registered.state == "registered"` 时直接跳过，不再因 `source_revision` 或 `weight_source` 差异重传（控制器不允许在不改变 `executor_id` 的情况下重新登记旧绑定）。控制器未绑定或 `executor_id` 不一致时仍走原有重传逻辑。

- Given 本地 `.json` 为 `state="failed"` 或 `"interrupted"`，该模型不在本进程 `_pending` 中，且控制器 `_ready_models` 已返回该 `model_id`，When 调 `compute_overview`，Then 返回给前端的该 preparation 为 `state="registered"`、`phase=None`、`error=None`、`executor_id` 取控制器返回值，并把磁盘 `.json` 同步修正为 `registered`。
- Given `compute_overview` 计算 `ready` 时，仅对 `app_id == APP_ID` 且 `state == "running"`、`endpoint` 非空、`last_error` 为空、`weight_reconfiguring` 为假的部署查询 `_ready_models`。
- Given `_reconcile` 遍历部署，跳过 `state != "running"` 或 `last_error` 非空或 `weight_reconfiguring` 的部署。
- Given 同一部署有多个候选模型，其中排在前面的模型处于 `_pending` 或 `_retry_after` 冷却中，When `_reconcile` 执行 `_schedule_model`，Then 跳过这些模型继续检查后面的模型，每轮每个部署最多新入队 2 个模型（`_AUTO_ENQUEUE_PER_ROUND = 2`）。

### FR-5 冲突分类、手动重试与前端提示

- Given `_prepare` 捕获 `HTTPException` 且 `exc.detail == "BACKEND_STATE_CONFLICT"`，When 复查部署详情发现请求失败或 `state != "running"` 或 `last_error` 非空或 `weight_reconfiguring` 为真，Then 记录为 `state="waiting_agent"`、`phase=None`、`error="BACKEND_STATE_CONFLICT"`，并按 `waiting_agent` 的 5 秒冷却自动重试；若部署确实健康 running，才记 `failed`（120 秒冷却）。
- Given 用户点击失败模型行的「重试」按钮（`running` 且 `item.state === "failed"` 时显示，NFS 模式同样显示），When 调用 `api.prepareComputeModel`，Then 后端 `_enqueue(..., automatic=False)` 清除 `(deployment_id, model_id)` 的 `_retry_after` 冷却并立即重新入队。
- 前端 `act()` 错误映射与提示：
  - `BACKEND_STATE_CONFLICT`：提示「部署当前状态不允许此操作，已刷新最新状态，请稍后重试」，并立即触发 `refresh()`。
  - `BACKEND_IMAGE_NOT_PUBLISHED`：提示镜像未在平台发布声明中。
  - `BACKEND_MODEL_BINDING_CONFLICT`：提示存在旧执行器绑定冲突，需先删除旧模型绑定再重试。
  - `BACKEND_REQUEST_CONFLICT`：提示幂等请求冲突，请刷新后重试。
  - `BACKEND_PORT_IN_USE`：提示端口仍被占用，请稍后重试。
  - `COMPUTE_UPGRADE_BUSY`：提示该后端正在更新或执行其它操作。
  - `COMPUTE_UPGRADE_DELETE_TIMEOUT` / `COMPUTE_UPGRADE_DELETE_CONFLICT` / `COMPUTE_UPGRADE_INTERRUPTED` / `COMPUTE_UPGRADE_FAILED`：给出对应可操作的失败提示。
  - 错误码未命中映射时：显示 `t.remoteComputeError` 并附上原始 `code`（如 `远端计算操作失败。（CODE）`），不再完全吞掉错误码。
- `overviewError` 保存具体错误消息字符串，总览加载失败时显示在 Alert 中并附错误码；面板展开时顶部提供手动「刷新」按钮。

## 6. 代码风格与边界

- Python 遵循现有 `app/routers/compute.py` 风格：模块级下划线私有状态、`HTTPException(status_code, "ERROR_CODE")`、`_atomic` 写 JSON。
- 前端遵循现有 TypeScript + React 函数组件风格，纯逻辑放 `lib/` 便于 node 环境 vitest 测试，不在组件测试中引入 jsdom。
- i18n 三语同步新增键，类型由 `typeof messages['zh-CN']` 约束，三语键集合必须一致。

## 7. 边界（Boundaries）

- Always：提交前运行后端 unittest、前端 vitest、`tsc` 与 `bun run build`；不提交密钥与 `.data` 文件。
- Ask first：修改控制器代码、改数据库表结构、自动跳过或强杀用户任务、自动清理远端共享模型文件。
- Never：使用旧 `request_key` 重复调用创建部署；未等 `removed` 就并发创建同节点新部署；把含 `token`/`executor_token` 的字段写入日志或 spec。

## 8. 完成判据与验证记录

- [x] `_targets` 优先使用平台声明镜像并有单测覆盖。
- [x] 异步升级接口、磁盘记录、并发互斥与中断标记实现并有单测覆盖。
- [x] 总览自愈、`reconcile` 条件与防阻塞、手动重试清冷却实现并有单测覆盖。
- [x] 前端更新按钮、确认弹窗、升级状态、模型重试与错误映射实现，三语 i18n 完整。
- [x] 后端全量单测、前端单测、类型检查与构建通过。
- [ ] 浏览器实际点击「更新镜像」与冲突提示验收（需人工或联调环境验证）。

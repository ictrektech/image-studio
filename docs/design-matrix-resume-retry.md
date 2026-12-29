# Spec：参数矩阵中断恢复、仅重试失败、取消未执行

> 文档类型：功能规格（spec），本文件是后续维护的唯一事实来源。
> 状态：已实现，待浏览器手工验收。
> 实现分支：`feat/matrix-resume-cancel`（基于 `main` 的 `9916ed7`）。
> 实现提交：`b3b4eb0`、`370f5ae`、`8a020f5`、`b070a00`。
> 实现 worktree：`/home/xjx/.herdr/worktrees/image-studio/feat-matrix-resume-cancel`。本文件未提交。

## 1. Objective（目标）

参数矩阵（`MatrixPage`）以最多 24 个参数组合批量生成图片。提交循环或生成阶段被中断时，原实现会丢失已提交的 `jobId`，或让取消的任务在磁盘上永远停在 `queued`。本规格定义三个分组级动作，让用户安全恢复和收敛一个矩阵分组。

目标用户：在单台机器、单个浏览器中使用 Image Studio 的用户。

成功标准：刷新或取消后，已提交组合不重复发送；失败与用户取消可区分；排队任务取消后不删除记录与图片。

**已确认的范围决策**

1. 只取消 `queued` 组合；`running` 组合继续跑完。
2. 「仅重试失败」不包含用户主动取消的组合。
3. 分组继续保存在当前浏览器 localStorage，不做跨设备同步。

**非目标（本期不做）**

- 跨浏览器、跨设备恢复矩阵分组。
- 后端新建矩阵批次表或二维表头批处理。
- 默认取消 `running` 任务。
- 多标签页同时操作同一分组的强一致性。
- `POST /generate` 的服务端幂等键。

## 2. Commands（命令）

在 worktree 根目录执行：

```bash
uv run python -m unittest discover -s tests
cd frontend && bun run test
cd frontend && bun run typecheck
cd frontend && bun run build
```

pre-commit 钩子（`.pre-commit-config.yaml`）执行后端 `unittest` 与前端 `tsc -b`。钩子依赖 worktree 内存在 `.venv` 与 `frontend/node_modules`；本地开发可软链接到主仓库对应目录。提交前必须恢复这两个依赖，否则钩子失败。

## 3. Project Structure（文件职责）

| 路径 | 职责 | 契约归属 |
| --- | --- | --- |
| `app/routers/api.py` | `POST /api/v1/jobs/{job_id}/cancel` 路由与参数校验 | API 契约 |
| `app/services/generation.py` | `cancel_job`、本地 `run_job`/`run_v_router_job` 取消落盘 | 取消状态契约（本地路径） |
| `app/services/scheduler.py` | `request_cancel`、`_outbox` 状态同步 | 取消状态契约（scheduler 路径） |
| `app/services/storage.py` | `save_job` 原子替换、`list_jobs`、启动孤儿清理 | 持久化 |
| `frontend/src/api/client.ts` | `api.cancelJob(jobId, onlyQueued)` | API 客户端 |
| `frontend/src/lib/matrix/matrix.ts` | `MatrixGroup` 模型、兼容归一化、payload 构造、原位保存 | 分组存储契约 |
| `frontend/src/lib/matrix/runControl.ts` | 格子状态分类、三个动作的目标下标计算 | 状态机与动作契约 |
| `frontend/src/lib/matrix/submitRunner.ts` | 可测试的提交循环、停止握手、锁释放顺序 | 提交执行契约 |
| `frontend/src/lib/matrix/exportPlan.ts` | 导出图对已取消格使用「已取消」占位 | 导出兼容 |
| `frontend/src/pages/GeneratePage.tsx` | runner 实例、任务状态引用、取消调度、toast | 页面编排 |
| `frontend/src/pages/MatrixPage.tsx` | 操作栏、确认弹窗、格子徽标、操作触发 | UI 契约 |
| `frontend/src/components/app/status-badge.tsx` | `cancelled` 配色 | 展示样式 |
| `frontend/src/i18n/index.ts` | 中、繁、英三语文案 | 文案契约 |
| `tests/test_job_cancel.py` | 后端取消与竞态测试 | 后端验收 |
| `frontend/src/lib/matrix/runControl.test.ts` | 分类与目标下标测试 | 状态机验收 |
| `frontend/src/lib/matrix/submitRunner.test.ts` | 提交循环与停止握手测试 | runner 验收 |
| `frontend/src/lib/matrix/matrix.test.ts` | 分组归一化与原位更新测试 | 存储验收 |
| `frontend/src/lib/matrix/exportPlan.test.ts` | 已取消格占位文案测试 | 导出验收 |

## 4. Code Style（约定）

- 状态判定写纯函数，放 `lib/matrix/runControl.ts`；副作用写 runner，放 `lib/matrix/submitRunner.ts`。
- 页面组件只负责编排与展示，不直接操作 localStorage 顺序或循环锁。
- 关键契约以类型定义为准，新增字段必须兼容旧 localStorage 数据。

核心契约示例（摘自 `frontend/src/lib/matrix/matrix.ts` 与 `submitRunner.ts`）：

```ts
export interface MatrixGroup {
  id: string
  createdAt: string
  prompt: string
  negative_prompt: string
  width: number
  height: number
  axes: MatrixAxes
  jobIds: string[]
  attempted?: boolean[]
  basePayload?: GeneratePayload
  compute?: MatrixComputeOverride
}

export interface MatrixSubmissionRunnerHooks {
  generate: (payload: GeneratePayload) => Promise<JobRecord>
  persistGroup: (group: MatrixGroup) => void
  mergeJobs: (jobs: JobRecord[]) => void
  refreshJobs: () => Promise<void>
  setBusy: (busy: boolean) => void
  setProgress: (progress: { done: number; total: number } | null) => void
}
```

## 5. Data Contract（数据契约）

### 5.1 任务状态表达

`JobRecord.status` 的取值不变：`queued | running | succeeded | failed`。用户取消表达为 `status="failed"` 且 `metadata.cancelled === true`。错误文案为「任务已取消」（本地）或「调度任务已取消」（scheduler）。

写入规则：

- 本地路径：`run_job` 与 `run_v_router_job` 捕获 `asyncio.CancelledError` 时，调用 `_mark_job_cancelled_on_disk(..., user_cancelled=False)`；仅当磁盘状态仍为 `queued`/`running` 时写 `failed`，不写 `metadata.cancelled`。`cancel_job` 取消 task 或子进程后，再以 `user_cancelled=True` 写 `metadata.cancelled=true`。
- scheduler 路径：`cancel_job` 只调用 `request_cancel`，不改写任务状态。`request_cancel` 仅在控制器确认 `state["status"] == "cancelled"` 时写 `metadata.cancelled=true`。`_outbox` 按控制器状态写 `status`/`error`/`outputs`。
- 幂等：已处于 `succeeded`/`failed` 的任务，`cancel_job` 直接返回，不改写终态。

### 5.2 分组存储契约

存储 key 为 `image-studio.matrix.groups`，上限 20 组。`jobIds` 与 `matrixCombos(axes)` 按下标一一对应。

| 字段 | 类型 | 语义 | 兼容规则 |
| --- | --- | --- | --- |
| `jobIds` | `string[]` | 已提交 `job_id`；空串表示未拿到 `job_id` | 旧数据保持原样，非字符串元素归一化为空串 |
| `attempted` | `boolean[]`（可选） | `true` 表示已对该下标发起提交请求 | 旧分组缺省视为全部 `true`；长度按 `jobIds.length` 对齐 |
| `basePayload` | `GeneratePayload`（可选） | 提交时的基础参数快照，重试与恢复优先使用 | 旧分组缺省时由分组 `prompt/negative_prompt/width/height` 加当前表单其余字段构造 |
| `compute` | `MatrixComputeOverride`（可选） | 提交时的算力部署覆盖快照 | 旧分组缺省视为无部署覆盖 |

`saveMatrixGroup` 的写入契约：已存在 id 原位替换，保持分组顺序；新 id 放到数组首位并截取前 20 个。该规则防止更新旧分组时挤掉最新分组。

## 6. API Contract（接口契约）

```text
POST /api/v1/jobs/{job_id}/cancel?only_queued=true
```

| 项 | 定义 |
| --- | --- |
| 鉴权 | `current_user_key(request)`，只操作当前用户任务 |
| 查询参数 | `only_queued: bool = False`。为 `true` 时，任务状态不是 `queued` 则直接返回当前记录，不调用 `cancel_job` |
| 200 | 返回最新 `JobRecord`。未知任务返回 404 |
| 409 | scheduler 控制器在 12 秒内未确认停止，异常由 `request_cancel` 抛出 |
| 副作用 | 只取消，不删除任务 JSON，不删除输出目录 |

不使用 `DELETE /api/v1/jobs/{job_id}` 做取消：该接口会删除任务记录与输出文件，导致矩阵格变成 `matrixMissingJob` 且丢图。不新增批量取消接口：前端对目标 `jobIds` 并发调用单任务接口，服务端 asyncio 自然并发，避免额外 schema 与部分失败聚合格式。

## 7. Functional Requirements（功能需求与验收标准）

### FR-1 提交中断恢复

**实现**：`submitRunner.ts` 首轮 `persistGroup(snapshot())` 立即建立分组；每格提交前写 `attempted[i]=true`，响应后写 `jobIds[i]` 并再次持久化。

- Given 24 个组合且提交进行到第 10 个时刷新页面；When 用户重新打开矩阵页并选择该分组；Then 前 10 个下标保持已提交或提交失败状态，第 11–24 个下标为 `unsubmitted`，点「恢复未完成」不重复提交前 10 个。
- Given `attempted[i]=true` 且 `jobIds[i]=''`；When 计算格子状态；Then 状态为 `submit-failed`，不属于「恢复未完成」的目标，属于「仅重试失败」的目标。

**已知残留窗口**：后端已创建任务、响应返回前浏览器崩溃时，该下标为 `submit-failed`，需要用户手动点「仅重试失败」。彻底消除需服务端幂等键（非目标）。

### FR-2 仅重试失败

- Given 分组中存在 `failed`、`submit-failed`、`cancelled`、`unsubmitted`、`queued`、`running`、`succeeded` 格；When 计算 `retry-failed` 目标；Then 仅包含 `failed` 与 `submit-failed`，不包含其余状态。
- Given 用户确认「仅重试失败」；When runner 执行目标下标；Then 使用 `matrixGroupBasePayload(group, payload)` 与 `group.axes` 构造 payload，套用 `group.compute`，成功后覆盖 `jobIds[i]`，旧失败任务记录保留在后端可查。
- Given 任一目标下标提交失败；When 本轮结束；Then `attempted[i]` 保持 `true`、`jobIds[i]` 写回空串，并显示部分失败提示。
- 种子规则：沿用 `combo.seed`。固定种子保持不变；`-1` 仍传 `-1`，由后端产生新随机种子。

### FR-3 取消未执行

- Given 分组中有 `queued` 格；When 用户点击「取消未执行」并确认；Then 前端并发调用 `api.cancelJob(jobId, true)`，服务端仅取消仍为 `queued` 的任务，返回 200 且文件与记录保留。
- Given 提交循环正在进行；When 用户点击「取消未执行」并确认；Then `matrixRunner.requestStop()` 使循环在当前请求后停止，剩余下标保持 `unsubmitted`，已入队且仍为 `queued` 的任务被取消；`running` 任务继续。
- Given 部分取消请求返回 409 或失败；When 汇总结果；Then 显示未确认取消数量，其余任务不受影响。

### FR-4 恢复未完成

- Given 分组中存在 `unsubmitted`、`submit-failed`、`failed`、`cancelled` 或 `missing` 格；When 用户确认「恢复未完成」；Then 仅对这些下标重新提交，跳过 `succeeded`、`queued`、`running`。
- Given 后端重启把活跃孤儿任务标为 `failed`（`storage.py` 启动清理）；When 用户加载该分组；Then 这些格为 `failed`，「仅重试失败」与「恢复未完成」均可恢复。
- Given 用户手动删除某个任务记录；When `jobsLoaded=true` 且 `jobIds[i]` 非空但查无任务；Then 状态为 `missing`，仅「恢复未完成」包含它。

### FR-5 锁定、顺序与并发安全

- Given 任一提交循环进行中；When 用户再次点击「恢复未完成」或「仅重试失败」；Then `matrixRunner.running` 为 `true`，新循环返回 `null`，不发起重复提交。
- Given 提交循环结束；When 收尾刷新 `refreshJobs()` 尚未完成；Then 运行锁与 `busy` 保持为 `true`，直到刷新完成后才释放并兑现 `done`，防止旧快照覆盖新任务。
- Given `cancelMatrixQueued` 等待 `requestStop()` 兑现；When 计算目标下标；Then 使用同步维护的 `jobsRef.current` 与 localStorage 最新分组，不发起额外全量 `listJobs()` 查询。

### FR-6 展示与导出兼容

- Given `job.status === 'failed'` 且 `metadata.cancelled === true`；When 渲染矩阵格或导出图；Then 显示「已取消」徽标与占位文案，不显示红色错误文案。
- Given 提交后 `attempted[i] === false` 且 `jobIds[i] === ''`；When 渲染矩阵格；Then 显示「未提交」占位。
- Given `jobsLoaded === false` 且 `jobIds[i]` 非空但未查到任务；When 分类格子；Then 状态为 `unknown`，不纳入任何操作目标，防止误取消运行中任务。
- 三个操作在提交前弹出确认框，文案显示准确的目标数量。操作栏的摘要统计非零状态。

## 8. State Model（状态机与动作映射）

分类优先级由 `classifyMatrixCell(group, index, job, jobsLoaded)` 定义：

1. `job` 存在：按 `job.status` 分为 `succeeded`、`running`、`queued`；`failed` 且 `metadata.cancelled === true` 为 `cancelled`，其余为 `failed`。
2. `job` 不存在且 `jobId === ''`：`attempted[i] === false` 为 `unsubmitted`，否则为 `submit-failed`。
3. `jobId !== ''` 且 `job` 不存在：`jobsLoaded === false` 为 `unknown`，`true` 为 `missing`。

`analyzeMatrixRun` 的目标下标集合：

| 格子状态 | `retry-failed` | `resume` | `cancel-queued` |
| --- | --- | --- | --- |
| `succeeded` | 否 | 否 | 否 |
| `running` | 否 | 否 | 否 |
| `queued` | 否 | 否 | 是 |
| `failed` | 是 | 是 | 否 |
| `cancelled` | 否 | 是 | 否 |
| `submit-failed` | 是 | 是 | 否 |
| `unsubmitted` | 否 | 是 | 否 |
| `missing` | 否 | 是 | 否 |
| `unknown` | 否 | 否 | 否 |

不变量：`retry-failed` 与 `resume` 永不选择 `queued`、`running`、`succeeded`、`unknown`。

## 9. Testing Strategy（测试策略）

环境：后端 unittest（真实磁盘临时目录）；前端 vitest，node 环境，不引入 jsdom。禁止仅靠手工检查新增状态逻辑。

| 需求 | 测试位置 | 覆盖点 |
| --- | --- | --- |
| FR-3、FR-5、状态契约 | `tests/test_job_cancel.py` | 本地排队/运行取消落盘；非用户取消不打标；scheduler 确认取消与自然失败竞态；`run_v_router_job` 取消；`only_queued` 跳过运行中；路由 200/404/保留文件 |
| FR-1、FR-2、FR-4 | `frontend/src/lib/matrix/runControl.test.ts` | 旧分组兼容；中断恢复目标；`cancelled` 与 `failed` 区分；`missing`/`unknown`；新 jobId 重算分类 |
| FR-1、FR-5 | `frontend/src/lib/matrix/submitRunner.test.ts` | 提交前先写 `attempted`；锁在刷新完成后释放；停止阻断下一项；失败清空 `jobId`；拒绝并发循环 |
| 数据契约 | `frontend/src/lib/matrix/matrix.test.ts` | 旧分组归一化；`attempted`/`basePayload` 保留；20 组上限下原位更新 |
| FR-6 | `frontend/src/lib/matrix/exportPlan.test.ts` | 已取消格显示「已取消」占位 |

手工验收清单（未执行）：

1. 24 组合矩阵提交后立即取消未执行，确认排队格变「已取消」、运行格跑完、重试失败不重跑已取消格、恢复未完成会重跑。
2. 提交中途刷新页面，确认「未提交」格与恢复后无重复 `jobId`。
3. 后端重启使活跃任务变失败，确认「仅重试失败」可补齐。
4. 导出含已取消格的矩阵图，确认占位文案为「已取消」。

## 10. Boundaries（边界）

- **Always**：三语同步新增文案；新增分组字段必须兼容旧 localStorage；取消后保留任务记录与输出文件；提交前弹确认框；提交前与提交后各持久化一次分组快照。
- **Ask first**：新增 `JobRecord.status` 枚举值；新增后端批次表；改变取消范围到 `running`；加入 jsdom 或组件测试依赖。
- **Never**：用 `DELETE /jobs/{job_id}` 做取消；在 scheduler 路径由 `cancel_job` 覆盖任务状态；在刷新完成前释放提交锁；更新旧分组时把它移到列表首位并挤出其他分组。

## 11. Decision Log（决策记录）

| 决策点 | 采用方案 | 理由 |
| --- | --- | --- |
| 取消接口 | 新增 `POST /jobs/{job_id}/cancel?only_queued=true` + 前端 `Promise.allSettled` | 保留记录与图片；服务端原子判断未执行；不新增批量 schema |
| 已取消的状态表达 | `status="failed"` + `metadata.cancelled=true` | `scheduler.py:451` 与 `scheduler_binding.py:167` 硬编码终态集合 `{"succeeded","failed"}`；新增状态枚举会波调度与生命周期判断 |
| scheduler 取消标记归属 | 仅 `request_cancel` 在控制器确认 `cancelled` 时写标记；`_outbox` 写状态 | 避免任务自然失败与取消竞态时误标为「已取消」，导致「仅重试失败」漏掉它 |
| 取消范围 | 只取消 `queued` 与停止后续提交，`running` 继续 | 保住快出图的进度，避免杀子进程；用户要求范围为「未执行」 |
| 分组存储 | localStorage + 逐格落盘 + 原位更新 | 与现有分组模型一致；跨设备同步需后端批次表，超出本期范围 |
| 提交循环位置 | 独立 `submitRunner.ts` 注入回调 | 节点环境可直接测试落盘顺序、停止握手与锁释放顺序，无需 jsdom |
| 重试参数 | `group.basePayload` 快照 + `group.axes` + `group.compute` | 用户改动左侧表单不影响重试；旧分组有回退路径 |
| 随机种子重试 | 沿用 `combo.seed`（`-1` 保持随机） | 重试目标是重跑出图，不是复刻失败前的随机值 |

## 12. Success Criteria（完成判据）

- [x] 后端 156 项单测通过。
- [x] 前端 112 项单测通过。
- [x] `bun run typecheck` 与 `bun run build` 通过。
- [x] 4 次提交的 pre-commit 钩子全部通过。
- [ ] 第 9 节手工验收 4 项通过。

## 13. Open Questions（待决事项）

1. 是否需要跨设备恢复矩阵分组？采用时需要新增后端批次模型与接口。
2. 是否需要默认取消 `running` 任务？采用时需要明确子进程终止与部分输出处理策略。
3. 是否需要为 `POST /generate` 增加幂等键，消除响应返回前浏览器崩溃导致的重复提交窗口？

## 14. Verification History（验证记录）

| 时间 | 命令 | 结果 |
| --- | --- | --- |
| 2026-12-29 | `uv run python -m unittest discover -s tests` | 156 项通过 |
| 2026-12-29 | `cd frontend && bun run test` | 10 个文件、112 项通过 |
| 2026-12-29 | `cd frontend && bun run typecheck && bun run build` | 通过 |
| 2026-12-29 | 4 次 `git commit` 的 pre-commit 钩子 | 后端 `unittest` 与前端 `tsc -b` 全部通过 |

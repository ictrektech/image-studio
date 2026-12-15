# 生成图片「对比」能力设计（P0 / P1）

> 状态：**P0 已实现**（唯一验收缺口：舞台只支持 `contain`，未做 `contain/cover` 切换）；**P1 已实现**
> 范围：`frontend/`（React 19 + Vite + Tailwind v4 + radix-ui）、`app/`（FastAPI，P1 才改）

---

## 1. 结论

- **P0 纯前端即可交付**：`JobRecord` 是 58 个扁平生成参数的完整模型，`save_job` 整包落盘 `jobs/<user>/<job_id>.json`，`GET /jobs` 返回全字段，参数 diff 与复用不需要新接口。
- 但有三个**口径缺陷**会制造误报，必须先定规则：
  1. 落盘的是**模型生效值**，不是用户输入值（后端补默认、按模型能力清零、把 0/-1 折叠为默认）；
  2. `seed = -1` 时**真实 seed 未落盘**（`build_sd_args` 仅在 `seed >= 0` 时传 `--seed`），只能显示「随机 / 未记录」；
  3. **v-router 任务只持久化约 13 个字段**，其余为 Pydantic 默认值，与本地任务对比会产生大量假差异。
- 复用链路现状：`GeneratePage` 的 `payload/setPayload` 封在页面内，`reuseOutput` 只做 img2img 继承；整体复用必须走 `applyRuntimeDefaults`（否则跨模型带入不适用值）。
- `TEMPLATE_FIELDS` 目前只有 10 个字段，存预设会丢参数（P1 放开）。
- 当前版本无 LoRA / ControlNet 参数（全仓无对应字段），本能力不涉及。

---

## 2. 差异口径（P0 核心规则）

### 2.1 参数元数据

`frontend/src/lib/compare/paramSchema.ts` 是唯一事实源，覆盖 58 个字段：

- `kind`：`int | float | bool | enum | text | kvset | set | size | seed`
- `group`：`content / canvas / sampling / advanced / hires / video / memory / backend`
- `precision`（float 比较精度）、`unsetValues`（语义上的未设置：`''`、`0`、`-1` 等）
- `dependsOn`（如 `hires_*` 依赖 `hires`、`vae_tile_*` 依赖 `vae_tiling`）
- `hidden`（`init_job_id/init_filename/init_input_id` 不参与 diff）、`reuseSafe`

### 2.2 归一化流水线与防误报

1. **缺失 ≠ 0**：`undefined/null` → `unset`。
2. **数值**：float 按 `precision` 定点取整后按字符串比较（`7` 与 `7.0` 相同）；`NaN/Infinity` → `invalid`。
3. **默认值折叠**：命中 `unsetValues` → `unset`（`seed: -1` 单独标为随机）。
4. **布尔**：只把 `null/undefined` 视为 unset；`false` 是真实值（保证「hires 关 → 开」判为 `changed`）。
5. **枚举**：`trim().toLowerCase()`（sampler/scheduler/rng/prediction/weight_type/cache_mode）。
6. **集合语义**：逗号分隔的 `kvset` 按 `Map` 比较，顺序无关；文本折叠空白。
7. **`size`**：`width × height` 合成一行展示。
8. **能力表**：模型 `runtime.parameters[key] === false` → `not-applicable`（模型未知时不判定）。

三条硬规则：
- **没存过的字段不算 changed**：标 `missing`（P0 对 v-router 用启发式，P1 用 `recorded_fields` 精确判定）。
- **先折默认值再比**：`unset vs 具体值` 是 `unset-value`（弱提示），不计入「不同」。
- **数值按精度比、集合按语义比**，不做裸 `!==`。

### 2.3 差异状态

`same` / `changed` / `unset-value`（默认值差异）/ `missing`（未记录）/ `not-applicable`（模型不支持）/ `invalid`。

- 只强调 `changed`；`missing` 显示 `—`；`not-applicable` 默认隐藏（可勾选显示，不计入差异数）。
- 顶部统计：`N 项不同 · M 项默认值差异 · K 项不适用`，可切换「只看差异」。
- UI 必须标注比较的是**生效值**，不是表单输入值。

---

## 3. P0 — 纯前端 MVP（已完成）

### 3.1 入口与状态

| 入口 | 交互 |
| --- | --- |
| 任务页（`JobsPage`）标题行「对比」 | 点击进入选择态：有非视频输出的任务缩略图左上角出现 checkbox；选 1–2 张后点「对比选中项 (n)」打开；「取消对比」或关闭弹窗会清空已选并隐藏高亮 |
| 生成页（`GeneratePage`）输出操作条「加入对比」 | 选满 2 张自动打开对比弹窗 |
| URL hash | `#compare?left=<jobId>/<file>&right=<jobId>/<file>&mode=wipe\|side\|overlay`，刷新/分享直接还原；hash 去掉时关闭弹窗 |

- 选择状态放在 `frontend/src/lib/compare/compareStore.ts`（`useSyncExternalStore`）：`pair / open / mode / pendingReuse`，两个入口共享同一份 `pair`，不重构 `App` 和 `GeneratePage` 的 props。
- 对比对象只支持生成输出（非视频）；上传图不参与对比。

### 3.2 组件

- `components/compare/CompareView.tsx`：全屏 Dialog（App 挂载）。按 `pairKey` 用 `api.getJob` 加载两侧，`loading / missing / error` 三态分离；支持模式切换、交换左右、复用入口、hash 同步。
- `components/compare/WipeCompare.tsx`：
  - 两张 `<img>` 叠放 + `clip-path: inset(...)`，pointer capture + rAF 节流，只改 DOM 样式，`pointerup` 才更新 state；
  - `role="slider"`，键盘 `←/→`（Shift ±10%）、`Home/End`；
  - 三种模式共用位置值：`wipe`（裁切）、`side`（并排）、`overlay`（透明度叠加）；
  - 目前固定 `object-contain`（遗留：`contain/cover` 切换未做）。
- `components/compare/ParamDiffTable.tsx`：按分组渲染、只看差异、不适用项可显示、缺失显示 `—`、组内 changed 优先。
- `components/compare/ReuseParamsMenu.tsx`：每侧「用这组参数」，可勾选「连同画布尺寸」（默认不勾，避免改动 img2img 构图）。

### 3.3 复用链路

```
CompareView → requestReuse(patch, modelKey, variant, sourceJobId)
            → compareStore.pendingReuse（nonce）
            → GeneratePage useEffect → resolveReuse(pending, imageModels)
                 entries 为空          → not-ready（保留 pending，等模型列表到位重跑）
                 来源模型不在列表里    → unavailable（提示并消费 nonce）
                 正常                  → filterByCapabilities → applyRuntimeDefaults
                                       → 来源 patch 最后回贴（覆盖目标 runtime.defaults）
            → toast（已回填 / 跳过 n 项不支持参数）
```

- `reusePatch` 排除 `init_*`、`compute_deployment_id`、模型身份、`batch_count`；默认不带 `width/height`。
- 不把 `payload` 提升到 App；复用后由 GeneratePage 原有 localStorage 持久化。

### 3.4 测试与文件

- `lib/compare/`：`types.ts`、`paramSchema.ts`、`normalize.ts`、`diffParams.ts`、`buildSnapshot.ts`、`loadSide.ts`、`reuseApply.ts`、`compareStore.ts`；单测 `compare.test.ts`、`loadSide.test.ts`（vitest，46 用例）。
- 修改：`App.tsx`、`JobsPage.tsx`、`GeneratePage.tsx`、`generationDefaults.ts`、`i18n/index.ts`（三语同键）、`api/client.ts`、`vitest.config.ts`。

### 3.5 验收

| 项 | 状态 |
| --- | --- |
| 同一参数连生两次 → 差异 0 | 已验收 |
| 只改 seed → 仅 1 项不同 | 已验收 |
| 512 vs 768 → 画布行不同 | 已验收 |
| 图片可切 contain / cover | **未做**（只有 contain） |
| 拖动分割线跟手、键盘可操作 | 已验收 |
| 移动端可拖分割线、可切并排 | 已验收（pinch/缩放不在 P0） |
| 复用后表单值等于来源，不支持项跳过并提示 | 已验收 |

---

## 4. P1 — 参数口径补齐（前后端，已实现）

| # | 目标 | 要点 |
| --- | --- | --- |
| 1 | 参数快照 | `JobRecord.metadata.parameters = {schema_version, submitted, effective, ignored[], recorded_fields}`，`create_job` 与 `create_v_router_job` 都写 |
| 2 | 真实 seed 落盘 | `metadata.outputs_meta = [{filename, seed, seed_resolved}]`；本地 batch 按 `seed + i`，随机 seed 尽量从 sd-cli 输出解析，解析不到则 `seed_resolved=false` |
| 3 | 模板白名单放开 | `TEMPLATE_FIELDS` 扩为全参数 + `schema_version`；旧模板缺字段视为未设置、不覆盖当前值 |
| 4 | 轻量任务列表 | `GET /api/v1/jobs?fields=summary`（默认 `full`），JobsPage 列表不再拉全量 |
| 5 | 精确 missing | diff 用 `recorded_fields` 判定 missing，v-router 任务不再产生假差异 |
| 6 | 存预设 | 「存为预设」复用现有模板弹窗（按用户反馈去掉行内单字段复用，只保留每侧整体「用这组参数」） |
| 7 | 复用真实 seed | 对比视图提供「使用真实 seed」开关（默认开，依赖第 2 项） |

**P1 验收**：随机 seed 任务显示「未记录 / 已解析 12345」；v-router vs 本地只显示真实差异；自定义模板能完整还原 58 字段中的可复用项。

### 4.1 P1 数据形态

```python
# JobRecord.metadata（P1）
metadata["parameters"] = {
    "schema_version": 1,
    "submitted": {...},          # 用户提交的原始值
    "effective": {...},          # 实际下发的生效值
    "ignored": ["strength"],     # 被模型能力裁剪的字段
    "recorded_fields": [...],    # 实际落盘的参数键
    "source": "local" | "v-router",
}
metadata["outputs_meta"] = [
    {"filename": "output.png", "seed": 42, "seed_resolved": True},
]
```

```python
# GET /api/v1/jobs?fields=summary（P1）
# 返回 job_id/status/created_at/model_key/model_variant/width/height/steps/prompt/outputs 等摘要
```

---

## 5. 已定口径（锁定项）

1. P0 diff 只比较模型生效值，UI 标注「生效值」；提交值快照推迟到 P1。
2. 对比入口：任务页「对比」选择 + 生成页「加入对比」；上传图对比不做。
3. seed=-1 在 P0 显示「随机 / 未记录」，不解析 sd-cli 输出；真实 seed 放到 P1。
4. P0 不改 `app/services/templates.py`，保持现有 10 字段白名单；放开白名单放 P1。
5. P0 移动端只保证拖分割线和切并排；缩放平移不做。
6. 不做对比持久化（无 `comparisons.json`），只用 hash URL。

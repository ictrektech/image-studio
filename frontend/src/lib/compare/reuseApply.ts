import type { GeneratePayload, ModelInfo } from '../../api/client'
import { applyRuntimeDefaults } from '../../generationDefaults'
import { filterByCapabilities } from './buildSnapshot'
import type { PendingReuse } from './compareStore'

/** GeneratePage 展平后的模型条目（base + variantId + active）的最小形状。 */
export interface ReuseModelEntry {
  base: { key: string }
  variantId: string
  active: ModelInfo
}

export type ReuseResolution =
  | { status: 'unavailable' }
  | { status: 'applied'; update: (current: GeneratePayload) => GeneratePayload; skipped: string[] }

/**
 * 解析对比视图的「用这组参数」。
 *
 * 来源模型必须仍在可选模型列表里（匹配 key + variant）：已删模型 / v-router / 列表未就绪
 * 一律返回 unavailable，调用方只提示并消费 nonce，绝不写入不存在的 model_key——否则会被
 * GeneratePage 的兜底 effect 整体重置成第一个模型的默认值。
 */
export function resolveReuse(
  pending: Pick<PendingReuse, 'patch' | 'modelKey' | 'modelVariant'>,
  entries: ReuseModelEntry[],
): ReuseResolution {
  const entry = entries.find(item => item.base.key === pending.modelKey && item.variantId === pending.modelVariant)
  if (!entry) return { status: 'unavailable' }
  const target = entry.active
  const { patch, skipped } = filterByCapabilities(pending.patch, target.runtime?.parameters)
  return {
    status: 'applied',
    skipped,
    update: current => {
      const filled = applyRuntimeDefaults(
        { ...current, ...patch, model_key: pending.modelKey, model_variant: pending.modelVariant },
        target,
        target.runtime?.mode === 'video',
      )
      // 来源侧 patch 最终胜出：即使目标模型的 runtime.defaults 定义了同名字段，也要保留来源值。
      return { ...filled, ...patch }
    },
  }
}

import type { JobRecord, ModelInfo } from '../../api/client'
import { buildSnapshot } from './buildSnapshot'
import type { ComparePair, CompareTarget, ParamSnapshot } from './types'

/** 一侧的加载结果：missing（任务/输出已不在）与 error（接口失败）必须分开。 */
export interface SideState {
  snapshot?: ParamSnapshot
  job?: JobRecord
  /** 任务已删除 / 输出已被清理（设计文档 2.3）。 */
  missing: boolean
  /** 请求失败（网络、5xx、超时）：显示错误态 + 重试，绝不当「未记录」。 */
  error?: string
}

export const EMPTY_SIDE: SideState = { missing: false }

type GetJob = (jobId: string) => Promise<JobRecord>

/** 404 才算"资源不存在"；其余状态码（含 500）都是加载失败。 */
export function isNotFoundError(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status
  if (typeof status === 'number') return status === 404
  const message = error instanceof Error ? error.message : String(error ?? '')
  return /(^|\D)404(\D|$)|not\s*found/i.test(message)
}

/**
 * 按 jobId 加载一侧参数快照。
 * getJob 注入以便单测覆盖三条分支：成功 / 404 缺失 / 其它错误。
 */
export async function loadCompareSide(
  target: CompareTarget | undefined,
  getJob: GetJob,
  models: ModelInfo[],
): Promise<SideState> {
  if (!target) return EMPTY_SIDE
  let job: JobRecord
  try {
    job = await getJob(target.jobId)
  } catch (error) {
    if (isNotFoundError(error)) return { missing: true }
    const message = error instanceof Error ? error.message : String(error ?? '')
    return { missing: false, error: message }
  }
  if (!job.outputs?.includes(target.filename)) return { missing: true }
  return { job, snapshot: buildSnapshot(job, models, target.filename), missing: false }
}

export async function loadCompareSides(
  pair: ComparePair,
  getJob: GetJob,
  models: ModelInfo[],
): Promise<{ left: SideState; right: SideState }> {
  const [left, right] = await Promise.all([
    loadCompareSide(pair.left, getJob, models),
    loadCompareSide(pair.right, getJob, models),
  ])
  return { left, right }
}

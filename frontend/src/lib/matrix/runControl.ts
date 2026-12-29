import type { JobRecord } from '../../api/client'
import { matrixCombos, type MatrixGroup } from './matrix'

export type MatrixCellRunState =
  | 'succeeded'
  | 'running'
  | 'queued'
  | 'failed'
  | 'cancelled'
  | 'submit-failed'
  | 'unsubmitted'
  | 'missing'
  | 'unknown'

export type MatrixRunAction = 'retry-failed' | 'resume' | 'cancel-queued'

export interface MatrixRunAnalysis {
  counts: Record<MatrixCellRunState, number>
  targets: Record<MatrixRunAction, number[]>
}

export function isJobCancelled(job: JobRecord | undefined): boolean {
  return Boolean(job && job.status === 'failed' && job.metadata?.cancelled === true)
}

/** 单个格子在当前任务快照下的运行分类；不依赖当前左侧表单。 */
export function classifyMatrixCell(
  group: MatrixGroup,
  index: number,
  job: JobRecord | undefined,
  jobsLoaded: boolean,
): MatrixCellRunState {
  const jobId = group.jobIds[index] || ''
  if (jobId && job) {
    if (job.status === 'succeeded') return 'succeeded'
    if (job.status === 'running') return 'running'
    if (job.status === 'queued') return 'queued'
    return isJobCancelled(job) ? 'cancelled' : 'failed'
  }
  if (!jobId) {
    return group.attempted?.[index] === false ? 'unsubmitted' : 'submit-failed'
  }
  return jobsLoaded ? 'missing' : 'unknown'
}

const EMPTY_COUNTS: Record<MatrixCellRunState, number> = {
  succeeded: 0,
  running: 0,
  queued: 0,
  failed: 0,
  cancelled: 0,
  'submit-failed': 0,
  unsubmitted: 0,
  missing: 0,
  unknown: 0,
}

/** 一次遍历得到格子计数与三个操作的目标下标（升序、互斥规则固定）。 */
export function analyzeMatrixRun(
  group: MatrixGroup | undefined,
  jobsById: Map<string, JobRecord>,
  jobsLoaded: boolean,
): MatrixRunAnalysis {
  const counts: Record<MatrixCellRunState, number> = { ...EMPTY_COUNTS }
  const targets: Record<MatrixRunAction, number[]> = { 'retry-failed': [], resume: [], 'cancel-queued': [] }
  if (!group) return { counts, targets }
  const total = Math.max(matrixCombos(group.axes).length, group.jobIds.length)
  for (let index = 0; index < total; index += 1) {
    const jobId = group.jobIds[index] || ''
    const state = classifyMatrixCell(group, index, jobId ? jobsById.get(jobId) : undefined, jobsLoaded)
    counts[state] += 1
    if (state === 'queued') targets['cancel-queued'].push(index)
    if (state === 'failed' || state === 'submit-failed') targets['retry-failed'].push(index)
    if (state === 'unsubmitted' || state === 'submit-failed' || state === 'failed'
      || state === 'cancelled' || state === 'missing') {
      targets.resume.push(index)
    }
  }
  return { counts, targets }
}

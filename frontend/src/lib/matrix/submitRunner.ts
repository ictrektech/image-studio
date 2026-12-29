import type { GeneratePayload, JobRecord } from '../../api/client'
import {
  applyMatrixCompute, matrixComboPayload, matrixCombos, type MatrixGroup,
} from './matrix'

export interface MatrixRunOutcome {
  submitted: number
  failed: number
  lastError: string
  stopped: boolean
}

export interface MatrixSubmissionRunnerHooks {
  generate: (payload: GeneratePayload) => Promise<JobRecord>
  persistGroup: (group: MatrixGroup) => void
  mergeJobs: (jobs: JobRecord[]) => void
  refreshJobs: () => Promise<void>
  setBusy: (busy: boolean) => void
  setProgress: (progress: { done: number; total: number } | null) => void
}

/** 可测试的矩阵提交循环：提交前先落 attempted，停止后等当前请求收尾，刷新完任务后才释放锁。 */
export function createMatrixSubmissionRunner(hooks: MatrixSubmissionRunnerHooks) {
  let active: { stop: boolean; done: Promise<void> } | null = null
  return {
    get running(): boolean {
      return active !== null
    },
    /** 请求停止当前循环；返回一个在当前循环收尾完成后兑现的 Promise，空闲时返回 null。 */
    requestStop(): Promise<void> | null {
      if (!active) return null
      active.stop = true
      return active.done
    },
    async run(input: {
      group: MatrixGroup
      indices: number[]
      base: GeneratePayload
      onActivated?: () => void
    }): Promise<MatrixRunOutcome | null> {
      if (active || !input.indices.length) return null
      let resolveDone: () => void = () => {}
      const done = new Promise<void>(resolve => { resolveDone = resolve })
      const loop = { stop: false, done }
      active = loop
      hooks.setBusy(true)
      hooks.setProgress({ done: 0, total: input.indices.length })
      const jobIds = [...input.group.jobIds]
      const attempted = [...(input.group.attempted ?? jobIds.map(() => true))]
      const snapshot = (): MatrixGroup => ({ ...input.group, jobIds: [...jobIds], attempted: [...attempted] })
      hooks.persistGroup(snapshot())
      input.onActivated?.()
      const combos = matrixCombos(input.group.axes)
      let submitted = 0
      let failed = 0
      let lastError = ''
      try {
        for (let step = 0; step < input.indices.length; step += 1) {
          if (loop.stop) break
          const index = input.indices[step]
          const combo = combos[index]
          if (!combo) continue
          attempted[index] = true
          hooks.persistGroup(snapshot())
          const item = applyMatrixCompute(matrixComboPayload(input.base, combo), input.group.compute)
          try {
            const created = await hooks.generate(item)
            jobIds[index] = created.job_id
            hooks.mergeJobs([created])
            submitted += 1
          } catch (error) {
            jobIds[index] = ''
            lastError = error instanceof Error ? error.message : String(error)
            failed += 1
          }
          hooks.persistGroup(snapshot())
          hooks.setProgress({ done: step + 1, total: input.indices.length })
        }
      } finally {
        try {
          await hooks.refreshJobs().catch(() => undefined)
        } finally {
          active = null
          hooks.setBusy(false)
          hooks.setProgress(null)
          resolveDone()
        }
      }
      return { submitted, failed, lastError, stopped: loop.stop }
    },
  }
}

export type MatrixSubmissionRunner = ReturnType<typeof createMatrixSubmissionRunner>

import { describe, expect, it, vi } from 'vitest'
import type { GeneratePayload, JobRecord } from '../../api/client'
import type { MatrixGroup } from './matrix'
import { createMatrixSubmissionRunner, type MatrixRunOutcome, type MatrixSubmissionRunnerHooks } from './submitRunner'

function base(): GeneratePayload {
  return {
    prompt: 'p', negative_prompt: '', model_key: 'sd15', model_variant: '', width: 512, height: 512,
    steps: 20, cfg_scale: 7, sampler: 'euler_a', seed: -1, batch_count: 1,
  } as GeneratePayload
}

function group(): MatrixGroup {
  return {
    id: 'g1', createdAt: '2026-12-28T00:00:00Z', prompt: 'p', negative_prompt: '', width: 512, height: 512,
    axes: { promptPairs: [{ prompt: 'a cat', negative_prompt: '' }], models: ['sd15::'], samplers: ['euler_a'], steps: [20], cfgs: [7], seeds: [10, 11, 12, 13] },
    jobIds: ['', '', '', ''],
    attempted: [false, false, false, false],
  }
}

function job(jobId: string): JobRecord {
  return { job_id: jobId, status: 'queued' } as JobRecord
}

function harness(generate: MatrixSubmissionRunnerHooks['generate']) {
  const snapshots: MatrixGroup[] = []
  const busy: boolean[] = []
  const refreshJobs = vi.fn(async (): Promise<void> => {})
  const runner = createMatrixSubmissionRunner({
    generate,
    persistGroup: snapshot => { snapshots.push(snapshot) },
    mergeJobs: () => undefined,
    refreshJobs,
    setBusy: value => { busy.push(value) },
    setProgress: () => undefined,
  })
  return { runner, snapshots, busy, refreshJobs }
}

describe('matrix submission runner', () => {
  it('persists attempted before generate resolves and holds lock until refresh finishes', async () => {
    let releaseGenerate!: (job: JobRecord) => void
    let releaseRefresh!: () => void
    const gate = new Promise<void>(resolve => { releaseRefresh = resolve })
    const h = harness(vi.fn(() => new Promise<JobRecord>(resolve => { releaseGenerate = resolve })))
    h.refreshJobs.mockImplementation(() => gate)

    const running = h.runner.run({ group: group(), indices: [0], base: base() })
    await Promise.resolve()
    expect(h.snapshots[h.snapshots.length - 1]?.attempted).toEqual([true, false, false, false])
    expect(h.snapshots[h.snapshots.length - 1]?.jobIds[0]).toBe('')

    releaseGenerate(job('job_a'))
    await vi.waitFor(() => expect(h.refreshJobs).toHaveBeenCalledTimes(1))
    expect(h.runner.running).toBe(true)

    releaseRefresh()
    const outcome = await running
    expect(outcome).toMatchObject({ submitted: 1, failed: 0, stopped: false })
    expect(h.snapshots[h.snapshots.length - 1]?.jobIds[0]).toBe('job_a')
    expect(h.runner.running).toBe(false)
    expect(h.busy).toEqual([true, false])
  })

  it('stops before submitting the next item when stop is requested mid-flight', async () => {
    let releaseFirst!: (job: JobRecord) => void
    const generate = vi.fn()
      .mockImplementationOnce(() => new Promise<JobRecord>(resolve => { releaseFirst = resolve }))
      .mockResolvedValue(job('job_2'))
    const h = harness(generate)

    const running = h.runner.run({ group: group(), indices: [0, 1], base: base() })
    await Promise.resolve()
    const stopped = h.runner.requestStop()
    expect(stopped).not.toBeNull()
    releaseFirst(job('job_1'))
    await stopped

    const outcome = await running as MatrixRunOutcome
    expect(outcome.stopped).toBe(true)
    expect(generate).toHaveBeenCalledTimes(1)
    expect(h.snapshots[h.snapshots.length - 1]).toMatchObject({ jobIds: ['job_1', '', '', ''], attempted: [true, false, false, false] })
    expect(h.runner.requestStop()).toBeNull()
  })

  it('submits only requested indices and clears jobId on submit failure', async () => {
    const generate = vi.fn()
      .mockRejectedValueOnce(new Error('model missing'))
      .mockResolvedValueOnce(job('job_3'))
    const h = harness(generate)
    const initial = { ...group(), jobIds: ['job_0', '', 'job_2', ''], attempted: [true, false, true, false] }

    const outcome = await h.runner.run({ group: initial, indices: [1, 3], base: base() })
    expect(outcome).toMatchObject({ submitted: 1, failed: 1, lastError: 'model missing' })
    expect(generate).toHaveBeenCalledTimes(2)
    expect(h.snapshots[h.snapshots.length - 1]).toMatchObject({
      jobIds: ['job_0', '', 'job_2', 'job_3'],
      attempted: [true, true, true, true],
    })
  })

  it('rejects a second run while one is still active', async () => {
    let release!: (value: JobRecord) => void
    const h = harness(vi.fn(() => new Promise<JobRecord>(resolve => { release = resolve })))
    const first = h.runner.run({ group: group(), indices: [0], base: base() })
    await vi.waitFor(() => expect(h.runner.running).toBe(true))
    expect(await h.runner.run({ group: group(), indices: [1], base: base() })).toBeNull()
    const stopped = h.runner.requestStop()
    release(job('job_0'))
    await stopped
    await first
  })
})

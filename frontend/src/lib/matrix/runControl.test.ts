import { describe, expect, it } from 'vitest'
import type { JobRecord } from '../../api/client'
import type { MatrixGroup } from './matrix'
import { analyzeMatrixRun, classifyMatrixCell, isJobCancelled } from './runControl'

function job(jobId: string, status: JobRecord['status'], cancelled = false): JobRecord {
  return {
    job_id: jobId,
    status,
    metadata: cancelled ? { cancelled: true } : {},
  } as JobRecord
}

function group(jobIds: string[], attempted?: boolean[]): MatrixGroup {
  return {
    id: 'g1',
    createdAt: '2026-12-28T00:00:00Z',
    prompt: 'p',
    negative_prompt: '',
    width: 512,
    height: 512,
    axes: { promptPairs: [{ prompt: 'a cat', negative_prompt: '' }], models: ['sd15::'], samplers: ['euler_a'], steps: [20], cfgs: [7], seeds: jobIds.map((_, i) => i) },
    jobIds,
    ...(attempted ? { attempted } : {}),
  }
}

describe('matrix run control', () => {
  it('treats legacy groups without attempted flags as fully attempted', () => {
    const g = group(['job_ok', '', 'job_fail'])
    expect(classifyMatrixCell(g, 1, undefined, true)).toBe('submit-failed')
    expect(isJobCancelled(job('job_fail', 'failed'))).toBe(false)
    const analysis = analyzeMatrixRun(g, new Map([
      ['job_ok', job('job_ok', 'succeeded')],
      ['job_fail', job('job_fail', 'failed')],
    ]), true)
    expect(analysis.targets['retry-failed']).toEqual([1, 2])
    expect(analysis.targets.resume).toEqual([1, 2])
  })

  it('resumes only unsubmitted tail after an interrupted submission', () => {
    const g = group(['job_ok', '', '', ''], [true, true, false, false])
    const jobsById = new Map<string, JobRecord>([['job_ok', job('job_ok', 'succeeded')]])
    const analysis = analyzeMatrixRun(g, jobsById, true)
    expect(analysis.counts.unsubmitted).toBe(2)
    expect(analysis.counts['submit-failed']).toBe(1)
    expect(analysis.targets.resume).toEqual([1, 2, 3])
    expect(analysis.targets['retry-failed']).toEqual([1])
  })

  it('excludes cancelled cells from retry-failed but includes them in resume', () => {
    const g = group(['job_c', 'job_f', 'job_q', 'job_r', 'job_s'], [true, true, true, true, true])
    const jobsById = new Map([
      ['job_c', job('job_c', 'failed', true)],
      ['job_f', job('job_f', 'failed')],
      ['job_q', job('job_q', 'queued')],
      ['job_r', job('job_r', 'running')],
      ['job_s', job('job_s', 'succeeded')],
    ])
    const analysis = analyzeMatrixRun(g, jobsById, true)
    expect(analysis.targets['cancel-queued']).toEqual([2])
    expect(analysis.targets['retry-failed']).toEqual([1])
    expect(analysis.targets.resume).toEqual([0, 1])
    expect(analysis.counts.cancelled).toBe(1)
  })

  it('includes missing job records in resume only after jobs finish loading', () => {
    const g = group(['job_gone'])
    expect(classifyMatrixCell(g, 0, undefined, false)).toBe('unknown')
    expect(analyzeMatrixRun(g, new Map(), false).targets.resume).toEqual([])
    expect(classifyMatrixCell(g, 0, undefined, true)).toBe('missing')
    expect(analyzeMatrixRun(g, new Map(), true).targets.resume).toEqual([0])
    expect(analyzeMatrixRun(g, new Map(), true).targets['retry-failed']).toEqual([])
  })

  it('moves a retried index from failed to queued once new job is referenced', () => {
    const g = group(['job_new'], [true])
    const analysis = analyzeMatrixRun(g, new Map([['job_new', job('job_new', 'queued')]]), true)
    expect(analysis.counts.queued).toBe(1)
    expect(analysis.targets['retry-failed']).toEqual([])
    expect(analysis.targets['cancel-queued']).toEqual([0])
  })
})

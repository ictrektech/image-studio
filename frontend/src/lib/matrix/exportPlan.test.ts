import { describe, expect, it } from 'vitest'
import type { JobRecord, ModelInfo } from '../../api/client'
import type { MatrixExportText } from './exportPlan'
import {
  buildMatrixExportPlan, computeExportScale, computeMatrixLayout, matrixAnnotationLines, matrixExportFilename,
  MAX_CANVAS_PIXELS, MAX_CANVAS_SIDE, resolveExportColumns, withMatrixExportColumns, type MatrixExportPlanInput,
} from './exportPlan'
import type { MatrixAxes, MatrixGroup } from './matrix'

const text: MatrixExportText = {
  randomSeed: '随机',
  cfgDefault: '默认',
  submitFailed: '提交失败',
  missingJob: '任务不存在',
  generationFailed: '生成失败',
  noImage: '无可用图片',
  running: '生成中',
}

function model(overrides: Partial<ModelInfo> = {}): ModelInfo {
  return {
    key: 'sd15',
    name: 'SD 1.5',
    model_id: 'sd15',
    source: 'local',
    family: 'sd',
    capabilities: ['txt2img'],
    preferred: false,
    description: '',
    expected_files: [],
    access_path: '',
    status: 'ready',
    ...overrides,
  }
}

function job(overrides: Partial<JobRecord> = {}): JobRecord {
  return {
    job_id: 'job_1',
    status: 'succeeded',
    prompt: 'a cat',
    negative_prompt: '',
    model_key: 'sd15',
    model_variant: '',
    width: 512,
    height: 512,
    steps: 20,
    cfg_scale: 7,
    sampler: 'euler_a',
    seed: 42,
    batch_count: 1,
    outputs: ['output.png'],
    error: '',
    progress: 1,
    metadata: {},
    ...overrides,
  } as JobRecord
}

function axes(overrides: Partial<MatrixAxes> = {}): MatrixAxes {
  return {
    promptPairs: [{ prompt: 'a cat', negative_prompt: '' }],
    models: ['sd15::'],
    samplers: ['euler_a'],
    steps: [20],
    cfgs: [7],
    seeds: [42],
    ...overrides,
  }
}

function group(overrides: Partial<MatrixGroup> = {}): MatrixGroup {
  return {
    id: 'matrix_1',
    createdAt: '2026-12-28T09:00:00.000Z',
    prompt: 'a cat',
    negative_prompt: '',
    width: 512,
    height: 512,
    axes: axes(),
    jobIds: ['job_1'],
    ...overrides,
  }
}

function planInput(overrides: Partial<MatrixExportPlanInput> = {}): MatrixExportPlanInput {
  return {
    group: group(),
    groupMatches: true,
    jobsById: new Map([['job_1', job()]]),
    models: [model()],
    text,
    ...overrides,
  }
}

describe('matrix export annotations', () => {
  it('uses job effective values and fixed seed', () => {
    const plan = buildMatrixExportPlan(planInput({
      group: group({
        axes: axes({ models: ['sd15::fp16'], samplers: ['combo_sampler'], steps: [8], cfgs: [3.5] }),
      }),
      models: [model({ variants: [{ ...model(), id: 'fp16', name: 'FP16' }] })],
      jobsById: new Map([['job_1', job({ sampler: 'job_sampler', steps: 20, cfg_scale: 5, outputs: ['output.png'] })]]),
    }))
    expect(plan.cells).toHaveLength(1)
    expect(plan.cells[0].annotations).toEqual({
      prompt: 'a cat',
      negative: '',
      model: 'SD 1.5 · FP16',
      sampler: 'job_sampler',
      steps: 20,
      cfg: '5',
      cfgDefault: false,
      seed: '42',
    })
  })

  it('resolves random seeds only when seed_resolved is true', () => {
    const resolved = buildMatrixExportPlan(planInput({
      group: group({ axes: axes({ seeds: [-1] }) }),
      jobsById: new Map([['job_1', job({
        seed: -1,
        metadata: { outputs_meta: [{ filename: 'output.png', seed: 12345, seed_resolved: true }] },
      })]]),
    }))
    expect(resolved.cells[0].annotations.seed).toBe('12345')

    const unresolved = buildMatrixExportPlan(planInput({
      group: group({ axes: axes({ seeds: [-1] }) }),
      jobsById: new Map([['job_1', job({
        seed: -1,
        metadata: { outputs_meta: [{ filename: 'output.png', seed: 12345, seed_resolved: false }] },
      })]]),
    }))
    expect(unresolved.cells[0].annotations.seed).toBe('随机')

    const missingMeta = buildMatrixExportPlan(planInput({
      group: group({ axes: axes({ seeds: [-1] }) }),
      jobsById: new Map([['job_1', job({ seed: -1, metadata: {} })]]),
    }))
    expect(missingMeta.cells[0].annotations.seed).toBe('随机')
  })

  it('marks CFG default for models that do not support CFG', () => {
    const noCfgModel = model({ runtime: { parameters: { cfg_scale: false } } })
    const ready = buildMatrixExportPlan(planInput({
      models: [noCfgModel],
      jobsById: new Map([['job_1', job({ cfg_scale: 1.5 })]]),
    }))
    expect(ready.cells[0].annotations.cfg).toBe('1.5')
    expect(ready.cells[0].annotations.cfgDefault).toBe(true)
    expect(matrixAnnotationLines(ready.cells[0].annotations, text).params).toContain('CFG 1.5 (默认)')

    const notReady = buildMatrixExportPlan(planInput({
      models: [noCfgModel],
      group: group({ jobIds: [''] }),
      jobsById: new Map(),
    }))
    expect(notReady.cells[0].annotations.cfg).toBe('默认')
    expect(notReady.cells[0].annotations.cfgDefault).toBe(false)
    expect(matrixAnnotationLines(notReady.cells[0].annotations, text).params).toContain('CFG 默认')
  })

  it('falls back to the model key when the model is unknown', () => {
    const plan = buildMatrixExportPlan(planInput({
      group: group({ axes: axes({ models: ['unknown::v2'] }) }),
      models: [],
    }))
    expect(plan.cells[0].annotations.model).toBe('unknown')
  })
})

describe('matrix export cell status and blockers', () => {
  it('keeps placeholders for failed or missing cells without blocking export', () => {
    const plan = buildMatrixExportPlan(planInput({
      group: group({
        axes: axes({ seeds: [1, 2, 3, 4, 5] }),
        jobIds: ['job_ok', '', 'job_failed', 'job_missing', 'job_video'],
      }),
      jobsById: new Map([
        ['job_ok', job({ job_id: 'job_ok' })],
        ['job_failed', job({ job_id: 'job_failed', status: 'failed', error: 'boom', outputs: [] })],
        ['job_video', job({ job_id: 'job_video', outputs: ['clip.webm'] })],
      ]),
    }))
    expect(plan.blocker).toBeNull()
    expect(plan.cells.map(cell => cell.status)).toEqual(['ready', 'submit-failed', 'failed', 'missing', 'no-image'])
    expect(plan.cells.filter(cell => cell.status === 'ready')).toHaveLength(1)
    expect(plan.cells.filter(cell => cell.status !== 'ready')).toHaveLength(4)
    expect(plan.cells[1].placeholder).toBe('提交失败')
    expect(plan.cells[2].placeholder).toBe('boom')
    expect(plan.cells[3].placeholder).toBe('任务不存在')
    expect(plan.cells[4].placeholder).toBe('无可用图片')
  })

  it('labels user-cancelled jobs with the cancelled text instead of failure error', () => {
    const plan = buildMatrixExportPlan(planInput({
      text: { ...text, cancelled: '已取消' },
      group: group({ jobIds: ['job_cancelled'] }),
      jobsById: new Map([
        ['job_cancelled', job({ job_id: 'job_cancelled', status: 'failed', error: '任务已取消', outputs: [], metadata: { cancelled: true } })],
      ]),
    }))
    expect(plan.cells[0].status).toBe('failed')
    expect(plan.cells[0].placeholder).toBe('已取消')
  })

  it('blocks stale, running and empty groups', () => {
    const stale = buildMatrixExportPlan(planInput({ groupMatches: false }))
    expect(stale.blocker).toBe('stale')

    const noGroup = buildMatrixExportPlan(planInput({ group: null }))
    expect(noGroup.blocker).toBe('stale')
    expect(noGroup.cells).toEqual([])

    const running = buildMatrixExportPlan(planInput({
      jobsById: new Map([['job_1', job({ status: 'running' })]]),
    }))
    expect(running.blocker).toBe('running')
    expect(running.cells[0].placeholder).toBe('生成中')

    const empty = buildMatrixExportPlan(planInput({
      group: group({ jobIds: [''] }),
      jobsById: new Map(),
    }))
    expect(empty.blocker).toBe('empty')
  })

  it('uses group size and falls back to job size for legacy groups', () => {
    const legacy = buildMatrixExportPlan(planInput({
      group: group({ width: 0, height: 0 }),
      jobsById: new Map([['job_1', job({ width: 768, height: 640 })]]),
    }))
    expect(legacy.layout.imageWidth).toBe(768)
    expect(legacy.layout.imageHeight).toBe(640)
  })
})

describe('matrix export layout', () => {
  it('computes deterministic grid sizes', () => {
    const single = computeMatrixLayout(1, 512, 512)
    expect([single.columns, single.rows]).toEqual([1, 1])
    const four = computeMatrixLayout(4, 512, 512)
    expect([four.columns, four.rows]).toEqual([2, 2])
    const nine = computeMatrixLayout(9, 512, 512)
    expect([nine.columns, nine.rows]).toEqual([3, 3])
    const many = computeMatrixLayout(24, 512, 512)
    expect([many.columns, many.rows]).toEqual([5, 5])
    expect(many.scale).toBe(1)
    expect(many.outputWidth).toBe(many.baseWidth)
    expect(many.outputHeight).toBe(many.baseHeight)
    expect(resolveExportColumns(4)).toBe(2)
    expect(resolveExportColumns(9)).toBe(3)
  })

  it('allows overriding columns for preview layout adjustment', () => {
    const plan = buildMatrixExportPlan(planInput({
      group: group({
        axes: axes({ seeds: [1, 2, 3, 4, 5, 6] }),
        jobIds: ['job_1', 'job_1', 'job_1', 'job_1', 'job_1', 'job_1'],
      }),
    }))
    expect([plan.layout.columns, plan.layout.rows]).toEqual([3, 2])
    const adjusted = withMatrixExportColumns(plan, 6)
    expect([adjusted.layout.columns, adjusted.layout.rows]).toEqual([6, 1])
    expect(adjusted.layout.outputWidth).toBeGreaterThan(plan.layout.outputWidth)
    const clamped = withMatrixExportColumns(plan, 99)
    expect([clamped.layout.columns, clamped.layout.rows]).toEqual([6, 1])
  })

  it('scales large matrices down to the canvas limits', () => {
    const layout = computeMatrixLayout(24, 2048, 2048)
    expect(layout.scale).toBeLessThan(1)
    expect(layout.scale).toBeGreaterThan(0)
    expect(layout.outputWidth).toBeLessThanOrEqual(MAX_CANVAS_SIDE)
    expect(layout.outputHeight).toBeLessThanOrEqual(MAX_CANVAS_SIDE)
    expect(layout.outputWidth * layout.outputHeight).toBeLessThanOrEqual(MAX_CANVAS_PIXELS)
  })

  it('computeExportScale never upscales', () => {
    expect(computeExportScale(100, 100)).toBe(1)
    expect(computeExportScale(40000, 100)).toBeCloseTo(MAX_CANVAS_SIDE / 40000)
  })
})

describe('matrix export filename', () => {
  it('formats local date and time', () => {
    const date = new Date(2026, 11, 28, 17, 5, 9)
    expect(matrixExportFilename(date)).toBe('image-studio-matrix-20261228-170509.png')
  })
})

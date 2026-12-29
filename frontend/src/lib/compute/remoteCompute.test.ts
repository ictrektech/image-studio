import { describe, expect, it } from 'vitest'
import type { ComputeUpgrade } from '../../api/client'
import {
  activeUpgradeForTarget, computeErrorMessage, deploymentVersionLabel, imageNeedsUpdate, imageVersion,
  latestFailedUpgradeForTarget, targetVersionLabel, type RemoteComputeText,
} from './remoteCompute'

const t = new Proxy({}, { get: (_target, key: string) => `text:${key}` }) as RemoteComputeText

describe('remote compute image version and update helpers', () => {
  it('keeps tag suffixes so different builds on the same day are distinguishable', () => {
    expect(imageVersion('registry.example.com/ictrek/image-studio-backend:thor_20261223')).toBe('2026-12-23')
    expect(imageVersion('registry.example.com/ictrek/image-studio-backend:thor_20261223_qwen21')).toBe('2026-12-23 · qwen21')
    expect(imageVersion('registry.example.com/ictrek/image-studio-backend:l4t_20261217_weights94')).toBe('2026-12-17 · weights94')
    expect(imageVersion('registry.example.com/ictrek/image-studio-backend:amd_cu128_20261126_vos080')).toBe('2026-11-26 · vos080')
  })

  it('prefers app versions over tag dates when displaying deployments and targets', () => {
    const target = { image: 'repo/img:thor_20261228', app_version: '0.0.97' }
    expect(targetVersionLabel(target)).toBe('0.0.97')
    expect(deploymentVersionLabel({ image: 'repo/img:thor_20261228' }, target)).toBe('0.0.97')
    expect(deploymentVersionLabel({ image: 'repo/img:thor_20261223', app_version: '0.0.96' }, target)).toBe('0.0.96')
    expect(deploymentVersionLabel({ image: 'repo/img:thor_20261223' }, target)).toBe('2026-12-23')
  })

  it('detects image drift between deployment and target', () => {
    expect(imageNeedsUpdate('repo/img:old', 'repo/img:new')).toBe(true)
    expect(imageNeedsUpdate('repo/img:new', 'repo/img:new')).toBe(false)
    expect(imageNeedsUpdate('repo/img:old', undefined)).toBe(false)
  })

  it('finds running and latest failed upgrades for a target node', () => {
    const items: ComputeUpgrade[] = [
      { deployment_id: 'a', target_kind: 'ssh', target_id: 'n1', state: 'failed', phase: null, new_deployment_id: null, error: 'FIRST' },
      { deployment_id: 'b', target_kind: 'ssh', target_id: 'n1', state: 'succeeded', phase: null, new_deployment_id: 'b', error: null },
      { deployment_id: 'c', target_kind: 'ssh', target_id: 'n1', state: 'failed', phase: null, new_deployment_id: null, error: 'LATEST' },
      { deployment_id: 'd', target_kind: 'ssh', target_id: 'n2', state: 'running', phase: 'deleting', new_deployment_id: null, error: null },
    ]
    expect(activeUpgradeForTarget(items, 'n1')).toBeUndefined()
    expect(activeUpgradeForTarget(items, 'n2')?.deployment_id).toBe('d')
    expect(latestFailedUpgradeForTarget(items, 'n1')?.error).toBe('LATEST')
  })

  it('maps backend error codes to friendly text and falls back with the raw code attached', () => {
    expect(computeErrorMessage('BACKEND_STATE_CONFLICT', t)).toBe(t.remoteComputeStateConflict)
    expect(computeErrorMessage('BACKEND_IMAGE_NOT_PUBLISHED', t)).toBe(t.remoteComputeImageNotPublished)
    expect(computeErrorMessage('BACKEND_MODEL_BINDING_CONFLICT', t)).toBe(t.remoteComputeBindingConflict)
    expect(computeErrorMessage('COMPUTE_UPGRADE_BUSY', t)).toBe(t.remoteComputeUpgradeBusy)
    expect(computeErrorMessage('SOME_NEW_CODE', t)).toContain('SOME_NEW_CODE')
    expect(computeErrorMessage('', t)).toBe(t.remoteComputeError)
  })
})

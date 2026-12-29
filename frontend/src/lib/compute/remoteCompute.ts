import type { ComputeUpgrade } from '../../api/client'

export interface RemoteComputeText {
  remoteComputeError: string
  remoteComputeTasksActive: string
  remoteComputePreparationActive: string
  remoteComputeBusy: string
  remoteComputeDeleteUnsupported: string
  remoteComputeStateConflict: string
  remoteComputeImageNotPublished: string
  remoteComputeBindingConflict: string
  remoteComputeRequestConflict: string
  remoteComputePortInUse: string
  remoteComputeUpgradeBusy: string
  remoteComputeUpgradeTimeout: string
  remoteComputeUpgradeDeleteConflict: string
  remoteComputeUpgradeInterrupted: string
}

/** 展示镜像 tag 的版本部分，保留构建后缀以便区分 thor_20261223 与 thor_20261223_qwen21。 */
export function imageVersion(image: string): string {
  const tag = image.split('/').pop()?.split('@')[0].split(':')[1] || ''
  const dated = /^(?:amd(?:_cu128)?|arm(?:_cu128)?|l4t|thor)_(\d{4})(\d{2})(\d{2})(.*)$/.exec(tag)
  if (dated) {
    const suffix = dated[4].replace(/^_+/, '').replace(/_/g, ' · ')
    return [`${dated[1]}-${dated[2]}-${dated[3]}`, suffix].filter(Boolean).join(' · ')
  }
  return tag
}

/** 已部署实例版本：优先用实例上报的 app 版本，其次同镜像时的当前 app 版本，最后回退 tag 日期。 */
export function deploymentVersionLabel(
  row: { image: string; app_version?: string | null },
  target?: { image: string; app_version?: string },
): string {
  if (row.app_version) return row.app_version
  if (target?.image && row.image === target.image && target.app_version) return target.app_version
  return imageVersion(row.image)
}

export function targetVersionLabel(target: { image: string; app_version?: string }): string {
  return target.app_version || imageVersion(target.image)
}

export function imageNeedsUpdate(rowImage: string, targetImage?: string | null): boolean {
  return Boolean(targetImage && rowImage !== targetImage)
}

export function activeUpgradeForTarget(upgrades: ComputeUpgrade[] | undefined, targetId: string): ComputeUpgrade | undefined {
  return (upgrades ?? []).find(item => item.target_id === targetId && item.state === 'running')
}

export function latestFailedUpgradeForTarget(upgrades: ComputeUpgrade[] | undefined, targetId: string): ComputeUpgrade | undefined {
  const failed = (upgrades ?? []).filter(item => item.target_id === targetId && item.state === 'failed')
  return failed[failed.length - 1]
}

export function computeErrorMessage(code: string, t: RemoteComputeText): string {
  const known: Record<string, string> = {
    BACKEND_TASKS_ACTIVE: t.remoteComputeTasksActive,
    COMPUTE_MODEL_PREPARATION_ACTIVE: t.remoteComputePreparationActive,
    COMPUTE_DEPLOYMENT_BUSY: t.remoteComputeBusy,
    BACKEND_BUSY: t.remoteComputeBusy,
    BACKEND_MODEL_DELETE_UNSUPPORTED: t.remoteComputeDeleteUnsupported,
    BACKEND_STATE_CONFLICT: t.remoteComputeStateConflict,
    BACKEND_IMAGE_NOT_PUBLISHED: t.remoteComputeImageNotPublished,
    BACKEND_MODEL_BINDING_CONFLICT: t.remoteComputeBindingConflict,
    BACKEND_REQUEST_CONFLICT: t.remoteComputeRequestConflict,
    BACKEND_PORT_IN_USE: t.remoteComputePortInUse,
    COMPUTE_UPGRADE_BUSY: t.remoteComputeUpgradeBusy,
    COMPUTE_UPGRADE_DELETE_TIMEOUT: t.remoteComputeUpgradeTimeout,
    COMPUTE_UPGRADE_DELETE_CONFLICT: t.remoteComputeUpgradeDeleteConflict,
    COMPUTE_UPGRADE_INTERRUPTED: t.remoteComputeUpgradeInterrupted,
    COMPUTE_UPGRADE_FAILED: t.remoteComputeUpgradeInterrupted,
  }
  if (known[code]) return known[code]
  return code ? `${t.remoteComputeError}（${code}）` : t.remoteComputeError
}

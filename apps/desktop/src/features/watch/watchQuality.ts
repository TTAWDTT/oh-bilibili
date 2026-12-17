import type { QualityOption } from '../../shared/lib/contract'
import type { ShakaVariant } from './shaka'

/** 按高度与码率把 Shaka 当前变体映射回 B 站画质档位。 */
export function matchQualityForVariant(
  qualities: readonly QualityOption[],
  active: Pick<ShakaVariant, 'height' | 'bandwidth'>,
): QualityOption | null {
  const bandwidth = active.bandwidth ?? 0
  return (
    qualities
      .filter((option) => option.height === active.height)
      .sort((a, b) => Math.abs(a.bandwidth - bandwidth) - Math.abs(b.bandwidth - bandwidth))[0] ??
    null
  )
}

/** 找出严格低于当前高度的最高一档画质；没有更低档位时返回 null。 */
export function findLowerQualityOption(
  qualities: readonly QualityOption[],
  currentHeight: number,
): QualityOption | null {
  return (
    [...qualities]
      .sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth)
      .find((option) => option.height < currentHeight) ?? null
  )
}

/** 找出严格低于当前高度的最高一档去重高度，用于自动降档重试。 */
export function findLowerQualityHeight(
  qualities: readonly QualityOption[],
  currentHeight: number,
): number | null {
  const heights = [...new Set(qualities.map((option) => option.height))].sort((a, b) => b - a)
  return heights.find((candidate) => candidate < currentHeight) ?? null
}

/**
 * 从 Shaka 变体里挑最贴合目标高度与码率的一条。
 * `allowFallback` 为真时，若目标高度不存在，则退到不超过目标高度的最高一档。
 */
export function selectVariantForQuality(
  variants: readonly ShakaVariant[],
  targetHeight: number,
  targetBandwidth: number | null,
  allowFallback: boolean,
): ShakaVariant | null {
  const valid = variants.filter((variant) => (variant.height ?? 0) > 0)
  const sameHeight = valid.filter((variant) => variant.height === targetHeight)
  if (sameHeight.length > 0) {
    return (
      sameHeight.sort((a, b) => {
        if (targetBandwidth !== null && targetBandwidth > 0) {
          return (
            Math.abs((a.bandwidth ?? 0) - targetBandwidth) -
            Math.abs((b.bandwidth ?? 0) - targetBandwidth)
          )
        }
        return (b.bandwidth ?? 0) - (a.bandwidth ?? 0)
      })[0] ?? null
    )
  }
  if (!allowFallback) return null
  return (
    valid
      .filter((variant) => variant.height < targetHeight)
      .sort((a, b) => b.height - a.height || (b.bandwidth ?? 0) - (a.bandwidth ?? 0))[0] ?? null
  )
}

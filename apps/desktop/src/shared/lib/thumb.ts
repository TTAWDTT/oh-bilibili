const HDSLB_RE = /^(?:https?:)?\/\/i[0-9]\.hdslb\.com\//
const MAX_SIZE_BUCKETS = 16
const MAX_URLS_PER_BUCKET = 512

const sizeBuckets = new Map<number, Map<string, string>>()
let lastSizeKey = -1
let lastBucket: Map<string, string> | undefined

/**
 * 给 B 站图床地址加缩放后缀。
 *
 * 图床认 `@<宽>w_<高>h_1c.webp`，同一张封面实测 477KB → 22KB。
 * 只对 `iN.hdslb.com` 生效：别的域名不认这套参数，加上去会 404。
 *
 * 比例要跟原图一致（B 站封面基本是 16:9）。请求比原图更宽的比例时，
 * 图床是**补黑边**而不是裁切——首页轮播 8:3 曾因此出现黑边。
 * 需要别的比例就让 CSS 去裁。
 */
export function thumbUrl(url: string | null, width: number, height: number): string | null {
  if (!url) return null
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 0 ||
    height < 0 ||
    width >= 65536 ||
    height >= 65536
  ) {
    if (!HDSLB_RE.test(url) || url.includes('@')) return url
    return `${url}@${width}w_${height}h_1c.webp`
  }

  const sizeKey = width * 65536 + height
  let bucket = sizeKey === lastSizeKey ? lastBucket : sizeBuckets.get(sizeKey)
  if (bucket !== undefined) {
    lastSizeKey = sizeKey
    lastBucket = bucket
    const hit = bucket.get(url)
    if (hit !== undefined) return hit
  } else {
    if (sizeBuckets.size >= MAX_SIZE_BUCKETS) {
      const oldestSize = sizeBuckets.keys().next().value
      if (oldestSize !== undefined) sizeBuckets.delete(oldestSize)
    }
    bucket = new Map<string, string>()
    sizeBuckets.set(sizeKey, bucket)
    lastSizeKey = sizeKey
    lastBucket = bucket
  }

  const normalized = !HDSLB_RE.test(url) || url.includes('@') ? url : `${url}@${width}w_${height}h_1c.webp`
  if (bucket.size >= MAX_URLS_PER_BUCKET) {
    const oldestUrl = bucket.keys().next().value
    if (oldestUrl !== undefined) bucket.delete(oldestUrl)
  }
  bucket.set(url, normalized)
  return normalized
}

/** 按 16:9 请求再交给 CSS 裁：封面、头像之外的场景都用这个。 */
export function thumbWide(url: string | null, width: number): string | null {
  return thumbUrl(url, width, Math.round((width * 9) / 16))
}

import { useEffect, useState } from 'react'
import * as ipc from '../../shared/lib/ipc'
import type { VideoMeta } from '../../shared/lib/contract'
import { formatCount } from '../../shared/lib/format'
import { Icon } from '../../shared/ui/Icon'

/**
 * 视频详情。B 站视频页右侧那栏：简介、发布时间、播放/弹幕/点赞/投币/收藏/分享。
 *
 * 全部来自 view 接口的 stat 与 desc 字段，不是估算。
 */
export function VideoInfo({ trackKey }: { trackKey: string }) {
  const [meta, setMeta] = useState<VideoMeta | null>(null)

  useEffect(() => {
    let cancelled = false
    setMeta(null)
    void ipc
      .videoMeta(trackKey)
      .then((m) => {
        if (!cancelled) setMeta(m)
      })
      .catch(() => {
        if (!cancelled) setMeta(null)
      })
    return () => {
      cancelled = true
    }
  }, [trackKey])

  if (!meta) return null

  const date = meta.pubdate ? new Date(meta.pubdate * 1000).toLocaleDateString('zh-CN') : ''

  return (
    <section className="mx-auto mt-5 flex w-full max-w-[560px] flex-wrap items-center justify-center gap-x-3 gap-y-1.5 text-[12px] text-[var(--text-3)]">
      <Stat icon="play" value={meta.views} label="播放" />
      <Stat icon="queue" value={meta.danmaku} label="弹幕" />
      <Stat icon="heart" value={meta.likes} label="点赞" />
      <Stat icon="coin" value={meta.coins} label="投币" />
      <Stat icon="bookmark" value={meta.favorites} label="收藏" />
      <Stat icon="copy" value={meta.shares} label="分享" />
      {date ? <span className="num shrink-0 whitespace-nowrap text-[var(--text-3)]">{date}</span> : null}
    </section>
  )
}

function Stat({ icon, value, label }: { icon: 'play' | 'queue' | 'heart' | 'coin' | 'bookmark' | 'copy'; value: number; label: string }) {
  return (
    <span className="flex shrink-0 items-center gap-1 whitespace-nowrap" title={`${label} ${formatCount(value)}`}>
      <Icon name={icon} size={11} />
      <span className="num">{formatCount(value)}</span>
    </span>
  )
}

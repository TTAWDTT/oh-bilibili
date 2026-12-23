import type { QrStatus } from '../../shared/lib/contract'
import { copyText } from '../../shared/lib/clipboard'
import { toastDone, toastFailure } from '../../app/notice'
import { Icon } from '../../shared/ui/Icon'
import type { IconName } from '../../shared/ui/Icon'

const STATUS: Record<QrStatus['state'], { title: string; detail: string; tone: string; icon: IconName }> = {
  waiting: {
    title: '等待扫码',
    detail: '用手机 B 站扫一扫，或把下面的链接复制到手机打开。',
    tone: 'text-[var(--text-2)]',
    icon: 'user',
  },
  scanned: {
    title: '已扫描',
    detail: '请在手机上确认登录，这个弹窗会自动继续。',
    tone: 'text-[var(--accent)]',
    icon: 'check',
  },
  confirmed: {
    title: '登录成功',
    detail: '点赞与收藏现在会同步到这个账号。',
    tone: 'text-[var(--ok)]',
    icon: 'check',
  },
  expired: {
    title: '二维码已过期',
    detail: '链接已经失效，点下面的刷新重新生成一个。',
    tone: 'text-[var(--warn)]',
    icon: 'refresh',
  },
}

type QrPanelProps = {
  state: QrStatus['state']
  url: string
  svg: string
  remainingLabel: string
  onRefresh: () => void
}

export function QrPanel({ state, url, svg, remainingLabel, onRefresh }: QrPanelProps) {
  const status = STATUS[state]

  const copy = async (): Promise<void> => {
    const copied = await copyText(url)
    if (copied) toastDone('登录链接已复制', '在手机浏览器里打开即可继续登录。')
    else toastFailure('复制链接', { class: 'internal', message: '剪贴板不可用' })
  }

  return (
    <div className="grid grid-cols-1 gap-5 sm:grid-cols-[200px_minmax(0,1fr)] sm:items-start">
      <div className="flex flex-col items-center">
        {svg ? (
          <div className="relative rounded-[8px] border border-[var(--line)] bg-white p-2.5 shadow-sm">
            <img
              src={`data:image/svg+xml;utf8,${encodeURIComponent(svg)}`}
              alt="B 站登录二维码"
              width={176}
              height={176}
              className="block rounded-[2px]"
            />
            {state === 'expired' ? (
              <div className="absolute inset-0 flex items-center justify-center rounded-[8px] bg-black/70 px-3 text-center text-[13px] font-medium text-white">
                二维码已过期
              </div>
            ) : null}
          </div>
        ) : (
          <div className="selectable flex h-[196px] w-[196px] items-center justify-center break-all rounded-[8px] border border-[var(--line)] bg-[var(--ga1)] p-3 font-mono text-[11.5px] leading-relaxed text-[var(--text-2)]">
            {url}
          </div>
        )}
        <span className="num mt-2.5 text-center font-mono text-[12px] text-[var(--text-2)]">
          有效期 {remainingLabel}
        </span>
      </div>

      <div className="min-w-0">
        <div className="flex items-start gap-3">
          <div className="relative flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-full border border-[var(--line)]">
            <span
              className={`absolute inset-0.5 rounded-full border border-dashed border-[var(--line)] ${state === 'waiting' ? 'spin-slow' : ''}`}
            />
            <span
              className="absolute inset-0 opacity-50"
              style={{ background: 'radial-gradient(circle at 50% 50%, var(--accent-soft), transparent 72%)' }}
            />
            <span className={`relative ${status.tone}`}>
              <Icon name={status.icon} size={18} />
            </span>
          </div>
          <div className="min-w-0 flex-1">
            <div className={`text-[14px] font-semibold ${status.tone}`}>{status.title}</div>
            <p className="mt-0.5 text-[12.5px] leading-relaxed text-[var(--text-2)]">{status.detail}</p>
          </div>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void copy()}
            className="t press flex h-8 items-center justify-center gap-1.5 rounded-[6px] border border-[var(--line)] px-3 text-[12.5px] font-medium text-[var(--text-1)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
          >
            <Icon name="copy" size={13} />
            复制登录链接
          </button>
          <button
            type="button"
            onClick={onRefresh}
            className="t press flex h-8 items-center justify-center gap-1.5 rounded-[6px] border border-[var(--line)] px-3 text-[12.5px] text-[var(--text-2)] hover:border-[var(--accent)] hover:text-[var(--text-1)]"
          >
            <Icon name="refresh" size={13} />
            重新生成
          </button>
        </div>

        <ol className="mt-4 space-y-1.5 border-t border-hairline pt-3.5 text-[13px] leading-relaxed text-[var(--text-2)]">
          <li>1. 打开手机 B 站，进入「扫一扫」。</li>
          <li>2. 扫码，或打开复制的链接，在手机上确认登录。</li>
          <li>3. 确认后这个弹窗会自动关闭。</li>
        </ol>
      </div>
    </div>
  )
}

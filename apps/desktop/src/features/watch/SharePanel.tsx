import { useEffect, useMemo, useRef, useState } from 'react'
import type { Track } from '../../shared/lib/contract'
import { copyText } from '../../shared/lib/clipboard'
import { formatTime } from '../../shared/lib/format'
import { readPlayhead } from '../../shared/lib/playhead'
import { toastFailure } from '../../app/notice'
import * as ipc from '../../shared/lib/ipc'
import { BiliLoader } from '../../shared/ui/BiliLoader'
import { Cover } from '../../shared/ui/Cover'
import { Icon } from '../../shared/ui/Icon'
import { bvToAv, formatJumpClock } from '../culture/biliId'
import { useBiliCulture } from '../culture/biliPreferences'
import '../culture/culture.css'
import { watchUrl, watchUrlAt } from './watchUrl'

const SOCIALS = ['动态', '微信', 'QQ', 'QQ空间', '微博', '贴吧', '嵌入代码'] as const
type Social = (typeof SOCIALS)[number]
type CopyKey = 'link' | 'dynamic' | 'embed' | 'av' | 'airdrop'
type CopyState = 'idle' | 'done' | 'failed'

function ShareIcon({ label }: { label: Social }) {
  switch (label) {
    case '动态':
      return (
        <svg aria-hidden="true" width="40" height="40" viewBox="0 0 40 40" fill="none" className="h-10 w-10">
          <circle cx="20" cy="20" r="20" fill="#FB7299" />
          <path
            fillRule="evenodd"
            clipRule="evenodd"
            d="M14.5455 14.5455C14.5455 12.0351 16.5805 10 19.0909 10V19.0909C16.5805 19.0909 14.5455 17.0558 14.5455 14.5455ZM25.4545 25.4545C25.4545 22.9442 23.4195 20.9091 20.9091 20.9091V30C23.4195 30 25.4545 27.9649 25.4545 25.4545ZM20.9091 19.0909C20.9091 16.5805 22.9442 14.5455 25.4545 14.5455C27.9649 14.5455 30 16.5805 30 19.0909H20.9091ZM14.5455 25.4545C12.0351 25.4545 10 23.4195 10 20.9091H19.0909C19.0909 23.4195 17.0558 25.4545 14.5455 25.4545Z"
            fill="white"
          />
          <path
            d="M19.0909 10H19.5455C19.5455 9.74896 19.3419 9.54545 19.0909 9.54545V10ZM19.0909 19.0909V19.5455C19.3419 19.5455 19.5455 19.3419 19.5455 19.0909H19.0909ZM20.9091 20.9091V20.4545C20.6581 20.4545 20.4545 20.6581 20.4545 20.9091H20.9091ZM20.9091 30H20.4545C20.4545 30.251 20.6581 30.4545 20.9091 30.4545V30ZM20.9091 19.0909H20.4545C20.4545 19.3419 20.6581 19.5455 20.9091 19.5455V19.0909ZM30 19.0909V19.5455C30.251 19.5455 30.4545 19.3419 30.4545 19.0909H30ZM10 20.9091V20.4545C9.74896 20.4545 9.54545 20.6581 9.54545 20.9091H10ZM19.0909 20.9091H19.5455C19.5455 20.6581 19.3419 20.4545 19.0909 20.4545V20.9091ZM19.0909 9.54545C16.3295 9.54545 14.0909 11.784 14.0909 14.5455H15C15 12.2861 16.8316 10.4545 19.0909 10.4545V9.54545ZM19.5455 19.0909V10H18.6364V19.0909H19.5455ZM14.0909 14.5455C14.0909 17.3069 16.3295 19.5455 19.0909 19.5455V18.6364C16.8316 18.6364 15 16.8048 15 14.5455H14.0909ZM20.9091 21.3636C23.1684 21.3636 25 23.1952 25 25.4545H25.9091C25.9091 22.6931 23.6705 20.4545 20.9091 20.4545V21.3636ZM21.3636 30V20.9091H20.4545V30H21.3636ZM25 25.4545C25 27.7139 23.1684 29.5455 20.9091 29.5455V30.4545C23.6705 30.4545 25.9091 28.216 25.9091 25.4545H25ZM25.4545 14.0909C22.6931 14.0909 20.4545 16.3295 20.4545 19.0909H21.3636C21.3636 16.8316 23.1952 15 25.4545 15V14.0909ZM30.4545 19.0909C30.4545 16.3295 28.216 14.0909 25.4545 14.0909V15C27.7139 15 29.5455 16.8316 29.5455 19.0909H30.4545ZM20.9091 19.5455H30V18.6364H20.9091V19.5455ZM9.54545 20.9091C9.54545 23.6705 11.784 25.9091 14.5455 25.9091V25C12.2861 25 10.4545 23.1684 10.4545 20.9091H9.54545ZM19.0909 20.4545H10V21.3636H19.0909V20.4545ZM14.5455 25.9091C17.3069 25.9091 19.5455 23.6705 19.5455 20.9091H18.6364C18.6364 23.1684 16.8048 25 14.5455 25V25.9091Z"
            fill="white"
          />
        </svg>
      )
    case '微信':
      return (
        <svg aria-hidden="true" width="40" height="40" viewBox="0 0 40 40" fill="none" className="h-10 w-10">
          <circle cx="20" cy="20" r="20" fill="#57BB40" />
          <path
            fillRule="evenodd"
            clipRule="evenodd"
            d="M19.7168 13.7118C19.0097 13.7118 18.4441 14.2616 18.4441 14.9491C18.4441 15.6366 19.0097 16.1864 19.7168 16.1864C20.424 16.1864 20.9896 15.6366 20.9896 14.9491C20.9896 14.2616 20.424 13.7118 19.7168 13.7118ZM13.6355 13.7118C12.9292 13.7118 12.3628 14.2616 12.3628 14.9491C12.3628 15.6366 12.9292 16.1864 13.6355 16.1864C14.3427 16.1864 14.909 15.6366 14.909 14.9491C14.909 14.2616 14.3427 13.7118 13.6355 13.7118ZM17.1724 22.9225C17.1724 23.61 17.314 24.2974 17.5964 24.8472H16.7484C15.7581 24.8472 14.6269 24.7104 13.6366 24.4351L10.1016 26.0845L10.9503 23.3347C8.68727 21.9605 7.27295 19.8982 7.27295 17.4236C7.27295 13.2996 11.5159 10 16.6068 10C21.273 10 25.0919 12.7498 25.7991 16.1863H25.0919C20.7074 16.1863 17.1724 19.2107 17.1724 22.9225ZM27.9199 19.8983C27.3543 19.8983 26.9296 20.3105 26.9296 20.8603C26.9296 21.4109 27.3543 21.8231 27.9199 21.8231C28.4855 21.8231 28.9102 21.4109 28.9102 20.8603C28.9102 20.3105 28.4855 19.8983 27.9199 19.8983ZM22.8285 19.8983C22.263 19.8983 21.839 20.3105 21.839 20.8603C21.839 21.4109 22.263 21.8231 22.8285 21.8231C23.3941 21.8231 23.8181 21.4109 23.8181 20.8603C23.8181 20.3105 23.3941 19.8983 22.8285 19.8983ZM29.7576 28.0091L30.4647 30.2083L27.9193 28.8342C27.0705 29.1087 26.2226 29.2464 25.233 29.2464C21.1308 29.2464 17.7374 26.4965 17.7374 23.06C17.7374 19.6235 21.1308 16.8737 25.233 16.8737C29.3336 16.8737 32.727 19.6235 32.727 23.06C32.727 24.9847 31.5966 26.7718 29.7576 28.0091Z"
            fill="white"
          />
        </svg>
      )
    case 'QQ':
      return (
        <svg aria-hidden="true" width="40" height="40" viewBox="0 0 40 40" fill="none" className="h-10 w-10">
          <circle cx="20" cy="20" r="20" fill="#4CA2E5" />
          <path
            fillRule="evenodd"
            clipRule="evenodd"
            d="M29.0365 24.2657C28.9059 22.7032 28.0439 20.9636 27.6915 20.0894L26.7801 17.8395C26.7515 16.9025 27.0413 14.7516 25.5216 12.0594C23.9972 9.36651 20.9438 9.12432 20.3787 9.09627C19.8136 9.06821 16.2817 9.04089 14.5447 11.9715C12.8077 14.9015 13.277 17.8395 13.277 17.8395L12.3053 20.1049C12.3053 20.1049 11.8538 21.1393 11.4627 22.3968C11.0715 23.6543 10.6796 25.6317 11.0715 26.0334C11.4627 26.435 12.8804 24.194 13.011 23.9866C13.011 23.9866 13.1123 25.0565 13.3805 25.6177C13.5954 26.0659 14.1103 27.1845 15.1515 28.0617C14.6514 28.216 13.4509 28.6288 13.2739 29.0578C13.052 29.6027 13.4478 29.667 14.1242 29.7039C14.8006 29.7408 18.0426 29.8242 19.5964 29.6168C19.6134 29.6138 19.6273 29.6116 19.6443 29.6094C19.7966 29.6138 19.9388 29.6168 20.0764 29.6168C20.1638 29.6168 20.2651 29.6138 20.374 29.6116C20.3841 29.6138 20.3957 29.6138 20.4057 29.6168C21.9587 29.8242 25.2031 29.7408 25.8772 29.7039C26.5536 29.667 26.947 29.6027 26.7275 29.0578C26.5482 28.6214 25.3144 28.2042 24.829 28.0565C24.9805 27.9273 25.1281 27.7885 25.2734 27.6386C27.0243 25.8 26.8798 24.6393 26.9524 23.9747C26.9524 23.9747 28.4281 26.0075 28.7466 26.0769C29.0659 26.1463 29.1648 25.8274 29.0365 24.2657Z"
            fill="white"
          />
        </svg>
      )
    case 'QQ空间':
      return (
        <svg aria-hidden="true" width="40" height="40" viewBox="0 0 40 40" fill="none" className="h-10 w-10">
          <circle cx="20" cy="20" r="20" fill="#F4BF41" />
          <path
            fillRule="evenodd"
            clipRule="evenodd"
            d="M25.7608 17.8223L18.7132 22.8777C18.7132 22.8777 21.5417 23.2974 25.8074 23.2492L25.6134 22.4129L31.6916 17.147C31.8029 17.05 31.8457 16.8958 31.7999 16.7552C31.7547 16.6145 31.6291 16.5145 31.481 16.5025L23.4685 15.8143L20.3384 8.40576C20.2812 8.27038 20.1474 8.18164 20 8.18164C19.8526 8.18164 19.7187 8.27038 19.6615 8.40576L16.5307 15.8143L8.51822 16.5025C8.37081 16.5145 8.24522 16.6145 8.19934 16.7552C8.15422 16.8958 8.19708 17.05 8.30839 17.147L14.3866 22.4129L12.5651 30.2472C12.5312 30.3901 12.5869 30.5405 12.7065 30.6277C12.8268 30.7135 12.9862 30.7195 13.1133 30.6443L20 26.4906L26.8866 30.6443C26.9453 30.6811 27.0107 30.6969 27.0769 30.6969C27.1536 30.6969 27.2288 30.6744 27.2927 30.6277C27.4123 30.5405 27.4687 30.3901 27.4349 30.2472L25.9947 24.0517C26.6121 23.7411 27.2927 23.2154 27.2927 23.2154C27.2927 23.2154 24.5958 24.5323 14.9138 23.8885L21.9305 18.803C21.9305 18.803 21.6545 18.3736 12.8606 18.0675C12.2718 18.0472 20.0301 16.5965 25.7608 17.8223Z"
            fill="white"
          />
        </svg>
      )
    case '微博':
      return (
        <svg aria-hidden="true" width="40" height="40" viewBox="0 0 40 40" fill="none" className="h-10 w-10">
          <circle cx="20" cy="20" r="20" fill="#DB4437" />
          <path
            fillRule="evenodd"
            clipRule="evenodd"
            d="M27.6183 16.703C27.2244 16.703 26.8309 16.3091 26.8309 15.9156C26.9618 14.9968 26.4369 14.078 25.3868 13.8157H24.9933C24.5993 13.8157 24.2058 13.4218 24.2058 13.0282C24.2058 12.6343 24.5993 12.2408 24.9933 12.2408C26.8309 12.2408 28.2745 13.6844 28.2745 15.5216V15.7842C28.2745 16.4404 28.0123 16.703 27.6183 16.703ZM17.6437 23.1338C17.3811 23.1338 17.2497 23.3965 17.2497 23.6591C17.2497 23.9213 17.5124 24.0526 17.6437 24.0526C17.7746 24.0526 18.0372 23.7904 18.0372 23.6591C18.1685 23.3965 17.9059 23.1338 17.6437 23.1338ZM15.4125 23.5278C14.7564 23.5278 14.2311 24.0526 14.2311 24.7088C14.2311 25.3654 14.7564 25.8902 15.4125 25.8902C16.0687 25.8902 16.5936 25.3654 16.5936 24.7088C16.5936 24.0526 16.0687 23.5278 15.4125 23.5278ZM17.5124 27.2026C15.4125 27.7274 13.3127 26.809 12.9188 24.9718C12.5252 23.1338 13.8376 21.4279 15.9374 20.9031C18.0372 20.3782 20.1371 21.2966 20.531 23.1338C20.9245 24.9718 19.6122 26.6777 17.5124 27.2026ZM16.9871 18.9342C13.0501 19.1968 9.90014 21.4279 10.0315 24.0526C10.1624 26.6777 13.5749 28.5149 17.5124 28.2527C21.4498 27.9901 24.5993 25.7593 24.4684 23.1338C24.3371 20.5091 20.9245 18.8029 16.9871 18.9342ZM24.4684 15.3907C26.1743 16.1782 25.1246 19.3281 25.1246 19.3281C26.0434 19.4594 26.8309 19.853 27.487 20.5091C29.3246 22.609 27.7496 27.0716 21.4498 29.1715C15.8061 31.0087 10.1624 29.1715 8.58779 25.6276C7.01283 21.8215 10.1624 16.0469 15.5435 13.0282C16.2 12.6343 18.2998 11.9781 19.4813 13.2909C20.1371 14.078 19.4813 16.3091 19.4813 16.3091C19.4813 16.3091 21.9746 14.2093 24.4684 15.3907ZM31.6871 16.703C31.6871 17.2283 31.1618 17.7531 30.637 17.7531C30.1121 17.7531 29.5869 17.2283 29.5869 16.703V16.5717C29.9804 13.947 28.1432 11.5846 25.5185 11.1907H24.862H24.731C24.2058 11.1907 23.6809 10.6658 23.6809 10.1409C23.6809 9.61606 24.2058 9.09082 24.731 9.09082H24.862C28.6681 9.09082 31.818 12.2408 31.818 16.0469V16.5717C31.6871 16.5717 31.6871 16.703 31.6871 16.703Z"
            fill="white"
          />
        </svg>
      )
    case '贴吧':
      return (
        <svg aria-hidden="true" width="40" height="40" viewBox="0 0 40 40" fill="none" className="h-10 w-10">
          <circle cx="20" cy="20" r="20" fill="#5582E7" />
          <path
            fillRule="evenodd"
            clipRule="evenodd"
            d="M19.4525 10.18C19.4525 10.0806 19.3719 10 19.2725 10H12.43C11.0879 10 10 11.0879 10 12.43V24.6952C10 24.7946 10.0806 24.8752 10.18 24.8752H12.1687C12.2681 24.8752 12.3487 24.7946 12.3487 24.6952V12.3936H17.1492V24.6952C17.1492 24.7946 17.2298 24.8752 17.3292 24.8752H19.2725C19.3719 24.8752 19.4525 24.7946 19.4525 24.6952V10.18ZM22.791 10.18V18.9211H21.089C20.9895 18.9211 20.909 19.0017 20.909 19.1011V29.813C20.909 29.9125 20.9895 29.993 21.089 29.993H27.57C28.9121 29.993 30 28.9051 30 27.563V19.1011C30 19.0017 29.9194 18.9211 29.82 18.9211H25.0901V14.2177C25.0901 14.1183 25.1707 14.0377 25.2701 14.0377H29.82C29.9194 14.0377 30 13.9571 30 13.8577V11.7972C30 11.6978 29.9194 11.6172 29.82 11.6172H25.2701C25.1707 11.6172 25.0901 11.5366 25.0901 11.4372V10.18C25.0901 10.0806 25.0095 10 24.9101 10H22.971C22.8716 10 22.791 10.0806 22.791 10.18ZM27.6772 21.2751H23.2247V27.6576H27.6772V21.2751ZM13.7366 13.6401C13.6372 13.6401 13.5566 13.7193 13.5566 13.8187V23.4181C13.5566 26.8874 10 27.6805 10 27.6805V29.993C10 29.993 12.5302 30.1366 14.7262 27.3201C16.2314 29.7651 19.4525 29.993 19.4525 29.993C19.4525 29.993 19.4574 27.7087 19.4525 27.6805C15.5546 27.0698 15.9039 23.466 15.9096 23.4181V13.8191C15.9096 13.7197 15.829 13.6401 15.7296 13.6401H13.7366Z"
            fill="white"
          />
        </svg>
      )
    case '嵌入代码':
      return (
        <svg aria-hidden="true" width="40" height="40" viewBox="0 0 40 40" fill="none" className="h-10 w-10">
          <circle cx="20" cy="20" r="20" fill="#5DC1A5" />
          <path d="M14 14L9 20L14 26" stroke="white" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />
          <path d="M26 14L31 20L26 26" stroke="white" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />
          <path d="M22.5 17L17.5 23.5" stroke="white" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      )
    default: {
      const _exhaustive: never = label
      return _exhaustive
    }
  }
}

/**
 * B 站视频页的分享弹层：封面 + 分享链接、二维码，下面一排平台按钮。
 * 二维码用本地 qrcode 生成，链接和嵌入代码都从当前视频和分 P 算，不经过第三方。
 */
export function SharePanel({
  track,
  page,
  onClose,
}: {
  track: Track
  page: number
  onClose: () => void
}) {
  const cultureEnabled = useBiliCulture((state) => state.enabled)
  const [withTime, setWithTime] = useState(false)
  const [startAt] = useState(() => Math.max(0, Math.round(readPlayhead())))
  const [qr, setQr] = useState<string | null>(null)
  const [qrError, setQrError] = useState(false)
  const [embedOpen, setEmbedOpen] = useState(false)
  /** 每个复制入口各自维护结果；连续点击以最后一次为准。 */
  const [copyState, setCopyState] = useState<Record<CopyKey, CopyState>>({
    link: 'idle',
    dynamic: 'idle',
    embed: 'idle',
    av: 'idle',
    airdrop: 'idle',
  })
  const [hint, setHint] = useState<string | null>(null)
  const timers = useRef<Partial<Record<CopyKey, number>>>({})
  const seq = useRef<Record<CopyKey, number>>({ link: 0, dynamic: 0, embed: 0, av: 0, airdrop: 0 })

  const baseUrl = watchUrl(track.key, page)
  const seconds = Math.floor(startAt / 1000)
  const shareUrl = withTime ? watchUrlAt(track.key, page, seconds) : baseUrl
  const airdropUrl = watchUrlAt(track.key, page, seconds)
  const aid = useMemo(() => bvToAv(track.key), [track.key])
  const airdropText = `《${track.title}》${page > 1 ? ` P${page}` : ''} ${formatJumpClock(startAt)} ${airdropUrl}`
  const embedCode = `<iframe src="//player.bilibili.com/player.html?isOutside=true&bvid=${track.key}&p=${page}${
    withTime ? `&t=${seconds}` : ''
  }" scrolling="no" border="0" frameborder="no" framespacing="0" allowfullscreen="true"></iframe>`

  useEffect(() => {
    let cancelled = false
    setQr(null)
    setQrError(false)
    void ipc
      .qrSvg(shareUrl)
      .then((svg) => {
        if (!cancelled) setQr(svg)
      })
      .catch(() => {
        if (!cancelled) setQrError(true)
      })
    return () => {
      cancelled = true
    }
  }, [shareUrl])

  // 换分 P、改「从此刻开始」都会改链接：旧链接的反馈不能留在新链接上。
  useEffect(() => {
    setCopyState({ link: 'idle', dynamic: 'idle', embed: 'idle', av: 'idle', airdrop: 'idle' })
    setHint(null)
    for (const timer of Object.values(timers.current)) {
      if (timer !== undefined) window.clearTimeout(timer)
    }
    timers.current = {}
    return () => {
      seq.current.link += 1
      seq.current.dynamic += 1
      seq.current.embed += 1
      seq.current.av += 1
      seq.current.airdrop += 1
      for (const timer of Object.values(timers.current)) {
        if (timer !== undefined) window.clearTimeout(timer)
      }
      timers.current = {}
    }
  }, [shareUrl])

  const copy = (key: CopyKey, text: string): void => {
    const ticket = ++seq.current[key]
    const previous = timers.current[key]
    if (previous !== undefined) window.clearTimeout(previous)
    delete timers.current[key]
    setHint(null)
    void copyText(text).then((ok) => {
      if (seq.current[key] !== ticket) return
      setCopyState((state) => ({ ...state, [key]: ok ? 'done' : 'failed' }))
      if (!ok) return
      timers.current[key] = window.setTimeout(() => {
        if (seq.current[key] !== ticket) return
        setCopyState((state) => ({ ...state, [key]: 'idle' }))
      }, 1600)
    })
  }

  const open = (url: string): void => {
    void ipc.openExternal(url).catch((cause) => toastFailure('打开分享链接', cause))
  }

  const act = (label: Social): void => {
    const encoded = encodeURIComponent(shareUrl)
    const title = encodeURIComponent(track.title)
    switch (label) {
      case '动态':
        copy('dynamic', shareUrl)
        return
      case '微信':
        setHint('请用手机微信扫码，或把链接发给好友')
        return
      case 'QQ':
        open(`https://connect.qq.com/widget/shareqq/index.html?url=${encoded}&title=${title}`)
        return
      case 'QQ空间':
        open(`https://sns.qzone.qq.com/cgi-bin/qzshare/cgi_qzshare_onekey?url=${encoded}&title=${title}`)
        return
      case '微博':
        open(`https://service.weibo.com/share/share.php?url=${encoded}&title=${title}`)
        return
      case '贴吧':
        open(`https://tieba.baidu.com/f/commit/share/openShareApi?url=${encoded}&title=${title}`)
        return
      case '嵌入代码':
        setEmbedOpen((open) => !open)
        return
    }
  }

  return (
    <div className="p-4">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <h3 className="text-[15px] font-medium text-[var(--text-1)]">分享</h3>
          {cultureEnabled && aid !== null ? (
            <button
              type="button"
              data-share-av-badge
              title={`复制 av${aid}`}
              onClick={() => copy('av', `av${aid}`)}
              aria-live="polite"
              className="t press bili-av-badge num inline-flex h-5 shrink-0 items-center rounded-full px-2 text-[11px] font-medium"
            >
              {copyState.av === 'done' ? '✓ 已复制' : copyState.av === 'failed' ? '复制失败' : `av${aid}`}
            </button>
          ) : null}
        </div>
        <button
          type="button"
          aria-label="关闭"
          title="关闭"
          onClick={onClose}
          className="t flex h-6 w-6 shrink-0 items-center justify-center rounded-[4px] text-[var(--text-3)] hover:bg-[var(--panel-alt)] hover:text-[var(--text-1)]"
        >
          <Icon name="close" size={13} />
        </button>
      </div>

      <div className="mt-3 flex flex-col gap-3 sm:flex-row sm:gap-4">
        <div className="min-w-0 flex-1">
          <div className="relative overflow-hidden rounded-[6px] bg-black">
            <Cover cover={track.cover} title={track.title} width={300} className="aspect-video w-full" />
            <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/80 to-transparent px-3 pb-2 pt-8">
              <p className="line-clamp-2 text-[12px] leading-[1.45] text-white">{track.title}</p>
            </div>
          </div>
          <label className="mt-2 flex items-center gap-1.5 text-[12px] text-[var(--text-3)]">
            <input
              type="checkbox"
              checked={withTime}
              onChange={(event) => setWithTime(event.target.checked)}
              className="h-3.5 w-3.5 accent-[var(--accent)]"
            />
            从 <span className="num text-[var(--text-2)]">{formatTime(startAt)}</span> 开始分享
          </label>
          <button
            type="button"
            onClick={() => copy('link', shareUrl)}
            aria-live="polite"
            className={[
              't press mt-2 h-8 w-full rounded-[4px] text-[13px]',
              copyState.link === 'failed'
                ? 'bg-[var(--danger)] text-[var(--status-on-fill)] hover:opacity-90'
                : copyState.link === 'done'
                  ? 'bg-[var(--accent-fill-hover)] text-[var(--accent-on-fill)]'
                  : 'bg-[var(--accent-fill)] text-[var(--accent-on-fill)] hover:bg-[var(--accent-fill-hover)]',
            ].join(' ')}
          >
            {copyState.link === 'done' ? '✓ 已复制' : copyState.link === 'failed' ? '复制失败，点此重试' : '获取视频分享链接'}
          </button>
          {cultureEnabled ? (
            <button
              type="button"
              data-copy-airdrop
              title={`复制空降口令：${airdropText}`}
              onClick={() => copy('airdrop', airdropText)}
              aria-live="polite"
              className={[
                't press mt-1.5 flex h-7 w-full items-center justify-center gap-1.5 rounded-[4px] border text-[12px]',
                copyState.airdrop === 'failed'
                  ? 'border-[var(--danger)] text-[var(--danger)]'
                  : 'border-[var(--line)] bg-[var(--panel-raised)] text-[var(--text-1)] hover:border-[var(--accent)] hover:text-[var(--accent-strong)]',
              ].join(' ')}
            >
              <Icon name={copyState.airdrop === 'done' ? 'check' : 'rocket'} size={12} />
              {copyState.airdrop === 'done'
                ? '✓ 已复制空降口令'
                : copyState.airdrop === 'failed'
                  ? '复制失败，点此重试'
                  : '复制空降口令'}
            </button>
          ) : null}
        </div>

        <div className="flex shrink-0 flex-col items-center sm:w-[135px]">
          <div className="flex h-[135px] w-[135px] items-center justify-center rounded-[4px] border border-[var(--line)] bg-white p-1.5">
            {qr ? (
              <img
                src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(qr)}`}
                alt="视频分享二维码"
                className="h-full w-full"
              />
            ) : qrError ? (
              <span className="text-center text-[11px] text-[#555b63]">二维码生成失败</span>
            ) : (
              <BiliLoader compact label="" />
            )}
          </div>
          <p className="mt-1.5 text-center text-[11px] text-[var(--text-3)]">手机扫码观看/分享</p>
        </div>
      </div>

      <div className="mt-4 flex flex-wrap gap-x-5 gap-y-3 border-t border-hairline pt-3">
        {SOCIALS.map((label) => (
          <button
            key={label}
            type="button"
            title={label}
            onClick={() => act(label)}
            aria-live={label === '动态' ? 'polite' : undefined}
            className="t press flex w-11 flex-col items-center gap-1 whitespace-nowrap text-[11px] text-[var(--text-3)] hover:text-[var(--text-1)]"
          >
            <ShareIcon label={label} />
            {label === '动态' && copyState.dynamic === 'done'
              ? '已复制'
              : label === '动态' && copyState.dynamic === 'failed'
                ? '重试'
                : label}
          </button>
        ))}
      </div>
      {hint ? (
        <p role="status" className="mt-2 text-[12px] text-[var(--text-2)]">
          {hint}
        </p>
      ) : null}

      {embedOpen ? (
        <div className="mt-3 rounded-[6px] border border-[var(--line)] bg-[var(--ga0)] p-2">
          <p className="text-[11px] text-[var(--text-3)]">嵌入代码</p>
          <textarea
            readOnly
            aria-label="嵌入代码"
            value={embedCode}
            rows={3}
            onFocus={(event) => event.currentTarget.select()}
            className="mt-1 w-full resize-none rounded-[4px] border border-[var(--line)] bg-[var(--panel)] p-2 font-mono text-[11px] leading-[1.5] text-[var(--text-2)] outline-none"
          />
          <button
            type="button"
            onClick={() => copy('embed', embedCode)}
            aria-live="polite"
            className={`t mt-1.5 h-7 rounded-[4px] px-3 text-[12px] ${
              copyState.embed === 'failed'
                ? 'bg-[var(--danger)] text-[var(--status-on-fill)] hover:opacity-90'
                : 'bg-[var(--accent-fill)] text-[var(--accent-on-fill)] hover:bg-[var(--accent-fill-hover)]'
            }`}
          >
            {copyState.embed === 'done' ? '✓ 已复制' : copyState.embed === 'failed' ? '复制失败，点此重试' : '复制嵌入代码'}
          </button>
        </div>
      ) : null}
    </div>
  )
}

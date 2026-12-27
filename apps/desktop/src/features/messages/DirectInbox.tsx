import { EmptyState } from '../../shared/ui/EmptyState'
import { PageError } from '../../shared/ui/PageError'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useAppStore } from '../../app/appStore'
import * as ipc from '../../shared/lib/ipc'
import { toWireError } from '../../shared/lib/errors'
import { formatRelative } from '../../shared/lib/format'
import { Avatar } from '../../shared/ui/Avatar'
import { BiliLoader } from '../../shared/ui/BiliLoader'
import { Icon } from '../../shared/ui/Icon'
import { openPhoto } from '../../shared/ui/ImageViewer'
import { useAuthStore } from '../auth/authStore'
import { useDirectPages } from './useDirectPages'
import { DirectCards } from './DirectCards'
import { quoteNodes } from './quoteNodes'
import { DirectComposer } from './DirectComposer'
import './direct.css'

const sessionKey = (item: ipc.DirectSession) => item.mid
const messageKey = (item: ipc.DirectMessage) => item.id
const clockTime = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
export type Composer = { image: File | null; text: string; sending: boolean; error: string | null }
const emptyComposer: Composer = { image: null, text: '', sending: false, error: null }
const compactQuery = '(max-width: 767px)'

function focusContact(shell: HTMLElement, mid: number): void {
  const contact = shell.querySelector<HTMLButtonElement>(`[data-direct-peer="${mid}"]`)
    ?? shell.querySelector<HTMLButtonElement>('.dm-contacts button:not(:disabled)')
  if (!contact) return
  contact.scrollIntoView({ block: 'nearest' })
  contact.focus({ preventScroll: true })
}

export function DirectInbox({ me, emotes, selected, onSelect }: {
  me: number
  emotes: Map<string, string>
  selected: ipc.DirectPeer | undefined
  onSelect: (peer?: ipc.DirectPeer) => void
}) {
  const sessions = useDirectPages(ipc.directSessions, sessionKey, true)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  const afterRead = useCallback((mid: number, at: number) => {
    if (!mountedRef.current || useAuthStore.getState().auth?.user?.mid !== me) return
    sessions.updateItem(mid, (item) => item.at <= at ? { ...item, unread: 0 } : item)
    void sessions.load(null)
    void ipc.messageUnread().then((unread) => {
      if (useAuthStore.getState().auth?.user?.mid === me) useAppStore.getState().setMessageUnread(unread)
    }).catch(() => {})
  }, [sessions.load, sessions.updateItem, me])
  const [composers, setComposers] = useState<Record<number, Composer>>({})
  const sending = useRef(new Set<number>())
  const shellRef = useRef<HTMLDivElement>(null)
  const [compact, setCompact] = useState(() => window.matchMedia(compactQuery).matches)
  const previousPeer = useRef<number | undefined>(undefined)
  const resizeFocus = useRef<'back' | 'contact' | null>(null)
  const selectedMid = selected?.mid

  useLayoutEffect(() => {
    const previous = previousPeer.current
    previousPeer.current = selectedMid
    const target = resizeFocus.current
    resizeFocus.current = null
    const shell = shellRef.current
    if (!shell) return
    if (compact && selectedMid !== undefined && (previous !== selectedMid || target === 'back')) {
      shell.querySelector<HTMLButtonElement>('.dm-back')?.focus({ preventScroll: true })
    } else if (compact && selectedMid === undefined && previous !== undefined) {
      focusContact(shell, previous)
    } else if (!compact && target === 'contact' && selectedMid !== undefined) {
      focusContact(shell, selectedMid)
    }
  }, [compact, selectedMid])

  useEffect(() => {
    const media = window.matchMedia(compactQuery)
    const resize = ({ matches }: MediaQueryListEvent): void => {
      const focused = document.activeElement
      const hiding = matches ? '.dm-contacts' : '.dm-back'
      const willHide = selectedMid !== undefined && shellRef.current?.contains(focused) && focused?.closest(hiding)
      const target = matches ? 'back' : 'contact'
      resizeFocus.current = willHide ? target : null
      // 先读取焦点，再让 CSS 隐藏当前控件。
      setCompact(matches)
    }
    media.addEventListener('change', resize)
    return () => media.removeEventListener('change', resize)
  }, [selectedMid])

  function update(mid: number, values: Partial<Composer>) {
    setComposers((old) => ({ ...old, [mid]: { ...(old[mid] ?? emptyComposer), ...values } }))
  }

  async function send(peer: ipc.DirectPeer, received: (message: ipc.DirectMessage) => void) {
    const { text, image } = composers[peer.mid] ?? emptyComposer
    if ((!text.trim() && !image) || sending.current.has(peer.mid)) return
    sending.current.add(peer.mid)
    update(peer.mid, { sending: true, error: null })
    const parts = [
      ...(image ? [{ label: '图片', submit: () => ipc.sendDirectImage(peer.mid, image), clear: { image: null } }] : []),
      ...(text.trim() ? [{ label: '文字', submit: () => ipc.sendDirectText(peer.mid, text.trim()), clear: { text: '' } }] : []),
    ]
    const errors: string[] = []
    try {
      for (const part of parts) {
        try {
          const message = await part.submit()
          if (!mountedRef.current || useAuthStore.getState().auth?.user?.mid !== me) return
          received(message)
          sessions.upsertLatest(peer.mid, (existing) => ({
            ...peer,
            name: existing?.name ?? peer.name,
            avatar: existing?.avatar ?? peer.avatar,
            preview: message.text,
            at: message.at,
            unread: existing?.unread ?? 0,
          }))
          update(peer.mid, part.clear)
        } catch (cause) {
          if (!mountedRef.current || useAuthStore.getState().auth?.user?.mid !== me) return
          const failure = toWireError(cause)
          if (failure.class === 'needs_login') useAppStore.getState().setAuthOpen(true)
          errors.push(part.label + '未发送：' + failure.message)
        }
      }
      if (mountedRef.current && useAuthStore.getState().auth?.user?.mid === me) {
        update(peer.mid, { sending: false, error: errors.join('；') || null })
      }
    } finally {
      sending.current.delete(peer.mid)
    }
  }

  return (
    <div ref={shellRef} className="dm-shell" data-compact={compact} data-thread-open={!!selected}>
      <aside className="dm-contacts" aria-label="最近联系">
        <div className="dm-bar">
          <h3>最近联系</h3>
          <button type="button" className="dm-icon" aria-label="刷新联系人" title="刷新联系人" disabled={sessions.busy}
            onClick={() => void sessions.load(null)}><Icon name="refresh" size={16} /></button>
        </div>
        <div id={selected ? undefined : 'scroll-main'} className="dm-list">
          {!sessions.loaded && sessions.busy && <BiliLoader compact label="正在取联系人…" />}
          {sessions.items.map((peer) => (
            <button type="button" key={peer.mid} data-direct-peer={peer.mid} aria-label={`与${peer.name}的私信`}
              aria-current={selected?.mid === peer.mid ? 'true' : undefined}
              className="dm-contact" onClick={() => onSelect({ mid: peer.mid, name: peer.name, avatar: peer.avatar })}>
              <Avatar src={peer.avatar} alt={peer.name} size={40} />
              <span className="min-w-0 flex-1">
                <span className="flex items-baseline gap-2"><strong className="truncate">{peer.name}</strong>
                  <time className="ml-auto shrink-0">{formatRelative(peer.at)}</time></span>
                <span className="flex items-center gap-1.5">
                  <span className="dm-preview truncate">{peer.preview}</span>
                  {peer.unread > 0 && <span className="dm-count num" aria-label={`${peer.unread}条未读`}>{peer.unread > 99 ? '99+' : peer.unread}</span>}
                </span>
              </span>
            </button>
          ))}
          {sessions.loaded && !sessions.items.length && !sessions.error && !sessions.next && (
            <EmptyState
              compact
              icon="message"
              mascot="peek"
              title="还没有私信"
              detail="可以从 UP 主空间点「发消息」。"
              action={{ label: '去发现', onClick: () => useAppStore.getState().navigate({ kind: 'home' }) }}
            />
          )}
          {sessions.error && <PageError compact title="联系人没取到" error={sessions.error} retry={() => void sessions.load(sessions.error!.cursor)} />}
          {!sessions.error && sessions.next && <button type="button" className="dm-more" disabled={sessions.busy}
            onClick={() => void sessions.load(sessions.next)}>
            更多联系人
          </button>}
        </div>
      </aside>
      {selected ? <DirectThread key={selected.mid} peer={selected} me={me} emotes={emotes} composer={composers[selected.mid] ?? emptyComposer}
        onChange={(values) => update(selected.mid, values)} onSend={(received) => send(selected, received)}
        onBack={() => onSelect()} onRead={afterRead} /> : <div className="dm-placeholder"><Icon name="msgEnvelope" size={44} /><span>选择联系人</span></div>}
    </div>
  )
}

function DirectThread({ peer, me, emotes, composer, onChange, onSend, onBack, onRead }: {
  peer: ipc.DirectPeer
  me: number
  emotes: Map<string, string>
  composer: Composer
  onChange: (values: Partial<Composer>) => void
  onSend: (received: (message: ipc.DirectMessage) => void) => Promise<void>
  onBack: () => void
  onRead: (mid: number, at: number) => void
}) {
  const withdrawals = useRef(new Map<string, boolean>())
  const list = useRef<HTMLDivElement>(null)
  const previous = useRef<{ top: number; height: number } | null>(null)
  const olderReadSeq = useRef(0)
  const scrollToEndRef = useRef(false)
  const atEndRef = useRef(true)
  const read = useCallback(async (cursor: string | null) => {
    const seq = cursor ? ++olderReadSeq.current : 0
    const page = await ipc.directHistory(peer.mid, cursor)
    for (const { target_id, remove } of page.withdrawals) {
      withdrawals.current.set(target_id, remove || withdrawals.current.get(target_id) === true)
    }
    // 仅在旧页真正返回、即将合并进列表前捕获滚动锚点，避免发送新消息或请求失败误消费锚点。
    if (cursor && page.items.length > 0 && olderReadSeq.current === seq && list.current) {
      previous.current = { top: list.current.scrollTop, height: list.current.scrollHeight }
    }
    return page
  }, [peer.mid])
  const applyWithdrawals = useCallback((items: ipc.DirectMessage[]) => items.flatMap((msg) => {
    const remove = withdrawals.current.get(msg.id)
    if (remove === undefined) return [msg]
    if (remove) return []
    return [{ id: msg.id, sender_mid: msg.sender_mid, at: msg.at, text: '消息已撤回', image: null }]
  }), [])
  const history = useDirectPages(read, messageKey, false, applyWithdrawals)
  const navigate = useAppStore((state) => state.navigate)
  const [atEnd, setAtEnd] = useState(true)
  const lastAck = useRef<string | null>(null)
  const lastAt = history.latestAt

  useLayoutEffect(() => {
    const box = list.current
    if (!box) return
    const anchor = previous.current
    previous.current = null
    if (scrollToEndRef.current) {
      scrollToEndRef.current = false
      box.scrollTop = box.scrollHeight
    } else if (anchor) {
      box.scrollTop = anchor.top + box.scrollHeight - anchor.height
    } else if (atEndRef.current) {
      box.scrollTop = box.scrollHeight
    }
  }, [history.items])

  useEffect(() => {
    const seq = history.latestSeq
    if (!seq || lastAt === null || !atEnd) return
    const acknowledge = () => {
      if (document.hidden || lastAck.current === seq) return
      lastAck.current = seq
      void ipc.directAck(peer.mid, seq).then(() => onRead(peer.mid, lastAt)).catch(() => {
        if (lastAck.current === seq) lastAck.current = null
      })
    }
    acknowledge()
    document.addEventListener('visibilitychange', acknowledge)
    return () => document.removeEventListener('visibilitychange', acknowledge)
  }, [history.latestSeq, history.items, lastAt, atEnd, peer.mid, onRead])

  function more(cursor: string | null) {
    void history.load(cursor)
  }

  return <section className="dm-thread" aria-label={`与${peer.name}的私信`}>
    <div className="dm-bar">
      <button type="button" aria-label="返回联系人" title="返回联系人" className="dm-back dm-icon" onClick={onBack}><Icon name="chevronLeft" size={18} /></button>
      <button type="button" className="dm-person" data-focus-id={`direct-peer:${peer.mid}`} aria-label={`进入 ${peer.name} 的空间`}
        onClick={() => navigate({ kind: 'author', name: peer.name, mid: peer.mid }, undefined, `direct-peer:${peer.mid}`)}>
        <Avatar src={peer.avatar} alt="" size={28} /><span className="truncate">{peer.name}</span>
      </button>
      <button type="button" className="dm-icon ml-auto" aria-label="刷新私信" title="刷新私信" disabled={history.busy}
        onClick={() => void history.load(null)}><Icon name="refresh" size={16} /></button>
    </div>
    <div ref={list} id="scroll-main" className="dm-messages" role="log" aria-label={`与${peer.name}的消息记录`} aria-live="off"
      onScroll={(e) => {
        const box = e.currentTarget
        const end = box.scrollHeight - box.clientHeight - box.scrollTop < 24
        atEndRef.current = end
        setAtEnd(end)
      }}>
      {history.error && <PageError compact title="私信没取到" error={history.error} retry={() => more(history.error!.cursor)} />}
      {!history.error && history.next && <button type="button" className="dm-more" disabled={history.busy}
        onClick={() => more(history.next)}>
        更早的消息
      </button>}
      {!history.loaded && history.busy && <BiliLoader compact label="正在取私信…" />}
      {history.loaded && !history.items.length && !history.error && <EmptyState compact icon="message" mascot="peek" title="还没有聊天记录" action={null} />}
      {history.items.map((message) => <div key={message.id} data-direct-message={message.id} data-sender-mid={message.sender_mid}
        className="dm-row" data-mine={message.sender_mid === me}>
        <time dateTime={new Date(message.at * 1000).toISOString()}>{clockTime.format(message.at * 1000)}</time>
        {message.image ? <button type="button" aria-label="查看图片消息" onClick={() => openPhoto([message.image!], 0)}>
          <img src={message.image} alt="图片消息" className="dm-image" referrerPolicy="no-referrer"
            onLoad={() => { if (atEndRef.current && list.current) list.current.scrollTop = list.current.scrollHeight }} />
        </button>
          : message.text && <p className="dm-bubble">{quoteNodes(message.text, [], message.emotes?.length ? new Map([...emotes, ...message.emotes]) : emotes)}</p>}
        {message.cards?.length ? <DirectCards cards={message.cards} messageId={message.id} /> : null}
      </div>)}
    </div>
    <DirectComposer peer={peer} value={composer} emotes={emotes} onChange={onChange}
      onSend={() => void onSend((message) => {
        scrollToEndRef.current = true
        atEndRef.current = true
        setAtEnd(true)
        history.addLatest(message)
      })} />
  </section>
}

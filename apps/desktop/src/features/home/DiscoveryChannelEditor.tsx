import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import type { DiscoveryRegion } from '../../shared/lib/discoveryRegions'
import { Icon, type IconName } from '../../shared/ui/Icon'
import { Modal } from '../../shared/ui/Modal'
import { defaultDiscoveryTabs } from './discoveryTabs'
import './discovery-editor.css'

type EditorProps = {
  catalog: readonly DiscoveryRegion[]
  tabs: DiscoveryRegion[]
  onSave: (tabs: DiscoveryRegion[]) => void
  onOpenChange: (open: boolean) => void
}

export function DiscoveryChannelEditor({ open, ...props }: EditorProps & { open: boolean }) {
  return open ? <ChannelDialog {...props} /> : null
}

function ChannelDialog({ catalog, tabs, onSave, onOpenChange }: EditorProps) {
  const [draft, setDraft] = useState(tabs)
  const available = useMemo(() => {
    const chosenRids = new Set(draft.map((tab) => tab.rid))
    return catalog.filter((region) => !chosenRids.has(region.rid))
  }, [catalog, draft])
  const defaultTabs = useMemo(() => defaultDiscoveryTabs(catalog), [catalog])
  const draftRef = useRef(draft)
  const availableRef = useRef(available)
  useLayoutEffect(() => {
    draftRef.current = draft
    availableRef.current = available
  }, [draft, available])

  const edit = useCallback((event: MouseEvent<HTMLButtonElement>, next: DiscoveryRegion[], focusRegion: DiscoveryRegion) => {
    setDraft(next)
    if (event.detail !== 0) return
    const button = event.currentTarget
    // 键盘操作可能移除当前按钮，或把它移动到首尾后禁用。
    requestAnimationFrame(() => {
      if (button.isConnected && !button.disabled) button.focus()
      else document.getElementById(`discovery-toggle-${focusRegion.rid}`)?.focus()
    })
  }, [])

  const move = useCallback((event: MouseEvent<HTMLButtonElement>, index: number, offset: number) => {
    const current = draftRef.current
    const target = current[index]
    if (!target) return
    const next = [...current]
    next.splice(index + offset, 0, ...next.splice(index, 1))
    edit(event, next, target)
  }, [edit])

  const remove = useCallback((event: MouseEvent<HTMLButtonElement>, index: number) => {
    const current = draftRef.current
    const target = current[index]
    if (!target) return
    const next = [...current]
    next.splice(index, 1)
    edit(event, next, current[index + 1] ?? current[index - 1] ?? target)
  }, [edit])

  const add = useCallback((event: MouseEvent<HTMLButtonElement>, index: number) => {
    const currentAvailable = availableRef.current
    const target = currentAvailable[index]
    if (!target) return
    edit(event, [...draftRef.current, target], currentAvailable[index + 1] ?? currentAvailable[index - 1] ?? target)
  }, [edit])

  return (
    <Modal open title="编辑常用" description={null} onClose={() => onOpenChange(false)} width="max-w-[600px]">
      <div className="discovery-editor">
        <section>
          <div className="discovery-editor-heading">
            <h3 id="discovery-chosen-heading">常用分区</h3>
            <div className="discovery-editor-heading-actions">
              <button type="button" disabled={draft.length === 0} onClick={(event) => edit(event, [], draft[0]!)}>全部移除</button>
              <button type="button" onClick={() => setDraft(defaultTabs)}>恢复默认</button>
            </div>
          </div>
          {draft.length > 0 ? (
            <ol className="discovery-editor-chosen" aria-labelledby="discovery-chosen-heading">
              {draft.map((region, i) => (
                <ChosenRegionRow
                  key={region.rid}
                  region={region}
                  index={i}
                  isFirst={i === 0}
                  isLast={i === draft.length - 1}
                  onMove={move}
                  onRemove={remove}
                />
              ))}
            </ol>
          ) : <p className="discovery-editor-empty">还没有常用分区</p>}
        </section>
        {available.length > 0 && (
          <section>
            <h3 id="discovery-available-heading">可添加的分区</h3>
            <div className="discovery-editor-available" role="group" aria-labelledby="discovery-available-heading">
              {available.map((region, i) => (
                <AvailableRegionButton key={region.rid} region={region} index={i} onAdd={add} />
              ))}
            </div>
          </section>
        )}
        <div className="discovery-editor-footer">
          <button type="button" onClick={() => onOpenChange(false)}>取消</button>
          <button type="button" className="discovery-editor-save" onClick={() => {
            onSave(draft)
            onOpenChange(false)
          }}>保存</button>
        </div>
      </div>
    </Modal>
  )
}

const ChosenRegionRow = memo(function ChosenRegionRow({ region, index, isFirst, isLast, onMove, onRemove }: {
  region: DiscoveryRegion
  index: number
  isFirst: boolean
  isLast: boolean
  onMove: (event: MouseEvent<HTMLButtonElement>, index: number, offset: number) => void
  onRemove: (event: MouseEvent<HTMLButtonElement>, index: number) => void
}) {
  return (
    <li>
      <span>{region.name}</span>
      <RegionAction label={`前移${region.name}`} icon="chevronLeft" disabled={isFirst} onClick={(event) => onMove(event, index, -1)} />
      <RegionAction label={`后移${region.name}`} icon="chevronRight" disabled={isLast} onClick={(event) => onMove(event, index, 1)} />
      <RegionAction label={`移除${region.name}`} icon="close" id={`discovery-toggle-${region.rid}`}
        onClick={(event) => onRemove(event, index)} />
    </li>
  )
})

const AvailableRegionButton = memo(function AvailableRegionButton({ region, index, onAdd }: {
  region: DiscoveryRegion
  index: number
  onAdd: (event: MouseEvent<HTMLButtonElement>, index: number) => void
}) {
  return (
    <button
      type="button"
      aria-label={`添加${region.name}`}
      id={`discovery-toggle-${region.rid}`}
      onClick={(event) => onAdd(event, index)}
    >
      <Icon name="plus" size={13} />{region.name}
    </button>
  )
})

const RegionAction = memo(function RegionAction({ label, icon, id, disabled, onClick }: {
  label: string
  icon: IconName
  id?: string
  disabled?: boolean
  onClick: (event: MouseEvent<HTMLButtonElement>) => void
}) {
  return (
    <button type="button" id={id} aria-label={label} title={label} disabled={disabled} onClick={onClick}>
      <Icon name={icon} size={14} />
    </button>
  )
})

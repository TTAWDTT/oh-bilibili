import type { ButtonHTMLAttributes } from 'react'
import { Icon, type IconName } from '../../shared/ui/Icon'
import './media-controls.css'

type MediaButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  icon: IconName
  label: string
  primary?: boolean
  busy?: boolean
}

export function MediaButton({ icon, label, title = label, primary, busy, className = '', ...props }: MediaButtonProps) {
  return (
    <button {...props} type="button" aria-label={label} title={title} aria-busy={busy || undefined}
      className={`media-button ${primary ? 'media-primary' : ''} ${className}`}>
      {busy ? <span className="media-spinner" aria-hidden /> : <Icon name={icon} size={24} />}
    </button>
  )
}

import { useEffect, useId, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  AlertTriangle,
  CheckCircle2,
  Info,
  Loader2,
  X,
  XCircle
} from 'lucide-react'
import { cn } from '../lib/format'
import { useAppStore } from '../store'

export function Button({
  variant = 'default',
  size = 'md',
  loading,
  className,
  children,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'default' | 'primary' | 'ghost' | 'danger'
  size?: 'sm' | 'md'
  loading?: boolean
}): ReactNode {
  return (
    <button
      className={cn(
        'btn',
        variant === 'primary' && 'btn-primary',
        variant === 'ghost' && 'btn-ghost',
        variant === 'danger' && 'btn-danger',
        size === 'sm' && 'btn-sm',
        className
      )}
      disabled={props.disabled || loading}
      {...props}
    >
      {loading ? <Loader2 className="animate-spin" /> : null}
      {children}
    </button>
  )
}

export function IconButton({
  label,
  className,
  children,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { label: string }): ReactNode {
  return (
    <button className={cn('icon-btn', className)} title={label} aria-label={label} {...props}>
      {children}
    </button>
  )
}

export function Badge({
  tone = 'slate',
  children,
  title
}: {
  tone?: 'cyan' | 'violet' | 'green' | 'amber' | 'red' | 'slate'
  children: ReactNode
  title?: string
}): ReactNode {
  return (
    <span className="badge" data-tone={tone} title={title}>
      {children}
    </span>
  )
}

export function Field({
  label,
  hint,
  children
}: {
  label: string
  hint?: string
  children: ReactNode
}): ReactNode {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      {children}
      {hint ? <span className="field-hint">{hint}</span> : null}
    </label>
  )
}

export function Callout({
  tone = 'info',
  children
}: {
  tone?: 'info' | 'warning' | 'error' | 'success'
  children: ReactNode
}): ReactNode {
  const Icon = tone === 'warning' ? AlertTriangle : tone === 'error' ? XCircle : tone === 'success' ? CheckCircle2 : Info
  return (
    <div className="callout" data-tone={tone}>
      <Icon />
      <div>{children}</div>
    </div>
  )
}

export function EmptyState({
  icon,
  title,
  description,
  action
}: {
  icon?: ReactNode
  title: string
  description?: string
  action?: ReactNode
}): ReactNode {
  return (
    <div className="empty">
      {icon ? <div className="empty-icon">{icon}</div> : null}
      <div className="empty-title">{title}</div>
      {description ? <div>{description}</div> : null}
      {action ? <div className="mt-4 flex justify-center">{action}</div> : null}
    </div>
  )
}

export interface TabItem {
  id: string
  label: string
  icon?: ReactNode
  badge?: ReactNode
}

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), [contenteditable="true"]'

function focusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (element) =>
      !element.hasAttribute('hidden') &&
      element.getAttribute('aria-hidden') !== 'true' &&
      element.tabIndex !== -1
  )
}

export function Tabs({
  tabs,
  active,
  onChange
}: {
  tabs: TabItem[]
  active: string
  onChange: (id: string) => void
}): ReactNode {
  const buttonsRef = useRef<Array<HTMLButtonElement | null>>([])
  const tabStopId = tabs.some((tab) => tab.id === active) ? active : tabs[0]?.id

  const focusTab = (index: number) => {
    const tab = tabs[index]
    if (!tab) return
    onChange(tab.id)
    buttonsRef.current[index]?.focus()
  }

  const handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (!tabs.length) return
    let nextIndex = index
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextIndex = (index + 1) % tabs.length
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextIndex = (index - 1 + tabs.length) % tabs.length
    } else if (event.key === 'Home') {
      nextIndex = 0
    } else if (event.key === 'End') {
      nextIndex = tabs.length - 1
    } else {
      return
    }
    event.preventDefault()
    focusTab(nextIndex)
  }

  return (
    <div className="tabs" role="tablist" aria-orientation="horizontal">
      {tabs.map((tab, index) => (
        <button
          key={tab.id}
          ref={(node) => {
            buttonsRef.current[index] = node
          }}
          type="button"
          role="tab"
          aria-selected={active === tab.id}
          tabIndex={tab.id === tabStopId ? 0 : -1}
          className={cn('tab', active === tab.id && 'active')}
          onClick={() => onChange(tab.id)}
          onKeyDown={(event) => handleKeyDown(event, index)}
        >
          {tab.icon}
          {tab.label}
          {tab.badge}
        </button>
      ))}
    </div>
  )
}

export function Modal({
  open,
  title,
  subtitle,
  onClose,
  children,
  footer,
  wide
}: {
  open: boolean
  title: string
  subtitle?: string
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
  wide?: boolean
}): ReactNode {
  const titleId = useId()
  const dialogRef = useRef<HTMLDivElement>(null)
  const openerRef = useRef<HTMLElement | null>(null)
  const lastFocusedRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (open) return
    const onFocusIn = (event: FocusEvent) => {
      if (event.target instanceof HTMLElement && !event.target.closest('.modal-backdrop')) {
        lastFocusedRef.current = event.target
      }
    }
    document.addEventListener('focusin', onFocusIn)
    return () => document.removeEventListener('focusin', onFocusIn)
  }, [open])

  useEffect(() => {
    if (!open) return
    const dialog = dialogRef.current
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
    openerRef.current =
      active && !active.closest('.modal-backdrop') ? active : lastFocusedRef.current
    if (dialog && !dialog.contains(document.activeElement)) {
      const first = focusableElements(dialog)[0] ?? dialog
      first.focus({ preventScroll: true })
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Tab') return
      const currentDialog = dialogRef.current
      if (!currentDialog) return
      const items = focusableElements(currentDialog)
      if (!items.length) {
        event.preventDefault()
        currentDialog.focus({ preventScroll: true })
        return
      }
      const first = items[0]
      const last = items[items.length - 1]
      const current = document.activeElement
      if (event.shiftKey) {
        if (current === first || !currentDialog.contains(current)) {
          event.preventDefault()
          last.focus({ preventScroll: true })
        }
      } else if (current === last || !currentDialog.contains(current)) {
        event.preventDefault()
        first.focus({ preventScroll: true })
      }
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('keydown', onKeyDown, true)
      const opener = openerRef.current
      openerRef.current = null
      if (opener && opener.isConnected) opener.focus({ preventScroll: true })
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    const listener = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', listener)
    return () => window.removeEventListener('keydown', listener)
  }, [open, onClose])

  if (!open) return null
  return createPortal(
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        ref={dialogRef}
        className={cn('modal', wide && 'wide')}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <div className="modal-header">
          <div>
            <div className="modal-title" id={titleId}>
              {title}
            </div>
            {subtitle ? <div className="modal-subtitle">{subtitle}</div> : null}
          </div>
          <IconButton label="关闭" onClick={onClose}>
            <X />
          </IconButton>
        </div>
        <div className="modal-body">{children}</div>
        {footer ? <div className="modal-footer">{footer}</div> : null}
      </div>
    </div>,
    document.body
  )
}

export function Spinner(): ReactNode {
  return <span className="spinner" />
}

export function ToastHost(): ReactNode {
  const toasts = useAppStore((state) => state.toasts)
  const dismiss = useAppStore((state) => state.dismissToast)
  return createPortal(
    <div className="toast-host">
      {toasts.map((toast) => {
        const Icon =
          toast.tone === 'success'
            ? CheckCircle2
            : toast.tone === 'error'
              ? XCircle
              : toast.tone === 'warning'
                ? AlertTriangle
                : Info
        return (
          <div key={toast.id} className="toast" data-tone={toast.tone}>
            <Icon />
            <div className="flex-1">{toast.message}</div>
            <button type="button" className="muted" onClick={() => dismiss(toast.id)} aria-label="关闭">
              <X size={13} />
            </button>
          </div>
        )
      })}
    </div>,
    document.body
  )
}

export function Stat({
  label,
  value,
  small
}: {
  label: string
  value: ReactNode
  small?: boolean
}): ReactNode {
  return (
    <div className="stat">
      <div className="stat-label">{label}</div>
      <div className={cn('stat-value', small && 'small')}>{value}</div>
    </div>
  )
}

export function ProgressBar({ value }: { value: number }): ReactNode {
  return (
    <div className="progress">
      <span style={{ width: `${Math.max(0, Math.min(100, value))}%` }} />
    </div>
  )
}

export function SectionTitle({ icon, children }: { icon?: ReactNode; children: ReactNode }): ReactNode {
  return (
    <h3 className="section-title">
      {icon}
      {children}
    </h3>
  )
}

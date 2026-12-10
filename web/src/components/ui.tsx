import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from 'react';
import { createPortal } from 'react-dom';
import { Icon, type IconName } from './icons';
import type { ServerState, TunnelState, LogStream } from '../lib/types';

export function cx(...values: Array<string | false | null | undefined>): string {
  return values.filter(Boolean).join(' ');
}

/* ------------------------------------------------------------------ Button */

type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'warning' | 'subtle';

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: 'xs' | 'sm' | 'md';
  icon?: IconName;
  loading?: boolean;
  iconOnly?: boolean;
}

export function Button({
  variant = 'secondary',
  size = 'md',
  icon,
  loading = false,
  iconOnly = false,
  className,
  disabled,
  children,
  ...rest
}: ButtonProps) {
  return (
    <button
      type="button"
      className={cx('btn', `btn-${variant}`, `btn-${size}`, iconOnly && 'btn-icon-only', className)}
      disabled={disabled || loading}
      {...rest}
    >
      {loading ? <span className="spinner" aria-hidden="true" /> : icon ? <Icon name={icon} size={size === 'xs' ? 14 : 16} /> : null}
      {!iconOnly && children ? <span>{children}</span> : null}
      {iconOnly && <span className="sr-only">{children}</span>}
    </button>
  );
}

export function IconButton({
  icon,
  label,
  className,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { icon: IconName; label: string }) {
  return (
    <button
      type="button"
      className={cx('icon-btn', className)}
      aria-label={label}
      title={label}
      {...rest}
    >
      <Icon name={icon} size={17} />
    </button>
  );
}

/* -------------------------------------------------------------------- Chip */

type ChipTone = 'neutral' | 'success' | 'warning' | 'danger' | 'info' | 'violet' | 'outline';

export function Chip({
  tone = 'neutral',
  dot = false,
  pulse = false,
  icon,
  children,
  className,
}: {
  tone?: ChipTone;
  dot?: boolean;
  pulse?: boolean;
  icon?: IconName;
  children: ReactNode;
  className?: string;
}) {
  return (
    <span className={cx('chip', `chip-${tone}`, className)}>
      {dot ? <span className={cx('chip-dot', pulse && 'chip-dot-pulse')} /> : null}
      {icon ? <Icon name={icon} size={13} /> : null}
      {children}
    </span>
  );
}

const SERVER_STATE_META: Record<
  ServerState,
  { tone: ChipTone; label: string; pulse: boolean }
> = {
  stopped: { tone: 'neutral', label: 'Stopped', pulse: false },
  starting: { tone: 'warning', label: 'Starting', pulse: true },
  running: { tone: 'success', label: 'Running', pulse: true },
  stopping: { tone: 'warning', label: 'Stopping', pulse: true },
  crashed: { tone: 'danger', label: 'Crashed', pulse: false },
};

const TUNNEL_STATE_META: Record<
  TunnelState,
  { tone: ChipTone; label: string; shortLabel: string; pulse: boolean }
> = {
  disconnected: { tone: 'neutral', label: 'Tunnel off', shortLabel: 'Off', pulse: false },
  connecting: { tone: 'warning', label: 'Connecting', shortLabel: 'Connecting', pulse: true },
  active: { tone: 'info', label: 'Tunnel active', shortLabel: 'Active', pulse: true },
  error: { tone: 'danger', label: 'Tunnel error', shortLabel: 'Error', pulse: false },
};

export function tunnelStateLabel(state: TunnelState): string {
  return (TUNNEL_STATE_META[state] ?? TUNNEL_STATE_META.disconnected).shortLabel;
}

export function ServerStateChip({ state, className }: { state: ServerState; className?: string }) {
  const meta = SERVER_STATE_META[state] ?? SERVER_STATE_META.stopped;
  return (
    <Chip tone={meta.tone} dot pulse={meta.pulse} className={className}>
      {meta.label}
    </Chip>
  );
}

export function TunnelStateChip({ state, className }: { state: TunnelState; className?: string }) {
  const meta = TUNNEL_STATE_META[state] ?? TUNNEL_STATE_META.disconnected;
  return (
    <Chip tone={meta.tone} dot pulse={meta.pulse} className={className}>
      {meta.label}
    </Chip>
  );
}

export function StreamChip({ stream }: { stream: LogStream }) {
  const labels: Record<LogStream, string> = {
    out: 'OUT',
    err: 'ERR',
    sys: 'SYS',
    in: 'CMD',
    warn: 'WARN',
  };
  return <span className={cx('stream-tag', `stream-${stream}`)}>{labels[stream] ?? 'LOG'}</span>;
}

/* ------------------------------------------------------------------- Modal */

export function Modal({
  open,
  title,
  subtitle,
  onClose,
  children,
  footer,
  size = 'md',
  dismissible = true,
}: {
  open: boolean;
  title: ReactNode;
  subtitle?: ReactNode;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  size?: 'sm' | 'md' | 'lg' | 'xl';
  dismissible?: boolean;
}) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef(onClose);
  const dismissibleRef = useRef(dismissible);
  const lastFocusedRef = useRef<HTMLElement | null>(null);
  closeRef.current = onClose;
  dismissibleRef.current = dismissible;

  useEffect(() => {
    if (!open) return;
    lastFocusedRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && dismissibleRef.current) {
        event.stopPropagation();
        closeRef.current();
        return;
      }
      if (event.key !== 'Tab') return;
      const panel = panelRef.current;
      if (!panel) return;
      const focusables = Array.from(
        panel.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((element) => element.offsetParent !== null || element === document.activeElement);
      if (focusables.length === 0) {
        event.preventDefault();
        panel.focus();
        return;
      }
      const first = focusables[0] as HTMLElement;
      const last = focusables[focusables.length - 1] as HTMLElement;
      const active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || active === panel) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', handleKey);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const timer = window.setTimeout(() => {
      const panel = panelRef.current;
      if (panel && !panel.contains(document.activeElement)) panel.focus();
    }, 0);
    return () => {
      document.removeEventListener('keydown', handleKey);
      document.body.style.overflow = previousOverflow;
      window.clearTimeout(timer);
      const previous = lastFocusedRef.current;
      lastFocusedRef.current = null;
      if (previous && document.contains(previous)) previous.focus();
    };
  }, [open]);

  if (!open) return null;
  return createPortal(
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && dismissible) onClose();
      }}
    >
      <div
        className={cx('modal-panel', `modal-${size}`)}
        role="dialog"
        aria-modal="true"
        aria-label={typeof title === 'string' ? title : 'Dialog'}
        tabIndex={-1}
        ref={panelRef}
      >
        <div className="modal-head">
          <div>
            <h2 className="modal-title">{title}</h2>
            {subtitle ? <p className="modal-subtitle">{subtitle}</p> : null}
          </div>
          <IconButton icon="x" label="Close dialog" onClick={onClose} disabled={!dismissible} />
        </div>
        <div className="modal-body">{children}</div>
        {footer ? <div className="modal-footer">{footer}</div> : null}
      </div>
    </div>,
    document.body,
  );
}

export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel = 'Confirm',
  tone = 'danger',
  busy = false,
  requireText,
  requireLabel,
  onConfirm,
  onClose,
}: {
  open: boolean;
  title: string;
  message: ReactNode;
  confirmLabel?: string;
  tone?: 'danger' | 'primary';
  busy?: boolean;
  requireText?: string;
  requireLabel?: string;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const [typed, setTyped] = useState('');
  useEffect(() => {
    if (open) setTyped('');
  }, [open]);
  const ready = !requireText || typed.trim() === requireText;
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      size="sm"
      dismissible={!busy}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            variant={tone === 'danger' ? 'danger' : 'primary'}
            onClick={onConfirm}
            loading={busy}
            disabled={!ready}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="confirm-body">
        <div className={cx('confirm-icon', tone === 'danger' ? 'confirm-icon-danger' : 'confirm-icon-primary')}>
          <Icon name={tone === 'danger' ? 'alert' : 'shield'} size={20} />
        </div>
        <div className="confirm-copy">{message}</div>
      </div>
      {requireText ? (
        <Field label={requireLabel ?? `Type “${requireText}” to confirm`}>
          <TextInput
            value={typed}
            autoFocus
            placeholder={requireText}
            onChange={(event) => setTyped(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && ready && !busy) onConfirm();
            }}
          />
        </Field>
      ) : null}
    </Modal>
  );
}

/* ------------------------------------------------------------------ Fields */

export function Field({
  label,
  hint,
  error,
  required,
  htmlFor,
  children,
  className,
}: {
  label: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  required?: boolean;
  htmlFor?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <label className={cx('field', className)} htmlFor={htmlFor}>
      <span className="field-label">
        {label}
        {required ? <span className="required-dot">*</span> : null}
      </span>
      {children}
      {hint ? <span className="field-hint">{hint}</span> : null}
      {error ? <span className="field-error">{error}</span> : null}
    </label>
  );
}

export function TextInput({ className, ...rest }: InputHTMLAttributes<HTMLInputElement>) {
  return <input className={cx('input', className)} {...rest} />;
}

export function TextArea({ className, ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea className={cx('input', 'textarea', className)} {...rest} />;
}

export function Select({ className, children, ...rest }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <span className="select-wrap">
      <select className={cx('input', 'select', className)} {...rest}>
        {children}
      </select>
      <Icon name="chevronDown" size={15} className="select-caret" />
    </span>
  );
}

export function Switch({
  checked,
  onChange,
  label,
  description,
  disabled = false,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: ReactNode;
  description?: ReactNode;
  disabled?: boolean;
}) {
  return (
    <label className={cx('switch-row', disabled && 'switch-row-disabled')}>
      <span className="switch-copy">
        <span className="switch-label">{label}</span>
        {description ? <span className="switch-description">{description}</span> : null}
      </span>
      <input
        type="checkbox"
        className="switch-input"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span className={cx('switch-track', checked && 'switch-track-on')} aria-hidden="true">
        <span className="switch-thumb" />
      </span>
    </label>
  );
}

/* ------------------------------------------------------------------ Select */

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
}: {
  value: T;
  options: Array<{ value: T; label: ReactNode }>;
  onChange: (value: T) => void;
  ariaLabel: string;
}) {
  return (
    <div className="segmented" role="group" aria-label={ariaLabel}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          className={cx('segmented-item', value === option.value && 'segmented-item-active')}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------------- Toast */

type ToastKind = 'success' | 'error' | 'info';

interface ToastItem {
  id: number;
  kind: ToastKind;
  title: string;
  message?: string;
}

interface ToastApi {
  push: (kind: ToastKind, title: string, message?: string) => void;
}

const ToastContext = createContext<ToastApi | null>(null);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const counter = useRef(0);

  const remove = useCallback((id: number) => {
    setToasts((current) => current.filter((toast) => toast.id !== id));
  }, []);

  const push = useCallback(
    (kind: ToastKind, title: string, message?: string) => {
      counter.current += 1;
      const id = counter.current;
      setToasts((current) => [...current.slice(-4), { id, kind, title, message }]);
      window.setTimeout(() => remove(id), kind === 'error' ? 8000 : 5000);
    },
    [remove],
  );

  const api = useMemo<ToastApi>(() => ({ push }), [push]);

  return (
    <ToastContext.Provider value={api}>
      {children}
      {createPortal(
        <div className="toast-stack" aria-live="polite">
          {toasts.map((toast) => (
            <div key={toast.id} className={cx('toast', `toast-${toast.kind}`)}>
              <span className="toast-icon">
                <Icon
                  name={toast.kind === 'success' ? 'check' : toast.kind === 'error' ? 'alert' : 'spark'}
                  size={16}
                />
              </span>
              <div className="toast-copy">
                <span className="toast-title">{toast.title}</span>
                {toast.message ? <span className="toast-message">{toast.message}</span> : null}
              </div>
              <button type="button" className="toast-close" onClick={() => remove(toast.id)} aria-label="Dismiss">
                <Icon name="x" size={14} />
              </button>
            </div>
          ))}
        </div>,
        document.body,
      )}
    </ToastContext.Provider>
  );
}

export function useToast(): ToastApi {
  const value = useContext(ToastContext);
  if (!value) throw new Error('useToast must be used inside ToastProvider');
  return value;
}

/* ------------------------------------------------------------------- Misc */

export function EmptyState({
  title,
  message,
  action,
  compact = false,
}: {
  title: string;
  message?: ReactNode;
  action?: ReactNode;
  compact?: boolean;
}) {
  return (
    <div className={cx('empty-state', compact && 'empty-state-compact')}>
      <h3>{title}</h3>
      {message ? <p>{message}</p> : null}
      {action ? <div className="empty-action">{action}</div> : null}
    </div>
  );
}

export function Spinner({ size = 16 }: { size?: number }) {
  return <span className="spinner" style={{ width: size, height: size }} aria-hidden="true" />;
}

export function CopyButton({
  value,
  label = 'Copy',
  className,
  disabled,
}: {
  value: string;
  label?: string;
  className?: string;
  disabled?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      const element = document.createElement('textarea');
      element.value = value;
      element.style.position = 'fixed';
      element.style.opacity = '0';
      document.body.appendChild(element);
      element.select();
      document.execCommand('copy');
      document.body.removeChild(element);
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };
  return (
    <button
      type="button"
      className={cx('copy-button', copied && 'copy-button-copied', className)}
      onClick={copy}
      disabled={disabled || !value}
      aria-label={copied ? 'Copied' : label || 'Copy command'}
    >
      <Icon name={copied ? 'check' : 'copy'} size={14} />
      {label || copied ? <span>{copied ? 'Copied' : label}</span> : null}
    </button>
  );
}

export function Sparkline({
  values,
  color = 'var(--accent)',
  height = 46,
  maxValue,
}: {
  values: number[];
  color?: string;
  height?: number;
  maxValue?: number;
}) {
  const gradientId = useId().replace(/[:]/g, '');
  const width = 220;
  if (values.length < 2) {
    return (
      <div className="sparkline-empty" style={{ height }} aria-hidden="true">
        <span>Waiting for samples…</span>
      </div>
    );
  }
  const max = Math.max(maxValue ?? 0, ...values, 1);
  const min = 0;
  const range = max - min || 1;
  const step = width / (values.length - 1);
  const points = values.map((value, index) => {
    const x = index * step;
    const y = height - ((Math.min(max, Math.max(min, value)) - min) / range) * (height - 6) - 3;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const line = `M${points.join(' L')}`;
  const area = `${line} L${width},${height} L0,${height} Z`;
  return (
    <svg
      className="sparkline"
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      style={{ height }}
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={`sp-${gradientId}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.32" />
          <stop offset="100%" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={area} fill={`url(#sp-${gradientId})`} />
      <path d={line} fill="none" stroke={color} strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

export function StatusDot({ state }: { state: ServerState | TunnelState | 'live' | 'offline' }) {
  return <span className={cx('status-dot', `dot-${state}`)} aria-hidden="true" />;
}

export function Banner({
  tone = 'danger',
  title,
  children,
  action,
}: {
  tone?: 'danger' | 'warning' | 'info';
  title?: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className={cx('banner', `banner-${tone}`)} role="alert">
      <Icon name={tone === 'info' ? 'spark' : 'alert'} size={18} />
      <div className="banner-copy">
        {title ? <strong>{title}</strong> : null}
        <span>{children}</span>
      </div>
      {action}
    </div>
  );
}

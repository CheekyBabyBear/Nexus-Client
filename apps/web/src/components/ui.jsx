import React, { cloneElement, isValidElement, useEffect, useId, useRef, useState } from 'react';
import { X, Loader2 } from 'lucide-react';

export function initials(u) { return (u?.displayName || u?.username || '?').trim().charAt(0).toUpperCase(); }

export function Avatar({ user, size = 30, presence, className = '' }) {
  const st = presence?.status;
  return <span className={`avatar ${className}`} style={{ width: size, height: size, fontSize: Math.round(size * 0.42), position: 'relative', flex: 'none' }} title={user?.displayName}>
    {user?.avatarUrl ? <img src={user.avatarUrl} alt="" className="avatar-img" loading="lazy" /> : initials(user)}
    {st && <span className={`avatar-presence st-${st}`} aria-label={statusLabel(presence)} />}
  </span>;
}

export function statusLabel(p) {
  if (!p) return '';
  const map = { online: 'Online', offline: 'Offline', away: 'Away', dnd: 'Do not disturb', in_game: 'In game', in_voice: 'In voice', in_queue: 'In queue', streaming: 'Streaming' };
  if (p.game) return `Playing ${p.game}`;
  const act = p.activities?.[0];
  if (act === 'streaming') return 'Streaming';
  if (act === 'in_voice') return 'In voice';
  if (act === 'in_queue') return 'In queue';
  return map[p.status] ?? p.status;
}

export function Spinner({ size = 16 }) { return <Loader2 size={size} className="spin" aria-label="Loading" />; }

export function Button({ kind = 'primary', busy, children, className = '', ...rest }) {
  return <button className={`${kind}-btn ${className}`} disabled={busy || rest.disabled} {...rest}>{busy ? <Spinner size={14} /> : null}{children}</button>;
}

/** Runs an async action with busy state and error toast. */
export function useAction(toast) {
  const [busy, setBusy] = useState(false);
  const run = async (fn, okMsg) => {
    setBusy(true);
    try { const r = await fn(); if (okMsg) toast?.(okMsg, 'good'); return r; }
    catch (e) { toast?.(e.message || 'Something went wrong', 'error'); throw e; }
    finally { setBusy(false); }
  };
  return [busy, run];
}

export function Modal({ title, onClose, children, wide }) {
  const ref = useRef(null);
  useEffect(() => {
    const prev = document.activeElement;
    ref.current?.querySelector('input,button,textarea,select')?.focus();
    const key = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', key);
    return () => { window.removeEventListener('keydown', key); prev?.focus?.(); };
  }, [onClose]);
  return <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
    <div className={`modal ${wide ? 'modal-wide' : ''}`} role="dialog" aria-modal="true" aria-label={title} ref={ref}>
      <div className="modal-head"><h3>{title}</h3><button className="icon-btn" onClick={onClose} aria-label="Close"><X size={16} /></button></div>
      <div className="modal-body">{children}</div>
    </div>
  </div>;
}

export function Empty({ icon: Icon, title, children }) {
  return <div className="empty-state">{Icon && <Icon size={22} />}<strong>{title}</strong>{children && <p>{children}</p>}</div>;
}

export function Field({ label, hint, error, children, id: forcedId }) {
  const auto = useId();
  const id = forcedId ?? auto;
  const noteId = `${id}-note`;
  const note = error || hint;
  const isControl = isValidElement(children) && ['input', 'select', 'textarea'].includes(children.type);
  const child = isControl ? cloneElement(children, { id, 'aria-describedby': note ? noteId : undefined, 'aria-invalid': error ? true : undefined }) : children;
  return <div className="field"><label className="field-label" htmlFor={id}>{label}</label>{child}{note ? <span id={noteId} className={error ? 'field-error' : 'field-hint'}>{note}</span> : null}</div>;
}

export function Toggle({ checked, onChange, label, hint, disabled }) {
  return <label className={`toggle-row ${disabled ? 'disabled' : ''}`}>
    <span><strong>{label}</strong>{hint && <small>{hint}</small>}</span>
    <input type="checkbox" role="switch" checked={!!checked} disabled={disabled} onChange={e => onChange(e.target.checked)} />
    <span className="toggle-ui" aria-hidden="true" />
  </label>;
}

export function timeAgo(d) {
  if (!d) return '';
  const s = Math.round((Date.now() - new Date(d).getTime()) / 1000);
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  if (s < 7 * 86400) return `${Math.round(s / 86400)}d ago`;
  return new Date(d).toLocaleDateString();
}
export const clock = (d) => new Date(d).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

export function Countdown({ to, onDone }) {
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick(x => x + 1), 1000); return () => clearInterval(t); }, []);
  const left = Math.max(0, Math.round((new Date(to).getTime() - Date.now()) / 1000));
  useEffect(() => { if (left === 0) onDone?.(); }, [left === 0]); // eslint-disable-line react-hooks/exhaustive-deps
  return <span className="countdown">{Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}</span>;
}

export function Toasts({ toasts, dismiss }) {
  return <div className="toasts" role="status" aria-live="polite">
    {toasts.map(t => <div key={t.id} className={`toast toast-${t.kind}`}>
      <span>{t.text}</span>
      {t.action && <button className="text-btn" onClick={() => { t.action.run(); dismiss(t.id); }}>{t.action.label}</button>}
      <button className="toast-x" onClick={() => dismiss(t.id)} aria-label="Dismiss"><X size={13} /></button>
    </div>)}
  </div>;
}

export function Confirm({ title, children, confirmLabel = 'Confirm', danger, onConfirm, onClose }) {
  const [busy, setBusy] = useState(false);
  return <Modal title={title} onClose={onClose}>
    <div className="confirm-body">{children}</div>
    <div className="modal-actions">
      <Button kind="secondary" onClick={onClose}>Cancel</Button>
      <Button kind={danger ? 'danger' : 'primary'} busy={busy} onClick={async () => { setBusy(true); try { await onConfirm(); onClose(); } catch { setBusy(false); } }}>{confirmLabel}</Button>
    </div>
  </Modal>;
}

import { useEffect, useRef, useState } from 'react';

// Small dropdown used across the chrome variants: a trigger that reads
// "label · value" and a popover with the options. Closes on outside click, on
// Escape, and (unless `keepOpen`) as soon as something is picked.

export function Dropdown({
  label,
  value,
  count = 0,
  align = 'start',
  wide = false,
  bare = false,
  active = false,
  icon = null,
  children,
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e) => {
      if (rootRef.current && !rootRef.current.contains(e.target)) setOpen(false);
    };
    const onKey = (e) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div className={`dd${open ? ' is-open' : ''}`} ref={rootRef}>
      <button
        type="button"
        className={`dd-trigger${bare ? ' is-bare' : ''}${active ? ' is-active' : ''}`}
        onClick={() => setOpen(o => !o)}
        aria-expanded={open}
        aria-haspopup="menu"
      >
        {icon}
        {label && <span className="dd-label">{label}</span>}
        {value && <span className="dd-value">{value}</span>}
        {count > 0 && <span className="dd-count">{count}</span>}
        <svg className="dd-caret" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
          <polyline points="6 9 12 15 18 9" />
        </svg>
      </button>
      {open && (
        <div className={`dd-menu dd-${align}${wide ? ' is-wide' : ''}`} role="menu">
          {typeof children === 'function' ? children({ close: () => setOpen(false) }) : children}
        </div>
      )}
    </div>
  );
}

export function MenuItem({ active, onClick, children, hint, close }) {
  return (
    <button
      type="button"
      role="menuitem"
      className={`dd-item${active ? ' is-active' : ''}`}
      onClick={() => { onClick?.(); close?.(); }}
    >
      <span className="dd-item-text">{children}</span>
      {hint > 0 && <span className="dd-item-hint">{hint}</span>}
      {active && (
        <svg className="dd-item-check" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
          <polyline points="20 6 9 17 4 12" />
        </svg>
      )}
    </button>
  );
}

export function MenuCheck({ checked, onClick, children }) {
  return (
    <button
      type="button"
      role="menuitemcheckbox"
      aria-checked={checked}
      className={`dd-check${checked ? ' is-checked' : ''}`}
      onClick={onClick}
    >
      <span className="dd-check-box">
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round">
          <polyline points="20 6 9 17 4 12" />
        </svg>
      </span>
      {children}
    </button>
  );
}

export function MenuLabel({ children, action }) {
  return (
    <div className="dd-head">
      <span>{children}</span>
      {action}
    </div>
  );
}

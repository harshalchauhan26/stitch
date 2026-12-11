import { useEffect, useRef, useState } from 'react';
import Icon from '../lib/Icon.jsx';
import { inr, toPaise, toRupees } from '../lib/format.js';

const LEVEL = { blocking: ['red', 'Blocking'], needed: ['amb', 'Needed'], optional: [null, 'Optional'] };
export const LevelChip = ({ level }) => (LEVEL[level] ? <span className={`chip ${LEVEL[level][0] || ''}`} style={{ fontSize: 11, height: 18 }}>{LEVEL[level][1]}</span> : null);

/** The value as the API wants it, from what was typed: null clears the field, NaN means "not a valid amount". */
export function fromInput(def, raw) {
  const s = typeof raw === 'string' ? raw.trim() : raw;
  if (s === '' || s == null) return null;
  if (def.type === 'currency') return toPaise(s);
  if (def.type === 'number') return Number.isNaN(Number(s)) ? s : Number(s);
  return s;
}

const display = (def, v) => {
  if (v == null || v === '') return '';
  if (def.type === 'currency') return toRupees(v);
  return String(v);
};

/**
 * One editable field. def: { key, label, type, options, unit, computed, hint }. Saves on blur (text) or change (choices).
 * onSave(key, apiValue). Values Stitch fills in itself (from payments, dispatches) are shown read-only.
 */
export default function FieldControl({ def, value, onSave, disabled }) {
  const shown = display(def, value);
  const [bad, setBad] = useState(null);
  const save = (raw) => {
    const v = fromInput(def, raw);
    // "95k" is not an amount: say so instead of sending it (NaN would reach the API as null and clear the field)
    if (typeof v === 'number' && Number.isNaN(v)) { setBad(def.type === 'currency' ? 'Enter an amount in rupees, e.g. 95000' : 'Enter a number'); return; }
    setBad(null);
    if (String(v ?? '') !== String(value ?? '')) onSave(def.key, v);
  };
  if (def.computed) {
    return <span className="m" style={{ fontSize: 12, color: value ? 'var(--ink)' : 'var(--ink3)' }} title={def.hint}>{def.type === 'currency' ? (value != null ? inr(value) : 'from payments') : value ?? (def.hint ? 'filled by Stitch' : '—')}</span>;
  }
  const opts = def.options?.length ? def.options : def.type === 'bool' ? ['Yes', 'No'] : null;
  if (opts) {
    return (
      <select className="inp" aria-label={def.label} value={value ?? ''} disabled={disabled} onChange={(e) => save(e.target.value)}>
        <option value="">—</option>{opts.map((o) => <option key={o}>{o}</option>)}
      </select>
    );
  }
  if (def.type === 'longtext') {
    return <textarea className="inp" aria-label={def.label} rows={2} defaultValue={shown} key={`${def.key}-${shown}`} disabled={disabled}
      style={{ height: 'auto', padding: 8, resize: 'vertical' }} onBlur={(e) => save(e.target.value)} />;
  }
  const type = def.type === 'date' ? 'date' : 'text';
  const ph = def.type === 'currency' ? '₹ amount' : def.unit ? def.unit : def.type === 'url' ? 'https://' : '';
  return (
    <span style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      <input className={`inp${bad ? ' err' : ''}`} type={type} aria-label={def.label} defaultValue={shown} key={`${def.key}-${shown}`} placeholder={ph} disabled={disabled}
        inputMode={['number', 'currency'].includes(def.type) ? 'decimal' : undefined} title={bad || undefined}
        onBlur={(e) => save(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && e.target.blur()} />
      {bad && <span className="err-t">{bad}</span>}
    </span>
  );
}

/**
 * A value that turns into an input when clicked. Enter or leaving the field saves, Esc cancels, a "Saved" tick follows.
 * onSave(apiValue) returns true when it saved. Values Stitch fills in itself are shown, never edited.
 */
export function InlineEdit({ def, value, onSave, disabled, children }) {
  const [on, setOn] = useState(false);
  const [saved, setSaved] = useState(false);
  const [bad, setBad] = useState(null);
  const done = useRef(false);
  useEffect(() => { if (!saved) return undefined; const t = setTimeout(() => setSaved(false), 1600); return () => clearTimeout(t); }, [saved]);
  if (def.computed || disabled || !on) {
    const can = !def.computed && !disabled;
    return (
      <span className="ie-wrap">
        {can ? <button type="button" className="ie" title="Click to edit" onClick={() => { done.current = false; setBad(null); setOn(true); }}>{children}</button> : children}
        {saved && <span className="saved" role="status"><Icon name="check" small />Saved</span>}
      </span>
    );
  }
  const commit = async (raw) => {
    if (done.current) return;
    const v = fromInput(def, raw);
    if (typeof v === 'number' && Number.isNaN(v)) { setBad(def.type === 'currency' ? 'Enter an amount in rupees, e.g. 95000' : 'Enter a number'); return; }
    done.current = true;
    if (String(v ?? '') === String(value ?? '')) { setOn(false); return; }
    const ok = await onSave(v);
    setOn(false);
    if (ok) setSaved(true);
  };
  const keys = (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); done.current = true; setOn(false); }
    else if (e.key === 'Enter' && (def.type !== 'longtext' || e.metaKey || e.ctrlKey)) { e.preventDefault(); commit(e.target.value); }
  };
  const common = { className: `inp${bad ? ' err' : ''}`, 'aria-label': def.label, autoFocus: true, defaultValue: display(def, value), onKeyDown: keys, onBlur: (e) => commit(e.target.value) };
  const opts = def.options?.length ? def.options : def.type === 'bool' ? ['Yes', 'No'] : null;
  return (
    <span className="ie-wrap ie-on">
      {opts ? <select {...common} onChange={(e) => commit(e.target.value)}><option value="">—</option>{opts.map((o) => <option key={o}>{o}</option>)}</select>
        : def.type === 'longtext' ? <textarea {...common} rows={3} />
          : <input {...common} type={def.type === 'date' ? 'date' : 'text'} inputMode={['number', 'currency'].includes(def.type) ? 'decimal' : undefined}
            placeholder={def.type === 'currency' ? '₹ amount' : def.unit ?? ''} />}
      {bad && <span className="err-t">{bad}</span>}
    </span>
  );
}

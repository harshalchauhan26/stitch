import { Link } from 'react-router-dom';
import Icon from '../lib/Icon.jsx';

// Shared building blocks for the glass look. Styles live in app.css (.gp, .btn, .chip, .avt, .frow).

/** Frosted panel. `inner` = a card inside a panel (smaller radius, lighter glass). */
export function GlassPanel({ as: T = 'section', inner, className = '', ...rest }) {
  return <T className={`gp${inner ? ' in' : ''} ${className}`.trim()} {...rest} />;
}

/** variant: primary | secondary | ghost. `to` renders a router link. */
export function Button({ variant = 'secondary', small, icon, to, className = '', children, ...rest }) {
  const cls = `btn${variant === 'primary' ? ' pri' : variant === 'ghost' ? ' gh' : ''}${small ? ' sm' : ''} ${className}`.trim();
  const body = <>{icon && <Icon name={icon} />}{children}</>;
  return to ? <Link className={cls} to={to} {...rest}>{body}</Link> : <button type="button" className={cls} {...rest}>{body}</button>;
}

const TONE = { reply: 'pch', details: 'blu', missing: 'amb', ok: 'grn', blocking: 'red', quote: 'pur' };
/** tone: reply | details | missing | ok | blocking | quote | (none = neutral grey) */
export function Pill({ tone, icon, children }) {
  return <span className={`chip ${TONE[tone] ?? ''}`.trim()}>{icon && <Icon name={icon} small />}{children}</span>;
}

// soft background + dark text of the same hue, picked from the name so a person keeps their colour
const SOFT = [['#FBE3D6', '#8A3A17'], ['#E4ECF8', '#264B7A'], ['#DFF0E6', '#1F6B45'], ['#F7EBCB', '#6E4F0A'], ['#EEE4F6', '#5B3A7A'], ['#DDF1F0', '#1E5F5C']];
/** [background, text] colours from a name: the same name always gets the same pair (avatars, product photo placeholders). */
export const tint = (name = '') => SOFT[[...name].reduce((a, c) => a + c.charCodeAt(0), 0) % SOFT.length];
/** Two letters from a name; never digits (a customer with no name shows a country code or a person icon instead). */
const initials = (s = '') => s.split(/\s+/).filter((w) => /[a-z]/i.test(w)).map((w) => w[0]).join('').slice(0, 2).toUpperCase();
/** label overrides the initials, e.g. a country code for a customer with no name; "Customer" alone gets a person icon. */
export function Avatar({ name = '', label, size = 36 }) {
  const [bg, fg] = tint(name);
  return <span className="avt" style={{ width: size, height: size, fontSize: Math.round(size * 0.36), background: bg, color: fg }} aria-hidden="true">{label || (/^Customer( ·|$)/.test(name) ? <Icon name="person" /> : initials(name)) || <Icon name="person" />}</span>;
}

/**
 * One labelled value. picked = a value Stitch picked up from a chat, waiting for a decision (accent colour, dashed
 * underline). tip = text shown on hover (the chat message it came from). aside = buttons on the right (✓ / ✕, Ask).
 */
export function FieldRow({ label, picked, empty, tip, focused, aside, children }) {
  return (
    <div className={`frow${focused ? ' focus' : ''}`}>
      <span className="frow-l">{label}</span>
      <span className={`frow-v${picked ? ' picked' : ''}${empty ? ' empty' : ''}`}>
        {tip ? <span className="tip" data-tip={tip} tabIndex={0}>{children}</span> : children}
      </span>
      {aside && <span className="frow-a">{aside}</span>}
    </div>
  );
}

/** Grey placeholder rows while a list loads (instead of "Loading…"). */
export function Skeleton({ rows = 6, avatar = true }) {
  return (
    <div className="skel" aria-busy="true" aria-label="Loading">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="skel-row">{avatar && <span className="skel-av" />}<span className="skel-lines"><span style={{ width: `${55 + ((i * 37) % 35)}%` }} /><span style={{ width: `${30 + ((i * 53) % 40)}%` }} /></span></div>
      ))}
    </div>
  );
}

/** An on/off switch. onChange(next) */
export function Switch({ on, onChange, disabled, label }) {
  return <button type="button" role="switch" aria-checked={!!on} aria-label={label} className={`sw${on ? ' on' : ''}`} disabled={disabled} onClick={() => onChange(!on)}><span /></button>;
}

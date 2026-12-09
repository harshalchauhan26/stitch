import { useState } from 'react';
import { inr } from '../lib/format.js';

// A "new product" suggestion carries an object: "Product × quantity", plus any measurements the chat gave for it.
const extras = (v) => Object.entries(v.fields ?? {}).map(([k, x]) => `${k.replace(/_/g, ' ')} ${x}`).join(', ');
const show = (s) => (s.scope === 'new_item' ? `${s.value.product} × ${s.value.quantity}${s.value.fields ? ` · ${extras(s.value)}` : ''}` : s.type === 'currency' ? inr(s.value) : String(s.value));
const shown = (v) => (v == null ? '—' : typeof v === 'object' ? JSON.stringify(v) : String(v));
// confidence chip colour: green = stated outright, amber = indirect, red = weak guess (same bands as the model's instructions)
const tone = (c) => (c == null ? '' : c >= 0.8 ? 'grn' : c >= 0.6 ? 'amb' : 'red');

/**
 * Review of what the model proposed from a chat, shared by the Chats page and the lead drawer.
 * run = one extraction; items = the lead's products; onDecide('accept' | 'dismiss', suggestionIds) does the work.
 */
export default function Suggestions({ run, items = [], busy, onDecide }) {
  const [missing, setMissing] = useState(false);
  const pending = run.suggestions.filter((s) => s.status === 'pending');
  const decided = run.suggestions.filter((s) => s.status !== 'pending');
  const st = run.stats ?? {};
  const itemName = (id) => items.find((i) => String(i.id) === String(id))?.product;
  // the same label can be missing on several products; list it once, with the product when there is one
  const missingNames = [...new Set((st.not_found ?? []).map((f) => (itemName(f.item_id) ? `${f.label} (${itemName(f.item_id)})` : f.label)))];
  const ids = pending.map((s) => s.id);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <span className="mut" style={{ fontSize: 12 }}>
        {st.messages_read != null && <>Read {st.messages_read} of {st.messages_total} messages{st.truncated ? ' (the newest part)' : ''} · </>}
        {pending.length + decided.length} found · {st.already_filled ?? 0} already filled · {missingNames.length} not in the chat{run.model ? ` · ${run.model}` : ''}
      </span>

      {pending.length > 0 && (
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <button type="button" className="btn pri sm" disabled={busy} onClick={() => onDecide('accept', ids)}>Accept all ({pending.length})</button>
          <button type="button" className="btn gh sm" disabled={busy} onClick={() => onDecide('dismiss', ids)}>Dismiss all</button>
        </div>
      )}
      {pending.map((s) => (
        <div key={s.id} style={{ display: 'flex', flexDirection: 'column', gap: 4, paddingTop: 8, borderTop: '1px solid var(--ln2)' }}>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', fontSize: 12 }}>
            <span style={{ color: 'var(--ink2)' }}>{s.label}</span>
            {itemName(s.item_id) && <span className="chip" style={{ fontSize: 10, height: 18 }}>{itemName(s.item_id)}</span>}
            <b style={{ fontWeight: 600 }}>{show(s)}</b>
            {s.previous != null && <span className="mut">was <s>{s.type === 'currency' ? inr(s.previous) : shown(s.previous)}</s></span>}
            {s.confidence != null && <span className={`chip ${tone(s.confidence)}`} style={{ fontSize: 10, height: 18 }}>{Math.round(s.confidence * 100)}%</span>}
            {s.derived && <span className="chip red" style={{ fontSize: 10, height: 18 }} title="Not written in the chat: the AI worked it out. Check it before accepting">worked out · check</span>}
            <span style={{ flexGrow: 1 }} />
            <button type="button" className="btn sm" disabled={busy} onClick={() => onDecide('accept', [s.id])}>Accept</button>
            <button type="button" className="btn gh sm" disabled={busy} onClick={() => onDecide('dismiss', [s.id])}>Dismiss</button>
          </div>
          {s.evidence && (s.evidence_type === 'paraphrase'
            ? <span className="mut" style={{ fontSize: 11, opacity: 0.7 }} title="Not the exact words of the message">AI summary: {s.evidence}</span>
            : <span className="mut" style={{ fontSize: 11, fontStyle: 'italic' }}>“{s.evidence}”</span>)}
          {s.note && <span className="chip amb" style={{ fontSize: 11, height: 'auto', padding: '2px 8px', whiteSpace: 'normal', alignSelf: 'flex-start' }}>Check: {s.note}</span>}
        </div>
      ))}
      {pending.length === 0 && decided.length === 0 && <span className="mut" style={{ fontSize: 12 }}>The model found nothing it could fill from this chat.</span>}

      {/* already decided: accepted, dismissed or failed */}
      {decided.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 12 }}>
          {decided.map((s) => (
            <span key={s.id} className="mut">
              <span className={`chip ${s.status === 'accepted' ? 'grn' : s.status === 'failed' ? 'red' : ''}`} style={{ fontSize: 10, height: 18, marginRight: 6 }}>{s.status}</span>
              {s.label}: {show(s)}{s.error ? ` · ${s.error}` : ''}
            </span>
          ))}
        </div>
      )}

      {/* values the schema refused, shown so they are reported instead of silently lost */}
      {run.exceptions.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: 10, border: '1px solid var(--red)', borderRadius: 8 }}>
          <div className="lbl" style={{ color: 'var(--red)' }}>Did not fit the schema · {run.exceptions.length}</div>
          {run.exceptions.map((e, i) => (
            <div key={i} style={{ fontSize: 12, display: 'flex', flexDirection: 'column', gap: 2 }}>
              <span><b style={{ fontWeight: 600 }}>{e.field ?? e.scope}</b>{e.value != null && <> = {shown(e.value)}</>} <span className="chip" style={{ fontSize: 10, height: 18 }}>{e.code}</span></span>
              <span className="mut">{e.reason}{e.evidence ? ` · “${e.evidence}”` : ''}</span>
            </div>
          ))}
        </div>
      )}

      {/* fields the chat did not mention: what to ask the customer next */}
      {missingNames.length > 0 && (
        <div style={{ fontSize: 12 }}>
          <button type="button" className="btn gh sm" onClick={() => setMissing((m) => !m)}>{missing ? 'Hide' : 'Show'} fields the chat did not cover ({missingNames.length})</button>
          {missing && <p className="mut" style={{ margin: '6px 0 0' }}>{missingNames.join(', ')}</p>}
        </div>
      )}
    </div>
  );
}

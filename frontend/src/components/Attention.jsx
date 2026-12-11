import { useState } from 'react';
import { fromInput } from './FieldControl.jsx';
import { toRupees } from '../lib/format.js';

const WHY = {
  unmapped: 'No field for this', unassigned: 'Which product?', conflict: 'A second value', bad_item: 'Product not on the lead',
  invalid_value: 'Outside the field\'s limits', unknown_field: 'Unknown field', not_used: 'This brand does not ask for it', mixed_currency: 'Another currency', visit_location: 'Where they are now',
};

/**
 * What the chat said that did not fit: each entry is put in a field (and product) by a person, or dismissed.
 * list from GET /leads/:id/attention; fields = the brand's lead layout; onResolve(entryId, body).
 */
export default function Attention({ list, fields, items, busy, onResolve }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {list.map((e) => <Entry key={e.id} e={e} fields={fields} items={items} busy={busy} onResolve={onResolve} />)}
    </div>
  );
}

function Entry({ e, fields, items, busy, onResolve }) {
  const [field, setField] = useState(fields.some((f) => f.key === e.field) ? e.field : '');
  const [item, setItem] = useState(e.item_id ?? (items.length === 1 ? items[0].id : ''));
  const [raw, setRaw] = useState(e.code === 'unmapped' || e.value == null ? '' : String(e.type === 'currency' && typeof e.value === 'number' ? toRupees(e.value) : e.value));
  const def = fields.find((f) => f.key === field);
  const needsItem = def?.scope === 'item';
  const ready = def && raw.trim() !== '' && (!needsItem || item);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12, padding: 8, border: '1px solid var(--ln2)', borderRadius: 8 }}>
      <span style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
        <span className="chip amb" style={{ fontSize: 11, height: 18 }}>{WHY[e.code] ?? e.code}</span>
        {e.label && <b style={{ fontWeight: 600 }}>{e.label}</b>}
        {e.value != null && <span>{e.type === 'currency' && typeof e.value === 'number' ? `₹${toRupees(e.value)}` : String(e.value)}</span>}
      </span>
      <span className="mut">{e.reason}{e.note ? ` · ${e.note}` : ''}</span>
      {(e.message || e.evidence) && <span className="mut" style={{ fontStyle: 'italic' }}>“{e.message ?? e.evidence}”</span>}
      <span style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
        <select className="inp" aria-label="Field" value={field} onChange={(x) => setField(x.target.value)} style={{ height: 28, fontSize: 12 }}>
          <option value="">Put it in…</option>
          {fields.map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}
        </select>
        {needsItem && (
          <select className="inp" aria-label="Product" value={item} onChange={(x) => setItem(x.target.value)} style={{ height: 28, fontSize: 12 }}>
            <option value="">Which product…</option>
            {items.map((i) => <option key={i.id} value={i.id}>{i.product}</option>)}
          </select>
        )}
        {def?.options
          ? <select className="inp" aria-label="Value" value={raw} onChange={(x) => setRaw(x.target.value)} style={{ height: 28, fontSize: 12 }}><option value="">Value…</option>{def.options.map((o) => <option key={o}>{o}</option>)}</select>
          : <input className="inp" aria-label="Value" value={raw} onChange={(x) => setRaw(x.target.value)} placeholder={def?.type === 'currency' ? 'Amount in rupees' : 'Value'} style={{ height: 28, fontSize: 12, width: 140 }} />}
        <button type="button" className="btn sm" disabled={busy || !ready} onClick={() => onResolve(e.id, { action: 'apply', field, item_id: needsItem ? item : undefined, value: fromInput(def, raw) })}>Save</button>
        <button type="button" className="btn gh sm" disabled={busy} onClick={() => onResolve(e.id, { action: 'dismiss' })}>Dismiss</button>
      </span>
    </div>
  );
}

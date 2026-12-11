import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import Icon from '../lib/Icon.jsx';
import { Button, FieldRow, GlassPanel } from '../components/ui.jsx';
import { readExport } from '../components/ChatTools.jsx';
import { api } from '../api/index.js';
import { useApp } from '../context/AppContext.jsx';
import { showSugg } from '../lib/inbox.js';
import { phone } from '../lib/format.js';

// Suggestions that fill an input on the form; the rest are kept in the "From the chat" list and saved with the lead
const CLIENT_KEY = { client_name: 'name', email: 'email', city: 'city', customer_type: 'customer_type' };
const keyOf = (s) => `${s.scope}|${s.field}`;
// a product suggestion shows its name first, then what the chat said about it
const shown = (s) => (s.scope === 'new_item' ? [s.value.product, showSugg(s).replace(/^× 1$/, '')].filter(Boolean).join(' · ') : showSugg(s));

/** New lead: paste or upload the chat and Stitch fills the form, or type it in. Only the number is needed. */
export default function AddLead() {
  const nav = useNavigate();
  const { brands, brand: current, say, refreshSummary } = useApp();
  const [brandId, setBrandId] = useState(current !== 'ALL' ? current : brands.length === 1 ? brands[0].id : '');
  const [fieldKeys, setFieldKeys] = useState([]);
  const [products, setProducts] = useState([]);
  const [client, setClient] = useState({ phone: '', name: '', city: '' });
  const [needed, setNeeded] = useState('');
  const [looking, setLooking] = useState('');
  const [chat, setChat] = useState('');
  const [read, setRead] = useState(null);                 // { suggestions, customer_wrote } from the last "Fill the form"
  const [decided, setDecided] = useState({});             // suggestion key -> 'added' | 'skipped'
  const [reading, setReading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [dup, setDup] = useState(null);
  const [error, setError] = useState(null);
  const file = useRef();

  useEffect(() => {
    setFieldKeys([]); setProducts([]); setRead(null); setDecided({});
    if (!brandId) return;
    api.brandFields(brandId).then((d) => setFieldKeys(d.fields.filter((f) => f.active !== false).map((f) => f.key))).catch((e) => say(e.message));
    api.products(brandId).then(setProducts).catch(() => {});
  }, [brandId, say]);

  // "Needed by" is the delivery deadline, or the event date for a brand that does not use one
  const neededKey = fieldKeys.includes('delivery_deadline') || !fieldKeys.includes('event_date') ? 'delivery_deadline' : 'event_date';
  const labelOf = (s) => (s.scope === 'new_item' ? 'Looking for' : formOf(s) === 'needed' ? 'Needed by' : s.label);
  const formOf = (s) => (s.scope === 'client' && (s.field === 'client_name' || s.field === 'city') ? 'client' : s.scope === 'new_item' ? 'item' : s.scope === 'lead' && s.field === neededKey ? 'needed' : null);

  const fill = async (text = chat) => {
    if (!brandId) { setError('Choose the brand first, so Stitch knows which fields to look for'); return; }
    if (!text.trim()) return;
    setReading(true); setError(null);
    try {
      const r = await api.readChat({ brand_id: brandId, text });
      setRead(r); setDecided({});
      setClient((c) => ({ ...c, phone: c.phone || phone(r.customer.phone ?? '') || '', name: c.name || r.customer.name || '' }));
      say(r.suggestions.length ? `Stitch found ${r.suggestions.length} detail${r.suggestions.length === 1 ? '' : 's'}: check them on the right` : 'Nothing to fill in from this chat');
    } catch (e) { setError(e.message); } finally { setReading(false); }
  };
  const upload = async (f) => {
    if (!f) return;
    try { const text = await readExport(f); setChat(text); await fill(text); } catch (e) { setError(e.message); }
  };

  const decide = (s, how) => {
    setDecided((d) => ({ ...d, [keyOf(s)]: how }));
    if (how !== 'added') return;
    const to = formOf(s);
    if (to === 'client') setClient((c) => ({ ...c, [CLIENT_KEY[s.field]]: String(s.value) }));
    if (to === 'needed') setNeeded(s.value);
    if (to === 'item') setLooking(s.value.product);
  };
  const pending = (read?.suggestions ?? []).filter((s) => !decided[keyOf(s)]);
  const added = (read?.suggestions ?? []).filter((s) => decided[keyOf(s)] === 'added');
  const kept = added.filter((s) => !formOf(s));            // added and not shown in an input

  const submit = async (confirmNew = false) => {
    setBusy(true); setError(null);
    const item = added.find((s) => s.scope === 'new_item' && s.value.product === looking.trim())?.value;
    const match = products.find((p) => p.name.toLowerCase() === looking.trim().toLowerCase());
    const body = {
      brand_id: brandId, confirm_new_purchase: confirmNew || undefined, intake_method: read ? 'Chat export' : undefined,
      client: Object.fromEntries(Object.entries({
        ...Object.fromEntries(kept.filter((s) => s.scope === 'client' && CLIENT_KEY[s.field]).map((s) => [CLIENT_KEY[s.field], s.value])),
        ...client, ...(read?.customer_wrote ? { whatsapp_consent: 'Yes' } : {}),                    // the customer wrote first
      }).filter(([, v]) => v !== '' && v != null)),
      fields: { ...Object.fromEntries(kept.filter((s) => s.scope === 'lead').map((s) => [s.field, s.value])), ...(needed ? { [neededKey]: needed } : {}) },
      items: item ? [item] : match ? [{ product_id: match.id }] : looking.trim() ? [{ product: looking.trim() }] : [],
    };
    try {
      const lead = await api.createLead(body);
      refreshSummary();
      say(lead.warnings?.length ? `${lead.lead_no} created. ${lead.warnings.join(' ')}` : `${lead.lead_no} created`);
      nav(`/leads/${lead.id}`);
    } catch (e) {
      if (e.code === 'open_lead_exists') setDup(e); else setError(e.message);
    } finally { setBusy(false); }
  };

  const set = (k) => (e) => setClient({ ...client, [k]: e.target.value });
  return (
    <div className="leads nl">
      <header className="phd gp phd-panel">
        <div className="phd-t">
          <h1 className="ttl">New lead</h1>
          <p className="mut">Paste the chat or type what the customer said. Anything missing becomes a follow-up.</p>
        </div>
        <div className="phd-tools"><Button to="/leads">Cancel</Button></div>
      </header>

      <div className="nl-grid">
        <GlassPanel className="nl-card">
          <h2 className="nl-h">Start from a chat</h2>
          <p className="mut nl-sub">Paste messages or drop a WhatsApp export. Stitch fills the form, and you check it.</p>
          <textarea className="inp nl-chat" placeholder="Paste the WhatsApp messages here…" value={chat} onChange={(e) => setChat(e.target.value)} aria-label="Pasted chat"
            onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); upload(e.dataTransfer.files?.[0]); }} />
          <div className="nl-btns">
            <Button variant="primary" disabled={reading || !chat.trim()} onClick={() => fill()}>{reading ? 'Reading…' : 'Fill the form'}</Button>
            <Button disabled={reading} onClick={() => file.current?.click()}>Upload export</Button>
            <input ref={file} type="file" accept=".txt,.zip,text/plain,application/zip" hidden onChange={(e) => { upload(e.target.files?.[0]); e.target.value = ''; }} />
          </div>
        </GlassPanel>

        <GlassPanel className="nl-card nl-form">
          <span className="lbl">Brand</span>
          <div className="nl-brands">
            {brands.map((b) => <button key={b.id} type="button" className={`btn${b.id === brandId ? ' pri' : ''}`} aria-pressed={b.id === brandId} onClick={() => setBrandId(b.id)}>{b.name}</button>)}
          </div>

          <span className="lbl">Customer</span>
          <div className="nl-two">
            <label><span>WhatsApp number <b className="nl-req">*</b></span><input className="inp" placeholder="+91 98765 43210" value={client.phone} onChange={set('phone')} inputMode="tel" /></label>
            <label>Name<input className="inp" placeholder="Optional" value={client.name} onChange={set('name')} /></label>
            <label>City<input className="inp" placeholder="Optional" value={client.city} onChange={set('city')} /></label>
            <label>Needed by<input className="inp" type="date" value={needed} onChange={(e) => setNeeded(e.target.value)} /></label>
          </div>

          <span className="lbl">Looking for</span>
          <div className="nl-search">
            <Icon name="search" className="mut" />
            <input className="inp" list="nl-products" placeholder={brandId ? 'Search the catalogue or type a product' : 'Choose the brand first'} value={looking} onChange={(e) => setLooking(e.target.value)} disabled={!brandId} />
            <datalist id="nl-products">{products.map((p) => <option key={p.id} value={p.name} />)}</datalist>
          </div>

          {(pending.length > 0 || kept.length > 0) && (
            <div className="nl-found">
              <div className="nl-found-h">
                <span className="lbl">From the chat</span>
                {pending.length > 1 && <button type="button" className="lnk" onClick={() => pending.forEach((s) => decide(s, 'added'))}>Add all</button>}
              </div>
              {pending.map((s) => (
                <FieldRow key={keyOf(s)} label={labelOf(s)} picked tip={s.evidence ? `“${s.evidence}”` : undefined}
                  aside={<>
                    <button type="button" className="ic-btn ok" aria-label={`Add ${labelOf(s)}`} title="Add" onClick={() => decide(s, 'added')}><Icon name="check" /></button>
                    <button type="button" className="ic-btn" aria-label={`Skip ${labelOf(s)}`} title="Skip" onClick={() => decide(s, 'skipped')}><Icon name="x" /></button>
                  </>}>
                  {shown(s)}
                </FieldRow>
              ))}
              {kept.map((s) => (
                <FieldRow key={keyOf(s)} label={labelOf(s)}
                  aside={<button type="button" className="ic-btn" aria-label={`Remove ${s.label}`} title="Remove" onClick={() => setDecided((d) => ({ ...d, [keyOf(s)]: 'skipped' }))}><Icon name="x" /></button>}>
                  {shown(s)}
                </FieldRow>
              ))}
            </div>
          )}

          {dup && (
            <div className="nl-dup">
              <span>{dup.message}</span>
              <span className="nl-btns">
                <Link className="btn sm" to={`/leads/${dup.lead_id}`}>Open {dup.lead_no}</Link>
                <Button small variant="primary" onClick={() => { setDup(null); submit(true); }}>It's a separate purchase: create it</Button>
              </span>
            </div>
          )}
          {error && <span className="chip red nl-err">{error}</span>}

          <div className="nl-foot">
            <span className="mut">Only the number is needed. You can save now and fill the rest later.</span>
            <Button variant="primary" disabled={busy || !brandId || !client.phone.trim()} onClick={() => submit(false)}>{busy ? 'Saving…' : 'Create lead'}</Button>
          </div>
        </GlassPanel>
      </div>
    </div>
  );
}

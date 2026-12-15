import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import Icon from '../lib/Icon.jsx';
import { Button, GlassPanel, SOFT } from '../components/ui.jsx';
import { api } from '../api/index.js';
import { useApp } from '../context/AppContext.jsx';
import { ago, inr, label, toPaise, toRupees } from '../lib/format.js';
import { who } from '../lib/inbox.js';

// a soft photo placeholder, the same tint for the same product
const tint = (name = '') => SOFT[[...name].reduce((a, c) => a + c.charCodeAt(0), 0) % SOFT.length];
const asked = (n) => (n ? `Asked about in ${n} chat${n === 1 ? '' : 's'} this month` : 'Not asked about this month');

function Photo({ p, className = '' }) {
  const [bg, fg] = tint(p.name);
  return p.images?.[0]
    ? <img className={`pr-photo ${className}`} src={p.images[0]} alt={p.name} loading="lazy" />
    : <div className={`pr-photo none ${className}`} style={{ background: bg, color: fg }}><span>{p.category ? label(p.category) : 'No photo yet'}</span></div>;
}

/** One product: photos, price, sizes, lead time, and the latest chats that asked about it. Hand-added ones can be edited here. */
function ProductDrawer({ p, brandName, canEdit, onEdit, onActive, onClose }) {
  const { say } = useApp();
  const [chats, setChats] = useState(null);
  useEffect(() => { setChats(null); api.productChats(p.id).then(setChats).catch((e) => say(e.message)); }, [p.id, say]);
  useEffect(() => { const k = (e) => e.key === 'Escape' && onClose(); window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k); }, [onClose]);
  return (
    <>
      <div className="scrim" onClick={onClose} />
      <aside className="drawer pr-drawer" aria-label={p.name}>
        <div className="pr-dhead">
          <span className="mut">{brandName}{p.sku ? ` · ${p.sku}` : ''}</span>
          <button type="button" className="btn gh sm" onClick={onClose}>Close <span className="kbd">Esc</span></button>
        </div>
        <div className="pr-dbody">
          <div className="pr-photos">{(p.images?.length ? p.images : [null]).map((src, i) => (src ? <img key={src} src={src} alt={`${p.name} ${i + 1}`} /> : <Photo key="none" p={p} />))}</div>
          <h2>{p.name}</h2>
          <div className="pr-facts">
            <span><small>Price</small><b>{p.base_price != null ? inr(p.base_price) : '—'}</b></span>
            <span><small>Made to order</small><b>{p.lead_time_days != null ? `${p.lead_time_days} days` : '—'}</b></span>
            {p.category && <span><small>Type</small><b>{label(p.category)}</b></span>}
          </div>
          <div className="pr-sec">
            <span className="lbl">Sizes</span>
            {p.sizes?.length ? <div className="pr-sizes">{p.sizes.map((s) => <span key={s} className="chip">{s}</span>)}</div> : <span className="mut">{p.shopify ? 'No size option on the website' : 'Not set'}</span>}
          </div>
          <div className="pr-sec">
            <span className="lbl">Recent chats that asked about it</span>
            {!chats && <span className="mut">Loading…</span>}
            {chats?.length === 0 && <span className="mut">No chat has asked about it yet.</span>}
            {chats?.map((c) => (
              <Link key={c.conversation_id} className="pr-chat" to={`/chats/${c.conversation_id}`}>
                <b>{who(c.client).name}</b><span className="mut">{ago(c.at)}</span>
                {c.evidence && <q>{c.evidence}</q>}
              </Link>
            ))}
          </div>
          <div className="pr-acts">
            {p.url && <a className="btn" href={p.url} target="_blank" rel="noreferrer">Open on website</a>}
            {canEdit && !p.shopify && <button type="button" className="btn" onClick={onEdit}>Edit</button>}
            {canEdit && !p.shopify && (p.active
              ? <button type="button" className="btn gh" onClick={() => window.confirm(`Switch off ${p.name}? It disappears from the pickers; existing leads and orders keep it.`) && onActive(false)}>Switch off</button>
              : <button type="button" className="btn" onClick={() => onActive(true)}>Switch on</button>)}
            {p.shopify && <span className="faint pr-note">Comes from the website: change it there and sync.</span>}
          </div>
        </div>
      </aside>
    </>
  );
}

/** Products: each brand's catalogue as a photo grid, the one Stitch matches chats against. */
export default function Products() {
  const { brand, setBrand, brands, brandById, user, say, reloadMe } = useApp();
  const canEdit = ['admin', 'pod_lead'].includes(user?.role);
  const [loop, setLoop] = useState(null);                 // Loop's brands (admin), null = Loop not connected
  useEffect(() => { if (user?.role === 'admin') api.loopBrands().then((r) => setLoop(r.brands)).catch(() => setLoop(null)); }, [user?.role]);
  // where this brand's products come from: one of Loop's brands, picked here
  const setLoopBrand = async (v) => {
    try { await api.updateBrand(brand, { loop_brand: v || null }); await reloadMe(); say(v ? 'Saved. Press Sync from website to fetch the products now, or wait for the daily sync.' : 'Loop switched off for this brand'); } catch (e) { say(e.message); }
  };
  const [rows, setRows] = useState(null);
  const [q, setQ] = useState('');
  const [cat, setCat] = useState(null);
  const [inactive, setInactive] = useState(false);        // also list the switched-off products
  const [form, setForm] = useState(null);                 // the add / edit box: null = closed
  const [open, setOpen] = useState(null);                 // the product in the drawer
  const [syncing, setSyncing] = useState(false);
  const [result, setResult] = useState(null);             // what the last sync did, per brand

  const load = useCallback(() => api.productList({ brand: brand === 'ALL' ? undefined : brand, q: q.trim() || undefined, active: inactive ? 'all' : undefined })
    .then(setRows).catch((e) => say(e.message)), [brand, q, inactive, say]);
  useEffect(() => { const t = setTimeout(load, 200); return () => clearTimeout(t); }, [load]);   // short pause while typing in the search box
  useEffect(() => { setResult(null); setForm(null); setCat(null); }, [brand]);

  const cats = useMemo(() => [...new Set((rows ?? []).map((p) => p.category).filter(Boolean))].sort((a, b) => a.localeCompare(b)), [rows]);
  const visible = (rows ?? []).filter((p) => !cat || p.category === cat);
  const current = open && (rows ?? []).find((p) => p.id === open);

  const openAdd = () => { setOpen(null); setForm({ brand_id: brand === 'ALL' ? '' : brand, sku: '', name: '', category: '', price: '', lead: '', sizes: '' }); };
  const openEdit = (p) => { setOpen(null); setForm({ id: p.id, brand_id: p.brand_id, sku: p.sku, name: p.name, category: p.category ?? '', price: toRupees(p.base_price), lead: p.lead_time_days ?? '', sizes: (p.sizes ?? []).join(', ') }); };
  const save = async () => {
    const price = toPaise(form.price);
    if (Number.isNaN(price)) { say('Enter the price in rupees, e.g. 95000'); return; }
    const body = { sku: form.sku, name: form.name, category: form.category.trim() || null, base_price: price, lead_time_days: form.lead === '' ? null : Number(form.lead), sizes: form.sizes.split(',').map((s) => s.trim()).filter(Boolean) };
    try {
      if (form.id) await api.updateProduct(form.id, body); else await api.createProduct({ brand_id: form.brand_id, ...body });
      say(form.id ? `${form.name} saved` : `${form.name} added`);
      setForm(null); load();
    } catch (e) { say(e.message); }
  };
  // Products are switched off, never deleted, so old leads and orders keep pointing at them.
  const setActive = async (p, active) => { try { await api.updateProduct(p.id, { active }); say(active ? `${p.name} is back` : `${p.name} switched off`); load(); } catch (e) { say(e.message); } };
  // each brand has its own store: one brand, or every brand in turn
  const sync = async () => {
    setSyncing(true); setResult(null);
    const out = [];
    for (const b of brand === 'ALL' ? brands : brands.filter((x) => x.id === brand)) {
      try { out.push({ brand: b.name, ...(await api.syncProducts(b.id)) }); } catch (e) { out.push({ brand: b.name, error: e.code === 'shopify_not_connected' ? 'website not connected yet' : e.message }); }
    }
    setResult(out); setSyncing(false); load();
  };
  const empty = rows && rows.length === 0 && !q.trim() && !inactive;

  return (
    <div className="leads products">
      <header className="phd gp phd-panel">
        <div className="phd-t">
          <h1 className="ttl">Products</h1>
          <p className="mut">The catalogue Stitch matches chats against · synced from each brand's website</p>
        </div>
        <div className="phd-tools">
          <div className="srch">
            <Icon name="search" className="mut" style={{ position: 'absolute', left: 12 }} />
            <input data-search className="inp" aria-label="Search products" placeholder="Search products" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && (setQ(''), e.target.blur())} />
          </div>
          {canEdit && <Button disabled={syncing} onClick={sync}>{syncing ? 'Syncing…' : 'Sync from website'}</Button>}
          {canEdit && <Button variant="primary" icon="plus" onClick={openAdd}>Add product</Button>}
        </div>
      </header>

      {rows && <div className="lbar">
        <div className="seg gp" role="tablist" aria-label="Brand">
          {[{ id: 'ALL', name: 'All brands' }, ...brands].map((b) => <button key={b.id} type="button" role="tab" aria-selected={brand === b.id} className={brand === b.id ? 'on' : ''} onClick={() => setBrand(b.id)}>{b.name}</button>)}
        </div>
        {canEdit && <button type="button" className={`chip${inactive ? ' blu' : ''}`} aria-pressed={inactive} title="Switched-off products are kept but Stitch no longer matches chats against them" onClick={() => setInactive((x) => !x)}>{inactive ? 'Showing switched-off' : 'Show switched-off'}</button>}
        {loop && brand !== 'ALL' && (
          <select className="inp set-sel" aria-label="Products come from (Loop)" title="Which of Loop's brands this brand's products come from" value={brandById(brand)?.loop_brand ?? ''} onChange={(e) => setLoopBrand(e.target.value)} style={{ height: 36 }}>
            <option value="">Loop: not connected</option>
            {loop.map((b) => <option key={b.id} value={b.id}>Loop: {b.name}</option>)}
          </select>
        )}
        <span style={{ flexGrow: 1 }} />
        {cats.length > 0 && (
          <div className="bpills" role="group" aria-label="Type">
            {[null, ...cats].map((c) => <button key={c ?? 'all'} type="button" className={cat === c ? 'on' : ''} onClick={() => setCat(c)}>{c ? label(c) : 'All'}</button>)}
          </div>
        )}
      </div>}

      {empty && (
        <GlassPanel className="pr-empty">
          <Icon name="tag" />
          <b>Connect a brand website to import products</b>
          <span className="mut">Stitch matches what customers ask about against this catalogue. Sync each brand's store, or add products by hand.</span>
          {canEdit && <div className="pr-acts"><Button variant="primary" disabled={syncing} onClick={sync}>{syncing ? 'Syncing…' : 'Sync from website'}</Button><Button onClick={openAdd}>Add by hand</Button></div>}
        </GlassPanel>
      )}

      {result && (
        <GlassPanel className="pr-box">
          <span className="lbl">Sync from website</span>
          {result.map((r) => (
            <div key={r.brand} className="pr-sync">
              <b>{r.brand}</b>
              {r.error ? <span className="mut">{r.error}</span> : <span>{r.created} added · {r.updated} updated · {r.unchanged} unchanged · {r.deactivated} switched off{r.linked ? ` · ${r.linked} lead products linked` : ''}</span>}
              {r.exceptions?.length > 0 && (
                <details>
                  <summary className="mut">{r.exceptions.length} skipped</summary>
                  {r.exceptions.map((e, i) => <span key={i} className="mut pr-exc">{e.title || e.shopify_id}{e.sku ? ` (${e.sku})` : ''}: {e.reason}</span>)}
                </details>
              )}
            </div>
          ))}
        </GlassPanel>
      )}

      {form && (
        <GlassPanel className="pr-box pr-form">
          <span className="lbl" style={{ gridColumn: '1 / -1' }}>{form.id ? 'Edit product' : 'Add product'}</span>
          {!form.id && (<>
            <span className="mut">Brand</span>
            <select className="inp" value={form.brand_id} onChange={(e) => setForm({ ...form, brand_id: e.target.value })}>
              <option value="">Which brand?</option>{brands.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          </>)}
          <span className="mut">SKU</span><input className="inp" value={form.sku} onChange={(e) => setForm({ ...form, sku: e.target.value })} placeholder="e.g. NA-LEH-030" />
          <span className="mut">Name</span><input className="inp" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="e.g. Bridal lehenga · emerald" />
          <span className="mut">Type</span><input className="inp" value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })} placeholder="e.g. Lehenga" />
          <span className="mut">Price (₹)</span><input className="inp" value={form.price} onChange={(e) => setForm({ ...form, price: e.target.value })} placeholder="e.g. 210000" />
          <span className="mut">Made to order in (days)</span><input className="inp" value={form.lead} onChange={(e) => setForm({ ...form, lead: e.target.value })} placeholder="e.g. 45" />
          <span className="mut">Sizes</span><input className="inp" value={form.sizes} onChange={(e) => setForm({ ...form, sizes: e.target.value })} placeholder="e.g. XS, S, M, L, Made to measure" />
          <span />
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="btn pri" disabled={!form.sku.trim() || !form.name.trim() || (!form.id && !form.brand_id)} onClick={save}>Save</button>
            <button type="button" className="btn gh" onClick={() => setForm(null)}>Cancel</button>
          </div>
        </GlassPanel>
      )}

      {!empty && (
        <div className="pr-grid">
          {visible.map((p) => (
            <button key={p.id} type="button" className={`gp pr-card${p.active ? '' : ' off'}`} onClick={() => setOpen(p.id)}>
              <Photo p={p} />
              <b className="pr-name">{p.name}</b>
              <span className="pr-line"><span className="mut">{brandById(p.brand_id)?.name ?? '—'}</span><b>{p.base_price != null ? inr(p.base_price) : ''}</b></span>
              <span className="pr-asked" title={p.active ? undefined : 'Not matched against chats'}>{p.active ? asked(p.asked) : 'Switched off · not matched'}</span>
            </button>
          ))}
          {rows && visible.length === 0 && <span className="mut">No products match.</span>}
        </div>
      )}

      {current && <ProductDrawer p={current} brandName={brandById(current.brand_id)?.name ?? ''} canEdit={canEdit} onClose={() => setOpen(null)}
        onEdit={() => openEdit(current)} onActive={(v) => setActive(current, v)} />}
    </div>
  );
}

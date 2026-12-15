import { useEffect, useMemo, useRef, useState } from 'react';
import { inr } from '../lib/format.js';

// a small picture: Shopify's image server resizes on request
const thumb = (url) => (url && /cdn\.shopify\.com/.test(url) ? `${url}${url.includes('?') ? '&' : '?'}width=96` : url);
const SHOWN = 50;

/**
 * Search the brand's catalogue by name, SKU or handle, with pictures, like Shopify's product search.
 * Typing a name that is not in the list adds it as a product not from the catalogue.
 * value = { product_id, product }; onChange gets the same shape.
 */
export default function ProductPicker({ products, value, onChange, autoFocus = true }) {
  const picked = value?.product_id ? products.find((p) => p.id === value.product_id) : null;
  const [q, setQ] = useState(picked?.name ?? value?.product ?? '');
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState(0);
  const ref = useRef(null), list = useRef(null);

  const hits = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    if (picked && q === picked.name) return products.slice(0, SHOWN);
    return products.filter((p) => { const hay = `${p.name} ${p.sku ?? ''} ${p.handle ?? ''}`.toLowerCase(); return words.every((w) => hay.includes(w)); }).slice(0, SHOWN);
  }, [q, products, picked]);
  const free = q.trim() && !hits.some((p) => p.name.toLowerCase() === q.trim().toLowerCase());
  const rows = [...hits, ...(free ? [{ free: true }] : [])];            // products first: Enter takes the best match

  useEffect(() => {
    if (!open) return undefined;
    const close = (e) => { if (!ref.current?.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);
  useEffect(() => { list.current?.querySelector('.on')?.scrollIntoView({ block: 'nearest' }); }, [at]);

  const pick = (r) => {
    if (r.free) onChange({ product_id: null, product: q.trim() });
    else { onChange({ product_id: r.id, product: '' }); setQ(r.name); }
    setOpen(false);
  };
  const onKey = (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); setAt((i) => Math.min(i + 1, rows.length - 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setAt((i) => Math.max(i - 1, 0)); }
    else if (e.key === 'Enter' && open && rows[at]) { e.preventDefault(); pick(rows[at]); }
    else if (e.key === 'Escape') setOpen(false);
  };

  return (
    <div className="pp" ref={ref}>
      <div className="pp-in">
        {picked?.images?.[0] ? <img src={thumb(picked.images[0])} alt="" /> : <span className="pp-ic" aria-hidden="true">⌕</span>}
        <input className="inp" role="combobox" aria-expanded={open} aria-controls="pp-list" aria-label="Search products" autoFocus={autoFocus}
          placeholder={`Search ${products.length} products by name or SKU`} value={q}
          onChange={(e) => { setQ(e.target.value); setAt(0); setOpen(true); onChange({ product_id: null, product: e.target.value.trim() }); }}
          onFocus={() => setOpen(true)} onKeyDown={onKey} />
      </div>
      {open && rows.length > 0 && (
        <div className="menu pp-list" id="pp-list" role="listbox" ref={list}>
          {rows.map((r, i) => (r.free ? (
            <button key="free" type="button" role="option" aria-selected={i === at} className={`pp-row${i === at ? ' on' : ''}`} onMouseEnter={() => setAt(i)} onClick={() => pick(r)}>
              <span className="pp-ic" aria-hidden="true">+</span><span className="pp-t"><b>Add “{q.trim()}”</b><span className="mut">Not from the catalogue</span></span>
            </button>
          ) : (
            <button key={r.id} type="button" role="option" aria-selected={i === at} className={`pp-row${i === at ? ' on' : ''}`} onMouseEnter={() => setAt(i)} onClick={() => pick(r)}>
              {r.images?.[0] ? <img src={thumb(r.images[0])} alt="" loading="lazy" /> : <span className="pp-ic" aria-hidden="true" />}
              <span className="pp-t"><b>{r.name}</b><span className="mut">{[r.sku, r.sizes?.length ? `${r.sizes.length} sizes` : null].filter(Boolean).join(' · ')}</span></span>
              <span className="pp-p">{inr(r.base_price)}</span>
            </button>
          )))}
          {hits.length === SHOWN && <div className="pp-more mut">Showing the first {SHOWN}: type more to narrow it down</div>}
        </div>
      )}
    </div>
  );
}

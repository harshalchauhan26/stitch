import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import Icon from '../lib/Icon.jsx';
import Menu from './Menu.jsx';
import { api } from '../api/index.js';
import { useApp } from '../context/AppContext.jsx';
import { phone } from '../lib/format.js';
import { who } from '../lib/inbox.js';

export function BrandSwitch() {
  const { brand, setBrand, brands } = useApp();
  const opts = [{ value: 'ALL', label: 'All brands', code: 'ALL' }, ...brands.map((b) => ({ value: b.id, label: b.name, code: b.code }))];
  const cur = opts.find((b) => b.value === brand) ?? opts[0];
  return <Menu options={opts} value={brand} onChange={setBrand} align="right" trigger={<><span className="bd">{cur.code}</span>{cur.label}<Icon name="chevDown" small /></>} />;
}

/** Lead search. "/" anywhere focuses it (see Shell). */
export function SearchBox() {
  const [q, setQ] = useState('');
  const [results, setResults] = useState([]);
  const nav = useNavigate();
  const timer = useRef();
  useEffect(() => {
    clearTimeout(timer.current);
    if (q.trim().length < 2) { setResults([]); return undefined; }
    timer.current = setTimeout(() => api.leads({ q, limit: 8 }).then((r) => setResults(r.leads)).catch(() => setResults([])), 200);
    return () => clearTimeout(timer.current);
  }, [q]);
  return (
    <div className="srch">
      <Icon name="search" className="mut" style={{ position: 'absolute', left: 12 }} />
      <input data-search className="inp" aria-label="Search leads" placeholder="Search leads" value={q}
        onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && (setQ(''), e.target.blur())} />
      <span className="kbd" style={{ position: 'absolute', right: 10 }}>/</span>
      {results.length > 0 && (
        <div className="sres">
          {results.map((r) => (
            <a key={r.id} href={`/leads/${r.id}`} onClick={(e) => { e.preventDefault(); setQ(''); nav(`/leads/${r.id}`); }}>
              <span className="bd">{r.brand.code}</span><span style={{ fontWeight: 500 }}>{who(r.client).name}</span><span className="mut">{phone(r.client.phone)}</span>
              <span className="mut" style={{ fontSize: 12 }}>{r.lead_no} · {r.stage}</span>
            </a>
          ))}
        </div>
      )}
    </div>
  );
}

/** Top of every page: title on the left; brand, search and the page's own actions on the right. panel = in a glass panel. */
export default function PageHeader({ eyebrow, title, sub, actions, search = true, panel }) {
  return (
    <header className={`phd${panel ? ' gp phd-panel' : ''}`}>
      <div className="phd-t">
        {eyebrow && <span className="mut">{eyebrow}</span>}
        <h1 className="ttl">{title}</h1>
        {sub && <p className="mut">{sub}</p>}
      </div>
      <div className="phd-tools"><BrandSwitch />{search && <SearchBox />}{actions}</div>
    </header>
  );
}

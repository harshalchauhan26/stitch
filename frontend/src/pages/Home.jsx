import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import PageHeader from '../components/PageHeader.jsx';
import { Avatar, Button, GlassPanel, Pill } from '../components/ui.jsx';
import api from '../api/http.js';
import { useApp } from '../context/AppContext.jsx';
import HomeAnalytics from './HomeAnalytics.jsx';
import { MON, greeting, inr, parseDay, phone, plural, productName } from '../lib/format.js';
import { who } from '../lib/inbox.js';
import { useEvery } from '../lib/useEvery.js';

const DOW = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const TILES = [
  ['reply', 'Waiting for a reply', 'Open inbox', '/chats?show=reply'],
  ['details', 'Details to add', 'Review', '/chats?show=details'],
  ['due', 'Due this week', 'See dates', '/leads?due=week'],
  ['ready', 'Ready to dispatch', 'Dispatch', '/dispatches'],
];
const STATE = { at_risk: ['blocking', 'At risk'], on_track: ['ok', 'On track'], waiting: [undefined, 'Waiting'] };

const LEVEL = { high: ['blocking', 'High'], medium: ['missing', 'Medium'], low: [undefined, 'Low'] };
const HEAT = { hot: 'Hot lead', warm: 'Warm lead', qualified: 'Already bought' };
const money = (minor, cur) => (cur === 'INR' ? inr(minor) : (minor / 100).toLocaleString('en-IN', { style: 'currency', currency: cur, maximumFractionDigits: 0 }));
const left = (ts) => { const h = (Date.now() - new Date(ts)) / 36e5; return h < 1 ? 'under an hour' : h < 48 ? plural(Math.round(h), 'hour') : plural(Math.round(h / 24), 'day'); };
/** Why this lead is on the list, in one line: how long, how much, how close to buying. */
const why = (l) => [l.waiting ? `Waiting ${left(l.last_at)} for your reply` : `No message for ${left(l.last_at)}`, l.value ? money(l.value, l.currency) : null, HEAT[l.group]].filter(Boolean).join(' · ');

/** The default page: which leads to follow up first and what is due; admins also get the analytics per brand. */
export default function Home() {
  const { user, brand, brands, brandById, say } = useApp();
  const [d, setD] = useState(null);
  const [top, setTop] = useState(null);
  const brandNow = useRef(brand); brandNow.current = brand;               // a late answer for another brand is dropped
  const [params, setParams] = useSearchParams();
  const stats = user?.role === 'admin' && params.get('view') !== 'follow';
  useEffect(() => {
    if (stats) return undefined;
    let live = true; const q = { brand: brand === 'ALL' ? undefined : brand };
    setD(null);
    Promise.all([api.home(q), api.followUps(q)]).then(([h, f]) => { if (live) { setD(h); setTop(f); } }).catch((e) => live && say(e.message));
    return () => { live = false; };
  }, [brand, say, stats]);
  // live: new messages and replies reorder the list by themselves
  useEvery(() => {
    if (stats || !d) return;
    const q = { brand: brand === 'ALL' ? undefined : brand };
    Promise.all([api.home(q), api.followUps(q)]).then(([h, f]) => { if (brandNow.current === brand) { setD(h); setTop(f); } }).catch(() => {});
  });

  const now = new Date();
  const header = (
    <PageHeader panel search={false} title={`${greeting(now)}, ${user?.name?.split(' ')[0] ?? ''}`}
      sub={`${DOW[now.getDay()]} ${now.getDate()} ${MON[now.getMonth()]} · ${plural(brands.length, 'brand')} · ${stats ? 'how each brand is doing' : 'here is what needs you today'}`}
      actions={<>{user?.role === 'admin' && (
        <div className="seg" role="tablist" aria-label="Show">
          {[['', 'Analytics'], ['follow', 'Follow up']].map(([k, text]) => <button key={k} type="button" role="tab" aria-selected={stats === !k} className={stats === !k ? 'on' : ''} onClick={() => setParams(k ? { view: k } : {}, { replace: true })}>{text}</button>)}
        </div>)}<Button variant="primary" icon="plus" to="/leads/new">New lead</Button></>} />
  );
  if (stats) return <div className="home">{header}<HomeAnalytics /></div>;
  if (!d) return <div className="home">{header}<span className="mut">Loading…</span></div>;

  const brandName = (id) => brandById(id)?.name ?? '';
  const confirm = async (n) => {
    setD((x) => ({ ...x, needs: x.needs.filter((y) => y !== n) }));          // gone at once; back on error
    try { await api.updatePayment(n.payment_id, { status: 'received' }); say('Payment confirmed'); }
    catch (e) { setD((x) => ({ ...x, needs: [...x.needs, n] })); say(e.message); }
  };
  const pays = d.needs.filter((n) => n.kind === 'payment');
  const title = (client, brandId) => { const c = who(client); return <span><b>{c.name}</b> <span className="mut">· {[c.generic && phone(client?.phone), brandName(brandId)].filter(Boolean).join(' · ')}</span></span>; };

  return (
    <div className="home">
      {header}
      <div className="tiles">
        {TILES.map(([k, label, link, to]) => (
          <Link key={k} className="gp tile" to={to}>
            <span className="mut">{label}</span>
            <span className="tile-n">{d.counts[k]}</span>
            <span className="tile-l">{link} →</span>
          </Link>
        ))}
      </div>
      <div className="home-grid">
        <GlassPanel>
          <div className="ph-h"><h2>Follow up first</h2><span className="mut">{top.total > top.leads.length ? `Top ${top.leads.length} of ${top.total}` : plural(top.total, 'lead')}</span></div>
          <div className="home-list">
          {pays.map((n) => (
            <div key={n.payment_id} className="need">
              <Avatar name={who(n.client).name} label={who(n.client).label} />
              <span className="need-t">{title(n.client, n.brand_id)}<span className="mut need-r">Sent payment proof · {inr(n.amount)}{n.record_no ? ` for ${n.record_no}` : ''}</span></span>
              <Pill tone="ok">Payment</Pill>
              <Button small variant="primary" onClick={() => confirm(n)}>Confirm</Button>
            </div>
          ))}
          {top.leads.map((l) => (
            <div key={l.lead_id} className="need fu">
              <Avatar name={who(l.client).name} label={who(l.client).label} />
              <span className="need-t">{title(l.client, l.brand_id)}<span className="mut need-r" title={l.group_reason ?? undefined}>{why(l)}</span></span>
              <Pill tone={LEVEL[l.level][0]}>{LEVEL[l.level][1]}</Pill>
              <Button small to={`/chats/${l.conversation_id}?reply=1`}>{l.waiting ? 'Reply' : 'Follow up'}</Button>
            </div>
          ))}
          {pays.length + top.leads.length === 0 && <div className="need"><span /><Pill tone="ok" icon="check">Nobody to follow up right now</Pill></div>}
          </div>
          <p className="mut ha-foot">Order: longest left first, higher value first, and hot leads before warm ones. A customer waiting for your reply counts more.</p>
        </GlassPanel>
        <GlassPanel>
          <div className="ph-h"><h2>Due this week</h2></div>
          <div className="home-list">
          {d.due.map((x, i) => {
            const dt = parseDay(x.date); const [tone, text] = STATE[x.state];
            return (
              <Link key={i} className="due" to={x.link}>
                <span className="due-d"><small>{MON[dt.getMonth()].toUpperCase()}</small><b>{dt.getDate()}</b></span>
                <span className="need-t"><b className="due-t" title={`${productName(x.what)} · ${who(x.client).name}`}>{productName(x.what)} · {who(x.client).name}</b><span className="mut need-r">{brandName(x.brand_id)}</span></span>
                <Pill tone={tone}>{text}</Pill>
              </Link>
            );
          })}
          {d.due.length === 0 && <div className="due"><span /><span className="mut">Nothing due in the next 7 days</span></div>}
          </div>
        </GlassPanel>
      </div>
    </div>
  );
}

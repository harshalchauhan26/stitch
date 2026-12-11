import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import PageHeader from '../components/PageHeader.jsx';
import { Avatar, Button, GlassPanel, Pill } from '../components/ui.jsx';
import { api } from '../api/index.js';
import { useApp } from '../context/AppContext.jsx';
import { greeting, inr, phone, plural, productName, readable } from '../lib/format.js';
import { ask, openWhatsApp, who } from '../lib/inbox.js';

const DOW = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const day = (iso) => { const [y, m, d] = iso.slice(0, 10).split('-').map(Number); return new Date(y, m - 1, d); };

const TILES = [
  ['reply', 'Waiting for a reply', 'Open inbox', '/chats?show=reply'],
  ['details', 'Details to add', 'Review', '/chats?show=details'],
  ['due', 'Due this week', 'See dates', '/leads?due=week'],
  ['ready', 'Ready to dispatch', 'Dispatch', '/dispatches'],
];
const STATE = { at_risk: ['blocking', 'At risk'], on_track: ['ok', 'On track'], waiting: [undefined, 'Waiting'] };

/** Each needs-you row: the pill, the one-line reason and the one action. */
function row(n) {
  if (n.kind === 'reply') return { pill: ['reply', 'Needs a reply'], reason: readable(n.reason), act: 'Reply', to: `/chats/${n.conversation_id}?reply=1` };
  if (n.kind === 'details') return { pill: ['details', 'Details to add'], reason: 'New details from the chat to check', act: `Add ${plural(n.count, 'detail')}`, to: `/chats/${n.conversation_id}` };
  if (n.kind === 'payment') return { pill: ['ok', 'Payment'], reason: `Sent payment proof · ${inr(n.amount)}${n.record_no ? ` for ${n.record_no}` : ''}`, act: 'Confirm' };
  if (n.kind === 'visit') return { pill: ['ok', 'Store visit'], reason: 'Asked to visit the store', act: 'Open chat', to: `/chats/${n.conversation_id}` };
  const q = ask(n.gaps[0], null, []);
  return { pill: ['missing', 'Missing info'], reason: `No ${n.gaps.map((g) => g.label.toLowerCase()).join(', ')} yet`, act: q ? 'Ask' : 'Open chat', ask: q?.text, to: q ? undefined : `/chats/${n.conversation_id}` };
}

/** The default page: what needs you today, and what is due this week. */
export default function Home() {
  const nav = useNavigate();
  const { user, brand, brands, brandById, say } = useApp();
  const [d, setD] = useState(null);
  useEffect(() => {
    api.home({ brand: brand === 'ALL' ? undefined : brand }).then(setD).catch((e) => say(e.message));
  }, [brand, say]);

  const now = new Date();
  const header = (
    <PageHeader panel search={false} title={`${greeting(now)}, ${user?.name?.split(' ')[0] ?? ''}`}
      sub={`${DOW[now.getDay()]} ${now.getDate()} ${MON[now.getMonth()]} · ${plural(brands.length, 'brand')} · here is what needs you today`}
      actions={<Button variant="primary" icon="plus" to="/leads/new">New lead</Button>} />
  );
  if (!d) return <div className="home">{header}<span className="mut">Loading…</span></div>;

  const brandName = (id) => brandById(id)?.name ?? '';
  const confirm = async (n) => {
    setD((x) => ({ ...x, needs: x.needs.filter((y) => y !== n) }));          // gone at once; back on error
    try { await api.updatePayment(n.payment_id, { status: 'received' }); say('Payment confirmed'); }
    catch (e) { setD((x) => ({ ...x, needs: [...x.needs, n] })); say(e.message); }
  };
  const act = (n, r) => (n.kind === 'payment' ? confirm(n) : r.ask ? openWhatsApp(n.client?.phone, r.ask) : nav(r.to));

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
          <div className="ph-h"><h2>Needs you now</h2><span style={{ flexGrow: 1 }} /><Button variant="ghost" small to="/chats">See all</Button></div>
          <div className="home-list">
          {d.needs.map((n) => {
            const r = row(n); const c = who(n.client);
            return (
              <div key={`${n.kind}-${n.payment_id ?? n.conversation_id}`} className="need">
                <Avatar name={c.name} label={c.label} />
                <span className="need-t">
                  <span><b>{c.name}</b> <span className="mut">· {[c.generic && phone(n.client?.phone), brandName(n.brand_id)].filter(Boolean).join(' · ')}</span></span>
                  <span className="mut need-r">{r.reason}</span>
                </span>
                <Pill tone={r.pill[0]}>{r.pill[1]}</Pill>
                <Button small variant={n.kind === 'payment' ? 'primary' : 'secondary'} onClick={() => act(n, r)}>{r.act}</Button>
              </div>
            );
          })}
          {d.needs.length === 0 && <div className="need"><span /><Pill tone="ok" icon="check">Nothing waiting on you</Pill></div>}
          </div>
        </GlassPanel>
        <GlassPanel>
          <div className="ph-h"><h2>Due this week</h2></div>
          <div className="home-list">
          {d.due.map((x, i) => {
            const dt = day(x.date); const [tone, text] = STATE[x.state];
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

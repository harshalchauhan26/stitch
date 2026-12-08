import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { Link, Navigate } from 'react-router-dom';
import { api } from '../api/index.js';
import { useApp } from '../context/AppContext.jsx';
import Icon from '../lib/Icon.jsx';
import { ago, phone, plural } from '../lib/format.js';

// Live feed (admins): every call PayPerWA / Meta makes to the webhook, as it happens, and what Stitch did with it.
//   webhook called -> signature checked -> matched to a brand's number -> stored in the customer's chat -> AI reads the chat
// It polls GET /whatsapp/inbound every 3 seconds (the API keeps the raw calls, so nothing here is invented).
// A call for a channel no brand owns stays "unmatched": this page links the channel to a brand's number and replays those calls.
// Filters (search, brand, direction, status) and grouping (by brand or customer) work on what the API returned, in the browser.

const POLL_MS = 3000;

// one stored call -> what to show. PayPerWA calls carry an event name; Meta's do not.
function describe(row) {
  const p = row.payload ?? {}, d = p.data ?? {};
  if (typeof p.event === 'string') {
    const sent = p.event === 'message.sent';
    const received = p.event === 'message.received';
    const text = received ? String(d.content?.text ?? d.content ?? '') : sent ? String(d.text ?? d.caption ?? '') : '';
    return {
      kind: received ? 'in' : sent ? 'out' : 'other',
      label: received ? 'Received' : sent ? 'Sent' : p.event.replace('message.', ''),
      customer: received ? d.from : d.contactPhone ?? d.from ?? null,
      text: text || (received || sent ? `‹${d.type ?? 'message'}›` : ''),
      channel: d.channelId ?? null,
      at: p.timestamp ?? row.created_at,
    };
  }
  return { kind: 'other', label: 'WhatsApp call', customer: null, text: 'Meta-format call', channel: null, at: row.created_at };
}

const STATUS = {
  pending: { cls: 'amb', text: 'Processing…' },
  processed: { cls: 'grn', text: 'In a chat' },
  unmatched: { cls: 'red', text: 'Brand number not linked' },
  failed: { cls: 'red', text: 'Failed' },
};
// the status filter groups the four statuses into three buttons
const STATUS_GROUP = { processed: 'chat', pending: 'waiting', unmatched: 'waiting', failed: 'failed' };

function Step({ n, title, sub, count, on }) {
  return (
    <div className={`lv-step ${on ? 'on' : ''}`}>
      <span className="lv-dot">{on ? <Icon name="check" className="s" /> : n}</span>
      <b>{title}</b>
      <span className="m lv-count">{count}</span>
      <span className="mut" style={{ fontSize: 11 }}>{sub}</span>
    </div>
  );
}

// a row of buttons where one is on
function Seg({ value, onChange, options, label }) {
  return (
    <div className="seg" role="group" aria-label={label}>
      {options.map(([v, text]) => <button key={v} type="button" className={value === v ? 'on' : ''} aria-pressed={value === v} onClick={() => onChange(v)}>{text}</button>)}
    </div>
  );
}

// One webhook call as a WhatsApp bubble: the customer's messages on the left, the brand's own (typed on the phone) on the right.
// brand: the brand this call ended up with (or null); acct: that brand's WhatsApp number it came in on.
const day = (d) => {
  const t = new Date(), y = new Date(Date.now() - 864e5);
  return d.toDateString() === t.toDateString() ? 'Today' : d.toDateString() === y.toDateString() ? 'Yesterday' : d.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
};
function Bubble({ r, x, fresh, onRetry, onPick, onPlace, onRemove, accounts, brand, acct }) {
  const st = STATUS[r.status] ?? STATUS.pending;
  const [to, setTo] = useState('');                                 // the brand number an admin picks for a waiting phone reply
  const waiting = (r.status === 'unmatched' || r.status === 'failed') && !r.summary?.unmatched_channels?.length;
  const chat = r.summary?.conversations?.[0];
  const out = x.kind === 'out';
  const time = new Date(x.at).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
  const named = acct && acct.display_name && acct.display_name !== brand?.name ? acct.display_name + ' · ' : '';
  const me = brand ? brand.name + (acct ? ' · ' + named + phone(acct.phone) : '') : x.channel ? 'brand number not linked yet (' + x.channel.slice(0, 8) + '…)' : 'brand number';
  if (x.kind === 'other') return <div className="wa-note">{x.label}{x.customer ? ' · ' + phone(x.customer) : ''} · {time}</div>;
  const customer = x.customer ? phone(x.customer) : 'customer';
  // the number is a link: it opens this customer's conversation; with no chat yet it narrows the feed to that number
  const num = chat ? <Link className="wa-num" to={'/chats/' + chat} title="Open the conversation">{customer}</Link>
    : x.customer ? <button type="button" className="wa-num" onClick={() => onPick(x.customer)} title="Show only this number">{customer}</button> : customer;
  return (
    <div className={'wa-row ' + (out ? 'wa-out' : 'wa-in') + (fresh ? ' lv-fresh' : '')}>
      <div className="wa-meta">{out ? <>{me} <span className="th-arrow">→</span> {num}</> : <>{num} <span className="th-arrow">→</span> {me}</>}</div>
      <div className="wa-bubble">
        <span style={{ overflowWrap: 'anywhere' }}>{x.text}</span>
        <span className="wa-time">{time}<span className={'wa-tick ' + r.status}>{r.status === 'processed' ? '✓✓' : r.status === 'pending' ? '✓' : '!'}</span></span>
      </div>
      <div className="wa-foot">
        <span className={'chip ' + st.cls}>{st.text}</span>
        {chat && <Link to={'/chats/' + chat} className="btn sm">Open chat</Link>}
        {(r.status === 'unmatched' || r.status === 'failed') && <button type="button" className="btn gh sm" onClick={() => onRetry(r.id)}>Try again</button>}
        {r.status === 'unmatched' && !r.summary?.unmatched_channels?.length && <span className="mut" style={{ fontSize: 11 }}>{r.payload?.event === 'message.sent' ? 'a phone reply names no brand number: with more than one number linked it waits until this customer writes' : 'this brand number is not linked to a brand yet'}</span>}
        {waiting && r.payload?.event === 'message.sent' && accounts.length > 0 && (
          <>
            <select className="inp" aria-label="Brand number for this reply" value={to} onChange={(e) => setTo(e.target.value)} style={{ height: 28, fontSize: 12 }}>
              <option value="">Place on brand number…</option>{accounts.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}
            </select>
            <button type="button" className="btn sm" disabled={!to} onClick={() => onPlace(r.id, to)}>Place</button>
          </>
        )}
        {waiting && <button type="button" className="btn gh sm" onClick={() => { if (window.confirm('Remove this saved message? It will not be added to any chat.')) onRemove(r.id); }}>Remove</button>}
        {r.error && <span className="err-t">{r.error}</span>}
      </div>
    </div>
  );
}

// One customer number, WhatsApp-list style. Click it: that customer's gaps, a button to open the chat, and the messages.
function Customer({ g, brand, open, onToggle, children }) {
  const chat = g.items.find((e) => e.r.summary?.conversations?.[0])?.r.summary.conversations[0];
  const [leads, setLeads] = useState(null);                       // the customer's open leads with their gaps; fetched on first open
  const [msgs, setMsgs] = useState(false);
  useEffect(() => {
    if (!open || leads || !chat) return;
    api.chatLeads(chat).then((ls) => Promise.all(ls.map((l) => api.lead(l.id)))).then(setLeads).catch(() => setLeads([]));
  }, [open, leads, chat]);
  const last = g.items[0];
  const waiting = g.items.filter((e) => e.r.status !== 'processed').length;
  return (
    <div className="gp-lead">
      <div className="r wa-cust" role="button" tabIndex={0} aria-expanded={open} onClick={onToggle} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onToggle(); } }}>
        <span className="wa-avatar"><Icon name="chat" /></span>
        <span style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
          <span style={{ display: 'flex', gap: 6, alignItems: 'center' }}><b className="m" style={{ fontWeight: 600 }}>{g.key === 'unknown' ? 'Unknown customer' : phone(g.key)}</b>{brand && <span className="bd">{brand.code}</span>}{waiting > 0 && <span className="chip amb" style={{ height: 20, fontSize: 11 }}>{waiting} waiting</span>}</span>
          <span className="mut" style={{ fontSize: 12, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{last.x.kind === 'out' ? 'You: ' : ''}{last.x.text}</span>
        </span>
        <span className="mut" style={{ fontSize: 11, textAlign: 'right' }}>{ago(last.x.at)}<br />{plural(g.items.length, 'message')}</span>
        <span className="mut"><Icon name={open ? 'up' : 'down'} /></span>
      </div>
      {open && (
        <div className="gp-list">
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {chat ? <Link to={'/chats/' + chat} className="btn sm">View chat</Link> : <span className="mut" style={{ fontSize: 12 }}>No chat yet for this number.</span>}
            <button type="button" className="btn gh sm" onClick={() => setMsgs((v) => !v)}>{msgs ? 'Hide messages' : 'Show messages'}</button>
          </div>
          {chat && !leads && <span className="mut" style={{ fontSize: 12 }}>Loading gaps…</span>}
          {leads?.length === 0 && <span className="mut" style={{ fontSize: 12 }}>No open lead for this customer yet.</span>}
          {leads?.map((l) => (
            <div key={l.id} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span><b style={{ fontWeight: 500 }}>{l.lead_no}</b> <span className="mut" style={{ fontSize: 12 }}>· {l.stage} · {plural(l.gaps.length, 'gap')}</span> <Link to={'/leads/' + l.id} className="btn gh sm">Open lead</Link></span>
              {l.gaps.map((x) => (
                <div key={`${x.field}-${x.item_id ?? ''}`} className="gp-item" style={{ color: x.level === 'blocking' ? 'var(--red)' : 'var(--ink)' }}>
                  <span className="rd" style={{ background: x.level === 'blocking' ? 'var(--red)' : 'var(--amb)' }} />
                  <span>{x.item_label ? `${x.item_label}: ` : ''}{x.label}</span>
                  <span className="mut" style={{ fontSize: 11, marginLeft: 'auto' }}>{x.level === 'blocking' ? 'blocks the next stage' : 'needed'}</span>
                </div>
              ))}
            </div>
          ))}
          {msgs && <div className="wa-stream">{children}</div>}
        </div>
      )}
    </div>
  );
}

export default function Live() {
  const { user, brands, brandById, say } = useApp();
  const [rows, setRows] = useState(null);
  const [convBrand, setConvBrand] = useState(new Map());   // chat id -> brand id: the calls themselves do not say which brand
  const [stats, setStats] = useState(null);                // real totals over every stored call (the list below is only the latest 100)
  const [tick, setTick] = useState(null);                  // when the list last refreshed
  const [err, setErr] = useState(null);
  const [pick, setPick] = useState({});                    // unmatched channel id -> chosen account id
  const [busy, setBusy] = useState(false);
  const [f, setF] = useState({ q: '', brand: 'all', dir: 'all', stat: 'all' });
  const [openKey, setOpenKey] = useState(null);           // the customer number that is expanded
  const first = useRef(null);                              // ids present at the first load: only rows after that flash as new
  const admin = user?.role === 'admin';
  const set = (k) => (v) => setF((p) => ({ ...p, [k]: v }));

  const load = useCallback(async () => {
    try {
      const [r, cs, st] = await Promise.all([api.inbound(), api.conversations({ limit: 100 }), api.inboundStats().catch(() => null)]);
      if (first.current === null) first.current = new Set(r.map((x) => x.id));
      setConvBrand(new Map(cs.map((c) => [c.id, c.brand_id])));
      setStats(st); setRows(r); setTick(Date.now()); setErr(null);
    } catch (e) { setErr(e.message); }
  }, []);
  useEffect(() => {
    if (!admin) return undefined;
    load();
    const t = setInterval(load, POLL_MS);
    return () => clearInterval(t);
  }, [admin, load]);

  const [, force] = useState(0);                           // re-draw the "x s ago" text
  useEffect(() => { const t = setInterval(() => force((n) => n + 1), 1000); return () => clearInterval(t); }, []);

  if (user && !admin) return <Navigate to="/" replace />;

  const accounts = brands.flatMap((b) => (b.whatsapp_accounts ?? []).filter((a) => a.active).map((a) => ({ id: a.id, label: `${b.name} · ${phone(a.phone)}` })));
  const all = (rows ?? []).map((r) => ({ r, x: describe(r), brand: convBrand.get(r.summary?.conversations?.[0]) ?? null }));

  const brandAccount = (e) => {
    const b = e.brand ? brandById(e.brand) : null;
    const list = (b?.whatsapp_accounts ?? []).filter((a) => a.active);
    const linked = list.filter((a) => a.payperwa_channel_id);
    return list.find((a) => e.x.channel && a.payperwa_channel_id === e.x.channel) ?? (linked.length === 1 ? linked[0] : list.length === 1 ? list[0] : null);
  };

  // filters: the pipeline strip follows the brand filter only, the list follows all of them
  const byBrand = all.filter((e) => f.brand === 'all' || (f.brand === 'none' ? !e.brand : e.brand === f.brand));
  const q = f.q.trim().toLowerCase();
  const list = byBrand.filter((e) => (f.dir === 'all' || e.x.kind === f.dir)
    && (f.stat === 'all' || STATUS_GROUP[e.r.status] === f.stat)
    && (!q || `${e.x.customer ?? ''} ${e.x.text}`.toLowerCase().includes(q) || String(e.x.customer ?? '').replace(/\D/g, '').includes(q.replace(/\D/g, '') || '\u0000')));
  const filtering = f.q || f.brand !== 'all' || f.dir !== 'all' || f.stat !== 'all';

  // the strip shows the real totals; with one brand picked it can only count the latest calls that were loaded
  const real = stats && f.brand === 'all';
  const calls = real ? stats.total : byBrand.length;
  const matched = real ? stats.processed : byBrand.filter((e) => e.r.status === 'processed').length;
  const stored = real ? stats.stored_messages : byBrand.reduce((n, e) => n + (e.r.summary?.stored ?? 0), 0);
  const unmatchedChannels = [...new Set(all.filter((e) => e.r.status === 'unmatched').flatMap((e) => e.r.summary?.unmatched_channels ?? []))];
  const secs = tick ? Math.max(0, Math.round((Date.now() - tick) / 1000)) : null;

  // one entry per customer number, the newest message first (the API already gives newest first)
  const groups = (() => {
    const m = new Map();
    for (const e of list) { const key = e.x.customer ?? 'unknown'; if (!m.has(key)) m.set(key, []); m.get(key).push(e); }
    return [...m].map(([key, items]) => ({ key, items }));
  })();

  // link a channel to a brand number, then replay every call that was waiting for it
  const link = async (channel) => {
    const accountId = pick[channel];
    if (!accountId) return;
    setBusy(true);
    try {
      await api.setPayperwaChannel(accountId, channel);
      const waiting = all.filter((e) => e.r.status === 'unmatched' && e.r.summary?.unmatched_channels?.includes(channel));
      for (const e of waiting.slice().reverse()) await api.retryInbound(e.r.id);      // oldest first, so the chat reads in order
      say(`Channel linked. ${plural(waiting.length, 'saved message')} replayed`);
      await load();
    } catch (e) { say(e.message); } finally { setBusy(false); }
  };
  const retry = async (id) => { try { await api.retryInbound(id); await load(); } catch (e) { say(e.message); } };
  const place = async (id, accountId) => { try { await api.placeInbound(id, accountId); say('Placed on that brand number'); await load(); } catch (e) { say(e.message); } };
  const remove = async (id) => { try { await api.deleteInbound(id); say('Message removed'); await load(); } catch (e) { say(e.message); } };

  return (
    <div className="lv-page" style={{ overflow: 'auto', padding: '24px 28px 40px', display: 'flex', flexDirection: 'column', gap: 18 }}>
      <div style={{ display: 'flex', alignItems: 'flex-end', gap: 12 }}>
        <div>
          <h1 className="ttl">Live feed</h1>
          <span style={{ color: 'var(--ink2)' }}>Every WhatsApp message PayPerWA sends to Stitch, as it arrives, and what happens to it.</span>
        </div>
        <span style={{ flexGrow: 1 }} />
        <span className="lv-live"><i className={err ? 'bad' : ''} />{err ? `Cannot reach the API · ${err}` : secs == null ? 'Connecting…' : `Listening · updated ${secs}s ago`}</span>
      </div>

      {/* the pipeline: how many calls reached each step (for the brand picked below) */}
      <section className="tbl lv-pipe">
        <Step n={1} title="Webhook called" sub="PayPerWA → Stitch" count={calls} on={calls > 0} />
        <span className="lv-arrow">→</span>
        <Step n={2} title="Signature checked" sub="only genuine calls are kept" count={calls} on={calls > 0} />
        <span className="lv-arrow">→</span>
        <Step n={3} title="Matched to a brand" sub="by the brand number's channel" count={matched} on={matched > 0} />
        <span className="lv-arrow">→</span>
        <Step n={4} title="Stored in the chat" sub={plural(stored, 'message')} count={stored} on={stored > 0} />
        <span className="lv-arrow">→</span>
        <Step n={5} title="AI reads the chat" sub="suggestions for the lead" count={matched ? <Link to="/chats" style={{ color: 'var(--goldT)' }}>Chats</Link> : '—'} on={matched > 0} />
      </section>

      {/* calls waiting for a brand: link the channel here and they are replayed into chats */}
      {unmatchedChannels.map((ch) => (
        <section key={ch} className="tbl" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 10, borderColor: 'var(--amb)' }}>
          <b style={{ fontWeight: 600 }}>Messages are arriving from a brand number that is not linked yet</b>
          <span className="mut" style={{ fontSize: 12 }}>PayPerWA channel <span className="m">{ch}</span> · {plural(all.filter((e) => e.r.summary?.unmatched_channels?.includes(ch)).length, 'message')} saved, waiting.</span>
          {accounts.length ? (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <select className="inp" aria-label="Which brand number is this channel" value={pick[ch] ?? ''} onChange={(e) => setPick({ ...pick, [ch]: e.target.value })}>
                <option value="">Which brand number is this?</option>{accounts.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}
              </select>
              <button type="button" className="btn pri" disabled={busy || !pick[ch]} onClick={() => link(ch)}>{busy ? 'Linking…' : 'Link and replay the saved messages'}</button>
            </div>
          ) : (
            <span style={{ fontSize: 13 }}>No brand has a WhatsApp number yet. <Link to="/settings/brands" style={{ color: 'var(--goldT)' }}>Onboard the brand in Settings</Link>, add its number, then come back here.</span>
          )}
        </section>
      ))}

      {/* filters and grouping */}
      <section style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
        <input className="inp" type="search" placeholder="Search number or message" aria-label="Search number or message" value={f.q} onChange={(e) => set('q')(e.target.value)} style={{ width: 220 }} />
        <select className="inp" aria-label="Brand" value={f.brand} onChange={(e) => set('brand')(e.target.value)}>
          <option value="all">All brands</option>
          {brands.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          <option value="none">No brand yet</option>
        </select>
        <Seg label="Direction" value={f.dir} onChange={set('dir')} options={[['all', 'All'], ['in', '↓ Received'], ['out', '↑ Sent']]} />
        <Seg label="Status" value={f.stat} onChange={set('stat')} options={[['all', 'Any status'], ['chat', 'In a chat'], ['waiting', 'Waiting'], ['failed', 'Failed']]} />
        {filtering && <button type="button" className="btn gh sm" onClick={() => setF((p) => ({ ...p, q: '', brand: 'all', dir: 'all', stat: 'all' }))}>Clear filters</button>}
        <span style={{ flexGrow: 1 }} />
        <span className="mut" style={{ fontSize: 12 }}>{filtering ? `${list.length} of the latest ${all.length}` : stats && stats.total > all.length ? `latest ${all.length} of ${stats.total}` : plural(all.length, 'message')}</span>
      </section>

      {/* one row per customer number; click one for its gaps, the chat and the messages */}
      <div className="tbl gp">
        {groups.map((g) => {
          const items = g.items.slice().reverse();
          let last = null;
          return (
            <Customer key={g.key} g={g} brand={g.items[0].brand ? brandById(g.items[0].brand) : null} open={openKey === g.key} onToggle={() => setOpenKey(openKey === g.key ? null : g.key)}>
              {items.map((e) => {
                const d = new Date(e.x.at), key = d.toDateString(), sep = key !== last ? (last = key, <div className="wa-day">{day(d)}</div>) : null;
                return <Fragment key={e.r.id}>{sep}<Bubble r={e.r} x={e.x} fresh={!!first.current && !first.current.has(e.r.id)} onRetry={retry} onPlace={place} onRemove={remove} accounts={accounts} onPick={set('q')} brand={e.brand ? brandById(e.brand) : null} acct={brandAccount(e)} /></Fragment>;
              })}
            </Customer>
          );
        })}
        {rows && all.length === 0 && <div className="wa-note">Nothing has arrived yet. Send a WhatsApp message to the connected number and it will appear here within seconds.</div>}
        {rows && all.length > 0 && list.length === 0 && <div className="wa-note">No messages match these filters.</div>}
        {!rows && !err && <div className="wa-note">Loading…</div>}
      </div>
    </div>
  );
}

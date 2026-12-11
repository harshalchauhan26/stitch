import { useCallback, useEffect, useState } from 'react';
import { Link, Navigate, useNavigate } from 'react-router-dom';
import { api } from '../api/index.js';
import { useApp } from '../context/AppContext.jsx';
import { Button, GlassPanel, Pill } from '../components/ui.jsx';
import Menu from '../components/Menu.jsx';
import { ago, phone, plural } from '../lib/format.js';

// Live feed (admins): every webhook call and what Stitch did with it. Polls the API, which keeps the raw calls.
// A call from a channel no brand owns, or a phone reply that names no brand number, waits as "No brand" until an admin
// assigns the brand number from its row; then it is replayed into the chat.

const POLL_MS = 3000;

// emoji-only messages in words
const EMOJI = { '👍': 'Thumbs up', '🙏': 'Folded hands', '❤': 'Heart', '😊': 'Smile', '🙂': 'Smile', '😂': 'Laughing', '👌': 'OK hand', '🔥': 'Fire', '😍': 'Heart eyes', '✅': 'Check mark', '👏': 'Clapping', '🎉': 'Party', '😀': 'Grin', '🤩': 'Star eyes', '💯': 'Hundred', '😘': 'Kiss', '🥰': 'Hearts', '👋': 'Wave' };
const ONLY_EMOJI = /^(?:\p{Extended_Pictographic}|\p{Emoji_Component}|️|‍|\s)+$/u;
export function readable(text, type) {
  const t = String(text ?? '').trim();
  if (!t) return type ? type[0].toUpperCase() + type.slice(1) : 'Message';             // a photo, voice note… with no caption
  if (!ONLY_EMOJI.test(t) || !/\p{Extended_Pictographic}/u.test(t)) return t;
  const names = [...new Set([...t.replace(/[️‍\s]|\p{Emoji_Modifier}/gu, '')].map((c) => EMOJI[c] ?? 'Emoji'))];
  return names.join(', ');
}

// one stored call -> what to show. PayPerWA calls carry an event name; Meta's do not.
function describe(row) {
  const p = row.payload ?? {}, d = p.data ?? {};
  if (typeof p.event === 'string') {
    const received = p.event === 'message.received', sent = p.event === 'message.sent';
    const text = received ? String(d.content?.text ?? (typeof d.content === 'string' ? d.content : '') ?? '') : sent ? String(d.text ?? d.caption ?? '') : p.event.replace('message.', '');
    return { kind: received ? 'in' : sent ? 'out' : 'other', customer: received ? d.from : d.contactPhone ?? d.from ?? null, text: readable(text, d.type), channel: d.channelId ?? null, at: p.timestamp ?? row.created_at };
  }
  return { kind: 'other', customer: null, text: 'WhatsApp call', channel: null, at: row.created_at };
}

// processed with no chat: the call carried nothing to store (a status update, an incomplete message)
const stateOf = (r) => (r.status === 'processed' && !r.summary?.conversations?.length ? 'ignored' : r.status);
const STATUS = { ignored: [null, 'Ignored'], processed: ['ok', 'In a chat'], pending: ['missing', 'Waiting'], unmatched: ['reply', 'No brand'], failed: ['blocking', 'Failed'] };
const GROUP = { processed: 'chat', pending: 'waiting', unmatched: 'waiting', failed: 'failed' };

function Seg({ value, onChange, options, label }) {
  return (
    <div className="seg" role="group" aria-label={label}>
      {options.map(([v, text]) => <button key={v} type="button" className={value === v ? 'on' : ''} aria-pressed={value === v} onClick={() => onChange(v)}>{text}</button>)}
    </div>
  );
}

function Tile({ title, value, note, tone }) {
  return (
    <GlassPanel className="lv-tile">
      <span className="lv-tt">{title}</span>
      <b className="lv-tv">{value}</b>
      <span className={`lv-tn ${tone ?? ''}`}>{note}</span>
    </GlassPanel>
  );
}

export default function Live() {
  const { user, brands, brandById, say } = useApp();
  const nav = useNavigate();
  const [rows, setRows] = useState(null);
  const [stats, setStats] = useState(null);                // totals over every stored call (the list is only the latest 100)
  const [tick, setTick] = useState(null);                  // when the list last refreshed
  const [err, setErr] = useState(null);
  const [paused, setPaused] = useState(false);
  const [dir, setDir] = useState('all');
  const [stat, setStat] = useState('all');
  const admin = user?.role === 'admin';

  const load = useCallback(async () => {
    try {
      const [r, st] = await Promise.all([api.inbound(), api.inboundStats().catch(() => null)]);
      setStats(st); setRows(r); setTick(Date.now()); setErr(null);
    } catch (e) { setErr(e.message); }
  }, []);
  useEffect(() => {
    if (!admin || paused) return undefined;
    load();
    const t = setInterval(load, POLL_MS);
    return () => clearInterval(t);
  }, [admin, paused, load]);

  const [, force] = useState(0);                           // re-draw the "N s ago" text
  useEffect(() => { const t = setInterval(() => force((n) => n + 1), 1000); return () => clearInterval(t); }, []);

  if (user && !admin) return <Navigate to="/" replace />;

  const accounts = brands.flatMap((b) => (b.whatsapp_accounts ?? []).filter((a) => a.active).map((a) => ({ value: a.id, label: `${b.name} · ${phone(a.phone)}` })));
  const all = (rows ?? []).map((r) => ({ r, x: describe(r) })).filter((e) => e.x.kind !== 'other');
  const list = all.filter((e) => (dir === 'all' || e.x.kind === dir) && (stat === 'all' || GROUP[stateOf(e.r)] === stat));
  const secs = tick ? Math.max(0, Math.round((Date.now() - tick) / 1000)) : null;

  // a channel no brand owns: link it to the brand number, then replay every call waiting for it (oldest first)
  const assign = async (e, accountId) => {
    try {
      const channel = e.r.summary?.unmatched_channels?.[0];
      if (channel) {
        await api.setPayperwaChannel(accountId, channel);
        const waiting = all.filter((x) => x.r.status === 'unmatched' && x.r.summary?.unmatched_channels?.includes(channel));
        for (const x of waiting.slice().reverse()) await api.retryInbound(x.r.id);
        say(`Brand number linked. ${plural(waiting.length, 'saved message')} added to chats`);
      } else {
        await api.placeInbound(e.r.id, accountId);                                    // a phone reply that names no brand number
        say('Added to that brand number\'s chat');
      }
      await load();
    } catch (x) { say(x.message); }
  };
  const fix = async (e, action) => {
    try {
      if (action === 'retry') await api.retryInbound(e.r.id);
      else if (window.confirm('Remove this saved message? It will not be added to any chat.')) await api.deleteInbound(e.r.id);
      await load();
    } catch (x) { say(x.message); }
  };

  const s = stats;
  const matched = s ? s.total - s.unmatched : 0;
  return (
    <div className="leads lv2">
      <header className="phd gp phd-panel">
        <div className="phd-t">
          <h1 className="ttl">Live feed</h1>
          <p className="mut">Admin only · every WhatsApp message as it arrives · {err ? <span className="lv-bad">cannot reach the server: {err}</span> : paused ? 'paused' : secs == null ? 'connecting…' : `listening, updated ${secs} s ago`}</p>
        </div>
        <div className="phd-tools"><Button onClick={() => setPaused((v) => !v)}>{paused ? 'Resume' : 'Pause'}</Button></div>
      </header>

      {s && (
        <div className="lv-tiles">
          <Tile title="Received" value={s.total.toLocaleString('en-IN')} note="from PayPerWA" />
          <Tile title="Checked" value={s.total.toLocaleString('en-IN')} note="all genuine" tone="good" />
          <Tile title="Matched to a brand" value={matched.toLocaleString('en-IN')} note={s.unmatched ? `${s.unmatched.toLocaleString('en-IN')} with no brand yet` : 'all matched'} tone={s.unmatched ? 'stuck' : 'good'} />
          <Tile title="Saved to a chat" value={s.processed.toLocaleString('en-IN')} note={s.failed ? `${plural(s.failed, 'failed message')}` : s.pending ? `${s.pending} waiting` : 'all saved'} tone={s.failed ? 'stuck' : s.pending ? '' : 'good'} />
          <Tile title="Read by Stitch" value={plural(s.read_chats ?? 0, 'chat')} note={s.last_read_at ? `latest ${ago(s.last_read_at)}` : 'none yet'} />
        </div>
      )}

      <div className="lv-bar">
        <Seg label="Direction" value={dir} onChange={setDir} options={[['all', 'All'], ['in', 'Received'], ['out', 'Sent']]} />
        <Seg label="Status" value={stat} onChange={setStat} options={[['all', 'Any status'], ['chat', 'In a chat'], ['waiting', 'Waiting'], ['failed', 'Failed']]} />
      </div>

      <GlassPanel className="lv-tbl ltbl">
        <table>
          <thead><tr><th>Customer</th><th>Brand</th><th>Last message</th><th>When</th><th>Status</th></tr></thead>
          <tbody>
            {list.map((e) => {
              const [tone, text] = STATUS[stateOf(e.r)] ?? STATUS.pending;
              const chat = e.r.summary?.conversations?.[0];
              const stuck = e.r.status === 'unmatched' || e.r.status === 'failed';
              const pill = <Pill tone={tone}>{text}</Pill>;
              return (
                <tr key={e.r.id} className={chat || stuck ? 'lv-click' : ''} title={e.r.error ?? undefined}
                  onClick={(ev) => {
                    if (ev.target.closest('.menu, [aria-haspopup]')) return;
                    if (chat) nav(`/chats/${chat}`);
                    else ev.currentTarget.querySelector('[aria-haspopup]')?.click();      // opens the row's menu
                  }}>
                  <td className="lv-num">{e.x.customer ? phone(e.x.customer) : '—'}</td>
                  <td>{e.r.brand_id ? brandById(e.r.brand_id)?.name ?? '—' : '—'}</td>
                  <td className="lv-msg"><span className="lv-dir" aria-label={e.x.kind === 'in' ? 'received' : 'sent'}>{e.x.kind === 'in' ? '↓' : '↑'}</span>{e.x.text}</td>
                  <td className="mut">{ago(e.x.at)}</td>
                  <td>
                    {e.r.status === 'unmatched' ? (accounts.length
                      ? <Menu className="lv-pick" options={accounts} onChange={(a) => assign(e, a)} align="right" trigger={pill} />
                      : <Link to="/settings/brands" className="lv-pick" title="Add the brand's WhatsApp number first">{pill}</Link>)
                      : e.r.status === 'failed' ? <Menu className="lv-pick" options={[{ value: 'retry', label: 'Try again' }, { value: 'remove', label: 'Remove' }]} onChange={(a) => fix(e, a)} align="right" trigger={pill} />
                        : pill}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {rows && all.length === 0 && <p className="mut lv-empty">Nothing has arrived yet. Send a WhatsApp message to the connected number and it shows up here within seconds.</p>}
        {rows && all.length > 0 && list.length === 0 && <p className="mut lv-empty">No messages match these filters.</p>}
        {!rows && !err && <p className="mut lv-empty">Loading…</p>}
      </GlassPanel>
      {s && s.total > all.length && <span className="mut lv-foot">Showing the latest {all.length} of {s.total.toLocaleString('en-IN')} messages</span>}
    </div>
  );
}

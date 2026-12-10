import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { strFromU8, unzipSync } from 'fflate';
import Suggestions from '../components/Suggestions.jsx';
import Icon from '../lib/Icon.jsx';
import { api } from '../api/index.js';
import { useApp } from '../context/AppContext.jsx';
import { ago, phone, plural } from '../lib/format.js';

// Chats: upload a WhatsApp export, let the model read it into a lead, review what it proposed.
// The model's values are only suggestions: nothing reaches a lead until Accept is clicked.

// "Export chat" gives a .txt, or a .zip with the .txt inside when media is included; unzip it in the browser.
async function readExport(file) {
  if (!/\.zip$/i.test(file.name)) return file.text();
  const inner = unzipSync(new Uint8Array(await file.arrayBuffer()));
  const name = Object.keys(inner).find((n) => /\.txt$/i.test(n));
  if (!name) throw new Error('There is no .txt chat file inside this zip');
  return strFromU8(inner[name]);
}

// The brand comes from the WhatsApp number picked (each number belongs to one brand). The API reads the customer's
// number from the file name ("WhatsApp Chat with +91 ..."); the phone / name boxes are for exports without one.
function Upload({ onUploaded }) {
  const { brands, say } = useApp();
  const accounts = brands.flatMap((b) => (b.whatsapp_accounts ?? []).filter((a) => a.active).map((a) => ({ id: a.id, label: `${b.name} · ${phone(a.phone)}` })));
  const [account, setAccount] = useState(accounts.length === 1 ? accounts[0].id : '');
  const [file, setFile] = useState(null);
  const [cust, setCust] = useState({ phone: '', name: '' });
  const [hint, setHint] = useState(null);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setBusy(true); setHint(null);
    try {
      const text = await readExport(file);
      const r = await api.uploadChat({ whatsapp_account_id: account, file_name: file.name, text, client_phone: cust.phone || undefined, client_name: cust.name || undefined });
      // re-uploading a longer export only adds the new messages (the API de-duplicates by message hash)
      say(r.created ? `Chat stored: ${plural(r.messages, 'message')}` : `Chat updated: ${plural(r.appended, 'new message')} added`);
      setFile(null); setCust({ phone: '', name: '' });
      onUploaded(r.id);
    } catch (e) {
      if (e.code === 'duplicate_upload') { say(e.message); onUploaded(e.conversation_id); }        // same file twice: just open the stored chat
      else if (e.code === 'phone_needed') setHint(e.message);                                       // no number in the file name or the chat
      else say(e.message);
    } finally { setBusy(false); }
  };

  return (
    <section className="tbl" style={{ padding: 14, display: 'grid', gridTemplateColumns: 'minmax(0,1fr)', gap: 6 }}>
      <span className="lbl" style={{ gridColumn: '1 / -1' }}>Upload a WhatsApp chat export</span>
      <span className="mut">Brand WhatsApp number</span>
      <select className="inp" value={account} onChange={(e) => setAccount(e.target.value)}>
        <option value="">Which number was the chat on?</option>{accounts.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}
      </select>
      <span className="mut">Chat file</span>
      <input className="inp" type="file" accept=".txt,.zip,text/plain,application/zip" onChange={(e) => setFile(e.target.files?.[0] ?? null)} style={{ paddingTop: 5 }} />
      <span className="mut">Customer phone</span>
      <input className="inp" placeholder="Only if it is not in the file name, e.g. +91 98111 22222" value={cust.phone} onChange={(e) => setCust({ ...cust, phone: e.target.value })} />
      <span className="mut">Customer name</span>
      <input className="inp" placeholder="Optional" value={cust.name} onChange={(e) => setCust({ ...cust, name: e.target.value })} />
      {hint && <span className="err-t" style={{ gridColumn: '1 / -1' }}>{hint}</span>}
      <span />
      <div><button type="button" className="btn pri" disabled={busy || !account || !file} onClick={submit}>{busy ? 'Uploading…' : 'Upload chat'}</button></div>
    </section>
  );
}

// Avatar colour per brand and initials (the last two digits for a bare phone number), as a messenger list shows them.
const TINTS = ['#C76A48', '#6F8466', '#A9844F', '#56698A', '#8E5A6E', '#4F7C78'];
const tint = (key = '') => TINTS[[...String(key)].reduce((a, c) => a + c.charCodeAt(0), 0) % TINTS.length];
const initials = (s) => (/[a-z]/i.test(s) ? s.split(/\s+/).filter((w) => /[a-z]/i.test(w)).map((w) => w[0]).join('').slice(0, 2).toUpperCase() : s.replace(/\D/g, '').slice(-2));

// The conversation as a messenger shows it: customer on the left, brand team on the right, newest at the bottom.
function Thread({ conv }) {
  let day = null;
  return (
    <>
      {conv.messages.map((m) => {
        const d = new Date(m.ts), key = d.toDateString(), out = m.role === 'staff';
        const sep = key !== day ? (day = key, <div className="mc-day">{d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })}</div>) : null;
        return (
          <Fragment key={m.id}>
            {sep}
            <div className={`mb ${out ? 'out' : 'in'}`}>
              {out && <span className="mb-who">{m.sender}</span>}
              <span style={{ overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }}>{m.text || <i className="mut">‹{m.media}›</i>}</span>
              <span className="mb-time">{d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}</span>
            </div>
          </Fragment>
        );
      })}
      {conv.message_count > conv.messages.length && <div className="mc-day">… {conv.message_count - conv.messages.length} more messages not shown</div>}
    </>
  );
}

// One chat: read it into a lead and review what came back.
function ChatPanel({ id, clients }) {
  const { say, refreshSummary, brandById } = useApp();
  const [conv, setConv] = useState(null);
  const [leads, setLeads] = useState([]);          // the customer's open leads with this brand
  const [users, setUsers] = useState([]);
  const [target, setTarget] = useState('new');     // 'new' = start a new lead, otherwise the id of the lead to fill
  const [owner, setOwner] = useState('');
  const [run, setRun] = useState(null);            // the extraction being reviewed
  const [items, setItems] = useState([]);          // the lead's products, so suggestions can name their product
  const [running, setRunning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const [showChat, setShowChat] = useState(true);
  const body = useRef(null);
  // like a messenger, open at the newest message, and jump to the result when one arrives
  useEffect(() => { if (body.current) body.current.scrollTop = body.current.scrollHeight; }, [conv?.id, conv?.messages.length, run?.id, showChat]);

  // the latest earlier run is shown straight away, so a review can be resumed after a refresh
  useEffect(() => {
    setConv(null); setRun(null); setErr(null); setShowChat(true);
    api.conversation(id, { limit: 500 }).then(setConv).catch((e) => say(e.message));
    // default to filling the customer's open lead when there is one, so a second read does not create a duplicate lead
    api.chatLeads(id).then((l) => { setLeads(l); setTarget(l[0]?.id ?? 'new'); }).catch(() => {});
    api.chatExtractions(id).then((xs) => setRun(xs[0] ?? null)).catch(() => {});
    api.users().then(setUsers).catch(() => {});
  }, [id, say]);
  useEffect(() => { if (run?.lead_id) api.lead(run.lead_id).then((l) => setItems(l.items)).catch(() => setItems([])); }, [run?.lead_id, run?.id]);

  // confirm = the person said "this is a separate purchase" after the API warned of an existing open lead
  const go = async (confirm = false) => {
    setRunning(true); setErr(null);
    try {
      const r = await api.extract(id, target === 'new' ? { create_lead: true, owner_id: owner || undefined, confirm_new_purchase: confirm || undefined } : { lead_id: target });
      setRun(r); refreshSummary();
      say(r.lead.created ? `${r.lead.lead_no} created from the chat` : 'Chat read');
    } catch (e) { setErr(e); } finally { setRunning(false); }
  };
  const decide = async (action, ids) => {
    setBusy(true);
    try {
      const r = await (action === 'accept' ? api.acceptExtraction : api.dismissExtraction)(run.id, ids);
      setRun((prev) => ({ ...prev, ...r })); refreshSummary();                         // keep the lead info the first response carried
      say(action === 'accept' ? `${plural(r.applied, 'value')} saved${r.failed ? `, ${r.failed} could not be applied` : ''}` : 'Dismissed');
    } catch (e) { say(e.message); } finally { setBusy(false); }
  };

  if (!conv) return <div className="mc-empty mut">Loading…</div>;
  const brand = brandById(conv.brand_id);
  const acct = brand?.whatsapp_accounts?.find((a) => a.id === conv.whatsapp_account_id);
  const client = clients?.get(conv.client_id);
  const name = client?.name || phone(client?.phone) || 'Customer';
  const number = acct ? `${acct.display_name && acct.display_name !== brand?.name ? `${acct.display_name} · ` : ''}${phone(acct.phone)}` : '';
  return (
    <>
      <header className="mc-head">
        <span className="mav" style={{ '--c': tint(conv.brand_id) }}>{initials(name)}</span>
        <div className="mc-who">
          <b>{name}</b>
          <span>{[client?.name && phone(client.phone), brand?.name, number].filter(Boolean).join(' · ')}</span>
        </div>
        <span className="mc-stat">{plural(conv.message_count, 'message')} · {conv.customer_message_count} from the customer · {conv.message_count - conv.customer_message_count} from the team</span>
        <button type="button" className="btn gh sm" onClick={() => setShowChat((s) => !s)}>{showChat ? 'Hide chat' : 'Show chat'}</button>
      </header>

      <div className="mc-body" ref={body}>
        {showChat ? <Thread conv={conv} /> : <div className="mc-day">Chat hidden · {conv.file_name || 'Live WhatsApp chat'}</div>}
        {run && (
          <section className="mc-result">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span className="mav stitch" aria-hidden="true">S</span>
              <span className="lbl">Result</span>
              <span className="mut" style={{ fontSize: 12 }}>{ago(run.created_at)}</span>
              <span style={{ flexGrow: 1 }} />
              <Link className="btn sm" to={`/leads/${run.lead_id}`}>Open {run.lead?.lead_no ?? 'the lead'}</Link>
            </div>
            {run.warnings?.map((w, i) => <span key={i} className="chip amb" style={{ height: 'auto', padding: 8, whiteSpace: 'normal' }}>{w}</span>)}
            <Suggestions run={run} items={items} busy={busy} onDecide={decide} />
          </section>
        )}
      </div>

      <footer className="mc-compose">
        <div className="lbl">Fill from this chat</div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <select className="inp" aria-label="Which lead" value={target} onChange={(e) => setTarget(e.target.value)}>
            <option value="new">Start a new lead from this chat</option>
            {leads.map((l) => <option key={l.id} value={l.id}>Fill {l.lead_no} · {l.stage}{l.products.length ? ` · ${l.products.join(', ')}` : ''}</option>)}
          </select>
          {target === 'new' && (
            <select className="inp" aria-label="Owner" value={owner} onChange={(e) => setOwner(e.target.value)}>
              <option value="">Owner: me</option>{users.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
            </select>
          )}
          <button type="button" className="btn pri" disabled={running} onClick={() => go(false)}>{running ? 'Reading the chat…' : 'Read chat'}</button>
        </div>
        <span className="mut" style={{ fontSize: 12 }}>The model proposes values for every field the brand asks for. Nothing is saved to a lead until you accept it.</span>
        {/* API errors shown as written; "open_lead_exists" offers to fill that lead or confirm a separate purchase */}
        {err && (
          <div className="chip red" style={{ height: 'auto', padding: '8px 10px', whiteSpace: 'normal', flexDirection: 'column', alignItems: 'flex-start', gap: 6 }}>
            <span>{err.message}</span>
            {err.code === 'open_lead_exists' && <span style={{ display: 'flex', gap: 8 }}>
              <button type="button" className="btn sm" onClick={() => { setTarget(err.lead_id); setErr(null); }}>Fill {err.lead_no} instead</button>
              <button type="button" className="btn sm" onClick={() => go(true)}>It is a separate purchase: create it</button>
            </span>}
          </div>
        )}
      </footer>
    </>
  );
}

export default function Chats() {
  const { id } = useParams();
  const nav = useNavigate();
  const { brandById, say, user } = useApp();
  const [reading, setReading] = useState(false);
  const [convs, setConvs] = useState(null);
  const [clients, setClients] = useState(new Map());
  // the chat list has only client ids, so customers are loaded once and looked up by id
  const load = useCallback(() => Promise.all([
    api.conversations({ limit: 100 }).then(setConvs),
    api.clients({ limit: 200 }).then((cs) => setClients(new Map(cs.map((c) => [c.id, c])))),
  ]).catch((e) => say(e.message)), [say]);
  useEffect(() => { load(); }, [load]);
  // how many the button will read, shown on it and confirmed first; the API reads in the background (about 15 s each), so
  // the list is reloaded twice afterwards
  const [unread, setUnread] = useState(null);
  useEffect(() => { if (user?.role === 'admin') api.unreadCount().then((r) => setUnread(r.unread)).catch(() => {}); }, [user, convs]);
  const readAll = async () => {
    if (unread && !window.confirm(`Read ${plural(unread, 'chat')} with new customer messages now (linked or not)? A chat where the AI finds something starts or fills a lead.`)) return;
    setReading(true);
    try {
      const r = await api.readUnread();
      say(r.started ? `Reading ${plural(r.unread, 'chat')} in the background. Leads and suggestions appear over the next minutes` : r.reason);
      if (r.started) { setTimeout(load, 20_000); setTimeout(load, 60_000); }
    } catch (e) { say(e.message); } finally { setReading(false); }
  };
  const [accepting, setAccepting] = useState(false);
  const acceptAll = async () => {
    if (!window.confirm("Save every pending AI suggestion to its lead now?")) return;
    setAccepting(true);
    try { const r = await api.acceptAll(); say(r.runs ? `${plural(r.applied, 'value')} saved from ${plural(r.runs, 'chat')}${r.failed ? `, ${r.failed} could not be applied` : ''}` : 'Nothing pending'); }
    catch (e) { say(e.message); } finally { setAccepting(false); }
  };
  const [up, setUp] = useState(false);
  const admin = user?.role === 'admin';

  return (
    <div className="msgr">
      <aside className="ml" aria-label="Chats">
        <div className="ml-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <h1 className="ttl">Chats</h1>
            <span style={{ flexGrow: 1 }} />
            <button type="button" className={`btn ${up ? '' : 'gh'} ic`} aria-label="Upload a WhatsApp chat export" title="Upload a WhatsApp chat export" aria-expanded={up} onClick={() => setUp((u) => !u)}><Icon name={up ? 'x' : 'plus'} /></button>
          </div>
          <span className="mut" style={{ fontSize: 12 }}>Upload a WhatsApp export and let the model fill a lead from it. You review every value.</span>
          {admin && (
            <div className="ml-acts">
              <button type="button" className="btn pri" disabled={reading} onClick={readAll}>{reading ? 'Starting…' : unread == null ? 'Read all unread chats now' : unread ? `Read ${plural(unread, 'unread chat')} now` : 'Every chat is read'}</button>
              <span className="mut">Otherwise the AI reads new chats by itself every 4 hours</span>
              <button type="button" className="btn" disabled={accepting} onClick={acceptAll}>{accepting ? 'Saving…' : 'Accept all AI changes'}</button>
              <span className="mut">After 3 hours, suggestions the AI was 80%+ sure of are accepted automatically; the rest wait for you</span>
            </div>
          )}
          {(up || (convs && convs.length === 0)) && <Upload onUploaded={(cid) => { setUp(false); load(); nav(`/chats/${cid}`); }} />}
        </div>
        <div className="ml-list">
          {(convs ?? []).map((c) => {
            const cl = clients.get(c.client_id);
            const name = cl?.name || phone(cl?.phone) || 'Customer';
            return (
              <button key={c.id} type="button" className="mrow" aria-current={c.id === id} onClick={() => nav(`/chats/${c.id}`)}>
                <span className="mav" style={{ '--c': tint(c.brand_id) }}>{initials(name)}</span>
                <span className="mrow-main">
                  <span className="mrow-top"><b>{name}</b><span>{c.last_msg_at ? ago(c.last_msg_at) : '—'}</span></span>
                  <span className="mrow-sub">
                    <span className="bd">{brandById(c.brand_id)?.code ?? '—'}</span>
                    <span>{plural(c.message_count, 'message')}</span>
                    <span className={`chip ${c.lead_ids.length ? 'grn' : ''}`}>{c.lead_ids.length ? plural(c.lead_ids.length, 'lead') : 'not linked'}</span>
                  </span>
                </span>
              </button>
            );
          })}
          {convs && convs.length === 0 && <p className="mut" style={{ padding: 16 }}>No chats yet. Upload an export above.</p>}
        </div>
      </aside>
      <section className="mc" aria-label="Conversation">
        {id ? <ChatPanel key={id} id={id} clients={clients} /> : (
          <div className="mc-empty">
            <span className="mav stitch" aria-hidden="true">S</span>
            <p>Pick a chat to read it into a lead.</p>
          </div>
        )}
      </section>
    </div>
  );
}

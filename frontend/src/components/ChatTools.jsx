import { useEffect, useRef, useState } from 'react';
import { strFromU8, unzipSync } from 'fflate';
import { Button, GlassPanel, Switch } from './ui.jsx';
import api from '../api/http.js';
import { useApp } from '../context/AppContext.jsx';
import { phone, plural } from '../lib/format.js';

// Settings → Reading chats (how Stitch reads chats on its own, and the read-now buttons) and Settings → Upload chats.

// "Export chat" gives a .txt, or a .zip with the .txt inside when media is included; unzip it in the browser.
export async function readExport(file) {
  if (!/\.zip$/i.test(file.name)) return file.text();
  const inner = unzipSync(new Uint8Array(await file.arrayBuffer()));
  const name = Object.keys(inner).find((n) => /\.txt$/i.test(n));
  if (!name) throw new Error('There is no .txt chat file inside this zip');
  return strFromU8(inner[name]);
}

/**
 * Drop a WhatsApp export. The server finds the brand number and the customer's phone in the file; only when it cannot does
 * this ask for them (account_needed / phone_needed), then sends again.
 */
export function Upload({ onUploaded }) {
  const { say } = useApp();
  const [file, setFile] = useState(null);
  const [need, setNeed] = useState(null);                  // { accounts?, phone?: true, message }
  const [account, setAccount] = useState('');
  const [cust, setCust] = useState('');
  const [busy, setBusy] = useState(false);
  const [over, setOver] = useState(false);
  const input = useRef(null);

  const send = async (f, extra = {}) => {
    setBusy(true);
    try {
      const text = await readExport(f);
      const r = await api.uploadChat({ file_name: f.name, text, ...extra });
      say(r.created ? 'Chat stored' : 'Chat updated with the new messages');      // a longer export of the same chat adds only the new messages
      setFile(null); setNeed(null); setAccount(''); setCust('');
      onUploaded(r.id);
    } catch (e) {
      if (e.code === 'duplicate_upload') { say(e.message); onUploaded(e.conversation_id); }
      else if (e.code === 'account_needed') setNeed((n) => ({ ...n, accounts: e.accounts, message: e.message }));
      else if (e.code === 'phone_needed') setNeed((n) => ({ ...n, phone: true, message: 'Stitch could not find the customer\'s number in this file.' }));
      else say(e.message);
    } finally { setBusy(false); }
  };
  const pick = (f) => { if (!f) return; setFile(f); setNeed(null); send(f); };
  const retry = () => send(file, { whatsapp_account_id: account || undefined, client_phone: cust.trim() || undefined });

  return (
    <div className={`drop${over ? ' over' : ''}`} onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
      onDrop={(e) => { e.preventDefault(); setOver(false); pick(e.dataTransfer.files?.[0]); }}>
      <b>Drop a WhatsApp export (.txt or .zip)</b>
      <span className="mut">Stitch picks the brand and customer from the file</span>
      <input ref={input} type="file" accept=".txt,.zip,text/plain,application/zip" hidden onChange={(e) => { pick(e.target.files?.[0]); e.target.value = ''; }} />
      {!need && <Button variant="primary" disabled={busy} onClick={() => input.current?.click()}>{busy ? 'Reading the file…' : 'Choose file'}</Button>}
      {need && (
        <div className="drop-ask">
          <span>{file?.name}: {need.message}</span>
          {need.accounts && (
            <select className="inp" value={account} onChange={(e) => setAccount(e.target.value)} aria-label="Which number was the chat on">
              <option value="">Which number was the chat on?</option>
              {need.accounts.map((a) => <option key={a.id} value={a.id}>{a.brand} · {phone(a.phone)}</option>)}
            </select>
          )}
          {need.phone && <input className="inp" placeholder="Customer's number, e.g. +91 98111 22222" value={cust} onChange={(e) => setCust(e.target.value)} aria-label="Customer's number" />}
          <span style={{ display: 'flex', gap: 8, justifyContent: 'center' }}>
            <Button variant="primary" disabled={busy || (need.accounts && !account) || (need.phone && !cust.trim())} onClick={retry}>{busy ? 'Uploading…' : 'Upload'}</Button>
            <Button variant="ghost" onClick={() => { setNeed(null); setFile(null); }}>Cancel</Button>
          </span>
        </div>
      )}
    </div>
  );
}

const ROWS = [
  ['auto_read', 'Read new messages automatically', 'A few minutes after the customer stops typing'],
  ['read_unlinked', 'Also read chats without a lead', 'Suggests a new lead when a customer asks about a product'],
  ['auto_accept', 'Add details without asking me', 'Only details the customer wrote word for word. Never prices, payments or anything from the team\'s own messages.'],
];

// The AI models that read chats, tried in this order. Keys stay on the server; only the model names are set here.
const PROVIDERS = [['openai', 'OpenAI'], ['gemini', 'Gemini'], ['groq', 'Groq (backup)']];
function AiModels({ s, admin, onSaved }) {
  const { say } = useApp();
  const [names, setNames] = useState(s.models);
  const [busy, setBusy] = useState(null);
  const [checks, setChecks] = useState(null);
  const changed = PROVIDERS.some(([p]) => (names[p] ?? '') !== (s.models[p] ?? ''));
  const save = async () => {
    setBusy('save');
    try { const r = await api.saveChatReading({ models: names }); onSaved(r); setNames(r.models); setChecks(null); say('Saved. The next chat read uses these models'); }
    catch (e) { say(e.message); } finally { setBusy(null); }
  };
  const test = async () => {
    setBusy('test');
    try { setChecks(await api.testModels()); } catch (e) { say(e.message); } finally { setBusy(null); }
  };
  return (
    <div className="set-models">
      <span className="set-t"><b>AI models</b><span className="mut">Type the model name each service should use; leave a box empty for the default. Tried in this order: when one fails the next one reads the chat.</span></span>
      {PROVIDERS.map(([p, label]) => {
        const c = checks?.find((x) => x.name === label.split(' ')[0]);
        return (
          <label key={p} className="set-model">
            <span>{label}</span>
            <input className="inp" value={names[p] ?? ''} placeholder={s.model_defaults[p]} disabled={!admin || !s.model_keys[p]} spellCheck={false}
              aria-label={`${label} model`} onChange={(e) => setNames({ ...names, [p]: e.target.value })} />
            {!s.model_keys[p] ? <span className="mut">No key on the server</span>
              : c ? <span className={c.ok ? 'set-ok' : 'err-t'} title={c.error ?? undefined}>{c.ok ? `✓ ${c.model} answers` : `✗ ${c.model}: ${c.error}`}</span> : <span />}
          </label>
        );
      })}
      {admin && (
        <div className="set-acts">
          <Button variant="primary" disabled={!changed || busy === 'save'} onClick={save}>{busy === 'save' ? 'Saving…' : 'Save models'}</Button>
          <Button disabled={changed || busy === 'test'} title={changed ? 'Save first' : undefined} onClick={test}>{busy === 'test' ? 'Testing…' : 'Test models'}</Button>
        </div>
      )}
    </div>
  );
}

/** The reading switches (admins change them), and for admins: read every unread chat now, add every waiting detail now. */
export function ReadingChats({ admin }) {
  const { say } = useApp();
  const [s, setS] = useState(null);
  const [unread, setUnread] = useState(null);
  const [busy, setBusy] = useState(null);
  useEffect(() => {
    api.chatReading().then(setS).catch((e) => say(e.message));
    if (admin) api.unreadCount().then((r) => setUnread(r.unread)).catch(() => {});
  }, [admin, say]);

  const save = async (patch) => {
    const before = s;
    setS({ ...s, ...patch });                                // at once; back if the server refuses
    try { setS(await api.saveChatReading(patch)); say('Saved'); } catch (e) { setS(before); say(e.message); }
  };
  const readAll = async () => {
    if (unread && !window.confirm(`Read ${plural(unread, 'chat')} with new customer messages now (linked or not)? A chat where Stitch finds something starts or fills a lead.`)) return;
    setBusy('read');
    try { const r = await api.readUnread(); say(r.started ? `Reading ${plural(r.unread, 'chat')} in the background. Leads and details appear over the next minutes` : r.reason); }
    catch (e) { say(e.message); } finally { setBusy(null); }
  };
  const addAll = async () => {
    if (!window.confirm('Add every detail waiting from the chats to its lead now?')) return;
    setBusy('add');
    try { const r = await api.acceptAll(); say(r.runs ? `${plural(r.applied, 'detail')} added from ${plural(r.runs, 'chat')}${r.failed ? `, ${r.failed} could not be added` : ''}` : 'Nothing waiting'); }
    catch (e) { say(e.message); } finally { setBusy(null); }
  };

  if (!s) return <GlassPanel className="set-card"><span className="mut">Loading…</span></GlassPanel>;
  const off = (k) => (k === 'auto_accept' ? s.server_off.accept : s.server_off.read);
  return (
    <GlassPanel className="set-card">
      <div className="set-h"><h2>Reading chats</h2><span className="mut">Stitch reads new WhatsApp messages and fills the order for you.</span></div>
      {ROWS.map(([k, title, desc]) => (
        <div key={k} className="set-row">
          <span className="set-t"><b>{title}</b><span className="mut">{desc}</span>{off(k) && <span className="set-off">Turned off on the server for now</span>}</span>
          <Switch on={s[k]} disabled={!admin || (k === 'read_unlinked' && !s.auto_read)} label={title} onChange={(v) => save({ [k]: v })} />
        </div>
      ))}
      <div className="set-row">
        <span className="set-t"><b>Wait before adding</b><span className="mut">Right away saves details as soon as a chat is read. Check what was added on the Quality page.</span></span>
        <select className="inp set-sel" value={s.accept_after_hours} disabled={!admin || !s.auto_accept} aria-label="Wait before adding" onChange={(e) => save({ accept_after_hours: Number(e.target.value) })}>
          {[0, 1, 3, 6, 24].map((h) => <option key={h} value={h}>{h ? plural(h, 'hour') : 'Right away'}</option>)}
        </select>
      </div>
      <AiModels s={s} admin={admin} onSaved={setS} />
      {admin ? (
        <div className="set-acts">
          <Button disabled={busy === 'read' || unread === 0} onClick={readAll}>{busy === 'read' ? 'Starting…' : unread ? `Read ${plural(unread, 'unread chat')} now` : unread === 0 ? 'Every chat is read' : 'Read all unread chats now'}</Button>
          <Button variant="ghost" disabled={busy === 'add'} onClick={addAll}>{busy === 'add' ? 'Adding…' : 'Add all waiting details now'}</Button>
        </div>
      ) : <span className="mut set-note">Only an admin can change these.</span>}
    </GlassPanel>
  );
}

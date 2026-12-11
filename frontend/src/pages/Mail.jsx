import { useCallback, useEffect, useState } from 'react';
import { Navigate, useSearchParams } from 'react-router-dom';
import { api } from '../api/index.js';
import { useApp } from '../context/AppContext.jsx';
import { Button, GlassPanel, Pill } from '../components/ui.jsx';
import Menu from '../components/Menu.jsx';
import Icon from '../lib/Icon.jsx';
import { ago, label as human, plural } from '../lib/format.js';

// E-mails sent to the brand teams (docs/MAILER.md), with Retry for failed ones. Admins only: it shows every team address
// and order mail across brands; the API also refuses non-admins. The same alert within 24 hours is one e-mail with a count.

const STATUS = { pending: ['missing', 'Waiting'], processing: ['details', 'Sending'], sent: ['ok', 'Sent'], failed: ['reply', 'Failed'] };
// the types the API's mail flows produce; any other type found in the list is added to the filter too
const TYPES = ['order.opened', 'payment.due', 'customisation.changed', 'customisation.proposed', 'customisation.approved', 'customisation.signed_off', 'dispatch.created', 'order.closed', 'alert.ai', 'alert.payperwa', 'alert.shopify'];
const ALERT_KIND = { 'alert.ai': 'Alert · chat reading', 'alert.payperwa': 'Alert · WhatsApp', 'alert.shopify': 'Alert · products' };
const typeLabel = (t) => ALERT_KIND[t] ?? human(String(t).replace(/[._]/g, ' '));
// where the reason behind an alert can be seen
const REASON_AT = { 'alert.ai': ['/quality', 'Open chat reading quality'], 'alert.payperwa': ['/live', 'Open the live feed'], 'alert.shopify': ['/products', 'Open products'] };
const subjectOf = (m) => m.subject.replace(/^Stitch alert:\s*/, '');
const at = (d) => {
  const x = new Date(d), time = x.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false });
  return x.toDateString() === new Date().toDateString() ? time : `${time} on ${x.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}`;
};
const span = (a, b) => { const min = Math.max(1, Math.round((new Date(b) - new Date(a)) / 60000)); return min < 90 ? plural(min, 'minute') : plural(Math.round(min / 60), 'hour'); };

function Side({ m, onRetry, busy }) {
  if (m.alert) {
    const n = m.alert.count, [to, text] = REASON_AT[m.type] ?? ['/live', 'Open the live feed'];
    return (
      <GlassPanel className="ml-side">
        <span className="lbl">{n > 1 ? 'Grouped alert' : 'Alert'}</span>
        <h2 className="ml-h">“{subjectOf(m)}”{n > 1 && ` × ${n}`}</h2>
        <p className="mut">{n > 1 ? `The same alert came ${n} times in ${span(m.alert.first_at, m.alert.last_at)}. Stitch sent one e-mail and counts the rest, with a link to the reason.` : 'Sent once. If it happens again within 24 hours, Stitch counts it here instead of sending another e-mail.'}</p>
        <div className="ml-box">
          <span><b>Reason:</b> {m.alert.detail || 'no detail was given'} · first at {at(m.alert.first_at)}{n > 1 ? `, last at ${at(m.alert.last_at)}` : ''}.</span>
          <span>{m.alert.resolved_at ? `Resolved automatically at ${at(m.alert.resolved_at)}.` : 'Not resolved yet.'}</span>
        </div>
        <Button to={to}>{text}</Button>
      </GlassPanel>
    );
  }
  return (
    <GlassPanel className="ml-side">
      <span className="lbl">E-mail</span>
      <h2 className="ml-h">{m.subject}</h2>
      <p className="mut">To {m.to} · {plural(m.attempts, 'attempt')}{m.sent_at ? ` · sent ${ago(m.sent_at)}` : ''}</p>
      {m.last_error && <div className="ml-box ml-err">{m.status === 'failed' ? `Failed after ${plural(m.attempts, 'attempt')}` : `Attempt ${m.attempts} failed, Stitch will try again`}: {m.last_error}</div>}
      <pre className="ml-body">{m.body}</pre>
      {m.status === 'failed' && <Button variant="primary" disabled={busy} onClick={() => onRetry(m)}>{busy ? 'Sending…' : 'Retry'}</Button>}
    </GlassPanel>
  );
}

export default function Mail() {
  const { user, say, brandById } = useApp();
  const [params, setParams] = useSearchParams();          // the filters live in the address, so a notification can link to "failed"
  const [rows, setRows] = useState(null);
  const [open, setOpen] = useState(null);                 // the id of the mail shown on the side
  const [busy, setBusy] = useState(null);                 // the id of the mail being retried
  const status = params.get('status') || '';
  const type = params.get('type') || '';
  const set = (k, v) => { const n = new URLSearchParams(params); if (v) n.set(k, v); else n.delete(k); setParams(n, { replace: true }); };
  const admin = user?.role === 'admin';

  const load = useCallback(() => {
    if (!admin) return;
    api.mails({ status: status || undefined, type: type || undefined }).then((r) => {
      setRows(r);
      setOpen((o) => (r.some((m) => m.id === o) ? o : r.find((m) => m.alert?.count > 1)?.id ?? null));   // a grouped alert is shown at once
    }).catch((e) => say(e.message));
  }, [admin, status, type, say]);
  useEffect(() => { setRows(null); load(); }, [load]);

  const retry = async (m) => {
    setBusy(m.id);
    try { await api.retryMail(m.id); say(`Sending again to ${m.to}`); load(); } catch (e) { say(e.message); } finally { setBusy(null); }
  };

  if (user && !admin) return <Navigate to="/" replace />;
  const types = [...new Set([...TYPES, ...(rows ?? []).map((m) => m.type), ...(type ? [type] : [])])];
  const shown = rows?.find((m) => m.id === open);

  return (
    <div className="leads mails">
      <header className="phd gp phd-panel">
        <div className="phd-t">
          <h1 className="ttl">E-mails</h1>
          <p className="mut">Admin only · e-mails Stitch sends to brand teams · customers are never e-mailed</p>
        </div>
        <div className="phd-tools"><Button onClick={load}>Refresh</Button></div>
      </header>

      <div className="lv-bar">
        <div className="seg" role="group" aria-label="Status">
          {[['', 'All'], ['failed', 'Failed'], ['pending', 'Waiting'], ['sent', 'Sent']].map(([k, l]) => <button key={k} type="button" className={status === k ? 'on' : ''} aria-pressed={status === k} onClick={() => set('status', k)}>{l}</button>)}
        </div>
        <Menu align="right" value={type} onChange={(v) => set('type', v)} options={[{ value: '', label: 'Every kind of mail' }, ...types.map((t) => ({ value: t, label: typeLabel(t) }))]}
          trigger={<>{type ? typeLabel(type) : 'Every kind of mail'}<Icon name="chevDown" small /></>} />
      </div>

      <div className={`ml-grid${shown ? ' side' : ''}`}>
        <GlassPanel className="lv-tbl ltbl ml-tbl">
          <table>
            <thead><tr><th>Subject</th><th>To</th><th>When</th><th>Status</th></tr></thead>
            <tbody>
              {(rows ?? []).map((m) => {
                const [tone, text] = STATUS[m.status] ?? [null, m.status];
                const brand = m.brand_id ? brandById(m.brand_id)?.name : m.alert ? 'all brands' : null;
                return (
                  <tr key={m.id} className={`lv-click${open === m.id ? ' on' : ''}`} tabIndex={0} aria-selected={open === m.id}
                    onClick={() => setOpen(open === m.id ? null : m.id)} onKeyDown={(e) => { if (e.key === 'Enter') setOpen(open === m.id ? null : m.id); }}>
                    <td className="ml-subj"><b>{subjectOf(m)}{m.alert?.count > 1 && ` (× ${m.alert.count})`}</b><span className="mut">{[typeLabel(m.type), brand].filter(Boolean).join(' · ')}</span></td>
                    <td className="ml-to">{m.to}</td>
                    <td className="mut">{ago(m.created_at)}</td>
                    <td><span className="ml-st"><Pill tone={tone}>{text}</Pill>
                      {m.status === 'failed' && <Button small disabled={busy === m.id} onClick={(e) => { e.stopPropagation(); retry(m); }}>{busy === m.id ? 'Sending…' : 'Retry'}</Button>}</span></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {rows && rows.length === 0 && <p className="mut lv-empty">{status || type ? 'No e-mails match these filters.' : 'No e-mails yet. They appear when an order is opened, a payment is due, a spec changes or a shipment moves.'}</p>}
          {!rows && <p className="mut lv-empty">Loading…</p>}
        </GlassPanel>
        {shown && <Side m={shown} onRetry={retry} busy={busy === shown.id} />}
      </div>
    </div>
  );
}

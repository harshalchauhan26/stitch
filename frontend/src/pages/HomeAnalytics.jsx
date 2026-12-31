import { useEffect, useState } from 'react';
import { Avatar, Button, GlassPanel, Pill } from '../components/ui.jsx';
import api from '../api/http.js';
import { useApp } from '../context/AppContext.jsx';
import { dayLabel, plural } from '../lib/format.js';
import { who } from '../lib/inbox.js';

const PERIODS = [[1, 'Today'], [7, '7 days'], [30, '30 days']];
const VERDICT = { good: ['ok', 'check', 'Good'], okay: ['missing', undefined, 'Okay'], poor: ['blocking', undefined, 'Poor'] };
const PART = { answered: 'To improve: answer the full question', clear: 'To improve: write clearer replies', next_step: 'To improve: give a next step' };
const mins = (m) => (m == null ? '—' : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60 ? `${m % 60} min` : ''}`.trim());
const pct = (n, of) => (of ? Math.round((n / of) * 100) : null);
const show = (n, unit = '') => (n == null ? '—' : `${n}${unit}`);
const sum = (a, f) => a.reduce((n, x) => n + f(x), 0);

function Verdict({ v }) {
  if (!v) return <Pill>Too few chats</Pill>;
  const [tone, icon, text] = VERDICT[v];
  return <Pill tone={tone} icon={icon}>{text}</Pill>;
}
/** The part of the reply score that pulls it down most; nothing to say when all are fine. */
const weakest = (q) => { const [k, n] = Object.keys(PART).map((p) => [p, q[p]]).sort((a, b) => a[1] - b[1])[0]; return n != null && n < 75 ? PART[k] : null; };

/** One bar per day, one colour; the count shows on hover or focus, and all of them in the table underneath. */
function PerDay({ dates, counts }) {
  const max = Math.max(1, ...counts), top = counts.indexOf(max), every = Math.ceil(dates.length / 7);
  return (
    <>
      <div className="bars" role="group" aria-label="Qualified leads per day">
        {dates.map((d, i) => (
          <div key={d} className="bar-c" tabIndex={0} aria-label={`${dayLabel(d)}: ${counts[i]}`}>
            <span className="bar-w">
              {(dates.length <= 7 || (i === top && counts[i] > 0)) && <span className="bar-n">{counts[i]}</span>}
              <span className="bar" style={{ height: `${(counts[i] / max) * 100}%` }} />
            </span>
            <span className="bar-d">{i % every === 0 ? dayLabel(d) : ''}</span>
            <span className={`bar-tip${i < 2 ? ' l' : i > dates.length - 3 ? ' r' : ''}`}><b>{counts[i]}</b> qualified · {dayLabel(d)}</span>
          </div>
        ))}
      </div>
      <details className="bars-t">
        <summary>Show as a table</summary>
        <table><thead><tr><th>Day</th><th className="num">Qualified leads</th></tr></thead>
          <tbody>{dates.map((d, i) => <tr key={d}><td>{dayLabel(d)}</td><td className="num">{counts[i]}</td></tr>)}</tbody></table>
      </details>
    </>
  );
}

/** Admins only: how each brand answers its customers, how good the replies are, and how many leads turn into buyers. */
export default function HomeAnalytics() {
  const { brand, brandById, say } = useApp();
  const [days, setDays] = useState(7);
  const [d, setD] = useState(null);
  const [run, setRun] = useState(0);                                     // Refresh: counts again, keeping the old numbers on screen
  const [busy, setBusy] = useState(false);
  useEffect(() => { setD(null); }, [days]);
  useEffect(() => {
    let live = true;
    setBusy(true);
    api.analytics(days).then((x) => live && setD(x)).catch((e) => live && say(e.message)).finally(() => live && setBusy(false));
    return () => { live = false; };
  }, [days, run, say]);

  const period = (
    <div className="seg" role="group" aria-label="Period">
      {PERIODS.map(([n, text]) => <button key={n} type="button" aria-pressed={days === n} className={days === n ? 'on' : ''} onClick={() => setDays(n)}>{text}</button>)}
    </div>
  );
  if (!d) return <><div className="ha-bar">{period}</div><span className="mut">Counting…</span></>;

  const rows = d.brands.filter((b) => brand === 'ALL' || b.id === brand);
  const weak = d.weak_chats.filter((c) => brand === 'ALL' || c.brand_id === brand).slice(0, 12);
  const asked = sum(rows, (b) => b.replies.asked), rated = sum(rows, (b) => b.quality.rated);
  const TILES = [
    ['Reply rate', show(pct(sum(rows, (b) => b.replies.answered), asked), '%'), `of ${plural(asked, 'customer question')}`],
    ['Took over 1.5 hours', show(pct(sum(rows, (b) => b.replies.slow), asked), '%'), plural(sum(rows, (b) => b.replies.slow), 'slow or missing reply', 'slow or missing replies')],
    ['Reply quality', rated ? `${Math.round(sum(rows, (b) => (b.quality.score ?? 0) * b.quality.rated) / rated)}/100` : '—', rated ? `${plural(rated, 'chat')} checked by AI` : 'No chats checked yet'],
    ['Qualified leads', sum(rows, (b) => b.qualified), `${plural(sum(rows, (b) => b.new_leads), 'new lead')} added in the same time`],
  ];
  return (
    <>
      <div className="ha-bar">{period}<span className="mut">Reply time counts 9 am to 9 pm only. A closing “ok, thanks” does not need a reply.</span>
        <span style={{ flexGrow: 1 }} /><span className="mut">Counted at {new Date(d.at).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })}</span>
        <Button small disabled={busy} onClick={() => setRun((n) => n + 1)}>{busy ? 'Counting…' : 'Refresh'}</Button></div>
      <div className="tiles">
        {TILES.map(([label, n, note]) => <div key={label} className="gp tile still"><span className="mut">{label}</span><span className="tile-n">{n}</span><span className="mut ha-note">{note}</span></div>)}
      </div>
      <GlassPanel>
        <div className="ph-h"><h2>By brand</h2></div>
        <div className="ltbl ha-tbl">
          <table>
            <thead><tr><th>Brand</th><th>Reply speed</th><th className="num">Replied</th><th className="num">Usual reply</th><th className="num">Over 1.5 h</th><th className="num">Waiting now</th><th>Reply quality</th><th className="num">New leads</th><th className="num">Qualified</th></tr></thead>
            <tbody>
              {rows.map((b) => (
                <tr key={b.id}>
                  <td><b>{b.name}</b></td>
                  <td><Verdict v={b.replies.verdict} /></td>
                  <td className="num">{show(b.replies.rate, '%')}</td>
                  <td className="num">{mins(b.replies.median_minutes)}</td>
                  <td className="num">{show(b.replies.slow_pct, '%')}</td>
                  <td className="num">{b.replies.waiting}</td>
                  <td><span className="ha-q"><Verdict v={b.quality.verdict} />{b.quality.score != null && <span className="m">{b.quality.score}</span>}</span>{b.quality.verdict && weakest(b.quality) && <span className="mut ha-note">{weakest(b.quality)}</span>}</td>
                  <td className="num">{b.new_leads}</td>
                  <td className="num"><b>{b.qualified}</b></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="mut ha-foot">Reply speed: Good when at most 1 in 10 replies takes over 1.5 hours, Okay up to 1 in 4, Poor above that. Reply quality: did the reply answer the question, was it clear, did it give a next step.</p>
      </GlassPanel>
      <div className={days > 1 ? 'home-grid even' : ''}>
        {days > 1 && (
          <GlassPanel>
            <div className="ph-h"><h2>Qualified leads per day</h2></div>
            <PerDay dates={d.dates} counts={d.dates.map((_, i) => sum(rows, (b) => b.qualified_by_day[i]))} />
          </GlassPanel>
        )}
        <GlassPanel>
          <div className="ph-h"><h2>Chats with weak replies</h2></div>
          <div className="home-list">
            {weak.map((c) => (
              <div key={c.conversation_id} className="need">
                <Avatar name={who(c.client).name} label={who(c.client).label} />
                <span className="need-t"><span><b>{who(c.client).name}</b> <span className="mut">· {brandById(c.brand_id)?.name ?? ''}</span></span><span className="mut ha-tip">{c.tip}</span></span>
                <span className="m" title="Reply quality out of 100">{c.score}</span>
                <Button small to={`/chats/${c.conversation_id}`}>Open chat</Button>
              </div>
            ))}
            {weak.length === 0 && <div className="need"><span /><span className="mut">{rated ? 'No weak replies in this period' : 'The AI checks chats once they have been quiet for 2 hours'}</span></div>}
          </div>
        </GlassPanel>
      </div>
    </>
  );
}

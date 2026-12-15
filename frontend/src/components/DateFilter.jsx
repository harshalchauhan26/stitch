// A date filter for a list already loaded in the page: a preset range, or two dates picked by hand. Local days, ends included.
const RANGES = [['', 'any time'], ['today', 'Today'], ['yesterday', 'Yesterday'], ['7', 'Last 7 days'], ['30', 'Last 30 days'], ['month', 'This month'], ['pick', 'Pick dates…']];
export const NO_DATES = { range: '', from: '', to: '' };
const day = (d, n = 0) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const local = (iso) => { const [y, m, d] = iso.split('-').map(Number); return new Date(y, m - 1, d); };

export function inRange(ts, f) {
  if (!f.range) return true;
  if (!ts) return false;
  const t = new Date(ts), now = day(new Date()), end = day(now, 1);
  const [a, b] = {
    today: [now, end], yesterday: [day(now, -1), now], 7: [day(now, -6), end], 30: [day(now, -29), end],
    month: [new Date(now.getFullYear(), now.getMonth(), 1), end],
    pick: [f.from ? local(f.from) : new Date(0), f.to ? day(local(f.to), 1) : new Date(8.64e15)],
  }[f.range];
  return t >= a && t < b;
}

// label says which date: "Added", "Last message", "Placed"
export default function DateFilter({ label, value, onChange }) {
  const set = (k) => (e) => onChange({ ...value, [k]: e.target.value });
  return (
    <div className="dfilt" role="group" aria-label={`${label} date`}>
      <select className="inp" aria-label={`${label} date`} value={value.range} onChange={set('range')}>
        {RANGES.map(([k, t]) => <option key={k} value={k}>{`${label}: ${t}`}</option>)}
      </select>
      {value.range === 'pick' && (
        <>
          <input type="date" className="inp" aria-label="From" value={value.from} max={value.to || undefined} onChange={set('from')} />
          <input type="date" className="inp" aria-label="To" value={value.to} min={value.from || undefined} onChange={set('to')} />
        </>
      )}
    </div>
  );
}

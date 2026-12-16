import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, NavLink, Navigate, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import Icon from '../lib/Icon.jsx';
import { ReadingChats, Upload } from '../components/ChatTools.jsx';
import { Avatar, Button, GlassPanel, Pill } from '../components/ui.jsx';
import api from '../api/http.js';
import { useApp } from '../context/AppContext.jsx';
import { phone, plural, ROLE_LABEL } from '../lib/format.js';

const TYPES = [['text', 'Text'], ['longtext', 'Long text'], ['number', 'Number'], ['currency', 'Amount (₹)'], ['date', 'Date'], ['select', 'Dropdown'], ['bool', 'Yes / No'], ['url', 'Link']];
const DEFAULT_PIPELINE = [['New', 'open'], ['Qualifying', 'open'], ['Customising', 'open'], ['Quoted', 'open'], ['Awaiting payment', 'open'], ['Won', 'won'], ['Lost', 'lost']];
const box = { padding: 16, display: 'flex', flexDirection: 'column', gap: 12 };

// ------------------------------------------------------------------ pipeline editor
function PipelineEditor({ stages, onChange }) {
  const open = stages.filter((s) => s.type === 'open');
  const set = (i, patch) => onChange(stages.map((s, j) => (j === i ? { ...s, ...patch } : s)));
  const moveOpen = (i, dir) => {
    const j = i + dir;
    if (j < 0 || stages[j]?.type !== 'open') return;
    const next = [...stages]; [next[i], next[j]] = [next[j], next[i]]; onChange(next);
  };
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      {stages.map((s, i) => (
        <div key={i} style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          <span className="m mut" style={{ width: 18, fontSize: 11 }}>{s.type === 'open' ? open.indexOf(s) + 1 : ''}</span>
          <input className="inp" value={s.name} onChange={(e) => set(i, { name: e.target.value })} style={{ width: 220 }} aria-label="Stage name" />
          <span className={`chip ${s.type === 'won' ? 'grn' : s.type === 'lost' ? '' : 'blu'}`}>{s.type === 'won' ? 'won · creates the order' : s.type === 'lost' ? 'lost · closes the lead' : 'open'}</span>
          {s.type === 'open' && <>
            <button type="button" className="tw" aria-label="Up" onClick={() => moveOpen(i, -1)}><Icon name="up" small /></button>
            <button type="button" className="tw" aria-label="Down" onClick={() => moveOpen(i, 1)}><Icon name="down" small /></button>
            {open.length > 1 && <button type="button" className="tw" aria-label="Remove" onClick={() => onChange(stages.filter((_, j) => j !== i))}><Icon name="x" small /></button>}
          </>}
        </div>
      ))}
      <button type="button" className="btn sm" style={{ alignSelf: 'flex-start' }} onClick={() => { const at = stages.findIndex((s) => s.type !== 'open'); const next = [...stages]; next.splice(at, 0, { name: '', type: 'open' }); onChange(next); }}><Icon name="plus" small />Add a stage</button>
    </div>
  );
}

// How much a field matters for this brand. Core fields are always needed; gates are changed by an admin only.
function LevelControl({ f, admin, onChange }) {
  if (f.core) return <span className="chip amb" title="Every lead needs this">Always needed</span>;
  if (f.gate || f.level === 'blocking') {
    if (!admin) return <span className="chip red" title="Stops the next move until filled. Only an admin can change it">Gate</span>;
    return (
      <select className="inp" value={f.level} onChange={(e) => onChange(e.target.value)} style={{ height: 28, fontSize: 12 }} aria-label={`${f.label} level`}>
        <option value="blocking">Gate (blocks the next move)</option><option value="needed">Needed</option><option value="optional">Optional</option>
      </select>
    );
  }
  return (
    <div className="seg" role="group" aria-label={`${f.label} level`}>
      {[['optional', 'Optional'], ['needed', 'Needed']].map(([k, l]) => <button key={k} type="button" className={f.level === k ? 'on' : ''} onClick={() => f.level !== k && onChange(k)}>{l}</button>)}
    </div>
  );
}

// ------------------------------------------------------------------ one brand's setup: pipeline + fields
function BrandSetup({ brand, onSaved }) {
  const { say, user, reloadMe } = useApp();
  const [data, setData] = useState(null);
  const [stages, setStages] = useState(null);
  const [nf, setNf] = useState(null);
  // set when a removed stage still has leads: { busy: [{ stage, leads }], to: the stage that takes them }
  const [moving, setMoving] = useState(null);
  const [add, setAdd] = useState({ key: '', stage: '', level: 'optional' });
  const admin = user?.role === 'admin';
  const load = useCallback(() => api.brandFields(brand.id).then((d) => { setData(d); setStages(d.pipeline.map((s) => ({ ...s, orig: s.name }))); }).catch((e) => say(e.message)), [brand.id, say]);
  useEffect(() => { load(); }, [load]);
  if (!data) return <div className="mut">Loading…</div>;
  const open = data.pipeline.filter((s) => s.type === 'open').map((s) => s.name);
  const dirty = JSON.stringify(stages.map(({ name, type }) => ({ name, type }))) !== JSON.stringify(data.pipeline);

  // without moveTo the API refuses removing a stage that has leads ('stage_not_empty'), which opens the "move the leads" box
  const savePipeline = async (moveTo) => {
    try {
      await api.savePipeline(brand.id, stages.map((s) => ({ name: s.name.trim(), type: s.type, ...(s.type === 'open' && s.orig && s.orig !== s.name.trim() ? { from: s.orig } : {}) })), moveTo);
      setMoving(null); say(moveTo ? `Pipeline saved, leads moved to ${moveTo}` : 'Pipeline saved'); await load(); await reloadMe(); onSaved?.();
    } catch (e) {
      if (e.code === 'stage_not_empty') { setMoving({ busy: e.stages, to: '' }); return; }
      say(e.message);
    }
  };
  const update = async (key, body, msg) => { try { const d = await api.updateBrandField(brand.id, key, body); setData(d); say(msg); } catch (e) { say(e.message); } };
  const createField = async () => {
    try {
      const d = await api.addBrandField(brand.id, { ...nf, options: nf.type === 'select' ? nf.options.split(',').map((x) => x.trim()).filter(Boolean) : undefined });
      setData(d); setNf(null); say(`${nf.label} added to ${brand.name}`);
    } catch (e) { say(e.message); }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <section className="tbl" style={box}>
        <div className="lbl">{brand.name} · stages</div>
        <span className="mut" style={{ fontSize: 12 }}>The steps this brand's leads go through, in order. Rename, add, move up or down, or remove a stage, then <b>Save stages</b>. Renaming keeps the leads in it; a stage that still has leads cannot be removed. The won stage creates the order. Orders use the same stages for every brand.</span>
        <PipelineEditor stages={stages} onChange={setStages} />
        {dirty && <div style={{ display: 'flex', gap: 8 }}><button type="button" className="btn pri" onClick={() => savePipeline()}>Save stages</button><button type="button" className="btn gh" onClick={() => { setMoving(null); load(); }}>Undo changes</button></div>}
        {/* a removed stage still has leads: pick an open stage to take them */}
        {moving && (
          <div className="chip amb" style={{ height: 'auto', padding: 12, whiteSpace: 'normal', flexDirection: 'column', alignItems: 'flex-start', gap: 8 }}>
            <span>{moving.busy.map((b) => `${plural(b.leads, 'lead')} in "${b.stage}"`).join(', ')} would be left without a stage. Move them to:</span>
            <span style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <select className="inp" aria-label="Move leads to" value={moving.to} onChange={(e) => setMoving({ ...moving, to: e.target.value })}>
                <option value="">Choose a stage…</option>
                {stages.filter((s) => s.type === 'open' && s.name.trim()).map((s) => <option key={s.name} value={s.name.trim()}>{s.name.trim()}</option>)}
              </select>
              <button type="button" className="btn pri" disabled={!moving.to} onClick={() => savePipeline(moving.to)}>Move leads and save</button>
              <button type="button" className="btn gh" onClick={() => setMoving(null)}>Cancel</button>
            </span>
          </div>
        )}
      </section>

      <section className="tbl" style={box}>
        <div className="lbl">{brand.name} · fields by stage</div>
        <span className="mut" style={{ fontSize: 12 }}>What this brand asks at each stage. Switch a field between <b>Optional</b> and <b>Needed</b> (needed fields show up as gaps), move it to another stage, or remove it. Customer name, phone and product are always needed. <b>Gates</b> stop the next move until filled and can only be changed by an admin.</span>
        {data.pipeline.filter((s) => s.type === 'open').map((s) => {
          const here = data.fields.filter((f) => f.stage === s.name && f.level);
          return (
            <div key={s.name} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <div style={{ fontWeight: 600, fontSize: 12, marginTop: 6 }}>{s.name}</div>
              {here.map((f) => (
                <div key={f.key} style={{ display: 'grid', gridTemplateColumns: '1fr 120px 150px 190px 70px', gap: 8, alignItems: 'center', fontSize: 12, padding: '4px 0', borderTop: '1px solid var(--ln2)' }}>
                  <span style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                    {f.label}{f.custom && <span className="chip blu" style={{ fontSize: 11, height: 18 }}>brand</span>}
                    {f.computed && <span className="chip" style={{ fontSize: 11, height: 18 }} title="Filled in from payments, not typed">filled by Stitch</span>}
                    {(admin || f.custom) && !f.computed && (
                      <button type="button" className="btn gh sm" style={{ fontSize: 11, height: 18 }}
                        title={`Words customers use for ${f.label}. The AI reads them, and a value whose chat words name this field is moved here.${f.custom ? '' : ' Shared field: applies to every brand.'}`}
                        onClick={() => { const v = window.prompt(`Words customers use for ${f.label} (comma separated)`, (f.aliases ?? []).join(', ')); if (v != null) update(f.key, { aliases: v.split(',').map((x) => x.trim()).filter(Boolean) }, `Words for ${f.label} saved`); }}>
                        AI words{f.aliases?.length ? ` · ${f.aliases.length}` : ''}
                      </button>
                    )}
                  </span>
                  <span className="mut">{f.scope === 'item' ? 'each product' : f.scope === 'client' ? 'customer' : 'lead'} · {TYPES.find((t) => t[0] === f.type)?.[1] ?? f.type}</span>
                  <select className="inp" value={f.stage} aria-label={`${f.label} stage`} onChange={(e) => update(f.key, { stage: e.target.value }, `${f.label} moved to ${e.target.value}`)} style={{ height: 28, fontSize: 12 }}>{open.map((x) => <option key={x}>{x}</option>)}</select>
                  <LevelControl f={f} admin={admin} onChange={(level) => update(f.key, { level }, `${f.label} is now ${level === 'blocking' ? 'a gate' : level}`)} />
                  {!f.core && (!(f.gate || f.level === 'blocking') || admin)
                    ? <button type="button" className="btn gh sm" title={`Stop asking for ${f.label} on ${brand.name} leads`} onClick={() => window.confirm(`Remove "${f.label}" from ${brand.name}? Values already entered are kept, and you can add it back below.`) && update(f.key, { level: null }, `${f.label} removed from ${brand.name}`)}>Remove</button>
                    : <span />}
                </div>
              ))}
              {here.length === 0 && <span className="mut" style={{ fontSize: 12 }}>Nothing asked at this stage.</span>}
            </div>
          );
        })}
        {nf ? (
          <div style={{ display: 'grid', gridTemplateColumns: '150px 1fr', gap: 8, alignItems: 'center', padding: 12, border: '1px solid var(--gold)', borderRadius: 8 }}>
            <span className="lbl" style={{ gridColumn: '1 / -1' }}>New field for {brand.name}</span>
            <span className="mut">Label</span><input className="inp" value={nf.label} onChange={(e) => setNf({ ...nf, label: e.target.value })} placeholder="e.g. Resizing allowed" autoFocus />
            <span className="mut">Type</span><select className="inp" value={nf.type} onChange={(e) => setNf({ ...nf, type: e.target.value })}>{TYPES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
            {nf.type === 'select' && <><span className="mut">Options</span><input className="inp" value={nf.options} onChange={(e) => setNf({ ...nf, options: e.target.value })} placeholder="Comma separated, e.g. No, Once, Twice" /></>}
            <span className="mut">Asked for</span><select className="inp" value={nf.scope} onChange={(e) => setNf({ ...nf, scope: e.target.value })}><option value="lead">The lead (once)</option><option value="item">Each product</option></select>
            <span className="mut">At stage</span><select className="inp" value={nf.stage} onChange={(e) => setNf({ ...nf, stage: e.target.value })}>{open.map((x) => <option key={x}>{x}</option>)}</select>
            <span className="mut">Level</span><select className="inp" value={nf.level} onChange={(e) => setNf({ ...nf, level: e.target.value })}><option value="optional">Optional</option><option value="needed">Needed (shows as a gap)</option></select>
            <span />
            <div style={{ display: 'flex', gap: 8 }}><button type="button" className="btn pri" disabled={!nf.label.trim() || (nf.type === 'select' && !nf.options.trim())} onClick={createField}>Add field</button><button type="button" className="btn gh" onClick={() => setNf(null)}>Cancel</button></div>
          </div>
        ) : (
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <button type="button" className="btn pri" onClick={() => setNf({ label: '', type: 'text', options: '', scope: 'lead', stage: open[0], level: 'optional' })}><Icon name="plus" />New field for {brand.name}</button>
            {data.available.length > 0 && <>
              <span className="mut" style={{ fontSize: 12 }}>or add back a field:</span>
              <select className="inp" value={add.key} onChange={(e) => setAdd({ ...add, key: e.target.value })} style={{ height: 28, fontSize: 12 }} aria-label="Field to add back">
                <option value="">Choose…</option>{data.available.map((f) => <option key={f.key} value={f.key}>{f.label}{f.custom ? ' (brand)' : ''}</option>)}
              </select>
              <select className="inp" value={add.stage || open[0]} onChange={(e) => setAdd({ ...add, stage: e.target.value })} style={{ height: 28, fontSize: 12 }} aria-label="At stage">{open.map((x) => <option key={x}>{x}</option>)}</select>
              <select className="inp" value={add.level} onChange={(e) => setAdd({ ...add, level: e.target.value })} style={{ height: 28, fontSize: 12 }} aria-label="Level"><option value="optional">Optional</option><option value="needed">Needed</option></select>
              <button type="button" className="btn sm" disabled={!add.key} onClick={() => { update(add.key, { stage: add.stage || open[0], level: add.level }, 'Field added'); setAdd({ key: '', stage: '', level: 'optional' }); }}>Add</button>
            </>}
          </div>
        )}
      </section>
    </div>
  );
}

// ------------------------------------------------------------------ brands: onboarding + list
const newBrandForm = (templates) => ({ name: '', code: '', template: templates[0]?.key ?? 'womenswear', instagram: '', website: '', phones: '', teams: [], custom: false, stages: DEFAULT_PIPELINE.map(([name, type]) => ({ name, type })) });

function BrandsTab() {
  const { say, reloadMe, user } = useApp();
  const [params] = useSearchParams();
  const [brands, setBrands] = useState(null);
  const [teams, setTeams] = useState([]);
  const [templates, setTemplates] = useState([]);
  const [sel, setSel] = useState(params.get('brand'));        // /settings/fields?brand=<id> opens that brand, ?onboard=1 the onboarding form
  const [form, setForm] = useState(null);
  const [check, setCheck] = useState(null);
  const timer = useRef();
  const admin = user?.role === 'admin';
  const load = useCallback(() => Promise.all([api.brands().then(setBrands), api.teams().then(setTeams), api.templates().then(setTemplates)]).catch((e) => say(e.message)), [say]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { if (admin && params.get('onboard') && templates.length) setForm((x) => x ?? newBrandForm(templates)); }, [admin, params, templates]);

  // live duplicate check while typing
  useEffect(() => {
    clearTimeout(timer.current);
    if (!form || (!form.name && !form.code && !form.instagram && !form.website && !form.phones)) { setCheck(null); return undefined; }
    timer.current = setTimeout(() => {
      const phones = form.phones.split(',').map((x) => x.trim()).filter((x) => x.replace(/\D/g, '').length >= 8);
      api.checkBrand({ name: form.name, code: form.code, instagram: form.instagram, website: form.website, ...(phones.length ? { phone: phones[0] } : {}) }).then(setCheck).catch(() => setCheck(null));
    }, 300);
    return () => clearTimeout(timer.current);
  }, [form]);

  const onboard = async () => {
    try {
      const b = await api.createBrand({
        name: form.name, code: form.code, template_key: form.template, instagram: form.instagram || undefined, website: form.website || undefined,
        whatsapp_numbers: form.phones.split(',').map((x) => x.trim()).filter(Boolean), team_ids: form.teams, confirm_similar: form.confirmSimilar || undefined,
        lead_pipeline: form.custom ? form.stages.map(({ name, type }) => ({ name: name.trim(), type })) : undefined,
      });
      say(`${b.name} onboarded`); setForm(null); setCheck(null); await load(); await reloadMe(); setSel(b.id);
    } catch (e) { say(e.message); if (e.code === 'similar_brand') setForm((f) => ({ ...f, similar: e.similar })); }
  };

  if (!brands) return <div className="mut">Loading…</div>;
  const selected = brands.find((b) => b.id === sel);
  return (
    <div className="set-bf">
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {brands.map((b) => (
          <button key={b.id} type="button" className="qa" onClick={() => { setSel(b.id); setForm(null); }} style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 6, cursor: 'pointer', borderColor: sel === b.id ? 'var(--gold)' : undefined, font: 'inherit', textAlign: 'left' }}>
            <span style={{ display: 'flex', gap: 8, alignItems: 'center' }}><span className="bd">{b.code}</span><b style={{ fontWeight: 600 }}>{b.name}</b>{b.status === 'archived' && <span className="chip">archived</span>}</span>
            <span className="mut" style={{ fontSize: 11 }}>{b.lead_pipeline.filter((s) => s.type !== 'lost').map((s) => s.name).join(' → ')}</span>
            <span className="mut" style={{ fontSize: 11 }}>{[b.teams?.map((t) => t.name).join(', '), b.whatsapp_accounts?.map((a) => phone(a.phone)).join(', ')].filter(Boolean).join(' · ')}</span>
          </button>
        ))}
        {admin && <button type="button" className="btn pri" onClick={() => { setSel(null); setForm(newBrandForm(templates)); }}><Icon name="plus" />Onboard a brand</button>}
      </div>
      <div>
        {form && (
          <section className="tbl" style={box}>
            <div className="lbl">Onboard a brand</div>
            <div style={{ display: 'grid', gridTemplateColumns: '150px 1fr', gap: '8px 12px', alignItems: 'center' }}>
              <span className="mut">Name</span><input className="inp" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} autoFocus />
              <span className="mut">Short code</span><input className="inp" value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value.toUpperCase() })} placeholder="e.g. NA" style={{ width: 100 }} />
              <span className="mut">Template</span><select className="inp" value={form.template} onChange={(e) => setForm({ ...form, template: e.target.value })}>{templates.map((t) => <option key={t.key} value={t.key}>{t.name}</option>)}</select>
              <span className="mut">Instagram</span><input className="inp" value={form.instagram} onChange={(e) => setForm({ ...form, instagram: e.target.value })} placeholder="@handle" />
              <span className="mut">Website</span><input className="inp" value={form.website} onChange={(e) => setForm({ ...form, website: e.target.value })} />
              <span className="mut">WhatsApp numbers</span><input className="inp" value={form.phones} onChange={(e) => setForm({ ...form, phones: e.target.value })} placeholder="+91 98111 00004, comma separated" />
              <span className="mut">Handled by</span>
              <span style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>{teams.map((t) => <label key={t.id} style={{ display: 'flex', gap: 4, alignItems: 'center' }}><input type="checkbox" checked={form.teams.includes(t.id)} onChange={(e) => setForm({ ...form, teams: e.target.checked ? [...form.teams, t.id] : form.teams.filter((x) => x !== t.id) })} />{t.name}</label>)}</span>
              <span className="mut">Lead pipeline</span>
              <div className="seg" style={{ justifySelf: 'start' }}><button type="button" className={!form.custom ? 'on' : ''} onClick={() => setForm({ ...form, custom: false })}>Standard stages</button><button type="button" className={form.custom ? 'on' : ''} onClick={() => setForm({ ...form, custom: true })}>Custom</button></div>
            </div>
            {form.custom && <PipelineEditor stages={form.stages} onChange={(stages) => setForm({ ...form, stages })} />}
            {check?.conflicts?.map((c, i) => <span key={i} className="chip red" style={{ height: 'auto', padding: 8, whiteSpace: 'normal' }}>{c.message}</span>)}
            {(check?.similar?.length > 0 || form.similar) && !check?.conflicts?.length && (
              <label className="chip amb" style={{ height: 'auto', padding: 8, whiteSpace: 'normal', gap: 8 }}>
                <input type="checkbox" checked={!!form.confirmSimilar} onChange={(e) => setForm({ ...form, confirmSimilar: e.target.checked })} />
                A similar brand exists: {(check?.similar ?? form.similar).map((s) => s.name).join(', ')}. Tick if this is a different brand.
              </label>
            )}
            <div style={{ display: 'flex', gap: 8 }}>
              <button type="button" className="btn pri" disabled={!form.name.trim() || !form.code.trim() || check?.conflicts?.length > 0} onClick={onboard}>Onboard</button>
              <button type="button" className="btn gh" onClick={() => { setForm(null); setCheck(null); }}>Cancel</button>
            </div>
          </section>
        )}
        {selected && !form && <BrandSetup key={selected.id} brand={selected} onSaved={load} />}
        {!selected && !form && <p className="mut">Pick a brand to set up its pipeline and fields{admin ? ', or onboard a new one' : ''}.</p>}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ a brand's WhatsApp numbers (admins)
// Live messages reach Stitch only for a number whose PayPerWA channel id is set here.
function WhatsappNumbers({ brand, onSaved }) {
  const { say } = useApp();
  const [list, setList] = useState(null);
  const [edit, setEdit] = useState({});
  const [add, setAdd] = useState('');
  const [addName, setAddName] = useState('');
  const [names, setNames] = useState({});
  const load = useCallback(() => api.whatsappAccounts(brand.id).then(setList).catch((e) => say(e.message)), [brand.id, say]);
  useEffect(() => { load(); }, [load]);
  const run = async (fn, msg) => { try { await fn(); await load(); onSaved?.(); say(msg); return true; } catch (e) { say(e.message); return false; } };
  if (!list) return null;
  return (
    <section className="tbl" style={{ ...box, marginBottom: 16 }}>
      <div className="lbl">WhatsApp numbers</div>
      {list.map((a) => {
        const v = edit[a.id] ?? a.payperwa_channel_id ?? '';
        const nameV = names[a.id] ?? a.display_name ?? '';
        return (
          <div key={a.id} style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <b style={{ fontWeight: 600, minWidth: 140 }}>{phone(a.phone)}</b>
            <input className="inp" value={nameV} onChange={(e) => setNames({ ...names, [a.id]: e.target.value })} placeholder="Name, e.g. Delivery updates" aria-label={`Name for ${a.phone}`} style={{ width: 190 }} />
            <button type="button" className="btn sm" disabled={!nameV.trim() || nameV.trim() === (a.display_name ?? '')} onClick={() => run(() => api.renameWhatsappAccount(a.id, nameV.trim()), 'Name saved')}>Save name</button>
            <input className="inp" value={v} onChange={(e) => setEdit({ ...edit, [a.id]: e.target.value })} placeholder="PayPerWA channel id" aria-label={`PayPerWA channel id for ${a.phone}`} style={{ width: 240 }} />
            <button type="button" className="btn sm" disabled={v === (a.payperwa_channel_id ?? '')} onClick={() => run(() => api.setPayperwaChannel(a.id, v.trim()), 'Channel saved')}>Save</button>
            <span className="chip">{a.payperwa_channel_id ? 'live messages on' : 'not connected'}</span>
          </div>
        );
      })}
      <div style={{ display: 'flex', gap: 8 }}>
        <input className="inp" value={add} onChange={(e) => setAdd(e.target.value)} placeholder="+91 98111 00004" aria-label="New WhatsApp number" />
        <input className="inp" value={addName} onChange={(e) => setAddName(e.target.value)} placeholder="Name (optional), e.g. Delivery updates" aria-label="Name of the new number" style={{ width: 240 }} />
        <button type="button" className="btn" disabled={!add.trim()} onClick={() => run(() => api.addWhatsappAccount(brand.id, add.trim(), addName.trim()), 'Number added').then((ok) => { if (ok) { setAdd(''); setAddName(''); } })}>Add number</button>
      </div>
    </section>
  );
}

// ------------------------------------------------------------------ teams
function TeamsTab() {
  const { say, reloadMe } = useApp();
  const [teams, setTeams] = useState(null);
  const [brands, setBrands] = useState([]);
  const [users, setUsers] = useState([]);
  const [name, setName] = useState('');
  const load = useCallback(() => Promise.all([api.teams().then(setTeams), api.brands().then(setBrands), api.users().then(setUsers)]).catch((e) => say(e.message)), [say]);
  useEffect(() => { load(); }, [load]);
  const run = async (fn, msg) => { try { await fn(); await load(); await reloadMe(); say(msg); return true; } catch (e) { say(e.message); return false; } };
  if (!teams) return <div className="mut">Loading…</div>;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14, maxWidth: 900 }}>
      <p className="mut" style={{ margin: 0 }}>A team handles a set of brands; anyone in the team can work on any of its brands. People can be in more than one team.</p>
      {teams.map((t) => (
        <section key={t.id} className="tbl" style={box}>
          <b style={{ fontWeight: 600 }}>{t.name}</b>
          <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'center' }}>
            <span className="lbl">Brands</span>
            {brands.map((b) => {
              const on = t.brands.some((x) => x.id === b.id);
              return <label key={b.id} style={{ display: 'flex', gap: 4, alignItems: 'center' }}><input type="checkbox" checked={on} onChange={() => run(() => api.updateTeam(t.id, { brand_ids: on ? t.brands.filter((x) => x.id !== b.id).map((x) => x.id) : [...t.brands.map((x) => x.id), b.id] }), `${t.name} updated`)} />{b.name}</label>;
            })}
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
            <span className="lbl">Members</span>
            {t.members.map((m) => <span key={m.id} className="chip">{m.name} · {ROLE_LABEL[m.role]}</span>)}
            <select className="inp" value="" onChange={(e) => e.target.value && run(() => api.updateUser(e.target.value, { team_ids: [...(users.find((u) => u.id === e.target.value)?.team_ids ?? []), t.id] }), 'Member added')} style={{ height: 28, fontSize: 12 }}>
              <option value="">Add someone…</option>{users.filter((u) => !t.members.some((m) => m.id === u.id)).map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
            </select>
          </div>
        </section>
      ))}
      <div style={{ display: 'flex', gap: 8 }}><input className="inp" placeholder="New team name" value={name} onChange={(e) => setName(e.target.value)} /><button type="button" className="btn pri" disabled={!name.trim()} onClick={() => run(() => api.createTeam({ name }), `${name} created`).then((ok) => ok && setName(''))}>Add team</button></div>
    </div>
  );
}

// ------------------------------------------------------------------ people
function PeopleTab() {
  const { say } = useApp();
  const [users, setUsers] = useState(null);
  const [teams, setTeams] = useState([]);
  const [f, setF] = useState(null);
  const load = useCallback(() => Promise.all([api.users().then(setUsers), api.teams().then(setTeams)]).catch((e) => say(e.message)), [say]);
  useEffect(() => { load(); }, [load]);
  if (!users) return <div className="mut">Loading…</div>;
  const teamName = (id) => teams.find((t) => t.id === id)?.name;
  const create = async () => { try { await api.createUser(f); setF(null); await load(); say(`${f.name} added`); } catch (e) { say(e.message); } };
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14, maxWidth: 900 }}>
      <div className="tbl">
        <div className="r h" style={{ gridTemplateColumns: '1fr 1.2fr 140px 1fr' }}><span>Name</span><span>Email</span><span>Role</span><span>Teams</span></div>
        {users.map((u) => (
          <div key={u.id} className="r" style={{ gridTemplateColumns: '1fr 1.2fr 140px 1fr' }}>
            <span>{u.name}</span><span className="mut">{u.email}</span><span>{ROLE_LABEL[u.role]}</span><span className="mut">{u.team_ids.map(teamName).filter(Boolean).join(', ') || '—'}</span>
          </div>
        ))}
      </div>
      {f ? (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <input className="inp" placeholder="Name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
          <input className="inp" placeholder="Email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} />
          <input className="inp" type="password" placeholder="Password (8+)" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} />
          <select className="inp" value={f.role} onChange={(e) => setF({ ...f, role: e.target.value })}>{Object.entries(ROLE_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
          <select className="inp" value={f.team_ids[0] ?? ''} onChange={(e) => setF({ ...f, team_ids: e.target.value ? [e.target.value] : [] })}><option value="">No team</option>{teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select>
          <button type="button" className="btn pri" onClick={create}>Add person</button><button type="button" className="btn gh" onClick={() => setF(null)}>Cancel</button>
        </div>
      ) : <button type="button" className="btn pri" style={{ alignSelf: 'flex-start' }} onClick={() => setF({ name: '', email: '', password: '', role: 'sales', team_ids: [] })}><Icon name="plus" />Add a person</button>}
    </div>
  );
}

// ------------------------------------------------------------------ PayPerWA webhooks (admins)
// One signing secret per PayPerWA account; Stitch accepts calls signed with any active one. The URL is the same for all.
function PayperwaTab() {
  const { say } = useApp();
  const [data, setData] = useState(null);
  const [name, setName] = useState('');
  const [secret, setSecret] = useState('');
  const url = `${window.location.origin}/api/whatsapp/payperwa`;
  const load = useCallback(() => api.payperwaEndpoints().then(setData).catch((e) => say(e.message)), [say]);
  useEffect(() => { load(); }, [load]);
  const run = async (fn, msg) => { try { await fn(); await load(); say(msg); return true; } catch (e) { say(e.message); return false; } };
  if (!data) return <div className="mut">Loading…</div>;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14, maxWidth: 900 }}>
      <section className="tbl" style={box}>
        <div className="lbl">Webhook URL for PayPerWA</div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <code className="m" style={{ overflowWrap: 'anywhere' }}>{url}</code>
          <button type="button" className="btn sm" onClick={() => navigator.clipboard?.writeText(url).then(() => say('Copied'))}>Copy</button>
        </div>
        <span className="mut" style={{ fontSize: 12 }}>In PayPerWA: Settings, API, Webhook Events, Add Webhook Endpoint. Paste this URL, tick Message Received and Message Sent, create it, then add the signing secret it shows below. Which brand a message belongs to comes from each brand's WhatsApp numbers (Settings, Brands).</span>
      </section>
      <div className="tbl">
        {data.endpoints.length > 0 && <div className="r h" style={{ gridTemplateColumns: '1.2fr 120px 1fr 80px 150px' }}><span>Name</span><span>Secret</span><span>Last call</span><span>Calls</span><span /></div>}
        {data.endpoints.map((e) => (
          <div key={e.id} className="r" style={{ gridTemplateColumns: '1.2fr 120px 1fr 80px 150px' }}>
            <span><b style={{ fontWeight: 500 }}>{e.name}</b>{!e.active && <span className="chip" style={{ marginLeft: 8 }}>paused</span>}</span>
            <span className="m mut">whsec_{e.secret_hint}</span>
            <span className="mut" style={{ fontSize: 12 }}>{e.last_call_at ? new Date(e.last_call_at).toLocaleString('en-IN') : 'no call yet'}</span>
            <span className="m">{e.calls}</span>
            <span style={{ display: 'flex', gap: 6, justifySelf: 'end' }}>
              <button type="button" className="btn gh sm" onClick={() => run(() => api.updatePayperwaEndpoint(e.id, { active: !e.active }), e.active ? 'Paused' : 'Resumed')}>{e.active ? 'Pause' : 'Resume'}</button>
              <button type="button" className="btn gh sm" onClick={() => window.confirm(`Remove "${e.name}"? Calls signed with its secret will be refused.`) && run(() => api.deletePayperwaEndpoint(e.id), 'Removed')}>Remove</button>
            </span>
          </div>
        ))}
        {data.env_secrets > 0 && <div className="r" style={{ gridTemplateColumns: '1fr' }}><span className="mut" style={{ fontSize: 12 }}>{plural(data.env_secrets, 'more signing secret')} set on the server (PAYPERWA_WEBHOOK_SECRET) also work.</span></div>}
        {!data.endpoints.length && !data.env_secrets && <div className="r" style={{ gridTemplateColumns: '1fr' }}><span className="mut">No webhook added yet: PayPerWA calls are refused until you add one.</span></div>}
      </div>
      <section style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <input className="inp" placeholder="Name, e.g. Rohit Bal account" aria-label="Webhook name" value={name} onChange={(e) => setName(e.target.value)} style={{ width: 240 }} />
        <input className="inp" placeholder="Signing secret: whsec_…" aria-label="Signing secret" value={secret} onChange={(e) => setSecret(e.target.value)} style={{ width: 340 }} autoComplete="off" />
        <button type="button" className="btn pri" disabled={!name.trim() || !secret.trim()} onClick={async () => { if (await run(() => api.addPayperwaEndpoint(name.trim(), secret.trim()), 'Webhook added')) { setName(''); setSecret(''); } }}><Icon name="plus" />Add webhook</button>
      </section>
    </div>
  );
}

// ------------------------------------------------------------------ API keys (admins)
// Keys another system (GMS) reads the lead feed with. A key is shown once when made; Stitch keeps only a hash of it.
const when = (d) => (d ? new Date(d).toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : null);
function ApiKeysTab() {
  const { say } = useApp();
  const [keys, setKeys] = useState(null);
  const [brands, setBrands] = useState([]);
  const [form, setForm] = useState({ name: '', brand_ids: [], expires_on: '' });
  const [made, setMade] = useState(null);                   // the key just made: its only showing
  const feedUrl = `${window.location.origin}/api/v1/gms/leads`;
  const load = useCallback(() => api.apiKeys().then(setKeys).catch((e) => say(e.message)), [say]);
  useEffect(() => { load(); api.brands().then(setBrands).catch(() => {}); }, [load]);
  const copy = (text) => navigator.clipboard?.writeText(text).then(() => say('Copied'));
  const brandNames = (ids) => (ids.length ? ids.map((id) => brands.find((b) => b.id === id)?.code ?? '?').join(', ') : 'All brands');
  const create = async () => {
    try { const k = await api.addApiKey({ ...form, expires_on: form.expires_on || undefined }); setMade(k); setForm({ name: '', brand_ids: [], expires_on: '' }); load(); }
    catch (e) { say(e.message); }
  };
  const revoke = async (k) => {
    if (!window.confirm(`Revoke "${k.name}"? Anything using it is refused straight away. This cannot be undone.`)) return;
    try { await api.revokeApiKey(k.id); say('Revoked'); load(); } catch (e) { say(e.message); }
  };
  const toggle = (id) => setForm((f) => ({ ...f, brand_ids: f.brand_ids.includes(id) ? f.brand_ids.filter((x) => x !== id) : [...f.brand_ids, id] }));
  if (!keys) return <div className="mut">Loading…</div>;
  const cols = { gridTemplateColumns: '1.1fr 1fr 1.2fr 1.2fr 70px 90px' };
  return (
    <GlassPanel className="set-card">
      <div className="set-h"><h2>API keys</h2><span className="mut">Keys that let another system, such as GMS, read Stitch's leads. No customer names, phone numbers or emails are sent.</span></div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <section className="tbl" style={box}>
        <div className="lbl">Lead feed address</div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <code className="m" style={{ overflowWrap: 'anywhere' }}>{feedUrl}</code>
          <button type="button" className="btn sm" onClick={() => copy(feedUrl)}>Copy</button>
        </div>
        <span className="mut" style={{ fontSize: 12 }}>The other system sends its key in the x-api-key header. Give its developer the feed instructions (docs/GMS_API.md) and the key, separately.</span>
      </section>

      {made && (
        <section className="tbl" style={{ ...box, borderColor: 'var(--accent, #2f9e44)' }} role="status">
          <div className="lbl">New key for {made.name}: copy it now</div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <code className="m" style={{ overflowWrap: 'anywhere' }}>{made.key}</code>
            <button type="button" className="btn pri sm" onClick={() => copy(made.key)}>Copy key</button>
            <button type="button" className="btn gh sm" onClick={() => setMade(null)}>Done</button>
          </div>
          <span className="mut" style={{ fontSize: 12 }}>This is the only time it is shown. Stitch keeps only a scrambled copy. If it is lost, revoke it and make a new one. Send it privately, not with the instructions.</span>
        </section>
      )}

      <div className="tbl">
        <div className="r h" style={cols}><span>Name</span><span>Brands</span><span>Made</span><span>Last used</span><span>Calls</span><span /></div>
        {keys.map((k) => (
          <div key={k.id} className="r" style={{ ...cols, opacity: k.status === 'active' ? 1 : 0.6 }}>
            <span><b style={{ fontWeight: 500 }}>{k.name}</b> <span className="m mut">…{k.hint}</span>
              {k.status === 'expired' && <span className="chip" style={{ marginLeft: 8 }}>expired</span>}
              {k.status === 'active' && k.expires_at && <span className="mut" style={{ display: 'block', fontSize: 12 }}>expires {when(k.expires_at)}</span>}
              {k.status === 'revoked' && <span className="mut" style={{ display: 'block', fontSize: 12 }}>Revoked by {k.revoked_by ?? 'an admin'}, {when(k.revoked_at)}</span>}
            </span>
            <span>{brandNames(k.brand_ids)}</span>
            <span className="mut" style={{ fontSize: 12 }}>{when(k.created_at)}{k.created_by ? ` by ${k.created_by}` : ''}</span>
            <span className="mut" style={{ fontSize: 12 }}>{when(k.last_used_at) ?? 'never'}</span>
            <span className="m">{k.uses}</span>
            <span style={{ justifySelf: 'end' }}>{k.status === 'active' && <button type="button" className="btn gh sm" onClick={() => revoke(k)}>Revoke</button>}</span>
          </div>
        ))}
        {!keys.length && <div className="r" style={{ gridTemplateColumns: '1fr' }}><span className="mut">No keys yet: nothing outside Stitch can read the lead feed.</span></div>}
      </div>

      <section className="tbl" style={box}>
        <div className="lbl">Make a key</div>
        <input className="inp" placeholder="Who it is for, e.g. GMS" aria-label="Key name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} style={{ maxWidth: 320 }} />
        <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'center' }}>
          <span className="mut" style={{ fontSize: 13 }}>Brands it can read:</span>
          {brands.map((b) => (
            <label key={b.id} style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 13 }}>
              <input type="checkbox" checked={form.brand_ids.includes(b.id)} onChange={() => toggle(b.id)} />{b.name}
            </label>
          ))}
          <span className="mut" style={{ fontSize: 12 }}>{form.brand_ids.length ? '' : 'none ticked = all brands'}</span>
        </div>
        <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13 }}>
          <span className="mut">Stops working after (optional)</span>
          <input className="inp" type="date" value={form.expires_on} onChange={(e) => setForm({ ...form, expires_on: e.target.value })} style={{ width: 170 }} />
        </label>
        <div><button type="button" className="btn pri" disabled={!form.name.trim()} onClick={create}><Icon name="plus" />Make key</button></div>
      </section>
      </div>
    </GlassPanel>
  );
}

// ------------------------------------------------------------------ brands & numbers
// One row per brand: its numbers and whether live messages arrive (a PayPerWA channel on a number). Admins open a row to
// name numbers and connect them, add a number, or onboard a brand (in Order fields).
function BrandsNumbersTab({ admin }) {
  const { say, reloadMe } = useApp();
  const [list, setList] = useState(null);
  const [open, setOpen] = useState(null);
  const [add, setAdd] = useState(null);                     // { brand, phone, name }
  const load = useCallback(() => api.brands().then(setList).catch((e) => say(e.message)), [say]);
  useEffect(() => { load(); }, [load]);
  const addNumber = async () => {
    try { await api.addWhatsappAccount(add.brand, add.phone.trim(), add.name.trim()); setAdd(null); await load(); await reloadMe(); say('Number added'); } catch (e) { say(e.message); }
  };
  if (!list) return <GlassPanel className="set-card"><span className="mut">Loading…</span></GlassPanel>;
  return (
    <>
      <GlassPanel className="set-card">
        <div className="set-h"><h2>Brands &amp; WhatsApp numbers</h2></div>
        {list.map((b) => {
          const nums = (b.whatsapp_accounts ?? []).filter((a) => a.active);
          const live = nums.some((a) => a.payperwa_channel_id);
          return (
            <div key={b.id} className="set-brand-w">
              <div className="set-row set-brand">
                <Avatar name={b.name} size={40} />
                <span className="set-t"><b>{b.name}{b.status === 'archived' && <span className="mut"> · archived</span>}</b><span className="mut">{nums.map((a) => phone(a.phone)).join(' · ') || 'No WhatsApp number yet'}</span></span>
                <Pill tone={live ? 'ok' : undefined}>{live ? 'Connected' : 'Not connected'}</Pill>
                {admin && <button type="button" className="ask" aria-expanded={open === b.id} onClick={() => setOpen(open === b.id ? null : b.id)}>{open === b.id ? 'Close' : 'Numbers'}</button>}
                <Link className="ask" to={`/settings/fields?brand=${b.id}`}>Order fields</Link>
              </div>
              {admin && open === b.id && <WhatsappNumbers brand={b} onSaved={() => { load(); reloadMe(); }} />}
            </div>
          );
        })}
        {admin && (add ? (
          <div className="set-form">
            <select className="inp" value={add.brand} onChange={(e) => setAdd({ ...add, brand: e.target.value })} aria-label="Brand"><option value="">Which brand?</option>{list.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select>
            <input className="inp" value={add.phone} onChange={(e) => setAdd({ ...add, phone: e.target.value })} placeholder="+91 98111 00004" aria-label="WhatsApp number" autoFocus />
            <input className="inp" value={add.name} onChange={(e) => setAdd({ ...add, name: e.target.value })} placeholder="Name (optional), e.g. Delivery updates" aria-label="Name of the number" />
            <Button variant="primary" small disabled={!add.brand || !add.phone.trim()} onClick={addNumber}>Add</Button>
            <Button variant="ghost" small onClick={() => setAdd(null)}>Cancel</Button>
          </div>
        ) : (
          <div className="set-acts">
            <Button icon="plus" onClick={() => setAdd({ brand: list.length === 1 ? list[0].id : '', phone: '', name: '' })}>Add WhatsApp number</Button>
            <Button variant="ghost" to="/settings/fields?onboard=1">Onboard a brand</Button>
          </div>
        ))}
      </GlassPanel>
      {admin && (
        <GlassPanel className="set-card">
          <div className="set-h"><h2>Live messages (PayPerWA)</h2><span className="mut">How messages reach Stitch as they are sent. Connect each number above with its channel id.</span></div>
          <PayperwaTab />
        </GlassPanel>
      )}
    </>
  );
}

// ------------------------------------------------------------------ team (admins)
function TeamTab() {
  return (
    <>
      <GlassPanel className="set-card"><div className="set-h"><h2>Teams</h2></div><TeamsTab /></GlassPanel>
      <GlassPanel className="set-card"><div className="set-h"><h2>People</h2></div><PeopleTab /></GlassPanel>
    </>
  );
}

// ------------------------------------------------------------------ notifications: what Stitch tells whom (nothing to switch yet)
const MAILS = ['A lead is won and its order is opened', 'A payment is asked for (a link sent or a payment pending)', 'A spec or measurement correction is saved',
  'A spec change waits for a pod lead, and when it is approved', 'The customer signs off the measurements', 'A shipment is created or changes status', 'Every shipment is delivered and the order closes'];
function NotificationsTab({ admin }) {
  return (
    <GlassPanel className="set-card">
      <div className="set-h"><h2>Notifications</h2><span className="mut">What Stitch tells the team, and where.</span></div>
      <div className="set-row"><span className="set-t"><b>In Stitch</b><span className="mut">The bell in the menu shows what is new for you. Admins are also told there when chat reading stops working.</span></span></div>
      <div className="set-row set-top">
        <span className="set-t"><b>E-mails to the team</b><span className="mut">Sent to the people who handle the brand when:</span>
          <ul className="set-list">{MAILS.map((m) => <li key={m}>{m}</li>)}</ul>
        </span>
      </div>
      {admin && <div className="set-acts"><Button to="/mail">Open the e-mail log</Button><Button variant="ghost" to="/live">Live feed</Button></div>}
    </GlassPanel>
  );
}

const SECTIONS = [['reading', 'Reading chats'], ['brands', 'Brands & numbers'], ['fields', 'Order fields'], ['team', 'Team', true], ['api', 'API keys', true], ['notifications', 'Notifications'], ['upload', 'Upload chats']];
const OLD = { chats: 'reading', teams: 'team', people: 'team', payperwa: 'brands' };      // links to the earlier tabs

export default function Settings() {
  const { tab } = useParams();
  const [params] = useSearchParams();
  const nav = useNavigate();
  const { user } = useApp();
  const admin = user?.role === 'admin';
  const sections = SECTIONS.filter(([, , adminOnly]) => admin || !adminOnly);
  if (OLD[tab]) return <Navigate to={`/settings/${OLD[tab]}`} replace />;
  // the stages and fields editor used to be the Brands tab: /settings/brands?brand=<id> still opens it
  if (tab === 'brands' && params.get('brand')) return <Navigate to={`/settings/fields?brand=${params.get('brand')}`} replace />;
  if (!sections.some(([k]) => k === tab)) return <Navigate to="/settings/reading" replace />;
  return (
    <div className="set">
      <header className="phd gp phd-panel">
        <div className="phd-t"><h1 className="ttl">Settings</h1><p className="mut">Brands, WhatsApp numbers, team and how Stitch reads chats</p></div>
      </header>
      <div className="set-grid">
        <GlassPanel as="nav" className="set-nav" aria-label="Settings sections">
          {sections.map(([k, l]) => <NavLink key={k} to={`/settings/${k}`} className={({ isActive }) => (isActive ? 'on' : '')}>{l}</NavLink>)}
          <span className="set-sep" />
          {/* pages that left the main menu */}
          {[['/products', 'Products'], ['/gaps', 'Follow-ups'], ['/dispatches', 'Dispatch']].map(([to, l]) => <NavLink key={to} to={to} className="sub">{l}</NavLink>)}
          {admin && <NavLink to="/quality" className="sub">Chat reading quality</NavLink>}
        </GlassPanel>
        <div className="set-main">
          {tab === 'reading' && <ReadingChats admin={admin} />}
          {tab === 'brands' && <BrandsNumbersTab admin={admin} />}
          {tab === 'fields' && (
            <GlassPanel className="set-card">
              <div className="set-h"><h2>Order fields</h2><span className="mut">Each brand's stages, and which fields it asks for at each one.</span></div>
              <BrandsTab />
            </GlassPanel>
          )}
          {tab === 'team' && <TeamTab />}
          {tab === 'api' && <ApiKeysTab />}
          {tab === 'notifications' && <NotificationsTab admin={admin} />}
          {tab === 'upload' && <GlassPanel className="set-card"><div className="set-h"><h2>Upload an old chat</h2></div><Upload onUploaded={(id) => nav(`/chats/${id}`)} /></GlassPanel>}
        </div>
      </div>
    </div>
  );
}

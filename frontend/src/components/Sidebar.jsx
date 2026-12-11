import { useEffect, useState } from 'react';
import { Link, NavLink, useLocation, useNavigate } from 'react-router-dom';
import Icon from '../lib/Icon.jsx';
import logoUrl from '../assets/logo.png';
import { Avatar } from './ui.jsx';
import { api } from '../api/index.js';
import { useApp } from '../context/AppContext.jsx';
import { ROLE_LABEL, ago } from '../lib/format.js';

// pages that are reached from Settings, so the Settings item stays lit on them
const UNDER_SETTINGS = ['/settings', '/live', '/mail', '/quality'];
const ITEMS = [
  ['/', 'home', 'Home'],
  ['/chats', 'chat', 'Inbox'],
  ['/leads', 'leads', 'Leads'],
  ['/orders', 'orders', 'Orders'],
  ['/dispatches', 'truck', 'Dispatch', 'dsk'], // desktop only: the phone bar has room for five
  ['/products', 'tag', 'Products', 'dsk'],
  ['/settings', 'settings', 'Settings'],
];

/** Slim glass rail on the left; below 900px it becomes a bottom bar (see app.css). */
export default function Sidebar() {
  const { pathname } = useLocation();
  const { dark, toggleTheme, user, me, logout } = useApp();
  const [bell, setBell] = useState(null);                // null = closed, else the list
  const [unread, setUnread] = useState(0);
  const [acct, setAcct] = useState(false);
  const nav = useNavigate();

  const loadUnread = () => api.notifications({ unread: 1 }).then((n) => setUnread(n.length)).catch(() => {});
  useEffect(() => { loadUnread(); const t = setInterval(loadUnread, 20000); return () => clearInterval(t); }, []);
  const openBell = async () => {
    setAcct(false);
    if (bell) { setBell(null); return; }
    const list = await api.notifications().catch(() => []);
    setBell(list);
    if (unread) { await api.readAll().catch(() => {}); setUnread(0); }
  };
  const on = (to) => (to === '/' ? pathname === '/' : to === '/settings' ? UNDER_SETTINGS.some((p) => pathname.startsWith(p))
    : to === '/leads' ? pathname.startsWith('/leads') || pathname.startsWith('/gaps') : pathname.startsWith(to));   // Follow-ups (/gaps) belongs to Leads

  return (
    <nav className="sb gp" aria-label="Main">
      <Link to="/" className="sb-logo" title="Home"><img src={logoUrl} alt="Stitch, go to Home" /></Link>
      {ITEMS.map(([to, icon, label, cls]) => (
        <NavLink key={to} to={to} className={`${on(to) ? 'on' : ''} ${cls ?? ''}`.trim()} aria-current={on(to) ? 'page' : undefined}>
          <Icon name={icon} /><span>{label}</span>
        </NavLink>
      ))}
      <div className="sb-foot">
        <button type="button" className="sb-btn" aria-label={dark ? 'Switch to light mode' : 'Switch to dark mode'} title={dark ? 'Light mode' : 'Dark mode'} onClick={toggleTheme}>
          <Icon name={dark ? 'sun' : 'moon'} />
        </button>
        <div style={{ position: 'relative' }}>
          <button type="button" className="sb-btn" aria-label="Notifications" aria-expanded={!!bell} onClick={openBell}>
            <Icon name="bell" />{unread > 0 && <span className="rd" style={{ position: 'absolute', top: 10, right: 10 }} />}
          </button>
          {bell && (
            <div className="menu" style={{ width: 340, maxHeight: 420, overflowY: 'auto', padding: 8 }}>
              {bell.length === 0 && <div className="mut" style={{ padding: 8 }}>No notifications yet.</div>}
              {bell.map((n) => (
                <a key={n.id} href={n.link || '#'} className="mi" onClick={(e) => { e.preventDefault(); setBell(null); if (n.link) nav(n.link); }}>
                  <span style={{ fontWeight: n.read_at ? 400 : 600 }}>{n.title}</span>
                  <span className="mut" style={{ fontSize: 12 }}>{ago(n.created_at)}</span>
                </a>
              ))}
            </div>
          )}
        </div>
        <div style={{ position: 'relative' }}>
          <button type="button" className="sb-btn" aria-label="Account" aria-expanded={acct} onClick={() => { setBell(null); setAcct((o) => !o); }}>
            <Avatar name={user?.name ?? ''} size={34} />
          </button>
          {acct && (
            <div className="menu" style={{ width: 240, padding: 8 }}>
              <div style={{ padding: '6px 10px 10px', lineHeight: 1.35 }}>
                <div style={{ fontWeight: 600 }}>{user?.name ?? 'Loading…'}</div>
                <div className="mut" style={{ fontSize: 12 }}>{user ? [ROLE_LABEL[user.role], ...(me?.teams ?? []).map((t) => t.name)].join(' · ') : ''}</div>
              </div>
              <button type="button" onClick={logout}><span style={{ display: 'flex', alignItems: 'center', gap: 8 }}><Icon name="out" />Sign out</span></button>
            </div>
          )}
        </div>
      </div>
    </nav>
  );
}

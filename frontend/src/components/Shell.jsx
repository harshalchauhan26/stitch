import { useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import Sidebar from './Sidebar.jsx';
import { useApp } from '../context/AppContext.jsx';

// Keyboard shortcuts: "/" search, "N" add lead, "G" then a letter to jump to a page.
function useShortcuts() {
  const nav = useNavigate();
  useEffect(() => {
    let g = false, t;
    const onKey = (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const tag = e.target.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target.isContentEditable) return;
      const k = e.key.toLowerCase();
      if (k === '/') { e.preventDefault(); document.querySelector('[data-search]')?.focus(); return; }
      const inbox = window.location.pathname.startsWith('/chats');            // there J K Y N R work the inbox (pages/Inbox.jsx)
      if (k === 'n' && !inbox) { nav('/leads/new'); return; }
      if (g) { g = false; clearTimeout(t); const to = { h: '/', l: '/leads', o: '/orders', g: '/gaps', d: '/dispatches', c: '/chats', p: '/products' }[k]; if (to) nav(to); return; }
      if (k === 'g') { g = true; t = setTimeout(() => { g = false; }, 1200); }
    };
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('keydown', onKey); clearTimeout(t); };
  }, [nav]);
}

export default function Shell({ children }) {
  const { dark } = useApp();
  useShortcuts();
  return (
    <div className={`app st${dark ? ' dark' : ''}`}>
      <Sidebar />
      <div className="main">
        {children}
      </div>
    </div>
  );
}

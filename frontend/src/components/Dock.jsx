import { useEffect, useLayoutEffect, useRef } from 'react';
import { NavLink, useLocation } from 'react-router-dom';
import Icon from '../lib/Icon.jsx';
import { useApp } from '../context/AppContext.jsx';

// The main navigation: a floating glass dock at the bottom of every page. The same pages the sidebar had, admin ones
// only for admins. Chromium bends what is behind the glass with an SVG displacement filter; other browsers get frosted glass.
export default function Dock() {
  const { summary, user } = useApp();
  const { pathname } = useLocation();
  const nav = useRef(null);
  const pill = useRef(null);
  const items = [
    ['/', 'home', 'Home', 0, true],
    ['/leads', 'leads', 'Leads', summary.leads],
    ['/orders', 'orders', 'Orders', summary.orders],
    ['/products', 'tag', 'Products'],
    ['/gaps', 'gaps', 'Gaps', summary.gaps],
    ['/chats', 'chat', 'Chats'],
    ['/dispatches', 'truck', 'Dispatch'],
    ...(user?.role === 'admin' ? [['/live', 'live', 'Live'], ['/mail', 'mail', 'E-mails'], ['/quality', 'check', 'Quality']] : []),
    ['/settings', 'settings', 'Settings'],
  ];

  useEffect(() => {
    if (window.chrome || navigator.userAgentData?.brands?.some((b) => /Chrom/.test(b.brand))) document.documentElement.classList.add('refr');
  }, []);
  // the lit pill slides to the current page
  useLayoutEffect(() => {
    const on = nav.current?.querySelector('a.on');
    const p = pill.current;
    if (!p) return;
    p.style.opacity = on ? 1 : 0;
    if (on) { p.style.left = `${on.offsetLeft}px`; p.style.width = `${on.offsetWidth}px`; }
  }, [pathname, items.length]);

  // light follows the pointer on the glass; with a mouse, items near it grow a little
  const move = (e) => {
    const d = nav.current, r = d.getBoundingClientRect();
    d.style.setProperty('--mx', `${e.clientX - r.left}px`);
    d.style.setProperty('--my', `${e.clientY - r.top}px`);
    if (e.pointerType !== 'mouse' || window.matchMedia('(prefers-reduced-motion: reduce), (max-width: 860px)').matches) return;
    for (const a of d.querySelectorAll('a')) {
      const b = a.getBoundingClientRect();
      a.style.setProperty('--s', (1 + 0.2 * Math.max(0, 1 - Math.abs(b.left + b.width / 2 - e.clientX) / 120)).toFixed(3));
    }
  };
  const leave = () => nav.current.querySelectorAll('a').forEach((a) => a.style.setProperty('--s', 1));

  return (
    <>
      <svg width="0" height="0" style={{ position: 'absolute' }} aria-hidden="true">
        <filter id="refr" x="0" y="0" width="100%" height="100%">
          <feTurbulence type="fractalNoise" baseFrequency=".008 .014" numOctaves="2" seed="4" result="n" />
          <feGaussianBlur in="n" stdDeviation="2.5" result="s" />
          <feDisplacementMap in="SourceGraphic" in2="s" scale="40" xChannelSelector="R" yChannelSelector="G" />
        </filter>
      </svg>
      <nav className="dock lg" ref={nav} aria-label="Main" onPointerMove={move} onPointerLeave={leave}>
        <span className="pill" ref={pill} />
        {items.map(([to, icon, label, n, end]) => (
          <NavLink key={to} to={to} end={end} className={({ isActive }) => (isActive ? 'on' : '')}>
            <Icon name={icon} />
            <span>{label}</span>
            {n > 0 && <b className="m">{n > 99 ? '99+' : n}</b>}
          </NavLink>
        ))}
      </nav>
    </>
  );
}

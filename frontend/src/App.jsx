import { Navigate, Route, Routes } from 'react-router-dom';
import Shell from './components/Shell.jsx';
import Home from './pages/Home.jsx';
import Gaps from './pages/Gaps.jsx';
import AddLead from './pages/AddLead.jsx';
import Leads from './pages/Leads.jsx';
import OrderPage from './pages/OrderPage.jsx';
import Orders from './pages/Orders.jsx';
import Inbox from './pages/Inbox.jsx';
import Products from './pages/Products.jsx';
import Live from './pages/Live.jsx';
import Mail from './pages/Mail.jsx';
import Quality from './pages/Quality.jsx';
import Dispatches from './pages/Dispatches.jsx';
import Settings from './pages/Settings.jsx';
import Login from './pages/Login.jsx';
import { useApp } from './context/AppContext.jsx';


export default function App() {
  const { auth, dark } = useApp();
  if (auth === 'checking') return <div className={`app st${dark ? ' dark' : ''}`} style={{ alignItems: 'center', justifyContent: 'center' }}><span className="mut">Connecting to Stitch…</span></div>;
  if (auth === 'out') return <Login />;
  return (
    <Shell>
      <Routes>
        <Route path="/" element={<Home />} />
        <Route path="/gaps" element={<Gaps />} />
        <Route path="/leads/new" element={<AddLead />} />
        <Route path="/leads" element={<Leads />} />
        <Route path="/leads/:id" element={<OrderPage />} />
        <Route path="/orders" element={<Orders />} />
        <Route path="/orders/:id" element={<Orders />} />
        <Route path="/chats" element={<Inbox />} />
        <Route path="/chats/:id" element={<Inbox />} />
        {/* /live and /mail are admin-only: the pages redirect others home and the API refuses them */}
        <Route path="/live" element={<Live />} />
        <Route path="/products" element={<Products />} />
        <Route path="/dispatches" element={<Dispatches />} />
        <Route path="/mail" element={<Mail />} />
        <Route path="/quality" element={<Quality />} />
        <Route path="/settings" element={<Navigate to="/settings/reading" replace />} />
        <Route path="/settings/:tab" element={<Settings />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </Shell>
  );
}

import { Navigate, Route, Routes } from 'react-router-dom';
import Shell from './components/Shell.jsx';
import Home from './pages/Home.jsx';
import Gaps from './pages/Gaps.jsx';
import AddLead from './pages/AddLead.jsx';
import Leads from './pages/Leads.jsx';
import Orders from './pages/Orders.jsx';
import Chats from './pages/Chats.jsx';
import Products from './pages/Products.jsx';
import Live from './pages/Live.jsx';
import Mail from './pages/Mail.jsx';
import Dispatches from './pages/Dispatches.jsx';
import Settings from './pages/Settings.jsx';
import Login from './pages/Login.jsx';
import { useApp } from './context/AppContext.jsx';

export default function App() {
  const { auth } = useApp();
  if (auth === 'checking') return null;
  if (auth === 'out') return <Login />;
  return (
    <Shell>
      <Routes>
        <Route path="/" element={<Home />} />
        <Route path="/gaps" element={<Gaps />} />
        <Route path="/leads/new" element={<AddLead />} />
        <Route path="/leads" element={<Leads />} />
        <Route path="/leads/:id" element={<Leads />} />
        <Route path="/orders" element={<Orders />} />
        <Route path="/orders/:id" element={<Orders />} />
        {/* chat -> lead: upload a WhatsApp export and review what the model filled; /chats/:id opens one chat */}
        <Route path="/chats" element={<Chats />} />
        <Route path="/chats/:id" element={<Chats />} />
        {/* admins only: the live WhatsApp webhook feed */}
        <Route path="/live" element={<Live />} />
        <Route path="/products" element={<Products />} />
        <Route path="/dispatches" element={<Dispatches />} />
        {/* admins only: the page sends anyone else back to Home, and the API refuses them too */}
        <Route path="/mail" element={<Mail />} />
        <Route path="/settings" element={<Navigate to="/settings/brands" replace />} />
        <Route path="/settings/:tab" element={<Settings />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </Shell>
  );
}

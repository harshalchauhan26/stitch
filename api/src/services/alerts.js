// Tells the admins when something automatic breaks (PayPerWA messages failing, the AI erroring or hitting its limit):
// a bell notification in the app plus an e-mail, through the existing Notification and mail outbox.
// One alert per kind per hour, so a Groq outage during a 50-chat sweep is one message, not fifty.
// ponytail: the throttle is in memory, so a restart can repeat an alert once. Store it if that ever annoys.
import { MailOutbox, Notification, User } from '../models/index.js';

const THROTTLE_MS = 3_600_000;
const last = new Map();

/** kind: 'payperwa' | 'ai'. tenantId null = every company's admins (a failed webhook call has no company yet). Never throws. */
export async function alertAdmins({ kind, tenantId = null, title, detail = '', link = '/live' }) {
  try {
    const key = `${kind}:${tenantId ?? ''}`;
    if (Date.now() - (last.get(key) ?? 0) < THROTTLE_MS) return 0;
    last.set(key, Date.now());
    const admins = await User.find({ ...(tenantId ? { tenant_id: tenantId } : {}), role: 'admin', active: true }).select('_id tenant_id email').lean();
    if (!admins.length) return 0;
    const base = (process.env.APP_URL || '').replace(/\/+$/, '');
    await Notification.insertMany(admins.map((a) => ({ tenant_id: a.tenant_id, user_id: a._id, type: `alert.${kind}`, title: `${title}${detail ? `: ${detail}` : ''}`.slice(0, 300), link })));
    await MailOutbox.insertMany(admins.filter((a) => a.email).map((a) => ({
      tenant_id: a.tenant_id, type: `alert.${kind}`, to: a.email, user_id: a._id, subject: `Stitch alert: ${title}`,
      body: [title, detail, base ? `\nOpen in Stitch: ${base}${link}` : ''].filter(Boolean).join('\n'),
    })));
    return admins.length;
  } catch (e) { console.error('alert:', e?.message ?? e); return 0; }
}

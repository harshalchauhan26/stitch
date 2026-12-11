// Alerts admins (in-app notification + e-mail) when something automatic breaks. The same alert again within 24 hours is
// not sent again: the e-mail already sent counts it (ref.count) and keeps the latest reason, so a Groq outage during a
// sweep is one e-mail "× 50", not fifty. When the thing works again, resolveAlerts() notes when (ref.resolved_at).
import { MailOutbox, Notification, User } from '../models/index.js';

export const GROUP_MS = 24 * 3_600_000;
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** kind: 'payperwa' | 'ai' | 'shopify'. tenantId null = every company's admins (a failed webhook call has no company yet). Never throws. */
export async function alertAdmins({ kind, tenantId = null, title, detail = '', link = '/live' }) {
  try {
    const admins = await User.find({ ...(tenantId ? { tenant_id: tenantId } : {}), role: 'admin', active: true }).select('_id tenant_id email').lean();
    const now = new Date(), since = new Date(now - GROUP_MS), type = `alert.${kind}`, subject = `Stitch alert: ${title}`;
    const fresh = [];
    for (const a of admins) {
      // told already in the last 24 hours (the bell is the record: an admin without an e-mail address has no mail row)
      if (await Notification.exists({ user_id: a._id, type, created_at: { $gte: since }, title: { $regex: `^${esc(title)}` } })) {
        await MailOutbox.updateOne({ user_id: a._id, subject, created_at: { $gte: since } }, { $inc: { 'ref.count': 1 }, $set: { 'ref.last_at': now, 'ref.detail': detail, 'ref.resolved_at': null } });
      } else fresh.push(a);
    }
    if (!fresh.length) return 0;
    const base = (process.env.APP_URL || '').replace(/\/+$/, '');
    await Notification.insertMany(fresh.map((a) => ({ tenant_id: a.tenant_id, user_id: a._id, type, title: `${title}${detail ? `: ${detail}` : ''}`.slice(0, 300), link })));
    await MailOutbox.insertMany(fresh.filter((a) => a.email).map((a) => ({
      tenant_id: a.tenant_id, type, to: a.email, user_id: a._id, subject,
      body: [title, detail, base ? `\nOpen in Stitch: ${base}${link}` : ''].filter(Boolean).join('\n'),
      ref: { count: 1, detail, first_at: now, last_at: now, resolved_at: null },
    })));
    return fresh.length;
  } catch (e) { console.error('alert:', e?.message ?? e); return 0; }
}

/** The thing an alert was about works again: open alerts of that kind (last 24 hours) say when. Never throws. */
export async function resolveAlerts(kind, tenantId = null) {
  try {
    await MailOutbox.updateMany({ ...(tenantId ? { tenant_id: tenantId } : {}), type: `alert.${kind}`, 'ref.count': { $gte: 1 }, 'ref.resolved_at': null, created_at: { $gte: new Date(Date.now() - GROUP_MS) } },
      { $set: { 'ref.resolved_at': new Date() } });
  } catch (e) { console.error('alert:', e?.message ?? e); }
}

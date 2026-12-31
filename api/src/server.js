import './env.js';
import { createApp } from './app.js';
import { firstAdmin, loadConfig, productionProblems } from './config.js';
import { connect } from './db.js';
import { ensureCollections, ensureIndexes, Tenant } from './models/index.js';
import { setModels } from './services/llm.js';
import { bootstrap } from './services/bootstrap.js';
import { startMailWorker } from './services/mail.js';
import { startWebhookWorker } from './services/webhooks.js';
import { startAutoProductSync } from './services/productSync.js';
import { backfillTrust, kickInbound, startAutoAccept, startAutoReadSweep } from './services/whatsappInbound.js';
import { startLeadGroups } from './services/leadGroups.js';
import { startChatQuality } from './services/chatQuality.js';
import { startDailyAudit } from './services/qa.js';
import { reprocessExceptions } from './services/attention.js';

const config = loadConfig();
const refuse = (problems) => { console.error(`Stitch API will not start:\n- ${problems.join('\n- ')}`); process.exit(1); };
if (productionProblems().length) refuse(productionProblems());

await connect(config.mongoUri);
await ensureCollections();
// answer health checks first: an index build on a big collection must not keep the port closed (Render gives up after 15 min)
createApp(config).listen(config.port, () => console.log(`Stitch API on http://localhost:${config.port}/api`));
const t0 = Date.now();
ensureIndexes(console.log).then(() => console.log(`indexes ready in ${Math.round((Date.now() - t0) / 1000)}s`))
  .catch((e) => console.error('indexes:', e?.message ?? e));
const first = firstAdmin();
// ADMIN_EMAIL / ADMIN_PASSWORD only matter on the very first start, when there is no company yet
if (first.problems.length && !await Tenant.exists({ slug: first.tenant.slug })) refuse(first.problems);
const { created } = await bootstrap(first);
// model names saved in Settings → Reading chats (one company per server: see llm.js)
setModels((await Tenant.findOne({ slug: first.tenant.slug }).select('chat_reading.models').lean())?.chat_reading?.models);
if (created) console.log(`Created tenant "${first.tenant.name}". Sign in as ${first.email}${config.prod ? '' : ` / ${first.password}`}`);

if (config.webhookWorker) startWebhookWorker();
if (config.mailWorker) startMailWorker();
kickInbound();                                     // WhatsApp calls stored but not processed before a restart
startAutoProductSync();                           // once a day per brand: its Shopify products (own store keys or Loop)
// once per item, in the background: trust flags on pending suggestions, then past exceptions through today's mapping
backfillTrust().then((r) => console.log('trust backfill:', JSON.stringify(r)))
  .then(reprocessExceptions).then((r) => console.log('exceptions reprocessed:', JSON.stringify(r)))
  .catch((e) => console.error('backfill:', e?.message ?? e));
startAutoAccept();                                // every 2 min: save trusted AI suggestions once each company's wait has passed (default: right away)
startDailyAudit();                                 // every day: the AI quality audit over every chat (the admin "AI quality" page)
startAutoReadSweep();                              // every 4 hours: read the chats the AI has not read yet, place waiting phone replies
startChatQuality();                                // every 30 min: how good the team's replies are, for the Overview page
startLeadGroups();                                 // every minute: qualified / hot / warm / cold, for leads whose chat has new messages

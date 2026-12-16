// Checks used by auto-accept (services/whatsappInbound.js) and scripts/audit-ai.js: is an AI suggestion backed by the chat? Pure, so it has its own test.
export const norm = (s) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
// numbers in a quote, with lakh / k / crore understood: "Rs 85,000", "2.5 lakh", "70k"
export const amounts = (t) => [...String(t ?? '').toLowerCase().matchAll(/(\d[\d,]*\.?\d*)\s*(lakh|lac|crore|cr|k)?/g)].map((m) => Number(m[1].replace(/,/g, '')) * ({ lakh: 1e5, lac: 1e5, crore: 1e7, cr: 1e7, k: 1e3 }[m[2]] ?? 1));

/** -> { ok, why }  for one suggestion (value in the stored/major unit; type from the field definition) */
export function verify(s, msgs) {
  const q = norm(s.evidence);
  if (!q) return { ok: false, why: 'no quote given' };
  const cited = msgs.find((m) => String(m._id) === String(s.source_message_id));
  const text = norm(cited?.text ?? '');
  const inChat = (cited ? text : msgs.map((m) => norm(m.text)).join(' ')).includes(q.replace(/\s*…$/, '').slice(0, 60));
  if (!inChat) return { ok: false, why: cited ? 'the quote is not in the message it cites' : 'the quote is not in the chat' };
  if (s.type === 'currency') {
    const major = Number(s.value) / 100;
    if (!amounts(s.evidence).some((n) => Math.abs(n - major) < 0.5)) return { ok: false, why: `the amount ${major} is not a number in the quote` };
  }
  return { ok: true };
}


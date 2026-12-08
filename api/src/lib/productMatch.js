// Matching a chat to the brand's catalogue (used by services/extraction.js).
//   1. A product link the customer pasted ("https://shop.com/products/khizaan-foils-sphire?_pos=8") names the product by its handle:
//      that is an exact match, no AI involved.
//   2. Otherwise the AI is shown the catalogue products that look most like what the customer wrote (words in common with the name),
//      instead of just the first few, so a big catalogue still works.

/** every product handle in links found in the texts: /products/<handle> (lowercased, without ?query or #) */
export function handlesIn(texts) {
  const out = new Set();
  for (const t of texts) for (const m of String(t ?? '').matchAll(/\/products\/([^\s/?#"'<>)]+)/gi)) { const h = m[1].replace(/[.,;:!]+$/, ''); try { out.add(decodeURIComponent(h).toLowerCase()); } catch { out.add(h.toLowerCase()); } }   // trailing punctuation belongs to the sentence
  return out;
}

const words = (s) => String(s ?? '').toLowerCase().match(/[a-z0-9]{3,}/g) ?? [];

/**
 * products (name, handle) -> { shown: the `limit` best for the prompt, linked: products whose link is in the chat }
 * Linked products come first; the rest are ranked by how many of their name's words the customer used.
 */
export function pickCatalogue(products, texts, limit = 30) {
  const handles = handlesIn(texts);
  const said = new Set(words(texts.join(' ')));
  const linked = products.filter((p) => p.handle && handles.has(String(p.handle).toLowerCase()));
  const rest = products.filter((p) => !linked.includes(p))
    .map((p) => ({ p, score: new Set(words(p.name)).size ? [...new Set(words(p.name))].filter((w) => said.has(w)).length : 0 }))
    .sort((a, b) => b.score - a.score);
  return { shown: [...linked, ...rest.map((r) => r.p)].slice(0, limit), linked };
}

/** "khizaan-foils-sphire-blue-kurta-set" -> "Khizaan Foils Sphire Blue Kurta Set" (a name read from a link, for a product the catalogue does not have) */
export const nameFromHandle = (h) => String(h).replace(/[-_+]+/g, ' ').trim().replace(/\b\w/g, (c) => c.toUpperCase());

/**
 * The first product link in the chat -> { handle, name, idx } (idx = the message it is in), or null.
 * Chats from the brands' stores start with the product link the customer clicked, so this names the product even when the
 * Shopify catalogue is not connected or the AI missed it.
 */
export function firstLink(messages) {
  for (const m of messages) {
    const handle = [...handlesIn([m.text])][0];
    if (handle) return { handle, name: nameFromHandle(handle), idx: m.idx };
  }
  return null;
}

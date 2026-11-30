// Fail closed for the explicitly configured replacement. No legacy Sheet fallback.
export async function fetchPublicationFeed(url, fetchImpl = fetch) {
  const response = await fetchImpl(url, {signal: AbortSignal.timeout(15000)});
  if (!response.ok) throw new Error('Newsletter feed request failed');
  const body = await response.json();
  if (body?.success !== true || body.source !== 'database' || !Array.isArray(body.entries) ||
      body.count !== body.entries.length || body.entries.length === 0 ||
      !Number.isFinite(body.staleDays) || body.entries.some(e =>
        !e || typeof e.id !== 'string' || !e.id || typeof e.title !== 'string' ||
        typeof e.newsletter !== 'string' || !e.newsletter.trim() ||
        typeof e.publishedAt !== 'string' || !Number.isFinite(Date.parse(e.publishedAt)) ||
        (e.relatedArticles != null && typeof e.relatedArticles !== 'string')) ||
      new Set(body.entries.map(e=>e.id)).size !== body.entries.length) {
    throw new Error('Invalid or empty newsletter feed');
  }
  return body.entries;
}

// Keep reviewed editions and their URLs intact; add only unrepresented daily issues.
export function mergePublicationPosts(published, entries) {
  const represented = new Set(published.map(p => p.sourceId || p.id));
  const additions = entries.filter(e => !represented.has(e.id)).map(e => ({
    id: e.id, sourceId: e.id, title: e.title, content: e.newsletter,
    publishedAt: e.publishedAt, relatedArticles: e.relatedArticles,
  }));
  return [...published, ...additions].sort((a, b) =>
    Date.parse(b.publishedAt) - Date.parse(a.publishedAt));
}

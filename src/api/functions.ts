/**
 * Camada de dados do blog.
 *
 * Antes, o blog buscava as notícias na Cloud Function
 * `us-central1-mercadotica-blog.cloudfunctions.net/default`, que passou a
 * responder 500 e deixou o blog sem matérias. Agora lemos direto do Firestore
 * (coleção `news`, leitura pública) pela API REST — sem servidor intermediário.
 *
 * A interface continua a mesma (`functions.get("/news")` e
 * `functions.get("/news/:slug")` devolvendo `{ data: { news } }`), então as
 * páginas não precisaram mudar.
 */

const PROJECT_ID = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || "mercadotica-blog";
const API_KEY = process.env.NEXT_PUBLIC_FIREBASE_API_KEY || "";
const COLLECTION = "news";
const BASE = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents`;

// Campos usados na listagem (sem o `content`, que é pesado).
const LIST_FIELDS = [
  "title",
  "imageURL",
  "slug",
  "categories",
  "description",
  "keywords",
  "createdAt",
  "editedAt",
];

const RELATED_COUNT = 3;
const LIST_CACHE_MS = 60_000;

type FirestoreValue = { [k: string]: any };

function parseValue(v: FirestoreValue): any {
  if (v == null) return null;
  if ("stringValue" in v) return v.stringValue;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return Number(v.doubleValue);
  if ("booleanValue" in v) return v.booleanValue;
  if ("nullValue" in v) return null;
  if ("timestampValue" in v) {
    // Mesmo formato que a Cloud Function devolvia: { seconds }
    return { seconds: Math.floor(new Date(v.timestampValue).getTime() / 1000) };
  }
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(parseValue);
  if ("mapValue" in v) return parseFields(v.mapValue.fields || {});
  if ("referenceValue" in v) return v.referenceValue;
  if ("geoPointValue" in v) return v.geoPointValue;
  return null;
}

function parseFields(fields: Record<string, FirestoreValue>): any {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(fields || {})) out[k] = parseValue(v);
  return out;
}

function parseDoc(doc: any): any {
  const data = parseFields(doc.fields || {});
  if (!data.slug && doc.name) data.slug = String(doc.name).split("/").pop();
  return data;
}

function withKey(params: URLSearchParams) {
  if (API_KEY) params.set("key", API_KEY);
  return params;
}

async function request(url: string): Promise<{ status: number; body: any }> {
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  const body = await res.json().catch(() => null);
  if (!res.ok && res.status !== 404) {
    const msg = body?.error?.message || res.statusText;
    throw new Error(`Firestore ${res.status}: ${msg}`);
  }
  return { status: res.status, body };
}

function seconds(v: any): number {
  if (v == null) return 0;
  return typeof v === "object" ? v.seconds || 0 : Number(v) || 0;
}

let listCache: { at: number; data: any[] } | null = null;

async function listNews(): Promise<any[]> {
  if (listCache && Date.now() - listCache.at < LIST_CACHE_MS) return listCache.data;

  const all: any[] = [];
  let pageToken = "";
  do {
    const params = withKey(new URLSearchParams({ pageSize: "300" }));
    LIST_FIELDS.forEach((f) => params.append("mask.fieldPaths", f));
    if (pageToken) params.set("pageToken", pageToken);

    const { body } = await request(`${BASE}/${COLLECTION}?${params}`);
    (body?.documents || []).forEach((d: any) => all.push(parseDoc(d)));
    pageToken = body?.nextPageToken || "";
  } while (pageToken);

  all.sort((a, b) => seconds(b.createdAt) - seconds(a.createdAt));
  listCache = { at: Date.now(), data: all };
  return all;
}

async function getNewsBySlug(slug: string): Promise<any | null> {
  const params = withKey(new URLSearchParams());
  const { status, body } = await request(
    `${BASE}/${COLLECTION}/${encodeURIComponent(slug)}?${params}`
  );

  let news = status === 404 ? null : parseDoc(body);

  // Se o ID do documento não for o slug, procura pelo campo `slug`.
  if (!news) {
    const res = await fetch(`${BASE}:runQuery?${withKey(new URLSearchParams())}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: COLLECTION }],
          where: {
            fieldFilter: {
              field: { fieldPath: "slug" },
              op: "EQUAL",
              value: { stringValue: slug },
            },
          },
          limit: 1,
        },
      }),
    });
    if (!res.ok) throw new Error(`Firestore ${res.status}`);
    const rows = await res.json();
    const doc = Array.isArray(rows) ? rows.find((r: any) => r.document)?.document : null;
    news = doc ? parseDoc(doc) : null;
  }

  if (!news) return null;

  // Matérias relacionadas: mesma categoria primeiro, depois as mais recentes.
  if (!Array.isArray(news.relatedNews) || news.relatedNews.length === 0) {
    try {
      const list = (await listNews()).filter((n) => n.slug && n.slug !== news.slug);
      const cats: number[] = news.categories || [];
      const sameCat = list.filter((n) => (n.categories || []).some((c: number) => cats.includes(c)));
      const others = list.filter((n) => !sameCat.includes(n));
      news.relatedNews = [...sameCat, ...others]
        .slice(0, RELATED_COUNT)
        .map((n) => ({ title: n.title, slug: n.slug }));
    } catch {
      news.relatedNews = [];
    }
  }

  return news;
}

async function get(path: string): Promise<{ data: { news: any } }> {
  const clean = path.replace(/^\/+|\/+$/g, "");
  const [resource, slug] = clean.split("/");

  if (resource !== "news") throw new Error(`Rota não suportada: ${path}`);

  if (slug) return { data: { news: await getNewsBySlug(decodeURIComponent(slug)) } };
  return { data: { news: await listNews() } };
}

const functions = { get };

export default functions;

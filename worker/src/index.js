// Cloudflare Worker: live fare proxy for the flight search site.
// Keeps the Ignav API key on the server, validates input, caches results for
// 30 minutes (Ignav says fare results may be reused up to 30 minutes), and
// applies a simple per-IP limit so a public page cannot burn the API budget.
//
// Secrets / vars (wrangler.toml or dashboard):
//   IGNAV_API_KEY    secret, from https://ignav.com (1,000 free requests, then usage-based)
//   ALLOWED_ORIGINS  comma-separated site origins, e.g. "https://aidopro.github.io"
//   MARKET           pricing market, default "KR"
//   SEARCH_LIMIT     searches per IP per 10 minutes, default 20

const IGNAV = "https://ignav.com/api";
const CABINS = new Set(["economy", "premium_economy", "business", "first"]);
const hits = new Map(); // best-effort, per isolate

function cors(req, env) {
  const origin = req.headers.get("Origin") || "";
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const ok = allowed.includes("*") || allowed.includes(origin);
  return {
    ok: ok || allowed.length === 0,
    headers: {
      "Access-Control-Allow-Origin": ok ? (allowed.includes("*") ? "*" : origin) : "null",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Max-Age": "86400",
      Vary: "Origin",
    },
  };
}

const json = (data, status, headers) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...headers } });

function limited(ip, max) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < 600000);
  if (list.length >= max) return true;
  list.push(now);
  hits.set(ip, list);
  if (hits.size > 5000) hits.clear();
  return false;
}

function todayKST() {
  return new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
}

function validateSearch(b) {
  const iata = /^[A-Z]{3}$/;
  const date = /^\d{4}-\d{2}-\d{2}$/;
  if (!iata.test(b.origin || "") || !iata.test(b.destination || "")) return "공항 코드가 올바르지 않습니다.";
  if (b.origin === b.destination) return "출발지와 도착지가 같습니다.";
  if (!date.test(b.departure_date || "")) return "가는 날 형식이 올바르지 않습니다.";
  const today = todayKST();
  const max = new Date(Date.now() + 330 * 86400000).toISOString().slice(0, 10);
  if (b.departure_date < today || b.departure_date > max) return "가는 날은 오늘부터 330일 이내여야 합니다.";
  if (b.return_date != null) {
    if (!date.test(b.return_date) || b.return_date < b.departure_date || b.return_date > max) return "오는 날이 올바르지 않습니다.";
  }
  const a = +b.adults || 1, c = +b.children || 0, i = +b.infants_on_lap || 0;
  if (a < 1 || c < 0 || i < 0 || a + c + i > 9 || i > a) return "인원 조건이 올바르지 않습니다.";
  if (b.cabin_class && !CABINS.has(b.cabin_class)) return "좌석 등급이 올바르지 않습니다.";
  return "";
}

async function cacheKey(path, body) {
  const data = new TextEncoder().encode(path + JSON.stringify(body));
  const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", data))].map((b) => b.toString(16).padStart(2, "0")).join("");
  return new Request("https://cache.internal/" + path + "/" + hash);
}

async function ignav(env, ctx, path, body, ttl) {
  const key = await cacheKey(path, body);
  const cache = caches.default;
  const hit = await cache.match(key);
  if (hit) return { status: hit.status, data: await hit.json(), cached: true };
  const r = await fetch(IGNAV + path, {
    method: "POST",
    headers: { "X-Api-Key": env.IGNAV_API_KEY, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({}));
  if (r.ok) {
    ctx.waitUntil(cache.put(key, new Response(JSON.stringify(data), { headers: { "Content-Type": "application/json", "Cache-Control": "max-age=" + ttl } })));
  }
  return { status: r.status, data, cached: false };
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const c = cors(req, env);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: c.headers });
    if (!c.ok) return json({ error: "허용되지 않은 사이트입니다." }, 403, c.headers);
    if (req.method !== "POST") return json({ error: "POST만 지원합니다." }, 405, c.headers);
    if (!env.IGNAV_API_KEY) return json({ error: "서버에 운임 API 키가 설정되지 않았습니다." }, 500, c.headers);

    const ip = req.headers.get("CF-Connecting-IP") || "0";
    let b;
    try { b = await req.json(); } catch { return json({ error: "요청 형식이 올바르지 않습니다." }, 400, c.headers); }

    if (url.pathname === "/api/search") {
      if (limited(ip, +(env.SEARCH_LIMIT || 20))) return json({ error: "검색이 너무 잦습니다. 잠시 후 다시 시도하세요." }, 429, c.headers);
      const err = validateSearch(b);
      if (err) return json({ error: err }, 400, c.headers);
      const body = {
        origin: b.origin,
        destination: b.destination,
        departure_date: b.departure_date,
        adults: +b.adults || 1,
        children: +b.children || 0,
        infants_on_lap: +b.infants_on_lap || 0,
        cabin_class: b.cabin_class || "economy",
        market: env.MARKET || "KR",
        allow_third_party: true,
      };
      if (b.max_stops === 0) body.max_stops = 0;
      if (b.return_date) body.return_date = b.return_date;
      if (!body.return_date) {
        const r = await ignav(env, ctx, "/fares/one-way", body, 1800);
        if (r.status !== 200) return json({ error: "운임 조회에 실패했습니다. (" + r.status + ")" }, r.status === 429 ? 429 : 502, c.headers);
        return json(r.data, 200, { ...c.headers, "X-Cache": r.cached ? "HIT" : "MISS" });
      }
      // Round trip: Ignav's round-trip endpoint only returns carriers that sell a
      // round-trip fare, so most LCCs (LJ, TW, ZE, RS...) are missing. Also fetch
      // both one-way legs so the site can offer "two one-way tickets" combos.
      const { return_date, ...ow } = body;
      const back = { ...ow, origin: body.destination, destination: body.origin, departure_date: return_date };
      const [rt, out, inb] = await Promise.all([
        ignav(env, ctx, "/fares/round-trip", body, 1800),
        ignav(env, ctx, "/fares/one-way", ow, 1800),
        ignav(env, ctx, "/fares/one-way", back, 1800),
      ]);
      const legsOk = out.status === 200 && inb.status === 200;
      if (rt.status !== 200 && !legsOk) return json({ error: "운임 조회에 실패했습니다. (" + rt.status + ")" }, rt.status === 429 ? 429 : 502, c.headers);
      const data = rt.status === 200 ? rt.data : { itineraries: [], observed_at: out.data.observed_at };
      if (legsOk) data.one_way = { outbound: out.data.itineraries || [], inbound: inb.data.itineraries || [] };
      return json(data, 200, { ...c.headers, "X-Cache": rt.cached && out.cached && inb.cached ? "HIT" : "MISS" });
    }

    if (url.pathname === "/api/booking") {
      if (limited(ip + ":b", 40)) return json({ error: "요청이 너무 잦습니다." }, 429, c.headers);
      if (!/^[A-Za-z0-9_-]{8,80}$/.test(b.ignav_id || "")) return json({ error: "항공편 정보가 올바르지 않습니다." }, 400, c.headers);
      const r = await ignav(env, ctx, "/fares/booking-links", { ignav_id: b.ignav_id, allow_third_party: true }, 600);
      if (r.status === 404) return json({ error: "지금 연결 가능한 예약처가 없습니다." }, 404, c.headers);
      if (r.status !== 200) return json({ error: "예약처 조회에 실패했습니다. (" + r.status + ")" }, 502, c.headers);
      return json(r.data, 200, c.headers);
    }

    return json({ error: "없는 경로입니다." }, 404, c.headers);
  },
};

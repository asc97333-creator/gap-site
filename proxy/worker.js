// gap-site 중계 서버 (Cloudflare Worker)
//
// 하는 일: gap-site 페이지가 부르는 거래소 공개 시세 주소만 대신 불러서, 브라우저가 읽을 수 있게 돌려줍니다.
// 아무 주소나 대신 불러 주는 열린 중계가 아닙니다. 아래 ALLOWED_HOSTS에 있는 주소만, 아래 ALLOWED_ORIGINS
// 페이지에서 온 요청만 받습니다. API 키나 비밀번호는 쓰지 않고, 공개 시세만 다룹니다.
//
// 호출 형식: https://<이 Worker 주소>/<거래소 호스트>/<경로>?<쿼리>
//   예: https://gap-proxy.example.workers.dev/contract.mexc.com/api/v1/contract/ticker

// 사이트 주소가 바뀌면 여기를 고치세요.
const ALLOWED_ORIGINS = ["https://asc97333-creator.github.io"];

const ALLOWED_HOSTS = new Set([
  "fapi.binance.com", "www.binance.com", "api.bybit.com", "www.okx.com", "api.bitget.com", "api.gateio.ws",
  "contract.mexc.com", "open-api.bingx.com", "api-futures.kucoin.com", "api.kucoin.com", "api.hbdm.com",
  "api.huobi.pro", "api.hyperliquid.xyz", "indexer.dydx.trade", "fapi.asterdex.com",
  "mainnet.zklighter.elliot.ai", "api.prod.paradex.trade", "api.aevo.xyz", "api.starknet.extended.exchange",
  "api.backpack.exchange", "api.pacifica.fi", "edgex-prod-v2.edgex.exchange", "api.upbit.com", "ccx.upbit.com",
  "api.bithumb.com", "api.coinone.co.kr", "api.korbit.co.kr", "api.gopax.co.kr", "query1.finance.yahoo.com",
  "api.frankfurter.app",
]);
// POST는 하이퍼리퀴드 시세 조회에만 씁니다.
const POST_HOSTS = new Set(["api.hyperliquid.xyz"]);
const MAX_BODY = 4096;

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Accept, Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}

function fail(status, message, origin) {
  const h = origin ? corsHeaders(origin) : {};
  h["Content-Type"] = "application/json; charset=utf-8";
  h["x-gap-proxy-error"] = "1";
  h["Access-Control-Expose-Headers"] = "x-gap-proxy-error";
  return new Response(JSON.stringify({ error: message }), { status, headers: h });
}

export default {
  async fetch(request) {
    const origin = request.headers.get("Origin") || "";
    if (!ALLOWED_ORIGINS.includes(origin)) return fail(403, "허용되지 않은 페이지에서 온 요청입니다", "");
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });

    const url = new URL(request.url);
    const m = url.pathname.match(/^\/([A-Za-z0-9.-]+)(\/.*)?$/);
    if (!m) return fail(400, "호출 형식이 맞지 않습니다", origin);
    const host = m[1].toLowerCase();
    if (!ALLOWED_HOSTS.has(host)) return fail(403, "허용되지 않은 주소입니다", origin);

    const init = { method: request.method, headers: { Accept: "application/json", "User-Agent": "gap-site-proxy" } };
    if (request.method === "POST") {
      if (!POST_HOSTS.has(host)) return fail(405, "이 주소는 POST를 받지 않습니다", origin);
      const body = await request.text();
      if (body.length > MAX_BODY) return fail(413, "요청 본문이 너무 큽니다", origin);
      init.body = body;
      init.headers["Content-Type"] = "application/json";
    } else if (request.method !== "GET") {
      return fail(405, "GET과 POST만 받습니다", origin);
    }

    const target = `https://${host}${m[2] || "/"}${url.search}`;
    let upstream;
    try {
      upstream = await fetch(target, init);
    } catch (e) {
      return fail(502, "거래소에 연결하지 못했습니다", origin);
    }
    const h = new Headers(corsHeaders(origin));
    h.set("Content-Type", upstream.headers.get("Content-Type") || "application/json");
    h.set("Cache-Control", "no-store");
    return new Response(upstream.body, { status: upstream.status, headers: h });
  },
};

/* 브라우저 수집기.
 *
 * app/collect.py, app/analyze.py, app/history.py, app/wallet.py, app/server.py를
 * 그대로 옮긴 것입니다. 서버 없이 이 페이지가 거래소 공개 API를 직접 부르고,
 * app.js가 부르던 /api/snapshot, /api/coin, /api/kimp 응답을 페이지 안에서 만듭니다.
 * 계산 규칙은 파이썬과 같습니다. 브라우저가 막는 호출(CORS)은 수집 상태 탭에 실패로 남습니다.
 */
(function (G) {
  "use strict";

  // ---------- config.py ----------
  const REFRESH_SEC = 45;
  const MIN_VOL_USD = 200000;
  const SUSPECT_GAP_PCT = 20;
  const STALE_REUSE_SEC = 180;
  const DOMESTIC_MAX_AGE_SEC = 6 * 3600;
  const HISTORY_POINTS = 160;
  const TIMEOUT_MS = 22000;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const nativeFetch = G.fetch.bind(G);

  // ---------- helpers ----------
  function _f(x, def = null) {
    if (x === null || x === undefined || x === "" || x === false) return def === undefined ? null : def;
    if (typeof x === "object") return def;
    if (typeof x === "string" && !x.trim()) return def;
    const v = Number(x);
    if (!Number.isFinite(v)) return def;
    return v;
  }
  const truthy = (v) => !(v === null || v === undefined || v === 0 || v === "" || v === false);
  const or = (a, b) => (truthy(a) ? a : b);

  class HttpError extends Error {}

  function errText(e) {
    if (!e) return "";
    if (e.name === "AbortError") return "응답 시간 초과";
    if ((e instanceof TypeError || e.name === "TypeError") && /fetch|network|load/i.test(e.message || "")) {
      return "브라우저에서 호출이 막혔거나(CORS) 연결하지 못했습니다";
    }
    return String(e.message || e);
  }

  // ---------- 중계 서버(선택) ----------
  // config.js의 window.GAP_PROXY에 Cloudflare Worker 주소를 넣으면, 브라우저 호출을 막는 거래소를
  // 그 주소를 거쳐 부릅니다. 비어 있으면 지금처럼 거래소를 바로 부릅니다.
  // 중계 서버(proxy/worker.js)도 아래 PROXY_ALLOWED와 같은 주소만 받습니다.
  const PROXY_ALLOWED = new Set([
    "fapi.binance.com", "www.binance.com", "api.bybit.com", "www.okx.com", "api.bitget.com", "api.gateio.ws",
    "contract.mexc.com", "open-api.bingx.com", "api.hbdm.com",
    "api.huobi.pro", "api.hyperliquid.xyz", "indexer.dydx.trade", "fapi.asterdex.com",
    "mainnet.zklighter.elliot.ai", "api.prod.paradex.trade", "api.aevo.xyz", "api.starknet.extended.exchange",
    "api.backpack.exchange", "api.pacifica.fi", "edgex-prod-v2.edgex.exchange", "api.upbit.com", "ccx.upbit.com",
    "api.bithumb.com", "api.coinone.co.kr", "query1.finance.yahoo.com",
    "api.frankfurter.app",
  ]);
  // 브라우저에서 막히는 것으로 확인된 곳은 중계 서버를 먼저 씁니다. 나머지는 바로 부르고, 막히면 중계로 다시 부릅니다.
  const PROXY_FIRST = new Set([
    "contract.mexc.com", "open-api.bingx.com", "api.hbdm.com",
    "api.huobi.pro", "api.aevo.xyz", "api.starknet.extended.exchange", "api.backpack.exchange",
    "edgex-prod-v2.edgex.exchange", "api.upbit.com", "ccx.upbit.com", "api.coinone.co.kr",
    "query1.finance.yahoo.com",
  ]);
  function proxyBase() {
    const v = String(G.GAP_PROXY || "").trim().replace(/\/+$/, "");
    return /^https:\/\/[A-Za-z0-9.-]+(:\d+)?(\/[A-Za-z0-9._~\/-]*)?$/.test(v) ? v : "";
  }
  const viaProxy = (host) => !!proxyBase() && PROXY_FIRST.has(host);
  const isNetErr = (e) => e && (e.name === "TypeError" || e instanceof TypeError);

  async function rawReq(url, opts) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), opts.timeout || TIMEOUT_MS);
    try {
      const init = { signal: ctrl.signal, cache: "no-store", headers: { Accept: "application/json" } };
      if (opts.body !== undefined) {
        init.method = "POST";
        init.headers["Content-Type"] = "application/json";
        init.body = JSON.stringify(opts.body);
      }
      const r = await nativeFetch(url, init);
      if (!r.ok) {
        const err = new HttpError(`HTTP ${r.status} ${opts.host}${opts.proxied ? " (중계)" : ""}`);
        err.status = r.status;
        err.proxyFault = !!opts.proxied && r.headers.get("x-gap-proxy-error") !== null;
        throw err;
      }
      return await r.json();
    } finally {
      clearTimeout(timer);
    }
  }

  async function req(url, opts = {}) {
    const u = new URL(url);
    const host = u.host;
    const base = proxyBase();
    const canProxy = !!base && PROXY_ALLOWED.has(host);
    const proxied = `${base}/${host}${u.pathname}${u.search}`;
    if (canProxy && PROXY_FIRST.has(host)) {
      try {
        return await rawReq(proxied, Object.assign({}, opts, { host, proxied: true }));
      } catch (e) {
        // 중계 서버 자체가 닿지 않거나 고장 났을 때만 바로 불러 봅니다. 거래소가 돌려준 오류는 그대로 둡니다.
        if (!(isNetErr(e) || (e && e.proxyFault))) throw e;
        return await rawReq(url, Object.assign({}, opts, { host }));
      }
    }
    try {
      return await rawReq(url, Object.assign({}, opts, { host }));
    } catch (e) {
      if (canProxy && isNetErr(e)) return await rawReq(proxied, Object.assign({}, opts, { host, proxied: true }));
      throw e;
    }
  }
  const qs = (params) => Object.entries(params).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
  const get = (url, params) => req(params ? `${url}?${qs(params)}` : url);
  const post = (url, body) => req(url, { body });

  async function pool(items, size, fn) {
    const out = new Array(items.length);
    let i = 0;
    const worker = async () => {
      while (i < items.length) {
        const k = i++;
        out[k] = await fn(items[k]);
      }
    };
    await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
    return out;
  }

  function median(vs) {
    const a = [...vs].sort((x, y) => x - y);
    const n = a.length;
    if (!n) return null;
    return n % 2 ? a[(n - 1) / 2] : (a[n / 2 - 1] + a[n / 2]) / 2;
  }

  const KST_OFFSET = 9 * 3600 * 1000;
  function kstString(ms, timeOnly) {
    const d = new Date(ms + KST_OFFSET);
    const p = (n) => String(n).padStart(2, "0");
    const t = `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
    if (timeOnly) return t;
    return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${t}`;
  }

  function lsGet(key) {
    try { return G.localStorage ? G.localStorage.getItem(key) : null; } catch (e) { return null; }
  }
  function lsSet(key, val) {
    try { G.localStorage.setItem(key, val); return true; } catch (e) { return false; }
  }

  // ---------- collect.py ----------
  function quote({ venue, vtype, raw, base, price, ptype, fr, interval_h, vol, oi = null,
    mult_hint = null, product = "perp", price_krw = null, name_ko = "", next_funding_ms = null,
    change_pct = null, high_vs_pct = null, low_vs_pct = null, change_basis = "" }) {
    if (price === null || price === undefined || price <= 0) return null;
    return {
      venue, vtype, product, raw_symbol: raw, base, price, price_type: ptype,
      funding_raw: fr === undefined ? null : fr, interval_h: interval_h === undefined ? null : interval_h,
      vol24h_usd: vol !== null && vol !== undefined ? vol : 0.0, oi_usd: oi === undefined ? null : oi,
      mult_hint, price_krw, name_ko: name_ko || "", next_funding_ms: next_funding_ms === undefined ? null : next_funding_ms,
      change_pct, high_vs_pct, low_vs_pct, change_basis: change_basis || "", stale: false,
    };
  }
  const keep = (rows) => rows.filter(Boolean);
  const outcome = (rows, error = "") => ({ rows: rows || [], error: error || "" });

  async function binanceLike(venue, vtype, host) {
    const [prem, info, tkl] = await Promise.all([
      get(`${host}/fapi/v1/premiumIndex`),
      get(`${host}/fapi/v1/fundingInfo`),
      get(`${host}/fapi/v1/ticker/24hr`),
    ]);
    const fi = {};
    for (const x of info) fi[x.symbol] = x.fundingIntervalHours !== undefined ? x.fundingIntervalHours : 8;
    const tk = {};
    for (const x of tkl) tk[x.symbol] = _f(x.quoteVolume, 0);
    const rows = [];
    for (const x of prem) {
      const s = x.symbol;
      if (!s.endsWith("USDT") || s.includes("_")) continue;
      rows.push(quote({
        venue, vtype, raw: s, base: s.slice(0, -4), price: _f(x.markPrice), ptype: "mark",
        fr: _f(x.lastFundingRate), interval_h: _f(fi[s] !== undefined ? fi[s] : 8, 8),
        vol: tk[s] !== undefined ? tk[s] : 0, next_funding_ms: _f(x.nextFundingTime),
      }));
    }
    return keep(rows);
  }

  async function fetch_binance() {
    let last = null;
    for (const host of ["https://fapi.binance.com", "https://www.binance.com"]) {
      try {
        const rows = await binanceLike("Binance", "CEX", host);
        if (rows.length) return outcome(rows);
      } catch (e) { last = e; }
    }
    if (last) throw last;
    return outcome([], "바이낸스 시세가 비어 있습니다");
  }

  async function fetch_aster() {
    return outcome(await binanceLike("Aster", "DEX", "https://fapi.asterdex.com"));
  }

  const SYMBOL_HINTS = new Set();

  async function bybitRest() {
    const info = {};
    let cur = "";
    for (;;) {
      const j = await get("https://api.bybit.com/v5/market/instruments-info", { category: "linear", limit: 1000, cursor: cur });
      for (const x of j.result.list) info[x.symbol] = x;
      cur = j.result.nextPageCursor || "";
      if (!cur) break;
    }
    const rows = [];
    const t = await get("https://api.bybit.com/v5/market/tickers", { category: "linear" });
    for (const x of t.result.list) {
      const s = x.symbol;
      const i = info[s];
      if (!s.endsWith("USDT") || !i || i.status !== "Trading" || i.contractType !== "LinearPerpetual") continue;
      const iv = or(_f(i.fundingInterval), 480) / 60;
      rows.push(quote({
        venue: "Bybit", vtype: "CEX", raw: s, base: s.slice(0, -4), price: _f(x.markPrice),
        ptype: "mark", fr: _f(x.fundingRate), interval_h: iv, vol: _f(x.turnover24h, 0),
        next_funding_ms: _f(x.nextFundingTime),
      }));
    }
    return keep(rows);
  }

  async function bybitSymbols() {
    const symbols = new Set([...SYMBOL_HINTS].filter((s) => s.endsWith("USDT") && !s.includes("_")));
    for (const host of ["https://fapi.binance.com", "https://www.binance.com"]) {
      try {
        const prem = await get(`${host}/fapi/v1/premiumIndex`);
        for (const x of prem) {
          const s = x.symbol || "";
          if (s.endsWith("USDT") && !s.includes("_")) symbols.add(s);
        }
        break;
      } catch (e) { /* next */ }
    }
    return [...symbols].sort();
  }

  function bybitWs() {
    return new Promise(async (resolve, reject) => {
      let symbols = await bybitSymbols();
      if (!symbols.length) return reject(new Error("바이빗 웹소켓에 넣을 심볼 목록이 없습니다"));
      const front = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT", "DOGEUSDT", "1000PEPEUSDT"].filter((s) => symbols.includes(s));
      symbols = front.concat(symbols.filter((s) => !front.includes(s)));
      if (typeof G.WebSocket !== "function") return reject(new Error("웹소켓을 쓸 수 없습니다"));
      const ws = new G.WebSocket("wss://stream.bybit.com/v5/public/linear");
      const state = {};
      let lastFrame = Date.now();
      let sent = false;
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        try { ws.close(); } catch (e) { /* ignore */ }
        const rows = [];
        for (const [sym, d] of Object.entries(state)) {
          if (!sym.endsWith("USDT")) continue;
          rows.push(quote({
            venue: "Bybit", vtype: "CEX", raw: sym, base: sym.slice(0, -4), price: _f(d.markPrice),
            ptype: "mark", fr: _f(d.fundingRate), interval_h: _f(d.fundingIntervalHour), vol: _f(d.turnover24h, 0),
            oi: _f(d.openInterestValue), next_funding_ms: _f(d.nextFundingTime),
          }));
        }
        if (!rows.length) resolve(outcome([], "바이빗 웹소켓 스냅샷이 비어 있습니다"));
        else resolve(outcome(keep(rows)));
      };
      const hard = setTimeout(finish, 25000);
      ws.onerror = () => { if (!sent) { clearTimeout(hard); done = true; reject(new Error("바이빗 웹소켓에 연결하지 못했습니다")); } };
      ws.onmessage = (ev) => {
        lastFrame = Date.now();
        let msg;
        try { msg = JSON.parse(ev.data); } catch (e) { return; }
        const kind = msg.type;
        if (kind !== "snapshot" && kind !== "delta") return;
        const d = msg.data || {};
        const sym = d.symbol;
        if (!sym) return;
        if (kind === "snapshot") state[sym] = d;
        else state[sym] = Object.assign(state[sym] || { symbol: sym }, d);
      };
      ws.onopen = async () => {
        for (let i = 0; i < symbols.length; i += 25) {
          for (const sym of symbols.slice(i, i + 25)) {
            try { ws.send(JSON.stringify({ op: "subscribe", args: [`tickers.${sym}`] })); } catch (e) { /* closed */ }
          }
          await sleep(120);
        }
        sent = true;
        lastFrame = Date.now();
        const tick = setInterval(() => {
          if (Date.now() - lastFrame >= 2000) {
            clearInterval(tick);
            clearTimeout(hard);
            finish();
          }
        }, 200);
      };
    });
  }

  async function fetch_bybit() {
    let err;
    try {
      const rows = await bybitRest();
      if (rows.length) return outcome(rows);
    } catch (e) {
      err = errText(e);
      try {
        return await bybitWs();
      } catch (wsErr) {
        throw new Error(`REST ${err.slice(0, 120)} | WS ${errText(wsErr)}`);
      }
    }
    return bybitWs();
  }

  async function fetch_okx() {
    const [a, b, c] = await Promise.all([
      get("https://www.okx.com/api/v5/market/tickers", { instType: "SWAP" }),
      get("https://www.okx.com/api/v5/public/mark-price", { instType: "SWAP" }),
      get("https://www.okx.com/api/v5/public/funding-rate", { instId: "ANY" }),
    ]);
    const mk = {};
    for (const x of b.data) mk[x.instId] = _f(x.markPx);
    const fr = {};
    for (const x of c.data) fr[x.instId] = x;
    const rows = [];
    for (const x of a.data) {
      const k = x.instId;
      if (!k.endsWith("-USDT-SWAP")) continue;
      const fx = fr[k];
      let fv = null, iv = null;
      if (fx) {
        fv = _f(fx.fundingRate);
        const t1 = _f(fx.fundingTime), t2 = _f(fx.nextFundingTime);
        iv = truthy(t1) && truthy(t2) ? Math.round(((t2 - t1) / 3.6e6) * 100) / 100 : null;
      }
      const last = _f(x.last);
      const mark = mk[k];
      rows.push(quote({
        venue: "OKX", vtype: "CEX", raw: k, base: k.split("-")[0], price: or(mark, last),
        ptype: truthy(mark) ? "mark" : "last", fr: fv, interval_h: iv,
        vol: or(_f(x.volCcy24h, 0), 0) * or(last, 0),
        next_funding_ms: fx ? _f(fx.nextFundingTime) : null,
      }));
    }
    return outcome(keep(rows));
  }

  async function fetch_bitget() {
    const p = { productType: "USDT-FUTURES" };
    const [a, b] = await Promise.all([
      get("https://api.bitget.com/api/v2/mix/market/current-fund-rate", p),
      get("https://api.bitget.com/api/v2/mix/market/tickers", p),
    ]);
    const fr = {};
    for (const x of a.data) fr[x.symbol] = x;
    const rows = [];
    for (const x of b.data) {
      const s = x.symbol;
      if (!s.endsWith("USDT")) continue;
      const g = fr[s] || {};
      rows.push(quote({
        venue: "Bitget", vtype: "CEX", raw: s, base: s.slice(0, -4), price: _f(x.markPrice),
        ptype: "mark", fr: _f(g.fundingRate, _f(x.fundingRate)),
        interval_h: _f(g.fundingRateInterval), vol: _f(x.quoteVolume, 0),
      }));
    }
    return outcome(keep(rows));
  }

  async function fetch_gate() {
    const [a, b] = await Promise.all([
      get("https://api.gateio.ws/api/v4/futures/usdt/tickers"),
      get("https://api.gateio.ws/api/v4/futures/usdt/contracts"),
    ]);
    const tk = {};
    for (const x of a) tk[x.contract] = _f(x.volume_24h_quote, 0);
    const rows = [];
    for (const x of b) {
      if (x.status !== "trading" || truthy(x.in_delisting) || x.type !== "direct") continue;
      const n = x.name;
      rows.push(quote({
        venue: "Gate", vtype: "CEX", raw: n, base: n.split("_")[0], price: _f(x.mark_price),
        ptype: "mark", fr: _f(x.funding_rate),
        interval_h: or(x.funding_interval, 28800) / 3600, vol: tk[n] !== undefined ? tk[n] : 0,
      }));
    }
    return outcome(keep(rows));
  }

  async function fetch_mexc() {
    const [a, b] = await Promise.all([
      get("https://contract.mexc.com/api/v1/contract/funding_rate"),
      get("https://contract.mexc.com/api/v1/contract/ticker"),
    ]);
    const fr = {};
    for (const x of a.data) fr[x.symbol] = x;
    const rows = [];
    for (const x of b.data) {
      const s = x.symbol;
      if (!s.endsWith("_USDT")) continue;
      const g = fr[s] || {};
      rows.push(quote({
        venue: "MEXC", vtype: "CEX", raw: s, base: s.slice(0, -5),
        price: or(_f(x.fairPrice), _f(x.lastPrice)),
        ptype: "mark", fr: _f(x.fundingRate), interval_h: _f(g.collectCycle),
        vol: _f(x.amount24, 0),
      }));
    }
    return outcome(keep(rows));
  }

  async function fetch_bingx() {
    const [a, b] = await Promise.all([
      get("https://open-api.bingx.com/openApi/swap/v2/quote/ticker"),
      get("https://open-api.bingx.com/openApi/swap/v2/quote/premiumIndex"),
    ]);
    const tk = {};
    for (const x of a.data) tk[x.symbol] = _f(x.quoteVolume, 0);
    const rows = [];
    for (const x of b.data) {
      const s = x.symbol;
      if (!s.endsWith("-USDT")) continue;
      rows.push(quote({
        venue: "BingX", vtype: "CEX", raw: s, base: s.slice(0, -5), price: _f(x.markPrice),
        ptype: "mark", fr: _f(x.lastFundingRate), interval_h: _f(x.fundingIntervalHours, 8),
        vol: tk[s] !== undefined ? tk[s] : 0,
      }));
    }
    return outcome(keep(rows));
  }

  async function fetch_htx() {
    const [a, b, c] = await Promise.all([
      get("https://api.hbdm.com/linear-swap-api/v1/swap_contract_info"),
      get("https://api.hbdm.com/linear-swap-api/v1/swap_batch_funding_rate"),
      get("https://api.hbdm.com/linear-swap-ex/market/detail/batch_merged"),
    ]);
    const ci = {};
    for (const x of a.data) ci[x.contract_code] = x;
    const fr = {};
    for (const x of b.data) fr[x.contract_code] = x;
    const rows = [];
    for (const x of c.ticks) {
      const code = x.contract_code;
      if (!(code in ci) || ci[code].contract_status !== 1 || !code.endsWith("-USDT")) continue;
      const g = fr[code] || {};
      const ft = _f(g.funding_time);
      const iv = truthy(ft) && Math.trunc(ft / 1000) % 28800 === 0 ? 8 : null;
      rows.push(quote({
        venue: "HTX", vtype: "CEX", raw: code, base: code.slice(0, -5), price: _f(x.close),
        ptype: "last", fr: _f(g.funding_rate), interval_h: iv, vol: _f(x.trade_turnover, 0),
      }));
    }
    return outcome(keep(rows));
  }

  async function fetch_hyperliquid() {
    const [meta, ctx] = await post("https://api.hyperliquid.xyz/info", { type: "metaAndAssetCtxs" });
    const rows = [];
    const n = Math.min(meta.universe.length, ctx.length);
    for (let i = 0; i < n; i++) {
      const u = meta.universe[i], c = ctx[i];
      if (truthy(u.isDelisted)) continue;
      const name = u.name;
      let mh = null;
      let base = name;
      if (name.length > 1 && name[0] === "k" && /[A-Z]/.test(name[1])) {
        mh = 1000;
        base = name.slice(1);
      }
      const mark = _f(c.markPx);
      const oi = or(_f(c.openInterest, 0), 0);
      rows.push(quote({
        venue: "Hyperliquid", vtype: "DEX", raw: name, base, price: mark, ptype: "mark",
        fr: _f(c.funding), interval_h: 1, vol: _f(c.dayNtlVlm, 0),
        oi: truthy(mark) ? oi * mark : null, mult_hint: mh,
      }));
    }
    return outcome(keep(rows));
  }

  async function fetch_dydx() {
    const j = await get("https://indexer.dydx.trade/v4/perpetualMarkets");
    const rows = [];
    for (const [k, x] of Object.entries(j.markets)) {
      if (x.status !== "ACTIVE") continue;
      const px = _f(x.oraclePrice);
      const oi = or(_f(x.openInterest, 0), 0);
      rows.push(quote({
        venue: "dYdX", vtype: "DEX", raw: k, base: k.split("-")[0], price: px, ptype: "oracle",
        fr: _f(x.nextFundingRate), interval_h: 1, vol: _f(x.volume24H, 0),
        oi: truthy(px) ? oi * px : null,
      }));
    }
    return outcome(keep(rows));
  }

  async function fetch_lighter() {
    const [a, b] = await Promise.all([
      get("https://mainnet.zklighter.elliot.ai/api/v1/funding-rates"),
      get("https://mainnet.zklighter.elliot.ai/api/v1/orderBookDetails"),
    ]);
    const fr = {};
    for (const x of a.funding_rates) if (x.exchange === "lighter") fr[x.symbol] = x.rate;
    const rows = [];
    for (const x of b.order_book_details) {
      if (x.market_type !== "perp" || x.status !== "active") continue;
      const s = x.symbol;
      rows.push(quote({
        venue: "Lighter", vtype: "DEX", raw: s, base: s, price: _f(x.mark_price), ptype: "mark",
        fr: _f(fr[s]), interval_h: 8, vol: _f(x.daily_quote_token_volume, 0),
        oi: _f(x.open_interest_usd),
      }));
    }
    return outcome(keep(rows));
  }

  async function fetch_paradex() {
    const j = await get("https://api.prod.paradex.trade/v1/markets/summary", { market: "ALL" });
    const rows = [];
    for (const x of j.results) {
      const s = x.symbol;
      if (!s.endsWith("-USD-PERP")) continue;
      rows.push(quote({
        venue: "Paradex", vtype: "DEX", raw: s, base: s.split("-")[0], price: _f(x.mark_price),
        ptype: "mark", fr: _f(x.funding_rate),
        interval_h: or(_f(x.funding_interval_minutes), 480) / 60,
        vol: _f(x.volume_24h, 0),
      }));
    }
    return outcome(keep(rows));
  }

  // 가격은 markets 한 번으로 전부 오므로 매번 새로 받고, 종목마다 따로 불러야 하는 펀딩·거래대금만 15분씩 재사용합니다.
  const AEVO_EXTRA = new Map(); // instrument_name -> { fr, vol, due }
  const AEVO_EXTRA_MS = 15 * 60 * 1000;
  const AEVO_RETRY_MS = 5 * 60 * 1000;

  async function aevoExtra(m) {
    const cur = AEVO_EXTRA.get(m.instrument_name);
    if (cur && Date.now() < cur.due) return cur;
    const next = { fr: cur ? cur.fr : null, vol: cur ? cur.vol : 0 };
    let failed = false;
    try {
      next.fr = _f((await get("https://api.aevo.xyz/funding", { instrument_name: m.instrument_name })).funding_rate);
    } catch (e) { failed = true; }
    try {
      const st = await get("https://api.aevo.xyz/statistics", {
        asset: m.underlying_asset, instrument_type: "PERPETUAL", end_time: 0,
      });
      next.vol = _f(st.daily_volume, 0);
    } catch (e) { failed = true; }
    next.due = Date.now() + (failed ? AEVO_RETRY_MS : AEVO_EXTRA_MS);
    AEVO_EXTRA.set(m.instrument_name, next);
    return next;
  }

  async function fetch_aevo() {
    const markets = (await get("https://api.aevo.xyz/markets"))
      .filter((x) => x.instrument_type === "PERPETUAL" && truthy(x.is_active));
    const rows = await pool(markets, 8, async (m) => {
      const { fr, vol } = await aevoExtra(m);
      return quote({
        venue: "Aevo", vtype: "DEX", raw: m.instrument_name, base: m.underlying_asset,
        price: _f(m.mark_price), ptype: "mark", fr, interval_h: 1, vol: or(vol, 0),
      });
    });
    return outcome(rows.filter(Boolean));
  }

  async function fetch_extended() {
    const j = await get("https://api.starknet.extended.exchange/api/v1/info/markets");
    const rows = [];
    for (const x of j.data) {
      if (x.type !== "PERPETUAL" || x.status !== "ACTIVE") continue;
      const st = x.marketStats || {};
      const base = x.assetName || x.name.split("-")[0];
      rows.push(quote({
        venue: "Extended", vtype: "DEX", raw: x.name, base, price: _f(st.markPrice),
        ptype: "mark", fr: _f(st.fundingRate), interval_h: 1,
        vol: _f(st.dailyVolume, 0), oi: _f(st.openInterest),
      }));
    }
    return outcome(keep(rows));
  }

  async function fetch_backpack() {
    const [a, b] = await Promise.all([
      get("https://api.backpack.exchange/api/v1/tickers"),
      get("https://api.backpack.exchange/api/v1/markPrices"),
    ]);
    const tk = {};
    for (const x of a) tk[x.symbol] = _f(x.quoteVolume, 0);
    const rows = [];
    for (const x of b) {
      const s = x.symbol;
      if (!s.endsWith("_PERP")) continue;
      rows.push(quote({
        venue: "Backpack", vtype: "DEX", raw: s, base: s.split("_")[0], price: _f(x.markPrice),
        ptype: "mark", fr: _f(x.fundingRate), interval_h: 1, vol: tk[s] !== undefined ? tk[s] : 0,
      }));
    }
    return outcome(keep(rows));
  }

  async function fetch_pacifica() {
    const j = await get("https://api.pacifica.fi/api/v1/info/prices");
    const rows = [];
    for (const x of j.data) {
      const mk = _f(x.mark);
      const oi = or(_f(x.open_interest, 0), 0);
      rows.push(quote({
        venue: "Pacifica", vtype: "DEX", raw: x.symbol, base: x.symbol, price: mk, ptype: "mark",
        fr: _f(x.funding), interval_h: 1, vol: _f(x.volume_24h, 0),
        oi: truthy(mk) ? oi * mk : null,
      }));
    }
    return outcome(keep(rows));
  }

  const EDGE_META = { at: 0, contracts: [] };
  async function edgexContracts() {
    const now = Date.now() / 1000;
    if (EDGE_META.contracts.length && now - EDGE_META.at < 600) return EDGE_META.contracts;
    const j = await get("https://edgex-prod-v2.edgex.exchange/api/v2/public/meta/getMetaData");
    const contracts = [];
    for (const c of j.data.contractList) {
      const name = c.contractName || "";
      if (!truthy(c.enableDisplay) || !truthy(c.enableTrade)) continue;
      if (name.includes("TEST") || !name.endsWith("USDC")) continue;
      contracts.push({
        id: c.contractId, name, base: name.slice(0, -4),
        interval_h: or(_f(c.fundingRateIntervalMin), 240) / 60,
      });
    }
    EDGE_META.contracts = contracts;
    EDGE_META.at = now;
    return contracts;
  }

  function edgexRow(c, x) {
    const mark = or(or(_f(x.markPrice), _f(x.oraclePrice)), _f(x.lastPrice));
    const oi = _f(x.openInterest);
    return quote({
      venue: "edgeX", vtype: "DEX", raw: c.name, base: c.base, price: mark,
      ptype: truthy(_f(x.markPrice)) ? "mark" : "last",
      fr: _f(x.fundingRate), interval_h: c.interval_h,
      vol: _f(x.value, 0), next_funding_ms: _f(x.nextFundingTime),
      oi: oi !== null && truthy(mark) ? oi * mark : null,
    });
  }

  // 전 종목 시세를 웹소켓 한 줄로 받습니다. 중계 서버를 거치지 않아 요청 한도를 쓰지 않습니다.
  // 종목의 절반도 못 받으면 실패로 보고, 종목마다 부르는 예전 방식(fetch_edgex, 15분 주기)으로 돌아갑니다.
  const EDGEX_WS = "wss://edgex-quote-prod-v2.edgex.exchange/api/v1/public/ws";
  const EDGEX_WS_MS = 8000;
  const EDGEX_QUIET_MS = 1500;

  async function edgexLive() {
    if (typeof G.WebSocket !== "function") throw new Error("웹소켓을 쓸 수 없습니다");
    const contracts = await edgexContracts();
    const want = new Set(contracts.map((c) => String(c.id)));
    const seen = new Map();
    await new Promise((resolve, reject) => {
      const ws = new G.WebSocket(EDGEX_WS);
      let done = false;
      let quiet = null;
      const finish = (err) => {
        if (done) return;
        done = true;
        clearTimeout(hard);
        clearTimeout(quiet);
        try { ws.close(); } catch (e) { /* ignore */ }
        if (err) reject(err); else resolve();
      };
      const hard = setTimeout(() => finish(), EDGEX_WS_MS);
      ws.onerror = () => finish(seen.size ? null : new Error("edgeX 웹소켓에 연결하지 못했습니다"));
      ws.onclose = () => finish(seen.size ? null : new Error("edgeX 웹소켓이 먼저 닫혔습니다"));
      ws.onopen = () => ws.send(JSON.stringify({ type: "subscribe", channel: "ticker.all.1s" }));
      ws.onmessage = (ev) => {
        let msg;
        try { msg = JSON.parse(ev.data); } catch (e) { return; }
        if (msg.type === "ping") { ws.send(JSON.stringify({ type: "pong", time: msg.time })); return; }
        const data = msg.content && msg.content.data;
        if (!Array.isArray(data)) return;
        for (const x of data) {
          const id = String(x.contractId);
          if (want.has(id)) seen.set(id, Object.assign(seen.get(id) || {}, x));
        }
        if (seen.size === want.size) { finish(); return; }
        if (seen.size && !quiet) quiet = setTimeout(() => finish(), EDGEX_QUIET_MS);
      };
    });
    const rows = keep(contracts.filter((c) => seen.has(String(c.id))).map((c) => edgexRow(c, seen.get(String(c.id)))));
    if (!rows.length || rows.length * 2 < contracts.length) throw new Error("edgeX 웹소켓 시세가 모자랍니다");
    return outcome(rows);
  }

  async function fetch_edgex() {
    const contracts = await edgexContracts();
    const host = "https://edgex-prod-v2.edgex.exchange";
    const rows = await pool(contracts, 10, async (c) => {
      let j;
      try { j = await get(`${host}/api/v2/public/quote/getTicker`, { contractId: c.id }); } catch (e) { return null; }
      const data = j.data || [];
      if (!data.length) return null;
      return edgexRow(c, data[0]);
    });
    const ok = rows.filter(Boolean);
    if (!ok.length) return outcome([], "티커 응답이 비어 있습니다");
    return outcome(ok);
  }

  // ---------- domestic ----------
  const rateOk = (v) => v !== null && v >= 800 && v <= 4000;

  async function fetch_fx() {
    const attempts = [];
    // 브라우저에서는 업비트 호출 한도가 아주 작아서(Origin 헤더가 붙은 요청은 10초에 1번),
    // 환율은 빗썸을 먼저 쓰고 업비트는 시세용으로 아껴 둡니다.
    const fns = [
      ["bithumb", async () => {
        const j = await get("https://api.bithumb.com/public/ticker/USDT_KRW");
        return [_f(j.data.closing_price), "Bithumb", "USDT_KRW", "USDT"];
      }],
      ["upbit", async () => {
        const j = await upbitGet("https://api.upbit.com/v1/ticker?markets=KRW-USDT");
        return [_f(j[0].trade_price), "Upbit", "KRW-USDT", "USDT"];
      }],
      ["coinone", async () => {
        const j = await get("https://api.coinone.co.kr/public/v2/ticker_new/KRW/USDT");
        const ticks = j.tickers || [];
        let last = null;
        for (const t of ticks) {
          if (String(t.target_currency || "").toUpperCase() === "USDT") { last = _f(t.last); break; }
        }
        if (last === null && ticks.length) last = _f(ticks[0].last);
        return [last, "Coinone", "USDT/KRW", "USDT"];
      }],
      ["frankfurter", async () => {
        const j = await get("https://api.frankfurter.app/latest", { from: "USD", to: "KRW" });
        return [_f((j.rates || {}).KRW), "Frankfurter", "USD/KRW", "USD"];
      }],
    ];
    for (const [name, fn] of fns) {
      try {
        const [rate, source, pair, kind] = await fn();
        if (rateOk(rate)) return { krw_per_usdt: rate, source, pair, kind, stale: false };
        attempts.push(`${name}:rate ${rate}`);
      } catch (e) {
        attempts.push(`${name}:${e.name || "Error"}`);
      }
    }
    throw new Error("환율을 가져오지 못했습니다 (" + attempts.join("; ").slice(0, 180) + ")");
  }

  const fresh = (ts, now) => !truthy(ts) || now - ts <= DOMESTIC_MAX_AGE_SEC * 1000;
  const spanPct = (last, ext) => (last === null || ext === null || ext === 0 ? null : ((last - ext) / ext) * 100.0);

  function domestic(venue, raw, base, price_krw, vol_krw, fx, name_ko = "", ts_ms = null, now_ms = null,
    change_pct = null, high_krw = null, low_krw = null, change_basis = "") {
    const rate = fx.krw_per_usdt;
    if (price_krw === null || price_krw <= 0 || rate <= 0) return null;
    if (now_ms !== null && truthy(ts_ms) && !fresh(ts_ms, now_ms)) return null;
    return quote({
      venue, vtype: "DOMESTIC", raw, base, price: price_krw / rate,
      ptype: "spot", fr: null, interval_h: null, vol: or(vol_krw, 0) / rate,
      product: "spot", price_krw, name_ko, change_pct,
      high_vs_pct: spanPct(price_krw, high_krw), low_vs_pct: spanPct(price_krw, low_krw), change_basis,
    });
  }

  // 업비트는 브라우저에서 부르는 요청(Origin 헤더가 붙은 요청)을 10초에 1번으로 묶습니다.
  // 그래서 업비트 호출은 한 줄로 세워 10.5초 간격을 두고, 429가 오면 간격을 두고 한 번만 다시 부릅니다.
  const UPBIT_GAP_MS = 10500;
  const UPBIT = { chain: Promise.resolve(), last: 0, names: null, namesAt: 0, markets: null, tickerAll: true,
    raw: null, rawAt: 0, err: null, inflight: null };
  function upbitGet(url, params) {
    const run = async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const gap = viaProxy("api.upbit.com") ? 1000 : UPBIT_GAP_MS;
        const wait = UPBIT.last + gap - Date.now();
        if (wait > 0) await sleep(wait);
        UPBIT.last = Date.now();
        try {
          return await get(url, params);
        } catch (e) {
          if (attempt === 0 && /HTTP 429/.test(String(e && e.message))) continue;
          throw e;
        }
      }
    };
    const p = UPBIT.chain.then(run, run);
    UPBIT.chain = p.catch(() => {});
    return p;
  }
  const UPBIT_NAMES_KEY = "gap-upbit-names-v1";
  const UPBIT_NAMES_TTL_MS = 24 * 3600 * 1000;
  function upbitNamesFromCache() {
    if (UPBIT.names && Date.now() - UPBIT.namesAt < UPBIT_NAMES_TTL_MS) return UPBIT.names;
    try {
      const c = JSON.parse(lsGet(UPBIT_NAMES_KEY) || "null");
      if (c && c.at && Date.now() - c.at < UPBIT_NAMES_TTL_MS && c.names && c.markets) {
        UPBIT.names = c.names; UPBIT.markets = c.markets; UPBIT.namesAt = c.at;
        return UPBIT.names;
      }
    } catch (e) { /* 캐시가 깨졌으면 새로 받습니다 */ }
    return null;
  }
  async function upbitLoadNames() {
    const markets = await upbitGet("https://api.upbit.com/v1/market/all", { isDetails: "false" });
    const names = {};
    const krw = [];
    for (const m of markets) {
      const market = m.market || "";
      if (!market.startsWith("KRW-")) continue;
      names[market.split("-").slice(1).join("-")] = m.korean_name || "";
      krw.push(market);
    }
    UPBIT.names = names; UPBIT.markets = krw; UPBIT.namesAt = Date.now();
    lsSet(UPBIT_NAMES_KEY, JSON.stringify({ at: UPBIT.namesAt, names, markets: krw }));
    return names;
  }

  // 업비트 시세는 수집 순서와 따로 받습니다. 호출 간격 때문에 기다려야 할 때도 다른 거래소 표시를 붙잡지 않도록,
  // 수집은 잠깐(2.5초)만 기다리고 그 사이 못 받으면 3분 안의 직전 시세를 씁니다.
  const UPBIT_WAIT_MS = 2500;
  const UPBIT_REUSE_MS = 180 * 1000;
  async function upbitRefresh() {
    let tickers = null;
    if (UPBIT.tickerAll) {
      try {
        // 원화 마켓 전체를 한 번에 받습니다(요청 1번).
        tickers = await upbitGet("https://api.upbit.com/v1/ticker/all", { quote_currencies: "KRW" });
      } catch (e) {
        if (/HTTP 4(0[0-9]|1[0-9])/.test(String(e && e.message))) UPBIT.tickerAll = false;
        else throw e;
      }
    }
    if (!tickers) {
      if (!upbitNamesFromCache()) await upbitLoadNames();
      tickers = await upbitGet("https://api.upbit.com/v1/ticker?markets=" + UPBIT.markets.join(","));
    } else if (!upbitNamesFromCache()) {
      // 한글 이름은 다음 차례에 따로 받아 하루 동안 이 브라우저에 둡니다.
      upbitLoadNames().catch(() => {});
    }
    UPBIT.raw = tickers.filter((x) => String(x.market || "").startsWith("KRW-"));
    UPBIT.rawAt = Date.now();
    UPBIT.err = null;
  }

  async function fetch_upbit(fx) {
    if (!UPBIT.inflight) {
      UPBIT.inflight = upbitRefresh()
        .catch((e) => { UPBIT.err = e; })
        .finally(() => { UPBIT.inflight = null; });
    }
    await Promise.race([UPBIT.inflight, sleep(UPBIT_WAIT_MS)]);
    if (!UPBIT.raw || Date.now() - UPBIT.rawAt > UPBIT_REUSE_MS) {
      const err = UPBIT.err || new Error("업비트 응답을 기다리는 중입니다 (브라우저에서는 10초에 1번만 부를 수 있습니다)");
      err.noRetry = true; // 다시 불러도 같은 결과라 수집을 더 붙잡지 않습니다.
      throw err;
    }
    const names = upbitNamesFromCache() || {};
    const now = Date.now();
    const rows = [];
    let skipped = 0;
    for (const x of UPBIT.raw) {
      const market = x.market || "";
      const parts = market.split("-");
      const base = parts.length > 1 ? parts.slice(1).join("-") : market;
      const ts = _f(x.trade_timestamp);
      const chg = _f(x.signed_change_rate);
      const row = domestic("Upbit", market, base, _f(x.trade_price), _f(x.acc_trade_price_24h, 0),
        fx, names[base] || "", ts, now, chg !== null ? chg * 100.0 : null,
        _f(x.high_price), _f(x.low_price), "prev");
      if (row) rows.push(row);
      else if (truthy(ts) && !fresh(ts, now)) skipped++;
    }
    const note = skipped ? `체결 ${skipped}종목은 6시간보다 오래되어 제외` : "";
    return outcome(rows, rows.length ? "" : note);
  }

  async function fetch_bithumb(fx) {
    const j = await get("https://api.bithumb.com/public/ticker/ALL_KRW");
    const rows = [];
    for (const [base, x] of Object.entries(j.data || {})) {
      if (!x || typeof x !== "object" || !("closing_price" in x)) continue;
      const row = domestic("Bithumb", `${base}_KRW`, base, _f(x.closing_price), _f(x.acc_trade_value_24H, 0), fx,
        "", null, null, _f(x.fluctate_rate_24H), _f(x.max_price), _f(x.min_price), "prev");
      if (row) rows.push(row);
    }
    return outcome(rows);
  }

  async function fetch_coinone(fx) {
    const j = await get("https://api.coinone.co.kr/public/v2/ticker_new/KRW");
    const now = Date.now();
    const rows = [];
    let skipped = 0;
    for (const x of j.tickers || []) {
      if (String(x.quote_currency || "").toUpperCase() !== "KRW") continue;
      const base = String(x.target_currency || "").toUpperCase();
      if (!base) continue;
      const ts = _f(x.timestamp);
      const last = _f(x.last);
      const first = _f(x.first);
      const chg = truthy(last) && truthy(first) ? ((last - first) / first) * 100.0 : null;
      const row = domestic("Coinone", `${base}-KRW`, base, last, _f(x.quote_volume, 0), fx, "", ts, now,
        chg, _f(x.high), _f(x.low), "open");
      if (row) rows.push(row);
      else if (truthy(ts) && !fresh(ts, now)) skipped++;
    }
    if (!rows.length && skipped) return outcome([], `최근 체결이 6시간보다 오래된 종목만 ${skipped}개`);
    return outcome(rows);
  }

  const VENUES = [
    ["Binance", "CEX", "perp", false, fetch_binance],
    ["Bybit", "CEX", "perp", false, fetch_bybit],
    ["OKX", "CEX", "perp", false, fetch_okx],
    ["Bitget", "CEX", "perp", false, fetch_bitget],
    ["Gate", "CEX", "perp", false, fetch_gate],
    ["MEXC", "CEX", "perp", false, fetch_mexc],
    ["BingX", "CEX", "perp", false, fetch_bingx],
    ["HTX", "CEX", "perp", false, fetch_htx],
    ["Hyperliquid", "DEX", "perp", false, fetch_hyperliquid],
    ["dYdX", "DEX", "perp", false, fetch_dydx],
    ["Aster", "DEX", "perp", false, fetch_aster],
    ["Lighter", "DEX", "perp", false, fetch_lighter],
    ["Paradex", "DEX", "perp", false, fetch_paradex],
    ["Aevo", "DEX", "perp", false, fetch_aevo],
    ["Extended", "DEX", "perp", false, fetch_extended],
    ["Backpack", "DEX", "perp", false, fetch_backpack],
    ["Pacifica", "DEX", "perp", false, fetch_pacifica],
    ["edgeX", "DEX", "perp", false, fetch_edgex],
    ["Upbit", "DOMESTIC", "spot", true, fetch_upbit],
    ["Bithumb", "DOMESTIC", "spot", true, fetch_bithumb],
    ["Coinone", "DOMESTIC", "spot", true, fetch_coinone],
  ];

  // edgeX는 웹소켓이 먼저입니다. 웹소켓이 안 되면 5분 동안은 다시 시도하지 않습니다.
  const LIVE = { edgeX: edgexLive };
  const LIVE_RETRY_MS = 5 * 60 * 1000;
  const LIVE_NEXT = {};
  // 웹소켓이 안 될 때 시장마다 따로 부르는 edgeX는 중계 서버를 거칠 때 요청이 수백 번이라,
  // 무료 한도(하루 10만 번)를 넘지 않도록 15분마다만 새로 받고 그 사이엔 직전 시세를 씁니다.
  const HEAVY = { edgeX: "edgex-prod-v2.edgex.exchange" };
  const HEAVY_EVERY_SEC = 15 * 60;
  const HEAVY_LAST = {};
  async function runOne([name, vtype, product, needsFx, fn], fx) {
    if (LIVE[name] && Date.now() >= (LIVE_NEXT[name] || 0)) {
      const t = Date.now();
      try {
        const out = await LIVE[name]();
        return { venue: name, vtype, product, ok: true, stale: false, rows: out.rows, error: "",
          secs: Math.round((Date.now() - t) / 100) / 10, age_sec: 0 };
      } catch (e) {
        LIVE_NEXT[name] = Date.now() + LIVE_RETRY_MS;
      }
    }
    if (HEAVY[name] && viaProxy(HEAVY[name]) && HEAVY_LAST[name] && Date.now() / 1000 - HEAVY_LAST[name] < HEAVY_EVERY_SEC) {
      return { venue: name, vtype, product, ok: false, stale: false, rows: [], secs: 0.0, age_sec: null,
        reuse_sec: HEAVY_EVERY_SEC + 120, error: "중계 요청을 아끼려고 15분마다 새로 받습니다" };
    }
    const t0 = Date.now();
    const secs = () => Math.round((Date.now() - t0) / 100) / 10;
    if (needsFx && !fx) {
      return { venue: name, vtype, product, ok: false, stale: false, rows: [],
        error: "환율이 없어 원화를 달러로 바꾸지 못했습니다", secs: 0.0, age_sec: null };
    }
    let last = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const out = needsFx ? await fn(fx) : await fn();
        if (HEAVY[name] && out.rows.length) HEAVY_LAST[name] = Date.now() / 1000;
        return { venue: name, vtype, product, ok: !out.error, stale: false, rows: out.rows, error: out.error,
          secs: secs(), age_sec: out.rows.length ? 0 : null };
      } catch (e) {
        last = e;
        if (e && e.noRetry) break;
        if (attempt === 0) await sleep(1200);
      }
    }
    return { venue: name, vtype, product, ok: false, stale: false, rows: [],
      error: errText(last).slice(0, 200), secs: secs(), age_sec: null };
  }

  const STRIP = { items: [], ratios: [], itemsAt: 0 };
  const STRIP_ITEMS_EVERY_MS = 5 * 60 * 1000;
  async function fetchMarketStrip() {
    const dueItems = Date.now() - STRIP.itemsAt >= STRIP_ITEMS_EVERY_MS;
    if (dueItems) STRIP.itemsAt = Date.now();
    const specs = !dueItems ? [] : [
      ["BTC", "BTC-USD", "달러"], ["달러/원", "KRW=X", "원"], ["나스닥", "^IXIC", ""],
      ["S&P 500", "^GSPC", ""], ["코스피", "^KS11", ""], ["코스닥", "^KQ11", ""], ["금", "GC=F", "달러"],
    ];
    const items = await Promise.all(specs.map(async ([label, symbol, unit]) => {
      try {
        const j = await req(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=5d`, { timeout: 8000 });
        const meta = j.chart.result[0].meta;
        const price = _f(meta.regularMarketPrice);
        const prev = _f(or(meta.chartPreviousClose, meta.previousClose));
        const chg = truthy(price) && truthy(prev) ? ((price - prev) / prev) * 100.0 : null;
        return { label, price, change_pct: chg, unit, source: "Yahoo" };
      } catch (e) {
        return { label, price: null, change_pct: null, unit, source: "Yahoo", error: errText(e).slice(0, 80) };
      }
    }));
    const ratios = [];
    for (const sym of ["BTCUSDT", "ETHUSDT"]) {
      for (const host of ["https://fapi.binance.com", "https://www.binance.com"]) {
        try {
          const j = await get(`${host}/futures/data/globalLongShortAccountRatio`, { symbol: sym, period: "5m", limit: 1 });
          const row = Array.isArray(j) && j.length ? j[0] : {};
          ratios.push({
            symbol: sym.replace("USDT", ""),
            long_pct: or(_f(row.longAccount), 0) * 100.0,
            short_pct: or(_f(row.shortAccount), 0) * 100.0,
            ratio: _f(row.longShortRatio), source: "Binance",
          });
          break;
        } catch (e) { /* next host */ }
      }
    }
    if (items.some((i) => truthy(i.price))) STRIP.items = items;
    else if (dueItems && !items.some((i) => truthy(i.price))) STRIP.itemsAt = Date.now() - STRIP_ITEMS_EVERY_MS + 60 * 1000;
    if (ratios.length) STRIP.ratios = ratios;
    return [STRIP.items, STRIP.ratios];
  }

  const FX_CACHE = {};
  async function collectOnce() {
    let fx = null;
    let fxError = "";
    try {
      fx = await fetch_fx();
      for (const k of Object.keys(FX_CACHE)) delete FX_CACHE[k];
      Object.assign(FX_CACHE, fx, { fetched_at: Date.now() / 1000 });
    } catch (e) {
      fxError = errText(e).slice(0, 200);
      const prev = _f(FX_CACHE.krw_per_usdt);
      const age = Date.now() / 1000 - (FX_CACHE.fetched_at || 0);
      if (truthy(prev) && age < 15 * 60) {
        fx = Object.assign({}, FX_CACHE, { stale: true, error: fxError });
        delete fx.fetched_at;
      } else fx = null;
    }
    const [results, strip] = await Promise.all([
      Promise.all(VENUES.map((spec) => runOne(spec, fx))),
      fetchMarketStrip().catch(() => [[], []]),
    ]);
    for (const v of results) {
      for (const row of v.rows) {
        const raw = String(row.raw_symbol || "");
        const base = String(row.base || "");
        if (raw.endsWith("USDT") && /^[A-Za-z0-9]+$/.test(raw)) SYMBOL_HINTS.add(raw);
        if (/^[A-Za-z0-9]+$/.test(base)) SYMBOL_HINTS.add(base.toUpperCase() + "USDT");
      }
    }
    if (!fx) fx = { krw_per_usdt: null, source: "", pair: "", kind: "", stale: false, error: fxError };
    return { venues: results, fx, indicators: strip[0] || [], long_short: strip[1] || [] };
  }

  // ---------- analyze.py ----------
  const PREFIX = /^(1000000|100000|10000|1000|1M)(?=[A-Z])/;
  const KILO = /^k(?=[A-Z])/;

  function aF(x) {
    if (x === null || x === undefined || x === false) return null;
    if (x === true) return 1;
    if (typeof x === "string" && !x.trim()) return null;
    if (typeof x === "object") return null;
    const v = Number(x);
    return Number.isFinite(v) ? v : null;
  }

  function normalizeSymbol(base, hint) {
    let b = String(base === null || base === undefined ? "None" : base).trim();
    let mult = 1.0;
    if (KILO.test(b)) { mult = 1000.0; b = b.slice(1); }
    b = b.toUpperCase();
    const mm = b.match(PREFIX);
    if (mm) {
      const token = mm[1];
      mult = Math.max(mult, token === "1M" || token === "1000000" ? 1e6 : Number(token));
      b = b.slice(token.length);
    }
    const h = aF(hint);
    if (h !== null && h > 0) mult = Math.max(mult, h);
    if (b === "XBT") b = "BTC";
    return [b, mult];
  }

  function ms(x) {
    let v = aF(x);
    if (v === null || v < 1e11) return null;
    if (v < 1e12) v *= 1000.0;
    return v;
  }

  function prepare(quotes, minVol) {
    const rows = [];
    for (const q of quotes) {
      const price = aF(q.price);
      if (price === null || price <= 0) continue;
      const [coin, mult] = normalizeSymbol(q.base, q.mult_hint);
      if (!coin) continue;
      const priceN = price / mult;
      if (!Number.isFinite(priceN) || priceN <= 0) continue;
      const vol = or(aF(q.vol24h_usd), 0.0);
      const interval = aF(q.interval_h);
      const rawF = aF(q.funding_raw);
      let f8 = null, apr = null;
      if (rawF !== null && interval !== null && interval > 0) {
        f8 = (rawF * 8.0) / interval * 100.0;
        apr = f8 * 3.0 * 365.0;
      }
      const stale = truthy(q.stale);
      rows.push({
        venue: q.venue || "", vtype: q.vtype || "",
        product: q.product || (q.vtype === "DOMESTIC" ? "spot" : "perp"),
        raw_symbol: q.raw_symbol || "", base: q.base || "", coin, name_ko: q.name_ko || "",
        price, price_n: priceN, price_krw: aF(q.price_krw), price_type: q.price_type || "",
        mult, funding_raw: rawF, interval_h: interval, f8_pct: f8, f_apr_pct: apr,
        vol24h_usd: vol, oi_usd: aF(q.oi_usd), liquid: !stale && vol >= minVol, stale, flag: "",
        next_funding_ms: ms(q.next_funding_ms), change_pct: aF(q.change_pct),
        high_vs_pct: aF(q.high_vs_pct), low_vs_pct: aF(q.low_vs_pct), change_basis: q.change_basis || "",
      });
    }
    return rows;
  }

  function pyRound(x) {
    // 파이썬 round(): 0.5는 짝수 쪽으로.
    const r = Math.round(x);
    return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
  }

  function unitFlag(price, med) {
    if (med === null || med === undefined || med <= 0 || price <= 0) return "";
    const ratio = price / med;
    const k = pyRound(Math.log10(ratio));
    if (k !== 0 && Math.abs(ratio / 10 ** k - 1) < 0.05) return `unit_x10^${k}`;
    return "";
  }

  function groupBy(rows) {
    const g = new Map();
    for (const r of rows) {
      if (!g.has(r.coin)) g.set(r.coin, []);
      g.get(r.coin).push(r);
    }
    return g;
  }

  function applyUnitFlags(rows) {
    const buckets = new Map();
    for (const r of rows) if (r.liquid) {
      if (!buckets.has(r.coin)) buckets.set(r.coin, []);
      buckets.get(r.coin).push(r.price_n);
    }
    const medians = new Map();
    for (const [c, vs] of buckets) if (vs.length) medians.set(c, median(vs));
    const flagged = [];
    for (const r of rows) {
      if (!r.liquid) { r.flag = ""; continue; }
      const flag = unitFlag(r.price_n, medians.get(r.coin));
      r.flag = flag;
      if (flag) { r.liquid = false; flagged.push(r); }
    }
    return flagged;
  }

  const spreadPct = (rows) => {
    const p = rows.map((r) => r.price_n);
    const lo = Math.min(...p);
    return ((Math.max(...p) - lo) / lo) * 100.0;
  };

  // 서로 limit% 안에 모인 거래소가 절반을 넘는 가격대. 같은 크기가 둘이면 어느 쪽이 맞는지 알 수 없으므로 null.
  function majority(rows, limitPct) {
    const srt = [...rows].sort((a, b) => a.price_n - b.price_n);
    let best = null, bestN = 0, tie = false, j = 0, prevJ = 0;
    for (let i = 0; i < srt.length; i++) {
      j = Math.max(j, i);
      while (j < srt.length && ((srt[j].price_n - srt[i].price_n) / srt[i].price_n) * 100.0 <= limitPct) j++;
      if (j === prevJ) continue;
      prevJ = j;
      const win = srt.slice(i, j);
      const n = nVenues(win);
      if (n > bestN) { best = win; bestN = n; tie = false; } else if (n === bestN) tie = true;
    }
    if (!best || tie || bestN < 2 || bestN * 2 <= nVenues(rows)) return null;
    return best;
  }

  // 튀는 거래소만 뺍니다. 해외끼리 먼저 정리해서, 국내 프리미엄이 해외 시세를 밀어내지 못하게 합니다.
  function outliers(rows, limitPct) {
    if (rows.length < 3 || spreadPct(rows) <= limitPct) return [];
    const isOvs = (r) => r.vtype !== "DOMESTIC";
    const ovs = rows.filter(isOvs);
    let dropped = [], settled = true;
    if (ovs.length >= 2 && spreadPct(ovs) > limitPct) {
      const kept = majority(ovs, limitPct);
      if (kept) dropped = ovs.filter((r) => !kept.includes(r)); else settled = false;
    }
    const rest = rows.filter((r) => !dropped.includes(r));
    if (spreadPct(rest) <= limitPct) return dropped;
    const kept = majority(rest, limitPct);
    if (!kept) return dropped;
    const extra = rest.filter((r) => !kept.includes(r));
    if (settled && extra.some(isOvs)) return dropped;
    if (!settled && !kept.some(isOvs)) return dropped;
    return dropped.concat(extra);
  }

  function applyOutlierFlags(rows, limitPct) {
    const flagged = [];
    for (const group of groupBy(rows.filter((r) => r.liquid)).values()) {
      const bad = outliers(group, limitPct);
      if (!bad.length) continue;
      const med = median(group.filter((r) => !bad.includes(r)).map((r) => r.price_n));
      for (const r of bad) {
        const dev = pyRound(((r.price_n - med) / med) * 100.0);
        r.liquid = false;
        r.flag = `튀는 가격 ${dev >= 0 ? "+" : ""}${dev}%`;
        flagged.push(r);
      }
    }
    return flagged;
  }

  function pairKind(low, high) {
    if (low === "DEX" || high === "DEX") return high === "DOMESTIC" ? "" : "hedge";
    return low === "DOMESTIC" || high === "DOMESTIC" ? "transfer" : "hedge";
  }

  // 최저·최고 한 쌍만이 아니라, 쓸 수 있는 거래소 조합을 넓은 순으로 모두 돌려줍니다.
  function venuePairs(rows, minGap, maxGap) {
    const srt = rows.filter((r) => r.liquid).sort((a, b) => a.price_n - b.price_n);
    const out = [];
    srt.forEach((lo, i) => {
      for (const hi of srt.slice(i + 1)) {
        if (lo.venue === hi.venue) continue;
        const gap = ((hi.price_n - lo.price_n) / lo.price_n) * 100.0;
        const kind = pairKind(lo.vtype, hi.vtype);
        if (gap < minGap || gap > maxGap || !kind) continue;
        out.push({
          coin: lo.coin, kind, gap_pct: gap,
          low_venue: lo.venue, low_type: lo.vtype, low_price: lo.price_n, low_symbol: lo.raw_symbol,
          high_venue: hi.venue, high_type: hi.vtype, high_price: hi.price_n, high_symbol: hi.raw_symbol,
          min_leg_vol: Math.min(lo.vol24h_usd, hi.vol24h_usd),
        });
      }
    });
    return sortDesc(out, (p) => p.gap_pct);
  }

  function argmin(rows, key) {
    let best = rows[0], bv = key(best);
    for (const r of rows.slice(1)) { const v = key(r); if (v < bv) { best = r; bv = v; } }
    return best;
  }
  function argmax(rows, key) {
    let best = rows[0], bv = key(best);
    for (const r of rows.slice(1)) { const v = key(r); if (v > bv) { best = r; bv = v; } }
    return best;
  }
  const nVenues = (rows) => new Set(rows.map((r) => r.venue)).size;
  const sortDesc = (arr, key) => arr.sort((a, b) => key(b) - key(a));

  function kimchi(rows) {
    const dom = rows.filter((r) => r.vtype === "DOMESTIC");
    const ovs = rows.filter((r) => r.vtype === "CEX" || r.vtype === "DEX");
    const out = {
      kimchi_pct: null, kimchi_venue: "", kimchi_price: null, kimchi_price_krw: null, overseas_ref: null,
      n_domestic: nVenues(dom), n_overseas: nVenues(ovs),
    };
    if (!dom.length || !ovs.length) return out;
    const ref = argmax(dom, (r) => r.vol24h_usd);
    const med = median(ovs.map((r) => r.price_n));
    if (med <= 0) return out;
    Object.assign(out, {
      kimchi_pct: ((ref.price_n - med) / med) * 100.0, kimchi_venue: ref.venue,
      kimchi_price: ref.price_n, kimchi_price_krw: ref.price_krw, overseas_ref: med,
    });
    return out;
  }

  function maxPair(pairs, key) {
    // 파이썬 max(): 같으면 앞의 것.
    let best = pairs[0], bv = key(best);
    for (const p of pairs.slice(1)) { const v = key(p); if (v > bv) { best = p; bv = v; } }
    return best;
  }

  function cexdexPrice(rows) {
    const cex = rows.filter((r) => r.vtype === "CEX");
    const dex = rows.filter((r) => r.vtype === "DEX");
    const blank = {
      cexdex_gap_pct: null, cexdex_buy_venue: "", cexdex_buy_type: "", cexdex_buy_price: null,
      cexdex_sell_venue: "", cexdex_sell_type: "", cexdex_sell_price: null,
    };
    if (!cex.length || !dex.length) return blank;
    const pn = (r) => r.price_n;
    const pairs = [[argmax(dex, pn), argmin(cex, pn)], [argmax(cex, pn), argmin(dex, pn)]];
    const [sell, buy] = maxPair(pairs, (p) => (p[0].price_n - p[1].price_n) / p[1].price_n);
    return {
      cexdex_gap_pct: ((sell.price_n - buy.price_n) / buy.price_n) * 100.0,
      cexdex_buy_venue: buy.venue, cexdex_buy_type: buy.vtype, cexdex_buy_price: buy.price_n,
      cexdex_sell_venue: sell.venue, cexdex_sell_type: sell.vtype, cexdex_sell_price: sell.price_n,
    };
  }

  const firstName = (rows) => { const r = rows.find((x) => x.name_ko); return r ? r.name_ko : ""; };

  function priceRecord(coin, rows, kim, suspectAt) {
    const lo = argmin(rows, (r) => r.price_n);
    const hi = argmax(rows, (r) => r.price_n);
    const gap = ((hi.price_n - lo.price_n) / lo.price_n) * 100.0;
    const rec = {
      coin, name_ko: firstName(rows), n_venues: nVenues(rows),
      low_venue: lo.venue, low_type: lo.vtype, low_price: lo.price_n, low_leg_vol: lo.vol24h_usd,
      high_venue: hi.venue, high_type: hi.vtype, high_price: hi.price_n, high_leg_vol: hi.vol24h_usd,
      gap_pct: gap, suspect: gap > suspectAt,
    };
    Object.assign(rec, cexdexPrice(rows), kim);
    return rec;
  }

  function asCexdexRow(rec) {
    if (rec.cexdex_gap_pct === null) return null;
    return Object.assign({}, rec, {
      low_venue: rec.cexdex_buy_venue, low_type: rec.cexdex_buy_type, low_price: rec.cexdex_buy_price,
      high_venue: rec.cexdex_sell_venue, high_type: rec.cexdex_sell_type, high_price: rec.cexdex_sell_price,
      gap_pct: rec.cexdex_gap_pct, n_venues: 2, suspect: false,
    });
  }

  function fundingRecord(coin, rows, priceSuspect) {
    const usable = rows.filter((r) => r.f8_pct !== null);
    if (nVenues(usable) < 2) return null;
    const f = (r) => r.f8_pct;
    const hi = argmax(usable, f);
    const lo = argmin(usable, f);
    const spread = hi.f8_pct - lo.f8_pct;
    const basis = ((hi.price_n - lo.price_n) / lo.price_n) * 100.0;
    const cex = usable.filter((r) => r.vtype === "CEX");
    const dex = usable.filter((r) => r.vtype === "DEX");
    let cd = {
      spread: null, basis: null, short: "", long: "", shortType: "", longType: "",
      shortF: null, longF: null, shortPx: null, longPx: null,
    };
    if (cex.length && dex.length) {
      const pairs = [[argmax(dex, f), argmin(cex, f)], [argmax(cex, f), argmin(dex, f)]];
      const [s, l] = maxPair(pairs, (p) => p[0].f8_pct - p[1].f8_pct);
      cd = {
        spread: s.f8_pct - l.f8_pct, basis: ((s.price_n - l.price_n) / l.price_n) * 100.0,
        short: s.venue, long: l.venue, shortType: s.vtype, longType: l.vtype,
        shortF: s.f8_pct, longF: l.f8_pct, shortPx: s.price_n, longPx: l.price_n,
      };
    }
    return {
      coin, name_ko: firstName(rows), n_venues: nVenues(usable),
      short_venue: hi.venue, short_type: hi.vtype, short_f8_pct: hi.f8_pct, short_price: hi.price_n,
      long_venue: lo.venue, long_type: lo.vtype, long_f8_pct: lo.f8_pct, long_price: lo.price_n,
      spread_8h_pct: spread, spread_apr_pct: spread * 3.0 * 365.0, entry_basis_pct: basis,
      short_leg_vol: hi.vol24h_usd, long_leg_vol: lo.vol24h_usd, min_leg_vol: Math.min(hi.vol24h_usd, lo.vol24h_usd),
      cexdex_spread_8h_pct: cd.spread, cexdex_entry_basis_pct: cd.basis,
      cexdex_short: cd.short, cexdex_short_type: cd.shortType, cexdex_short_f8: cd.shortF, cexdex_short_price: cd.shortPx,
      cexdex_long: cd.long, cexdex_long_type: cd.longType, cexdex_long_f8: cd.longF, cexdex_long_price: cd.longPx,
      price_suspect: priceSuspect,
    };
  }

  function splitPrice(groups, kimchiByCoin, suspectAt) {
    const ok = [], sus = [];
    for (const [coin, rows] of groups) {
      if (nVenues(rows) < 2) continue;
      const rec = priceRecord(coin, rows, kimchiByCoin.get(coin) || kimchi([]), suspectAt);
      (rec.suspect ? sus : ok).push(rec);
    }
    sortDesc(ok, (r) => r.gap_pct);
    sortDesc(sus, (r) => r.gap_pct);
    return [ok, sus];
  }

  function analyze(quotes, minVol, suspectGap, collectedKst) {
    const rows = prepare(quotes, minVol);
    const names = {};
    for (const r of rows) if (r.name_ko && !(r.coin in names)) names[r.coin] = r.name_ko;
    for (const r of rows) if (!r.name_ko) r.name_ko = names[r.coin] || "";
    const flagged = applyUnitFlags(rows).concat(applyOutlierFlags(rows, suspectGap));
    const liquid = rows.filter((r) => r.liquid);
    const kimchiByCoin = new Map();
    for (const [c, rs] of groupBy(liquid)) kimchiByCoin.set(c, kimchi(rs));
    const allGroups = groupBy(liquid);
    const ovGroups = groupBy(liquid.filter((r) => r.vtype === "CEX" || r.vtype === "DEX"));
    const [priceAll, suspectsAll] = splitPrice(allGroups, kimchiByCoin, suspectGap);
    const [priceOverseas, suspectsOverseas] = splitPrice(ovGroups, kimchiByCoin, suspectGap);
    const priceCexdex = sortDesc(priceOverseas.map(asCexdexRow).filter(Boolean), (r) => r.gap_pct);
    const priceDomestic = priceAll.filter((r) => r.kimchi_pct !== null);
    sortDesc(priceDomestic, (r) => Math.abs(r.kimchi_pct));
    const suspectCoins = new Set(suspectsOverseas.map((r) => r.coin));
    const fundingAll = [];
    for (const [coin, rs] of ovGroups) {
      const rec = fundingRecord(coin, rs, suspectCoins.has(coin));
      if (rec === null || rec.price_suspect) continue;
      fundingAll.push(rec);
    }
    sortDesc(fundingAll, (r) => r.spread_8h_pct);
    const fundingCexdex = [];
    for (const rec of fundingAll) {
      if (rec.cexdex_spread_8h_pct === null) continue;
      fundingCexdex.push(Object.assign({}, rec, {
        short_venue: rec.cexdex_short, short_type: rec.cexdex_short_type, short_f8_pct: rec.cexdex_short_f8,
        short_price: rec.cexdex_short_price, long_venue: rec.cexdex_long, long_type: rec.cexdex_long_type,
        long_f8_pct: rec.cexdex_long_f8, long_price: rec.cexdex_long_price,
        spread_8h_pct: rec.cexdex_spread_8h_pct, spread_apr_pct: rec.cexdex_spread_8h_pct * 3.0 * 365.0,
        entry_basis_pct: rec.cexdex_entry_basis_pct, n_venues: 2,
      }));
    }
    sortDesc(fundingCexdex, (r) => r.spread_8h_pct);
    const fundingHidden = [];
    for (const [coin, rs] of ovGroups) {
      if (!suspectCoins.has(coin)) continue;
      const rec = fundingRecord(coin, rs, true);
      if (rec !== null) fundingHidden.push(rec);
    }
    const byCoin = groupBy(rows);
    for (const rs of byCoin.values()) rs.sort((a, b) => a.price_n - b.price_n);
    return {
      collected_kst: collectedKst,
      price_all: priceAll, price_overseas: priceOverseas, price_cexdex: priceCexdex, price_domestic: priceDomestic,
      funding_all: fundingAll, funding_cexdex: fundingCexdex, funding_hidden: fundingHidden,
      suspects_all: suspectsAll, suspects_overseas: suspectsOverseas,
      unit_flags: flagged.map((r) => ({
        coin: r.coin, name_ko: r.name_ko, venue: r.venue, vtype: r.vtype, raw_symbol: r.raw_symbol,
        price_n: r.price_n, flag: r.flag, vol24h_usd: r.vol24h_usd,
      })),
      by_coin: byCoin, names, n_quotes: rows.length,
    };
  }

  // ---------- history.py (브라우저 localStorage) ----------
  const MAX_VENUES = 14;
  const KEEP_MS = 8 * 3600 * 1000;
  const HKEY = "gap-history-v1";
  const rnd = (x, sig = 6) => {
    const v = aF(x);
    return v === null ? null : Number(v.toPrecision(sig));
  };

  const HISTORY = {
    cap: HISTORY_POINTS, series: {}, pairs: {}, lastT: 0,
    load() {
      try {
        const raw = JSON.parse(lsGet(HKEY) || "null");
        if (raw && typeof raw === "object") {
          this.series = raw.coins && typeof raw.coins === "object" ? raw.coins : {};
          this.pairs = raw.pairs && typeof raw.pairs === "object" ? raw.pairs : {};
          this.lastT = Number(raw.last_t) || 0;
        }
      } catch (e) { this.series = {}; this.pairs = {}; this.lastT = 0; }
    },
    previous(coin) { const r = this.series[coin] || []; return r.length ? r[r.length - 1] : null; },
    count(coin) { return (this.series[coin] || []).length; },
    get(coin) {
      return (this.series[coin] || []).map((p) => ({
        t: p.t, gap: p.g, gap_overseas: p.go, gap_cexdex: p.gc, fund: p.f, fund_cexdex: p.fc,
        kimchi: p.k, prices: p.p || {},
      }));
    },
    record(epoch, priceRows, ovRows, cdRows, fRows, fcRows, byCoin) {
      if (epoch <= this.lastT) return;
      const m = (rows, k) => { const o = new Map(); for (const r of rows) o.set(r.coin, r[k]); return o; };
      const byGo = m(ovRows, "gap_pct"), byGc = m(cdRows, "gap_pct"), byF = m(fRows, "spread_8h_pct"), byFc = m(fcRows, "spread_8h_pct");
      const priceBy = new Map();
      for (const r of priceRows) if (!priceBy.has(r.coin)) priceBy.set(r.coin, r);
      const coins = new Set([...priceRows.map((r) => r.coin), ...byF.keys()]);
      for (const coin of coins) {
        const pr = priceBy.get(coin) || null;
        const quotes = (byCoin.get(coin) || []).filter((q) => q.liquid);
        quotes.sort((a, b) => (b.vol24h_usd || 0) - (a.vol24h_usd || 0));
        const prices = {};
        for (const q of quotes.slice(0, MAX_VENUES)) {
          const px = rnd(q.price_n);
          if (px !== null) prices[q.venue] = px;
        }
        const point = {
          t: epoch, g: rnd(pr ? pr.gap_pct : null, 5), go: rnd(byGo.get(coin), 5), gc: rnd(byGc.get(coin), 5),
          f: rnd(byF.get(coin), 5), fc: rnd(byFc.get(coin), 5), k: rnd(pr ? pr.kimchi_pct : null, 5), p: prices,
        };
        const bucket = this.series[coin] || (this.series[coin] = []);
        bucket.push(point);
        if (bucket.length > this.cap) bucket.splice(0, bucket.length - this.cap);
      }
      const cutoff = epoch - KEEP_MS;
      for (const [c, rows] of Object.entries(this.series)) {
        if (!rows.length || (rows[rows.length - 1].t || 0) < cutoff) delete this.series[c];
      }
      this.lastT = epoch;
    },
    recordPair(epoch, key, k) {
      const bucket = this.pairs[key] || (this.pairs[key] = []);
      if (bucket.length && bucket[bucket.length - 1].t === epoch) return;
      bucket.push({ t: epoch, k: rnd(k, 5) });
      if (bucket.length > this.cap) bucket.splice(0, bucket.length - this.cap);
    },
    pairSeries(key) { return (this.pairs[key] || []).map((p) => ({ t: p.t, kimchi: p.k })); },
    save(topCoins) {
      const full = JSON.stringify({ cap: this.cap, last_t: this.lastT, coins: this.series, pairs: this.pairs });
      if (lsSet(HKEY, full)) return;
      // 저장 공간이 모자라면 순위 위쪽 코인만 남깁니다.
      const keepSet = new Set(topCoins);
      const coins = {};
      for (const c of Object.keys(this.series)) if (keepSet.has(c)) coins[c] = this.series[c];
      lsSet(HKEY, JSON.stringify({ cap: this.cap, last_t: this.lastT, coins, pairs: this.pairs }));
    },
  };
  HISTORY.load();

  // ---------- wallet.py ----------
  const WALLET_REFRESH_SEC = 180;
  const KEEP_SEC = 900;
  const SOURCES = {
    Upbit: "ccx.upbit.com/api/v1/status/wallet (업비트 입출금 현황 공개 데이터)",
    Bithumb: "api.bithumb.com/public/assetsstatus/ALL",
    Coinone: "api.coinone.co.kr/public/v2/currencies",
    Binance: "www.binance.com/bapi/capital/v1/public/capital/getNetworkCoinAll",
    OKX: "www.okx.com/v2/asset/currency/status",
    Bitget: "api.bitget.com/api/v2/spot/public/coins",
    Gate: "api.gateio.ws/api/v4/spot/currencies",
    HTX: "api.huobi.pro/v2/reference/currencies",
  };
  const UNSUPPORTED = {
    Bybit: "공개 API 없음 (API 키 필요)",
    MEXC: "공개 API 없음 (API 키 필요)",
    BingX: "공개 API 없음 (API 키 필요)",
  };
  const NA_REASON = "DEX: 온체인 브리지 입출금이라 해당 없음";
  const fee = (x) => { const v = Number(x); return x === null || x === undefined || x === "" || Number.isNaN(v) ? null : v; };

  function agg(nets) {
    const one = (i) => {
      const vals = nets.map((n) => n[i]).filter((v) => v !== null && v !== undefined);
      return vals.length ? vals.some(Boolean) : null;
    };
    return [one(1), one(2)];
  }
  function put(out, coin, nets, note = "") {
    coin = String(coin || "").toUpperCase().trim();
    if (!coin) return;
    let [d, w] = agg(nets);
    const cur = out[coin];
    if (cur) {
      nets = cur.nets.concat(nets);
      [d, w] = agg(nets);
      note = cur.note || note;
    }
    out[coin] = { d, w, nets: nets.slice(0, 12), note: note || "" };
  }

  const WALLET_FETCHERS = {
    async Upbit() {
      const out = {};
      const map = { working: [true, true], withdraw_only: [false, true], deposit_only: [true, false], paused: [false, false], unsupported: [false, false] };
      for (const x of await get("https://ccx.upbit.com/api/v1/status/wallet")) {
        const [d, w] = map[x.wallet_state] || [null, null];
        put(out, x.currency, [[x.currency, d, w, null]], String(x.message || "").replace(/^[* ]+|[* ]+$/g, ""));
      }
      return out;
    },
    async Bithumb() {
      const j = await get("https://api.bithumb.com/public/assetsstatus/ALL");
      if (j.status !== "0000") throw new Error(`status ${j.status}`);
      const out = {};
      for (const [coin, x] of Object.entries(j.data || {})) put(out, coin, [[coin, x.deposit_status === 1, x.withdrawal_status === 1, null]]);
      return out;
    },
    async Coinone() {
      const out = {};
      for (const x of (await get("https://api.coinone.co.kr/public/v2/currencies")).currencies || []) {
        put(out, x.symbol, [[x.symbol, x.deposit_status === "normal", x.withdraw_status === "normal", fee(x.withdrawal_fee)]]);
      }
      return out;
    },
    async Binance() {
      const out = {};
      for (const x of (await get("https://www.binance.com/bapi/capital/v1/public/capital/getNetworkCoinAll")).data || []) {
        let nets = (x.networkList || []).map((n) => [n.network, !!n.depositEnable, !!n.withdrawEnable, fee(n.withdrawFee)]);
        if (!nets.length) nets = [[x.coin, !!x.depositAllEnable, !!x.withdrawAllEnable, null]];
        put(out, x.coin, nets);
      }
      return out;
    },
    async OKX() {
      const out = {};
      const seen = new Set();
      for (let page = 1; page < 80; page++) {
        const data = (await get("https://www.okx.com/v2/asset/currency/status", { page })).data || [];
        if (!data.length) break;
        for (const x of data) {
          const sym = x.symbol;
          if (seen.has(sym)) continue;
          seen.add(sym);
          const nets = {};
          const nm = (n) => { const s = String(n.symbol || ""); const i = s.indexOf("-"); return i >= 0 ? s.slice(i + 1) : s; };
          for (const n of x.depositSubCurrencyList || []) (nets[nm(n)] = nets[nm(n)] || [nm(n), null, null, null])[1] = !!n.rechargeable;
          for (const n of x.withdrawSubCurrencyList || []) (nets[nm(n)] = nets[nm(n)] || [nm(n), null, null, null])[2] = !!n.withdrawable;
          for (const n of x.depositSubCurrencyList || []) {
            if (nets[nm(n)][2] === null && "withdrawable" in n) nets[nm(n)][2] = !!n.withdrawable;
          }
          put(out, sym, Object.values(nets));
        }
        await sleep(150);
      }
      if (!Object.keys(out).length) throw new Error("빈 응답");
      return out;
    },
    async Bitget() {
      const out = {};
      for (const x of (await get("https://api.bitget.com/api/v2/spot/public/coins")).data || []) {
        put(out, x.coin, (x.chains || []).map((n) => [n.chain, n.rechargeable === "true", n.withdrawable === "true", fee(n.withdrawFee)]));
      }
      return out;
    },
    async Gate() {
      const out = {};
      for (const x of await get("https://api.gateio.ws/api/v4/spot/currencies")) {
        const base = String(x.currency || "").split("_")[0];
        if (truthy(x.delisted)) continue;
        let nets = (x.chains || []).map((n) => [n.name, !n.deposit_disabled, !n.withdraw_disabled, null]);
        if (!nets.length) nets = [[x.chain || base, !x.deposit_disabled, !x.withdraw_disabled, null]];
        put(out, base, nets);
      }
      return out;
    },
    async HTX() {
      const out = {};
      for (const x of (await get("https://api.huobi.pro/v2/reference/currencies")).data || []) {
        const nets = (x.chains || []).map((n) => [n.displayName || n.chain, n.depositStatus === "allowed", n.withdrawStatus === "allowed", fee(n.transactFeeWithdraw)]);
        const note = x.instStatus === null || x.instStatus === undefined || x.instStatus === "normal" ? "" : String(x.instStatus);
        put(out, x.currency, nets, note);
      }
      return out;
    },
  };

  const WALLET = {
    data: {},
    async refresh(only) {
      const items = Object.entries(WALLET_FETCHERS).filter(([v]) => !only || only.has(v));
      await Promise.all(items.map(async ([venue, fn]) => {
        const t = Date.now();
        let err = "";
        let coins = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const got = await fn();
            if (!Object.keys(got).length) throw new Error("빈 응답");
            coins = got;
            break;
          } catch (e) {
            err = errText(e).slice(0, 160);
            await sleep(1500 + attempt * 2000);
          }
        }
        const now = Date.now() / 1000;
        const cur = this.data[venue] || {};
        const secs = Math.round((Date.now() - t) / 100) / 10;
        if (coins) this.data[venue] = { coins, at: now, error: "", secs };
        else {
          const kept = cur.at && now - cur.at <= KEEP_SEC ? cur.coins : null;
          this.data[venue] = { coins: kept, at: cur.at, error: err, secs };
        }
      }));
    },
    async loop() {
      let lastFull = 0;
      for (;;) {
        let only = null;
        if (Date.now() / 1000 - lastFull < WALLET_REFRESH_SEC) {
          only = new Set(Object.entries(this.data).filter(([, d]) => d.error).map(([v]) => v));
          if (!only.size) { await sleep(60000); continue; }
        } else lastFull = Date.now() / 1000;
        try { await this.refresh(only); } catch (e) { /* 다음에 다시 */ }
        await sleep(60000);
      }
    },
    meta() {
      const out = {};
      for (const venue of Object.keys(WALLET_FETCHERS)) {
        const v = this.data[venue] || {};
        const has = v.coins && Object.keys(v.coins).length;
        let reason;
        if (has && !v.error) reason = "";
        else if (v.error) reason = (has ? "최근 갱신 실패, 이전 값 사용: " : "가져오기 실패: ") + v.error;
        else reason = has ? "" : "수집 중";
        out[venue] = {
          state: has ? "ok" : (Object.keys(v).length ? "error" : "loading"),
          reason, source: SOURCES[venue],
          updated_kst: v.at ? kstString(v.at * 1000, true) : null,
          coins: v.coins ? Object.keys(v.coins).length : 0,
        };
      }
      for (const [venue, why] of Object.entries(UNSUPPORTED)) {
        out[venue] = { state: "unsupported", reason: why, source: "", updated_kst: null, coins: 0 };
      }
      return out;
    },
    status(venue, coin, vtype = "") {
      const blank = (why, extra) => Object.assign({ v: venue, d: null, w: null, nets: [], note: "", why }, extra || {});
      if (vtype === "DEX") return blank(NA_REASON, { na: true });
      if (venue in UNSUPPORTED) return blank(UNSUPPORTED[venue]);
      const v = this.data[venue];
      const coins = (v || {}).coins;
      if (!(venue in WALLET_FETCHERS)) return blank("상태 출처 없음");
      if (!coins || !Object.keys(coins).length) {
        const why = !v ? "수집 중" : "가져오기 실패" + (v.error ? `: ${v.error.slice(0, 60)}` : "");
        return blank(why);
      }
      const c = coins[String(coin || "").toUpperCase()];
      if (!c) return blank("이 거래소 목록에 없는 코인");
      return { v: venue, d: c.d, w: c.w, nets: c.nets, note: c.note, why: "" };
    },
  };

  function side(st, key) {
    const idx = key === "w" ? 2 : 1;
    const nets = st.nets.map((n) => [n[0], n[idx], key === "w" ? n[3] : null]);
    return { v: st.v, s: st[key], nets: nets.slice(0, 6), why: st.why, note: st.note, na: !!st.na };
  }
  function moveInfo(coin, fromVenue, fromType, toVenue, toType) {
    const outSt = fromVenue ? side(WALLET.status(fromVenue, coin, fromType), "w") : null;
    const inSt = toVenue ? side(WALLET.status(toVenue, coin, toType), "d") : null;
    const vals = [outSt, inSt].filter((x) => x !== null).map((x) => x.s);
    let move;
    if (vals.some((v) => v === false)) move = "blocked";
    else if (vals.length && vals.every((v) => v === true)) move = "ok";
    else move = "unknown";
    return { out: outSt, in: inSt, move };
  }
  function walletAttach(payload) {
    for (const key of ["price_all", "price_overseas", "price_cexdex"]) {
      for (const r of payload[key] || []) r.wallet = moveInfo(r.coin, r.low_venue, r.low_type, r.high_venue, r.high_type);
    }
    for (const r of payload.price_domestic || []) {
      const k = r.kimchi_pct;
      const v = r.kimchi_venue;
      r.wallet_dom = k !== null && k >= 0 ? moveInfo(r.coin, null, "", v, "DOMESTIC") : moveInfo(r.coin, v, "DOMESTIC", null, "");
    }
    payload.wallet_meta = WALLET.meta();
  }

  // ---------- server.py ----------
  const HEAT_COINS = 12;
  const HEAT_VENUES = 12;
  const KIMP_DOMESTIC = ["Upbit", "Bithumb", "Coinone"];
  const KIMP_OVERSEAS = ["Binance", "Bybit", "OKX", "HTX", "Gate", "Bitget", "MEXC"];
  const HEAT_PREFERRED = [
    "Binance", "Bybit", "OKX", "Bitget", "Gate", "MEXC", "BingX", "HTX",
    "Upbit", "Bithumb", "Coinone", "Hyperliquid", "edgeX", "Lighter", "Aster", "dYdX",
  ];

  const INITIAL = {
    ok: false, collecting: true, updated_kst: null, refresh_sec: REFRESH_SEC, min_vol_usd: MIN_VOL_USD,
    suspect_gap_pct: SUSPECT_GAP_PCT, venues: [], fx: null, price_all: [], price_overseas: [], price_cexdex: [],
    price_domestic: [], funding_all: [], funding_cexdex: [], suspects_all: [], suspects_overseas: [],
    unit_flags: [], names: {}, stats: {},
  };

  const HUB = {
    body: JSON.stringify(INITIAL), etag: '"0"', payload: INITIAL, byCoin: new Map(),
    publish(payload, byCoin) {
      this.body = JSON.stringify(payload);
      this.etag = '"' + String(payload.updated_epoch || "0") + '"';
      this.payload = payload;
      this.byCoin = byCoin;
    },
    coin(symbol) {
      const key = String(symbol || "").trim();
      const rows = this.byCoin.get(key) || this.byCoin.get(key.toUpperCase());
      if (!rows) return null;
      const p = this.payload;
      const c = rows.length ? rows[0].coin : key;
      return {
        ok: true, coin: c, name_ko: (p.names || {})[c] || "", updated_kst: p.updated_kst, fx: p.fx,
        min_vol_usd: p.min_vol_usd, quotes: rows, pairs: coinPairs(rows), wallet: coinWallet(rows), wallet_meta: p.wallet_meta || {},
        history: HISTORY.get(c), history_cap: HISTORY.cap,
      };
    },
    kimp(dom, ovs) {
      if (!KIMP_DOMESTIC.includes(dom) || !KIMP_OVERSEAS.includes(ovs)) return null;
      const p = this.payload;
      const fx = (p.fx || {}).krw_per_usdt || 0;
      return {
        ok: true, domestic: dom, overseas: ovs, updated_kst: p.updated_kst, fx: p.fx,
        rows: kimpRows(this.byCoin, dom, ovs, p.names || {}, fx),
        btc_history: HISTORY.pairSeries(`${dom}|${ovs}`),
        grades: {
          A: "국내 24시간 거래대금 5천만 달러 이상", B: "1천만 달러 이상", C: "100만 달러 이상",
          D: "20만 달러 이상", E: "20만 달러 미만",
        },
      };
    },
  };

  function coinPairs(rows) {
    const pairs = venuePairs(rows, 0.5, SUSPECT_GAP_PCT).slice(0, 20);
    for (const p of pairs) {
      if (p.kind === "transfer") p.move = moveInfo(p.coin, p.low_venue, p.low_type, p.high_venue, p.high_type).move;
    }
    return pairs;
  }

  function coinWallet(rows) {
    const seen = {};
    for (const q of rows) if (q.venue && !(q.venue in seen)) seen[q.venue] = WALLET.status(q.venue, q.coin, q.vtype || "");
    return seen;
  }
  function pickVenue(quotes, venue) {
    const hits = quotes.filter((q) => q.venue === venue && (q.price_n || 0) > 0);
    if (!hits.length) return null;
    const liq = hits.filter((q) => q.liquid);
    return (liq.length ? liq : hits)[0];
  }
  function grade(vol) {
    vol = vol || 0;
    if (vol >= 50000000) return "A";
    if (vol >= 10000000) return "B";
    if (vol >= 1000000) return "C";
    if (vol >= 200000) return "D";
    return "E";
  }
  function kimpRows(byCoin, dom, ovs, names, fx) {
    const rows = [];
    for (const [coin, quotes] of byCoin) {
      const d = pickVenue(quotes, dom);
      const o = pickVenue(quotes, ovs);
      if (!d || !o || !truthy(o.price_n)) continue;
      const k = ((d.price_n - o.price_n) / o.price_n) * 100.0;
      const vol = d.vol24h_usd || 0;
      rows.push({
        coin, name_ko: names[coin] || d.name_ko || "", price_krw: d.price_krw, price_usd: d.price_n,
        overseas_usd: o.price_n, overseas_krw: fx ? o.price_n * fx : null, kimchi_pct: k,
        change_pct: d.change_pct, high_vs_pct: d.high_vs_pct, low_vs_pct: d.low_vs_pct,
        change_basis: d.change_basis || "", grade: grade(vol), vol24h_usd: vol,
        liquid: !!(d.liquid && o.liquid),
        wallet: k >= 0 ? moveInfo(coin, ovs, "CEX", dom, "DOMESTIC") : moveInfo(coin, dom, "DOMESTIC", ovs, "CEX"),
      });
    }
    sortDesc(rows, (r) => r.vol24h_usd || 0);
    return rows;
  }
  function recordBtcPairs(epoch, byCoin) {
    const btc = byCoin.get("BTC") || [];
    for (const dom of KIMP_DOMESTIC) {
      const d = pickVenue(btc, dom);
      if (!d) continue;
      for (const ovs of KIMP_OVERSEAS) {
        const o = pickVenue(btc, ovs);
        if (!o || !truthy(o.price_n)) continue;
        HISTORY.recordPair(epoch, `${dom}|${ovs}`, ((d.price_n - o.price_n) / o.price_n) * 100.0);
      }
    }
  }
  const sub = (a, b) => (a === null || a === undefined || b === null || b === undefined ? null : a - b);
  function attachDelta(rows, valueKey, prevKey, outKey) {
    for (const r of rows) {
      const prev = HISTORY.previous(r.coin || "");
      r[outKey] = sub(r[valueKey], prev ? prev[prevKey] : null);
    }
  }
  function heat(ranked, byCoin) {
    const picked = [], cells = {}, types = {}, counts = {};
    for (const rec of ranked) {
      if (picked.length >= HEAT_COINS) break;
      const liq = (byCoin.get(rec.coin) || []).filter((q) => q.liquid);
      if (liq.length < 2) continue;
      const med = median(liq.map((q) => q.price_n));
      if (med <= 0) continue;
      const cell = {};
      for (const q of liq) {
        cell[q.venue] = Math.round(((q.price_n - med) / med) * 100.0 * 1000) / 1000;
        types[q.venue] = q.vtype || "";
        counts[q.venue] = (counts[q.venue] || 0) + 1;
      }
      picked.push({ coin: rec.coin, name_ko: rec.name_ko || "" });
      cells[rec.coin] = cell;
    }
    let venues = HEAT_PREFERRED.filter((v) => counts[v]);
    const rest = Object.keys(counts).filter((v) => !venues.includes(v))
      .sort((a, b) => counts[b] - counts[a] || (a < b ? -1 : a > b ? 1 : 0));
    venues = venues.concat(rest).slice(0, HEAT_VENUES);
    const t = {};
    for (const v of venues) t[v] = types[v] || "";
    return { coins: picked, venues, types: t, cells };
  }
  function annotate(p, byCoin) {
    attachDelta(p.price_all, "gap_pct", "g", "gap_delta");
    attachDelta(p.price_overseas, "gap_pct", "go", "gap_delta");
    attachDelta(p.price_cexdex, "gap_pct", "gc", "gap_delta");
    attachDelta(p.price_domestic, "kimchi_pct", "k", "kimchi_delta");
    attachDelta(p.funding_all, "spread_8h_pct", "f", "fund_delta");
    attachDelta(p.funding_cexdex, "spread_8h_pct", "fc", "fund_delta");
    for (const rows of [p.price_all, p.price_overseas, p.price_cexdex]) attachDelta(rows, "kimchi_pct", "k", "kimchi_delta");
    HISTORY.record(p.updated_epoch, p.price_all, p.price_overseas, p.price_cexdex, p.funding_all, p.funding_cexdex, byCoin);
    recordBtcPairs(p.updated_epoch, byCoin);
    HISTORY.save(p.price_all.slice(0, 80).map((r) => r.coin).concat(p.funding_all.slice(0, 40).map((r) => r.coin)));
    p.heat = {
      all: heat(p.price_all, byCoin), overseas: heat(p.price_overseas, byCoin),
      cexdex: heat(p.price_cexdex, byCoin), domestic: heat(p.price_domestic, byCoin),
    };
    p.history_cap = HISTORY.cap;
    p.history_points = HISTORY.count("BTC");
  }
  function publicVenue(v, nRows, stale, age) {
    return {
      venue: v.venue, vtype: v.vtype, product: v.product, ok: !!(v.ok || stale), stale, rows: nRows,
      secs: v.secs || 0, age_sec: age === null || age === undefined ? null : Math.round(age * 10) / 10,
      error: v.ok && !stale ? "" : v.error || "",
    };
  }

  const LAST_GOOD = {};
  async function cycle() {
    const started = Date.now();
    const raw = await collectOnce();
    const quotes = [];
    const venues = [];
    for (const v of raw.venues) {
      let rows = v.rows;
      let stale = false;
      let age = null;
      if (rows.length && v.ok) LAST_GOOD[v.venue] = [rows, Date.now() / 1000];
      else {
        const prev = LAST_GOOD[v.venue];
        if (prev) {
          age = Date.now() / 1000 - prev[1];
          if (age <= (v.reuse_sec || STALE_REUSE_SEC) && prev[0].length) {
            rows = prev[0].map((r) => Object.assign({}, r, { stale: true }));
            stale = true;
          } else rows = [];
        } else rows = [];
      }
      quotes.push(...rows);
      venues.push(publicVenue(v, rows.length, stale, v.ok && v.rows.length ? 0 : age));
    }
    const kst = kstString(Date.now());
    const result = analyze(quotes, MIN_VOL_USD, SUSPECT_GAP_PCT, kst);
    const elapsed = (Date.now() - started) / 1000;
    const sleepFor = Math.max(0, REFRESH_SEC - elapsed);
    const now = Date.now();
    const pa = result.price_all, fa = result.funding_all;
    const payload = {
      ok: true, collecting: false, updated_kst: kst, updated_epoch: now, server_epoch: now,
      next_epoch: Math.round(now + sleepFor * 1000), collect_sec: Math.round(elapsed * 10) / 10,
      refresh_sec: REFRESH_SEC, min_vol_usd: MIN_VOL_USD, suspect_gap_pct: SUSPECT_GAP_PCT,
      fx: raw.fx, indicators: raw.indicators || [], long_short: raw.long_short || [], venues,
      names: result.names, price_all: pa, price_overseas: result.price_overseas, price_cexdex: result.price_cexdex,
      price_domestic: result.price_domestic, funding_all: fa, funding_cexdex: result.funding_cexdex,
      suspects_all: result.suspects_all, suspects_overseas: result.suspects_overseas, unit_flags: result.unit_flags,
      stats: {
        venues_ok: venues.filter((v) => v.ok && !v.stale).length,
        venues_stale: venues.filter((v) => v.stale).length,
        venues_total: venues.length, quotes: result.n_quotes, price_coins: pa.length, funding_coins: fa.length,
        suspects: result.suspects_all.length, unit_flags: result.unit_flags.length,
        domestic_coins: result.price_domestic.length,
        max_gap_pct: pa.length ? pa[0].gap_pct : null,
        max_funding_8h: fa.length ? fa[0].spread_8h_pct : null,
      },
    };
    annotate(payload, result.by_coin);
    try { walletAttach(payload); } catch (e) { /* 입출금 상태는 비워 둠 */ }
    HUB.publish(payload, result.by_coin);
    return sleepFor;
  }

  async function loop() {
    for (;;) {
      let sleepFor = REFRESH_SEC;
      try { sleepFor = await cycle(); } catch (e) {
        if (G.console) console.error("수집 실패", e);
        sleepFor = Math.min(REFRESH_SEC, 15);
      }
      await sleep(sleepFor * 1000);
    }
  }

  // ---------- app.js가 부르는 /api/* 를 페이지 안에서 응답 ----------
  function jsonResponse(status, obj, extra) {
    const body = typeof obj === "string" ? obj : JSON.stringify(obj);
    return new Response(body, { status, headers: Object.assign({ "Content-Type": "application/json; charset=utf-8" }, extra || {}) });
  }

  G.fetch = function (input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    const m = url.match(/(?:^|\/)api\/(snapshot|coin|kimp|health)(\?.*)?$/);
    if (!m) return nativeFetch(input, init);
    const params = new URLSearchParams((m[2] || "").slice(1));
    const kind = m[1];
    if (kind === "health") return Promise.resolve(jsonResponse(200, { ok: true }));
    if (kind === "snapshot") {
      const h = (init && init.headers) || {};
      const inm = typeof h.get === "function" ? h.get("If-None-Match") : h["If-None-Match"];
      if (inm && inm === HUB.etag) return Promise.resolve(new Response(null, { status: 304, headers: { ETag: HUB.etag } }));
      return Promise.resolve(jsonResponse(200, HUB.body, { ETag: HUB.etag }));
    }
    if (kind === "kimp") {
      const found = HUB.kimp(params.get("domestic") || "Upbit", params.get("overseas") || "Binance");
      if (!found) return Promise.resolve(jsonResponse(400, { ok: false, error: "기준 거래소를 확인해 주세요" }));
      return Promise.resolve(jsonResponse(200, found));
    }
    const symbol = params.get("symbol") || "";
    if (!symbol || symbol.length > 64 || symbol.includes("/") || symbol.includes("\\")) {
      return Promise.resolve(jsonResponse(400, { ok: false, error: "잘못된 코인 이름" }));
    }
    const found = HUB.coin(symbol);
    if (!found) return Promise.resolve(jsonResponse(404, { ok: false, error: "이 코인의 시세가 없습니다" }));
    return Promise.resolve(jsonResponse(200, found));
  };

  G.GapLive = { analyze, venuePairs, runOne, normalizeSymbol, cycle, HUB, HISTORY, WALLET, VENUES, collectOnce };
  if (!G.GAP_LIVE_NO_AUTOSTART) {
    loop();
    WALLET.loop();
  }
})(typeof window !== "undefined" ? window : globalThis);

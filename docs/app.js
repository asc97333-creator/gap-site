"use strict";

const S = {
  data: null,
  etag: "",
  tab: "kimp",
  filter: { price: "all", funding: "all", suspect: "all" },
  sort: {
    price: { key: null, dir: -1 },
    funding: { key: null, dir: -1 },
    suspect: { key: null, dir: -1 },
    status: { key: null, dir: 1 },
    domestic: { key: null, dir: -1 },
    kimp: { key: "vol24h_usd", dir: -1 },
  },
  kimpDom: "Upbit",
  kimpOvs: "Binance",
  kimp: null,
  q: "",
  selected: null,
  skew: 0,
  detailToken: 0,
  view: "both",
  fav: new Set(),
  venues: new Set(),
  onlyFav: false,
  onlyMove: false,
  minGap: "",
  minVol: "",
  feeBps: "5",
  alertGap: "",
  notify: false,
  seenAlerts: new Set(),
  alertReady: false,
};

function loadSet(key) {
  try { return new Set(JSON.parse(localStorage.getItem(key) || "[]")); }
  catch (e) { return new Set(); }
}
S.view = localStorage.getItem("gap-view") || "both";
S.kimpDom = localStorage.getItem("gap-kimp-dom") || "Upbit";
S.kimpOvs = localStorage.getItem("gap-kimp-ovs") || "Binance";
// 이 화면에서 직접 고른 쪽은 자동으로 바꾸지 않습니다.
S.kimpPicked = { dom: false, ovs: false };
if (!["Upbit", "Bithumb", "Coinone"].includes(S.kimpDom)) S.kimpDom = "Upbit";
if (!["Binance", "Bybit", "OKX", "HTX", "Gate", "Bitget", "MEXC"].includes(S.kimpOvs)) S.kimpOvs = "Binance";
S.fav = loadSet("gap-fav");
S.venues = loadSet("gap-venues");
S.onlyFav = localStorage.getItem("gap-onlyfav") === "1";
S.onlyMove = localStorage.getItem("gap-onlymove") === "1";
S.minGap = localStorage.getItem("gap-mingap") || "";
S.minVol = localStorage.getItem("gap-minvol") || "";
S.feeBps = localStorage.getItem("gap-fee") || "5";
S.alertGap = localStorage.getItem("gap-alert") || "";
S.notify = localStorage.getItem("gap-notify") === "1";
if (localStorage.getItem("gap-theme") === "light") document.body.classList.add("light");

function feePct() {
  const bps = Number(S.feeBps);
  if (!Number.isFinite(bps) || bps < 0) return 0;
  return (2 * bps) / 100;
}

function saveSet(key, set) {
  localStorage.setItem(key, JSON.stringify([...set]));
}

const $ = (id) => document.getElementById(id);

function wLabel(side) {
  if (side.na) return "해당 없음";
  if (side.s === true) return "가능";
  if (side.s === false) return "중단";
  return "확인 불가";
}

function wMark(side, kind) {
  if (!side) return "";
  const cls = side.na ? "na" : side.s === true ? "ok" : side.s === false ? "bad" : "unk";
  const sym = side.na ? "—" : side.s === true ? "✓" : side.s === false ? "✗" : "?";
  const lines = [];
  (side.nets || []).forEach((n) => {
    const st = n[1] === true ? "가능" : n[1] === false ? "중단" : "확인 불가";
    const fee = finite(n[2]) ? ` · 수수료 ${n[2]}` : "";
    lines.push(`${n[0]}: ${st}${fee}`);
  });
  if (side.note) lines.push(`공지: ${side.note}`);
  if (side.why) lines.push(side.why);
  const value = `${kind} ${wLabel(side)}`;
  return `<span class="wm ${cls}" data-tip-title="${esc(side.v)} ${esc(kind)}" data-tip-value="${esc(value)}" data-tip-sub="${esc(lines.join("\n"))}">${esc(kind)} ${sym}</span>`;
}

function walletCell(w) {
  if (!w) return `<span class="wcell"><span class="wm unk">확인 불가</span></span>`;
  const block = w.move === "blocked" ? `<span class="wblock" data-tip-title="이동 불가" data-tip-value="${esc(w.out && w.out.s === false ? w.out.v + " 출금 중단" : w.in ? w.in.v + " 입금 중단" : "")}" data-tip-sub="싼 곳에서 출금하거나 비싼 곳에 입금할 수 없어 코인을 옮겨 차익을 낼 수 없습니다.">이동 불가</span>` : "";
  return `<span class="wcell">${wMark(w.out, "출금")}${w.out && w.in ? `<span class="warrow">→</span>` : ""}${wMark(w.in, "입금")}${block}</span>`;
}

function rowWallet(r) {
  return S.tab === "price" && S.filter.price === "domestic" ? r.wallet_dom : r.wallet;
}

function moveRank(r) {
  const w = rowWallet(r);
  const m = w && w.move;
  return m === "ok" ? 2 : m === "blocked" ? 0 : 1;
}

function moveOk(r) {
  const w = rowWallet(r);
  return !!(w && w.move === "ok");
}

function detailWallet(st) {
  if (!st) return `<span class="wm unk">확인 불가</span>`;
  const side = (key) => ({
    v: st.v, s: st[key], na: st.na, why: st.why, note: st.note,
    nets: (st.nets || []).map((n) => [n[0], key === "d" ? n[1] : n[2], key === "w" ? n[3] : null]),
  });
  return `<span class="wcell">${wMark(side("d"), "입금")}${wMark(side("w"), "출금")}</span>`;
}

const FILTERS = {
  kimp: [],
  price: [
    ["all", "전체"],
    ["overseas", "해외 선물"],
    ["cexdex", "CEX↔DEX"],
    ["domestic", "국내 현물"],
  ],
  funding: [
    ["all", "전체 거래소"],
    ["cexdex", "CEX↔DEX만"],
  ],
  suspect: [
    ["all", "전체 시세"],
    ["overseas", "해외 선물만"],
  ],
  status: [],
};

const HINTS = {
  kimp: {
    all: "김프 = (국내 달러가격 − 해외 달러가격) / 해외 달러가격. 국내 가격은 원화 체결가를 USDT 환율로 나눈 값입니다. 등급은 국내 24시간 거래대금 기준입니다. A 5천만 달러, B 1천만, C 100만, D 20만, E는 그 미만.",
  },
  price: {
    all: "전 거래소 마크·현물가의 (최고 − 최저) / 최저. 국내 원화 현물도 포함됩니다. CEX↔DEX와 김치 프리미엄은 별도 열입니다.",
    overseas: "CEX·DEX 선물만으로 다시 계산한 가격 갭입니다. 국내 현물은 빼되, 김치 열은 참고용으로 남겨 둡니다.",
    cexdex: "CEX와 DEX 사이에서만 싼 곳과 비싼 곳을 고릅니다. 같은 종류끼리의 차이는 들어가지 않습니다.",
    domestic: "김치 프리미엄 = (국내 대표가 − 해외 중간값) / 해외 중간값. 대표 국내가는 거래대금이 가장 큰 곳이고, 해외 중간값은 조건을 통과한 CEX·DEX 가격의 중간값입니다. 20%를 넘으면 티커 충돌 의심으로 빠집니다.",
  },
  funding: {
    all: "숏은 8시간 환산 펀딩이 높은 곳, 롱은 낮은 곳입니다. 갭은 그 차이. 진입 가격차는 숏 거래소 가격이 롱 거래소보다 얼마나 높은지이며, 양수면 진입 가격이 유리합니다.",
    cexdex: "펀딩 갭의 양쪽이 각각 CEX와 DEX인 경우만 보여 줍니다. 숫자는 그 두 곳 기준입니다.",
  },
  suspect: {
    all: "가격 갭이 기준(기본 20%)을 넘으면 다른 자산이 같은 티커를 쓰거나, 상장 직후·멈춘 시세일 수 있어 순위에서는 빼 둡니다.",
    overseas: "국내 현물을 빼고 선물끼리만 봤을 때도 갭이 큰 코인입니다. 펀딩 순위에서도 제외합니다.",
  },
  status: {
    all: "거래소마다 공개 API를 주기적으로 다시 읽습니다. 직전 시세는 이번 수집이 실패해서 몇 분 안의 이전 값을 잠깐 쓰는 경우입니다.",
  },
};

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function finite(x) {
  return typeof x === "number" && Number.isFinite(x);
}

function fmtPx(x) {
  if (!finite(x)) return "—";
  const ax = Math.abs(x);
  if (ax >= 1000) return x.toLocaleString("ko-KR", { maximumFractionDigits: 2 });
  if (ax >= 1) return x.toLocaleString("ko-KR", { maximumFractionDigits: 4 });
  if (ax >= 0.01) return x.toLocaleString("ko-KR", { maximumFractionDigits: 6 });
  return x.toPrecision(4);
}

function pctDigits(x) {
  const ax = Math.abs(x);
  if (ax >= 100) return 1;
  if (ax >= 10) return 2;
  return 3;
}

function fmtPct(x, digits) {
  if (!finite(x)) return "—";
  const d = digits ?? pctDigits(x);
  return x.toLocaleString("ko-KR", { minimumFractionDigits: d, maximumFractionDigits: d }) + "%";
}

function fmtSigned(x, digits) {
  if (!finite(x)) return "—";
  const d = digits ?? pctDigits(x);
  const body = Math.abs(x).toLocaleString("ko-KR", { minimumFractionDigits: d, maximumFractionDigits: d });
  const sign = x > 0 ? "+" : x < 0 ? "−" : "";
  return sign + body + "%";
}

function fmtWhen(ms) {
  if (!finite(ms)) return "";
  const now = Date.now() + (S.skew || 0);
  if (ms < now - 6 * 3600 * 1000 || ms > now + 48 * 3600 * 1000) return "";
  const k = new Date(ms + 9 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `다음 ${p(k.getUTCMonth() + 1)}/${p(k.getUTCDate())} ${p(k.getUTCHours())}:${p(k.getUTCMinutes())}`;
}

function fmtVol(x) {
  if (!finite(x)) return "—";
  const ax = Math.abs(x);
  if (ax >= 1e9) return "$" + (x / 1e9).toFixed(2) + "B";
  if (ax >= 1e6) return "$" + (x / 1e6).toFixed(2) + "M";
  if (ax >= 1e3) return "$" + (x / 1e3).toFixed(1) + "K";
  return "$" + Math.round(x).toLocaleString("ko-KR");
}

function fmtKrw(x) {
  if (!finite(x)) return "—";
  if (Math.abs(x) >= 100) return Math.round(x).toLocaleString("ko-KR") + "원";
  return x.toLocaleString("ko-KR", { maximumFractionDigits: 4 }) + "원";
}

function fmtInt(x) {
  if (!finite(x)) return "—";
  return Math.round(x).toLocaleString("ko-KR");
}

function badge(vtype) {
  const map = { CEX: ["CEX", "cex"], DEX: ["DEX", "dex"], DOMESTIC: ["국내", "dom"] };
  const [label, cls] = map[vtype] || [vtype || "?", "cex"];
  return `<span class="badge ${cls}">${esc(label)}</span>`;
}

function typeKo(vtype) {
  return { CEX: "CEX", DEX: "DEX", DOMESTIC: "국내" }[vtype] || vtype || "";
}

function productKo(p) {
  return p === "spot" ? "현물" : "선물";
}

function priceTypeKo(p) {
  return { mark: "마크", last: "최근체결", oracle: "오라클", spot: "현물" }[p] || p || "—";
}

function gapClass(x) {
  if (!finite(x)) return "muted";
  if (x >= 1) return "hot";
  if (x >= 0.3) return "warm";
  return "cool";
}

function signedClass(x) {
  if (!finite(x)) return "muted";
  if (x > 0.05) return "hot";
  if (x < -0.05) return "good";
  return "cool";
}

function basisClass(x) {
  if (!finite(x)) return "muted";
  if (x > 0.02) return "good";
  if (x < -0.02) return "hot";
  return "cool";
}

function num(html, cls) {
  return `<span class="num ${cls}">${html}</span>`;
}

function coinBtn(r) {
  const name = r.name_ko ? `<span class="kname">${esc(r.name_ko)}</span>` : "";
  const on = S.fav.has(r.coin) ? " on" : "";
  return `<span class="coinwrap"><button type="button" class="star${on}" data-fav="${esc(r.coin)}" aria-label="관심">${S.fav.has(r.coin) ? "★" : "☆"}</button><button type="button" class="coinbtn" data-coin="${esc(r.coin)}"><b>${esc(r.coin)}</b>${name}</button></span>`;
}

/* ---- exchange trade-page links (added 2026-12-14) ----
   tradeUrl(venue, raw_symbol, base, product) -> URL of that venue's trading page for that market, or "".
   Board rows only carry the venue name + coin, so their links start from a per-venue guess and are
   corrected with the exact raw_symbol from /api/coin (cached per coin). */
const VENUE_HOME = {
  Upbit: "https://upbit.com/exchange", Bithumb: "https://www.bithumb.com/", Coinone: "https://coinone.co.kr/",
  Korbit: "https://www.korbit.co.kr/", Gopax: "https://www.gopax.co.kr/", Binance: "https://www.binance.com/en/futures",
  OKX: "https://www.okx.com/trade-swap", Bybit: "https://www.bybit.com/", Bitget: "https://www.bitget.com/futures",
  Gate: "https://www.gate.com/futures", MEXC: "https://www.mexc.com/futures", KuCoin: "https://www.kucoin.com/futures",
  HTX: "https://www.htx.com/futures", BingX: "https://bingx.com/en/perpetual", Hyperliquid: "https://app.hyperliquid.xyz/trade",
  dYdX: "https://dydx.trade/", Aster: "https://www.asterdex.com/en/futures", Lighter: "https://app.lighter.xyz/trade",
  Paradex: "https://app.paradex.trade/", Aevo: "https://app.aevo.xyz/", Extended: "https://app.extended.exchange/trade",
  Backpack: "https://backpack.exchange/", Pacifica: "https://app.pacifica.fi/trade", edgeX: "https://pro.edgex.exchange/",
  Drift: "https://app.drift.trade/",
};
const DOMESTIC_SET = new Set(["Upbit", "Bithumb", "Coinone", "Korbit", "Gopax"]);

function guessRaw(venue, coin) {
  const c = String(coin || "").toUpperCase();
  if (!c) return "";
  switch (venue) {
    case "Upbit": return "KRW-" + c;
    case "Bithumb": return c + "_KRW";
    case "Coinone": return c + "-KRW";
    case "Korbit": return c.toLowerCase() + "_krw";
    case "Gopax": return c + "-KRW";
    case "Binance": case "Bybit": case "Bitget": case "Aster": return c + "USDT";
    case "OKX": return c + "-USDT-SWAP";
    case "Gate": case "MEXC": return c + "_USDT";
    case "BingX": case "HTX": return c + "-USDT";
    case "KuCoin": return (c === "BTC" ? "XBT" : c) + "USDTM";
    case "dYdX": case "Extended": return c + "-USD";
    case "Paradex": return c + "-USD-PERP";
    case "Aevo": return c + "-PERP";
    case "Backpack": return c + "_USDC_PERP";
    case "edgeX": return c + "USDC";
    case "Drift": return c + "-PERP";
    default: return c;
  }
}

function tradeUrl(venue, raw, base, product) {
  const r = String(raw || "").trim();
  if (!venue) return "";
  if (!r) return VENUE_HOME[venue] || "";
  const e = encodeURIComponent;
  switch (venue) {
    case "Upbit": return "https://upbit.com/exchange?code=CRIX.UPBIT." + e(r.toUpperCase());
    case "Bithumb": return "https://www.bithumb.com/react/trade/order/" + e(r.toUpperCase().split(/[_-]/).filter(x => x && x !== "KRW")[0] || r.toUpperCase()) + "-KRW";
    case "Coinone": return "https://coinone.co.kr/exchange/trade/" + e(r.split("-")[0].toLowerCase()) + "/krw";
    case "Korbit": return "https://www.korbit.co.kr/"; // per-market URL not confirmed from this box -> markets home
    case "Gopax": return "https://www.gopax.co.kr/"; // per-market URL not confirmed from this box -> markets home
    case "Binance": return "https://www.binance.com/en/futures/" + e(r.toUpperCase());
    case "OKX": return "https://www.okx.com/trade-swap/" + e(r.toLowerCase());
    case "Bybit": return "https://www.bybit.com/en/trade/usdt/" + e(r.toUpperCase().replace(/[^A-Z0-9]/g, ""));
    case "Bitget": return "https://www.bitget.com/futures/usdt/" + e(r.toUpperCase());
    case "Gate": return "https://www.gate.com/futures/USDT/" + e(r.toUpperCase());
    case "MEXC": return "https://www.mexc.com/futures/" + e(r.toUpperCase());
    case "KuCoin": return "https://www.kucoin.com/trade/futures/" + e(r.toUpperCase());
    case "HTX": return "https://www.htx.com/futures/linear_swap/exchange#contract_code=" + e(r.toUpperCase()) + "&contract_type=swap&type=cross";
    case "BingX": return "https://bingx.com/en/perpetual/" + e(r.toUpperCase());
    case "Hyperliquid": return "https://app.hyperliquid.xyz/trade/" + e(r);
    case "dYdX": return "https://dydx.trade/trade/" + e(r.toUpperCase());
    case "Aster": return "https://www.asterdex.com/en/trade/pro/futures/" + e(r.toUpperCase());
    case "Lighter": {
      // Lighter's web route rejects symbols starting with digits (1000PEPE -> redirects away); it uses the k-prefixed form.
      const m = /^1000([A-Z0-9]+)$/.exec(r);
      return "https://app.lighter.xyz/trade/" + e(m ? "k" + m[1] : r);
    }
    case "Paradex": return "https://app.paradex.trade/futures/" + e(r);
    case "Aevo": return "https://app.aevo.xyz/perpetual/" + e(r.replace(/-PERP$/i, "").toLowerCase());
    case "Extended": return "https://app.extended.exchange/trade"; // per-market URL not confirmed from this box -> markets home
    case "Backpack": return "https://backpack.exchange/trade/" + e(r);
    case "Pacifica": return "https://app.pacifica.fi/trade/" + e(r);
    case "edgeX": return "https://pro.edgex.exchange/en-US/perpetuals/" + e(r.toUpperCase());
    case "Drift": return "https://app.drift.trade/"; // per-market URL not confirmed from this box -> markets home
    default: return VENUE_HOME[venue] || "";
  }
}
window.tradeUrl = tradeUrl;

const SYM = new Map();      // coin -> [{venue, raw_symbol, base, product, price_n}]
const SYM_PENDING = new Set();

function symFor(coin, venue, price) {
  const list = SYM.get(coin);
  if (!list) return null;
  let best = null, bd = Infinity;
  for (const q of list) {
    if (q.venue !== venue || !q.raw_symbol) continue;
    const p = Number(q.price_n);
    const d = price && p ? Math.abs(p / price - 1) : 0;
    if (d < bd) { best = q; bd = d; }
  }
  return best;
}

function venueLink(venue, coin, opts) {
  if (!venue) return "";
  const o = opts || {};
  const q = o.raw ? { raw_symbol: o.raw, base: o.base, product: o.product } : symFor(coin, venue, o.price);
  const raw = q ? q.raw_symbol : guessRaw(venue, coin);
  const url = tradeUrl(venue, raw, q ? q.base : coin, q ? q.product : (DOMESTIC_SET.has(venue) ? "spot" : "perp"));
  if (!url) return esc(venue);
  const pend = !o.raw && !SYM.has(coin) ? ` data-sym-pending="1"` : "";
  const label = o.label != null ? o.label : esc(venue);
  return `<a class="vlink" href="${esc(url)}" target="_blank" rel="noopener noreferrer" data-venue="${esc(venue)}" data-vcoin="${esc(coin)}"` +
    (o.price ? ` data-vprice="${esc(o.price)}"` : "") + pend +
    ` title="${esc(venue)} 거래 화면 열기 (새 탭)">${label}<span class="vext" aria-hidden="true">↗</span></a>`;
}

function venueCellLinked(name, vtype, coin, price) {
  if (!name) return `<span class="muted">—</span>`;
  return `<span class="venue">${badge(vtype)}${venueLink(name, coin, { price })}</span>`;
}

// Only links near the viewport are resolved (the board can hold thousands of rows); others resolve on hover/focus/click.
let _vlObserver = null;
function resolveVenueLinks(root) {
  const pend = [...(root || document).querySelectorAll('a.vlink[data-sym-pending="1"]')];
  if (!pend.length) return;
  if (typeof IntersectionObserver !== "function") { resolveVenueLinkList(pend.slice(0, 60)); return; }
  if (!_vlObserver) {
    _vlObserver = new IntersectionObserver((entries) => {
      const vis = entries.filter((en) => en.isIntersecting).map((en) => en.target);
      vis.forEach((el) => _vlObserver.unobserve(el));
      resolveVenueLinkList(vis);
    }, { rootMargin: "300px 0px" });
  }
  pend.forEach((a) => _vlObserver.observe(a));
}

function resolveVenueLinkList(pend) {
  pend = pend.filter((a) => a.hasAttribute("data-sym-pending"));
  const coins = [...new Set(pend.map((a) => a.dataset.vcoin))];
  coins.forEach((coin) => {
    if (SYM.has(coin) || SYM_PENDING.has(coin)) return;
    SYM_PENDING.add(coin);
    fetch("/api/coin?symbol=" + encodeURIComponent(coin)).then((r) => r.json()).then((d) => {
      SYM.set(coin, (d && d.quotes) || []);
    }).catch(() => {}).finally(() => {
      SYM_PENDING.delete(coin);
      applyVenueLinks(coin);
    });
  });
}

function applyVenueLinks(coin) {
  document.querySelectorAll("a.vlink[data-sym-pending]").forEach((a) => {
    if (a.dataset.vcoin !== coin) return;
    a.removeAttribute("data-sym-pending");
    const q = symFor(coin, a.dataset.venue, Number(a.dataset.vprice) || 0);
    if (!q) return;
    const url = tradeUrl(a.dataset.venue, q.raw_symbol, q.base, q.product);
    if (url) a.href = url;
  });
}

function cacheDetailSymbols(payload) {
  if (payload && payload.coin && Array.isArray(payload.quotes)) SYM.set(payload.coin, payload.quotes);
}

function venueCell(name, vtype) {
  if (!name) return `<span class="muted">—</span>`;
  return `<span class="venue">${badge(vtype)}<span>${esc(name)}</span></span>`;
}

function mobile() {
  return window.matchMedia("(max-width: 860px)").matches;
}

function activeFilter() {
  if (S.tab === "price" && S.filter.price === "domestic") return "domestic";
  return S.filter[S.tab] || "all";
}

function sourceRows() {
  const d = S.data;
  if (!d) return [];
  if (S.tab === "price") {
    return {
      all: d.price_all,
      overseas: d.price_overseas,
      cexdex: d.price_cexdex,
      domestic: d.price_domestic,
    }[S.filter.price] || [];
  }
  if (S.tab === "funding") {
    return S.filter.funding === "cexdex" ? d.funding_cexdex : d.funding_all;
  }
  if (S.tab === "suspect") {
    return S.filter.suspect === "overseas" ? d.suspects_overseas : d.suspects_all;
  }
  return d.venues || [];
}

function matchQuery(row) {
  const q = S.q.trim().toLowerCase();
  if (!q) return true;
  const blob = [
    row.coin, row.name_ko, row.venue, row.low_venue, row.high_venue,
    row.short_venue, row.long_venue, row.kimchi_venue, row.error,
  ].filter(Boolean).join(" ").toLowerCase();
  return blob.includes(q);
}

function sortKey() {
  const id = S.tab === "price" && S.filter.price === "domestic" ? "domestic" : S.tab;
  return S.sort[id] || { key: null, dir: -1 };
}

function legVol(row) {
  if (finite(row.min_leg_vol)) return row.min_leg_vol;
  const a = row.low_leg_vol;
  const b = row.high_leg_vol;
  if (finite(a) && finite(b)) return Math.min(a, b);
  if (finite(a)) return a;
  if (finite(b)) return b;
  return null;
}

function passExtra(row) {
  if (S.tab === "status") {
    if (S.venues.size && !S.venues.has(row.venue)) return false;
    return true;
  }
  if (S.onlyFav && !S.fav.has(row.coin)) return false;
  if (S.onlyMove && S.tab === "price" && !moveOk(row)) return false;
  if (S.venues.size) {
    const legs = [row.low_venue, row.high_venue, row.short_venue, row.long_venue, row.kimchi_venue];
    if (!legs.some((v) => v && S.venues.has(v))) return false;
  }
  const domestic = S.tab === "price" && S.filter.price === "domestic";
  const gap = S.tab === "funding" ? row.spread_8h_pct : (domestic ? Math.abs(row.kimchi_pct) : row.gap_pct);
  const minGap = Number(S.minGap);
  if (S.minGap !== "" && Number.isFinite(minGap) && minGap > 0 && (!finite(gap) || gap < minGap)) return false;
  const minVol = Number(S.minVol);
  if (S.minVol !== "" && Number.isFinite(minVol) && minVol > 0) {
    const vol = legVol(row);
    if (!finite(vol) || vol < minVol) return false;
  }
  return true;
}

function sorted(rows) {
  const { key, dir } = sortKey();
  const fee = feePct();
  const list = rows.filter((row) => matchQuery(row) && passExtra(row)).map((row) => ({
    ...row,
    net_gap: finite(row.gap_pct) ? row.gap_pct - fee : null,
    net_fund: finite(row.spread_8h_pct) ? row.spread_8h_pct - fee : null,
    move_rank: moveRank(row),
  }));
  if (!key) return list;
  return list.slice().sort((a, b) => {
    const va = a[key];
    const vb = b[key];
    const na = va == null || va === "";
    const nb = vb == null || vb === "";
    if (na && nb) return 0;
    if (na) return 1;
    if (nb) return -1;
    if (typeof va === "number" && typeof vb === "number") return (va - vb) * dir;
    return String(va).localeCompare(String(vb), "ko") * dir;
  });
}

function th(label, key, extra) {
  const cur = sortKey();
  const on = cur.key === key ? " on" : "";
  const arrow = cur.key === key ? (cur.dir < 0 ? " ↓" : " ↑") : "";
  const cls = extra || "";
  return `<th class="${cls}"><button type="button" class="${on.trim()}" data-sort="${esc(key)}">${esc(label)}${arrow}</button></th>`;
}

function renderClock() {
  const d = S.data;
  const updated = $("updated");
  const fx = $("fx");
  if (!d || d.collecting || !d.updated_kst) {
    updated.textContent = "시세를 모으는 중";
    fx.textContent = "첫 수집은 보통 20초 안쪽입니다";
    return;
  }
  const left = d.next_epoch ? Math.max(0, Math.round((d.next_epoch - (Date.now() + S.skew)) / 1000)) : null;
  const next = left == null ? "" : ` · 다음 ${left}초`;
  const hhmmss = String(d.updated_kst).split(" ").pop();
  updated.textContent = `갱신 ${hhmmss} KST${next}`;
  updated.title = `마지막 갱신 ${d.updated_kst} KST`;
  const rate = d.fx && d.fx.krw_per_usdt;
  if (!rate) {
    fx.textContent = "환율을 아직 받지 못했습니다";
    return;
  }
  const unit = d.fx.kind === "USD" ? "USD" : "USDT";
  const stale = d.fx.stale ? " · 직전 환율" : "";
  const src = d.fx.source || "";
  const pair = d.fx.pair ? ` ${d.fx.pair}` : "";
  fx.innerHTML = `1 ${unit} = <b>${Math.round(rate).toLocaleString("ko-KR")}원</b><span class="fxsrc"> · ${esc(src)}${esc(pair)}</span>${esc(stale)}`;
  fx.title = `${src}${pair}`;
}

function renderStats() {
  const d = S.data;
  const box = $("stats");
  if (!d || !d.stats || d.collecting) {
    box.innerHTML = "";
    return;
  }
  const s = d.stats;
  const items = [
    ["수집 정상", `${s.venues_ok}/${s.venues_total}`, "green", "status"],
    ["가격 비교", fmtInt(s.price_coins), "", "price"],
    ["펀딩 비교", fmtInt(s.funding_coins), "", "funding"],
    ["충돌 의심", fmtInt(s.suspects), s.suspects ? "red" : "", "suspect"],
    ["최대 가격 갭", fmtPct(s.max_gap_pct), "gold", "price"],
    ["국내 비교", fmtInt(s.domestic_coins), "", "domestic"],
  ];
  box.innerHTML = items.map(([k, v, cls, tab]) => `
    <div class="stat"><button type="button" data-jump="${tab}">
      <span class="k">${esc(k)}</span><span class="v ${cls}">${esc(v)}</span>
    </button></div>`).join("");
}

function renderBanner() {
  const d = S.data;
  const el = $("banner");
  if (!d || d.collecting) {
    el.hidden = true;
    return;
  }
  const bad = (d.venues || []).filter((v) => !v.ok || v.stale);
  const bits = [];
  if (bad.length) {
    bits.push(`${bad.length}개 거래소가 이번 수집에서 비었거나 직전 시세입니다.`);
  }
  if (d.fx && d.fx.kind === "USD") {
    bits.push("지금은 은행 달러/원 환율이라 USDT 김프와 약간 다를 수 있습니다.");
  }
  if (!bits.length) {
    el.hidden = true;
    el.innerHTML = "";
    return;
  }
  el.hidden = false;
  el.innerHTML = `${esc(bits.join(" "))}<button type="button" data-jump="status">상태 보기</button>`;
}

function renderFilters() {
  const host = $("filters");
  const spec = FILTERS[S.tab] || [];
  const cur = S.filter[S.tab];
  const favOn = S.onlyFav ? " on" : "";
  const views = [
    ["both", "차트+표"],
    ["chart", "차트"],
    ["table", "표"],
  ].map(([id, label]) => `<button type="button" class="chip${S.view === id ? " on" : ""}" data-view="${id}">${label}</button>`).join("");
  const segs = spec.length ? `<div class="seg">${spec.map(([id, label]) =>
    `<button type="button" class="chip${id === cur ? " on" : ""}" data-filter="${id}">${esc(label)}</button>`
  ).join("")}</div>` : "";
  const moveChip = (S.tab === "price" || S.tab === "kimp") ? `<button type="button" class="chip movechip${S.onlyMove ? " on" : ""}" data-onlymove="1" title="싼 곳 출금과 비싼 곳 입금이 모두 열려 있는 코인만">⇄ 입출금 가능만</button>` : "";
  host.innerHTML = segs + (S.tab === "status" ? "" : `<button type="button" class="chip favchip${favOn}" data-onlyfav="1">${S.onlyFav ? "★" : "☆"} 관심</button>`) + moveChip + `<div class="seg views">${views}</div>`;
  syncSettingsCnt();
  const hint = (HINTS[S.tab] || {})[cur || "all"] || "";
  const rules = S.data
    ? ` 거래대금 ${fmtVol(S.data.min_vol_usd)} 미만은 순위에서 제외 · 펀딩은 8시간으로 환산 · 갭 ${fmtPct(S.data.suspect_gap_pct, 0)} 초과는 의심.`
    : "";
  const wnote = (S.tab === "price" || S.tab === "kimp")
    ? " 입출금은 싼 곳 출금 → 비싼 곳 입금 기준이고 약 3분마다 갱신합니다. Bybit·MEXC·BingX·고팍스는 공개 API로 확인할 수 없어 확인 불가, DEX는 해당 없음."
    : "";
  $("hint").textContent = hint + (S.tab === "status" ? "" : rules) + wnote;
  const tools = $("tools");
  if (!tools) return;
  const venueNames = ((S.data && S.data.venues) || []).map((v) => v.venue);
  const boxes = venueNames.map((name) => `<label class="vcheck"><input type="checkbox" data-venue="${esc(name)}" ${S.venues.has(name) ? "checked" : ""}/> ${esc(name)}</label>`).join("");
  tools.innerHTML = `
    <div class="fields">
      <label class="mini"><span>최소 갭 %</span><input id="min-gap" type="number" min="0" step="0.1" value="${esc(S.minGap)}" placeholder="0" /></label>
      <label class="mini"><span>최소 거래대금 $</span><input id="min-vol" type="number" min="0" step="100000" value="${esc(S.minVol)}" placeholder="0" /></label>
      <label class="mini"><span>편도 수수료 bp</span><input id="fee-bps" type="number" min="0" step="1" value="${esc(S.feeBps)}" /></label>
      <label class="mini"><span>알림 갭 %</span><input id="alert-gap" type="number" min="0" step="0.1" value="${esc(S.alertGap)}" placeholder="끔" /></label>
    </div>
    <div class="toolbtns">
      <details class="venuesel"><summary class="chip">거래소 ${S.venues.size ? S.venues.size + "곳" : "전체"}</summary><div class="vlist">${boxes}<button type="button" class="chip" id="venues-clear">전체 보기</button></div></details>
      <button type="button" class="chip${S.notify ? " on" : ""}" id="notify">브라우저 알림</button>
      <button type="button" class="chip" id="csv">CSV 내보내기</button>
    </div>`;
}

function syncSettingsCnt() {
  const cnt = $("settings-cnt");
  if (!cnt) return;
  const n = [S.minGap, S.minVol, S.alertGap].filter((v) => v !== "" && Number(v) > 0).length + (S.venues.size ? 1 : 0) + (S.notify ? 1 : 0);
  cnt.hidden = !n;
  cnt.textContent = n ? String(n) : "";
}

function setTab(tab, filter) {
  S.tab = tab;
  if (filter && S.filter[tab] != null) S.filter[tab] = filter;
  document.querySelectorAll(".tab").forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === tab);
  });
  renderFilters();
  renderBoard();
  syncFades();
}

function headersFor() {
  if (S.tab === "kimp") {
    return [
      ["이름", "coin"], ["현재가", "price_krw"], ["김프", "kimchi_pct"], ["전일대비", "change_pct"],
      ["고가대비", "high_vs_pct"], ["저가대비", "low_vs_pct"], ["등급", "grade"], ["거래액", "vol24h_usd"],
    ];
  }
  if (S.tab === "status") {
    return [
      ["거래소", "venue", "left"],
      ["구분", "vtype", ""],
      ["상품", "product", ""],
      ["상태", "ok", "left"],
      ["종목", "rows", ""],
      ["소요", "secs", ""],
      ["메시지", "error", "left"],
    ];
  }
  if (S.tab === "funding") {
    return [
      ["코인", "coin", "left"],
      ["숏 · 펀딩 높음", "short_venue", "left"],
      ["8시간", "short_f8_pct", ""],
      ["롱 · 펀딩 낮음", "long_venue", "left"],
      ["8시간", "long_f8_pct", ""],
      ["갭/8시간", "spread_8h_pct", ""],
      ["직전 대비", "fund_delta", ""],
      ["수수료 후", "net_fund", ""],
      ["단순 연환산", "spread_apr_pct", ""],
      ["진입 가격차", "entry_basis_pct", ""],
    ];
  }
  if (S.tab === "price" && S.filter.price === "domestic") {
    return [
      ["코인", "coin", "left"],
      ["국내 거래소", "kimchi_venue", "left"],
      ["국내 USD", "kimchi_price", ""],
      ["국내 원화", "kimchi_price_krw", ""],
      ["해외 중간값", "overseas_ref", ""],
      ["김치 프리미엄", "kimchi_pct", ""],
      ["국내 입출금", "move_rank", "left"],
      ["직전 대비", "kimchi_delta", ""],
      ["국내", "n_domestic", ""],
      ["해외", "n_overseas", ""],
    ];
  }
  return [
    ["코인", "coin", "left"],
    ["싼 곳", "low_venue", "left"],
    ["가격", "low_price", ""],
    ["비싼 곳", "high_venue", "left"],
    ["가격", "high_price", ""],
      ["갭", "gap_pct", ""],
      ["출금 → 입금", "move_rank", "left"],
      ["직전 대비", "gap_delta", ""],
      ["수수료 후", "net_gap", ""],
      ["CEX↔DEX", "cexdex_gap_pct", ""],
      ["김치", "kimchi_pct", ""],
    ];
}

function rowHtml(r) {
  if (S.tab === "status") {
    const state = !r.ok ? "실패" : r.stale ? "직전 시세" : "정상";
    const dot = !r.ok ? "bad" : r.stale ? "stale" : "ok";
    return `<tr>
      <td class="left">${esc(r.venue)}</td>
      <td>${badge(r.vtype)}</td>
      <td>${esc(productKo(r.product))}</td>
      <td class="left"><span class="status-dot ${dot}"></span>${state}</td>
      <td class="num">${fmtInt(r.rows)}</td>
      <td class="num">${finite(r.secs) ? r.secs.toFixed(1) + "초" : "—"}</td>
      <td class="left muted" title="${esc(r.error || "")}">${esc(r.error || (r.stale && r.age_sec ? `${Math.round(r.age_sec)}초 전 시세` : ""))}</td>
    </tr>`;
  }
  const sel = S.selected === r.coin ? " sel" : "";
  if (S.tab === "funding") {
    return `<tr class="click${sel}" data-coin="${esc(r.coin)}">
      <td class="left">${coinBtn(r)}</td>
      <td class="left">${venueCellLinked(r.short_venue, r.short_type, r.coin)}</td>
      <td>${num(fmtSigned(r.short_f8_pct, 4), signedClass(r.short_f8_pct))}</td>
      <td class="left">${venueCellLinked(r.long_venue, r.long_type, r.coin)}</td>
      <td>${num(fmtSigned(r.long_f8_pct, 4), signedClass(r.long_f8_pct))}</td>
      <td>${num(fmtPct(r.spread_8h_pct, 4), gapClass(r.spread_8h_pct))}</td>
      <td>${num(fmtSigned(r.fund_delta, 3), signedClass(r.fund_delta))}</td>
      <td>${num(fmtSigned(r.net_fund, 3), signedClass(r.net_fund))}</td>
      <td class="num">${fmtPct(r.spread_apr_pct, 0)}</td>
      <td title="양수면 숏 쪽이 더 비싸서 진입에 유리">${num(fmtSigned(r.entry_basis_pct), basisClass(r.entry_basis_pct))}</td>
    </tr>`;
  }
  if (S.tab === "price" && S.filter.price === "domestic") {
    return `<tr class="click${sel}" data-coin="${esc(r.coin)}">
      <td class="left">${coinBtn(r)}</td>
      <td class="left">${venueCellLinked(r.kimchi_venue, "DOMESTIC", r.coin, r.kimchi_price)}</td>
      <td class="num">${fmtPx(r.kimchi_price)}</td>
      <td class="num">${fmtKrw(r.kimchi_price_krw)}</td>
      <td class="num">${fmtPx(r.overseas_ref)}</td>
      <td>${num(fmtSigned(r.kimchi_pct), signedClass(r.kimchi_pct))}</td>
      <td class="left">${walletCell(r.wallet_dom)}</td>
      <td>${num(fmtSigned(r.kimchi_delta, 3), signedClass(r.kimchi_delta))}</td>
      <td class="num">${fmtInt(r.n_domestic)}</td>
      <td class="num">${fmtInt(r.n_overseas)}</td>
    </tr>`;
  }
  return `<tr class="click${sel}" data-coin="${esc(r.coin)}">
    <td class="left">${coinBtn(r)}</td>
    <td class="left">${venueCellLinked(r.low_venue, r.low_type, r.coin, r.low_price)}</td>
    <td class="num">${fmtPx(r.low_price)}</td>
    <td class="left">${venueCellLinked(r.high_venue, r.high_type, r.coin, r.high_price)}</td>
    <td class="num">${fmtPx(r.high_price)}</td>
    <td>${num(fmtPct(r.gap_pct), gapClass(r.gap_pct))}</td>
    <td class="left">${walletCell(r.wallet)}</td>
    <td>${num(fmtSigned(r.gap_delta, 3), signedClass(r.gap_delta))}</td>
    <td>${num(fmtSigned(r.net_gap, 3), signedClass(r.net_gap))}</td>
    <td>${num(fmtPct(r.cexdex_gap_pct), gapClass(r.cexdex_gap_pct))}</td>
    <td>${num(fmtSigned(r.kimchi_pct), signedClass(r.kimchi_pct))}</td>
  </tr>`;
}

function cardHtml(r) {
  if (S.tab === "status") {
    const state = !r.ok ? "실패" : r.stale ? "직전 시세" : "정상";
    const err = r.error ? `<div class="meta">${esc(r.error)}</div>` : "";
    return `<div class="card">
      <div class="cardhead"><span><b>${esc(r.venue)}</b> ${badge(r.vtype)}</span><span>${state}</span></div>
      <div class="meta"><span>${esc(productKo(r.product))}</span><span>${fmtInt(r.rows)}종목</span><span>${finite(r.secs) ? r.secs.toFixed(1) + "초" : ""}</span></div>
      ${err}
    </div>`;
  }
  const sel = S.selected === r.coin ? " sel" : "";
  const name = r.name_ko ? `<span class="sub">${esc(r.name_ko)}</span>` : "";
  if (S.tab === "funding") {
    return `<div role="button" tabindex="0" class="card${sel}" data-coin="${esc(r.coin)}">
      <div class="cardhead"><span><b>${esc(r.coin)}</b>${name}</span>${num(fmtPct(r.spread_8h_pct, 4), gapClass(r.spread_8h_pct))}</div>
      <div class="legs">
        <div class="leg"><div class="who">숏 ${venueLink(r.short_venue, r.coin)} · ${esc(typeKo(r.short_type))}</div><div class="px">${fmtSigned(r.short_f8_pct, 4)}</div></div>
        <div class="leg"><div class="who">롱 ${venueLink(r.long_venue, r.coin)} · ${esc(typeKo(r.long_type))}</div><div class="px">${fmtSigned(r.long_f8_pct, 4)}</div></div>
      </div>
      <div class="meta"><span>연환산 ${fmtPct(r.spread_apr_pct, 0)}</span><span>진입 ${fmtSigned(r.entry_basis_pct)}</span></div>
    </div>`;
  }
  if (S.tab === "price" && S.filter.price === "domestic") {
    return `<div role="button" tabindex="0" class="card${sel}" data-coin="${esc(r.coin)}">
      <div class="cardhead"><span><b>${esc(r.coin)}</b>${name}</span>${num(fmtSigned(r.kimchi_pct), signedClass(r.kimchi_pct))}</div>
      <div class="legs">
        <div class="leg"><div class="who">국내 ${venueLink(r.kimchi_venue, r.coin, { price: r.kimchi_price })}</div><div class="px">${fmtPx(r.kimchi_price)} · ${fmtKrw(r.kimchi_price_krw)}</div></div>
        <div class="leg"><div class="who">해외 중간값</div><div class="px">${fmtPx(r.overseas_ref)}</div></div>
      </div>
      <div class="wline">${walletCell(r.wallet_dom)}</div>
    </div>`;
  }
  return `<div role="button" tabindex="0" class="card${sel}" data-coin="${esc(r.coin)}">
    <div class="cardhead"><span><b>${esc(r.coin)}</b>${name}</span>${num(fmtPct(r.gap_pct), gapClass(r.gap_pct))}</div>
    <div class="legs">
      <div class="leg"><div class="who">싼 곳 ${venueLink(r.low_venue, r.coin, { price: r.low_price })} · ${esc(typeKo(r.low_type))}</div><div class="px">${fmtPx(r.low_price)}</div></div>
      <div class="leg"><div class="who">비싼 곳 ${venueLink(r.high_venue, r.coin, { price: r.high_price })} · ${esc(typeKo(r.high_type))}</div><div class="px">${fmtPx(r.high_price)}</div></div>
    </div>
    <div class="wline">${walletCell(r.wallet)}</div>
    <div class="meta"><span>CEX↔DEX ${fmtPct(r.cexdex_gap_pct)}</span><span>김치 ${fmtSigned(r.kimchi_pct)}</span></div>
  </div>`;
}

function renderTicker() {
  const el = $("ticker");
  if (!el) return;
  const items = (S.data && S.data.indicators) || [];
  if (!items.length) {
    el.innerHTML = "";
    return;
  }
  el.innerHTML = items.filter((it) => finite(it.price)).map((it) => {
    const cls = it.change_pct > 0 ? "up" : it.change_pct < 0 ? "down" : "";
    const px = it.unit === "원"
      ? Math.round(it.price).toLocaleString("ko-KR")
      : (it.price >= 1000 ? it.price.toLocaleString("ko-KR", { maximumFractionDigits: 2 }) : fmtPx(it.price));
    return `<div class="tick"><span class="tl">${esc(it.label)}</span><span class="tp">${esc(px)}</span><span class="tc ${cls}">${fmtSigned(it.change_pct, 2)}</span></div>`;
  }).join("");
}

function kimpSorted() {
  let rows = ((S.kimp && S.kimp.rows) || []).slice();
  const q = S.q.trim().toLowerCase();
  if (q) rows = rows.filter((r) => `${r.coin} ${r.name_ko}`.toLowerCase().includes(q));
  if (S.onlyFav) rows = rows.filter((r) => S.fav.has(r.coin));
  if (S.onlyMove) rows = rows.filter(moveOk);
  rows = rows.map((r) => ({ ...r, move_rank: moveRank(r) }));
  const minGap = Number(S.minGap);
  if (S.minGap !== "" && Number.isFinite(minGap) && minGap > 0) {
    rows = rows.filter((r) => finite(r.kimchi_pct) && Math.abs(r.kimchi_pct) >= minGap);
  }
  const { key, dir } = S.sort.kimp;
  if (key) {
    rows.sort((a, b) => {
      const va = a[key];
      const vb = b[key];
      if (typeof va === "number" && typeof vb === "number") return (va - vb) * dir;
      return String(va || "").localeCompare(String(vb || ""), "ko") * dir;
    });
  }
  return rows;
}

function renderKimp(board) {
  const doms = ["Upbit", "Bithumb", "Coinone"];
  const ovss = ["Binance", "Bybit", "OKX", "HTX", "Gate", "Bitget", "MEXC"];
  const sel = (id, cur, list) => `<select id="${id}">${list.map((v) => `<option ${v === cur ? "selected" : ""}>${esc(v)}</option>`).join("")}</select>`;
  const data = S.kimp;
  const rows = data && data.ok ? kimpSorted() : [];
  const line = window.GapCharts && data ? GapCharts.pairLine(data.btc_history || []) : "";
  const ratios = ((S.data && S.data.long_short) || []).map((r) => {
    const lp = finite(r.long_pct) ? Math.max(0, Math.min(100, r.long_pct)) : 50;
    return `<div class="ratio">
      <div class="ratiohead"><b>${esc(r.symbol)}</b><span class="muted">비율 <span class="num">${finite(r.ratio) ? r.ratio.toFixed(2) : "—"}</span></span></div>
      <div class="ratiobar"><span class="rl" style="width:${lp}%"></span><span class="rs"></span></div>
      <div class="ratiolbl"><span class="up">롱 <span class="num">${fmtPct(r.long_pct, 1)}</span></span><span class="down">숏 <span class="num">${fmtPct(r.short_pct, 1)}</span></span></div>
    </div>`;
  }).join("");
  const head = [
    ["이름", "coin"], ["현재가", "price_krw"], ["김프", "kimchi_pct"], ["출금 → 입금", "move_rank"], ["전일대비", "change_pct"],
    ["고가대비", "high_vs_pct"], ["저가대비", "low_vs_pct"], ["등급", "grade"], ["거래액", "vol24h_usd"],
  ];
  const ths = head.map(([label, key]) => {
    const on = S.sort.kimp.key === key ? " on" : "";
    const arrow = S.sort.kimp.key === key ? (S.sort.kimp.dir < 0 ? " ↓" : " ↑") : "";
    return `<th class="${key === "coin" || key === "move_rank" ? "left" : ""}"><button type="button" class="${on.trim()}" data-sort="${key}">${label}${arrow}</button></th>`;
  }).join("");
  const body = rows.map((r) => `<tr class="click" data-coin="${esc(r.coin)}">
      <td class="left"><span class="coinwrap"><button type="button" class="star${S.fav.has(r.coin) ? " on" : ""}" data-fav="${esc(r.coin)}">${S.fav.has(r.coin) ? "★" : "☆"}</button><button type="button" class="coinbtn" data-coin="${esc(r.coin)}"><b>${esc(r.coin)}</b>${r.name_ko ? `<span class="kname">${esc(r.name_ko)}</span>` : ""}</button></span></td>
      <td class="num">${fmtKrw(r.price_krw)}<div class="kname">해외 ${fmtKrw(r.overseas_krw)}</div><div class="kname kvlinks">${venueLink(S.kimpDom, r.coin, { price: r.price_usd })} · ${venueLink(S.kimpOvs, r.coin, { price: r.overseas_usd })}</div></td>
      <td>${num(fmtSigned(r.kimchi_pct), signedClass(r.kimchi_pct))}</td>
      <td class="left">${walletCell(r.wallet)}</td>
      <td>${num(fmtSigned(r.change_pct), signedClass(r.change_pct))}</td>
      <td>${num(fmtSigned(r.high_vs_pct), signedClass(r.high_vs_pct))}</td>
      <td>${num(fmtSigned(r.low_vs_pct), signedClass(r.low_vs_pct))}</td>
      <td><span class="grade g${esc(r.grade)}">${esc(r.grade)}</span></td>
      <td class="num">${fmtVol(r.vol24h_usd)}</td>
    </tr>`).join("");
  const cards = rows.map((r) => `<div role="button" tabindex="0" class="card" data-coin="${esc(r.coin)}">
      <div class="cardhead"><span><b>${esc(r.coin)}</b> <span class="sub">${esc(r.name_ko || "")}</span></span>${num(fmtSigned(r.kimchi_pct), signedClass(r.kimchi_pct))}</div>
      <div class="meta kvlinks"><span>${venueLink(S.kimpDom, r.coin, { price: r.price_usd })}</span><span>${venueLink(S.kimpOvs, r.coin, { price: r.overseas_usd })}</span></div>
      <div class="meta"><span>${fmtKrw(r.price_krw)}</span><span>전일 ${fmtSigned(r.change_pct)}</span><span class="grade g${esc(r.grade)}">${esc(r.grade)}</span><span>${fmtVol(r.vol24h_usd)}</span></div>
      <div class="wline">${walletCell(r.wallet)}</div>
    </div>`).join("");
  const empty = !data ? "기준 거래소 시세를 모으는 중입니다." : (rows.length ? "" : "이 페어에 겹치는 코인이 없습니다.");
  board.innerHTML = `<div class="kimpbar">
      <label class="pairsel"><span>국내</span>${sel("kimp-dom", S.kimpDom, doms)}</label>
      <span class="pairarrow" aria-hidden="true">↔</span>
      <label class="pairsel"><span>해외</span>${sel("kimp-ovs", S.kimpOvs, ovss)}</label>
      <span class="paircount"><span class="num">${rows.length.toLocaleString("ko-KR")}</span>개 코인</span>
    </div>
    <div class="charts kimpcharts${ratios ? " two" : ""}">${line}${ratios ? `<section class="chartcard"><div class="charthead"><h3>선물 계정 롱·숏</h3><span class="muted">Binance 공개</span></div><p class="chartnote">바이낸스 계정의 롱·숏 비율입니다. BTC와 ETH만, 5분 주기입니다.</p><div class="ratios">${ratios}</div></section>` : ""}</div>
    ${empty ? `<div class="empty">${esc(empty)}</div>` : `<table class="desk"><thead><tr>${ths}</tr></thead><tbody>${body}</tbody></table><div class="cards">${cards}</div>`}
    <p class="chartnote kimpfoot">전일대비는 업비트·빗썸·코빗의 전일 종가 대비이고, 코인원은 당일 시가 대비입니다. 고가대비·저가대비는 당일 고가·저가 대비입니다. 등급은 국내 거래액으로만 나눕니다.</p>`;
}

function renderBoard() {
  const board = $("board");
  const top = board.scrollTop;
  const d = S.data;
  if (S.tab === "kimp") {
    renderKimp(board);
    board.scrollTop = top;
    resolveVenueLinks(board);
    document.querySelectorAll(".tab").forEach((b) => {
      const label = { kimp: "김프", price: "가격 갭", funding: "펀딩 갭", suspect: "티커 충돌 의심", status: "수집 상태" }[b.dataset.tab];
      const n = b.dataset.tab === "kimp" ? ((S.kimp && S.kimp.rows) || []).length : ({
        price: (d && d.price_all || []).length,
        funding: (d && d.funding_all || []).length,
        suspect: (d && d.suspects_all || []).length,
        status: (d && d.venues || []).length,
      }[b.dataset.tab]);
      if (label) b.innerHTML = `${label}<span class="n">${fmtInt(n || 0)}</span>`;
    });
    return;
  }
  if (!d || d.collecting || !d.ok) {
    board.innerHTML = `<div class="empty"><strong>거래소 시세를 모으는 중입니다</strong>첫 수집은 보통 20초 안쪽입니다. 이 화면은 자동으로 바뀝니다.</div>`;
    return;
  }
  const rows = sorted(sourceRows());
  if (!rows.length) {
    const why = S.q ? "검색과 겹치는 코인이 없습니다." : "이 조건에 해당하는 코인이 없습니다.";
    board.innerHTML = `<div class="empty"><strong>표시할 행이 없습니다</strong>${esc(why)}</div>`;
    return;
  }
  const heads = headersFor().map(([label, key, cls]) => th(label, key, cls)).join("");
  const body = rows.map(rowHtml).join("");
  const cards = `<div class="cards">${rows.map(cardHtml).join("")}</div>`;
  let extra = "";
  if (S.tab === "suspect" && S.filter.suspect === "all" && (d.unit_flags || []).length) {
    const flags = d.unit_flags.filter((r) => matchQuery(r));
    if (flags.length) {
      extra = `<div class="hint" style="padding:10px 12px 0">가격이 다른 거래소와 크게 어긋나 순위에서 뺀 시세 ${flags.length}개</div>
        <table class="desk"><thead><tr>
          <th class="left">코인</th><th class="left">거래소</th><th class="left">심볼</th><th>가격</th><th>표시</th><th>거래대금</th>
        </tr></thead><tbody>
        ${flags.map((r) => `<tr class="click" data-coin="${esc(r.coin)}">
          <td class="left">${coinBtn(r)}</td>
          <td class="left">${venueCellLinked(r.venue, r.vtype, r.coin, r.price_n)}</td>
          <td class="left muted">${esc(r.raw_symbol)}</td>
          <td class="num">${fmtPx(r.price_n)}</td>
          <td class="muted">${esc(r.flag)}</td>
          <td class="num">${fmtVol(r.vol24h_usd)}</td>
        </tr>`).join("")}
        </tbody></table>
        <div class="only-mobile">${flags.map((r) => `<div role="button" tabindex="0" class="card" data-coin="${esc(r.coin)}">
          <div class="cardhead"><span><b>${esc(r.coin)}</b> ${venueLink(r.venue, r.coin)}</span><span>${esc(r.flag)}</span></div>
          <div class="meta"><span>${fmtPx(r.price_n)}</span><span>${fmtVol(r.vol24h_usd)}</span></div>
        </div>`).join("")}</div>`;
    }
  }
  if (S.tab === "status" && d.wallet_meta) {
    const wm = Object.entries(d.wallet_meta);
    const stKo = (m) => m.state === "ok" ? "정상" : m.state === "unsupported" ? "확인 불가" : m.state === "loading" ? "수집 중" : "실패";
    const dot = (m) => m.state === "ok" ? (m.reason ? "stale" : "ok") : "bad";
    extra = `<div class="hint" style="padding:10px 12px 0">입출금 상태 출처 (약 3분 주기, 공개 API만 사용)</div>
      <table class="desk"><thead><tr><th class="left">거래소</th><th class="left">상태</th><th>코인 수</th><th>갱신</th><th class="left">출처 · 메시지</th></tr></thead><tbody>
      ${wm.map(([v, m]) => `<tr><td class="left">${esc(v)}</td><td class="left"><span class="status-dot ${dot(m)}"></span>${stKo(m)}</td><td class="num">${fmtInt(m.coins)}</td><td class="num">${esc(m.updated_kst || "—")}</td><td class="left muted">${esc(m.reason || m.source || "")}</td></tr>`).join("")}
      <tr><td class="left">DEX 전체</td><td class="left"><span class="status-dot stale"></span>해당 없음</td><td class="num">—</td><td class="num">—</td><td class="left muted">온체인 브리지 입출금이라 거래소 지갑 상태가 없습니다</td></tr>
      </tbody></table>
      <div class="only-mobile">${wm.map(([v, m]) => `<div class="card"><div class="cardhead"><span><b>${esc(v)}</b> 입출금</span><span>${stKo(m)}</span></div><div class="meta"><span>${fmtInt(m.coins)}개</span><span>${esc(m.updated_kst || "")}</span><span>${esc(m.reason || "")}</span></div></div>`).join("")}</div>`;
  }
  const metric = S.tab === "funding" ? "spread_8h_pct" : (S.tab === "price" && S.filter.price === "domestic" ? "kimchi_pct" : "gap_pct");
  const chartRows = rows.slice().sort((a, b) => (Math.abs(b[metric] || 0) - Math.abs(a[metric] || 0)));
  let charts = "";
  try {
    if (window.GapCharts && S.view !== "table") {
      charts = GapCharts.main(chartRows, {
        tab: S.tab,
        filter: S.filter,
        feePct: feePct(),
        heat: d.heat,
      });
    }
  } catch (err) {
    charts = `<p class="chartnote">차트를 그리지 못했습니다. ${esc(err.message)}</p>`;
  }
  board.classList.toggle("mode-chart", S.view === "chart");
  board.classList.toggle("mode-table", S.view === "table");
  board.innerHTML = `${charts}<table class="desk"><thead><tr>${heads}</tr></thead><tbody>${body}</tbody></table>${cards}${extra}`;
  board.scrollTop = top;
  resolveVenueLinks(board);
  const tabs = {
    kimp: ((S.kimp && S.kimp.rows) || []).length,
    price: (d.price_all || []).length,
    funding: (d.funding_all || []).length,
    suspect: (d.suspects_all || []).length,
    status: (d.venues || []).length,
  };
  document.querySelectorAll(".tab").forEach((b) => {
    const n = tabs[b.dataset.tab];
    const label = { kimp: "김프", price: "가격 갭", funding: "펀딩 갭", suspect: "티커 충돌 의심", status: "수집 상태" }[b.dataset.tab];
    b.innerHTML = `${label}<span class="n">${fmtInt(n)}</span>`;
  });
}

function quoteNote(q, minVol) {
  const bits = [];
  if (q.product === "spot" || q.vtype === "DOMESTIC") bits.push("현물");
  if (q.stale) bits.push("직전 시세");
  if (q.flag) bits.push(q.flag);
  if (!q.liquid && !q.flag) bits.push(`거래대금 ${fmtVol(minVol)} 미만`);
  if (q.mult && q.mult !== 1) bits.push(`×${fmtInt(q.mult)} 환산`);
  return bits;
}

function pairMoveKo(p) {
  if (p.kind !== "transfer") return "";
  return p.move === "ok" ? "입출금 가능" : p.move === "blocked" ? "입출금 막힘" : "입출금 확인 불가";
}

function pairTable(payload) {
  const pairs = (payload.pairs || []).slice(0, 10);
  if (!pairs.length) return "";
  return `<p class="sub" style="padding:10px 12px 6px;margin:0">거래소 조합별 갭 · 넓은 순 ${pairs.length}개 · 전송형은 코인을 옮겨야 하고, 트래블룰은 확인하지 않았습니다</p>
    <table>
      <thead><tr><th class="left">매수</th><th class="left">매도·숏</th><th>갭<div class="kname">수수료 뺀 값</div></th><th class="left">방식</th></tr></thead>
      <tbody>${pairs.map((p) => `<tr>
        <td class="left">${badge(p.low_type)}${venueLink(p.low_venue, payload.coin, { price: p.low_price })}</td>
        <td class="left">${badge(p.high_type)}${venueLink(p.high_venue, payload.coin, { price: p.high_price })}</td>
        <td class="num">${fmtPct(p.gap_pct, 2)}<div class="kname">${fmtPct(p.gap_pct - feePct(), 2)}</div></td>
        <td class="left">${p.kind === "transfer" ? "전송형" : "헤지형"}${pairMoveKo(p) ? `<div class="kname">${pairMoveKo(p)}</div>` : ""}</td>
      </tr>`).join("")}</tbody>
    </table>`;
}

function renderDetail(payload) {
  const el = $("detail");
  const layout = $("layout");
  if (!payload) {
    el.hidden = true;
    layout.classList.remove("open");
    return;
  }
  el.hidden = false;
  layout.classList.add("open");
  const quotes = payload.quotes || [];
  const minVol = payload.min_vol_usd || 200000;
  const liquid = quotes.filter((q) => q.liquid);
  const lo = liquid.reduce((a, b) => (a && a.price_n <= b.price_n ? a : b), null);
  const hi = liquid.reduce((a, b) => (a && a.price_n >= b.price_n ? a : b), null);
  const rows = quotes.map((q) => {
    const dim = q.liquid ? "" : " dim";
    const edge = q.liquid && lo && q.venue === lo.venue && q.price_n === lo.price_n ? "최저" :
      q.liquid && hi && q.venue === hi.venue && q.price_n === hi.price_n ? "최고" : "";
    const notes = quoteNote(q, minVol);
    if (edge) notes.unshift(edge);
    const krw = finite(q.price_krw) ? `<div class="kname">${fmtKrw(q.price_krw)}</div>` : "";
    const interval = finite(q.interval_h) ? `${q.interval_h}시간` : "";
    const tags = notes.map((n) => `<span class="tag${n === "최저" || n === "최고" ? " warn" : ""}">${esc(n)}</span>`).join("");
    return `<tr class="${dim.trim()}">
      <td class="left" title="${esc(q.raw_symbol)}">${badge(q.vtype)}${venueLink(q.venue, payload.coin, { raw: q.raw_symbol, base: q.base, product: q.product })}<div class="kname">${esc(q.raw_symbol)}</div><div class="dwm">${detailWallet((payload.wallet || {})[q.venue])}</div></td>
      <td class="num">${fmtPx(q.price_n)}${krw}</td>
      <td>${esc(priceTypeKo(q.price_type))}</td>
      <td class="num">${fmtSigned(q.f8_pct, 4)}${interval ? `<div class="kname">${esc(interval)}</div>` : ""}${fmtWhen(q.next_funding_ms) ? `<div class="kname">${esc(fmtWhen(q.next_funding_ms))}</div>` : ""}</td>
      <td class="num">${fmtVol(q.vol24h_usd)}</td>
      <td class="left dwcol">${detailWallet((payload.wallet || {})[q.venue])}</td>
      <td class="left">${tags}</td>
    </tr>`;
  }).join("");
  const name = payload.name_ko ? ` ${payload.name_ko}` : "";
  const charts = window.GapCharts ? GapCharts.detail(payload, feePct()) : "";
  el.innerHTML = `
    <header>
      <div>
        <h2>${esc(payload.coin)}${esc(name)}</h2>
        <p class="sub">전 거래소 시세 · ${quotes.length}곳 · 흐린 행은 순위 제외 · ${esc(payload.updated_kst || "")} KST</p>
        <p class="sub feenote">편도 수수료 ${esc(S.feeBps)}bp × 2 = ${fmtPct(feePct(), 2)}. 가격 갭에서 이 값을 빼면 진입 한 번의 추정 순이익이고, 청산까지 하면 같은 금액을 한 번 더 뺍니다. 슬리피지는 넣지 않았습니다.</p>
      </div>
      <button type="button" class="x" id="close-detail">닫기</button>
    </header>
    ${charts}
    ${pairTable(payload)}
    <table>
      <thead><tr>
        <th class="left">거래소</th><th>가격 USD</th><th>종류</th>
        <th>펀딩 8시간</th><th>24시간</th><th class="left dwcol">입출금</th><th class="left">비고</th>
      </tr></thead>
      <tbody>${rows}</tbody>
    </table>`;
  cacheDetailSymbols(payload);
  resolveVenueLinks(el);
  $("close-detail").onclick = closeDetail;
}

function closeDetail() {
  S.selected = null;
  if (location.hash) history.replaceState(null, "", location.pathname);
  renderDetail(null);
  renderBoard();
}

async function openCoin(coin, opts) {
  const silent = opts && opts.silent;
  S.selected = coin;
  const token = ++S.detailToken;
  if (!silent) {
    const el = $("detail");
    el.hidden = false;
    $("layout").classList.add("open");
    el.innerHTML = `<header><div><h2>${esc(coin)}</h2><p class="sub">시세를 불러오는 중</p></div></header>`;
  }
  try {
    const res = await fetch("/api/coin?symbol=" + encodeURIComponent(coin));
    if (token !== S.detailToken) return;
    if (!res.ok) {
      $("detail").innerHTML = `<header><div><h2>${esc(coin)}</h2><p class="sub">이 코인의 시세가 없습니다</p></div><button type="button" class="x" id="close-detail">닫기</button></header>`;
      $("close-detail").onclick = closeDetail;
      return;
    }
    const payload = await res.json();
    if (token !== S.detailToken) return;
    renderDetail(payload);
    renderBoard();
  } catch (e) {
    if (token !== S.detailToken) return;
    $("detail").innerHTML = `<header><div><h2>${esc(coin)}</h2><p class="sub">시세를 불러오지 못했습니다</p></div></header>`;
  }
}

const FADE_IDS = ["ticker", "stats", "tabs", "filters"];
function syncFade(el) {
  if (!el) return;
  const over = el.scrollWidth > el.clientWidth + 1;
  const atEnd = el.scrollLeft + el.clientWidth >= el.scrollWidth - 2;
  el.classList.toggle("fade-r", over && !atEnd);
}
function syncFades() {
  FADE_IDS.forEach((id) => syncFade($(id)));
}

function renderAll() {
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === S.tab));
  renderClock();
  renderTicker();
  renderStats();
  renderBanner();
  renderFilters();
  renderBoard();
  renderAlerts();
  syncFades();
}

async function poll() {
  try {
    const headers = {};
    if (S.etag) headers["If-None-Match"] = S.etag;
    const res = await fetch("/api/snapshot", { headers, cache: "no-store" });
    if (res.status === 304) return;
    if (!res.ok) return;
    S.etag = res.headers.get("ETag") || "";
    const data = await res.json();
    if (data.server_epoch) S.skew = data.server_epoch - Date.now();
    const changed = !S.data || S.data.updated_epoch !== data.updated_epoch || S.data.collecting !== data.collecting;
    S.data = data;
    if (changed) {
      autoKimpPair(data);
      renderAll();
      loadKimp();
      if (S.selected && data.ok) openCoin(S.selected, { silent: true });
    } else {
      renderClock();
    }
  } catch (e) {
    $("updated").textContent = "서버에 연결하지 못했습니다. 다시 시도합니다";
  }
}

function onClick(e) {
  const vlink = e.target.closest && e.target.closest("a.vlink");
  if (vlink) {
    e.stopPropagation();
    if (vlink.hasAttribute("data-sym-pending")) {
      // exact symbol not loaded yet: open a blank tab now (keeps the user gesture) and point it at the exact market
      e.preventDefault();
      const w = window.open("about:blank", "_blank");
      const coin = vlink.dataset.vcoin, venue = vlink.dataset.venue, price = Number(vlink.dataset.vprice) || 0;
      const finish = () => {
        const q = symFor(coin, venue, price);
        const url = q ? tradeUrl(venue, q.raw_symbol, q.base, q.product) : vlink.href;
        if (w) { try { w.opener = null; } catch (x) {} w.location.href = url; } else { window.open(url, "_blank", "noopener"); }
      };
      if (SYM.has(coin)) finish();
      else fetch("/api/coin?symbol=" + encodeURIComponent(coin)).then((r) => r.json()).then((d) => { SYM.set(coin, (d && d.quotes) || []); }).catch(() => {}).finally(finish);
    }
    return;
  }
  const jump = e.target.closest("[data-jump]");
  if (jump) {
    const tab = jump.dataset.jump === "domestic" ? "price" : jump.dataset.jump;
    const filter = jump.dataset.jump === "domestic" ? "domestic" : null;
    setTab(tab, filter);
    return;
  }
  const tab = e.target.closest(".tab");
  if (tab) {
    setTab(tab.dataset.tab);
    return;
  }
  const fav = e.target.closest("[data-fav]");
  if (fav) {
    e.stopPropagation();
    const coin = fav.dataset.fav;
    if (S.fav.has(coin)) S.fav.delete(coin);
    else S.fav.add(coin);
    saveSet("gap-fav", S.fav);
    renderBoard();
    return;
  }
  const view = e.target.closest("[data-view]");
  if (view) {
    S.view = view.dataset.view;
    localStorage.setItem("gap-view", S.view);
    renderFilters();
    renderBoard();
    return;
  }
  const onlyMove = e.target.closest("[data-onlymove]");
  if (onlyMove) {
    S.onlyMove = !S.onlyMove;
    localStorage.setItem("gap-onlymove", S.onlyMove ? "1" : "0");
    renderFilters();
    renderBoard();
    return;
  }
  const onlyFav = e.target.closest("[data-onlyfav]");
  if (onlyFav) {
    S.onlyFav = !S.onlyFav;
    localStorage.setItem("gap-onlyfav", S.onlyFav ? "1" : "0");
    renderFilters();
    renderBoard();
    return;
  }
  const chip = e.target.closest("[data-filter]");
  if (chip) {
    S.filter[S.tab] = chip.dataset.filter;
    renderFilters();
    renderBoard();
    return;
  }
  const sort = e.target.closest("[data-sort]");
  if (sort) {
    const id = S.tab === "price" && S.filter.price === "domestic" ? "domestic" : S.tab;
    const cur = S.sort[id];
    if (cur.key === sort.dataset.sort) cur.dir *= -1;
    else { cur.key = sort.dataset.sort; cur.dir = -1; }
    renderBoard();
    return;
  }
  const coin = e.target.closest("[data-coin]");
  if (coin && coin.dataset.coin) {
    const name = coin.dataset.coin;
    if (location.hash !== "#" + encodeURIComponent(name)) {
      history.replaceState(null, "", "#" + encodeURIComponent(name));
    }
    openCoin(name);
  }
}

function renderAlerts() {
  const el = $("alerts");
  if (!el) return;
  const th = Number(S.alertGap);
  if (!S.data || !S.data.ok || !Number.isFinite(th) || th <= 0) {
    el.hidden = true;
    el.innerHTML = "";
    return;
  }
  const hits = (S.data.price_all || []).filter((r) => finite(r.gap_pct) && r.gap_pct >= th).slice(0, 16);
  el.hidden = false;
  if (!hits.length) {
    el.innerHTML = `<strong>알림</strong> 갭 ${fmtPct(th, 2)} 이상인 코인이 없습니다.`;
  } else {
    el.innerHTML = `<strong>갭 ${fmtPct(th, 2)} 이상</strong>` + hits.map((r) =>
      `<button type="button" data-coin="${esc(r.coin)}">${esc(r.coin)} ${fmtPct(r.gap_pct)}</button>`
    ).join("");
  }
  if (S.notify && typeof Notification !== "undefined" && Notification.permission === "granted" && S.alertReady) {
    hits.forEach((r) => {
      if (!S.seenAlerts.has(r.coin)) {
        try { new Notification(`${r.coin} 가격 갭 ${fmtPct(r.gap_pct)}`, { body: `${r.low_venue} → ${r.high_venue}` }); }
        catch (err) { /* 알림이 거절된 경우 */ }
      }
    });
  }
  S.seenAlerts = new Set(hits.map((r) => r.coin));
  S.alertReady = true;
}

// 고른 거래소가 이번 수집에서 비었으면, 시세가 들어온 첫 거래소로 김프 짝을 맞춥니다.
const KIMP_DOMS = ["Bithumb", "Upbit", "Coinone"];
const KIMP_OVSS = ["Binance", "OKX", "Bybit", "Bitget", "Gate", "HTX", "MEXC"];
function autoKimpPair(d) {
  const live = new Set((d.venues || []).filter((v) => v.ok && v.rows > 0).map((v) => v.venue));
  if (!live.size) return;
  if (!S.kimpPicked.dom && !live.has(S.kimpDom)) {
    const pick = KIMP_DOMS.find((v) => live.has(v));
    if (pick) S.kimpDom = pick;
  }
  if (!S.kimpPicked.ovs && !live.has(S.kimpOvs)) {
    const pick = KIMP_OVSS.find((v) => live.has(v));
    if (pick) S.kimpOvs = pick;
  }
}

let kimpReq = 0;
async function loadKimp() {
  const token = ++kimpReq;
  const url = `/api/kimp?domestic=${encodeURIComponent(S.kimpDom)}&overseas=${encodeURIComponent(S.kimpOvs)}`;
  try {
    const res = await fetch(url, { cache: "no-store" });
    if (!res.ok || token !== kimpReq) return;
    S.kimp = await res.json();
    if (S.tab === "kimp") renderBoard();
  } catch (e) { /* 다음 수집에서 다시 시도 */ }
}

function exportCsv() {
  const rows = sorted(sourceRows());
  const cols = headersFor();
  const lines = [cols.map((c) => c[0]).join(",")];
  rows.forEach((r) => {
    lines.push(cols.map(([, key]) => {
      const v = r[key];
      const s = v == null ? "" : String(v);
      return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
    }).join(","));
  });
  const blob = new Blob(["\uFEFF" + lines.join("\n")], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `gap-${S.tab}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function syncThemeBtn() {
  const b = $("theme");
  if (b) b.textContent = document.body.classList.contains("light") ? "다크" : "라이트";
}

$("tabs").addEventListener("click", onClick);
$("filters").addEventListener("click", onClick);
$("board").addEventListener("click", onClick);
$("stats").addEventListener("click", onClick);
$("banner").addEventListener("click", onClick);
$("alerts").addEventListener("click", onClick);
$("detail").addEventListener("click", onClick);
$("theme").addEventListener("click", () => {
  document.body.classList.toggle("light");
  localStorage.setItem("gap-theme", document.body.classList.contains("light") ? "light" : "dark");
  syncThemeBtn();
});
$("tools").addEventListener("input", (e) => {
  const id = e.target.id;
  if (id === "min-gap") { S.minGap = e.target.value; localStorage.setItem("gap-mingap", S.minGap); renderBoard(); }
  if (id === "min-vol") { S.minVol = e.target.value; localStorage.setItem("gap-minvol", S.minVol); renderBoard(); }
  if (id === "fee-bps") { S.feeBps = e.target.value; localStorage.setItem("gap-fee", S.feeBps); renderBoard(); }
  if (id === "alert-gap") { S.alertGap = e.target.value; localStorage.setItem("gap-alert", S.alertGap); renderAlerts(); }
  syncSettingsCnt();
});
$("tools").addEventListener("change", (e) => {
  if (!e.target.dataset || !e.target.dataset.venue) return;
  const name = e.target.dataset.venue;
  if (e.target.checked) S.venues.add(name);
  else S.venues.delete(name);
  saveSet("gap-venues", S.venues);
  renderBoard();
  syncSettingsCnt();
});
$("board").addEventListener("change", (e) => {
  if (e.target.id === "kimp-dom") {
    S.kimpDom = e.target.value;
    S.kimpPicked.dom = true;
    localStorage.setItem("gap-kimp-dom", S.kimpDom);
    loadKimp();
  }
  if (e.target.id === "kimp-ovs") {
    S.kimpOvs = e.target.value;
    S.kimpPicked.ovs = true;
    localStorage.setItem("gap-kimp-ovs", S.kimpOvs);
    loadKimp();
  }
});
$("tools").addEventListener("click", (e) => {
  if (e.target.id === "csv") exportCsv();
  if (e.target.id === "venues-clear") {
    S.venues = new Set();
    saveSet("gap-venues", S.venues);
    renderFilters();
    renderBoard();
  }
  if (e.target.id === "notify") {
    S.notify = !S.notify;
    localStorage.setItem("gap-notify", S.notify ? "1" : "0");
    if (S.notify && typeof Notification !== "undefined" && Notification.permission === "default") {
      Notification.requestPermission();
    }
    renderFilters();
  }
});
syncThemeBtn();
function setSettingsOpen(open) {
  const panel = $("settings");
  const btn = $("settings-btn");
  if (!panel || !btn) return;
  panel.hidden = !open;
  btn.classList.toggle("open", open);
  btn.setAttribute("aria-expanded", open ? "true" : "false");
  localStorage.setItem("gap-settings-open", open ? "1" : "0");
}
if ($("settings-btn")) {
  $("settings-btn").addEventListener("click", () => setSettingsOpen($("settings").hidden));
  setSettingsOpen(localStorage.getItem("gap-settings-open") === "1");
}
$("hint").addEventListener("click", () => $("hint").classList.toggle("open"));
$("q").addEventListener("input", (e) => {
  S.q = e.target.value;
  renderBoard();
});
window.addEventListener("resize", () => { renderBoard(); syncFades(); });
FADE_IDS.forEach((id) => { const el = $(id); if (el) el.addEventListener("scroll", () => syncFade(el), { passive: true }); });
if (document.fonts && document.fonts.ready) document.fonts.ready.then(syncFades);
window.addEventListener("hashchange", () => {
  const coin = decodeURIComponent(location.hash.replace(/^#/, ""));
  if (coin) openCoin(coin);
});

const params = new URLSearchParams(location.search);
if (params.get("tab") && FILTERS[params.get("tab")]) S.tab = params.get("tab");
if (params.get("filter") && (FILTERS[S.tab] || []).some(([id]) => id === params.get("filter"))) {
  S.filter[S.tab] = params.get("filter");
}

renderFilters();
poll();
loadKimp();
setInterval(poll, 5000);
setInterval(renderClock, 1000);
if (location.hash) {
  const coin = decodeURIComponent(location.hash.replace(/^#/, ""));
  if (coin) openCoin(coin);
}

document.addEventListener("keydown", (e) => {
  if ((e.key === "Enter" || e.key === " ") && e.target && e.target.matches && e.target.matches('div.card[role="button"], div.hbar[role="button"]')) {
    e.preventDefault();
    e.target.click();
  }
});

function prefetchVenueLink(e) {
  const a = e.target && e.target.closest && e.target.closest('a.vlink[data-sym-pending="1"]');
  if (a) resolveVenueLinkList([a]);
}
document.addEventListener("pointerover", prefetchVenueLink, { passive: true });
document.addEventListener("focusin", prefetchVenueLink);

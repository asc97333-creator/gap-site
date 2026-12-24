"use strict";

const GapCharts = (() => {
  const TYPE_COLOR = { CEX: "#5b9bff", DEX: "#22c3a6", DOMESTIC: "#a98bff" };
  const PALETTE = ["#5b9bff", "#22c3a6", "#f0b94d", "#f0516a", "#a98bff", "#ff8a4c", "#4fd1e8", "#ec6fb5", "#8ea2ff", "#8cc152", "#d6a84a", "#3fb0ff", "#c77dff", "#ff9e7a"];
  let gid = 0;

  function esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[c]));
  }

  function finite(x) {
    return typeof x === "number" && Number.isFinite(x);
  }

  function pct(x, d) {
    if (!finite(x)) return "—";
    const digits = d ?? (Math.abs(x) >= 10 ? 2 : 3);
    const body = Math.abs(x).toLocaleString("ko-KR", { minimumFractionDigits: digits, maximumFractionDigits: digits });
    const sign = x > 0 ? "+" : x < 0 ? "−" : "";
    return sign + body + "%";
  }

  function clock(ms) {
    if (!finite(ms)) return "";
    const k = new Date(ms + 9 * 3600 * 1000);
    const p = (n) => String(n).padStart(2, "0");
    return `${p(k.getUTCHours())}:${p(k.getUTCMinutes())}`;
  }

  function legend() {
    return `<div class="legend">
      <span><i class="swatch cex"></i>CEX</span>
      <span><i class="swatch dex"></i>DEX</span>
      <span><i class="swatch dom"></i>국내 현물</span>
    </div>`;
  }

  function venueAnchor(d) {
    const url = window.tradeUrl(d.venue, d.raw, d.base, d.product);
    if (!url) return esc(d.label);
    return `<a class="vlink" href="${esc(url)}" target="_blank" rel="noopener noreferrer" title="${esc(d.venue)} 거래 화면 열기 (새 탭)">${esc(d.label)}<span class="vext" aria-hidden="true">↗</span></a>`;
  }

  function bars(title, items, note) {
    if (!items.length) return "";
    const max = Math.max(...items.map((d) => Math.abs(d.value)), 1e-9);
    const rows = items.map((d) => {
      const cls = d.type === "DEX" ? "dex" : d.type === "DOMESTIC" ? "dom" : "cex";
      const width = Math.max(2, Math.round(Math.abs(d.value) / max * 100));
      const name = d.name ? `<small>${esc(d.name)}</small>` : "";
      const label = d.label || d.coin;
      const rank = d.rank ? `<span class="rk">${d.rank}</span>` : "";
      return `<div role="button" tabindex="0" class="hbar" data-coin="${esc(d.coin)}" data-tip-title="${esc(label)}${d.name ? " · " + esc(d.name) : ""}" data-tip-value="${esc(d.valueText)}" data-tip-sub="${esc(d.sub || "")}">
        <span class="hl">${rank}<span class="hn"><b>${d.venue && typeof window.tradeUrl === "function" ? venueAnchor(d) : esc(label)}</b>${name}</span></span>
        <span class="track"><span class="fill ${cls}" style="width:${width}%"></span></span>
        <span class="hv">${esc(d.valueText)}</span>
        <span class="hs">${esc(d.sub)}</span>
      </div>`;
    }).join("");
    return `<section class="chartcard">
      <div class="charthead"><h3>${esc(title)}</h3>${legend()}</div>
      <p class="chartnote">${esc(note)}</p>
      <div class="hbars">${rows}</div>
    </section>`;
  }

  function diverging(title, items, note) {
    if (!items.length) return "";
    const max = Math.max(...items.map((d) => Math.abs(d.value)), 1e-9);
    const rows = items.map((d) => {
      const cls = d.type === "DEX" ? "dex" : d.type === "DOMESTIC" ? "dom" : "cex";
      const neg = d.value < 0;
      const width = Math.max(1.5, Math.round(Math.abs(d.value) / max * 50));
      return `<div role="button" tabindex="0" class="hbar" data-coin="${esc(d.coin)}" data-tip-title="${esc(d.label)}" data-tip-value="${esc(d.valueText)}" data-tip-sub="8시간 기준 펀딩">
        <span class="hl"><span class="hn"><b>${d.venue && typeof window.tradeUrl === "function" ? venueAnchor(d) : esc(d.label)}</b></span></span>
        <span class="split">
          <span class="splitneg">${neg ? `<span class="fill ${cls}" style="width:${width * 2}%"></span>` : ""}</span>
          <span class="splitpos">${neg ? "" : `<span class="fill ${cls}" style="width:${width * 2}%"></span>`}</span>
        </span>
        <span class="hv">${esc(d.valueText)}</span>
      </div>`;
    }).join("");
    return `<section class="chartcard">
      <div class="charthead"><h3>${esc(title)}</h3>${legend()}</div>
      <p class="chartnote">${esc(note)}</p>
      <div class="hbars">${rows}</div>
    </section>`;
  }

  function lineChart(title, points, series, note, opts) {
    const usable = series.filter((s) => points.some((p) => finite(p.values[s.key])));
    if (!usable.length || !points.length) {
      return `<section class="chartcard linecard"><div class="charthead"><h3>${esc(title)}</h3></div><p class="chartnote">${esc(note)} 아직 점이 없습니다.</p></section>`;
    }
    const w = (opts && opts.w) || 640;
    const h = (opts && opts.h) || 200;
    const left = opts && opts.fmt ? 66 : 50;
    const right = 14;
    const top = 12;
    const bottom = 24;
    const ts = points.map((p) => p.t);
    const t0 = Math.min(...ts);
    const t1 = Math.max(...ts);
    const ys = [];
    points.forEach((p) => usable.forEach((s) => { if (finite(p.values[s.key])) ys.push(p.values[s.key]); }));
    let y0 = Math.min(...ys);
    let y1 = Math.max(...ys);
    if (y0 === y1) {
      y0 -= 1;
      y1 += 1;
    }
    const pad = (y1 - y0) * 0.12;
    y0 -= pad;
    y1 += pad;
    const xOf = (t) => left + ((t1 === t0 ? 0.5 : (t - t0) / (t1 - t0)) * (w - left - right));
    const yOf = (v) => top + (1 - (v - y0) / (y1 - y0)) * (h - top - bottom);
    const polys = usable.map((s) => {
      const pts = points.filter((p) => finite(p.values[s.key])).map((p) => `${xOf(p.t).toFixed(1)},${yOf(p.values[s.key]).toFixed(1)}`);
      if (pts.length === 1) {
        const [x, y] = pts[0].split(",");
        return `<circle cx="${x}" cy="${y}" r="3.5" fill="${s.color}"><title>${esc(s.name)} ${esc(String(points.find((p) => finite(p.values[s.key])).values[s.key]))}</title></circle>`;
      }
      const line = `<polyline fill="none" stroke="${s.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" points="${pts.join(" ")}" />`;
      if (usable.length !== 1) return line;
      const id = `lg${++gid}`;
      const first = pts[0].split(",")[0];
      const last = pts[pts.length - 1].split(",")[0];
      const base = (h - bottom).toFixed(1);
      return `<defs><linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${s.color}" stop-opacity="0.26"/><stop offset="1" stop-color="${s.color}" stop-opacity="0"/></linearGradient></defs><polygon fill="url(#${id})" points="${first},${base} ${pts.join(" ")} ${last},${base}" />${line}`;
    }).join("");
    const zero = y0 < 0 && y1 > 0 ? `<line x1="${left}" x2="${w - right}" y1="${yOf(0).toFixed(1)}" y2="${yOf(0).toFixed(1)}" class="zero" />` : "";
    const yTicks = [y1, (y0 + y1) / 2, y0].map((v) => {
      const y = yOf(v);
      const label = opts && opts.fmt ? opts.fmt(v) : pct(v, Math.abs(v) >= 10 ? 1 : 2).replace("%", "");
      return `<text x="${left - 8}" y="${y + 4}" text-anchor="end" class="axis">${esc(label)}</text><line x1="${left}" x2="${w - right}" y1="${y}" y2="${y}" class="grid" />`;
    }).join("");
    const legendBits = usable.slice(0, 8).map((s) => `<span><i class="swatch" style="background:${s.color}"></i>${esc(s.name)}</span>`).join("");
    const more = usable.length > 8 ? `<span>외 ${usable.length - 8}</span>` : "";
    return `<section class="chartcard linecard">
      <div class="charthead"><h3>${esc(title)}</h3><span class="muted">${esc(clock(t0))}–${esc(clock(t1))} KST</span></div>
      <p class="chartnote">${esc(note)}</p>
      <svg viewBox="0 0 ${w} ${h}" class="line" role="img" aria-label="${esc(title)}" data-hover="line">
        ${yTicks}${zero}
        ${polys}
        <text x="${left}" y="${h - 6}" class="axis">${esc(clock(t0))}</text>
        <text x="${w - right}" y="${h - 6}" text-anchor="end" class="axis">${esc(clock(t1))}</text>
        <g class="hoverlayer" aria-hidden="true"></g>
      </svg>
      <script type="application/json" class="linedata">${hoverData(points, usable, { w, h, left, right, t0, t1, price: !!(opts && opts.fmt) })}</script>
      ${usable.length > 1 ? `<div class="legend">${legendBits}${more}</div>` : ""}
    </section>`;
  }

  function heat(block) {
    if (!block || !(block.coins || []).length || !(block.venues || []).length) return "";
    const head = block.venues.map((v) => `<th title="${esc(v)}">${esc(v)}</th>`).join("");
    const body = block.coins.map((c) => {
      const cell = (block.cells || {})[c.coin] || {};
      const tds = block.venues.map((v) => {
        const val = cell[v];
        if (!finite(val)) return `<td class="heat empty">·</td>`;
        const mag = Math.min(1, Math.sqrt(Math.abs(val) / 3));
        const a = Math.abs(val) < 0.05 ? 0.07 : 0.14 + mag * 0.76;
        const color = val >= 0 ? `rgba(240,81,106,${a.toFixed(3)})` : `rgba(61,133,255,${a.toFixed(3)})`;
        const strong = a > 0.5 ? " strong" : "";
        return `<td class="heat${strong}" style="background:${color}" title="${esc(c.coin)} ${esc(v)} ${esc(pct(val))}">${esc(pct(val, 1))}</td>`;
      }).join("");
      return `<tr class="click" data-coin="${esc(c.coin)}"><th class="left"><button type="button" class="coinbtn" data-coin="${esc(c.coin)}"><b>${esc(c.coin)}</b></button></th>${tds}</tr>`;
    }).join("");
    return `<section class="chartcard">
      <div class="charthead"><h3>거래소 × 코인 히트맵</h3><div class="heatscale"><span>싸다</span><i></i><span>비싸다</span></div></div>
      <p class="chartnote">코인별 중간값 대비. 빨강은 중간값보다 비싼 거래소, 파랑은 싼 거래소입니다. 상위 갭 코인만 보여 줍니다.</p>
      <div class="heatwrap"><table class="heatable"><thead><tr><th class="left">코인</th>${head}</tr></thead><tbody>${body}</tbody></table></div>
    </section>`;
  }

  function main(rows, ctx) {
    const tab = ctx.tab;
    const filter = (ctx.filter || {})[tab];
    const fee = ctx.feePct || 0;
    if (tab === "status") return "";
    if (tab === "funding") {
      const items = rows.slice(0, 12).map((r, i) => ({
        coin: r.coin,
        rank: i + 1,
        name: r.name_ko,
        type: r.short_type,
        value: r.spread_8h_pct,
        valueText: pct(r.spread_8h_pct, 3),
        sub: `${r.short_venue || ""} → ${r.long_venue || ""} · 수수료 후 ${pct((r.spread_8h_pct || 0) - fee, 3)}`,
      })).filter((d) => finite(d.value));
      return `<div class="charts">${bars("펀딩 갭 상위", items, "막대 색은 펀딩이 높은 쪽(숏)의 거래소 종류입니다. 수수료 후는 8시간 갭에서 편도 수수료 두 번을 뺀 값입니다.")}</div>`;
    }
    if (tab === "suspect") {
      const items = rows.slice(0, 12).map((r, i) => ({
        coin: r.coin,
        rank: i + 1,
        name: r.name_ko,
        type: r.high_type,
        value: r.gap_pct,
        valueText: pct(r.gap_pct, 1),
        sub: `${r.low_venue || ""} → ${r.high_venue || ""}`,
      })).filter((d) => finite(d.value));
      return `<div class="charts">${bars("티커 충돌 의심 상위", items, "막대 색은 비싼 쪽 거래소 종류입니다. 이 목록은 순위에서는 빠져 있습니다.")}</div>`;
    }
    const domestic = filter === "domestic";
    const items = rows.slice(0, 12).map((r, i) => {
      if (domestic) {
        return {
          coin: r.coin,
          rank: i + 1,
          name: r.name_ko,
          type: "DOMESTIC",
          value: r.kimchi_pct,
          valueText: pct(r.kimchi_pct),
          sub: `${r.kimchi_venue || "국내"} · 해외 중간값 대비`,
        };
      }
      return {
        coin: r.coin,
        rank: i + 1,
        name: r.name_ko,
        type: r.high_type,
        value: r.gap_pct,
        valueText: pct(r.gap_pct),
        sub: `${r.low_venue || ""} → ${r.high_venue || ""} · 수수료 후 ${pct((r.gap_pct || 0) - fee, 3)}`,
      };
    }).filter((d) => finite(d.value));
    const title = domestic ? "김치 프리미엄 상위" : "가격 갭 상위";
    const note = domestic
      ? "양수는 국내가 더 비쌉니다. 막대 길이는 절대값입니다."
      : "막대 색은 비싼 쪽 거래소 종류입니다. 수수료 후는 갭에서 양 다리 편도 수수료를 뺀 추정입니다.";
    const heatBlock = ((ctx.heat || {})[filter === "overseas" ? "overseas" : filter === "cexdex" ? "cexdex" : filter === "domestic" ? "domestic" : "all"]) || null;
    return `<div class="charts">${bars(title, items, note)}${heat(heatBlock)}</div>`;
  }

  function detail(payload, fee) {
    const quotes = (payload.quotes || []).filter((q) => q.liquid);
    const prices = quotes.slice().sort((a, b) => a.price_n - b.price_n);
    const min = prices.length ? prices[0].price_n : 0;
    const max = prices.length ? prices[prices.length - 1].price_n : 1;
    const span = Math.max(max - min, max * 0.0001, 1e-12);
    // 가격은 가장 싼 곳부터의 0-100 상대 길이로 bars()에 넘깁니다.
    const priceItems = prices.map((q) => ({
      coin: payload.coin,
      label: q.venue,
      venue: q.venue,
      raw: q.raw_symbol,
      base: q.base,
      product: q.product,
      name: "",
      type: q.vtype,
      value: 10 + (q.price_n - min) / span * 90,
      valueText: typeof fmtPx === "function" ? fmtPx(q.price_n) : String(q.price_n),
      sub: q.vtype === "DOMESTIC" ? "현물" : (q.price_type || ""),
    }));
    const fundItems = quotes.filter((q) => finite(q.f8_pct)).slice().sort((a, b) => a.f8_pct - b.f8_pct).map((q) => ({
      coin: payload.coin,
      label: q.venue,
      venue: q.venue,
      raw: q.raw_symbol,
      base: q.base,
      product: q.product,
      type: q.vtype,
      value: q.f8_pct,
      valueText: pct(q.f8_pct, 4),
    }));
    const history = payload.history || [];
    const priceSeriesKeys = [];
    history.forEach((p) => Object.keys(p.prices || {}).forEach((k) => { if (!priceSeriesKeys.includes(k)) priceSeriesKeys.push(k); }));
    const pricePoints = history.map((p) => ({ t: p.t, values: p.prices || {} }));
    const priceSeries = priceSeriesKeys.map((name, i) => ({ key: name, name, color: PALETTE[i % PALETTE.length] }));
    const metric = (key) => history.map((p) => ({ t: p.t, values: { v: p[key] } }));
    const one = (key, color, name) => [{ key: "v", name, color }];
    const n = history.length;
    const cap = payload.history_cap || 160;
    const note = n <= 1
      ? `점이 ${n}개입니다. 다음 수집부터 선으로 이어지고, 최근 ${cap}회는 디스크에 남아 재시작 후에도 유지됩니다.`
      : `최근 ${n}회 · 최대 ${cap}회를 디스크에 보관합니다.`;
    const net = finite(fee) ? `추정 순갭은 수수료 ${pct(fee, 2)}를 뺀 값입니다.` : "";
    const D = { w: 440, h: 180 };
    return `<div class="detailcharts">
      ${bars("거래소별 가격", priceItems.map((d) => ({ ...d, coin: payload.coin })), "막대는 최저가~최고가 범위 안의 상대 위치입니다. 숫자는 달러 가격입니다.")}
      ${diverging("거래소별 8시간 펀딩", fundItems, "0을 기준으로 왼쪽이 음수, 오른쪽이 양수입니다.")}
      <div class="lines">
        ${lineChart("가격 추이", pricePoints, priceSeries, "유동성 있는 거래소의 달러 가격입니다. " + note, { ...D, fmt: (v) => (typeof fmtPx === "function" ? fmtPx(v) : String(v)) })}
        ${lineChart("가격 갭 추이", metric("gap"), one("gap", "#f0516a", "갭"), "전체 거래소 기준 (최고−최저)/최저. " + note, D)}
        ${lineChart("펀딩 갭 추이", metric("fund"), one("fund", "#5b9bff", "펀딩 갭"), "8시간으로 맞춘 펀딩 차이. " + note, D)}
        ${lineChart("김치 프리미엄 추이", metric("kimchi"), one("kimchi", "#a98bff", "김치"), "국내 대표가와 해외 중간값. " + note + " " + net, D)}
      </div>
    </div>`;
  }

  function pairLine(points) {
    const mapped = (points || []).map((p) => ({ t: p.t, values: { v: p.kimchi } }));
    const narrow = window.matchMedia && window.matchMedia("(max-width: 640px)").matches;
    return lineChart("BTC 김프 추이", mapped, [{ key: "v", name: "김프", color: "#f0b94d" }], "선택한 국내·해외 거래소의 BTC 가격 차이(%)입니다. 수집마다 한 점이 쌓입니다.", narrow ? { w: 380, h: 170 } : { w: 760, h: 190 });
  }


  function hoverData(points, usable, g) {
    const data = {
      w: g.w, h: g.h, left: g.left, right: g.right, t0: g.t0, t1: g.t1, price: g.price,
      series: usable.map((s) => ({ key: s.key, name: s.name, color: s.color })),
      points: points.map((p) => {
        const values = {};
        usable.forEach((s) => { if (finite(p.values[s.key])) values[s.key] = p.values[s.key]; });
        return { t: p.t, values };
      }),
    };
    return JSON.stringify(data).replace(/</g, "\\u003c");
  }

  function fmtPrice(x) {
    if (!finite(x)) return "—";
    const ax = Math.abs(x);
    if (ax >= 1000) return x.toLocaleString("ko-KR", { maximumFractionDigits: 2 });
    if (ax >= 1) return x.toLocaleString("ko-KR", { maximumFractionDigits: 4 });
    if (ax >= 0.01) return x.toLocaleString("ko-KR", { maximumFractionDigits: 6 });
    return x.toPrecision(4);
  }

  function tipEl() {
    let el = document.getElementById("charttip");
    if (!el) {
      el = document.createElement("div");
      el.id = "charttip";
      el.className = "charttip";
      el.hidden = true;
      document.body.appendChild(el);
    }
    return el;
  }

  function placeTip(el, x, y) {
    const pad = 14;
    const r = el.getBoundingClientRect();
    let left = x + pad;
    let top = y + pad;
    if (left + r.width > window.innerWidth - 8) left = x - r.width - pad;
    if (top + r.height > window.innerHeight - 8) top = y - r.height - pad;
    el.style.left = Math.max(8, left) + "px";
    el.style.top = Math.max(8, top) + "px";
  }

  function hideTip() {
    const el = document.getElementById("charttip");
    if (el) el.hidden = true;
    document.querySelectorAll("svg.line .hoverlayer").forEach((g) => { g.innerHTML = ""; });
  }

  function showLine(svg, clientX, clientY) {
    const script = svg.parentElement.querySelector("script.linedata");
    if (!script) return;
    let data;
    try { data = JSON.parse(script.textContent); } catch (e) { return; }
    const pts = (data.points || []).filter((p) => data.series.some((s) => finite(p.values[s.key])));
    if (!pts.length) return;
    const rect = svg.getBoundingClientRect();
    const vx = ((clientX - rect.left) / rect.width) * data.w;
    const span = data.t1 - data.t0;
    const xOf = (t) => data.left + (span === 0 ? 0.5 : (t - data.t0) / span) * (data.w - data.left - data.right);
    let best = pts[0];
    let bestD = Infinity;
    pts.forEach((p) => {
      const d = Math.abs(xOf(p.t) - vx);
      if (d < bestD) { bestD = d; best = p; }
    });
    const ys = [];
    data.points.forEach((p) => data.series.forEach((s) => { if (finite(p.values[s.key])) ys.push(p.values[s.key]); }));
    let y0 = Math.min(...ys), y1 = Math.max(...ys);
    if (y0 === y1) { y0 -= 1; y1 += 1; }
    const pad = (y1 - y0) * 0.12;
    y0 -= pad; y1 += pad;
    const top = 12, bottom = 24;
    const yOf = (v) => top + (1 - (v - y0) / (y1 - y0)) * (data.h - top - bottom);
    const x = xOf(best.t);
    const dots = data.series.filter((s) => finite(best.values[s.key])).map((s) =>
      `<circle cx="${x.toFixed(1)}" cy="${yOf(best.values[s.key]).toFixed(1)}" r="4" fill="${s.color}" stroke="#fff" stroke-width="1.2" />`
    ).join("");
    const layer = svg.querySelector(".hoverlayer");
    if (layer) {
      layer.innerHTML = `<line x1="${x.toFixed(1)}" x2="${x.toFixed(1)}" y1="${top}" y2="${data.h - bottom}" class="crosshair" />${dots}`;
    }
    const rows = data.series.filter((s) => finite(best.values[s.key])).map((s) => {
      const v = best.values[s.key];
      const text = data.price ? fmtPrice(v) : pct(v);
      return `<div class="tiprow"><i style="background:${s.color}"></i><span>${esc(s.name)}</span><b>${esc(text)}</b></div>`;
    }).join("");
    const tip = tipEl();
    tip.innerHTML = `<div class="tiptime">${esc(clock(best.t))} KST</div>${rows}`;
    tip.hidden = false;
    placeTip(tip, clientX, clientY);
  }

  function showBar(btn, clientX, clientY) {
    const tip = tipEl();
    const title = btn.getAttribute("data-tip-title") || "";
    const value = btn.getAttribute("data-tip-value") || "";
    const sub = btn.getAttribute("data-tip-sub") || "";
    const subs = sub ? sub.split("\n").filter(Boolean).map((line) => `<div class="tipsub">${esc(line)}</div>`).join("") : "";
    tip.innerHTML = `<div class="tiptime">${esc(title)}</div><div class="tiprow"><b>${esc(value)}</b></div>${subs}`;
    tip.hidden = false;
    placeTip(tip, clientX, clientY);
  }

  function showHeat(td, clientX, clientY) {
    const tip = tipEl();
    tip.innerHTML = `<div class="tiprow"><b>${esc(td.getAttribute("title") || td.textContent)}</b></div>`;
    tip.hidden = false;
    placeTip(tip, clientX, clientY);
  }

  function onPointer(e) {
    const t = e.target;
    if (!t || !t.closest) return;
    const svg = t.closest("svg.line[data-hover='line']");
    if (svg) { showLine(svg, e.clientX, e.clientY); return; }
    const bar = t.closest("[data-tip-title]");
    if (bar) { showBar(bar, e.clientX, e.clientY); return; }
    const cell = t.closest("td.heat[title]");
    if (cell) { showHeat(cell, e.clientX, e.clientY); return; }
    hideTip();
  }

  document.addEventListener("pointermove", onPointer);
  document.addEventListener("pointerdown", onPointer);
  document.addEventListener("pointerout", (e) => { if (e.pointerType !== "touch" && !e.relatedTarget) hideTip(); });
  window.addEventListener("scroll", hideTip, true);

  return { main, detail, pairLine, TYPE_COLOR };
})();
window.GapCharts = GapCharts;

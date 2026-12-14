/* VN Radar Pro — Interactive Live Client */
const state = {
  activeTab: "overview",
  currentSymbol: "PC1",
  currentTf: "1D",
  scannerMode: "all",
  radarData: null,
  autoTimer: null,
  chart: null,
  soundEnabled: true,
  seenSharkKeys: new Set(),
  seenPortfolioAlerts: new Set(),
  radarInitialized: false,
  audioCtx: null,
};

function isVnMarketOpenLocal() {
  const now = new Date();
  // Convert to UTC+7 (Vietnam time)
  const vnMs = now.getTime() + (now.getTimezoneOffset() + 420) * 60000;
  const vn = new Date(vnMs);
  const day = vn.getDay();
  if (day === 0 || day === 6) return { open: false, label: "Cuối tuần · Tự ngủ" };
  const hm = vn.getHours() * 60 + vn.getMinutes();
  if (hm >= 9 * 60 && hm <= 11 * 60 + 32) return { open: true, label: "Phiên Sáng · Live 20s" };
  if (hm >= 13 * 60 && hm <= 14 * 60 + 50) return { open: true, label: "Phiên Chiều · Live 20s" };
  if (hm > 11 * 60 + 32 && hm < 13 * 60) return { open: false, label: "Nghỉ trưa · Tự ngủ" };
  return { open: false, label: "Ngoài giờ GD · Tự ngủ" };
}

function updateSessionBadge(serverStatus = null) {
  const pill = document.getElementById("session-status-pill");
  const dot = document.getElementById("live-dot");
  if (!pill) return;
  const st = serverStatus
    ? { open: serverStatus.is_open, label: serverStatus.label }
    : isVnMarketOpenLocal();
  pill.textContent = st.open ? `● ${st.label}` : `○ ${st.label}`;
  pill.className = `badge session-pill ${st.open ? "badge-emerald" : "badge-muted"}`;
  if (dot) {
    dot.style.background = st.open ? "var(--emerald-bright)" : "var(--amber)";
    dot.style.boxShadow = st.open ? "0 0 8px var(--emerald-bright)" : "none";
  }
}

function playAlertChime(kind = "buy") {
  if (!state.soundEnabled) return;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!state.audioCtx) state.audioCtx = new AudioCtx();
    if (state.audioCtx.state === "suspended") state.audioCtx.resume();
    const ctx = state.audioCtx;
    const now = ctx.currentTime;
    const notes = kind === "warn" ? [523.25, 392.0] : [659.25, 880.0];
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = kind === "warn" ? "triangle" : "sine";
      osc.frequency.setValueAtTime(freq, now + i * 0.14);
      gain.gain.setValueAtTime(0.001, now + i * 0.14);
      gain.gain.exponentialRampToValueAtTime(0.16, now + i * 0.14 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, now + i * 0.14 + 0.24);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + i * 0.14);
      osc.stop(now + i * 0.14 + 0.26);
    });
  } catch (_) {}
}

function checkPortfolioAlerts(holdings) {
  for (const h of holdings || []) {
    if (h.sl && h.price <= h.sl) {
      const key = `SL:${h.ticker}:${h.price}`;
      if (!state.seenPortfolioAlerts.has(key)) {
        state.seenPortfolioAlerts.add(key);
        playAlertChime("warn");
        showToast(`⚠️ CẢNH BÁO SL: ${h.ticker} (${fmtNum(h.price, 2)}) chạm mốc cắt lỗ ${fmtNum(h.sl, 2)}!`);
      }
    } else if (h.tp && h.price >= h.tp) {
      const key = `TP:${h.ticker}:${h.price}`;
      if (!state.seenPortfolioAlerts.has(key)) {
        state.seenPortfolioAlerts.add(key);
        playAlertChime("buy");
        showToast(`🎯 CHẠM MỤC TIÊU TP: ${h.ticker} (${fmtNum(h.price, 2)}) đạt TP ${fmtNum(h.tp, 2)}!`);
      }
    }
  }
}

function checkNewSharkAlerts(blocks) {
  const list = blocks || [];
  if (!state.radarInitialized) {
    list.forEach((b) => state.seenSharkKeys.add(`${b.ticker}:${b.ts}:${b.side}`));
    state.radarInitialized = true;
    return;
  }
  for (const b of list) {
    const key = `${b.ticker}:${b.ts}:${b.side}`;
    if (!state.seenSharkKeys.has(key)) {
      state.seenSharkKeys.add(key);
      if (b.value_bn >= 1.0) {
        playAlertChime(b.side === "BUY" ? "buy" : "warn");
        showToast(`🦈 CÁ MẬP ${b.side === "BUY" ? "MUA CĐ" : "BÁN CĐ"}: ${b.ticker} giá ${fmtNum(b.price, 2)} (${fmtNum(b.value_bn, 2)} tỷ)!`);
      }
    }
  }
}

const fmtVnd = (n) => {
  if (n == null || isNaN(n)) return "--";
  const sign = n < 0 ? "-" : "";
  const abs = Math.abs(Math.round(n));
  return sign + abs.toLocaleString("vi-VN") + " đ";
};

const fmtNum = (n, d = 2) => (n == null || isNaN(n) ? "--" : Number(n).toLocaleString("vi-VN", { minimumFractionDigits: d, maximumFractionDigits: d }));
const fmtInt = (n) => (n == null || isNaN(n) ? "--" : Math.round(n).toLocaleString("vi-VN"));
const fmtSigned = (n, d = 2, suffix = "") => {
  if (n == null || isNaN(n)) return "--";
  const prefix = n > 0 ? "+" : "";
  return `${prefix}${Number(n).toFixed(d)}${suffix}`;
};
const colorClass = (n) => (n > 0 ? "text-emerald" : n < 0 ? "text-crimson" : "text-amber");

function showToast(msg) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.add("hidden"), 3000);
}

async function apiGet(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

/* ---------- Subtle CKPro Emerald Constellation Canvas ---------- */
function initConstellation() {
  const canvas = document.getElementById("bg-constellation");
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  let w, h, pts;
  const resize = () => {
    w = canvas.width = window.innerWidth;
    h = canvas.height = window.innerHeight;
    pts = Array.from({ length: 34 }, () => ({
      x: Math.random() * w,
      y: Math.random() * h,
      vx: (Math.random() - 0.5) * 0.22,
      vy: (Math.random() - 0.5) * 0.22,
    }));
  };
  resize();
  window.addEventListener("resize", resize);

  const draw = () => {
    ctx.clearRect(0, 0, w, h);
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i];
      a.x = (a.x + a.vx + w) % w;
      a.y = (a.y + a.vy + h) % h;
      ctx.fillStyle = "rgba(34, 197, 94, 0.35)";
      ctx.beginPath();
      ctx.arc(a.x, a.y, 1.5, 0, Math.PI * 2);
      ctx.fill();
      for (let j = i + 1; j < pts.length; j++) {
        const b = pts[j];
        const dist = Math.hypot(a.x - b.x, a.y - b.y);
        if (dist < 145) {
          ctx.strokeStyle = `rgba(16, 185, 129, ${(1 - dist / 145) * 0.14})`;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
          ctx.stroke();
        }
      }
    }
    requestAnimationFrame(draw);
  };
  draw();
}

/* ---------- Tab Switching ---------- */
function switchTab(tab, symbol = null) {
  state.activeTab = tab;
  if (symbol) state.currentSymbol = symbol.toUpperCase();
  document.querySelectorAll(".nav-item").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  document.querySelectorAll(".tab-panel").forEach((p) => p.classList.toggle("active", p.id === `tab-${tab}`));
  document.getElementById("sidebar").classList.remove("open");

  if (tab === "overview") loadOverview();
  if (tab === "radar") loadRadar();
  if (tab === "liquidity") loadScanner(state.scannerMode);
  if (tab === "investors") loadInvestors(state.currentSymbol);
  if (tab === "sectors") loadSectors();
  if (tab === "chart") loadChartAndScorecard(state.currentSymbol, state.currentTf);
  if (tab === "fundamentals") loadFundamentals(state.currentSymbol);
}

function openStock(sym) {
  const s = sym.toUpperCase().trim();
  if (!s) return;
  state.currentSymbol = s;
  document.getElementById("chart-ticker-input").value = s;
  document.getElementById("inv-ticker-input").value = s;
  document.getElementById("fund-ticker-input").value = s;
  switchTab("chart", s);
}

/* ---------- 1. Overview & Portfolio ---------- */
async function loadOverview() {
  try {
    const data = await apiGet("/api/overview");
    updateSessionBadge(data.market_status);
    checkPortfolioAlerts(data.portfolio?.holdings);
    const vni = data.indices.VNINDEX;
    const vn30 = data.indices.VN30;
    if (vni) {
      document.getElementById("sb-vni").textContent = fmtNum(vni.close, 2);
      document.getElementById("sb-vni-date").textContent = `Phiên ${vni.date}`;
      const el = document.getElementById("sb-vni-pct");
      el.textContent = `${fmtSigned(vni.change, 2)} (${fmtSigned(vni.pct, 2, "%")})`;
      el.className = `mono ${colorClass(vni.change)}`;
    }
    if (vn30) {
      document.getElementById("sb-vn30").textContent = fmtNum(vn30.close, 2);
      document.getElementById("sb-vn30").className = `pulse-val mono ${colorClass(vn30.change)}`;
    }
    if (data.breadth) {
      document.getElementById("sb-breadth").innerHTML =
        `<span class="text-emerald">${data.breadth.up}▲</span> / <span class="text-crimson">${data.breadth.down}▼</span>`;
    }

    const p = data.portfolio;
    document.getElementById("kpi-nav").textContent = fmtVnd(p.nav);
    document.getElementById("kpi-alloc").textContent = `Cổ phiếu ${(100 - p.cash_pct).toFixed(1)}% · Tiền mặt ${p.cash_pct}%`;
    document.getElementById("kpi-cash").textContent = fmtVnd(p.cash);
    document.getElementById("kpi-stock-val").textContent = fmtVnd(p.stock_value);
    document.getElementById("kpi-cost-val").textContent = `Giá vốn: ${fmtVnd(p.cost_value)}`;
    const pnlEl = document.getElementById("kpi-pnl");
    pnlEl.textContent = fmtVnd(p.pnl);
    pnlEl.className = `kpi-value mono ${colorClass(p.pnl)}`;
    const pnlPctEl = document.getElementById("kpi-pnl-pct");
    pnlPctEl.textContent = fmtSigned(p.pnl_pct, 2, "%");
    pnlPctEl.className = `kpi-sub mono ${colorClass(p.pnl)}`;

    const tb = document.getElementById("portfolio-tbody");
    if (!p.holdings.length) {
      tb.innerHTML = `<tr><td colspan="8" class="empty-cell">Chưa có cổ phiếu nào. Bấm "+ Thêm mã" để ghi sổ.</td></tr>`;
    } else {
      tb.innerHTML = p.holdings
        .map(
          (h) => `
        <tr onclick="openStock('${h.ticker}')">
          <td class="ticker-cell">${h.ticker}</td>
          <td class="num mono">${fmtInt(h.qty)}</td>
          <td class="num mono">${fmtNum(h.cost, 2)}</td>
          <td class="num mono ${colorClass(h.pct_1d)}">${fmtNum(h.price, 2)} <small>(${fmtSigned(h.pct_1d, 1, "%")})</small></td>
          <td class="num mono ${colorClass(h.pnl)}">${fmtVnd(h.pnl)}<br/><small>${fmtSigned(h.pnl_pct, 2, "%")}</small></td>
          <td class="num mono text-muted">${fmtNum(h.sl, 1)} / ${fmtNum(h.tp, 1)}</td>
          <td><span class="badge ${h.pnl >= 0 ? "badge-emerald" : "badge-amber"}">${h.signal}</span></td>
          <td onclick="event.stopPropagation()">
            <button class="del-btn" title="Xóa mã" onclick="deleteHolding('${h.ticker}')">&times;</button>
          </td>
        </tr>`
        )
        .join("");
    }

    const sigBox = document.getElementById("overview-signals");
    const list = (data.midcap_lights && data.midcap_lights.length ? data.midcap_lights : data.top_signals) || [];
    sigBox.innerHTML = list
      .slice(0, 6)
      .map(
        (s) => `
      <div class="signal-item" onclick="openStock('${s.ticker}')">
        <div>
          <span class="ticker-cell">${s.ticker}</span>
          <span class="text-muted" style="font-size:12px;margin-left:6px">${s.channel_label} · ${s.gtgd_today} tỷ</span>
          <div class="tag-row" style="margin-top:4px">
            ${s.tags.slice(0, 3).map((t) => `<span class="mini-tag ${t.includes("CẢNH BÁO") ? "warn" : ""}">${t}</span>`).join("")}
          </div>
        </div>
        <div class="num">
          <div class="mono ${colorClass(s.pct)}" style="font-weight:700">${fmtNum(s.price, 2)} (${fmtSigned(s.pct, 1, "%")})</div>
          <div class="mono text-muted" style="font-size:11.5px">Điểm ${s.score}/100 · RS ${fmtSigned(s.rs20, 1, "%")}</div>
        </div>
      </div>`
      )
      .join("");
    document.getElementById("last-sync-text").textContent = `Cập nhật lúc ${new Date().toLocaleTimeString("vi-VN")}`;
  } catch (e) {
    showToast("Lỗi tải dữ liệu tổng quan: " + e.message);
  }
}

/* ---------- 2. Shark Order Radar (Tick-by-Tick + CKPro Shark Card) ---------- */
function openSharkCard(block) {
  const modal = document.getElementById("shark-card-modal");
  const card = document.getElementById("shark-card-content");
  const isBuy = block.side === "BUY";
  card.className = `ckpro-card ${isBuy ? "" : "sell"}`;
  const priceVnd = block.price_vnd ? fmtInt(block.price_vnd) : fmtInt(Math.round(block.price * 1000));
  const sweepNote = block.orders_in_sweep > 1 ? ` · Quét ${block.orders_in_sweep} lệnh cùng giây` : "";
  card.innerHTML = `
    <div class="ckpro-header">
      <span class="ckpro-brand-pill">⚡ VN Radar — Lệnh Lớn</span>
      <span class="badge ${block.source === "TICK" ? "badge-emerald" : "badge-muted"}">${block.source === "TICK" ? "LIVE TICK" : "NẾN 1P"}</span>
    </div>
    <div class="ckpro-side-pill">${isBuy ? "↗ LỆNH MUA CHỦ ĐỘNG" : "↘ LỆNH BÁN CHỦ ĐỘNG"}</div>
    <div class="ckpro-symbol-row">
      <span class="ckpro-symbol">${block.ticker}</span>
      <span class="ckpro-exch">${block.exchange || "HOSE"}</span>
    </div>
    <div class="ckpro-sector">${block.sector || "Thị trường VN"}${sweepNote}</div>
    <div class="ckpro-val-label">GIÁ TRỊ LỆNH PHÁT HIỆN</div>
    <div class="ckpro-val-big">${fmtNum(block.value_bn, 2)} TỶ</div>
    <div class="ckpro-stats-box">
      <div class="ckpro-stat-cell">
        <div class="ckpro-stat-lbl">KHỐI LƯỢNG</div>
        <div class="ckpro-stat-val">${fmtInt(block.volume)} <small style="font-size:11px;color:var(--text-muted)">CP</small></div>
      </div>
      <div class="ckpro-stat-cell">
        <div class="ckpro-stat-lbl">GIÁ KHỚP</div>
        <div class="ckpro-stat-val">${priceVnd}</div>
      </div>
      <div class="ckpro-stat-cell">
        <div class="ckpro-stat-lbl">THỜI GIAN</div>
        <div class="ckpro-stat-val time">${block.time}</div>
      </div>
      <div class="ckpro-stat-cell">
        <div class="ckpro-stat-lbl">PHIÊN GD</div>
        <div class="ckpro-stat-val">${block.date}</div>
      </div>
    </div>
    <div class="ckpro-actions">
      <button class="btn btn-sm btn-primary" onclick="closeSharkCard(); openStock('${block.ticker}')">Mở Chart & 5HT</button>
      <button class="btn btn-sm btn-ghost" onclick="closeSharkCard(); switchTab('investors','${block.ticker}')">Soi Ngoại/TD</button>
      <button class="btn btn-sm btn-ghost" onclick="closeSharkCard()">Đóng</button>
    </div>
  `;
  modal.classList.remove("hidden");
}

function closeSharkCard() {
  document.getElementById("shark-card-modal").classList.add("hidden");
}

async function loadRadar(extraTicker = "") {
  try {
    const minVal = document.getElementById("radar-filter-threshold")?.value || "0";
    const params = new URLSearchParams();
    if (extraTicker) params.set("ticker", extraTicker);
    if (minVal && minVal !== "0") params.set("min_val_m", minVal);
    const qs = params.toString() ? `?${params.toString()}` : "";
    const data = await apiGet(`/api/radar${qs}`);
    updateSessionBadge(data.market_status);
    checkNewSharkAlerts(data.blocks);
    state.radarData = data;
    document.getElementById("radar-updated").textContent = `Quét lúc ${data.updated_at}`;
    const sub = document.getElementById("radar-mode-sub");
    if (sub) {
      sub.textContent = data.mode === "TICK_LIVE"
        ? `● Đang bắt khớp lệnh từng giây (Vietcap/SSI) · Quét ${data.scanned_tickers} mã`
        : `○ Ngoài giờ khớp lệnh — hiển thị dữ liệu phiên gần nhất (${data.scanned_tickers} mã)`;
    }
    renderRadarTables();
  } catch (e) {
    showToast("Lỗi tải Radar lệnh lớn: " + e.message);
  }
}

function renderRadarTables() {
  if (!state.radarData) return;
  const fSym = document.getElementById("radar-filter-ticker").value.trim().toUpperCase();
  const fSide = document.getElementById("radar-filter-side").value;
  const blocks = (state.radarData.blocks || []).filter((b) => {
    if (fSym && !b.ticker.includes(fSym)) return false;
    if (fSide !== "ALL" && b.side !== fSide) return false;
    return true;
  });

  // Render Top 3 CKPro Spotlight Cards
  const spotGrid = document.getElementById("shark-spotlight-grid");
  if (spotGrid) {
    const top3 = [...blocks].sort((a, b) => b.value_bn - a.value_bn).slice(0, 3);
    if (!top3.length) {
      spotGrid.innerHTML = "";
    } else {
      spotGrid.innerHTML = top3
        .map((b, idx) => {
          const isBuy = b.side === "BUY";
          const priceVnd = b.price_vnd ? fmtInt(b.price_vnd) : fmtInt(Math.round(b.price * 1000));
          return `
          <div class="ckpro-mini ${isBuy ? "" : "sell"}" data-spot-idx="${idx}">
            <div class="ckpro-mini-top">
              <span class="badge ${isBuy ? "badge-emerald" : "badge-crimson"}">${isBuy ? "↗ MUA CHỦ ĐỘNG" : "↘ BÁN CHỦ ĐỘNG"}</span>
              <span class="mono text-amber" style="font-size:12px;font-weight:700">${b.time}</span>
            </div>
            <div style="display:flex;align-items:baseline;justify-content:space-between">
              <div>
                <span class="ticker-cell" style="font-size:22px">${b.ticker}</span>
                <span class="text-muted" style="font-size:11.5px;margin-left:5px">${b.exchange || "HOSE"} · ${b.sector}</span>
              </div>
              <div class="ckpro-mini-val ${isBuy ? "text-emerald" : "text-crimson"}">${fmtNum(b.value_bn, 2)} TỶ</div>
            </div>
            <div class="ckpro-mini-meta mono">
              <div><span class="text-muted">KL:</span> <strong>${fmtInt(b.volume)}</strong></div>
              <div><span class="text-muted">Giá:</span> <strong>${priceVnd}</strong></div>
            </div>
          </div>`;
        })
        .join("");
      spotGrid.querySelectorAll(".ckpro-mini").forEach((el) => {
        el.addEventListener("click", () => openSharkCard(top3[Number(el.dataset.spotIdx)]));
      });
    }
  }

  const tb = document.getElementById("radar-blocks-tbody");
  if (!blocks.length) {
    tb.innerHTML = `<tr><td colspan="8" class="empty-cell">Chưa có lệnh lớn nào vượt ngưỡng lọc trong phiên này. Thử giảm ngưỡng lọc xuống ≥ 300 triệu.</td></tr>`;
  } else {
    tb.innerHTML = blocks
      .map(
        (b, idx) => `
      <tr data-block-idx="${idx}">
        <td class="mono text-amber" style="font-weight:600">${b.time}</td>
        <td class="ticker-cell">${b.ticker}</td>
        <td><span class="badge ${b.side === "BUY" ? "badge-emerald" : "badge-crimson"}">${b.side === "BUY" ? "MUA CĐ" : "BÁN CĐ"}</span></td>
        <td class="num mono">${fmtNum(b.price, 2)}</td>
        <td class="num mono">${fmtInt(b.volume)}</td>
        <td class="num mono ${b.side === "BUY" ? "text-emerald" : "text-crimson"}" style="font-weight:700">${fmtNum(b.value_bn, 2)} tỷ</td>
        <td class="num mono">${b.active_buy_pct}%</td>
        <td><span class="badge ${b.above_vwap ? "badge-emerald" : "badge-muted"}">${b.above_vwap ? "Trên VWAP" : "Dưới VWAP"}</span></td>
      </tr>`
      )
      .join("");
    tb.querySelectorAll("tr[data-block-idx]").forEach((tr) => {
      tr.addEventListener("click", () => openSharkCard(blocks[Number(tr.dataset.blockIdx)]));
    });
  }

  const sumBox = document.getElementById("radar-summary-list");
  sumBox.innerHTML = (state.radarData.summaries || [])
    .slice(0, 18)
    .map(
      (s) => `
    <div class="shark-card" onclick="openStock('${s.ticker}')">
      <div class="pulse-row">
        <span class="ticker-cell">${s.ticker} <small class="text-muted">${fmtNum(s.last_price, 2)}</small></span>
        <span class="mono ${colorClass(s.shark_net_bn)}" style="font-weight:700">${fmtSigned(s.shark_net_bn, 2, " tỷ")}</span>
      </div>
      <div class="pulse-row small text-muted">
        <span>Mua CĐ: <strong class="${s.active_buy_pct >= 55 ? "text-emerald" : "text-crimson"}">${s.active_buy_pct}%</strong></span>
        <span class="mono">VWAP ${fmtNum(s.vwap, 2)} · POC ${fmtNum(s.poc, 2)}</span>
      </div>
      <div class="bar-track"><div class="bar-fill" style="width:${Math.min(100, Math.max(5, s.active_buy_pct))}%"></div></div>
    </div>`
    )
    .join("");
}

/* ---------- 3. Liquidity & 5-Layer Scanner ---------- */
async function loadScanner(mode = "all") {
  state.scannerMode = mode;
  document.querySelectorAll("#scanner-pills .pill").forEach((p) => p.classList.toggle("active", p.dataset.mode === mode));
  const tb = document.getElementById("scanner-tbody");
  tb.innerHTML = `<tr><td colspan="11" class="empty-cell">Đang lọc dữ liệu toàn sàn...</td></tr>`;
  try {
    const data = await apiGet(`/api/scanner?mode=${encodeURIComponent(mode)}`);
    if (!data.items.length) {
      tb.innerHTML = `<tr><td colspan="11" class="empty-cell">Hiện không có mã nào thỏa bộ lọc này.</td></tr>`;
      return;
    }
    tb.innerHTML = data.items
      .map(
        (r) => `
      <tr onclick="openStock('${r.ticker}')">
        <td class="ticker-cell">${r.ticker}</td>
        <td class="text-muted">${r.sector}</td>
        <td class="num mono">${fmtNum(r.price, 2)}</td>
        <td class="num mono ${colorClass(r.pct)}" style="font-weight:600">${fmtSigned(r.pct, 2, "%")}</td>
        <td class="num mono">${fmtNum(r.gtgd_today, 1)}</td>
        <td class="num mono ${r.vol_vs_tb10_pct >= 30 ? "text-emerald" : "text-muted"}">${fmtSigned(r.vol_vs_tb10_pct, 0, "%")} (${r.vol_ratio}x)</td>
        <td><span class="badge ${r.channel === "FULL_SEPA" || r.channel === "UPPER_CH" ? "badge-emerald" : "badge-muted"}">${r.channel_label}</span> <small class="text-muted">${r.stage_label}</small></td>
        <td class="num mono ${colorClass(r.rs20)}">${fmtSigned(r.rs20, 1, "%")}</td>
        <td class="num mono ${r.rsi14 > 73 ? "text-crimson" : ""}">${r.rsi14}</td>
        <td class="num mono" style="font-weight:700">${r.score}</td>
        <td>
          <div class="tag-row">
            <span class="badge ${r.signal_code === "BUY" ? "badge-emerald" : r.signal_code === "WATCH" ? "badge-amber" : r.signal_code === "AVOID" ? "badge-crimson" : "badge-muted"}">${r.signal}</span>
            ${r.tags.slice(0, 2).map((t) => `<span class="mini-tag ${t.includes("CẢNH BÁO") ? "warn" : ""}">${t}</span>`).join("")}
          </div>
        </td>
      </tr>`
      )
      .join("");
  } catch (e) {
    showToast("Lỗi chạy bộ lọc: " + e.message);
  }
}

/* ---------- 4. Investor Breakdown ---------- */
async function loadInvestors(symbol) {
  const sym = (symbol || "HPG").toUpperCase().trim();
  document.getElementById("inv-ticker-input").value = sym;
  document.getElementById("inv-shark-box").innerHTML = `<div class="empty-cell">Đang bóc tách lệnh ${sym}...</div>`;
  document.getElementById("inv-nn-box").innerHTML = `<div class="empty-cell">Đang tải Khối ngoại ${sym}...</div>`;
  document.getElementById("inv-td-box").innerHTML = `<div class="empty-cell">Đang tải Tự doanh ${sym}...</div>`;
  try {
    const data = await apiGet(`/api/stock/${sym}`);
    const tech = data.technical || {};
    const intra = data.intraday || {};
    const fund = data.fundamentals || {};

    document.getElementById("inv-header-strip").innerHTML = `
      <div>
        <span class="ticker-cell" style="font-size:18px">${sym}</span>
        <span class="text-secondary" style="margin-left:8px">${fund.name_vi || ""}</span>
      </div>
      <div class="mono">
        Giá: <strong class="${colorClass(tech.pct)}">${fmtNum(tech.price, 2)} (${fmtSigned(tech.pct, 2, "%")})</strong> ·
        VWAP: <strong>${fmtNum(intra.vwap, 2)}</strong> · POC: <strong>${fmtNum(intra.poc, 2)}</strong>
      </div>`;

    document.getElementById("inv-session-date").textContent = intra.session_date || "--";
    document.getElementById("inv-shark-box").innerHTML = `
      <div class="flow-row"><span>Ngưỡng lệnh Cá mập</span><strong class="mono">≥ ${intra.threshold_m || 300} triệu/phút</strong></div>
      <div class="flow-row"><span>Mua chủ động toàn phiên</span><strong class="mono text-emerald">${intra.active_buy_pct || 50}%</strong></div>
      <div class="flow-row"><span>Cá mập Mua / Bán</span><strong class="mono">${fmtNum(intra.shark_buy_bn, 2)} / ${fmtNum(intra.shark_sell_bn, 2)} tỷ</strong></div>
      <div class="flow-row"><span>Cá mập Ròng</span><strong class="mono ${colorClass(intra.shark_net_bn)}">${fmtSigned(intra.shark_net_bn, 2, " tỷ")}</strong></div>
      <div class="flow-row"><span>Nhỏ lẻ Ròng</span><strong class="mono ${colorClass(intra.retail_net_bn)}">${fmtSigned(intra.retail_net_bn, 2, " tỷ")}</strong></div>
      <div class="bar-track" style="height:10px;margin-top:8px"><div class="bar-fill" style="width:${intra.active_buy_pct || 50}%"></div></div>
    `;

    const nn = data.foreign_history || [];
    const nnSum = nn.reduce((a, b) => a + (b.net_val_bn || 0), 0);
    document.getElementById("inv-nn-sum").textContent = `7p: ${fmtSigned(nnSum, 1, " tỷ")}`;
    document.getElementById("inv-nn-box").innerHTML = nn.length
      ? nn.map((r) => `<div class="flow-row"><span class="mono text-muted">${r.date}</span><span class="mono text-muted">M ${r.buy_val_bn} / B ${r.sell_val_bn}</span><strong class="mono ${colorClass(r.net_val_bn)}">${fmtSigned(r.net_val_bn, 2, " tỷ")}</strong></div>`).join("")
      : `<div class="empty-cell">Chưa có dữ liệu Khối ngoại gần đây.</div>`;

    const td = data.prop_history || [];
    const tdSum = td.reduce((a, b) => a + (b.net_val_bn || 0), 0);
    document.getElementById("inv-td-sum").textContent = `7p: ${fmtSigned(tdSum, 1, " tỷ")}`;
    document.getElementById("inv-td-box").innerHTML = td.length
      ? td.map((r) => `<div class="flow-row"><span class="mono text-muted">${r.date}</span><span class="mono text-muted">M ${r.buy_val_bn} / B ${r.sell_val_bn}</span><strong class="mono ${colorClass(r.net_val_bn)}">${fmtSigned(r.net_val_bn, 2, " tỷ")}</strong></div>`).join("")
      : `<div class="empty-cell">Chưa có dữ liệu Tự doanh cho mã này.</div>`;
  } catch (e) {
    showToast("Lỗi phân tích dòng tiền: " + e.message);
  }
}

/* ---------- 5. Sector Ranking ---------- */
async function loadSectors() {
  const grid = document.getElementById("sector-grid");
  try {
    const data = await apiGet("/api/sectors");
    grid.innerHTML = (data.sectors || [])
      .map(
        (s, idx) => `
      <div class="sector-card">
        <div class="sector-top">
          <div>
            <div style="font-weight:700;font-size:15px">#${idx + 1} ${s.sector}</div>
            <div class="text-muted" style="font-size:12px">${s.count} mã · <span class="text-emerald">${s.up} tăng</span> / <span class="text-crimson">${s.down} giảm</span> · GTGD ${fmtNum(s.total_gtgd_bn, 0)} tỷ</div>
          </div>
          <div class="num">
            <div class="mono ${colorClass(s.avg_rs20)}" style="font-weight:700;font-size:16px">RS20 ${fmtSigned(s.avg_rs20, 1, "%")}</div>
            <div class="mono ${colorClass(s.avg_pct)}" style="font-size:12px">TB phiên: ${fmtSigned(s.avg_pct, 2, "%")}</div>
          </div>
        </div>
        <div class="bar-track"><div class="bar-fill" style="width:${Math.min(100, Math.max(10, s.avg_score))}%"></div></div>
        <div class="sector-tickers">
          ${s.top_tickers
            .map(
              (t) => `<button class="chip" onclick="openStock('${t.ticker}')">${t.ticker} <span class="${colorClass(t.pct)}">${fmtSigned(t.pct, 1, "%")}</span></button>`
            )
            .join("")}
        </div>
      </div>`
      )
      .join("");
  } catch (e) {
    showToast("Lỗi tải xếp hạng ngành: " + e.message);
  }
}

/* ---------- 6. TradingView Chart & 5 Legends Scorecard ---------- */
async function loadChartAndScorecard(symbol, tf = "1D") {
  const sym = (symbol || "PC1").toUpperCase().trim();
  state.currentSymbol = sym;
  state.currentTf = tf;
  document.getElementById("chart-ticker-input").value = sym;
  document.getElementById("chart-symbol-title").textContent = sym;
  document.querySelectorAll("#tf-group .tf-btn").forEach((b) => b.classList.toggle("active", b.dataset.tf === tf));

  try {
    const [chartData, detail] = await Promise.all([
      apiGet(`/api/chart/${sym}?tf=${encodeURIComponent(tf)}`),
      apiGet(`/api/stock/${sym}`),
    ]);
    renderTVChart(chartData);
    renderScorecard(detail);
  } catch (e) {
    showToast("Lỗi tải biểu đồ " + sym + ": " + e.message);
  }
}

function renderTVChart(chartData) {
  const container = document.getElementById("tv-chart-container");
  container.innerHTML = "";
  if (!chartData.candles || !chartData.candles.length) {
    container.innerHTML = `<div class="empty-cell">Không có dữ liệu nến cho khung thời gian này.</div>`;
    return;
  }

  const chart = LightweightCharts.createChart(container, {
    width: container.clientWidth,
    height: 470,
    layout: { background: { type: "solid", color: "#0a120e" }, textColor: "#9eb8aa", fontFamily: "JetBrains Mono, monospace" },
    grid: { vertLines: { color: "rgba(27, 49, 38, 0.45)" }, horzLines: { color: "rgba(27, 49, 38, 0.45)" } },
    crosshair: { mode: LightweightCharts.CrosshairMode.Normal },
    rightPriceScale: { borderColor: "#1b3126" },
    timeScale: { borderColor: "#1b3126", timeVisible: chartData.tf !== "1D" },
  });

  const candleSeries = chart.addCandlestickSeries({
    upColor: "#22c55e",
    downColor: "#ef4444",
    borderUpColor: "#22c55e",
    borderDownColor: "#ef4444",
    wickUpColor: "#22c55e",
    wickDownColor: "#ef4444",
  });
  candleSeries.setData(chartData.candles);

  const volSeries = chart.addHistogramSeries({
    priceFormat: { type: "volume" },
    priceScaleId: "",
  });
  volSeries.priceScale().applyOptions({ scaleMargins: { top: 0.78, bottom: 0 } });
  volSeries.setData(
    chartData.candles.map((c) => ({
      time: c.time,
      value: c.volume,
      color: c.close >= c.open ? "rgba(34, 197, 94, 0.34)" : "rgba(239, 68, 68, 0.34)",
    }))
  );

  if (chartData.ma20.length) {
    const s20 = chart.addLineSeries({ color: "#f59e0b", lineWidth: 1.6, priceLineVisible: false });
    s20.setData(chartData.ma20);
  }
  if (chartData.ma50.length) {
    const s50 = chart.addLineSeries({ color: "#38bdf8", lineWidth: 1.6, priceLineVisible: false });
    s50.setData(chartData.ma50);
  }
  if (chartData.vwap.length) {
    const sv = chart.addLineSeries({ color: "#c084fc", lineWidth: 1.4, lineStyle: 2, priceLineVisible: false });
    sv.setData(chartData.vwap);
  }

  chart.timeScale().fitContent();
  state.chart = chart;
  const ro = new ResizeObserver(() => chart.applyOptions({ width: container.clientWidth }));
  ro.observe(container);
}

function renderScorecard(detail) {
  const t = detail.technical || {};
  const intra = detail.intraday || {};
  const priceEl = document.getElementById("chart-price-big");
  priceEl.textContent = `${fmtNum(t.price, 2)} (${fmtSigned(t.pct, 2, "%")})`;
  priceEl.className = `mono chart-price-big ${colorClass(t.pct)}`;

  const badge = document.getElementById("chart-signal-badge");
  badge.textContent = `${t.signal || "--"} · ${t.score || 0}/100`;
  badge.className = `badge ${t.signal_code === "BUY" ? "badge-emerald" : t.signal_code === "WATCH" ? "badge-amber" : t.signal_code === "AVOID" ? "badge-crimson" : "badge-muted"}`;

  document.getElementById("chart-vwap-info").textContent =
    `VWAP phiên: ${fmtNum(intra.vwap, 2)} · POC: ${fmtNum(intra.poc, 2)} · Mua CĐ: ${intra.active_buy_pct || 50}%`;

  document.getElementById("scorecard-body").innerHTML = `
    <div class="sc-box">
      <div class="sc-row"><span class="text-muted">Weinstein 4 Giai đoạn</span><strong>${t.stage_label || "--"}</strong></div>
      <div class="sc-row"><span class="text-muted">Minervini Kênh giá</span><strong class="${t.channel === "FULL_SEPA" || t.channel === "UPPER_CH" ? "text-emerald" : "text-amber"}">${t.channel_label || "--"}</strong></div>
      <div class="sc-row"><span class="text-muted">RS 20p / 60p vs VN-Index</span><strong class="mono ${colorClass(t.rs20)}">${fmtSigned(t.rs20, 1, "%")} / ${fmtSigned(t.rs60, 1, "%")}</strong></div>
      <div class="sc-row"><span class="text-muted">Vol phiên vs TB10</span><strong class="mono">${fmtSigned(t.vol_vs_tb10_pct, 0, "%")} (${t.vol_ratio}x)</strong></div>
      <div class="sc-row"><span class="text-muted">RSI14 / MFI14</span><strong class="mono">${t.rsi14} / ${t.mfi14}</strong></div>
      <div class="sc-row"><span class="text-muted">Độ siết nền 5 phiên</span><strong class="mono">${t.tight5}%</strong></div>
    </div>

    <div class="sc-box">
      <div style="font-weight:600;margin-bottom:6px">Kế hoạch T+ & Quản trị Rủi ro</div>
      <div class="sc-row"><span class="text-muted">Điểm cắt lỗ (SL)</span><strong class="mono text-crimson">${fmtNum(t.sl, 2)} (-${t.risk_pct}%)</strong></div>
      <div class="sc-row"><span class="text-muted">Mục tiêu gần (TP)</span><strong class="mono text-emerald">${fmtNum(t.tp, 2)} (+${t.reward_pct}%)</strong></div>
      <div class="sc-row"><span class="text-muted">Tỷ lệ Lợi nhuận / Rủi ro (R:R)</span><strong class="mono ${t.rr >= 1.8 ? "text-emerald" : "text-amber"}">${t.rr} : 1</strong></div>
      <div class="sc-row"><span class="text-muted">Dòng tiền Cá mập nội phiên</span><strong class="mono ${colorClass(intra.shark_net_bn)}">${fmtSigned(intra.shark_net_bn, 2, " tỷ")}</strong></div>
    </div>

    <div class="sc-box">
      <div style="font-weight:600;margin-bottom:8px">Thẻ nhận diện kỹ thuật</div>
      <div class="tag-row">
        ${(t.tags || []).length ? t.tags.map((x) => `<span class="mini-tag ${x.includes("CẢNH BÁO") ? "warn" : ""}">${x}</span>`).join("") : `<span class="text-muted" style="font-size:12px">Trạng thái đi ngang bình thường</span>`}
      </div>
      <div style="display:flex;gap:8px;margin-top:12px">
        <button class="btn btn-sm btn-ghost" style="flex:1" onclick="switchTab('investors','${t.ticker}')">Soi Ngoại/Tự doanh</button>
        <button class="btn btn-sm btn-ghost" style="flex:1" onclick="switchTab('fundamentals','${t.ticker}')">Xem Cơ bản</button>
      </div>
    </div>
  `;
}

/* ---------- 7. Fundamentals ---------- */
async function loadFundamentals(symbol) {
  const sym = (symbol || "DGC").toUpperCase().trim();
  document.getElementById("fund-ticker-input").value = sym;
  const box = document.getElementById("fund-content");
  box.innerHTML = `<div class="empty-cell">Đang tải hồ sơ doanh nghiệp ${sym}...</div>`;
  try {
    const data = await apiGet(`/api/stock/${sym}`);
    const f = data.fundamentals || {};
    const t = data.technical || {};
    box.innerHTML = `
      <div class="panel">
        <div class="panel-head">
          <div>
            <h2>${sym} — ${f.name_vi || sym}</h2>
            <p class="panel-sub">${f.exchange} · ${f.sector_vi} ${f.industry_vi ? "· " + f.industry_vi : ""}</p>
          </div>
          <div class="num">
            <div class="mono ${colorClass(t.pct)}" style="font-size:20px;font-weight:700">${fmtNum(t.price, 2)} (${fmtSigned(t.pct, 2, "%")})</div>
            <div class="mono text-muted" style="font-size:12px">Vốn hóa: ${fmtInt(f.market_cap_bn)} tỷ đ</div>
          </div>
        </div>
        <div class="fund-grid">
          <div class="kpi-card"><div class="kpi-label">P/E</div><div class="kpi-value mono">${fmtNum(f.pe, 2)}x</div><div class="kpi-sub">Điểm định giá: ${f.valuation_point ?? "--"}/5</div></div>
          <div class="kpi-card"><div class="kpi-label">P/B</div><div class="kpi-value mono">${fmtNum(f.pb, 2)}x</div><div class="kpi-sub">EPS: ${fmtInt(f.eps)} đ</div></div>
          <div class="kpi-card"><div class="kpi-label">ROE / ROA</div><div class="kpi-value mono text-emerald">${fmtNum(f.roe, 1)}%</div><div class="kpi-sub">ROA: ${fmtNum(f.roa, 1)}%</div></div>
          <div class="kpi-card"><div class="kpi-label">Cổ tức / Beta</div><div class="kpi-value mono">${fmtNum(f.div_yield, 2)}%</div><div class="kpi-sub">Beta 5Y: ${fmtNum(f.beta, 2)}</div></div>
          <div class="kpi-card"><div class="kpi-label">Tăng trưởng DT (YoY)</div><div class="kpi-value mono ${colorClass(f.rev_growth_yoy)}">${fmtSigned(f.rev_growth_yoy, 1, "%")}</div><div class="kpi-sub">QoQ: ${fmtSigned(f.rev_growth_qoq, 1, "%")}</div></div>
          <div class="kpi-card"><div class="kpi-label">Tăng trưởng LN (YoY)</div><div class="kpi-value mono ${colorClass(f.ni_growth_yoy)}">${fmtSigned(f.ni_growth_yoy, 1, "%")}</div><div class="kpi-sub">QoQ: ${fmtSigned(f.ni_growth_qoq, 1, "%")}</div></div>
          <div class="kpi-card"><div class="kpi-label">Trần / Tham chiếu / Sàn</div><div class="kpi-value mono" style="font-size:16px"><span class="text-violet">${fmtNum(f.ceiling, 2)}</span> / <span class="text-amber">${fmtNum(f.ref, 2)}</span> / <span class="text-cyan">${fmtNum(f.floor, 2)}</span></div><div class="kpi-sub">Biên độ giao dịch</div></div>
          <div class="kpi-card"><div class="kpi-label">Điểm kỹ thuật 5HT</div><div class="kpi-value mono">${t.score || "--"}/100</div><div class="kpi-sub">${t.signal || "--"}</div></div>
        </div>
        ${f.business_overview ? `<div style="margin-top:16px;padding:14px;background:var(--bg-surface-2);border:1px solid var(--border);border-radius:10px;color:var(--text-secondary);font-size:13px;line-height:1.6"><strong style="color:#fff">Tổng quan doanh nghiệp:</strong> ${f.business_overview}</div>` : ""}
      </div>`;
  } catch (e) {
    box.innerHTML = `<div class="empty-cell">Không tải được dữ liệu cơ bản cho mã ${sym}.</div>`;
  }
}

/* ---------- Portfolio CRUD + Cloud LocalStorage Sync ---------- */
const LS_PORT_KEY = "vn_radar_portfolio_v1";

function savePortfolioBackup(enriched) {
  try {
    const slim = {
      cash: enriched.cash,
      watchlist: enriched.watchlist || [],
      holdings: (enriched.holdings || []).map((h) => ({
        ticker: h.ticker,
        qty: h.qty,
        cost: h.cost,
        sl: h.sl,
        tp: h.tp,
        note: h.note || "",
      })),
    };
    localStorage.setItem(LS_PORT_KEY, JSON.stringify(slim));
  } catch (_) {}
}

async function restorePortfolioFromLocalIfNeeded() {
  try {
    const raw = localStorage.getItem(LS_PORT_KEY);
    if (!raw) return;
    const saved = JSON.parse(raw);
    if (saved && Array.isArray(saved.holdings)) {
      await fetch("/api/portfolio/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(saved),
      });
    }
  } catch (_) {}
}

async function deleteHolding(ticker) {
  if (!confirm(`Xóa mã ${ticker} khỏi danh mục theo dõi?`)) return;
  const r = await fetch(`/api/portfolio/holding/${ticker}`, { method: "DELETE" });
  if (r.ok) savePortfolioBackup(await r.json());
  showToast(`Đã xóa ${ticker} khỏi sổ danh mục.`);
  loadOverview();
}

function openHoldingModal() {
  document.getElementById("holding-modal").classList.remove("hidden");
}
function closeHoldingModal() {
  document.getElementById("holding-modal").classList.add("hidden");
}

/* ---------- Wire Events ---------- */
document.addEventListener("DOMContentLoaded", () => {
  initConstellation();

  document.querySelectorAll(".nav-item").forEach((b) => b.addEventListener("click", () => switchTab(b.dataset.tab)));
  document.querySelectorAll("[data-jump]").forEach((el) => el.addEventListener("click", () => switchTab(el.dataset.jump)));
  document.querySelectorAll("#quick-chips .chip").forEach((c) => c.addEventListener("click", () => openStock(c.dataset.sym)));

  document.getElementById("mobile-menu-btn").addEventListener("click", () => document.getElementById("sidebar").classList.toggle("open"));

  document.getElementById("global-search").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.target.value.trim()) {
      openStock(e.target.value.trim());
      e.target.value = "";
    }
  });

  document.getElementById("btn-refresh").addEventListener("click", () => {
    showToast("Đang làm mới dữ liệu trực tiếp...");
    switchTab(state.activeTab);
  });

  const startSmartLoop = () => {
    clearInterval(state.autoTimer);
    state.autoTimer = setInterval(() => {
      const toggle = document.getElementById("auto-refresh-toggle");
      if (!toggle || !toggle.checked) return;
      const st = isVnMarketOpenLocal();
      updateSessionBadge();
      if (!st.open) return; // Tự ngủ hoàn toàn ngoài giờ giao dịch
      if (state.activeTab === "overview") loadOverview();
      else if (state.activeTab === "radar") loadRadar();
      else if (state.activeTab === "chart") loadChartAndScorecard(state.currentSymbol, state.currentTf);
      else if (state.activeTab === "liquidity") loadScanner(state.scannerMode);
      // Background shark alert watch even while viewing overview
      if (state.activeTab !== "radar") {
        apiGet("/api/radar").then((d) => checkNewSharkAlerts(d.blocks)).catch(() => {});
      }
    }, 20000);
  };

  document.getElementById("auto-refresh-toggle").addEventListener("change", (e) => {
    if (e.target.checked) {
      startSmartLoop();
      const st = isVnMarketOpenLocal();
      showToast(st.open ? "Đã bật Live 20s (đang trong phiên)." : "Đã bật Live 20s thông minh — hiện ngoài giờ GD nên đang tự ngủ.");
    } else {
      clearInterval(state.autoTimer);
      showToast("Đã tắt tự động cập nhật.");
    }
  });

  document.getElementById("sound-alert-toggle").addEventListener("change", (e) => {
    state.soundEnabled = e.target.checked;
    showToast(state.soundEnabled ? "Đã bật chuông cảnh báo Cá mập & SL/TP." : "Đã tắt chuông cảnh báo.");
  });

  document.getElementById("btn-test-sound").addEventListener("click", () => {
    const prev = state.soundEnabled;
    state.soundEnabled = true;
    playAlertChime("buy");
    setTimeout(() => playAlertChime("warn"), 550);
    state.soundEnabled = prev;
    showToast("🔊 Đã phát thử chuông: Ting-Tăng (Mua/TP) & Cảnh báo (Bán/SL)!");
  });

  updateSessionBadge();
  startSmartLoop();

  // Radar filters
  document.getElementById("radar-filter-ticker").addEventListener("input", renderRadarTables);
  document.getElementById("radar-filter-side").addEventListener("change", renderRadarTables);
  document.getElementById("radar-filter-threshold").addEventListener("change", () => {
    const sym = document.getElementById("radar-filter-ticker").value.trim();
    loadRadar(sym);
  });
  document.getElementById("btn-reload-radar").addEventListener("click", () => {
    const sym = document.getElementById("radar-filter-ticker").value.trim();
    loadRadar(sym);
  });
  document.getElementById("shark-card-modal").addEventListener("click", (e) => {
    if (e.target.id === "shark-card-modal") closeSharkCard();
  });

  // Scanner pills
  document.querySelectorAll("#scanner-pills .pill").forEach((p) => p.addEventListener("click", () => loadScanner(p.dataset.mode)));

  // Investors
  document.getElementById("btn-load-inv").addEventListener("click", () => loadInvestors(document.getElementById("inv-ticker-input").value));
  document.getElementById("inv-ticker-input").addEventListener("keydown", (e) => { if (e.key === "Enter") loadInvestors(e.target.value); });

  // Chart & TF
  document.getElementById("btn-load-chart").addEventListener("click", () => loadChartAndScorecard(document.getElementById("chart-ticker-input").value, state.currentTf));
  document.getElementById("chart-ticker-input").addEventListener("keydown", (e) => { if (e.key === "Enter") loadChartAndScorecard(e.target.value, state.currentTf); });
  document.querySelectorAll("#tf-group .tf-btn").forEach((b) => b.addEventListener("click", () => loadChartAndScorecard(state.currentSymbol, b.dataset.tf)));

  // Fundamentals
  document.getElementById("btn-load-fund").addEventListener("click", () => loadFundamentals(document.getElementById("fund-ticker-input").value));
  document.getElementById("fund-ticker-input").addEventListener("keydown", (e) => { if (e.key === "Enter") loadFundamentals(e.target.value); });

  // Portfolio modal & cash edit
  document.getElementById("btn-open-holding-modal").addEventListener("click", openHoldingModal);
  document.getElementById("btn-add-holding-2").addEventListener("click", openHoldingModal);
  document.getElementById("close-holding-modal").addEventListener("click", closeHoldingModal);
  document.getElementById("cancel-holding-modal").addEventListener("click", closeHoldingModal);

  document.getElementById("holding-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const payload = {
      ticker: document.getElementById("f-ticker").value.trim().toUpperCase(),
      qty: parseInt(document.getElementById("f-qty").value, 10),
      cost: parseFloat(document.getElementById("f-cost").value),
      sl: document.getElementById("f-sl").value ? parseFloat(document.getElementById("f-sl").value) : null,
      tp: document.getElementById("f-tp").value ? parseFloat(document.getElementById("f-tp").value) : null,
      note: document.getElementById("f-note").value.trim(),
    };
    const r = await fetch("/api/portfolio/holding", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (r.ok) {
      savePortfolioBackup(await r.json());
      closeHoldingModal();
      e.target.reset();
      showToast(`Đã lưu ${payload.ticker} vào danh mục!`);
      loadOverview();
    } else {
      showToast("Không lưu được lệnh — kiểm tra lại số liệu.");
    }
  });

  document.getElementById("btn-edit-cash").addEventListener("click", async () => {
    const val = prompt("Nhập số dư tiền mặt mới (VND, ví dụ: 48400000):", "48400000");
    if (val === null) return;
    const num = parseFloat(val.replace(/[^\d.]/g, ""));
    if (isNaN(num)) return;
    const r = await fetch("/api/portfolio/cash", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cash: num }),
    });
    if (r.ok) savePortfolioBackup(await r.json());
    showToast("Đã cập nhật số dư tiền mặt!");
    loadOverview();
  });

  // Initial load (restore local backup first if cloud container slept)
  restorePortfolioFromLocalIfNeeded().finally(() => loadOverview());
});

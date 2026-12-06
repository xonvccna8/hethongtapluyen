/* RehabBoard AI — giao diện web */
"use strict";

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
const sd = (a) => { const m = avg(a); return a.length ? Math.sqrt(avg(a.map((x) => (x - m) ** 2))) : 0; };

const S = {
  frame: null, status: {}, settings: null, patients: [], pid: null, sessions: [], ai: [],
  evListeners: new Set(), frames: 0, chat: {},
};

const FINGERS = ["Ngón cái", "Ngón trỏ", "Ngón giữa", "Ngón áp út", "Ngón út"];
const LED_COLORS = ["#f2c230", "#2f6fe0", "#e23b3b", "#2fae4a"];

const EX = {
  finger: { n: 1, key: "finger", title: "Nhấn từng ngón", ico: "☝️", c: "var(--ex1)", desc: "Đo lực và khả năng điều khiển từng ngón." },
  grip: { n: 2, key: "grip", title: "Bóp tay", ico: "✊", c: "var(--ex2)", desc: "Đo lực nắm tổng thể của bàn tay." },
  holes: { n: 3, key: "holes", title: "9 lỗ", ico: "🎯", c: "var(--ex3)", desc: "Cắm chốt (hoặc chạm ngón) lần lượt vào 9 lỗ — tập vận động tinh và phối hợp ngón tay." },
  rotate: { n: 4, key: "rotate", title: "Xoay núm", ico: "🎛️", c: "var(--ex4)", desc: "Tập cổ tay và khả năng phối hợp." },
  slider: { n: 5, key: "slider", title: "Thanh trượt", ico: "🎚️", c: "var(--ex5)", desc: "Luyện kiểm soát chuyển động." },
  game: { n: 6, key: "game", title: "Game phục hồi", ico: "🎮", c: "var(--ex6)", desc: "Tăng hứng thú khi luyện tập — phản xạ 4 nút." },
};
const ACTIVE_EX = ["finger", "grip", "holes", "rotate", "slider", "game"];

// ------------------------------------------------------------------ tiện ích
function toast(msg, ms = 2600) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove("show"), ms);
}

// ------------------------------------------------------------------ lưu trữ trên thiết bị (localStorage)
// Web chạy tĩnh trên Vercel: hồ sơ, buổi tập, phân tích AI lưu ngay trên trình duyệt của máy đang dùng.
// Muốn chuyển sang máy khác: Cài đặt → Sao lưu (tải file .json) rồi Khôi phục trên máy kia.
const DB_KEY = "rb_db_v1", SET_KEY = "rb_settings_v1";
const DEFAULT_SETTINGS = { counts_per_kg: [null, null, null, null, null, null], target_finger_counts: 8000, target_grip_counts: 60000, ai_code: "" };
function loadJSON(k, def) { try { return { ...def, ...(JSON.parse(localStorage.getItem(k)) || {}) }; } catch { return { ...def }; } }
let DB = loadJSON(DB_KEY, { patients: [], sessions: [], ai: [], nextId: 1 });
let SETTINGS = loadJSON(SET_KEY, DEFAULT_SETTINGS);
function saveDB() { localStorage.setItem(DB_KEY, JSON.stringify(DB)); }
function saveSettings() { localStorage.setItem(SET_KEY, JSON.stringify(SETTINGS)); }
const newId = () => DB.nextId++;
const now = () => Date.now() / 1000;
const clone = (x) => JSON.parse(JSON.stringify(x));

function patientContext(pid, limit) {
  const p = DB.patients.find((x) => x.id === pid);
  if (!p) throw new Error("Không tìm thấy người tập");
  const ss = DB.sessions.filter((s) => s.patient_id === pid).sort((a, b) => a.started - b.started).slice(-limit);
  return {
    nguoi_tap: { ten: p.name, nam_sinh: p.birth_year, gioi_tinh: p.gender, tay_tap: p.hand === "trai" ? "trái" : "phải", chan_doan: p.diagnosis, ghi_chu: p.notes },
    don_vi_luc: allCalibrated() ? "kg" : "tương đối (số đếm HX711 / 1000, chưa hiệu chuẩn)",
    buoi_tap: ss.map((s) => ({ bai_tap: s.exercise, ngay: fmtDate(s.started) + "/" + new Date(s.started * 1000).getFullYear(), diem: s.score, so_lieu: s.metrics })),
    ca_nhan_hoa: boiCanhCaNhanHoa(pid),
  };
}

/** gọi hàm AI trên Vercel (giữ OpenAI API key bên máy chủ) */
async function aiCall(body) {
  if (!navigator.onLine) throw new Error("Đang ngoại tuyến — Trợ lý AI cần Internet. Bạn vẫn tập và lưu kết quả bình thường; có mạng lại thì bấm phân tích.");
  let r;
  try {
    r = await fetch("/api/ai", { method: "POST", headers: { "Content-Type": "application/json", "X-AI-Code": SETTINGS.ai_code || "" }, body: JSON.stringify(body) });
  } catch { throw new Error("Không gọi được trợ lý AI (kiểm tra Internet)"); }
  let data = null;
  try { data = await r.json(); } catch { /* bỏ qua */ }
  if (r.status === 404) throw new Error("Trợ lý AI chỉ chạy trên trang Vercel (hàm /api/ai)");
  if (!r.ok) throw new Error((data && data.error) || `Lỗi AI ${r.status}`);
  return data;
}

/** "API" cũ giờ chạy ngay trên trình duyệt: giữ nguyên các lời gọi trong phần còn lại của web */
async function api(path, opts = {}) {
  const m = (opts.method || (opts.body !== undefined ? "POST" : "GET")).toUpperCase();
  const b = opts.body || {};
  let x;
  if (path === "/api/status") return { ...S.status, ai_ready: !!SETTINGS.ai_code, model: S.aiModel || "gpt-5.4-mini", ...SETTINGS };
  if (path === "/api/settings") {
    if (m === "GET") return clone(SETTINGS);
    for (const k of Object.keys(DEFAULT_SETTINGS)) if (k in b) SETTINGS[k] = b[k];
    saveSettings(); S.settings = clone(SETTINGS); return { ok: true };
  }
  if (path === "/api/cmd") return { ok: await BOARD.send(String(b.cmd || "")) };
  if (path === "/api/patients") {
    if (m === "GET") return DB.patients.map((p) => { const ss = DB.sessions.filter((s) => s.patient_id === p.id); return { ...p, n_sessions: ss.length, last_session: ss.length ? Math.max(...ss.map((s) => s.started)) : null }; }).sort((a, c) => a.name.localeCompare(c.name, "vi"));
    if (!String(b.name || "").trim()) throw new Error("Cần nhập tên");
    const p = { id: newId(), name: String(b.name).trim(), birth_year: Number(b.birth_year) || null, gender: b.gender || "", hand: b.hand || "phai", diagnosis: b.diagnosis || "", notes: b.notes || "", created: now() };
    DB.patients.push(p); saveDB(); return { id: p.id };
  }
  if ((x = path.match(/^\/api\/patients\/(\d+)$/))) {
    const id = Number(x[1]);
    if (m === "DELETE") { DB.patients = DB.patients.filter((p) => p.id !== id); DB.sessions = DB.sessions.filter((s) => s.patient_id !== id); DB.ai = DB.ai.filter((r) => r.patient_id !== id); saveDB(); return { ok: true }; }
    const p = DB.patients.find((q) => q.id === id); if (!p) throw new Error("Không tìm thấy người tập");
    Object.assign(p, { name: String(b.name || p.name).trim(), birth_year: Number(b.birth_year) || null, gender: b.gender || "", hand: b.hand || "phai", diagnosis: b.diagnosis || "", notes: b.notes || "" });
    saveDB(); return { ok: true };
  }
  if ((x = path.match(/^\/api\/patients\/(\d+)\/sessions$/))) return clone(DB.sessions.filter((s) => s.patient_id === Number(x[1])).sort((a, c) => a.started - c.started));
  if ((x = path.match(/^\/api\/patients\/(\d+)\/ai$/))) return clone(DB.ai.filter((r) => r.patient_id === Number(x[1])).sort((a, c) => c.created - a.created).slice(0, 30));
  if (path === "/api/sessions") {
    if (!b.patient_id) throw new Error("Chưa chọn người tập");
    const s = { id: newId(), patient_id: Number(b.patient_id), exercise: b.exercise, started: b.started || now(), ended: b.ended || now(), score: b.score, metrics: b.metrics || {}, demo: 0 };
    DB.sessions.push(s); saveDB(); return { id: s.id };
  }
  if ((x = path.match(/^\/api\/sessions\/(\d+)$/))) { DB.sessions = DB.sessions.filter((s) => s.id !== Number(x[1])); saveDB(); return { ok: true }; }
  if (path === "/api/ai/analyze") {
    const ctx = patientContext(Number(b.patient_id), 40);
    if (!ctx.buoi_tap.length) throw new Error("Người tập chưa có buổi tập nào để phân tích");
    const r = await aiCall({ kind: "analyze", context: ctx });
    S.aiModel = r.model;
    const rep = { id: newId(), patient_id: Number(b.patient_id), created: now(), model: r.model, kind: "phan_tich", question: null, text: r.text };
    DB.ai.push(rep); saveDB(); return rep;
  }
  if (path === "/api/ai/chat") {
    const ctx = patientContext(Number(b.patient_id), 20);
    const msgs = (b.messages || []).filter((q) => q.role === "user" || q.role === "assistant").slice(-12);
    const r = await aiCall({ kind: "chat", context: ctx, messages: msgs });
    S.aiModel = r.model;
    DB.ai.push({ id: newId(), patient_id: Number(b.patient_id), created: now(), model: r.model, kind: "hoi_dap", question: msgs.at(-1)?.content, text: r.text }); saveDB();
    return r;
  }
  throw new Error("Không hỗ trợ: " + path);
}

const cmd = (c) => BOARD.send(c);

function fingerNames() {
  const p = S.patients.find((x) => x.id === S.pid);
  return p && p.hand === "trai" ? [...FINGERS].reverse() : FINGERS;
}
function chName(i) { return i === 5 ? "Bóp tay" : `${fingerNames()[i]}`; }

function forceOf(frame, ch) {
  const v = frame && frame.f ? frame.f[ch] : null;
  return v == null ? 0 : Math.abs(v);
}
// nhiễu HX711 khi không chạm ~±300 số đếm: không hiển thị (vẫn dùng số thật để tính điểm)
const NOISE = 300;
const shown = (v) => (v < NOISE ? 0 : v);
function cpk(ch) { const a = S.settings?.counts_per_kg; return a && a[ch] ? Number(a[ch]) : null; }
function allCalibrated() { return [0, 1, 2, 3, 4, 5].every((i) => cpk(i)); }
function fmtForce(counts, ch) {
  const k = cpk(ch);
  return k ? `${(counts / k).toFixed(2)} kg` : `${(counts / 1000).toFixed(1)}k`;
}
function unitLabel() { return allCalibrated() ? "kg" : "đơn vị tương đối (nghìn số đếm)"; }
function toUnit(counts, ch) { const k = cpk(ch); return k ? counts / k : counts / 1000; }

function fmtDate(ts, withTime = true) {
  const d = new Date(ts * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getDate())}/${p(d.getMonth() + 1)}${withTime ? ` ${p(d.getHours())}:${p(d.getMinutes())}` : `/${d.getFullYear()}`}`;
}
const dayKey = (ts) => { const d = new Date(ts * 1000); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };

// ------------------------------------------------------------------ Markdown đơn giản (cho câu trả lời AI)
function md(src) {
  const inline = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").replace(/`(.+?)`/g, "<code>$1</code>").replace(/(^|\s)\*(.+?)\*(?=\s|$)/g, "$1<i>$2</i>");
  const lines = String(src || "").split(/\r?\n/);
  let html = "", list = null, i = 0;
  const closeList = () => { if (list) { html += `</${list}>`; list = null; } };
  while (i < lines.length) {
    const l = lines[i];
    if (/^\s*\|.*\|\s*$/.test(l)) {
      closeList();
      const rows = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) { rows.push(lines[i]); i++; }
      const cells = (r) => r.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
      const body = rows.filter((r) => !/^\s*\|[\s:-|]+\|\s*$/.test(r));
      html += "<table>" + body.map((r, k) => `<tr>${cells(r).map((c) => (k === 0 ? `<th>${inline(c)}</th>` : `<td>${inline(c)}</td>`)).join("")}</tr>`).join("") + "</table>";
      continue;
    }
    let m;
    if ((m = l.match(/^(#{1,4})\s+(.*)/))) { closeList(); const n = Math.min(3, m[1].length + 1); html += `<h${n}>${inline(m[2])}</h${n}>`; }
    else if ((m = l.match(/^\s*[-*•]\s+(.*)/))) { if (list !== "ul") { closeList(); html += "<ul>"; list = "ul"; } html += `<li>${inline(m[1])}</li>`; }
    else if ((m = l.match(/^\s*\d+[.)]\s+(.*)/))) { if (list !== "ol") { closeList(); html += "<ol>"; list = "ol"; } html += `<li>${inline(m[1])}</li>`; }
    else if (l.trim() === "") closeList();
    else { closeList(); html += `<p>${inline(l)}</p>`; }
    i++;
  }
  closeList();
  return html;
}

// ------------------------------------------------------------------ biểu đồ SVG nhỏ gọn
function lineChart(el, series, opt = {}) {
  const W = opt.w || 560, H = opt.h || 220, L = 40, R = 12, T = 14, B = 30;
  const pts = series.flatMap((s) => s.points);
  if (!pts.length) { el.innerHTML = `<p class="muted small">${opt.empty || "Chưa có dữ liệu."}</p>`; return; }
  const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
  let x0 = Math.min(...xs), x1 = Math.max(...xs);
  if (x0 === x1) { x0 -= 3600; x1 += 3600; }
  let y0 = opt.ymin ?? Math.min(0, ...ys), y1 = opt.ymax ?? Math.max(...ys) * 1.1;
  if (y1 <= y0) y1 = y0 + 1;
  const X = (x) => L + ((x - x0) / (x1 - x0)) * (W - L - R);
  const Y = (y) => H - B - ((y - y0) / (y1 - y0)) * (H - T - B);
  let g = "";
  for (let k = 0; k <= 4; k++) {
    const yv = y0 + ((y1 - y0) * k) / 4, yy = Y(yv);
    g += `<line x1="${L}" x2="${W - R}" y1="${yy}" y2="${yy}" stroke="#e6eef7"/><text x="${L - 6}" y="${yy + 4}" font-size="11" text-anchor="end" fill="#6a7f95">${opt.fmt ? opt.fmt(yv) : Math.round(yv)}</text>`;
  }
  const ticks = [...new Set(xs)].sort((a, b) => a - b);
  const step = Math.max(1, Math.ceil(ticks.length / 6));
  ticks.filter((_, k) => k % step === 0).forEach((x) => { g += `<text x="${X(x)}" y="${H - 10}" font-size="11" text-anchor="middle" fill="#6a7f95">${fmtDate(x, false).slice(0, 5)}</text>`; });
  for (const s of series) {
    if (!s.points.length) continue;
    const sorted = [...s.points].sort((a, b) => a.x - b.x);
    const d = sorted.map((p, k) => `${k ? "L" : "M"}${X(p.x).toFixed(1)},${Y(p.y).toFixed(1)}`).join(" ");
    if (opt.area && series.length === 1) g += `<path d="${d} L${X(sorted.at(-1).x)},${Y(y0)} L${X(sorted[0].x)},${Y(y0)} Z" fill="${s.color}" opacity=".12"/>`;
    g += `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="2.6" stroke-linejoin="round"/>`;
    g += sorted.map((p) => `<circle cx="${X(p.x)}" cy="${Y(p.y)}" r="3.6" fill="#fff" stroke="${s.color}" stroke-width="2"><title>${esc(s.name)}: ${opt.fmt ? opt.fmt(p.y) : Math.round(p.y)} — ${fmtDate(p.x)}</title></circle>`).join("");
  }
  const legend = series.length > 1 ? `<div class="small" style="display:flex;flex-wrap:wrap;gap:10px;margin-top:4px">${series.map((s) => `<span><span style="display:inline-block;width:12px;height:4px;background:${s.color};border-radius:2px;vertical-align:middle"></span> ${esc(s.name)}</span>`).join("")}</div>` : "";
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}">${g}</svg>${legend}`;
}

// ------------------------------------------------------------------ kết nối board: Bluetooth LE hoặc cáp USB (Web Serial)
const BLE_SVC = "6e520001-7265-6861-6262-6f6172643031";
const BLE_DATA = "6e520002-7265-6861-6262-6f6172643031";
const BLE_EVT = "6e520003-7265-6861-6262-6f6172643031";
const BLE_CMD = "6e520004-7265-6861-6262-6f6172643031";

const BOARD = {
  kind: null, dev: null, cmdChr: null, port: null, writer: null, reader: null, queue: Promise.resolve(), userClosed: false,

  setStatus(o) { S.status = { ...S.status, ...o }; renderConn(); },

  onFrame(f) { f.rx = Date.now() / 1000; S.frame = f; S.frames++; if (S.status.hx !== f.hx) this.setStatus({ hx: f.hx }); scheduleLive(); },
  onEvent(ev) {
    S.evListeners.forEach((fn) => fn(ev));
    if (ev.ev === "tare" && ev.state === "done") toast("✔ Đã đặt 0 cho 6 load cell");
    if (ev.ev === "stuck") toast(`⚠ Nút game ${ev.i} (GPIO${ev.pin}) đang báo NHẤN sẵn — kiểm tra dây nút chạm GND / nút kẹt. Game sẽ không nhận nút này.`, 8000);
    if (ev.ev === "ble_off") toast("Board đang TẮT Bluetooth do sụt áp nguồn — dùng cáp USB hoặc sửa nguồn (xem hướng dẫn)", 7000);
  },

  async connectBLE() {
    if (!navigator.bluetooth) return toast("Trình duyệt này không hỗ trợ Bluetooth. Dùng Chrome hoặc Edge (Android, Windows, macOS).", 6000);
    await this.disconnect();
    try {
      const dev = await navigator.bluetooth.requestDevice({ filters: [{ namePrefix: "REHABBOARD" }, { services: [BLE_SVC] }], optionalServices: [BLE_SVC] });
      this.dev = dev; this.kind = "ble"; this.userClosed = false;
      dev.addEventListener("gattserverdisconnected", () => this.onBleDrop());
      await this.openBLE();
    } catch (e) { if (e.name !== "NotFoundError") toast("Không kết nối được Bluetooth: " + e.message, 6000); this.setStatus({ connected: false, message: "Chưa kết nối board" }); }
  },
  async openBLE() {
    this.setStatus({ connected: false, message: "Đang nối Bluetooth…" });
    const gatt = await this.dev.gatt.connect();
    const svc = await gatt.getPrimaryService(BLE_SVC);
    const data = await svc.getCharacteristic(BLE_DATA), evt = await svc.getCharacteristic(BLE_EVT);
    this.cmdChr = await svc.getCharacteristic(BLE_CMD);
    data.addEventListener("characteristicvaluechanged", (e) => this.onFrame(parseFrame(e.target.value)));
    evt.addEventListener("characteristicvaluechanged", (e) => { try { this.onEvent(JSON.parse(new TextDecoder().decode(e.target.value))); } catch { /* bỏ qua */ } });
    await data.startNotifications();
    await evt.startNotifications();
    this.setStatus({ connected: true, port: "Bluetooth", kind: "ble", message: `Đã nối Bluetooth (${this.dev.name || "REHABBOARD"})` });
    toast("✔ Đã kết nối board qua Bluetooth");
  },
  async onBleDrop() {
    this.cmdChr = null;
    if (this.userClosed || this.kind !== "ble") return;
    this.setStatus({ connected: false, message: "Mất Bluetooth — đang nối lại…" });
    for (let k = 0; k < 5 && !this.userClosed; k++) {
      await new Promise((r) => setTimeout(r, 1500));
      try { await this.openBLE(); return; } catch { /* thử lại */ }
    }
    this.setStatus({ connected: false, message: "Mất Bluetooth. Bấm Kết nối lại." });
  },

  async connectUSB() {
    if (!navigator.serial) return toast("Trình duyệt này không hỗ trợ cáp USB (Web Serial). Dùng Chrome/Edge trên máy tính.", 6000);
    await this.disconnect();
    try {
      const port = await navigator.serial.requestPort({ filters: [{ usbVendorId: 0x1a86 }, { usbVendorId: 0x303a }, { usbVendorId: 0x10c4 }] });
      await port.open({ baudRate: 115200 });
      try { await port.setSignals({ dataTerminalReady: false, requestToSend: false }); } catch { /* không sao */ }
      this.port = port; this.kind = "usb"; this.userClosed = false;
      this.writer = port.writable.getWriter();
      this.setStatus({ connected: true, port: "USB", kind: "usb", message: "Đã nối cáp USB" });
      toast("✔ Đã kết nối board qua cáp USB");
      this.readUSB();
    } catch (e) { if (e.name !== "NotFoundError") toast("Không mở được cổng USB: " + e.message + " (đóng Arduino IDE/Serial Monitor)", 7000); }
  },
  async readUSB() {
    const dec = new TextDecoder(); let buf = "";
    try {
      this.reader = this.port.readable.getReader();
      for (;;) {
        const { value, done } = await this.reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
          if (!line.startsWith("{")) continue;
          let o; try { o = JSON.parse(line); } catch { continue; }
          if ("t" in o && "f" in o) this.onFrame(o); else this.onEvent(o);
        }
      }
    } catch { /* rút cáp */ }
    if (!this.userClosed) { this.setStatus({ connected: false, message: "Mất kết nối cáp USB" }); this.kind = null; }
  },

  async disconnect() {
    this.userClosed = true;
    try { if (this.dev && this.dev.gatt.connected) this.dev.gatt.disconnect(); } catch { /* bỏ qua */ }
    try { if (this.reader) { await this.reader.cancel(); this.reader.releaseLock(); } } catch { /* bỏ qua */ }
    try { if (this.writer) this.writer.releaseLock(); } catch { /* bỏ qua */ }
    try { if (this.port) await this.port.close(); } catch { /* bỏ qua */ }
    Object.assign(this, { kind: null, dev: null, cmdChr: null, port: null, writer: null, reader: null });
    this.setStatus({ connected: false, port: null, kind: null, message: "Chưa kết nối board" });
  },

  /** gửi lệnh (TARE, BEEP, LED…) — xếp hàng vì Bluetooth chỉ ghi được từng lệnh một */
  send(c) {
    const job = this.queue.then(async () => {
      try {
        if (this.kind === "ble" && this.cmdChr) { await this.cmdChr.writeValue(new TextEncoder().encode(c)); return true; }
        if (this.kind === "usb" && this.writer) { await this.writer.write(new TextEncoder().encode(c + "\n")); return true; }
      } catch (e) { console.warn("gửi lệnh lỗi", c, e); }
      return false;
    });
    this.queue = job.catch(() => false);
    return job;
  },
};

/** khung Bluetooth 34 byte (xem đầu Firmwave/REHABBOARD_WEB) -> cùng dạng JSON như cáp USB */
function parseFrame(dv) {
  const f = [];
  for (let i = 0; i < 6; i++) { const v = dv.getInt32(4 + i * 4, true); f.push(v === -2147483648 ? null : v); }
  const fl = dv.getUint8(32);
  return { t: dv.getUint32(0, true), f, enc: dv.getInt16(28, true), pot: dv.getUint16(30, true), sw: fl & 1, b9: (fl >> 1) & 1, g: [0, 1, 2, 3].map((k) => (fl >> (2 + k)) & 1), hx: dv.getUint8(33) };
}

setInterval(() => { $("#liveHz").textContent = S.frames ? `${S.frames} khung/giây` : ""; S.frames = 0; }, 1000);

function renderConn() {
  const st = S.status, c = $("#conn");
  if ($("#stBoard")) $("#stBoard").classList.toggle("done", !!st.connected);
  c.className = "conn " + (st.connected ? "on" : "off");
  $("#connText").textContent = st.connected ? `${st.kind === "ble" ? "Bluetooth" : "USB"} · HX711 ${st.hx ?? "?"}/6` : (st.message || "Chưa kết nối board");
  c.title = st.message || "";
  const ss = $("#setStatus"); if (ss) ss.textContent = st.message || "";
  $$(".btn-connect").forEach((b) => b.classList.toggle("hidden", !!st.connected));
  $$(".btn-disconnect").forEach((b) => b.classList.toggle("hidden", !st.connected));
}

let liveQueued = false;
function scheduleLive() { if (!liveQueued) { liveQueued = true; requestAnimationFrame(() => { liveQueued = false; renderLive(); if (RUN && RUN.draw) RUN.draw(); }); } }

function buildLive() {
  $("#liveForces").innerHTML = [0, 1, 2, 3, 4, 5].map((i) => `<div class="lf ${i === 5 ? "grip" : ""}" id="lf${i}"><div class="col"><div></div></div><div class="val">0</div><div>${i === 5 ? "② Bóp tay" : `① P${i + 1} · ${fingerNames()[i].replace("Ngón ", "")}`}</div></div>`).join("");
  $("#liveGame").innerHTML = [0, 1, 2, 3].map((k) => `<div class="led" style="color:${LED_COLORS[k]}" id="lg${k}"></div>`).join("");
}
function renderLive() {
  const f = S.frame; if (!f) return;
  const tf = S.settings?.target_finger_counts || 8000, tg = S.settings?.target_grip_counts || 60000;
  for (let i = 0; i < 6; i++) {
    const el = $(`#lf${i}`); if (!el) continue;
    const v = shown(forceOf(f, i)), full = i === 5 ? tg : tf;
    el.querySelector(".col div").style.height = `${clamp((v / full) * 100, 0, 100)}%`;
    el.querySelector(".val").textContent = f.f[i] == null ? "—" : fmtForce(v, i);
    el.classList.toggle("bad", f.f[i] == null);
  }
  $("#liveEnc").textContent = f.enc;
  $("#liveSw").textContent = `nút núm: ${f.sw ? "NHẤN" : "thả"}`;
  const pct = Math.round((f.pot / 4095) * 100);
  $("#livePot").textContent = `${pct}%`;
  $("#livePotBar").style.width = `${pct}%`;
  f.g.forEach((v, k) => { const l = $(`#lg${k}`); if (l) { l.classList.toggle("on", !!v); l.style.background = v ? LED_COLORS[k] : ""; } });
  $("#liveB9").textContent = `③ 9 lỗ: ${f.b9 ? "CHẠM" : "thả"}`;
  if (S.view === "settings") renderCalLive();
}

// ------------------------------------------------------------------ điều hướng
function show(view) {
  S.view = view;
  $$(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${view}`));
  $$("nav a").forEach((a) => a.classList.toggle("active", a.dataset.view === view));
  if (view === "progress") renderProgress();
  if (view === "settings") loadSettings();
  if (view === "ai") renderAI();
  if (view === "patients") renderPatients();
  if (view === "train") renderExGrid();
  window.scrollTo({ top: 0 });
}
document.addEventListener("click", (e) => {
  const a = e.target.closest("[data-view]"); if (a) { show(a.dataset.view); return; }
  const g = e.target.closest("[data-goto]"); if (g) { show(g.dataset.goto); return; }
  const c = e.target.closest("[data-cmd]"); if (c) cmd(c.dataset.cmd);
});

// ------------------------------------------------------------------ người tập
async function loadPatients() {
  S.patients = await api("/api/patients");
  const saved = Number(localStorage.getItem("rb_pid") || 0);
  if (!S.patients.find((p) => p.id === S.pid)) S.pid = S.patients.find((p) => p.id === saved)?.id ?? S.patients[0]?.id ?? null;
  $("#patientSel").innerHTML = S.patients.length ? S.patients.map((p) => `<option value="${p.id}" ${p.id === S.pid ? "selected" : ""}>${esc(p.name)}</option>`).join("") : `<option value="">— Chưa có người tập —</option>`;
}
$("#patientSel").addEventListener("change", async (e) => { S.pid = Number(e.target.value) || null; localStorage.setItem("rb_pid", S.pid || ""); await refreshPatientData(); });

async function refreshPatientData() {
  buildLive();
  if (!S.pid) { S.sessions = []; S.ai = []; renderOverview(); return; }
  [S.sessions, S.ai] = await Promise.all([api(`/api/patients/${S.pid}/sessions`), api(`/api/patients/${S.pid}/ai`)]);
  renderOverview();
  if (S.view === "progress") renderProgress();
  if (S.view === "ai") renderAI();
  if (S.view === "train") renderExGrid();
}

function renderPatients() {
  $("#patientList").innerHTML = S.patients.length ? `<div class="plist">${S.patients.map((p) => `
    <div class="pitem ${p.id === S.pid ? "sel" : ""}">
      <div><b>${esc(p.name)}</b><span class="muted small">${[p.birth_year && `sinh ${p.birth_year}`, p.gender, p.hand === "trai" ? "tay trái" : "tay phải", `${p.n_sessions} buổi tập`].filter(Boolean).join(" · ")}${p.diagnosis ? `<br>${esc(p.diagnosis)}` : ""}</span></div>
      <div class="acts"><button class="btn ghost" data-sel="${p.id}">Chọn</button><button class="btn ghost" data-edit="${p.id}">Sửa</button><button class="btn danger" data-del="${p.id}">Xoá</button></div>
    </div>`).join("")}</div>` : `<p class="muted">Chưa có người tập. Thêm ở khung bên phải.</p>`;
}
$("#patientList").addEventListener("click", async (e) => {
  const b = e.target.closest("button"); if (!b) return;
  if (b.dataset.sel) { S.pid = Number(b.dataset.sel); localStorage.setItem("rb_pid", S.pid); await loadPatients(); await refreshPatientData(); renderPatients(); toast("Đã chọn người tập"); }
  if (b.dataset.edit) {
    const p = S.patients.find((x) => x.id === Number(b.dataset.edit)), f = $("#patientForm");
    for (const k of ["id", "name", "birth_year", "gender", "hand", "diagnosis", "notes"]) f.elements[k].value = p[k] ?? "";
    $("#pfTitle").textContent = "Sửa thông tin người tập";
  }
  if (b.dataset.del) {
    const p = S.patients.find((x) => x.id === Number(b.dataset.del));
    if (!confirm(`Xoá "${p.name}" và toàn bộ buổi tập, phân tích AI của người này?`)) return;
    await api(`/api/patients/${p.id}`, { method: "DELETE" });
    await loadPatients(); await refreshPatientData(); renderPatients();
  }
});
$("#pfReset").addEventListener("click", () => { $("#patientForm").reset(); $("#patientForm").elements.id.value = ""; $("#pfTitle").textContent = "Thêm người tập"; });
$("#patientForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target, body = Object.fromEntries(new FormData(f).entries());
  try {
    if (body.id) await api(`/api/patients/${body.id}`, { method: "PUT", body });
    else { const r = await api("/api/patients", { body }); S.pid = r.id; localStorage.setItem("rb_pid", S.pid); }
    f.reset(); f.elements.id.value = ""; $("#pfTitle").textContent = "Thêm người tập";
    await loadPatients(); await refreshPatientData(); renderPatients(); toast("Đã lưu người tập");
  } catch (err) { toast(err.message); }
});

// ------------------------------------------------------------------ điểm & tổng quan
function latestByEx(sessions) {
  const m = {};
  for (const s of sessions) if (s.score != null && (!m[s.exercise] || s.started > m[s.exercise].started)) m[s.exercise] = s;
  return m;
}
function dailyScores(sessions) {
  const days = [...new Set(sessions.map((s) => dayKey(s.started)))].sort();
  const out = [];
  for (const d of days) {
    const upto = sessions.filter((s) => dayKey(s.started) <= d);
    const hfi = tinhHFI(latestByEx(upto));  // HFI = Σ wᵢ·sᵢ (điểm mới nhất của từng bài tới ngày d)
    const ts = Math.max(...sessions.filter((s) => dayKey(s.started) === d).map((s) => s.started));
    if (hfi != null) out.push({ x: ts, y: Math.round(hfi), day: d });
  }
  return out;
}
const scoreColor = (v) => (v == null ? "#c7d3df" : v >= 70 ? "#2fae4a" : v >= 50 ? "#f2b01e" : "#e5533d");

function drawHand(scores) {
  const left = S.patients.find((p) => p.id === S.pid)?.hand === "trai";
  // tay phải nhìn từ mu bàn tay: ngón cái bên trái
  const F = [
    { x: 50, y: 124, w: 30, h: 84, r: -42 },  // cái: gốc nằm trong mép trái lòng bàn tay
    { x: 64, y: 34, w: 28, h: 96, r: -5 },    // trỏ
    { x: 96, y: 18, w: 29, h: 112, r: 0 },    // giữa
    { x: 129, y: 28, w: 28, h: 102, r: 5 },   // áp út
    { x: 161, y: 56, w: 25, h: 80, r: 11 },   // út
  ];
  let g = `<g ${left ? 'transform="translate(220,0) scale(-1,1)"' : ""}>`;
  g += `<rect x="58" y="112" width="132" height="112" rx="34" fill="#f6d9c4" stroke="#d9a98a" stroke-width="2"/>`;
  F.forEach((f, i) => {
    const v = scores ? scores[i] : null, cx = f.x + f.w / 2, cy = f.y + f.h;
    g += `<g transform="rotate(${f.r} ${cx} ${cy})"><rect x="${f.x}" y="${f.y}" width="${f.w}" height="${f.h}" rx="${f.w / 2}" fill="${scoreColor(v)}" stroke="#fff" stroke-width="2.5" opacity=".92"/>`;
    g += `<text x="${cx}" y="${f.y + 22}" font-size="12" font-weight="800" fill="#fff" text-anchor="middle" ${left ? `transform="translate(${2 * cx},0) scale(-1,1)"` : ""}>${v ?? ""}</text></g>`;
  });
  g += "</g>";
  $("#handSvg").innerHTML = g;
}

function renderWelcome() {
  const noPatient = !S.patients.length, noSession = !S.sessions.length;
  $("#welcome").classList.toggle("hidden", !(noPatient || noSession));
  $("#stBoard").classList.toggle("done", !!S.status.connected);
  $("#stPatient").classList.toggle("done", !noPatient);
  const b = $("#welcomeBtn");
  if (noPatient) { b.textContent = "+ Thêm người tập"; b.dataset.goto = "patients"; }
  else { b.textContent = "▶ Bắt đầu bài tập đầu tiên"; b.dataset.goto = "train"; }
}

function renderOverview() {
  renderWelcome();
  const ss = S.sessions, names = fingerNames();
  const lastFinger = [...ss].reverse().find((s) => s.exercise === "finger");
  const fs = lastFinger?.metrics?.fingers;
  const scores = fs ? fs.map((x) => x.score) : null;
  drawHand(scores);
  $("#fingerBars").innerHTML = names.map((n, i) => {
    const v = scores ? scores[i] : null;
    return `<div class="fb"><span>${n}</span><div class="bar"><div style="width:${v ?? 0}%;background:${scoreColor(v)}"></div></div><b>${v ?? "–"}</b></div>`;
  }).join("");
  $("#handDate").textContent = lastFinger ? fmtDate(lastFinger.started) : "";
  const flagged = fs ? fs.filter((x) => x.flag).map((x) => x.name) : [];
  $("#handNote").innerHTML = !fs ? "Làm bài “Nhấn từng ngón” để có hồ sơ bàn tay." :
    flagged.length ? `<span class="flag">⚠ ${esc(flagged.join(", "))}: gần như không có tín hiệu — kiểm tra cảm biến/phím.</span>` : "Điểm 0–100 theo lực đỉnh, độ ổn định và khả năng tách ngón.";

  const daily = dailyScores(ss);
  const cur = daily.at(-1)?.y, prev = daily.at(-2)?.y;
  $("#scoreBig").textContent = cur ?? "--";
  const dEl = $("#scoreDelta");
  if (cur != null && prev != null) { const d = cur - prev; dEl.textContent = `${d >= 0 ? "▲ +" : "▼ "}${d} điểm`; dEl.className = "score-delta" + (d < 0 ? " neg" : ""); } else { dEl.textContent = ""; }
  lineChart($("#scoreTrend"), [{ name: "Điểm", color: "#1e6fd9", points: daily.slice(-14) }], { ymin: 0, ymax: 100, w: 320, h: 150, area: true, empty: "Tập ít nhất 1 bài để có điểm." });
  renderXuHuong(); renderCaNhanHoa(); renderKeHoach(); renderNhanDinh();

  const today = dayKey(Date.now() / 1000);
  const doneToday = new Set(ss.filter((s) => dayKey(s.started) === today).map((s) => s.exercise));
  const n = ACTIVE_EX.filter((k) => doneToday.has(k)).length;
  $("#todayCount").textContent = `${n}/${ACTIVE_EX.length} hoàn thành`;
  $("#todayBar").style.width = `${(n / ACTIVE_EX.length) * 100}%`;
  $("#todayList").innerHTML = ACTIVE_EX.map((k) => `<li><span class="${doneToday.has(k) ? "ok" : "no"}">${doneToday.has(k) ? "✔" : "○"}</span>${EX[k].ico} ${EX[k].title}</li>`).join("");

  const lastAI = S.ai.find((r) => r.kind === "phan_tich");
  $("#aiLast").innerHTML = lastAI ? `<div class="muted small">${fmtDate(lastAI.created)} · ${esc(lastAI.model)}</div>${md(lastAI.text)}` : `Chưa có phân tích. Vào <a data-goto="ai">Trợ lý AI</a> để phân tích.`;
}

// ------------------------------------------------------------------ bài tập
function renderExGrid() {
  const lat = latestByEx(S.sessions);
  $("#exGrid").innerHTML = Object.values(EX).map((e) => `
    <div class="card ex ${e.disabled ? "disabled" : ""}" style="--c:${e.c}" data-ex="${e.key}">
      <div class="ex-num">${e.n}</div><div class="ex-ico">${e.ico}</div>
      <h4>${e.title}</h4><p>${e.desc}</p>
      ${e.disabled ? `<span class="badge">Chưa có cảm biến</span>` :
      `<div class="ex-last">${lat[e.key] ? `Lần gần nhất: <b>${Math.round(lat[e.key].score)}</b> điểm · ${fmtDate(lat[e.key].started)}` : "Chưa tập"}</div><div class="ex-last">Mức khó <b>L${mucHienTai(e.key)}</b>/10${daXepNhom() ? "" : " (đánh giá)"}</div>`}
    </div>`).join("");
}
$("#exGrid").addEventListener("click", (e) => {
  const c = e.target.closest("[data-ex]"); if (!c) return;
  const ex = EX[c.dataset.ex]; if (ex.disabled) return;
  openRunner(ex);
});

let RUN = null;
const demo = () => !!S.status.demo;

function openRunner(ex) {
  if (RUN && !RUN.done) return toast("Đang có bài tập chạy");
  const r = $("#runner");
  r.style.setProperty("--c", ex.c);
  r.classList.remove("hidden");
  $("#rTag").textContent = `MÔ-ĐUN ${ex.n}`;
  $("#rTitle").textContent = `${ex.ico} ${ex.title}`;
  $("#rDesc").textContent = RUNNERS[ex.key].howto();
  $("#rResult").classList.add("hidden");
  $("#rPhase").textContent = "Sẵn sàng";
  $("#rCount").textContent = "";
  $("#rProg").style.width = "0";
  $("#rStart").disabled = false; $("#rStop").disabled = true;
  RUN = { ex, abort: false, done: true, draw: null };
  { const L = mucHienTai(ex.key); $("#rLevel").innerHTML = `<b>Mức L${L}/10</b>${daXepNhom() ? "" : " · đánh giá ban đầu"}<br><span class="small">${esc(moTaThongSo(ex.key, thongSo(ex.key, L)))}</span>`; }
  RUNNERS[ex.key].stage();
  RUN.draw = RUNNERS[ex.key].draw || null;
  r.scrollIntoView({ behavior: "smooth", block: "start" });
}
$("#rClose").addEventListener("click", () => { if (RUN) RUN.abort = true; $("#runner").classList.add("hidden"); });
$("#rStop").addEventListener("click", () => { if (RUN) RUN.abort = true; });
function readyToTrain() {
  if (!S.status.connected) { toast("Chưa kết nối board — bấm 🔵 Bluetooth hoặc 🔌 USB ở góc trên", 4000); return false; }
  if (!S.pid) { toast("Hãy thêm/chọn người tập trước"); show("patients"); return false; }
  return true;
}

/** chạy bài đang mở trong khung runner. -> true nếu làm hết bài và đã lưu */
async function runExercise() {
  const ex = RUN.ex, def = RUNNERS[ex.key];
  RUN = { ex, abort: false, done: false, draw: def.draw || null, t0: Date.now() / 1000 };
  $("#rStart").disabled = true; $("#rStop").disabled = false; $("#rResult").classList.add("hidden");
  def.stage();
  try {
    const res = await def.run();
    RUN.done = true;
    return await finish(ex, res);
  } catch (err) {
    RUN.done = true;
    if (err.message !== "abort") toast(err.message);
    $("#rPhase").textContent = "Đã dừng — CHƯA lưu"; $("#rCount").textContent = "";
    $("#rResult").classList.remove("hidden");
    $("#rResult").innerHTML = `<p class="flag">Bài bị dừng giữa chừng nên kết quả không được lưu. Bấm ▶ Bắt đầu để làm lại từ đầu.</p>`;
    return false;
  } finally {
    if (def.cleanup) def.cleanup();
    $("#rStart").disabled = false; $("#rStop").disabled = true;
  }
}
$("#rStart").addEventListener("click", () => { if (readyToTrain()) runExercise(); });

/** "Tập đủ 6 bài": web dẫn lần lượt từng bài, mỗi bài xong tự lưu */
async function runAll() {
  if (!readyToTrain()) return;
  if (RUN && !RUN.done) return toast("Đang có bài tập chạy");
  const who = S.patients.find((p) => p.id === S.pid)?.name || "";
  if (!confirm(`Bắt đầu buổi tập đủ ${ACTIVE_EX.length} bài cho “${who}”?\nKhoảng 7–8 phút. Web dẫn lần lượt từng bài, bài nào xong thì lưu ngay; bấm ■ Dừng bất cứ lúc nào.`)) return;
  show("train");
  for (let k = 0; k < ACTIVE_EX.length; k++) {
    const key = ACTIVE_EX[k];
    openRunner(EX[key]);
    $("#rTag").textContent = `BÀI ${k + 1}/${ACTIVE_EX.length} · MÔ-ĐUN ${EX[key].n}`;
    const ok = await runExercise();
    if (!ok) { toast("Đã dừng buổi tập. Các bài làm xong trước đó vẫn được lưu."); return; }
    if (k < ACTIVE_EX.length - 1) {
      const next = EX[ACTIVE_EX[k + 1]];
      RUN = { ex: EX[key], abort: false, done: false };
      $("#rStop").disabled = false;
      try { await phase(`Nghỉ — bài tiếp: ${next.ico} ${next.title}`, 8); } catch { $("#rStop").disabled = true; toast("Đã dừng buổi tập. Các bài làm xong vẫn được lưu."); RUN.done = true; return; }
      RUN.done = true;
    }
  }
  // Bước 1: lượt đủ 6 mô-đun đầu tiên -> K-means xếp nhóm A/B/C, đặt mức khó khởi đầu
  if (!daXepNhom()) {
    try { const g = xepNhom(); toast(`🧠 Đã xếp NHÓM ${g.group} (K-means) · mức khó khởi đầu L${g.L0}. Vào Trợ lý AI để nhận lời khuyên.`, 7000); await refreshPatientData(); return; }
    catch (err) { toast(err.message, 5000); }
  }
  toast("🎉 Xong cả 6 bài! Vào Trợ lý AI để nhận lời khuyên.", 5000);
}
$$(".btn-runall").forEach((b) => b.addEventListener("click", (e) => { e.currentTarget.blur(); runAll(); }));

/** Bước 3: tập theo kế hoạch 20 phút — bài thiếu hụt nhiều làm trước và lặp lại tới khi hết phần thời gian của bài */
async function runPlan() {
  if (!readyToTrain()) return;
  if (RUN && !RUN.done) return toast("Đang có bài tập chạy");
  const kh = keHoach(); if (!kh) return toast("Tập ít nhất 1 bài để có kế hoạch");
  const list = kh.filter((x) => x.phut >= 0.5);
  if (!confirm(`Tập theo kế hoạch ${THOI_LUONG_BUOI} phút:\n${list.map((x) => `• ${EX[x.key].title}: ${x.phut} phút`).join("\n")}\n\nMỗi bài lặp lại tới khi hết phần thời gian của bài (ít nhất 1 lần). Bấm ■ Dừng bất cứ lúc nào.`)) return;
  show("train");
  for (let k = 0; k < list.length; k++) {
    const key = list[k].key, budget = list[k].phut * 60, t0 = Date.now();
    let lan = 0;
    do {
      openRunner(EX[key]);
      $("#rTag").textContent = `KẾ HOẠCH · BÀI ${k + 1}/${list.length} · ${EX[key].title.toUpperCase()} · LẦN ${++lan} · ${list[k].phut} PHÚT`;
      if (!(await runExercise())) { toast("Đã dừng buổi tập. Các lần làm xong vẫn được lưu."); return; }
      if ((Date.now() - t0) / 1000 >= budget && k === list.length - 1) break;
      RUN = { ex: EX[key], abort: false, done: false };
      $("#rStop").disabled = false;
      const conLai = (Date.now() - t0) / 1000 < budget;
      const next = conLai ? EX[key] : EX[list[k + 1].key];
      try { await phase(`Nghỉ — tiếp: ${next.ico} ${next.title}`, 8); } catch { $("#rStop").disabled = true; RUN.done = true; toast("Đã dừng buổi tập. Các lần làm xong vẫn được lưu."); return; }
      RUN.done = true;
    } while ((Date.now() - t0) / 1000 < budget);
  }
  toast(`🎉 Xong buổi tập ${THOI_LUONG_BUOI} phút theo kế hoạch!`, 5000);
}
document.addEventListener("click", async (e) => {
  if (e.target.closest("#btnRunPlan")) { runPlan(); return; }
  if (e.target.closest("#btnRegroup")) {
    if (daXepNhom() && !confirm("Xếp nhóm lại bằng K-means theo điểm mới nhất của 6 bài?\nMức khó của cả 6 bài sẽ đặt lại theo nhóm mới.")) return;
    try { const g = xepNhom(); toast(`🧠 Nhóm ${g.group} · mức khó khởi đầu L${g.L0}`, 5000); await refreshPatientData(); } catch (err) { toast(err.message, 5000); }
  }
});

function setPhase(t) { $("#rPhase").textContent = t; }
function setProg(f) { $("#rProg").style.width = `${clamp(f, 0, 1) * 100}%`; }

/** chạy 1 pha trong `secs` giây; tick(el) trả true để kết thúc sớm */
function phase(label, secs, tick) {
  return new Promise((res, rej) => {
    const t0 = performance.now();
    setPhase(label);
    const iv = setInterval(() => {
      if (RUN.abort) { clearInterval(iv); rej(new Error("abort")); return; }
      const el = (performance.now() - t0) / 1000;
      $("#rCount").textContent = Math.max(0, Math.ceil(secs - el));
      const stop = tick ? tick(el) : false;
      if (stop || el >= secs) { clearInterval(iv); res(el); }
    }, 50);
  });
}
function waitEvent(pred, ms) {
  return new Promise((res) => {
    const f = (ev) => { if (pred(ev)) { S.evListeners.delete(f); clearTimeout(t); res(ev); } };
    const t = setTimeout(() => { S.evListeners.delete(f); res(null); }, ms);
    S.evListeners.add(f);
  });
}

/** đặt 0 load cell trước bài đo lực (lực trôi theo thời gian / nhiệt độ) */
async function autoTare() {
  setPhase("Đặt 0 — KHÔNG chạm vào phím");
  $("#rCount").textContent = "";
  const done = waitEvent((e) => e.ev === "tare" && e.state === "done", 7000);
  await cmd("TARE");
  const ok = await done;
  if (RUN.abort) throw new Error("abort");
  if (!ok) toast("Board không báo đặt 0 xong — vẫn tiếp tục");
}

async function finish(ex, res) {
  setPhase("Hoàn thành 🎉"); $("#rCount").textContent = ""; setProg(1);
  cmd("BEEP 120");
  const box = $("#rResult");
  box.classList.remove("hidden");
  box.innerHTML = `<div style="display:flex;align-items:baseline;gap:14px;flex-wrap:wrap"><div class="rs-score">${res.score} điểm</div><div class="muted">${esc(res.summary)}</div></div>${res.table}${bangKhoi(res.metrics.adapt)}`;
  try {
    await api("/api/sessions", { body: { patient_id: S.pid, exercise: ex.key, started: RUN.t0, ended: Date.now() / 1000, score: res.score, metrics: res.metrics } });
    luuMuc(ex.key, res.metrics.adapt);  // Bước 2: mức khó mới dùng cho lần tập sau
    box.insertAdjacentHTML("beforeend", `<p class="small ok-line">✔ Đã lưu vào hồ sơ của <b>${esc(S.patients.find((p) => p.id === S.pid)?.name || "")}</b>. <a data-goto="ai">Nhờ AI phân tích →</a></p>`);
    await refreshPatientData();
    return true;
  } catch (err) { box.insertAdjacentHTML("beforeend", `<p class="flag">Không lưu được: ${esc(err.message)}</p>`); return false; }
}

const RUNNERS = {
  // ---------------- 1. nhấn từng ngón
  finger: {
    reps: 2,
    howto() { const P = xemTruoc("finger"); return `Đặt bàn tay lên 5 phím. Khi ngón được tô màu, nhấn ngón đó vượt VẠCH ĐỎ (${Math.round(P.pct)}% lực tối đa của ngón) và giữ ${P.hold} giây, các ngón khác thả lỏng. Mỗi ngón 2 lần = 10 lượt; sau mỗi 5 lượt web tự chỉnh mức khó.`; },
    stage() {
      const names = fingerNames();
      $("#rStage").innerHTML = `<div class="st-fingers">${[0, 1, 2, 3, 4].map((i) => `<div class="st-f" id="sf${i}"><div class="col"><div></div><span class="tline"></span></div><span>${names[i].replace("Ngón ", "")}</span><span class="muted small" id="sfv${i}">0</span></div>`).join("")}<div class="st-f"><div class="col"><div style="background:#cfe7d2"></div></div><span>Bóp tay</span><span class="muted small">—</span></div></div><div class="st-big" id="sfMsg"></div>`;
      RUN.target = -1;
      RUN.fMax = [0, 1, 2, 3, 4].map((i) => lucToiDa(i));
      RUN.fGoal = RUN.fMax.map((m) => (xemTruoc("finger").pct / 100) * m);
    },
    draw() {
      const f = S.frame; if (!f || !$("#sf0")) return;
      for (let i = 0; i < 5; i++) {
        const v = shown(forceOf(f, i)), full = (RUN.fMax?.[i] || 8000) * 1.15;
        $(`#sf${i} .col div`).style.height = `${clamp((v / full) * 100, 0, 100)}%`;
        $(`#sf${i} .tline`).style.bottom = `${clamp(((RUN.fGoal?.[i] || 0) / full) * 100, 0, 100)}%`;
        $(`#sfv${i}`).textContent = fmtForce(v, i);
        $(`#sf${i}`).classList.toggle("target", RUN.target === i);
      }
    },
    async run() {
      const names = fingerNames(), reps = this.reps, rec = [[], [], [], [], []];
      const total = 5 * reps; let n = 0;
      const A = batDauTheoDoi("finger"), maxF = RUN.fMax;
      await autoTare();
      for (let i = 0; i < 5; i++) {
        for (let r = 0; r < reps; r++) {
          RUN.target = i;
          RUN.fGoal = maxF.map((m) => (A.P.pct / 100) * m);  // mức có thể đổi sau mỗi khối
          const goal = RUN.fGoal[i];
          $("#sfMsg").textContent = `${names[i]} — lần ${r + 1}/${reps} · vượt vạch đỏ ${fmtForce(goal, i)}`;
          await phase(`Chuẩn bị: ${names[i]}`, 2);
          if (demo()) cmd(`SIM PRESS ${i} 3000`);
          cmd("BEEP 60");
          // chờ người tập BẮT ĐẦU nhấn (tối đa 10 s) rồi mới đếm thời gian giữ lực
          const onset = Math.max(400, Math.min(800, goal * 0.6));
          let pressed = false;
          await phase(`NHẤN ${names[i].toUpperCase()} — chờ bạn nhấn`, 10, () => (pressed = forceOf(S.frame, i) >= onset));
          const samples = [];
          if (pressed) {
            await phase(`GIỮ LỰC ${names[i].toUpperCase()} trên vạch đỏ`, A.P.hold, (el) => { if (S.frame) samples.push({ el, v: [0, 1, 2, 3, 4].map((k) => forceOf(S.frame, k)) }); });
          } else {
            toast(`Không thấy lực ở ${names[i]} sau 10 giây — ghi nhận lần này không có lực`, 3500);
          }
          rec[i].push(samples);
          // lượt ĐẠT: ≥ 70% thời gian giữ (bỏ 0,5 s đầu) có lực ≥ mục tiêu của mức hiện tại
          const mine = samples.filter((s) => s.el >= 0.5).map((s) => s.v[i]);
          const ok = mine.length > 0 && mine.filter((v) => v >= goal).length / mine.length >= 0.7;
          A.them(ok, mine.length ? avg(mine) / maxF[i] : 0, { ngon: i + 1 });
          RUN.target = -1;
          setProg(++n / total);
          await phase(ok ? "✔ Đạt — thả tay, nghỉ" : "Chưa đạt vạch — thả tay, nghỉ", 1.5);
          await A.sauLuot();
        }
      }
      const adapt = A.ketThuc();
      const target = S.settings?.target_finger_counts || 8000;
      const fingers = rec.map((reps, i) => {
        const all = reps.flat();
        const peak = Math.max(0, ...all.map((s) => s.v[i]));
        const hold = all.filter((s) => s.el >= 1);
        const mine = hold.map((s) => s.v[i]);
        const others = hold.map((s) => s.v.reduce((a, b, k) => a + (k === i ? 0 : b), 0));
        const mean = avg(mine);
        const stability = mean > 0 ? clamp(1 - sd(mine) / mean, 0, 1) : 0;
        const selectivity = mean > 0 ? clamp(mean / (mean + avg(others)), 0, 1) : 0;
        const flag = peak < 300;
        const score = Math.round(60 * Math.min(1, peak / target) + 25 * selectivity + 15 * stability);
        return { phim: i + 1, name: names[i], peak: Math.round(peak), mean: Math.round(mean), peak_unit: +toUnit(peak, i).toFixed(2), stability: +stability.toFixed(2), selectivity: +selectivity.toFixed(2), score, flag: flag ? "gần như không có tín hiệu (kiểm tra cảm biến/phím)" : null };
      });
      const score = Math.round(avg(fingers.map((f) => f.score)));
      const weak = [...fingers].sort((a, b) => a.score - b.score)[0];
      return {
        score,
        summary: `Ngón cần tập thêm: ${weak.name} (${weak.score} điểm)`,
        metrics: { unit: unitLabel(), target_counts: target, reps, fingers, adapt },
        table: `<table><tr><th>Ngón</th><th>Lực đỉnh</th><th>Ổn định</th><th>Tách ngón</th><th>Điểm</th></tr>${fingers.map((f) => `<tr><td>${f.name}${f.flag ? ` <span class="flag">⚠ ${f.flag}</span>` : ""}</td><td>${fmtForce(f.peak, f.phim - 1)}</td><td>${Math.round(f.stability * 100)}%</td><td>${Math.round(f.selectivity * 100)}%</td><td><b>${f.score}</b></td></tr>`).join("")}</table>`,
      };
    },
  },

  // ---------------- 2. bóp tay
  grip: {
    reps: 5,
    howto() { const P = xemTruoc("grip"); return `Nắm tay cầm bóp. Khi có hiệu lệnh, bóp vượt VẠCH ĐỎ (${Math.round(P.pct)}% lực bóp tối đa) và giữ ${P.hold} giây, rồi thả nghỉ. Làm 5 lượt; xong 5 lượt web tự chỉnh mức khó.`; },
    stage() {
      $("#rStage").innerHTML = `<div style="display:flex;gap:30px;align-items:end;justify-content:center;height:270px"><div class="st-f target" style="width:120px"><div class="col" style="max-width:120px"><div id="gBar"></div><span class="tline" id="gLine"></span></div><span>Bóp tay</span></div><div><div class="st-big" id="gVal">0</div><div class="muted small" style="text-align:center">lực hiện tại</div><div class="st-big" id="gPeak" style="font-size:20px">Đỉnh: –</div></div></div>`;
      RUN.peakNow = 0;
      RUN.gMax = lucToiDa(5);
      RUN.gGoal = (xemTruoc("grip").pct / 100) * RUN.gMax;
    },
    draw() {
      const f = S.frame; if (!f || !$("#gBar")) return;
      const full = (RUN.gMax || 60000) * 1.15, v = shown(forceOf(f, 5));
      $("#gBar").style.height = `${clamp((v / full) * 100, 0, 100)}%`;
      $("#gBar").style.background = "linear-gradient(0deg,#2e9e46,#9ae07a)";
      $("#gLine").style.bottom = `${clamp(((RUN.gGoal || 0) / full) * 100, 0, 100)}%`;
      $("#gVal").textContent = fmtForce(v, 5);
    },
    async run() {
      const reps = this.reps, out = [];
      const A = batDauTheoDoi("grip");
      await autoTare();
      for (let r = 0; r < reps; r++) {
        const hold = A.P.hold, goal = (A.P.pct / 100) * RUN.gMax;
        RUN.gGoal = goal;
        await phase(`Chuẩn bị — lượt ${r + 1}/${reps}`, 2);
        if (demo()) cmd(`SIM PRESS 5 ${hold * 1000 + 500}`);
        cmd("BEEP 60");
        // chờ người tập bắt đầu bóp (tối đa 10 s) rồi mới đếm thời gian giữ lực
        const onset = Math.max(1500, Math.min(4800, goal * 0.5));
        let gripped = false;
        await phase("BÓP TAY — chờ bạn bóp", 10, () => (gripped = forceOf(S.frame, 5) >= onset));
        const s = [];
        if (gripped) await phase(`BÓP VƯỢT VẠCH & GIỮ ${hold} s`, hold, (el) => { if (S.frame) s.push({ el, v: forceOf(S.frame, 5) }); });
        else toast("Không thấy lực bóp sau 10 giây — ghi nhận lần này không có lực", 3500);
        const peak = Math.max(0, ...s.map((x) => x.v));
        // giữ lực = lực trung bình giây cuối / lực đỉnh (giây đầu còn đang tăng lực nên không dùng làm mốc)
        const last = avg(s.filter((x) => x.el >= hold - 1).map((x) => x.v));
        // lượt ĐẠT: ≥ 70% thời gian giữ (bỏ 0,5 s đầu) có lực ≥ mục tiêu của mức hiện tại
        const hs = s.filter((x) => x.el >= 0.5).map((x) => x.v);
        const ok = hs.length > 0 && hs.filter((v) => v >= goal).length / hs.length >= 0.7;
        out.push({ peak, endurance: peak > 0 ? clamp(last / peak, 0, 1) : 0, ok, L: A.L, hold });
        A.them(ok, peak);
        $("#gPeak").textContent = `Đỉnh: ${fmtForce(Math.max(...out.map((o) => o.peak)), 5)}`;
        setProg((r + 1) / reps);
        if (r < reps - 1) await phase(ok ? "✔ Đạt — thả tay, nghỉ" : "Chưa đạt vạch — thả tay, nghỉ", 4);
        await A.sauLuot();
      }
      const adapt = A.ketThuc();
      const tg = S.settings?.target_grip_counts || 60000;
      const peaks = out.map((o) => o.peak), peak = Math.max(...peaks);
      const endurance = avg(out.map((o) => o.endurance)), consistency = peak > 0 ? Math.min(...peaks) / peak : 0;
      const score = Math.round(70 * Math.min(1, peak / tg) + 15 * endurance + 15 * consistency);
      return {
        score, summary: `Lực đỉnh ${fmtForce(peak, 5)} · giữ lực ${Math.round(endurance * 100)}%`,
        metrics: { unit: unitLabel(), target_counts: tg, peaks: peaks.map(Math.round), peak: Math.round(peak), peak_unit: +toUnit(peak, 5).toFixed(2), endurance: +endurance.toFixed(2), consistency: +consistency.toFixed(2), adapt },
        table: `<table><tr><th>Lượt</th><th>Mức</th><th>Lực đỉnh</th><th>Giữ lực (giây cuối / đỉnh)</th><th>Kết quả</th></tr>${out.map((o, k) => `<tr><td>${k + 1}</td><td>L${o.L} · ${o.hold}s</td><td>${fmtForce(o.peak, 5)}</td><td>${Math.round(o.endurance * 100)}%</td><td>${o.ok ? "✔ đạt" : '<span class="flag">✘</span>'}</td></tr>`).join("")}<tr><th>Đều tay</th><td colspan="4">${Math.round(consistency * 100)}% (lần yếu nhất / lần mạnh nhất)</td></tr></table>`,
      };
    },
  },

  // ---------------- 3. 9 lỗ (Nine-Hole Peg Test, bản chạm)
  // 9 công tắc đáy lỗ nối song song vào GPIO10 -> mỗi lần cắm/chạm là 1 nhịp nhấn-nhả ({"ev":"b9"} có mốc thời gian board).
  holes: {
    rounds: 3,
    howto() { return `Khi nghe bíp, cắm chốt (hoặc chạm ngón) lần lượt vào đủ 9 lỗ, NHANH và CHÍNH XÁC nhất có thể — mỗi lỗ chạm rồi nhấc ra. Làm 3 vòng; vòng ĐẠT khi xong 9 lỗ trong ${xemTruoc("holes").limit} giây.`; },
    stage() {
      $("#rStage").innerHTML = `<div class="holes-wrap"><div class="holes" id="hGrid">${Array.from({ length: 9 }, (_, k) => `<div class="hole" id="h${k}">${k + 1}</div>`).join("")}</div><div class="holes-side"><div class="st-big" id="hTime" style="margin-top:0">0.0 s</div><div class="muted" style="text-align:center">thời gian vòng này</div><div class="st-big" id="hCount" style="font-size:22px">0/9 lỗ</div><div class="muted small" style="text-align:center" id="hBest"></div></div></div>`;
      RUN.hTaps = 0; RUN.hT0 = null;
    },
    draw() {
      if (!$("#hTime")) return;
      if (RUN.hT0 != null && RUN.hRunning) $("#hTime").textContent = `${((performance.now() - RUN.hT0) / 1000).toFixed(1)} s`;
    },
    fill(n) { for (let k = 0; k < 9; k++) $(`#h${k}`)?.classList.toggle("on", k < n); $("#hCount").textContent = `${n}/9 lỗ`; },
    async run() {
      const out = [];
      const A = batDauTheoDoi("holes");
      for (let r = 0; r < this.rounds; r++) {
        const limit = A.P.limit;
        this.fill(0); RUN.hRunning = false; $("#hTime").textContent = "0.0 s";
        await phase(`Vòng ${r + 1}/${this.rounds} — chuẩn bị, tay đặt cạnh bảng`, 3);
        const taps = [], holds = [];
        let pressT = null;
        const tGo = S.frame?.t ?? null;            // mốc thời gian board lúc ra hiệu lệnh
        const onEv = (e) => {
          if (e.ev !== "b9" || RUN.abort) return;
          if (e.v === 1) { pressT = e.t; taps.push(e.t); this.fill(Math.min(9, taps.length)); }
          else if (pressT != null) { holds.push(e.t - pressT); pressT = null; }
        };
        S.evListeners.add(onEv);
        cmd("BEEP 120");
        RUN.hT0 = performance.now(); RUN.hRunning = true;
        try {
          await phase(`CẮM / CHẠM ĐỦ 9 LỖ! (giới hạn ${limit} s)`, limit, () => taps.length >= 9);
        } finally {
          S.evListeners.delete(onEv);
          RUN.hRunning = false;
        }
        const n = Math.min(9, taps.length);
        const t9 = n >= 9 ? taps[8] : null;
        const timeS = t9 != null && tGo != null ? (t9 - tGo) / 1000 : (performance.now() - RUN.hT0) / 1000;
        const gaps = taps.slice(0, 9).map((t, k, a) => (k ? t - a[k - 1] : null)).filter((x) => x != null);
        const rhythm = gaps.length >= 3 ? clamp(1 - sd(gaps) / avg(gaps), 0, 1) : 0;
        const okR = n >= 9 && timeS <= limit + 0.5;
        out.push({ taps: n, time_s: +timeS.toFixed(2), complete: n >= 9, avg_gap_ms: Math.round(avg(gaps)) || null, rhythm: +rhythm.toFixed(2), avg_hold_ms: Math.round(avg(holds)) || null, L: A.L, limit_s: limit, ok: okR });
        A.them(okR, n >= 9 ? timeS : limit);
        $("#hTime").textContent = `${timeS.toFixed(1)} s`;
        const best = out.filter((o) => o.complete).map((o) => o.time_s);
        $("#hBest").textContent = best.length ? `Tốt nhất: ${Math.min(...best).toFixed(1)} s` : "";
        cmd(n >= 9 ? "BEEP 60" : "BEEP 400");
        setProg((r + 1) / this.rounds);
        if (r < this.rounds - 1) await phase("Nghỉ, rút chốt ra", 6);
        await A.sauLuot();
      }
      const adapt = A.ketThuc();
      const done = out.filter((o) => o.complete);
      const best = done.length ? Math.min(...done.map((o) => o.time_s)) : null;
      // 9 lần cắm/chạm: <= 10 s đạt tối đa, >= 40 s = 0 (có thể chỉnh khi có số liệu chuẩn của nhóm)
      const timeScore = best != null ? clamp((40 - best) / 30, 0, 1) * 100 : 0;
      const completion = Math.max(...out.map((o) => o.taps)) / 9;
      const rhythm = avg(out.map((o) => o.rhythm));
      const score = Math.round(best != null ? 0.8 * timeScore + 0.2 * rhythm * 100 : 0.5 * completion * 100 * 0.5);
      return {
        score,
        summary: best != null ? `Tốt nhất ${best.toFixed(1)} s cho 9 lỗ · nhịp đều ${Math.round(rhythm * 100)}%` : `Chưa xong 9 lỗ (được ${Math.max(...out.map((o) => o.taps))}/9)`,
        metrics: { rounds: out, best_time_s: best, rhythm: +rhythm.toFixed(2), note: "9 công tắc đáy lỗ nối song song: đếm số lần cắm/chạm, không biết lỗ nào; thời gian theo đồng hồ board", adapt },
        table: `<table><tr><th>Vòng</th><th>Số lỗ</th><th>Thời gian / giới hạn</th><th>Khoảng cách TB giữa 2 lỗ</th><th>Nhịp đều</th><th>Giữ mỗi lần chạm</th></tr>${out.map((o, k) => `<tr><td>${k + 1}</td><td>${o.taps}/9${o.complete ? "" : ' <span class="flag">chưa đủ</span>'}</td><td>${o.time_s} / ${o.limit_s} s ${o.ok ? "✔" : '<span class="flag">✘</span>'}</td><td>${o.avg_gap_ms ?? "–"} ms</td><td>${Math.round(o.rhythm * 100)}%</td><td>${o.avg_hold_ms ?? "–"} ms</td></tr>`).join("")}</table>`,
      };
    },
  },

  // ---------------- 4. xoay núm
  rotate: {
    trials: 10, limit: 8,
    howto() { const P = xemTruoc("rotate"); return `Xoay núm để kim tới vạch đỏ và giữ ở đó một chút (dung sai ±${P.tolDeg}°). 10 mục tiêu, xa nhất ${P.maxDeg}° mỗi chiều, mỗi mục tiêu tối đa ${this.limit} giây. Xoay cả hai chiều để tập cổ tay.`; },
    stage() {
      $("#rStage").innerHTML = `<svg class="dial" viewBox="-120 -120 240 240"><circle r="100" fill="#fff" stroke="#c9d8e8" stroke-width="10"/>${Array.from({ length: 20 }, (_, k) => `<line x1="0" y1="-86" x2="0" y2="-78" stroke="#9fb4c9" stroke-width="3" transform="rotate(${k * 18})"/>`).join("")}<line id="rTgt" x1="0" y1="0" x2="0" y2="-100" stroke="#e54848" stroke-width="8" stroke-linecap="round" opacity=".6"/><line id="rNeedle" x1="0" y1="0" x2="0" y2="-80" stroke="var(--ex4)" stroke-width="10" stroke-linecap="round"/><circle r="16" fill="var(--ex4)"/></svg><div class="st-big" id="rMsg" style="margin-top:0"></div>`;
      RUN.tgt = 0;
    },
    draw() {
      const f = S.frame; if (!f || !$("#rNeedle")) return;
      $("#rNeedle").setAttribute("transform", `rotate(${f.enc * 18})`);
      $("#rTgt").setAttribute("transform", `rotate(${RUN.tgt * 18})`);
      $("#rMsg").textContent = `Kim ${f.enc * DO_MOI_NAC}° → mục tiêu ${RUN.tgt > 0 ? "+" : ""}${RUN.tgt * DO_MOI_NAC}°`;
    },
    async run() {
      cmd("ENC0");
      await phase("Chuẩn bị", 2);
      const A = batDauTheoDoi("rotate");
      const res = []; let mn = 0, mx = 0, sign = Math.random() < 0.5 ? 1 : -1, prev = 0;
      for (let k = 0; k < this.trials; k++) {
        // mục tiêu: đổi chiều mỗi lượt, độ lớn ngẫu nhiên từ 1/3 tới góc tối đa của mức hiện tại
        const P = A.P, lo = Math.max(1, Math.ceil(P.maxSteps / 3));
        let t;
        do { t = sign * (lo + Math.floor(Math.random() * (P.maxSteps - lo + 1))); } while (t === prev);
        sign = -sign; prev = t; RUN.tgt = t;
        if (demo()) cmd(`SIM ROT ${t}`);
        cmd("BEEP 40");
        let holdStart = null, reached = false;
        const el = await phase(`Xoay tới ${t > 0 ? "+" : ""}${t * DO_MOI_NAC}° (±${P.tolDeg}°)`, this.limit, (e) => {
          const p = S.frame?.enc ?? 0; mn = Math.min(mn, p); mx = Math.max(mx, p);
          if (Math.abs(p - t) <= P.tolSteps) { holdStart ??= e; if (e - holdStart >= 0.4) { reached = true; return true; } } else holdStart = null;
          return false;
        });
        res.push({ target: t, target_deg: t * DO_MOI_NAC, reached, time: +el.toFixed(2), L: A.L });
        A.them(reached, reached ? el : this.limit);
        setProg((k + 1) / this.trials);
        await A.sauLuot();
      }
      const adapt = A.ketThuc();
      const ok = res.filter((r) => r.reached);
      const score = Math.round(avg(res.map((r) => (r.reached ? 100 * clamp((8 - r.time) / 7, 0.35, 1) : 0))));
      return {
        score, summary: `Đạt ${ok.length}/${res.length} mục tiêu · TB ${avg(ok.map((r) => r.time)).toFixed(1)} s · biên độ ${(mx - mn) * DO_MOI_NAC}°`,
        metrics: { targets: res, success: ok.length, total: res.length, avg_time_s: +avg(ok.map((r) => r.time)).toFixed(2), range_steps: mx - mn, range_deg: (mx - mn) * DO_MOI_NAC, adapt },
        table: `<table><tr><th>Mục tiêu</th><th>Mức</th><th>Kết quả</th><th>Thời gian</th></tr>${res.map((r) => `<tr><td>${r.target > 0 ? "+" : ""}${r.target_deg}°</td><td>L${r.L}</td><td>${r.reached ? "✔ đạt" : '<span class="flag">✘ chưa đạt</span>'}</td><td>${r.time} s</td></tr>`).join("")}</table>`,
      };
    },
  },

  // ---------------- 5. thanh trượt
  slider: {
    segs: 5, segDur: 8,
    howto() { const P = xemTruoc("slider"); return `Kéo thanh trượt để khối màu luôn nằm trong vạch đỏ. Vạch đỏ chạy qua lại ${P.speed} mm/s; sai số cho phép ±${P.tolMm} mm. 5 đoạn × 8 giây — đoạn ĐẠT khi bám trong vạch ≥ 70% thời gian.`; },
    stage() { $("#rStage").innerHTML = `<div class="track"><div class="tgt" id="sTgt"></div><div class="you" id="sYou"></div></div><div class="st-big" id="sMsg">Giữ khối màu trong vạch đỏ</div>`; RUN.tp = 10; RUN.tolPct = xemTruoc("slider").tolPct; },
    draw() {
      const f = S.frame; if (!f || !$("#sYou")) return;
      $("#sYou").style.left = `${(f.pot / 4095) * 100}%`;
      $("#sTgt").style.left = `${RUN.tp}%`;
      $("#sTgt").style.width = `${Math.max(2, 2 * (RUN.tolPct || 8))}%`;   // bề rộng vạch = ± sai số cho phép
      $("#sTgt").style.marginLeft = `-${Math.max(1, RUN.tolPct || 4)}%`;
    },
    async run() {
      const A = batDauTheoDoi("slider");
      // vạch chạy đều qua lại giữa 10% và 90% hành trình với tốc độ của mức hiện tại
      const tri = (dist) => { const span = 80, d = dist % (2 * span); return 10 + (d < span ? d : 2 * span - d); };
      let dist = 0;
      RUN.tp = tri(0); RUN.tolPct = A.P.tolPct;
      if (demo()) cmd(`SIM POT ${Math.round(RUN.tp)}`);
      await phase("Chuẩn bị: kéo tới vạch đỏ", 3);
      const s = [], segs = []; let lastSim = 0;
      const total = this.segs * this.segDur;
      for (let g = 0; g < this.segs; g++) {
        const P = A.P, seg = []; let lastEl = 0;
        RUN.tolPct = P.tolPct;
        await phase(`BÁM THEO VẠCH ĐỎ — đoạn ${g + 1}/${this.segs}`, this.segDur, (el) => {
          dist += (el - lastEl) * P.speedPct; lastEl = el;
          RUN.tp = tri(dist);
          if (demo() && el - lastSim > 0.2) { lastSim = el; cmd(`SIM POT ${Math.round(RUN.tp)}`); }
          if (S.frame) { const x = { t: RUN.tp, y: (S.frame.pot / 4095) * 100 }; s.push(x); seg.push(x); }
          setProg((g * this.segDur + el) / total);
          const e = seg.length ? Math.abs(seg.at(-1).t - seg.at(-1).y) : 0;
          $("#sMsg").textContent = e <= P.tolPct ? "👍 Tốt lắm!" : "Kéo theo vạch đỏ";
        });
        lastSim = 0;
        const inTol = seg.length ? seg.filter((x) => Math.abs(x.t - x.y) <= P.tolPct).length / seg.length : 0;
        segs.push({ L: A.L, speed_mm_s: P.speed, tol_mm: P.tolMm, within_pct: Math.round(inTol * 100), ok: inTol >= 0.7 });
        A.them(inTol >= 0.7, inTol);
        await A.sauLuot();
      }
      const adapt = A.ketThuc();
      const err = s.map((x) => Math.abs(x.t - x.y));
      const mae = avg(err), within = (err.filter((e) => e <= 10).length / Math.max(1, err.length)) * 100;
      const ys = s.map((x) => x.y), range = ys.length ? Math.max(...ys) - Math.min(...ys) : 0;
      const score = Math.round(0.6 * within + 0.4 * Math.max(0, 100 - 2 * mae));
      return {
        score, summary: `Sai lệch TB ${mae.toFixed(1)}% · trong vạch ${Math.round(within)}% thời gian`,
        metrics: { duration_s: total, mean_error_pct: +mae.toFixed(1), within10_pct: Math.round(within), range_pct: Math.round(range), segments: segs, slider_mm: SLIDER_MM, adapt },
        table: `<table><tr><th>Đoạn</th><th>Mức</th><th>Tốc độ vạch</th><th>Sai số cho phép</th><th>Bám trong vạch</th></tr>${segs.map((g, k) => `<tr><td>${k + 1}</td><td>L${g.L}</td><td>${g.speed_mm_s} mm/s</td><td>±${g.tol_mm} mm</td><td>${g.within_pct}% ${g.ok ? "✔" : '<span class="flag">✘</span>'}</td></tr>`).join("")}</table><table><tr><th>Sai lệch trung bình</th><td>${mae.toFixed(1)} %</td></tr><tr><th>Thời gian nằm trong vạch (±10%)</th><td>${Math.round(within)} %</td></tr><tr><th>Biên độ kéo được</th><td>${Math.round(range)} % hành trình${range < 60 ? ' <span class="flag">(hẹp — kiểm tra thanh trượt hoặc tập thêm biên độ)</span>' : ""}</td></tr></table>`,
      };
    },
  },

  // ---------------- 6. game phản xạ
  game: {
    trials: 15,
    howto() { const P = xemTruoc("game"); return `Khi một đèn sáng (kèm tiếng bíp), nhấn NGAY nút cùng số trên board trong lúc đèn còn sáng (${(P.lightMs / 1000).toFixed(1)} s). Dùng ${P.nBtn} nút${P.decoy ? `. ĐÈN ĐỎ (số 3) là đèn ĐÁNH LỪA: thấy đèn đỏ thì KHÔNG nhấn` : ""}. 15 lượt; sau mỗi 5 lượt web tự chỉnh mức khó.`; },
    stage() { $("#rStage").innerHTML = `<div class="game-leds">${[0, 1, 2, 3].map((k) => `<div class="game-led" id="gl${k}" style="--lc:${LED_COLORS[k]}">${k + 1}</div>`).join("")}</div><div class="game-msg" id="gMsg">Nhìn đèn trên board hoặc trên màn hình</div>`; this.mark(xemTruoc("game")); },
    light(k, on) { const e = $(`#gl${k}`); if (e) e.classList.toggle("on", on); },
    /** nút đang dùng theo mức khó: 2 nút {1,2} · 3 nút {1,2,3} · 4 nút; có đánh lừa thì đèn 3 (đỏ) = "đừng nhấn" */
    buttons(P) {
      const act = P.nBtn <= 2 ? [1, 2] : P.nBtn === 3 ? [1, 2, 3] : [1, 2, 3, 4];
      const decoy = P.decoy && act.includes(3);
      return { act, decoy, go: decoy ? act.filter((b) => b !== 3) : act };
    },
    mark(P) {
      const { act, decoy } = this.buttons(P);
      for (let k = 0; k < 4; k++) { const e = $(`#gl${k}`); if (!e) continue; e.classList.toggle("unused", !act.includes(k + 1)); e.classList.toggle("decoy", decoy && k === 2); }
    },
    cleanup() { cmd("LEDS AUTO"); for (let k = 0; k < 4; k++) RUNNERS.game.light(k, false); },
    async run() {
      for (let k = 1; k <= 4; k++) cmd(`LED ${k} 0`);
      const A = batDauTheoDoi("game");
      const res = [];
      for (let n = 0; n < this.trials; n++) {
        const P = A.P, { decoy, go } = this.buttons(P);
        this.mark(P);
        await phase(`Lượt ${n + 1}/${this.trials} — chờ đèn…`, 1 + Math.random() * 1.2);
        const isDecoy = decoy && Math.random() < 0.25;
        const k = isDecoy ? 2 : go[Math.floor(Math.random() * go.length)] - 1;
        // board trả mốc thời gian lúc LED sáng và lúc nhấn nút -> phản xạ thật, không dính trễ USB/trình duyệt
        const ackP = waitEvent((e) => e.ack === "LED" && e.i === k + 1 && e.v === 1, 1500);
        const pressP = waitEvent((e) => e.ev === "game" && e.v === 1, P.lightMs + 250);  // +250 ms cho trễ truyền
        this.light(k, true); cmd(`LED ${k + 1} 1`); cmd("BEEP 50");
        const t0 = performance.now();
        setPhase(isDecoy ? "…" : "NHẤN NGAY!");
        const [ack, ev] = await Promise.all([ackP, pressP]);
        const boardRt = ack && ev && ack.t != null && ev.t != null ? ev.t - ack.t : null;
        const rt = boardRt != null && boardRt >= 0 ? boardRt : Math.round(performance.now() - t0);
        this.light(k, false); cmd(`LED ${k + 1} 0`);
        if (RUN.abort) throw new Error("abort");
        let r;
        if (isDecoy) r = ev ? { led: k + 1, decoy: true, ok: false, pressed: ev.i, rt } : { led: k + 1, decoy: true, ok: true };
        else if (!ev || rt > P.lightMs) r = { led: k + 1, ok: false, miss: true };
        else if (ev.i === k + 1) r = { led: k + 1, ok: true, rt };
        else r = { led: k + 1, ok: false, pressed: ev.i, rt };
        r.L = A.L; r.light_ms = P.lightMs;
        res.push(r);
        $("#gMsg").textContent = r.decoy ? (r.ok ? "✔ Không bị lừa!" : "✘ Đèn đỏ là đánh lừa — không nhấn") : r.miss ? "⏱ Hết giờ" : r.ok ? `✔ ${rt} ms` : `✘ Nhấn nút ${r.pressed}, đèn là ${k + 1}`;
        A.them(r.ok, r.decoy ? null : r.ok ? r.rt : P.lightMs);
        setProg((n + 1) / this.trials);
        await A.sauLuot();
      }
      const adapt = A.ketThuc();
      const ok = res.filter((r) => r.ok && !r.decoy), rts = ok.map((r) => r.rt);
      const nDung = res.filter((r) => r.ok).length;   // gồm cả lượt đánh lừa mà không nhấn
      const acc = (nDung / res.length) * 100, mean = avg(rts);
      const lua = res.filter((r) => r.decoy);
      const score = Math.round(acc * 0.5 + 50 * clamp((1500 - (mean || 1500)) / 1100, 0, 1));
      const byBtn = [1, 2, 3, 4].map((b) => { const r = ok.filter((x) => x.led === b).map((x) => x.rt); return r.length ? Math.round(avg(r)) : null; });
      return {
        score, summary: `Đúng ${nDung}/${res.length} · phản xạ TB ${Math.round(mean) || "–"} ms · nhanh nhất ${rts.length ? Math.min(...rts) : "–"} ms`,
        metrics: { trials: res, n_trials: res.length, correct: nDung, accuracy_pct: Math.round(acc), avg_rt_ms: Math.round(mean) || null, best_rt_ms: rts.length ? Math.min(...rts) : null, misses: res.filter((r) => r.miss).length, wrong: res.filter((r) => !r.ok && !r.miss).length, decoys: lua.length, decoys_fooled: lua.filter((r) => !r.ok).length, avg_rt_by_button_ms: byBtn, note: "phản xạ đo bằng đồng hồ của board (từ lúc LED sáng tới lúc nút được nhấn)", adapt },
        table: `<table><tr><th>Đúng</th><td>${nDung}/${res.length} (${Math.round(acc)}%)</td></tr>${lua.length ? `<tr><th>Đèn đỏ đánh lừa</th><td>${lua.length} lần · bị lừa ${lua.filter((r) => !r.ok).length}</td></tr>` : ""}<tr><th>Phản xạ trung bình</th><td>${Math.round(mean) || "–"} ms</td></tr><tr><th>Theo nút (1–4)</th><td>${byBtn.map((v) => v ?? "–").join(" · ")} ms</td></tr><tr><th>Bỏ lỡ / nhấn sai</th><td>${res.filter((r) => r.miss).length} / ${res.filter((r) => !r.ok && !r.miss).length}</td></tr></table>`,
      };
    },
  },
};

// ------------------------------------------------------------------ tiến triển
const EX_COLORS = { finger: "#1e88e5", grip: "#43a047", holes: "#fb8c00", rotate: "#7e57c2", slider: "#1565c0", game: "#ef6c00" };
function renderProgress() {
  const ss = S.sessions;
  const td = xuHuongHFI(ss);
  lineChart($("#chOverall"), [{ name: "HFI theo ngày", color: "#9fb4c9", points: dailyScores(ss) }, { name: `EWMA (α = ${EWMA_ALPHA})`, color: "#1e6fd9", points: td.smooth || [] }], { ymin: 0, ymax: 100 });
  $("#hfiNote").innerHTML = td.hfi == null ? "" : `HFI = Σ wᵢ·sᵢ (w = ${ACTIVE_EX.map((k) => `${KM_TEN[k]} ${Math.round(TRONG_SO[k] * 100)}%`).join(", ")}) · hiện tại <b>${Math.round(td.hfi)}</b> · EWMA <b>${td.ewma}</b> · độ dốc 4 tuần (hồi quy tuyến tính) <b>${td.slope == null ? "–" : `${td.slope >= 0 ? "+" : ""}${td.slope.toFixed(2)} điểm/tuần`}</b>`;
  renderMucKhoChart();
  lineChart($("#chEx"), ACTIVE_EX.map((k) => ({ name: EX[k].title, color: EX_COLORS[k], points: ss.filter((s) => s.exercise === k).map((s) => ({ x: s.started, y: s.score })) })), { ymin: 0, ymax: 100 });
  const fcol = ["#1e88e5", "#43a047", "#fb8c00", "#7e57c2", "#e53935"], names = fingerNames();
  const fss = ss.filter((s) => s.exercise === "finger" && s.metrics?.fingers);
  lineChart($("#chFingers"), names.map((n, i) => ({ name: n, color: fcol[i], points: fss.map((s) => ({ x: s.started, y: toUnit(s.metrics.fingers[i].peak, i) })) })), { fmt: (v) => v.toFixed(allCalibrated() ? 1 : 0) });
  $("#unitNote").textContent = unitLabel();
  const gs = ss.filter((s) => s.exercise === "game" && s.metrics?.avg_rt_ms);
  const grs = ss.filter((s) => s.exercise === "grip");
  const box = $("#chReact");
  box.innerHTML = `<div id="chRT"></div><div id="chGrip"></div>`;
  lineChart($("#chRT"), [{ name: "Phản xạ TB (ms)", color: "#ef6c00", points: gs.map((s) => ({ x: s.started, y: s.metrics.avg_rt_ms })) }], { h: 150, empty: "Chưa chơi game phản xạ." });
  lineChart($("#chGrip"), [{ name: `Bóp tay (${allCalibrated() ? "kg" : "k"})`, color: "#43a047", points: grs.map((s) => ({ x: s.started, y: toUnit(s.metrics.peak || 0, 5) })) }], { h: 150, empty: "Chưa tập bóp tay." });

  $("#sessTable").innerHTML = ss.length ? `<table><tr><th>Thời gian</th><th>Bài tập</th><th>Điểm</th><th>Mức khó</th><th>Tóm tắt</th><th></th></tr>${[...ss].reverse().map((s) => `<tr><td>${fmtDate(s.started)}</td><td>${EX[s.exercise]?.ico || ""} ${EX[s.exercise]?.title || s.exercise}${s.demo ? ' <span class="muted small">(mô phỏng)</span>' : ""}</td><td><b>${Math.round(s.score)}</b></td><td class="small">${s.metrics?.adapt ? `L${s.metrics.adapt.L_dau}${s.metrics.adapt.L_cuoi !== s.metrics.adapt.L_dau ? "→" + s.metrics.adapt.L_cuoi : ""} · đạt ${Math.round((s.metrics.adapt.ti_le_dat || 0) * 100)}%` : "–"}</td><td class="small">${esc(sessSummary(s))}</td><td><button class="btn ghost" data-dels="${s.id}">Xoá</button></td></tr>`).join("")}</table>` : `<p class="muted">Chưa có buổi tập.</p>`;
}
function sessSummary(s) {
  const m = s.metrics || {};
  switch (s.exercise) {
    case "finger": return (m.fingers || []).map((f) => `${f.name.replace("Ngón ", "")} ${f.score}`).join(" · ");
    case "grip": return `đỉnh ${fmtForce(m.peak || 0, 5)} · giữ ${Math.round((m.endurance || 0) * 100)}%`;
    case "rotate": return `đạt ${m.success}/${m.total} · ${m.avg_time_s}s · biên độ ${m.range_deg != null ? m.range_deg + "°" : m.range_steps + " nấc"}`;
    case "slider": return `sai lệch ${m.mean_error_pct}% · trong vạch ${m.within10_pct}%`;
    case "game": return `đúng ${m.correct}/${m.n_trials ?? m.trials} · ${m.avg_rt_ms ?? "–"} ms`;
    case "holes": return `tốt nhất ${m.best_time_s ?? "–"} s · ${m.rounds?.map((r) => `${r.taps}/9`).join(", ")} · nhịp đều ${Math.round((m.rhythm || 0) * 100)}%`;
    default: return "";
  }
}
$("#sessTable").addEventListener("click", async (e) => {
  const b = e.target.closest("[data-dels]"); if (!b) return;
  if (!confirm("Xoá buổi tập này?")) return;
  await api(`/api/sessions/${b.dataset.dels}`, { method: "DELETE" });
  await refreshPatientData(); renderProgress();
});

// ------------------------------------------------------------------ trợ lý AI
function renderAI() {
  $("#aiModel").textContent = `Model: ${S.aiModel || "gpt-5.4-mini"} (cấu hình trên Vercel) · ${SETTINGS.ai_code ? "đã nhập mã truy cập AI" : "CHƯA nhập mã truy cập AI (vào Cài đặt)"}`;
  const last = S.ai.find((r) => r.kind === "phan_tich");
  if (last && !$("#aiReport").dataset.fresh) $("#aiReport").innerHTML = `<div class="muted small">Phân tích lúc ${fmtDate(last.created)}</div>${md(last.text)}`;
  $("#aiHistory").innerHTML = S.ai.length ? S.ai.map((r) => `<details class="hist-item"><summary>${fmtDate(r.created)} · ${r.kind === "phan_tich" ? "Phân tích" : "Hỏi: " + esc((r.question || "").slice(0, 60))}</summary><div class="md">${md(r.text)}</div></details>`).join("") : `<p class="muted">Chưa có.</p>`;
  renderChat();
}
$("#btnAnalyze").addEventListener("click", async () => {
  if (!S.pid) return toast("Chưa chọn người tập");
  const b = $("#btnAnalyze"); b.disabled = true;
  $("#aiReport").innerHTML = `<span class="spin"></span>ChatGPT đang đọc số liệu và phân tích…`;
  try {
    const r = await api("/api/ai/analyze", { body: { patient_id: S.pid } });
    $("#aiReport").dataset.fresh = "1";
    $("#aiReport").innerHTML = `<div class="muted small">Phân tích lúc ${fmtDate(r.created)} · ${esc(r.model)}</div>${md(r.text)}`;
    S.ai = await api(`/api/patients/${S.pid}/ai`); renderOverview();
    $("#aiHistory").innerHTML = S.ai.map((x) => `<details class="hist-item"><summary>${fmtDate(x.created)} · ${x.kind === "phan_tich" ? "Phân tích" : "Hỏi: " + esc((x.question || "").slice(0, 60))}</summary><div class="md">${md(x.text)}</div></details>`).join("");
  } catch (err) { $("#aiReport").innerHTML = `<p class="flag">${esc(err.message)}</p>`; }
  finally { b.disabled = false; }
});
function renderChat() {
  const log = S.chat[S.pid] || [];
  $("#chatLog").innerHTML = log.length ? log.map((m) => `<div class="msg ${m.role === "user" ? "user" : "bot"}">${m.role === "user" ? esc(m.content) : `<div class="md">${md(m.content)}</div>`}</div>`).join("") : `<p class="muted small">Hỏi trợ lý về kết quả tập, ngón yếu, cách tập tại nhà…</p>`;
  $("#chatLog").scrollTop = 1e9;
}
async function sendChat(text) {
  if (!S.pid) return toast("Chưa chọn người tập");
  const log = (S.chat[S.pid] ||= []);
  log.push({ role: "user", content: text });
  renderChat();
  $("#chatLog").insertAdjacentHTML("beforeend", `<div class="msg bot" id="typing"><span class="spin"></span>Đang trả lời…</div>`);
  try {
    const r = await api("/api/ai/chat", { body: { patient_id: S.pid, messages: log } });
    log.push({ role: "assistant", content: r.text });
  } catch (err) { log.push({ role: "assistant", content: `⚠ ${err.message}` }); }
  renderChat();
}
$("#chatForm").addEventListener("submit", (e) => { e.preventDefault(); const v = $("#chatInput").value.trim(); if (v) { $("#chatInput").value = ""; sendChat(v); } });
$$(".chip").forEach((c) => c.addEventListener("click", () => sendChat(c.textContent)));

// ------------------------------------------------------------------ cài đặt
async function loadSettings() {
  S.settings = clone(SETTINGS);
  const st = S.settings;
  $("#setCode").value = st.ai_code || "";
  $("#setTF").value = st.target_finger_counts; $("#setTG").value = st.target_grip_counts;
  S.cal = [...(st.counts_per_kg || [null, null, null, null, null, null])];
  $("#calTable").innerHTML = `<table class="small"><tr><th>Kênh</th><th>Đang đọc</th><th>Số đếm / kg</th><th></th></tr>${[0, 1, 2, 3, 4, 5].map((i) => `<tr><td>${i === 5 ? "Bóp tay" : `Phím ${i + 1} · ${fingerNames()[i]}`}</td><td id="calLive${i}">–</td><td id="calVal${i}">${S.cal[i] ? Math.round(S.cal[i]) : "chưa"}</td><td><button class="btn ghost" data-cal="${i}">Hiệu chuẩn</button> <button class="btn ghost" data-uncal="${i}">Xoá</button></td></tr>`).join("")}</table>`;
  $("#dbInfo").textContent = `Trên máy này: ${DB.patients.length} người tập · ${DB.sessions.length} buổi tập · ${DB.ai.length} lần hỏi AI.`;
  renderConn();
}
function renderCalLive() { for (let i = 0; i < 6; i++) { const e = $(`#calLive${i}`); if (e && S.frame) e.textContent = S.frame.f[i] == null ? "—" : Math.round(forceOf(S.frame, i)); } }
$("#calTable").addEventListener("click", (e) => {
  const b = e.target.closest("button"); if (!b) return;
  if (b.dataset.cal) {
    const i = Number(b.dataset.cal), mass = Number($("#calMass").value), v = forceOf(S.frame, i);
    if (!(mass > 0) || v < 200) return toast("Đặt vật lên phím trước (số đọc phải > 200), nhập khối lượng > 0");
    S.cal[i] = v / mass; $(`#calVal${i}`).textContent = Math.round(S.cal[i]); toast("Nhớ bấm Lưu cài đặt");
  }
  if (b.dataset.uncal) { S.cal[Number(b.dataset.uncal)] = null; $(`#calVal${b.dataset.uncal}`).textContent = "chưa"; }
});
$("#btnSaveSettings").addEventListener("click", async () => {
  const body = { ai_code: $("#setCode").value.trim(), target_finger_counts: Number($("#setTF").value) || 8000, target_grip_counts: Number($("#setTG").value) || 60000, counts_per_kg: S.cal };
  try { await api("/api/settings", { body }); toast("✔ Đã lưu cài đặt"); await loadSettings(); await refreshStatus(); } catch (err) { toast(err.message); }
});
$("#btnBackup").addEventListener("click", () => {
  const blob = new Blob([JSON.stringify({ app: "rehabboard", version: 1, exported: new Date().toISOString(), db: DB, settings: { ...SETTINGS, ai_code: "" } }, null, 1)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `rehabboard-saoluu-${new Date().toISOString().slice(0, 10)}.json`;
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
});
$("#fileRestore").addEventListener("change", async (e) => {
  const f = e.target.files[0]; if (!f) return;
  try {
    const o = JSON.parse(await f.text());
    if (o.app !== "rehabboard" || !o.db || !Array.isArray(o.db.patients)) throw new Error("File không phải bản sao lưu RehabBoard");
    if (!confirm(`Khôi phục ${o.db.patients.length} người tập, ${o.db.sessions.length} buổi tập? Dữ liệu hiện có trên máy này sẽ bị THAY THẾ.`)) return;
    DB = o.db; saveDB();
    if (o.settings) { SETTINGS = { ...DEFAULT_SETTINGS, ...o.settings, ai_code: SETTINGS.ai_code }; saveSettings(); }
    await loadPatients(); await refreshPatientData(); await loadSettings(); toast("✔ Đã khôi phục dữ liệu");
  } catch (err) { toast(err.message, 5000); } finally { e.target.value = ""; }
});

async function refreshStatus() { const st = await api("/api/status"); S.status = { ...S.status, ...st }; renderConn(); }

// ------------------------------------------------------------------ nút chung
$("#btnTare").addEventListener("click", () => { cmd("TARE"); toast("Đang đặt 0 — không chạm vào phím…"); });
$("#btnLedTest").addEventListener("click", async () => {
  for (let k = 1; k <= 4; k++) { cmd(`LED ${k} 1`); await new Promise((r) => setTimeout(r, 300)); cmd(`LED ${k} 0`); }
  cmd("LEDS AUTO");
});

// ------------------------------------------------------------------ khởi động
$$(".btn-ble").forEach((b) => b.addEventListener("click", () => BOARD.connectBLE()));
$$(".btn-usb").forEach((b) => b.addEventListener("click", () => BOARD.connectUSB()));
$$(".btn-disconnect").forEach((b) => b.addEventListener("click", () => BOARD.disconnect()));
if (!navigator.bluetooth) $$(".btn-ble").forEach((b) => (b.title = "Trình duyệt không hỗ trợ Web Bluetooth — dùng Chrome/Edge"));

// ------------------------------------------------------------------ dùng không cần mạng (PWA)
// sw.js lưu giao diện vào máy; hồ sơ & buổi tập vốn đã nằm trong localStorage, Bluetooth/USB không cần Internet.
if ("serviceWorker" in navigator && /^https:|^http:\/\/localhost/.test(location.href)) {
  window.addEventListener("load", () => navigator.serviceWorker.register("sw.js").catch((e) => console.warn("SW", e)));
}
function renderOnline() { $("#offline").classList.toggle("hidden", navigator.onLine); }
window.addEventListener("online", () => { renderOnline(); toast("🌐 Đã có mạng lại — Trợ lý AI dùng được"); });
window.addEventListener("offline", () => { renderOnline(); toast("📴 Mất mạng — vẫn kết nối board, tập và lưu kết quả bình thường. Trợ lý AI cần Internet.", 6000); });
renderOnline();
let installEv = null;
window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); installEv = e; $("#btnInstall").classList.remove("hidden"); });
window.addEventListener("appinstalled", () => { installEv = null; $("#btnInstall").classList.add("hidden"); toast("✔ Đã cài RehabBoard — mở từ màn hình chính / menu Start, dùng được cả khi không có mạng", 6000); });
// bảng "Không cần mạng": trạng thái mạng, bản lưu ngoại tuyến, việc làm được / cần mạng, dữ liệu trên máy
const OFFLINE_FILES = ["./", "./index.html", "./style.css", "./adapt.js", "./app.js", "./manifest.webmanifest", "./icons/icon-192.png", "./icons/icon-512.png"];  // giống FILES trong sw.js
async function trangThaiNgoaiTuyen() {
  let reg = null, n = 0, cacheName = null;
  try { reg = "serviceWorker" in navigator ? await navigator.serviceWorker.getRegistration() : null; } catch { /* bỏ qua */ }
  try {
    cacheName = (await caches.keys()).find((k) => k.startsWith("rehabboard-")) || null;
    if (cacheName) n = (await (await caches.open(cacheName)).keys()).length;
  } catch { /* trình duyệt không hỗ trợ */ }
  return { swOk: !!(reg && reg.active), n, cacheName, ready: !!(reg && reg.active) && n >= OFFLINE_FILES.length };
}
async function moBangNgoaiTuyen() {
  const dlg = $("#offlineDlg"), body = $("#offBody");
  dlg.classList.remove("hidden");
  body.innerHTML = `<p><span class="spin"></span>Đang kiểm tra…</p>`;
  const st = await trangThaiNgoaiTuyen(), online = navigator.onLine;
  const nP = DB.patients.length, nS = DB.sessions.length;
  const luuOk = st.ready
    ? `<div class="off-state ok">✔ Web <b>đã lưu sẵn trên máy này</b> (${st.n} tệp) — mất mạng vẫn mở và dùng được.</div>`
    : !("serviceWorker" in navigator)
      ? `<div class="off-state bad">✘ Trình duyệt này không hỗ trợ dùng ngoại tuyến. Hãy dùng Chrome hoặc Edge.</div>`
      : `<div class="off-state bad">⚠ Web <b>chưa lưu xong</b> trên máy này (${st.n}/${OFFLINE_FILES.length} tệp). ${online ? "Bấm <b>Lưu bản ngoại tuyến</b> bên dưới." : "Cần mở trang một lần khi có mạng."}</div>`;
  body.innerHTML = `
    <div class="off-state ${online ? "ok" : "warn"}">${online ? "🌐 Đang <b>có mạng</b>." : "📴 Đang <b>mất mạng</b> — vẫn tập bình thường."}</div>
    ${luuOk}
    <div class="off-cols">
      <div><h4>✔ Dùng được khi mất mạng</h4><ul>
        <li>Mở web / ứng dụng đã cài</li>
        <li>Nối board qua 🔵 Bluetooth hoặc 🔌 USB</li>
        <li>Tập đủ 6 bài, tập theo kế hoạch 20 phút</li>
        <li>Lưu kết quả, xem Tổng quan &amp; Tiến triển</li>
        <li>Xếp nhóm K-means, tự chỉnh mức khó, nhận định tự động</li>
        <li>Thêm / sửa người tập, sao lưu &amp; khôi phục</li>
      </ul></div>
      <div><h4>✘ Cần có mạng</h4><ul>
        <li>Trợ lý AI: <b>Phân tích bằng AI</b> và hỏi đáp</li>
        <li>Lần đầu mở web trên một máy mới</li>
        <li>Nhận bản web mới nhất</li>
      </ul><p class="muted small">Kết quả tập khi mất mạng vẫn được lưu; có mạng lại thì vào Trợ lý AI để phân tích.</p></div>
    </div>
    <p class="small">💾 Dữ liệu trên máy này: <b>${nP}</b> người tập · <b>${nS}</b> buổi tập. Dữ liệu nằm trong trình duyệt, không mất khi mất mạng — nhưng nên <b>Sao lưu</b> trong Cài đặt thường xuyên.</p>
    <div class="form-btns">
      <button class="btn primary" id="offRefresh" ${online ? "" : "disabled title='Cần có mạng'"}>⟳ Lưu bản ngoại tuyến mới nhất</button>
      ${installEv ? `<button class="btn ghost" id="offInstall">⬇ Cài ứng dụng</button>` : ""}
    </div>`;
}
async function luuBanNgoaiTuyen() {
  const b = $("#offRefresh"); if (b) { b.disabled = true; b.textContent = "Đang lưu…"; }
  try {
    const reg = await navigator.serviceWorker.register("sw.js");
    await reg.update().catch(() => {});
    await navigator.serviceWorker.ready;
    const name = (await caches.keys()).find((k) => k.startsWith("rehabboard-")) || "rehabboard-v1";
    await (await caches.open(name)).addAll(OFFLINE_FILES.map((f) => new Request(f, { cache: "reload" })));
    toast("✔ Đã lưu bản ngoại tuyến mới nhất — mất mạng vẫn dùng được", 4000);
  } catch (err) { toast("Không lưu được: " + err.message, 5000); }
  moBangNgoaiTuyen();
}
document.addEventListener("click", (e) => {
  if (e.target.closest("[data-offline-info]")) { moBangNgoaiTuyen(); return; }
  if (e.target.closest("#offRefresh")) { luuBanNgoaiTuyen(); return; }
  if (e.target.closest("#offInstall")) { $("#btnInstall").click(); $("#offlineDlg").classList.add("hidden"); return; }
  if (e.target.closest("#offClose") || e.target.id === "offlineDlg") $("#offlineDlg").classList.add("hidden");
});
document.addEventListener("keydown", (e) => { if (e.key === "Escape") $("#offlineDlg").classList.add("hidden"); });
window.addEventListener("online", () => { if (!$("#offlineDlg").classList.contains("hidden")) moBangNgoaiTuyen(); });
window.addEventListener("offline", () => { if (!$("#offlineDlg").classList.contains("hidden")) moBangNgoaiTuyen(); });

$("#btnInstall").addEventListener("click", async () => { if (!installEv) return; installEv.prompt(); await installEv.userChoice; installEv = null; $("#btnInstall").classList.add("hidden"); });

async function init() {
  S.status = { connected: false, message: "Chưa kết nối board — bấm 🔵 Bluetooth hoặc 🔌 USB" };
  try {
    S.settings = clone(SETTINGS);
    await refreshStatus();
    await loadPatients();
    await refreshPatientData();
  } catch (err) { toast(err.message); }
  renderExGrid();
  S.view = S.view || "overview";
}
init();

/* RehabBoard AI — CÁ NHÂN HOÁ & THEO DÕI TIẾN BỘ (chạy ngay trên trình duyệt)
 *
 * Bước 1 – Phân nhóm: làm 1 lượt đủ 6 mô-đun -> điểm chuẩn hoá 0–1 -> K-means 3 cụm -> nhóm A/B/C,
 *          mức khó khởi đầu L = 5 / 3 / 1.
 * Bước 2 – Điều chỉnh mức khó: sau mỗi khối 5 lượt: FI > 25% -> nghỉ 60 s, giảm 1 mức;
 *          tỉ lệ thành công p > 85% -> tăng 1 mức; p < 60% -> giảm 1 mức; còn lại giữ nguyên.
 *          Thông số từng mô-đun theo mức L (1–10) ở PARAMS (Bảng 5).
 * Bước 3 – Kế hoạch: 20 phút chia cho 6 mô-đun tỉ lệ với mức thiếu hụt (100 − sᵢ); quy tắc nhận định (Bảng 6).
 * Bước 4 – Theo dõi: HFI = Σ wᵢ·sᵢ, làm mượt EWMA, độ dốc (điểm/tuần) bằng hồi quy tuyến tính.
 *
 * File này nạp TRƯỚC app.js; các hàm chỉ dùng biến của app.js (DB, S, EX, ACTIVE_EX, avg, clamp…) khi được gọi.
 */
"use strict";

// ------------------------------------------------------------------ hằng số
const TRONG_SO = { finger: 1 / 6, grip: 1 / 6, holes: 1 / 6, rotate: 1 / 6, slider: 1 / 6, game: 1 / 6 }; // trọng số HFI (tổng = 1)
const NHOM_L0 = { A: 5, B: 3, C: 1 };   // mức khó khởi đầu theo nhóm
const L_DANH_GIA = 3;                   // mức chuẩn cho lượt đánh giá ban đầu (chưa xếp nhóm)
const KHOI = 5;                         // số lượt mỗi khối
const FI_NGUONG = 25;                   // % mỏi cơ -> nghỉ
const NGHI_MOI_S = 60;                  // giây nghỉ khi mỏi
const THOI_LUONG_BUOI = 20;             // phút mỗi buổi tập
const EWMA_ALPHA = 0.3;
const SLIDER_MM = 60;                   // hành trình biến trở trượt (mm) — đổi nếu thanh trượt khác
const DO_MOI_NAC = 18;                  // encoder 20 nấc/vòng -> 18° mỗi nấc
const KM_TEN = { finger: "M1", grip: "M2", holes: "M3", rotate: "M4", slider: "M5", game: "M6" };

/** Bảng 5: thông số theo mức khó L (1–10), nội suy tuyến tính giữa mức 1 và mức 10 */
function thongSo(key, L) {
  const t = (clamp(L, 1, 10) - 1) / 9, lerp = (a, b) => a + (b - a) * t;
  switch (key) {
    case "finger": return { pct: lerp(25, 75), hold: 3 };                           // % lực tối đa của ngón
    case "grip": return { pct: lerp(25, 75), hold: Math.round(lerp(3, 10)) };       // % lực bóp tối đa; giữ (s)
    case "holes": return { limit: Math.round(lerp(90, 20)) };                       // giây cho 9 chốt
    case "rotate": {
      const maxDeg = lerp(90, 270), tolDeg = lerp(20, 5);
      return { maxDeg: Math.round(maxDeg), tolDeg: +tolDeg.toFixed(1), maxSteps: Math.max(2, Math.round(maxDeg / DO_MOI_NAC)), tolSteps: Math.max(0, Math.round(tolDeg / DO_MOI_NAC)) };
    }
    case "slider": {
      const speed = lerp(10, 60), tolMm = lerp(10, 3);
      return { speed: Math.round(speed), tolMm: +tolMm.toFixed(1), speedPct: (speed / SLIDER_MM) * 100, tolPct: (tolMm / SLIDER_MM) * 100 };
    }
    case "game": return { lightMs: Math.round(lerp(2000, 500)), nBtn: Math.round(lerp(2, 4)), decoy: L >= 7 };
    default: return {};
  }
}
function moTaThongSo(key, P) {
  switch (key) {
    case "finger": return `lực mục tiêu ${Math.round(P.pct)}% lực tối đa · giữ ${P.hold} s`;
    case "grip": return `lực mục tiêu ${Math.round(P.pct)}% lực tối đa · giữ ${P.hold} s`;
    case "holes": return `giới hạn ${P.limit} s cho 9 chốt`;
    case "rotate": return `góc tối đa ${P.maxDeg}° · dung sai ±${P.tolDeg}°`;
    case "slider": return `vạch chạy ${P.speed} mm/s · sai số cho phép ${P.tolMm} mm`;
    case "game": return `đèn sáng ${(P.lightMs / 1000).toFixed(1)} s · ${P.nBtn} nút${P.decoy ? " · có đèn đỏ đánh lừa" : ""}`;
    default: return "";
  }
}
// hướng của chỉ số hiệu suất từng lượt (dùng tính FI): +1 càng lớn càng tốt, −1 càng nhỏ càng tốt
const HUONG_PERF = { finger: 1, grip: 1, holes: -1, rotate: -1, slider: 1, game: -1 };

/** Bước 2 — đúng như đoạn chương trình trong báo cáo */
function dieuChinhMucKho(L, tiLeDat, chiSoMoi = 0) {
  if (chiSoMoi > FI_NGUONG) return [Math.max(1, L - 1), "nghi_60s"];  // mỏi cơ
  if (tiLeDat > 0.85) return [Math.min(10, L + 1), "tang"];
  if (tiLeDat < 0.60) return [Math.max(1, L - 1), "giam"];
  return [L, "giu"];
}
const TEN_HANH_DONG = { nghi_60s: "Mỏi cơ → nghỉ 60 s, giảm 1 mức", tang: "Tăng 1 mức", giam: "Giảm 1 mức", giu: "Giữ nguyên", danh_gia: "Đánh giá ban đầu (chưa đổi mức)" };

// ------------------------------------------------------------------ hồ sơ cá nhân hoá của người tập
function nguoiTap(pid = S.pid) { return DB.patients.find((p) => p.id === pid) || null; }
function mucHienTai(key, pid = S.pid) {
  const a = nguoiTap(pid)?.adapt;
  return a?.group ? (a.L?.[key] ?? NHOM_L0[a.group]) : L_DANH_GIA;
}
function daXepNhom(pid = S.pid) { return !!nguoiTap(pid)?.adapt?.group; }
function xemTruoc(key) { return thongSo(key, mucHienTai(key)); }

/** lực tối đa (số đếm HX711) đã ghi nhận của kênh ch (0–4 ngón, 5 bóp) — mốc cho "% lực tối đa" */
function lucToiDa(ch, pid = S.pid) {
  let m = 0;
  for (const s of DB.sessions) {
    if (s.patient_id !== pid) continue;
    if (ch < 5 && s.exercise === "finger") m = Math.max(m, s.metrics?.fingers?.[ch]?.peak || 0);
    if (ch === 5 && s.exercise === "grip") m = Math.max(m, s.metrics?.peak || 0, ...(s.metrics?.peaks || []));
  }
  const macDinh = ch === 5 ? S.settings?.target_grip_counts || 60000 : S.settings?.target_finger_counts || 8000;
  return m >= 1000 ? m : macDinh;  // chưa có số liệu đủ tin cậy -> dùng mục tiêu trong Cài đặt
}

/** bộ theo dõi lượt / khối trong một lần tập */
class BoTheoDoi {
  constructor(key) {
    this.key = key; this.adaptive = daXepNhom();
    this.L = mucHienTai(key); this.L0 = this.L;
    this.P = thongSo(key, this.L);
    this.trials = []; this.blocks = []; this.blockStart = 0;
    hienMuc(this);
  }
  /** ghi 1 lượt: ok = đạt yêu cầu mức hiện tại; perf = chỉ số hiệu suất (null nếu không dùng cho FI) */
  them(ok, perf, extra = {}) { this.trials.push({ ok: !!ok, perf: perf == null || !isFinite(perf) ? null : +perf, L: this.L, ...extra }); }
  chiSoMoi(blk) {
    const all = this.trials.map((t) => t.perf).filter((v) => v != null);
    const cur = blk.map((t) => t.perf).filter((v) => v != null);
    if (all.length < 3 || cur.length < 2) return 0;
    const ref = avg(all.slice(0, 2)), now = avg(cur.slice(-2));
    if (!(ref > 0)) return 0;
    return Math.max(0, HUONG_PERF[this.key] > 0 ? (ref - now) / ref : (now - ref) / ref) * 100;
  }
  danhGiaKhoi() {
    const blk = this.trials.slice(this.blockStart);
    if (!blk.length) return null;
    const p = blk.filter((t) => t.ok).length / blk.length, fi = this.chiSoMoi(blk), truoc = this.L;
    let L = this.L, hd;
    if (this.adaptive) [L, hd] = dieuChinhMucKho(this.L, p, fi);
    else hd = fi > FI_NGUONG ? "nghi_60s" : "danh_gia";
    const b = { so_luot: blk.length, ti_le_dat: +p.toFixed(2), fi: Math.round(fi), hanh_dong: hd, L_truoc: truoc, L_sau: L };
    this.blocks.push(b);
    this.blockStart = this.trials.length;
    this.L = L; this.P = thongSo(this.key, L);
    hienMuc(this);
    return b;
  }
  /** gọi sau mỗi lượt: đủ 5 lượt thì đánh giá khối, nghỉ 60 s nếu mỏi */
  async sauLuot() {
    if (this.trials.length - this.blockStart < KHOI) return;
    const b = this.danhGiaKhoi();
    const msg = `Khối ${this.blocks.length}: đạt ${Math.round(b.ti_le_dat * 100)}% · FI ${b.fi}% → ${TEN_HANH_DONG[b.hanh_dong]}${b.L_sau !== b.L_truoc ? ` (L${b.L_truoc} → L${b.L_sau})` : ""}`;
    toast(msg, 4000);
    if (b.hanh_dong === "nghi_60s") { cmd("BEEP 300"); await phase(`Mỏi cơ (FI ${b.fi}%) — NGHỈ ${NGHI_MOI_S} giây`, NGHI_MOI_S); }
    else await phase(msg, 2);
  }
  /** kết thúc bài: khối dở dang ≥ 3 lượt cũng được đánh giá để mang mức mới sang buổi sau */
  ketThuc() {
    if (this.trials.length - this.blockStart >= 3) this.danhGiaKhoi();
    const ok = this.trials.filter((t) => t.ok).length;
    return {
      ca_nhan_hoa: this.adaptive, L_dau: this.L0, L_cuoi: this.L, thong_so_cuoi: moTaThongSo(this.key, this.P),
      so_luot: this.trials.length, luot_dat: ok, ti_le_dat: this.trials.length ? +(ok / this.trials.length).toFixed(2) : null,
      khoi: this.blocks,
    };
  }
}
function batDauTheoDoi(key) { return new BoTheoDoi(key); }

function hienMuc(bt) {
  const el = document.getElementById("rLevel"); if (!el) return;
  el.innerHTML = `<b>Mức L${bt.L}/10</b>${bt.adaptive ? "" : " · đánh giá ban đầu"}<br><span class="small">${esc(moTaThongSo(bt.key, bt.P))}</span>`;
}

/** bảng khối hiện trong kết quả bài */
function bangKhoi(a) {
  if (!a) return "";
  const head = `<p class="small" style="margin:10px 0 4px"><b>Mức khó:</b> L${a.L_dau} → <b>L${a.L_cuoi}</b> · đạt ${a.luot_dat}/${a.so_luot} lượt${a.ca_nhan_hoa ? "" : " · <i>chưa xếp nhóm — lượt đánh giá ở mức chuẩn L" + L_DANH_GIA + "</i>"}</p>`;
  if (!a.khoi.length) return head;
  return head + `<table><tr><th>Khối</th><th>Số lượt</th><th>Tỉ lệ đạt p</th><th>FI</th><th>Quyết định</th></tr>${a.khoi.map((b, k) => `<tr><td>${k + 1}</td><td>${b.so_luot}</td><td>${Math.round(b.ti_le_dat * 100)}%</td><td>${b.fi}%</td><td>${TEN_HANH_DONG[b.hanh_dong]}${b.L_sau !== b.L_truoc ? ` (L${b.L_truoc}→L${b.L_sau})` : ""}</td></tr>`).join("")}</table>`;
}

/** sau khi bài đã lưu: ghi mức mới vào hồ sơ (chỉ khi đã xếp nhóm) */
function luuMuc(key, a, pid = S.pid) {
  const p = nguoiTap(pid);
  if (!p?.adapt?.group || !a) return;
  p.adapt.L = { ...(p.adapt.L || {}), [key]: a.L_cuoi };
  saveDB();
}

// ------------------------------------------------------------------ Bước 1: K-means 3 cụm
function vectorDiem(pid) {
  const lat = latestByEx(DB.sessions.filter((s) => s.patient_id === pid));
  if (!ACTIVE_EX.every((k) => lat[k])) return null;
  return ACTIVE_EX.map((k) => clamp(Number(lat[k].score) || 0, 0, 100) / 100);  // chuẩn hoá 0–1
}
function kmeans(points, k = 3, iters = 100) {
  // khởi tạo cố định (yếu / trung bình / khá) để kết quả lặp lại được, kể cả khi ít người tập
  let C = [0.25, 0.5, 0.75].slice(0, k).map((v) => points[0].map(() => v));
  const d2 = (a, b) => a.reduce((s, x, i) => s + (x - b[i]) ** 2, 0);
  let lab = [];
  for (let it = 0; it < iters; it++) {
    const nl = points.map((p) => { let best = 0; for (let j = 1; j < C.length; j++) if (d2(p, C[j]) < d2(p, C[best])) best = j; return best; });
    const same = nl.every((v, i) => v === lab[i]);
    lab = nl;
    C = C.map((c, j) => { const m = points.filter((_, i) => lab[i] === j); return m.length ? c.map((_, d) => avg(m.map((p) => p[d]))) : c; });
    if (same) break;
  }
  return { centroids: C, labels: lab };
}
/** xếp nhóm cho người tập pid. -> { group, L0 } hoặc ném lỗi nếu chưa đủ 6 bài */
function xepNhom(pid = S.pid) {
  const p = nguoiTap(pid); if (!p) throw new Error("Chưa chọn người tập");
  const mine = vectorDiem(pid);
  if (!mine) throw new Error("Cần làm đủ 6 bài (1 lượt mỗi bài) trước khi xếp nhóm");
  const ids = DB.patients.map((q) => q.id).filter((id) => vectorDiem(id));
  const pts = ids.map((id) => vectorDiem(id));
  const { centroids, labels } = kmeans(pts, 3);
  const thuHang = centroids.map((c, j) => ({ j, m: avg(c) })).sort((a, b) => b.m - a.m);  // cao -> thấp
  const tenNhom = {}; thuHang.forEach((x, r) => (tenNhom[x.j] = "ABC"[r]));
  const group = tenNhom[labels[ids.indexOf(pid)]], L0 = NHOM_L0[group];
  p.adapt = {
    group, L: Object.fromEntries(ACTIVE_EX.map((k) => [k, L0])), xep_nhom_luc: now(),
    diem_ban_dau: Object.fromEntries(ACTIVE_EX.map((k, i) => [k, Math.round(mine[i] * 100)])),
    so_nguoi_kmeans: pts.length,
    tam_cum: thuHang.map((x) => ({ nhom: tenNhom[x.j], diem_tb: Math.round(x.m * 100) })),
  };
  saveDB();
  return { group, L0 };
}

// ------------------------------------------------------------------ Bước 3: kế hoạch 20 phút + quy tắc Bảng 6
function keHoach(sessions = S.sessions) {
  const lat = latestByEx(sessions);
  if (!ACTIVE_EX.some((k) => lat[k])) return null;
  const s = Object.fromEntries(ACTIVE_EX.map((k) => [k, lat[k] ? clamp(lat[k].score, 0, 100) : 50]));  // bài chưa tập: coi 50 điểm
  const thieu = Object.fromEntries(ACTIVE_EX.map((k) => [k, 100 - s[k]]));
  const tong = ACTIVE_EX.reduce((a, k) => a + thieu[k], 0);
  // tᵢ = 20 · (100 − sᵢ) / Σ(100 − sⱼ), làm tròn từng 0,5 phút theo phần dư lớn nhất để tổng luôn đúng 20 phút
  const raw = ACTIVE_EX.map((k) => ({ key: k, v: (tong > 0 ? (THOI_LUONG_BUOI * thieu[k]) / tong : THOI_LUONG_BUOI / ACTIVE_EX.length) * 2 }));
  raw.forEach((r) => (r.n = Math.floor(r.v)));
  let du = THOI_LUONG_BUOI * 2 - raw.reduce((a, r) => a + r.n, 0);
  [...raw].sort((a, b) => (b.v - b.n) - (a.v - a.n)).forEach((r) => { if (du > 0) { r.n++; du--; } });
  return raw.map((r) => ({ key: r.key, diem: Math.round(s[r.key]), chua_tap: !lat[r.key], phut: r.n / 2 })).sort((a, b) => b.phut - a.phut);
}

function nhanDinh(sessions = S.sessions) {
  const out = [], lastOf = (k) => [...sessions].reverse().find((s) => s.exercise === k);
  // 1. Lực ngón 4, 5 thấp; độ độc lập ngón < 70%
  const fs = lastOf("finger")?.metrics?.fingers;
  if (fs?.length === 5) {
    const maxPeak = Math.max(...fs.map((f) => f.peak || 0));
    const yeu = fs.filter((f) => /áp út|Ngón út/.test(f.name) && maxPeak > 0 && f.peak < 0.6 * maxPeak && f.selectivity < 0.7);
    if (yeu.length) out.push({ dau_hieu: `${yeu.map((f) => f.name).join(", ")}: lực < 60% ngón mạnh nhất, độc lập ngón ${yeu.map((f) => Math.round(f.selectivity * 100) + "%").join(", ")} (< 70%)`, nhan_dinh: "Ngón yếu, bị ngón khác kéo theo", goi_y: "Tăng bài M1 cho ngón 4, 5; lực thấp, giữ lâu" });
  }
  // 2. Lực bóp giảm > 25% trong buổi tập
  const g = lastOf("grip")?.metrics;
  if (g?.peaks?.length >= 2 && g.peaks[0] > 0) {
    const giam = ((g.peaks[0] - g.peaks.at(-1)) / g.peaks[0]) * 100;
    if (giam > 25) out.push({ dau_hieu: `Lực bóp giảm ${Math.round(giam)}% từ lần đầu tới lần cuối trong buổi`, nhan_dinh: "Mỏi cơ", goi_y: "Nghỉ, giảm cường độ, chia nhỏ buổi tập" });
  }
  // 3. Thời gian 9 lỗ dài, rơi chốt / chưa đủ lỗ nhiều; lực bóp bình thường
  const h = lastOf("holes")?.metrics, gs = lastOf("grip")?.score;
  if (h?.rounds?.length) {
    const thieu = h.rounds.filter((r) => !r.complete).length, cham = h.best_time_s == null || h.best_time_s > 30;
    if (cham && gs != null && gs >= 60) out.push({ dau_hieu: `9 lỗ: ${h.best_time_s != null ? `tốt nhất ${h.best_time_s} s` : "chưa xong vòng nào"}${thieu ? `, ${thieu} vòng chưa đủ chốt` : ""}; lực bóp bình thường (${Math.round(gs)} điểm)`, nhan_dinh: "Kém khéo léo", goi_y: "Ưu tiên M3, M5 ở tốc độ chậm" });
  }
  // 4. Thời gian phản xạ tăng dần, bấm sai tăng
  const tr = lastOf("game")?.metrics?.trials;
  if (tr?.length >= 6) {
    const half = Math.floor(tr.length / 2), a = tr.slice(0, half), b = tr.slice(half);
    const rt = (x) => avg(x.filter((t) => t.ok && t.rt != null).map((t) => t.rt)), sai = (x) => x.filter((t) => !t.ok).length;
    if (rt(a) > 0 && rt(b) > rt(a) * 1.15 && sai(b) > sai(a)) out.push({ dau_hieu: `Phản xạ nửa sau chậm hơn ${Math.round((rt(b) / rt(a) - 1) * 100)}%, bấm sai/bỏ lỡ tăng ${sai(a)} → ${sai(b)}`, nhan_dinh: "Mất tập trung, mệt", goi_y: "Rút ngắn trò chơi, nhắc nghỉ" });
  }
  // 5. HFI tăng < 0,5 điểm/tuần trong 2 tuần
  const td = xuHuongHFI(sessions, 14), all = td.series || [];
  const lichSu = all.length ? (all.at(-1).x - all[0].x) / 86400 : 0;   // đã theo dõi đủ 2 tuần chưa
  if (lichSu >= 14 && td.n_window >= 3 && td.slope != null && td.slope < 0.5) out.push({ dau_hieu: `HFI 2 tuần qua tăng ${td.slope.toFixed(2)} điểm/tuần (< 0,5)`, nhan_dinh: "Tiến bộ chững lại", goi_y: "Đổi tổ hợp bài tập, báo kỹ thuật viên" });
  return out;
}

// ------------------------------------------------------------------ Bước 4: HFI, EWMA, độ dốc
function tinhHFI(latest) {
  let w = 0, s = 0;
  for (const k of ACTIVE_EX) if (latest[k]) { w += TRONG_SO[k]; s += TRONG_SO[k] * clamp(Number(latest[k].score) || 0, 0, 100); }
  return w ? s / w : null;  // thiếu bài -> chia lại trọng số các bài đã có
}
function ewma(points, alpha = EWMA_ALPHA) {
  let e = null;
  return points.map((p) => ({ ...p, y: (e = e == null ? p.y : alpha * p.y + (1 - alpha) * e) }));
}
function doDocTuan(points) {  // hồi quy tuyến tính y theo ngày -> điểm/tuần
  if (points.length < 2) return null;
  const xs = points.map((p) => p.x / 86400), ys = points.map((p) => p.y), mx = avg(xs), my = avg(ys);
  const sxx = xs.reduce((a, x) => a + (x - mx) ** 2, 0);
  if (sxx === 0) return null;
  return (xs.reduce((a, x, i) => a + (x - mx) * (ys[i] - my), 0) / sxx) * 7;
}
/** xu hướng HFI trong `days` ngày gần nhất (theo EWMA) */
function xuHuongHFI(sessions = S.sessions, days = 28) {
  const daily = dailyScores(sessions);
  if (!daily.length) return { hfi: null, ewma: null, slope: null, span_days: 0 };
  const sm = ewma(daily), tEnd = daily.at(-1).x, win = sm.filter((p) => p.x >= tEnd - days * 86400);
  return { hfi: daily.at(-1).y, ewma: +sm.at(-1).y.toFixed(1), slope: doDocTuan(win), span_days: win.length ? Math.round((tEnd - win[0].x) / 86400) : 0, n_window: win.length, series: daily, smooth: sm };
}

/** gói số liệu cá nhân hoá gửi kèm cho ChatGPT */
function boiCanhCaNhanHoa(pid) {
  const ss = DB.sessions.filter((s) => s.patient_id === pid).sort((a, b) => a.started - b.started);
  const a = nguoiTap(pid)?.adapt, td = xuHuongHFI(ss), kh = keHoach(ss);
  return {
    nhom: a?.group || "chưa xếp nhóm (cần làm đủ 6 bài)",
    muc_kho_L: Object.fromEntries(ACTIVE_EX.map((k) => [EX[k].title, mucHienTai(k, pid)])),
    hfi_hien_tai: td.hfi, hfi_ewma: td.ewma, do_doc_diem_moi_tuan: td.slope != null ? +td.slope.toFixed(2) : null,
    ke_hoach_20_phut: kh ? kh.map((x) => ({ bai: EX[x.key].title, phut: x.phut, diem: x.diem })) : null,
    nhan_dinh_tu_dong: nhanDinh(ss),
  };
}

// ------------------------------------------------------------------ giao diện (trang Tổng quan / Tiến triển)
function renderCaNhanHoa() {
  const box = document.getElementById("adaptBox"); if (!box) return;
  const p = nguoiTap(), a = p?.adapt;
  if (!p) { box.innerHTML = `<p class="muted small">Chọn người tập.</p>`; return; }
  const v = vectorDiem(p.id);
  const lv = ACTIVE_EX.map((k) => `<span class="lv-chip" title="${esc(moTaThongSo(k, thongSo(k, mucHienTai(k))))}">${EX[k].ico} ${KM_TEN[k]} <b>L${mucHienTai(k)}</b></span>`).join("");
  box.innerHTML = a?.group
    ? `<div class="grp-row"><div class="grp grp-${a.group}">Nhóm ${a.group}</div><div class="small">Xếp nhóm ${fmtDate(a.xep_nhom_luc)} bằng K-means 3 cụm trên ${a.so_nguoi_kmeans} người tập · mức khởi đầu L${NHOM_L0[a.group]}<br><span class="muted">Tâm cụm: ${a.tam_cum.map((c) => `${c.nhom} ${c.diem_tb}đ`).join(" · ")}</span></div></div>
       <div class="lv-chips">${lv}</div>
       <button class="btn ghost" id="btnRegroup" ${v ? "" : "disabled"}>↻ Xếp nhóm lại</button>`
    : `<p class="small">Chưa xếp nhóm. Làm <b>1 lượt đủ 6 bài</b> (bài tập đánh giá ở mức chuẩn L${L_DANH_GIA}), web sẽ tự xếp nhóm A/B/C bằng K-means.</p>
       <div class="lv-chips">${lv}</div>
       <button class="btn primary" id="btnRegroup" ${v ? "" : "disabled"}>🧠 Xếp nhóm ngay</button>${v ? "" : ` <span class="muted small">(còn thiếu: ${ACTIVE_EX.filter((k) => !latestByEx(S.sessions)[k]).map((k) => EX[k].title).join(", ")})</span>`}`;
}
function renderKeHoach() {
  const box = document.getElementById("planBox"); if (!box) return;
  const kh = keHoach(), maxP = kh ? Math.max(0.5, ...kh.map((x) => x.phut)) : 1;
  box.innerHTML = kh
    ? `<div class="plan">${kh.map((x) => `<div class="plan-row"><span>${EX[x.key].ico} ${EX[x.key].title}</span><div class="bar"><div style="width:${(x.phut / maxP) * 100}%;background:${EX_COLORS[x.key]}"></div></div><b>${x.phut} ph</b><span class="muted small">${x.chua_tap ? "chưa tập" : x.diem + "đ"}</span></div>`).join("")}</div>
       <p class="muted small">Chia ${THOI_LUONG_BUOI} phút tỉ lệ với mức thiếu hụt (100 − điểm): bài yếu nhất được tập nhiều nhất.</p>
       <button class="btn primary wide" id="btnRunPlan">▶ Tập theo kế hoạch ${THOI_LUONG_BUOI} phút</button>`
    : `<p class="muted small">Tập ít nhất 1 bài để có kế hoạch.</p>`;
}
function renderNhanDinh() {
  const box = document.getElementById("insightBox"); if (!box) return;
  const nd = nhanDinh();
  box.innerHTML = nd.length
    ? nd.map((r) => `<div class="insight"><div class="ins-a">⚠ ${esc(r.nhan_dinh)}</div><div class="small">${esc(r.dau_hieu)}</div><div class="small ins-g">→ ${esc(r.goi_y)}</div></div>`).join("")
    : `<p class="muted small">Chưa thấy dấu hiệu bất thường theo các quy tắc (ngón 4–5 yếu, mỏi cơ, kém khéo léo, mất tập trung, tiến bộ chững lại).</p>`;
}
function renderXuHuong() {
  const td = xuHuongHFI();
  const el = document.getElementById("hfiTrend");
  if (el) el.innerHTML = td.hfi == null ? "" : `EWMA <b>${td.ewma}</b> · xu hướng <b class="${td.slope != null && td.slope < 0 ? "neg" : ""}">${td.slope == null ? "–" : `${td.slope >= 0 ? "+" : ""}${td.slope.toFixed(1)} điểm/tuần`}</b>`;
}
function renderMucKhoChart() {
  const el = document.getElementById("chLevel"); if (!el) return;
  lineChart(el, ACTIVE_EX.map((k) => ({ name: EX[k].title, color: EX_COLORS[k], points: S.sessions.filter((s) => s.exercise === k && s.metrics?.adapt).map((s) => ({ x: s.started, y: s.metrics.adapt.L_cuoi })) })), { ymin: 0, ymax: 10, empty: "Chưa có buổi tập nào ghi mức khó." });
}

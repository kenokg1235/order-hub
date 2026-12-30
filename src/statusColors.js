// Shared row-highlight logic used by BOTH the master sheet and the team sheet,
// so highlighting stays consistent. Master status wins over process status.
export function rowBg(masterStatus, processStatus, colors) {
  if (!colors) return "";
  if (masterStatus && colors[masterStatus]) return colors[masterStatus];   // priority: sheet tổng
  if (processStatus && colors[processStatus]) return colors[processStatus]; // fallback: trạng thái xử lý
  return "";
}

// Chữ đen / trắng cho dễ đọc trên nền màu "#rrggbb".
export function textOn(bg) {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(bg || "");
  if (!m) return "";
  const [r, g, b] = m.slice(1).map((h) => { const c = parseInt(h, 16) / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
  const L = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return 1.05 / (L + 0.05) > (L + 0.05) / 0.05 ? "#ffffff" : "#111827";
}
// Màu trạng thái THẺ: ưu tiên màu đặt ở Cấu hình; chưa đặt thì theo nhóm (hợp lệ xanh lá, lỗi đỏ, còn lại xanh dương).
export function cardStatusColor(status, { colors = {}, ok = [], error = [] } = {}) {
  const s = String(status || "").trim().toLowerCase();
  if (!s) return "";
  const own = Object.keys(colors).find((k) => k.trim().toLowerCase() === s);
  if (own && colors[own]) return colors[own];
  const has = (l) => l.some((x) => String(x).trim().toLowerCase() === s);
  return has(ok) ? "#86efac" : has(error) ? "#fca5a5" : "#bfdbfe";
}

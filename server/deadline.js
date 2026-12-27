// Thời hạn lưu dạng "DD/MM" (không có năm) → suy ra NĂM: chọn năm làm ngày đó GẦN ngày tạo đơn nhất.
// Vd đơn tạo 27/12/2026, hạn 04/01 → 04/01/2027. Người dùng tự gõ kèm năm ("04/01/2027", "4/1/27") thì theo đúng năm đó.
export function deadlineDate(text, refTs) {
  const m = String(text || "").match(/(\d{1,2})\s*\/\s*(\d{1,2})(?:\s*\/\s*(\d{4}|\d{2})(?!\d))?/);
  if (!m) return null;
  const day = +m[1], mon = +m[2];
  if (!day || !mon || mon > 12 || day > 31) return null;
  if (m[3]) return new Date(m[3].length === 2 ? 2000 + +m[3] : +m[3], mon - 1, day);
  const ref = Number(refTs) || Date.now(), y = new Date(ref).getFullYear();
  return [y - 1, y, y + 1].map((yy) => new Date(yy, mon - 1, day))
    .reduce((a, b) => (Math.abs(b - ref) < Math.abs(a - ref) ? b : a));
}
// Khóa sắp xếp; không có hạn → Infinity (luôn nằm cuối).
export const deadlineKey = (text, refTs) => { const d = deadlineDate(text, refTs); return d ? d.getTime() : Infinity; };
// Năm cần hiện thêm cạnh ô: chỉ khi khác năm nay và người dùng chưa tự gõ năm.
export function deadlineYearHint(text, refTs) {
  if (/\d\s*\/\s*\d{1,2}\s*\/\s*\d/.test(String(text || ""))) return "";
  const d = deadlineDate(text, refTs);
  return d && d.getFullYear() !== new Date().getFullYear() ? String(d.getFullYear()) : "";
}

import { useCallback, useEffect, useRef } from "react";

// Khung bảng (chế độ Ghim) cao vừa phần còn lại của khung trang → thanh kéo ngang luôn nằm
// trong màn hình, kể cả khi thu nhỏ cửa sổ. Chừa chỗ cho phần nằm dưới bảng (thanh chia trang…).
// Tính lại khi đổi cỡ cửa sổ / bố cục trang đổi.
function scrollParent(el) {
  for (let a = el.parentElement; a && a !== document.body; a = a.parentElement)
    if (/(auto|scroll)/.test(getComputedStyle(a).overflowY)) return a;
  return null;
}
function outerH(n) {
  const cs = getComputedStyle(n);
  return n.offsetHeight + (parseFloat(cs.marginTop) || 0) + (parseFloat(cs.marginBottom) || 0);
}
export function useFitHeight(enabled, { bottomGap = 6, min = 160 } = {}) {
  const elRef = useRef(null);
  // Chống "giật": đổi chiều cao làm thanh cuộn của khung trang hiện/ẩn → bố cục đổi → tính lại → đổi tiếp…
  // Bỏ qua chênh ≤ 3px; quá 6 lần đổi trong 2 giây thì đứng yên tới lần đổi cỡ cửa sổ kế tiếp.
  const guard = useRef({ n: 0, t0: 0, frozen: false });
  const fit = useCallback((fromResize) => {
    const el = elRef.current;
    if (!el) return;
    if (!enabled) { if (el.style.maxHeight) el.style.maxHeight = ""; return; }
    const sc = scrollParent(el);
    // vị trí đầu khung tính như khi trang đang cuộn lên trên cùng
    const top = el.getBoundingClientRect().top + (sc ? sc.scrollTop : window.scrollY);
    let limit = window.innerHeight, tail = 0;
    if (sc) {
      const r = sc.getBoundingClientRect();
      limit = Math.min(limit, r.top + sc.clientHeight + (sc.clientTop || 0));
      tail += parseFloat(getComputedStyle(sc).paddingBottom) || 0;
    }
    // phần nằm SAU bảng trong cùng khung cuộn (vd. thanh chia trang dưới bảng)
    for (let n = el; n && n !== sc && n !== document.body; n = n.parentElement)
      for (let s = n.nextElementSibling; s; s = s.nextElementSibling)
        if (getComputedStyle(s).position !== "fixed" && getComputedStyle(s).position !== "absolute") tail += outerH(s);
    const px = Math.max(min, Math.floor(limit - top - tail - bottomGap));
    const cur = parseFloat(el.style.maxHeight) || 0;
    if (Math.abs(px - cur) <= 3) return;
    const g = guard.current, now = Date.now();
    if (fromResize === true) g.frozen = false;
    if (g.frozen) return;
    if (now - g.t0 > 2000) { g.t0 = now; g.n = 0; }
    if (++g.n > 6) { g.frozen = true; return; }
    el.style.maxHeight = px + "px";
  }, [enabled, bottomGap, min]);
  const roRef = useRef(null);
  const watch = useCallback(() => {
    if (roRef.current) roRef.current.disconnect();
    const el = elRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    // phần phía trên/dưới bảng (thanh lọc, Rule, ô công thức, chia trang…) đổi cao → tính lại
    let pending = false;
    const ro = (roRef.current = new ResizeObserver(() => { if (!pending) { pending = true; setTimeout(() => { pending = false; fit(); }, 120); } }));
    const sc = scrollParent(el); if (sc) ro.observe(sc);   // khung trang đổi cỡ (thu/phóng cửa sổ)
    if (el.parentElement) for (const s of el.parentElement.children) if (s !== el) ro.observe(s);
  }, [fit]);
  useEffect(() => {
    fit(); watch();
    const onResize = () => fit(true);
    window.addEventListener("resize", onResize);
    return () => { window.removeEventListener("resize", onResize); roRef.current && roRef.current.disconnect(); };
  }, [fit, watch]);
  // callback ref: khung có thể xuất hiện sau (khi tải xong dữ liệu)
  return useCallback((el) => { elRef.current = el; if (el) { fit(); watch(); } }, [fit, watch]);
}

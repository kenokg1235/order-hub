import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api } from "../api.js";
import { Button, Input, Modal, Badge } from "../ui.jsx";
import { parseEbayCsv, parseOrderHubCsv } from "../ebayParser.js";
import { buildOrderCsv, parseUpdateCsv, DEFAULT_EXPORT_KEYS } from "../orderColumns.js";
import { rowBg } from "../statusColors.js";
import { compareState } from "../usState.js";
import { deadlineDate, deadlineKey, deadlineYearHint } from "../../server/deadline.js";
import { useFormulaBar } from "../useFormulaBar.jsx";
import { useImagePreview } from "../ImagePreview.jsx";
import MultiFilter from "../MultiFilter.jsx";
import HistoryModal from "../HistoryModal.jsx";
import { fileToResizedDataUrl, imageFromPaste } from "../imageUtil.js";
import { useFitHeight } from "../useFitHeight.js";

// Sheet Tổng — Admin sees all + divides to teams; Lister sees only assigned stores.
export default function Master({ currentUser, teams, refreshUser }) {
  const isAdmin = currentUser.role === "Admin";
  const isLister = currentUser.role === "Lister";
  const canSelect = isAdmin || isLister;   // Lister tích chọn để đổi store
  const [storeModal, setStoreModal] = useState(false);
  // Nhớ bộ lọc đã chọn (theo từng tài khoản, trên máy này). KHÔNG nhớ tháng: mở trang luôn vào tháng hiện tại.
  const filterKey = `masterFilters.${currentUser.id}`;
  const [saved] = useState(() => { try { return JSON.parse(localStorage.getItem(filterKey) || "{}") || {}; } catch { return {}; } });
  const [orders, setOrders] = useState([]);
  const [stores, setStores] = useState([]);
  const [statuses, setStatuses] = useState([]);
  const [statusColors, setStatusColors] = useState({});
  const [procStatuses, setProcStatuses] = useState([]);
  const [cancelReasons, setCancelReasons] = useState([]);
  const [deadlineSort, setDeadlineSort] = useState(saved.deadlineSort || "");   // "" | "asc" | "desc"
  const [stateSort, setStateSort] = useState(saved.stateSort || "");         // "" | "asc" | "desc"
  const [cf, setCf] = useState(saved.cf || {});                // per-column filters (combine like Google Sheets)
  const [months, setMonths] = useState([]);
  const [activeMonth, setActiveMonth] = useState("");
  const [month, setMonth] = useState("");          // month being viewed
  const [lastClose, setLastClose] = useState(null);
  const [sel, setSel] = useState(new Set());
  const [q, setQ] = useState(saved.q || "");
  const [importOpen, setImportOpen] = useState(false);
  const [updateMode, setUpdateMode] = useState(null);   // null | "order" | "process"
  const [exportCols, setExportCols] = useState(DEFAULT_EXPORT_KEYS);
  const [editing, setEditing] = useState(null);
  const [historyFor, setHistoryFor] = useState(null);
  const [pinned, setPinned] = useState(saved.pinned ?? true);
  const fitRef = useFitHeight(pinned);
  const [freezeCols, setFreezeCols] = useState(saved.freezeCols ?? 1);   // số cột ghim từ trái
  useEffect(() => {
    try { localStorage.setItem(filterKey, JSON.stringify({ cf, q, deadlineSort, stateSort, pinned, freezeCols })); } catch {}
  }, [filterKey, cf, q, deadlineSort, stateSort, pinned, freezeCols]);
  const [colLefts, setColLefts] = useState([]);
  const tableRef = useRef(null);
  const [err, setErr] = useState("");
  const [polling, setPolling] = useState(0);     // remaining auto-refreshes for images
  const [imgQ, setImgQ] = useState(null);        // tiến độ hàng đợi lấy ảnh
  const [adminNote, setAdminNote] = useState(""); // ghi chú Admin cho Lister xem
  const [noteEdit, setNoteEdit] = useState(false);
  const { previewProps, PreviewLayer } = useImagePreview();   // phóng ảnh khi rê chuột (không re-render bảng)
  const { cellProps, Bar, viewCell } = useFormulaBar();

  const lastSync = useRef(0);   // mốc delta-sync (ms)
  async function loadOrders(m) {
    try {
      const r = await api.get(`/api/orders?month=${encodeURIComponent(m || month)}`);
      setOrders(r.orders); lastSync.current = r.now || Date.now();
    } catch (e) { setErr(e.message); }
  }
  // Lấy ngay các đơn vừa đổi (dùng cho poll 30s và sau khi import / sửa đơn / đổi store).
  async function syncOrders() {
    // DELTA: chỉ lấy đơn ĐÃ ĐỔI từ mốc trước → poll rất nhẹ.
    const r = await api.get(`/api/orders?month=${encodeURIComponent(month)}&since=${lastSync.current}`);
    lastSync.current = r.now || lastSync.current;
    if (!r.orders || !r.orders.length) return;
    const editingId = document.activeElement?.closest?.("tr[data-oid]")?.getAttribute("data-oid") || null;
    setOrders((prev) => {
      const byId = new Map(prev.map((o) => [o.id, o]));
      for (const f of r.orders) {
        if (editingId && String(f.id) === editingId && byId.has(f.id)) continue;
        byId.set(f.id, f);
      }
      return [...byId.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    });
  }
  async function load() {
    try {
      setStores((await api.get("/api/stores")).stores);
      const s = (await api.get("/api/settings")).settings;
      setStatuses(s.masterStatuses || []);
      setProcStatuses(s.processStatuses || []);
      setStatusColors(s.statusColors || {});
      setCancelReasons(s.cancelReasons || []);
      setAdminNote(s.adminNoteForLister || "");
      if (Array.isArray(s.exportColumns) && s.exportColumns.length) setExportCols(s.exportColumns);
      const mo = await api.get("/api/months");
      setMonths(mo.months); setActiveMonth(mo.activeMonth); setLastClose(mo.lastClose);
      setMonth((cur) => cur || mo.activeMonth);
    } catch (e) { setErr(e.message); }
  }
  useEffect(() => { load(); }, []);
  useEffect(() => { if (month) loadOrders(month); }, [month]);   // refetch when switching month

  // Tự cập nhật mỗi 30s: đơn mới / trạng thái / chỉnh sửa đều hiện ngay,
  // chỉ CHỪA đúng dòng đang được focus (đang gõ) để không mất chữ.
  useEffect(() => {
    if (!month) return;
    let n = 0;
    const t = setInterval(async () => {
      if (document.hidden) return;   // tab ẩn → không poll (đỡ tải khi mở nhiều tab)
      if (!lastSync.current) return;   // chưa tải xong lần đầu → KHÔNG poll (tránh full since=0 chồng chất → treo)
      if (++n % 20 === 0) { loadOrders(month); return; }   // ~10 phút tải lại đầy đủ
      try {
        await syncOrders();
      } catch {}
    }, 30000);
    return () => clearInterval(t);
  }, [month]);

  async function closeMonth() {
    if (!confirm(`Chốt tháng ${activeMonth}?\nĐơn chưa "Đã Up"/"Đã Cancel" sẽ chuyển sang tháng kế tiếp.`)) return;
    try {
      const r = await api.post("/api/months/close", {});
      alert(`Đã chốt tháng ${r.from}.\n${r.moved} đơn chưa xong → chuyển sang tháng ${r.to}.`);
      setMonth(r.to);
      load();
    } catch (e) { setErr(e.message); }
  }
  async function undoClose() {
    if (!lastClose) return;
    if (!confirm(`Hoàn tác chốt tháng?\nĐưa các đơn vừa chuyển từ ${lastClose.to} về lại ${lastClose.from}, và đặt tháng hiện tại = ${lastClose.from}.`)) return;
    try {
      const r = await api.post("/api/months/undo-close", {});
      alert(`Đã hoàn tác. ${r.restored} đơn về lại tháng ${r.restoredTo}.`);
      setMonth(r.restoredTo);
      load();
    } catch (e) { setErr(e.message); }
  }
  async function reopenMonth() {
    if (!confirm(`Đặt tháng ${month} làm tháng hiện tại?\nCác đơn chưa "Đã Up"/"Đã Cancel" ở tháng ${activeMonth} sẽ được kéo về tháng ${month}.`)) return;
    try {
      const r = await api.post("/api/months/reopen", { month });
      alert(`Đã đặt tháng ${r.target} làm hiện tại. ${r.moved} đơn được kéo về.`);
      await load();
      loadOrders(month);
    } catch (e) { setErr(e.message); }
  }

  // Auto-refresh while cover images load in the background. IMPORTANT: only merge
  // the `image` field — never replace the whole order, or a stale poll would clobber
  // an inline edit (status / profit / size…) the user just made (race condition).
  useEffect(() => {
    if (polling <= 0) return;
    const t = setTimeout(async () => {
      try {
        const fresh = (await api.get(`/api/orders?month=${encodeURIComponent(month)}`)).orders;
        setOrders((prev) => prev.map((o) => {
          const f = fresh.find((x) => x.id === o.id);
          return f && f.image && !o.image ? { ...o, image: f.image } : o;
        }));
      } catch {}
      try { setImgQ(await api.get("/api/image-queue")); } catch {}
      setPolling((p) => p - 1);
    }, 4000);
    return () => clearTimeout(t);
  }, [polling]);

  async function fetchAllImages() {
    try { await api.post("/api/orders/fetch-images", {}); setPolling(15); } catch (e) { setErr(e.message); }
  }
  // Xuất CSV: ưu tiên các đơn ĐÃ TÍCH CHỌN; không tích dòng nào thì xuất theo BỘ LỌC hiện tại.
  // Luôn kèm Hub ID + Mã đơn để import lại khớp đúng.
  function exportCsv() {
    const scope = sel.size ? filtered.filter((o) => sel.has(o.id)) : filtered;
    if (!scope.length) { setErr("Không có đơn nào để xuất."); return; }
    const csv = buildOrderCsv(scope, exportCols);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `orderhub-${month || "all"}-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }
  // Dán link ảnh thủ công (khi eBay chặn lấy tự động).
  async function setImageManual(o) {
    const url = prompt("Dán LINK ẢNH của sản phẩm (chuột phải vào ảnh trên eBay → Copy image address):", o.image || "");
    if (url === null) return;
    const v = url.trim();
    if (v && !/^https?:\/\//i.test(v)) { setErr("Link ảnh phải bắt đầu bằng http:// hoặc https://"); return; }
    setErr("");
    try {
      const r = await api.put(`/api/orders/${o.id}`, { image: v });
      setOrders((prev) => prev.map((x) => (x.id === o.id ? { ...x, ...r.order } : x)));
      if (r.imageSpread > 0) { setErr(`✓ Đã gán ảnh cho ${r.imageSpread} đơn khác cùng sản phẩm.`); loadOrders(month); }
    } catch (e) { setErr(e.message); }
  }
  async function fetchOneImage(id, force = false) {
    try {
      const r = await api.post(`/api/orders/${id}/fetch-image`, force ? { force: true } : {});
      const order = r.order;
      if (r.error) setErr(r.error); else setErr("");
      setOrders((prev) => prev.map((o) => (o.id === id ? { ...o, ...order } : o)));
    } catch (e) { setErr(e.message); }
  }
  const missingImages = orders.filter((o) => !o.image && (o.link || "")).length;

  const teamName = (id) => teams.find((t) => t.id === id)?.name || "";

  // Cảnh báo trùng địa chỉ: dùng o.addrCount (server đếm trên TOÀN BỘ đơn, mọi tháng).

  const setF = (key, val) => setCf((p) => ({ ...p, [key]: val }));
  const clearFilters = () => { setCf({}); setQ(""); };
  const activeFilters = Object.values(cf).filter((v) => Array.isArray(v) ? v.length : v).length + (q.trim() ? 1 : 0);
  // filter-row controls
  const fText = (key, w = 80) => (
    <input className="input" style={{ padding: "3px 5px", width: w, fontSize: 12 }}
      value={cf[key] || ""} onChange={(e) => setF(key, e.target.value)} placeholder="lọc" />
  );
  const fEnum = (key, opts) => (
    <select className="input" style={{ padding: "3px 5px", fontSize: 12, minWidth: 70 }}
      value={cf[key] || ""} onChange={(e) => setF(key, e.target.value)}>
      {opts.map((o) => <option key={o.v} value={o.v}>{o.l}</option>)}
    </select>
  );
  const fMulti = (key, opts, searchable = false) => <MultiFilter options={opts} value={cf[key] || []} onChange={(v) => setF(key, v)} searchable={searchable} />;

  const filtered = useMemo(() => {
    const T = (v) => String(v ?? "").toLowerCase();
    const s = q.trim().toLowerCase();
    const txt = (val, f) => !f || T(val).includes(T(f));
    const pTxt = (o, field, f) => !f || (o.purchases || []).some((p) => T(p[field]).includes(T(f)));
    const arr = (k) => Array.isArray(cf[k]) ? cf[k] : [];
    return orders.filter((o) => {
      if (s && ![o.orderNo, o.id, o.store, o.product, o.address, o.masterStatus, o.claimedName, o.masterNote].some((v) => T(v).includes(s))
            && !(o.purchases || []).some((p) => [p.name, p.orderNumber, p.email, p.tracking, p.phone, p.zip].some((v) => T(v).includes(s)))) return false;
      if (arr("team").length && !arr("team").some((v) => v === "__none" ? !o.team : o.team === v)) return false;
      if (arr("store").length && !arr("store").includes(o.store)) return false;
      if (!txt(o.orderNo, cf.id)) return false;
      if (!txt(o.address, cf.address)) return false;
      if (!txt(o.custPhone, cf.custPhone)) return false;
      if (!txt(o.qty, cf.qty)) return false;
      if (!txt(o.product, cf.product)) return false;
      if (!txt(o.size, cf.size)) return false;
      if (!txt(o.color, cf.color)) return false;
      if (!txt(o.profit, cf.profit)) return false;
      if (!txt(o.deadline, cf.deadline)) return false;
      if (!txt(o.masterNote, cf.masterNote)) return false;
      if (!txt(o.staffNote, cf.staffNote)) return false;
      if (cf.urgent === "1" && !o.urgent) return false;
      if (arr("masterStatus").length && !arr("masterStatus").some((v) => v === "__empty" ? !o.masterStatus : o.masterStatus === v)) return false;
      if (!txt(o.claimedName, cf.claimedName)) return false;
      if (!pTxt(o, "name", cf.name)) return false;
      if (!pTxt(o, "orderNumber", cf.orderNumber)) return false;
      if (!pTxt(o, "email", cf.email)) return false;
      if (!pTxt(o, "tracking", cf.tracking)) return false;
      if (!pTxt(o, "phone", cf.phone)) return false;
      if (!pTxt(o, "zip", cf.zip)) return false;
      if (arr("procStatus").length && !arr("procStatus").some((v) => v === "__empty" ? !(o.purchases || []).some((p) => p.processStatus) : (o.purchases || []).some((p) => p.processStatus === v))) return false;
      return true;
    });
  }, [orders, q, cf]);

  // Optional sort by deadline (DD/MM, năm suy theo ngày tạo đơn). Empty deadlines always go last.
  const displayed = useMemo(() => {
    if (stateSort) return [...filtered].sort((a, b) => compareState(a, b, stateSort));
    if (!deadlineSort) return filtered;
    return [...filtered].sort((a, b) => {
      const va = deadlineKey(a.deadline, a.createdAt), vb = deadlineKey(b.deadline, b.createdAt);
      if (va === Infinity && vb === Infinity) return 0;
      if (va === Infinity) return 1;
      if (vb === Infinity) return -1;
      return deadlineSort === "asc" ? va - vb : vb - va;
    });
  }, [filtered, deadlineSort, stateSort]);

  // Phân trang để không render hàng trăm dòng cùng lúc (chống lag trình duyệt).
  const PER_PAGE = 100;
  const [page, setPage] = useState(1);
  const totalPages = Math.max(1, Math.ceil(displayed.length / PER_PAGE));
  useEffect(() => { setPage(1); }, [cf, q, month, deadlineSort, stateSort]);          // đổi lọc/tháng → về trang 1
  useEffect(() => { if (page > totalPages) setPage(totalPages); }, [page, totalPages]);
  const paged = useMemo(() => displayed.slice((page - 1) * PER_PAGE, page * PER_PAGE), [displayed, page]);
  const Pager = () => totalPages <= 1 ? null : (
    <div className="row" style={{ gap: 8, alignItems: "center", padding: "8px 0", flexWrap: "wrap" }}>
      <Button sm disabled={page <= 1} onClick={() => setPage(1)}>« Đầu</Button>
      <Button sm disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>‹ Trước</Button>
      <span className="muted" style={{ fontSize: 13 }}>Trang <b>{page}</b>/{totalPages} · {displayed.length} đơn</span>
      <Button sm disabled={page >= totalPages} onClick={() => setPage((p) => Math.min(totalPages, p + 1))}>Sau ›</Button>
      <Button sm disabled={page >= totalPages} onClick={() => setPage(totalPages)}>Cuối »</Button>
    </div>
  );

  // Đo độ rộng cột (từ hàng tiêu đề) để ghim N cột đầu đúng vị trí khi cuộn ngang.
  useLayoutEffect(() => {
    if (!pinned || freezeCols <= 0) { setColLefts([]); return; }
    const measure = () => {
      const row = tableRef.current?.querySelector("thead tr");
      if (!row) return;
      const lefts = []; let acc = 0;
      for (const cell of row.children) { lefts.push(acc); acc += cell.offsetWidth; }
      setColLefts(lefts);
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
    // Chỉ đo lại khi cấu trúc đổi (ghim/số cột/trang/tháng) — KHÔNG đo mỗi lần poll dữ liệu (đỡ reflow, giảm lag).
  }, [pinned, freezeCols, page, month, stores.length]);

  const colStyle = useMemo(() => {
    if (!pinned || freezeCols <= 0 || !colLefts.length) return "";
    const n = Math.min(freezeCols, colLefts.length);
    let css = "";
    for (let i = 0; i < n; i++) {
      const k = i + 1, L = colLefts[i];
      css += `#mtbl>thead>tr>*:nth-child(${k}){position:sticky;left:${L}px;background:#fafbfc;z-index:3;}`;
      css += `#mtbl>tbody>tr>*:nth-child(${k}){position:sticky;left:${L}px;background:var(--rowbg,#fff);z-index:3;}`;
      css += `#mtbl>thead>tr:first-child>th:nth-child(${k}){z-index:7;}`;
      css += `#mtbl>thead>tr:nth-child(2)>td:nth-child(${k}){z-index:6;}`;
    }
    css += `#mtbl>thead>tr>*:nth-child(${n}),#mtbl>tbody>tr>*:nth-child(${n}){box-shadow:2px 0 4px rgba(0,0,0,.06);}`;
    return css;
  }, [pinned, freezeCols, colLefts]);

  async function undoLast() {
    try {
      const r = await api.post("/api/undo", {});
      if (!r.ok) { alert(r.message || "Không có gì để hoàn tác."); return; }
      loadOrders(month);
    } catch (e) { setErr(e.message); }
  }
  // Ảnh deli trong cột Tracking — Lister lấy để gửi khách; dán/tải/xóa.
  const setPurImg = (orderId, purchase) => setOrders((prev) => prev.map((o) => o.id === orderId ? { ...o, purchases: (o.purchases || []).map((x) => x.id === purchase.id ? purchase : x) } : o));
  async function uploadDeli(p, file) {
    if (!file) return;
    try { const dataUrl = await fileToResizedDataUrl(file); setPurImg(p.orderId, (await api.post(`/api/purchases/${p.id}/deli-image`, { dataUrl })).purchase); }
    catch (e) { setErr(e.message); }
  }
  async function removeDeli(p) { try { setPurImg(p.orderId, (await api.del(`/api/purchases/${p.id}/deli-image`)).purchase); } catch (e) { setErr(e.message); } }
  const deliImageCell = (p, canEdit) => {
    if (p.deliImage) return (
      <span style={{ whiteSpace: "nowrap" }}>
        <img src={p.deliImage} alt="deli" style={{ width: 44, height: 44, objectFit: "cover", borderRadius: 6, border: "1px solid var(--border)", cursor: "zoom-in", verticalAlign: "middle" }}
          {...previewProps(p.deliImage)}
          onClick={() => window.open(p.deliImage, "_blank")} title="Bấm mở · rê chuột phóng to" />
        <a className="btn sm" href={p.deliImage} download style={{ marginLeft: 4, padding: "1px 6px", fontSize: 11 }} title="Tải ảnh về gửi khách">⬇</a>
        {canEdit && <button className="btn sm" onClick={() => removeDeli(p)} style={{ marginLeft: 3, padding: "1px 6px", fontSize: 11 }} title="Xóa ảnh">✕</button>}
      </span>
    );
    if (!canEdit) return null;
    return (
      <span tabIndex={0} onPaste={(e) => { const f = imageFromPaste(e); if (f) { e.preventDefault(); uploadDeli(p, f); } }}
        title="Bấm vào ô rồi Ctrl+V dán ảnh deli, hoặc 📁 chọn file"
        style={{ border: "1px dashed var(--border)", borderRadius: 6, padding: "1px 6px", fontSize: 11, color: "var(--muted)", cursor: "text" }}>
        📋 Dán ảnh
        <label className="btn sm" style={{ padding: "0 5px", fontSize: 11, marginLeft: 3, cursor: "pointer" }}>📁
          <input type="file" accept="image/*" style={{ display: "none" }} onChange={(e) => { uploadDeli(p, e.target.files[0]); e.target.value = ""; }} />
        </label>
      </span>
    );
  };
  const trackingCell = (o, ro) => o.purchases && o.purchases.length
    ? o.purchases.map((p, i) => (
        <div key={i} style={{ marginBottom: 5 }}>
          <TruncCell text={p.tracking != null && p.tracking !== "" ? String(p.tracking) : ""} w={150} onShow={(t) => viewCell("Tracking", t)} />
          <div style={{ marginTop: 2 }}>{deliImageCell(p, !ro)}</div>
        </div>
      ))
    : <span className="muted">—</span>;

  async function saveAdminNote(text) {
    try { await api.put("/api/settings/adminNoteForLister", { value: text }); setAdminNote(text); setNoteEdit(false); }
    catch (e) { setErr(e.message); }
  }
  // Đẩy đơn tháng cũ sang tháng hiện tại để xử lý lại.
  async function moveToCurrent(o) {
    if (!confirm(`Đẩy đơn ${o.orderNo} sang tháng hiện tại (${activeMonth}) để xử lý lại?`)) return;
    try { await api.post(`/api/orders/${o.id}/to-current`, {}); loadOrders(month); }
    catch (e) { setErr(e.message); }
  }
  async function moveSelectedToCurrent() {
    if (!sel.size) return;
    if (!confirm(`Đẩy ${sel.size} đơn đã chọn sang tháng hiện tại (${activeMonth})?`)) return;
    try { const r = await api.post("/api/orders/move-current", { ids: [...sel] }); setSel(new Set()); loadOrders(month); setErr(`✓ Đã đẩy ${r.moved} đơn sang ${r.to}.`); setTimeout(() => setErr(""), 3000); }
    catch (e) { setErr(e.message); }
  }
  async function patch(id, body) {
    try {
      const { order } = await api.put(`/api/orders/${id}`, body);
      // Giữ lại read-back từ NV xử lý (purchases: Name/Tracking/…) + addrCount/multiCount — order trả về không kèm.
      setOrders((prev) => prev.map((o) => (o.id === id ? { ...o, ...order } : o)));
    } catch (e) { setErr(e.message); }
  }
  async function divide(teamId) {
    const ids = [...sel];
    if (!ids.length) return;
    try {
      await api.post("/api/orders/divide", { ids, team: teamId });
      setSel(new Set()); load();
    } catch (e) { setErr(e.message); }
  }
  function toggleSel(id) {
    setSel((p) => { const n = new Set(p); n.has(id) ? n.delete(id) : n.add(id); return n; });
  }
  const selectable = filtered.filter((o) => o.canEdit !== false);   // Lister: bỏ qua đơn chỉ xem
  const allSelected = selectable.length > 0 && selectable.every((o) => sel.has(o.id));
  function toggleAll() {
    setSel((p) => {
      const n = new Set(p);
      if (selectable.length > 0 && selectable.every((o) => n.has(o.id))) selectable.forEach((o) => n.delete(o.id));
      else selectable.forEach((o) => n.add(o.id));
      return n;
    });
  }
  async function bulkDelete() {
    const ids = [...sel];
    if (!ids.length) return;
    if (!confirm(`Xóa ${ids.length} đơn đã chọn?\n\n⚠️ KHÔNG thể hoàn tác — các thẻ/đơn con liên quan cũng bị xóa.`)) return;
    try {
      const r = await api.post("/api/orders/bulk-delete", { ids });
      setSel(new Set()); load();
      alert(`Đã xóa ${r.deleted} đơn.`);
    } catch (e) { setErr(e.message); }
  }

  // Read-back of team processing (purchases) into the master sheet. Multi-card
  // orders stack their values vertically (one line per card).
  const stack = (o, field, w = 120, label = field) => o.purchases && o.purchases.length
    ? o.purchases.map((p, i) => {
        const v = p[field] != null && p[field] !== "" ? String(p[field]) : "";
        return <TruncCell key={i} text={v} w={w} onShow={(t) => viewCell(label, t)} />;
      })
    : <span className="muted">—</span>;
  const fmtTime = (ts) => {
    if (!ts) return "";
    const d = new Date(ts), p = (n) => String(n).padStart(2, "0");
    return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
  };
  // Cột Order#: hiện giá trị + mốc thời gian lần Order# thay đổi gần nhất (order_time).
  const stackOrderNo = (o) => o.purchases && o.purchases.length
    ? o.purchases.map((p, i) => {
        const v = p.orderNumber != null && p.orderNumber !== "" ? String(p.orderNumber) : "";
        return (
          <div key={i} style={{ marginBottom: 3 }}>
            <TruncCell text={v} w={110} onShow={(t) => viewCell("Order#", t)} />
            {p.orderTime ? <div className="muted" style={{ fontSize: 10 }}>🕒 {fmtTime(p.orderTime)}</div> : null}
          </div>
        );
      })
    : <span className="muted">—</span>;

  return (
    <div>
      {/* Ghi chú của Admin cho Lister xem */}
      {(adminNote || isAdmin) && (
        <div className="card" style={{ marginBottom: 12, padding: "10px 14px", background: "#fffbea", borderColor: "#eab308" }}>
          {noteEdit ? (
            <div>
              <textarea className="input" rows={3} defaultValue={adminNote} id="adminNoteDraft"
                placeholder="Ghi chú / thông báo cho Listing…" style={{ width: "100%", resize: "vertical" }} />
              <div className="row" style={{ gap: 6, marginTop: 6 }}>
                <Button sm variant="primary" onClick={() => saveAdminNote(document.getElementById("adminNoteDraft").value)}>Lưu</Button>
                <Button sm onClick={() => setNoteEdit(false)}>Hủy</Button>
              </div>
            </div>
          ) : (
            <div className="row" style={{ gap: 10, alignItems: "flex-start" }}>
              <span style={{ fontSize: 18 }}>📢</span>
              <div style={{ flex: 1, whiteSpace: "pre-wrap", fontWeight: 500 }}>
                {adminNote || <span className="muted">(Chưa có ghi chú — bấm Sửa để thêm thông báo cho Listing)</span>}
              </div>
              {isAdmin && <Button sm onClick={() => setNoteEdit(true)}>✎ Sửa</Button>}
            </div>
          )}
        </div>
      )}
      <div className="row" style={{ marginBottom: 14 }}>
        <h2 style={{ margin: 0 }}>Sheet Tổng</h2>
        <Badge color="blue">{filtered.length} đơn</Badge>
        <Badge color="green" title="Tổng profit của TẤT CẢ đơn theo bộ lọc hiện tại (mọi trang)">💰 Tổng profit: ${(Math.round(filtered.reduce((s, o) => s + (Number(o.profit) || 0), 0) * 100) / 100).toLocaleString("en-US")}</Badge>
        <div className="spacer" />
        <select className="input" style={{ maxWidth: 160 }} value={month} onChange={(e) => setMonth(e.target.value)} title="Xem tháng">
          {months.map((m) => <option key={m} value={m}>📅 {m}{m === activeMonth ? " • hiện tại" : ""}</option>)}
          <option value="all">Tất cả tháng</option>
        </select>
        {isAdmin && month === activeMonth && <Button onClick={closeMonth} title="Chuyển đơn chưa xong sang tháng mới">🔒 Chốt tháng</Button>}
        {isAdmin && lastClose && <Button onClick={undoClose} title={`Quay lại tháng ${lastClose.from}`}>⟲ Hoàn tác chốt</Button>}
        {isAdmin && month !== activeMonth && month !== "all" && <Button onClick={reopenMonth} title={`Đặt ${month} làm tháng hiện tại`}>⟲ Mở lại tháng {month}</Button>}
        <input className="input" style={{ maxWidth: 220 }} placeholder="🔍 Tìm đơn / store / SP…"
          value={q} onChange={(e) => setQ(e.target.value)} />
        {activeFilters > 0 && <Button onClick={clearFilters}>✕ Xóa lọc ({activeFilters})</Button>}
        {missingImages > 0 && (
          <Button onClick={fetchAllImages} title="Lấy ảnh bìa eBay cho các đơn còn thiếu">
            🖼️ Lấy ảnh ({missingImages})
            {polling > 0 && (imgQ && (imgQ.pending + imgQ.running) > 0 ? ` … còn ${imgQ.pending + imgQ.running}` : " …")}
          </Button>
        )}
        {(isAdmin || isLister) && <Button onClick={() => setEditing({ store: stores[0] || "" })}>＋ Thêm đơn</Button>}
        {(isAdmin || isLister) && <Button variant="primary" onClick={() => setImportOpen(true)}>⬆️ Import eBay</Button>}
        {isAdmin && <Button onClick={exportCsv} title={sel.size ? `Tải CSV ${sel.size} đơn đã chọn` : "Tải CSV các đơn đang lọc (tích chọn để xuất riêng)"}>📤 Xuất CSV{sel.size ? ` (${sel.size})` : ""}</Button>}
        {isAdmin && <Button onClick={() => setUpdateMode("process")} title="Cập nhật thông tin XỬ LÝ theo Mã đơn (Order#, tracking, trạng thái xử lý…)">📥 Nhập xử lý</Button>}
        <Button onClick={undoLast} title="Hoàn tác thao tác sửa ô gần nhất của bạn">↩️ Hoàn tác</Button>
        <Button onClick={() => setPinned((p) => !p)} variant={pinned ? "primary" : ""} title="Ghim tiêu đề + cột khi cuộn">📌 Ghim</Button>
        {pinned && (
          <span className="row" style={{ gap: 4 }}>
            <span className="muted" style={{ fontSize: 12 }}>cột:</span>
            <input className="input" type="number" min="0" max="12" style={{ width: 56, padding: "4px 6px" }}
              value={freezeCols} title="Số cột ghim từ trái"
              onChange={(e) => setFreezeCols(Math.max(0, Math.min(12, Number(e.target.value) || 0)))} />
          </span>
        )}
      </div>

      {imgQ && imgQ.blocked && (
        <div className="card" style={{ padding: "8px 12px", marginBottom: 10, borderColor: "var(--red)", background: "var(--red-bg)", color: "var(--red)" }}>
          🚫 <b>eBay đang chặn lấy ảnh</b> (trang "Pardon Our Interruption"). Đã tạm dừng hàng đợi ~{Math.ceil((imgQ.blockedSeconds || 0) / 60)} phút để tránh bị chặn nặng hơn — thử lại sau, hoặc dán link ảnh thủ công vào ô Ảnh.
        </div>
      )}
      {err && <div style={{ color: err.startsWith("✓") ? "var(--green)" : "var(--red)", marginBottom: 10 }}>{err}</div>}

      {canSelect && sel.size > 0 && (
        <div className="card" style={{ padding: 12, marginBottom: 12, display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <span><b>{sel.size}</b> đơn đã chọn{isAdmin && " — Chia cho:"}</span>
          {isAdmin && teams.map((t) => (
            <Button key={t.id} sm variant="primary" onClick={() => divide(t.id)}>{t.name}</Button>
          ))}
          {isAdmin && <Button sm onClick={() => divide("")}>Bỏ chia</Button>}
          <Button sm onClick={() => setStoreModal(true)} title="Lỡ nhập đơn sai store → chuyển các đơn đã chọn sang store đúng">🏪 Đổi store</Button>
          {isAdmin && <Button sm onClick={moveSelectedToCurrent} title="Chuyển đơn tháng cũ sang tháng hiện tại để xử lý lại">📅 Đẩy sang {activeMonth}</Button>}
          <div className="spacer" />
          {isAdmin && <Button sm variant="danger" onClick={bulkDelete}>🗑 Xóa đã chọn ({sel.size})</Button>}
          <Button sm onClick={() => setSel(new Set())}>Bỏ chọn</Button>
        </div>
      )}

      <Bar />

      {colStyle && <style>{colStyle}</style>}
      <Pager />
      <div ref={fitRef} className={"card" + (pinned ? " pinwrap" : "")} style={{ padding: 0, overflowX: "auto" }}>
        <table id="mtbl" ref={tableRef} className="tbl" style={{ minWidth: 1850, whiteSpace: "nowrap" }}>
          <thead><tr>
            {canSelect && <th><input type="checkbox" checked={allSelected} onChange={toggleAll} title="Chọn tất cả (đang lọc)" /></th>}
            <th>Team</th><th>Store</th><th>ID Order</th>
            <th onClick={() => { setDeadlineSort(""); setStateSort((s) => s === "asc" ? "desc" : s === "desc" ? "" : "asc"); }}
              style={{ cursor: "pointer", whiteSpace: "nowrap", color: stateSort ? "var(--primary)" : undefined }}
              title="Sắp xếp theo bang (A ↔ Z)">
              Address {stateSort === "asc" ? "↑" : stateSort === "desc" ? "↓" : "⇅"}
            </th>
            <th>SĐT</th><th>SL</th>
            <th>Sản phẩm</th><th>Ảnh</th><th>Link</th><th>Size</th><th>Màu</th><th>Profit</th>
            <th onClick={() => { setStateSort(""); setDeadlineSort((s) => s === "asc" ? "desc" : s === "desc" ? "" : "asc"); }}
              style={{ cursor: "pointer", whiteSpace: "nowrap", color: deadlineSort ? "var(--primary)" : undefined }}
              title="Sắp xếp theo thời hạn (gần ↔ xa)">
              Thời hạn {deadlineSort === "asc" ? "↑" : deadlineSort === "desc" ? "↓" : "⇅"}
            </th>
            <th>Note</th>
            <th title="Cảnh báo GẤP (Lister bật) để người xử lý chú ý">🚨 Gấp</th>
            <th title="Note của nhân viên xử lý (Sheet Con)">Note NV</th>
            <th>Trạng thái tổng</th>
            <th>Người nhận</th><th>Name</th><th>Tracking</th><th>Order#</th><th>Email</th><th>Phone</th><th>Zip</th><th>TT xử lý</th>
            <th></th>
          </tr>
          <tr style={{ background: "#fbfcfd" }}>
            {canSelect && <td></td>}
            <td>{fMulti("team", [{ v: "__none", l: "Chưa chia" }, ...teams.map((t) => ({ v: t.id, l: t.name }))])}</td>
            <td>{fMulti("store", stores.map((s) => ({ v: s, l: s })), true)}</td>
            <td>{fText("id", 110)}</td>
            <td>{fText("address", 120)}</td>
            <td>{fText("custPhone", 90)}</td>
            <td>{fText("qty", 40)}</td>
            <td>{fText("product", 120)}</td>
            <td></td>
            <td></td>
            <td>{fText("size", 60)}</td>
            <td>{fText("color", 60)}</td>
            <td>{fText("profit", 60)}</td>
            <td>{fText("deadline", 60)}</td>
            <td>{fText("masterNote", 90)}</td>
            <td>{fEnum("urgent", [{ v: "", l: "Tất cả" }, { v: "1", l: "🚨 Chỉ gấp" }])}</td>
            <td>{fText("staffNote", 90)}</td>
            <td>{fMulti("masterStatus", [{ v: "__empty", l: "(trống)" }, ...statuses.map((s) => ({ v: s, l: s }))])}</td>
            <td>{fText("claimedName", 80)}</td>
            <td>{fText("name", 90)}</td>
            <td>{fText("tracking", 100)}</td>
            <td>{fText("orderNumber", 90)}</td>
            <td>{fText("email", 100)}</td>
            <td>{fText("phone", 80)}</td>
            <td>{fText("zip", 60)}</td>
            <td>{fMulti("procStatus", [{ v: "__empty", l: "(trống)" }, ...procStatuses.map((s) => ({ v: s, l: s }))])}</td>
            <td>{activeFilters > 0 && <button className="btn sm" onClick={clearFilters} title="Xóa lọc">✕</button>}</td>
          </tr></thead>
          <tbody>
            {paged.map((o) => {
              const procSt = (o.purchases || []).map((p) => p.processStatus).find(Boolean) || "";
              const rowColor = rowBg(o.masterStatus, procSt, statusColors);
              // "Có tracking": khi MỌI hàng (thẻ) trong đơn đều có TRẠNG THÁI XỬ LÝ = "Có Tracking".
              const purs = o.purchases || [];
              const allTracked = purs.length > 0 && purs.every((p) => String(p.processStatus || "").trim().toLowerCase() === "có tracking");
              const ro = o.canEdit === false;   // Lister: đơn không thuộc store mình quản lý → chỉ xem
              const roBg = ro ? "#f8fafc" : undefined;
              return (
              <tr key={o.id} data-oid={o.id} style={{ background: rowColor || undefined, "--rowbg": rowColor || "#fff", boxShadow: o.urgent ? "inset 4px 0 0 0 var(--red)" : undefined }}>
                {canSelect && <td><input type="checkbox" checked={sel.has(o.id)} disabled={ro} onChange={() => toggleSel(o.id)} /></td>}
                <td>{isAdmin
                  ? <select className="input" style={{ padding: "4px 6px", minWidth: 90 }} value={o.team}
                      onChange={(e) => patch(o.id, { team: e.target.value })}>
                      <option value="">— chưa chia —</option>
                      {teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                    </select>
                  : (o.team ? <Badge color="amber">{teamName(o.team)}</Badge> : <span className="muted">—</span>)}
                </td>
                <td style={{ fontWeight: 600 }}>{o.store}{ro && <span title="Không thuộc store bạn quản lý — chỉ xem" style={{ marginLeft: 4 }}>🔒</span>}</td>
                <td style={{ background: o.multiCount > 1 ? "#eef2ff" : undefined }}>
                  <div>{o.orderNo}</div>
                  {o.multiCount > 1 && (
                    <button className="badge" style={{ marginTop: 3, cursor: "pointer", border: "none", background: "#6366f1", color: "#fff", fontSize: 10 }}
                      title="Đơn nhiều sản phẩm — bấm để gom tất cả sản phẩm cùng đơn này" onClick={() => setF("id", o.orderNo)}>
                      📦 {o.multiCount} SP
                    </button>
                  )}
                  {!ro && o.period && activeMonth && o.period !== activeMonth && (
                    <button className="badge" style={{ marginTop: 3, cursor: "pointer", border: "1px solid #0ea5e9", background: "#e0f2fe", color: "#0369a1", fontSize: 10, display: "block" }}
                      title={`Đơn tháng ${o.period} — đẩy sang tháng hiện tại (${activeMonth}) để xử lý lại`} onClick={() => moveToCurrent(o)}>
                      📅 Đẩy sang {activeMonth}
                    </button>
                  )}
                </td>
                {(() => {
                  const cnt = o.addrCount || 0;   // đếm trên TOÀN BỘ đơn (mọi tháng, kể cả đơn cũ)
                  const dup = cnt > 1;
                  const lines = String(o.address || "").split("\n").filter(Boolean);
                  return (
                    <td style={{ minWidth: 180, maxWidth: 260, whiteSpace: "normal", fontSize: 13, lineHeight: 1.5,
                      fontWeight: 600, color: "var(--text)",
                      background: o.blacklist ? "#fde2e2" : dup ? "#fff3cd" : undefined, outline: o.blacklist ? "2px solid var(--red)" : dup ? "1px solid #e0a800" : undefined }}>
                      {lines.length ? (<>
                        <div style={{ fontWeight: 800 }}>{lines[0]}</div>
                        {lines.slice(1).map((l, i) => <div key={i} style={{ fontWeight: 600, color: "var(--text)" }}>{l}</div>)}
                      </>) : <span className="muted">—</span>}
                      {dup && <div style={{ marginTop: 4 }}><span className="badge amber" style={{ fontSize: 10 }} title="Tính trên mọi tháng, kể cả đơn cũ">⚠ {cnt} đơn chung địa chỉ (mọi tháng)</span></div>}
                      <BlacklistBadge o={o} canAdd={(isAdmin || isLister) && !!lines.length} />
                    </td>
                  );
                })()}
                <td>{o.custPhone}</td>
                <td>{Number(o.qty) >= 2
                  ? <span title="Đơn nhiều sản phẩm — chú ý!" style={{ background: "#fff3cd", color: "var(--red)", fontWeight: 800, fontSize: 15, padding: "2px 9px", borderRadius: 20, border: "1.5px solid var(--red)", whiteSpace: "nowrap" }}>⚠ ×{o.qty}</span>
                  : o.qty}</td>
                <td style={{ maxWidth: 240, whiteSpace: "normal" }}>{o.product}</td>
                <td>
                  {o.image ? (
                    <>
                      <a href={o.image} target="_blank" rel="noreferrer" title="Bấm để xem ảnh gốc">
                        <img src={o.image} alt="" loading="lazy" decoding="async" style={{ width: 88, height: 88, objectFit: "contain",
                          background: "#fff", borderRadius: 8, border: "1px solid var(--border)", display: "block", cursor: "zoom-in" }}
                          {...previewProps(o.image)} />
                      </a>
                      {o.imageFallback && <div title="eBay chưa cho ảnh riêng của màu này nên đang tạm dùng ảnh mặc định của listing — app tự thử lại mỗi giờ, hoặc bấm 🖼️ để thử ngay"
                        style={{ fontSize: 10, color: "#b45309", background: "#fff7e6", border: "1px solid #f5c26b", borderRadius: 6, padding: "0 4px", marginTop: 2, width: 88, textAlign: "center", boxSizing: "border-box" }}>⚠ ảnh mặc định</div>}
                      {!ro && <div className="row" style={{ gap: 3, marginTop: 3 }}>
                        <button className="btn sm" style={{ padding: "1px 6px", fontSize: 11 }} title="Lấy lại ảnh đúng biến thể (sửa ảnh sai) — áp cho cả đơn cùng sản phẩm+màu" onClick={() => fetchOneImage(o.id, true)}>🖼️</button>
                        <button className="btn sm" style={{ padding: "1px 6px", fontSize: 11 }} title="Dán link ảnh khác" onClick={() => setImageManual(o)}>✎</button>
                        <button className="btn sm" style={{ padding: "1px 6px", fontSize: 11 }} title="Xóa ảnh" onClick={() => patch(o.id, { image: "" })}>✕</button>
                      </div>}
                    </>
                  ) : (ro ? <span className="muted">—</span> :
                    <>
                      <button className="btn sm" title="Lấy ảnh bìa eBay tự động" onClick={() => fetchOneImage(o.id)}
                        style={{ width: 88, height: 60, padding: 0, fontSize: 22 }}>🖼️</button>
                      <button className="btn sm" style={{ width: 88, marginTop: 3, padding: "2px 0", fontSize: 11 }}
                        title="Dán link ảnh thủ công (khi eBay chặn)" onClick={() => setImageManual(o)}>🔗 Dán link</button>
                    </>
                  )}
                </td>
                <td>{o.link ? <a href={o.link} target="_blank" rel="noreferrer">🔗</a> : ""}</td>
                <td>
                  <input className="input" style={{ padding: "4px 6px", width: 90, background: roBg }} defaultValue={o.size} readOnly={ro}
                    placeholder="nhập…" {...cellProps("Size", (v) => { if (v !== o.size) patch(o.id, { size: v }); })} />
                </td>
                <td>
                  <input className="input" style={{ padding: "4px 6px", width: 90, background: roBg }} defaultValue={o.color} readOnly={ro}
                    placeholder="nhập…" {...cellProps("Màu", (v) => { if (v !== o.color) patch(o.id, { color: v }); })} />
                </td>
                <td>
                  <input className="input" style={{ padding: "4px 6px", width: 80, background: roBg }} type="number" defaultValue={o.profit} readOnly={ro}
                    {...cellProps("Profit", (v) => { const n = Number(v) || 0; if (n !== o.profit) patch(o.id, { profit: n }); })} />
                </td>
                <td>
                  {ro ? (o.deadline || <span className="muted">—</span>)
                    : <DeadlineCell value={o.deadline} refTs={o.createdAt}
                        bind={cellProps("Thời hạn", (v) => { if (v !== o.deadline) patch(o.id, { deadline: v }); })}
                        onPick={(v) => patch(o.id, { deadline: v })} />}
                  {deadlineYearHint(o.deadline, o.createdAt) && <div className="muted" style={{ fontSize: 11 }}>năm {deadlineYearHint(o.deadline, o.createdAt)}</div>}
                </td>
                <td>
                  <input className="input" style={{ padding: "4px 6px", width: 150, background: roBg }} defaultValue={o.masterNote} readOnly={ro} placeholder="ghi chú…"
                    {...cellProps("Note", (v) => { if (v !== o.masterNote) patch(o.id, { masterNote: v }); })} />
                </td>
                <td style={{ background: o.urgent ? "var(--red-bg)" : undefined, minWidth: 150 }}>
                  <label className="row" style={{ gap: 5, cursor: ro ? "default" : "pointer", fontWeight: 700, color: o.urgent ? "var(--red)" : undefined }}>
                    <input type="checkbox" checked={!!o.urgent} disabled={ro} onChange={(e) => patch(o.id, { urgent: e.target.checked })} /> 🚨 Gấp
                  </label>
                  {o.urgent && (
                    <input className="input" style={{ padding: "4px 6px", width: 150, marginTop: 4, borderColor: "var(--red)", background: roBg }}
                      defaultValue={o.urgentNote} readOnly={ro} placeholder="lý do gấp / thông tin…"
                      {...cellProps("Cảnh báo gấp", (v) => { if (v !== o.urgentNote) patch(o.id, { urgentNote: v }); })} />
                  )}
                </td>
                {/* Note NV: khung cố định 170px × tối đa 3 dòng — chữ/link dài tự xuống dòng và cắt "…", rê chuột xem đủ */}
                <td style={{ fontSize: 12, width: 170, minWidth: 170, maxWidth: 170, whiteSpace: "normal" }}>
                  {o.staffNote
                    ? <div title={o.staffNote} style={{ display: "-webkit-box", WebkitBoxOrient: "vertical", WebkitLineClamp: 3, overflow: "hidden", overflowWrap: "anywhere", wordBreak: "break-word", lineHeight: 1.4, maxHeight: "4.2em" }}>{o.staffNote}</div>
                    : <span className="muted">—</span>}
                </td>
                <td>
                  <select className="input" style={{ padding: "4px 6px", minWidth: 110, background: roBg }} value={o.masterStatus} disabled={ro}
                    onChange={(e) => patch(o.id, { masterStatus: e.target.value })}>
                    <option value="">— trống —</option>
                    {statuses.map((s) => <option key={s} value={s}>{s}</option>)}
                  </select>
                  {o.masterStatus === "Đã Cancel" && (
                    <select className="input" style={{ padding: "3px 6px", minWidth: 110, marginTop: 4, fontSize: 12, background: roBg }} disabled={ro}
                      value={o.cancelReason || ""} onChange={(e) => patch(o.id, { cancelReason: e.target.value })} title="Lý do Cancel">
                      <option value="">— lý do cancel —</option>
                      {cancelReasons.map((r) => <option key={r} value={r}>{r}</option>)}
                    </select>
                  )}
                </td>
                <td style={{ fontSize: 12 }}>{o.claimedName ? <Badge color="green">{o.claimedName}</Badge> : <span className="muted">—</span>}</td>
                <td style={{ fontSize: 12 }}>{stack(o, "name", 120, "Name")}</td>
                <td style={{ fontSize: 12, background: allTracked ? "var(--green-bg)" : undefined }}
                    title={allTracked ? "Tất cả hàng trong đơn đều ở trạng thái 'Có Tracking'" : ""}>
                  {allTracked && <div style={{ marginBottom: 3 }}><Badge color="green">✓ Có tracking</Badge></div>}
                  {trackingCell(o, ro)}
                </td>
                <td style={{ fontSize: 12 }}>{stackOrderNo(o)}</td>
                <td style={{ fontSize: 12 }}>{stack(o, "email", 160, "Email")}</td>
                <td style={{ fontSize: 12 }}>{stack(o, "phone", 110, "Phone")}</td>
                <td style={{ fontSize: 12 }}>{stack(o, "zip", 70, "Zip")}</td>
                <td style={{ fontSize: 12 }}>{o.purchases && o.purchases.length
                  ? o.purchases.map((p, i) => p.processStatus ? <div key={i}><Badge>{p.processStatus}</Badge></div> : <div key={i} className="muted">·</div>)
                  : <span className="muted">—</span>}</td>
                <td style={{ whiteSpace: "nowrap" }}>
                  {!ro && <Button sm onClick={() => setEditing(o)}>Sửa</Button>}
                  <Button sm onClick={() => setHistoryFor(o)} title="Lịch sử chỉnh sửa" style={{ marginLeft: ro ? 0 : 4 }}>🕘</Button>
                </td>
              </tr>
              );
            })}
            {filtered.length === 0 && (
              <tr><td colSpan={canSelect ? 27 : 26} style={{ textAlign: "center", padding: 30 }} className="muted">
                Chưa có đơn nào. Bấm <b>Import eBay</b> để đổ đơn vào.
              </td></tr>
            )}
          </tbody>
        </table>
      </div>
      <Pager />

      {importOpen && (
        <ImportModal currentUser={currentUser} stores={stores}
          onClose={() => { setImportOpen(false); syncOrders().catch(() => {}); }} onDone={() => { setImportOpen(false); load(); syncOrders().catch(() => {}); setPolling(12); refreshUser?.(); }} />
      )}
      {storeModal && (
        <Modal title="Đổi store cho đơn đã chọn" onClose={() => setStoreModal(false)}
          footer={<Button onClick={() => setStoreModal(false)}>Đóng</Button>}>
          <div style={{ marginBottom: 10 }}><b>{sel.size}</b> đơn đã chọn, đang ở store: {storeSummary(orders.filter((o) => sel.has(o.id)))}</div>
          <StoreChanger ids={[...sel]} currentUser={currentUser} stores={stores}
            onChanged={(msg) => { setStoreModal(false); setSel(new Set()); syncOrders().catch(() => {}); setErr(msg); setTimeout(() => setErr(""), 5000); }} />
          <div className="muted" style={{ fontSize: 12, marginTop: 10 }}>Đơn nhiều sản phẩm sẽ đổi cả đơn. Chỉ đổi store — người nhận, thẻ, trạng thái giữ nguyên.</div>
        </Modal>
      )}
      {updateMode && (
        <UpdateImportModal mode={updateMode} onClose={() => setUpdateMode(null)}
          onDone={() => { setUpdateMode(null); loadOrders(month); }} />
      )}
      {editing && (
        <OrderModal order={editing} currentUser={currentUser} stores={stores}
          onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load(); syncOrders().catch(() => {}); refreshUser?.(); }} />
      )}
      {historyFor && (
        <HistoryModal orderId={historyFor.id} orderLabel={historyFor.orderNo} onClose={() => setHistoryFor(null)} />
      )}

      <PreviewLayer />
    </div>
  );
}

// Ô cố định bề rộng, cắt gọn bằng "…"; bấm → hiện đầy đủ trên thanh formula bar (để xem + copy).
function TruncCell({ text, w = 120, onShow }) {
  if (!text) return <div className="muted">·</div>;
  return (
    <div onClick={() => onShow && onShow(text)} title={text}
      style={{ maxWidth: w, cursor: "pointer", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
      {text}
    </div>
  );
}

// Deadline cell: free-text DD/MM + a 📅 button that opens the native date picker.
function DeadlineCell({ value, refTs, bind, onPick }) {
  const d0 = deadlineDate(value, refTs), p2 = (n) => String(n).padStart(2, "0");
  const iso = d0 ? `${d0.getFullYear()}-${p2(d0.getMonth() + 1)}-${p2(d0.getDate())}` : "";   // lịch mở đúng tháng + năm của hạn
  const dateRef = useRef(null);
  const textRef = useRef(null);
  const openPicker = () => {
    const el = dateRef.current; if (!el) return;
    try { el.showPicker(); } catch { el.focus(); }
  };
  const onDate = (e) => {
    const d = e.target.value; if (!d) return;       // d = "YYYY-MM-DD"
    const [, m, day] = d.split("-");
    const ddmm = `${day}/${m}`;                      // → DD/MM
    if (textRef.current) textRef.current.value = ddmm;
    onPick(ddmm);
  };
  return (
    <div style={{ display: "flex", gap: 3, alignItems: "center" }}>
      <input ref={textRef} type="text" className="input" style={{ width: 64, padding: "4px 6px" }}
        defaultValue={value} placeholder="DD/MM" {...bind} />
      <input key={iso} ref={dateRef} type="date" defaultValue={iso} tabIndex={-1} aria-hidden="true"
        style={{ width: 1, height: 1, opacity: 0, padding: 0, border: 0, pointerEvents: "none" }} onChange={onDate} />
      <button type="button" className="btn sm" style={{ padding: "3px 7px" }} title="Chọn từ lịch" onClick={openPicker}>📅</button>
    </div>
  );
}

// Ô Thời hạn (controlled) có lịch — dùng trong modal Thêm/Sửa đơn, đồng bộ định dạng DD/MM với sheet.
function DeadlinePicker({ value, onChange }) {
  const dateRef = useRef(null);
  const openPicker = () => { const el = dateRef.current; if (!el) return; try { el.showPicker(); } catch { el.focus(); } };
  const onDate = (e) => { const d = e.target.value; if (!d) return; const [, m, day] = d.split("-"); onChange(`${day}/${m}`); };
  return (
    <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
      <input type="text" className="input" style={{ flex: 1 }} value={value || ""} placeholder="DD/MM" onChange={(e) => onChange(e.target.value)} />
      <input ref={dateRef} type="date" tabIndex={-1} aria-hidden="true"
        style={{ width: 1, height: 1, opacity: 0, padding: 0, border: 0, pointerEvents: "none" }} onChange={onDate} />
      <button type="button" className="btn" style={{ padding: "6px 10px" }} title="Chọn từ lịch" onClick={openPicker}>📅</button>
    </div>
  );
}

// "Ha US 1 (12), Ha US 2 (3)"
function storeSummary(list) {
  const n = {};
  for (const o of list) n[o.store || "(trống)"] = (n[o.store || "(trống)"] || 0) + 1;
  return Object.entries(n).sort((a, b) => b[1] - a[1]).map(([s, c]) => `${s} (${c})`).join(", ") || "—";
}

// Chọn store đúng + nút đổi store cho danh sách đơn (dùng ở thanh chọn đơn và kết quả import).
// ⛔ Địa chỉ trong danh sách đen (Admin/Lister chặn) → cảnh báo đỏ. Admin/Lister bấm "⛔ Chặn" để đưa địa chỉ đơn này vào danh sách đen.
export function BlacklistBadge({ o, canAdd }) {
  const [busy, setBusy] = useState(false);
  if (o.blacklist) return (
    <div style={{ marginTop: 4 }}>
      <span className="badge" style={{ fontSize: 11, background: "var(--red)", color: "#fff", fontWeight: 800, whiteSpace: "normal" }}
        title="Địa chỉ này đã bị Admin/Lister đưa vào danh sách đen">⛔ DANH SÁCH ĐEN{o.blacklist.reason ? `: ${o.blacklist.reason}` : ""}</span>
    </div>
  );
  if (!canAdd) return null;
  async function add() {
    const reason = prompt("Đưa ĐỊA CHỈ đơn " + (o.orderNo || o.id) + " vào danh sách đen.\nLý do (tùy chọn):");
    if (reason === null) return;
    setBusy(true);
    try { await api.post("/api/blacklist", { address: o.address, reason: reason.trim() }); alert("✓ Đã đưa địa chỉ vào danh sách đen — đơn trùng địa chỉ sẽ hiện cảnh báo sau vài giây."); }
    catch (e) { alert(e.message); } finally { setBusy(false); }
  }
  return <div style={{ marginTop: 4 }}><button className="btn sm" disabled={busy} style={{ fontSize: 10, padding: "1px 6px", opacity: 0.7 }}
    title="Đưa địa chỉ này vào danh sách đen" onClick={add}>⛔ Chặn địa chỉ</button></div>;
}

function StoreChanger({ ids, currentUser, stores, fixedStore = "", onChanged }) {
  const options = currentUser.role === "Admin" ? stores : stores.filter((s) => (currentUser.storeNames || []).includes(s));
  const [picked, setPicked] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const store = fixedStore || picked;
  async function run() {
    if (!store) { setErr("Chọn store đúng trước"); return; }
    setBusy(true); setErr("");
    try {
      const r = await api.post("/api/orders/change-store", { ids, store });
      onChanged(`✓ Đã đổi ${r.changed} dòng đơn sang store ${r.store}.${r.denied ? ` ${r.denied} đơn không đổi được vì thuộc store bạn không quản lý.` : ""}`, r);
    } catch (e) { setErr(e.message); } finally { setBusy(false); }
  }
  return (
    <div>
      <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
        {!fixedStore && (
          <select className="input" style={{ maxWidth: 240 }} value={picked} onChange={(e) => setPicked(e.target.value)} aria-label="Store đúng">
            <option value="">— chọn store đúng —</option>
            {options.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        )}
        <Button variant="primary" disabled={busy || !store} onClick={run}>{busy ? "Đang đổi…" : fixedStore ? `Chuyển ${ids.length} đơn sang ${fixedStore}` : `Đổi store ${ids.length} đơn`}</Button>
      </div>
      {err && <div style={{ color: "var(--red)", marginTop: 6 }}>{err}</div>}
    </div>
  );
}

function ImportModal({ currentUser, stores, onClose, onDone }) {
  const isAdmin = currentUser.role === "Admin";
  const myStores = isAdmin ? stores : (currentUser.storeNames || []);
  const [store, setStore] = useState(myStores[0] || "");
  const [parsed, setParsed] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [result, setResult] = useState(null);
  const [fixMsg, setFixMsg] = useState("");     // đổi store cho đơn vừa nhập
  const [moveMsg, setMoveMsg] = useState("");   // chuyển đơn trùng đang nằm ở store khác

  function onFile(e) {
    const file = e.target.files[0]; if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const txt = String(reader.result);
      // Tự nhận: file eBay OrdersReport hoặc mẫu chuẩn OrderHub (cột "ID Order").
      try { setParsed(parseEbayCsv(txt)); setErr(""); }
      catch {
        try { setParsed(parseOrderHubCsv(txt)); setErr(""); }
        catch (e2) { setErr(e2.message); setParsed(null); }
      }
    };
    reader.readAsText(file, "utf-8");
  }
  async function doImport() {
    if (!store) { setErr("Chọn store trước"); return; }
    if (!parsed?.rows?.length) { setErr("Chưa có dữ liệu"); return; }
    setBusy(true); setErr("");
    try {
      const r = await api.post("/api/orders/import", { store, rows: parsed.rows });
      setResult(r);
    } catch (e) { setErr(e.message); } finally { setBusy(false); }
  }

  return (
    <Modal title="Import đơn từ file eBay" onClose={onClose}
      footer={result
        ? <Button variant={fixMsg || moveMsg || !result.otherStore?.length ? "primary" : ""} onClick={onDone}>Xong</Button>
        : <>
            <Button onClick={onClose}>Hủy</Button>
            <Button variant="primary" disabled={busy || !parsed} onClick={doImport}>
              {busy ? "Đang import…" : "Import"}
            </Button>
          </>}>
      {result ? (
        <div>
          <div className="badge green" style={{ marginBottom: 10 }}>Import xong ✓</div>
          <div>Thêm mới: <b>{result.inserted}</b> · Trùng đã bỏ qua: <b>{result.duplicates}</b> · Dòng lỗi: {result.skipped}</div>
          {result.blacklisted > 0 && <div style={{ color: "var(--red)", fontWeight: 700, marginTop: 4 }}>⛔ {result.blacklisted} đơn giao tới địa chỉ trong DANH SÁCH ĐEN — xem ô Địa chỉ màu đỏ.</div>}
          <div className="muted" style={{ marginTop: 6 }}>Tổng dòng đọc: {result.total} · Store: {store}</div>
          {(result.otherStore?.length > 0 || moveMsg) && (
            <div className="card" style={{ padding: 10, marginTop: 12, background: "#fff7e6", borderColor: "#f5c26b" }}>
              {moveMsg ? <span style={{ color: "var(--green)" }}>{moveMsg}</span> : <>
                <div style={{ marginBottom: 8 }}>⚠ <b>{result.otherStore.length}</b> đơn trong file đã có sẵn nhưng đang nằm ở store khác: {storeSummary(result.otherStore)}. Nếu lần trước nhập nhầm store, bấm để chuyển:</div>
                <StoreChanger ids={result.otherStore.map((x) => x.id)} currentUser={currentUser} stores={stores} fixedStore={store} onChanged={setMoveMsg} />
              </>}
            </div>
          )}
          {result.otherStoreLocked > 0 && <div className="muted" style={{ marginTop: 8 }}>{result.otherStoreLocked} đơn trong file đang ở store bạn không quản lý — nếu sai store, nhờ Admin đổi.</div>}
          {result.insertedIds?.length > 0 && (
            <div style={{ borderTop: "1px solid var(--border)", marginTop: 12, paddingTop: 10 }}>
              {fixMsg ? <span style={{ color: "var(--green)" }}>{fixMsg}</span> : <>
                <div className="muted" style={{ marginBottom: 6 }}>Lỡ chọn sai store? Đổi store cho {result.insertedIds.length} đơn vừa nhập:</div>
                <StoreChanger ids={result.insertedIds} currentUser={currentUser} stores={stores} onChanged={setFixMsg} />
              </>}
            </div>
          )}
        </div>
      ) : (
        <>
          <div className="field">
            <label className="label">Store (file này thuộc store nào?)</label>
            {isAdmin ? (
              <input className="input" list="store-list" value={store} placeholder="Gõ tên store (vd Ha US 19)"
                onChange={(e) => setStore(e.target.value)} />
            ) : (
              <>
                <select className="input" value={myStores.includes(store) ? store : "__new"}
                  onChange={(e) => setStore(e.target.value === "__new" ? "" : e.target.value)}>
                  <option value="">— chọn store —</option>
                  {myStores.map((s) => <option key={s} value={s}>{s}</option>)}
                  <option value="__new">+ store mới…</option>
                </select>
                {!myStores.includes(store) && (
                  <input className="input" style={{ marginTop: 6 }} value={store} placeholder="Tên store MỚI (chưa có sẽ tự thêm vào tài khoản bạn)"
                    onChange={(e) => setStore(e.target.value)} />
                )}
              </>
            )}
            <datalist id="store-list">{stores.map((s) => <option key={s} value={s} />)}</datalist>
          </div>
          <div className="field">
            <label className="label">File .csv (eBay OrdersReport hoặc Google Sheet của bạn)</label>
            <input type="file" accept=".csv,text/csv" onChange={onFile} />
            <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
              Google Sheet: <b>File → Download → CSV</b> rồi chọn tại đây. Tự nhận cột mã đơn, địa chỉ, link, Variation.
            </div>
          </div>
          {parsed && <div className="badge blue">Đọc được {parsed.count} đơn</div>}
          {err && <div style={{ color: "var(--red)", marginTop: 10 }}>{err}</div>}
        </>
      )}
    </Modal>
  );
}

// Import CẬP NHẬT theo Mã đơn (Admin). mode="order" (Sheet Tổng) | "process" (Sheet Con / xử lý).
function UpdateImportModal({ mode, onClose, onDone }) {
  const isProc = mode === "process";
  const endpoint = isProc ? "/api/purchases/update-import" : "/api/orders/update-import";
  const title = isProc ? "Nhập thông tin XỬ LÝ (theo Mã đơn)" : "Nhập thông tin ĐƠN HÀNG (theo Mã đơn)";
  const [text, setText] = useState("");
  const [parsed, setParsed] = useState(null);   // { updates, matchedCols, unknownCols, otherGroupCols } | null
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [result, setResult] = useState(null);

  function doParse(txt) {
    setText(txt);
    if (!String(txt).trim()) { setParsed(null); setErr(""); return; }
    const p = parseUpdateCsv(txt, mode);
    if (p.error) { setErr(p.error); setParsed(null); } else { setErr(""); setParsed(p); }
  }
  function onFile(e) {
    const file = e.target.files[0]; if (!file) return;
    const reader = new FileReader();
    reader.onload = () => doParse(String(reader.result));
    reader.readAsText(file, "utf-8");
  }
  async function doUpdate() {
    if (!parsed?.updates?.length) { setErr("Chưa có dòng nào để cập nhật"); return; }
    setBusy(true); setErr("");
    try { setResult(await api.post(endpoint, { updates: parsed.updates })); }
    catch (e) { setErr(e.message); } finally { setBusy(false); }
  }

  return (
    <Modal title={title} onClose={onClose}
      footer={result
        ? <Button variant="primary" onClick={onDone}>Xong</Button>
        : <>
            <Button onClick={onClose}>Hủy</Button>
            <Button variant="primary" disabled={busy || !parsed?.updates?.length} onClick={doUpdate}>
              {busy ? "Đang cập nhật…" : `Cập nhật ${parsed?.updates?.length || 0} đơn`}
            </Button>
          </>}>
      {result ? (
        <div>
          <div className="badge green" style={{ marginBottom: 10 }}>Cập nhật xong ✓</div>
          <div>Khớp &amp; cập nhật: <b>{result.matched}</b> đơn · Không tìm thấy: <b>{result.notFound}</b>
            {isProc && typeof result.created === "number" && <> · Tạo dòng xử lý mới: <b>{result.created}</b></>}
            {" "}· Dòng đã sửa: {result.rows}</div>
        </div>
      ) : (
        <>
          <div className="muted" style={{ fontSize: 13, marginBottom: 10 }}>
            Khớp đơn theo cột <b>Mã đơn</b> (hoặc <b>Hub ID</b> nếu có — chính xác từng dòng). Chỉ cập nhật cột
            <b> trùng tên</b> thuộc nhóm <b>{isProc ? "XỬ LÝ (Sheet Con)" : "ĐƠN HÀNG (Sheet Tổng)"}</b>; ô trống bỏ qua.
            {isProc
              ? " Ghi vào dòng thẻ đầu tiên của đơn (chưa có thì tạo mới, KHÔNG đụng số thẻ)."
              : " Mẹo: bấm 📤 Xuất CSV, sửa trong Google Sheet rồi tải lại."}
          </div>
          <div className="field">
            <label className="label">Tải file .csv</label>
            <input type="file" accept=".csv,text/csv" onChange={onFile} />
          </div>
          <div className="field">
            <label className="label">…hoặc dán nội dung CSV (gồm dòng tiêu đề)</label>
            <textarea className="input" rows={6} value={text}
              placeholder={isProc ? "Mã đơn,Order#,Tracking,Trạng thái xử lý…" : "Hub ID,Mã đơn,Trạng thái,Ghi chú tổng…"}
              onChange={(e) => doParse(e.target.value)} style={{ resize: "vertical", fontFamily: "monospace", fontSize: 12 }} />
          </div>
          {parsed && (
            <div style={{ fontSize: 13 }}>
              <div className="badge blue">{parsed.updates.length} đơn sẽ cập nhật</div>
              <div style={{ marginTop: 6 }}>Cột cập nhật: <b>{parsed.matchedCols.join(", ") || "—"}</b></div>
              {parsed.otherGroupCols?.length > 0 &&
                <div className="muted" style={{ marginTop: 4 }}>Bỏ qua cột nhóm khác: {parsed.otherGroupCols.join(", ")}</div>}
              {parsed.unknownCols.length > 0 &&
                <div className="muted" style={{ marginTop: 4 }}>Bỏ qua cột lạ: {parsed.unknownCols.join(", ")}</div>}
            </div>
          )}
          {err && <div style={{ color: "var(--red)", marginTop: 10 }}>{err}</div>}
        </>
      )}
    </Modal>
  );
}

function OrderModal({ order, currentUser, stores, onClose, onSaved }) {
  const isNew = !order.id;
  const isAdmin = currentUser.role === "Admin";
  const isLister = currentUser.role === "Lister";
  const myStores = isAdmin ? stores : (currentUser.storeNames || []);
  const canChangeStore = isAdmin || isLister;
  // Field CHUNG cho cả đơn (mọi sản phẩm dùng chung).
  const [shared, setShared] = useState({
    id: order.id || "", store: order.store || (myStores[0] || ""),
    custPhone: order.custPhone || "", address: order.address || "", deadline: order.deadline || "",
  });
  // Field theo TỪNG sản phẩm (khi thêm mới có thể nhiều dòng).
  const blankItem = () => ({ product: "", qty: "", link: "", size: "", color: "", profit: 0 });
  const [items, setItems] = useState([{
    product: order.product || "", qty: order.qty || "", link: order.link || "",
    size: order.size || "", color: order.color || "", profit: order.profit || 0,
  }]);
  const [err, setErr] = useState("");
  const upS = (k, v) => setShared((p) => ({ ...p, [k]: v }));
  const upI = (i, k, v) => setItems((p) => p.map((it, idx) => idx === i ? { ...it, [k]: v } : it));
  const addItem = () => setItems((p) => [...p, blankItem()]);
  const removeItem = (i) => setItems((p) => p.filter((_, idx) => idx !== i));

  async function save() {
    setErr("");
    try {
      if (isNew) await api.post("/api/orders", { ...shared, items });
      else await api.put(`/api/orders/${order.id}`, { ...shared, ...items[0] });
      if (!isNew && canChangeStore && shared.store !== (order.store || "")) await api.post("/api/orders/change-store", { ids: [order.id], store: shared.store });
      onSaved();
    } catch (e) { setErr(e.message); }
  }
  async function remove() {
    if (!confirm("Xóa đơn này?")) return;
    try { await api.del(`/api/orders/${order.id}`); onSaved(); } catch (e) { setErr(e.message); }
  }

  // Khối nhập 1 sản phẩm.
  const itemBlock = (it, i) => (
    <div key={i} style={{ border: "1px solid var(--border)", borderRadius: 8, padding: 10, marginBottom: 8, background: items.length > 1 ? "#f8fafc" : undefined }}>
      {items.length > 1 && (
        <div className="row" style={{ marginBottom: 6 }}>
          <span className="badge blue">Sản phẩm {i + 1}</span>
          <div className="spacer" />
          <Button sm variant="danger" onClick={() => removeItem(i)}>✕ Bỏ</Button>
        </div>
      )}
      <Input label="Sản phẩm" value={it.product} onChange={(e) => upI(i, "product", e.target.value)} />
      <Input label="Link sản phẩm" value={it.link} onChange={(e) => upI(i, "link", e.target.value)} />
      <div className="row" style={{ gap: 10 }}>
        <div style={{ flex: 1 }}><Input label="SL" value={it.qty} onChange={(e) => upI(i, "qty", e.target.value)} /></div>
        <div style={{ flex: 1 }}><Input label="Size/Variation" value={it.size} onChange={(e) => upI(i, "size", e.target.value)} /></div>
        <div style={{ flex: 1 }}><Input label="Màu" value={it.color} onChange={(e) => upI(i, "color", e.target.value)} /></div>
      </div>
      <Input label="Profit (ròng)" type="number" value={it.profit} onChange={(e) => upI(i, "profit", e.target.value)} />
    </div>
  );

  return (
    <Modal title={isNew ? "Thêm đơn" : `Sửa đơn ${order.id}`} onClose={onClose}
      footer={<>
        {!isNew && (isAdmin || currentUser.role === "Lister") && <Button variant="danger" onClick={remove}>Xóa</Button>}
        <div className="spacer" />
        <Button onClick={onClose}>Hủy</Button>
        <Button variant="primary" onClick={save}>Lưu</Button>
      </>}>
      {isNew && (
        <>
          <Input label="ID Order" value={shared.id} onChange={(e) => upS("id", e.target.value)} />
          <div className="field">
            <label className="label">Store</label>
            <input className="input" list="ordermodal-stores" value={shared.store} onChange={(e) => upS("store", e.target.value)}
              placeholder="Gõ để tìm store, hoặc gõ tên store MỚI…" autoComplete="off" />
            <datalist id="ordermodal-stores">
              {(isAdmin ? stores : myStores).map((s) => <option key={s} value={s} />)}
            </datalist>
          </div>
        </>
      )}
      {!isNew && canChangeStore && (
        <div className="field">
          <label className="label">Store</label>
          <select className="input" value={shared.store} onChange={(e) => upS("store", e.target.value)}>
            {[...new Set([order.store || "", ...(isAdmin ? stores : stores.filter((s) => myStores.includes(s)))])].map((s) => <option key={s} value={s}>{s || "— chưa có —"}</option>)}
          </select>
          {shared.store !== (order.store || "") && <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>Sẽ chuyển cả đơn {order.orderNo} từ "{order.store}" sang "{shared.store}".</div>}
        </div>
      )}
      <Input label="SĐT khách" value={shared.custPhone} onChange={(e) => upS("custPhone", e.target.value)} />
      <div className="field">
        <label className="label">Address</label>
        <textarea className="input" rows={3} value={shared.address} onChange={(e) => upS("address", e.target.value)} />
      </div>

      {isNew && items.length > 1 && <div className="muted" style={{ fontSize: 12, marginBottom: 4 }}>📦 Đơn nhiều sản phẩm — dùng chung ID, địa chỉ, SĐT, thời hạn.</div>}
      {items.map(itemBlock)}
      {isNew && (
        <Button sm onClick={addItem} style={{ marginBottom: 10 }}>＋ Thêm sản phẩm khác</Button>
      )}

      <div className="field">
        <label className="label">Thời hạn</label>
        <DeadlinePicker value={shared.deadline} onChange={(v) => upS("deadline", v)} />
      </div>
      {err && <div style={{ color: "var(--red)" }}>{err}</div>}
    </Modal>
  );
}

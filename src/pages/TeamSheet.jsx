import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api } from "../api.js";
import { Button, Badge } from "../ui.jsx";
import { rowBg } from "../statusColors.js";
import { compareState } from "../usState.js";
import { deadlineKey, deadlineYearHint } from "../../server/deadline.js";
import { useFormulaBar } from "../useFormulaBar.jsx";
import { useImagePreview } from "../ImagePreview.jsx";
import MultiFilter from "../MultiFilter.jsx";
import HistoryModal from "../HistoryModal.jsx";
import { fileToResizedDataUrl, imageFromPaste } from "../imageUtil.js";
import { useCardDecrypt } from "../useLanKey.js";
import { useFitHeight } from "../useFitHeight.js";
import { prepareCardForSave, onLanKeyChange, lanKeyReady } from "../cardKeyLan.js";

// Cột Sheet Con (đúng thứ tự header) + độ rộng mặc định — cho tính năng kéo giãn cột.
const SHEET_COLS = [
  { key: "mstatus", w: 110 }, { key: "store", w: 95 }, { key: "idorder", w: 105 }, { key: "address", w: 160 },
  { key: "image", w: 96 }, { key: "product", w: 190 }, { key: "link", w: 48 }, { key: "size", w: 75 },
  { key: "color", w: 70 }, { key: "qty", w: 55 }, { key: "profit", w: 70 }, { key: "deadline", w: 80 },
  { key: "notetong", w: 110 }, { key: "notelister", w: 120 }, { key: "claim", w: 100 }, { key: "card", w: 160 },
  { key: "site", w: 110 },
  { key: "amount", w: 90 }, { key: "name", w: 130 }, { key: "tracking", w: 170 }, { key: "ordernum", w: 130 },
  { key: "email", w: 160 }, { key: "phone", w: 120 }, { key: "zip", w: 80 }, { key: "procstatus", w: 125 },
  { key: "time", w: 75 }, { key: "del", w: 50 },
  { key: "note1", w: 95 }, { key: "note2", w: 95 }, { key: "note3", w: 95 }, { key: "note4", w: 95 },
];

// Sheet Con — team members process their divided orders. One order groups 1+ card
// rows (purchases); order-level cells use rowSpan. Master status drives row colour.
export default function TeamSheet({ currentUser, teams }) {
  const isAdmin = currentUser.role === "Admin";
  const isManager = isAdmin || currentUser.role === "Leader";   // can distribute orders
  const [orders, setOrders] = useState([]);
  const [procStatuses, setProcStatuses] = useState([]);
  const [sites, setSites] = useState([]);   // site đã dùng (gợi ý dropdown cột Site)
  const [colors, setColors] = useState({});
  const [assignUsers, setAssignUsers] = useState([]);
  // Khôi phục bộ lọc đã lưu (giữ nguyên khi chuyển tab rồi quay lại / tải lại trang).
  const SAVED = (() => { try { return JSON.parse(localStorage.getItem("teamSheetFilters") || "{}"); } catch { return {}; } })();
  const [filter, setFilter] = useState(SAVED.filter || "all"); // all | unclaimed | mine
  const [teamFilter, setTeamFilter] = useState(SAVED.teamFilter || ""); // "" = all teams
  const [q, setQ] = useState(SAVED.q || "");
  const [cf, setCf] = useState(SAVED.cf || {});                // per-column filters
  const [deadlineSort, setDeadlineSort] = useState(SAVED.deadlineSort || "");   // "" | "asc" | "desc"
  const [amountSort, setAmountSort] = useState(SAVED.amountSort || "");         // "" | "asc" | "desc"
  const [stateSort, setStateSort] = useState(SAVED.stateSort || "");            // "" | "asc" | "desc"
  const [timeSort, setTimeSort] = useState(SAVED.timeSort || "");               // "" | "desc" | "asc"
  const [historyFor, setHistoryFor] = useState(null);
  const [pinned, setPinned] = useState(SAVED.pinned !== false);
  const fitRef = useFitHeight(pinned);
  const [freezeCols, setFreezeCols] = useState(Number.isFinite(SAVED.freezeCols) ? SAVED.freezeCols : 3);   // số cột ghim từ trái
  const [colLefts, setColLefts] = useState([]);
  const [resizeOn, setResizeOn] = useState(!!SAVED.resizeOn);   // bật kéo giãn độ rộng cột
  const [colW, setColW] = useState(() => { try { return JSON.parse(localStorage.getItem("teamSheetColW") || "{}"); } catch { return {}; } });
  const colWRef = useRef(colW);
  useEffect(() => { colWRef.current = colW; }, [colW]);
  const setW = (key, px) => setColW((w) => { const n = { ...w, [key]: Math.max(40, Math.round(px)) }; try { localStorage.setItem("teamSheetColW", JSON.stringify(n)); } catch {} return n; });
  const resetColW = () => { setColW({}); try { localStorage.removeItem("teamSheetColW"); } catch {} };
  const tableRef = useRef(null);
  const [sumRes, setSumRes] = useState(null);   // kết quả cộng cột: { label, text }
  const { previewProps, PreviewLayer } = useImagePreview();   // phóng ảnh khi rê chuột (không re-render bảng)
  const [masterStatuses, setMasterStatuses] = useState([]);
  const [months, setMonths] = useState([]);
  const [activeMonth, setActiveMonth] = useState("");
  const [month, setMonth] = useState("");
  const [err, setErr] = useState("");
  // Ô Rule: Admin nhập, mọi người xem. Lưu ở settings "teamSheetRules". Thu gọn/mở nhớ theo máy.
  const [rules, setRules] = useState("");
  const [ruleDraft, setRuleDraft] = useState(null);   // null = không sửa; chuỗi = đang sửa
  const [ruleOpen, setRuleOpen] = useState(() => { try { return localStorage.getItem("ts.ruleOpen") !== "0"; } catch { return true; } });
  const toggleRule = () => setRuleOpen((v) => { try { localStorage.setItem("ts.ruleOpen", v ? "0" : "1"); } catch {} return !v; });
  async function saveRules() {
    try { await api.put("/api/settings/teamSheetRules", { value: ruleDraft }); setRules(ruleDraft); setRuleDraft(null); }
    catch (e) { setErr(e.message); }
  }
  const { cellProps, Bar, viewCell, close } = useFormulaBar();
  // Tắt key / khóa thẻ → đóng thanh công thức ngay (không để lộ số thẻ vừa xem).
  useEffect(() => onLanKeyChange(() => { if (!lanKeyReady()) close(); }), []);

  // Lưu bộ lọc để giữ nguyên khi rời tab rồi quay lại.
  useEffect(() => {
    try { localStorage.setItem("teamSheetFilters", JSON.stringify({ filter, teamFilter, q, cf, deadlineSort, amountSort, stateSort, timeSort, pinned, freezeCols, resizeOn })); } catch {}
  }, [filter, teamFilter, q, cf, deadlineSort, amountSort, stateSort, timeSort, pinned, freezeCols, resizeOn]);

  const lastSync = useRef(0);   // mốc delta-sync (ms)
  async function loadOrders(m) {
    try {
      const r = await api.get(`/api/team-orders?month=${encodeURIComponent(m || month)}`);   // tải đầy đủ
      setOrders(r.orders); lastSync.current = r.now || Date.now();
    } catch (e) { setErr(e.message); }
  }
  async function load() {
    try {
      const s = (await api.get("/api/settings")).settings;
      setProcStatuses(s.processStatuses || []);
      setMasterStatuses(s.masterStatuses || []);
      setColors(s.statusColors || {});
      setRules(typeof s.teamSheetRules === "string" ? s.teamSheetRules : "");
      if (isManager) setAssignUsers((await api.get("/api/assignable-users")).users);
      const mo = await api.get("/api/months");
      setMonths(mo.months); setActiveMonth(mo.activeMonth);
      setMonth((cur) => cur || mo.activeMonth);
    } catch (e) { setErr(e.message); }
    try { setSites((await api.get("/api/sites")).sites || []); } catch {}
  }
  useEffect(() => { load(); }, []);
  useEffect(() => { if (month) loadOrders(month); }, [month]);

  // Tự cập nhật mỗi 15s: đơn mới / trạng thái / chỉnh sửa đều hiện ngay,
  // chỉ CHỪA đúng dòng đang được focus (đang gõ) để không mất chữ.
  useEffect(() => {
    if (!month) return;
    let n = 0;
    const t = setInterval(async () => {
      if (document.hidden) return;   // tab ẩn → không poll
      if (!lastSync.current) return;   // chưa tải xong lần đầu → KHÔNG poll (tránh gọi full since=0 chồng chất → treo)
      if (++n % 20 === 0) { loadOrders(month); return; }   // ~10 phút tải lại đầy đủ (bắt đơn bị xóa/chuyển tháng)
      try {
        // DELTA: chỉ lấy đơn ĐÃ ĐỔI từ mốc trước → poll rất nhẹ (vài đơn thay vì cả nghìn).
        const r = await api.get(`/api/team-orders?month=${encodeURIComponent(month)}&since=${lastSync.current}`);
        lastSync.current = r.now || lastSync.current;
        if (!r.orders || !r.orders.length) return;
        const editingId = document.activeElement?.closest?.("tr[data-oid]")?.getAttribute("data-oid") || null;
        setOrders((prev) => {
          const byId = new Map(prev.map((o) => [o.id, o]));
          for (const f of r.orders) {
            if (editingId && String(f.id) === editingId && byId.has(f.id)) continue;   // giữ dòng đang gõ
            byId.set(f.id, f);
          }
          return [...byId.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
        });
      } catch {}
    }, 30000);
    return () => clearInterval(t);
  }, [month]);

  const teamName = (id) => teams.find((t) => t.id === id)?.name || id;
  const canClaim = (o) => isAdmin || ((currentUser.teamIds || []).includes(o.team));
  const assignableFor = (o) => assignUsers.filter((u) => (u.teamIds || []).includes(o.team));

  const myTeamOptions = isAdmin ? teams : teams.filter((t) => (currentUser.teamIds || []).includes(t.id));
  const storeOptions = useMemo(() => [...new Set(orders.map((o) => o.store).filter(Boolean))].sort(), [orders]);

  const setF = (key, val) => setCf((p) => ({ ...p, [key]: val }));
  const clearFilters = () => { setCf({}); setQ(""); };
  const activeFilters = Object.values(cf).filter((v) => Array.isArray(v) ? v.length : v).length + (q.trim() ? 1 : 0);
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

  // Giải mã thẻ phía trình duyệt (chỉ khi ở LAN + có khóa). p.card giờ là ciphertext.
  const cardCiphers = useMemo(() => (orders || []).flatMap((o) => (o.purchases || []).map((p) => p && p.card)).filter(Boolean), [orders]);
  const { text: cardText, rev } = useCardDecrypt(cardCiphers);
  // "🔒"/"…" là GLYPH hiển thị khi chưa giải mã được, KHÔNG phải nội dung sửa được.
  const isLockedText = (t) => t === "🔒" || t === "…";
  // Giá trị ĐƯA VÀO ô nhập: nếu đang khóa (không key) thì để TRỐNG (tránh dán MÃ bị dính "🔒" phía trước).
  const cardCellValue = (p) => { const t = cardText(p && p.card); return isLockedText(t) ? "" : t; };

  const list = useMemo(() => {
    const T = (v) => String(v ?? "").toLowerCase();
    const s = q.trim().toLowerCase();
    const txt = (val, f) => !f || T(val).includes(T(f));
    const pTxt = (o, field, f) => !f || (o.purchases || []).some((p) => T(p[field]).includes(T(f)));
    const cfa = (k) => Array.isArray(cf[k]) ? cf[k] : [];
    let arr = orders;
    if (teamFilter) arr = arr.filter((o) => o.team === teamFilter);
    if (filter === "unclaimed") arr = arr.filter((o) => !o.claimedBy && o.masterStatus !== "Đã Up" && o.masterStatus !== "Đã Cancel");
    else if (filter === "mine") arr = arr.filter((o) => o.claimedBy === currentUser.id);
    return arr.filter((o) => {
      if (s && ![o.orderNo, o.id, o.store, o.product, o.address, o.masterStatus, o.claimedName, o.note1, o.note2, o.note3, o.note4].some((v) => T(v).includes(s))
            && !(o.purchases || []).some((p) => [cardText(p.card), p.name, p.orderNumber, p.email, p.tracking, p.phone, p.zip].some((v) => T(v).includes(s)))) return false;
      if (cfa("masterStatus").length && !cfa("masterStatus").some((v) => v === "__empty" ? !o.masterStatus : o.masterStatus === v)) return false;
      if (cfa("store").length && !cfa("store").includes(o.store)) return false;
      if (!txt(o.orderNo, cf.id)) return false;
      if (!txt(o.product, cf.product)) return false;
      if (!txt(o.size, cf.size)) return false;
      if (!txt(o.color, cf.color)) return false;
      if (!txt(o.address, cf.address)) return false;
      if (!txt(o.qty, cf.qty)) return false;
      if (!txt(o.profit, cf.profit)) return false;
      if (!txt(o.deadline, cf.deadline)) return false;
      if (!txt(o.masterNote, cf.masterNote)) return false;
      if (!txt(o.staffNote, cf.staffNote)) return false;
      if (!txt(o.claimedName, cf.claimedName)) return false;
      for (const nf of ["note1", "note2", "note3", "note4"]) if (!txt(o[nf], cf[nf])) return false;
      // Lọc cột Thẻ theo SỐ THẬT (giải mã); các cột khác giữ nguyên.
      if (cf.card && !(o.purchases || []).some((p) => T(cardText(p.card)).includes(T(cf.card)))) return false;
      for (const pf of ["amount", "name", "orderNumber", "email", "tracking", "phone", "zip", "site"]) if (!pTxt(o, pf, cf[pf])) return false;
      if (cfa("procStatus").length && !cfa("procStatus").some((v) => v === "__empty" ? !(o.purchases || []).some((p) => p.processStatus) : (o.purchases || []).some((p) => p.processStatus === v))) return false;
      return true;
    });
  }, [orders, filter, teamFilter, currentUser.id, q, cf, rev]);

  // Optional sort by deadline (DD/MM, năm suy theo ngày tạo đơn). Empty deadlines always go last.
  const amountOf = (o) => (o.purchases || []).reduce((s, p) => s + (Number(p.amount) || 0), 0);   // tổng số tiền của đơn
  const timeOf = (o) => Math.max(0, ...(o.purchases || []).map((p) => Number(p.orderTime) || 0));   // đơn nhiều dòng thẻ: lấy Time mới nhất
  const displayed = useMemo(() => {
    if (timeSort) return [...list].sort((a, b) => {
      const va = timeOf(a), vb = timeOf(b);
      if (!va || !vb) return (va ? 0 : 1) - (vb ? 0 : 1);   // đơn chưa có Time luôn nằm cuối
      return timeSort === "asc" ? va - vb : vb - va;
    });
    if (stateSort) return [...list].sort((a, b) => compareState(a, b, stateSort));
    if (amountSort) return [...list].sort((a, b) => amountSort === "asc" ? amountOf(a) - amountOf(b) : amountOf(b) - amountOf(a));
    if (!deadlineSort) return list;
    return [...list].sort((a, b) => {
      const va = deadlineKey(a.deadline, a.createdAt), vb = deadlineKey(b.deadline, b.createdAt);
      if (va === Infinity && vb === Infinity) return 0;
      if (va === Infinity) return 1;
      if (vb === Infinity) return -1;
      return deadlineSort === "asc" ? va - vb : vb - va;
    });
  }, [list, deadlineSort, amountSort, stateSort, timeSort]);

  // Phân trang để không render hàng trăm dòng cùng lúc (chống lag).
  const PER_PAGE = 100;
  const [page, setPage] = useState(1);
  const totalPages = Math.max(1, Math.ceil(displayed.length / PER_PAGE));
  useEffect(() => { setPage(1); }, [filter, teamFilter, q, cf, deadlineSort, amountSort, stateSort, timeSort, month]);
  useEffect(() => { if (page > totalPages) setPage(totalPages); }, [page, totalPages]);
  const paged = useMemo(() => displayed.slice((page - 1) * PER_PAGE, page * PER_PAGE), [displayed, page]);
  const Pager = () => totalPages <= 1 ? null : (
    <div className="row" style={{ gap: 8, alignItems: "center", padding: "8px 0", flexWrap: "wrap" }}>
      <button className="btn sm" disabled={page <= 1} onClick={() => setPage(1)}>« Đầu</button>
      <button className="btn sm" disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>‹ Trước</button>
      <span className="muted" style={{ fontSize: 13 }}>Trang <b>{page}</b>/{totalPages} · {displayed.length} đơn</span>
      <button className="btn sm" disabled={page >= totalPages} onClick={() => setPage((p) => Math.min(totalPages, p + 1))}>Sau ›</button>
      <button className="btn sm" disabled={page >= totalPages} onClick={() => setPage(totalPages)}>Cuối »</button>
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
    // Chỉ đo lại khi cấu trúc/độ rộng cột đổi — KHÔNG đo mỗi lần poll dữ liệu (giảm reflow/lag).
  }, [pinned, freezeCols, page, month, resizeOn, colW]);

  // CSS ghim: thead cả 2 hàng + CHỈ dòng đầu mỗi đơn (tr.ordrow) — các cột đơn dùng rowSpan
  // nên dòng thẻ phụ (idx>0) không có ô cột-đơn, không ghim để tránh dính nhầm ô thẻ.
  const colStyle = useMemo(() => {
    if (!pinned || freezeCols <= 0 || !colLefts.length) return "";
    const n = Math.min(freezeCols, colLefts.length);
    let css = "";
    for (let i = 0; i < n; i++) {
      const k = i + 1, L = colLefts[i];
      css += `#ttbl>thead>tr>*:nth-child(${k}){position:sticky;left:${L}px;z-index:5;}`;
      css += `#ttbl>tbody>tr.ordrow>*:nth-child(${k}){position:sticky;left:${L}px;background:var(--rowbg,#fff);z-index:3;}`;
      css += `#ttbl>thead>tr:first-child>th:nth-child(${k}){z-index:7;}`;
      css += `#ttbl>thead>tr:nth-child(2)>td:nth-child(${k}){z-index:6;}`;
    }
    css += `#ttbl>thead>tr>*:nth-child(${n}),#ttbl>tbody>tr.ordrow>*:nth-child(${n}){box-shadow:2px 0 4px rgba(0,0,0,.06);}`;
    return css;
  }, [pinned, freezeCols, colLefts]);

  // Kéo giãn cột: chèn tay cầm vào mép phải mỗi ô tiêu đề (chỉ khi bật). Không sửa JSX từng th.
  useLayoutEffect(() => {
    if (!resizeOn) return;
    const row = tableRef.current?.querySelector("thead tr");
    if (!row) return;
    const ths = [...row.children], cleanups = [];
    ths.forEach((th, i) => {
      if (i >= SHEET_COLS.length) return;
      th.style.position = pinned ? "" : "relative";   // ghim → th là sticky (tự neo); không ghim → relative
      let handle = th.querySelector(":scope > .colgrip");
      if (!handle) { handle = document.createElement("div"); handle.className = "colgrip"; th.appendChild(handle); }
      const key = SHEET_COLS[i].key;
      const onDown = (e) => {
        e.preventDefault(); e.stopPropagation();
        const startX = e.clientX, startW = (colWRef.current[key] ?? SHEET_COLS[i].w);
        const onMove = (ev) => setW(key, startW + (ev.clientX - startX));
        const onUp = () => { document.removeEventListener("mousemove", onMove); document.removeEventListener("mouseup", onUp); document.body.style.cursor = ""; };
        document.addEventListener("mousemove", onMove); document.addEventListener("mouseup", onUp); document.body.style.cursor = "col-resize";
      };
      handle.addEventListener("mousedown", onDown);
      cleanups.push(() => { handle.removeEventListener("mousedown", onDown); handle.remove(); th.style.position = ""; });
    });
    return () => cleanups.forEach((f) => f());
    // orders trong deps: chèn lại tay cầm nếu React vẽ lại tiêu đề khi dữ liệu đổi.
  }, [resizeOn, page, month, pinned, orders]);

  // local state helpers
  const replaceOrder = (order) => setOrders((p) => p.map((o) => (o.id === order.id ? { ...o, ...order } : o)));  // giữ addrCount/multiCount
  const setPur = (oid, pur) => setOrders((p) => p.map((o) => o.id === oid ? { ...o, purchases: o.purchases.map((x) => x.id === pur.id ? pur : x) } : o));
  const addPur = (oid, pur) => setOrders((p) => p.map((o) => o.id === oid ? { ...o, purchases: [...o.purchases, pur] } : o));
  const delPur = (oid, pid) => setOrders((p) => p.map((o) => o.id === oid ? { ...o, purchases: o.purchases.filter((x) => x.id !== pid) } : o));

  async function undoLast() {
    try {
      const r = await api.post("/api/undo", {});
      if (!r.ok) { alert(r.message || "Không có gì để hoàn tác."); return; }
      loadOrders(month);
    } catch (e) { setErr(e.message); }
  }
  async function claim(o) { try { replaceOrder((await api.post(`/api/orders/${o.id}/claim`, {})).order); } catch (e) { setErr(e.message); } }
  async function assign(o, userId) { try { replaceOrder((await api.post(`/api/orders/${o.id}/claim`, { userId })).order); } catch (e) { setErr(e.message); } }
  async function unclaim(o) { try { replaceOrder((await api.post(`/api/orders/${o.id}/unclaim`, {})).order); } catch (e) { setErr(e.message); } }
  // Xin đơn của thành viên khác — chủ đơn/quản lý duyệt thì đổi chủ.
  async function requestClaim(o) {
    try {
      const r = await api.post(`/api/orders/${o.id}/claim-request`, {});
      if (r && r.autoApproved) alert(`✅ Đơn ${o.id} đã tự chuyển cho bạn — chủ đơn không hoạt động quá 1 giờ và đơn chưa có trạng thái.`);
      loadOrders(month);
    } catch (e) { setErr(e.message); } }
  async function approveClaim(reqId) { try { replaceOrder((await api.post(`/api/claim-requests/${reqId}/approve`, {})).order); loadOrders(month); } catch (e) { setErr(e.message); } }
  async function rejectClaim(reqId) { try { await api.post(`/api/claim-requests/${reqId}/reject`, {}); loadOrders(month); } catch (e) { setErr(e.message); } }
  async function saveNote(o, field, value) {
    if (value === (o[field] || "")) return;
    try { replaceOrder((await api.put(`/api/orders/${o.id}/notes`, { [field]: value })).order); } catch (e) { setErr(e.message); }
  }
  async function addPurchase(o) { try { addPur(o.id, (await api.post(`/api/orders/${o.id}/purchases`, {})).purchase); } catch (e) { setErr(e.message); } }
  async function savePurchase(p, field, value) {
    try {
      if (field === "card") {
        const raw = String(value || "").trim();
        // Ô đang KHÓA (không key) để trống → đừng xóa thẻ cũ (ô trống chỉ là chỗ dán MÃ mới).
        if (raw === "" && p.card && isLockedText(cardText(p.card))) return;
        const v = await prepareCardForSave(raw);            // MÃ đã có → giữ nguyên; số thật → mã hóa (cần key)
        if (String(v) === String(p.card ?? "")) return;     // không đổi (so sánh ciphertext)
        setPur(p.orderId, (await api.put(`/api/purchases/${p.id}`, { card: v })).purchase);
      } else {
        if (String(value) === String(p[field] ?? "")) return;
        const { purchase } = await api.put(`/api/purchases/${p.id}`, { [field]: value });
        setPur(p.orderId, purchase);
        if (field === "site" && purchase.site) setSites((prev) => prev.includes(purchase.site) ? prev : [...prev, purchase.site].sort());
      }
    } catch (e) {
      if (e.code === "NO_LAN_KEY") setErr("Cần khóa LAN (ở văn phòng) để nhập số thẻ thật — hoặc dán MÃ đã cấp.");
      else setErr(e.message);
    }
  }
  async function removePurchase(p) {
    if (!confirm("Xóa thẻ/hàng này?")) return;
    try { await api.del(`/api/purchases/${p.id}`); delPur(p.orderId, p.id); } catch (e) { setErr(e.message); }
  }

  // Ảnh deli: dán ảnh (Ctrl+V) hoặc chọn file → upload; Lister lấy để gửi khách.
  async function uploadDeli(p, file) {
    if (!file) return;
    try {
      const dataUrl = await fileToResizedDataUrl(file);
      setPur(p.orderId, (await api.post(`/api/purchases/${p.id}/deli-image`, { dataUrl })).purchase);
    } catch (e) { setErr(e.message); }
  }
  async function removeDeli(p) {
    try { setPur(p.orderId, (await api.del(`/api/purchases/${p.id}/deli-image`)).purchase); } catch (e) { setErr(e.message); }
  }
  const deliImageCell = (p, canEdit) => {
    if (p.deliImage) return (
      <div style={{ marginTop: 3 }}>
        <img src={p.deliImage} alt="deli" style={{ width: 46, height: 46, objectFit: "cover", borderRadius: 6, border: "1px solid var(--border)", cursor: "zoom-in", verticalAlign: "middle" }}
          {...previewProps(p.deliImage)}
          onClick={() => window.open(p.deliImage, "_blank")} title="Bấm mở ảnh · rê chuột để phóng to" />
        <a className="btn sm" href={p.deliImage} download style={{ marginLeft: 4, padding: "1px 6px", fontSize: 11 }} title="Tải ảnh về">⬇</a>
        {canEdit && <button className="btn sm" onClick={() => removeDeli(p)} style={{ marginLeft: 3, padding: "1px 6px", fontSize: 11 }} title="Xóa ảnh">✕</button>}
      </div>
    );
    if (!canEdit) return null;
    return (
      <div style={{ marginTop: 3 }}>
        <span tabIndex={0} onPaste={(e) => { const f = imageFromPaste(e); if (f) { e.preventDefault(); uploadDeli(p, f); } }}
          title="Bấm vào ô rồi Ctrl+V để dán ảnh deli, hoặc 📁 chọn file"
          style={{ border: "1px dashed var(--border)", borderRadius: 6, padding: "2px 6px", fontSize: 11, color: "var(--muted)", cursor: "text", display: "inline-flex", gap: 4, alignItems: "center" }}>
          📋 Dán ảnh deli
          <label className="btn sm" style={{ padding: "0 5px", fontSize: 11, cursor: "pointer" }}>📁
            <input type="file" accept="image/*" style={{ display: "none" }} onChange={(e) => { uploadDeli(p, e.target.files[0]); e.target.value = ""; }} />
          </label>
        </span>
      </div>
    );
  };

  // per-card editable cell (wired to the formula bar)
  const pin = (p, field, { type = "text", w = 100, label, disabled = false, required = false } = {}) => {
    const needFill = required && !disabled && !(Number(p[field]) > 0);   // empty & required
    return (
      <input className="input" type={type} defaultValue={p[field]} disabled={disabled}
        title={needFill ? "Bắt buộc nhập số tiền khi đơn dùng từ 2 thẻ trở lên" : disabled ? "Nhập thẻ đã cấp vào ô Thẻ trước" : ""}
        style={{ padding: "4px 6px", width: w, opacity: disabled ? 0.6 : 1,
          background: disabled ? "#f1f3f5" : needFill ? "var(--red-bg)" : undefined,
          borderColor: needFill ? "var(--red)" : undefined }}
        {...(disabled ? {} : cellProps(label || field, (v) => savePurchase(p, field, type === "number" ? (Number(v) || 0) : v)))} />
    );
  };
  // Nút Σ ở tiêu đề cột số: bấm → cộng tổng cột đó theo các dòng đang hiển thị (đã lọc).
  const round2 = (n) => Math.round((n || 0) * 100) / 100;
  const SumBtn = ({ label, text }) => (
    <button className="btn" style={{ padding: "0 5px", fontSize: 11, marginLeft: 3, verticalAlign: "middle" }}
      title={`Cộng tổng cột ${label} (các dòng đang lọc)`}
      onClick={(e) => { e.stopPropagation(); setSumRes({ label, text: text() }); }}>Σ</button>
  );
  // Ô read-only cố định bề rộng, cắt gọn (…) để không đẩy cột; bấm để xem đầy đủ ở thanh trên.
  const roCell = (label, value, w) => {
    const v = value != null && value !== "" ? String(value) : "";
    return v
      ? <div title={v} onClick={() => viewCell(label, v)}
          style={{ width: resizeOn ? "100%" : w, maxWidth: resizeOn ? "100%" : w, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 12, cursor: "pointer" }}>{v}</div>
      : <span className="muted">—</span>;
  };

  const fmtTime = (ts) => {
    if (!ts) return "";
    const d = new Date(ts), p = (n) => String(n).padStart(2, "0");
    return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  };

  const FILTERS = [["all", "Tất cả"], ["unclaimed", "Chưa nhận"], ["mine", "Của tôi"]];

  return (
    <div>
      <div className="row" style={{ marginBottom: 14 }}>
        <h2 style={{ margin: 0 }}>Sheet Con {!isAdmin && <span className="muted" style={{ fontSize: 14 }}>· {(currentUser.teamIds || []).map(teamName).join(", ")}</span>}</h2>
        <Badge color="blue">{list.length} đơn</Badge>
        <Badge color="green" title="Tổng profit theo bộ lọc hiện tại (mọi trang)">💰 Tổng profit: ${round2(list.reduce((s, o) => s + (Number(o.profit) || 0), 0)).toLocaleString("en-US")}</Badge>
        <div className="spacer" />
        <select className="input" style={{ maxWidth: 150 }} value={month} onChange={(e) => setMonth(e.target.value)} title="Xem tháng">
          {months.map((m) => <option key={m} value={m}>📅 {m}{m === activeMonth ? " • hiện tại" : ""}</option>)}
          <option value="all">Tất cả tháng</option>
        </select>
        <input className="input" style={{ maxWidth: 190 }} placeholder="🔍 Tìm…" value={q} onChange={(e) => setQ(e.target.value)} />
        {activeFilters > 0 && <Button sm onClick={clearFilters}>✕ Xóa lọc ({activeFilters})</Button>}
        {isManager && myTeamOptions.length > 1 && (
          <select className="input" style={{ maxWidth: 150 }} value={teamFilter} onChange={(e) => setTeamFilter(e.target.value)}>
            <option value="">🗂 Tất cả team</option>
            {myTeamOptions.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
        )}
        {FILTERS.map(([k, label]) => (
          <Button key={k} sm variant={filter === k ? "primary" : ""} onClick={() => setFilter(k)}>{label}</Button>
        ))}
        <Button sm onClick={undoLast} title="Hoàn tác thao tác sửa ô gần nhất của bạn">↩️ Hoàn tác</Button>
        <Button sm onClick={() => setPinned((p) => !p)} variant={pinned ? "primary" : ""} title="Ghim tiêu đề + cột đầu khi cuộn">📌 Ghim</Button>
        <Button sm onClick={() => setResizeOn((v) => !v)} variant={resizeOn ? "primary" : ""} title="Bật để kéo mép cột giãn rộng/thu hẹp">↔ Giãn cột</Button>
        {resizeOn && <Button sm onClick={resetColW} title="Về độ rộng mặc định">⟲ Reset cột</Button>}
        {pinned && (
          <span className="row" style={{ gap: 4 }}>
            <span className="muted" style={{ fontSize: 12 }}>cột:</span>
            <input className="input" type="number" min="0" max="14" style={{ width: 56, padding: "4px 6px" }}
              value={freezeCols} title="Số cột ghim từ trái"
              onChange={(e) => setFreezeCols(Math.max(0, Math.min(14, Number(e.target.value) || 0)))} />
          </span>
        )}
      </div>
      {(rules || isAdmin) && (
        <div className="card" style={{ padding: "10px 14px", marginBottom: 12, borderLeft: "4px solid var(--amber, #f59e0b)" }}>
          <div className="row" style={{ gap: 8 }}>
            <b style={{ cursor: "pointer" }} onClick={toggleRule}>📜 Rule {ruleOpen ? "▾" : "▸"}</b>
            {!ruleOpen && rules && <span className="muted" style={{ fontSize: 12, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 600 }}>{rules.split(/\r?\n/)[0]}</span>}
            <div className="spacer" />
            {isAdmin && ruleDraft === null && <Button sm onClick={() => { setRuleDraft(rules); setRuleOpen(true); }}>✏️ Sửa rule</Button>}
          </div>
          {ruleOpen && (ruleDraft !== null ? (
            <div style={{ marginTop: 8 }}>
              <textarea className="input" rows={8} style={{ width: "100%", fontFamily: "inherit", resize: "vertical" }}
                value={ruleDraft} onChange={(e) => setRuleDraft(e.target.value)} placeholder="Nhập rule cho mọi thành viên — mỗi dòng một ý…" autoFocus />
              <div className="row" style={{ gap: 6, marginTop: 6 }}>
                <Button sm variant="primary" onClick={saveRules}>💾 Lưu rule</Button>
                <Button sm onClick={() => setRuleDraft(null)}>Hủy</Button>
                <span className="muted" style={{ fontSize: 12 }}>Mọi thành viên sẽ thấy ở đầu Sheet Con.</span>
              </div>
            </div>
          ) : (
            <div style={{ marginTop: 6, whiteSpace: "pre-wrap", lineHeight: 1.5 }}>
              {rules || <span className="muted">Chưa có rule — bấm "Sửa rule" để nhập.</span>}
            </div>
          ))}
        </div>
      )}
      {err && <div style={{ color: "var(--red)", marginBottom: 10 }}>{err}</div>}

      {sumRes && (
        <div className="card" style={{ padding: "8px 12px", marginBottom: 10, display: "flex", alignItems: "center", gap: 10, background: "var(--green-bg)", borderColor: "#16a34a" }}>
          <span>Σ <b>{sumRes.label}</b> ({displayed.length} dòng): <b style={{ fontSize: 16 }}>{sumRes.text}</b></span>
          <div className="spacer" />
          <Button sm onClick={() => setSumRes(null)}>✕</Button>
        </div>
      )}

      <Bar />

      {colStyle && <style>{colStyle}</style>}
      <datalist id="teamsites">{sites.map((s) => <option key={s} value={s} />)}</datalist>
      {resizeOn && <style>{`#ttbl td input:not([type=checkbox]),#ttbl td select,#ttbl td textarea{width:100%!important;box-sizing:border-box;min-width:0;}#ttbl tbody td{overflow:hidden;}${pinned ? "" : "#ttbl thead tr:first-child th{position:relative;}"}.colgrip{position:absolute;top:0;right:-3px;width:7px;height:100%;cursor:col-resize;z-index:9;}.colgrip:hover{background:var(--primary);opacity:.45;}`}</style>}
      <Pager />
      <div ref={fitRef} className={"card" + (pinned ? " pinwrap" : "")} style={{ padding: 0, overflowX: "auto" }}>
        <table id="ttbl" ref={tableRef} className="tbl"
          style={resizeOn ? { tableLayout: "fixed", width: SHEET_COLS.reduce((s, c) => s + (colW[c.key] ?? c.w), 0), whiteSpace: "nowrap" } : { minWidth: 2130, whiteSpace: "nowrap" }}>
          {resizeOn && <colgroup>{SHEET_COLS.map((c) => <col key={c.key} style={{ width: (colW[c.key] ?? c.w) + "px" }} />)}</colgroup>}
          <thead><tr>
            <th title="Trạng thái tổng (từ Sheet Tổng)">Trạng thái tổng</th><th>Store</th><th>ID Order</th>
            <th onClick={() => { setDeadlineSort(""); setAmountSort(""); setTimeSort(""); setStateSort((s) => s === "asc" ? "desc" : s === "desc" ? "" : "asc"); }}
              style={{ cursor: "pointer", whiteSpace: "nowrap", color: stateSort ? "var(--primary)" : undefined }}
              title="Sắp xếp theo bang (A ↔ Z)">
              Địa chỉ {stateSort === "asc" ? "↑" : stateSort === "desc" ? "↓" : "⇅"}
            </th>
            <th>Ảnh</th><th>Sản phẩm</th><th>Link</th><th>Size</th><th>Màu</th>
            <th>SL <SumBtn label="SL" text={() => round2(displayed.reduce((s, o) => s + (Number(o.qty) || 0), 0))} /></th>
            <th>Profit <SumBtn label="Profit" text={() => "$" + round2(displayed.reduce((s, o) => s + (Number(o.profit) || 0), 0))} /></th>
            <th onClick={() => { setAmountSort(""); setStateSort(""); setTimeSort(""); setDeadlineSort((s) => s === "asc" ? "desc" : s === "desc" ? "" : "asc"); }}
              style={{ cursor: "pointer", whiteSpace: "nowrap", color: deadlineSort ? "var(--primary)" : undefined }}
              title="Sắp xếp theo thời hạn (gần ↔ xa)">
              Thời hạn {deadlineSort === "asc" ? "↑" : deadlineSort === "desc" ? "↓" : "⇅"}
            </th>
            <th>Note tổng</th><th title="Nhân viên xử lý ghi chú để Lister theo dõi">Note gửi Lister</th><th>Nhận đơn</th>
            <th>Thẻ</th>
            <th title="Site đã xử lý — dán link, tự lấy tên (bắt buộc)">Site *</th>
            <th style={{ whiteSpace: "nowrap" }}>
              <span onClick={() => { setDeadlineSort(""); setStateSort(""); setTimeSort(""); setAmountSort((s) => s === "asc" ? "desc" : s === "desc" ? "" : "asc"); }}
                style={{ cursor: "pointer", color: amountSort ? "var(--primary)" : undefined }} title="Sắp xếp theo số tiền">
                Số tiền {amountSort === "asc" ? "↑" : amountSort === "desc" ? "↓" : "⇅"}
              </span> <SumBtn label="Số tiền" text={() => round2(displayed.flatMap((o) => o.purchases || []).reduce((s, p) => s + (Number(p.amount) || 0), 0))} />
            </th>
            <th>Name</th><th>Tracking</th><th>Order#</th><th>Email</th><th>Phone</th><th>Zip</th><th>TT xử lý</th>
            <th onClick={() => { setDeadlineSort(""); setAmountSort(""); setStateSort(""); setTimeSort((s) => s === "desc" ? "asc" : s === "asc" ? "" : "desc"); }}
              style={{ cursor: "pointer", whiteSpace: "nowrap", color: timeSort ? "var(--primary)" : undefined }}
              title="Sắp xếp theo thời gian (mới nhất ↔ cũ nhất)">
              Time {timeSort === "asc" ? "↑" : timeSort === "desc" ? "↓" : "⇅"}
            </th>
            <th></th>
            <th>Note 1</th><th>Note 2</th><th>Note 3</th><th>Note 4</th>
          </tr>
          <tr style={{ background: "#fbfcfd" }}>
            <td>{fMulti("masterStatus", [{ v: "__empty", l: "(trống)" }, ...masterStatuses.map((s) => ({ v: s, l: s }))])}</td>
            <td>{fMulti("store", storeOptions.map((s) => ({ v: s, l: s })), true)}</td>
            <td>{fText("id", 100)}</td>
            <td>{fText("address", 110)}</td>
            <td></td>
            <td>{fText("product", 110)}</td>
            <td></td>
            <td>{fText("size", 55)}</td>
            <td>{fText("color", 55)}</td>
            <td>{fText("qty", 40)}</td>
            <td>{fText("profit", 55)}</td>
            <td>{fText("deadline", 55)}</td>
            <td>{fText("masterNote", 90)}</td>
            <td>{fText("staffNote", 90)}</td>
            <td>{fText("claimedName", 75)}</td>
            <td>{fText("card", 90)}</td>
            <td>{fText("site", 70)}</td>
            <td>{fText("amount", 50)}</td>
            <td>{fText("name", 90)}</td>
            <td>{fText("tracking", 100)}</td>
            <td>{fText("orderNumber", 90)}</td>
            <td>{fText("email", 100)}</td>
            <td>{fText("phone", 80)}</td>
            <td>{fText("zip", 55)}</td>
            <td>{fMulti("procStatus", [{ v: "__empty", l: "(trống)" }, ...procStatuses.map((s) => ({ v: s, l: s }))])}</td>
            <td></td>
            <td>{activeFilters > 0 && <button className="btn sm" onClick={clearFilters} title="Xóa lọc">✕</button>}</td>
            <td>{fText("note1", 80)}</td>
            <td>{fText("note2", 80)}</td>
            <td>{fText("note3", 80)}</td>
            <td>{fText("note4", 80)}</td>
          </tr></thead>
          <tbody>
            {paged.flatMap((o) => {
              const purs = o.purchases.length ? o.purchases : [null];
              const span = purs.length;
              return purs.map((p, idx) => {
                const canEdit = isAdmin || o.claimedBy === currentUser.id;       // owner of the order
                const locked = p && !p.hidden && !(p.card && p.cardValid);        // need valid card first
                const iOwn = o.claimedBy === currentUser.id;
                const claimReqs = o.claimRequests || [];
                const myReq = claimReqs.find((r) => r.requesterId === currentUser.id);
                const rc = rowBg(o.masterStatus, p?.processStatus, colors);
                return (
                <tr key={o.id + "_" + (p ? p.id : "none")} data-oid={o.id} className={idx === 0 ? "ordrow" : undefined}
                  style={{ background: rc, "--rowbg": rc || "#fff", boxShadow: o.urgent ? "inset 4px 0 0 0 var(--red)" : undefined }}>
                  {idx === 0 && <>
                    <td rowSpan={span}>
                      {o.masterStatus ? <Badge>{o.masterStatus}</Badge> : <span className="muted">—</span>}
                      {o.urgent && (
                        <div style={{ marginTop: 4 }}>
                          <span className="badge red" style={{ fontWeight: 800 }}>🚨 GẤP</span>
                          {o.urgentNote && <div style={{ color: "var(--red)", fontSize: 12, fontWeight: 600, whiteSpace: "normal", marginTop: 2 }}>{o.urgentNote}</div>}
                        </div>
                      )}
                    </td>
                    <td rowSpan={span} style={{ fontWeight: 600 }}>{o.store}</td>
                    <td rowSpan={span} style={{ background: o.multiCount > 1 ? "#eef2ff" : undefined }}>
                      <div>{o.orderNo}</div>
                      {o.multiCount > 1 && (
                        <button className="badge" style={{ marginTop: 3, cursor: "pointer", border: "none", background: "#6366f1", color: "#fff", fontSize: 10 }}
                          title="Đơn nhiều sản phẩm — bấm để gom tất cả sản phẩm cùng đơn này" onClick={() => setF("id", o.orderNo)}>
                          📦 {o.multiCount} SP
                        </button>
                      )}
                    </td>
                    <td rowSpan={span} style={{ minWidth: 170, maxWidth: 240, whiteSpace: "normal", fontSize: 13, fontWeight: 600, color: "var(--text)",
                      background: o.blacklist ? "#fde2e2" : (o.addrCount || 0) > 1 ? "#fff3cd" : undefined, outline: o.blacklist ? "2px solid var(--red)" : (o.addrCount || 0) > 1 ? "1px solid #e0a800" : undefined }}>
                      {String(o.address || "").split("\n").filter(Boolean).map((l, i) =>
                        <div key={i} style={{ fontWeight: i === 0 ? 800 : 600, color: "var(--text)" }}>{l}</div>)}
                      {(o.addrCount || 0) > 1 && (
                        <div style={{ marginTop: 4 }}>
                          <span className="badge amber" style={{ fontSize: 10 }} title="Tính trên mọi tháng, kể cả đơn cũ">⚠ {o.addrCount} đơn chung địa chỉ (mọi tháng)</span>
                        </div>
                      )}
                      {o.blacklist && (
                        <div style={{ marginTop: 4 }}>
                          <span className="badge" style={{ fontSize: 11, background: "var(--red)", color: "#fff", fontWeight: 800, whiteSpace: "normal" }}
                            title="Địa chỉ này đã bị Admin/Lister đưa vào danh sách đen">⛔ DANH SÁCH ĐEN{o.blacklist.reason ? `: ${o.blacklist.reason}` : ""}</span>
                        </div>
                      )}
                    </td>
                    <td rowSpan={span}>{o.image
                      ? <a href={o.image} target="_blank" rel="noreferrer" title="Rê chuột để phóng lớn · bấm xem gốc">
                          <img src={o.image} alt="" style={{ width: 60, height: 60, objectFit: "contain", background: "#fff", borderRadius: 6, border: "1px solid var(--border)", cursor: "zoom-in" }}
                            {...previewProps(o.image)} />
                        </a>
                      : <span className="muted">—</span>}</td>
                    <td rowSpan={span} style={{ maxWidth: 220, whiteSpace: "normal" }}>{o.product}</td>
                    <td rowSpan={span}>{o.link ? <a href={o.link} target="_blank" rel="noreferrer">🔗</a> : <span className="muted">—</span>}</td>
                    <td rowSpan={span}>{roCell("Size", o.size, 110)}</td>
                    <td rowSpan={span}>{roCell("Màu", o.color, 90)}</td>
                    <td rowSpan={span}>{Number(o.qty) >= 2
                      ? <span title="Đơn nhiều sản phẩm — chú ý!" style={{ background: "#fff3cd", color: "var(--red)", fontWeight: 800, fontSize: 15, padding: "2px 9px", borderRadius: 20, border: "1.5px solid var(--red)", whiteSpace: "nowrap" }}>⚠ ×{o.qty}</span>
                      : o.qty}</td>
                    <td rowSpan={span}>{o.profit ? `$${o.profit}` : ""}</td>
                    <td rowSpan={span}>{o.deadline || <span className="muted">—</span>}{deadlineYearHint(o.deadline, o.createdAt) && <div className="muted" style={{ fontSize: 11 }}>năm {deadlineYearHint(o.deadline, o.createdAt)}</div>}</td>
                    <td rowSpan={span} style={{ maxWidth: 160, whiteSpace: "normal", fontSize: 12 }}>{o.masterNote || <span className="muted">—</span>}</td>
                    <td rowSpan={span}>
                      <input className="input" style={{ padding: "4px 6px", width: 140 }} defaultValue={o.staffNote} placeholder="note gửi Lister…"
                        title="Ghi chú của bạn cho Lister theo dõi" {...cellProps("Note gửi Lister", (v) => saveNote(o, "staffNote", v))} />
                    </td>
                    <td rowSpan={span}>
                      {o.claimedBy
                        ? <div>
                            <div><Badge color="green">{o.claimedName}</Badge>{isAdmin && <Button sm onClick={() => unclaim(o)} style={{ marginLeft: 6 }} title="Gỡ người nhận">✕</Button>}</div>
                            {/* Thành viên & Leader (không phải chủ đơn) xin nhận đơn */}
                            {!iOwn && !isAdmin && canClaim(o) && (
                              myReq
                                ? <div style={{ marginTop: 4 }}><span className="badge" style={{ fontSize: 11 }}>⏳ Đã xin</span>
                                    <Button sm onClick={() => rejectClaim(myReq.id)} style={{ marginLeft: 4 }} title="Hủy xin">✕</Button></div>
                                : <Button sm onClick={() => requestClaim(o)} style={{ marginTop: 4 }} title="Xin nhận đơn này từ người đang giữ">🙋 Xin đơn</Button>
                            )}
                            {/* Chủ đơn (hoặc Admin) duyệt các yêu cầu xin */}
                            {(iOwn || isAdmin) && claimReqs.length > 0 && (
                              <div style={{ marginTop: 6, borderTop: "1px dashed var(--border)", paddingTop: 4 }}>
                                <div className="muted" style={{ fontSize: 11 }}>Xin nhận đơn:</div>
                                {claimReqs.map((r) => (
                                  <div key={r.id} className="row" style={{ gap: 4, marginTop: 2, flexWrap: "wrap" }}>
                                    <span style={{ fontSize: 12, fontWeight: 600 }}>{r.requesterName}</span>
                                    <Button sm variant="primary" onClick={() => approveClaim(r.id)} title="Duyệt — đổi chủ đơn">Duyệt</Button>
                                    <Button sm variant="danger" onClick={() => rejectClaim(r.id)} title="Từ chối">✕</Button>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        : (canClaim(o) ? <Button sm variant="primary" onClick={() => claim(o)}>Nhận đơn</Button> : <span className="muted">chưa nhận</span>)}
                      {/* Chia đơn: Admin mọi lúc; Leader chỉ với đơn CHƯA có người nhận */}
                      {isManager && (isAdmin || !o.claimedBy) && (
                        <div style={{ marginTop: 6 }}>
                          <select className="input" style={{ padding: "3px 5px", minWidth: 130 }} value=""
                            onChange={(e) => { if (e.target.value) assign(o, e.target.value); }}>
                            <option value="">📤 Phân cho…</option>
                            {assignableFor(o).map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
                          </select>
                        </div>
                      )}
                      <div style={{ marginTop: 6 }}>
                        {canEdit && <Button sm onClick={() => addPurchase(o)}>＋ Thẻ</Button>}
                        <Button sm onClick={() => setHistoryFor(o)} title="Lịch sử chỉnh sửa" style={{ marginLeft: canEdit ? 4 : 0 }}>🕘</Button>
                      </div>
                    </td>
                  </>}

                  {!p ? (
                    <td colSpan={12} className="muted" style={{ fontStyle: "italic" }}>
                      {canEdit ? "Chưa có thẻ — bấm “＋ Thẻ”" : "— chưa có thẻ —"}
                    </td>
                  ) : p.hidden ? (
                    <>
                      <td className="muted" style={{ fontStyle: "italic", fontSize: 12 }} title="Số thẻ của người nhận được ẩn">🔒 ẩn</td>
                      <td className="muted" style={{ fontSize: 12 }}>{p.site || "—"}</td>
                      <td>{roCell("Số tiền", p.amount, 80)}</td>
                      <td>{roCell("Name", p.name, 120)}</td>
                      <td>{roCell("Tracking", p.tracking, 150)}{deliImageCell(p, false)}</td>
                      <td>{roCell("Order#", p.orderNumber, 120)}</td>
                      <td>{roCell("Email", p.email, 150)}</td>
                      <td>{roCell("Phone", p.phone, 110)}</td>
                      <td>{roCell("Zip", p.zip, 80)}</td>
                      <td>{p.processStatus ? <Badge>{p.processStatus}</Badge> : <span className="muted">—</span>}</td>
                      <td style={{ fontSize: 11, whiteSpace: "nowrap" }} className="muted">{fmtTime(p.orderTime)}</td>
                      <td></td>
                    </>
                  ) : <>
                    <td>
                      <input className="input" style={{ padding: "4px 6px", width: 130,
                        borderColor: p.card && !p.cardValid ? "var(--red)" : undefined,
                        background: p.card && !p.cardValid ? "var(--red-bg)" : undefined }}
                        key={"pc" + p.id + "|" + cardText(p.card)} defaultValue={cardCellValue(p)}
                        placeholder={p.card && isLockedText(cardText(p.card)) ? "🔒 Đã có thẻ — dán MÃ để đổi" : "Dán MÃ hoặc nhập thẻ…"}
                        title={p.card && !p.cardValid ? "Thẻ chưa được cấp trong Sheet Mua thẻ" : ""}
                        {...cellProps("Thẻ", (v) => savePurchase(p, "card", v))} />
                      {p.card && !p.cardValid && <div style={{ color: "var(--red)", fontSize: 10 }}>✗ chưa cấp</div>}
                      {locked && !p.card && <div className="muted" style={{ fontSize: 10 }}>Nhập thẻ để mở các ô →</div>}
                    </td>
                    <td>
                      <input className="input" style={{ padding: "4px 6px", width: 100, opacity: locked ? 0.6 : 1,
                        background: locked ? "#f1f3f5" : (!p.site ? "var(--red-bg)" : undefined),
                        borderColor: !locked && !p.site ? "var(--red)" : undefined }}
                        list="teamsites"
                        key={"site" + p.id + "|" + (p.site || "")} defaultValue={p.site} disabled={locked}
                        placeholder={locked ? "" : "⚠ chọn/dán link…"} title={locked ? "Nhập thẻ trước" : "Chọn site đã dùng, hoặc dán link site mới (tự lấy tên)"}
                        {...(locked ? {} : cellProps("Site (chọn hoặc dán link)", (v) => savePurchase(p, "site", v)))} />
                    </td>
                    <td>{pin(p, "amount", { type: "number", w: 80, label: "Số tiền", disabled: locked, required: o.purchases.length >= 2 })}</td>
                    <td>{pin(p, "name", { w: 120, label: "Name", disabled: locked })}</td>
                    <td>{pin(p, "tracking", { w: 150, label: "Tracking number", disabled: locked })}{deliImageCell(p, canEdit)}</td>
                    <td>{pin(p, "orderNumber", { w: 120, label: "Order number", disabled: locked })}</td>
                    <td>{pin(p, "email", { w: 150, label: "Email", disabled: locked })}</td>
                    <td>{pin(p, "phone", { w: 110, label: "Phone", disabled: locked })}</td>
                    <td>{pin(p, "zip", { w: 80, label: "Zip code", disabled: locked })}</td>
                    <td>
                      <select className="input" style={{ padding: "4px 6px", minWidth: 110, opacity: locked ? 0.6 : 1, background: locked ? "#f1f3f5" : undefined }}
                        value={p.processStatus} disabled={locked} title={locked ? "Nhập thẻ đã cấp trước" : ""}
                        onChange={(e) => savePurchase(p, "processStatus", e.target.value)}>
                        <option value="">— trống —</option>
                        {procStatuses.map((s) => <option key={s} value={s}>{s}</option>)}
                      </select>
                    </td>
                    <td style={{ fontSize: 11, whiteSpace: "nowrap" }} className="muted">{fmtTime(p.orderTime)}</td>
                    <td><Button sm variant="danger" onClick={() => removePurchase(p)}>✕</Button></td>
                  </>}

                  {idx === 0 && ["note1", "note2", "note3", "note4"].map((nf) => (
                    <td rowSpan={span} key={nf}>
                      <input className="input" style={{ padding: "4px 6px", width: 110 }} defaultValue={o[nf]}
                        {...cellProps("Note " + nf.slice(-1), (v) => saveNote(o, nf, v))} />
                    </td>
                  ))}
                </tr>
                );
              });
            })}
            {list.length === 0 && (
              <tr><td colSpan={28} style={{ textAlign: "center", padding: 30 }} className="muted">
                Chưa có đơn nào được chia về {isAdmin ? "team" : "team của bạn"}.
              </td></tr>
            )}
          </tbody>
        </table>
      </div>
      <Pager />
      {historyFor && (
        <HistoryModal orderId={historyFor.id} orderLabel={historyFor.orderNo} onClose={() => setHistoryFor(null)} />
      )}
      <PreviewLayer />
    </div>
  );
}

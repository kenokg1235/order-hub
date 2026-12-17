import React, { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api.js";
import { Button, Badge } from "../ui.jsx";
import { useFormulaBar } from "../useFormulaBar.jsx";
import { useCardDecrypt } from "../useLanKey.js";
import { prepareCardForSave, readCardText, isEncrypted, onLanKeyChange, lanKeyReady } from "../cardKeyLan.js";
import { US_STATES, findStateZip, stateFromZip, stateName, stateZipText } from "../../server/us-states.js";

// Bang + zip đọc từ nội dung thẻ (bang theo zip); không đọc chắc được → "".
const stateZipOfCard = async (card) => stateZipText(findStateZip(await readCardText(card)));

// Kho thẻ — thẻ do Admin/người mua nhập sẵn (MÃ HÓA). Copy MÃ giao cho ai thì ghim tên người nhận.
export default function CardStock({ currentUser }) {
  const [stock, setStock] = useState([]);
  const [addText, setAddText] = useState("");
  const [addNote, setAddNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [copiedId, setCopiedId] = useState("");
  const [statusF, setStatusF] = useState("all");       // all | free (chưa giao) | assigned (đã giao)
  const [cf, setCf] = useState({ card: "", recipient: "", note: "", stateZip: "" });
  const setF = (k, v) => setCf((p) => ({ ...p, [k]: v }));
  // Kho: "auto" = dành cho tự cấp theo yêu cầu | "store" = chỉ lưu trữ (cấp tay)
  const lsGet = (k, d) => { try { return localStorage.getItem(k) || d; } catch { return d; } };
  const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
  const [poolF, setPoolFState] = useState(() => lsGet("cs.poolF", "all"));          // all | auto | store
  const setPoolF = (v) => { setPoolFState(v); lsSet("cs.poolF", v); };
  const [addPool, setAddPoolState] = useState(() => lsGet("cs.addPool", "auto"));   // kho mặc định khi thêm thẻ
  const setAddPool = (v) => { setAddPoolState(v); lsSet("cs.addPool", v); };

  const { cellProps, Bar, close } = useFormulaBar();
  useEffect(() => onLanKeyChange(() => { if (!lanKeyReady()) close(); }), []);

  async function load() {
    try { setStock((await api.get("/api/card-stock")).cards || []); }
    catch (e) { setErr(e.message); }
  }
  useEffect(() => { load(); }, []);
  // Tự cập nhật 15s (bỏ qua khi tab ẩn) để thấy người nhận/thẻ mới từ quản lý khác.
  useEffect(() => {
    const t = setInterval(() => { if (!document.hidden) load(); }, 15000);
    return () => clearInterval(t);
  }, []);

  const cardCiphers = useMemo(() => stock.map((s) => s.card).filter(Boolean), [stock]);
  const { text: cardText, rev } = useCardDecrypt(cardCiphers);
  const isLockedText = (t) => t === "🔒" || t === "…";
  const cardCellValue = (s) => { const t = cardText(s.card); return isLockedText(t) ? "" : t; };

  async function copyCard(s) {
    const t = String(s.card || "").trim();
    if (!t) return;
    try { await navigator.clipboard.writeText(t); }
    catch {
      const ta = document.createElement("textarea");
      ta.value = t; ta.style.position = "fixed"; ta.style.opacity = "0";
      document.body.appendChild(ta); ta.focus(); ta.select();
      try { document.execCommand("copy"); } catch {} ta.remove();
    }
    setCopiedId(s.id); setTimeout(() => setCopiedId(""), 1500);
  }

  // Số thẻ (13–19 chữ số, cho phép cách/gạch) trong 1 dòng thẻ — để so TRÙNG dù phần còn lại của dòng khác.
  const cardNum = (t) => { const s = String(t || ""); const m = s.match(/(?<!\d)\d{13,19}(?!\d)/) || s.match(/(?<!\d)(?:\d{4}([ -])\d{4}\1\d{4}\1\d{1,7}|\d{4}([ -])\d{6}\2\d{5})(?!\d)/); return m ? m[0].replace(/\D/g, "") : ""; };
  // Số thẻ đang có trong kho (giải mã trong trình duyệt; không có khóa thì bỏ qua — máy chủ vẫn chặn mã trùng y hệt).
  async function stockNums(exceptId = "") {
    const m = new Map();
    for (const s of stock) {
      if (!s.card || s.id === exceptId) continue;
      const n = cardNum(await readCardText(s.card));
      if (n && !m.has(n)) m.set(n, s);
    }
    return m;
  }
  const tail4 = (n) => "…" + n.slice(-4);

  async function doAdd() {
    const all = addText.split("\n").map((x) => x.trim()).filter(Boolean);
    if (!all.length) { setErr("Nhập ít nhất 1 thẻ"); return; }
    setBusy(true); setErr("");
    try {
      // Bỏ thẻ TRÙNG: đã có trong kho hoặc lặp lại trong danh sách đang dán.
      const have = await stockNums(), seen = new Set(), dups = [], lines = [];
      for (let i = 0; i < all.length; i++) {
        const n = cardNum(await readCardText(all[i]));
        if (n && (have.has(n) || seen.has(n))) { dups.push(`dòng ${i + 1} (${tail4(n)}${have.has(n) ? "" : " lặp lại"})`); continue; }
        if (n) seen.add(n);
        lines.push(all[i]);
      }
      const dupMsg = dups.length ? ` ⛔ Bỏ qua ${dups.length} thẻ TRÙNG đã có trong kho: ${dups.join(", ")}.` : "";
      if (!lines.length) { setErr("⛔ Không thêm — tất cả thẻ đều TRÙNG với thẻ đã có trong kho:" + dupMsg.replace(/^.*?:/, "")); return; }
      const rows = [];
      for (const line of lines) rows.push({ card: await prepareCardForSave(line), stateZip: await stateZipOfCard(line), note: addNote.trim(), pool: addPool });
      const noSz = rows.filter((x) => !x.stateZip).length;
      const r = await api.post("/api/card-stock", { rows });
      setAddText(""); setAddNote("");
      const srvDup = r.duplicates ? ` ⛔ Bỏ qua thêm ${r.duplicates} thẻ trùng.` : "";
      setErr(`✓ Đã thêm ${r.added} thẻ vào kho.${dupMsg}${srvDup}${noSz ? ` ${noSz} thẻ không đọc được bang + zip — điền tay trong bảng.` : ""}${r.autoAssigned ? ` Tự cấp ${r.autoAssigned} thẻ cho yêu cầu đang chờ cùng bang.` : ""}`); setTimeout(() => setErr(""), noSz || dupMsg || srvDup ? 15000 : 4000);
      load();
    } catch (e) {
      if (e.code === "NO_LAN_KEY") setErr("Cần khóa thẻ (ở văn phòng hoặc đã nhập khóa) để nhập số thật — hoặc dán MÃ đã mã hóa.");
      else setErr(e.message);
    } finally { setBusy(false); }
  }

  // Thêm từng thẻ: Số thẻ + Bang/Zip + Ghi chú → Enter thêm ngay, xóa ô thẻ để nhập thẻ kế (giữ Ghi chú).
  const [addMode, setAddMode] = useState(() => { try { return localStorage.getItem("cs.addMode") || "one"; } catch { return "one"; } });
  const setMode = (m) => { setAddMode(m); try { localStorage.setItem("cs.addMode", m); } catch {} };
  const [one, setOneState] = useState({ card: "", stateZip: "", note: "" });
  const setOne = (k, v) => setOneState((p) => ({ ...p, [k]: v }));
  const oneCardRef = useRef(null);
  // Dán thẻ → tự điền ô Bang + Zip; người dùng đã tự gõ ô này thì không ghi đè.
  const oneAuto = useRef("");
  const [oneInfo, setOneInfo] = useState(null);   // { state, zip, wrote } đọc từ thẻ đang nhập
  async function onOneCard(v) {
    setOne("card", v);
    const f = findStateZip(await readCardText(v)), sz = stateZipText(f), prev = oneAuto.current;
    oneAuto.current = sz; setOneInfo(v.trim() ? f : null);
    setOneState((p) => p.card === v && (!p.stateZip.trim() || p.stateZip === prev) ? { ...p, stateZip: sz } : p);
  }
  // Thêm nhiều thẻ: đếm trước số dòng đọc được bang + zip.
  const bulkInfo = useMemo(() => {
    const info = { total: 0, ok: 0, codes: 0, fixed: 0, miss: [] };
    addText.split("\n").map((x) => x.trim()).filter(Boolean).forEach((line, i) => {
      info.total++;
      if (isEncrypted(line)) { info.codes++; return; }
      const f = findStateZip(line);
      if (!f.zip) info.miss.push(i + 1); else { info.ok++; if (f.wrote) info.fixed++; }
    });
    return info;
  }, [addText]);
  const onOneKey = (e) => { if (e.key === "Enter") { e.preventDefault(); addOne(); } };
  async function addOne() {
    if (busy) return;
    const raw = one.card.trim();
    if (!raw) { setErr("Nhập số thẻ"); oneCardRef.current?.focus(); return; }
    setBusy(true); setErr("");
    try {
      const n = cardNum(await readCardText(raw));
      if (n && (await stockNums()).has(n)) { setErr(`⛔ Thẻ ${tail4(n)} đã có trong kho — không thêm.`); return; }
      const r = await api.post("/api/card-stock", { rows: [{ card: await prepareCardForSave(raw), stateZip: one.stateZip.trim() || await stateZipOfCard(raw), note: one.note.trim(), pool: addPool }] });
      setOneState((p) => ({ ...p, card: "", stateZip: "" })); oneAuto.current = ""; setOneInfo(null);
      setErr(r.autoAssigned ? "✓ Đã thêm 1 thẻ — và tự cấp ngay cho yêu cầu đang chờ cùng bang." : "✓ Đã thêm 1 thẻ vào kho."); setTimeout(() => setErr(""), 3000);
      load();
    } catch (e) {
      if (e.code === "NO_LAN_KEY") setErr("Cần khóa thẻ (ở văn phòng hoặc đã nhập khóa) để nhập số thật — hoặc dán MÃ đã mã hóa.");
      else setErr(e.message);
    } finally { setBusy(false); setTimeout(() => oneCardRef.current?.focus(), 0); }
  }

  async function saveStock(id, body) {
    try { const { card } = await api.put(`/api/card-stock/${id}`, body); setStock((p) => p.map((s) => s.id === id ? card : s)); }
    catch (e) {
      if (e.code === "NO_LAN_KEY") setErr("Cần khóa để đổi số thẻ — hoặc dán MÃ đã mã hóa.");
      else setErr(e.message);
    }
  }
  async function saveCard(s, v) {
    const raw = String(v || "").trim();
    if (raw === "" && s.card && isLockedText(cardText(s.card))) return;   // ô khóa để trống → giữ thẻ cũ
    if (raw === cardText(s.card)) return;
    try {
      const n = cardNum(await readCardText(raw));
      if (n && (await stockNums(s.id)).has(n)) { setErr(`⛔ Thẻ ${tail4(n)} đã có trong kho — không đổi.`); load(); return; }
      const sz = s.stateZip ? "" : await stateZipOfCard(raw);   // ô Bang + Zip còn trống → điền luôn theo thẻ mới
      saveStock(s.id, { card: await prepareCardForSave(raw), ...(sz ? { stateZip: sz } : {}) });
    }
    catch (e) { if (e.code === "NO_LAN_KEY") setErr("Cần khóa để nhập số thật — hoặc dán MÃ đã mã hóa."); else setErr(e.message); }
  }
  async function remove(s) {
    if (!confirm("Xóa thẻ này khỏi kho?")) return;
    try { await api.del(`/api/card-stock/${s.id}`); setStock((p) => p.filter((x) => x.id !== s.id)); }
    catch (e) { setErr(e.message); }
  }

  const T = (v) => String(v || "").toLowerCase();
  const filtered = useMemo(() => stock.filter((s) => {
    const assignedRow = !!(s.recipient || "").trim();
    if (poolF !== "all" && (s.pool || "store") !== poolF) return false;
    if (statusF === "free" && assignedRow) return false;
    if (statusF === "assigned" && !assignedRow) return false;
    if (cf.card && !T(cardText(s.card)).includes(T(cf.card))) return false;
    if (cf.recipient && !T(s.recipient).includes(T(cf.recipient))) return false;
    if (cf.note && !T(s.note).includes(T(cf.note))) return false;
    if (cf.stateZip && !T(s.stateZip).includes(T(cf.stateZip))) return false;
    return true;
  }), [stock, cf, statusF, poolF, rev]);
  // Chia trang: 50 thẻ / trang. Đổi bộ lọc → về trang 1; xóa bớt thẻ làm trang vượt quá → lùi về trang cuối.
  const PAGE = 50;
  const [page, setPage] = useState(1);
  useEffect(() => { setPage(1); }, [cf, statusF, poolF]);
  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE));
  const curPage = Math.min(page, pageCount);
  const pageRows = filtered.slice((curPage - 1) * PAGE, curPage * PAGE);
  const Pager = () => pageCount > 1 && (
    <div className="row" style={{ gap: 6, margin: "8px 0", alignItems: "center", flexWrap: "wrap" }}>
      <Button sm disabled={curPage <= 1} onClick={() => setPage(1)}>« Đầu</Button>
      <Button sm disabled={curPage <= 1} onClick={() => setPage(curPage - 1)}>‹ Trước</Button>
      <span className="muted" style={{ fontSize: 13 }}>Trang {curPage}/{pageCount} · {filtered.length} thẻ</span>
      <Button sm disabled={curPage >= pageCount} onClick={() => setPage(curPage + 1)}>Sau ›</Button>
      <Button sm disabled={curPage >= pageCount} onClick={() => setPage(pageCount)}>Cuối »</Button>
    </div>
  );
  const poolCount = (p) => { const l = stock.filter((s) => (s.pool || "store") === p); return { all: l.length, free: l.filter((s) => !(s.recipient || "").trim()).length }; };
  const autoC = poolCount("auto"), storeC = poolCount("store");
  const PoolSelect = ({ value, onChange, style }) => (
    <select className="input" style={{ width: "auto", ...style }} value={value} onChange={(e) => onChange(e.target.value)} title="Thẻ vào kho nào">
      <option value="auto">🤖 Kho auto cấp</option>
      <option value="store">📦 Kho lưu trữ</option>
    </select>
  );

  const assigned = stock.filter((s) => (s.recipient || "").trim()).length;
  const fmtDate = (ms) => ms ? new Date(ms).toLocaleString("vi", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "";

  return (
    <div style={{ maxWidth: 1250 }}>
      <Bar />
      <div className="row" style={{ marginBottom: 10, flexWrap: "wrap", gap: 8, alignItems: "center" }}>
        <h2 style={{ margin: 0 }}>🗄️ Kho thẻ</h2>
        <Badge color="blue">{stock.length} thẻ</Badge>
        <Badge color="green">✅ Đã giao: {assigned}</Badge>
        <Badge>🟢 Còn trống: {stock.length - assigned}</Badge>
      </div>
      <div className="muted" style={{ marginBottom: 12, fontSize: 13 }}>
        Thẻ trong kho được <b>mã hóa</b> (máy chủ không đọc được). Copy <b>📋 MÃ</b> đưa cho yêu cầu của ai thì điền
        <b> Người nhận</b> để ghim (tự lưu ngày giao).
      </div>

      <AutoConfig />

      <div className="card" style={{ marginBottom: 16 }}>
        <div className="row" style={{ gap: 6, marginBottom: 10, flexWrap: "wrap", alignItems: "center" }}>
          <Button sm variant={addMode === "one" ? "primary" : ""} onClick={() => setMode("one")}>➕ Thêm từng thẻ</Button>
          <Button sm variant={addMode === "bulk" ? "primary" : ""} onClick={() => setMode("bulk")}>📋 Thêm nhiều thẻ</Button>
          <div style={{ flex: 1 }} />
          <span className="muted" style={{ fontSize: 13 }}>Thêm vào:</span>
          <PoolSelect value={addPool} onChange={setAddPool} style={{ fontWeight: 600, borderColor: addPool === "auto" ? "var(--primary)" : undefined }} />
        </div>
        {addMode === "one" ? (<>
          <label className="label">Thêm 1 thẻ — điền rồi nhấn <b>Enter</b> (hoặc ＋ Thêm) để thêm tiếp thẻ kế (nhập số thật khi có khóa, hoặc dán MÃ đã mã hóa)</label>
          <div className="row" style={{ gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <input ref={oneCardRef} className="input" style={{ width: 230, fontFamily: "monospace" }} value={one.card} placeholder="Số thẻ / MÃ *"
              onChange={(e) => onOneCard(e.target.value)} onKeyDown={onOneKey} />
            <input className="input" style={{ width: 150 }} value={one.stateZip} placeholder="Bang + Zip (vd CA 90001)"
              onChange={(e) => setOne("stateZip", e.target.value)} onKeyDown={onOneKey} />
            <input className="input" style={{ width: 240 }} value={one.note} placeholder="Ghi chú (bank / số dư…)"
              onChange={(e) => setOne("note", e.target.value)} onKeyDown={onOneKey} />
            <Button variant="primary" disabled={busy} onClick={addOne}>{busy ? "Đang thêm…" : "＋ Thêm"}</Button>
          </div>
          <div className="muted" style={{ fontSize: 12, marginTop: 6 }}>Thẻ có kèm địa chỉ → ô Bang + Zip tự điền. Thêm xong ô Số thẻ và Bang + Zip tự xóa, Ghi chú được giữ lại cho thẻ kế.</div>
          {oneInfo && <div style={{ fontSize: 12, marginTop: 4, color: oneInfo.zip ? "var(--green)" : "var(--muted)" }}>
            {oneInfo.zip ? `📍 Đọc từ thẻ: ${stateZipText(oneInfo)}${oneInfo.wrote ? ` (thẻ ghi ${stateName(oneInfo.wrote)} — đã đổi theo zip)` : ""}` : "📍 Không đọc được bang + zip từ thẻ này — điền tay."}
          </div>}
        </>) : (<>
        <label className="label">Thêm thẻ vào kho — mỗi dòng 1 thẻ (nhập số thật khi có khóa, hoặc dán MÃ đã mã hóa)</label>
        <textarea className="input" rows={3} value={addText} placeholder={"5402...\n4094...\n…"} style={{ resize: "vertical", marginBottom: 8, fontFamily: "monospace" }}
          onChange={(e) => setAddText(e.target.value)} />
        {bulkInfo.total > 0 && <div style={{ fontSize: 12, marginBottom: 8, color: bulkInfo.miss.length ? "var(--muted)" : "var(--green)" }}>
          📍 Đọc được bang + zip: <b>{bulkInfo.ok}/{bulkInfo.total - bulkInfo.codes}</b> thẻ
          {bulkInfo.fixed > 0 && ` · ${bulkInfo.fixed} thẻ ghi sai bang, đã đổi theo zip`}
          {bulkInfo.miss.length > 0 && ` · chưa đọc được: thẻ thứ ${bulkInfo.miss.slice(0, 15).join(", ")}${bulkInfo.miss.length > 15 ? "…" : ""}`}
          {bulkInfo.codes > 0 && ` · ${bulkInfo.codes} MÃ sẽ đọc khi bấm thêm`}
        </div>}
        <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
          <input className="input" style={{ maxWidth: 320 }} value={addNote} placeholder="Ghi chú chung (bank / số dư…) — tùy chọn"
            onChange={(e) => setAddNote(e.target.value)} />
          <Button variant="primary" disabled={busy} onClick={doAdd}>{busy ? "Đang thêm…" : "＋ Thêm vào kho"}</Button>
        </div>
        </>)}
      </div>

      <PrepStats stockRev={stock.length + "|" + stock.filter((s) => s.stateZip).length + "|" + assigned} />

      <CardStateStats stock={stock} />

      <StateStats stockRev={stock.length + "|" + stock.filter((s) => s.stateZip).length + "|" + assigned} />

      <StateZipFiller stock={stock} cardText={cardText} onDone={(msg) => { setErr(msg); setTimeout(() => setErr(""), 6000); load(); }} />

      {err && <div style={{ color: err.startsWith("✓") ? "var(--green)" : "var(--red)", marginBottom: 10 }}>{err}</div>}

      <div className="row" style={{ gap: 6, marginBottom: 8, flexWrap: "wrap", alignItems: "center" }}>
        <span className="muted" style={{ fontSize: 13 }}>Kho:</span>
        <Button sm variant={poolF === "all" ? "primary" : ""} onClick={() => setPoolF("all")}>Tất cả</Button>
        <Button sm variant={poolF === "auto" ? "primary" : ""} onClick={() => setPoolF("auto")} title="Thẻ dành cho tự cấp theo yêu cầu">🤖 Auto cấp ({autoC.free} trống / {autoC.all})</Button>
        <Button sm variant={poolF === "store" ? "primary" : ""} onClick={() => setPoolF("store")} title="Thẻ chỉ lưu trữ — không bao giờ tự cấp">📦 Lưu trữ ({storeC.free} trống / {storeC.all})</Button>
        <span style={{ width: 10 }} />
        <span className="muted" style={{ fontSize: 13 }}>Lọc:</span>
        <Button sm variant={statusF === "all" ? "primary" : ""} onClick={() => setStatusF("all")}>Tất cả ({stock.length})</Button>
        <Button sm variant={statusF === "free" ? "primary" : ""} onClick={() => setStatusF("free")}>🟢 Chưa giao ({stock.length - assigned})</Button>
        <Button sm variant={statusF === "assigned" ? "primary" : ""} onClick={() => setStatusF("assigned")}>✅ Đã giao ({assigned})</Button>
        {(cf.card || cf.recipient || cf.note || cf.stateZip) && <Button sm onClick={() => setCf({ card: "", recipient: "", note: "", stateZip: "" })}>✕ Xóa lọc</Button>}
      </div>

      {stock.length === 0 && <div className="muted">Kho trống. Thêm thẻ ở trên.</div>}
      {stock.length > 0 && (
        <div style={{ overflowX: "auto" }}>
          <Pager />
          <table className="table" style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead>
              <tr>
                <th style={{ textAlign: "left", width: 150 }}>Kho</th>
                <th style={{ textAlign: "left", width: 230 }}>Thẻ</th>
                <th style={{ textAlign: "left", width: 200 }}>Ghi chú</th>
                <th style={{ textAlign: "left", width: 150 }}>Bang + Zip code</th>
                <th style={{ textAlign: "left", width: 190 }}>Người nhận</th>
                <th style={{ textAlign: "left", width: 120 }}>Ngày giao</th>
                <th style={{ width: 50 }}></th>
              </tr>
              <tr>
                <th></th>
                <th><input className="input" style={{ padding: "3px 5px", width: "100%", fontSize: 12 }} value={cf.card} placeholder="lọc số thẻ" onChange={(e) => setF("card", e.target.value)} /></th>
                <th><input className="input" style={{ padding: "3px 5px", width: "100%", fontSize: 12 }} value={cf.note} placeholder="lọc" onChange={(e) => setF("note", e.target.value)} /></th>
                <th><input className="input" style={{ padding: "3px 5px", width: "100%", fontSize: 12 }} value={cf.stateZip} placeholder="lọc" onChange={(e) => setF("stateZip", e.target.value)} /></th>
                <th><input className="input" style={{ padding: "3px 5px", width: "100%", fontSize: 12 }} value={cf.recipient} placeholder="lọc tên" onChange={(e) => setF("recipient", e.target.value)} /></th>
                <th></th><th></th>
              </tr>
            </thead>
            <tbody>
              {pageRows.map((s) => (
                <tr key={s.id} style={{ borderTop: "1px solid var(--border)", background: (s.recipient || "").trim() ? "#f3faf5" : undefined }}>
                  <td style={{ padding: "6px 4px" }}>
                    <PoolSelect value={s.pool || "store"} onChange={(v) => saveStock(s.id, { pool: v })} style={{ padding: "4px 6px", fontSize: 12 }} />
                  </td>
                  <td style={{ padding: "6px 4px" }}>
                    <div className="row" style={{ gap: 4 }}>
                      <input key={"sc" + s.id + "|" + cardText(s.card)} className="input" style={{ padding: "5px 8px", width: 150 }}
                        defaultValue={cardCellValue(s)}
                        placeholder={s.card && isLockedText(cardText(s.card)) ? "🔒 đã có — dán MÃ" : "nhập/dán thẻ…"}
                        {...cellProps("Thẻ kho", (v) => saveCard(s, v))} />
                      {s.card && <button className="btn sm" title="Copy MÃ (mã hóa) để giao" onClick={() => copyCard(s)} style={{ whiteSpace: "nowrap" }}>
                        {copiedId === s.id ? "✓" : "📋 MÃ"}
                      </button>}
                    </div>
                  </td>
                  <td style={{ padding: "6px 4px" }}>
                    <input key={"sn" + s.id + "|" + (s.note || "")} className="input" style={{ padding: "5px 8px", width: "95%" }}
                      defaultValue={s.note} placeholder="bank / số dư…"
                      onBlur={(e) => { if (e.target.value !== (s.note || "")) saveStock(s.id, { note: e.target.value }); }} />
                  </td>
                  <td style={{ padding: "6px 4px" }}>
                    <input key={"sz" + s.id + "|" + (s.stateZip || "")} className="input" style={{ padding: "5px 8px", width: "95%" }}
                      defaultValue={s.stateZip} placeholder="vd CA 90001"
                      onBlur={(e) => { if (e.target.value.trim().replace(/\s+/g, " ") !== (s.stateZip || "")) saveStock(s.id, { stateZip: e.target.value }); }} />
                  </td>
                  <td style={{ padding: "6px 4px" }}>
                    <input key={"sr" + s.id + "|" + (s.recipient || "")} className="input"
                      style={{ padding: "5px 8px", width: "95%", fontWeight: (s.recipient || "").trim() ? 600 : 400 }}
                      defaultValue={s.recipient} placeholder="📌 tên người nhận…"
                      onBlur={(e) => { if (e.target.value !== (s.recipient || "")) saveStock(s.id, { recipient: e.target.value }); }} />
                  </td>
                  <td style={{ padding: "6px 4px", fontSize: 12 }} className="muted">{fmtDate(s.assignedAt)}</td>
                  <td style={{ padding: "6px 4px" }}>
                    <button className="btn sm" title="Xóa khỏi kho" onClick={() => remove(s)}>🗑️</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {filtered.length === 0 && <div className="muted" style={{ marginTop: 10 }}>Không có thẻ khớp bộ lọc.</div>}
          <Pager />
        </div>
      )}
    </div>
  );
}

// 📍 Tự điền bang + zip cho thẻ ĐÃ CÓ trong kho: thẻ còn trống ô này + thẻ có bang không khớp zip. Xem trước rồi mới lưu.
function StateZipFiller({ stock, cardText, onDone }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const items = []; let locked = 0, unread = 0;
  for (const s of stock) {
    const byZip = s.parsed?.zip ? stateFromZip(s.parsed.zip) : "";
    if (s.stateZip) {
      if (byZip && byZip !== s.parsed.state) items.push({ s, next: stateZipText({ state: byZip, zip: s.parsed.zip }), from: s.stateZip });
      continue;
    }
    const t = s.card ? cardText(s.card) : "";
    if (!t) continue;
    if (t === "🔒" || t === "…") { locked++; continue; }
    const f = findStateZip(t);
    if (f.zip) items.push({ s, next: stateZipText(f), from: f.wrote ? `thẻ ghi ${stateName(f.wrote)}` : "" }); else unread++;
  }
  if (!items.length && !locked && !unread) return null;
  const toAuto = items.filter(({ s }) => s.pool === "auto" && !(s.recipient || "").trim()).length;
  async function save() {
    setBusy(true); setErr("");
    try {
      const r = await api.post("/api/card-stock/state-zips", { items: items.map(({ s, next }) => ({ id: s.id, stateZip: next })) });
      setOpen(false);
      onDone(`✓ Đã điền bang + zip cho ${r.updated} thẻ.${r.autoAssigned ? ` Tự cấp ${r.autoAssigned} thẻ cho yêu cầu đang chờ cùng bang.` : ""}`);
    } catch (e) { setErr(e.message); } finally { setBusy(false); }
  }
  return (
    <div className="card" style={{ padding: "12px 16px", marginBottom: 16 }}>
      <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
        <b>📍 Tự điền bang + zip từ thẻ</b>
        {items.length > 0 && <Badge color="green">{items.length} thẻ điền được</Badge>}
        {unread > 0 && <Badge title="Nội dung thẻ không có zip rõ ràng — điền tay trong bảng">{unread} không đọc được</Badge>}
        {locked > 0 && <Badge title="Cần khóa thẻ (ở văn phòng hoặc đã nhập khóa) để đọc">🔒 {locked} cần khóa</Badge>}
        <div className="spacer" />
        {items.length > 0 && <Button sm variant={open ? "" : "primary"} onClick={() => setOpen((v) => !v)}>{open ? "Đóng" : "Xem trước"}</Button>}
      </div>
      {open && items.length > 0 && <>
        <div style={{ maxHeight: 300, overflowY: "auto", margin: "10px 0" }}>
          <table className="tbl" style={{ width: "100%" }}>
            <thead><tr><th>Thẻ</th><th>Kho</th><th>Bang + Zip sẽ điền</th><th>Đổi bang theo zip</th></tr></thead>
            <tbody>{items.map(({ s, next, from }) => (
              <tr key={s.id}>
                <td style={{ fontFamily: "monospace" }}>{/^[🔒…]/u.test(cardText(s.card)) ? "🔒" : cardText(s.card).slice(0, 19) + "…"}</td>
                <td>{s.pool === "auto" ? "🤖 Auto cấp" : "📦 Lưu trữ"}</td>
                <td><b>{next}</b></td>
                <td>{from ? <span className="badge amber">{from}</span> : <span className="muted">—</span>}</td>
              </tr>))}</tbody>
          </table>
        </div>
        {toAuto > 0 && <div className="muted" style={{ fontSize: 13, marginBottom: 8 }}>
          ⚠ {toAuto} thẻ nằm trong 🤖 Kho auto cấp: nếu tự cấp đang bật, lưu xong thẻ có thể được cấp ngay cho yêu cầu đang chờ cùng bang.
        </div>}
        {err && <div style={{ color: "var(--red)", marginBottom: 8 }}>{err}</div>}
        <Button variant="primary" disabled={busy} onClick={save}>{busy ? "Đang lưu…" : `Lưu bang + zip cho ${items.length} thẻ`}</Button>
      </>}
    </div>
  );
}

// 📍 Đơn chưa xử lý theo Bang → bấm 1 bang để xem Zip code. Kèm số thẻ kho còn trống cùng vùng.
function StateStats({ stockRev }) {
  const [open, setOpen] = useState(() => { try { return localStorage.getItem("cs.statsOpen") !== "0"; } catch { return true; } });
  const toggleOpen = () => setOpen((v) => { try { localStorage.setItem("cs.statsOpen", v ? "0" : "1"); } catch {} return !v; });
  const [data, setData] = useState(null);
  const [err, setErr] = useState("");
  const [expanded, setExpanded] = useState({});
  const [q, setQ] = useState("");
  async function load() {
    try { setData(await api.get("/api/card-stock/state-stats")); setErr(""); }
    catch (e) { setErr(e.message); }
  }
  useEffect(() => { if (open) load(); }, [open, stockRev]);
  useEffect(() => {
    if (!open) return;
    const t = setInterval(() => { if (!document.hidden) load(); }, 60000);
    return () => clearInterval(t);
  }, [open]);

  // Khoảng cách tối đa khi tự cấp thẻ, riêng từng bang (dặm). Để trống = không giới hạn.
  const [allStates, setAllStates] = useState(false);
  const [saved, setSaved] = useState("");
  async function saveMiles(state, el) {
    const v = el.value.trim(), cur = String(data.maxMiles?.[state] || "");
    if (v === cur) return;
    try {
      const r = await api.put("/api/card-stock/max-miles", { state, miles: v });
      setData((d) => ({ ...d, maxMiles: r.maxMiles })); setErr("");
      setSaved(`✓ ${stateName(state)}: ${r.maxMiles[state] ? `tối đa ${r.maxMiles[state]} dặm` : "không giới hạn khoảng cách"}.${r.autoAssigned ? ` Tự cấp ${r.autoAssigned} thẻ cho yêu cầu đang chờ.` : ""}`);
    } catch (e) { el.value = cur; setSaved(""); setErr(e.message); }
  }
  const withOrders = data?.states || [];
  const rows = !allStates ? withOrders : [...withOrders, ...Object.keys(US_STATES).filter((c) => !withOrders.some((s) => s.state === c)).sort()
    .map((c) => ({ state: c, count: 0, freeCards: null, zips: [] }))];
  const states = rows.filter((s) => !q.trim() || s.state.includes(q.trim().toUpperCase()) || stateName(s.state).toLowerCase().includes(q.trim().toLowerCase()) || s.zips.some((z) => z.zip.startsWith(q.trim())));
  const allOpen = states.length > 0 && states.every((s) => expanded[s.state]);
  const freeBadge = (n) => n > 0
    ? <span className="badge green" title="Thẻ trong kho còn trống (chưa ghim người nhận) cùng vùng">{n} thẻ</span>
    : <span className="muted">—</span>;

  return (
    <div className="card" style={{ padding: 0, overflow: "hidden", marginBottom: 16 }}>
      <div style={{ padding: "12px 16px", display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", borderBottom: open ? "1px solid var(--border)" : "none" }}>
        <b style={{ cursor: "pointer" }} onClick={toggleOpen}>{open ? "▾" : "▸"} 📍 Đơn chưa xử lý theo bang</b>
        {data && <Badge color="amber">{data.total} đơn</Badge>}
        {data && <Badge color="blue">{data.states.length} bang</Badge>}
        {data && data.unknown > 0 && <Badge title="Address không đọc được Bang/Zip (vd đơn ngoài Mỹ)">{data.unknown} không rõ bang</Badge>}
        <div style={{ flex: 1 }} />
        {open && <>
          <input className="input" style={{ width: 150, padding: "4px 8px" }} value={q} placeholder="Tìm bang / zip…" onChange={(e) => setQ(e.target.value)} />
          <Button sm onClick={() => setExpanded(allOpen ? {} : Object.fromEntries(states.map((s) => [s.state, true])))}>{allOpen ? "Thu gọn hết" : "Mở hết"}</Button>
          <label className="row" style={{ gap: 5, fontSize: 13, cursor: "pointer" }} title="Hiện cả bang không có đơn để đặt khoảng cách">
            <input type="checkbox" checked={allStates} onChange={(e) => setAllStates(e.target.checked)} /> Đủ 51 bang
          </label>
          <Button sm onClick={load} title="Tải lại">⟳</Button>
        </>}
      </div>
      {open && (<>
        <div className="muted" style={{ fontSize: 12, padding: "8px 16px 0" }}>
          Đơn <b>chưa xử lý</b> = chưa Đã Up / Đã Cancel và chưa có <b>Trạng thái xử lý</b>. Bang/Zip lấy từ Address của đơn. Bấm vào một bang để xem Zip code.
          Cột <b>Thẻ kho auto</b> đếm thẻ còn trống (chưa giao) ở 🤖 Kho auto cấp có Bang + Zip trùng — không tính Kho lưu trữ.
          <br />Cột <b>Cấp thẻ xa tối đa</b>: thẻ cùng bang nhưng cách zip yêu cầu xa hơn số dặm này thì không tự cấp và báo thiếu thẻ. <b>Để trống = không giới hạn.</b> Khoảng cách là ước lượng theo vùng 3 số đầu zip (1 dặm ≈ 1,6 km).
        </div>
        {saved && <div style={{ color: "var(--green)", padding: "8px 16px 0", fontSize: 13 }}>{saved}</div>}
        {err && <div style={{ color: "var(--red)", padding: "8px 16px" }}>{err}</div>}
        {!data && !err && <div className="muted" style={{ padding: 16 }}>Đang tải…</div>}
        {data && (
          <div style={{ maxHeight: 420, overflowY: "auto", padding: "8px 0" }}>
            <table className="tbl" style={{ width: "100%" }}>
              <thead><tr>
                <th style={{ textAlign: "left" }}>Bang</th>
                <th style={{ textAlign: "right", width: 110 }}>Số đơn</th>
                <th style={{ textAlign: "right", width: 110 }}>Số zip</th>
                <th style={{ textAlign: "right", width: 130 }}>Thẻ kho auto</th>
                <th style={{ textAlign: "right", width: 170 }}>Cấp thẻ xa tối đa (dặm)</th>
              </tr></thead>
              <tbody>
                {states.map((s) => (
                  <React.Fragment key={s.state}>
                    <tr style={{ cursor: "pointer", background: expanded[s.state] ? "var(--blue-bg, #eef4ff)" : undefined }}
                      onClick={() => setExpanded((p) => ({ ...p, [s.state]: !p[s.state] }))}>
                      <td style={{ fontWeight: 700 }}>{expanded[s.state] ? "▾" : "▸"} {s.state}</td>
                      <td style={{ textAlign: "right", fontWeight: 700 }}>{s.count}</td>
                      <td style={{ textAlign: "right" }} className="muted">{s.zips.length}</td>
                      <td style={{ textAlign: "right" }}>{s.freeCards == null ? "" : freeBadge(s.freeCards)}</td>
                      <td style={{ textAlign: "right", cursor: "default" }} onClick={(e) => e.stopPropagation()}>
                        {US_STATES[s.state] && <input key={s.state + "|" + (data.maxMiles?.[s.state] || "")} className="input" inputMode="numeric" aria-label={"Khoảng cách tối đa " + s.state}
                          style={{ width: 130, padding: "4px 8px", textAlign: "right", fontWeight: data.maxMiles?.[s.state] ? 700 : 400 }}
                          defaultValue={data.maxMiles?.[s.state] || ""} placeholder="không giới hạn"
                          onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }} onBlur={(e) => saveMiles(s.state, e.currentTarget)} />}
                      </td>
                    </tr>
                    {expanded[s.state] && s.zips.map((z) => (
                      <tr key={s.state + z.zip} style={{ fontSize: 13 }}>
                        <td style={{ paddingLeft: 36, fontFamily: "monospace" }}>{s.state} {z.zip}</td>
                        <td style={{ textAlign: "right" }}>{z.count}</td>
                        <td></td>
                        <td style={{ textAlign: "right" }}>{freeBadge(z.freeCards)}</td>
                        <td></td>
                      </tr>
                    ))}
                  </React.Fragment>
                ))}
                {states.length === 0 && <tr><td colSpan={5} className="muted" style={{ textAlign: "center", padding: 16 }}>{data.total === 0 ? "Không có đơn nào chưa xử lý 🎉" : "Không có bang/zip khớp"}</td></tr>}
              </tbody>
            </table>
          </div>
        )}
      </>)}
    </div>
  );
}

// 🤖 Cấu hình tự cấp: bật/tắt chung + tích nhân viên được tự cấp thẻ từ Kho auto.
function AutoConfig() {
  const [cfg, setCfg] = useState(null);
  const [err, setErr] = useState("");
  const [open, setOpen] = useState(() => { try { return localStorage.getItem("cs.autoOpen") === "1"; } catch { return false; } });
  const toggleOpen = () => setOpen((v) => { try { localStorage.setItem("cs.autoOpen", v ? "0" : "1"); } catch {} return !v; });
  const [q, setQ] = useState("");
  async function load() { try { setCfg(await api.get("/api/card-stock/auto-config")); setErr(""); } catch (e) { setErr(e.message); } }
  useEffect(() => { load(); }, []);
  async function save(body) { try { await api.put("/api/card-stock/auto-config", body); load(); } catch (e) { setErr(e.message); } }
  if (!cfg) return err ? <div style={{ color: "var(--red)", marginBottom: 10 }}>{err}</div> : null;
  const onCount = cfg.users.filter((u) => u.auto).length;
  const shown = cfg.users.filter((u) => !q.trim() || u.name.toLowerCase().includes(q.trim().toLowerCase()));
  return (
    <div className="card" style={{ marginBottom: 16, padding: 0, overflow: "hidden", borderColor: cfg.enabled ? "var(--primary)" : undefined }}>
      <div style={{ padding: "10px 16px", display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <b style={{ cursor: "pointer" }} onClick={toggleOpen}>{open ? "▾" : "▸"} 🤖 Tự cấp thẻ theo yêu cầu</b>
        <label className="row" style={{ gap: 6, cursor: "pointer" }}>
          <input type="checkbox" checked={cfg.enabled} onChange={(e) => save({ enabled: e.target.checked })} />
          {cfg.enabled ? <span className="badge green">Đang bật</span> : <span className="badge">Đang tắt</span>}
        </label>
        <span className="muted" style={{ fontSize: 13 }}>{onCount}/{cfg.users.length} nhân viên được tự cấp</span>
      </div>
      {open && (
        <div style={{ padding: "0 16px 12px", borderTop: "1px solid var(--border)" }}>
          <div className="muted" style={{ fontSize: 12, margin: "8px 0" }}>
            Yêu cầu thẻ có ghi bang (vd "Texas 78253") → app lấy thẻ trống trong <b>🤖 Kho auto cấp</b> cùng bang, ưu tiên zip gần nhất. Muốn chặn thẻ quá xa, đặt số dặm từng bang ở mục <b>📍 Đơn chưa xử lý theo bang</b>.
            Thẻ ở <b>📦 Kho lưu trữ</b> không bao giờ tự cấp. Bỏ tích nhân viên nào thì yêu cầu của người đó phải cấp tay.
            Cấp xong, trạng thái tự đổi sang <b>Đã cấp</b>. Hết thẻ bang đó → không cấp, trạng thái giữ nguyên và báo Telegram cho Admin + người có quyền Kho thẻ <b>15 phút/lần</b> tới khi được xử lý.
          </div>
          <div className="row" style={{ gap: 6, marginBottom: 8, flexWrap: "wrap" }}>
            <input className="input" style={{ width: 180, padding: "4px 8px" }} value={q} placeholder="Tìm nhân viên…" onChange={(e) => setQ(e.target.value)} />
          </div>
          <div className="row" style={{ flexWrap: "wrap", gap: "6px 16px" }}>
            {shown.map((u) => (
              <label key={u.id} className="row" style={{ gap: 5, cursor: "pointer", minWidth: 160 }}>
                <input type="checkbox" checked={u.auto} onChange={(e) => save({ userId: u.id, auto: e.target.checked })} />
                <span style={{ fontWeight: u.auto ? 600 : 400, color: u.auto ? undefined : "var(--muted, #888)" }}>{u.name}</span>
                <span className="muted" style={{ fontSize: 11 }}>{u.role}</span>
              </label>
            ))}
          </div>
          {err && <div style={{ color: "var(--red)", marginTop: 6 }}>{err}</div>}
        </div>
      )}
    </div>
  );
}

// 💳 Thẻ trống trong kho theo Bang → bấm 1 bang để xem Zip code (giống thống kê đơn chưa xử lý).
// Tính ngay ở trình duyệt từ danh sách kho; chỉ đếm thẻ CHƯA giao (chưa có người nhận).
function CardStateStats({ stock }) {
  const [open, setOpen] = useState(() => { try { return localStorage.getItem("cs.cardStatsOpen") !== "0"; } catch { return true; } });
  const toggleOpen = () => setOpen((v) => { try { localStorage.setItem("cs.cardStatsOpen", v ? "0" : "1"); } catch {} return !v; });
  const [expanded, setExpanded] = useState({});
  const [q, setQ] = useState("");
  const data = useMemo(() => {
    const states = {}; let total = 0, noState = 0;
    for (const c of stock) {
      if ((c.recipient || "").trim()) continue;
      total++;
      // Bang/zip do máy chủ đọc (cùng cách với tự cấp: "CA 90001", "Texas 75001", "TX75001"…)
      const st = c.parsed?.state || "";
      if (!st) { noState++; continue; }
      const zip = c.parsed?.zip || "(không zip)";
      const pool = c.pool === "auto" ? "auto" : "store";
      const S = states[st] || (states[st] = { state: st, count: 0, auto: 0, store: 0, zips: {} });
      S.count++; S[pool]++;
      const Z = S.zips[zip] || (S.zips[zip] = { zip, count: 0, auto: 0, store: 0 });
      Z.count++; Z[pool]++;
    }
    const list = Object.values(states).map((S) => ({ ...S, zips: Object.values(S.zips).sort((a, b) => b.count - a.count || a.zip.localeCompare(b.zip)) }))
      .sort((a, b) => b.count - a.count || a.state.localeCompare(b.state));
    return { total, noState, states: list };
  }, [stock]);
  const qq = q.trim();
  const states = data.states.filter((S) => !qq || S.state.includes(qq.toUpperCase()) || S.zips.some((z) => z.zip.startsWith(qq)));
  const allOpen = states.length > 0 && states.every((S) => expanded[S.state]);
  const n = (v, color) => v > 0 ? <span className={"badge " + color}>{v}</span> : <span className="muted">—</span>;
  return (
    <div className="card" style={{ padding: 0, overflow: "hidden", marginBottom: 16 }}>
      <div style={{ padding: "12px 16px", display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", borderBottom: open ? "1px solid var(--border)" : "none" }}>
        <b style={{ cursor: "pointer" }} onClick={toggleOpen}>{open ? "▾" : "▸"} 💳 Thẻ trống trong kho theo bang</b>
        <Badge color="green">{data.total} thẻ trống</Badge>
        <Badge color="blue">{data.states.length} bang</Badge>
        {data.noState > 0 && <Badge title="Thẻ chưa nhập Bang + Zip — không tự cấp được">{data.noState} chưa có bang</Badge>}
        <div style={{ flex: 1 }} />
        {open && <>
          <input className="input" style={{ width: 150, padding: "4px 8px" }} value={q} placeholder="Tìm bang / zip…" onChange={(e) => setQ(e.target.value)} />
          <Button sm onClick={() => setExpanded(allOpen ? {} : Object.fromEntries(states.map((S) => [S.state, true])))}>{allOpen ? "Thu gọn hết" : "Mở hết"}</Button>
        </>}
      </div>
      {open && (
        <div style={{ maxHeight: 420, overflowY: "auto", padding: "8px 0" }}>
          <table className="tbl" style={{ width: "100%" }}>
            <thead><tr>
              <th style={{ textAlign: "left" }}>Bang</th>
              <th style={{ textAlign: "right", width: 110 }}>Thẻ trống</th>
              <th style={{ textAlign: "right", width: 120 }}>🤖 Auto cấp</th>
              <th style={{ textAlign: "right", width: 120 }}>📦 Lưu trữ</th>
              <th style={{ textAlign: "right", width: 90 }}>Số zip</th>
            </tr></thead>
            <tbody>
              {states.map((S) => (
                <React.Fragment key={S.state}>
                  <tr style={{ cursor: "pointer", background: expanded[S.state] ? "var(--blue-bg, #eef4ff)" : undefined }}
                    onClick={() => setExpanded((p) => ({ ...p, [S.state]: !p[S.state] }))}>
                    <td style={{ fontWeight: 700 }}>{expanded[S.state] ? "▾" : "▸"} {S.state}</td>
                    <td style={{ textAlign: "right", fontWeight: 700 }}>{S.count}</td>
                    <td style={{ textAlign: "right" }}>{n(S.auto, "green")}</td>
                    <td style={{ textAlign: "right" }}>{n(S.store, "blue")}</td>
                    <td style={{ textAlign: "right" }} className="muted">{S.zips.length}</td>
                  </tr>
                  {expanded[S.state] && S.zips.map((z) => (
                    <tr key={S.state + z.zip} style={{ fontSize: 13 }}>
                      <td style={{ paddingLeft: 36, fontFamily: "monospace" }}>{S.state} {z.zip}</td>
                      <td style={{ textAlign: "right" }}>{z.count}</td>
                      <td style={{ textAlign: "right" }}>{n(z.auto, "green")}</td>
                      <td style={{ textAlign: "right" }}>{n(z.store, "blue")}</td>
                      <td></td>
                    </tr>
                  ))}
                </React.Fragment>
              ))}
              {states.length === 0 && <tr><td colSpan={5} className="muted" style={{ textAlign: "center", padding: 16 }}>{data.total === 0 ? "Kho không còn thẻ trống" : (data.states.length ? "Không có bang/zip khớp" : "Chưa thẻ trống nào có Bang + Zip")}</td></tr>}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// 🧮 Thẻ cần chuẩn bị theo bang: dựa vào đơn chưa xử lý + tỉ lệ thẻ/đơn đã dùng thực tế + thẻ trống trong kho.
function PrepStats({ stockRev }) {
  const [days, setDaysState] = useState(() => { try { return Number(localStorage.getItem("cs.prepDays")) || 30; } catch { return 30; } });
  const setDays = (v) => { setDaysState(v); try { localStorage.setItem("cs.prepDays", String(v)); } catch {} };
  const [open, setOpen] = useState(() => { try { return localStorage.getItem("cs.prepOpen") !== "0"; } catch { return true; } });
  const toggleOpen = () => setOpen((v) => { try { localStorage.setItem("cs.prepOpen", v ? "0" : "1"); } catch {} return !v; });
  const [showAll, setShowAll] = useState(false);
  const [data, setData] = useState(null);
  const [err, setErr] = useState("");
  async function load() { try { setData(await api.get("/api/card-stock/prep-stats?days=" + days)); setErr(""); } catch (e) { setErr(e.message); } }
  useEffect(() => { if (open) load(); }, [open, days, stockRev]);
  useEffect(() => { if (!open) return; const t = setInterval(() => { if (!document.hidden) load(); }, 60000); return () => clearInterval(t); }, [open, days]);
  const rows = (data?.rows || []).filter((r) => showAll || r.toPrepare > 0);
  return (
    <div className="card" style={{ padding: 0, overflow: "hidden", marginBottom: 16, borderColor: data?.totalToPrepare ? "#f59e0b" : undefined }}>
      <div style={{ padding: "12px 16px", display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", borderBottom: open ? "1px solid var(--border)" : "none" }}>
        <b style={{ cursor: "pointer" }} onClick={toggleOpen}>{open ? "▾" : "▸"} 🧮 Thẻ cần chuẩn bị</b>
        {data && (data.totalToPrepare > 0
          ? <Badge color="amber">Cần thêm {data.totalToPrepare} thẻ · {data.rows.filter((r) => r.toPrepare > 0).length} bang</Badge>
          : <Badge color="green">Kho đã đủ thẻ</Badge>)}
        <div style={{ flex: 1 }} />
        {open && <>
          <span className="muted" style={{ fontSize: 13 }}>Dựa trên</span>
          <select className="input" style={{ width: "auto", padding: "3px 6px" }} value={days} onChange={(e) => setDays(Number(e.target.value))}>
            {[7, 14, 30, 60, 90].map((d) => <option key={d} value={d}>{d} ngày</option>)}
          </select>
          <label className="row" style={{ gap: 4, fontSize: 13, cursor: "pointer" }}>
            <input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} /> Hiện cả bang đã đủ
          </label>
          <Button sm onClick={load} title="Tải lại">⟳</Button>
        </>}
      </div>
      {open && (<>
        <div className="muted" style={{ fontSize: 12, padding: "8px 16px 0" }}>
          <b>Cần chuẩn bị</b> = Đơn chưa xử lý × Thẻ/đơn − Thẻ trống trong kho (cả 2 kho). <b>Thẻ/đơn</b> = số thẻ đã dùng ÷ số đơn đã xử lý của bang đó trong {days} ngày qua
          {data ? <> ({data.histOrders} đơn); bang ít dữ liệu dùng tỉ lệ chung <b>{data.globalRatio}</b> thẻ/đơn</> : ""}.
        </div>
        {err && <div style={{ color: "var(--red)", padding: "8px 16px" }}>{err}</div>}
        {!data && !err && <div className="muted" style={{ padding: 16 }}>Đang tải…</div>}
        {data && (
          <div style={{ maxHeight: 420, overflowY: "auto", padding: "8px 0" }}>
            <table className="tbl" style={{ width: "100%" }}>
              <thead><tr>
                <th style={{ textAlign: "left" }}>Bang</th>
                <th style={{ textAlign: "right" }} title="Số thẻ tối thiểu cần chuẩn bị thêm">🧮 Cần chuẩn bị</th>
                <th style={{ textAlign: "right" }}>Đơn chưa xử lý</th>
                <th style={{ textAlign: "right" }} title="Thẻ trung bình cho 1 đơn (theo lịch sử)">Thẻ/đơn</th>
                <th style={{ textAlign: "right" }} title="Đơn chưa xử lý × Thẻ/đơn (làm tròn lên)">Thẻ cần</th>
                <th style={{ textAlign: "right" }} title="Thẻ chưa giao trong kho (trong ngoặc: số ở Kho auto cấp)">Thẻ trống</th>
              </tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.state}>
                    <td style={{ fontWeight: 700 }}>{r.state}</td>
                    <td style={{ textAlign: "right" }}>{r.toPrepare > 0 ? <span className="badge amber" style={{ fontWeight: 800, fontSize: 14 }}>{r.toPrepare}</span> : <span className="badge green">đủ</span>}</td>
                    <td style={{ textAlign: "right" }}>{r.pending || <span className="muted">—</span>}</td>
                    <td style={{ textAlign: "right" }} title={r.ratioSource === "state" ? `${r.histCards} thẻ / ${r.histOrders} đơn` : "Ít dữ liệu — dùng tỉ lệ chung"}>
                      {r.ratio}{r.ratioSource === "global" && <span className="muted" style={{ fontSize: 11 }}> *</span>}
                    </td>
                    <td style={{ textAlign: "right" }}>{r.need}</td>
                    <td style={{ textAlign: "right" }}>{r.free}{r.freeAuto ? <span className="muted" style={{ fontSize: 11 }}> ({r.freeAuto} auto)</span> : ""}</td>
                  </tr>
                ))}
                {rows.length === 0 && <tr><td colSpan={6} className="muted" style={{ textAlign: "center", padding: 16 }}>Kho đã đủ thẻ cho các đơn chưa xử lý 🎉</td></tr>}
              </tbody>
            </table>
            <div className="muted" style={{ fontSize: 11, padding: "4px 16px 0" }}>* bang có dưới 5 đơn đã xử lý trong {days} ngày → dùng tỉ lệ chung.</div>
          </div>
        )}
      </>)}
    </div>
  );
}

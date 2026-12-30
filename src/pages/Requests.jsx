import React, { useEffect, useMemo, useState } from "react";
import { api } from "../api.js";
import { Button, Badge } from "../ui.jsx";
import { useCardDecrypt } from "../useLanKey.js";
import { cardStatusColor, textOn } from "../statusColors.js";
import StateZipInput from "../StateZipInput.jsx";
import { readStateZip, stateZipText, stateName } from "../../server/us-states.js";

// Bang + Zip + Note của 1 yêu cầu đã gửi. Chỉ lưu khi bấm Lưu (đổi bang rồi mới đổi zip → tránh tự cấp nhầm giữa chừng).
function RequestFields({ r, onSave }) {
  const saved = stateZipText(r.parsed || {});
  const [sz, setSz] = useState(saved);
  const [note, setNote] = useState(r.reqNote || "");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const reset = () => { setSz(saved); setNote(r.reqNote || ""); setError(""); };
  useEffect(reset, [r.content, r.reqNote]);
  const p = readStateZip(sz);
  const szDirty = p.error ? sz.trim() !== saved : stateZipText(p) !== saved;
  const noteDirty = note.trim() !== (r.reqNote || "");
  // Yêu cầu cũ viết chữ tự do ("Georgia ko tien") → vẫn hiện nguyên văn.
  const isOldText = r.content && r.content.trim().toLowerCase() !== saved.toLowerCase();
  async function save() {
    if (!szDirty && !noteDirty) return;
    const e = szDirty ? p.error : "";
    setError(e);
    if (e || busy) return;
    setBusy(true);
    await onSave({ ...(szDirty ? { state: p.state, zip: p.zip } : {}), ...(noteDirty ? { note: note.trim() } : {}) });
    setBusy(false);
  }
  return (
    <div style={{ marginBottom: 10 }}>
      <div className="row" style={{ gap: 16, flexWrap: "wrap", alignItems: "flex-start" }}>
        <div>
          <label className="label">Bang + Zip code</label>
          <StateZipInput value={sz} savedValue={saved} onChange={setSz} onEnter={save} />
        </div>
        <div style={{ flex: "1 1 220px" }}>
          <label className="label">Note</label>
          <textarea className="input" rows={1} maxLength={500} value={note} placeholder="Yêu cầu thêm (nếu có)…"
            onChange={(e) => setNote(e.target.value)} style={{ resize: "vertical" }} />
        </div>
      </div>
      {isOldText && <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>Nội dung gốc: {r.content}</div>}
      {error && <div style={{ color: "var(--red)", fontSize: 12, marginTop: 4 }}>{error}</div>}
      {(szDirty || noteDirty) && (
        <div className="row" style={{ gap: 6, marginTop: 6 }}>
          <Button sm variant="primary" onClick={save} disabled={busy}>Lưu</Button>
          <Button sm onClick={reset} disabled={busy}>Hủy</Button>
        </div>
      )}
    </div>
  );
}

// 📍 Theo bang: đơn chưa xử lý (team mình / toàn công ty) + thẻ còn trống ở Kho auto cấp. Bấm 1 dòng → điền bang vào ô tạo yêu cầu.
function StateBoard({ onPick }) {
  const [d, setD] = useState(null);
  const [err, setErr] = useState("");
  const [q, setQ] = useState("");
  async function load() { try { setD(await api.get("/api/card-requests/state-board")); setErr(""); } catch (e) { setErr(e.message); } }
  useEffect(() => { load(); const t = setInterval(() => { if (!document.hidden) load(); }, 30000); return () => clearInterval(t); }, []);
  const rows = (d?.rows || []).filter((r) => !q.trim() || (r.state + " " + stateName(r.state)).toLowerCase().includes(q.trim().toLowerCase()));
  return (
    <div className="card" style={{ padding: 12, position: "sticky", top: 10, maxHeight: "calc(100vh - 40px)", display: "flex", flexDirection: "column" }}>
      <div className="row" style={{ gap: 6, alignItems: "center", marginBottom: 4 }}>
        <b>📍 Theo bang</b>
        <div className="spacer" />
        <Button sm onClick={load} title="Tải lại">↻</Button>
      </div>
      <div className="muted" style={{ fontSize: 12, marginBottom: 8 }}>
        Đơn chưa xử lý {d?.scope === "team" ? "của team bạn" : "toàn công ty"} + thẻ còn trống ở 🤖 Kho auto cấp. Bấm 1 bang để điền vào ô yêu cầu.
      </div>
      {d && <div className="row" style={{ gap: 6, marginBottom: 8, flexWrap: "wrap" }}>
        <Badge color="blue">📦 {d.totalPending} đơn chưa xử lý</Badge>
        <Badge color="green">🤖 {d.totalAuto} thẻ auto</Badge>
      </div>}
      <input className="input" placeholder="Tìm bang…" value={q} onChange={(e) => setQ(e.target.value)} style={{ marginBottom: 8 }} />
      {err && <div style={{ color: "var(--red)", fontSize: 13 }}>{err}</div>}
      <div style={{ overflowY: "auto", flex: 1 }}>
        <table className="tbl" style={{ width: "100%", fontSize: 13 }}>
          <thead><tr>
            <th>Bang</th>
            <th style={{ textAlign: "right" }} title="Đơn chưa Đã Up/Cancel và chưa dòng mua nào có Trạng thái xử lý">📦 Đơn chưa xử lý</th>
            <th style={{ textAlign: "right" }} title="Thẻ còn trống (chưa giao ai) ở Kho auto cấp, cùng bang">🤖 Thẻ auto</th>
          </tr></thead>
          <tbody>
            {rows.map((r) => {
              const short = r.pending > r.auto;
              return (
                <tr key={r.state} style={{ cursor: "pointer" }} onClick={() => onPick(stateName(r.state) || r.state)} title="Bấm để điền bang này vào ô tạo yêu cầu">
                  <td><b>{r.state}</b> <span className="muted" style={{ fontSize: 12 }}>{stateName(r.state)}</span></td>
                  <td style={{ textAlign: "right" }}>{r.pending || <span className="muted">0</span>}</td>
                  <td style={{ textAlign: "right", color: short ? "var(--red)" : r.auto ? "var(--green)" : undefined, fontWeight: short || r.auto ? 600 : 400 }}
                    title={short ? "Ít thẻ auto hơn số đơn chưa xử lý" : ""}>{r.auto}</td>
                </tr>
              );
            })}
            {d && !rows.length && <tr><td colSpan={3} className="muted">Không có dữ liệu.</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// Sheet Yêu cầu thẻ — each employee sees only their own requests + the card issued back.
export default function Requests({ currentUser }) {
  const isAdmin = currentUser.role === "Admin";
  const [reqs, setReqs] = useState([]);
  const [month, setMonth] = useState("");                 // lọc theo tháng (server) để không tải hết mọi tháng
  const [activeMonth, setActiveMonth] = useState("");
  const [monthsList, setMonthsList] = useState([]);
  const [page, setPage] = useState(1);
  const PER_PAGE = 50;
  const [cardStatuses, setCardStatuses] = useState([]);
  const [lockStatuses, setLockStatuses] = useState([]);   // thẻ hợp lệ
  const [errorStatuses, setErrorStatuses] = useState([]); // thẻ lỗi
  const [statusColors, setStatusColors] = useState({});     // màu trạng thái (Cấu hình) — chung với trang Mua thẻ
  const colorOf = (st) => cardStatusColor(st, { colors: statusColors, ok: lockStatuses, error: errorStatuses });
  const statusOpt = (s) => { const c = colorOf(s); return <option key={s} value={s} style={{ background: c, color: textOn(c) }}>{s}</option>; };
  const isLocked = (st) => !isAdmin && lockStatuses.map((s) => s.toLowerCase()).includes(String(st || "").toLowerCase());
  const otherStatuses = cardStatuses.filter((s) => ![...lockStatuses, ...errorStatuses].map((x) => x.toLowerCase()).includes(s.toLowerCase()));
  const [newSz, setNewSz] = useState("");
  const [newNote, setNewNote] = useState("");
  const [sending, setSending] = useState(false);
  const [copied, setCopied] = useState("");
  const [err, setErr] = useState("");

  async function copyCard(card) {
    const t = String(card || "").trim();
    if (!t) return;
    try { await navigator.clipboard.writeText(t); }
    catch {
      const ta = document.createElement("textarea");
      ta.value = t; ta.style.position = "fixed"; ta.style.opacity = "0";
      document.body.appendChild(ta); ta.focus(); ta.select();
      try { document.execCommand("copy"); } catch {}
      ta.remove();
    }
    setCopied(t); setTimeout(() => setCopied(""), 1500);
  }

  async function load() {
    try {
      const r = await api.get(`/api/card-requests?month=${encodeURIComponent(month || "all")}`);
      setReqs(r.requests); if (r.months) setMonthsList(r.months);
    } catch (e) { setErr(e.message); }
  }
  async function loadMeta() {
    try {
      const s = (await api.get("/api/settings")).settings;
      setCardStatuses(s.cardStatuses || []);
      setLockStatuses(s.cardCountStatuses || []);
      setErrorStatuses(s.cardErrorStatuses || []);
      setStatusColors(s.statusColors || {});
    } catch {}
    try { const mo = await api.get("/api/months"); setActiveMonth(mo.activeMonth || ""); setMonth((c) => c || mo.activeMonth || "all"); } catch {}
  }
  useEffect(() => { loadMeta(); }, []);
  useEffect(() => { if (month) load(); }, [month]);
  useEffect(() => { setPage(1); }, [month]);

  // Tự cập nhật mỗi 15s (bỏ qua khi tab ẩn): thẻ cấp về / trạng thái / yêu cầu mới hiện ngay.
  useEffect(() => {
    if (!month) return;
    const t = setInterval(async () => {
      if (document.hidden) return;
      try { const r = await api.get(`/api/card-requests?month=${encodeURIComponent(month)}`); setReqs(r.requests); if (r.months) setMonthsList(r.months); } catch {}
    }, 10000);
    return () => clearInterval(t);
  }, [month]);

  const months = useMemo(() => {
    const set = new Set(monthsList.filter(Boolean));
    if (activeMonth) set.add(activeMonth);
    return [...set].sort().reverse();
  }, [monthsList, activeMonth]);
  const totalPages = Math.max(1, Math.ceil(reqs.length / PER_PAGE));
  useEffect(() => { if (page > totalPages) setPage(totalPages); }, [page, totalPages]);
  const paged = reqs.slice((page - 1) * PER_PAGE, page * PER_PAGE);

  async function create() {
    if (sending) return;
    const { state, zip, error } = readStateZip(newSz);
    setErr(error);
    if (error) return;
    setSending(true);
    try {
      const r = await api.post("/api/card-requests", { state, zip, note: newNote.trim() }); setNewSz(""); setNewNote(""); load();
      if (r.autoAssigned) { setErr("✓ Đã tự cấp thẻ từ kho (cùng bang) cho yêu cầu này."); setTimeout(() => setErr(""), 4000); }
    }
    catch (e) { setErr(e.message); }
    finally { setSending(false); }
  }
  async function update(id, body) {
    try { const { request } = await api.put(`/api/card-requests/${id}`, body); setReqs((p) => p.map((r) => r.id === id ? request : r)); }
    catch (e) { setErr(e.message); }
  }
  async function remove(id) {
    if (!confirm("Xóa yêu cầu này?")) return;
    try { await api.del(`/api/card-requests/${id}`); load(); } catch (e) { setErr(e.message); }
  }

  // Giải mã thẻ phía trình duyệt (chỉ khi ở LAN + có khóa). r.card giờ là ciphertext.
  const cardCiphers = useMemo(() => reqs.map((r) => r.card).filter(Boolean), [reqs]);
  const { text: cardText } = useCardDecrypt(cardCiphers);

  const totals = reqs.reduce((a, r) => ({
    completed: a.completed + (r.stats?.completed || 0),
    profit: a.profit + (r.stats?.profit || 0),
    balance: a.balance + (r.stats?.balance || 0),
  }), { completed: 0, profit: 0, balance: 0 });

  return (
    <div style={{ display: "flex", gap: 20, alignItems: "flex-start", flexWrap: "wrap" }}>
    <div style={{ maxWidth: 720, flex: "1 1 520px", minWidth: 0 }}>
      <div className="row" style={{ marginBottom: 4, flexWrap: "wrap", gap: 8, alignItems: "center" }}>
        <h2 style={{ margin: 0 }}>Yêu cầu thẻ</h2>
        <div className="spacer" />
        <select className="input" style={{ maxWidth: 150 }} value={month} onChange={(e) => setMonth(e.target.value)} title="Tháng">
          {months.map((m) => <option key={m} value={m}>📅 {m}{m === activeMonth ? " • hiện tại" : ""}</option>)}
          <option value="all">Tất cả tháng</option>
        </select>
      </div>
      <div className="muted" style={{ marginBottom: 10 }}>Gửi yêu cầu thẻ — người mua sẽ cấp thẻ về đây. Bạn chỉ thấy yêu cầu của chính mình.</div>
      <div className="row" style={{ gap: 8, marginBottom: 14, flexWrap: "wrap" }}>
        <Badge color="green">✅ {totals.completed} đơn Đã Up</Badge>
        <Badge color="green">💰 Tổng profit: ${Math.round(totals.profit * 100) / 100}</Badge>
        <Badge color="blue">💳 Tổng balance: ${Math.round(totals.balance * 100) / 100}</Badge>
        <Badge color="blue">{reqs.length} yêu cầu</Badge>
      </div>
      {err && <div style={{ color: err.startsWith("✓") ? "var(--green)" : "var(--red)", marginBottom: 10 }}>{err}</div>}

      <div className="card" style={{ marginBottom: 16 }}>
        <label className="label">Tạo yêu cầu mới</label>
        <div className="row" style={{ gap: 16, flexWrap: "wrap", alignItems: "flex-start", marginBottom: 10 }}>
          <div>
            <label className="label">Bang + Zip code</label>
            <StateZipInput value={newSz} onChange={setNewSz} onEnter={create} />
          </div>
          <div style={{ flex: "1 1 220px" }}>
            <label className="label">Note</label>
            <textarea className="input" rows={1} maxLength={500} value={newNote} placeholder="Yêu cầu thêm (nếu có)…"
              onChange={(e) => setNewNote(e.target.value)} style={{ resize: "vertical" }} />
          </div>
        </div>
        <Button variant="primary" onClick={create} disabled={sending}>＋ Gửi yêu cầu</Button>
      </div>

      {reqs.length === 0 && <div className="muted">Chưa có yêu cầu nào.</div>}
      {totalPages > 1 && (
        <div className="row" style={{ gap: 8, alignItems: "center", marginBottom: 10, flexWrap: "wrap" }}>
          <Button sm disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>‹ Trước</Button>
          <span className="muted" style={{ fontSize: 13 }}>Trang <b>{page}</b>/{totalPages}</span>
          <Button sm disabled={page >= totalPages} onClick={() => setPage((p) => Math.min(totalPages, p + 1))}>Sau ›</Button>
        </div>
      )}
      {paged.map((r) => {
        const sc = colorOf(r.status);
        return (
        <div key={r.id} className="card" style={{ marginBottom: 12, ...(sc ? { borderLeft: `6px solid ${sc}`, background: `color-mix(in srgb, ${sc} 12%, #fff)` } : {}) }}>
          <div className="row" style={{ marginBottom: 8 }}>
            <b>Yêu cầu</b>
            <span className="badge blue">{r.code}</span>
            <span className="muted" style={{ fontSize: 12 }}>{new Date(r.createdAt).toLocaleString("vi")}</span>
            <div className="spacer" />
            {r.card && !isAdmin
              ? <span className="badge green" title="Đã cấp thẻ — giữ lại để đối chiếu">🔒 Đã lưu</span>
              : <Button sm variant="danger" onClick={() => remove(r.id)}>Xóa</Button>}
          </div>
          <RequestFields r={r} onSave={(body) => update(r.id, body)} />
          <div className="row" style={{ gap: 18, flexWrap: "wrap" }}>
            <div className="row" style={{ gap: 6 }}>
              <span className="muted">Thẻ được cấp:</span>
              {r.card ? <>
                <Badge color="green">{cardText(r.card)}</Badge>
                <button className="btn sm" onClick={() => copyCard(r.card)} title="Copy MÃ (dạng mã hóa) để dán vào Sheet Con">
                  {copied === String(r.card).trim() ? "✓ Đã copy" : "📋 Copy mã"}
                </button>
              </> : <span className="muted">Chưa cấp</span>}
            </div>
            <div className="row" style={{ gap: 6 }}>
              <span className="muted">Trạng thái:</span>
              <select className="input" style={{ padding: "5px 8px", maxWidth: 170, ...(sc ? { background: sc, color: textOn(sc), fontWeight: 700 } : {}) }} value={r.status}
                title={isLocked(r.status) ? "Đã chốt bill — chỉ đổi giữa Live/Sai bill (Admin mới đổi khác)" : ""}
                onChange={(e) => update(r.id, { status: e.target.value })}>
                {isLocked(r.status) ? (
                  lockStatuses.map(statusOpt)
                ) : (<>
                  <option value="" style={{ background: "#fff", color: "#111827" }}>— trống —</option>
                  {lockStatuses.length > 0 && <optgroup style={{ background: "#fff", color: "#111827" }} label="🟢 Thẻ hợp lệ">{lockStatuses.map(statusOpt)}</optgroup>}
                  {errorStatuses.length > 0 && <optgroup style={{ background: "#fff", color: "#111827" }} label="🔴 Thẻ lỗi">{errorStatuses.map(statusOpt)}</optgroup>}
                  {otherStatuses.length > 0 && <optgroup style={{ background: "#fff", color: "#111827" }} label="Khác">{otherStatuses.map(statusOpt)}</optgroup>}
                </>)}
              </select>
              {isLocked(r.status) && <span title="Đã chốt bill">🔒</span>}
            </div>
          </div>
          <div className="row" style={{ gap: 16, marginTop: 10, flexWrap: "wrap", fontSize: 13, borderTop: "1px solid var(--border)", paddingTop: 8 }}>
            <span>✅ <b>{r.stats?.completed || 0}</b> đơn Đã Up</span>
            <span>💰 Profit: <b>${r.stats?.profit || 0}</b></span>
            <span>💳 Balance: <b>${r.stats?.balance || 0}</b></span>
          </div>
        </div>
        );
      })}
    </div>
    <div style={{ flex: "0 1 340px", minWidth: 260 }}>
      <StateBoard onPick={(name) => setNewSz((cur) => { const z = (String(cur).match(/\d{5}/) || [""])[0]; return z ? name + " " + z : name; })} />
    </div>
    </div>
  );
}

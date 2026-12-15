import React, { useEffect, useState } from "react";
import { api } from "../api.js";
import { Button, Badge } from "../ui.jsx";

// Buổi làm việc — Admin bấm bắt đầu/kết thúc; thống kê thẻ + đơn xử lý trong buổi.
// Leader/Member: chỉ xem, số liệu chỉ của team mình.
export default function WorkSessions({ currentUser }) {
  const isAdmin = currentUser?.role === "Admin";
  const [active, setActive] = useState(null);
  const [sessions, setSessions] = useState([]);
  const [reset, setReset] = useState({ enabled: false, time: "" });   // tự động reset mỗi ngày
  const [savedReset, setSavedReset] = useState("");
  const [err, setErr] = useState("");

  async function load() {
    try { const r = await api.get("/api/work-sessions"); setActive(r.active); setSessions(r.sessions || []); } catch (e) { setErr(e.message); }
    try {
      const s = (await api.get("/api/settings")).settings;
      setReset({ enabled: !!s.wsAutoReset?.enabled, time: s.wsAutoReset?.time || "" });
    } catch {}
  }
  async function saveReset(next) {
    try { await api.put("/api/settings/wsAutoReset", { value: next }); setReset(next); setSavedReset("✓ Đã lưu"); setTimeout(() => setSavedReset(""), 2000); }
    catch (e) { setErr(e.message); }
  }
  useEffect(() => { load(); }, []);
  // Buổi đang mở → cập nhật số liệu 20s cho tươi.
  useEffect(() => { const t = setInterval(load, 20000); return () => clearInterval(t); }, []);

  const fmt = (ts) => { if (!ts) return "—"; const d = new Date(ts), p = (n) => String(n).padStart(2, "0"); return `${p(d.getDate())}/${p(d.getMonth() + 1)} ${p(d.getHours())}:${p(d.getMinutes())}`; };
  const dur = (s, e) => { const ms = (e || Date.now()) - s; const h = Math.floor(ms / 3600000), m = Math.round((ms % 3600000) / 60000); return h ? `${h}h${p2(m)}` : `${m} phút`; };
  const p2 = (n) => String(n).padStart(2, "0");

  async function start() { try { await api.post("/api/work-sessions/start", {}); load(); } catch (e) { setErr(e.message); } }
  async function end() { if (!confirm("Kết thúc buổi làm việc hiện tại?")) return; try { await api.post("/api/work-sessions/end", {}); load(); } catch (e) { setErr(e.message); } }
  async function remove(s) { if (!confirm("Xóa buổi này khỏi lịch sử?")) return; try { await api.del(`/api/work-sessions/${s.id}`); load(); } catch (e) { setErr(e.message); } }

  const StatCards = ({ st }) => (
    <div className="row" style={{ gap: 12, flexWrap: "wrap", marginTop: 10 }}>
      <div className="card" style={{ padding: "10px 18px", minWidth: 130 }}>
        <div className="muted" style={{ fontSize: 12 }} title="Mỗi lần note Đã xử lý (hoặc note Ped thẳng) = 1 lần (làm lại, note lại vẫn cộng thêm)">🛠️ Lần xử lý</div>
        <div style={{ fontSize: 26, fontWeight: 800, color: "#2563eb" }}>{st.processed ?? 0}</div>
      </div>
      <div className="card" style={{ padding: "10px 18px", minWidth: 130 }}>
        <div className="muted" style={{ fontSize: 12 }}>🎴 Thẻ nhận (hợp lệ)</div>
        <div style={{ fontSize: 26, fontWeight: 800, color: "var(--primary)" }}>{st.cards}</div>
      </div>
      <div className="card" style={{ padding: "10px 18px", minWidth: 130 }}>
        <div className="muted" style={{ fontSize: 12 }}>✅ Đơn Đã Up</div>
        <div style={{ fontSize: 26, fontWeight: 800, color: "#16a34a" }}>{st.up}</div>
      </div>
      <div className="card" style={{ padding: "10px 18px", minWidth: 130 }}>
        <div className="muted" style={{ fontSize: 12 }}>✕ Đơn Đã Cancel</div>
        <div style={{ fontSize: 26, fontWeight: 800, color: "var(--red)" }}>{st.cancel}</div>
      </div>
    </div>
  );
  const ByUser = ({ st }) => st.byUser && st.byUser.length ? (
    <table className="tbl" style={{ marginTop: 10, minWidth: 380 }}>
      <thead><tr>
        <th>Nhân viên xử lý</th>
        <th style={{ textAlign: "right" }} title="Mỗi lần note Đã xử lý (hoặc note Ped thẳng) = 1 lần (làm lại, note lại vẫn cộng thêm)">🛠️ Lần xử lý</th>
        <th style={{ textAlign: "right" }}>🎴 Thẻ nhận</th>
        <th style={{ textAlign: "right" }}>✅ Đã Up</th>
      </tr></thead>
      <tbody>
        {st.byUser.map((u, i) => (
          <tr key={i}>
            <td style={{ fontWeight: 600 }}>{u.name || "—"}</td>
            <td style={{ textAlign: "right", fontWeight: 700, color: "#2563eb" }}>{u.processed ?? 0}</td>
            <td style={{ textAlign: "right" }}>{u.cards}</td>
            <td style={{ textAlign: "right", color: "#16a34a" }}>{u.up}</td>
          </tr>
        ))}
      </tbody>
    </table>
  ) : <div className="muted" style={{ marginTop: 8, fontSize: 13 }}>Chưa có hoạt động trong buổi.</div>;

  // Thống kê theo SITE: số lần xử lý + kết quả (thành công / thất bại / chờ) tính vào buổi làm + Đã Up.
  const BySite = ({ st }) => {
    const rows = st.bySite || [];
    if (!rows.length) return null;
    return (
      <div style={{ overflowX: "auto", marginTop: 10 }}>
        <table className="tbl" style={{ minWidth: 420 }}>
          <thead><tr>
            <th>🌐 Site</th>
            <th style={{ textAlign: "right" }} title="Số lần note 'Đã xử lý' (hoặc note 'Ped' thẳng) trong buổi — làm lại, note lại vẫn cộng thêm; bỏ trạng thái không trừ; chạm/sửa ô khác không tính">Số lần xử lý</th>
            <th style={{ textAlign: "right" }} title="Lần Đã xử lý trong buổi này, sau đó được đổi sang Ped / Có Tracking (kể cả đổi vào ngày sau); note Ped thẳng tính thành công luôn">🟢 Thành công</th>
            <th style={{ textAlign: "right" }} title="Lần Đã xử lý trong buổi này, sau đó bị bỏ trạng thái / phải làm lại (kể cả ngày sau)">🔴 Thất bại</th>
            <th style={{ textAlign: "right" }} title="Lần Đã xử lý trong buổi này chưa có kết quả (vẫn đang Đã xử lý)">⏳ Chờ KQ</th>
            <th style={{ textAlign: "right" }} title="Thành công ÷ (Thành công + Thất bại)">Tỉ lệ TC</th>
            <th style={{ textAlign: "right" }}>✅ Đã Up</th>
          </tr></thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i}>
                <td style={{ fontWeight: 600 }}>{r.site}</td>
                <td style={{ textAlign: "right", fontWeight: 700, color: "#2563eb" }}>{r.total}</td>
                <td style={{ textAlign: "right", fontWeight: 700, color: "#16a34a" }}>{r.success || 0}</td>
                <td style={{ textAlign: "right", fontWeight: 700, color: "var(--red)" }}>{r.fail || 0}</td>
                <td style={{ textAlign: "right" }} className="muted">{r.waiting || 0}</td>
                <td style={{ textAlign: "right" }}>{(r.success || 0) + (r.fail || 0) ? Math.round((100 * (r.success || 0)) / ((r.success || 0) + (r.fail || 0))) + "%" : "—"}</td>
                <td style={{ textAlign: "right", color: "#16a34a" }}>{r.up}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  };

  // Thống kê theo BANG: đơn đã xử lý ở bang nào (bang của đơn) + thẻ bang nào đã dùng (bang của thẻ).
  const ByState = ({ st }) => {
    const rows = st.byState || [];
    if (!rows.length) return null;
    const tot = rows.reduce((a, r) => ({ p: a.p + r.processed, o: a.o + r.orders, c: a.c + r.cards, s: a.s + (r.sameCards || 0) }), { p: 0, o: 0, c: 0, s: 0 });
    return (
      <div style={{ overflowX: "auto", marginTop: 10 }}>
        <table className="tbl" style={{ minWidth: 420 }}>
          <thead><tr>
            <th>📍 Bang</th>
            <th style={{ textAlign: "right" }} title="Số lần note 'Đã xử lý' (hoặc Ped thẳng) trong buổi cho đơn có địa chỉ ở bang này">Số lần xử lý</th>
            <th style={{ textAlign: "right" }} title="Số đơn khác nhau ở bang này đã được note 'Đã xử lý' trong buổi">Số đơn</th>
            <th style={{ textAlign: "right" }} title="Số thẻ BANG NÀY (theo bang ghi ở yêu cầu thẻ / Kho thẻ) đã dùng cho các lần xử lý trong buổi">🎴 Thẻ bang này đã dùng</th>
            <th style={{ textAlign: "right" }} title="Trong số đơn bang này: bao nhiêu thẻ dùng là thẻ CÙNG BANG với đơn">Thẻ cùng bang đơn</th>
          </tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.state}>
                <td style={{ fontWeight: 600 }}>{r.state === "?" ? <span className="muted">Không rõ bang</span> : r.state}</td>
                <td style={{ textAlign: "right", fontWeight: 700, color: "#2563eb" }}>{r.processed || <span className="muted">—</span>}</td>
                <td style={{ textAlign: "right" }}>{r.orders || <span className="muted">—</span>}</td>
                <td style={{ textAlign: "right", fontWeight: 700, color: "#9333ea" }}>{r.cards || <span className="muted">—</span>}</td>
                <td style={{ textAlign: "right" }} className="muted">{r.state === "?" ? "" : (r.sameCards || "—")}</td>
              </tr>
            ))}
            <tr style={{ background: "var(--green-bg)", fontWeight: 700 }}>
              <td>TỔNG</td>
              <td style={{ textAlign: "right" }}>{tot.p}</td>
              <td style={{ textAlign: "right" }}>{tot.o}</td>
              <td style={{ textAlign: "right" }}>{tot.c}</td>
              <td style={{ textAlign: "right" }}>{tot.s}</td>
            </tr>
          </tbody>
        </table>
        <div className="muted" style={{ fontSize: 11, marginTop: 4 }}>
          Bang của <b>đơn</b> lấy từ Address; bang của <b>thẻ</b> lấy từ nội dung yêu cầu thẻ (hoặc Bang + Zip ở Kho thẻ). "Không rõ bang" = thẻ/đơn không đọc được bang.
        </div>
      </div>
    );
  };

  return (
    <div style={{ maxWidth: 900 }}>
      <h2 style={{ margin: "0 0 6px" }}>⏱️ Buổi làm việc</h2>
      {!isAdmin && <div className="badge blue" style={{ marginBottom: 10 }}>👥 Chỉ hiện số liệu của team bạn</div>}
      <div className="muted" style={{ marginBottom: 14 }}>{isAdmin ? "Bấm" : "Admin bấm"} <b>Bắt đầu buổi</b> khi vào ca, <b>Kết thúc buổi</b> khi hết ca. Số thẻ & đơn được tính trong khoảng thời gian buổi đó.</div>
      {err && <div style={{ color: "var(--red)", marginBottom: 10 }}>{err}</div>}

      {/* Tự động reset buổi mỗi ngày vào giờ mong muốn */}
      {isAdmin && <div className="card" style={{ padding: "12px 14px", marginBottom: 14 }}>
        <div className="row" style={{ gap: 10, flexWrap: "wrap", alignItems: "center" }}>
          <label className="row" style={{ gap: 6, cursor: "pointer", fontWeight: 600 }}>
            <input type="checkbox" checked={reset.enabled}
              onChange={(e) => saveReset({ enabled: e.target.checked, time: reset.time || "00:00" })} />
            🔄 Tự động reset buổi mỗi ngày lúc
          </label>
          <input type="time" className="input" style={{ width: 120 }} value={reset.time}
            onChange={(e) => setReset((p) => ({ ...p, time: e.target.value }))}
            onBlur={() => reset.time && saveReset({ enabled: reset.enabled, time: reset.time })} />
          <Button sm onClick={() => reset.time && saveReset({ enabled: reset.enabled, time: reset.time })}>Lưu giờ</Button>
          {savedReset && <span className="badge green">{savedReset}</span>}
        </div>
        <div className="muted" style={{ fontSize: 12, marginTop: 6 }}>
          Đúng giờ này mỗi ngày (giờ VN), hệ thống <b>tự kết thúc buổi đang mở và mở buổi mới</b> — không cần bấm tay.
          {reset.enabled && reset.time ? <> Đang bật: <b>{reset.time}</b> hằng ngày.</> : " Đang tắt."}
        </div>
      </div>}

      {/* Buổi hiện tại */}
      <div className="card" style={{ padding: 16, marginBottom: 18, borderColor: active ? "#16a34a" : undefined, background: active ? "var(--green-bg)" : undefined }}>
        {active ? (
          <>
            <div className="row" style={{ gap: 10, flexWrap: "wrap" }}>
              <Badge color="green">🟢 ĐANG MỞ BUỔI</Badge>
              <span>Bắt đầu <b>{fmt(active.startedAt)}</b> · đã <b>{dur(active.startedAt, 0)}</b> · mở bởi {active.startedByName}</span>
              <div className="spacer" />
              {isAdmin && <Button variant="danger" onClick={end}>⏹ Kết thúc buổi</Button>}
            </div>
            <StatCards st={active.stats} />
            <ByUser st={active.stats} />
            <div style={{ fontWeight: 600, marginTop: 14, marginBottom: 2 }}>🌐 Theo site</div>
            {active.stats.bySite && active.stats.bySite.length > 0
              ? <BySite st={active.stats} />
              : <div className="muted" style={{ fontSize: 13 }}>Chưa có site nào trong buổi — nhân viên dán link vào cột <b>Site</b> ở Sheet Con cho đơn đã xử lý.</div>}
            <div style={{ fontWeight: 600, marginTop: 14, marginBottom: 2 }}>📍 Theo bang</div>
            {active.stats.byState && active.stats.byState.length > 0
              ? <ByState st={active.stats} />
              : <div className="muted" style={{ fontSize: 13 }}>Chưa có đơn nào được note "Đã xử lý" trong buổi.</div>}
          </>
        ) : (
          <div className="row" style={{ gap: 12 }}>
            <span className="muted">Chưa có buổi nào đang mở.</span>
            <div className="spacer" />
            {isAdmin && <Button variant="primary" onClick={start}>▶ Bắt đầu buổi</Button>}
          </div>
        )}
      </div>

      {/* Lịch sử buổi */}
      <div style={{ fontWeight: 700, marginBottom: 8 }}>Lịch sử buổi ({sessions.length})</div>
      {sessions.length === 0 && <div className="muted">Chưa có buổi nào kết thúc.</div>}
      {sessions.map((s) => (
        <div key={s.id} className="card" style={{ padding: 14, marginBottom: 10 }}>
          <div className="row" style={{ gap: 10, flexWrap: "wrap" }}>
            <b>{fmt(s.startedAt)} → {fmt(s.endedAt)}</b>
            <Badge color="blue">{dur(s.startedAt, s.endedAt)}</Badge>
            <span className="muted" style={{ fontSize: 12 }}>mở bởi {s.startedByName}</span>
            <div className="spacer" />
            <span>🛠️ <b>{s.stats.processed ?? 0}</b> xử lý · 🎴 <b>{s.stats.cards}</b> thẻ · ✅ <b>{s.stats.up}</b> up{s.stats.cancel ? ` · ✕ ${s.stats.cancel} cancel` : ""}</span>
            {isAdmin && <Button sm variant="danger" onClick={() => remove(s)} style={{ marginLeft: 6 }}>✕</Button>}
          </div>
          {s.stats.byUser && s.stats.byUser.length > 0 && (
            <div className="muted" style={{ fontSize: 12, marginTop: 6 }}>
              {s.stats.byUser.map((u) => `${u.name}: ${u.processed ?? 0} xử lý / ${u.cards} thẻ`).join(" · ")}
            </div>
          )}
          {s.stats.bySite && s.stats.bySite.length > 0 && (
            <details style={{ marginTop: 6 }}>
              <summary style={{ cursor: "pointer", fontSize: 13, color: "var(--primary)" }}>🌐 Theo site ({s.stats.bySite.length})</summary>
              <BySite st={s.stats} />
            </details>
          )}
          {s.stats.byState && s.stats.byState.length > 0 && (
            <details style={{ marginTop: 6 }}>
              <summary style={{ cursor: "pointer", fontSize: 13, color: "var(--primary)" }}>📍 Theo bang ({s.stats.byState.filter((r) => r.state !== "?").length})</summary>
              <ByState st={s.stats} />
            </details>
          )}
        </div>
      ))}
    </div>
  );
}

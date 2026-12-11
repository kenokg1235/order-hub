import React, { useEffect, useMemo, useState } from "react";
import { api } from "../api.js";
import { Button, Badge } from "../ui.jsx";

// Tổng kết lương cuối kỳ cho nhân viên xử lý đơn (role Member — không gồm Leader). Chỉ Admin.
// Công thức + chống gian lận "Số tiền": xem server/salary.js.
const vnd = (n) => Math.round(n || 0).toLocaleString("vi-VN") + " đ";
const usd = (n) => "$" + (Math.round((n || 0) * 100) / 100).toLocaleString("en-US");
const DECISION_LABEL = { approve: "Duyệt (tính đủ)", cap: "Giữ mức trần", custom: "Giá trị khác" };
const FLAG_COLOR = { over: "red", noProfit: "amber", multi: "amber", lateEdit: "red", noAmount: "" };

export default function Salary() {
  const [months, setMonths] = useState([]);
  const [month, setMonth] = useState("");
  const [data, setData] = useState(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState("summary");               // summary | review
  const [fUser, setFUser] = useState("");
  const [fFlag, setFFlag] = useState("");
  const [fState, setFState] = useState("pending");          // pending | reviewed | all
  const [openEdits, setOpenEdits] = useState(null);

  useEffect(() => {
    api.get("/api/months").then((r) => { setMonths(r.months || []); setMonth(r.activeMonth || (r.months || [])[0] || ""); })
      .catch((e) => setErr(e.message));
  }, []);
  async function load(m = month) {
    if (!m) return;
    try { setData(await api.get(`/api/salary?month=${encodeURIComponent(m)}`)); setErr(""); } catch (e) { setErr(e.message); }
  }
  useEffect(() => { load(month); }, [month]);

  async function run(fn) {
    setBusy(true);
    try { await fn(); await load(); } catch (e) { setErr(e.message); } finally { setBusy(false); }
  }
  const adjust = (userId, patch) => run(() => api.put("/api/salary/adjust", { month, userId, ...patch }));
  const review = (orderId, decision, extra = {}) => run(() => api.put("/api/salary/review", { orderId, decision, ...extra }));

  function askCustom(o) {
    const v = prompt(`Giá trị tính hoa hồng cho đơn ${o.orderNo} (USD).\nSố tiền nhập: ${usd(o.amount)} · Profit: ${usd(o.profit)} · Mức trần: ${usd(o.cap)}`, String(o.cap || o.amount || ""));
    if (v == null) return;
    const n = Number(String(v).replace(/[$,\s]/g, ""));
    if (!(n >= 0)) { setErr("Giá trị không hợp lệ"); return; }
    const note = prompt("Ghi chú (không bắt buộc):", "") || "";
    review(o.id, "custom", { value: n, note });
  }

  const flagged = data?.flaggedOrders || [];
  const shown = useMemo(() => flagged.filter((o) =>
    (!fUser || o.userId === fUser) && (!fFlag || o.flags.includes(fFlag)) &&
    (fState === "all" || (fState === "pending" ? !o.review : !!o.review))), [flagged, fUser, fFlag, fState]);

  function bulk(decision) {
    const ids = shown.filter((o) => (decision === "clear" ? !!o.review : !o.review)).map((o) => o.id);
    if (!ids.length) return;
    const label = decision === "approve" ? "DUYỆT (tính đủ số tiền nhập)" : decision === "cap" ? "GIỮ MỨC TRẦN" : "BỎ REVIEW";
    if (!confirm(`${label} cho ${ids.length} đơn đang lọc?`)) return;
    run(() => api.put("/api/salary/review-bulk", { orderIds: ids, decision }));
  }

  function exportCsv() {
    if (!data) return;
    const head = ["Hạng", "Nhân viên", "Cách tính", "Đơn TC", "Đơn cancel lỗi NV", "Fail rate %", "Giá trị TB (USD)", "Hoa hồng", "Lương cứng",
      "Thưởng sản lượng", "Phụ cấp đêm", "Số ca bữa đêm", "Ngày nghỉ", "Ca làm thêm", "Bữa đêm", "Cộng thêm", "Khấu trừ", "Trừ đơn cancel tháng trước", "Đơn bị trừ", "TỔNG", "Đơn chờ review", "Ghi chú"];
    const lines = [head, ...data.rows.map((r) => [r.rank || "", r.name, data.payModes?.[r.payMode] || "", r.orders, r.failCancels, r.failRate, r.avgValue, r.commission, r.base,
      r.volume, r.night, r.mealDays, r.offDays.join(" "), r.extraDays, r.meal, r.extra, r.deduct, r.clawback || 0, (r.clawList || []).map((c) => `${c.orderNo} (T${c.fromPeriod.slice(5)}/${c.fromPeriod.slice(0, 4)})`).join(" "), r.total, r.pending, r.note])];
    const csv = "﻿" + lines.map((l) => l.map((c) => `"${String(c ?? "").replace(/"/g, '""')}"`).join(",")).join("\r\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    a.download = `luong-${month}.csv`; a.click(); URL.revokeObjectURL(a.href);
  }

  async function editRatio() {
    const v = prompt("Hệ số trần: Số tiền tối đa được tính = Profit × hệ số.\n(Bình thường Số tiền ≈ 1,9 × Profit)", String(data?.policy?.capRatio || 2.2));
    if (v == null) return;
    run(() => api.put("/api/salary/config", { capRatio: Number(String(v).replace(",", ".")) }));
  }

  const pol = data?.policy;
  const pendingTotal = data?.totals?.pending || 0;

  return (
    <div>
      <div className="row" style={{ marginBottom: 6, gap: 8, flexWrap: "wrap" }}>
        <h2 style={{ margin: 0 }}>💵 Tổng kết lương</h2>
        <div className="spacer" />
        <select className="input" style={{ maxWidth: 180 }} value={month} onChange={(e) => setMonth(e.target.value)} title="Tháng của đơn (khớp Sheet Con / Leaderboard)">
          {months.map((m) => <option key={m} value={m}>Tháng {m.slice(5)}/{m.slice(0, 4)}</option>)}
        </select>
        <Button sm onClick={exportCsv} disabled={!data}>⬇ Xuất CSV</Button>
      </div>
      <div className="muted" style={{ marginBottom: 12 }}>
        Chỉ tính <b>nhân viên xử lý đơn (role Member)</b>, không gồm Leader. Đơn thành công = đơn <b>Đã Up</b> có người nhận, theo <b>tháng của đơn</b>.
        Giá trị đơn = tổng cột <b>Số tiền</b>. Hoa hồng/đơn = 15.000đ + lũy tiến 200/250/300/350/400 đ/USD.
        Đơn bị gắn cờ chỉ được tính tới <b>mức trần = Profit × {pol?.capRatio ?? "…"}</b>{" "}
        <a href="#" onClick={(e) => { e.preventDefault(); editRatio(); }}>(đổi hệ số)</a> cho tới khi Admin review.
      </div>
      {err && <div style={{ color: "var(--red)", marginBottom: 10 }}>{err}</div>}

      <div className="row" style={{ gap: 6, marginBottom: 12 }}>
        <Button sm variant={tab === "summary" ? "primary" : ""} onClick={() => setTab("summary")}>Bảng lương</Button>
        <Button sm variant={tab === "review" ? "primary" : ""} onClick={() => setTab("review")}>
          Review đơn bị gắn cờ {pendingTotal > 0 && <span style={{ marginLeft: 6, background: "var(--red)", color: "#fff", borderRadius: 10, padding: "0 7px", fontSize: 11 }}>{pendingTotal}</span>}
        </Button>
      </div>

      {data && tab === "summary" && (
        <>
          {pendingTotal > 0 && (
            <div className="card" style={{ padding: "8px 12px", marginBottom: 10, background: "#fff7e6", borderColor: "#f5c26b" }}>
              ⚠ Còn <b>{pendingTotal}</b> đơn bị gắn cờ chưa review — hoa hồng các đơn này đang tính theo mức trần (chỉ 15.000đ nếu thiếu profit; <b>0đ nếu không nhập số tiền</b>).{" "}
              <a href="#" onClick={(e) => { e.preventDefault(); setTab("review"); setFState("pending"); }}>Review ngay</a>
            </div>
          )}
          <div className="card" style={{ padding: 0, overflowX: "auto" }}>
            <table className="tbl">
              <thead><tr>
                <th>Hạng</th><th>Nhân viên</th><th>Đơn TC</th><th>Fail rate</th><th>Giá trị TB</th>
                <th>Hoa hồng</th><th>Lương cứng</th><th>Thưởng SL</th><th title="Bỏ tick nếu NV không làm đủ ngày">Phụ cấp đêm</th>
                <th title={`Số ca = ${data.workNights} đêm T2–T7 của tháng − ngày nghỉ + ca làm thêm`}>Bữa đêm ({vnd(data.policy.meal).replace(" đ", "")}/ca)</th>
                <th title="Thưởng xếp hạng & khoản cộng khác — Admin tự nhập">Cộng thêm</th><th>Khấu trừ</th>
                <th title="Đơn của tháng đã chốt lương bị bỏ 'Đã Up' (cancel ngược / xóa trạng thái) → trừ lại đúng hoa hồng đã tính">Trừ đơn cancel</th><th>Ghi chú</th><th style={{ textAlign: "right" }}>TỔNG</th>
              </tr></thead>
              <tbody>
                {data.rows.map((r) => (
                  <tr key={r.id} style={{ opacity: r.active ? 1 : 0.65 }}>
                    <td style={{ textAlign: "center" }}>{r.rank && r.rank <= 3 ? ["🥇", "🥈", "🥉"][r.rank - 1] : (r.rank || "—")}</td>
                    <td style={{ fontWeight: 600, whiteSpace: "nowrap" }}>
                      {r.name}{!r.active && <span className="muted" style={{ fontWeight: 400 }}> (đã nghỉ)</span>}
                      {r.pending > 0 && (
                        <span style={{ marginLeft: 6, cursor: "pointer" }} title="Đơn chờ review"
                          onClick={() => { setFUser(r.id); setFState("pending"); setTab("review"); }}>
                          <Badge color="amber">{r.pending} chờ review</Badge>
                        </span>
                      )}
                      <div>
                        <select className="input" disabled={busy} value={r.payMode}
                          title="Tính theo đơn: không lương cứng / thưởng SL / bữa đêm; mỗi đơn <100$ 50k · 100–199$ 100k · 200–299$ 200k · 300–399$ 300k… (thêm 100k mỗi 100$)"
                          style={{ marginTop: 3, padding: "1px 4px", fontSize: 11, height: "auto", width: "auto", fontWeight: 400 }}
                          onChange={(e) => run(() => api.put("/api/salary/mode", { userId: r.id, mode: e.target.value }))}>
                          {Object.entries(data.payModes || {}).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                        </select>
                      </div>
                    </td>
                    <td>{r.orders}{r.payMode !== "perOrder" && r.orders > 0 && r.orders < 100 && <div className="muted" style={{ fontSize: 11 }}>chưa đạt 100</div>}</td>
                    <td style={{ color: r.failRate > 7 ? "var(--red)" : undefined }}>{r.failRate}%</td>
                    <td>{usd(r.avgValue)}</td>
                    <td>{vnd(r.commission)}{r.payMode === "perOrder" && <div className="muted" style={{ fontSize: 11 }}>tính theo đơn</div>}</td>
                    <td>{r.payMode === "perOrder" ? <span className="muted">—</span> : vnd(r.base)}</td>
                    <td>{r.payMode === "perOrder" ? <span className="muted">—</span> : vnd(r.volume)}</td>
                    <td>
                      <label style={{ display: "flex", alignItems: "center", gap: 4, whiteSpace: "nowrap" }}>
                        <input type="checkbox" checked={!r.noNight} disabled={busy} onChange={(e) => adjust(r.id, { noNight: !e.target.checked })} />
                        {vnd(r.night)}
                      </label>
                    </td>
                    {r.payMode === "perOrder" ? <td className="muted">—</td> : <td style={{ minWidth: 190 }}>
                      <div style={{ fontWeight: 600, whiteSpace: "nowrap" }}>{r.mealDays} ca · {vnd(r.meal)}</div>
                      <div className="row" style={{ gap: 4, marginTop: 3, flexWrap: "nowrap" }}>
                        <OffDaysPicker month={month} days={r.offDays} disabled={busy} name={r.name}
                          onSave={(list) => adjust(r.id, { offDays: list.join(", ") })} />
                        <MoneyCell value={r.extraDays} disabled={busy} width={52} placeholder="+ca"
                          title="Số ca làm thêm (vd làm đêm Chủ nhật)" onSave={(v) => adjust(r.id, { extraDays: v })} />
                      </div>
                      {(r.offDays.length > 0 || r.extraDays > 0) && (
                        <div className="muted" style={{ fontSize: 11 }}>
                          {data.workNights} ca{r.offDays.length > 0 && ` − ${r.offDays.length} nghỉ`}{r.extraDays > 0 && ` + ${r.extraDays} thêm`}
                        </div>
                      )}
                      {r.offSundays.length > 0 && <div className="muted" style={{ fontSize: 11 }}>Ngày {r.offSundays.join(", ")} là CN — không trừ</div>}
                      {r.offBad.length > 0 && <div style={{ fontSize: 11, color: "var(--red)" }}>Không hiểu: {r.offBad.join(", ")}</div>}
                    </td>}
                    <td><MoneyCell value={r.extra} disabled={busy} onSave={(v) => adjust(r.id, { extra: v })} /></td>
                    <td><MoneyCell value={r.deduct} disabled={busy} onSave={(v) => adjust(r.id, { deduct: v })} negative /></td>
                    <td style={{ minWidth: 150 }}>
                      {r.clawback > 0 || (r.clawList || []).length ? (
                        <details>
                          <summary style={{ cursor: "pointer", color: "var(--red)", fontWeight: 700, whiteSpace: "nowrap" }}>−{vnd(r.clawback)} · {r.clawList.length} đơn</summary>
                          <div style={{ fontSize: 11, marginTop: 4 }}>
                            {r.clawList.map((c) => (
                              <div key={c.orderId} title={`Đổi sang "${c.newStatus || "trống"}"${c.reason ? " — " + c.reason : ""} bởi ${c.by || "?"} lúc ${new Date(c.at).toLocaleString("vi")}`} style={{ whiteSpace: "nowrap" }}>
                                <b>{c.orderNo}</b> <span className="muted">T{c.fromPeriod.slice(5)}/{c.fromPeriod.slice(0, 4)} · {usd(c.value)}</span> −{vnd(c.commission)}
                              </div>
                            ))}
                          </div>
                        </details>
                      ) : <span className="muted">—</span>}
                    </td>
                    <td><TextCell value={r.note} disabled={busy} onSave={(v) => adjust(r.id, { note: v })} /></td>
                    <td style={{ textAlign: "right", fontWeight: 700, whiteSpace: "nowrap" }}>{vnd(r.total)}</td>
                  </tr>
                ))}
                {data.rows.length === 0 && <tr><td colSpan={15} className="muted" style={{ textAlign: "center", padding: 20 }}>Không có nhân viên xử lý đơn nào.</td></tr>}
              </tbody>
              {data.rows.length > 0 && (
                <tfoot><tr style={{ fontWeight: 700 }}>
                  <td colSpan={2}>Tổng</td><td>{data.totals.orders}</td><td colSpan={2} />
                  <td>{vnd(data.totals.commission)}</td><td colSpan={3} /><td>{vnd(data.totals.meal)}</td><td colSpan={2} />
                  <td style={{ color: data.totals.clawback ? "var(--red)" : undefined }}>{data.totals.clawback ? "−" + vnd(data.totals.clawback) : ""}</td><td />
                  <td style={{ textAlign: "right" }}>{vnd(data.totals.total)}</td>
                </tr></tfoot>
              )}
            </table>
          </div>
          <div className="muted" style={{ fontSize: 12, marginTop: 8 }}>
            Lương cứng: 100–199 đơn 2tr · 200–299 đơn 3tr · từ 300 đơn 4tr. Thưởng sản lượng: 300 / 400 / 500 / 700 / 1000 đơn → 1 / 3 / 5 / 7 / 9tr.
            Thưởng xếp hạng không tự cộng — nhập vào ô <b>Cộng thêm</b> (cột Hạng chỉ để tham khảo). Phụ cấp đêm 1,5tr (mặc định có nếu trong kỳ có đơn).
            Bữa đêm: tháng này có <b>{data.workNights} ca</b> (đêm T2–T7, không tính đêm Chủ nhật) × {vnd(data.policy.meal)}; bấm 📅 tick ngày nghỉ trên lịch để trừ, ô "+ca" để cộng ca làm thêm.
            <br /><b>Tính theo đơn</b> (chọn dưới tên NV): chỉ tính tiền theo giá trị từng đơn — dưới 100$ 50.000đ · 100–199$ 100.000đ · 200–299$ 200.000đ · 300–399$ 300.000đ… (cứ thêm 100$ cộng 100.000đ);
            không lương cứng, thưởng sản lượng, bữa đêm (phụ cấp đêm mặc định bỏ, tick nếu cần).
            <br /><b>Trừ đơn cancel</b>: đơn của tháng đã chốt lương bị bỏ <b>Đã Up</b> (cancel ngược, hoặc xóa trạng thái để làm lại) → tự trừ đúng hoa hồng đã tính của đơn đó vào tháng đang hoạt động; lương tháng cũ giữ nguyên.
            Đơn làm lại và Up ở tháng mới thì được tính lương bình thường ở tháng mới. Đổi nhầm rồi trả lại Đã Up (đơn vẫn ở tháng cũ) → khoản trừ tự bỏ.
          </div>
        </>
      )}

      {data && tab === "review" && (
        <>
          <div className="row" style={{ gap: 8, marginBottom: 10, flexWrap: "wrap" }}>
            <select className="input" style={{ maxWidth: 180 }} value={fUser} onChange={(e) => setFUser(e.target.value)}>
              <option value="">Mọi nhân viên</option>
              {data.rows.filter((r) => r.flagged > 0).map((r) => <option key={r.id} value={r.id}>{r.name} ({r.flagged})</option>)}
            </select>
            <select className="input" style={{ maxWidth: 210 }} value={fFlag} onChange={(e) => setFFlag(e.target.value)}>
              <option value="">Mọi loại cờ</option>
              {Object.entries(data.flagLabels).map(([k, l]) => <option key={k} value={k}>{l} ({flagged.filter((o) => o.flags.includes(k)).length})</option>)}
            </select>
            <select className="input" style={{ maxWidth: 160 }} value={fState} onChange={(e) => setFState(e.target.value)}>
              <option value="pending">Chưa review</option>
              <option value="reviewed">Đã review</option>
              <option value="all">Tất cả</option>
            </select>
            <Badge color="blue">{shown.length} đơn</Badge>
            <div className="spacer" />
            <Button sm disabled={busy || !shown.some((o) => !o.review)} onClick={() => bulk("approve")}>✔ Duyệt tất cả đang lọc</Button>
            <Button sm disabled={busy || !shown.some((o) => !o.review)} onClick={() => bulk("cap")}>Giữ mức trần tất cả</Button>
            <Button sm disabled={busy || !shown.some((o) => o.review)} onClick={() => bulk("clear")}>Bỏ review</Button>
          </div>
          <div className="card" style={{ padding: 0, overflowX: "auto" }}>
            <table className="tbl">
              <thead><tr>
                <th>Đơn</th><th>Nhân viên</th><th>Cờ</th><th>Số tiền</th><th>Profit</th><th>Tỷ lệ</th><th>Mức trần</th>
                <th>Dòng mua / SL</th><th>Tính hoa hồng theo</th><th>Hoa hồng</th><th>Quyết định</th>
              </tr></thead>
              <tbody>
                {shown.map((o) => (
                  <React.Fragment key={o.id}>
                    <tr>
                      <td style={{ fontWeight: 600, whiteSpace: "nowrap" }}>{o.orderNo}<div className="muted" style={{ fontSize: 11, fontWeight: 400 }}>{o.store}</div></td>
                      <td>{o.userName}</td>
                      <td>{o.flags.map((f) => <div key={f} style={{ marginBottom: 2 }}><Badge color={FLAG_COLOR[f]}>{data.flagLabels[f]}</Badge></div>)}</td>
                      <td style={{ fontWeight: 600 }}>{usd(o.amount)}</td>
                      <td>{usd(o.profit)}</td>
                      <td style={{ color: o.ratio && o.ratio > data.policy.capRatio ? "var(--red)" : undefined }}>{o.ratio != null ? "×" + o.ratio : "—"}</td>
                      <td>{o.profit > 0 ? usd(o.cap) : "—"}</td>
                      <td>
                        {o.rows} / {o.qty || "?"}
                        {o.edits.length > 0 && (
                          <div><a href="#" style={{ fontSize: 11 }} onClick={(e) => { e.preventDefault(); setOpenEdits(openEdits === o.id ? null : o.id); }}>
                            {o.edits.length} lần sửa số tiền
                          </a></div>
                        )}
                      </td>
                      <td>{usd(o.value)}{o.value < o.amount && <div className="muted" style={{ fontSize: 11 }}>nhập {usd(o.amount)}</div>}</td>
                      <td style={{ whiteSpace: "nowrap" }}>
                        {vnd(o.commission)}
                        {o.commission < o.fullCommission && <div className="muted" style={{ fontSize: 11 }}>đủ: {vnd(o.fullCommission)}</div>}
                      </td>
                      <td style={{ whiteSpace: "nowrap" }}>
                        {o.review ? (
                          <div>
                            <Badge color={o.review.decision === "approve" ? "green" : "blue"}>
                              {DECISION_LABEL[o.review.decision]}{o.review.decision === "custom" ? `: ${usd(o.review.value)}` : ""}
                            </Badge>
                            <div className="muted" style={{ fontSize: 11 }}>{o.review.by} · {new Date(o.review.at).toLocaleDateString("vi")}{o.review.note ? ` · ${o.review.note}` : ""}</div>
                            <a href="#" style={{ fontSize: 11 }} onClick={(e) => { e.preventDefault(); review(o.id, "clear"); }}>Bỏ review</a>
                          </div>
                        ) : (
                          <div className="row" style={{ gap: 4 }}>
                            {o.staleReview && <span title="Số tiền đã bị sửa sau lần duyệt trước → cần duyệt lại"><Badge color="red">Số tiền đã đổi</Badge></span>}
                            <Button sm disabled={busy || o.amount <= 0} onClick={() => review(o.id, "approve")}>Duyệt</Button>
                            <Button sm disabled={busy} onClick={() => review(o.id, "cap")}>Trần</Button>
                            <Button sm disabled={busy} onClick={() => askCustom(o)}>Khác…</Button>
                          </div>
                        )}
                      </td>
                    </tr>
                    {openEdits === o.id && (
                      <tr><td colSpan={11} style={{ background: "var(--bg, #f8fafc)" }}>
                        <b style={{ fontSize: 12 }}>Lịch sử sửa Số tiền:</b>
                        {o.edits.map((e, i) => (
                          <div key={i} style={{ fontSize: 12 }}>
                            {new Date(e.at).toLocaleString("vi")} — <b>{e.by || "?"}</b>: {e.old || "(trống)"} → {e.new || "(trống)"}
                          </div>
                        ))}
                      </td></tr>
                    )}
                  </React.Fragment>
                ))}
                {shown.length === 0 && <tr><td colSpan={11} className="muted" style={{ textAlign: "center", padding: 20 }}>Không có đơn nào khớp bộ lọc.</td></tr>}
              </tbody>
            </table>
          </div>
          <div className="muted" style={{ fontSize: 12, marginTop: 8 }}>
            <b>Số tiền vượt ngưỡng</b>: Số tiền &gt; Profit × {data.policy.capRatio}. <b>Thiếu profit</b>: không có Profit để đối chiếu (chưa review → chỉ tính 15.000đ). <b>Thiếu số tiền</b>: không nhập Số tiền → <b>0đ</b> (chọn "Khác…" để nhập giá trị nếu cần).{" "}
            <b>Nhiều dòng xử lý</b>: đơn có từ 2 dòng mua có số tiền. <b>Sửa số tiền sau khi chốt</b>: Số tiền bị sửa / thêm dòng mua sau lúc đơn lên Đã Up.{" "}
            Nếu Số tiền bị sửa sau khi đã duyệt, đơn tự quay về <b>chưa review</b>.
          </div>
        </>
      )}
    </div>
  );
}

// Lịch tháng để tick ngày nghỉ (mỗi ngày trừ 1 ca bữa đêm). Chủ nhật vốn không có ca → khóa.
function OffDaysPicker({ month, days, onSave, disabled, name }) {
  const [pos, setPos] = useState(null);                 // vị trí popup (fixed) — null = đóng
  const [sel, setSel] = useState(new Set());
  const ref = React.useRef(null);
  const y = +month.slice(0, 4), m = +month.slice(5, 7);
  const n = new Date(y, m, 0).getDate();
  const lead = (new Date(y, m - 1, 1).getDay() + 6) % 7;  // tuần bắt đầu Thứ 2
  const isSun = (d) => new Date(y, m - 1, d).getDay() === 0;

  useEffect(() => {
    if (!pos) return;
    const close = (e) => { if (ref.current && !ref.current.contains(e.target)) setPos(null); };
    const esc = (e) => e.key === "Escape" && setPos(null);
    const scroll = (e) => { if (!ref.current?.contains(e.target)) setPos(null); };   // popup fixed → đóng khi cuộn trang/bảng
    document.addEventListener("mousedown", close); document.addEventListener("keydown", esc);
    window.addEventListener("scroll", scroll, true);
    return () => { document.removeEventListener("mousedown", close); document.removeEventListener("keydown", esc); window.removeEventListener("scroll", scroll, true); };
  }, [pos]);

  function open(e) {
    const b = e.currentTarget.getBoundingClientRect();
    const W = 238, H = 290;
    setSel(new Set(days));
    setPos({ left: Math.max(8, Math.min(b.left, window.innerWidth - W - 8)), top: b.bottom + H > window.innerHeight ? Math.max(8, b.top - H - 4) : b.bottom + 4 });
  }
  const toggle = (d) => setSel((s) => { const t = new Set(s); t.has(d) ? t.delete(d) : t.add(d); return t; });
  const cells = [...Array(lead).fill(0), ...Array.from({ length: n }, (_, i) => i + 1)];

  return (
    <span ref={ref}>
      <button type="button" className="btn sm" disabled={disabled} onClick={(e) => (pos ? setPos(null) : open(e))}
        title={days.length ? "Ngày nghỉ: " + days.join(", ") : "Tick ngày nghỉ trên lịch"} style={{ whiteSpace: "nowrap" }}>
        📅 {days.length ? `Nghỉ ${days.length}` : "Ngày nghỉ"}
      </button>
      {pos && (
        <div className="card" style={{ position: "fixed", left: pos.left, top: pos.top, zIndex: 1000, width: 238, padding: 10, boxShadow: "0 6px 24px rgba(0,0,0,.18)", background: "var(--panel, #fff)" }}>
          <div style={{ fontWeight: 600, marginBottom: 6, fontSize: 13 }}>Ngày nghỉ · {name} · {m}/{y}</div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(7, 1fr)", gap: 3, fontSize: 12, textAlign: "center" }}>
            {["T2", "T3", "T4", "T5", "T6", "T7", "CN"].map((d) => <div key={d} className="muted" style={{ fontWeight: 600 }}>{d}</div>)}
            {cells.map((d, i) => {
              if (!d) return <div key={"e" + i} />;
              const sun = isSun(d), on = sel.has(d);
              return (
                <button key={d} type="button" disabled={sun} onClick={() => toggle(d)}
                  title={sun ? "Chủ nhật — không có ca" : on ? "Bỏ nghỉ" : "Đánh dấu nghỉ"}
                  style={{ padding: "5px 0", borderRadius: 5, cursor: sun ? "not-allowed" : "pointer", fontSize: 12,
                    border: "1px solid " + (on ? "var(--red, #d33)" : "rgba(127,127,127,.3)"),
                    background: on ? "var(--red, #d33)" : sun ? "rgba(127,127,127,.12)" : "transparent",
                    color: on ? "#fff" : sun ? "rgba(127,127,127,.6)" : "inherit", fontWeight: on ? 700 : 400 }}>{d}</button>
              );
            })}
          </div>
          <div className="muted" style={{ fontSize: 11, margin: "6px 0" }}>Đã chọn {sel.size} ngày → trừ {sel.size} ca. CN không có ca.</div>
          <div className="row" style={{ gap: 6, justifyContent: "flex-end" }}>
            {sel.size > 0 && <button type="button" className="btn sm" onClick={() => setSel(new Set())}>Bỏ hết</button>}
            <button type="button" className="btn sm" onClick={() => setPos(null)}>Hủy</button>
            <button type="button" className="btn sm primary" onClick={() => { onSave([...sel].sort((a, b) => a - b)); setPos(null); }}>Lưu</button>
          </div>
        </div>
      )}
    </span>
  );
}

function MoneyCell({ value, onSave, disabled, negative, width = 110, placeholder = "0", title }) {
  const [v, setV] = useState(value ? String(value) : "");
  useEffect(() => { setV(value ? String(value) : ""); }, [value]);
  const commit = () => {
    const n = Math.max(0, Number(String(v).replace(/[.,\s]/g, "")) || 0);
    if (n !== (value || 0)) onSave(n);
  };
  return (
    <input className="input" style={{ width, padding: "3px 6px", color: negative && value ? "var(--red)" : undefined }}
      value={v} placeholder={placeholder} title={title} disabled={disabled} inputMode="numeric"
      onChange={(e) => setV(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} />
  );
}
function TextCell({ value, onSave, disabled, width = 150, placeholder = "—", title }) {
  const [v, setV] = useState(value || "");
  useEffect(() => { setV(value || ""); }, [value]);
  return (
    <input className="input" style={{ width, padding: "3px 6px" }} value={v} disabled={disabled} placeholder={placeholder} title={title}
      onChange={(e) => setV(e.target.value)} onBlur={() => v !== (value || "") && onSave(v)}
      onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} />
  );
}

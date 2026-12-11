// ── Tổng kết lương nhân viên xử lý đơn (role Member — không gồm Leader) ─────────
// Theo "Bảng lương - Xử lý đơn TMĐT (Gửi nhân viên) - v2":
//   Lương cứng (bậc theo số đơn) + Hoa hồng lũy tiến kết hợp theo giá trị đơn
//   + Thưởng sản lượng + Phụ cấp đêm + Bữa đêm − Khấu trừ + Cộng thêm.
//   Thưởng xếp hạng KHÔNG tự cộng — Admin tự cộng qua ô "Cộng thêm" (bảng vẫn hiện hạng để tham khảo).
// Đơn thành công = đơn "Đã Up" có người nhận, thuộc THÁNG của đơn (period) — khớp Leaderboard.
// Giá trị đơn = tổng cột "Số tiền" (purchases.amount, USD) của đơn.
//
// Chống gian lận: "Số tiền" do NV tự nhập → đối chiếu với Profit (Lister/Admin nhập, NV không sửa được).
// Bình thường Số tiền ≈ 1,9 × Profit. Đơn bị gắn cờ chỉ được tính tới mức trần (Profit × capRatio)
// cho tới khi Admin review.

export const SALARY_POLICY = {
  fixedPerOrder: 15000,
  // Hoa hồng lũy tiến: [độ rộng khúc USD, đ/USD]
  tiers: [[100, 200], [100, 250], [100, 300], [100, 350], [Infinity, 400]],
  // Lương cứng: [số đơn tối thiểu, VND] — lấy bậc cao nhất thỏa
  base: [[0, 0], [100, 2000000], [200, 3000000], [300, 4000000]],
  // Thưởng sản lượng
  volume: [[0, 0], [300, 1000000], [400, 3000000], [500, 5000000], [700, 7000000], [1000, 9000000]],
  night: 1500000,
  meal: 50000,          // bữa đêm / ca — ca T2–T7 (không có ca đêm Chủ nhật)
  capRatio: 2.2,
  // Chế độ "Tính theo đơn" (NV riêng, vd D99): không lương cứng / thưởng SL / phụ cấp / bữa đêm,
  // mỗi đơn: dưới 100$ → 50k; từ 100$ trở lên → 100k cho mỗi 100$ trọn
  // (100–199 → 100k, 200–299 → 200k, 300–399 → 300k, … tính lên).
  perOrder: { under100: 50000, per100: 100000 },
};
export const PAY_MODES = { progressive: "Bảng lương chuẩn", perOrder: "Tính theo đơn" };

export const FLAG_LABELS = {
  over: "Số tiền vượt ngưỡng",
  noProfit: "Thiếu profit",
  multi: "Nhiều dòng xử lý",
  lateEdit: "Sửa số tiền sau khi chốt",
  noAmount: "Thiếu số tiền",
};

export function perOrderPay(usd) {
  const v = Math.max(0, Number(usd) || 0);
  const { under100, per100 } = SALARY_POLICY.perOrder;
  return v < 100 ? under100 : Math.floor(v / 100) * per100;
}
export function commissionFor(usd) {
  let rest = Math.max(0, Number(usd) || 0), c = SALARY_POLICY.fixedPerOrder;
  for (const [width, rate] of SALARY_POLICY.tiers) {
    const part = Math.min(rest, width);
    c += part * rate; rest -= part;
    if (rest <= 0) break;
  }
  return Math.round(c);
}
// Ngày trong tháng (1..n) mà ca đêm BẮT ĐẦU — bỏ Chủ nhật (ca 9pm CN không làm).
const isSunday = (month, d) => new Date(Date.UTC(+month.slice(0, 4), +month.slice(5, 7) - 1, d)).getUTCDay() === 0;
const daysIn = (month) => new Date(Date.UTC(+month.slice(0, 4), +month.slice(5, 7), 0)).getUTCDate();
export function workNights(month) {
  let n = 0; for (let d = 1; d <= daysIn(month); d++) if (!isSunday(month, d)) n++;
  return n;
}
// Ngày nghỉ Admin ghi: "5, 12", "20-22", "05/10", "5/10/2026", "2026-10-05" (phân tách bởi , ; hoặc khoảng trắng).
// Trả về các ngày hợp lệ thuộc tháng (bỏ trùng); ngày Chủ nhật không trừ vì vốn không có ca.
export function parseOffDays(text, month) {
  const n = daysIn(month), mm = +month.slice(5, 7), yy = +month.slice(0, 4);
  const days = new Set(), bad = [];
  for (const tok of String(text || "").split(/[,;\s]+/).filter(Boolean)) {
    let m;
    if ((m = tok.match(/^(\d{1,2})-(\d{1,2})$/))) {                       // khoảng 20-22
      const a = +m[1], b = +m[2];
      if (a >= 1 && b <= n && a <= b) { for (let d = a; d <= b; d++) days.add(d); continue; }
    } else if ((m = tok.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/))) {        // 2026-10-05
      if (+m[1] === yy && +m[2] === mm && +m[3] >= 1 && +m[3] <= n) { days.add(+m[3]); continue; }
    } else if ((m = tok.match(/^(\d{1,2})(?:\/(\d{1,2})(?:\/(\d{2,4}))?)?$/))) {   // 5 | 05/10 | 5/10/2026
      const d = +m[1], okM = !m[2] || +m[2] === mm, okY = !m[3] || +m[3] === yy || +m[3] === yy % 100;
      if (d >= 1 && d <= n && okM && okY) { days.add(d); continue; }
    }
    bad.push(tok);
  }
  const list = [...days].sort((a, b) => a - b);
  return { list, counted: list.filter((d) => !isSunday(month, d)), sundays: list.filter((d) => isSunday(month, d)), bad };
}
const step = (table, n) => table.reduce((v, [min, amt]) => (n >= min ? amt : v), 0);
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

export function registerSalaryRoutes(app, { db, getSetting, setSetting, requireAdmin }) {
  const policy = () => ({ ...SALARY_POLICY, capRatio: Number(getSetting("salaryCapRatio", SALARY_POLICY.capRatio)) || SALARY_POLICY.capRatio });

  function compute(month) {
    const pol = policy();
    const members = db.prepare("SELECT id, name, active FROM users WHERE role='Member'").all();
    const memberIds = new Set(members.map((m) => m.id));
    const ph = members.map(() => "?").join(",") || "''";
    const ids = members.map((m) => m.id);

    const orders = db.prepare(`
      SELECT o.id, o.order_no, o.claimed_by, o.profit, o.qty, o.store, o.finalized_at,
             COALESCE(SUM(p.amount), 0) AS amount,
             COALESCE(SUM(CASE WHEN p.amount > 0 THEN 1 ELSE 0 END), 0) AS rows_n,
             COALESCE(MAX(p.created_at), 0) AS last_row_at
      FROM orders o LEFT JOIN purchases p ON p.order_id = o.id
      WHERE o.master_status='Đã Up' AND o.period=? AND o.claimed_by IN (${ph})
      GROUP BY o.id`).all(month, ...ids);

    const failSet = new Set((getSetting("failCancelReasons", ["Lỗi xử lý (NV)"]) || []).map((s) => String(s).toLowerCase()));
    const cancels = db.prepare(`SELECT claimed_by, cancel_reason FROM orders
      WHERE master_status='Đã Cancel' AND period=? AND claimed_by IN (${ph})
        AND id NOT IN (SELECT order_id FROM salary_clawbacks WHERE from_period=?)`).all(month, ...ids, month);
    // Đơn tháng này đã bị cancel ngược SAU khi chốt lương → vẫn tính như cũ ở tháng này (theo ảnh chụp),
    // phần trừ nằm ở tháng bị trừ (to_period).
    const clawFrom = db.prepare("SELECT * FROM salary_clawbacks WHERE from_period=?").all(month);
    const clawTo = db.prepare("SELECT * FROM salary_clawbacks WHERE to_period=? ORDER BY created_at").all(month);

    // Sửa "Số tiền" sau lúc chốt (audit) — chỉ cho các đơn trong kỳ.
    const lateEdits = new Map();   // order_id -> [{at, by, old, new}]
    const allEdits = new Map();
    if (orders.length) {
      const finAt = new Map(orders.map((o) => [o.id, o.finalized_at || 0]));
      const oph = orders.map(() => "?").join(",");
      const edits = db.prepare(`SELECT order_id, old_value, new_value, user_name, created_at FROM audit_log
        WHERE entity='purchase' AND field='amount' AND COALESCE(undone,0)=0 AND order_id IN (${oph})
        ORDER BY created_at`).all(...orders.map((o) => o.id));
      for (const e of edits) {
        const rec = { at: e.created_at, by: e.user_name || "", old: e.old_value, new: e.new_value };
        (allEdits.get(e.order_id) || allEdits.set(e.order_id, []).get(e.order_id)).push(rec);
        const f = finAt.get(e.order_id);
        if (f && e.created_at > f) (lateEdits.get(e.order_id) || lateEdits.set(e.order_id, []).get(e.order_id)).push(rec);
      }
    }

    const reviews = new Map(db.prepare("SELECT * FROM salary_reviews").all().map((r) => [r.order_id, r]));
    const adjs = new Map(db.prepare("SELECT * FROM salary_adjustments WHERE period=?").all(month).map((a) => [a.user_id, a]));
    const nameOf = Object.fromEntries(members.map((m) => [m.id, m.name]));
    const modeOf = new Map(db.prepare("SELECT user_id, mode FROM salary_profiles").all().map((p) => [p.user_id, p.mode]));
    const isPerOrder = (id) => modeOf.get(id) === "perOrder";

    const by = {};
    const U = (id) => by[id] || (by[id] = { orders: 0, amount: 0, value: 0, commission: 0, cancels: 0, failCancels: 0, flagged: 0, pending: 0 });
    const flaggedOrders = [];

    for (const o of orders) {
      const amount = r2(o.amount), profit = Number(o.profit) || 0;
      const cap = profit > 0 ? r2(profit * pol.capRatio) : 0;
      const flags = [];
      if (amount <= 0) flags.push("noAmount");
      else if (profit <= 0) flags.push("noProfit");
      else if (amount > cap) flags.push("over");
      if (o.rows_n > 1) flags.push("multi");
      if (lateEdits.has(o.id) || (o.finalized_at && o.last_row_at > o.finalized_at)) flags.push("lateEdit");

      let rv = reviews.get(o.id);
      if (rv && Math.abs((rv.amount_at || 0) - amount) > 0.005) rv = null;   // số tiền đổi sau khi duyệt → duyệt lại
      const capped = Math.min(amount, cap);
      let value;
      if (rv) value = rv.decision === "approve" ? amount : rv.decision === "custom" ? Math.max(0, Number(rv.value) || 0) : capped;
      else value = flags.length ? capped : amount;
      value = r2(value);

      const perOrder = isPerOrder(o.claimed_by);
      const payFor = (v) => (perOrder ? perOrderPay(v) : commissionFor(v));
      // Không nhập Số tiền → 0đ (kể cả phần cố định), trừ khi Admin review nhập giá trị khác.
      const noAmount = amount <= 0;
      const commission = noAmount && rv?.decision !== "custom" ? 0 : payFor(value);
      const u = U(o.claimed_by);
      u.orders++; u.amount += amount; u.value += value; u.commission += commission;
      if (flags.length) {
        u.flagged++; if (!rv) u.pending++;
        flaggedOrders.push({
          id: o.id, orderNo: o.order_no || o.id, store: o.store || "", userId: o.claimed_by, userName: nameOf[o.claimed_by] || "—",
          profit: r2(profit), amount, rows: o.rows_n, qty: o.qty || "", ratio: profit > 0 ? r2(amount / profit) : null,
          cap, value, commission, fullCommission: noAmount ? 0 : payFor(amount), flags,
          review: rv ? { decision: rv.decision, value: rv.value, note: rv.note, by: rv.by_name, at: rv.at } : null,
          staleReview: !rv && reviews.has(o.id),
          edits: allEdits.get(o.id) || [],
        });
      }
    }
    for (const c of clawFrom) {
      if (!memberIds.has(c.user_id)) continue;
      const u = U(c.user_id); u.orders++; u.amount += c.amount; u.value += c.value; u.commission += c.commission;
    }
    const clawBy = {};
    for (const c of clawTo) (clawBy[c.user_id] || (clawBy[c.user_id] = [])).push({
      orderId: c.order_id, orderNo: c.order_no || c.order_id, store: c.store, fromPeriod: c.from_period,
      amount: c.amount, value: c.value, commission: c.commission, newStatus: c.new_status, reason: c.reason, by: c.by_name, at: c.created_at });
    for (const id of Object.keys(clawBy)) if (memberIds.has(id)) U(id);
    for (const c of cancels) {
      const u = U(c.claimed_by); u.cancels++;
      if (c.cancel_reason && failSet.has(String(c.cancel_reason).toLowerCase())) u.failCancels++;
    }

    // Hạng (chỉ để tham khảo): theo số đơn thành công (hòa → fail rate thấp hơn → hoa hồng cao hơn).
    const ranked = Object.entries(by).filter(([, u]) => u.orders > 0)
      .sort(([, a], [, b]) => b.orders - a.orders || a.failCancels - b.failCancels || b.commission - a.commission)
      .map(([id]) => id);

    const nights = workNights(month);
    const rows = members
      .filter((m) => m.active || by[m.id])
      .map((m) => {
        const u = by[m.id] || U(m.id);
        const a = adjs.get(m.id) || {};
        const rank = ranked.indexOf(m.id) + 1;
        const perOrder = isPerOrder(m.id);
        const base = perOrder ? 0 : step(pol.base, u.orders);
        const volume = perOrder ? 0 : step(pol.volume, u.orders);
        // Phụ cấp đêm: mặc định có nếu trong kỳ có đơn (NV "Tính theo đơn" mặc định không có);
        // Admin tick / bỏ tick để đổi.
        const noNight = a.no_night != null ? !!a.no_night : (perOrder || u.orders === 0);
        const night = noNight ? 0 : pol.night;
        const deduct = Number(a.deduct) || 0, extra = Number(a.extra) || 0;
        const clawList = clawBy[m.id] || [];
        const clawback = clawList.reduce((s, c) => s + (c.commission || 0), 0);   // trừ hoa hồng đơn tháng trước bị cancel ngược
        // Bữa đêm: số ca = đêm T2–T7 của tháng − ngày nghỉ + ca làm thêm. NV không có đơn & chưa nhập gì → 0.
        const off = parseOffDays(a.off_days, month);
        const extraDays = Math.max(0, Number(a.extra_days) || 0);
        const hasMealInput = !!(a.off_days || extraDays);
        const mealDays = perOrder || (u.orders === 0 && !hasMealInput) ? 0 : Math.max(0, nights - off.counted.length + extraDays);
        const meal = mealDays * pol.meal;
        const handled = u.orders + u.cancels;
        return {
          id: m.id, name: m.name, active: !!m.active, rank: rank || null, payMode: perOrder ? "perOrder" : "progressive",
          orders: u.orders, cancels: u.cancels, failCancels: u.failCancels,
          failRate: handled ? r2((100 * u.failCancels) / handled) : 0,
          amount: r2(u.amount), value: r2(u.value), avgValue: u.orders ? r2(u.value / u.orders) : 0,
          commission: Math.round(u.commission), base, volume, night, noNight, deduct, extra, note: a.note || "",
          offDaysText: a.off_days || "", offDays: off.counted, offSundays: off.sundays, offBad: off.bad,
          extraDays, mealDays, meal,
          flagged: u.flagged, pending: u.pending, clawback, clawList,
          total: Math.round(base + u.commission + volume + night + meal + extra - deduct - clawback),
        };
      })
      .sort((a, b) => (a.rank || 1e9) - (b.rank || 1e9) || a.name.localeCompare(b.name));

    flaggedOrders.sort((a, b) => (a.review ? 1 : 0) - (b.review ? 1 : 0) || (b.amount - b.cap) - (a.amount - a.cap));
    const sum = (k) => rows.reduce((s, r) => s + (r[k] || 0), 0);
    return {
      month, workNights: nights, payModes: PAY_MODES, policy: { ...pol, tiers: pol.tiers.map(([w, r]) => [w === Infinity ? null : w, r]) }, flagLabels: FLAG_LABELS,
      rows, flaggedOrders,
      totals: { orders: sum("orders"), commission: sum("commission"), meal: sum("meal"), clawback: sum("clawback"), total: sum("total"), pending: sum("pending"), flagged: sum("flagged") },
    };
  }

  app.get("/api/salary", requireAdmin, (req, res) => {
    const month = String(req.query.month || getSetting("activeMonth", "")).trim();
    if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ error: "Tháng không hợp lệ" });
    res.json(compute(month));
  });

  app.put("/api/salary/adjust", requireAdmin, (req, res) => {
    const { month, userId, noNight, deduct, extra, note, offDays, extraDays } = req.body || {};
    if (!/^\d{4}-\d{2}$/.test(String(month || "")) || !userId) return res.status(400).json({ error: "Thiếu tháng / nhân viên" });
    const cur = db.prepare("SELECT * FROM salary_adjustments WHERE period=? AND user_id=?").get(month, userId) || {};
    const num = (v, d) => (v == null ? d : Math.max(0, Number(v) || 0));
    db.prepare(`INSERT INTO salary_adjustments (period,user_id,no_night,deduct,extra,note,off_days,extra_days,updated_by,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(period,user_id) DO UPDATE SET
      no_night=excluded.no_night, deduct=excluded.deduct, extra=excluded.extra, note=excluded.note,
      off_days=excluded.off_days, extra_days=excluded.extra_days,
      updated_by=excluded.updated_by, updated_at=excluded.updated_at`)
      .run(month, userId,
        noNight == null ? (cur.no_night ?? null) : (noNight ? 1 : 0),
        num(deduct, cur.deduct || 0), num(extra, cur.extra || 0),
        note == null ? (cur.note || "") : String(note).slice(0, 500),
        offDays == null ? (cur.off_days || "") : String(offDays).slice(0, 300),
        extraDays == null ? (cur.extra_days || 0) : Math.min(31, Math.round(num(extraDays, 0))),
        req.user.name, Date.now());
    res.json({ ok: true });
  });

  const amountOf = db.prepare("SELECT COALESCE(SUM(amount),0) a FROM purchases WHERE order_id=?");
  const upsertReview = db.prepare(`INSERT INTO salary_reviews (order_id,decision,value,amount_at,note,by_name,at) VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(order_id) DO UPDATE SET decision=excluded.decision, value=excluded.value, amount_at=excluded.amount_at,
    note=excluded.note, by_name=excluded.by_name, at=excluded.at`);
  const delReview = db.prepare("DELETE FROM salary_reviews WHERE order_id=?");
  function saveReview(orderId, decision, value, note, byName) {
    if (decision === "clear") { delReview.run(orderId); return; }
    upsertReview.run(orderId, decision, decision === "custom" ? Math.max(0, Number(value) || 0) : 0,
      r2(amountOf.get(orderId).a), String(note || "").slice(0, 500), byName, Date.now());
  }
  const DECISIONS = ["approve", "cap", "custom", "clear"];

  app.put("/api/salary/review", requireAdmin, (req, res) => {
    const { orderId, decision, value, note } = req.body || {};
    if (!orderId) return res.status(400).json({ error: "Thiếu mã đơn" });
    if (!DECISIONS.includes(decision)) return res.status(400).json({ error: "Quyết định không hợp lệ" });
    saveReview(String(orderId), decision, value, note, req.user.name);
    res.json({ ok: true });
  });

  // Duyệt hàng loạt (vd mọi đơn "Thiếu profit" của 1 NV sau khi đã kiểm tra).
  app.put("/api/salary/review-bulk", requireAdmin, (req, res) => {
    const { orderIds, decision, note } = req.body || {};
    if (!Array.isArray(orderIds) || !orderIds.length) return res.status(400).json({ error: "Chưa chọn đơn" });
    if (!["approve", "cap", "clear"].includes(decision)) return res.status(400).json({ error: "Quyết định không hợp lệ" });
    db.transaction(() => { for (const id of orderIds.slice(0, 2000)) saveReview(String(id), decision, 0, note, req.user.name); })();
    res.json({ ok: true, count: Math.min(orderIds.length, 2000) });
  });

  app.put("/api/salary/mode", requireAdmin, (req, res) => {
    const { userId, mode } = req.body || {};
    if (!userId || !PAY_MODES[mode]) return res.status(400).json({ error: "Thiếu nhân viên / cách tính không hợp lệ" });
    if (!db.prepare("SELECT 1 FROM users WHERE id=? AND role='Member'").get(userId)) return res.status(404).json({ error: "Không tìm thấy nhân viên" });
    db.prepare(`INSERT INTO salary_profiles (user_id,mode,updated_by,updated_at) VALUES (?,?,?,?)
      ON CONFLICT(user_id) DO UPDATE SET mode=excluded.mode, updated_by=excluded.updated_by, updated_at=excluded.updated_at`)
      .run(userId, mode, req.user.name, Date.now());
    res.json({ ok: true });
  });

  app.put("/api/salary/config", requireAdmin, (req, res) => {
    const r = Number(req.body?.capRatio);
    if (!(r >= 1 && r <= 10)) return res.status(400).json({ error: "Hệ số trần phải từ 1 đến 10" });
    setSetting("salaryCapRatio", r);
    res.json({ ok: true, capRatio: r });
  });

  // ── Đơn cancel ngược: gọi TRƯỚC khi đổi master_status của đơn ──
  // Đơn thuộc tháng ĐÃ CHỐT (period < tháng đang hoạt động) đang "Đã Up" mà bị đổi sang trạng thái khác
  // → chụp lại hoa hồng đã tính (đúng như bảng lương tháng đó) và trừ ở tháng đang hoạt động.
  // Đổi lại "Đã Up" khi đơn vẫn ở tháng cũ (bấm nhầm) → bỏ khoản trừ.
  const oneOrder = db.prepare(`SELECT o.id, o.order_no, o.store, o.claimed_by, o.profit, o.finalized_at, o.period,
      COALESCE(SUM(p.amount),0) AS amount, COALESCE(SUM(CASE WHEN p.amount>0 THEN 1 ELSE 0 END),0) AS rows_n,
      COALESCE(MAX(p.created_at),0) AS last_row_at
    FROM orders o LEFT JOIN purchases p ON p.order_id=o.id WHERE o.id=? GROUP BY o.id`);
  function orderPaySnapshot(orderId) {
    const o = oneOrder.get(orderId); if (!o) return null;
    const pol = policy();
    const amount = r2(o.amount), profit = Number(o.profit) || 0;
    const cap = profit > 0 ? r2(profit * pol.capRatio) : 0;
    const lateEdit = !!db.prepare("SELECT 1 FROM audit_log WHERE entity='purchase' AND field='amount' AND COALESCE(undone,0)=0 AND order_id=? AND created_at>? LIMIT 1").get(o.id, o.finalized_at || 9e15)
      || (o.finalized_at && o.last_row_at > o.finalized_at);
    const flagged = amount <= 0 || profit <= 0 || amount > cap || o.rows_n > 1 || lateEdit;
    let rv = db.prepare("SELECT * FROM salary_reviews WHERE order_id=?").get(o.id);
    if (rv && Math.abs((rv.amount_at || 0) - amount) > 0.005) rv = null;
    const capped = Math.min(amount, cap);
    let value = rv ? (rv.decision === "approve" ? amount : rv.decision === "custom" ? Math.max(0, Number(rv.value) || 0) : capped) : (flagged ? capped : amount);
    value = r2(value);
    const perOrder = (db.prepare("SELECT mode FROM salary_profiles WHERE user_id=?").get(o.claimed_by) || {}).mode === "perOrder";
    const commission = amount <= 0 && rv?.decision !== "custom" ? 0 : (perOrder ? perOrderPay(value) : commissionFor(value));
    return { o, amount, value, commission };
  }
  function onMasterStatusChange(order, newStatus, byName, reason = "") {
    try {
      if (!order || newStatus === order.master_status) return;
      const active = getSetting("activeMonth", "");
      const existing = db.prepare("SELECT * FROM salary_clawbacks WHERE order_id=?").get(order.id);
      if (newStatus === "Đã Up") {
        // Bấm nhầm rồi trả lại Đã Up ở đúng tháng cũ → bỏ khoản trừ.
        if (existing && order.period === existing.from_period) db.prepare("DELETE FROM salary_clawbacks WHERE order_id=?").run(order.id);
        return;
      }
      if (order.master_status !== "Đã Up" || existing) return;
      if (!active || !order.period || order.period >= active) return;            // chỉ đơn của tháng đã chốt
      if (!order.claimed_by || !db.prepare("SELECT 1 FROM users WHERE id=? AND role='Member'").get(order.claimed_by)) return;
      const snap = orderPaySnapshot(order.id); if (!snap) return;
      const u = db.prepare("SELECT name FROM users WHERE id=?").get(order.claimed_by) || {};
      db.prepare(`INSERT INTO salary_clawbacks (order_id,user_id,user_name,order_no,store,from_period,to_period,amount,value,commission,new_status,reason,by_name,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(order.id, order.claimed_by, u.name || "", order.order_no || order.id, order.store || "",
        order.period, active, snap.amount, snap.value, snap.commission, String(newStatus || ""), String(reason || ""), byName || "", Date.now());
    } catch (e) { console.error("salary clawback", e); }
  }

  return { compute, onMasterStatusChange };
}

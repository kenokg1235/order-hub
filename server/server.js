// ─────────────────────────────────────────────────────────────────────────────
// Order Hub API server (Express + SQLite).
// Phase 1: auth, users, teams, settings. Later phases add orders/cards/notify.
// In production it also serves the built client from /dist.
// ─────────────────────────────────────────────────────────────────────────────
import dns from "node:dns";
// Ưu tiên IPv4 khi phân giải tên miền — VPS có IPv6 lỗi khiến Node fetch tới api.telegram.org
// báo "fetch failed" dù curl (tự fallback IPv4) vẫn chạy được. Phải đặt TRƯỚC mọi kết nối mạng.
try { dns.setDefaultResultOrder("ipv4first"); } catch {}
import express from "express";
import compression from "compression";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import { fileURLToPath } from "url";
import path from "path";
import fs from "fs";
import { monitorEventLoopDelay } from "perf_hooks";
import db from "./db.js";
import { fetchEbayImage } from "./ebayImage.js";
import { isEncrypted } from "./cardCrypto.js";
// MÔ HÌNH LAN: client mã hóa/giải mã thẻ (khóa ở LAN văn phòng). VPS KHÔNG giữ khóa — chỉ LƯU & TRẢ
// ciphertext. Chặn giá trị thẻ KHÔNG mã hóa để số thật không bao giờ chạm VPS.
const plaintextCard = (b) => { const v = String((b && b.card) || "").trim(); return v !== "" && !isEncrypted(v); };
import {
  newId, createSession, destroySession, userFromReq,
  publicUser, requireAuth, requireAdmin, allowedStores,
} from "./auth.js";
import { registerSalaryRoutes } from "./salary.js";
import { US_STATES, stateFromZip, readStateZip, stateZipText, expandStateZip, fixStateByZip, stateName } from "./us-states.js";
import { deadlineDate } from "./deadline.js";
import { zipMiles } from "./zip-distance.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Nạp biến môi trường từ ~/order-hub/.env (nếu có) — để ORDERHUB_CARD_KEY tồn tại qua
// restart/deploy mà KHÔNG nằm trong code/git. Không cần thư viện ngoài.
try {
  const envPath = path.join(__dirname, "..", ".env");
  if (fs.existsSync(envPath)) for (const line of fs.readFileSync(envPath, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
} catch {}

const app = express();
// VPS 1 nhân: nén mức 1 (nhanh ~3-4x so với mặc định 6, payload chỉ lớn hơn chút)
// → giảm CPU tranh với truy vấn DB khi đông người. threshold 1KB: delta nhỏ không nén.
app.use(compression({ level: 1, threshold: 1024 }));   // nén gzip cho JSON API + file tĩnh
app.use(express.json({ limit: "12mb" }));  // đủ cho ảnh deli dán vào (đã nén phía client)

// Log request CHẬM (>150ms) + BẮT THỦ PHẠM chặn event-loop (>1s) khi cả team trắng màn.
//   pm2 logs orderhub | grep SLOW      → request chậm
//   pm2 logs orderhub | grep BLOCK     → thao tác chặn loop (cả hệ thống đứng) — kèm nhân viên nào
app.use((req, res, next) => {
  const t0 = Date.now();
  res.on("finish", () => {
    const ms = Date.now() - t0;
    if (ms < 150) return;
    const who = req.user ? `${req.user.name}/${req.user.role}` : "?";
    const sz = req.headers["content-length"] ? ` body=${req.headers["content-length"]}B` : "";
    // >1s = đủ để chặn loop → cả team có thể trắng màn trong lúc này. Đánh dấu BLOCK để dễ tìm.
    const tag = ms >= 1000 ? `BLOCK ${ms}ms` : `SLOW ${ms}ms`;
    console.log(`[${tag}] ${req.method} ${req.originalUrl} — ${who}${sz}`);
  });
  next();
});
// Bộ đo độ trễ event-loop: nếu loop bị kẹt > 1s (do thao tác đồng bộ nặng ở đâu đó, kể cả tác vụ
// nền), log ra để biết server từng đứng hình — đối chiếu với [BLOCK] ngay trước đó để tìm nguyên nhân.
try {
  const h = monitorEventLoopDelay({ resolution: 50 });
  h.enable();
  setInterval(() => {
    const maxMs = h.max / 1e6;
    if (maxMs >= 1000) console.log(`[EVLOOP] loop bị kẹt tới ${Math.round(maxMs)}ms trong 10s qua → cả team có thể đã trắng màn`);
    h.reset();
  }, 10000);
} catch {}

// Thư mục lưu ảnh deli (upload) — phục vụ tĩnh, tồn tại qua các lần deploy (ngoài git).
const uploadsDir = path.join(__dirname, "uploads");
const deliDir = path.join(uploadsDir, "deli");
try { fs.mkdirSync(deliDir, { recursive: true }); } catch {}
const taskDir = path.join(uploadsDir, "task");
try { fs.mkdirSync(taskDir, { recursive: true }); } catch {}
app.use("/uploads", express.static(uploadsDir, { maxAge: "7d" }));

const PORT = process.env.PORT || 4000;

// ── Auth ────────────────────────────────────────────────────────────────────
app.post("/api/auth/login", (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  const password = String(req.body.password || "");
  const u = db.prepare("SELECT * FROM users WHERE email=?").get(email);
  if (!u || !u.active) return res.status(401).json({ error: "Email hoặc mật khẩu sai" });
  if (!bcrypt.compareSync(password, u.password))
    return res.status(401).json({ error: "Email hoặc mật khẩu sai" });
  const ip = String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "").split(",")[0].trim();
  const token = createSession(u.id, { ua: req.headers["user-agent"], ip });
  res.json({ token, user: publicUser(u) });
});

app.post("/api/auth/logout", requireAuth, (req, res) => {
  const h = req.headers.authorization || "";
  destroySession(h.startsWith("Bearer ") ? h.slice(7) : "");
  res.json({ ok: true });
});

app.get("/api/auth/me", (req, res) => {
  const u = userFromReq(req);
  if (!u) return res.status(401).json({ error: "Chưa đăng nhập" });
  res.json({ user: u });
});

// ── Users (Admin) ─────────────────────────────────────────────────────────────
app.get("/api/users", requireAdmin, (req, res) => {
  const rows = db.prepare("SELECT * FROM users ORDER BY created_at").all();
  res.json({ users: rows.map(publicUser) });
});

const ORDER_SCOPES = ["all", "store", "own"];
app.post("/api/users", requireAdmin, (req, res) => {
  const { name, email, password, role, teamIds, storeNames, canBuyCard, canMaster, canCardStock, orderScope, mutedTeams } = req.body || {};
  const mail = String(email || "").trim().toLowerCase();
  if (!name || !mail || !password) return res.status(400).json({ error: "Thiếu tên / email / mật khẩu" });
  const dup = db.prepare("SELECT 1 FROM users WHERE email=?").get(mail);
  if (dup) return res.status(409).json({ error: "Email đã tồn tại" });
  const id = newId("u");
  db.prepare(`INSERT INTO users (id,name,email,password,role,team_ids,store_names,muted_teams,can_buy_card,can_master,can_card_stock,order_scope,active,created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,1,?)`)
    .run(id, name, mail, bcrypt.hashSync(String(password), 10),
         role || "Member", JSON.stringify(teamIds || []), JSON.stringify(storeNames || []),
         JSON.stringify(mutedTeams || []), (role === "Buyer" || canBuyCard) ? 1 : 0, canMaster ? 1 : 0, canCardStock ? 1 : 0, ORDER_SCOPES.includes(orderScope) ? orderScope : "all", Date.now());
  res.json({ user: publicUser(db.prepare("SELECT * FROM users WHERE id=?").get(id)) });
});

app.put("/api/users/:id", requireAdmin, (req, res) => {
  const u = db.prepare("SELECT * FROM users WHERE id=?").get(req.params.id);
  if (!u) return res.status(404).json({ error: "Không tìm thấy user" });
  const { name, role, teamIds, storeNames, canBuyCard, canMaster, canCardStock, orderScope, active, password, mutedTeams } = req.body || {};
  db.prepare(`UPDATE users SET name=?, role=?, team_ids=?, store_names=?, muted_teams=?, can_buy_card=?, can_master=?, can_card_stock=?, order_scope=?, active=?,
              password=COALESCE(?, password) WHERE id=?`)
    .run(name ?? u.name, role ?? u.role, JSON.stringify(teamIds ?? JSON.parse(u.team_ids)),
         JSON.stringify(storeNames ?? JSON.parse(u.store_names || "[]")),
         JSON.stringify(mutedTeams ?? JSON.parse(u.muted_teams || "[]")),
         (role ?? u.role) === "Buyer" ? 1 : (canBuyCard != null ? (canBuyCard ? 1 : 0) : u.can_buy_card),
         canMaster != null ? (canMaster ? 1 : 0) : u.can_master,
         canCardStock != null ? (canCardStock ? 1 : 0) : u.can_card_stock,
         ORDER_SCOPES.includes(orderScope) ? orderScope : u.order_scope,
         active != null ? (active ? 1 : 0) : u.active,
         password ? bcrypt.hashSync(String(password), 10) : null, u.id);
  // Đổi mật khẩu → hủy mọi phiên đang đăng nhập của user đó (buộc đăng nhập lại bằng mật khẩu mới).
  if (password) db.prepare("DELETE FROM sessions WHERE user_id=?").run(u.id);
  res.json({ user: publicUser(db.prepare("SELECT * FROM users WHERE id=?").get(u.id)) });
});

app.delete("/api/users/:id", requireAdmin, (req, res) => {
  if (req.params.id === "u-admin") return res.status(400).json({ error: "Không thể xóa Admin gốc" });
  db.prepare("DELETE FROM users WHERE id=?").run(req.params.id);
  db.prepare("DELETE FROM sessions WHERE user_id=?").run(req.params.id);
  res.json({ ok: true });
});
// Mô tả thiết bị ngắn gọn từ user-agent (để hiển thị phiên đăng nhập).
function deviceLabel(ua) {
  ua = String(ua || "");
  if (!ua) return "Không rõ";
  const os = /Windows/i.test(ua) ? "Windows" : /iPhone|iPad|iOS/i.test(ua) ? "iOS" : /Android/i.test(ua) ? "Android"
    : /Mac OS X|Macintosh/i.test(ua) ? "macOS" : /Linux/i.test(ua) ? "Linux" : "";
  const br = /Edg\//i.test(ua) ? "Edge" : /OPR\/|Opera/i.test(ua) ? "Opera" : /Chrome\//i.test(ua) ? "Chrome"
    : /Firefox\//i.test(ua) ? "Firefox" : /Safari\//i.test(ua) ? "Safari" : "";
  return [br, os].filter(Boolean).join(" · ") || "Không rõ";
}
// Xem các phiên đăng nhập của 1 tài khoản (Admin).
app.get("/api/users/:id/sessions", requireAdmin, (req, res) => {
  const curToken = (req.headers.authorization || "").replace(/^Bearer /, "");
  const rows = db.prepare("SELECT token, sid, created_at, last_seen, ip, user_agent FROM sessions WHERE user_id=? ORDER BY last_seen DESC, created_at DESC").all(req.params.id);
  res.json({ sessions: rows.map((s) => ({ sid: s.sid || "", device: deviceLabel(s.user_agent), ip: s.ip || "", createdAt: s.created_at, lastSeen: s.last_seen || s.created_at, current: s.token === curToken })) });
});
// Thu hồi 1 phiên (theo sid) hoặc TẤT CẢ phiên của tài khoản → buộc đăng xuất.
app.delete("/api/users/:id/sessions", requireAdmin, (req, res) => {
  const sid = String((req.body && req.body.sid) || "").trim();
  if (sid) db.prepare("DELETE FROM sessions WHERE user_id=? AND sid=?").run(req.params.id, sid);
  else db.prepare("DELETE FROM sessions WHERE user_id=?").run(req.params.id);
  res.json({ ok: true });
});

// ── Teams ─────────────────────────────────────────────────────────────────────
app.get("/api/teams", requireAuth, (req, res) => {
  res.json({ teams: db.prepare("SELECT * FROM teams ORDER BY created_at").all() });
});

app.post("/api/teams", requireAdmin, (req, res) => {
  const name = String(req.body.name || "").trim();
  if (!name) return res.status(400).json({ error: "Thiếu tên team" });
  const id = newId("team");
  db.prepare("INSERT INTO teams (id,name,created_at) VALUES (?,?,?)").run(id, name, Date.now());
  res.json({ team: db.prepare("SELECT * FROM teams WHERE id=?").get(id) });
});

app.put("/api/teams/:id", requireAdmin, (req, res) => {
  const name = String(req.body.name || "").trim();
  db.prepare("UPDATE teams SET name=? WHERE id=?").run(name, req.params.id);
  res.json({ team: db.prepare("SELECT * FROM teams WHERE id=?").get(req.params.id) });
});

app.delete("/api/teams/:id", requireAdmin, (req, res) => {
  db.prepare("DELETE FROM teams WHERE id=?").run(req.params.id);
  res.json({ ok: true });
});

// ── Settings (configurable status lists, telegram) ─────────────────────────────
app.get("/api/settings", requireAuth, (req, res) => {
  const rows = db.prepare("SELECT key,value FROM settings").all();
  const out = {};
  for (const r of rows) out[r.key] = JSON.parse(r.value);
  res.json({ settings: out });
});

app.put("/api/settings/:key", requireAdmin, (req, res) => {
  db.prepare("INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .run(req.params.key, JSON.stringify(req.body.value));
  res.json({ ok: true });
});

// ── Kill-switch khóa thẻ: tắt key → ẩn thẻ MỌI phiên ngay ──────────────────────
// cardLockSeq là SỐ ĐẾM (không bí mật, không chứa khóa). Mọi trình duyệt poll; thấy seq tăng
// so với lúc mở khóa → xóa khóa khỏi RAM → thẻ khóa lại ngay (cả phiên văn phòng lẫn từ xa).
const lockSeq = () => { const r = db.prepare("SELECT value FROM settings WHERE key='cardLockSeq'").get(); return r ? JSON.parse(r.value) : 0; };
app.get("/api/cards/lock-seq", requireAuth, (req, res) => res.json({ seq: lockSeq() }));
app.post("/api/cards/lock-now", requireAdmin, (req, res) => {
  // Admin bấm "ẩn thẻ mọi nơi", HOẶC phiên admin ở văn phòng phát hiện keyserver tắt → tự tăng.
  const seq = lockSeq() + 1;
  db.prepare("INSERT INTO settings (key,value) VALUES ('cardLockSeq',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(seq));
  res.json({ seq });
});

// ── Stores ────────────────────────────────────────────────────────────────────
const ensureStore = (name) => {
  if (name && !db.prepare("SELECT 1 FROM stores WHERE name=?").get(name))
    db.prepare("INSERT INTO stores (name,created_at) VALUES (?,?)").run(name, Date.now());
};
function canTouchStore(user, store) {
  if (user.role === "Admin") return true;
  if (user.role === "Lister") return (user.storeNames || []).includes(store);
  return false;
}
// Lister tự thêm store cho chính mình khi nhập liệu (import/đơn/payout).
// Chỉ cho tạo store MỚI (chưa tồn tại) → tránh chiếm store đã có của người khác.
function ensureStoreForUser(user, store) {
  if (canTouchStore(user, store)) return true;
  if (user.role !== "Lister" || !store) return false;
  if (db.prepare("SELECT 1 FROM stores WHERE name=?").get(store)) return false;   // store đã tồn tại → cần Admin gán
  db.prepare("INSERT INTO stores (name,created_at) VALUES (?,?)").run(store, Date.now());
  const row = db.prepare("SELECT store_names FROM users WHERE id=?").get(user.id);
  const list = JSON.parse(row?.store_names || "[]");
  if (!list.includes(store)) { list.push(store); db.prepare("UPDATE users SET store_names=? WHERE id=?").run(JSON.stringify(list), user.id); }
  user.storeNames = list;   // cập nhật cho request hiện tại
  return true;
}
// Ai được sửa ô trên Sheet Tổng: Admin/Lister (store) + Leader được cấp quyền Sheet Tổng.
const canEditMasterOrder = (user, o) => (canTouchStore(user, o.store) && canSeeOrder(user, o)) || (user.role === "Leader" && user.canMaster);
// Phạm vi xem đơn của Lister (orderScope): all = mọi store; store = store được giao; own = đơn chính mình list.
// o có thể là dòng DB (listed_by) hoặc orderOut (listedBy).
function canSeeOrder(user, o) {
  if (user.role !== "Lister") return true;
  if (user.orderScope === "own") return (o.listed_by ?? o.listedBy) === user.id;
  if (user.orderScope === "store") return (user.storeNames || []).includes(o.store);
  return true;
}

app.get("/api/stores", requireAuth, (req, res) => {
  res.json({ stores: db.prepare("SELECT name FROM stores ORDER BY name").all().map((s) => s.name) });
});
app.post("/api/stores", requireAdmin, (req, res) => {
  const name = String(req.body.name || "").trim();
  if (!name) return res.status(400).json({ error: "Thiếu tên store" });
  ensureStore(name);
  res.json({ ok: true });
});
app.delete("/api/stores/:name", requireAdmin, (req, res) => {
  db.prepare("DELETE FROM stores WHERE name=?").run(req.params.name);
  res.json({ ok: true });
});
// Đổi tên store — cập nhật đồng bộ mọi nơi tham chiếu (orders, payouts, store_names của user).
app.put("/api/stores/:name", requireAdmin, (req, res) => {
  const oldName = String(req.params.name || "").trim();
  const newName = String(req.body.newName || "").trim();
  if (!oldName || !newName) return res.status(400).json({ error: "Thiếu tên store" });
  if (oldName === newName) return res.json({ ok: true });
  if (!db.prepare("SELECT 1 FROM stores WHERE name=?").get(oldName)) return res.status(404).json({ error: "Không tìm thấy store" });
  if (db.prepare("SELECT 1 FROM stores WHERE name=?").get(newName)) return res.status(409).json({ error: "Tên store mới đã tồn tại" });
  db.transaction(() => {
    db.prepare("UPDATE stores SET name=? WHERE name=?").run(newName, oldName);
    db.prepare("UPDATE orders SET store=? WHERE store=?").run(newName, oldName);
    db.prepare("UPDATE payouts SET store=? WHERE store=?").run(newName, oldName);
    const upd = db.prepare("UPDATE users SET store_names=? WHERE id=?");
    for (const u of db.prepare("SELECT id, store_names FROM users").all()) {
      const list = JSON.parse(u.store_names || "[]");
      if (list.includes(oldName)) upd.run(JSON.stringify(list.map((s) => s === oldName ? newName : s)), u.id);
    }
  })();
  res.json({ ok: true });
});
// Chi tiết store kèm trạng thái acc + ghi chú. Admin: tất cả; Lister: store của mình.
app.get("/api/stores/detail", requireAuth, (req, res) => {
  const stores = allowedStores(req.user);   // null = tất cả
  let rows;
  if (stores === null) rows = db.prepare("SELECT name, status, note, died_at, created_at FROM stores ORDER BY name").all();
  else if (!stores.length) rows = [];
  else { const ph = stores.map(() => "?").join(","); rows = db.prepare(`SELECT name, status, note, died_at, created_at FROM stores WHERE name IN (${ph}) ORDER BY name`).all(...stores); }
  // Nhân viên quản lý = nhân viên Listing đang hoạt động được cấp store đó.
  const mgr = {};
  for (const u of db.prepare("SELECT id, name, store_names FROM users WHERE role='Lister' AND active=1 ORDER BY name").all())
    for (const st of JSON.parse(u.store_names || "[]")) (mgr[st] || (mgr[st] = [])).push({ id: u.id, name: u.name });
  res.json({ stores: rows.map((s) => ({ name: s.name, status: s.status || "active", note: s.note || "", diedAt: s.died_at || "", createdAt: s.created_at, managers: mgr[s.name] || [] })) });
});
// Cập nhật trạng thái acc + ghi chú (vd đánh dấu die kèm ngày die). Lister sửa store của mình.
app.put("/api/stores/:name/status", requireAuth, (req, res) => {
  const name = String(req.params.name || "").trim();
  if (!db.prepare("SELECT 1 FROM stores WHERE name=?").get(name)) return res.status(404).json({ error: "Không tìm thấy store" });
  if (!canTouchStore(req.user, name)) return res.status(403).json({ error: "Không có quyền với store này" });
  const b = req.body || {};
  const status = b.status === "die" ? "die" : "active";
  const diedAt = status === "die" ? String(b.diedAt || "") : "";
  db.prepare("UPDATE stores SET status=?, note=?, died_at=? WHERE name=?").run(status, String(b.note || ""), diedAt, name);
  res.json({ ok: true });
});

// ── Monthly periods ───────────────────────────────────────────────────────────
function getSetting(key, def) { const r = db.prepare("SELECT value FROM settings WHERE key=?").get(key); try { return r ? JSON.parse(r.value) : def; } catch { return def; } }
function setSetting(key, value) { db.prepare("INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, JSON.stringify(value)); }
const getActiveMonth = () => getSetting("activeMonth", "");
let salaryHooks = null;   // gán khi đăng ký route lương — dùng để trừ lương đơn tháng cũ bị cancel ngược
function nextMonth(ym) {
  const [y, m] = String(ym).split("-").map(Number);
  const d = new Date(y, m, 1);   // m is 1-based → index m = next month
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

// ── Orders (master sheet) ─────────────────────────────────────────────────────
function orderOut(o) {
  return {
    id: o.id, orderNo: o.order_no || o.id, team: o.team, store: o.store, address: o.address, custPhone: o.cust_phone,
    qty: o.qty, product: o.product, image: o.image, imageFallback: !!o.image_fallback, link: o.link, size: o.size, color: o.color,
    profit: o.profit, deadline: o.deadline, masterStatus: o.master_status,
    masterNote: o.master_note, cancelReason: o.cancel_reason,
    urgent: !!o.urgent, urgentNote: o.urgent_note || "", staffNote: o.staff_note || "",
    claimedBy: o.claimed_by, claimedName: o.claimed_name, claimedAt: o.claimed_at,
    note1: o.note1, note2: o.note2, note3: o.note3, note4: o.note4,
    listedBy: o.listed_by, period: o.period, createdAt: o.created_at, updatedAt: o.updated_at,
    blacklist: blacklistHit(o.address),
  };
}

// ── DANH SÁCH ĐEN theo ĐỊA CHỈ: đơn (mới hoặc cũ) giao tới địa chỉ Admin/Lister đã chặn → cảnh báo ──
// So khớp theo "số nhà + tên đường + zip 5 số" (bỏ tên người nhận, số phòng/Apt, viết tắt St/Street…),
// không đọc được thì so cả chuỗi địa chỉ (chỉ chữ + số).
const STREET_ABBR = { street: "st", avenue: "ave", av: "ave", road: "rd", drive: "dr", lane: "ln", court: "ct", boulevard: "blvd",
  place: "pl", trail: "trl", circle: "cir", parkway: "pkwy", highway: "hwy", terrace: "ter", square: "sq", north: "n", south: "s",
  east: "e", west: "w", northeast: "ne", northwest: "nw", southeast: "se", southwest: "sw", mount: "mt", saint: "st" };
const _blKeyMemo = new Map();
function blackAddrKeys(addr) {
  const raw = String(addr || "");
  if (_blKeyMemo.has(raw)) return _blKeyMemo.get(raw);
  const keys = [];
  const t = raw.toLowerCase();
  const zips = t.match(/\b\d{5}(?=(-\d{4})?\b)/g) || [];
  const zip = zips.length ? zips[zips.length - 1] : "";
  const line = t.split("\n").map((l) => l.trim()).find((l) => /^\d+[a-z]?\s+[a-z]/.test(l));
  if (zip && line) {
    const words = line.replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter(Boolean);
    const cut = words.findIndex((w, i) => i > 0 && /^(apt|unit|ste|suite|rm|room|fl|floor|bldg|lot|trlr|spc|no)$/.test(w));
    const street = (cut > 0 ? words.slice(0, cut) : words).map((w) => STREET_ABBR[w] || w).join(" ");
    keys.push("s:" + street + "|" + zip);
  }
  const full = t.replace(/[^a-z0-9]+/g, "");
  if (full.length >= 8) keys.push("f:" + full);
  if (_blKeyMemo.size > 50000) _blKeyMemo.clear();
  _blKeyMemo.set(raw, keys);
  return keys;
}
let _blIndex = null;   // key → { id, reason, username }
function blacklistIndex() {
  if (_blIndex) return _blIndex;
  const m = new Map();
  for (const b of db.prepare("SELECT id, username, reason, address FROM blacklist WHERE COALESCE(address,'')!=''").all())
    for (const k of blackAddrKeys(b.address)) if (!m.has(k)) m.set(k, { id: b.id, reason: b.reason || "", username: b.username || "" });
  return (_blIndex = m);
}
function blacklistHit(addr) {
  if (!addr) return null;
  const idx = blacklistIndex();
  if (!idx.size) return null;
  for (const k of blackAddrKeys(addr)) { const h = idx.get(k); if (h) return h; }
  return null;
}
// Danh sách đen vừa đổi → xóa cache + "chạm" các đơn khớp địa chỉ (cũ lẫn mới) để mọi màn hình thấy ngay.
function blacklistChanged(addrs) {
  const keys = new Set(addrs.flatMap((a) => blackAddrKeys(a)));
  _blIndex = null;
  if (keys.size) {
    const now = Date.now(), st = db.prepare("UPDATE orders SET updated_at=? WHERE id=?");
    const ids = db.prepare("SELECT id, address FROM orders WHERE address!=''").all().filter((o) => blackAddrKeys(o.address).some((k) => keys.has(k))).map((o) => o.id);
    db.transaction(() => { for (const id of ids) st.run(now, id); })();
  }
  invalidateOrderCaches();
}
// Đơn MỚI (nhập file / thêm tay) trùng địa chỉ danh sách đen → báo Admin + Lister của store (web + Telegram).
function alertBlacklistedOrders(ids, user) {
  try {
    const hits = ids.map((id) => db.prepare("SELECT id, order_no, store, address FROM orders WHERE id=?").get(id))
      .filter(Boolean).map((o) => ({ o, h: blacklistHit(o.address) })).filter((x) => x.h);
    const seen = new Set(), byStore = {};
    for (const x of hits) { if (seen.has(x.o.order_no)) continue; seen.add(x.o.order_no); (byStore[x.o.store] || (byStore[x.o.store] = [])).push(x); }
    for (const [store, list] of Object.entries(byStore)) {
      const lines = list.slice(0, 10).map(({ o, h }) => `• ${o.order_no} — ${(String(o.address).split("\n").find((l) => /^\s*\d/.test(l)) || String(o.address).split("\n")[0]).trim().slice(0, 40)}${h.reason ? ` (lý do: ${h.reason.slice(0, 60)})` : ""}`);
      notify([...adminIds(), ...listersForStore(store, user.id)],
        "blacklist-order", `⛔ ${list.length} đơn mới (store ${store}, ${user.name} nhập) giao tới ĐỊA CHỈ TRONG DANH SÁCH ĐEN:\n${lines.join("\n")}${list.length > 10 ? "\n…" : ""}`);
    }
    return seen.size;
  } catch (e) { console.error("alertBlacklistedOrders", e); return 0; }
}

// Chuẩn hóa địa chỉ để đối chiếu trùng (gộp khoảng trắng, bỏ hoa/thường).
const addrNorm = (a) => String(a || "").replace(/\s+/g, " ").trim().toLowerCase();
// Đếm địa chỉ trên TOÀN BỘ đơn (mọi tháng) → cảnh báo trùng cả với đơn cũ.
// Đếm theo SỐ ĐƠN (order_no) để đơn nhiều sản phẩm cùng 1 đơn KHÔNG bị báo trùng giả.
function allAddressCounts() {
  const m = {};   // địa chỉ → Set(order_no)
  for (const r of db.prepare("SELECT address, order_no, id FROM orders WHERE address!=''").all()) {
    const k = addrNorm(r.address); if (!k) continue;
    (m[k] || (m[k] = new Set())).add(r.order_no || r.id);
  }
  const out = {};
  for (const k in m) out[k] = m[k].size;
  return out;
}
// Đếm số dòng (sản phẩm) theo order_no → đánh dấu đơn nhiều sản phẩm.
function orderNoCounts() {
  const m = {};
  for (const r of db.prepare("SELECT order_no FROM orders WHERE order_no!=''").all())
    m[r.order_no] = (m[r.order_no] || 0) + 1;
  return m;
}
// 2 tổng hợp quét-toàn-bảng được tính Ở NỀN (setInterval), request chỉ ĐỌC kết quả có sẵn
// → KHÔNG request nào phải gánh việc quét bảng (không làm chậm poll khi đông người).
let _orderAggCache = { at: 0, addr: {}, on: {} };
function refreshOrderAggs() { try { _orderAggCache = { at: Date.now(), addr: allAddressCounts(), on: orderNoCounts() }; } catch {} }
function orderAggsCached() {
  if (!_orderAggCache.at) refreshOrderAggs();   // lần đầu
  return _orderAggCache;
}
// Vừa thêm/sửa đơn → tính lại NGAY số sản phẩm & trùng địa chỉ (không đợi chu kỳ 30s), rồi "chạm" mọi dòng
// cùng mã đơn để delta-sync gửi lại multiCount mới cho cả dòng cũ (trước đây phải đợi tải lại cả trang mới thấy "📦 2 SP").
function refreshAggsForOrders(orderNos) {
  refreshOrderAggs();
  const nos = [...new Set((orderNos || []).filter(Boolean))];
  if (!nos.length) return;
  const now = Date.now();
  const st = db.prepare("UPDATE orders SET updated_at=? WHERE order_no=?");
  db.transaction(() => { for (const n of nos) st.run(now, n); })();
}

// Cache DÙNG CHUNG cho lần tải ĐẦY ĐỦ (since=0) — nhiều người poll full cùng lúc chỉ tính 1 lần (5s).
// `now` trả về = thời điểm build cache (không phải now thật) để delta sau đó KHÔNG bỏ sót thay đổi.
let _ordersFullCache = {};   // month -> { at, built:[...] }  (built: orderOut+purchases+addrCount+multiCount, CHƯA có canEdit)
let _teamBaseCache = {};     // key   -> { at, rows, purMap, reqMap }
function ordersFullBuilt(month) {
  const c = _ordersFullCache[month];
  if (c && Date.now() - c.at < 60000) return c;   // 60s: giảm số lần BUILD nặng (delta vẫn giữ tươi)
  const where = (month && month !== "all") ? "WHERE period=?" : "";
  const params = (month && month !== "all") ? [month] : [];
  const rows = db.prepare(`SELECT * FROM orders ${where} ORDER BY created_at DESC`).all(...params);
  const purMap = purchasesByOrders(rows.map((o) => o.id));
  const { addr, on } = orderAggsCached();
  const at = Date.now();
  const built = rows.map((o) => ({ ...orderOut(o), purchases: (purMap.get(o.id) || []).map((p) => purchaseOut(p, false)), addrCount: addr[addrNorm(o.address)] || 0, multiCount: on[o.order_no] || 1 }));
  // Admin: canEdit toàn bộ = true → chuỗi JSON dựng sẵn, request chỉ gửi bytes (không map/stringify lại).
  const adminJson = JSON.stringify({ orders: built.map((o) => ({ ...o, canEdit: true })), now: at, delta: false });
  const v = { at, built, adminJson };
  _ordersFullCache[month] = v;
  return v;
}
// Base dùng-chung cho team-orders full (rows/purMap/reqMap) theo (tháng + team-set). teams=null → Admin (tất cả).
function teamBaseBuilt(month, teams) {
  const key = `${month}|${teams ? teams.slice().sort().join(",") : "ALL"}`;
  const c = _teamBaseCache[key];
  if (c && Date.now() - c.at < 60000) return c;   // 60s: giảm số lần BUILD nặng (delta vẫn giữ tươi)
  const conds = [], params = [];
  if (month && month !== "all") { conds.push("period=?"); params.push(month); }
  if (teams) { conds.push(`team IN (${teams.map(() => "?").join(",")})`); params.push(...teams); conds.push("team!=''"); }
  const where = conds.length ? "WHERE " + conds.join(" AND ") : "";
  const rows = db.prepare(`SELECT * FROM orders ${where} ORDER BY created_at DESC`).all(...params);
  const purMap = purchasesByOrders(rows.map((o) => o.id));
  const reqMap = pendingClaimsByOrders(rows.map((o) => o.id));
  const at = Date.now();
  // adminJson CHỈ dựng cho view toàn bộ (teams=null, Admin dùng). Cache theo team không cần → khỏi stringify lãng phí.
  let adminJson = null;
  if (!teams) {
    const { addr, on } = orderAggsCached();
    adminJson = JSON.stringify({ orders: rows.map((o) => ({ ...orderOut(o), purchases: (purMap.get(o.id) || []).map((p) => purchaseOut(p, false)), claimRequests: reqMap.get(o.id) || [], addrCount: addr[addrNorm(o.address)] || 0, multiCount: on[o.order_no] || 1 })), now: at, delta: false });
  }
  const v = { at, rows, purMap, reqMap, adminJson };
  _teamBaseCache[key] = v;
  return v;
}

// eBay item number from a stored order (raw.itemNumber or parsed from link).
function itemNoOf(o) {
  try { const it = JSON.parse(o.raw || "{}").itemNumber; if (it) return String(it); } catch {}
  const m = String(o.link || "").match(/itm\/(\d{6,})/);
  return m ? m[1] : "";
}

// Tách MÀU từ chuỗi variation. Dừng ở dấu phẩy/ngoặc để KHÔNG vơ luôn Size:
//  "[Color:Carbon Heather,Size:M,Size Type:Regular]" → "Carbon Heather"
//  "Size: 11M\nColor: GREY" → "GREY";  "Color: BROWN COMBO" → "BROWN COMBO"
function colorFromSize(size) {
  const m = String(size || "").match(/colou?r\s*[:\-]?\s*([^,\n|/\]]+)/i);
  return m ? m[1].trim() : "";
}
// Khóa gom ảnh = MÀU (màu quyết định ảnh; size không đổi ảnh). Không có màu → "" (listing 1 ảnh / chỉ theo size).
const imgKey = (size) => colorFromSize(size).toLowerCase();
// Cùng sản phẩm VÀ cùng màu đã có ảnh → dùng lại, khỏi scrape.
function imageOfSameItem(itemNumber, colorK, excludeId) {
  if (!itemNumber) return "";
  for (const o of db.prepare("SELECT id, image, raw, link, size FROM orders WHERE image!='' AND COALESCE(image_fallback,0)=0").all()) {
    if (o.id === excludeId) continue;
    if (itemNoOf(o) === itemNumber && imgKey(o.size) === colorK) return o.image;
  }
  return "";
}
// Vừa có ảnh cho 1 màu → gán cho các đơn CÙNG sản phẩm & CÙNG màu đang thiếu ảnh (không đụng màu khác).
// Gán ảnh cho các đơn CÙNG sản phẩm & CÙNG màu. Mặc định chỉ điền đơn còn THIẾU ảnh;
// overwrite=true → ghi đè cả đơn đã có ảnh (dùng khi "lấy lại ảnh" để sửa ảnh sai hàng loạt).
function propagateImage(itemNumber, colorK, url, excludeId, overwrite = false) {
  if (!itemNumber || !url) return 0;
  let n = 0;
  const upd = db.prepare("UPDATE orders SET image=?, image_fallback=0, updated_at=? WHERE id=?");
  // Mặc định điền đơn THIẾU ảnh + đơn đang dùng TẠM ảnh mặc định (image_fallback=1).
  const rows = overwrite
    ? db.prepare("SELECT id, raw, link, size FROM orders").all()
    : db.prepare("SELECT id, raw, link, size FROM orders WHERE image='' OR image_fallback=1").all();
  for (const o of rows) {
    if (o.id === excludeId) continue;
    if (itemNoOf(o) === itemNumber && imgKey(o.size) === colorK) { upd.run(url, Date.now(), o.id); n++; }
  }
  return n;
}

// Dò 1 LẦN dữ liệu cũ: cùng sản phẩm mà CÙNG 1 ảnh xuất hiện ở ≥2 màu khác nhau → đó là ảnh MẶC ĐỊNH
// của listing (bị lan trước khi có cờ image_fallback) → đánh dấu để không dùng lại + tự thử lại ảnh đúng màu.
(function markLegacyFallbackImages() {
  if (getSetting("migr_imgFallback_v1", false)) return;
  const groups = new Map();   // item|image → { colors:Set, ids:[] }
  for (const o of db.prepare("SELECT id, image, raw, link, size FROM orders WHERE image!='' AND COALESCE(image_fallback,0)=0").all()) {
    const it = itemNoOf(o), ck = imgKey(o.size);
    if (!it || !ck) continue;
    const k = it + "|" + o.image.replace(/s-l\d+\./i, "s-l.");   // cùng ảnh khác cỡ (s-l500 / s-l1600) coi là một
    const g = groups.get(k) || { colors: new Set(), ids: [] };
    g.colors.add(ck); g.ids.push(o.id); groups.set(k, g);
  }
  const upd = db.prepare("UPDATE orders SET image_fallback=1, updated_at=? WHERE id=?");
  let n = 0; const now = Date.now();
  db.transaction(() => { for (const g of groups.values()) if (g.colors.size >= 2) for (const id of g.ids) { upd.run(now, id); n++; } })();
  setSetting("migr_imgFallback_v1", true);
  if (n) console.log(`🖼️ Đánh dấu ${n} đơn đang dùng ảnh mặc định (sẽ tự thử lại ảnh đúng màu).`);
})();

// Hàng đợi lấy ảnh — chạy SONG SONG vài luồng (nhanh hơn nhiều so với tuần tự),
// vẫn giữ delay nhẹ mỗi luồng để tránh bị eBay chặn.
const imgQueue = [];
const IMG_CONCURRENCY = 3;
let imgWorkers = 0;
const imgStats = { ok: 0, fail: 0 };
let imgBlockedUntil = 0;      // eBay đang chặn → tạm nghỉ, không đốt thời gian vô ích
let imgConsecBlocked = 0;
const IMG_BLOCK_COOLDOWN = 10 * 60 * 1000;   // 10 phút
function enqueueImage(orderId, itemNumber, size) {
  if (!itemNumber) return;
  const colorK = imgKey(size);
  // Cùng sản phẩm & CÙNG màu đã có ảnh → gán ngay, không cần gọi eBay.
  const reuse = imageOfSameItem(itemNumber, colorK, orderId);
  if (reuse) {
    db.prepare("UPDATE orders SET image=?, image_fallback=0, updated_at=? WHERE id=?").run(reuse, Date.now(), orderId);
    propagateImage(itemNumber, colorK, reuse, orderId);   // thay luôn cho đơn cùng sản phẩm+màu đang thiếu / dùng tạm ảnh mặc định
    imgStats.ok++; return;
  }
  if (Date.now() < imgBlockedUntil) return;
  imgQueue.push({ orderId, itemNumber, colorK, color: colorFromSize(size) });
  while (imgWorkers < IMG_CONCURRENCY && imgQueue.length > imgWorkers) runImgWorker();
}
async function runImgWorker() {
  imgWorkers++;
  try {
    while (imgQueue.length) {
      if (Date.now() < imgBlockedUntil) { imgQueue.length = 0; break; }
      const { orderId, itemNumber, colorK, color } = imgQueue.shift();
      const { url, blocked, variant } = await fetchEbayImage(itemNumber, { color });
      if (url) {
        const fallback = !!color && !variant;   // có màu nhưng chỉ ra ảnh mặc định → chỉ gắn TẠM cho đơn này
        const cur = db.prepare("SELECT image, image_fallback FROM orders WHERE id=?").get(orderId);
        // Đừng đè ảnh đúng màu (vd vừa dán tay) bằng ảnh mặc định khi thử lại.
        if (cur && !(fallback && cur.image && !cur.image_fallback)) {
          db.prepare("UPDATE orders SET image=?, image_fallback=?, updated_at=? WHERE id=?").run(url, fallback ? 1 : 0, Date.now(), orderId);
        }
        if (!fallback) propagateImage(itemNumber, colorK, url, orderId);   // đơn cùng sản phẩm & cùng màu cũng có ảnh
        imgStats.ok++; imgConsecBlocked = 0;
      } else {
        imgStats.fail++;
        if (blocked) {
          imgConsecBlocked++;
          if (imgConsecBlocked >= 5) {   // bị chặn liên tiếp → dừng hẳn, chờ cooldown
            imgBlockedUntil = Date.now() + IMG_BLOCK_COOLDOWN;
            imgQueue.length = 0; break;
          }
        } else imgConsecBlocked = 0;
      }
      await new Promise((r) => setTimeout(r, 350));
    }
  } finally { imgWorkers--; }
}
// Tự THỬ LẠI ảnh đúng màu cho đơn đang dùng tạm ảnh mặc định (eBay lúc trước thiếu dữ liệu biến thể).
// Mỗi giờ, tối đa 15 cặp sản phẩm+màu (đơn chưa Up/Cancel); có đơn cùng sản phẩm+màu đã có ảnh đúng thì dùng lại ngay.
function retryFallbackImagesTick() {
  if (Date.now() < imgBlockedUntil || imgQueue.length) return;
  const seen = new Set(); let n = 0;
  for (const o of db.prepare(`SELECT id, raw, link, size FROM orders WHERE image_fallback=1
      AND COALESCE(master_status,'') NOT IN ('Đã Up','Đã Cancel') ORDER BY created_at DESC`).all()) {
    const it = itemNoOf(o), k = it + "|" + imgKey(o.size);
    if (!it || seen.has(k)) continue;
    seen.add(k); enqueueImage(o.id, it, o.size);
    if (++n >= 15) break;
  }
}
const runRetryFallback = () => { try { retryFallbackImagesTick(); } catch (e) { console.error("retryFallbackImages", e); } };
setTimeout(runRetryFallback, 2 * 60 * 1000);          // lần đầu 2 phút sau khi khởi động
setInterval(runRetryFallback, 60 * 60 * 1000);        // sau đó mỗi giờ

// Tiến độ lấy ảnh (UI hiển thị còn bao nhiêu / bao nhiêu đơn hỏng / eBay có đang chặn không).
app.get("/api/image-queue", requireAuth, (req, res) => {
  res.json({ pending: imgQueue.length, running: imgWorkers, ok: imgStats.ok, fail: imgStats.fail,
    blocked: Date.now() < imgBlockedUntil, blockedSeconds: Math.max(0, Math.round((imgBlockedUntil - Date.now()) / 1000)) });
});

// Master-sheet read: Admin/Lister/Leader-master → XEM TẤT CẢ đơn (mọi store);
// nhưng chỉ SỬA được store mình quản lý (canEdit cho từng đơn). Vai trò khác → không thấy.
// Lister bị giới hạn theo orderScope (xem canSeeOrder).
app.get("/api/orders", requireAuth, (req, res) => {
  const now = Date.now();
  const role = req.user.role;
  const canReadMaster = role === "Admin" || role === "Lister" || (role === "Leader" && req.user.canMaster);
  if (!canReadMaster) return res.json({ orders: [], now, delta: false });
  const month = req.query.month || getActiveMonth();
  const since = Number(req.query.since) || 0;   // DELTA SYNC: chỉ đơn đổi từ mốc này
  if (since > 0) {
    // DELTA: truy vấn trực tiếp (ít dòng, nhẹ).
    const where = (month && month !== "all") ? "WHERE period=? AND updated_at >= ?" : "WHERE updated_at >= ?";
    const params = (month && month !== "all") ? [month, since] : [since];
    const rows = db.prepare(`SELECT * FROM orders ${where} ORDER BY created_at DESC`).all(...params).filter((o) => canSeeOrder(req.user, o));
    const purMap = purchasesByOrders(rows.map((o) => o.id));
    const { addr: addrCount, on: onCount } = orderAggsCached();
    return res.json({ orders: rows.map((o) => ({ ...orderOut(o), purchases: (purMap.get(o.id) || []).map((p) => purchaseOut(p, false)), addrCount: addrCount[addrNorm(o.address)] || 0, multiCount: onCount[o.order_no] || 1, canEdit: canEditMasterOrder(req.user, o) })), now, delta: true });
  }
  // FULL: cache dùng-chung. Admin gửi chuỗi JSON dựng sẵn (nhanh nhất); Lister/Leader map thêm canEdit.
  const c = ordersFullBuilt(month);
  if (req.user.role === "Admin") return res.type("application/json").send(c.adminJson);
  res.json({ orders: c.built.filter((o) => canSeeOrder(req.user, o)).map((o) => ({ ...o, canEdit: canEditMasterOrder(req.user, o) })), now: c.at, delta: false });
});

// Bulk import (eBay rows already parsed client-side). Store chosen at import time.
app.post("/api/orders/import", requireAuth, (req, res) => {
  const store = String(req.body.store || "").trim();
  const rows = Array.isArray(req.body.rows) ? req.body.rows : [];
  if (!store) return res.status(400).json({ error: "Chưa chọn store" });
  if (!ensureStoreForUser(req.user, store)) return res.status(403).json({ error: "Store này đã tồn tại, nhờ Admin gán cho bạn" });
  ensureStore(store);
  const now = Date.now();
  const period = getActiveMonth();
  const stmt = db.prepare(`
    INSERT INTO orders (id,order_no,line_key,store,address,cust_phone,qty,product,image,link,size,color,profit,deadline,master_note,listed_by,raw,period,created_at,updated_at)
    VALUES (@id,@orderNo,@lineKey,@store,@address,@custPhone,@qty,@product,@image,@link,@size,@color,@profit,@deadline,@masterNote,@listedBy,@raw,@period,@createdAt,@now)`);
  const existsLineKey = db.prepare("SELECT id, store, listed_by FROM orders WHERE line_key=?");
  const existsId = db.prepare("SELECT 1 FROM orders WHERE id=?");
  let inserted = 0, duplicates = 0, skipped = 0;
  const insertedIds = [];
  // Đơn trong file ĐÃ có nhưng đang nằm ở store khác (lần trước nhập nhầm store) → trang import gợi ý chuyển.
  const otherStore = []; let otherStoreLocked = 0;
  const seenInFile = new Set();
  const newIds = [];
  const tx = db.transaction((list) => {
    for (let i = 0; i < list.length; i++) {
      const r = list[i];
      // created_at GIẢM dần theo thứ tự file → hiển thị (ORDER BY created_at DESC) đúng thứ tự eBay (dòng đầu file ở trên).
      const createdAt = now + (list.length - i);
      const orderNo = String(r.orderNumber || r.id || "").trim();
      if (!orderNo) { skipped++; continue; }
      const itemNo = r.raw && r.raw.itemNumber ? String(r.raw.itemNumber) : String(r.itemNumber || "");
      const variation = r.size || "";
      const lineKey = `${orderNo}||${itemNo}||${variation}`;     // unique per product line of an order
      if (seenInFile.has(lineKey)) { duplicates++; continue; }   // same line twice in this file
      seenInFile.add(lineKey);
      const dup = existsLineKey.get(lineKey);
      if (dup) {   // this exact line already imported
        duplicates++;
        if (dup.store !== store) {
          if (canTouchStore(req.user, dup.store) && canSeeOrder(req.user, dup)) otherStore.push({ id: dup.id, store: dup.store });
          else otherStoreLocked++;
        }
        continue;
      }
      // Unique internal id: orderNo for the first line, orderNo-2/-3… for extra products.
      let id = orderNo, n = 2;
      while (existsId.get(id)) id = `${orderNo}-${n++}`;
      stmt.run({
        id, orderNo, lineKey, store, address: r.address || "", custPhone: r.custPhone || "", qty: String(r.qty || ""),
        product: r.product || "", image: "", link: r.link || "",
        size: variation, color: r.color || "", profit: Number(r.profit) || 0, deadline: r.deadline || "",
        masterNote: r.masterNote || "", listedBy: req.user.id,
        raw: JSON.stringify(r.raw || {}), period, createdAt, now,
      });
      inserted++; insertedIds.push(id);
      if (itemNo && /^\d{6,}$/.test(itemNo)) newIds.push({ id, it: itemNo, sz: variation });   // chỉ fetch ảnh eBay khi là item number thật (toàn số)
    }
  });
  tx(rows);
  if (inserted) refreshAggsForOrders([...seenInFile].map((k) => k.split("||")[0]));
  for (const { id, it, sz } of newIds) enqueueImage(id, it, sz);   // cover-image fetch (theo biến thể) for new orders only
  const blacklisted = insertedIds.length ? alertBlacklistedOrders(insertedIds, req.user) : 0;
  res.json({ ok: true, inserted, duplicates, skipped, total: rows.length, insertedIds, otherStore, otherStoreLocked, blacklisted });
});

// ĐỔI STORE khi lỡ nhập đơn sai store (Admin: mọi store; Lister: cả store cũ lẫn store mới đều phải là store mình quản lý).
// Đơn nhiều sản phẩm → đổi cả đơn (mọi dòng cùng mã đơn đang ở store cũ). Chỉ đổi store: người nhận, thẻ, trạng thái giữ nguyên.
app.post("/api/orders/change-store", requireAuth, (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? [...new Set(req.body.ids.map(String))] : [];
  const store = String(req.body?.store || "").trim();
  if (!["Admin", "Lister"].includes(req.user.role)) return res.status(403).json({ error: "Không có quyền" });
  if (!ids.length) return res.status(400).json({ error: "Chưa chọn đơn" });
  if (!db.prepare("SELECT 1 FROM stores WHERE name=?").get(store)) return res.status(400).json({ error: "Chưa chọn store hoặc store không tồn tại" });
  if (!canTouchStore(req.user, store)) return res.status(403).json({ error: "Bạn không quản lý store này, nhờ Admin đổi giúp" });
  const byId = db.prepare("SELECT * FROM orders WHERE id=?");
  const lines = db.prepare("SELECT * FROM orders WHERE order_no=? AND store=?");
  const upd = db.prepare("UPDATE orders SET store=?, updated_at=? WHERE id=?");
  const updClaw = db.prepare("UPDATE salary_clawbacks SET store=? WHERE order_id=?");
  const now = Date.now();
  let changed = 0, denied = 0;
  db.transaction(() => {
    for (const id of ids) {
      const o = byId.get(id);
      if (!o || o.store === store) continue;   // đã đổi theo dòng khác cùng đơn / vốn đúng store
      if (!canTouchStore(req.user, o.store) || !canSeeOrder(req.user, o)) { denied++; continue; }
      for (const l of (o.order_no ? lines.all(o.order_no, o.store) : [o])) {
        logChange(req.user, "order", l.id, l.id, "store", l.store, store);
        upd.run(store, now, l.id); updClaw.run(store, l.id);
        changed++;
      }
    }
  })();
  if (changed) _ordersFullCache = {};
  res.json({ ok: true, changed, denied, store });
});

// Import CẬP NHẬT (Admin): khớp đơn theo Hub ID (đúng từng dòng) hoặc Mã đơn (order_no → mọi dòng của đơn),
// rồi ghi các cột cấp đơn trong whitelist. KHÔNG tạo đơn mới, KHÔNG đụng thẻ/Sheet Con.
const UPDATE_IMPORT_FIELDS = new Set(["store", "address", "cust_phone", "qty", "product", "link", "size", "color",
  "profit", "deadline", "master_status", "master_note", "cancel_reason", "staff_note", "urgent_note",
  "note1", "note2", "note3", "note4", "image"]);
app.post("/api/orders/update-import", requireAdmin, (req, res) => {
  const list = Array.isArray(req.body.updates) ? req.body.updates : [];
  let matched = 0, notFound = 0; const touched = new Set();
  const byId = db.prepare("SELECT * FROM orders WHERE id=?");
  const byNo = db.prepare("SELECT * FROM orders WHERE order_no=?");
  const tx = db.transaction((rows) => {
    for (const u of rows) {
      const set = (u && u.set) || {};
      const fields = Object.keys(set).filter((f) => UPDATE_IMPORT_FIELDS.has(f));
      if (!fields.length) continue;
      let targets = [];
      if (u.id) targets = byId.all(String(u.id).trim());
      if (!targets.length && u.orderNo) targets = byNo.all(String(u.orderNo).trim());
      if (!targets.length) { notFound++; continue; }
      for (const o of targets) {
        const sets = [], vals = [];
        if ("master_status" in set) salaryHooks?.onMasterStatusChange(o, String(set.master_status || ""), req.user.name, set.cancel_reason ?? o.cancel_reason);
        for (const f of fields) {
          let v = set[f]; if (f === "profit") v = Number(v) || 0;
          logChange(req.user, "order", o.id, o.id, f, o[f], v);
          sets.push(`${f}=?`); vals.push(v);
        }
        if ("master_status" in set && set.master_status !== o.master_status && ["Đã Up", "Đã Cancel"].includes(String(set.master_status))) {
          sets.push("finalized_at=?"); vals.push(Date.now());
        }
        if (fields.includes("image")) sets.push("image_fallback=0");
        sets.push("updated_at=?"); vals.push(Date.now());
        db.prepare(`UPDATE orders SET ${sets.join(",")} WHERE id=?`).run(...vals, o.id);
        touched.add(o.id);
      }
      matched++;
    }
  });
  tx(list);
  res.json({ ok: true, matched, notFound, rows: touched.size });
});

// Import XỬ LÝ (Admin): khớp đơn theo Hub ID/Mã đơn → cập nhật dòng THẺ đầu tiên của mỗi đơn (Sheet Con).
// Chưa có dòng thẻ → tạo mới (card rỗng). KHÔNG đụng số thẻ (mã hóa). Fields = camelCase như API purchase.
const PROC_IMPORT_FIELDS = new Set(["name", "order_number", "email", "tracking", "phone", "zip", "amount", "process_status"]);
app.post("/api/purchases/update-import", requireAdmin, (req, res) => {
  const list = Array.isArray(req.body.updates) ? req.body.updates : [];
  let matched = 0, notFound = 0, created = 0; const touched = new Set();
  const byId = db.prepare("SELECT * FROM orders WHERE id=?");
  const byNo = db.prepare("SELECT * FROM orders WHERE order_no=?");
  const firstPur = db.prepare("SELECT * FROM purchases WHERE order_id=? ORDER BY created_at ASC, id ASC LIMIT 1");
  const tx = db.transaction((rows) => {
    for (const u of rows) {
      const set = (u && u.set) || {};
      const fields = Object.keys(set).filter((f) => PROC_IMPORT_FIELDS.has(f));
      if (!fields.length) continue;
      let lines = [];
      if (u.id) lines = byId.all(String(u.id).trim());
      if (!lines.length && u.orderNo) lines = byNo.all(String(u.orderNo).trim());
      if (!lines.length) { notFound++; continue; }
      for (const o of lines) {
        let p = firstPur.get(o.id);
        if (!p) {
          const pid = newId("pur");
          db.prepare(`INSERT INTO purchases (id,order_id,card,amount,name,order_number,email,tracking,phone,zip,process_status,created_at)
                      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
            .run(pid, o.id, "", Number(set.amount) || 0, set.name || "", set.order_number || "", set.email || "",
                 set.tracking || "", set.phone || "", set.zip || "", set.process_status || "", Date.now());
          created++;
          p = db.prepare("SELECT * FROM purchases WHERE id=?").get(pid);
        } else {
          const sets = [], vals = [];
          for (const f of fields) {
            let v = set[f]; if (f === "amount") v = Number(v) || 0;
            logChange(req.user, "purchase", p.id, o.id, f, p[f], v);
            sets.push(`${f}=?`); vals.push(v);
          }
          if ("order_number" in set && String(set.order_number) !== String(p.order_number || "")) { sets.push("order_time=?"); vals.push(Date.now()); }
          db.prepare(`UPDATE purchases SET ${sets.join(",")} WHERE id=?`).run(...vals, p.id);
        }
        const fresh = db.prepare("SELECT * FROM purchases WHERE id=?").get(p.id);
        if (fresh.card) creditCardLedger(fresh);   // chỉ ghi Balance khi có thẻ
        touchOrder(o.id); touched.add(o.id);
      }
      matched++;
    }
  });
  tx(list);
  res.json({ ok: true, matched, notFound, created, rows: touched.size });
});

// Fetch cover image for one order (manual refresh).
app.post("/api/orders/:id/fetch-image", requireAuth, async (req, res) => {
  const o = db.prepare("SELECT * FROM orders WHERE id=?").get(req.params.id);
  if (!o) return res.status(404).json({ error: "Không tìm thấy đơn" });
  if (!canEditMasterOrder(req.user, o)) return res.status(403).json({ error: "Không có quyền" });
  const itNo = itemNoOf(o), colorK = imgKey(o.size);
  const force = !!(req.body && req.body.force);   // "lấy lại ảnh": bỏ qua cache, gọi thẳng eBay để sửa ảnh sai
  // Cùng sản phẩm & cùng màu đã có ảnh → dùng lại ngay, không gọi eBay (trừ khi ép lấy lại).
  if (!force) {
    const reuse = imageOfSameItem(itNo, colorK, o.id);
    if (reuse) {
      db.prepare("UPDATE orders SET image=?, image_fallback=0, updated_at=? WHERE id=?").run(reuse, Date.now(), o.id);
      propagateImage(itNo, colorK, reuse, o.id);   // thay luôn cho đơn cùng sản phẩm+màu đang thiếu / dùng tạm ảnh mặc định
      return res.json({ order: orderOut(db.prepare("SELECT * FROM orders WHERE id=?").get(o.id)), blocked: false, error: "" });
    }
  }
  const color = colorFromSize(o.size);
  const { url, blocked, variant } = await fetchEbayImage(itNo, { color });
  const fallback = !!url && !!color && !variant;   // có màu nhưng chỉ ra ảnh mặc định
  if (url) {
    db.prepare("UPDATE orders SET image=?, image_fallback=?, updated_at=? WHERE id=?").run(url, fallback ? 1 : 0, Date.now(), o.id);
    // Chỉ lan ảnh ĐÚNG MÀU sang đơn cùng sản phẩm+màu; ảnh mặc định chỉ gắn cho đơn này.
    if (!fallback) propagateImage(itNo, colorK, url, o.id, force);   // ép lấy lại → ghi đè cả đơn cùng sản phẩm+màu
  }
  res.json({ order: orderOut(db.prepare("SELECT * FROM orders WHERE id=?").get(o.id)),
    blocked: !!blocked, fallback, error: url ? "" : (blocked ? "eBay đang chặn lấy ảnh — thử lại sau" : "Không tìm thấy ảnh cho đơn này") });
});

// Queue image fetch for all visible orders missing an image.
app.post("/api/orders/fetch-images", requireAuth, (req, res) => {
  const stores = allowedStores(req.user);
  let rows;
  if (stores === null) rows = db.prepare("SELECT * FROM orders WHERE image=''").all();
  else if (!stores.length) rows = [];
  else {
    const ph = stores.map(() => "?").join(",");
    rows = db.prepare(`SELECT * FROM orders WHERE image='' AND store IN (${ph})`).all(...stores);
  }
  let queued = 0;
  for (const o of rows) { if (!canSeeOrder(req.user, o)) continue; const it = itemNoOf(o); if (it) { enqueueImage(o.id, it, o.size); queued++; } }
  res.json({ queued });
});

// Manual add order — hỗ trợ nhiều sản phẩm khác nhau (cùng order_no, khác dòng).
app.post("/api/orders", requireAuth, (req, res) => {
  const b = req.body || {};
  const store = String(b.store || "").trim();
  if (!ensureStoreForUser(req.user, store)) return res.status(403).json({ error: "Store này đã tồn tại, nhờ Admin gán cho bạn" });
  const orderNo = String(b.id || "").trim();
  if (!orderNo) return res.status(400).json({ error: "Thiếu ID Order" });
  // items: mảng sản phẩm (mỗi sản phẩm 1 dòng). Nếu không gửi → 1 dòng từ các field phẳng (tương thích cũ).
  let items = Array.isArray(b.items) && b.items.length
    ? b.items
    : [{ product: b.product, qty: b.qty, link: b.link, size: b.size, color: b.color, profit: b.profit }];
  items = items.filter((it) => it && (String(it.product || "").trim() || String(it.link || "").trim() || String(it.size || "").trim()));
  if (!items.length) return res.status(400).json({ error: "Cần ít nhất 1 sản phẩm" });
  if (db.prepare("SELECT 1 FROM orders WHERE id=?").get(orderNo)) return res.status(409).json({ error: "ID Order đã tồn tại" });
  ensureStore(store);
  const now = Date.now();
  const period = getActiveMonth();
  const insert = db.prepare(`INSERT INTO orders (id,order_no,line_key,store,address,cust_phone,qty,product,image,link,size,color,profit,deadline,listed_by,period,created_at,updated_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const existsId = db.prepare("SELECT 1 FROM orders WHERE id=?");
  const existsLineKeyStmt = db.prepare("SELECT 1 FROM orders WHERE line_key=?");
  const created = [];
  try {
    db.transaction(() => {
      const seenLine = new Set();
      items.forEach((it, i) => {
        const itemNo = (String(it.link || "").match(/itm\/(\d{6,})/) || [])[1] || "";
        const size = String(it.size || "");
        // Mỗi sản phẩm nhập tay là 1 dòng riêng — giữ line_key DUY NHẤT (thêm chỉ số nếu trùng,
        // vd 2 sản phẩm khác tên nhưng đều không có link & cùng size).
        let lineKey = `${orderNo}||${itemNo}||${size}`;
        if (seenLine.has(lineKey) || existsLineKeyStmt.get(lineKey)) lineKey = `${orderNo}||${itemNo}||${size}||${i}`;
        seenLine.add(lineKey);
        // id: order_no cho dòng đầu, order_no-2/-3… cho các sản phẩm sau (giống import eBay).
        let id = orderNo, n = 2;
        while (existsId.get(id)) id = `${orderNo}-${n++}`;
        insert.run(id, orderNo, lineKey, store, b.address || "", b.custPhone || "", String(it.qty || ""), it.product || "",
          "", it.link || "", size, it.color || "", Number(it.profit) || 0, b.deadline || "", req.user.id, period, now, now);
        created.push(id);
      });
    })();
  } catch (e) { return res.status(409).json({ error: e.message || "Lỗi tạo đơn" }); }
  if (!created.length) return res.status(409).json({ error: "ID Order đã tồn tại" });
  refreshAggsForOrders([orderNo]);
  alertBlacklistedOrders(created, req.user);
  const orders = created.map((id) => orderOut(db.prepare("SELECT * FROM orders WHERE id=?").get(id)));
  res.json({ order: orders[0], orders });
});

// Edit order fields (team change = Admin only).
app.put("/api/orders/:id", requireAuth, (req, res) => {
  const o = db.prepare("SELECT * FROM orders WHERE id=?").get(req.params.id);
  if (!o) return res.status(404).json({ error: "Không tìm thấy đơn" });
  if (!canEditMasterOrder(req.user, o)) return res.status(403).json({ error: "Không có quyền" });
  const b = req.body || {};
  const map = {
    address: "address", custPhone: "cust_phone", qty: "qty", product: "product", image: "image",
    link: "link", size: "size", color: "color", profit: "profit", deadline: "deadline",
    masterStatus: "master_status", masterNote: "master_note", cancelReason: "cancel_reason",
    urgentNote: "urgent_note",
    note1: "note1", note2: "note2", note3: "note3", note4: "note4",
  };
  const sets = [], vals = [];
  for (const [k, col] of Object.entries(map)) if (k in b) {
    logChange(req.user, "order", o.id, o.id, k, o[col], b[k]);
    sets.push(`${col}=?`); vals.push(b[k]);
  }
  if ("urgent" in b) {
    logChange(req.user, "order", o.id, o.id, "urgent", o.urgent ? "1" : "", b.urgent ? "1" : "");
    sets.push("urgent=?"); vals.push(b.urgent ? 1 : 0);
  }
  if ("team" in b) {
    if (req.user.role !== "Admin") return res.status(403).json({ error: "Chỉ Admin chia team" });
    logChange(req.user, "order", o.id, o.id, "team", o.team, b.team || "");
    sets.push("team=?"); vals.push(b.team || "");
    if (b.team && b.team !== o.team) { sets.push("team_at=?"); vals.push(Date.now()); }   // mốc đợt mới
  }
  // Mốc chốt đơn (cho Leaderboard theo kỳ): khi lên "Đã Up"/"Đã Cancel".
  if ("masterStatus" in b && b.masterStatus !== o.master_status && ["Đã Up", "Đã Cancel"].includes(b.masterStatus)) {
    sets.push("finalized_at=?"); vals.push(Date.now());
  }
  // Đơn tháng đã chốt bị bỏ "Đã Up" → trừ lại hoa hồng ở tháng đang hoạt động (gọi ngay trước khi ghi).
  if ("masterStatus" in b) salaryHooks?.onMasterStatusChange(o, b.masterStatus, req.user.name, b.cancelReason ?? o.cancel_reason);
  if ("image" in b) sets.push("image_fallback=0");   // ảnh dán tay / xóa ảnh → không còn là ảnh mặc định tạm
  if (sets.length) {
    sets.push("updated_at=?"); vals.push(Date.now());
    db.prepare(`UPDATE orders SET ${sets.join(",")} WHERE id=?`).run(...vals, o.id);
  }
  if ("deadline" in b) db.prepare("UPDATE orders SET overdue_notified=0 WHERE id=?").run(o.id);
  // Dán link ảnh thủ công → gán cho các đơn CÙNG SẢN PHẨM & CÙNG BIẾN THỂ đang thiếu ảnh.
  let imageSpread = 0;
  if ("image" in b && String(b.image || "").trim()) imageSpread = propagateImage(itemNoOf(o), imgKey(o.size), String(b.image).trim(), o.id);
  if ("address" in b && String(b.address || "") !== String(o.address || "")) refreshOrderAggs();   // cảnh báo trùng địa chỉ cập nhật ngay
  // Admin/Lister added or changed the master note → ping the order processor(s) to read it.
  if ("masterNote" in b && String(b.masterNote || "").trim() && String(b.masterNote) !== String(o.master_note || "")) {
    let targets = [];
    if (o.claimed_by) targets = [o.claimed_by];                       // claimed → just that person
    else if (o.team) {                                                // unclaimed → whole team's processors
      for (const usr of db.prepare("SELECT id, team_ids FROM users WHERE active=1 AND role IN ('Leader','Member')").all())
        if (JSON.parse(usr.team_ids || "[]").includes(o.team)) targets.push(usr.id);
    }
    if (targets.length)
      notify(targets, "master-note", `📝 Note đơn ${o.id} (${o.store}): ${String(b.masterNote).slice(0, 90)}`, "", o.team ? [o.team] : []);
  }
  // Bật cảnh báo GẤP → báo gấp cho người xử lý (người nhận, hoặc cả team nếu chưa nhận).
  if ("urgent" in b && b.urgent && !o.urgent) {
    let targets = [];
    if (o.claimed_by) targets = [o.claimed_by];
    else if (o.team) {
      for (const usr of db.prepare("SELECT id, team_ids FROM users WHERE active=1 AND role IN ('Leader','Member')").all())
        if (JSON.parse(usr.team_ids || "[]").includes(o.team)) targets.push(usr.id);
    }
    const nt = String(b.urgentNote ?? o.urgent_note ?? "").slice(0, 100);
    if (targets.length) notify(targets, "urgent", `🚨 ĐƠN GẤP ${o.id} (${o.store})${nt ? ": " + nt : ""} — xử lý ngay!`, "", o.team ? [o.team] : []);
  }
  res.json({ order: orderOut(db.prepare("SELECT * FROM orders WHERE id=?").get(o.id)), imageSpread });
});

// Divide selected orders to a team (Admin only).
// Đẩy 1 đơn tháng cũ sang THÁNG HIỆN TẠI để xử lý lại (Admin / Lister theo store).
app.post("/api/orders/:id/to-current", requireAuth, (req, res) => {
  const o = db.prepare("SELECT * FROM orders WHERE id=?").get(req.params.id);
  if (!o) return res.status(404).json({ error: "Không tìm thấy đơn" });
  if (!canEditMasterOrder(req.user, o)) return res.status(403).json({ error: "Không có quyền với đơn này" });
  const to = getActiveMonth();
  if (o.period !== to) {
    logChange(req.user, "order", o.id, o.id, "period", o.period, to);
    db.prepare("UPDATE orders SET period=?, updated_at=? WHERE id=?").run(to, Date.now(), o.id);
  }
  res.json({ order: orderOut(db.prepare("SELECT * FROM orders WHERE id=?").get(o.id)) });
});
// Đẩy nhiều đơn đã chọn sang tháng hiện tại (Admin).
app.post("/api/orders/move-current", requireAdmin, (req, res) => {
  const ids = Array.isArray(req.body.ids) ? req.body.ids : [];
  const to = getActiveMonth(), now = Date.now();
  let moved = 0;
  const upd = db.prepare("UPDATE orders SET period=?, updated_at=? WHERE id=? AND period!=?");
  db.transaction(() => { for (const id of ids) moved += upd.run(to, now, id, to).changes; })();
  res.json({ ok: true, to, moved });
});

app.post("/api/orders/divide", requireAdmin, (req, res) => {
  const ids = Array.isArray(req.body.ids) ? req.body.ids : [];
  const team = String(req.body.team || "");
  const now = Date.now();
  const getTeam = db.prepare("SELECT team FROM orders WHERE id=?");
  const stmt = db.prepare("UPDATE orders SET team=?, updated_at=? WHERE id=?");
  const stampTeamAt = db.prepare("UPDATE orders SET team_at=? WHERE id=?");   // mốc "đợt mới" cho giới hạn nhận đơn
  db.transaction((list) => { for (const id of list) {
    const cur = getTeam.get(id); if (cur) logChange(req.user, "order", id, id, "team", cur.team, team);
    stmt.run(team, now, id);
    if (team && (!cur || cur.team !== team)) stampTeamAt.run(now, id);
  } })(ids);
  res.json({ ok: true, count: ids.length });
});

app.delete("/api/orders/:id", requireAuth, (req, res) => {
  const o = db.prepare("SELECT * FROM orders WHERE id=?").get(req.params.id);
  if (!o) return res.json({ ok: true });
  if (!canTouchStore(req.user, o.store) || !canSeeOrder(req.user, o)) return res.status(403).json({ error: "Không có quyền" });
  db.prepare("DELETE FROM orders WHERE id=?").run(o.id);
  db.prepare("DELETE FROM audit_log WHERE order_id=?").run(o.id);
  res.json({ ok: true });
});

// Bulk-delete selected orders (Admin only). Purchases cascade via FK.
app.post("/api/orders/bulk-delete", requireAdmin, (req, res) => {
  const ids = Array.isArray(req.body.ids) ? req.body.ids.filter(Boolean) : [];
  if (!ids.length) return res.json({ ok: true, deleted: 0 });
  const stmt = db.prepare("DELETE FROM orders WHERE id=?");
  const stmtAudit = db.prepare("DELETE FROM audit_log WHERE order_id=?");
  let deleted = 0;
  db.transaction((list) => { for (const id of list) { deleted += stmt.run(id).changes; stmtAudit.run(id); } })(ids);
  res.json({ ok: true, deleted });
});

// ── Dọn dữ liệu cũ (Admin) — xóa đơn + thẻ xử lý + yêu cầu thẻ của tháng quá hạn giữ ──
function subMonths(ym, n) {
  let [y, m] = String(ym).split("-").map(Number);
  if (!y || !m) return ym;
  m -= n; while (m <= 0) { m += 12; y -= 1; }
  return `${y}-${String(m).padStart(2, "0")}`;
}
const ymOf = (ts) => { const d = new Date(ts); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`; };
// Ngày YYYY-MM-DD theo giờ VN (UTC+7) từ timestamp ms — để lọc theo KỲ (khoảng ngày tự chọn).
const dOf = (ts) => { const d = new Date((ts || 0) + 7 * 3600 * 1000), p = (n) => String(n).padStart(2, "0"); return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`; };
// Tháng cũ hơn (period <) mốc này sẽ bị xóa. Giữ tháng hiện tại + retentionMonths tháng trước.
function cleanupCutoff() {
  const keep = Math.max(0, Number(getSetting("retentionMonths", 2)) || 0);
  return subMonths(getActiveMonth(), keep);
}
function oldCardRequestIds(cutoff) {
  return db.prepare("SELECT id, created_at FROM card_requests").all()
    .filter((r) => ymOf(r.created_at) < cutoff).map((r) => r.id);
}
// Xóa dữ liệu xong phải reset cache dùng-chung để Sheet Tổng/Con/thẻ/leaderboard không còn hiện đơn đã xóa.
function invalidateOrderCaches() {
  _ordersFullCache = {}; _teamBaseCache = {}; _cardReqCache = {};
  _lbCache = {}; _trackCache = {}; _validCardsCache = { at: 0, set: null };
  try { refreshOrderAggs(); } catch {}
  try { refreshCardStats(); } catch {}
}
// Xem trước số lượng sẽ xóa.
app.get("/api/cleanup-old", requireAdmin, (req, res) => {
  const cutoff = cleanupCutoff();
  const orders = db.prepare("SELECT COUNT(*) c FROM orders WHERE period!='' AND period < ?").get(cutoff).c;
  const cardRequests = oldCardRequestIds(cutoff).length;
  const months = db.prepare("SELECT DISTINCT period FROM orders WHERE period!='' AND period < ? ORDER BY period").all(cutoff).map((r) => r.period);
  res.json({ activeMonth: getActiveMonth(), retentionMonths: getSetting("retentionMonths", 2), cutoff, orders, cardRequests, months });
});
// Thực hiện xóa. Có thể TÁCH RA: chỉ xóa đơn (Sheet Tổng + Con) hoặc chỉ xóa yêu cầu thẻ.
//   body { orders?: bool, cards?: bool } — mặc định (không truyền) = xóa cả hai (giữ tương thích cũ).
app.post("/api/cleanup-old", requireAdmin, (req, res) => {
  const cutoff = cleanupCutoff();
  const hasFlags = ("orders" in (req.body || {})) || ("cards" in (req.body || {}));
  const doOrders = hasFlags ? !!req.body.orders : true;
  const doCards = hasFlags ? !!req.body.cards : true;
  const orderIds = doOrders ? db.prepare("SELECT id FROM orders WHERE period!='' AND period < ?").all(cutoff).map((o) => o.id) : [];
  const reqIds = doCards ? oldCardRequestIds(cutoff) : [];
  const delAudit = db.prepare("DELETE FROM audit_log WHERE order_id=?");
  const delOrder = db.prepare("DELETE FROM orders WHERE id=?");      // purchases cascade via FK
  const delReq = db.prepare("DELETE FROM card_requests WHERE id=?");
  let ordersDeleted = 0, cardRequestsDeleted = 0;
  db.transaction(() => {
    for (const id of orderIds) { delAudit.run(id); delOrder.run(id); ordersDeleted++; }
    for (const id of reqIds) { delReq.run(id); cardRequestsDeleted++; }
  })();
  if (ordersDeleted || cardRequestsDeleted) invalidateOrderCaches();
  res.json({ ok: true, cutoff, ordersDeleted, cardRequestsDeleted });
});

// Edit history of an order's cells (+ its purchases). Anyone who can view the
// order sees full history (order + card edits). Người không phải Admin/người nhận
// vẫn xem được lịch sử thao tác trên thẻ, nhưng SỐ THẺ bị che để giữ riêng tư.
app.get("/api/orders/:id/history", requireAuth, (req, res) => {
  const o = db.prepare("SELECT * FROM orders WHERE id=?").get(req.params.id);
  if (!o) return res.status(404).json({ error: "Không tìm thấy đơn" });
  const u = req.user;
  const canView = u.role === "Admin" || canTouchOrderTeam(u, o) || (u.role === "Lister" && (u.storeNames || []).includes(o.store) && canSeeOrder(u, o));
  if (!canView) return res.status(403).json({ error: "Không có quyền" });
  let rows = db.prepare("SELECT * FROM audit_log WHERE order_id=? ORDER BY created_at DESC").all(o.id);
  const canSee = canSeePurchases(u, o);
  const mask = (v) => (v ? "••• (ẩn)" : v);
  rows = rows.map((r) => (r.entity === "purchase" && r.field === "card")
    // Người được xem: giải mã để đọc được; người khác: che hẳn.
    ? (canSee ? { ...r, old_value: r.old_value, new_value: r.new_value }   // ciphertext — trình duyệt tự giải mã
              : { ...r, old_value: mask(r.old_value), new_value: mask(r.new_value) })
    : r);
  res.json({ history: rows.map((r) => ({
    entity: r.entity, field: r.field, oldValue: r.old_value, newValue: r.new_value,
    userName: r.user_name, createdAt: r.created_at,
  })) });
});

// Hoàn tác thao tác sửa ô gần nhất CỦA CHÍNH MÌNH (đi lùi dần qua audit log).
const UNDO_ORDER_FIELDS = { size: ["size", "t"], color: ["color", "t"], profit: ["profit", "n"], deadline: ["deadline", "t"], masterStatus: ["master_status", "t"], masterNote: ["master_note", "t"], cancelReason: ["cancel_reason", "t"], urgentNote: ["urgent_note", "t"], staffNote: ["staff_note", "t"], team: ["team", "t"], note1: ["note1", "t"], note2: ["note2", "t"], note3: ["note3", "t"], note4: ["note4", "t"] };
const UNDO_PUR_FIELDS = { card: ["card", "t"], amount: ["amount", "n"], name: ["name", "t"], orderNumber: ["order_number", "t"], email: ["email", "t"], tracking: ["tracking", "t"], phone: ["phone", "t"], zip: ["zip", "t"], processStatus: ["process_status", "t"] };
app.post("/api/undo", requireAuth, (req, res) => {
  const fields = [...Object.keys(UNDO_ORDER_FIELDS), ...Object.keys(UNDO_PUR_FIELDS)];
  const ph = fields.map(() => "?").join(",");
  const e = db.prepare(`SELECT * FROM audit_log WHERE user_id=? AND undone=0 AND entity IN ('order','purchase') AND field IN (${ph}) ORDER BY created_at DESC LIMIT 1`).get(req.user.id, ...fields);
  if (!e) return res.json({ ok: false, message: "Không có thao tác nào để hoàn tác." });
  const map = e.entity === "order" ? UNDO_ORDER_FIELDS : UNDO_PUR_FIELDS;
  const def = map[e.field];
  if (!def) return res.json({ ok: false, message: "Không hoàn tác được thao tác này." });
  const [col, type] = def;
  const val = type === "n" ? (Number(e.old_value) || 0) : e.old_value;
  if (e.entity === "order") {
    const cur = db.prepare("SELECT * FROM orders WHERE id=?").get(e.entity_id);
    if (!cur) return res.json({ ok: false, message: "Đơn không còn tồn tại." });
    if (col === "master_status") salaryHooks?.onMasterStatusChange(cur, String(val || ""), req.user.name, cur.cancel_reason);
    db.prepare(`UPDATE orders SET ${col}=?, updated_at=? WHERE id=?`).run(val, Date.now(), e.entity_id);
  } else {
    if (!db.prepare("SELECT 1 FROM purchases WHERE id=?").get(e.entity_id)) return res.json({ ok: false, message: "Thẻ không còn tồn tại." });
    db.prepare(`UPDATE purchases SET ${col}=? WHERE id=?`).run(val, e.entity_id);
    touchOrder(e.order_id);
  }
  // Ghi lại bản hoàn tác (đánh dấu undone=1 để không bị undo tiếp), và đánh dấu thao tác gốc đã hoàn tác.
  db.prepare(`INSERT INTO audit_log (id,entity,entity_id,order_id,field,old_value,new_value,user_id,user_name,created_at,undone)
              VALUES (?,?,?,?,?,?,?,?,?,?,1)`)
    .run(newId("aud"), e.entity, e.entity_id, e.order_id, e.field, e.new_value, e.old_value, req.user.id, req.user.name, Date.now());
  db.prepare("UPDATE audit_log SET undone=1 WHERE id=?").run(e.id);
  res.json({ ok: true, field: e.field, oldValue: e.old_value, newValue: e.new_value, orderId: e.order_id });
});

// ── Monthly periods: list + close month ───────────────────────────────────────
app.get("/api/months", requireAuth, (req, res) => {
  const months = db.prepare("SELECT DISTINCT period FROM orders WHERE period!='' ORDER BY period DESC").all().map((r) => r.period);
  const active = getActiveMonth();
  if (active && !months.includes(active)) months.unshift(active);
  const lc = getSetting("lastClose", null);
  res.json({ months, activeMonth: active, lastClose: lc ? { from: lc.from, to: lc.to } : null });
});

// Close the active month: carry unfinished orders (not Đã Up / Đã Cancel) into the
// next month; finished orders stay archived in the closed month. (Admin only)
app.post("/api/months/close", requireAdmin, (req, res) => {
  const from = getActiveMonth();
  if (!from) return res.status(400).json({ error: "Chưa có tháng hoạt động" });
  const to = nextMonth(from);
  const ids = db.prepare(
    "SELECT id FROM orders WHERE period=? AND master_status NOT IN ('Đã Up','Đã Cancel')").all(from).map((r) => r.id);
  const now = Date.now();
  for (const id of ids) db.prepare("UPDATE orders SET period=?, updated_at=? WHERE id=?").run(to, now, id);
  // Cuốn theo Mua thẻ: yêu cầu thẻ CHƯA cấp (card_value rỗng) của tháng cũ → sang tháng mới; thẻ đã cấp giữ nguyên tháng.
  const cardIds = db.prepare("SELECT id FROM card_requests WHERE period=? AND (card_value IS NULL OR card_value='')").all(from).map((r) => r.id);
  for (const id of cardIds) db.prepare("UPDATE card_requests SET period=?, updated_at=? WHERE id=?").run(to, now, id);
  setSetting("activeMonth", to);
  setSetting("lastClose", { from, to, ids, cardIds });   // remember for undo
  res.json({ ok: true, from, to, moved: ids.length, cardsMoved: cardIds.length });
});

// Undo the most recent close: move exactly those orders back + restore active month.
app.post("/api/months/undo-close", requireAdmin, (req, res) => {
  const lc = getSetting("lastClose", null);
  if (!lc) return res.status(400).json({ error: "Không có lần chốt nào để hoàn tác" });
  const now = Date.now();
  let restored = 0;
  for (const id of lc.ids || []) {
    // only move back orders still sitting in the closed-to month (not since re-changed)
    restored += db.prepare("UPDATE orders SET period=?, updated_at=? WHERE id=? AND period=?").run(lc.from, now, id, lc.to).changes;
  }
  for (const id of lc.cardIds || [])   // trả yêu cầu thẻ đã cuốn về lại tháng cũ
    db.prepare("UPDATE card_requests SET period=?, updated_at=? WHERE id=? AND period=?").run(lc.from, now, id, lc.to);
  setSetting("activeMonth", lc.from);
  setSetting("lastClose", null);
  res.json({ ok: true, restoredTo: lc.from, restored });
});

// Reopen a month: set it active + pull unfinished orders from the current active
// month back into it. Works regardless of close history. (Admin only)
app.post("/api/months/reopen", requireAdmin, (req, res) => {
  const target = String(req.body.month || "").trim();
  if (!target) return res.status(400).json({ error: "Thiếu tháng" });
  const active = getActiveMonth();
  let moved = 0;
  if (target !== active) {
    moved = db.prepare(
      "UPDATE orders SET period=?, updated_at=? WHERE period=? AND master_status NOT IN ('Đã Up','Đã Cancel')")
      .run(target, Date.now(), active, ).changes;
    setSetting("activeMonth", target);
    setSetting("lastClose", null);
  }
  res.json({ ok: true, target, from: active, moved });
});

// ── Sheet Con (team sheet): claim, notes, multi-card purchases ────────────────
function canTouchOrderTeam(user, order) {
  if (user.role === "Admin") return true;
  if (user.role === "Leader" || user.role === "Member")
    return !!order.team && (user.teamIds || []).includes(order.team);
  return false;
}
// A card is "valid" on an order only if it exists in the issued cards (Sheet Mua thẻ).
// Tập card_value hợp lệ — cache (30s). Trước đây cardExists query DB MỖI purchase → N+1 nặng khi dựng cả nghìn đơn.
let _validCardsCache = { at: 0, set: null };
function validCardsSet() {
  if (!_validCardsCache.set || Date.now() - _validCardsCache.at > 30000)
    _validCardsCache = { at: Date.now(), set: new Set(db.prepare("SELECT DISTINCT card_value FROM card_requests WHERE card_value!=''").all().map((r) => r.card_value)) };
  return _validCardsCache.set;
}
function cardExists(card) { return !!card && validCardsSet().has(card); }
// Đang khóa thẻ + request có GHI số thẻ non-empty → chặn (tránh ghi plaintext khi chưa có khóa trong RAM).
// Trích TÊN SITE từ đường dẫn nhân viên dán: "https://www.abc.com/x" → "abc"; "abc.com" → "abc".
const TLD2 = new Set(["co.uk", "com.au", "co.jp", "com.br", "co.nz", "com.mx", "co.kr", "com.sg"]);
function siteFromUrl(input) {
  let s = String(input || "").trim();
  if (!s) return "";
  const m = s.match(/^[a-z]+:\/\/([^/?#\s]+)/i);
  let host = m ? m[1] : s.split(/[/?#\s]/)[0];
  host = host.replace(/^www\./i, "").toLowerCase();
  const parts = host.split(".").filter(Boolean);
  if (parts.length <= 1) return host.slice(0, 40);
  const last2 = parts.slice(-2).join(".");
  const label = (TLD2.has(last2) && parts.length >= 3) ? parts[parts.length - 3] : parts[parts.length - 2];
  return label.slice(0, 40);
}

function purchaseOut(p, masked = false) {
  // Teammate khác xem được thông tin xử lý (tracking/order#/email…) nhưng KHÔNG thấy số thẻ.
  if (masked) return {
    id: p.id, orderId: p.order_id, amount: p.amount, name: p.name,
    orderNumber: p.order_number, email: p.email, tracking: p.tracking,
    phone: p.phone, zip: p.zip, processStatus: p.process_status, site: p.site || "",
    orderTime: p.order_time, card: null, hidden: true,   // hidden=true: chỉ-đọc + ẩn số thẻ
    deliImage: p.deli_image || "",
  };
  return {
    id: p.id, orderId: p.order_id, card: p.card, amount: p.amount, name: p.name,
    orderNumber: p.order_number, email: p.email, tracking: p.tracking,
    phone: p.phone, zip: p.zip, processStatus: p.process_status, site: p.site || "",
    cardValid: !p.card || cardExists(p.card), orderTime: p.order_time, hidden: false,
    deliImage: p.deli_image || "",
  };
}
const purchasesOf = (orderId, masked = false) =>
  db.prepare("SELECT * FROM purchases WHERE order_id=? ORDER BY created_at").all(orderId).map((p) => purchaseOut(p, masked));
// Lấy purchases cho NHIỀU đơn trong 1 truy vấn (tránh N+1). Trả Map orderId -> [rows thô].
function purchasesByOrders(orderIds) {
  const map = new Map();
  for (let i = 0; i < orderIds.length; i += 500) {
    const chunk = orderIds.slice(i, i + 500);
    const ph = chunk.map(() => "?").join(",");
    for (const p of db.prepare(`SELECT * FROM purchases WHERE order_id IN (${ph}) ORDER BY created_at`).all(...chunk)) {
      if (!map.has(p.order_id)) map.set(p.order_id, []);
      map.get(p.order_id).push(p);
    }
  }
  return map;
}
// Yêu cầu xin đơn đang chờ (pending) cho NHIỀU đơn. Trả Map orderId -> [{id,requesterId,requesterName,createdAt}].
function pendingClaimsByOrders(orderIds) {
  const map = new Map();
  for (let i = 0; i < orderIds.length; i += 500) {
    const chunk = orderIds.slice(i, i + 500);
    const ph = chunk.map(() => "?").join(",");
    for (const r of db.prepare(`SELECT id, order_id, requester_id, requester_name, created_at FROM claim_requests WHERE status='pending' AND order_id IN (${ph}) ORDER BY created_at`).all(...chunk)) {
      if (!map.has(r.order_id)) map.set(r.order_id, []);
      map.get(r.order_id).push({ id: r.id, requesterId: r.requester_id, requesterName: r.requester_name, createdAt: r.created_at });
    }
  }
  return map;
}
// Who may see/own a purchase's card info: Admin or the person who claimed the order.
const canSeePurchases = (user, o) => !!user && (user.role === "Admin" || (!!o.claimed_by && o.claimed_by === user.id));
const orderFull = (o, user) => ({ ...orderOut(o), purchases: purchasesOf(o.id, !canSeePurchases(user, o)) });

// Bump mốc updated_at của ĐƠN CHA → để delta-sync (poll) gửi lại đơn khi thẻ/con của nó đổi.
function touchOrder(orderId) { if (orderId) db.prepare("UPDATE orders SET updated_at=? WHERE id=?").run(Date.now(), orderId); }
// Record a single cell change (skips no-op edits). entity = order | purchase.
function logChange(user, entity, entityId, orderId, field, oldVal, newVal) {
  if (String(oldVal ?? "") === String(newVal ?? "")) return;
  db.prepare(`INSERT INTO audit_log (id,entity,entity_id,order_id,field,old_value,new_value,user_id,user_name,created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(newId("aud"), entity, entityId, orderId, field, String(oldVal ?? ""), String(newVal ?? ""), user.id, user.name, Date.now());
}

// Team-scoped orders (Admin = all; Leader/Member = own teams' divided orders).
// DELTA SYNC: ?since=<ms> → chỉ trả đơn ĐÃ ĐỔI từ mốc đó (poll nhẹ, không gửi lại cả nghìn đơn mỗi 30s).
app.get("/api/team-orders", requireAuth, (req, res) => {
  const now = Date.now();
  const u = req.user;
  const month = req.query.month || getActiveMonth();
  const since = Number(req.query.since) || 0;
  let teams = null;   // null = Admin (tất cả)
  if (u.role === "Leader" || u.role === "Member") {
    teams = u.teamIds || [];
    if (!teams.length) return res.json({ orders: [], now, delta: since > 0 });
  } else if (u.role !== "Admin") return res.json({ orders: [], now, delta: since > 0 });
  const { addr: addrCount, on: onCount } = orderAggsCached();
  const buildOut = (rows, purMap, reqMap) => rows.map((o) => ({ ...orderOut(o), purchases: (purMap.get(o.id) || []).map((p) => purchaseOut(p, !canSeePurchases(u, o))), claimRequests: reqMap.get(o.id) || [], addrCount: addrCount[addrNorm(o.address)] || 0, multiCount: onCount[o.order_no] || 1 }));

  if (since > 0) {
    // DELTA: truy vấn trực tiếp (ít dòng).
    const conds = [], params = [];
    if (month && month !== "all") { conds.push("period=?"); params.push(month); }
    if (teams) { conds.push(`team IN (${teams.map(() => "?").join(",")})`); params.push(...teams); conds.push("team!=''"); }
    conds.push("updated_at >= ?"); params.push(since);
    const rows = db.prepare(`SELECT * FROM orders WHERE ${conds.join(" AND ")} ORDER BY created_at DESC`).all(...params);
    return res.json({ orders: buildOut(rows, purchasesByOrders(rows.map((o) => o.id)), pendingClaimsByOrders(rows.map((o) => o.id))), now, delta: true });
  }
  // FULL: Admin gửi chuỗi JSON dựng sẵn (không mask); thành viên build theo mask riêng (dataset nhỏ hơn).
  const base = teamBaseBuilt(month, teams);
  if (u.role === "Admin") return res.type("application/json").send(base.adminJson);
  res.json({ orders: buildOut(base.rows, base.purMap, base.reqMap), now: base.at, delta: false });
});

// Employees a manager may distribute orders to (Admin = all; Leader = own teams).
app.get("/api/assignable-users", requireAuth, (req, res) => {
  const u = req.user;
  if (u.role !== "Admin" && u.role !== "Leader") return res.json({ users: [] });
  // Only order-processing roles can be assigned orders (exclude Lister / card Buyer).
  const all = db.prepare("SELECT id,name,role,team_ids FROM users WHERE active=1 AND role IN ('Admin','Leader','Member')").all()
    .map((x) => ({ id: x.id, name: x.name, role: x.role, teamIds: JSON.parse(x.team_ids || "[]") }));
  if (u.role === "Admin") return res.json({ users: all });
  const myTeams = new Set(u.teamIds || []);
  res.json({ users: all.filter((x) => (x.teamIds || []).some((t) => myTeams.has(t))) });
});

// Claim an order (lock name). Non-admin can't steal an already-claimed order.
// Admin may pass {userId} to assign to a specific member.
app.post("/api/orders/:id/claim", requireAuth, (req, res) => {
  const o = db.prepare("SELECT * FROM orders WHERE id=?").get(req.params.id);
  if (!o) return res.status(404).json({ error: "Không tìm thấy đơn" });
  if (!canTouchOrderTeam(req.user, o)) return res.status(403).json({ error: "Không thuộc team của đơn" });
  let uid = req.user.id, uname = req.user.name;
  const isManager = req.user.role === "Admin" || req.user.role === "Leader";
  if (isManager && req.body && req.body.userId) {
    // Admin/Leader distributing the order to a specific employee.
    const tu = db.prepare("SELECT id,name,team_ids FROM users WHERE id=?").get(req.body.userId);
    if (!tu) return res.status(404).json({ error: "Không tìm thấy nhân viên" });
    if (req.user.role === "Leader" && !JSON.parse(tu.team_ids || "[]").includes(o.team))
      return res.status(403).json({ error: "Nhân viên không thuộc team của đơn" });
    if (req.user.role === "Leader" && o.claimed_by && o.claimed_by !== tu.id)
      return res.status(403).json({ error: "Leader chỉ chia được đơn chưa có người nhận — nhờ Admin để đổi người nhận" });
    uid = tu.id; uname = tu.name;
  } else if (o.claimed_by && req.user.role !== "Admin") {
    return res.status(409).json({ error: "Đơn đã có người nhận — dùng “Xin đơn”" });
  }
  const now = Date.now();
  // Giới hạn nhận ĐƠN MỚI: trong X phút đầu sau khi đơn được chia vào team, mỗi người tự nhận tối đa N đơn mới
  // (để cả team đều có đơn). Admin không bị giới hạn; Admin/Leader chia đơn cho NV cũng không bị giới hạn.
  if (uid === req.user.id && req.user.role !== "Admin") {
    const lim = newOrderClaimLimit();
    const winMs = lim.minutes * 60 * 1000;
    if (lim.enabled && o.team_at && now - o.team_at < winMs) {
      const held = db.prepare("SELECT COUNT(*) c FROM orders WHERE claimed_by=? AND team_at>? AND claimed_at>=team_at").get(uid, now - winMs).c;
      if (held >= lim.max) {
        const freeAt = o.team_at + winMs, mins = Math.max(1, Math.ceil((freeAt - now) / 60000));
        return res.status(429).json({ error: `Đơn mới lên: mỗi người nhận tối đa ${lim.max} đơn trong ${lim.minutes} phút đầu (bạn đã nhận ${held}). Đơn này mở nhận tự do sau ${mins} phút nữa.` });
      }
    }
  }
  logChange(req.user, "order", o.id, o.id, "claimedBy", o.claimed_name, uname);
  db.prepare("UPDATE orders SET claimed_by=?, claimed_name=?, claimed_at=?, updated_at=? WHERE id=?")
    .run(uid, uname, now, now, o.id);
  res.json({ order: orderFull(db.prepare("SELECT * FROM orders WHERE id=?").get(o.id), req.user) });
});

// Cấu hình giới hạn nhận đơn mới (Admin chỉnh ở trang Cấu hình). Mặc định: bật, 30 phút, tối đa 10 đơn/người.
function newOrderClaimLimit() {
  const c = getSetting("newOrderClaimLimit", null) || {};
  return {
    enabled: c.enabled !== false,
    minutes: Math.max(1, Number(c.minutes) || 30),
    max: Math.max(1, Number(c.max) || 10),
  };
}

// Remove the claim (Admin = any; Leader = own team's orders).
app.post("/api/orders/:id/unclaim", requireAuth, (req, res) => {
  const o = db.prepare("SELECT * FROM orders WHERE id=?").get(req.params.id);
  if (!o) return res.status(404).json({ error: "Không tìm thấy đơn" });
  if (req.user.role !== "Admin")
    return res.status(403).json({ error: "Chỉ Admin được gỡ người nhận đơn" });
  logChange(req.user, "order", o.id, o.id, "claimedBy", o.claimed_name, "");
  db.prepare("UPDATE orders SET claimed_by='', claimed_name='', claimed_at=0, updated_at=? WHERE id=?")
    .run(Date.now(), o.id);
  res.json({ order: orderFull(db.prepare("SELECT * FROM orders WHERE id=?").get(o.id), req.user) });
});

// ── Xin đơn (chuyển đơn giữa thành viên): A xin → chủ đơn/quản lý duyệt → đổi chủ sang A ──
const isOrderProcessor = (u) => u.role === "Admin" || u.role === "Leader" || u.role === "Member";
// Thành viên xin nhận đơn đang do người khác giữ.
app.post("/api/orders/:id/claim-request", requireAuth, (req, res) => {
  const o = db.prepare("SELECT * FROM orders WHERE id=?").get(req.params.id);
  if (!o) return res.status(404).json({ error: "Không tìm thấy đơn" });
  if (!canTouchOrderTeam(req.user, o)) return res.status(403).json({ error: "Không thuộc team của đơn" });
  if (!isOrderProcessor(req.user)) return res.status(403).json({ error: "Vai trò không xử lý đơn" });
  if (!o.claimed_by) return res.status(400).json({ error: "Đơn chưa có người nhận — bấm Nhận đơn" });
  if (o.claimed_by === req.user.id) return res.status(400).json({ error: "Đơn đã là của bạn" });
  if (db.prepare("SELECT 1 FROM claim_requests WHERE order_id=? AND requester_id=? AND status='pending'").get(o.id, req.user.id))
    return res.status(409).json({ error: "Bạn đã xin đơn này, đang chờ duyệt" });
  const crId = newId("clr");
  db.prepare(`INSERT INTO claim_requests (id,order_id,requester_id,requester_name,owner_id,status,created_at)
              VALUES (?,?,?,?,?, 'pending', ?)`).run(crId, o.id, req.user.id, req.user.name, o.claimed_by, Date.now());
  touchOrder(o.id);   // delta-sync: hiện yêu cầu xin đơn cho người khác
  // Chủ đơn treo ≥1h + đơn chưa có trạng thái → duyệt ngay.
  let autoApproved = false;
  try { autoApproved = tryAutoApproveClaim(db.prepare("SELECT * FROM claim_requests WHERE id=?").get(crId)); } catch (e) { console.error("autoApprove:", e.message); }
  if (!autoApproved && db.prepare("SELECT status FROM claim_requests WHERE id=?").get(crId).status === "pending")
    notify([o.claimed_by], "claim-request", `🙋 ${req.user.name} xin nhận đơn ${o.id} (${o.store}). Vào Sheet Con để duyệt.`, "", o.team ? [o.team] : []);
  res.json({ ok: true, autoApproved });
});
// Chủ đơn (hoặc Admin/Leader của team) duyệt → đổi chủ đơn sang người xin.
app.post("/api/claim-requests/:id/approve", requireAuth, (req, res) => {
  const cr = db.prepare("SELECT * FROM claim_requests WHERE id=?").get(req.params.id);
  if (!cr || cr.status !== "pending") return res.status(404).json({ error: "Yêu cầu không tồn tại hoặc đã xử lý" });
  const o = db.prepare("SELECT * FROM orders WHERE id=?").get(cr.order_id);
  if (!o) return res.status(404).json({ error: "Đơn không còn" });
  const isMgr = req.user.role === "Admin";
  if (!(o.claimed_by === req.user.id || isMgr)) return res.status(403).json({ error: "Chỉ chủ đơn hoặc Admin mới duyệt" });
  const now = Date.now();
  logChange(req.user, "order", o.id, o.id, "claimedBy", o.claimed_name, cr.requester_name);
  db.prepare("UPDATE orders SET claimed_by=?, claimed_name=?, claimed_at=?, updated_at=? WHERE id=?")
    .run(cr.requester_id, cr.requester_name, now, now, o.id);
  db.prepare("UPDATE claim_requests SET status='approved', resolved_at=? WHERE id=?").run(now, cr.id);
  db.prepare("UPDATE claim_requests SET status='rejected', resolved_at=? WHERE order_id=? AND status='pending'").run(now, o.id);
  notify([cr.requester_id], "claim-approved", `✅ ${req.user.name} đã duyệt — đơn ${o.id} (${o.store}) giờ là của bạn.`, "", o.team ? [o.team] : []);
  res.json({ order: orderFull(db.prepare("SELECT * FROM orders WHERE id=?").get(o.id), req.user) });
});
// Tự động duyệt xin đơn NGAY khi đủ 2 điều kiện:
//  1) chủ đơn "treo"/offline: không sửa gì trong 1 giờ qua (theo lịch sử sửa — offline cũng không sửa được);
//  2) đơn CHƯA có trạng thái xử lý (mọi dòng mua đều trống cột Trạng thái). Đơn đã chốt (Đã Up/Cancel) bỏ qua.
// Kiểm tra lúc gửi yêu cầu + mỗi phút (cho yêu cầu đang chờ mà chủ đơn trở thành treo sau đó).
// Nhiều người cùng xin 1 đơn → người xin SỚM NHẤT được duyệt, các yêu cầu khác tự bị từ chối.
const CLAIM_IDLE_MS = 60 * 60 * 1000;
function tryAutoApproveClaim(cr) {
  const now = Date.now(), cutoff = now - CLAIM_IDLE_MS;
  if (!cr || cr.status !== "pending") return false;
  const o = db.prepare("SELECT * FROM orders WHERE id=?").get(cr.order_id);
  if (!o || !o.claimed_by || o.claimed_by === cr.requester_id) return false;
  if (["Đã Up", "Đã Cancel"].includes(o.master_status)) return false;
  if (db.prepare("SELECT 1 FROM purchases WHERE order_id=? AND COALESCE(process_status,'')!='' LIMIT 1").get(o.id)) return false;   // đã có trạng thái
  if ((db.prepare("SELECT MAX(created_at) t FROM audit_log WHERE user_id=?").get(o.claimed_by).t || 0) > cutoff) return false;    // chủ đơn còn hoạt động
  const requester = db.prepare("SELECT active FROM users WHERE id=?").get(cr.requester_id);
  if (!requester || !requester.active) return false;
  // Người xin sớm nhất của đơn này (có thể không phải cr nếu nhiều người cùng xin).
  const first = db.prepare("SELECT cr.* FROM claim_requests cr JOIN users u ON u.id=cr.requester_id WHERE cr.order_id=? AND cr.status='pending' AND u.active=1 AND cr.requester_id!=? ORDER BY cr.created_at LIMIT 1").get(o.id, o.claimed_by) || cr;
  const oldOwner = o.claimed_by;
  db.transaction(() => {
    logChange({ id: "", name: "Tự động (chủ đơn treo 1h)" }, "order", o.id, o.id, "claimedBy", o.claimed_name, first.requester_name);
    db.prepare("UPDATE orders SET claimed_by=?, claimed_name=?, claimed_at=?, updated_at=? WHERE id=?")
      .run(first.requester_id, first.requester_name, now, now, o.id);
    db.prepare("UPDATE claim_requests SET status='approved', resolved_at=? WHERE id=?").run(now, first.id);
    db.prepare("UPDATE claim_requests SET status='rejected', resolved_at=? WHERE order_id=? AND status='pending'").run(now, o.id);
  })();
  notify([first.requester_id], "claim-approved", `✅ Tự động duyệt — đơn ${o.id} (${o.store}) giờ là của bạn (chủ đơn không hoạt động 1 giờ).`, "", o.team ? [o.team] : []);
  notify([oldOwner], "claim-approved", `⏱️ Đơn ${o.id} (${o.store}) đã tự chuyển cho ${first.requester_name} — bạn không hoạt động 1 giờ và đơn chưa có trạng thái.`, "", o.team ? [o.team] : []);
  return first.id === cr.id;
}
function autoApproveClaimsTick() {
  let n = 0;
  for (const cr of db.prepare("SELECT * FROM claim_requests WHERE status='pending' ORDER BY created_at").all())
    if (tryAutoApproveClaim(db.prepare("SELECT * FROM claim_requests WHERE id=?").get(cr.id))) n++;
  return n;
}
setInterval(() => { try { autoApproveClaimsTick(); } catch (e) { console.error("autoApproveClaims:", e.message); } }, 60000);
// Từ chối (chủ đơn/quản lý) hoặc người xin tự hủy.
app.post("/api/claim-requests/:id/reject", requireAuth, (req, res) => {
  const cr = db.prepare("SELECT * FROM claim_requests WHERE id=?").get(req.params.id);
  if (!cr || cr.status !== "pending") return res.status(404).json({ error: "Yêu cầu không tồn tại hoặc đã xử lý" });
  const o = db.prepare("SELECT * FROM orders WHERE id=?").get(cr.order_id);
  const isMgr = req.user.role === "Admin";
  const isOwner = o && o.claimed_by === req.user.id;
  const isRequester = cr.requester_id === req.user.id;
  if (!(isOwner || isMgr || isRequester)) return res.status(403).json({ error: "Không có quyền" });
  const selfCancel = isRequester && !isOwner && !isMgr;
  db.prepare("UPDATE claim_requests SET status=?, resolved_at=? WHERE id=?").run(selfCancel ? "canceled" : "rejected", Date.now(), cr.id);
  if (o) touchOrder(o.id);   // delta-sync: gỡ yêu cầu khỏi đơn
  if (!selfCancel) notify([cr.requester_id], "claim-rejected", `❌ Yêu cầu xin đơn ${cr.order_id} bị từ chối.`, "", o && o.team ? [o.team] : []);
  res.json({ ok: true });
});
// Danh sách yêu cầu xin đơn. Admin: tất cả; Leader: đơn thuộc team mình; Member: yêu cầu mình gửi hoặc gửi tới mình.
// ?status=pending (mặc định) | all (kèm lịch sử, 300 dòng gần nhất).
app.get("/api/claim-requests", requireAuth, (req, res) => {
  const u = req.user;
  if (!isOrderProcessor(u)) return res.json({ requests: [] });
  const all = req.query.status === "all";
  const rows = db.prepare(`SELECT cr.*, o.store, o.order_no, o.product, o.team, o.claimed_by, o.claimed_name
      FROM claim_requests cr LEFT JOIN orders o ON o.id = cr.order_id
      ${all ? "" : "WHERE cr.status='pending'"} ORDER BY cr.created_at DESC`).all();
  const ownerNames = Object.fromEntries(db.prepare("SELECT id, name FROM users").all().map((r) => [r.id, r.name]));
  const visible = rows.filter((r) => {
    if (u.role === "Admin") return true;
    if (r.requester_id === u.id || r.claimed_by === u.id || r.owner_id === u.id) return true;
    return u.role === "Leader" && !!r.team && (u.teamIds || []).includes(r.team);
  }).slice(0, all ? 300 : undefined);
  res.json({ requests: visible.map((r) => ({
    id: r.id, orderId: r.order_id, orderNo: r.order_no || "", store: r.store || "", product: r.product || "",
    requesterId: r.requester_id, requesterName: r.requester_name,
    ownerId: r.owner_id, ownerName: ownerNames[r.owner_id] || "",
    currentOwnerId: r.claimed_by || "", currentOwnerName: r.claimed_name || "",
    status: r.status, createdAt: r.created_at, resolvedAt: r.resolved_at || 0, orderGone: r.store == null,
  })) });
});

// Order-level notes (team members).
app.put("/api/orders/:id/notes", requireAuth, (req, res) => {
  const o = db.prepare("SELECT * FROM orders WHERE id=?").get(req.params.id);
  if (!o) return res.status(404).json({ error: "Không tìm thấy đơn" });
  if (!canTouchOrderTeam(req.user, o)) return res.status(403).json({ error: "Không có quyền" });
  const b = req.body || {};
  const noteMap = { note1: "note1", note2: "note2", note3: "note3", note4: "note4", staffNote: "staff_note" };
  const sets = [], vals = [];
  for (const [k, col] of Object.entries(noteMap)) if (k in b) { logChange(req.user, "order", o.id, o.id, k, o[col], b[k]); sets.push(`${col}=?`); vals.push(b[k]); }
  if (sets.length) {
    sets.push("updated_at=?"); vals.push(Date.now());
    db.prepare(`UPDATE orders SET ${sets.join(",")} WHERE id=?`).run(...vals, o.id);
  }
  // NV thêm/sửa "note cho Lister" → đóng dấu giờ + đặt lại "chưa xử lý" + báo Lister của store.
  if ("staffNote" in b && String(b.staffNote || "").trim() && String(b.staffNote) !== String(o.staff_note || "")) {
    db.prepare("UPDATE orders SET staff_note_at=?, staff_note_done=0 WHERE id=?").run(Date.now(), o.id);
    const lst = listersForStore(o.store, o.listed_by);
    if (lst.length) notify(lst, "staff-note", `📌 NV note đơn ${o.id} (${o.store}): ${String(b.staffNote).slice(0, 90)}`, "", o.team ? [o.team] : []);
  }
  res.json({ order: orderFull(db.prepare("SELECT * FROM orders WHERE id=?").get(o.id), req.user) });
});

// Balance thẻ: khi hàng đạt trạng thái "Đã xử lý" → ghi amount vào sổ (card_ledger).
// Sổ này KHÔNG bị trừ khi xóa hàng / xóa thẻ (không có cascade, delete purchase không đụng sổ).
const PROCESSED_STATUS = "Đã xử lý";
function creditCardLedger(p) {
  if (!p || !p.card) return;
  if (String(p.process_status || "").trim() !== PROCESSED_STATUS) return;
  db.prepare(`INSERT INTO card_ledger (purchase_id,card,amount,created_at) VALUES (?,?,?,?)
              ON CONFLICT(purchase_id) DO UPDATE SET card=excluded.card, amount=excluded.amount`)
    .run(p.id, p.card, Number(p.amount) || 0, Date.now());
}

// Purchases (one per card used on the order).
app.post("/api/orders/:id/purchases", requireAuth, (req, res) => {
  const o = db.prepare("SELECT * FROM orders WHERE id=?").get(req.params.id);
  if (!o) return res.status(404).json({ error: "Không tìm thấy đơn" });
  if (!canSeePurchases(req.user, o)) return res.status(403).json({ error: "Chỉ người nhận đơn mới thêm thẻ" });
  const b = req.body || {};
  if (plaintextCard(b)) return res.status(400).json({ error: "Thẻ phải ở dạng mã hóa — dùng Order Hub tại văn phòng (có khóa) để cấp/mã hóa thẻ, hoặc dán MÃ đã cấp." });
  const id = newId("pur");
  db.prepare(`INSERT INTO purchases (id,order_id,card,amount,name,order_number,email,tracking,phone,zip,process_status,created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, o.id, String(b.card || "").trim(), Number(b.amount) || 0, b.name || "", b.orderNumber || "", b.email || "",
         b.tracking || "", b.phone || "", b.zip || "", b.processStatus || "", Date.now());
  creditCardLedger(db.prepare("SELECT * FROM purchases WHERE id=?").get(id));
  touchOrder(o.id);
  res.json({ purchase: purchaseOut(db.prepare("SELECT * FROM purchases WHERE id=?").get(id)) });
});

app.put("/api/purchases/:pid", requireAuth, (req, res) => {
  const p = db.prepare("SELECT * FROM purchases WHERE id=?").get(req.params.pid);
  if (!p) return res.status(404).json({ error: "Không tìm thấy thẻ" });
  const o = db.prepare("SELECT * FROM orders WHERE id=?").get(p.order_id);
  if (!canSeePurchases(req.user, o)) return res.status(403).json({ error: "Chỉ người nhận đơn mới sửa thẻ" });
  const b = req.body || {};
  if (plaintextCard(b)) return res.status(400).json({ error: "Thẻ phải ở dạng mã hóa — dùng Order Hub tại văn phòng (có khóa), hoặc dán MÃ đã cấp." });
  const map = { card: "card", amount: "amount", name: "name", orderNumber: "order_number", email: "email",
    tracking: "tracking", phone: "phone", zip: "zip", processStatus: "process_status", site: "site" };
  // Must have a valid issued card before entering any other field.
  // effCard = GIÁ TRỊ ĐÃ MÃ HÓA (để so với validCardsSet vốn cũng là ciphertext).
  const effCard = ("card" in b) ? String(b.card || "").trim() : p.card;
  const touchesOther = Object.keys(b).some((k) => k !== "card" && k in map);
  if (touchesOther && !(effCard && cardExists(effCard)))
    return res.status(400).json({ error: "Phải nhập thẻ đã cấp vào ô Thẻ trước khi nhập thông tin khác" });
  // SITE BẮT BUỘC: không cho đặt "Đã xử lý" nếu chưa có Site.
  const effSite = ("site" in b) ? siteFromUrl(b.site) : (p.site || "");
  if ("processStatus" in b && String(b.processStatus) === PROCESSED_STATUS && !effSite)
    return res.status(400).json({ error: "Phải nhập Site (dán link) trước khi đặt trạng thái Đã xử lý." });
  const sets = [], vals = [];
  for (const [k, col] of Object.entries(map)) if (k in b) {
    const nv = col === "amount" ? (Number(b[k]) || 0)
      : k === "card" ? effCard
      : k === "site" ? siteFromUrl(b[k])       // nhân viên dán URL → lưu TÊN site (abc)
      : b[k];
    logChange(req.user, "purchase", p.id, p.order_id, k, p[col], nv);
    sets.push(`${col}=?`); vals.push(nv);
  }
  // stamp Time when the Order# value actually changes
  if ("orderNumber" in b && String(b.orderNumber) !== String(p.order_number || "")) { sets.push("order_time=?"); vals.push(Date.now()); }
  if (sets.length) db.prepare(`UPDATE purchases SET ${sets.join(",")} WHERE id=?`).run(...vals, p.id);
  if (sets.length) touchOrder(p.order_id);   // delta-sync: báo đơn cha đã đổi
  creditCardLedger(db.prepare("SELECT * FROM purchases WHERE id=?").get(p.id));   // ghi Balance nếu đã "Đã xử lý"
  // Notify the store's Lister(s) when an order gets a tracking (process status → "Có Tracking").
  if ("processStatus" in b && b.processStatus === "Có Tracking" && p.process_status !== "Có Tracking") {
    const listers = listersForStore(o.store, o.listed_by);
    if (listers.length)
      notify(listers, "lister-tracking", `🚚 Đơn ${o.id} (${o.store}) đã có tracking — đã mua hàng.`);
  }
  res.json({ purchase: purchaseOut(db.prepare("SELECT * FROM purchases WHERE id=?").get(p.id)) });
});

app.delete("/api/purchases/:pid", requireAuth, (req, res) => {
  const p = db.prepare("SELECT * FROM purchases WHERE id=?").get(req.params.pid);
  if (!p) return res.json({ ok: true });
  const o = db.prepare("SELECT * FROM orders WHERE id=?").get(p.order_id);
  if (!canSeePurchases(req.user, o)) return res.status(403).json({ error: "Chỉ người nhận đơn mới xóa thẻ" });
  removeDeliFiles(p.id);
  db.prepare("DELETE FROM purchases WHERE id=?").run(p.id);
  touchOrder(p.order_id);
  res.json({ ok: true });
});

// Ảnh deli: dán ảnh (data URL) → lưu file, phục vụ cho Lister gửi khách. NV (chủ đơn) hoặc Lister store/Admin.
function removeDeliFiles(pid) {
  try { for (const f of fs.readdirSync(deliDir)) if (f.startsWith(pid + ".")) fs.unlinkSync(path.join(deliDir, f)); } catch {}
}
app.post("/api/purchases/:pid/deli-image", requireAuth, (req, res) => {
  const p = db.prepare("SELECT * FROM purchases WHERE id=?").get(req.params.pid);
  if (!p) return res.status(404).json({ error: "Không tìm thấy thẻ/hàng" });
  const o = db.prepare("SELECT * FROM orders WHERE id=?").get(p.order_id);
  if (!canSeePurchases(req.user, o) && !canEditMasterOrder(req.user, o))
    return res.status(403).json({ error: "Không có quyền thêm ảnh cho đơn này" });
  const m = String(req.body.dataUrl || "").match(/^data:image\/(png|jpe?g|webp);base64,([A-Za-z0-9+/=]+)$/);
  if (!m) return res.status(400).json({ error: "Ảnh không hợp lệ" });
  const ext = m[1] === "jpeg" ? "jpg" : m[1];
  const buf = Buffer.from(m[2], "base64");
  if (buf.length > 12 * 1024 * 1024) return res.status(400).json({ error: "Ảnh quá lớn" });
  removeDeliFiles(p.id);
  fs.writeFileSync(path.join(deliDir, `${p.id}.${ext}`), buf);
  const url = `/uploads/deli/${p.id}.${ext}?v=${Date.now()}`;
  db.prepare("UPDATE purchases SET deli_image=? WHERE id=?").run(url, p.id);
  touchOrder(p.order_id);
  res.json({ purchase: purchaseOut(db.prepare("SELECT * FROM purchases WHERE id=?").get(p.id), !canSeePurchases(req.user, o)) });
});
app.delete("/api/purchases/:pid/deli-image", requireAuth, (req, res) => {
  const p = db.prepare("SELECT * FROM purchases WHERE id=?").get(req.params.pid);
  if (!p) return res.json({ ok: true });
  const o = db.prepare("SELECT * FROM orders WHERE id=?").get(p.order_id);
  if (!canSeePurchases(req.user, o) && !canEditMasterOrder(req.user, o)) return res.status(403).json({ error: "Không có quyền" });
  removeDeliFiles(p.id);
  db.prepare("UPDATE purchases SET deli_image='' WHERE id=?").run(p.id);
  touchOrder(p.order_id);
  res.json({ purchase: purchaseOut(db.prepare("SELECT * FROM purchases WHERE id=?").get(p.id), !canSeePurchases(req.user, o)) });
});

// ── Notifications + Telegram ──────────────────────────────────────────────────
function getTelegram() {
  const row = db.prepare("SELECT value FROM settings WHERE key='telegram'").get();
  try { return row ? JSON.parse(row.value) : { botToken: "", enabled: false }; } catch { return { botToken: "", enabled: false }; }
}
// Gọi Telegram API có timeout + trả lỗi rõ ràng (phân biệt lỗi mạng/chặn vs lỗi token/Telegram).
async function tgFetch(method, body) {
  const tg = getTelegram();
  if (!tg.botToken) return { ok: false, error: "Chưa cấu hình bot token" };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const r = await fetch(`https://api.telegram.org/bot${tg.botToken}/${method}`, {
      method: body ? "POST" : "GET",
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
    return await r.json().catch(() => ({ ok: false, error: "Telegram trả về phản hồi không hợp lệ" }));
  } catch (e) {
    return { ok: false, error: "Không kết nối được api.telegram.org (có thể bị chặn mạng ở VPS): " + (e.name === "AbortError" ? "quá thời gian chờ" : (e.message || e.name)) };
  } finally { clearTimeout(timer); }
}
async function sendTelegram(chatId, text) {
  const tg = getTelegram();
  if (!tg.enabled || !tg.botToken || !chatId) return;
  await tgFetch("sendMessage", { chat_id: chatId, text });
}
// Insert in-app notifications + push to Telegram for each target user.
// `teams` (id or array): the team(s) this notification concerns. A user who has
// muted ALL of those teams is skipped (both in-app + Telegram).
function notify(userIds, type, message, link = "", teams = []) {
  const now = Date.now();
  const teamList = (Array.isArray(teams) ? teams : [teams]).filter(Boolean);
  const ins = db.prepare("INSERT INTO notifications (id,user_id,type,message,link,read,created_at) VALUES (?,?,?,?,?,0,?)");
  for (const uid of [...new Set(userIds.filter(Boolean))]) {
    const u = db.prepare("SELECT telegram_chat_id, muted_teams FROM users WHERE id=?").get(uid);
    if (teamList.length && u) {
      const muted = JSON.parse(u.muted_teams || "[]");
      if (muted.length && teamList.every((t) => muted.includes(t))) continue;   // user muted this team
    }
    ins.run(newId("ntf"), uid, type, message, link, now);
    if (u && u.telegram_chat_id) sendTelegram(u.telegram_chat_id, message);
  }
}
// Team(s) a user belongs to (for tagging notifications by team).
const userTeams = (id) => { const r = db.prepare("SELECT team_ids FROM users WHERE id=?").get(id); return r ? JSON.parse(r.team_ids || "[]") : []; };
const adminIds = () => db.prepare("SELECT id FROM users WHERE active=1 AND role='Admin'").all().map((r) => r.id);
// Active Listers assigned to a given store (for store-scoped Lister notifications).
// Lister có orderScope "own" chỉ nhận báo về đơn chính mình list (listedBy).
const listersForStore = (store, listedBy) => {
  if (!store) return [];
  return db.prepare("SELECT id, store_names, order_scope FROM users WHERE active=1 AND role='Lister'").all()
    .filter((u) => JSON.parse(u.store_names || "[]").includes(store) && (u.order_scope !== "own" || u.id === listedBy)).map((u) => u.id);
};

// Set of user ids belonging to any of the given teams (for team-scoped card views).
function teammateIds(teamIds) {
  const set = new Set();
  if (!teamIds || !teamIds.length) return set;
  for (const u of db.prepare("SELECT id, team_ids FROM users").all()) {
    const t = JSON.parse(u.team_ids || "[]");
    if (teamIds.some((x) => t.includes(x))) set.add(u.id);
  }
  return set;
}
// Who to notify about a card request: all Admins + card-buyers sharing a team with
// the requester. (V3's buyer won't get Tín's requests; Admin always sees everything.)
function cardManagersForRequester(requesterId) {
  const r = db.prepare("SELECT team_ids FROM users WHERE id=?").get(requesterId);
  const reqTeams = r ? JSON.parse(r.team_ids || "[]") : [];
  const ids = [];
  for (const u of db.prepare("SELECT id, role, team_ids FROM users WHERE active=1 AND (role='Admin' OR can_buy_card=1)").all()) {
    if (u.role === "Admin") { ids.push(u.id); continue; }
    const t = JSON.parse(u.team_ids || "[]");
    if (reqTeams.some((x) => t.includes(x))) ids.push(u.id);
  }
  return ids;
}

// Thành viên đang online: hoạt động trong 2 phút gần đây.
app.get("/api/presence", requireAuth, (req, res) => {
  const cutoff = Date.now() - 120000;
  const rows = db.prepare("SELECT id,name,role,last_seen FROM users WHERE active=1 AND last_seen>=? ORDER BY name").all(cutoff);
  res.json({ count: rows.length, online: rows.map((u) => ({ id: u.id, name: u.name, role: u.role, lastSeen: u.last_seen })) });
});

app.get("/api/notifications", requireAuth, (req, res) => {
  const rows = db.prepare("SELECT * FROM notifications WHERE user_id=? ORDER BY created_at DESC LIMIT 50").all(req.user.id);
  const unread = db.prepare("SELECT COUNT(*) c FROM notifications WHERE user_id=? AND read=0").get(req.user.id).c;
  res.json({ unread, notifications: rows.map((n) => ({ id: n.id, type: n.type, message: n.message, link: n.link, read: !!n.read, createdAt: n.created_at })) });
});
app.post("/api/notifications/read", requireAuth, (req, res) => {
  db.prepare("UPDATE notifications SET read=1 WHERE user_id=?").run(req.user.id);
  res.json({ ok: true });
});
app.post("/api/notifications/clear-read", requireAuth, (req, res) => {
  const r = db.prepare("DELETE FROM notifications WHERE user_id=? AND read=1").run(req.user.id);
  res.json({ ok: true, deleted: r.changes });
});
app.delete("/api/notifications/:id", requireAuth, (req, res) => {
  db.prepare("DELETE FROM notifications WHERE id=? AND user_id=?").run(req.params.id, req.user.id);
  res.json({ ok: true });
});

// Telegram account linking (code-based).
const tgPending = new Map();   // code -> { userId, expires }
app.get("/api/telegram/status", requireAuth, (req, res) => {
  const u = db.prepare("SELECT telegram_chat_id FROM users WHERE id=?").get(req.user.id);
  const tg = getTelegram();
  res.json({ linked: !!(u && u.telegram_chat_id), enabled: !!(tg.enabled && tg.botToken) });
});
// Admin: kiểm tra VPS có gọi được Telegram không (chẩn đoán "không liên kết được").
app.get("/api/telegram/test", requireAuth, requireAdmin, async (req, res) => {
  const tg = getTelegram();
  if (!tg.botToken) return res.json({ ok: false, error: "Chưa nhập bot token ở Cấu hình" });
  const me = await tgFetch("getMe");
  if (me.ok) return res.json({ ok: true, username: me.result?.username || "", reachable: true });
  res.json({ ok: false, reachable: !/api\.telegram\.org/.test(me.error || ""), error: me.description || me.error || "Lỗi không rõ" });
});
app.post("/api/telegram/start-link", requireAuth, async (req, res) => {
  const tg = getTelegram();
  if (!tg.enabled || !tg.botToken) return res.status(400).json({ error: "Admin chưa bật Telegram trong Cấu hình" });
  const code = "LINK-" + crypto.randomBytes(3).toString("hex").toUpperCase();
  tgPending.set(code, { userId: req.user.id, expires: Date.now() + 10 * 60 * 1000 });
  await tgFetch("deleteWebhook");   // đảm bảo getUpdates hoạt động (nếu bot lỡ đặt webhook)
  const me = await tgFetch("getMe");
  if (!me.ok) return res.status(502).json({ error: me.description || me.error || "Không gọi được Telegram" });
  res.json({ code, botUsername: me.result?.username || "" });
});
app.post("/api/telegram/check-link", requireAuth, async (req, res) => {
  const tg = getTelegram();
  if (!tg.botToken) return res.status(400).json({ error: "Chưa cấu hình bot" });
  // Gộp TẤT CẢ mã còn hiệu lực của user (user có thể bấm "Bắt đầu" nhiều lần) → khớp bất kỳ mã nào đã gửi.
  const myCodes = [];
  for (const [code, info] of tgPending) if (info.userId === req.user.id && info.expires > Date.now()) myCodes.push(code);
  if (!myCodes.length) return res.status(400).json({ error: "Chưa bắt đầu liên kết hoặc đã hết hạn — bấm 'Bắt đầu' lại" });
  const upd = await tgFetch("getUpdates");
  if (!upd.ok) return res.status(502).json({ error: upd.description || upd.error || "Không lấy được tin nhắn từ Telegram" });
  const msgs = (upd.result || []).map((u) => u.message).filter(Boolean).reverse();
  const hit = msgs.find((m) => myCodes.some((c) => String(m.text || "").includes(c)));
  if (!hit) return res.json({ linked: false });
  db.prepare("UPDATE users SET telegram_chat_id=? WHERE id=?").run(String(hit.chat.id), req.user.id);
  for (const c of myCodes) tgPending.delete(c);
  sendTelegram(String(hit.chat.id), "✅ Liên kết Order Hub thành công! Bạn sẽ nhận thông báo tại đây.");
  res.json({ linked: true });
});
app.post("/api/telegram/unlink", requireAuth, (req, res) => {
  db.prepare("UPDATE users SET telegram_chat_id='' WHERE id=?").run(req.user.id);
  res.json({ ok: true });
});
// Gửi tin nhắn thử tới chính tài khoản đang đăng nhập (chẩn đoán "không nhận được thông báo").
app.post("/api/telegram/test-send", requireAuth, async (req, res) => {
  const u = db.prepare("SELECT telegram_chat_id FROM users WHERE id=?").get(req.user.id);
  if (!u || !u.telegram_chat_id) return res.json({ ok: false, error: "Tài khoản này chưa liên kết Telegram" });
  const tg = getTelegram();
  if (!tg.botToken) return res.json({ ok: false, error: "Chưa cấu hình bot token" });
  const r = await tgFetch("sendMessage", { chat_id: u.telegram_chat_id, text: "🔔 Tin nhắn thử từ Order Hub — nếu bạn thấy tin này nghĩa là thông báo Telegram đã hoạt động." });
  if (r.ok) return res.json({ ok: true, enabled: !!tg.enabled });
  res.json({ ok: false, enabled: !!tg.enabled, error: r.description || r.error || "Gửi thất bại" });
});

// Overdue check — notify assignee + admins once per order when past deadline (DD/MM; năm suy theo ngày tạo đơn).
function checkOverdue() {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const orders = db.prepare(
    "SELECT * FROM orders WHERE overdue_notified=0 AND deadline!='' AND master_status NOT IN ('Đã Up','Đã Cancel')").all();
  for (const o of orders) {
    const dl = deadlineDate(o.deadline, o.created_at);
    if (dl && dl < today) {
      // Oversight goes to the store's Lister(s); if the store has none, fall back to Admins.
      const listers = listersForStore(o.store, o.listed_by);
      const oversight = listers.length ? listers : adminIds();
      notify([o.claimed_by, ...oversight], "overdue", `⏰ Đơn ${o.id} (${o.store}) đã QUÁ HẠN xử lý: ${o.deadline}`, "", o.team ? [o.team] : []);
      db.prepare("UPDATE orders SET overdue_notified=1 WHERE id=?").run(o.id);
    }
  }
}
// Đơn từng bị báo quá hạn NHẦM NĂM (hạn tháng 1 năm sau) → gỡ dấu "đã báo" để đến hạn thật vẫn được báo.
{
  const n = new Date(), today = new Date(n.getFullYear(), n.getMonth(), n.getDate());
  const clear = db.prepare("UPDATE orders SET overdue_notified=0 WHERE id=?");
  for (const o of db.prepare("SELECT id, deadline, created_at FROM orders WHERE overdue_notified=1 AND master_status NOT IN ('Đã Up','Đã Cancel')").all()) {
    const dl = deadlineDate(o.deadline, o.created_at);
    if (dl && dl >= today) clear.run(o.id);
  }
}
setInterval(checkOverdue, 10 * 60 * 1000);
setTimeout(checkOverdue, 15000);

// ── Card system: requests (Sheet Yêu cầu) + issued cards (Sheet Mua thẻ) ──────
const COMPLETED_STATUS = "Đã Up";   // an order counts as completed at this master status

// Listing employees are restricted to the master sheet — no card access at all.
function blockLister(req, res, next) {
  if (req.user && req.user.role === "Lister") return res.status(403).json({ error: "Không có quyền truy cập thẻ" });
  next();
}

const cardCode = (seq) => "MT-" + String(seq || 0).padStart(4, "0");   // human-readable ID lệnh
function cardOut(r) {
  return {
    id: r.id, seq: r.seq, code: cardCode(r.seq), requesterId: r.requester_id, requesterName: r.requester_name,
    content: expandStateZip(r.content), card: r.card_value, status: r.status, period: r.period || "", adminNote: r.admin_note || "",
    reqNote: r.req_note || "", parsed: parseStateZipText(r.content),
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}
// Stats for an issued card: orders it paid for + completed count + profit share
// (profit split across cards by amount, counted only for "Đã Up" orders).
function cardStats(cardValue) {
  if (!cardValue) return { orders: [], profit: 0, completed: 0, balance: 0, sites: [] };
  const purs = db.prepare(`
    SELECT p.amount AS amount, o.id AS oid, o.master_status AS master, o.profit AS profit
    FROM purchases p JOIN orders o ON o.id = p.order_id WHERE p.card = ?`).all(cardValue);
  const sites = db.prepare("SELECT DISTINCT site FROM purchases WHERE card=? AND COALESCE(site,'')!='' ORDER BY site").all(cardValue).map((r) => r.site);
  const byOrder = {};
  // Balance = tổng đã ghi sổ khi hàng "Đã xử lý" (không bị trừ khi xóa hàng/xóa thẻ).
  const balance = db.prepare("SELECT COALESCE(SUM(amount),0) s FROM card_ledger WHERE card=?").get(cardValue).s;
  for (const p of purs) {
    if (!byOrder[p.oid]) byOrder[p.oid] = { oid: p.oid, master: p.master, profit: p.profit || 0, mine: 0 };
    byOrder[p.oid].mine += p.amount || 0;
  }
  const orders = [], list = Object.values(byOrder);
  let profit = 0, completed = 0;
  for (const info of list) {
    orders.push(info.oid);
    if (info.master === COMPLETED_STATUS) {
      completed++;
      // Chia profit theo TỶ LỆ SỐ TIỀN của các thẻ (chỉ purchases CÓ thẻ) để tổng qua các thẻ = đúng profit đơn.
      const total = db.prepare("SELECT COALESCE(SUM(amount),0) s FROM purchases WHERE order_id=? AND card!=''").get(info.oid).s;
      if (total > 0) {
        profit += info.profit * (info.mine / total);
      } else {
        // Không có số tiền → chia đều cho số thẻ (distinct) trên đơn, để không nhân đôi profit.
        const nCards = db.prepare("SELECT COUNT(DISTINCT card) c FROM purchases WHERE order_id=? AND card!=''").get(info.oid).c;
        profit += nCards > 0 ? info.profit / nCards : 0;
      }
    }
  }
  return { orders, profit: Math.round(profit * 100) / 100, completed, balance: Math.round(balance * 100) / 100, sites };
}
const cardOutFull = (r) => ({ ...cardOut(r), stats: cardStats(r.card_value) });
// Tính stats cho TẤT CẢ thẻ trong vài truy vấn (thay vì N+1 mỗi thẻ) — dùng cho danh sách.
function computeCardStatsMap() {
  const purs = db.prepare(`
    SELECT p.card AS card, p.order_id AS oid, p.amount AS amount, p.site AS site, o.master_status AS master, o.profit AS profit
    FROM purchases p JOIN orders o ON o.id = p.order_id WHERE p.card != ''`).all();
  const orderAgg = {};   // oid -> { total, cards:Set, master, profit }
  const cardAgg = {};    // card -> { orders:Set, mine:{oid:amount}, sites:Set }
  for (const p of purs) {
    const oa = orderAgg[p.oid] || (orderAgg[p.oid] = { total: 0, cards: new Set(), master: p.master, profit: p.profit || 0 });
    oa.total += p.amount || 0; oa.cards.add(p.card);
    const ca = cardAgg[p.card] || (cardAgg[p.card] = { orders: new Set(), mine: {}, sites: new Set() });
    ca.orders.add(p.oid); ca.mine[p.oid] = (ca.mine[p.oid] || 0) + (p.amount || 0);
    if (p.site) ca.sites.add(p.site);
  }
  const balMap = {};
  for (const r of db.prepare("SELECT card, COALESCE(SUM(amount),0) s FROM card_ledger GROUP BY card").all()) balMap[r.card] = r.s;
  const out = {};
  for (const [card, ca] of Object.entries(cardAgg)) {
    let profit = 0, completed = 0;
    for (const oid of ca.orders) {
      const oa = orderAgg[oid];
      if (oa.master === COMPLETED_STATUS) {
        completed++;
        const mine = ca.mine[oid] || 0;
        if (oa.total > 0) profit += oa.profit * (mine / oa.total);
        else profit += oa.cards.size > 0 ? oa.profit / oa.cards.size : 0;
      }
    }
    out[card] = { orders: [...ca.orders], profit: Math.round(profit * 100) / 100, completed, balance: Math.round((balMap[card] || 0) * 100) / 100, sites: [...ca.sites].sort() };
  }
  return out;
}
const EMPTY_CARD_STATS = { orders: [], profit: 0, completed: 0, balance: 0, sites: [] };
const statsFromMap = (map, card) => (card && map[card]) || EMPTY_CARD_STATS;
// Tính Ở NỀN — request chỉ đọc map có sẵn (không gánh việc quét toàn bộ purchases).
let _cardStatsCache = { at: 0, map: {} };
function refreshCardStats() { try { _cardStatsCache = { at: Date.now(), map: computeCardStatsMap() }; } catch {} }
function cardStatsMapCached() {
  if (!_cardStatsCache.at) refreshCardStats();   // lần đầu
  return _cardStatsCache.map;
}
// card_value → earliest order period that used it ("first-used month"); robust to op order.
function cardFirstMonths() {
  const m = {};
  for (const r of db.prepare(
    "SELECT p.card AS card, MIN(o.period) AS fm FROM purchases p JOIN orders o ON o.id=p.order_id WHERE p.card!='' AND o.period!='' GROUP BY p.card").all())
    m[r.card] = r.fm;
  return m;
}

// List: managers (Admin / canBuyCard) see all + stats; employees see only their own.
// Lọc theo THÁNG ở server (?month=YYYY-MM) để không trả hàng nghìn thẻ mỗi lần poll → đỡ lag.
let _cardReqCache = {};   // key(scope|month) -> { at, payload } — cache dùng-chung 20s cho danh sách thẻ
app.get("/api/card-requests", requireAuth, blockLister, (req, res) => {
  const u = req.user;
  const month = String(req.query.month || "").trim();
  const scopeKey = u.role === "Admin" ? "admin" : (u.canBuyCard ? `buyer:${(u.teamIds || []).slice().sort().join(",")}` : `emp:${u.id}`);
  const key = `${scopeKey}|${month || "active"}`;
  const c = _cardReqCache[key];
  if (c && Date.now() - c.at < 20000) return res.type("application/json").send(c.json);   // gửi chuỗi dựng sẵn (không stringify lại)

  const byMonth = month && month !== "all" ? " AND period=?" : "";
  const mp = byMonth ? [month] : [];
  const statsMap = cardStatsMapCached();
  const withStats = (r) => ({ ...cardOut(r), stats: statsFromMap(statsMap, r.card_value) });
  const monthsFor = (where, params) => db.prepare(`SELECT DISTINCT period FROM card_requests WHERE period!=''${where}`).all(...params).map((r) => r.period).sort().reverse();
  let payload;
  if (u.role === "Admin") {
    const rows = db.prepare(`SELECT * FROM card_requests WHERE 1=1${byMonth} ORDER BY created_at DESC`).all(...mp);
    payload = { requests: rows.map(withStats), manager: true, months: monthsFor("", []) };
  } else if (u.canBuyCard) {
    const mates = teammateIds(u.teamIds);
    const rows = db.prepare(`SELECT * FROM card_requests WHERE 1=1${byMonth} ORDER BY created_at DESC`).all(...mp)
      .filter((r) => r.requester_id === u.id || mates.has(r.requester_id));
    payload = { requests: rows.map(withStats), manager: true, months: monthsFor("", []) };
  } else {
    const rows = db.prepare(`SELECT * FROM card_requests WHERE requester_id=?${byMonth} ORDER BY created_at DESC`).all(u.id, ...mp);
    payload = { requests: rows.map(withStats), manager: false, months: monthsFor(" AND requester_id=?", [u.id]) };
  }
  const json = JSON.stringify(payload);
  _cardReqCache[key] = { at: Date.now(), json };
  res.type("application/json").send(json);
});

// Valid issued card values (for client-side validation in Sheet Con).
app.get("/api/card-values", requireAuth, blockLister, (req, res) => {
  res.json({ cards: db.prepare("SELECT DISTINCT card_value FROM card_requests WHERE card_value!=''").all().map((r) => r.card_value) });
});

// Yêu cầu thẻ theo form Bang + Zip của Mỹ → content chuẩn "Texas 78253". Bắt buộc đủ cả bang lẫn zip.
// Trang cũ chưa tải lại gửi chữ tự do (content) → cũng phải đúng form.
function requestContent(b) {
  const { state, zip, error } = readStateZip("state" in b ? `${b.state || ""} ${b.zip || ""}` : b.content);
  return error ? { error } : { content: stateZipText({ state, zip }) };
}
const cleanReqNote = (v) => String(v || "").trim().slice(0, 500);

// Employee creates a request.
app.post("/api/card-requests", requireAuth, blockLister, (req, res) => {
  const b = req.body || {};
  const form = requestContent(b);
  if (form.error) return res.status(400).json({ error: form.error });
  const reqNote = cleanReqNote(b.note);
  const id = newId("req"), now = Date.now();
  // High-water-mark counter → ID lệnh never reused even after deletions (for reconciliation).
  const high = Math.max(db.prepare("SELECT COALESCE(MAX(seq),0) m FROM card_requests").get().m, getSetting("cardSeqHigh", 0));
  const seq = high + 1;
  setSetting("cardSeqHigh", seq);
  db.prepare(`INSERT INTO card_requests (id,requester_id,requester_name,content,req_note,card_value,status,seq,period,created_at,updated_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, req.user.id, req.user.name, form.content, reqNote, "", "", seq, getActiveMonth(), now, now);
  _cardReqCache = {};
  notify(cardManagersForRequester(req.user.id), "card-request", `🎴 Yêu cầu thẻ mới từ ${req.user.name}: ${form.content.slice(0, 80)}${reqNote ? ` — ${reqNote.slice(0, 80)}` : ""}`, "", userTeams(req.user.id));
  const auto = runAutoAssign();   // có thẻ kho cùng bang → cấp ngay
  alertNotAutoAssigned(id);       // không cấp được → báo ngay cho Admin + người có quyền Kho thẻ
  res.json({ request: cardOut(db.prepare("SELECT * FROM card_requests WHERE id=?").get(id)), autoAssigned: auto > 0 && !!db.prepare("SELECT card_value FROM card_requests WHERE id=?").get(id).card_value });
});

// Update: owner edits content/status; manager fills card + status.
app.put("/api/card-requests/:id", requireAuth, blockLister, (req, res) => {
  const r = db.prepare("SELECT * FROM card_requests WHERE id=?").get(req.params.id);
  if (!r) return res.status(404).json({ error: "Không tìm thấy yêu cầu" });
  const u = req.user;
  const isManager = u.role === "Admin" || u.canBuyCard;
  const isOwner = r.requester_id === u.id;
  if (!isManager && !isOwner) return res.status(403).json({ error: "Không có quyền" });
  const b = req.body || {};
  if (plaintextCard(b)) return res.status(400).json({ error: "Thẻ phải ở dạng mã hóa — dùng Order Hub tại văn phòng (có khóa) để cấp thẻ." });
  // Chống gian lận: khi trạng thái hiện tại thuộc nhóm "thẻ hợp lệ" (vd Live/Sai bill) thì đã KHÓA —
  // nhân viên chỉ được đổi qua lại TRONG nhóm hợp lệ, không được chuyển sang nhóm khác (vd thẻ lỗi)
  // để né chỉ số đơn/thẻ. Nhóm thẻ lỗi/khác KHÔNG khóa (đổi sang hợp lệ thoải mái). Admin toàn quyền.
  if ("status" in b && u.role !== "Admin" && String(b.status) !== String(r.status || "")) {
    const validSet = new Set((getSetting("cardCountStatuses", ["Live Bill", "Sai bill"]) || []).map((s) => String(s).toLowerCase()));
    const curIsValid = validSet.has(String(r.status || "").toLowerCase());
    const newIsValid = validSet.has(String(b.status || "").toLowerCase());
    if (curIsValid && !newIsValid)
      return res.status(403).json({ error: "Thẻ hợp lệ đã khóa — chỉ đổi trong nhóm hợp lệ (Admin mới đổi khác)." });
  }
  if ("state" in b || ("content" in b && b.content !== r.content)) {
    const form = requestContent(b);
    if (form.error) return res.status(400).json({ error: form.error });
    b.content = form.content;
  }
  const sets = [], vals = [];
  if ("content" in b && (isOwner || u.role === "Admin")) { sets.push("content=?"); vals.push(b.content); }
  if ("note" in b && (isOwner || u.role === "Admin")) { sets.push("req_note=?"); vals.push(cleanReqNote(b.note)); }
  if ("status" in b && (isOwner || isManager)) { sets.push("status=?"); vals.push(b.status); }
  if ("card" in b && isManager) { sets.push("card_value=?"); vals.push(String(b.card || "").trim()); }
  if ("adminNote" in b && isManager) { sets.push("admin_note=?"); vals.push(String(b.adminNote || "")); }
  if (sets.length) { sets.push("updated_at=?"); vals.push(Date.now()); db.prepare(`UPDATE card_requests SET ${sets.join(",")} WHERE id=?`).run(...vals, r.id); _cardReqCache = {}; }   // reset cache → poll thấy trạng thái mới ngay, không chờ hết 20s
  // Đồng bộ KHO THẺ: cấp thẻ này cho yêu cầu → nếu thẻ có trong kho & CHƯA ghi người nhận thì tự ghim
  // tên người yêu cầu (khớp theo ciphertext — mã hóa tất định nên cùng thẻ = cùng ciphertext).
  if ("card" in b && isManager) {
    const cv = String(b.card || "").trim();
    if (cv) db.prepare(`UPDATE card_stock SET recipient=?, assigned_at=?
      WHERE id = (SELECT id FROM card_stock WHERE card_value=? AND COALESCE(recipient,'')='' ORDER BY created_at ASC LIMIT 1)`)
      .run(r.requester_name, Date.now(), cv);
  }
  // notify: card issued → requester; status changed → card managers
  // KHÔNG đưa số thẻ (plaintext) vào thông báo — tránh rò ra bảng notifications.
  if ("card" in b && b.card && !r.card_value)
    notify([r.requester_id], "card-issued", `✅ Thẻ đã được cấp cho yêu cầu của bạn (xem ở mục Yêu cầu thẻ).`);
  if ("status" in b && b.status && b.status !== r.status)
    notify(cardManagersForRequester(r.requester_id), "card-status", `🔄 Trạng thái thẻ "${r.content || r.requester_name}" → ${b.status} (NV ${r.requester_name})`, "", userTeams(r.requester_id));
  if ("content" in b && !r.card_value) { runAutoAssign(); if (b.content !== r.content) alertNotAutoAssigned(r.id); }   // sửa bang/zip → thử cấp lại từ kho, vẫn không được thì báo ngay
  const updated = db.prepare("SELECT * FROM card_requests WHERE id=?").get(r.id);
  res.json({ request: isManager ? cardOutFull(updated) : cardOut(updated) });
});

app.delete("/api/card-requests/:id", requireAuth, blockLister, (req, res) => {
  const r = db.prepare("SELECT * FROM card_requests WHERE id=?").get(req.params.id);
  if (!r) return res.json({ ok: true });
  // Người mua thẻ chỉ xóa được yêu cầu của người CÙNG TEAM (đúng phạm vi họ thấy ở trang Mua thẻ).
  const buyerOk = req.user.canBuyCard && teammateIds(req.user.teamIds).has(r.requester_id);
  if (r.requester_id !== req.user.id && req.user.role !== "Admin" && !buyerOk) return res.status(403).json({ error: "Không có quyền" });
  // Người xóa đang thấy yêu cầu CHƯA có thẻ, nhưng thẻ vừa được cấp xong → không xóa nhầm (kể cả Admin).
  if (r.card_value && req.query.onlyEmpty) return res.status(409).json({ error: "Yêu cầu này vừa được cấp thẻ — chưa xóa. Xem lại rồi thử lại." });
  // Once a card has been issued, employees can't delete (kept for reconciliation).
  // Admin can always delete.
  if (r.card_value && req.user.role !== "Admin")
    return res.status(409).json({ error: "Đã cấp thẻ — không thể xóa (giữ lại để đối chiếu)" });
  const stock = db.transaction(() => {
    db.prepare("DELETE FROM card_requests WHERE id=?").run(r.id);
    return returnCardToStock(r);
  })();
  _cardReqCache = {};
  const reassigned = stock === "returned" ? runAutoAssign() : 0;   // thẻ vừa về kho → cấp cho yêu cầu khác đang chờ (nếu có)
  res.json({ ok: true, stock, reassigned });
});
// Xóa yêu cầu đã cấp thẻ → trả thẻ về Kho thẻ (bỏ người nhận), giữ nguyên kho auto / lưu trữ.
// CHỈ trả thẻ còn dùng được: trạng thái còn trống hoặc "Đã cấp", chưa gắn vào đơn nào, không có yêu cầu khác đang giữ.
// Trả về: "returned" | "used" (đã dùng / có trạng thái bill, lỗi) | "none" (thẻ không lấy từ kho) | "".
function returnCardToStock(r) {
  if (!r.card_value) return "";
  const c = db.prepare(`SELECT id FROM card_stock WHERE card_value=? AND COALESCE(recipient,'')!=''
    ORDER BY (recipient=?) DESC, assigned_at DESC LIMIT 1`).get(r.card_value, r.requester_name);
  if (!c) return "none";
  const usable = !r.status || String(r.status).toLowerCase() === String(issuedStatus()).toLowerCase();
  if (!usable || db.prepare("SELECT 1 FROM purchases WHERE card=? LIMIT 1").get(r.card_value)
    || db.prepare("SELECT 1 FROM card_requests WHERE card_value=? LIMIT 1").get(r.card_value)) return "used";
  db.prepare("UPDATE card_stock SET recipient='', assigned_at=0 WHERE id=?").run(c.id);
  return "returned";
}

// Danh sách SITE đã từng xử lý (cho dropdown gợi ý ở cột Site, Sheet Con).
app.get("/api/sites", requireAuth, (req, res) => {
  res.json({ sites: db.prepare("SELECT DISTINCT site FROM purchases WHERE COALESCE(site,'')!='' ORDER BY site").all().map((r) => r.site) });
});

// ── TỰ CẤP THẺ TỪ KHO theo yêu cầu: BẮT BUỘC cùng bang, ưu tiên zip của thẻ gần zip yêu cầu nhất ──
// Nội dung yêu cầu là chữ tự do ("Texas 78253", "ny", "Maryland 20715 ko tien", "MI 49093") → đọc bang + zip.
// Tên dài trước ("west virginia" trước "virginia", "arkansas" trước "kansas").
const STATE_NAMES = Object.entries(US_STATES).sort((a, b) => b[1].length - a[1].length);
function parseStateZipText(text) {
  let t = " " + String(text || "").toLowerCase()
    .replace(/([a-z])(\d)/g, "$1 $2").replace(/(\d)([a-z])/g, "$1 $2")   // "Florida33032" → "florida 33032"
    .replace(/[^a-z0-9]+/g, " ").trim() + " ";
  t = t.replace(/ (newyork|nyork|nyc) /g, " new york ").replace(/ washington d ?c /g, " district of columbia ");                 // viết dính / tắt hay gặp
  const zm = t.match(/ (\d{5})(?: \d{4})? /);
  const zip = zm ? zm[1] : "";
  for (const [code, name] of STATE_NAMES) if (t.includes(" " + name + " ")) return { state: code, zip };
  // Không có tên đầy đủ → mã 2 chữ: ưu tiên từ ĐẦU TIÊN ("ny", "MI 49093"), sau đó từ đứng ngay trước zip.
  const words = t.trim().split(" ");
  if (US_STATES[(words[0] || "").toUpperCase()]) return { state: words[0].toUpperCase(), zip };
  if (zip) { const i = words.indexOf(zip); const w = (words[i - 1] || "").toUpperCase(); if (i > 0 && US_STATES[w]) return { state: w, zip }; }
  // Gõ sai tên bang ("Texax 75032", "Indian 46514") nhưng có zip → suy bang từ 3 số đầu của zip.
  if (zip) return { state: stateFromZip(zip), zip };
  return { state: "", zip };
}
const autoAssignEnabled = () => getSetting("autoAssignCards", true) !== false;
// Nhân viên TẮT tự cấp (danh sách loại trừ → nhân viên mới mặc định ĐƯỢC tự cấp).
const autoCardOffUsers = () => new Set(getSetting("autoCardOffUsers", []) || []);
// Chọn thẻ kho còn trống CÙNG BANG; zip gần nhất (|zip thẻ − zip yêu cầu| nhỏ nhất); thẻ không zip xếp sau;
// yêu cầu không có zip → thẻ nhập kho sớm nhất.
// Giới hạn khoảng cách theo TỪNG BANG (dặm), chỉnh ở "Đơn chưa xử lý theo bang": { TX: 100 }. Không nhập = không giới hạn.
const maxMilesOf = (state) => Number((getSetting("cardMaxMiles", {}) || {})[state]) || 0;
// Thẻ có đủ gần để cấp không. Bang có giới hạn mà thẻ thiếu zip / zip lạ → không chắc gần → không cấp.
// Yêu cầu cũ không ghi zip → không so được, coi như không giới hạn.
function cardNearEnough(state, reqZip, cardZip) {
  const max = maxMilesOf(state);
  if (!max || !reqZip || reqZip === cardZip) return true;
  const mi = zipMiles(reqZip, cardZip);
  return mi != null && mi <= max;
}
function pickStockCard(state, zip) {
  // CHỈ lấy từ KHO AUTO (pool='auto'); kho lưu trữ không bao giờ tự cấp.
  const free = db.prepare("SELECT * FROM card_stock WHERE COALESCE(recipient,'')='' AND card_value!='' AND pool='auto' ORDER BY created_at ASC").all()
    .map((c) => ({ c, p: parseStateZipText(c.state_zip) })).filter((x) => x.p.state === state && cardNearEnough(state, zip, x.p.zip));
  if (!free.length) return null;
  // Gần nhất theo số dặm; cùng vùng (cùng dặm) thì zip sát số hơn; thẻ không zip xếp sau.
  const miles = (x) => { const m = zip && x.p.zip ? zipMiles(zip, x.p.zip) : null; return m == null ? 99999 : m; };
  const diff = (x) => (zip && x.p.zip) ? Math.abs(Number(x.p.zip) - Number(zip)) : 99999;
  free.sort((a, b) => miles(a) - miles(b) || diff(a) - diff(b) || a.c.created_at - b.c.created_at);
  return free[0].c;
}
// Trạng thái ghi vào yêu cầu khi tự cấp xong (lấy đúng chữ đang khai trong Cấu hình nếu có).
const issuedStatus = () => (getSetting("cardStatuses", []) || []).find((s) => String(s).trim().toLowerCase() === "đã cấp") || "Đã cấp";
// Quét yêu cầu CHƯA có thẻ (cũ nhất trước) → cấp thẻ kho phù hợp. Gọi khi có yêu cầu mới / sửa nội dung / thêm thẻ kho.
function autoAssignCards() {
  if (!autoAssignEnabled()) return 0;
  let n = 0;
  const pending = db.prepare("SELECT * FROM card_requests WHERE COALESCE(card_value,'')='' AND COALESCE(status,'')='' ORDER BY created_at ASC").all();
  const off = autoCardOffUsers();
  for (const r of pending) {
    if (off.has(r.requester_id)) continue;   // nhân viên này không được tự cấp → cấp tay
    const { state, zip } = parseStateZipText(r.content);
    if (!state) continue;
    const c = pickStockCard(state, zip);
    if (!c) continue;
    const now = Date.now();
    const note = `🤖 Tự cấp từ kho (${c.state_zip || state}) cho yêu cầu ${state}${zip ? " " + zip : ""}`;
    db.transaction(() => {
      db.prepare("UPDATE card_requests SET card_value=?, status=?, admin_note=CASE WHEN COALESCE(admin_note,'')='' THEN ? ELSE admin_note || ' | ' || ? END, updated_at=? WHERE id=? AND COALESCE(card_value,'')=''")
        .run(c.card_value, issuedStatus(), note, note, now, r.id);
      db.prepare("UPDATE card_stock SET recipient=?, assigned_at=? WHERE id=?").run(r.requester_name, now, c.id);
    })();
    notify([r.requester_id], "card-issued", `✅ Thẻ đã được tự cấp từ kho cho yêu cầu "${String(r.content || "").slice(0, 40)}" (xem ở mục Yêu cầu thẻ).`);
    n++;
  }
  if (n) _cardReqCache = {};
  return n;
}
const runAutoAssign = () => { try { return autoAssignCards(); } catch (e) { console.error("autoAssignCards", e); return 0; } };

// ── BÁO HẾT THẺ qua Telegram, 15 phút/lần, tới khi hết yêu cầu bị thiếu thẻ ──
// Chỉ báo yêu cầu đáng lẽ được tự cấp (đang bật, nhân viên được tự cấp, đọc được bang) mà Kho auto không còn thẻ bang đó.
// Chỉ gửi người vào được Kho thẻ: Admin + người có quyền Kho thẻ (kho không chia team → nhận mọi team, trừ team đã tắt thông báo).
function outOfCardTick() {
  if (!autoAssignEnabled()) return;
  const tg = getTelegram(); if (!tg.enabled || !tg.botToken) return;
  runAutoAssign();   // kho vừa có thẻ thì cấp trước, còn thiếu mới báo
  const off = autoCardOffUsers(), byUser = new Map();
  const receivers = db.prepare("SELECT id, telegram_chat_id, muted_teams FROM users WHERE active=1 AND (role='Admin' OR can_card_stock=1) AND COALESCE(telegram_chat_id,'')!=''").all();
  for (const r of db.prepare("SELECT * FROM card_requests WHERE COALESCE(card_value,'')='' AND COALESCE(status,'')='' ORDER BY created_at ASC").all()) {
    if (off.has(r.requester_id)) continue;
    const { state, zip } = parseStateZipText(r.content);
    if (!state || pickStockCard(state, zip)) continue;
    const teams = userTeams(r.requester_id);
    for (const u of receivers) {
      const muted = JSON.parse(u.muted_teams || "[]");
      if (teams.length && teams.every((t) => muted.includes(t))) continue;
      if (!byUser.has(u.id)) byUser.set(u.id, { chat: u.telegram_chat_id, states: {} });
      const st = byUser.get(u.id).states;
      (st[state] || (st[state] = [])).push({ zip, text: `${r.requester_name}${zip ? " " + zip : ""}` });
    }
  }
  if (!byUser.size) return;
  const hint = outOfCardHint();
  const sentTo = new Set();
  for (const { chat, states } of byUser.values()) {
    if (sentTo.has(chat)) continue;   // 2 tài khoản chung 1 Telegram → gửi 1 lần
    sentTo.add(chat);
    const list = Object.entries(states).sort((a, b) => b[1].length - a[1].length);
    const total = list.reduce((n, [, w]) => n + w.length, 0);
    const lines = list.map(([s, w]) => `• ${stateName(s)}: ${w.length} yêu cầu (${w.slice(0, 5).map((x) => x.text).join(", ")}${w.length > 5 ? "…" : ""})${hint(s, w)}`);
    sendTelegram(chat, `⚠️ HẾT THẺ trong Kho auto cấp — ${total} yêu cầu đang chờ:\n${lines.join("\n")}`);
  }
}
// Gợi ý kèm báo hết thẻ. Thẻ trống cùng bang: ở Kho lưu trữ mà đủ gần → gợi ý chuyển kho; ở Kho auto → có thẻ nhưng quá xa.
function outOfCardHint() {
  const freeCards = db.prepare("SELECT state_zip, pool FROM card_stock WHERE COALESCE(recipient,'')='' AND card_value!=''").all()
    .map((c) => ({ auto: c.pool === "auto", ...parseStateZipText(c.state_zip) })).filter((c) => c.state);
  return (state, waits) => {
    const same = freeCards.filter((c) => c.state === state), max = maxMilesOf(state);
    const store = same.filter((c) => !c.auto && waits.some((w) => cardNearEnough(state, w.zip, c.zip))).length;
    const far = same.filter((c) => c.auto).length;
    return (far ? ` — còn ${far} thẻ nhưng xa hơn ${max} dặm${same.some((c) => c.auto && !c.zip) ? " hoặc chưa ghi zip" : ""}` : "") + (store ? ` — Kho lưu trữ còn ${store} thẻ` : "");
  };
}
// Yêu cầu MỚI (hoặc vừa sửa nội dung) mà KHÔNG tự cấp được → báo NGAY (web + Telegram) cho Admin + người có quyền Kho thẻ.
// Bỏ qua khi tự cấp đang tắt / nhân viên không được tự cấp (yêu cầu đó vốn cấp tay). Sau đó vẫn nhắc 15 phút/lần như cũ.
function alertNotAutoAssigned(reqId) {
  try {
    if (!autoAssignEnabled()) return;
    const r = db.prepare("SELECT * FROM card_requests WHERE id=?").get(reqId);
    if (!r || r.card_value || r.status || autoCardOffUsers().has(r.requester_id)) return;
    const { state, zip } = parseStateZipText(r.content);
    if (state && pickStockCard(state, zip)) return;
    const why = state
      ? `Kho auto cấp không còn thẻ ${stateName(state)} phù hợp${outOfCardHint()(state, [{ zip }])}`
      : "không đọc được bang trong nội dung yêu cầu";
    const ids = db.prepare("SELECT id FROM users WHERE active=1 AND (role='Admin' OR can_card_stock=1)").all().map((u) => u.id);
    notify(ids, "card-out", `⚠️ KHÔNG TỰ CẤP ĐƯỢC thẻ cho yêu cầu của ${r.requester_name}: "${String(r.content || "").slice(0, 60)}" — ${why}. Cần cấp tay hoặc thêm thẻ vào kho.`, "", userTeams(r.requester_id));
  } catch (e) { console.error("alertNotAutoAssigned", e); }
}
setInterval(() => { try { outOfCardTick(); } catch (e) { console.error("outOfCardTick", e); } }, 15 * 60 * 1000);

// ── Kho thẻ (card_stock): thẻ Admin/người mua nhập sẵn, mã hóa; ghim tên người nhận khi giao ──
const isCardManager = (u) => u.role === "Admin" || u.canCardStock;   // Admin hoặc người được Admin cấp quyền Kho thẻ
const cardStockOut = (r) => ({ id: r.id, card: r.card_value, note: r.note || "", recipient: r.recipient || "",
  stateZip: expandStateZip(r.state_zip || ""), parsed: parseStateZipText(r.state_zip), pool: r.pool === "auto" ? "auto" : "store", assignedAt: r.assigned_at || 0, createdAt: r.created_at });

// Cấu hình tự cấp (người quản lý Kho thẻ): bật/tắt chung + chọn nhân viên được tự cấp.
app.get("/api/card-stock/auto-config", requireAuth, (req, res) => {
  if (!isCardManager(req.user)) return res.status(403).json({ error: "Không có quyền" });
  const off = autoCardOffUsers();
  const users = db.prepare("SELECT id,name,role,team_ids FROM users WHERE active=1 AND role!='Lister' ORDER BY name").all()
    .map((u) => ({ id: u.id, name: u.name, role: u.role, teamIds: JSON.parse(u.team_ids || "[]"), auto: !off.has(u.id) }));
  res.json({ enabled: autoAssignEnabled(), users });
});
app.put("/api/card-stock/auto-config", requireAuth, (req, res) => {
  if (!isCardManager(req.user)) return res.status(403).json({ error: "Không có quyền" });
  const b = req.body || {};
  if ("enabled" in b) setSetting("autoAssignCards", !!b.enabled);
  if (b.userId) {
    const off = autoCardOffUsers();
    if (b.auto) off.delete(String(b.userId)); else off.add(String(b.userId));
    setSetting("autoCardOffUsers", [...off]);
  }
  runAutoAssign();   // vừa bật lại → cấp ngay cho yêu cầu đang chờ
  res.json({ ok: true });
});

// Đặt khoảng cách tối đa (dặm) cho 1 bang; để trống / 0 = không giới hạn.
app.put("/api/card-stock/max-miles", requireAuth, (req, res) => {
  if (!isCardManager(req.user)) return res.status(403).json({ error: "Không có quyền" });
  const state = String(req.body?.state || "").toUpperCase(), raw = String(req.body?.miles ?? "").trim();
  if (!Object.hasOwn(US_STATES, state)) return res.status(400).json({ error: "Không có bang này" });
  if (raw && !/^\d{1,4}$/.test(raw)) return res.status(400).json({ error: "Khoảng cách phải là số dặm (0–9999), để trống = không giới hạn." });
  const all = { ...(getSetting("cardMaxMiles", {}) || {}) };
  if (Number(raw)) all[state] = Number(raw); else delete all[state];
  setSetting("cardMaxMiles", all);
  const autoAssigned = runAutoAssign();   // nới khoảng cách → cấp ngay cho yêu cầu đang chờ
  res.json({ ok: true, maxMiles: all, autoAssigned });
});

app.get("/api/card-stock", requireAuth, (req, res) => {
  if (!isCardManager(req.user)) return res.status(403).json({ error: "Không có quyền" });
  const rows = db.prepare("SELECT * FROM card_stock ORDER BY created_at DESC").all();
  res.json({ cards: rows.map(cardStockOut) });
});

// Thêm thẻ vào kho — 1 hoặc nhiều (rows). Thẻ phải ĐÃ MÃ HÓA (ciphertext) — mã hóa ở trình duyệt.
app.post("/api/card-stock", requireAuth, (req, res) => {
  if (!isCardManager(req.user)) return res.status(403).json({ error: "Không có quyền" });
  const b = req.body || {};
  const list = Array.isArray(b.rows) ? b.rows : [{ card: b.card, note: b.note, stateZip: b.stateZip }];
  const ins = db.prepare("INSERT INTO card_stock (id,card_value,note,state_zip,pool,recipient,assigned_at,created_by,created_at) VALUES (?,?,?,?,?,?,0,?,?)");
  const inStock = db.prepare("SELECT 1 FROM card_stock WHERE card_value=? LIMIT 1");
  let added = 0, duplicates = 0, now = Date.now();
  const seen = new Set();
  const tx = db.transaction((rows) => {
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i] || {};
      const card = String(r.card || "").trim();
      if (!card) continue;
      if (plaintextCard({ card })) return "PLAINTEXT";
      // Thẻ TRÙNG (đã có trong kho, hoặc lặp lại trong cùng lượt) → không thêm.
      if (seen.has(card) || inStock.get(card)) { duplicates++; continue; }
      seen.add(card);
      ins.run(newId("stk"), card, String(r.note || ""), fixStateByZip(r.stateZip),
        (r.pool || b.pool) === "auto" ? "auto" : "store", "", req.user.id, now + (rows.length - i));
      added++;
    }
  });
  const bad = tx(list);
  if (bad === "PLAINTEXT") return res.status(400).json({ error: "Thẻ phải ở dạng mã hóa — cần ở văn phòng (có khóa) hoặc đã nhập khóa." });
  if (!added && duplicates) return res.status(409).json({ error: duplicates > 1 ? `Cả ${duplicates} thẻ đã có trong kho — không thêm.` : "Thẻ này đã có trong kho — không thêm.", duplicates });
  const autoAssigned = added ? runAutoAssign() : 0;   // thẻ mới vào kho → cấp cho yêu cầu đang chờ cùng bang
  res.json({ ok: true, added, duplicates, autoAssigned });
});

// Điền bang + zip cho NHIỀU thẻ kho một lượt (trình duyệt đọc từ nội dung thẻ, máy chủ chỉ nhận bang + zip).
// Chỉ ghi vào thẻ CÒN TRỐNG ô này hoặc thẻ có bang không khớp zip. Ghi xong hết mới tự cấp → chọn đúng thẻ zip gần nhất.
app.post("/api/card-stock/state-zips", requireAuth, (req, res) => {
  if (!isCardManager(req.user)) return res.status(403).json({ error: "Không có quyền" });
  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  let updated = 0;
  db.transaction(() => {
    for (const it of items) {
      const r = db.prepare("SELECT id, state_zip FROM card_stock WHERE id=?").get(String(it?.id || ""));
      const p = readStateZip(fixStateByZip(it?.stateZip));
      if (!r || p.error) continue;
      const cur = parseStateZipText(r.state_zip), byZip = cur.zip ? stateFromZip(cur.zip) : "";
      if ((r.state_zip || "").trim() && !(byZip && byZip !== cur.state)) continue;
      db.prepare("UPDATE card_stock SET state_zip=? WHERE id=?").run(stateZipText(p), r.id);
      updated++;
    }
  })();
  res.json({ ok: true, updated, autoAssigned: updated ? runAutoAssign() : 0 });
});

// Sửa thẻ kho: card / note / recipient. Ghim recipient lần đầu → đóng dấu thời điểm giao.
app.put("/api/card-stock/:id", requireAuth, (req, res) => {
  if (!isCardManager(req.user)) return res.status(403).json({ error: "Không có quyền" });
  const r = db.prepare("SELECT * FROM card_stock WHERE id=?").get(req.params.id);
  if (!r) return res.status(404).json({ error: "Không tìm thấy thẻ" });
  const b = req.body || {};
  if (plaintextCard(b)) return res.status(400).json({ error: "Thẻ phải ở dạng mã hóa." });
  if ("card" in b && String(b.card || "").trim() && db.prepare("SELECT 1 FROM card_stock WHERE card_value=? AND id!=? LIMIT 1").get(String(b.card).trim(), r.id))
    return res.status(409).json({ error: "Thẻ này đã có trong kho — không đổi." });
  const sets = [], vals = [];
  if ("card" in b) { sets.push("card_value=?"); vals.push(String(b.card || "").trim()); }
  if ("note" in b) { sets.push("note=?"); vals.push(String(b.note || "")); }
  if ("stateZip" in b) { sets.push("state_zip=?"); vals.push(fixStateByZip(b.stateZip)); }
  if ("pool" in b) { sets.push("pool=?"); vals.push(b.pool === "auto" ? "auto" : "store"); }
  if ("recipient" in b) {
    const name = String(b.recipient || "").trim();
    sets.push("recipient=?"); vals.push(name);
    // Ghim lần đầu (trước trống, giờ có tên) → lưu thời điểm giao; xóa tên → xóa dấu.
    if (name && !(r.recipient || "").trim()) { sets.push("assigned_at=?"); vals.push(Date.now()); }
    if (!name) { sets.push("assigned_at=?"); vals.push(0); }
  }
  if (sets.length) db.prepare(`UPDATE card_stock SET ${sets.join(",")} WHERE id=?`).run(...vals, r.id);
  if ("stateZip" in b || "recipient" in b || "card" in b || "pool" in b) runAutoAssign();   // thẻ vừa có bang / được trả lại kho → thử cấp
  res.json({ card: cardStockOut(db.prepare("SELECT * FROM card_stock WHERE id=?").get(r.id)) });
});

// Thống kê đơn CHƯA XỬ LÝ theo Bang → Zip (để chuẩn bị thẻ đúng vùng).
// Chưa xử lý = chưa Đã Up/Đã Cancel và chưa dòng mua nào có Trạng thái xử lý.
// Bang/Zip lấy từ dòng "City, ST 12345(-6789)" trong Address. Kèm số thẻ kho còn trống cùng bang/zip.
const parseStateZip = (addr) => {
  const m = String(addr || "").match(/,\s*([A-Za-z]{2})\s+(\d{5})(?:-\d{4})?\s*(?:\r?\n|$)/);
  return m ? { state: m[1].toUpperCase(), zip: m[2] } : null;
};
// 🧮 THẺ CẦN CHUẨN BỊ theo bang = đơn chưa xử lý × (thẻ/đơn theo lịch sử) − thẻ trống trong kho.
// Thẻ/đơn của 1 bang = số thẻ đã dùng trên các đơn bang đó ÷ số đơn bang đó đã note "Đã xử lý" trong N ngày gần nhất.
// Bang ít dữ liệu (< 5 đơn) → dùng tỉ lệ chung của mọi bang.
// 📍 Bảng cho NHÂN VIÊN (trang Yêu cầu thẻ): theo bang — số đơn CHƯA XỬ LÝ + số thẻ còn trống ở 🤖 Kho auto cấp.
// Admin / quản lý kho thẻ xem đơn toàn công ty; nhân viên khác chỉ đơn của team mình. Không trả nội dung thẻ.
let _stateBoardCache = {};
app.get("/api/card-requests/state-board", requireAuth, blockLister, (req, res) => {
  const all = req.user.role === "Admin" || isCardManager(req.user);
  const teams = all ? null : [...(req.user.teamIds || [])].sort();
  const key = teams ? teams.join(",") : "*", now = Date.now(), c = _stateBoardCache[key];
  if (c && now - c.at < 20000) return res.json(c.payload);
  const pending = {};
  if (!teams || teams.length) {
    const tq = teams ? ` AND o.team IN (${teams.map(() => "?").join(",")})` : "";
    for (const o of db.prepare(`SELECT o.address FROM orders o
        WHERE COALESCE(o.master_status,'') NOT IN ('Đã Up','Đã Cancel')
          AND NOT EXISTS (SELECT 1 FROM purchases p WHERE p.order_id=o.id AND COALESCE(p.process_status,'')!='')${tq}`).all(...(teams || []))) {
      const st = (parseStateZip(o.address) || {}).state; if (st) pending[st] = (pending[st] || 0) + 1;
    }
  }
  const auto = {};
  for (const k of db.prepare("SELECT state_zip FROM card_stock WHERE COALESCE(recipient,'')='' AND card_value!='' AND pool='auto'").all()) {
    const st = parseStateZipText(k.state_zip).state; if (st) auto[st] = (auto[st] || 0) + 1;
  }
  const rows = [...new Set([...Object.keys(pending), ...Object.keys(auto)])]
    .map((st) => ({ state: st, pending: pending[st] || 0, auto: auto[st] || 0 }))
    .sort((a, b) => b.pending - a.pending || b.auto - a.auto || a.state.localeCompare(b.state));
  const payload = { scope: teams ? "team" : "all", rows,
    totalPending: rows.reduce((a, r) => a + r.pending, 0), totalAuto: rows.reduce((a, r) => a + r.auto, 0) };
  _stateBoardCache[key] = { at: now, payload };
  res.json(payload);
});

app.get("/api/card-stock/prep-stats", requireAuth, (req, res) => {
  if (!isCardManager(req.user)) return res.status(403).json({ error: "Không có quyền" });
  const days = Math.min(180, Math.max(7, Number(req.query.days) || 30));
  const since = Date.now() - days * 86400000;
  // Lịch sử: đơn đã xử lý + thẻ đã dùng, nhóm theo bang của ĐƠN.
  const hist = {}; const allOrders = new Set(), allPairs = new Set();
  for (const r of db.prepare(`SELECT a.order_id AS oid, o.address AS addr, p.card AS card
      FROM audit_log a JOIN orders o ON o.id=a.order_id LEFT JOIN purchases p ON p.id=a.entity_id
      WHERE a.entity='purchase' AND a.field='processStatus' AND a.new_value=? AND COALESCE(a.undone,0)=0 AND a.created_at>=?`).all(PROCESSED_STATUS, since)) {
    const st = (parseStateZip(r.addr) || {}).state; if (!st) continue;
    const h = hist[st] || (hist[st] = { orders: new Set(), cards: new Set() });
    h.orders.add(r.oid); allOrders.add(r.oid);
    if (r.card) { h.cards.add(r.oid + "|" + r.card); allPairs.add(r.oid + "|" + r.card); }   // thẻ dùng cho TỪNG đơn
  }
  const globalRatio = allOrders.size ? allPairs.size / allOrders.size : 1;
  // Đơn chưa xử lý theo bang (giống mục "Đơn chưa xử lý theo bang").
  const pending = {};
  for (const o of db.prepare(`SELECT o.address FROM orders o
      WHERE COALESCE(o.master_status,'') NOT IN ('Đã Up','Đã Cancel')
        AND NOT EXISTS (SELECT 1 FROM purchases p WHERE p.order_id=o.id AND COALESCE(p.process_status,'')!='')`).all()) {
    const st = (parseStateZip(o.address) || {}).state; if (st) pending[st] = (pending[st] || 0) + 1;
  }
  // Thẻ trống trong kho theo bang (cả 2 kho; tách số kho auto).
  const free = {}, freeAuto = {};
  for (const c of db.prepare("SELECT state_zip, pool FROM card_stock WHERE COALESCE(recipient,'')='' AND card_value!=''").all()) {
    const st = parseStateZipText(c.state_zip).state; if (!st) continue;
    free[st] = (free[st] || 0) + 1; if (c.pool === "auto") freeAuto[st] = (freeAuto[st] || 0) + 1;
  }
  const states = new Set([...Object.keys(pending), ...Object.keys(free)]);
  const rows = [...states].map((st) => {
    const h = hist[st]; const histOrders = h ? h.orders.size : 0, histCards = h ? h.cards.size : 0;
    const own = histOrders >= 5;
    const ratio = own ? histCards / histOrders : globalRatio;
    const need = Math.ceil((pending[st] || 0) * ratio - 1e-9);
    const have = free[st] || 0;
    return { state: st, pending: pending[st] || 0, histOrders, histCards, ratio: Math.round(ratio * 100) / 100, ratioSource: own ? "state" : "global",
      need, free: have, freeAuto: freeAuto[st] || 0, toPrepare: Math.max(0, need - have) };
  }).sort((a, b) => b.toPrepare - a.toPrepare || b.need - a.need || a.state.localeCompare(b.state));
  res.json({ days, globalRatio: Math.round(globalRatio * 100) / 100, histOrders: allOrders.size,
    totalToPrepare: rows.reduce((a, r) => a + r.toPrepare, 0), totalPending: rows.reduce((a, r) => a + r.pending, 0), rows });
});

app.get("/api/card-stock/state-stats", requireAuth, (req, res) => {
  if (!isCardManager(req.user)) return res.status(403).json({ error: "Không có quyền" });
  const orders = db.prepare(`SELECT o.id, o.address FROM orders o
    WHERE COALESCE(o.master_status,'') NOT IN ('Đã Up','Đã Cancel')
      AND NOT EXISTS (SELECT 1 FROM purchases p WHERE p.order_id=o.id AND COALESCE(p.process_status,'')!='')`).all();
  // Thẻ còn trống (chưa ghim người nhận) ở 🤖 KHO AUTO CẤP, Bang + Zip nhập tay dạng "CA 90001".
  const freeState = {}, freeZip = {};
  for (const c of db.prepare("SELECT state_zip FROM card_stock WHERE COALESCE(recipient,'')='' AND COALESCE(state_zip,'')!='' AND card_value!='' AND pool='auto'").all()) {
    const { state: st, zip: zp } = parseStateZipText(c.state_zip);   // đọc được cả "TX 77001" lẫn "Texas 77001"
    if (st) freeState[st] = (freeState[st] || 0) + 1;
    if (st && zp) freeZip[st + "|" + zp] = (freeZip[st + "|" + zp] || 0) + 1;
  }
  const states = {}; let unknown = 0;
  for (const o of orders) {
    const p = parseStateZip(o.address);
    if (!p) { unknown++; continue; }
    const s = states[p.state] || (states[p.state] = { state: p.state, count: 0, zips: {} });
    s.count++; s.zips[p.zip] = (s.zips[p.zip] || 0) + 1;
  }
  const list = Object.values(states).map((s) => ({
    state: s.state, count: s.count, freeCards: freeState[s.state] || 0,
    zips: Object.entries(s.zips).map(([zip, count]) => ({ zip, count, freeCards: freeZip[s.state + "|" + zip] || 0 }))
      .sort((a, b) => b.count - a.count || a.zip.localeCompare(b.zip)),
  })).sort((a, b) => b.count - a.count || a.state.localeCompare(b.state));
  res.json({ total: orders.length, unknown, states: list, maxMiles: getSetting("cardMaxMiles", {}) || {} });
});

app.delete("/api/card-stock/:id", requireAuth, (req, res) => {
  if (!isCardManager(req.user)) return res.status(403).json({ error: "Không có quyền" });
  db.prepare("DELETE FROM card_stock WHERE id=?").run(req.params.id);
  res.json({ ok: true });
});

// ── Xoay khóa mã hóa thẻ (Admin). VPS không có khóa: trình duyệt (đang có khóa cũ) giải mã mọi
// ciphertext rồi mã hóa lại bằng khóa mới, gửi map {oldCt:newCt} lên đây để thay trên DB. ──
app.get("/api/cards/ciphertexts", requireAdmin, (req, res) => {
  const set = new Set();
  const add = (rows, k) => rows.forEach((r) => { const v = r[k]; if (v && String(v).startsWith("enc:v1:")) set.add(v); });
  add(db.prepare("SELECT DISTINCT card_value FROM card_requests WHERE card_value LIKE 'enc:v1:%'").all(), "card_value");
  add(db.prepare("SELECT DISTINCT card FROM purchases WHERE card LIKE 'enc:v1:%'").all(), "card");
  add(db.prepare("SELECT DISTINCT card_value FROM card_stock WHERE card_value LIKE 'enc:v1:%'").all(), "card_value");
  add(db.prepare("SELECT DISTINCT card FROM card_ledger WHERE card LIKE 'enc:v1:%'").all(), "card");
  add(db.prepare("SELECT DISTINCT old_value FROM audit_log WHERE field='card' AND old_value LIKE 'enc:v1:%'").all(), "old_value");
  add(db.prepare("SELECT DISTINCT new_value FROM audit_log WHERE field='card' AND new_value LIKE 'enc:v1:%'").all(), "new_value");
  res.json({ ciphertexts: [...set] });
});

app.post("/api/cards/rekey", requireAdmin, (req, res) => {
  const map = (req.body && req.body.map) || {};
  const checkToken = String((req.body && req.body.checkToken) || "");
  if (!checkToken) return res.status(400).json({ error: "Thiếu token xác minh khóa mới." });
  if (!map || typeof map !== "object" || !Object.keys(map).length) return res.status(400).json({ error: "Map đổi khóa rỗng." });
  let n = 0;
  const remap = (table, col, keyCol = "id") => {
    const rows = db.prepare(`SELECT ${keyCol} AS k, ${col} AS v FROM ${table} WHERE ${col} LIKE 'enc:v1:%'`).all();
    const stmt = db.prepare(`UPDATE ${table} SET ${col}=? WHERE ${keyCol}=?`);
    for (const r of rows) { const nv = map[r.v]; if (nv && nv !== r.v) { stmt.run(nv, r.k); n++; } }
  };
  const tx = db.transaction(() => {
    remap("card_requests", "card_value");
    remap("purchases", "card");
    remap("card_stock", "card_value");
    remap("card_ledger", "card", "purchase_id");   // SỔ BALANCE (PK = purchase_id) — đổi theo, nếu không balance không khớp
    const al = db.prepare("SELECT id, old_value, new_value FROM audit_log WHERE field='card'").all();
    const alu = db.prepare("UPDATE audit_log SET old_value=?, new_value=? WHERE id=?");
    for (const r of al) {
      const o = map[r.old_value] || r.old_value, w = map[r.new_value] || r.new_value;
      if (o !== r.old_value || w !== r.new_value) { alu.run(o, w, r.id); n++; }
    }
    setSetting("cardKeyCheck", checkToken);                                   // token xác minh = khóa mới
    setSetting("cardLockSeq", (getSetting("cardLockSeq", 0) || 0) + 1);       // khóa mọi phiên → buộc nạp khóa mới
  });
  tx();
  _validCardsCache = { at: 0, set: null };   // ciphertext đã đổi → dựng lại tập thẻ hợp lệ
  _cardReqCache = {};
  res.json({ ok: true, updated: n });
});

// Sửa SỔ BALANCE sau khi xoay khóa mà sổ chưa đổi ciphertext (bản cũ sót card_ledger).
// Học map cũ→mới từ các dòng sổ CÓ purchase còn tồn tại (sổ.card_cũ ↔ purchase.card_mới),
// rồi áp cho MỌI dòng sổ (kể cả mồ côi cùng thẻ). KHÔNG cần khóa.
app.post("/api/cards/repair-ledger", requireAdmin, (req, res) => {
  const links = db.prepare(`SELECT l.card AS lold, p.card AS pnew
                            FROM card_ledger l JOIN purchases p ON p.id = l.purchase_id
                            WHERE l.card LIKE 'enc:v1:%' AND p.card LIKE 'enc:v1:%'`).all();
  const learned = {};
  for (const r of links) if (r.lold && r.pnew && r.lold !== r.pnew) learned[r.lold] = r.pnew;
  const rows = db.prepare("SELECT purchase_id, card FROM card_ledger WHERE card LIKE 'enc:v1:%'").all();
  const upd = db.prepare("UPDATE card_ledger SET card=? WHERE purchase_id=?");
  let fixed = 0;
  const tx = db.transaction(() => { for (const r of rows) { const nv = learned[r.card]; if (nv && nv !== r.card) { upd.run(nv, r.purchase_id); fixed++; } } });
  tx();
  // Dòng sổ còn ciphertext KHÔNG khớp purchase nào (mồ côi, thẻ không còn purchase) → balance chưa đủ.
  const stillOld = db.prepare(`SELECT COUNT(*) c FROM card_ledger l
    WHERE l.card LIKE 'enc:v1:%' AND NOT EXISTS (SELECT 1 FROM purchases p WHERE p.card = l.card)`).get().c;
  res.json({ ok: true, fixed, learned: Object.keys(learned).length, stillOld });
});

// Team card stats (read-only) — teammates' card usage with the CARD VALUE HIDDEN.
app.get("/api/team-card-stats", requireAuth, (req, res) => {
  const u = req.user;
  if (!["Admin", "Leader", "Member"].includes(u.role)) return res.json({ items: [] });
  let filter = null;   // null = all (Admin); else set of teammate ids
  if (u.role !== "Admin") {
    const teams = u.teamIds || [];
    if (!teams.length) return res.json({ items: [] });
    const ids = db.prepare("SELECT id, team_ids FROM users").all()
      .filter((x) => JSON.parse(x.team_ids || "[]").some((t) => teams.includes(t))).map((x) => x.id);
    filter = new Set(ids);
  }
  const month = req.query.month || getActiveMonth();
  const countSet = new Set((getSetting("cardCountStatuses", ["Live Bill", "Sai bill"]) || []).map((s) => String(s).toLowerCase()));
  let rows = db.prepare("SELECT * FROM card_requests ORDER BY created_at DESC").all();
  if (filter) rows = rows.filter((r) => filter.has(r.requester_id));
  rows = rows.filter((r) => countSet.has(String(r.status || "").toLowerCase()));   // chỉ Live Bill / Sai bill
  // Hiển thị mọi thẻ Live/Sai bill, không phụ thuộc đã add vào Sheet Con: gắn theo tháng dùng-lần-đầu,
  // nếu chưa dùng thì theo tháng tạo yêu cầu.
  if (month && month !== "all") { const firstM = cardFirstMonths(); rows = rows.filter((r) => (firstM[r.card_value] || ymOf(r.created_at)) === month); }
  const statsMap = cardStatsMapCached();   // dùng cache 8s (tránh N+1 & gộp poll)
  const items = rows.map((r) => ({
    id: r.id, code: cardCode(r.seq), content: expandStateZip(r.content), reqNote: r.req_note || "", requesterName: r.requester_name, status: r.status,
    hasCard: !!r.card_value, stats: statsFromMap(statsMap, r.card_value),   // stats computed server-side; card value NOT sent
  }));
  res.json({ items });
});

// ── Payouts (per eBay account / store) ────────────────────────────────────────
function payoutOut(p) {
  return {
    id: p.id, store: p.store, username: p.username, bank: p.bank, amount: p.amount,
    date: p.date, bankName: p.bank_name, note: p.note, createdBy: p.created_by, createdAt: p.created_at,
  };
}
// Admin = all; Lister = own stores; others = none.
app.get("/api/payouts", requireAuth, (req, res) => {
  const stores = allowedStores(req.user);
  let rows;
  if (stores === null) rows = db.prepare("SELECT * FROM payouts ORDER BY date DESC, created_at DESC").all();
  else if (!stores.length) rows = [];
  else {
    const ph = stores.map(() => "?").join(",");
    rows = db.prepare(`SELECT * FROM payouts WHERE store IN (${ph}) ORDER BY date DESC, created_at DESC`).all(...stores);
  }
  res.json({ payouts: rows.map(payoutOut) });
});
app.post("/api/payouts", requireAuth, (req, res) => {
  const b = req.body || {};
  const store = String(b.store || "").trim();
  if (!store) return res.status(400).json({ error: "Chưa chọn tài khoản eBay (store)" });
  if (!ensureStoreForUser(req.user, store)) return res.status(403).json({ error: "Store này đã tồn tại, nhờ Admin gán cho bạn" });
  const id = newId("po");
  db.prepare(`INSERT INTO payouts (id,store,username,bank,amount,date,bank_name,note,created_by,created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(id, store, b.username || "", b.bank || "", Number(b.amount) || 0, b.date || "", b.bankName || "", b.note || "", req.user.id, Date.now());
  res.json({ payout: payoutOut(db.prepare("SELECT * FROM payouts WHERE id=?").get(id)) });
});
app.put("/api/payouts/:id", requireAuth, (req, res) => {
  const p = db.prepare("SELECT * FROM payouts WHERE id=?").get(req.params.id);
  if (!p) return res.status(404).json({ error: "Không tìm thấy payout" });
  if (!canTouchStore(req.user, p.store)) return res.status(403).json({ error: "Không có quyền" });
  const b = req.body || {};
  if ("store" in b && !canTouchStore(req.user, String(b.store))) return res.status(403).json({ error: "Không có quyền với store mới" });
  const map = { store: "store", username: "username", bank: "bank", amount: "amount", date: "date", bankName: "bank_name", note: "note" };
  const sets = [], vals = [];
  for (const [k, col] of Object.entries(map)) if (k in b) { sets.push(`${col}=?`); vals.push(col === "amount" ? (Number(b[k]) || 0) : b[k]); }
  if (sets.length) db.prepare(`UPDATE payouts SET ${sets.join(",")} WHERE id=?`).run(...vals, p.id);
  res.json({ payout: payoutOut(db.prepare("SELECT * FROM payouts WHERE id=?").get(p.id)) });
});
app.delete("/api/payouts/:id", requireAuth, (req, res) => {
  const p = db.prepare("SELECT * FROM payouts WHERE id=?").get(req.params.id);
  if (!p) return res.json({ ok: true });
  if (!canTouchStore(req.user, p.store)) return res.status(403).json({ error: "Không có quyền" });
  db.prepare("DELETE FROM payouts WHERE id=?").run(p.id);
  res.json({ ok: true });
});

// ── Số tiền còn hold trong tài khoản eBay (nhập tay, 1 dòng / store) ───────────
function holdOut(h) {
  return { store: h.store, amount: h.amount || 0, note: h.note || "", updatedByName: h.updated_by_name || "", updatedAt: h.updated_at || 0 };
}
app.get("/api/store-holds", requireAuth, (req, res) => {
  const stores = allowedStores(req.user);
  let rows;
  if (stores === null) rows = db.prepare("SELECT * FROM store_holds ORDER BY store").all();
  else if (!stores.length) rows = [];
  else {
    const ph = stores.map(() => "?").join(",");
    rows = db.prepare(`SELECT * FROM store_holds WHERE store IN (${ph}) ORDER BY store`).all(...stores);
  }
  res.json({ holds: rows.map(holdOut) });
});
app.put("/api/store-holds/:store", requireAuth, (req, res) => {
  const store = String(req.params.store || "").trim();
  if (!store) return res.status(400).json({ error: "Thiếu store" });
  if (!ensureStoreForUser(req.user, store)) return res.status(403).json({ error: "Store này đã tồn tại, nhờ Admin gán cho bạn" });
  const b = req.body || {};
  db.prepare(`INSERT INTO store_holds (store,amount,note,updated_by_name,updated_at) VALUES (?,?,?,?,?)
              ON CONFLICT(store) DO UPDATE SET amount=excluded.amount, note=excluded.note, updated_by_name=excluded.updated_by_name, updated_at=excluded.updated_at`)
    .run(store, Number(b.amount) || 0, String(b.note || ""), req.user.name, Date.now());
  res.json({ hold: holdOut(db.prepare("SELECT * FROM store_holds WHERE store=?").get(store)) });
});
app.delete("/api/store-holds/:store", requireAuth, (req, res) => {
  const store = String(req.params.store || "").trim();
  if (!canTouchStore(req.user, store)) return res.status(403).json({ error: "Không có quyền" });
  db.prepare("DELETE FROM store_holds WHERE store=?").run(store);
  res.json({ ok: true });
});

// ── Expenses (manual cost entries, Admin only) ────────────────────────────────
// Two currencies kept separate: VND | USDT. Categories are free text (suggested
// from teams + a few defaults on the client).
function expenseOut(e) {
  return {
    id: e.id, date: e.date, category: e.category, currency: e.currency,
    amount: e.amount, note: e.note, kind: e.kind || "expense",
    createdBy: e.created_by, createdAt: e.created_at,
  };
}
const EXP_CURRENCIES = ["VND", "USDT", "USD"];
const EXP_KINDS = ["expense", "profit"];
app.get("/api/expenses", requireAdmin, (req, res) => {
  const rows = db.prepare("SELECT * FROM expenses ORDER BY date DESC, created_at DESC").all();
  res.json({ expenses: rows.map(expenseOut) });
});
app.post("/api/expenses", requireAdmin, (req, res) => {
  const b = req.body || {};
  const currency = EXP_CURRENCIES.includes(b.currency) ? b.currency : "VND";
  const kind = EXP_KINDS.includes(b.kind) ? b.kind : "expense";
  const amount = Number(b.amount) || 0;
  if (amount <= 0) return res.status(400).json({ error: "Nhập số tiền hợp lệ" });
  const id = newId("exp");
  db.prepare(`INSERT INTO expenses (id,date,category,currency,amount,note,kind,created_by,created_at)
              VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(id, b.date || "", String(b.category || "").trim(), currency, amount, b.note || "", kind, req.user.id, Date.now());
  res.json({ expense: expenseOut(db.prepare("SELECT * FROM expenses WHERE id=?").get(id)) });
});
app.put("/api/expenses/:id", requireAdmin, (req, res) => {
  const e = db.prepare("SELECT * FROM expenses WHERE id=?").get(req.params.id);
  if (!e) return res.status(404).json({ error: "Không tìm thấy khoản chi" });
  const b = req.body || {};
  const map = { date: "date", category: "category", currency: "currency", amount: "amount", note: "note", kind: "kind" };
  const sets = [], vals = [];
  for (const [k, col] of Object.entries(map)) if (k in b) {
    let v = b[k];
    if (col === "amount") v = Number(v) || 0;
    if (col === "currency") v = EXP_CURRENCIES.includes(v) ? v : "VND";
    if (col === "kind") v = EXP_KINDS.includes(v) ? v : "expense";
    sets.push(`${col}=?`); vals.push(v);
  }
  if (sets.length) db.prepare(`UPDATE expenses SET ${sets.join(",")} WHERE id=?`).run(...vals, e.id);
  res.json({ expense: expenseOut(db.prepare("SELECT * FROM expenses WHERE id=?").get(e.id)) });
});
app.delete("/api/expenses/:id", requireAdmin, (req, res) => {
  db.prepare("DELETE FROM expenses WHERE id=?").run(req.params.id);
  res.json({ ok: true });
});

// ── Tháng chi phí (TÁCH BIỆT với chốt tháng dời đơn) ──────────────────────────
// Tháng của một khoản = YYYY-MM của cột date. Có "tháng hoạt động" riêng cho chi phí.
const curYM = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`; };
const getExpenseMonth = () => getSetting("expenseActiveMonth", "") || curYM();
app.get("/api/expense-months", requireAdmin, (req, res) => {
  const months = db.prepare("SELECT DISTINCT substr(date,1,7) m FROM expenses WHERE date!='' ORDER BY m DESC").all().map((r) => r.m);
  const active = getExpenseMonth();
  if (active && !months.includes(active)) months.unshift(active);
  const lc = getSetting("expenseLastClose", null);
  res.json({ months, activeMonth: active, lastClose: lc ? { from: lc.from, to: lc.to } : null });
});
app.post("/api/expense-months/close", requireAdmin, (req, res) => {
  const from = getExpenseMonth();
  const to = nextMonth(from);
  setSetting("expenseActiveMonth", to);
  setSetting("expenseLastClose", { from, to });
  res.json({ ok: true, from, to });
});
app.post("/api/expense-months/undo-close", requireAdmin, (req, res) => {
  const lc = getSetting("expenseLastClose", null);
  if (!lc) return res.status(400).json({ error: "Không có lần chốt chi phí nào để hoàn tác" });
  setSetting("expenseActiveMonth", lc.from);
  setSetting("expenseLastClose", null);
  res.json({ ok: true, restoredTo: lc.from });
});
// Đặt thẳng tháng hoạt động chi phí = một tháng cụ thể (sửa nếu lỡ chốt sai).
app.post("/api/expense-months/set", requireAdmin, (req, res) => {
  const month = String(req.body.month || "").trim();
  if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ error: "Tháng không hợp lệ (YYYY-MM)" });
  setSetting("expenseActiveMonth", month);
  setSetting("expenseLastClose", null);
  res.json({ ok: true, activeMonth: month });
});

// ── Chốt KỲ chi phí theo khoảng ngày tự chọn (vd đầu T6 → 6/7) ─────────────────
const earliestExpenseDate = () => { const r = db.prepare("SELECT MIN(date) d FROM expenses WHERE date!=''").get(); return r && r.d ? r.d : ""; };
const nextDay = (iso) => { const [y, m, d] = String(iso).split("-").map(Number); const dt = new Date(y, m - 1, d + 1); return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`; };
app.get("/api/expense-periods", requireAuth, (req, res) => {   // đọc: mọi vai trò (Leaderboard dùng chung kỳ)
  const closed = getSetting("expenseClosedPeriods", []);
  let openStart = getSetting("expensePeriodStart", "");
  if (!openStart) openStart = earliestExpenseDate();
  res.json({ openStart, closed });
});
app.post("/api/expense-periods/close", requireAdmin, (req, res) => {
  const to = String(req.body.to || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(to)) return res.status(400).json({ error: "Ngày chốt không hợp lệ" });
  let from = getSetting("expensePeriodStart", "") || earliestExpenseDate() || to;
  if (from > to) return res.status(400).json({ error: "Ngày chốt phải ≥ ngày bắt đầu kỳ" });
  const closed = getSetting("expenseClosedPeriods", []);
  closed.push({ from, to, closedAt: Date.now() });
  setSetting("expenseClosedPeriods", closed);
  setSetting("expensePeriodStart", nextDay(to));
  res.json({ ok: true, from, to });
});
app.post("/api/expense-periods/undo-close", requireAdmin, (req, res) => {
  const closed = getSetting("expenseClosedPeriods", []);
  if (!closed.length) return res.status(400).json({ error: "Chưa có kỳ nào để hoàn tác" });
  const last = closed.pop();
  setSetting("expenseClosedPeriods", closed);
  setSetting("expensePeriodStart", last.from);
  res.json({ ok: true, restoredFrom: last.from });
});
// Đặt lại ngày bắt đầu kỳ hiện tại (sửa thủ công).
app.post("/api/expense-periods/set-start", requireAdmin, (req, res) => {
  const d = String(req.body.start || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return res.status(400).json({ error: "Ngày không hợp lệ" });
  setSetting("expensePeriodStart", d);
  res.json({ ok: true, openStart: d });
});

// ── Task — Lister báo hạng mục cần Admin kiểm tra; Admin theo dõi/xử lý case ────
function adminOrListerTask(req, res, next) {
  if (req.user.role !== "Admin" && req.user.role !== "Lister")
    return res.status(403).json({ error: "Chỉ Admin/Listing" });
  next();
}
const taskOut = (t) => ({
  id: t.id, title: t.title, note: t.note || "", orderNo: t.order_no || "", priority: t.priority || "normal",
  createdBy: t.created_by, createdByName: t.created_by_name || "—",
  response: t.response || "", responseByName: t.response_by_name || "", responseAt: t.response_at || 0,
  done: !!t.done, doneByName: t.done_by_name || "", doneAt: t.done_at || 0, createdAt: t.created_at,
  images: (() => { try { return JSON.parse(t.images || "[]"); } catch { return []; } })(),
});
// Ai được đính kèm/xóa ảnh của task: Admin/Lister HOẶC nhân viên đang nhận đơn của task.
function canTouchTask(u, t) {
  return u.role === "Admin" || u.role === "Lister" || (t.order_no && myClaimedOrderNos(u.id).has(t.order_no));
}
// Mã order do người dùng hiện tại đang nhận (để nhân viên xử lý thấy task đơn mình).
function myClaimedOrderNos(userId) {
  return new Set(db.prepare("SELECT DISTINCT order_no FROM orders WHERE claimed_by=? AND order_no!=''").all(userId).map((r) => r.order_no));
}
// Gắn cờ task dính đơn của Admin (đơn có người nhận là Admin) + tên người nhận.
function enrichTasks(rows) {
  const adminSet = new Set(adminIds());
  const claims = {};   // order_no -> { names:Set, admin:bool }
  for (const r of db.prepare("SELECT order_no, claimed_by, claimed_name FROM orders WHERE order_no!='' AND claimed_by!=''").all()) {
    const c = claims[r.order_no] || (claims[r.order_no] = { names: new Set(), admin: false });
    if (r.claimed_name) c.names.add(r.claimed_name);
    if (adminSet.has(r.claimed_by)) c.admin = true;
  }
  return rows.map((t) => {
    const o = taskOut(t);
    const c = t.order_no ? claims[t.order_no] : null;
    o.claimedByAdmin = !!(c && c.admin);
    o.claimedName = c ? [...c.names].join(", ") : "";
    return o;
  });
}
app.get("/api/tasks", requireAuth, (req, res) => {
  const u = req.user;
  const isMgr = u.role === "Admin" || u.role === "Lister";
  if (isMgr) return res.json({ tasks: enrichTasks(db.prepare("SELECT * FROM tasks ORDER BY done ASC, created_at DESC").all()), manager: true });
  if (u.role === "Leader" || u.role === "Member") {   // NV xử lý: chỉ task GẮN ĐƠN mình đang nhận
    const mine = myClaimedOrderNos(u.id);
    if (!mine.size) return res.json({ tasks: [], manager: false });
    const rows = db.prepare("SELECT * FROM tasks WHERE order_no!='' ORDER BY done ASC, created_at DESC").all().filter((t) => mine.has(t.order_no));
    return res.json({ tasks: enrichTasks(rows), manager: false });
  }
  res.json({ tasks: [], manager: false });
});
app.post("/api/tasks", requireAuth, adminOrListerTask, (req, res) => {
  const title = String(req.body.title || "").trim();
  if (!title) return res.status(400).json({ error: "Thiếu nội dung task" });
  const orderNo = String(req.body.orderNo || "").trim();
  const id = newId("tsk");
  db.prepare(`INSERT INTO tasks (id,title,note,order_no,priority,created_by,created_by_name,created_at) VALUES (?,?,?,?,?,?,?,?)`)
    .run(id, title, String(req.body.note || ""), orderNo, req.body.priority === "high" ? "high" : "normal", req.user.id, req.user.name, Date.now());
  // Báo: nếu gắn đơn → báo NV đang nhận đơn đó; ngoài ra Lister tạo → báo Admin.
  if (orderNo) {
    const claimers = db.prepare("SELECT DISTINCT claimed_by FROM orders WHERE order_no=? AND claimed_by!=''").all(orderNo).map((r) => r.claimed_by);
    if (claimers.length) notify(claimers, "task", `📋 Task mới cho đơn ${orderNo}: ${title.slice(0, 80)}`);
  }
  const targets = req.user.role === "Admin" ? [] : adminIds();
  if (targets.length) notify(targets, "task", `✅ Task mới từ ${req.user.name}: ${title.slice(0, 90)}`);
  res.json({ task: taskOut(db.prepare("SELECT * FROM tasks WHERE id=?").get(id)) });
});
// Phản hồi task — nhân viên đang nhận đơn của task, hoặc Admin/Lister.
app.post("/api/tasks/:id/respond", requireAuth, (req, res) => {
  const t = db.prepare("SELECT * FROM tasks WHERE id=?").get(req.params.id);
  if (!t) return res.status(404).json({ error: "Không tìm thấy task" });
  const u = req.user;
  const isMgr = u.role === "Admin" || u.role === "Lister";
  const isClaimer = t.order_no && myClaimedOrderNos(u.id).has(t.order_no);
  if (!isMgr && !isClaimer) return res.status(403).json({ error: "Không có quyền phản hồi task này" });
  const text = String(req.body.response || "");
  db.prepare("UPDATE tasks SET response=?, response_by_name=?, response_at=? WHERE id=?").run(text, u.name, text.trim() ? Date.now() : 0, t.id);
  // NV phản hồi → báo người tạo task (Admin/Lister) + Admin.
  if (!isMgr && text.trim()) notify([...new Set([t.created_by, ...adminIds()].filter(Boolean))], "task-reply", `💬 ${u.name} phản hồi task đơn ${t.order_no}: ${text.slice(0, 80)}`);
  res.json({ task: taskOut(db.prepare("SELECT * FROM tasks WHERE id=?").get(t.id)) });
});
app.put("/api/tasks/:id", requireAuth, adminOrListerTask, (req, res) => {
  const t = db.prepare("SELECT * FROM tasks WHERE id=?").get(req.params.id);
  if (!t) return res.status(404).json({ error: "Không tìm thấy task" });
  if (req.user.role !== "Admin" && t.created_by !== req.user.id) return res.status(403).json({ error: "Chỉ người tạo hoặc Admin sửa" });
  const b = req.body || {};
  const sets = [], vals = [];
  if ("title" in b) { const v = String(b.title || "").trim(); if (!v) return res.status(400).json({ error: "Nội dung trống" }); sets.push("title=?"); vals.push(v); }
  if ("note" in b) { sets.push("note=?"); vals.push(String(b.note || "")); }
  if ("orderNo" in b) { sets.push("order_no=?"); vals.push(String(b.orderNo || "").trim()); }
  if ("priority" in b) { sets.push("priority=?"); vals.push(b.priority === "high" ? "high" : "normal"); }
  if (sets.length) db.prepare(`UPDATE tasks SET ${sets.join(",")} WHERE id=?`).run(...vals, t.id);
  res.json({ task: taskOut(db.prepare("SELECT * FROM tasks WHERE id=?").get(t.id)) });
});
function removeTaskFiles(taskId) {
  try { for (const f of fs.readdirSync(taskDir)) if (f.startsWith(taskId + ".")) fs.unlinkSync(path.join(taskDir, f)); } catch {}
}
app.post("/api/tasks/:id/done", requireAuth, adminOrListerTask, (req, res) => {
  const t = db.prepare("SELECT * FROM tasks WHERE id=?").get(req.params.id);
  if (!t) return res.status(404).json({ error: "Không tìm thấy task" });
  const done = req.body && req.body.done === false ? 0 : 1;
  // Task hoàn thành → xóa ảnh đính kèm cho nhẹ (đã xử lý xong, không cần giữ).
  if (done) { removeTaskFiles(t.id); db.prepare("UPDATE tasks SET images='[]' WHERE id=?").run(t.id); }
  db.prepare("UPDATE tasks SET done=?, done_by_name=?, done_at=? WHERE id=?")
    .run(done, done ? req.user.name : "", done ? Date.now() : 0, t.id);
  res.json({ task: taskOut(db.prepare("SELECT * FROM tasks WHERE id=?").get(t.id)) });
});
app.delete("/api/tasks/:id", requireAuth, adminOrListerTask, (req, res) => {
  const t = db.prepare("SELECT * FROM tasks WHERE id=?").get(req.params.id);
  if (t && req.user.role !== "Admin" && t.created_by !== req.user.id) return res.status(403).json({ error: "Chỉ người tạo hoặc Admin xóa" });
  removeTaskFiles(req.params.id);
  db.prepare("DELETE FROM tasks WHERE id=?").run(req.params.id);
  res.json({ ok: true });
});
// Đính kèm ảnh (dán) vào task — Admin/Lister hoặc NV nhận đơn của task. Tối đa 8 ảnh.
app.post("/api/tasks/:id/images", requireAuth, (req, res) => {
  const t = db.prepare("SELECT * FROM tasks WHERE id=?").get(req.params.id);
  if (!t) return res.status(404).json({ error: "Không tìm thấy task" });
  if (!canTouchTask(req.user, t)) return res.status(403).json({ error: "Không có quyền đính kèm ảnh cho task này" });
  const list = (() => { try { return JSON.parse(t.images || "[]"); } catch { return []; } })();
  if (list.length >= 8) return res.status(400).json({ error: "Tối đa 8 ảnh mỗi task" });
  const m = String(req.body.dataUrl || "").match(/^data:image\/(png|jpe?g|webp);base64,([A-Za-z0-9+/=]+)$/);
  if (!m) return res.status(400).json({ error: "Ảnh không hợp lệ" });
  const ext = m[1] === "jpeg" ? "jpg" : m[1];
  const buf = Buffer.from(m[2], "base64");
  if (buf.length > 12 * 1024 * 1024) return res.status(400).json({ error: "Ảnh quá lớn" });
  const fname = `${t.id}.${Date.now()}.${ext}`;
  fs.writeFileSync(path.join(taskDir, fname), buf);
  list.push(`/uploads/task/${fname}`);
  db.prepare("UPDATE tasks SET images=? WHERE id=?").run(JSON.stringify(list), t.id);
  res.json({ task: taskOut(db.prepare("SELECT * FROM tasks WHERE id=?").get(t.id)) });
});
app.delete("/api/tasks/:id/images", requireAuth, (req, res) => {
  const t = db.prepare("SELECT * FROM tasks WHERE id=?").get(req.params.id);
  if (!t) return res.status(404).json({ error: "Không tìm thấy task" });
  if (!canTouchTask(req.user, t)) return res.status(403).json({ error: "Không có quyền" });
  const url = String(req.body.url || "");
  const list = (() => { try { return JSON.parse(t.images || "[]"); } catch { return []; } })().filter((u) => u !== url);
  const base = url.split("/").pop();
  if (base) try { fs.unlinkSync(path.join(taskDir, base)); } catch {}
  db.prepare("UPDATE tasks SET images=? WHERE id=?").run(JSON.stringify(list), t.id);
  res.json({ task: taskOut(db.prepare("SELECT * FROM tasks WHERE id=?").get(t.id)) });
});

// ── Note của NV xử lý → Lister xử lý với khách (Admin + Lister theo store) ────
function adminOrListerNote(req, res, next) {
  if (req.user.role !== "Admin" && req.user.role !== "Lister")
    return res.status(403).json({ error: "Chỉ Admin/Listing" });
  next();
}
app.get("/api/staff-notes", requireAuth, adminOrListerNote, (req, res) => {
  const stores = allowedStores(req.user);   // Lister: chỉ store của mình; Admin: tất cả
  let rows;
  if (stores === null) rows = db.prepare("SELECT * FROM orders WHERE staff_note!='' ORDER BY staff_note_at DESC").all();
  else if (!stores.length) rows = [];
  else {
    const ph = stores.map(() => "?").join(",");
    rows = db.prepare(`SELECT * FROM orders WHERE staff_note!='' AND store IN (${ph}) ORDER BY staff_note_at DESC`).all(...stores);
  }
  res.json({ notes: rows.filter((o) => canSeeOrder(req.user, o)).map((o) => ({
    id: o.id, orderNo: o.order_no || o.id, store: o.store, product: o.product, link: o.link,
    address: o.address, custPhone: o.cust_phone, deadline: o.deadline,
    masterStatus: o.master_status, claimedName: o.claimed_name,
    staffNote: o.staff_note, noteAt: o.staff_note_at || 0, done: !!o.staff_note_done,
  })) });
});
app.post("/api/staff-notes/:id/done", requireAuth, adminOrListerNote, (req, res) => {
  const o = db.prepare("SELECT * FROM orders WHERE id=?").get(req.params.id);
  if (!o) return res.status(404).json({ error: "Không tìm thấy đơn" });
  if (!canTouchStore(req.user, o.store) || !canSeeOrder(req.user, o)) return res.status(403).json({ error: "Không có quyền với store này" });
  db.prepare("UPDATE orders SET staff_note_done=? WHERE id=?").run(req.body && req.body.done === false ? 0 : 1, o.id);
  res.json({ ok: true });
});

// ── Blacklist (difficult buyers, eBay usernames) — Admin + Lister ─────────────
function adminOrLister(req, res, next) {
  if (req.user.role !== "Admin" && req.user.role !== "Lister")
    return res.status(403).json({ error: "Không có quyền truy cập danh sách đen" });
  next();
}
app.get("/api/blacklist", requireAuth, adminOrLister, (req, res) => {
  const names = Object.fromEntries(db.prepare("SELECT id,name FROM users").all().map((u) => [u.id, u.name]));
  const rows = db.prepare("SELECT * FROM blacklist ORDER BY created_at DESC").all();
  res.json({ blacklist: rows.map((b) => ({
    id: b.id, username: b.username, reason: b.reason, category: b.category || "", address: b.address || "",
    createdBy: b.created_by, createdByName: names[b.created_by] || "—", createdAt: b.created_at,
  })) });
});
// Danh sách ngành hàng (dropdown) — thêm được bởi Admin/Lister.
app.post("/api/blacklist-categories", requireAuth, adminOrLister, (req, res) => {
  const name = String(req.body.name || "").trim();
  if (!name) return res.status(400).json({ error: "Thiếu tên ngành hàng" });
  const list = getSetting("blacklistCategories", []);
  if (!list.some((c) => c.toLowerCase() === name.toLowerCase())) { list.push(name); setSetting("blacklistCategories", list); }
  res.json({ ok: true, categories: list });
});
app.post("/api/blacklist", requireAuth, adminOrLister, (req, res) => {
  const username = String(req.body.username || "").trim();
  const address = String(req.body.address || "").trim();
  if (!username && !address) return res.status(400).json({ error: "Nhập username hoặc địa chỉ khách hàng" });
  if (username && db.prepare("SELECT id FROM blacklist WHERE LOWER(username)=LOWER(?)").get(username))
    return res.status(409).json({ error: "Username đã có trong danh sách đen" });
  if (address && blacklistHit(address)) return res.status(409).json({ error: "Địa chỉ này đã có trong danh sách đen" });
  const id = newId("bl");
  db.prepare("INSERT INTO blacklist (id,username,reason,category,address,created_by,created_at) VALUES (?,?,?,?,?,?,?)")
    .run(id, username, String(req.body.reason || ""), String(req.body.category || ""), address, req.user.id, Date.now());
  if (address) blacklistChanged([address]);
  res.json({ ok: true, id });
});
app.put("/api/blacklist/:id", requireAuth, adminOrLister, (req, res) => {
  const b = db.prepare("SELECT * FROM blacklist WHERE id=?").get(req.params.id);
  if (!b) return res.status(404).json({ error: "Không tìm thấy" });
  const body = req.body || {};
  const sets = [], vals = [];
  if ("username" in body) {
    const un = String(body.username || "").trim();
    if (!un && !String(("address" in body ? body.address : b.address) || "").trim()) return res.status(400).json({ error: "Username trống" });
    const dup = un && db.prepare("SELECT id FROM blacklist WHERE LOWER(username)=LOWER(?) AND id!=?").get(un, b.id);
    if (dup) return res.status(409).json({ error: "Username đã tồn tại" });
    sets.push("username=?"); vals.push(un);
  }
  if ("address" in body) {
    const ad = String(body.address || "").trim();
    if (!ad && !String(("username" in body ? body.username : b.username) || "").trim()) return res.status(400).json({ error: "Cần username hoặc địa chỉ" });
    sets.push("address=?"); vals.push(ad);
  }
  if ("reason" in body) { sets.push("reason=?"); vals.push(String(body.reason || "")); }
  if ("category" in body) { sets.push("category=?"); vals.push(String(body.category || "")); }
  if (sets.length) db.prepare(`UPDATE blacklist SET ${sets.join(",")} WHERE id=?`).run(...vals, b.id);
  if ("address" in body || "reason" in body) blacklistChanged([b.address || "", String(body.address ?? "")]);   // lý do hiện trên cảnh báo đơn
  res.json({ ok: true });
});
app.delete("/api/blacklist/:id", requireAuth, adminOrLister, (req, res) => {
  const old = db.prepare("SELECT address FROM blacklist WHERE id=?").get(req.params.id);
  db.prepare("DELETE FROM blacklist WHERE id=?").run(req.params.id);
  if (old && old.address) blacklistChanged([old.address]);
  res.json({ ok: true });
});

// ── Proxy accounts — Admin thêm; nhân viên xử lý tự chọn "đang dùng" (mọi thành viên đổi được) ──
function requireOrderStaff(req, res, next) {
  if (!["Admin", "Leader", "Member"].includes(req.user.role)) return res.status(403).json({ error: "Chỉ dành cho nhân viên xử lý đơn" });
  next();
}
// Team bị Admin ẩn khỏi trang Proxy → thành viên team đó không xem được.
const proxyAllowed = (user) => {
  if (user.role === "Admin") return true;
  const hidden = getSetting("proxyHiddenTeams", []);
  const teams = user.teamIds || [];
  if (!teams.length || !hidden.length) return true;
  return teams.some((t) => !hidden.includes(t));   // còn ít nhất 1 team không bị ẩn
};
function requireProxyAccess(req, res, next) {
  if (!proxyAllowed(req.user)) return res.status(403).json({ error: "Team của bạn không được xem Proxy" });
  next();
}
const proxyOut = (p) => ({ id: p.id, name: p.name, note: p.note || "", adminNote: p.admin_note || "", userId: p.user_id || "", userName: p.user_name || "", usedAt: p.used_at || 0, createdAt: p.created_at });
app.get("/api/proxies", requireAuth, requireOrderStaff, requireProxyAccess, (req, res) => {
  res.json({ proxies: db.prepare("SELECT * FROM proxies ORDER BY created_at").all().map(proxyOut) });
});
app.post("/api/proxies", requireAdmin, (req, res) => {
  const name = String(req.body.name || "").trim();
  if (!name) return res.status(400).json({ error: "Thiếu tên/tài khoản proxy" });
  const id = newId("px");
  db.prepare("INSERT INTO proxies (id,name,note,created_at) VALUES (?,?,?,?)").run(id, name, String(req.body.note || ""), Date.now());
  res.json({ proxy: proxyOut(db.prepare("SELECT * FROM proxies WHERE id=?").get(id)) });
});
app.put("/api/proxies/:id", requireAdmin, (req, res) => {   // Admin sửa tên/ghi chú
  const p = db.prepare("SELECT * FROM proxies WHERE id=?").get(req.params.id);
  if (!p) return res.status(404).json({ error: "Không tìm thấy proxy" });
  const b = req.body || {};
  const sets = [], vals = [];
  if ("name" in b) { const n = String(b.name || "").trim(); if (!n) return res.status(400).json({ error: "Tên trống" }); sets.push("name=?"); vals.push(n); }
  if ("note" in b) { sets.push("note=?"); vals.push(String(b.note || "")); }
  if (sets.length) db.prepare(`UPDATE proxies SET ${sets.join(",")} WHERE id=?`).run(...vals, p.id);
  res.json({ proxy: proxyOut(db.prepare("SELECT * FROM proxies WHERE id=?").get(p.id)) });
});
app.delete("/api/proxies/:id", requireAdmin, (req, res) => {
  db.prepare("DELETE FROM proxies WHERE id=?").run(req.params.id);
  res.json({ ok: true });
});
// Note cho Admin — mọi nhân viên xử lý ghi/sửa được (báo tình trạng proxy cho Admin).
app.post("/api/proxies/:id/admin-note", requireAuth, requireOrderStaff, requireProxyAccess, (req, res) => {
  const p = db.prepare("SELECT * FROM proxies WHERE id=?").get(req.params.id);
  if (!p) return res.status(404).json({ error: "Không tìm thấy proxy" });
  db.prepare("UPDATE proxies SET admin_note=? WHERE id=?").run(String(req.body.adminNote || ""), p.id);
  res.json({ proxy: proxyOut(db.prepare("SELECT * FROM proxies WHERE id=?").get(p.id)) });
});
// Đặt/nhả người đang dùng — bất kỳ nhân viên xử lý nào cũng đổi được.
app.post("/api/proxies/:id/use", requireAuth, requireOrderStaff, requireProxyAccess, (req, res) => {
  const p = db.prepare("SELECT * FROM proxies WHERE id=?").get(req.params.id);
  if (!p) return res.status(404).json({ error: "Không tìm thấy proxy" });
  const release = !!(req.body && req.body.release);
  db.prepare("UPDATE proxies SET user_id=?, user_name=?, used_at=? WHERE id=?")
    .run(release ? "" : req.user.id, release ? "" : req.user.name, release ? 0 : Date.now(), p.id);
  res.json({ proxy: proxyOut(db.prepare("SELECT * FROM proxies WHERE id=?").get(p.id)) });
});

// ── Buổi làm việc — Admin bấm bắt đầu/kết thúc; thống kê thẻ + đơn trong buổi ───
// teams = null → toàn công ty (Admin); mảng team id → chỉ đơn của các team đó + thẻ của thành viên các team đó.
// Một "lần xử lý" = note "Đã xử lý", HOẶC note "Ped" thẳng (trạng thái trước đó không phải "Đã xử lý").
const procCond = (a) => `(${a}.new_value='${PROCESSED_STATUS}' OR (LOWER(${a}.new_value)='ped' AND COALESCE(${a}.old_value,'')!='${PROCESSED_STATUS}'))`;
function sessionStats(s, e, teams = null) {
  const end = e || Date.now();
  const tq = teams ? ` AND team IN (${teams.map(() => "?").join(",") || "''"})` : "";      // lọc bảng orders
  const tqo = tq.replace(" team ", " o.team ");                                              // lọc bảng orders alias o
  const tv = teams || [];
  const mates = teams ? teammateIds(teams) : null;
  const up = db.prepare("SELECT COUNT(*) c FROM orders WHERE master_status='Đã Up' AND finalized_at>=? AND finalized_at<=?" + tq).get(s, end, ...tv).c;
  const cancel = db.prepare("SELECT COUNT(*) c FROM orders WHERE master_status='Đã Cancel' AND finalized_at>=? AND finalized_at<=?" + tq).get(s, end, ...tv).c;
  // Đơn được chuyển sang "Đã xử lý" trong buổi (theo audit_log — thời điểm & người đổi trạng thái).
  const processed = teams
    ? db.prepare("SELECT COUNT(*) c FROM audit_log a JOIN orders o ON o.id=a.order_id WHERE a.entity='purchase' AND a.field='processStatus' AND " + procCond("a") + " AND COALESCE(a.undone,0)=0 AND a.created_at>=? AND a.created_at<=?" + tqo).get(s, end, ...tv).c
    : db.prepare("SELECT COUNT(*) c FROM audit_log a WHERE a.entity='purchase' AND a.field='processStatus' AND " + procCond("a") + " AND COALESCE(a.undone,0)=0 AND a.created_at>=? AND a.created_at<=?").get(s, end).c;
  const byUser = {};
  const ensure = (id, name) => byUser[id] || (byUser[id] = { name: name || "—", processed: 0, cards: 0, up: 0 });
  // Thẻ nhận: thẻ được cấp cho NV (Mua thẻ) có trạng thái HỢP LỆ (cardCountStatuses), tính theo ngày cấp trong buổi.
  const countSet = new Set((getSetting("cardCountStatuses", ["Live Bill", "Sai bill"]) || []).map((x) => String(x).toLowerCase()));
  const allCards = new Set();
  for (const c of db.prepare("SELECT requester_id, requester_name, card_value, status FROM card_requests WHERE card_value!='' AND created_at>=? AND created_at<=?").all(s, end)) {
    if (!countSet.has(String(c.status || "").toLowerCase())) continue;   // chỉ đếm thẻ trạng thái hợp lệ
    if (mates && !mates.has(c.requester_id)) continue;                   // ngoài team người xem
    const u = ensure(c.requester_id, c.requester_name);
    (u._cards || (u._cards = new Set())).add(c.card_value);
    allCards.add(c.card_value);
  }
  for (const u of Object.values(byUser)) { if (u._cards) { u.cards = u._cards.size; delete u._cards; } }
  // Số đơn chuyển "Đã xử lý": nhóm theo người nhận đơn (thành viên xử lý).
  for (const r of db.prepare("SELECT o.claimed_by cb, o.claimed_name cn, COUNT(*) c FROM audit_log a JOIN orders o ON o.id=a.order_id WHERE a.entity='purchase' AND a.field='processStatus' AND " + procCond("a") + " AND COALESCE(a.undone,0)=0 AND o.claimed_by!='' AND a.created_at>=? AND a.created_at<=?" + tqo + " GROUP BY o.claimed_by").all(s, end, ...tv))
    ensure(r.cb, r.cn).processed = r.c;
  // Đơn Đã Up (Lister/Admin chốt) — vẫn hiển thị tham khảo.
  for (const r of db.prepare("SELECT claimed_by cb, claimed_name cn, COUNT(*) c FROM orders WHERE master_status='Đã Up' AND claimed_by!='' AND finalized_at>=? AND finalized_at<=?" + tq + " GROUP BY claimed_by").all(s, end, ...tv))
    ensure(r.cb, r.cn).up = r.c;

  // Thống kê theo SITE trong buổi — chỉ tính khi NV thật sự NOTE TRẠNG THÁI trong buổi (chạm/sửa ô khác không tính):
  //  - "Số lần xử lý" (total) = số LẦN note "Đã xử lý" trong buổi — thẻ bỏ trạng thái rồi làm lại, note lại → cộng thêm 1;
  //  - mỗi cột trạng thái = số lần note trạng thái đó trong buổi. Bỏ trạng thái KHÔNG trừ.
  // Thao tác đã hoàn tác (undone) không tính. "up" = đơn Đã Up chốt trong buổi theo site.
  const siteMap = {};
  const ensureSite = (name) => siteMap[name] || (siteMap[name] = { site: name, total: 0, status: {}, up: 0, success: 0, fail: 0, waiting: 0 });
  for (const r of db.prepare(`SELECT p.site AS site, a.new_value AS st, COUNT(*) c
      FROM audit_log a JOIN purchases p ON p.id=a.entity_id
      WHERE a.entity='purchase' AND a.field='processStatus' AND COALESCE(a.undone,0)=0 AND COALESCE(a.new_value,'')!=''
        AND a.created_at>=? AND a.created_at<=? AND COALESCE(p.site,'')!=''`
      + (teams ? ` AND p.order_id IN (SELECT id FROM orders WHERE 1=1${tq})` : "")
      + " GROUP BY p.site, a.new_value").all(s, end, ...tv)) {
    ensureSite(r.site).status[r.st] = r.c;
  }
  // KẾT QUẢ của từng lần note "Đã xử lý" — tính vào CHÍNH BUỔI làm đơn đó (dù kết quả có sau):
  //  lần đổi trạng thái KẾ TIẾP của thẻ → Ped / Có Tracking = THÀNH CÔNG; bỏ trạng thái / khác (làm lại) = THẤT BẠI;
  //  chưa đổi gì = CHỜ KẾT QUẢ.
  const okSet = new Set(["ped", "có tracking"]);
  //  Note "Ped" thẳng (không qua "Đã xử lý") = 1 lần xử lý THÀNH CÔNG ngay.
  for (const r of db.prepare(`SELECT p.site AS site, a.new_value AS st,
        (SELECT b.new_value FROM audit_log b WHERE b.order_id=a.order_id AND b.entity='purchase' AND b.entity_id=a.entity_id
           AND b.field='processStatus' AND COALESCE(b.undone,0)=0 AND b.created_at>a.created_at ORDER BY b.created_at LIMIT 1) AS nxt
      FROM audit_log a JOIN purchases p ON p.id=a.entity_id
      WHERE a.entity='purchase' AND a.field='processStatus' AND COALESCE(a.undone,0)=0 AND ${procCond("a")}
        AND a.created_at>=? AND a.created_at<=? AND COALESCE(p.site,'')!=''`
      + (teams ? ` AND p.order_id IN (SELECT id FROM orders WHERE 1=1${tq})` : "")).all(s, end, ...tv)) {
    const u = ensureSite(r.site);
    u.total++;
    if (r.st !== PROCESSED_STATUS) u.success++;          // Ped thẳng
    else if (r.nxt == null) u.waiting++;
    else if (okSet.has(String(r.nxt).toLowerCase())) u.success++;
    else u.fail++;
  }
  for (const r of db.prepare(`SELECT p.site AS site, COUNT(DISTINCT o.id) c FROM orders o JOIN purchases p ON p.order_id=o.id
      WHERE o.master_status='Đã Up' AND o.finalized_at>=? AND o.finalized_at<=? AND COALESCE(p.site,'')!=''${tqo} GROUP BY p.site`).all(s, end, ...tv))
    ensureSite(r.site).up = r.c;
  const bySite = Object.values(siteMap).sort((a, b) => b.total - a.total);

  // Thống kê theo BANG trong buổi: mỗi lần note "Đã xử lý" → bang của ĐƠN (từ Address);
  // thẻ dùng trên dòng đó → bang của THẺ (từ nội dung yêu cầu thẻ, không có thì Bang+Zip ở Kho thẻ).
  const stateMap = {};
  const ensureState = (st) => stateMap[st] || (stateMap[st] = { state: st, processed: 0, _orders: new Set(), _cards: new Set(), _sameCards: new Set() });
  const cardStateMemo = new Map();
  const reqOfCard = db.prepare("SELECT content FROM card_requests WHERE card_value=? ORDER BY created_at DESC LIMIT 1");
  const stockOfCard = db.prepare("SELECT state_zip FROM card_stock WHERE card_value=? LIMIT 1");
  const cardState = (cv) => {
    if (cardStateMemo.has(cv)) return cardStateMemo.get(cv);
    const rq = reqOfCard.get(cv); let st = rq ? parseStateZipText(rq.content).state : "";
    if (!st) { const sk = stockOfCard.get(cv); st = sk ? parseStateZipText(sk.state_zip).state : ""; }
    cardStateMemo.set(cv, st); return st;
  };
  for (const r of db.prepare(`SELECT a.order_id AS oid, o.address AS addr, p.card AS card
      FROM audit_log a JOIN orders o ON o.id=a.order_id LEFT JOIN purchases p ON p.id=a.entity_id
      WHERE a.entity='purchase' AND a.field='processStatus' AND ${procCond("a")} AND COALESCE(a.undone,0)=0
        AND a.created_at>=? AND a.created_at<=?` + tqo).all(s, end, ...tv)) {
    const os = (parseStateZip(r.addr) || {}).state || "?";
    const S = ensureState(os); S.processed++; S._orders.add(r.oid);
    if (r.card) {
      const cs = cardState(r.card) || "?";
      ensureState(cs)._cards.add(r.card);
      if (cs === os && cs !== "?") S._sameCards.add(r.card);
    }
  }
  const byState = Object.values(stateMap).map((x) => ({ state: x.state, processed: x.processed, orders: x._orders.size,
    cards: x._cards.size, sameCards: x._sameCards.size }))
    .sort((a, b) => (a.state === "?") - (b.state === "?") || b.processed - a.processed || b.cards - a.cards || a.state.localeCompare(b.state));

  return { up, cancel, cards: allCards.size, processed, bySite, byState,
    byUser: Object.values(byUser).sort((a, b) => b.processed - a.processed || b.cards - a.cards || b.up - a.up) };
}
// Cache stats buổi ĐÃ kết thúc theo id|nhóm team (window cố định) — không tính lại mỗi lần poll.
// Xóa toàn bộ cache của 1 buổi: lọc key bắt đầu bằng "id|".
const _endedSessionStats = new Map();
setInterval(() => _endedSessionStats.clear(), 3 * 60 * 1000);   // kết quả (thành công/thất bại) có thể đến sau → làm mới 3 phút/lần
_endedSessionStats.delete = function (id) { for (const k of [...this.keys()]) if (k === id || k.startsWith(id + "|")) Map.prototype.delete.call(this, k); return true; };
let _workSessionsCache = {};   // key nhóm team -> { at, payload }
// Admin xem toàn công ty; Leader/Member chỉ xem số liệu của team mình (chỉ xem, không bấm bắt đầu/kết thúc).
app.get("/api/work-sessions", requireAuth, requireOrderStaff, (req, res) => {
  const now = Date.now();
  const teams = req.user.role === "Admin" ? null : [...(req.user.teamIds || [])].sort();
  const key = teams ? teams.join(",") : "*";
  const c = _workSessionsCache[key];
  if (c && c.payload && now - c.at < 8000) return res.json(c.payload);
  const rows = db.prepare("SELECT * FROM work_sessions ORDER BY started_at DESC LIMIT 40").all();
  const active = rows.find((r) => !r.ended_at) || null;
  const payload = {
    scope: teams ? "team" : "all",
    active: active ? { id: active.id, startedAt: active.started_at, startedByName: active.started_by_name, stats: sessionStats(active.started_at, 0, teams) } : null,
    sessions: rows.filter((r) => r.ended_at).map((r) => {
      const ck = r.id + "|" + key;
      let stats = _endedSessionStats.get(ck);
      if (!stats) { stats = sessionStats(r.started_at, r.ended_at, teams); _endedSessionStats.set(ck, stats); }
      return { id: r.id, startedAt: r.started_at, endedAt: r.ended_at, startedByName: r.started_by_name, note: r.note || "", stats };
    }),
  };
  _workSessionsCache[key] = { at: now, payload };
  res.json(payload);
});
app.post("/api/work-sessions/start", requireAdmin, (req, res) => {
  const open = db.prepare("SELECT id FROM work_sessions WHERE ended_at=0").get();
  if (open) return res.status(400).json({ error: "Đang có buổi mở — kết thúc buổi hiện tại trước" });
  const id = newId("ws");
  db.prepare("INSERT INTO work_sessions (id,started_at,started_by_name) VALUES (?,?,?)").run(id, Date.now(), req.user.name);
  _workSessionsCache = {};
  res.json({ ok: true, id });
});
app.post("/api/work-sessions/end", requireAdmin, (req, res) => {
  const open = db.prepare("SELECT * FROM work_sessions WHERE ended_at=0 ORDER BY started_at DESC").get();
  if (!open) return res.status(400).json({ error: "Không có buổi nào đang mở" });
  db.prepare("UPDATE work_sessions SET ended_at=?, note=? WHERE id=?").run(Date.now(), String(req.body.note || ""), open.id);
  _endedSessionStats.delete(open.id); _workSessionsCache = {};
  res.json({ ok: true });
});
app.delete("/api/work-sessions/:id", requireAdmin, (req, res) => {
  db.prepare("DELETE FROM work_sessions WHERE id=?").run(req.params.id);
  _endedSessionStats.delete(req.params.id); _workSessionsCache = {};
  res.json({ ok: true });
});
// Tự động reset buổi làm việc mỗi ngày lúc giờ cấu hình (giờ VN, UTC+7 — không lệ thuộc TZ máy chủ).
// Cấu hình: setting "wsAutoReset" = { enabled, time:"HH:MM" }. Giờ đến → kết thúc buổi đang mở + mở buổi mới.
function autoResetWorkSessionTick() {
  const cfg = getSetting("wsAutoReset", { enabled: false, time: "" });
  if (!cfg || !cfg.enabled || !/^\d{2}:\d{2}$/.test(cfg.time || "")) return;
  const d = new Date(Date.now() + 7 * 3600 * 1000);   // giờ VN qua UTC+7
  const hhmm = `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
  if (hhmm !== cfg.time) return;
  const today = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
  if (getSetting("wsLastAutoReset", "") === today) return;   // đã reset trong ngày → khỏi lặp
  setSetting("wsLastAutoReset", today);
  const open = db.prepare("SELECT * FROM work_sessions WHERE ended_at=0 ORDER BY started_at DESC").get();
  if (open) db.prepare("UPDATE work_sessions SET ended_at=?, note=? WHERE id=?").run(Date.now(), open.note || "Tự động kết thúc", open.id);
  const id = newId("ws");
  db.prepare("INSERT INTO work_sessions (id,started_at,started_by_name,note) VALUES (?,?,?,?)").run(id, Date.now(), "Tự động", "Tự động bắt đầu");
  if (open) _endedSessionStats.delete(open.id);
  _workSessionsCache = {};
}
setInterval(autoResetWorkSessionTick, 60000);

// ── Leaderboard: rank order-processing members ────────────────────────────────
// Metrics per member (by orders they claimed): số đơn, số thẻ dùng, đơn/thẻ,
// profit (đơn Đã Up), profit/thẻ. Admin thấy mọi người + bảng so sánh team;
// Leader/Member chỉ thấy thành viên cùng team với mình.
let _lbCache = {};   // key(from|to|month) -> { at, data } — số liệu chung cache 20s, lọc theo người xem sau
app.get("/api/leaderboard", requireAuth, (req, res) => {
  const from = String(req.query.from || "").trim(), to = String(req.query.to || "").trim();
  const monthQ = String(req.query.month || "").trim();
  const lbKey = `${from}|${to}|${monthQ}`;
  let lc = _lbCache[lbKey];
  if (!lc || Date.now() - lc.at >= 20000) lc = _lbCache[lbKey] = { at: Date.now(), data: computeLeaderboard(from, to, monthQ) };
  const { rows, teamOf, upByTeam, teams } = lc.data;
  const u = req.user;
  if (u.role === "Admin") {
    const up = Object.values(upByTeam).reduce((a, t) => a + t.up, 0), unclaimedUp = Object.values(upByTeam).reduce((a, t) => a + t.unclaimed, 0);
    return res.json({ leaderboard: rows, totals: { up, unclaimedUp }, teams, scope: "all" });
  }
  const mine = new Set(u.teamIds || []);
  const shown = rows.filter((r) => r.id === u.id || (teamOf[r.id] || []).some((t) => mine.has(t)));
  let up = 0, unclaimedUp = 0;
  for (const t of mine) if (upByTeam[t]) { up += upByTeam[t].up; unclaimedUp += upByTeam[t].unclaimed; }
  res.json({ leaderboard: shown, totals: { up, unclaimedUp }, scope: "team" });
});
function computeLeaderboard(from, to, monthQ) {
  const allUsers = db.prepare("SELECT id,name,team_ids FROM users").all();
  const nameById = Object.fromEntries(allUsers.map((u) => [u.id, u.name]));
  const teamOf = Object.fromEntries(allUsers.map((u) => [u.id, JSON.parse(u.team_ids || "[]")]));
  const countSet = new Set((getSetting("cardCountStatuses", ["Live Bill", "Sai bill"]) || []).map((s) => String(s).toLowerCase()));
  // KỲ: nếu có from/to → lọc theo NGÀY TẠO trong khoảng (giống Thống kê chi phí). Không thì theo tháng lịch (period).
  const isAll = monthQ === "all";
  const inRange = (ts) => { const d = dOf(ts); return (!from || d >= from) && (!to || d <= to); };
  // Tháng lịch (dùng cho fallback THẺ khi chỉ chọn tháng, không có from/to).
  const orderMonth = isAll ? "" : (from ? from.slice(0, 7) : (monthQ || getActiveMonth()));
  // ĐƠN (Đã Up / Đã Cancel) & Profit: tính theo THÁNG của đơn (period) → KHỚP ĐÚNG Sheet Con & Sheet Tổng.
  // (Số thẻ vẫn tính theo khoảng NGÀY của kỳ ở vòng lặp card_requests bên dưới.)
  const scopeM = (arr) => {
    if (isAll) return arr;
    return orderMonth ? arr.filter((o) => o.period === orderMonth) : arr;
  };

  const orders = scopeM(db.prepare("SELECT id, team, claimed_by, claimed_name, profit, period, created_at, finalized_at FROM orders WHERE claimed_by!='' AND master_status='Đã Up'").all());
  // Cancelled orders (for Fail rate). failSet = reasons that count as processor fault.
  const failSet = new Set((getSetting("failCancelReasons", ["Lỗi xử lý (NV)"]) || []).map((s) => String(s).toLowerCase()));
  const cancels = scopeM(db.prepare("SELECT team, claimed_by, claimed_name, cancel_reason, period, created_at, finalized_at FROM orders WHERE claimed_by!='' AND master_status='Đã Cancel'").all());

  const mkUser = (id, name) => ({ id, name: nameById[id] || name || "—", orders: 0, profit: 0, cardSet: new Set(), cancels: 0, failCancels: 0, upList: [] });
  const byUser = {};
  // So sánh team (Admin): đơn/profit/cancel theo TEAM CỦA ĐƠN; thẻ theo team (đầu tiên) của người yêu cầu.
  const byTeam = {};
  const T = (id) => byTeam[id || ""] || (byTeam[id || ""] = { orders: 0, profit: 0, cardSet: new Set(), cancels: 0, failCancels: 0, members: new Set() });
  // Người không còn team (đã nghỉ/chuyển) → thẻ tính cho team họ nhận đơn nhiều nhất.
  let _mainTeam = null;
  const mainTeamOf = (uid) => {
    if (!_mainTeam) {
      _mainTeam = {};
      for (const r of db.prepare("SELECT claimed_by, team, COUNT(*) c FROM orders WHERE claimed_by!='' AND team!='' GROUP BY claimed_by, team ORDER BY c DESC").all())
        if (!_mainTeam[r.claimed_by]) _mainTeam[r.claimed_by] = r.team;
    }
    return _mainTeam[uid] || "";
  };
  for (const o of orders) { const t = T(o.team); t.orders++; t.profit += o.profit || 0; t.members.add(o.claimed_by); }
  for (const o of cancels) { const t = T(o.team); t.cancels++; if (o.cancel_reason && failSet.has(String(o.cancel_reason).toLowerCase())) t.failCancels++; }
  for (const o of orders) {
    const u = byUser[o.claimed_by] || (byUser[o.claimed_by] = mkUser(o.claimed_by, o.claimed_name));
    u.orders++; u.profit += o.profit || 0;
    // để đối chiếu: đơn nào được tính, chốt lúc nào, thuộc tháng lịch nào
    u.upList.push({ id: o.id, at: o.finalized_at || o.created_at, period: o.period || "", profit: o.profit || 0 });
  }
  for (const o of cancels) {
    const u = byUser[o.claimed_by] || (byUser[o.claimed_by] = mkUser(o.claimed_by, o.claimed_name));
    u.cancels++;
    if (o.cancel_reason && failSet.has(String(o.cancel_reason).toLowerCase())) u.failCancels++;
  }
  // Số thẻ = thẻ NV được cấp ở Mua thẻ (theo người yêu cầu) có trạng thái HỢP LỆ (Live Bill / Sai bill),
  // tính theo THÁNG CẤP (card_requests.period — cuốn theo chốt tháng đơn). Không phụ thuộc gán vào Sheet Con.
  for (const c of db.prepare("SELECT requester_id, requester_name, card_value, status, period, created_at FROM card_requests WHERE card_value!=''").all()) {
    if (!countSet.has(String(c.status || "").toLowerCase())) continue;
    // THẺ: tính theo KHOẢNG NGÀY của kỳ (kể từ ngày chốt kỳ), không theo tháng lịch.
    if (!isAll) {
      if (from || to) { if (!inRange(c.created_at)) continue; }
      else { const cm = c.period || ymOf(c.created_at); if (cm !== orderMonth) continue; }
    }
    const u = byUser[c.requester_id] || (byUser[c.requester_id] = mkUser(c.requester_id, c.requester_name));
    u.cardSet.add(c.card_value);
    T((teamOf[c.requester_id] || [])[0] || mainTeamOf(c.requester_id)).cardSet.add(c.card_value);
  }
  const round = (n) => Math.round(n * 100) / 100;
  const rows = Object.values(byUser).map((u) => {
    const cards = u.cardSet.size;
    const handled = u.orders + u.cancels;   // tổng đơn đã chốt (Đã Up + Đã Cancel)
    return {
      id: u.id, name: u.name, orders: u.orders, cards, profit: round(u.profit),
      ordersPerCard: cards ? round(u.orders / cards) : 0,
      profitPerCard: cards ? round(u.profit / cards) : 0,
      failCancels: u.failCancels, handled,
      failRate: handled ? round((100 * u.failCancels) / handled) : 0,
      upList: u.upList.sort((a, b) => (b.at || 0) - (a.at || 0)),
    };
  });
  rows.sort((a, b) => b.orders - a.orders);
  // Tổng để đối chiếu: Leaderboard chỉ tính đơn CÓ người nhận → đơn Đã Up chưa ai nhận không vào bảng.
  const allUp = scopeM(db.prepare("SELECT team, claimed_by, period, created_at, finalized_at FROM orders WHERE master_status='Đã Up'").all());
  const upByTeam = {};
  for (const o of allUp) { const t = upByTeam[o.team || ""] || (upByTeam[o.team || ""] = { up: 0, unclaimed: 0 }); t.up++; if (!o.claimed_by) t.unclaimed++; }
  const teamName = Object.fromEntries(db.prepare("SELECT id,name FROM teams").all().map((t) => [t.id, t.name]));
  const teams = Object.entries(byTeam).map(([id, t]) => {
    const cards = t.cardSet.size, handled = t.orders + t.cancels;
    return {
      id, name: id ? (teamName[id] || id) : "(Không có team)", members: t.members.size,
      orders: t.orders, cards, profit: round(t.profit),
      ordersPerCard: cards ? round(t.orders / cards) : 0,
      profitPerCard: cards ? round(t.profit / cards) : 0,
      profitPerMember: t.members.size ? round(t.profit / t.members.size) : 0,
      failCancels: t.failCancels, handled,
      failRate: handled ? round((100 * t.failCancels) / handled) : 0,
      unclaimedUp: (upByTeam[id] || {}).unclaimed || 0,
    };
  }).sort((a, b) => b.orders - a.orders);
  return { rows, teamOf, upByTeam, teams };
}

// ── Tổng kết lương NV xử lý đơn (Admin) — xem server/salary.js ────────────────
salaryHooks = registerSalaryRoutes(app, { db, getSetting, setSetting, requireAdmin });

// ── Tracking (AfterShip) ──────────────────────────────────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const getAftership = () => {
  const c = getSetting("aftership", {});
  const keys = Array.isArray(c.keys) ? c.keys.filter(Boolean) : (c.apiKey ? [c.apiKey] : []);
  return { enabled: !!c.enabled, keys };
};
const FREE_LIMIT = 50;   // AfterShip free shipments / account / month
const monthStart = () => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), 1).getTime(); };
const keyUsage = (key) => db.prepare("SELECT COUNT(*) c FROM shipments WHERE account=? AND created_at>=?").get(key, monthStart()).c;
function pickKey(keys) {   // least-used key still under the monthly limit
  let best = null, bestU = Infinity;
  for (const k of keys) { const u = keyUsage(k); if (u < FREE_LIMIT && u < bestU) { best = k; bestU = u; } }
  return best;
}

async function asRegister(tn, key) {                  // register a tracking on a specific key (uses 1 quota)
  try {
    const r = await fetch("https://api.aftership.com/v4/trackings", {
      method: "POST", headers: { "aftership-api-key": key, "Content-Type": "application/json" },
      body: JSON.stringify({ tracking: { tracking_number: tn } }),
    });
    const d = await r.json().catch(() => ({}));
    const code = d && d.meta && d.meta.code;
    const t = d && d.data && d.data.tracking;
    if (t) return { ok: true, slug: t.slug || "", tag: t.tag || "Pending" };
    if (code === 4003) return { ok: false, exists: true };   // already exists under THIS key
    if (r.status === 402 || r.status === 429 || code === 4101 || code === 4102) return { ok: false, exhausted: true };
    return { ok: false };
  } catch { return { ok: false }; }
}
// Try keys least-used-first; on quota/error rotate to the next key.
async function registerWithRotation(tn, keys) {
  const cands = keys.map((k) => ({ k, u: keyUsage(k) })).filter((x) => x.u < FREE_LIMIT)
    .sort((a, b) => a.u - b.u).map((x) => x.k);
  for (const key of cands) {
    const reg = await asRegister(tn, key);
    if (reg.ok) return { slug: reg.slug, tag: reg.tag, account: key };
    if (reg.exists) return { slug: "", tag: "Pending", account: key };
    await sleep(250);   // exhausted / error → rotate to next key
  }
  return null;          // all keys full or failed
}
async function asStatus(slug, tn, key) {               // poll status (no quota cost)
  if (!key) return null;
  try {
    const url = slug
      ? `https://api.aftership.com/v4/trackings/${slug}/${encodeURIComponent(tn)}`
      : `https://api.aftership.com/v4/trackings?keyword=${encodeURIComponent(tn)}`;
    const r = await fetch(url, { headers: { "aftership-api-key": key } });
    const d = await r.json().catch(() => ({}));
    const t = slug ? (d.data && d.data.tracking) : (d.data && d.data.trackings && d.data.trackings[0]);
    if (!t) return null;
    const cp = t.checkpoints || [];
    return { slug: t.slug || slug, tag: t.tag || "", message: cp.length ? (cp[cp.length - 1].message || "") : "" };
  } catch { return null; }
}

// Register new tracking numbers (distributed across keys) + refresh non-delivered ones.
let trackingBusy = false;
async function refreshTrackings() {
  const cfg = getAftership();
  if (!cfg.enabled || !cfg.keys.length || trackingBusy) return;
  trackingBusy = true;
  try {
    const tns = [...new Set(db.prepare(
      "SELECT DISTINCT p.tracking AS t FROM purchases p JOIN orders o ON o.id=p.order_id WHERE p.tracking!='' AND o.master_status='Đã Up'")
      .all().map((r) => r.t))];
    for (const tn of tns) {
      let sh = db.prepare("SELECT * FROM shipments WHERE tracking_number=?").get(tn);
      if (!sh) {
        const reg = await registerWithRotation(tn, cfg.keys);
        if (!reg) continue;                           // all keys full/failed → retry next run
        db.prepare("INSERT OR IGNORE INTO shipments (tracking_number,slug,tag,message,checked_at,registered,account,created_at) VALUES (?,?,?,?,?,?,?,?)")
          .run(tn, reg.slug, reg.tag, "", Date.now(), 1, reg.account, Date.now());
        sh = db.prepare("SELECT * FROM shipments WHERE tracking_number=?").get(tn);
        await sleep(350);
      }
      if (sh && sh.tag !== "Delivered" && sh.account) {
        const st = await asStatus(sh.slug, tn, sh.account);
        if (st) db.prepare("UPDATE shipments SET slug=?, tag=?, message=?, checked_at=?, registered=1 WHERE tracking_number=?")
          .run(st.slug || sh.slug, st.tag || sh.tag, st.message || sh.message, Date.now(), tn);
        await sleep(350);
      }
    }
  } finally { trackingBusy = false; }
}
setInterval(() => refreshTrackings().catch(() => {}), 3 * 60 * 60 * 1000);   // every 3h
setTimeout(() => refreshTrackings().catch(() => {}), 20000);

// Tracking list for the current user (Admin = all Đã Up; Leader/Member = own teams).
let _trackCache = {};   // scope -> { at, items } (cache 20s, dùng chung)
app.get("/api/tracking", requireAuth, (req, res) => {
  const u = req.user;
  const cfg = getAftership();
  const meta = {
    aftership: cfg.enabled && cfg.keys.length > 0,
    quota: { keys: cfg.keys.length, limit: cfg.keys.length * FREE_LIMIT, used: cfg.keys.reduce((s, k) => s + keyUsage(k), 0) },
  };
  let scope, teams = null;
  if (u.role === "Admin") scope = "admin";
  else if (u.role === "Leader" || u.role === "Member") { teams = u.teamIds || []; if (!teams.length) return res.json({ items: [], ...meta }); scope = "t:" + teams.slice().sort().join(","); }
  else return res.json({ items: [], ...meta });
  const cc = _trackCache[scope];
  if (cc && Date.now() - cc.at < 20000) return res.json({ items: cc.items, ...meta });

  const orders = teams
    ? db.prepare(`SELECT id,store,team FROM orders WHERE master_status='Đã Up' AND team IN (${teams.map(() => "?").join(",")})`).all(...teams)
    : db.prepare("SELECT id,store,team FROM orders WHERE master_status='Đã Up'").all();
  const oMap = Object.fromEntries(orders.map((o) => [o.id, o]));
  const ids = orders.map((o) => o.id);
  let items = [];
  if (ids.length) {
    const chunk = (arr, n, fn) => { for (let i = 0; i < arr.length; i += n) fn(arr.slice(i, i + n)); };
    const purs = [];
    chunk(ids, 500, (c) => purs.push(...db.prepare(`SELECT order_id, tracking, order_number FROM purchases WHERE tracking!='' AND order_id IN (${c.map(() => "?").join(",")})`).all(...c)));
    const tns = [...new Set(purs.map((p) => p.tracking).filter(Boolean))];
    const shipMap = {};   // 1 truy vấn gộp thay vì N+1
    chunk(tns, 500, (c) => { for (const sh of db.prepare(`SELECT * FROM shipments WHERE tracking_number IN (${c.map(() => "?").join(",")})`).all(...c)) shipMap[sh.tracking_number] = sh; });
    items = purs.map((p) => {
      const o = oMap[p.order_id], sh = shipMap[p.tracking];
      return { trackingNumber: p.tracking, orderId: p.order_id, store: o.store, orderNumber: p.order_number, tag: sh ? sh.tag : "", message: sh ? sh.message : "", checkedAt: sh ? sh.checked_at : 0 };
    });
  }
  _trackCache[scope] = { at: Date.now(), items };
  res.json({ items, ...meta });
});

app.post("/api/tracking/refresh", requireAuth, async (req, res) => {
  const c = getAftership();
  if (!c.enabled || !c.keys.length) return res.status(400).json({ error: "Admin chưa cấu hình AfterShip (cần ít nhất 1 API key)" });
  await refreshTrackings();
  res.json({ ok: true });
});

// ── Serve built client in production ──────────────────────────────────────────
// index.html: no-cache → trình duyệt LUÔN kiểm tra bản mới → mỗi lần deploy tự nạp bundle mới (không cần Ctrl+F5).
// assets/*-<hash>.js|css: tên có hash, bất biến → cache 1 năm.
const dist = path.join(__dirname, "..", "dist");
// Phiên bản build = hash của index.html (đổi khi có bundle mới). Client so để tự reload khi deploy.
let BUILD_VERSION = String(Date.now());
try { BUILD_VERSION = crypto.createHash("md5").update(fs.readFileSync(path.join(dist, "index.html"))).digest("hex").slice(0, 10); } catch {}
app.get("/api/version", (req, res) => res.json({ v: BUILD_VERSION }));
app.use(express.static(dist, {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith("index.html")) res.setHeader("Cache-Control", "no-cache");
    else if (filePath.includes(`${path.sep}assets${path.sep}`)) res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
  },
}));
app.get(/^\/(?!api\/).*/, (req, res) => {
  res.setHeader("Cache-Control", "no-cache, must-revalidate");
  res.sendFile(path.join(dist, "index.html"));
});

// MÔ HÌNH LAN: VPS không giữ khóa thẻ. Thẻ lưu/trả dạng ciphertext; trình duyệt (ở LAN) tự
// giải mã. So khớp/stats chạy trên ciphertext. Không có bước migrate/nạp khóa ở server.
console.log("[cards] 🔐 Chế độ LAN: VPS chỉ lưu/trả ciphertext — khóa thẻ nằm ở LAN văn phòng, không trên server.");

// Tính sẵn các tổng hợp nặng ở nền → request không bao giờ phải quét toàn bảng.
refreshOrderAggs(); refreshCardStats();
setInterval(refreshOrderAggs, 30000);
setInterval(refreshCardStats, 30000);

app.listen(PORT, () => console.log(`[order-hub] API on http://localhost:${PORT}`));

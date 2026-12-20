/**
 * LineNotify — ช่องทาง LINE ผ่าน LINE Official Account ขององค์กร (Messaging API)
 *
 * ✅ (21 ธ.ค. 2569 ERP เฟส 6 ผู้ใช้: "ต้องการที่เป็นแบบฟรี") แพ็กเกจฟรีจำกัดจำนวนข้อความต่อเดือน จึง
 *   • ส่งเฉพาะเรื่องเร่งด่วน (payload.urgent) — เรื่องทั่วไปไปทางแจ้งเตือนของแอปเหมือนเดิม
 *   • ถามโควตาจริงจาก LINE ก่อนส่ง เหลือไม่พอ = ไม่ส่ง (ไม่มีทางเสียเงินเพิ่มเพราะแอป) · แจ้งเตือนในแอปยังไปปกติ
 *   • เจ้าตัวผูกบัญชีเองด้วยรหัสครั้งเดียว 10 นาที — ส่งรหัสในแชตของ OA (ข้อความตอบกลับไม่กินโควตา)
 * 🔒 กุญแจอยู่ใน env ของเซิร์ฟเวอร์เท่านั้น (LINE_CHANNEL_ACCESS_TOKEN · LINE_CHANNEL_SECRET) — ไม่ตั้ง = ปิดทั้งช่องทาง
 */
const crypto = require("crypto");
const axios = require("axios");
const NotifyPref = require("../models/NotifyPref");

const API = "https://api.line.me/v2/bot";
const CODE_TTL_MS = 10 * 60 * 1000;
const CACHE_MS = 5 * 60 * 1000;
/** กันไว้ไม่ให้ชนเพดานพอดี (OA อาจถูกใช้ส่งข้อความทางอื่นพร้อมกัน) */
const RESERVE = 5;
/** ตัดอักษรที่อ่านสับสน (0/O · 1/I/L) */
const CODE_CHARS = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

const token = () => String(process.env.LINE_CHANNEL_ACCESS_TOKEN || "").trim();
const secret = () => String(process.env.LINE_CHANNEL_SECRET || "").trim();
const configured = () => Boolean(token() && secret());

const call = (method, path, data, headers = {}) => axios({
  method, url: `${API}${path}`, data, timeout: 10000,
  headers: { Authorization: `Bearer ${token()}`, ...headers },
}).then((r) => r.data);

// ── ข้อมูล OA + โควตา (จำไว้ 5 นาที) ─────────────────────────────────────────
let botCache = null;
async function botInfo() {
  if (!configured()) return null;
  if (!botCache) botCache = await call("get", "/info").then((d) => ({ basicId: d.basicId || "", name: d.displayName || "" }));
  return botCache;
}

let quotaCache = { at: 0, data: null };
/** @returns {{ limit: number|null, used: number }} limit null = แพ็กเกจไม่จำกัด */
async function quota({ fresh = false } = {}) {
  if (!fresh && quotaCache.data && Date.now() - quotaCache.at < CACHE_MS) return quotaCache.data;
  const [q, c] = await Promise.all([call("get", "/message/quota"), call("get", "/message/quota/consumption")]);
  quotaCache = { at: Date.now(), data: { limit: q.type === "limited" ? Number(q.value) || 0 : null, used: Number(c.totalUsage) || 0 } };
  return quotaCache.data;
}
/** จำนวนที่ยังส่งได้ในเดือนนี้ */
const roomOf = ({ limit, used }) => (limit === null ? Infinity : Math.max(0, limit - RESERVE - used));

/** สถานะช่องทาง สำหรับหน้าตั้งค่า — ล้มเหลวต้องไม่ทำให้หน้าพัง */
async function status() {
  if (!configured()) return { configured: false };
  try {
    const [bot, q] = await Promise.all([botInfo(), quota({ fresh: true })]);
    return { configured: true, ok: true, ...bot, ...q, room: Number.isFinite(roomOf(q)) ? roomOf(q) : null };
  } catch (err) {
    console.error("❌ LINE status:", err.response?.status || err.message);
    return { configured: true, ok: false };
  }
}

/**
 * ส่งข้อความถึงผู้ใช้ที่ผูก LINE ไว้และเปิดรับ
 * @param {object[]} prefs เอกสาร NotifyPref (กรองผู้รับมาแล้ว)
 * @returns {Promise<{ sent: number, skipped: string }>}
 */
async function sendToPrefs(prefs, text) {
  const targets = (prefs || []).filter((p) => p?.line?.id && p.line.on !== false);
  if (!configured() || !targets.length) return { sent: 0, skipped: configured() ? "no-target" : "off" };
  let sent = 0;
  try {
    const q = await quota();
    let room = roomOf(q);
    for (const p of targets) {
      if (room < 1) { console.warn("⚠️ LINE: โควตาเดือนนี้ใกล้หมด — ข้ามการส่ง"); return { sent, skipped: "quota" }; }
      try {
        // eslint-disable-next-line no-await-in-loop -- ทีละคน ต้องนับโควตาที่เหลือไปด้วย
        await call("post", "/message/push", { to: p.line.id, messages: [{ type: "text", text: String(text).slice(0, 4900) }] }, { "X-Line-Retry-Key": crypto.randomUUID() });
        sent += 1; room -= 1; q.used += 1;
      } catch (err) {
        console.error("❌ LINE push:", err.response?.status || err.message);
        if (err.response?.status === 429) { quotaCache.at = 0; return { sent, skipped: "quota" }; }
      }
    }
  } catch (err) {
    // ⚠️ ถามโควตาไม่ได้ = ไม่ส่ง (ไม่รู้ว่าเหลือเท่าไร อาจมีค่าใช้จ่าย) — แจ้งเตือนในแอปไปถึงแล้ว
    console.error("❌ LINE quota:", err.response?.status || err.message);
    return { sent, skipped: "error" };
  }
  return { sent, skipped: "" };
}

// ── ผูกบัญชี ────────────────────────────────────────────────────────────────
const newCode = () => Array.from({ length: 8 }, () => CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]).join("");

/** ออกรหัสให้ผู้ใช้ (ใช้ได้ครั้งเดียว 10 นาที) พร้อมลิงก์เปิดแชตที่พิมพ์รหัสไว้ให้แล้ว */
async function startLink(userId) {
  const bot = await botInfo();
  const code = newCode();
  const expiresAt = new Date(Date.now() + CODE_TTL_MS);
  await NotifyPref.updateOne({ userId: String(userId) }, { $set: { lineCode: { code, expiresAt } } }, { upsert: true });
  const id = encodeURIComponent(bot.basicId);
  return { code, expiresAt, name: bot.name, addUrl: `https://line.me/R/ti/p/${id}`, chatUrl: `https://line.me/R/oaMessage/${id}/?${encodeURIComponent(code)}` };
}

const unlink = (userId) => NotifyPref.updateOne({ userId: String(userId) }, { $set: { "line.id": "", "line.name": "", "line.linkedAt": null } });

/** 🔒 ตรวจว่าคำขอมาจาก LINE จริง — HMAC-SHA256 ของ body ดิบด้วย channel secret */
function validSignature(rawBody, signature) {
  if (!configured() || !Buffer.isBuffer(rawBody) || !signature) return false;
  const want = crypto.createHmac("sha256", secret()).update(rawBody).digest();
  const got = Buffer.from(String(signature), "base64");
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

// 🔒 กันเดารหัส: บัญชี LINE เดียวส่งรหัสผิดได้ 5 ครั้งใน 10 นาที
const misses = new Map();
const tooManyMisses = (id) => {
  const m = misses.get(id);
  return Boolean(m && m.until > Date.now() && m.n >= 5);
};
const addMiss = (id) => {
  const m = misses.get(id);
  if (!m || m.until < Date.now()) misses.set(id, { n: 1, until: Date.now() + CODE_TTL_MS });
  else m.n += 1;
  if (misses.size > 1000) for (const [k, v] of misses) if (v.until < Date.now()) misses.delete(k);
};

const reply = (replyToken, text) => (replyToken
  ? call("post", "/message/reply", { replyToken, messages: [{ type: "text", text }] }).catch((e) => console.error("❌ LINE reply:", e.response?.status || e.message))
  : Promise.resolve());

/** เหตุการณ์จาก LINE — ข้อความรหัส = ผูกบัญชี · เลิกติดตาม/บล็อก = ยกเลิกการผูก · อย่างอื่นไม่ตอบ */
async function handleEvent(ev) {
  const lineId = ev?.source?.type === "user" ? String(ev.source.userId || "") : "";
  if (!lineId) return null;
  if (ev.type === "unfollow") {
    await NotifyPref.updateMany({ "line.id": lineId }, { $set: { "line.id": "", "line.name": "", "line.linkedAt": null } });
    return "unlinked";
  }
  if (ev.type !== "message" || ev.message?.type !== "text") return null;
  const code = String(ev.message.text || "").trim().toUpperCase();
  if (!/^[2-9A-Z]{8}$/.test(code)) return null;
  if (tooManyMisses(lineId)) return "blocked";
  // ใช้รหัสได้ครั้งเดียว: ลบรหัสในคำสั่งเดียวกับที่ค้น
  const pref = await NotifyPref.findOneAndUpdate(
    { "lineCode.code": code, "lineCode.expiresAt": { $gt: new Date() } },
    { $set: { lineCode: { code: "", expiresAt: null } } },
    { new: true },
  ).lean();
  if (!pref) {
    addMiss(lineId);
    await reply(ev.replyToken, "รหัสไม่ถูกต้องหรือหมดอายุแล้ว\nเปิดแอป → ตั้งค่า → การแจ้งเตือนของฉัน แล้วขอรหัสใหม่");
    return "bad-code";
  }
  const name = await call("get", `/profile/${lineId}`).then((p) => String(p.displayName || "").slice(0, 80)).catch(() => "");
  // LINE หนึ่งบัญชีผูกได้ผู้ใช้เดียว — ย้ายมาบัญชีล่าสุด ไม่ส่งเรื่องของคนเก่าเข้าเครื่องคนใหม่
  await NotifyPref.updateMany({ "line.id": lineId, userId: { $ne: pref.userId } }, { $set: { "line.id": "", "line.name": "", "line.linkedAt": null } });
  await NotifyPref.updateOne({ userId: pref.userId }, { $set: { line: { id: lineId, name, linkedAt: new Date(), on: true } } });
  require("./realtime").publish({ topic: "notify-prefs", userIds: [pref.userId], action: "linked" });
  await reply(ev.replyToken, "เชื่อมต่อเรียบร้อย\nเรื่องเร่งด่วนจากระบบจะส่งมาที่แชตนี้ · ปิดได้ทุกเมื่อในหน้าตั้งค่าของแอป");
  return "linked";
}

module.exports = { configured, status, quota, sendToPrefs, startLink, unlink, validSignature, handleEvent };

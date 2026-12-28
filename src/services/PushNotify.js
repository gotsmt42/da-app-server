const crypto = require("crypto");
const webpush = require("web-push");
const PushSubscription = require("../models/PushSubscription");
const User = require("../models/User");
const Notification = require("../models/Notification");
const { publish } = require("./realtime");
const { sendNativeToUsers } = require("./NativePush");
const { rankFilter, departmentOf } = require("../config/roles");
const NotifyPref = require("../models/NotifyPref");
const { categoryOf, inQuietHours } = require("../config/notifyRules");
const { sendToPrefs } = require("./LineNotify");

webpush.setVapidDetails(
  process.env.VAPID_SUBJECT,
  process.env.VAPID_PUBLIC_KEY,
  process.env.VAPID_PRIVATE_KEY
);

/**
 * ตัวเลือกการส่งของ push service (Web Push มาตรฐาน: TTL · Topic · Urgency)
 *
 * 🐛 ปัญหาที่แก้ (ผู้ใช้: "เครื่องที่ปิดไว้ พอเปิดเครื่องแจ้งเตือนเด้งมาพรวดทีเดียว"): เดิมไม่ได้ตั้งอะไรเลย →
 *   push service (FCM/Apple/Mozilla) เก็บทุกข้อความไว้สูงสุด 4 สัปดาห์ แล้วปล่อยรวดเดียวตอนเครื่องกลับมาออนไลน์
 * ✅ แบบที่แอปมืออาชีพทำ:
 *   • TTL    — ข้อความหมดอายุถ้าส่งไม่ถึงในเวลาที่สมเหตุสมผล (เตือนประจำวัน 4 ชม. · เหตุการณ์ 12 ชม.) ของเก่าไม่โผล่ทีหลัง
 *   • Topic  — เรื่องเดียวกัน (tag เดียวกัน) ระหว่างเครื่องออฟไลน์ เก็บไว้แค่ "ข้อความล่าสุด" อันเดียว ไม่กองซ้ำ
 *   • Urgency — เตือนประจำวัน = low (ไม่ปลุกเครื่องที่ประหยัดแบต) · เหตุการณ์ที่ต้องลงมือ = high
 * ⚠️ topic ต้องเป็นอักขระ URL-safe base64 ไม่เกิน 32 ตัว — แปลง tag เป็น hash เสมอ (tag มีภาษาไทย/ขีด/ยาวได้)
 */
const REMINDER_TAGS = /reminder|overdue|unassigned|contract-|stalled|unacked/i;
function deliveryOptions(payload = {}) {
  const tag = String(payload.tag || "");
  const isReminder = payload.kind === "reminder" || REMINDER_TAGS.test(tag);
  // 🔁 (15 ต.ค. 2569 ผู้ใช้: "อยากให้แจ้งเตือนเด้งทับแถบหน้าจอมือถือ แบบ LINE") — urgency "high" ทุกเรื่อง
  //    low = FCM ส่งแบบ normal priority → เครื่องที่พักหน้าจอ (Doze) เก็บไว้ส่งรวดทีหลัง ไม่เด้งตอนนั้น
  //    เตือนประจำวันถูกจำกัดวันละครั้งที่ NotifyLog อยู่แล้ว ส่งด่วนก็ไม่รบกวนเพิ่ม
  const opts = {
    TTL: Number(payload.ttl) > 0 ? Number(payload.ttl) : (isReminder ? 4 : 12) * 60 * 60,
    urgency: payload.urgency || "high",
  };
  if (tag) opts.topic = crypto.createHash("sha256").update(tag).digest("base64url").slice(0, 32);
  return opts;
}

/**
 * เก็บข้อความลงกล่องแจ้งเตือนของแต่ละคน แล้วคืน { userId → { nid, unread } }
 * ⚠️ tag เดียวกันที่ยังไม่อ่าน = แทนที่ของเดิม (ดัน createdAt ขึ้นบนสุด) — ตรงกับพฤติกรรมแจ้งเตือนบนมือถือ
 * ⚠️ ล้มเหลวต้องไม่ทำให้ push ไม่ถูกส่ง — กล่องแจ้งเตือนเป็นของเสริม ตัวเด้งบนจอสำคัญกว่า
 */
async function saveToInbox(ids, payload) {
  const out = new Map();
  if (payload.inbox === false) return out;
  ids.forEach((id) => out.set(id, {}));
  const doc = {
    title: String(payload.title || "แจ้งเตือน").slice(0, 200),
    body: String(payload.body || "").slice(0, 600),
    url: String(payload.url || "/").slice(0, 300),
    tag: String(payload.tag || "").slice(0, 120),
    kind: String(payload.kind || "").slice(0, 40),
  };
  try {
    // 💬 แชท (bell: false) มีเลขยังไม่อ่านที่ไอคอนแชทแล้ว ไม่ลงกระดิ่งซ้ำ — ใช้แค่นับตัวเลขบนไอคอนแอป
    if (payload.bell !== false) await Promise.all(ids.map(async (userId) => {
      const n = doc.tag
        ? await Notification.findOneAndUpdate(
          { userId, tag: doc.tag, readAt: null },
          { $set: { ...doc, userId, createdAt: new Date() } },
          { upsert: true, new: true, timestamps: false, setDefaultsOnInsert: true },
        )
        : await Notification.create({ ...doc, userId });
      out.set(userId, { nid: String(n._id) });
    }));
    const [counts, chats] = await Promise.all([Notification.aggregate([
      { $match: { userId: { $in: ids }, readAt: null } },
      { $group: { _id: "$userId", n: { $sum: 1 } } },
    ]), require("./chatNotify").unreadTotals(ids)]);
    ids.forEach((id) => { out.get(id).unread = (counts.find((c) => c._id === id)?.n || 0) + (chats.get(id) || 0); });
    if (payload.bell !== false) publish({ topic: "inbox", userIds: ids, action: "new" });
  } catch (err) {
    console.error("❌ บันทึกกล่องแจ้งเตือนไม่สำเร็จ:", err.message);
  }
  return out;
}

// ✅ ส่ง push ให้ผู้ใช้ตาม userId ทุกอุปกรณ์/เบราว์เซอร์ที่เคย subscribe ไว้ + เก็บลงกล่องแจ้งเตือน
// ✅ แนบ nid (ไว้ทำเครื่องหมายอ่านแล้วตอนกด) + badge (จำนวนที่ยังไม่อ่าน → ตัวเลขบนไอคอนแอปแบบ LINE)
// ถ้า endpoint หมดอายุ/ถูกยกเลิก (404/410) ให้ลบ subscription นั้นทิ้งจาก DB ไปเลย
/**
 * ✅ (15 ต.ค. 2569 ผู้ใช้: "การแจ้งเตือนทั้งหมด ทำให้ชัดเจน ดูง่าย") — จัดรูปข้อความกลางที่เดียวก่อนส่งทุกเรื่อง
 *   • หัวเรื่องบรรทัดเดียว สั้น (มือถือตัดหัวเรื่องราว 40 ตัวอักษร)
 *   • ข้อความ: "— แตะเพื่อ…/— กรุณา…" (คำแนะนำว่าต้องทำอะไร) ขึ้นบรรทัดใหม่ แยกจากรายละเอียดงาน
 *   • ช่องว่าง/ขึ้นบรรทัดซ้ำซ้อนถูกยุบ
 */
function tidyPayload(payload = {}) {
  const title = String(payload.title || "").replace(/\s+/g, " ").trim();
  const body = String(payload.body || "")
    .replace(/\s+[—–-]\s+(?=(แตะ|กรุณา|ถึงวัน|นัดลูกค้า|ติดต่อ))/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
  return { ...payload, title, body };
}

/**
 * ใครให้เด้งบ้าง ตามที่แต่ละคนตั้งไว้ (ERP เฟส 6) — หมวดที่ปิด / ช่วงห้ามรบกวน = เก็บลงกระดิ่งอย่างเดียว
 * ⚠️ อ่านการตั้งค่าไม่ได้ = ส่งตามปกติ (ได้รับเกินดีกว่าเงียบหาย) · ข้อความทดสอบ (inbox: false) ไม่ผ่านตัวกรอง
 */
async function audienceOf(ids, payload) {
  if (payload.inbox === false) return { pushIds: ids, prefs: [] };
  try {
    const prefs = await NotifyPref.find({ userId: { $in: ids } }).lean();
    const category = categoryOf(payload);
    const silent = new Set(prefs.filter((p) => (category && (p.muted || []).includes(category)) || inQuietHours(p.quiet)).map((p) => p.userId));
    return { pushIds: ids.filter((id) => !silent.has(id)), prefs: prefs.filter((p) => !silent.has(p.userId)) };
  } catch (err) {
    console.error("❌ อ่านการตั้งค่าแจ้งเตือนไม่สำเร็จ:", err.message);
    return { pushIds: ids, prefs: [] };
  }
}

/** ข้อความของ LINE: ข้อความเต็มที่เตรียมไว้ (lineText) หรือหัวเรื่อง + รายละเอียด + ลิงก์เปิดในแอป */
function lineTextOf(payload) {
  const base = String(process.env.APP_PUBLIC_URL || "").trim().replace(/\/+$/, "");
  const link = base && String(payload.url || "").startsWith("/") ? `\n${base}${payload.url}` : "";
  return `${payload.lineText || [payload.title, payload.body].filter(Boolean).join("\n")}${link}`;
}

/** per(userId) = ส่วนที่ต่างกันรายคน (แชท: จำนวนยังไม่อ่าน · ปุ่มตอบกลับ) ทับ payload กลาง
 *  payload.urgent = เรื่องเร่งด่วน → ส่งทาง LINE ด้วย (เฉพาะคนที่ผูก LINE ไว้ · มีเพดานโควตาฟรี ดู LineNotify.js) */
async function sendPushToUsers(userIds, rawPayload, { per } = {}) {
  const ids = [...new Set((Array.isArray(userIds) ? userIds : [userIds]).filter(Boolean).map(String))];
  if (ids.length === 0) return;
  const payload = tidyPayload(rawPayload);

  const inbox = await saveToInbox(ids, payload);
  const { pushIds, prefs } = await audienceOf(ids, payload);
  const line = payload.urgent
    ? sendToPrefs(prefs, lineTextOf(payload)).catch((err) => console.error("❌ ส่ง LINE ไม่สำเร็จ:", err.message))
    : null;
  const subs = pushIds.length ? await PushSubscription.find({ userId: { $in: pushIds } }) : [];
  const options = deliveryOptions(payload);
  const { inbox: _skip, bell: _bell, urgent: _urgent, lineText: _lineText, ...rest } = payload;
  const bodyFor = (userId) => {
    const meta = inbox.get(userId) || {};
    return JSON.stringify({ ...rest, ...per?.(userId), ...(meta.nid ? { nid: meta.nid } : {}), ...(meta.unread !== undefined ? { badge: meta.unread } : {}) });
  };

  // ✅ แอปมือถือ (Android/iPhone) — ผ่าน Firebase · ข้อความ/ลิงก์/badge ชุดเดียวกับ Web Push · ไม่ตั้งค่า Firebase = ข้าม
  const native = sendNativeToUsers(pushIds, rest, {
    ttlSec: options.TTL,
    collapse: options.topic || "",
    metaFor: (userId) => inbox.get(userId),
    per,
  }).catch((err) => console.error("❌ แจ้งเตือนแอปมือถือไม่สำเร็จ:", err.message));

  await Promise.all(
    subs.map(async (sub) => {
      try {
        await webpush.sendNotification(
          { endpoint: sub.endpoint, keys: sub.keys },
          bodyFor(sub.userId),
          options
        );
      } catch (err) {
        if (err.statusCode === 404 || err.statusCode === 410) {
          await PushSubscription.deleteOne({ _id: sub._id });
        } else {
          console.error("❌ Push notification error:", err.statusCode, err.body);
        }
      }
    })
  );
  await native;
  await line;
}

// ✅ ส่ง push ให้ทุกคนที่มี Rank (ตำแหน่งในองค์กร) อยู่ในรายการที่ระบุ (เช่น แจ้งแอดมิน/ผู้จัดการตอนช่างขอปิดงาน)
async function sendPushToRoles(roles, payload, excludeUserIds = []) {
  const excluded = new Set((Array.isArray(excludeUserIds) ? excludeUserIds : [excludeUserIds]).filter(Boolean).map(String));
  const users = await User.find(rankFilter(roles)).select("_id").lean();
  await sendPushToUsers(users.filter((u) => !excluded.has(String(u._id))).map((u) => u._id.toString()), payload);
}

// ✅ ส่ง push ให้ทุกคนในระบบ (เช่น แจ้งตอนมีการเพิ่มงานใหม่) ยกเว้นคนที่ระบุ (เช่น คนที่เพิ่งเพิ่มงานเอง)
// ✅ (9 ต.ค. 2569 ผู้ใช้: "แจ้งเตือนของเซล ช่าง ให้แยกให้ถูกต้อง") opts.department — ส่งเฉพาะคนในแผนกนั้น
//    + คนที่ไม่สังกัดแผนก (แอดมิน/ผู้จัดการ) · เช่น งานช่างใหม่ไม่เด้งไปที่ฝ่ายขาย
async function sendPushToAllUsers(payload, excludeUserIds = [], opts = {}) {
  const excluded = new Set((Array.isArray(excludeUserIds) ? excludeUserIds : [excludeUserIds]).filter(Boolean).map(String));
  const users = await User.find({}).select("_id rank role").lean();
  const ids = users
    .filter((u) => {
      if (!opts.department) return true;
      const dept = departmentOf(u);
      return !dept || dept === opts.department;
    })
    .map((u) => u._id.toString())
    .filter((id) => !excluded.has(id));
  await sendPushToUsers(ids, payload);
}

module.exports = { sendPushToUsers, sendPushToRoles, sendPushToAllUsers, deliveryOptions, tidyPayload };

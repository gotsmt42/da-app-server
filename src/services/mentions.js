/**
 * mentions — @ชื่อ ในความคิดเห็น (ERP เฟส 5 · 14 ธ.ค. 2569)
 *   ตรวจรายชื่อที่ถูกกล่าวถึง (ต้องเป็นผู้ใช้จริง) แล้วแจ้งเตือน (กล่องแจ้งเตือน kind "mention" + push)
 *   ใช้ทั้งความคิดเห็นของรายการต่างๆ (routes/comments.js) และ "คุยกับช่าง" ในงาน (routes/calendarEvent/core.js)
 */
const mongoose = require("../db");
const User = require("../models/User");
const { sendPushToUsers } = require("./PushNotify");

const userName = (u) => [u?.fname, u?.lname].filter(Boolean).join(" ").trim() || u?.username || "";
const snippet = (s, n = 140) => { const t = String(s || "").replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

/** [userId | {userId}] → [{ userId, name, user }] เฉพาะผู้ใช้ที่มีอยู่จริง · สูงสุด 20 คน */
async function resolveMentions(list) {
  const want = [...new Set((Array.isArray(list) ? list : []).map((m) => String(m?.userId ?? m ?? "")).filter((x) => mongoose.isValidObjectId(x)))].slice(0, 20);
  if (!want.length) return [];
  const users = await User.find({ _id: { $in: want } }).select("-password").lean();
  return users.map((u) => ({ userId: String(u._id), name: userName(u), user: u }));
}

/** แจ้งคนที่ถูกกล่าวถึง (ยกเว้นคนเขียนเอง) */
function notifyMentions(mentions, { authorId, authorName, label, body, url }) {
  const ids = mentions.map((m) => m.userId).filter((id) => id && id !== String(authorId || ""));
  if (!ids.length) return Promise.resolve();
  return Promise.all(ids.map((id) => sendPushToUsers([id], {
    title: `💬 ${authorName || "มีคน"} กล่าวถึงคุณ`,
    body: `${label}: ${snippet(body)}`,
    url: url || "/",
    tag: `mention:${label}:${Date.now()}`.slice(0, 110),
    kind: "mention",
    renotify: true,
  }))).catch((err) => console.error("❌ แจ้งเตือน @กล่าวถึง ไม่สำเร็จ:", err.message));
}

module.exports = { resolveMentions, notifyMentions, userName, snippet };

/**
 * chatStore — อ่านห้องแชทจากฐานข้อมูลเฉพาะข้อความที่ต้องใช้ (1 ม.ค. 2570)
 *   ข้อความอยู่ในงาน (Events.comments) ห้องที่คุยกันมานานเคยโหลดทั้งหมดทุกครั้งที่เปิด/ส่ง/อ่าน
 *   → ตัดตั้งแต่ใน MongoDB: ส่งข้อความ = ไม่โหลดข้อความเก่าเลย · เปิดห้อง = ล่าสุด PAGE ข้อความ · เลื่อนขึ้น = ทีละ PAGE
 */
const mongoose = require("../db");
const CalendarEvent = require("../models/Events");
const { withUploaders } = require("./fileNames");

const PAGE = 50;
const MAX_KEEP = 1000; // มากสุดต่อครั้ง แม้เลื่อนย้อนไปไกลแล้วห้องโหลดใหม่
const MAX_UNREAD = 300; // ค้างอ่านมากกว่านี้ = เปิดมาเห็นเท่านี้ก่อน เลื่อนขึ้นโหลดต่อได้
const LIST = { $ifNull: ["$comments", []] };
const ms = (d) => new Date(d || 0).getTime() || 0;
const only = (cond) => ({ $filter: { input: LIST, as: "c", cond } });
const oid = (x) => (mongoose.isValidObjectId(x) ? new mongoose.Types.ObjectId(String(x)) : null);
const byTime = (a, b) => ms(a.c.timestamp) - ms(b.c.timestamp) || (String(a.c._id) < String(b.c._id) ? -1 : 1);

/** ตัวเลือกข้อความ: { tail } ท้ายสุดกี่ข้อความ · { from, cap } ตั้งแต่เวลานี้ ไม่เกิน cap · { mid, cid } เฉพาะข้อความนั้น · ไม่ระบุ = ไม่เอาข้อความ */
function pickOf({ tail, from, cap = MAX_KEEP, mid, cid }) {
  if (tail) return { $slice: [LIST, -tail] };
  if (from) return { $slice: [only({ $gte: ["$$c.timestamp", new Date(from)] }), -cap] };
  const want = [oid(mid) && { $eq: ["$$c._id", oid(mid)] }, cid && { $eq: ["$$c.cid", cid] }].filter(Boolean);
  return want.length ? only({ $or: want }) : [];
}

/** งานทุกวันของห้อง เก่า → ใหม่ · talkers = คนที่เคยคุย · said = จำนวนข้อความทั้งหมด */
async function sessionsOf(event, pick = {}) {
  const rows = await CalendarEvent.aggregate([
    { $match: event.jobGroupId ? { jobGroupId: String(event.jobGroupId), unscheduled: { $ne: true } } : { _id: event._id } },
    { $set: {
      comments: pickOf(pick), said: { $size: LIST },
      talkers: { $setUnion: [{ $map: { input: LIST, as: "c", in: { userId: "$$c.userId", userName: "$$c.userName" } } }, []] },
    } },
    { $sort: { start: 1 } },
  ]);
  return rows.map(withUploaders);
}

/** หัวห้อง (งานวันไหนก็ได้ในห้อง) · null = ไม่มีห้องนี้ */
async function headOf(id) {
  const e = mongoose.isValidObjectId(id) ? await CalendarEvent.findById(id).select("jobGroupId department unscheduled").lean() : null;
  return !e || e.department === "sales" || e.unscheduled ? null : e;
}

/**
 * ตัดให้ทุกวันของงานเริ่มจากเวลาเดียวกัน ไม่มีช่องโหว่ตรงกลาง → { sessions, more }
 * @param cap โหลดมาไม่เกินกี่ข้อความต่อวัน (ได้เท่านี้ = อาจไม่ครบ) · @param keep เอาอย่างน้อยกี่ข้อความล่าสุด · @param from เอาตั้งแต่เวลานี้ด้วย (ข้อความที่ยังไม่อ่าน)
 */
function windowOf(sessions, { cap, keep = PAGE, from = Infinity }) {
  const total = sessions.reduce((n, e) => n + (e.said || 0), 0);
  // วันที่โหลดมาไม่ครบ เชื่อได้ตั้งแต่ข้อความเก่าสุดที่ได้มาเท่านั้น
  const floor = Math.max(0, ...sessions.filter((e) => e.said > e.comments.length && e.comments.length >= cap).map((e) => Math.min(...e.comments.map((c) => ms(c.timestamp)))));
  const all = sessions.flatMap((e, i) => e.comments.map((c) => ({ c, i }))).filter((x) => ms(x.c.timestamp) >= floor).sort(byTime);
  const cut = all.filter((x, n) => n >= all.length - keep || ms(x.c.timestamp) >= from);
  const out = sessions.map(({ said: _said, talkers: _talkers, ...e }) => ({ ...e, comments: [] }));
  cut.forEach(({ c, i }) => out[i].comments.push(c));
  return { sessions: out, more: total > cut.length };
}

/** ข้อความที่เก่ากว่า before ("<เวลา>_<รหัสข้อความ>") ทีละ PAGE → { parts: [{ eventId, comments }], more } */
async function olderOf(event, before) {
  const [t, id] = String(before || "").split("_");
  const at = new Date(Number(t));
  const mid = oid(id);
  if (!mid || !Number(t) || Number.isNaN(at.getTime())) return null;
  const cond = { $or: [{ $lt: ["$$c.timestamp", at] }, { $and: [{ $eq: ["$$c.timestamp", at] }, { $lt: ["$$c._id", mid] }] }] };
  const rows = await CalendarEvent.aggregate([
    { $match: event.jobGroupId ? { jobGroupId: String(event.jobGroupId), unscheduled: { $ne: true } } : { _id: event._id } },
    { $project: { old: only(cond) } },
    { $project: { comments: { $slice: ["$old", -PAGE] }, said: { $size: "$old" } } },
  ]);
  const { sessions, more } = windowOf(rows, { cap: PAGE });
  return { parts: sessions.filter((e) => e.comments.length).map((e) => ({ eventId: String(e._id), comments: e.comments })), more };
}

/** ข้อความล่าสุดที่มีคำนี้ ของแต่ละงานใน filter → Map(รหัสงาน → ข้อความ) */
async function searchIn(filter, q) {
  const re = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
  const ids = await CalendarEvent.find({ $and: [filter, { comments: { $elemMatch: { message: { $regex: re, $options: "i" }, deletedAt: null } } }] }).select("_id").lean();
  if (!ids.length) return new Map();
  const rows = await CalendarEvent.aggregate([
    { $match: { _id: { $in: ids.map((x) => x._id) } } },
    { $project: { hit: { $slice: [only({ $and: [{ $not: ["$$c.deletedAt"] }, { $regexMatch: { input: { $ifNull: ["$$c.message", ""] }, regex: re, options: "i" } }] }), -1] } } },
  ]);
  return new Map(rows.filter((r) => r.hit.length).map((r) => [String(r._id), r.hit[0]]));
}

module.exports = { PAGE, MAX_KEEP, MAX_UNREAD, headOf, sessionsOf, windowOf, olderOf, searchIn };

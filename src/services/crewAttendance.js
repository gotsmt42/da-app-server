/**
 * crewAttendance.js — ทุกคนที่มีชื่อในทีมของงาน (หัวหน้าทีม + ลูกทีม) ต้องบันทึกเข้างานด้วยตัวเอง
 *
 * ✅ (11 พ.ย. 2569 ผู้ใช้: "บังคับช่างที่มีชื่ออยู่ในรายการงาน ต้องบันทึกลงงานของทุกคนเองด้วย ไม่ใช่แค่หัวหน้าทีม ทำให้สมบูรณ์")
 *    • ขอปิดงาน: ทุกคนในทีมต้องมีบันทึกเข้างานของตัวเองอย่างน้อย 1 ครั้ง (ทั้งงาน — ทุกช่วงวันของ jobGroupId)
 *      ใครไม่ได้ไปจริง ให้ผู้รับผิดชอบเอาชื่อออกจากทีมก่อน
 *    • คนแรกที่บันทึกเข้างานของวัน → แจ้งคนอื่นในทีมที่ยังไม่บันทึกให้กดของตัวเอง
 *    ⚠️ ไม่บังคับ: นัดฝ่ายขาย · งานไม่ต้องเข้าหน้างาน (noVisit) · งานเก่าก่อนเริ่มใช้การบันทึกรายคน (4 พ.ย. 2569)
 */
const Attendance = require("../models/Attendance");

const PER_PERSON_SINCE = new Date("2026-11-04T00:00:00+07:00");

/** รายชื่อทีม: หัวหน้าทีม (resPerson = userId · team = ชื่อ) + ลูกทีม (ไม่ซ้ำ) */
function crewOf(ev) {
  const out = [];
  const seen = new Set();
  const add = (userId, name) => {
    const n = String(name || "").trim();
    const k = userId ? `u:${userId}` : `n:${n}`;
    if (!n && !userId) return;
    if (seen.has(k) || (n && seen.has(`n:${n}`))) return;
    seen.add(k); if (n) seen.add(`n:${n}`);
    out.push({ userId: userId ? String(userId) : "", name: n });
  };
  if (ev.team || ev.resPerson) add(ev.resPerson, ev.team);
  (ev.teamMembers || []).forEach((m) => add(m?.userId, m?.name));
  return out;
}

// 🔁 (19 ธ.ค. 2569 "ชื่อซ้ำแล้วระบบงง") คนในทีมที่ผูกรหัส = ดูรหัส · เทียบชื่อเฉพาะคนไม่มีรหัส หรือชื่อต้นไม่ซ้ำกับใคร
//    (เดิม "Santisuk" ขึ้นต้นชื่อ "Santisuk sp" ด้วย = บันทึกเข้างานของอีกคนถูกนับเป็นของคนนี้)
const { isSharedName, _snap } = require("../utils/personMatch");
const matches = (person, row) => {
  if (person.userId && String(row.userId) === person.userId) return true;
  if (!person.name || !String(row.userName || "").startsWith(person.name)) return false;
  return !person.userId || !isSharedName(_snap.byId.get(person.userId)?.fname || person.name);
};

/** งานนี้ต้องให้ทุกคนบันทึกเข้างานเองหรือไม่ */
const enforced = (ev) => ev && ev.department !== "sales" && !ev.noVisit && !ev.unscheduled
  && !(ev.createdAt && new Date(ev.createdAt) < PER_PERSON_SINCE);

/**
 * คนในทีมที่ยังไม่มีบันทึกเข้างาน
 * @param {object} ev  งาน (ต้องมี team/resPerson/teamMembers/jobGroupId)
 * @param {object} [opts.range] { from: Date, to: Date } — จำกัดเฉพาะช่วงเวลา (เช่น วันนี้) · ไม่ส่ง = ทั้งงาน
 * @returns {Promise<{crew: Array, done: Array, missing: Array}>}
 */
async function crewStatus(ev, { range } = {}) {
  const crew = crewOf(ev);
  if (!crew.length) return { crew, done: [], missing: [] };
  // 🐛 (19 ธ.ค. 2569 ผู้ใช้: "บางทีช่างกดขอปิดงานไม่ได้") บันทึกเข้างานเก็บ jobGroupId ณ ตอนกดเข้างาน —
  //    งานที่ "เพิ่มวันเข้าทีหลัง" ได้เลขกลุ่มภายหลัง บันทึกเดิมจึงไม่มีเลขกลุ่ม ค้นด้วย jobGroupId อย่างเดียวหาไม่เจอ
  //    → ขอปิดงานไม่ได้ทั้งที่ทุกคนบันทึกแล้ว · ค้นด้วยเลขกลุ่ม "หรือ" eventId ของทุกวันในกลุ่ม
  let q;
  if (ev.jobGroupId) {
    const CalendarEvent = require("../models/Events");
    const ids = (await CalendarEvent.find({ jobGroupId: ev.jobGroupId }).select("_id").lean()).map((x) => x._id);
    if (ev._id && !ids.some((x) => String(x) === String(ev._id))) ids.push(ev._id);
    q = { $or: [{ jobGroupId: ev.jobGroupId }, { eventId: { $in: ids } }] };
  } else {
    q = { eventId: ev._id };
  }
  if (range) q["checkIn.at"] = { $gte: range.from, $lt: range.to };
  const rows = await Attendance.find(q).select("userId userName").lean();
  const done = crew.filter((p) => rows.some((r) => matches(p, r)));
  const missing = crew.filter((p) => !rows.some((r) => matches(p, r)));
  return { crew, done, missing };
}

module.exports = { crewOf, crewStatus, enforced, PER_PERSON_SINCE };

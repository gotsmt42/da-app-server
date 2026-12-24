/**
 * reportInbox — Service Report ที่ช่างส่งเข้ามา → หน้า "ตรวจใบงาน"
 *
 * ✅ (24 ธ.ค. 2569 ผู้ใช้: "เอาใบ Service Report ตามงานต่างๆที่ช่างอัพเข้ามา ให้มาแสดงหน้านี้ และสถานะต่างๆ ให้ลิงก์แสดงกัน
 *    และแก้ไขสถานะได้ เช่นงานนี้ยังต้องติดตามต่อ หรือไม่ต้อง เสร็จสิ้นแล้ว")
 *   ผลตรวจเก็บที่งาน (Events.reportReview) ทุกวันของงานเดียวกันค่าเดียวกัน
 *     follow = ต้องติดตามต่อ (เหตุผล · วันนัดติดตาม) · done = ไม่ต้องติดตามแล้ว · ไม่มีค่า = รอตรวจ
 *   สถานะที่หน้าจอแสดง คิดจากข้อมูลล่าสุดเสมอ (da-app shared/utils/reportInbox.js): มีใบใหม่หลังตรวจ = กลับมารอตรวจเอง
 * ⚠️ งานที่ปิดแล้วโดยไม่มีผลตรวจ = ถือว่าจบแล้ว (คนปิดตรวจเอกสารไปแล้ว) — งานเก่าไม่ไหลเข้ากองรอตรวจ
 */
const CLOSED = "ดำเนินการเสร็จสิ้น";
const DAY = 86400000;
const TH = 7 * 3600000;

/** ตรงกับ REPORT_REASONS ฝั่ง da-app (shared/utils/reportInbox.js) */
const REASONS = { quote: "ต้องเสนอราคา", customer: "รอลูกค้าตอบ", parts: "รออะไหล่", revisit: "ต้องเข้าซ้ำ", access: "รอลูกค้านัดวันเข้า", docs: "ให้ช่างส่งใบใหม่", other: "เรื่องอื่น" };

/** ตรวจข้อมูลที่หน้าจอส่งมา → { review } หรือ { error } */
function parseReview(body = {}) {
  const state = String(body.state || "");
  if (state === "new") return { review: null }; // ย้ายกลับไปรอตรวจ
  if (!["follow", "done"].includes(state)) return { error: "เลือกว่าต้องติดตามต่อ หรือไม่ต้องติดตามแล้ว" };
  const note = String(body.note || "").trim().slice(0, 1000);
  if (state === "done") return { review: { state, reason: "", note, nextAt: null } };
  const reason = String(body.reason || "");
  if (!REASONS[reason]) return { error: "เลือกเรื่องที่ต้องติดตาม" };
  if (reason === "other" && !note) return { error: "ระบุรายละเอียดเรื่องที่ต้องติดตาม" };
  const day = String(body.nextAt || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day))) return { error: "เลือกวันที่จะติดตาม" };
  return { review: { state, reason, note, nextAt: new Date(`${day}T12:00:00.000Z`) } };
}

const lastReportAt = (sessions) => Math.max(0, ...sessions.flatMap((s) => (s.reportFiles || []).map((f) => new Date(f.uploadedAt || 0).getTime() || 0)));

/** รวมแถวรายวันเป็นรายงาน: Map jobKey → sessions */
function groupJobs(events) {
  const m = new Map();
  events.forEach((e) => {
    const k = String(e.jobGroupId || e._id);
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(e);
  });
  return m;
}

/** ปิดไปนานแล้วและไม่มีเรื่องติดตาม = ไม่ต้องส่งไปหน้าจอ (ประวัติดูที่หน้าติดตามงาน) */
const KEEP_DONE_DAYS = 60;
function keepInInbox(sessions, now = Date.now()) {
  if (sessions.some((s) => s.reportReview?.state === "follow")) return true;
  if (sessions.some((s) => s.status !== CLOSED)) return true;
  const at = Math.max(lastReportAt(sessions), ...sessions.map((s) => new Date(s.reportReview?.at || 0).getTime() || 0));
  return now - at <= KEEP_DONE_DAYS * DAY;
}

/** ผลล่าสุดที่ช่างบอกตอนออกงาน ต่อหนึ่งงาน (ทุกคน ทุกวัน — เอาที่ออกงานล่าสุด) */
function latestCheckout(sessions, byEvent) {
  return sessions.flatMap((s) => byEvent.get(String(s._id)) || [])
    .sort((a, b) => new Date(b.checkOut.at) - new Date(a.checkOut.at))
    .map((v) => ({
      by: v.userName || "", at: v.checkOut.at, result: v.checkOut.result || "",
      summary: v.checkOut.summary || "", issues: v.checkOut.issues || "", solution: v.checkOut.solution || "", partsNeeded: v.checkOut.partsNeeded || "",
    }))[0] || null;
}

/** ข้อความสั้นจากสรุปที่ AI อ่านไว้แล้ว (ไม่เรียก AI ใหม่) */
function briefSummary(s) {
  if (!s?.data) return null;
  return {
    status: s.status || "draft", at: s.scannedAt || null,
    summary: s.data.summary || "", issueSummary: s.data.issueSummary || "",
    fileUrls: (s.files || []).map((f) => f.fileUrl),
    issues: (s.data.issues || []).slice(0, 40).map((x) => ({ location: x.location || "", problem: x.problem || "", part: x.part || "", qty: x.qty || "", status: x.status || "unknown" })),
  };
}

const thDay = (d) => Math.floor((new Date(d).getTime() + TH) / DAY);
/** ถึงกำหนดเตือนวันนี้ไหม — วันนัด แล้วทุก 3 วันจนกว่าจะจัดการ */
const dueToday = (nextAt, now = Date.now()) => {
  if (!nextAt) return false;
  const late = thDay(now) - thDay(nextAt);
  return late >= 0 && late % 3 === 0;
};

/** เตือนผู้รับผิดชอบ (ไม่มี = คนที่ตั้งเรื่องไว้) เมื่อถึงวันนัดติดตาม — scheduler.js รอบเช้า */
async function checkAndNotifyReportFollowUps() {
  try {
    const CalendarEvent = require("../models/Events");
    const NotifyLog = require("../models/NotifyLog");
    const { sendPushToUsers } = require("./PushNotify");
    const rows = await CalendarEvent.find({ "reportReview.state": "follow", "reportReview.nextAt": { $lte: new Date(Date.now() + DAY) }, cancelledAt: null })
      .select("_id jobGroupId title site company jobNo responsiblePersonId reportReview reportFiles.uploadedAt").lean();
    for (const [key, sessions] of groupJobs(rows)) {
      const e = sessions[0];
      const r = e.reportReview;
      // มีใบใหม่เข้ามาหลังตั้งเรื่อง = กลับไปอยู่กองรอตรวจแล้ว ไม่ต้องเตือนเรื่องเดิม
      if (!dueToday(r.nextAt) || lastReportAt(sessions) > new Date(r.at || 0).getTime()) continue;
      const uid = String(e.responsiblePersonId || r.byUserId || "");
      if (!uid || !(await NotifyLog.claimOncePerDay("report-follow", key, uid))) continue;
      const late = thDay(Date.now()) - thDay(r.nextAt);
      await sendPushToUsers(uid, {
        title: `📌 ถึงกำหนดติดตาม — ${REASONS[r.reason] || "งานที่ต้องติดตาม"}`,
        body: `${e.title || "งาน"} · ${e.site || e.company || "-"}${e.jobNo ? ` (${e.jobNo})` : ""}${late > 0 ? ` · เลยกำหนด ${late} วัน` : ""}${r.note ? `\n${r.note.slice(0, 120)}` : ""}`,
        url: "/service-reports",
        tag: `report-follow-${key}`,
      });
    }
  } catch (err) {
    console.error("❌ checkAndNotifyReportFollowUps:", err.message);
  }
}

module.exports = { REASONS, parseReview, groupJobs, keepInInbox, latestCheckout, briefSummary, lastReportAt, dueToday, checkAndNotifyReportFollowUps };

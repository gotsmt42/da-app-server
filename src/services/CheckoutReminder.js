/**
 * CheckoutReminder — เตือน "ยังไม่ออกงาน" ตอนเย็น
 *
 * ✅ (17 ธ.ค. 2569 ผู้ใช้: "หัวหน้างาน หรือแอดมินจะตรวจสอบยังไงให้ดูง่ายว่าช่างออกงาน จบงาน หรืองานยังค้าง …
 *    และมีการแจ้งเตือนในรูปแบบที่ชัดเจน แตกต่าง")
 *   • ช่าง: เข้างานวันนี้แล้วยังไม่กดออก → "🕔 ยังไม่ได้ออกงาน" ไปที่หน้าลงเวลา (กดออก + สรุปงานได้ทันที)
 *   • หัวหน้า (SUPERVISOR_ROLES): สรุปรวม 1 ข้อความ "ช่างยังไม่ออกงาน N คน" ไปที่หน้าเวลาเข้า–ออกของทีม (หน้าแรกมีการ์ด "หน้างานวันนี้" ด้วย)
 * ✅ (19 ธ.ค. 2569 ผู้ใช้: "เตือนช่างอัตโนมัติตอนเย็น ถ้าเข้างานแล้วยังไม่กดออก" — ทำเลย)
 *   • นับรวม "ลืมกดออกวันก่อน" (ย้อนหลังไม่เกิน 30 วัน = เท่าที่ลงย้อนหลังได้) — คนที่วันนี้ไม่มีงานแต่ยังค้างวันก่อนก็ได้เตือน
 *   • หัวหน้า: บอกจำนวนรายการค้างออกย้อนหลังของทีมด้วย
 * ⚠️ วันละครั้งต่อคน (NotifyLog.claimOncePerDay) — deploy/รีสตาร์ทกี่รอบก็ไม่ซ้ำ
 */
const moment = require("moment");
const Attendance = require("../models/Attendance");
const NotifyLog = require("../models/NotifyLog");
const { sendPushToUsers, sendPushToRoles } = require("./PushNotify");
const { SUPERVISOR_ROLES } = require("../config/roles");

const LOOKBACK_DAYS = 30;

async function checkAndNotifyMissingCheckout() {
  try {
    const now = moment().utcOffset(7 * 60);
    const today0 = now.clone().startOf("day").toDate();
    const since = now.clone().startOf("day").subtract(LOOKBACK_DAYS, "days").toDate();
    const rows = await Attendance.find({ status: "checked_in", "checkIn.at": { $gte: since, $lt: now.toDate() } })
      .select("_id userId userName jobLabel jobNo checkIn.at").lean();
    if (!rows.length) return;
    const byUser = new Map();
    rows.forEach((r) => {
      const k = String(r.userId);
      if (!byUser.has(k)) byUser.set(k, { today: [], older: [] });
      byUser.get(k)[new Date(r.checkIn.at) >= today0 ? "today" : "older"].push(r);
    });
    for (const [uid, { today, older }] of byUser) {
      if (!(await NotifyLog.claimOncePerDay("missing-checkout", "today", uid))) continue;
      const olderText = older.length ? `ลืมกดออกวันก่อนอีก ${older.length} วัน — ลงเวลาออกย้อนหลังให้ครบ` : "";
      const first = today[0];
      await sendPushToUsers(uid, first ? {
        title: "🕔 ยังไม่ได้ออกงาน · สรุปงานวันนี้",
        body: [`${today.length > 1 ? `${today.length} งาน · ` : ""}${first.jobLabel || first.jobNo || "งาน"} · เข้า ${moment(first.checkIn.at).utcOffset(7 * 60).format("HH:mm")} น.`,
          `กด "ออกงาน" บอกผล (จบ / ยังไม่จบ / รออะไหล่) ให้หัวหน้าเห็น`, olderText].filter(Boolean).join("\n"),
        url: "/time-clock",
        tag: "missing-checkout",
        kind: "checkout-missing",
      } : {
        title: `🕔 ลืมกดออกงาน ${older.length} วัน`,
        body: `${older[0].jobLabel || older[0].jobNo || "งาน"}${older.length > 1 ? ` และอีก ${older.length - 1} วัน` : ""}\nกดเพื่อลงเวลาออกย้อนหลังและสรุปงาน — งานเดียวกันหลายวันลงพร้อมกันได้`,
        url: "/time-clock",
        tag: "missing-checkout",
        kind: "checkout-missing",
      }).catch(() => {});
    }
    if (await NotifyLog.claimOncePerDay("missing-checkout", "summary", "supervisors")) {
      const todayRows = rows.filter((r) => new Date(r.checkIn.at) >= today0);
      const olderRows = rows.length - todayRows.length;
      const names = [...new Set(todayRows.map((r) => r.userName).filter(Boolean))];
      const people = new Set(todayRows.map((r) => String(r.userId))).size;
      await sendPushToRoles(SUPERVISOR_ROLES, {
        title: people ? `🕔 ช่างยังไม่ออกงาน ${people} คน` : `🕔 ค้างออกงานย้อนหลัง ${olderRows} รายการ`,
        body: [people ? `${names.slice(0, 5).join(", ")}${names.length > 5 ? ` และอีก ${names.length - 5} คน` : ""} · ${todayRows.length} งาน — ยังไม่รู้ผลว่างานจบหรือยัง` : "",
          olderRows ? `ลืมกดออกวันก่อน ${olderRows} รายการ` : ""].filter(Boolean).join("\n"),
        url: "/attendance",
        tag: "missing-checkout-summary",
        kind: "checkout-missing",
      }, [...byUser.keys()]).catch(() => {});
    }
  } catch (err) {
    console.error("❌ checkAndNotifyMissingCheckout:", err.message);
  }
}

module.exports = { checkAndNotifyMissingCheckout };

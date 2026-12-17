/**
 * CheckoutReminder — เตือน "ยังไม่ออกงาน" ตอนเย็น
 *
 * ✅ (17 ธ.ค. 2569 ผู้ใช้: "หัวหน้างาน หรือแอดมินจะตรวจสอบยังไงให้ดูง่ายว่าช่างออกงาน จบงาน หรืองานยังค้าง …
 *    และมีการแจ้งเตือนในรูปแบบที่ชัดเจน แตกต่าง")
 *   • ช่าง: เข้างานวันนี้แล้วยังไม่กดออก → "🕔 ยังไม่ได้ออกงาน" ไปที่หน้าลงเวลา (กดออก + สรุปงานได้ทันที)
 *   • หัวหน้า (SUPERVISOR_ROLES): สรุปรวม 1 ข้อความ "ช่างยังไม่ออกงาน N คน" ไปที่หน้าเวลาเข้า–ออกของทีม (หน้าแรกมีการ์ด "หน้างานวันนี้" ด้วย)
 * ⚠️ วันละครั้งต่อคน (NotifyLog.claimOncePerDay) — deploy/รีสตาร์ทกี่รอบก็ไม่ซ้ำ
 */
const moment = require("moment");
const Attendance = require("../models/Attendance");
const NotifyLog = require("../models/NotifyLog");
const { sendPushToUsers, sendPushToRoles } = require("./PushNotify");
const { SUPERVISOR_ROLES } = require("../config/roles");

async function checkAndNotifyMissingCheckout() {
  try {
    const now = moment().utcOffset(7 * 60);
    const today0 = now.clone().startOf("day").toDate();
    const rows = await Attendance.find({ status: "checked_in", "checkIn.at": { $gte: today0, $lt: now.toDate() } })
      .select("_id userId userName jobLabel jobNo checkIn.at").lean();
    if (!rows.length) return;
    const byUser = new Map();
    rows.forEach((r) => {
      const k = String(r.userId);
      if (!byUser.has(k)) byUser.set(k, []);
      byUser.get(k).push(r);
    });
    for (const [uid, list] of byUser) {
      if (!(await NotifyLog.claimOncePerDay("missing-checkout", "today", uid))) continue;
      const first = list[0];
      await sendPushToUsers(uid, {
        title: "🕔 ยังไม่ได้ออกงาน · สรุปงานวันนี้",
        body: `${list.length > 1 ? `${list.length} งาน · ` : ""}${first.jobLabel || first.jobNo || "งาน"} · เข้า ${moment(first.checkIn.at).utcOffset(7 * 60).format("HH:mm")} น.\nกด "ออกงาน" บอกผล (จบ / ยังไม่จบ / รออะไหล่) ให้หัวหน้าเห็น`,
        url: "/time-clock",
        tag: "missing-checkout",
        kind: "checkout-missing",
      }).catch(() => {});
    }
    if (await NotifyLog.claimOncePerDay("missing-checkout", "summary", "supervisors")) {
      const names = [...new Set(rows.map((r) => r.userName).filter(Boolean))];
      await sendPushToRoles(SUPERVISOR_ROLES, {
        title: `🕔 ช่างยังไม่ออกงาน ${byUser.size} คน`,
        body: `${names.slice(0, 5).join(", ")}${names.length > 5 ? ` และอีก ${names.length - 5} คน` : ""} · ${rows.length} งาน — ยังไม่รู้ผลว่างานจบหรือยัง`,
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

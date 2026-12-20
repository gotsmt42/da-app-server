/**
 * แจ้งเตือนประจำวันของระบบเบิก Advance / เคลม
 *
 * ⚠️ ทำตามแบบแผนเดียวกับ OverdueReminder.js / DispatchReminder.js ทุกประการ:
 *   • ต้องผ่าน NotifyLog.claimOncePerDay ก่อนส่งเสมอ (deploy/รีสตาร์ทวันละหลายรอบต้องไม่ยิงซ้ำ)
 *   • ตั้งเวลาผ่าน scheduleDaily ใน src/scheduler.js
 *   • ห้ามโยน error ออกไป — ตัวเตือนตัวหนึ่งพังต้องไม่ล้มตัวอื่นที่รันชุดเดียวกัน
 */
const moment = require("moment");
const Expense = require("../models/Expense");
const NotifyLog = require("../models/NotifyLog");
const { sendPushToUsers, sendPushToRoles } = require("./PushNotify");
const { SUPERVISOR_ROLES, effectiveCapabilities } = require("../config/roles");
const { getRules, loadPendingApprovals } = require("./followUp");
const { thaiDate } = require("../utils/thaiDate");

const baht = (n) => `${(Math.round((Number(n) || 0) * 100) / 100).toLocaleString("th-TH")} บาท`;

/**
 * ใบ Advance ที่จ่ายเงินไปแล้วแต่เลยกำหนดเคลียร์
 * ✅ ผู้เบิกได้รับแจ้ง "รายใบ" (เป็นหน้าที่ของคนนั้นโดยตรง) · หัวหน้าได้ "สรุปรวมใบเดียว" (ไม่ท่วมมือถือ)
 */
async function checkAndNotifyOverdueAdvances() {
  try {
    if (!NotifyLog.isWeeklyDay()) return;
    const rows = await Expense.find({
      kind: "advance",
      status: "paid",
      dueClearAt: { $lt: new Date() },
    }).select("docNo subject total requester dueClearAt").lean();
    if (rows.length === 0) return;

    for (const r of rows) {
      const uid = r.requester?.userId;
      if (!uid) continue;
      // (15 ต.ค. 2569 ผู้ใช้เลือก) Advance เลยกำหนดเคลียร์ = เตือนทุกวันจันทร์
      if (!(await NotifyLog.claimOncePerWeek("advance-overdue", String(r._id), uid))) continue;
      const days = Math.max(1, moment().diff(moment(r.dueClearAt), "days"));
      await sendPushToUsers([uid], {
        title: "⏰ ถึงเวลาเคลียร์ Advance แล้ว",
        body: `${r.docNo} · ${baht(r.total)} เลยกำหนด ${thaiDate(r.dueClearAt)} มา ${days} วัน — กรุณาส่งใบเคลม`,
        url: `/expenses/${r._id}`,
        tag: `expense-${r._id}`,
        renotify: true,
      });
    }

    if (!(await NotifyLog.claimOncePerWeek("advance-overdue", "broadcast", "admin+manager"))) return;
    const sum = rows.reduce((s, r) => s + (Number(r.total) || 0), 0);
    await sendPushToRoles(SUPERVISOR_ROLES, {
      title: "⏰ มี Advance เลยกำหนดเคลียร์",
      body: `${rows.length} ใบ รวม ${baht(sum)} ยังไม่ส่งใบเคลม`,
      url: "/expenses/advances?status=overdue",
      tag: "advance-overdue",
      renotify: true,
    });
  } catch (err) {
    console.error("❌ ตรวจ Advance เลยกำหนดเคลียร์ไม่สำเร็จ:", err);
  }
}

/**
 * ใบเบิกที่ค้างอยู่ในสายอนุมัติ 4 ขั้นนานเกินกำหนด — ✅ เตือน "เฉพาะคนที่ต้องทำขั้นนั้น" (ผู้ใช้กำหนด)
 *   รอตรวจสอบ        → แอดมินช่าง + ผู้จัดการแผนกช่าง   (นับจากเวลาส่งใบ)
 *   รออนุมัติ         → ผู้จัดการแผนกช่าง               (นับจากเวลาตรวจสอบ)
 *   รออนุมัติเบิกจ่าย  → ผู้จัดการแผนกช่าง + กรรมการผู้จัดการ (นับจากเวลาอนุมัติ)
 * ⚠️ ผู้รับอ่านจากตารางสิทธิ์ที่ใช้จริง (รวมที่ผู้ดูแลปรับเอง) — ตรงกับคนที่กดได้จริงเสมอ
 */
const STALE_STEPS = [
  { key: "expense-pending", status: "pending", since: "submittedAt", cap: "reviewExpense", head: "📝 ใบเบิกรอตรวจสอบค้างอยู่", step: "ขั้นที่ 2/3 ตรวจสอบ (รอส่งต่อให้ผู้จัดการอนุมัติ)" },
  { key: "expense-reviewed", status: "reviewed", since: "reviewedAt", cap: "approveExpense", head: "🔎 ใบเบิกรออนุมัติค้างอยู่", step: "ขั้นที่ 2/3 อนุมัติ (ตรวจสอบแล้ว)" },
  { key: "expense-approved", status: "approved", since: "approvedAt", cap: "disburseExpense", head: "✍️ ใบเบิกรออนุมัติเบิกจ่ายค้างอยู่", step: "ขั้นที่ 3/3 อนุมัติเบิกจ่าย" },
];

async function checkAndNotifyPendingExpenses() {
  const { remind } = (await getRules()).approvals; // ตั้งได้ที่หน้า "กฎการเตือนงานค้าง"
  const cutoff = moment().subtract(remind, "days").toDate();
  for (const s of STALE_STEPS) {
    try {
      // eslint-disable-next-line no-await-in-loop -- 3 ขั้นเท่านั้น และต้องไม่ให้ขั้นหนึ่งพังแล้วลากขั้นอื่นไปด้วย
      const rows = await Expense.find({ status: s.status, [s.since]: { $lt: cutoff } })
        .select("kind claimType total difference").lean();
      if (rows.length === 0) continue;
      // eslint-disable-next-line no-await-in-loop
      if (!(await NotifyLog.claimOncePerDay(s.key, "broadcast", s.cap))) continue;
      const adv = rows.filter((r) => r.kind === "advance");
      // ✅ แยกใบสำรองจ่ายออกจากใบเคลมในข้อความ — สองใบนี้คนละเรื่องกันสำหรับคนอนุมัติ (ใบหนึ่งเคลียร์เงิน
      // ที่จ่ายไปแล้ว อีกใบคือพนักงานควักเงินตัวเองรออยู่)
      const rmb = rows.filter((r) => r.kind === "claim" && r.claimType === "reimburse");
      // ✅ ใบค่าจ้างผู้รับเหมา — ยอดที่แสดงคือยอดจ่ายสุทธิ (difference) ไม่ใช่ค่าจ้างก่อนหัก
      const ctr = rows.filter((r) => r.kind === "claim" && r.claimType === "contractor");
      const clm = rows.filter((r) => r.kind === "claim" && !["reimburse", "contractor"].includes(r.claimType));
      const sum = (list, f = "total") => list.reduce((t, r) => t + (Number(r[f]) || 0), 0);
      const parts = [
        adv.length ? `Advance ${adv.length} ใบ (${baht(sum(adv))})` : "",
        clm.length ? `ใบเคลม ${clm.length} ใบ` : "",
        rmb.length ? `สำรองจ่าย ${rmb.length} ใบ (${baht(sum(rmb))})` : "",
        ctr.length ? `ค่าจ้างผู้รับเหมา ${ctr.length} ใบ (สุทธิ ${baht(sum(ctr, "difference"))})` : "",
      ].filter(Boolean).join(" · ");
      // eslint-disable-next-line no-await-in-loop
      await sendPushToRoles(effectiveCapabilities()[s.cap] || [], {
        title: s.head,
        body: `${parts}\n${s.step} · ค้างเกิน ${remind} วัน — กรุณาดำเนินการ`,
        url: "/expenses/approvals",
        tag: s.key,
        renotify: true,
      });
    } catch (err) {
      console.error(`❌ ตรวจใบเบิกค้าง (${s.status}) ไม่สำเร็จ:`, err);
    }
  }
}

/**
 * ✅ (21 ธ.ค. 2569 ERP เฟส 6) ใบขอซื้อ · ใบขอ OT · ใบลา · ใบเบิกของ ที่รออนุมัติค้างเกินกำหนด
 *    เดิมมีเฉพาะใบเบิก — ใบอื่นเด้งครั้งเดียวตอนส่ง ถ้าพลาดไปก็ค้างเงียบ · รวมเป็นข้อความเดียวต่อคนต่อวัน
 */
async function checkAndNotifyPendingDocs() {
  try {
    const { remind } = (await getRules()).approvals;
    const rows = await loadPendingApprovals(remind, ["purchase", "ot", "leave", "stock"]);
    const byUser = new Map();
    rows.forEach((r) => r.who.forEach((w) => {
      if (!byUser.has(w.id)) byUser.set(w.id, []);
      byUser.get(w.id).push(r);
    }));
    for (const [uid, list] of byUser) {
      if (!(await NotifyLog.claimOncePerDay("pending-docs", "mine", uid))) continue;
      const kinds = [...new Set(list.map((r) => r.label))];
      const lines = kinds.map((k) => {
        const of = list.filter((r) => r.label === k);
        return `• ${k} ${of.length} ใบ นานสุด ${Math.max(...of.map((r) => r.days))} วัน`;
      });
      await sendPushToUsers(uid, {
        title: `⏳ เอกสารรอคุณดำเนินการ ${list.length} ใบ`,
        body: lines.join("\n"),
        url: list.length === 1 ? list[0].url : kinds.length === 1 ? list[0].list : "/tasks",
        tag: "pending-docs", kind: "reminder", renotify: true,
      });
    }
  } catch (err) {
    console.error("❌ ตรวจเอกสารรออนุมัติค้างไม่สำเร็จ:", err);
  }
}

module.exports = { checkAndNotifyOverdueAdvances, checkAndNotifyPendingExpenses, checkAndNotifyPendingDocs };

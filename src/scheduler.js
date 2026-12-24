const {
  checkAndNotifyOverdueJobs,
  checkAndNotifyStaleQuotations,
  checkAndNotifyOverdueContracts,
  checkAndNotifyExpiringContracts,
  checkAndNotifyOverdueInvoices,
  checkAndNotifyInvoicesDueSoon,
  checkAndNotifyUnackedJobs,
  checkAndNotifyStalledIntake,
  checkAndNotifyUnconfirmedJobs,
  checkAndNotifyMissingCheckin,
} = require("./services/OverdueReminder");
const { checkAndNotifyUnassignedDispatch } = require("./services/DispatchReminder");
const { checkAndNotifyOverdueAdvances, checkAndNotifyPendingExpenses, checkAndNotifyPendingDocs } = require("./services/ExpenseReminder");
const { whenOn, sendFollowUpDigest } = require("./services/followUp");
const { scheduleDaily } = require("./services/DailySchedule");
const { checkAndNotifyReportFollowUps } = require("./services/reportInbox");
const { checkAndNotifyMissingCheckout } = require("./services/CheckoutReminder");

// ── แจ้งเตือนประจำวัน ────────────────────────────────────────────────────────
// ✅ ยิงตาม "เวลาตามนาฬิกาไทย" เดิมทุกวัน ไม่ว่าจะ deploy/รีสตาร์ทกี่ครั้ง (ดู DailySchedule.js)
//
// 🔁 เปลี่ยนจาก "ทุกเรื่อง 12:00 พร้อมกัน" เป็น 3 รอบ เช้า · บ่าย · เย็น (ผู้ใช้ขอ — เดิมเที่ยงตรงเด้งรวด
// 8 เรื่องติดกัน อ่านไม่ทัน และเรื่องสำคัญจมอยู่ในกองแจ้งเตือน)
//   • จัดกลุ่มตาม "ใครต้องทำอะไรช่วงไหนของวัน":
//       เช้า  — งานภาคสนาม ต้องรู้ก่อนออกหน้างาน/จัดคิวของวันนี้
//       บ่าย — เอกสารการเงินที่ต้องตรวจ/อนุมัติ ยังมีเวลาทำให้เสร็จในวันทำการ
//       เย็น — ฝ่ายขาย/บัญชี สรุปเรื่องที่ต้องตามต่อพรุ่งนี้
//   • ในรอบเดียวกัน แต่ละหมวดห่างกัน 30 นาที (15 ต.ค. 2569 ผู้ใช้: "ไม่ให้เวลาเท่ากัน ให้ห่างกันทีละ 30 นาที")
//
// ⚠️ ไม่แจ้งซ้ำแม้ deploy หลายรอบ/ตามเก็บตอนบูต — ชั้นส่งกันซ้ำด้วย NotifyLog.claimOncePerDay
// (1 เรื่อง : 1 ผู้รับ : 1 วัน) อยู่แล้ว
const STAGGER_MIN = 30;

// ✅ (21 ธ.ค. 2569 ERP เฟส 6) ทุกเรื่องเปิด/ปิดได้ที่หน้า "กฎการเตือนงานค้าง" — whenOn(คีย์ของกฎ, ตัวเตือน)
const NOTIFY_SLOTS = [
  {
    // สรุปเรื่องค้างที่ต้องตาม — หัวหน้าได้วันละ 1 ข้อความก่อนเริ่มงาน (และทาง LINE ถ้าผูกไว้)
    slot: "ก่อนเริ่มงาน", hour: 8, minute: 0,
    tasks: [{ name: "สรุปเรื่องค้างให้หัวหน้า", task: sendFollowUpDigest }],
  },
  {
    slot: "เช้า", hour: 8, minute: 30,
    tasks: [
      { name: "คำขอแจ้งงานค้าง", task: whenOn("dispatch", checkAndNotifyUnassignedDispatch) },
      { name: "งานค้าง", task: whenOn("overdueJobs", checkAndNotifyOverdueJobs) },
      { name: "สัญญาเลยกำหนดรอบ", task: whenOn("contractRound", checkAndNotifyOverdueContracts) },
      { name: "งานวันนี้/พรุ่งนี้ยังไม่รับทราบ", task: whenOn("ack", checkAndNotifyUnackedJobs) },
      // ✅ (20 ต.ค. 2569 ผู้ใช้: "เตือนช่างกันลืม") รับทราบแล้วแต่ยังไม่ยืนยันนัด (งานภายใน 3 วัน)
      { name: "งานใกล้ถึงยังไม่ยืนยันนัด", task: whenOn("confirm", checkAndNotifyUnconfirmedJobs) },
      { name: "งานใหม่ค้างเกิน 2 วัน", task: whenOn("intake", checkAndNotifyStalledIntake) },
      { name: "ถึงกำหนดติดตามงาน (Service Report)", task: whenOn("report", checkAndNotifyReportFollowUps) },
      // (15 ต.ค. 2569) สรุปสัปดาห์ละครั้ง — ย้ายมาช่วงเช้า ให้เห็นตอนเริ่มงานวันจันทร์
      { name: "สัญญาใกล้หมดอายุ (ทุกจันทร์)", task: whenOn("contractExpiry", checkAndNotifyExpiringContracts) },
    ],
  },
  {
    // ✅ (20 ต.ค. 2569 ผู้ใช้: "ไม่กดบันทึกงานเมื่อถึงเวลา เตือนให้ชัดเจน กันลืม") — สายๆ ควรถึงหน้างานแล้ว
    slot: "สาย", hour: 10, minute: 30,
    tasks: [
      { name: "ถึงวันเข้างานยังไม่บันทึกเข้างาน", task: whenOn("checkin", checkAndNotifyMissingCheckin) },
    ],
  },
  {
    slot: "บ่าย", hour: 13, minute: 30,
    tasks: [
      { name: "ใบเบิกรออนุมัติค้าง", task: whenOn("approvals", checkAndNotifyPendingExpenses) },
      { name: "ใบขอซื้อ · OT · ใบลา · เบิกของ รออนุมัติค้าง", task: whenOn("approvals", checkAndNotifyPendingDocs) },
      { name: "Advance เลยกำหนดเคลียร์ (ทุกจันทร์)", task: whenOn("advance", checkAndNotifyOverdueAdvances) },
    ],
  },
  {
    slot: "เย็น", hour: 16, minute: 0,
    tasks: [
      { name: "ใบเสนอราคาค้าง (ทุกจันทร์)", task: whenOn("quotation", checkAndNotifyStaleQuotations) },
      { name: "ใบวางบิลเลยกำหนด (ทุกจันทร์)", task: whenOn("invoice", checkAndNotifyOverdueInvoices) },
      // ✅ (10 ธ.ค. 2569 เฟส 3) เตือนก่อนครบกำหนดชำระ 3 วัน (ทุกวัน) — ผู้รับผิดชอบงาน + สรุปให้หัวหน้า
      { name: "ใบวางบิลใกล้ครบกำหนด", task: whenOn("invoice", checkAndNotifyInvoicesDueSoon) },
    ],
  },
  {
    // ✅ (17 ธ.ค. 2569 ผู้ใช้: "หัวหน้าจะตรวจสอบยังไงว่าช่างออกงาน จบงาน หรืองานยังค้าง … แจ้งเตือนชัดเจน")
    //    เลิกงานแล้วแต่ยังไม่กดออก → เตือนช่าง + สรุปให้หัวหน้า
    slot: "ค่ำ", hour: 18, minute: 30,
    tasks: [
      { name: "เข้างานแล้วยังไม่ออกงาน", task: whenOn("checkout", checkAndNotifyMissingCheckout) },
    ],
  },
];

/** ตารางเวลาแบบแบน: [{ name, task, hour, minute }] — แยกออกมาให้ทดสอบ/ตรวจได้โดยไม่ต้องตั้ง timer จริง */
function dailyPlan() {
  return NOTIFY_SLOTS.flatMap(({ slot, hour, minute, tasks }) => tasks.map(({ name, task }, i) => {
    const total = hour * 60 + minute + i * STAGGER_MIN;
    return { slot, name, task, hour: Math.floor(total / 60), minute: total % 60 };
  }));
}

function startSchedulers() {
  // ✅ ตอนบูต: เริ่มนับติดตามใบเสนอราคาที่เข้าเงื่อนไขแล้ว (ข้อมูลเดิมก่อนตัดขั้นตอน "ส่งลูกค้า") — ดู services/quotationAutoStart.js
  setTimeout(() => require("./services/quotationAutoStart").syncQuotationStartSafe()
    .then((n) => n && console.log(`📄 เริ่มนับติดตามใบเสนอราคาอัตโนมัติ ${n} งาน`)), 20 * 1000);
  // ✅ (10 ธ.ค. 2569 เฟส 2) ผูกงานทั้งหมดกับทะเบียนลูกค้า — ตอนบูต (หลัง 40 วินาที) และทุกคืนตี 2 (เงียบ ไม่แจ้งเตือนใคร)
  setTimeout(() => require("./services/customerRegistry").syncAllEventsSafe()
    .then((r) => r && (r.linked || r.renamed || r.unlinked) && console.log(`🏢 ซิงก์ทะเบียนลูกค้า: ผูก ${r.linked} · ปรับชื่อ ${r.renamed} · ปลด ${r.unlinked} งาน`)), 40 * 1000);
  scheduleDaily({ hour: 2, minute: 0, name: "ซิงก์ทะเบียนลูกค้า", task: () => require("./services/customerRegistry").syncAllEventsSafe(), catchUpOnBoot: false });
  dailyPlan().forEach(({ slot, name, task, hour, minute }, i) => scheduleDaily({
    hour, minute, name: `${slot} · ${name}`, task,
    // ⚠️ ตามเก็บตอนบูตก็เว้นระยะเหมือนกัน (ทีละ 2 นาที) — ไม่งั้นเซิร์ฟเวอร์ที่ดับคร่อมเวลา พอขึ้นมาจะยิงทุกเรื่องพร้อมกัน
    bootDelayMs: 60 * 1000 + i * 2 * 60 * 1000,
  }));
}

module.exports = { startSchedulers, dailyPlan, NOTIFY_SLOTS };

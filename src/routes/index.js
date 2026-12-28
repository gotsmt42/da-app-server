const express = require("express");

const checkInternetConnection = require("../middleware/checkInternetConnection");

const authRouter = require("./auth");
const customerRouter = require("./customer");
const fileRouter = require("./file");
const holidayRouter = require("./fetchHolidays");
const calendarEventRouter = require("./calendarEvent");
const pushRouter = require("./push");
const jobTypeRouter = require("./jobType");
const systemTypeRouter = require("./systemType");
// ✅ เลขที่เอกสารแบบเดินหน้าอย่างเดียว (ใบส่งมอบงาน ฯลฯ) — ดูเหตุผลที่ต้องออกเลขฝั่ง server
// ไม่ใช่ฝั่งเบราว์เซอร์ ที่ src/models/DocCounter.js
const docNumberRouter = require("./docNumber");
const issuedDocumentRouter = require("./issuedDocument");
// ✅ (10 ธ.ค. 2569 เฟส 3) ใบแจ้งหนี้/ใบกำกับภาษี/ใบเสร็จ ที่ออกจากระบบ + รายงานลูกหนี้
const financeDocsRouter = require("./financeDocs");
// ✅ (10 ธ.ค. 2569) เมนูเอกสารขาย — ใบเสนอราคา · ใบแจ้งหนี้ · ใบกำกับภาษี · ใบเสร็จ · ขายเงินสด · ใบลดหนี้ · ใบเพิ่มหนี้
const salesDocsRouter = require("./salesDocs");
// ✅ (10 ธ.ค. 2569) ทะเบียนสินค้า / บริการ ของเอกสารขาย
const salesItemsRouter = require("./salesItems");
const moneyLogRouter = require("./moneyLog"); // 💰 (20 ธ.ค. 2569 ERP เฟส 7) ประวัติแก้ไขรายการเงิน
const taxRouter = require("./tax"); // 🧾 (14 ธ.ค. 2569) 50 ทวิ · ภ.ง.ด.3/53 · ภาษีซื้อ
const tasksRouter = require("./tasks"); // ⏰ (15 ธ.ค. 2569) ศูนย์งาน — เตือนคนที่ใบของฉันค้างอยู่
const commentsRouter = require("./comments"); // 💬 (14 ธ.ค. 2569 ERP เฟส 5) ความคิดเห็น · @กล่าวถึง · ไทม์ไลน์
const sellerCompaniesRouter = require("./sellerCompanies");
// ✅ ฝ่ายขาย (ท่อขาย + ปฏิทินนัดหมาย) — คอลเลกชันของตัวเอง ไม่แตะ CalendarEvent เลย
// ✅ ใบมอบหมายงานข้ามแผนก — แทน workOrder เดิมที่ไม่เคยถูกใช้จริง (0 document) และโครงไม่ตรงโจทย์
// (บังคับ eventId · ผู้รับคนเดียว · ไม่มีแผนก · ความคืบหน้าเป็นก้อนเดียวแยกรายคนไม่ได้)
const dispatchRouter = require("./dispatch");
// ✅ เบิกเงินล่วงหน้า (Advance) / เคลียร์ค่าใช้จ่าย (Claim) ของพนักงาน — คอลเลกชันของตัวเอง (models/Expense.js)
const expensesRouter = require("./expenses");
const otRouter = require("./ot");
const purchaseRouter = require("./purchase");
const stockRouter = require("./stock");
// ✅ ลายเซ็นอิเล็กทรอนิกส์ของพนักงาน (ตั้งค่าเอง แล้วระบบผนึกลงเอกสาร PDF ที่คนนั้นออก/อนุมัติ)
const signaturesRouter = require("./signatures");
// ✅ อัปเดตหน้าจอแบบเรียลไทม์ — ช่องสัญญาณ + ตัวประกาศหลังข้อมูลเปลี่ยน (services/realtime.js)
const realtimeRouter = require("./realtime");
const leaveRouter = require("./leave");
// ✅ ตั้งค่าองค์กร (โลโก้/ข้อมูลบริษัท/ค่าตั้งต้นเอกสาร) — ผู้ใช้ขอให้แก้เองได้จากหน้าตั้งค่า
const settingsRouter = require("./settings");
const searchRouter = require("./search");
// ✅ เว็บไซต์บริษัท (da-web): เนื้อหาที่แก้จากหลังบ้าน + คำขอจากฟอร์มบนเว็บ
const webRouter = require("./web");
// ✅ ส่งเอกสาร PDF ทางอีเมล (ผู้ใช้สั่ง 3 ต.ค. 2569)
const mailRouter = require("./mail");
// ✅ เช็คอิน/เช็คเอาต์เข้างานของช่าง (10 ต.ค. 2569) — เวลาจาก server · GPS · รูปก่อน/หลัง · ขอแก้เวลาผ่านแอดมิน
const attendanceRouter = require("./attendance");
const { publishMutations } = require("../services/realtime");

/**
 * รวมการ mount router ของ API ทั้งหมดไว้ที่เดียว — เดิมกระจายอยู่ใน index.js ปนกับการตั้งค่า
 * middleware และการเสิร์ฟไฟล์นิ่ง ทำให้ดูไม่ออกว่าระบบมี endpoint อะไรบ้าง
 *
 * ⚠️ ลำดับการ mount มีผลจริงใน Express — router ที่ path เจาะจงกว่าต้องมาก่อนเสมอ
 * ตอนนี้แต่ละตัวมี prefix ไม่ทับกันจึงสลับลำดับได้ แต่ถ้าจะเพิ่มตัวใหม่ให้ระวังจุดนี้
 */
const router = express.Router();

// ⚠️ ต้องอยู่ก่อน router ย่อยทุกตัว — ดักทุกคำสั่งที่เปลี่ยนข้อมูลแล้วประกาศให้หน้าจอที่เปิดอยู่ดึงใหม่
router.use(publishMutations);
router.use("/realtime", realtimeRouter);

router.use("/settings", settingsRouter);
// ค้นหารวมข้ามงาน/ลูกค้า — ตัวกรองสิทธิ์อยู่ในไฟล์นั้น ใช้ชุดเดียวกับหน้ารายการ
router.use("/search", searchRouter);
// ⚠️ มีเส้นสาธารณะ (GET /web/content, POST /web/leads) — ด่านสิทธิ์อยู่ในไฟล์นั้นทีละเส้น
router.use("/web", webRouter);
router.use("/auth", authRouter);
router.use("/signatures", signaturesRouter);
router.use("/customer", customerRouter);
router.use("/files", fileRouter);
router.use("/events", calendarEventRouter);
router.use("/push", pushRouter);
// ✅ (21 ธ.ค. 2569 ERP เฟส 6) ช่องทาง LINE — มีเส้นสาธารณะ POST /line/webhook (ตรวจลายเซ็นในไฟล์นั้น)
router.use("/line", require("./line"));
router.use("/jobtype", jobTypeRouter);
router.use("/systemtype", systemTypeRouter);
router.use("/doc-number", docNumberRouter);
router.use("/issued-documents", issuedDocumentRouter);
router.use("/finance-docs", financeDocsRouter);
router.use("/sales-docs", salesDocsRouter);
router.use("/sales-items", salesItemsRouter);
router.use("/tax", taxRouter);
router.use("/money-log", moneyLogRouter);
router.use("/comments", commentsRouter);
router.use("/chat", require("./chat")); // 💬 (28 ธ.ค. 2569) แชทของงาน — 1 งาน = 1 ห้อง
router.use("/tasks", tasksRouter);
router.use("/seller-companies", sellerCompaniesRouter);
router.use("/dispatch", dispatchRouter);
router.use("/expenses", expensesRouter);
// ✅ ใบขออนุมัติ OT (ผู้ใช้สั่ง 28 ก.ย. 2569) — สิทธิ์ชุดเดียวกับระบบเบิก ดู routes/ot.js
router.use("/ot", otRouter);
// ✅ ระบบลางาน (เฟส 4 · 10 ธ.ค. 2569) — ใบลา · วันลาคงเหลือ · ปฏิทินการลา · คนแทนในงาน ดู routes/leave.js
router.use("/leave", leaveRouter);
// ✅ ใบขอซื้อสินค้า PR (ผู้ใช้สั่ง 2 ต.ค. 2569) — ดู routes/purchase.js
router.use("/purchase", purchaseRouter);
// ✅ สต๊อก · ทรัพย์สินแผนก (ผู้ใช้สั่ง 27 ต.ค. 2569) — ดู routes/stock.js
router.use("/stock", stockRouter);
router.use("/mail", mailRouter);
router.use("/attendance", attendanceRouter);
// ✅ เช็คอินเทอร์เน็ตเฉพาะเส้นทางนี้เส้นเดียว (ตัวเดียวที่ต้องยิงออกไปข้างนอก) ไม่ใช่ทั้งแอป
router.use("/holidays", checkInternetConnection, holidayRouter);

module.exports = router;

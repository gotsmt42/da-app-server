/**
 * ตรวจตาราง route ของ Express — รันได้โดยไม่ต้องมีฐานข้อมูลจริง จึงใช้ใน CI ได้
 *
 *   npm run check:routes
 *
 * ตรวจ 2 อย่าง:
 *   1. จำนวน route ครบตามที่คาดไว้ไหม (จับกรณี router หลุดไม่ได้ mount)
 *   2. มี route ไหน "ถูกกลืน" จนเรียกไม่ถึงหรือเปล่า
 *
 * 🐛 ทำไมต้องมี: Express จับคู่ route ตามลำดับที่ประกาศ ตัวแรกที่ match ชนะ ถ้าตัวที่ประกาศก่อน
 * มีรูปแบบครอบคลุม path ของตัวที่ประกาศทีหลัง ตัวหลังจะ "ไม่มีวันถูกเรียก และไม่มี error ให้เห็น"
 * เช่น ถ้า GET /:id ขึ้นก่อน GET /event-op ระบบจะไปหางาน id ชื่อ "event-op" แทน แล้วตอบ 404 เฉยๆ
 * เป็นบั๊กที่ทั้ง `node --check` และ ESLint จับไม่ได้เลย จึงต้องมีตัวตรวจของมันเอง
 */
require("dotenv").config();

// ✅ web-push ต้องการ VAPID ตั้งแต่ตอนโหลดโมดูล — ใน CI ไม่มีค่าจริง ให้สร้างคีย์ทิ้งขึ้นมาใช้ชั่วคราว
// (ไม่ได้ส่งแจ้งเตือนอะไรจริง แค่ให้โมดูลโหลดผ่าน)
if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) {
  const keys = require("web-push").generateVAPIDKeys();
  process.env.VAPID_PUBLIC_KEY = keys.publicKey;
  process.env.VAPID_PRIVATE_KEY = keys.privateKey;
}
if (!process.env.VAPID_SUBJECT) process.env.VAPID_SUBJECT = "mailto:ci@example.com";
// mongoose ต่อ DB แบบ async จึงไม่บล็อกการ require — ใส่ค่าหลอกไว้กันโค้ดที่อ่าน env ตอนโหลด
if (!process.env.APP_DATABASE) process.env.APP_DATABASE = "mongodb://127.0.0.1:27017/ci-placeholder";

const app = require("../src/app");

const EXPECTED_TOTAL = 380;   // +16 = /api/chat แชทของงาน (28 ธ.ค. 2569) · เดิม 364   // +1 = PUT /api/events/:id/job-file/:fileId (แก้ชื่อ/ย้ายไฟล์เอกสารของงาน 27 ธ.ค. 2569) · +1 = PUT /api/events/backlog/resolve (เคลียร์งานค้างทีละหลายงาน 27 ธ.ค. 2569) · +3 = /api/signatures/me/items (เพิ่ม · เลือก/ตั้งชื่อ · ลบ — ลายเซ็นหลายแบบ 25 ธ.ค. 2569) · +2 = /api/sales-docs/:id/note-files (ไฟล์แนบบันทึกภายใน 25 ธ.ค. 2569) · +2 = GET /api/events/report-inbox · PUT /api/events/:id/report-review (Service Report ในหน้างานเข้า 24 ธ.ค. 2569) · +2 = GET /api/issued-documents/contract-flags · by-contract (ทะเบียนเอกสารสัญญา/Scope of Work 22 ธ.ค. 2569) · +8 = /api/line (webhook · link ×2 · test) · GET/PUT /api/push/prefs · GET/PUT /api/settings/follow-up (ERP เฟส 6 21 ธ.ค. 2569) · +1 = GET /api/money-log (ประวัติแก้ไขรายการเงิน ERP เฟส 7 20 ธ.ค. 2569) · +1 = POST /api/issued-documents/event-flags (ไอคอนออกใบแจ้งเข้างานแล้วบนปฏิทิน 17 ธ.ค. 2569) · +2 = POST/PUT /api/attendance/:id/check-out (ออกงาน + สรุปผล · แก้สรุป 17 ธ.ค. 2569) · +2 = GET /api/sales-items/stock-options · GET /api/purchase/stock-options (ผูกสินค้ากับคลัง · รับของเข้าคลัง 15 ธ.ค. 2569) · +2 = GET/POST /api/sales-docs/import-scan (อ่านรายการจากไฟล์ใบเสนอราคาด้วย AI 15 ธ.ค. 2569) · +1 = POST /api/tasks/nudge (ศูนย์งาน: เตือนคนที่ใบของฉันค้างอยู่ 15 ธ.ค. 2569) · +5 = /api/comments (list · create · update · delete · timeline — ความคิดเห็น/@กล่าวถึง/ไทม์ไลน์ ERP เฟส 5 14 ธ.ค. 2569) · +16 = /api/tax (50 ทวิ 9 · ภาษีซื้อ 7 — ภาษีฝั่งจ่าย 14 ธ.ค. 2569) · +1 = GET /api/sales-docs/reminders (ศูนย์งาน: บิลเลย/ใกล้กำหนด · รอเก็บเงิน · ยังไม่ได้ 50 ทวิ 14 ธ.ค. 2569) · +6 = /api/sales-docs (open-bills · statement · deposits · combine · :id/wht-cert · :id/wht-cert/file — รวมบิล/ใบแจ้งยอด/มัดจำ/50 ทวิ 14 ธ.ค. 2569) · +2 = /api/sales-docs ผูกงาน (GET jobs · POST :id/link-job — เชื่อมงานกับเอกสารขาย 11 ธ.ค. 2569) · +1 = POST /api/sales-docs/:id/collect (บันทึกเก็บเงินใบเสร็จ 11 ธ.ค. 2569) · +1 = PUT /api/sales-docs/:id/internal-note (บันทึกภายในแก้ได้แม้ใบล็อก 11 ธ.ค. 2569) · +1 = GET /api/sales-docs/reports/:kind (รายงานเอกสารขาย 10 ธ.ค. 2569) · +17 = /api/leave (ระบบลางาน: config · summary · people · calendar · balances · quotas · settings · list · create · :id · update · files ×2 · approve · reject · cancel · reassign — เฟส 4 10 ธ.ค. 2569) · +1 = POST /api/sales-docs/:id/sign (ลายเซ็นอิเล็กทรอนิกส์เอกสารขาย 10 ธ.ค. 2569) · +2 = GET/PUT /api/sales-docs/settings (สีประจำชนิดเอกสาร แยกตามบริษัท 10 ธ.ค. 2569) · +6 = /api/seller-companies (list · create · update · logo · default · delete — หัวกระดาษบริษัทผู้ออก 10 ธ.ค. 2569) · +4 = /api/sales-items (list · create · update · delete — ทะเบียนสินค้า/บริการ 10 ธ.ค. 2569) · +2 = GET/PUT /api/sales-docs/numbering (เลขที่ BL/INV/RE ต่อจากโปรแกรมเดิม) · +10 = /api/sales-docs (list · :id · create · external · update · issue · status · convert · cancel · delete — เมนูเอกสารขาย 10 ธ.ค. 2569) · +5 = /api/finance-docs (invoice · receipt · :id/cancel · ar · :id — เอกสารการเงินในระบบ + ลูกหนี้ 10 ธ.ค. 2569) · +6 = /api/customer ตรวจข้อมูลลูกค้า (quality · merge · link · adopt · not-duplicate · sync — ข้อมูลลูกค้าชุดเดียว 10 ธ.ค. 2569) · +1 = PUT /api/issued-documents/:id/revise (แก้ไขใบที่ออกแล้ว 25 พ.ย. 2569) · +1 = PUT /api/events/:id/sales-doc/:fileId (รายละเอียดเอกสารนัดเซล 18 พ.ย. 2569) · // +1 = PUT /api/events/:id/worker-value (มูลค่างานรายคน 17 พ.ย. 2569) · // +1 = POST /api/expenses/:id/revert (Super Admin ย้อนขั้นอนุมัติ 15 พ.ย. 2569) · // +3 = /api/events/contract/:id (quotation-file POST · DELETE · value/scan — มูลค่าสัญญา/VAT 10 พ.ย. 2569) ·   // +1 = POST /api/events/:id/work-value/scan (AI อ่านมูลค่างาน 10 พ.ย. 2569) ·   // +2 = /api/events ใบเสนอราคาแยก (POST quotation-only · PUT :id/quote-ref 10 พ.ย. 2569) ·   // +2 = /api/stock ลายเซ็นใบเบิก/ใบคืน ·   // +2 = /api/ot/:id/files (แนบ/ลบหลักฐาน OT) ·   // +1 = DELETE /api/stock/items/:id ·   // +6 = /api/stock ใบคืนของ RT (returns ×6 + items/:id/damaged − requests/:id/return เดิม) · +2 = รูปสินค้า · +14 = /api/stock (สต๊อก · ทรัพย์สินแผนก 27 ต.ค. 2569) ·   // +1 = POST /api/events/:id/link-intake (อิงงานรับเข้ากับงานในตาราง 26 ต.ค. 2569) ·   // +1 = POST /api/events/:id/close-check (AI ตรวจเอกสารก่อนขอปิดงาน 26 ต.ค. 2569) ·   // +1 = POST /api/events/service-report-summaries (Excel สรุป Service Report) ·   // +3 = /api/events/:id/service-report-summary (GET · PUT · POST scan — สรุป Service Report ด้วย AI 25 ต.ค. 2569) ·   // +2 = POST /api/push/native/register · native/unregister (แอปมือถือ Capacitor 18 ต.ค. 2569) ·   // +1 = GET /api/events/intake-list (หน้างานใหม่ ดูอย่างเดียว 15 ต.ค. 2569) ·   // +1 = PUT /api/events/:id/note-done (บันทึกงาน 15 ต.ค. 2569) ·   // +1 = PUT /api/events/:id/deliver (งานไม่ต้องเข้างาน ส่งมอบ 15 ต.ค. 2569) ·   // +1 = GET /api/attendance/events (รวมบันทึกเข้างานหลายงาน แก้แอพช้า 11 ต.ค. 2569) ·   // +1 = PUT /api/events/:id/confirm (ผู้รับผิดชอบยืนยันนัดหมาย 11 ต.ค. 2569) ·   // +1 = PUT /api/events/:id/ack-decline (ช่างปฏิเสธงาน 11 ต.ค. 2569) ·   // +5 = /api/attendance (event · list · check-in · corrections ×2 — ตัดเช็คเอาต์ออก 11 ต.ค. 2569) ·   // +1 = PUT /api/events/:id/cancel-intake (ยกเลิก/นำกลับงานที่รับไว้) ·   // +3 = /api/events ขั้นตอนทำงาน (:id/ack · :id/follow-up · :id/follow-up/resolve) 9 ต.ค. 2569 ·   // −8 = ตัดระบบสินค้า/สต็อกภายใน (/api/product 5 · /api/stockproduct 3) ที่ไม่ได้ใช้แล้ว (8 ต.ค. 2569) ·   // +1 = PUT /api/events/:id/sales-status (ขั้นตอนนัดเซล ต้องมีรูปหน้างาน) ·   // +1 = POST /api/auth/sessions/device (ชื่อรุ่นเครื่องจาก Client Hints) ·   // +3 = /api/auth/sessions (อุปกรณ์ที่เข้าสู่ระบบ: list · revoke-others · delete) ·   // +1 = GET /api/issued-documents/by-event/:eventId (ห้ามออกซ้ำ) ·   // +3 = /api/mail (status · document · log) ·   // +1 = PUT /api/events/:id/quotation ·   // +5 = /api/push กล่องแจ้งเตือน (inbox · inbox/read ×2 · status · test) ·   // +1 = GET /api/purchase/:id/signatures ·   // +14 = /api/purchase (ใบขอซื้อ PR) ·   // +15 = /api/ot (ใบขออนุมัติ OT) ·   // +3 = ใบค่าจ้างผู้รับเหมา (/api/expenses: contractors · contractor-history · contractor-payments) · +1 = GET /api/customer/map/embed (แผนที่บนฟอร์มงาน) ·   // +14 = /api/web (เว็บไซต์บริษัท: เนื้อหา 7 · คำขอจากเว็บ 6 · อัปโหลด 1)
const EXPECTED_PER_PREFIX = {
  // ✅ +1 = PUT /reorder (จัดลำดับการ์ดงานในวันเดียวกันบนปฏิทิน)
  "/api/events": 62,
  // ✅ ฝ่ายขาย: ท่อขาย 10 + ปฏิทินนัดหมาย 5
  // ✅ ใบมอบหมายงานข้ามแผนก — แทน /api/workorder เดิมที่ไม่เคยถูกใช้จริงเลย (0 document)
  "/api/dispatch": 15,
  // ✅ เบิก Advance / เคลม / สำรองจ่าย — path ตายตัว 12 ตัว (summary/report/people/jobs/suggest/list/advances/claims/reimbursements/contractors/contractor-history/contractor-payments) + /:id 9 ตัว
  "/api/expenses": 30,
  // ✅ ใบขออนุมัติ OT: config/summary/people/wages×2/report/payroll-close/list/create + /:id 6 ตัว
  "/api/ot": 17,
  "/api/leave": 17,
  // ✅ ใบขอซื้อ PR: summary/suggest/list/create + /:id 10 ตัว (get/put/review/approve/reject/order/receive/cancel/files×2)
  "/api/purchase": 16,
  "/api/stock": 25,
  // ✅ ลายเซ็นอิเล็กทรอนิกส์: GET/PUT/DELETE /me + GET /status
  "/api/signatures": 7,
  "/api/auth": 13,
  "/api/files": 7,
  "/api/customer": 13,
  "/api/jobtype": 4,
  "/api/systemtype": 4,
  "/api/issued-documents": 8,
  "/api/finance-docs": 5,
  "/api/sales-docs": 31,
  "/api/sales-items": 5,
  // ✅ ภาษีฝั่งจ่าย: 50 ทวิ (list · sources · payees · get · create · update · cancel · sign · file) + ภาษีซื้อ (list · sources · suppliers · create · update · cancel · file)
  "/api/tax": 16,
  // ✅ (20 ธ.ค. 2569) ประวัติแก้ไขรายการเงิน — อ่านอย่างเดียว
  "/api/money-log": 1,
  // ✅ ERP เฟส 5: ความคิดเห็น (list · create · update · delete) + ไทม์ไลน์ลูกค้า/งาน
  "/api/comments": 5,
  // ✅ แชทของงาน: rooms · unread · room · messages · read
  "/api/chat": 16,
  // ✅ ศูนย์งาน: เตือนผู้ทำขั้นถัดไป
  "/api/tasks": 1,
  "/api/seller-companies": 6,
  "/api/push": 12,
  // ✅ ERP เฟส 6: ช่องทาง LINE — webhook (สาธารณะ ตรวจลายเซ็น) · link · unlink · test
  "/api/line": 4,
  // ✅ ส่งเอกสารทางอีเมล: status · document · log
  "/api/mail": 3,
  "/api/doc-number": 2,
  "/api/holidays": 1,
  // ✅ ช่องสัญญาณอัปเดตหน้าจอแบบเรียลไทม์ (GET /stream)
  "/api/realtime": 1,
  // ✅ ตั้งค่าองค์กร 3 (GET/PUT/อัปรูป) + ตารางสิทธิ์ 3 (GET/PUT/effective) + เปลี่ยนชื่อ Rank 1
  "/api/settings": 10,
  // ✅ เว็บไซต์บริษัท — content 1 · leads 6 (รับ 1 + จัดการ 4 + ลบตาม PDPA 1) · admin 7 (upload · settings 2 · CRUD 4)
  "/api/web": 14,
};

const decode = (re) => {
  if (!re) return "";
  const m = re.toString().match(/^\/\^\\\/(.*?)\\\/\?\(\?=\\\/\|\$\)\/i?$/);
  return m ? "/" + m[1].replace(/\\\//g, "/") : "";
};

const routes = [];
(function walk(stack, prefix) {
  for (const layer of stack) {
    if (layer.route) {
      Object.keys(layer.route.methods)
        .filter((k) => layer.route.methods[k])
        .sort()
        .forEach((m) => routes.push({ method: m.toUpperCase(), path: prefix + layer.route.path }));
    } else if (layer.name === "router" && layer.handle && layer.handle.stack) {
      walk(layer.handle.stack, prefix + decode(layer.regexp));
    }
  }
})(app._router.stack, "");

const problems = [];

// ── 1) จำนวน route ────────────────────────────────────────────────────────
if (routes.length !== EXPECTED_TOTAL) {
  problems.push(`จำนวน route ทั้งหมด = ${routes.length} แต่คาดไว้ ${EXPECTED_TOTAL}` +
    " (ถ้าเพิ่ม/ลบ route โดยตั้งใจ ให้แก้ EXPECTED_TOTAL ในไฟล์นี้ด้วย)");
}
for (const [prefix, count] of Object.entries(EXPECTED_PER_PREFIX)) {
  const actual = routes.filter((r) => r.path.startsWith(prefix + "/") || r.path === prefix).length;
  if (actual !== count) problems.push(`${prefix} มี ${actual} route แต่คาดไว้ ${count}`);
}

// ── 2) route ที่ถูกกลืน ───────────────────────────────────────────────────
const segs = (p) => p.split("/").filter(Boolean);
const shadows = (a, b) => {
  const A = segs(a), B = segs(b);
  return A.length === B.length && A.every((s, i) => s.startsWith(":") || s === B[i]);
};
for (let j = 0; j < routes.length; j++) {
  for (let i = 0; i < j; i++) {
    if (routes[i].method !== routes[j].method || routes[i].path === routes[j].path) continue;
    if (shadows(routes[i].path, routes[j].path)) {
      problems.push(
        `${routes[j].method} ${routes[j].path} เรียกไม่ถึง — ถูกกลืนโดย ${routes[i].method} ${routes[i].path} ที่ประกาศก่อน`
      );
    }
  }
}

if (problems.length) {
  console.error("❌ ตรวจตาราง route ไม่ผ่าน:");
  problems.forEach((p) => console.error("   • " + p));
  process.exit(1);
}
console.log(`✅ ตาราง route ปกติ — ${routes.length} route, ทุกเส้นทางเรียกถึงได้จริง`);
process.exit(0);

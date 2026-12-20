const express = require("express");
const morgan = require("morgan");
const cors = require("cors");
const compression = require("compression");
const helmet = require("helmet");

const apiRouter = require("./routes");
const { notFoundHandler, errorHandler } = require("./middleware/errorHandler");
const { uploadErrorHandler } = require("./config/upload");
const {
  UPLOADS_DIR,
  UPLOAD_FILES_DIR,
  IMAGE_DIR,
} = require("./config/paths");

/**
 * สร้าง Express app แล้ว export ออกไปเฉยๆ — "ไม่ listen ที่นี่"
 *
 * ✅ ทำไมต้องแยกจากการ listen: ทำให้เอา app ไปทดสอบได้โดยไม่ต้องเปิดพอร์ตจริง และแยกเรื่อง
 * "แอปประกอบด้วยอะไร" ออกจาก "แอปถูกรันยังไง" ได้ชัดเจน (index.js ที่รากเป็นตัวรัน)
 */
const app = express();

/**
 * 🐛 ปัญหาที่แก้ (อาการ: "หน้าค้าง กดอะไรไม่ได้ ข้อมูลไม่โหลด" แต่เปิดบน localhost ปกติ):
 * เดิมอนุญาตแค่ 2 origin คือ https://da-app.vercel.app กับ localhost:3000 — แต่ Vercel สร้าง
 * URL เฉพาะให้ทุก deployment (เช่น da-esw1vi827-gotsmt42s-projects.vercel.app) ซึ่งเป็น URL ที่
 * ได้เวลากดลิงก์จากหน้า dashboard ตอนไปเช็คงาน พอ origin ไม่ตรงรายการ เบราว์เซอร์บล็อกทุก
 * API call ทิ้งหมด → ข้อมูลไม่โหลดสักอย่าง และหน้าค้างอยู่ที่ loading
 *
 * ⚠️ ไม่ได้เปิดกว้างเป็น "*" เพราะ credentials: true (ส่ง cookie/token ข้ามโดเมน) — เปิดกว้าง
 * เมื่อไหร่ เว็บไหนก็ยิง API แทนผู้ใช้ที่ล็อกอินอยู่ได้ทันที จึงจำกัดเป็นรูปแบบที่แน่นอนแทน
 */
const ALLOWED_ORIGINS = [
  "https://da-app.vercel.app", // production
  "http://localhost:3000", // dev
  // ✅ แอปมือถือ TidTam (Capacitor) — หน้าเว็บในแอปเรียก API จาก origin เหล่านี้ (ไม่ใช่โดเมนเว็บ)
  //    Android = https://localhost (androidScheme: "https") · iPhone = capacitor://localhost
  "https://localhost",
  "capacitor://localhost",
];

// URL ของ deployment/preview บน Vercel ของโปรเจกต์นี้เท่านั้น
// รูปแบบ: da-<hash>-<ทีม>.vercel.app  หรือ  da-app-<branch>-<ทีม>.vercel.app
const VERCEL_PREVIEW = /^https:\/\/da-app?[a-z0-9-]*-gotsmt42s-projects\.vercel\.app$/;

const corsOptions = {
  origin(origin, callback) {
    // ไม่มี origin = เรียกจาก server/curl/แอปมือถือ ไม่ใช่เบราว์เซอร์ → ปล่อยผ่าน
    if (!origin) return callback(null, true);
    if (ALLOWED_ORIGINS.includes(origin) || VERCEL_PREVIEW.test(origin)) {
      return callback(null, true);
    }
    // ⚠️ ไม่โยน error — ตอบ false เฉยๆ ให้ cors ไม่ใส่ header แล้วเบราว์เซอร์บล็อกเอง
    // (ถ้าโยน error จะกลายเป็น 500 ซึ่งอ่าน log แล้วเข้าใจผิดว่าเซิร์ฟเวอร์พัง)
    console.warn(`⚠️  CORS ปฏิเสธ origin: ${origin}`);
    return callback(null, false);
  },
  credentials: true,
  optionsSuccessStatus: 200,
};

app.use(morgan("dev"));
app.use(cors(corsOptions));
app.use(helmet());
app.use(compression());

// ⚠️ ลายเซ็นอิเล็กทรอนิกส์ส่งมาเป็น base64 ใน JSON ซึ่งใหญ่กว่าเพดาน 100kb ของ express.json
// ตัวเดียวกับที่ใช้ทุก route — ต้องมีตัวแยกเพดานของตัวเอง "ก่อน" ตัวกลาง ไม่งั้นผู้ใช้จะเจอ
// "request entity too large" แบบไม่มีคำอธิบาย แทนข้อความบอกขนาดที่รับได้ (ดู routes/signatures.js)
app.use("/api/signatures", express.json({ limit: "1mb" }));
// ⚠️ บทความบนเว็บไซต์ส่งมาทั้งเรื่องเป็น JSON — ภาษาไทยใช้ 3 ไบต์ต่อตัวอักษร บทความราว 3 หมื่นตัวอักษร
//    ก็เกิน 100kb แล้ว จะได้ 413 เงียบๆ ตอนกดบันทึก (เฉพาะเส้นผู้ดูแลเนื้อหา ไม่ขยายทั้งแอป)
app.use("/api/web/admin", express.json({ limit: "1mb" }));
// ⚠️ LINE webhook ต้องได้ body ดิบไปตรวจลายเซ็น — ต้องมาก่อน express.json (ดู routes/line.js)
app.use("/api/line/webhook", express.raw({ type: () => true, limit: "1mb" }));
app.use(express.json());
app.use(express.urlencoded({ extended: false }));

// ── API ทั้งหมด ────────────────────────────────────────────────────────────
app.use("/api", apiRouter);

// ✅ สิทธิ์ที่ผู้ดูแลปรับเองจากหน้าตั้งค่า — โหลดเข้าหน่วยความจำให้ can() ใช้ แล้วรีเฟรชเป็นระยะ
// ⚠️ ต้องเริ่มหลังประกอบ route เสร็จ (ไม่มีผลกับลำดับ middleware) และไม่ await — ระหว่างรอโหลด
// ระบบใช้ตารางค่าเริ่มต้นในโค้ดไปก่อน ซึ่งเป็นค่าที่ปลอดภัยกว่าเสมอ
require("./services/permissionOverrides").startPermissionOverrideRefresh();

// ✅ ย้ายชื่อฟิลด์ผู้ใช้ให้ตรงกับคำที่ใช้ทั้งระบบ (rank = ตำแหน่งในองค์กร · role = ตำแหน่งในระบบ)
// ⚠️ รันซ้ำได้ ไม่ต้อง await — โค้ดอ่านได้ทั้งรูปแบบเก่าและใหม่ ระหว่างย้ายจึงไม่มีช่วงที่ระบบใช้งานไม่ได้
if (process.env.NODE_ENV !== "test") {
  require("./services/migrateUserFields")
    .migrateUserFields()
    .catch((err) => console.error("❌ ย้ายชื่อฟิลด์ผู้ใช้ไม่สำเร็จ (ระบบยังทำงานต่อได้ตามปกติ):", err.message));

  // ✅ ล้างแจ้งเตือนงานช่างที่เคยส่งปนไปถึงฝ่ายขาย (ดู services/cleanupSalesInbox.js)
  require("./services/cleanupSalesInbox")
    .cleanupSalesInbox()
    .catch((err) => console.error("❌ ล้างแจ้งเตือนของฝ่ายขายไม่สำเร็จ (ระบบยังทำงานต่อได้ตามปกติ):", err.message));

  // ✅ ใบเบิกเดิมที่ผูกงานสัญญา — เติมข้อมูลสัญญาให้ป้ายครั้งที่ระบุปีสัญญาได้ (ดู services/backfillExpenseContractInfo.js)
  require("./services/backfillExpenseContractInfo")
    .backfillExpenseContractInfo()
    .catch((err) => console.error("❌ เติมข้อมูลสัญญาให้ใบเบิกไม่สำเร็จ (ระบบยังทำงานต่อได้ตามปกติ):", err.message));

  // 📦 (12 ต.ค. 2569) โหลดคลังงานเข้าหน่วยความจำทันทีที่เปิดเซิร์ฟเวอร์ — ผู้ใช้คนแรกไม่ต้องรอ (ดู services/eventOpCache.js)
  require("./services/eventOpCache").warmEvents();

  // ⏳ (11 ต.ค. 2569 แก้แอพช้าหลัง deploy) งานซ่อม/เติมข้อมูลทั้งฐานข้อมูลด้านล่าง เลื่อนไปรันหลังเปิดเซิร์ฟเวอร์ 2 นาที
  //    ไม่ให้แย่งฐานข้อมูล/CPU กับผู้ใช้ที่เปิดแอปพร้อมกันตอนเพิ่ง deploy (ทุกหน้าโหลด event-op พร้อมกัน)
  setTimeout(() => {
    // ✅ (10 ต.ค. 2569) ไฟล์แนบของคำขอลงงานเดิม → ผูกเข้า "ไฟล์แนบ" ของงานครั้งเดียว (ดู services/dispatchFiles.js)
    require("./services/dispatchFiles")
      .backfillDispatchFiles()
      .catch((err) => console.error("❌ ผูกไฟล์คำขอลงงานย้อนหลังไม่สำเร็จ (ระบบยังทำงานต่อได้ตามปกติ):", err.message));

    // ✅ (11 ต.ค. 2569) งานเก่าที่เลยวันแล้ว → สถานะ "ยืนยันแล้ว" ให้ตรงกับสายขั้นตอน (ดู services/jobAudit.js) · ทุก 6 ชม.
    {
      const { confirmLegacyPastJobs } = require("./services/jobAudit");
      const runLegacy = () => confirmLegacyPastJobs().catch((err) => console.error("❌ ปรับสถานะงานเก่าไม่สำเร็จ:", err.message));
      runLegacy();
      setInterval(runLegacy, 6 * 3600 * 1000).unref?.();
    }

    // ✅ ล้างเลข Job ที่เคยออกย้อนหลังให้งานเก่า (ครั้งเดียว) — เลข Job มีเฉพาะงานจากเมนู "รับงาน" (ดู services/migrateJobNumbers.js)
    require("./services/migrateJobNumbers")
      .resetLegacyJobNumbers()
      .then(() => require("./services/migrateJobNumbers").numberAllJobs())
      .catch((err) => console.error("❌ ล้างเลข Job ของงานเก่าไม่สำเร็จ (ระบบยังทำงานต่อได้ตามปกติ):", err.message));

    // ✅ ทุกวัน/ทุกครั้งของงานเดียวกันต้องมีผู้รับผิดชอบเดียวกับที่หน้า "ภาพรวมงาน" แสดง (ดู services/groupResponsible.js)
    require("./services/groupResponsible")
      .repairAllGroupResponsible()
      .catch((err) => console.error("❌ ปรับผู้รับผิดชอบของกลุ่มงานไม่สำเร็จ (ระบบยังทำงานต่อได้ตามปกติ):", err.message));
  }, 120_000).unref?.();
}

// ── ไฟล์นิ่ง (รูป/ไฟล์แนบที่เก็บบนดิสก์) ──────────────────────────────────────
// ⚠️ ใช้พาธจาก config/paths.js เสมอ อย่านับ ../ เอง — ตอนย้ายซอร์สเข้า src/ พาธพวกนี้เพี้ยนไป
// ทั้งชุดเพราะความลึกเปลี่ยน และเป็นความผิดพลาดที่ syntax check/ESLint จับไม่ได้
app.use("/uploads", express.static(UPLOADS_DIR));
app.use("/api/asset/uploads/files", express.static(UPLOAD_FILES_DIR));
app.use("/api/asset/image", express.static(IMAGE_DIR));

// ── ตัวรับ error ตัวสุดท้าย ─────────────────────────────────────────────────
// ⚠️ ต้องอยู่ "ท้ายสุด" หลัง route และ static ทั้งหมด — Express ไล่ middleware ตามลำดับ
// ถ้าเอาขึ้นไปไว้ก่อน route ทุก request จะจบที่ 404 ทันที
// ⚠️ ต้องมาก่อน notFound/errorHandler — multer โยน error ที่มี .code เฉพาะตัว (LIMIT_FILE_SIZE ฯลฯ)
// ถ้าปล่อยให้ตกไปที่ errorHandler ทั่วไปจะกลายเป็น 500 "เกิดข้อผิดพลาดที่เซิร์ฟเวอร์" ซึ่งผู้ใช้
// ไม่มีทางรู้ว่าอัปไม่ผ่านเพราะไฟล์ใหญ่เกินหรือชนิดไม่รองรับ
app.use(uploadErrorHandler);
app.use(notFoundHandler);
app.use(errorHandler);

module.exports = app;

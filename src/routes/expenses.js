/**
 * /api/expenses — ใบเบิกเงินล่วงหน้า (Advance) และใบเคลียร์ค่าใช้จ่าย (Claim)
 *
 * สายงาน 3 ส่วน (ผู้ใช้กำหนด — ใช้เหมือนกันทุกชนิดใบ, ใครทำอะไรได้ดูที่ config/roles.js):
 *   ส่วนที่ 1 ส่งขอเบิก                       → แจ้งแอดมินช่าง + ผู้จัดการแผนกช่าง
 *   ส่วนที่ 2 ตรวจสอบ/อนุมัติ                  → ⚠️ ยังเป็นสองมือเหมือนเดิม: แอดมินช่าง "ตรวจสอบ" แล้วส่งต่อให้
 *             (ตรวจสอบ → อนุมัติ)                ผู้จัดการแผนกช่าง "อนุมัติ" (คนละสถานะ คนละลายเซ็นในระบบ)
 *                                                แต่บนเอกสาร/หน้าจอ นับรวมเป็นส่วนเดียว ตามที่ผู้ใช้สั่ง
 *   ส่วนที่ 3 อนุมัติเบิกจ่าย                   → เงินออกจริง (Advance: จ่ายเงิน · ใบเคลม: ปิดส่วนต่าง)
 *
 * ⚠️ **ลำดับ route ห้ามสลับ** — path ตายตัว (/summary, /report, /people, /jobs, /suggest,
 * /advances, /claims, /reimbursements, /contractors, /contractor-history, /contractor-payments) ต้องมาก่อน /:id ทั้งหมด ไม่งั้นจะถูกกลืนเงียบๆ กลายเป็นการหาใบที่ id ชื่อ
 * "summary" (ตรวจด้วย `npm run check:routes`)
 *
 * ⚠️ ยอดเงินทุกตัวคำนวณที่ server เสมอ (qty × ราคาต่อหน่วย → รวม → ส่วนต่าง) ไม่เชื่อค่าที่ client ส่งมา —
 * นี่คือเอกสารการเงิน ถ้าเชื่อยอดจากหน้าจอ ใครแก้ request เองก็เบิกเกินรายการได้ทันที
 */
const crypto = require("crypto");
const express = require("express");
const moment = require("moment");
const multer = require("multer");
const streamifier = require("streamifier");

const Expense = require("../models/Expense");
const BankAccount = require("../models/BankAccount");
const ML = require("../services/moneyLog");
const { BANKS, bankByCode, digitsOnly, validateAccount } = require("../config/banks");
const User = require("../models/User");
const OrgSetting = require("../models/OrgSetting");
const CalendarEvent = require("../models/Events");
const DocCounter = require("../models/DocCounter");
const verifyToken = require("../middleware/auth");
const { waitingMine, WAIT_CAP } = require("../utils/waitingMine");
const { can, rankLabelOf, titleOf, normalizeRank, rankFilter, effectiveCapabilities, CAPABILITIES, DEPARTMENT, isSuperAdmin } = require("../config/roles");
const { cloudinary } = require("../config/cloudinary");
const { fileFilter, limits } = require("../config/upload");
const { sendPushToUsers } = require("../services/PushNotify");
const { thaiDate } = require("../utils/thaiDate");
const { effectiveResponsibleOrClauses } = require("./calendarEvent/shared");
const { sealFor, imagesFor } = require("../services/signatureSeal");

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), fileFilter, limits });

// ══ ตัวช่วย ══════════════════════════════════════════════════════════════════

/**
 * ชื่อที่ใช้อ้างถึงคน = ชื่อต้นอย่างเดียว ตามแบบแผนทั้งระบบ (ดูเหตุผลเต็มที่ personName ใน routes/dispatch.js)
 * ⚠️ การจับคู่คนในระบบนี้ใช้ userId เสมอ ชื่อมีไว้แสดงผลเท่านั้น
 */
// 🔁 (19 ธ.ค. 2569 "ชื่อซ้ำ") เฉพาะคนที่ชื่อต้นซ้ำ = ชื่อต้น + นามสกุล (utils/personMatch.js) — ตรงกับชื่อที่ลงในงาน
const personName = (u) => require("../utils/personMatch").displayNameOf(u) || u?.username || "ไม่ทราบชื่อ";

const actor = (req) => ({
  userId: String(req.user?._id || req.userId || ""),
  name: personName(req.user),
  role: normalizeRank(req.user),   // สำเนา Rank ของคนที่ทำรายการนี้
});

/** ตำแหน่งที่พิมพ์ใต้ชื่อ = ตำแหน่งเฉพาะบุคคล (jobTitle) ถ้าไม่มีใช้ชื่อ Rank — กติกาเดียวกันทั้งระบบ (titleOf) */
const positionOf = (u) => titleOf(u);

const buddhistYear = () => new Date().getFullYear() + 543;

/**
 * ชุดเลขที่เอกสาร — คนละชุดกันทั้งสามแบบ (ฝ่ายบัญชีต้องแยกออกจากกันตั้งแต่เลขที่ใบ)
 * ⚠️ "reimburse" ไม่ใช่ kind ในฐานข้อมูล แต่เป็นชนิดย่อยของ claim (claimType) — ทุกที่ที่ต้องรู้ว่า
 * ใบนี้อยู่ชุดไหนให้เรียก seriesOf(doc) ห้ามอ่าน doc.kind ตรงๆ ไม่งั้นใบสำรองจ่ายจะไปกินเลขชุด CLM
 */
const DOC_PREFIX = { advance: "ADV", claim: "CLM", reimburse: "RMB", contractor: "CTR" };
const KIND_LABEL = {
  advance: "ใบเบิก Advance", claim: "ใบเคลม", reimburse: "ใบเบิกค่าใช้จ่าย (สำรองจ่าย)", contractor: "ใบเบิกค่าจ้าง",
};

const seriesOf = (doc) => (doc?.kind === "claim" && ["reimburse", "contractor"].includes(doc?.claimType) ? doc.claimType : doc?.kind);
const labelOf = (doc) => KIND_LABEL[seriesOf(doc)] || "ใบเบิก";
/** ใบที่ผู้เบิกสำรองจ่ายเอง (ไม่มี Advance) — บริษัทต้องจ่ายคืนเต็มยอด */
const isReimburse = (doc) => seriesOf(doc) === "reimburse";
/** ใบเบิกค่าจ้างผู้รับเหมา — บริษัทจ่ายยอดสุทธิ (หลังหัก) ให้ผู้รับเหมา ไม่มี Advance */
const isContractor = (doc) => seriesOf(doc) === "contractor";
/** ใบที่ "ตั้งต้นเอง" (ไม่อ้างใบ Advance) — ผูกงาน/เปลี่ยนผู้เบิกได้ ต้องมีรายการและยอด > 0 */
const isStandalone = (doc) => doc?.kind === "advance" || isReimburse(doc) || isContractor(doc);

const nextDocNo = async (series) => {
  const year = buddhistYear();
  const c = await DocCounter.findOneAndUpdate(
    { key: `${series}:${year}` },
    { $inc: { seq: 1 } },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  );
  return `${DOC_PREFIX[series]}-${String(c.seq).padStart(5, "0")}/${year}`;
};

/**
 * บันทึกใบใหม่ พร้อมกันเลขที่ชน
 * 🐛 เคยเกิดจริงระหว่างพัฒนา: ตัวนับ (DocCounter) ถูกรีเซ็ตทั้งที่มีใบเลข 00001 อยู่แล้ว → ใบถัดไปได้เลขซ้ำ
 * ชน unique index แล้วผู้ใช้เจอ "ออกใบเบิกไม่สำเร็จ" ทุกครั้งโดยแก้เองไม่ได้
 * ✅ ชนเลขเมื่อไร ขอเลขถัดไปแล้วลองใหม่ (ตัวนับเดินหน้าเองจนพ้นเลขที่มีอยู่) — ไม่มีทางได้เลขซ้ำเพราะ index กันไว้
 */
const saveWithDocNo = async (doc, series) => {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      return await doc.save();
    } catch (err) {
      if (err?.code !== 11000 || !err?.keyPattern?.docNo) throw err;
      doc.docNo = await nextDocNo(series);
    }
  }
  throw new Error("ออกเลขที่เอกสารไม่สำเร็จ");
};

/** ปัดเป็นทศนิยม 2 ตำแหน่ง — กันเศษทศนิยมลอยตัว (0.1 + 0.2) โผล่ในเอกสารการเงิน */
const money = (n) => Math.round((Number(n) || 0) * 100) / 100;

const fullBaht = (n) =>
  `${money(n).toLocaleString("th-TH", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} บาท`;

const MAX_QTY = 100000;
const MAX_UNIT_PRICE = 10_000_000;
const MAX_ITEMS = 60;

/**
 * รับวันที่แบบ "YYYY-MM-DD" แล้วเก็บเป็น 12:00 UTC ของวันนั้น
 * ⚠️ ไม่ใช้เที่ยงคืน — เที่ยงคืน UTC คือ 07:00 น. ไทย ส่วนเที่ยงคืนไทยคือวันก่อนหน้าในเวลา UTC
 * (เซิร์ฟเวอร์บน Render รันเป็น UTC) เวลาเที่ยงวันอยู่วันเดียวกันทั้งสองโซน เอกสาร/รายงาน/แจ้งเตือน
 * จึงเห็นวันที่ตรงกันเสมอ
 */
const parseDay = (raw) => {
  const s = String(raw || "").trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(`${s}T12:00:00Z`);
  return Number.isNaN(d.getTime()) ? null : d;
};

const todayNoonUtc = () => parseDay(moment().utcOffset(7).format("YYYY-MM-DD"));

const parseJsonArray = (raw) => {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
};

/**
 * ทำความสะอาดรายการ + คำนวณยอดใหม่ทั้งหมด
 * ⚠️ แถวที่ไม่มีคำอธิบายถูกทิ้งเงียบๆ (แถวว่างที่ผู้ใช้กดเพิ่มแล้วไม่ได้กรอก) ไม่ใช่ error
 */
const sanitizeItems = (raw, kind) =>
  (parseJsonArray(raw) || [])
    .slice(0, MAX_ITEMS)
    .map((it) => {
      const qty = Math.min(Math.max(Number(it?.qty) || 0, 0), MAX_QTY);
      const unitPrice = Math.min(Math.max(Number(it?.unitPrice) || 0, 0), MAX_UNIT_PRICE);
      const idx = Number(it?.advanceItemIndex);
      return {
        category: Expense.CATEGORIES.includes(it?.category) ? it.category : "other",
        description: String(it?.description || "").trim().slice(0, 300),
        detail: String(it?.detail || "").trim().slice(0, 300),
        qty,
        unit: String(it?.unit || "").trim().slice(0, 30),
        unitPrice: money(unitPrice),
        amount: money(qty * unitPrice),
        advanceItemIndex: kind === "claim" && Number.isInteger(idx) && idx >= 0 ? idx : null,
        receiptNo: kind === "claim" ? String(it?.receiptNo || "").trim().slice(0, 60) : "",
        workDate: parseDay(it?.workDate),
        timeFrom: /^([01]\d|2[0-3]):[0-5]\d$/.test(String(it?.timeFrom || "")) ? String(it.timeFrom) : "",
        people: Math.min(Math.max(Math.round(Number(it?.people) || 0), 0), 999),
        timeTo: /^([01]\d|2[0-3]):[0-5]\d$/.test(String(it?.timeTo || "")) ? String(it.timeTo) : "",
        shift: it?.shift === "night" && parseDay(it?.workDate) ? "night" : "", // กะกลางคืน (เฉพาะแถวที่มีวันที่)
        person: {
          userId: /^[a-f0-9]{24}$/i.test(String(it?.person?.userId || "")) ? String(it.person.userId) : "",
          name: String(it?.person?.name || "").trim().slice(0, 80),
        },
      };
    })
    .filter((it) => it.description);

/**
 * ชื่อ-นามสกุล สำหรับเอกสาร — "สมชาย ใจดี"
 * ✅ ผู้ใช้ขอ: "ถ้าระบุอัตโนมัติให้มีนามสกุลด้วย" — ใบเบิกที่พิมพ์ออกไปลงชื่อ/ส่งบัญชี ต้องระบุตัวคนได้ชัด
 * ⚠️ ต่างจาก personName (ชื่อต้นอย่างเดียว) ที่ระบบใช้เรียกคนบนหน้าจอทั่วไป — ฟิลด์ requester.name ฯลฯ ยังเก็บ
 * ชื่อต้นตามแบบแผนเดิม ส่วนชื่อเต็มเติมให้ตอนอ่านด้วย withFullNames (ใบเก่าก็ได้นามสกุลด้วย ไม่ต้องย้อนแก้ข้อมูล)
 */
const fullNameOf = (u) =>
  [u?.fname, u?.lname].map((x) => String(x || "").trim()).filter(Boolean).join(" ") || personName(u);

/**
 * เติม fullName (ชื่อ-นามสกุลปัจจุบันจากทะเบียนพนักงาน) ให้ทุกคนที่ถูกอ้างถึงในใบ — ผู้เบิก/ผู้อนุมัติ/คนออกใบ/
 * พนักงานในแต่ละรายการ รวมถึงใบคู่ที่แนบมา (advanceDoc/claim) · ยิง query รายชื่อครั้งเดียวต่อคำขอ
 * @param {object|object[]} docs  เอกสารแบบ plain object (toObject()/lean) — แก้ไขในตัว แล้วคืนตัวเดิม
 */
const withFullNames = async (docs) => {
  const list = (Array.isArray(docs) ? docs : [docs]).filter(Boolean);
  const all = [];
  list.forEach((d) => { all.push(d); if (d.advanceDoc) all.push(d.advanceDoc); if (d.claim) all.push(d.claim); });
  // ⚠️ ต้องครบทุกคนที่ชื่อไปโผล่บนเอกสาร/หน้าจอ — ตกคนไหนคนนั้นจะได้ชื่อต้นอย่างเดียว
  // 🐛 ที่ผู้ใช้เจอ: ช่อง "ผู้ตรวจสอบ" ในใบ PDF ขึ้นแค่ "( admin )" เพราะ reviewedBy ไม่ได้อยู่ในลิสต์นี้
  const refsOf = (d) => [d.requester, d.reviewedBy, d.approvedBy, d.rejectedBy, d.cancelledBy, d.createdBy, d.payment?.by,
    ...(d.items || []).map((it) => it.person)]
    .filter((p) => p && /^[a-f0-9]{24}$/i.test(String(p.userId || "")));
  const ids = [...new Set(all.flatMap((d) => refsOf(d).map((p) => String(p.userId))))];
  if (!ids.length) return docs;
  const users = await User.find({ _id: { $in: ids } }).select("fname lname username").lean();
  const byId = new Map(users.map((u) => [String(u._id), fullNameOf(u)]));
  all.forEach((d) => refsOf(d).forEach((p) => {
    const name = byId.get(String(p.userId));
    if (name) p.fullName = name;
  }));
  return docs;
};

/**
 * เติม/ยืนยันชื่อพนักงานของแต่ละรายการจากทะเบียนพนักงาน (ดู item.person ใน models/Expense.js)
 * ⚠️ ชื่อที่ส่งมาพร้อม userId เชื่อไม่ได้ — ใครแก้ request เองก็ใส่ userId ของคน ก. แต่ชื่อคน ข. ได้
 * ✅ userId ที่ไม่มีในระบบ = ถือเป็นคนนอกระบบ (ล้าง userId เหลือแค่ชื่อที่พิมพ์)
 */
const withPersons = async (items) => {
  const ids = [...new Set(items.map((it) => it.person?.userId).filter(Boolean))];
  const users = ids.length ? await User.find({ _id: { $in: ids } }).select("fname lname username").lean() : [];
  // ✅ ชื่อ-นามสกุล — ชื่อในรายการคือ "เงินบรรทัดนี้จ่ายให้ใคร" บนเอกสารการเงิน ต้องระบุตัวคนได้ชัด
  const byId = new Map(users.map((u) => [String(u._id), fullNameOf(u)]));
  return items.map((it) => {
    const id = it.person?.userId;
    if (id && byId.has(id)) return { ...it, person: { userId: id, name: byId.get(id) } };
    return { ...it, person: { userId: "", name: it.person?.name || "" } };
  });
};

const sumItems = (items) => money(items.reduce((s, it) => s + (Number(it.amount) || 0), 0));

const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * ✅ ขอบเขตข้อมูล — จุดเดียวที่ตัดสินว่าใครเห็นใบไหน
 *   • หัวหน้า (viewAllExpenses) เห็นทั้งหมด
 *   • คนอื่นเห็นเฉพาะใบที่ตัวเองเป็น "ผู้เบิก" หรือเป็น "คนออกใบ"
 * ⚠️ fail closed — ไม่เข้าเงื่อนไขไหนเลยต้องได้ผลว่าง ไม่ใช่เห็นทุกใบ
 */
const scopeFor = (req) => {
  if (can(req.user, "viewAllExpenses")) return {};
  const uid = String(req.userId || "");
  return { $or: [{ "requester.userId": uid }, { "createdBy.userId": uid }] };
};

const isOwner = (req, doc) => {
  const uid = String(req.userId || "");
  return String(doc?.requester?.userId || "") === uid || String(doc?.createdBy?.userId || "") === uid;
};

const canSee = (req, doc) => can(req.user, "viewAllExpenses") || isOwner(req, doc);

const EDITABLE = ["pending", "rejected"];
const canEdit = (req, doc) =>
  EDITABLE.includes(doc.status) && (isOwner(req, doc) || can(req.user, "viewAllExpenses"));

/**
 * ⚠️ ตรวจสอบ/อนุมัติใบของตัวเองไม่ได้ — หลักควบคุมภายในพื้นฐานของเอกสารการเงิน
 * ยกเว้นผู้ที่มีสิทธิ์ approveOwnExpense (แอดมิน) ซึ่งไม่มีใครเหนือกว่าให้อนุมัติแทนได้
 * ⚠️ เช็คด้วยสิทธิ์นี้ ไม่ใช่ manageAll — ดูเหตุผลที่ config/roles.js (สิทธิ์ตั้งค่าระบบกับสิทธิ์
 * อนุมัติเงินให้ตัวเองเป็นคนละเรื่องกัน ต้องเปิด/ปิดแยกกันได้)
 */
const blockSelfApproval = (req, doc) =>
  String(doc?.requester?.userId || "") === String(req.userId || "") && !can(req.user, "approveOwnExpense");

/** ผู้ใช้ติ๊กเลือกว่าจะลงลายเซ็นอิเล็กทรอนิกส์ในใบนี้ไหม (ไม่ส่งมา = ใช้ ตามค่าเริ่มต้นเดิม) */
const wantsSignature = (req) => {
  const v = req.body?.useSignature;
  return !(v === false || v === "false" || v === "0" || v === 0);
};

/**
 * ผนึกลายเซ็นของผู้เบิกลงใบ — ✅ เฉพาะตอน "ผู้เบิกเป็นคนกดออก/ส่งใบเอง" และเจ้าตัวเลือกให้ลงนาม
 * ⚠️ แอดมินออกใบแทนคนอื่น ช่องผู้เบิกต้องว่างไว้ให้เซ็นมือ — เจ้าตัวยังไม่ได้แสดงเจตนาลงนาม
 * การเอาลายเซ็นคนอื่นไปแปะเองคือการปลอมลายมือชื่อ ไม่ใช่ความสะดวก
 */
const sealRequester = async (req, doc) => {
  if (!wantsSignature(req)) return;
  if (String(doc.requester?.userId || "") !== String(req.userId)) return;
  const seal = await sealFor(req.userId, { name: doc.requester.name, position: doc.requester.position });
  // ⚠️ set ทีละ path เสมอ — การ spread ทั้งก้อน signatures ของ mongoose ทำให้ path ที่ไม่ได้ใส่
  // กลายเป็น undefined แล้ว cast ไม่ผ่าน (บันทึกใบไม่ได้ทั้งใบ)
  if (seal) doc.set("signatures.requester", seal);
};

const log = (doc, action, detail, me) => {
  doc.activityLog = doc.activityLog || [];
  doc.activityLog.push({ action, detail, userId: me.userId, userName: me.name, timestamp: new Date() });
};

// 💰 (20 ธ.ค. 2569 ERP เฟส 7) อ้างอิงในประวัติแก้ไขรายการเงิน
const moneyRef = (d) => ({ kind: "expense", refId: d._id, refLabel: [d.docNo, d.subject, d.requester?.name].filter(Boolean).join(" · "), url: `/expenses/${d._id}` });

const uploadToCloud = async (file, folder, uploadedBy = "", kind = "other", stage = "") => {
  const originalName = Buffer.from(file.originalname, "latin1").toString("utf8");
  const sanitized = originalName.replace(/[^\w\-.]/g, "_");
  const isImage = ["image/jpeg", "image/png", "image/webp"].includes(file.mimetype);
  const result = await new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        resource_type: isImage ? "image" : "raw",
        folder,
        public_id: `${Date.now()}_${isImage ? sanitized.replace(/\.[^.]+$/, "") : sanitized}`,
        use_filename: false, unique_filename: false, overwrite: true,
      },
      (err, uploaded) => (err ? reject(err) : resolve(uploaded))
    );
    streamifier.createReadStream(file.buffer).pipe(stream);
  });
  return {
    kind: Expense.FILE_KINDS.includes(kind) ? kind : "other",
    // ✅ ขั้นตอนที่แนบ — กำหนดจาก route ที่เรียก ไม่ใช่ค่าจาก client (client ปลอมได้)
    stage: Expense.FILE_STAGES.includes(stage) ? stage : "",
    fileName: originalName,
    fileUrl: result.secure_url,
    fileType: file.mimetype,
    uploadedAt: new Date(),
    uploadedBy,
  };
};

/** ชนิดไฟล์ลำดับที่ i — ฝั่งจอส่งมาเป็น fileKinds[] เรียงตรงกับ files[] (multipart แนบ metadata รายไฟล์ไม่ได้) */
const fileKindAt = (req, i, fallback) => {
  const raw = req.body?.fileKinds;
  const arr = Array.isArray(raw) ? raw : (typeof raw === "string" && raw ? [raw] : []);
  return arr[i] || fallback;
};

/**
 * @param {string} stage  ขั้นตอนที่แนบไฟล์ (ดู FILE_STAGES ใน models/Expense.js)
 * ⚠️ ทุก route ที่รับไฟล์ต้องส่ง stage ของตัวเองเสมอ — ไม่งั้นไฟล์จะไปกองรวมใน "ไม่ระบุขั้นตอน"
 */
const attachUploads = async (req, doc, me, fallbackKind, stage = "") => {
  for (const [i, f] of (req.files || []).entries()) {
    doc.attachments.push(await uploadToCloud(f, `expenses/${doc._id}`, me.name, fileKindAt(req, i, fallbackKind), stage));
  }
};

/**
 * ช่วงงานทั้งหมดของงานเดียวกัน เรียงตามวันที่ — ใช้บอกว่า event นี้เป็น "ช่วงที่เท่าไร จากกี่ช่วง"
 * ✅ 1 document ในปฏิทิน = 1 ช่วงวันที่ (ดูฟอร์มสร้างงาน: ช่วงที่ 1 / ช่วงที่ 2 ...)
 * ⚠️ งานที่ไม่ได้ผูก jobGroupId = งานช่วงเดียว คืน [] เพื่อไม่ต้องยิง query โดยไม่จำเป็น
 */
const rangesOfJob = async (jobGroupId) => {
  if (!jobGroupId) return [];
  return CalendarEvent.find({ jobGroupId })
    .select("_id start end team teamMembers status").sort({ start: 1, _id: 1 }).lean();
};

/**
 * snapshot งานที่ผูก — ตรวจกับของจริงเสมอ ห้ามเชื่อชื่องานที่ client ส่งมา
 *
 * ✅ ผูกกับ "ช่วงงาน" (1 event = 1 ช่วงวันที่) ไม่ใช่ทั้งงาน — ผู้ใช้สั่งให้แยกเบิกเป็นช่วงได้
 * คืน jobKey (กุญแจกันออกใบซ้ำ = ช่วงนี้) และ jobGroupKey (ทั้งงาน) มาด้วย ดู models/Expense.js
 */
/** ข้อมูลสัญญาที่ใช้ทำป้าย "ครั้งที่ 1/4 - 2569-70" — เก็บติดใบไว้ (snapshot) เหมือนชื่องาน */
const contractInfoOf = (ev) => ({
  contractNo: ev?.contractNo || "",
  contractStart: ev?.contractStart || null,
  contractEnd: ev?.contractEnd || null,
  contractYears: Number(ev?.contractYears) || null,
  intervalMonths: Number(ev?.intervalMonths) || null,
});

const resolveJob = async (eventId) => {
  const id = String(eventId || "").trim();
  const empty = { title: "", system: "", company: "", site: "", docNo: "", start: null, end: null, round: "", visitCount: 0, part: 0, partCount: 0 };
  if (!id) return { eventId: "", jobKey: "", jobGroupKey: "", job: empty };
  if (!/^[a-f0-9]{24}$/i.test(id)) return null;
  const ev = await CalendarEvent.findById(id).select("title system company site docNo jobNo start end time visitCount jobGroupId contractNo contractStart contractEnd contractYears intervalMonths").lean();
  if (!ev) return null;

  const ranges = await rangesOfJob(ev.jobGroupId);
  const part = ranges.length > 1 ? ranges.findIndex((r) => String(r._id) === id) + 1 : 0;

  return {
    eventId: id,
    jobKey: id,                              // 1 ช่วง = 1 ใบ
    jobGroupKey: ev.jobGroupId || "",        // ทั้งงาน (ไว้ดูภาพรวม ไม่ได้ใช้กันซ้ำ)
    job: {
      title: ev.title || "", system: ev.system || "", company: ev.company || "", site: ev.site || "",
      docNo: ev.docNo || "", jobNo: ev.jobNo || "", start: ev.start || null, end: ev.end || ev.start || null,
      round: ev.time === undefined || ev.time === null ? "" : String(ev.time), visitCount: Number(ev.visitCount) || 0,
      ...contractInfoOf(ev),
      part: part > 0 ? part : 0, partCount: ranges.length > 1 ? ranges.length : 0,
    },
  };
};

const STATUS_TH = {
  pending: "รออนุมัติ", rejected: "ถูกตีกลับ", approved: "อนุมัติแล้ว รอจ่ายเงิน", paid: "จ่ายแล้ว รอเคลียร์",
  clearing: "ส่งเคลมแล้ว รอตรวจ", cleared: "เคลียร์แล้ว",
};

/**
 * ใบ Advance ที่ "ยังมีผล" ของ **ช่วงงานนี้** (ทุกสถานะยกเว้นยกเลิก) — null = ออกใบใหม่ได้
 *
 * ✅ ขอบเขตคือ "ช่วงเดียว" ไม่ใช่ทั้งงาน (ผู้ใช้สั่งให้แยกเบิกเป็นช่วง) — ช่วงอื่นของงานเดียวกัน
 * ออกใบของตัวเองได้ตามปกติ
 * ⚠️ ใบที่ถูกตีกลับยังนับ — ใบนั้นแก้แล้วส่งใหม่ได้ ถ้าปล่อยให้ออกใบใหม่ซ้อนจะมี 2 ใบของช่วงเดียวกัน
 * ⚠️ ใบเก่า (ออกก่อนแยกช่วง) เก็บ jobKey = jobGroupId ของทั้งงาน จึงเทียบ eventId ควบคู่ไปด้วย —
 * ใบเก่าจะไปชนเฉพาะ "ช่วงที่มันผูกไว้จริง" ช่วงอื่นไม่ถูกล็อกค้างไว้โดยไม่จำเป็น
 */
const findActiveAdvanceForJob = async (linked, excludeId = null) => {
  if (!linked?.eventId) return null;
  const query = {
    kind: "advance",
    status: { $ne: "cancelled" },
    $or: [{ jobKey: linked.eventId }, { eventId: linked.eventId }, { "jobs.eventId": linked.eventId }],
  };
  if (excludeId) query._id = { $ne: excludeId };
  return Expense.findOne(query).select("docNo status total requester createdBy job").lean();
};

/** ทุกงานในรายการ — งานแรกที่มีใบ Advance อยู่แล้ว (null = ออกได้ทุกงาน) */
const findActiveAdvanceForJobs = async (list, excludeId = null) => {
  for (const l of list || []) {
    const adv = await findActiveAdvanceForJob(l, excludeId);
    if (adv) return { adv, linked: l };
  }
  return null;
};

/**
 * ✅ (24 ต.ค. 2569 ผู้ใช้: "ใบเบิก/เคลมทุกใบ อ้างอิงงานได้หลายงานพร้อมกัน")
 * อ่านรายการงานจากฟอร์ม (eventIds อาร์เรย์/JSON/คั่นจุลภาค · หรือ eventId เดี่ยวแบบเดิม) → snapshot ทุกงาน
 * @returns {Promise<{linked, list, jobs}|{error}>} linked = งานแรก (งานหลักของใบ) · jobs = snapshot ไว้เก็บในใบ
 */
const MAX_JOBS = 20;
const resolveJobList = async (body) => {
  let ids = body?.eventIds !== undefined ? body.eventIds : body?.eventId;
  if (typeof ids === "string") {
    try { ids = ids.trim().startsWith("[") ? JSON.parse(ids) : ids.split(","); } catch { ids = []; }
  }
  ids = [...new Set((Array.isArray(ids) ? ids : [ids]).map((x) => String(x || "").trim()).filter(Boolean))].slice(0, MAX_JOBS);
  if (!ids.length) {
    const none = await resolveJob("");
    return { linked: none, list: [], jobs: [] };
  }
  const list = await Promise.all(ids.map((id) => resolveJob(id)));
  if (list.some((x) => !x)) return { error: "ไม่พบงานที่เลือกบางงาน — อาจถูกลบไปแล้ว กรุณาเลือกใหม่" };
  const jobs = list.map((x) => ({ eventId: x.eventId, jobKey: x.jobKey, jobGroupKey: x.jobGroupKey || "", ...x.job }));
  return { linked: list[0], list, jobs };
};


const duplicateAdvanceMessage = (adv) => {
  const part = adv.job?.part && adv.job?.partCount ? `ช่วงที่ ${adv.job.part}/${adv.job.partCount} ของ` : "";
  return `${part}งานนี้มีใบเบิก Advance แล้ว (${adv.docNo} · ${STATUS_TH[adv.status] || adv.status}`
    + `${adv.requester?.name ? ` · ${adv.requester.name}` : ""}) — 1 ช่วงงานออกได้ 1 ใบ`
    + " (ช่วงวันที่อื่นของงานเดียวกันยังเบิกแยกได้)";
};

/** ชนล็อก unique ของ activeAdvanceJob = มีคนออกใบ Advance ของงานเดียวกันไปพร้อมกันเสี้ยววินาทีก่อน */
const isAdvanceLockConflict = (err) => err?.code === 11000 && Boolean(err?.keyPattern?.activeAdvanceJob);

const jobLabel = (doc) => [doc.job?.title, doc.job?.site].filter(Boolean).join(" · ");

/** แจ้งเตือนเฉพาะคน (ตัดคนที่เป็นผู้กระทำออกเสมอ — ไม่ต้องแจ้งตัวเองว่าตัวเองเพิ่งกดอะไร) */
const notifyUsers = (ids, me, payload) => {
  const targets = [...new Set((ids || []).filter(Boolean).map(String))].filter((id) => id !== me.userId);
  if (!targets.length) return;
  sendPushToUsers(targets, payload).catch((e) => console.error("push expense:", e.message));
};

const ownersOf = (doc) => [doc.requester?.userId, doc.createdBy?.userId];
const urlOf = (doc) => `/expenses/${doc._id}`;

/**
 * ══ สายอนุมัติ 4 ขั้น ═══════════════════════════════════════════════════════
 * ✅ ผู้ใช้สั่ง: ส่งขอเบิก → ตรวจสอบ → อนุมัติ → อนุมัติเบิกจ่าย และแจ้งเตือน "เฉพาะคนที่ต้องทำขั้นถัดไป"
 * ⚠️ ผู้รับแจ้งเตือนของแต่ละขั้น = role ที่มีสิทธิ์ของขั้นนั้นใน config/roles.js (อ่านจากตารางเดียวกับที่
 * route ใช้ตัดสินสิทธิ์) — ไม่เขียนรายชื่อ role ซ้ำที่นี่ ไม่งั้นวันหนึ่งคนที่ได้แจ้งเตือนกับคนที่กดได้จะไม่ตรงกัน
 */
/**
 * ⚠️ นับเป็น 3 ส่วน — "ตรวจสอบ" กับ "อนุมัติ" เป็นส่วนที่ 2 ด้วยกันทั้งคู่ (คนละมือ คนละสถานะเหมือนเดิม)
 * ผู้ใช้สั่งให้เอกสารและการนับขั้นเหลือ 3 ส่วน แต่ "แอดมินตรวจสอบ แล้วส่งให้ผู้จัดการอนุมัติ" ยังเหมือนเดิม
 */
const TOTAL_STEPS = 3;
const STEP = {
  review: { no: 2, cap: "reviewExpense", label: "ตรวจสอบ" },
  approve: { no: 2, cap: "approveExpense", label: "อนุมัติ" },
  disburse: { no: 3, cap: "disburseExpense", label: "อนุมัติเบิกจ่าย" },
};
/** ใบในสถานะนี้กำลังรอขั้นไหน */
const STEP_OF_STATUS = { pending: "review", reviewed: "approve", approved: "disburse" };
const PROCESS_CAPS = Object.values(STEP).map((s) => s.cap);

/** ชื่อ role ที่ทำขั้นนั้นได้ — ใช้ในข้อความตอบกลับ ("ขั้นนี้เป็นของ ผู้จัดการแผนกช่าง / กรรมการผู้จัดการ") */
const stepOwnersLabel = (step) => (CAPABILITIES[STEP[step].cap] || []).map((r) => rankLabelOf(r)).filter(Boolean).join(" / ");

/** มีสิทธิ์ดำเนินการใบเบิกขั้นใดขั้นหนึ่งไหม (ตรวจสอบ / อนุมัติ / อนุมัติเบิกจ่าย) */
const isProcessor = (req) => PROCESS_CAPS.some((cap) => can(req.user, cap));

/** ทำขั้นที่ใบนี้กำลังรออยู่ได้ไหม */
const canActOnCurrentStep = (req, doc) => {
  const step = STEP_OF_STATUS[doc?.status];
  return Boolean(step) && can(req.user, STEP[step].cap);
};

/** ชื่อ-นามสกุลของคนในใบ (ฟิลด์ในใบเก็บชื่อต้นอย่างเดียว) — ยิงรายชื่อครั้งเดียวต่อข้อความ */
const fullNamesOf = async (refs) => {
  const ids = refs.map((p) => String(p?.userId || "")).filter((id) => /^[a-f0-9]{24}$/i.test(id));
  const users = ids.length ? await User.find({ _id: { $in: ids } }).select("fname lname username").lean() : [];
  const byId = new Map(users.map((u) => [String(u._id), fullNameOf(u)]));
  return refs.map((p) => byId.get(String(p?.userId || "")) || p?.name || "");
};

/** ใบค่าจ้างผู้รับเหมา: ใคร · งวดไหน · ค่าจ้าง → หัก → สุทธิ */
const contractorLineOf = (doc) => {
  const d = doc.deductions || {};
  const inst = doc.installment?.no ? ` งวดที่ ${doc.installment.no}${doc.installment.total ? `/${doc.installment.total}` : ""}` : "";
  const cuts = [
    d.vat ? `VAT ${fullBaht(d.vat)}` : "",
    d.wht ? `หัก ณ ที่จ่าย ${d.whtRate}% ${fullBaht(d.wht)}` : "",
    d.deposit ? `หักมัดจำ ${fullBaht(d.deposit)}` : "",
  ].filter(Boolean).join(" · ");
  return `ผู้รับเหมา ${doc.contractor?.name || "-"}${inst} · ค่าจ้าง ${fullBaht(doc.total)}${cuts ? `\n${cuts}` : ""}\nจ่ายสุทธิ ${fullBaht(doc.difference)}`;
};

/** ยอดเงินของใบ เขียนให้อ่านแล้วรู้ทันทีว่าเงินไหลไปทางไหน */
const moneyLineOf = (doc) => {
  if (doc.kind === "advance") return `ขอเบิกเงินล่วงหน้า ${fullBaht(doc.total)}`;
  if (isReimburse(doc)) return `ขอเบิกคืนค่าสำรองจ่าย ${fullBaht(doc.total)}`;
  if (isContractor(doc)) return contractorLineOf(doc);
  const diff = money(doc.total - (doc.advance?.total || 0));
  const base = `เคลียร์ ${doc.advance?.docNo || "Advance"} · ใช้จริง ${fullBaht(doc.total)} จากที่เบิก ${fullBaht(doc.advance?.total || 0)}`;
  if (diff > 0) return `${base}\nบริษัทต้องจ่ายเพิ่มให้พนักงาน ${fullBaht(diff)}`;
  if (diff < 0) return `${base}\nพนักงานต้องคืนเงินบริษัท ${fullBaht(-diff)}`;
  return `${base}\nใช้พอดี ไม่มีส่วนต่าง`;
};

/** สิ่งที่ผู้อนุมัติเบิกจ่ายต้องทำ (ขั้น 4) */
const disburseLineOf = (doc) => {
  if (doc.kind === "advance") return `จ่ายเงิน Advance ให้พนักงาน ${fullBaht(doc.total)}`;
  if (isReimburse(doc)) return `จ่ายคืนค่าสำรองจ่ายให้พนักงาน ${fullBaht(doc.difference)}`;
  if (isContractor(doc)) return `จ่ายค่าจ้างผู้รับเหมา ${doc.contractor?.name || ""} สุทธิ ${fullBaht(doc.difference)}`;
  return doc.difference > 0
    ? `จ่ายส่วนต่างเพิ่มให้พนักงาน ${fullBaht(doc.difference)} (อ้าง ${doc.advance?.docNo || "Advance"})`
    : `รับเงินคืนจากพนักงาน ${fullBaht(-doc.difference)} (อ้าง ${doc.advance?.docNo || "Advance"})`;
};

const STEP_HEAD = {
  review: "📝 รอตรวจสอบ",
  approve: "🔎 รออนุมัติ",
  disburse: "✍️ รออนุมัติเบิกจ่าย",
};

const STEP_ASK = {
  review: "กรุณาตรวจสอบรายการและหลักฐานประกอบ",
  approve: "กรุณาพิจารณาอนุมัติ",
  disburse: "กรุณาอนุมัติเบิกจ่ายและบันทึกการจ่ายเงิน",
};

/** ส่งแจ้งเตือนหาทุกคนที่มีสิทธิ์ของขั้นนั้น (ยกเว้นคนที่เพิ่งกดเอง) */
const notifyCapable = async (cap, me, payload) => {
  try {
    // ✅ ใช้ "ตารางที่ใช้จริง" ไม่ใช่ค่าเริ่มต้น — ติ๊กสิทธิ์ให้ Rank ไหน คนนั้นต้องได้รับแจ้งเตือนด้วย
    const ranks = effectiveCapabilities()[cap] || CAPABILITIES[cap] || [];
    const users = await User.find(rankFilter(ranks)).select("_id").lean();
    notifyUsers(users.map((u) => String(u._id)), me, payload);
  } catch (e) {
    console.error(`push expense ${cap}:`, e.message);
  }
};

/**
 * แจ้งเตือน "ถึงคิวขั้นถัดไป" — ข้อความรูปแบบเดียวกันทุกขั้น อ่านบนจอล็อกแล้วตัดสินใจได้เลย:
 *   หัวเรื่อง : <ไอคอน> <สิ่งที่รอ> · <ชนิดใบ>
 *   บรรทัด   : เลขที่ใบ · ผู้เบิก / เรื่อง · งาน / ยอดเงินและทิศทางเงิน / ขั้นที่ x จาก 4 · ใครทำขั้นก่อนหน้า
 * @param {"review"|"approve"|"disburse"} step  ขั้นที่ "รอ" ให้ผู้รับทำ
 * @param {{ lead?: string, prevBy?: string }} opt  lead = ป้ายต่อท้ายหัวเรื่อง · prevBy = ใครทำขั้นก่อนหน้า
 */
const notifyNextStep = async (step, doc, me, { lead = "", prevBy = "" } = {}) => {
  try {
    const [requesterName] = await fullNamesOf([doc.requester]);
    const ask = step === "disburse" && doc.kind === "claim" && !isStandalone(doc) && doc.difference < 0
      ? "กรุณายืนยันการรับเงินคืนและบันทึกหลักฐาน"
      : STEP_ASK[step];
    const body = [
      `${doc.docNo} · ผู้เบิก ${requesterName}`,
      [doc.subject, jobLabel(doc)].filter(Boolean).join(" · "),
      step === "disburse" ? disburseLineOf(doc) : moneyLineOf(doc),
      `ขั้นที่ ${STEP[step].no}/${TOTAL_STEPS} ${STEP[step].label}${prevBy ? ` · ${prevBy}` : ""}`,
      ask,
    ].filter(Boolean).join("\n");
    notifyCapable(STEP[step].cap, me, {
      title: `${STEP_HEAD[step]} · ${labelOf(doc)}${lead ? ` (${lead})` : ""}`,
      body,
      url: urlOf(doc),
      tag: `expense-${doc._id}`,
      renotify: true,
    });
  } catch (e) {
    console.error("push expense next step:", e.message);
  }
};

/**
 * กำหนดเคลียร์ Advance เริ่มต้น (วัน)
 * ✅ ตั้งค่าได้เองจากหน้าตั้งค่าองค์กรแล้ว (models/OrgSetting.js) — ค่าตรงนี้เป็นตัวสำรองเมื่ออ่านค่าไม่ได้
 */
const DEFAULT_CLEAR_DAYS = 7;
const clearDays = async () => {
  try {
    return (await OrgSetting.current())?.advanceClearDays || DEFAULT_CLEAR_DAYS;
  } catch {
    return DEFAULT_CLEAR_DAYS;
  }
};


/**
 * ══ ใบเบิกค่าจ้างผู้รับเหมา (claimType = "contractor") ══════════════════════
 * ✅ ผู้ใช้สั่ง (28 ก.ย. 2569): "เพิ่มระบบเบิกเงินผู้รับเหมาให้สมบูรณ์มืออาชีพ" · "ใบนี้ไม่มี advance คือเบิกค่าแรงเลย"
 *   ผู้กรอก = พนักงานกรอกแทน · สายอนุมัติเดียวกับใบเบิก · หัก ณ ที่จ่าย + หักเงินมัดจำ/เบิกล่วงหน้า · ผูกงาน + งวดงาน
 * ⚠️ ยอดทุกตัวคำนวณที่นี่ ไม่เชื่อค่าจาก client (เหตุผลเดียวกับรายการในใบ)
 */
/**
 * หลายช่วงงานของ "งานเดียวกัน" สำหรับใบค่าจ้างผู้รับเหมา (ผู้ใช้สั่ง: "งานงวดให้เบิกหลายช่วงได้")
 * @param {string|string[]} raw  eventIds (อาร์เรย์ / JSON / คั่นด้วยจุลภาค)
 * @returns {Promise<{linked, ranges}|{error}>} linked = snapshot แบบ resolveJob โดย job.start/end คลุมทุกช่วง
 * ⚠️ ห้ามปนงานคนละงาน — ยอดสะสมตามสัญญาคิดต่องาน ถ้าปนจะนับยอดผิดงาน
 */
const MAX_RANGES = 40;
const resolveJobRanges = async (raw) => {
  let ids = raw;
  if (typeof ids === "string") {
    try { ids = ids.trim().startsWith("[") ? JSON.parse(ids) : ids.split(","); } catch { ids = []; }
  }
  ids = [...new Set((Array.isArray(ids) ? ids : []).map((x) => String(x || "").trim()).filter(Boolean))].slice(0, MAX_RANGES);
  if (!ids.length) {
    const none = await resolveJob("");
    return { linked: none, ranges: [] };
  }
  const all = await Promise.all(ids.map((id) => resolveJob(id)));
  if (all.some((x) => !x)) return { error: "ไม่พบช่วงงานที่เลือกบางช่วง — อาจถูกลบไปแล้ว กรุณาเลือกใหม่" };
  if (all.length > 1) {
    const group = all[0].jobGroupKey;
    if (!group || all.some((x) => x.jobGroupKey !== group)) {
      return { error: "เลือกได้หลายช่วงเฉพาะช่วงวันที่ของงานเดียวกันเท่านั้น" };
    }
  }
  const t = (d) => (d ? new Date(d).getTime() : 0);
  all.sort((a, b) => t(a.job.start) - t(b.job.start));
  const first = all[0];
  const ends = all.map((x) => t(x.job.end || x.job.start)).filter(Boolean);
  const linked = {
    ...first,
    job: {
      ...first.job,
      end: ends.length ? new Date(Math.max(...ends)) : first.job.end,
      // หลายช่วง = ไม่ใช่ "ช่วงที่ n" ช่วงเดียวอีกต่อไป (รายละเอียดอยู่ใน jobRanges)
      part: all.length > 1 ? 0 : first.job.part,
    },
  };
  const ranges = all.map((x) => ({ eventId: x.eventId, start: x.job.start, end: x.job.end, part: x.job.part || 0 }));
  return { linked, ranges };
};


const VAT_RATES = [0, 7];
const MAX_WHT_RATE = 15;

/** อ่านข้อมูลผู้รับเหมาจากฟอร์ม @returns {{contractor}|{error}} */
const readContractor = (body) => {
  const name = String(body?.contractorName || "").trim().slice(0, 150);
  if (!name) return { error: "กรุณาระบุชื่อผู้รับเหมา" };
  const taxId = digitsOnly(body?.contractorTaxId).slice(0, 13);
  if (taxId && taxId.length !== 13) return { error: "เลขประจำตัวผู้เสียภาษีต้องมี 13 หลัก" };
  return {
    contractor: {
      name,
      taxId,
      phone: String(body?.contractorPhone || "").trim().slice(0, 40),
      address: String(body?.contractorAddress || "").trim().slice(0, 300),
      isCompany: body?.contractorIsCompany === true || body?.contractorIsCompany === "true",
    },
  };
};

/**
 * ยอดของใบค่าจ้าง
 *   VAT = ค่าจ้าง × อัตรา · หัก ณ ที่จ่าย = ค่าจ้าง (ก่อน VAT) × อัตรา · สุทธิ = ค่าจ้าง + VAT − หัก ณ ที่จ่าย − มัดจำ
 * ⚠️ หัก ณ ที่จ่ายคิดจากยอดก่อน VAT เสมอ (หลักของกรมสรรพากร) — คิดรวม VAT = หักเกินผู้รับเหมา
 * @returns {{deductions, net}|{error}}
 */
const contractorMoney = (gross, raw = {}) => {
  const vatRate = VAT_RATES.includes(Number(raw.vatRate)) ? Number(raw.vatRate) : 0;
  const whtRate = Math.round(Math.min(Math.max(Number(raw.whtRate) || 0, 0), MAX_WHT_RATE) * 100) / 100;
  const deposit = money(Math.max(Number(raw.deposit) || 0, 0));
  const vat = money(gross * vatRate / 100);
  const wht = money(gross * whtRate / 100);
  const net = money(gross + vat - wht - deposit);
  if (net < 0) return { error: "ยอดหักมัดจำ/เบิกล่วงหน้ามากกว่ายอดที่ต้องจ่าย — กรุณาตรวจสอบตัวเลขอีกครั้ง" };
  return { deductions: { vatRate, vat, whtRate, wht, deposit }, net };
};

/** อ่านงวดงาน + มูลค่าสัญญา @returns {{installment, contractValue}|{error}} */
const readInstallment = (body) => {
  const no = Math.max(Math.floor(Number(body?.installmentNo) || 0), 0);
  const total = Math.max(Math.floor(Number(body?.installmentTotal) || 0), 0);
  if (no > 99 || total > 99) return { error: "งวดงานต้องไม่เกิน 99 งวด" };
  if (no && total && no > total) return { error: `งวดที่ ${no} มากกว่าจำนวนงวดทั้งหมด (${total} งวด)` };
  const contractValue = money(Math.min(Math.max(Number(body?.contractValue) || 0, 0), 1_000_000_000));
  return { installment: { no, total }, contractValue };
};

/**
 * บัญชีรับเงินของผู้รับเหมา — กรอกเอง (ผู้รับเหมาไม่มีบัญชีในทะเบียนพนักงาน)
 * ⚠️ ตรวจเลขบัญชีกับรูปแบบของธนาคารเสมอ (config/banks.js) — โอนผิดบัญชีคือเงินหาย
 * ไม่ระบุธนาคาร = จ่ายเป็นเงินสด/เช็ค
 */
const readContractorPayTo = (body) => {
  const bankCode = String(body?.payBankCode || "").trim().toUpperCase();
  if (!bankCode) return { payTo: { ...EMPTY_PAY_TO } };
  const accountNo = digitsOnly(body?.payAccountNo);
  const invalid = validateAccount(bankCode, accountNo);
  if (invalid) return { error: invalid };
  const accountName = String(body?.payAccountName || "").trim().slice(0, 120);
  if (!accountName) return { error: "กรุณากรอกชื่อบัญชีของผู้รับเหมา" };
  return { payTo: { accountId: "", bankCode, bankName: bankByCode(bankCode)?.name || bankCode, accountNo, accountName } };
};

/**
 * ใบค่าจ้างของ "ผู้รับเหมาคนเดียวกัน ในงานเดียวกัน" — ใช้แสดงยอดเบิกสะสมทุกงวด
 * ✅ งานเดียวกัน = jobGroupKey เดียวกัน (งานหลายช่วง) หรือ eventId เดียวกัน (งานช่วงเดียว)
 * ⚠️ ไม่นับใบที่ยกเลิก · ใบที่ถูกตีกลับยังนับ (จะแก้ส่งใหม่ในใบเดิม)
 */
const contractorHistoryOf = async ({ eventId, jobGroupKey, name, excludeId }) => {
  const nm = String(name || "").trim();
  if (!nm || (!eventId && !jobGroupKey)) return [];
  const query = {
    kind: "claim", claimType: "contractor", status: { $ne: "cancelled" },
    "contractor.name": new RegExp(`^${escapeRegex(nm)}$`, "i"),
    ...(jobGroupKey ? { jobGroupKey } : { eventId }),
  };
  if (excludeId) query._id = { $ne: excludeId };
  const rows = await Expense.find(query)
    .select("docNo status docDate installment contractValue total difference deductions payment.at")
    .sort({ "installment.no": 1, docDate: 1, createdAt: 1 })
    .lean();
  return rows.map((r) => ({
    _id: r._id, docNo: r.docNo, status: r.status, docDate: r.docDate, installment: r.installment,
    contractValue: r.contractValue, total: r.total, net: r.difference, deductions: r.deductions, paidAt: r.payment?.at || null,
  }));
};

// ══ path ตายตัว (ต้องมาก่อน /:id) ══════════════════════════════════════════

/** ตัวเลขสรุปบนหัวหน้า — ใช้ทำ badge และการ์ดสรุป */
router.get("/summary", verifyToken, async (req, res) => {
  try {
    const scope = scopeFor(req);
    const now = new Date();
    // ✅ ใบของฉันที่ถูกตีกลับ — ใช้ทำป้ายตัวเลขบนเมนู "ใบ Advance"/"ใบเคลม" (งานที่ "ฉัน" ต้องแก้)
    // ⚠️ ต้องอิงตัวผู้ใช้เสมอ ไม่ใช่ scope ตามสิทธิ์ — หัวหน้าเห็นใบตีกลับของทุกคนใน scope แต่ใบที่
    // *เขา* ต้องแก้มีแค่ของตัวเอง ป้ายที่นับของคนอื่นด้วยจะกดเข้าไปแล้วไม่มีอะไรให้ทำ
    const mine = { $or: [{ "requester.userId": String(req.userId || "") }, { "createdBy.userId": String(req.userId || "") }] };
    const [pending, reviewing, toPay, awaitingClaim, overdueClear, toSettle, outstanding, advanceRejectedMine, claimRejectedMine] = await Promise.all([
      Expense.countDocuments({ ...scope, status: "pending" }),
      // ✅ ผ่านตรวจสอบแล้ว รออนุมัติขั้นสุดท้าย — แยกตัวเลขให้เห็นว่าใบค้างอยู่ที่ขั้นไหน
      Expense.countDocuments({ ...scope, status: "reviewed" }),
      Expense.countDocuments({ ...scope, kind: "advance", status: "approved" }),
      Expense.countDocuments({ ...scope, kind: "advance", status: "paid" }),
      Expense.countDocuments({ ...scope, kind: "advance", status: "paid", dueClearAt: { $lt: now } }),
      Expense.countDocuments({ ...scope, kind: "claim", status: "approved" }),
      Expense.aggregate([
        { $match: { ...scope, kind: "advance", status: { $in: ["paid", "clearing"] } } },
        { $group: { _id: null, total: { $sum: "$total" } } },
      ]),
      Expense.countDocuments({ ...mine, kind: "advance", status: "rejected" }),
      Expense.countDocuments({ ...mine, kind: "claim", claimType: { $ne: "contractor" }, status: "rejected" }),
    ]);
    // ✅ หน้าใบค่าจ้างผู้รับเหมา — ตัวเลขของหน้าตัวเอง + ป้ายเมนู (ใบของฉันที่ถูกตีกลับ)
    const ctr = { kind: "claim", claimType: "contractor" };
    const [ctrPending, ctrReviewing, ctrToPay, ctrRejectedMine, ctrPaidAgg] = await Promise.all([
      Expense.countDocuments({ ...scope, ...ctr, status: "pending" }),
      Expense.countDocuments({ ...scope, ...ctr, status: "reviewed" }),
      Expense.countDocuments({ ...scope, ...ctr, status: "approved" }),
      Expense.countDocuments({ ...mine, ...ctr, status: "rejected" }),
      Expense.aggregate([
        { $match: { ...scope, ...ctr, status: "approved" } },
        { $group: { _id: null, total: { $sum: "$difference" } } },
      ]),
    ]);
    /**
     * ✅ ตัวเลขสำหรับ "ป้ายแจ้งเตือน" — ต้องนับเฉพาะใบที่ผู้ใช้คนนี้กดทำรายการได้จริง (ผู้ใช้แจ้งว่าป้ายแปลก)
     * ⚠️ คนละชุดกับตัวเลขบนการ์ดสรุปของหน้า (pending/reviewing ด้านบน) ซึ่งเป็นภาพรวมของขอบเขตที่มองเห็น
     *   • inboxPending   : รอตรวจสอบ — เฉพาะคนที่ตรวจสอบได้ และไม่นับใบตัวเองถ้าตรวจใบตัวเองไม่ได้
     *   • inboxReviewing : รออนุมัติ — เฉพาะคนที่อนุมัติได้ ไม่นับใบที่ตัวเองตรวจไปแล้ว (ถ้าอนุมัติต่อเองไม่ได้)
     *     และไม่นับใบตัวเอง (ถ้าอนุมัติใบตัวเองไม่ได้) — กฎเดียวกับ route /review และ /approve เป๊ะ
     *   • awaitingClaimMine : ใบ Advance "ของฉัน" ที่รับเงินแล้วยังไม่เคลียร์ (ไม่ใช่ของทั้งบริษัท)
     */
    const uid = String(req.userId || "");
    const notMine = can(req.user, "approveOwnExpense") ? {} : { "requester.userId": { $ne: uid } };
    const [inboxPending, inboxReviewing, inboxDisburse, awaitingClaimMine] = await Promise.all([
      can(req.user, "reviewExpense") ? Expense.countDocuments({ ...scope, ...notMine, status: "pending" }) : 0,
      can(req.user, "approveExpense")
        ? Expense.countDocuments({
          ...scope,
          ...notMine,
          status: "reviewed",
          ...(can(req.user, "approveOwnReview") ? {} : { "reviewedBy.userId": { $ne: uid } }),
        })
        : 0,
      // ✅ ขั้น 4 — อนุมัติเบิกจ่าย (Advance รอจ่ายเงิน + ใบเคลม/สำรองจ่ายรอปิดส่วนต่าง) เฉพาะผู้มีสิทธิ์ขั้นนี้
      can(req.user, "disburseExpense") ? Expense.countDocuments({ ...scope, ...notMine, status: "approved" }) : 0,
      Expense.countDocuments({ "requester.userId": uid, kind: "advance", status: "paid" }),
    ]);

    // ✅ ใบของฉันที่รอคนอื่น (ตรวจสอบ/อนุมัติ/จ่ายเงิน) — แถว "รอใคร" ในศูนย์งาน
    const waitingRows = await waitingMine(Expense, uid, ["pending", "reviewed", "approved"], { kind: "$kind", claimType: "$claimType" }, { capOf: (r) => WAIT_CAP.expense[r.status] });
    res.json({
      pending, reviewing, toPay, awaitingClaim, overdueClear, toSettle,
      inboxPending, inboxReviewing, inboxDisburse, awaitingClaimMine,
      waitingMine: waitingRows.map(({ claimType, ...r }) => ({ ...r, kind: r.kind === "claim" && claimType === "contractor" ? "contractor" : r.kind })),
      advanceRejectedMine, claimRejectedMine,
      outstandingAmount: money(outstanding[0]?.total || 0),
      contractor: {
        pending: ctrPending, reviewing: ctrReviewing, toPay: ctrToPay, rejectedMine: ctrRejectedMine,
        toPayAmount: money(ctrPaidAgg[0]?.total || 0),
      },
    });
  } catch (err) {
    console.error("❌ สรุปใบเบิกไม่สำเร็จ:", err);
    res.status(500).json({ message: "ดึงสรุปไม่สำเร็จ" });
  }
});

/**
 * ข้อมูลรายงานย้อนหลัง — ใบ Advance ในช่วงเวลา พร้อมใบเคลมที่ผูกอยู่
 * ✅ รายงานยึด "ใบ Advance" เป็นแกน: ตั้งเบิก → จ่ายจริง → ใช้จริง → ส่วนต่าง อยู่แถวเดียวกันเสมอ
 * ถ้ากรองใบเคลมด้วยวันที่ของใบเคลมเอง ใบ Advance ปลายเดือนที่เคลียร์ต้นเดือนถัดไปจะถูกนับคนละช่วง
 * แล้วยอดคงค้างของทั้งสองเดือนผิดทั้งคู่
 * ⚠️ การสรุปยอดทำฝั่งหน้าจอ (buildExpenseReport) เพื่อให้เปลี่ยนตัวกรองได้ทันทีโดยไม่ต้องยิงใหม่
 */
router.get("/report", verifyToken, async (req, res) => {
  try {
    const query = { ...scopeFor(req), kind: "advance", status: { $ne: "cancelled" } };
    const from = parseDay(req.query.from);
    const to = parseDay(req.query.to);
    if (from || to) {
      query.docDate = {};
      if (from) query.docDate.$gte = new Date(from.getTime() - 12 * 3600 * 1000);
      if (to) query.docDate.$lte = new Date(to.getTime() + 12 * 3600 * 1000 - 1);
    }
    if (req.query.userId && can(req.user, "viewAllExpenses")) query["requester.userId"] = String(req.query.userId);
    // ✅ ใบสำรองจ่าย (ไม่มี Advance) เป็นเงินที่บริษัทจ่ายจริงเหมือนกัน ต้องอยู่ในรายงานด้วย ไม่งั้นยอด
    // ค่าใช้จ่ายรวมของเดือนจะขาดไปเงียบๆ — แยกเป็นคนละก้อนเพราะไม่มี "ตั้งเบิก/ส่วนต่าง" ให้เทียบ
    // ⚠️ ก้อนนี้กรองด้วยวันที่ของใบตัวเอง (ต่างจากใบเคลมที่ยึดวันของใบ Advance) เพราะเป็นใบตั้งต้นในตัวเอง

    const advances = await Expense.find(query)
      .select("-activityLog -attachments")
      .sort({ docDate: -1, createdAt: -1 })
      .lean();
    const ids = advances.map((a) => String(a._id));
    const claims = ids.length
      ? await Expense.find({ kind: "claim", advanceId: { $in: ids }, status: { $nin: ["cancelled"] } })
          .select("-activityLog -attachments")
          .sort({ createdAt: -1 })
          .lean()
      : [];
    // ใบเคลมที่ยังมีผลต่อใบ Advance = ใบล่าสุดที่ไม่ถูกยกเลิก (ใบที่ถูกตีกลับยังนับเป็น "กำลังเคลียร์")
    const claimByAdvance = new Map();
    claims.forEach((c) => { if (!claimByAdvance.has(c.advanceId)) claimByAdvance.set(c.advanceId, c); });
    const reimbursements = await Expense.find({ ...query, kind: "claim", claimType: "reimburse" })
      .select("-activityLog -attachments")
      .sort({ docDate: -1, createdAt: -1 })
      .lean();
    // ✅ ใบค่าจ้างผู้รับเหมา — เงินที่บริษัทจ่ายจริงอีกก้อน ต้องอยู่ในรายงานด้วย (แยกก้อนเพราะมีหัก ณ ที่จ่าย/มัดจำ)
    const contractors = await Expense.find({ ...query, kind: "claim", claimType: "contractor" })
      .select("-activityLog -attachments")
      .sort({ docDate: -1, createdAt: -1 })
      .lean();
    // ✅ เติมชื่อ-นามสกุลให้ครบเหมือนหน้าอื่น — รายงาน/ไฟล์ Excel ต้องไม่โชว์ชื่อต้นอย่างเดียว
    const rows = advances.map((a) => ({ ...a, claim: claimByAdvance.get(String(a._id)) || null }));
    /**
     * ✅ (11 พ.ย. 2569 ผู้ใช้: "ยอดเคลม/สำรองจ่ายอิงยอด Advance ไหม ใบข้ามเดือนจะเช็คยอดเดือนให้ถูกต้อง")
     *    carryIn = ใบเคลมที่ "ลงวันที่ในช่วงนี้" แต่ใบ Advance อยู่ก่อนช่วง (เบิก ต.ค. · เคลม พ.ย.)
     *    หน้ารายงานโหมด "นับตามวันที่ใบเคลม" ใช้ก้อนนี้ให้ยอดใช้จริงของเดือนครบ · โหมด "ตามวันที่ใบ Advance" ไม่ใช้
     */
    let carryIn = [];
    if (query.docDate) {
      const inRangeIds = new Set(ids);
      const lateClaims = await Expense.find({
        ...scopeFor(req), kind: "claim", advanceId: { $exists: true, $nin: [null, "", ...ids] },
        claimType: { $nin: ["reimburse", "contractor"] }, status: { $ne: "cancelled" }, docDate: query.docDate,
        ...(query["requester.userId"] ? { "requester.userId": query["requester.userId"] } : {}),
      }).select("-activityLog -attachments").sort({ createdAt: -1 }).lean();
      const advIds = [...new Set(lateClaims.map((c) => String(c.advanceId)).filter((id) => !inRangeIds.has(id)))];
      if (advIds.length) {
        const olderAdvances = await Expense.find({ _id: { $in: advIds }, kind: "advance", status: { $ne: "cancelled" } })
          .select("-activityLog -attachments").lean();
        const latestByAdv = new Map();
        lateClaims.forEach((c) => { if (!latestByAdv.has(String(c.advanceId))) latestByAdv.set(String(c.advanceId), c); });
        carryIn = olderAdvances.map((a) => ({ ...a, claim: latestByAdv.get(String(a._id)) || null })).filter((a) => a.claim);
      }
    }
    await withFullNames([...rows, ...rows.map((r) => r.claim).filter(Boolean), ...carryIn, ...carryIn.map((r) => r.claim), ...reimbursements, ...contractors]);
    res.json({ advances: rows, carryIn, reimbursements, contractors });
  } catch (err) {
    console.error("❌ ดึงรายงานการเบิกไม่สำเร็จ:", err);
    res.status(500).json({ message: "ดึงรายงานไม่สำเร็จ" });
  }
});

/** รายชื่อคนที่เบิกแทนได้ — เฉพาะหัวหน้า */
router.get("/people", verifyToken, async (req, res) => {
  try {
    // ✅ ทุกคนที่ออกใบเบิกได้ ดึงรายชื่อได้ — หัวหน้างานใช้เลือกพนักงานในแต่ละรายการ (เบิกเบี้ยเลี้ยงให้ลูกทีม)
    // ⚠️ การ "เปลี่ยนผู้เบิกเป็นคนอื่น" ยังจำกัดเฉพาะแอดมิน/ผู้จัดการเหมือนเดิม — ตรวจที่ POST/PUT ไม่ใช่ที่นี่
    if (!can(req.user, "viewAllExpenses") && !can(req.user, "requestExpense")) {
      return res.status(403).json({ message: "คุณไม่มีสิทธิ์ใช้งานระบบเบิก" });
    }
    const users = await User.find({}).select("fname lname username rank role jobTitle imageUrl").sort({ fname: 1 }).lean();
    res.json({
      users: users.map((u) => ({
        userId: String(u._id),
        name: personName(u),
        fullName: [u.fname, u.lname].filter(Boolean).join(" ") || u.username,
        role: normalizeRank(u),   // Rank — หน้าจอเอาไปแสดงเป็นตำแหน่งของคนนั้น
        position: positionOf(u),
        imageUrl: u.imageUrl || "",
      })),
    });
  } catch (err) {
    console.error("❌ ดึงรายชื่อผู้เบิกไม่สำเร็จ:", err);
    res.status(500).json({ message: "ดึงรายชื่อไม่สำเร็จ" });
  }
});

/**
 * ค้นหางานเพื่อผูกกับใบเบิก
 * ⚠️ ขอบเขตเดียวกับหน้า "การดำเนินงาน" — ช่างผูกได้เฉพาะงานที่ตัวเองเกี่ยวข้อง ไม่ใช่ค้นทั้งบริษัท
 */
router.get("/jobs", verifyToken, async (req, res) => {
  try {
    const uid = String(req.userId || "");
    const fname = req.user?.fname || "";
    const pm = require("../utils/personMatch");
    const base = { unscheduled: { $ne: true }, department: { $in: [DEPARTMENT.SERVICE, null] } };
    const and = [];
    if (!can(req.user, "viewAllJobs")) {
      and.push({ $or: [
        { userId: uid },
        ...effectiveResponsibleOrClauses(uid, fname),
        // 🔁 (19 ธ.ค. 2569) ชื่อซ้ำ → ใช้รหัส (utils/personMatch.js)
        pm.nameClause("team", "resPerson", uid, fname), { resPerson: uid }, { "teamMembers.userId": uid }, pm.memberNameClause(uid, fname),
      ] });
    }
    const q = String(req.query.q || "").trim().slice(0, 80);
    if (q) {
      const rx = new RegExp(escapeRegex(q), "i");
      and.push({ $or: [{ title: rx }, { company: rx }, { site: rx }, { docNo: rx }, { system: rx }] });
    }
    /**
     * ✅ (27 ต.ค. 2569 ผู้ใช้: "ให้เลือกงานได้เป็นวัน ไม่ใช่ผูกงานรวม เพราะเบิกโอทีบางวัน")
     * ?on=YYYY-MM-DD → เฉพาะงานที่ "มีในวันนั้น" (ช่วงงานคร่อมวัน · end ของงานทั้งวันเป็นแบบไม่รวมวันสุดท้าย)
     * เรียงตามเวลาเริ่ม — หน้าฟอร์ม OT แสดงเป็นกลุ่ม "งานในวันที่เลือก" ก่อนงานอื่น
     */
    const on = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.on || "")) ? String(req.query.on) : "";
    if (on) {
      const dayStart = new Date(`${on}T00:00:00+07:00`);
      const next = new Date(dayStart.getTime() + 24 * 3600 * 1000);
      and.push({ start: { $lt: next } }, { $or: [{ end: { $gt: dayStart } }, { end: null, start: { $gte: dayStart } }] });
    }
    const query = and.length ? { ...base, $and: and } : base;
    const jobs = await CalendarEvent.find(query)
      .select("title company site docNo system start end status jobGroupId time visitCount team teamMembers contractNo contractStart contractEnd contractYears intervalMonths")
      .sort(on ? { start: 1 } : { start: -1 })
      .limit(on ? 60 : 40)
      .lean();

    /**
     * ✅ บอกหน้าจอว่า "ช่วงงานไหน" มีใบ Advance แล้ว — ช่องเลือกงานจะได้ปิดตัวเลือกนั้นไว้ตั้งแต่แรก
     * ไม่ต้องให้ผู้ใช้กรอกทั้งใบแล้วค่อยมาเจอว่าส่งไม่ได้ตอนกดส่ง (server ยังตรวจซ้ำตอนบันทึกเสมอ)
     * ⚠️ เทียบเป็นราย eventId (= 1 ช่วง) ไม่ใช่รายงาน — ใบเก่าที่ jobKey เป็นของทั้งงานจะจับคู่ด้วย
     * eventId ที่มันผูกไว้จริง ช่วงอื่นจึงไม่ถูกขึ้นว่า "มีใบแล้ว" ทั้งที่ยังเบิกได้
     */
    const eventIds = jobs.map((j) => String(j._id));
    const advances = jobs.length
      ? await Expense.find({
        kind: "advance",
        status: { $ne: "cancelled" },
        $or: [{ jobKey: { $in: eventIds } }, { eventId: { $in: eventIds } }, { "jobs.eventId": { $in: eventIds } }],
      }).select("docNo status jobKey eventId jobs.eventId").lean()
      : [];
    const advByEvent = new Map();
    advances.forEach((a) => {
      // ใบที่อ้างอิงหลายงาน — ทุกงานในใบถือว่ามีใบ Advance แล้ว
      const keys = [a.jobKey, a.eventId, ...(a.jobs || []).map((j) => j.eventId)].map(String).filter((k) => eventIds.includes(k));
      keys.forEach((key) => { if (!advByEvent.has(key)) advByEvent.set(key, { _id: a._id, docNo: a.docNo, status: a.status }); });
    });

    /**
     * ✅ งานเดียวกันที่เข้าหลายช่วง (jobGroupId เดียวกัน) ต้องบอกให้ชัดว่าแถวนี้คือ "ช่วงที่เท่าไร/กี่ช่วง"
     * ไม่งั้นในรายการจะเห็นชื่องานซ้ำกันหลายบรรทัดโดยแยกไม่ออกว่าอันไหนคือรอบไหน (ผู้ใช้แจ้งปัญหานี้)
     * ⚠️ ต้องนับจากทุกช่วงของงานนั้นจริงๆ ไม่ใช่นับเฉพาะที่ติดมากับผลค้นหา 40 แถวนี้
     */
    const groupIds = [...new Set(jobs.map((j) => j.jobGroupId).filter(Boolean))];
    const partIndex = new Map();
    if (groupIds.length) {
      const siblings = await CalendarEvent.find({ jobGroupId: { $in: groupIds } })
        .select("_id jobGroupId start").sort({ start: 1, _id: 1 }).lean();
      const byGroup = new Map();
      siblings.forEach((sv) => {
        const list = byGroup.get(sv.jobGroupId) || [];
        list.push(String(sv._id));
        byGroup.set(sv.jobGroupId, list);
      });
      byGroup.forEach((list, gid) => {
        if (list.length < 2) return;  // งานช่วงเดียว ไม่ต้องแสดงเลขช่วง
        list.forEach((id, i) => partIndex.set(id, { part: i + 1, partCount: list.length, jobGroupId: gid }));
      });
    }

    res.json({
      jobs: jobs.map(({ jobGroupId, time, team, teamMembers, ...j }) => ({
        ...j,
        // ✅ ใบค่าจ้างผู้รับเหมาเลือกได้หลายช่วงของงานเดียวกัน — หน้าจอใช้คีย์นี้กรองให้เหลือช่วงของงานเดียวกัน
        groupKey: jobGroupId || "",
        round: time === undefined || time === null ? "" : String(time),
        // ✅ รายชื่อคนที่เข้างาน "ช่วงนี้" (หัวหน้างาน + ลูกทีมของช่วง) — ปุ่ม "เบี้ยเลี้ยงทีมงาน" ใช้สร้างรายการให้ทีละคน
        teamNames: [...new Set([team, ...(teamMembers || []).map((m) => m?.name)].map((n) => String(n || "").trim()).filter(Boolean))],
        ...(partIndex.get(String(j._id)) || {}),
        advance: advByEvent.get(String(j._id)) || null,
      })),
    });
  } catch (err) {
    console.error("❌ ค้นหางานไม่สำเร็จ:", err);
    res.status(500).json({ message: "ค้นหางานไม่สำเร็จ" });
  }
});

/**
 * งานนี้มีใบเบิก Advance แล้วหรือยัง — ใช้ในหน้าตารางงาน (เมนู "เบิก Advance งานนี้") และฟอร์มออกใบ
 * ✅ ตอบแค่ข้อมูลที่จำเป็นต่อการตัดสินใจ (เลขที่/สถานะ/ผู้เบิก) — ช่างคนอื่นในงานเดียวกันต้องรู้ว่า
 * "มีคนเบิกไปแล้ว" แม้ใบนั้นจะไม่ใช่ของตัวเอง ส่วนรายละเอียดยอด/รายการยังเปิดดูได้ตามสิทธิ์เดิมเท่านั้น (canOpen)
 */
router.get("/job-advance/:eventId", verifyToken, async (req, res) => {
  try {
    if (!can(req.user, "requestExpense") && !can(req.user, "viewAllExpenses")) {
      return res.status(403).json({ message: "คุณไม่มีสิทธิ์ใช้งานระบบเบิก" });
    }
    const linked = await resolveJob(req.params.eventId);
    if (!linked || !linked.eventId) return res.status(404).json({ message: "ไม่พบงานนี้" });
    const adv = await findActiveAdvanceForJob(linked);

    // ✅ งานที่เข้าหลายช่วง: บอกด้วยว่านี่คือช่วงที่เท่าไร และทั้งงานเบิกไปแล้วกี่ช่วง
    // เพื่อให้คนกดจากหน้าตารางงานรู้ว่า "ที่มีแล้วคือของช่วงอื่น ช่วงนี้ยังเบิกได้" ไม่ต้องเดา
    let siblings = null;
    if (linked.jobGroupKey) {
      const ranges = await rangesOfJob(linked.jobGroupKey);
      if (ranges.length > 1) {
        const ids = ranges.map((r) => String(r._id));
        const used = await Expense.find({
          kind: "advance", status: { $ne: "cancelled" },
          $or: [{ jobKey: { $in: ids } }, { eventId: { $in: ids } }, { "jobs.eventId": { $in: ids } }],
        }).select("jobKey eventId jobs.eventId").lean();
        const usedIds = new Set(used.flatMap((u) => [u.jobKey, u.eventId, ...(u.jobs || []).map((j) => j.eventId)].map(String).filter((k) => ids.includes(k))));
        siblings = {
          part: ids.indexOf(linked.eventId) + 1,
          partCount: ids.length,
          withAdvance: usedIds.size,
        };
      }
    }

    res.json({
      advance: adv
        ? {
          _id: adv._id, docNo: adv.docNo, status: adv.status, statusLabel: STATUS_TH[adv.status] || adv.status,
          requesterName: adv.requester?.name || "", canOpen: canSee(req, adv),
        }
        : null,
      ranges: siblings,
    });
  } catch (err) {
    console.error("❌ ตรวจใบ Advance ของงานไม่สำเร็จ:", err);
    res.status(500).json({ message: "ตรวจสอบไม่สำเร็จ" });
  }
});

// ══ บัญชีรับเงินของผู้เบิก (ใบ Advance / ใบเคลม) ═══════════════════════════════
// ✅ ผู้ใช้ขอ: "ใบเคลมให้สามารถเพิ่ม และเลือกบัญชีธนาคารให้กับผู้เบิกได้ให้สมบูรณ์"
//    และต่อมา "ทำในใบ advance ด้วยนะ" — ใบ Advance ก็โอนเงินให้ผู้เบิกเหมือนกัน ดู models/BankAccount.js
// ⚠️ ลำดับ route: GET /bank-accounts ต้องอยู่ก่อน GET /:id (ไม่งั้นถูกตีความเป็นใบเลขที่ "bank-accounts")

const EMPTY_PAY_TO = { accountId: "", bankCode: "", bankName: "", accountNo: "", accountName: "" };

/**
 * 🔒 ใครจัดการบัญชีของใครได้ — เจ้าของบัญชีเอง (คนที่ใช้ระบบเบิกได้) หรือแอดมิน/ผู้จัดการ (ออกใบแทนคนอื่นได้อยู่แล้ว)
 * ⚠️ ช่างคนหนึ่งดู/แก้เลขบัญชีของช่างอีกคนไม่ได้เด็ดขาด — เลขบัญชีเป็นข้อมูลส่วนตัว และถ้าแก้ได้ = เปลี่ยนปลายทางเงินได้
 */
const canManageBankOf = (req, userId) => {
  const uid = String(userId || "");
  if (!uid) return false;
  if (can(req.user, "viewAllExpenses")) return true;
  return uid === String(req.userId || "") && can(req.user, "requestExpense");
};

const bankAccountView = (a) => ({
  _id: String(a._id),
  userId: a.userId,
  bankCode: a.bankCode,
  bankName: bankByCode(a.bankCode)?.name || a.bankCode,
  accountNo: a.accountNo,
  accountName: a.accountName,
  isDefault: Boolean(a.isDefault),
  updatedAt: a.updatedAt,
});

/**
 * แปลง payToAccountId จาก client เป็นสำเนาบัญชีสำหรับเก็บในใบ
 * @returns {{payTo: object} | {error: string}}
 * ⚠️ บัญชีต้องเป็นของ "ผู้เบิกของใบ" เท่านั้น — ไม่งั้นใครแก้ request ก็ส่งเงินจ่ายคืนเข้าบัญชีตัวเองได้
 */
const resolvePayTo = async (accountId, requesterUserId) => {
  const id = String(accountId || "").trim();
  if (!id) return { payTo: { ...EMPTY_PAY_TO } };
  if (!/^[a-f0-9]{24}$/i.test(id)) return { error: "บัญชีรับเงินไม่ถูกต้อง" };
  const acc = await BankAccount.findById(id).lean();
  if (!acc) return { error: "ไม่พบบัญชีรับเงินที่เลือก — อาจถูกลบไปแล้ว กรุณาเลือกใหม่" };
  if (String(acc.userId) !== String(requesterUserId || "")) return { error: "บัญชีรับเงินต้องเป็นบัญชีของผู้เบิกเท่านั้น" };
  return {
    payTo: {
      accountId: String(acc._id),
      bankCode: acc.bankCode,
      bankName: bankByCode(acc.bankCode)?.name || acc.bankCode,
      accountNo: acc.accountNo,
      accountName: acc.accountName,
    },
  };
};

/** 💰 (20 ธ.ค. 2569 ERP เฟส 7) เปลี่ยนปลายทางเงินของพนักงาน = ต้องตามได้ว่าใครเปลี่ยน (บัญชีที่ลบแล้วไม่เหลือร่องรอยในทะเบียน) */
const bankFacts = (a) => (a ? { bankName: bankByCode(a.bankCode)?.name || a.bankCode, accountNo: a.accountNo, accountName: a.accountName } : {});
const recordBank = async (req, action, userId, before, after) => {
  const owner = await User.findById(userId).select("fname lname username").lean().catch(() => null);
  const to = action === "deleted" ? {} : bankFacts(after);
  return ML.record(req, { kind: "bank", action, refId: userId, refLabel: owner ? fullNameOf(owner) : "พนักงาน", changes: ML.diff(bankFacts(before), to, ML.SPECS.bank) });
};

/** ตั้งบัญชีนี้เป็นบัญชีหลัก = ปลดบัญชีหลักอื่นของคนเดียวกันออก (มีบัญชีหลักได้บัญชีเดียว) */
const makeDefault = async (userId, accountId) => {
  await BankAccount.updateMany({ userId, _id: { $ne: accountId } }, { $set: { isDefault: false } });
  await BankAccount.updateOne({ _id: accountId }, { $set: { isDefault: true } });
};

router.get("/bank-accounts", verifyToken, async (req, res) => {
  try {
    const userId = String(req.query.userId || req.userId || "");
    if (!canManageBankOf(req, userId)) return res.status(403).json({ message: "คุณไม่มีสิทธิ์ดูบัญชีของพนักงานคนนี้" });
    const rows = await BankAccount.find({ userId }).sort({ isDefault: -1, updatedAt: -1 }).lean();
    res.json({ accounts: rows.map(bankAccountView), banks: BANKS.map(({ code, name, digits }) => ({ code, name, digits })) });
  } catch (err) {
    console.error("❌ ดึงบัญชีรับเงินไม่สำเร็จ:", err);
    res.status(500).json({ message: "ดึงบัญชีรับเงินไม่สำเร็จ" });
  }
});

router.post("/bank-accounts", verifyToken, async (req, res) => {
  try {
    const userId = String(req.body.userId || req.userId || "");
    if (!canManageBankOf(req, userId)) return res.status(403).json({ message: "คุณไม่มีสิทธิ์เพิ่มบัญชีให้พนักงานคนนี้" });
    const owner = /^[a-f0-9]{24}$/i.test(userId) ? await User.findById(userId).select("_id").lean() : null;
    if (!owner) return res.status(400).json({ message: "ไม่พบพนักงานเจ้าของบัญชี" });

    const bankCode = String(req.body.bankCode || "").trim().toUpperCase();
    const accountNo = digitsOnly(req.body.accountNo);
    const accountName = String(req.body.accountName || "").trim().slice(0, 120);
    const invalid = validateAccount(bankCode, accountNo);
    if (invalid) return res.status(400).json({ message: invalid });
    if (!accountName) return res.status(400).json({ message: "กรุณากรอกชื่อบัญชี" });

    const me = actor(req);
    const hasAny = await BankAccount.exists({ userId });
    let acc;
    try {
      acc = await BankAccount.create({
        userId, bankCode, accountNo, accountName,
        // ✅ บัญชีแรกของคนนั้นเป็นบัญชีหลักให้อัตโนมัติ — ใบถัดไปเลือกให้เองไม่ต้องกด
        isDefault: !hasAny || Boolean(req.body.isDefault),
        createdBy: { userId: me.userId, name: me.name },
      });
    } catch (e) {
      if (e?.code === 11000) return res.status(409).json({ message: "มีบัญชีนี้อยู่ในรายการแล้ว" });
      throw e;
    }
    if (acc.isDefault) await makeDefault(userId, acc._id);
    await recordBank(req, "created", userId, null, acc);
    res.status(201).json({ account: bankAccountView(await BankAccount.findById(acc._id).lean()) });
  } catch (err) {
    console.error("❌ เพิ่มบัญชีรับเงินไม่สำเร็จ:", err);
    res.status(500).json({ message: "เพิ่มบัญชีรับเงินไม่สำเร็จ" });
  }
});

router.put("/bank-accounts/:accountId", verifyToken, async (req, res) => {
  try {
    const id = String(req.params.accountId || "");
    const acc = /^[a-f0-9]{24}$/i.test(id) ? await BankAccount.findById(id) : null;
    if (!acc) return res.status(404).json({ message: "ไม่พบบัญชีนี้" });
    if (!canManageBankOf(req, acc.userId)) return res.status(403).json({ message: "คุณไม่มีสิทธิ์แก้ไขบัญชีนี้" });
    const before = ML.snap(acc);

    if (req.body.bankCode !== undefined || req.body.accountNo !== undefined) {
      const bankCode = String(req.body.bankCode ?? acc.bankCode).trim().toUpperCase();
      const accountNo = digitsOnly(req.body.accountNo ?? acc.accountNo);
      const invalid = validateAccount(bankCode, accountNo);
      if (invalid) return res.status(400).json({ message: invalid });
      acc.bankCode = bankCode;
      acc.accountNo = accountNo;
    }
    if (req.body.accountName !== undefined) {
      const accountName = String(req.body.accountName || "").trim().slice(0, 120);
      if (!accountName) return res.status(400).json({ message: "กรุณากรอกชื่อบัญชี" });
      acc.accountName = accountName;
    }
    try {
      await acc.save();
    } catch (e) {
      if (e?.code === 11000) return res.status(409).json({ message: "มีบัญชีนี้อยู่ในรายการแล้ว" });
      throw e;
    }
    if (req.body.isDefault === true) await makeDefault(acc.userId, acc._id);
    await recordBank(req, "edited", acc.userId, before, acc);
    res.json({ account: bankAccountView(await BankAccount.findById(acc._id).lean()) });
  } catch (err) {
    console.error("❌ แก้ไขบัญชีรับเงินไม่สำเร็จ:", err);
    res.status(500).json({ message: "แก้ไขบัญชีรับเงินไม่สำเร็จ" });
  }
});

router.delete("/bank-accounts/:accountId", verifyToken, async (req, res) => {
  try {
    const id = String(req.params.accountId || "");
    const acc = /^[a-f0-9]{24}$/i.test(id) ? await BankAccount.findById(id).lean() : null;
    if (!acc) return res.status(404).json({ message: "ไม่พบบัญชีนี้" });
    if (!canManageBankOf(req, acc.userId)) return res.status(403).json({ message: "คุณไม่มีสิทธิ์ลบบัญชีนี้" });
    await BankAccount.deleteOne({ _id: acc._id });
    await recordBank(req, "deleted", acc.userId, acc, null);
    // ✅ ลบบัญชีหลักทิ้ง — เลื่อนบัญชีที่ใช้ล่าสุดขึ้นเป็นบัญชีหลักแทน ไม่ปล่อยให้คนนั้นไม่มีบัญชีหลักเลย
    if (acc.isDefault) {
      const next = await BankAccount.findOne({ userId: acc.userId }).sort({ updatedAt: -1 }).lean();
      if (next) await makeDefault(acc.userId, next._id);
    }
    // ⚠️ ใบเคลมที่เคยเลือกบัญชีนี้ไว้ไม่ถูกแตะ — ใบเก็บสำเนาเลขบัญชีไว้แล้ว (Expense.payTo)
    res.json({ ok: true });
  } catch (err) {
    console.error("❌ ลบบัญชีรับเงินไม่สำเร็จ:", err);
    res.status(500).json({ message: "ลบบัญชีรับเงินไม่สำเร็จ" });
  }
});

/** ค่าที่เคยกรอก — ช่อง "ถึง" ใช้ชื่อผู้มีอำนาจคนเดิมซ้ำเกือบทุกใบ ไม่ควรต้องพิมพ์ใหม่ทุกครั้ง */
router.get("/suggest", verifyToken, async (req, res) => {
  try {
    const recent = await Expense.find({ to: { $ne: "" } }).select("to").sort({ createdAt: -1 }).limit(200).lean();
    const to = [...new Set(recent.map((r) => r.to).filter(Boolean))].slice(0, 10);
    res.json({ to, position: positionOf(req.user), name: personName(req.user) });
  } catch (err) {
    console.error("❌ ดึงค่าแนะนำไม่สำเร็จ:", err);
    res.status(500).json({ message: "ดึงค่าแนะนำไม่สำเร็จ" });
  }
});

/** รายการใบ (กรองตามสิทธิ์) */
router.get("/", verifyToken, async (req, res) => {
  try {
    const query = { ...scopeFor(req) };
    if (Expense.KINDS.includes(req.query.kind)) query.kind = req.query.kind;
    // ✅ แยก "เคลียร์ Advance" ออกจาก "สำรองจ่ายเอง" ได้ที่หน้าใบเคลม
    // ⚠️ ใบเก่าที่ออกก่อนมีฟีเจอร์นี้ไม่มีฟิลด์ claimType เลย ต้องนับเป็น clear ด้วย ($ne: reimburse)
    // ไม่ใช่ {claimType: "clear"} ซึ่งจะทำให้ใบเก่าหายไปจากรายการทั้งหมด
    if (["reimburse", "contractor"].includes(req.query.claimType)) query.claimType = req.query.claimType;
    else if (req.query.claimType === "clear") query.claimType = { $nin: ["reimburse", "contractor"] };
    // ✅ หน้าใบเคลม "ทั้งหมด" = ใบของพนักงาน (เคลียร์ Advance + สำรองจ่าย) — ใบค่าจ้างผู้รับเหมามีหน้าของตัวเอง
    else if (req.query.claimType === "staff") query.claimType = { $ne: "contractor" };
    const statuses = String(req.query.status || "").split(",").map((s) => s.trim()).filter((s) => Expense.STATUS.includes(s));
    if (statuses.length) query.status = { $in: statuses };
    if (req.query.userId && can(req.user, "viewAllExpenses")) query["requester.userId"] = String(req.query.userId);
    if (req.query.advanceId) query.advanceId = String(req.query.advanceId);
    const from = parseDay(req.query.from);
    const to = parseDay(req.query.to);
    if (from || to) {
      query.docDate = {};
      if (from) query.docDate.$gte = new Date(from.getTime() - 12 * 3600 * 1000);
      if (to) query.docDate.$lte = new Date(to.getTime() + 12 * 3600 * 1000 - 1);
    }
    const q = String(req.query.q || "").trim().slice(0, 80);
    const and = [];
    if (query.$or) { and.push({ $or: query.$or }); delete query.$or; }
    // ใบที่อ้างอิงหลายงาน — งานนี้อาจเป็นงานรองของใบ (jobs[])
    if (req.query.eventId) and.push({ $or: [{ eventId: String(req.query.eventId) }, { "jobs.eventId": String(req.query.eventId) }] });
    if (q) {
      const rx = new RegExp(escapeRegex(q), "i");
      and.push({ $or: [
        { docNo: rx }, { subject: rx }, { "requester.name": rx }, { "job.title": rx }, { "contractor.name": rx },
        { "job.site": rx }, { "job.company": rx }, { "advance.docNo": rx }, { "items.description": rx },
        { "jobs.title": rx }, { "jobs.site": rx }, { "jobs.company": rx }, { "jobs.jobNo": rx },
      ] });
    }
    if (and.length) query.$and = and;

    const limit = Math.min(Math.max(Number(req.query.limit) || 300, 1), 1000);
    const expenses = await Expense.find(query)
      .select("-activityLog")
      .sort({ docDate: -1, createdAt: -1 })
      .limit(limit)
      .lean();
    res.json({ expenses: await withFullNames(expenses) });
  } catch (err) {
    console.error("❌ ดึงรายการใบเบิกไม่สำเร็จ:", err);
    res.status(500).json({ message: "ดึงรายการไม่สำเร็จ" });
  }
});

/**
 * ออกใบ Advance
 * ✅ ช่างออกของตัวเอง · หัวหน้าเลือก "ผู้เบิก" เป็นคนอื่นได้ (requesterId)
 */
router.post("/advances", verifyToken, upload.array("files", 10), async (req, res) => {
  try {
    if (!can(req.user, "requestExpense")) {
      return res.status(403).json({ message: "คุณไม่มีสิทธิ์ออกใบเบิก" });
    }
    const me = actor(req);
    const subject = String(req.body.subject || "").trim().slice(0, 300);
    if (!subject) return res.status(400).json({ message: "กรุณาระบุเรื่องที่ขอเบิก" });

    const items = await withPersons(sanitizeItems(req.body.items, "advance"));
    if (!items.length) return res.status(400).json({ message: "กรุณาเพิ่มรายการที่ขอเบิกอย่างน้อย 1 รายการ" });
    const total = sumItems(items);
    if (total <= 0) return res.status(400).json({ message: "ยอดขอเบิกต้องมากกว่า 0 บาท" });

    // ── ผู้เบิก ─────────────────────────────────────────────────────────
    let requesterUser = req.user;
    const requesterId = String(req.body.requesterId || "").trim();
    if (requesterId && requesterId !== me.userId) {
      if (!can(req.user, "viewAllExpenses")) {
        return res.status(403).json({ message: "เฉพาะแอดมิน/ผู้จัดการเท่านั้นที่เบิกแทนคนอื่นได้" });
      }
      requesterUser = /^[a-f0-9]{24}$/i.test(requesterId) ? await User.findById(requesterId).lean() : null;
      if (!requesterUser) return res.status(400).json({ message: "ไม่พบผู้เบิกที่เลือก" });
    }

    const jl = await resolveJobList(req.body);
    if (jl.error) return res.status(400).json({ message: jl.error });
    const linked = jl.linked;
    // 🔒 1 ช่วงงาน ออกใบ Advance ได้ 1 ใบ — ตรวจทุกงานที่อ้างอิง (ดู activeAdvanceJob ใน models/Expense.js)
    const dup = await findActiveAdvanceForJobs(jl.list);
    if (dup) {
      const existing = dup.adv;
      const which = jl.list.length > 1 ? `${[dup.linked.job.title, dup.linked.job.site].filter(Boolean).join(" · ")}: ` : "";
      return res.status(409).json({ message: which + duplicateAdvanceMessage(existing), advance: { _id: existing._id, docNo: existing.docNo, status: existing.status } });
    }

    // ✅ บัญชีที่บริษัทจะโอนเงินล่วงหน้าให้ (ผู้ใช้ขอ "ทำในใบ advance ด้วย") — ต้องเป็นบัญชีของผู้เบิกเท่านั้น
    const payToResult = await resolvePayTo(req.body.payToAccountId, requesterUser._id);
    if (payToResult.error) return res.status(400).json({ message: payToResult.error });

    const expense = new Expense({
      kind: "advance",
      payTo: payToResult.payTo,
      docNo: await nextDocNo("advance"),
      status: "pending",
      docDate: parseDay(req.body.docDate) || todayNoonUtc(),
      to: String(req.body.to || "").trim().slice(0, 120),
      subject,
      note: String(req.body.note || "").trim().slice(0, 1000),
      requester: {
        userId: String(requesterUser._id),
        name: personName(requesterUser),
        position: String(req.body.position || "").trim().slice(0, 80) || positionOf(requesterUser),
      },
      createdBy: me,
      ...linked,
      jobs: jl.jobs,
      ...(linked.jobKey ? { activeAdvanceJob: linked.jobKey } : {}),
      items,
      total,
      dueClearAt: parseDay(req.body.dueClearAt),
      submittedAt: new Date(),
    });

    await sealRequester(req, expense);
    await attachUploads(req, expense, me, "other", "created");
    const onBehalf = String(requesterUser._id) !== me.userId;
    log(expense, "created", `ออกใบเบิก Advance ${fullBaht(total)}${onBehalf ? ` แทน ${expense.requester.name}` : ""}`, me);
    await saveWithDocNo(expense, "advance");

    // ✅ ขั้น 1 → 2: แจ้งเฉพาะผู้ตรวจสอบ (แอดมินช่าง + ผู้จัดการแผนกช่าง) ไม่ว่าผู้เบิกจะเป็นสิทธิ์ไหน
    notifyNextStep("review", expense, me, { prevBy: onBehalf ? `ออกใบแทนโดย ${fullNameOf(req.user)}` : "" });
    if (onBehalf) {
      notifyUsers([expense.requester.userId], me, {
        title: `💵 ${me.name} ออกใบเบิก Advance ให้คุณ`,
        body: `${expense.docNo} · ${subject} · ${fullBaht(total)}`,
        url: urlOf(expense),
        tag: `expense-${expense._id}`,
      });
    }

    res.status(201).json({ expense: await withFullNames(expense.toObject()) });
  } catch (err) {
    if (isAdvanceLockConflict(err)) {
      return res.status(409).json({ message: "ช่วงงานนี้เพิ่งมีการออกใบเบิก Advance ไปแล้ว — 1 ช่วงงานออกได้ 1 ใบ (ช่วงอื่นเบิกแยกได้)" });
    }
    console.error("❌ ออกใบเบิก Advance ไม่สำเร็จ:", err);
    res.status(500).json({ message: "ออกใบเบิกไม่สำเร็จ" });
  }
});

/**
 * ออกใบเคลม — ต้องอ้างใบ Advance ที่ "จ่ายเงินแล้ว" เท่านั้น
 * ⚠️ 1 ใบ Advance มีใบเคลมที่ยังมีผลได้ใบเดียว — ถ้าถูกตีกลับให้แก้ใบเดิมแล้วส่งใหม่ ไม่ใช่ออกใบใหม่ซ้อน
 * (ไม่งั้นยอดใช้จริงจะถูกนับซ้ำในรายงาน)
 */
router.post("/claims", verifyToken, upload.array("files", 15), async (req, res) => {
  try {
    if (!can(req.user, "requestExpense") && !can(req.user, "viewAllExpenses")) {
      return res.status(403).json({ message: "คุณไม่มีสิทธิ์ออกใบเคลม" });
    }
    const me = actor(req);
    const advanceId = String(req.body.advanceId || "").trim();
    if (!/^[a-f0-9]{24}$/i.test(advanceId)) return res.status(400).json({ message: "กรุณาเลือกใบ Advance ที่ต้องการเคลียร์" });

    const advance = await Expense.findById(advanceId);
    if (!advance || advance.kind !== "advance") return res.status(404).json({ message: "ไม่พบใบ Advance ที่อ้างถึง" });
    if (!canSee(req, advance)) return res.status(403).json({ message: "คุณไม่มีสิทธิ์เคลียร์ใบ Advance นี้" });
    if (advance.status !== "paid") {
      const why = {
        pending: "ใบ Advance ยังไม่ได้รับอนุมัติ",
        rejected: "ใบ Advance ถูกตีกลับอยู่",
        approved: "ยังไม่ได้บันทึกการจ่ายเงิน Advance",
        clearing: `ใบ Advance นี้มีใบเคลม ${advance.claimDocNo || ""} อยู่แล้ว`,
        cleared: "ใบ Advance นี้เคลียร์เรียบร้อยแล้ว",
        cancelled: "ใบ Advance นี้ถูกยกเลิกแล้ว",
      }[advance.status];
      return res.status(409).json({ message: why || "ใบ Advance นี้ยังเคลียร์ไม่ได้" });
    }

    const items = await withPersons(sanitizeItems(req.body.items, "claim"));
    const total = sumItems(items);
    const note = String(req.body.note || "").trim().slice(0, 1000);
    // ✅ ยอด 0 ได้ (ไม่ได้ใช้เงินเลย คืนทั้งก้อน) แต่ต้องมีคำอธิบาย ไม่งั้นผู้อนุมัติไม่รู้ว่าเกิดอะไรขึ้น
    if (!items.length && !note) {
      return res.status(400).json({ message: "กรุณาเพิ่มรายการที่ใช้จริง หรือระบุหมายเหตุหากไม่ได้ใช้เงินเลย" });
    }

    // ✅ บัญชีรับเงิน (ส่วนต่างที่บริษัทจ่ายเพิ่ม) — ต้องเป็นบัญชีของผู้เบิกของใบ Advance
    const payToResult = await resolvePayTo(req.body.payToAccountId, advance.requester.userId);
    if (payToResult.error) return res.status(400).json({ message: payToResult.error });

    const claim = new Expense({
      kind: "claim",
      payTo: payToResult.payTo,
      docNo: await nextDocNo("claim"),
      status: "pending",
      docDate: parseDay(req.body.docDate) || todayNoonUtc(),
      to: String(req.body.to || advance.to || "").trim().slice(0, 120),
      subject: String(req.body.subject || "").trim().slice(0, 300) || `เคลียร์ค่าใช้จ่าย ${advance.subject}`,
      note,
      // ⚠️ ผู้เบิกของใบเคลม = ผู้เบิกของใบ Advance เสมอ (คนที่รับเงินไปคือคนที่ต้องเคลียร์) เลือกเองไม่ได้
      requester: {
        userId: advance.requester.userId,
        name: advance.requester.name,
        position: String(req.body.position || "").trim().slice(0, 80) || advance.requester.position,
      },
      createdBy: me,
      eventId: advance.eventId,
      job: advance.job,
      jobKey: advance.jobKey || "",
      jobGroupKey: advance.jobGroupKey || "",
      jobs: advance.jobs || [],
      items,
      total,
      advanceId: String(advance._id),
      advance: { docNo: advance.docNo, subject: advance.subject, total: advance.total, paidAt: advance.payment?.at || null },
      difference: money(total - advance.total),
      submittedAt: new Date(),
    });

    await sealRequester(req, claim);
    await attachUploads(req, claim, me, "receipt", "created");
    log(claim, "created", `ออกใบเคลมอ้าง ${advance.docNo} · ใช้จริง ${fullBaht(total)}`, me);
    // ⚠️ บันทึกใบเคลมก่อน — เลขที่อาจถูกขยับตอนกันเลขชน ใบ Advance ต้องจำเลขที่ "ที่ได้จริง"
    await saveWithDocNo(claim, "claim");

    advance.status = "clearing";
    advance.claimId = String(claim._id);
    advance.claimDocNo = claim.docNo;
    log(advance, "claim_created", `ส่งใบเคลม ${claim.docNo} แล้ว`, me);
    await advance.save();

    notifyNextStep("review", claim, me, {
      prevBy: String(claim.requester.userId) !== me.userId ? `ออกใบแทนโดย ${fullNameOf(req.user)}` : "",
    });

    res.status(201).json({ expense: await withFullNames(claim.toObject()) });
  } catch (err) {
    console.error("❌ ออกใบเคลมไม่สำเร็จ:", err);
    res.status(500).json({ message: "ออกใบเคลมไม่สำเร็จ" });
  }
});


/**
 * ออกใบเบิกค่าใช้จ่ายแบบ "สำรองจ่ายเอง" (reimbursement) — ไม่มีใบ Advance อ้างอิง
 *
 * ✅ ผู้ใช้แจ้ง: "บางทีช่างออกค่าใช้จ่ายไปก่อนไม่ advance" — เดิมระบบบังคับว่าใบเคลมต้องอ้างใบ Advance
 * ที่จ่ายเงินแล้วเสมอ ช่างที่ควักเงินตัวเองไปก่อนจึงไม่มีทางเบิกคืนในระบบเลย ต้องไปตามเอกสารกระดาษ
 *
 * ⚠️ เก็บเป็น kind = "claim" (claimType = "reimburse") ไม่ใช่ kind ใหม่ — ใบนี้คือ "ขอเงินคืนตามที่ใช้
 * จริงพร้อมใบเสร็จ" เหมือนใบเคลมทุกประการ ต่างกันแค่ยอด Advance = 0 การอนุมัติ/จ่ายคืน/รายงาน/สิทธิ์
 * จึงใช้กลไกเดียวกันทั้งหมด (ถ้าแยก kind ใหม่ต้องเขียนขอบเขตสิทธิ์-ตัวกรอง-รายงานซ้ำอีกชุด)
 * ⚠️ difference = total − 0 = ยอดที่บริษัทต้องจ่ายคืน → เข้าขั้น "อนุมัติแล้ว → รอจ่ายคืน" (settle) เดิม
 * ⚠️ ต้องมีรายการและยอดมากกว่า 0 เสมอ (ต่างจากใบเคลมแบบเคลียร์ Advance ที่ยอด 0 ได้ = ไม่ได้ใช้เงินเลย)
 */
router.post("/reimbursements", verifyToken, upload.array("files", 15), async (req, res) => {
  try {
    if (!can(req.user, "requestExpense") && !can(req.user, "viewAllExpenses")) {
      return res.status(403).json({ message: "คุณไม่มีสิทธิ์ออกใบเบิกค่าใช้จ่าย" });
    }
    const me = actor(req);
    const subject = String(req.body.subject || "").trim().slice(0, 300);
    if (!subject) return res.status(400).json({ message: "กรุณาระบุเรื่องที่ขอเบิก" });

    const items = await withPersons(sanitizeItems(req.body.items, "claim"));
    if (!items.length) return res.status(400).json({ message: "กรุณาเพิ่มรายการค่าใช้จ่ายที่สำรองจ่ายไปอย่างน้อย 1 รายการ" });
    const total = sumItems(items);
    if (total <= 0) return res.status(400).json({ message: "ยอดที่ขอเบิกคืนต้องมากกว่า 0 บาท" });

    // ── ผู้เบิก (= คนที่สำรองจ่ายและต้องได้เงินคืน) ────────────────────
    let requesterUser = req.user;
    const requesterId = String(req.body.requesterId || "").trim();
    if (requesterId && requesterId !== me.userId) {
      if (!can(req.user, "viewAllExpenses")) {
        return res.status(403).json({ message: "เฉพาะแอดมิน/ผู้จัดการเท่านั้นที่เบิกแทนคนอื่นได้" });
      }
      requesterUser = /^[a-f0-9]{24}$/i.test(requesterId) ? await User.findById(requesterId).lean() : null;
      if (!requesterUser) return res.status(400).json({ message: "ไม่พบผู้เบิกที่เลือก" });
    }

    const jl = await resolveJobList(req.body);
    if (jl.error) return res.status(400).json({ message: jl.error });
    const linked = jl.linked;

    // ✅ บัญชีรับเงินคืนค่าสำรองจ่าย — ต้องเป็นบัญชีของผู้เบิก (คนที่สำรองจ่าย) เท่านั้น
    const payToResult = await resolvePayTo(req.body.payToAccountId, requesterUser._id);
    if (payToResult.error) return res.status(400).json({ message: payToResult.error });

    const claim = new Expense({
      kind: "claim",
      claimType: "reimburse",
      payTo: payToResult.payTo,
      docNo: await nextDocNo("reimburse"),
      status: "pending",
      docDate: parseDay(req.body.docDate) || todayNoonUtc(),
      to: String(req.body.to || "").trim().slice(0, 120),
      subject,
      note: String(req.body.note || "").trim().slice(0, 1000),
      requester: {
        userId: String(requesterUser._id),
        name: personName(requesterUser),
        position: String(req.body.position || "").trim().slice(0, 80) || positionOf(requesterUser),
      },
      createdBy: me,
      ...linked,
      jobs: jl.jobs,
      items,
      total,
      // ⚠️ ไม่มีใบ Advance — ต้องเคลียร์ค่า snapshot ให้เป็นศูนย์ชัดเจน ไม่ปล่อยค่าว่างคลุมเครือ
      advanceId: "",
      advance: { docNo: "", subject: "", total: 0, paidAt: null },
      difference: total,
      submittedAt: new Date(),
    });

    await sealRequester(req, claim);
    await attachUploads(req, claim, me, "receipt", "created");
    const onBehalf = String(requesterUser._id) !== me.userId;
    log(claim, "created", `ออกใบเบิกค่าใช้จ่าย (สำรองจ่ายเอง) ${fullBaht(total)}${onBehalf ? ` แทน ${claim.requester.name}` : ""}`, me);
    await saveWithDocNo(claim, "reimburse");

    notifyNextStep("review", claim, me, { prevBy: onBehalf ? `ออกใบแทนโดย ${fullNameOf(req.user)}` : "" });
    if (onBehalf) {
      notifyUsers([claim.requester.userId], me, {
        title: `🧾 ${me.name} ออกใบเบิกค่าสำรองจ่ายให้คุณ`,
        body: `${claim.docNo} · ${subject} · ${fullBaht(total)}`,
        url: urlOf(claim),
        tag: `expense-${claim._id}`,
      });
    }

    res.status(201).json({ expense: await withFullNames(claim.toObject()) });
  } catch (err) {
    console.error("❌ ออกใบเบิกค่าสำรองจ่ายไม่สำเร็จ:", err);
    res.status(500).json({ message: "ออกใบเบิกค่าใช้จ่ายไม่สำเร็จ" });
  }
});

/**
 * ผู้รับเหมาที่เคยออกใบ — ใช้เติมชื่อ/เลขภาษี/ที่อยู่/บัญชีให้อัตโนมัติ ไม่ต้องพิมพ์ใหม่ทุกงวด
 * ✅ ดึงจากใบเดิม (ไม่มีทะเบียนผู้รับเหมาแยก) — ข้อมูลล่าสุดของแต่ละชื่อชนะ
 * 🔒 เฉพาะคนที่ออกใบเบิกได้ · ช่างเห็นเฉพาะผู้รับเหมาในใบที่ตัวเองมองเห็นได้ (scopeFor)
 */
router.get("/contractors", verifyToken, async (req, res) => {
  try {
    if (!can(req.user, "requestExpense") && !can(req.user, "viewAllExpenses")) {
      return res.status(403).json({ message: "คุณไม่มีสิทธิ์ใช้งานระบบเบิก" });
    }
    const rows = await Expense.find({ ...scopeFor(req), kind: "claim", claimType: "contractor", "contractor.name": { $ne: "" } })
      .select("contractor payTo updatedAt")
      .sort({ updatedAt: -1 })
      .limit(500)
      .lean();
    const byName = new Map();
    rows.forEach((r) => {
      const key = String(r.contractor?.name || "").trim().toLowerCase();
      if (!key || byName.has(key)) return;
      byName.set(key, {
        ...r.contractor,
        payTo: r.payTo?.accountNo ? { bankCode: r.payTo.bankCode, accountNo: r.payTo.accountNo, accountName: r.payTo.accountName } : null,
      });
    });
    res.json({ contractors: [...byName.values()].slice(0, 200) });
  } catch (err) {
    console.error("❌ ดึงรายชื่อผู้รับเหมาไม่สำเร็จ:", err);
    res.status(500).json({ message: "ดึงรายชื่อผู้รับเหมาไม่สำเร็จ" });
  }
});

/**
 * งวดที่เบิกไปแล้วของผู้รับเหมาคนนี้ในงานนี้ — ฟอร์มใช้เสนอ "งวดถัดไป" + มูลค่าสัญญา + ยอดสะสม
 * ⚠️ ตอบเฉพาะงานที่ผู้ถามมองเห็นใบได้ — ช่างที่ไม่มีสิทธิ์ดูทั้งหมดจะเห็นเฉพาะใบในขอบเขตตัวเอง
 */
router.get("/contractor-history", verifyToken, async (req, res) => {
  try {
    if (!can(req.user, "requestExpense") && !can(req.user, "viewAllExpenses")) {
      return res.status(403).json({ message: "คุณไม่มีสิทธิ์ใช้งานระบบเบิก" });
    }
    const linked = await resolveJob(req.query.eventId);
    if (!linked || !linked.eventId) return res.json({ history: [] });
    const excludeId = /^[a-f0-9]{24}$/i.test(String(req.query.excludeId || "")) ? String(req.query.excludeId) : null;
    let history = await contractorHistoryOf({ eventId: linked.eventId, jobGroupKey: linked.jobGroupKey, name: req.query.name, excludeId });
    if (!can(req.user, "viewAllExpenses") && history.length) {
      const visible = await Expense.find({ _id: { $in: history.map((h) => h._id) }, ...scopeFor(req) }).select("_id").lean();
      const ok = new Set(visible.map((v) => String(v._id)));
      history = history.filter((h) => ok.has(String(h._id)));
    }
    res.json({ history });
  } catch (err) {
    console.error("❌ ดึงงวดที่เบิกแล้วไม่สำเร็จ:", err);
    res.status(500).json({ message: "ดึงงวดที่เบิกแล้วไม่สำเร็จ" });
  }
});

/**
 * ออกใบเบิกค่าจ้างผู้รับเหมา — ไม่มี Advance (เบิกค่าแรงตรง) · พนักงานกรอกแทนผู้รับเหมา
 * ⚠️ requester = พนักงานผู้ออกใบ (หรือคนที่แอดมินเลือก) — ผู้รับเงินคือผู้รับเหมาใน contractor/payTo
 * ⚠️ difference = ยอดจ่ายสุทธิ (หลัง VAT/หัก ณ ที่จ่าย/หักมัดจำ) → ขั้นอนุมัติเบิกจ่ายใช้ /settle เดิม
 */
router.post("/contractor-payments", verifyToken, upload.array("files", 15), async (req, res) => {
  try {
    if (!can(req.user, "requestExpense") && !can(req.user, "viewAllExpenses")) {
      return res.status(403).json({ message: "คุณไม่มีสิทธิ์ออกใบเบิกค่าจ้าง" });
    }
    const me = actor(req);
    const subject = String(req.body.subject || "").trim().slice(0, 300);
    if (!subject) return res.status(400).json({ message: "กรุณาระบุเรื่องที่ขอเบิก" });

    const c = readContractor(req.body);
    if (c.error) return res.status(400).json({ message: c.error });
    const inst = readInstallment(req.body);
    if (inst.error) return res.status(400).json({ message: inst.error });

    const items = await withPersons(sanitizeItems(req.body.items, "claim"));
    if (!items.length) return res.status(400).json({ message: "กรุณาเพิ่มรายการค่าจ้างอย่างน้อย 1 รายการ" });
    const total = sumItems(items);
    if (total <= 0) return res.status(400).json({ message: "ยอดค่าจ้างต้องมากกว่า 0 บาท" });
    const m = contractorMoney(total, req.body);
    if (m.error) return res.status(400).json({ message: m.error });

    // ── พนักงานผู้ออกใบ (ผู้เบิกในสายอนุมัติ) ───────────────────────────
    let requesterUser = req.user;
    const requesterId = String(req.body.requesterId || "").trim();
    if (requesterId && requesterId !== me.userId) {
      if (!can(req.user, "viewAllExpenses")) {
        return res.status(403).json({ message: "เฉพาะแอดมิน/ผู้จัดการเท่านั้นที่เบิกแทนคนอื่นได้" });
      }
      requesterUser = /^[a-f0-9]{24}$/i.test(requesterId) ? await User.findById(requesterId).lean() : null;
      if (!requesterUser) return res.status(400).json({ message: "ไม่พบผู้เบิกที่เลือก" });
    }

    const rr = await resolveJobRanges(req.body.eventIds ?? req.body.eventId);
    if (rr.error) return res.status(400).json({ message: rr.error });
    const { linked } = rr;
    const payToResult = readContractorPayTo(req.body);
    if (payToResult.error) return res.status(400).json({ message: payToResult.error });

    const doc = new Expense({
      kind: "claim",
      claimType: "contractor",
      payTo: payToResult.payTo,
      docNo: await nextDocNo("contractor"),
      status: "pending",
      docDate: parseDay(req.body.docDate) || todayNoonUtc(),
      to: String(req.body.to || "").trim().slice(0, 120),
      subject,
      note: String(req.body.note || "").trim().slice(0, 1000),
      requester: {
        userId: String(requesterUser._id),
        name: personName(requesterUser),
        position: String(req.body.position || "").trim().slice(0, 80) || positionOf(requesterUser),
      },
      createdBy: me,
      ...linked,
      jobRanges: rr.ranges,
      contractor: c.contractor,
      installment: inst.installment,
      contractValue: inst.contractValue,
      items,
      total,
      deductions: m.deductions,
      advanceId: "",
      advance: { docNo: "", subject: "", total: 0, paidAt: null },
      difference: m.net,
      submittedAt: new Date(),
    });

    await sealRequester(req, doc);
    await attachUploads(req, doc, me, "invoice", "created");
    const instText = doc.installment.no ? ` งวดที่ ${doc.installment.no}${doc.installment.total ? `/${doc.installment.total}` : ""}` : "";
    log(doc, "created", `ออกใบเบิกค่าจ้าง ${c.contractor.name}${instText} · ค่าจ้าง ${fullBaht(total)} · จ่ายสุทธิ ${fullBaht(m.net)}`, me);
    await saveWithDocNo(doc, "contractor");

    const onBehalf = String(requesterUser._id) !== me.userId;
    notifyNextStep("review", doc, me, { prevBy: onBehalf ? `ออกใบแทนโดย ${fullNameOf(req.user)}` : "" });
    res.status(201).json({ expense: await withFullNames(doc.toObject()) });
  } catch (err) {
    console.error("❌ ออกใบเบิกค่าจ้างไม่สำเร็จ:", err);
    res.status(500).json({ message: "ออกใบเบิกค่าจ้างไม่สำเร็จ" });
  }
});

// ══ /:id ══════════════════════════════════════════════════════════════════

const loadVisible = async (req, res) => {
  if (!/^[a-f0-9]{24}$/i.test(String(req.params.id || ""))) {
    res.status(404).json({ message: "ไม่พบใบเบิกนี้" });
    return null;
  }
  const doc = await Expense.findById(req.params.id);
  if (!doc) {
    res.status(404).json({ message: "ไม่พบใบเบิกนี้" });
    return null;
  }
  if (!canSee(req, doc)) {
    res.status(403).json({ message: "คุณไม่มีสิทธิ์ดูใบเบิกนี้" });
    return null;
  }
  return doc;
};

router.get("/:id", verifyToken, async (req, res) => {
  try {
    const doc = await loadVisible(req, res);
    if (!doc) return;
    const expense = doc.toObject();
    // ✅ แนบใบคู่มาให้ด้วย — หน้ารายละเอียดต้องโชว์ "ตั้งเบิก vs ใช้จริง" ได้โดยไม่ต้องยิงอีกรอบ
    if (expense.kind === "advance" && expense.claimId) {
      expense.claim = await Expense.findById(expense.claimId).select("-activityLog").lean();
    } else if (expense.kind === "claim" && expense.advanceId) {
      expense.advanceDoc = await Expense.findById(expense.advanceId).select("-activityLog").lean();
    }
    // ✅ ใบค่าจ้าง: งวดอื่นของผู้รับเหมาคนเดียวกันในงานเดียวกัน — เห็นยอดสะสม/คงเหลือตามสัญญาในใบเลย
    if (isContractor(expense)) {
      expense.contractorHistory = await contractorHistoryOf({
        eventId: expense.eventId, jobGroupKey: expense.jobGroupKey, name: expense.contractor?.name, excludeId: expense._id,
      });
    }
    res.json({ expense: await withFullNames(expense) });
  } catch (err) {
    console.error("❌ ดึงใบเบิกไม่สำเร็จ:", err);
    res.status(500).json({ message: "ดึงใบเบิกไม่สำเร็จ" });
  }
});

/**
 * รูปลายเซ็นที่ผนึกไว้ในใบนี้ — ฝั่งเบราว์เซอร์เรียกก่อนสร้าง PDF
 * 🔒 นี่เป็นทางเดียวที่คนอื่นจะเห็นลายเซ็นของคนอื่นได้ และได้เฉพาะ:
 *   • ลายเซ็นที่ "ถูกผนึกไว้ในใบนี้แล้ว" (คนนั้นกดออกใบ/อนุมัติเองจริง) เท่านั้น
 *   • ผู้เรียกต้องมีสิทธิ์เห็นใบนี้อยู่แล้ว (loadVisible)
 * ⚠️ ไม่มี endpoint ไหนในระบบที่คืนรูปลายเซ็นของคนอื่นแบบ "ขอตาม userId" ได้ — ดู routes/signatures.js
 */
router.get("/:id/signatures", verifyToken, async (req, res) => {
  try {
    const doc = await loadVisible(req, res);
    if (!doc) return;
    const seals = {
      requester: doc.signatures?.requester,
      reviewer: doc.signatures?.reviewer,
      approver: doc.signatures?.approver,
      disburser: doc.signatures?.disburser,
    };
    const images = await imagesFor(Object.values(seals));
    const out = {};
    Object.entries(seals).forEach(([role, seal]) => {
      const img = seal?.hash ? images.get(seal.hash) : null;
      if (!img) return;
      out[role] = { image: img.image, width: img.width, height: img.height, name: seal.name, position: seal.position, signedAt: seal.signedAt };
    });
    res.json({ signatures: out });
  } catch (err) {
    console.error("❌ ดึงลายเซ็นในใบไม่สำเร็จ:", err);
    res.status(500).json({ message: "ดึงลายเซ็นในใบไม่สำเร็จ" });
  }
});

/**
 * แก้ไขใบ (เฉพาะตอนรออนุมัติ/ถูกตีกลับ)
 * ✅ ใบที่ถูกตีกลับ เมื่อแก้แล้วจะกลับไปรออนุมัติทันที (= ส่งใหม่) พร้อมแจ้งหัวหน้า
 */
router.put("/:id", verifyToken, upload.array("files", 15), async (req, res) => {
  try {
    const doc = await loadVisible(req, res);
    if (!doc) return;
    if (!canEdit(req, doc)) {
      return res.status(409).json({ message: "แก้ไขได้เฉพาะใบที่รออนุมัติหรือถูกตีกลับเท่านั้น" });
    }
    const me = actor(req);
    const wasRejected = doc.status === "rejected";
    const requesterBefore = String(doc.requester?.userId || "");
    const before = ML.snap(doc);

    if (req.body.subject !== undefined) {
      const subject = String(req.body.subject || "").trim().slice(0, 300);
      if (!subject) return res.status(400).json({ message: "กรุณาระบุเรื่อง" });
      doc.subject = subject;
    }
    if (req.body.to !== undefined) doc.to = String(req.body.to || "").trim().slice(0, 120);
    if (req.body.note !== undefined) doc.note = String(req.body.note || "").trim().slice(0, 1000);
    if (req.body.position !== undefined) doc.requester.position = String(req.body.position || "").trim().slice(0, 80);
    if (req.body.docDate !== undefined) doc.docDate = parseDay(req.body.docDate) || doc.docDate;

    if (req.body.items !== undefined) {
      const items = await withPersons(sanitizeItems(req.body.items, doc.kind));
      // ⚠️ ใบสำรองจ่ายต้องมีรายการและยอด > 0 เหมือนใบ Advance — "ไม่ได้ใช้เงินเลย" ใช้ได้เฉพาะใบที่
      // เคลียร์ Advance (เงินออกไปแล้วจริง) ส่วนใบสำรองจ่ายยอด 0 ไม่มีอะไรให้จ่ายคืน = ไม่ควรมีใบ
      const needItems = isStandalone(doc);
      if (needItems && !items.length) {
        return res.status(400).json({ message: "กรุณาเพิ่มรายการอย่างน้อย 1 รายการ" });
      }
      const total = sumItems(items);
      if (needItems && total <= 0) return res.status(400).json({ message: "ยอดที่ขอเบิกต้องมากกว่า 0 บาท" });
      if (doc.kind === "claim" && !needItems && !items.length && !doc.note) {
        return res.status(400).json({ message: "กรุณาเพิ่มรายการที่ใช้จริง หรือระบุหมายเหตุหากไม่ได้ใช้เงินเลย" });
      }
      doc.items = items;
      doc.total = total;
      if (doc.kind === "claim" && !isContractor(doc)) doc.difference = money(total - (doc.advance?.total || 0));
    }

    // ✅ ใบค่าจ้างผู้รับเหมา — ข้อมูลผู้รับเหมา · งวดงาน · ยอดหัก · บัญชีรับเงิน แล้วคำนวณยอดสุทธิใหม่ทุกครั้ง
    if (isContractor(doc)) {
      if (req.body.contractorName !== undefined) {
        const c = readContractor(req.body);
        if (c.error) return res.status(400).json({ message: c.error });
        doc.contractor = c.contractor;
      }
      if (req.body.installmentNo !== undefined || req.body.contractValue !== undefined) {
        const inst = readInstallment(req.body);
        if (inst.error) return res.status(400).json({ message: inst.error });
        doc.installment = inst.installment;
        doc.contractValue = inst.contractValue;
      }
      const cur = doc.deductions || {};
      const m = contractorMoney(doc.total, {
        vatRate: req.body.vatRate ?? cur.vatRate, whtRate: req.body.whtRate ?? cur.whtRate, deposit: req.body.deposit ?? cur.deposit,
      });
      if (m.error) return res.status(400).json({ message: m.error });
      doc.deductions = m.deductions;
      doc.difference = m.net;
    }

    // ✅ ใบ Advance และใบสำรองจ่าย เป็น "ใบที่ตั้งต้นเอง" — ผูกงาน/เปลี่ยนผู้เบิกได้
    // ⚠️ ใบเคลมที่เคลียร์ Advance ทำสองอย่างนี้ไม่ได้ ทั้งงานและผู้เบิกต้องตามใบ Advance เสมอ
    if (isStandalone(doc)) {
      if (isContractor(doc) && (req.body.eventIds !== undefined || req.body.eventId !== undefined)) {
        const rr = await resolveJobRanges(req.body.eventIds ?? req.body.eventId);
        if (rr.error) return res.status(400).json({ message: rr.error });
        doc.eventId = rr.linked.eventId;
        doc.jobKey = rr.linked.jobKey;
        doc.jobGroupKey = rr.linked.jobGroupKey || "";
        doc.job = rr.linked.job;
        doc.jobRanges = rr.ranges;
      } else if (req.body.eventIds !== undefined || req.body.eventId !== undefined) {
        const jl = await resolveJobList(req.body);
        if (jl.error) return res.status(400).json({ message: jl.error });
        const linked = jl.linked;
        if (doc.kind === "advance") {
          // 🔒 ย้ายใบไปผูกงานที่มีใบ Advance อยู่แล้วไม่ได้ (ไม่นับตัวเอง — แก้ใบเดิมโดยไม่เปลี่ยนงานต้องผ่าน)
          const dup = await findActiveAdvanceForJobs(jl.list, doc._id);
          if (dup) return res.status(409).json({ message: duplicateAdvanceMessage(dup.adv) });
          doc.activeAdvanceJob = linked.jobKey || undefined;
        }
        doc.eventId = linked.eventId;
        doc.jobKey = linked.jobKey;
        doc.jobGroupKey = linked.jobGroupKey || "";
        doc.job = linked.job;
        doc.jobs = jl.jobs;
      }
      if (doc.kind === "advance" && req.body.dueClearAt !== undefined) doc.dueClearAt = parseDay(req.body.dueClearAt);
      const requesterId = String(req.body.requesterId || "").trim();
      if (requesterId && requesterId !== doc.requester.userId) {
        if (!can(req.user, "viewAllExpenses")) {
          return res.status(403).json({ message: "เฉพาะแอดมิน/ผู้จัดการเท่านั้นที่เปลี่ยนผู้เบิกได้" });
        }
        const u = /^[a-f0-9]{24}$/i.test(requesterId) ? await User.findById(requesterId).lean() : null;
        if (!u) return res.status(400).json({ message: "ไม่พบผู้เบิกที่เลือก" });
        doc.requester = { userId: String(u._id), name: personName(u), position: String(req.body.position || "").trim() || positionOf(u) };
      }
    }

    // ✅ บัญชีรับเงินของผู้เบิก (ทั้งใบ Advance และใบเคลม) — ส่ง payToAccountId เฉพาะตอนผู้ใช้เปลี่ยน
    // (ไม่ส่ง = คงสำเนาเดิมไว้ เช่นบัญชีนั้นถูกลบจากทะเบียนไปแล้ว ใบเดิมต้องยังแก้ช่องอื่นได้)
    // ⚠️ ผู้เบิกเปลี่ยน (แอดมินเปลี่ยนคน) แต่บัญชีเดิมเป็นของคนเก่า → ล้างทิ้ง กันโอนเงินผิดคน
    if (isContractor(doc)) {
      // ⚠️ บัญชีผู้รับเหมากรอกเองในใบ (ไม่ได้มาจากทะเบียนบัญชีพนักงาน) — ส่งมาเมื่อไรตรวจใหม่ทั้งชุด
      if (req.body.payBankCode !== undefined) {
        const r = readContractorPayTo(req.body);
        if (r.error) return res.status(400).json({ message: r.error });
        doc.payTo = r.payTo;
      }
    } else {
      if (req.body.payToAccountId !== undefined) {
        const r = await resolvePayTo(req.body.payToAccountId, doc.requester.userId);
        if (r.error) return res.status(400).json({ message: r.error });
        doc.payTo = r.payTo;
      } else if (doc.requester.userId !== requesterBefore && doc.payTo?.accountId) {
        doc.payTo = { ...EMPTY_PAY_TO };
      }
    }

    // ⚠️ ส่งใหม่หลังถูกตีกลับ = ไฟล์ของรอบ "ส่งใหม่" ไม่ใช่รอบออกใบครั้งแรก
    await attachUploads(req, doc, me, isContractor(doc) ? "invoice" : doc.kind === "claim" ? "receipt" : "other", wasRejected ? "resubmitted" : "created");

    // ⚠️ เปลี่ยนผู้เบิก = ลายเซ็นของคนเดิมต้องหลุดออกจากใบทันที (เหตุผลเดียวกับบัญชีรับเงิน)
    if (doc.requester.userId !== requesterBefore && doc.signatures?.requester?.hash) {
      doc.set("signatures.requester", { userId: "", name: "", position: "", signedAt: null, hash: "" });
    }
    // ✅ ติ๊ก "ไม่ใช้ลายเซ็น" ตอนแก้ใบ = ถอดลายเซ็นออกจากใบทันที (เจ้าตัวถอนเจตนาลงนามของตัวเอง)
    if (req.body.useSignature !== undefined && !wantsSignature(req) && String(doc.requester?.userId || "") === String(req.userId)) {
      doc.set("signatures.requester", { userId: "", name: "", position: "", signedAt: null, hash: "" });
    }
    // ✅ ส่งใหม่หลังถูกตีกลับ = การลงนามครั้งใหม่ (เนื้อหาในใบเปลี่ยนไปแล้ว ลายเซ็นต้องมีเวลาใหม่)
    // ✅ แก้ใบที่ยังรออนุมัติแล้วเพิ่งติ๊กใช้ลายเซ็น ก็ต้องผนึกให้ ณ ตอนนั้น
    if (wasRejected || (req.body.useSignature !== undefined && wantsSignature(req) && !doc.signatures?.requester?.hash)) {
      await sealRequester(req, doc);
    }

    const changes = [
      ...ML.diff(before, doc, ML.SPECS.expense),
      ...ML.diffItems(before.items, doc.items, { name: "description", qty: "qty", unit: "unit", price: "unitPrice", amount: "amount" }),
    ];
    const changed = changes.length ? ` · ${ML.changesText(changes)}` : "";
    if (wasRejected) {
      doc.status = "pending";
      doc.submittedAt = new Date();
      doc.rejectReason = "";
      log(doc, "resubmitted", `แก้ไขและส่งใหม่ · ${fullBaht(doc.total)}${changed}`, me);
    } else {
      log(doc, "updated", `แก้ไขใบ · ${fullBaht(doc.total)}${changed}`, me);
    }
    await doc.save();
    await ML.record(req, { ...moneyRef(doc), changes });

    if (wasRejected) {
      // ✅ ส่งใหม่ = เริ่มขั้นตรวจสอบใหม่ทั้งสาย (ผลตรวจ/อนุมัติเดิมถูกล้างไปตอนตีกลับแล้ว)
      notifyNextStep("review", doc, me, { lead: "ส่งใหม่หลังแก้ไข" });
    }
    res.json({ expense: await withFullNames(doc.toObject()) });
  } catch (err) {
    if (isAdvanceLockConflict(err)) {
      return res.status(409).json({ message: "ช่วงงานนี้มีใบเบิก Advance อยู่แล้ว — 1 ช่วงงานออกได้ 1 ใบ (ช่วงอื่นเบิกแยกได้)" });
    }
    console.error("❌ แก้ไขใบเบิกไม่สำเร็จ:", err);
    res.status(500).json({ message: "แก้ไขไม่สำเร็จ" });
  }
});

/**
 * ขั้นที่ 2 — ตรวจสอบใบ (แอดมินช่าง / ผู้จัดการแผนกช่าง)
 *
 * ใบที่ผ่านขั้นนี้ขึ้นสถานะ "ตรวจสอบแล้ว รออนุมัติ" และลายเซ็นลงช่อง "ผู้ตรวจสอบ" ของใบ PDF
 * ✅ ผู้ใช้สั่ง: "พอแอดมินอนุมัติตรวจสอบเสร็จ ให้ส่งแจ้งเตือนแค่ผู้จัดการที่อนุมัติ แล้วจัดการต่อ"
 * ⚠️ ตรวจสอบใบของตัวเองไม่ได้ (เว้นแต่มีสิทธิ์ approveOwnExpense)
 */
router.post("/:id/review", verifyToken, async (req, res) => {
  try {
    if (!can(req.user, "reviewExpense")) {
      return res.status(403).json({ message: `คุณไม่มีสิทธิ์ตรวจสอบใบเบิก — ขั้นนี้เป็นของ ${stepOwnersLabel("review")}` });
    }
    const doc = await loadVisible(req, res);
    if (!doc) return;
    if (doc.status !== "pending") {
      return res.status(409).json({
        message: doc.status === "reviewed" ? "ใบนี้ผ่านการตรวจสอบแล้ว รอผู้จัดการอนุมัติ" : "ตรวจสอบได้เฉพาะใบที่รอตรวจสอบเท่านั้น",
      });
    }
    if (blockSelfApproval(req, doc)) return res.status(403).json({ message: "ไม่สามารถตรวจสอบใบของตัวเองได้ — ให้หัวหน้าท่านอื่นเป็นผู้ตรวจสอบ" });

    const me = actor(req);
    const note = String(req.body?.note || "").trim().slice(0, 500);
    doc.status = "reviewed";
    doc.reviewedBy = { userId: me.userId, name: me.name };
    doc.reviewedAt = new Date();
    // ✅ ลายเซ็นผู้ตรวจสอบ — ผนึกตอนกดตรวจสอบเท่านั้น และเฉพาะเมื่อผู้ตรวจสอบติ๊กเลือกใช้
    const reviewerSeal = wantsSignature(req)
      ? await sealFor(req.userId, { name: fullNameOf(req.user) || me.name, position: positionOf(req.user) })
      : null;
    if (reviewerSeal) doc.set("signatures.reviewer", reviewerSeal);
    log(doc, "reviewed", `ตรวจสอบแล้ว ${fullBaht(doc.total)}${note ? ` · ${note}` : ""}`, me);
    await doc.save();

    // ✅ ขั้น 2 → 3: แจ้ง "เฉพาะผู้อนุมัติ" (ผู้จัดการแผนกช่าง) ตามที่ผู้ใช้กำหนด — ผู้เบิกดูความคืบหน้าในใบได้เอง
    notifyNextStep("approve", doc, me, { prevBy: `ตรวจสอบโดย ${fullNameOf(req.user)}${note ? ` (${note})` : ""}` });
    res.json({ expense: await withFullNames(doc.toObject()) });
  } catch (err) {
    console.error("❌ ตรวจสอบใบเบิกไม่สำเร็จ:", err);
    res.status(500).json({ message: "ตรวจสอบไม่สำเร็จ" });
  }
});

/**
 * ขั้นที่ 3 — อนุมัติ (ผู้จัดการแผนกช่าง)
 * ✅ ผู้ใช้สั่ง: "หลังจากผู้จัดการอนุมัติ ให้แจ้งเตือนผู้จัดการ และกรรมการผู้จัดการ ดำเนินการ (อนุมัติเบิกจ่าย) ได้"
 * ⚠️ ใบเคลมที่ใช้พอดีกับยอด Advance (ส่วนต่าง 0) ไม่มีเงินต้องเคลื่อนไหว → ปิดจบในขั้นนี้ ไม่ส่งไปขั้น 4
 */
router.post("/:id/approve", verifyToken, async (req, res) => {
  try {
    if (!can(req.user, "approveExpense")) {
      return res.status(403).json({ message: `คุณไม่มีสิทธิ์อนุมัติใบเบิก — ขั้นนี้เป็นของ ${stepOwnersLabel("approve")}` });
    }
    const doc = await loadVisible(req, res);
    if (!doc) return;
    // 🔒 ต้องผ่านการตรวจสอบก่อนเสมอ ข้ามขั้นไม่ได้ — นี่คือหัวใจของการแยกเป็น 2 ขั้น
    if (doc.status !== "reviewed") {
      return res.status(409).json({
        message: doc.status === "pending"
          ? "ใบนี้ยังไม่ผ่านการตรวจสอบ — ต้องให้ผู้ตรวจสอบกดตรวจสอบก่อน"
          : "อนุมัติได้เฉพาะใบที่ตรวจสอบแล้วเท่านั้น",
      });
    }
    if (blockSelfApproval(req, doc)) return res.status(403).json({ message: "ไม่สามารถอนุมัติใบของตัวเองได้ — ให้หัวหน้าท่านอื่นเป็นผู้อนุมัติ" });
    // 🔒 คนที่ตรวจสอบใบนี้จะมาอนุมัติเองได้เฉพาะผู้ที่มีสิทธิ์ approveOwnReview (ผู้จัดการ)
    // ✅ ผู้ใช้สั่งให้ผู้จัดการกดได้ทั้งสองขั้น — ส่วนคนอื่นยังต้องให้คนที่สองสอบทานเหมือนเดิม
    if (String(doc.reviewedBy?.userId || "") === String(req.userId) && !can(req.user, "approveOwnReview")) {
      return res.status(403).json({ message: "คุณเป็นผู้ตรวจสอบใบนี้แล้ว — ให้หัวหน้าท่านอื่นเป็นผู้อนุมัติขั้นสุดท้าย" });
    }

    const me = actor(req);
    const note = String(req.body?.note || "").trim().slice(0, 500);
    doc.approvedBy = { userId: me.userId, name: me.name };
    doc.approvedAt = new Date();
    // ✅ ลายเซ็นผู้อนุมัติ — ผนึกตอนกดอนุมัติเท่านั้น และเฉพาะเมื่อผู้อนุมัติติ๊กเลือกใช้
    const approverSeal = wantsSignature(req)
      ? await sealFor(req.userId, { name: fullNameOf(req.user) || me.name, position: positionOf(req.user) })
      : null;
    if (approverSeal) doc.set("signatures.approver", approverSeal);

    let advance = null;
    if (doc.kind === "advance") {
      doc.status = "approved";
      log(doc, "approved", `อนุมัติ ${fullBaht(doc.total)}${note ? ` · ${note}` : ""}`, me);
    } else {
      advance = doc.advanceId ? await Expense.findById(doc.advanceId) : null;
      // ⚠️ คำนวณส่วนต่างใหม่จากยอด snapshot ตอนอนุมัติเสมอ (กันกรณีแก้รายการแล้วค่าเก่าค้าง)
      if (isContractor(doc)) {
        const m = contractorMoney(doc.total, doc.deductions || {});
        if (m.error) return res.status(409).json({ message: m.error });
        doc.deductions = m.deductions;
        doc.difference = m.net;
      } else {
        doc.difference = money(doc.total - (doc.advance?.total || 0));
      }
      if (doc.difference === 0) {
        // ✅ ไม่มีส่วนต่าง = จบในขั้นเดียว ไม่ต้องให้หัวหน้ากด "ชำระส่วนต่าง 0 บาท" อีกรอบ
        doc.status = "settled";
        doc.payment = { method: "other", ref: "", note: isContractor(doc) ? "หักมัดจำครบ ไม่มียอดจ่าย" : "ไม่มีส่วนต่าง", at: new Date(), by: { userId: me.userId, name: me.name } };
        log(doc, "approved", isContractor(doc)
          ? `อนุมัติ · หักมัดจำ/เบิกล่วงหน้าครบยอด ไม่มียอดต้องจ่าย${note ? ` · ${note}` : ""}`
          : `อนุมัติ · ใช้จริงพอดีกับยอด Advance${note ? ` · ${note}` : ""}`, me);
        if (advance) {
          advance.status = "cleared";
          log(advance, "cleared", `เคลียร์เรียบร้อยด้วย ${doc.docNo}`, me);
        }
      } else {
        doc.status = "approved";
        const waitText = isContractor(doc) ? "รอจ่ายค่าจ้างสุทธิ" : isReimburse(doc) ? "รอจ่ายคืน" : doc.difference > 0 ? "รอจ่ายเพิ่ม" : "รอรับคืน";
        log(doc, "approved", `อนุมัติ · ${waitText} ${fullBaht(Math.abs(doc.difference))}${note ? ` · ${note}` : ""}`, me);
      }
    }
    await doc.save();
    if (advance) await advance.save();

    if (doc.status === "settled") {
      // ✅ ไม่มีส่วนต่าง = จบสายงานแล้ว — แจ้งผู้เบิกว่าเคลียร์เรียบร้อย (ไม่มีขั้นอนุมัติเบิกจ่ายให้ใครทำต่อ)
      notifyUsers(ownersOf(doc), me, {
        title: isContractor(doc) ? "🏁 ปิดใบเบิกค่าจ้าง (ไม่มียอดต้องจ่าย)" : "🏁 เคลียร์ Advance เรียบร้อย",
        body: (isContractor(doc)
          ? [`${doc.docNo} · ${doc.contractor?.name || ""}`, `ค่าจ้าง ${fullBaht(doc.total)} หักมัดจำ/เบิกล่วงหน้าครบยอด`, `อนุมัติโดย ${fullNameOf(req.user)}`]
          : [
            `${doc.docNo} · เคลียร์ ${doc.advance?.docNo || "Advance"}`,
            `ใช้จริง ${fullBaht(doc.total)} พอดีกับยอดที่เบิก — ไม่มีส่วนต่าง`,
            `อนุมัติโดย ${fullNameOf(req.user)}`,
          ]).join("\n"),
        url: urlOf(doc),
        tag: `expense-${doc._id}`,
      });
    } else {
      // ✅ ขั้น 3 → 4: แจ้งผู้อนุมัติเบิกจ่าย (ผู้จัดการแผนกช่าง + กรรมการผู้จัดการ)
      notifyNextStep("disburse", doc, me, { prevBy: `อนุมัติโดย ${fullNameOf(req.user)}${note ? ` (${note})` : ""}` });
    }
    res.json({ expense: await withFullNames(doc.toObject()) });
  } catch (err) {
    console.error("❌ อนุมัติใบเบิกไม่สำเร็จ:", err);
    res.status(500).json({ message: "อนุมัติไม่สำเร็จ" });
  }
});

/**
 * ตีกลับให้ผู้เบิกแก้ไข — ✅ ทำได้ "ในขั้นที่ตัวเองรับผิดชอบ" เท่านั้น
 *   รอตรวจสอบ → ผู้ตรวจสอบ · รออนุมัติ → ผู้อนุมัติ · รออนุมัติเบิกจ่าย → ผู้อนุมัติเบิกจ่าย
 * ⚠️ แอดมินช่างตีกลับใบที่ผู้จัดการอนุมัติไปแล้วไม่ได้ (ข้ามอำนาจขั้นที่สูงกว่า)
 */
router.post("/:id/reject", verifyToken, async (req, res) => {
  try {
    if (!isProcessor(req)) return res.status(403).json({ message: "คุณไม่มีสิทธิ์ตีกลับใบเบิก" });
    const doc = await loadVisible(req, res);
    if (!doc) return;
    const step = STEP_OF_STATUS[doc.status];
    if (!step) {
      return res.status(409).json({ message: "ตีกลับได้เฉพาะใบที่อยู่ระหว่างตรวจสอบ อนุมัติ หรืออนุมัติเบิกจ่ายเท่านั้น" });
    }
    if (!canActOnCurrentStep(req, doc)) {
      return res.status(403).json({ message: `ใบนี้อยู่ขั้น "${STEP[step].label}" — ผู้ที่ตีกลับได้คือ ${stepOwnersLabel(step)}` });
    }
    const reason = String(req.body?.reason || "").trim().slice(0, 500);
    if (!reason) return res.status(400).json({ message: "กรุณาระบุเหตุผลที่ตีกลับ เพื่อให้ผู้เบิกแก้ได้ถูกจุด" });

    const me = actor(req);
    // แจ้งคนที่ลงนามขั้นก่อนหน้าด้วย (ใบที่เขาตรวจ/อนุมัติไปถูกตีกลับ) — เก็บไว้ก่อนล้าง
    const priorSigners = [doc.reviewedBy?.userId, doc.approvedBy?.userId];
    const rejectedAt = STEP[step].label;
    /**
     * ⚠️ ใบถูกตีกลับ = เนื้อหาจะถูกแก้ ผลตรวจสอบ/อนุมัติเดิมใช้ไม่ได้อีก ต้องล้างทั้งชื่อและลายเซ็นทุกขั้น
     * ไม่งั้นใบที่แก้ยอดใหม่จะยังมีลายเซ็นผู้ตรวจสอบ/ผู้อนุมัติของเนื้อหาชุดเก่าค้างอยู่
     */
    const emptySeal = { userId: "", name: "", position: "", signedAt: null, hash: "" };
    if (doc.reviewedBy?.userId) {
      doc.reviewedBy = { userId: "", name: "" };
      doc.reviewedAt = null;
      doc.set("signatures.reviewer", emptySeal);
    }
    if (doc.approvedBy?.userId) {
      doc.approvedBy = { userId: "", name: "" };
      doc.approvedAt = null;
      doc.set("signatures.approver", emptySeal);
    }
    doc.status = "rejected";
    doc.rejectedBy = { userId: me.userId, name: me.name };
    doc.rejectedAt = new Date();
    doc.rejectReason = reason;
    log(doc, "rejected", `ตีกลับ (ขั้น${rejectedAt}) · ${reason}`, me);
    await doc.save();

    notifyUsers([...ownersOf(doc), ...priorSigners], me, {
      title: `↩️ ${labelOf(doc)}ถูกตีกลับ · ขั้น${rejectedAt}`,
      body: [
        `${doc.docNo} · ${doc.subject}`,
        `เหตุผล: ${reason}`,
        `ตีกลับโดย ${fullNameOf(req.user)}`,
        "ผู้เบิกแก้ไขแล้วกดส่งใหม่ได้ทันที — ใบจะเริ่มที่ขั้นตรวจสอบอีกครั้ง",
      ].join("\n"),
      url: urlOf(doc),
      tag: `expense-${doc._id}`,
      renotify: true,
    });
    res.json({ expense: await withFullNames(doc.toObject()) });
  } catch (err) {
    console.error("❌ ตีกลับใบเบิกไม่สำเร็จ:", err);
    res.status(500).json({ message: "ตีกลับไม่สำเร็จ" });
  }
});

const PAYMENT_LABEL = { transfer: "โอนเงิน", cash: "เงินสด", cheque: "เช็ค", other: "อื่นๆ" };

const readPayment = (req, me) => ({
  method: Expense.PAYMENT_METHODS.includes(req.body?.method) ? req.body.method : "transfer",
  ref: String(req.body?.ref || "").trim().slice(0, 120),
  note: String(req.body?.note || "").trim().slice(0, 500),
  at: parseDay(req.body?.paidAt) || todayNoonUtc(),
  by: { userId: me.userId, name: me.name },
});

/** ข้อความตอบกลับเมื่อพยายามอนุมัติเบิกจ่ายใบที่ยังไม่ถึงขั้น */
const notReadyToDisburse = (doc) => ({
  pending: "ใบนี้ยังไม่ผ่านการตรวจสอบ — ต้องผ่านขั้นตรวจสอบและอนุมัติก่อน",
  reviewed: "ใบนี้ยังไม่ได้รับอนุมัติจากผู้จัดการ — อนุมัติเบิกจ่ายได้หลังขั้นอนุมัติเท่านั้น",
  rejected: "ใบนี้ถูกตีกลับอยู่",
  paid: "ใบนี้อนุมัติเบิกจ่ายไปแล้ว",
  clearing: "ใบนี้อนุมัติเบิกจ่ายไปแล้ว",
  cleared: "ใบนี้เคลียร์เรียบร้อยแล้ว",
  settled: "ใบนี้ปิดส่วนต่างเรียบร้อยแล้ว",
  cancelled: "ใบนี้ถูกยกเลิกแล้ว",
}[doc.status] || "อนุมัติเบิกจ่ายได้เฉพาะใบที่อนุมัติแล้วเท่านั้น");

/** ลายเซ็นผู้อนุมัติเบิกจ่าย (ขั้น 4) — ผนึกเฉพาะเมื่อผู้กดติ๊กเลือกใช้ */
const sealDisburser = async (req, doc, me) => {
  if (!wantsSignature(req)) return;
  const seal = await sealFor(req.userId, { name: fullNameOf(req.user) || me.name, position: positionOf(req.user) });
  if (seal) doc.set("signatures.disburser", seal);
};

const paymentText = (p) => `${PAYMENT_LABEL[p.method] || "อื่นๆ"}${p.ref ? ` ${p.ref}` : ""} · ${thaiDate(p.at)}`;

/** ขั้นที่ 4 — อนุมัติเบิกจ่าย ใบ Advance (อนุมัติแล้ว → จ่ายเงินแล้ว รอเคลียร์) */
router.post("/:id/pay", verifyToken, upload.array("files", 5), async (req, res) => {
  try {
    if (!can(req.user, "disburseExpense")) {
      return res.status(403).json({ message: `คุณไม่มีสิทธิ์อนุมัติเบิกจ่าย — ขั้นนี้เป็นของ ${stepOwnersLabel("disburse")}` });
    }
    const doc = await loadVisible(req, res);
    if (!doc) return;
    if (doc.kind !== "advance") return res.status(400).json({ message: "บันทึกจ่ายเงินได้เฉพาะใบ Advance" });
    if (doc.status !== "approved") return res.status(409).json({ message: notReadyToDisburse(doc) });
    if (blockSelfApproval(req, doc)) return res.status(403).json({ message: "ไม่สามารถอนุมัติเบิกจ่ายใบของตัวเองได้" });

    const me = actor(req);
    doc.payment = readPayment(req, me);
    doc.status = "paid";
    await sealDisburser(req, doc, me);
    // ✅ กำหนดเคลียร์: ใช้ค่าที่ระบุ ถ้าไม่ระบุและใบยังไม่มี = วันจ่าย + 7 วัน (ใช้ยิงเตือนรายวัน)
    const due = parseDay(req.body?.dueClearAt);
    if (due) doc.dueClearAt = due;
    else if (!doc.dueClearAt) doc.dueClearAt = moment(doc.payment.at).add(await clearDays(), "days").toDate();
    await attachUploads(req, doc, me, "transfer_slip", "pay");
    log(doc, "paid", `อนุมัติเบิกจ่าย · จ่ายเงิน ${fullBaht(doc.total)} (${PAYMENT_LABEL[doc.payment.method]}${doc.payment.ref ? ` ${doc.payment.ref}` : ""})`, me);
    await doc.save();

    notifyUsers(ownersOf(doc), me, {
      title: "💸 อนุมัติเบิกจ่ายแล้ว · ได้รับเงิน Advance",
      body: [
        `${doc.docNo} · ${doc.subject}`,
        `จ่ายเงิน ${fullBaht(doc.total)} (${paymentText(doc.payment)})`,
        `อนุมัติเบิกจ่ายโดย ${fullNameOf(req.user)}`,
        `กรุณาส่งใบเคลมพร้อมใบเสร็จภายใน ${thaiDate(doc.dueClearAt)}`,
      ].join("\n"),
      url: urlOf(doc),
      tag: `expense-${doc._id}`,
      renotify: true,
    });
    res.json({ expense: await withFullNames(doc.toObject()) });
  } catch (err) {
    console.error("❌ บันทึกจ่ายเงินไม่สำเร็จ:", err);
    res.status(500).json({ message: "บันทึกจ่ายเงินไม่สำเร็จ" });
  }
});

/** ขั้นที่ 4 — อนุมัติเบิกจ่าย ใบเคลม/ใบสำรองจ่าย (จ่ายเพิ่ม / รับคืน / จ่ายคืน) → ใบ Advance เคลียร์เรียบร้อย */
router.post("/:id/settle", verifyToken, upload.array("files", 5), async (req, res) => {
  try {
    if (!can(req.user, "disburseExpense")) {
      return res.status(403).json({ message: `คุณไม่มีสิทธิ์อนุมัติเบิกจ่าย — ขั้นนี้เป็นของ ${stepOwnersLabel("disburse")}` });
    }
    const doc = await loadVisible(req, res);
    if (!doc) return;
    if (doc.kind !== "claim") return res.status(400).json({ message: "ปิดส่วนต่างได้เฉพาะใบเคลม" });
    if (doc.status !== "approved") return res.status(409).json({ message: notReadyToDisburse(doc) });
    if (blockSelfApproval(req, doc)) return res.status(403).json({ message: "ไม่สามารถอนุมัติเบิกจ่ายใบของตัวเองได้" });

    const me = actor(req);
    doc.payment = readPayment(req, me);
    doc.status = "settled";
    await sealDisburser(req, doc, me);
    await attachUploads(req, doc, me, "transfer_slip", "settle");
    const diffText = isContractor(doc)
      ? `จ่ายค่าจ้างผู้รับเหมา ${doc.contractor?.name || ""} สุทธิ ${fullBaht(doc.difference)}`
      : isReimburse(doc)
      ? `จ่ายคืนค่าสำรองจ่าย ${fullBaht(doc.difference)}`
      : doc.difference > 0 ? `จ่ายเพิ่ม ${fullBaht(doc.difference)}` : `รับคืน ${fullBaht(-doc.difference)}`;
    log(doc, "settled", `${diffText} (${PAYMENT_LABEL[doc.payment.method]}${doc.payment.ref ? ` ${doc.payment.ref}` : ""})`, me);

    const advance = doc.advanceId ? await Expense.findById(doc.advanceId) : null;
    if (advance) {
      advance.status = "cleared";
      log(advance, "cleared", `เคลียร์เรียบร้อยด้วย ${doc.docNo} · ${diffText}`, me);
    }
    await doc.save();
    if (advance) await advance.save();

    const title = isContractor(doc)
      ? "💸 อนุมัติเบิกจ่ายแล้ว · จ่ายค่าจ้างผู้รับเหมา"
      : isReimburse(doc)
      ? "💸 อนุมัติเบิกจ่ายแล้ว · ได้รับเงินคืนค่าสำรองจ่าย"
      : doc.difference > 0
        ? "💸 อนุมัติเบิกจ่ายแล้ว · ได้รับส่วนต่างเพิ่ม"
        : "🏁 ยืนยันรับเงินคืนแล้ว · เคลียร์ Advance เรียบร้อย";
    notifyUsers(ownersOf(doc), me, {
      title,
      body: [
        `${doc.docNo}${doc.advance?.docNo ? ` · เคลียร์ ${doc.advance.docNo}` : ` · ${doc.subject}`}`,
        `${diffText} (${paymentText(doc.payment)})`,
        `${doc.difference < 0 && !isStandalone(doc) ? "ยืนยันรับเงินโดย" : "อนุมัติเบิกจ่ายโดย"} ${fullNameOf(req.user)}`,
        "ปิดรายการเรียบร้อย",
      ].join("\n"),
      url: urlOf(doc),
      tag: `expense-${doc._id}`,
      renotify: true,
    });
    res.json({ expense: await withFullNames(doc.toObject()) });
  } catch (err) {
    console.error("❌ ปิดส่วนต่างไม่สำเร็จ:", err);
    res.status(500).json({ message: "ปิดส่วนต่างไม่สำเร็จ" });
  }
});

/**
 * ย้อนขั้นอนุมัติ 1 ขั้น — ✅ (15 พ.ย. 2569 ผู้ใช้: "ใบเบิก/เคลม ให้ย้อนกลับได้ เวลากดอนุมัติขั้นสุดท้าย เพราะบางทีกดผิดแล้วไปเลย · ให้ได้เฉพาะ Super Admin")
 *   🔒 เฉพาะ Super Admin (Role ในระบบ) · ต้องใส่เหตุผล · เก็บประวัติในใบทุกครั้ง
 *   ตรวจสอบแล้ว → รอตรวจสอบ · อนุมัติแล้ว → รออนุมัติ
 *   Advance จ่ายเงินแล้ว → รออนุมัติเบิกจ่าย (ยังไม่มีใบเคลม) · ใบเคลมปิดแล้ว → ขั้นก่อนหน้า + ใบ Advance กลับไปรอเคลียร์
 *   ⚠️ ไฟล์ที่แนบตอนจ่าย (สลิป) ยังอยู่ในใบ — ลบเองได้ถ้าไม่ใช้
 */
const REVERT_LABEL = { pending: "รอตรวจสอบ", reviewed: "รออนุมัติ", approved: "รออนุมัติเบิกจ่าย", paid: "จ่ายเงินแล้ว", settled: "ปิดรายการแล้ว" };
router.post("/:id/revert", verifyToken, async (req, res) => {
  try {
    if (!isSuperAdmin(req.user)) return res.status(403).json({ message: "ย้อนขั้นอนุมัติได้เฉพาะ Super Admin" });
    const doc = await loadVisible(req, res);
    if (!doc) return;
    const reason = String(req.body?.reason || "").trim().slice(0, 300);
    if (!reason) return res.status(400).json({ message: "กรุณาระบุเหตุผลที่ย้อนขั้น" });

    const me = actor(req);
    const from = doc.status;
    let to = "";
    let advance = null;
    const clearReview = () => { doc.reviewedBy = undefined; doc.reviewedAt = null; doc.set("signatures.reviewer", undefined); };
    const clearApprove = () => { doc.approvedBy = undefined; doc.approvedAt = null; doc.set("signatures.approver", undefined); };
    const clearPayment = () => { doc.payment = undefined; doc.set("signatures.disburser", undefined); };

    if (from === "reviewed") {
      to = "pending"; clearReview();
    } else if (from === "approved") {
      to = "reviewed"; clearApprove();
    } else if (doc.kind === "advance" && from === "paid") {
      to = "approved"; clearPayment(); doc.dueClearAt = null;
    } else if (doc.kind === "claim" && from === "settled") {
      // ปิดตอนกดอนุมัติเลย (ไม่มีส่วนต่าง) → ย้อนไปรออนุมัติ · ปิดตอนอนุมัติเบิกจ่าย → ย้อนไปรออนุมัติเบิกจ่าย
      const lastStep = [...(doc.activityLog || [])].reverse().find((l) => ["approved", "settled"].includes(l.action))?.action;
      clearPayment();
      if (lastStep === "approved") { to = "reviewed"; clearApprove(); } else to = "approved";
      advance = doc.advanceId ? await Expense.findById(doc.advanceId) : null;
      if (advance && advance.status === "cleared") {
        advance.status = "clearing";
        log(advance, "reverted", `ใบเคลม ${doc.docNo} ถูกย้อนขั้น — กลับไปรอเคลียร์`, me);
      } else advance = null;
    } else if (doc.kind === "advance" && ["clearing", "cleared"].includes(from)) {
      return res.status(409).json({ message: `ใบ Advance นี้มีใบเคลมแล้ว (${doc.claimDocNo || "ใบเคลม"}) — ย้อนขั้นที่ใบเคลมแทน` });
    } else {
      return res.status(409).json({ message: "ใบในสถานะนี้ย้อนขั้นไม่ได้" });
    }

    doc.status = to;
    log(doc, "reverted", `ย้อนขั้น: ${REVERT_LABEL[from] || from} → ${REVERT_LABEL[to] || to} · เหตุผล: ${reason}`, me);
    await doc.save();
    if (advance) await advance.save();
    await ML.record(req, { ...moneyRef(doc), action: "reverted", reason, changes: [{ label: "ขั้นอนุมัติ", from: REVERT_LABEL[from] || from, to: REVERT_LABEL[to] || to }] });

    notifyUsers(ownersOf(doc), me, {
      title: `↩️ ${labelOf(doc)}ถูกย้อนขั้นอนุมัติ`,
      body: [`${doc.docNo} · ${doc.subject || ""}`, `${REVERT_LABEL[from] || from} → ${REVERT_LABEL[to] || to}`, `เหตุผล: ${reason}`, `โดย ${fullNameOf(req.user)}`].join("\n"),
      url: urlOf(doc),
      tag: `expense-${doc._id}`,
    });
    res.json({ expense: await withFullNames(doc.toObject()) });
  } catch (err) {
    console.error("❌ ย้อนขั้นใบเบิกไม่สำเร็จ:", err);
    res.status(500).json({ message: "ย้อนขั้นไม่สำเร็จ" });
  }
});

/**
 * ยกเลิกใบ
 *   • ผู้เบิก/คนออกใบ ยกเลิกได้ตอนรออนุมัติ/ถูกตีกลับ
 *   • หัวหน้ายกเลิกได้จนถึงก่อน "มีเงินออกไปแล้ว" (Advance ที่จ่ายแล้วต้องเคลียร์ด้วยใบเคลม ไม่ใช่ยกเลิกทิ้ง)
 * ⚠️ ยกเลิกใบเคลม = ใบ Advance กลับไปเป็น "จ่ายแล้ว รอเคลียร์" เพื่อออกใบเคลมใหม่ได้
 */
router.post("/:id/cancel", verifyToken, async (req, res) => {
  try {
    const doc = await loadVisible(req, res);
    if (!doc) return;
    const ownerCan = isOwner(req, doc) && EDITABLE.includes(doc.status);
    /**
     * ✅ ผู้ดำเนินการยกเลิกได้ตามขั้นที่ตัวเองรับผิดชอบ
     *   รอตรวจสอบ/ถูกตีกลับ → ผู้ดำเนินการทุกขั้น · ตรวจสอบแล้ว → ผู้ตรวจสอบ/ผู้อนุมัติ
     *   อนุมัติแล้ว (รออนุมัติเบิกจ่าย) → ผู้อนุมัติ/ผู้อนุมัติเบิกจ่าย
     * ⚠️ เงินออกไปแล้วยกเลิกไม่ได้ทุกกรณี (ต้องเคลียร์ด้วยใบเคลม)
     */
    const CANCEL_CAPS = {
      pending: PROCESS_CAPS,
      rejected: PROCESS_CAPS,
      reviewed: ["reviewExpense", "approveExpense"],
      approved: ["approveExpense", "disburseExpense"],
    };
    const approverCan = (CANCEL_CAPS[doc.status] || []).some((cap) => can(req.user, cap));
    if (!ownerCan && !approverCan) {
      const msg = doc.kind === "advance" && ["paid", "clearing"].includes(doc.status)
        ? "ใบ Advance ที่จ่ายเงินแล้วยกเลิกไม่ได้ — ต้องเคลียร์ด้วยใบเคลม (ถ้าไม่ได้ใช้เงิน ให้ออกใบเคลมยอด 0 เพื่อคืนเงินทั้งหมด)"
        : "ใบนี้ยกเลิกไม่ได้แล้ว";
      return res.status(409).json({ message: msg });
    }
    const me = actor(req);
    const reason = String(req.body?.reason || "").trim().slice(0, 500);
    doc.status = "cancelled";
    doc.cancelledBy = { userId: me.userId, name: me.name };
    doc.cancelledAt = new Date();
    doc.cancelReason = reason;
    // 🔓 ใบ Advance ที่ยกเลิกไม่นับเป็น "งานนี้มีใบแล้ว" — ปลดล็อกให้งานนั้นออกใบใหม่ได้
    if (doc.kind === "advance") doc.activeAdvanceJob = undefined;
    log(doc, "cancelled", `ยกเลิก${reason ? ` · ${reason}` : ""}`, me);

    let advance = null;
    if (doc.kind === "claim" && doc.advanceId) {
      advance = await Expense.findById(doc.advanceId);
      if (advance && advance.claimId === String(doc._id) && advance.status === "clearing") {
        advance.status = "paid";
        advance.claimId = "";
        advance.claimDocNo = "";
        log(advance, "claim_cancelled", `ใบเคลม ${doc.docNo} ถูกยกเลิก — กลับไปรอเคลียร์`, me);
      } else {
        advance = null;
      }
    }
    await doc.save();
    if (advance) await advance.save();
    await ML.record(req, { ...moneyRef(doc), action: "cancelled", reason, changes: [{ label: "ยอดรวม", from: ML.FORMAT.money0(doc.total), to: "(ยกเลิก)" }] });

    notifyUsers(ownersOf(doc), me, {
      title: `🚫 ${labelOf(doc)}ถูกยกเลิก`,
      body: `${doc.docNo}${reason ? ` · ${reason}` : ""}`,
      url: urlOf(doc),
      tag: `expense-${doc._id}`,
    });
    res.json({ expense: await withFullNames(doc.toObject()) });
  } catch (err) {
    console.error("❌ ยกเลิกใบเบิกไม่สำเร็จ:", err);
    res.status(500).json({ message: "ยกเลิกไม่สำเร็จ" });
  }
});

/**
 * ออก "รหัสฟอร์มเคลมเปล่า" สำหรับพิมพ์ไปกรอกด้วยลายมือ โดยผูกกับใบ Advance ที่รอเคลียร์
 *
 * ✅ ทำไมรหัสต้องออกจาก server (ไม่สุ่มที่หน้าจอ): รหัสที่สุ่มในเบราว์เซอร์ใครก็พิมพ์ขึ้นมาเองได้
 * ไม่มีทางรู้ว่าจริงหรือปลอม — รหัสจากที่นี่สุ่มด้วย crypto และถูกบันทึกลงประวัติของใบ Advance ทันที
 * ฝ่ายบัญชีที่รับกระดาษมาจึงเปิดใบ Advance แล้วเทียบได้เลยว่ารหัสบนกระดาษถูกออกจริง โดยใคร เมื่อไร
 * (กระดาษที่รหัสไม่อยู่ในประวัติ = ไม่ได้ออกจากระบบ ต้องตรวจสอบก่อนรับ)
 *
 * ⚠️ ออกได้เฉพาะใบที่ "จ่ายเงินแล้ว รอเคลียร์" — เงื่อนไขเดียวกับการออกใบเคลมในระบบ (POST /claims)
 * ไม่งั้นจะมีกระดาษเคลมของใบที่เคลียร์ไปแล้ว/ยกเลิกไปแล้วหลุดออกไปใช้ซ้ำได้
 * ⚠️ ใช้ $push แบบอะตอมมิก ไม่ใช่ doc.save() — แค่เพิ่มบรรทัดประวัติ ต้องไม่ไปเขียนทับฟิลด์อื่น
 * ที่คนอื่นอาจกำลังแก้อยู่พร้อมกัน (เช่น หัวหน้ากำลังบันทึกจ่ายเงิน)
 */
const FORM_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"; // ตัด 0/O/1/I ที่อ่านสับสนบนกระดาษ
const newFormCode = () => {
  // 256 หารด้วย 32 ลงตัว → byte % 32 ได้การกระจายเท่ากันทุกตัว (ไม่มีอคติแบบ modulo)
  const rand = Array.from(crypto.randomBytes(6), (b) => FORM_CODE_ALPHABET[b % 32]).join("");
  return `FC-${moment().format("YYMMDD")}-${rand}`;
};

router.post("/:id/blank-claim-form", verifyToken, async (req, res) => {
  try {
    if (!can(req.user, "requestExpense") && !can(req.user, "viewAllExpenses")) {
      return res.status(403).json({ message: "คุณไม่มีสิทธิ์ออกฟอร์มใบเคลม" });
    }
    const doc = await loadVisible(req, res);
    if (!doc) return;
    if (doc.kind !== "advance") return res.status(400).json({ message: "ฟอร์มเคลมต้องอ้างถึงใบ Advance เท่านั้น" });
    if (doc.status !== "paid") {
      const why = {
        pending: "ใบ Advance ยังไม่ได้รับอนุมัติ",
        rejected: "ใบ Advance ถูกตีกลับอยู่",
        approved: "ยังไม่ได้บันทึกการจ่ายเงิน Advance",
        clearing: `ใบ Advance นี้มีใบเคลม ${doc.claimDocNo || ""} อยู่แล้ว`,
        cleared: "ใบ Advance นี้เคลียร์เรียบร้อยแล้ว",
        cancelled: "ใบ Advance นี้ถูกยกเลิกแล้ว",
      }[doc.status];
      return res.status(409).json({ message: why || "ใบ Advance นี้ยังเคลียร์ไม่ได้" });
    }

    const me = actor(req);
    const code = newFormCode();
    const issuedAt = new Date();
    await Expense.updateOne(
      { _id: doc._id },
      {
        $push: {
          activityLog: {
            action: "blank_claim_form",
            detail: `ออกฟอร์มเคลมเปล่า (กรอกด้วยลายมือ) รหัส ${code}`,
            userId: me.userId,
            userName: me.name,
            timestamp: issuedAt,
          },
        },
      }
    );
    res.json({ code, issuedAt, issuedBy: me.name });
  } catch (err) {
    console.error("❌ ออกฟอร์มเคลมเปล่าไม่สำเร็จ:", err);
    res.status(500).json({ message: "ออกฟอร์มเคลมเปล่าไม่สำเร็จ" });
  }
});

/** แนบไฟล์เพิ่ม (ใบเสร็จที่ตามมาทีหลัง ฯลฯ) — ใบที่ยกเลิกแล้วแนบไม่ได้ */
router.post("/:id/files", verifyToken, upload.array("files", 10), async (req, res) => {
  try {
    const doc = await loadVisible(req, res);
    if (!doc) return;
    if (doc.status === "cancelled") return res.status(409).json({ message: "ใบที่ยกเลิกแล้วแนบไฟล์ไม่ได้" });
    if (!isOwner(req, doc) && !isProcessor(req)) {
      return res.status(403).json({ message: "คุณไม่มีสิทธิ์แนบไฟล์ในใบนี้" });
    }
    if (!req.files?.length) return res.status(400).json({ message: "กรุณาเลือกไฟล์" });
    const me = actor(req);
    await attachUploads(req, doc, me, isContractor(doc) ? "invoice" : doc.kind === "claim" ? "receipt" : "other", "added");
    log(doc, "files_added", `แนบไฟล์ ${req.files.length} ไฟล์`, me);
    await doc.save();
    res.json({ expense: await withFullNames(doc.toObject()) });
  } catch (err) {
    console.error("❌ แนบไฟล์ไม่สำเร็จ:", err);
    res.status(500).json({ message: "แนบไฟล์ไม่สำเร็จ" });
  }
});

/** ลบไฟล์แนบ — ผู้เบิกลบได้ตอนยังแก้ใบได้ · หัวหน้าลบได้เสมอ (ยกเว้นใบที่ยกเลิกแล้ว เก็บไว้เป็นหลักฐาน) */
router.delete("/:id/files/:fileId", verifyToken, async (req, res) => {
  try {
    const doc = await loadVisible(req, res);
    if (!doc) return;
    const allowed = isProcessor(req) ? doc.status !== "cancelled" : canEdit(req, doc);
    if (!allowed) return res.status(409).json({ message: "ลบไฟล์ในใบนี้ไม่ได้แล้ว" });
    const file = doc.attachments.id(req.params.fileId);
    if (!file) return res.status(404).json({ message: "ไม่พบไฟล์" });
    const me = actor(req);
    const name = file.fileName;
    file.deleteOne();
    log(doc, "file_removed", `ลบไฟล์ ${name}`, me);
    await doc.save();
    res.json({ expense: await withFullNames(doc.toObject()) });
  } catch (err) {
    console.error("❌ ลบไฟล์ไม่สำเร็จ:", err);
    res.status(500).json({ message: "ลบไฟล์ไม่สำเร็จ" });
  }
});

module.exports = router;

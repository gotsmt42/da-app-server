/**
 * ของกลางที่ทุกโมดูลของ /api/events ใช้ร่วมกัน — ยกมาจากส่วนหัวของ calendarEvent.js เดิมทั้งดุ้น
 * (require, ค่าคงที่ และ helper ที่ route หลายตัวเรียกใช้) ไม่ได้แก้เนื้อในเลย
 *
 * ⚠️ helper ที่มีแค่หมวดเดียวใช้ ไม่ต้องเอามาไว้ที่นี่ — ให้อยู่ในไฟล์ของหมวดนั้น
 * (เช่น requireEventFinanceAccess / financeActor อยู่ใน billing.js)
 */
const moment = require("moment");
require("moment/locale/th");

const CalendarEvent = require("../../models/Events");
const User = require("../../models/User");

const verifyToken = require("../../middleware/auth");
const { can, isAdminOrManager, SUPERVISOR_ROLES, departmentOf, DEPARTMENT, DEPARTMENT_LABEL,
} = require("../../config/roles");

const multer = require("multer");
// ⚠️ เดิมไฟล์นี้ require "../config/cloudinaryConfig" ส่วน routes/auth.js require "../utils/cloudinary"
// ทั้งสองไฟล์เรียก cloudinary.config() ด้วยค่าเดียวกันเป๊ะ = ตั้งค่าซ้ำซ้อนคนละที่ ถ้าวันไหนแก้ ENV
// หรือ option แล้วแก้ไม่ครบทั้งคู่จะได้พฤติกรรมต่างกันโดยไม่รู้ตัว — รวมเหลือไฟล์เดียวแล้ว
const { cloudinary } = require("../../config/cloudinary");

const storage = multer.memoryStorage();
const { fileFilter, limits } = require("../../config/upload");
const upload = multer({ storage, fileFilter, limits });

const streamifier = require("streamifier");
const { computeBillingAmounts, computeDueAt } = require("../../utils/billing");
const InvoiceScan = require("../../services/InvoiceScan");
// 🔁 (19 ธ.ค. 2569 "ชื่อซ้ำแล้วระบบงง") จับคู่คนในงานด้วยรหัสก่อน — ดู utils/personMatch.js
const { nameClause, isLead, isResponsibleSlot, isMember } = require("../../utils/personMatch");
const crypto = require("crypto");

// ✅ จำนวนครั้งสูงสุดต่อสัญญา — ต้องตรงกับ MAX_VISIT_COUNT ฝั่งหน้าจอ (ContractOverview.js) เป๊ะๆ
// ใช้จำกัดเลข "ครั้งที่" ปลายทางตอนย้ายครั้ง (ดู PUT /contract/:contractGroupId/move-round)
const MAX_VISIT_COUNT = 60; // ปีละสูงสุด 12 ครั้ง × สูงสุด 5 ปี
const { sendPushToUsers, sendPushToRoles, sendPushToAllUsers } = require("../../services/PushNotify");
// ⚠️ findResPersonConflicts (เช็คช่างชนกัน/double-booking กับงานอื่นในระบบ) ถูกตัดออกจากทุก route
// แล้วตามที่ผู้ใช้ขอ — 1 ทีมรับหลายงานในวันเดียวกันได้ตามปกติ เหลือไว้แค่ findMutualOverlaps (เช็คว่า
// วันที่ที่กรอกมาในคำขอเดียวกันชนกันเองหรือไม่ เช่น หลายวันไม่ติดกันของงานเดียวกันทับกันเอง)
const { findMutualOverlaps } = require("../../utils/scheduleConflict");
const { thaiDateNumeric } = require("../../utils/thaiDate");

// ✅ ห้ามมี 2 งานใช้ "ครั้งที่" (time) ซ้ำกันภายในสัญญาเดียวกัน (contractGroupId เดียวกัน) — ไม่ว่าจะเป็น
// แผนงานล่วงหน้า (unscheduled) หรือลงตารางจริงแล้วก็ตาม เพราะทั้งสองแบบ "จอง" หมายเลขครั้งนั้นไปแล้ว
// excludeId ใช้ตอนแปลง draft เดิมเป็นงานจริง (PUT /:id/schedule) เพื่อไม่ให้ชนกับตัวมันเอง
async function findDuplicateContractRound(contractGroupId, time, excludeId) {
  if (!contractGroupId || time === undefined || time === null || time === "") return null;
  const query = { contractGroupId, time: String(time) };
  if (excludeId) query._id = { $ne: excludeId };
  return CalendarEvent.findOne(query);
}

// ✅ ห้ามเลขที่สัญญาซ้ำกันข้ามสัญญา — เอกสารทุกครั้งที่ (visit) ในสัญญาเดียวกันมี contractNo เดียวกัน
// อยู่แล้วโดยตั้งใจ (นับเป็นสัญญาเดียว ไม่ใช่ซ้ำ) ต้องกันเฉพาะกรณีเลขที่นี้ไปโผล่ที่ contractGroupId
// อื่นเท่านั้นถึงจะถือว่าซ้ำจริง — excludeContractGroupId ไม่ใส่มาตอนสร้างสัญญาใหม่ทั้งชุด (ยังไม่มี
// contractGroupId ให้ยกเว้น เจอที่ไหนก็ถือว่าซ้ำหมด) ใส่มาตอนแก้ไข/สร้างครั้งถัดไปของสัญญาที่มีอยู่แล้ว
// 🐛 (25 พ.ย. 2569 ผู้ใช้: "จะเพิ่มเลขที่สัญญา ทั้งที่ไม่มีในระบบ แต่ขึ้นมีแล้ว")
//    • นับเฉพาะ "สัญญาจริง" — ใบเสนอราคาแยก (quoteOnly) / งานที่ยกเลิกแล้ว (cancelledAt) ไม่ใช่สัญญา ไม่ถือว่าจองเลข
//    • ต้องเป็นงานที่มี contractGroupId — เลขค้างในงานเดี่ยวที่ถูกแยกออกจากสัญญาไม่นับ
//    • ไม่สนตัวพิมพ์เล็ก/ใหญ่ (fapty01-2569 = FAPTY01-2569) — ตรงกับการเช็คฝั่งหน้าจอ
//    • คืนชื่อโครงการ/บริษัทของสัญญาที่ใช้เลขนี้อยู่ด้วย — ข้อความแจ้งบอกได้ว่าชนกับสัญญาไหน (ดู dupContractNoMessage)
// 🧩 สัญญาหลายระบบ: ทุกระบบในสัญญาเดียวกันใช้เลขที่สัญญาเดียวกันโดยตั้งใจ — ส่ง bundleId มาเพื่อไม่นับระบบพี่น้องว่าซ้ำ
/** 🧩 contractBundleId ของสัญญา (contractGroupId) — "" = สัญญาระบบเดียว */
async function bundleIdOfGroup(contractGroupId) {
  const gid = String(contractGroupId || "").trim();
  if (!gid) return "";
  const own = await CalendarEvent.findOne({ contractGroupId: gid, contractBundleId: { $nin: [null, ""] } }).select("contractBundleId").lean();
  return own?.contractBundleId || "";
}

/**
 * 🛟 (22 ธ.ค. 2569 ผู้ใช้: "ลบงานที่ลงรอบที่ 1 ไป ทำไมข้อมูลสัญญาถูกลบไปด้วย")
 *    ข้อมูลสัญญาอยู่ในงานแต่ละครั้ง — ลบ/แยกงานใบสุดท้ายของสัญญาออก สัญญาเลยหายไปทั้งใบ
 *    ✅ ถ้าไม่เหลืองานไหนในสัญญาแล้ว → สร้าง "สัญญาเปล่า" (ยังไม่ลงวันที่) ด้วยข้อมูลสัญญาเดิมแทน
 *    คัดเฉพาะข้อมูลระดับสัญญา (ไม่เอารูป/รายงาน/บิลของงานที่ลบ) · รหัสสัญญาเดิม = เอกสารสัญญา/ระบบอื่นในสัญญายังผูกอยู่
 */
const CONTRACT_SHELL_FIELDS = [
  "department", "departmentTag", "company", "site", "customerId", "province", "city", "title", "system",
  "responsiblePerson", "responsiblePersonId", "contactName", "contactTel", "statusNote", "remark",
  "renewDeclined", "renewDeclinedReason", "renewDeclinedAt", "renewedToGroupId",
  "contractGroupId", "contractBundleId", "contractNo", "quotationNo", "contractStart", "contractEnd",
  "visitCount", "intervalMonths", "contractYears", "planFirstMonth", "planMonths", "planSentDocs",
  "estimatedDaysPerVisit", "jobValue", "jobValueVatIncluded", "contractQuotationFiles",
  "backgroundColor", "textColor", "fontSize", "userId",
];
async function keepContractShell(source, excludeId) {
  const src = source && typeof source.toObject === "function" ? source.toObject() : source;
  const gid = String(src?.contractGroupId || "").trim();
  if (!gid) return null;
  const left = await CalendarEvent.exists({ contractGroupId: gid, ...(excludeId ? { _id: { $ne: excludeId } } : {}) });
  if (left) return null;
  const shell = {};
  CONTRACT_SHELL_FIELDS.forEach((k) => { if (src[k] !== undefined && src[k] !== null) shell[k] = src[k]; });
  return new CalendarEvent({ ...shell, contractGroupId: gid, unscheduled: true, approvalStatus: "approved" }).save();
}

async function findDuplicateContractNo(contractNo, excludeContractGroupId, bundleId) {
  const trimmed = (contractNo || "").trim();
  if (!trimmed) return null;
  const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const query = {
    contractNo: { $regex: `^\\s*${escaped}\\s*$`, $options: "i" },
    contractGroupId: excludeContractGroupId ? { $nin: [null, "", excludeContractGroupId] } : { $nin: [null, ""] },
    quoteOnly: { $ne: true },
    cancelledAt: null,
  };
  // 🧩 ไม่ได้ส่ง bundleId มา (เช่น ลงครั้งใหม่ของระบบที่ 2 จากหน้าปฏิทิน) = หาจากสัญญาตัวเองให้ — กันขึ้น "เลขซ้ำ" กับระบบพี่น้อง
  const bid = String(bundleId || "").trim() || (excludeContractGroupId ? await bundleIdOfGroup(excludeContractGroupId) : "");
  if (bid) query.contractBundleId = { $ne: bid };
  return CalendarEvent.findOne(query).select("contractGroupId contractNo site company title system").lean();
}

/**
 * 🧩 ข้อมูล "ระดับสัญญา" ที่ทุกระบบในสัญญาเดียวกัน (contractBundleId) ต้องตรงกันเสมอ — แก้ที่ระบบไหนก็ซิงก์ให้ทุกระบบ
 *    ไม่รวม: ระบบ · จำนวนครั้ง/รอบเข้า/วันต่อครั้ง/แผนรายเดือน (ของแต่ละระบบ) · มูลค่า/ค่าคอม (เก็บที่ระบบหลักที่เดียว กันนับซ้ำ)
 */
const BUNDLE_SHARED_FIELDS = [
  "contractNo", "quotationNo", "contractStart", "contractEnd", "contractYears", "province", "city",
  "responsiblePerson", "responsiblePersonId", "departmentTag", "contactName", "contactTel",
  "renewDeclined", "renewDeclinedAt", "renewDeclinedReason", "renewedToGroupId",
];

/** ข้อความ 409 เลขที่สัญญาซ้ำ — บอกว่าชนกับสัญญาไหน ผู้ใช้ไปตรวจต่อได้ทันที */
function dupContractNoMessage(contractNo, dup) {
  const where = [dup?.site, dup?.company].filter((v) => v && v !== "-").join(" · ");
  return `เลขที่สัญญา "${String(contractNo || "").trim()}" ถูกใช้แล้ว${where ? `กับสัญญา ${where}` : ""} — กรุณาใช้เลขอื่น`;
}

// ✅ เทียบข้อมูลสัญญา "ก่อน → หลัง" เพื่อบันทึกลง activityLog (ดู PUT /contract/:contractGroupId)
// ⚠️ หน้าภาพรวมงานส่งค่าทั้งชุดกลับมาทุกครั้งที่กดบันทึก แม้ผู้ใช้แก้แค่ช่องเดียว จึงต้องเทียบค่าจริง
// ทีละฟิลด์ ไม่ใช่เชื่อว่า "มีใน req.body = ถูกแก้" ไม่งั้นไทม์ไลน์จะเต็มไปด้วยรายการที่ไม่ได้แก้อะไรเลย
const CONTRACT_FIELD_LABELS = {
  province: "จังหวัด",
  city: "เมือง",
  contractNo: "เลขที่สัญญา",
  quotationNo: "เลขที่ใบเสนอราคา",
  contractStart: "วันเริ่มสัญญา",
  contractEnd: "วันสิ้นสุดสัญญา",
  visitCount: "จำนวนครั้งทั้งหมด",
  intervalMonths: "ระยะห่างระหว่างรอบ (เดือน)",
  contractYears: "จำนวนปีของสัญญา",
  planFirstMonth: "เดือนเข้าครั้งที่ 1 (แผนงาน)",
  jobValue: "มูลค่างาน",
  commission: "ค่าคอมมิชชั่น",
  team: "ทีมที่เข้างาน",
  resPerson: "ผู้ปฏิบัติงาน",
  responsiblePerson: "ผู้รับผิดชอบ",
  // ✅ ป้ายกำกับแผนกเจ้าของสัญญา — "ข้อมูลประกอบ" สำหรับดู/กรอง/ออกรายงานเท่านั้น
  // ⚠️ คนละตัวกับฟิลด์ department ที่คุมขอบเขตการมองเห็น (ดู departmentScope ด้านล่าง) โดยตั้งใจ —
  // แยกกันเพื่อให้ติดป้ายว่าสัญญานี้เป็นของฝ่ายขายได้ โดยงานไม่หายไปจากปฏิทิน/หน้าดำเนินงานของช่าง
  departmentTag: "แผนก",
  statusNote: "หมายเหตุสถานะสัญญา",
  renewDeclined: "ลูกค้าไม่ต่อสัญญา",
  renewDeclinedReason: "เหตุผลที่ไม่ต่อสัญญา",
  renewedToGroupId: "ผูกกับสัญญาฉบับใหม่",
  remark: "หมายเหตุ",
  contactName: "ผู้ติดต่อหน้างาน",
  contactTel: "เบอร์ผู้ติดต่อ",
  jobValueVatIncluded: "มูลค่าสัญญา (VAT)",
};
// responsiblePersonId เปลี่ยนคู่กับ responsiblePerson เสมอ — log แค่ชื่อที่คนอ่านออกก็พอ ไม่งั้นได้
// บรรทัดรหัสยาวๆ ที่ไม่มีความหมายกับผู้อ่านซ้อนมาอีกรายการทุกครั้งที่เปลี่ยนผู้รับผิดชอบ

const DATE_CONTRACT_FIELDS = new Set(["contractStart", "contractEnd"]);
const NUMBER_CONTRACT_FIELDS = new Set(["visitCount", "intervalMonths", "contractYears", "jobValue", "commission"]);

// ทำให้ค่าเทียบกันได้จริง — ค่าที่ "ไม่มี" มาได้ทั้ง undefined / null / "" ต้องถือว่าเท่ากันหมด
// และวันที่ที่เก็บเป็น Date กับที่ส่งมาเป็นสตริง "YYYY-MM-DD" ต้องเทียบกันได้ด้วย
function normalizeContractValue(field, v) {
  // ⚠️ แผนกที่ยังไม่เคยตั้งค่า (งานเก่าก่อนมีฟิลด์นี้) ต้องถือว่าเท่ากับ "service" ตาม default ของ schema
  // ไม่งั้นการบันทึกครั้งแรกจะขึ้นไทม์ไลน์ว่า "แผนก: ฝ่ายบริการ → ฝ่ายบริการ" ทั้งที่ไม่มีอะไรเปลี่ยนจริง
  if (field === "departmentTag") return String(v || DEPARTMENT.SERVICE).trim();
  if (v === undefined || v === null || v === "") return "";
  if (DATE_CONTRACT_FIELDS.has(field)) {
    const m = moment(v);
    return m.isValid() ? m.format("YYYY-MM-DD") : "";
  }
  if (NUMBER_CONTRACT_FIELDS.has(field)) {
    const n = Number(v);
    return Number.isFinite(n) ? String(n) : "";
  }
  return String(v).trim();
}

function formatContractValue(field, v) {
  const norm = normalizeContractValue(field, v);
  // ⚠️ แผนกที่ยังไม่เคยตั้งค่า = "ฝ่ายบริการ" ตามค่าเริ่มต้นของ schema (งานเก่าทั้งระบบสร้างก่อนมีฟิลด์นี้)
  // ไม่ใช่ "(ว่าง)" — ไทม์ไลน์ต้องอ่านแล้วตรงกับที่หน้าจอแสดงจริง ไม่งั้นจะงงว่าย้ายมาจากแผนกอะไร
  if (field === "departmentTag") return DEPARTMENT_LABEL[norm || DEPARTMENT.SERVICE] || norm;
  if (norm === "") return "(ว่าง)";
  if (DATE_CONTRACT_FIELDS.has(field)) return thaiDateNumeric(moment(norm, "YYYY-MM-DD"));
  if (field === "jobValue" || field === "commission") return `${Number(norm).toLocaleString("th-TH")} บาท`;
  if (field === "jobValueVatIncluded") return norm === "true" ? "รวม VAT" : "ก่อน VAT";
  return norm;
}

function diffContractFields(before, update) {
  const changes = [];
  for (const [field, label] of Object.entries(CONTRACT_FIELD_LABELS)) {
    if (!(field in update)) continue;
    const from = normalizeContractValue(field, before?.[field]);
    const to = normalizeContractValue(field, update[field]);
    if (from === to) continue;
    changes.push({
      field,
      label,
      from: formatContractValue(field, before?.[field]),
      to: formatContractValue(field, update[field]),
    });
  }
  return changes;
}

// ✅ "ผู้รับผิดชอบตัวจริง" (effective responsible person) — ใช้กับ "การดำเนินงาน"/"ติดตามใบเสนอราคา"/
// หน้า "ภาพรวมงาน" ของช่าง ที่ผู้ใช้ต้องการให้เป็นสิทธิ์ของ "ผู้รับผิดชอบ" (responsiblePerson) ล้วนๆ
// ไม่ใช่ "ทีมที่เข้างาน" (team) อีกต่อไป — แต่ต้อง fallback ไปที่ team/resPerson เมื่องานนั้นยังไม่เคย
// ถูกตั้งค่าผู้รับผิดชอบแยกไว้เลย (responsiblePerson ว่างเปล่า) ไม่งั้นงานเก่า/งานใหม่ทุกงานที่ยังไม่มี
// ใครไปตั้งค่านี้ให้ชัดเจน จะกลายเป็นไม่มีใครนอกจากแอดมิน/manager เข้าถึงได้เลยทันที (พังงานที่ทำอยู่
// ทุกวันนี้ทั้งหมด) — พอแอดมิน/manager มอบหมาย "ผู้รับผิดชอบ" ให้คนละคนกับทีมที่เข้างานเมื่อไหร่
// (ผ่านหน้า "ภาพรวมงาน") ทีมที่เข้างานเดิมจะหลุดจากสิทธิ์กลุ่มนี้ทันที เหลือแค่ผู้รับผิดชอบคนใหม่เท่านั้น
// 🐛 BUG ที่แก้ (งานที่ตัวเองไม่ได้รับผิดชอบโผล่ในตาราง/แก้ไขได้): เดิม 2 ช่องระบุตัวตนของ "ผู้รับผิดชอบ"
// (responsiblePersonId กับ responsiblePerson) fallback ไปหา team/resPerson แยกกันอิสระคนละบรรทัด
// ผลคืองานที่ "มอบหมายให้คนอื่นไปแล้ว" ยังรั่วออกมาได้ เพราะปกติแอดมินมอบหมายด้วยการเลือกชื่อ ซึ่ง
// เซ็ต responsiblePerson ไว้ช่องเดียว ส่วน responsiblePersonId ยังว่าง — เงื่อนไข
//   { responsiblePersonId ว่าง AND resPerson = ฉัน }
// จึงเป็นจริงทันทีสำหรับช่างที่เป็นคนเข้างาน ทั้งที่ช่อง "ผู้รับผิดชอบ" ระบุชื่อคนอื่นไว้ชัดเจนแล้ว
// (และรั่วในทางกลับกันได้ด้วยถ้ามีแต่ id ไม่มีชื่อ)
// ✅ fallback ไปที่ทีมที่เข้างานได้ก็ต่อเมื่อ "ยังไม่มีการมอบหมายผู้รับผิดชอบเลยทั้ง 2 ช่อง" เท่านั้น
// ⚠️ ยังต้องคง fallback ไว้ — สัญญาส่วนใหญ่ในระบบยังขึ้นว่า "ยังไม่มอบหมาย" ถ้าตัดทิ้งไปเลย ช่างจะ
// มองไม่เห็นงานที่ตัวเองต้องไปทำทั้งหมดในทันที
function effectiveResponsibleOrClauses(userId, fname) {
  const emptyOrMissing = (field) => ({ $or: [{ [field]: { $exists: false } }, { [field]: "" }, { [field]: null }] });
  const noResponsibleAssigned = {
    $and: [emptyOrMissing("responsiblePersonId"), emptyOrMissing("responsiblePerson")],
  };
  return [
    { responsiblePersonId: userId },
    nameClause("responsiblePerson", "responsiblePersonId", userId, fname),
    { $and: [noResponsibleAssigned, { $or: [{ resPerson: userId }, nameClause("team", "resPerson", userId, fname)] }] },
  ];
}

/**
 * ✅ ตัวกรองแบบ "เข้มงวด" — เห็นเฉพาะงานที่ระบุตัวเองเป็น "ผู้รับผิดชอบหลัก" ไว้ตรงๆ เท่านั้น
 * ไม่อิงทีมที่เข้างาน ไม่อิงลูกทีม และไม่ fallback ให้งานที่ยังไม่มอบหมาย
 *
 * ⚠️ ใช้เฉพาะหน้า "ภาพรวมงาน" (ส่ง ?scope=responsible มา) ตามที่ผู้ใช้ระบุ — หน้าอื่นทั้งหมด
 * (การดำเนินงาน / งานของฉัน / แดชบอร์ด / ปฏิทิน) ยังใช้ effectiveResponsibleOrClauses เหมือนเดิม
 * เพราะเป็นหน้าที่ช่างใช้ทำงานประจำวัน ถ้าเข้มด้วยจะมองไม่เห็นงานที่ตัวเองต้องไปทำ
 * ⚠️ เหตุผลที่หน้าภาพรวมงานต้องเข้ม: เป็นหน้า "สรุปภาพรวมความรับผิดชอบ" (มูลค่างาน/คืบหน้า/ยอดรวม)
 * งานที่ตัวเองแค่ไปช่วยทำแต่ไม่ได้รับผิดชอบ ไม่ควรถูกนับรวมอยู่ในยอดของตัวเอง
 */
function strictResponsibleOrClauses(userId, fname) {
  return [
    { responsiblePersonId: userId },
    nameClause("responsiblePerson", "responsiblePersonId", userId, fname),
  ];
}

// ✅ เทียบ pattern เดียวกับ effectiveResponsibleOrClauses ด้านบนเป๊ะๆ แต่ใช้เช็ค document เดียวที่โหลด
// มาแล้ว (ไม่ใช่สร้าง Mongo query) — ใช้กับ route ที่เช็คสิทธิ์ทีละ event เช่น quotation-followup
// ⚠️ ต้องใช้ตรรกะเดียวกับ effectiveResponsibleOrClauses เป๊ะๆ — เดิมมีบั๊กตัวเดียวกัน (fallback แยก
// กันคนละช่อง ทำให้งานที่มอบหมายให้คนอื่นแล้วยังผ่านได้) ดูคำอธิบายเต็มที่ฟังก์ชันนั้น
// ⚠️ ถ้าแก้ที่นี่ต้องไปแก้ที่โน่นด้วยเสมอ ไม่งั้น "สิ่งที่มองเห็น" กับ "สิ่งที่แก้ไขได้" จะไม่ตรงกัน
/**
 * งานในความรับผิดชอบของคนนี้ — มอบหมายผู้รับผิดชอบไว้แล้ว = ต้องเป็นคนนี้ · ยังไม่มอบหมาย = เป็นหัวหน้าทีม
 * (ตรรกะเดียวกับ effectiveResponsibleOrClauses แต่เช็คทีละงาน) · ใช้กับรายงานการเงินของช่าง
 */
function isMyResponsibility(event, userId, fname) {
  const uid = String(userId);
  const assigned = Boolean(event?.responsiblePersonId || event?.responsiblePerson);
  return Boolean(assigned ? isResponsibleSlot(event, uid, fname) : isLead(event, uid, fname));
}

/**
 * ✅ "คนที่เกี่ยวข้องกับงานนี้" — ผู้ลงงาน (คนสร้าง) · ผู้รับผิดชอบ · หัวหน้าทีมที่เข้างาน · ลูกทีม
 * ใช้กับหน้าที่ผู้ใช้ระบุว่า "ใครก็ได้ที่มีชื่อในงาน ต้องเข้าดู/อัปเดตงานตัวเองได้" — หน้า /finance
 * (ติดตามใบเสนอราคา + วางบิล/รับเงิน) และการติดตามใบเสนอราคา
 *
 * ⚠️ อย่าเอาไปใช้แทน "การเช็คผู้รับผิดชอบตัวจริง" เด็ดขาด — เป็นคนละเกณฑ์กันโดยสิ้นเชิง:
 *   • ตัวนี้ = "มีชื่ออยู่ในงานนี้ไหม" (กว้าง) — ใช้ตัดสินว่าเข้าถึงงานของตัวเองได้ไหม
 *   • อีกเกณฑ์ = "เป็นผู้รับผิดชอบที่ถูกมอบหมายไว้ชัดเจนไหม" (แคบ) — เช็คจาก responsiblePersonId /
 *     responsiblePerson ตรงๆ ไม่ fallback ไปที่ทีมที่เข้างาน ใช้กับสิทธิ์ที่ต้องมอบหมายก่อนเท่านั้น
 *     เช่น หน้าภาพรวมงาน/การแก้ไขครั้งที่ของสัญญา (ดูตัวอย่างการเช็คจริงที่ PUT /basic-info)
 */
function isJobParticipant(event, userId, fname) {
  const uid = String(userId);
  return Boolean(
    String(event.userId) === uid ||
    isLead(event, uid, fname) ||
    isResponsibleSlot(event, uid, fname) ||
    isMember(event, uid, fname)
  );
}

/**
 * ตัวกรอง "เห็นแผนงานของแผนกไหนได้บ้าง" — หัวใจของการแยกสายงานขาย/บริการออกจากกัน
 *
 * ✅ เซลลงแผนงานด้วยฟอร์ม/ปฏิทินชุดเดียวกับช่าง แต่ต้องมองไม่เห็นของกันและกันเลย
 * ⚠️ กรองที่ query ฝั่ง server ทุกเส้นทาง ไม่ใช่ซ่อนบนหน้าจอ — หน้าจอไม่ใช่ขอบเขตความปลอดภัย
 * ⚠️ แอดมิน/ผู้จัดการคุมภาพรวมทั้งบริษัท จึงเห็นทั้งสองแผนก (คืน null = ไม่ต้องกรอง)
 * ⚠️ งานเก่าที่ยังไม่มีฟิลด์นี้ต้องนับเป็นงานช่าง ไม่งั้นแผนงานเดิมทั้งระบบจะหายไปจากหน้าจอช่าง
 *   ทันทีที่ deploy — จึงต้องเทียบแบบ $in [service, null, ไม่มีฟิลด์] ไม่ใช่ { department: 'service' }
 */
/**
 * @param {object} user
 * @param {string} [wanted] แผนกที่ "ขอดู" มาจาก query (?dept=sales)
 *   ✅ ใช้กับเมนู "ตารางงานเซล" ของแอดมิน — คนคุมภาพรวมต้องเปิดดูปฏิทินของอีกแผนกได้
 *   ⚠️ เฉพาะแอดมิน/ผู้จัดการเท่านั้นที่ข้ามแผนกได้ — role อื่นส่ง ?dept= มาก็ไม่มีผล
 *   ไม่งั้นเซลเติม query เองแล้วเห็นงานช่างทั้งบริษัท ซึ่งพังการแยกแผนกทั้งหมดที่ทำมา
 */
/**
 * "คนนอกแผนกบริการที่ขอเข้ามาดูตารางช่าง" — เซลที่เติม ?dept=service มา
 *
 * ⚠️ ต้องครบทั้ง 3 เงื่อนไข: ขอมาจริง + มีสิทธิ์ + ตัวเองไม่ได้อยู่แผนกบริการอยู่แล้ว
 * ตัวสุดท้ายสำคัญ — ไม่งั้นช่าง/แอดมินที่เติม ?dept=service มาเองจะเดินเข้าเส้นทางนี้แทนเส้นทางปกติ
 * ซึ่งจะข้ามตัวกรอง "งานของฉัน" ไปโดยไม่ตั้งใจ (ดู queries.js ที่ใช้ตัวเดียวกันนี้ตัดสิน)
 */
const isServiceObserver = (user, wanted) =>
  wanted === DEPARTMENT.SERVICE &&
  can(user, "viewServiceCalendar") &&
  departmentOf(user) !== DEPARTMENT.SERVICE;

const departmentScope = (user, wanted) => {
  if (isAdminOrManager(user) && wanted === DEPARTMENT.SALES) {
    return { department: DEPARTMENT.SALES };
  }
  // ✅ เซลเปิดดู "ตารางงานช่าง" ได้ (?dept=service) — อ่านอย่างเดียว ตามที่ผู้ใช้สั่ง
  // เหตุผล: เซลต้องรู้ว่าช่างว่างวันไหนก่อนไปรับปากลูกค้าเรื่องวันเข้างาน
  // ⚠️ เป็นการ "ขอดูข้ามแผนก" ที่ต้องเติม ?dept=service มาเองเท่านั้น — ถ้าไม่เติม เซลยังเห็นเฉพาะ
  // นัดของฝ่ายขายเหมือนเดิมทุกประการ (บรรทัดถัดไป) ปฏิทินงานขายจึงไม่มีงานช่างมาปนโดยไม่ตั้งใจ
  // ⚠️ สิทธิ์นี้ไม่เปิดทางเขียนใดๆ — PUT/DELETE ยังต้องผ่าน editAnyJob/เจ้าของงาน/ผู้ถูกมอบหมาย
  if (isServiceObserver(user, wanted)) {
    return { department: { $in: [DEPARTMENT.SERVICE, null] } };
  }
  // ⚠️ ฝ่ายขายเห็นเฉพาะนัดของฝ่ายขาย
  if (departmentOf(user) === DEPARTMENT.SALES) return { department: DEPARTMENT.SALES };

  // ⚠️ ที่เหลือทั้งหมด (รวมแอดมิน/ผู้จัดการ) เห็นเฉพาะงานฝ่ายบริการ
  //
  // 🐛 ที่แก้ (ผู้ใช้แจ้งว่า "มาเด้งใน event ช่างด้วย ไม่ให้เกี่ยวกัน"): เดิมแอดมินได้ null คือ
  // ไม่กรองอะไรเลย ทำให้นัดของเซล (เข้าพบลูกค้า/สำรวจหน้างาน) โผล่ปนอยู่ในปฏิทินงานช่างและใน
  // หน้าการดำเนินงานของแอดมิน — ซึ่งเป็นหน้าจอที่สร้างมารอบงานช่างล้วนๆ (เอกสาร 4 ชนิด/
  // เช็คอิน/คำขอปิดงาน) นัดของเซลไปโผล่ที่นั่นแล้วกดทำอะไรก็ไม่ได้ มีแต่ทำให้ตัวเลขสรุปเพี้ยน
  //
  // ⚠️ แอดมินไม่ได้เสียการมองเห็นงานข้ามแผนก — งานที่เซลอยากให้ช่างทำมาทางใบแจ้งงาน (/dispatch)
  // ซึ่งเป็นที่ที่ตั้งใจให้ดูข้ามแผนกอยู่แล้ว ส่วนนัดส่วนตัวของเซลไม่ใช่สิ่งที่แอดมินต้องจัดการ
  //
  // ⚠️ ต้องรวม null/ไม่มีฟิลด์ด้วยเสมอ — แผนงานเดิมทั้งระบบสร้างก่อนมีฟิลด์นี้ ถ้าเทียบ
  // { department: 'service' } ตรงๆ งานเก่าทุกใบจะหายจากหน้าจอทันทีที่ deploy
  return { department: { $in: [DEPARTMENT.SERVICE, null] } };
};

/**
 * รวมตัวกรองแผนกเข้ากับ query ที่มีอยู่ โดยไม่ไปทับ $or/$and เดิม
 * ⚠️ รับ req (ไม่ใช่ user) เพื่ออ่าน ?dept= ได้ด้วย — ตัวเรียกทุกที่ส่ง req มาอยู่แล้ว
 */
const withDepartmentScope = (query, req) => {
  const user = req?.user || req;
  const scope = departmentScope(user, req?.query?.dept);
  return scope ? { ...query, ...scope } : query;
};

module.exports = {
  moment,
  departmentOf,
  departmentScope,
  isServiceObserver,
  withDepartmentScope,
  DEPARTMENT,
  // ✅ ตัวเช็คสิทธิ์กลาง — ทุกไฟล์ในโฟลเดอร์นี้ดึงผ่าน shared.js ตามแบบแผนเดิม
  // ห้ามเช็ค role ด้วยลิสต์สตริงเขียนสดอีก (ดูเหตุผลเต็มที่ src/config/roles.js)
  can,
  isAdminOrManager,
  SUPERVISOR_ROLES,
  CalendarEvent,
  User,
  verifyToken,
  multer,
  storage,
  upload,
  cloudinary,
  streamifier,
  computeBillingAmounts,
  computeDueAt,
  InvoiceScan,
  crypto,
  MAX_VISIT_COUNT,
  sendPushToUsers,
  sendPushToRoles,
  sendPushToAllUsers,
  findMutualOverlaps,
  findDuplicateContractRound,
  findDuplicateContractNo,
  bundleIdOfGroup,
  keepContractShell,
  BUNDLE_SHARED_FIELDS,
  dupContractNoMessage,
  normalizeContractValue,
  formatContractValue,
  diffContractFields,
  effectiveResponsibleOrClauses,
  strictResponsibleOrClauses,
  isJobParticipant,
  isMyResponsibility,
};

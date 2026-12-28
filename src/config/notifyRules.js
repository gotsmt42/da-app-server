/**
 * notifyRules — กฎการเตือน/ส่งต่อเรื่องค้าง + หมวดของการแจ้งเตือน (ตรรกะล้วน ไม่แตะฐานข้อมูล — ทดสอบได้)
 *
 * ✅ (21 ธ.ค. 2569 ERP เฟส 6: "กฎการส่งต่องานและการเตือนเมื่องานค้าง ตั้งค่าการแจ้งเตือน และช่องทาง LINE")
 *   • RULES       — ตั้งค่าทั้งองค์กร (Super Admin) เก็บที่ OrgSetting.followUpRules เฉพาะค่าที่ต่างจากค่าเริ่มต้น
 *       ขั้น 1 "เตือน"   ค้างเกิน remind วัน  → คนที่ต้องทำ
 *       ขั้น 2 "ส่งต่อ"  ค้างเกิน escalate วัน → หัวหน้า (รวมเป็นข้อความเดียวต่อวัน ดู services/followUp.js)
 *   • CATEGORIES  — แต่ละคนเลือกเองว่าหมวดไหนให้เด้ง (models/NotifyPref.js) · ในกระดิ่งยังเห็นครบทุกเรื่อง
 */
const RULES = [
  // ── ตั้งจำนวนวันได้ ──
  // ⚠️ ขั้นต่ำ 7 วัน = เกณฑ์ "งานค้าง" บนหน้าจอ (da-app shared/utils/overdueJobs.js WARNING_DAYS_AFTER_END) — ต่ำกว่านี้กดเข้าไปจะไม่เจองาน
  { key: "overdueJobs", label: "งานค้าง", desc: "เลยวันสุดท้ายของแผนแล้วยังไม่ปิดงาน", who: "ผู้รับผิดชอบงาน", remind: 7, escalate: 14, min: 7, max: 90 },
  { key: "intake", label: "งานใหม่ค้างขั้นเดิม", desc: "รับงานแล้วยังไม่ลงตาราง · ส่งมอบแล้วยังไม่วางบิล", who: "ผู้รับผิดชอบงาน", remind: 2, escalate: 5, min: 1, max: 60 },
  { key: "approvals", label: "เอกสารรออนุมัติ", desc: "ใบเบิก · ใบขอซื้อ · OT · ใบลา · เบิกของจากคลัง", who: "คนที่ทำขั้นถัดไปได้", remind: 1, escalate: 3, min: 1, max: 60 },
  { key: "dispatch", label: "คำขอลงงานยังไม่มีคนรับ", desc: "ฝ่ายขายขอลงงานแล้วยังไม่ได้มอบหมาย", who: "ผู้จัดคิวงาน", remind: 1, escalate: 3, min: 1, max: 60 },
  // ── เปิด/ปิดอย่างเดียว (จังหวะเตือนผูกกับขั้นตอนงาน) ──
  { key: "ack", label: "ยังไม่รับทราบงาน", desc: "งานวันนี้และพรุ่งนี้", who: "ผู้รับผิดชอบ · ผู้จัดคิวงาน" },
  { key: "confirm", label: "ยังไม่ยืนยันนัดหมาย", desc: "งานที่จะเข้าใน 3 วัน", who: "ผู้รับผิดชอบงาน" },
  { key: "checkin", label: "ยังไม่บันทึกเข้างาน", desc: "ทุกวันเข้างาน เวลา 10:30 น.", who: "หัวหน้าทีม · ผู้รับผิดชอบ" },
  { key: "checkout", label: "ยังไม่บันทึกออกงาน", desc: "ทุกวัน เวลา 18:30 น.", who: "ช่างที่เข้างาน · หัวหน้า" },
  { key: "report", label: "ถึงกำหนดติดตามงาน", desc: "งานที่ตรวจ Service Report แล้วตั้งให้ติดตามต่อ · วันนัด แล้วทุก 3 วัน", who: "ผู้รับผิดชอบงาน" },
  { key: "contractRound", label: "รอบเข้างานตามสัญญา", desc: "ใกล้ถึงรอบ · ถึงรอบ · เลยรอบ", who: "ผู้รับผิดชอบสัญญา · ผู้จัดคิวงาน" },
  { key: "contractExpiry", label: "สัญญาใกล้หมดอายุ", desc: "ก่อนหมดอายุ 90 วัน ทุกวันจันทร์", who: "ผู้รับผิดชอบสัญญา · หัวหน้า" },
  { key: "quotation", label: "ใบเสนอราคาถึงกำหนดติดตาม", desc: "ทุกวันจันทร์", who: "ผู้รับผิดชอบงาน · หัวหน้า" },
  { key: "invoice", label: "ใบวางบิลครบกำหนดชำระ", desc: "ก่อนครบ 3 วัน · เลยกำหนดทุกวันจันทร์", who: "ผู้รับผิดชอบงาน · หัวหน้า" },
  { key: "advance", label: "Advance เลยกำหนดเคลียร์", desc: "ทุกวันจันทร์", who: "ผู้เบิก · หัวหน้า" },
];
const RULE_BY_KEY = new Map(RULES.map((r) => [r.key, r]));
const isStaged = (r) => r.remind !== undefined;

const toInt = (v) => { const n = Number(v); return Number.isInteger(n) ? n : null; };

/** ค่าที่ใช้จริง = ค่าเริ่มต้น + ที่ผู้ดูแลตั้ง (ค่าที่เก็บไว้ผิดช่วง = ใช้ค่าเริ่มต้น ไม่ทำให้การเตือนเงียบทั้งระบบ) */
function effectiveRules(saved) {
  const s = saved && typeof saved === "object" ? saved : {};
  return Object.fromEntries(RULES.map((r) => {
    const v = s[r.key] || {};
    const out = { on: typeof v.on === "boolean" ? v.on : true };
    if (isStaged(r)) {
      const remind = toInt(v.remind);
      const escalate = toInt(v.escalate);
      out.remind = remind !== null && remind >= r.min && remind <= r.max ? remind : r.remind;
      out.escalate = escalate !== null && escalate > out.remind && escalate <= r.max * 2 ? escalate : Math.max(r.escalate, out.remind + 1);
    }
    return [r.key, out];
  }));
}

/** ตรวจค่าที่หน้าจอส่งมา — คืน { rules } หรือ { error } */
function validateRules(input, saved) {
  const next = effectiveRules(saved);
  for (const [key, v] of Object.entries(input && typeof input === "object" ? input : {})) {
    const r = RULE_BY_KEY.get(key);
    if (!r || !v || typeof v !== "object") return { error: "ไม่รู้จักกฎที่ส่งมา" };
    if (v.on !== undefined) next[key].on = Boolean(v.on);
    if (!isStaged(r)) continue;
    const remind = v.remind === undefined ? next[key].remind : toInt(v.remind);
    const escalate = v.escalate === undefined ? next[key].escalate : toInt(v.escalate);
    if (remind === null || remind < r.min || remind > r.max) return { error: `${r.label}: จำนวนวันที่เริ่มเตือนต้องอยู่ระหว่าง ${r.min}–${r.max} วัน` };
    if (escalate === null || escalate <= remind) return { error: `${r.label}: จำนวนวันที่ส่งต่อหัวหน้าต้องมากกว่าวันที่เริ่มเตือน` };
    if (escalate > r.max * 2) return { error: `${r.label}: จำนวนวันที่ส่งต่อหัวหน้าต้องไม่เกิน ${r.max * 2} วัน` };
    Object.assign(next[key], { remind, escalate });
  }
  return { rules: next };
}

// ── หมวดของการแจ้งเตือน (แต่ละคนเลือกเอง) ────────────────────────────────────
const CATEGORIES = [
  { key: "job", label: "งานและการเข้างาน", desc: "งานใหม่ · รับทราบ · เข้า–ออกงาน · ปิดงาน" },
  { key: "approve", label: "เบิกจ่าย จัดซื้อ คลัง", desc: "ใบเบิก · ใบขอซื้อ · เบิกของ" },
  { key: "people", label: "วันลาและ OT", desc: "ใบลา · ใบขอ OT" },
  { key: "sales", label: "การขายและสัญญา", desc: "ใบเสนอราคา · วางบิล · รับเงิน · สัญญา" },
  { key: "talk", label: "แชทและความคิดเห็น", desc: "ข้อความในแชทงาน · มีคน @ ถึงคุณ · ตอบในรายการของคุณ" },
  { key: "website", label: "คำขอจากเว็บไซต์", desc: "ลูกค้าติดต่อผ่านเว็บ", cap: "viewLeads" },
];
const CATEGORY_KEYS = CATEGORIES.map((c) => c.key);
const URL_CATEGORY = [
  [/^\/(expenses|purchase|stock)(\/|\?|$)/, "approve"],
  [/^\/(leave|ot)(\/|\?|$)/, "people"],
  [/^\/(quotations|billing|finance|contracts|sales)/, "sales"],
  [/^\/website(\/|\?|$)/, "website"],
  [/^\/(operation|technician|event|jobs|time-clock|attendance|dispatch|calendar)/, "job"],
];

/** หมวดของข้อความ — "" = ไม่อยู่ในหมวดไหน (ส่งเสมอ ปิดไม่ได้) */
function categoryOf(payload = {}) {
  if (/^(mention|comment|chat)$/.test(String(payload.kind || "")) || /^(mention|comment):/.test(String(payload.tag || ""))) return "talk";
  const url = String(payload.url || "");
  const hit = URL_CATEGORY.find(([re]) => re.test(url));
  return hit ? hit[1] : "";
}

// ── ช่วงเวลาห้ามรบกวน (เวลาไทย) ──────────────────────────────────────────────
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const minutesOf = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
/** ตอนนี้อยู่ในช่วงห้ามรบกวนไหม — รองรับช่วงข้ามคืน (20:00–07:00) */
function inQuietHours(quiet, now = Date.now()) {
  if (!quiet?.on || !HHMM.test(quiet.from || "") || !HHMM.test(quiet.to || "")) return false;
  const th = new Date(now + 7 * 3600000);
  const cur = th.getUTCHours() * 60 + th.getUTCMinutes();
  const a = minutesOf(quiet.from);
  const b = minutesOf(quiet.to);
  if (a === b) return false;
  return a < b ? cur >= a && cur < b : cur >= a || cur < b;
}

module.exports = { RULES, isStaged, effectiveRules, validateRules, CATEGORIES, CATEGORY_KEYS, categoryOf, inQuietHours, HHMM };

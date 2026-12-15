/**
 * leaveDays — ตรรกะวันลา (ไม่แตะฐานข้อมูล · ทดสอบได้)
 *
 * ✅ (10 ธ.ค. 2569 ผู้ใช้: "ทำเฟสถัดไปได้เลยให้สมบูรณ์" — เฟส 4 ระบบลางาน: ใบลา + วันลาคงเหลือ + แสดงบนตารางงานช่าง + คนแทน)
 *   • นับเฉพาะ "วันทำงาน" — ไม่นับวันหยุดประจำสัปดาห์ (ตั้งค่าองค์กร › otRestDays) และวันหยุดนักขัตฤกษ์
 *   • ลาครึ่งวัน (เช้า/บ่าย) ได้เฉพาะใบที่ลาวันเดียว = 0.5 วัน
 *   • โควตาเริ่มต้นตามพ.ร.บ.คุ้มครองแรงงาน (ตั้งค่าเองได้ทั้งบริษัท และแยกรายคนรายปี)
 *     ลาป่วย 30 · ลากิจ 3 (กฎหมายขั้นต่ำ) · พักร้อน 6 · คลอด 98 · ประเภทที่ไม่จำกัด = null
 * ⚠️ วันที่ทุกตัวเก็บเป็น 12:00 UTC ของวันนั้น (เหมือนระบบ OT/เบิก) — เทียบวันด้วยสตริง YYYY-MM-DD เวลาไทย
 */
const LEAVE_TYPES = {
  sick: { label: "ลาป่วย", quota: 30, paid: true },
  personal: { label: "ลากิจ", quota: 3, paid: true },
  vacation: { label: "ลาพักร้อน", quota: 6, paid: true },
  maternity: { label: "ลาคลอด", quota: 98, paid: true },
  ordination: { label: "ลาบวช", quota: 15, paid: true },
  military: { label: "ลารับราชการทหาร", quota: null, paid: true },
  training: { label: "ลาฝึกอบรม", quota: null, paid: true },
  unpaid: { label: "ลาไม่รับค่าจ้าง", quota: null, paid: false },
  other: { label: "ลาอื่นๆ", quota: null, paid: false },
};
const TYPE_KEYS = Object.keys(LEAVE_TYPES);
const PARTS = { full: "เต็มวัน", morning: "ครึ่งวันเช้า", afternoon: "ครึ่งวันบ่าย" };
/** ลาป่วยตั้งแต่กี่วันทำงานขึ้นไปต้องมีใบรับรองแพทย์ (พ.ร.บ. ม.32) */
const SICK_CERT_DAYS = 3;
/** ใบเดียวลาได้ยาวสุดกี่วันปฏิทิน (ลาคลอด 98 วัน + เผื่อ) */
const MAX_SPAN_DAYS = 120;

const dayKeyOf = (d) => {
  const t = new Date(d);
  if (Number.isNaN(t.getTime())) return "";
  return new Date(t.getTime() + 7 * 3600 * 1000).toISOString().slice(0, 10);
};
const noonOf = (key) => new Date(`${key}T12:00:00Z`);
/** "YYYY-MM-DD" (หรือ Date) → Date 12:00 UTC · ไม่ถูกต้อง = null */
const parseDay = (raw) => {
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? null : noonOf(dayKeyOf(raw));
  const s = String(raw || "").trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = noonOf(s);
  return Number.isNaN(d.getTime()) || dayKeyOf(d) !== s ? null : d;
};

/** ทุกวันในช่วง (รวมหัวท้าย) เป็น "YYYY-MM-DD" */
function eachDay(start, end) {
  const out = [];
  const a = parseDay(start);
  const b = parseDay(end);
  if (!a || !b || b < a) return out;
  for (let t = a.getTime(); t <= b.getTime() && out.length <= MAX_SPAN_DAYS + 1; t += 86_400_000) out.push(dayKeyOf(new Date(t)));
  return out;
}

/**
 * วันลาที่นับจริง
 * @param {{ start, end, part?: "full"|"morning"|"afternoon", restDays?: number[], holidays?: Record<string,string> }} p
 * @returns {{ days: number, workDates: string[], offDates: string[] }}
 */
function countLeaveDays({ start, end, part = "full", restDays = [0], holidays = {} }) {
  const all = eachDay(start, end);
  const rest = new Set((restDays || []).map(Number));
  const workDates = [];
  const offDates = [];
  all.forEach((k) => {
    const dow = new Date(`${k}T12:00:00Z`).getUTCDay();
    if (rest.has(dow) || holidays[k]) offDates.push(k);
    else workDates.push(k);
  });
  const half = all.length === 1 && (part === "morning" || part === "afternoon");
  return { days: half ? workDates.length * 0.5 : workDates.length, workDates, offDates };
}

/**
 * โควตาของประเภทนั้น: ค่าเฉพาะคน (ถ้าตั้ง) > ค่าของบริษัท > ค่าเริ่มต้น · null = ไม่จำกัด
 * ⚠️ ค่าเฉพาะคนที่เป็น null/"" = ใช้ค่าบริษัท (ไม่ใช่ไม่จำกัด)
 */
function quotaOf(type, companyQuotas = {}, personal = {}) {
  const pick = (src) => (src && Object.prototype.hasOwnProperty.call(src, type) && src[type] !== null && src[type] !== "" ? src[type] : undefined);
  const v = pick(personal) ?? pick(companyQuotas);
  if (v === undefined) return LEAVE_TYPES[type]?.quota ?? null;
  if (v === "unlimited" || Number(v) < 0) return null;
  return Math.max(0, Number(v) || 0);
}

/** ยอดคงเหลือทุกประเภท · used/pending = { type: days } */
function balanceRows({ companyQuotas, personal, used = {}, pending = {} }) {
  return TYPE_KEYS.map((type) => {
    const quota = quotaOf(type, companyQuotas, personal);
    const u = Number(used[type]) || 0;
    const p = Number(pending[type]) || 0;
    return { type, label: LEAVE_TYPES[type].label, quota, used: u, pending: p, remaining: quota == null ? null : Math.round((quota - u - p) * 2) / 2 };
  });
}

const daysText = (n) => `${Number.isInteger(n) ? n : n.toFixed(1)} วัน`;

module.exports = { LEAVE_TYPES, TYPE_KEYS, PARTS, SICK_CERT_DAYS, MAX_SPAN_DAYS, parseDay, dayKeyOf, eachDay, countLeaveDays, quotaOf, balanceRows, daysText };

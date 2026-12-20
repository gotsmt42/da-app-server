/**
 * jobCount — นับ "งาน" ฝั่ง server ด้วยกติกาเดียวกับหน้าจอ (da-app: features/operation/utils/jobSummary.buildJobs)
 *
 * 🐛 (20 ธ.ค. 2569 ผู้ใช้: "จำนวนงานเมื่อผูกรวมกันแล้วไม่ถูกต้อง") หน้าตรวจข้อมูลลูกค้านับ "แถว" (งานเดียวเข้า 4 วัน = 4 · รวมนัดฝ่ายขาย)
 *    แต่ภาพรวมลูกค้า/ทะเบียน/การดำเนินงานนับเป็น "งาน" — ลูกค้ารายเดียวกันจึงได้เลขไม่เท่ากัน
 * กติกา: 1 งาน = 1 กลุ่มงาน (jobGroupId → เลขที่งาน → รายละเอียดเดียวกัน) · ไม่นับนัดฝ่ายขาย · ไม่นับงานที่ยังไม่ลงวัน
 * ⚠️ แก้กติกาที่นี่ต้องแก้ที่ da-app/src/shared/utils/overdueJobs.js (getOverdueGroupKey) ด้วยเสมอ
 */
const JOB_KEY_FIELDS = "company site title system team time jobGroupId jobNo department unscheduled start end date allDay";

const text = (v) => String(v || "").trim();

/** คีย์ของงาน — แถวที่คีย์เดียวกัน = งานเดียวกัน */
function jobKeyOf(e) {
  if (e.jobGroupId) return `gid:${e.jobGroupId}`;
  if (text(e.jobNo)) return `no:${text(e.jobNo)}`;
  return ["company", "site", "title", "system", "team", "time"].map((k) => text(e[k]).toLowerCase()).join("|");
}

/** แถวนี้นับเป็นงานไหม (นัดฝ่ายขาย/ยังไม่ลงวัน = ไม่นับ) */
const isCountedJob = (e) => e.department !== "sales" && !e.unscheduled && Boolean(e.start || e.date);

const DAY = 86400000;
const TH = 7 * 3600000; // วันตามเวลาไทย
const dayNo = (d) => Math.floor((new Date(d).getTime() + TH) / DAY);
const startDay = (e) => dayNo(e.start || e.date);
/** วันสุดท้ายของแถว — allDay เก็บ end เป็นเที่ยงคืนของวันถัดไป ต้องถอยหนึ่งวัน */
const endDay = (e) => (e.end ? dayNo(e.end) - (e.allDay ? 1 : 0) : startDay(e));

/** แถวที่เป็นตัวแทนของงาน (วันเข้างานล่าสุด) — ชื่อลูกค้าของงานอ่านจากแถวนี้ */
function latestRow(rows) {
  const sorted = rows.slice().sort((a, b) => startDay(a) - startDay(b));
  return sorted.reduce((p, r) => (endDay(r) > endDay(p) ? r : p), sorted[0]);
}

module.exports = { JOB_KEY_FIELDS, jobKeyOf, isCountedJob, latestRow };

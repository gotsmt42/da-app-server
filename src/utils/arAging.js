/**
 * arAging — ลูกหนี้ค้างชำระแยกตามอายุหนี้ (AR aging) จากใบวางบิลของงาน
 *
 * ✅ (10 ธ.ค. 2569 เฟส 3 วงจรรับเงิน) ตอบคำถามที่ฝ่ายบัญชี/ผู้บริหารถามทุกเดือน: "ใครค้างเท่าไร ค้างมานานแค่ไหน"
 *    ช่วงอายุหนี้นับจาก "วันครบกำหนดชำระ" (ไม่ใช่วันวางบิล) — ตามแบบรายงานลูกหนี้ทั่วไป
 *      current = ยังไม่ถึงกำหนด · 1-30 · 31-60 · 61-90 · 90+ วันหลังครบกำหนด
 * ⚠️ สถานะ/ยอดคงเหลือใช้ billingStatus ตัวเดียวกับหน้าจอและตัวเตือน (utils/billing.js) — เลขต้องตรงกันทุกที่
 */
const { billingStatus, round2 } = require("./billing");
const { normName } = require("./customerNames");

const BUCKETS = [
  { key: "current", label: "ยังไม่ถึงกำหนด", max: 0 },
  { key: "d1_30", label: "1-30 วัน", max: 30 },
  { key: "d31_60", label: "31-60 วัน", max: 60 },
  { key: "d61_90", label: "61-90 วัน", max: 90 },
  { key: "d90p", label: "เกิน 90 วัน", max: Infinity },
];

/** ช่วงอายุหนี้ของจำนวนวันหลังครบกำหนด (≤ 0 = ยังไม่ถึงกำหนด) */
const bucketOf = (overdueDays) => (BUCKETS.find((b) => (Number(overdueDays) || 0) <= b.max) || BUCKETS[BUCKETS.length - 1]).key;

const emptyBuckets = () => Object.fromEntries(BUCKETS.map((b) => [b.key, 0]));

/**
 * @param {object[]} events งานที่มี billing (lean)
 * @param {Date} [now]
 * @returns {{ asOf: Date, buckets: object, counts: object, total: number, invoiceCount: number, customers: object[] }}
 */
function buildAging(events, now = new Date()) {
  const buckets = emptyBuckets();
  const counts = emptyBuckets();
  const byCustomer = new Map();
  let total = 0;
  let totalBeforeVat = 0;
  let invoiceCount = 0;
  (events || []).forEach((e) => {
    const st = billingStatus(e.billing, now);
    if (!["unpaid", "partial", "overdue"].includes(st.state) || !(st.outstanding > 0)) return;
    const due = e.billing.dueAt ? new Date(e.billing.dueAt) : null;
    const overdueDays = due ? Math.floor((now - due) / 86400000) : 0;
    const bucket = bucketOf(overdueDays);
    // ยอดหลัก = รวม VAT (เลขเดียวกับช่อง "รวม VAT" ในหน้าวางบิล/รับเงิน) · *BeforeVat = ก่อน VAT · transfer = เงินที่ลูกค้าต้องโอน (หลังหัก ณ ที่จ่าย)
    const amount = round2(st.grossOutstanding);
    const base = round2(st.outstanding);
    buckets[bucket] = round2(buckets[bucket] + amount);
    counts[bucket] += 1;
    total = round2(total + amount);
    totalBeforeVat = round2(totalBeforeVat + base);
    invoiceCount += 1;
    // ลูกค้า = บริษัท (ไม่มีบริษัทใช้ชื่อโครงการ) · เทียบชื่อแบบเดียวกับทะเบียนลูกค้า (พิมพ์ต่างกันนิดหน่อยยังรวมกัน)
    const name = String(e.company || "").trim() || String(e.site || "").trim() || "ไม่ระบุลูกค้า";
    const key = normName(name) || name;
    if (!byCustomer.has(key)) byCustomer.set(key, { key, name, customerIds: new Set(), total: 0, totalBeforeVat: 0, buckets: emptyBuckets(), maxOverdueDays: 0, invoices: [] });
    const c = byCustomer.get(key);
    if (e.customerId) c.customerIds.add(String(e.customerId));
    c.total = round2(c.total + amount);
    c.totalBeforeVat = round2(c.totalBeforeVat + base);
    c.buckets[bucket] = round2(c.buckets[bucket] + amount);
    c.maxOverdueDays = Math.max(c.maxOverdueDays, overdueDays);
    c.invoices.push({
      eventId: e.salesDocId ? "" : String(e._id),
      salesDocId: e.salesDocId || "",
      invoiceNo: e.billing.invoiceNo || "",
      invoiceSource: e.billing.invoiceSource || "",
      invoicedAt: e.billing.invoicedAt,
      dueAt: e.billing.dueAt,
      net: round2(st.gross),
      paid: round2(st.grossPaid),
      outstanding: amount,
      netBeforeVat: round2(st.net),
      paidBeforeVat: round2(st.paid),
      outstandingBeforeVat: base,
      transfer: round2(st.actualOutstanding),
      overdueDays,
      bucket,
      jobNo: e.jobNo || "",
      title: [e.title, e.system].filter(Boolean).join(" "),
      site: e.site || "",
      company: e.company || "",
      responsiblePerson: String(e.responsiblePerson || e.team || "").trim(), // หน้าลูกหนี้: งานของใคร + กรองตามผู้รับผิดชอบ (ยังไม่มอบหมาย = หัวหน้าทีม)
      responsiblePersonId: String((e.responsiblePerson ? e.responsiblePersonId : e.resPerson) || ""),
    });
  });
  const customers = [...byCustomer.values()]
    .map((c) => ({ ...c, customerIds: [...c.customerIds], invoices: c.invoices.sort((a, b) => b.overdueDays - a.overdueDays) }))
    .sort((a, b) => b.total - a.total);
  return { asOf: now, buckets, counts, total, totalBeforeVat, invoiceCount, customers, bucketDefs: BUCKETS.map(({ key, label }) => ({ key, label })) };
}

module.exports = { buildAging, bucketOf, BUCKETS };

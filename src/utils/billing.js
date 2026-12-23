/**
 * billing.js — คณิตศาสตร์ของการวางบิล/รับเงิน (ของกลาง ใช้ทั้ง route และตัวแจ้งเตือน)
 *
 * ⚠️ แยกออกมาเป็นไฟล์เดี่ยวเพราะเป็นตรรกะ "เรื่องเงิน" ที่ผิดไม่ได้ และต้องเทสต์ได้โดยไม่ต้องต่อ
 * ฐานข้อมูล — ตัวเลขพวกนี้ไปโผล่ในเอกสารที่ส่งให้ลูกค้าและในรายงานที่ผู้บริหารใช้ตัดสินใจ
 */

/**
 * ปัดทศนิยม 2 ตำแหน่งแบบเงินบาท
 * ⚠️ ห้ามใช้ Math.round(x * 100) / 100 ตรงๆ — เลขทศนิยมฐานสองทำให้ 1.005 กลายเป็น 1.00 แทนที่จะ
 * เป็น 1.01 (1.005 เก็บจริงเป็น 1.00499999999999989) ต้องขยับผ่าน exponent ของ string ก่อน
 */
function round2(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return Number(`${Math.round(Number(`${v}e2`))}e-2`);
}

/**
 * คำนวณยอดทั้งชุดจาก "ยอดก่อน VAT + อัตราภาษี"
 *
 * ⚠️ ทั้ง VAT และภาษีหัก ณ ที่จ่าย คิดจาก "ยอดก่อน VAT" เหมือนกันทั้งคู่ — ไม่ใช่คิดหัก ณ ที่จ่าย
 * จากยอดรวม VAT (ผิดหลักสรรพากรไทย และทำให้ยอดโอนจริงเพี้ยนทุกใบ)
 * ⚠️ ปัดทีละตัวแล้วค่อยบวก ไม่ใช่บวกก่อนปัดทีเดียว — ใบกำกับภาษีจริงแสดงยอด VAT เป็นบรรทัดแยก
 * ที่ปัดแล้ว ถ้าปัดทีหลังยอดในระบบจะไม่ตรงกับกระดาษที่ส่งลูกค้าไป
 *
 * @returns {{amountBeforeVat:number, vatRate:number, vatAmount:number,
 *            whtRate:number, whtAmount:number, netAmount:number}}
 */
function computeBillingAmounts({ amountBeforeVat, vatRate = 7, whtRate = 3 }) {
  const base = round2(amountBeforeVat);
  const vr = Number.isFinite(Number(vatRate)) ? Number(vatRate) : 0;
  const wr = Number.isFinite(Number(whtRate)) ? Number(whtRate) : 0;
  const vatAmount = round2((base * vr) / 100);
  const whtAmount = round2((base * wr) / 100);
  return {
    amountBeforeVat: base,
    vatRate: vr,
    vatAmount,
    whtRate: wr,
    whtAmount,
    netAmount: round2(base + vatAmount - whtAmount),
  };
}

/** วันครบกำหนดชำระ = วันวางบิล + เครดิตเทอม (คืน null ถ้ายังไม่ได้วางบิล) */
function computeDueAt(invoicedAt, creditTermDays) {
  if (!invoicedAt) return null;
  const d = new Date(invoicedAt);
  if (Number.isNaN(d.getTime())) return null;
  const days = Number(creditTermDays);
  d.setDate(d.getDate() + (Number.isFinite(days) ? days : 0));
  return d;
}

/** ยอดที่รับมาแล้วทั้งหมด (ผลรวมของรายการรับเงิน) */
function paidTotal(billing) {
  return round2((billing?.payments || []).reduce((sum, p) => sum + (Number(p.amount) || 0), 0));
}

/**
 * 💰 (23 ธ.ค. 2569 ผู้ใช้: "บันทึกรับเงินไม่อยากให้บันทึกค่ารวม vat ให้เอาค่าก่อน vat เสมอ จะได้ไม่งง")
 * net / paid / outstanding = "ก่อน VAT" (ตัวเลขเดียวกับหน้าจอ) · gross* = รวม VAT (รายงาน) · actual* = เงินที่โอนจริง
 * ⚠️ payments[].amount ในฐานข้อมูลยังเป็นเงินที่โอนจริง (รวม VAT หลังหัก ณ ที่จ่าย) — ใบเสร็จ/รายงานภาษีใช้ยอดนั้น
 * ⚠️ ต้องเหมือน da-app/src/shared/utils/billing.js
 */
function billAmounts(billing) {
  const actual = round2(billing?.netAmount);
  const base = round2(billing?.amountBeforeVat);
  if (!(base > 0) || !(actual > 0)) return { base: actual, gross: actual, actual };
  return { base, gross: round2(base + (Number(billing.vatAmount) || 0)), actual };
}
const scale = (amount, from, to) => (from > 0 ? round2((Number(amount) || 0) * (to / from)) : round2(amount));
/** เงินที่โอนจริง → ยอดก่อน VAT */
const toBeforeVat = (billing, amount) => { const a = billAmounts(billing); return scale(amount, a.actual, a.base); };

/**
 * สรุปสถานะของใบวางบิลใบหนึ่ง
 *
 * ⚠️ สถานะเป็น "ค่าคำนวณ" เสมอ ไม่เก็บลงฐานข้อมูล — ถ้าเก็บไว้ วันไหนลืมอัปเดตตอนบันทึกรับเงิน
 * สถานะจะค้างอยู่ที่ค่าเดิมและไม่มีอะไรฟ้อง (และ "เลยกำหนด" เปลี่ยนเองตามเวลาโดยไม่มีใครแตะข้อมูลเลย
 * ซึ่งเป็นไปไม่ได้ที่จะเก็บให้ถูกตลอด)
 *
 * @param {Date} [now] — ส่งเข้ามาได้เพื่อให้เทสต์กำหนดเวลาเองได้
 */
function billingStatus(billing, now = new Date()) {
  if (!billing?.invoicedAt) return { state: "not_invoiced", label: "ยังไม่ได้วางบิล" };

  const { base, gross, actual } = billAmounts(billing);
  const actualPaid = paidTotal(billing);
  const actualOutstanding = round2(actual - actualPaid);
  const paid = scale(actualPaid, actual, base);
  const grossPaid = scale(actualPaid, actual, gross);
  const money = {
    net: base, paid, outstanding: round2(base - paid),
    gross, grossPaid, grossOutstanding: round2(gross - grossPaid),
    actualNet: actual, actualPaid, actualOutstanding,
  };

  // ⚠️ ต้องเทียบด้วย <= 0 ไม่ใช่ === 0 — ลูกค้าโอนเกินเศษสตางค์เกิดขึ้นจริง ถ้าเทียบเท่ากันเป๊ะ
  // ใบนั้นจะค้างอยู่ในสถานะ "ชำระบางส่วน" ตลอดกาลทั้งที่รับเงินครบแล้ว
  if (actual > 0 && actualOutstanding <= 0) {
    return { state: "paid", label: "ชำระครบแล้ว", ...money, outstanding: 0, grossOutstanding: 0, actualOutstanding: 0 };
  }

  const due = billing.dueAt ? new Date(billing.dueAt) : null;
  const overdueDays = due ? Math.floor((now - due) / 86400000) : 0;
  if (due && overdueDays > 0) {
    return { state: "overdue", label: `เลยกำหนดชำระ ${overdueDays} วัน`, ...money, overdueDays };
  }
  if (actualPaid > 0) return { state: "partial", label: "ชำระบางส่วน", ...money };
  return { state: "unpaid", label: "รอชำระ", ...money };
}

module.exports = { round2, computeBillingAmounts, computeDueAt, paidTotal, billAmounts, toBeforeVat, billingStatus };

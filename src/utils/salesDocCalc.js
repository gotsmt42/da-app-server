/**
 * salesDocCalc — คำนวณยอดเอกสารขาย (ต้องตรงกับ da-app/src/features/salesDocs/salesDocCalc.js ทุกบรรทัด)
 *   รายการ: จำนวนเงิน = จำนวน × ราคาต่อหน่วย − ส่วนลดของบรรทัด
 *   ✅ (10 ธ.ค. 2569 ผู้ใช้: "ทำระบบส่วนลด ให้เลือกได้ว่าจะเป็น % หรือกรอกระบุเอง") ส่วนลดทั้งรายบรรทัดและท้ายบิล
 *      discountType "percent" = % ของยอด (0-100) · "amount" = บาท · amounts.discount เก็บเป็นบาทเสมอ
 *   ส่วนลดท้ายบิล → VAT แยก (บวกเพิ่ม) / VAT รวมในราคาแล้ว (ถอดออก) / ไม่มี VAT
 *   💵 หักเงินมัดจำ (deposit · บาท ก่อน VAT) — หักจากมูลค่าก่อนภาษีหลังส่วนลด แล้วคิด VAT จากยอดที่เหลือ
 *   หัก ณ ที่จ่าย คิดจากมูลค่าก่อน VAT · ยอดชำระสุทธิ = รวมทั้งสิ้น − หัก ณ ที่จ่าย
 */
const round2 = (n) => Math.round((Number(n) || 0) * 100 + Number.EPSILON) / 100;
const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);

const pctOrAmt = (type, value, base) => {
  const v = Math.max(0, num(value));
  if (type === "percent") return round2((Math.max(0, base) * Math.min(v, 100)) / 100);
  return Math.min(round2(v), Math.max(0, round2(base)));
};

function computeSalesDoc({ items = [], discount = 0, discountType = "amount", vatMode = "exclusive", vatRate = 7, whtRate = 0, deposit = 0 } = {}) {
  const rows = (items || []).map((it) => {
    const qty = num(it.qty, 1);
    const unitPrice = num(it.unitPrice);
    const dType = it.discountType === "percent" ? "percent" : "amount";
    const gross = round2(qty * unitPrice);
    const discAmt = gross > 0 ? pctOrAmt(dType, it.discount, gross) : 0;
    const disc = dType === "percent" ? Math.min(Math.max(0, num(it.discount)), 100) : discAmt;
    return { ...it, qty, unitPrice, discount: disc, discountType: dType, discountAmount: discAmt, amount: round2(gross - discAmt) };
  });
  const subtotal = round2(rows.reduce((s, r) => s + r.amount, 0));
  const billType = discountType === "percent" ? "percent" : "amount";
  const billDiscount = pctOrAmt(billType, discount, subtotal);
  const after = round2(subtotal - billDiscount);
  const rate = vatMode === "none" ? 0 : Math.max(0, num(vatRate, 7));
  let beforeVat = after;
  let vat = 0;
  let total = after;
  if (rate && vatMode === "inclusive") {
    beforeVat = round2((after * 100) / (100 + rate));
    vat = round2(after - beforeVat);
    total = after;
  } else if (rate) {
    vat = round2((after * rate) / 100);
    total = round2(after + vat);
  }
  const dep = Math.min(Math.max(0, round2(deposit)), Math.max(0, beforeVat));
  if (dep > 0) {
    beforeVat = round2(beforeVat - dep);
    vat = rate ? round2((beforeVat * rate) / 100) : 0;
    total = round2(beforeVat + vat);
  }
  const wr = Math.max(0, num(whtRate));
  const wht = round2((beforeVat * wr) / 100);
  return {
    items: rows,
    discount: billType === "percent" ? Math.min(Math.max(0, num(discount)), 100) : billDiscount,
    discountType: billType,
    vatMode: vatMode === "inclusive" || vatMode === "none" ? vatMode : "exclusive",
    vatRate: rate,
    whtRate: wr,
    amounts: { subtotal, discount: billDiscount, deposit: dep, beforeVat, vat, total, wht, net: round2(total - wht) },
  };
}

/**
 * 🧾 ใบวางบิลรวม / ใบเสร็จรวม — รายการ 1 บรรทัดต่อบิล (มูลค่าก่อนภาษี) · ยอดรวม = ผลรวมของแต่ละบิล (ไม่คิด VAT/หัก ณ ที่จ่ายซ้ำ)
 * @param {{docType, docNumber, issueDate, beforeVat, vat, total, wht, net, vatRate, whtRate}[]} billOf
 */
const BILL_LABEL = { invoice: "ใบวางบิล", tax_invoice: "ใบกำกับภาษี", cash_sale: "ขายเงินสด" };
const TH_MONTHS = ["ม.ค.", "ก.พ.", "มี.ค.", "เม.ย.", "พ.ค.", "มิ.ย.", "ก.ค.", "ส.ค.", "ก.ย.", "ต.ค.", "พ.ย.", "ธ.ค."];
/** "3 ธ.ค. 2569" (เวลาไทย) */
const thDate = (d) => {
  if (!d) return "";
  const t = new Date(new Date(d).getTime() + 7 * 3600 * 1000);
  return Number.isNaN(t.getTime()) ? "" : `${t.getUTCDate()} ${TH_MONTHS[t.getUTCMonth()]} ${t.getUTCFullYear() + 543}`;
};
function computeBillOf(billOf = [], dateText = thDate) {
  const rows = (billOf || []).map((b) => ({
    description: `${BILL_LABEL[b.docType] || "เอกสาร"} เลขที่ ${b.docNumber || "-"}${b.issueDate ? ` ลงวันที่ ${dateText(b.issueDate)}` : ""}`,
    detail: b.projectName || "", qty: 1, unit: "", unitPrice: round2(b.beforeVat), discount: 0, discountType: "amount", amount: round2(b.beforeVat), itemId: "",
  }));
  const s = (k) => round2((billOf || []).reduce((t, b) => t + (Number(b[k]) || 0), 0));
  const beforeVat = s("beforeVat");
  const vat = s("vat");
  const wht = s("wht");
  const rates = [...new Set((billOf || []).map((b) => Number(b.vatRate) || 0).filter(Boolean))];
  const whtRates = [...new Set((billOf || []).filter((b) => Number(b.wht) > 0).map((b) => Number(b.whtRate) || 0))];
  return {
    items: rows, discount: 0, discountType: "amount",
    vatMode: vat > 0 ? "exclusive" : "none", vatRate: vat > 0 ? (rates.length === 1 ? rates[0] : 7) : 0,
    whtRate: whtRates.length === 1 ? whtRates[0] : 0,
    amounts: { subtotal: beforeVat, discount: 0, deposit: 0, beforeVat, vat, total: round2(beforeVat + vat), wht, net: round2(beforeVat + vat - wht) },
  };
}

module.exports = { computeSalesDoc, computeBillOf, thDate, round2 };

/**
 * salesDocReports — รายงานเอกสารขาย (10 ธ.ค. 2569)
 * ✅ (ผู้ใช้: "เพิ่มหน้ารายงานเอกสานขาย … ไม่ต้องทั้งหมด ปรับใช้ให้สอดคล้องกับระบบเรา … ให้ระบบครบถ้วน ดูง่าย ใช้งานง่าย")
 *
 * หลักนับยอดขาย (ไม่นับซ้ำในสายเอกสารเดียวกัน · ไม่นับร่าง/ยกเลิก):
 *   ใบกำกับภาษี · ขายเงินสด = ยอดขาย
 *   ใบวางบิล/ใบแจ้งหนี้ = ยอดขาย เว้นแต่ออกใบกำกับภาษีอ้างใบนี้แล้ว (นับที่ใบกำกับภาษีแทน)
 *   ใบเสร็จที่ไม่อ้างเอกสารใด = ยอดขาย (ใบเสร็จที่อ้างบิล = การรับเงินของบิลนั้น ไม่ใช่ยอดขายใหม่)
 *   ใบเพิ่มหนี้ = บวก · ใบลดหนี้ = ลบ · ใบเสนอราคาไม่นับ
 * ⚙️ ฟังก์ชันคำนวณเป็น pure (รับรายการเอกสาร) — ส่วนดึงข้อมูลอยู่ใน runReport
 */
const SalesDoc = require("../models/SalesDoc");
const { combinedRows } = require("./salesDocService");

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const DONE = { $nin: ["draft", "cancelled"] };
// 💰 ใบเสร็จ "รอเก็บเงิน" ยังไม่ใช่เงินเข้า — ไม่นับในยอดรับชำระ/ลูกหนี้ที่รับแล้ว
const RECEIVED = { $nin: ["draft", "cancelled", "collecting"] };
const SALE_TYPES = ["invoice", "tax_invoice", "cash_sale", "receipt", "credit_note", "debit_note"];
const BILL_TYPES = ["invoice", "tax_invoice"];
const KINDS = ["summary", "byCustomer", "byItem", "bySalesperson", "ar", "collections", "quotations", "vat", "wht"];
const AGING = [
  { key: "current", label: "ยังไม่ถึงกำหนด" },
  { key: "d30", label: "เลย 1–30 วัน" },
  { key: "d60", label: "เลย 31–60 วัน" },
  { key: "d90", label: "เลย 61–90 วัน" },
  { key: "over90", label: "เลยเกิน 90 วัน" },
];
const sid = (v) => (v ? String(v) : "");
const amt = (d, k) => Number(d.amounts?.[k]) || 0;
const custOf = (d) => ({ customerId: sid(d.customer?.customerId), name: d.customer?.name || "ไม่ระบุลูกค้า", taxId: d.customer?.taxId || "", branch: d.customer?.branch || "" });
const dayStart = (d) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; };

/** เครื่องหมายของเอกสารในยอดขาย (0 = ไม่นับ) */
function saleSign(d, invoicedByTax = new Set()) {
  if (["draft", "cancelled"].includes(d.status)) return 0;
  if (d.billOf?.length) return 0; // 🧾 ใบวางบิลรวม/ใบเสร็จรวม = สรุปบิลเดิม ไม่ใช่ยอดขายใหม่
  switch (d.docType) {
    case "tax_invoice": case "cash_sale": case "debit_note": return 1;
    case "credit_note": return -1;
    case "invoice": return invoicedByTax.has(sid(d._id)) ? 0 : 1;
    case "receipt": return d.refDoc?.docId ? 0 : 1;
    default: return 0;
  }
}

/** แปลงเอกสารเป็นบรรทัดยอดขาย (มีเครื่องหมายแล้ว) */
function saleLines(docs, invoicedByTax) {
  const out = [];
  for (const d of docs) {
    const sign = saleSign(d, invoicedByTax);
    if (!sign) continue;
    out.push({
      _id: d._id, docType: d.docType, docNumber: d.docNumber || d.externalNo || "", status: d.status, source: d.source,
      issueDate: d.issueDate, customer: custOf(d), projectName: d.projectName || d.jobTitle || "",
      salesperson: d.salesperson?.name || d.createdBy?.name || "",
      sign, beforeVat: round2(sign * amt(d, "beforeVat")), vat: round2(sign * amt(d, "vat")), total: round2(sign * amt(d, "total")),
      items: d.items || [],
    });
  }
  return out;
}

const sumLines = (lines) => ({
  count: lines.length,
  beforeVat: round2(lines.reduce((s, l) => s + l.beforeVat, 0)),
  vat: round2(lines.reduce((s, l) => s + l.vat, 0)),
  total: round2(lines.reduce((s, l) => s + l.total, 0)),
});
const share = (v, all) => (all ? round2((v / all) * 100) : 0);
const monthKey = (d) => { const x = new Date(d); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}`; };
const stripItems = ({ items, ...rest }) => rest; // eslint-disable-line no-unused-vars

function summary(lines) {
  const totals = sumLines(lines);
  const group = (keyFn) => {
    const m = new Map();
    for (const l of lines) {
      const k = keyFn(l);
      const g = m.get(k) || { key: k, count: 0, beforeVat: 0, vat: 0, total: 0 };
      g.count += 1; g.beforeVat += l.beforeVat; g.vat += l.vat; g.total += l.total;
      m.set(k, g);
    }
    return [...m.values()].map((g) => ({ ...g, beforeVat: round2(g.beforeVat), vat: round2(g.vat), total: round2(g.total) }));
  };
  return {
    totals,
    byType: group((l) => l.docType),
    byMonth: group((l) => monthKey(l.issueDate)).sort((a, b) => a.key.localeCompare(b.key)),
    rows: lines.map(stripItems).sort((a, b) => new Date(a.issueDate) - new Date(b.issueDate) || String(a.docNumber).localeCompare(String(b.docNumber))),
  };
}

function byCustomer(lines) {
  const totals = sumLines(lines);
  const m = new Map();
  for (const l of lines) {
    const k = l.customer.customerId || `n:${l.customer.name.trim().toLowerCase()}`;
    const g = m.get(k) || { key: k, name: l.customer.name, taxId: l.customer.taxId, count: 0, beforeVat: 0, vat: 0, total: 0, lastDate: null };
    g.count += 1; g.beforeVat += l.beforeVat; g.vat += l.vat; g.total += l.total;
    if (!g.lastDate || new Date(l.issueDate) > new Date(g.lastDate)) g.lastDate = l.issueDate;
    if (!g.taxId && l.customer.taxId) g.taxId = l.customer.taxId;
    m.set(k, g);
  }
  const rows = [...m.values()].map((g) => ({ ...g, beforeVat: round2(g.beforeVat), vat: round2(g.vat), total: round2(g.total), share: share(g.beforeVat, totals.beforeVat) }))
    .sort((a, b) => b.beforeVat - a.beforeVat);
  return { totals: { ...totals, customers: rows.length }, rows };
}

/** ยอดตามสินค้า/บริการ — กระจายส่วนลดท้ายบิล/VAT รวมในราคา ให้ยอดรวมรายการ = มูลค่าก่อนภาษีของใบ */
function byItem(lines) {
  const totals = sumLines(lines);
  const m = new Map();
  const add = (k, name, unit, qty, amount, docId) => {
    const g = m.get(k) || { key: k, name, unit: unit || "", qty: 0, amount: 0, docs: new Set() };
    g.qty += qty; g.amount += amount; g.docs.add(docId);
    if (!g.unit && unit) g.unit = unit;
    m.set(k, g);
  };
  for (const l of lines) {
    const items = (l.items || []).filter((it) => (Number(it.amount) || 0) !== 0 || it.description);
    const raw = items.reduce((s, it) => s + (Number(it.amount) || 0), 0);
    if (!items.length || !raw) { add("__none", "ไม่ระบุรายการ (เอกสารภายนอก / ใบปรับยอด)", "", 0, l.beforeVat, sid(l._id)); continue; }
    const factor = l.beforeVat / (l.sign * raw); // ยอดจริงต่อ 1 บาทของรายการ (ไม่มีเครื่องหมาย)
    for (const it of items) {
      const name = String(it.description || "").trim() || "ไม่ระบุชื่อรายการ";
      const k = it.itemId ? `i:${it.itemId}` : `d:${name.toLowerCase()}`;
      add(k, name, it.unit, l.sign * (Number(it.qty) || 0), l.sign * (Number(it.amount) || 0) * factor, sid(l._id));
    }
  }
  const rows = [...m.values()].map((g) => ({ key: g.key, name: g.name, unit: g.unit, qty: round2(g.qty), amount: round2(g.amount), count: g.docs.size, share: share(g.amount, totals.beforeVat) }))
    .sort((a, b) => (a.key === "__none") - (b.key === "__none") || b.amount - a.amount);
  return { totals: { ...totals, items: rows.length }, rows };
}

function bySalesperson(lines) {
  const totals = sumLines(lines);
  const m = new Map();
  for (const l of lines) {
    const name = l.salesperson || "ไม่ระบุพนักงาน";
    const g = m.get(name) || { key: name, name, count: 0, beforeVat: 0, total: 0, customers: new Set() };
    g.count += 1; g.beforeVat += l.beforeVat; g.total += l.total;
    g.customers.add(l.customer.customerId || l.customer.name);
    m.set(name, g);
  }
  const rows = [...m.values()].map((g) => ({ key: g.key, name: g.name, count: g.count, customers: g.customers.size, beforeVat: round2(g.beforeVat), total: round2(g.total), share: share(g.beforeVat, totals.beforeVat) }))
    .sort((a, b) => b.beforeVat - a.beforeVat);
  return { totals, rows };
}

/**
 * ลูกหนี้คงค้างตามเอกสาร — ใบวางบิล → ใบกำกับภาษี นับเป็นหนี้ก้อนเดียว (ไม่ซ้ำ)
 * ยอดต้องได้ = ยอดสุทธิของใบล่าสุดในสาย + ใบเพิ่มหนี้ · ได้แล้ว = ใบเสร็จ + ใบลดหนี้ ที่อ้างใบใดก็ได้ในสาย
 */
function arReport(bills, related, asOf = new Date()) {
  const byId = new Map(bills.map((b) => [sid(b._id), b]));
  const chains = new Map(); // rootId → { root, tax }
  for (const b of bills) {
    const parent = b.docType === "tax_invoice" && b.refDoc?.docType === "invoice" ? sid(b.refDoc.docId) : "";
    const rootId = parent && byId.has(parent) ? parent : sid(b._id);
    const c = chains.get(rootId) || { ids: new Set(), main: null };
    c.ids.add(sid(b._id));
    if (!c.main || b.docType === "tax_invoice") c.main = b;
    chains.set(rootId, c);
  }
  const today = dayStart(asOf);
  const rows = [];
  for (const c of chains.values()) {
    const rel = related.filter((r) => c.ids.has(sid(r.refDoc?.docId)));
    const s = (t) => rel.filter((r) => r.docType === t).reduce((x, r) => x + amt(r, "net"), 0);
    const target = amt(c.main, "net") + s("debit_note");
    const settled = s("receipt") + s("credit_note");
    const outstanding = round2(target - settled);
    if (outstanding <= 0.005) continue;
    const due = c.main.dueDate ? dayStart(c.main.dueDate) : dayStart(c.main.issueDate);
    const overdueDays = Math.round((today - due) / 86400000);
    const bucket = overdueDays <= 0 ? "current" : overdueDays <= 30 ? "d30" : overdueDays <= 60 ? "d60" : overdueDays <= 90 ? "d90" : "over90";
    const docs = [...c.ids].map((id) => byId.get(id)).filter(Boolean);
    rows.push({
      _id: c.main._id, docType: c.main.docType, docNumber: c.main.docNumber || c.main.externalNo || "",
      chain: docs.map((d) => d.docNumber).filter(Boolean),
      issueDate: c.main.issueDate, dueDate: c.main.dueDate || null, customer: custOf(c.main), projectName: c.main.projectName || c.main.jobTitle || "",
      net: round2(target), settled: round2(settled), outstanding, overdueDays, bucket,
    });
  }
  rows.sort((a, b) => b.overdueDays - a.overdueDays);
  const buckets = Object.fromEntries(AGING.map((g) => [g.key, round2(rows.filter((r) => r.bucket === g.key).reduce((s, r) => s + r.outstanding, 0))]));
  const custs = new Set(rows.map((r) => r.customer.customerId || r.customer.name));
  return {
    asOf: today, bucketDefs: AGING, buckets, rows,
    totals: { count: rows.length, customers: custs.size, outstanding: round2(rows.reduce((s, r) => s + r.outstanding, 0)), overdue: round2(rows.filter((r) => r.overdueDays > 0).reduce((s, r) => s + r.outstanding, 0)) },
  };
}

/** การรับชำระเงิน — ใบเสร็จ + ขายเงินสด ตามวันที่รับเงิน */
function collections(docs) {
  const rows = docs.filter((d) => !["draft", "cancelled"].includes(d.status)).map((d) => ({
    _id: d._id, docType: d.docType, docNumber: d.docNumber || d.externalNo || "", paidAt: d.payment?.paidAt || d.issueDate,
    customer: custOf(d), refNumber: d.refDoc?.docNumber || "", method: d.payment?.method || "ไม่ระบุ", bank: d.payment?.bank || "",
    total: round2(amt(d, "total")), wht: round2(amt(d, "wht")), amount: round2(amt(d, "net")),
  })).sort((a, b) => new Date(a.paidAt) - new Date(b.paidAt));
  const m = new Map();
  for (const r of rows) {
    const g = m.get(r.method) || { method: r.method, count: 0, amount: 0 };
    g.count += 1; g.amount += r.amount; m.set(r.method, g);
  }
  return {
    totals: { count: rows.length, amount: round2(rows.reduce((s, r) => s + r.amount, 0)), wht: round2(rows.reduce((s, r) => s + r.wht, 0)), total: round2(rows.reduce((s, r) => s + r.total, 0)) },
    byMethod: [...m.values()].map((g) => ({ ...g, amount: round2(g.amount) })).sort((a, b) => b.amount - a.amount),
    rows,
  };
}

/** ใบเสนอราคา — สถานะ + อัตราปิดการขาย (อนุมัติ หรือออกเอกสารต่อแล้ว) */
function quotations(docs, nextByQuote = new Map()) {
  const rows = docs.filter((d) => d.status !== "draft").map((d) => {
    const next = nextByQuote.get(sid(d._id)) || [];
    return {
      _id: d._id, docNumber: d.docNumber || "", issueDate: d.issueDate, dueDate: d.dueDate || null, status: d.status,
      customer: custOf(d), projectName: d.projectName || d.jobTitle || "", salesperson: d.salesperson?.name || d.createdBy?.name || "",
      beforeVat: round2(amt(d, "beforeVat")), total: round2(amt(d, "total")), next, won: d.status === "approved" || next.length > 0,
    };
  }).sort((a, b) => new Date(b.issueDate) - new Date(a.issueDate));
  const live = rows.filter((r) => r.status !== "cancelled");
  const won = live.filter((r) => r.won);
  const decided = live.filter((r) => r.won || r.status === "rejected");
  const m = new Map();
  for (const r of rows) {
    const k = r.won && r.status !== "cancelled" ? "won" : r.status;
    const g = m.get(k) || { key: k, count: 0, beforeVat: 0 };
    g.count += 1; g.beforeVat += r.beforeVat; m.set(k, g);
  }
  return {
    totals: {
      count: live.length, beforeVat: round2(live.reduce((s, r) => s + r.beforeVat, 0)),
      won: won.length, wonValue: round2(won.reduce((s, r) => s + r.beforeVat, 0)),
      open: live.filter((r) => !r.won && ["issued", "sent"].includes(r.status)).length,
      winRate: decided.length ? round2((won.length / decided.length) * 100) : 0,
    },
    byStatus: [...m.values()].map((g) => ({ ...g, beforeVat: round2(g.beforeVat) })),
    rows,
  };
}

/** ภาษีขาย (รูปแบบรายงานภาษีขายของกรมสรรพากร) — ใบที่ยกเลิกแสดงไว้แต่ยอด 0 */
function vatReport(docs) {
  const rows = docs.filter((d) => d.status !== "draft" && d.vatMode !== "none").map((d) => {
    const cancelled = d.status === "cancelled";
    const sign = d.docType === "credit_note" ? -1 : 1;
    return {
      _id: d._id, docType: d.docType, docNumber: d.docNumber || d.externalNo || "", issueDate: d.issueDate, customer: custOf(d),
      refNumber: d.refDoc?.docNumber || "", cancelled,
      beforeVat: cancelled ? 0 : round2(sign * amt(d, "beforeVat")), vat: cancelled ? 0 : round2(sign * amt(d, "vat")), total: cancelled ? 0 : round2(sign * amt(d, "total")),
    };
  }).sort((a, b) => new Date(a.issueDate) - new Date(b.issueDate) || String(a.docNumber).localeCompare(String(b.docNumber)));
  const live = rows.filter((r) => !r.cancelled);
  return {
    totals: { count: live.length, cancelled: rows.length - live.length, beforeVat: round2(live.reduce((s, r) => s + r.beforeVat, 0)), vat: round2(live.reduce((s, r) => s + r.vat, 0)), total: round2(live.reduce((s, r) => s + r.total, 0)) },
    rows,
  };
}

/** ภาษีถูกหัก ณ ที่จ่าย — ใช้ตามหนังสือรับรอง 50 ทวิ จากลูกค้า */
function whtReport(docs) {
  const rows = docs.filter((d) => !["draft", "cancelled"].includes(d.status) && amt(d, "wht") > 0).map((d) => ({
    _id: d._id, docType: d.docType, docNumber: d.docNumber || d.externalNo || "", paidAt: d.payment?.paidAt || d.issueDate, customer: custOf(d),
    refNumber: d.refDoc?.docNumber || (d.billOf || []).map((b) => b.docNumber).join(", "), rate: Number(d.whtRate) || 0, base: round2(amt(d, "beforeVat")), wht: round2(amt(d, "wht")), net: round2(amt(d, "net")),
    // 📄 50 ทวิ จากลูกค้า
    certReceived: Boolean(d.whtCert?.received), certNo: d.whtCert?.certNo || "", certAt: d.whtCert?.receivedAt || null, certFile: d.whtCert?.fileUrl || "",
  })).sort((a, b) => new Date(a.paidAt) - new Date(b.paidAt));
  const missing = rows.filter((r) => !r.certReceived);
  return { totals: { count: rows.length, base: round2(rows.reduce((s, r) => s + r.base, 0)), wht: round2(rows.reduce((s, r) => s + r.wht, 0)), certMissing: missing.length, certMissingWht: round2(missing.reduce((s, r) => s + r.wht, 0)) }, rows };
}

// ── ดึงข้อมูล ────────────────────────────────────────────────────────────
const BASE_FIELDS = "docType docNumber externalNo status source issueDate dueDate customer projectName jobTitle salesperson createdBy amounts vatMode whtRate refDoc payment billOf.docId billOf.docNumber whtCert isDeposit deposit";

/**
 * @param {string} kind
 * @param {{ from: Date, to: Date, companyMatch: object|null }} opt
 */
async function runReport(kind, { from, to, companyMatch }) {
  const cm = companyMatch || {};
  const period = { issueDate: { $gte: from, $lte: to } };
  const paidPeriod = { $or: [{ "payment.paidAt": { $gte: from, $lte: to } }, { "payment.paidAt": null, issueDate: { $gte: from, $lte: to } }] };

  if (["summary", "byCustomer", "byItem", "bySalesperson"].includes(kind)) {
    const docs = await SalesDoc.find({ ...cm, ...period, docType: { $in: SALE_TYPES }, status: DONE })
      .select(BASE_FIELDS + (kind === "byItem" ? " items" : "")).lean();
    const invIds = docs.filter((d) => d.docType === "invoice").map((d) => d._id);
    const taxed = invIds.length
      ? await SalesDoc.distinct("refDoc.docId", { docType: "tax_invoice", "refDoc.docId": { $in: invIds }, status: DONE })
      : [];
    const lines = saleLines(docs, new Set(taxed.map(sid)));
    // เอกสารในช่วงที่ไม่นับเป็นยอดขาย — บอกผู้ใช้ว่าทำไมยอดเป็น 0 (เช่น มีแต่ใบเสนอราคา/ร่าง)
    const agg = await SalesDoc.aggregate([{ $match: { ...cm, ...period, docType: { $ne: "delivery_note" } } }, { $group: { _id: { t: "$docType", s: "$status" }, n: { $sum: 1 } } }]);
    const cnt = (fn) => agg.filter((g) => fn(g._id.t, g._id.s)).reduce((x, g) => x + g.n, 0);
    const skipped = {
      quotation: cnt((t, st) => t === "quotation" && st !== "draft"),
      draft: cnt((t, st) => st === "draft"),
      cancelled: cnt((t, st) => t !== "quotation" && st === "cancelled"),
      linkedReceipt: docs.filter((d) => d.docType === "receipt" && d.refDoc?.docId).length,
    };
    return { ...{ summary, byCustomer, byItem, bySalesperson }[kind](lines), skipped };
  }
  if (kind === "ar") {
    const bills = await SalesDoc.find({ ...cm, docType: { $in: BILL_TYPES }, status: DONE, "billOf.0": { $exists: false } }).select(BASE_FIELDS).lean();
    const related = bills.length
      ? (await SalesDoc.find({ "refDoc.docId": { $in: bills.map((b) => b._id) }, docType: { $in: ["receipt", "credit_note", "debit_note"] }, status: RECEIVED, "billOf.0": { $exists: false } }).select("docType amounts refDoc").lean())
        .concat(await combinedRows(bills.map((b) => b._id), RECEIVED))
      : [];
    return arReport(bills, related, new Date());
  }
  if (kind === "collections" || kind === "wht") {
    const docs = await SalesDoc.find({ ...cm, ...paidPeriod, docType: { $in: ["receipt", "cash_sale"] }, status: RECEIVED }).select(BASE_FIELDS).lean();
    return kind === "wht" ? whtReport(docs) : collections(docs);
  }
  if (kind === "quotations") {
    const docs = await SalesDoc.find({ ...cm, ...period, docType: "quotation", status: { $ne: "draft" } }).select(BASE_FIELDS).lean();
    const next = docs.length
      ? await SalesDoc.find({ "refDoc.docId": { $in: docs.map((d) => d._id) }, status: { $ne: "cancelled" }, docType: { $ne: "delivery_note" } }).select("docNumber refDoc").lean() // ใบส่งของไม่ใช่ขั้นถัดไปของสายเงิน
      : [];
    const m = new Map();
    for (const n of next) { const k = sid(n.refDoc.docId); m.set(k, [...(m.get(k) || []), n.docNumber || "ร่าง"]); }
    return quotations(docs, m);
  }
  if (kind === "vat") {
    const docs = await SalesDoc.find({ ...cm, ...period, docType: { $in: ["tax_invoice", "cash_sale", "credit_note", "debit_note"] }, status: { $ne: "draft" } }).select(BASE_FIELDS).lean();
    return vatReport(docs);
  }
  throw new Error("unknown report");
}

module.exports = { KINDS, AGING, runReport, saleSign, saleLines, summary, byCustomer, byItem, bySalesperson, arReport, collections, quotations, vatReport, whtReport };

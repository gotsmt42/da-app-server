/**
 * salesDocService — ตรรกะกลางของเอกสารขาย (ใช้ร่วมกันทั้ง routes/salesDocs.js และ routes/financeDocs.js)
 *   • ชนิดเอกสาร/คำนำหน้าเลขที่/การแปลงเอกสาร
 *   • ออกเลขที่ (atomic · แยกชนิด แยกปี พ.ศ.)
 *   • สถานะการชำระของใบแจ้งหนี้/ใบกำกับภาษี (จากใบเสร็จ + ใบลดหนี้/เพิ่มหนี้ที่อ้างถึง)
 */
const SalesDoc = require("../models/SalesDoc");
const DocCounter = require("../models/DocCounter");
const { computeSalesDoc, computeBillOf, round2 } = require("../utils/salesDocCalc");

const TYPES = {
  quotation: { label: "ใบเสนอราคา", prefix: "QT", editableIssued: true, convert: ["invoice", "tax_invoice", "cash_sale", "delivery_note"] },
  invoice: { label: "ใบวางบิล / ใบแจ้งหนี้", prefix: "BL", editableIssued: true, convert: ["tax_invoice", "receipt"] },
  tax_invoice: { label: "ใบกำกับภาษี", prefix: "INV", editableIssued: false, convert: ["receipt", "credit_note", "debit_note"] },
  receipt: { label: "ใบเสร็จรับเงิน", prefix: "RE", editableIssued: false, convert: [] },
  cash_sale: { label: "ขายเงินสด", prefix: "CA", editableIssued: false, convert: ["credit_note", "debit_note"] },
  credit_note: { label: "ใบลดหนี้", prefix: "CN", editableIssued: false, convert: [] },
  debit_note: { label: "ใบเพิ่มหนี้", prefix: "DN", editableIssued: false, convert: [] },
  // 🚚 (11 ธ.ค. 2569 ผู้ใช้: "เพิ่มระบบ การออกใบส่งของจาก ใบเสนอราคา ให้สามารถจัดการ และดำเนินการได้ง่าย ให้สมบูรณ์")
  delivery_note: { label: "ใบส่งของ", prefix: "DO", editableIssued: true, convert: [] },
};
// ใบที่ "ไม่ใช่ขั้นถัดไปของสายเงิน" — ไม่ทำให้ต้นทางล็อก/จบขั้น/อนุมัติอัตโนมัติ (ใบส่งของออกคู่กับสายเงินได้เสมอ)
const SIDE_TYPES = ["delivery_note"];
const BILL_TYPES = ["invoice", "tax_invoice"];

const buddhistYear = (d = new Date()) => new Date(new Date(d).getTime() + 7 * 3600 * 1000).getUTCFullYear() + 543;

/**
 * ✅ (10 ธ.ค. 2569 ผู้ใช้: "เลขเอกสารต่างๆ ใช้คำให้ถูก ใบวางบิล BL, ใบกำกับภาษี INV, ใบเสร็จ RE") — รูปแบบเดียวกับโปรแกรมบัญชีเดิม
 *    <คำนำหน้า><ปี ค.ศ.><เดือน><ลำดับ 4 หลัก> เช่น BL2026120021 · INV2026120017 · RE2026120012 — ลำดับเริ่มใหม่ทุกเดือน
 *    ⚠️ ระหว่างทยอยย้ายจากโปรแกรมเดิม ตั้ง "เลขที่ถัดไป" ต่อจากโปรแกรมเดิมได้ (setNextSeq) กันเลขชนกัน
 */
const periodOf = (date = new Date()) => {
  const t = new Date(new Date(date).getTime() + 7 * 3600 * 1000);
  return `${t.getUTCFullYear()}${String(t.getUTCMonth() + 1).padStart(2, "0")}`;
};
// scope = "" (บริษัทหลัก/ตัวนับเดิม) หรือ id ของบริษัทผู้ออก — เลขที่แยกตามบริษัท
const counterKey = (docType, period, scope = "") => (scope ? `sales:${scope}:${docType}:${period}` : `sales:${docType}:${period}`);
const formatNumber = (docType, period, seq) => `${TYPES[docType].prefix}${period}${String(seq).padStart(4, "0")}`;

/** เลขที่ถัดไป (กินเลขจริง · atomic) */
async function nextNumber(docType, date = new Date(), companyId = null) {
  const period = periodOf(date);
  const scope = await numberScope(companyId);
  const counter = await DocCounter.findOneAndUpdate({ key: counterKey(docType, period, scope) }, { $inc: { seq: 1 } }, { new: true, upsert: true, setDefaultsOnInsert: true });
  return formatNumber(docType, period, counter.seq);
}

/** เลขที่ถัดไปของเดือนปัจจุบันทุกชนิด (ดูอย่างเดียว ไม่กินเลข) */
async function peekNumbers(date = new Date(), companyId = null) {
  const period = periodOf(date);
  const scope = await numberScope(companyId);
  const rows = await DocCounter.find({ key: { $in: Object.keys(TYPES).map((t) => counterKey(t, period, scope)) } }).lean();
  const seqOf = (t) => rows.find((r) => r.key === counterKey(t, period, scope))?.seq || 0;
  return Object.keys(TYPES).map((t) => ({ docType: t, label: TYPES[t].label, prefix: TYPES[t].prefix, period, next: seqOf(t) + 1, nextNumber: formatNumber(t, period, seqOf(t) + 1) }));
}

/** ตั้งเลขลำดับถัดไปของเดือนนี้ (ต่อจากโปรแกรมเดิม) — ห้ามถอยหลังกว่าที่ระบบออกไปแล้ว */
async function setNextSeq(docType, next, date = new Date(), companyId = null) {
  const period = periodOf(date);
  const key = counterKey(docType, period, await numberScope(companyId));
  const cur = (await DocCounter.findOne({ key }).lean())?.seq || 0;
  const want = Math.floor(Number(next)) - 1;
  if (!(want >= 0) || want > 9998) throw Object.assign(new Error("เลขลำดับต้องอยู่ระหว่าง 1-9999"), { status: 400 });
  if (want < cur) throw Object.assign(new Error(`ระบบออกเลขถึง ${formatNumber(docType, period, cur)} แล้ว — ตั้งให้ต่ำกว่านี้ไม่ได้`), { status: 409 });
  await DocCounter.updateOne({ key }, { $set: { seq: want } }, { upsert: true });
  return formatNumber(docType, period, want + 1);
}

// ── บริษัทผู้ออกเอกสาร (หัวกระดาษ) ───────────────────────────────────────────
const SellerCompany = require("../models/SellerCompany");

// ⚡ (10 ธ.ค. 2569 ผู้ใช้: "ปรับปรุงประสิทธิภาพให้ทำงานได้เร็วที่สุด") บริษัทผู้ออกถูกอ่านทุกคำขอ (กรองรายการ/หัวกระดาษ/เลขที่)
//    → จำไว้ในหน่วยความจำ 60 วิ · แก้บริษัท/สีเมื่อไรเรียก invalidateCompanies() ให้โหลดใหม่ทันที
let companyCache = null; // { at, list }
const COMPANY_TTL = 60_000;
function invalidateCompanies() { companyCache = null; }
async function allCompanies() {
  if (companyCache && Date.now() - companyCache.at < COMPANY_TTL) return companyCache.list;
  const list = await SellerCompany.find({}).sort({ createdAt: 1 }).lean();
  companyCache = { at: Date.now(), list };
  return list;
}

/** มีบริษัทอย่างน้อย 1 แห่งเสมอ — ครั้งแรกสร้างจากข้อมูลองค์กรเดิม (บริษัทหลัก + ตัวนับเลขที่ชุดเดิม) */
// 🐛 (15 ธ.ค. 2569 ผู้ใช้: "ทำไมขึ้นซ้ำ") หน้าเอกสารขายเปิดครั้งแรกยิงรายการบริษัทพร้อมกันหลายคำขอ ทุกคำขอเห็น "ยังไม่มี"
//    แล้วต่างคนต่างสร้างบริษัทหลักจากข้อมูลองค์กร → ได้ 2 ใบเหมือนกัน (ไม่มี unique index ให้ catch จับ)
//    แก้: (1) ทำครั้งเดียวต่อเวลา (คำขอที่มาพร้อมกันรอผลเดียวกัน) · (2) upsert ด้วยคีย์ legacyNumbering + unique index ใน model
//         (3) ข้อมูลที่ซ้ำไปแล้ว รวมเหลือใบเดียว (dedupeLegacy) — ย้ายเอกสารที่อ้างใบซ้ำมาที่ใบที่เก็บไว้
let ensuring = null;
let deduped = false;
function ensureCompanies() {
  if (!ensuring) ensuring = ensureCompaniesOnce().finally(() => { ensuring = null; });
  return ensuring;
}
async function ensureCompaniesOnce() {
  if (!deduped) { deduped = true; try { await dedupeLegacy(); } catch (e) { console.error("❌ รวมหัวกระดาษบริษัทที่ซ้ำไม่สำเร็จ:", e.message); } }
  if ((await allCompanies()).length) return;
  invalidateCompanies();
  if (await SellerCompany.exists({})) return;
  let s = {};
  try { s = (await require("../models/OrgSetting").current()) || {}; } catch { /* ใช้ค่าว่าง */ }
  try {
    await SellerCompany.updateOne({ legacyNumbering: true }, { $setOnInsert: {
      nameTh: s.nameTh || "บริษัทของคุณ", nameEn: s.nameEn || "", address: s.address || "", taxId: s.taxId || "",
      phone: s.tel || "", email: s.email || "", website: s.website || "", logoUrl: "", isDefault: true, legacyNumbering: true, active: true,
    } }, { upsert: true });
  } catch { /* อีกเครื่องสร้างไปพร้อมกัน (unique index กันไว้) — ไม่เป็นไร */ }
  invalidateCompanies();
}

/** บริษัทหลักชุดเดิม (legacyNumbering) ที่ถูกสร้างซ้ำ → เหลือใบเดียว
 *  เก็บใบที่ผู้ใช้แก้แล้ว (มีโลโก้/มีคนแก้) ไม่งั้นใบเก่าสุด · เอกสารขาย / 50 ทวิ / ภาษีซื้อที่อ้างใบซ้ำ ย้ายมาอ้างใบที่เก็บ */
async function dedupeLegacy() {
  const rows = await SellerCompany.find({ legacyNumbering: true }).sort({ createdAt: 1 }).lean();
  if (rows.length < 2) return;
  const keep = rows.find((r) => r.logoUrl || r.updatedBy?.userId) || rows[0];
  const drop = rows.filter((r) => String(r._id) !== String(keep._id)).map((r) => r._id);
  const set = { companyId: keep._id };
  await SalesDoc.updateMany({ "seller.companyId": { $in: drop } }, { $set: { "seller.companyId": set.companyId } });
  await require("../models/WhtCertificate").updateMany({ "payer.companyId": { $in: drop } }, { $set: { "payer.companyId": set.companyId } });
  await require("../models/PurchaseVat").updateMany({ "buyer.companyId": { $in: drop } }, { $set: { "buyer.companyId": set.companyId } });
  await SellerCompany.deleteMany({ _id: { $in: drop } });
  if (rows.some((r) => r.isDefault) && !(await SellerCompany.exists({ isDefault: true, active: true }))) {
    await SellerCompany.updateOne({ _id: keep._id }, { $set: { isDefault: true, active: true } });
  }
  invalidateCompanies();
  try { await SellerCompany.createIndexes(); } catch { /* สร้าง index ไม่ได้ก็ยังมีตัวกันในโปรเซสอยู่ */ }
  console.log(`🧹 รวมหัวกระดาษบริษัทหลักที่ซ้ำ ${rows.length} → 1`);
}

/** บริษัทตาม id (ที่ยังใช้งาน) · ไม่พบ/ไม่ระบุ = บริษัทหลัก */
async function companyOf(companyId) {
  await ensureCompanies();
  const list = await allCompanies();
  if (companyId) {
    const c = list.find((x) => String(x._id) === String(companyId));
    if (c) return c;
  }
  return list.find((x) => x.isDefault && x.active) || list.find((x) => x.active) || null;
}

/** ตัวนับเลขที่ของบริษัทนี้ ("" = ชุดเดิมของบริษัทหลักแรก) */
async function numberScope(companyId) {
  const c = await companyOf(companyId);
  return !c || c.legacyNumbering ? "" : String(c._id);
}

/** ข้อมูลผู้ขายที่แช่แข็งไว้ในเอกสาร (หัวกระดาษ PDF ใช้ชุดนี้) */
async function sellerSnapshot(companyId = null) {
  try {
    const c = await companyOf(companyId);
    if (!c) return { nameTh: "", nameEn: "", address: "", taxId: "" };
    return {
      companyId: c._id, shortName: c.shortName || "", nameTh: c.nameTh || "", nameEn: c.nameEn || "", address: c.address || "", taxId: c.taxId || "",
      branch: c.branch || "", phone: c.phone || "", email: c.email || "", website: c.website || "", logoUrl: c.logoUrl || "",
      builtinLogo: !c.logoUrl && Boolean(c.legacyNumbering),
    };
  } catch {
    return { nameTh: "", nameEn: "", address: "", taxId: "" };
  }
}

/**
 * อัปเดตสถานะการชำระของใบแจ้งหนี้/ใบกำกับภาษี (เฉพาะใบที่ไม่ได้ผูกบิลของงาน — ใบของงานใช้สถานะบิลของงาน)
 *   ยอดที่ต้องได้ = ยอดสุทธิ + ใบเพิ่มหนี้ · ยอดที่ได้แล้ว = ใบเสร็จ + ใบลดหนี้ (ที่ออกแล้ว ไม่ยกเลิก)
 */
const LIVE = { $nin: ["draft", "cancelled"] };

/**
 * เอกสารที่มีผลกับยอดของใบแจ้งหนี้/ใบกำกับ — ใบลูกตรง + (ใบแจ้งหนี้) ใบเสร็จ/ลดหนี้/เพิ่มหนี้ ที่ออกจากใบกำกับภาษีของใบนี้
 * 🔗 (10 ธ.ค. 2569) เดิมนับแค่ใบลูกตรง — วางบิล BL → ออกใบกำกับ INV → รับเงินใบเสร็จ RE อ้าง INV
 *    ใบวางบิลจึงค้าง "รอดำเนินการ" ทั้งที่รับเงินครบแล้ว (รายงานลูกหนี้นับเป็นชุดเดียวกันอยู่แล้ว — ให้สถานะตรงกับรายงาน)
 */
async function billRelated(bill) {
  const kids = await SalesDoc.find({ "refDoc.docId": bill._id, status: LIVE }).select("_id docType amounts status").lean();
  const taxIds = bill.docType === "invoice" ? kids.filter((k) => k.docType === "tax_invoice").map((k) => k._id) : [];
  const grand = taxIds.length ? await SalesDoc.find({ "refDoc.docId": { $in: taxIds }, status: LIVE, docType: { $in: ["receipt", "credit_note", "debit_note"] } }).select("docType amounts status").lean() : [];
  // 🧾 ใบเสร็จรวม — ตัดชำระบิลนี้ (หรือใบกำกับของใบวางบิลนี้) ตามยอดที่จัดสรรไว้
  const combined = await combinedRows([bill._id, ...taxIds], LIVE);
  return kids.concat(grand, combined);
}

/**
 * 🧾 (14 ธ.ค. 2569 ใบเสร็จรวม) ใบเสร็จที่รวมหลายบิล → "แถวเสมือน" 1 แถวต่อบิล (refDoc = บิลนั้น · ยอด = ยอดที่ตัดบิลนั้น)
 *    ใช้ทุกที่ที่นับการรับเงินผ่าน refDoc (สถานะบิล · ลูกหนี้ · บิลของงาน) ให้นับใบเสร็จรวมได้โดยไม่ต้องแก้สูตรเดิม
 */
async function combinedRows(ids, status = LIVE) {
  const list = (ids || []).filter(Boolean);
  if (!list.length) return [];
  const want = new Set(list.map(String));
  const docs = await SalesDoc.find({ docType: "receipt", "billOf.docId": { $in: list }, status }).select("docType docNumber status issueDate payment billOf").lean();
  return docs.flatMap((d) => (d.billOf || []).filter((b) => want.has(String(b.docId))).map((b) => ({
    _id: d._id, docType: "receipt", docNumber: d.docNumber, status: d.status, issueDate: d.issueDate, payment: d.payment, combined: true,
    refDoc: { docId: b.docId, docType: b.docType, docNumber: b.docNumber },
    amounts: { beforeVat: b.beforeVat, vat: b.vat, total: b.total, wht: b.wht, net: b.net },
  })));
}

const isSummary = (d) => (d?.billOf?.length || 0) > 0;

/** สถานะของใบวางบิลรวม = ตามบิลที่รวมไว้ (ครบทุกใบ = เปิดใบเสร็จแล้ว/ชำระแล้ว · บางใบ = ชำระบางส่วน) */
async function refreshSummaryStatus(bill) {
  const ids = bill.billOf.map((b) => b.docId);
  const docs = await SalesDoc.find({ _id: { $in: ids } }).select("status").lean();
  const live = docs.filter((d) => d.status !== "cancelled");
  const all = (sts) => live.length > 0 && live.every((d) => sts.includes(d.status));
  const any = live.some((d) => ["paid", "collecting", "partial"].includes(d.status));
  const next = all(["paid"]) ? "paid" : all(["paid", "collecting"]) ? "collecting" : any ? "partial" : bill.sentAt ? "sent" : "issued";
  if (bill.status !== next) { bill.status = next; await bill.save(); }
  return bill;
}

/**
 * บิลของลูกค้าที่ยังค้างชำระ (สำหรับรวมบิล / ใบแจ้งยอด) — ใบวางบิลที่ออกใบกำกับต่อแล้ว นับที่ใบกำกับ · ไม่รวมใบรวมเอง
 * @returns {Promise<{ doc, outstanding }[]>}
 */
async function openBills(match = {}) {
  const bills = await SalesDoc.find({ ...match, docType: { $in: BILL_TYPES }, status: { $in: ["issued", "sent", "partial"] }, "billOf.0": { $exists: false } })
    .select("docType docNumber externalNo source status issueDate dueDate customer projectName jobTitle eventId amounts vatRate whtRate seller.companyId refDoc nextDoc").sort({ issueDate: 1, createdAt: 1 }).lean();
  const out = [];
  for (const b of bills) {
    if (b.docType === "invoice" && b.nextDoc?.docType === "tax_invoice") continue;
    // eslint-disable-next-line no-await-in-loop -- จำนวนบิลค้างของลูกค้ารายเดียวไม่มาก
    const o = await outstandingOf(b);
    if (o > 0.005) out.push({ doc: b, outstanding: o });
  }
  return out;
}

/** แถว billOf จากบิล + ยอดค้าง (สัดส่วนตามยอดค้าง/ยอดสุทธิ — ค้างเต็มใบ = ยอดเต็ม) */
function billOfEntry(b, outstanding) {
  const net = Number(b.amounts?.net) || 0;
  const r = net > 0 ? Math.min(1, outstanding / net) : 1;
  const full = Math.abs(r - 1) < 0.00001;
  const beforeVat = full ? round2(b.amounts?.beforeVat) : round2((Number(b.amounts?.beforeVat) || 0) * r);
  const wht = full ? round2(b.amounts?.wht) : round2((Number(b.amounts?.wht) || 0) * r);
  const total = round2(outstanding + wht);
  return {
    docId: b._id, docType: b.docType, docNumber: b.docNumber || b.externalNo || "", issueDate: b.issueDate, dueDate: b.dueDate || null,
    projectName: b.projectName || b.jobTitle || "", vatRate: Number(b.vatRate) || 0, whtRate: Number(b.whtRate) || 0,
    beforeVat, vat: round2(total - beforeVat), total, wht, net: round2(outstanding),
  };
}

async function refreshBillStatus(billId) {
  if (!billId) return null;
  const bill = await SalesDoc.findById(billId);
  if (!bill || !BILL_TYPES.includes(bill.docType) || ["draft", "cancelled"].includes(bill.status)) return bill;
  if (isSummary(bill)) return refreshSummaryStatus(bill);
  const related = await billRelated(bill);
  const sum = (t, onlyCollected) => round2(related.filter((r) => r.docType === t && !(onlyCollected && r.status === "collecting")).reduce((s, r) => s + (Number(r.amounts?.net) || 0), 0));
  const target = round2((Number(bill.amounts?.net) || 0) + sum("debit_note"));
  // 💰 (11 ธ.ค. 2569 ผู้ใช้: "ถ้าใบเสร็จยังไม่บันทึกเก็บเงิน ใบกำกับภาษีก็ต้องเป็นสถานะ รอเก็บเงิน")
  //    received = เงินเข้าจริง (ใบเสร็จที่บันทึกเก็บเงินแล้ว + ใบลดหนี้) · receipted = ออกใบเสร็จแล้วทั้งหมด (รวมที่ยังรอเก็บเงิน)
  const received = round2(sum("receipt", true) + sum("credit_note"));
  const receipted = round2(sum("receipt") + sum("credit_note"));
  const next = received > 0 && received + 0.005 >= target ? "paid"
    : receipted > 0 && receipted + 0.005 >= target ? "collecting"
      : receipted > 0 ? "partial" : bill.sentAt ? "sent" : "issued";
  if (bill.status !== next) {
    bill.status = next;
    await bill.save();
  }
  return bill;
}

/** ยอดค้างของใบแจ้งหนี้ (สำหรับเติมยอดใบเสร็จ) */
async function outstandingOf(bill) {
  if (isSummary(bill)) {
    // ใบวางบิลรวม = ยอดค้างของบิลทุกใบที่รวมไว้
    const docs = await SalesDoc.find({ _id: { $in: bill.billOf.map((b) => b.docId) }, status: { $nin: ["draft", "cancelled"] } }).lean();
    let t = 0;
    // eslint-disable-next-line no-await-in-loop -- ใบรวมมีไม่กี่บิล
    for (const d of docs) t += Math.max(0, await outstandingOf(d));
    return round2(t);
  }
  const related = await billRelated(bill);
  const sum = (t) => related.filter((r) => r.docType === t).reduce((s, r) => s + (Number(r.amounts?.net) || 0), 0);
  return round2((Number(bill.amounts?.net) || 0) + sum("debit_note") - sum("receipt") - sum("credit_note"));
}

/** ใบลูกที่ออกแล้วใบแรกของเอกสารนี้ (ไม่นับร่าง/ยกเลิก) — ใช้กันแก้/ยกเลิก/เปลี่ยนสถานะใบต้นทาง */
const liveChild = (docId, types) => SalesDoc.findOne({ "refDoc.docId": docId, status: LIVE, docType: types ? { $in: types } : { $nin: SIDE_TYPES } }).select("docType docNumber").lean();
/**
 * 🔗 (11 ธ.ค. 2569 ผู้ใช้: "ทำไมเอกสารที่ออกใบวางบิลแล้ว ยังให้มีปุ่มกดออกซ้ำได้อีก แบบนี้ก็งง")
 *    ใบนี้ "จบขั้น" แล้วหรือยัง — จบแล้ว = สร้างเอกสารต่อไม่ได้อีก (กันออกซ้ำ ยอดซ้อน)
 *    · ใบเสนอราคา: ออกใบวางบิล/ใบกำกับภาษี/ขายเงินสด ใบใดใบหนึ่งแล้ว
 *    · ใบวางบิล: ออกใบกำกับภาษีแล้ว (ใบเสร็จต้องออกจากใบกำกับภาษี) · หรือรับชำระครบแล้ว
 *    · ใบกำกับภาษี: ล็อกเฉพาะ "ใบเสร็จ" เมื่อรับชำระครบ — ผ่อนงวดยังออกใบเสร็จงวดถัดไปได้ · ใบลดหนี้/ใบเพิ่มหนี้ออกได้เสมอ
 *    @returns ใบที่ทำให้จบ (หรือ { docType: "paid" }) · null = ยังสร้างต่อได้
 */
async function chainDone(src, to) {
  if (src.docType === "quotation") {
    // 💳 แบ่งจ่ายอยู่ (ทุกใบลูกเป็นงวด) = สร้างแบบเต็มใบไม่ได้ ต้องใช้ "แบ่งจ่าย" งวดถัดไป
    const kids = await SalesDoc.find({ "refDoc.docId": src._id, status: LIVE, docType: { $in: ["invoice", "tax_invoice", "cash_sale"] } }).select("docType docNumber installment").lean();
    if (!kids.length) return null;
    if (kids.every((k) => k.installment?.no > 0)) return { docType: "split", docNumber: "" };
    return kids.find((k) => !(k.installment?.no > 0));
  }
  if (src.docType === "invoice") {
    const tax = await liveChild(src._id, ["tax_invoice"]);
    if (tax) return tax;
    if (["paid", "collecting"].includes(src.status)) return { docType: "paid", docNumber: "" };
  }
  // 🔗 (11 ธ.ค. 2569 ผู้ใช้: "สร้างใบเสร็จแล้วทำไมขึ้นสร้างได้อีก") ใบกำกับรับชำระครบ = ออกใบเสร็จซ้ำไม่ได้ (ใบลดหนี้/เพิ่มหนี้ยังออกได้)
  if (src.docType === "tax_invoice" && to === "receipt" && ["paid", "collecting"].includes(src.status)) return { docType: "paid", docNumber: "" };
  return null;
}

const QUOTE_DONE_BY = ["invoice", "tax_invoice", "cash_sale"];

/**
 * 🔗 อัปเดตใบต้นทาง 1 ใบตามใบลูกปัจจุบัน
 *   • nextDoc = ใบลูกที่ออกล่าสุด (แสดง "ดำเนินการแล้ว → BL…" · ล็อกการแก้ไข)
 *   • ใบเสนอราคาที่ออกใบวางบิล/ใบกำกับ/ขายเงินสดต่อแล้ว → "อนุมัติแล้ว" อัตโนมัติ (ผู้ใช้ 10 ธ.ค. 2569: "ป้องกันไม่ให้งง และสับสน")
 *     ใบลูกถูกยกเลิกภายหลัง = คงอนุมัติไว้ (ลูกค้าอนุมัติไปแล้วจริง) แต่ปลดล็อกให้แก้/เปลี่ยนสถานะได้อีก
 *   • ใบแจ้งหนี้/ใบกำกับ → คำนวณสถานะการชำระใหม่
 */
async function refreshParent(parentId) {
  const p = await SalesDoc.findById(parentId);
  if (!p) return null;
  const kids = await SalesDoc.find({ "refDoc.docId": p._id, status: LIVE, docType: { $nin: SIDE_TYPES } }).select("docType docNumber issuedAt createdAt installment amounts.total").sort({ issuedAt: -1, createdAt: -1 }).lean();
  const k = kids[0];
  const next = k ? { docId: k._id, docType: k.docType, docNumber: k.docNumber || "", count: kids.length } : { docId: null, docType: "", docNumber: "", count: 0 };
  let changed = String(p.nextDoc?.docId || "") !== String(next.docId || "") || (p.nextDoc?.count || 0) !== next.count;
  if (changed) p.nextDoc = next;
  // 💳 ใบเสนอราคาที่แบ่งจ่าย: นับงวด + ยอดที่ออกแล้ว (ไม่นับร่าง/ยกเลิก)
  if (p.docType === "quotation") {
    const inst = kids.filter((x) => x.installment?.no > 0);
    const split = { count: inst.length, billed: round2(inst.reduce((t, x) => t + (Number(x.amounts?.total) || 0), 0)) };
    if ((p.split?.count || 0) !== split.count || Math.abs((p.split?.billed || 0) - split.billed) > 0.004) { p.split = split; changed = true; }
  }
  if (p.docType === "quotation" && !["draft", "cancelled", "approved"].includes(p.status)) {
    const done = kids.find((x) => QUOTE_DONE_BY.includes(x.docType));
    if (done) {
      p.status = "approved";
      p.decidedAt = p.decidedAt || new Date();
      p.log.push({ at: new Date(), by: "ระบบ", action: "status", detail: `approved — อัตโนมัติ (ออก ${done.docNumber} ต่อจากใบนี้แล้ว)` });
      changed = true;
    }
  }
  if (changed) await p.save();
  if (BILL_TYPES.includes(p.docType)) {
    await refreshBillStatus(p._id);
    // 🧾 ใบวางบิลรวมที่มีบิลนี้อยู่ — สถานะตามบิลที่รวมไว้
    const sums = await SalesDoc.find({ docType: "invoice", "billOf.docId": p._id, status: LIVE }).select("_id").lean();
    for (const x of sums) await refreshBillStatus(x._id); // eslint-disable-line no-await-in-loop
  }
  return p;
}

/** อัปเดตทั้งสาย: ใบต้นทาง → ต้นทางของต้นทาง (เช่น RE → INV → BL → QT) */
async function refreshChain(docId) {
  let id = docId;
  for (let i = 0; id && i < 4; i += 1) {
    // eslint-disable-next-line no-await-in-loop -- ไล่ขึ้นทีละชั้น ชั้นบนต้องเห็นสถานะใหม่ของชั้นล่าง
    const p = await refreshParent(id);
    id = p?.refDoc?.docId || null;
  }
}

/**
 * 🔗 อัปเดตทุกใบที่ใบนี้อ้างถึง — สายต้นทาง (refDoc) + บิลทุกใบในใบรวม (billOf) + เงินมัดจำที่หัก
 *    (บิลที่ผูกงาน → สะท้อนเข้างานด้วย เพราะใบรวมเองไม่ได้ผูกงาน)
 */
async function refreshLinks(doc) {
  if (!doc) return;
  for (const b of doc.billOf || []) {
    // eslint-disable-next-line no-await-in-loop -- ทีละบิล
    await refreshChain(b.docId);
  }
  if ((doc.billOf || []).length) {
    const evs = await SalesDoc.find({ _id: { $in: doc.billOf.map((b) => b.docId) }, eventId: { $ne: null } }).select("eventId").lean();
    for (const e of evs) { try { require("./jobLinkSync").schedule(e.eventId); } catch { /* ไม่บล็อก */ } }
  }
  if (doc.refDoc?.docId) await refreshChain(doc.refDoc.docId);
}

/**
 * 💵 ใบรับเงินมัดจำของลูกค้าที่ยังหักไม่หมด — ยอดคงเหลือ = มูลค่าก่อน VAT − ที่หักไปแล้ว (ใบที่ไม่ยกเลิก)
 * @param {object} match ตัวกรองลูกค้า · @param {string} [exceptId] ไม่นับการหักของใบนี้ (ใบที่กำลังแก้)
 */
async function depositsOf(match = {}, exceptId = null, exceptRef = null) {
  const deps = await SalesDoc.find({ ...match, isDeposit: true, status: LIVE }).select("docType docNumber issueDate amounts projectName jobTitle customer.name").sort({ issueDate: 1 }).lean();
  if (!deps.length) return [];
  const all = await SalesDoc.find({ "deposit.docId": { $in: deps.map((d) => d._id) }, status: { $ne: "cancelled" } }).select("_id deposit docNumber docType status refDoc").lean();
  // ใบที่ออกต่อจากใบที่หักมัดจำอยู่แล้ว (BL → INV → RE) = การหักครั้งเดียวกัน — นับที่ใบต้นสายใบเดียว
  const ids = new Set(all.map((x) => String(x._id)));
  const skip = new Set([String(exceptId || ""), String(exceptRef || "")]);
  const used = all.filter((x) => !skip.has(String(x._id)) && !ids.has(String(x.refDoc?.docId || "")));
  return deps.map((d) => {
    const u = used.filter((x) => String(x.deposit.docId) === String(d._id));
    const usedAmt = round2(u.reduce((t, x) => t + (Number(x.deposit.amount) || 0), 0));
    return { ...d, used: usedAmt, remaining: round2((Number(d.amounts?.beforeVat) || 0) - usedAmt), usedBy: u.map((x) => x.docNumber || "ร่าง") };
  });
}

/**
 * เติม nextDoc / สถานะอนุมัติ ให้เอกสารเก่าที่มีใบลูกก่อนเปิดใช้ระบบเชื่อมโยง (เรียกครั้งเดียวต่อการเปิด server)
 * ⚠️ ไม่บล็อกคำขอ — รันเบื้องหลัง เฉพาะใบต้นทางที่ยังไม่มี nextDoc
 */
let backfillDone = false;
async function backfillChains() {
  if (backfillDone) return;
  backfillDone = true;
  const parentIds = await SalesDoc.distinct("refDoc.docId", { "refDoc.docId": { $ne: null }, status: LIVE, docType: { $nin: SIDE_TYPES } });
  if (!parentIds.length) return;
  const todo = await SalesDoc.find({ _id: { $in: parentIds }, $or: [{ "nextDoc.docId": null }, { "nextDoc.docId": { $exists: false } }] }).select("_id").lean();
  for (const d of todo) {
    // eslint-disable-next-line no-await-in-loop -- ทีละใบ ไม่กระแทกฐานข้อมูล
    await refreshChain(d._id);
  }
}

/**
 * 🧾 (14 ธ.ค. 2569 ผู้ใช้: "บิลที่ไม่มี +vat ไม่ให้สามารถออกใบกำกับภาษีได้")
 *    ใบกำกับภาษีต้องแสดงภาษีมูลค่าเพิ่มแยกไว้ (ประมวลรัษฎากร ม.86/4) — บิลไม่มี VAT ออกใบกำกับภาษีไม่ได้
 */
const hasVat = (d) => Boolean(d) && d.vatMode !== "none" && Number(d.vatRate) > 0;
const NO_VAT_TAX = "บิลนี้ไม่มี VAT — ออกใบกำกับภาษีไม่ได้ (ใบกำกับภาษีต้องแสดงภาษีมูลค่าเพิ่มแยกไว้) · ใช้ใบวางบิล/ใบแจ้งหนี้ และใบเสร็จรับเงินแทน";

/** 🧾 บริษัทผู้ออกไม่ได้จดทะเบียน VAT → เอกสารที่มี VAT ออกไม่ได้ (ลดหนี้/เพิ่มหนี้ของใบเดิมยังออกได้) · คืนข้อความ หรือ "" */
const NOT_VAT_REG = "บริษัทผู้ออกเอกสารนี้ไม่ได้จดทะเบียนภาษีมูลค่าเพิ่ม — เรียกเก็บ VAT และออกใบกำกับภาษีไม่ได้ · ตั้งเอกสารเป็น “ไม่มี VAT” หรือเปลี่ยนบริษัทที่ออก (ตั้งค่าที่ หัวกระดาษบริษัท)";
async function vatRegBlock(doc) {
  if (!doc || ["credit_note", "debit_note"].includes(doc.docType)) return "";
  if (!hasVat(doc) && doc.docType !== "tax_invoice") return "";
  const c = await companyOf(doc.seller?.companyId || null);
  return c && c.vatRegistered === false ? NOT_VAT_REG : "";
}

module.exports = {
  hasVat, vatRegBlock, NOT_VAT_REG,
  NO_VAT_TAX, combinedRows, openBills, billOfEntry, isSummary, refreshLinks, depositsOf, computeBillOf, TYPES, BILL_TYPES, SIDE_TYPES, nextNumber, peekNumbers, setNextSeq, sellerSnapshot, ensureCompanies, companyOf, allCompanies, invalidateCompanies, numberScope, refreshBillStatus, outstandingOf, computeSalesDoc, buddhistYear, refreshChain, liveChild, chainDone, backfillChains };

/**
 * salesDocs — เมนู "เอกสารขาย" (10 ธ.ค. 2569 ผู้ใช้: "เอกสารขายต่างๆ ให้ทำหน้าแยกออกมาเป็นเมนูเลย ให้สามารถออกใบได้
 *             เพิ่มรายการ และข้อมูล และหมายเหตุที่ครบถ้วน ให้สมบูรณ์")
 *
 *   GET    /api/sales-docs?type=&status=&q=&from=&to=&page=   รายการ + จำนวนแต่ละสถานะ + ยอดรวม
 *   GET/PUT /api/sales-docs/settings                         สีประจำชนิดเอกสาร แยกตามบริษัทผู้ออก
 *   GET    /api/sales-docs/:id                               เอกสาร 1 ใบ (+ เอกสารที่อ้างถึงใบนี้)
 *   POST   /api/sales-docs                                   สร้าง (ร่าง หรือ issue=true ออกเลขที่ทันที)
 *   POST   /api/sales-docs/external                          บันทึกเอกสารจากโปรแกรมเดิม (เลขที่ + ยอด + ไฟล์แนบ)
 *   PUT    /api/sales-docs/:id                               แก้ไข (ร่างแก้ได้ทุกอย่าง · ออกแล้ว: ใบเสนอราคา/ใบแจ้งหนี้แก้ได้ เลขที่เดิม)
 *   POST   /api/sales-docs/:id/issue                         ออกเอกสาร (ให้เลขที่)
 *   POST   /api/sales-docs/:id/status                        ส่งแล้ว / ลูกค้าอนุมัติ / ปฏิเสธ (ใบเสนอราคา)
 *   POST   /api/sales-docs/:id/convert                       สร้างเอกสารถัดไปจากใบนี้ (เป็นร่าง)
 *   POST   /api/sales-docs/:id/cancel                        ยกเลิก (เลขที่คงอยู่)
 *   POST   /api/sales-docs/:id/sign                          ลงนามอิเล็กทรอนิกส์ (ผู้กดเอง) / ถอนลายเซ็น
 *   DELETE /api/sales-docs/:id                               ลบร่าง (ยังไม่มีเลขที่เท่านั้น)
 *   GET/POST /api/sales-docs/import-scan                     อ่านรายการจากไฟล์ใบเสนอราคา (AI) — ไม่บันทึกอะไร
 *
 * ⚠️ สิทธิ์: ผู้แก้ไขข้อมูลการเงิน (editFinance) ทำได้ทุกชนิด · ฝ่ายขาย (createSalesPlan) ทำใบเสนอราคาของตัวเองได้
 * ⚠️ ยอดคำนวณที่ server เสมอ (utils/salesDocCalc.js)
 * ✅ (10 ธ.ค. 2569) เลือกบริษัทผู้ออก (sellerCompanyId) — ร่างเปลี่ยนได้ · ออกแล้วล็อก · เลขที่แยกตามบริษัท · ?companyId= กรองรายการ/เลขที่
 */
const express = require("express");
const multer = require("multer");
const streamifier = require("streamifier");
const mongoose = require("../db");
const verifyToken = require("../middleware/auth");
const { can, titleOf } = require("../config/roles");
const { sealFor, imagesFor } = require("../services/signatureSeal");
const { cloudinary } = require("../config/cloudinary");
const { fileFilter, limits } = require("../config/upload");
const SalesDoc = require("../models/SalesDoc");
const svc = require("../services/salesDocService");
const { round2 } = require("../utils/salesDocCalc");
const stock = require("../services/stockPost");

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), fileFilter, limits });
const { TYPES } = svc;

const clean = (v, max = 2000) => String(v ?? "").trim().slice(0, max);
const actorName = (u) => [u?.fname, u?.lname].filter(Boolean).join(" ") || u?.username || "";
const actor = (req) => ({ userId: String(req.userId || ""), name: actorName(req.user) });
const canManage = (req) => can(req.user, "editFinance");
const canType = (req, type) => canManage(req) || (type === "quotation" && can(req.user, "createSalesPlan"));
const canTouch = (req, doc) => canManage(req) || (doc.docType === "quotation" && can(req.user, "createSalesPlan") && doc.createdBy?.userId === String(req.userId));
const dateOr = (v, d = null) => { if (!v) return d; const x = new Date(v); return Number.isNaN(x.getTime()) ? d : x; };
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + (Number(n) || 0)); return x; };
// 🔗 (11 ธ.ค. 2569 ผู้ใช้: "ต้องบอกว่าใบไหน และให้ลิงก์กดไปได้เลย") ข้อความกันซ้ำ/ล็อก แนบใบที่เป็นต้นเหตุ → หน้าเว็บมีปุ่มเปิดใบนั้น
const docRef = (k) => (k ? { docId: k._id, docType: k.docType, docNumber: k.docNumber || "", status: k.status || "" } : undefined);
const ML = require("../services/moneyLog");
// 💰 (20 ธ.ค. 2569 ERP เฟส 7) อ้างอิงในประวัติแก้ไขรายการเงิน
const moneyRef = (d) => ({ kind: "salesDoc", refId: d._id, refLabel: [TYPES[d.docType]?.label, d.docNumber, d.customer?.name].filter(Boolean).join(" · "), url: `/sales-docs/${String(d.docType).replace(/_/g, "-")}/${d._id}` });
const pushLog = (doc, req, action, detail = "") => { doc.log = [...(doc.log || []), { at: new Date(), by: actorName(req.user), action, detail }].slice(-60); };

/** ข้อมูลที่แก้ได้จากหน้าเว็บ → ฟิลด์ของเอกสาร (ยอดคำนวณใหม่ทุกครั้ง) */
function applyBody(doc, b) {
  const c = b.customer || {};
  doc.customer = {
    customerId: mongoose.isValidObjectId(c.customerId) ? c.customerId : null,
    name: clean(c.name, 300), branch: clean(c.branch, 100), taxId: clean(c.taxId, 40), address: clean(c.address, 600),
    contact: clean(c.contact, 150), tel: clean(c.tel, 60), email: clean(c.email, 150),
  };
  doc.projectName = clean(b.projectName, 300);
  doc.jobTitle = clean(b.jobTitle, 300);
  doc.issueDate = dateOr(b.issueDate, doc.issueDate || new Date());
  doc.creditTermDays = Math.max(0, Math.min(365, Number(b.creditTermDays) || 0));
  doc.dueDate = dateOr(b.dueDate, null) || (doc.creditTermDays ? addDays(doc.issueDate, doc.creditTermDays) : null);
  doc.reference = clean(b.reference, 200);
  doc.notes = clean(b.notes, 3000);
  doc.paymentTerms = clean(b.paymentTerms, 1500);
  doc.paymentInfo = clean(b.paymentInfo, 1500);
  doc.internalNote = clean(b.internalNote, 2000);
  if (b.salesperson) doc.salesperson = { userId: clean(b.salesperson.userId, 60), name: clean(b.salesperson.name, 150) };
  if (b.adjust) doc.adjust = { originalAmount: Number(b.adjust.originalAmount) || 0, correctAmount: Number(b.adjust.correctAmount) || 0, reason: clean(b.adjust.reason, 600) };
  if (doc.docType === "invoice" && b.pairTax !== undefined && doc.status === "draft") doc.pairTax = Boolean(b.pairTax);
  if (b.delivery && doc.docType === "delivery_note") {
    doc.delivery = { ...(doc.delivery?.toObject ? doc.delivery.toObject() : doc.delivery || {}), shipTo: clean(b.delivery.shipTo, 600), hidePrices: Boolean(b.delivery.hidePrices), note: clean(b.delivery.note, 600) };
  }
  if (b.payment) doc.payment = { method: clean(b.payment.method, 80), paidAt: dateOr(b.payment.paidAt, null), bank: clean(b.payment.bank, 120), chequeNo: clean(b.payment.chequeNo, 60) };
  const items = (Array.isArray(b.items) ? b.items : []).slice(0, 200).map((it) => ({
    description: clean(it.description, 500), code: clean(it.code, 40), detail: clean(it.detail, 1500), qty: Number(it.qty) || 0, unit: clean(it.unit, 30),
    unitPrice: Number(it.unitPrice) || 0, discount: Number(it.discount) || 0, discountType: it.discountType === "percent" ? "percent" : "amount",
    itemId: mongoose.isValidObjectId(it.itemId) ? String(it.itemId) : "",
  })).filter((it) => it.description || it.unitPrice);
  // 💵 ใบรับเงินมัดจำ / หักเงินมัดจำ (14 ธ.ค. 2569) — ตรวจยอดคงเหลือของใบมัดจำที่ checkDeposit (ต้องอ่านฐานข้อมูล)
  const depositable = DEPOSIT_TYPES.includes(doc.docType) && !(doc.billOf || []).length;
  if (b.isDeposit !== undefined && doc.status === "draft") doc.isDeposit = depositable && Boolean(b.isDeposit);
  if (b.deposit !== undefined) {
    const d = b.deposit || {};
    doc.deposit = depositable && !doc.isDeposit && mongoose.isValidObjectId(d.docId) && Number(d.amount) > 0
      ? { docId: d.docId, docType: clean(d.docType, 30), docNumber: clean(d.docNumber, 60), amount: round2(Number(d.amount)) }
      : { docId: null, docType: "", docNumber: "", amount: 0 };
  }
  // 🧾 ใบวางบิลรวม / ใบเสร็จรวม — รายการ/ยอดมาจากบิลที่รวมไว้เสมอ · ร่างเอาบิลออกได้ (billOfKeep = รายการ docId ที่เก็บไว้)
  if ((doc.billOf || []).length) {
    if (Array.isArray(b.billOfKeep) && doc.status === "draft") {
      const keep = new Set(b.billOfKeep.map(String));
      const left = doc.billOf.filter((x) => keep.has(String(x.docId)));
      if (left.length) doc.billOf = left;
    }
    const bc = svc.computeBillOf(doc.billOf.map((x) => (x.toObject ? x.toObject() : x)));
    Object.assign(doc, { items: bc.items, discount: 0, discountType: "amount", vatMode: bc.vatMode, vatRate: bc.vatRate, whtRate: bc.whtRate, amounts: bc.amounts });
    return;
  }
  const calc = svc.computeSalesDoc({ items, discount: b.discount, discountType: b.discountType, vatMode: b.vatMode, vatRate: b.vatRate ?? 7, whtRate: b.whtRate, deposit: doc.deposit?.amount || 0 });
  doc.items = calc.items.map(({ discountAmount, ...it }) => it); // eslint-disable-line no-unused-vars
  doc.discount = calc.discount;
  doc.discountType = calc.discountType;
  doc.vatMode = calc.vatMode;
  doc.vatRate = calc.vatRate;
  doc.whtRate = calc.whtRate;
  doc.amounts = calc.amounts;
}

const DEPOSIT_TYPES = ["invoice", "tax_invoice", "receipt", "cash_sale"];
/** ตัวกรอง "ลูกค้ารายเดียวกัน" — customerId (ผูกทะเบียน) หรือชื่อตรงทั้งชื่อ */
function customerMatch(name, customerId) {
  const or = [];
  if (mongoose.isValidObjectId(customerId)) or.push({ "customer.customerId": new mongoose.Types.ObjectId(String(customerId)) });
  const n = clean(name, 300);
  if (n) or.push({ "customer.name": new RegExp(`^\\s*${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "i") });
  return or.length ? { $or: or } : null;
}
/** ตรวจการหักเงินมัดจำ — ใบมัดจำของลูกค้ารายเดียวกัน · หักไม่เกินยอดคงเหลือ (ไม่นับการหักของใบนี้เอง/สายเดียวกัน) */
async function checkDeposit(doc) {
  const dep = doc.deposit;
  if (!dep?.docId || !(dep.amount > 0)) return "";
  if (String(dep.docId) === String(doc._id)) return "หักเงินมัดจำจากใบตัวเองไม่ได้";
  const m = customerMatch(doc.customer?.name, doc.customer?.customerId);
  const list = m ? await svc.depositsOf(m, doc._id, doc.refDoc?.docId) : [];
  const d = list.find((x) => String(x._id) === String(dep.docId));
  if (!d) return "ไม่พบใบรับเงินมัดจำนี้ของลูกค้ารายนี้ (หรือถูกยกเลิกแล้ว)";
  if (dep.amount > d.remaining + 0.005) return `เงินมัดจำ ${d.docNumber} เหลือให้หักได้ ${d.remaining.toLocaleString("th-TH", { minimumFractionDigits: 2 })} บาท`;
  doc.deposit.docType = d.docType;
  doc.deposit.docNumber = d.docNumber || "";
  return "";
}

/** บริษัทผู้ออก (หัวกระดาษ) — ตั้งได้ตอนเป็นร่าง/สร้างใหม่ · ไม่ระบุและยังไม่มี = บริษัทหลัก */
async function applySeller(doc, companyId) {
  if (doc.status !== "draft" && !doc.isNew) return;
  const want = mongoose.isValidObjectId(companyId) ? String(companyId) : "";
  if (!want && doc.seller?.companyId) return;
  if (want && String(doc.seller?.companyId || "") === want && doc.seller?.nameTh) return;
  doc.seller = await svc.sellerSnapshot(want || null);
}
/** ตัวกรองบริษัท — บริษัทหลักแรก (ตัวนับเดิม) รวมเอกสารเก่าที่ยังไม่มี companyId ด้วย */
async function companyFilter(companyId) {
  if (!mongoose.isValidObjectId(companyId)) return null;
  const c = await svc.companyOf(companyId);
  if (!c) return null;
  return c.legacyNumbering ? { "seller.companyId": { $in: [c._id, null] } } : { "seller.companyId": c._id };
}

const validateForIssue = (doc) => {
  if (!doc.customer?.name) return "กรอกชื่อลูกค้าก่อนออกเอกสาร";
  if (!doc.items?.length) return "เพิ่มรายการอย่างน้อย 1 รายการ";
  if (["tax_invoice", "cash_sale", "credit_note", "debit_note"].includes(doc.docType) && !doc.customer?.address) return "ใบกำกับภาษีต้องมีที่อยู่ลูกค้า";
  if (["credit_note", "debit_note"].includes(doc.docType) && !doc.adjust?.reason) return "ระบุเหตุผลการลดหนี้/เพิ่มหนี้";
  if (doc.docType === "invoice" && doc.pairTax && !doc.customer?.address) return "ออกคู่ใบกำกับภาษี — ต้องมีที่อยู่ลูกค้า";
  if (doc.docType === "tax_invoice" && !svc.hasVat(doc)) return svc.NO_VAT_TAX;
  if (doc.docType === "invoice" && doc.pairTax && !svc.hasVat(doc)) return `ออกคู่ใบกำกับภาษีไม่ได้ — ${svc.NO_VAT_TAX}`;
  return "";
};

/**
 * 🧾 ออกใบวางบิล + ใบกำกับภาษีพร้อมกัน (11 ธ.ค. 2569 ผู้ใช้: "อยากให้กดออกพร้อมกันได้ทั้งสอง วางบิล กำกับภาษี
 *    แต่เอกสาร และการดำเนินการต้องรันให้ถูกต้อง ไม่ผิดเพี้ยน")
 *    เรียกหลังใบวางบิล (pairTax) ออกเลขที่และบันทึกแล้ว → ใบกำกับภาษีอ้างอิงใบวางบิล · วันที่/ครบกำหนด/รายการ/ยอด/งวด ชุดเดียวกัน
 *    · เลขที่วิ่งตามตัวนับของแต่ละชนิด (BL → INV) · มีใบกำกับของใบนี้อยู่แล้ว = ไม่ออกซ้ำ (ร่างค้าง = ออกใบนั้น)
 *    · คืน null ถ้าไม่ต้องออก · ใบวางบิลกลายเป็น "ดำเนินการแล้ว" ผ่าน refreshChain ตามปกติ
 */
async function issuePairTax(bl, req) {
  if (bl.docType !== "invoice" || !bl.pairTax || bl.status === "draft" || bl.status === "cancelled" || !svc.hasVat(bl)) return null;
  const live = await SalesDoc.findOne({ "refDoc.docId": bl._id, docType: "tax_invoice", status: { $nin: ["draft", "cancelled"] } }).select("_id").lean();
  if (live) return null;
  let tax = await SalesDoc.findOne({ "refDoc.docId": bl._id, docType: "tax_invoice", status: "draft" });
  if (!tax) {
    tax = new SalesDoc({
      docType: "tax_invoice", status: "draft", source: "system", createdBy: actor(req), salesperson: bl.salesperson?.name ? bl.salesperson : actor(req),
      customer: bl.customer, projectName: bl.projectName, jobTitle: bl.jobTitle || "", reference: bl.reference, eventId: bl.eventId || null, jobNo: bl.jobNo || "",
      refDoc: { docId: bl._id, docType: bl.docType, docNumber: bl.docNumber },
      notes: bl.notes, paymentInfo: bl.paymentInfo, creditTermDays: bl.creditTermDays, issueDate: bl.issueDate || new Date(),
      ...(bl.installment?.no > 0 ? { installment: bl.installment } : {}),
    });
    const src = bl.toObject ? bl.toObject() : bl;
    applyBody(tax, { ...tax.toObject(), items: src.items, discount: src.discount, discountType: src.discountType, vatMode: src.vatMode, vatRate: src.vatRate, whtRate: src.whtRate, creditTermDays: src.creditTermDays });
    tax.dueDate = bl.dueDate || null;
    await applySeller(tax, bl.seller?.companyId || null);
    pushLog(tax, req, "created", `ออกคู่กับ ${bl.docNumber}`);
  }
  if (validateForIssue(tax)) return null; // ไม่ควรเกิด (ตรวจที่ใบวางบิลแล้ว) — เหลือเป็นร่างให้แก้เอง
  try {
    await issueDoc(tax, req);
  } catch (err) {
    // 📦 สต๊อกเพิ่งถูกตัดไปโดยใบอื่นระหว่างทาง (ตรวจแล้วตอนออกใบวางบิล) — ใบวางบิลออกไปแล้ว เก็บใบกำกับเป็นร่างให้ออกเองทีหลัง
    if (!err.status) throw err;
    tax.status = "draft"; tax.docNumber = "";
    await tax.save();
    return { docId: tax._id, docNumber: "", error: err.message };
  }
  await tax.save();
  await svc.refreshChain(bl._id);
  return { docId: tax._id, docNumber: tax.docNumber };
}

/** นับการใช้งานสินค้า/บริการในทะเบียน (ให้รายการที่ใช้บ่อยขึ้นก่อนตอนค้นหา) — เงียบถ้าล้มเหลว */
const bumpItemUsage = (doc) => {
  const ids = [...new Set((doc.items || []).map((it) => it.itemId).filter(Boolean))];
  if (!ids.length) return;
  require("../models/SalesItem").updateMany({ _id: { $in: ids } }, { $inc: { usageCount: 1 }, $set: { lastUsedAt: new Date() } }).catch(() => {});
};

/** 🧾 ใบเสร็จรวม — ตอนออก ยอดที่ตัดแต่ละบิลต้องไม่เกินยอดค้างปัจจุบัน (กันรับเงินซ้ำ ถ้ามีใบเสร็จอื่นออกไปก่อน) */
async function checkCombined(doc) {
  if (doc.docType !== "receipt" || !(doc.billOf || []).length) return "";
  const bills = await SalesDoc.find({ _id: { $in: doc.billOf.map((b) => b.docId) } }).lean();
  for (const x of doc.billOf) {
    const b = bills.find((y) => String(y._id) === String(x.docId));
    if (!b || ["draft", "cancelled"].includes(b.status)) return `บิล ${x.docNumber} ถูกยกเลิกแล้ว — เอาออกจากใบนี้ก่อน`;
    // eslint-disable-next-line no-await-in-loop -- ทีละบิล
    const o = await svc.outstandingOf(b);
    if (x.net > o + 0.005) return `บิล ${x.docNumber} เหลือค้าง ${o.toLocaleString("th-TH", { minimumFractionDigits: 2 })} บาท — น้อยกว่ายอดในใบนี้ (มีการรับชำระไปแล้ว) · เอาออกแล้วรวมใหม่`;
  }
  return "";
}

async function issueDoc(doc, req) {
  const combErr = await checkCombined(doc);
  if (combErr) throw Object.assign(new Error(combErr), { status: 409 });
  const regErr = await svc.vatRegBlock(doc); // บริษัทไม่ได้จด VAT → เอกสารมี VAT ออกไม่ได้
  if (regErr) throw Object.assign(new Error(regErr), { status: 409 });
  // 📦 ใบวางบิลที่ออกคู่ใบกำกับภาษี — ตรวจสต๊อกของใบกำกับก่อน (ไม่งั้นใบวางบิลออกไปแล้วใบกำกับติดสต๊อก)
  if (doc.docType === "invoice" && doc.pairTax && svc.hasVat(doc)) {
    const shortErr = await stock.checkSaleStock(doc, "tax_invoice");
    if (shortErr) throw Object.assign(new Error(shortErr), { status: 409 });
  }
  // 📦 (15 ธ.ค. 2569) ใบกำกับภาษี / ขายเงินสด → ตัดสต๊อกของที่ผูกคลังไว้ก่อนออกเลขที่ (ไม่พอ = 409 ไม่เสียเลขที่)
  const taken = await stock.takeForSale(doc);
  try {
    // แช่แข็งหัวกระดาษล่าสุดของบริษัทที่เลือก แล้วออกเลขที่จากตัวนับของบริษัทนั้น
    doc.seller = await svc.sellerSnapshot(doc.seller?.companyId || null);
    doc.docNumber = await svc.nextNumber(doc.docType, doc.issueDate, doc.seller?.companyId || null);
  } catch (err) {
    await stock.undoTaken(taken);
    throw err;
  }
  bumpItemUsage(doc);
  await stock.recordSaleMoves(doc, taken, actor(req));
  // 💰 ใบเสร็จที่ยังไม่กรอก "วันที่รับเงิน" = ยังไม่ได้รับเงินจริง → "รอเก็บเงิน" (กดบันทึกเก็บเงินทีหลัง)
  doc.status = doc.docType === "receipt" && !doc.payment?.paidAt ? "collecting" : "issued";
  doc.issuedAt = new Date();
  doc.issuedBy = actor(req);
  pushLog(doc, req, "issued", doc.docNumber);
  // ✅ (10 ธ.ค. 2569 ผู้ใช้: "เพิ่มระบบลายเซ็นอิเล็กทรอนิกส์") ติ๊ก "ลงนาม" ตอนออก = ผนึกลายเซ็นของผู้กดเอง
  if (req.body?.sign) await signDoc(doc, req);
}

/** ผนึกลายเซ็นของ "ผู้กดเอง" (ช่องผู้ออกเอกสาร) — ยังไม่ตั้งลายเซ็น = คืน false · 🔒 ห้ามใช้ id จาก client */
async function signDoc(doc, req) {
  const seal = await sealFor(req.userId, { name: actorName(req.user), position: titleOf(req.user) || "" });
  if (!seal) return false;
  doc.signature = seal;
  pushLog(doc, req, "signed", seal.name);
  return true;
}
/** แนบรูปลายเซ็นที่ผนึกไว้ (เฉพาะผู้ที่มีสิทธิ์เห็นเอกสารนี้อยู่แล้ว) */
async function withSignature(doc) {
  if (!doc?.signature?.hash) return doc;
  const img = (await imagesFor([doc.signature])).get(doc.signature.hash);
  return img ? { ...doc, signature: { ...doc.signature, image: img.image, width: img.width, height: img.height } } : doc;
}

/** เอกสารที่ส่งกลับหลังแก้ (แนบรูปลายเซ็นให้หน้าเว็บอัปเดตได้ทันที ไม่ต้องโหลดใหม่) */
const out = (doc) => withSignature(doc?.toObject ? doc.toObject() : doc);

// ── รายการ ───────────────────────────────────────────────────────────────
// ⚡ (10 ธ.ค. 2569 ผู้ใช้: "ปรับปรุงประสิทธิภาพ … ให้รองรับเอกสารเยอะๆ") ส่งเฉพาะฟิลด์ที่ตารางใช้ (ไม่ส่งรายการสินค้า/ประวัติ/หมายเหตุ)
//    ใบเต็มโหลดตอนเปิด/ทำ PDF/ทำสำเนา (GET /:id) — payload รายการเล็กลงหลายเท่า
const LIST_FIELDS = "docType docNumber status source issueDate dueDate createdAt customer.name customer.customerId projectName jobTitle reference "
  + "refDoc amounts.net amounts.beforeVat sentAt decidedAt eventId jobNo externalNo files.fileUrl files.fileName seller.companyId seller.shortName seller.nameTh "
  + "createdBy signature.hash signature.name nextDoc amounts.total installment split pairTax delivery.deliveredAt delivery.receivedBy "
  + "billOf.docNumber isDeposit deposit.docNumber deposit.amount amounts.wht whtCert.received payment.paidAt vatMode vatRate";
/**
 * 🔗 (11 ธ.ค. 2569 ผู้ใช้: "ทำไมกดออกใบกำกับภาษีแล้วยังขึ้นรอดำเนินการ")
 *    ใบวางบิลที่ออกใบกำกับภาษีต่อแล้ว = "ดำเนินการแล้ว" (สถานะสมมุติ "done" — ไม่เก็บลงฐานข้อมูล)
 *    สถานะจริงยังเป็น issued/sent เพื่อให้ refreshBillStatus เปลี่ยนเป็นชำระบางส่วน/ชำระแล้วได้ตามใบเสร็จของใบกำกับ
 */
const BL_DONE = { docType: "invoice", status: { $in: ["issued", "sent"] }, "nextDoc.docType": "tax_invoice" };
// 🔁 (11 ธ.ค. 2569 ผู้ใช้) ใบเสนอราคาที่ออกใบวางบิล/ใบอื่นต่อแล้ว = "ดำเนินการแล้ว" (แยกจาก "อนุมัติ" ที่ยังไม่ออกใบต่อ)
// 💳 แบ่งจ่ายยังไม่ครบยอด = "แบ่งจ่าย" (สถานะสมมุติ "splitting") — ครบยอดแล้วจึงเป็น "ดำเนินการแล้ว"
const SPLITTING_EXPR = { $and: [{ $gt: [{ $ifNull: ["$split.count", 0] }, 0] }, { $lt: [{ $add: [{ $ifNull: ["$split.billed", 0] }, 0.05] }, { $ifNull: ["$amounts.total", 0] }] }] };
const QT_DONE = { docType: "quotation", status: "approved", "nextDoc.docId": { $ne: null }, $expr: { $not: [SPLITTING_EXPR] } };
const QT_SPLITTING = { docType: "quotation", status: "approved", $expr: SPLITTING_EXPR };
/**
 * 🔁 (11 ธ.ค. 2569 ผู้ใช้กำหนดสถานะแต่ละชนิด) แถบกรองที่รวมสถานะจริงหลายค่า (ให้ตรงกับป้ายบนหน้าเว็บ — TYPE_STATUS ใน salesDocMeta.js)
 *    ใบวางบิล/ใบกำกับ: collecting + paid = "เปิดใบเสร็จแล้ว" (แถบ paid) · ใบกำกับ: issued + sent = "รอเก็บเงิน" (แถบ issued)
 */
const BL_DONE_KEY = { $switch: { branches: [
  { case: { $and: [{ $eq: ["$docType", "invoice"] }, { $in: ["$status", ["issued", "sent"]] }, { $eq: ["$nextDoc.docType", "tax_invoice"] }] }, then: "done" },
  { case: { $and: [{ $eq: ["$docType", "quotation"] }, { $eq: ["$status", "approved"] }, SPLITTING_EXPR] }, then: "splitting" },
  { case: { $and: [{ $eq: ["$docType", "quotation"] }, { $eq: ["$status", "approved"] }, { $gt: ["$nextDoc.docId", null] }] }, then: "done" },
  { case: { $and: [{ $eq: ["$docType", "quotation"] }, { $eq: ["$status", "sent"] }] }, then: "issued" },
  { case: { $and: [{ $in: ["$docType", ["invoice", "tax_invoice"]] }, { $eq: ["$status", "collecting"] }] }, then: "paid" },
  { case: { $and: [{ $eq: ["$docType", "tax_invoice"] }, { $eq: ["$status", "sent"] }] }, then: "issued" },
], default: "$status" } };
const statusFilter = (type, st) => {
  if (["invoice", "tax_invoice"].includes(type) && st === "paid") return { status: { $in: ["paid", "collecting"] } };
  if (["tax_invoice", "quotation"].includes(type) && st === "issued") return { status: { $in: ["issued", "sent"] } }; // รอเก็บเงิน / รออนุมัติ
  if (type === "quotation" && st === "approved") return { status: "approved", "nextDoc.docId": null }; // null = ไม่มีหรือว่าง (ไม่ใช้ $or — ชนกับ $or ของช่องค้นหา)
  return { status: st };
};

router.get("/", verifyToken, async (req, res) => {
  try {
    svc.backfillChains().catch((e) => console.error("⚠️ เติมสายเอกสารขายไม่สำเร็จ:", e.message)); // ครั้งแรกหลังเปิด server เท่านั้น

    const type = String(req.query.type || "");
    if (type && !TYPES[type]) return res.status(400).json({ message: "ชนิดเอกสารไม่ถูกต้อง" });
    if (!canManage(req) && !(type === "quotation" && can(req.user, "createSalesPlan"))) return res.status(403).json({ message: "ไม่มีสิทธิ์ดูเอกสารขาย" });
    const base = {};
    if (type) base.docType = type;
    if (!canManage(req)) base["createdBy.userId"] = String(req.userId);
    if (req.query.from || req.query.to) {
      base.issueDate = {};
      if (req.query.from) base.issueDate.$gte = new Date(req.query.from);
      if (req.query.to) { const e = new Date(req.query.to); e.setHours(23, 59, 59, 999); base.issueDate.$lte = e; }
    }
    const q = clean(req.query.q, 100);
    if (q) {
      const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      base.$or = [{ docNumber: rx }, { "customer.name": rx }, { projectName: rx }, { jobTitle: rx }, { reference: rx }, { "refDoc.docNumber": rx }, { jobNo: rx }, { externalNo: rx }];
    }
    // 👤 (14 ธ.ค. 2569) เอกสารของลูกค้ารายเดียว — หน้าลูกค้า (ทะเบียนลูกค้า · ภาพรวมลูกค้า)
    //    customerId (ผูกทะเบียน) หรือชื่อลูกค้าตรงทั้งชื่อ (ใบเก่า/ใบที่พิมพ์ชื่อเอง ยังไม่ผูกทะเบียน)
    const cm = customerMatch(req.query.customer, req.query.customerId);
    if (cm) base.$and = [...(base.$and || []), cm];
    const cf = await companyFilter(req.query.companyId);
    if (cf) Object.assign(base, cf);
    const filter = { ...base };
    const st = String(req.query.status || "");
    if (st === "done") Object.assign(filter, type === "quotation" ? QT_DONE : BL_DONE);
    else if (st === "splitting") Object.assign(filter, QT_SPLITTING);
    else if (st) {
      Object.assign(filter, statusFilter(type, st));
      // ใบวางบิลที่ออกใบกำกับแล้ว ไม่นับเป็น "รอดำเนินการ/ส่งแล้ว" อีก — อยู่แถบ "ดำเนินการแล้ว"
      if (["issued", "sent"].includes(st)) filter.$nor = [{ docType: "invoice", "nextDoc.docType": "tax_invoice" }];
    }
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    const [items, total, agg] = await Promise.all([
      SalesDoc.find(filter).select(LIST_FIELDS).sort({ issueDate: -1, createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      SalesDoc.countDocuments(filter),
      SalesDoc.aggregate([{ $match: base }, { $group: { _id: BL_DONE_KEY, count: { $sum: 1 }, net: { $sum: "$amounts.net" } } }]),
    ]);
    const statusCounts = Object.fromEntries(agg.map((r) => [r._id, r.count]));
    const sumNet = agg.filter((r) => r._id !== "cancelled" && r._id !== "draft").reduce((s, r) => s + (r.net || 0), 0);
    res.json({ items, total, page, limit, statusCounts, totalAll: agg.reduce((s, r) => s + r.count, 0), sumNet });
  } catch (err) {
    console.error("❌ รายการเอกสารขายไม่สำเร็จ:", err);
    res.status(500).json({ message: "โหลดเอกสารขายไม่สำเร็จ" });
  }
});

// ── ค่าตั้ง: สีประจำชนิดเอกสาร แยกตามบริษัทผู้ออก (ต้องมาก่อน /:id) ──────────────────
// ✅ (10 ธ.ค. 2569 ผู้ใช้: "ให้สามารถตั้งค่าสีของแต่ละเอกสารได้เองด้วย" · "ให้บันทึกสีแยกของบริษัทไปเลย ให้แยกต่อการสลับ")
//    เก็บใน SellerCompany.docColors เป็นชื่อสีในธีม (ตัวอักษรล้วน) — ว่าง = สีเริ่มต้น · สลับบริษัท = สีชุดของบริษัทนั้น
const SellerCompany = require("../models/SellerCompany");
const PDF_TEMPLATES = ["classic", "modern", "formal"];
router.get("/settings", verifyToken, async (req, res) => {
  try {
    await svc.ensureCompanies();
    const list = await svc.allCompanies();
    const byCompany = Object.fromEntries(list.map((c) => [String(c._id), c.docColors || {}]));
    const templates = Object.fromEntries(list.map((c) => [String(c._id), c.pdfTemplate || "classic"]));
    res.json({ byCompany, templates, defaultId: String(list.find((c) => c.isDefault && c.active)?._id || ""), legacyId: String(list.find((c) => c.legacyNumbering)?._id || "") });
  } catch (err) {
    console.error("❌ โหลดค่าตั้งเอกสารขายไม่สำเร็จ:", err);
    res.status(500).json({ message: "โหลดค่าตั้งไม่สำเร็จ" });
  }
});
router.put("/settings", verifyToken, async (req, res) => {
  try {
    if (!canManage(req)) return res.status(403).json({ message: "ไม่มีสิทธิ์" });
    const company = await svc.companyOf(req.body?.companyId || null);
    if (!company) return res.status(404).json({ message: "ไม่พบบริษัท" });
    // ส่งมาเฉพาะส่วนที่จะแก้ — colors (ชุดสี) และ/หรือ pdfTemplate (รูปแบบ PDF) · ส่วนที่ไม่ส่งคงเดิม
    const set = {};
    if (req.body?.colors && typeof req.body.colors === "object") {
      const colors = {};
      Object.entries(req.body.colors).forEach(([t, v]) => {
        if (TYPES[t] && /^[a-zA-Z]{2,20}$/.test(String(v || ""))) colors[t] = String(v);
      });
      set.docColors = colors;
    }
    if (req.body?.pdfTemplate !== undefined) {
      if (!PDF_TEMPLATES.includes(req.body.pdfTemplate)) return res.status(400).json({ message: "รูปแบบ PDF ไม่ถูกต้อง" });
      set.pdfTemplate = req.body.pdfTemplate;
    }
    if (!Object.keys(set).length) return res.status(400).json({ message: "ไม่มีค่าที่จะบันทึก" });
    await SellerCompany.updateOne({ _id: company._id }, { $set: set });
    svc.invalidateCompanies();
    const fresh = await SellerCompany.findById(company._id).lean();
    res.json({ companyId: String(company._id), colors: fresh?.docColors || {}, pdfTemplate: fresh?.pdfTemplate || "classic" });
  } catch (err) {
    console.error("❌ บันทึกค่าตั้งเอกสารขายไม่สำเร็จ:", err);
    res.status(500).json({ message: "บันทึกค่าตั้งไม่สำเร็จ" });
  }
});

// ── เลขที่เอกสาร (ต้องมาก่อน /:id) ────────────────────────────────────────────
router.get("/numbering", verifyToken, async (req, res) => {
  try {
    if (!canManage(req)) return res.status(403).json({ message: "ไม่มีสิทธิ์" });
    res.json({ items: await svc.peekNumbers(new Date(), req.query.companyId || null) });
  } catch (err) {
    console.error("❌ ดูเลขที่เอกสารไม่สำเร็จ:", err);
    res.status(500).json({ message: "โหลดเลขที่เอกสารไม่สำเร็จ" });
  }
});
router.put("/numbering", verifyToken, async (req, res) => {
  try {
    if (!canManage(req)) return res.status(403).json({ message: "ไม่มีสิทธิ์" });
    const type = String(req.body.docType || "");
    if (!TYPES[type]) return res.status(400).json({ message: "ชนิดเอกสารไม่ถูกต้อง" });
    const companyId = req.body.companyId || null;
    const nextNumber = await svc.setNextSeq(type, req.body.next, new Date(), companyId);
    res.json({ nextNumber, items: await svc.peekNumbers(new Date(), companyId) });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ message: err.message });
    console.error("❌ ตั้งเลขที่เอกสารไม่สำเร็จ:", err);
    res.status(500).json({ message: "ตั้งเลขที่เอกสารไม่สำเร็จ" });
  }
});

// ── รายงานเอกสารขาย (ต้องมาก่อน /:id) ─────────────────────────────────────────
// ✅ (10 ธ.ค. 2569 ผู้ใช้: "เพิ่มหน้ารายงานเอกสานขาย … ให้ระบบครบถ้วน ดูง่าย ใช้งานง่าย") — สูตรนับยอดอยู่ใน services/salesDocReports.js
const reports = require("../services/salesDocReports");

/**
 * 🔔 (14 ธ.ค. 2569 งานค้างเมนูเอกสารขาย: "แจ้งบิลใกล้ครบกำหนดในกล่องงานของฉัน") — ตัวเลขสำหรับศูนย์งาน (/tasks)
 *    overdue  บิลเลยกำหนดชำระ · dueSoon ครบกำหนดภายใน 3 วัน (สูตรเดียวกับรายงานลูกหนี้คงค้าง)
 *    collecting ใบเสร็จรอเก็บเงิน · certMissing ถูกหัก ณ ที่จ่ายแล้วยังไม่ได้หนังสือ 50 ทวิ (ย้อนหลัง 1 ปี ตามวันที่รับเงิน)
 *    ผู้ไม่มีสิทธิ์ได้ศูนย์ (ไม่ 403 — ป้ายดึงทุก 30 วินาที) · แคช 20 วินาที (ทุกแอดมินเปิดศูนย์งานพร้อมกันได้)
 */
let remindCache = null;
router.get("/reminders", verifyToken, async (req, res) => {
  const zero = { overdue: { count: 0, amount: 0 }, dueSoon: { count: 0, amount: 0 }, collecting: { count: 0 }, certMissing: { count: 0, amount: 0 }, whtToIssue: { count: 0, amount: 0 } };
  try {
    if (!canManage(req)) return res.json(zero);
    if (remindCache && Date.now() - remindCache.at < 20000) return res.json(remindCache.data);
    const to = new Date(); to.setHours(23, 59, 59, 999);
    const from = new Date(to.getTime() - 365 * 86400000); from.setHours(0, 0, 0, 0);
    // 🧾 ใบเบิกค่าจ้างที่หัก ณ ที่จ่ายแล้วแต่ยังไม่ได้ออก 50 ทวิ ให้ผู้รับเหมา (ฝั่งจ่าย)
    const Expense = require("../models/Expense");
    const WhtCertificate = require("../models/WhtCertificate");
    const [ar, collecting, cert, whtExp, whtDone] = await Promise.all([
      reports.runReport("ar", {}),
      SalesDoc.countDocuments({ docType: "receipt", status: "collecting" }),
      SalesDoc.aggregate([
        { $match: {
          docType: { $in: ["receipt", "cash_sale"] }, status: { $nin: ["draft", "cancelled", "collecting"] }, "amounts.wht": { $gt: 0 }, "whtCert.received": { $ne: true },
          $or: [{ "payment.paidAt": { $gte: from, $lte: to } }, { "payment.paidAt": null, issueDate: { $gte: from, $lte: to } }],
        } },
        { $group: { _id: null, n: { $sum: 1 }, amt: { $sum: "$amounts.wht" } } },
      ]),
      Expense.find({ kind: "claim", claimType: "contractor", status: { $in: ["approved", "settled"] }, "deductions.wht": { $gt: 0 }, docDate: { $gte: from } }).select("_id deductions.wht").lean(),
      WhtCertificate.distinct("source.expenseId", { status: "issued", "source.expenseId": { $ne: "" } }),
    ]);
    const done = new Set(whtDone.map(String));
    const todoWht = whtExp.filter((e) => !done.has(String(e._id)));
    const sum = (rows) => ({ count: rows.length, amount: Math.round(rows.reduce((t, r) => t + r.outstanding, 0) * 100) / 100 });
    const data = {
      overdue: sum(ar.rows.filter((r) => r.overdueDays > 0)),
      dueSoon: sum(ar.rows.filter((r) => r.overdueDays <= 0 && r.overdueDays >= -3)),
      collecting: { count: collecting },
      whtToIssue: { count: todoWht.length, amount: Math.round(todoWht.reduce((t, e) => t + (e.deductions?.wht || 0), 0) * 100) / 100 },
      certMissing: { count: cert[0]?.n || 0, amount: Math.round((cert[0]?.amt || 0) * 100) / 100, from: from.toISOString().slice(0, 10), to: to.toISOString().slice(0, 10) },
    };
    remindCache = { at: Date.now(), data };
    res.json(data);
  } catch (err) {
    console.error("❌ สรุปแจ้งเตือนเอกสารขายไม่สำเร็จ:", err);
    res.status(500).json({ message: "โหลดไม่สำเร็จ" });
  }
});

router.get("/reports/:kind", verifyToken, async (req, res) => {
  try {
    if (!canManage(req)) return res.status(403).json({ message: "ไม่มีสิทธิ์ดูรายงานเอกสารขาย" });
    const kind = String(req.params.kind || "");
    if (!reports.KINDS.includes(kind)) return res.status(400).json({ message: "ไม่พบรายงานนี้" });
    const now = new Date();
    const from = dateOr(req.query.from, new Date(now.getFullYear(), now.getMonth(), 1));
    const to = dateOr(req.query.to, now);
    from.setHours(0, 0, 0, 0);
    to.setHours(23, 59, 59, 999);
    if (to < from) return res.status(400).json({ message: "ช่วงวันที่ไม่ถูกต้อง" });
    if (to - from > 3700 * 86400000) return res.status(400).json({ message: "เลือกช่วงได้ไม่เกิน 10 ปี" });
    const companyMatch = await companyFilter(req.query.companyId);
    const data = await reports.runReport(kind, { from, to, companyMatch });
    res.json({ kind, from, to, ...data });
  } catch (err) {
    console.error("❌ รายงานเอกสารขายไม่สำเร็จ:", err);
    res.status(500).json({ message: "โหลดรายงานไม่สำเร็จ" });
  }
});

/**
 * 🔗 (11 ธ.ค. 2569 ผู้ใช้: "ให้สามารถเชื่อมโยงกับเอกสารขายจริง … ให้มันสอดคล้อง และสามารถดำเนินการได้ง่าย")
 *    ผูกเอกสารกับงาน — เลือกงานจากหน้าเอกสาร / สร้างใบเสนอราคาจากงาน · ผลสะท้อนเข้างานโดย services/jobLinkSync
 *    GET  /jobs?q=&customer=   ค้นหางาน (เลขที่งาน / ลูกค้า / โครงการ / ชื่องาน) — งานหลายวันแสดงครั้งเดียว
 *    GET  /jobs?from=&to=      📅 (14 ธ.ค. 2569 ผู้ใช้: "ผูกกับงานให้ทำเป็นรูปแบบเลือกในปฏิทิน") งานในช่วงวันที่ (ปฏิทินเดือน)
 *                              ทุกวันของงานหลายวันแสดงในวันนั้น (day) แต่ _id = วันแรกของงาน (ผูกที่วันแรกเหมือนเดิม)
 *    POST /:id/link-job        { eventId | null } ผูก/ย้าย/ยกเลิกการผูกงาน
 */
const JOB_FIELDS = "_id jobNo title system site company start jobGroupId quoteOnly quotationStatus customerId";
const jobOut = (e) => (e ? { _id: e._id, jobNo: e.jobNo || "", title: e.title || "", system: e.system || "", site: e.site || "", company: e.company || "", start: e.start || null, quoteOnly: Boolean(e.quoteOnly), quotationStatus: e.quotationStatus || "" } : null);
const CalendarEvent = () => require("../models/Events");
const escRe = (v) => String(v).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/**
 * ใบที่ "ออกจากกล่องวางบิล/รับเงินของงาน" (routes/financeDocs) — ผูกกับบิลของงานนั้น แก้/ยกเลิก/ย้ายที่กล่องบิลเท่านั้น
 * ⚠️ ใบที่ผูกงานจากเมนูเอกสารขาย (ผูกงาน/แปลงจากใบเสนอราคาที่ผูกงาน) ไม่ใช่ — จัดการในเมนูเอกสารขายได้ตามปกติ
 *    (รายการรับเงินที่ระบบสะท้อนจากใบเสร็จ synced=true ไม่นับ)
 */
const boxOwner = (doc) => (doc?.eventId ? CalendarEvent().findOne({ _id: doc.eventId, $or: [
  { "billing.invoiceDocId": doc._id },
  { "billing.payments": { $elemMatch: { receiptDocId: doc._id, synced: { $ne: true } } } },
] }).select("_id").lean() : null);

router.get("/jobs", verifyToken, async (req, res) => {
  try {
    if (!canManage(req) && !can(req.user, "createSalesPlan")) return res.status(403).json({ message: "ไม่มีสิทธิ์" });
    const q = clean(req.query.q, 80) || clean(req.query.customer, 80);
    const filter = { isHoliday: { $ne: true }, cancelledAt: null, $nor: [{ quoteOnly: true, quotationStatus: "cancelled" }] };
    const dOf = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? new Date(`${v}T00:00:00+07:00`) : null);
    const from = dOf(req.query.from);
    const toD = dOf(req.query.to);
    const ranged = Boolean(from && toD && toD >= from && toD - from <= 62 * 86400000);
    if (ranged) filter.start = { $gte: from, $lt: new Date(toD.getTime() + 86400000) };
    if (q) {
      const re = new RegExp(escRe(q), "i");
      filter.$or = [{ jobNo: re }, { site: re }, { company: re }, { title: re }];
    }
    const rows = await CalendarEvent().find(filter).select(JOB_FIELDS).sort({ start: ranged ? 1 : -1 }).limit(ranged ? 800 : 120).lean();
    // งานหลายวัน = งานเดียว → ใช้วันแรกของงานเป็นตัวแทน (บิล/เอกสารผูกที่วันแรก)
    const groups = [...new Set(rows.map((r) => r.jobGroupId).filter(Boolean))];
    const firsts = groups.length ? await CalendarEvent().aggregate([
      { $match: { jobGroupId: { $in: groups } } }, { $sort: { start: 1 } },
      { $group: { _id: "$jobGroupId", id: { $first: "$_id" } } },
    ]) : [];
    const firstOf = new Map(firsts.map((g) => [String(g._id), String(g.id)]));
    if (ranged) {
      // ปฏิทิน: แสดงทุกวันที่งานลง · ผูกที่วันแรกของงาน
      return res.json({ jobs: rows.map((r) => ({ ...jobOut({ ...r, _id: r.jobGroupId ? firstOf.get(String(r.jobGroupId)) || r._id : r._id }), day: r.start || null })) });
    }
    const seen = new Set();
    const jobs = [];
    for (const r of rows) {
      const key = r.jobGroupId ? `g:${r.jobGroupId}` : String(r._id);
      if (seen.has(key)) continue;
      seen.add(key);
      jobs.push({ ...r, _id: r.jobGroupId ? firstOf.get(String(r.jobGroupId)) || r._id : r._id });
      if (jobs.length >= 25) break;
    }
    res.json({ jobs: jobs.map(jobOut) });
  } catch (err) {
    console.error("❌ ค้นหางานไม่สำเร็จ:", err);
    res.status(500).json({ message: "ค้นหางานไม่สำเร็จ" });
  }
});

router.post("/:id/link-job", verifyToken, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: "ไม่พบเอกสาร" });
    const doc = await SalesDoc.findById(req.params.id);
    if (!doc) return res.status(404).json({ message: "ไม่พบเอกสาร" });
    if (!canTouch(req, doc)) return res.status(403).json({ message: "ไม่มีสิทธิ์" });
    if (doc.status === "cancelled") return res.status(409).json({ message: "ใบนี้ถูกยกเลิกแล้ว" });
    const raw = req.body?.eventId;
    let ev = null;
    if (raw) {
      if (!mongoose.isValidObjectId(raw)) return res.status(400).json({ message: "ไม่พบงาน" });
      ev = await CalendarEvent().findById(raw).select(JOB_FIELDS).lean();
      if (!ev) return res.status(404).json({ message: "ไม่พบงานนี้" });
    }
    const prev = doc.eventId ? String(doc.eventId) : "";
    if (prev === (ev ? String(ev._id) : "")) return res.json({ doc: await out(doc), job: jobOut(ev) });
    // ใบที่ออกจากกล่อง "วางบิล / รับเงิน" ของงาน — ผูกกับบิลของงานนั้นอยู่ ย้ายไม่ได้
    if (prev) {
      if (await boxOwner(doc)) return res.status(409).json({ message: "ใบนี้ออกจากกล่องวางบิล/รับเงินของงาน — ยกเลิกที่กล่องบิลของงานแทนการย้าย" });
    }
    doc.eventId = ev ? ev._id : null;
    doc.jobNo = ev ? ev.jobNo || "" : "";
    if (ev && !doc.projectName && ev.site) doc.projectName = ev.site;
    pushLog(doc, req, "link_job", ev ? `ผูกงาน ${[ev.jobNo, ev.title].filter(Boolean).join(" · ") || "งาน"}` : "ยกเลิกการผูกงาน");
    await doc.save();
    // ⚠️ รอ sync ให้เสร็จก่อนตอบ — หน้าเว็บโหลดงานต่อทันที ต้องเห็นผลแล้ว
    const jobSync = require("../services/jobLinkSync");
    await Promise.all([prev && jobSync.syncSafe(prev), ev && jobSync.syncSafe(ev._id)].filter(Boolean));
    res.json({ doc: await out(doc), job: jobOut(ev) });
  } catch (err) {
    console.error("❌ ผูกงานไม่สำเร็จ:", err);
    res.status(500).json({ message: "ผูกงานไม่สำเร็จ" });
  }
});

// ── 🧾 รวมบิล · ใบแจ้งยอด · เงินมัดจำ (14 ธ.ค. 2569 งานค้างเมนูเอกสารขาย) ───────────────────────
const dayMs = 86400000;
const startOfDay = (d) => { const x = new Date(new Date(d).getTime() + 7 * 3600 * 1000); return Date.UTC(x.getUTCFullYear(), x.getUTCMonth(), x.getUTCDate()); };
/** บิลค้างชำระ + ยอดค้าง + เกินกำหนดกี่วัน + เป็นบิลจากกล่องบิลของงานไหม (รวมบิลไม่ได้) */
async function openBillRows(match) {
  const list = await svc.openBills(match || {});
  const ids = list.map((x) => x.doc._id);
  const boxed = new Set(ids.length ? (await CalendarEvent().find({ "billing.invoiceDocId": { $in: ids } }).select("billing.invoiceDocId").lean()).map((e) => String(e.billing.invoiceDocId)) : []);
  const today = startOfDay(new Date());
  return list.map(({ doc: b, outstanding }) => {
    const due = startOfDay(b.dueDate || b.issueDate);
    return {
      _id: b._id, docType: b.docType, docNumber: b.docNumber || b.externalNo || "", source: b.source, status: b.status, issueDate: b.issueDate, dueDate: b.dueDate || null,
      projectName: b.projectName || b.jobTitle || "", customer: { name: b.customer?.name || "", customerId: b.customer?.customerId || null, taxId: b.customer?.taxId || "", address: b.customer?.address || "", branch: b.customer?.branch || "" },
      net: round2(b.amounts?.net), outstanding, paid: round2((Number(b.amounts?.net) || 0) - outstanding), overdueDays: Math.round((today - due) / dayMs),
      boxed: boxed.has(String(b._id)), eventId: b.eventId || null, companyId: b.seller?.companyId || null,
    };
  });
}

router.get("/open-bills", verifyToken, async (req, res) => {
  try {
    if (!canManage(req)) return res.status(403).json({ message: "ไม่มีสิทธิ์" });
    const cm = customerMatch(req.query.customer, req.query.customerId);
    res.json({ bills: await openBillRows(cm) });
  } catch (err) {
    console.error("❌ โหลดบิลค้างชำระไม่สำเร็จ:", err);
    res.status(500).json({ message: "โหลดบิลค้างชำระไม่สำเร็จ" });
  }
});

/** ใบแจ้งยอดค้างชำระของลูกค้า (Statement) — บิลค้าง + อายุหนี้ + เงินมัดจำคงเหลือ */
router.get("/statement", verifyToken, async (req, res) => {
  try {
    if (!canManage(req)) return res.status(403).json({ message: "ไม่มีสิทธิ์" });
    const cm = customerMatch(req.query.customer, req.query.customerId);
    if (!cm) return res.status(400).json({ message: "ระบุลูกค้า" });
    const [rows, deposits, last] = await Promise.all([
      openBillRows(cm),
      svc.depositsOf(cm),
      SalesDoc.findOne({ ...cm, status: { $nin: ["draft", "cancelled"] } }).sort({ issueDate: -1 }).select("customer seller.companyId").lean(),
    ]);
    const B = [["current", (d) => d <= 0], ["d30", (d) => d > 0 && d <= 30], ["d60", (d) => d > 30 && d <= 60], ["d90", (d) => d > 60 && d <= 90], ["over90", (d) => d > 90]];
    const buckets = Object.fromEntries(B.map(([k, fn]) => [k, round2(rows.filter((r) => fn(r.overdueDays)).reduce((t, r) => t + r.outstanding, 0))]));
    res.json({
      asOf: new Date(), customer: rows[0]?.customer || last?.customer || { name: clean(req.query.customer, 300) }, companyId: rows[0]?.companyId || last?.seller?.companyId || null,
      rows, buckets,
      totals: { count: rows.length, net: round2(rows.reduce((t, r) => t + r.net, 0)), paid: round2(rows.reduce((t, r) => t + r.paid, 0)), outstanding: round2(rows.reduce((t, r) => t + r.outstanding, 0)), overdue: round2(rows.filter((r) => r.overdueDays > 0).reduce((t, r) => t + r.outstanding, 0)) },
      deposits: deposits.filter((d) => d.remaining > 0.005).map((d) => ({ _id: d._id, docType: d.docType, docNumber: d.docNumber, issueDate: d.issueDate, amount: round2(d.amounts?.beforeVat), remaining: d.remaining })),
    });
  } catch (err) {
    console.error("❌ ใบแจ้งยอดไม่สำเร็จ:", err);
    res.status(500).json({ message: "โหลดใบแจ้งยอดไม่สำเร็จ" });
  }
});

/** เงินมัดจำของลูกค้าที่ยังหักได้ — ?exceptId= ใบที่กำลังแก้ · ?exceptRef= ใบต้นทางของใบที่กำลังแก้ */
router.get("/deposits", verifyToken, async (req, res) => {
  try {
    if (!canManage(req)) return res.status(403).json({ message: "ไม่มีสิทธิ์" });
    const cm = customerMatch(req.query.customer, req.query.customerId);
    if (!cm) return res.json({ deposits: [] });
    const ex = mongoose.isValidObjectId(req.query.exceptId) ? req.query.exceptId : null;
    const ref = mongoose.isValidObjectId(req.query.exceptRef) ? req.query.exceptRef : null;
    const list = await svc.depositsOf(cm, ex, ref);
    res.json({ deposits: list.map((d) => ({ _id: d._id, docType: d.docType, docNumber: d.docNumber, issueDate: d.issueDate, projectName: d.projectName || d.jobTitle || "", amount: round2(d.amounts?.beforeVat), used: d.used, remaining: d.remaining, usedBy: d.usedBy })) });
  } catch (err) {
    console.error("❌ โหลดเงินมัดจำไม่สำเร็จ:", err);
    res.status(500).json({ message: "โหลดเงินมัดจำไม่สำเร็จ" });
  }
});

/**
 * 🧾 รวมหลายบิลเป็นใบเดียว (ร่าง) — kind "invoice" = ใบวางบิลรวม · "receipt" = ใบเสร็จรวม
 *    บิลต้องเป็นของลูกค้ารายเดียวกัน · ยังค้างชำระ · ไม่ใช่บิลจากกล่องบิลของงาน (รับเงินที่กล่องของงาน)
 */
router.post("/combine", verifyToken, async (req, res) => {
  try {
    if (!canManage(req)) return res.status(403).json({ message: "ไม่มีสิทธิ์" });
    const kind = req.body?.kind === "receipt" ? "receipt" : "invoice";
    const ids = [...new Set((Array.isArray(req.body?.docIds) ? req.body.docIds : []).filter((x) => mongoose.isValidObjectId(x)).map(String))].slice(0, 60);
    if (!ids.length) return res.status(400).json({ message: "เลือกบิลอย่างน้อย 1 ใบ" });
    const raw = await SalesDoc.find({ _id: { $in: ids } }).select("customer").lean();
    if (raw.length !== ids.length) return res.status(404).json({ message: "ไม่พบบางบิล — รีเฟรชแล้วเลือกใหม่" });
    const keyOf = (c) => (c?.customerId ? `id:${c.customerId}` : `n:${String(c?.name || "").trim().toLowerCase()}`);
    if (new Set(raw.map((d) => keyOf(d.customer))).size > 1) return res.status(400).json({ message: "รวมได้เฉพาะบิลของลูกค้ารายเดียวกัน" });
    const rows = (await openBillRows({ _id: { $in: ids.map((x) => new mongoose.Types.ObjectId(x)) } }));
    const bad = ids.filter((id) => !rows.some((r) => String(r._id) === id));
    if (bad.length) return res.status(409).json({ message: "บางบิลรับชำระครบแล้ว / ยกเลิก / ออกใบกำกับต่อแล้ว — รีเฟรชแล้วเลือกใหม่" });
    const boxed = rows.filter((r) => r.boxed);
    if (boxed.length) return res.status(409).json({ message: `${boxed.map((r) => r.docNumber).join(", ")} ออกจากกล่องบิลของงาน — รับเงินที่กล่องบิลของงานนั้น` });
    const full = await SalesDoc.find({ _id: { $in: ids } }).lean();
    const entries = rows.map((r) => svc.billOfEntry(full.find((d) => String(d._id) === String(r._id)), r.outstanding));
    const first = full.find((d) => String(d._id) === String(rows[0]._id));
    const projects = [...new Set(rows.map((r) => r.projectName).filter(Boolean))];
    const doc = new SalesDoc({
      docType: kind, status: "draft", source: "system", createdBy: actor(req), salesperson: actor(req), billOf: entries,
      ...(kind === "receipt" ? { payment: { method: "โอนเงิน", paidAt: null, bank: "", chequeNo: "" } } : {}),
    });
    applyBody(doc, {
      customer: first.customer, projectName: projects.length === 1 ? projects[0] : "", jobTitle: "", issueDate: new Date(),
      creditTermDays: kind === "invoice" ? (Number(first.creditTermDays) || 0) : 0, reference: `รวม ${entries.length} ใบ`,
      notes: "", paymentInfo: first.paymentInfo || "", payment: doc.payment,
    });
    await applySeller(doc, first.seller?.companyId || null);
    pushLog(doc, req, "created", `รวม ${entries.map((e) => e.docNumber).join(", ")}`);
    await doc.save();
    res.status(201).json({ doc });
  } catch (err) {
    console.error("❌ รวมบิลไม่สำเร็จ:", err);
    res.status(500).json({ message: "รวมบิลไม่สำเร็จ" });
  }
});

/** 🧾 ใบวางบิลรวม → ใบเสร็จรวม (เฉพาะบิลที่ยังค้าง · ยอดค้างปัจจุบัน) · ใบกำกับภาษีออกแยกรายบิลอยู่แล้ว */
async function convertSummary(req, res, src, to) {
  if (to !== "receipt") return res.status(409).json({ message: "ใบวางบิลรวมออกต่อได้เฉพาะใบเสร็จรับเงิน (ใบกำกับภาษีออกแยกรายบิล)" });
  const rows = await openBillRows({ _id: { $in: src.billOf.map((b) => b.docId) } });
  if (!rows.length) return res.status(409).json({ message: "บิลทุกใบในใบวางบิลรวมนี้รับชำระครบแล้ว" });
  const full = await SalesDoc.find({ _id: { $in: rows.map((r) => r._id) } }).lean();
  const doc = new SalesDoc({
    docType: "receipt", status: "draft", source: "system", createdBy: actor(req), salesperson: src.salesperson?.name ? src.salesperson : actor(req),
    refDoc: { docId: src._id, docType: src.docType, docNumber: src.docNumber },
    billOf: rows.map((r) => svc.billOfEntry(full.find((d) => String(d._id) === String(r._id)), r.outstanding)),
    payment: { method: "โอนเงิน", paidAt: null, bank: "", chequeNo: "" },
  });
  applyBody(doc, { customer: src.customer, projectName: src.projectName, jobTitle: src.jobTitle, reference: src.reference, notes: src.notes, paymentInfo: src.paymentInfo, issueDate: new Date(), payment: doc.payment });
  await applySeller(doc, src.seller?.companyId || null);
  pushLog(doc, req, "created", `จาก ${src.docNumber}`);
  await doc.save();
  return res.status(201).json({ doc });
}

/** 📄 หนังสือรับรองหัก ณ ที่จ่าย (50 ทวิ) จากลูกค้า — บันทึกได้ทุกสถานะ (ไม่กระทบยอด/เลขที่) */
const WHT_CERT_TYPES = ["receipt", "cash_sale", "tax_invoice", "invoice"];
router.put("/:id/wht-cert", verifyToken, async (req, res) => {
  try {
    if (!canManage(req)) return res.status(403).json({ message: "ไม่มีสิทธิ์" });
    const doc = await SalesDoc.findById(req.params.id);
    if (!doc) return res.status(404).json({ message: "ไม่พบเอกสาร" });
    if (!WHT_CERT_TYPES.includes(doc.docType) || !(doc.amounts?.wht > 0)) return res.status(409).json({ message: "เอกสารนี้ไม่มียอดหัก ณ ที่จ่าย" });
    const b = req.body || {};
    const cur = doc.whtCert?.toObject ? doc.whtCert.toObject() : doc.whtCert || {};
    const received = Boolean(b.received);
    doc.whtCert = {
      ...cur, received, receivedAt: received ? dateOr(b.receivedAt, cur.receivedAt || new Date()) : null,
      certNo: clean(b.certNo, 60), note: clean(b.note, 600), by: actorName(req.user),
      ...(b.removeFile ? { fileUrl: "", fileName: "" } : {}),
    };
    pushLog(doc, req, "edited", received ? `ได้รับ 50 ทวิ${doc.whtCert.certNo ? ` เลขที่ ${doc.whtCert.certNo}` : ""}` : "ยังไม่ได้รับ 50 ทวิ");
    await doc.save();
    res.json({ doc: await out(doc) });
  } catch (err) {
    console.error("❌ บันทึก 50 ทวิไม่สำเร็จ:", err);
    res.status(500).json({ message: "บันทึกไม่สำเร็จ" });
  }
});

router.post("/:id/wht-cert/file", verifyToken, upload.single("file"), async (req, res) => {
  try {
    if (!canManage(req)) return res.status(403).json({ message: "ไม่มีสิทธิ์" });
    const doc = await SalesDoc.findById(req.params.id);
    if (!doc) return res.status(404).json({ message: "ไม่พบเอกสาร" });
    if (!WHT_CERT_TYPES.includes(doc.docType) || !(doc.amounts?.wht > 0)) return res.status(409).json({ message: "เอกสารนี้ไม่มียอดหัก ณ ที่จ่าย" });
    const f = req.file;
    if (!f) return res.status(400).json({ message: "เลือกไฟล์" });
    const originalName = Buffer.from(f.originalname, "latin1").toString("utf8");
    const isImage = ["image/jpeg", "image/png", "image/webp"].includes(f.mimetype);
    const r = await new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream({ resource_type: isImage ? "image" : "raw", folder: "sales-docs/wht", public_id: `${Date.now()}_${Math.random().toString(36).slice(2, 6)}_${originalName.replace(/[^\w\-.]/g, "_").replace(isImage ? /\.[^.]+$/ : /$^/, "")}` }, (e, u) => (e ? reject(e) : resolve(u)));
      streamifier.createReadStream(f.buffer).pipe(stream);
    });
    const cur = doc.whtCert?.toObject ? doc.whtCert.toObject() : doc.whtCert || {};
    doc.whtCert = { ...cur, fileUrl: r.secure_url, fileName: originalName, received: true, receivedAt: cur.receivedAt || new Date(), by: actorName(req.user) };
    pushLog(doc, req, "edited", `แนบ 50 ทวิ ${originalName}`);
    await doc.save();
    res.json({ doc: await out(doc) });
  } catch (err) {
    console.error("❌ แนบไฟล์ 50 ทวิไม่สำเร็จ:", err);
    res.status(500).json({ message: "อัปโหลดไม่สำเร็จ" });
  }
});

// 📥 (15 ธ.ค. 2569 ผู้ใช้: "อัปโหลดไฟล์ใบเสนอราคา ให้ระบบตรวจ พร้อม copy รายการทั้งหมด แล้วเลือกบวก/ลดราคา % หรือบาท")
//    อ่านอย่างเดียว (ไม่เก็บไฟล์ ไม่สร้างเอกสาร) — หน้าจอปรับราคาแล้วเปิดเป็นร่างใบเสนอราคาให้ตรวจก่อนบันทึก
//    GET  /api/sales-docs/import-scan     เปิดใช้ได้ไหม (มีคีย์ AI)
//    POST /api/sales-docs/import-scan     files[] (PDF/รูป ≤ 6) และ/หรือ text (ตารางจาก Excel)
router.get("/import-scan", verifyToken, (req, res) => {
  res.json({ enabled: canType(req, "quotation") && require("../services/QuoteItemsScan").isEnabled() });
});
router.post("/import-scan", verifyToken, upload.array("files", 6), async (req, res) => {
  try {
    if (!canType(req, "quotation")) return res.status(403).json({ message: "ไม่มีสิทธิ์สร้างใบเสนอราคา" });
    const scan = require("../services/QuoteItemsScan");
    if (!scan.isEnabled()) return res.status(503).json({ message: "ยังไม่ได้เปิดใช้ AI อ่านไฟล์" });
    const result = await scan.scanQuoteItems({ files: req.files || [], text: req.body?.text || "" });
    res.json({ result });
  } catch (err) {
    console.error("❌ อ่านรายการจากไฟล์ใบเสนอราคาไม่สำเร็จ:", err?.message || err);
    res.status(err?.userMessage ? 400 : 502).json({ message: require("../services/aiFileSource").safeAiError(err) });
  }
});

router.get("/:id", verifyToken, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: "ไม่พบเอกสาร" });
    const doc = await SalesDoc.findById(req.params.id).lean();
    if (!doc) return res.status(404).json({ message: "ไม่พบเอกสาร" });
    const isJobParticipantView = doc.eventId && can(req.user, "viewFinance");
    if (!canTouch(req, doc) && !isJobParticipantView) return res.status(403).json({ message: "ไม่มีสิทธิ์ดูเอกสารนี้" });
    // ⚡ เอกสารที่เกี่ยวข้อง · ยอดค้าง · รูปลายเซ็น — ดึงพร้อมกัน
    const [related, outstanding, full, job] = await Promise.all([
      SalesDoc.find({ $or: [{ "refDoc.docId": doc._id }, { "billOf.docId": doc._id }, { "deposit.docId": doc._id }, ...(doc.refDoc?.docId ? [{ _id: doc.refDoc.docId }] : []), ...(doc.billOf || []).map((b) => ({ _id: b.docId })), ...(doc.deposit?.docId ? [{ _id: doc.deposit.docId }] : [])] })
        .select("docType docNumber status issueDate amounts.net amounts.total installment refDoc").sort({ issueDate: 1 }).lean(),
      svc.BILL_TYPES.includes(doc.docType) && !["draft", "cancelled"].includes(doc.status) ? svc.outstandingOf(doc) : null,
      withSignature(doc),
      doc.eventId ? CalendarEvent().findById(doc.eventId).select(`${JOB_FIELDS} billing.invoiceDocId billing.payments.receiptDocId billing.payments.synced`).lean() : null,
    ]);
    const fromBox = Boolean(job && (String(job.billing?.invoiceDocId || "") === String(doc._id) || (job.billing?.payments || []).some((p) => !p.synced && String(p.receiptDocId || "") === String(doc._id))));
    res.json({ doc: full, related, outstanding, job: job ? { ...jobOut(job), fromBox } : null });
  } catch (err) {
    console.error("❌ โหลดเอกสารขายไม่สำเร็จ:", err);
    res.status(500).json({ message: "โหลดเอกสารไม่สำเร็จ" });
  }
});

// ── สร้าง ────────────────────────────────────────────────────────────────
router.post("/", verifyToken, async (req, res) => {
  try {
    const type = String(req.body.docType || "");
    if (!TYPES[type]) return res.status(400).json({ message: "ชนิดเอกสารไม่ถูกต้อง" });
    if (!canType(req, type)) return res.status(403).json({ message: "ไม่มีสิทธิ์สร้างเอกสารนี้" });
    const doc = new SalesDoc({ docType: type, status: "draft", source: "system", createdBy: actor(req), salesperson: actor(req) });
    applyBody(doc, req.body);
    await applySeller(doc, req.body.sellerCompanyId);
    // อ้างอิงเอกสารต้นทาง (มาจากการแปลง)
    if (mongoose.isValidObjectId(req.body.refDocId)) {
      const src = await SalesDoc.findById(req.body.refDocId).select("docType docNumber eventId jobNo").lean();
      if (src) { doc.refDoc = { docId: src._id, docType: src.docType, docNumber: src.docNumber }; doc.eventId = src.eventId || null; doc.jobNo = src.jobNo || ""; }
    }
    // 🔗 สร้างจากงาน (เช่น "สร้างใบเสนอราคาจากงานนี้") — ผูกงานตั้งแต่ร่างแรก
    if (!doc.eventId && mongoose.isValidObjectId(req.body.eventId)) {
      const ev = await CalendarEvent().findById(req.body.eventId).select("_id jobNo").lean();
      if (ev) { doc.eventId = ev._id; doc.jobNo = ev.jobNo || ""; }
    }
    const depErr = await checkDeposit(doc);
    if (depErr) return res.status(409).json({ message: depErr });
    pushLog(doc, req, "created");
    if (req.body.issue) {
      const err = validateForIssue(doc);
      if (err) return res.status(400).json({ message: err });
      await issueDoc(doc, req);
    }
    await doc.save();
    if (doc.status !== "draft") await svc.refreshLinks(doc);
    const pair = req.body.issue ? await issuePairTax(doc, req) : null;
    res.status(201).json({ doc: pair ? await SalesDoc.findById(doc._id).lean() : doc, pair });
  } catch (err) {
    console.error("❌ สร้างเอกสารขายไม่สำเร็จ:", err);
    res.status(err.status || 500).json({ message: err.status ? err.message : "สร้างเอกสารไม่สำเร็จ" });
  }
});

// ── บันทึกเอกสารภายนอก (รูปแบบเดิม) ─────────────────────────────────────────
router.post("/external", verifyToken, upload.array("files", 10), async (req, res) => {
  try {
    const b = req.body || {};
    const type = String(b.docType || "");
    if (!TYPES[type]) return res.status(400).json({ message: "ชนิดเอกสารไม่ถูกต้อง" });
    if (!canType(req, type)) return res.status(403).json({ message: "ไม่มีสิทธิ์บันทึกเอกสารนี้" });
    const externalNo = clean(b.externalNo, 80);
    if (!externalNo) return res.status(400).json({ message: "กรอกเลขที่เอกสาร" });
    if (type === "tax_invoice" && !(Number(b.vatRate) > 0)) return res.status(400).json({ message: "ใบกำกับภาษีต้องมี VAT — เลือกอัตรา VAT ของเอกสาร" });
    const beforeVat = Number(b.amountBeforeVat) || 0;
    if (!(beforeVat > 0)) return res.status(400).json({ message: "กรอกยอดก่อนภาษี" });
    const doc = new SalesDoc({ docType: type, source: "external", status: "issued", createdBy: actor(req), issuedBy: actor(req), issuedAt: new Date(), externalNo, docNumber: externalNo });
    applyBody(doc, {
      customer: { name: b.customerName, taxId: b.customerTaxId, address: b.customerAddress, customerId: b.customerId },
      projectName: b.projectName, jobTitle: b.jobTitle, issueDate: b.issueDate, creditTermDays: b.creditTermDays, dueDate: b.dueDate, reference: b.reference, notes: b.notes,
      items: [{ description: `ตามเอกสารเลขที่ ${externalNo}`, qty: 1, unitPrice: beforeVat }],
      vatMode: Number(b.vatRate) ? "exclusive" : "none", vatRate: Number(b.vatRate) || 0, whtRate: Number(b.whtRate) || 0,
    });
    if (!doc.customer.name) return res.status(400).json({ message: "กรอกชื่อลูกค้า" });
    doc.seller = await svc.sellerSnapshot(mongoose.isValidObjectId(b.sellerCompanyId) ? b.sellerCompanyId : null);
    if (type === "tax_invoice") { const regErr = await svc.vatRegBlock(doc); if (regErr) return res.status(409).json({ message: regErr }); }
    for (const f of (req.files || []).slice(0, 10)) {
      const originalName = Buffer.from(f.originalname, "latin1").toString("utf8");
      const isImage = ["image/jpeg", "image/png", "image/webp"].includes(f.mimetype);
      // eslint-disable-next-line no-await-in-loop -- ทีละไฟล์ กันหน่วยความจำพุ่ง
      const r = await new Promise((resolve, reject) => {
        const stream = cloudinary.uploader.upload_stream({ resource_type: isImage ? "image" : "raw", folder: "sales-docs", public_id: `${Date.now()}_${Math.random().toString(36).slice(2, 6)}_${isImage ? originalName.replace(/[^\w\-.]/g, "_").replace(/\.[^.]+$/, "") : originalName.replace(/[^\w\-.]/g, "_")}` }, (e, u) => (e ? reject(e) : resolve(u)));
        streamifier.createReadStream(f.buffer).pipe(stream);
      });
      doc.files.push({ fileName: originalName, fileUrl: r.secure_url, fileType: f.mimetype, uploadedByName: actorName(req.user) });
    }
    pushLog(doc, req, "external", externalNo);
    await doc.save();
    res.status(201).json({ doc });
  } catch (err) {
    console.error("❌ บันทึกเอกสารภายนอกไม่สำเร็จ:", err);
    res.status(500).json({ message: "บันทึกเอกสารไม่สำเร็จ" });
  }
});

// ── แก้ไข ────────────────────────────────────────────────────────────────
router.put("/:id", verifyToken, async (req, res) => {
  try {
    const doc = await SalesDoc.findById(req.params.id);
    if (!doc) return res.status(404).json({ message: "ไม่พบเอกสาร" });
    if (!canTouch(req, doc)) return res.status(403).json({ message: "ไม่มีสิทธิ์แก้เอกสารนี้" });
    if (doc.status === "cancelled") return res.status(409).json({ message: "เอกสารนี้ถูกยกเลิกแล้ว" });
    if (doc.source === "external") return res.status(409).json({ message: "เอกสารภายนอกแก้ไม่ได้ — ยกเลิกแล้วบันทึกใหม่" });
    if (doc.status !== "draft" && svc.BILL_TYPES.includes(doc.docType) && await boxOwner(doc)) return res.status(409).json({ message: "เอกสารนี้ออกจากบิลของงาน — แก้ที่กล่องวางบิล/รับเงินของงาน" });
    if (doc.status !== "draft" && !TYPES[doc.docType].editableIssued) return res.status(409).json({ message: `${TYPES[doc.docType].label}ที่ออกแล้วแก้ไม่ได้ — ยกเลิกแล้วออกใบใหม่` });
    if (doc.status !== "draft" && ["paid", "partial", "collecting"].includes(doc.status)) return res.status(409).json({ message: "ออกใบเสร็จ/รับชำระแล้ว แก้ยอดไม่ได้" });
    // 🔗 (10 ธ.ค. 2569) มีเอกสารออกต่อจากใบนี้แล้ว → ห้ามแก้ ไม่งั้นยอดใบต้นทางกับใบปลายทางไม่ตรงกัน
    if (doc.status !== "draft") {
      const kid = await svc.liveChild(doc._id);
      if (kid) return res.status(409).json({ message: `มี${TYPES[kid.docType]?.label || "เอกสาร"} ${kid.docNumber} ออกต่อจากใบนี้แล้ว — แก้ไม่ได้ เพื่อให้ยอดทั้งชุดตรงกัน (ต้องแก้ ให้ยกเลิกใบนั้นก่อน)`, doc: docRef(kid) });
    }
    if (doc.status !== "draft") {
      const inSum = await SalesDoc.findOne({ "billOf.docId": doc._id, status: { $nin: ["draft", "cancelled"] } }).select("docType docNumber status").lean();
      if (inSum) return res.status(409).json({ message: `ใบนี้อยู่ใน${inSum.docType === "receipt" ? "ใบเสร็จรวม" : "ใบวางบิลรวม"} ${inSum.docNumber} — แก้ยอดไม่ได้ (ต้องแก้ ให้ยกเลิกใบรวมก่อน)`, doc: docRef(inSum) });
    }
    const before = ML.snap(doc);
    const wasDraft = doc.status === "draft";
    applyBody(doc, req.body);
    // 💳 ใบงวด (แบ่งจ่ายจากใบเสนอราคา) แก้ยอดได้ แต่รวมทุกงวดต้องไม่เกินยอดใบเสนอราคา · % ของงวดตามยอดใหม่
    if (doc.installment?.no > 0 && doc.refDoc?.docType === "quotation" && doc.refDoc.docId) {
      const [srcQ, sibs] = await Promise.all([
        SalesDoc.findById(doc.refDoc.docId).select("amounts.total").lean(),
        SalesDoc.find({ "refDoc.docId": doc.refDoc.docId, _id: { $ne: doc._id }, status: { $ne: "cancelled" }, "installment.no": { $gt: 0 } }).select("amounts.total").lean(),
      ]);
      const of = round2(srcQ?.amounts?.total || doc.installment.of || 0);
      const others = round2(sibs.reduce((t, k) => t + (Number(k.amounts?.total) || 0), 0));
      const mine = round2(doc.amounts?.total || 0);
      if (of > 0 && mine + others > of + SPLIT_EPS) return res.status(409).json({ message: `ยอดงวดนี้เกินยอดคงเหลือของใบเสนอราคา (เหลือ ${round2(of - others).toLocaleString("th-TH", { minimumFractionDigits: 2 })} บาท)` });
      doc.installment = { no: doc.installment.no, of, amount: mine, percent: of ? round2((mine / of) * 100) : 0 };
    }
    await applySeller(doc, req.body.sellerCompanyId);
    const depErr = await checkDeposit(doc);
    if (depErr) return res.status(409).json({ message: depErr });
    // ร่างแก้ได้ตลอด (ยังไม่ใช่ยอดที่ออกไปจริง) — ลงรายละเอียดเฉพาะใบที่ออกแล้ว
    const moneyChanges = wasDraft ? [] : [
      ...ML.diff(before, doc, ML.SPECS.salesDoc),
      ...ML.diffItems(before.items, doc.items, { name: "description", qty: "qty", unit: "unit", price: "unitPrice", amount: "amount" }),
    ];
    pushLog(doc, req, "edited", wasDraft ? "" : ["แก้ไขหลังออกเอกสาร (เลขที่เดิม)", ML.changesText(moneyChanges)].filter(Boolean).join(" · "));
    if (req.body.issue && doc.status === "draft") {
      const err = validateForIssue(doc);
      if (err) return res.status(400).json({ message: err });
      await issueDoc(doc, req);
    }
    await doc.save();
    await ML.record(req, { ...moneyRef(doc), changes: moneyChanges });
    if (doc.status !== "draft") await svc.refreshLinks(doc);
    const pair = req.body.issue ? await issuePairTax(doc, req) : null;
    res.json({ doc: await out(pair ? await SalesDoc.findById(doc._id).lean() : doc), pair });
  } catch (err) {
    console.error("❌ แก้เอกสารขายไม่สำเร็จ:", err);
    res.status(err.status || 500).json({ message: err.status ? err.message : "บันทึกเอกสารไม่สำเร็จ" });
  }
});

// 📝 (11 ธ.ค. 2569 ผู้ใช้: "ของหน้าที่ดำเนินการแล้วก็ต้องมีบันทึกนะ บางทีจะมาโน๊ตภายในย้อนหลังอีกที")
//    บันทึกภายในไม่แสดงบนเอกสาร/ไม่กระทบยอด → แก้ได้ทุกสถานะ แม้ใบถูกล็อก (มีใบออกต่อ/รับชำระแล้ว/ภายนอก/ยกเลิก)
router.put("/:id/internal-note", verifyToken, async (req, res) => {
  try {
    const doc = await SalesDoc.findById(req.params.id);
    if (!doc) return res.status(404).json({ message: "ไม่พบเอกสาร" });
    if (!canTouch(req, doc)) return res.status(403).json({ message: "ไม่มีสิทธิ์แก้เอกสารนี้" });
    const note = clean(req.body?.internalNote, 2000);
    if (note === (doc.internalNote || "")) return res.json({ doc: await out(doc) });
    doc.internalNote = note;
    pushLog(doc, req, "edited", "แก้บันทึกภายใน");
    await doc.save();
    res.json({ doc: await out(doc) });
  } catch (err) {
    console.error("❌ บันทึกโน้ตภายในไม่สำเร็จ:", err);
    res.status(500).json({ message: "บันทึกไม่สำเร็จ" });
  }
});

/** อัปโหลดไฟล์เดียวขึ้น Cloudinary → ข้อมูลไฟล์ที่เก็บในเอกสาร */
async function storeFile(f, folder, by) {
  const originalName = Buffer.from(f.originalname, "latin1").toString("utf8");
  const isImage = ["image/jpeg", "image/png", "image/webp"].includes(f.mimetype);
  const safe = originalName.replace(/[^\w\-.]/g, "_");
  const r = await new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream({ resource_type: isImage ? "image" : "raw", folder, public_id: `${Date.now()}_${Math.random().toString(36).slice(2, 6)}_${isImage ? safe.replace(/\.[^.]+$/, "") : safe}` }, (e, u) => (e ? reject(e) : resolve(u)));
    streamifier.createReadStream(f.buffer).pipe(stream);
  });
  return { fileName: originalName, fileUrl: r.secure_url, fileType: f.mimetype, uploadedByName: by };
}
// 📎 (25 ธ.ค. 2569 ผู้ใช้: "ให้อัพไฟล์เอกสารที่อัพในโน๊ตได้ด้วย เผื่อเป็นหลักฐาน")
//    ไฟล์แนบของบันทึกภายใน — แนบ/ลบได้ทุกสถานะเหมือนตัวบันทึก (ไม่กระทบเอกสาร/ยอด)
const NOTE_FILES_MAX = 20;
router.post("/:id/note-files", verifyToken, upload.array("files", 10), async (req, res) => {
  try {
    const doc = await SalesDoc.findById(req.params.id);
    if (!doc) return res.status(404).json({ message: "ไม่พบเอกสาร" });
    if (!canTouch(req, doc)) return res.status(403).json({ message: "ไม่มีสิทธิ์แก้เอกสารนี้" });
    const list = req.files || [];
    if (!list.length) return res.status(400).json({ message: "เลือกไฟล์" });
    if ((doc.noteFiles || []).length + list.length > NOTE_FILES_MAX) return res.status(400).json({ message: `แนบได้ไม่เกิน ${NOTE_FILES_MAX} ไฟล์ต่อเอกสาร` });
    const added = [];
    // eslint-disable-next-line no-await-in-loop -- ทีละไฟล์ กันหน่วยความจำพุ่ง
    for (const f of list) added.push(await storeFile(f, "sales-docs/notes", actorName(req.user)));
    doc.noteFiles.push(...added);
    pushLog(doc, req, "edited", `แนบไฟล์ในบันทึกภายใน ${added.map((f) => f.fileName).join(", ")}`.slice(0, 300));
    await doc.save();
    res.json({ doc: await out(doc) });
  } catch (err) {
    console.error("❌ แนบไฟล์บันทึกภายในไม่สำเร็จ:", err);
    res.status(500).json({ message: "แนบไฟล์ไม่สำเร็จ" });
  }
});
router.delete("/:id/note-files/:fileId", verifyToken, async (req, res) => {
  try {
    const doc = await SalesDoc.findById(req.params.id);
    if (!doc) return res.status(404).json({ message: "ไม่พบเอกสาร" });
    if (!canTouch(req, doc)) return res.status(403).json({ message: "ไม่มีสิทธิ์แก้เอกสารนี้" });
    const hit = (doc.noteFiles || []).find((f) => String(f._id) === String(req.params.fileId));
    if (!hit) return res.status(404).json({ message: "ไม่พบไฟล์นี้" });
    const name = hit.fileName;
    doc.noteFiles.pull(hit._id);
    pushLog(doc, req, "edited", `ลบไฟล์ในบันทึกภายใน ${name}`.slice(0, 300));
    await doc.save();
    res.json({ doc: await out(doc) });
  } catch (err) {
    console.error("❌ ลบไฟล์บันทึกภายในไม่สำเร็จ:", err);
    res.status(500).json({ message: "ลบไฟล์ไม่สำเร็จ" });
  }
});

router.post("/:id/issue", verifyToken, async (req, res) => {
  try {
    const doc = await SalesDoc.findById(req.params.id);
    if (!doc) return res.status(404).json({ message: "ไม่พบเอกสาร" });
    if (!canTouch(req, doc)) return res.status(403).json({ message: "ไม่มีสิทธิ์" });
    if (doc.status !== "draft") return res.status(409).json({ message: "เอกสารนี้ออกไปแล้ว" });
    const err = validateForIssue(doc);
    if (err) return res.status(400).json({ message: err });
    await issueDoc(doc, req);
    await doc.save();
    await svc.refreshLinks(doc);
    const pair = await issuePairTax(doc, req);
    res.json({ doc: await out(pair ? await SalesDoc.findById(doc._id).lean() : doc), pair });
  } catch (err) {
    console.error("❌ ออกเอกสารขายไม่สำเร็จ:", err);
    res.status(err.status || 500).json({ message: err.status ? err.message : "ออกเอกสารไม่สำเร็จ" });
  }
});

router.post("/:id/status", verifyToken, async (req, res) => {
  try {
    const doc = await SalesDoc.findById(req.params.id);
    if (!doc) return res.status(404).json({ message: "ไม่พบเอกสาร" });
    if (!canTouch(req, doc)) return res.status(403).json({ message: "ไม่มีสิทธิ์" });
    if (["draft", "cancelled"].includes(doc.status)) return res.status(409).json({ message: "ออกเอกสารก่อนจึงเปลี่ยนสถานะได้" });
    const next = String(req.body.status || "");
    const allowed = doc.docType === "quotation" ? ["sent", "approved", "rejected", "issued"] : doc.docType === "delivery_note" ? ["sent", "issued"] : ["sent"];
    if (!allowed.includes(next)) return res.status(400).json({ message: "สถานะไม่ถูกต้อง" });
    // 🔗 ใบเสนอราคาที่ออกเอกสารต่อแล้ว = อนุมัติอัตโนมัติ ห้ามเปลี่ยนเป็นอย่างอื่น (กันสถานะขัดกับเอกสารที่ออกไปแล้ว)
    if (doc.docType === "quotation") {
      const kid = await svc.liveChild(doc._id);
      if (kid) return res.status(409).json({ message: `ออก${TYPES[kid.docType]?.label || "เอกสาร"} ${kid.docNumber} ต่อจากใบนี้แล้ว — สถานะเป็น "อนุมัติแล้ว" อัตโนมัติ`, doc: docRef(kid) });
    }
    if (next === "sent") doc.sentAt = doc.sentAt || new Date();
    // 🚚 ใบส่งของ: "ส่งของแล้ว" + วันที่ส่ง/ชื่อผู้รับ (กล่องบันทึกส่งของ)
    if (doc.docType === "delivery_note" && next === "sent") {
      const b = req.body || {};
      doc.delivery = { ...(doc.delivery?.toObject ? doc.delivery.toObject() : doc.delivery || {}), deliveredAt: dateOr(b.deliveredAt, new Date()), receivedBy: clean(b.receivedBy, 150), note: clean(b.note, 600) || doc.delivery?.note || "" };
    }
    if (doc.docType === "delivery_note" && next === "issued") doc.delivery = { ...(doc.delivery?.toObject ? doc.delivery.toObject() : doc.delivery || {}), deliveredAt: null, receivedBy: "" }; // ยกเลิกบันทึกส่งของ
    if (["approved", "rejected"].includes(next)) doc.decidedAt = new Date();
    if (!(svc.BILL_TYPES.includes(doc.docType) && ["paid", "partial", "collecting"].includes(doc.status))) doc.status = next;
    pushLog(doc, req, "status", doc.docType === "delivery_note" && next === "sent" ? `delivered${doc.delivery?.receivedBy ? ` — ผู้รับ ${doc.delivery.receivedBy}` : ""}` : next);
    await doc.save();
    res.json({ doc: await out(doc) });
  } catch (err) {
    console.error("❌ เปลี่ยนสถานะเอกสารขายไม่สำเร็จ:", err);
    res.status(500).json({ message: "เปลี่ยนสถานะไม่สำเร็จ" });
  }
});

/** สร้างเอกสารถัดไปจากใบนี้ (ร่าง) — ใบเสนอราคา → ใบแจ้งหนี้ → ใบกำกับภาษี → ใบเสร็จ / ลดหนี้ / เพิ่มหนี้ */
router.post("/:id/convert", verifyToken, async (req, res) => {
  try {
    const src = await SalesDoc.findById(req.params.id).lean();
    if (!src) return res.status(404).json({ message: "ไม่พบเอกสาร" });
    const to = String(req.body.to || "");
    if (!TYPES[src.docType].convert.includes(to)) return res.status(400).json({ message: "แปลงเป็นเอกสารนี้ไม่ได้" });
    if (!canType(req, to)) return res.status(403).json({ message: "ไม่มีสิทธิ์สร้างเอกสารนี้" });
    if (["draft", "cancelled"].includes(src.status)) return res.status(409).json({ message: "ออกเอกสารต้นทางก่อน" });
    // 🧾 บิลไม่มี VAT → สร้างใบกำกับภาษี (หรือออกคู่ใบกำกับ) ต่อไม่ได้
    if ((to === "tax_invoice" || (to === "invoice" && (req.body.withTax || req.body.split?.withTax))) && !svc.hasVat(src)) return res.status(409).json({ message: svc.NO_VAT_TAX });
    // 🚚 ใบส่งของ — ไม่ขึ้นกับสายเงิน (ออกได้แม้ออกใบวางบิล/แบ่งจ่ายแล้ว) · ส่งทยอยได้หลายใบ
    if (to === "delivery_note") return convertDelivery(req, res, src);
    // 💳 แบ่งจ่าย (11 ธ.ค. 2569) — body.split = { mode: "percent"|"amount", value, label }
    if (req.body.split) return convertSplit(req, res, src, to);
    // ใบเสนอราคาที่เริ่มแบ่งจ่ายแล้ว (มีงวด แม้เป็นร่าง) → สร้างแบบเต็มใบไม่ได้ ยอดจะซ้อน
    if (src.docType === "quotation") {
      const inst = await SalesDoc.findOne({ "refDoc.docId": src._id, status: { $ne: "cancelled" }, "installment.no": { $gt: 0 } }).select("docType docNumber status").lean();
      if (inst) return res.status(409).json({ message: `ใบเสนอราคานี้แบ่งจ่ายอยู่ (${TYPES[inst.docType]?.label || "เอกสาร"} ${inst.docNumber || "ร่าง"}) — ออกงวดถัดไปด้วยปุ่ม "แบ่งจ่าย"`, doc: docRef(inst) });
    }
    // 🔗 (10 ธ.ค. 2569) กดสร้างซ้ำ = เปิดร่างเดิมที่ค้างอยู่ ไม่สร้างร่างใหม่ซ้อน (ผู้ใช้: "เอกสารมั่ว สแปมไปหมด")
    const pending = await SalesDoc.findOne({ "refDoc.docId": src._id, docType: to, status: "draft" }).lean();
    if (pending) return res.json({ doc: pending, reused: true });
    // 🔗 (11 ธ.ค. 2569) ใบที่จบขั้นแล้ว (ออกใบถัดไปแล้ว / รับชำระครบ) — ไม่ให้สร้างต่อซ้ำ
    if (svc.isSummary(src)) return convertSummary(req, res, src, to);
    const done = await svc.chainDone(src, to);
    if (done) {
      return res.status(409).json({ message: done.docType === "paid" ? (src.docType === "tax_invoice" ? "ใบกำกับนี้ออกใบเสร็จครบยอดแล้ว — ออกใบเสร็จซ้ำไม่ได้" : "ใบนี้รับชำระครบแล้ว — ไม่ต้องสร้างเอกสารต่อ") : `ออก${TYPES[done.docType]?.label || "เอกสาร"} ${done.docNumber || ""} ต่อจากใบนี้แล้ว — สร้างซ้ำไม่ได้ (ต้องการออกใหม่ ให้ยกเลิกใบนั้นก่อน)`, doc: done.docType === "paid" || done.docType === "split" ? undefined : docRef(done) });
    }
    const doc = new SalesDoc({
      docType: to, status: "draft", source: "system", createdBy: actor(req), salesperson: src.salesperson?.name ? src.salesperson : actor(req),
      customer: src.customer, projectName: src.projectName, jobTitle: src.jobTitle || "", reference: src.reference, eventId: src.eventId || null, jobNo: src.jobNo || "",
      refDoc: { docId: src._id, docType: src.docType, docNumber: src.docNumber },
      notes: src.notes, paymentInfo: src.paymentInfo, creditTermDays: to === "receipt" ? 0 : src.creditTermDays,
      issueDate: new Date(),
      ...(to === "invoice" && req.body.withTax ? { pairTax: true } : {}), // 🧾 ออกคู่ใบกำกับภาษี
      ...(src.installment?.no > 0 && !["credit_note", "debit_note"].includes(to) ? { installment: src.installment } : {}), // 💳 งวดที่ N ตามไปถึงใบกำกับ/ใบเสร็จ
      ...(src.deposit?.amount > 0 && !["credit_note", "debit_note"].includes(to) ? { deposit: src.deposit } : {}), // 💵 หักมัดจำตามไปทั้งสาย (ยอดตรงกัน)
    });
    let items = src.items;
    if (["credit_note", "debit_note"].includes(to)) {
      items = [{ description: `${to === "credit_note" ? "ลดหนี้" : "เพิ่มหนี้"}ตาม${TYPES[src.docType].label} เลขที่ ${src.docNumber}`, qty: 1, unitPrice: 0 }];
      doc.adjust = { originalAmount: src.amounts?.beforeVat || 0, correctAmount: src.amounts?.beforeVat || 0, reason: "" };
    }
    if (to === "receipt") {
      doc.payment = { method: "โอนเงิน", paidAt: null, bank: "", chequeNo: "" }; // วันที่รับเงินเว้นว่าง — ออกไปก่อน = รอเก็บเงิน
      // เหลือยอดค้างไม่เต็มใบ (เคยรับบางส่วน) → ใบเสร็จ 1 บรรทัดตามยอดค้าง
      const outstanding = svc.BILL_TYPES.includes(src.docType) ? await svc.outstandingOf(src) : src.amounts?.net;
      if (outstanding > 0 && Math.abs(outstanding - (src.amounts?.net || 0)) > 0.005) {
        const ratio = (src.amounts?.beforeVat || 0) / (src.amounts?.net || 1);
        items = [{ description: `รับชำระบางส่วนตาม${TYPES[src.docType].label} เลขที่ ${src.docNumber}`, qty: 1, unitPrice: Math.round(outstanding * ratio * 100) / 100 }];
      }
    }
    applyBody(doc, { ...doc.toObject(), items, discount: ["credit_note", "debit_note"].includes(to) ? 0 : src.discount, discountType: src.discountType, vatMode: src.vatMode, vatRate: src.vatRate, whtRate: src.whtRate, creditTermDays: doc.creditTermDays });
    if (["invoice", "tax_invoice"].includes(to) && doc.creditTermDays) doc.dueDate = addDays(doc.issueDate, doc.creditTermDays);
    await applySeller(doc, src.seller?.companyId || null); // เอกสารต่อเนื่องออกในนามบริษัทเดียวกับต้นทาง
    pushLog(doc, req, "created", `จาก ${src.docNumber}`);
    await doc.save();
    res.status(201).json({ doc });
  } catch (err) {
    console.error("❌ แปลงเอกสารขายไม่สำเร็จ:", err);
    res.status(500).json({ message: "สร้างเอกสารไม่สำเร็จ" });
  }
});

/**
 * 💳 แบ่งจ่าย (11 ธ.ค. 2569 ผู้ใช้: "ตัวอย่างมีระบบแบ่งจ่าย ให้เพิ่มเข้าไปด้วย ให้ละเอียด สมบูรณ์")
 *    ใบเสนอราคา → ใบวางบิล / ใบกำกับภาษี / ขายเงินสด ทีละงวด (เป็นร่าง) — 1 บรรทัด "งวดที่ N" ตาม % หรือจำนวนเงิน
 *    · ยอดงวด = ยอดรวมทั้งสิ้น (รวม VAT) · รวมทุกงวด (ร่างด้วย ไม่นับยกเลิก) ต้องไม่เกินยอดใบเสนอราคา
 *    · ออกแบบเต็มใบไปแล้ว = แบ่งจ่ายไม่ได้ · ยกเลิกงวด = ยอดคืนกลับมาแบ่งใหม่ได้
 */
/**
 * 🚚 ใบส่งของจากใบเสนอราคา (11 ธ.ค. 2569 ผู้ใช้: "เพิ่มระบบ การออกใบส่งของจาก ใบเสนอราคา ให้สามารถจัดการ และดำเนินการได้ง่าย ให้สมบูรณ์")
 *    · ร่างที่ค้างอยู่ = เปิดใบเดิม (ไม่สร้างซ้อน)
 *    · ส่งทยอย: รายการ = จำนวนตามใบเสนอราคา − ที่ออกใบส่งของไปแล้ว (ไม่นับร่าง/ยกเลิก · จับคู่ด้วยชื่อ+หน่วย) · ส่งครบแล้ว = 409
 *    · สถานที่ส่ง = ที่อยู่ลูกค้า (แก้ได้) · ราคา/ส่วนลด/VAT ตามใบเสนอราคา (เลือกซ่อนราคาบนเอกสารได้)
 */
async function convertDelivery(req, res, src) {
  const pending = await SalesDoc.findOne({ "refDoc.docId": src._id, docType: "delivery_note", status: "draft" }).lean();
  if (pending) return res.json({ doc: pending, reused: true });
  const prev = await SalesDoc.find({ "refDoc.docId": src._id, docType: "delivery_note", status: { $nin: ["draft", "cancelled"] } }).select("items").lean();
  const key = (it) => `${String(it.description || "").trim().toLowerCase()}|${String(it.unit || "").trim().toLowerCase()}`;
  const sent = {};
  prev.forEach((d) => (d.items || []).forEach((it) => { sent[key(it)] = (sent[key(it)] || 0) + (Number(it.qty) || 0); }));
  const items = (src.items || []).map((it) => {
    const k = key(it);
    const left = Math.max(0, (Number(it.qty) || 0) - (sent[k] || 0));
    sent[k] = Math.max(0, (sent[k] || 0) - (Number(it.qty) || 0)); // รายการชื่อซ้ำหลายบรรทัด — หักทีละบรรทัด
    return { ...it, qty: left };
  }).filter((it) => it.qty > 0);
  if (!items.length) return res.status(409).json({ message: "ออกใบส่งของครบทุกรายการตามใบเสนอราคาแล้ว" });
  const doc = new SalesDoc({
    docType: "delivery_note", status: "draft", source: "system", createdBy: actor(req), salesperson: src.salesperson?.name ? src.salesperson : actor(req),
    customer: src.customer, projectName: src.projectName, jobTitle: src.jobTitle || "", reference: src.reference, eventId: src.eventId || null, jobNo: src.jobNo || "",
    refDoc: { docId: src._id, docType: src.docType, docNumber: src.docNumber },
    notes: src.notes, creditTermDays: 0, issueDate: new Date(),
    delivery: { shipTo: src.customer?.address || "", hidePrices: false },
  });
  applyBody(doc, { ...doc.toObject(), items, discount: src.discount, discountType: src.discountType, vatMode: src.vatMode, vatRate: src.vatRate, whtRate: 0, creditTermDays: 0, dueDate: null });
  await applySeller(doc, src.seller?.companyId || null);
  pushLog(doc, req, "created", `ใบส่งของ${prev.length ? ` ครั้งที่ ${prev.length + 1}` : ""} จาก ${src.docNumber}`);
  await doc.save();
  res.status(201).json({ doc });
}

const SPLIT_TO = ["invoice", "tax_invoice", "cash_sale"];
const SPLIT_EPS = 0.05; // เศษสตางค์จากการปัด VAT — ถือว่าแบ่งครบ
async function convertSplit(req, res, src, to) {
  if (src.docType !== "quotation" || !SPLIT_TO.includes(to)) return res.status(400).json({ message: "แบ่งจ่ายได้เฉพาะจากใบเสนอราคา" });
  const full = await SalesDoc.findOne({ "refDoc.docId": src._id, docType: { $in: SPLIT_TO }, status: { $ne: "cancelled" }, "installment.no": { $not: { $gt: 0 } } }).select("docType docNumber status").lean();
  if (full) {
    return res.status(409).json({ message: full.status === "draft"
      ? `มีร่าง${TYPES[full.docType]?.label || "เอกสาร"} (แบบเต็มใบ) ที่สร้างจากใบเสนอราคานี้ค้างอยู่ — ลบร่างนั้นก่อนจึงแบ่งจ่ายได้`
      : `ออก${TYPES[full.docType]?.label || "เอกสาร"} ${full.docNumber || ""} เต็มใบไปแล้ว — แบ่งจ่ายไม่ได้ (ต้องการแบ่งจ่าย ให้ยกเลิกใบนั้นก่อน)`, doc: docRef(full) });
  }
  const totalAll = round2(src.amounts?.total || 0);
  if (!(totalAll > 0)) return res.status(409).json({ message: "ใบเสนอราคานี้ไม่มียอดเงิน" });
  const kids = await SalesDoc.find({ "refDoc.docId": src._id, status: { $ne: "cancelled" }, "installment.no": { $gt: 0 } }).select("installment amounts.total").lean();
  const reserved = round2(kids.reduce((t, k) => t + (Number(k.amounts?.total) || 0), 0));
  const remaining = round2(totalAll - reserved);
  if (remaining <= SPLIT_EPS) return res.status(409).json({ message: "แบ่งจ่ายครบยอดใบเสนอราคาแล้ว" });
  const sp = req.body.split || {};
  const value = Number(sp.value);
  if (!(value > 0)) return res.status(400).json({ message: "ระบุยอดงวดนี้" });
  let amount = sp.mode === "percent" ? round2(totalAll * value / 100) : round2(value);
  if (amount > remaining + SPLIT_EPS) return res.status(400).json({ message: `ยอดงวดนี้เกินยอดคงเหลือ (เหลือ ${remaining.toLocaleString("th-TH", { minimumFractionDigits: 2 })} บาท)` });
  if (remaining - amount <= SPLIT_EPS) amount = remaining; // งวดสุดท้าย = เก็บเศษให้ครบพอดี
  const percent = round2((amount / totalAll) * 100);
  const no = kids.reduce((m, k) => Math.max(m, k.installment?.no || 0), 0) + 1;
  const vatMode = src.vatMode || "exclusive";
  const rate = vatMode === "none" ? 0 : Number(src.vatRate ?? 7) || 0;
  const unitPrice = vatMode === "exclusive" && rate ? round2(amount / (1 + rate / 100)) : amount;
  const label = clean(sp.label, 120) || `งวดที่ ${no}`;
  const doc = new SalesDoc({
    docType: to, status: "draft", source: "system", createdBy: actor(req), salesperson: src.salesperson?.name ? src.salesperson : actor(req),
    customer: src.customer, projectName: src.projectName, jobTitle: src.jobTitle || "", reference: src.reference, eventId: src.eventId || null, jobNo: src.jobNo || "",
    refDoc: { docId: src._id, docType: src.docType, docNumber: src.docNumber },
    notes: src.notes, paymentInfo: src.paymentInfo, creditTermDays: to === "cash_sale" ? 0 : src.creditTermDays,
    issueDate: new Date(),
    installment: { no, percent, amount, of: totalAll },
    ...(to === "invoice" && sp.withTax ? { pairTax: true } : {}), // 🧾 งวดนี้ออกใบวางบิล + ใบกำกับภาษีพร้อมกัน
  });
  const items = [{ description: label, detail: `${percent.toLocaleString("th-TH", { maximumFractionDigits: 2 })}% ของมูลค่าตามใบเสนอราคาเลขที่ ${src.docNumber}`, qty: 1, unit: "งวด", unitPrice, discount: 0 }];
  applyBody(doc, { ...doc.toObject(), items, discount: 0, discountType: "amount", vatMode, vatRate: src.vatRate, whtRate: src.whtRate, creditTermDays: doc.creditTermDays });
  if (["invoice", "tax_invoice"].includes(to) && doc.creditTermDays) doc.dueDate = addDays(doc.issueDate, doc.creditTermDays);
  await applySeller(doc, src.seller?.companyId || null);
  pushLog(doc, req, "created", `แบ่งจ่ายงวดที่ ${no} (${percent}%) จาก ${src.docNumber}`);
  await doc.save();
  res.status(201).json({ doc, split: { no, amount: doc.amounts?.total, remaining: round2(remaining - (doc.amounts?.total || 0)) } });
}

/** ลงนามอิเล็กทรอนิกส์ (ช่องผู้ออกเอกสาร) / ถอนลายเซ็น — 🔒 ผนึกได้เฉพาะลายเซ็นของผู้กดเอง */
router.post("/:id/sign", verifyToken, async (req, res) => {
  try {
    const doc = await SalesDoc.findById(req.params.id);
    if (!doc) return res.status(404).json({ message: "ไม่พบเอกสาร" });
    if (!canTouch(req, doc)) return res.status(403).json({ message: "ไม่มีสิทธิ์" });
    if (doc.source === "external") return res.status(409).json({ message: "เอกสารภายนอกลงนามในระบบไม่ได้" });
    if (["draft", "cancelled"].includes(doc.status)) return res.status(409).json({ message: "ลงนามได้เฉพาะเอกสารที่ออกแล้ว" });
    if (req.body?.action === "unsign") {
      if (!doc.signature?.hash) return res.status(409).json({ message: "เอกสารนี้ยังไม่ได้ลงนาม" });
      if (doc.signature.userId !== String(req.userId) && !canManage(req)) return res.status(403).json({ message: "ถอนได้เฉพาะผู้ลงนามเอง" });
      pushLog(doc, req, "unsigned", doc.signature.name || "");
      doc.signature = undefined;
    } else {
      const ok = await signDoc(doc, req);
      if (!ok) return res.status(409).json({ message: "ยังไม่ได้ตั้งลายเซ็นอิเล็กทรอนิกส์ — ตั้งได้ที่ ตั้งค่า > ลายเซ็น" });
    }
    await doc.save();
    res.json({ doc: await out(doc) });
  } catch (err) {
    console.error("❌ ลงนามเอกสารขายไม่สำเร็จ:", err);
    res.status(500).json({ message: "ลงนามไม่สำเร็จ" });
  }
});

/**
 * 💰 (11 ธ.ค. 2569 ผู้ใช้: "ถ้าใบเสร็จยังไม่บันทึกเก็บเงิน ใบกำกับภาษีก็ต้องเป็นสถานะ รอเก็บเงิน")
 *    บันทึกว่ารับเงินของใบเสร็จแล้ว — "รอเก็บเงิน" → "เก็บเงินแล้ว" แล้วอัปเดตใบกำกับ/ใบวางบิลต้นทาง
 *    body: { paidAt, method, bank, chequeNo } · ข้อมูลการชำระแก้ได้แม้ใบล็อก (ไม่กระทบยอด/เลขที่)
 */
router.post("/:id/collect", verifyToken, async (req, res) => {
  try {
    const doc = await SalesDoc.findById(req.params.id);
    if (!doc) return res.status(404).json({ message: "ไม่พบเอกสาร" });
    if (!canTouch(req, doc)) return res.status(403).json({ message: "ไม่มีสิทธิ์" });
    if (doc.docType !== "receipt" || doc.status !== "collecting") return res.status(409).json({ message: "ใบนี้ไม่ได้อยู่ในสถานะรอเก็บเงิน" });
    const b = req.body || {};
    const paidAt = dateOr(b.paidAt, null);
    if (!paidAt) return res.status(400).json({ message: "ระบุวันที่รับเงิน" });
    doc.payment = { method: clean(b.method, 80) || doc.payment?.method || "", paidAt, bank: clean(b.bank, 120), chequeNo: clean(b.chequeNo, 60) };
    doc.status = "issued";
    pushLog(doc, req, "collected", [doc.payment.method, doc.payment.bank, doc.payment.chequeNo].filter(Boolean).join(" · "));
    await doc.save();
    await svc.refreshLinks(doc);
    res.json({ doc: await out(doc) });
  } catch (err) {
    console.error("❌ บันทึกเก็บเงินไม่สำเร็จ:", err);
    res.status(500).json({ message: "บันทึกเก็บเงินไม่สำเร็จ" });
  }
});

router.post("/:id/cancel", verifyToken, async (req, res) => {
  try {
    const doc = await SalesDoc.findById(req.params.id);
    if (!doc) return res.status(404).json({ message: "ไม่พบเอกสาร" });
    if (!canTouch(req, doc)) return res.status(403).json({ message: "ไม่มีสิทธิ์" });
    if (doc.status === "cancelled") return res.status(409).json({ message: "ยกเลิกไปแล้ว" });
    if (doc.status === "draft") return res.status(409).json({ message: "ร่างยังไม่มีเลขที่ — ลบได้เลย" });
    if ((doc.docType === "receipt" || svc.BILL_TYPES.includes(doc.docType)) && await boxOwner(doc)) {
      return res.status(409).json({ message: "เอกสารนี้ออกจากบิลของงาน — ยกเลิกที่กล่องวางบิล/รับเงินของงาน" });
    }
    // 🔗 (10 ธ.ค. 2569) เดิมเช็คแค่ใบเสร็จ/ลดหนี้/เพิ่มหนี้ — ยกเลิกใบเสนอราคาที่ออกใบวางบิลไปแล้วได้ (สายเอกสารขาด) → เช็คทุกชนิด
    const kid = await svc.liveChild(doc._id);
    if (kid) return res.status(409).json({ message: `มี${TYPES[kid.docType]?.label || "เอกสาร"} ${kid.docNumber} ออกต่อจากใบนี้ — ยกเลิกใบนั้นก่อน`, doc: docRef(kid) });
    // 🧾 บิลที่อยู่ในใบเสร็จรวม · 💵 ใบมัดจำที่ถูกหักไปแล้ว — ยกเลิกใบที่อ้างถึงก่อน
    const inRe = await SalesDoc.findOne({ "billOf.docId": doc._id, docType: "receipt", status: { $nin: ["draft", "cancelled"] } }).select("docType docNumber status").lean();
    if (inRe) return res.status(409).json({ message: `ใบนี้รับชำระในใบเสร็จรวม ${inRe.docNumber} — ยกเลิกใบเสร็จนั้นก่อน`, doc: docRef(inRe) });
    if (doc.isDeposit) {
      const user = await SalesDoc.findOne({ "deposit.docId": doc._id, status: { $nin: ["draft", "cancelled"] } }).select("docType docNumber status").lean();
      if (user) return res.status(409).json({ message: `เงินมัดจำใบนี้ถูกหักใน ${TYPES[user.docType]?.label || "เอกสาร"} ${user.docNumber} แล้ว — ยกเลิกใบนั้นก่อน`, doc: docRef(user) });
    }
    doc.status = "cancelled";
    doc.cancelledAt = new Date();
    doc.cancelReason = clean(req.body.reason, 300);
    // 📦 ใบกำกับภาษี / ขายเงินสด ที่ตัดสต๊อกไว้ → คืนยอดเข้าคลังตามที่ตัดจริง
    await stock.returnSaleStock(doc, actor(req));
    pushLog(doc, req, "cancelled", doc.cancelReason);
    await doc.save();
    await ML.record(req, { ...moneyRef(doc), action: "cancelled", reason: doc.cancelReason, changes: [{ label: "รวมทั้งสิ้น", from: ML.FORMAT.money0(doc.amounts?.total), to: "(ยกเลิก)" }] });
    await svc.refreshLinks(doc);
    res.json({ doc: await out(doc) });
  } catch (err) {
    console.error("❌ ยกเลิกเอกสารขายไม่สำเร็จ:", err);
    res.status(500).json({ message: "ยกเลิกไม่สำเร็จ" });
  }
});

router.delete("/:id", verifyToken, async (req, res) => {
  try {
    const doc = await SalesDoc.findById(req.params.id);
    if (!doc) return res.status(404).json({ message: "ไม่พบเอกสาร" });
    if (!canTouch(req, doc)) return res.status(403).json({ message: "ไม่มีสิทธิ์" });
    if (doc.status !== "draft") return res.status(409).json({ message: "ลบได้เฉพาะร่าง — เอกสารที่ออกแล้วใช้ยกเลิก" });
    await doc.deleteOne();
    res.json({ ok: true });
  } catch (err) {
    console.error("❌ ลบร่างไม่สำเร็จ:", err);
    res.status(500).json({ message: "ลบไม่สำเร็จ" });
  }
});

module.exports = router;
module.exports.SALES_DOC_TYPES = TYPES;

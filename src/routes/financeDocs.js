/**
 * financeDocs — ออกเอกสารการเงินจาก "บิลของงาน" + รายงานลูกหนี้ (เฟส 3 วงจรรับเงิน · 10 ธ.ค. 2569)
 *
 * ✅ ผู้ใช้สั่ง: "ยังคงให้เอาเอกสารภายนอกมาบันทึกได้แบบเดิมก่อน ให้ทำเป็น 2 รูปแบบแทน"
 *    • แบบเดิม — เลขที่/ไฟล์จากโปรแกรมบัญชีเดิม ในกล่อง "วางบิล / รับเงิน" (routes/calendarEvent/billing.js ไม่เปลี่ยน)
 *    • แบบใหม่ — ไฟล์นี้: ออกใบแจ้งหนี้/ใบกำกับภาษี/ใบเสร็จ จากยอดบิลของงาน → เป็นเอกสารในเมนู "เอกสารขาย" (SalesDoc)
 *
 *   POST /api/finance-docs/invoice      ออกใบแจ้งหนี้ (invoice) / ใบกำกับภาษี (tax_invoice) ของงาน
 *   POST /api/finance-docs/receipt      ออกใบเสร็จของ "การรับเงิน 1 ครั้ง" ในบิลของงาน
 *   POST /api/finance-docs/:id/cancel   ยกเลิก + ปลดออกจากบิล/การรับเงิน
 *   GET  /api/finance-docs/ar           ลูกหนี้ค้างชำระแยกตามอายุหนี้ (บิลของงาน + ใบแจ้งหนี้ที่ไม่ได้ผูกงาน)
 *   GET  /api/finance-docs/:id          เอกสาร (สำหรับพิมพ์)
 * ⚠️ ยอดมาจากบิลที่ server คำนวณแล้วเท่านั้น
 */
const express = require("express");
const mongoose = require("../db");
const verifyToken = require("../middleware/auth");
const { can } = require("../config/roles");
const CalendarEvent = require("../models/Events");
const Customer = require("../models/Customer");
const SalesDoc = require("../models/SalesDoc");
const { round2 } = require("../utils/billing");
const { buildAging } = require("../utils/arAging");
const registry = require("../services/customerRegistry");
const svc = require("../services/salesDocService");
const ML = require("../services/moneyLog");

const router = express.Router();
const INVOICE_KINDS = ["invoice", "tax_invoice"];
const clean = (v) => String(v ?? "").trim();
const actorName = (u) => [u?.fname, u?.lname].filter(Boolean).join(" ") || u?.username || "";
const actor = (req) => ({ userId: String(req.userId || ""), name: actorName(req.user) });

// 🔁 (19 ธ.ค. 2569 "ชื่อซ้ำแล้วระบบงง") ใช้ตัวเช็คกลางตัวเดียวกับงาน — จับคู่คนด้วยรหัสก่อน (utils/personMatch.js)
const { isJobParticipant, isMyResponsibility } = require("./calendarEvent/shared");
const canFinanceEvent = (req, event) => can(req.user, "editFinance") || isJobParticipant(event, req.userId, req.user?.fname);

async function customerOf(event, override = {}) {
  let c = null;
  if (event.customerId) c = await Customer.findById(event.customerId).lean();
  if (!c) { const hit = await registry.resolve(event.company, event.site); if (hit) c = await Customer.findById(hit.customer._id).lean(); }
  return {
    customerId: c?._id || null,
    name: clean(override.name) || c?.cCompany || event.company || event.site || "",
    branch: clean(override.branch) || "สำนักงานใหญ่",
    taxId: clean(override.taxId) || c?.tax || "",
    address: clean(override.address) || c?.address || "",
    contact: c?.cName || event.contactName || "",
    tel: c?.tel || event.contactTel || "",
    email: c?.cEmail || "",
  };
}

const jobLine = (event) => {
  const round = event.visitCount > 1 && event.time ? ` ครั้งที่ ${event.time}/${event.visitCount}` : "";
  return [[event.title, event.system].filter(Boolean).join(" "), event.site ? `โครงการ ${event.site}` : ""].filter(Boolean).join(" — ") + round || "ค่าบริการ";
};

// ── รายงานลูกหนี้ (ต้องมาก่อน /:id) ──────────────────────────────────────────
router.get("/ar", verifyToken, async (req, res) => {
  try {
    if (!can(req.user, "viewFinance")) return res.status(403).json({ message: "ไม่มีสิทธิ์ดูข้อมูลการเงิน" });
    const events = await CalendarEvent.find({ "billing.invoicedAt": { $ne: null } })
      .select("billing.invoiceNo billing.invoiceSource billing.invoicedAt billing.dueAt billing.netAmount billing.amountBeforeVat billing.vatAmount billing.payments.amount company site title system jobNo customerId userId resPerson team responsiblePersonId responsiblePerson teamMembers")
      .lean();
    const all = can(req.user, "editFinance") || can(req.user, "viewAllJobs");
    // 🔁 (23 ธ.ค. 2569 ผู้ใช้: "หน้าของช่างให้เห็นแค่ของตัวเองรับผิดชอบ") เดิมเห็นทุกงานที่มีชื่ออยู่ (รวมงานที่แค่เป็นลูกทีม)
    const scoped = all ? events : events.filter((e) => isMyResponsibility(e, req.userId, req.user?.fname));
    // ✅ ใบแจ้งหนี้/ใบกำกับภาษีจากเมนูเอกสารขายที่ไม่ได้ผูกงาน — นับเป็นลูกหนี้ด้วย (ยอดรับ = ใบเสร็จ + ใบลดหนี้ที่อ้างถึง)
    let docRows = [];
    if (all) {
      // 🔗 (11 ธ.ค. 2569) ใบที่ผูกงาน — นับที่บิลของงานแทน ถ้างานนั้นมีบิลแล้ว (บิลที่กรอกเอง / ออกจากกล่องบิล / สะท้อนจากเอกสารขาย)
      //    ใบวางบิลที่ออกใบกำกับภาษีต่อแล้ว = หนี้ก้อนเดียวกัน นับที่ใบกำกับภาษีใบเดียว (กันยอดซ้อน)
      const open = await SalesDoc.find({ docType: { $in: INVOICE_KINDS }, status: { $in: ["issued", "sent", "partial", "collecting"] }, "billOf.0": { $exists: false } }).lean(); // ใบวางบิลรวม = สรุปบิลเดิม ไม่ใช่หนี้ใหม่
      const evIds = [...new Set(open.map((b) => b.eventId && String(b.eventId)).filter(Boolean))];
      const billed = new Set(evIds.length ? (await CalendarEvent.find({ _id: { $in: evIds }, "billing.invoicedAt": { $ne: null } }).select("_id").lean()).map((e) => String(e._id)) : []);
      const blIds = open.filter((b) => b.docType === "invoice").map((b) => b._id);
      const taxed = new Set(blIds.length ? (await SalesDoc.find({ "refDoc.docId": { $in: blIds }, docType: "tax_invoice", status: { $nin: ["draft", "cancelled"] } }).select("refDoc.docId").lean()).map((k) => String(k.refDoc.docId)) : []);
      const bills = open.filter((b) => !(b.eventId && billed.has(String(b.eventId))) && !taxed.has(String(b._id)));
      const related = bills.length // ใบเสร็จรอเก็บเงิน = เงินยังไม่เข้า · 🧾 ใบเสร็จรวม = ตัดตามยอดที่จัดสรรให้แต่ละบิล
        ? (await SalesDoc.find({ "refDoc.docId": { $in: bills.map((b) => b._id) }, status: { $nin: ["draft", "cancelled", "collecting"] }, "billOf.0": { $exists: false } }).select("docType amounts refDoc").lean())
          .concat(await svc.combinedRows(bills.map((b) => b._id), { $nin: ["draft", "cancelled", "collecting"] }))
        : [];
      docRows = bills.map((b) => {
        const rel = related.filter((r) => String(r.refDoc.docId) === String(b._id));
        const sum = (t) => rel.filter((r) => r.docType === t).reduce((s, r) => s + (Number(r.amounts?.net) || 0), 0);
        const net = (Number(b.amounts?.net) || 0) + sum("debit_note");
        // ก่อน VAT ของใบ + ใบเพิ่มหนี้ (คู่กับ net)
        const debit = (k) => rel.filter((r) => r.docType === "debit_note").reduce((t, r) => t + (Number(r.amounts?.[k]) || 0), 0);
        return {
          _id: b._id, company: b.customer?.name, site: b.projectName, title: svc.TYPES[b.docType].label, jobNo: b.jobNo, customerId: b.customer?.customerId,
          responsiblePerson: b.salesperson?.name || "", responsiblePersonId: b.salesperson?.userId || "", // ใบที่ไม่ผูกงาน = พนักงานขายบนเอกสาร
          billing: { invoiceNo: b.docNumber, invoiceSource: b.source === "external" ? "external" : "system", invoicedAt: b.issueDate, dueAt: b.dueDate || b.issueDate, netAmount: net, amountBeforeVat: (Number(b.amounts?.beforeVat) || 0) + debit("beforeVat"), vatAmount: (Number(b.amounts?.vat) || 0) + debit("vat"), payments: [{ amount: sum("receipt") + sum("credit_note") }] },
          salesDocId: String(b._id),
        };
      });
    }
    const out = buildAging([...scoped, ...docRows], new Date());
    res.json(out);
  } catch (err) {
    console.error("❌ รายงานลูกหนี้ไม่สำเร็จ:", err);
    res.status(500).json({ message: "โหลดรายงานลูกหนี้ไม่สำเร็จ" });
  }
});

// ── ใบแจ้งหนี้ / ใบกำกับภาษี จากบิลของงาน ────────────────────────────────────
router.post("/invoice", verifyToken, async (req, res) => {
  try {
    const kind = INVOICE_KINDS.includes(req.body.kind) ? req.body.kind : "invoice";
    const eventId = clean(req.body.eventId);
    if (!mongoose.isValidObjectId(eventId)) return res.status(400).json({ message: "ไม่พบงาน" });
    const event = await CalendarEvent.findById(eventId);
    if (!event) return res.status(404).json({ message: "ไม่พบงานนี้" });
    if (!canFinanceEvent(req, event)) return res.status(403).json({ message: "ออกเอกสารการเงินได้เฉพาะงานที่คุณเกี่ยวข้องเท่านั้น" });
    const b = event.billing || {};
    if (b.linkedChain) return res.status(409).json({ message: `งานนี้มีใบวางบิลจากเอกสารขายแล้ว (เลขที่ ${b.invoiceNo}) — ไม่ต้องออกซ้ำ` });
    if (!b.invoicedAt) return res.status(409).json({ message: "บันทึกการวางบิล (ยอดเงิน/วันที่) ก่อน แล้วจึงออกใบแจ้งหนี้ในระบบ" });
    if (!(Number(b.amountBeforeVat) > 0)) return res.status(409).json({ message: "ยอดก่อนภาษีของบิลต้องมากกว่า 0" });
    const active = b.invoiceDocId ? await SalesDoc.findById(b.invoiceDocId) : null;
    if (active && active.status !== "cancelled") return res.status(409).json({ message: `งานนี้ออก${svc.TYPES[active.docType].label}ในระบบไปแล้ว (เลขที่ ${active.docNumber}) — ยกเลิกใบเดิมก่อนถ้าต้องออกใหม่` });

    if (kind === "tax_invoice" && !(Number(b.vatRate) > 0)) return res.status(409).json({ message: svc.NO_VAT_TAX });
    const customer = await customerOf(event, req.body.buyer || {});
    if (kind === "tax_invoice" && !customer.address) return res.status(400).json({ message: "ใบกำกับภาษีต้องมีที่อยู่ลูกค้า — กรอกในกล่องออกเอกสาร หรือในทะเบียนลูกค้า" });
    const calc = svc.computeSalesDoc({ items: [{ description: jobLine(event), qty: 1, unitPrice: round2(b.amountBeforeVat) }], vatMode: Number(b.vatRate) ? "exclusive" : "none", vatRate: Number(b.vatRate) || 0, whtRate: Number(b.whtRate) || 0 });
    const issueDate = new Date(b.invoicedAt);
    const doc = new SalesDoc({
      docType: kind, status: "issued", source: "system", issueDate, creditTermDays: b.creditTermDays || 0, dueDate: b.dueAt || null,
      customer, projectName: event.site || "", jobTitle: event.title || "", reference: event.contractNo || event.intakeDocNo || "", eventId: event._id, jobNo: event.jobNo || "",
      items: calc.items, discount: 0, vatMode: calc.vatMode, vatRate: calc.vatRate, whtRate: calc.whtRate, amounts: calc.amounts,
      notes: clean(req.body.note).slice(0, 1000), createdBy: actor(req), salesperson: actor(req), issuedBy: actor(req), issuedAt: new Date(),
      seller: await svc.sellerSnapshot(),
    });
    const regErr = await svc.vatRegBlock(doc); // บริษัทหลักไม่ได้จด VAT → ออกเอกสารมี VAT ไม่ได้
    if (regErr) return res.status(409).json({ message: regErr });
    doc.docNumber = await svc.nextNumber(kind, issueDate);
    doc.log = [{ at: new Date(), by: actorName(req.user), action: "issued", detail: `จากบิลของงาน ${event.jobNo || ""}`.trim() }];
    await doc.save();
    event.billing.invoiceNo = doc.docNumber;
    event.billing.invoiceSource = "system";
    event.billing.invoiceDocId = doc._id;
    event.billing.invoiceDocType = kind;
    event.activityLog = event.activityLog || [];
    event.activityLog.push({ action: "invoice_issued", detail: `ออก${svc.TYPES[kind].label}ในระบบ เลขที่ ${doc.docNumber} ยอด ${calc.amounts.net.toLocaleString("th-TH")} บาท`, userId: String(req.userId || ""), userName: actorName(req.user), timestamp: new Date() });
    await event.save();
    res.status(201).json({ doc, event: event.toObject() });
  } catch (err) {
    console.error("❌ ออกใบแจ้งหนี้ไม่สำเร็จ:", err);
    res.status(500).json({ message: "ออกใบแจ้งหนี้ไม่สำเร็จ" });
  }
});

// ── ใบเสร็จของการรับเงินในบิลของงาน ─────────────────────────────────────────
router.post("/receipt", verifyToken, async (req, res) => {
  try {
    const eventId = clean(req.body.eventId);
    if (!mongoose.isValidObjectId(eventId)) return res.status(400).json({ message: "ไม่พบงาน" });
    const event = await CalendarEvent.findById(eventId);
    if (!event) return res.status(404).json({ message: "ไม่พบงานนี้" });
    if (!canFinanceEvent(req, event)) return res.status(403).json({ message: "ออกเอกสารการเงินได้เฉพาะงานที่คุณเกี่ยวข้องเท่านั้น" });
    const payment = (event.billing?.payments || []).id(clean(req.body.paymentId));
    if (!payment) return res.status(404).json({ message: "ไม่พบรายการรับเงินนี้" });
    if (payment.receiptDocId) {
      const prev = await SalesDoc.findById(payment.receiptDocId).lean();
      if (prev && prev.status !== "cancelled") return res.status(409).json({ message: `การรับเงินนี้ออกใบเสร็จไปแล้ว (เลขที่ ${prev.docNumber})` });
    }
    const b = event.billing;
    // ใบเสร็จ = ยอดที่รับจริง (หลังหัก ณ ที่จ่าย) → ถอดกลับเป็นมูลค่าก่อนภาษีตามสัดส่วนของบิล ให้ยอดสุทธิตรงกับเงินที่รับ
    const ratio = (Number(b.amountBeforeVat) || 0) / (Number(b.netAmount) || 1);
    const calc = svc.computeSalesDoc({
      items: [{ description: `รับชำระ${b.invoiceNo ? `ตามใบแจ้งหนี้เลขที่ ${b.invoiceNo}` : "ค่าบริการ"} — ${jobLine(event)}`, qty: 1, unitPrice: round2(payment.amount * ratio) }],
      vatMode: Number(b.vatRate) ? "exclusive" : "none", vatRate: Number(b.vatRate) || 0, whtRate: Number(b.whtRate) || 0,
    });
    const linked = b.invoiceDocId ? await SalesDoc.findById(b.invoiceDocId).select("docType docNumber status").lean() : null;
    const doc = new SalesDoc({
      docType: "receipt", status: "issued", source: "system", issueDate: payment.paidAt || new Date(),
      customer: await customerOf(event, req.body.buyer || {}), projectName: event.site || "", jobTitle: event.title || "", reference: b.invoiceNo || "", eventId: event._id, jobNo: event.jobNo || "",
      paymentId: String(payment._id),
      refDoc: linked && linked.status !== "cancelled" ? { docId: linked._id, docType: linked.docType, docNumber: linked.docNumber } : { docId: null, docType: "", docNumber: "" },
      items: calc.items, vatMode: calc.vatMode, vatRate: calc.vatRate, whtRate: calc.whtRate, amounts: { ...calc.amounts, net: round2(payment.amount) },
      payment: { method: payment.method || "", paidAt: payment.paidAt, bank: "", chequeNo: "" },
      notes: clean(req.body.note).slice(0, 1000), createdBy: actor(req), salesperson: actor(req), issuedBy: actor(req), issuedAt: new Date(),
      seller: await svc.sellerSnapshot(),
    });
    doc.docNumber = await svc.nextNumber("receipt", doc.issueDate);
    doc.log = [{ at: new Date(), by: actorName(req.user), action: "issued", detail: `จากการรับเงินของงาน ${event.jobNo || ""}`.trim() }];
    await doc.save();
    payment.receiptNo = doc.docNumber;
    payment.receiptDocId = doc._id;
    event.activityLog = event.activityLog || [];
    event.activityLog.push({ action: "receipt_issued", detail: `ออกใบเสร็จในระบบ เลขที่ ${doc.docNumber} ยอด ${round2(payment.amount).toLocaleString("th-TH")} บาท`, userId: String(req.userId || ""), userName: actorName(req.user), timestamp: new Date() });
    await event.save();
    res.status(201).json({ doc, event: event.toObject() });
  } catch (err) {
    console.error("❌ ออกใบเสร็จไม่สำเร็จ:", err);
    res.status(500).json({ message: "ออกใบเสร็จไม่สำเร็จ" });
  }
});

router.post("/:id/cancel", verifyToken, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: "ไม่พบเอกสาร" });
    const doc = await SalesDoc.findById(req.params.id);
    if (!doc) return res.status(404).json({ message: "ไม่พบเอกสาร" });
    if (doc.status === "cancelled") return res.status(409).json({ message: "ใบนี้ถูกยกเลิกไปแล้ว" });
    const event = doc.eventId ? await CalendarEvent.findById(doc.eventId) : null;
    const owner = doc.issuedBy?.userId === String(req.userId || "");
    if (!can(req.user, "editFinance") && !(owner && event && canFinanceEvent(req, event))) return res.status(403).json({ message: "ยกเลิกได้เฉพาะผู้ออกใบ หรือผู้มีสิทธิ์แก้ไขข้อมูลการเงิน" });
    const reason = clean(req.body.reason).slice(0, 300);
    doc.status = "cancelled";
    doc.cancelledAt = new Date();
    doc.cancelReason = reason;
    doc.log = [...(doc.log || []), { at: new Date(), by: actorName(req.user), action: "cancelled", detail: reason }];
    await doc.save();
    await ML.record(req, {
      kind: "salesDoc", action: "cancelled", refId: doc._id, refLabel: [svc.TYPES[doc.docType]?.label, doc.docNumber, doc.customer?.name].filter(Boolean).join(" · "),
      url: `/sales-docs/${String(doc.docType).replace(/_/g, "-")}/${doc._id}`, reason, changes: [{ label: "รวมทั้งสิ้น", from: ML.FORMAT.money0(doc.amounts?.total), to: "(ยกเลิก)" }],
    });
    if (event?.billing) {
      if (String(event.billing.invoiceDocId || "") === String(doc._id)) {
        event.billing.invoiceDocId = null;
        event.billing.invoiceDocType = "";
        event.billing.invoiceSource = "";
        if (event.billing.invoiceNo === doc.docNumber) event.billing.invoiceNo = "";
      }
      (event.billing.payments || []).forEach((p) => {
        if (String(p.receiptDocId || "") !== String(doc._id)) return;
        p.receiptDocId = null;
        if (p.receiptNo === doc.docNumber) p.receiptNo = "";
      });
      event.activityLog = event.activityLog || [];
      event.activityLog.push({ action: "finance_doc_cancelled", detail: `ยกเลิก${svc.TYPES[doc.docType].label} เลขที่ ${doc.docNumber}${reason ? ` (${reason})` : ""}`, userId: String(req.userId || ""), userName: actorName(req.user), timestamp: new Date() });
      await event.save();
    }
    res.json({ doc, event: event ? event.toObject() : null });
  } catch (err) {
    console.error("❌ ยกเลิกเอกสารการเงินไม่สำเร็จ:", err);
    res.status(500).json({ message: "ยกเลิกเอกสารไม่สำเร็จ" });
  }
});

router.get("/:id", verifyToken, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: "ไม่พบเอกสาร" });
    const doc = await SalesDoc.findById(req.params.id).lean();
    if (!doc) return res.status(404).json({ message: "ไม่พบเอกสาร" });
    if (!can(req.user, "editFinance") && !can(req.user, "viewAllJobs")) {
      const event = doc.eventId ? await CalendarEvent.findById(doc.eventId).select("userId resPerson team responsiblePersonId responsiblePerson teamMembers").lean() : null;
      if (!event || !isJobParticipant(event, req.userId, req.user?.fname)) return res.status(403).json({ message: "ไม่มีสิทธิ์ดูเอกสารนี้" });
    }
    res.json({ doc });
  } catch (err) {
    console.error("❌ โหลดเอกสารการเงินไม่สำเร็จ:", err);
    res.status(500).json({ message: "โหลดเอกสารไม่สำเร็จ" });
  }
});

module.exports = router;

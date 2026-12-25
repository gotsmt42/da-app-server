/**
 * jobLinkSync — เชื่อม "งาน" (CalendarEvent) กับ "เอกสารขาย" (SalesDoc.eventId)
 *
 * ✅ ผู้ใช้สั่ง (11 ธ.ค. 2569): "ให้สามารถเชื่อมโยงกับเอกสารขายจริง โดยที่อันเดิมเป็นการอัพจากภายนอกเข้ามา
 *    และอยากให้มีการเชื่อมโยงกับภายในที่พึ่งทำมา แต่ยังคงอัพภายนอกได้แบบเดิม ให้มันสอดคล้อง"
 *
 * ต้นฉบับคือเอกสารขายเสมอ — ไฟล์นี้ "สะท้อน" เอกสารเข้าไปในงาน (ไม่เคยแก้ยอดของเอกสาร):
 *   1. salesDocLinks   — รายการเอกสารทุกใบที่ผูกงาน (ทุกวันของงานเดียวกัน) สำหรับแสดงในงาน/หน้าการเงิน
 *   2. ติดตามใบเสนอราคา — มีใบเสนอราคาในระบบที่ออกแล้ว → เลขที่/มูลค่า/วันที่/ยืนราคา ตามใบจริง
 *      ใบอนุมัติ/ปฏิเสธ → ผลของงานตาม · ผลที่ระบบตั้งให้ (by "เอกสารขาย") ย้อนกลับได้เมื่อใบเปลี่ยนสถานะ
 *   3. วางบิล/รับเงิน  — ใบวางบิล/ใบกำกับภาษี/ขายเงินสดที่ผูกงาน → บิลของงาน (billing.linkedChain)
 *      ใบเสร็จ/ใบลดหนี้ → รายการรับเงิน (synced) · ไม่แตะบิลที่กรอกเองแบบภายนอก หรือที่ออกจากกล่องบิล
 *   ⚠️ ใบวางบิลที่ออกใบกำกับภาษีต่อแล้ว ไม่นับซ้ำ (หนี้ก้อนเดียวกัน — นับที่ใบกำกับภาษี)
 *
 * เรียก schedule(eventId) หลังเอกสารเปลี่ยน (hook post-save ของ SalesDoc) — รวมคำขอที่มาติดๆ กันเป็นครั้งเดียว
 * เรียก sync(eventId) ตรงๆ เมื่อหน้าเว็บต้องเห็นผลทันที (ผูก/ย้ายงาน)
 */
const CalendarEvent = require("../models/Events");
const SalesDoc = require("../models/SalesDoc");
const { round2 } = require("../utils/salesDocCalc");

const SYNC_BY = "เอกสารขาย";
const LIVE = { $nin: ["draft", "cancelled"] };
const BILLS = ["invoice", "tax_invoice", "cash_sale"];
const OPEN_QT = ["issued", "sent"];
const t = (d) => (d ? new Date(d).getTime() : 0);
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const idStr = (v) => (v ? String(v) : "");
const dayOf = (d) => (d ? new Date(d).toISOString() : null);

async function groupRows(eventId) {
  const ev = await CalendarEvent.findById(eventId).select("_id jobGroupId").lean();
  if (!ev) return [];
  const filter = ev.jobGroupId ? { jobGroupId: ev.jobGroupId } : { _id: ev._id };
  return CalendarEvent.find(filter)
    .select("_id jobGroupId jobNo quotationStatus quotationLinked quotationFiles quotationNo quotationAmount quotationDate quotationValidUntil quotationVatIncluded quotationSentAt quotationDecisionBy quotationDecisionRequest quotationCancel.at quotationRevisions.at billing salesDocLinks")
    .lean();
}

/** ผลใบเสนอราคาของงาน ตามใบเสนอราคาในระบบ */
function quotationSet(rows, qts, now) {
  const cur = rows[0] || {};
  const files = rows.some((r) => (r.quotationFiles || []).length);
  const $set = {};
  const log = [];
  if (!qts.length) {
    if (!cur.quotationLinked) return { $set, log };
    $set.quotationLinked = false;
    if (!files) {
      Object.assign($set, { quotationNo: "", quotationAmount: null, quotationDate: null, quotationValidUntil: null });
      if (cur.quotationStatus === "sent" || (cur.quotationDecisionBy === SYNC_BY && cur.quotationStatus !== "cancelled")) {
        Object.assign($set, { quotationStatus: null, quotationSentAt: null, quotationDecisionAt: null, quotationDecisionBy: null, quotationDecisionNote: "", quotationApprovedNos: [], quotationApprovedAmount: null, quotationDecisionApprovedBy: "", quotationDecisionApprovedAt: null });
      }
      log.push("ยกเลิกการผูกใบเสนอราคาในระบบ");
    }
    return { $set, log };
  }
  const nos = qts.map((q) => q.docNumber).filter(Boolean);
  const want = {
    quotationLinked: true,
    quotationNo: nos.join(", ").slice(0, 200),
    quotationAmount: round2(qts.reduce((s, q) => s + (Number(q.amounts?.total) || 0), 0)),
    quotationVatIncluded: true,
    quotationDate: qts.reduce((m, q) => (!m || t(q.issueDate) < t(m) ? q.issueDate : m), null),
    quotationValidUntil: qts.reduce((m, q) => (q.dueDate && (!m || t(q.dueDate) > t(m)) ? q.dueDate : m), null),
  };
  Object.entries(want).forEach(([k, v]) => {
    const a = v instanceof Date || k.endsWith("Date") || k.endsWith("Until") ? dayOf(v) : v;
    const b = v instanceof Date || k.endsWith("Date") || k.endsWith("Until") ? dayOf(cur[k]) : cur[k];
    if (!same(a, b)) $set[k] = v;
  });

  const approved = qts.filter((q) => q.status === "approved");
  const allRejected = qts.every((q) => q.status === "rejected");
  const firstSent = qts.reduce((m, q) => { const d = q.sentAt || q.issuedAt || q.issueDate; return !m || t(d) < t(m) ? d : m; }, null);
  const st = cur.quotationStatus || null;
  const decided = (status, list, note) => ({
    quotationStatus: status,
    quotationSentAt: cur.quotationSentAt || firstSent || now,
    quotationDecisionAt: list.reduce((m, q) => (t(q.decidedAt) > t(m) ? q.decidedAt : m), null) || now,
    quotationDecisionBy: SYNC_BY, quotationDecisionNote: note,
    quotationApprovedNos: status === "approved" && list.length < qts.length ? list.map((q) => q.docNumber) : [],
    quotationApprovedAmount: status === "approved" && list.length < qts.length ? round2(list.reduce((s, q) => s + (Number(q.amounts?.total) || 0), 0)) : null,
    quotationNextFollowUpAt: null, quotationDecisionRequest: null,
    quotationDecisionApprovedBy: SYNC_BY, quotationDecisionApprovedAt: now,
  });
  const toSent = () => ({
    quotationStatus: "sent", quotationSentAt: firstSent || now,
    quotationDecisionAt: null, quotationDecisionBy: null, quotationDecisionNote: "", quotationPoNo: "",
    quotationApprovedNos: [], quotationApprovedAmount: null, quotationDecisionApprovedBy: "", quotationDecisionApprovedAt: null,
  });
  // 🐛 (25 ธ.ค. 2569 ผู้ใช้: "ทำไมบางตัวยกเลิกไม่ได้") ยกเลิกแล้ว = คงไว้ — เดิมใบที่อนุมัติ/ปฏิเสธในเอกสารขาย
  //    ถูกตั้งผลกลับทุกครั้งที่เอกสารของงานเปลี่ยน · เปลี่ยนเฉพาะเมื่อลูกค้าตอบใหม่ "หลัง" วันที่ยกเลิก
  if (st === "cancelled" && ![...approved, ...(allRejected ? qts : [])].some((q) => t(q.decidedAt) > t(cur.quotationCancel?.at))) return { $set, log };
  if (approved.length && st !== "approved") {
    Object.assign($set, decided("approved", approved, `อนุมัติที่ใบเสนอราคา ${approved.map((q) => q.docNumber).join(", ")}`));
    log.push(`ลูกค้าอนุมัติใบเสนอราคา ${approved.map((q) => q.docNumber).join(", ")} (ตามเอกสารขาย)`);
  } else if (!approved.length && allRejected && st !== "rejected") {
    Object.assign($set, decided("rejected", qts, `ปฏิเสธที่ใบเสนอราคา ${nos.join(", ")}`));
    log.push(`ลูกค้าปฏิเสธใบเสนอราคา ${nos.join(", ")} (ตามเอกสารขาย)`);
  } else if (!st) {
    Object.assign($set, toSent());
    log.push(`ส่งใบเสนอราคา ${nos.join(", ")} ให้ลูกค้า (ตามเอกสารขาย)`);
  } else if (cur.quotationDecisionBy === SYNC_BY && ((st === "approved" && !approved.length) || (st === "rejected" && !allRejected))) {
    // ผลที่ระบบตั้งให้ แต่ใบในระบบเปลี่ยนสถานะกลับ → กลับไปรอลูกค้าตอบ
    Object.assign($set, toSent());
    log.push("ผลใบเสนอราคาเปลี่ยนกลับเป็นรอลูกค้าตอบ (ตามเอกสารขาย)");
  } else if (st === "revising") {
    const revAt = (cur.quotationRevisions || []).reduce((m, r) => Math.max(m, t(r.at)), 0);
    const fresh = qts.filter((q) => OPEN_QT.includes(q.status) && t(q.issuedAt || q.issueDate) > revAt);
    if (fresh.length) {
      Object.assign($set, toSent(), { quotationSentAt: fresh[0].sentAt || fresh[0].issuedAt || now });
      log.push(`ส่งใบเสนอราคาฉบับแก้ไข ${fresh.map((q) => q.docNumber).join(", ")} (ตามเอกสารขาย)`);
    }
  }
  return { $set, log };
}

/** บิลของงาน 1 วัน ตามใบวางบิล/ใบกำกับภาษี/ขายเงินสด + ใบเสร็จ/ใบลดหนี้/ใบเพิ่มหนี้ */
async function billingSet(row, docs, now) {
  const b = row.billing || {};
  if (!b.linkedChain && (b.invoiceDocId || b.invoicedAt)) return null; // บิลที่กรอกเอง (ภายนอก) / ออกจากกล่องบิล — ไม่แตะ
  let bills = docs.filter((d) => BILLS.includes(d.docType) && !["draft", "cancelled"].includes(d.status));
  const blIds = bills.filter((d) => d.docType === "invoice").map((d) => d._id);
  const taxKids = blIds.length ? await SalesDoc.find({ "refDoc.docId": { $in: blIds }, docType: "tax_invoice", status: LIVE }).select("refDoc.docId").lean() : [];
  const superseded = new Set(taxKids.map((k) => idStr(k.refDoc.docId)));
  bills = bills.filter((d) => !superseded.has(idStr(d._id)));
  const synced = (b.payments || []).filter((p) => p.synced);
  const manual = (b.payments || []).filter((p) => !p.synced);

  if (!bills.length) {
    if (!b.linkedChain) return null;
    return {
      "billing.linkedChain": false, "billing.linkedDocIds": [], "billing.invoiceNo": "", "billing.invoiceSource": "", "billing.invoiceDocType": "",
      "billing.invoicedAt": null, "billing.dueAt": null, "billing.amountBeforeVat": 0, "billing.vatAmount": 0, "billing.whtAmount": 0, "billing.netAmount": 0,
      "billing.payments": manual,
    };
  }
  const refIds = [...bills.map((d) => d._id), ...blIds];
  const related = (await SalesDoc.find({ "refDoc.docId": { $in: refIds }, docType: { $in: ["receipt", "credit_note", "debit_note"] }, status: LIVE, "billOf.0": { $exists: false } })
    .select("docType docNumber status amounts issueDate payment").sort({ issueDate: 1, createdAt: 1 }).lean())
    .concat(await require("./salesDocService").combinedRows(refIds, LIVE)); // 🧾 ใบเสร็จรวม — ยอดที่ตัดบิลของงานนี้
  const debit = related.filter((r) => r.docType === "debit_note");
  const sum = (list, k) => round2(list.reduce((s, d) => s + (Number(d.amounts?.[k]) || 0), 0));
  const first = bills[0];
  const prevOf = (id) => synced.find((p) => idStr(p.receiptDocId) === idStr(id));
  const pay = (d, note) => {
    const prev = prevOf(d._id);
    return {
      ...(prev?._id ? { _id: prev._id } : {}),
      amount: round2(Number(d.amounts?.net) || 0), paidAt: d.payment?.paidAt || d.issueDate || now, method: d.payment?.method || "",
      note, receiptNo: d.docNumber || "", receiptDocId: d._id, synced: true, slipFiles: [],
      recordedBy: "", recordedByName: SYNC_BY, recordedAt: prev?.recordedAt || now,
    };
  };
  const payments = [
    ...manual,
    ...bills.filter((d) => d.docType === "cash_sale").map((d) => pay(d, "ขายเงินสด")),
    ...related.filter((r) => r.docType === "receipt" && r.status !== "collecting").map((r) => pay(r, "")),
    ...related.filter((r) => r.docType === "credit_note").map((r) => pay(r, `ใบลดหนี้ ${r.docNumber}`)),
  ];
  const want = {
    "billing.linkedChain": true,
    "billing.linkedDocIds": bills.map((d) => d._id),
    "billing.invoiceNo": bills.map((d) => d.docNumber).filter(Boolean).join(", ").slice(0, 200),
    "billing.invoiceSource": "system",
    "billing.invoiceDocType": first.docType,
    "billing.invoicedAt": bills.reduce((m, d) => (!m || t(d.issueDate) < t(m) ? d.issueDate : m), null),
    "billing.dueAt": bills.reduce((m, d) => { const x = d.dueDate || d.issueDate; return !m || t(x) > t(m) ? x : m; }, null),
    "billing.creditTermDays": Number(first.creditTermDays) || 0,
    "billing.amountBeforeVat": round2(sum(bills, "beforeVat") + sum(debit, "beforeVat")),
    "billing.vatRate": Number(first.vatRate) || 0,
    "billing.vatAmount": round2(sum(bills, "vat") + sum(debit, "vat")),
    "billing.whtRate": Number(first.whtRate) || 0,
    "billing.whtAmount": round2(sum(bills, "wht") + sum(debit, "wht")),
    "billing.netAmount": round2(sum(bills, "net") + sum(debit, "net")),
  };
  const $set = {};
  Object.entries(want).forEach(([k, v]) => {
    const key = k.slice(8);
    const a = v instanceof Date ? dayOf(v) : (key === "linkedDocIds" ? v.map(String) : v);
    const cur = b[key];
    const c = cur instanceof Date ? dayOf(cur) : (key === "linkedDocIds" ? (cur || []).map(String) : cur);
    if (!same(a, c)) $set[k] = v;
  });
  const sig = (list) => list.map((p) => [idStr(p.receiptDocId), round2(p.amount), dayOf(p.paidAt), p.note || "", !!p.synced].join("|")).join(";");
  if (sig(payments) !== sig(b.payments || [])) $set["billing.payments"] = payments;
  return Object.keys($set).length ? $set : null;
}

/** สะท้อนเอกสารขายทั้งหมดของงาน (ทุกวันของงานเดียวกัน) เข้าไปในงาน */
async function sync(eventId) {
  if (!eventId) return;
  const rows = await groupRows(eventId);
  if (!rows.length) return;
  const now = new Date();
  const ids = rows.map((r) => r._id);
  const docs = await SalesDoc.find({ eventId: { $in: ids }, status: { $ne: "cancelled" } })
    .select("docType docNumber status amounts issueDate dueDate issuedAt sentAt decidedAt eventId creditTermDays vatRate whtRate payment refDoc")
    .sort({ issueDate: 1, createdAt: 1 }).lean();
  const groupFilter = rows[0].jobGroupId ? { jobGroupId: rows[0].jobGroupId } : { _id: rows[0]._id };

  // 1) รายการเอกสาร
  const links = docs.map((d) => ({ docId: d._id, docType: d.docType, docNumber: d.docNumber || "", status: d.status, total: round2(Number(d.amounts?.total) || 0), issueDate: d.issueDate || null, dueDate: d.dueDate || null, eventId: d.eventId }));
  const linkSig = (l) => (l || []).map((x) => [idStr(x.docId), x.status, x.docNumber, x.total, dayOf(x.issueDate), dayOf(x.dueDate)].join("|")).join(";");
  const $group = {};
  if (rows.some((r) => linkSig(r.salesDocLinks) !== linkSig(links))) $group.salesDocLinks = links;

  // 2) ใบเสนอราคา (ใบเดียวกันทั้งงาน)
  const qts = docs.filter((d) => d.docType === "quotation" && d.status !== "draft");
  const q = quotationSet(rows, qts, now);
  Object.assign($group, q.$set);
  if (Object.keys($group).length) await CalendarEvent.updateMany(groupFilter, { $set: $group });

  // 3) บิล (แยกรายวัน — วางบิลต่อครั้งที่เข้างาน)
  const billLogs = [];
  for (const row of rows) {
    const mine = docs.filter((d) => idStr(d.eventId) === idStr(row._id));
    // eslint-disable-next-line no-await-in-loop -- งานหนึ่งมีไม่กี่วัน
    const $set = await billingSet(row, mine, now);
    if (!$set) continue;
    // eslint-disable-next-line no-await-in-loop
    await CalendarEvent.updateOne({ _id: row._id }, { $set });
    if ($set["billing.invoiceNo"] !== undefined || $set["billing.netAmount"] !== undefined) {
      billLogs.push([row._id, $set["billing.linkedChain"] === false ? "ยกเลิกบิลที่มาจากเอกสารขาย (ไม่มีใบวางบิลที่ใช้งานแล้ว)" : `บิลตามเอกสารขาย ${$set["billing.invoiceNo"] ?? row.billing?.invoiceNo ?? ""} ยอด ${Number($set["billing.netAmount"] ?? row.billing?.netAmount ?? 0).toLocaleString("th-TH")} บาท`]);
    }
  }

  const anchorId = docs[0]?.eventId || rows[0]._id;
  const logs = [...q.log.map((d) => [anchorId, d]), ...billLogs];
  for (const [id, detail] of logs) {
    // eslint-disable-next-line no-await-in-loop
    await CalendarEvent.updateOne({ _id: id }, { $push: { activityLog: { action: "sales_doc_sync", detail, userId: "", userName: SYNC_BY, timestamp: now } } });
  }
}

// ── คิวรวมคำขอ (เอกสารสายเดียวกันบันทึกติดๆ กันหลายใบ = sync ครั้งเดียว) ─────
const pending = new Map();
function schedule(eventId) {
  if (!eventId) return;
  const k = idStr(eventId);
  clearTimeout(pending.get(k));
  const timer = setTimeout(() => {
    pending.delete(k);
    sync(k).catch((e) => console.error("❌ เชื่อมงานกับเอกสารขายไม่สำเร็จ:", e?.message));
  }, 400);
  timer.unref?.();
  pending.set(k, timer);
}
const syncSafe = (eventId) => sync(eventId).catch((e) => console.error("❌ เชื่อมงานกับเอกสารขายไม่สำเร็จ:", e?.message));

/**
 * ผลจากหน้า "ติดตามใบเสนอราคา" → ใบเสนอราคาในระบบของงาน (ทางกลับ)
 *   approve: ใบที่รอลูกค้าตอบ → อนุมัติ (ได้งานบางใบ = เฉพาะเลขที่ที่ติ๊ก) · reject: ใบที่รอตอบทั้งหมด → ปฏิเสธ
 *   reset: ใบที่อนุมัติ/ปฏิเสธแล้ว (ยังไม่ออกเอกสารต่อ) → กลับไปรอลูกค้าตอบ
 */
async function pushDecision(eventId, action, { by = "", approvedNos = [] } = {}) {
  const rows = await groupRows(eventId);
  if (!rows.length) return;
  const svc = require("./salesDocService");
  const qts = await SalesDoc.find({ eventId: { $in: rows.map((r) => r._id) }, docType: "quotation", status: { $in: ["issued", "sent", "approved", "rejected"] } });
  const now = new Date();
  for (const qt of qts) {
    let next = null;
    if (action === "approve" && OPEN_QT.includes(qt.status) && (!approvedNos.length || approvedNos.includes(qt.docNumber))) next = "approved";
    else if (action === "reject" && OPEN_QT.includes(qt.status)) next = "rejected";
    else if (action === "reset" && ["approved", "rejected"].includes(qt.status)) {
      // eslint-disable-next-line no-await-in-loop
      if (await svc.liveChild(qt._id)) continue; // ออกเอกสารต่อแล้ว = อนุมัติจริง ย้อนไม่ได้
      next = qt.sentAt ? "sent" : "issued";
    }
    if (!next) continue;
    qt.status = next;
    qt.decidedAt = ["approved", "rejected"].includes(next) ? now : null;
    qt.log = [...(qt.log || []), { at: now, by: by || "ระบบ", action: "status", detail: `${next} — จากหน้าติดตามใบเสนอราคาของงาน` }].slice(-60);
    // eslint-disable-next-line no-await-in-loop
    await qt.save();
  }
}

module.exports = { sync, syncSafe, schedule, pushDecision, SYNC_BY, _internals: { quotationSet, billingSet } };

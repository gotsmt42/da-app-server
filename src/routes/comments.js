/**
 * /api/comments — ความคิดเห็น + @กล่าวถึง + ไทม์ไลน์ลูกค้า/งาน (ERP เฟส 5 · 14 ธ.ค. 2569 ผู้ใช้: "ทำแผน erp เฟส 5 ต่อให้สมบูรณ์")
 *
 *   GET    /?refType=&refId=           ความคิดเห็นของรายการ (เรียงเก่า → ใหม่)
 *   POST   /                           เขียนความคิดเห็น { refType, refId, body, mentions: [userId], url }
 *   PUT    /:id                        แก้ข้อความของตัวเอง (คนที่ถูก @ เพิ่มได้แจ้งเตือน)
 *   DELETE /:id                        ลบข้อความของตัวเอง (ซ่อน — ผู้ดูแลระบบลบได้ทุกข้อความ)
 *   GET    /timeline?kind=customer|job&id=   ไทม์ไลน์รวมทุกระบบของลูกค้า/งาน (กรองตามสิทธิ์ของคนดู)
 *
 *   แจ้งเตือน: คนที่ถูก @ (kind "mention") · เจ้าของรายการ + คนที่เคยคุยในรายการเดียวกัน (kind "comment")
 *   🔒 สิทธิ์ = สิทธิ์ดูรายการนั้น (services/commentRefs.js) · คนที่ถูก @ แต่ไม่มีสิทธิ์ดู → ไม่ส่งแจ้งเตือน และบอกคนเขียน
 */
const express = require("express");
const mongoose = require("../db");
const verifyToken = require("../middleware/auth");
const { can, titleOf } = require("../config/roles");
const Comment = require("../models/Comment");
const { resolveRef } = require("../services/commentRefs");
const { resolveMentions, notifyMentions, userName, snippet } = require("../services/mentions");
const { sendPushToUsers } = require("../services/PushNotify");

const router = express.Router();
const clean = (v, max = 2000) => String(v ?? "").replace(/\r\n/g, "\n").trim().slice(0, max);
const fail = (res, status, message) => res.status(status).json({ message });
const errOut = (res, err, what) => { console.error(`❌ ${what}ไม่สำเร็จ:`, err); res.status(500).json({ message: `${what}ไม่สำเร็จ` }); };
/** ลิงก์ที่หน้าจอส่งมา — ต้องเป็น path ภายในแอปเท่านั้น (กันลิงก์ออกนอกระบบในแจ้งเตือน) */
const safeUrl = (u, fallback) => { const s = String(u || "").trim(); return /^\/(?!\/)[^\s]{0,240}$/.test(s) ? s : fallback; };
const out = (c, req) => ({
  _id: c._id, refType: c.refType, refId: c.refId, body: c.deletedAt ? "" : c.body, deleted: Boolean(c.deletedAt),
  mentions: c.deletedAt ? [] : c.mentions, author: c.author, createdAt: c.createdAt, editedAt: c.editedAt,
  mine: String(c.author?.userId) === String(req.userId || ""),
});

/** แยกคนที่ถูก @ ตามสิทธิ์ดูรายการ → { ok: [...], blocked: [...] } */
const splitByAccess = (ref, doc, mentions) => {
  const ok = [];
  const blocked = [];
  mentions.forEach((m) => (ref.canView({ user: m.user, userId: m.userId }, doc) ? ok : blocked).push(m));
  return { ok, blocked };
};

router.get("/", verifyToken, async (req, res) => {
  try {
    const r = await resolveRef(req, String(req.query.refType || ""), String(req.query.refId || ""));
    if (r.status) return fail(res, r.status, r.message);
    const items = await Comment.find({ refType: req.query.refType, refId: String(req.query.refId) }).sort({ createdAt: 1 }).limit(500).lean();
    res.json({ items: items.map((c) => out(c, req)), label: r.ref.label(r.doc) });
  } catch (err) { errOut(res, err, "โหลดความคิดเห็น"); }
});

router.post("/", verifyToken, async (req, res) => {
  try {
    const b = req.body || {};
    const r = await resolveRef(req, String(b.refType || ""), String(b.refId || ""));
    if (r.status) return fail(res, r.status, r.message);
    const body = clean(b.body);
    if (!body) return fail(res, 400, "พิมพ์ข้อความก่อนส่ง");
    const { ok, blocked } = splitByAccess(r.ref, r.doc, await resolveMentions(b.mentions));
    const label = r.ref.label(r.doc);
    const url = safeUrl(b.url, r.ref.url(r.doc));
    const me = { userId: String(req.userId || ""), name: userName(req.user), position: titleOf(req.user) || "", imageUrl: req.user?.imageUrl || "" };
    const c = await Comment.create({
      refType: b.refType, refId: String(b.refId), refLabel: label, refUrl: url, body,
      mentions: ok.map(({ userId, name }) => ({ userId, name })), author: me,
    });
    // แจ้งเตือน: คนที่ถูก @ ก่อน · ที่เหลือ = เจ้าของรายการ + คนที่เคยคุย (ไม่ซ้ำกับคนที่ถูก @ และไม่ใช่คนเขียน)
    notifyMentions(ok, { authorId: me.userId, authorName: me.name, label, body, url });
    const before = await Comment.distinct("author.userId", { refType: b.refType, refId: String(b.refId), deletedAt: null });
    const skip = new Set([me.userId, ...ok.map((m) => m.userId)]);
    const followers = [...new Set([...r.ref.owners(r.doc), ...before.map(String)])].filter((id) => id && !skip.has(id));
    if (followers.length) {
      sendPushToUsers(followers, {
        title: `💬 ${me.name || "มีคน"} แสดงความคิดเห็น`, body: `${label}: ${snippet(body)}`, url,
        tag: `comment:${b.refType}:${b.refId}`, kind: "comment", renotify: true,
      }).catch((err) => console.error("❌ แจ้งเตือนความคิดเห็นไม่สำเร็จ:", err.message));
    }
    res.status(201).json({ item: out(c.toObject(), req), blocked: blocked.map((m) => m.name) });
  } catch (err) { errOut(res, err, "ส่งความคิดเห็น"); }
});

router.put("/:id", verifyToken, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return fail(res, 404, "ไม่พบข้อความ");
    const c = await Comment.findById(req.params.id);
    if (!c || c.deletedAt) return fail(res, 404, "ไม่พบข้อความ");
    if (String(c.author?.userId) !== String(req.userId || "")) return fail(res, 403, "แก้ได้เฉพาะข้อความของตัวเอง");
    const r = await resolveRef(req, c.refType, c.refId);
    if (r.status) return fail(res, r.status, r.message);
    const body = clean(req.body?.body);
    if (!body) return fail(res, 400, "พิมพ์ข้อความก่อนบันทึก");
    const { ok, blocked } = splitByAccess(r.ref, r.doc, await resolveMentions(req.body?.mentions));
    const had = new Set((c.mentions || []).map((m) => String(m.userId)));
    c.body = body;
    c.mentions = ok.map(({ userId, name }) => ({ userId, name }));
    c.editedAt = new Date();
    await c.save();
    notifyMentions(ok.filter((m) => !had.has(m.userId)), { authorId: c.author.userId, authorName: c.author.name, label: c.refLabel || r.ref.label(r.doc), body, url: c.refUrl || r.ref.url(r.doc) });
    res.json({ item: out(c.toObject(), req), blocked: blocked.map((m) => m.name) });
  } catch (err) { errOut(res, err, "แก้ความคิดเห็น"); }
});

router.delete("/:id", verifyToken, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return fail(res, 404, "ไม่พบข้อความ");
    const c = await Comment.findById(req.params.id);
    if (!c || c.deletedAt) return fail(res, 404, "ไม่พบข้อความ");
    if (String(c.author?.userId) !== String(req.userId || "") && !can(req.user, "manageAll")) return fail(res, 403, "ลบได้เฉพาะข้อความของตัวเอง");
    c.deletedAt = new Date();
    c.body = "";
    c.mentions = [];
    await c.save();
    res.json({ item: out(c.toObject(), req) });
  } catch (err) { errOut(res, err, "ลบความคิดเห็น"); }
});

// ── ไทม์ไลน์ ──────────────────────────────────────────────────────────────
const SALES_STATUS_SKIP = ["draft"];
const item = (at, kind, title, extra = {}) => (at ? { at, kind, title, ...extra } : null);

/** เห็นเอกสารขายของลูกค้า/งานได้แค่ไหน: ทั้งหมด · เฉพาะใบเสนอราคาของตัวเอง · ไม่เห็น */
const salesScope = (req) => {
  if (can(req.user, "editFinance") || can(req.user, "viewAllSales")) return {};
  if (can(req.user, "createSalesPlan")) return { docType: "quotation", "createdBy.userId": String(req.userId || "") };
  return null;
};
const salesItems = async (req, filter) => {
  const scope = salesScope(req);
  if (!scope) return [];
  const SalesDoc = require("../models/SalesDoc");
  const { TYPES } = require("../services/salesDocService");
  const docs = await SalesDoc.find({ ...filter, ...scope, status: { $nin: SALES_STATUS_SKIP } })
    .select("docType docNumber status issueDate amounts.net payment.paidAt createdBy.name eventId").sort({ issueDate: -1 }).limit(150).lean();
  const out2 = [];
  docs.forEach((d) => {
    const label = `${TYPES[d.docType]?.label || "เอกสาร"} ${d.docNumber || ""}`.trim();
    out2.push(item(d.issueDate, "salesDoc", `ออก${label}`, { by: d.createdBy?.name || "", amount: d.amounts?.net || 0, ref: { type: "salesDoc", id: d._id, docType: d.docType }, status: d.status }));
    if (d.payment?.paidAt) out2.push(item(d.payment.paidAt, "paid", `รับเงินตาม${label}`, { amount: d.amounts?.net || 0, ref: { type: "salesDoc", id: d._id, docType: d.docType } }));
  });
  return out2;
};
const commentItems = async (refType, refIds) => {
  if (!refIds.length) return [];
  const cs = await Comment.find({ refType, refId: { $in: refIds.map(String) }, deletedAt: null }).sort({ createdAt: -1 }).limit(200).lean();
  return cs.map((c) => item(c.createdAt, "comment", c.body, { by: c.author?.name || "", mentions: c.mentions || [], refLabel: c.refLabel, ref: { type: c.refType, id: c.refId } }));
};

router.get("/timeline", verifyToken, async (req, res) => {
  try {
    const kind = String(req.query.kind || "");
    const id = String(req.query.id || "");
    if (!mongoose.isValidObjectId(id)) return fail(res, 404, "ไม่พบรายการ");
    const CalendarEvent = require("../models/Events");
    const { isJobParticipant } = require("./calendarEvent/shared");
    const seeJob = (ev) => can(req.user, "viewAllJobs") || can(req.user, "editFinance") || isJobParticipant(ev, req.userId, req.user?.fname);
    const JOB_FIELDS = "title jobNo site company status start createdAt closeApprovedAt department userId resPerson team responsiblePersonId responsiblePerson teamMembers comments activityLog";
    const jobLine = (ev) => [ev.jobNo, ev.title].filter(Boolean).join(" · ");
    let items = [];

    if (kind === "customer") {
      const Customer = require("../models/Customer");
      const cu = await Customer.findById(id).select("cCompany cSite createdAt").lean();
      if (!cu) return fail(res, 404, "ไม่พบลูกค้า");
      const jobs = (await CalendarEvent.find({ customerId: cu._id }).select(JOB_FIELDS).sort({ start: -1 }).limit(200).lean()).filter(seeJob);
      jobs.forEach((ev) => {
        const ref = { type: "job", id: ev._id };
        items.push(item(ev.createdAt, "job", `เปิดงาน ${jobLine(ev)}`, { sub: ev.site || "", ref, status: ev.status }));
        if (ev.closeApprovedAt) items.push(item(ev.closeApprovedAt, "jobDone", `ปิดงาน ${jobLine(ev)}`, { ref }));
        (ev.comments || []).slice(-20).forEach((c) => items.push(item(c.timestamp, "jobComment", c.message, { by: c.userName || "", mentions: c.mentions || [], refLabel: jobLine(ev), ref })));
      });
      items.push(...await salesItems(req, { "customer.customerId": cu._id }));
      items.push(...await commentItems("customer", [cu._id]));
      items.push(item(cu.createdAt, "created", "เพิ่มลูกค้าในทะเบียน"));
    } else if (kind === "job") {
      const ev = await CalendarEvent.findById(id).select(JOB_FIELDS).lean();
      if (!ev) return fail(res, 404, "ไม่พบงาน");
      if (!seeJob(ev)) return fail(res, 403, "ไม่มีสิทธิ์ดูงานนี้");
      const uid = String(req.userId || "");
      items.push(item(ev.createdAt, "job", "เปิดงาน", { sub: jobLine(ev) }));
      if (ev.start) items.push(item(ev.start, "appointment", "วันนัดหมาย", { sub: ev.site || "" }));
      if (ev.closeApprovedAt) items.push(item(ev.closeApprovedAt, "jobDone", "อนุมัติปิดงาน"));
      (ev.activityLog || []).slice(-150).forEach((l) => items.push(item(l.timestamp, "activity", l.action || "", { by: l.userName || "", sub: l.detail || "" })));
      (ev.comments || []).forEach((c) => items.push(item(c.timestamp, "jobComment", c.message, { by: c.userName || "", mentions: c.mentions || [] })));
      items.push(...await salesItems(req, { eventId: ev._id }));
      const evId = String(ev._id);
      const seeAllExp = can(req.user, "viewAllExpenses");
      const own = (d) => [d.requester?.userId, d.createdBy?.userId].map(String).includes(uid);
      const Expense = require("../models/Expense");
      const exps = (await Expense.find({ $or: [{ eventId: evId }, { "jobs.eventId": evId }] }).select("docNo subject status total requester createdBy createdAt").sort({ createdAt: -1 }).limit(100).lean())
        .filter((d) => seeAllExp || own(d));
      exps.forEach((d) => items.push(item(d.createdAt, "expense", `ใบเบิก ${d.docNo || ""} · ${d.subject || ""}`, { by: d.requester?.name || "", amount: d.total || 0, status: d.status, ref: { type: "expense", id: d._id } })));
      const PurchaseRequest = require("../models/PurchaseRequest");
      const prs = (await PurchaseRequest.find({ eventId: evId }).select("docNo subject status estSubtotal requester createdBy createdAt").sort({ createdAt: -1 }).limit(100).lean())
        .filter((d) => seeAllExp || own(d));
      prs.forEach((d) => items.push(item(d.createdAt, "purchase", `ใบขอซื้อ ${d.docNo || ""} · ${d.subject || ""}`, { by: d.requester?.name || "", amount: d.estSubtotal || 0, status: d.status, ref: { type: "purchase", id: d._id } })));
      const StockRequest = require("../models/StockRequest");
      const srs = (await StockRequest.find({ eventId: evId }).select("docNo status requester createdAt").sort({ createdAt: -1 }).limit(100).lean())
        .filter((d) => can(req.user, "manageStock") || String(d.requester?.userId) === uid);
      srs.forEach((d) => items.push(item(d.createdAt, "stock", `ใบเบิกของ ${d.docNo || ""}`, { by: d.requester?.name || "", status: d.status, ref: { type: "stockRequest", id: d._id } })));
      items.push(...await commentItems("expense", exps.map((d) => d._id)), ...await commentItems("purchase", prs.map((d) => d._id)));
    } else {
      return fail(res, 400, "ชนิดไทม์ไลน์ไม่ถูกต้อง");
    }
    items = items.filter(Boolean).sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, 400);
    res.json({ items });
  } catch (err) { errOut(res, err, "โหลดไทม์ไลน์"); }
});

module.exports = router;

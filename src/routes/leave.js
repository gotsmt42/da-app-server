/**
 * /api/leave — ระบบลางาน (เฟส 4 ระบบหลังบ้าน · 10 ธ.ค. 2569 ผู้ใช้: "ทำเฟสถัดไปได้เลยให้สมบูรณ์")
 *
 *   GET    /config               ประเภทการลา · โควตาบริษัท · วันหยุดประจำสัปดาห์ · วันหยุดนักขัตฤกษ์
 *   GET    /summary              ตัวเลขป้ายเมนู/ศูนย์งาน (รอฉันอนุมัติ · ใบของฉันที่รอ · งานที่ต้องหาคนแทน · วันนี้ลากี่คน)
 *   GET    /people               รายชื่อพนักงาน (เลือกคนแทน / ยื่นแทน)
 *   GET    /calendar?from&to     ใบลาในช่วงวันที่ (ตารางงานช่าง + ปฏิทินการลา) — แสดงแค่ชื่อ/ประเภท ไม่มีเหตุผล
 *   GET    /balances?year&userId วันลาคงเหลือ (ของฉัน · ผู้อนุมัติดูทุกคนได้)
 *   PUT    /quotas/:userId       ตั้งโควตาเฉพาะคนรายปี (ผู้อนุมัติการลา)
 *   PUT    /settings             โควตาของบริษัท (ผู้อนุมัติการลา)
 *   GET    /                     รายการใบลา (ของฉัน · ผู้ดูภาพรวมเห็นทุกคน)
 *   POST   /                     ยื่นใบลา (ของตัวเอง หรือผู้อนุมัติยื่นแทน)
 *   GET    /:id                  ใบลา + งานในตารางที่ตรงกับวันลา (ให้หาคนแทน)
 *   PUT    /:id                  แก้ใบ (รออนุมัติ/ไม่อนุมัติ → ส่งใหม่)
 *   POST   /:id/files · DELETE /:id/files/:fileId   ใบรับรองแพทย์/เอกสารประกอบ
 *   POST   /:id/approve · /reject · /cancel
 *   POST   /:id/reassign         เปลี่ยนคนในงานที่ตรงกับวันลาให้คนแทน (ผู้จัดคิวงาน)
 *
 * 🔒 สิทธิ์
 *   • ทุกคนที่ล็อกอิน: ยื่น/ดูใบของตัวเอง · ดูปฏิทินว่าใครลาวันไหน (ชื่อ + ประเภท)
 *   • approveLeave: อนุมัติ/ไม่อนุมัติ · ยื่นแทน · ตั้งโควตา · เห็นทุกใบ
 *   • viewAllJobs: เห็นทุกใบ (ดูอย่างเดียว — คนจัดตารางต้องรู้ว่าใครลา)
 *   • editAnyJob / assignDispatch: เปลี่ยนคนในงานให้คนแทน
 *   • อนุมัติใบของตัวเองได้เฉพาะ approveOwnExpense (ผู้มีอำนาจสูงสุด — กติกาเดียวกับระบบเบิก)
 * ⚠️ ลำดับ route: path ตายตัวทั้งหมดต้องมาก่อน /:id
 */
const express = require("express");
const moment = require("moment");
const multer = require("multer");
const streamifier = require("streamifier");
const { cloudinary } = require("../config/cloudinary");
const { fileFilter, limits } = require("../config/upload");

const LeaveRequest = require("../models/LeaveRequest");
const { LeaveSetting, LeaveQuota } = require("../models/LeaveSetting");
const User = require("../models/User");
const OrgSetting = require("../models/OrgSetting");
const CalendarEvent = require("../models/Events");
const DocCounter = require("../models/DocCounter");
const verifyToken = require("../middleware/auth");
const { waitingMine, WAIT_CAP } = require("../utils/waitingMine");
const { can, titleOf, rankOf, departmentOf, rankFilter, effectiveCapabilities, CAPABILITIES } = require("../config/roles");
const { sendPushToUsers } = require("../services/PushNotify");
const { notifyAssigned } = require("../services/jobAudit");
const L = require("../utils/leaveDays");
const holidaysData = require("../../data/thai-holidays-2026-2028.json");

const router = express.Router();
const HOLIDAYS = Object.fromEntries(Object.values(holidaysData).flat().map((h) => [h.date, h.name]));

// ══ ตัวช่วย ══════════════════════════════════════════════════════════════════
const isId = (v) => /^[a-f0-9]{24}$/i.test(String(v || ""));
const clean = (v, max = 500) => String(v ?? "").trim().slice(0, max);
const shortName = (u) => String(u?.fname || "").trim() || u?.username || "ไม่ทราบชื่อ";
const fullNameOf = (u) => [u?.fname, u?.lname].map((x) => String(x || "").trim()).filter(Boolean).join(" ") || shortName(u);
const actor = (req) => ({ userId: String(req.user?._id || req.userId || ""), name: shortName(req.user) });
const snapshotOf = (u) => ({
  userId: String(u._id), name: shortName(u), fullName: fullNameOf(u), position: titleOf(u) || "", rank: rankOf(u) || "", department: departmentOf(u) || "",
});
const todayKey = () => L.dayKeyOf(new Date());
const yearOf = (d) => Number(L.dayKeyOf(d).slice(0, 4));
const thDay = (d) => moment(d).utcOffset(7).add(543, "years").format("D MMM YY");
const rangeText = (doc) => {
  const a = L.dayKeyOf(doc.startDate);
  const b = L.dayKeyOf(doc.endDate);
  const part = doc.part !== "full" ? ` (${L.PARTS[doc.part]})` : "";
  return a === b ? `${thDay(doc.startDate)}${part}` : `${thDay(doc.startDate)} – ${thDay(doc.endDate)}`;
};
const typeLabel = (t) => L.LEAVE_TYPES[t]?.label || "ลา";

const canApprove = (req) => can(req.user, "approveLeave");
const canSeeAll = (req) => canApprove(req) || can(req.user, "viewAllJobs");
const canReassign = (req) => can(req.user, "editAnyJob") || can(req.user, "assignDispatch");
const uidOf = (req) => String(req.userId || "");
const isMine = (req, doc) => doc.person?.userId === uidOf(req) || doc.createdBy?.userId === uidOf(req);
const canSee = (req, doc) => canSeeAll(req) || isMine(req, doc) || doc.substitute?.userId === uidOf(req);

const log = (doc, action, detail, me) => {
  doc.activityLog.push({ action, detail, userId: me.userId, userName: me.name, timestamp: new Date() });
};

const nextDocNo = async () => {
  const year = new Date().getFullYear() + 543;
  const c = await DocCounter.findOneAndUpdate({ key: `leave:${year}` }, { $inc: { seq: 1 } }, { new: true, upsert: true, setDefaultsOnInsert: true });
  return `LV-${String(c.seq).padStart(5, "0")}/${year}`;
};
const saveWithDocNo = async (doc) => {
  for (let i = 0; i < 20; i += 1) {
    try { return await doc.save(); } catch (err) {
      if (err?.code !== 11000 || !err?.keyPattern?.docNo) throw err;
      doc.docNo = await nextDocNo();
    }
  }
  throw new Error("ออกเลขที่ใบลาไม่สำเร็จ");
};

/** ค่าตั้งต้น: วันหยุดประจำสัปดาห์ (ชุดเดียวกับ OT) + โควตาบริษัท */
const leaveConfig = async () => {
  let restDays = OrgSetting.DEFAULTS?.otRestDays || [0];
  try {
    const s = await OrgSetting.current();
    if (Array.isArray(s?.otRestDays)) restDays = s.otRestDays;
  } catch { /* ใช้ค่าเริ่มต้น */ }
  const setting = await LeaveSetting.current();
  return { restDays, quotas: setting.quotas || {}, sickCertDays: Number(setting.sickCertDays) || L.SICK_CERT_DAYS };
};

/** วันที่ใช้ไป/รออนุมัติของคนนั้นในปีนั้น แยกตามประเภท */
const usageOf = async (userIds, year, excludeId = null) => {
  const match = { "person.userId": { $in: userIds.map(String) }, year, status: { $in: ["pending", "approved"] } };
  if (excludeId) match._id = { $ne: excludeId };
  const rows = await LeaveRequest.aggregate([{ $match: match }, { $group: { _id: { u: "$person.userId", t: "$type", s: "$status" }, days: { $sum: "$days" } } }]);
  const out = {};
  rows.forEach((r) => {
    const o = (out[r._id.u] ||= { used: {}, pending: {} });
    (r._id.s === "approved" ? o.used : o.pending)[r._id.t] = r.days;
  });
  return out;
};
const personalQuotas = async (userIds, year) => {
  const rows = await LeaveQuota.find({ userId: { $in: userIds.map(String) }, year }).lean();
  return Object.fromEntries(rows.map((r) => [r.userId, { quotas: r.quotas || {}, note: r.note || "" }]));
};
const balanceOf = async (userId, year, cfg, excludeId = null) => {
  const [usage, personal] = await Promise.all([usageOf([userId], year, excludeId), personalQuotas([userId], year)]);
  return L.balanceRows({ companyQuotas: cfg.quotas, personal: personal[userId]?.quotas, ...(usage[userId] || {}) });
};

/**
 * งานในตารางที่ "คนนี้ต้องไปหน้างาน" ตรงกับวันลา — หัวหน้าทีมเข้างาน (resPerson/team) หรือลูกทีม
 * ⚠️ team เก็บเป็นชื่อเล่น (fname) — ใช้เทียบเฉพาะงานที่ยังไม่มี resPerson (id) กันชื่อซ้ำคนอื่น
 * ⚠️ end ของงานเป็นแบบ exclusive (วันถัดไป 00:00) — ช่วงวันลาจึงเทียบ start < วันสุดท้าย+1 และ end > วันแรก
 */
const jobsDuring = async (doc) => {
  const uid = doc.person.userId;
  const from = moment.utc(`${L.dayKeyOf(doc.startDate)}T00:00:00+07:00`).toDate();
  const to = moment.utc(`${L.dayKeyOf(doc.endDate)}T00:00:00+07:00`).add(1, "day").toDate();
  const leaveDays = new Set(doc.workDates?.length ? doc.workDates : L.eachDay(doc.startDate, doc.endDate));
  // 🔁 (19 ธ.ค. 2569 "ชื่อซ้ำ") ชื่อที่อาจถูกเขียนไว้ในงาน: ชื่อต้น หรือชื่อเต็ม (คนชื่อต้นซ้ำ) — ช่องที่มีรหัสใช้รหัส
  const myNames = [...new Set([doc.person?.name, doc.person?.fullName].map((x) => String(x || "").trim()).filter(Boolean))];
  const list = await CalendarEvent.find({
    unscheduled: { $ne: true },
    cancelledAt: null,
    status: { $ne: "ดำเนินการเสร็จสิ้น" },
    start: { $lt: to },
    $and: [
      { $or: [{ end: { $gt: from } }, { end: null, start: { $gte: from } }] },
      { $or: [{ resPerson: uid }, { resPerson: { $in: [null, ""] }, team: { $in: myNames } }, { "teamMembers.userId": uid }] },
    ],
  }).select("title site company jobNo start end status team resPerson teamMembers department startTime endTime").sort({ start: 1 }).limit(100).lean();
  return list
    .map((e) => {
      const head = e.resPerson === uid || (!e.resPerson && myNames.includes(String(e.team || "").trim()));
      // วันของงานที่ตรงกับ "วันทำงานที่ลาจริง" (งานหลายวันอาจคร่อมวันหยุด)
      const days = L.eachDay(e.start, moment(e.end || e.start).subtract(e.end ? 1 : 0, "minute").toDate()).filter((k) => leaveDays.has(k));
      return {
        _id: String(e._id), title: e.title || "", site: e.site || e.company || "", jobNo: e.jobNo || "", start: e.start, end: e.end, status: e.status,
        startTime: e.startTime || "", endTime: e.endTime || "", role: head ? "head" : "member", overlapDays: days,
      };
    })
    .filter((j) => j.overlapDays.length);
};

/** ผู้มีสิทธิ์ (ตามตารางสิทธิ์ปัจจุบัน) — ใช้ส่งแจ้งเตือน */
const usersWithCap = async (cap) => {
  const ranks = effectiveCapabilities()[cap] || CAPABILITIES[cap] || [];
  const users = await User.find(rankFilter(ranks)).select("_id fname lname rank role systemRole").lean();
  return users.filter((u) => can(u, cap)).map((u) => String(u._id));
};
const notify = (ids, me, payload) => {
  const targets = [...new Set((ids || []).filter(Boolean).map(String))].filter((id) => id !== me.userId);
  if (targets.length) sendPushToUsers(targets, payload).catch((e) => console.error("push leave:", e.message));
};
const notifyCap = async (cap, me, payload, extra = []) => {
  try { notify([...(await usersWithCap(cap)), ...extra], me, payload); } catch (e) { console.error(`push leave ${cap}:`, e.message); }
};
const urlOf = (doc) => `/leave/${doc._id}`;
const lineOf = (doc) => `${doc.person.fullName || doc.person.name} · ${typeLabel(doc.type)} ${rangeText(doc)} (${L.daysText(doc.days)})`;

/** ข้อมูลที่ส่งออก — คนที่เห็นได้แค่ในฐานะ "คนแทน" ไม่เห็นเหตุผล/ไฟล์แนบ */
const shape = (req, doc) => {
  const o = doc.toObject ? doc.toObject() : { ...doc };
  if (!(canSeeAll(req) || isMine(req, o))) { o.reason = ""; o.attachments = []; o.contact = ""; }
  return o;
};

/** ตรวจ + คำนวณใบจาก body → { error } | { fields } */
const buildFields = async (req, body, { personUser, excludeId = null }) => {
  const cfg = await leaveConfig();
  const type = String(body.type || "");
  if (!L.LEAVE_TYPES[type]) return { error: "เลือกประเภทการลา" };
  const start = L.parseDay(body.startDate);
  const end = L.parseDay(body.endDate || body.startDate);
  if (!start || !end) return { error: "เลือกวันที่ลา" };
  if (end < start) return { error: "วันสุดท้ายต้องไม่ก่อนวันเริ่มลา" };
  if (L.eachDay(start, end).length > L.MAX_SPAN_DAYS) return { error: `ใบเดียวลาได้ไม่เกิน ${L.MAX_SPAN_DAYS} วัน — แยกเป็นหลายใบ` };
  const single = L.dayKeyOf(start) === L.dayKeyOf(end);
  const part = single && ["morning", "afternoon"].includes(body.part) ? body.part : "full";
  const { days, workDates } = L.countLeaveDays({ start, end, part, restDays: cfg.restDays, holidays: HOLIDAYS });
  if (!days) return { error: "ช่วงที่เลือกเป็นวันหยุดทั้งหมด — ไม่ต้องยื่นใบลา" };

  const uid = String(personUser._id);
  // ทับกับใบลาอื่นของคนเดียวกัน (รออนุมัติ/อนุมัติแล้ว)
  const clash = await LeaveRequest.findOne({
    "person.userId": uid, status: { $in: ["pending", "approved"] }, ...(excludeId ? { _id: { $ne: excludeId } } : {}),
    startDate: { $lte: end }, endDate: { $gte: start },
  }).select("docNo type startDate endDate part workDates").lean();
  if (clash) {
    const theirs = new Set(clash.workDates || []);
    const both = workDates.filter((k) => theirs.has(k));
    const halves = both.length === 1 && single && part !== "full" && clash.part !== "full" && clash.part !== part;
    if (both.length && !halves) return { error: `วันที่เลือกทับกับใบลา ${clash.docNo} (${typeLabel(clash.type)} ${rangeText(clash)})`, status: 409 };
  }

  // โควตา — เกินได้เฉพาะผู้อนุมัติที่ยืนยัน (allowOver)
  const year = yearOf(start);
  const bal = (await balanceOf(uid, year, cfg, excludeId)).find((b) => b.type === type);
  let overQuota = false;
  if (bal && bal.quota != null && days > bal.remaining) {
    if (!(canApprove(req) && body.allowOver)) {
      return {
        error: `${typeLabel(type)}คงเหลือ ${L.daysText(Math.max(0, bal.remaining))} (ใช้แล้ว ${L.daysText(bal.used)}${bal.pending ? ` · รออนุมัติ ${L.daysText(bal.pending)}` : ""}) — ส่วนที่เกินให้ยื่นเป็น "ลาไม่รับค่าจ้าง"`,
        status: 409, code: "OVER_QUOTA",
      };
    }
    overQuota = true;
  }

  let substitute = { userId: "", name: "" };
  if (isId(body.substituteId)) {
    if (String(body.substituteId) === uid) return { error: "คนแทนต้องเป็นคนอื่น" };
    const s = await User.findById(body.substituteId).select("fname lname username").lean();
    if (s) substitute = { userId: String(s._id), name: fullNameOf(s) };
  }
  return {
    cfg,
    fields: {
      type, startDate: start, endDate: end, part, days, workDates, year, overQuota,
      reason: clean(body.reason, 1000), contact: clean(body.contact, 200), handover: clean(body.handover, 1000), substitute,
    },
  };
};

// ══ path ตายตัว (ต้องมาก่อน /:id) ══════════════════════════════════════════

router.get("/config", verifyToken, async (req, res) => {
  try {
    const cfg = await leaveConfig();
    res.json({
      types: L.TYPE_KEYS.map((t) => ({ value: t, label: L.LEAVE_TYPES[t].label, paid: L.LEAVE_TYPES[t].paid, quota: L.quotaOf(t, cfg.quotas), defaultQuota: L.LEAVE_TYPES[t].quota })),
      parts: L.PARTS, restDays: cfg.restDays, holidays: HOLIDAYS, sickCertDays: cfg.sickCertDays, companyQuotas: cfg.quotas,
      can: { approve: canApprove(req), approveOwn: can(req.user, "approveOwnExpense"), seeAll: canSeeAll(req), reassign: canReassign(req) },
    });
  } catch (err) {
    console.error("❌ ดึงค่าตั้งต้นการลาไม่สำเร็จ:", err);
    res.status(500).json({ message: "ดึงค่าตั้งต้นไม่สำเร็จ" });
  }
});

/** งานที่ยังมีชื่อคนลาอยู่ (ต้องหาคนแทน) — นับจากใบลาที่อนุมัติแล้ว ยังไม่จบ · จำไว้ 60 วิ (ป้ายเมนูถามทุก 30 วิ) */
let uncoveredCache = { at: 0, value: 0, leaves: [] };
const uncoveredJobs = async () => {
  if (Date.now() - uncoveredCache.at < 60_000) return uncoveredCache;
  const today = L.parseDay(todayKey());
  const leaves = await LeaveRequest.find({ status: "approved", endDate: { $gte: today } }).sort({ startDate: 1 }).limit(40);
  let value = 0;
  const withJobs = [];
  for (const lv of leaves) {
    const jobs = (await jobsDuring(lv)).filter((j) => j.overlapDays.some((k) => k >= todayKey()));
    if (jobs.length) { value += jobs.length; withJobs.push(String(lv._id)); }
  }
  uncoveredCache = { at: Date.now(), value, leaves: withJobs };
  return uncoveredCache;
};
const dropUncoveredCache = () => { uncoveredCache = { at: 0, value: 0, leaves: [] }; };

router.get("/summary", verifyToken, async (req, res) => {
  try {
    const uid = uidOf(req);
    const today = L.parseDay(todayKey());
    const notMine = can(req.user, "approveOwnExpense") ? {} : { "person.userId": { $ne: uid } };
    const [inbox, rejectedMine, upcomingMine, todayOff, waiting] = await Promise.all([
      canApprove(req) ? LeaveRequest.countDocuments({ status: "pending", ...notMine }) : 0,
      LeaveRequest.countDocuments({ "person.userId": uid, status: "rejected", rejectedAt: { $gte: new Date(Date.now() - 14 * 86_400_000) } }),
      LeaveRequest.countDocuments({ "person.userId": uid, status: "approved", endDate: { $gte: today } }),
      canSeeAll(req) ? LeaveRequest.distinct("person.userId", { status: "approved", workDates: todayKey() }).then((a) => a.length) : 0,
      waitingMine(LeaveRequest, uid, ["pending"], {}, { capOf: (r) => WAIT_CAP.leave[r.status] }),
    ]);
    const uncovered = canReassign(req) ? (await uncoveredJobs()).value : 0;
    res.json({ inbox, rejectedMine, upcomingMine, todayOff, uncovered, waitingMine: waiting });
  } catch (err) {
    console.error("❌ สรุปการลาไม่สำเร็จ:", err);
    res.status(500).json({ message: "ดึงสรุปไม่สำเร็จ" });
  }
});

router.get("/people", verifyToken, async (req, res) => {
  try {
    const users = await User.find({}).select("fname lname username rank role jobTitle imageUrl").sort({ fname: 1 }).lean();
    res.json({ users: users.map((u) => ({ ...snapshotOf(u), imageUrl: u.imageUrl || "" })) });
  } catch (err) {
    console.error("❌ ดึงรายชื่อไม่สำเร็จ:", err);
    res.status(500).json({ message: "ดึงรายชื่อไม่สำเร็จ" });
  }
});

/** ใบลาในช่วงวันที่ — ทุกคนเห็นใบที่อนุมัติแล้ว (ชื่อ + ประเภท) · ผู้ดูภาพรวมเห็นใบรออนุมัติด้วย */
router.get("/calendar", verifyToken, async (req, res) => {
  try {
    const from = L.parseDay(req.query.from) || L.parseDay(moment().utcOffset(7).subtract(3, "months").format("YYYY-MM-DD"));
    const to = L.parseDay(req.query.to) || L.parseDay(moment().utcOffset(7).add(12, "months").format("YYYY-MM-DD"));
    const statuses = canSeeAll(req) ? ["approved", "pending"] : ["approved"];
    const q = { status: { $in: statuses }, startDate: { $lte: to }, endDate: { $gte: from } };
    if (["service", "sales"].includes(req.query.dept)) q["person.department"] = { $in: [req.query.dept, ""] };
    const list = await LeaveRequest.find(q)
      .select("docNo status person type startDate endDate part days workDates substitute")
      .sort({ startDate: 1 }).limit(2000).lean();
    res.json({ leaves: list });
  } catch (err) {
    console.error("❌ ดึงปฏิทินการลาไม่สำเร็จ:", err);
    res.status(500).json({ message: "ดึงปฏิทินการลาไม่สำเร็จ" });
  }
});

/** วันลาคงเหลือ — ?userId= (ของคนอื่นต้องเป็นผู้ดูภาพรวม) · ?all=1 ทุกคน (ผู้อนุมัติ/ผู้ดูภาพรวม) */
router.get("/balances", verifyToken, async (req, res) => {
  try {
    const year = Number(req.query.year) || Number(todayKey().slice(0, 4));
    const cfg = await leaveConfig();
    if (req.query.all) {
      if (!canSeeAll(req)) return res.status(403).json({ message: "ไม่มีสิทธิ์ดูวันลาของทุกคน" });
      const users = await User.find({}).select("fname lname username rank role jobTitle imageUrl").sort({ fname: 1 }).lean();
      const ids = users.map((u) => String(u._id));
      const [usage, personal] = await Promise.all([usageOf(ids, year), personalQuotas(ids, year)]);
      return res.json({
        year,
        people: users.map((u) => ({
          ...snapshotOf(u), imageUrl: u.imageUrl || "", note: personal[String(u._id)]?.note || "", custom: personal[String(u._id)]?.quotas || {},
          rows: L.balanceRows({ companyQuotas: cfg.quotas, personal: personal[String(u._id)]?.quotas, ...(usage[String(u._id)] || {}) }),
        })),
      });
    }
    const userId = isId(req.query.userId) ? String(req.query.userId) : uidOf(req);
    if (userId !== uidOf(req) && !canSeeAll(req)) return res.status(403).json({ message: "ดูได้เฉพาะวันลาของตัวเอง" });
    res.json({ year, userId, rows: await balanceOf(userId, year, cfg) });
  } catch (err) {
    console.error("❌ ดึงวันลาคงเหลือไม่สำเร็จ:", err);
    res.status(500).json({ message: "ดึงวันลาคงเหลือไม่สำเร็จ" });
  }
});

const cleanQuotas = (raw) => {
  const out = {};
  Object.entries(raw || {}).forEach(([t, v]) => {
    if (!L.LEAVE_TYPES[t] || v === "" || v === null || v === undefined) return;
    const n = Number(v);
    if (Number.isFinite(n)) out[t] = n < 0 ? -1 : Math.min(366, Math.round(n * 2) / 2);
  });
  return out;
};

router.put("/quotas/:userId", verifyToken, async (req, res) => {
  try {
    if (!canApprove(req)) return res.status(403).json({ message: "ไม่มีสิทธิ์ตั้งโควตาวันลา" });
    if (!isId(req.params.userId)) return res.status(404).json({ message: "ไม่พบพนักงาน" });
    const year = Number(req.body?.year) || Number(todayKey().slice(0, 4));
    const quotas = cleanQuotas(req.body?.quotas);
    const me = actor(req);
    if (!Object.keys(quotas).length && !clean(req.body?.note)) await LeaveQuota.deleteOne({ userId: req.params.userId, year });
    else await LeaveQuota.findOneAndUpdate({ userId: req.params.userId, year }, { $set: { quotas, note: clean(req.body?.note, 300), updatedBy: me } }, { upsert: true });
    const cfg = await leaveConfig();
    res.json({ year, userId: req.params.userId, custom: quotas, rows: await balanceOf(req.params.userId, year, cfg) });
  } catch (err) {
    console.error("❌ ตั้งโควตาวันลาไม่สำเร็จ:", err);
    res.status(500).json({ message: "บันทึกไม่สำเร็จ" });
  }
});

router.put("/settings", verifyToken, async (req, res) => {
  try {
    if (!canApprove(req)) return res.status(403).json({ message: "ไม่มีสิทธิ์ตั้งค่าการลา" });
    const quotas = cleanQuotas(req.body?.quotas);
    const sickCertDays = Math.max(1, Math.min(30, Number(req.body?.sickCertDays) || L.SICK_CERT_DAYS));
    await LeaveSetting.findOneAndUpdate({ key: "main" }, { $set: { quotas, sickCertDays, updatedBy: actor(req) } }, { upsert: true });
    res.json({ ok: true, quotas, sickCertDays });
  } catch (err) {
    console.error("❌ ตั้งค่าการลาไม่สำเร็จ:", err);
    res.status(500).json({ message: "บันทึกไม่สำเร็จ" });
  }
});

router.get("/", verifyToken, async (req, res) => {
  try {
    const uid = uidOf(req);
    const q = {};
    if (!canSeeAll(req) || req.query.mine) q.$or = [{ "person.userId": uid }, { "createdBy.userId": uid }, { "substitute.userId": uid }];
    if (isId(req.query.userId) && canSeeAll(req)) q["person.userId"] = String(req.query.userId);
    const statuses = String(req.query.status || "").split(",").filter((s) => LeaveRequest.STATUS.includes(s));
    if (statuses.length) q.status = { $in: statuses };
    if (/^\d{4}$/.test(String(req.query.year || ""))) q.year = Number(req.query.year);
    const list = await LeaveRequest.find(q).select("-activityLog").sort({ startDate: -1, createdAt: -1 }).limit(1000).lean();
    res.json({ requests: list.map((d) => shape(req, d)) });
  } catch (err) {
    console.error("❌ ดึงรายการใบลาไม่สำเร็จ:", err);
    res.status(500).json({ message: "ดึงรายการไม่สำเร็จ" });
  }
});

router.post("/", verifyToken, async (req, res) => {
  try {
    const me = actor(req);
    let personUser = req.user;
    if (isId(req.body?.userId) && String(req.body.userId) !== uidOf(req)) {
      if (!canApprove(req)) return res.status(403).json({ message: "ยื่นใบลาแทนคนอื่นได้เฉพาะผู้อนุมัติการลา" });
      personUser = await User.findById(req.body.userId).select("fname lname username rank role jobTitle").lean();
      if (!personUser) return res.status(404).json({ message: "ไม่พบพนักงาน" });
    }
    const built = await buildFields(req, req.body || {}, { personUser });
    if (built.error) return res.status(built.status || 400).json({ message: built.error, code: built.code });
    const doc = new LeaveRequest({
      docNo: await nextDocNo(), status: "pending", person: snapshotOf(personUser), ...built.fields, createdBy: me, submittedAt: new Date(),
    });
    const onBehalf = doc.person.userId !== me.userId;
    log(doc, "created", `${onBehalf ? `ยื่นแทน ${doc.person.fullName} · ` : ""}${typeLabel(doc.type)} ${rangeText(doc)} (${L.daysText(doc.days)})${doc.overQuota ? " · เกินโควตา (ผู้อนุมัติยืนยัน)" : ""}`, me);
    await saveWithDocNo(doc);

    notifyCap("approveLeave", me, { title: "📝 ใบลารออนุมัติ", body: `${lineOf(doc)}${doc.reason ? `\nเหตุผล: ${doc.reason}` : ""}`, url: urlOf(doc), tag: `leave-${doc._id}`, renotify: true });
    if (onBehalf) notify([doc.person.userId], me, { title: `🗓️ ${me.name} ยื่นใบลาให้คุณ`, body: lineOf(doc), url: urlOf(doc), tag: `leave-${doc._id}` });
    if (doc.substitute?.userId) notify([doc.substitute.userId], me, { title: `🤝 ${doc.person.name} ฝากงานให้คุณดูแลระหว่างลา`, body: `${typeLabel(doc.type)} ${rangeText(doc)}${doc.handover ? `\n${doc.handover}` : ""}`, url: urlOf(doc), tag: `leave-sub-${doc._id}` });
    res.status(201).json({ request: shape(req, doc) });
  } catch (err) {
    console.error("❌ ยื่นใบลาไม่สำเร็จ:", err);
    res.status(500).json({ message: "ยื่นใบลาไม่สำเร็จ" });
  }
});

// ══ /:id ══════════════════════════════════════════════════════════════════

const loadVisible = async (req, res) => {
  if (!isId(req.params.id)) { res.status(404).json({ message: "ไม่พบใบลานี้" }); return null; }
  const doc = await LeaveRequest.findById(req.params.id);
  if (!doc) { res.status(404).json({ message: "ไม่พบใบลานี้" }); return null; }
  if (!canSee(req, doc)) { res.status(403).json({ message: "คุณไม่มีสิทธิ์ดูใบลานี้" }); return null; }
  return doc;
};
/** ใบ + งานที่ตรงวันลา (ผู้ดูภาพรวม/เจ้าของ) + ยอดคงเหลือประเภทนี้ */
const detailOf = async (req, doc) => {
  const showJobs = canSeeAll(req) || isMine(req, doc) || canReassign(req);
  const [jobs, cfg] = await Promise.all([showJobs && doc.status !== "cancelled" && doc.status !== "rejected" ? jobsDuring(doc) : [], leaveConfig()]);
  const balance = (await balanceOf(doc.person.userId, doc.year, cfg)).find((b) => b.type === doc.type) || null;
  return { request: shape(req, doc), jobs, balance };
};

router.get("/:id", verifyToken, async (req, res) => {
  try {
    const doc = await loadVisible(req, res);
    if (!doc) return;
    res.json(await detailOf(req, doc));
  } catch (err) {
    console.error("❌ ดึงใบลาไม่สำเร็จ:", err);
    res.status(500).json({ message: "ดึงใบลาไม่สำเร็จ" });
  }
});

router.put("/:id", verifyToken, async (req, res) => {
  try {
    const doc = await loadVisible(req, res);
    if (!doc) return;
    if (!(isMine(req, doc) || canApprove(req))) return res.status(403).json({ message: "แก้ได้เฉพาะเจ้าของใบ" });
    if (!["pending", "rejected"].includes(doc.status)) return res.status(409).json({ message: "แก้ได้เฉพาะใบที่รออนุมัติ/ไม่อนุมัติ — ใบที่อนุมัติแล้วให้ยกเลิกแล้วยื่นใหม่" });
    const personUser = await User.findById(doc.person.userId).select("fname lname username rank role jobTitle").lean();
    if (!personUser) return res.status(404).json({ message: "ไม่พบพนักงาน" });
    const built = await buildFields(req, req.body || {}, { personUser, excludeId: doc._id });
    if (built.error) return res.status(built.status || 400).json({ message: built.error, code: built.code });
    const me = actor(req);
    const resubmit = doc.status === "rejected";
    Object.assign(doc, built.fields);
    doc.status = "pending";
    if (resubmit) { doc.rejectedBy = { userId: "", name: "" }; doc.rejectedAt = null; doc.submittedAt = new Date(); }
    log(doc, resubmit ? "resubmitted" : "edited", `${typeLabel(doc.type)} ${rangeText(doc)} (${L.daysText(doc.days)})`, me);
    await doc.save();
    if (resubmit) notifyCap("approveLeave", me, { title: "📝 ใบลาส่งใหม่ รออนุมัติ", body: lineOf(doc), url: urlOf(doc), tag: `leave-${doc._id}`, renotify: true });
    res.json(await detailOf(req, doc));
  } catch (err) {
    console.error("❌ แก้ใบลาไม่สำเร็จ:", err);
    res.status(500).json({ message: "บันทึกไม่สำเร็จ" });
  }
});

// ── ใบรับรองแพทย์ / เอกสารประกอบ ─────────────────────────────────────────
const upload = multer({ storage: multer.memoryStorage(), fileFilter, limits });
const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"];
const MAX_FILES = 10;
const uploadFile = (file, folder) => new Promise((resolve, reject) => {
  const isImage = IMAGE_TYPES.includes(file.mimetype);
  const name = Buffer.from(file.originalname || "file", "latin1").toString("utf8");
  const stream = cloudinary.uploader.upload_stream(
    { resource_type: isImage ? "image" : "raw", folder, public_id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}${isImage ? "" : `_${name.replace(/[^\w\-.]/g, "_")}`}` },
    (err, r) => (err ? reject(err) : resolve({ url: r.secure_url, publicId: r.public_id, name, type: file.mimetype })),
  );
  streamifier.createReadStream(file.buffer).pipe(stream);
});

router.post("/:id/files", verifyToken, upload.array("files", MAX_FILES), async (req, res) => {
  try {
    const doc = await loadVisible(req, res);
    if (!doc) return;
    if (!(isMine(req, doc) || canApprove(req))) return res.status(403).json({ message: "แนบไฟล์ได้เฉพาะเจ้าของใบ" });
    if (doc.status === "cancelled") return res.status(409).json({ message: "ใบนี้ยกเลิกแล้ว" });
    const files = req.files || [];
    if (!files.length) return res.status(400).json({ message: "ไม่มีไฟล์" });
    if ((doc.attachments || []).length + files.length > MAX_FILES) return res.status(400).json({ message: `แนบได้ไม่เกิน ${MAX_FILES} ไฟล์ต่อใบ` });
    const me = actor(req);
    const out = await Promise.all(files.map((f) => uploadFile(f, `leave/${doc._id}`)));
    out.forEach((a) => doc.attachments.push({ ...a, uploadedAt: new Date(), uploadedBy: me.name }));
    log(doc, "files", `แนบเอกสาร ${out.length} ไฟล์`, me);
    await doc.save();
    res.json(await detailOf(req, doc));
  } catch (err) {
    console.error("❌ แนบไฟล์ใบลาไม่สำเร็จ:", err);
    res.status(500).json({ message: "อัปโหลดไม่สำเร็จ" });
  }
});

router.delete("/:id/files/:fileId", verifyToken, async (req, res) => {
  try {
    const doc = await loadVisible(req, res);
    if (!doc) return;
    if (!(isMine(req, doc) || canApprove(req)) || doc.status === "cancelled") return res.status(409).json({ message: "ลบไฟล์ไม่ได้" });
    const f = doc.attachments.id(req.params.fileId);
    if (!f) return res.status(404).json({ message: "ไม่พบไฟล์" });
    const pid = f.publicId;
    const raw = f.type && !IMAGE_TYPES.includes(f.type);
    const name = f.name || "";
    f.deleteOne();
    log(doc, "files", `ลบเอกสาร ${name}`, actor(req));
    await doc.save();
    if (pid) cloudinary.uploader.destroy(pid, { resource_type: raw ? "raw" : "image" }).catch(() => {});
    res.json(await detailOf(req, doc));
  } catch (err) {
    console.error("❌ ลบไฟล์ใบลาไม่สำเร็จ:", err);
    res.status(500).json({ message: "ลบไม่สำเร็จ" });
  }
});

// ── อนุมัติ / ไม่อนุมัติ / ยกเลิก ─────────────────────────────────────────
router.post("/:id/approve", verifyToken, async (req, res) => {
  try {
    if (!canApprove(req)) return res.status(403).json({ message: "คุณไม่มีสิทธิ์อนุมัติใบลา" });
    const doc = await loadVisible(req, res);
    if (!doc) return;
    if (doc.status !== "pending") return res.status(409).json({ message: "อนุมัติได้เฉพาะใบที่รออนุมัติ" });
    if (doc.person.userId === uidOf(req) && !can(req.user, "approveOwnExpense")) return res.status(403).json({ message: "อนุมัติใบลาของตัวเองไม่ได้ — ให้ผู้อนุมัติท่านอื่นอนุมัติ" });
    const me = actor(req);
    const note = clean(req.body?.note, 500);
    doc.status = "approved";
    doc.approvedBy = me;
    doc.approvedAt = new Date();
    doc.approveNote = note;
    log(doc, "approved", `อนุมัติ${note ? ` · ${note}` : ""}`, me);
    await doc.save();
    dropUncoveredCache();
    const out = await detailOf(req, doc);
    notify([doc.person.userId, doc.createdBy.userId], me, { title: "✅ ใบลาได้รับอนุมัติ", body: `${typeLabel(doc.type)} ${rangeText(doc)} (${L.daysText(doc.days)})${note ? `\n${note}` : ""}`, url: urlOf(doc), tag: `leave-${doc._id}`, renotify: true });
    if (doc.substitute?.userId) notify([doc.substitute.userId], me, { title: `🤝 ${doc.person.name} ลาได้รับอนุมัติแล้ว — คุณเป็นคนแทน`, body: `${typeLabel(doc.type)} ${rangeText(doc)}${doc.handover ? `\n${doc.handover}` : ""}`, url: urlOf(doc), tag: `leave-sub-${doc._id}` });
    // ✅ มีงานในตารางตรงวันลา → ปลุกคนจัดคิวงานให้หาคนแทน
    const future = out.jobs.filter((j) => j.overlapDays.some((k) => k >= todayKey()));
    if (future.length) notifyCap("assignDispatch", me, { title: `👷 ${doc.person.name} ลา — มี ${future.length} งานต้องหาคนแทน`, body: `${typeLabel(doc.type)} ${rangeText(doc)}\n${future.slice(0, 3).map((j) => `• ${j.title} · ${j.site}`).join("\n")}`, url: urlOf(doc), tag: `leave-jobs-${doc._id}`, renotify: true });
    res.json(out);
  } catch (err) {
    console.error("❌ อนุมัติใบลาไม่สำเร็จ:", err);
    res.status(500).json({ message: "อนุมัติไม่สำเร็จ" });
  }
});

router.post("/:id/reject", verifyToken, async (req, res) => {
  try {
    if (!canApprove(req)) return res.status(403).json({ message: "คุณไม่มีสิทธิ์พิจารณาใบลา" });
    const doc = await loadVisible(req, res);
    if (!doc) return;
    if (doc.status !== "pending") return res.status(409).json({ message: "พิจารณาได้เฉพาะใบที่รออนุมัติ" });
    const reason = clean(req.body?.reason, 500);
    if (!reason) return res.status(400).json({ message: "กรุณาระบุเหตุผลที่ไม่อนุมัติ" });
    const me = actor(req);
    doc.status = "rejected";
    doc.rejectedBy = me;
    doc.rejectedAt = new Date();
    doc.rejectReason = reason;
    log(doc, "rejected", `ไม่อนุมัติ · ${reason}`, me);
    await doc.save();
    notify([doc.person.userId, doc.createdBy.userId], me, { title: "↩️ ใบลาไม่ได้รับอนุมัติ", body: `${typeLabel(doc.type)} ${rangeText(doc)}\nเหตุผล: ${reason}`, url: urlOf(doc), tag: `leave-${doc._id}`, renotify: true });
    res.json(await detailOf(req, doc));
  } catch (err) {
    console.error("❌ ไม่อนุมัติใบลาไม่สำเร็จ:", err);
    res.status(500).json({ message: "บันทึกไม่สำเร็จ" });
  }
});

/** ยกเลิก — เจ้าของ: ใบรออนุมัติ/ไม่อนุมัติ หรือใบอนุมัติแล้วที่ยังไม่ถึงวันลา · ผู้อนุมัติ: ทุกใบที่ยังไม่ยกเลิก */
router.post("/:id/cancel", verifyToken, async (req, res) => {
  try {
    const doc = await loadVisible(req, res);
    if (!doc) return;
    if (doc.status === "cancelled") return res.status(409).json({ message: "ใบนี้ยกเลิกแล้ว" });
    const notStarted = L.dayKeyOf(doc.startDate) > todayKey();
    const ownerCan = isMine(req, doc) && (["pending", "rejected"].includes(doc.status) || (doc.status === "approved" && notStarted));
    if (!ownerCan && !canApprove(req)) {
      return res.status(409).json({ message: doc.status === "approved" ? "ถึงวันลาแล้ว — ให้ผู้อนุมัติการลายกเลิกให้" : "ยกเลิกใบนี้ไม่ได้" });
    }
    const me = actor(req);
    const reason = clean(req.body?.reason, 500);
    const wasApproved = doc.status === "approved";
    doc.status = "cancelled";
    doc.cancelledBy = me;
    doc.cancelledAt = new Date();
    doc.cancelReason = reason;
    log(doc, "cancelled", `ยกเลิก${reason ? ` · ${reason}` : ""}`, me);
    await doc.save();
    dropUncoveredCache();
    const payload = { title: "🚫 ยกเลิกใบลา", body: `${lineOf(doc)}${reason ? `\n${reason}` : ""}`, url: urlOf(doc), tag: `leave-${doc._id}` };
    notify([doc.person.userId, doc.createdBy.userId, doc.substitute?.userId], me, payload);
    if (wasApproved) notifyCap("approveLeave", me, payload);
    res.json(await detailOf(req, doc));
  } catch (err) {
    console.error("❌ ยกเลิกใบลาไม่สำเร็จ:", err);
    res.status(500).json({ message: "ยกเลิกไม่สำเร็จ" });
  }
});

/**
 * เปลี่ยนคนในงานที่ตรงกับวันลาให้คนแทน — หัวหน้าทีมเข้างาน (team/resPerson) หรือลูกทีม (teamMembers)
 * ✅ บันทึกประวัติในงาน (activityLog) + ในใบลา · แจ้งเตือนคนแทนพร้อมลิงก์ไปการ์ดงาน (กดรับทราบได้ที่นั่น)
 * ⚠️ คนแทนลาวันเดียวกัน → 409 (ส่ง force=true เพื่อยืนยัน) · คนแทนอยู่ในทีมงานนั้นอยู่แล้ว (ลูกทีม) → ย้ายขึ้นเป็นหัวหน้าทีม
 */
router.post("/:id/reassign", verifyToken, async (req, res) => {
  try {
    if (!canReassign(req)) return res.status(403).json({ message: "คุณไม่มีสิทธิ์จัดคนเข้างาน" });
    const doc = await loadVisible(req, res);
    if (!doc) return;
    if (!["pending", "approved"].includes(doc.status)) return res.status(409).json({ message: "ใบลานี้ไม่ได้อยู่ในสถานะที่ต้องหาคนแทน" });
    const { eventId, toUserId } = req.body || {};
    if (!isId(eventId) || !isId(toUserId)) return res.status(400).json({ message: "เลือกงานและคนแทน" });
    if (String(toUserId) === doc.person.userId) return res.status(400).json({ message: "คนแทนต้องเป็นคนอื่น" });
    const jobs = await jobsDuring(doc);
    const job = jobs.find((j) => j._id === String(eventId));
    if (!job) return res.status(404).json({ message: "งานนี้ไม่ได้ตรงกับวันลา หรือเปลี่ยนคนไปแล้ว" });
    const to = await User.findById(toUserId).select("fname lname username rank role").lean();
    if (!to) return res.status(404).json({ message: "ไม่พบพนักงาน" });
    if (!req.body?.force) {
      const busy = await LeaveRequest.findOne({ "person.userId": String(to._id), status: { $in: ["pending", "approved"] }, workDates: { $in: job.overlapDays } }).select("docNo type").lean();
      if (busy) return res.status(409).json({ code: "SUB_ON_LEAVE", message: `${shortName(to)} ก็ลาวันเดียวกัน (${typeLabel(busy.type)} ${busy.docNo}) — ยืนยันจะเลือกคนนี้ไหม` });
    }
    const ev = await CalendarEvent.findById(eventId);
    if (!ev) return res.status(404).json({ message: "ไม่พบงาน" });
    const me = actor(req);
    const toId = String(to._id);
    const toName = shortName(to);
    const from = { userId: doc.person.userId, name: doc.person.name };
    const at = new Date();
    if (job.role === "head") {
      const before = ev.team || "-";
      ev.team = toName;
      ev.resPerson = toId;
      ev.teamMembers = (ev.teamMembers || []).filter((m) => m.userId !== toId && m.name !== toName);
      ev.ackDeclined = null;
      ev.activityLog.push({ action: "team_changed", userId: me.userId, userName: me.name, timestamp: at, detail: `หัวหน้าทีมเข้างาน: ${before} → ${toName} (แทน ${doc.person.name} ที่${typeLabel(doc.type)} ${doc.docNo})` });
    } else {
      const members = (ev.teamMembers || []).filter((m) => m.userId !== doc.person.userId);
      const alreadyIn = members.some((m) => m.userId === toId) || ev.resPerson === toId;
      ev.teamMembers = alreadyIn ? members : [...members, { userId: toId, name: toName }];
      ev.activityLog.push({ action: "team_member_changed", userId: me.userId, userName: me.name, timestamp: at, detail: `ลูกทีม: ${doc.person.name} → ${toName} (${typeLabel(doc.type)} ${doc.docNo})` });
    }
    await ev.save();
    doc.reassignments.push({ eventId: String(ev._id), title: job.title, site: job.site, jobNo: job.jobNo, date: job.start, role: job.role, from, to: { userId: toId, name: toName }, by: me, at });
    log(doc, "reassigned", `${job.title} · ${job.site} → ${toName}${job.role === "head" ? " (หัวหน้าทีม)" : " (ลูกทีม)"}`, me);
    await doc.save();
    dropUncoveredCache();
    if (job.role === "head") notifyAssigned(ev, toId, "head", me.name, me.userId);
    else notify([toId], me, { title: `📋 ${me.name} เพิ่มคุณเข้าทีมงาน (แทน ${doc.person.name})`, body: `${job.title} · ${job.site} · ${thDay(job.start)}`, url: `/operation/${ev._id}`, tag: `assign-member-${ev._id}`, renotify: true });
    notify([doc.person.userId], me, { title: `🔁 งานช่วงลาของคุณมีคนแทนแล้ว`, body: `${job.title} · ${job.site} → ${toName}`, url: urlOf(doc), tag: `leave-re-${doc._id}` });
    res.json(await detailOf(req, doc));
  } catch (err) {
    console.error("❌ เปลี่ยนคนแทนไม่สำเร็จ:", err);
    res.status(500).json({ message: "เปลี่ยนคนแทนไม่สำเร็จ" });
  }
});

module.exports = router;
module.exports.__test = { jobsDuring };

/**
 * /api/attendance — เช็คอินเข้างานของช่าง (10 ต.ค. 2569)
 *
 *   GET  /event/:eventId              บันทึกเช็คอินของงานนี้ (?group=1 = ทั้งงานหลายวัน · ?site=1 = พิกัดหน้างานด้วย)
 *   GET  /                            รายการ (แอดมินเห็นทุกคน · คนอื่นเห็นของตัวเอง) ?from&to&userId&pending=1
 *   POST /check-in                    เช็คอิน { eventId, gps, lat, lng, accuracy, note, photoIds[] }
 *   POST /:id/check-out               ออกงาน + สรุปผล { result, summary, issues, solution, partsNeeded, photoIds[], gps…, outAt (เฉพาะลืมกดข้ามวัน) }
 *   PUT  /:id/check-out               แก้สรุปออกงาน (เจ้าของ · ภายใน 24 ชม.) { result, summary, issues, solution, partsNeeded, photoIds[] }
 *   POST /:id/corrections             ขอแก้เวลา { field, toAt, reason } (แอดมินยื่น = อนุมัติทันที)
 *   PUT  /:id/corrections/:cid        แอดมินอนุมัติ/ไม่อนุมัติ { decision, note }
 *
 * 🔁 (ธ.ค. 2569) กลับมามี "ออกงาน" แต่เป็นการสรุปผลรายคนต่อวัน (ไม่ใช่สถานะค้าง) — ไม่บล็อกการเข้างานงานถัดไป
 * 🧹 (11 ต.ค. 2569 ผู้ใช้: "ตัดระบบเช็คเอาต์ออก ช่างต้องวิ่งหลายงาน ทำงานได้ยาก")
 *    ตัดเช็คเอาต์ออกทั้งหมด (route /mine/active และ /:id/check-out) — เช็คอิน = บันทึกการมาถึงหน้างาน 1 ครั้ง/งาน/วัน
 *    ไม่มีสถานะ "ค้างเช็คอิน" ช่างไปงานถัดไปได้เลย · สรุปงาน/Service Report ทำที่ "เอกสารประจำงาน" ตามขั้นตอนเดิม
 *    ⚠️ ข้อมูลเช็คเอาต์ของรายการเก่า (checkOut.*) ยังอยู่ หน้าจอแสดงให้ถ้ามี
 *
 * 🔒 เวลาเช็คอิน = เวลา server ตอนรับคำขอเสมอ — ไม่มีช่องรับเวลาจากเครื่องช่าง
 *    แก้เวลาได้ทางเดียวคือคำขอแก้เวลา → แอดมินอนุมัติ (เก็บประวัติทุกครั้งใน corrections)
 * 🔗 เชื่อมกับระบบเดิม: Events.checkedInAt · สถานะ → "กำลังดำเนินการ" · activityLog (check_in/time_corrected)
 *    · รูปหน้างานเข้า "ไฟล์แนบ" (sitePhotoFiles) ของงาน · เช็คอิน = รับทราบงานไปในตัว
 */
const express = require("express");
const mongoose = require("../db");
const Attendance = require("../models/Attendance");
const CalendarEvent = require("../models/Events");
const Customer = require("../models/Customer");
const verifyToken = require("../middleware/auth");
const { can, SUPERVISOR_ROLES, effectiveCapabilities } = require("../config/roles");
const { sendPushToUsers, sendPushToRoles } = require("../services/PushNotify");
const { resolveMapUrl } = require("../services/mapEmbed");
// 🔁 (19 ธ.ค. 2569 "ชื่อซ้ำแล้วระบบงง") จับคู่คนด้วยรหัสก่อน — utils/personMatch.js
const { isLead, isResponsibleSlot, isMember } = require("../utils/personMatch");
const { covers, coveringSibling, moveSitePhotos, healOffSchedule, rangeLabel } = require("../services/attendanceSession");

/** ✅ (11 พ.ย. 2569) ก่อนส่งบันทึกเข้างาน — ย้ายบันทึกที่อยู่ผิดช่วงวันของงานเดียวกันไปช่วงที่ถูก (ดู services/attendanceSession.js) */
async function healGroups(jobGroupIds) {
  const ids = [...new Set((jobGroupIds || []).filter(Boolean))].slice(0, 100);
  if (!ids.length) return 0;
  try {
    const off = await Attendance.find({ jobGroupId: { $in: ids }, offSchedule: true }).select("_id eventId jobGroupId userId userName offSchedule checkIn.at checkIn.photos checkOut.photos").lean();
    return await healOffSchedule(off);
  } catch (err) {
    console.error("ย้ายบันทึกเข้างานที่อยู่ผิดช่วงไม่สำเร็จ:", err.message);
    return 0;
  }
}

const router = express.Router();
// ออกงานห่างจุดเข้างานไม่เกินนี้ = ถือว่าตรงจุดเดิม (เผื่อความคลาดเคลื่อน GPS ในอาคาร)
const SAME_SPOT_M = 300;

const CLOSED = "ดำเนินการเสร็จสิ้น";

const personName = (u) => [u?.fname, u?.lname].filter(Boolean).join(" ") || u?.username || "ผู้ใช้";
const jobLabelOf = (ev) => `${ev.title || "งาน"} · ${ev.site || ev.company || "-"}`;
const groupFilter = (ev) => (ev.jobGroupId ? { jobGroupId: ev.jobGroupId } : { _id: ev._id });
const canApprove = (user) => can(user, "approveJobs");
const approverRanks = () => effectiveCapabilities().approveJobs || SUPERVISOR_ROLES;

/** ช่างที่ได้รับมอบหมายงานนี้ (หัวหน้าทีม · ลูกทีม · ผู้รับผิดชอบ) — ตรงกับ isParticipant ใน jobflow.js */
const isParticipant = (ev, user, userId) => {
  const uid = String(userId || "");
  const fname = user?.fname || "";
  return Boolean(isLead(ev, uid, fname) || isResponsibleSlot(ev, uid, fname) || isMember(ev, uid, fname));
};

/**
 * ✅ (10 ต.ค. 2569 ผู้ใช้: "เช็คอินให้ยึดหัวหน้าทีมเป็นหลัก แสดงชื่อลูกทีมด้วย ต้องสอดคล้องกับงานใน event ไม่ใช่กดก่อนได้ ต้องตามขั้นตอน")
 *    คนที่เช็คอิน/เช็คเอาต์ได้ = "หัวหน้าทีมเข้างาน" ของวันนั้น (resPerson / team) เท่านั้น — 1 บันทึกต่อทีมต่อวัน
 */
const isTeamHead = (ev, user, userId) =>
  Boolean(
    isLead(ev, userId, user?.fname || "") ||
    (!ev.team && !ev.resPerson && isResponsibleSlot(ev, userId, user?.fname || ""))
  );
/** ✅ (4 พ.ย. 2569 ผู้ใช้: "การบันทึกเข้างาน ให้แยกทุกคนต้องกดเข้างานเองด้วย แยกเป็นบุคคล ไม่ต้องแค่หัวหน้าทีม")
 *    ผู้ปฏิบัติงานทุกคน (หัวหน้าทีม + ลูกทีม) บันทึกเข้างานของตัวเอง — 1 บันทึกต่อคนต่อวัน */
const isOnTeam = (ev, user, userId) =>
  isTeamHead(ev, user, userId) ||
  isMember(ev, userId, user?.fname || "");
const membersOf = (ev) => [...new Set((ev.teamMembers || []).map((m) => m?.name).filter((n) => n && n !== ev.team))];

/**
 * บันทึกเก่า (ก่อนเก็บทีมไว้ในรายการ) — เติมหัวหน้าทีม/ลูกทีมจากงานตอนอ่าน ให้หน้าจอแสดงทีมได้ทุกรายการ
 * ⚠️ แค่เติมในคำตอบ ไม่เขียนกลับฐานข้อมูล
 */
async function withTeam(rows) {
  const need = rows.filter((r) => !r.team?.head);
  if (!need.length) return rows;
  const evs = await CalendarEvent.find({ _id: { $in: [...new Set(need.map((r) => String(r.eventId)))] } }).select("team teamMembers").lean();
  const byId = new Map(evs.map((e) => [String(e._id), e]));
  need.forEach((r) => {
    const ev = byId.get(String(r.eventId));
    r.team = { head: ev?.team || "", members: ev ? membersOf(ev) : [] };
  });
  return rows;
}

/** วันที่ตามเวลาไทย "YYYY-MM-DD" */
const bkkDay = (d) => new Date(new Date(d).getTime() + 7 * 3600 * 1000).toISOString().slice(0, 10);
const addDays = (day, n) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const thTime = (d) => new Date(d).toLocaleString("th-TH", { timeZone: "Asia/Bangkok", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

/** ระยะทางบนผิวโลก (เมตร) */
function haversineM(a, b) {
  const R = 6371000;
  const toRad = (x) => (x * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(s)));
}

/** พิกัดหน้างานจากลิงก์ Google Maps ในทะเบียนลูกค้า — หาไม่ได้/ช้าเกิน 4 วิ = null (ไม่บล็อกการเช็คอิน) */
async function siteCoordsOf(ev) {
  try {
    const cust = await Customer.findOne({ cCompany: ev.company || "", cSite: ev.site || "" }).select("mapUrl").lean()
      || await Customer.findOne({ cSite: ev.site || "" }).select("mapUrl").lean();
    if (!cust?.mapUrl) return null;
    const r = await Promise.race([
      resolveMapUrl(cust.mapUrl),
      new Promise((resolve) => setTimeout(() => resolve(null), 4000)),
    ]);
    return r && Number.isFinite(r.lat) && Number.isFinite(r.lng) ? { lat: r.lat, lng: r.lng } : null;
  } catch {
    return null;
  }
}

/** อ่านตำแหน่งจากคำขอ — ค่าพิกัดผิดรูปแบบถือว่าไม่มี */
function readStamp(body = {}, site) {
  const lat = Number(body.lat);
  const lng = Number(body.lng);
  const ok = body.gps === "ok" && Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
  const stamp = {
    at: new Date(), // 🔒 เวลา server เท่านั้น
    gps: ok ? "ok" : body.gps === "denied" ? "denied" : "unavailable",
  };
  if (ok) {
    stamp.lat = lat;
    stamp.lng = lng;
    const acc = Number(body.accuracy);
    if (Number.isFinite(acc) && acc >= 0) stamp.accuracy = Math.round(acc);
    if (site) stamp.distanceM = haversineM(site, { lat, lng });
  }
  return stamp;
}

/**
 * ไฟล์ที่ส่งมา (fileId) ต้องเป็นไฟล์ในงานนี้จริง
 * @param list  รายการไฟล์ของงาน (sitePhotoFiles = รูป/ไฟล์หน้างาน · reportFiles = Service Report)
 * @param stage ติดป้าย "before"/"after" ให้หน้ารูปหน้างานแสดงได้ (เฉพาะรูปหน้างาน)
 * 🐛 (27 ธ.ค. 2569 ผู้ใช้: "อัพรูปไปหลายๆ รูปแต่ในบันทึกขึ้นไม่ตรง") เดิมตัดเหลือ 20 รูปเงียบๆ — ตอนนี้ผู้เรียกต้องเช็คว่าได้ครบตามที่ส่งมา
 */
const MAX_CHECKIN_PHOTOS = 50;
const wantIds = (ids) => [...new Set((Array.isArray(ids) ? ids : []).map(String))];
function takeFiles(list, ids, stage) {
  const want = new Set(wantIds(ids));
  const out = [];
  (list || []).forEach((f) => {
    if (!want.has(String(f._id))) return;
    if (stage) f.stage = stage;
    out.push({ fileId: String(f._id), fileUrl: f.fileUrl, fileName: f.fileName, fileType: f.fileType, ...(f.uploadedAt ? { uploadedAt: f.uploadedAt } : {}) });
  });
  return out;
}

const minutesBetween = (a, b) => Math.max(0, Math.round((new Date(b) - new Date(a)) / 60000));
const distText = (m) => (m == null ? "" : m >= 1000 ? `${(m / 1000).toFixed(1)} กม.` : `${m} ม.`);

/** ให้ checkedInAt/checkedOutAt ของงานตรงกับบันทึกจริง (เช็คอินแรกสุด · เช็คเอาต์ล่าสุด) */
async function syncEventTimes(eventId) {
  const rows = await Attendance.find({ eventId }).select("checkIn.at checkOut.at status").lean();
  const ins = rows.map((r) => r.checkIn?.at).filter(Boolean).map((d) => new Date(d).getTime());
  const outs = rows.filter((r) => r.status === "checked_out").map((r) => r.checkOut?.at).filter(Boolean).map((d) => new Date(d).getTime());
  await CalendarEvent.updateOne({ _id: eventId }, {
    $set: {
      checkedInAt: ins.length ? new Date(Math.min(...ins)) : null,
      checkedOutAt: outs.length ? new Date(Math.max(...outs)) : null,
    },
  });
}

// ── บันทึกเข้างานของหลายงานในคำขอเดียว ────────────────────────────────────────
// ✅ (11 ต.ค. 2569 แก้แอพช้า) การ์ดงานแต่ละใบ (งานของฉัน/การดำเนินงาน) เคยยิง /event/:id ของตัวเอง
//    หน้าเดียวจึงยิงหลายสิบคำขอพร้อมกัน — หน้าเว็บรวมเป็นคำขอเดียวผ่านเส้นนี้ (ดู AttendanceService.ofEvent)
//    ⚠️ ต้องอยู่ก่อน "/event/:eventId" · งานที่ไม่มีสิทธิ์ดู = ไม่ส่งกลับ (หน้าจอแสดงว่ายังไม่มีบันทึก)
router.get("/events", verifyToken, async (req, res) => {
  try {
    const ids = [...new Set(String(req.query.ids || "").split(",").filter((x) => /^[a-f0-9]{24}$/i.test(x)))].slice(0, 300);
    if (!ids.length) return res.json({ byEvent: {}, serverNow: new Date() });
    const evs = await CalendarEvent.find({ _id: { $in: ids } }).select("jobGroupId resPerson responsiblePersonId team responsiblePerson teamMembers userId").lean();
    const all = can(req.user, "viewAllJobs");
    const allowedEvs = evs.filter((ev) => all || isParticipant(ev, req.user, req.userId) || String(ev.userId) === String(req.userId));
    const allowed = allowedEvs.map((ev) => ev._id);
    await healGroups(allowedEvs.map((ev) => ev.jobGroupId));
    const rows = allowed.length ? await withTeam(await Attendance.find({ eventId: { $in: allowed } }).sort({ "checkIn.at": -1 }).lean()) : [];
    const byEvent = {};
    allowed.forEach((id) => { byEvent[String(id)] = []; });
    rows.forEach((r) => { (byEvent[String(r.eventId)] ||= []).push(r); });
    res.json({ byEvent, serverNow: new Date() });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "โหลดข้อมูลไม่สำเร็จ" });
  }
});

// ── บันทึกเข้า-ออกของงาน ────────────────────────────────────────────────────
router.get("/event/:eventId", verifyToken, async (req, res) => {
  try {
    const ev = await CalendarEvent.findById(req.params.eventId).select("jobGroupId resPerson responsiblePersonId team responsiblePerson teamMembers userId company site").lean();
    if (!ev) return res.status(404).json({ message: "ไม่พบงาน" });
    if (!can(req.user, "viewAllJobs") && !isParticipant(ev, req.user, req.userId) && String(ev.userId) !== String(req.userId)) {
      return res.status(403).json({ message: "ไม่มีสิทธิ์ดูข้อมูลงานนี้" });
    }
    if (ev.jobGroupId) await healGroups([ev.jobGroupId]);
    const filter = req.query.group === "1" && ev.jobGroupId ? { jobGroupId: ev.jobGroupId } : { eventId: ev._id };
    const rows = await withTeam(await Attendance.find(filter).sort({ "checkIn.at": -1 }).lean());
    // ?site=1 — พิกัดหน้างาน ให้หน้าเช็คอินบอกระยะห่างได้ก่อนกดยืนยัน (ไม่ส่งมา = ไม่เสียเวลาแปลงลิงก์)
    const site = req.query.site === "1" ? await siteCoordsOf(ev) : undefined;
    res.json({ attendance: rows, site, serverNow: new Date() });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "โหลดข้อมูลไม่สำเร็จ" });
  }
});

// ── รายการ (รายงาน/คำขอแก้เวลา) ────────────────────────────────────────────
router.get("/", verifyToken, async (req, res) => {
  try {
    const all = can(req.user, "viewAllJobs") || canApprove(req.user);
    // หน้างานค้างใช้ผลล่าสุดของช่างแต่ละคนในแต่ละช่วงงาน ไม่ตัดที่ 1,000 รายการของหน้าประวัติ
    if (req.query.scope === "backlog") {
      const match = { "checkIn.at": { $type: "date" } };
      if (!all) match.userId = Attendance.schema.path("userId").cast(req.userId);
      const visits = await Attendance.aggregate([
        { $match: match },
        { $sort: { "checkIn.at": -1, _id: -1 } },
        { $project: {
          userId: 1, userName: 1, eventId: 1, "checkIn.at": 1, "checkOut.at": 1,
          "checkOut.result": 1, "checkOut.summary": 1, "checkOut.issues": 1, "checkOut.solution": 1, "checkOut.partsNeeded": 1,
        } },
        { $group: { _id: { event: "$eventId", worker: "$userId" }, latest: { $first: "$$ROOT" } } },
        { $replaceRoot: { newRoot: "$latest" } },
      ]).allowDiskUse(true);
      const active = new Set((await CalendarEvent.distinct("_id", {
        _id: { $in: visits.map(v => v.eventId) }, status: { $ne: CLOSED },
        cancelledAt: null, department: { $ne: "sales" }, unscheduled: { $ne: true },
      })).map(String));
      return res.json({ latestVisits: visits.filter(v => active.has(String(v.eventId))), serverNow: new Date() });
    }
    const q = {};
    if (!all) q.userId = req.userId;
    else if (req.query.userId) q.userId = req.query.userId;
    if (req.query.pending === "1") q.hasPendingCorrection = true;
    const day = /^\d{4}-\d{2}-\d{2}$/;
    if (day.test(req.query.from || "") || day.test(req.query.to || "")) {
      q["checkIn.at"] = {};
      // ช่วงวันที่ตามเวลาไทย (00:00 ไทย = 17:00 UTC ของวันก่อนหน้า)
      if (day.test(req.query.from || "")) q["checkIn.at"].$gte = new Date(`${req.query.from}T00:00:00+07:00`);
      if (day.test(req.query.to || "")) q["checkIn.at"].$lt = new Date(`${addDays(req.query.to, 1)}T00:00:00+07:00`);
    }
    let rows = await withTeam(await Attendance.find(q).sort({ "checkIn.at": -1 }).limit(1000).lean());
    // ✅ (11 ต.ค. 2569 ผู้ใช้: "งานไหนเสร็จแล้วให้ดีดออกจากหน้านี้ ไปเก็บในการดำเนินงาน" → เลือก "งานปิดแล้วเท่านั้น")
    //    รายการของงานที่ปิดแล้ว (ดำเนินการเสร็จสิ้น) ไม่แสดงในหน้าเข้า-ออกงาน — ดูได้ในการ์ดงานหน้าการดำเนินงาน
    //    ⚠️ แท็บคำขอแก้เวลา (pending=1) ยังแสดงครบ ไม่งั้นคำขอของงานที่ปิดแล้วจะค้างโดยไม่มีใครเห็น
    let closedHidden = 0;
    // ✅ (4 พ.ย. 2569 ผู้ใช้: "ประวัติเข้างานทำให้ละเอียดและชัดเจนสมบูรณ์") includeClosed=1 = รวมงานที่ปิดแล้ว (ดูย้อนหลังครบ)
    if (req.query.pending !== "1" && req.query.includeClosed !== "1" && rows.length) {
      const closed = new Set((await CalendarEvent.find({ _id: { $in: [...new Set(rows.map((r) => String(r.eventId)))] }, status: CLOSED })
        .select("_id").lean()).map((e) => String(e._id)));
      const before = rows.length;
      rows = rows.filter((r) => !closed.has(String(r.eventId)));
      closedHidden = before - rows.length;
    }
    // ✅ (15 ต.ค. 2569 ผู้ใช้: "ให้แสดงรายละเอียดงานด้วย") — แนบข้อมูลงานปัจจุบัน (ประเภท · ระบบ · โครงการ · รายละเอียด)
    //    ⚠️ แค่แนบในคำตอบ · งานที่ถูกลบไปแล้วยังมี jobLabel/jobNo ที่จดไว้ตอนบันทึก
    if (rows.length) {
      const evs = await CalendarEvent.find({ _id: { $in: [...new Set(rows.map((r) => String(r.eventId)))] } })
        .select("title system site company description start end allDay status jobNo").lean();
      const byId = new Map(evs.map((e) => [String(e._id), e]));
      rows.forEach((r) => {
        const e = byId.get(String(r.eventId));
        // jobNo ปัจจุบันของงาน — บันทึกที่ลงเวลาก่อนงานมีเลขจะได้ค้นด้วยเลขงานเจอ (18 ธ.ค. 2569)
        if (e) r.job = { jobNo: e.jobNo || "", title: e.title || "", system: e.system || "", site: e.site || "", company: e.company || "", description: String(e.description || "").slice(0, 300), start: e.start, end: e.end, allDay: e.allDay, status: e.status || "" };
      });
    }
    const pendingCount = all ? await Attendance.countDocuments({ hasPendingCorrection: true }) : 0;
    res.json({ attendance: rows, pendingCount, closedHidden, serverNow: new Date() });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "โหลดข้อมูลไม่สำเร็จ" });
  }
});

// ── เช็คอิน ────────────────────────────────────────────────────────────────
router.post("/check-in", verifyToken, async (req, res) => {
  try {
    let ev = await CalendarEvent.findById(req.body.eventId);
    if (!ev) return res.status(404).json({ message: "ไม่พบงาน" });
    /**
     * 🐛 (11 พ.ย. 2569 ผู้ใช้: "บันทึกงานของอีกวันช่วงนี้ ไปขึ้นอีกช่วง") — งานเดียวแบ่งหลายช่วงวัน (jobGroupId):
     *    วันนี้ไม่อยู่ในช่วงของการ์ดที่กด แต่มีช่วงอื่นของงานเดียวกันครอบคลุม → บันทึกลงช่วงนั้นแทน (ย้ายรูปที่เพิ่งแนบตามไป)
     */
    let redirectedFrom = null;
    {
      const todayKey = bkkDay(new Date());
      if (ev.jobGroupId && !covers(ev, todayKey)) {
        const sib = await coveringSibling(ev, todayKey);
        if (sib) {
          if (!isOnTeam(sib, req.user, req.userId)) {
            return res.status(400).json({ message: `วันนี้เป็นงานช่วง ${rangeLabel(sib)} — ไม่มีชื่อคุณในทีมของช่วงนั้น ให้ผู้รับผิดชอบเพิ่มชื่อก่อน แล้วบันทึกเข้างานที่ช่วงนั้น` });
          }
          await moveSitePhotos(ev._id, sib._id, req.body.photoIds);
          redirectedFrom = { _id: String(ev._id), label: rangeLabel(ev) };
          ev = await CalendarEvent.findById(sib._id);
          if (!ev) return res.status(404).json({ message: "ไม่พบงาน" });
        }
      }
    }
    if (ev.department === "sales") return res.status(400).json({ message: "นัดหมายฝ่ายขายไม่ใช้การกดเข้างาน" });
    if (ev.unscheduled || ev.cancelledAt) return res.status(400).json({ message: "งานนี้ยังไม่ได้ลงตาราง" });
    if (ev.status === CLOSED) return res.status(400).json({ message: "งานนี้ปิดแล้ว" });
    if (ev.approvalStatus === "pending" || ev.approvalStatus === "rejected") {
      return res.status(400).json({ message: "งานนี้ยังไม่ได้รับอนุมัติ — กดเข้างานได้หลังแอดมินอนุมัติ" });
    }
    // ✅ ตามขั้นตอน: มอบหมายหัวหน้าทีมแล้ว → หัวหน้าทีมกดเช็คอิน → ถึงวันเข้างานแล้วเท่านั้น
    if (!ev.team && !ev.resPerson && !ev.responsiblePersonId && !ev.responsiblePerson) {
      return res.status(400).json({ message: "งานนี้ยังไม่มีหัวหน้าทีมเข้างาน — รอแอดมินมอบหมายก่อน" });
    }
    if (!isOnTeam(ev, req.user, req.userId)) {
      return res.status(403).json({ message: "บันทึกเข้างานได้เฉพาะผู้ปฏิบัติงานของงานนี้ — ให้ผู้รับผิดชอบเพิ่มชื่อคุณในทีมก่อน" });
    }
    {
      const today0 = bkkDay(new Date());
      const start0 = bkkDay(ev.start || ev.date);
      if (today0 < start0) {
        return res.status(400).json({ message: `ยังไม่ถึงวันเข้างาน — กดเข้างานได้ตั้งแต่ ${new Date(`${start0}T00:00:00+07:00`).toLocaleDateString("th-TH", { timeZone: "Asia/Bangkok", day: "numeric", month: "short", year: "numeric" })}` });
      }
    }

    // ✅ (11 ต.ค. 2569 ผู้ใช้: "หัวหน้าทีมช่าง หลังจากผู้รับผิดชอบยืนยันนัดหมาย กดบันทึกเข้างาน")
    //    ต้องยืนยันนัดหมายก่อน — ยกเว้นงานเก่าที่มีอยู่ก่อนเปิดใช้ขั้นตอนนี้และเลยวันเข้างานแล้ว (ตรงกับ isLegacyPreconfirmed ฝั่งหน้าจอ)
    {
      const FLOW_SINCE = new Date("2026-10-11T03:00:00.000Z");
      const legacy = ev.createdAt && ev.createdAt < FLOW_SINCE && bkkDay(ev.start) < bkkDay(new Date());
      if (ev.status === "กำลังรอยืนยัน" && !legacy) {
        return res.status(400).json({ message: "ผู้รับผิดชอบยังไม่ยืนยันนัดหมาย — ยืนยันนัดหมายก่อน จึงบันทึกเข้างานได้" });
      }
    }
    const site = await siteCoordsOf(ev);
    const stamp = readStamp(req.body, site);
    // 🔒 (24 ต.ค. 2569 ผู้ใช้: "ไม่อนุญาตถ้าไม่เปิดตำแหน่ง ไม่ให้กดบันทึกเข้างานได้") ต้องมีพิกัดจริงเสมอ
    //    (ยกเว้นเครื่องทดสอบที่ไม่ใช่ production — ลิงก์ http ในวง LAN ใช้ GPS ไม่ได้ทางเทคนิค)
    if (stamp.gps !== "ok" && process.env.NODE_ENV === "production") {
      return res.status(400).json({ message: "ต้องเปิดตำแหน่ง (GPS) ก่อนบันทึกเข้างาน — อนุญาตการเข้าถึงตำแหน่ง แล้วกดบันทึกอีกครั้ง", code: "GPS_REQUIRED" });
    }
    // ใช้เวลาจากเซิร์ฟเวอร์แปลงเป็นวันไทยเป็นค่าหลัก ไม่เชื่อวันจากเครื่องผู้ใช้
    const today = bkkDay(stamp.at);
    const dayStart = new Date(`${today}T00:00:00+07:00`);
    const dayEnd = new Date(`${addDays(today, 1)}T00:00:00+07:00`);

    // ซ่อมป้าย workDay ที่ข้อมูลรุ่นก่อนอาจผูกกับวันไม่ตรงกับเวลาเช็คอินจริง
    // ถ้าไม่แก้ ค่าเก่าของเมื่อวานอาจบล็อกการเช็คอินวันนี้ผ่าน unique index (eventId, workDay)
    const labeledToday = await Attendance.find({ eventId: ev._id, workDay: today, "checkIn.at": { $exists: true } })
      .select("_id checkIn.at").lean();
    const staleLabels = labeledToday.filter((r) => r.checkIn?.at && bkkDay(r.checkIn.at) !== today);
    if (staleLabels.length) {
      await Attendance.updateMany({ _id: { $in: staleLabels.map((r) => r._id) }, workDay: today }, { $unset: { workDay: 1 } });
    }

    // กันซ้ำจากเวลาเข้างานจริงในวันไทยนั้น; รองรับข้อมูลเก่าที่ไม่มี workDay
    // workDay เป็นตัวสำรองเฉพาะข้อมูลเก่าที่ไม่มี checkIn.at เท่านั้น
    const already = await Attendance.findOne({
      eventId: ev._id,
      userId: req.userId, // 🔁 แยกรายคน
      $or: [
        { "checkIn.at": { $gte: dayStart, $lt: dayEnd } },
        { workDay: today, "checkIn.at": { $exists: false } },
        { workDay: today, "checkIn.at": null },
      ],
    }).sort({ "checkIn.at": -1 }).lean();
    if (already) {
      return res.status(409).json({ message: `คุณบันทึกเข้างานวันที่ ${today} แล้ว (${thTime(already.checkIn?.at)})`, attendance: already });
    }

    // 🐛 (15 ต.ค. 2569 ผู้ใช้: "การบันทึกเข้างาน เด้งมาให้กดซ้ำทั้งที่งานเข้าวันเดียว")
    //    งานนัดไว้ N วัน = บันทึกเข้างานได้ N วัน — เข้าช้ากว่านัด (นอกวันนัด) ก็นับเป็นวันของงานนั้น
    //    บันทึกครบจำนวนวันแล้ว ไม่ให้บันทึกเพิ่มในวันที่ไม่ได้นัด (วันที่นัดไว้จริงยังบันทึกได้เสมอ)
    {
      const firstDay = bkkDay(ev.start);
      const endRaw = ev.end ? new Date(new Date(ev.end).getTime() - (ev.allDay ? 86400000 : 0)) : ev.start;
      const lastDay = bkkDay(endRaw) < firstDay ? firstDay : bkkDay(endRaw);
      const planned = Math.min(366, Math.round((new Date(`${lastDay}T00:00:00Z`) - new Date(`${firstDay}T00:00:00Z`)) / 86400000) + 1);
      const isPlannedToday = today >= firstDay && today <= lastDay;
      if (!isPlannedToday) {
        const rows = await Attendance.find({ eventId: ev._id, userId: req.userId }).select("checkIn.at workDay").lean();
        const days = new Set(rows.map((r) => (r.checkIn?.at ? bkkDay(r.checkIn.at) : r.workDay)).filter(Boolean));
        if (days.size >= planned) {
          return res.status(409).json({ message: `คุณบันทึกเข้างานงานนี้ครบ ${planned} วันตามที่นัดไว้แล้ว — ไม่ต้องบันทึกซ้ำ` });
        }
      }
    }

    const note = String(req.body.note || "").trim().slice(0, 500);
    const photos = takeFiles(ev.sitePhotoFiles, req.body.photoIds, "before");
    // ✅ (10 ต.ค. 2569 ผู้ใช้: "การเช็คอินต้องอัปรูปภาพหน้างานก่อนถึงจะกดได้")
    if (!photos.length) return res.status(400).json({ message: "กรุณาถ่ายรูปหน้างานก่อนเริ่มงานอย่างน้อย 1 รูป" });
    // 🐛 (27 ธ.ค. 2569) จำนวนรูปในบันทึกต้องเท่ากับที่ช่างส่งมาเสมอ — ขาดแม้รูปเดียวต้องบอก ไม่บันทึกแบบไม่ครบเงียบๆ
    const asked = wantIds(req.body.photoIds).length;
    if (asked > MAX_CHECKIN_PHOTOS) return res.status(400).json({ message: `แนบรูปตอนเข้างานได้ไม่เกิน ${MAX_CHECKIN_PHOTOS} รูป` });
    if (photos.length < asked) return res.status(400).json({ message: `มี ${asked - photos.length} รูปหาไม่เจอในงานนี้ (อาจถูกลบไปแล้ว) — ลบรูปออกแล้วแนบใหม่ก่อนบันทึก` });

    // นอกวันนัด: วันนี้ (เวลาไทย) ไม่อยู่ในช่วงวันเข้างานของงานนี้
    const startDay = bkkDay(ev.start || ev.date);
    // 🐛 (20 ต.ค. 2569 ผู้ใช้: "งานหลายช่วงวันยังมีผิด") เดิม allDay ไม่ระบุก็ถอย 1 วัน — ไม่ตรงกับการนับวันนัดด้านบน/หน้าจอ
    const lastDay = ev.end ? addDays(bkkDay(ev.end), ev.allDay ? -1 : 0) : startDay;
    const offSchedule = today < startDay || today > (lastDay < startDay ? startDay : lastDay);

    const name = personName(req.user);
    let row;
    try {
      row = await Attendance.create({
        eventId: ev._id,
        workDay: today,
        jobGroupId: ev.jobGroupId || undefined,
        jobLabel: jobLabelOf(ev),
        jobNo: ev.jobNo || "",
        userId: req.userId,
        userName: name,
        team: { head: ev.team || name, members: membersOf(ev) },
        site: site || undefined,
        offSchedule,
        checkIn: { ...stamp, note, photos },
      });
    } catch (err) {
      // index เฉพาะวันป้องกันการกดซ้ำพร้อมกันจากหลายหน้าจอ
      if (err?.code === 11000) {
        const duplicate = await Attendance.findOne({
          eventId: ev._id,
          userId: req.userId,
          $or: [
            { "checkIn.at": { $gte: dayStart, $lt: dayEnd } },
            { workDay: today, "checkIn.at": { $exists: false } },
            { workDay: today, "checkIn.at": null },
          ],
        }).lean();
        return res.status(409).json({
          message: `คุณบันทึกเข้างานวันที่ ${today} แล้ว${duplicate?.checkIn?.at ? ` (${thTime(duplicate.checkIn.at)})` : ""}`,
          ...(duplicate ? { attendance: duplicate } : {}),
        });
      }
      throw err;
    }

    // 🔗 งาน: เวลาเข้างานจริง · ประวัติ · สถานะทั้งงาน → กำลังดำเนินการ
    if (!ev.checkedInAt) ev.checkedInAt = stamp.at;
    const where = stamp.distanceM != null ? ` · ห่างหน้างาน ${distText(stamp.distanceM)}` : stamp.gps === "ok" ? "" : " · ไม่มีพิกัด GPS";
    ev.activityLog.push({
      userId: String(req.userId), userName: name, action: "check_in", timestamp: stamp.at,
      detail: `เข้างาน${where}${note ? ` — ${note}` : ""}`,
    });
    await ev.save();
    await CalendarEvent.updateMany(
      { ...groupFilter(ev), status: { $in: ["กำลังรอยืนยัน", "ยืนยันแล้ว"] } },
      { $set: { status: "กำลังดำเนินการ" } },
    );
    // ✅ เช็คอิน = รับทราบงานไปในตัว (ผู้ใช้: "ปุ่มรับทราบกับเช็คอินคล้ายกัน งง") — ยังไม่เคยกดรับทราบ บันทึกให้ทั้งงาน
    const uid = String(req.userId);
    const groupDocs = await CalendarEvent.find({ ...groupFilter(ev), "acks.userId": { $ne: uid } });
    await Promise.all(groupDocs.map((d) => {
      d.acks.push({ userId: uid, name, at: stamp.at });
      d.activityLog.push({ userId: uid, userName: name, action: "job_ack", timestamp: stamp.at, detail: "รับทราบงาน (จากการกดเข้างาน)" });
      return d.save();
    }));

    const responsibleId = ev.responsiblePersonId ? String(ev.responsiblePersonId) : "";
    const pushRecipients = new Set([responsibleId, uid].filter(Boolean));
    // ✅ (20 ต.ค. 2569 ผู้ใช้: "การแจ้งเตือนให้ชัดเจน · งานหลายช่วงวัน") งานหลายวันบอกว่าเป็นวันที่เท่าไรจากทั้งหมด
    let dayInfo = "";
    {
      const firstDay = bkkDay(ev.start);
      const lastDayP = ev.end ? addDays(bkkDay(ev.end), ev.allDay ? -1 : 0) : firstDay;
      const planned = Math.max(1, Math.round((new Date(`${lastDayP < firstDay ? firstDay : lastDayP}T00:00:00Z`) - new Date(`${firstDay}T00:00:00Z`)) / 86400000) + 1);
      if (planned > 1) {
        const done = new Set((await Attendance.find({ eventId: ev._id }).select("checkIn.at workDay").lean())
          .map((r) => (r.checkIn?.at ? bkkDay(r.checkIn.at) : r.workDay)).filter(Boolean)).size;
        dayInfo = ` · วันที่ ${Math.min(done, planned)}/${planned}${done >= planned ? " (ครบ)" : ""}`;
      }
    }
    // ✅ แจ้งเตือนบอกความคืบหน้าของทีมวันนี้ (เช่น 2/3 คน) — ผู้รับผิดชอบ/แอดมินรู้ว่าใครยังไม่เข้า
    let teamInfo = "";
    {
      const crew = [...new Set([ev.team, ...((ev.teamMembers || []).map((m) => m?.name))].filter(Boolean))];
      if (crew.length > 1) {
        const inToday = new Set((await Attendance.find({ eventId: ev._id, "checkIn.at": { $gte: dayStart, $lt: dayEnd } }).select("userId").lean()).map((r) => String(r.userId))).size;
        teamInfo = ` · ทีมเข้างานแล้ว ${Math.min(inToday, crew.length)}/${crew.length} คน`;
      }
    }
    /**
     * 🔁 (11 พ.ย. 2569 ผู้ใช้: "การแจ้งเตือนต่างๆ ให้ลิงก์ให้ตรง เวลามีการบันทึกเข้างาน ให้ชัดเจน")
     *    • ข้อความบอกผลตำแหน่งเป็นภาษาคน: ✓ อยู่หน้างาน / ⚠ ห่างหน้างาน / ⚠ ไม่มีพิกัด / เทียบหน้างานไม่ได้
     *    • ลิงก์: หัวหน้า (เห็นบันทึกทุกคน) → เปิดรายละเอียดบันทึกนั้นทันที (/attendance?date=&open=)
     *             ผู้รับผิดชอบงาน → เปิดงานนั้น (เห็นบันทึกเข้างานในการ์ดงาน)
     */
    const locText = stamp.gps !== "ok" ? "⚠ ไม่มีพิกัด GPS"
      : stamp.distanceM == null ? "บันทึกพิกัดแล้ว (หน้างานยังไม่มีพิกัดให้เทียบ)"
        : stamp.distanceM <= 300 ? `✓ อยู่หน้างาน (ห่าง ${distText(stamp.distanceM)})` : `⚠ ห่างหน้างาน ${distText(stamp.distanceM)}`;
    const pushBase = {
      title: `📍 ${name} บันทึกเข้างาน ${thTime(stamp.at)}${dayInfo}`,
      body: [jobLabelOf(ev), locText, offSchedule ? "⚠ นอกวันนัด" : "", teamInfo.replace(/^ · /, "")].filter(Boolean).join(" · "),
      // แยก tag ตามวัน เพื่อให้การเข้างานคนละวันไม่ทับแจ้งเตือนเดิมของงานเดียวกัน
      tag: `attendance-${ev._id}-${today}-${uid}`,
    };
    const directRecipients = [...pushRecipients].filter((id) => id !== uid);
    if (directRecipients.length) sendPushToUsers(directRecipients, { ...pushBase, url: `/operation/${ev._id}` }).catch(() => {});
    // แจ้งแอดมิน/ผู้จัดการ/กรรมการผู้จัดการให้ติดตามด้วย และตัดผู้รับผิดชอบที่รับแจ้งตรงออกเพื่อไม่ให้ซ้ำ
    sendPushToRoles(SUPERVISOR_ROLES, { ...pushBase, url: `/attendance?date=${today}&open=${row._id}` }, [...pushRecipients]).catch(() => {});

    /**
     * ✅ (11 พ.ย. 2569 ผู้ใช้: "บังคับช่างที่มีชื่อในงาน ต้องบันทึกเข้างานของตัวเองทุกคน · การแจ้งเตือนให้ดูง่าย ชัดเจน")
     *    คนในทีมที่ยังไม่บันทึกเข้างานวันนี้ → แจ้งให้กดของตัวเอง (ส่งครั้งเดียวต่อคนต่อวัน — tag เดียวกันทับของเดิม)
     */
    try {
      const { crewStatus, enforced } = require("../services/crewAttendance");
      if (enforced(ev)) {
        const { missing } = await crewStatus(ev, { range: { from: dayStart, to: dayEnd } });
        const ids = missing.map((m) => m.userId).filter((id) => id && id !== uid);
        if (ids.length) {
          sendPushToUsers(ids, {
            title: `⏰ ยังไม่ได้บันทึกเข้างานวันนี้`,
            body: `${jobLabelOf(ev)} · ${name} เข้างานแล้ว ${thTime(stamp.at)} — กดบันทึกเข้างานของคุณเอง (ถ่ายรูป + ตำแหน่ง)`,
            url: `/operation/${ev._id}`,
            tag: `attendance-remind-${ev._id}-${today}`,
          }).catch(() => {});
        }
      }
    } catch (e) { console.error("แจ้งเตือนทีมที่ยังไม่บันทึกเข้างานไม่สำเร็จ:", e.message); }

    // ✅ (11 ต.ค. 2569 ผู้ใช้: "เมื่อกดเข้างาน สถานะงานต้องเปลี่ยนเป็นกำลังดำเนินการ")
    //    คืนงานทั้งกลุ่ม (สถานะใหม่ + acks) ให้หน้าจอแก้ข้อมูลในที่ทันที — ฟอร์ม EditEvent จะได้ไม่บันทึกสถานะเก่าทับ
    const events = await CalendarEvent.find(groupFilter(ev)).lean();
    res.status(201).json({
      attendance: row.toObject(), events, serverNow: new Date(),
      ...(redirectedFrom ? { redirected: { from: redirectedFrom, to: { _id: String(ev._id), label: rangeLabel(ev) } } } : {}),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "บันทึกเข้างานไม่สำเร็จ ลองใหม่อีกครั้ง" });
  }
});

// ── ออกงาน (สรุปผลรายคนต่อวัน) ─────────────────────────────────────────────
/**
 * ✅ (17 ธ.ค. 2569 ผู้ใช้: "ตรวจสอบระบบ Check out … ปรับปรุงให้มันสมบูรณ์ และใช้งานได้จริง โดยละเอียด และใช้งานง่าย")
 *   • ผล: งานจบ · งานยังไม่จบ (ต้องบอกเหตุผล/สิ่งที่ต้องทำต่อ) · รออะไหล่ (ต้องบอกอะไหล่ที่ต้องใช้)
 *   • ตำแหน่ง GPS ตอนออก: บันทึกถ้ามี (ไม่บังคับ — ช่างอาจกดหลังออกจากหน้างานแล้ว)
 *   • 🔒 วันเดียวกับที่เข้างาน = เวลา server · ลืมกดออก (ข้ามวันแล้ว) = ระบุเวลาออกจริงของวันนั้นเอง
 *     → ติดป้าย "ลงเวลาออกย้อนหลัง" (late + recordedAt) ให้หัวหน้าเห็น ไม่ต้องรอแอดมินแก้ให้
 *   • สรุปผลรายคน — ไม่ปิดงานแทนทีม (ปิดงานยังผ่านขั้นตอนขอปิดงานเดิม)
 *   • แจ้งผู้รับผิดชอบงาน + หัวหน้า (งานยังไม่จบ/รออะไหล่ ขึ้นต้นด้วย ⚠)
 */
// on_plan (19 ธ.ค. 2569 ผู้ใช้: "ถ้างานนี้มีลงเข้าหลายวันแล้วเหลือวันเข้างานอีก ต้องมี 4 นะ ให้ดูสอดคล้อง และสมบูรณ์") — งานหลายวันทำตามแผน · ไม่ใช่งานค้าง
const RESULT_TEXT = { done: "งานจบ", continue: "งานยังไม่จบ", waiting_parts: "รออะไหล่", on_plan: "ทำต่อตามแผน" };
const RESULT_ICON = { done: "✅", continue: "⏳", waiting_parts: "🔧", on_plan: "📅" };
const LATE_MAX_DAYS = 30;
const txt = (v, max) => (typeof v === "string" ? v.trim().slice(0, max + 1) : "");
/** ตรวจผล/สรุป/เหตุผล/แนวทางแก้ไข/อะไหล่ — คืน { error } หรือ { result, summary, issues, solution, partsNeeded }
 *  solution (แนวทางแก้ไข) แอปบังคับกรอกเมื่องานยังไม่จบ · server ไม่บังคับ เพื่อให้แอปเวอร์ชันเก่าที่ยังเปิดค้างส่งได้ */
function readOutcome(body = {}) {
  const result = String(body.result || "");
  const summary = txt(body.summary, 2000);
  const issues = result === "done" ? "" : txt(body.issues, 1000);
  const solution = result === "done" || result === "on_plan" ? "" : txt(body.solution, 1000);
  const partsNeeded = result === "waiting_parts" ? txt(body.partsNeeded, 1000) : "";
  if (!RESULT_TEXT[result]) return { error: "เลือกผลการทำงาน (งานจบ / งานยังไม่จบ / รออะไหล่)" };
  if (!summary || summary.length > 2000) return { error: "สรุปงานวันนี้ 1–2,000 ตัวอักษร" };
  if (result === "continue" && (!issues || issues.length > 1000)) return { error: "ระบุเหตุผลที่งานยังไม่จบและสิ่งที่ต้องทำต่อ (ไม่เกิน 1,000 ตัวอักษร)" };
  if (result === "waiting_parts" && (!partsNeeded || partsNeeded.length > 1000)) return { error: "ระบุอะไหล่/อุปกรณ์ที่ต้องใช้ (ไม่เกิน 1,000 ตัวอักษร)" };
  if (issues.length > 1000) return { error: "หมายเหตุยาวเกิน 1,000 ตัวอักษร" };
  if (solution.length > 1000) return { error: "แนวทางแก้ไขยาวเกิน 1,000 ตัวอักษร" };
  return { result, summary, issues, solution, partsNeeded };
}
const isOid = (v) => /^[a-f\d]{24}$/i.test(String(v || ""));
/** ไฟล์ที่แนบตอนออกงาน → ป้าย "หลังทำ" ในไฟล์หน้างาน (ไม่ทับรูป "ก่อนทำ" ของตอนเข้างาน) */
const markAfter = (photoIds) => (photoIds.length ? {
  set: { "sitePhotoFiles.$[file].stage": "after" },
  arrayFilters: [{ "file._id": { $in: photoIds.map((id) => new mongoose.Types.ObjectId(id)) }, "file.stage": { $ne: "before" } }],
} : null);

router.post("/:id/check-out", verifyToken, async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: "รหัสบันทึกไม่ถูกต้อง" });
    const row = await Attendance.findOne({ _id: id, userId: req.userId }).lean();
    if (!row?.checkIn?.at) return res.status(404).json({ message: "ไม่พบการเข้างานของคุณ" });
    if (row.status === "checked_out") return res.status(409).json({ message: "ออกงานรายการนี้ไปแล้ว", attendance: row });
    const now = new Date();
    const inDay = bkkDay(row.checkIn.at);
    let at = now;
    let late = false;
    if (bkkDay(now) !== inDay) {
      // ลืมกดออกงาน (ข้ามวันแล้ว) — ต้องบอกเวลาออกจริงของวันนั้น
      if (Math.floor((now - new Date(row.checkIn.at)) / 86400000) > LATE_MAX_DAYS) {
        return res.status(400).json({ message: `เข้างานนานเกิน ${LATE_MAX_DAYS} วันแล้ว — ให้หัวหน้าบันทึกเวลาออกให้ผ่านการแก้เวลา` });
      }
      at = new Date(req.body.outAt);
      if (Number.isNaN(at.getTime())) return res.status(400).json({ message: "ลืมกดออกงาน — ระบุเวลาที่ออกจากหน้างานจริงของวันนั้น", code: "OUT_TIME_REQUIRED" });
      if (bkkDay(at) !== inDay || at <= new Date(row.checkIn.at) || at > now) {
        return res.status(400).json({ message: `เวลาออกงานต้องอยู่ในวันที่เข้างาน (${inDay}) และหลังเวลาเข้างาน ${thTime(row.checkIn.at)}` });
      }
      late = true;
    } else if (now < new Date(row.checkIn.at)) {
      return res.status(400).json({ message: "เวลาออกงานต้องหลังเวลาเข้างาน" });
    }
    const out = readOutcome(req.body);
    if (out.error) return res.status(400).json({ message: out.error });
    const photoIds = Array.isArray(req.body.photoIds) ? [...new Set(req.body.photoIds.map(String))] : null;
    if (!photoIds || photoIds.length > 10 || !photoIds.every(isOid)) return res.status(400).json({ message: "แนบไฟล์ได้สูงสุด 10 ไฟล์" });
    const ev = await CalendarEvent.findById(row.eventId).select("sitePhotoFiles responsiblePersonId title site company jobNo").lean();
    if (!ev) return res.status(404).json({ message: "ไม่พบงาน" });
    const photos = takeFiles(ev.sitePhotoFiles, photoIds);
    if (photos.length !== photoIds.length) return res.status(400).json({ message: "ไฟล์แนบไม่ใช่ไฟล์ของงานนี้ — แนบใหม่อีกครั้ง" });
    // ตำแหน่งตอนออก (ไม่บังคับ) — ลงย้อนหลังไม่บันทึกพิกัด เพราะไม่ใช่ตำแหน่ง ณ เวลานั้น
    const stamp = late ? { gps: "unavailable" } : readStamp(req.body, row.site?.lat != null ? row.site : null);
    delete stamp.at;
    // 📍 (19 ธ.ค. 2569) ออกงานตรงจุดเข้างานไหม — เทียบกับพิกัดตอนกดเข้างานของวันนั้น
    if (stamp.gps === "ok" && row.checkIn?.gps === "ok" && Number.isFinite(row.checkIn.lat) && Number.isFinite(row.checkIn.lng)) {
      stamp.fromInM = haversineM({ lat: row.checkIn.lat, lng: row.checkIn.lng }, { lat: stamp.lat, lng: stamp.lng });
    }

    const checkOut = { ...stamp, at, ...out, photos, late, recordedAt: now };
    const attendance = await Attendance.findOneAndUpdate(
      { _id: id, userId: req.userId, status: "checked_in", "checkIn.at": row.checkIn.at },
      { $set: { status: "checked_out", checkOut, durationMin: minutesBetween(row.checkIn.at, at) } },
      { new: true, runValidators: true },
    ).lean();
    if (!attendance) return res.status(409).json({ message: "ข้อมูลเข้างานเปลี่ยนแล้ว — โหลดใหม่อีกครั้ง" });

    const where = late ? " · ลงเวลาออกย้อนหลัง" : [
      stamp.distanceM != null ? `ห่างหน้างาน ${distText(stamp.distanceM)}` : "",
      stamp.fromInM != null ? (stamp.fromInM <= SAME_SPOT_M ? "ตรงจุดเข้างาน" : `⚠ ห่างจุดเข้างาน ${distText(stamp.fromInM)}`) : "",
      stamp.gps !== "ok" ? "ไม่มีพิกัด GPS" : "",
    ].filter(Boolean).map((t) => ` · ${t}`).join("");
    const detail = [`ออกงาน${where}`, RESULT_TEXT[out.result], out.summary, out.issues && `เหตุผล: ${out.issues}`, out.solution && `แนวทางแก้ไข: ${out.solution}`, out.partsNeeded && `อะไหล่: ${out.partsNeeded}`].filter(Boolean).join(" · ");
    const log = { userId: String(req.userId), userName: row.userName, action: "check_out", timestamp: now, detail: detail.slice(0, 1500) };
    const after = markAfter(photoIds);
    let warning = "";
    try {
      await CalendarEvent.updateOne({ _id: row.eventId }, { $max: { checkedOutAt: at }, $push: { activityLog: log }, ...(after ? { $set: after.set } : {}) },
        after ? { arrayFilters: after.arrayFilters } : {});
    } catch (err) {
      console.error("ซิงก์ประวัติออกงานไม่สำเร็จ", id, err.message);
      warning = "บันทึกออกงานแล้ว แต่ประวัติในงานยังไม่อัปเดต";
    }

    // 🔔 แจ้งผู้รับผิดชอบงาน + หัวหน้า — งานยังไม่จบ/รออะไหล่ ต้องเห็นชัด
    const uid = String(req.userId);
    // ✅ (17 ธ.ค. 2569 ผู้ใช้: "การแจ้งเตือนในรูปแบบที่ชัดเจน แตกต่าง") ขึ้นต้นด้วยผลเสมอ — อ่านบรรทัดแรกรู้ทันที
    //    ✅ งานจบ · ⏳ งานยังไม่จบ · 🔧 รออะไหล่ · kind = checkout-<ผล> ให้กระดิ่งในแอปใช้ไอคอน/สีตามผล
    const pushBase = {
      title: `${RESULT_ICON[out.result]} ${RESULT_TEXT[out.result]} · ${row.userName || "ช่าง"} ออกงาน ${late ? thTime(at) : new Date(at).toLocaleTimeString("th-TH", { timeZone: "Asia/Bangkok", hour: "2-digit", minute: "2-digit" })} น.${late ? " (ลงย้อนหลัง)" : ""}`,
      body: [row.jobLabel, where.replace(/^ · /, ""), out.partsNeeded ? `อะไหล่: ${out.partsNeeded}` : out.issues ? `ยังไม่จบเพราะ: ${out.issues}` : out.summary, out.solution && `แนวทางแก้ไข: ${out.solution}`].filter(Boolean).join("\n").slice(0, 240),
      tag: `attendance-out-${row._id}`,
      kind: `checkout-${out.result}`,
    };
    const responsibleId = ev.responsiblePersonId ? String(ev.responsiblePersonId) : "";
    if (responsibleId && responsibleId !== uid) sendPushToUsers([responsibleId], { ...pushBase, url: `/operation/${row.eventId}` }).catch(() => {});
    sendPushToRoles(SUPERVISOR_ROLES, { ...pushBase, url: `/attendance?date=${inDay}&open=${row._id}&tab=out` }, [uid, responsibleId].filter(Boolean)).catch(() => {});

    return res.json({ attendance, ...(warning ? { warning } : {}) });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ message: "บันทึกออกงานไม่สำเร็จ ลองอีกครั้ง" });
  }
});

/**
 * แก้สรุปงานหลังออกงาน (พิมพ์ผิด/ลืมใส่) — เจ้าของรายการเท่านั้น · ภายใน 24 ชม. หลังบันทึก · งานยังไม่ปิด
 * ⚠️ แก้ได้เฉพาะผล/สรุป/เหตุผล/อะไหล่ และแนบไฟล์เพิ่ม — เวลาออกงานแก้ผ่าน "ขอแก้เวลา" เท่านั้น
 */
router.put("/:id/check-out", verifyToken, async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: "รหัสบันทึกไม่ถูกต้อง" });
    const row = await Attendance.findOne({ _id: id, userId: req.userId }).lean();
    if (!row || row.status !== "checked_out" || !row.checkOut?.at) return res.status(404).json({ message: "ไม่พบรายการออกงานของคุณ" });
    const since = new Date(row.checkOut.recordedAt || row.checkOut.at);
    if (Date.now() - since.getTime() > 24 * 3600 * 1000) return res.status(409).json({ message: "แก้สรุปได้ภายใน 24 ชม. หลังออกงาน — เพิ่มความคิดเห็นในงานแทน" });
    const out = readOutcome(req.body);
    if (out.error) return res.status(400).json({ message: out.error });
    const ev = await CalendarEvent.findById(row.eventId).select("sitePhotoFiles status").lean();
    if (!ev) return res.status(404).json({ message: "ไม่พบงาน" });
    if (ev.status === CLOSED) return res.status(409).json({ message: "งานนี้ปิดแล้ว แก้สรุปไม่ได้" });
    const addIds = Array.isArray(req.body.photoIds) ? [...new Set(req.body.photoIds.map(String))].filter(isOid) : [];
    const have = new Set((row.checkOut.photos || []).map((p) => String(p.fileId)));
    const fresh = addIds.filter((x) => !have.has(x));
    if (have.size + fresh.length > 10) return res.status(400).json({ message: "แนบไฟล์ได้สูงสุด 10 ไฟล์" });
    const photos = takeFiles(ev.sitePhotoFiles, fresh);
    const attendance = await Attendance.findOneAndUpdate(
      { _id: id, userId: req.userId, status: "checked_out" },
      {
        $set: { "checkOut.result": out.result, "checkOut.summary": out.summary, "checkOut.issues": out.issues, "checkOut.solution": out.solution, "checkOut.partsNeeded": out.partsNeeded, "checkOut.editedAt": new Date() },
        ...(photos.length ? { $push: { "checkOut.photos": { $each: photos } } } : {}),
      },
      { new: true, runValidators: true },
    ).lean();
    if (!attendance) return res.status(409).json({ message: "ข้อมูลเปลี่ยนแล้ว — โหลดใหม่อีกครั้ง" });
    const changed = row.checkOut.result !== out.result ? `${RESULT_TEXT[row.checkOut.result] || "-"} → ${RESULT_TEXT[out.result]}` : RESULT_TEXT[out.result];
    const log = { userId: String(req.userId), userName: row.userName, action: "check_out_edited", timestamp: new Date(), detail: `แก้สรุปออกงาน · ${changed} · ${out.summary}`.slice(0, 1500) };
    const after = markAfter(photos.map((p) => p.fileId));
    await CalendarEvent.updateOne({ _id: row.eventId }, { $push: { activityLog: log }, ...(after ? { $set: after.set } : {}) }, after ? { arrayFilters: after.arrayFilters } : {})
      .catch((err) => console.error("ซิงก์ประวัติแก้สรุปออกงานไม่สำเร็จ", id, err.message));
    if (row.checkOut.result === "done" && out.result !== "done") {
      sendPushToRoles(SUPERVISOR_ROLES, {
        title: `${RESULT_ICON[out.result]} แก้ผลเป็น ${RESULT_TEXT[out.result]} · ${row.userName || "ช่าง"}`, kind: `checkout-${out.result}`,
        body: [row.jobLabel, out.partsNeeded || out.issues].filter(Boolean).join(" · ").slice(0, 240),
        url: `/attendance?date=${bkkDay(row.checkIn.at)}&open=${row._id}&tab=out`, tag: `attendance-out-${row._id}`,
      }, [String(req.userId)]).catch(() => {});
    }
    return res.json({ attendance });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ message: "บันทึกไม่สำเร็จ ลองอีกครั้ง" });
  }
});

/** ใช้คำขอแก้เวลาที่อนุมัติแล้ว: เปลี่ยนเวลา · คำนวณชั่วโมงใหม่ · บันทึกประวัติในงาน */
async function applyCorrection(row, c, byName, byUserId) {
  if (c.field === "checkIn") {
    const workDay = bkkDay(c.toAt);
    const dayStart = new Date(`${workDay}T00:00:00+07:00`);
    const dayEnd = new Date(`${addDays(workDay, 1)}T00:00:00+07:00`);
    const duplicate = await Attendance.findOne({
      eventId: row.eventId,
      userId: row.userId, // 🔁 แยกรายคน
      _id: { $ne: row._id },
      $or: [
        { workDay },
        { workDay: { $exists: false }, "checkIn.at": { $gte: dayStart, $lt: dayEnd } },
      ],
    }).lean();
    if (duplicate) {
      const err = new Error(`แก้เวลาไม่ได้ — ${row.userName || "คนนี้"} มีบันทึกเข้างานวันที่ ${workDay} ของงานนี้อยู่แล้ว`);
      err.status = 409;
      throw err;
    }
    row.checkIn.at = c.toAt;
    row.workDay = workDay;
  } else row.checkOut.at = c.toAt;
  if (row.status === "checked_out" && row.checkOut?.at) row.durationMin = minutesBetween(row.checkIn.at, row.checkOut.at);
  const label = c.field === "checkIn" ? "เวลาเข้างาน" : "เวลาออกงาน";
  await CalendarEvent.updateOne({ _id: row.eventId }, {
    $push: {
      activityLog: {
        userId: String(byUserId), userName: byName, action: "time_corrected", timestamp: new Date(),
        detail: `แก้${label}ของ ${row.userName}: ${c.fromAt ? thTime(c.fromAt) : "-"} → ${thTime(c.toAt)} (เหตุผล: ${c.reason})`,
      },
    },
  });
}

// ── ขอแก้เวลา ──────────────────────────────────────────────────────────────
router.post("/:id/corrections", verifyToken, async (req, res) => {
  try {
    const row = await Attendance.findById(req.params.id);
    if (!row) return res.status(404).json({ message: "ไม่พบรายการ" });
    const approver = canApprove(req.user);
    if (String(row.userId) !== String(req.userId) && !approver) {
      return res.status(403).json({ message: "ขอแก้เวลาได้เฉพาะรายการของตัวเอง" });
    }
    const field = req.body.field === "checkOut" ? "checkOut" : req.body.field === "checkIn" ? "checkIn" : "";
    if (!field) return res.status(400).json({ message: "กรุณาเลือกเวลาที่จะแก้" });
    if (field === "checkOut" && row.status !== "checked_out") return res.status(400).json({ message: "รายการนี้ไม่มีเวลาออกงาน" });
    const toAt = new Date(req.body.toAt);
    if (Number.isNaN(toAt.getTime())) return res.status(400).json({ message: "เวลาไม่ถูกต้อง" });
    if (toAt > new Date()) return res.status(400).json({ message: "ระบุเวลาในอนาคตไม่ได้" });
    const reason = String(req.body.reason || "").trim().slice(0, 500);
    if (!reason) return res.status(400).json({ message: "กรุณาระบุเหตุผล" });
    const otherIn = field === "checkOut" ? row.checkIn.at : toAt;
    const otherOut = field === "checkIn" ? row.checkOut?.at : toAt;
    if (row.status === "checked_out" && otherOut && otherIn && new Date(otherIn) >= new Date(otherOut)) {
      return res.status(400).json({ message: "เวลาเข้างานต้องอยู่ก่อนเวลาออกงาน" });
    }

    const name = personName(req.user);
    // คำขอเดิมของเวลาเดียวกันที่ยังรออยู่ → ถูกแทนด้วยคำขอใหม่ (เก็บไว้เป็นประวัติ)
    row.corrections.forEach((c) => { if (c.field === field && c.status === "pending") c.status = "superseded"; });
    const fromAt = field === "checkIn" ? row.checkIn.at : row.checkOut.at;
    // ✅ แอดมิน/ผู้จัดการยื่นเอง = อนุมัติทันที (ยังเก็บประวัติเหมือนกัน)
    const c = {
      field, fromAt, toAt, reason, requestedBy: name, requestedByUserId: String(req.userId), requestedAt: new Date(),
      status: approver ? "approved" : "pending",
      ...(approver ? { decidedBy: name, decidedAt: new Date(), decisionNote: "แก้โดยแอดมิน" } : {}),
    };
    row.corrections.push(c);
    const saved = row.corrections[row.corrections.length - 1];
    if (approver) await applyCorrection(row, saved, name, req.userId);
    row.hasPendingCorrection = row.corrections.some((x) => x.status === "pending");
    await row.save();
    if (approver) await syncEventTimes(row.eventId);
    else {
      sendPushToRoles(approverRanks(), {
        title: `🕒 ${name} ขอแก้${field === "checkIn" ? "เวลาเข้างาน" : "เวลาออกงาน"}`,
        body: `${row.jobLabel} · ${fromAt ? thTime(fromAt) : "-"} → ${thTime(toAt)} · ${reason}`,
        url: "/attendance?tab=pending",
        tag: `attendance-fix-${row._id}`,
      }).catch(() => {});
    }
    res.json({ attendance: row.toObject() });
  } catch (err) {
    console.error(err);
    res.status(err?.status || (err?.code === 11000 ? 409 : 500)).json({ message: err?.status ? err.message : err?.code === 11000 ? "แก้เวลาไม่ได้ — วันดังกล่าวมีบันทึกเข้างานแล้ว" : "บันทึกไม่สำเร็จ" });
  }
});

// ── แอดมินอนุมัติ/ไม่อนุมัติคำขอแก้เวลา ──────────────────────────────────────
router.put("/:id/corrections/:cid", verifyToken, async (req, res) => {
  try {
    if (!canApprove(req.user)) return res.status(403).json({ message: "เฉพาะแอดมิน/ผู้จัดการ" });
    const row = await Attendance.findById(req.params.id);
    if (!row) return res.status(404).json({ message: "ไม่พบรายการ" });
    const c = row.corrections.id(req.params.cid);
    if (!c || c.status !== "pending") return res.status(400).json({ message: "คำขอนี้ถูกจัดการไปแล้ว" });
    const approve = req.body.decision === "approve";
    const note = String(req.body.note || "").trim().slice(0, 500);
    if (!approve && !note) return res.status(400).json({ message: "กรุณาระบุเหตุผลที่ไม่อนุมัติ" });
    if (approve) {
      const inAt = c.field === "checkIn" ? c.toAt : row.checkIn.at;
      const outAt = c.field === "checkOut" ? c.toAt : row.checkOut?.at;
      if (row.status === "checked_out" && outAt && new Date(inAt) >= new Date(outAt)) {
        return res.status(400).json({ message: "อนุมัติไม่ได้ — เวลาเข้างานจะอยู่หลังเวลาออกงาน" });
      }
    }
    const name = personName(req.user);
    c.status = approve ? "approved" : "rejected";
    c.decidedBy = name;
    c.decidedAt = new Date();
    c.decisionNote = note;
    if (approve) {
      c.fromAt = c.field === "checkIn" ? row.checkIn.at : row.checkOut?.at; // ค่าจริงก่อนแก้ ณ ตอนอนุมัติ
      await applyCorrection(row, c, name, req.userId);
    }
    row.hasPendingCorrection = row.corrections.some((x) => x.status === "pending");
    await row.save();
    if (approve) await syncEventTimes(row.eventId);
    if (c.requestedByUserId && c.requestedByUserId !== String(req.userId)) {
      sendPushToUsers(c.requestedByUserId, {
        title: approve ? "✅ อนุมัติแก้เวลาแล้ว" : "❌ ไม่อนุมัติคำขอแก้เวลา",
        body: `${row.jobLabel} · ${approve ? `เป็น ${thTime(c.toAt)}` : note}`,
        url: `/operation/${row.eventId}`,
        tag: `attendance-fix-${row._id}`,
      }).catch(() => {});
    }
    res.json({ attendance: row.toObject() });
  } catch (err) {
    console.error(err);
    res.status(err?.status || (err?.code === 11000 ? 409 : 500)).json({ message: err?.status ? err.message : err?.code === 11000 ? "แก้เวลาไม่ได้ — วันดังกล่าวมีบันทึกเข้างานแล้ว" : "บันทึกไม่สำเร็จ" });
  }
});

module.exports = router;

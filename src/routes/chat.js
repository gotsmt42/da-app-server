/**
 * /api/chat — แชทของงาน (28 ธ.ค. 2569 ผู้ใช้: "อยากมีระบบแชทกลาง … ดูง่าย เข้าใจง่าย")
 *
 *   GET  /rooms?q=                 ห้องที่ฉันเห็น (ล่าสุดก่อน) — ไม่ค้นหา = ห้องที่มีคนคุย + งานช่วงนี้ · ค้นหา = ทุกงาน
 *                                  ?project=ชื่อ = ทุกงานของโครงการนั้น · หน้าแรกมี rest = โครงการที่เหลือทั้งหมด โครงการละแถว · ?room=รหัสงาน = แถวเดียว (มีข้อความใหม่ไม่ต้องโหลดทั้งรายการ)
 *   GET  /unread                   { rooms, messages, byRoom } สำหรับป้ายตัวเลข
 *   GET  /people/:uid/jobs         งานของคนนี้วันนี้ และที่จะถึงใน 14 วัน (เฉพาะงานที่ฉันเห็น) — แตะ @ชื่อ ในแชท
 *   GET  /rooms/:id                ห้องเดียว (id = งานวันไหนก็ได้ในห้อง) → งานทุกวัน + คนในห้อง
 *                                  ?from=<เวลา> = ตั้งแต่ข้อความนั้น · ไม่ระบุ = ล่าสุด 50 ข้อความ และทุกข้อความที่ยังไม่อ่าน · more = มีเก่ากว่านี้
 *   GET  /rooms/:id/older?before=  ข้อความที่เก่ากว่า ทีละ 50 (before = <เวลา>_<รหัสข้อความ>)
 *   POST /rooms/:id/messages       { message, mentions, files: [fileId], cid, replyTo: mid, replyFile: fileId } — ต่อท้ายแบบ $push ไม่ทับกัน
 *   PUT  /rooms/:id/messages/:mid  { message, mentions } แก้ข้อความของตัวเอง ภายใน 24 ชม.
 *   PUT  /rooms/:id/read           { upTo } อ่านถึงข้อความเวลานี้ (ไม่ส่ง = ถึงตอนนี้)
 *   POST /rooms/:id/typing         กำลังพิมพ์ — บอกคนในห้อง ไม่เก็บลงฐานข้อมูล
 *   PUT  /pin                      { id | project, on } ปักหมุดห้อง/โครงการไว้บนสุดของรายการฉัน
 *   PUT  /rooms/:id/pin-message    { mid } ปักข้อความไว้บนห้อง ทุกคนเห็น · mid ว่าง = เอาออก
 *   DELETE /rooms/:id/messages/:mid ยกเลิกข้อความของตัวเอง ภายใน 24 ชม.
 *   PUT  /rooms/:id/mute           { for: hour | morning | always | "" } ปิด/เปิดแจ้งเตือนห้องนี้
 *   POST /rooms/:id/members        { userIds } เพิ่มคนเข้าแชท — ผู้รับผิดชอบงาน หรือแอดมิน/ผู้จัดการเท่านั้น
 *   DELETE /rooms/:id/members/:uid เอาคนที่เพิ่มไว้ออก (ผู้ที่เพิ่มคนได้) · ออกจากห้องเอง (เจ้าตัว)
 *   POST /rooms/:id/quick          ปุ่มบนแจ้งเตือน (ตอบกลับ · อ่านแล้ว) — ใช้รหัสเฉพาะห้องแทนการล็อกอิน
 *
 * 🔒 เห็นห้อง = มีชื่อในงาน หรือมีสิทธิ์เห็นทุกงาน (viewAllJobs) — เกณฑ์เดียวกับรายการงาน (event-op)
 *    หรือถูกเพิ่มเข้าแชท (models/ChatMember.js) — เห็นเฉพาะห้องนั้น และได้ข้อมูลงานแบบย่อ (chatRooms.guestView)
 */
const express = require("express");
const mongoose = require("../db");
const verifyToken = require("../middleware/auth");
const { can, isAdminOrManager } = require("../config/roles");
const CalendarEvent = require("../models/Events");
const ChatRead = require("../models/ChatRead");
const ChatMember = require("../models/ChatMember");
const User = require("../models/User");
const Notification = require("../models/Notification");
const { findEvents } = require("../services/eventOpCache");
const { publish, isOnline, seenAt } = require("../services/realtime");
const store = require("../services/chatStore");
const { resolveMentions, userName } = require("../services/mentions");
const chatNotify = require("../services/chatNotify");
const { effectiveResponsibleOrClauses, isMyResponsibility } = require("./calendarEvent/shared");
const { nameClause, memberNameClause } = require("../utils/personMatch");
const R = require("../services/chatRooms");
const LoginSession = require("../models/LoginSession");

const router = express.Router();
const MAX_ROOMS = 120;
const MAX_PROJECT_JOBS = 400;
const MAX_FILES = 10;
const MAX_PINS = 30;
const MAX_ADDED = 50; // คนที่เพิ่มได้ต่อห้อง
const UNSEND_MS = 24 * 3600000;
const GONE = "ยกเลิกข้อความแล้ว";
const MAX_TEXT = 2000;
const PER_MINUTE = 60; // ข้อความต่อคนต่อนาที — คนพิมพ์จริงไม่ถึง กันสคริปต์ยิงรัวจนทุกเครื่องค้าง
const sentAt = new Map(); // คน → เวลาที่ส่งใน 1 นาทีล่าสุด
function tooFast(uid) {
  const now = Date.now();
  if (sentAt.size > 300) sentAt.forEach((l, k) => { if (now - l[l.length - 1] > 60000) sentAt.delete(k); });
  const l = (sentAt.get(uid) || []).filter((t) => now - t < 60000);
  if (l.length >= PER_MINUTE) return true;
  sentAt.set(uid, [...l, now]);
  return false;
}
const textOf = (v) => String(v ?? "").replace(/\r\n/g, "\n").trim();
const fail = (res, status, message) => res.status(status).json({ message });
const errOut = (res, err, what) => { console.error(`❌ ${what}ไม่สำเร็จ:`, err); res.status(500).json({ message: `${what}ไม่สำเร็จ` }); };
const ROOM_FIELDS = "jobGroupId site company title system jobNo docNo contractNo time visitCount contractStart contractEnd contractYears intervalMonths start end allDay status closeRequested approvalStatus cancelledAt createdAt "
  + "team resPerson teamMembers responsiblePerson responsiblePersonId userId comments activityLog";

/** งานที่คนนี้เห็นในแชท + ห้องที่ถูกเพิ่มเข้าไป (joined) */
async function visible(req, withJoined = true) {
  const uid = req.userId;
  const base = { unscheduled: { $ne: true }, department: { $ne: "sales" } };
  const joined = chatNotify.joinedBy(withJoined ? await ChatMember.find({ userId: String(uid) }).select("room at").lean() : []);
  if (can(req.user, "viewAllJobs")) return { filter: base, joined };
  const rooms = [...joined.keys()];
  const ids = rooms.filter((k) => mongoose.isValidObjectId(k));
  // งานวันเดียวที่ภายหลังเพิ่มวัน — เห็นครบทุกวันของงานนั้น
  const groups = ids.length ? (await CalendarEvent.find({ _id: { $in: ids }, jobGroupId: { $nin: [null, ""] } }).select("jobGroupId").lean()).map((e) => String(e.jobGroupId)) : [];
  return { joined, filter: { ...base, $or: [
    { userId: uid },
    ...effectiveResponsibleOrClauses(uid, req.user.fname),
    nameClause("team", "resPerson", uid, req.user.fname),
    { resPerson: uid },
    { "teamMembers.userId": uid },
    memberNameClause(uid, req.user.fname),
    ...(rooms.length ? [{ _id: { $in: ids } }, { jobGroupId: { $in: [...rooms, ...groups] } }] : []),
  ] } };
}
const { canSee, membersIn } = chatNotify;
/** นับข้อความใหม่ของห้องนี้ตั้งแต่เมื่อไร */
const sinceFor = (req, joined, sessions) => chatNotify.sinceIn(req.user, String(req.userId), sessions, chatNotify.joinedAt(joined, sessions));
const readMap = async (uid, keys) => new Map((await ChatRead.find({ userId: String(uid), ...(keys ? { room: { $in: keys } } : {}) }).select("room readAt mutedUntil pinnedAt").lean()).map((r) => [r.room, { readAt: r.readAt, pinned: Boolean(r.pinnedAt), muted: R.isMuted(r), mutedUntil: R.isMuted(r) ? r.mutedUntil : null }]));

router.get("/rooms", verifyToken, async (req, res) => {
  try {
    const q = String(req.query.q || "").trim().slice(0, 80);
    const project = R.projectOf({ site: String(req.query.project || "").slice(0, 200) });
    const { filter, joined } = await visible(req);
    if (req.query.room) {
      const head = await store.headOf(String(req.query.room));
      const s = head ? await findEvents({ $and: [filter, head.jobGroupId ? { jobGroupId: String(head.jobGroupId) } : { _id: head._id }] }, { select: ROOM_FIELDS, sort: { start: 1 } }) : [];
      if (!s.length) return res.json({ item: null });
      const key = R.roomKeyOf(s[0]);
      const { sortAt, near, ...item } = R.rowOf(key, s, { uid: req.userId, since: sinceFor(req, joined, s), ...(await readMap(req.userId, [key])).get(key) });
      return res.json({ item });
    }
    const [events, reads, hits] = await Promise.all([findEvents(filter, { select: ROOM_FIELDS }), readMap(req.userId), q.length > 1 ? store.searchIn(filter, q) : new Map()]);
    /** ข้อความล่าสุดในห้องที่มีคำค้น */
    const hitOf = (s) => {
      const c = s.map((e) => hits.get(String(e._id))).filter(Boolean).sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))[0];
      return c ? { hit: { id: String(c._id), by: c.userName || "", userId: String(c.userId || ""), text: R.around(c.message, q), at: c.timestamp } } : {};
    };
    const all = [...R.groupRooms(events)];
    // โครงการหนึ่งมีกี่งาน (ที่คนนี้เห็น) — หน้าแรกแสดงโครงการละแถว
    const jobs = new Map();
    all.forEach(([, s]) => { const p = R.projectOf(s[0]); if (p) jobs.set(p, (jobs.get(p) || 0) + 1); });
    const pinned = (key) => Boolean(reads.get(key)?.pinned);
    const sitePinned = (s) => pinned(`p:${R.projectOf(s[0])}`);
    const rooms = all.filter(([key, s]) => (project ? R.projectOf(s[0]) === project : q ? R.matches(s, q) || s.some((e) => hits.has(String(e._id))) : R.hasTalk(s) || R.isActive(s) || chatNotify.joinedAt(joined, s) || pinned(key) || sitePinned(s)));
    const toRow = ([key, s]) => ({ ...R.rowOf(key, s, { uid: req.userId, since: sinceFor(req, joined, s), ...reads.get(key) }), siteJobs: jobs.get(R.projectOf(s[0])) || 1, sitePinned: sitePinned(s), ...(q ? hitOf(s) : {}) });
    const rows = rooms.map(toRow).sort(R.byTalk);
    // ห้องที่ยังไม่อ่านต้องไม่ถูกตัดทิ้ง แม้มีห้องอื่นใหม่กว่าเกินจำนวน
    const items = rows.filter((r, i) => i < (project ? MAX_PROJECT_JOBS : MAX_ROOMS) || r.unread || r.pinned || r.sitePinned).map(({ sortAt, near, ...r }) => r);
    if (project || q) return res.json({ items, more: rows.length > items.length });
    // หน้าแรก: โครงการที่เหลือทั้งหมด โครงการละแถว เฉพาะช่องที่แถวใช้ — มาพร้อมกันเลย เลื่อนแล้วรายการไม่งอกไม่กระโดด
    const kept = new Set(items.map((r) => r.key));
    const rest = R.missingProjects(all, rooms.filter(([key]) => kept.has(key))).map((x) => R.briefRow(toRow(x)));
    res.json({ items, rest, more: rows.length > items.length });
  } catch (err) { errOut(res, err, "โหลดห้องแชท"); }
});

router.get("/unread", verifyToken, async (req, res) => {
  try {
    const { filter, joined } = await visible(req);
    const events = await findEvents({ ...filter, "comments.timestamp": { $gt: new Date(chatNotify.sinceOf(req.user)) } }, { select: "jobGroupId start comments team resPerson teamMembers responsiblePerson responsiblePersonId userId" });
    const groups = R.groupRooms(events);
    const reads = groups.size ? await readMap(req.userId, [...groups.keys()]) : new Map();
    let rooms = 0;
    let messages = 0;
    const byRoom = {};
    groups.forEach((s, key) => { const n = R.countOf(s, req.userId, { ...reads.get(key), since: sinceFor(req, joined, s) }); if (n) { rooms += 1; messages += n; byRoom[key] = n; } });
    res.json({ rooms, messages, byRoom });
  } catch (err) { errOut(res, err, "นับข้อความใหม่"); }
});

router.get("/people/:uid/jobs", verifyToken, async (req, res) => {
  try {
    const uid = String(req.params.uid);
    const who = mongoose.isValidObjectId(uid) ? await User.findById(uid).select("fname").lean() : null;
    if (!who) return fail(res, 404, "ไม่พบพนักงานคนนี้");
    const { filter } = await visible(req, false);
    const today = R.thDay(Date.now());
    const at = (day) => new Date((day * 24 - 7) * 3600000);
    const events = await findEvents({ $and: [filter, { $or: [...effectiveResponsibleOrClauses(uid, who.fname), nameClause("team", "resPerson", uid, who.fname), { resPerson: uid }, { "teamMembers.userId": uid }, memberNameClause(uid, who.fname)] },
      { status: { $ne: R.CLOSED }, cancelledAt: null, start: { $lt: at(today + 15) }, $or: [{ end: { $gte: at(today) } }, { start: { $gte: at(today) } }] }] },
    { select: "jobGroupId site company title system start end allDay status cancelledAt" });
    // งานหลายวันของงานเดียวกัน = วันที่ใกล้ที่สุดวันเดียว
    const jobs = [...R.groupRooms(events.filter((e) => R.lastDayOf(e) >= today)).values()].map(([e]) => ({
      eventId: String(e._id), place: e.site || e.company || e.title || "งาน", title: e.title || "", system: e.system || "", start: e.start, today: R.coversToday(e),
    })).sort((a, b) => new Date(a.start) - new Date(b.start));
    // all = เห็นทุกงานของบริษัท จึงบอกได้ว่า "ไม่มีงาน" · คนอื่นเห็นเฉพาะงานที่อยู่ด้วยกัน
    const online = isOnline(uid);
    const seen = online ? null : seenAt(uid) || (await LoginSession.findOne({ userId: uid }).sort({ lastSeenAt: -1 }).select("lastSeenAt").lean())?.lastSeenAt || null;
    res.json({ jobs, all: can(req.user, "viewAllJobs") || uid === String(req.userId), online, seenAt: seen });
  } catch (err) { errOut(res, err, "โหลดงานของคนนี้"); }
});

/** งานทุกวันของห้อง · pick = ข้อความที่ต้องใช้ (services/chatStore.js) ไม่ระบุ = ไม่โหลดข้อความ · คืน null เมื่อตอบกลับไปแล้ว */
async function openRoom(req, res, pick) {
  const { id } = req.params;
  const head = await store.headOf(id);
  const sessions = head ? await store.sessionsOf(head, pick) : [];
  const event = sessions.find((e) => String(e._id) === String(id));
  if (!event) { fail(res, 404, "ไม่พบห้องแชทของงานนี้"); return null; }
  const guests = await chatNotify.guestsOf(sessions);
  const guest = !sessions.some((e) => canSee(req.user, req.userId, e)); // เห็นห้องเพราะถูกเพิ่มเข้ามาเท่านั้น
  if (guest && !guests.has(String(req.userId))) { fail(res, 403, "คุณไม่ได้อยู่ในแชทของงานนี้"); return null; }
  // 🔒 สัญญาณเรียลไทม์ของห้องนี้ไปถึงเฉพาะคนที่เปิดห้องได้ (services/realtime.js publishMutations)
  if (req.method !== "GET") res.locals.chatTo = await chatNotify.audienceOf(sessions, guests);
  return { key: R.roomKeyOf(event), event, sessions, guests, guest };
}

/** เพิ่ม/เอาคนออกได้: ผู้รับผิดชอบงาน (ไม่ได้ระบุไว้ = หัวหน้าทีม) หรือแอดมิน/ผู้จัดการ */
const canInvite = (req, { sessions }) => isAdminOrManager(req.user) || sessions.some((e) => isMyResponsibility(e, req.userId, req.user.fname));

router.get("/rooms/:id", verifyToken, async (req, res) => {
  try {
    const from = Number(req.query.from) || 0;
    const room = await openRoom(req, res, from ? { from } : { tail: store.PAGE + 1 });
    if (!room) return;
    const [members, reads, seen] = await Promise.all([membersIn(room.sessions, room.guests), readMap(req.userId, [room.key]), ChatRead.find({ room: room.key, userId: { $ne: String(req.userId) } }).select("userId readAt -_id").lean()]);
    const since = chatNotify.sinceIn(req.user, String(req.userId), room.sessions, new Date(room.guests.get(String(req.userId))?.at || 0).getTime());
    const { readAt, mutedUntil = null, pinned = false } = reads.get(room.key) || {};
    const read = Math.max(new Date(readAt || 0).getTime(), since);
    let page = store.windowOf(room.sessions, from ? { from, cap: store.MAX_KEEP } : { cap: store.PAGE + 1 });
    // ค้างอ่านเกินหน้าแรก → เอามาให้ครบตั้งแต่ข้อความแรกที่ยังไม่อ่าน เส้น "ข้อความใหม่" จึงอยู่ถูกที่
    if (!from && page.more && Math.min(...page.sessions.flatMap((e) => e.comments).map((c) => new Date(c.timestamp).getTime())) > read) page = store.windowOf(await store.sessionsOf(room.event, { from: read, cap: store.MAX_UNREAD }), { from: read, cap: store.MAX_UNREAD });
    room.sessions = page.sessions;
    res.json({
      more: page.more, online: members.map((m) => m.userId).filter((x) => x && isOnline(x)),
      key: room.key, eventId: String(R.currentSession(room.sessions)._id), sessions: room.guest ? room.sessions.map(R.guestView) : room.sessions, members, guest: room.guest, canAdd: canInvite(req, room),
      readAt: new Date(read), unread: R.unreadOf(room.sessions, req.userId, readAt, since), mutedUntil, pinned, seen, pin: R.pinOf(room.sessions),
    });
  } catch (err) { errOut(res, err, "เปิดห้องแชท"); }
});

router.get("/rooms/:id/older", verifyToken, async (req, res) => {
  try {
    const room = await openRoom(req, res);
    if (!room) return;
    const page = await store.olderOf(room.event, req.query.before);
    if (!page) return fail(res, 400, "ระบุข้อความที่จะโหลดต่อไม่ถูกต้อง");
    res.json(page);
  } catch (err) { errOut(res, err, "โหลดข้อความเก่า"); }
});

router.post("/rooms/:id/typing", verifyToken, async (req, res) => {
  try {
    const room = await openRoom(req, res);
    if (!room) return;
    const by = String(req.userId);
    publish({ topic: "typing", id: room.key, by, userIds: res.locals.chatTo.filter((x) => x !== by) });
    res.json({ ok: true });
  } catch (err) { errOut(res, err, "บอกว่ากำลังพิมพ์"); }
});

async function postMessage(req, res) {
  try {
    const b = req.body || {};
    const cid = String(b.cid || "").replace(/[^\w-]/g, "").slice(0, 60);
    const room = await openRoom(req, res, { mid: String(b.replyTo || ""), cid });
    if (!room) return;
    const { event, sessions } = room;
    /** ส่งซ้ำ (เน็ตหลุดแล้วเครื่องส่งใหม่) = ตอบข้อความเดิมที่เก็บไว้แล้ว ไม่ขึ้นสองข้อความ */
    const again = (list) => { const at = cid && list.find((e) => e.comments.some((c) => c.cid === cid)); return at ? res.status(200).json({ message: at.comments.find((c) => c.cid === cid), eventId: String(at._id), blocked: [], again: true }) : null; };
    if (again(sessions)) return;
    const message = textOf(b.message);
    if (message.length > MAX_TEXT) return fail(res, 400, `ข้อความยาวเกิน ${MAX_TEXT.toLocaleString("en-US")} ตัวอักษร แบ่งส่งเป็นหลายข้อความ`);
    // ไฟล์ต้องเป็นของที่แนบไว้ในงานนี้แล้วเท่านั้น — ไม่รับลิงก์จากหน้าจอ
    const want = [...new Set((Array.isArray(b.files) ? b.files : []).map(String))].slice(0, MAX_FILES);
    const files = (event.sitePhotoFiles || []).filter((f) => want.includes(String(f._id))).sort((x, y) => want.indexOf(String(x._id)) - want.indexOf(String(y._id))) // เรียงตามที่เลือก (อัปพร้อมกันหลายรูป รูปไหนถึงก่อนไม่แน่นอน)
      .map((f) => ({ fileId: String(f._id), fileName: f.fileName, fileUrl: f.fileUrl, fileType: f.fileType }));
    if (!message && !files.length) return fail(res, 400, want.length ? "ไม่พบไฟล์ที่แนบ ลองแนบใหม่อีกครั้ง" : "พิมพ์ข้อความ หรือแนบรูปก่อนส่ง");
    if (tooFast(String(req.userId))) return fail(res, 429, "ส่งข้อความถี่เกินไป รอสักครู่แล้วส่งใหม่");

    const asked = await resolveMentions(b.mentions);
    const mentions = asked.filter((m) => room.guests.has(m.userId) || sessions.some((e) => canSee(m.user, m.userId, e)));
    const uid = String(req.userId);
    const quoted = R.replyOf(sessions, { mid: String(b.replyTo || ""), fileId: String(b.replyFile || ""), guest: room.guest });
    const comment = {
      _id: new mongoose.Types.ObjectId(), userId: uid, userName: userName(req.user), role: req.user.rank || req.user.role || "", message, timestamp: new Date(),
      ...(mentions.length ? { mentions: mentions.map(({ userId, name }) => ({ userId, name })) } : {}),
      ...(files.length ? { files } : {}), ...(cid ? { cid } : {}),
      ...(quoted ? { replyTo: quoted } : {}),
    };
    const r = await CalendarEvent.updateOne({ _id: event._id, ...(cid ? { "comments.cid": { $ne: cid } } : {}) }, { $push: { comments: comment } });
    if (!r.modifiedCount) { // คำขอเดียวกันสองอันมาพร้อมกัน อีกอันเก็บไปก่อนแล้ว · หรืองานเพิ่งถูกลบ
      if (!again(await store.sessionsOf(event, { cid }))) fail(res, 404, "ไม่พบห้องแชทของงานนี้");
      return;
    }
    await ChatRead.updateOne({ userId: uid, room: room.key }, { $max: { readAt: comment.timestamp } }, { upsert: true });
    res.status(201).json({ message: comment, eventId: String(event._id), blocked: asked.filter((m) => !mentions.includes(m)).map((m) => m.name) });

    // ช่างพิมพ์ = แอดมิน/หัวหน้าได้รับด้วย
    chatNotify.queue({ room: room.key, eventId: event._id, at: comment.timestamp, supervisors: !isAdminOrManager(req.user) });
  } catch (err) {
    if (res.headersSent) console.error("❌ แจ้งเตือนแชทไม่สำเร็จ:", err.message);
    else errOut(res, err, "ส่งข้อความ");
  }
}
router.post("/rooms/:id/messages", verifyToken, postMessage);

router.post("/rooms/:id/members", verifyToken, async (req, res) => {
  try {
    const room = await openRoom(req, res);
    if (!room) return;
    if (!canInvite(req, room)) return fail(res, 403, "เพิ่มคนเข้าแชทได้เฉพาะผู้รับผิดชอบงานหรือแอดมิน");
    const want = [...new Set((Array.isArray(req.body?.userIds) ? req.body.userIds : []).map(String))].filter((x) => mongoose.isValidObjectId(x));
    if (!want.length) return fail(res, 400, "เลือกคนที่จะเพิ่มก่อน");
    const inRoom = new Set((await membersIn(room.sessions, room.guests)).filter((m) => m.role !== "ร่วมคุย").map((m) => m.userId));
    const ids = (await User.find({ _id: { $in: want } }).select("_id").lean()).map((u) => String(u._id)).filter((x) => !inRoom.has(x));
    if (room.guests.size + ids.length > MAX_ADDED) return fail(res, 400, `เพิ่มคนได้สูงสุด ${MAX_ADDED} คนต่อห้อง`);
    const byName = userName(req.user);
    // กดซ้ำ/สองคนเพิ่มพร้อมกัน = คนเดียวไม่ซ้ำ และแจ้งเตือนครั้งเดียว
    const added = (await Promise.all(ids.map(async (userId) => {
      const r = await ChatMember.updateOne({ room: room.key, userId }, { $setOnInsert: { by: String(req.userId), byName } }, { upsert: true }).catch((e) => { if (e.code === 11000) return {}; throw e; });
      return r.upsertedCount ? userId : "";
    }))).filter(Boolean);
    res.locals.chatTo = [...(res.locals.chatTo || []), ...added];
    res.status(201).json({ added: added.length, members: await membersIn(room.sessions) });
    if (added.length) chatNotify.welcome({ sessions: room.sessions, room: room.key, userIds: added.filter((x) => x !== String(req.userId)), byName });
  } catch (err) { if (res.headersSent) console.error("❌ เพิ่มคนเข้าแชท:", err.message); else errOut(res, err, "เพิ่มคนเข้าแชท"); }
});

router.delete("/rooms/:id/members/:uid", verifyToken, async (req, res) => {
  try {
    const room = await openRoom(req, res);
    if (!room) return;
    const uid = String(req.params.uid);
    if (uid !== String(req.userId) && !canInvite(req, room)) return fail(res, 403, "เอาคนออกได้เฉพาะผู้รับผิดชอบงานหรือแอดมิน");
    if (!room.guests.has(uid)) return fail(res, 400, "คนนี้มีชื่อในงาน เอาออกจากแชทไม่ได้ ต้องเปลี่ยนทีมของงาน");
    await ChatMember.deleteMany({ room: { $in: R.roomIdsOf(room.sessions) }, userId: uid });
    res.json({ ok: true });
  } catch (err) { errOut(res, err, "เอาคนออกจากแชท"); }
});

async function markRead(req, res) {
  try {
    const room = await openRoom(req, res);
    if (!room) return;
    const userId = String(req.userId);
    // อ่านถึงข้อความที่เห็นบนจอจริง — ข้อความที่เข้ามาระหว่างทางต้องยังนับเป็นยังไม่อ่าน
    const upTo = Number(new Date(req.body?.upTo || 0));
    const now = new Date(Math.min(Date.now(), upTo || Infinity));
    await ChatRead.updateOne({ userId, room: room.key }, { $max: { readAt: now } }, { upsert: true });
    // อ่านในห้องแล้ว = ข้อความเดียวกันในกระดิ่งไม่ต้องค้าง
    const r = await Notification.updateMany({ userId, tag: `chat:${room.key}`, readAt: null }, { $set: { readAt: new Date() } });
    const to = res.locals.chatTo;
    res.locals.chatTo = [userId];
    publish({ topic: "chat", id: String(req.params.id), action: "read", origin: String(req.header("X-Client-Id") || "").slice(0, 64), by: userId, userIds: [userId] });
    publish({ topic: "chatseen", id: String(req.params.id), action: "read", by: userId, userIds: to }); // คนในห้องเห็น "อ่านแล้ว" ขยับ (ส่งแค่รหัส ไม่มีข้อความ)
    if (r.modifiedCount) publish({ topic: "inbox", userIds: [userId], action: "read" });
    res.json({ readAt: now });
  } catch (err) { errOut(res, err, "บันทึกว่าอ่านแล้ว"); }
}
router.put("/rooms/:id/read", verifyToken, markRead);

async function muteRoom(req, res) {
  try {
    const room = await openRoom(req, res);
    if (!room) return;
    const userId = String(req.userId);
    const mutedUntil = R.muteUntil(String(req.body?.for || ""));
    await ChatRead.updateOne({ userId, room: room.key }, { $set: { mutedUntil }, $setOnInsert: { readAt: new Date(0) } }, { upsert: true });
    publish({ topic: "chat", id: String(req.params.id), action: "read", by: userId, userIds: [userId] });
    res.json({ mutedUntil });
  } catch (err) { errOut(res, err, "ตั้งแจ้งเตือนของห้อง"); }
}
router.put("/rooms/:id/mute", verifyToken, muteRoom);

router.put("/pin", verifyToken, async (req, res) => {
  try {
    const userId = String(req.userId);
    const project = R.projectOf({ site: String(req.body?.project || "").slice(0, 200) });
    let room = project && `p:${project}`;
    if (!room) {
      req.params.id = String(req.body?.id || "");
      const r = await openRoom(req, res);
      if (!r) return;
      room = r.key;
    }
    const on = req.body.on === true;
    if (on && await ChatRead.countDocuments({ userId, pinnedAt: { $ne: null } }) >= MAX_PINS) return fail(res, 400, `ปักหมุดได้สูงสุด ${MAX_PINS} รายการ`);
    await ChatRead.updateOne({ userId, room }, { $set: { pinnedAt: on ? new Date() : null }, $setOnInsert: { readAt: new Date(0) } }, { upsert: true });
    publish({ topic: "chat", action: "read", by: userId, userIds: [userId] });
    res.json({ pinned: on });
  } catch (err) { errOut(res, err, "ปักหมุด"); }
});

router.put("/rooms/:id/pin-message", verifyToken, async (req, res) => {
  try {
    const mid = String(req.body?.mid || "");
    const room = await openRoom(req, res, { mid });
    if (!room) return;
    const at = mid && room.sessions.find((e) => (e.comments || []).some((c) => String(c._id) === mid && !c.deletedAt));
    if (mid && !at) return fail(res, 404, "ไม่พบข้อความนี้");
    await CalendarEvent.updateMany({ _id: { $in: room.sessions.map((e) => e._id) }, chatPin: { $exists: true } }, { $unset: { chatPin: 1 } });
    if (!at) return res.json({ pin: null });
    const c = at.comments.find((x) => String(x._id) === mid);
    const pin = { id: mid, by: c.userName || "", text: R.quoteOf(c), pinnedBy: userName(req.user), at: new Date() };
    await CalendarEvent.updateOne({ _id: at._id }, { $set: { chatPin: pin } });
    res.json({ pin });
  } catch (err) { errOut(res, err, "ปักหมุดข้อความ"); }
});

/** ข้อความของฉันที่ยังแก้/ยกเลิกได้ → { room, at, c } · null = ตอบกลับไปแล้ว */
async function ownMessage(req, res, verb) {
  const mid = String(req.params.mid);
  const room = await openRoom(req, res, { mid });
  if (!room) return null;
  const at = room.sessions.find((e) => e.comments.some((c) => String(c._id) === mid));
  const c = at?.comments.find((x) => String(x._id) === mid);
  const no = !c ? [404, "ไม่พบข้อความนี้"]
    : String(c.userId || "") !== String(req.userId) ? [403, `${verb}ได้เฉพาะข้อความของตัวเอง`]
    : !c.deletedAt && Date.now() - new Date(c.timestamp).getTime() > UNSEND_MS ? [400, `${verb}ได้ภายใน 24 ชั่วโมงหลังส่ง`] : null;
  if (no) { fail(res, ...no); return null; }
  return { mid, room, at, c };
}

router.put("/rooms/:id/messages/:mid", verifyToken, async (req, res) => {
  try {
    const mine = await ownMessage(req, res, "แก้");
    if (!mine) return;
    const { mid, room, at, c } = mine;
    const message = textOf(req.body?.message);
    if (c.deletedAt) return fail(res, 400, "ข้อความนี้ถูกยกเลิกแล้ว");
    if (!message && !c.files?.length) return fail(res, 400, "พิมพ์ข้อความก่อนบันทึก");
    if (message.length > MAX_TEXT) return fail(res, 400, `ข้อความยาวเกิน ${MAX_TEXT.toLocaleString("en-US")} ตัวอักษร`);
    if (tooFast(String(req.userId))) return fail(res, 429, "แก้ถี่เกินไป รอสักครู่แล้วลองใหม่");
    const mentions = (await resolveMentions(req.body?.mentions)).filter((m) => room.guests.has(m.userId) || room.sessions.some((e) => canSee(m.user, m.userId, e))).map(({ userId, name }) => ({ userId, name }));
    const editedAt = new Date();
    await CalendarEvent.updateOne({ _id: at._id, comments: { $elemMatch: { _id: c._id, deletedAt: null } } }, { $set: { "comments.$.message": message, "comments.$.editedAt": editedAt, "comments.$.mentions": mentions } });
    // คำตอบและหมุดที่อ้างถึงข้อความนี้ต้องตรงกับที่แก้
    const ids = room.sessions.map((e) => e._id);
    const text = R.quoteOf({ ...c, message });
    await CalendarEvent.updateMany({ _id: { $in: ids }, "comments.replyTo.id": mid }, { $set: { "comments.$[r].replyTo.text": text } }, { arrayFilters: [{ "r.replyTo.id": mid, "r.replyTo.fileId": null }] });
    await CalendarEvent.updateMany({ _id: { $in: ids }, "chatPin.id": mid }, { $set: { "chatPin.text": text } });
    res.json({ message: { ...c, message, mentions, editedAt } });
  } catch (err) { errOut(res, err, "แก้ข้อความ"); }
});

router.delete("/rooms/:id/messages/:mid", verifyToken, async (req, res) => {
  try {
    const mine = await ownMessage(req, res, "ยกเลิก");
    if (!mine) return;
    const { mid, room, at, c } = mine;
    if (c.deletedAt) return res.json({ ok: true });
    await CalendarEvent.updateOne({ _id: at._id, "comments._id": c._id }, { $set: { "comments.$.message": GONE, "comments.$.deletedAt": new Date() }, $unset: { "comments.$.files": 1, "comments.$.mentions": 1, "comments.$.replyTo": 1 } });
    // ข้อความที่อ้างถึงไว้ในคำตอบ/หมุด ต้องหายตามด้วย
    const ids = room.sessions.map((e) => e._id);
    await CalendarEvent.updateMany({ _id: { $in: ids }, "comments.replyTo.id": mid }, { $set: { "comments.$[r].replyTo.text": GONE }, $unset: { "comments.$[r].replyTo.fileId": 1, "comments.$[r].replyTo.fileName": 1, "comments.$[r].replyTo.fileUrl": 1, "comments.$[r].replyTo.fileType": 1 } }, { arrayFilters: [{ "r.replyTo.id": mid }] });
    await CalendarEvent.updateMany({ _id: { $in: ids }, "chatPin.id": mid }, { $unset: { chatPin: 1 } });
    res.json({ ok: true });
  } catch (err) { errOut(res, err, "ยกเลิกข้อความ"); }
});

// 🔒 แจ้งเตือนทำงานตอนแอปปิดอยู่ ไม่มีรหัสล็อกอิน — ใช้รหัสที่แนบมากับแจ้งเตือน: ของคนเดียว ห้องเดียว หมดอายุ 12 ชม. (services/chatNotify.js)
router.post("/rooms/:id/quick", async (req, res) => {
  const user = await chatNotify.quickUser(req.body?.t, req.params.id).catch(() => null);
  if (!user) return fail(res, 401, "หมดเวลาตอบจากแจ้งเตือน เปิดแอปเพื่อตอบ");
  req.user = user;
  req.userId = String(user._id);
  const { action } = req.body;
  if (action === "read") return markRead(req, res);
  if (action === "mute" || action === "unmute") { req.body = { for: action === "mute" ? "always" : "" }; return muteRoom(req, res); }
  req.body = { message: req.body.message, cid: req.body.cid };
  return postMessage(req, res);
});

module.exports = router;

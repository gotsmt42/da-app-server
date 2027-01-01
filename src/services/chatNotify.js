/**
 * chatNotify — แจ้งเตือนของแชทงาน (28 ธ.ค. 2569 ผู้ใช้: "รูปแบบการแจ้งเตือนทำให้เหมาะสม แบบแอพแชทมืออาชีพ")
 *
 *   • ห้องละ 1 แจ้งเตือน: หัวข้อ = โครงการ · ข้อความล่าสุด · งานไหน ยังไม่อ่านกี่ข้อความ (chatRooms.noticeOf)
 *   • รอ 2 วินาทีก่อนส่ง: พิมพ์รัวๆ = เด้งครั้งเดียว · คนที่เปิดห้องอยู่ (คอม) อ่านไปแล้ว = มือถือไม่ดัง
 *   • ห้องที่ปิดแจ้งเตือนไว้ = เงียบ ยกเว้นถูก @ · หมวด/ช่วงห้ามรบกวนของแต่ละคนยังมีผล (PushNotify.audienceOf)
 *   • ไม่ลงกระดิ่ง (มีเลขที่ไอคอนแชทแล้ว)
 */
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const ChatRead = require("../models/ChatRead");
const ChatMember = require("../models/ChatMember");
const User = require("../models/User");
const { can, rankFilter, SUPERVISOR_ROLES } = require("../config/roles");
const { findEvents } = require("./eventOpCache");
const { staff } = require("./people");
const store = require("./chatStore");
const { makeUserResolver } = require("../utils/personMatch");
const R = require("./chatRooms");

const HOLD_MS = 2000;
const RECENT = 200; // ข้อความล่าสุดที่ใช้ทำแจ้งเตือนและนับที่ยังไม่อ่าน
const QUICK_TTL = "12h";
const waiting = new Map(); // ห้อง → { from, eventId, supervisors }

const participant = (e, uid, fname) => require("../routes/calendarEvent/shared").isJobParticipant(e, uid, fname); // ⚠️ shared เรียก PushNotify → โหลดตอนใช้ กันวนกัน
const canSee = (user, uid, e) => can(user, "viewAllJobs") || participant(e, uid, user?.fname);
/** พนักงานใหม่ไม่ต้องไล่อ่านข้อความก่อนเข้าทำงาน */
const sinceOf = (user) => Math.max(R.CHAT_SINCE, new Date(user?.createdAt || 0).getTime() || 0);
/** คนที่ถูกเพิ่มเข้าห้องนี้ → Map(userId → แถว) */
const guestsOf = async (sessions) => new Map((await ChatMember.find({ room: { $in: R.roomIdsOf(sessions) } }).sort({ at: 1 }).lean()).map((g) => [g.userId, g]));
/** ห้องที่คนนี้ถูกเพิ่มเข้าไป → Map(ห้อง → เวลาที่ถูกเพิ่ม) */
const joinedBy = (rows) => new Map(rows.map((g) => [g.room, new Date(g.at).getTime()]));
const joinedAt = (joined, sessions) => { const at = R.roomIdsOf(sessions).map((k) => joined.get(k)).filter(Boolean); return at.length ? Math.min(...at) : 0; };
/** นับข้อความใหม่ตั้งแต่เมื่อไร — คนที่ถูกเพิ่มทีหลัง ข้อความเก่ายังอ่านได้แต่ไม่ขึ้นเป็นเลขค้าง */
const sinceIn = (user, uid, sessions, at) => (at && !sessions.some((e) => canSee(user, uid, e)) ? Math.max(sinceOf(user), at) : sinceOf(user));
async function membersIn(sessions, guests) {
  const [users, added] = await Promise.all([staff(), guests || guestsOf(sessions)]);
  return R.membersOf(sessions, makeUserResolver(users), [...added.values()], (u) => sessions.some((e) => canSee(u, String(u._id), e)));
}
/** ทุกคนที่เปิดห้องนี้ได้ (มีชื่อในงาน · เห็นทุกงาน · ถูกเพิ่มเข้าแชท) — ผู้รับสัญญาณเรียลไทม์ของห้อง */
const audienceOf = async (sessions, guests) => (await staff()).filter((u) => guests.has(String(u._id)) || sessions.some((e) => canSee(u, String(u._id), e))).map((u) => String(u._id));

/** ข้อความแชทที่ยังไม่อ่านของแต่ละคน → Map(userId → จำนวน) สำหรับตัวเลขบนไอคอนแอป */
async function unreadTotals(userIds) {
  const out = new Map();
  try {
    const events = await findEvents({ unscheduled: { $ne: true }, department: { $ne: "sales" }, "comments.timestamp": { $gt: new Date(R.CHAT_SINCE) } },
      { select: "jobGroupId start comments userId team resPerson teamMembers responsiblePerson responsiblePersonId" });
    if (!events.length) return out;
    const [users, rows, added] = await Promise.all([
      User.find({ _id: { $in: userIds } }).select("-password").lean(),
      ChatRead.find({ userId: { $in: userIds } }).select("userId room readAt mutedUntil").lean(),
      ChatMember.find({ userId: { $in: userIds } }).lean(),
    ]);
    const rooms = R.groupRooms(events);
    const reads = new Map(rows.map((r) => [`${r.userId}|${r.room}`, r]));
    users.forEach((u) => {
      const uid = String(u._id);
      let n = 0;
      const joined = joinedBy(added.filter((g) => g.userId === uid));
      rooms.forEach((all, key) => {
        const at = joinedAt(joined, all);
        const s = at ? all : all.filter((e) => canSee(u, uid, e));
        if (!s.length) return;
        const r = reads.get(`${uid}|${key}`);
        n += R.countOf(s, uid, { readAt: r?.readAt, since: sinceIn(u, uid, all, at), muted: R.isMuted(r) });
      });
      out.set(uid, n);
    });
  } catch (err) { console.error("❌ นับแชทที่ยังไม่อ่านไม่สำเร็จ:", err.message); }
  return out;
}

// ── ปุ่มบนแจ้งเตือน (ปิดแจ้งเตือน · ตอบกลับ) ─────────────────────────────────────
// 🔒 กุญแจคนละดอกกับรหัสล็อกอิน — รหัสนี้จึงใช้เรียก API อื่นไม่ได้
const quickKey = () => crypto.createHmac("sha256", String(process.env.APP_SECRET)).update("chat-quick").digest("hex");
const quickToken = (user, eventId) => jwt.sign({ u: String(user._id), e: String(eventId), v: user.sessionVersion || 0 }, quickKey(), { expiresIn: QUICK_TTL });
/** คืนผู้ใช้ เมื่อรหัสถูกต้อง เป็นของห้องนี้ และยังไม่ถูกบังคับออกจากระบบ */
async function quickUser(token, eventId) {
  const d = jwt.verify(String(token || ""), quickKey(), { algorithms: ["HS256"] });
  if (d.e !== String(eventId)) return null;
  const user = await User.findById(d.u);
  return user && (user.sessionVersion || 0) === d.v ? user : null;
}

/** รูปย่อจาก Cloudinary — รูปเริ่มต้น/ลิงก์อื่นไม่ใช้ */
const cloud = (url, how) => (/^https:\/\/res\.cloudinary\.com\/.+\/image\/upload\//.test(String(url || "")) ? url.replace("/image/upload/", `/image/upload/${how}/`) : "");

async function flush(key) {
  const job = waiting.get(key);
  waiting.delete(key);
  if (!job) return;
  const head = await store.headOf(job.eventId);
  const sessions = head ? await store.sessionsOf(head, { tail: RECENT }) : [];
  if (!sessions.length) return;
  const named = sessions.flatMap((e) => (e.comments || []).filter((c) => new Date(c.timestamp).getTime() >= job.from).flatMap((c) => (c.mentions || []).map((m) => m.userId)));
  const bosses = job.supervisors ? (await User.find(rankFilter(SUPERVISOR_ROLES)).select("_id").lean()).map((u) => String(u._id)) : [];
  const guests = await guestsOf(sessions);
  const ids = [...new Set([...(await membersIn(sessions, guests)).map((m) => m.userId), ...named, ...bosses].filter(Boolean).map(String))];
  const [users, rows] = await Promise.all([User.find({ _id: { $in: ids } }).select("-password").lean(), ChatRead.find({ room: key, userId: { $in: ids } }).lean()]);
  const faces = new Map(users.map((u) => [String(u._id), u.imageUrl]));
  const notices = new Map();
  users.forEach((u) => {
    const uid = String(u._id);
    const r = rows.find((x) => x.userId === uid);
    const added = guests.get(uid);
    const n = (added || sessions.some((e) => canSee(u, uid, e))) && R.noticeOf(sessions, uid, { readAt: r?.readAt, since: sinceIn(u, uid, sessions, added && new Date(added.at).getTime()), from: job.from, muted: R.isMuted(r) });
    if (!n) return;
    const icon = cloud(faces.get(n.by), "c_fill,g_face,w_192,h_192,r_max,f_png");
    const image = cloud(n.photo, "c_limit,w_900,f_jpg,q_auto");
    notices.set(uid, { title: n.title, body: n.body, who: n.who, text: n.text, job: n.job, url: `/chat/${n.eventId}`, room: n.eventId, t: quickToken(u, n.eventId), ...(icon ? { icon } : {}), ...(image ? { image } : {}) });
  });
  if (!notices.size) return;
  const [first] = notices.values();
  await require("./PushNotify").sendPushToUsers([...notices.keys()], { title: first.title, body: first.body, url: first.url, tag: `chat:${key}`, kind: "chat", bell: false, renotify: true }, { per: (uid) => notices.get(uid) });
}

/** บอกคนที่เพิ่งถูกเพิ่มเข้าห้อง (ลงกระดิ่งด้วย — ยังไม่เคยเห็นห้องนี้) */
function welcome({ sessions, room, userIds, byName }) {
  const e = R.currentSession(sessions);
  const place = e.site || e.company || e.title || "แชทงาน";
  const job = [e.title, e.system].filter(Boolean).join(" · ");
  return require("./PushNotify").sendPushToUsers(userIds, { title: place, body: [`${byName || "มีคน"} เพิ่มคุณเข้าแชทงาน`, job].filter(Boolean).join("\n"), url: `/chat/${e._id}`, tag: `chatadd:${room}`, kind: "chat" })
    .catch((err) => console.error("❌ แจ้งคนที่ถูกเพิ่มเข้าแชทไม่สำเร็จ:", err.message));
}

/** มีข้อความใหม่ในห้อง — รวมข้อความที่มาติดกันเป็นแจ้งเตือนเดียว */
function queue({ room, eventId, at, supervisors }) {
  const had = waiting.get(room);
  if (had) { had.supervisors ||= supervisors; return; }
  waiting.set(room, { from: new Date(at).getTime(), eventId: String(eventId), supervisors });
  setTimeout(() => flush(room).catch((err) => console.error("❌ แจ้งเตือนแชทไม่สำเร็จ:", err.message)), HOLD_MS);
}

module.exports = { queue, welcome, guestsOf, joinedBy, joinedAt, sinceIn, unreadTotals, quickToken, quickUser, canSee, sinceOf, membersIn, audienceOf };

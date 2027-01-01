/**
 * chatRooms — ห้องแชทของงาน (28 ธ.ค. 2569 ผู้ใช้: "อยากมีระบบแชทกลาง ให้ดำเนินการต่างๆ เกี่ยวกับงานได้")
 *
 *   1 งาน = 1 ห้อง (งานหลายวัน = ห้องเดียว) · คนในงานอยู่ในห้องเอง ไม่ต้องเชิญ
 *   ข้อความ = Events.comments ชุดเดิม ("คุยเรื่องงาน" ในหน้าต่างงาน) จึงเห็นตรงกันทุกหน้า ไม่มีข้อมูลสองชุด
 *
 * ไฟล์นี้ = ตรรกะล้วน (ไม่แตะฐานข้อมูล) ตรวจด้วย npm run check:chat · เส้นทาง API อยู่ที่ routes/chat.js
 */
const DAY = 86400000;
const CLOSED = "ดำเนินการเสร็จสิ้น";
/** วันที่เริ่มใช้แชท — ข้อความก่อนหน้านี้ไม่นับเป็น "ยังไม่อ่าน" */
const CHAT_SINCE = Date.UTC(2026, 11, 27, 17);
/** เหตุการณ์ในงานที่ขึ้นเป็นบรรทัดในแชท (หน้าจอใช้ชุดเดียวกัน: da-app features/chat/timeline.js) */
const STEP_LOGS = ["job_ack", "job_declined", "job_confirmed", "check_in", "check_out", "follow_up", "close_requested", "close_approved", "close_rejected", "job_cancelled", "schedule_changed", "team_changed"];

const ms = (d) => { const t = d ? new Date(d).getTime() : 0; return Number.isFinite(t) ? t : 0; };
/** วันที่ตามเวลาไทย เป็นเลขวัน */
const thDay = (d) => Math.floor((ms(d) + 7 * 3600000) / DAY);
const roomKeyOf = (e) => String(e.jobGroupId || e._id);

function groupRooms(events) {
  const m = new Map();
  events.forEach((e) => { const k = roomKeyOf(e); if (!m.has(k)) m.set(k, []); m.get(k).push(e); });
  m.forEach((list) => list.sort((a, b) => ms(a.start) - ms(b.start)));
  return m;
}

/** วันสุดท้ายที่เข้างานจริง — งานทั้งวันเก็บ end เป็นวันถัดไป */
const lastDayOf = (e) => (e.end ? Math.max(thDay(e.start), thDay(e.end) - (e.allDay ? 1 : 0)) : thDay(e.start));
const coversToday = (e, now = Date.now()) => thDay(e.start) <= thDay(now) && lastDayOf(e) >= thDay(now);

/** วันที่ห้องนี้กำลังพูดถึง: วันนี้ → วันที่ผ่านมาล่าสุดที่ยังไม่ปิด → วันถัดไป → วันสุดท้าย */
function currentSession(sessions, now = Date.now()) {
  const open = sessions.filter((e) => e.status !== CLOSED && !e.cancelledAt);
  return open.find((e) => coversToday(e, now))
    || open.filter((e) => lastDayOf(e) < thDay(now)).pop()
    || open.find((e) => thDay(e.start) > thDay(now))
    || sessions[sessions.length - 1];
}

/** ข้อความของคนอื่นที่ยังไม่อ่าน เรียงเก่า → ใหม่ */
function unreadList(sessions, uid, readAt, since = CHAT_SINCE) {
  const from = Math.max(ms(readAt), ms(since));
  return sessions.flatMap((e) => (e.comments || []).filter((c) => String(c.userId || "") !== String(uid) && !c.deletedAt && ms(c.timestamp) > from))
    .sort((a, b) => ms(a.timestamp) - ms(b.timestamp));
}
const unreadOf = (...a) => unreadList(...a).length;
const names = (c, uid) => (c.mentions || []).some((m) => String(m?.userId) === String(uid)) || String(c.replyTo?.userId || "") === String(uid);
/** เลขบนไอคอน: ห้องที่ปิดแจ้งเตือนไว้นับเฉพาะข้อความที่ถูก @ หรือตอบกลับเรา */
const countOf = (sessions, uid, { readAt, since, muted } = {}) => {
  const list = unreadList(sessions, uid, readAt, since);
  return muted ? list.filter((c) => names(c, uid)).length : list.length;
};
const isMuted = (row, now = Date.now()) => ms(row?.mutedUntil) > now;
/** ปิดแจ้งเตือนถึงเมื่อไร: 1 ชั่วโมง · ถึง 8 โมงเช้าถัดไป (เวลาไทย) · จนกว่าจะเปิดเอง · อื่นๆ = เปิด */
function muteUntil(kind, now = Date.now()) {
  if (kind === "hour") return new Date(now + 3600000);
  if (kind === "morning") { const eight = thDay(now) * DAY + 3600000; return new Date(eight > now ? eight : eight + DAY); }
  return kind === "always" ? new Date(Date.UTC(9999, 0, 1)) : null;
}

const isPhoto = (f) => /^image\//.test(f?.fileType || "") || /\.(jpe?g|png|webp|gif|heic)$/i.test(f?.fileName || "");
const filesNoun = (files) => (files.length > 1 ? (files.every(isPhoto) ? `รูปภาพ ${files.length} รูป` : `ไฟล์ ${files.length} ไฟล์`) : isPhoto(files[0]) ? "รูปภาพ" : files[0].fileName || "ไฟล์");
/** ข้อความสั้นสำหรับอ้างถึง (ตอบกลับ · ปักหมุด) */
const quoteOf = (c) => { const t = String(c.message || "").replace(/\s+/g, " ").trim() || ((c.files || []).length ? filesNoun(c.files) : ""); return t.length > 120 ? `${t.slice(0, 119)}…` : t; };
const OPEN_FILES = ["sitePhotoFiles", "reportFiles"]; // ทุกคนในห้องเห็นได้ รวมคนที่ถูกเพิ่มเข้าแชท
/**
 * สิ่งที่กำลังตอบกลับ: ข้อความ (mid) · รูป/ไฟล์ใบเดียวในข้อความ (mid + fileId) · ไฟล์ที่แนบจากหน้าอื่น (fileId)
 * 🔒 ลิงก์ไฟล์เก็บไว้เฉพาะไฟล์ที่ทุกคนในห้องเห็นได้ — บิล/ใบเสนอราคาอ้างได้แค่ชื่อ · คนที่ถูกเพิ่มเข้าแชทอ้างไฟล์ที่ตัวเองไม่เห็นไม่ได้
 */
function replyOf(sessions, { mid = "", fileId = "", guest = false } = {}) {
  const pic = (f) => ({ fileName: f.fileName || "", fileUrl: f.fileUrl || "", fileType: f.fileType || "" });
  const c = mid && sessions.flatMap((e) => e.comments || []).find((x) => String(x._id) === String(mid) && !x.deletedAt);
  if (c) {
    const one = fileId && (c.files || []).find((f) => String(f.fileId) === String(fileId));
    const first = one || (!String(c.message || "").trim() && (c.files || [])[0]);
    return { id: String(c._id), userId: String(c.userId || ""), by: c.userName || "", text: one ? filesNoun([one]) : quoteOf(c), ...(one ? { fileId: String(one.fileId) } : {}), ...(first ? pic(first) : {}) };
  }
  if (mid || !fileId) return null;
  for (const e of sessions) {
    for (const [k, list] of Object.entries(e)) {
      if (!/Files$/.test(k) || !Array.isArray(list) || (guest && !OPEN_FILES.includes(k))) continue;
      const f = list.find((x) => String(x?._id) === String(fileId));
      if (f) return { userId: "", by: f.uploadedBy || "", text: filesNoun([f]), fileId: String(f._id), ...pic(f), ...(OPEN_FILES.includes(k) ? {} : { fileUrl: "" }) };
    }
  }
  return null;
}
/** ข้อความที่ปักล่าสุดของห้อง */
const pinOf = (sessions) => sessions.map((e) => e.chatPin).filter((p) => p?.id).sort((a, b) => ms(b.at) - ms(a.at))[0] || null;
function filesText(files) {
  const n = files.length;
  if (files.every(isPhoto)) return n > 1 ? `ส่งรูป ${n} รูป` : "ส่งรูป";
  return n > 1 ? `ส่งไฟล์ ${n} ไฟล์` : `ส่งไฟล์ ${files[0].fileName || ""}`.trim();
}
/**
 * ข้อความแจ้งเตือนของคนหนึ่ง — ห้องละ 1 อัน: หัวข้อ = โครงการ · ข้อความล่าสุด · บรรทัดล่าง = งานไหน กับจำนวนที่ยังไม่อ่าน
 * @param from ข้อความตั้งแต่เวลานี้คือรอบที่กำลังแจ้ง · คืน null = ไม่ต้องแจ้ง (อ่านแล้ว/ปิดแจ้งเตือน)
 */
function noticeOf(sessions, uid, { readAt, since, from = 0, muted = false } = {}) {
  const unread = unreadList(sessions, uid, readAt, since);
  const fresh = unread.filter((c) => ms(c.timestamp) >= ms(from));
  const reply = (c) => String(c.replyTo?.userId || "") === String(uid);
  const named = [...fresh].reverse().find((c) => names(c, uid));
  const c = named || (muted ? null : fresh[fresh.length - 1]);
  if (!c) return null;
  const e = sessions.find((s) => (s.comments || []).includes(c));
  const files = c.files || [];
  const text = String(c.message || "").replace(/\s+/g, " ").trim() || (files.length ? filesText(files) : "");
  const place = e.site || e.company || "";
  const job = [place && e.title, e.system].filter(Boolean).join(" · ");
  const who = `${c.userName || "มีคน"}${!named ? "" : reply(c) ? " ตอบกลับคุณ" : " กล่าวถึงคุณ"}`;
  const said = text.length > 160 ? `${text.slice(0, 159)}…` : text;
  return {
    title: place || e.title || "แชทงาน", who, text: said, job, // แยกบรรทัด: ห้อง · คนส่ง · ข้อความ (แบบ LINE)
    body: [`${who}: ${said}`, [job, unread.length > 1 && `ยังไม่อ่าน ${unread.length} ข้อความ`].filter(Boolean).join(" · ")].filter(Boolean).join("\n"),
    by: String(c.userId || ""), photo: files.find(isPhoto)?.fileUrl || "", named: Boolean(named), eventId: String(e._id),
  };
}

/**
 * เรื่องล่าสุดของห้อง — มีคนคุยแล้ว = ข้อความล่าสุดเสมอ · ยังไม่มีใครคุย = ขั้นตอนงานที่เพิ่งทำ
 * 🐛 (1 ม.ค. 2570 ผู้ใช้: "แชทที่มาล่าสุดไม่ขึ้นมาแสดงบน") เดิมบันทึกเข้างาน/งานที่เพิ่งลงนับปนกับข้อความ ห้องที่ไม่มีใครคุยจึงแซงแชทจริง
 */
function lastOf(sessions) {
  let best = null;
  const talk = hasTalk(sessions);
  const take = (x) => { if (x.at && (!best || x.at >= best.at)) best = x; };
  sessions.forEach((e) => {
    (e.comments || []).forEach((c) => take({ at: ms(c.timestamp), kind: "msg", by: c.userName || "", userId: String(c.userId || ""), text: String(c.message || "").slice(0, 120), files: (c.files || []).length }));
    if (!talk) (e.activityLog || []).filter((l) => STEP_LOGS.includes(l.action)).forEach((l) => take({ at: ms(l.timestamp), kind: "step", by: l.userName || "", action: l.action }));
  });
  return best;
}

/** งานที่ควรมีห้องในรายการแม้ยังไม่มีใครพิมพ์: ยังไม่ปิด และเข้างานในช่วง 14 วันก่อน – 7 วันข้างหน้า */
const isActive = (sessions, now = Date.now()) => sessions.some((e) => e.status !== CLOSED && !e.cancelledAt && e.start
  && thDay(e.start) <= thDay(now) + 7 && lastDayOf(e) >= thDay(now) - 14);
const isOpen = (sessions) => sessions.some((e) => e.status !== CLOSED && !e.cancelledAt);
/** แถวของโครงการที่ยังไม่มีใครคุย — เฉพาะช่องที่รายการใช้ ค่าว่างไม่ส่ง */
const BRIEF = ["key", "eventId", "site", "title", "system", "time", "visitCount", "contractStart", "contractEnd", "contractYears", "intervalMonths", "start", "status", "cancelled", "closeRequested", "muted", "siteJobs"];
const briefRow = (r) => Object.fromEntries(BRIEF.filter((k) => r[k]).map((k) => [k, r[k]]));
/** โครงการที่ไม่มีห้องไหนอยู่ในรายการเลย โครงการละงาน (1 ม.ค. 2570 ผู้ใช้: "ทำไมงานแสดงน้อยจัง" · "ให้แสดงหมด")
 *  ตัวแทน = งานที่ยังไม่ปิดก่อน แล้วที่ใกล้วันนี้ที่สุด · เรียงแบบเดียวกัน @param all, shown [[key, sessions]] */
function missingProjects(all, shown, now = Date.now()) {
  const nameOf = ([key, s]) => projectOf(s[0]) || key;
  const away = ([, s]) => Math.min(...s.map((e) => Math.abs(ms(e.start) - now)));
  const order = (a, b) => isOpen(b[1]) - isOpen(a[1]) || away(a) - away(b);
  const have = new Set(shown.map(nameOf));
  const best = new Map();
  all.filter((x) => !have.has(nameOf(x))).sort(order).forEach((x) => { if (!best.has(nameOf(x))) best.set(nameOf(x), x); });
  return [...best.values()];
}
const hasTalk = (sessions) => sessions.some((e) => (e.comments || []).length);

function rowOf(key, sessions, { uid, readAt, since, muted = false, pinned = false, now = Date.now() } = {}) {
  const e = currentSession(sessions, now);
  const last = lastOf(sessions);
  const talked = hasTalk(sessions);
  return {
    key, eventId: String(e._id), site: e.site || e.company || "", title: e.title || "", system: e.system || "", jobNo: e.jobNo || "",
    time: e.time || "", visitCount: e.visitCount, contractStart: e.contractStart, contractEnd: e.contractEnd, contractYears: e.contractYears, intervalMonths: e.intervalMonths, // ป้าย "ครั้งที่" เหมือนหน้าอื่น
    start: e.start, end: e.end, allDay: e.allDay, days: sessions.length, today: sessions.some((s) => s.status !== CLOSED && !s.cancelledAt && coversToday(s, now)),
    status: e.status || "", cancelled: Boolean(e.cancelledAt), closeRequested: Boolean(e.closeRequested), approvalStatus: e.approvalStatus || "approved",
    last: last && { ...last, at: new Date(last.at) },
    sortAt: talked ? last?.at || 0 : 0, near: Math.abs(ms(e.start) - ms(now)),
    unread: unreadOf(sessions, uid, readAt, since), muted, pinned, talked,
    at: talked && last ? new Date(last.at) : null, // เวลาของข้อความล่าสุด · ยังไม่มีใครคุย = ไม่มีเวลา
  };
}

/** ข้อความล่าสุดอยู่บน · ห้องที่ยังไม่มีใครคุยต่อท้าย งานใกล้วันนี้ก่อน */
const byTalk = (a, b) => b.sortAt - a.sortAt || a.near - b.near;

const TALKED = "ร่วมคุย";
const norm = (s) => String(s || "").toLowerCase().replace(/\s+/g, " ").trim();
/** ชื่อโครงการสำหรับเทียบกัน (งานของโครงการเดียวกันพิมพ์เว้นวรรค/ตัวเล็กใหญ่ต่างกันได้) */
const projectOf = (e) => norm(e?.site || e?.company);
/** ค้นหา: ทุกคำต้องเจอในชื่อโครงการ/งาน/เลขงาน/คนในงาน */
function matches(sessions, q) {
  const words = norm(q).split(" ").filter(Boolean);
  const text = norm(sessions.map((e) => [e.site, e.company, e.title, e.system, e.jobNo, e.docNo, e.contractNo, e.team, e.responsiblePerson, ...(e.teamMembers || []).map((m) => m?.name)].join(" ")).join(" "));
  return words.every((w) => text.includes(w));
}

/** ข้อความช่วงที่มีคำค้น ให้เห็นคำนั้นในแถวเดียว */
function around(message, q) {
  const t = String(message || "").replace(/\s+/g, " ").trim();
  const i = t.toLowerCase().indexOf(norm(q));
  return (i > 24 ? `…${t.slice(i - 12)}` : t).slice(0, 120);
}

/** ชื่อที่ใช้หาคนที่ถูกเพิ่มเข้าห้อง — งานวันเดียวที่ภายหลังเพิ่มวัน ยังเจอคนที่เพิ่มไว้ก่อน */
const roomIdsOf = (sessions) => [...new Set(sessions.flatMap((e) => [e.jobGroupId, e._id]).filter(Boolean).map(String))];

/**
 * งานในมุมของคนที่ถูกเพิ่มเข้าแชท: รู้ว่างานอะไร ที่ไหน ถึงขั้นไหน และเห็นรูปหน้างานกับ Service Report
 * 🔒 ไม่ส่งมูลค่างาน บิล ใบเสนอราคา สัญญา หรือบันทึกภายใน — ส่งเฉพาะที่อยู่ในรายการ กับธงถูก/ผิดและวันที่ (ใช้คำนวณขั้น)
 */
const GUEST_FIELDS = new Set(["_id", "jobGroupId", "site", "company", "title", "system", "jobNo", "time", "visitCount", "start", "end", "allDay", "startTime", "endTime", "status", "approvalStatus", "department",
  "team", "resPerson", "teamMembers", "responsiblePerson", "responsiblePersonId", "userId", "contactName", "contactTel", "comments", "chatPin", "sitePhotoFiles", "reportFiles"]);
function guestView(e) {
  const out = {};
  Object.entries(e).forEach(([k, v]) => {
    if (GUEST_FIELDS.has(k) || typeof v === "boolean" || v instanceof Date) out[k] = v;
    else if (/Files$/.test(k) && Array.isArray(v)) out[k] = v.map((f) => ({ _id: f._id })); // รู้แค่ว่ามีเอกสารแล้ว
  });
  out.teamMembers = (e.teamMembers || []).map((m) => ({ userId: m?.userId, name: m?.name }));
  out.activityLog = (e.activityLog || []).filter((l) => STEP_LOGS.includes(l.action)).map(({ action, userName, timestamp }) => ({ action, userName, timestamp }));
  return out;
}

/**
 * คนในห้อง = คนที่มีชื่อในงาน + คนที่ถูกเพิ่มเข้าแชท · ช่องเดียวกันหลายคนไม่ซ้ำ · resolve(id, name) → ผู้ใช้
 * @param guests แถวของ ChatMember · @param stays (user) คนที่เคยคุยแต่เปิดห้องไม่ได้แล้ว (ถูกเอาออก) ไม่ต้องแสดง
 */
function membersOf(sessions, resolve, guests = [], stays = () => true) {
  const out = new Map();
  const add = (id, name, role, extra) => {
    const u = resolve(id, name);
    if (role === TALKED && u && !stays(u)) return;
    const key = u ? String(u._id) : name ? `n:${norm(name)}` : "";
    if (!key || out.has(key)) return;
    out.set(key, { userId: u ? String(u._id) : "", name: u ? [u.fname, u.lname].filter(Boolean).join(" ") || u.username || name : name, imageUrl: u?.imageUrl || "", role, ...extra });
  };
  sessions.forEach((e) => add(e.responsiblePersonId, e.responsiblePerson, "ผู้รับผิดชอบ"));
  sessions.forEach((e) => add(e.resPerson, e.team, "หัวหน้าทีม"));
  sessions.forEach((e) => (e.teamMembers || []).forEach((m) => add(m?.userId, m?.name, "ลูกทีม")));
  sessions.forEach((e) => add(e.userId, "", "ผู้ลงงาน"));
  guests.forEach((g) => { if (resolve(g.userId, "")) add(g.userId, "", "เพิ่มเข้าแชท", { guest: true, addedBy: g.byName || "", addedAt: g.at }); });
  sessions.forEach((e) => (e.talkers || e.comments || []).forEach((c) => add(c.userId, c.userName, TALKED)));
  return [...out.values()];
}

/**
 * หน้าจอเก่าส่งข้อความด้วยการเขียนทับทั้งชุด (PUT /events/:id { comments })
 * 🐛 สองคนพิมพ์พร้อมกัน คนหลังเขียนทับข้อความคนแรกหาย → รับเฉพาะข้อความใหม่ มาต่อท้ายของจริง
 */
function mergeComments(had, incoming, uid) {
  const sig = (c) => [c.userId || "", ms(c.timestamp), c.message || ""].join("|");
  const seen = new Set(had.map(sig));
  const fresh = (incoming || []).filter((c) => c && !c._id && String(c.message || "").trim() && !seen.has(sig({ ...c, userId: uid })));
  return [...had, ...fresh.map((c) => ({ ...c, userId: String(uid), files: undefined }))];
}

module.exports = { CLOSED, thDay, lastDayOf, CHAT_SINCE, STEP_LOGS, roomKeyOf, groupRooms, coversToday, currentSession, unreadOf, countOf, isMuted, muteUntil, noticeOf, quoteOf, replyOf, pinOf, lastOf, isActive, missingProjects, briefRow, projectOf, hasTalk, rowOf, byTalk, matches, around, roomIdsOf, guestView, membersOf, mergeComments };

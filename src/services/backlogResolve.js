/**
 * เคลียร์งานค้างทีละหลายงาน (27 ธ.ค. 2569) — ตรรกะล้วน ไม่แตะฐานข้อมูล (ตรวจด้วย npm run check:backlog)
 *   close    = งานเสร็จแล้ว → ปิดทุกวันของงาน
 *   postpone = เลื่อนไปวันใหม่ → เลื่อนเฉพาะช่วงล่าสุด คงจำนวนวันเดิม
 *   cancel   = ไม่ทำแล้ว → ออกจากตาราง ไปอยู่ "ยกเลิกแล้ว" ในหน้างานเข้า นำกลับมาได้
 * ⚠️ งานที่ทำตามคำสั่งไม่ได้ "ข้าม" พร้อมบอกเหตุผล ไม่ทำให้งานอื่นในชุดล้มไปด้วย
 */
const DONE = "ดำเนินการเสร็จสิ้น";
const TZ = 7 * 3600000;
const MAX_JOBS = 100;
const ACTIONS = ["close", "postpone", "cancel"];

const dayKey = (d) => new Date(new Date(d).getTime() + TZ).toISOString().slice(0, 10);
const dayStart = (key) => new Date(`${key}T00:00:00+07:00`);
const thDay = (d) => (d ? new Date(d).toLocaleDateString("th-TH", { timeZone: "Asia/Bangkok", day: "numeric", month: "short", year: "2-digit" }) : "-");

/** ตรวจคำสั่งจากหน้าจอ → { error } หรือ { ids, action, note, day } */
function parseRequest(body = {}, now = Date.now()) {
  const ids = [...new Set((Array.isArray(body.ids) ? body.ids : []).map(String))];
  if (!ids.length) return { error: "กรุณาเลือกงานอย่างน้อย 1 งาน" };
  if (ids.length > MAX_JOBS) return { error: `ทำได้ครั้งละไม่เกิน ${MAX_JOBS} งาน` };
  if (ids.some((id) => !/^[a-f0-9]{24}$/i.test(id))) return { error: "รหัสงานไม่ถูกต้อง" };
  const { action } = body;
  if (!ACTIONS.includes(action)) return { error: "คำสั่งไม่ถูกต้อง" };
  const note = String(body.note || "").trim().slice(0, 500);
  if (action === "cancel" && !note) return { error: "กรุณาระบุเหตุผลที่ยกเลิก" };
  let day = "";
  if (action === "postpone") {
    day = String(body.date || "");
    const at = /^\d{4}-\d{2}-\d{2}$/.test(day) ? dayStart(day) : null;
    if (!at || Number.isNaN(at.getTime()) || dayKey(at) !== day) return { error: "กรุณาเลือกวันเข้างานใหม่" };
    if (day < dayKey(now)) return { error: "วันเข้างานใหม่ต้องเป็นวันนี้หรือหลังจากนี้" };
  }
  return { ids, action, note, day };
}

/** รวมเอกสารเป็น "งาน" (หลายวัน = jobGroupId เดียวกัน) */
function groupJobs(docs) {
  const out = new Map();
  for (const d of docs) {
    const key = d.jobGroupId || String(d._id);
    if (!out.has(key)) out.set(key, []);
    out.get(key).push(d);
  }
  return out;
}

/**
 * วางแผนของ 1 งาน
 * @param sessions ทุกวันของงาน   @param visited Set รหัสวันที่มีช่างลงเวลาเข้างานแล้ว
 * @returns { skip } หรือ { updates: [{ ids, set, log }] }
 */
function planJob(sessions, { action, note, day }, { name, visited = new Set(), now = Date.now() }) {
  const live = sessions.filter((s) => !s.cancelledAt && !s.unscheduled);
  const open = live.filter((s) => s.status !== DONE);
  if (!live.length) return { skip: "งานนี้ไม่ได้อยู่ในตารางแล้ว" };
  if (!open.length) return { skip: "งานนี้ปิดไปแล้ว" };
  if (live.some((s) => s.department === "sales")) return { skip: "เป็นนัดของฝ่ายขาย" };
  if (live.some((s) => ["pending", "rejected"].includes(s.approvalStatus))) return { skip: "ยังไม่ผ่านการอนุมัติลงตาราง" };
  const at = new Date(now);
  const idsOf = (list) => list.map((s) => s._id);

  if (action === "close") {
    return {
      updates: [{
        ids: idsOf(open),
        set: { status: DONE, manualStatus: true, closeRequested: false, closeApprovedAt: at, closeApprovedBy: name },
        log: { action: "close_approved", detail: `ปิดงานโดย ${name} (เคลียร์งานค้าง)${note ? `: ${note}` : ""}` },
      }],
    };
  }

  if (action === "cancel") {
    if (live.some((s) => s.contractGroupId)) return { skip: "เป็นงานตามสัญญา ให้เลื่อนวันแทน" };
    if (open.length < live.length) return { skip: "มีวันที่ทำเสร็จแล้ว ให้ปิดงานแทน" };
    if (live.some((s) => visited.has(String(s._id)))) return { skip: "ช่างเข้างานไปแล้ว ให้ปิดงานแทน" };
    // งานหลายวันเก็บไว้ในรายการ "ยกเลิกแล้ว" แค่ใบเดียว (วันแรก) — นำกลับมาแล้วเลือกวันใหม่ได้
    const first = [...live].sort((a, b) => new Date(a.start || 0) - new Date(b.start || 0))[0];
    return {
      updates: live.map((s) => ({
        ids: [s._id],
        set: {
          unscheduled: true, status: "กำลังรอยืนยัน", manualStatus: false, closeRequested: false,
          plannedMonth: dayKey(s.start || s.date || now).slice(0, 7),
          cancelledAt: at, cancelledBy: name, cancelReason: note,
          ...(s !== first ? { intakeAt: null } : s.intakeAt ? {} : { intakeAt: s.createdAt || at, intakeSource: s.intakeSource || "calendar" }),
        },
        unset: { date: 1, start: 1, end: 1 },
        // วันนัดถูกล้างออก จึงต้องเหลือวันเดิมกับสถานะเดิมไว้ในประวัติ
        log: { action: "job_cancelled", detail: `ยกเลิกงาน (เดิมนัด ${thDay(s.start)} · ${s.status || "-"}): ${note}` },
      })),
    };
  }

  // postpone
  if (live.some((s) => s.closeRequested)) return { skip: "ช่างขอปิดงานแล้ว ให้ตรวจแล้วปิดงาน" };
  const last = open.filter((s) => s.start).sort((a, b) => new Date(b.start) - new Date(a.start))[0];
  if (!last) return { skip: "งานนี้ยังไม่มีวันเข้างาน" };
  if (visited.has(String(last._id))) return { skip: "ช่างเข้างานวันนั้นไปแล้ว ให้เพิ่มวันเข้างานแทน" };
  const from = dayKey(last.start);
  if (from === day) return { skip: "อยู่วันนั้นอยู่แล้ว" };
  const delta = dayStart(day).getTime() - dayStart(from).getTime(); // ไทยไม่มีเวลาออมแสง → ครบวันพอดี เวลาเริ่ม–เลิกเดิม
  const move = (d) => new Date(new Date(d).getTime() + delta);
  const start = move(last.start);
  return {
    updates: [{
      ids: [last._id],
      set: {
        start, date: last.date ? move(last.date) : start,
        ...(last.end ? { end: move(last.end) } : {}),
        // เลยวันเดิมแล้วปฏิทินปรับเป็น "กำลังดำเนินการ" ให้เอง ทั้งที่ยังไม่มีใครเข้า → กลับเป็นยืนยันแล้ว
        ...(last.status === "กำลังดำเนินการ" ? { status: "ยืนยันแล้ว", manualStatus: false } : {}),
      },
      log: { action: "schedule_changed", detail: `วันเข้างาน: ${thDay(last.start)} → ${thDay(start)}${note ? ` · ${note}` : ""}` },
    }],
  };
}

/** คนที่ต้องรู้ของงานนี้ (หัวหน้าทีม · ผู้รับผิดชอบ · คนขอปิดงาน) ไม่รวมคนกดเอง */
function peopleOf(sessions, actorId) {
  const ids = sessions.flatMap((s) => [s.resPerson, s.responsiblePersonId, s.closeRequested ? s.closeRequestedByUserId : ""]);
  return [...new Set(ids.filter(Boolean).map(String))].filter((id) => id !== String(actorId));
}

/** ข้อความแจ้งเตือน 1 ข้อความต่อคน ไม่ว่าจะเคลียร์กี่งาน */
function pushFor(action, name, labels, { note = "", day = "" } = {}) {
  const n = labels.length;
  const list = labels.slice(0, 3).join("\n") + (n > 3 ? `\nและอีก ${n - 3} งาน` : "");
  const title = action === "close" ? `✅ ${name} ปิดงานของคุณแล้ว ${n} งาน`
    : action === "cancel" ? `${name} ยกเลิกงานของคุณ ${n} งาน`
      : `📅 ${name} เลื่อนงานของคุณ ${n} งาน ไปวันที่ ${thDay(dayStart(day))}`;
  return { title, body: list + (note ? `\n${action === "cancel" ? "เหตุผล" : "หมายเหตุ"}: ${note}` : "") };
}

module.exports = { DONE, MAX_JOBS, parseRequest, groupJobs, planJob, peopleOf, pushFor, dayKey };

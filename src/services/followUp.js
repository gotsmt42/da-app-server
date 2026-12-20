/**
 * followUp — หาเรื่องที่ค้างเกินเกณฑ์ แล้ว "ส่งต่อ" ให้หัวหน้า (ERP เฟส 6 · 21 ธ.ค. 2569)
 *
 *   ขั้น 1 เตือนคนที่ต้องทำ      → OverdueReminder / ExpenseReminder / DispatchReminder (ใช้เกณฑ์วันจากที่นี่)
 *   ขั้น 2 ส่งต่อหัวหน้า          → sendFollowUpDigest() ที่นี่ — วันละ 1 ข้อความต่อคน รวมทุกเรื่อง ไม่เด้งทีละเรื่อง
 *     • ค้างเกิน "escalate" วัน
 *     • งานที่ถึงขั้นเตือนแล้วแต่เตือนใครไม่ได้ (ไม่มีช่างรับผิดชอบ · ผู้รับผิดชอบลาอยู่) ส่งต่อทันที
 *   ข้อความนี้ถือเป็นเรื่องเร่งด่วน (urgent) → ไปทาง LINE ด้วยสำหรับคนที่ผูกไว้
 * 🔒 แต่ละคนเห็นเฉพาะเรื่องที่ตัวเองมีสิทธิ์ดู (cap ของแต่ละเรื่อง)
 */
const CalendarEvent = require("../models/Events");
const User = require("../models/User");
const Dispatch = require("../models/Dispatch");
const LeaveRequest = require("../models/LeaveRequest");
const OrgSetting = require("../models/OrgSetting");
const NotifyLog = require("../models/NotifyLog");
const { can, rankFilter, normalizeRank, SUPERVISOR_ROLES, TECHNICIAN_ROLES, DEPARTMENT } = require("../config/roles");
const { effectiveRules } = require("../config/notifyRules");
const { uniqueNameMap } = require("../utils/personMatch");
const { jobKeyOf } = require("../utils/jobCount");
const { capHolders, eligible, WAIT_CAP } = require("../utils/waitingMine");

const DAY = 86400000;
const TH = 7 * 3600000;
const dayNo = (d) => Math.floor((new Date(d).getTime() + TH) / DAY);
const todayKey = (now = Date.now()) => new Date(now + TH).toISOString().slice(0, 10);
const daysSince = (d, now = Date.now()) => Math.floor((now - new Date(d).getTime()) / DAY);

const getRules = async () => effectiveRules((await OrgSetting.current()).followUpRules);
/** กฎนี้เปิดอยู่ไหม — อ่านค่าไม่ได้ = ถือว่าเปิด (เตือนเกินดีกว่าเงียบ) */
const ruleOn = async (key) => {
  try { return (await getRules())[key].on; } catch { return true; }
};
/** ห่อตัวเตือนเดิม: ปิดกฎ = ไม่ทำงาน */
const whenOn = (key, task) => async () => { if (await ruleOn(key)) await task(); };

// ── งานค้าง ─────────────────────────────────────────────────────────────────
const JOB_FIELDS = "company site title system team time jobGroupId jobNo resPerson userId start end allDay status closeRequested approvalStatus responsiblePersonId responsiblePerson";
const CLOSED = "ดำเนินการเสร็จสิ้น";
const lastDayOf = (e) => (e.end ? dayNo(e.end) - (e.allDay ? 1 : 0) : dayNo(e.start));
/** แถวนี้นับว่าค้างได้ — ตรงกับ countsAsLate ใน da-app features/operation/utils/jobBacklog.js */
const countsAsLate = (e) => e.status !== CLOSED && !e.closeRequested && e.status !== "กำลังรอยืนยัน" && (!e.approvalStatus || e.approvalStatus === "approved");

/**
 * รวมแถวเป็นงาน แล้วคัดงานที่เลยวันสุดท้ายของแผนมาเกิน minDays วัน (ตรรกะล้วน)
 * @returns {Array<{ sessions: object[], days: number }>} ค้างนานสุดก่อน
 */
function overdueJobsOf(rows, minDays, now = Date.now()) {
  const groups = new Map();
  rows.forEach((e) => {
    const k = jobKeyOf(e);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(e);
  });
  const today = dayNo(now);
  return [...groups.values()]
    .filter((g) => g.some(countsAsLate))
    .map((sessions) => ({ sessions, days: today - Math.max(...sessions.map(lastDayOf)) }))
    .filter((j) => j.days > minDays)
    .sort((a, b) => b.days - a.days);
}

async function loadOverdueJobs(minDays) {
  const base = { department: { $in: [DEPARTMENT.SERVICE, null] }, unscheduled: { $ne: true }, cancelledAt: null, start: { $ne: null } };
  const cutoff = new Date(Date.now() - minDays * DAY);
  const open = await CalendarEvent.find({ ...base, status: { $ne: CLOSED }, closeRequested: { $ne: true }, start: { $lt: cutoff } }).select(JOB_FIELDS).lean();
  if (!open.length) return [];
  // ทุกวันของงานเดียวกัน (รวมวันที่ปิดแล้ว/วันที่ยังไม่ถึง) — ค้างนับจากวันสุดท้ายของทั้งงาน
  const gids = [...new Set(open.map((e) => e.jobGroupId).filter(Boolean))];
  const nos = [...new Set(open.map((e) => String(e.jobNo || "").trim()).filter(Boolean))];
  const siblings = gids.length || nos.length
    ? await CalendarEvent.find({ ...base, $or: [{ jobGroupId: { $in: gids } }, { jobNo: { $in: nos } }] }).select(JOB_FIELDS).lean() : [];
  const all = new Map([...open, ...siblings].map((e) => [String(e._id), e]));
  return overdueJobsOf([...all.values()], minDays);
}

// ── งานใหม่ค้างขั้นเดิม ──────────────────────────────────────────────────────
/** @returns {Promise<Array<{ e: object, days: number, what: string }>>} */
async function loadStalledIntake(minDays) {
  const cutoff = new Date(Date.now() - minDays * DAY);
  const rows = await CalendarEvent.find({
    intakeAt: { $ne: null }, cancelledAt: null, noteDoneAt: null,
    $or: [
      { unscheduled: true, intakeAt: { $lt: cutoff } },
      { noVisit: true, unscheduled: { $ne: true }, deliveredAt: { $lt: cutoff }, "invoiceFiles.0": { $exists: false }, "billing.invoicedAt": null },
    ],
  }).select("_id title site company jobNo intakeAt deliveredAt unscheduled noVisit intakeNote description responsiblePersonId userId plannedMonth").lean();
  return rows.map((e) => {
    let since = e.unscheduled ? e.intakeAt : e.deliveredAt;
    // 🐛 (20 ต.ค. 2569 ผู้ใช้: "ทำไมขึ้นค้างงาน ทั้งที่กำหนดเข้าเดือน ม.ค.") งานที่วางแผนเข้าเดือนข้างหน้ายังไม่ค้าง
    //    นับจากต้นเดือนที่วางแผน (ถ้าช้ากว่าวันรับงาน) — ตรงกับหน้า "รับงาน" ฝั่งแอป
    if (e.unscheduled && !e.noVisit && !e.intakeNote && /^\d{4}-\d{2}$/.test(String(e.plannedMonth || ""))) {
      const planStart = new Date(`${e.plannedMonth}-01T00:00:00+07:00`);
      if (planStart > new Date(since)) since = planStart;
    }
    const what = e.intakeNote ? "บันทึกงานยังไม่ได้ทำ"
      : e.unscheduled ? (e.noVisit ? "ยังไม่ส่งมอบ" : "ยังไม่ส่งลงตาราง")
        : "ส่งมอบแล้วแต่ยังไม่วางบิล";
    return { e, days: daysSince(since), what };
  }).filter((x) => x.days >= minDays).sort((a, b) => b.days - a.days);
}

// ── เอกสารรออนุมัติ ──────────────────────────────────────────────────────────
// ถึงขั้นนี้เมื่อไร → สิทธิ์ของคนที่ทำขั้นถัดไป (WAIT_CAP ชุดเดียวกับศูนย์งาน) · view = ใครเห็นในสรุปของหัวหน้า
// ⚠️ ใบขอซื้อที่สั่งของแล้วไม่นับ (รอร้านส่งของ ไม่ใช่รอคนในบริษัท)
const APPROVALS = [
  { kind: "expense", label: "ใบเบิก", list: "/expenses/approvals", view: "viewAllExpenses", model: () => require("../models/Expense"), url: (d) => `/expenses/${d._id}`, stages: { pending: "submittedAt", reviewed: "reviewedAt", approved: "approvedAt" } },
  { kind: "purchase", label: "ใบขอซื้อ", list: "/purchase", view: "viewAllExpenses", model: () => require("../models/PurchaseRequest"), url: (d) => `/purchase/${d._id}`, stages: { pending: "submittedAt", reviewed: "reviewedAt", approved: "approvedAt" } },
  { kind: "ot", label: "ใบขอ OT", list: "/ot", view: "viewAllExpenses", model: () => require("../models/OtRequest"), url: (d) => `/ot/${d._id}`, stages: { pending: "submittedAt", reviewed: "reviewedAt" } },
  { kind: "leave", label: "ใบลา", list: "/leave", view: "approveLeave", model: () => require("../models/LeaveRequest"), url: (d) => `/leave/${d._id}`, stages: { pending: "submittedAt" } },
  { kind: "stock", label: "ใบเบิกของ", list: "/stock", view: "manageStock", model: () => require("../models/StockRequest"), url: () => "/stock", stages: { pending: "createdAt" } },
];

/** @returns {Promise<Array<{ kind, label, list, view, url, docNo, status, days, who: object[] }>>} */
async function loadPendingApprovals(minDays, kinds = null) {
  const cutoff = new Date(Date.now() - minDays * DAY);
  const out = [];
  for (const A of APPROVALS) {
    if (kinds && !kinds.includes(A.kind)) continue;
    for (const [status, since] of Object.entries(A.stages)) {
      // eslint-disable-next-line no-await-in-loop -- ไม่เกิน 10 ขั้น
      const rows = await A.model().find({ status, [since]: { $lt: cutoff } }).select(`docNo requester person reviewedBy ${since}`).lean();
      if (!rows.length) continue;
      const cap = A.kind === "stock" ? "manageStock" : WAIT_CAP[A.kind][status];
      // eslint-disable-next-line no-await-in-loop
      const holders = await capHolders(cap);
      rows.forEach((d) => out.push({
        kind: A.kind, label: A.label, list: A.list, view: A.view, url: A.url(d), docNo: d.docNo || "", status, days: daysSince(d[since]),
        who: eligible(holders, { ownerId: String(d.person?.userId || d.requester?.userId || ""), reviewerId: status === "reviewed" ? String(d.reviewedBy?.userId || "") : "" }),
      }));
    }
  }
  return out.sort((a, b) => b.days - a.days);
}

const loadUnassignedDispatch = async (minDays) => (await Dispatch.find({ status: "requested", requestedAt: { $lt: new Date(Date.now() - minDays * DAY) } })
  .select("_id dispatchNo title customer priority requestedAt").lean())
  .map((d) => ({ d, days: daysSince(d.requestedAt) })).sort((a, b) => b.days - a.days);

// ── คน ──────────────────────────────────────────────────────────────────────
async function loadPeople() {
  const [users, onLeave] = await Promise.all([
    User.find({}).select("fname lname username rank role systemRole").lean(),
    LeaveRequest.distinct("person.userId", { status: "approved", part: "full", workDates: todayKey() }),
  ]);
  return { users, byId: new Map(users.map((u) => [String(u._id), u])), byName: uniqueNameMap(users), onLeave: new Set(onLeave.map(String)) };
}
const isTech = (u) => TECHNICIAN_ROLES.includes(normalizeRank(u));

/**
 * ผู้รับผิดชอบงานที่เตือนได้จริง
 * 🐛 (21 ธ.ค. 2569) เดิมเทียบ user.role === "technician" — หลังย้ายฟิลด์ role เป็นตำแหน่ง "ในระบบ" (member/admin)
 *    ไม่มีใครตรงเลย ช่างจึงไม่เคยได้รับเตือนงานค้าง/ใบเสนอราคาค้างของตัวเอง ต้องถามจาก rank (normalizeRank)
 */
function jobOwner(sessions, people, resolve) {
  const user = resolve(sessions, people.byId, people.byName);
  if (!user || !isTech(user)) return { user: null, reason: "ไม่มีช่างรับผิดชอบ" };
  if (people.onLeave.has(String(user._id))) return { user: null, reason: "ผู้รับผิดชอบลาอยู่" };
  return { user, reason: "" };
}

const jobName = (e) => [e.title || "งาน", e.site || e.company].filter(Boolean).join(" · ");

/**
 * เรื่องที่ต้องส่งต่อหัวหน้าตอนนี้ แยกเป็นกลุ่ม
 * @returns {Promise<Array<{ key, label, unit, cap, url, items: Array<{ text, days, url }> }>>}
 */
async function collectEscalations(rules) {
  const { resolveResponsibleUser } = require("./OverdueReminder");
  const people = await loadPeople();
  const groups = [];
  const add = (g) => { if (g.items.length) groups.push(g); };

  if (rules.overdueJobs.on) {
    const { remind, escalate } = rules.overdueJobs;
    const items = (await loadOverdueJobs(remind)).map((j) => ({ ...j, reason: jobOwner(j.sessions, people, resolveResponsibleUser).reason }))
      .filter((j) => j.days > escalate || j.reason)
      .map((j) => ({ text: `${jobName(j.sessions[0])}${j.reason ? ` (${j.reason})` : ""}`, days: j.days, url: `/operation/${j.sessions[0]._id}?group=overdue` }));
    add({ key: "overdueJobs", label: "งานค้าง", unit: "งาน", cap: "viewAllJobs", url: "/operation?group=overdue", items });
  }
  if (rules.intake.on) {
    const { remind, escalate } = rules.intake;
    const items = (await loadStalledIntake(remind))
      .filter(({ e, days }) => {
        const uid = String(e.responsiblePersonId || e.userId || "");
        return days >= escalate || !people.byId.has(uid) || people.onLeave.has(uid);
      })
      .map(({ e, days, what }) => ({ text: `${e.intakeNote ? String(e.description || "บันทึกงาน").slice(0, 60) : jobName(e)} (${what})`, days, url: "/jobs/intake" }));
    add({ key: "intake", label: "งานใหม่ค้างขั้นเดิม", unit: "งาน", cap: "viewAllJobs", url: "/jobs/intake", items });
  }
  if (rules.dispatch.on) {
    const items = (await loadUnassignedDispatch(rules.dispatch.escalate))
      .map(({ d, days }) => ({ text: `${d.title || d.dispatchNo || "คำขอลงงาน"}${d.priority === "urgent" ? " (ด่วน)" : ""}`, days, url: `/dispatch/${d._id}` }));
    add({ key: "dispatch", label: "คำขอลงงานยังไม่มีคนรับ", unit: "ใบ", cap: "assignDispatch", url: "/dispatch", items });
  }
  if (rules.approvals.on) {
    const rows = await loadPendingApprovals(rules.approvals.escalate);
    APPROVALS.forEach((A) => add({
      key: `approvals:${A.kind}`, label: `${A.label}รออนุมัติ`, unit: "ใบ", cap: A.view, url: A.list,
      items: rows.filter((r) => r.kind === A.kind).map((r) => ({ text: `${r.docNo || A.label}${r.who.length ? ` (รอ ${r.who.slice(0, 2).map((w) => w.name.split(" ")[0]).join(", ")})` : ""}`, days: r.days, url: r.url })),
    }));
  }
  return groups;
}

/** ข้อความสรุปของหัวหน้าหนึ่งคน — แอป: บรรทัดละเรื่อง · LINE: มีชื่อรายการที่ค้างนานสุดด้วย */
function digestOf(groups) {
  const total = groups.reduce((s, g) => s + g.items.length, 0);
  const maxOf = (g) => Math.max(...g.items.map((i) => i.days));
  const head = (g) => `${g.label} ${g.items.length} ${g.unit}`;
  return {
    title: `📌 เรื่องค้างที่ต้องตาม ${total} เรื่อง`,
    body: groups.map((g) => `• ${head(g)} นานสุด ${maxOf(g)} วัน`).join("\n"),
    lineText: [`📌 เรื่องค้างที่ต้องตาม ${total} เรื่อง`, ...groups.map((g) => [
      `\n${head(g)}`,
      ...g.items.slice(0, 3).map((i) => `• ${i.text} · ${i.days} วัน`),
      ...(g.items.length > 3 ? [`และอีก ${g.items.length - 3} ${g.unit}`] : []),
    ].join("\n"))].join("\n"),
    // เรื่องเดียว = เปิดรายการนั้นเลย · กลุ่มเดียว = หน้าของกลุ่มนั้น · หลายกลุ่ม = หน้าสิ่งที่ต้องทำ
    url: total === 1 ? groups[0].items[0].url : groups.length === 1 ? groups[0].url : "/tasks",
  };
}

/** สรุปเรื่องค้างให้หัวหน้า — วันละครั้งต่อคน เว้นวันหยุดประจำสัปดาห์ */
async function sendFollowUpDigest() {
  try {
    const org = await OrgSetting.current();
    const restDays = Array.isArray(org.otRestDays) ? org.otRestDays : OrgSetting.DEFAULTS.otRestDays;
    if (restDays.includes(new Date(Date.now() + TH).getUTCDay())) return;
    const groups = await collectEscalations(effectiveRules(org.followUpRules));
    if (!groups.length) return;
    const { sendPushToUsers } = require("./PushNotify");
    const bosses = await User.find(rankFilter(SUPERVISOR_ROLES)).select("_id rank role systemRole").lean();
    for (const u of bosses) {
      const mine = groups.filter((g) => can(u, g.cap));
      if (!mine.length) continue;
      // eslint-disable-next-line no-await-in-loop -- ทีละคน เนื้อหาต่างกันตามสิทธิ์
      if (!(await NotifyLog.claimOncePerDay("follow-up-digest", "all", String(u._id)))) continue;
      // eslint-disable-next-line no-await-in-loop
      await sendPushToUsers(String(u._id), { ...digestOf(mine), tag: "follow-up-digest", kind: "reminder", renotify: true, urgent: true });
    }
  } catch (err) {
    console.error("❌ สรุปเรื่องค้างให้หัวหน้าไม่สำเร็จ:", err);
  }
}

/** จำนวนที่เข้าเกณฑ์ตอนนี้ (หน้าตั้งค่าแสดงให้เห็นผลของตัวเลขที่ตั้ง) */
async function ruleCounts(rules) {
  const [jobs, intake, dispatch, approvals] = await Promise.all([
    loadOverdueJobs(rules.overdueJobs.remind), loadStalledIntake(rules.intake.remind),
    loadUnassignedDispatch(rules.dispatch.remind), loadPendingApprovals(rules.approvals.remind),
  ]);
  const count = (rows, over) => ({ remind: rows.length, escalate: rows.filter(over).length });
  return {
    overdueJobs: count(jobs, (j) => j.days > rules.overdueJobs.escalate),
    intake: count(intake, (x) => x.days >= rules.intake.escalate),
    dispatch: count(dispatch, (x) => x.days >= rules.dispatch.escalate),
    approvals: count(approvals, (x) => x.days >= rules.approvals.escalate),
  };
}

module.exports = {
  getRules, ruleOn, whenOn, overdueJobsOf, loadOverdueJobs, loadStalledIntake, loadPendingApprovals, loadUnassignedDispatch,
  loadPeople, jobOwner, isTech, collectEscalations, digestOf, sendFollowUpDigest, ruleCounts,
};

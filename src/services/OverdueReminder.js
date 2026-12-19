const moment = require("moment");
const { uniqueNameMap } = require("../utils/personMatch");
const CalendarEvent = require("../models/Events");
const User = require("../models/User");
const { sendPushToUsers, sendPushToRoles } = require("./PushNotify");
const { SUPERVISOR_ROLES, DEPARTMENT, effectiveCapabilities, normalizeRank } = require("../config/roles");
const NotifyLog = require("../models/NotifyLog");
const { billingStatus } = require("../utils/billing");
const { DEFAULT_INTERVAL_MONTHS, totalRoundsOf, roundLabelOf } = require("../utils/contractVisits");
const { formatThai } = require("../utils/thaiDate");

// ✅ เกณฑ์เดียวกับฝั่ง frontend (Operation/index.js) — เลยกำหนดวันสิ้นสุดงานตามแผนจริงมาแล้ว
// อย่างน้อย 1 สัปดาห์ ถือว่า "ค้างงาน" ต้องแจ้งเตือน
const WARNING_DAYS_AFTER_END = 7;
const SEVERE_DAYS_AFTER_END = 14;

// ✅ ลายเซ็นเดียวกับที่ใช้จัดกลุ่มงานหลายวันไม่ติดกันฝั่ง frontend (jobGroupId ก่อน ไม่มีก็ fallback
// ไปจับคู่ company/site/title/system/team/time)
// 🐛 (17 ธ.ค. 2569) เลข Job ก่อนชื่อ/ไซต์ — งานสัญญาคนละครั้งที่ชื่อเหมือนกันเคยถูกนับเป็นงานเดียว (ตรงกับ frontend getOverdueGroupKey)
const getGroupKey = (ev) => {
  if (ev.jobGroupId) return `gid:${ev.jobGroupId}`;
  if (String(ev.jobNo || "").trim()) return `no:${String(ev.jobNo).trim()}`;
  return ["company", "site", "title", "system", "team", "time"]
    .map((k) => (ev[k] || "").toString().trim().toLowerCase())
    .join("|");
};

// ✅ หาผู้รับผิดชอบงานจริงด้วยลำดับความสำคัญ — ผู้ใช้ต้องการให้การแจ้งเตือน "งานคงค้าง"/"ใบเสนอราคาค้าง"
// เป็นสิ่งที่ "ผู้รับผิดชอบ" (responsiblePerson) ต้องติดตามเอง ไม่ใช่ "ทีมที่เข้างาน" (team) เหมือนเดิม
// อีกต่อไป — เช็ค responsiblePersonId/responsiblePerson ก่อน แล้วค่อย fallback ไปที่ resPerson → team →
// คนที่สร้าง event เอง (userId) — ข้อมูลจริงในระบบพบว่าหลายงานตั้งชื่อคนที่ลาออก/ไม่มีบัญชีจริงแล้ว
// (ไม่ match กับ user คนไหนเลย) จึงต้อง cascade ผ่านหลายชั้นแบบนี้ กันไม่มีทางแจ้งเตือนใครได้เลย
// ใช้ร่วมกันทั้ง checkAndNotifyOverdueJobs/checkAndNotifyStaleQuotations ด้านล่าง
function resolveResponsibleUser(sessions, userById, userByFname) {
  for (const e of sessions) {
    if (e.responsiblePersonId && userById.has(e.responsiblePersonId.toString())) return userById.get(e.responsiblePersonId.toString());
  }
  for (const e of sessions) {
    if (e.responsiblePerson && userByFname.has(e.responsiblePerson)) return userByFname.get(e.responsiblePerson);
  }
  for (const e of sessions) {
    if (e.resPerson && userById.has(e.resPerson.toString())) return userById.get(e.resPerson.toString());
  }
  for (const e of sessions) {
    if (e.team && userByFname.has(e.team)) return userByFname.get(e.team);
  }
  for (const e of sessions) {
    if (e.userId && userById.has(e.userId.toString())) return userById.get(e.userId.toString());
  }
  return null;
}

// ✅ เช็คงานค้างเกิน 1 สัปดาห์แล้วส่ง push แจ้งเตือนช่างที่รับผิดชอบ — เรียกซ้ำเป็นระยะๆ ได้เรื่อยๆ
// (ตั้งเวลาเรียกจาก index.js) ไม่หยุดเตือนจนกว่าช่างจะปิดงาน/ขอปิดงานจริง ตรงตามที่ต้องการให้
// แจ้งเตือน "เป็นระยะๆ" ผ่านหน้าจอจริงของช่าง ไม่ใช่แค่ badge เงียบๆ ในแอป
async function checkAndNotifyOverdueJobs() {
  try {
    const events = await CalendarEvent.find({
      status: { $ne: "ดำเนินการเสร็จสิ้น" },
      closeRequested: { $ne: true },
      // ⚠️ นับเฉพาะงานฝ่ายบริการ
      // 🐛 ที่แก้: นัดของเซลมีสถานะ "กำลังรอยืนยัน" เหมือนงานช่าง และไม่มีวันถูกกด "ปิดงาน"
      // (ไม่มีขั้นตอนนั้นในสายขาย) จึงถูกนับเป็น "งานค้าง" ตลอดกาลแล้วยิงเตือนหัวหน้าทุกวัน
      // ⚠️ ต้องรวม null/ไม่มีฟิลด์ด้วย — แผนงานเดิมทั้งระบบสร้างก่อนมีฟิลด์นี้
      department: { $in: [DEPARTMENT.SERVICE, null] },
    })
      .select("company site title system team time jobGroupId jobNo resPerson userId end start allDay responsiblePersonId responsiblePerson")
      .lean();

    if (events.length === 0) return;

    // ✅ งานที่เข้าหลายวันไม่ติดกัน (ผูกด้วย jobGroupId/ลายเซ็นเดียวกัน) ต้องนับเป็น "1 งาน" และคิด
    // ค้างจากวันสุดท้ายของทั้งชุด ไม่ใช่นับ/คิดแยกทีละแถว (เทียบ pattern เดียวกับหน้า Operation)
    const bySignature = new Map();
    events.forEach((e) => {
      const key = getGroupKey(e);
      if (!bySignature.has(key)) bySignature.set(key, []);
      bySignature.get(key).push(e);
    });

    const overdueJobs = []; // { sessions, daysPastDue }
    bySignature.forEach((sessions) => {
      let lastPlanEnd = null;
      sessions.forEach((e) => {
        const end = e.end
          ? moment(e.end).subtract(e.allDay ? 1 : 0, "days")
          : moment(e.start);
        if (!lastPlanEnd || end.isAfter(lastPlanEnd)) lastPlanEnd = end;
      });
      const daysPastDue = moment().startOf("day").diff(lastPlanEnd.startOf("day"), "days");
      // ✅ ใช้ > แทน >= — วันที่ครบพอดี 7 วันยังไม่ถือว่า "เกิน" 1 สัปดาห์ (เทียบเกณฑ์เดียวกับ
      // isFlaggedDays ใน utils/overdueJobs.js ฝั่ง frontend)
      if (daysPastDue > WARNING_DAYS_AFTER_END) overdueJobs.push({ sessions, daysPastDue });
    });

    if (overdueJobs.length === 0) return;

    const allUsers = await User.find({}).select("fname lname username rank role").lean();
    const userById = new Map(allUsers.map((u) => [u._id.toString(), u]));
    const userByFname = uniqueNameMap(allUsers); // 🔁 (19 ธ.ค. 2569) ชื่อซ้ำ = ไม่เดา (utils/personMatch.js)

    // ✅ แจ้งเฉพาะช่าง — ถ้าหาผู้รับผิดชอบจริงไม่เจอ หรือดันไปตรงกับแอดมิน/manager (เช่น เป็นคนสร้าง
    // event เองแต่ไม่ได้เป็นคนรับผิดชอบ) ให้ข้าม ไม่ใช่เป้าหมายของการแจ้งเตือนนี้
    const overdueByTech = new Map();
    overdueJobs.forEach(({ sessions, daysPastDue }) => {
      const user = resolveResponsibleUser(sessions, userById, userByFname);
      if (!user || user.role !== "technician") return;
      const techId = user._id.toString();
      if (!overdueByTech.has(techId)) overdueByTech.set(techId, []);
      // ✅ เก็บ id ตัวแทนของงานนี้ไว้ด้วย (เอา session แรกพอ) ไม่ใช่แค่จำนวนวันที่ค้างเฉยๆ — ใช้พาไปที่
      // งานนั้นตรงๆ ได้เลยถ้าช่างคนนี้มีงานค้างแค่งานเดียว ไม่ต้องเปิด /operation แล้วไล่หาเอง
      overdueByTech.get(techId).push({ daysPastDue, id: sessions[0]._id.toString() });
    });

    for (const [techId, jobs] of overdueByTech.entries()) {
      const daysList = jobs.map((j) => j.daysPastDue);
      const severeCount = daysList.filter((d) => d > SEVERE_DAYS_AFTER_END).length;
      const body = severeCount > 0
        ? `เลยกำหนดส่งมอบ ${daysList.length} งาน (เกิน 2 สัปดาห์ ${severeCount} งาน)\nแตะเพื่อตรวจสอบและขอปิดงาน`
        : `เลยกำหนดส่งมอบ ${daysList.length} งาน\nแตะเพื่อตรวจสอบและขอปิดงาน`;

      // ✅ ค้างแค่งานเดียว — เจาะจงพาไปที่งานนั้นเลย (/operation/:id?group=overdue ตรงกับ pattern เดียว
      // กับที่การ์ด "งานค้างของช่าง" ใน Dashboard ใช้อยู่แล้ว — group=overdue สั่งให้แถบสถานะบนหน้า
      // Operation ไฮไลต์ถูกกลุ่มด้วย) มากกว่า 1 งานถึงค่อยพาไปหน้ารวมเหมือนเดิม
      const url = jobs.length === 1 ? `/operation/${jobs[0].id}?group=overdue` : "/operation?group=overdue"; // (15 ต.ค. 2569) ลิงก์ตรงกับข้อความ "งานค้าง"

      // ⚠️ กันแจ้งซ้ำในวันเดียวกัน — ตัวเช็คนี้ถูกยิงใหม่ทุกครั้งที่เซิร์ฟเวอร์รีสตาร์ท/deploy
      // (ดูเหตุผลเต็มที่ models/NotifyLog.js) ถ้าไม่กันไว้ วัน deploy หลายรอบผู้ใช้จะโดนเรื่องเดิมซ้ำทั้งวัน
      if (!(await NotifyLog.claimOncePerDay("overdue-jobs", "self", techId))) continue;
      await sendPushToUsers(techId, {
        title: `⚠️ งานค้าง ${daysList.length} งาน`,
        body,
        url,
        tag: "overdue-reminder",
        renotify: true,
      });
    }
  } catch (err) {
    console.error("❌ Overdue reminder check error:", err);
  }
}

// ✅ ระบบติดตามใบเสนอราคา — เตือนแอดมิน/manager แบบภาพรวม และเตือน "ผู้รับผิดชอบ" ของแต่ละงานเป็นราย
// คนด้วย (ผู้รับผิดชอบเป็นคนติดตามใบเสนอราคาของงานตัวเอง ไม่ใช่ "ทีมที่เข้างาน")
//
// ⚠️ ตรรกะต้องตรงกับ src/utils/quotationTracking.js ฝั่งหน้าจอเป๊ะๆ (คนละโปรเจกต์ import ข้ามกันไม่ได้
// จึงต้องคัดลอกมา — แก้ที่ไหนต้องแก้อีกที่เสมอ) ไม่งั้นหน้าจอบอกว่า "ต้องติดตาม" แต่ไม่มีแจ้งเตือน
// หรือกลับกัน ผู้ใช้จะไม่รู้ว่าอันไหนถูก
//
// 🐛 BUG ที่แก้ 2 อย่าง:
// 1) เกณฑ์เดิม 3 วัน ไม่ตรงกับที่อื่นในระบบ (หน้า Dashboard ใช้ 7) — รวมเป็น 7 วันทั้งระบบตามที่ผู้ใช้ขอ
// 2) เดิมนับจาก quotationSentAt อย่างเดียว ไม่สนใจ quotationFollowUps เลย — ช่างโทรตามลูกค้าแล้ว
//    บันทึกผลไว้เรียบร้อย ระบบก็ยังเด้งเตือนทุกวันเพราะยังนับจากวันที่ส่งครั้งแรกอยู่ดี บันทึกติดตามจึง
//    ไม่มีผลอะไรเลย — ต้องนับจาก "การติดต่อลูกค้าครั้งล่าสุด" แทน บันทึก 1 ครั้ง = ได้เวลาอีก 7 วัน
const QUOTATION_WARNING_DAYS = 7;

// ✅ วันที่ติดต่อลูกค้าครั้งล่าสุด — วันที่ส่ง หรือวันที่ติดตามครั้งล่าสุด แล้วแต่อันไหนใหม่กว่า
function getLastContactAt(event) {
  let latest = moment(event.quotationSentAt);
  (event.quotationFollowUps || []).forEach((f) => {
    if (!f?.contactedAt) return;
    const t = moment(f.contactedAt);
    if (t.isValid() && t.isAfter(latest)) latest = t;
  });
  return latest;
}

async function checkAndNotifyStaleQuotations() {
  try {
    // ✅ เก็บตกงานที่แนบใบเสนอราคา + ส่งงานแล้วแต่ยังไม่เริ่มนับ (เช่น ปิดงานผ่านช่องทางอื่น) ก่อนเช็คเกินกำหนด
    await require("./quotationAutoStart").syncQuotationStartSafe();
    // ⚠️ ต้อง select quotationFollowUps มาด้วย ไม่งั้นคำนวณ "ติดต่อครั้งล่าสุด" ไม่ได้ (เดิมไม่ได้ดึงมา)
    const events = await CalendarEvent.find({ quotationStatus: "sent" })
      .select("company site title system team time jobGroupId jobNo quotationSentAt quotationFollowUps quotationNextFollowUpAt resPerson userId responsiblePersonId responsiblePerson")
      .lean();

    if (events.length === 0) return;

    // ✅ งานที่เข้าหลายวัน (jobGroupId เดียวกัน) มีค่า quotationSentAt ตรงกันทุกแถวอยู่แล้ว (อัปเดตทั้ง
    // กลุ่มพร้อมกันตอนกดจากหน้า /quotations) — จัดกลุ่มก่อนนับ กันแจ้งเตือนซ้ำหลายครั้งต่องานเดียว
    const bySignature = new Map();
    events.forEach((e) => {
      const key = getGroupKey(e);
      if (!bySignature.has(key)) bySignature.set(key, []);
      bySignature.get(key).push(e);
    });

    const staleJobs = []; // { sessions, jobId }
    bySignature.forEach((sessions) => {
      const head = sessions[0];
      if (!head.quotationSentAt) return;
      // ⚠️ การบันทึกติดตามอาจอยู่ที่ session ไหนก็ได้ในกลุ่ม (ฝั่งจอยิงไปที่ document ตัวแทน) — ต้องหา
      // "ครั้งล่าสุดของทั้งกลุ่ม" ไม่ใช่ดูแค่ head ไม่งั้นบันทึกไปแล้วแต่ระบบยังเตือนอยู่เหมือนเดิม
      const lastContact = sessions
        .map(getLastContactAt)
        .reduce((a, b) => (b.isAfter(a) ? b : a));
      // ✅ นัดติดตามครั้งถัดไป (ถ้าตั้งไว้และอยู่หลังการติดต่อล่าสุด) แทนเกณฑ์ 7 วัน — ตรงกับหน้าจอ
      const next = head.quotationNextFollowUpAt ? moment(head.quotationNextFollowUpAt) : null;
      const dueAt = next && next.isValid() && next.isAfter(lastContact)
        ? next.clone().startOf("day")
        : lastContact.clone().startOf("day").add(QUOTATION_WARNING_DAYS, "days");
      if (moment().startOf("day").isAfter(dueAt)) staleJobs.push({ sessions, jobId: head._id.toString() });
    });

    if (staleJobs.length === 0) return;

    // ✅ ค้างแค่ใบเดียว — เจาะจงพาไปเปิด Dialog รายละเอียดใบนั้นเลย (?jobId= ตรงกับ deep-link ที่
    // QuotationTracking.js รองรับอยู่แล้ว จากกล่องแจ้งเตือนใน Dashboard) มากกว่า 1 ใบถึงค่อยพาไปหน้า
    // รวม (ซึ่ง default อยู่ที่แท็บ "รอลูกค้าตอบ" เรียงใบที่ต้องติดตามด่วนขึ้นก่อนอยู่แล้วเช่นกัน)
    const url = staleJobs.length === 1 ? `/quotations?jobId=${staleJobs[0].jobId}` : "/quotations";

    // ⚠️ กันแจ้งซ้ำในวันเดียวกัน (ดู models/NotifyLog.js) — ผู้รับเป็นกลุ่ม role จึงใช้ชื่อกลุ่มเป็นคีย์
    // (15 ต.ค. 2569 ผู้ใช้เลือก) ใบเสนอราคาค้าง = เตือนทุกวันจันทร์
    if (await NotifyLog.claimOncePerWeek("stale-quotations", "broadcast", "admin+manager")) {
    await sendPushToRoles(SUPERVISOR_ROLES, {
      title: `📄 ใบเสนอราคารอติดตาม ${staleJobs.length} ใบ`,
      body: `ไม่ได้ติดต่อลูกค้าเกิน ${QUOTATION_WARNING_DAYS} วัน\nแตะเพื่อติดตามและบันทึกผล`,
      url,
      tag: "quotation-reminder",
      renotify: true,
    });
    }

    // ✅ แจ้งผู้รับผิดชอบของแต่ละงานเป็นรายคนด้วย (เทียบ pattern เดียวกับ checkAndNotifyOverdueJobs)
    const allUsers = await User.find({}).select("fname lname username rank role").lean();
    const userById = new Map(allUsers.map((u) => [u._id.toString(), u]));
    const userByFname = uniqueNameMap(allUsers); // 🔁 (19 ธ.ค. 2569) ชื่อซ้ำ = ไม่เดา (utils/personMatch.js)

    const staleByTech = new Map();
    staleJobs.forEach(({ sessions, jobId }) => {
      const user = resolveResponsibleUser(sessions, userById, userByFname);
      if (!user || user.role !== "technician") return;
      const techId = user._id.toString();
      if (!staleByTech.has(techId)) staleByTech.set(techId, []);
      staleByTech.get(techId).push(jobId);
    });

    for (const [techId, jobIds] of staleByTech.entries()) {
      const techUrl = jobIds.length === 1 ? `/quotations?jobId=${jobIds[0]}` : "/quotations";
      if (!(await NotifyLog.claimOncePerWeek("stale-quotations", "self", techId))) continue;
      await sendPushToUsers(techId, {
        title: `📄 ใบเสนอราคารอติดตาม ${jobIds.length} ใบ`,
        body: `งานที่คุณรับผิดชอบ · ไม่ได้ติดต่อลูกค้าเกิน ${QUOTATION_WARNING_DAYS} วัน\nแตะเพื่อติดตามและบันทึกผล`,
        url: techUrl,
        tag: "quotation-reminder",
        renotify: true,
      });
    }
  } catch (err) {
    console.error("❌ Quotation reminder check error:", err);
  }
}

// ✅ เตือนแอดมิน/manager แบบภาพรวม (เหมือนเดิม) และเตือน "ผู้รับผิดชอบ" ของแต่ละสัญญาเป็นรายคนด้วย
// (เพิ่มใหม่ — เทียบ pattern เดียวกับ checkAndNotifyOverdueJobs/checkAndNotifyStaleQuotations)
// ว่ามีสัญญาที่รอบล่าสุดผ่านมาเกินระยะห่างระหว่างรอบที่กำหนดไว้แล้ว แต่ยังไม่ได้ลงแผนงานครั้งถัดไปเลย —
// เดิมเห็นได้แค่จุดแดงในตาราง "ภาพรวมงาน" ตอนเปิดหน้าค้างไว้เท่านั้น ⚠️ ตรรกะต้องตรงกับ
// utils/contractOverdue.js (nextVisitOverdueInfo) ฝั่ง frontend เป๊ะๆ ไม่งั้นตัวเลขในแจ้งเตือนกับจุดแดง
// ในตารางจะไม่ตรงกัน — query ด้วย contractGroupId เฉยๆ (ไม่กรอง unscheduled) เพราะ countUsedRounds
// ฝั่งจอนับรวมแผนงานล่วงหน้าด้วย
async function checkAndNotifyOverdueContracts() {
  /**
   * ✅ (8 ต.ค. 2569 ผู้ใช้เลือก) แจ้งเตือนรอบเข้างาน 3 ระดับ — เกณฑ์ "ระดับเดือน" ตรงกับ nextVisitOverdueInfo ฝั่งแอป
   *   🗓️ ใกล้ถึงรอบ  (รอบตกเดือนหน้า)     → เดือนละครั้ง · ให้นัดลูกค้าล่วงหน้า
   *   🔔 ถึงรอบแล้ว   (รอบตกเดือนนี้)      → เดือนละครั้ง
   *   ⛔ เลยกำหนด     (รอบเลยเดือนมาแล้ว)   → วันละครั้ง จนกว่าจะลงแผนงาน
   * ผู้รับ: ผู้รับผิดชอบสัญญา (เฉพาะสัญญาของตัวเอง) + ตำแหน่งที่มีสิทธิ์ "จัดคิวคำขอลงงาน" (สรุปทุกสัญญา)
   * ⚠️ ไม่เตือนสัญญาที่ครบจำนวนครั้งแล้ว / ยังไม่เคยลงตารางจริงสักครั้ง / ลงแผนงานล่วงหน้าครั้งถัดไปไว้แล้ว
   */
  try {
    const events = await CalendarEvent.find({ contractGroupId: { $exists: true, $nin: [null, ""] } })
      .select("contractGroupId site company contractNo visitCount intervalMonths contractYears contractStart contractEnd time start end allDay unscheduled resPerson team userId responsiblePersonId responsiblePerson")
      .lean();
    if (events.length === 0) return;

    const byContract = new Map();
    events.forEach((e) => {
      if (!byContract.has(e.contractGroupId)) byContract.set(e.contractGroupId, []);
      byContract.get(e.contractGroupId).push(e);
    });

    const thisMonth = moment().utcOffset(7 * 60).startOf("month");
    const found = { soon: [], now: [], overdue: [] }; // { visits, site, round, dueMonth, monthsOverdue }
    byContract.forEach((visits) => {
      const sorted = visits.slice().sort((a, b) => (Number(a.time) || 0) - (Number(b.time) || 0));
      const head = sorted[0];
      const visitCount = totalRoundsOf(head);
      if (!visitCount) return;
      const usedRounds = new Set(
        sorted.map((v) => v.time).filter((t) => t !== undefined && t !== null && t !== "").map(String)
      );
      if (usedRounds.size >= visitCount) return;
      // สัญญาที่หมดอายุไปแล้วไม่เตือนรอบ (มีแจ้งเตือนต่อสัญญาแยกอยู่แล้ว)
      if (head.contractEnd && moment(head.contractEnd).isBefore(thisMonth)) return;
      const realVisits = sorted.filter((v) => !v.unscheduled);
      if (realVisits.length === 0) return;
      const lastVisitDate = realVisits.reduce((latest, v) => {
        const d = v.end ? moment(v.end).subtract(v.allDay ? 1 : 0, "days") : moment(v.start);
        return !latest || d.isAfter(latest) ? d : latest;
      }, null);
      const dueDate = lastVisitDate.clone().add(Number(head.intervalMonths) || DEFAULT_INTERVAL_MONTHS, "months");
      const monthsUntilDue = dueDate.clone().utcOffset(7 * 60).startOf("month").diff(thisMonth, "months");
      if (monthsUntilDue > 1) return;
      let nextRound = 1;
      while (usedRounds.has(String(nextRound))) nextRound += 1;
      const item = {
        visits: sorted,
        site: head.site || head.company || head.contractNo || "สัญญา",
        round: roundLabelOf(nextRound, head),
        dueMonth: dueDate.clone().utcOffset(7 * 60),
        monthsOverdue: Math.max(0, -monthsUntilDue),
      };
      if (monthsUntilDue === 1) found.soon.push(item);
      else if (monthsUntilDue === 0) found.now.push(item);
      else found.overdue.push(item);
    });

    const monthTH = (m) => `${["ม.ค.", "ก.พ.", "มี.ค.", "เม.ย.", "พ.ค.", "มิ.ย.", "ก.ค.", "ส.ค.", "ก.ย.", "ต.ค.", "พ.ย.", "ธ.ค."][m.month()]} ${String(m.year() + 543).slice(-2)}`;
    // ✅ (15 ต.ค. 2569 "ทำให้ชัดเจน ดูง่าย") รายการละบรรทัด แทนคั่นจุลภาคยาวบรรทัดเดียว
    const listOf = (items) => {
      const names = items.slice(0, 3).map((x) => `• ${x.site} (${x.round})`);
      return names.join("\n") + (items.length > 3 ? `\nและอีก ${items.length - 3} สัญญา` : "");
    };
    const LEVELS = [
      {
        key: "soon", items: found.soon, once: "month", url: "/contracts",
        title: (n) => `🗓️ เดือนหน้าถึงรอบเข้างาน ${n} สัญญา`,
        body: (items) => `${listOf(items)}\nแตะเพื่อนัดลูกค้าล่วงหน้า`,
      },
      {
        key: "now", items: found.now, once: "month", url: "/contracts?view=overdue",
        title: (n) => `🔔 เดือนนี้ถึงรอบเข้างาน ${n} สัญญา`,
        body: (items) => `${listOf(items)}\nยังไม่ได้ลงแผนงาน — แตะเพื่อลงแผน`,
      },
      {
        key: "overdue", items: found.overdue, once: "day", url: "/contracts?view=overdue",
        title: (n) => `⛔ เลยกำหนดรอบเข้างาน ${n} สัญญา`,
        body: (items) => `นานสุด ${Math.max(...items.map((x) => x.monthsOverdue))} เดือน\n${listOf(items)}\nกรุณาลงแผนงานครั้งถัดไป`,
      },
    ];

    const claim = (once, kind, subject, recipient) => (once === "month"
      ? NotifyLog.claimOncePerMonth(kind, subject, recipient)
      : NotifyLog.claimOncePerDay(kind, subject, recipient));

    // ── ผู้จัดคิว (ตำแหน่งที่มีสิทธิ์ assignDispatch) + แอดมิน/กรรมการผู้จัดการ/ผู้จัดการ — สรุปทุกสัญญา ──
    // ✅ (15 ต.ค. 2569 ผู้ใช้: "รวมถึงกรรมการผู้จัดการด้วย ให้รับแจ้งเตือนเผื่อลืม") — รวม SUPERVISOR_ROLES เสมอ
    //    ไม่ขึ้นกับว่าตารางสิทธิ์ให้ตำแหน่งนั้นจัดคิวงานหรือไม่
    const dispatchRanks = [...new Set([...(effectiveCapabilities().assignDispatch || []), ...SUPERVISOR_ROLES])];
    for (const lv of LEVELS) {
      if (!lv.items.length) continue;
      if (!(await claim(lv.once, `contract-round-${lv.key}`, "broadcast", "dispatchers"))) continue;
      await sendPushToRoles(dispatchRanks, {
        title: lv.title(lv.items.length), body: lv.body(lv.items), url: lv.url,
        tag: `contract-round-${lv.key}`, renotify: true,
      });
    }

    // ── ผู้รับผิดชอบสัญญา — เฉพาะสัญญาของตัวเอง (ทุกตำแหน่ง) ──
    const allUsers = await User.find({}).select("fname lname username rank role").lean();
    const userById = new Map(allUsers.map((u) => [u._id.toString(), u]));
    const userByFname = uniqueNameMap(allUsers); // 🔁 (19 ธ.ค. 2569) ชื่อซ้ำ = ไม่เดา (utils/personMatch.js)
    for (const lv of LEVELS) {
      const mine = new Map();
      lv.items.forEach((it) => {
        const user = resolveResponsibleUser(it.visits, userById, userByFname);
        if (!user) return;
        // ผู้จัดคิวได้สรุปทุกสัญญาไปแล้ว — ไม่ส่งซ้ำอีกฉบับ
        if (dispatchRanks.includes(normalizeRank(user))) return;
        const id = user._id.toString();
        if (!mine.has(id)) mine.set(id, []);
        mine.get(id).push(it);
      });
      for (const [uid, items] of mine.entries()) {
        if (!(await claim(lv.once, `contract-round-${lv.key}`, "self", uid))) continue;
        await sendPushToUsers(uid, {
          title: lv.title(items.length).replace("สัญญา", "สัญญาที่คุณรับผิดชอบ"),
          body: lv.body(items), url: lv.url,
          tag: `contract-round-${lv.key}`, renotify: true,
        });
      }
    }
    if (found.soon.length || found.now.length || found.overdue.length) {
      console.log(`📋 รอบเข้างาน: ใกล้ถึง ${found.soon.length} · เดือนนี้ ${found.now.length} · เลยกำหนด ${found.overdue.length} (${monthTH(thisMonth)})`);
    }
  } catch (err) {
    console.error("❌ Contract round reminder check error:", err);
  }
}

// ✅ เช็คสัญญาที่ "ใกล้หมดอายุ / หมดอายุแล้ว" แล้วแจ้งเตือนล่วงหน้า
// ⚠️ ต่างจาก checkAndNotifyOverdueContracts ด้านบนคนละเรื่องกันโดยสิ้นเชิง: ตัวนั้นดู "รอบเข้างานถัดไป"
// (ยังอยู่ในสัญญา แค่ยังไม่ลงแผน) ส่วนตัวนี้ดู "วันสิ้นสุดสัญญา" ซึ่งถ้าปล่อยผ่านคือรายได้ต่อเนื่อง
// หายไปทั้งก้อน
//
// 🔁 (15 ต.ค. 2569 ผู้ใช้: "push แจ้งเตือนสัญญาที่ใกล้หมดอายุ ก่อน 3 เดือน และทำให้ชัดเจน ดูง่าย")
//   • เริ่มเตือนตั้งแต่เหลือ 90 วัน (เดิม 60) — เวลาพอให้เสนอราคาต่อสัญญา/รออนุมัติจากลูกค้า
//   • สรุป "สัปดาห์ละครั้ง" ทุกเช้าวันจันทร์ (ผู้ใช้เลือก) แทนเด้งเรื่องเดิมทุกวัน — ดู NotifyLog.claimOncePerWeek
//   • ข้อความบอกชื่อสัญญา วันหมดอายุ และเหลืออีกกี่วัน ทีละบรรทัด — แตะแล้วเปิดหน้าภาพรวมงานกรองเฉพาะสัญญาใกล้หมดอายุ
//   • สัญญาที่เพิ่งหมดอายุไม่เกิน 30 วันแจ้งแยกอีกก้อน (เก่ากว่านั้นอยู่ในหน้า "ปิดแล้ว · ประวัติ" ไม่เด้งซ้ำทุกสัปดาห์)
//
// ⚠️ เกณฑ์ต้องตรงกับ contractStatusInfo ใน da-app/src/shared/utils/contractOverdue.js เป๊ะๆ
// (CONTRACT_EXPIRY_WARN_DAYS) ไม่งั้นตัวเลขในแจ้งเตือนกับที่เห็นในตารางจะไม่ตรงกัน
const EXPIRY_WARN_DAYS = 90;
const EXPIRED_NOTIFY_DAYS = 30;       // หมดอายุแล้ว: แจ้งต่อเฉพาะที่เพิ่งหมดไม่เกิน 30 วัน (กันสัญญาเก่าเด้งทุกสัปดาห์ไม่จบ)
const EXPIRY_LIST_MAX = 4;

const contractName = (head) => {
  const name = [head.company, head.site].map((x) => String(x || "").trim()).filter(Boolean);
  const uniq = name.filter((x, i) => name.indexOf(x) === i).join(" · ");
  return uniq || head.contractNo || "สัญญา";
};
const daysText = (d) => (d === 0 ? "หมดวันนี้" : d === 1 ? "อีก 1 วัน" : `อีก ${d} วัน`);

/** ข้อความแจ้งเตือนของกลุ่มสัญญา (ใกล้หมด / หมดแล้ว) — personal = ผู้รับผิดชอบรายคน */
function expiryPayload(kind, list, personal) {
  const n = list.length;
  const sorted = list.slice().sort((a, b) => a.daysLeft - b.daysLeft);
  const lines = sorted.slice(0, EXPIRY_LIST_MAX).map((c) => (kind === "expired"
    ? `• ${c.name} — หมดเมื่อ ${formatThai(c.end, "D MMM YY")}`
    : `• ${c.name} — ${formatThai(c.end, "D MMM YY")} (${daysText(c.daysLeft)})`));
  if (n > EXPIRY_LIST_MAX) lines.push(`และอีก ${n - EXPIRY_LIST_MAX} สัญญา`);
  const mine = personal ? "ที่คุณรับผิดชอบ" : "";
  if (kind === "expired") {
    return {
      title: n === 1 ? `⛔ สัญญา${mine}หมดอายุแล้ว` : `⛔ สัญญา${mine}หมดอายุแล้ว ${n} สัญญา`,
      body: `${lines.join("\n")}\n${personal ? "แจ้งผู้เกี่ยวข้องเพื่อต่อสัญญา" : "ติดต่อลูกค้าเพื่อต่อสัญญา"}`,
      url: "/contracts?view=expired",
      tag: "contract-expired",
      renotify: true,
    };
  }
  const soonest = sorted[0].daysLeft;
  return {
    title: n === 1
      ? `📄 สัญญา${mine}ใกล้หมดอายุ · ${daysText(soonest)}`
      : `📄 สัญญา${mine}ใกล้หมดอายุ ${n} สัญญา`,
    body: `${lines.join("\n")}\n${personal ? "แจ้งผู้เกี่ยวข้องเพื่อเตรียมต่อสัญญา" : "ติดต่อลูกค้าเพื่อเสนอต่อสัญญา"}`,
    url: "/contracts?status=expiring",
    tag: "contract-expiring",
    renotify: true,
  };
}

/**
 * ✅ สัญญาที่ "ต่อแล้ว" (contractGroupId) — มีสัญญาจริงของ บริษัท + โครงการ + ประเภทงาน + ระบบ เดียวกัน ที่เริ่มหลังสัญญานี้
 * 🐛 (16 พ.ย. 2569 ผู้ใช้: "สัญญาที่กดต่อสัญญาไปแล้ว ไม่มีในแถบหมดอายุ แต่ยังแจ้งเตือนมา")
 *    เดิมดูแค่วันสิ้นสุดสัญญา → สัญญาเก่าที่ต่อเป็นฉบับใหม่แล้วยังถูกแจ้งว่า "หมดอายุแล้ว" ทุกสัปดาห์
 * ⚠️ เกณฑ์ต้องตรงกับ renewalMap ใน da-app/src/shared/utils/contractOverdue.js (แถบ "หมดอายุ · รอต่อสัญญา" ใช้ตัวนั้น)
 */
async function renewedGroups() {
  const norm = (v) => String(v || "").trim().toLowerCase();
  const rows = await CalendarEvent.find({ contractGroupId: { $exists: true, $nin: [null, ""] }, contractStart: { $ne: null } })
    .select("contractGroupId company site title system contractStart")
    .lean();
  const startOf = new Map(); // groupId → { key, start }
  rows.forEach((e) => {
    if (startOf.has(e.contractGroupId)) return;
    const start = moment(e.contractStart).utcOffset(7 * 60).startOf("day");
    if (!start.isValid()) return;
    startOf.set(e.contractGroupId, { key: [e.company, e.site, e.title, e.system].map(norm).join("|"), start });
  });
  const startsByKey = new Map();
  startOf.forEach(({ key, start }) => {
    if (!startsByKey.has(key)) startsByKey.set(key, []);
    startsByKey.get(key).push(start);
  });
  const renewed = new Set();
  startOf.forEach(({ key, start }, gid) => {
    if ((startsByKey.get(key) || []).some((s) => s.isAfter(start, "day"))) renewed.add(gid);
  });
  return renewed;
}

async function checkAndNotifyExpiringContracts() {
  try {
    if (!NotifyLog.isWeeklyDay()) return;
    const horizon = moment().add(EXPIRY_WARN_DAYS + 1, "days").toDate();
    const floor = moment().subtract(EXPIRED_NOTIFY_DAYS + 1, "days").toDate();
    const events = await CalendarEvent.find({
      contractGroupId: { $exists: true, $nin: [null, ""] },
      contractEnd: { $ne: null, $gte: floor, $lte: horizon },
    })
      .select("contractGroupId contractNo company site contractEnd resPerson team userId responsiblePersonId responsiblePerson renewDeclined")
      .lean();
    if (events.length === 0) return;
    // ต่อสัญญาแล้ว = ไม่ต้องแจ้งทั้ง "ใกล้หมด" และ "หมดอายุแล้ว" (ตรงกับแถบ "หมดอายุ · รอต่อสัญญา" ในแอป)
    const renewed = await renewedGroups();

    // ⚠️ ต้องยุบเป็น "รายสัญญา" ก่อนเสมอ — ทุกครั้งในสัญญาถือ contractEnd ชุดเดียวกัน ถ้านับจาก
    // document ดิบ สัญญาที่มี 4 ครั้งจะถูกนับเป็น 4 สัญญาทันที ตัวเลขในแจ้งเตือนจะเกินจริงหลายเท่า
    const byContract = new Map();
    events.forEach((e) => {
      if (!byContract.has(e.contractGroupId)) byContract.set(e.contractGroupId, []);
      byContract.get(e.contractGroupId).push(e);
    });

    const today = moment().utcOffset(7 * 60).startOf("day");
    const contracts = [];
    byContract.forEach((visits, gid) => {
      if (renewed.has(gid)) return;
      // ✅ (7 ธ.ค. 2569) ลูกค้าไม่ต่อสัญญา = ปิดเรื่องแล้ว ไม่ต้องเตือนต่อ (ตรงกับแถบในแอป)
      if (visits.some((v) => v.renewDeclined)) return;
      const head = visits[0];
      const end = moment(head.contractEnd).utcOffset(7 * 60).startOf("day");
      if (!end.isValid()) return;
      const daysLeft = end.diff(today, "days");
      if (daysLeft > EXPIRY_WARN_DAYS || daysLeft < -EXPIRED_NOTIFY_DAYS) return;
      contracts.push({ visits, daysLeft, end, name: contractName(head) });
    });
    if (contracts.length === 0) return;

    const week = today.format("GGGG-[W]WW");
    const send = async (recipientKey, list, deliver, personal) => {
      if (!(await NotifyLog.claimOncePerWeek("contract-expiry", "summary", recipientKey))) return 0;
      const expired = list.filter((c) => c.daysLeft < 0);
      const expiring = list.filter((c) => c.daysLeft >= 0);
      if (expiring.length) await deliver(expiryPayload("expiring", expiring, personal));
      if (expired.length) await deliver(expiryPayload("expired", expired, personal));
      return list.length;
    };

    // ── แอดมิน/ผู้จัดการ: ภาพรวมทุกสัญญา ──
    const sent = await send("supervisors", contracts, (p) => sendPushToRoles(SUPERVISOR_ROLES, p), false);

    // ── ผู้รับผิดชอบสัญญา (ทุกตำแหน่ง ยกเว้นแอดมิน/ผู้จัดการที่ได้ภาพรวมไปแล้ว) — เฉพาะสัญญาของตัวเอง ──
    const allUsers = await User.find({}).select("fname lname username rank role").lean();
    const userById = new Map(allUsers.map((u) => [u._id.toString(), u]));
    const userByFname = uniqueNameMap(allUsers); // 🔁 (19 ธ.ค. 2569) ชื่อซ้ำ = ไม่เดา (utils/personMatch.js)
    const mine = new Map();
    contracts.forEach((c) => {
      const user = resolveResponsibleUser(c.visits, userById, userByFname);
      if (!user || SUPERVISOR_ROLES.includes(normalizeRank(user))) return;
      const id = user._id.toString();
      if (!mine.has(id)) mine.set(id, []);
      mine.get(id).push(c);
    });
    for (const [uid, list] of mine.entries()) {
      await send(uid, list, (p) => sendPushToUsers(uid, p), true);
    }
    if (sent) console.log(`📄 สัญญาใกล้หมดอายุ/หมดอายุ (สรุปสัปดาห์ ${week}): ${sent} สัญญา`);
  } catch (err) {
    console.error("❌ Contract expiry reminder check error:", err);
  }
}

// ✅ เช็คใบวางบิลที่ "เลยกำหนดชำระแล้วแต่ยังรับเงินไม่ครบ" แล้วแจ้งแอดมิน/manager
// ⚠️ เกณฑ์ต้องใช้ billingStatus ตัวเดียวกับที่หน้าจอใช้ (utils/billing.js) ห้ามเขียนเงื่อนไขซ้ำที่นี่
// ไม่งั้นตัวเลขในแจ้งเตือนกับที่เห็นบนจอจะไม่ตรงกัน ซึ่งเป็นเรื่องเงิน ผู้ใช้จับได้ทันที
// ⚠️ query กรองที่ฐานข้อมูลด้วย billing.dueAt ก่อน (มี index รองรับ) แล้วค่อยกรองละเอียดใน memory —
// งานส่วนใหญ่ยังไม่ได้วางบิลเลย ถ้าดึงทั้งคอลเลกชันมากรองเองจะหนักขึ้นเรื่อยๆ ตามข้อมูลที่โต
async function checkAndNotifyOverdueInvoices() {
  try {
    if (!NotifyLog.isWeeklyDay()) return;
    const now = new Date();
    const events = await CalendarEvent.find({ "billing.dueAt": { $ne: null, $lt: now } })
      .select("company site title time billing")
      .lean();
    if (events.length === 0) return;

    const overdue = events
      .map((e) => ({ e, st: billingStatus(e.billing, now) }))
      .filter(({ st }) => st.state === "overdue");
    if (overdue.length === 0) return;

    const totalOutstanding = overdue.reduce((sum, { st }) => sum + Math.max(0, st.outstanding), 0);
    const worst = overdue.reduce((a, b) => (b.st.overdueDays > a.st.overdueDays ? b : a));

    // (15 ต.ค. 2569 ผู้ใช้เลือก) ใบวางบิลเลยกำหนด = เตือนทุกวันจันทร์
    if (await NotifyLog.claimOncePerWeek("overdue-invoices", "broadcast", "admin+manager")) {
      await sendPushToRoles(SUPERVISOR_ROLES, {
        title: `💰 ใบวางบิลเลยกำหนดชำระ ${overdue.length} ใบ`,
        body: `ค้างรับรวม ${Math.round(totalOutstanding).toLocaleString("th-TH")} บาท\nนานสุด ${worst.st.overdueDays} วัน · ${worst.e.company || "ไม่ระบุลูกค้า"}\nแตะเพื่อติดตามการชำระ`,
        // ⚠️ ใช้ชื่อ status ไม่ใช่ tab — ฝั่งหน้าเว็บ /billing เป็นลิงก์เก่าที่พาไปหน้ารวมการเงิน
        // ซึ่งใช้ tab เลือกแท็บของตัวเองอยู่แล้ว ถ้าส่ง tab มาด้วยจะแย่งกันจนเปิดผิดแท็บ
        // (ดู LegacyTabRedirect ใน da-app/src/app/router/index.js และตัวรับค่าใน BillingTracking.js)
        url: "/billing?status=overdue",
        tag: "invoice-overdue-reminder",
        renotify: true,
      });
    }
  } catch (err) {
    console.error("❌ Overdue invoice reminder check error:", err);
  }
}

/**
 * ✅ (10 ธ.ค. 2569 เฟส 3 วงจรรับเงิน) ใบวางบิลที่ "จะครบกำหนดชำระภายใน 3 วัน" และยังรับเงินไม่ครบ
 *    เตือนก่อนเลยกำหนด (เดิมรู้ตัวตอนเลยแล้วเท่านั้น สัปดาห์ละครั้ง) — ผู้รับผิดชอบงานได้รายงานของตัวเอง ·
 *    หัวหน้า/ผู้จัดการได้สรุปรวม · ไม่ซ้ำวันละครั้งต่อเรื่องต่อคน (NotifyLog)
 */
const DUE_SOON_DAYS = 3;
async function checkAndNotifyInvoicesDueSoon() {
  try {
    const now = new Date();
    const until = new Date(now.getTime() + DUE_SOON_DAYS * 86400000);
    const events = await CalendarEvent.find({ "billing.dueAt": { $gte: now, $lte: until } })
      .select("company site title billing responsiblePersonId resPerson userId")
      .lean();
    const soon = events.map((e) => ({ e, st: billingStatus(e.billing, now) })).filter(({ st }) => ["unpaid", "partial"].includes(st.state) && st.outstanding > 0);
    if (!soon.length) return;
    const daysLeft = (e) => Math.max(0, Math.ceil((new Date(e.billing.dueAt) - now) / 86400000));
    const byUser = new Map();
    soon.forEach(({ e, st }) => {
      [e.responsiblePersonId, e.resPerson, e.userId && String(e.userId)].filter(Boolean).map(String).forEach((uid) => {
        if (!byUser.has(uid)) byUser.set(uid, []);
        if (!byUser.get(uid).some((x) => String(x.e._id) === String(e._id))) byUser.get(uid).push({ e, st });
      });
    });
    for (const [uid, list] of byUser) {
      // eslint-disable-next-line no-await-in-loop -- ทีละคน กันส่งพร้อมกันเป็นร้อย
      if (!(await NotifyLog.claimOncePerDay("invoice-due-soon", "mine", uid))) continue;
      const first = list[0];
      const sum = list.reduce((s, x) => s + x.st.outstanding, 0);
      // eslint-disable-next-line no-await-in-loop
      await sendPushToUsers([uid], {
        title: `⏰ ใบวางบิลใกล้ครบกำหนดชำระ ${list.length} ใบ`,
        body: `${first.e.company || first.e.site || "ลูกค้า"}${first.e.billing.invoiceNo ? ` · ${first.e.billing.invoiceNo}` : ""} · อีก ${daysLeft(first.e)} วัน
ค้างรับรวม ${Math.round(sum).toLocaleString("th-TH")} บาท — แจ้งลูกค้าล่วงหน้า`,
        url: list.length === 1 ? `/billing?jobId=${first.e._id}` : "/billing?status=unpaid",
        tag: "invoice-due-soon",
      });
    }
    if (await NotifyLog.claimOncePerDay("invoice-due-soon", "broadcast", "admin+manager")) {
      const sum = soon.reduce((s, x) => s + x.st.outstanding, 0);
      await sendPushToRoles(SUPERVISOR_ROLES, {
        title: `⏰ ใบวางบิลครบกำหนดภายใน ${DUE_SOON_DAYS} วัน ${soon.length} ใบ`,
        body: `ค้างรับรวม ${Math.round(sum).toLocaleString("th-TH")} บาท
แตะเพื่อดูรายงานลูกหนี้`,
        url: "/finance?tab=ar",
        tag: "invoice-due-soon-summary",
      });
    }
  } catch (err) {
    console.error("❌ Invoice due-soon reminder error:", err);
  }
}

/**
 * ✅ (9 ต.ค. 2569) ขั้นตอนทำงานมาตรฐาน ขั้น 4 — งานพรุ่งนี้ที่ช่างยังไม่กด "รับทราบงาน"
 *   ช่างที่ได้รับมอบหมาย: เตือนให้กดรับทราบงาน · ผู้จัดคิว (assignDispatch): สรุปว่างานไหนยังไม่มีใครรับ
 */
async function checkAndNotifyUnackedJobs() {
  try {
    const tz = 7 * 60;
    // 🔁 (20 ต.ค. 2569 ผู้ใช้: "เตือนช่างว่ามีงานที่ไม่กดรับทราบ กันลืม") งานวันนี้ + พรุ่งนี้ที่ยังไม่รับทราบ
    const from = moment().utcOffset(tz).startOf("day").toDate();
    const to = moment().utcOffset(tz).add(2, "day").startOf("day").toDate();
    const events = await CalendarEvent.find({
      department: { $ne: DEPARTMENT.SALES },
      unscheduled: { $ne: true },
      approvalStatus: { $ne: "pending" },
      status: { $nin: ["ดำเนินการเสร็จสิ้น"] },
      start: { $gte: from, $lt: to },
      // 🐛 (20 ต.ค. 2569) คนกดรับทราบคือ "ผู้รับผิดชอบงาน" (ไม่มี → หัวหน้าทีม) — เดิมเตือนหัวหน้าทีมเสมอ และงานที่มีแต่ผู้รับผิดชอบไม่ถูกเตือน
      $or: [{ responsiblePersonId: { $nin: [null, ""] } }, { resPerson: { $nin: [null, ""] } }],
      "acks.0": { $exists: false },
      "ackDeclined.userId": { $in: [null, ""] },
      // 🐛 (11 ต.ค. 2569) ติดตามการรับทราบทุกงานที่ยังไม่ปิด (เลิกตัดตามวันเริ่มใช้ระบบ — ตรงกับ ackTracked ฝั่งหน้าจอ)
    }).select("_id title site company jobNo resPerson responsiblePersonId jobGroupId start").lean();
    if (!events.length) return;

    const seen = new Set();
    const jobs = events.filter((e) => {
      const k = e.jobGroupId || String(e._id);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    const label = (e) => `${e.title || "งาน"} · ${e.site || e.company || "-"}`;

    for (const e of jobs) {
      const uid = String(e.responsiblePersonId || e.resPerson);
      if (!(await NotifyLog.claimOncePerDay("unacked-job", String(e.jobGroupId || e._id), uid))) continue;
      const isToday = moment(e.start).utcOffset(tz).isSame(moment().utcOffset(tz), "day");
      await sendPushToUsers(uid, {
        title: isToday ? "⚠️ งานวันนี้ยังไม่กดรับทราบ" : "📋 พรุ่งนี้มีงาน · กดรับทราบงานด้วย",
        body: `${label(e)}${e.jobNo ? ` (${e.jobNo})` : ""}\nแตะเพื่อเปิดงานและกดรับทราบ → ยืนยันนัดหมาย`,
        url: `/operation/${e._id}`,
        tag: `unacked-${e.jobGroupId || e._id}`,
      });
    }

    const dispatchRanks = effectiveCapabilities().assignDispatch || SUPERVISOR_ROLES;
    if (await NotifyLog.claimOncePerDay("unacked-jobs", "broadcast", "dispatchers")) {
      const names = jobs.slice(0, 3).map((e) => `• ${label(e)}`).join("\n") + (jobs.length > 3 ? `\nและอีก ${jobs.length - 3} งาน` : "");
      await sendPushToRoles(dispatchRanks, {
        title: `⏳ งานพรุ่งนี้ ${jobs.length} งาน ช่างยังไม่รับทราบ`,
        body: `${names}\nแตะเพื่อติดตามช่าง`,
        url: "/operation?group=waiting", // (15 ต.ค. 2569) งานที่ยังไม่รับทราบ = แถบ "รอยืนยัน"
        tag: "unacked-jobs",
      });
    }
  } catch (err) {
    console.error("❌ checkAndNotifyUnackedJobs:", err.message);
  }
}

/**
 * ✅ (15 ต.ค. 2569 ผู้ใช้: "ให้มีระบบแจ้งเตือนถ้ายังไม่เปลี่ยนสถานะภายใน 2 วัน") — งานในหน้า "งานใหม่" ที่ค้างขั้นเดิม
 *   • รอดำเนินการ (ยังไม่ส่งลงตาราง / ยังไม่ส่งมอบ / บันทึกงานยังไม่ทำ) นับจากวันรับงาน
 *   • ไม่ต้องเข้างาน: ส่งมอบแล้วแต่ยังไม่วางบิล นับจากวันส่งมอบ
 *   (งานที่ลงตารางแล้วมีตัวเตือนของสายงานช่างอยู่แล้ว: รับทราบงาน · งานค้าง)
 * ผู้รับ: ผู้รับผิดชอบงาน (ไม่มี → คนที่รับงาน) · วันละครั้งต่อคนต่องานจนกว่าจะขยับขั้น
 */
const STALL_DAYS = 2;
async function checkAndNotifyStalledIntake() {
  try {
    const cutoff = new Date(Date.now() - STALL_DAYS * 86400000);
    const rows = await CalendarEvent.find({
      intakeAt: { $ne: null }, cancelledAt: null, noteDoneAt: null,
      $or: [
        { unscheduled: true, intakeAt: { $lt: cutoff } },
        { noVisit: true, unscheduled: { $ne: true }, deliveredAt: { $lt: cutoff }, "invoiceFiles.0": { $exists: false }, "billing.invoicedAt": null },
      ],
    }).select("_id title site company jobNo intakeAt deliveredAt unscheduled noVisit intakeNote description responsiblePersonId userId plannedMonth").lean();
    for (const e of rows) {
      const uid = String(e.responsiblePersonId || e.userId || "");
      if (!uid) continue;
      let since = e.unscheduled ? e.intakeAt : e.deliveredAt;
      // 🐛 (20 ต.ค. 2569 ผู้ใช้: "ทำไมขึ้นค้างงาน ทั้งที่กำหนดเข้าเดือน ม.ค.") งานที่วางแผนเข้าเดือนข้างหน้ายังไม่ค้าง
      //    นับจากต้นเดือนที่วางแผน (ถ้าช้ากว่าวันรับงาน) — ตรงกับหน้า "รับงาน" ฝั่งแอป
      if (e.unscheduled && !e.noVisit && !e.intakeNote && /^\d{4}-\d{2}$/.test(String(e.plannedMonth || ""))) {
        const planStart = new Date(`${e.plannedMonth}-01T00:00:00+07:00`);
        if (planStart > new Date(since)) since = planStart;
      }
      const days = Math.floor((Date.now() - new Date(since).getTime()) / 86400000);
      if (days < STALL_DAYS) continue;
      if (!(await NotifyLog.claimOncePerDay("stalled-intake", String(e._id), uid))) continue;
      const what = e.intakeNote ? "บันทึกงานยังไม่ได้ทำ"
        : e.unscheduled ? (e.noVisit ? "ยังไม่ส่งมอบ" : "ยังไม่ส่งลงตาราง")
          : "ส่งมอบแล้วแต่ยังไม่วางบิล";
      const label = e.intakeNote ? String(e.description || "บันทึกงาน").slice(0, 60) : `${e.title || "งาน"} · ${e.site || e.company || "-"}`;
      await sendPushToUsers(uid, {
        title: `⏰ ${what} ${days} วันแล้ว`,
        body: `${label}${e.jobNo ? ` (${e.jobNo})` : ""}\nแตะเพื่ออัปเดตสถานะงาน`,
        url: "/jobs/intake",
        tag: `stalled-intake-${e._id}`,
      });
    }
  } catch (err) {
    console.error("❌ checkAndNotifyStalledIntake:", err.message);
  }
}

/**
 * ✅ (20 ต.ค. 2569 ผู้ใช้: "เตือนช่าง ไม่กดบันทึกงานเมื่อถึงเวลา ให้ชัดเจน กันลืม")
 * รับทราบแล้วแต่ยังไม่ยืนยันนัดหมาย — งานที่เข้าวันนี้ถึง 2 วันข้างหน้า → แจ้งผู้รับผิดชอบ (ไม่มี → หัวหน้าทีม)
 */
async function checkAndNotifyUnconfirmedJobs() {
  try {
    const tz = 7 * 60;
    const from = moment().utcOffset(tz).startOf("day").toDate();
    const to = moment().utcOffset(tz).add(3, "day").startOf("day").toDate();
    const events = await CalendarEvent.find({
      department: { $ne: DEPARTMENT.SALES }, unscheduled: { $ne: true }, cancelledAt: null,
      approvalStatus: { $nin: ["pending", "rejected"] },
      status: "กำลังรอยืนยัน", "acks.0": { $exists: true },
      start: { $gte: from, $lt: to },
    }).select("_id title site company jobNo resPerson responsiblePersonId jobGroupId start").lean();
    const seen = new Set();
    for (const e of events) {
      const k = String(e.jobGroupId || e._id);
      if (seen.has(k)) continue;
      seen.add(k);
      const uid = String(e.responsiblePersonId || e.resPerson || "");
      if (!uid) continue;
      if (!(await NotifyLog.claimOncePerDay("unconfirmed-job", k, uid))) continue;
      const day = formatThai(moment(e.start).utcOffset(tz), "D MMM");
      await sendPushToUsers(uid, {
        title: "📅 ยังไม่ยืนยันนัดหมาย",
        body: `${e.title || "งาน"} · ${e.site || e.company || "-"}${e.jobNo ? ` (${e.jobNo})` : ""} · เข้างาน ${day}\nยืนยันกับลูกค้าแล้วกด "ยืนยันนัดหมาย" — หัวหน้าทีมจึงบันทึกเข้างานได้`,
        url: `/technician/jobs?job=${e._id}`,
        tag: `unconfirmed-${k}`,
      });
    }
  } catch (err) {
    console.error("❌ checkAndNotifyUnconfirmedJobs:", err.message);
  }
}

/**
 * ✅ (20 ต.ค. 2569 ผู้ใช้: "เตือนช่าง ไม่กดบันทึกงานเมื่อถึงเวลา กันลืม") — ถึงวันเข้างานแล้ว (รวมทุกวันของงานหลายวัน)
 *    แต่หัวหน้าทีมยังไม่บันทึกเข้างานของ "วันนี้" → แจ้งหัวหน้าทีม · แจ้งผู้รับผิดชอบด้วยถ้าเป็นคนละคน
 *    ข้าม: งานปิด/ขอปิดแล้ว · ยังไม่ยืนยันนัด (มีตัวเตือนของมันเอง) · บันทึกครบตามจำนวนวันแล้ว
 */
async function checkAndNotifyMissingCheckin() {
  try {
    const Attendance = require("../models/Attendance");
    const tz = 7 * 60;
    const now = moment().utcOffset(tz);
    const today0 = now.clone().startOf("day");
    const tomorrow0 = today0.clone().add(1, "day");
    const events = await CalendarEvent.find({
      department: { $ne: DEPARTMENT.SALES }, unscheduled: { $ne: true }, cancelledAt: null, noVisit: { $ne: true },
      approvalStatus: { $nin: ["pending", "rejected"] },
      status: { $in: ["ยืนยันแล้ว", "กำลังดำเนินการ"] }, closeRequested: { $ne: true },
      start: { $lt: tomorrow0.toDate() },
      $or: [{ end: { $gt: today0.toDate() } }, { end: null, start: { $gte: today0.toDate() } }],
    }).select("_id title site company jobNo resPerson responsiblePersonId team jobGroupId start end allDay").lean();
    for (const e of events) {
      // วันสุดท้ายของงาน (allDay: end เป็นวันถัดไป 00:00)
      const last = e.end ? moment(e.end).utcOffset(tz).subtract(e.allDay ? 1 : 0, "day").startOf("day") : moment(e.start).utcOffset(tz).startOf("day");
      const first = moment(e.start).utcOffset(tz).startOf("day");
      if (today0.isBefore(first) || today0.isAfter(last.isBefore(first) ? first : last)) continue;
      const head = String(e.resPerson || (!e.team ? e.responsiblePersonId : "") || "");
      if (!head) continue;
      const done = await Attendance.exists({ eventId: e._id, "checkIn.at": { $gte: today0.toDate(), $lt: tomorrow0.toDate() } });
      if (done) continue;
      const planned = last.diff(first, "days") + 1;
      const dayNo = today0.diff(first, "days") + 1;
      if (!(await NotifyLog.claimOncePerDay("missing-checkin", String(e._id), head))) continue;
      const msg = {
        title: planned > 1 ? `⏰ ยังไม่บันทึกเข้างานวันนี้ (วันที่ ${dayNo}/${planned})` : "⏰ ถึงวันเข้างานแล้ว · ยังไม่บันทึกเข้างาน",
        body: `${e.title || "งาน"} · ${e.site || e.company || "-"}${e.jobNo ? ` (${e.jobNo})` : ""}\nถึงหน้างานแล้วกด "บันทึกเข้างาน" พร้อมถ่ายรูปหน้างาน`,
        url: `/technician/jobs?job=${e._id}`,
        tag: `missing-checkin-${e._id}`,
      };
      await sendPushToUsers(head, msg);
      const resp = String(e.responsiblePersonId || "");
      if (resp && resp !== head && (await NotifyLog.claimOncePerDay("missing-checkin", String(e._id), resp))) {
        await sendPushToUsers(resp, { ...msg, title: `⏰ ทีม${e.team ? ` ${e.team}` : ""} ยังไม่บันทึกเข้างานวันนี้${planned > 1 ? ` (วันที่ ${dayNo}/${planned})` : ""}` });
      }
    }
  } catch (err) {
    console.error("❌ checkAndNotifyMissingCheckin:", err.message);
  }
}

module.exports = {
  checkAndNotifyUnconfirmedJobs,
  checkAndNotifyMissingCheckin,
  checkAndNotifyStalledIntake,
  checkAndNotifyUnackedJobs,
  checkAndNotifyOverdueJobs,
  checkAndNotifyStaleQuotations,
  checkAndNotifyOverdueContracts,
  checkAndNotifyExpiringContracts,
  checkAndNotifyOverdueInvoices,
  checkAndNotifyInvoicesDueSoon,
};

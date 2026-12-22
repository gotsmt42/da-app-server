/**
 * แผนงานล่วงหน้า (unscheduled) และการแปลงไป-กลับกับงานจริงบนปฏิทิน
 *
 * แยกออกมาจาก routes/calendarEvent.js เดิมที่ยาว 2,708 บรรทัดในไฟล์เดียว (29 route)
 * ⚠️ ลำดับการประกาศ route ภายในไฟล์นี้ = ลำดับเดิม ห้ามสลับ (ดูเหตุผลที่ index.js)
 */
const {
  moment,
  CalendarEvent,
  verifyToken,
  can,
  SUPERVISOR_ROLES,
  crypto,
  sendPushToRoles,
  sendPushToUsers,
  findMutualOverlaps,
  findDuplicateContractRound,
  findDuplicateContractNo,
  bundleIdOfGroup,
  dupContractNoMessage,
  effectiveResponsibleOrClauses,
  strictResponsibleOrClauses,
  departmentOf,
  DEPARTMENT,
  withDepartmentScope,
  MAX_VISIT_COUNT,
} = require("./shared");
const { thaiDate } = require("../../utils/thaiDate");
const { roundLabelOf } = require("../../utils/contractVisits");
const { syncGroupsOf } = require("../../services/groupResponsible");
// ✅ (9 ต.ค. 2569) รับแจ้งงาน = งานรอลงแผน — เก็บผู้ติดต่อ + ข้อมูล Job (ด่วน/ครบกำหนด/อุปกรณ์/รอข้อมูล) ตั้งแต่ตอนรับแจ้ง
const { pickJobInfo } = require("./jobflow");
const { effectiveCapabilities } = require("../../config/roles");

/** ✅ (15 ต.ค. 2569) ข้อมูลรับงาน: แผนกที่ส่งงาน · เอกสารต้นทาง · ไม่ต้องเข้างาน — รับเฉพาะค่าที่รู้จัก */
const INTAKE_SOURCES = ["sales", "service", "project", "customer", "calendar", "dispatch"]; // calendar = ลงตารางตรง · dispatch = คำขอลงงาน (20 ต.ค. 2569)
const INTAKE_DOC_TYPES = ["po", "quotation", "other"];
const INTAKE_SOURCE_LABEL = { sales: "ฝ่ายขาย", service: "ฝ่ายบริการ", project: "ฝ่ายโครงการ", customer: "ลูกค้าแจ้งตรง" };
const INTAKE_DOC_LABEL = { po: "PO", quotation: "ใบเสนอราคา", other: "เอกสาร" };

/**
 * ✅ (17 ต.ค. 2569 ผู้ใช้: "การเพิ่มงานใหม่เข้าระบบควรมีระบบ push แจ้งเตือนด้วยให้สมบูรณ์")
 *    ข้อความแจ้งเตือนงานใหม่จากเมนู "งานใหม่" — บอกรูปแบบงาน · งานอะไร · ที่ไหน · ที่มา/เอกสาร/เดือน · ใครรับ · ต้องทำอะไรต่อ
 */
function intakePushOf(draft, creatorName, pending) {
  const mode = draft.intakeNote ? "note" : draft.noVisit ? "delivery" : "visit";
  const head = mode === "note" ? "📝 บันทึกงานใหม่" : mode === "delivery" ? "🚚 งานส่งของใหม่" : "🆕 งานใหม่เข้าระบบ";
  const what = mode === "note"
    ? String(draft.description || "บันทึกงาน").replace(/\s+/g, " ").slice(0, 80)
    : [[draft.title, draft.system].filter(Boolean).join(" · "), draft.site && draft.site !== "-" ? draft.site : draft.company].filter(Boolean).join(" — ");
  const facts = [
    draft.intakeSource ? `จาก${INTAKE_SOURCE_LABEL[draft.intakeSource] || draft.intakeSource}` : "",
    draft.intakeDocType || draft.intakeDocNo ? `${INTAKE_DOC_LABEL[draft.intakeDocType] || "เอกสาร"}${draft.intakeDocNo ? ` ${draft.intakeDocNo}` : ""}` : "",
    mode === "visit" && draft.plannedMonth ? `ตั้งใจเข้างาน ${thaiDate(`${draft.plannedMonth}-01`).replace(/^1 /, "")}` : "",
    draft.urgent || draft.priority === "urgent" ? "⚡ ด่วน" : "",
  ].filter(Boolean).join(" · ");
  const next = pending ? "รออนุมัติ — แตะเพื่อตรวจสอบ"
    : mode === "note" ? "แตะเพื่อดูบันทึก"
      : mode === "delivery" ? "แตะเพื่อส่งมอบ/วางบิล" : "แตะเพื่อส่งลงตาราง";
  return {
    title: `${head}${draft.jobNo ? ` · ${draft.jobNo}` : ""}`,
    body: [what, facts, `รับงานโดย ${creatorName} · ${next}`].filter(Boolean).join("\n"),
    url: pending ? "/dispatch?tab=approvals" : "/jobs/intake",
    tag: `intake-new-${draft._id}`,
    renotify: true,
  };
}
function pickIntakeInfo(body = {}) {
  const out = {};
  if (body.intakeSource !== undefined) out.intakeSource = INTAKE_SOURCES.includes(body.intakeSource) ? body.intakeSource : "";
  if (body.intakeDocType !== undefined) out.intakeDocType = INTAKE_DOC_TYPES.includes(body.intakeDocType) ? body.intakeDocType : "";
  if (body.intakeDocNo !== undefined) out.intakeDocNo = String(body.intakeDocNo || "").trim().slice(0, 80);
  if (body.noVisit !== undefined) out.noVisit = Boolean(body.noVisit);
  if (body.intakeNote !== undefined) out.intakeNote = Boolean(body.intakeNote);
  if (out.intakeNote) out.noVisit = false;
  return out;
}
const { nextJobNo } = require("../../utils/jobNumber");

const { notifyAssigned } = require("../../services/jobAudit");
/** ✅ (11 ต.ค. 2569) บันทึกผู้ดำเนินการตอน "ส่งลงตาราง" + แจ้งหัวหน้าทีมคนใหม่ (ใช้ใน PUT /:id/schedule) */
function stampSchedule(ev, req, prevHead) {
  const name = [req.user?.fname, req.user?.lname].filter(Boolean).join(" ") || req.user?.username || "ผู้ใช้";
  const when = ev.start ? new Date(ev.start).toLocaleDateString("th-TH", { timeZone: "Asia/Bangkok", day: "numeric", month: "short", year: "2-digit" }) : "-";
  ev.activityLog.push({
    userId: String(req.userId), userName: name, action: "scheduled", timestamp: new Date(),
    detail: `ส่งลงตาราง · เข้างาน ${when}${ev.team ? ` · หัวหน้าทีม ${ev.team}` : ""}`,
  });
  if (ev.ackDeclined && String(ev.resPerson || "") !== prevHead) ev.ackDeclined = null;
  if (ev.resPerson && String(ev.resPerson) !== prevHead) notifyAssigned(ev, ev.resPerson, "head", name, req.userId);
}

const { findEvents } = require("../../services/eventOpCache");
const { backfillDispatchIntake } = require("../../services/dispatchJobSync");
module.exports = (router) => {
  // ✅ งาน "วางแผนล่วงหน้า" (unscheduled) — บันทึกไว้ก่อนว่ามีงานนี้แน่ๆ ในเดือนไหน แต่ยังไม่รู้วันที่
  // เจาะจง จัดกลุ่มแสดงตาม plannedMonth แล้วค่อยลาก/กดลงตารางจริงทีหลัง (ดู PUT /:id/schedule)
  // ต้องอยู่ก่อน "/:id" ไม่งั้น Express จะจับ "draft"/"drafts" เป็นค่า :id แทน
  router.post("/draft", verifyToken, async (req, res) => {
    try {
      const {
        company, site, title, system, time, team, resPerson, plannedMonth,
        backgroundColor, textColor, fontSize, description,
        // ✅ สัญญาแบบยังไม่มีวันที่เข้างานเลย ("ฉบับร่าง") — เก็บเป็น draft เดียวที่มีข้อมูลสัญญาครบ
        // แต่ยังไม่มี date/start/end/time จนกว่าจะกด "+ เพิ่มครั้งถัดไป" แปลงเป็นครั้งที่ 1 จริง
        // (ดู PUT /:id/schedule) — ไม่ต้องสร้าง event ที่มีวันที่ปลอมๆ ขึ้นมาแค่เพื่อให้มี record
        // ✅ contractGroupId: รับจาก client ได้ด้วย (ใช้ตอนวางแผนล่วงหน้าครั้งถัดไปของ "สัญญาที่มีอยู่แล้ว"
        // จากหน้าแผนงานล่วงหน้า) ถ้าไม่ส่งมาค่อยสุ่มใหม่ (กรณีสร้างสัญญาใหม่ทั้งชุดจากหน้าภาพรวมสัญญา)
        isContractBatch, contractGroupId, contractBundleId, contractNo, quotationNo, contractStart, contractEnd, visitCount, intervalMonths, contractYears, estimatedDaysPerVisit, jobValue,
        // ✅ เลือกหมวดหมู่ "งานทั่วไป"/"งานโปรเจค" ได้ตั้งแต่ตอนสร้างแผนงานเลย (ขั้นตอนที่ 1 ในฟอร์ม
        // AddDraftEvent.js) แทนที่จะต้องไปกดจัดหมวดหมู่ย้อนหลังทีหลังในหน้า "ภาพรวมงาน" เสมอ — ไม่เกี่ยวกับ
        // งานตามสัญญา (isContractBatch) ซึ่งไม่มีแนวคิดหมวดหมู่นี้อยู่แล้ว (เป็นสัญญาจริงเสมอ)
        jobClassification,
        // ✅ ผู้รับผิดชอบงาน — มาได้ 2 ทาง: (1) แผนงานทั่วไป/โปรเจค คนที่เพิ่มเองเป็นผู้รับผิดชอบทันที
        // (ดู payload ฝั่ง AddDraftEvent.js) (2) สัญญาที่สร้างจากฟอร์ม "เพิ่มสัญญาใหม่" ในหน้า "ภาพรวมงาน"
        // ซึ่ง admin/manager เลือกผู้รับผิดชอบไว้ตั้งแต่ตอนสร้าง — ต้องเก็บค่าตรงๆ ที่ส่งมาเท่านั้น ห้าม
        // fallback ไปที่ team เอง เพราะสิทธิ์ที่ผูกกับ "ผู้รับผิดชอบตัวจริง" (แก้ไขทีมรายครั้ง ฯลฯ) เช็คแบบ
        // เข้มงวดว่าต้องมอบหมายไว้ชัดเจนเท่านั้น (ดู rawResponsiblePersonId ฝั่ง frontend)
        responsiblePerson, responsiblePersonId,
      } = req.body;

      // ✅ (15 ต.ค. 2569) บันทึกงาน (โน๊ต) จากหน้างานใหม่ — บังคับแค่รายละเอียด ช่องโครงการ/ประเภท/ระบบไม่บังคับ
      const isIntakeNote = Boolean(req.body.fromIntake && req.body.intakeNote);
      if (isIntakeNote) {
        if (!String(description || "").trim()) return res.status(400).json({ message: "กรุณาระบุรายละเอียดงานที่ต้องทำ" });
        if (!site) req.body.site = "-";
        if (!title) req.body.title = "บันทึกงาน";
      }
      // ✅ (15 ต.ค. 2569) ส่งของ/ขายของ ไม่ถามระบบงาน — บังคับแค่ลูกค้า/โครงการ
      const isIntakeDelivery = Boolean(req.body.fromIntake && req.body.noVisit && !isIntakeNote);
      if (isIntakeDelivery && site && !title) req.body.title = "ส่งของ / ขายของ";
      if (!isIntakeNote && (!site || !(title || req.body.title) || (!system && !isIntakeDelivery))) {
        return res.status(400).json({ message: "กรุณาระบุชื่อโครงการ/ประเภทงาน/ระบบงาน" });
      }

      // ✅ ระยะห่างระหว่างรอบ (intervalMonths) เป็นข้อมูลอ้างอิงสำหรับเตือน "เกินกำหนด" เท่านั้น — ไม่ใช่
      // ฟิลด์บังคับ ไม่ต้องมีช่วงสัญญาครบก็สร้างสัญญาได้เหมือนเดิม (งานจริงเลื่อน/ชนกันได้เสมอ ให้ผู้ใช้
      // กำหนดวันที่/จำนวนครั้งเองทั้งหมด) เช็คแค่ความถูกต้องของค่านี้เองถ้ามีการระบุมา
      if (intervalMonths !== undefined && intervalMonths !== "" && intervalMonths !== null) {
        const n = Number(intervalMonths);
        if (!n || n < 1 || n > 24) {
          return res.status(400).json({ message: "ระยะห่างระหว่างรอบต้องอยู่ระหว่าง 1-24 เดือน" });
        }
      }

      // ✅ ห้ามใส่จำนวนครั้งทั้งหมดเกิน 12 — เทียบ pattern เดียวกับ intervalMonths ด้านบน (เช็คซ้ำฝั่ง
      // backend เสมอ ไม่พึ่งฝั่งจอเช็คอย่างเดียว) กันตาราง "ภาพรวมงาน" เรนเดอร์คอลัมน์ "ครั้งที่ N"
      // เกินจำเป็นจนหน้าพัง (ดู maxVisitCount ใน ContractOverview.js)
      if (visitCount !== undefined && visitCount !== "" && visitCount !== null) {
        const n = Number(visitCount);
        if (!n || n < 1 || n > MAX_VISIT_COUNT) {
          return res.status(400).json({ message: `จำนวนครั้งทั้งหมดต้องอยู่ระหว่าง 1-${MAX_VISIT_COUNT} ครั้ง` });
        }
      }

      // ✅ แผนงานที่สร้างโดยคนที่ไม่ใช่แอดมิน/manager (ช่าง/เซล) ต้องรอการอนุมัติก่อน เทียบ pattern
      // เดียวกับ POST / (สร้างงานแบบมีวันที่ทันที) เป๊ะๆ — ดูเหตุผลที่คอมเมนต์ตรงนั้น
      const isAdminOrManager = can(req.user, "approveJobs");
      const creatorName = [req.user?.fname, req.user?.lname].filter(Boolean).join(" ") || req.user?.username || "ผู้ดูแลระบบ";

      // ⚠️ BUG ที่แก้: เดิมสัญญาฉบับร่างที่ไม่ได้ส่ง plannedMonth มา (ฟอร์ม "เพิ่มสัญญาใหม่" ในหน้า
      // "ภาพรวมงาน" ไม่มีช่องนี้เลย) จะถูก "เดา" เดือนให้เองเสมอ — จากวันที่เริ่มสัญญา ไม่งั้นใช้เดือน
      // ปัจจุบัน — ทำให้สัญญาที่ผู้ใช้ตั้งใจสร้างเป็น "สัญญาเปล่า ยังไม่มีวันที่" กลายเป็นมีเดือนติดมาเอง
      // แล้วไปโผล่ในแผง/วิดเจ็ต "งานวางแผนล่วงหน้า" เหมือนถูกวางแผนไว้เดือนนั้นจริงๆ ทั้งที่ยังไม่เคยมีใคร
      // ระบุ — ตอนนี้เก็บเฉพาะค่าที่ผู้ใช้ระบุมาจริงเท่านั้น ไม่ระบุมาก็ปล่อยว่างไว้ (สัญญาเปล่าจริงๆ)
      // ค่อยไปลงวันที่ครั้งที่ 1 ทีหลังผ่านปุ่มในตาราง "ภาพรวมงาน" (ดู handleAddVisitSubmit ซึ่งแปลง
      // ฉบับร่างนี้เป็นครั้งที่ 1 จริงผ่าน PUT /:id/schedule)
      // ⚠️ ยังบังคับสำหรับแผนงานทั่วไป/โปรเจคเหมือนเดิม — ฟอร์ม AddDraftEvent.js มีช่องให้เลือกเดือนอยู่แล้ว
      // และแผงงานล่วงหน้าในปฏิทินจัดกลุ่มการ์ดตามเดือนนี้ ถ้าว่างจะไม่มีที่อยู่ให้แสดง (ต่างจากสัญญาซึ่ง
      // ไม่โผล่ในแผงนั้นอยู่แล้ว — ดู visibleDrafts ใน EventCalendar/index.js)
      const resolvedPlannedMonth = plannedMonth || undefined;
      if (!isContractBatch && !resolvedPlannedMonth) {
        return res.status(400).json({ message: "กรุณาระบุเดือนที่ตั้งใจจะทำงานนี้" });
      }

      // ✅ เช็คซ้ำ — กันเพิ่มแผนงานล่วงหน้าไปทับ "ครั้งที่" ที่มีอยู่แล้วในสัญญาเดียวกัน (ทั้งที่ลงตารางแล้วและที่เป็นแผนงานอื่นค้างอยู่)
      if (isContractBatch && contractGroupId && time) {
        const dupRound = await findDuplicateContractRound(contractGroupId, time);
        if (dupRound) {
          return res.status(409).json({ message: `${roundLabelOf(time, req.body)} ของสัญญานี้ถูกใช้ไปแล้ว กรุณาตรวจสอบ` });
        }
      }

      // ✅ ห้ามเลขที่สัญญาซ้ำกับสัญญาอื่น — excludeContractGroupId ส่ง contractGroupId ที่ client ให้มา
      // ด้วย (ถ้ามี) เผื่อเป็นการเพิ่มแผนงานล่วงหน้าครั้งถัดไปของสัญญาเดิม ซึ่งเลขที่สัญญาจะซ้ำกับตัวเองเสมอ
      // 🧩 แผนงานครั้งถัดไปของระบบในสัญญาหลายระบบ — ใช้ bundle ของสัญญาเดิม (หน้าจอไม่ต้องส่งมาเอง)
      const bundleId = String(contractBundleId || "").trim() || (isContractBatch && contractGroupId ? await bundleIdOfGroup(contractGroupId) : "");
      if (isContractBatch && contractNo) {
        const dupContractNo = await findDuplicateContractNo(contractNo, contractGroupId, bundleId);
        if (dupContractNo) {
          return res.status(409).json({ message: dupContractNoMessage(contractNo, dupContractNo) });
        }
      }

      const draft = await new CalendarEvent({
        // ✅ แผนกมาจาก role ของผู้สร้างเสมอ (เหตุผลเดียวกับ core.js)
        department: departmentOf(req.user) || DEPARTMENT.SERVICE,
        company,
        site: site || req.body.site,
        province: String(req.body.province || "").trim(),
        city: String(req.body.city || "").trim(),
        title: title || req.body.title,
        system,
        time,
        team,
        description,
        contactName: String(req.body.contactName || "").trim(),
        contactTel: String(req.body.contactTel || "").trim(),
        ...pickJobInfo(req.body),
        ...(req.body.fromIntake && !isContractBatch ? pickIntakeInfo(req.body) : {}),
        // ✅ รับผ่านเมนู "รับงาน" — ได้เลข Job และขึ้นในหน้า "รับงาน" ตามต่อจนปิดงาน
        ...(req.body.fromIntake && !isContractBatch ? { intakeAt: new Date(), intakeBy: creatorName, ...(isIntakeNote ? {} : { jobNo: await nextJobNo() }) } : {}),
        resPerson: resPerson || undefined,
        responsiblePerson: responsiblePerson || undefined,
        responsiblePersonId: responsiblePersonId || undefined,
        unscheduled: true,
        plannedMonth: resolvedPlannedMonth,
        // ✅ ให้ค่าเริ่มต้นเสมอ (schema บังคับ required) แทนสีที่ผู้ใช้เลือกจริงตอนลงตาราง — ใช้สีม่วงคราม
        // #6366f1 สื่อว่า "งานใหม่" (เดิมใช้สีแดงธีมแอป แต่สีแดงตอนนี้ถูกใช้สื่อ "ไม่อนุมัติ"/วันหยุด
        // ราชการไปแล้วในปฏิทิน ทำให้แผนงานใหม่ปนกับสองอย่างนั้นจนแยกไม่ออก — เทียบสีเดียวกับ
        // EventCalendar/index.js defaultBackgroundColor และไอคอนแจ้งเตือน "งานใหม่" ใน NotificationBell.js)
        backgroundColor: backgroundColor || "#6366f1",
        textColor: textColor || "#ffffff",
        fontSize: fontSize || 8,
        userId: req.userId,
        // 🐛 BUG ที่แก้ (กรอกมูลค่างานตอนสร้างสัญญาแล้วไม่ขึ้นในตาราง): jobValue ถูก destructure จาก
        // req.body ไว้แล้ว (ดูด้านบน) แต่ตกหล่นไม่ได้ถูกเขียนลง document เลยสักครั้ง — ค่าที่ผู้ใช้กรอก
        // จึงหายไปเงียบๆ ทุกครั้งที่สร้าง "สัญญาเปล่า" (ไม่ระบุวันที่ครั้งที่ 1 ซึ่งเป็นเส้นทางปกติ)
        // ⚠️ เส้นทางที่ระบุวันที่มาด้วยไม่เจอปัญหานี้ เพราะไปทาง POST / ซึ่งมี jobValue ใน allowedFields
        // อยู่แล้ว — ผู้ใช้เลยเจออาการ "บางทีก็ขึ้น บางทีก็ไม่ขึ้น" แล้วแต่ว่ากรอกวันที่มาหรือเปล่า
        ...(isContractBatch ? {
          contractGroupId: contractGroupId || crypto.randomUUID(),
          contractNo, quotationNo, contractStart, contractEnd, intervalMonths, visitCount, jobValue,
          ...(bundleId ? { contractBundleId: bundleId } : {}),
          ...(Number(contractYears) > 0 ? { contractYears: Number(contractYears) } : {}),
          ...(Number(estimatedDaysPerVisit) > 0 ? { estimatedDaysPerVisit: Number(estimatedDaysPerVisit) } : {}),
        } : (jobClassification ? { jobClassification } : {})),
        // ✅ ห้ามรับ approvalStatus จาก client ตรงๆ (ไม่อยู่ใน destructure ด้านบนเลย) คำนวณเองจาก role
        // ของผู้เรียกเท่านั้น — เทียบ pattern เดียวกับ POST / (buildEventData) เป๊ะๆ
        // ⚠️ รวมถึงข้อยกเว้นของฝ่ายขายด้วย (ดูเหตุผลเต็มที่ core.js) ต้องตรงกันทั้งสองที่เสมอ
        ...(isAdminOrManager || departmentOf(req.user) === DEPARTMENT.SALES
          ? { approvalStatus: "approved" }
          : {
              approvalStatus: "pending",
              approvalRequestedAt: new Date(),
              approvalRequestedBy: creatorName,
              approvalRequestedByUserId: req.userId,
            }),
      }).save();
      await syncGroupsOf([draft]); // ✅ ครั้งใหม่ของสัญญาเดิม → ผู้รับผิดชอบตามภาพรวมงาน
      // ✅ (11 ต.ค. 2569 ผู้ใช้: "ให้มอบหมายผู้รับผิดชอบในช่องของงานใหม่ได้ด้วย") — บันทึกผู้ดำเนินการ + แจ้งผู้รับผิดชอบ
      if (draft.intakeAt) {
        draft.activityLog.push({
          userId: String(req.userId), userName: creatorName, action: "intake_created", timestamp: new Date(),
          detail: `รับงานใหม่${draft.jobNo ? ` ${draft.jobNo}` : ""}${draft.responsiblePerson ? ` · ผู้รับผิดชอบ ${draft.responsiblePerson}` : ""}`,
        });
        await draft.save();
      }
      if (draft.responsiblePersonId && String(draft.responsiblePersonId) !== String(req.userId)) {
        notifyAssigned(draft, draft.responsiblePersonId, "responsible", creatorName, req.userId);
      }

      // ✅ เดิม route นี้ไม่แจ้งเตือนเลย — แจ้งแอดมิน/manager เฉพาะตอนรออนุมัติ (เทียบ pattern เดียวกับ
      // POST / เป๊ะๆ) ใช้ deep-link ?draft=<id>&month=<เดือน> ที่ EventCalendar/index.js เปิดฟังอยู่แล้ว
      // (ใช้เปิดแผงงานล่วงหน้าไปที่แผนงานนี้โดยตรง ไม่ต้องเพิ่ม routing ฝั่ง frontend เลย)
      // ⚠️ ยกเว้นฉบับร่างของ "สัญญา" — ไม่โผล่ในแผงงานล่วงหน้าของปฏิทินเลย (ดู visibleDrafts ใน
      // EventCalendar/index.js) deep-link นั้นจึงพาไปหน้าที่ไม่มีการ์ดนี้อยู่ ต้องส่งไปหน้า "ภาพรวมงาน"
      // ซึ่งเป็นที่เดียวที่จัดการสัญญาฉบับร่างได้จริงแทน — และเดือนอาจว่างได้แล้ว (สัญญาเปล่า) จึงไม่ต่อ
      // ท้ายข้อความ/URL ถ้าไม่มีค่า กัน "เดือน undefined" โผล่ในแจ้งเตือน
      // ✅ (17 ต.ค. 2569) งานใหม่จากเมนู "งานใหม่" — แจ้งแอดมิน/ผู้จัดการ/ผู้จัดคิวทุกครั้ง (เดิมไม่มีใครได้แจ้งถ้าแอดมินรับเอง)
      //    ยกเว้นคนที่รับงานเอง · ผู้รับผิดชอบที่ถูกมอบหมาย (ได้แจ้งเตือน "มอบหมายให้คุณ" ไปแล้ว)
      if (draft.intakeAt) {
        const caps = effectiveCapabilities();
        const ranks = [...new Set([...SUPERVISOR_ROLES, ...(caps.assignDispatch || [])])];
        const skip = [String(req.userId), draft.responsiblePersonId ? String(draft.responsiblePersonId) : ""].filter(Boolean);
        sendPushToRoles(ranks, intakePushOf(draft, creatorName, draft.approvalStatus === "pending"), skip)
          .catch((err) => console.error("❌ Push notify error (intake-new):", err));
      } else if (draft.approvalStatus === "pending") {
        const monthSuffix = resolvedPlannedMonth ? ` · เดือน ${resolvedPlannedMonth}` : "";
        sendPushToRoles(SUPERVISOR_ROLES, {
          title: `⏳ ${creatorName} ส่งแผนงานล่วงหน้ารออนุมัติ`,
          body: `${draft.title || "งาน"} · ${draft.company || "-"}${draft.site ? " - " + draft.site : ""}${monthSuffix}`,
          // ✅ แผนงานล่วงหน้าที่รออนุมัติก็อยู่ในแท็บ "รออนุมัติ" เดียวกัน (PendingApprovalsPanel รวมทั้ง
          // งานที่ลงตารางแล้วและฉบับร่างไว้ที่เดียว) — พาไปที่นั่นให้ตรงกับแจ้งเตือนงานใหม่รออนุมัติ
          // ⚠️ ยกเว้นฉบับร่างของ "สัญญา" ที่จัดการได้จริงเฉพาะหน้า "ภาพรวมงาน" เท่านั้น ยังคงส่งไปที่นั่น
          // 🧹 แท็บ "รออนุมัติ" ย้ายไปเมนู "คำขอลงงาน" แล้ว (ดู pages/JobRequestQueue.js)
          url: draft.contractGroupId ? "/contracts" : "/dispatch?tab=approvals",
          tag: `approval-draft-${draft._id}`,
          renotify: true,
        }).catch((err) => console.error("❌ Push notify error (approval-request-draft):", err));
      }

      res.status(201).json({ event: draft });
    } catch (error) {
      console.error("❌ Error creating draft event:", error);
      res.status(500).send("Internal Server Error");
    }
  });

  // ✅ (15 ต.ค. 2569 ผู้ใช้: "หน้างานใหม่ ให้ช่างสามารถเข้ามาดูได้ด้วย แต่ไม่สามารถดำเนินการได้")
  //    รายการงานที่รับผ่านเมนู "งานใหม่" ทั้งหมด (รอดำเนินการ + ลงตาราง/ส่งมอบแล้ว + ปิดแล้ว) สำหรับดูอย่างเดียว
  //    ทุกคนในแผนกเดียวกันเห็นเหมือนกัน (withDepartmentScope) — การแก้ไข/ส่งลงตาราง/ยกเลิก ยังเช็คสิทธิ์ที่ route ของมันเอง
  //    ⚠️ ต้องอยู่ก่อน core ("/:id") — ดู index.js
  router.get("/intake-list", verifyToken, async (req, res) => {
    try {
      // 🔁 (15 ต.ค. 2569 ผู้ใช้: "หน้างานใหม่ให้ช่างเห็นแค่ของตัวเอง") — คนจัดคิวเห็นทั้งแผนก · คนอื่นเห็นเฉพาะงานที่ตัวเองรับไว้
      //    หรือเป็นผู้รับผิดชอบ/หัวหน้าทีม
      const manager = can(req.user, "assignDispatch") || can(req.user, "editAnyJob");
      const uid = String(req.userId);
      const fname = req.user?.fname || "";
      const pm = require("../../utils/personMatch");
      const query = manager ? { intakeAt: { $ne: null } } : {
        intakeAt: { $ne: null },
        $or: [
          { userId: req.userId }, { responsiblePersonId: uid }, { resPerson: req.userId },
          // 🔁 (19 ธ.ค. 2569) ชื่อซ้ำ → ใช้รหัส (utils/personMatch.js)
          ...(fname ? [pm.nameClause("responsiblePerson", "responsiblePersonId", uid, fname), pm.nameClause("team", "resPerson", uid, fname)] : []),
        ],
      };
      await backfillDispatchIntake();
      const jobs = await findEvents(withDepartmentScope(query, req), { select: "-activityLog", sort: { intakeAt: -1 } });
      res.json({ jobs });
    } catch (err) {
      console.error("❌ intake-list:", err);
      res.status(500).json({ message: "โหลดรายการงานใหม่ไม่สำเร็จ" });
    }
  });

  router.get("/drafts", verifyToken, async (req, res) => {
    try {
      const userId = req.userId;
      const isAdminOrManager = can(req.user, "viewAllJobs");

      // ✅ ป้อนแผงงานล่วงหน้าให้ทั้งหน้า "การดำเนินงาน"/"ภาพรวมงาน" — เทียบ pattern เดียวกับ GET /event-op
      // เป๊ะๆ (ดูคอมเมนต์ละเอียดที่นั่น) สิทธิ์เป็นของ "ผู้รับผิดชอบ" ไม่ใช่ "ทีมที่เข้างาน" อีกต่อไป
      // ✅ ?scope=responsible — โหมดเข้มงวดเหมือน GET /event-op (ดูคำอธิบายที่นั่น) หน้า "ภาพรวมงาน"
      // รวมแผนงานล่วงหน้าเข้าไปในตารางเดียวกัน ถ้ากรองคนละกติกากับงานที่ลงตารางแล้ว จะกลายเป็นตาราง
      // เดียวที่มี 2 มาตรฐานปนกัน (สัญญาที่ยังไม่ลงวันที่โผล่ ทั้งที่สัญญาที่ลงวันที่แล้วของงานเดียวกันไม่โผล่)
      const strictScope = req.query.scope === "responsible";
      const query = isAdminOrManager
        ? { unscheduled: true }
        : strictScope
          ? { unscheduled: true, $or: strictResponsibleOrClauses(userId, req.user.fname) }
          : { unscheduled: true, $or: [
              { userId: userId },                                       // ผู้ลงงาน
              ...effectiveResponsibleOrClauses(userId, req.user.fname), // ผู้รับผิดชอบ
              // ✅ หัวหน้าทีม + ลูกทีม เห็นแผนงานล่วงหน้าที่ตัวเองมีชื่ออยู่ด้วย — ต้องตรงกับ GET /event-op
              // (ดูเหตุผลที่ jobParticipantViewClauses ที่นั่น) ไม่งั้นหน้าการดำเนินงานจะเห็นงานที่ลงตาราง
              // แล้วแต่ไม่เห็นแผนงานล่วงหน้าของงานเดียวกัน
              require("../../utils/personMatch").nameClause("team", "resPerson", userId, req.user.fname),
              { resPerson: userId },
              { "teamMembers.userId": userId },
              require("../../utils/personMatch").memberNameClause(userId, req.user.fname),
            ] };

      // ✅ งานวางแผนล่วงหน้าก็แยกแผนกเหมือนกัน
      // ✅ งานที่ยกเลิกแล้ว (เมนู "รับงาน") ไม่ขึ้นในแผงงานล่วงหน้า/ป้ายตัวเลข — หน้า "รับงาน" ขอดูได้ด้วย ?includeCancelled=1
      if (req.query.includeCancelled !== "1") { query.cancelledAt = null; query.noteDoneAt = null; }
      // ✅ (10 พ.ย. 2569) ใบเสนอราคาแยก (quoteOnly) ไม่ใช่แผนงาน — ไม่ขึ้นในแผงงานล่วงหน้า/รับงาน/ป้ายตัวเลข
      //    ?quotes=1 = รวมด้วย (หน้าติดตามใบเสนอราคา) · ?quotes=only = เฉพาะใบเสนอราคาแยก (หน้าภาพรวมงาน — สถานะเสนอราคาต่อสัญญา)
      if (req.query.quotes === "only") {
        query.quoteOnly = true;
        // ✅ คนที่อยู่ในงาน (ช่าง/หัวหน้าทีม) เห็นใบเสนอราคาแยกที่ "อิงงานของตัวเอง" ด้วย แม้คนอื่นเป็นผู้สร้างใบ
        if (!isAdminOrManager && Array.isArray(query.$or)) {
          const mine = await CalendarEvent.find({ $or: query.$or, quoteOnly: { $ne: true } }).select("_id jobGroupId").lean();
          const ids = mine.map((m) => String(m._id));
          const gids = [...new Set(mine.map((m) => m.jobGroupId).filter(Boolean).map(String))];
          query.$or = [...query.$or, { "quoteRef.eventId": { $in: ids } }, ...(gids.length ? [{ "quoteRef.jobGroupId": { $in: gids } }] : [])];
        }
      } else if (req.query.quotes !== "1") query.quoteOnly = { $ne: true };
      // ✅ (12 ต.ค. 2569) คลังงานในหน่วยความจำ (ดู services/eventOpCache.js)
      const drafts = await findEvents(withDepartmentScope(query, req), { sort: { createdAt: -1 } });
      res.json({ drafts });
    } catch (error) {
      console.error("❌ Error fetching draft events:", error);
      res.status(500).send("Internal Server Error");
    }
  });

  // ✅ แปลง draft ให้เป็นงานที่ลงตารางจริง (กำหนดวันที่ + ปลด unscheduled ออก) — ใช้ทั้งตอนลาก
  // การ์ดวางลงปฏิทิน (eventReceive), ตอนกดปุ่ม "ลงตาราง" เลือกวันที่เอง, และตอนแก้ไขงานล่วงหน้า
  // แล้วเลือกใส่วันที่ start/end เอง (เหมือนฟอร์มเพิ่มงานปกติ)
  // ✅ รองรับ dates[] (งานเข้าหลายวันไม่ติดกัน) แบบเดียวกับ POST / — ช่วงแรกอัปเดตลงตัว draft เดิม
  // ช่วงที่เหลือ clone เป็น record ใหม่ผูกด้วย jobGroupId เดียวกัน
  // ✅ ไม่บล็อกการ "ลงตาราง" งานที่ยังรออนุมัติ/ถูกปฏิเสธ (approvalStatus ไม่ใช่ "approved") ตามที่ผู้ใช้
  // ขอไว้ — ปล่อยให้ลงตารางได้ตามปกติ ค่า approvalStatus/approvalRequestedBy/ฯลฯ ของ existingEvent จะ
  // ยังคงอยู่ในเอกสารเดิมโดยอัตโนมัติต่อไป (route นี้ mutate เฉพาะ field ที่แก้ไว้ด้านล่างเท่านั้น ไม่ใช่
  // full replace) งานจึงยังคงขึ้นเป็น "รออนุมัติ"/"ถูกปฏิเสธ" ต่อไปแม้จะมีวันที่จริงแล้วก็ตาม จนกว่าแอดมิน/
  // manager จะกดอนุมัติที่ PUT /:id/approval
  router.put("/:id/schedule", verifyToken, async (req, res) => {
    try {
      const { id } = req.params;
      const { start, end, date, startTime, endTime, dates, team, resPerson, teamMembers, time } = req.body;

      const existingEvent = await CalendarEvent.findById(id);
      const prevHead = existingEvent ? String(existingEvent.resPerson || "") : "";
      if (!existingEvent) return res.status(404).json({ message: "ไม่พบงานนี้" });
      if (!existingEvent.unscheduled) {
        return res.status(400).json({ message: "งานนี้ถูกลงตารางไปแล้ว" });
      }
      if (existingEvent.cancelledAt) {
        return res.status(400).json({ message: "งานนี้ถูกยกเลิกแล้ว — นำกลับมาก่อนจึงจะลงตารางได้" });
      }

      const isAdminOrManager = can(req.user, "editAnyJob");
      const isOwner = existingEvent.userId.toString() === req.userId.toString();
      if (!isAdminOrManager && !isOwner) {
        return res.status(403).json({ message: "คุณไม่มีสิทธิ์แก้ไขงานนี้" });
      }

      const isMultiDate = Array.isArray(dates) && dates.length > 0;
      if (!isMultiDate && !date) {
        return res.status(400).json({ message: "กรุณาระบุวันที่" });
      }

      // ✅ (19 พ.ย. 2569 ผู้ใช้: "งานที่ช่างขอลงแผนงาน ให้ช่างระบุทีมที่เข้างานได้ด้วย และรายละเอียด ... ให้สอดคล้อง")
      //    กล่องส่ง/ขอลงตาราง (หน้างานเข้า) แก้รายละเอียดงานได้พร้อมกัน — ช่องเดียวกับฟอร์มลงงาน (ทีม/ลูกทีมรับอยู่แล้วด้านล่าง)
      //    ตั้งก่อนแยกทางวันเดียว/หลายวัน → ช่วงวันที่สร้างเพิ่ม (คัดลอกจากงานนี้) ได้รายละเอียดเดียวกัน
      if (typeof req.body.description === "string") existingEvent.description = req.body.description.trim().slice(0, 3000);

      // ⚠️ ตัดการเช็คช่างชนกัน (double-booking กับงานอื่นในระบบ) ออกตามที่ผู้ใช้ขอ — 1 ทีมรับหลายงานใน
      // วันเดียวกันได้ตามปกติ ไม่ควรบล็อก ยังคงเหลือแค่เช็ค "ชนกันเอง" ภายในชุดวันที่หลายวันไม่ติดกันของ
      // งานเดียวกันไว้ (เป็นการกรอกข้อมูลผิดพลาดจริง ไม่ใช่ double-booking)
      const rangesToCheck = isMultiDate ? dates.filter((d) => d && d.start && d.end) : [{ start: start || date, end: end || date }];
      if (isMultiDate && rangesToCheck.length > 0) {
        const mutualConflicts = findMutualOverlaps(rangesToCheck);
        if (mutualConflicts.length > 0) {
          const [a, b] = mutualConflicts[0];
          return res.status(409).json({
            message: `วันที่ที่กรอกทับกันเอง (${thaiDate(a.start)} กับ ${thaiDate(b.start)}) กรุณาตรวจสอบวันที่แต่ละครั้งอีกครั้ง`,
          });
        }
      }

      if (isMultiDate) {
        const [first, ...rest] = dates;
        const jobGroupId = dates.length > 1 ? (existingEvent.jobGroupId || crypto.randomUUID()) : existingEvent.jobGroupId;

        existingEvent.unscheduled = false;
        existingEvent.scheduledAt = new Date(); // ✅ (11 ต.ค. 2569) งานที่เพิ่งลงตารางขึ้นบนสุดในหน้า "งานใหม่"
        existingEvent.plannedMonth = undefined;
        if (jobGroupId) existingEvent.jobGroupId = jobGroupId;
        existingEvent.date = first.date || first.start;
        existingEvent.start = first.start;
        existingEvent.end = first.end;
        if (startTime !== undefined) existingEvent.startTime = startTime;
        if (endTime !== undefined) existingEvent.endTime = endTime;
        // ✅ เดิมฟอร์ม "ลงตาราง" ไม่มีช่องทีมเลย — งานที่ยังไม่เคยมอบหมายทีมตอนสร้าง draft
        // จะไม่มีทางกำหนดได้จนกว่าจะไปแก้ไขแยกอีกที ตอนนี้เลือก/แก้ทีมได้พร้อมกันตอนลงตารางเลย
        if (team !== undefined) existingEvent.team = team;
        if (resPerson !== undefined) existingEvent.resPerson = resPerson;
        if (teamMembers !== undefined) existingEvent.teamMembers = teamMembers;
        // ✅ (11 ต.ค. 2569) ประวัติผู้ดำเนินการ "ส่งลงตาราง" + แจ้งหัวหน้าทีมที่ถูกมอบหมาย (ลิงก์ไปกดรับทราบ)
        stampSchedule(existingEvent, req, prevHead);
        await existingEvent.save();

        if (rest.length > 0) {
          const base = existingEvent.toObject();
          delete base._id;
          delete base.createdAt;
          delete base.updatedAt;
          delete base.__v;
          await Promise.all(
            rest.map((d) =>
              new CalendarEvent({
                ...base,
                date: d.date || d.start,
                start: d.start,
                end: d.end,
              }).save()
            )
          );
        }

        await syncGroupsOf([existingEvent]);
        return res.json({ event: await CalendarEvent.findById(existingEvent._id) });
      }

      existingEvent.unscheduled = false;
      existingEvent.scheduledAt = new Date(); // ✅ (11 ต.ค. 2569) งานที่เพิ่งลงตารางขึ้นบนสุดในหน้า "งานใหม่"
      existingEvent.plannedMonth = undefined;
      existingEvent.date = date;
      existingEvent.start = start || date;
      existingEvent.end = end || date;
      if (startTime !== undefined) existingEvent.startTime = startTime;
      if (endTime !== undefined) existingEvent.endTime = endTime;
      if (team !== undefined) existingEvent.team = team;
      if (resPerson !== undefined) existingEvent.resPerson = resPerson;
      if (teamMembers !== undefined) existingEvent.teamMembers = teamMembers;
      // ✅ ใช้ตอนแปลงสัญญาฉบับร่าง (ยังไม่มีครั้งไหนลงตารางเลย) ให้กลายเป็น "ครั้งที่ 1" จริง —
      // เดิม route นี้ไม่รับ time เลย เพราะฟอร์ม "ลงตาราง" ทั่วไปไม่เคยต้องกำหนดครั้งที่มาก่อน
      if (time !== undefined) {
        // ✅ เช็คซ้ำ — excludeId เป็นตัวมันเอง เพราะ draft ที่กำลังแปลงนี้อาจถือ "ครั้งที่" นี้อยู่แล้วตั้งแต่ตอนสร้าง
        const dupRound = await findDuplicateContractRound(existingEvent.contractGroupId, time, existingEvent._id);
        if (dupRound) {
          return res.status(409).json({ message: `${roundLabelOf(time, req.body)} ของสัญญานี้ถูกใช้ไปแล้ว กรุณาตรวจสอบ` });
        }
        existingEvent.time = time;
      }

      // ✅ (11 ต.ค. 2569) ประวัติผู้ดำเนินการ "ส่งลงตาราง" + แจ้งหัวหน้าทีมที่ถูกมอบหมาย (ลิงก์ไปกดรับทราบ)
      stampSchedule(existingEvent, req, prevHead);
      await existingEvent.save();
      // ✅ ครั้งที่ลงตารางเข้าสัญญาที่มีผู้รับผิดชอบแล้ว → ใช้ผู้รับผิดชอบเดียวกับภาพรวมงาน
      const synced = await syncGroupsOf([existingEvent]);
      // ✅ (15 ต.ค. 2569 ผู้ใช้: "ช่างกดเพิ่มงานได้ ขอเพิ่มลงตารางต้องไปขอลงงานแบบเดิม" → ส่งขออนุมัติ)
      //    ช่างขอลงตารางงานที่ตัวเองรับไว้ (ยังรออนุมัติ) → แจ้งผู้อนุมัติ ไปอนุมัติที่หน้าคำขอลงงาน
      if (existingEvent.approvalStatus === "pending" && !isAdminOrManager) {
        const who = [req.user?.fname, req.user?.lname].filter(Boolean).join(" ") || req.user?.username || "ช่าง";
        const day = existingEvent.start ? thaiDate(existingEvent.start) : "-";
        sendPushToRoles(SUPERVISOR_ROLES, {
          title: `📅 ${who} ขอลงตารางงาน — รออนุมัติ`,
          body: `${existingEvent.title || "งาน"} · ${existingEvent.site || existingEvent.company || "-"} · เข้างาน ${day}`,
          url: "/dispatch?tab=approvals",
          tag: `approval-draft-${existingEvent._id}`,
          renotify: true,
        }).catch((err) => console.error("❌ Push notify error (schedule-request):", err));
      }
      res.json({ event: synced ? await CalendarEvent.findById(existingEvent._id) : existingEvent });
    } catch (error) {
      console.error("❌ Error scheduling draft event:", error);
      res.status(500).send("Internal Server Error");
    }
  });

  // ✅ (15 ต.ค. 2569) บันทึกงาน (โน๊ต) → ทำเสร็จแล้ว / นำกลับมา ({ undo: true })
  router.put("/:id/note-done", verifyToken, async (req, res) => {
    try {
      const ev = await CalendarEvent.findById(req.params.id);
      if (!ev || !ev.intakeNote) return res.status(404).json({ message: "ไม่พบบันทึกงานนี้" });
      const isOwner = String(ev.userId) === String(req.userId);
      const isResp = ev.responsiblePersonId && String(ev.responsiblePersonId) === String(req.userId);
      if (!can(req.user, "editAnyJob") && !isOwner && !isResp) return res.status(403).json({ message: "คุณไม่มีสิทธิ์แก้ไขงานนี้" });
      const name = [req.user?.fname, req.user?.lname].filter(Boolean).join(" ") || req.user?.username || "ผู้ใช้";
      const undo = Boolean(req.body.undo);
      ev.noteDoneAt = undo ? null : new Date();
      ev.noteDoneBy = undo ? "" : name;
      ev.activityLog.push({
        userId: String(req.userId), userName: name, action: undo ? "note_reopened" : "note_done", timestamp: new Date(),
        detail: undo ? "นำบันทึกงานกลับมาทำต่อ" : `ทำเสร็จแล้ว${req.body.note ? ` · ${String(req.body.note).slice(0, 300)}` : ""}`,
      });
      await ev.save();
      res.json({ event: ev });
    } catch (err) {
      console.error("❌ note-done:", err);
      res.status(500).json({ message: "บันทึกไม่สำเร็จ" });
    }
  });

  // ✅ (15 ต.ค. 2569 ผู้ใช้: "ถ้าไม่มีเข้างาน เช่นส่งของ ขายของ ก็ไปขั้นตอนของส่งใบวางบิล โดยเอาบิลมาอัพโหลดลง")
  //    งานไม่ต้องเข้างาน → "ส่งมอบแล้ว": ปิดงานด้านปฏิบัติงาน (สถานะเสร็จสิ้น) ในวันที่ส่งมอบ
  //    ไม่ขึ้นปฏิทิน/งานช่าง (noVisit) แต่ขึ้นหน้าติดตามวางบิล → อัปโหลดใบวางบิล → ตามรับเงินต่อ
  router.put("/:id/deliver", verifyToken, async (req, res) => {
    try {
      const ev = await CalendarEvent.findById(req.params.id);
      if (!ev) return res.status(404).json({ message: "ไม่พบงานนี้" });
      if (!ev.unscheduled || !ev.intakeAt) return res.status(400).json({ message: "งานนี้ไม่ได้อยู่ในขั้นรอส่งมอบ" });
      if (ev.cancelledAt) return res.status(400).json({ message: "งานนี้ถูกยกเลิกแล้ว — นำกลับมาก่อน" });
      const isOwner = String(ev.userId) === String(req.userId);
      if (!can(req.user, "editAnyJob") && !isOwner) return res.status(403).json({ message: "คุณไม่มีสิทธิ์แก้ไขงานนี้" });

      const day = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body.date || "")) ? req.body.date : new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
      const start = new Date(`${day}T00:00:00+07:00`);
      const at = new Date();
      const name = [req.user?.fname, req.user?.lname].filter(Boolean).join(" ") || req.user?.username || "ผู้ใช้";
      Object.assign(ev, {
        noVisit: true, unscheduled: false, allDay: true, date: start, start, end: new Date(start.getTime() + 86400000),
        deliveredAt: start, scheduledAt: at,
        status: "ดำเนินการเสร็จสิ้น", manualStatus: true, closeApprovedAt: at,
      });
      // ✅ (19 ต.ค. 2569 ผู้ใช้: "การส่งของให้ดูด้วยว่าต้องวางบิลไหม ให้เลือกก่อน · ถ้าไม่มีอะไร สถานะคือเสร็จสิ้น")
      //    noBilling = ไม่ต้องวางบิล → จบงานเลย (invoiceApplicable = false) · ไม่ส่ง = ต้องวางบิล (ค่าเดิม)
      if (req.body.noBilling === true) ev.invoiceApplicable = false;
      else if (req.body.noBilling === false) ev.invoiceApplicable = true;
      ev.activityLog.push({
        userId: String(req.userId), userName: name, action: "delivered", timestamp: at,
        detail: `ส่งของแล้ว (ไม่ต้องเข้างาน) ${thaiDate(start)}${req.body.noBilling === true ? " · ไม่ต้องวางบิล" : ""}${req.body.note ? ` · ${String(req.body.note).slice(0, 300)}` : ""}`,
      });
      await ev.save();
      res.json({ event: ev });
    } catch (err) {
      console.error("❌ deliver:", err);
      res.status(500).json({ message: "บันทึกส่งมอบไม่สำเร็จ" });
    }
  });

  // ✅ แก้ไขข้อมูลงานวางแผนล่วงหน้า (ยังไม่ลงตาราง) — ทำเฉพาะฟิลด์ของ draft เท่านั้น (ไม่มีวันที่)
  // แยกจาก PUT /:id (แก้ไขงานที่ลงตารางแล้ว) ที่มี logic แจ้งเตือน/เงื่อนไขซับซ้อนกว่ามาก
  router.put("/:id/draft", verifyToken, async (req, res) => {
    try {
      const { id } = req.params;
      const existingEvent = await CalendarEvent.findById(id);
      if (!existingEvent) return res.status(404).json({ message: "ไม่พบงานนี้" });
      if (!existingEvent.unscheduled) {
        return res.status(400).json({ message: "งานนี้ถูกลงตารางไปแล้ว ให้แก้ไขผ่านหน้าปฏิทินปกติ" });
      }

      const isAdminOrManager = can(req.user, "editAnyJob");
      const isOwner = existingEvent.userId.toString() === req.userId.toString();
      if (!isAdminOrManager && !isOwner) {
        return res.status(403).json({ message: "คุณไม่มีสิทธิ์แก้ไขงานนี้" });
      }

      const { company, site, title, system, time, team, resPerson, plannedMonth, description } = req.body;
      // ✅ (15 ต.ค. 2569) งานรับเข้าแบบบันทึกงาน/ส่งของ ไม่บังคับช่องเดียวกับงานเข้างาน (ตรงกับ POST /draft)
      const nextNote = req.body.intakeNote !== undefined ? Boolean(req.body.intakeNote) : existingEvent.intakeNote;
      const nextNoVisit = req.body.noVisit !== undefined ? Boolean(req.body.noVisit) : existingEvent.noVisit;
      const intakeNoteEdit = Boolean(existingEvent.intakeAt && nextNote);
      const intakeDeliveryEdit = Boolean(existingEvent.intakeAt && nextNoVisit && !nextNote);
      if (intakeNoteEdit && !String(description || "").trim()) {
        return res.status(400).json({ message: "กรุณาระบุรายละเอียดงานที่ต้องทำ" });
      }
      if (!intakeNoteEdit && (!site || (!title && !intakeDeliveryEdit) || (!system && !intakeDeliveryEdit))) {
        return res.status(400).json({ message: "กรุณาระบุชื่อโครงการ/ประเภทงาน/ระบบงาน" });
      }
      if (!plannedMonth) {
        return res.status(400).json({ message: "กรุณาระบุเดือนที่ตั้งใจจะทำงานนี้" });
      }

      existingEvent.company = company;
      existingEvent.site = site || (intakeNoteEdit ? "-" : site);
      existingEvent.title = title || (intakeNoteEdit ? "บันทึกงาน" : intakeDeliveryEdit ? "ส่งของ / ขายของ" : title);
      existingEvent.system = system;
      existingEvent.time = time;
      existingEvent.team = team;
      existingEvent.resPerson = resPerson || undefined;
      existingEvent.plannedMonth = plannedMonth;
      existingEvent.description = description;
      if (req.body.contactName !== undefined) existingEvent.contactName = String(req.body.contactName || "").trim();
      if (req.body.contactTel !== undefined) existingEvent.contactTel = String(req.body.contactTel || "").trim();
      Object.assign(existingEvent, pickJobInfo(req.body));
      if (existingEvent.intakeAt) Object.assign(existingEvent, pickIntakeInfo(req.body));

      // ✅ แก้ไขแผนงานที่ถูกปฏิเสธไปแล้วถือเป็นการส่งขออนุมัติใหม่อัตโนมัติ — route นี้เขียนฟิลด์เนื้อหา
      // งานทุกช่องอยู่แล้วทุกครั้งที่เรียก (ไม่มีการแก้ไขบางส่วน) จึงถือว่าทุกครั้งที่เจ้าของ/ผู้ถูกมอบหมาย
      // (ไม่ใช่แอดมิน/manager) บันทึกสำเร็จคือ "แก้ไขแล้วส่งใหม่" เทียบ pattern เดียวกับ PUT /:id
      let resubmitted = false;
      if (existingEvent.approvalStatus === "rejected" && !isAdminOrManager) {
        existingEvent.approvalStatus = "pending";
        existingEvent.approvalRequestedAt = new Date();
        existingEvent.approvalRequestedBy = [req.user?.fname, req.user?.lname].filter(Boolean).join(" ") || req.user?.username || "ผู้ดูแลระบบ";
        existingEvent.approvalRequestedByUserId = req.userId;
        existingEvent.approvalDecidedAt = null;
        existingEvent.approvalDecidedBy = "";
        resubmitted = true;
      }

      await existingEvent.save();

      if (resubmitted) {
        sendPushToRoles(SUPERVISOR_ROLES, {
          title: `🔄 ${existingEvent.approvalRequestedBy} แก้ไขแผนงานที่ถูกตีกลับ ส่งขออนุมัติใหม่`,
          body: `${existingEvent.title || "งาน"} · ${existingEvent.company || "-"}${existingEvent.site ? " - " + existingEvent.site : ""}`,
          // ⚠️ เหมือน POST /draft: ฉบับร่างของ "สัญญา" ไม่โผล่ในแผงงานล่วงหน้าของปฏิทินแล้ว (ดู
          // visibleDrafts) ลิงก์ ?draft= จะพาไปหน้าที่ไม่มีการ์ดนี้อยู่ ต้องส่งไปหน้า "ภาพรวมงาน" แทน —
          // และ plannedMonth ว่างได้แล้ว (สัญญาเปล่า) จึงต้องไม่ต่อท้าย URL เป็น "month=undefined"
          url: existingEvent.contractGroupId
            ? "/contracts"
            : `/event?draft=${existingEvent._id}${existingEvent.plannedMonth ? `&month=${existingEvent.plannedMonth}` : ""}`,
          tag: `approval-resubmit-draft-${existingEvent._id}`,
          renotify: true,
        }).catch((err) => console.error("❌ Push notify error (approval-resubmit-draft):", err));
      }

      res.json({ event: existingEvent });
    } catch (error) {
      console.error("❌ Error updating draft event:", error);
      res.status(500).send("Internal Server Error");
    }
  });

  // ✅ ย้ายงานที่ลงตารางไปแล้วกลับไปเป็น "วางแผนล่วงหน้า" (unscheduled) — ใช้ตอนอยากเอาวันที่ออก
  // กลับไปอยู่ในแผงงานล่วงหน้าเหมือนเดิม โดยไม่ต้องลบทิ้งทั้งงาน (ปุ่ม "ย้ายไปแผนล่วงหน้า" ใน
  // EditEvent.js และตอนลากงานจากปฏิทินไปวางบนแผงงานล่วงหน้า)
  /**
   * ✅ (26 ต.ค. 2569 ผู้ใช้: "ลงงานในหน้างานเข้า รับงาน แต่ช่างขอลงงานมาใหม่ โดยที่เนื้องานมาซ้ำกับที่บันทึกไว้
   *    ... มีปุ่มลงตารางเสร็จสิ้น แล้วเลือกอิงงานในตาราง ... เชื่อมต่อข้อมูลกันได้สมบูรณ์")
   *    งานรับเข้า (รอลงตาราง) ที่มีงานเดียวกันอยู่ในตารางแล้ว → "อิงงานในตาราง":
   *    ข้อมูลรับงาน (ที่มา · เอกสาร · ผู้ติดต่อ · รายละเอียด · ผู้รับผิดชอบ · ใบเสนอราคา) + ไฟล์ + คอมเมนต์ + ประวัติ
   *    ย้ายไปไว้ที่งานในตาราง (เติมเฉพาะช่องที่ยังว่าง ไม่ทับของเดิม) · ใบแจ้งงานที่ผูกใบรับงานย้ายตาม · ลบใบรับงานซ้ำทิ้ง
   *    → หน้ารับงานติดตามงานในตารางแทน (ขั้นตอนจริงต่อจนปิดงาน) ไม่มีงานซ้ำสองใบ
   * body: { targetId } — วันใดก็ได้ของงานในตาราง (งานหลายวัน = เติมข้อมูลระดับงานให้ทุกวัน)
   */
  router.post("/:id/link-intake", verifyToken, async (req, res) => {
    try {
      if (!can(req.user, "editAnyJob")) return res.status(403).json({ message: "อิงงานในตารางได้เฉพาะแอดมิน/ผู้จัดการ" });
      const draft = await CalendarEvent.findById(req.params.id);
      if (!draft) return res.status(404).json({ message: "ไม่พบงานรับเข้านี้" });
      if (!draft.unscheduled || !draft.intakeAt || draft.intakeNote || draft.noVisit) {
        return res.status(400).json({ message: "อิงได้เฉพาะงานรับเข้าที่ยังรอลงตาราง" });
      }
      if (draft.cancelledAt) return res.status(400).json({ message: "งานนี้ถูกยกเลิกแล้ว — นำกลับมาก่อน" });
      const target = req.body?.targetId ? await CalendarEvent.findById(req.body.targetId) : null;
      if (!target || target.unscheduled) return res.status(400).json({ message: "เลือกงานที่อยู่ในตารางแล้ว" });
      if (target.cancelledAt) return res.status(400).json({ message: "งานที่เลือกถูกยกเลิกแล้ว" });
      if (String(target._id) === String(draft._id)) return res.status(400).json({ message: "เลือกงานอื่น" });

      const now = new Date();
      const by = [req.user?.fname, req.user?.lname].filter(Boolean).join(" ") || req.user?.username || "ผู้ใช้";
      const groupIds = target.jobGroupId
        ? (await CalendarEvent.find({ jobGroupId: target.jobGroupId }).select("_id").lean()).map((g) => g._id)
        : [target._id];
      const blank = (v) => v === undefined || v === null || v === "" || v === "-";
      const job = {};
      if (!target.intakeAt) Object.assign(job, { intakeAt: draft.intakeAt, intakeBy: draft.intakeBy || "" });
      // ที่มาของงาน: งานที่ช่างลงตรง/ลงจากคำขอ (calendar/dispatch) → ใช้แผนกต้นทางจริงจากใบรับงาน
      const AUTO_SRC = ["", "calendar", "dispatch"];
      if (AUTO_SRC.includes(target.intakeSource || "") && !AUTO_SRC.includes(draft.intakeSource || "")) job.intakeSource = draft.intakeSource;
      ["intakeDocType", "intakeDocNo", "dispatchNo", "contactName", "contactTel", "description", "equipment", "infoPendingNote",
        "responsiblePerson", "responsiblePersonId", "customerId"].forEach((k) => {
        if (blank(target[k]) && !blank(draft[k])) job[k] = draft[k];
      });
      if (draft.priority === "urgent" && target.priority !== "urgent") job.priority = "urgent";
      if (!target.dueDate && draft.dueDate) job.dueDate = draft.dueDate;
      if (target.jobValue == null && draft.jobValue != null) job.jobValue = draft.jobValue;
      // ใบเสนอราคาที่ติดตามอยู่บนใบรับงาน → ย้ายทั้งชุด (งานในตารางยังไม่มีการติดตาม)
      if (draft.quotationStatus && !target.quotationStatus) {
        ["quotationStatus", "quotationSentAt", "quotationAmount", "quotationNo", "quotationDate", "quotationValidUntil", "quotationVatIncluded",
          "quotationContact", "quotationNextFollowUpAt", "quotationApplicable", "quotationRevision", "quotationRevisions", "quotationAiFilled",
          "quotationDecisionAt", "quotationDecisionBy", "quotationDecisionNote", "quotationPoNo", "quotationDecisionRequest",
          "quotationApprovedNos", "quotationApprovedAmount"].forEach((k) => {
          if (draft[k] !== undefined) job[k] = draft[k];
        });
      }
      const link = { draftId: String(draft._id), jobNo: draft.jobNo || "", title: draft.title || "", intakeBy: draft.intakeBy || "", at: now, by };
      await CalendarEvent.updateMany({ _id: { $in: groupIds } }, { ...(Object.keys(job).length ? { $set: job } : {}), $push: { intakeLinks: link } });

      // ไฟล์ · คอมเมนต์ · ประวัติ ของใบรับงาน → ไปอยู่ที่งานในตาราง (วันที่เลือก) · ไฟล์ซ้ำ (URL เดียวกัน) ไม่เพิ่มซ้ำ
      const plain = (x) => (x?.toObject ? x.toObject() : x);
      const $push = {};
      ["sitePhotoFiles", "quotationFiles", "reportFiles", "invoiceFiles", "completionFiles", "quotationResultFiles"].forEach((k) => {
        const have = new Set((target[k] || []).map((f) => f.fileUrl));
        const add = (draft[k] || []).map(plain).filter((f) => f?.fileUrl && !have.has(f.fileUrl));
        if (add.length) $push[k] = { $each: add };
      });
      if ((draft.comments || []).length) $push.comments = { $each: draft.comments.map(plain) };
      if (draft.quotationStatus && !target.quotationStatus && (draft.quotationFollowUps || []).length) {
        $push.quotationFollowUps = { $each: draft.quotationFollowUps.map(plain) };
      }
      const tag = draft.jobNo ? `ใบรับงาน ${draft.jobNo}` : "ใบรับงาน";
      $push.activityLog = {
        $each: [
          ...(draft.activityLog || []).map(plain).map((l) => ({ ...l, _id: undefined, detail: `[${tag}] ${l.detail || l.action || ""}` })),
          {
            userId: String(req.userId), userName: by, action: "intake_linked", timestamp: now,
            detail: `อิงงานรับเข้า${draft.jobNo ? ` ${draft.jobNo}` : ""}${draft.intakeBy ? ` (รับงานโดย ${draft.intakeBy})` : ""} เข้ากับงานนี้ — รวมข้อมูลรับงาน/ไฟล์ไว้ที่งานนี้ · ลบใบรับงานซ้ำแล้ว`,
          },
        ],
      };
      await CalendarEvent.updateOne({ _id: target._id }, { $push });

      // ใบแจ้งงานที่เคยผูกใบรับงาน → ผูกงานในตารางแทน แล้วลบใบรับงานซ้ำ
      await require("../../models/Dispatch").updateMany({ eventId: draft._id }, { $set: { eventId: target._id } });
      await CalendarEvent.deleteOne({ _id: draft._id });

      // แจ้งคนที่เกี่ยวข้อง (ไม่แจ้งตัวเอง): คนที่ลงตาราง/หัวหน้าทีม · คนที่รับงานไว้
      const day = target.start ? thaiDate(target.start) : "-";
      const where = [target.title, target.site && target.site !== "-" ? target.site : target.company].filter(Boolean).join(" — ");
      const me = String(req.userId);
      const techIds = [target.userId, target.resPerson].filter((u) => u && String(u) !== me).map(String);
      const intakeIds = [draft.userId].filter((u) => u && String(u) !== me && !techIds.includes(String(u))).map(String);
      Promise.all([
        techIds.length ? sendPushToUsers(techIds, {
          title: `🔗 งานของคุณถูกอิงกับงานรับเข้า${draft.jobNo ? ` ${draft.jobNo}` : ""}`,
          body: `${where} · เข้างาน ${day}\nข้อมูลรับงาน/เอกสารจากออฟฟิศรวมไว้ที่งานนี้แล้ว · โดย ${by}`,
          url: `/operation/${target._id}`, tag: `intake-link-${target._id}`,
        }) : null,
        intakeIds.length ? sendPushToUsers(intakeIds, {
          title: `🔗 งานที่คุณรับไว้ลงตารางแล้ว${draft.jobNo ? ` · ${draft.jobNo}` : ""}`,
          body: `${where} · เข้างาน ${day}${target.jobNo ? ` · ${target.jobNo}` : ""}\nอิงกับงานที่ช่างลงตารางไว้ · โดย ${by}`,
          url: "/jobs/intake", tag: `intake-link-${target._id}`,
        }) : null,
      ]).catch((err) => console.error("❌ Push notify error (intake-link):", err?.message));

      res.json({ event: await CalendarEvent.findById(target._id).lean() });
    } catch (error) {
      console.error("❌ Error linking intake to event:", error);
      res.status(500).json({ message: "อิงงานไม่สำเร็จ" });
    }
  });

  router.put("/:id/unschedule", verifyToken, async (req, res) => {
    try {
      const { id } = req.params;
      const existingEvent = await CalendarEvent.findById(id);
      if (!existingEvent) return res.status(404).json({ message: "ไม่พบงานนี้" });
      if (existingEvent.unscheduled) {
        return res.status(400).json({ message: "งานนี้เป็นงานวางแผนล่วงหน้าอยู่แล้ว" });
      }

      const isAdminOrManager = can(req.user, "editAnyJob");
      const isOwner = existingEvent.userId.toString() === req.userId.toString();
      if (!isAdminOrManager && !isOwner) {
        return res.status(403).json({ message: "คุณไม่มีสิทธิ์แก้ไขงานนี้" });
      }
      // ❌ งานที่ยังรออนุมัติ ช่างทำอะไรไม่ได้เลย (เทียบ pattern เดียวกับ PUT /:id) — เปิดดูได้อย่างเดียว
      if ((existingEvent.approvalStatus || "approved") === "pending" && !isAdminOrManager) {
        return res.status(403).json({ message: "งานนี้ยังไม่ได้รับการอนุมัติ ดูข้อมูลได้อย่างเดียว แก้ไขไม่ได้จนกว่าจะอนุมัติหรือไม่อนุมัติก่อน" });
      }
      // ❌ งานที่ปิดแล้ว (ดำเนินการเสร็จสิ้น) ห้ามย้ายกลับไปแผนล่วงหน้าเด็ดขาด ไม่มีข้อยกเว้นแม้แต่ admin/
      // manager — ต่างจากจุดล็อกอื่นๆ ในไฟล์นี้ (แก้ไข/อัปโหลดไฟล์/ลบไฟล์) ที่ยกเว้นให้ admin/manager
      // เพราะจุดเหล่านั้นแก้ไข "ข้อมูลของงานเดิม" เท่านั้น แต่ unschedule ไปเคลียร์ date/start/end ทิ้ง
      // (ดูด้านล่าง) โดยไม่แตะ status เลย ทำให้เกิดสถานะขัดแย้งกันเอง: "แผนงานล่วงหน้า" ที่ status ยังเป็น
      // "ดำเนินการเสร็จสิ้น" อยู่ ซึ่งไม่มีเหตุผลใดที่ควรเกิดขึ้นได้จริง จึงต้องปิดเด็ดขาด ไม่ใช่แค่จำกัดสิทธิ์
      // ✅ เพิ่ม "ยืนยันแล้ว"/"กำลังดำเนินการ" ตามที่ผู้ใช้ขอ — สองสถานะนี้แปลว่างานถูกนัดหมาย/เริ่มลงมือ
      // ไปแล้วจริง การดึงกลับไปเป็นแผนล่วงหน้าที่ไม่มีวันที่ ทำให้ประวัติงานขัดแย้งกันเองแบบเดียวกัน
      // ⚠️ ต้องเช็คที่ backend ด้วย ไม่ใช่แค่ซ่อนปุ่ม/กันการลากที่หน้าจอ — ทั้งสองทางนั้นเลี่ยงได้ด้วยการ
      // ยิง API ตรง จุดนี้คือด่านสุดท้ายที่เลี่ยงไม่ได้จริง
      const UNSCHEDULE_BLOCKED_STATUSES = ["ดำเนินการเสร็จสิ้น", "ยืนยันแล้ว", "กำลังดำเนินการ"];
      if (UNSCHEDULE_BLOCKED_STATUSES.includes(existingEvent.status)) {
        return res.status(403).json({
          message: `งานสถานะ "${existingEvent.status}" ไม่สามารถย้ายกลับไปแผนล่วงหน้าได้`,
        });
      }

      existingEvent.unscheduled = true;
      existingEvent.plannedMonth = req.body.plannedMonth || moment(existingEvent.start || existingEvent.date).format("YYYY-MM");
      existingEvent.date = undefined;
      existingEvent.start = undefined;
      existingEvent.end = undefined;

      await existingEvent.save();
      res.json({ event: existingEvent });
    } catch (error) {
      console.error("❌ Error unscheduling event:", error);
      res.status(500).send("Internal Server Error");
    }
  });
};

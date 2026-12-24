/**
 * Service Report ที่ช่างส่งเข้ามา — หน้า "ตรวจใบงาน" (24 ธ.ค. 2569)
 *   GET /report-inbox        รายการรายงาน (1 งาน = 1 แถว) + ผลที่ช่างบอกตอนออกงาน + สรุป AI ที่อ่านไว้แล้ว
 *   PUT /:id/report-review   ตัดสิน: ต้องติดตามต่อ (เหตุผล · วันนัด) / ไม่ต้องติดตามแล้ว — ใช้กับทุกวันของงาน
 * ⚠️ ไม่เรียก AI และไม่ปิดงานที่นี่ — ปิดงานใช้ PUT /:id ตัวเดิม (แจ้งเตือน/เริ่มนับใบเสนอราคา ทำงานครบ)
 */
const { CalendarEvent, verifyToken, can, sendPushToUsers, isJobParticipant, withDepartmentScope } = require("./shared");
const { isResponsibleSlot } = require("../../utils/personMatch");
const { findEvents } = require("../../services/eventOpCache");
const RI = require("../../services/reportInbox");

const SELECT = "jobGroupId jobNo title system site company status start end allDay startTime endTime team teamMembers resPerson userId responsiblePerson responsiblePersonId "
  + "contactName contactTel time visitCount intervalMonths contractYears contractGroupId contractNo department approvalStatus unscheduled cancelledAt "
  + "reportFiles reportReview serviceReportAi closeRequested closeRequestedAt closeRequestedBy closeRequestedByUserId closeApprovedAt closeApprovedBy closeRejectReason "
  // เอกสารที่ยังไม่ครบ (เตือนก่อนปิดงาน) + สถานะใบเสนอราคา/วางบิลของงาน
  + "quotationFiles quotationApplicable quotationStatus quotationNo quotationAmount quotationSentAt quotationFollowUps quotationNextFollowUpAt quotationDecisionAt quotationRevisions quotationRevision quotationLinked quotationCancel salesDocLinks "
  + "invoiceFiles invoiceApplicable completionFiles completionApplicable documentSentReport billing createdAt";

const personName = (u) => [u?.fname, u?.lname].filter(Boolean).join(" ") || u?.username || "ผู้ใช้";
const canDecideAll = (u) => can(u, "assignDispatch") || can(u, "editAnyJob") || can(u, "approveJobs");

module.exports = (router) => {
  // ⚠️ ต้องอยู่ก่อน core ("/:id") — ดู index.js
  router.get("/report-inbox", verifyToken, async (req, res) => {
    try {
      const rows = await findEvents(
        withDepartmentScope({ "reportFiles.0": { $exists: true }, cancelledAt: null, unscheduled: { $ne: true } }, req),
        { select: SELECT, sort: { start: -1 } },
      );
      // วันอื่นของงานเดียวกันที่ไม่มีไฟล์ (วันนัดเข้าซ้ำ) ต้องมาด้วย — ใช้บอกว่า "นัดเข้าต่อแล้ว"
      const ids = new Set(rows.map((r) => String(r._id)));
      const groups = [...new Set(rows.map((r) => r.jobGroupId).filter(Boolean))];
      const siblings = groups.length ? (await findEvents({ jobGroupId: { $in: groups }, cancelledAt: null }, { select: SELECT })).filter((r) => !ids.has(String(r._id))) : [];

      const seeAll = can(req.user, "viewAllJobs") || canDecideAll(req.user);
      const jobs = [...RI.groupJobs([...rows, ...siblings])]
        .filter(([, ss]) => RI.keepInInbox(ss) && (seeAll || ss.some((s) => isJobParticipant(s, req.userId, req.user.fname))));

      const Attendance = require("../../models/Attendance");
      const ServiceReportSummary = require("../../models/ServiceReportSummary");
      const eventIds = jobs.flatMap(([, ss]) => ss.map((s) => s._id));
      const [visits, summaries] = await Promise.all([
        Attendance.find({ eventId: { $in: eventIds }, "checkOut.at": { $type: "date" } })
          .select("eventId userName checkOut.at checkOut.result checkOut.summary checkOut.issues checkOut.solution checkOut.partsNeeded").lean(),
        ServiceReportSummary.find({ jobKey: { $in: jobs.map(([k]) => k) } })
          .select("jobKey status scannedAt files.fileUrl data.summary data.issueSummary data.issues").lean(),
      ]);
      const byEvent = new Map();
      visits.forEach((v) => { const k = String(v.eventId); if (!byEvent.has(k)) byEvent.set(k, []); byEvent.get(k).push(v); });
      const aiOf = new Map(summaries.map((s) => [s.jobKey, s]));

      res.json({
        aiEnabled: require("../../services/InvoiceScan").isEnabled(),
        items: jobs.map(([key, ss]) => ({
          key,
          sessions: ss.sort((a, b) => new Date(a.start) - new Date(b.start)),
          checkout: RI.latestCheckout(ss, byEvent),
          ai: RI.briefSummary(aiOf.get(key)),
          canDecide: canDecideAll(req.user) || ss.some((s) => isResponsibleSlot(s, req.userId, req.user.fname)),
        })),
      });
    } catch (err) {
      console.error("❌ report-inbox:", err);
      res.status(500).json({ message: "โหลด Service Report ไม่สำเร็จ" });
    }
  });

  router.put("/:id/report-review", verifyToken, async (req, res) => {
    try {
      const ev = await CalendarEvent.findById(req.params.id).select("_id jobGroupId jobNo title site company responsiblePerson responsiblePersonId reportReview").lean();
      if (!ev) return res.status(404).json({ message: "ไม่พบงาน" });
      if (!canDecideAll(req.user) && !isResponsibleSlot(ev, req.userId, req.user.fname)) {
        return res.status(403).json({ message: "เปลี่ยนสถานะได้เฉพาะผู้จัดคิว ผู้อนุมัติปิดงาน หรือผู้รับผิดชอบงานนี้" });
      }
      const { review, error } = RI.parseReview(req.body);
      if (error) return res.status(400).json({ message: error });
      const uid = String(req.userId);
      const name = personName(req.user);
      const filter = ev.jobGroupId ? { jobGroupId: ev.jobGroupId } : { _id: ev._id };
      if (!review) {
        await CalendarEvent.updateMany(filter, {
          $unset: { reportReview: 1 },
          $push: { activityLog: { userId: uid, userName: name, action: "report_review", timestamp: new Date(), detail: "ย้าย Service Report กลับไปรอตรวจ" } },
        });
        return res.json({ review: null });
      }
      Object.assign(review, { by: name, byUserId: uid, at: new Date() });
      const dayText = review.nextAt ? review.nextAt.toLocaleDateString("th-TH", { timeZone: "Asia/Bangkok", day: "numeric", month: "short", year: "2-digit" }) : "";
      const detail = review.state === "done"
        ? `ตรวจ Service Report แล้ว: ไม่ต้องติดตามต่อ${review.note ? ` — ${review.note}` : ""}`
        : `ตรวจ Service Report แล้ว: ติดตามต่อ · ${RI.REASONS[review.reason]}${review.note ? ` — ${review.note}` : ""} · นัดติดตาม ${dayText}`;
      await CalendarEvent.updateMany(filter, {
        $set: { reportReview: review },
        $push: { activityLog: { userId: uid, userName: name, action: "report_review", timestamp: new Date(), detail } },
      });
      // ตั้งเรื่องให้ติดตาม → บอกผู้รับผิดชอบงาน (ถ้าไม่ใช่คนตั้งเอง)
      const owner = String(ev.responsiblePersonId || "");
      if (review.state === "follow" && owner && owner !== uid) {
        sendPushToUsers(owner, {
          title: `📌 งานนี้ต้องติดตามต่อ — ${RI.REASONS[review.reason]}`,
          body: `${ev.title || "งาน"} · ${ev.site || ev.company || "-"}${ev.jobNo ? ` (${ev.jobNo})` : ""} · นัดติดตาม ${dayText}${review.note ? `\n${review.note.slice(0, 120)}` : ""}`,
          url: "/service-reports",
          tag: `report-follow-${ev.jobGroupId || ev._id}`,
        }).catch((e) => console.error("❌ push report-review:", e.message));
      }
      res.json({ review });
    } catch (err) {
      console.error("❌ report-review:", err);
      res.status(500).json({ message: "บันทึกสถานะไม่สำเร็จ" });
    }
  });
};

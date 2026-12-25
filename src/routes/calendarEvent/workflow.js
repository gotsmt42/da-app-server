/**
 * การเปลี่ยนสถานะเชิงกระบวนการ — ติดตามใบเสนอราคา จัดหมวดงาน อนุมัติปิดงาน
 *
 * แยกออกมาจาก routes/calendarEvent.js เดิมที่ยาว 2,708 บรรทัดในไฟล์เดียว (29 route)
 * ⚠️ ลำดับการประกาศ route ภายในไฟล์นี้ = ลำดับเดิม ห้ามสลับ (ดูเหตุผลที่ index.js)
 */
const {
  CalendarEvent,
  verifyToken,
  can,
  upload,
  cloudinary,
  streamifier,
  sendPushToUsers,
  sendPushToRoles,
  SUPERVISOR_ROLES,
  isJobParticipant,
  departmentOf,
  DEPARTMENT,
} = require("./shared");

const FOLLOWUP_CHANNELS = ["phone", "line", "email", "visit", "other"];
/** "YYYY-MM-DD" → เที่ยงวัน UTC (กันวันเลื่อนข้ามโซนเวลา) · withTime = รับ ISO เต็มด้วย · ว่าง/ผิด = null */
const parseDay = (v, withTime = false) => {
  const s = String(v ?? "").trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return new Date(`${s}T12:00:00.000Z`);
  if (!withTime) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
};

// ผู้อนุมัติผล = ระดับที่มีสิทธิ์ editFinance (ตั้งในตารางสิทธิ์) · ไม่มีการตั้ง = หัวหน้า/ผู้จัดการ
const financeRanks = () => require("../../config/roles").effectiveCapabilities().editFinance || SUPERVISOR_ROLES;

module.exports = (router) => {
  // ✅ บันทึกการติดตามลูกค้าเรื่องใบเสนอราคาแบบเป็นครั้งๆ (ครั้งที่ 1, 2, 3...) พร้อมหลักฐานแนบได้ถ้ามี
  // (หน้า /quotations) — ผู้ใช้ต้องการให้เป็นสิทธิ์ของ "ผู้รับผิดชอบ" (responsiblePerson) โดยเฉพาะ ไม่ใช่
  // "ทีมที่เข้างาน" (team) เหมือนเดิมอีกต่อไป (หัวหน้าทีมเข้างานไม่มีสิทธิ์จัดการส่วนนี้แล้ว) — เจ้าของ
  // (คนสร้างงาน)/ผู้รับผิดชอบ/admin/manager จัดการได้ — ใช้ effectiveResponsiblePerson (fallback ไปที่
  // team/resPerson เฉพาะงานที่ยังไม่เคยตั้งค่าผู้รับผิดชอบแยกไว้เลย กันงานเก่าพังกะทันหัน)
  router.put("/:id/quotation-followup", verifyToken, upload.single("file"), async (req, res) => {
    try {
      const { id } = req.params;
      const userId = req.userId;
      const { note } = req.body;

      const existingEvent = await CalendarEvent.findById(id);
      if (!existingEvent) {
        return res.status(404).json({ message: "ไม่พบงานนี้" });
      }

      // ⚠️ BUG ที่แก้: เดิมเช็คแค่ req.user.role !== "admin" (ไม่รวม manager เหมือนทุกจุดอื่น) และเดิม
      // เช็คแค่ team/resPerson (ทีมที่เข้างาน) ไม่ใช่ผู้รับผิดชอบ — เปลี่ยนมาเช็คผู้รับผิดชอบแทนตามที่ขอ
      // ✅ ขยายให้ "หัวหน้าทีมที่เข้างาน" และ "ลูกทีม" บันทึกการติดตามใบเสนอราคาของงานตัวเองได้ด้วย
      // (ตามที่ผู้ใช้ระบุสำหรับหน้า /finance) — เดิมรับแค่เจ้าของงานกับผู้รับผิดชอบ ทำให้ช่างที่ไปหน้างาน
      // และคุยกับลูกค้าเองบันทึกความคืบหน้าไม่ได้ ต้องฝากคนอื่นบันทึกให้ทุกครั้ง
      const isAdminOrManager = can(req.user, "editFinance");
      if (!isAdminOrManager && !isJobParticipant(existingEvent, userId, req.user.fname)) {
        return res.status(403).json({ message: "บันทึกการติดตามได้เฉพาะงานที่คุณเกี่ยวข้องเท่านั้น" });
      }

      if (!note || !note.trim()) {
        return res.status(400).json({ message: "กรุณากรอกรายละเอียดการติดตาม" });
      }
      const channel = FOLLOWUP_CHANNELS.includes(req.body.channel) ? req.body.channel : "";
      const nextAt = parseDay(req.body.nextFollowUpAt);

      const rev = Number(existingEvent.quotationRevision) || 0;
      const followUp = {
        attemptNumber: (existingEvent.quotationFollowUps || []).filter((f) => (Number(f.revision) || 0) === rev).length + 1,
        revision: rev,
        note: note.trim(),
        channel,
        contactedAt: new Date(),
        userId,
        userName: [req.user.fname, req.user.lname].filter(Boolean).join(" ") || req.user.username,
      };

      // ✅ แนบหลักฐานได้ถ้ามี (ไม่บังคับ) — อัพโหลดขึ้น Cloudinary รูปแบบเดียวกับ PUT /upload/:id
      // เติม timestamp นำหน้าชื่อไฟล์กันไฟล์ชื่อซ้ำกันข้ามแต่ละครั้งทับกันเอง (ต่างจาก /upload/:id ที่
      // ตั้งใจให้ overwrite ไฟล์ประเภทเดิม แต่หลักฐานแต่ละครั้งของการติดตามต้องแยกจากกันชัดเจน)
      if (req.file) {
        const originalName = Buffer.from(req.file.originalname, "latin1").toString("utf8");
        const sanitizedName = originalName.replace(/[^\w\-.]/g, "_");
        const result = await new Promise((resolve, reject) => {
          const stream = cloudinary.uploader.upload_stream(
            {
              resource_type: "raw",
              folder: `events/${id}/quotation-followups`,
              public_id: `${Date.now()}_${sanitizedName}`,
              use_filename: false,
              unique_filename: false,
              overwrite: true,
            },
            (error, result) => (error ? reject(error) : resolve(result)),
          );
          streamifier.createReadStream(req.file.buffer).pipe(stream);
        });
        followUp.evidenceFileName = originalName;
        followUp.evidenceFileUrl = result.secure_url;
        followUp.evidenceFileType = req.file.mimetype;
      }

      const logEntry = {
        action: "quotation_followup",
        detail: `บันทึกการติดตามครั้งที่ ${followUp.attemptNumber}${rev ? ` (ฉบับแก้ไข Rev.${rev})` : ""}`,
        userId,
        userName: followUp.userName,
        timestamp: followUp.contactedAt,
      };

      const updatedEvent = await CalendarEvent.findByIdAndUpdate(
        id,
        // ✅ นัดติดตามครั้งถัดไป — ไม่ระบุ = ล้างทิ้ง (กลับไปใช้เกณฑ์ 7 วันหลังติดต่อล่าสุด)
        { $push: { quotationFollowUps: followUp, activityLog: logEntry }, $set: { quotationNextFollowUpAt: nextAt } },
        { new: true },
      );

      // ✅ (26 ต.ค. 2569 ผู้ใช้: "มีแจ้งเตือนตอนกดบันทึกติดตาม") แจ้งผู้รับผิดชอบ/เจ้าของงาน + ฝ่ายบริหาร/การเงิน (ไม่แจ้งคนบันทึกเอง)
      const where = [existingEvent.company, existingEvent.site].filter(Boolean).join(" · ") || existingEvent.title || "ใบเสนอราคา";
      const payload = {
        title: `📞 ติดตามใบเสนอราคาครั้งที่ ${followUp.attemptNumber}${rev ? ` · Rev.${rev}` : ""} — ${followUp.userName}`,
        body: `${where}${existingEvent.quotationNo ? ` · ${existingEvent.quotationNo}` : ""}\n${followUp.note.slice(0, 120)}${nextAt ? `\nนัดติดตามครั้งถัดไป ${nextAt.toLocaleDateString("th-TH", { timeZone: "Asia/Bangkok", day: "numeric", month: "short" })}` : ""}`,
        url: `/finance?tab=quotations&jobId=${existingEvent._id}`,
        tag: `quotation-followup-${existingEvent._id}`,
      };
      const notify = [existingEvent.responsiblePersonId, existingEvent.userId].filter((u) => u && String(u) !== String(userId)).map(String);
      Promise.all([
        notify.length ? sendPushToUsers(notify, payload) : null,
        isAdminOrManager ? null : sendPushToRoles(financeRanks(), payload, [String(userId), ...notify]),
      ]).catch((e) => console.error("❌ Push (quotation follow-up):", e?.message));

      res.status(200).json({ event: updatedEvent, attemptNumber: followUp.attemptNumber, revision: rev });
    } catch (err) {
      console.error("❌ Error adding quotation follow-up:", err);
      res.status(500).json({ message: "บันทึกการติดตามไม่สำเร็จ" });
    }
  });

  /**
   * ✅ ข้อมูล + สถานะใบเสนอราคา (หน้า /finance → ติดตามใบเสนอราคา) — ผู้ใช้สั่ง 2 ต.ค. 2569
   *    "ข้อมูลไม่สมบูรณ์ ปรับปรุงให้สมบูรณ์และมืออาชีพ"
   *    เดิมหน้าจอยิง PUT /:id ทีละวันของงานแล้วต่อ activityLog เอง — ไม่มีการตรวจค่า และเพิ่มฟิลด์ใหม่
   *    ต้องไปแก้ route ใหญ่ที่คุมงานทั้งหมด ตอนนี้แยกเป็น route เฉพาะ ตรวจค่า + บันทึกทั้งกลุ่มวันเดียวกัน
   *
   * body: { action?: "send"|"approve"|"reject"|"reset", ...ฟิลด์ข้อมูลใบเสนอราคา }
   * สิทธิ์: ผู้เกี่ยวข้องกับงาน หรือ editFinance · มูลค่า/ย้อนสถานะ = editFinance เท่านั้น
   */
  /**
   * ✅ (19 ต.ค. 2569 ผู้ใช้: "วิเคราะห์ข้อมูลในภาพหรือไฟล์อัตโนมัติว่าราคารวมเท่าไร") — ให้ AI อ่านไฟล์ใบเสนอราคา
   * ⚠️ ไม่บันทึกอะไรเลย คืนค่าให้หน้าจอแสดงแล้วคนกด "ใช้ค่านี้" · รับเฉพาะ fileId ที่แนบกับงานนี้จริง (กัน SSRF/เผาโควตา)
   */
  router.post("/:id/quotation/scan", verifyToken, async (req, res) => {
    try {
      const QuotationScan = require("../../services/QuotationScan");
      if (!QuotationScan.isEnabled()) return res.status(503).json({ message: "ยังไม่ได้เปิดใช้งานการอ่านเอกสารด้วย AI (ไม่พบ ANTHROPIC_API_KEY)" });
      const ev = await CalendarEvent.findById(req.params.id)
        .select("_id quotationFiles userId team resPerson responsiblePerson responsiblePersonId teamMembers").lean();
      if (!ev) return res.status(404).json({ message: "ไม่พบงานนี้" });
      if (!can(req.user, "editFinance") && !isJobParticipant(ev, req.userId, req.user.fname)) {
        return res.status(403).json({ message: "อ่านใบเสนอราคาได้เฉพาะงานที่คุณเกี่ยวข้องเท่านั้น" });
      }
      const { isPdfFile, isImageFile } = require("../../services/aiFileSource");
      if (!(ev.quotationFiles || []).some((f) => isPdfFile(f) || isImageFile(f))) return res.status(400).json({ message: "อ่านได้เฉพาะรูปภาพหรือ PDF" });
      // 🔁 อ่าน "ทุกไฟล์" ของงานพร้อมกัน (ใบเดียวอาจแยกหลายไฟล์ · งานเดียวอาจมีหลายใบ)
      // apply = เติมให้เลย (ช่องว่าง/ช่องที่ AI เติมไว้เอง) · ไม่ส่ง = คืนแค่ผลอ่าน
      if (req.body.apply) {
        const out = await QuotationScan.autoFillQuotation(ev._id);
        return res.json({ result: out?.result || null, filled: out?.filled || [] });
      }
      // ✅ (10 พ.ย. 2569 ผู้ใช้: "ให้ AI อ่านยอดต้องติ๊กเลือกไฟล์ก่อน · ไฟล์ที่มีราคาแล้วไม่ต้องอ่านซ้ำ") — fileId = อ่านเฉพาะไฟล์นั้น (ไม่บันทึกทับผลเดิม)
      const current = (ev.quotationFiles || []).filter((f) => !f.supersededAt);
      const only = req.body.fileId ? current.filter((f) => String(f._id) === String(req.body.fileId)) : current;
      if (req.body.fileId && !only.length) return res.status(404).json({ message: "ไม่พบไฟล์นี้ในใบเสนอราคาฉบับปัจจุบัน" });
      const result = await QuotationScan.scanQuotationFiles(only);
      res.json({ result });
    } catch (err) {
      console.error("❌ อ่านใบเสนอราคาด้วย AI ไม่สำเร็จ:", err?.status, err?.message);
      res.status(502).json({ message: require("../../services/aiFileSource").safeAiError(err) });
    }
  });

  /**
   * ✅ (10 พ.ย. 2569 ผู้ใช้: "มูลค่างานครั้งนี้ … งานที่ไม่มีมูลค่า ให้เอา AI มาช่วยอ่านไฟล์ และเลือกได้ว่ายอดบวก VAT หรือ Net")
   *    POST /:id/work-value/scan — อ่านไฟล์ของทั้งงาน (ทุกวันของ jobGroupId) คืน "ยอดก่อน VAT / VAT / ยอดรวม"
   *    ⚠️ ไม่บันทึกอะไรเลย หน้าจอให้คนเลือกค่าแล้วกดบันทึกเอง · อ่านเฉพาะไฟล์ที่แนบกับงานนี้จริง (กัน SSRF/เผาโควตา)
   *    ลำดับไฟล์: PO/เอกสารผลใบเสนอราคา > ใบเสนอราคาฉบับปัจจุบัน > ใบวางบิล > ไฟล์หลักฐาน (PDF ก่อน · ไม่เอารูปเช็คอิน/เช็คเอาต์)
   */
  router.post("/:id/work-value/scan", verifyToken, async (req, res) => {
    try {
      const WorkValueScan = require("../../services/WorkValueScan");
      if (!WorkValueScan.isEnabled()) return res.status(503).json({ message: "ยังไม่ได้เปิดใช้งานการอ่านเอกสารด้วย AI (ไม่พบ ANTHROPIC_API_KEY)" });
      const SEL = "_id jobGroupId quotationFiles quotationResultFiles invoiceFiles sitePhotoFiles userId team resPerson responsiblePerson responsiblePersonId teamMembers";
      const ev = await CalendarEvent.findById(req.params.id).select(SEL).lean();
      if (!ev) return res.status(404).json({ message: "ไม่พบงานนี้" });
      const sessions = ev.jobGroupId ? await CalendarEvent.find({ jobGroupId: ev.jobGroupId }).select(SEL).lean() : [ev];
      const allowed = can(req.user, "editFinance") || can(req.user, "editAnyJob")
        || sessions.some((x) => isJobParticipant(x, req.userId, req.user.fname));
      if (!allowed) return res.status(403).json({ message: "อ่านมูลค่างานได้เฉพาะงานที่คุณเกี่ยวข้องเท่านั้น" });
      const { isPdfFile, isImageFile } = require("../../services/aiFileSource");
      const seen = new Set();
      const pick = (arr, kind) => arr
        .filter((f) => f?.fileUrl && !seen.has(f.fileUrl) && (isPdfFile(f) || isImageFile(f)) && seen.add(f.fileUrl))
        .map((f) => ({ fileName: f.fileName || "", fileUrl: f.fileUrl, fileType: f.fileType || "", kind }));
      const all = (k) => sessions.flatMap((x) => x[k] || []);
      const evidence = all("sitePhotoFiles").filter((f) => !f.stage);
      const files = [
        ...pick(all("quotationResultFiles"), "PO / เอกสารผลใบเสนอราคา"),
        ...pick(all("quotationFiles").filter((f) => !f.supersededAt), "ใบเสนอราคา"),
        ...pick(all("invoiceFiles"), "ใบวางบิล"),
        ...pick(evidence.filter((f) => isPdfFile(f)), "เอกสารหลักฐาน"),
        ...pick(evidence, "รูปหลักฐาน"),
      ].slice(0, WorkValueScan.MAX_FILES);
      if (!files.length) return res.status(400).json({ message: "งานนี้ยังไม่มีไฟล์รูปหรือ PDF ให้ AI อ่าน — แนบใบเสนอราคา/PO ก่อน หรือกรอกยอดเอง" });
      const result = await WorkValueScan.scanWorkValue(files);
      res.json({ result });
    } catch (err) {
      console.error("❌ อ่านมูลค่างานด้วย AI ไม่สำเร็จ:", err?.status, err?.message);
      res.status(502).json({ message: require("../../services/aiFileSource").safeAiError(err) });
    }
  });

  /**
   * ✅ (17 พ.ย. 2569 ผู้ใช้: "ผู้ปฏิบัติงาน 1 ใส่มูลค่าเข้างานครั้งนั้น 5000 คนที่ 2 ลง 3000 แล้วไม่รวมมูลค่ากัน ให้แยกตามคน")
   *    PUT /:id/worker-value  { name?, amount (null/"" = ล้าง), vatIncluded }
   *    เดิมทุกคนบันทึกลงช่อง workValue ช่องเดียว → คนหลังทับคนแรก และรายงานรายช่างให้ทุกคนได้ยอดเดียวกัน
   *    ตอนนี้: แต่ละคนมีรายการของตัวเองใน workerValues (ทุกวันของ jobGroupId) — ไม่แตะ workValue ของงาน
   *    สิทธิ์: ลงของตัวเองได้ถ้าอยู่ในทีมเข้างาน · ลงแทนคนอื่นได้ = ผู้อนุมัติงาน/การเงิน หรือผู้รับผิดชอบงาน
   *    งานปิดแล้ว: เฉพาะผู้อนุมัติงาน/การเงิน (เติมย้อนหลัง/แก้ค่าที่ใส่ผิด)
   */
  router.put("/:id/worker-value", verifyToken, async (req, res) => {
    try {
      const SEL = "_id jobGroupId userId team resPerson responsiblePerson responsiblePersonId teamMembers status department workerValues workValue workValueVatIncluded workValueBy workValueAt";
      const ev = await CalendarEvent.findById(req.params.id).select(SEL).lean();
      if (!ev) return res.status(404).json({ message: "ไม่พบงานนี้" });
      if (ev.department === "sales") return res.status(400).json({ message: "นัดฝ่ายขายไม่มีมูลค่างาน" });
      const sessions = ev.jobGroupId ? await CalendarEvent.find({ jobGroupId: ev.jobGroupId }).select(SEL).lean() : [ev];

      // ผู้ปฏิบัติงานของทั้งงาน (หัวหน้าทีม + ลูกทีม ทุกวัน) → userId ที่รู้
      const workers = new Map();
      sessions.forEach((x) => {
        if (x.team && !workers.has(x.team)) workers.set(x.team, "");
        (x.teamMembers || []).forEach((m) => { if (m?.name) workers.set(m.name, m.userId || workers.get(m.name) || ""); });
      });
      const myName = req.user.fname || "";
      const uid = String(req.userId);
      // 🔁 (19 ธ.ค. 2569 "ชื่อซ้ำแล้วระบบงง") หาแถวของฉันด้วยรหัสก่อน — ชื่อต้นซ้ำกับคนอื่นต้องไม่ลงแทนกันได้ (utils/personMatch.js)
      const { slotIs } = require("../../utils/personMatch");
      const mineName = [...workers].find(([n, id]) => slotIs(id, n, uid, myName))?.[0] || "";
      const name = String(req.body.name || mineName || myName).trim();
      if (!name || !workers.has(name)) return res.status(400).json({ message: `${name || "ผู้ใช้นี้"} ไม่ได้อยู่ในทีมเข้างานนี้` });

      const isSelf = slotIs(workers.get(name), name, uid, myName);
      // 🔁 (17 พ.ย. 2569 ผู้ใช้: "มูลค่างานครั้งนี้ให้ช่างทุกคนระบุลงงานของตัวเองที่มีรายชื่อปฏิบัติงาน หรือแอดมินระบุ")
      //    ลงแทนคนอื่นได้เฉพาะแอดมิน (approveJobs) — ผู้รับผิดชอบที่ไม่ได้อยู่ในทีมจัดการ "มูลค่างานรวม" แทน
      const manager = can(req.user, "approveJobs");
      if (!isSelf && !manager) return res.status(403).json({ message: "ลงมูลค่าครั้งนี้แทนคนอื่นได้เฉพาะแอดมิน — ช่างแต่ละคนลงของตัวเอง" });
      if (!manager && sessions.every((x) => x.status === "ดำเนินการเสร็จสิ้น")) {
        return res.status(403).json({ message: "งานนี้ปิดแล้ว — แก้มูลค่างานได้เฉพาะผู้อนุมัติ" });
      }

      const raw = req.body.amount;
      let amount = null;
      if (raw !== null && raw !== undefined && String(raw).trim() !== "") {
        amount = Number(String(raw).replace(/[,\s฿]/g, ""));
        if (!Number.isFinite(amount) || amount < 0) return res.status(400).json({ message: "มูลค่างานต้องเป็นตัวเลข 0 ขึ้นไป" });
        amount = Math.round(amount * 100) / 100;
      }
      const vatIncluded = req.body.vatIncluded === true || req.body.vatIncluded === "true";
      const actorName = [req.user.fname, req.user.lname].filter(Boolean).join(" ") || req.user.username || "";
      const ids = sessions.map((x) => x._id);
      const now = new Date();

      /**
       * 🔁 (17 พ.ย. 2569 ผู้ใช้: "มูลค่าครั้งนี้คือให้ช่างทุกคนลง · มูลค่ารวมของงานแยกต่างหากโดยผู้รับผิดชอบงานจัดการ")
       *    ช่องเดียว: มูลค่าครั้งนี้ = ที่ช่างแต่ละคนบันทึก (ผลงานรายคน ไม่รวมกัน) · มูลค่างานรวม (jobValue) แยกต่างหาก
       *    ข้อมูลเดิม: ยอดของงานที่ "ช่างในทีมลงเอง" ก่อนวันแยกช่อง (LEGACY_CUTOFF) = ผลงานเดิมของช่างคนนั้น
       *    → ย้ายเป็นรายการรายคนของเขาก่อนบันทึกคนแรก (กติกาเดียวกับ personValueOf ฝั่งหน้าจอ) · workValue ของงานคงไว้ตามเดิม
       */
      const hasEntries = sessions.some((x) => (x.workerValues || []).length);
      const LEGACY_CUTOFF = new Date("2026-11-18T00:00:00+07:00");
      const legacy = !hasEntries && sessions.find((x) => x.workValue !== null && x.workValue !== undefined && x.workValue !== ""
        && (!x.workValueAt || new Date(x.workValueAt) < LEGACY_CUTOFF));
      if (legacy) {
        const by = String(legacy.workValueBy || "").trim();
        const owner = [...workers.keys()].find((n) => by && (by === n || by.split(/\s+/)[0] === n));
        if (owner && owner !== name) {
          await CalendarEvent.updateMany({ _id: { $in: ids } }, {
            $push: { workerValues: { name: owner, userId: workers.get(owner) || "", amount: Number(legacy.workValue), vatIncluded: legacy.workValueVatIncluded === true, at: now, by: "ยอดเดิมของงาน" } },
          });
        }
      }

      // ทีละคน: เอารายการเดิมของคนนี้ออก แล้วใส่ค่าใหม่ — คนอื่นในทีมไม่ถูกแตะ
      await CalendarEvent.updateMany({ _id: { $in: ids } }, { $pull: { workerValues: { name } } });
      if (amount !== null) {
        await CalendarEvent.updateMany({ _id: { $in: ids } }, {
          $push: { workerValues: { name, userId: workers.get(name) || (isSelf ? uid : ""), amount, vatIncluded, at: now, by: actorName } },
        });
      }
      // 💰 (20 ธ.ค. 2569 ERP เฟส 7) บอกค่าเดิมด้วย — เดิมบันทึกเฉพาะค่าใหม่ แก้ทับแล้วไม่รู้ว่าเคยเป็นเท่าไร
      const ML = require("../../services/moneyLog");
      const prevEntry = sessions.flatMap((x) => x.workerValues || []).find((v) => v.name === name);
      const valueText = (v) => (v ? `${ML.FORMAT.money(v.amount)} (${ML.FORMAT.vat(v.vatIncluded)})` : ML.FORMAT.money(null));
      const from = valueText(prevEntry);
      const to = valueText(amount === null ? null : { amount, vatIncluded });
      const detail = `${amount === null ? `ล้างมูลค่างานของ ${name}` : `มูลค่างานของ ${name} ${to}`}${prevEntry && from !== to ? ` · เดิม ${from}` : ""}${isSelf ? "" : ` · ลงโดย ${actorName}`}`;
      const updated = await CalendarEvent.findByIdAndUpdate(ev._id, {
        $push: { activityLog: { action: "worker_value_saved", detail, userId: uid, userName: actorName, timestamp: now } },
      }, { new: true }).select("workerValues").lean();
      // 🔁 (17 พ.ย. 2569 ผู้ใช้: "ยอดมูลค่าที่ลงจะไม่นำมารวมยอดกัน ให้แยกเป็นผลงานของแต่ละคนที่ลง")
      //    ไม่รวมเป็นยอดของงาน — workValue ของงานไม่ถูกแตะ (ค่าเดิมคงไว้เป็นข้อมูลเก่า) · ยอดของงาน = มูลค่างานรวม (jobValue)
      if (prevEntry && from !== to) {
        const head = await CalendarEvent.findById(ev._id).select("jobNo title site company").lean();
        await ML.record(req, { kind: "job", refId: ev._id, refLabel: ML.jobRefLabel(head), url: `/operation/${ev._id}`, changes: [{ label: `มูลค่างานของ ${name}`, from, to }] });
      }
      res.json({ workerValues: updated?.workerValues || [], eventIds: ids.map(String) });
    } catch (err) {
      console.error("❌ บันทึกมูลค่างานรายคนไม่สำเร็จ:", err?.message);
      res.status(500).json({ message: "บันทึกมูลค่างานไม่สำเร็จ" });
    }
  });

  // ─── สรุป Service Report ด้วย AI ────────────────────────────────────────────
  /**
   * ✅ (25 ต.ค. 2569 ผู้ใช้: "ทำระบบให้อ่าน Service Report ของช่าง แล้วกดสร้างสรุปออกมาเป็น PDF ให้สมบูรณ์ที่สุด")
   *    GET  /:id/service-report-summary        — สรุปที่บันทึกไว้ (ถ้ามี) + ไฟล์ Service Report ทั้งงาน
   *    POST /:id/service-report-summary/scan   — ให้ AI อ่านทุกไฟล์แล้วบันทึกเป็น "ร่าง" (ทับร่างที่คนแก้/ยืนยันแล้ว ต้องส่ง force)
   *    PUT  /:id/service-report-summary        — บันทึกที่คนแก้ · confirm = ยืนยันสรุป (ใช้ออก PDF ฉบับจริง)
   *    งานหลายวัน = สรุปเดียวทั้งงาน (jobGroupId) อ่านไฟล์จากทุกวันรวมกัน
   *    สิทธิ์: ดู/สั่งอ่าน = ผู้เกี่ยวข้องกับงาน · viewAllJobs · editAnyJob  ·  แก้/ยืนยัน = ผู้เกี่ยวข้อง · editAnyJob
   */
  const SR_SELECT = "_id jobGroupId reportFiles userId team resPerson responsiblePerson responsiblePersonId teamMembers start end allDay startTime endTime";
  const srContext = async (req) => {
    const ev = await CalendarEvent.findById(req.params.id).select(SR_SELECT).lean();
    if (!ev) return { error: [404, "ไม่พบงานนี้"] };
    const sessions = ev.jobGroupId
      ? await CalendarEvent.find({ jobGroupId: ev.jobGroupId }).select(SR_SELECT).sort({ start: 1 }).lean()
      : [ev];
    const participant = sessions.some((x) => isJobParticipant(x, req.userId, req.user.fname));
    const canView = participant || can(req.user, "viewAllJobs") || can(req.user, "editAnyJob");
    const canEdit = participant || can(req.user, "editAnyJob");
    if (!canView) return { error: [403, "ดูสรุป Service Report ได้เฉพาะงานที่คุณเกี่ยวข้องเท่านั้น"] };
    const seen = new Set();
    const files = sessions.flatMap((x) => x.reportFiles || [])
      .filter((f) => f?.fileUrl && !seen.has(f.fileUrl) && seen.add(f.fileUrl))
      .sort((a, b) => new Date(a.uploadedAt || 0) - new Date(b.uploadedAt || 0))
      .map((f) => ({ fileName: f.fileName || "", fileUrl: f.fileUrl, fileType: f.fileType || "" }));
    return { ev, sessions, files, canEdit, jobKey: String(ev.jobGroupId || ev._id), eventIds: sessions.map((x) => String(x._id)) };
  };
  const srActor = (req) => [req.user.fname, req.user.lname].filter(Boolean).join(" ") || req.user.username || "";
  /**
   * 💰 (25 ต.ค. 2569 ผู้ใช้: "บังคับไม่ให้อ่านใหม่ได้เกิน 3 รอบต่อวัน") — นับต่องาน ตามวันเวลาไทย
   *    ครั้งแรก (ยังไม่มีสรุป) ไม่นับ · "อ่านใหม่" ได้ 3 ครั้งต่อวัน ขึ้นวันใหม่นับใหม่
   */
  const SR_RESCAN_PER_DAY = 3;
  const srToday = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
  const srRescanLeft = (s) => (!s ? SR_RESCAN_PER_DAY
    : s.rescanDay === srToday() ? Math.max(0, SR_RESCAN_PER_DAY - (s.rescansToday || 0)) : SR_RESCAN_PER_DAY);
  const srMark = (ids, status, by) => CalendarEvent.updateMany({ _id: { $in: ids } }, { $set: { serviceReportAi: { status, at: new Date(), by } } });

  /**
   * POST /service-report-summaries  { jobKeys: [] } — สรุปหลายงานพร้อมกัน สำหรับส่งออก Excel หน้าการดำเนินงาน
   * ✅ (25 ต.ค. 2569 ผู้ใช้: "สามารถเอาไปลงรายงานสรุปใน excel ได้จริง")
   * ⚠️ ส่งเฉพาะ data ที่ใช้ทำรายงาน (ไม่ส่ง aiData/ไฟล์) · คนที่ไม่มีสิทธิ์ดูทุกงาน ได้เฉพาะงานที่ตัวเองเกี่ยวข้อง
   */
  router.post("/service-report-summaries", verifyToken, async (req, res) => {
    try {
      const keys = [...new Set((Array.isArray(req.body?.jobKeys) ? req.body.jobKeys : []).map(String))].slice(0, 3000);
      if (!keys.length) return res.json({ summaries: [] });
      const ServiceReportSummary = require("../../models/ServiceReportSummary");
      let list = await ServiceReportSummary.find({ jobKey: { $in: keys } })
        .select("jobKey eventIds status data scannedAt confirmedAt confirmedBy editedAt").lean();
      if (!can(req.user, "viewAllJobs") && !can(req.user, "editAnyJob")) {
        const ids = [...new Set(list.flatMap((x) => x.eventIds || []))];
        const evs = await CalendarEvent.find({ _id: { $in: ids } }).select(SR_SELECT).lean();
        const mine = new Set(evs.filter((e) => isJobParticipant(e, req.userId, req.user.fname)).map((e) => String(e._id)));
        list = list.filter((x) => (x.eventIds || []).some((id) => mine.has(String(id))));
      }
      res.json({ summaries: list.map(({ eventIds, ...x }) => x) });
    } catch (err) {
      console.error("❌ โหลดสรุป Service Report หลายงานไม่สำเร็จ:", err?.message);
      res.status(500).json({ message: "โหลดสรุป Service Report ไม่สำเร็จ" });
    }
  });

  /** บันทึกผล AI อ่าน Service Report เป็น "ร่าง" (ใช้ทั้งกดอ่านเอง และตรวจอัตโนมัติตอนขอปิดงาน) */
  const srSaveScan = async (ctx, files, scanned, by) => {
    const ServiceReportScan = require("../../services/ServiceReportScan");
    const ServiceReportSummary = require("../../models/ServiceReportSummary");
    const { usage, ...result } = scanned;
    const summary = await ServiceReportSummary.findOneAndUpdate(
      { jobKey: ctx.jobKey },
      {
        $set: {
          eventIds: ctx.eventIds, status: "draft", aiData: result, data: result,
          files: files.map((f) => ({ fileName: f.fileName, fileUrl: f.fileUrl })),
          model: ServiceReportScan.MODEL, scannedAt: new Date(), scannedBy: by,
          editedAt: null, editedBy: "", confirmedAt: null, confirmedBy: "",
          usage: usage || null,
        },
        // 💰 ค่าใช้จ่ายสะสมของงานนี้ (อ่านใหม่ = จ่ายเพิ่ม) — แสดงในหน้าต่างสรุป
        $inc: { scanCount: 1, totalCostUsd: usage?.costUsd || 0 },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    ).lean();
    await srMark(ctx.eventIds, "draft", by);
    return summary;
  };

  /**
   * POST /:id/close-check — ตรวจเอกสารประจำงานด้วย AI ก่อนขอปิดงาน (ดู services/CloseCheck.js)
   * ✅ (26 ต.ค. 2569 ผู้ใช้) ประเภทเอกสารผิดช่อง · Service Report อ่านไม่ได้ · พบรายการต้องเสนอราคาแต่ยังไม่มีใบเสนอราคา = ไม่ผ่าน
   *    💰 ไฟล์ไม่เปลี่ยนจากครั้งก่อน = ส่งผลเดิมกลับ (ไม่เรียก AI) · Service Report ใช้สรุปเดิมถ้าไฟล์ชุดเดียวกัน
   *    ผลเก็บที่ทุกวันของงาน (closeCheck) — PUT /:id ใช้ผลนี้ตัดสินว่าขอปิดงานได้ไหม
   */
  router.post("/:id/close-check", verifyToken, async (req, res) => {
    try {
      const ctx = await srContext(req);
      if (ctx.error) return res.status(ctx.error[0]).json({ message: ctx.error[1] });
      if (!ctx.canEdit && !can(req.user, "approveJobs")) return res.status(403).json({ message: "ตรวจเอกสารได้เฉพาะผู้เกี่ยวข้องกับงาน หรือผู้อนุมัติปิดงาน" });
      if (!require("../../services/InvoiceScan").isEnabled()) return res.json({ check: { ok: true, skipped: true, problems: [] } });
      const CloseCheck = require("../../services/CloseCheck");
      const ids = ctx.eventIds;
      const sessions = await CalendarEvent.find({ _id: { $in: ids } })
        .select("reportFiles quotationFiles invoiceFiles completionFiles quotationApplicable invoiceApplicable completionApplicable closeCheck").lean();
      const key = CloseCheck.filesKey(sessions);
      const prev = sessions.find((s) => s.closeCheck?.key)?.closeCheck;
      if (prev?.key === key && !req.body?.force) return res.json({ check: prev, cached: true });

      // 1) ประเภทเอกสารทุกช่อง (Haiku รูปย่อ)
      const { results, usage: clsUsage } = await CloseCheck.classify(CloseCheck.collectFiles(sessions));
      // 🔁 (26 ต.ค. 2569 ผู้ใช้: "กดขอปิดงานแล้วไม่มีการตรวจเลย ... ต้องตรวจทั้งหมด") เข้มขึ้น:
      //    ไม่ตรงชัดเจน = ผิดประเภท · AI ยืนยันไม่ได้ (ภาพไม่ชัด/ดูไม่ออก) ก็ไม่ผ่าน — มีทางขอแอดมินพิจารณาอยู่แล้ว
      const problems = results.filter((r) => r.matches !== "yes").map((r) => ({
        code: r.matches === "no" ? "wrong_type" : "unsure_type", slot: r.slot, slotLabel: r.slotLabel, fileName: r.fileName, fileUrl: r.fileUrl,
        text: r.matches === "no"
          ? `ไฟล์ “${r.fileName || "ไม่มีชื่อ"}” ดูเป็น ${r.detected || "เอกสารอื่น"} — ไม่ใช่${r.slotLabel} ให้ลบแล้วแนบไฟล์ที่ถูกต้อง`
          : `AI ยืนยันไม่ได้ว่าไฟล์ “${r.fileName || "ไม่มีชื่อ"}” เป็น${r.slotLabel} (ดูเหมือน: ${r.detected || "ไม่ชัด"}) — ตรวจว่าแนบถูกช่องและถ่ายให้ชัด`,
      }));

      // 2) เนื้อหา Service Report (อ่านอัตโนมัติ ถ้ายังไม่เคยอ่านหรือไฟล์เปลี่ยน)
      const ServiceReportScan = require("../../services/ServiceReportScan");
      const ServiceReportSummary = require("../../models/ServiceReportSummary");
      const srFiles = ServiceReportScan.scannableFiles(ctx.files);
      let summary = await ServiceReportSummary.findOne({ jobKey: ctx.jobKey }).lean();
      const same = summary && srFiles.length === (summary.files || []).length
        && srFiles.every((f) => (summary.files || []).some((x) => x.fileUrl === f.fileUrl));
      let srCost = 0;
      if (srFiles.length && !same) {
        const scanned = await ServiceReportScan.scanServiceReport(srFiles);
        srCost = scanned.usage?.costUsd || 0;
        summary = await srSaveScan(ctx, srFiles, scanned, `${srActor(req)} (ตรวจอัตโนมัติตอนขอปิดงาน)`);
      }
      // AI อ่านแล้วบอกว่าไม่ใช่ใบ Service Report (เช่น แนบภาพร่าง/รูปหน้างานมาแทน) — ไม่ผ่าน
      if (summary && summary.aiData && summary.aiData.found === false && !problems.some((p) => p.slot === "reportFiles")) {
        problems.push({
          code: "sr_not_found", slot: "reportFiles", slotLabel: "Service Report",
          text: "ไฟล์ในช่อง Service Report ไม่ใช่ใบ Service Report (AI อ่านแล้วไม่พบรายงานการเข้าปฏิบัติงาน) — แนบใบ Service Report ที่ช่างเขียนจริง",
        });
      }
      if (summary) {
        ServiceReportScan.unreadableFiles(summary.aiData).forEach((x) => problems.push({
          code: "sr_unreadable", slot: "reportFiles", slotLabel: "Service Report",
          text: `Service Report ไฟล์ที่ ${x.no} ${x.status === "unreadable" ? "อ่านไม่ได้" : "อ่านได้ไม่ครบ"} (${x.note || "ภาพไม่ชัด"}) — ถ่ายใหม่ให้ชัดแล้วแนบแทน`,
        }));
      }
      const quoteItems = (summary?.data?.issues || []).filter((x) => x.status === "need_quote")
        .map((x) => [x.part, x.problem].filter(Boolean).join(" — ") + (x.qty ? ` จำนวน ${x.qty}` : "") + (x.location ? ` (${x.location})` : ""));
      const hasQuoteFile = sessions.some((s) => (s.quotationFiles || []).length > 0);
      if (quoteItems.length && !hasQuoteFile) {
        problems.push({
          code: "need_quote", slot: "quotationFiles", slotLabel: "ใบเสนอราคาเพิ่มเติม", items: quoteItems.slice(0, 12),
          text: `AI อ่าน Service Report แล้วพบรายการที่ต้องเปลี่ยนอุปกรณ์/เสนอราคา ${quoteItems.length} รายการ — ต้องแนบใบเสนอราคาเพิ่มเติมก่อนจึงจะขอปิดงานได้`,
        });
      }
      const check = {
        key, at: new Date(), by: srActor(req), ok: problems.length === 0, problems,
        // ผลรายไฟล์ (ให้หน้าจอแสดงว่า AI เห็นอะไร — ผ่านก็เห็นว่าตรวจจริง)
        files: results.map((r) => ({ slotLabel: r.slotLabel, fileName: r.fileName, matches: r.matches, detected: r.detected })),
        srFound: summary ? summary.aiData?.found !== false : null,
        needQuote: quoteItems.length > 0, quoteItems: quoteItems.slice(0, 12),
        costUsd: Math.round(((clsUsage?.costUsd || 0) + srCost) * 10000) / 10000,
      };
      await CalendarEvent.updateMany({ _id: { $in: ids } }, { $set: { closeCheck: check } });
      res.json({ check });
    } catch (err) {
      console.error("❌ ตรวจเอกสารก่อนปิดงานไม่สำเร็จ:", err?.status, err?.message);
      res.status(502).json({ message: require("../../services/aiFileSource").safeAiError(err) });
    }
  });

  router.get("/:id/service-report-summary", verifyToken, async (req, res) => {
    try {
      const ctx = await srContext(req);
      if (ctx.error) return res.status(ctx.error[0]).json({ message: ctx.error[1] });
      const ServiceReportSummary = require("../../models/ServiceReportSummary");
      const summary = await ServiceReportSummary.findOne({ jobKey: ctx.jobKey }).lean();
      // ✅ วันเข้างาน/ทีมของทุกวันในงาน — หัวรายงาน PDF ใช้ข้อมูลจากระบบ (ไม่อ่านหัวกระดาษ Service Report)
      const sessions = ctx.sessions.map((x) => ({ start: x.start, end: x.end, allDay: x.allDay, startTime: x.startTime || "", endTime: x.endTime || "", team: x.team || "", teamMembers: (x.teamMembers || []).map((m) => ({ name: m?.name || "" })) }));
      res.json({ enabled: require("../../services/InvoiceScan").isEnabled(), canEdit: ctx.canEdit, files: ctx.files, sessions, summary, rescanLeft: srRescanLeft(summary), rescanPerDay: SR_RESCAN_PER_DAY });
    } catch (err) {
      console.error("❌ โหลดสรุป Service Report ไม่สำเร็จ:", err?.message);
      res.status(500).json({ message: "โหลดสรุปไม่สำเร็จ" });
    }
  });

  router.post("/:id/service-report-summary/scan", verifyToken, async (req, res) => {
    try {
      if (!require("../../services/InvoiceScan").isEnabled()) {
        return res.status(503).json({ message: "ยังไม่ได้เปิดใช้งานการอ่านเอกสารด้วย AI (ไม่พบ ANTHROPIC_API_KEY ที่เซิร์ฟเวอร์)" });
      }
      const ctx = await srContext(req);
      if (ctx.error) return res.status(ctx.error[0]).json({ message: ctx.error[1] });
      const ServiceReportScan = require("../../services/ServiceReportScan");
      const files = ServiceReportScan.scannableFiles(ctx.files);
      if (!files.length) return res.status(400).json({ message: "ยังไม่มีไฟล์ Service Report (รูปหรือ PDF) ในงานนี้" });
      const ServiceReportSummary = require("../../models/ServiceReportSummary");
      const prev = await ServiceReportSummary.findOne({ jobKey: ctx.jobKey }).select("status editedAt").lean();
      // กันกดพลาดทับงานที่คนตรวจแล้ว — หน้าจอถามยืนยันก่อน แล้วส่ง force มา
      if (prev && (prev.status === "confirmed" || prev.editedAt) && !req.body?.force) {
        return res.status(409).json({
          message: prev.status === "confirmed" ? "สรุปนี้ยืนยันแล้ว อ่านใหม่จะทับข้อมูลเดิม" : "สรุปนี้มีการแก้ไขแล้ว อ่านใหม่จะทับข้อมูลที่แก้",
          needForce: true,
        });
      }
      // 💰 จองสิทธิ์อ่านใหม่แบบ atomic ก่อนเรียก AI (กดรัว/หลายเครื่องพร้อมกันก็ไม่เกินโควตา) · AI พลาด = คืนสิทธิ์
      const today = srToday();
      let reserved = false;
      if (prev) {
        const r = await ServiceReportSummary.updateOne(
          { jobKey: ctx.jobKey, $or: [{ rescanDay: { $ne: today } }, { rescansToday: { $lt: SR_RESCAN_PER_DAY } }] },
          [{ $set: { rescansToday: { $cond: [{ $eq: ["$rescanDay", today] }, { $add: [{ $ifNull: ["$rescansToday", 0] }, 1] }, 1] }, rescanDay: today } }],
        );
        if (!r.matchedCount) {
          return res.status(429).json({ message: `อ่านใหม่ครบ ${SR_RESCAN_PER_DAY} ครั้งของวันนี้แล้ว (จำกัดเพื่อประหยัดค่า AI) — แก้ไขสรุปเองได้ หรืออ่านใหม่ได้พรุ่งนี้`, rescanLeft: 0 });
        }
        reserved = true;
      }
      let scanned;
      try {
        scanned = await ServiceReportScan.scanServiceReport(files);
      } catch (err) {
        if (reserved) await ServiceReportSummary.updateOne({ jobKey: ctx.jobKey, rescanDay: today }, { $inc: { rescansToday: -1 } }).catch(() => {});
        throw err;
      }
      const summary = await srSaveScan(ctx, files, scanned, srActor(req));
      res.json({ summary, rescanLeft: srRescanLeft(summary) });
    } catch (err) {
      console.error("❌ สรุป Service Report ด้วย AI ไม่สำเร็จ:", err?.status, err?.message);
      res.status(502).json({ message: require("../../services/aiFileSource").safeAiError(err) });
    }
  });

  router.put("/:id/service-report-summary", verifyToken, async (req, res) => {
    try {
      const ctx = await srContext(req);
      if (ctx.error) return res.status(ctx.error[0]).json({ message: ctx.error[1] });
      if (!ctx.canEdit) return res.status(403).json({ message: "แก้ไขสรุปได้เฉพาะผู้เกี่ยวข้องกับงาน" });
      const ServiceReportSummary = require("../../models/ServiceReportSummary");
      const prev = await ServiceReportSummary.findOne({ jobKey: ctx.jobKey }).lean();
      if (!prev) return res.status(404).json({ message: "ยังไม่มีสรุป — กด “สรุปด้วย AI” ก่อน" });
      const { normalize, unreadableFiles } = require("../../services/ServiceReportScan");
      const by = srActor(req);
      const now = new Date();
      const confirm = Boolean(req.body?.confirm);
      // ⛔ ไฟล์ที่ AI อ่านไม่ได้/ไม่ครบ (ถ่ายไม่ชัด) — ยืนยันไม่ได้ ต้องถ่ายใหม่แล้วอ่านใหม่ (ผู้ใช้ 25 ต.ค. 2569)
      const bad = unreadableFiles(prev.aiData);
      if (confirm && bad.length) {
        return res.status(409).json({ message: `ยืนยันไม่ได้ — AI อ่านไฟล์ที่ ${bad.map((x) => x.no).join(", ")} ไม่ได้/ไม่ครบ (ถ่ายไม่ชัด) ให้ถ่ายใหม่ให้ชัด แนบแทน แล้วกดอ่านใหม่` });
      }
      const $set = { status: confirm ? "confirmed" : "draft", eventIds: ctx.eventIds };
      if (req.body?.data) {
        Object.assign($set, { data: { ...normalize(req.body.data), fileCount: prev.data?.fileCount || prev.files?.length || 0 }, editedAt: now, editedBy: by });
      }
      if (confirm) Object.assign($set, { confirmedAt: now, confirmedBy: by });
      else Object.assign($set, { confirmedAt: null, confirmedBy: "" });
      const summary = await ServiceReportSummary.findOneAndUpdate({ jobKey: ctx.jobKey }, { $set }, { new: true }).lean();
      await srMark(ctx.eventIds, $set.status, by);
      res.json({ summary });
    } catch (err) {
      console.error("❌ บันทึกสรุป Service Report ไม่สำเร็จ:", err?.message);
      res.status(500).json({ message: "บันทึกสรุปไม่สำเร็จ" });
    }
  });

  // ✅ ผลใบเสนอราคา (ได้งาน/ไม่ได้งาน) — ใช้ทั้งแอดมินบันทึกเอง และอนุมัติตามคำขอ
  const requestLabel = (r) => (r.action === "approve" ? "ได้งาน" : r.action === "cancel" ? "ยกเลิกใบนี้" : "ไม่ได้งาน");
  const requestName = (r) => (r.action === "cancel" ? "คำขอยกเลิกใบเสนอราคา" : `คำขอบันทึกผล "${requestLabel(r)}"`);
  // ยกเลิกใบเสนอราคา (แอดมินกดเอง / อนุมัติตามคำขอ) — เก็บสถานะเดิมไว้กู้คืน
  const applyCancel = (reason, by, byId, prevStatus, now) => ({
    quotationStatus: "cancelled", quotationNextFollowUpAt: null, quotationDecisionRequest: null,
    quotationCancel: { reason, by, byId: String(byId), at: now, prevStatus: prevStatus || null },
  });
  const applyDecision = (d, decidedBy, approvedBy, now) => ({
    quotationStatus: d.action === "approve" ? "approved" : "rejected",
    quotationDecisionAt: d.decidedAt || now, quotationDecisionBy: decidedBy,
    quotationDecisionNote: d.note || "", quotationPoNo: d.action === "approve" ? d.poNo || "" : "",
    // ✅ (10 พ.ย. 2569) ได้งานบางใบ — เลขที่ใบที่อนุมัติ + ยอดที่อนุมัติจริง (ไม่ส่ง = ทุกใบ/ยอดเต็ม)
    quotationApprovedNos: d.action === "approve" && d.approvedNos?.length ? d.approvedNos : [],
    quotationApprovedAmount: d.action === "approve" && d.approvedAmount != null ? d.approvedAmount : null,
    quotationNextFollowUpAt: null, quotationDecisionRequest: null,
    quotationDecisionApprovedBy: approvedBy, quotationDecisionApprovedAt: now,
  });

  /**
   * ✅ (10 พ.ย. 2569 ผู้ใช้: "เพิ่มให้อัพไฟล์ต่างหากได้ เลือกอิงงานต่างๆ หรืองานสัญญาได้ · อัพเดตให้ตรงกันทั้งหมด
   *    · สัญญาหมดอายุแล้วต้องเสนอราคาใหม่ อ้างอิงยังไงให้ดูง่าย ติดตามได้ · หน้าภาพรวมงานมีสถานะ + ลิงก์มาดูได้")
   *    POST /quotation-only     — สร้างใบเสนอราคาแยก { company, site, title, system?, description?, quoteRef? }
   *    PUT  /:id/quote-ref      — แก้ข้อมูล/การอิงของใบเสนอราคาแยก · { cancel: true } = ยกเลิกใบ (เก็บประวัติ)
   *    อิงสัญญา/งาน: เก็บชื่ออ้างอิงไว้ (label) + เติมลูกค้า/โครงการจากต้นทางให้ตรงกัน (ไม่ต้องพิมพ์ซ้ำ)
   *    สิทธิ์: ผู้ที่ดูใบเสนอราคาได้ (viewQuotations) หรือฝ่ายบริหาร/การเงิน
   */
  /**
   * ✅ (10 พ.ย. 2569 ผู้ใช้: "บันทึกได้งาน ให้แยกตัดเฉพาะใบที่ติ๊ก ไม่ใช่ตัดรวมทั้งหมด แบบนี้จะติดตามใบที่เหลือไม่ได้
   *    ให้ตัดใบที่กดได้งาน และยอดนั้นๆ ไปได้งาน")
   *    ได้งานบางใบ: ใบที่ได้งานอยู่กับงานเดิม (สถานะได้งาน · เลขที่/ยอดเฉพาะใบที่ได้)
   *    ใบที่ยังไม่ได้ → ย้ายไฟล์ไปเป็น "ใบเสนอราคาแยก" ที่อิงงานนี้ ติดตามต่อได้ทันที (นับวันต่อจากเดิม · ประวัติติดตามติดไปด้วย)
   *    ผลอ่าน AI (เลขที่/ยอดรายใบ) แบ่งตามใบ และเลขไฟล์ถูกนับใหม่ให้ตรงไฟล์ของแต่ละใบ
   */
  const splitRemainingQuotes = (anchor, d, ctx) => require("../../services/quotationSplit").splitRemainingQuotes(CalendarEvent, anchor, d, ctx);

  const quoteRefOf = async (raw) => {
    const r = raw || {};
    const str = (v, max) => String(v ?? "").trim().slice(0, max);
    if (r.kind === "contract" && r.contractGroupId) {
      const c = await CalendarEvent.findOne({ contractGroupId: String(r.contractGroupId) })
        .select("company site title system contractNo contractEnd contractGroupId").sort({ start: 1 }).lean();
      if (!c) return { error: "ไม่พบสัญญาที่อ้างอิง" };
      return { ref: { kind: "contract", contractGroupId: String(c.contractGroupId), label: str(c.contractNo || `สัญญา ${c.site || c.company || ""}`, 120), contractEnd: c.contractEnd || null }, src: c };
    }
    if (r.kind === "event" && r.eventId) {
      const e = await CalendarEvent.findById(String(r.eventId)).select("company site title system jobNo start jobGroupId quoteOnly").lean();
      if (!e || e.quoteOnly) return { error: "ไม่พบงานที่อ้างอิง" };
      // jobGroupId = งานหลายวัน — ทุกวันของงานเห็นใบที่อิงได้ (ไม่ใช่เฉพาะวันที่เลือก)
      return { ref: { kind: "event", eventId: String(e._id), jobGroupId: e.jobGroupId ? String(e.jobGroupId) : null, label: str([e.jobNo, e.title, e.system].filter(Boolean).join(" · ") || "งาน", 120), start: e.start || null }, src: e };
    }
    return { ref: null, src: null };
  };

  router.post("/quotation-only", verifyToken, async (req, res) => {
    try {
      if (!can(req.user, "viewQuotations") && !can(req.user, "editFinance")) return res.status(403).json({ message: "ไม่มีสิทธิ์เพิ่มใบเสนอราคา" });
      const b = req.body || {};
      const str = (v, max) => String(v ?? "").trim().slice(0, max);
      const { ref, src, error } = await quoteRefOf(b.quoteRef);
      if (error) return res.status(404).json({ message: error });
      const company = str(b.company, 200) || src?.company || "";
      const site = str(b.site, 200) || src?.site || company;
      const title = str(b.title, 200) || (ref?.kind === "contract" ? "เสนอราคาต่อสัญญา" : src?.title) || "ใบเสนอราคา";
      if (!site) return res.status(400).json({ message: "กรุณาระบุลูกค้า / โครงการ" });
      const actorName = [req.user.fname, req.user.lname].filter(Boolean).join(" ") || req.user.username;
      const now = new Date();
      const doc = await new CalendarEvent({
        quoteOnly: true, quoteRef: ref, unscheduled: true,
        department: departmentOf(req.user) || DEPARTMENT.SERVICE,
        company, site, title, system: str(b.system, 120) || src?.system || "",
        description: str(b.description, 2000),
        start: now, end: now, allDay: true,
        backgroundColor: "#2563eb", textColor: "#ffffff", fontSize: 8,
        userId: req.userId, responsiblePerson: require("../../utils/personMatch").displayNameOf(req.user) || actorName, responsiblePersonId: String(req.userId),
        quotationApplicable: true, approvalStatus: "approved", status: "กำลังดำเนินการ",
        activityLog: [{ userId: String(req.userId), userName: actorName, action: "quotation_created", timestamp: now,
          detail: `เพิ่มใบเสนอราคาแยก${ref ? ` · อิง${ref.kind === "contract" ? "สัญญา" : "งาน"} ${ref.label}` : ""}` }],
      }).save();
      res.status(201).json({ event: doc });
    } catch (err) {
      console.error("❌ เพิ่มใบเสนอราคาแยกไม่สำเร็จ:", err?.message);
      res.status(500).json({ message: "เพิ่มใบเสนอราคาไม่สำเร็จ" });
    }
  });

  router.put("/:id/quote-ref", verifyToken, async (req, res) => {
    try {
      const ev = await CalendarEvent.findById(req.params.id);
      if (!ev || !ev.quoteOnly) return res.status(404).json({ message: "ไม่พบใบเสนอราคานี้" });
      const isFinance = can(req.user, "editFinance");
      if (!isFinance && !isJobParticipant(ev, req.userId, req.user.fname)) return res.status(403).json({ message: "แก้ไขได้เฉพาะผู้รับผิดชอบหรือฝ่ายบริหาร/การเงิน" });
      const b = req.body || {};
      const str = (v, max) => String(v ?? "").trim().slice(0, max);
      const actorName = [req.user.fname, req.user.lname].filter(Boolean).join(" ") || req.user.username;
      const $set = {};
      let detail = "";
      if (b.cancel) {
        // 🔒 ยกเลิกได้เฉพาะแอดมินขึ้นไป (กติกาเดียวกับ PUT /:id/quotation action=cancel ที่หน้าเว็บใช้แล้ว — กู้คืนได้)
        if (!isFinance) return res.status(403).json({ message: "ยกเลิกใบเสนอราคาได้เฉพาะแอดมินขึ้นไป" });
        $set.cancelledAt = new Date(); $set.cancelledBy = actorName; $set.cancelReason = str(b.reason, 300) || "ยกเลิกใบเสนอราคา";
        detail = `ยกเลิกใบเสนอราคาแยก — ${$set.cancelReason}`;
      } else {
        if (b.quoteRef !== undefined) {
          const { ref, src, error } = await quoteRefOf(b.quoteRef);
          if (error) return res.status(404).json({ message: error });
          $set.quoteRef = ref;
          // อิงใหม่ = ลูกค้า/โครงการตามต้นทาง (ตรงกันทั้งระบบ) เว้นแต่ส่งค่ามาเอง
          if (src && b.company === undefined) $set.company = src.company || ev.company;
          if (src && b.site === undefined) $set.site = src.site || ev.site;
          detail = ref ? `เปลี่ยนการอ้างอิงเป็น${ref.kind === "contract" ? "สัญญา" : "งาน"} ${ref.label}` : "ยกเลิกการอ้างอิง (ใบลอย)";
        }
        if (b.company !== undefined) $set.company = str(b.company, 200);
        if (b.site !== undefined) { $set.site = str(b.site, 200); if (!$set.site) return res.status(400).json({ message: "กรุณาระบุลูกค้า / โครงการ" }); }
        if (b.title !== undefined) $set.title = str(b.title, 200) || "ใบเสนอราคา";
        if (b.system !== undefined) $set.system = str(b.system, 120);
        if (b.description !== undefined) $set.description = str(b.description, 2000);
        if (!detail && Object.keys($set).length) detail = "แก้ข้อมูลใบเสนอราคาแยก";
      }
      if (!Object.keys($set).length) return res.json({ event: ev });
      const updated = await CalendarEvent.findByIdAndUpdate(ev._id, {
        $set,
        $push: { activityLog: { userId: String(req.userId), userName: actorName, action: "quotation_updated", detail, timestamp: new Date() } },
      }, { new: true });
      res.json({ event: updated });
    } catch (err) {
      console.error("❌ แก้ใบเสนอราคาแยกไม่สำเร็จ:", err?.message);
      res.status(500).json({ message: "บันทึกไม่สำเร็จ" });
    }
  });

  router.put("/:id/quotation", verifyToken, async (req, res) => {
    try {
      const anchor = await CalendarEvent.findById(req.params.id);
      if (!anchor) return res.status(404).json({ message: "ไม่พบงานนี้" });
      const isFinance = can(req.user, "editFinance");
      if (!isFinance && !isJobParticipant(anchor, req.userId, req.user.fname)) {
        return res.status(403).json({ message: "แก้ไขใบเสนอราคาได้เฉพาะงานที่คุณเกี่ยวข้องเท่านั้น" });
      }
      const body = req.body || {};
      const actorName = [req.user.fname, req.user.lname].filter(Boolean).join(" ") || req.user.username;
      const now = new Date();
      const $set = {};
      const changes = [];
      const str = (v, max) => String(v ?? "").trim().slice(0, max);
      // ได้งานบางใบ: รายการเลขที่ (ไม่ซ้ำ ≤ 20 ใบ) · ยอด ≥ 0 ปัด 2 ตำแหน่ง · ค่าว่าง/ผิด = ไม่ระบุ (ทุกใบ)
      const nosOf = (v) => (Array.isArray(v) ? [...new Set(v.map((x) => str(x, 60)).filter(Boolean))].slice(0, 20) : []);
      const amountOf = (v) => {
        if (v === undefined || v === null || v === "") return null;
        const n = Number(v);
        return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null;
      };
      const baht = (n) => `฿${Number(n).toLocaleString("th-TH", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      // ใบที่ "ไม่ได้" ติ๊กได้งาน → แยกไปติดตามต่อ: { fileIds, nos, amount }
      const splitOf = (v) => {
        if (!v || typeof v !== "object") return null;
        const fileIds = Array.isArray(v.fileIds) ? [...new Set(v.fileIds.map((x) => str(x, 40)).filter(Boolean))].slice(0, 30) : [];
        const nos = nosOf(v.nos);
        return fileIds.length || nos.length ? { fileIds, nos, amount: amountOf(v.amount) } : null;
      };
      const partText = (d) => (d.approvedNos?.length ? ` · อนุมัติ ${d.approvedNos.join(", ")}` : "") + (d.approvedAmount != null ? ` · ยอด ${baht(d.approvedAmount)}` : "");

      if (body.quotationNo !== undefined) { $set.quotationNo = str(body.quotationNo, 60); changes.push("เลขที่"); }
      if (body.quotationDate !== undefined) { $set.quotationDate = parseDay(body.quotationDate); changes.push("วันที่ใบเสนอราคา"); }
      if (body.quotationValidUntil !== undefined) { $set.quotationValidUntil = parseDay(body.quotationValidUntil); changes.push("ยืนราคา"); }
      if (body.quotationVatIncluded !== undefined) $set.quotationVatIncluded = body.quotationVatIncluded === true || body.quotationVatIncluded === "true";
      if (body.quotationContact !== undefined) {
        const c = body.quotationContact || {};
        $set.quotationContact = { name: str(c.name, 120), phone: str(c.phone, 40), email: str(c.email, 120) };
        changes.push("ผู้ติดต่อ");
      }
      // ✅ (19 ต.ค. 2569) แก้/เติมรายละเอียดผลภายหลังได้ (เลข PO · วันที่ลูกค้าตอบ · หมายเหตุ/เหตุผล) โดยไม่เปลี่ยนสถานะ
      if (body.quotationPoNo !== undefined) { $set.quotationPoNo = str(body.quotationPoNo, 60); changes.push("เลข PO"); }
      // ✅ (10 พ.ย. 2569) แก้ใบที่ลูกค้าอนุมัติ/ยอดอนุมัติภายหลัง (เฉพาะใบที่ได้งานแล้ว · ฝ่ายบริหาร/การเงิน)
      if (body.quotationApprovedNos !== undefined || body.quotationApprovedAmount !== undefined) {
        if (!isFinance) return res.status(403).json({ message: "แก้ยอดที่ลูกค้าอนุมัติได้เฉพาะฝ่ายบริหาร/การเงิน" });
        if (anchor.quotationStatus !== "approved") return res.status(409).json({ message: "แก้ยอดอนุมัติได้เฉพาะใบที่ได้งานแล้ว" });
        if (body.quotationApprovedNos !== undefined) $set.quotationApprovedNos = nosOf(body.quotationApprovedNos);
        if (body.quotationApprovedAmount !== undefined) $set.quotationApprovedAmount = amountOf(body.quotationApprovedAmount);
        changes.push("ยอดที่อนุมัติ");
      }
      if (body.quotationDecisionNote !== undefined) {
        $set.quotationDecisionNote = str(body.quotationDecisionNote, 500);
        if (anchor.quotationStatus === "rejected" && !$set.quotationDecisionNote) return res.status(400).json({ message: "กรุณาระบุเหตุผลที่ไม่ได้งาน" });
        changes.push(anchor.quotationStatus === "rejected" ? "เหตุผล" : "หมายเหตุผล");
      }
      if (body.quotationDecisionAt !== undefined) {
        const d = parseDay(body.quotationDecisionAt, true);
        if (d) { $set.quotationDecisionAt = d; changes.push("วันที่ลูกค้าตอบ"); }
      }
      if (body.quotationNextFollowUpAt !== undefined) { $set.quotationNextFollowUpAt = parseDay(body.quotationNextFollowUpAt); changes.push("นัดติดตาม"); }
      if (body.quotationAmount !== undefined) {
        if (!isFinance) return res.status(403).json({ message: "แก้มูลค่าใบเสนอราคาได้เฉพาะฝ่ายบริหาร/การเงิน" });
        const amount = body.quotationAmount === null || body.quotationAmount === "" ? null : Number(body.quotationAmount);
        if (amount !== null && (!Number.isFinite(amount) || amount < 0)) return res.status(400).json({ message: "มูลค่าใบเสนอราคาไม่ถูกต้อง" });
        $set.quotationAmount = amount === null ? null : Math.round(amount * 100) / 100;
        changes.push("มูลค่า");
      }
      const qDate = $set.quotationDate !== undefined ? $set.quotationDate : anchor.quotationDate;
      const qValid = $set.quotationValidUntil !== undefined ? $set.quotationValidUntil : anchor.quotationValidUntil;
      if (qDate && qValid && qValid < qDate) return res.status(400).json({ message: "วันยืนราคาต้องไม่ก่อนวันที่ใบเสนอราคา" });

      // ช่องที่คนแก้เอง = ตรวจแล้ว → เอาออกจากรายการที่ AI เติม (ป้าย "AI" หายเฉพาะช่องนั้น)
      if (anchor.quotationAiFilled?.fields?.length) {
        const touched = ["quotationNo", "quotationDate", "quotationValidUntil", "quotationAmount", "quotationContact"].filter((key) => body[key] !== undefined);
        if (touched.length) $set["quotationAiFilled.fields"] = anchor.quotationAiFilled.fields.filter((f) => !touched.includes(f));
      }
      let log = changes.length ? ["quotation_updated", `แก้ข้อมูลใบเสนอราคา (${changes.join(" · ")})`] : null;
      let pushAfter = null;
      let pushHistory = null;
      let splitAfter = null;
      const action = String(body.action || "");
      if (action) {
        // 🔗 (11 ธ.ค. 2569) ใบเสนอราคาจากระบบ (เอกสารขาย) ที่ผูกงาน = มีใบแล้ว เทียบเท่าแนบไฟล์
        const hasFiles = (anchor.quotationFiles || []).length > 0 || Boolean(anchor.quotationLinked);
        if (action === "send") {
          if (!hasFiles) return res.status(409).json({ message: "ต้องแนบไฟล์ใบเสนอราคา หรือผูกใบเสนอราคาจากเอกสารขาย ก่อนบันทึกว่าส่งลูกค้าแล้ว" });
          Object.assign($set, {
            quotationStatus: "sent", quotationSentAt: parseDay(body.sentAt, true) || now,
            quotationDecisionAt: null, quotationDecisionBy: null, quotationDecisionNote: "", quotationPoNo: "",
            quotationDecisionRequest: null, quotationDecisionApprovedBy: "", quotationDecisionApprovedAt: null,
            quotationApprovedNos: [], quotationApprovedAmount: null,
          });
          log = ["quotation_sent", anchor.quotationStatus ? "ส่งใบเสนอราคา (ฉบับแก้ไข) ให้ลูกค้าอีกครั้ง" : "ส่งใบเสนอราคาให้ลูกค้า"];
        } else if (action === "approve" || action === "reject") {
          if (!anchor.quotationStatus) return res.status(409).json({ message: "ยังไม่ได้บันทึกว่าส่งใบเสนอราคาให้ลูกค้า" });
          if (["approved", "rejected"].includes(anchor.quotationStatus)) return res.status(409).json({ message: "ใบนี้บันทึกผลแล้ว" });
          const note = str(body.decisionNote, 500);
          if (action === "reject" && !note) return res.status(400).json({ message: "กรุณาระบุเหตุผลที่ลูกค้าปฏิเสธ" });
          const decision = {
            action, decidedAt: parseDay(body.decidedAt, true) || now, poNo: action === "approve" ? str(body.poNo, 60) : "", note,
            approvedNos: action === "approve" ? nosOf(body.approvedNos) : [],
            approvedAmount: action === "approve" ? amountOf(body.approvedAmount) : null,
            split: action === "approve" ? splitOf(body.split) : null,
          };
          const label = action === "approve" ? "ได้งาน" : "ไม่ได้งาน";
          if (!isFinance) {
            // ✅ ไม่ใช่แอดมิน = ส่งคำขอ รออนุมัติ — สถานะใบยังไม่เปลี่ยน (ยังนับติดตามต่อ)
            if (anchor.quotationDecisionRequest?.action) return res.status(409).json({ message: "มีคำขอรออนุมัติอยู่แล้ว — ยกเลิกคำขอเดิมก่อน" });
            $set.quotationDecisionRequest = { ...decision, by: actorName, byId: String(req.userId), at: now };
            log = ["quotation_decision_requested", `ขอบันทึกผล "${label}" — รอแอดมินอนุมัติ${decision.poNo ? ` (PO ${decision.poNo})` : ""}${partText(decision)}${note ? ` · ${note}` : ""}`];
            pushAfter = () => sendPushToRoles(financeRanks(), {
              title: `🧾 ${actorName} ขออนุมัติผลใบเสนอราคา: ${label}`,
              body: `${[anchor.company, anchor.site].filter(Boolean).join(" · ") || anchor.title || "ใบเสนอราคา"}${anchor.quotationNo ? ` · ${anchor.quotationNo}` : ""}${note ? ` · ${note}` : ""}`,
              url: `/finance?tab=quotations&jobId=${anchor._id}`,
              tag: `quotation-decision-${anchor._id}`,
              renotify: true,
            }, [String(req.userId)]);
          } else {
            Object.assign($set, applyDecision(decision, actorName, actorName, now));
            splitAfter = decision.split ? decision : null;
            const others = [anchor.responsiblePersonId, anchor.userId].filter((u) => u && String(u) !== String(req.userId)).map(String);
            if (others.length) {
              pushAfter = () => sendPushToUsers(others, {
                title: `${action === "approve" ? "🎉" : "📕"} ใบเสนอราคา: ${label}`,
                body: `${[anchor.company, anchor.site].filter(Boolean).join(" · ")}${anchor.quotationNo ? ` · ${anchor.quotationNo}` : ""}${decision.poNo ? ` · PO ${decision.poNo}` : ""}${note ? ` · ${note}` : ""} · บันทึกโดย ${actorName}`,
                url: `/finance?tab=quotations&jobId=${anchor._id}`, tag: `quotation-decision-${anchor._id}`,
              });
            }
            log = action === "approve"
              ? ["quotation_approved", `ลูกค้าอนุมัติใบเสนอราคา${decision.poNo ? ` (PO ${decision.poNo})` : ""}${partText(decision)}`]
              : ["quotation_rejected", `ลูกค้าปฏิเสธใบเสนอราคา — ${note}`];
          }
        } else if (action === "approveRequest" || action === "rejectRequest") {
          // ✅ แอดมินพิจารณาคำขอบันทึกผล
          if (!isFinance) return res.status(403).json({ message: "อนุมัติผลใบเสนอราคาได้เฉพาะฝ่ายบริหาร/การเงิน" });
          const r = anchor.quotationDecisionRequest;
          if (!r?.action) return res.status(409).json({ message: "ไม่มีคำขอที่รออนุมัติ (อาจถูกยกเลิกหรืออนุมัติไปแล้ว)" });
          const label = requestLabel(r);
          if (action === "approveRequest" && r.action === "cancel") {
            Object.assign($set, applyCancel(str(r.note, 300), actorName, req.userId, anchor.quotationStatus, now));
            log = ["quotation_cancelled", `อนุมัติยกเลิกใบเสนอราคา ตามคำขอของ ${r.by || "-"} — ${str(r.note, 300)}`];
            pushAfter = () => r.byId && sendPushToUsers([r.byId], {
              title: "✅ อนุมัติยกเลิกใบเสนอราคาแล้ว",
              body: `${[anchor.company, anchor.site].filter(Boolean).join(" · ")}${anchor.quotationNo ? ` · ${anchor.quotationNo}` : ""} · โดย ${actorName}`,
              url: `/finance?tab=quotations&jobId=${anchor._id}`, tag: `quotation-decision-${anchor._id}`,
            });
          } else if (action === "approveRequest") {
            // แอดมินแก้ PO/หมายเหตุ/วันที่ตอนอนุมัติได้ (ไม่ส่ง = ตามคำขอ)
            const decision = {
              action: r.action,
              decidedAt: parseDay(body.decidedAt, true) || (r.decidedAt ? new Date(r.decidedAt) : now),
              poNo: r.action === "approve" ? (body.poNo !== undefined ? str(body.poNo, 60) : str(r.poNo, 60)) : "",
              note: body.decisionNote !== undefined ? str(body.decisionNote, 500) : str(r.note, 500),
              // แอดมินแก้ใบที่อนุมัติ/ยอดได้ตอนอนุมัติ (ไม่ส่ง = ตามคำขอ)
              approvedNos: r.action === "approve" ? (body.approvedNos !== undefined ? nosOf(body.approvedNos) : nosOf(r.approvedNos)) : [],
              approvedAmount: r.action === "approve" ? (body.approvedAmount !== undefined ? amountOf(body.approvedAmount) : amountOf(r.approvedAmount)) : null,
              split: r.action === "approve" ? (body.split !== undefined ? splitOf(body.split) : splitOf(r.split)) : null,
            };
            if (decision.action === "reject" && !decision.note) return res.status(400).json({ message: "กรุณาระบุเหตุผลที่ไม่ได้งาน" });
            Object.assign($set, applyDecision(decision, r.by || actorName, actorName, now));
            splitAfter = decision.split ? decision : null;
            log = [r.action === "approve" ? "quotation_approved" : "quotation_rejected", `อนุมัติผล "${label}" ตามคำขอของ ${r.by || "-"}${decision.poNo ? ` (PO ${decision.poNo})` : ""}${partText(decision)}${decision.note ? ` · ${decision.note}` : ""}`];
            pushAfter = () => r.byId && sendPushToUsers([r.byId], {
              title: `✅ อนุมัติผลใบเสนอราคาแล้ว: ${label}`,
              body: `${[anchor.company, anchor.site].filter(Boolean).join(" · ")}${anchor.quotationNo ? ` · ${anchor.quotationNo}` : ""} · โดย ${actorName}`,
              url: `/finance?tab=quotations&jobId=${anchor._id}`, tag: `quotation-decision-${anchor._id}`,
            });
          } else {
            const reason = str(body.reason, 300);
            if (!reason) return res.status(400).json({ message: "กรุณาระบุเหตุผลที่ไม่อนุมัติ" });
            $set.quotationDecisionRequest = null;
            log = ["quotation_decision_request_rejected", `ไม่อนุมัติ${requestName(r)} ของ ${r.by || "-"} — ${reason}`];
            pushAfter = () => r.byId && sendPushToUsers([r.byId], {
              title: `↩️ ไม่อนุมัติ${requestName(r)}`,
              body: `${[anchor.company, anchor.site].filter(Boolean).join(" · ")} · ${reason} · โดย ${actorName}`,
              url: `/finance?tab=quotations&jobId=${anchor._id}`, tag: `quotation-decision-${anchor._id}`,
            });
          }
        } else if (action === "cancelRequest") {
          const r = anchor.quotationDecisionRequest;
          if (!r?.action) return res.status(409).json({ message: "ไม่มีคำขอที่รออนุมัติ" });
          if (!isFinance && String(r.byId) !== String(req.userId)) return res.status(403).json({ message: "ยกเลิกได้เฉพาะคนที่ส่งคำขอ" });
          $set.quotationDecisionRequest = null;
          log = ["quotation_decision_request_cancelled", `ถอน${requestName(r)}`];
        } else if (action === "revise") {
          // ✅ (26 ต.ค. 2569) ลูกค้าให้แก้ไข → ออกใบเสนอราคาฉบับใหม่ · ฉบับเดิมเก็บเป็นประวัติ (ล็อก) · แนบฉบับใหม่แล้วเริ่มนับติดตามใหม่
          const st = anchor.quotationStatus;
          if (!["sent", "rejected", "approved"].includes(st)) {
            return res.status(409).json({ message: st === "revising" ? "กำลังออกฉบับแก้ไขอยู่แล้ว — แนบไฟล์ฉบับใหม่ได้เลย" : "ใบนี้ยังไม่ได้ส่งลูกค้า — แก้/เปลี่ยนไฟล์ได้เลย ไม่ต้องออกฉบับใหม่" });
          }
          if (st === "approved" && !isFinance) return res.status(403).json({ message: "ใบที่ได้งานแล้ว ออกฉบับแก้ไขได้เฉพาะฝ่ายบริหาร/การเงิน" });
          if (anchor.quotationDecisionRequest?.action) return res.status(409).json({ message: "มีคำขอรออนุมัติอยู่ — ยกเลิกคำขอก่อนออกฉบับแก้ไข" });
          const reason = str(body.reason, 300);
          if (!reason) return res.status(400).json({ message: "กรุณาระบุสิ่งที่ลูกค้าขอแก้ไข" });
          const rev = Number(anchor.quotationRevision) || 0;
          const groupFilter = anchor.jobGroupId ? { jobGroupId: anchor.jobGroupId } : { _id: anchor._id };
          const sessions = await CalendarEvent.find(groupFilter).select("quotationFiles").lean();
          const oldFiles = sessions.flatMap((s) => s.quotationFiles || []).filter((f) => !f.supersededAt);
          if (!oldFiles.length && !anchor.quotationLinked) return res.status(409).json({ message: "ไม่พบไฟล์ใบเสนอราคาฉบับปัจจุบัน" });
          pushHistory = {
            rev, quotationNo: anchor.quotationNo || "", amount: anchor.quotationAmount ?? null,
            quotationDate: anchor.quotationDate || null, sentAt: anchor.quotationSentAt || null, status: st,
            decisionNote: anchor.quotationDecisionNote || "", poNo: anchor.quotationPoNo || "",
            followUps: (anchor.quotationFollowUps || []).filter((f) => (Number(f.revision) || 0) === rev).length,
            files: oldFiles.map((f) => ({ _id: String(f._id), fileName: f.fileName, fileUrl: f.fileUrl, fileType: f.fileType })),
            reason, by: actorName, byId: String(req.userId), at: now,
          };
          // ไฟล์ฉบับเดิมทุกวันของงาน → ประทับว่าถูกแทนแล้ว (ยังดู/ดาวน์โหลดได้ ลบไม่ได้)
          await CalendarEvent.updateMany(
            { ...groupFilter, "quotationFiles.0": { $exists: true } },
            { $set: { "quotationFiles.$[f].supersededAt": now } },
            { arrayFilters: [{ "f.supersededAt": null }] },
          );
          Object.assign($set, {
            quotationRevision: rev + 1, quotationStatus: "revising", quotationSentAt: null,
            quotationDecisionAt: null, quotationDecisionBy: null, quotationDecisionNote: "", quotationPoNo: "",
            quotationNextFollowUpAt: null, quotationDecisionRequest: null, quotationDecisionApprovedBy: "", quotationDecisionApprovedAt: null,
            quotationApprovedNos: [], quotationApprovedAmount: null,
            // ให้ AI อ่านเลขที่/วันที่/มูลค่า/ผู้ติดต่อจากฉบับใหม่ทับค่าฉบับเดิม (แก้เองทีหลังได้)
            quotationAiFilled: { ...(anchor.toObject().quotationAiFilled || {}), fields: ["quotationNo", "quotationDate", "quotationValidUntil", "quotationAmount", "quotationContact"] },
          });
          log = ["quotation_revising", `ออกใบเสนอราคาฉบับแก้ไข Rev.${rev + 1} — ลูกค้าขอแก้: ${reason} (ฉบับเดิม Rev.${rev}${anchor.quotationNo ? ` ${anchor.quotationNo}` : ""} เก็บเป็นประวัติ)`];
          pushAfter = () => {
            const payload = {
              title: `✏️ ${actorName} ออกใบเสนอราคาฉบับแก้ไข Rev.${rev + 1}`,
              body: `${[anchor.company, anchor.site].filter(Boolean).join(" · ") || anchor.title || "ใบเสนอราคา"}${anchor.quotationNo ? ` · เดิม ${anchor.quotationNo}` : ""}\nลูกค้าขอแก้: ${reason}`,
              url: `/finance?tab=quotations&jobId=${anchor._id}`, tag: `quotation-revise-${anchor._id}`,
            };
            const others = [anchor.responsiblePersonId, anchor.userId].filter((u) => u && String(u) !== String(req.userId)).map(String);
            return Promise.all([others.length ? sendPushToUsers(others, payload) : null, sendPushToRoles(financeRanks(), payload, [String(req.userId), ...others])]);
          };
        } else if (action === "requestCancel") {
          // 🆕 (25 ธ.ค. 2569 ผู้ใช้: "มีปุ่มให้ช่าง ขอยกเลิกใบนี้พร้อมเหตุผล") ช่างส่งคำขอ → แอดมินอนุมัติ/ไม่อนุมัติ
          //    ช่องคำขอเดียวกับ ได้งาน/ไม่ได้งาน (มีคำขอค้างได้ทีละเรื่อง) · สถานะใบยังไม่เปลี่ยนจนกว่าอนุมัติ
          if (anchor.quotationStatus === "cancelled") return res.status(409).json({ message: "ใบนี้ยกเลิกไปแล้ว" });
          if (anchor.quotationDecisionRequest?.action) return res.status(409).json({ message: "มีคำขอรออนุมัติอยู่แล้ว — ยกเลิกคำขอเดิมก่อน" });
          const reason = str(body.reason, 300);
          if (!reason) return res.status(400).json({ message: "กรุณาระบุเหตุผลที่ขอยกเลิก" });
          $set.quotationDecisionRequest = { action: "cancel", note: reason, by: actorName, byId: String(req.userId), at: now };
          log = ["quotation_cancel_requested", `ขอยกเลิกใบเสนอราคา — รอแอดมินอนุมัติ · ${reason}`];
          pushAfter = () => sendPushToRoles(financeRanks(), {
            title: `🧾 ${actorName} ขอยกเลิกใบเสนอราคา`,
            body: `${[anchor.company, anchor.site].filter(Boolean).join(" · ") || anchor.title || "ใบเสนอราคา"}${anchor.quotationNo ? ` · ${anchor.quotationNo}` : ""} · ${reason}`,
            url: `/finance?tab=quotations&jobId=${anchor._id}`, tag: `quotation-decision-${anchor._id}`, renotify: true,
          }, [String(req.userId)]);
        } else if (action === "cancel") {
          /**
           * 🆕 (19 ธ.ค. 2569 ผู้ใช้: "หน้านี้ให้มีปุ่มลบ หรือยกเลิกรายการได้ด้วย เนื่องจากบางทีการอัพเดตมันไม่ทัน")
           *    ยกเลิกการติดตาม — ไม่ลบงาน/ไฟล์ (รายการนี้คือ "งาน" ที่มีใบเสนอราคา) แค่เลิกนับติดตาม เลิกเตือน
           *    และเอาออกจากรายการที่ต้องตาม · ต้องใส่เหตุผล · เก็บสถานะเดิมไว้กู้คืน
           *    🔒 (19 ธ.ค. 2569 ผู้ใช้: "การยกเลิกให้ทำได้แค่ admin ขึ้นไป ช่างทำเองไม่ได้") — เฉพาะ editFinance (แอดมิน · ผู้อำนวยการ · ผู้จัดการ)
           */
          if (!isFinance) return res.status(403).json({ message: "ยกเลิกการติดตามได้เฉพาะแอดมินขึ้นไป" });
          if (anchor.quotationStatus === "cancelled") return res.status(409).json({ message: "รายการนี้ยกเลิกการติดตามไปแล้ว" });
          const reason = str(body.reason, 300);
          if (!reason) return res.status(400).json({ message: "กรุณาระบุเหตุผลที่ยกเลิกการติดตาม" });
          Object.assign($set, applyCancel(reason, actorName, req.userId, anchor.quotationStatus, now));
          log = ["quotation_cancelled", `ยกเลิกการติดตามใบเสนอราคา — ${reason}`];
        } else if (action === "restore") {
          // กู้คืนรายการที่ยกเลิกการติดตาม → กลับเป็นสถานะเดิม (ไม่มี = ให้ระบบเริ่มนับใหม่ตามไฟล์ที่มี)
          if (anchor.quotationStatus !== "cancelled") return res.status(409).json({ message: "รายการนี้ไม่ได้ถูกยกเลิกการติดตาม" });
          const c = anchor.quotationCancel || {};
          if (!isFinance) return res.status(403).json({ message: "กู้คืนการติดตามได้เฉพาะแอดมินขึ้นไป" });
          const prev = ["sent", "approved", "rejected", "revising"].includes(c.prevStatus) ? c.prevStatus : null;
          Object.assign($set, { quotationStatus: prev, quotationCancel: null });
          log = ["quotation_restored", `กู้คืนการติดตามใบเสนอราคา${c.reason ? ` (ที่เคยยกเลิกเพราะ: ${c.reason})` : ""}`];
        } else if (action === "reset") {
          if (!isFinance) return res.status(403).json({ message: "ย้อนสถานะใบเสนอราคาได้เฉพาะฝ่ายบริหาร/การเงิน" });
          Object.assign($set, {
            quotationStatus: null, quotationSentAt: null, quotationDecisionAt: null, quotationDecisionBy: null,
            quotationDecisionNote: "", quotationPoNo: "", quotationNextFollowUpAt: null,
            quotationDecisionRequest: null, quotationDecisionApprovedBy: "", quotationDecisionApprovedAt: null,
            quotationApprovedNos: [], quotationApprovedAmount: null,
          });
          log = ["quotation_reset", "ย้อนสถานะใบเสนอราคากลับเป็น \"ยังไม่ส่งลูกค้า\""];
        } else {
          return res.status(400).json({ message: "คำสั่งไม่ถูกต้อง" });
        }
      }
      if (!Object.keys($set).length) return res.status(400).json({ message: "ไม่มีข้อมูลที่จะบันทึก" });

      // ✅ งานหลายวัน (jobGroupId เดียวกัน) = ใบเสนอราคาใบเดียว — บันทึกทุกวันของงานพร้อมกัน
      const filter = anchor.jobGroupId ? { jobGroupId: anchor.jobGroupId } : { _id: anchor._id };
      await CalendarEvent.updateMany(filter, pushHistory ? { $set, $push: { quotationRevisions: pushHistory } } : { $set });
      if (log) {
        await CalendarEvent.updateOne({ _id: anchor._id }, {
          $push: { activityLog: { action: log[0], detail: log[1], userId: String(req.userId), userName: actorName, timestamp: now } },
        });
      }
      // ✅ (10 พ.ย. 2569) ได้งานบางใบ → แยกใบที่เหลือไปติดตามต่อ (ไม่ปิดทั้งก้อน)
      if (splitAfter) {
        try { await splitRemainingQuotes(anchor, splitAfter, { actorName, userId: req.userId, now }); }
        catch (e) { console.error("❌ แยกใบเสนอราคาที่เหลือไม่สำเร็จ:", e?.message); }
      }
      // แก้ผล (reset) แล้วใบที่มีไฟล์อยู่ → เริ่มนับติดตามต่อทันที (กลับไป "รอลูกค้าตอบ") ไม่ค้างที่ "กำลังเริ่มนับ"
      if (action === "reset" || (action === "restore" && !$set.quotationStatus)) await require("../../services/quotationAutoStart").syncQuotationStartSafe({ ids: [anchor._id] });
      // 🔗 ผลที่บันทึกที่นี่ → ใบเสนอราคาในเอกสารขายของงาน (อนุมัติ/ปฏิเสธ/ย้อนกลับ) ให้ตรงกันทั้งสองฝั่ง
      const decided = $set.quotationStatus;
      if (anchor.quotationLinked && (action === "reset" || ((decided === "approved" || decided === "rejected") && ["approve", "reject", "approveRequest"].includes(action)))) {
        try {
          await require("../../services/jobLinkSync").pushDecision(anchor._id, action === "reset" ? "reset" : decided === "approved" ? "approve" : "reject", { by: actorName, approvedNos: $set.quotationApprovedNos || [] });
          await require("../../services/jobLinkSync").syncSafe(anchor._id);
        } catch (e) { console.error("❌ อัปเดตใบเสนอราคาในเอกสารขายไม่สำเร็จ:", e?.message); }
      }
      if (pushAfter) Promise.resolve().then(pushAfter).catch((e) => console.error("❌ Push (quotation decision):", e?.message));
      const event = await CalendarEvent.findById(anchor._id).lean();
      res.json({ event });
    } catch (err) {
      console.error("❌ บันทึกใบเสนอราคาไม่สำเร็จ:", err);
      res.status(500).json({ message: "บันทึกใบเสนอราคาไม่สำเร็จ" });
    }
  });

  // ✅ จัดหมวดหมู่งานที่ไม่มี contractGroupId — "" (ยังไม่จัดกลุ่ม) / "general" (งานทั่วไป) / "project"
  // (งานโปรเจค) เฉพาะงานที่ไม่มี contractGroupId เท่านั้นที่จัดหมวดหมู่นี้ได้ ก่อนจัดจะแสดงเป็น "งานเก่า
  // ในระบบที่ยังไม่จัดกลุ่ม" เสมอ (ดูหน้า "ภาพรวมงาน" ContractOverview.js) — เฉพาะแอดมิน/manager เหมือน
  // route จัดการสัญญาอื่นๆ ในไฟล์นี้ ไม่ผูกกับสิทธิ์ความเป็นเจ้าของ/ผู้ถูกมอบหมายแบบ PUT /:id ทั่วไป
  // เพราะเป็นการจัดหมวดหมู่เชิงบริหารจัดการ
  // (เดิมชื่อ "/general" รับแค่ true/false สำหรับ "งานทั่วไป" อย่างเดียว — เปลี่ยนเป็น "/classify" รองรับ
  // 3 หมวดหมู่แทน ตอนนี้ยังไม่มีใครเรียก path เดิมนอกจากหน้านี้ จึงเปลี่ยน path ตรงๆ ได้เลยไม่ต้องเก็บของเก่าไว้คู่กัน)
  /**
   * ✅ ขั้นตอนนัดหมายฝ่ายขาย (7 ต.ค. 2569 ผู้ใช้: "เซลเข้างานแล้ว จะกดเข้าพบแล้ว และปิดงาน ต้องให้อัพรูปหน้างานก่อน")
   *    นัดหมายแล้ว → เข้าพบแล้ว (ต้องมีรูปหน้างาน ≥ 1) → ปิดงานแล้ว (ต้องมีรูป + ผลการเข้าพบ)
   *    เลื่อนนัด / ยกเลิกนัด ได้ตลอดก่อนปิดงาน · เปิดงานที่ปิดแล้วอีกครั้งได้เฉพาะแอดมิน/ผู้จัดการ
   *    สิทธิ์: เจ้าของนัด/ผู้เกี่ยวข้อง หรือแอดมิน/ผู้จัดการ
   */
  const SALES_FLOW = ["นัดหมายแล้ว", "เข้าพบแล้ว", "ปิดงานแล้ว", "เลื่อนนัด", "ยกเลิกนัด"];
  router.put("/:id/sales-status", verifyToken, async (req, res) => {
    try {
      const event = await CalendarEvent.findById(req.params.id);
      if (!event) return res.status(404).json({ message: "ไม่พบนัดหมายนี้" });
      if (event.department !== "sales") return res.status(400).json({ message: "ใช้ได้กับนัดหมายฝ่ายขายเท่านั้น" });

      const isAdminOrManager = can(req.user, "editAnyJob");
      if (!isAdminOrManager && !isJobParticipant(event, req.userId, req.user.fname)) {
        return res.status(403).json({ message: "คุณไม่มีสิทธิ์แก้ไขนัดหมายนี้" });
      }

      const status = String(req.body.status || "").trim();
      const hasResult = typeof req.body.visitResult === "string";
      const visitResult = hasResult ? req.body.visitResult.trim().slice(0, 4000) : (event.visitResult || "");
      if (status && !SALES_FLOW.includes(status)) return res.status(400).json({ message: "สถานะไม่ถูกต้อง" });

      const photos = (event.sitePhotoFiles || []).length;
      const by = [req.user?.fname, req.user?.lname].filter(Boolean).join(" ") || req.user?.username || "";
      const set = {};
      if (hasResult) set.visitResult = visitResult;

      if (status && status !== event.status) {
        if (event.status === "ปิดงานแล้ว" && !isAdminOrManager) {
          return res.status(403).json({ message: "นัดนี้ปิดงานแล้ว — เปิดใหม่ได้เฉพาะแอดมิน/ผู้จัดการ" });
        }
        if ((status === "เข้าพบแล้ว" || status === "ปิดงานแล้ว") && photos === 0) {
          return res.status(400).json({ message: "ต้องแนบรูปหน้างานอย่างน้อย 1 รูปก่อน" });
        }
        if (status === "ปิดงานแล้ว" && !visitResult) {
          return res.status(400).json({ message: "กรุณาสรุปผลการเข้าพบก่อนปิดงาน" });
        }
        set.status = status;
        set.manualStatus = true;
        if (status === "เข้าพบแล้ว" || (status === "ปิดงานแล้ว" && !event.visitedAt)) {
          set.visitedAt = event.visitedAt || new Date();
          set.visitedBy = event.visitedBy || by;
        }
        if (status === "ปิดงานแล้ว") { set.salesClosedAt = new Date(); set.salesClosedBy = by; }
        else { set.salesClosedAt = null; set.salesClosedBy = ""; }
        if (status === "นัดหมายแล้ว" || status === "เลื่อนนัด" || status === "ยกเลิกนัด") {
          set.visitedAt = null; set.visitedBy = "";
        }
      } else if (event.status === "ปิดงานแล้ว" && hasResult && !isAdminOrManager) {
        return res.status(403).json({ message: "นัดนี้ปิดงานแล้ว แก้ผลการเข้าพบไม่ได้" });
      }

      const updated = await CalendarEvent.findByIdAndUpdate(event._id, { $set: set }, { new: true }).lean();
      res.json({ event: updated });
    } catch (error) {
      console.error("❌ Error updating sales status:", error);
      res.status(500).json({ message: "บันทึกสถานะไม่สำเร็จ" });
    }
  });

  router.put("/:id/classify", verifyToken, async (req, res) => {
    try {
      if (!can(req.user, "editAnyJob")) {
        return res.status(403).json({ message: "เฉพาะแอดมิน/manager เท่านั้นที่จัดหมวดหมู่งานได้" });
      }
      const { id } = req.params;
      const { classification } = req.body;
      if (!["", "general", "project"].includes(classification)) {
        return res.status(400).json({ message: "ประเภทหมวดหมู่ไม่ถูกต้อง" });
      }

      const target = await CalendarEvent.findById(id);
      if (!target) {
        return res.status(404).json({ message: "ไม่พบงานนี้" });
      }
      if (target.contractGroupId) {
        return res.status(400).json({ message: "งานนี้ผูกกับสัญญาอยู่แล้ว ไม่สามารถจัดหมวดหมู่นี้ได้" });
      }

      // 🐛 BUG ที่แก้ (จัดหมวดหมู่แล้วไม่ครบทุกวันของงานเดียวกัน): เดิมอัปเดตแค่ document เดียวตาม id
      // ที่ส่งมา — แต่ "งานที่เข้าหลายวันไม่ติดกัน" เป็นหลาย document ที่ผูกกันด้วย jobGroupId และหมวดหมู่
      // เป็นคุณสมบัติของ "ทั้งงาน" ไม่ใช่ของวันใดวันหนึ่ง — ฝั่งจอ (ContractOverview) ต้องวนยิงเองทีละ
      // document ถึงจะครบ ซึ่งพลาดได้ง่ายและไม่ช่วยอะไรกับข้อมูลที่ปนกันอยู่แล้ว
      // ✅ อัปเดตทั้งกลุ่มในคำสั่งเดียวเสมอ — กันหมวดหมู่ปนกันเองภายในงานเดียว และเป็นตัว "ซ่อม" ข้อมูลเก่า
      // ที่ปนไปแล้วด้วย (กดจัดหมวดหมู่ซ้ำอีกครั้งเดียว ทุกวันในงานนั้นจะกลับมาตรงกันทั้งหมด)
      const groupFilter = target.jobGroupId
        ? { jobGroupId: target.jobGroupId, contractGroupId: { $in: [null, ""] } }
        : { _id: id };
      await CalendarEvent.updateMany(groupFilter, { $set: { jobClassification: classification } });

      const updated = await CalendarEvent.findById(id).lean();
      res.json({ event: updated });
    } catch (error) {
      console.error("❌ Error classifying event:", error);
      res.status(500).send("Internal Server Error");
    }
  });

  // ✅ อนุมัติ/ไม่อนุมัติงานที่ช่าง/เซล (ใครก็ตามที่ไม่ใช่แอดมิน/manager) เป็นคนสร้าง — ดู
  // approvalStatus/POST //POST /draft ที่ตั้งค่า "pending" ไว้ตั้งแต่ตอนสร้าง เฉพาะแอดมิน/manager
  // เท่านั้นที่ตัดสินใจได้ ต้องอยู่ก่อน PUT /:id (path 1 segment เหมือนกันแค่ ":id" vs ":id/approval"
  // ไม่ชนกันอยู่แล้วเพราะ /:id/approval มี 2 segment — แต่วางไว้ก่อนตามธรรมเนียมไฟล์นี้ที่ให้ route
  // เฉพาะเจาะจงกว่ามาก่อนเสมอ)
  router.put("/:id/approval", verifyToken, async (req, res) => {
    try {
      if (!can(req.user, "approveJobs")) {
        return res.status(403).json({ message: "เฉพาะแอดมิน/manager เท่านั้นที่อนุมัติงานได้" });
      }
      const { id } = req.params;
      const { decision, reason } = req.body;
      if (!["approve", "reject"].includes(decision)) {
        return res.status(400).json({ message: "กรุณาระบุผลการอนุมัติ" });
      }

      const target = await CalendarEvent.findById(id);
      if (!target) {
        return res.status(404).json({ message: "ไม่พบงานนี้" });
      }
      // ✅ กันแอดมิน 2 คนกดตัดสินใจงานเดียวกันซ้ำ (race) — ตัดสินใจได้แค่ตอนยัง "pending" เท่านั้น
      if (target.approvalStatus !== "pending") {
        return res.status(400).json({ message: "งานนี้ไม่ได้อยู่ระหว่างรออนุมัติ" });
      }

      const approverName = [req.user?.fname, req.user?.lname].filter(Boolean).join(" ") || req.user?.username || "แอดมิน";
      const update = decision === "approve"
        ? {
            approvalStatus: "approved",
            approvalDecidedAt: new Date(),
            approvalDecidedBy: approverName,
            // ✅ ล้างเหตุผลไม่อนุมัติรอบก่อนหน้าทิ้ง (ถ้ามี จากรอบ reject → แก้ไข → resubmit → approve)
            // กันข้อความเก่าค้างอยู่ทั้งที่อนุมัติไปแล้วจริง
            approvalRejectReason: "",
          }
        : {
            approvalStatus: "rejected",
            approvalDecidedAt: new Date(),
            approvalDecidedBy: approverName,
            approvalRejectReason: reason || "",
          };

      // ✅ งานที่เข้าหลายวันไม่ติดกัน (ผูกด้วย jobGroupId เดียวกัน) ต้องตัดสินใจพร้อมกันทั้งกลุ่ม ไม่ใช่
      // แค่ document เดียว ไม่งั้นวันอื่นๆ ของงานเดียวกันจะค้างสถานะ "รออนุมัติ" ทั้งที่จริงตัดสินใจไปแล้ว
      const filter = target.jobGroupId ? { jobGroupId: target.jobGroupId } : { _id: id };
      await CalendarEvent.updateMany(filter, { $set: update });
      const events = await CalendarEvent.find(filter);

      // ✅ แจ้งผู้ขออนุมัติเสมอ (ทั้งอนุมัติและไม่อนุมัติ) — ใช้ลำดับ fallback เดียวกับที่อื่นในไฟล์นี้:
      // คนที่ขออนุมัติจริง (approvalRequestedByUserId) → คนสร้าง (userId) → ผู้รับผิดชอบ (resPerson)
      const notifyUserId = target.approvalRequestedByUserId || target.userId || target.resPerson;
      if (notifyUserId) {
        const jobLabel = `${target.title || "งาน"} · ${target.company || "-"}${target.site ? " - " + target.site : ""}`;
        sendPushToUsers(notifyUserId, {
          title: decision === "approve" ? "✅ งานของคุณได้รับการอนุมัติแล้ว" : "❌ งานของคุณไม่ได้รับการอนุมัติ",
          body: decision === "approve" ? jobLabel : `${jobLabel}${reason ? " · เหตุผล: " + reason : ""}`,
          url: `/operation/${id}`,
          tag: `approval-decided-${target.jobGroupId || id}`,
          renotify: true,
        }).catch((err) => console.error("❌ Push notify error (approval-decided):", err));

        // ✅ เดิม POST / เลื่อนการแจ้งเตือน "มอบหมายงานใหม่ให้คุณ" มาไว้ตรงนี้แทน (ดูคอมเมนต์ที่นั่น) —
        // แจ้งเฉพาะตอนอนุมัติ (ไม่ใช่ตอนสร้าง) และเฉพาะเมื่อมีคนรับผิดชอบจริงที่ไม่ใช่ตัวผู้ขอเอง
        if (decision === "approve" && target.resPerson && target.resPerson !== notifyUserId) {
          sendPushToUsers(target.resPerson, {
            title: `📋 ${approverName} อนุมัติและมอบหมายงานให้คุณ`,
            body: jobLabel,
            url: `/operation/${id}`,
            tag: `approval-decided-${target.jobGroupId || id}`,
            renotify: true,
          }).catch((err) => console.error("❌ Push notify error (approval-assign):", err));
        }
      }

      res.json({ events });
    } catch (error) {
      console.error("❌ Error deciding job approval:", error);
      res.status(500).send("Internal Server Error");
    }
  });
};

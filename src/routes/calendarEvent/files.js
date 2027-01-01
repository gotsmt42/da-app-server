/**
 * แนบไฟล์เข้างาน / ลบไฟล์ออกจากงาน (อัปโหลดขึ้น Cloudinary)
 *
 * แยกออกมาจาก routes/calendarEvent.js เดิมที่ยาว 2,708 บรรทัดในไฟล์เดียว (29 route)
 * ⚠️ ลำดับการประกาศ route ภายในไฟล์นี้ = ลำดับเดิม ห้ามสลับ (ดูเหตุผลที่ index.js)
 */
const { syncQuotationStartSafe, restartRevisedQuotationSafe } = require("../../services/quotationAutoStart");
const {
  CalendarEvent,
  verifyToken,
  can,
  upload,
  cloudinary,
  streamifier,
  isJobParticipant,
} = require("./shared");
const { planFileEdit, PATCH_FIELDS } = require("../../services/jobFileEdit");
const { ALLOWED_TYPES, ALLOWED_IMAGE_TYPES } = require("../../config/upload");
const { userName } = require("../../services/mentions");
const chatNotify = require("../../services/chatNotify");
const crypto = require("crypto");

/** ชนิดเอกสารของนัดเซล (salesDocFiles.docType) */
const SALES_DOC_TYPES = ["quotation", "other"];
const salesDocType = (v) => (SALES_DOC_TYPES.includes(String(v)) ? String(v) : "other");
const salesDocNote = (v) => String(v || "").trim().slice(0, 1000);

/**
 * เอกสารของนัดเซล (type=salesDoc) — เฉพาะนัดฝ่ายขาย · เจ้าของนัด/ผู้รับผิดชอบ หรือแอดมิน/ผู้จัดการ
 * ✅ (18 พ.ย. 2569) แนบได้ตลอด รวมหลังปิดงาน (ตามใบเสนอราคาย้อนหลัง) · คืนข้อความ error หรือ "" = ผ่าน
 */
function salesDocDenied(event, req) {
  if (event.department !== "sales") return "แนบเอกสารแบบนี้ได้เฉพาะนัดหมายฝ่ายขาย";
  if (can(req.user, "editAnyJob") || isJobParticipant(event, req.userId, req.user?.fname)) return "";
  return "คุณไม่มีสิทธิ์แนบเอกสารในนัดหมายนี้";
}

/** 🔒 (1 ม.ค. 2570) รูปหน้างาน/ไฟล์ในแชท: คนในงาน · คนที่เห็นทุกงาน · คนที่ถูกเพิ่มเข้าแชท — เดิมใครล็อกอินก็แนบเข้างานไหนก็ได้ถ้ารู้รหัสงาน */
async function photoDenied(event, req) {
  const inJob = (e) => chatNotify.canSee(req.user, req.userId, e);
  if (can(req.user, "editAnyJob") || inJob(event)) return false;
  // งานหลายวัน: มีชื่อวันไหนก็อยู่ในแชทเดียวกัน แนบเข้าวันที่ห้องพูดถึงอยู่ได้
  const days = event.jobGroupId ? await CalendarEvent.find({ jobGroupId: event.jobGroupId }).select("-comments -activityLog").lean() : [event];
  return !days.some(inJob) && !(await chatNotify.guestsOf(days)).has(String(req.userId));
}

/**
 * ไฟล์เดียวกันของงานเดียวกันเข้ามาพร้อมกัน (เปิดสองแท็บ · รีเฟรชระหว่างอัป) = ทำทีละคำขอ
 * คำขอหลังจึงเห็นไฟล์ที่คำขอแรกเพิ่งบันทึก แล้วใช้ใบนั้น ไม่ได้รูปซ้ำในงาน · คืนฟังก์ชันปล่อยคิว
 */
const uploading = new Map();
async function takeTurn(key) {
  while (uploading.has(key)) await uploading.get(key);
  let done;
  uploading.set(key, new Promise((r) => { done = r; }));
  return () => { uploading.delete(key); done(); };
}

module.exports = (router) => {
  router.put("/upload/:id", verifyToken, upload.single("file"), async (req, res) => {
    let release = () => {};
    try {
      const capitalize = (str = "") => str.charAt(0).toUpperCase() + str.slice(1);

      const file = req.file;
      const eventId = req.params.id;
      const type = req.body.type;
      const fileType = file.mimetype;

      // ✅ งานที่ปิดแล้ว (ดำเนินการเสร็จสิ้น) ห้ามช่างแก้ไขไฟล์อีก มีแค่ admin/manager เท่านั้นที่ทำได้
      // ยกเว้นไฟล์ใบเสนอราคา — การติดตามใบเสนอราคามักเกิด "หลัง" งานปิดแล้ว (ช่างปิดงานหน้างานก่อน
      // ค่อยตามเรื่องเอกสาร/ใบเสนอราคากับลูกค้าทีหลัง) ถ้าล็อกไว้เหมือนเอกสารชนิดอื่นจะทำให้ช่างแนบ/
      // เปลี่ยนไฟล์ใบเสนอราคาของงานตัวเองไม่ได้เลยทั้งที่เป็นกรณีปกติ (ดู PUT /:id ด้านล่างที่ยกเว้น
      // ให้เหมือนกัน)
      const eventForLock = await CalendarEvent.findById(eventId);
      if (!eventForLock) {
        return res.status(404).send("ไม่พบแผนงาน");
      }
      const isAdminOrManager = can(req.user, "editAnyJob");
      // ✅ เอกสารผลลัพธ์ใบเสนอราคา (quotationResult) ก็เกิดหลังงานปิดได้ — ยกเว้นแบบเดียวกับใบเสนอราคา
      if (eventForLock.status === "ดำเนินการเสร็จสิ้น" && !isAdminOrManager && type !== "quotation" && type !== "quotationResult") {
        return res.status(403).send("งานนี้ปิดแล้ว ไม่สามารถแก้ไขไฟล์ได้");
      }
      if (type === "sitePhoto" && await photoDenied(eventForLock, req)) return res.status(403).json({ message: "คุณไม่ได้อยู่ในงานนี้ จึงแนบรูปไม่ได้" });
      const isSalesDoc = type === "salesDoc";
      if (isSalesDoc) {
        const denied = salesDocDenied(eventForLock, req);
        if (denied) return res.status(403).json({ message: denied });
      }

      // ✅ แปลงชื่อไฟล์ให้เป็น UTF-8 และ sanitize
      const originalName = Buffer.from(file.originalname, "latin1").toString(
        "utf8"
      );
      const sanitizedName = originalName.replace(/[^\w\-.]/g, "_"); // คงนามสกุลไว้
      /**
       * 🐛 ผู้ใช้แจ้ง (28 ก.ย. 2569): "หน้าช่างอัปโหลดไฟล์ไม่ได้"
       * สาเหตุ: แอปย่อรูปก่อนอัปโหลด (shared/utils/fileUpload.js) และได้ไฟล์ .webp บนเครื่องที่รองรับ
       * (มือถือ Android/Chrome เกือบทุกเครื่อง) — แต่ route นี้มีรายการชนิดไฟล์ของตัวเองที่ไม่มี webp/heic
       * รูปจากช่างจึงถูกปฏิเสธ 400 ทุกรูป ✅ ใช้รายการกลางชุดเดียวกับ multer (config/upload.js) แทน
       */
      // บางเครื่องส่ง mimetype เป็น application/octet-stream (เช่น .heic) — multer ผ่านให้ด้วยนามสกุลแล้ว ต้องผ่านตรงนี้ด้วย
      const okByExt = ["jpg", "jpeg", "png", "webp", "heic", "heif", "pdf", "doc", "docx", "xls", "xlsx"]
        .includes(String(originalName).split(".").pop().toLowerCase());
      if (!ALLOWED_TYPES.includes(fileType) && !okByExt) {
        return res.status(415).json({ message: "รองรับเฉพาะรูปภาพ (JPG, PNG, WebP, HEIC) และเอกสาร (PDF, Word, Excel)" });
      }

      /**
       * 🔒 (26 พ.ย. 2569 ผู้ใช้: "เหตุการแบบนี้คือบันทึกซ้ำๆไหม มีวิธีป้องกันไหม") กันไฟล์ซ้ำใน "ไฟล์แนบ" ของงาน
       * ลายนิ้วมือเนื้อไฟล์ (sha256) ตรงกับไฟล์ที่แนบไว้แล้ว = ไม่บันทึกซ้ำ ตอบไฟล์เดิมกลับไป (duplicate: true)
       * ⚠️ ตอบ 200 พร้อมไฟล์เดิม (ไม่ใช่ error) — ขั้นตอนเช็คอินที่อัปรูปแล้วอ้าง fileId ต่อ จะใช้ไฟล์เดิมได้เลย ไม่สะดุด
       * ส่ง allowDuplicate=1 มาเมื่อผู้ใช้ตั้งใจแนบซ้ำจริง · ไฟล์เก่าก่อนมีระบบนี้ไม่มีลายนิ้วมือ จึงไม่ถูกนับ
       */
      const contentHash = crypto.createHash("sha256").update(file.buffer).digest("hex");
      const dedupeField = type === "sitePhoto" || type === "intake" ? "sitePhotoFiles" : null;
      if (dedupeField && String(req.body.allowDuplicate || "") !== "1") {
        release = await takeTurn(`${eventId}:${contentHash}`);
        const now = await CalendarEvent.findById(eventId).select(dedupeField).lean();
        const dup = (now?.[dedupeField] || []).find((f) => f.contentHash && f.contentHash === contentHash);
        if (dup) {
          return res.status(200).json({
            fileId: dup._id, fileName: dup.fileName, fileUrl: dup.fileUrl, fileType: dup.fileType,
            duplicate: true, message: `ไฟล์นี้แนบไว้แล้ว (${dup.fileName}) — ไม่ได้แนบซ้ำ`,
          });
        }
      }
      /**
       * 🐛 (26 พ.ย. 2569) ชื่อไฟล์บนที่เก็บต้องไม่ซ้ำ — เดิมใช้ชื่อไฟล์ตรง ๆ + overwrite: ไฟล์คนละรูปที่ชื่อเดียวกัน
       *    (เช่น "image.jpg" จาก iPhone) ทับของเดิม → ทุกรายการในงานแสดงรูปล่าสุดรูปเดียวกันหมด (ดูเหมือนบันทึกซ้ำ)
       */
      const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

      // ✅ perf: รูปภาพอัพโหลดด้วย resource_type "image" แทน "raw" — "raw" เป็น blob ดิบๆ
      // ไม่รองรับ Cloudinary URL transformation (resize/compress) เลย ทำให้ตอนเปิดดูรูปพรีวิวต้องโหลด
      // ไฟล์เต็มความละเอียดต้นฉบับเสมอ (รูปจากมือถือหลาย MB) รู้สึกหน่วง/ค้าง — "image" เปิดให้แปะ query
      // param (f_auto,q_auto,w_...) ตอนแสดงผลได้ ย่อ/บีบอัดแบบ on-the-fly โดยไม่กระทบไฟล์ต้นฉบับที่เก็บไว้
      // (เอกสารอื่น PDF/Word/Excel ไม่ได้ประโยชน์จาก transformation นี้ ใช้ "raw" เหมือนเดิม)
      const isImage = ALLOWED_IMAGE_TYPES.includes(fileType);
      // resource_type "image" ให้ Cloudinary จัดการนามสกุลเองจากเนื้อไฟล์จริง — ต้องตัดนามสกุลออกจาก
      // public_id ก่อน ไม่งั้นจะได้ชื่อไฟล์ซ้อนนามสกุลสองต่อ (เช่น "photo.jpg.jpg")
      const imagePublicId = sanitizedName.replace(/\.[^.]+$/, "");

      const uploadToCloudinary = () =>
        new Promise((resolve, reject) => {
          const stream = cloudinary.uploader.upload_stream(
            isImage
              ? {
                  resource_type: "image",
                  folder: `events/${eventId}`,
                  public_id: `${imagePublicId}_${uniq}`,
                  use_filename: false,
                  unique_filename: false,
                  overwrite: true,
                }
              : {
                  resource_type: "raw",
                  folder: `events/${eventId}`,
                  // ✅ resource_type "raw" ไม่ต่อนามสกุลให้อัตโนมัติเหมือน image/video
                  // ต้องฝังนามสกุลไว้ใน public_id เองเสมอ ไม่งั้น secure_url จะไม่มีนามสกุล
                  public_id: /\.[^.]+$/.test(sanitizedName) ? sanitizedName.replace(/(\.[^.]+)$/, `_${uniq}$1`) : `${sanitizedName}_${uniq}`,
                  use_filename: false,
                  unique_filename: false,
                  overwrite: true,
                },
            (error, result) => {
              if (error) reject(error);
              else resolve(result);
            }
          );
          streamifier.createReadStream(file.buffer).pipe(stream);
        });

      const result = await uploadToCloudinary();

      // ✅ เอกสารแต่ละชนิดเก็บเป็น array แนบได้หลายไฟล์ — push ไฟล์ใหม่เข้าไปแทนการทับของเดิม
      // ✅ (15 ต.ค. 2569) type "intake" = เอกสารรับงาน (PO/ใบเสนอราคา) → เก็บใน "ไฟล์แนบ" ของงาน ติดป้ายที่มา
      const isIntakeDoc = type === "intake";
      const INTAKE_DOC_LABEL = { po: "PO", quotation: "ใบเสนอราคา", other: "เอกสาร" };
      const arrField = isIntakeDoc ? "sitePhotoFiles" : `${type}Files`;
      const newFileEntry = {
        fileName: originalName,
        fileUrl: result.secure_url,
        fileType: fileType,
        uploadedAt: new Date(),
        uploadedBy: userName(req.user),
        uploadedById: String(req.userId),
        atStatus: eventForLock.status || "", // อัปตอนงานอยู่สถานะไหน (หน้าจอแสดงคู่กับวันเวลา)
        ...(isSalesDoc ? { docType: salesDocType(req.body.docType), note: salesDocNote(req.body.note) } : {}),
        // ✅ (26 ต.ค. 2569) ใบเสนอราคา = ประทับฉบับปัจจุบัน (Rev.N) ของงาน
        ...(type === "quotation" ? { revision: Number(eventForLock.quotationRevision) || 0 } : {}),
        ...(dedupeField ? { contentHash } : {}),
        ...(isIntakeDoc ? { source: "intake", sourceLabel: `เอกสารรับงาน · ${INTAKE_DOC_LABEL[eventForLock.intakeDocType] || "เอกสาร"}${eventForLock.intakeDocNo ? ` ${eventForLock.intakeDocNo}` : ""}` } : {}),
      };

      // ⚠️ รูปหน้างานของนัดเซลไม่มีแนวคิด "ส่งเอกสารแล้ว" — ไม่ตั้ง documentSentSitePhoto
      const setFields = type === "sitePhoto" || isIntakeDoc || type === "quotationResult" || isSalesDoc ? {} : {
        [`documentSent${capitalize(type)}`]: true,
      };
      // ถ้ามีไฟล์แนบจริง แปลว่าเอกสารนี้ "มี" แน่นอน ไม่ว่าจะเคยติ๊ก "ไม่มี" ไว้ก่อนหรือไม่
      if (["quotation", "invoice", "completion"].includes(type)) {
        setFields[`${type}Applicable`] = true;
      }

      const updatedEvent = await CalendarEvent.findByIdAndUpdate(
        eventId,
        { $push: { [arrField]: newFileEntry }, $set: setFields },
        { new: true }
      );

      // ✅ แนบใบเสนอราคาของงานที่ส่งงานแล้ว = เริ่มนับติดตามทันที (services/quotationAutoStart.js)
      if (type === "quotation") {
        await syncQuotationStartSafe({ ids: [eventId] });
        await restartRevisedQuotationSafe(eventId); // กำลังออกฉบับแก้ไข + แนบฉบับใหม่ = เริ่มนับติดตามใหม่
      }

      const savedFilesForAi = updatedEvent[arrField] || [];
      // ✅ (19 ต.ค. 2569) แนบใบเสนอราคา → AI อ่านแล้วเติมช่องที่ยังว่างให้เอง (ทำเบื้องหลัง ไม่ให้การอัปโหลดช้า)
      if (type === "quotation" && savedFilesForAi.length) {
        require("../../services/QuotationScan").autoFillQuotationSafe(eventId);
      }

      const savedFiles = updatedEvent[arrField] || [];
      const savedFile = savedFiles[savedFiles.length - 1];

      res.status(200).json({
        fileId: savedFile._id,
        fileName: savedFile.fileName,
        fileUrl: savedFile.fileUrl,
        fileType: savedFile.fileType,
        ...(isSalesDoc ? { docType: savedFile.docType, note: savedFile.note } : {}),
      });
    } catch (err) {
      console.error("Upload error:", err);
      res.status(500).json({ message: "อัปโหลดขึ้นที่เก็บไฟล์ไม่สำเร็จ ลองใหม่อีกครั้ง" });
    } finally { release(); }
  });

  /**
   * แก้รายละเอียด/ชนิดของเอกสารนัดเซล 1 ไฟล์ — { note?, docType? }
   * ✅ (18 พ.ย. 2569) แก้ได้ตลอด รวมหลังปิดงาน (สิทธิ์เดียวกับการแนบ)
   */
  router.put("/:id/sales-doc/:fileId", verifyToken, async (req, res) => {
    try {
      const event = await CalendarEvent.findById(req.params.id).select("department userId responsiblePersonId responsiblePerson resPerson team teamMembers salesDocFiles");
      if (!event) return res.status(404).json({ message: "ไม่พบนัดหมายนี้" });
      const denied = salesDocDenied(event, req);
      if (denied) return res.status(403).json({ message: denied });
      const file = (event.salesDocFiles || []).find((f) => String(f._id) === String(req.params.fileId));
      if (!file) return res.status(404).json({ message: "ไม่พบไฟล์นี้" });
      const set = {
        "salesDocFiles.$.noteUpdatedAt": new Date(),
        "salesDocFiles.$.noteUpdatedBy": [req.user?.fname, req.user?.lname].filter(Boolean).join(" "),
      };
      if (req.body.note !== undefined) set["salesDocFiles.$.note"] = salesDocNote(req.body.note);
      if (req.body.docType !== undefined) set["salesDocFiles.$.docType"] = salesDocType(req.body.docType);
      const updated = await CalendarEvent.findOneAndUpdate(
        { _id: req.params.id, "salesDocFiles._id": req.params.fileId },
        { $set: set },
        { new: true, projection: { salesDocFiles: 1 } }
      );
      res.json({ file: (updated?.salesDocFiles || []).find((f) => String(f._id) === String(req.params.fileId)) || null });
    } catch (err) {
      console.error("แก้รายละเอียดเอกสารนัดเซลไม่สำเร็จ:", err);
      res.status(500).json({ message: "บันทึกรายละเอียดไม่สำเร็จ ลองใหม่อีกครั้ง" });
    }
  });

  /**
   * แก้ชื่อไฟล์ หรือย้ายไปเอกสารอีกชนิด 1 ไฟล์ — { type, fileName } หรือ { type, toType } → { _id, ...ช่องเอกสารล่าสุด }
   * ✅ (27 ธ.ค. 2569) เมนู ⋮ ของไฟล์ในเอกสารก่อนปิดงาน · กติกาอยู่ใน services/jobFileEdit.js
   */
  router.put("/:id/job-file/:fileId", verifyToken, async (req, res) => {
    try {
      const event = await CalendarEvent.findById(req.params.id).select("-activityLog -comments").lean();
      if (!event) return res.status(404).json({ message: "ไม่พบแผนงาน" });
      const admin = can(req.user, "editAnyJob");
      if (!admin && !can(req.user, "editOperation") && !isJobParticipant(event, req.userId, req.user?.fname)) {
        return res.status(403).json({ message: "แก้ไขไฟล์ได้เฉพาะคนที่อยู่ในงานนี้" });
      }
      const { type, fileName, toType } = req.body || {};
      const name = userName(req.user) || "ผู้ใช้";
      // ไฟล์จากแชทของงานหลายวัน → เก็บที่วันสุดท้าย ที่เดียวกับเอกสารก่อนปิดงาน
      const target = type === "sitePhoto" && event.jobGroupId
        ? await CalendarEvent.findOne({ jobGroupId: event.jobGroupId, unscheduled: { $ne: true } }).sort({ start: -1 }).select("-activityLog -comments").lean() : null;
      const plan = planFileEdit(event, { type, fileId: req.params.fileId, fileName, toType }, { admin, by: name, byId: String(req.userId), target });
      if (plan.error) return res.status(plan.status).json({ message: plan.error });
      const savedId = plan.filter._id;
      const { $push = {}, ...update } = plan.update;
      const saved = await CalendarEvent.findOneAndUpdate(plan.filter, {
        ...update, $push: { ...$push, activityLog: { ...plan.log, userId: String(req.userId), userName: name, timestamp: new Date() } },
      }, { new: true, projection: { _id: 1 } });
      if (!saved) return res.status(409).json({ message: "ไฟล์นี้เพิ่งถูกลบหรือย้ายไปแล้ว กรุณาเปิดงานใหม่อีกครั้ง" });

      // ย้ายเข้าใบเสนอราคา = เหมือนแนบใบเสนอราคาใหม่ (เริ่มนับติดตาม · AI อ่านเติมช่องที่ว่าง)
      if (plan.moved && toType === "quotation") {
        await syncQuotationStartSafe({ ids: [savedId] });
        await restartRevisedQuotationSafe(savedId);
        require("../../services/QuotationScan").autoFillQuotationSafe(savedId);
      }
      res.json(await CalendarEvent.findById(savedId).select(PATCH_FIELDS.join(" ")).lean());
    } catch (err) {
      console.error("แก้ไขไฟล์ของงานไม่สำเร็จ:", err);
      res.status(500).json({ message: "บันทึกไม่สำเร็จ ลองใหม่อีกครั้ง" });
    }
  });

  router.put("/delete-file/:id", verifyToken, async (req, res) => {
    try {
      const capitalize = (str = "") => str.charAt(0).toUpperCase() + str.slice(1);

      const { id } = req.params;
      const { type, fileId } = req.body;
      const arrField = `${type}Files`;

      // ✅ งานที่ปิดแล้ว (ดำเนินการเสร็จสิ้น) ห้ามช่างลบไฟล์อีก มีแค่ admin/manager เท่านั้นที่ทำได้
      // ยกเว้นไฟล์ใบเสนอราคา (เทียบเหตุผลเดียวกับ PUT /upload/:id ด้านบน)
      const eventForLock = await CalendarEvent.findById(id);
      if (!eventForLock) {
        return res.status(404).send("ไม่พบแผนงาน");
      }
      const isAdminOrManager = can(req.user, "editAnyJob");
      if (eventForLock.status === "ดำเนินการเสร็จสิ้น" && !isAdminOrManager && type !== "quotation" && type !== "quotationResult") {
        return res.status(403).send("งานนี้ปิดแล้ว ไม่สามารถลบไฟล์ได้");
      }
      if (type === "salesDoc") {
        const denied = salesDocDenied(eventForLock, req);
        if (denied) return res.status(403).json({ message: denied });
      }

      // 🔒 (10 ต.ค. 2569) ไฟล์ที่ผูกมาจากคำขอลงงาน ลบจากฝั่งงานไม่ได้ — ต้นฉบับเป็นของใบคำขอ (services/dispatchFiles.js)
      if (type === "sitePhoto" && (eventForLock.sitePhotoFiles || []).some((f) => String(f._id) === String(fileId) && f.source === "dispatch")) {
        return res.status(400).json({ message: "ไฟล์นี้มาจากคำขอลงงาน — ลบได้ที่ใบคำขอเท่านั้น" });
      }

      // 🔒 (26 ต.ค. 2569) ใบเสนอราคาฉบับเดิมที่ส่งลูกค้าไปแล้ว (ถูกแทนด้วยฉบับแก้ไข) = เอกสารประวัติ ลบไม่ได้
      if (type === "quotation" && (eventForLock.quotationFiles || []).some((f) => String(f._id) === String(fileId) && f.supersededAt)) {
        return res.status(400).json({ message: "ไฟล์นี้เป็นใบเสนอราคาฉบับเดิมที่ส่งลูกค้าไปแล้ว — เก็บไว้เป็นประวัติ ลบไม่ได้" });
      }

      // ✅ ลบไฟล์เดียวออกจาก array ตาม _id ของไฟล์นั้น ไม่กระทบไฟล์อื่นในชนิดเดียวกัน
      const updatedEvent = await CalendarEvent.findByIdAndUpdate(
        id,
        { $pull: { [arrField]: { _id: fileId } } },
        { new: true }
      );

      if (!updatedEvent) {
        return res.status(404).send("ไม่พบแผนงาน");
      }

      const remaining = updatedEvent[arrField]?.length || 0;
      if (type !== "sitePhoto" && type !== "quotationResult" && type !== "salesDoc") {
        await CalendarEvent.updateOne(
          { _id: id },
          { $set: { [`documentSent${capitalize(type)}`]: remaining > 0 } }
        );
      }

      res.status(200).send("ไฟล์ถูกลบแล้ว");
    } catch (err) {
      console.error("ลบไฟล์ไม่สำเร็จ:", err);
      res.status(500).send("เกิดข้อผิดพลาดในการลบไฟล์");
    }
  });
};

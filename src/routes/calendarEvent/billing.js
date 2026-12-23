/**
 * การเงินของงาน — วางบิล สแกนใบวางบิล และบันทึกการรับชำระ
 *
 * แยกออกมาจาก routes/calendarEvent.js เดิมที่ยาว 2,708 บรรทัดในไฟล์เดียว (29 route)
 * ⚠️ ลำดับการประกาศ route ภายในไฟล์นี้ = ลำดับเดิม ห้ามสลับ (ดูเหตุผลที่ index.js)
 */
const {
  CalendarEvent,
  verifyToken,
  computeBillingAmounts,
  computeDueAt,
  InvoiceScan,
  isJobParticipant,
  can,
  // ✅ สำหรับแนบสลิป/ใบเสร็จตอนบันทึกรับเงิน
  upload,
  cloudinary,
  streamifier,
} = require("./shared");
const { thaiDate } = require("../../utils/thaiDate");

const { sendPushToUsers } = require("../../services/PushNotify");
const { billingStatus, toBeforeVat } = require("../../utils/billing");
/** "67,500 บาท (ก่อน VAT)" — ข้อความในประวัติ/แจ้งเตือนใช้ยอดก่อน VAT ชุดเดียวกับหน้าจอ */
const beforeVatText = (billing, amount) => `${toBeforeVat(billing, amount).toLocaleString("th-TH")} บาท (ก่อน VAT)`;
const ML = require("../../services/moneyLog");
const billRef = (event) => ({ kind: "billing", refId: event._id, refLabel: ML.jobRefLabel(event), url: `/finance?tab=billing&jobId=${event._id}` });

/**
 * 🔍 (23 ธ.ค. 2569 ผู้ใช้: "ตรวจสอบยอดและเอกสารต่างๆ อย่าให้ผิดพลาด โดยเฉพาะเรื่องเงิน") เลขที่ใบวางบิลนี้อยู่ที่งานอื่นแล้วหรือยัง
 * วันอื่นของงานเดียวกัน (jobGroupId) ไม่นับ · หลายเลขที่ในช่องเดียว ("A, B") เทียบทีละเลข
 * @returns {Promise<string>} ข้อความบอกว่าซ้ำกับงานไหน · "" = ไม่ซ้ำ
 */
async function duplicateInvoice(event, invoiceNo) {
  const nos = String(invoiceNo || "").split(",").map((x) => x.trim()).filter((x) => x.length >= 4);
  if (!nos.length) return "";
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const hit = await CalendarEvent.findOne({
    _id: { $ne: event._id },
    ...(event.jobGroupId ? { jobGroupId: { $ne: event.jobGroupId } } : {}),
    "billing.invoicedAt": { $ne: null },
    $or: nos.map((x) => ({ "billing.invoiceNo": { $regex: `(^|,)\\s*${esc(x)}\\s*(,|$)`, $options: "i" } })),
  }).select("company site title system time billing.invoiceNo billing.amountBeforeVat billing.netAmount").lean();
  if (!hit) return "";
  const where = [hit.site || hit.company, [hit.title, hit.system].filter(Boolean).join(" "), hit.time ? `ครั้งที่ ${hit.time}` : ""].filter(Boolean).join(" · ");
  return `เลขที่ ${hit.billing.invoiceNo} ใช้กับงานอื่นแล้ว (${where} · ${beforeVatText(hit.billing, hit.billing.netAmount)})`;
}

/** แจ้งผู้เกี่ยวข้องกับงานเมื่อบันทึกรับเงิน — ผู้รับผิดชอบ · ผู้ลงงาน · หัวหน้าทีม (ยกเว้นคนที่บันทึก) */
async function notifyPayment(event, amount, actorId) {
  const ids = [event.responsiblePersonId, event.resPerson, event.userId && String(event.userId)]
    .filter(Boolean).map(String).filter((id) => id !== String(actorId || ""));
  if (!ids.length) return;
  const st = billingStatus(event.billing);
  const where = [event.company, event.site].filter(Boolean).join(" · ") || event.title || "งาน";
  const got = beforeVatText(event.billing, amount);
  await sendPushToUsers(ids, {
    title: st.state === "paid" ? `💰 ลูกค้าชำระครบแล้ว ${got}` : `💰 รับเงินแล้ว ${got}`,
    body: `${where}${event.billing?.invoiceNo ? ` · ${event.billing.invoiceNo}` : ""}${st.state === "paid" ? "" : `
คงเหลือ ${Math.round(st.outstanding || 0).toLocaleString("th-TH")} บาท`}`,
    url: `/billing?jobId=${event._id}`,
    tag: `payment-${event._id}`,
  });
}

module.exports = (router) => {
  // ── การวางบิล / รับเงิน ────────────────────────────────────────────────────
  // ⚠️ เฉพาะแอดมิน/manager เท่านั้น — เป็นข้อมูลการเงินล้วนๆ ใช้เกณฑ์เดียวกับการแก้ข้อมูลสัญญา
  // ไม่ใช้เกณฑ์ "เจ้าของงาน" เหมือน route อื่นในไฟล์นี้
  /**
   * ✅ สิทธิ์จัดการข้อมูลการเงินของ "งานหนึ่งงาน" — แอดมิน/manager ทำได้ทุกงาน ส่วนคนอื่นทำได้เฉพาะ
   * งานที่ตัวเองมีชื่ออยู่ (ผู้ลงงาน/ผู้รับผิดชอบ/หัวหน้าทีม/ลูกทีม) ตามที่ผู้ใช้ระบุ
   *
   * 🐛 ที่แก้: เดิมเป็น requireFinanceRole ที่บล็อกทุกคนที่ไม่ใช่แอดมิน/manager แบบเหมารวม ทำให้ช่าง
   * อัปเดตสถานะวางบิล/บันทึกรับเงินของงานตัวเองไม่ได้เลย ทั้งที่เป็นคนติดตามเรื่องกับลูกค้าเอง
   * ⚠️ ต้องเช็ค "รายงาน" ไม่ใช่ "รายบทบาท" — จึงต้องโหลด event ก่อนแล้วค่อยเช็ค (ต่างจากเดิมที่เช็ค
   * ได้ตั้งแต่ยังไม่รู้ว่างานไหน) ทุก route ที่เรียกตัวนี้จึงต้องส่ง event ที่โหลดแล้วเข้ามาด้วย
   */
  const requireEventFinanceAccess = (req, res, event) => {
    if (can(req.user, "editFinance")) return true;
    if (isJobParticipant(event, req.userId, req.user.fname)) return true;
    res.status(403).json({ message: "จัดการข้อมูลการเงินได้เฉพาะงานที่คุณเกี่ยวข้องเท่านั้น" });
    return false;
  };

  const financeActor = (req) => ({
    id: String(req.user?._id || req.userId || ""),
    name: req.user?.username || req.user?.fname || "ไม่ทราบชื่อ",
  });

  /**
   * บันทึก/แก้ไข "ใบวางบิล" ของงานครั้งนี้
   * ⚠️ ยอด VAT / หัก ณ ที่จ่าย / ยอดสุทธิ คำนวณฝั่ง server เสมอ ห้ามรับจาก client — ไม่งั้นหน้าจอที่
   * คำนวณผิด (หรือถูกแก้) จะเขียนยอดผิดลงฐานข้อมูลได้โดยตรง และยอดในระบบจะไม่ตรงกับสูตรเดียวกันทั้งระบบ
   */
  router.put("/:id/billing", verifyToken, async (req, res) => {
    try {
      const { id } = req.params;
      const event = await CalendarEvent.findById(id);
      if (!event) return res.status(404).json({ message: "ไม่พบงานนี้" });
      if (!requireEventFinanceAccess(req, res, event)) return;

      const { invoiceNo, invoicedAt, creditTermDays, amountBeforeVat, vatRate, whtRate, note } = req.body;

      const base = Number(amountBeforeVat);
      if (!Number.isFinite(base) || base < 0) {
        return res.status(400).json({ message: "ยอดก่อนภาษีต้องเป็นตัวเลขที่ไม่ติดลบ" });
      }
      const term = creditTermDays === undefined || creditTermDays === "" ? 30 : Number(creditTermDays);
      if (!Number.isFinite(term) || term < 0 || term > 365) {
        return res.status(400).json({ message: "เครดิตเทอมต้องอยู่ระหว่าง 0-365 วัน" });
      }
      const billedAt = invoicedAt ? new Date(invoicedAt) : new Date();
      if (Number.isNaN(billedAt.getTime())) {
        return res.status(400).json({ message: "วันที่วางบิลไม่ถูกต้อง" });
      }

      const amounts = computeBillingAmounts({ amountBeforeVat: base, vatRate, whtRate });
      const prev = event.billing || {};
      // 🔍 เลขที่ซ้ำกับงานอื่น = ให้หน้าจอถามก่อน (แอปเวอร์ชันเก่าไม่ส่ง checkDuplicate = บันทึกได้ตามเดิม)
      if (req.body.checkDuplicate === true && !prev.linkedChain && String(invoiceNo || "").trim() !== String(prev.invoiceNo || "").trim()) {
        const dup = await duplicateInvoice(event, invoiceNo);
        if (dup) return res.status(409).json({ code: "DUPLICATE_INVOICE_NO", message: `${dup} — ถ้าบันทึกยอดเต็มซ้ำ ยอดวางบิลรวมจะนับ 2 ครั้ง` });
      }
      const prevBill = ML.snap({ v: event.billing || {} }).v; // 💰 ค่าก่อนแก้ (event.billing ถูกเขียนทับด้านล่าง)

      // ✅ (10 ธ.ค. 2569 เฟส 3) ออกใบแจ้งหนี้ "ในระบบ" ไปแล้ว — ยอด/เลขที่ต้องตรงกับใบที่ออกเสมอ
      //    แก้ยอดหรือเลขที่ไม่ได้จนกว่าจะยกเลิกใบนั้น (แก้วันที่/เครดิตเทอม/หมายเหตุ ได้ตามปกติ)
      if (prev.invoiceSource === "system" && prev.invoiceDocId) {
        const changedAmount = ["amountBeforeVat", "vatRate", "whtRate"].some((k) => Math.abs((Number(amounts[k]) || 0) - (Number(prev[k]) || 0)) > 0.004);
        const changedNo = invoiceNo !== undefined && String(invoiceNo).trim() !== String(prev.invoiceNo || "");
        if (changedAmount || changedNo) {
          return res.status(409).json({ message: `งานนี้ออกใบแจ้งหนี้ในระบบแล้ว (เลขที่ ${prev.invoiceNo}) — ยกเลิกใบนั้นก่อน แล้วจึงแก้ยอด/เลขที่` });
        }
      }

      // 🔗 (11 ธ.ค. 2569) บิลที่มาจากเอกสารขาย (ใบวางบิล/ใบกำกับภาษีที่ผูกงาน) — ยอด/เลขที่/วันที่ตามเอกสารจริงเสมอ
      //    แก้ได้เฉพาะหมายเหตุ · แก้ยอดต้องแก้ที่เอกสารขาย (ไม่งั้นงานกับเอกสารจะไม่ตรงกัน)
      if (prev.linkedChain) {
        const changedAmount = ["amountBeforeVat", "vatRate", "whtRate"].some((k) => Math.abs((Number(amounts[k]) || 0) - (Number(prev[k]) || 0)) > 0.004);
        const changedNo = invoiceNo !== undefined && String(invoiceNo).trim() !== String(prev.invoiceNo || "");
        if (changedAmount || changedNo) return res.status(409).json({ message: `บิลของงานนี้มาจากเอกสารขาย (เลขที่ ${prev.invoiceNo}) — แก้ยอด/เลขที่ที่เมนูเอกสารขาย` });
        if (note !== undefined) event.billing.note = String(note);
        await event.save();
        return res.json({ event: event.toObject() });
      }

      // ⚠️ ต้องคง payments เดิมไว้เสมอ — route นี้แก้ "ข้อมูลใบวางบิล" อย่างเดียว การเขียนทับ
      // billing ทั้งก้อนจะลบประวัติการรับเงินที่บันทึกไว้แล้วทิ้งทั้งหมดโดยไม่มีอะไรเตือน
      event.billing = {
        ...prev.toObject?.() ?? prev,
        invoiceNo: invoiceNo === undefined ? (prev.invoiceNo || "") : String(invoiceNo).trim(),
        // แบบเดิม (เลขที่จากโปรแกรมบัญชีภายนอก) — ไม่มีใบในระบบผูกอยู่ = "external"
        invoiceSource: prev.invoiceSource === "system" && prev.invoiceDocId ? "system" : "external",
        invoicedAt: billedAt,
        creditTermDays: term,
        dueAt: computeDueAt(billedAt, term),
        ...amounts,
        note: note === undefined ? (prev.note || "") : String(note),
        payments: prev.payments || [],
      };

      event.activityLog = event.activityLog || [];
      const actor = financeActor(req);
      // เคยวางบิลแล้ว = แก้ไข → บอก เดิม → ใหม่ · ครั้งแรก = บันทึกยอดที่วาง
      const billChanges = prevBill.invoicedAt ? ML.diff(prevBill, event.billing, ML.SPECS.billing) : [];
      event.activityLog.push({
        action: "billing_updated",
        detail: billChanges.length ? `แก้ข้อมูลวางบิล · ${ML.changesText(billChanges)}`
          : `วางบิล ${amounts.amountBeforeVat.toLocaleString("th-TH")} บาท (ก่อน VAT) ครบกำหนด ${thaiDate(computeDueAt(billedAt, term))}`,
        userId: actor.id,
        userName: actor.name,
        timestamp: new Date(),
      });

      await event.save();
      await ML.record(req, { ...billRef(event), changes: billChanges });
      res.json({ event: event.toObject() });
    } catch (err) {
      console.error("❌ Error saving billing:", err);
      res.status(500).json({ message: "บันทึกข้อมูลการวางบิลไม่สำเร็จ" });
    }
  });

  /**
   * ให้ AI อ่านยอดจากใบวางบิลที่ช่างแนบมา (รูป/PDF)
   * ⚠️ ไม่บันทึกอะไรลงฐานข้อมูลเลย — คืนค่ากลับไปเติมในฟอร์มให้คนตรวจแล้วกดบันทึกเองเสมอ
   * (ข้อมูลการเงินที่ผิดแล้วตามแก้ยากมาก ใบกำกับภาษีออกไปแล้ว/แจ้งลูกค้าไปแล้ว)
   * ⚠️ รับเฉพาะ fileId ของไฟล์ที่แนบอยู่กับงานนี้จริง ไม่ใช่รับ URL อิสระจาก client — ไม่งั้นกลายเป็น
   * ช่องให้ยิง URL อะไรก็ได้เข้ามาให้เซิร์ฟเวอร์ไปดึง (SSRF) และเผาโควตา API ได้ไม่จำกัด
   */
  router.post("/:id/billing/scan", verifyToken, async (req, res) => {
    try {
      if (!InvoiceScan.isEnabled()) {
        return res.status(503).json({ message: "ยังไม่ได้เปิดใช้งานการอ่านใบวางบิลด้วย AI (ไม่พบ ANTHROPIC_API_KEY)" });
      }

      // ⚠️ ต้อง select ฟิลด์ที่ใช้เช็คสิทธิ์มาด้วย (userId/team/resPerson/responsible*/teamMembers) —
      // ไม่งั้น isJobParticipant จะได้ undefined ทุกช่องแล้วคืน false เสมอ = ช่างโดน 403 ทุกครั้ง
      // ทั้งที่เป็นงานตัวเอง (บั๊กแบบเงียบที่หาสาเหตุยากมาก เพราะโค้ดสิทธิ์ดูถูกต้องทุกบรรทัด)
      const event = await CalendarEvent.findById(req.params.id)
        .select("invoiceFiles jobGroupId company site title system userId team resPerson responsiblePerson responsiblePersonId teamMembers")
        .lean();
      if (!event) return res.status(404).json({ message: "ไม่พบงานนี้" });
      if (!requireEventFinanceAccess(req, res, event)) return;

      // 🔁 (17 พ.ย. 2569 ผู้ใช้: "บิลมีหลายใบ แต่บันทึกเป็นยอดรวม") รับ fileIds หลายไฟล์ → AI อ่านทุกใบแล้วรวมยอด
      //    ⚠️ รับเฉพาะไฟล์ที่แนบอยู่กับงานนี้จริง (กัน SSRF) · fileId เดียวแบบเดิมยังใช้ได้
      const wanted = (Array.isArray(req.body.fileIds) ? req.body.fileIds : [req.body.fileId]).map(String).filter(Boolean);
      const files = (event.invoiceFiles || []).filter((f) => wanted.includes(String(f._id)));
      if (!files.length) return res.status(404).json({ message: "ไม่พบไฟล์ใบวางบิลนี้ในงานดังกล่าว" });

      // 🔁 (23 ธ.ค. 2569 ผู้ใช้: "ให้ AI สังเกตจากการอ่านเอกสารที่แนบเข้าไปเบื้องต้น และอ่านค่าเงิน") อ่านได้ทั้งรูปและ PDF
      const { isPdfFile, isImageFile } = require("../../services/aiFileSource");
      const readable = files.filter((f) => f.fileUrl && (isImageFile(f) || isPdfFile(f)));
      if (!readable.length) {
        return res.status(400).json({ message: "อ่านได้เฉพาะรูปภาพและ PDF — ไฟล์ชนิดอื่นให้กรอกยอดเอง" });
      }
      if (readable.length > InvoiceScan.MAX_FILES) {
        return res.status(400).json({ message: `อ่านพร้อมกันได้ไม่เกิน ${InvoiceScan.MAX_FILES} ไฟล์` });
      }

      const result = await InvoiceScan.scanInvoiceFiles(readable, { company: event.company, site: event.site });
      // 🔍 เลขที่ที่อ่านได้ถูกใช้กับงานอื่นแล้ว = บอกให้ตรวจ (แนบไฟล์ผิดงาน / วางบิลซ้ำ)
      if (result.found) {
        const dup = await duplicateInvoice(event, result.invoiceNo);
        if (dup) result.note = [result.note, dup].filter(Boolean).join(" · ");
      }
      // บอกหน้าจอว่าไฟล์ลำดับไหนคือไฟล์อะไร (แสดงรายใบ) · ไฟล์ที่อ่านไม่ได้ถูกข้าม
      result.fileIds = readable.map((f) => String(f._id));
      result.skipped = files.length - readable.length;
      res.json({ result });
    } catch (err) {
      console.error("❌ Error scanning invoice:", err?.status, err?.message);
      // ⚠️ ไม่โยน error ดิบกลับไปหน้าจอ — แปลงเป็นข้อความที่ปลอดภัย (คีย์ผิด/เครดิตหมด/ไฟล์อ่านไม่ได้)
      res.status(502).json({ message: require("../../services/aiFileSource").safeAiError(err) });
    }
  });

  /** บอกหน้าจอว่าฟีเจอร์อ่านใบวางบิลด้วย AI เปิดใช้งานอยู่ไหม (ไม่เปิด = ซ่อนปุ่มไปเลย ไม่ต้องให้กดแล้ว error) */
  router.get("/billing/scan-availability", verifyToken, (req, res) => {
    res.json({ enabled: InvoiceScan.isEnabled(), model: InvoiceScan.MODEL });
  });

  /**
   * ✅ (17 พ.ย. 2569) หลักฐานการรับเงินหลายไฟล์
   * อัปไฟล์ 1 ไฟล์ขึ้น Cloudinary — รูปใช้ resource_type "image" (ย่อ/พรีวิวได้) · อื่นๆ "raw"
   */
  const MAX_SLIPS = 10;
  const uploadSlip = async (eventId, file) => {
    const originalName = Buffer.from(file.originalname, "latin1").toString("utf8");
    const sanitizedName = originalName.replace(/[^\w\-.]/g, "_");
    const isImage = ["image/jpeg", "image/png", "image/webp"].includes(file.mimetype);
    const result = await new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream(
        {
          resource_type: isImage ? "image" : "raw",
          folder: `events/${eventId}/payments`,
          // resource_type "image" เติมนามสกุลให้เองจากเนื้อไฟล์ ต้องตัดออกก่อนไม่งั้นได้ ".jpg.jpg"
          public_id: `${Date.now()}_${Math.random().toString(36).slice(2, 6)}_${isImage ? sanitizedName.replace(/\.[^.]+$/, "") : sanitizedName}`,
          use_filename: false,
          unique_filename: false,
          overwrite: true,
        },
        (error, uploaded) => (error ? reject(error) : resolve(uploaded)),
      );
      streamifier.createReadStream(file.buffer).pipe(stream);
    });
    return { fileName: originalName, fileUrl: result.secure_url, fileType: file.mimetype };
  };
  /** ไฟล์หลักฐานของรายการรับเงิน — รายการเก่าที่มีแค่ slipFile* (ไฟล์เดียว) ถือเป็นไฟล์แรก */
  const slipFilesOf = (p) => ((p.slipFiles || []).length
    ? p.slipFiles
    : p.slipFileUrl ? [{ fileName: p.slipFileName, fileUrl: p.slipFileUrl, fileType: p.slipFileType }] : []);
  /** ช่องไฟล์เดี่ยวเดิม = ไฟล์แรกเสมอ (หน้าจอ/รายงานเก่ายังอ่านได้) */
  const syncLegacySlip = (p) => {
    const first = (p.slipFiles || [])[0];
    p.slipFileName = first?.fileName || "";
    p.slipFileUrl = first?.fileUrl || "";
    p.slipFileType = first?.fileType || "";
  };

  /** บันทึกการรับเงิน 1 งวด (รับเงินแบ่งจ่ายได้ จึงเป็น push ไม่ใช่ set) */
  // ⚠️ upload.single("slip") ต้องมีเสมอแม้ไม่ได้แนบไฟล์ — multer เป็นตัวที่ parse multipart/form-data
  // ให้ req.body ด้วย ถ้าไม่ใส่ req.body จะว่างเปล่าทั้งก้อนเมื่อฝั่งจอส่งมาเป็น FormData
  // (ฝั่งจอส่ง FormData เสมอ ไม่ว่าจะแนบไฟล์หรือไม่ — เทียบ pattern เดียวกับ /:id/quotation-followup)
  router.post("/:id/billing/payment", verifyToken, upload.array("slip", 10), async (req, res) => {
    try {
      const { id } = req.params;
      const event = await CalendarEvent.findById(id);
      if (!event) return res.status(404).json({ message: "ไม่พบงานนี้" });
      if (!requireEventFinanceAccess(req, res, event)) return;
      // ⚠️ ห้ามบันทึกรับเงินก่อนวางบิล — ไม่มียอดให้เทียบว่าครบหรือยัง สถานะจะคำนวณไม่ได้
      if (!event.billing?.invoicedAt) {
        return res.status(409).json({ message: "ต้องบันทึกการวางบิลก่อนจึงจะบันทึกรับเงินได้" });
      }

      const amount = Number(req.body.amount);
      if (!Number.isFinite(amount) || amount <= 0) {
        return res.status(400).json({ message: "ยอดรับเงินต้องมากกว่า 0" });
      }

      // ✅ ห้ามรับเงินเกินยอดที่ค้างอยู่ — เดิมเช็คแค่ว่า > 0 พิมพ์ตกหล่นศูนย์เกินมาหนึ่งตัว
      // (104,000 → 1,040,000) ก็บันทึกเข้าไปเลย ทำให้ยอดรับรวมเกินยอดบิล สถานะกลายเป็น "ชำระครบ"
      // ทั้งที่ตัวเลขผิด แล้วรายงานการเงินทั้งระบบเพี้ยนตาม
      // ⚠️ กันที่นี่ด้วยเสมอ ไม่ใช่แค่ที่หน้าจอ — หน้าจอไม่ใช่ขอบเขตความปลอดภัย
      // ⚠️ เผื่อ 0.005 เพราะ netAmount ผ่านการปัดทศนิยมมาแล้ว ถ้าเทียบตรงๆ การจ่ายเต็มจำนวน
      // อาจถูกปฏิเสธเพราะความคลาดเคลื่อนของเลขทศนิยม
      const netAmount = Number(event.billing.netAmount) || 0;
      const paidSoFar = (event.billing.payments || []).reduce((s, p) => s + (Number(p.amount) || 0), 0);
      const outstanding = netAmount - paidSoFar;
      if (amount - outstanding > 0.005) {
        return res.status(409).json({
          message:
            `รับเงินเกินยอดที่ค้างอยู่ไม่ได้ — ยอดบิล ${beforeVatText(event.billing, netAmount)} ` +
            `รับมาแล้ว ${beforeVatText(event.billing, paidSoFar)} คงเหลือ ${beforeVatText(event.billing, outstanding)}`,
        });
      }
      const paidAt = req.body.paidAt ? new Date(req.body.paidAt) : new Date();
      if (Number.isNaN(paidAt.getTime())) {
        return res.status(400).json({ message: "วันที่รับเงินไม่ถูกต้อง" });
      }

      const actor = financeActor(req);
      const payment = {
        amount, paidAt,
        method: String(req.body.method || "").trim(),
        note: String(req.body.note || "").trim(),
        receiptNo: String(req.body.receiptNo || "").trim(),
        recordedBy: actor.id,
        recordedByName: actor.name,
        recordedAt: new Date(),
      };

      // ✅ แนบสลิป/ใบเสร็จ (ได้หลายไฟล์) — ขึ้น Cloudinary เหมือนไฟล์อื่นในระบบ
      const files = (req.files || []).slice(0, MAX_SLIPS);
      payment.slipFiles = [];
      for (const f of files) {
        // eslint-disable-next-line no-await-in-loop -- อัปทีละไฟล์ กันหน่วยความจำพุ่ง
        payment.slipFiles.push({ ...(await uploadSlip(id, f)), uploadedAt: new Date(), uploadedByName: actor.name });
      }
      syncLegacySlip(payment);

      event.billing.payments.push(payment);
      event.activityLog = event.activityLog || [];
      event.activityLog.push({
        action: "payment_recorded",
        detail: `รับเงิน ${beforeVatText(event.billing, amount)} ${thaiDate(paidAt)}${files.length ? ` · แนบหลักฐาน ${files.length} ไฟล์` : ""}`,
        userId: actor.id,
        userName: actor.name,
        timestamp: new Date(),
      });

      await event.save();
      res.json({ event: event.toObject() });
      // ✅ (10 ธ.ค. 2569 เฟส 3) แจ้งผู้รับผิดชอบงาน/ผู้ลงงานว่าลูกค้าชำระแล้ว (ไม่แจ้งคนที่บันทึกเอง) — เงียบถ้าส่งไม่สำเร็จ
      notifyPayment(event, amount, actor.id).catch((e) => console.error("⚠️ แจ้งเตือนรับเงินไม่สำเร็จ:", e.message));
    } catch (err) {
      console.error("❌ Error recording payment:", err);
      res.status(500).json({ message: "บันทึกการรับเงินไม่สำเร็จ" });
    }
  });

  /** ลบรายการรับเงินที่บันทึกผิด */
  /**
   * แก้เลขที่ใบเสร็จ / แนบสลิปให้ "รายการรับเงินที่บันทึกไว้แล้ว"
   *
   * 🐛 ทำไมต้องมี: ตอนบันทึกรับเงินแนบไฟล์ได้อยู่แล้ว แต่ของจริงสลิปกับใบเสร็จมักมาทีหลัง —
   * เงินเข้าวันนี้ ใบเสร็จออกพรุ่งนี้ พอบิลนั้นรับครบแล้วจะบันทึกรายการใหม่ไม่ได้อีก (ติดกฎห้ามรับเกิน)
   * เท่ากับแนบหลักฐานย้อนหลังไม่ได้เลย ต้องแก้ที่รายการเดิมแทน
   *
   * ⚠️ แก้ได้แค่ "เลขที่ใบเสร็จ" กับ "ไฟล์แนบ" เท่านั้น — ยอดเงิน/วันที่รับ แก้ไม่ได้โดยตั้งใจ
   * เพราะเป็นตัวเลขที่กระทบยอดรวมและสถานะการชำระ ถ้าจะแก้ต้องลบรายการแล้วบันทึกใหม่ให้เห็นร่องรอย
   */
  router.patch("/:id/billing/payment/:paymentId", verifyToken, upload.array("slip", 10), async (req, res) => {
    try {
      const { id, paymentId } = req.params;
      const event = await CalendarEvent.findById(id);
      if (!event) return res.status(404).json({ message: "ไม่พบงานนี้" });
      if (!requireEventFinanceAccess(req, res, event)) return;

      const item = event.billing?.payments?.id(paymentId);
      if (!item) return res.status(404).json({ message: "ไม่พบรายการรับเงินนี้" });

      // ✅ (10 ธ.ค. 2569 เฟส 3) ใบเสร็จออกจากระบบแล้ว — เลขที่ต้องตรงกับใบในทะเบียน (ยกเลิกใบก่อนจึงแก้ได้)
      if (req.body.receiptNo !== undefined && item.receiptDocId && String(req.body.receiptNo || "").trim() !== String(item.receiptNo || "")) {
        return res.status(409).json({ message: `รายการนี้ออกใบเสร็จในระบบแล้ว (เลขที่ ${item.receiptNo}) — ยกเลิกใบเสร็จก่อนจึงจะแก้เลขที่ได้` });
      }
      const prevReceiptNo = item.receiptNo || "";
      if (req.body.receiptNo !== undefined) {
        item.receiptNo = String(req.body.receiptNo || "").trim();
      }

      // ✅ (17 พ.ย. 2569) แนบหลักฐานเพิ่มได้หลายไฟล์ (ต่อท้ายของเดิม) · ลบทีละไฟล์ด้วย removeFileUrl
      const actorName = financeActor(req).name;
      const added = (req.files || []);
      const removeUrl = String(req.body.removeFileUrl || "");
      if (added.length || removeUrl) {
        if (!(item.slipFiles || []).length && item.slipFileUrl) item.slipFiles = slipFilesOf(item); // ย้ายไฟล์เดี่ยวเดิมเข้ารายการ
        if (removeUrl) item.slipFiles = (item.slipFiles || []).filter((f) => f.fileUrl !== removeUrl);
        if ((item.slipFiles || []).length + added.length > MAX_SLIPS) {
          return res.status(400).json({ message: `แนบหลักฐานได้ไม่เกิน ${MAX_SLIPS} ไฟล์ต่อการรับเงิน 1 ครั้ง` });
        }
        for (const f of added) {
          // eslint-disable-next-line no-await-in-loop -- อัปทีละไฟล์
          item.slipFiles.push({ ...(await uploadSlip(id, f)), uploadedAt: new Date(), uploadedByName: actorName });
        }
        syncLegacySlip(item);
      }

      const actor = financeActor(req);
      event.activityLog = event.activityLog || [];
      event.activityLog.push({
        action: "payment_updated",
        detail: `แก้ไขหลักฐานการรับเงิน ${beforeVatText(event.billing, item.amount)}` +
          `${item.receiptNo ? ` (ใบเสร็จ ${item.receiptNo})` : ""}${added.length ? ` · แนบไฟล์ ${added.length} ไฟล์` : ""}${removeUrl ? " · ลบไฟล์ 1 ไฟล์" : ""}`,
        userId: actor.id,
        userName: actor.name,
        timestamp: new Date(),
      });

      await event.save();
      await ML.record(req, {
        ...billRef(event),
        changes: ML.diff({ v: prevReceiptNo }, { v: item.receiptNo }, [["v", `เลขที่ใบเสร็จ (รับเงิน ${beforeVatText(event.billing, item.amount)})`]]),
      });
      res.json({ event: event.toObject() });
    } catch (err) {
      console.error("❌ Error updating payment:", err);
      res.status(500).json({ message: "แก้ไขรายการรับเงินไม่สำเร็จ" });
    }
  });

  router.delete("/:id/billing/payment/:paymentId", verifyToken, async (req, res) => {
    try {
      const event = await CalendarEvent.findById(req.params.id);
      if (!event) return res.status(404).json({ message: "ไม่พบงานนี้" });
      if (!requireEventFinanceAccess(req, res, event)) return;
      const item = event.billing?.payments?.id(req.params.paymentId);
      if (!item) return res.status(404).json({ message: "ไม่พบรายการรับเงินนี้" });
      if (item.synced) return res.status(409).json({ message: `รายการนี้มาจาก${item.receiptNo ? ` ${item.receiptNo}` : "เอกสารขาย"} — ยกเลิกเอกสารนั้นที่เมนูเอกสารขาย รายการจะหายเอง` });
      // ✅ (10 ธ.ค. 2569 เฟส 3) ออกใบเสร็จในระบบไปแล้ว — ต้องยกเลิกใบเสร็จก่อน (เลขที่ใบเสร็จต้องอธิบายได้เสมอ)
      if (item.receiptDocId) {
        const SalesDoc = require("../../models/SalesDoc");
        const rc = await SalesDoc.findById(item.receiptDocId).select("status docNumber").lean();
        if (rc && rc.status !== "cancelled") return res.status(409).json({ message: `รายการนี้ออกใบเสร็จในระบบแล้ว (เลขที่ ${rc.docNumber}) — ยกเลิกใบเสร็จก่อนจึงจะลบรายการได้` });
      }

      const actor = financeActor(req);
      const removedAmount = Number(item.amount) || 0;
      const removedText = [beforeVatText(event.billing, removedAmount), item.paidAt && `รับเมื่อ ${thaiDate(item.paidAt)}`, item.receiptNo && `ใบเสร็จ ${item.receiptNo}`].filter(Boolean).join(" · ");
      item.deleteOne();
      event.activityLog = event.activityLog || [];
      event.activityLog.push({
        action: "payment_removed",
        detail: `ลบรายการรับเงิน ${removedText}`,
        userId: actor.id,
        userName: actor.name,
        timestamp: new Date(),
      });
      await event.save();
      await ML.record(req, { ...billRef(event), action: "deleted", changes: [{ label: "รายการรับเงิน", from: removedText, to: "(ลบออก)" }] });
      res.json({ event: event.toObject() });
    } catch (err) {
      console.error("❌ Error removing payment:", err);
      res.status(500).json({ message: "ลบรายการรับเงินไม่สำเร็จ" });
    }
  });
};

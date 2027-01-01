// models/User.js
const mongoose = require("../db");
const moment = require("moment");

const eventSchema = new mongoose.Schema(
  {
    /**
     * แผนกเจ้าของแผนงาน — ตัวแยก "แผนงานของเซล" ออกจาก "แผนงานของช่าง" ทั้งหมด
     *
     * ✅ เซลลงแผนงานด้วยฟอร์ม/ปฏิทินชุดเดียวกับช่างเป๊ะ (ไม่ต้องเรียนรู้หน้าจอใหม่) แต่มองไม่เห็น
     * ของกันและกันเลย — กรองที่ query ฝั่ง server ทุกเส้นทาง ไม่ได้พึ่งการซ่อนบนหน้าจอ
     *
     * ⚠️ default = service โดยตั้งใจ: แผนงานเดิมทั้งหมดในระบบเป็นงานช่าง ถ้า default เป็น null
     * แล้วกรองด้วย { department: "service" } งานเก่าทุกใบจะหายไปจากหน้าจอช่างทันที
     * ⚠️ แอดมิน/ผู้จัดการเห็นทั้งสองแผนก (คุมภาพรวม) — ดู departmentScope ใน routes/calendarEvent/shared.js
     */
    department: { type: String, enum: ["service", "sales"], default: "service", index: true },

    /**
     * ป้ายกำกับแผนกเจ้าของสัญญา — "ข้อมูลประกอบ" ล้วนๆ สำหรับดู/กรอง/ออกรายงานในหน้าภาพรวมงาน
     *
     * ⚠️ คนละตัวกับ department ด้านบนโดยตั้งใจ ห้ามยุบรวมกัน: department คุม "ใครเห็นงานนี้บ้าง"
     * (departmentScope กรองทุก query) ส่วนตัวนี้ไม่ถูกใช้ในเงื่อนไขการกรองใดๆ ทั้งสิ้น — ติดป้ายว่า
     * สัญญานี้เป็นของฝ่ายขายได้ โดยงานยังอยู่ในปฏิทิน/หน้าดำเนินงานของช่างครบเหมือนเดิมทุกใบ
     *
     * ⚠️ ไม่ตั้ง default โดยตั้งใจ — งานเก่าที่ยังไม่เคยติดป้ายจะอ่านเป็น "ฝ่ายบริการ" ที่ฝั่งแสดงผล
     * (ดู groupEventsByContract) จึงไม่ต้อง migrate ข้อมูลเดิมเลยสักใบ
     */
    departmentTag: { type: String, enum: ["service", "sales"] },

    /**
     * หมายเหตุสถานะสัญญาที่คนกรอกพิมพ์เอง — ทับข้อความสถานะที่ระบบคำนวณให้ในคอลัมน์ "สถานะสัญญา"
     *
     * ⚠️ ไม่มี enum โดยตั้งใจ: ข้อความอิสระ เช่น "รอลูกค้าเซ็นกลับ" / "ต่อสัญญาแล้ว รอเอกสาร" ซึ่งเป็น
     * สถานะจริงในการทำงานที่ระบบไม่มีทางเดาเองได้จากวันที่ในสัญญา
     * ⚠️ ไม่ถูกใช้ในเงื่อนไขการกรอง/แจ้งเตือนใดๆ ฝั่ง server — สถานะหมดอายุ/ใกล้หมดอายุยังคำนวณจาก
     * contractEnd เหมือนเดิมทุกจุด (ดู services/OverdueReminder.js) ตัวนี้เป็นข้อความให้คนอ่านล้วนๆ
     */
    statusNote: { type: String },

    /**
     * ✅ (7 ธ.ค. 2569 ผู้ใช้: หน้าภาพรวมสัญญา "ให้จัดการอะไรได้มากกว่านี้ ... ให้ครบถ้วน และสมบูรณ์")
     * ลูกค้าไม่ต่อสัญญา — ปิดเรื่องต่อสัญญาของฉบับนี้ (ระดับสัญญา: ทุกครั้งในสัญญาถือค่าเดียวกัน)
     * ผล: ย้ายจากแถบ "หมดอายุ · รอต่อสัญญา" ไปอยู่ "จบแล้ว" ในแอป และไม่ถูกแจ้งเตือนใกล้หมด/หมดอายุอีก
     * (ดู services/OverdueReminder.js) · ยกเลิกได้ (false = กลับไปรอต่อตามปกติ)
     */
    renewDeclined: { type: Boolean },
    renewDeclinedReason: { type: String },
    renewDeclinedAt: { type: Date },
    // 🔗 (22 ธ.ค. 2569) ผูกกับสัญญาฉบับใหม่ด้วยมือ = contractGroupId ของฉบับใหม่ — ใช้เมื่อออกสัญญาใหม่โดยไม่ได้กด "ต่อสัญญา"
    //    (ชื่อโครงการ/บริษัทอาจสะกดต่างจากเดิม จับคู่อัตโนมัติไม่เจอ) · ดู renewalMap (da-app) / renewedGroups (OverdueReminder)
    renewedToGroupId: { type: String },

    /**
     * หมายเหตุทั่วไปของสัญญา/งาน — ข้อความอิสระที่คนทำงานจดไว้เอง เช่น "ลูกค้าขอเลื่อนรอบ 2 ไปหลังสงกรานต์"
     * / "ต้องแจ้ง รปภ. ล่วงหน้า 1 วัน" ซึ่งเป็นข้อมูลที่ไม่มีช่องไหนในระบบรองรับแต่จำเป็นต้องส่งต่อกัน
     *
     * ⚠️ คนละตัวกับ statusNote ด้านบนโดยตั้งใจ: statusNote คือ "สถานะของสัญญาตอนนี้คืออะไร" ซึ่งไปแทนที่
     * ข้อความสถานะอัตโนมัติในคอลัมน์สถานะ ส่วนตัวนี้เป็นบันทึกทั่วไปที่ไม่เกี่ยวกับสถานะ — ถ้ายุบรวมกัน
     * การจดโน้ตธรรมดาจะไปกลบสถานะหมดอายุ/ใกล้หมดอายุบนหน้าจอทันที
     * ⚠️ ไม่ถูกใช้ในเงื่อนไขการกรอง/แจ้งเตือนใดๆ ฝั่ง server — เป็นข้อความให้คนอ่านล้วนๆ
     */
    remark: { type: String },

    /**
     * ผู้ติดต่อหน้างาน — ชื่อ + เบอร์โทรของคนที่ช่างต้องโทรหาเมื่อไปถึงหน้างาน
     *
     * ⚠️ เก็บไว้ที่ "งาน" ไม่ใช่อ่านสดจากทะเบียนลูกค้าอย่างเดียว เพราะผู้ติดต่อของ "งานครั้งนี้" อาจไม่ใช่
     * ผู้ติดต่อหลักของโครงการ (เช่นงานนี้ให้ประสานกับ ผจก.อาคาร คนละคนกับที่ลงทะเบียนไว้) และคนใน
     * ทะเบียนอาจเปลี่ยนทีหลัง ซึ่งต้องไม่ย้อนไปแก้ประวัติงานเก่าที่เคยติดต่อคนเดิมไว้
     * ✅ ตอนสร้างงานใหม่ ฝั่งหน้าจอเติมค่าจากทะเบียนลูกค้า (Customer.cName / Customer.tel) ให้อัตโนมัติ
     * เป็นค่าตั้งต้น แล้วแก้ทับเฉพาะงานนั้นได้ — ดู applyCustomerContact ใน EventForms
     * ✅ ใบแจ้งงานจากฝ่ายขาย (Dispatch) มีข้อมูลนี้อยู่แล้ว ตอนอนุมัติจะถูกคัดลอกมาที่นี่ด้วย
     * (ดู routes/dispatch.js) ไม่ต้องให้ช่างมากรอกซ้ำเอง
     */
    contactName: { type: String, default: "" },
    contactTel: { type: String, default: "" },

    /**
     * ลำดับการแสดงในช่องวันเดียวกันบนปฏิทิน — ผู้ใช้ลากสลับเองได้ว่าอยากให้งานไหนอยู่บน/ล่าง
     *
     * ✅ เก็บที่ตัวงาน (ไม่ใช่ค่าความชอบรายคน) โดยตั้งใจ — ลำดับงานในวันหนึ่งคือ "จะทำอันไหนก่อน"
     * ซึ่งเป็นข้อมูลของทีม ทุกคนที่เปิดดูวันนั้นต้องเห็นลำดับเดียวกัน ไม่ใช่ต่างคนต่างเรียง
     * ⚠️ ค่าเริ่มต้น 0 ทุกใบ — งานเก่าทั้งระบบจึงเรียงเหมือนเดิมทุกประการ (ตกไปใช้เกณฑ์สำรองคือเวลา
     * เริ่ม/ชื่อเรื่อง เหมือนก่อนมีฟิลด์นี้) จนกว่าจะมีคนลากจัดลำดับวันนั้นเป็นครั้งแรก
     */
    displayOrder: { type: Number, default: 0 },

    /**
     * ✅ (9 ต.ค. 2569) ขั้นตอนทำงานมาตรฐาน 6 ขั้น — รับแจ้ง → เปิด Job → วางแผน → ช่างรับงาน/รายงาน → ติดตามงานไม่เสร็จ → ตรวจและปิดงาน
     *
     * jobNo — เลข Job อัตโนมัติ "JOB-00001/2569" (รันใหม่ทุกปี พ.ศ.) · งานหลายวัน (jobGroupId เดียวกัน) ใช้เลขเดียวกัน
     *   ⚠️ ออกเลขที่ server เท่านั้น (utils/jobNumber.js) ห้ามรับจาก client
     *   ✅ (9 ต.ค. 2569 ผู้ใช้เลือก) ออกเลขเฉพาะงานที่รับผ่านเมนู "รับงาน" — งานเก่า/งานที่ลงจากปฏิทินโดยตรงไม่มีเลข
     */
    jobNo: { type: String, index: true },
    /** รับงานผ่านเมนู "รับงาน" เมื่อไร/ใคร — มีค่า = งานนี้อยู่ในหน้า "รับงาน" (ตามต่อจนปิดงาน) */
    intakeAt: { type: Date, default: null, index: true },
    intakeBy: { type: String, default: "" },
    /**
     * ✅ (15 ต.ค. 2569 ผู้ใช้: "ได้รับแจ้งงานมาเช่น PO หรือใบเสนอราคา ... ลงว่าจากแผนกอะไร")
     * intakeSource = แผนกที่ส่งงานมา: sales ฝ่ายขาย · service ฝ่ายบริการ · project ฝ่ายโครงการ · customer ลูกค้าแจ้งตรง
     * intakeDocType/intakeDocNo = เอกสารต้นทาง (po · quotation · other) — ไฟล์อยู่ใน sitePhotoFiles (source:"intake")
     */
    intakeSource: { type: String, default: "" },
    intakeDocType: { type: String, default: "" },
    intakeDocNo: { type: String, default: "" },
    // ✅ (21 ต.ค. 2569) งานที่ลงจากใบแจ้งงาน — เลขที่ใบแจ้งงาน (WO-xxxxx) ไว้อ้างอิง/ค้นหาในหน้ารับงาน
    dispatchNo: { type: String, default: "" },
    /**
     * ✅ (15 ต.ค. 2569) งาน "ไม่ต้องเข้างาน" (ส่งของ/ขายของ) — ไม่ขึ้นปฏิทิน/งานช่าง
     * รับงาน → ส่งมอบ (deliveredAt) → อัปโหลดใบวางบิล (invoiceFiles) → ตามรับเงินที่หน้าติดตามวางบิล
     */
    noVisit: { type: Boolean, default: false },
    deliveredAt: { type: Date, default: null },
    /**
     * ✅ (15 ต.ค. 2569 ผู้ใช้: "หรืองานที่ต้องการโน๊ตไว้เฉยๆ ที่ต้องทำ") — บันทึกงาน (to-do) ในหน้างานใหม่
     * ไม่ลงตาราง ไม่ออกเลข Job · ทำเสร็จ = noteDoneAt (หายจากรายการรอ/ป้ายตัวเลข เหมือนงานที่ยกเลิก)
     */
    intakeNote: { type: Boolean, default: false },
    noteDoneAt: { type: Date, default: null },
    noteDoneBy: { type: String, default: "" },
    /** เวลาที่ส่งลงตาราง (จากงานรอลงตาราง → มีวันเข้างาน) — เรียงงานในหน้า "งานใหม่" ล่าสุดขึ้นก่อน (11 ต.ค. 2569) */
    scheduledAt: { type: Date, default: null },
    /** เวลาที่ยืนยันนัด (สถานะ → ยืนยันแล้ว) — วันที่ใต้ขั้น "ยืนยันแล้ว" ในสายสถานะงาน (11 ต.ค. 2569) */
    confirmedAt: { type: Date, default: null },
    /**
     * ✅ (9 ต.ค. 2569) ยกเลิกงานที่รับไว้แต่ไม่ได้ทำ — เก็บไว้ดูย้อนหลังพร้อมเหตุผล (ไม่ลบทิ้ง)
     * มีค่า = ไม่ขึ้นในแผงงานล่วงหน้า/ป้ายตัวเลขใดๆ อีก (GET /drafts ตัดออก ยกเว้น ?includeCancelled=1)
     */
    cancelledAt: { type: Date, default: null },
    cancelledBy: { type: String, default: "" },
    cancelReason: { type: String, default: "" },
    /** ความเร่งด่วน — ปกติ / ด่วน (ชุดเดียวกับใบแจ้งงาน Dispatch.priority) */
    priority: { type: String, enum: ["normal", "urgent"], default: "normal" },
    /** วันครบกำหนดของงาน — งานต้องเสร็จภายในวันนี้ (คนละตัวกับวันนัดเข้างาน start/end) */
    dueDate: { type: Date, default: null },
    /** รับแจ้งงานแล้วแต่ข้อมูลยังไม่ครบ ("รอข้อมูล") + ขาดอะไร */
    infoPending: { type: Boolean, default: false },
    infoPendingNote: { type: String, default: "" },
    /** อุปกรณ์/อะไหล่ที่ต้องเตรียมไปหน้างาน (ข้อความอิสระ บรรทัดละรายการ) */
    equipment: { type: String, default: "" },
    /** ช่างกด "รับงาน" (รับทราบ) — ไม่เปลี่ยนสถานะงาน แค่บอกแอดมินว่าใครรับรู้แล้ว */
    acks: [{ userId: String, name: String, at: { type: Date, default: Date.now } }],
    /**
     * ✅ (11 ต.ค. 2569 ผู้ใช้: "การรับทราบงานของช่างให้กดปฏิเสธได้ โดยกรอกเหตุผลมาด้วย")
     * ackDeclines = ประวัติการปฏิเสธทั้งหมด · ackDeclined = เรื่องที่ยังค้าง (ล้างเมื่อมีคนรับทราบ/มอบหมายใหม่)
     */
    ackDeclines: [{ userId: String, name: String, reason: String, at: { type: Date, default: Date.now } }],
    ackDeclined: {
      type: { userId: String, name: String, reason: String, at: Date },
      default: null,
    },
    /**
     * งานไม่เสร็จ / ต้องนัดใหม่ — ช่างแจ้งสาเหตุ ผู้รับผิดชอบขั้นต่อไป และวันนัดที่เสนอ
     * แอดมินลงตารางเอง แล้วกด "จัดการแล้ว" (resolvedAt) · ขอปิดงาน = จัดการแล้วอัตโนมัติ
     * followUpOpen = มีเรื่องที่ยังไม่จัดการ (ไว้กรอง/นับเร็วๆ)
     */
    followUps: [{
      reason: { type: String, default: "" },
      note: { type: String, default: "" },
      nextOwner: { type: String, default: "" },
      proposedDate: { type: Date, default: null },
      reportedBy: String,
      reportedByUserId: String,
      reportedAt: { type: Date, default: Date.now },
      resolvedAt: { type: Date, default: null },
      resolvedBy: { type: String, default: "" },
      resolution: { type: String, default: "" },
    }],
    followUpOpen: { type: Boolean, default: false, index: true },
    /**
     * ✅ (24 ธ.ค. 2569 ผู้ใช้: "เอาใบ Service Report … มาแสดงหน้านี้ … แก้ไขสถานะได้ เช่นงานนี้ยังต้องติดตามต่อ หรือไม่ต้อง เสร็จสิ้นแล้ว")
     * ผลตรวจ Service Report ของงาน (หน้างานเข้า) — ทุกวันของงานเดียวกันค่าเดียวกัน · ไม่มีค่า = ยังไม่ตรวจ
     * state: follow ต้องติดตามต่อ · done ไม่ต้องติดตามแล้ว · reason: ดู services/reportInbox.js
     */
    reportReview: {
      type: new mongoose.Schema({ state: String, reason: String, note: String, nextAt: Date, by: String, byUserId: String, at: Date }, { _id: false }),
      default: undefined,
    },

    docNo: { type: String },
    company: { type: String },
    site: { type: String, required: true },
    /**
     * ✅ (10 ธ.ค. 2569 เฟส 2) ลูกค้า/โครงการในทะเบียน — ระบบเติมให้เองทุกครั้งที่บันทึก (ดู hook ท้ายไฟล์)
     * company/site ยังเป็นชื่อที่แสดงผลเหมือนเดิม แต่ถูกปรับเป็นชื่อหลักของทะเบียนเมื่อเทียบแล้วเป็นรายเดียวกัน
     */
    customerId: { type: mongoose.Schema.Types.ObjectId, ref: "Customer", index: true, default: null },
    province: { type: String, trim: true, default: "" },
    city: { type: String, trim: true, default: "" },
    title: { type: String, required: true },
    system: { type: String },
    time: { type: String },
    team: { type: String },

    // ✅ "ผู้รับผิดชอบ" — คนละแนวคิดกับ team ด้านบน (team คือใครเข้างานจริงในแต่ละครั้ง เปลี่ยนได้ทุกครั้ง
    // ที่มอบหมายคนอื่นไปทำแทน) ตัวนี้คือคนที่รับผิดชอบสัญญา/ลูกค้ารายนี้โดยรวม แก้ไขแยกจาก team ได้อิสระ
    // ผ่านหน้า "ภาพรวมงาน" (ContractOverview.js) — ไม่ได้ตั้งอัตโนมัติตามทีมที่เลือกอีกต่อไปเหมือน
    // resPerson ด้านล่าง ปล่อยว่างได้ (ฝั่งจอ fallback ไปใช้ค่า team เดิมแสดงแทนถ้ายังไม่เคยตั้งค่านี้)
    responsiblePerson: { type: String },
    responsiblePersonId: { type: String },

    // ✅ วันที่บังคับกรอกเฉพาะงานที่ลงตารางแล้วเท่านั้น — งาน "วางแผนล่วงหน้า" (unscheduled)
    // ยังไม่รู้วันที่แน่นอน จึงต้องปล่อยว่างได้จนกว่าจะถูกลาก/กดลงตารางจริง
    date: { type: Date, required: function () { return !this.unscheduled; } },
    backgroundColor: { type: String, required: true },
    textColor: { type: String, required: true },
    fontSize: { type: Number, required: true },
    start: { type: Date }, // เปลี่ยนเป็นรูปแบบ datetime
    end: { type: Date }, // เปลี่ยนเป็นรูปแบบ datetime
    allDay: { type: Boolean, default: true },
    status: { type: String, required: true, default: "กำลังรอยืนยัน" },
    status_two: { type: String },
    status_three: { type: String },
    isAutoUpdated: { type: Boolean },
    // ผู้ใช้ตั้งสถานะเองผ่านหน้าแก้ไข event ไว้หรือไม่ — ใช้กันไม่ให้ auto-transition
    // (ปรับสถานะเป็น "กำลังดำเนินการ" อัตโนมัติเมื่อถึงวันงาน) ไปทับค่าที่ตั้งเองไว้
    manualStatus: { type: Boolean, default: false },

    subject: { type: String },
    description: { type: String },

    startTime: { type: String },
    endTime: { type: String },

    documentSentQuotation: { type: Boolean, default: false },
    documentSentReport: { type: Boolean, default: false },
    documentSentInvoice: { type: Boolean, default: false },
    documentSentCompletion: { type: Boolean, default: false },

    // เอกสาร 3 ชนิดนี้ไม่ได้ต้องมีทุกงาน — ช่างต้องระบุก่อนว่า "มี" (ต้องแนบไฟล์)
    // หรือ "ไม่มี" (ข้ามได้) — null = ยังไม่ได้ระบุ
    quotationApplicable: { type: Boolean, default: null },
    invoiceApplicable: { type: Boolean, default: null },
    completionApplicable: { type: Boolean, default: null },

    // ✅ ระบบติดตามการวางบิล/รับเงิน (billing & AR) — "ครึ่งท้าย" ของสายงานที่เดิมขาดไปทั้งท่อน
    // เดิมระบบรู้แค่ "มูลค่าสัญญา" (jobValue) กับ "ยอดที่เสนอราคาไป" (quotationAmount) และรู้แค่ว่า
    // ส่งใบแจ้งหนี้แล้วหรือยัง (documentSentInvoice เป็น boolean เฉยๆ) — ตอบไม่ได้เลยว่าเดือนนี้
    // วางบิลไปเท่าไร เก็บเงินได้เท่าไร ค้างรับเท่าไร ใครค้างนานสุด
    //
    // ⚠️ เก็บที่ระดับ "งานแต่ละครั้ง" (event) ไม่ใช่ระดับสัญญา — ตามที่บริษัทวางบิลจริงคือวางบิลต่อ
    // ครั้งที่เข้างาน (สัญญา 4 ครั้ง = วางบิล 4 ใบ) ถ้าเก็บที่ระดับสัญญาจะบันทึกแยกครั้งไม่ได้เลย
    //
    // ⚠️ ยอดทุกตัวถูก "คำนวณแล้วเก็บค่าไว้" ตอนบันทึก ไม่ได้คำนวณสดตอนอ่าน — เพราะอัตรา VAT/หัก ณ
    // ที่จ่ายเปลี่ยนได้ในอนาคต ถ้าคำนวณสดจากอัตราปัจจุบัน ใบที่วางบิลไปเมื่อ 2 ปีก่อนจะเปลี่ยนยอดตาม
    // ไปด้วยเงียบๆ ทั้งที่ยอดจริงที่ออกให้ลูกค้าไปแล้วเปลี่ยนไม่ได้ (ดู computeBillingAmounts ฝั่ง route)
    billing: {
      invoiceNo: { type: String, default: "" },
      /**
       * ✅ (10 ธ.ค. 2569 เฟส 3 วงจรรับเงิน) ใบแจ้งหนี้/ใบกำกับภาษีที่ "ออกจากระบบ" (เอกสารขาย SalesDoc)
       * ⚠️ 2 รูปแบบคู่กันตามที่ผู้ใช้สั่ง — invoiceSource "external" = เลขที่/ไฟล์จากโปรแกรมบัญชีเดิม (แนบไฟล์แบบเดิม)
       *    "system" = ออกในระบบ (มีเลขที่เดินหน้าของระบบ + PDF) · ว่าง = ข้อมูลเก่าก่อนมีฟิลด์นี้ (ถือเป็นภายนอก)
       */
      invoiceSource: { type: String, enum: ["", "external", "system"], default: "" },
      invoiceDocId: { type: mongoose.Schema.Types.ObjectId, ref: "SalesDoc", default: null },
      invoiceDocType: { type: String, default: "" },
      /**
       * 🔗 (11 ธ.ค. 2569 ผู้ใช้: "ให้สามารถเชื่อมโยงกับเอกสารขายจริง … แต่ยังคงอัพภายนอกได้แบบเดิม")
       *    linkedChain = บิลนี้ "สะท้อน" ใบวางบิล/ใบกำกับภาษี/ขายเงินสด ที่ผูกงานนี้ในเมนูเอกสารขาย (services/jobLinkSync)
       *    ยอด/เลขที่/วันที่/การรับเงิน (ใบเสร็จ) อัปเดตตามเอกสารจริงเอง — แก้ที่เอกสารขาย ไม่ใช่ที่กล่องนี้
       *    linkedDocIds = ใบที่นับเป็นบิลนี้ (รายงานลูกหนี้ใช้กันนับซ้ำ)
       */
      linkedChain: { type: Boolean, default: false },
      linkedDocIds: { type: [mongoose.Schema.Types.ObjectId], default: undefined },
      invoicedAt: { type: Date, default: null, index: true },
      // เครดิตเทอม: จำนวนวันที่ให้ลูกค้าชำระนับจากวันวางบิล
      creditTermDays: { type: Number, default: 30 },
      // ⚠️ เก็บ dueAt ไว้เลย ไม่คำนวณสดจาก invoicedAt + creditTermDays ทุกครั้ง — เพื่อให้ query
      // "ใบไหนเลยกำหนดชำระแล้วบ้าง" ทำที่ฐานข้อมูลได้ตรงๆ และมี index ช่วย (ตัวเตือนใช้ทุกวัน)
      // ⚠️ ห้ามใส่ index: true ตรงนี้ — index ของฟิลด์นี้ประกาศไว้ท้ายไฟล์แบบ sparse แล้ว
      // (eventSchema.index({ "billing.dueAt": 1 }, { sparse: true })) ถ้าใส่ทั้งสองที่ Mongoose จะ
      // สร้าง index ซ้อนกัน 2 ชุด + เตือน "Duplicate schema index" ทุกครั้งที่เซิร์ฟเวอร์เริ่ม
      // และตัวที่ไม่ sparse จะกิน index ไปกับค่า null ของงานที่ยังไม่ได้วางบิล (ส่วนใหญ่) ฟรีๆ
      dueAt: { type: Date, default: null },

      // ยอดก่อนภาษี = ฐานคำนวณของทุกตัวด้านล่าง
      amountBeforeVat: { type: Number, default: 0 },
      vatRate: { type: Number, default: 7 },
      vatAmount: { type: Number, default: 0 },
      // ภาษีหัก ณ ที่จ่าย — งานบริการนิติบุคคลโดนหัก 3% คิดจาก "ยอดก่อน VAT" เสมอ
      whtRate: { type: Number, default: 3 },
      whtAmount: { type: Number, default: 0 },
      // ยอดที่ลูกค้าต้องโอนจริง = ก่อน VAT + VAT − หัก ณ ที่จ่าย
      netAmount: { type: Number, default: 0 },

      // ✅ รับเงินแบ่งจ่ายได้ — เก็บเป็นรายการ ไม่ใช่ช่องเดียว เพราะลูกค้าจ่ายมัดจำ/แบ่งงวดได้จริง
      // ยอดที่รับแล้วทั้งหมด = ผลรวมของรายการนี้ (ไม่เก็บยอดรวมซ้ำอีกช่อง กันตัวเลข 2 ที่ไม่ตรงกัน)
      payments: [
        {
          amount: { type: Number, required: true },
          paidAt: { type: Date, required: true },
          method: { type: String, default: "" },
          note: { type: String, default: "" },
          // ✅ เลขที่ใบเสร็จ/ใบกำกับที่ออกให้ลูกค้าสำหรับการรับเงินครั้งนี้ — ผูกกับ "รายการรับเงิน"
          // ไม่ใช่กับใบวางบิล เพราะบิลใบเดียวอาจแบ่งรับหลายงวด แต่ละงวดออกใบเสร็จคนละใบ
          receiptNo: { type: String, default: "" },
          /** ✅ (10 ธ.ค. 2569 เฟส 3) ใบเสร็จที่ออกจากระบบสำหรับการรับเงินครั้งนี้ (ว่าง = ใบเสร็จภายนอก/ยังไม่ออก) */
          receiptDocId: { type: mongoose.Schema.Types.ObjectId, ref: "SalesDoc", default: null },
          /** 🔗 รายการที่ระบบสร้างจากใบเสร็จ/ใบลดหนี้/ขายเงินสดในเอกสารขาย (billing.linkedChain) — ลบ/แก้ที่นี่ไม่ได้ */
          synced: { type: Boolean, default: false },
          // ✅ หลักฐานการโอน/ใบเสร็จที่แนบไว้ (1 ใบต่อ 1 รายการรับเงิน)
          // ⚠️ เก็บเป็นฟิลด์แบนๆ ให้เข้าชุดกับ quotationFollowUps ที่ใช้ evidenceFileName/Url/Type
          // อยู่แล้ว ไม่ได้ทำเป็น object ซ้อนหรือ array — 1 การรับเงินมีหลักฐานใบเดียวก็พอ
          slipFileName: { type: String, default: "" },
          slipFileUrl: { type: String, default: "" },
          slipFileType: { type: String, default: "" },
          /**
           * ✅ (17 พ.ย. 2569 ผู้ใช้: "เอกสารการรับเงิน ให้อัปได้หลายไฟล์ ตอนนี้ได้ไฟล์เดียว")
           *    หลักฐานหลายไฟล์ต่อ 1 การรับเงิน (สลิป + ใบเสร็จ + หนังสือรับรองหัก ณ ที่จ่าย ฯลฯ)
           *    ⚠️ slipFile* ด้านบนยังเก็บ = ไฟล์แรก (ข้อมูลเก่า/หน้าจอเก่าอ่านได้) · รายการเก่าที่มีแค่ slipFile*
           *    ถูกย้ายเข้ามาที่นี่ตอนแนบไฟล์เพิ่มครั้งแรก (ดู routes/calendarEvent/billing.js → slipFilesOf)
           */
          slipFiles: {
            type: [{
              fileName: { type: String, default: "" },
              fileUrl: { type: String, default: "" },
              fileType: { type: String, default: "" },
              uploadedAt: { type: Date, default: Date.now },
              uploadedByName: { type: String, default: "" },
            }],
            default: [],
          },
          recordedBy: { type: String, default: "" },
          recordedByName: { type: String, default: "" },
          recordedAt: { type: Date, default: Date.now },
        },
      ],
      note: { type: String, default: "" },
    },

    // ✅ ระบบติดตามใบเสนอราคา (quotation tracking) — แยกจาก quotationApplicable/quotationFiles
    // ด้านบนซึ่งบอกแค่ว่า "มีไฟล์ไหม" เท่านั้น ฟิลด์ชุดนี้ติดตามว่าเกิดอะไรขึ้นหลังจากอัพโหลดแล้ว
    // (ส่งลูกค้าหรือยัง / ลูกค้าอนุมัติ-ปฏิเสธ-ขอแก้ไข / ใครเป็นคนบันทึกผล / มูลค่างาน)
    // 🆕 "cancelled" (19 ธ.ค. 2569 ผู้ใช้: "หน้าติดตามใบเสนอราคาให้มีปุ่มลบหรือยกเลิกรายการ เพราะบางทีอัพเดตไม่ทัน")
    //    = ยกเลิกการติดตาม (เลิกเตือน/เอาออกจากรายการที่ต้องตาม) · กู้คืนได้ — สถานะก่อนยกเลิกเก็บที่ quotationCancel.prevStatus
    quotationStatus: { type: String, enum: ["sent", "approved", "rejected", "revising", "cancelled"] },
    quotationCancel: {
      reason: { type: String, default: "" },
      by: { type: String, default: "" },
      byId: { type: String, default: "" },
      at: { type: Date },
      prevStatus: { type: String, default: null },
    },
    /**
     * 🔗 (11 ธ.ค. 2569) ใบเสนอราคาจากระบบ (เมนูเอกสารขาย) ที่ผูกงานนี้ — quotationLinked = มีใบในระบบที่ออกแล้ว
     *    เลขที่/มูลค่า/วันที่/ยืนราคา และผลอนุมัติ/ปฏิเสธ ตามใบจริงอัตโนมัติ (services/jobLinkSync) · แนบไฟล์ภายนอกได้เหมือนเดิม
     */
    quotationLinked: { type: Boolean, default: false },
    /**
     * 🔗 เอกสารขายทุกใบที่ผูกงานนี้ (ทุกวันของงานเดียวกัน · ไม่รวมใบที่ยกเลิก) — สำเนาย่อสำหรับแสดงในงาน/หน้าการเงิน
     *    ⚠️ ต้นฉบับคือ SalesDoc.eventId — ฟิลด์นี้เขียนโดย services/jobLinkSync เท่านั้น
     */
    salesDocLinks: {
      type: [{
        _id: false,
        docId: { type: mongoose.Schema.Types.ObjectId, ref: "SalesDoc" },
        docType: String, docNumber: String, status: String,
        total: Number, issueDate: Date, dueDate: Date,
        eventId: { type: mongoose.Schema.Types.ObjectId },
      }],
      default: undefined,
    },
    quotationSentAt: Date,
    quotationDecisionAt: Date,
    quotationDecisionBy: { type: String },
    quotationAmount: { type: Number },
    quotationFollowUpNote: { type: String },
    // ✅ ข้อมูลใบเสนอราคาให้ครบแบบที่ใช้ทั่วไป (ผู้ใช้สั่ง 2 ต.ค. 2569 "ข้อมูลไม่สมบูรณ์") — แก้ผ่าน PUT /:id/quotation
    //    ⚠️ quotationNo ใช้ฟิลด์เดียวกับข้อมูลสัญญา (ประกาศไว้ด้านล่าง) — คือเลขที่ใบเสนอราคาเหมือนกัน
    quotationDate: Date,              // วันที่ในใบเสนอราคา
    quotationValidUntil: Date,        // ยืนราคาถึงวันที่
    quotationVatIncluded: { type: Boolean, default: false }, // มูลค่ารวม VAT แล้วหรือยัง
    // ✅ (19 ต.ค. 2569 ผู้ใช้เลือก "เติมให้อัตโนมัติเลย") ช่องที่ AI อ่านจากไฟล์แล้วเติมให้ — หน้าจอติดป้าย "AI" ให้ตรวจ/แก้
    //    แก้ช่องไหนเองแล้ว ช่องนั้นหลุดจากรายการ (ถือว่าคนตรวจแล้ว)
    quotationAiFilled: {
      at: { type: Date, default: null },
      fields: { type: [String], default: undefined },
      confidence: { type: String, default: "" },
      note: { type: String, default: "" },
      fileCount: { type: Number, default: 0 },            // จำนวนไฟล์ที่อ่านรอบล่าสุด
      quotations: { type: [mongoose.Schema.Types.Mixed], default: undefined }, // รายใบ: { quotationNo, files[], quotationDate, grandTotal, totalText, issues[] }
    },
    quotationContact: {               // ผู้ติดต่อฝั่งลูกค้าที่รับใบเสนอราคา
      name: { type: String, default: "" },
      phone: { type: String, default: "" },
      email: { type: String, default: "" },
    },
    quotationDecisionNote: { type: String, default: "" }, // เหตุผลที่ปฏิเสธ / หมายเหตุตอนอนุมัติ
    quotationPoNo: { type: String, default: "" },         // เลขที่ PO ของลูกค้าเมื่ออนุมัติ
    /**
     * ✅ (10 พ.ย. 2569 ผู้ใช้: "งานที่มีใบเสนอราคา 2 ใบ แต่อนุมัติแค่ใบเดียว ให้บันทึกได้งานแยกได้ · ยอดจะไม่ตรง")
     *    ได้งานบางใบ: เลขที่ใบที่ลูกค้าอนุมัติ + ยอดที่อนุมัติจริง (ว่าง/null = อนุมัติทุกใบ ยอดเต็ม quotationAmount)
     */
    quotationApprovedNos: { type: [String], default: undefined },
    /**
     * ✅ (10 พ.ย. 2569 ผู้ใช้: "อัพไฟล์ใบเสนอราคาต่างหากได้ เลือกอิงงาน/งานสัญญาได้ · สัญญาหมดอายุต้องเสนอราคาใหม่ ติดตามได้")
     *    quoteOnly = ใบเสนอราคาแยก (ไม่ใช่งานเข้างาน) — เก็บเป็นงาน unscheduled เพื่อใช้ระบบติดตามชุดเดียวกันทั้งหมด
     *    ⚠️ ไม่ขึ้นในปฏิทิน/รับงาน/แผนงานล่วงหน้า (GET /drafts ตัดทิ้งเว้นแต่ขอ ?quotes=1|only) · ไม่มี contractGroupId (ไม่นับเป็นครั้งของสัญญา)
     *    quoteRef = อิงกับอะไร: { kind: "event"|"contract", eventId, contractGroupId, label } · ไม่มี = ใบลอย
     */
    quoteOnly: { type: Boolean, default: undefined, index: true },
    quoteRef: { type: mongoose.Schema.Types.Mixed, default: null },
    // ✅ (10 พ.ย. 2569) ได้งานบางใบ → ใบที่ยังไม่ได้งานแยกไปติดตามต่อเป็นใบเสนอราคาแยก (id ของใบนั้น)
    quotationSplitTo: { type: String, default: undefined },
    quotationApprovedAmount: { type: Number, default: null },
    /**
     * ✅ (26 ต.ค. 2569 ผู้ใช้: "การอัพเดตว่าได้งาน และ ไม่ได้งาน ให้ช่างส่งคำขอมา และต้องให้แอดมินอนุมัติก่อนเท่านั้น")
     *    คนที่ไม่มีสิทธิ์ editFinance กด ได้งาน/ไม่ได้งาน = ส่ง "คำขอ" ไว้ที่นี่ (สถานะใบยังไม่เปลี่ยน)
     *    ผู้มีสิทธิ์ editFinance อนุมัติ → ใช้ผลตามคำขอ · ไม่อนุมัติ → ล้างคำขอพร้อมเหตุผล
     *    { action: "approve"|"reject", decidedAt, poNo, note, by, byId, at } · null = ไม่มีคำขอค้าง
     */
    quotationDecisionRequest: { type: mongoose.Schema.Types.Mixed, default: null },
    /**
     * ✅ (26 ต.ค. 2569) ผลตรวจเอกสารด้วย AI ก่อนขอปิดงาน (routes/calendarEvent/workflow.js POST /:id/close-check)
     *    { key, at, by, ok, problems[{code, slot, slotLabel, fileName, text, items?}], needQuote, quoteItems[], costUsd }
     *    key = ลายนิ้วมือชุดไฟล์ — ไฟล์เปลี่ยน = ต้องตรวจใหม่
     */
    closeCheck: { type: mongoose.Schema.Types.Mixed, default: null },
    /** ขอให้แอดมินปิดงานแม้เอกสารไม่ผ่าน (เช่น ไม่มีเอกสารจริง) { reason, by, at, problems } */
    closeOverride: { type: mongoose.Schema.Types.Mixed, default: null },
    quotationDecisionApprovedBy: { type: String, default: "" }, // แอดมินที่อนุมัติผล (คนบันทึกผลเองถ้าเป็นแอดมิน)
    quotationDecisionApprovedAt: Date,
    quotationNextFollowUpAt: Date,    // นัดติดตามครั้งถัดไป (ว่าง = ครบ 7 วันหลังติดต่อล่าสุด)

    // ✅ ประวัติการติดตามลูกค้าเรื่องใบเสนอราคาแบบเป็นครั้งๆ (ครั้งที่ 1, 2, 3...) — ช่างหรือแอดมิน/
    // manager คนไหนก็บันทึกได้ (คนที่โทร/คุยกับลูกค้าจริงมักเป็นช่าง) แนบหลักฐานได้ถ้ามี (ไม่บังคับ)
    // attemptNumber คำนวณฝั่ง backend เสมอ (ห้ามรับจาก client) กันเลขซ้ำ/สลับกันตอนมีคนกดพร้อมกัน
    quotationFollowUps: [
      {
        attemptNumber: Number,
        note: String,
        /** ช่องทาง: phone / line / email / visit / other */
        channel: { type: String, default: "" },
        contactedAt: { type: Date, default: Date.now },
        userId: String,
        userName: String,
        evidenceFileName: String,
        evidenceFileUrl: String,
        evidenceFileType: String,
        revision: Number, // ✅ (26 ต.ค. 2569) ติดตามฉบับไหน — ออกฉบับแก้ไข = นับครั้งที่ใหม่
      },
    ],

    // ✅ เอกสารแต่ละชนิดแนบได้หลายไฟล์ (array) — แต่ละไฟล์มี _id ของตัวเองในตัว
    // ไว้ใช้อ้างอิงตอนลบไฟล์เดียวออกจากชุด โดยไม่กระทบไฟล์อื่นในชนิดเดียวกัน
    quotationFiles: [
      {
        fileName: String,
        fileUrl: String,
        fileType: String,
        uploadedAt: { type: Date, default: Date.now },
        // ✅ (27 ธ.ค. 2569 ผู้ใช้: "ให้มีบอกด้วยว่ารูปหรือไฟล์อัพมาตอนไหน … จากขั้นตอนหรือสถานะไหน") ผู้แนบ + สถานะงานตอนที่แนบ (ทุกชนิดไฟล์)
        uploadedBy: String,
        uploadedById: String,
        atStatus: String,
        // ✅ (26 ต.ค. 2569) ฉบับของใบเสนอราคา (0 = ฉบับแรก) · supersededAt = ถูกแทนด้วยฉบับแก้ไขแล้ว (ล็อก ลบไม่ได้ เก็บเป็นประวัติ)
        revision: Number,
        supersededAt: Date,
      },
    ],
    /**
     * ✅ (26 ต.ค. 2569 ผู้ใช้: "เสนอราคาไปแล้วลูกค้าให้แก้ไขรายละเอียด จำเป็นต้องออกใบเสนอราคาใบใหม่ ... เอกสารเดิมที่ส่งไปแล้วแก้ไขไม่ได้")
     *    quotationRevision = ฉบับปัจจุบัน (0 = ฉบับแรก) · ออกฉบับแก้ไข = PUT /:id/quotation action "revise"
     *    quotationRevisions = ประวัติฉบับเดิม [{ rev, quotationNo, amount, sentAt, status, followUps, files[], reason, by, at }]
     */
    quotationRevision: { type: Number, default: 0 },
    quotationRevisions: { type: [mongoose.Schema.Types.Mixed], default: undefined },
    /** ✅ (26 ต.ค. 2569) งานรับเข้าที่อิงเข้ากับงานในตารางนี้ (POST /:id/link-intake) [{ jobNo, title, at, by }] */
    intakeLinks: { type: [mongoose.Schema.Types.Mixed], default: undefined },
    // ✅ (19 ต.ค. 2569 ผู้ใช้: "อยากให้แนบหรือกรอกเอกสารภายหลังกดได้งาน หรือไม่ได้งานด้วย")
    //    เอกสารผลลัพธ์ของใบเสนอราคา — PO/หนังสือตอบรับ (ได้งาน) · อีเมล/หนังสือปฏิเสธ (ไม่ได้งาน)
    quotationResultFiles: [
      {
        fileName: String,
        fileUrl: String,
        fileType: String,
        uploadedAt: { type: Date, default: Date.now },
        uploadedBy: String,
        uploadedById: String,
      },
    ],
    // ✅ (25 ต.ค. 2569) ป้ายสถานะ "สรุป Service Report ด้วย AI" — ตัวข้อมูลสรุปอยู่ใน ServiceReportSummary (แยกคอลเลกชัน ไม่ให้ /event-op หนัก)
    serviceReportAi: {
      status: { type: String, default: "" }, // "" | draft | confirmed
      at: { type: Date, default: null },
      by: { type: String, default: "" },
    },
    reportFiles: [
      {
        fileName: String,
        fileUrl: String,
        fileType: String,
        uploadedAt: { type: Date, default: Date.now },
        uploadedBy: String,
        uploadedById: String,
        atStatus: String,
      },
    ],
    invoiceFiles: [
      {
        fileName: String,
        fileUrl: String,
        fileType: String,
        uploadedAt: { type: Date, default: Date.now },
        uploadedBy: String,
        uploadedById: String,
        atStatus: String,
      },
    ],
    completionFiles: [
      {
        fileName: String,
        fileUrl: String,
        fileType: String,
        uploadedAt: { type: Date, default: Date.now },
        uploadedBy: String,
        uploadedById: String,
        atStatus: String,
      },
    ],

    // ✅ นัดหมายฝ่ายขาย (7 ต.ค. 2569 ผู้ใช้: "เซลเข้างานแล้ว จะกดเข้าพบแล้ว และปิดงาน ต้องให้อัพรูปหน้างานก่อน")
    //    รูปหน้างาน (อัปโหลดผ่าน PUT /upload/:id type=sitePhoto) · ผลการเข้าพบ · เวลาที่เปลี่ยนสถานะ
    //    ⚠️ เปลี่ยนเป็น "เข้าพบแล้ว"/"ปิดงานแล้ว" ต้องผ่าน PUT /:id/sales-status เท่านั้น (ตรวจรูป/ผลการเข้าพบ)
    sitePhotoFiles: [
      {
        fileName: String,
        fileUrl: String,
        fileType: String,
        uploadedAt: { type: Date, default: Date.now },
        uploadedBy: String,
        uploadedById: String,
        atStatus: String,
        // ✅ (10 ต.ค. 2569) รูปที่แนบตอนเช็คอิน = "before" · ตอนเช็คเอาต์ = "after" (ดู routes/attendance.js)
        stage: String,
        // ✅ (10 ต.ค. 2569) ไฟล์ที่ผูกมาจากคำขอลงงาน — source:"dispatch" (ลบจากฝั่งงานไม่ได้ ต้นฉบับอยู่ที่ใบคำขอ)
        source: String,
        sourceLabel: String,
        dispatchId: String,
        // ✅ (26 พ.ย. 2569) ลายนิ้วมือเนื้อไฟล์ (sha256) — กันแนบไฟล์เดิมซ้ำ (routes/calendarEvent/files.js)
        contentHash: String,
      },
    ],
    // ✅ (18 พ.ย. 2569 ผู้ใช้: "ปิดงานไปแล้ว แต่ยังให้สามารถมาอัพไฟล์งานนั้นๆ พร้อมรายละเอียดได้
    //    เพราะบางทีต้องมาอัพไฟล์ใบเสนอราคาย้อนหลังของงานที่ไปเพื่อติดตาม")
    //    เอกสารของนัดเซล (ใบเสนอราคา/เอกสารอื่น) + รายละเอียดต่อไฟล์ — แนบ/แก้ได้ตลอด รวมหลังปิดงาน
    //    (PUT /upload/:id type=salesDoc · PUT /:id/sales-doc/:fileId) · ไม่นับเป็นรูปหน้างาน ไม่เข้าระบบติดตามใบเสนอราคาของงานช่าง
    salesDocFiles: [
      {
        fileName: String,
        fileUrl: String,
        fileType: String,
        uploadedAt: { type: Date, default: Date.now },
        uploadedBy: String,
        uploadedById: String,
        docType: { type: String, default: "other" }, // quotation | other
        note: { type: String, default: "" },
        noteUpdatedAt: Date,
        noteUpdatedBy: String,
      },
    ],
    visitResult: { type: String, default: "" },
    visitedAt: { type: Date, default: null },
    visitedBy: { type: String, default: "" },
    salesClosedAt: { type: Date, default: null },
    salesClosedBy: { type: String, default: "" },

    statusFileName: { type: String },
    statusFileUrl: { type: String },
    statusFileType: { type: String },

    trackStatus1: { type: Boolean, default: false },
    trackStatus1FileName: String,
    trackStatus1FileUrl: String,
    trackStatus1FileType: String,

    trackStatus2: { type: Boolean, default: false },
    trackStatus2FileName: String,
    trackStatus2FileUrl: String,
    trackStatus2FileType: String,

    trackStatus3: { type: Boolean, default: false },
    trackStatus3FileName: String,
    trackStatus3FileUrl: String,
    trackStatus3FileType: String,

    trackStatus4: { type: Boolean, default: false },
    trackStatus4FileName: String,
    trackStatus4FileUrl: String,
    trackStatus4FileType: String,

    trackStatusConfirm: { type: Boolean, default: false },
    trackStatusConfirmFileName: String,
    trackStatusConfirmFileUrl: String,
    trackStatusConfirmFileType: String,

    documentFile: { type: String }, // ✅ สำหรับชื่อไฟล์หลักฐาน

    resPerson: { type: String }, // ✅ สำหรับชื่อไฟล์หลักฐาน

    // ✅ ลูกทีมเพิ่มเติม (คนที่ 2, 3, ...) — แสดงผลอย่างเดียวว่าใครช่วยทำงานนี้บ้าง ไม่มีผลต่อ
    // สิทธิ์แก้ไข/การแจ้งเตือน/การนับงานค้าง ฯลฯ ซึ่งยังผูกกับ team/resPerson (ช่างหลัก) เหมือนเดิม
    teamMembers: [
      {
        userId: String,
        name: String,
      },
    ],

    // ✅ ผูกงานที่เข้าหลายวันแบบไม่ติดกัน (เช่น PM ครั้งที่ 1 ต้องแบ่งเข้า 3 วัน) ให้รู้ว่า
    // เป็น "งานเดียวกัน" — สร้างตอน POST /events ครั้งแรก ทุก record ในชุดเดียวกันจะได้ค่านี้ตรงกัน
    jobGroupId: { type: String, index: true },

    // ✅ ผูก "ครั้งที่ 1-N" ของสัญญาเดียวกันเข้าด้วยกัน (คนละแนวคิดกับ jobGroupId ด้านบนซึ่งผูก
    // วันที่ไม่ติดกันของ "1 ครั้ง" เดียว) — ทุก event ที่เป็นคนละครั้งแต่สัญญาเดียวกันจะได้ค่านี้ตรงกัน
    // พร้อมข้อมูลสัญญาที่ copy ไว้ซ้ำกันทุก record (เหมือน company/system ที่ทำอยู่แล้ว) ใช้แสดงผล
    // แบบตาราง 1 แถวต่อสัญญาในหน้า "ภาพรวมสัญญา" — แก้ไขข้อมูลสัญญาต้องผ่าน PUT /events/contract/:id
    // เพื่อให้อัปเดตพร้อมกันทุก record กันข้อมูลสัญญาเพี้ยนไม่ตรงกันระหว่างครั้ง
    contractGroupId: { type: String, index: true },
    // 🧩 (22 ธ.ค. 2569 ผู้ใช้: "ในสัญญาเดียว แต่ผูกกับการเข้างานหลายระบบ แต่ละระบบเข้างานวันที่และรอบไม่เท่ากัน")
    //    สัญญาเดียวที่มีหลายระบบ = หลายกลุ่ม (contractGroupId ละระบบ — รอบ/ครั้งที่/เตือนรอบแยกกันตามเดิมทุกอย่าง)
    //    ผูกกันด้วย contractBundleId เดียวกัน · ค่า = contractGroupId ของระบบแรกที่สร้าง (เอกสารสัญญา/SOW ผูกที่ค่านี้)
    //    ว่าง = สัญญาระบบเดียวแบบเดิม · ข้อมูลระดับสัญญา (เลขที่/วันที่/ผู้รับผิดชอบ…) ซิงก์ให้ทุกระบบ (ดู BUNDLE_SHARED_FIELDS)
    //    มูลค่าสัญญาเก็บที่ระบบเดียว (ระบบหลัก) — ไม่ซิงก์ กันยอดรวมนับซ้ำ
    contractBundleId: { type: String, index: true },
    contractNo: { type: String },
    quotationNo: { type: String },
    contractStart: Date,
    contractEnd: Date,
    visitCount: Number,
    // ✅ ระยะห่างระหว่างรอบเข้าบำรุงรักษา (เดือน) — เช่น 3 = เข้าทุก 3 เดือน — เป็นข้อมูลอ้างอิงอิสระจาก
    // visitCount เท่านั้น (ไม่ผูก/คำนวณทับกัน เพราะงานจริงเลื่อน/ชนกันได้เสมอ จำนวนครั้งจริงต้องให้
    // ผู้ใช้กำหนดเอง) ใช้เป็นเกณฑ์เตือน "เลยกำหนดรอบถัดไป" แทนค่าตายตัว 3 เดือนเดิม (ดู
    // nextVisitOverdueInfo/checkAndNotifyOverdueContracts) — สัญญาเก่าที่ไม่มีค่านี้ยังคงใช้ค่า
    // เริ่มต้น 3 เดือนเหมือนเดิมทุกประการ ไม่ต้อง migrate ข้อมูลเก่า
    intervalMonths: Number,
    // ✅ จำนวนปีของสัญญา (ปีละ N ครั้ง × กี่ปี) — ไม่มีค่า = คิดจากช่วงวันที่สัญญา (ดู utils/contractVisits.js)
    contractYears: Number,
    // ✅ (26 พ.ย. 2569 ผู้ใช้: "ออกแผนงานทั้งปี … ระบุเดือนของครั้งที่ 1 แล้วเดือนต่อๆ ไปให้คำนวณตามทุกกี่เดือน")
    //    เดือนที่วางแผนเข้าครั้งที่ 1 ("YYYY-MM") — ครั้งต่อไป = เดือนนี้ + (ครั้งที่−1) × intervalMonths ตลอดทุกปีของสัญญา
    //    ระดับสัญญา (แก้ที่ PUT /contract/:id พร้อมกันทุกครั้ง) · ไม่มีค่า = หน้าจอเดาจากครั้งที่ 1 จริง/วันเริ่มสัญญา
    planFirstMonth: { type: String, default: "" },
    // ✅ (26 พ.ย. 2569 ผู้ใช้: "ให้สามารถกดเลือกเดือนเองได้ด้วย แต่แค่ใส่ค่าที่คำนวณมาก่อน") เดือนที่แก้เองรายครั้ง
    //    index = ครั้งที่ − 1 · "" = ใช้ค่าที่คำนวณ (ครั้งที่ 1 ใช้ planFirstMonth เสมอ) · default undefined = ไม่เพิ่มฟิลด์ให้งานเก่า
    planMonths: { type: [String], default: undefined },
    // ✅ (26 พ.ย. 2569 ผู้ใช้: "ทำให้สามารถติดตามแผนงานทั้งปีที่ส่งไปแล้ว มีการลงตามนี้จริงไหม")
    //    แผนที่ "ส่งลูกค้าแล้ว" = ใบแจ้งเข้างานแบบระบุแค่เดือนที่ผูกสัญญานี้ (routes/issuedDocument.js ดูแลให้เอง)
    //    rows = ครั้งที่ (นับรวมทุกปี) → เดือนที่แจ้ง · ใบหลังสุดชนะรายครั้ง · ยกเลิกใบ = เอาออก
    planSentDocs: {
      type: [{
        _id: false,
        docId: { type: mongoose.Schema.Types.ObjectId },
        docNumber: String,
        issuedAt: Date,
        sentByName: String,
        rows: [{ _id: false, time: Number, month: String }],
      }],
      default: undefined,
    },
    estimatedDaysPerVisit: Number,
    jobValue: Number,
    /**
     * ✅ (10 พ.ย. 2569 ผู้ใช้: "งานสัญญาไม่ให้ระบุก่อน/รวม VAT รายครั้ง … ให้ไประบุที่หน้าภาพรวมงาน พร้อมแนบใบเสนอราคา")
     *    jobValueVatIncluded = มูลค่าสัญญา (jobValue) รวม VAT แล้วหรือไม่ · null = ยังไม่ระบุ (คำนวณเป็นก่อน VAT)
     *    ระดับ "สัญญา" — แก้ที่ PUT /contract/:id เท่านั้น · ทุกครั้งของสัญญาใช้ค่านี้เป็น workValueVatIncluded เสมอ
     *    contractQuotationFiles = ใบเสนอราคา/เอกสารมูลค่าของทั้งสัญญา — เก็บชุดเดียวกัน (_id เดียวกัน) ทุกครั้งในสัญญา
     */
    jobValueVatIncluded: { type: Boolean, default: null },
    // ✅ (25 พ.ย. 2569 ผู้ใช้: "ให้มีไฟล์แนบหลักฐานของสัญญานั้นๆ ให้ติดตามได้ง่าย") เอกสารทั้งหมดของสัญญาเก็บที่นี่ชุดเดียว
    //    docType: contract (สัญญาฉบับเซ็น) · quotation (ใบเสนอราคา) · po (ใบสั่งซื้อ/PO) · other (อื่นๆ) · "" = ไฟล์เก่า = ใบเสนอราคา
    //    ⚠️ ใช้ฟิลด์เดิม (ไม่แยกฟิลด์ใหม่) — ทุกทางที่คัดลอก/ล้างข้อมูลสัญญา (สร้างครั้งใหม่ · ย้ายเข้า · แยกออก) ครอบคลุมอยู่แล้ว
    contractQuotationFiles: [
      {
        fileName: String,
        fileUrl: String,
        fileType: String,
        docType: { type: String, default: "" },
        uploadedAt: { type: Date, default: Date.now },
        uploadedBy: String,
        uploadedById: String,
      },
    ],
    // ✅ (2 พ.ย. 2569 ผู้ใช้: "เพิ่มการใส่มูลค่างานของทุกงาน ก่อนที่ช่างจะขอปิดงานได้")
    //    มูลค่างาน "ครั้งนี้" (รายครั้ง/รายงาน) — คนละค่ากับ jobValue (ระดับสัญญา) · ใส่ได้ทุกเมื่อ/ตอนขอปิดงาน (ไม่บังคับ — บางงานไม่มีมูลค่า)
    //    งานเข้าหลายวัน (jobGroupId) เก็บค่าเดียวกันทุกวัน — รวมยอดต้องนับครั้งเดียวต่องาน
    workValue: { type: Number, default: null },
    workValueBy: String,
    workValueAt: Date,
    // ✅ (10 พ.ย. 2569 ผู้ใช้: "ให้เลือกได้ว่าจะระบุยอดบวก VAT หรือยอด Net ทำให้สอดคล้องกันทั้งหมด")
    //    false = ยอดก่อน VAT (Net — ค่าเดิมทั้งหมดถือเป็นแบบนี้ ตรงกับที่วางบิลใช้เป็นยอดก่อน VAT) · true = รวม VAT 7% แล้ว
    workValueVatIncluded: { type: Boolean, default: false },
    // ที่มาของค่า: contract (มูลค่าสัญญา ÷ ครั้ง) · job (มูลค่างานรวม) · quotation (ยอดใบเสนอราคาที่ได้งาน) · ai (อ่านจากไฟล์) · manual
    workValueSource: { type: String, default: "" },
    /**
     * ✅ (17 พ.ย. 2569 ผู้ใช้: "ผู้ปฏิบัติงาน 1 ใส่มูลค่าเข้างานครั้งนั้น 5000 คนที่ 2 ลง 3000 แล้วไม่รวมมูลค่ากัน ให้แยกตามคน")
     *    มูลค่างานรายคน — แต่ละคนในทีมลงยอดของตัวเอง ไม่ทับกัน ไม่บวกรวมกัน
     *    • ใช้ในรายงานรายช่าง (คนนั้นได้ยอดที่ตัวเองลง) · 🔁 (17 พ.ย. 2569 ผู้ใช้: "มูลค่าครั้งนี้คือให้ช่างทุกคนลง · มูลค่ารวมของงานแยกต่างหากโดยผู้รับผิดชอบงานจัดการ") ช่องเดียวรายคน (ไม่รวมกัน) · jobValue = มูลค่างานรวม
     *    • 🔁 ผู้ใช้: "ยอดที่ลงไม่นำมารวมกัน แยกเป็นผลงานของแต่ละคน · แต่ละงานมีมูลค่าครั้งนี้ 1 ค่า"
     *      workValue ด้านบน = มูลค่าครั้งนี้ของงาน (1 ค่า · แอดมิน/ผู้รับผิดชอบ) · jobValue = มูลค่างานรวม · workerValues = ผลงานรายคน (ไม่รวมกัน)
     *    • งานเข้าหลายวัน (jobGroupId) เก็บชุดเดียวกันทุกวัน · 1 คนมีได้ 1 รายการ (ชื่อ = fname เหมือน team/teamMembers)
     *    • บันทึกผ่าน PUT /:id/worker-value เท่านั้น ($pull/$push เฉพาะคนนั้น — สองคนบันทึกพร้อมกันไม่ทับกัน)
     */
    workerValues: {
      type: [{
        _id: false,
        name: { type: String, default: "" },
        userId: { type: String, default: "" },
        amount: { type: Number, default: 0 },
        vatIncluded: { type: Boolean, default: false },
        at: { type: Date, default: Date.now },
        by: { type: String, default: "" },
      }],
      default: [],
    },
    // ✅ ค่าคอมมิชชั่นที่จ่ายให้ฝั่งลูกค้า/ผู้แนะนำงาน — เก็บเป็น "จำนวนเงิน" ไม่ใช่เปอร์เซ็นต์
    // ⚠️ เก็บเปอร์เซ็นต์ไม่ได้ เพราะฐานที่ใช้คิดไม่ตายตัว (บางงานคิดจากมูลค่าสัญญา บางงานคิดจากยอด
    // หลังหักต้นทุน) ถ้าเก็บเป็น % แล้ววันหนึ่งมูลค่างานถูกแก้ ค่าคอมที่ตกลงกันไว้แล้วจะเปลี่ยนตาม
    // เองเงียบๆ ทั้งที่ตกลงกับลูกค้าเป็นตัวเงินไปแล้ว — หน้าจอคำนวณ % ให้ดูเป็นข้อมูลประกอบแทน
    // ⚠️ ระดับ "สัญญา" เหมือน jobValue (ไม่ใช่รายครั้ง) — แก้ทีเดียวมีผลทุกครั้งในสัญญานั้น
    commission: Number,

    // ⚠️ เดิมมีแค่ true/false (งานทั่วไป vs ยังไม่จัดกลุ่ม) — เก็บ field นี้ไว้เฉยๆ เพื่ออ่านข้อมูลเก่าที่
    // เคยยืนยันไปแล้วก่อนหน้านี้ได้ (ดู jobClassification ด้านล่างที่ใช้แทนต่อจากนี้ไป — utils/
    // contractOverdue.js ฝั่ง frontend จะ fallback มาอ่านค่านี้ถ้า jobClassification ยังไม่มีค่า)
    isConfirmedGeneral: { type: Boolean, default: false },
    // ✅ งานที่ไม่มี contractGroupId แบ่งเป็น 3 สถานะ: "" (ยังไม่จัดกลุ่ม — ค่าเริ่มต้น ยังไม่มีใครยืนยัน
    // ว่าเป็นงานเดี่ยวจริงๆ หรือควรอยู่ในสัญญาไหน), "general" (งานทั่วไป), "project" (งานโปรเจค) —
    // แอดมิน/manager กดยืนยันเองผ่านหน้า "ภาพรวมงาน" (ContractOverview.js, ดู PUT /events/:id/classify)
    jobClassification: { type: String, enum: ["", "general", "project"], default: "" },

    // ✅ งาน "วางแผนล่วงหน้า" — บันทึกไว้ก่อนว่ามีงานนี้แน่ๆ แต่ยังไม่ได้กำหนดวันที่ลงตาราง
    // จัดกลุ่มแสดงผลตามเดือนที่ตั้งใจ (plannedMonth) แล้วค่อยลาก/กดลงตารางจริงทีหลัง
    // (ดู POST /events/draft, GET /events/drafts, PUT /events/:id/schedule)
    unscheduled: { type: Boolean, default: false, index: true },
    plannedMonth: { type: String }, // รูปแบบ "YYYY-MM"

    checkInTime: Date,
    checkOutTime: Date,
    // 🔒 (10 ต.ค. 2569) ตั้งโดย server จากบันทึกเช็คอิน/เช็คเอาต์เท่านั้น (routes/attendance.js)
    //    = เช็คอินแรกสุด / เช็คเอาต์ล่าสุดของงานนี้ · PUT /events/:id ไม่รับค่านี้จากเครื่องแล้ว
    checkedInAt: Date,
    checkedOutAt: Date,
    workNote: String,

    closeRequested: { type: Boolean, default: false },
    closeRequestedAt: Date,
    closeRequestedBy: String,
    // ✅ userId ของช่างที่กดขอปิดงานจริงๆ (closeRequestedBy เป็นแค่ชื่อ ใช้แจ้งเตือน push แบบเจาะจงตัวคนไม่ได้
    // เพราะ resPerson/userId ของ event อาจไม่ตรงกับคนที่กดขอปิดงานจริง เช่น มอบหมายผ่านชื่อทีมแบบเก่า)
    closeRequestedByUserId: String,
    closeApprovedAt: Date,
    closeApprovedBy: String,
    closeRejectedAt: Date,
    closeRejectedBy: String,
    closeRejectReason: String,

    // ✅ งานที่สร้างโดยคนที่ไม่ใช่ admin/manager (ช่าง/เซล) ต้องรอแอดมิน/manager อนุมัติก่อนถึงจะถือว่า
    // "ยืนยันแล้วจริง" — ดีฟอลต์ "approved" เพื่อไม่ต้อง migrate ข้อมูลเก่า (งานเก่าทุกงาน + งานที่
    // admin/manager สร้างเองถือว่า approved อัตโนมัติ) ห้ามอ่านฟิลด์นี้ตรงๆ ที่ไหนนอกจาก
    // utils/approvalStatus.js (ฝั่ง frontend) — ต้องถือว่า "ไม่มีค่า" เทียบเท่า "approved" เสมอ
    // แก้ค่าได้ทางเดียวคือผ่าน PUT /events/:id/approval (admin/manager เท่านั้น) ห้าม client ส่งค่า
    // นี้ตรงๆ ผ่าน POST/PUT อื่นเด็ดขาด (ดูคอมเมนต์ allowedFields ใน routes/calendarEvent.js)
    approvalStatus: { type: String, enum: ["approved", "pending", "rejected"], default: "approved", index: true },
    approvalRequestedAt: Date,
    approvalRequestedBy: String, // ชื่อคนขอ (แสดงผลอย่างเดียว)
    // ✅ userId ของคนที่สร้างงานจริง (เทียบ pattern เดียวกับ closeRequestedByUserId ด้านบน — userId/
    // resPerson ของ event อาจไม่ตรงกับคนสร้างจริงเสมอไป เช่น สร้างแทนทีมอื่น)
    approvalRequestedByUserId: String,
    approvalDecidedAt: Date,
    approvalDecidedBy: String,
    approvalRejectReason: String,

    activityLog: [
      {
        userId: String,
        userName: String,
        action: String, // "check_in" | "check_out" | "note_updated" | "file_uploaded"
        timestamp: Date,
        detail: String,
      },
    ],

    // ✅ ช่องทางคุยโต้ตอบกันระหว่างช่างกับแอดมิน/manager แยกจาก activityLog
    // (activityLog เป็น log อัตโนมัติของระบบ ส่วนนี้คือข้อความที่คนพิมพ์เอง เช่น "ขอใบเสนอราคางานนี้")
    comments: [
      {
        userId: String,
        userName: String,
        role: String,
        message: String,
        timestamp: { type: Date, default: Date.now },
        // 💬 (14 ธ.ค. 2569 ERP เฟส 5) @ชื่อ ในข้อความ — คนที่ถูกกล่าวถึงได้แจ้งเตือน (routes/calendarEvent/core.js)
        mentions: { type: [{ _id: false, userId: String, name: String }], default: undefined },
        // 💬 (28 ธ.ค. 2569 แชทงาน) รูป/ไฟล์ที่ส่งในแชท = ไฟล์ใน sitePhotoFiles ของงานนี้ · cid กันส่งซ้ำตอนเน็ตหลุด (routes/chat.js)
        files: { type: [{ _id: false, fileId: String, fileName: String, fileUrl: String, fileType: String }], default: undefined },
        cid: { type: String, default: undefined },
        replyTo: { type: new mongoose.Schema({ id: String, userId: String, by: String, text: String, fileId: String, fileName: String, fileUrl: String, fileType: String }, { _id: false }), default: undefined }, // ตอบกลับข้อความไหน · fileId = เจาะจงรูป/ไฟล์ใบนั้น
        editedAt: { type: Date, default: undefined }, // เจ้าของแก้ข้อความ
        deletedAt: { type: Date, default: undefined }, // เจ้าของยกเลิกข้อความ — เนื้อความและไฟล์ถูกล้างแล้ว
      },
    ],
    // 📌 ข้อความที่ปักไว้บนสุดของห้องแชท (ห้องละ 1)
    chatPin: { type: new mongoose.Schema({ id: String, by: String, text: String, pinnedBy: String, at: Date }, { _id: false }), default: undefined },

    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    lastModifiedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true },
);

// ใช้ pre middleware ในการแปลง string เป็น datetime ก่อนเก็บลงฐานข้อมูล
eventSchema.pre("save", function (next) {
  if (this.start && typeof this.start === "string") {
    this.start = moment(this.start).toDate();
  }
  if (this.end && typeof this.end === "string") {
    this.end = moment(this.end).toDate();
  }

  // ⚠️ end ของงาน allDay เป็นแบบ exclusive (ธรรมเนียมของ FullCalendar ที่ใช้ทั้งแอป) — งานวันเดียว
  // ต้องเก็บ end = start + 1 วัน ฝั่งแสดงผลถึงลบ 1 วันคืนได้ตรงวัน
  // 🐛 ถ้าเส้นทางไหนเผลอเก็บ end = วันสุดท้ายจริง (หรือเท่ากับ start) การ์ดจะโชว์วันที่กลับหัว
  // เช่น "24 – 23 ส.ค. 2569" — ผู้ใช้เจอกับตามาแล้วในหน้างานของช่าง
  // ✅ ปิดตายที่โมเดล ครอบทุก route ที่สร้าง/แก้งาน ไม่ต้องไล่แก้ทีละที่แล้วตกหล่นอีก
  if (this.allDay && this.start && this.end && this.end <= this.start) {
    this.end = moment(this.start).add(1, "day").toDate();
  }
  next();
});

// ✅ (11 ต.ค. 2569 ผู้ใช้: "งานเก่าๆ อยากให้มีเลข Job เหมือนงานที่ลงใหม่ ไม่ว่าจะลงผ่านหน้าไหน ให้เป็นรูปแบบเดียวกัน เรียงลำดับ")
//    ออกเลข Job ให้ทุกงานใหม่ที่ไม่ใช่นัดฝ่ายขาย ไม่ว่าจะสร้างจากหน้าไหน (ปฏิทิน · รับงาน · คำขอลงงาน · สัญญา)
//    งานหลายวัน (jobGroupId เดียวกัน) ใช้เลขเดียวกัน — ปิดตายที่โมเดล ไม่ต้องไล่เติมทีละ route
eventSchema.pre("save", async function () {
  if (!this.isNew || this.jobNo || this.department === "sales" || this.intakeNote) return;
  const { assignJobNo } = require("../utils/jobNumber");
  await assignJobNo(this);
});

// ✅ (10 ธ.ค. 2569 เฟส 2 ข้อมูลลูกค้าชุดเดียว) ผูกงานกับทะเบียนลูกค้าทุกครั้งที่บันทึก ไม่ว่าจะมาจากหน้าไหน
//    • ชื่อที่ตรงกับทะเบียน (ตรงตัว / ชื่อเดิมที่เคยรวมไว้ / เทียบแล้วเท่ากัน) → ใช้ชื่อหลักของทะเบียน + customerId
//    • ไม่เจอในทะเบียน → เก็บตามที่พิมพ์ (customerId ว่าง) — ไปโผล่ในหน้า "ตรวจข้อมูลลูกค้า" ให้แอดมินผูก/เพิ่ม
//    ⚠️ ห้ามทำให้การบันทึกงานล้ม — ทะเบียนมีปัญหาก็บันทึกงานตามที่พิมพ์ไปก่อน
{
  const applyResolved = async (target, company, site) => {
    try {
      const hit = await require("../services/customerRegistry").resolve(company, site);
      if (!hit) return null;
      return { company: hit.customer.cCompany || "", site: hit.customer.cSite, customerId: hit.customer._id, how: hit.how };
    } catch (err) {
      console.error("⚠️ ผูกงานกับทะเบียนลูกค้าไม่สำเร็จ:", err.message);
      return null;
    }
  };
  eventSchema.pre("save", async function () {
    if (!(this.isNew || this.isModified("company") || this.isModified("site") || !this.customerId)) return;
    const touched = this.isNew || this.isModified("company") || this.isModified("site");
    const r = await applyResolved(this, this.company, this.site);
    // ⚠️ บันทึกเรื่องอื่น (เช่นกดรับทราบ) ที่ไม่ได้แก้ชื่อ — ผูก id อย่างเดียวเมื่อชื่อตรงตัว ไม่เปลี่ยนชื่อทีละวันของงานหลายวัน
    //    (ชื่อที่ต้องปรับให้เป็นชื่อหลัก ทำทีเดียวทั้งชุดในรอบซิงก์ — ดู syncAllEvents)
    if (r && (touched || r.how === "exact")) { this.company = r.company; this.site = r.site; this.customerId = r.customerId; }
    else if (touched) this.customerId = null;
  });
  // updateOne/updateMany/findOneAndUpdate ที่แก้ชื่อบริษัท/โครงการ — ปรับชื่อ + customerId ในคำสั่งเดียวกัน
  eventSchema.pre(["updateOne", "updateMany", "findOneAndUpdate"], async function () {
    if (this.getOptions()?.skipCustomerResolve) return;
    const u = this.getUpdate() || {};
    const set = u.$set || u;
    if (!("company" in set) && !("site" in set)) return;
    // ⚠️ แก้แค่ช่องเดียว (เช่นเฉพาะ site) ต้องรู้อีกช่องจากเอกสารจริง — กรณีนี้ข้าม ให้ hook save/รอบซิงก์รายวันจัดการ
    if (!("company" in set) || !("site" in set)) return;
    const r = await applyResolved(null, set.company, set.site);
    const patch = r ? { company: r.company, site: r.site, customerId: r.customerId } : { customerId: null };
    if (u.$set) Object.assign(u.$set, patch); else Object.assign(u, patch);
    this.setUpdate(u);
  });
}

// ✅ เช็คช่างชนกัน (double-booking) ต้อง query ตาม resPerson + ช่วงวันที่ทุกครั้งที่สร้าง/แก้ไขงาน
// เดิมไม่มี index รองรับเลย (มีแค่ jobGroupId/unscheduled แยกฟิลด์เดี่ยวๆ) query จะช้าเมื่อข้อมูลเยอะขึ้น
eventSchema.index({ resPerson: 1, start: 1, end: 1 });
// ✅ หน้าการดำเนินงาน/รายงาน กรองด้วย department แล้วเรียงตาม start เสมอ (ดู routes/calendarEvent)
// ⚠️ ไม่มี index ตัวนี้ MongoDB ต้องดึงทั้งชุดมาเรียงในหน่วยความจำ ซึ่งมีเพดาน 32MB —
//    พองานแตะหลักพันขึ้นไปจะเริ่มช้า และสุดท้ายจะ error ทั้ง endpoint โดยไม่มีอะไรเตือนล่วงหน้า
// ⚠️ ลำดับฟิลด์สำคัญ: ตัวกรอง (department) ต้องมาก่อนตัวเรียง (start) ไม่งั้น index ใช้ช่วยเรียงไม่ได้
eventSchema.index({ department: 1, start: -1 });
// ✅ (12 ต.ค. 2569) คลังงานในหน่วยความจำซิงก์ด้วย updatedAt (ดู services/eventOpCache.js)
eventSchema.index({ updatedAt: 1 });

// ✅ ตัวเตือน "ใบที่เลยกำหนดชำระ" รันทุกวันและ query ด้วย billing.dueAt เสมอ — sparse เพราะงาน
// ส่วนใหญ่ยังไม่ได้วางบิล (dueAt เป็น null) ไม่ต้องกินพื้นที่ index ไปกับ null เป็นแสนแถว
eventSchema.index({ "billing.dueAt": 1 }, { sparse: true });

// ✅ (11 ต.ค. 2569) งานเปลี่ยนเมื่อไร → ล้างแคชของ GET /events/event-op ทันที (ดู services/eventOpCache.js)
//    ครอบทุกเส้นทางที่เขียนผ่าน Mongoose — ไม่ต้องไล่จำไปล้างทีละ route
{
  const bumpCache = () => require("../services/eventOpCache").bump();
  eventSchema.post("save", bumpCache);
  eventSchema.post(["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "deleteOne", "deleteMany", "findOneAndDelete"], bumpCache);
  eventSchema.post("deleteOne", { document: true, query: false }, bumpCache);
  eventSchema.post("insertMany", bumpCache);
  eventSchema.post("bulkWrite", bumpCache);
}

const Events = mongoose.model("CalendarEvent", eventSchema);

module.exports = Events;

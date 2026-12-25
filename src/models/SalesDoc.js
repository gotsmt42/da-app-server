const mongoose = require("../db");

/**
 * SalesDoc — เอกสารขาย (10 ธ.ค. 2569 ผู้ใช้: "เอกสารขายต่างๆ ให้ทำหน้าแยกออกมาเป็นเมนูเลย ให้สามารถออกใบได้ เพิ่มรายการ
 *            และข้อมูล และหมายเหตุที่ครบถ้วน ให้สมบูรณ์")
 *
 *   quotation   ใบเสนอราคา (QT)          invoice     ใบวางบิล / ใบแจ้งหนี้ (IV)
 *   tax_invoice ใบกำกับภาษี (TI)          receipt     ใบเสร็จรับเงิน (RC)
 *   cash_sale   ขายเงินสด (CS)           credit_note ใบลดหนี้ (CN)          debit_note ใบเพิ่มหนี้ (DN)
 *
 * ✅ 2 รูปแบบตามที่ผู้ใช้สั่ง — source "system" = สร้างในระบบ (รายการ/ยอด/PDF) · "external" = บันทึกเอกสารจากโปรแกรมเดิม
 *    (เลขที่ + ยอด + ไฟล์แนบ) ให้ค่อยๆ ทยอยย้ายเข้าระบบ โดยรายงานลูกหนี้/การรับเงินนับรวมกันได้
 * ✅ ผูกงาน (eventId) ได้แต่ไม่บังคับ — ใบแจ้งหนี้/ใบเสร็จที่ออกจากกล่อง "วางบิล / รับเงิน" ของงานก็เป็นเอกสารชุดนี้
 * ⚠️ ยอดทุกตัวคำนวณที่ server (utils/salesDocCalc.js) แล้วเก็บค่าไว้ — ไม่รับยอดรวมจากหน้าเว็บ
 * ⚠️ เลขที่ออกตอน "ออกเอกสาร" (ร่างยังไม่มีเลขที่) — เลขไม่ขาดช่วงจากร่างที่ทิ้งไป
 */
// 🚚 delivery_note = ใบส่งของ (11 ธ.ค. 2569) — ไม่นับเป็นยอดขาย/ลูกหนี้ · ออกจากใบเสนอราคาได้หลายใบ (ส่งทยอย)
const DOC_TYPES = ["quotation", "invoice", "tax_invoice", "receipt", "cash_sale", "credit_note", "debit_note", "delivery_note"];
// collecting = รอเก็บเงิน — ใบเสร็จที่ออกแล้วแต่ยังไม่ได้รับเงินจริง · ใบแจ้งหนี้/ใบกำกับที่ออกใบเสร็จครบยอดแล้วแต่เงินยังไม่เข้า (11 ธ.ค. 2569)
const STATUSES = ["draft", "issued", "sent", "approved", "rejected", "partial", "collecting", "paid", "cancelled"];

const itemSchema = new mongoose.Schema(
  {
    description: { type: String, default: "" },
    code: { type: String, default: "" },   // 🏷️ รหัสสินค้า/บริการ แยกจากชื่อ (15 ธ.ค. 2569) — เอกสารเก่ารวมไว้ใน description
    detail: { type: String, default: "" },
    qty: { type: Number, default: 1 },
    unit: { type: String, default: "" },
    unitPrice: { type: Number, default: 0 },
    discount: { type: Number, default: 0 }, // ส่วนลดของบรรทัด — บาท หรือ % ตาม discountType
    discountType: { type: String, enum: ["amount", "percent"], default: "amount" },
    amount: { type: Number, default: 0 },   // qty × unitPrice − ส่วนลด (server คำนวณ)
    itemId: { type: String, default: "" },  // สินค้า/บริการในทะเบียน (ถ้าเลือกจากทะเบียน)
  },
  { _id: false },
);

// 🧾 (14 ธ.ค. 2569) ใบวางบิลรวม / ใบเสร็จรวม — บิลที่รวมไว้ในใบนี้ 1 แถวต่อใบ · ยอด = ยอดที่วาง/ตัดชำระของบิลนั้น (แช่แข็งตอนสร้าง)
const billOfSchema = new mongoose.Schema(
  {
    docId: { type: mongoose.Schema.Types.ObjectId, ref: "SalesDoc", required: true },
    docType: { type: String, default: "" },
    docNumber: { type: String, default: "" },
    issueDate: { type: Date, default: null },
    dueDate: { type: Date, default: null },
    projectName: { type: String, default: "" },
    vatRate: { type: Number, default: 0 },
    whtRate: { type: Number, default: 0 },
    beforeVat: { type: Number, default: 0 },
    vat: { type: Number, default: 0 },
    total: { type: Number, default: 0 },
    wht: { type: Number, default: 0 },
    net: { type: Number, default: 0 },
  },
  { _id: false },
);

const fileSchema = new mongoose.Schema(
  { fileName: String, fileUrl: String, fileType: String, uploadedAt: { type: Date, default: Date.now }, uploadedByName: String },
  { _id: true },
);

const salesDocSchema = new mongoose.Schema(
  {
    docType: { type: String, enum: DOC_TYPES, required: true, index: true },
    docNumber: { type: String, default: "", index: true },
    status: { type: String, enum: STATUSES, default: "draft", index: true },
    source: { type: String, enum: ["system", "external"], default: "system" },

    issueDate: { type: Date, default: Date.now, index: true },
    creditTermDays: { type: Number, default: 0 },
    dueDate: { type: Date, default: null },     // ใบแจ้งหนี้/ใบกำกับภาษี: ครบกำหนดชำระ · ใบเสนอราคา: ยืนราคาถึง

    customer: {
      customerId: { type: mongoose.Schema.Types.ObjectId, ref: "Customer", default: null, index: true },
      name: { type: String, default: "" },
      branch: { type: String, default: "" },
      taxId: { type: String, default: "" },
      address: { type: String, default: "" },
      contact: { type: String, default: "" },
      tel: { type: String, default: "" },
      email: { type: String, default: "" },
    },
    projectName: { type: String, default: "" },
    jobTitle: { type: String, default: "" }, // ชื่องาน (10 ธ.ค. 2569 ผู้ใช้: "ลืมให้มีการใส่ชื่องานด้วย")

    items: { type: [itemSchema], default: [] },
    discount: { type: Number, default: 0 },      // ส่วนลดท้ายบิล — บาท หรือ % ตาม discountType
    discountType: { type: String, enum: ["amount", "percent"], default: "amount" },
    vatMode: { type: String, enum: ["exclusive", "inclusive", "none"], default: "exclusive" },
    vatRate: { type: Number, default: 7 },
    whtRate: { type: Number, default: 0 },
    amounts: {
      subtotal: { type: Number, default: 0 },     // รวมรายการ (หลังส่วนลดรายบรรทัด)
      discount: { type: Number, default: 0 },
      deposit: { type: Number, default: 0 },      // หักเงินมัดจำ (ก่อน VAT)
      beforeVat: { type: Number, default: 0 },    // มูลค่าก่อนภาษี
      vat: { type: Number, default: 0 },
      total: { type: Number, default: 0 },        // รวมทั้งสิ้น (รวม VAT)
      wht: { type: Number, default: 0 },
      net: { type: Number, default: 0 },          // ยอดชำระสุทธิ (หลังหัก ณ ที่จ่าย)
    },

    // ── อ้างอิง ──
    refDoc: {
      docId: { type: mongoose.Schema.Types.ObjectId, ref: "SalesDoc", default: null, index: true },
      docType: { type: String, default: "" },
      docNumber: { type: String, default: "" },
    },
    // เอกสารที่ออกต่อจากใบนี้ล่าสุด (ไม่นับร่าง/ยกเลิก) — อัปเดตโดย svc.refreshChain ทุกครั้งที่ใบลูกออก/ยกเลิก
    // 🔗 (10 ธ.ค. 2569 ผู้ใช้: "ถ้ามีการกดออกใบวางบิลแล้ว ให้ขึ้นว่าอนุมัติ ดำเนินการแล้วเลย … เชื่อมโยงให้สอดคล้อง ป้องกันข้อผิดพลาด")
    //    หน้าเว็บใช้แสดง "ดำเนินการแล้ว → BL…" และล็อกการแก้ไข/เปลี่ยนสถานะของใบต้นทาง
    nextDoc: {
      docId: { type: mongoose.Schema.Types.ObjectId, ref: "SalesDoc", default: null },
      docType: { type: String, default: "" },
      docNumber: { type: String, default: "" },
      count: { type: Number, default: 0 },
    },
    // 💳 แบ่งจ่าย (11 ธ.ค. 2569 ผู้ใช้: "ตัวอย่างมีระบบแบ่งจ่าย ให้เพิ่มเข้าไปด้วย ให้ละเอียด สมบูรณ์")
    //    ใบลูก (ใบวางบิล/ใบกำกับ/ขายเงินสด ที่แบ่งจากใบเสนอราคา): งวดที่เท่าไร · กี่ % · ยอดงวดนี้ · จากยอดเต็มเท่าไร
    installment: {
      no: { type: Number, default: 0 },        // 0 = ไม่ใช่ใบแบ่งจ่าย
      percent: { type: Number, default: 0 },
      amount: { type: Number, default: 0 },    // ยอดรวมทั้งสิ้นของงวดนี้ (รวม VAT)
      of: { type: Number, default: 0 },        // ยอดรวมทั้งสิ้นของใบเสนอราคาตอนแบ่ง
    },
    // ใบเสนอราคา: สรุปการแบ่งจ่าย (อัปเดตโดย svc.refreshChain) — count = จำนวนงวดที่ออกแล้ว · billed = ยอดที่ออกแล้วรวม
    split: {
      count: { type: Number, default: 0 },
      billed: { type: Number, default: 0 },
    },
    // 🧾 ใบวางบิลรวม (invoice) / ใบเสร็จรวม (receipt) — ว่าง = ใบปกติ · รายการ/ยอดสร้างจากชุดนี้เสมอ (แก้รายการเองไม่ได้)
    billOf: { type: [billOfSchema], default: [] },
    // 💵 หักเงินมัดจำ (14 ธ.ค. 2569) — มูลค่าก่อน VAT ที่หักจากใบรับมัดจำ (isDeposit) ของลูกค้ารายเดียวกัน
    deposit: {
      docId: { type: mongoose.Schema.Types.ObjectId, ref: "SalesDoc", default: null },
      docType: { type: String, default: "" },
      docNumber: { type: String, default: "" },
      amount: { type: Number, default: 0 },
    },
    isDeposit: { type: Boolean, default: false }, // ใบนี้เป็นใบรับเงินมัดจำ (หักออกจากใบถัดไปได้)
    // 📄 หนังสือรับรองหัก ณ ที่จ่าย (50 ทวิ) ที่ได้รับจากลูกค้า — ใบเสร็จ/ขายเงินสดที่มียอดหัก ณ ที่จ่าย
    whtCert: {
      received: { type: Boolean, default: false },
      receivedAt: { type: Date, default: null },
      certNo: { type: String, default: "" },
      note: { type: String, default: "" },
      fileUrl: { type: String, default: "" },
      fileName: { type: String, default: "" },
      by: { type: String, default: "" },
    },
    reference: { type: String, default: "" },     // PO / สัญญา / เลขอ้างอิงลูกค้า
    eventId: { type: mongoose.Schema.Types.ObjectId, ref: "CalendarEvent", default: null, index: true },
    jobNo: { type: String, default: "" },
    paymentId: { type: String, default: "" },     // ใบเสร็จของ "การรับเงิน" ในบิลของงาน

    // 🧾 ใบวางบิลที่ "ออกคู่ใบกำกับภาษี" — กดออกใบวางบิลครั้งเดียว ระบบออกใบกำกับภาษี (อ้างอิงใบวางบิล) ให้ทันที
    pairTax: { type: Boolean, default: false },
    // 🚚 ใบส่งของ — สถานที่ส่ง · ซ่อนราคาบนเอกสาร · บันทึกตอนส่งจริง (วันที่ · ผู้รับ)
    delivery: {
      shipTo: { type: String, default: "" },
      hidePrices: { type: Boolean, default: false },
      deliveredAt: { type: Date, default: null },
      receivedBy: { type: String, default: "" },
      note: { type: String, default: "" },
    },
    // ใบลดหนี้/ใบเพิ่มหนี้
    adjust: {
      originalAmount: { type: Number, default: 0 },  // มูลค่าตามเอกสารเดิม (ก่อน VAT)
      correctAmount: { type: Number, default: 0 },   // มูลค่าที่ถูกต้อง
      reason: { type: String, default: "" },
    },
    // ใบเสร็จ/ขายเงินสด
    payment: {
      method: { type: String, default: "" },
      paidAt: { type: Date, default: null },
      bank: { type: String, default: "" },
      chequeNo: { type: String, default: "" },
    },

    salesperson: { userId: { type: String, default: "" }, name: { type: String, default: "" } },
    notes: { type: String, default: "" },          // หมายเหตุบนเอกสาร
    paymentTerms: { type: String, default: "" },   // เงื่อนไขการชำระ / การยืนราคา
    paymentInfo: { type: String, default: "" },    // ช่องทางชำระเงิน (บัญชีธนาคาร)
    internalNote: { type: String, default: "" },   // บันทึกภายใน (ไม่พิมพ์)
    // 📎 (25 ธ.ค. 2569 ผู้ใช้: "ให้อัพไฟล์เอกสารที่อัพในโน๊ตได้ด้วย เผื่อเป็นหลักฐาน") ไฟล์แนบของบันทึกภายใน — ไม่พิมพ์ ไม่ส่งลูกค้า
    //    แยกจาก files (ตัวเอกสารภายนอกเอง)
    noteFiles: { type: [fileSchema], default: [] },

    // เอกสารภายนอก (source = external)
    externalNo: { type: String, default: "" },
    files: { type: [fileSchema], default: [] },

    // ผู้ออกเอกสาร (หัวกระดาษ) — แช่แข็งไว้ในเอกสาร · ร่างเปลี่ยนบริษัทได้ ออกแล้วล็อก (10 ธ.ค. 2569: เลือกบริษัทผู้ออกได้)
    seller: {
      companyId: { type: mongoose.Schema.Types.ObjectId, ref: "SellerCompany", default: null },
      shortName: String, nameTh: String, nameEn: String, address: String, taxId: String,
      branch: String, phone: String, email: String, website: String, logoUrl: String, builtinLogo: Boolean,
    },
    // ลายเซ็นอิเล็กทรอนิกส์ช่องผู้ออกเอกสาร (เก็บ hash — รูปจริงอยู่ SignatureImage) · 10 ธ.ค. 2569
    signature: { userId: String, name: String, position: String, signedAt: Date, hash: String },
    createdBy: { userId: String, name: String },
    issuedBy: { userId: String, name: String },
    issuedAt: { type: Date, default: null },
    sentAt: { type: Date, default: null },        // ส่งให้ลูกค้าแล้ว
    decidedAt: { type: Date, default: null },     // ใบเสนอราคา: ลูกค้าอนุมัติ/ปฏิเสธเมื่อ
    cancelledAt: { type: Date, default: null },
    cancelReason: { type: String, default: "" },
    // 📦 (15 ธ.ค. 2569) สต๊อกที่ตัดตอนออกใบกำกับภาษี/ขายเงินสด — ใช้คืนยอดตอนยกเลิก (คืนครั้งเดียว: stockReturnedAt)
    stockPosted: { type: [{ _id: false, stockItemId: String, name: String, unit: String, dept: String, qty: Number }], default: [] },
    stockPostedAt: { type: Date, default: null },
    stockReturnedAt: { type: Date, default: null },
    log: { type: [{ _id: false, at: { type: Date, default: Date.now }, by: String, action: String, detail: String }], default: [] },
  },
  { timestamps: true },
);

salesDocSchema.index({ docType: 1, issueDate: -1 });
salesDocSchema.index({ "customer.name": 1 });
salesDocSchema.index({ "seller.companyId": 1, docType: 1, issueDate: -1 });
// ⚡ (10 ธ.ค. 2569 ผู้ใช้: "ปรับปรุงประสิทธิภาพ … ให้รองรับเอกสารเยอะๆ ในอนาคต")
//    รายการเรียง issueDate+createdAt · เอกสารที่อ้างถึงใบนี้ (refDoc) · ฝ่ายขายเห็นเฉพาะของตัวเอง
salesDocSchema.index({ docType: 1, issueDate: -1, createdAt: -1 });
salesDocSchema.index({ "refDoc.docId": 1, status: 1 });
salesDocSchema.index({ "createdBy.userId": 1, docType: 1, issueDate: -1 });
salesDocSchema.index({ "billOf.docId": 1, status: 1 });
salesDocSchema.index({ "deposit.docId": 1, status: 1 });

// 🔗 เอกสารที่ผูกงานเปลี่ยน → สะท้อนเข้างาน (ติดตามใบเสนอราคา · บิล/รับเงิน · รายการเอกสารในงาน) — services/jobLinkSync
// ⚠️ require ตอนเรียก (กันวงจร require) · รวมคำขอที่มาติดๆ กัน · ไม่บล็อกการบันทึกเอกสาร
const scheduleJobSync = (doc) => { if (doc?.eventId) require("../services/jobLinkSync").schedule(doc.eventId); };
salesDocSchema.post("save", scheduleJobSync);
salesDocSchema.post("deleteOne", { document: true, query: false }, scheduleJobSync);

const SalesDoc = mongoose.model("SalesDoc", salesDocSchema);
SalesDoc.DOC_TYPES = DOC_TYPES;
SalesDoc.STATUSES = STATUSES;
module.exports = SalesDoc;

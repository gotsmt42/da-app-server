/**
 * WhtCertificate — หนังสือรับรองการหักภาษี ณ ที่จ่าย (50 ทวิ) ที่ "บริษัทเป็นผู้หัก" (ฝั่งจ่ายเงิน)
 *
 * ✅ (14 ธ.ค. 2569 ผู้ใช้: "ออกพวกใบหัก ณ ที่จ่าย … ทำข้อ 1 2 3 เลย ให้ครบสมบูรณ์")
 *    ออกได้ 3 ทาง: จากใบเบิกค่าจ้างผู้รับเหมาที่มียอดหัก (source.kind = "contractor") · ออกเอง (manual)
 *    · บันทึกหนังสือที่ออกจากโปรแกรมอื่น (source.kind = "external" แนบไฟล์ — ตามกฎ "ต้องมีทั้ง 2 ทาง")
 *    ใช้ทำใบแนบ ภ.ง.ด.3 / ภ.ง.ด.53 รายเดือน (GET /tax/wht?month=…) — ลำดับที่ในแบบคำนวณจากการเรียง ไม่เก็บ
 *
 * ⚠️ คนละเรื่องกับ SalesDoc.whtCert — อันนั้นคือ 50 ทวิ ที่ "ลูกค้าหักเรา" แล้วส่งมาให้ (ฝั่งขาย)
 * ⚠️ ข้อมูลผู้จ่าย (payer) แช่แข็ง ณ วันออก — หลักฐานภาษีต้องไม่เปลี่ยนตามการแก้ข้อมูลบริษัทภายหลัง
 */
const mongoose = require("../db");

const PND = ["pnd1a", "pnd2", "pnd3", "pnd53"];
/** แถวของแบบ 50 ทวิ: 1 เงินเดือน 40(1) · 2 ค่าธรรมเนียม/นายหน้า 40(2) · 3 ค่าลิขสิทธิ์ 40(3) · 4 ดอกเบี้ย/เงินปันผล 40(4) · 5 ตามคำสั่ง ม.3 เตรส · 6 อื่นๆ */
const ROWS = [1, 2, 3, 4, 5, 6];
const CONDITIONS = ["withhold", "always", "once", "other"];

const lineSchema = new mongoose.Schema({
  type: { type: String, default: "service" },        // คีย์ประเภทเงินได้ (ดู INCOME_TYPES ฝั่งหน้าจอ)
  row: { type: Number, enum: ROWS, default: 5 },
  label: { type: String, default: "", trim: true },  // ข้อความบนแบบ เช่น "ค่าจ้างทำของ"
  payDate: { type: Date, default: null },
  rate: { type: Number, default: 0, min: 0, max: 100 },
  amount: { type: Number, default: 0, min: 0 },
  tax: { type: Number, default: 0, min: 0 },
  // ข้อย่อยของเงินปันผล ข้อ 4 (ข) บนแบบ 50 ทวิ: "1.1"–"1.4" · "2.1"–"2.5" (subNote = อัตราอื่นๆ / อื่นๆ ที่ระบุเอง)
  sub: { type: String, default: "" },
  subNote: { type: String, default: "", trim: true },
}, { _id: false });

const sealSchema = {
  userId: { type: String, default: "" }, name: { type: String, default: "" }, position: { type: String, default: "" },
  signedAt: { type: Date, default: null }, hash: { type: String, default: "" },
};

const whtCertificateSchema = new mongoose.Schema({
  docNumber: { type: String, index: true, default: "" },
  status: { type: String, enum: ["issued", "cancelled"], default: "issued", index: true },
  source: {
    kind: { type: String, enum: ["manual", "contractor", "external"], default: "manual" },
    expenseId: { type: String, default: "", index: true },
    expenseDocNo: { type: String, default: "" },
  },
  payer: {
    companyId: { type: mongoose.Schema.Types.ObjectId, ref: "SellerCompany", default: null, index: true },
    nameTh: { type: String, default: "" }, address: { type: String, default: "" }, taxId: { type: String, default: "" }, branch: { type: String, default: "" },
  },
  payee: {
    name: { type: String, default: "", trim: true },      // ชื่อเต็ม (คำนำหน้า + ชื่อ + นามสกุล) — ใช้บนหนังสือ
    // ใบแนบ ภ.ง.ด.3/53 และไฟล์ RD Prep แยกช่อง "คำนำหน้าชื่อ / ชื่อ / ชื่อสกุล" (14 ธ.ค. 2569) — ว่าง = แยกจาก name ให้อัตโนมัติ
    title: { type: String, default: "", trim: true },
    firstName: { type: String, default: "", trim: true },
    lastName: { type: String, default: "", trim: true },
    taxId: { type: String, default: "", trim: true },
    address: { type: String, default: "", trim: true },
    branch: { type: String, default: "", trim: true },    // สาขาที่ (นิติบุคคล — ใบแนบ ภ.ง.ด.53)
    isCompany: { type: Boolean, default: false },
  },
  pnd: { type: String, enum: PND, default: "pnd3", index: true },
  payDate: { type: Date, required: true, index: true },   // วันที่จ่าย = เดือนภาษีที่ต้องยื่น
  lines: { type: [lineSchema], default: [] },
  totals: { amount: { type: Number, default: 0 }, tax: { type: Number, default: 0 } },
  condition: { type: String, enum: CONDITIONS, default: "withhold" },
  conditionNote: { type: String, default: "" },
  note: { type: String, default: "", trim: true },
  externalNo: { type: String, default: "" },
  files: { type: [{ fileName: String, fileUrl: String, fileType: String, uploadedAt: { type: Date, default: Date.now }, by: String }], default: [] },
  signature: sealSchema,
  cancelReason: { type: String, default: "" },
  createdBy: { userId: { type: String, default: "" }, name: { type: String, default: "" } },
  log: { type: [{ _id: false, at: Date, by: String, action: String, detail: String }], default: [] },
}, { timestamps: true });

whtCertificateSchema.index({ "payer.companyId": 1, pnd: 1, payDate: 1 });

const WhtCertificate = mongoose.model("WhtCertificate", whtCertificateSchema);
WhtCertificate.PND = PND;
WhtCertificate.CONDITIONS = CONDITIONS;
module.exports = WhtCertificate;

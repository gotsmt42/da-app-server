/**
 * PurchaseVat — ทะเบียนใบกำกับภาษีซื้อ (ใช้ทำรายงานภาษีซื้อ + สรุป ภ.พ.30)
 *
 * ✅ (14 ธ.ค. 2569 ผู้ใช้: "ทำข้อ 1 2 3 เลย ให้ครบสมบูรณ์" — ข้อ 3 = รายงานภาษีซื้อ)
 *    ใบขอซื้อ/ใบเบิกเดิมไม่มีข้อมูลที่รายงานภาษีซื้อต้องใช้ (เลขผู้เสียภาษีผู้ขาย · สาขา · เลขที่/วันที่ใบกำกับ)
 *    จึงบันทึกเป็นทะเบียนแยก — กรอกเอง หรือดึงจากใบขอซื้อที่สั่งซื้อแล้ว / ใบเบิกค่าจ้างที่มี VAT (source)
 *    taxMonth = เดือนภาษีที่ใช้สิทธิ์ (ใช้ได้ภายใน 6 เดือนนับจากเดือนที่ออกใบกำกับ — ตรวจที่ route)
 *    docKind: ใบกำกับภาษี (+) · ใบลดหนี้ (−) · ใบเพิ่มหนี้ (+)
 */
const mongoose = require("../db");

const purchaseVatSchema = new mongoose.Schema({
  status: { type: String, enum: ["active", "cancelled"], default: "active", index: true },
  docKind: { type: String, enum: ["tax_invoice", "credit_note", "debit_note"], default: "tax_invoice" },
  buyer: {
    companyId: { type: mongoose.Schema.Types.ObjectId, ref: "SellerCompany", default: null, index: true },
    nameTh: { type: String, default: "" }, taxId: { type: String, default: "" }, branch: { type: String, default: "" },
  },
  supplier: {
    name: { type: String, default: "", trim: true },
    taxId: { type: String, default: "", trim: true, index: true },
    branch: { type: String, default: "", trim: true },
    address: { type: String, default: "", trim: true },
  },
  invoiceNo: { type: String, default: "", trim: true },
  invoiceDate: { type: Date, required: true },
  taxMonth: { type: String, required: true, index: true }, // "YYYY-MM"
  description: { type: String, default: "", trim: true },
  vatRate: { type: Number, default: 7 },
  beforeVat: { type: Number, default: 0 },
  vat: { type: Number, default: 0 },
  total: { type: Number, default: 0 },
  source: {
    kind: { type: String, enum: ["manual", "purchase", "contractor", "claim"], default: "manual" },
    id: { type: String, default: "", index: true },
    docNo: { type: String, default: "" },
  },
  files: { type: [{ fileName: String, fileUrl: String, fileType: String, uploadedAt: { type: Date, default: Date.now }, by: String }], default: [] },
  note: { type: String, default: "", trim: true },
  cancelReason: { type: String, default: "" },
  createdBy: { userId: { type: String, default: "" }, name: { type: String, default: "" } },
  log: { type: [{ _id: false, at: Date, by: String, action: String, detail: String }], default: [] },
}, { timestamps: true });

purchaseVatSchema.index({ "buyer.companyId": 1, taxMonth: 1 });

module.exports = mongoose.model("PurchaseVat", purchaseVatSchema);

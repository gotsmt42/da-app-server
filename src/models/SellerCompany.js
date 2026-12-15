const mongoose = require("../db");

/**
 * SellerCompany — หัวกระดาษบริษัทผู้ออกเอกสารขาย (10 ธ.ค. 2569)
 * ✅ ผู้ใช้: "ให้เลือกตั้งค่าหัวกระดาษบริษัทได้ด้วย · บางทีจะเปลี่ยนบริษัท · ให้แสดงกำกับ หรือแยกให้ชัดเจนว่าออกจากบริษัทไหน"
 *    เอกสารแต่ละใบเลือก "ออกในนาม" บริษัทไหน → หัวกระดาษ PDF / ป้ายในรายการ / เลขที่เอกสารแยกตามบริษัท
 * ⚠️ legacyNumbering = บริษัทแรก (สร้างจากข้อมูลองค์กรเดิม) ใช้ตัวนับเลขที่ชุดเดิม — เลขที่ที่ออกไปแล้วต่อเนื่องไม่สะดุด
 *    บริษัทอื่นมีตัวนับเลขที่ของตัวเอง (ใบกำกับภาษีต้องเรียงเลขแยกตามผู้ออก)
 * ⚠️ ลบ = ปิดใช้งาน (เอกสารเก่าเก็บ snapshot ไว้แล้ว ไม่กระทบ) · ปิดบริษัทหลักไม่ได้
 * ⚠️ logoUrl ว่าง + legacyNumbering = ใช้โลโก้ที่ติดมากับแอป (ไม่แตะไฟล์โลโก้เดิม)
 */
const sellerCompanySchema = new mongoose.Schema(
  {
    nameTh: { type: String, required: true, trim: true },
    nameEn: { type: String, default: "", trim: true },
    shortName: { type: String, default: "", trim: true }, // ป้ายสั้นในรายการ เช่น "DO ALL"
    address: { type: String, default: "" },
    taxId: { type: String, default: "", trim: true },
    branch: { type: String, default: "สำนักงานใหญ่", trim: true },
    phone: { type: String, default: "", trim: true },
    email: { type: String, default: "", trim: true },
    website: { type: String, default: "", trim: true },
    logoUrl: { type: String, default: "" },
    // สีประจำชนิดเอกสารของบริษัทนี้ (ชื่อสีในธีม เช่น { quotation: "navy" }) — ว่าง = สีเริ่มต้น
    docColors: { type: Map, of: String, default: {} },
    // 🎨 (11 ธ.ค. 2569 ผู้ใช้: "เพิ่มรูปแบบเอกสาร PDF มาอีก 2 รูปแบบ … แต่ละบริษัทจะให้เลือกว่าจะใช้รูปแบบไหน") รูปแบบ PDF เริ่มต้นของบริษัท
    pdfTemplate: { type: String, enum: ["classic", "modern", "formal"], default: "classic" },
    // 🧾 (14 ธ.ค. 2569 ผู้ใช้: "ทำทั้ง 3 ข้อ" — ต่อจากการตรวจ "บิลไม่มี VAT ออกใบกำกับภาษีไม่ได้")
    //    บริษัทที่ไม่ได้จดทะเบียนภาษีมูลค่าเพิ่ม เรียกเก็บ VAT / ออกใบกำกับภาษีไม่ได้ (ม.86 ประมวลรัษฎากร) — ค่าเดิม = จดแล้ว
    vatRegistered: { type: Boolean, default: true },
    isDefault: { type: Boolean, default: false, index: true },
    legacyNumbering: { type: Boolean, default: false },
    active: { type: Boolean, default: true, index: true },
    updatedBy: { userId: String, name: String },
  },
  { timestamps: true },
);

// 🐛 (15 ธ.ค. 2569) บริษัทหลักชุดเดิมมีได้ใบเดียว — กันสร้างซ้ำตอนคำขอแรกมาพร้อมกัน (ดู ensureCompanies)
sellerCompanySchema.index({ legacyNumbering: 1 }, { unique: true, partialFilterExpression: { legacyNumbering: true } });

module.exports = mongoose.model("SellerCompany", sellerCompanySchema);

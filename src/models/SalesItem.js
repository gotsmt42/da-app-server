const mongoose = require("../db");

/**
 * SalesItem — ทะเบียนสินค้า / บริการ สำหรับเอกสารขาย (10 ธ.ค. 2569)
 * ✅ ผู้ใช้: "ให้บันทึกข้อมูลสินค้า หรือบริการไว้ แล้วมากดเลือกใช้ได้ตลอด หรือกดบันทึกเพิ่มหน้านี้เลย ข้อมูลก็บันทึกไว้ตลอด"
 *    เลือกในตารางรายการแล้วเติมชื่อ/รายละเอียด/หน่วย/ราคาให้เอง · พิมพ์รายการใหม่แล้วกด "บันทึกเป็นสินค้า/บริการ" ได้จากฟอร์มเลย
 * ⚠️ คนละเรื่องกับ StockItem (ของในคลังแผนก — นับจำนวน/ยืม-คืน) ที่นี่คือ "ราคาขาย" ที่ใช้ออกเอกสาร
 * ⚠️ ลบ = ปิดใช้งาน (active false) — เอกสารเก่ายังอ้างถึงได้ และไม่ทำให้รายงานเพี้ยน
 */
const salesItemSchema = new mongoose.Schema(
  {
    kind: { type: String, enum: ["service", "product", "nonstock"], default: "service", index: true }, // product = สินค้านับสต๊อก · nonstock = สินค้าไม่นับสต๊อก
    code: { type: String, default: "", trim: true, index: true },
    name: { type: String, required: true, trim: true },
    detail: { type: String, default: "" },
    unit: { type: String, default: "" },
    price: { type: Number, default: 0 },
    category: { type: String, default: "" },
    cost: { type: Number, default: 0 },          // ต้นทุนต่อหน่วย (ภายใน — ดูกำไรขั้นต้น ไม่แสดงบนเอกสาร) · 14 ธ.ค. 2569
    note: { type: String, default: "" },         // บันทึกภายใน
    // 📦 (15 ธ.ค. 2569) สินค้านับสต๊อก ผูกกับของในคลัง (StockItem) → ออกใบกำกับภาษี/ขายเงินสด แล้วตัดยอดคลังนี้
    stockItemId: { type: String, default: "" },
    active: { type: Boolean, default: true, index: true },
    usageCount: { type: Number, default: 0 },
    lastUsedAt: { type: Date, default: null },
    createdBy: { userId: String, name: String },
  },
  { timestamps: true },
);
salesItemSchema.index({ name: 1 });

module.exports = mongoose.model("SalesItem", salesItemSchema);

const mongoose = require("../db");

/**
 * MoneyLog — ประวัติการแก้ไขรายการเงินทั้งระบบ (ERP เฟส 7 · 20 ธ.ค. 2569 ผู้ใช้: "บันทึกการแก้ไขรายการเงิน · เริ่มเลยให้สมบูรณ์")
 *
 * ทำไมแยกเป็นคอลเลกชันของตัวเอง ทั้งที่แต่ละใบมี log อยู่แล้ว:
 *   • log ในใบหายไปพร้อมใบ (ลบงาน/ลบร่าง/ลบบัญชี) และเก็บจำกัด 60 รายการ — ที่นี่อยู่ต่อ
 *   • ตอบ "เดือนนี้ใครแก้ตัวเลขเงินอะไรบ้าง" ได้จากหน้าเดียว ไม่ต้องไล่เปิดทีละใบ
 *
 * ⚠️ เพิ่มได้อย่างเดียว — ไม่มีเส้นทางแก้/ลบ (ประวัติที่แก้ได้ใช้เป็นหลักฐานไม่ได้)
 * ⚠️ บันทึกผ่าน services/moneyLog.js เท่านั้น
 */
const moneyLogSchema = new mongoose.Schema(
  {
    at: { type: Date, default: Date.now },
    kind: { type: String, required: true },     // ดู KINDS ใน services/moneyLog.js
    action: { type: String, enum: ["created", "edited", "cancelled", "deleted", "reverted"], default: "edited" },
    refId: { type: String, default: "" },
    refLabel: { type: String, default: "" },    // ข้อความอ่านออกเลย — ต้นทางถูกลบแล้วก็ยังรู้ว่าคืออะไร
    url: { type: String, default: "" },
    changes: { type: [{ _id: false, label: String, from: String, to: String }], default: [] },
    reason: { type: String, default: "" },
    by: { userId: { type: String, default: "" }, name: { type: String, default: "" } },
  },
  { versionKey: false },
);
moneyLogSchema.index({ at: -1 });
moneyLogSchema.index({ kind: 1, at: -1 });
moneyLogSchema.index({ "by.userId": 1, at: -1 });
moneyLogSchema.index({ refId: 1, at: -1 });

module.exports = mongoose.model("MoneyLog", moneyLogSchema);

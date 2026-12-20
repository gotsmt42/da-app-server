const mongoose = require("../db");

/**
 * NotifyPref — การแจ้งเตือนที่แต่ละคนตั้งเอง (ERP เฟส 6 · 21 ธ.ค. 2569)
 *   muted  หมวดที่ไม่ให้เด้ง (config/notifyRules.js CATEGORIES) — ในกระดิ่งยังเห็นครบ
 *   quiet  ช่วงเวลาห้ามรบกวน (เวลาไทย ข้ามคืนได้)
 *   line   บัญชี LINE ที่เจ้าตัวผูกเองด้วยรหัสครั้งเดียว — ไม่มีการผูกให้คนอื่น
 * ⚠️ ไม่มีเอกสาร = ค่าเริ่มต้น (รับทุกหมวด ตลอดเวลา ไม่ส่ง LINE)
 */
const notifyPrefSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true, unique: true, index: true },
    muted: { type: [String], default: [] },
    quiet: {
      on: { type: Boolean, default: false },
      from: { type: String, default: "20:00" },
      to: { type: String, default: "07:00" },
    },
    line: {
      id: { type: String, default: "", index: true },
      name: { type: String, default: "" },
      linkedAt: { type: Date, default: null },
      on: { type: Boolean, default: true },
    },
    lineCode: {
      code: { type: String, default: "", index: true },
      expiresAt: { type: Date, default: null },
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model("NotifyPref", notifyPrefSchema);

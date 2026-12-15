const mongoose = require("../db");

/**
 * LeaveSetting — โควตาวันลาของบริษัท (เอกสารเดียว) + LeaveQuota — โควตาเฉพาะคนรายปี
 *   quotas: { [type]: จำนวนวัน | -1 (ไม่จำกัด) } · ไม่ระบุ = ค่าเริ่มต้นตามกฎหมาย (utils/leaveDays.js)
 *   เฉพาะคน (เช่น อายุงานครบ 3 ปี พักร้อน 10 วัน) ตั้งรายปีที่ LeaveQuota — ไม่ระบุ = ใช้ค่าบริษัท
 */
const leaveSettingSchema = new mongoose.Schema(
  {
    key: { type: String, default: "main", unique: true },
    quotas: { type: Map, of: Number, default: {} },
    sickCertDays: { type: Number, default: 3, min: 1, max: 30 },
    updatedBy: { userId: String, name: String },
  },
  { timestamps: true },
);
leaveSettingSchema.statics.current = async function current() {
  return (await this.findOne({ key: "main" }).lean()) || { quotas: {}, sickCertDays: 3 };
};

const leaveQuotaSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true },
    year: { type: Number, required: true },
    quotas: { type: Map, of: Number, default: {} },
    note: { type: String, default: "" },
    updatedBy: { userId: String, name: String },
  },
  { timestamps: true },
);
leaveQuotaSchema.index({ userId: 1, year: 1 }, { unique: true });

const LeaveSetting = mongoose.model("LeaveSetting", leaveSettingSchema);
const LeaveQuota = mongoose.model("LeaveQuota", leaveQuotaSchema);
module.exports = { LeaveSetting, LeaveQuota };

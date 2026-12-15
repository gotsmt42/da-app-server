const mongoose = require("../db");
const { TYPE_KEYS } = require("../utils/leaveDays");

/**
 * LeaveRequest — ใบลา (เฟส 4 ระบบหลังบ้าน · 10 ธ.ค. 2569 ผู้ใช้: "ทำเฟสถัดไปได้เลยให้สมบูรณ์")
 *
 * วงจร: pending (รออนุมัติ) → approved (อนุมัติ) · pending → rejected (ไม่อนุมัติ — แก้แล้วส่งใหม่ได้) · cancelled
 *   • พนักงานยื่นของตัวเอง หรือผู้อนุมัติการลายื่นแทน (เช่น ป่วยกะทันหันโทรมาแจ้ง)
 *   • วันลานับเฉพาะวันทำงาน (utils/leaveDays.js) · snapshot ไว้ในใบ — แก้วันหยุดทีหลังใบเก่าไม่เปลี่ยน
 *   • คนแทน (substitute) = คนที่ผู้ลาฝากงาน · reassignments = งานในตารางที่ถูกเปลี่ยนให้คนแทนแล้ว (ใคร/เมื่อไร)
 * ⚠️ เหตุผลการลา/ใบรับรองแพทย์ เห็นเฉพาะเจ้าของใบ ผู้อนุมัติ และผู้ดูภาพรวมทีม — ปฏิทินแสดงแค่ชื่อ + ประเภท
 */
const STATUS = ["pending", "approved", "rejected", "cancelled"];
const person = { userId: { type: String, default: "" }, name: { type: String, default: "" } };

const leaveSchema = new mongoose.Schema(
  {
    docNo: { type: String, unique: true, sparse: true },
    status: { type: String, enum: STATUS, default: "pending", index: true },
    person: {
      userId: { type: String, required: true, index: true },
      name: { type: String, default: "" },
      fullName: { type: String, default: "" },
      position: { type: String, default: "" },
      rank: { type: String, default: "" },
      department: { type: String, default: "" },
    },
    type: { type: String, enum: TYPE_KEYS, required: true },
    startDate: { type: Date, required: true },
    endDate: { type: Date, required: true },
    part: { type: String, enum: ["full", "morning", "afternoon"], default: "full" },
    days: { type: Number, default: 0, min: 0 },
    /** วันทำงานที่ลาจริง (YYYY-MM-DD) — ใช้แสดง/ตรวจทับซ้อน */
    workDates: { type: [String], default: [] },
    year: { type: Number, index: true },
    reason: { type: String, default: "", trim: true },
    contact: { type: String, default: "", trim: true },
    handover: { type: String, default: "", trim: true },
    substitute: person,
    attachments: [{ url: String, publicId: String, name: String, type: String, uploadedAt: { type: Date, default: Date.now }, uploadedBy: String }],
    createdBy: person,
    submittedAt: { type: Date, default: Date.now },
    approvedBy: person,
    approvedAt: { type: Date, default: null },
    approveNote: { type: String, default: "" },
    rejectedBy: person,
    rejectedAt: { type: Date, default: null },
    rejectReason: { type: String, default: "" },
    cancelledBy: person,
    cancelledAt: { type: Date, default: null },
    cancelReason: { type: String, default: "" },
    /** ใบเกินโควตาที่ผู้อนุมัติยืนยันให้ผ่าน */
    overQuota: { type: Boolean, default: false },
    reassignments: [{
      _id: false,
      eventId: String, title: String, site: String, jobNo: String, date: Date,
      role: { type: String, enum: ["head", "member"], default: "head" },
      from: person, to: person, by: person, at: { type: Date, default: Date.now },
    }],
    activityLog: [{ _id: false, action: String, detail: String, userId: String, userName: String, timestamp: { type: Date, default: Date.now } }],
  },
  { timestamps: true },
);

leaveSchema.index({ status: 1, startDate: 1 });
leaveSchema.index({ "person.userId": 1, startDate: -1 });
leaveSchema.index({ startDate: 1, endDate: 1 });

const LeaveRequest = mongoose.model("LeaveRequest", leaveSchema);
LeaveRequest.STATUS = STATUS;
module.exports = LeaveRequest;

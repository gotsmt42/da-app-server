/**
 * ChatRead — อ่านห้องแชทของงานถึงเมื่อไร (28 ธ.ค. 2569)
 *   1 คน × 1 ห้อง = 1 แถว · ห้อง = งาน (jobGroupId ของงานหลายวัน หรือ _id ของงานวันเดียว)
 *   ไม่มีแถว = ยังไม่เคยเปิดห้อง → นับจาก CHAT_SINCE (services/chatRooms.js) ข้อความเก่าจึงไม่ขึ้นค้างทั้งหมด
 */
const mongoose = require("../db");

const chatReadSchema = new mongoose.Schema({
  userId: { type: String, required: true },
  room: { type: String, required: true },
  readAt: { type: Date, required: true },
  // 🔕 ปิดแจ้งเตือนห้องนี้ถึงเมื่อไร (null = เปิดอยู่) — ถูก @ ยังแจ้งเสมอ
  mutedUntil: { type: Date, default: null },
  // 📌 ปักหมุดไว้บนสุดของรายการ · ปักทั้งโครงการ = แถวที่ room เป็น "p:<ชื่อโครงการ>"
  pinnedAt: { type: Date, default: null },
}, { timestamps: true });

chatReadSchema.index({ userId: 1, room: 1 }, { unique: true });
chatReadSchema.index({ room: 1 }); // ใครอ่านห้องนี้ถึงไหนแล้ว — ถามทุกครั้งที่เปิดห้อง

module.exports = mongoose.model("ChatRead", chatReadSchema);

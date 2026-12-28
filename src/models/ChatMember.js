/**
 * ChatMember — คนที่ถูกเพิ่มเข้าห้องแชทโดยไม่มีชื่อในงาน (28 ธ.ค. 2569)
 *   ผู้ใช้: "ให้มีตัวเลือกเพิ่มเข้าแชทด้วย และเวลาเพิ่มต้องให้ผู้รับผิดชอบหรือแอดมินทำ"
 *   แยกจากทีมของงาน: อ่านและคุยในแชทได้อย่างเดียว ไม่กลายเป็นช่างของงาน ไม่เห็นงานในหน้าอื่น ไม่มีมูลค่างาน
 *   คนที่มีชื่อในงานอยู่ในห้องเองอยู่แล้ว ไม่มีแถวที่นี่
 */
const mongoose = require("../db");

const chatMemberSchema = new mongoose.Schema({
  room: { type: String, required: true }, // jobGroupId หรือ _id ของงาน ณ ตอนเพิ่ม (หาแบบครอบทั้งสองอย่าง)
  userId: { type: String, required: true },
  by: { type: String, default: "" },
  byName: { type: String, default: "" },
}, { timestamps: { createdAt: "at", updatedAt: false } });

chatMemberSchema.index({ room: 1, userId: 1 }, { unique: true });
chatMemberSchema.index({ userId: 1 });

module.exports = mongoose.model("ChatMember", chatMemberSchema);

/**
 * Comment — ความคิดเห็น / การสนทนาบนรายการต่างๆ (ERP เฟส 5 · 14 ธ.ค. 2569 ผู้ใช้: "ทำแผน erp เฟส 5 ต่อให้สมบูรณ์")
 *   ทุกเอกสารคุยกันได้ในที่เดียว: ลูกค้า · เอกสารขาย · ใบเบิก · ใบขอซื้อ · ใบลา · OT · ใบเบิกของ · 50 ทวิ · ภาษีซื้อ
 *   @ชื่อ = แจ้งเตือนคนนั้นทันที (กล่องแจ้งเตือน + push) · คนที่เคยคุยในรายการเดียวกัน/เจ้าของรายการได้แจ้งเตือนข้อความใหม่
 *
 * ⚠️ งาน (ตารางงาน) ใช้ Events.comments เดิม (คุยกับช่าง) — ไม่ย้ายข้อมูล · @ชื่อ ในงานรองรับที่ routes/calendarEvent/core.js
 * ⚠️ สิทธิ์อ่าน/เขียน = สิทธิ์ดูรายการนั้น (services/commentRefs.js) — ไม่มีสิทธิ์ดูรายการ = ไม่เห็นความคิดเห็น
 * ⚠️ ลบ = ซ่อน (deletedAt) — เก็บร่องรอยการสนทนา ข้อความถูกล้าง
 */
const mongoose = require("../db");

const REF_TYPES = ["customer", "salesDoc", "expense", "purchase", "leave", "ot", "stockRequest", "wht", "purchaseVat"];

const personSchema = { _id: false, userId: { type: String, default: "" }, name: { type: String, default: "" } };

const commentSchema = new mongoose.Schema({
  refType: { type: String, enum: REF_TYPES, required: true },
  refId: { type: String, required: true },
  refLabel: { type: String, default: "" },   // ชื่อรายการตอนคุย (ใช้ในแจ้งเตือน/ไทม์ไลน์)
  refUrl: { type: String, default: "" },     // หน้าที่เปิดรายการนี้
  body: { type: String, default: "", maxlength: 2000 },
  mentions: { type: [personSchema], default: [] },
  author: { userId: { type: String, default: "", index: true }, name: { type: String, default: "" }, position: { type: String, default: "" }, imageUrl: { type: String, default: "" } },
  editedAt: { type: Date, default: null },
  deletedAt: { type: Date, default: null },
}, { timestamps: true });

commentSchema.index({ refType: 1, refId: 1, createdAt: 1 });
commentSchema.index({ "mentions.userId": 1, createdAt: -1 });

const Comment = mongoose.model("Comment", commentSchema);
Comment.REF_TYPES = REF_TYPES;
module.exports = Comment;

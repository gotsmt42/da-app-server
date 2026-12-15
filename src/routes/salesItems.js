/**
 * salesItems — ทะเบียนสินค้า / บริการ ของเอกสารขาย (10 ธ.ค. 2569)
 *   GET    /api/sales-items?q=&kind=&all=1   รายการ (ใช้บ่อยขึ้นก่อน)
 *   POST   /api/sales-items                  เพิ่ม (จากหน้าทะเบียน หรือกดบันทึกจากตารางรายการในเอกสาร)
 *   PUT    /api/sales-items/:id              แก้ไข
 *   DELETE /api/sales-items/:id              ปิดใช้งาน (ไม่ลบจริง)
 * ⚠️ สิทธิ์ชุดเดียวกับเอกสารขาย: editFinance ทุกอย่าง · ฝ่ายขาย (createSalesPlan) ใช้/เพิ่มได้ (ทำใบเสนอราคา)
 */
const express = require("express");
const mongoose = require("../db");
const verifyToken = require("../middleware/auth");
const { can } = require("../config/roles");
const SalesItem = require("../models/SalesItem");

const router = express.Router();
const clean = (v, max = 500) => String(v ?? "").trim().slice(0, max);
const allowed = (req) => can(req.user, "editFinance") || can(req.user, "createSalesPlan");
const actorName = (u) => [u?.fname, u?.lname].filter(Boolean).join(" ") || u?.username || "";
const fieldsOf = (b) => ({
  kind: ["product", "nonstock"].includes(b.kind) ? b.kind : "service",
  code: clean(b.code, 60), name: clean(b.name, 300), detail: clean(b.detail, 2000), unit: clean(b.unit, 30),
  price: Math.max(0, Number(b.price) || 0), category: clean(b.category, 100),
  cost: Math.max(0, Number(b.cost) || 0), note: clean(b.note, 1000),
});
// 🏷️ (14 ธ.ค. 2569) ไม่กรอกรหัส = ออกรหัสให้ตามชนิด SV0001 (บริการ) · PD0001 (สินค้านับสต๊อก) · NS0001 (ไม่นับสต๊อก)
const CODE_PREFIX = { service: "SV", product: "PD", nonstock: "NS" };
async function nextItemCode(kind) {
  const DocCounter = require("../models/DocCounter");
  const prefix = CODE_PREFIX[kind] || "SV";
  for (let i = 0; i < 5; i += 1) {
    // eslint-disable-next-line no-await-in-loop -- หาเลขว่าง (กันชนรหัสที่พิมพ์เองไว้ก่อน)
    const c = await DocCounter.findOneAndUpdate({ key: `salesItem:${prefix}` }, { $inc: { seq: 1 } }, { new: true, upsert: true, setDefaultsOnInsert: true });
    const code = `${prefix}${String(c.seq).padStart(4, "0")}`;
    // eslint-disable-next-line no-await-in-loop
    if (!(await SalesItem.exists({ code }))) return code;
  }
  return "";
}

router.get("/", verifyToken, async (req, res) => {
  try {
    if (!allowed(req)) return res.status(403).json({ message: "ไม่มีสิทธิ์" });
    const filter = req.query.all ? {} : { active: true };
    if (["service", "product", "nonstock"].includes(req.query.kind)) filter.kind = req.query.kind;
    const q = clean(req.query.q, 100);
    if (q) {
      const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      filter.$or = [{ name: rx }, { code: rx }, { detail: rx }, { category: rx }];
    }
    const items = await SalesItem.find(filter).sort({ active: -1, usageCount: -1, name: 1 }).limit(Math.min(2000, Number(req.query.limit) || 1000)).lean();
    res.json({ items });
  } catch (err) {
    console.error("❌ รายการสินค้า/บริการไม่สำเร็จ:", err);
    res.status(500).json({ message: "โหลดสินค้า/บริการไม่สำเร็จ" });
  }
});

router.post("/", verifyToken, async (req, res) => {
  try {
    if (!allowed(req)) return res.status(403).json({ message: "ไม่มีสิทธิ์" });
    const f = fieldsOf(req.body || {});
    if (!f.name) return res.status(400).json({ message: "กรอกชื่อสินค้า / บริการ" });
    // ชื่อ (และรหัส) ซ้ำกับที่มีอยู่ → คืนตัวเดิม ไม่สร้างซ้ำ
    const dup = await SalesItem.findOne({ active: true, name: f.name, ...(f.code ? { code: f.code } : {}) }).lean();
    if (dup) return res.status(200).json({ item: dup, existed: true });
    if (f.code && await SalesItem.exists({ active: true, code: f.code })) return res.status(409).json({ message: `รหัส ${f.code} มีอยู่แล้ว — ใช้รหัสอื่น หรือเว้นว่างให้ระบบออกให้` });
    if (!f.code && req.body.autoCode === true) f.code = await nextItemCode(f.kind); // รหัสขึ้นในชื่อรายการบนเอกสาร — ออกให้เฉพาะเมื่อขอ
    const item = await SalesItem.create({ ...f, createdBy: { userId: String(req.userId || ""), name: actorName(req.user) } });
    res.status(201).json({ item });
  } catch (err) {
    console.error("❌ เพิ่มสินค้า/บริการไม่สำเร็จ:", err);
    res.status(500).json({ message: "บันทึกสินค้า/บริการไม่สำเร็จ" });
  }
});

router.put("/:id", verifyToken, async (req, res) => {
  try {
    if (!allowed(req)) return res.status(403).json({ message: "ไม่มีสิทธิ์" });
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: "ไม่พบรายการ" });
    const f = fieldsOf(req.body || {});
    if (!f.name) return res.status(400).json({ message: "กรอกชื่อสินค้า / บริการ" });
    if (f.code && await SalesItem.exists({ _id: { $ne: req.params.id }, active: true, code: f.code })) return res.status(409).json({ message: `รหัส ${f.code} ซ้ำกับรายการอื่น` });
    const item = await SalesItem.findByIdAndUpdate(req.params.id, { $set: { ...f, ...(req.body.active !== undefined ? { active: Boolean(req.body.active) } : {}) } }, { new: true }).lean();
    if (!item) return res.status(404).json({ message: "ไม่พบรายการ" });
    res.json({ item });
  } catch (err) {
    console.error("❌ แก้สินค้า/บริการไม่สำเร็จ:", err);
    res.status(500).json({ message: "บันทึกสินค้า/บริการไม่สำเร็จ" });
  }
});

router.delete("/:id", verifyToken, async (req, res) => {
  try {
    if (!can(req.user, "editFinance")) return res.status(403).json({ message: "ปิดใช้งานได้เฉพาะผู้ดูแลข้อมูลการเงิน" });
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: "ไม่พบรายการ" });
    await SalesItem.updateOne({ _id: req.params.id }, { $set: { active: false } });
    res.json({ ok: true });
  } catch (err) {
    console.error("❌ ปิดใช้งานสินค้า/บริการไม่สำเร็จ:", err);
    res.status(500).json({ message: "ปิดใช้งานไม่สำเร็จ" });
  }
});

module.exports = router;

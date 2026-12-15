/**
 * sellerCompanies — หัวกระดาษบริษัทผู้ออกเอกสารขาย (10 ธ.ค. 2569)
 *   GET    /api/seller-companies?all=1      รายการ (บริษัทหลักก่อน) · ครั้งแรกสร้างจากข้อมูลองค์กรเดิมให้เอง
 *   POST   /api/seller-companies            เพิ่มบริษัท
 *   PUT    /api/seller-companies/:id        แก้ไข
 *   POST   /api/seller-companies/:id/logo   อัปโหลดโลโก้ (เก็บเป็น PNG ให้ PDF ใช้ได้)
 *   POST   /api/seller-companies/:id/default ตั้งเป็นบริษัทหลัก (ค่าเริ่มต้นของเอกสารใหม่)
 *   DELETE /api/seller-companies/:id        ปิดใช้งาน (บริษัทหลักปิดไม่ได้)
 * ⚠️ ดู: ผู้ที่ทำเอกสารขายได้ (editFinance / createSalesPlan) · แก้: editFinance
 */
const express = require("express");
const multer = require("multer");
const streamifier = require("streamifier");
const mongoose = require("../db");
const verifyToken = require("../middleware/auth");
const { can } = require("../config/roles");
const { cloudinary } = require("../config/cloudinary");
const { fileFilter, limits } = require("../config/upload");
const SellerCompany = require("../models/SellerCompany");
const svc = require("../services/salesDocService");

const router = express.Router();
// ⚡ บริษัทผู้ออกถูกจำไว้ใน salesDocService — แก้/เพิ่ม/ปิดเมื่อไร ล้างที่จำไว้ทันทีหลังตอบกลับ
router.use((req, res, next) => {
  if (req.method !== "GET") res.on("finish", () => svc.invalidateCompanies());
  next();
});
const upload = multer({ storage: multer.memoryStorage(), fileFilter, limits });
const clean = (v, max = 300) => String(v ?? "").trim().slice(0, max);
const actorName = (u) => [u?.fname, u?.lname].filter(Boolean).join(" ") || u?.username || "";
const canView = (req) => can(req.user, "editFinance") || can(req.user, "createSalesPlan");
const canEdit = (req) => can(req.user, "editFinance");
const fieldsOf = (b) => ({
  nameTh: clean(b.nameTh), nameEn: clean(b.nameEn), shortName: clean(b.shortName, 30), address: clean(b.address, 600),
  taxId: clean(b.taxId, 30), branch: clean(b.branch, 100), phone: clean(b.phone, 60), email: clean(b.email, 150), website: clean(b.website, 150),
  vatRegistered: b.vatRegistered !== false, // ไม่ส่งมา = จดทะเบียน VAT (ค่าเดิม)
});
const list = (all) => SellerCompany.find(all ? {} : { active: true }).sort({ isDefault: -1, active: -1, createdAt: 1 }).lean();

router.get("/", verifyToken, async (req, res) => {
  try {
    if (!canView(req)) return res.status(403).json({ message: "ไม่มีสิทธิ์" });
    await svc.ensureCompanies();
    res.json({ items: await list(Boolean(req.query.all)) });
  } catch (err) {
    console.error("❌ รายการหัวกระดาษบริษัทไม่สำเร็จ:", err);
    res.status(500).json({ message: "โหลดหัวกระดาษบริษัทไม่สำเร็จ" });
  }
});

router.post("/", verifyToken, async (req, res) => {
  try {
    if (!canEdit(req)) return res.status(403).json({ message: "ไม่มีสิทธิ์" });
    const f = fieldsOf(req.body || {});
    if (!f.nameTh) return res.status(400).json({ message: "กรอกชื่อบริษัท (ภาษาไทย)" });
    await svc.ensureCompanies();
    const item = await SellerCompany.create({ ...f, updatedBy: { userId: String(req.userId || ""), name: actorName(req.user) } });
    res.status(201).json({ item });
  } catch (err) {
    console.error("❌ เพิ่มหัวกระดาษบริษัทไม่สำเร็จ:", err);
    res.status(500).json({ message: "บันทึกไม่สำเร็จ" });
  }
});

router.put("/:id", verifyToken, async (req, res) => {
  try {
    if (!canEdit(req)) return res.status(403).json({ message: "ไม่มีสิทธิ์" });
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: "ไม่พบบริษัท" });
    const f = fieldsOf(req.body || {});
    if (!f.nameTh) return res.status(400).json({ message: "กรอกชื่อบริษัท (ภาษาไทย)" });
    const set = { ...f, updatedBy: { userId: String(req.userId || ""), name: actorName(req.user) } };
    if (req.body.active === true) set.active = true;
    if (req.body.removeLogo) set.logoUrl = "";
    const item = await SellerCompany.findByIdAndUpdate(req.params.id, { $set: set }, { new: true }).lean();
    if (!item) return res.status(404).json({ message: "ไม่พบบริษัท" });
    res.json({ item });
  } catch (err) {
    console.error("❌ แก้หัวกระดาษบริษัทไม่สำเร็จ:", err);
    res.status(500).json({ message: "บันทึกไม่สำเร็จ" });
  }
});

router.post("/:id/logo", verifyToken, upload.single("logo"), async (req, res) => {
  try {
    if (!canEdit(req)) return res.status(403).json({ message: "ไม่มีสิทธิ์" });
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: "ไม่พบบริษัท" });
    if (!req.file || !/^image\/(png|jpeg|webp)$/.test(req.file.mimetype)) return res.status(400).json({ message: "เลือกไฟล์รูป PNG / JPG" });
    // เก็บเป็น PNG เสมอ — jsPDF ใส่ webp ไม่ได้
    const r = await new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream({ resource_type: "image", folder: "seller-logos", format: "png", public_id: `${req.params.id}_${Date.now()}` }, (e, u) => (e ? reject(e) : resolve(u)));
      streamifier.createReadStream(req.file.buffer).pipe(stream);
    });
    const item = await SellerCompany.findByIdAndUpdate(req.params.id, { $set: { logoUrl: r.secure_url } }, { new: true }).lean();
    if (!item) return res.status(404).json({ message: "ไม่พบบริษัท" });
    res.json({ item });
  } catch (err) {
    console.error("❌ อัปโหลดโลโก้ไม่สำเร็จ:", err);
    res.status(500).json({ message: "อัปโหลดโลโก้ไม่สำเร็จ" });
  }
});

router.post("/:id/default", verifyToken, async (req, res) => {
  try {
    if (!canEdit(req)) return res.status(403).json({ message: "ไม่มีสิทธิ์" });
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: "ไม่พบบริษัท" });
    const c = await SellerCompany.findById(req.params.id).lean();
    if (!c || !c.active) return res.status(404).json({ message: "ไม่พบบริษัท" });
    await SellerCompany.updateMany({ _id: { $ne: c._id } }, { $set: { isDefault: false } });
    await SellerCompany.updateOne({ _id: c._id }, { $set: { isDefault: true } });
    res.json({ items: await list(true) });
  } catch (err) {
    console.error("❌ ตั้งบริษัทหลักไม่สำเร็จ:", err);
    res.status(500).json({ message: "ตั้งบริษัทหลักไม่สำเร็จ" });
  }
});

router.delete("/:id", verifyToken, async (req, res) => {
  try {
    if (!canEdit(req)) return res.status(403).json({ message: "ไม่มีสิทธิ์" });
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: "ไม่พบบริษัท" });
    const c = await SellerCompany.findById(req.params.id).lean();
    if (!c) return res.status(404).json({ message: "ไม่พบบริษัท" });
    if (c.isDefault) return res.status(409).json({ message: "บริษัทหลักปิดใช้งานไม่ได้ — ตั้งบริษัทอื่นเป็นบริษัทหลักก่อน" });
    await SellerCompany.updateOne({ _id: c._id }, { $set: { active: false } });
    res.json({ ok: true });
  } catch (err) {
    console.error("❌ ปิดใช้งานบริษัทไม่สำเร็จ:", err);
    res.status(500).json({ message: "ปิดใช้งานไม่สำเร็จ" });
  }
});

module.exports = router;

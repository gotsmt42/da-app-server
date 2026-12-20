/**
 * /api/line — ผูกบัญชี LINE ของตัวเอง + ปลายทาง webhook ของ LINE Official Account (ERP เฟส 6)
 * ⚠️ POST /webhook เป็นเส้นสาธารณะ (LINE เป็นคนเรียก) — ต้องผ่านลายเซ็น x-line-signature เสมอ
 *    body ดิบมาจาก express.raw ที่ src/app.js (ต้องก่อน express.json ไม่งั้นตรวจลายเซ็นไม่ได้)
 */
const express = require("express");
const verifyToken = require("../middleware/auth");
const Line = require("../services/LineNotify");
const NotifyPref = require("../models/NotifyPref");

const router = express.Router();

router.post("/webhook", (req, res) => {
  if (!Line.validSignature(req.body, req.header("x-line-signature"))) return res.status(401).json({ message: "ลายเซ็นไม่ถูกต้อง" });
  let events = [];
  try { events = JSON.parse(req.body.toString("utf8")).events || []; } catch { return res.status(400).json({ message: "ข้อมูลไม่ถูกต้อง" }); }
  // ตอบ LINE ทันที แล้วค่อยทำงาน — ตอบช้า LINE จะถือว่าปลายทางล่ม
  res.json({ ok: true });
  (async () => {
    for (const ev of events) {
      // eslint-disable-next-line no-await-in-loop -- ทีละเหตุการณ์ตามลำดับที่ LINE ส่งมา
      await Line.handleEvent(ev).catch((e) => console.error("❌ LINE webhook:", e.message));
    }
  })();
  return undefined;
});

router.post("/link", verifyToken, async (req, res) => {
  try {
    if (!Line.configured()) return res.status(409).json({ message: "องค์กรยังไม่ได้เปิดช่องทาง LINE" });
    res.json(await Line.startLink(req.userId));
  } catch (err) {
    console.error("❌ ออกรหัสเชื่อม LINE ไม่สำเร็จ:", err.response?.status || err.message);
    res.status(502).json({ message: "ติดต่อ LINE ไม่ได้ ลองใหม่อีกครั้ง" });
  }
});

router.delete("/link", verifyToken, async (req, res) => {
  try {
    await Line.unlink(req.userId);
    res.json({ ok: true });
  } catch (err) {
    console.error("❌ ยกเลิกการเชื่อม LINE ไม่สำเร็จ:", err.message);
    res.status(500).json({ message: "ยกเลิกไม่สำเร็จ" });
  }
});

const lastTest = new Map();
router.post("/test", verifyToken, async (req, res) => {
  try {
    const uid = String(req.userId);
    const pref = await NotifyPref.findOne({ userId: uid }).lean();
    if (!pref?.line?.id) return res.status(409).json({ message: "ยังไม่ได้เชื่อมบัญชี LINE" });
    // ทดสอบกินโควตาจริง 1 ข้อความ — กดซ้ำได้ทุก 1 นาที
    if (Date.now() - (lastTest.get(uid) || 0) < 60000) return res.status(429).json({ message: "เพิ่งทดสอบไป รอ 1 นาทีแล้วลองใหม่" });
    const r = await Line.sendToPrefs([{ ...pref, line: { ...pref.line, on: true } }], "ทดสอบการแจ้งเตือนจากระบบ — ใช้งานได้แล้ว");
    if (!r.sent) return res.status(409).json({ message: r.skipped === "quota" ? "โควตาข้อความฟรีของเดือนนี้หมดแล้ว" : "ส่งไม่สำเร็จ — ตรวจว่าไม่ได้บล็อกบัญชี LINE ขององค์กร" });
    lastTest.set(uid, Date.now());
    res.json({ ok: true });
  } catch (err) {
    console.error("❌ ทดสอบ LINE ไม่สำเร็จ:", err.message);
    res.status(500).json({ message: "ส่งทดสอบไม่สำเร็จ" });
  }
});

module.exports = router;

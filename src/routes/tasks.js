/**
 * /api/tasks — คำสั่งของศูนย์งาน "สิ่งที่ต้องทำ" (/tasks ฝั่งแอป)
 *
 * ✅ (15 ธ.ค. 2569 ผู้ใช้: "ทำหน้านี้ให้มันทำอะไรได้มากขึ้น … ตรงรอคนอื่นให้บอกด้วยรอใคร")
 *    POST /nudge — เจ้าของใบที่ค้างอยู่ "เตือน" คนที่ทำขั้นถัดไปได้ (ส่งแจ้งเตือนถึงทุกคนที่มีสิทธิ์ขั้นนั้น)
 *    ไม่ต้องโทร/ทักแชตตาม · คนรับกดแจ้งเตือนแล้วเปิดใบนั้นได้ทันที
 * ⚠️ ส่งได้เฉพาะเจ้าของใบ (ผู้ขอ/ผู้เบิก/คนออกใบแทน) และใบต้องค้างอยู่ในขั้นที่ "รอคนอื่น" จริง
 * ⚠️ เตือนซ้ำใบเดียวกันได้ทุก 4 ชั่วโมง (กันกดรัว) — จำในหน่วยความจำ เซิร์ฟเวอร์เริ่มใหม่ = นับใหม่ (ยอมรับได้)
 */
const express = require("express");
const verifyToken = require("../middleware/auth");
const { sendPushToUsers } = require("../services/PushNotify");
const { capHolders, eligible, nameOf, WAIT_CAP } = require("../utils/waitingMine");

const router = express.Router();

const NUDGE_GAP = 4 * 60 * 60 * 1000;
const lastNudge = new Map();

const STAGE_TH = {
  expense: { pending: "รอตรวจสอบ", reviewed: "รออนุมัติ", approved: "รออนุมัติเบิกจ่าย" },
  purchase: { pending: "รอตรวจสอบ", reviewed: "รออนุมัติ", approved: "รอสั่งซื้อ", ordered: "รอรับของ", partial: "รอรับของส่วนที่เหลือ" },
  ot: { pending: "รอตรวจสอบ", reviewed: "รออนุมัติ" },
  leave: { pending: "รออนุมัติ" },
};
const KINDS = {
  expense: {
    model: () => require("../models/Expense"),
    url: (d) => `/expenses/${d._id}`,
    label: (d) => (d.kind === "advance" ? "ใบ Advance" : d.claimType === "contractor" ? "ใบเบิกค่าจ้าง" : "ใบเคลม"),
  },
  purchase: { model: () => require("../models/PurchaseRequest"), url: (d) => `/purchase/${d._id}`, label: () => "ใบขอซื้อ" },
  ot: { model: () => require("../models/OtRequest"), url: (d) => `/ot/${d._id}`, label: () => "ใบ OT" },
  leave: { model: () => require("../models/LeaveRequest"), url: (d) => `/leave/${d._id}`, label: () => "ใบลา" },
};

const isOwner = (doc, uid) => [doc.requester?.userId, doc.createdBy?.userId, doc.person?.userId].map(String).includes(uid);
const hhmm = (t) => new Date(t).toLocaleTimeString("th-TH", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Bangkok" });

router.post("/nudge", verifyToken, express.json(), async (req, res) => {
  try {
    const uid = String(req.userId || "");
    const kind = String(req.body?.kind || "");
    const id = String(req.body?.id || "");
    const K = KINDS[kind];
    if (!K || !/^[a-f\d]{24}$/i.test(id)) return res.status(400).json({ message: "ข้อมูลไม่ถูกต้อง" });

    const doc = await K.model().findById(id).lean();
    if (!doc) return res.status(404).json({ message: "ไม่พบเอกสาร" });
    if (!isOwner(doc, uid)) return res.status(403).json({ message: "เตือนได้เฉพาะใบของคุณเอง" });
    const cap = WAIT_CAP[kind][doc.status];
    if (!cap) return res.status(409).json({ message: "ใบนี้ไม่ได้รอใครดำเนินการแล้ว" });

    const key = `${kind}:${id}`;
    const last = lastNudge.get(key);
    if (last && Date.now() - last < NUDGE_GAP) {
      return res.status(429).json({ message: `เพิ่งเตือนไปแล้ว · เตือนอีกครั้งได้หลัง ${hhmm(last + NUDGE_GAP)} น.` });
    }

    const who = eligible(await capHolders(cap), { ownerId: doc.requester?.userId || uid, reviewerId: doc.status === "reviewed" ? doc.reviewedBy?.userId : "" })
      .filter((w) => w.id !== uid);
    if (!who.length) return res.status(409).json({ message: "ยังไม่มีผู้ที่ทำขั้นนี้ได้ — แจ้งผู้ดูแลระบบให้ตั้งสิทธิ์" });

    const days = Math.max(0, Math.floor((Date.now() - new Date(doc.updatedAt || doc.createdAt).getTime()) / 86_400_000));
    const stage = STAGE_TH[kind][doc.status] || "";
    const docLabel = `${K.label(doc)}${doc.docNo ? ` ${doc.docNo}` : ""}`;
    await sendPushToUsers(who.map((w) => w.id), {
      title: `⏰ ฝากติดตาม · ${docLabel}`,
      body: [
        `${nameOf(req.user)} ฝากติดตาม${doc.subject ? `: ${doc.subject}` : ""}`,
        `${stage}${days ? ` · ค้าง ${days} วัน` : ""}`,
      ].join("\n"),
      url: K.url(doc),
      tag: `${kind}-${id}`,
      renotify: true,
    });
    lastNudge.set(key, Date.now());
    if (lastNudge.size > 2000) {
      for (const [k, t] of lastNudge) if (Date.now() - t > NUDGE_GAP) lastNudge.delete(k);
    }
    res.json({ ok: true, sent: who.length, names: who.map((w) => w.name) });
  } catch (err) {
    console.error("❌ tasks nudge:", err.message);
    res.status(500).json({ message: "ส่งการเตือนไม่สำเร็จ" });
  }
});

module.exports = router;

/**
 * /api/money-log — ประวัติแก้ไขรายการเงิน (ERP เฟส 7 · 20 ธ.ค. 2569)
 *
 *   GET /   ?kind=&action=&userId=&from=YYYY-MM-DD&to=YYYY-MM-DD&q=&refId=&page=1
 *   → { items, total, page, pageSize, counts: { kind: n }, kinds: [{ key, label }], people: [{ userId, name }] }
 *
 * ⚠️ อ่านอย่างเดียวโดยตั้งใจ — ไม่มีเส้นทางแก้/ลบประวัติ (models/MoneyLog.js)
 * ⚠️ เห็นเฉพาะประเภทที่มีสิทธิ์ดูต้นทาง (visibleKinds) — ไม่มีสิทธิ์สักประเภท = 403
 */
const express = require("express");
const verifyToken = require("../middleware/auth");
const MoneyLog = require("../models/MoneyLog");
const { KINDS, visibleKinds } = require("../services/moneyLog");

const router = express.Router();
const PAGE_SIZE = 30;
const ACTIONS = ["created", "edited", "cancelled", "deleted", "reverted"];
const text = (v, max = 100) => (typeof v === "string" ? v.trim().slice(0, max) : "");

/** วันตามเวลาไทย → ช่วงเวลา UTC */
const dayStart = (v) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text(v))) return null;
  const d = new Date(`${v}T00:00:00+07:00`);
  return Number.isNaN(d.getTime()) ? null : d;
};

router.get("/", verifyToken, async (req, res) => {
  try {
    const allowed = visibleKinds(req.user);
    if (!allowed.length) return res.status(403).json({ message: "ไม่มีสิทธิ์ดูประวัติแก้ไขรายการเงิน" });

    const base = { kind: { $in: allowed } };
    const from = dayStart(req.query.from);
    const to = dayStart(req.query.to);
    if (from || to) base.at = { ...(from ? { $gte: from } : {}), ...(to ? { $lt: new Date(to.getTime() + 24 * 3600 * 1000) } : {}) };
    if (text(req.query.refId)) base.refId = text(req.query.refId);
    const people = await MoneyLog.aggregate([
      { $match: base },
      { $sort: { at: -1 } },
      { $group: { _id: "$by.userId", name: { $first: "$by.name" } } },
      { $sort: { name: 1 } },
    ]);

    if (text(req.query.userId)) base["by.userId"] = text(req.query.userId);
    if (ACTIONS.includes(req.query.action)) base.action = req.query.action;
    const q = text(req.query.q);
    if (q) {
      const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      base.$or = [{ refLabel: rx }, { "by.name": rx }, { reason: rx }, { "changes.label": rx }, { "changes.from": rx }, { "changes.to": rx }];
    }
    // จำนวนต่อประเภทคิดก่อนกรองประเภท — ป้ายตัวกรองบอกจำนวนได้ครบทุกอัน
    const grouped = await MoneyLog.aggregate([{ $match: base }, { $group: { _id: "$kind", n: { $sum: 1 } } }]);
    const counts = Object.fromEntries(grouped.map((g) => [g._id, g.n]));

    const kind = allowed.includes(req.query.kind) ? req.query.kind : "";
    const filter = kind ? { ...base, kind } : base;
    const total = kind ? counts[kind] || 0 : grouped.reduce((s, g) => s + g.n, 0);
    const page = Math.min(Math.max(1, Math.floor(Number(req.query.page)) || 1), Math.max(1, Math.ceil(total / PAGE_SIZE)));
    const items = await MoneyLog.find(filter).sort({ at: -1, _id: -1 }).skip((page - 1) * PAGE_SIZE).limit(PAGE_SIZE).lean();

    res.json({
      items, total, page, pageSize: PAGE_SIZE, counts,
      kinds: allowed.map((key) => ({ key, label: KINDS[key].label })),
      people: people.filter((p) => p._id).map((p) => ({ userId: p._id, name: p.name })),
    });
  } catch (err) {
    console.error("❌ โหลดประวัติแก้ไขรายการเงินไม่สำเร็จ:", err);
    res.status(500).json({ message: "โหลดประวัติแก้ไขรายการเงินไม่สำเร็จ" });
  }
});

module.exports = router;

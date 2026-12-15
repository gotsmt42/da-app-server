/**
 * waitingMine — ใบ "ของฉัน" ที่ส่งไปแล้ว และรอคนอื่นทำขั้นถัดไป (ตรวจสอบ / อนุมัติ / จ่ายเงิน / สั่งซื้อ ...)
 *
 * ✅ (10 ธ.ค. 2569 ผู้ใช้: "ระบบต่างๆสามารถส่งถึงกัน และติดต่องานกันได้ทุกๆฝ่าย") ใช้ทำแถว "รอใคร" ในศูนย์งาน
 *    (/tasks ฝั่งแอป) — ผู้ส่งเห็นว่าใบของตัวเองค้างอยู่ขั้นไหน และค้างมากี่วันแล้ว โดยไม่ต้องไล่เปิดทีละหน้า
 * ✅ (15 ธ.ค. 2569 ผู้ใช้: "ตรงรอคนอื่นให้บอกด้วยรอใคร") ส่ง "ชื่อคน" ที่ทำขั้นถัดไปได้จริง (who) + ใบที่ค้าง (docs)
 *    มาด้วย — ผู้ส่งรู้ว่าต้องตามใคร เปิดดูใบได้ทันที และกดเตือนได้ (routes/tasks.js)
 * ⚠️ "ของฉัน" = ผู้เบิก/ผู้ขอ หรือคนออกใบแทน — เกณฑ์เดียวกับ rejectedMine ของแต่ละ summary
 * ⚠️ since = เวลาแก้ไขล่าสุดของใบที่ค้างนานที่สุด (updatedAt เปลี่ยนทุกครั้งที่เลื่อนขั้น จึงใกล้เคียง "ถึงขั้นนี้เมื่อไร")
 */
const User = require("../models/User");
const { can, rankFilter, effectiveCapabilities, CAPABILITIES } = require("../config/roles");

/**
 * สถานะที่ใบค้าง → สิทธิ์ของคนที่ทำขั้นถัดไป (ชุดเดียวกับผู้รับแจ้งเตือนของขั้นนั้นใน route แต่ละระบบ)
 * ใช้ทั้งแถว "รอใคร" ในศูนย์งาน และปุ่ม "เตือน" (routes/tasks.js)
 */
const WAIT_CAP = {
  expense: { pending: "reviewExpense", reviewed: "approveExpense", approved: "disburseExpense" },
  purchase: { pending: "reviewExpense", reviewed: "approveExpense", approved: "viewAllExpenses", ordered: "viewAllExpenses", partial: "viewAllExpenses" },
  ot: { pending: "reviewExpense", reviewed: "approveExpense" },
  leave: { pending: "approveLeave" },
};

const DOCS_PER_ROW = 5;
const HOLDER_TTL = 60 * 1000;
const holderCache = new Map();

const nameOf = (u) => [u?.fname, u?.lname].map((x) => String(x || "").trim()).filter(Boolean).join(" ") || u?.username || "ผู้ใช้";

/**
 * ผู้มีสิทธิ์ทำขั้นนี้ (ตามตารางสิทธิ์ที่ใช้จริง) — ชุดเดียวกับผู้รับแจ้งเตือนของขั้นนั้น
 * แคช 60 วินาที (ศูนย์งานเรียกทุกครั้งที่ป้ายเมนูโหลดใหม่)
 * @returns {Promise<Array<{ id: string, name: string, user: object }>>}
 */
async function capHolders(cap) {
  const hit = holderCache.get(cap);
  if (hit && Date.now() - hit.at < HOLDER_TTL) return hit.list;
  const ranks = effectiveCapabilities()[cap] || CAPABILITIES[cap] || [];
  const users = await User.find(rankFilter(ranks)).select("_id fname lname username rank role systemRole").lean();
  const list = users.filter((u) => can(u, cap)).map((u) => ({ id: String(u._id), name: nameOf(u), user: u }));
  holderCache.set(cap, { at: Date.now(), list });
  return list;
}

/**
 * คนที่ทำขั้นถัดไปของใบนี้ได้จริง — ตัดเจ้าของใบ (ถ้าทำใบตัวเองไม่ได้) และคนตรวจสอบ (ถ้าอนุมัติต่อเองไม่ได้)
 * กฎเดียวกับ route /review /approve ของแต่ละระบบ
 * @param {Array} holders   ผลจาก capHolders
 * @param {{ ownerId?: string, reviewerId?: string }} doc
 */
const eligible = (holders, { ownerId = "", reviewerId = "" } = {}) => holders
  .filter((h) => h.id !== ownerId || can(h.user, "approveOwnExpense"))
  .filter((h) => !reviewerId || h.id !== reviewerId || can(h.user, "approveOwnReview"))
  .map(({ id, name }) => ({ id, name }));

/**
 * @param {import("mongoose").Model} Model
 * @param {string} uid
 * @param {string[]} statuses สถานะที่นับว่า "รอคนอื่น"
 * @param {object} [extraGroup] ฟิลด์เพิ่มในคีย์จัดกลุ่ม เช่น { kind: "$kind" }
 * @param {{ capOf?: (row: object) => string|null }} [opt] สิทธิ์ของขั้นถัดไป — ใส่แล้วได้ who (ชื่อคน) ทั้งแถวและรายใบ
 * @returns {Promise<Array<{status: string, count: number, since: Date, docs: object[], who?: object[]}>>}
 */
async function waitingMine(Model, uid, statuses, extraGroup = {}, { capOf } = {}) {
  if (!uid) return [];
  const rows = await Model.aggregate([
    { $match: { $or: [{ "requester.userId": uid }, { "createdBy.userId": uid }], status: { $in: statuses } } },
    { $sort: { updatedAt: 1 } },
    {
      $group: {
        _id: { status: "$status", ...extraGroup },
        count: { $sum: 1 },
        since: { $min: "$updatedAt" },
        docs: {
          $push: {
            id: "$_id", docNo: "$docNo", subject: "$subject", since: "$updatedAt",
            ownerId: "$requester.userId", reviewerId: "$reviewedBy.userId",
            type: "$type", startDate: "$startDate", endDate: "$endDate",
          },
        },
      },
    },
    { $project: { count: 1, since: 1, docs: { $slice: ["$docs", DOCS_PER_ROW] } } },
  ]);
  const out = [];
  for (const r of rows) {
    const row = { ...r._id, count: r.count, since: r.since };
    const cap = capOf ? capOf(row) : null;
    const holders = cap ? await capHolders(cap).catch(() => []) : null;
    const whoAll = new Map();
    row.docs = (r.docs || []).map((d) => {
      const doc = { id: String(d.id), docNo: d.docNo || "", subject: d.subject || "", since: d.since };
      if (d.type) Object.assign(doc, { type: d.type, startDate: d.startDate, endDate: d.endDate });
      if (holders) {
        doc.who = eligible(holders, { ownerId: d.ownerId || uid, reviewerId: row.status === "reviewed" ? d.reviewerId : "" });
        doc.who.forEach((w) => whoAll.set(w.id, w));
      }
      return doc;
    });
    if (holders) row.who = [...whoAll.values()];
    out.push(row);
  }
  return out;
}

module.exports = { waitingMine, capHolders, eligible, nameOf, WAIT_CAP };

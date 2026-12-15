/**
 * customerRegistry — ทะเบียนลูกค้า/โครงการเป็น "ชุดเดียว" ของทั้งระบบ
 *
 * ✅ (10 ธ.ค. 2569 ผู้ใช้: ERP "ครบจบที่เดียว · ทุกฝ่ายติดต่องานกันได้" — เฟส 2)
 *    งาน/ใบแจ้งงาน/ใบเบิก/ใบขอซื้อ เก็บชื่อบริษัท+โครงการเป็นตัวหนังสือ — พิมพ์ต่างกันนิดเดียวก็กลายเป็นคนละลูกค้า
 *    ไฟล์นี้คือจุดเดียวที่ตัดสินว่า "ชื่อนี้คือลูกค้ารายไหนในทะเบียน" และใช้เปลี่ยนชื่อ/รวมรายชื่อให้ตามไปทุกเอกสาร
 *
 *    resolve(company, site) — หาแถวในทะเบียน: ตรงตัว → ชื่อเดิมที่เคยรวมไว้ (aliases) → ชื่อที่เทียบแล้วเท่ากัน (ต้องไม่กำกวม)
 *    renameEverywhere(from, to, customerId) — เปลี่ยนชื่อในงาน/ใบแจ้งงาน/ใบเบิก/ใบขอซื้อ ที่ใช้ชื่อเดิม
 * ⚠️ เอกสารที่ "ออกไปแล้ว" (ใบแจ้งเข้างาน/ใบส่งมอบงาน formSnapshot) ไม่แตะ — เป็นหลักฐานตามที่ออกจริง
 */
const Customer = require("../models/Customer");
const { exactKey, normKey } = require("../utils/customerNames");

const TTL_MS = 60_000;
let cache = null; // { at, exact: Map, alias: Map, norm: Map<key, row|null> }

/** ล้างแคชหลังแก้ทะเบียน — เรียกทุกครั้งที่เพิ่ม/แก้/ลบ/รวมลูกค้า */
function invalidate() { cache = null; }

async function load() {
  if (cache && Date.now() - cache.at < TTL_MS) return cache;
  const rows = await Customer.find({}).select("cCompany cSite aliases").lean();
  const exact = new Map();
  const alias = new Map();
  const norm = new Map();
  const addNorm = (k, row) => {
    if (!k || k === "\u0001") return;
    const prev = norm.get(k);
    // ⚠️ ชื่อที่เทียบแล้วชนกันมากกว่า 1 แถว = กำกวม (ทะเบียนยังมีรายชื่อซ้ำที่ยังไม่รวม) → ไม่เดา
    if (prev === undefined) norm.set(k, row);
    else if (prev && String(prev._id) !== String(row._id)) norm.set(k, null);
  };
  rows.forEach((r) => {
    exact.set(exactKey(r.cCompany, r.cSite), r);
    addNorm(normKey(r.cCompany, r.cSite), r);
    (r.aliases || []).forEach((a) => {
      alias.set(exactKey(a.company, a.site), r);
      addNorm(normKey(a.company, a.site), r);
    });
  });
  cache = { at: Date.now(), exact, alias, norm, rows };
  return cache;
}

/**
 * หาแถวในทะเบียนของคู่ บริษัท+โครงการ
 * @returns {Promise<{ customer: object, how: "exact"|"alias"|"normalized" } | null>}
 */
async function resolve(company, site) {
  const s = String(site || "").trim();
  if (!s || s === "-") return null;
  const c = await load();
  const ek = exactKey(company, site);
  if (c.exact.has(ek)) return { customer: c.exact.get(ek), how: "exact" };
  if (c.alias.has(ek)) return { customer: c.alias.get(ek), how: "alias" };
  const hit = c.norm.get(normKey(company, site));
  return hit ? { customer: hit, how: "normalized" } : null;
}

/** ตัวกรองชื่อบริษัท — ว่าง = ไม่มีฟิลด์ / null / "" (งานเก่าบางใบไม่มี company เลย) */
const companyMatch = (field, company) => (company ? { [field]: company } : { $or: [{ [field]: "" }, { [field]: null }] });

/**
 * เปลี่ยนชื่อบริษัท+โครงการในทุกเอกสารที่ยังใช้ชื่อเดิม (และผูก customerId ให้งาน)
 * @param {{company:string, site:string}} from
 * @param {{company:string, site:string}} to
 * @param {string} [customerId]
 * @returns {Promise<{events:number, dispatch:number, expenses:number, purchase:number}>}
 */
async function renameEverywhere(from, to, customerId) {
  const Events = require("../models/Events");
  const Dispatch = require("../models/Dispatch");
  const Expense = require("../models/Expense");
  const PurchaseRequest = require("../models/PurchaseRequest");
  const fc = String(from.company || "").trim();
  const fs = String(from.site || "").trim();
  const tc = String(to.company || "").trim();
  const ts = String(to.site || "").trim();
  const out = { events: 0, dispatch: 0, expenses: 0, purchase: 0 };
  if (!fs) return out;
  const same = fc === tc && fs === ts;

  const ev = await Events.updateMany(
    { site: fs, ...companyMatch("company", fc) },
    { $set: { company: tc, site: ts, ...(customerId ? { customerId } : {}) } },
    { skipCustomerResolve: true },
  );
  out.events = ev.modifiedCount || 0;
  if (same) return out;
  const [d, e1, e2, p] = await Promise.all([
    Dispatch.updateMany({ "customer.site": fs, ...companyMatch("customer.company", fc) }, { $set: { "customer.company": tc, "customer.site": ts } }),
    Expense.updateMany({ "job.site": fs, ...companyMatch("job.company", fc) }, { $set: { "job.company": tc, "job.site": ts } }),
    // ใบเบิกที่ผูกหลายงาน — แก้เฉพาะแถวงานที่ตรง (arrayFilters)
    Expense.updateMany(
      { jobs: { $elemMatch: { site: fs, ...(fc ? { company: fc } : {}) } } },
      { $set: { "jobs.$[j].company": tc, "jobs.$[j].site": ts } },
      { arrayFilters: [{ "j.site": fs, ...(fc ? { "j.company": fc } : {}) }] },
    ),
    PurchaseRequest.updateMany({ "job.site": fs, ...companyMatch("job.company", fc) }, { $set: { "job.company": tc, "job.site": ts } }),
  ]);
  out.dispatch = d.modifiedCount || 0;
  out.expenses = (e1.modifiedCount || 0) + (e2.modifiedCount || 0);
  out.purchase = p.modifiedCount || 0;
  return out;
}

/** เติมชื่อเดิมเข้า aliases ของแถว (ไม่ซ้ำ · ไม่ใส่ชื่อที่เป็นชื่อหลักอยู่แล้ว) */
function addAlias(doc, company, site) {
  const c = String(company || "").trim();
  const s = String(site || "").trim();
  if (!s) return;
  if (c === String(doc.cCompany || "").trim() && s === String(doc.cSite || "").trim()) return;
  doc.aliases = doc.aliases || [];
  if (doc.aliases.some((a) => String(a.company || "") === c && String(a.site || "") === s)) return;
  doc.aliases.push({ company: c, site: s });
}

/**
 * คู่ บริษัท+โครงการ ทั้งหมดที่ใช้อยู่ในงาน พร้อมจำนวนงาน/วันล่าสุด/customerId ที่ผูกอยู่
 * @returns {Promise<Array<{company, site, count, last, linkedIds: string[]}>>}
 */
async function eventPairs() {
  const Events = require("../models/Events");
  const rows = await Events.aggregate([
    { $match: { site: { $nin: ["", "-", null] } } },
    { $group: { _id: { company: { $ifNull: ["$company", ""] }, site: "$site" }, count: { $sum: 1 }, last: { $max: "$start" }, linkedIds: { $addToSet: "$customerId" } } },
  ]);
  return rows.map((r) => ({ company: r._id.company, site: r._id.site, count: r.count, last: r.last, linkedIds: (r.linkedIds || []).filter(Boolean).map(String) }));
}

/**
 * ซิงก์งานทั้งหมดกับทะเบียน — ปรับชื่อเป็นชื่อหลัก + ผูก customerId · ปลด id ของงานที่ไม่อยู่ในทะเบียนแล้ว
 * ✅ รันตอนบูตและทุกคืน (scheduler) + หลังรวม/เปลี่ยนชื่อในหน้าตรวจข้อมูล
 * @returns {Promise<{pairs:number, linked:number, renamed:number, unlinked:number}>}
 */
async function syncAllEvents() {
  const Events = require("../models/Events");
  invalidate();
  const pairs = await eventPairs();
  const out = { pairs: pairs.length, linked: 0, renamed: 0, unlinked: 0 };
  for (const p of pairs) {
    const hit = await resolve(p.company, p.site);
    if (hit) {
      const id = String(hit.customer._id);
      const sameName = p.company === (hit.customer.cCompany || "") && p.site === hit.customer.cSite;
      if (sameName && p.linkedIds.length === 1 && p.linkedIds[0] === id) continue; // ผูกครบแล้ว
      const r = await renameEverywhere(p, { company: hit.customer.cCompany || "", site: hit.customer.cSite }, hit.customer._id);
      if (sameName) out.linked += r.events; else out.renamed += r.events;
    } else if (p.linkedIds.length) {
      const r = await Events.updateMany({ site: p.site, ...companyMatch("company", p.company), customerId: { $ne: null } }, { $set: { customerId: null } }, { skipCustomerResolve: true });
      out.unlinked += r.modifiedCount || 0;
    }
  }
  return out;
}

const syncAllEventsSafe = () => syncAllEvents().catch((err) => { console.error("⚠️ ซิงก์ทะเบียนลูกค้าไม่สำเร็จ:", err.message); return null; });

module.exports = { resolve, renameEverywhere, addAlias, invalidate, load, eventPairs, syncAllEvents, syncAllEventsSafe, companyMatch };

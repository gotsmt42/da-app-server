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
const { JOB_KEY_FIELDS, jobKeyOf, isCountedJob, latestRow } = require("../utils/jobCount");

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

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** ชื่อตรงกันโดยไม่สนวรรคหัวท้าย — 🐛 (20 ธ.ค. 2569) เดิมเทียบตรงตัวหลังตัดวรรค งานที่เก็บชื่อมีวรรคท้ายจึงไม่ถูกเปลี่ยนตาม */
const nameIs = (v) => new RegExp(`^\\s*${escapeRe(String(v).trim())}\\s*$`);
/** ตัวกรองชื่อบริษัท — ว่าง = ไม่มีฟิลด์ / null / "" (งานเก่าบางใบไม่มี company เลย) */
const companyMatch = (field, company) => (String(company || "").trim()
  ? { [field]: nameIs(company) }
  : { $or: [{ [field]: /^\s*$/ }, { [field]: null }] });

/**
 * เปลี่ยนชื่อบริษัท+โครงการในทุกเอกสารที่ยังใช้ชื่อเดิม (และผูก customerId ให้งาน)
 * @param {{company:string, site:string}} from
 * @param {{company:string, site:string}} to
 * @param {string} [customerId]
 * @param {string} [fromId]  รวมงานที่ผูก id นี้อยู่ด้วย (แถวทะเบียนที่กำลังถูกรวม) ไม่ว่าชื่อในงานจะเป็นอะไร
 * @returns {Promise<{events:number, jobs:Array<{id:string,key:string}>, dispatch:number, expenses:number, purchase:number}>}
 *   events = จำนวนแถวที่เปลี่ยน · jobs = แถวที่นับเป็นงาน + คีย์ของงาน (หลายวัน = คีย์เดียว) — รวมยอดด้วย movedTotal
 */
async function renameEverywhere(from, to, customerId, fromId) {
  const Events = require("../models/Events");
  const Dispatch = require("../models/Dispatch");
  const Expense = require("../models/Expense");
  const PurchaseRequest = require("../models/PurchaseRequest");
  const fc = String(from.company || "").trim();
  const fs = String(from.site || "").trim();
  const tc = String(to.company || "").trim();
  const ts = String(to.site || "").trim();
  const out = { events: 0, jobs: [], dispatch: 0, expenses: 0, purchase: 0 };
  if (!fs) return out;
  const same = fc === tc && fs === ts;

  const byName = { site: nameIs(fs), ...companyMatch("company", fc) };
  const filter = fromId ? { $or: [byName, { customerId: fromId }] } : byName;
  out.jobs = (await Events.find(filter).select(JOB_KEY_FIELDS).lean()).filter(isCountedJob).map((e) => ({ id: String(e._id), key: jobKeyOf(e) }));
  const ev = await Events.updateMany(
    filter,
    { $set: { company: tc, site: ts, ...(customerId ? { customerId } : {}) } },
    { skipCustomerResolve: true },
  );
  out.events = ev.modifiedCount || 0;
  if (same) return out;
  // 🐛 (20 ธ.ค. 2569) ชื่อเดิมไม่มีบริษัท → แตะเฉพาะแถวที่ไม่มีบริษัทจริงๆ (เดิมเหมารวมทุกบริษัทที่โครงการชื่อเดียวกัน)
  const blank = { $in: [/^\s*$/, null] };
  const jobRow = (p) => ({ [`${p}site`]: nameIs(fs), [`${p}company`]: fc ? nameIs(fc) : blank });
  const [d, e1, e2, p] = await Promise.all([
    Dispatch.updateMany({ "customer.site": nameIs(fs), ...companyMatch("customer.company", fc) }, { $set: { "customer.company": tc, "customer.site": ts } }),
    Expense.updateMany({ "job.site": nameIs(fs), ...companyMatch("job.company", fc) }, { $set: { "job.company": tc, "job.site": ts } }),
    // ใบเบิกที่ผูกหลายงาน — แก้เฉพาะแถวงานที่ตรง (arrayFilters)
    Expense.updateMany(
      { jobs: { $elemMatch: jobRow("") } },
      { $set: { "jobs.$[j].company": tc, "jobs.$[j].site": ts } },
      { arrayFilters: [jobRow("j.")] },
    ),
    PurchaseRequest.updateMany({ "job.site": nameIs(fs), ...companyMatch("job.company", fc) }, { $set: { "job.company": tc, "job.site": ts } }),
  ]);
  out.dispatch = d.modifiedCount || 0;
  out.expenses = Math.max(e1.modifiedCount || 0, e2.modifiedCount || 0); // ใบเดียวกันมีทั้งสองช่อง — ไม่นับซ้ำ
  out.purchase = p.modifiedCount || 0;
  return out;
}

/** รวมผล renameEverywhere หลายรอบ — งานเดียวกันนับครั้งเดียว */
function movedTotal() {
  const t = { dispatch: 0, expenses: 0, purchase: 0 };
  const seen = new Set(); // แถวที่นับแล้ว — งานเก่าที่ไม่มีเลขที่งาน คีย์เปลี่ยนตามชื่อ จึงต้องจำรายแถว
  const keys = new Set();
  return {
    add(r) { r.jobs.forEach(({ id, key }) => { if (!seen.has(id)) { seen.add(id); keys.add(key); } }); Object.keys(t).forEach((k) => { t[k] += r[k]; }); },
    result: () => ({ events: keys.size, ...t }),
  };
}

/** ย้ายของที่ผูกด้วย id ลูกค้า (เอกสารขาย · ความคิดเห็น) ไปแถวหลัก — ชื่อบนเอกสารที่ออกแล้วไม่แตะ */
async function moveReferences(fromId, toId) {
  const SalesDoc = require("../models/SalesDoc");
  const Comment = require("../models/Comment");
  await Promise.all([
    SalesDoc.updateMany({ "customer.customerId": fromId }, { $set: { "customer.customerId": toId } }),
    Comment.updateMany({ refType: "customer", refId: String(fromId) }, { $set: { refId: String(toId), refUrl: `/customers?tab=registry&id=${toId}` } }),
  ]);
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

/** ชื่อหลักเปลี่ยนไปเป็นชื่อที่เคยเป็น "ชื่อเดิม" → เอาออกจากรายการชื่อเดิม */
function dropSelfAlias(doc) {
  const c = String(doc.cCompany || "").trim();
  const s = String(doc.cSite || "").trim();
  doc.aliases = (doc.aliases || []).filter((a) => !(String(a.company || "").trim() === c && String(a.site || "").trim() === s));
}

/**
 * คู่ บริษัท+โครงการ ทั้งหมดที่ใช้อยู่ในงาน
 *   count = จำนวน "งาน" (กติกาเดียวกับหน้าจอ ดู utils/jobCount) · sales = นัดฝ่ายขาย · unscheduled = งานที่ยังไม่ลงวัน
 *   rows = จำนวนแถว · unlinkedRows = แถวที่ยังไม่ผูก customerId
 * @returns {Promise<Array<{company, site, count, sales, unscheduled, rows, unlinkedRows, last, linkedIds: string[]}>>}
 */
async function eventPairs() {
  const Events = require("../models/Events");
  const list = await Events.find({ site: { $nin: ["", "-", null] } }).select(`${JOB_KEY_FIELDS} customerId`).lean();
  const pairs = new Map();
  const pairOf = (e) => {
    const company = e.company || "";
    const k = `${company}\u0001${e.site}`;
    if (!pairs.has(k)) pairs.set(k, { company, site: e.site, count: 0, sales: 0, unscheduled: 0, rows: 0, unlinkedRows: 0, last: null, linkedIds: new Set() });
    return pairs.get(k);
  };
  const jobs = new Map();
  list.forEach((e) => {
    const p = pairOf(e);
    p.rows += 1;
    if (e.customerId) p.linkedIds.add(String(e.customerId)); else p.unlinkedRows += 1;
    if (isCountedJob(e)) {
      const k = jobKeyOf(e);
      if (!jobs.has(k)) jobs.set(k, []);
      jobs.get(k).push(e);
      const at = e.start || e.date;
      if (!p.last || at > p.last) p.last = at;
    } else if (e.department === "sales") p.sales += 1;
    else p.unscheduled += 1;
  });
  jobs.forEach((rows) => { pairOf(latestRow(rows)).count += 1; });
  return [...pairs.values()].map((p) => ({ ...p, linkedIds: [...p.linkedIds] }));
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
      // 🐛 (20 ธ.ค. 2569) ต้องผูกครบ "ทุกแถว" — เดิมมีแถวเดียวที่ผูกแล้วก็ข้าม แถวที่เหลือของชื่อเดียวกันไม่ถูกผูกเลย
      if (sameName && !p.unlinkedRows && p.linkedIds.length === 1 && p.linkedIds[0] === id) continue;
      const r = await renameEverywhere(p, { company: hit.customer.cCompany || "", site: hit.customer.cSite }, hit.customer._id);
      if (sameName) out.linked += r.events; else out.renamed += r.events;
    } else if (p.linkedIds.length) {
      const r = await Events.updateMany({ site: nameIs(p.site), ...companyMatch("company", p.company), customerId: { $ne: null } }, { $set: { customerId: null } }, { skipCustomerResolve: true });
      out.unlinked += r.modifiedCount || 0;
    }
  }
  return out;
}

const syncAllEventsSafe = () => syncAllEvents().catch((err) => { console.error("⚠️ ซิงก์ทะเบียนลูกค้าไม่สำเร็จ:", err.message); return null; });

module.exports = { resolve, renameEverywhere, movedTotal, moveReferences, addAlias, dropSelfAlias, invalidate, load, eventPairs, syncAllEvents, syncAllEventsSafe, companyMatch };

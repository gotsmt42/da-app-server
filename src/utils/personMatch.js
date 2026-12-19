/**
 * personMatch — จุดเดียวที่ตัดสินว่า "ช่องคนในงาน" (หัวหน้าทีม · ผู้รับผิดชอบ · ลูกทีม) คือผู้ใช้คนนี้หรือไม่
 *
 * 🔁 (19 ธ.ค. 2569 ผู้ใช้: "ชื่อซ้ำแล้วระบบงง … เปลี่ยนเลยให้มันสมบูรณ์ และรองรับในอนาคต")
 *    เดิมทุกจุดเทียบ "รหัส หรือ ชื่อต้น" — พนักงาน 2 คนชื่อต้นเดียวกัน = เห็น/แก้/ได้แจ้งเตือนงานของกันและกัน
 *    กติกาใหม่ (ทุกช่องมีคู่ รหัส + ชื่อ: resPerson/team · responsiblePersonId/responsiblePerson · teamMembers[].userId/name):
 *      1. ช่องมีรหัส = รหัสตัดสิน
 *      2. ช่องไม่มีรหัส (งานเก่า) = เทียบชื่อ (ชื่อต้น หรือ ชื่อเต็ม)
 *      3. ช่องมีรหัสของคนอื่น แต่ชื่อตรงกับฉัน = นับเป็นฉันเฉพาะเมื่อชื่อนั้น "ไม่ซ้ำกับใคร"
 *         (คงพฤติกรรมเดิมของคนชื่อไม่ซ้ำ 100% — กันรหัสเก่าที่ค้างผิดทำให้ช่างมองไม่เห็นงานตัวเอง)
 *    ชื่อที่เขียนลงงาน: displayNameOf() = ชื่อต้น (ชื่อไม่ซ้ำ — เหมือนเดิม) · ชื่อต้น + นามสกุล (เฉพาะคนที่ชื่อต้นซ้ำ)
 *
 * ⚠️ รายชื่อผู้ใช้จำไว้ในหน่วยความจำ (รีเฟรชทุก 60 วิ + ทันทีเมื่อเพิ่ม/แก้ผู้ใช้ — refreshPeople)
 *    ก่อนโหลดเสร็จครั้งแรก = ถือว่าไม่มีชื่อซ้ำ (= พฤติกรรมเดิม)
 */
const TTL_MS = 60 * 1000;
const norm = (s) => String(s ?? "").trim().toLowerCase();
const str = (v) => (v == null ? "" : String(v));

const snap = { byId: new Map(), count: new Map(), at: 0 };
let loading = null;

async function refreshPeople() {
  const User = require("../models/User");
  const users = await User.find({}).select("_id fname lname username").lean();
  const byId = new Map();
  const count = new Map();
  users.forEach((u) => {
    byId.set(String(u._id), { fname: str(u.fname).trim(), lname: str(u.lname).trim(), username: str(u.username) });
    const k = norm(u.fname);
    if (k) count.set(k, (count.get(k) || 0) + 1);
  });
  snap.byId = byId;
  snap.count = count;
  snap.at = Date.now();
}

function ensureFresh() {
  if (Date.now() - snap.at < TTL_MS || loading) return;
  loading = refreshPeople().catch(() => {}).finally(() => { loading = null; });
}

/** ชื่อต้นนี้มีพนักงานใช้มากกว่า 1 คน */
function isSharedName(fname) {
  ensureFresh();
  return (snap.count.get(norm(fname)) || 0) > 1;
}

/** ชื่อที่ใช้อ้างถึงคนในงาน — ชื่อต้น (ไม่ซ้ำ) · ชื่อต้น + นามสกุล (ชื่อต้นซ้ำ) */
function displayNameOf(u) {
  const f = str(u?.fname).trim();
  if (!f) return str(u?.username) || "";
  if (!isSharedName(f)) return f;
  const l = str(u?.lname).trim();
  return l ? `${f} ${l}` : `${f} (@${str(u?.username)})`;
}

/** ชื่อทุกแบบของผู้ใช้ที่อาจถูกเขียนไว้ในงาน (ตัวพิมพ์ตามจริง) — ใช้กับ Mongo $in */
function nameValues(userId, fname) {
  const u = snap.byId.get(str(userId));
  const f = str(u?.fname || fname).trim();
  if (!f) return [];
  const l = str(u?.lname).trim();
  const out = [f];
  if (l) out.push(`${f} ${l}`);
  if (u?.username) out.push(`${f} (@${u.username})`);
  return out;
}

/** ชื่อของผู้ใช้แบบ normalize — ใช้เทียบในหน่วยความจำ */
const nameSet = (userId, fname) => new Set(nameValues(userId, fname).map(norm));

/**
 * ช่องคนหนึ่งช่อง (รหัส + ชื่อ) คือผู้ใช้นี้หรือไม่
 * @param id     รหัสในช่อง (resPerson / responsiblePersonId / teamMembers[].userId)
 * @param name   ชื่อในช่อง (team / responsiblePerson / teamMembers[].name)
 */
function slotIs(id, name, userId, fname) {
  const uid = str(userId);
  if (id && uid && str(id) === uid) return true;
  if (!name) return false;
  if (!nameSet(userId, fname).has(norm(name))) return false;
  if (!id) return true;
  // ช่องผูกรหัสคนอื่นไว้ — เชื่อชื่อเฉพาะเมื่อชื่อต้นของฉันไม่ซ้ำกับใคร
  const myFname = snap.byId.get(uid)?.fname || fname;
  return !isSharedName(myFname);
}

const isLead = (ev, userId, fname) => slotIs(ev?.resPerson, ev?.team, userId, fname);
const isResponsibleSlot = (ev, userId, fname) => slotIs(ev?.responsiblePersonId, ev?.responsiblePerson, userId, fname);
const isMember = (ev, userId, fname) => (ev?.teamMembers || []).some((m) => slotIs(m?.userId, m?.name, userId, fname));

/**
 * เงื่อนไข Mongo "ชื่อในช่องนี้คือฉัน" ให้ตรงกับ slotIs
 *   ชื่อไม่ซ้ำ → { nameField: { $in: ชื่อทุกแบบ } }  (เหมือนเดิม + ชื่อเต็ม)
 *   ชื่อซ้ำ   → ชื่อตรง และช่องรหัสว่าง (ช่องที่มีรหัส ใช้เงื่อนไขรหัสแยกต่างหาก)
 */
function nameClause(nameField, idField, userId, fname) {
  const names = nameValues(userId, fname);
  if (!names.length) return { _id: null }; // ไม่มีชื่อ = ไม่มีงานไหนตรง
  const base = { [nameField]: { $in: names } };
  const myFname = snap.byId.get(str(userId))?.fname || fname;
  if (!isSharedName(myFname)) return base;
  return { $and: [base, { $or: [{ [idField]: { $exists: false } }, { [idField]: "" }, { [idField]: null }] }] };
}

/** เงื่อนไข Mongo ลูกทีมคือฉันด้วยชื่อ (คู่กับ { "teamMembers.userId": uid }) */
function memberNameClause(userId, fname) {
  const names = nameValues(userId, fname);
  if (!names.length) return { _id: null };
  const myFname = snap.byId.get(str(userId))?.fname || fname;
  if (!isSharedName(myFname)) return { "teamMembers.name": { $in: names } };
  return { teamMembers: { $elemMatch: { name: { $in: names }, $or: [{ userId: { $exists: false } }, { userId: "" }, { userId: null }] } } };
}

/**
 * หาผู้ใช้จากช่องคน (รหัสก่อน · ชื่อเฉพาะเมื่อไม่กำกวม) — ใช้ส่งแจ้งเตือน
 * @param users  รายชื่อผู้ใช้ (ต้องมี _id fname lname)
 */
function makeUserResolver(users) {
  const byId = new Map(users.map((u) => [String(u._id), u]));
  const byName = new Map();
  users.forEach((u) => {
    const f = norm(u.fname);
    if (!f) return;
    [f, norm(`${u.fname} ${u.lname || ""}`), norm(`${u.fname} (@${u.username || ""})`)].forEach((k) => {
      if (!byName.has(k)) byName.set(k, []);
      if (!byName.get(k).includes(u)) byName.get(k).push(u);
    });
  });
  return (id, name) => {
    if (id && byId.has(String(id))) return byId.get(String(id));
    const hits = name ? byName.get(norm(name)) || [] : [];
    return hits.length === 1 ? hits[0] : null; // ชื่อซ้ำ = ไม่เดา
  };
}

/**
 * Map ชื่อ → ผู้ใช้ เฉพาะชื่อที่ "ไม่กำกวม" (ชื่อต้นซ้ำ = ไม่มีคีย์ชื่อต้นนั้น เหลือแต่ชื่อเต็ม)
 * ใช้แทน new Map(users.map((u) => [u.fname, u])) เดิม ที่คนหลังสุดทับคนแรกเงียบๆ
 */
function uniqueNameMap(users) {
  const hits = new Map();
  const add = (k, u) => { const key = String(k || "").trim(); if (!key) return; if (!hits.has(key)) hits.set(key, new Set()); hits.get(key).add(u); };
  users.forEach((u) => {
    const f = String(u?.fname || "").trim();
    if (!f) return;
    add(f, u);
    if (u.lname) add(`${f} ${String(u.lname).trim()}`, u);
    if (u.username) add(`${f} (@${u.username})`, u);
  });
  const out = new Map();
  hits.forEach((set, k) => { if (set.size === 1) out.set(k, [...set][0]); });
  return out;
}

module.exports = {
  uniqueNameMap,
  refreshPeople, isSharedName, displayNameOf, nameValues, slotIs,
  isLead, isResponsibleSlot, isMember, nameClause, memberNameClause, makeUserResolver,
  _snap: snap,
};

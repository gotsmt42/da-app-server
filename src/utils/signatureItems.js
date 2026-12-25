/**
 * signatureItems — กติกาของ "ลายเซ็นหลายแบบต่อคน" (คำนวณล้วน ไม่แตะฐานข้อมูล · ทดสอบที่ scripts/checkSignatures.js)
 *
 * ✅ (25 ธ.ค. 2569 ผู้ใช้: "สามารถอัพลายเซ็นได้หลายลายเซ็น และให้เลือกได้ว่าจะเอาลายเซ็นไหนในเอกสาร")
 *    Signature.hash = ลายเซ็นที่ "เลือกใช้อยู่" (sealFor ผนึกอันนี้ — ทุกเอกสารเดิมทำงานเหมือนเดิมโดยไม่ต้องแก้)
 *    Signature.items = ลายเซ็นทั้งหมดของคนนั้น · แถวเก่าที่ยังไม่มี items = มีแบบเดียวคือ hash
 */
const MAX_SIGNATURES = 6;
const cleanName = (v) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, 40);

/** ลายเซ็นทั้งหมดของแถวนี้ (รองรับแถวเก่าก่อนมีหลายแบบ) */
const itemsOf = (sig) => {
  if (!sig?.hash && !sig?.items?.length) return [];
  const list = (sig.items || []).map((i) => ({ hash: i.hash, name: i.name || "", method: i.method || "draw", consentAt: i.consentAt || null, addedAt: i.addedAt || null }));
  return list.some((i) => i.hash === sig.hash) || !sig.hash ? list : [{ hash: sig.hash, name: "", method: sig.method || "draw", consentAt: sig.consentAt || null, addedAt: sig.createdAt || null }, ...list];
};

/** เพิ่มแบบใหม่แล้วใช้แบบนั้นเลย · รูปเดิมซ้ำ = เลือกใช้อันเดิม */
const addItem = (sig, item) => {
  const items = itemsOf(sig);
  const at = items.findIndex((i) => i.hash === item.hash);
  if (at >= 0) { if (item.name) items[at].name = cleanName(item.name); return { items, hash: item.hash }; }
  if (items.length >= MAX_SIGNATURES) return { error: `เก็บลายเซ็นได้ไม่เกิน ${MAX_SIGNATURES} แบบ — ลบแบบที่ไม่ใช้ก่อน` };
  return { items: [...items, { ...item, name: cleanName(item.name) }], hash: item.hash };
};
/** หน้าจอรุ่นเก่า (PUT /me) = "เปลี่ยนลายเซ็น" → แทนที่แบบที่ใช้อยู่ แบบอื่นคงไว้ */
const replaceCurrent = (sig, item) => {
  const items = itemsOf(sig);
  const at = items.findIndex((i) => i.hash === sig?.hash);
  const next = { ...item, name: at >= 0 ? items[at].name : "" };
  const rest = items.filter((i, k) => k !== at && i.hash !== item.hash);
  return { items: [next, ...rest], hash: item.hash };
};
const patchItem = (sig, hash, { name, use } = {}) => {
  const items = itemsOf(sig);
  const it = items.find((i) => i.hash === hash);
  if (!it) return { error: "ไม่พบลายเซ็นนี้" };
  if (name !== undefined) it.name = cleanName(name);
  return { items, hash: use ? hash : sig.hash };
};
/** ลบแบบหนึ่ง — ลบแบบที่ใช้อยู่ = เลื่อนไปใช้แบบแรกที่เหลือ · ไม่เหลือเลย = hash ว่าง (ลบทั้งแถว) */
const removeItem = (sig, hash) => {
  const items = itemsOf(sig);
  if (!items.some((i) => i.hash === hash)) return { error: "ไม่พบลายเซ็นนี้" };
  const rest = items.filter((i) => i.hash !== hash);
  return { items: rest, hash: sig.hash === hash ? rest[0]?.hash || "" : sig.hash };
};

module.exports = { MAX_SIGNATURES, itemsOf, addItem, replaceCurrent, patchItem, removeItem };

/** checkSignatures.js — ลายเซ็นหลายแบบต่อคน: เพิ่ม · เลือกใช้ · ลบ · แถวเก่า · หน้าจอรุ่นเก่า (ไม่ต่อฐานข้อมูล) */
const assert = require("node:assert/strict");
const S = require("../src/utils/signatureItems");

const old = { hash: "a", method: "draw", consentAt: 1, createdAt: 2 }; // แถวก่อนมีหลายแบบ
const hashes = (r) => r.items.map((i) => i.hash);
assert.deepEqual(S.itemsOf(null), []);
assert.deepEqual(hashes({ items: S.itemsOf(old) }), ["a"]);

const two = S.addItem(old, { hash: "b", name: "  ลายเซ็น   ย่อ ", method: "upload" });
assert.deepEqual([hashes(two), two.hash, two.items[1].name], [["a", "b"], "b", "ลายเซ็น ย่อ"]);
assert.equal(S.addItem(two, { hash: "a" }).hash, "a"); // รูปซ้ำ = เลือกอันเดิม ไม่เพิ่ม
assert.equal(S.addItem(two, { hash: "a" }).items.length, 2);

const back = S.patchItem(two, "a", { use: true });
assert.equal(back.hash, "a");
assert.equal(S.patchItem(two, "a", { name: "เต็ม" }).hash, "b"); // เปลี่ยนชื่ออย่างเดียว ไม่เปลี่ยนแบบที่ใช้
assert.ok(S.patchItem(two, "zzz", { use: true }).error); // เลือกของที่ไม่ใช่ของตัวเองไม่ได้

assert.deepEqual([hashes(S.removeItem(two, "b")), S.removeItem(two, "b").hash], [["a"], "a"]); // ลบแบบที่ใช้อยู่ → เลื่อนไปแบบที่เหลือ
assert.equal(S.removeItem(two, "a").hash, "b");
assert.equal(S.removeItem(old, "a").hash, "");
assert.ok(S.removeItem(two, "zzz").error);

const rep = S.replaceCurrent(two, { hash: "c", method: "draw" }); // หน้าจอรุ่นเก่ากดเปลี่ยนลายเซ็น
assert.deepEqual([hashes(rep), rep.hash, rep.items[0].name], [["c", "a"], "c", "ลายเซ็น ย่อ"]);

let full = old;
for (let i = 1; i < S.MAX_SIGNATURES; i += 1) full = S.addItem(full, { hash: `h${i}` });
assert.equal(full.items.length, S.MAX_SIGNATURES);
assert.ok(S.addItem(full, { hash: "x" }).error);
console.log("✅ ลายเซ็นหลายแบบ: เพิ่ม · เลือก · ลบ · แถวเก่า ถูกต้อง");

/**
 * ตรวจตัวเทียบ "เดิม → ใหม่" ของประวัติแก้ไขรายการเงิน (services/moneyLog.js) — ไม่ต่อฐานข้อมูล
 * รัน: npm run check:money-log
 */
const assert = require("node:assert/strict");
const ML = require("../src/services/moneyLog");

const item = (o) => ({ description: "สาย FRC", qty: 2, unit: "ม้วน", unitPrice: 1500, amount: 3000, ...o });
const F = { name: "description", qty: "qty", unit: "unit", price: "unitPrice", amount: "amount" };

const cases = {
  "ยอดเปลี่ยน = บอกทั้งค่าเดิมและค่าใหม่": () => assert.deepEqual(
    ML.diff({ jobValue: 1000 }, { jobValue: 25000.5 }, ML.SPECS.job),
    [{ label: "มูลค่างาน", from: "1,000 บาท", to: "25,000.5 บาท" }],
  ),
  "ยังไม่ใส่ (null) กับ 0 บาท ต่างกัน": () => assert.deepEqual(
    ML.diff({ jobValue: null }, { jobValue: 0 }, ML.SPECS.job), [{ label: "มูลค่างาน", from: "(ว่าง)", to: "0 บาท" }],
  ),
  "ไม่ได้แก้อะไร = ไม่มีรายการ (รวม null/undefined/ข้อความว่าง และเลขที่มาเป็นข้อความ)": () => {
    assert.deepEqual(ML.diff({ jobValue: 500 }, { jobValue: "500", commission: null }, ML.SPECS.job), []);
    assert.deepEqual(ML.diff({ order: { poNo: "" } }, { order: {} }, ML.SPECS.purchase), []);
  },
  "วันที่เดียวกันคนละชนิด (Date / ข้อความ) = ไม่ถือว่าแก้ · แก้จริงแสดงปี พ.ศ.": () => {
    const d = new Date("2026-12-20T05:00:00Z");
    assert.deepEqual(ML.diff({ invoicedAt: d }, { invoicedAt: d.toISOString() }, ML.SPECS.billing), []);
    const [c] = ML.diff({ invoicedAt: d }, { invoicedAt: new Date("2026-12-25T05:00:00Z") }, ML.SPECS.billing);
    assert.match(c.from, /2569$/);
  },
  "snap ตัดขาดจากตัวจริง": () => {
    const doc = { items: [{ amount: 1 }] };
    const before = ML.snap(doc);
    doc.items[0].amount = 2;
    assert.equal(before.items[0].amount, 1);
  },
  "เลขบัญชีไม่ถูกเก็บเต็ม และ 4 ตัวท้ายซ้ำกันต้องยังเห็นว่าเปลี่ยน": () => {
    const [c] = ML.diff({ accountNo: "1112223333" }, { accountNo: "9998883333" }, ML.SPECS.bank);
    assert.ok(c, "ต้องมีรายการ");
    assert.ok(!JSON.stringify(c).includes("1112223333") && !JSON.stringify(c).includes("9998883333"));
  },
  "รายการ: แก้ราคา · เพิ่ม · ลบ": () => {
    const out = ML.diffItems([item({ _id: "a" }), item({ _id: "b", description: "ท่อ", unitPrice: 10, amount: 20 })],
      [item({ _id: "a", unitPrice: 2000, amount: 4000 }), item({ description: "กล่อง", unitPrice: 5, amount: 10 })], F);
    assert.equal(out.length, 2);
    assert.deepEqual(out[0], { label: 'รายการ "สาย FRC"', from: "2 ม้วน × 1,500 = 3,000 บาท", to: "2 ม้วน × 2,000 = 4,000 บาท" });
    assert.match(out[1].from, /^ท่อ/);
    assert.match(out[1].to, /^กล่อง/);
  },
  "รายการ: ฟอร์มส่งชุดใหม่ (ไม่มี _id) หรือสลับลำดับ = ไม่ถือว่าแก้": () => {
    const a = item({ _id: "1" });
    const b = item({ _id: "2", description: "ท่อ" });
    assert.deepEqual(ML.diffItems([a, b], [item({ description: "ท่อ" }), item()], F), []);
  },
  "รายการ: ลบบรรทัดเดียวจากของชื่อเดียวกัน": () => {
    const out = ML.diffItems([item({ _id: "1" }), item({ _id: "2", qty: 5, amount: 7500 })], [item({ _id: "2", qty: 5, amount: 7500 })], F);
    assert.deepEqual(out, [{ label: 'รายการ "สาย FRC"', from: "2 ม้วน × 1,500 = 3,000 บาท", to: "(ลบออก)" }]);
  },
  "ลบงานที่มียอด = เก็บยอดที่หายไป · ไม่มียอด = ว่าง": () => {
    assert.deepEqual(ML.lostValues({ jobValue: 9000, billing: { payments: [] } }), [{ label: "มูลค่างาน", from: "9,000 บาท", to: "(ลบออก)" }]);
    assert.deepEqual(ML.lostValues({ title: "PM" }), []);
  },
  "สิทธิ์: ช่างไม่เห็นประวัติเงินสักประเภท · ผู้จัดการเห็นครบ": () => {
    assert.deepEqual(ML.visibleKinds({ role: "technician" }), []);
    assert.equal(ML.visibleKinds({ role: "manager" }).length, Object.keys(ML.KINDS).length);
  },
};

let failed = 0;
for (const [name, run] of Object.entries(cases)) {
  try { run(); } catch (e) { failed += 1; console.error(`❌ ${name}\n   ${e.message}`); }
}
if (failed) process.exit(1);
console.log(`✅ ประวัติแก้ไขรายการเงิน — ผ่าน ${Object.keys(cases).length} กรณี`);
process.exit(0);

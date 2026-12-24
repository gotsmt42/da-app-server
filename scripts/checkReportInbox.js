/**
 * ตรวจตรรกะ Service Report ในหน้างานเข้า (services/reportInbox.js) — ไม่แตะฐานข้อมูล
 * รัน: npm run check:reports
 */
const assert = require("node:assert/strict");
const RI = require("../src/services/reportInbox");

const DAY = 86400000;
const now = Date.UTC(2026, 11, 24, 5); // เที่ยงวันเวลาไทย
const at = (n) => new Date(now + n * DAY);
const ev = (o) => ({ _id: "a", status: "กำลังดำเนินการ", reportFiles: [{ uploadedAt: at(-1) }], ...o });

const cases = {
  "ตรวจข้อมูลที่ส่งมา: ติดตามต้องมีเรื่อง + วันนัด · อื่นๆ ต้องมีรายละเอียด · เสร็จสิ้นไม่เก็บเรื่อง/วันนัด": () => {
    assert.ok(RI.parseReview({}).error);
    assert.deepEqual(RI.parseReview({ state: "new" }), { review: null });
    assert.ok(RI.parseReview({ state: "follow" }).error);
    assert.ok(RI.parseReview({ state: "follow", reason: "quote" }).error);
    assert.ok(RI.parseReview({ state: "follow", reason: "quote", nextAt: "2026-13-45" }).error);
    assert.ok(RI.parseReview({ state: "follow", reason: "other", nextAt: "2027-01-05" }).error);
    assert.equal(RI.parseReview({ state: "follow", reason: "parts", nextAt: "2027-01-05" }).review.nextAt.toISOString().slice(0, 10), "2027-01-05");
    assert.deepEqual(RI.parseReview({ state: "done", reason: "parts", nextAt: "2027-01-05", note: " ok " }).review, { state: "done", reason: "", note: "ok", nextAt: null });
  },
  "งานเก่าที่ปิดนานแล้วไม่ส่งไปหน้าจอ เว้นแต่ยังต้องติดตาม": () => {
    const old = { status: "ดำเนินการเสร็จสิ้น", reportFiles: [{ uploadedAt: at(-90) }] };
    assert.equal(RI.keepInInbox([ev(old)], now), false);
    assert.equal(RI.keepInInbox([ev({ ...old, reportReview: { state: "follow", at: at(-90) } })], now), true);
    assert.equal(RI.keepInInbox([ev({ ...old, reportReview: { state: "done", at: at(-3) } })], now), true);
    assert.equal(RI.keepInInbox([ev({ reportFiles: [{ uploadedAt: at(-400) }] })], now), true);
  },
  "งานหลายวันรวมเป็นงานเดียว · ใช้ผลออกงานล่าสุดของทั้งงาน": () => {
    const g = RI.groupJobs([ev({ _id: "a", jobGroupId: "g" }), ev({ _id: "b", jobGroupId: "g" }), ev({ _id: "c" })]);
    assert.deepEqual([...g.keys()], ["g", "c"]);
    const by = new Map([["a", [{ userName: "เอ", checkOut: { at: at(-2), result: "continue" } }]], ["b", [{ userName: "บี", checkOut: { at: at(-1), result: "done" } }]]]);
    assert.equal(RI.latestCheckout(g.get("g"), by).by, "บี");
    assert.equal(RI.latestCheckout(g.get("c"), by), null);
  },
  "เตือนวันนัด แล้วทุก 3 วัน (นับตามวันไทย)": () => {
    const due = (n) => RI.dueToday(at(n), now);
    assert.deepEqual([1, 0, -1, -2, -3, -6].map(due), [false, true, false, false, true, true]);
    assert.equal(RI.dueToday(null, now), false);
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(cases)) {
  try { fn(); console.log(`✅ ${name}`); } catch (e) { failed += 1; console.error(`❌ ${name}\n   ${e.message}`); }
}
process.exit(failed ? 1 : 0);

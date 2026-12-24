/** ตรวจสูตรแยกประเภท OT ตามเวลา (utils/otSplit.js) — npm run check:ot */
const assert = require("node:assert/strict");
const { splitOt } = require("../src/utils/otSplit");

const OFF = new Set(["2026-12-05", "2026-12-06", "2026-12-07", "2026-12-10", "2026-12-12", "2026-12-13"]);
const run = (date, start, end, type) => splitOt({ date, start, end, type }, (d) => OFF.has(d)).map((s) => `${s.date.slice(8)} ${s.start}-${s.end} ${s.type}`);

assert.deepEqual(run("2026-12-05", "08:30", "19:30", "holidayWork"), ["05 08:30-17:30 holidayWork", "05 17:30-19:30 holidayOT"]);
assert.deepEqual(run("2026-12-05", "08:30", "17:30", "holidayWork"), ["05 08:30-17:30 holidayWork"]);
assert.deepEqual(run("2026-12-05", "06:00", "19:30", "holidayWork"), ["05 06:00-08:30 holidayOT", "05 08:30-17:30 holidayWork", "05 17:30-19:30 holidayOT"]);
assert.deepEqual(run("2026-12-05", "17:30", "03:00", "holidayOT"), ["05 17:30-03:00 holidayOT"]);
console.log("✅ วันหยุด: 08:30–17:30 ทำงานวันหยุด · นอกช่วงนั้น OT วันหยุด");
assert.deepEqual(run("2026-12-17", "17:30", "02:00", "workdayOT"), ["17 17:30-02:00 workdayOT"]);
assert.deepEqual(run("2026-12-11", "17:30", "03:00", "workdayOT"), ["11 17:30-00:00 workdayOT", "12 00:00-03:00 holidayOT"]);
assert.deepEqual(run("2026-12-13", "20:00", "02:00", "holidayOT"), ["13 20:00-00:00 holidayOT", "14 00:00-02:00 workdayOT"]);
assert.deepEqual(run("2026-12-31", "20:00", "00:00", "workdayOT"), ["31 20:00-00:00 workdayOT"]);
console.log("✅ ข้ามเที่ยงคืน: คิดตามชนิดของวันถัดไป");

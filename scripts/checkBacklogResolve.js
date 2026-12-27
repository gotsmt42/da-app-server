/**
 * ตรวจกติกาเคลียร์งานค้างทีละหลายงาน (services/backlogResolve.js) — ไม่แตะฐานข้อมูล
 * รัน: npm run check:backlog
 */
const assert = require("node:assert/strict");
const BR = require("../src/services/backlogResolve");

const now = Date.UTC(2026, 11, 27, 5); // เที่ยงวันเวลาไทย 27 ธ.ค. 2569
const th = (s) => new Date(`${s}:00+07:00`);
const ID = "a".repeat(24);
const ev = (o) => ({ _id: "a", status: "ยืนยันแล้ว", allDay: true, date: th("2026-11-01T00:00"), start: th("2026-11-01T00:00"), end: th("2026-11-03T00:00"), ...o });
const plan = (sessions, order, extra = {}) => BR.planJob(sessions, { note: "", day: "", ...order }, { name: "แอดมิน", now, ...extra });

const cases = {
  "ตรวจคำสั่ง: ต้องมีงาน · ยกเลิกต้องมีเหตุผล · เลื่อนได้ตั้งแต่วันนี้": () => {
    const bad = (o) => assert.ok(BR.parseRequest(o, now).error, JSON.stringify(o));
    bad({}); bad({ ids: [ID] }); bad({ ids: ["x"], action: "close" }); bad({ ids: { $ne: 1 }, action: "close" });
    bad({ ids: [ID], action: "delete" }); bad({ ids: [ID], action: "cancel", note: "  " });
    bad({ ids: [ID], action: "postpone" }); bad({ ids: [ID], action: "postpone", date: "2026-02-31" }); bad({ ids: [ID], action: "postpone", date: "2026-12-26" });
    bad({ ids: Array.from({ length: 101 }, (_, i) => String(i).padStart(24, "0")), action: "close" });
    assert.equal(BR.parseRequest({ ids: [ID], action: "postpone", date: "2026-12-27" }, now).day, "2026-12-27");
    assert.deepEqual(BR.parseRequest({ ids: [ID, ID], action: "close" }, now).ids, [ID]);
  },
  "ปิดงาน: ทุกวันที่ยังไม่ปิด · ล้างคำขอปิด · ปิดไปแล้วข้าม": () => {
    const p = plan([ev({ _id: "a", status: BR.DONE }), ev({ _id: "b", closeRequested: true }), ev({ _id: "c" })], { action: "close" });
    assert.deepEqual(p.updates[0].ids, ["b", "c"]);
    assert.equal(p.updates[0].set.status, BR.DONE);
    assert.equal(p.updates[0].set.closeRequested, false);
    assert.ok(plan([ev({ status: BR.DONE })], { action: "close" }).skip);
  },
  "นัดฝ่ายขาย · งานรออนุมัติ · งานที่ยกเลิกแล้ว ไม่แตะ": () => {
    for (const action of ["close", "cancel", "postpone"]) {
      for (const o of [{ department: "sales" }, { approvalStatus: "pending" }, { approvalStatus: "rejected" }, { cancelledAt: new Date() }, { unscheduled: true }]) {
        assert.ok(plan([ev(o)], { action, note: "x", day: "2026-12-28" }).skip, `${action} ${JSON.stringify(o)}`);
      }
    }
  },
  "เลื่อน: คงจำนวนวันและเวลาเดิม · งานหลายวันเลื่อนเฉพาะช่วงล่าสุด": () => {
    const u = plan([ev({ _id: "a" }), ev({ _id: "b", allDay: false, date: th("2026-11-10T00:00"), start: th("2026-11-10T09:30"), end: th("2026-11-11T16:00"), status: "กำลังดำเนินการ" })],
      { action: "postpone", day: "2027-01-05" }).updates;
    assert.equal(u.length, 1);
    assert.deepEqual(u[0].ids, ["b"]);
    assert.equal(+u[0].set.start, +th("2027-01-05T09:30"));
    assert.equal(+u[0].set.end, +th("2027-01-06T16:00"));
    assert.equal(+u[0].set.date, +th("2027-01-05T00:00"));
    assert.equal(u[0].set.status, "ยืนยันแล้ว");
    assert.equal(plan([ev()], { action: "postpone", day: "2027-01-05" }).updates[0].set.status, undefined);
  },
  "เลื่อนไม่ได้: ช่างเข้างานแล้ว · ขอปิดงานแล้ว · วันเดิม": () => {
    const o = { action: "postpone", day: "2027-01-05" };
    assert.ok(plan([ev()], o, { visited: new Set(["a"]) }).skip);
    assert.ok(plan([ev({ closeRequested: true })], o).skip);
    assert.ok(plan([ev({ start: th("2027-01-05T08:00") })], o).skip);
  },
  "ยกเลิก: ออกจากตาราง เก็บวันเดิมในประวัติ เหลือใบเดียวให้นำกลับ": () => {
    const u = plan([ev({ _id: "b", start: th("2026-11-10T00:00"), intakeAt: new Date(1) }), ev({ _id: "a" })], { action: "cancel", note: "ลูกค้าไม่ทำแล้ว" }).updates;
    const of = (id) => u.find((x) => x.ids[0] === id);
    assert.equal(of("a").set.plannedMonth, "2026-11");
    assert.ok(of("a").set.intakeAt && of("a").set.unscheduled && of("a").set.cancelledAt);
    assert.equal(of("b").set.intakeAt, null);
    assert.ok(of("a").unset.start && !("start" in of("a").set));
    assert.match(of("a").log.detail, /1 พ\.ย\. 69/);
  },
  "ยกเลิกไม่ได้: งานตามสัญญา · เข้างานแล้ว · บางวันเสร็จแล้ว": () => {
    const o = { action: "cancel", note: "x" };
    assert.ok(plan([ev({ contractGroupId: "c" })], o).skip);
    assert.ok(plan([ev()], o, { visited: new Set(["a"]) }).skip);
    assert.ok(plan([ev(), ev({ _id: "b", status: BR.DONE })], o).skip);
  },
  "แจ้งเตือนคนละ 1 ข้อความ ไม่แจ้งคนกดเอง": () => {
    assert.deepEqual(BR.peopleOf([ev({ resPerson: "1", responsiblePersonId: "2" }), ev({ resPerson: "1", responsiblePersonId: "9" })], "9"), ["1", "2"]);
    const m = BR.pushFor("postpone", "แอดมิน", ["ก", "ข", "ค", "ง"], { day: "2027-01-05" });
    assert.match(m.title, /4 งาน/); assert.match(m.title, /5 ม\.ค\. 70/); assert.match(m.body, /อีก 1 งาน/);
  },
};

let failed = 0;
for (const [name, run] of Object.entries(cases)) {
  try { run(); console.log(`✅ ${name}`); }
  catch (err) { failed += 1; console.error(`❌ ${name}\n`, err.message); }
}
if (failed) process.exit(1);

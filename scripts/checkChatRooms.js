/**
 * ตรวจตรรกะห้องแชทของงาน (services/chatRooms.js) — ไม่แตะฐานข้อมูล
 * รัน: npm run check:chat
 */
const assert = require("node:assert/strict");
const R = require("../src/services/chatRooms");
const { makeUserResolver } = require("../src/utils/personMatch");

const now = Date.UTC(2026, 11, 29, 5); // เที่ยงวันเวลาไทย
const at = (d, h = 0) => new Date(now + d * 86400000 + h * 3600000);
const day = (d) => new Date(Date.UTC(2026, 11, 28, 17) + d * 86400000); // เที่ยงคืนไทยของวัน (0 = วันนี้)
const ev = (o) => ({ _id: "a", status: "ยืนยันแล้ว", allDay: true, start: day(0), end: day(1), ...o });
const say = (userId, d, message, x) => ({ userId, userName: userId, message, timestamp: at(d), ...x });

const cases = {
  "งานหลายวันรวมเป็นห้องเดียว เรียงตามวัน": () => {
    const g = R.groupRooms([ev({ _id: "b", jobGroupId: "g", start: day(2) }), ev({ _id: "a", jobGroupId: "g" }), ev({ _id: "c" })]);
    assert.deepEqual([...g.keys()], ["g", "c"]);
    assert.deepEqual(g.get("g").map((e) => e._id), ["a", "b"]);
  },
  "วันที่ห้องพูดถึง: วันนี้ → ผ่านมาแล้วยังไม่ปิด → วันถัดไป → วันสุดท้าย": () => {
    const past = ev({ _id: "p", start: day(-3), end: day(-2) });
    const today = ev({ _id: "t" });
    const next = ev({ _id: "n", start: day(2), end: day(3) });
    const done = (e) => ({ ...e, status: "ดำเนินการเสร็จสิ้น" });
    assert.equal(R.currentSession([past, today, next], now)._id, "t");
    assert.equal(R.currentSession([past, next], now)._id, "p");
    assert.equal(R.currentSession([done(past), next], now)._id, "n");
    assert.equal(R.currentSession([done(past), done(next)], now)._id, "n");
  },
  "ยังไม่อ่าน: ไม่นับของตัวเอง · ไม่นับก่อนเริ่มใช้แชท · อ่านแล้วหาย": () => {
    const s = [ev({ comments: [say("u2", -30, "เก่า"), say("u2", 0, "ใหม่"), say("me", 0, "ของฉัน")] })];
    assert.equal(R.unreadOf(s, "me", null), 1);
    assert.equal(R.unreadOf(s, "me", at(0)), 0);
    assert.equal(R.unreadOf(s, "me", null, at(1).getTime()), 0);
  },
  "เรื่องล่าสุด = ข้อความหรือขั้นตอนงาน · การแก้ไขเล็กน้อยไม่ขึ้น": () => {
    const log = [{ action: "check_in", userName: "สันติ", timestamp: at(0, 1) }, { action: "note_saved", timestamp: at(0, 2) }];
    assert.equal(R.lastOf([ev({ comments: [say("u2", 0, "ถึงแล้ว")], activityLog: log })]).action, "check_in");
    assert.equal(R.lastOf([ev({ comments: [say("u2", 1, "", { files: [{}, {}] })], activityLog: log })]).files, 2);
    assert.equal(R.lastOf([ev({})]), null);
  },
  "งานช่วงนี้มีห้องแม้ยังไม่มีใครพิมพ์ · งานปิดแล้ว/ไกลเกินไม่มี": () => {
    assert.equal(R.isActive([ev({})], now), true);
    assert.equal(R.isActive([ev({ status: "ดำเนินการเสร็จสิ้น" })], now), false);
    assert.equal(R.isActive([ev({ cancelledAt: at(0) })], now), false);
    assert.equal(R.isActive([ev({ start: day(30), end: day(31) })], now), false);
    assert.equal(R.rowOf("a", [ev({})], { uid: "me", now }).today, true);
    assert.equal(R.rowOf("a", [ev({ start: day(-1), end: day(0) })], { uid: "me", now }).today, false);
  },
  "แจ้งเตือน: ห้องละอัน บอกโครงการ คนพูด งานไหน และจำนวนที่ยังไม่อ่าน": () => {
    const s = [ev({ site: "Avenue", title: "PM", system: "CCTV", comments: [say("u2", 0, "หนึ่ง"), say("u3", 1, "สอง"), say("me", 2, "ของฉัน")] })];
    const n = R.noticeOf(s, "me", { readAt: null });
    assert.deepEqual([n.title, n.body], ["Avenue", "u3: สอง\nPM · CCTV · ยังไม่อ่าน 2 ข้อความ"]);
    assert.deepEqual([n.who, n.text, n.job], ["u3", "สอง", "PM · CCTV"]);
    assert.equal(R.noticeOf(s, "me", { readAt: at(1) }), null, "อ่านแล้วไม่ต้องแจ้ง");
    assert.equal(R.noticeOf(s, "me", { from: at(2) }), null, "ไม่มีข้อความใหม่ในรอบนี้");
    const pic = { fileName: "a.jpg", fileType: "image/jpeg", fileUrl: "x" };
    assert.match(R.noticeOf([ev({ comments: [say("u2", 0, "", { files: [pic, pic] })] })], "me").body, /^u2: ส่งรูป 2 รูป/);
    assert.match(R.noticeOf([ev({ comments: [say("u2", 0, "", { files: [{ fileName: "ใบงาน.pdf" }] })] })], "me").body, /ส่งไฟล์ ใบงาน.pdf/);
  },
  "ตอบกลับ · ยกเลิกข้อความ · ปักข้อความ": () => {
    const s = [ev({ comments: [say("u2", 0, "ได้ครับ", { replyTo: { id: "1", userId: "me" } }), say("u3", 1, "ยกเลิกข้อความแล้ว", { deletedAt: at(1) })] })];
    assert.match(R.noticeOf(s, "me", {}).body, /^u2 ตอบกลับคุณ: ได้ครับ/);
    assert.equal(R.unreadOf(s, "me", null), 1, "ข้อความที่ยกเลิกแล้วไม่นับ");
    assert.equal(R.quoteOf({ message: "", files: [{ fileName: "a.pdf" }] }), "a.pdf");
    // ตอบกลับรูป/ไฟล์ใบเดียว
    const f = (n, x = {}) => ({ fileId: n, fileName: `${n}.jpg`, fileUrl: `u/${n}`, fileType: "image/jpeg", ...x });
    const room = [{ comments: [{ _id: "m1", userId: "u2", userName: "กุ๊ก", message: "", files: [f("a"), f("b")] }, { _id: "m2", userId: "u2", userName: "กุ๊ก", message: "ดูรูปนี้", files: [f("c")] }],
      sitePhotoFiles: [{ _id: "p1", fileName: "p1.jpg", fileUrl: "u/p1", uploadedBy: "สันติ" }], invoiceFiles: [{ _id: "bill", fileName: "bill.pdf", fileUrl: "u/bill", uploadedBy: "บัญชี" }] }];
    const all = R.replyOf(room, { mid: "m1" });
    assert.deepEqual([all.text, all.fileId, all.fileUrl], ["รูปภาพ 2 รูป", undefined, "u/a"]);
    const one = R.replyOf(room, { mid: "m1", fileId: "b" });
    assert.deepEqual([one.id, one.text, one.fileId, one.fileUrl, one.userId], ["m1", "รูปภาพ", "b", "u/b", "u2"]);
    assert.deepEqual(R.replyOf(room, { mid: "m2" }), { id: "m2", userId: "u2", by: "กุ๊ก", text: "ดูรูปนี้" });
    assert.equal(R.replyOf(room, { fileId: "p1" }).by, "สันติ");
    const bill = R.replyOf(room, { fileId: "bill" }); // 🔒 ลิงก์บิลต้องไม่ติดไปกับข้อความ
    assert.deepEqual([bill.text, bill.fileUrl], ["bill.pdf", ""]);
    assert.equal(R.replyOf(room, { fileId: "bill", guest: true }), null);
    assert.equal(R.replyOf(room, { mid: "ไม่มี", fileId: "p1" }), null);
    assert.equal(R.replyOf(room, {}), null);
    assert.equal(R.pinOf([ev({ chatPin: { id: "1", at: at(0) } }), ev({ chatPin: { id: "2", at: at(1) } }), ev({})]).id, "2");
    assert.equal(R.pinOf([ev({})]), null);
  },
  "ไฟล์เก่าไม่มีชื่อผู้แนบ: หยิบจากประวัติงานเมื่อชื่อไฟล์และเวลาตรงกัน ไม่ตรง = ไม่เดา": () => {
    const { withUploaders } = require("../src/services/fileNames");
    const T = (m) => new Date(Date.UTC(2026, 11, 24, 2, m));
    const file = (fileName, m, o = {}) => ({ fileName, uploadedAt: T(m), ...o });
    const log = (detail, m, userName = "ภูริต", o = {}) => ({ action: "file_uploaded", detail, userName, timestamp: T(m), ...o });
    const who = (f, ...logs) => withUploaders({ completionFiles: [f], activityLog: logs }).completionFiles[0].uploadedBy;
    assert.equal(who(file("ใบส่งมอบ.webp", 0), log("ใบส่งมอบงาน: ใบส่งมอบ.jpg", 1)), "ภูริต"); // รูปถูกแปลงนามสกุลตอนอัป
    assert.equal(who(file("b (1).pdf", 0), log("ใบส่งมอบงาน: 2 ไฟล์ (a.jpg, b (1).pdf)", 3)), "ภูริต");
    assert.equal(who(file("b.pdf", 0), log("ใบส่งมอบงาน: b (1).pdf", 1)), undefined);
    assert.equal(who(file("b.pdf", 0), log("ใบส่งมอบงาน: b.pdf", 40)), undefined);
    assert.equal(who(file("b.pdf", 0), log("ใบส่งมอบงาน: b.pdf", 1, "ผู้ใช้งาน")), undefined);
    assert.equal(who(file("b.pdf", 0), log("ใบส่งมอบงาน: b.pdf", 9, "ก"), log("ใบส่งมอบงาน: b.pdf", 1, "ข")), "ข");
    assert.equal(who(file("b.pdf", 0, { uploadedBy: "ค" }), log("ใบส่งมอบงาน: b.pdf", 1)), "ค");
    const plain = { completionFiles: [file("b.pdf", 0)], activityLog: [] };
    assert.equal(withUploaders(plain), plain);
    assert.equal(withUploaders(null), null);
  },
  "ปิดแจ้งเตือนห้อง: เงียบ ยกเว้นถูก @ · เลขบนไอคอนนับเฉพาะที่ถูก @": () => {
    const s = [ev({ site: "Avenue", comments: [say("u2", 0, "@me มาหน่อย", { mentions: [{ userId: "me" }] }), say("u3", 1, "ทั่วไป")] })];
    assert.match(R.noticeOf(s, "me", { muted: true }).body, /^u2 กล่าวถึงคุณ: @me มาหน่อย/);
    assert.equal(R.noticeOf(s, "u9", { muted: true }), null);
    assert.equal(R.countOf(s, "me", { muted: true }), 1);
    assert.equal(R.countOf(s, "me", {}), 2);
    assert.equal(R.muteUntil("", now), null);
    assert.equal(R.muteUntil("hour", now).getTime(), now + 3600000);
    assert.equal(R.muteUntil("morning", now).toISOString(), "2026-12-30T01:00:00.000Z");
    assert.equal(R.muteUntil("morning", Date.UTC(2026, 11, 28, 18)).toISOString(), "2026-12-29T01:00:00.000Z");
    assert.equal(R.isMuted({ mutedUntil: R.muteUntil("always", now) }, now), true);
    assert.equal(R.isMuted({ mutedUntil: at(-1) }, now), false);
  },
  "ชื่อโครงการเทียบกันได้แม้พิมพ์ต่างกัน": () => {
    assert.equal(R.projectOf({ site: " Avenue  Residence " }), R.projectOf({ company: "avenue residence" }));
    assert.equal(R.projectOf({}), "");
  },
  "ค้นหาทุกคำต้องเจอ": () => {
    const s = [ev({ site: "Avenue Residence", title: "PM", team: "สันติ" })];
    assert.equal(R.matches(s, "avenue  pm"), true);
    assert.equal(R.matches(s, "สันติ"), true);
    assert.equal(R.matches(s, "avenue cctv"), false);
  },
  "คนในห้องไม่ซ้ำ แม้มีชื่อหลายช่อง · ชื่อที่ไม่มีบัญชียังแสดง": () => {
    const users = [{ _id: "u1", fname: "สันติ", lname: "ก" }, { _id: "u2", fname: "กุ๊ก" }];
    const m = R.membersOf([ev({ responsiblePersonId: "u1", responsiblePerson: "สันติ", team: "สันติ", teamMembers: [{ name: "กุ๊ก" }, { name: "คนนอก" }], userId: "u2" })], makeUserResolver(users));
    assert.deepEqual(m.map((x) => [x.userId, x.role]), [["u1", "ผู้รับผิดชอบ"], ["u2", "ลูกทีม"], ["", "ลูกทีม"]]);
  },
  "คนที่ถูกเพิ่มเข้าแชท: ขึ้นในรายชื่อพร้อมคนเพิ่ม · มีชื่อในงานอยู่แล้วไม่ซ้ำ · ถูกเอาออกแล้วไม่ค้างในรายชื่อ": () => {
    const users = [{ _id: "u1", fname: "สันติ" }, { _id: "u2", fname: "กุ๊ก" }, { _id: "u3", fname: "เมย์" }];
    const s = [ev({ responsiblePersonId: "u1", responsiblePerson: "สันติ", userId: "u1", comments: [say("u3", 0, "ก")] })];
    const who = (g, stays) => R.membersOf(s, makeUserResolver(users), g, stays).map((x) => [x.userId, x.role, Boolean(x.guest), x.addedBy]);
    const g = [{ userId: "u2", byName: "สันติ" }, { userId: "u1", byName: "x" }, { userId: "ลบบัญชีแล้ว" }];
    assert.deepEqual(who(g, () => false), [["u1", "ผู้รับผิดชอบ", false, undefined], ["u2", "เพิ่มเข้าแชท", true, "สันติ"]]);
    assert.deepEqual(who([]).map((x) => x[1]), ["ผู้รับผิดชอบ", "ร่วมคุย"]);
  },
  "คนที่ถูกเพิ่มเข้าแชทไม่ได้ข้อมูลเงินและเอกสารการเงิน": () => {
    const v = R.guestView({ _id: "1", site: "A", workValue: 5000, billing: { total: 9 }, internalNote: "ลับ", quotationNo: "QT1", closeRequested: true, checkedInAt: new Date(0),
      teamMembers: [{ userId: "u2", name: "กุ๊ก", value: 900 }], invoiceFiles: [{ _id: "f1", fileUrl: "https://x/bill.pdf" }], reportFiles: [{ _id: "f2", fileUrl: "https://x/sr.pdf" }],
      activityLog: [{ action: "check_in", userName: "ก", timestamp: 1, detail: "d" }, { action: "value_saved", userName: "ก", detail: "5,000 บาท" }] });
    assert.doesNotMatch(JSON.stringify(v), /5000|5,000|900|ลับ|QT1|bill\.pdf|billing/);
    assert.deepEqual([v.site, v.closeRequested, v.invoiceFiles.length, v.reportFiles[0].fileUrl, v.activityLog.length, v.teamMembers[0].name], ["A", true, 1, "https://x/sr.pdf", 1, "กุ๊ก"]);
  },
  "หน้าจอรุ่นเก่าส่งทั้งชุด: ข้อความของคนอื่นไม่หาย ไม่ซ้ำ และสวมชื่อคนอื่นไม่ได้": () => {
    const had = [{ _id: "1", ...say("u2", 0, "ก") }, { _id: "2", ...say("u3", 0, "ข") }];
    const mine = { ...say("u9", 0, "ค"), timestamp: at(0).toISOString() };
    const out = R.mergeComments(had, [had[0], mine], "me");
    assert.deepEqual(out.map((c) => [c.userId, c.message]), [["u2", "ก"], ["u3", "ข"], ["me", "ค"]]);
    assert.equal(R.mergeComments(out, [had[0], mine], "me").length, 3);
    assert.equal(R.mergeComments(had, [], "me").length, 2);
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(cases)) {
  try { fn(); console.log(`✅ ${name}`); } catch (e) { failed += 1; console.error(`❌ ${name}\n   ${e.message}`); }
}
process.exit(failed ? 1 : 0);

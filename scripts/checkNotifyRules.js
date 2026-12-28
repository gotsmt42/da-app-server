/**
 * ตรวจกฎการเตือน/ส่งต่อเรื่องค้าง · หมวดแจ้งเตือน · ช่วงห้ามรบกวน · ลายเซ็น/โควตา LINE — ไม่ต่อฐานข้อมูล ไม่ยิงออกเน็ต
 * รัน: npm run check:notify
 */
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const Module = require("node:module");

process.env.LINE_CHANNEL_ACCESS_TOKEN = "test-token";
process.env.LINE_CHANNEL_SECRET = "test-secret";
const vapid = require("web-push").generateVAPIDKeys();
Object.assign(process.env, { VAPID_PUBLIC_KEY: vapid.publicKey, VAPID_PRIVATE_KEY: vapid.privateKey, VAPID_SUBJECT: "mailto:ci@example.com" });
if (!process.env.APP_DATABASE) process.env.APP_DATABASE = "mongodb://127.0.0.1:27017/ci-placeholder";

// axios ปลอม — จำทุกคำขอ และตอบตามที่แต่ละเคสตั้งไว้
const net = { calls: [], quota: { type: "limited", value: 300 }, used: 0, fail: null };
const fakeAxios = async ({ method, url, data }) => {
  net.calls.push({ method, url, data });
  if (net.fail && url.includes(net.fail)) { const e = new Error("fail"); e.response = { status: 500 }; throw e; }
  if (url.endsWith("/consumption")) return { data: { totalUsage: net.used } };
  if (url.endsWith("/quota")) return { data: net.quota };
  return { data: {} };
};
const load = Module._load;
Module._load = function patched(name, ...rest) { return name === "axios" ? fakeAxios : load.call(this, name, ...rest); };

const R = require("../src/config/notifyRules");
const F = require("../src/services/followUp");
const Line = require("../src/services/LineNotify");
const NotifyPref = require("../src/models/NotifyPref");
const Notification = require("../src/models/Notification");
const PushSubscription = require("../src/models/PushSubscription");
const DeviceToken = require("../src/models/DeviceToken");
const { sendPushToUsers } = require("../src/services/PushNotify");
Module._load = load;

const day = (n) => new Date(Date.UTC(2026, 11, 21, 5) + n * 86400000); // เที่ยงวันเวลาไทย
const now = day(0).getTime();
const job = (o) => ({ _id: Math.random().toString(36), jobNo: "", title: "PM", site: "ไซต์", status: "ยืนยันแล้ว", start: day(-20), end: null, ...o });
const person = (id) => ({ userId: id, line: { id: `U${id}`, on: true } });
const pushes = () => net.calls.filter((c) => c.url.endsWith("/message/push")).length;

const cases = {
  "ค่าเริ่มต้นครบทุกกฎ และค่าที่เก็บไว้ผิดช่วงไม่ทำให้การเตือนพัง": () => {
    const d = R.effectiveRules();
    assert.equal(Object.keys(d).length, R.RULES.length);
    assert.deepEqual(R.effectiveRules({ overdueJobs: { remind: 2, escalate: "x" } }).overdueJobs, { on: true, remind: 7, escalate: 14 });
    const e = R.effectiveRules({ approvals: { remind: 5 } }).approvals;
    assert.ok(e.escalate > e.remind, "ส่งต่อต้องหลังเตือนเสมอ");
  },
  "ตรวจค่าที่ตั้ง: ส่งต่อต้องช้ากว่าเตือน · งานค้างต่ำสุด 7 วัน · กฎแปลกปลอมไม่รับ": () => {
    assert.match(R.validateRules({ intake: { remind: 5, escalate: 5 } }).error, /มากกว่า/);
    assert.match(R.validateRules({ overdueJobs: { remind: 3 } }).error, /7/);
    assert.ok(R.validateRules({ hack: { on: true } }).error);
    const { rules } = R.validateRules({ intake: { remind: 3, escalate: 9 }, ack: { on: false } });
    assert.deepEqual([rules.intake, rules.ack], [{ on: true, remind: 3, escalate: 9 }, { on: false }]);
  },
  "หมวดของข้อความ: @กล่าวถึงมาก่อนหมวดของลิงก์ · สรุป/ทดสอบไม่อยู่ในหมวดไหน": () => {
    const c = (url, o = {}) => R.categoryOf({ url, ...o });
    assert.equal(c("/operation/1"), "job");
    assert.equal(c("/operation/1", { kind: "mention" }), "talk");
    assert.equal(c("/chat/1", { kind: "chat" }), "talk");
    assert.equal(c("/expenses/1"), "approve");
    assert.equal(c("/ot/1"), "people");
    assert.equal(c("/billing?status=overdue"), "sales");
    assert.equal(c("/website/leads"), "website");
    assert.equal(c("/tasks"), "");
    assert.equal(c("/settings"), "");
  },
  "ห้ามรบกวนข้ามคืน 20:00–07:00 (เวลาไทย)": () => {
    const q = { on: true, from: "20:00", to: "07:00" };
    const at = (h, m = 0) => Date.UTC(2026, 11, 21, h - 7, m);
    assert.deepEqual([19, 20, 23, 31, 30].map((h) => R.inQuietHours(q, at(h))), [false, true, true, false, true]);
    assert.equal(R.inQuietHours({ ...q, on: false }, at(23)), false);
    assert.equal(R.inQuietHours({ on: true, from: "12:00", to: "13:00" }, at(12, 30)), true);
  },
  "งานค้าง: หลายวัน = งานเดียว นับจากวันสุดท้าย · ยังไม่ยืนยัน/ขอปิด/ปิดแล้วไม่นับ": () => {
    const rows = [
      job({ jobNo: "A", start: day(-30) }), job({ jobNo: "A", start: day(-10) }),
      job({ jobNo: "B", start: day(-30) }), job({ jobNo: "B", start: day(2) }),       // ยังมีวันข้างหน้า = ไม่ค้าง
      job({ jobNo: "C", status: "กำลังรอยืนยัน" }), job({ jobNo: "D", closeRequested: true }), job({ jobNo: "E", status: "ดำเนินการเสร็จสิ้น" }),
      job({ jobNo: "F", approvalStatus: "pending" }),
      job({ jobNo: "G", start: day(-8), end: day(-6), allDay: true }),                // สิ้นสุดจริง -7 = ครบพอดี ยังไม่เกิน
    ];
    assert.deepEqual(F.overdueJobsOf(rows, 7, now).map((j) => [j.sessions[0].jobNo, j.days]), [["A", 10]]);
  },
  "ผู้รับผิดชอบ: ช่างรูปแบบข้อมูลใหม่ (rank) ต้องได้รับ · ลาอยู่/ไม่ใช่ช่าง = ส่งต่อหัวหน้า": () => {
    const u = (o) => ({ _id: "1", fname: "ก", ...o });
    const people = (leave = []) => ({ byId: new Map(), byName: new Map(), onLeave: new Set(leave) });
    assert.ok(F.jobOwner([], people(), () => u({ rank: "technician", role: "member" })).user, "ช่างต้องได้รับเตือน");
    assert.ok(F.jobOwner([], people(), () => u({ rank: "techlead", role: "member" })).user);
    assert.match(F.jobOwner([], people(["1"]), () => u({ rank: "technician", role: "member" })).reason, /ลา/);
    assert.match(F.jobOwner([], people(), () => u({ rank: "manager", role: "superadmin" })).reason, /ไม่มีช่าง/);
  },
  "สรุปหัวหน้า: รวมยอดถูก · เรื่องเดียวเปิดรายการนั้นเลย": () => {
    const g = (n, o) => ({ label: "งานค้าง", unit: "งาน", url: "/operation?group=overdue", items: Array.from({ length: n }, (_, i) => ({ text: `งาน ${i}`, days: 30 - i, url: `/operation/${i}` })), ...o });
    assert.equal(F.digestOf([g(1)]).url, "/operation/0");
    assert.equal(F.digestOf([g(4)]).url, "/operation?group=overdue");
    const d = F.digestOf([g(4), g(1, { label: "ใบลารออนุมัติ", unit: "ใบ" })]);
    assert.equal(d.url, "/tasks");
    assert.match(d.title, /5 เรื่อง/);
    assert.match(d.lineText, /และอีก 1 งาน/);
  },
  "LINE: ลายเซ็นถูก = ผ่าน · แก้ข้อมูล/ไม่มีลายเซ็น = ไม่ผ่าน": () => {
    const body = Buffer.from('{"events":[]}');
    const sig = crypto.createHmac("sha256", "test-secret").update(body).digest("base64");
    assert.equal(Line.validSignature(body, sig), true);
    assert.equal(Line.validSignature(Buffer.from('{"events":[1]}'), sig), false);
    assert.equal(Line.validSignature(body, ""), false);
    assert.equal(Line.validSignature({}, sig), false);
  },
  "LINE: ส่งเฉพาะคนที่ผูกและเปิดรับ · หยุดก่อนเกินโควตาฟรี": async () => {
    net.used = 293; net.calls = [];
    await Line.quota({ fresh: true });
    const r = await Line.sendToPrefs([{ userId: "x" }, { userId: "y", line: { id: "Uy", on: false } }, person("1"), person("2"), person("3"), person("4")], "ทดสอบ");
    assert.deepEqual([r.sent, r.skipped, pushes()], [2, "quota", 2]); // 300 − กันไว้ 5 − ใช้ไป 293 = 2
  },
  "LINE: ส่งรหัสถูก = ผูกให้เจ้าของรหัส และถอนจากคนเดิม · รหัสผิดเกิน 5 ครั้งหยุดรับ": async () => {
    const db = [{ userId: "new", lineCode: { code: "ABCD2345", expiresAt: new Date(Date.now() + 60000) } }];
    const updates = [];
    NotifyPref.findOneAndUpdate = (q) => ({ lean: async () => {
      const hit = db.find((p) => p.lineCode.code === q["lineCode.code"] && p.lineCode.expiresAt > q["lineCode.expiresAt"].$gt);
      if (hit) hit.lineCode = { code: "", expiresAt: null };
      return hit || null;
    } });
    NotifyPref.updateMany = async (q, u) => { updates.push(["many", q, u]); };
    NotifyPref.updateOne = async (q, u) => { updates.push(["one", q, u]); };
    const say = (text, id = "U9") => Line.handleEvent({ type: "message", replyToken: "r", source: { type: "user", userId: id }, message: { type: "text", text } });
    assert.equal(await say("สวัสดี"), null, "ข้อความทั่วไปไม่ตอบ");
    assert.equal(await say(" abcd2345 "), "linked");
    assert.deepEqual(updates[0][1], { "line.id": "U9", userId: { $ne: "new" } });
    assert.equal(updates[1][1].userId, "new");
    assert.equal(updates[1][2].$set.line.id, "U9");
    assert.equal(await say("ABCD2345"), "bad-code", "รหัสใช้ได้ครั้งเดียว");
    for (let i = 0; i < 4; i += 1) await say("ZZZZ9999");
    assert.equal(await say("ZZZZ9999"), "blocked");
    assert.equal(await say("ZZZZ9999", "U8"), "bad-code", "คนอื่นไม่โดนบล็อกไปด้วย");
  },
  "ส่งแจ้งเตือน: ปิดหมวด/ห้ามรบกวน = เข้ากระดิ่งแต่ไม่เด้ง · LINE เฉพาะเรื่องเร่งด่วน": async () => {
    const saved = [];
    let asked = [];
    Notification.create = async (d) => { saved.push(d.userId); return { _id: d.userId }; };
    Notification.aggregate = async () => [];
    PushSubscription.find = async (q) => { asked = q.userId.$in; return []; };
    DeviceToken.find = () => ({ select: () => ({ lean: async () => [] }), lean: async () => [] });
    const prefs = [{ userId: "a", muted: ["job"] }, { userId: "b", muted: ["sales"], line: { id: "Ub", on: true } }, { userId: "c", muted: ["job"], line: { id: "Uc", on: true } }];
    NotifyPref.find = () => ({ lean: async () => prefs });
    net.used = 0; net.calls = [];
    await Line.quota({ fresh: true });
    await sendPushToUsers(["a", "b", "c", "d"], { title: "งาน", body: "x", url: "/operation/1" });
    assert.deepEqual([saved, asked, pushes()], [["a", "b", "c", "d"], ["b", "d"], 0]);
    await sendPushToUsers(["a", "b", "c", "d"], { title: "งาน", body: "x", url: "/operation/1", urgent: true });
    assert.deepEqual(net.calls.filter((c) => c.url.endsWith("/push")).map((c) => c.data.to), ["Ub"]);
  },
  "LINE: ถามโควตาไม่ได้ = ไม่ส่ง (กันเสียเงินโดยไม่รู้ตัว)": async () => {
    net.fail = "/quota"; net.calls = [];
    await assert.rejects(Line.quota({ fresh: true }));
    // ค่าที่จำไว้ยังใช้ได้ 5 นาที จึงทดสอบด้วยโมดูลใหม่ที่ยังไม่มีค่าจำ
    delete require.cache[require.resolve("../src/services/LineNotify")];
    Module._load = function patched(name, ...rest) { return name === "axios" ? fakeAxios : load.call(this, name, ...rest); };
    const Fresh = require("../src/services/LineNotify");
    Module._load = load;
    const r = await Fresh.sendToPrefs([person("1")], "ทดสอบ");
    assert.deepEqual([r.sent, r.skipped, pushes()], [0, "error", 0]);
    net.fail = null;
  },
};

(async () => {
  let bad = 0;
  for (const [name, fn] of Object.entries(cases)) {
    try { await fn(); console.log(`✅ ${name}`); } catch (err) { bad += 1; console.error(`❌ ${name}\n   ${err.message}`); }
  }
  process.exit(bad ? 1 : 0);
})();

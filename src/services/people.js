/**
 * people — รายชื่อพนักงานทั้งบริษัท (ไม่มีรหัสผ่าน) เก็บไว้ในหน่วยความจำ 1 นาที
 *   แชทใช้ทุกครั้งที่เปิดห้อง/ส่งข้อความ เพื่อรู้ว่าใครเห็นห้องนี้ เดิมถามฐานข้อมูลใหม่ทั้งชุดทุกครั้ง
 *   แก้ผู้ใช้ที่ไหนก็ตาม → models/User.js เรียก bump ทันที สิทธิ์ที่เปลี่ยนจึงมีผลเลย
 */
const TTL_MS = 60_000;
let hit = null;
let at = 0;
const bump = () => { hit = null; };
function staff() {
  if (!hit || Date.now() - at > TTL_MS) {
    at = Date.now();
    const p = require("../models/User").find({}).select("-password").lean().exec();
    hit = p;
    p.catch(() => { if (hit === p) hit = null; });
  }
  return hit;
}
module.exports = { staff, bump };

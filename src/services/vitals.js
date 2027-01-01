/**
 * vitals — สุขภาพของเซิร์ฟเวอร์ลง log ทุก 10 นาที (เฉพาะตอนมีคนใช้): การเชื่อมต่อเรียลไทม์ · หน่วยความจำ · event loop ค้าง
 *   มีแต่ตัวเลข ไม่มีชื่อคน ข้อความ หรือ token — ใช้ดูย้อนหลังว่าหน่วยความจำโตขึ้นเรื่อยๆ หรือมีช่วงที่เซิร์ฟเวอร์ค้างไหม
 */
const { monitorEventLoopDelay } = require("perf_hooks");
const { stats } = require("./realtime");

const EVERY_MS = 10 * 60_000;
const mb = (n) => Math.round(n / 1048576);

function startVitals() {
  const lag = monitorEventLoopDelay({ resolution: 20 });
  lag.enable();
  setInterval(() => {
    const { connections, users } = stats();
    const { rss, heapUsed } = process.memoryUsage();
    if (connections) console.log(`📈 ต่ออยู่ ${connections} ช่อง (${users} คน) · RAM ${mb(rss)}MB heap ${mb(heapUsed)}MB · event loop p99 ${Math.round(lag.percentile(99) / 1e6)}ms สูงสุด ${Math.round(lag.max / 1e6)}ms`);
    lag.reset();
  }, EVERY_MS).unref();
}

module.exports = { startVitals };

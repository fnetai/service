// The program the lifecycle test runs as a service. It writes what it was given, so the test
// can see that every argument and variable arrived as it was written, then lives until it is
// stopped, or ends with WORKER_EXIT after WORKER_AFTER milliseconds.
//
//   <runtime> worker.mjs [arguments...]

console.log(`worker started pid=${process.pid}`);
console.log(`argv=${JSON.stringify(process.argv.slice(2))}`);
console.log(`env=${JSON.stringify({ A: process.env.WORKER_A, B: process.env.WORKER_B, UID: process.env.UID })}`);
console.log(`cwd=${process.cwd()}`);
console.error('worker stderr line');

const after = Number(process.env.WORKER_AFTER || 0);
if (after > 0) {
  setTimeout(() => process.exit(Number(process.env.WORKER_EXIT || 0)), after);
} else {
  setInterval(() => {}, 1 << 30);
}

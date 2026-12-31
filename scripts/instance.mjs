import { fork } from "node:child_process";
import process from "node:process";
import { setTimeout, clearTimeout } from "node:timers";

// The two children share the private data group, but cannot traverse one another's secret directory.
process.umask(0o007);
const children = new Set();
let stopping = false;
let force;
const watchdog = setTimeout(() => shutdown("startup-timeout", 1), 60000);
function shutdown(reason, code) {
  if (stopping) return;
  stopping = true;
  clearTimeout(watchdog);
  process.exitCode = code;
  process.stderr.write(JSON.stringify({ event: "self_host.instance.stop", reason, code }) + "\n");
  for (const child of children) child.kill("SIGTERM");
  force = setTimeout(() => {
    for (const child of children) child.kill("SIGKILL");
  }, 24000);
  force.unref();
}
function start(role, uid, extra) {
  const child = fork("./apps/" + role + "/dist/self-host.js", [], {
    uid,
    gid: 1000,
    env: { ...process.env, ...extra },
  });
  children.add(child);
  process.stderr.write(
    JSON.stringify({ event: "self_host.instance.start", role, uid, pid: child.pid }) + "\n",
  );
  child.once("error", (error) => {
    process.stderr.write(
      JSON.stringify({
        event: "self_host.instance.error",
        role,
        type: error.name,
        code: error.code,
        message: error.message,
      }) + "\n",
    );
    shutdown(role + "-error", 1);
  });
  child.once("exit", (code, signal) => {
    children.delete(child);
    process.stderr.write(
      JSON.stringify({ event: "self_host.instance.exit", role, code, signal }) + "\n",
    );
    if (!stopping) shutdown(role + "-exit", 1);
    if (!children.size) clearTimeout(force);
  });
  return child;
}
for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => shutdown(signal, 0));
const server = start("server", 1000, { DXC_PAIRING_CODE_FILE: "/run/dxc-server/pairing" });
server.once("message", (message) => {
  if (stopping || message !== "ready") return;
  clearTimeout(watchdog);
  start("worker", 10001, {
    DXC_WECHAT_APP_SECRET_FILE: "/run/dxc-worker/secret",
    DXC_WORKER_HEALTH_FILE: "/tmp/worker-ready",
  });
});

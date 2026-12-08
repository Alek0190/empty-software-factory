/**
 * Cron Prompts scheduler. Runs inside the server process, so jobs keep firing
 * after the browser is closed. A job that comes due while the agent is busy is
 * queued behind the current task; a job never queues twice.
 */
import { agent } from "./agent.js";
import { store } from "./store.js";

const TICK_MS = 5_000;

function tick() {
  const now = Date.now();
  let dirty = false;
  for (const job of store.state.crons) {
    if (!job.enabled) continue;
    if (!job.nextRunAt) {
      job.nextRunAt = new Date(now + job.everyMinutes * 60_000).toISOString();
      dirty = true;
      continue;
    }
    if (Date.parse(job.nextRunAt) > now) continue;
    const alreadyQueued = agent.queue.some((t) => t.source === "cron" && t.cronName === job.name);
    if (!alreadyQueued) {
      agent.enqueue({ text: job.prompt, source: "cron", cronName: job.name });
      job.runCount += 1;
      job.lastRunAt = new Date(now).toISOString();
    }
    job.nextRunAt = new Date(now + job.everyMinutes * 60_000).toISOString();
    dirty = true;
  }
  if (dirty) store.changed("crons");
}

export function startCron() {
  const timer = setInterval(tick, TICK_MS);
  timer.unref();
  tick();
}

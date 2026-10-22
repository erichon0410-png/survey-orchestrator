import { writeFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';

// Each loop owns a writer. Serialize atomic replacements so readers never see
// partial JSON or an older action overwriting a newer one. Calls never await I/O.
export function createLayaStatus(port, { directory = '/tmp', now = Date.now } = {}) {
  const filename = path.join(directory, `laya_status_${port}.json`);
  const temporary = `${filename}.${process.pid}.tmp`;
  let pending = Promise.resolve();
  let status = {
    port, timestamp: '', state: 'idle', url: '', questions_answered: 0,
    current_question_text: '', last_action: 'started loop', balance_sb: null,
    stall_detected: false, stall_seconds: 0, loop_iteration: 0,
  };
  let lastProgress = now();
  let lastChange = lastProgress;
  function writeStatus(update = {}) {
    const time = now();
    const next = { ...status, ...update };
    next.current_question_text = next.current_question_text.slice(0, 80);
    if (next.questions_answered > status.questions_answered) lastProgress = time;
    if (['state', 'url', 'current_question_text', 'questions_answered'].some(key => next[key] !== status[key])) {
      lastChange = time;
    }
    status = next;
    const stalled = status.state !== 'completed' && time - lastProgress > 120000;
    const json = JSON.stringify({
      ...status, port, timestamp: new Date(time).toISOString(),
      state: stalled && status.state !== 'error' ? 'stalled' : status.state,
      stall_detected: stalled, stall_seconds: Math.max(0, Math.floor((time - lastChange) / 1000)),
    }, null, 2) + '\n';
    pending = pending.then(async () => {
      await writeFile(temporary, json, 'utf8');
      await rename(temporary, filename);
    }).catch(async error => {
      console.warn(`[laya-status:${port}] ${error.message}`);
      await rm(temporary, { force: true }).catch(() => {});
    });
  }
  // Only use at shutdown, outside the action loop, before a forced CLI exit.
  writeStatus.flush = () => pending;
  return writeStatus;
}

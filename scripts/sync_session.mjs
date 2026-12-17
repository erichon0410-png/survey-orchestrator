import fs from 'node:fs';
import path from 'node:path';

const sessionId = 'a71ec624-bd4c-48a2-82fa-9be5963d5225';
const port = 3014;

// 1. Post to viewer
const res = await fetch(`http://127.0.0.1:${port}/wd/current-session`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ sessionId }),
});
console.log('Post to viewer:', res.status, await res.json());

// 2. Write to logs/bidi_session_3014.json
const logPath = `/home/erich/workspace/survey-orchestrator/logs/bidi_session_${port}.json`;
fs.writeFileSync(logPath, JSON.stringify({
  port,
  webdriverUrl: `http://127.0.0.1:${port}/wd`,
  sessionId,
  webSocketUrl: `ws://127.0.0.1:${port}/wd/session/${encodeURIComponent(sessionId)}`,
}, null, 2));
console.log('Updated bidi_session_3014.json');

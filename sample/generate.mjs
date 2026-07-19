#!/usr/bin/env node
/**
 * Generates a realistic OpenClaw-format state directory at ./sample-data so the
 * dashboard can be demoed without a live OpenClaw install. Layout mirrors
 * ~/.openclaw: agents/<agentId>/sessions/<sessionId>.jsonl
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(__dirname, '..', 'sample-data');

const T0 = Date.parse('2026-07-18T09:12:00Z');
let clock = T0;
const tick = (sec) => new Date((clock += sec * 1000)).toISOString();

const ids = {
  main: '6f1c2a9e-4b3d-4e8a-9c71-0d5e8f2a1b34',
  researcher: 'a2e94d17-8c65-4f02-b3aa-7e19c4d85f60',
  scraper: 'c81f5b23-9d47-4a1e-8e02-3b6a9f7c4d15',
  writer: 'e93a7c45-1f28-4b6d-a590-8c2d4e6f1a77',
  revision: 'd41a6c73-2e80-4bd5-a142-6f93e7c84b20',
  abandoned: 'f72b5e10-3d61-47ca-9a28-4c60e8d13f95',
  ops: 'b57d3e91-6a24-4c8f-9b13-5f8e2c7a4d92',
};

function writeSession(agent, id, lines) {
  const dir = path.join(OUT, 'agents', agent, 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

const header = (id) => ({ type: 'session', version: 3, id, timestamp: tick(0), cwd: '/Users/demo/project' });
const msg = (message, sec = 2) => ({ type: 'message', timestamp: tick(sec), message });
const user = (text) => msg({ role: 'user', content: [{ type: 'text', text }] });
const think = (text) => ({ type: 'thinking', thinking: text });
const say = (text) => ({ type: 'text', text });
const call = (id, name, args) => ({ type: 'toolCall', id, name, arguments: args });
const assistant = (blocks, usage) =>
  msg({ role: 'assistant', content: blocks, model: 'claude-opus-4-8', usage }, 4);
const result = (toolCallId, text, isError = false, sec = 3) =>
  msg({ role: 'toolResult', toolCallId, content: [{ type: 'text', text }], isError }, sec);
const u = (i, o, c = 0) => ({ input: i, output: o, cacheRead: c });

// ── main agent: orchestrator that spawns researcher + writer ─────────────────
writeSession('main', ids.main, [
  header(ids.main),
  user('Research what our top 3 competitors shipped this quarter and draft a summary email for the team.'),
  assistant(
    [
      think('This needs web research plus a written deliverable. I will spawn a researcher sub-agent for the competitive scan, then a writer sub-agent for the email draft.'),
      say("I'll split this into a research phase and a writing phase, running each in a dedicated sub-agent."),
      call('tc_01', 'sessions_spawn', { agentId: 'main', task: 'Research Q2 2026 shipped features for Acme, Globex and Initech. Return a structured summary with sources.', label: 'competitor-research' }),
    ],
    u(2210, 184),
  ),
  result('tc_01', `Spawned sub-agent session ${ids.researcher} (label: competitor-research). Status: running.`, false, 5),
  msg({ role: 'toolResult', toolCallId: 'tc_01b', content: [{ type: 'text', text: 'ignored orphan result' }] }, 1),
  assistant(
    [
      say('Research agent is running. Checking its findings before drafting.'),
      call('tc_02', 'sessions_history', { sessionId: ids.researcher, limit: 5 }),
    ],
    u(2410, 96, 2100),
  ),
  result('tc_02', 'Researcher finished: 12 sources reviewed. Acme shipped realtime collab + SSO revamp; Globex launched usage-based pricing; Initech shipped an agents API (beta).', false, 210),
  assistant(
    [
      think('Findings are in. Now spawn the writer with the digest as input.'),
      call('tc_03', 'sessions_spawn', { agentId: 'main', task: 'Draft a friendly internal email summarizing competitor Q2 findings. Audience: product team.', label: 'summary-email', context: 'Acme: realtime collab, SSO revamp. Globex: usage-based pricing. Initech: agents API beta.' }),
    ],
    u(2890, 142, 2400),
  ),
  result('tc_03', `Spawned sub-agent session ${ids.writer} (label: summary-email). Status: running.`, false, 4),
  assistant([call('tc_04', 'read', { path: '/Users/demo/project/drafts/competitor-email.md' })], u(3010, 55, 2800)),
  result('tc_04', '# Competitor Q2 digest\n\nHi team,\n\nThree things worth your attention this quarter…\n(412 words)', false, 90),
  assistant(
    [say('Done. The researcher reviewed 12 sources and the writer produced a 412-word draft at drafts/competitor-email.md. Key takeaway: all three competitors are converging on agent tooling — Initech’s agents API is the one to watch.')],
    u(3350, 210, 3000),
  ),
]);

// ── researcher sub-agent (spawns a nested scraper) ───────────────────────────
clock = T0 + 8_000;
writeSession('main', ids.researcher, [
  header(ids.researcher),
  user('Research Q2 2026 shipped features for Acme, Globex and Initech. Return a structured summary with sources.'),
  assistant(
    [
      think('Changelog pages first, then press releases. The Globex site is JS-heavy — a browser sub-agent will handle that one.'),
      call('tc_11', 'web_search', { query: 'Acme changelog Q2 2026 shipped features' }),
    ],
    u(1420, 88),
  ),
  result('tc_11', '8 results. Top: acme.com/changelog — "June 2026: Realtime collaboration GA, SSO revamp…"', false, 6),
  assistant([call('tc_12', 'web_fetch', { url: 'https://acme.com/changelog' })], u(1580, 60, 1300)),
  result('tc_12', 'Changelog (Apr–Jun 2026): Realtime collab GA · SSO/SCIM revamp · mobile offline mode…', false, 8),
  assistant(
    [
      say('Acme covered. Globex requires a rendered browser — spawning a scraper for it.'),
      call('tc_13', 'sessions_spawn', { task: 'Use the browser to extract the Q2 2026 pricing/feature announcements from globex.com/blog.', label: 'globex-scrape' }),
    ],
    u(1810, 120, 1500),
  ),
  result('tc_13', `Spawned sub-agent session ${ids.scraper} (label: globex-scrape). Status: running.`, false, 4),
  assistant([call('tc_14', 'web_search', { query: 'Initech agents API beta announcement 2026' })], u(1950, 58, 1700)),
  result('tc_14', '5 results. Top: initech.dev/blog/agents-api-beta — "Introducing the Initech Agents API (beta)…"', false, 7),
  assistant([call('tc_15', 'sessions_history', { sessionId: ids.scraper, limit: 3 })], u(2080, 44, 1900)),
  result('tc_15', 'Scraper finished: Globex launched usage-based pricing May 2026; enterprise tier rebrand; 3 screenshots saved.', false, 160),
  assistant(
    [say('Summary — Acme: realtime collab GA + SSO revamp (changelog). Globex: usage-based pricing launch (blog, via browser scrape). Initech: agents API beta (blog). 12 sources total, confidence high.')],
    u(2310, 205, 2000),
  ),
]);

// ── nested scraper sub-agent ─────────────────────────────────────────────────
clock = T0 + 40_000;
writeSession('main', ids.scraper, [
  header(ids.scraper),
  user('Use the browser to extract the Q2 2026 pricing/feature announcements from globex.com/blog.'),
  assistant([call('tc_21', 'browser_navigate', { url: 'https://globex.com/blog' })], u(980, 40)),
  result('tc_21', 'Loaded globex.com/blog (rendered, 14 posts visible).', false, 9),
  assistant([call('tc_22', 'browser_snapshot', {})], u(1120, 38, 900)),
  result('tc_22', 'Snapshot: "Announcing usage-based pricing" (May 12, 2026) · "Enterprise tier, reimagined" (Jun 3, 2026)…', false, 5),
  assistant([call('tc_23', 'browser_screenshot', { fullPage: true })], u(1260, 36, 1000)),
  result('tc_23', 'Saved 3 screenshots to /Users/demo/project/scrapes/globex/.', false, 6),
  assistant([say('Globex launched usage-based pricing on May 12, 2026 and rebranded its enterprise tier on Jun 3. Screenshots saved.')], u(1400, 120, 1100)),
]);

// ── writer sub-agent ─────────────────────────────────────────────────────────
clock = T0 + 300_000;
writeSession('main', ids.writer, [
  header(ids.writer),
  user('Draft a friendly internal email summarizing competitor Q2 findings. Audience: product team.'),
  assistant(
    [think('Keep it skimmable: three bullets, one takeaway, no fluff.'), call('tc_31', 'write', {
      path: '/Users/demo/project/drafts/competitor-email.md',
      content: '# Competitor Q2 digest\n\nHi team,\n\n- Acme shipped realtime collaboration.\n- Globex launched usage pricing.\n- Initech opened an agents API beta.\n\nOur takeaway: agent tooling is becoming table stakes.\n',
    })],
    u(1650, 310),
  ),
  result('tc_31', 'Wrote 412 words to drafts/competitor-email.md.', false, 3),
  user("No, that's too formal. Make the opening warmer and give the Initech item more urgency."),
  assistant([call('tc_31b', 'edit', {
    path: '/Users/demo/project/drafts/competitor-email.md',
    old_string: 'Hi team,\n\n- Acme shipped realtime collaboration.',
    new_string: 'Hey team — quick scan from the quarter:\n\n- Acme shipped realtime collaboration.',
  })], u(1710, 118, 1450)),
  result('tc_31b', 'Updated drafts/competitor-email.md.', false, 2),
  assistant([call('tc_32', 'exec', { command: 'wc -w drafts/competitor-email.md' })], u(1770, 42, 1500)),
  result('tc_32', '412 drafts/competitor-email.md', false, 2),
  assistant([say('Draft ready at drafts/competitor-email.md — 412 words, three-bullet structure with a single call to action.')], u(1880, 95, 1600)),
]);

// ── next-session revision: creates cross-session churn on the same file ─────
clock = T0 + 780_000;
writeSession('main', ids.revision, [
  header(ids.revision),
  user('Tighten yesterday’s competitor email and add tracking to the send helper.'),
  assistant([call('tc_51', 'apply_patch', { input: `*** Begin Patch
*** Update File: /Users/demo/project/drafts/competitor-email.md
@@
-- Initech opened an agents API beta.
+- Initech opened an agents API beta — we should respond this sprint.
*** Update File: /Users/demo/project/src/email/send.js
@@
-send(message)
+send(message, { campaign: 'q2-competitive' })
*** End Patch` })], u(2140, 180, 1700)),
  result('tc_51', 'Done!', false, 5),
  assistant([say('Tightened the Initech line and added the campaign tag to the send helper.')], u(2260, 90, 1900)),
]);

// ── abandoned trajectory: user closed the session during reconnaissance ─────
clock = T0 + 840_000;
writeSession('main', ids.abandoned, [
  header(ids.abandoned),
  user('Refactor the notification service to support batching.'),
  assistant([call('tc_61', 'read', { path: '/Users/demo/project/src/notifications/service.js' })], u(1200, 38)),
  result('tc_61', 'export async function notify(user, message) { /* … */ }', false, 4),
]);

// ── ops agent: standalone session with a failing tool call ───────────────────
clock = T0 + 900_000;
writeSession('ops', ids.ops, [
  header(ids.ops),
  user('Check disk usage on the media server and clean up anything older than 90 days in /var/cache/renders.'),
  assistant([call('tc_41', 'exec', { command: 'ssh media-01 df -h /' })], u(1200, 52)),
  result('tc_41', '/dev/sda1  1.8T  1.6T  110G  94% /', false, 4),
  assistant(
    [think('94% is critical. Find the old render caches first, then delete.'), call('tc_42', 'exec', { command: 'ssh media-01 find /var/cache/renders -mtime +90 -type f | wc -l' })],
    u(1350, 85, 1100),
  ),
  result('tc_42', 'ssh: connect to host media-01 port 22: Connection timed out', true, 30),
  assistant(
    [say('Disk is at 94% but the cleanup pass failed: the second SSH connection to media-01 timed out. The host likely dropped between the two commands — I stopped here rather than retrying blind. Recommend checking the host, then re-running the cleanup.')],
    u(1500, 130, 1200),
  ),
  { type: 'model_change', timestamp: tick(2), model: 'claude-opus-4-8' },
]);

console.log(`Sample OpenClaw state written to ${OUT}`);
console.log('  agents: main (6 sessions incl. 3 spawned sub-agents), ops (1 session)');

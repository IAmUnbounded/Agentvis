import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildStats, extractEditOperations, filterSessionsByDate, parsePatch, priceSession } from '../analytics.mjs';

const pricing = JSON.parse(fs.readFileSync(new URL('../pricing.json', import.meta.url), 'utf8'));

function makeSession(overrides = {}) {
  return {
    id: overrides.id ?? 'session-1',
    source: overrides.source ?? 'codex',
    agent: 'test',
    label: overrides.label ?? 'test session',
    model: overrides.model ?? 'gpt-5.3-codex',
    startedAt: overrides.startedAt ?? '2026-07-18T10:00:00.000Z',
    endedAt: overrides.endedAt ?? '2026-07-18T10:00:10.000Z',
    parent: null,
    children: [],
    events: overrides.events ?? [],
    stats: {
      tokensIn: 1_000_000,
      tokensOut: 100_000,
      tokensCacheRead: 400_000,
      tokensCacheWrite: 0,
      messages: 2,
      errors: 0,
      toolCounts: {},
      ...overrides.stats,
    },
  };
}

const tool = (name, args, ts = '2026-07-18T10:00:03.000Z', extra = {}) => ({
  kind: 'tool', ts, tool: { name, args, result: 'ok', resultTs: '2026-07-18T10:00:05.000Z', isError: false, ...extra },
});

test('parsePatch returns a delta for every file in an apply_patch payload', () => {
  const result = parsePatch(`*** Begin Patch
*** Update File: src/a.js
@@
-old
+new
+another
*** Add File: src/b.js
+one
+two
*** End Patch`);
  assert.deepEqual(result, [
    { path: 'src/a.js', additions: 2, deletions: 1 },
    { path: 'src/b.js', additions: 2, deletions: 0 },
  ]);
});

test('extractEditOperations understands Claude Edit and embedded Codex patches', () => {
  assert.deepEqual(extractEditOperations(tool('Edit', {
    file_path: 'src/a.js', old_string: 'one\ntwo', new_string: 'one\nthree\nfour',
  })), [{ path: 'src/a.js', additions: 3, deletions: 2 }]);

  const wrapped = tool('exec', { input: 'await tools.apply_patch(`*** Begin Patch\\n*** Update File: src/b.js\\n@@\\n-old\\n+new\\n*** End Patch`)' });
  assert.deepEqual(extractEditOperations(wrapped), [{ path: 'src/b.js', additions: 1, deletions: 1 }]);

  const multilineWrapper = tool('exec', { input: 'const patch = "*** Begin Patch\\n*** Update File: src/c.js\\n@@\\n-before\\n+after\\n*** End Patch";\ntext(await tools.apply_patch(patch));' });
  assert.deepEqual(extractEditOperations(multilineWrapper), [{ path: 'src/c.js', additions: 1, deletions: 1 }]);

  const outerPatch = `*** Begin Patch
*** Add File: test/fixture.js
+const nested = '*** Begin Patch\\n*** Update File: fake.js\\n@@\\n-old\\n+new\\n*** End Patch';
*** End Patch`;
  const nestedFixture = tool('exec', { input: `const patch = ${JSON.stringify(outerPatch)};\ntext(await tools.apply_patch(patch));` });
  assert.deepEqual(extractEditOperations(nestedFixture), [{ path: 'test/fixture.js', additions: 1, deletions: 0 }]);
});

test('priceSession applies fresh input, cache, and output rates separately', () => {
  const priced = priceSession(makeSession(), pricing);
  // 600k fresh * $1.75 + 400k cache * $0.175 + 100k output * $14
  assert.equal(priced.total, 2.52);
  assert.equal(priced.rate.id, 'gpt-5.3-codex');
});

test('buildStats derives impact, churn, corrections, rework, latency, and abandonment', () => {
  const first = makeSession({
    id: 'first',
    events: [
      { kind: 'user', ts: '2026-07-18T10:00:00.000Z', text: 'Build it' },
      tool('Edit', { file_path: 'src/a.js', old_string: 'old', new_string: 'new\nline' }),
      { kind: 'user', ts: '2026-07-18T10:00:06.000Z', text: "No, that's wrong — keep the old export." },
      tool('Edit', { file_path: 'src/a.js', old_string: 'new', new_string: 'fixed' }, '2026-07-18T10:00:07.000Z'),
      { kind: 'assistant', ts: '2026-07-18T10:00:10.000Z', text: 'Done' },
    ],
  });
  const second = makeSession({
    id: 'second',
    source: 'claude-code',
    model: 'claude-opus-4-8',
    events: [
      { kind: 'user', ts: '2026-07-18T11:00:00.000Z', text: 'Adjust it' },
      tool('Write', { path: 'src/a.js', content: 'replacement\ncontent' }, '2026-07-18T11:00:04.000Z'),
    ],
  });
  const stats = buildStats([first, second], { days: 2, pricing });

  assert.equal(stats.totals.edits, 3);
  assert.equal(stats.totals.filesTouched, 1);
  assert.equal(stats.workflow.reworkLoops, 1);
  assert.equal(stats.workflow.corrections, 1);
  assert.equal(stats.workflow.abandoned, 1);
  assert.equal(stats.workflow.medianTimeToFirstEditMs, 3500);
  assert.equal(stats.impact.files[0].sessions, 2);
  assert.equal(stats.impact.files[0].churn, 2);
  assert.equal(stats.scoreboard.length, 2);
  assert.equal(stats.scoreboard.find((r) => r.source === 'codex').medianToolLatencyMs, 2000);
});

test('unknown models stay explicitly unpriced', () => {
  const stats = buildStats([makeSession({ model: 'vendor-mystery-9' })], { days: 1, pricing });
  assert.equal(stats.cost.pricedSessions, 0);
  assert.equal(stats.cost.unpricedSessions, 1);
  assert.equal(stats.cost.sessions[0].apiCost, null);
});

test('filterSessionsByDate filters events per-session and recomputes stats', () => {
  const now = Date.now();
  const sessionWithEvents = makeSession({
    id: 'multi-event-session',
    startedAt: new Date(now - 120 * 60_000).toISOString(),
    endedAt: new Date(now - 2 * 60_000).toISOString(),
    events: [
      {
        kind: 'user',
        ts: new Date(now - 100 * 60_000).toISOString(),
        text: 'Old request',
      },
      {
        kind: 'assistant',
        ts: new Date(now - 99 * 60_000).toISOString(),
        text: 'Old response',
        usage: { tokensIn: 50_000, tokensOut: 1_000, tokensCacheRead: 10_000, tokensCacheWrite: 0 },
      },
      tool('Edit', { file_path: 'src/old.js', old_string: 'a', new_string: 'b' }, new Date(now - 98 * 60_000).toISOString()),
      {
        kind: 'user',
        ts: new Date(now - 3 * 60_000).toISOString(),
        text: 'Recent request',
      },
      {
        kind: 'assistant',
        ts: new Date(now - 2 * 60_000).toISOString(),
        text: 'Recent response',
        usage: { tokensIn: 5_000, tokensOut: 500, tokensCacheRead: 1_000, tokensCacheWrite: 0 },
      },
      tool('Edit', { file_path: 'src/recent.js', old_string: 'x', new_string: 'y' }, new Date(now - 2 * 60_000).toISOString()),
    ],
  });

  const res5m = filterSessionsByDate([sessionWithEvents], { range: '5m' });
  assert.equal(res5m.length, 1);
  const filtered = res5m[0];
  assert.equal(filtered.events.length, 3);
  assert.equal(filtered.stats.tokensIn, 5_000);
  assert.equal(filtered.stats.tokensOut, 500);
  assert.equal(filtered.stats.tokensCacheRead, 1_000);
  assert.equal(filtered.stats.messages, 2);
  assert.equal(filtered.stats.toolCounts['Edit'], 1);

  const res15m = filterSessionsByDate([sessionWithEvents], { range: '15m' });
  assert.equal(res15m.length, 1);
  assert.equal(res15m[0].events.length, 3);

  const resAll = filterSessionsByDate([sessionWithEvents], { range: 'all' });
  assert.equal(resAll.length, 1);
  assert.equal(resAll[0].events.length, 6);
});

test('filterSessionsByDate filters sessions correctly', () => {
  const now = Date.now();
  const s1 = makeSession({ id: 's1', startedAt: new Date(now - 10 * 60_000).toISOString(), endedAt: new Date(now - 9 * 60_000).toISOString() });
  const s2 = makeSession({ id: 's2', startedAt: new Date(now - 45 * 60_000).toISOString(), endedAt: new Date(now - 44 * 60_000).toISOString() });
  const s3 = makeSession({ id: 's3', startedAt: new Date(now - 120 * 60_000).toISOString(), endedAt: new Date(now - 119 * 60_000).toISOString() });

  const res15m = filterSessionsByDate([s1, s2, s3], { range: '15m' });
  assert.equal(res15m.length, 1);
  assert.equal(res15m[0].id, 's1');

  const res1h = filterSessionsByDate([s1, s2, s3], { range: '1h' });
  assert.equal(res1h.length, 2);

  const resCustom = filterSessionsByDate([s1, s2, s3], {
    from: new Date(now - 50 * 60_000).toISOString(),
    to: new Date(now - 5 * 60_000).toISOString(),
  });
  assert.equal(resCustom.length, 2);
});

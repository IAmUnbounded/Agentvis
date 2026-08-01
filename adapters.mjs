/**
 * Source adapters — each discovers session transcript files for one agent CLI
 * and parses them into the shared normalized trajectory model:
 *
 *   session: { id, source, agent, file, label, model, startedAt, endedAt,
 *              events[], stats, spawnCandidates[], children[], parent }
 *   event:   { kind: user|assistant|thinking|tool|meta, ts, text?, tool? }
 *   tool:    { id, name, args, result, isError, resultTs, spawnTarget? }
 *
 * All adapters are read-only and tolerant: unparseable lines are skipped.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const SPAWN_TOOL_RE = /spawn|subagent|sub_agent|^task$|^agent$/i;

// ── shared helpers ───────────────────────────────────────────────────────────
export function newSession(source, file, agent) {
  return {
    id: path.basename(file, '.jsonl'),
    source,
    agent,
    file,
    label: '',
    model: null,
    startedAt: null,
    endedAt: null,
    events: [],
    stats: { toolCounts: {}, tokensIn: 0, tokensOut: 0, tokensCacheRead: 0, tokensCacheWrite: 0, messages: 0, errors: 0 },
    spawnCandidates: [],
    children: [],
    parent: null,
  };
}

function blocksOf(content) {
  if (content == null) return [];
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (Array.isArray(content)) return content;
  return [content];
}

function textOf(content) {
  return blocksOf(content)
    .map((b) => (typeof b === 'string' ? b : b.text ?? b.thinking ?? ''))
    .filter(Boolean)
    .join('\n');
}

function sumUsage(stats, usage) {
  if (!usage || typeof usage !== 'object') return;
  const cacheRead = usage.cacheRead ?? usage.cache_read_input_tokens ?? 0;
  const cacheWrite = usage.cacheWrite ?? usage.cache_creation_input_tokens ?? 0;
  // "in" is the full context the model saw (cache reads/writes included)
  stats.tokensIn += (usage.input ?? usage.input_tokens ?? 0) + cacheRead + cacheWrite;
  stats.tokensOut += usage.output ?? usage.output_tokens ?? 0;
  stats.tokensCacheRead += cacheRead;
  stats.tokensCacheWrite += cacheWrite;
}

export function extractUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const cacheRead = usage.cacheRead ?? usage.cache_read_input_tokens ?? 0;
  const cacheWrite = usage.cacheWrite ?? usage.cache_creation_input_tokens ?? 0;
  const tokensIn = (usage.input ?? usage.input_tokens ?? 0) + cacheRead + cacheWrite;
  const tokensOut = usage.output ?? usage.output_tokens ?? 0;
  if (!tokensIn && !tokensOut && !cacheRead && !cacheWrite) return null;
  return { tokensIn, tokensOut, tokensCacheRead: cacheRead, tokensCacheWrite: cacheWrite };
}

function jsonLines(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const out = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* skip */ }
  }
  return out;
}

function addToolCall(session, pending, ts, { id, name, args }) {
  const ev = { kind: 'tool', ts, tool: { id: id ?? null, name, args: args ?? {}, result: null, isError: false, resultTs: null } };
  session.stats.toolCounts[name] = (session.stats.toolCounts[name] || 0) + 1;
  session.events.push(ev);
  if (id) pending.set(id, ev);
  if (SPAWN_TOOL_RE.test(name)) {
    for (const u of JSON.stringify(args ?? {}).match(UUID_RE) ?? []) session.spawnCandidates.push({ uuid: u.toLowerCase(), ev });
  }
  return ev;
}

function attachResult(session, pending, callId, text, isError, ts) {
  const ev = callId && pending.get(callId);
  if (ev) {
    ev.tool.result = text;
    ev.tool.isError = Boolean(isError);
    ev.tool.resultTs = ts;
    if (SPAWN_TOOL_RE.test(ev.tool.name)) {
      for (const u of (text ?? '').match(UUID_RE) ?? []) session.spawnCandidates.push({ uuid: u.toLowerCase(), ev });
    }
  }
  if (isError) session.stats.errors++;
}

function touch(session, ts) {
  if (!ts) return;
  session.startedAt ??= ts;
  session.endedAt = ts;
}

function finalizeLabel(session) {
  if (!session.label) {
    const first = session.events.find((e) => e.kind === 'user' || e.kind === 'assistant');
    session.label = first ? first.text.slice(0, 100) : '(empty session)';
  }
}

function safeReaddir(dir) {
  try { return fs.readdirSync(dir); } catch { return []; }
}

function* walkJsonl(dir, depth = 4) {
  for (const name of safeReaddir(dir)) {
    const p = path.join(dir, name);
    let st;
    try { st = fs.statSync(p); } catch { continue; }
    if (st.isDirectory() && depth > 0) yield* walkJsonl(p, depth - 1);
    else if (st.isFile() && name.endsWith('.jsonl')) yield p;
  }
}

// ── OpenClaw (also the generic/tolerant parser reused by hermes) ─────────────
function parseGenericMessage(session, pending, obj) {
  const m = obj.message ?? (obj.role ? obj : null);
  if (!m) {
    if (obj.type && obj.type !== 'session') session.events.push({ kind: 'meta', ts: obj.timestamp ?? null, text: obj.type });
    return;
  }
  const ts = obj.timestamp ?? m.timestamp ?? null;
  touch(session, ts);
  const role = m.role;

  if (role === 'assistant') {
    session.stats.messages++;
    if (m.model) session.model = m.model;
    sumUsage(session.stats, m.usage);
    const usage = extractUsage(m.usage);
    let usageAssigned = false;
    for (const b of blocksOf(m.content)) {
      const t = b.type ?? 'text';
      if (t === 'thinking' || t === 'redacted_thinking') {
        const ev = { kind: 'thinking', ts, text: b.thinking ?? b.text ?? '' };
        if (usage && !usageAssigned) { ev.usage = usage; usageAssigned = true; }
        session.events.push(ev);
      } else if (t === 'text') {
        if (b.text) {
          const ev = { kind: 'assistant', ts, text: b.text };
          if (usage && !usageAssigned) { ev.usage = usage; usageAssigned = true; }
          session.events.push(ev);
        }
      } else if (t === 'toolCall' || t === 'tool_use' || t === 'toolUse') {
        const ev = addToolCall(session, pending, ts, { id: b.id ?? b.toolCallId, name: b.name ?? b.toolName ?? 'tool', args: b.arguments ?? b.input });
        if (usage && !usageAssigned) { ev.usage = usage; usageAssigned = true; }
      }
    }
  } else if (role === 'toolResult' || role === 'tool') {
    attachResult(session, pending, m.toolCallId ?? m.tool_call_id ?? m.id, textOf(m.content ?? m.output ?? m.result ?? ''), m.isError ?? m.is_error, ts);
  } else if (role === 'user') {
    const blocks = blocksOf(m.content);
    const results = blocks.filter((b) => b.type === 'tool_result' || b.type === 'toolResult');
    if (results.length) {
      for (const b of results) attachResult(session, pending, b.tool_use_id ?? b.toolCallId, textOf(b.content ?? ''), b.is_error ?? b.isError, ts);
    }
    const text = blocks.filter((b) => (b.type ?? 'text') === 'text').map((b) => b.text ?? '').filter(Boolean).join('\n');
    if (text && !text.startsWith('<')) {
      session.stats.messages++;
      session.events.push({ kind: 'user', ts, text });
      if (!session.label) session.label = text.slice(0, 100);
    }
  }
}

function parseOpenclawFile(source, file, agent) {
  const session = newSession(source, file, agent);
  const pending = new Map();
  for (const obj of jsonLines(file)) {
    if (obj.type === 'session') {
      if (obj.id) session.id = obj.id;
      touch(session, obj.timestamp);
      continue;
    }
    parseGenericMessage(session, pending, obj);
  }
  finalizeLabel(session);
  return session.events.length ? [session] : [];
}

function openclawAdapter(explicitDir) {
  const roots = explicitDir
    ? [path.resolve(explicitDir)]
    : [path.join(os.homedir(), '.openclaw'), path.join(os.homedir(), '.clawdbot'), path.join(os.homedir(), '.moltbot')];
  return {
    source: 'openclaw',
    findFiles() {
      const found = [];
      for (const root of roots) {
        const agentsDir = path.join(root, 'agents');
        for (const agent of safeReaddir(agentsDir)) {
          for (const f of safeReaddir(path.join(agentsDir, agent, 'sessions'))) {
            if (f.endsWith('.jsonl')) found.push({ file: path.join(agentsDir, agent, 'sessions', f), agent });
          }
        }
        for (const f of safeReaddir(path.join(root, 'sessions'))) {
          if (f.endsWith('.jsonl')) found.push({ file: path.join(root, 'sessions', f), agent: 'default' });
        }
      }
      return found;
    },
    parseFile: ({ file, agent }) => parseOpenclawFile('openclaw', file, agent),
  };
}

// ── Claude Code (~/.claude/projects/<munged-cwd>/<sessionId>.jsonl) ──────────
const CC_SKIP_TYPES = new Set([
  'attachment', 'file-history-snapshot', 'file-history-delta', 'last-prompt',
  'mode', 'permission-mode', 'progress', 'queued-prompt',
]);

function ccParseMessageInto(session, pending, obj) {
  const ts = obj.timestamp ?? null;
  touch(session, ts);
  if (obj.type === 'system') {
    if (!obj.isMeta) session.events.push({ kind: 'meta', ts, text: obj.subtype ?? 'system' });
    return;
  }
  if (obj.isMeta) return;
  parseGenericMessage(session, pending, obj);
}

function parseClaudeCodeFile(file, projectDir) {
  const lines = jsonLines(file);
  const main = newSession('claude-code', file, projectDir);
  const pendingMain = new Map();
  let title = null;
  const sidechainLines = [];

  for (const obj of lines) {
    if (obj.cwd && main.agent === projectDir) main.agent = path.basename(obj.cwd);
    if (obj.type === 'ai-title' && obj.aiTitle) { title = obj.aiTitle; continue; }
    if (obj.type === 'summary' && obj.summary) { title ??= obj.summary; continue; }
    if (CC_SKIP_TYPES.has(obj.type)) continue;
    if (obj.isSidechain) { sidechainLines.push(obj); continue; }
    if (obj.type === 'user' || obj.type === 'assistant' || obj.type === 'system') ccParseMessageInto(main, pendingMain, obj);
  }
  if (title) main.label = title;
  finalizeLabel(main);

  // Sidechains = Task sub-agent transcripts stored in the same file. Group the
  // sidechain entries into chains by walking parentUuid to each chain's root.
  const byUuid = new Map(sidechainLines.map((o) => [o.uuid, o]));
  const rootOf = (o, seen = new Set()) => {
    while (o.parentUuid && byUuid.has(o.parentUuid) && !seen.has(o.uuid)) { seen.add(o.uuid); o = byUuid.get(o.parentUuid); }
    return o.uuid;
  };
  const chains = new Map();
  for (const o of sidechainLines) {
    const r = rootOf(o);
    if (!chains.has(r)) chains.set(r, []);
    chains.get(r).push(o);
  }
  const sessions = [main];
  let i = 0;
  for (const [, chain] of chains) {
    const child = newSession('claude-code', file, main.agent);
    child.id = `${main.id}-sub${i++}`;
    child.parent = main.id;
    const pending = new Map();
    for (const obj of chain) ccParseMessageInto(child, pending, obj);
    if (!child.events.length) continue;
    if (!child.label) child.label = '(sub-agent)';
    main.children.push(child.id);
    sessions.push(child);
    // link the Task/Agent tool call whose prompt matches this chain's first user text
    const firstUser = child.events.find((e) => e.kind === 'user')?.text ?? '';
    for (const ev of main.events) {
      if (ev.kind !== 'tool' || ev.tool.spawnTarget || !SPAWN_TOOL_RE.test(ev.tool.name)) continue;
      const prompt = ev.tool.args?.prompt ?? '';
      if (prompt && firstUser && (prompt.startsWith(firstUser.slice(0, 60)) || firstUser.startsWith(prompt.slice(0, 60)))) {
        ev.tool.spawnTarget = child.id;
        break;
      }
    }
  }
  return main.events.length ? sessions : [];
}

function claudeCodeAdapter() {
  const root = process.env.CLAUDE_CONFIG_DIR
    ? path.join(process.env.CLAUDE_CONFIG_DIR, 'projects')
    : path.join(os.homedir(), '.claude', 'projects');
  return {
    source: 'claude-code',
    findFiles() {
      const found = [];
      for (const proj of safeReaddir(root)) {
        const dir = path.join(root, proj);
        for (const f of walkJsonl(dir, 2)) found.push({ file: f, agent: proj });
      }
      return found;
    },
    parseFile: ({ file, agent }) => parseClaudeCodeFile(file, agent),
  };
}

// ── Codex CLI (~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl) ─────────────────
function parseCodexFile(file) {
  const session = newSession('codex', file, 'codex');
  const m = /rollout-.*?([0-9a-f-]{36})\.jsonl$/i.exec(path.basename(file));
  if (m) session.id = m[1];
  const pending = new Map();
  let lastCodexTokens = { in: 0, out: 0, cacheRead: 0 };

  for (const obj of jsonLines(file)) {
    const ts = obj.timestamp ?? null;
    const p = obj.payload ?? obj; // older codex versions have no payload wrapper
    const type = p.type ?? obj.type;

    if (obj.type === 'session_meta') {
      if (p.id) session.id = p.id;
      if (p.cwd) session.agent = path.basename(p.cwd);
      touch(session, p.timestamp ?? ts);
      continue;
    }
    if (obj.type === 'turn_context') {
      if (p.model) session.model = p.model;
      continue;
    }
    if (obj.type === 'compacted') {
      session.events.push({ kind: 'meta', ts, text: 'context compacted' });
      touch(session, ts);
      continue;
    }
    if (obj.type === 'event_msg') {
      if (type === 'token_count' && p.info?.total_token_usage) {
        const u = p.info.total_token_usage;
        const curIn = u.input_tokens ?? 0;
        const curOut = u.output_tokens ?? 0;
        const curCacheRead = u.cached_input_tokens ?? 0;

        const deltaIn = Math.max(0, curIn - lastCodexTokens.in);
        const deltaOut = Math.max(0, curOut - lastCodexTokens.out);
        const deltaCacheRead = Math.max(0, curCacheRead - lastCodexTokens.cacheRead);

        lastCodexTokens.in = Math.max(lastCodexTokens.in, curIn);
        lastCodexTokens.out = Math.max(lastCodexTokens.out, curOut);
        lastCodexTokens.cacheRead = Math.max(lastCodexTokens.cacheRead, curCacheRead);

        session.stats.tokensIn = curIn;
        session.stats.tokensOut = curOut;
        session.stats.tokensCacheRead = curCacheRead;

        if (deltaIn || deltaOut || deltaCacheRead) {
          session.events.push({
            kind: 'meta',
            ts,
            text: 'token_count',
            usage: { tokensIn: deltaIn, tokensOut: deltaOut, tokensCacheRead: deltaCacheRead, tokensCacheWrite: 0 },
          });
        }
      }
      continue; // messages/tool activity are taken from response_item lines
    }
    if (obj.type !== 'response_item' && obj.type !== undefined && !p.role && !type) continue;

    touch(session, ts);
    if (type === 'message') {
      const text = blocksOf(p.content).map((b) => b.text ?? '').filter(Boolean).join('\n');
      if (!text) continue;
      const injected = text.startsWith('<') || /^# AGENTS\.md instructions/.test(text);
      if (p.role === 'user' && !injected) {
        session.stats.messages++;
        session.events.push({ kind: 'user', ts, text });
        if (!session.label) session.label = text.slice(0, 100);
      } else if (p.role === 'assistant') {
        session.stats.messages++;
        session.events.push({ kind: 'assistant', ts, text });
      }
    } else if (type === 'reasoning') {
      const text = (p.summary ?? []).map((b) => b.text ?? '').filter(Boolean).join('\n');
      if (text) session.events.push({ kind: 'thinking', ts, text });
    } else if (type === 'function_call' || type === 'custom_tool_call') {
      let args = p.arguments ?? p.input ?? {};
      if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = { input: args }; } }
      addToolCall(session, pending, ts, { id: p.call_id ?? p.id, name: p.name ?? 'tool', args });
    } else if (type === 'function_call_output' || type === 'custom_tool_call_output') {
      let out = p.output ?? '';
      if (typeof out === 'string' && out.startsWith('{')) { try { out = JSON.parse(out).output ?? out; } catch { /* keep */ } }
      const isError = /(?:exited with code (?!0\b)\d+|process exited with code (?!0\b)\d+|script (?:failed|error))/i.test(String(out).slice(0, 500));
      attachResult(session, pending, p.call_id ?? p.id, String(out), isError, ts);
    } else if (type === 'web_search_call') {
      addToolCall(session, pending, ts, { id: p.id, name: 'web_search', args: p.action ?? {} });
    }
  }
  finalizeLabel(session);
  return session.events.length ? [session] : [];
}

function codexAdapter() {
  const root = path.join(process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex'), 'sessions');
  return {
    source: 'codex',
    findFiles: () => [...walkJsonl(root, 4)].map((file) => ({ file, agent: 'codex' })),
    parseFile: ({ file }) => parseCodexFile(file),
  };
}

// ── Hermes (best-effort generic: HERMES_STATE_DIR or ~/.hermes) ──────────────
function hermesAdapter() {
  const root = process.env.HERMES_STATE_DIR ?? path.join(os.homedir(), '.hermes');
  return {
    source: 'hermes',
    findFiles: () => [...walkJsonl(root, 4)].map((file) => ({ file, agent: path.basename(path.dirname(file)) })),
    parseFile: ({ file, agent }) => parseOpenclawFile('hermes', file, agent),
  };
}

// ── Antigravity (~/.antigravity/sessions or ANTIGRAVITY_HOME) ───────────────
function antigravityAdapter() {
  const root = process.env.ANTIGRAVITY_HOME
    ? path.join(process.env.ANTIGRAVITY_HOME, 'sessions')
    : path.join(os.homedir(), '.antigravity', 'sessions');
  return {
    source: 'antigravity',
    findFiles() {
      const found = [];
      if (fs.existsSync(root)) {
        for (const f of walkJsonl(root, 4)) found.push({ file: f, agent: 'antigravity' });
      }
      return found;
    },
    parseFile: ({ file, agent }) => parseClaudeCodeFile(file, agent),
  };
}

export function makeAdapters({ explicitDir = null, sources = null } = {}) {
  // An explicit --dir points at an OpenClaw-layout state dir and disables the
  // other sources so demos/exports aren't mixed with local history.
  const all = explicitDir
    ? [openclawAdapter(explicitDir)]
    : [openclawAdapter(null), claudeCodeAdapter(), codexAdapter(), hermesAdapter(), antigravityAdapter()];
  return sources ? all.filter((a) => sources.includes(a.source)) : all;
}

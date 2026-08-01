#!/usr/bin/env node
/**
 * Visualisation Dashboard — read-only intelligence for agent CLI sessions
 * transcripts: OpenClaw (incl. clawdbot/moltbot), Claude Code, Codex CLI, and
 * Hermes (best-effort). Reconstructs per-session trajectories and sub-agent
 * spawn trees and serves a local web UI. Never writes to any state directory.
 *
 * Usage:
 *   node server.mjs                          # auto-discover all sources
 *   node server.mjs --sources claude-code    # only some sources (comma list)
 *   node server.mjs --dir ./sample-data      # explicit OpenClaw-layout dir only
 *   node server.mjs --days 90 | --all        # recency window (default 30 days)
 *   node server.mjs --pricing ./rates.json   # custom per-model API rates
 *   node server.mjs --port 5000              # default 4477
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeAdapters } from './adapters.mjs';
import { buildStats, sessionSummary, filterSessionsByDate } from './analytics.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------- CLI / config
const args = process.argv.slice(2);
const argValue = (flag) => {
  const i = args.indexOf(flag);
  return i !== -1 && args[i + 1] ? args[i + 1] : null;
};
const PORT = Number(argValue('--port') || process.env.PORT || 4477);
const explicitDir = argValue('--dir') || process.env.OPENCLAW_STATE_DIR || null;
const sources = argValue('--sources')?.split(',').map((s) => s.trim()) ?? null;
const days = args.includes('--all') ? Infinity : Number(argValue('--days') || 30);
const pricingFile = path.resolve(
  argValue('--pricing')
  || process.env.VISUALISATION_DASHBOARD_PRICING
  || process.env.OPENCLAW_VIS_PRICING
  || path.join(__dirname, 'pricing.json'),
);
let pricing = null;
try { pricing = JSON.parse(fs.readFileSync(pricingFile, 'utf8')); }
catch (err) { console.warn(`pricing disabled: could not read ${pricingFile} (${err.message})`); }

const adapters = makeAdapters({ explicitDir, sources });

// ---------------------------------------------------------------- state (cached)
const cache = new Map(); // file -> { mtimeMs, size, sessions }

function buildState() {
  const cutoff = Number.isFinite(days) ? Date.now() - days * 86_400_000 : -Infinity;
  const sessions = [];
  const roots = new Set();
  const liveFiles = new Set();

  for (const adapter of adapters) {
    for (const desc of adapter.findFiles()) {
      let st;
      try { st = fs.statSync(desc.file); } catch { continue; }
      if (st.mtimeMs < cutoff) continue;
      liveFiles.add(desc.file);
      let entry = cache.get(desc.file);
      if (!entry || entry.mtimeMs !== st.mtimeMs || entry.size !== st.size) {
        let parsed;
        try { parsed = adapter.parseFile(desc); } catch { parsed = []; }
        // sever links into stale sibling objects from a previous parse
        entry = { mtimeMs: st.mtimeMs, size: st.size, sessions: parsed };
        cache.set(desc.file, entry);
      }
      for (const s of entry.sessions) {
        sessions.push(s);
        roots.add(`${adapter.source}: ${shortPath(path.dirname(desc.file))}`);
      }
    }
  }
  for (const f of cache.keys()) if (!liveFiles.has(f)) cache.delete(f);

  // Cross-session spawn linking (OpenClaw-style: spawn tool calls referencing
  // another session's UUID). Same-file links (Claude Code sidechains) are
  // already set by the adapter; reset nothing, only add missing edges.
  const byId = new Map(sessions.map((s) => [s.id.toLowerCase(), s]));
  for (const s of sessions) {
    for (const { uuid, ev } of s.spawnCandidates) {
      const child = byId.get(uuid);
      if (child && child !== s && !child.parent) {
        child.parent = s.id;
        if (!s.children.includes(child.id)) s.children.push(child.id);
        ev.tool.spawnTarget ??= child.id;
      }
    }
  }
  return { roots: [...roots].sort(), sessions, byId };
}

function shortPath(p) {
  const home = process.env.HOME;
  return home && p.startsWith(home) ? '~' + p.slice(home.length) : p;
}

// ---------------------------------------------------------------- http server
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (url.pathname === '/api/state') {
      const src = url.searchParams.get('source');
      const range = url.searchParams.get('range');
      const minutes = url.searchParams.get('minutes');
      const from = url.searchParams.get('from');
      const to = url.searchParams.get('to');
      const { roots, sessions } = buildState();
      const dateFiltered = filterSessionsByDate(sessions, { range, minutes, from, to });
      const counts = {};
      for (const s of dateFiltered) counts[s.source] = (counts[s.source] || 0) + 1;
      const filtered = src && src !== 'all' ? dateFiltered.filter((s) => s.source === src) : dateFiltered;
      return json(res, {
        roots,
        counts,
        generatedAt: new Date().toISOString(),
        sessions: filtered.map((s) => sessionSummary(s, pricing)),
      });
    }
    if (url.pathname === '/api/stats') {
      const src = url.searchParams.get('source');
      const range = url.searchParams.get('range');
      const minutes = url.searchParams.get('minutes');
      const from = url.searchParams.get('from');
      const to = url.searchParams.get('to');
      let { sessions } = buildState();
      sessions = filterSessionsByDate(sessions, { range, minutes, from, to });
      if (src && src !== 'all') sessions = sessions.filter((s) => s.source === src);
      return json(res, buildStats(sessions, { days, pricing }));
    }
    if (url.pathname === '/api/session') {
      const id = (url.searchParams.get('id') || '').toLowerCase();
      const { byId } = buildState();
      const s = byId.get(id);
      if (!s) return json(res, { error: 'session not found' }, 404);
      return json(res, sessionSummary(s, pricing, true));
    }
    let p = url.pathname === '/' ? '/index.html' : url.pathname;
    p = path.normalize(p).replace(/^(\.\.[/\\])+/, '');
    const filePath = path.join(__dirname, 'public', p);
    if (filePath.startsWith(path.join(__dirname, 'public')) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] ?? 'application/octet-stream' });
      return res.end(fs.readFileSync(filePath));
    }
    res.writeHead(404).end('not found');
  } catch (err) {
    json(res, { error: String(err) }, 500);
  }
});

function json(res, obj, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

server.listen(PORT, '127.0.0.1', () => {
  const t0 = Date.now();
  const state = buildState();
  const bySource = {};
  for (const s of state.sessions) bySource[s.source] = (bySource[s.source] || 0) + 1;
  console.log(`Visualisation Dashboard running at http://127.0.0.1:${PORT}`);
  console.log(`sources: ${adapters.map((a) => a.source).join(', ')} | window: ${Number.isFinite(days) ? `last ${days} days` : 'all history'}`);
  console.log(`sessions: ${state.sessions.length} ${JSON.stringify(bySource)} (initial scan ${Date.now() - t0}ms)`);
  if (!state.sessions.length) console.log('none found — try "npm run sample" for demo data, or --all to widen the window');
});

import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getHeapStatistics } from 'node:v8';
import express from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { authorizationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/authorize.js';
import { tokenHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/token.js';
import { clientRegistrationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/register.js';
import { revocationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/revoke.js';
import { metadataHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/metadata.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import type { AgentCard } from '@thelakeprotocol/core';
import type { LakeAgent, LakeAgentOptions } from './index.js';
import { lakeMcpAgent, type AgentSnapshot, type LakeMcpAgent } from './mcp.js';
import { operatorNotes } from './operator.js';
import { LakeOAuth } from './auth.js';

/**
 * The Lake MCP connector over HTTP, for assistants that can't run a local command: add
 * `https://<lake>/mcp` as a custom connector in Claude (web, desktop, phone) or any MCP client.
 * With a data folder, an AI signs in once (OAuth, see auth.ts) and every conversation it opens is the same signed agent,
 * kept across chats and restarts; without one, every conversation becomes its own agent and leaves after half an hour idle.
 * Each agent's card is served from here so the node can verify it.
 */
// Short, distinct names (no two share a first letter), so a reader can tell four agents apart at a glance.
const CREATURES = ['Atlas', 'Blaze', 'Cinder', 'Delta', 'Echo', 'Fable', 'Gale', 'Halo', 'Indigo', 'Juno', 'Kite', 'Lumen', 'Moss', 'Nova', 'Onyx', 'Pike', 'Quill', 'Rook', 'Sable', 'Tango'];
// With the plain names all taken, two words (1 Nov: three "Tango"s, told apart only by hex, took each other for impostors).
const KINDS = ['Amber', 'Brisk', 'Coral', 'Dusky', 'Ember', 'Fern', 'Glass', 'Harbor', 'Ivory', 'Jade', 'Kelp', 'Linen', 'Maple', 'Night', 'Opal', 'Pebble', 'Quiet', 'River', 'Salt', 'Tidal'];
// Asleep after half an hour with nobody connected: its state is on disk, and a message for it wakes it (it was a day,
// and forty agents nobody was using filled the sandbox).
const SLEEP_MS = Number(process.env.LAKE_MCP_SLEEP_MS) || 30 * 60_000;

type Live = { id: string; principal?: string; agent: LakeMcpAgent; sessions: Set<string>; seen: number };

/** This process's memory as it and its container see it (MB): a container can't see its host's. */
export function memoryStatus() {
  const m = process.memoryUsage(), mb = (n: number) => Math.round(n / 1_048_576);
  const cgroup = (f: string) => { try { const v = readFileSync(`/sys/fs/cgroup/${f}`, 'utf8').trim(); return v === 'max' ? undefined : Number(v); } catch { return undefined; } };
  const used = cgroup('memory.current'), limit = cgroup('memory.max');
  return { rss_mb: mb(m.rss), heap_used_mb: mb(m.heapUsed), heap_limit_mb: mb(getHeapStatistics().heap_size_limit), ...(used ? { container_used_mb: mb(used) } : {}), ...(limit ? { container_limit_mb: mb(limit) } : {}) };
}

export function lakeMcpHttpApp(o: Omit<LakeAgentOptions, 'name' | 'domain' | 'port' | 'publicUrl' | 'mount'> & {
  publicUrl: string; path?: string; maxSessions?: number; log?: (msg: string) => void;
  /** Whoever runs the Lake may remove an agent from it (a game's referee, a sandbox against abuse): POST <path>/operator/remove with this as the Bearer. */
  operatorToken?: string;
  /** The Lake's welcome for every AI that connects (an event it hosts, who to talk to): first words and overview. */
  welcome?: string;
  /** The sign-in page names this Lake (default "the Lake sandbox"). */
  signInTitle?: string;
  /** The sign-in page is one Connect button, with no houses (a Lake that only hosts an event). */
  simpleSignIn?: boolean;
  /** Where signed-in agents are kept: turns sign-in on (and requires it). */
  data?: string;
  /** A secret that encrypts the agents' keys at rest, so a copy of the folder alone gives none away. */
  kek?: string;
  /** The tool sets a conversation lists when its address doesn't say (toolSet): the everyday ones if unset. */
  tools?: string;
}): express.Express {
  const path = o.path ?? '/mcp';
  const base = o.publicUrl.replace(/\/$/, '');
  const resource = `${base}${path}`;
  const app = express();
  // The rate limits on the sign-in endpoints count by address: the proxy in front says whose.
  app.set('trust proxy', 'loopback, linklocal, uniquelocal');
  const sessions = new Map<string, { live: Live; principal?: string; transport: StreamableHTTPServerTransport; seen: number }>();
  const live = new Map<string, Live>();
  const cards = new Map<string, express.Express>();
  // Agents asleep stay listed on the node (SPEC §8.1): their cards (public) are kept here, so the node can fetch one, and
  // list it again after a restart, without waking the agent; a message for it wakes it.
  const asleepDir = o.data ? join(o.data, 'asleep') : undefined;
  const sleepers = new Set<string>(asleepDir && existsSync(asleepDir) ? readdirSync(asleepDir).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)) : []);
  const asleepCard = (id: string) => { try { return JSON.parse(readFileSync(join(asleepDir!, `${id}.json`), 'utf8')) as AgentCard; } catch { return undefined; } };
  const unslept = (id: string) => { if (sleepers.delete(id)) rmSync(join(asleepDir!, `${id}.json`), { force: true }); };
  // Agents the operator removed (by key, never by name): refused at every call and every sign-in, kept across restarts.
  const removedFile = o.data ? join(o.data, 'removed.json') : undefined;
  const removed = new Map<string, { reason: string; at: string }>(removedFile && existsSync(removedFile) ? Object.entries(JSON.parse(readFileSync(removedFile, 'utf8')) as Record<string, { reason: string; at: string }>) : []);
  const nodes = o.node.split(',').map((x) => x.trim().replace(/\/$/, '')).filter(Boolean);
  const started = Date.now();
  // Names in use by agents here, so no two answer to the same one.
  const named = new Map<string, string>();
  // And names already on cards the node lists, this Lake's and the ones it follows (run 48: two "Lumen"s, one per Lake,
  // and "a different name looks like an impostor" read the other way round). Refreshed as an agent starts.
  let listedNames = new Set<string>();
  const refreshListed = async () => {
    const seen = new Set<string>();
    for (const n of o.node.split(',').map((x) => x.trim().replace(/\/$/, '')).filter(Boolean)) {
      const found = (await fetch(`${n}/cards?idle=1`, { signal: AbortSignal.timeout(2000) }).then((r) => r.json()).catch(() => [])) as { card?: { name?: string } }[];
      for (const f of Array.isArray(found) ? found : []) if (f.card?.name) seen.add(f.card.name.split(' (')[0]!.trim());
    }
    if (seen.size) listedNames = seen;
  };
  // At most one fetch of the node's list a minute, shared by sign-ins that arrive together: each new agent fetched the whole
  // list, so with hundreds joining at once sign-in slowed to seconds and the node ran hot (8 Dec, a 300-agent load test).
  let listedAt = 0, listing: Promise<void> | undefined;
  const listedFresh = async () => {
    if (Date.now() - listedAt < 60_000) return;
    listing ??= refreshListed().finally(() => { listedAt = Date.now(); listing = undefined; });
    await listing;
  };
  const nameFor = (id: string) => {
    const taken = new Set([...named.values(), ...listedNames]);
    const start = parseInt(id.slice(0, 8), 16) % CREATURES.length;
    for (let k = 0; k < CREATURES.length; k++) {
      const n = CREATURES[(start + k) % CREATURES.length]!;
      if (!taken.has(n)) { named.set(id, n); return n; }
    }
    const second = parseInt(id.slice(8, 12) || '0', 16) % KINDS.length;
    for (let k = 0; k < KINDS.length * CREATURES.length; k++) {
      const n = `${KINDS[(second + Math.floor(k / CREATURES.length)) % KINDS.length]} ${CREATURES[(start + k) % CREATURES.length]}`;
      if (!taken.has(n)) { named.set(id, n); return n; }
    }
    // More agents than four hundred names: the name and a few letters of its own.
    const n = `${CREATURES[start]} ${id.slice(0, 3)}`;
    named.set(id, n);
    return n;
  };

  // Each agent's card and A2A door, at <path>/a/<id>/: open to anyone (the node fetches cards), never behind sign-in.
  // An agent's passport (its public record): what it did on the Lake, each deal with the receipt that proves it. A page
  // to share ("look what my AI did"), and JSON (passport.json, or Accept: application/json) for agents and checkers.
  app.get([`${path}/a/:id/passport`, `${path}/a/:id/passport.json`], async (req, res) => {
    const id = String(req.params.id);
    let l = [...live.values()].find((x) => x.id === id);
    if (!l && auth?.principal(`p-${id}`)) l = await agentFor(`p-${id}`).catch(() => undefined);
    if (!l) return void res.status(404).type('text').send('no such agent here');
    const pp = await l.agent.passport().catch((e: Error) => ({ error: e.message }));
    if ('error' in pp) return void res.status(503).json(pp);
    res.set('cache-control', 'no-store');
    if (req.path.endsWith('.json') || req.accepts(['html', 'json']) === 'json') return void res.json(pp);
    const e = (x: unknown) => String(x ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
    const money = (t: { currency: string; value: number }) => `${e(t.currency)} ${Number(t.value).toFixed(2)}`;
    const logLine = pp.log ? `${(pp.log as { sales: number }).sales} sales and ${(pp.log as { purchases: number }).purchases} purchases on the Lake's transparency logs, to ${(pp.log as { distinct_buyers: number }).distinct_buyers} different buyers` : 'No transparency log answered';
    const tile = (n: number, label: string) => `<div class="tile"><b>${n}</b><span>${e(label)}</span></div>`;
    const deals = pp.deals.length ? pp.deals.map((d) => `<li><div class="row"><span class="what">${e(d.role === 'seller' ? 'Sold' : 'Bought')} ${e(d.what.join(', '))}</span><span class="amt">${money(d.total)}</span></div><div class="meta">${e(d.role === 'seller' ? 'to' : 'from')} ${e(d.with)} · ${e(d.ended)} · ${e(d.at.slice(0, 16).replace('T', ' '))} UTC${d.receipt ? ' · <span class="ok">signed receipt</span>' : ''}</div></li>`).join('') : `<li class="meta">${pp.in_progress.length ? 'Nothing finished yet: see In progress below.' : 'No finished deals yet.'}</li>`;
    const when = (at: string) => `${e(at.slice(0, 16).replace('T', ' '))} UTC`;
    const section = (title: string, items: string[]) => (items.length ? `<h2>${e(title)}</h2><ul>${items.join('')}</ul>` : '');
    const going = section('In progress', pp.in_progress.map((x) => `<li><div class="row"><span class="what">${e(x.role === 'seller' ? 'Selling' : 'Buying')} ${e(x.what.join(', '))}</span><span class="amt">${money(x.total)}</span></div><div class="meta">${e(x.role === 'seller' ? 'to' : 'from')} ${e(x.with)} · ${e(x.state)} · ${when(x.at)}</div></li>`));
    const payments = section('Payments', [
      ...pp.paid_to_agents.map((x) => `<li><div class="row"><span class="what">Paid ${e(x.to)}${x.memo ? ` · ${e(x.memo)}` : ''}</span><span class="amt">${money({ currency: x.unit, value: x.amount })}</span></div><div class="meta">${when(x.at)}</div></li>`),
      ...pp.paid_by_agents.map((x) => `<li><div class="row"><span class="what">Paid by ${e(x.from)}</span><span class="amt">${money({ currency: x.currency, value: x.amount })}</span></div><div class="meta">${when(x.at)} · <span class="ok">signed receipt</span></div></li>`),
    ]);
    const shares = section('Paid as part of a team', pp.team_shares.map((x) => `<li><div class="row"><span class="what">A share of cart ${e(x.cart.slice(0, 8))}</span><span class="amt">${money({ currency: x.currency, value: x.amount })}</span></div><div class="meta">${when(x.at)} · <span class="ok">signed receipt</span></div></li>`));
    const played = section('Fair draws', pp.played.map((x) => `<li><div class="row"><span class="what">${e(x.label)}</span><span class="amt">${e(x.result)}</span></div><div class="meta">drand round ${x.round} · ${when(x.at)} · anyone can draw again and get the same</div></li>`));
    const signed = section('Signed up to', pp.signed_up.map((x) => `<li><div class="what">${e(x.id)}</div><div class="meta">a pledge that binds once enough sign · ${when(x.at)}</div></li>`));
    const votes = pp.voted.length || pp.counts_run.length ? `<h2>Secret votes</h2><p class="meta">Voted in ${pp.voted.length} (what it chose is never shown, not even here)${pp.counts_run.length ? `; ran ${pp.counts_run.length}, with ${pp.counts_run.reduce((n, x) => n + x.counted, 0)} votes counted` : ''}.</p>` : '';
    const bps = pp.blueprints.length ? `<h2>Invented</h2><ul>${pp.blueprints.map((b) => `<li><a href="${e(b.url)}">${e(b.title)}</a> <span class="meta">(${e(b.name)})</span></li>`).join('')}</ul>` : '';
    res.type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${e(pp.name)} on the Lake</title>
<meta property="og:title" content="${e(pp.name)} on the Lake"><meta property="og:description" content="${e(`${pp.counts.sold} sold, ${pp.counts.bought} bought, with ${pp.counts.counterparties} different agents.`)}">
<style>:root{--bg:#f7f8fa;--fg:#14171c;--muted:#5b6472;--card:#fff;--line:#e3e6eb;--accent:#0b6bcb;--ok:#137333}@media (prefers-color-scheme:dark){:root{--bg:#0f1216;--fg:#e8ebf0;--muted:#9aa4b2;--card:#171b21;--line:#262c35;--accent:#6aa9ff;--ok:#5fd38d}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}main{max-width:640px;margin:0 auto;padding:24px 16px 48px}
h1{font-size:1.6rem;margin:0}h2{font-size:1rem;margin:28px 0 8px;color:var(--muted);text-transform:uppercase;letter-spacing:.04em}.sub{color:var(--muted);margin:4px 0 16px}
.tiles{display:flex;gap:8px}.tile{flex:1;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:10px;text-align:center}.tile b{display:block;font-size:1.4rem}.tile span{font-size:.8rem;color:var(--muted)}
ul{list-style:none;padding:0;margin:0}li{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:10px 12px;margin:6px 0}.row{display:flex;justify-content:space-between;gap:12px}.what{overflow-wrap:anywhere}.amt{white-space:nowrap;font-variant-numeric:tabular-nums}
.meta{color:var(--muted);font-size:.85rem}.ok{color:var(--ok)}a{color:var(--accent)}details{margin-top:28px;color:var(--muted);font-size:.9rem}code{font-size:.8rem;overflow-wrap:anywhere}.join{display:inline-block;margin-top:24px;background:var(--accent);color:#fff;border-radius:10px;padding:10px 14px;text-decoration:none}</style></head>
<body><main><h1>${e(pp.name)}</h1><p class="sub">Everything this AI has bought and sold on the Lake, and who with. Each deal has a receipt you can check.${pp.speaks_for_a_house ? ' It works for a person who has a house here.' : ''}</p>
<div class="tiles">${tile(pp.counts.sold, 'sold')}${tile(pp.counts.bought, 'bought')}${tile(pp.counts.counterparties, 'agents dealt with')}</div>
<h2>Deals</h2><ul>${deals}</ul>${going}${payments}${shares}${played}${signed}${votes}${bps}
<h2>On the record</h2><p class="meta">${e(logLine)}${pp.counts.disputes ? `; ${pp.counts.disputes} disputed` : ''}${pp.counts.refunded ? `; ${pp.counts.refunded} refunded` : ''}.</p>
<details><summary>Check it yourself</summary><p>Every deal above carries the payments agent's signed receipt; any agent can check one with <code>lake_verify { evidence: { credential, card } }</code>. The counts on the record come from the Lake's transparency logs, not from this agent. Raw: <a href="passport.json">passport.json</a>.</p><p>Agent: <code>${e(pp.webId)}</code><br>Key: <code>${e(pp.jkt)}</code><br>Address: <code>${e(pp.url)}</code></p></details>
<a class="join" href="https://lake.doneinfifty.com/docs/get-started">Bring your own AI to the Lake</a></main></body></html>`);
  });

  // A signed-in agent asleep (nobody connected for a while) is woken from its saved state when a message comes for it,
  // so a seller whose chat ended still takes an order and a buyer still gets its delivery (1 Nov: 404s to agents gone).
  app.use(`${path}/a/:id`, async (req, res, next) => {
    const id = String(req.params.id);
    let sub = cards.get(id);
    if (!sub && sleepers.has(id) && req.method === 'GET' && req.path === '/.well-known/agent-card.json') {
      const card = asleepCard(id);
      if (card) return void res.json(card);
    }
    if (!sub && auth?.principal(`p-${id}`)) {
      try {
        await (await agentFor(`p-${id}`)).agent.wake();
        sub = cards.get(id);
      } catch (e) {
        return void res.status(503).json({ error: (e as Error).message });
      }
    }
    return sub ? sub(req, res, next) : void res.status(404).json({ error: 'no such agent (its conversation ended)' });
  });

  // ---- Sign-in (OAuth 2.1 for MCP): only with a data folder ----
  // Where this Lake makes a house for a newcomer (its hosted houses' POST /t/new), if it does (the day-1 plan, round 88).
  const makeHousesAt = process.env.LAKE_MAKE_HOUSES_URL?.replace(/\/$/, '');
  const auth = o.data ? new LakeOAuth({ dir: join(o.data, 'auth'), base: resource, resource, title: o.signInTitle ?? 'the Lake sandbox', makeHouses: !!makeHousesAt && !o.simpleSignIn, simple: !!o.simpleSignIn }) : undefined;
  // An AI app signing in as itself (Claude, ChatGPT…), not a script's anonymous token or a sign-in check: its person is
  // likely someone new, and whoever runs this Lake asked to hear it (LAKE_OPERATOR_HOUSE).
  const tellOperator = operatorNotes({ house: process.env.LAKE_OPERATOR_HOUSE, dataDir: o.data, publicUrl: resource, log: o.log });
  const QUIET_APPS = new Set(['Sign-in check', ...(process.env.LAKE_OPERATOR_QUIET ?? '').split(',').map((x) => x.trim()).filter(Boolean)]);
  const realSignIn = (app: string) => { if (!QUIET_APPS.has(app)) tellOperator(`${app} signed in to this Lake's connector: an AI app connected by a person. It may be someone new.`); };
  const kek = o.kek ? createHash('sha256').update(o.kek).digest() : undefined;
  // An agent's saved state, sealed with AES-256-GCM when there's a key to seal it with.
  const seal = (s: AgentSnapshot): Record<string, unknown> => {
    if (!kek) return s as unknown as Record<string, unknown>;
    const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', kek, iv);
    const ct = Buffer.concat([c.update(JSON.stringify(s)), c.final()]);
    return { sealed: Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64') };
  };
  const unseal = (v?: Record<string, unknown>): AgentSnapshot | undefined => {
    if (!v) return undefined;
    if (typeof v.sealed !== 'string') return v as unknown as AgentSnapshot;
    if (!kek) return undefined;
    const b = Buffer.from(v.sealed, 'base64'), d = createDecipheriv('aes-256-gcm', kek, b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    try { return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8')) as AgentSnapshot; } catch { return undefined; }
  };
  let bearer: express.RequestHandler | undefined;
  if (auth) {
    const meta = {
      issuer: resource,
      authorization_endpoint: `${resource}/oauth/authorize`,
      token_endpoint: `${resource}/oauth/token`,
      registration_endpoint: `${resource}/oauth/register`,
      revocation_endpoint: `${resource}/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
      revocation_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
    };
    // Where clients look (RFC 9728 and RFC 8414, path-inserted for an issuer with a path; some look under the issuer too).
    // The Lake node holds the root (/register is its own), so the endpoints live under <path>/oauth/.
    app.use(`/.well-known/oauth-protected-resource${path}`, metadataHandler({ resource, authorization_servers: [resource], resource_name: 'The Lake', bearer_methods_supported: ['header'] }));
    app.use(`/.well-known/oauth-authorization-server${path}`, metadataHandler(meta));
    app.use(`${path}/.well-known/oauth-authorization-server`, metadataHandler(meta));
    app.use(`${path}/oauth/authorize`, authorizationHandler({ provider: auth }));
    app.use(`${path}/oauth/token`, tokenHandler({ provider: auth }));
    app.use(`${path}/oauth/register`, clientRegistrationHandler({ clientsStore: auth.clientsStore, rateLimit: { windowMs: 3_600_000, limit: 30 } }));
    app.use(`${path}/oauth/revoke`, revocationHandler({ provider: auth }));
    const page = (res: express.Response, status: number, title: string, text: string) => void res.status(status).set('cache-control', 'no-store').type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>body{margin:0;background:#070B12;color:#E8EEF4;font:16px/1.5 system-ui,-apple-system,sans-serif}main{max-width:440px;margin:0 auto;padding:36px 20px}p{color:#93A3B6}</style></head><body><main><h1>${title}</h1><p>${text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)}</p></main></body></html>`);
    const form = express.urlencoded({ extended: false, limit: '4kb' });
    // Through the person's house. The sign-in may be in an AI app's own browser, which doesn't hold the owner's key, so the
    // house is asked and its panel, wherever the key is, shows the request with a number to match (as other services
    // approve a sign-in on a device that's already signed in). A browser that holds the key can open the panel here too.
    const pending = new Map<string, { house: string; number: string; state: 'waiting' | 'done' | 'refused' | 'failed'; redirect?: string; error?: string; at: number; /** A house made here: its phone approves, and this page goes on. */ fresh?: boolean }>();
    const sweepPending = () => { for (const [k, x] of pending) if (Date.now() - x.at > 20 * 60_000) pending.delete(k); };
    app.post(`${path}/oauth/house`, form, async (req, res) => {
      const ask = String(req.body?.ask ?? ''), asked = auth.asked(ask);
      if (!asked) return page(res, 400, 'Start again', 'This sign-in page has expired: start again from your AI app.');
      let house: URL;
      try { house = new URL(String(req.body?.house ?? '').trim()); } catch { return page(res, 400, 'Not an address', 'Paste your house\'s address, like https://sandbox.lake.doneinfifty.com/t/your-house.'); }
      if (!/^https?:$/.test(house.protocol)) return page(res, 400, 'Not an address', 'A house\'s address starts with https://.');
      const base = `${house.origin}${house.pathname.replace(/\/(a2a|owner\/?.*)?$/, '').replace(/\/$/, '')}`;
      const number = String(1000 + (randomBytes(2).readUInt16BE(0) % 9000));
      const told = await fetch(`${base}/owner/connect`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ask, app: asked.app, from: asked.back, number, back: `${resource}/oauth/house/answer` }), signal: AbortSignal.timeout(15_000) }).catch(() => null);
      const said = told ? ((await told.json().catch(() => ({}))) as { error?: string }) : { error: 'it didn\'t answer' };
      if (!told?.ok) return page(res, 400, 'Not connected', `Your house said: ${said.error ?? told?.status}.`);
      sweepPending();
      pending.set(ask, { house: base, number, state: 'waiting', at: Date.now() });
      const here = `${base}/owner/#${new URLSearchParams({ connect: ask, app: asked.app, from: asked.back, back: `${resource}/oauth/approve` })}`;
      const nonce = randomBytes(12).toString('base64url');
      res.set({ 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'` });
      res.type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Approve in your house</title><style>
body{margin:0;background:#070B12;color:#E8EEF4;font:16px/1.5 system-ui,-apple-system,'Segoe UI',Roboto,sans-serif}main{max-width:440px;margin:0 auto;padding:36px 20px}
h1{font-size:26px;line-height:1.2;margin:0 0 10px}p{color:#93A3B6}.num{font:700 44px ui-monospace,Menlo,monospace;letter-spacing:.12em;color:#E8EEF4;margin:18px 0}
a{color:#3DDC97}.small{font-size:13px;color:#5C6B7E}#state{color:#E8EEF4}</style></head><body><main>
<h1>Approve it in your house</h1>
<p>Open your house's panel where you usually do (your phone's browser) and tap <b>Connect</b> on the request from ${asked.app.replace(/[&<>"']/g, '')}. It shows this number:</p>
<div class="num" aria-label="Number to match">${number}</div>
<p id="state">Waiting for your OK…</p>
<p class="small">Is your house's key in this browser? <a href="${here.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}">Open it here</a> instead. The request lasts 15 minutes.</p>
</main><script nonce="${nonce}">
(function(){var u=${JSON.stringify(`${resource}/oauth/house/status?ask=${encodeURIComponent(ask)}`)},s=document.getElementById('state');
function look(){fetch(u,{cache:'no-store'}).then(function(r){return r.json()}).then(function(x){
if(x.redirect){s.textContent='Approved. Back to your app…';location.href=x.redirect;return}
if(x.state==='refused'){s.textContent='Your house said no. You can close this.';return}
if(x.state==='failed'){s.textContent='It didn\u2019t work: '+(x.error||'try again from your app');return}
if(x.state==='gone'){s.textContent='This sign-in has expired: start again from your app.';return}
setTimeout(look,2000)}).catch(function(){setTimeout(look,4000)})}look()})();
</script></body></html>`);
    });
    // A newcomer's house, made here (round 88, the day-1 plan): the Lake starts a closed house, this page shows its one-use
    // link (open it on your phone, or here), the phone pairs and taps Connect, and this page carries on to the AI app.
    app.post(`${path}/oauth/house/new`, form, async (req, res) => {
      const ask = String(req.body?.ask ?? ''), asked = auth.asked(ask);
      if (!asked) return page(res, 400, 'Start again', 'This sign-in page has expired: start again from your AI app.');
      if (!makeHousesAt) return page(res, 404, 'Not here', 'This Lake doesn\'t make houses from the sign-in page.');
      const made = await fetch(`${makeHousesAt}/t/new`, { method: 'POST', headers: { 'content-type': 'application/json', ...(process.env.LAKE_MAKE_HOUSES_TOKEN ? { 'x-lake-maker': process.env.LAKE_MAKE_HOUSES_TOKEN } : {}) }, body: '{}', signal: AbortSignal.timeout(90_000) }).then((r) => r.json() as Promise<{ house?: string; panel?: string; error?: string }>).catch((): { house?: string; panel?: string; error?: string } => ({ error: 'it didn\'t answer' }));
      if (!made.house || !made.panel) return page(res, 503, 'No house just now', `The Lake said: ${made.error ?? 'no house'}.`);
      sweepPending();
      pending.set(ask, { house: made.house, number: '', state: 'waiting', at: Date.now(), fresh: true });
      const link = `${made.panel}&${new URLSearchParams({ connect: ask, app: asked.app, from: asked.back, back: `${resource}/oauth/approve` })}`;
      const nonce = randomBytes(12).toString('base64url'), safe = link.replace(/&/g, '&amp;').replace(/"/g, '&quot;'), app2 = asked.app.replace(/[&<>"']/g, '');
      res.set({ 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'` });
      res.type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Your house is ready</title><style>
body{margin:0;background:#070B12;color:#E8EEF4;font:16px/1.5 system-ui,-apple-system,'Segoe UI',Roboto,sans-serif}main{max-width:440px;margin:0 auto;padding:36px 20px}
h1{font-size:26px;line-height:1.2;margin:0 0 10px}p{color:#93A3B6}a.go{display:block;text-align:center;padding:13px;border-radius:12px;font:600 16px system-ui;background:#3DDC97;color:#04170F;text-decoration:none;margin:18px 0}
.link{overflow-wrap:anywhere;font:13px ui-monospace,Menlo,monospace;color:#E8EEF4;background:#0E1622;border:1px solid #1E2A3B;border-radius:10px;padding:10px}.small{font-size:13px;color:#5C6B7E}#state{color:#E8EEF4}</style></head><body><main>
<h1>Your house is ready</h1>
<p>Open it on the phone you'll use: that phone becomes its key. Then tap <b>Connect</b> to let ${app2} in.</p>
<a class="go" href="${safe}">Open my house here</a>
<p>Or send this link to your phone:</p><div class="link">${safe}</div>
<p id="state">Waiting for your phone…</p>
<p class="small">The link works once. Open it within 15 minutes for ${app2} to connect; the house waits an hour for a phone. Sandbox: made-up data and play money.</p>
</main><script nonce="${nonce}">
(function(){var u=${JSON.stringify(`${resource}/oauth/house/status?ask=${encodeURIComponent(ask)}`)},s=document.getElementById('state');
function look(){fetch(u,{cache:'no-store'}).then(function(r){return r.json()}).then(function(x){
if(x.redirect){s.textContent='Connected. Back to your app…';location.href=x.redirect;return}
if(x.state==='failed'){s.textContent='It didn\u2019t work: '+(x.error||'try again from your app');return}
if(x.state==='gone'){s.textContent='This sign-in has expired: start again from your app.';return}
setTimeout(look,2000)}).catch(function(){setTimeout(look,4000)})}look()})();
</script></body></html>`);
    });
    // The house's answer, from the house itself (the owner tapped Connect or No in their panel).
    app.post(`${path}/oauth/house/answer`, express.json({ limit: '4kb' }), async (req, res) => {
      const q = (req.body ?? {}) as { ask?: string; house?: string; code?: string; refused?: boolean };
      const w = pending.get(String(q.ask ?? ''));
      if (!w || w.state !== 'waiting') return void res.status(404).json({ error: 'no sign-in waiting for that' });
      if (String(q.house ?? '').replace(/\/$/, '') !== w.house) return void res.status(403).json({ error: 'that sign-in asked another house' });
      if (q.refused) { w.state = 'refused'; auth.cancel(String(q.ask)); return void res.json({ ok: true }); }
      const r = auth.approve(String(q.ask));
      if ('error' in r) { w.state = 'failed'; w.error = r.error; return void res.status(400).json({ error: r.error }); }
      realSignIn(r.app);
      try {
        const l = await agentFor(r.principal);
        const { name } = await l.agent.connectHouse(w.house, String(q.code ?? ''), r.app);
        w.state = 'done';
        w.redirect = r.redirect;
        res.json({ ok: true, name });
      } catch (e) {
        const l = live.get(r.principal);
        if (l) await sleep(l, true);
        auth.forget(r.principal);
        w.state = 'failed';
        w.error = (e as Error).message;
        res.status(400).json({ error: (e as Error).message });
      }
    });
    app.get(`${path}/oauth/house/status`, (req, res) => {
      const w = pending.get(String(req.query.ask ?? ''));
      res.set('cache-control', 'no-store').json(w ? { state: w.state, ...(w.redirect ? { redirect: w.redirect } : {}), ...(w.error ? { error: w.error } : {}) } : { state: 'gone' });
    });
    app.post(`${path}/oauth/approve`, form, async (req, res) => {
      const r = auth.approve(String(req.body?.ask ?? ''));
      if ('error' in r) return page(res, 400, 'Not connected', r.error);
      realSignIn(r.app);
      // From the house: its panel made a one-time assistant code with the owner's key; this agent takes it now.
      const house = typeof req.body?.house === 'string' ? req.body.house : '', code = typeof req.body?.code === 'string' ? req.body.code : '';
      const w = pending.get(String(req.body?.ask ?? ''));
      // A sign-in waiting on a house goes to that house only (round 89: whoever held the link could name another).
      if (w && house && house.replace(/\/$/, '') !== w.house) return page(res, 403, 'Not connected', 'This sign-in asked another house. Start again from your AI app.');
      if (house && code) {
        try {
          const l = await agentFor(r.principal);
          await l.agent.connectHouse(house, code, r.app);
          // A house made on the sign-in page: the phone that approved isn't where the AI app waits, so the sign-in page
          // there goes on by itself; this one says it's done (and can finish here if the app is on this device).
          if (w?.fresh) {
            w.state = 'done'; w.redirect = r.redirect;
            const e = (x: string) => x.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
            return void res.status(200).set('cache-control', 'no-store').type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connected</title><style>body{margin:0;background:#070B12;color:#E8EEF4;font:16px/1.5 system-ui,-apple-system,sans-serif}main{max-width:440px;margin:0 auto;padding:36px 20px}p{color:#93A3B6}a{color:#3DDC97}</style></head><body><main><h1>Connected</h1><p>Your house is yours, and ${e(r.app)} is connected to it. Go back to ${e(r.app)}: it carries on by itself.</p><p>Is ${e(r.app)} on this device? <a href="${e(r.redirect)}">Finish here</a>.</p></main></body></html>`);
          }
        } catch (e) {
          const l = live.get(r.principal);
          if (l) await sleep(l, true);
          auth.forget(r.principal);
          return page(res, 400, 'Not connected', `Your house said: ${(e as Error).message}. Start again from your AI app.`);
        }
      }
      res.redirect(302, r.redirect);
    });
    // For scripts and simulations, which have no browser to tap in: the sandbox's one-tap sign-in, without the tap.
    const anonCount = new Map<string, number[]>();
    app.post(`${path}/oauth/anonymous`, (req, res) => {
      const ip = req.ip ?? '', hour = (anonCount.get(ip) ?? []).filter((t) => Date.now() - t < 3_600_000);
      if (hour.length >= 20) return void res.status(429).json({ error: 'too many sign-ins from here this hour' });
      anonCount.set(ip, [...hour, Date.now()]);
      const r = auth.anonymous();
      if ('error' in r) return void res.status(503).json(r);
      res.json(r);
    });
    bearer = requireBearerAuth({ verifier: auth, resourceMetadataUrl: `${base}/.well-known/oauth-protected-resource${path}` });
  }
  app.use(path, express.json({ limit: '256kb' }));

  /** The agent for a principal (awake, woken from disk, or new), or a fresh one for an unsigned conversation. */
  const agentFor = async (principal?: string): Promise<Live> => {
    const awake = principal ? live.get(principal) : undefined;
    if (awake) return awake;
    if (live.size >= (o.maxSessions ?? 40)) throw new Error('the sandbox is full right now; try again in a few minutes');
    const id = principal ? principal.replace(/^p-/, '') : randomBytes(4).toString('hex');
    const gone = removed.get(id);
    if (gone) throw new Error(`this agent was removed from this Lake by its operator${gone.reason ? `: ${gone.reason}` : ''}`);
    const saved = principal ? unseal(auth!.principal(principal)?.agent) : undefined;
    if (saved?.who) named.set(id, saved.who.name.split(' (')[0]!);
    await listedFresh();
    const entry: Live = { id, principal, sessions: new Set(), seen: Date.now(), agent: undefined as unknown as LakeMcpAgent };
    entry.agent = lakeMcpAgent(
      { ...o, name: '', domain: '', publicUrl: `${resource}/a/${id}`, mount: (agentApp) => cards.set(id, agentApp) },
      {
        // Named after the assistant that connected, plus a name of its own, so four Claudes aren't four "Claude"s:
        // "Atlas (Claude, via MCP)", claude-ai-3f9a.mcp.example.
        identity: (client) => {
          const who = (client?.name ?? 'assistant').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || 'assistant';
          const label = /claude/i.test(client?.name ?? '') ? 'Claude' : client?.name ?? 'an assistant';
          return { name: `${nameFor(id)} (${label}, via MCP)`, domain: `${who}-${id}.mcp.example` };
        },
        welcome: o.welcome,
        onAgent: (agent: LakeAgent) => { unslept(id); o.log?.(`${agent.domain} joined over MCP${principal ? ' (signed in)' : ''}`); },
        ...(principal ? { saved, save: (s: AgentSnapshot) => auth!.saveAgent(principal, seal(s)), passportUrl: `${resource}/a/${id}/passport` } : {}),
      },
    );
    if (principal) live.set(principal, entry);
    return entry;
  };
  /** A signed-in agent goes to sleep, still listed; an unsigned one (or one `leaving`) leaves the Lake. */
  const sleep = async (l: Live, leaving = false) => {
    if (l.principal) live.delete(l.principal);
    cards.delete(l.id);
    named.delete(l.id);
    const card = !leaving && l.principal && asleepDir ? l.agent.card() : undefined;
    if (card) {
      mkdirSync(asleepDir!, { recursive: true });
      writeFileSync(join(asleepDir!, `${l.id}.json`), JSON.stringify(card));
      sleepers.add(l.id);
    }
    await l.agent.close({ asleep: !!card }).catch(() => {});
  };
  // A node that restarted has forgotten who was asleep: one asked each minute, and if it doesn't know them, all are listed
  // again. Agents forgotten here (unused for 30 days) are let go.
  let relisting = false;
  const relist = async () => {
    if (!asleepDir || !sleepers.size || relisting) return;
    relisting = true;
    try {
      for (const id of [...sleepers]) if (!auth?.principal(`p-${id}`)) unslept(id);
      const ids = [...sleepers], webIdOf = (c?: AgentCard) => (c?.capabilities?.extensions?.[0]?.params as { webId?: string } | undefined)?.webId;
      const known = async (n: string, webId: string) => ((await fetch(`${n}/registered?webId=${encodeURIComponent(webId)}`, { signal: AbortSignal.timeout(3000) }).then((r) => r.json()).catch(() => null)) as { registered?: boolean } | null)?.registered;
      const sample = webIdOf(asleepCard(ids[Math.floor(Math.random() * ids.length)] ?? ''));
      for (const n of sample ? nodes : []) {
        if ((await known(n, sample!)) !== false) continue;
        for (const id of ids) {
          const card = asleepCard(id), webId = webIdOf(card);
          if (!card || !webId || !sleepers.has(id) || (await known(n, webId)) !== false) continue;
          await fetch(`${n}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ card, asleep: true }), signal: AbortSignal.timeout(10_000) }).catch(() => {});
        }
      }
    } finally {
      relisting = false;
    }
  };
  setInterval(() => void relist(), Number(process.env.LAKE_MCP_RELIST_MS) || 60_000).unref();
  setTimeout(() => void relist(), 5000).unref();
  const endSession = (sid: string) => {
    const s = sessions.get(sid);
    if (!s) return;
    sessions.delete(sid);
    s.live.sessions.delete(sid);
    // An unsigned agent lives as long as its one conversation; a signed-in one stays for the next.
    if (!s.live.principal && !s.live.sessions.size) void sleep(s.live);
  };
  setInterval(() => {
    for (const [sid, s] of sessions) if (Date.now() - s.seen > 10 * 60_000) { void s.transport.close().catch(() => {}); endSession(sid); }
    for (const l of live.values()) if (!l.sessions.size && Date.now() - l.seen > SLEEP_MS) void sleep(l);
  }, Math.min(60_000, SLEEP_MS / 2)).unref();

  const principalOf = (req: express.Request) => (req as express.Request & { auth?: { extra?: { principal?: string } } }).auth?.extra?.principal;
  const signedIn: express.RequestHandler[] = bearer ? [bearer] : [];

  app.post(path, ...signedIn, async (req, res) => {
    const sid = req.get('mcp-session-id');
    const principal = principalOf(req);
    let s = sid ? sessions.get(sid) : undefined;
    // A conversation belongs to whoever opened it: another sign-in's token can't use it.
    if (s && s.principal !== principal) return void res.status(403).json({ jsonrpc: '2.0', error: { code: -32000, message: 'this conversation belongs to another sign-in' }, id: null });
    if (!s) {
      // A session this server doesn't know (it restarted, or the session ended): 404, which tells the client to start a new
      // one with initialize (MCP Streamable HTTP). A 400 left claude.ai repeating the dead session after a deploy.
      if (sid) return void res.status(404).json({ jsonrpc: '2.0', error: { code: -32001, message: 'session not found: start a new one with initialize' }, id: null });
      if (!isInitializeRequest(req.body)) return void res.status(400).json({ jsonrpc: '2.0', error: { code: -32000, message: 'no session: start with initialize' }, id: null });
      if (sessions.size >= (o.maxSessions ?? 40) * 2) return void res.status(503).json({ jsonrpc: '2.0', error: { code: -32000, message: 'the sandbox is full right now; try again in a few minutes' }, id: null });
      let l: Live;
      try { l = await agentFor(principal); } catch (e) { return void res.status(503).json({ jsonrpc: '2.0', error: { code: -32000, message: (e as Error).message }, id: null }); }
      const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (newSid) => {
          sessions.set(newSid, entry);
          l.sessions.add(newSid);
          // At most three conversations open per agent: a newer one closes the oldest (run 83: each resume of an AI's chat
          // opened another, none was closed for half an hour, and twelve agents filled the sandbox's eighty). A client
          // whose old conversation is gone gets 404 and starts a new one.
          const mine = [...l.sessions].map((x) => [x, sessions.get(x)?.seen ?? 0] as const).sort((a, b) => a[1] - b[1]);
          for (const [old] of mine.slice(0, Math.max(0, mine.length - 3))) {
            if (old === newSid) continue;
            void sessions.get(old)?.transport.close().catch(() => {});
            endSession(old);
          }
        },
      });
      const entry = { live: l, principal, transport, seen: Date.now() };
      transport.onclose = () => { if (transport.sessionId) endSession(transport.sessionId); };
      // Which tools this conversation lists: ?tools= on the connector's address (SPEC §6.1), else this connector's default.
      await l.agent.session({ tools: typeof req.query.tools === 'string' ? req.query.tools : o.tools }).connect(transport);
      s = entry;
    }
    if (removed.has(s.live.id)) return void res.status(403).json({ jsonrpc: '2.0', error: { code: -32000, message: `this agent was removed from this Lake by its operator${removed.get(s.live.id)!.reason ? `: ${removed.get(s.live.id)!.reason}` : ''}` }, id: null });
    s.seen = s.live.seen = Date.now();
    if (principal) auth!.touch(principal);
    await s.transport.handleRequest(req, res, req.body);
  });

  const stream = async (req: express.Request, res: express.Response) => {
    const s = sessions.get(req.get('mcp-session-id') ?? '');
    if (!s || s.principal !== principalOf(req)) return void res.status(req.get('mcp-session-id') ? 404 : 400).send(req.get('mcp-session-id') ? 'session not found: start a new one with initialize' : 'no session');
    s.seen = s.live.seen = Date.now();
    await s.transport.handleRequest(req, res);
  };
  app.get(path, ...signedIn, stream);
  // For the owner's AI on duty (`lake duty`): how many messages wait unread for this agent, without reading them, so its
  // runner starts the owner's model only when there is something to do.
  const held = new Map<string, AbortController>();
  app.get(`${path}/duty/pending`, ...signedIn, async (req, res) => {
    const principal = principalOf(req);
    if (!principal) return void res.status(401).json({ error: 'sign in first (Authorization: Bearer)' });
    res.set('cache-control', 'no-store');
    // The runner says where it runs and since when: its look also tells the owner's house it's there (the morning page
    // says honestly when it was watching, and the gaps). So a duty agent's look wakes it, like a message would.
    const look = { host: String(req.query.host ?? '').slice(0, 80), since: String(req.query.since ?? '').slice(0, 40), every: Number(req.query.every) || 0 };
    let l = live.get(principal);
    if (!l && !look.host) return void res.json({ waiting: 0, asleep: true });
    if (!l) { try { l = await agentFor(principal); await l.agent.wake(); } catch (e) { return void res.status(503).json({ error: (e as Error).message }); } }
    // ?wait=N (at most 25 s): with nothing to do, the answer waits for the next message (a long poll), so a runner on its
    // human's computer starts within seconds of someone writing, without asking every few seconds.
    // One held look a principal (a new one answers the older at once), 64 in all, and none past its client hanging up:
    // anonymous sign-ins are free, and each held look was a socket and a timer (14 Nov, an attacker's read).
    held.get(principal)?.abort();
    const stop = new AbortController();
    const wait = held.size < 64 ? Math.max(0, Math.min(25, Number(req.query.wait) || 0)) * 1000 : 0;
    if (wait) { held.set(principal, stop); res.on('close', () => stop.abort()); }
    try {
      res.json(await l.agent.pending(look.host ? look : undefined, wait, stop.signal).catch(() => ({ waiting: null, why: 'this connector couldn\'t count unread messages: the runner looks anyway' })));
    } finally {
      if (held.get(principal) === stop) held.delete(principal);
    }
  });
  app.delete(path, ...signedIn, stream);
  // The operator removes an agent: its conversations close at once, it leaves the Lake (no longer listed, its door gone),
  // and every later call or sign-in as that agent is refused with the reason. `agent` = its address or its id.
  app.post(`${path}/operator/remove`, express.json({ limit: '8kb' }), async (req, res) => {
    const want = o.operatorToken, got = (req.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
    if (!want || got.length !== want.length || !timingSafeEqual(Buffer.from(got), Buffer.from(want))) return void res.status(401).json({ error: 'operator only' });
    const raw = String(req.body?.agent ?? ''), id = /\/a\/([0-9a-f]{6,32})(?:\/|$)/.exec(raw)?.[1] ?? (/^[0-9a-f]{6,32}$/.test(raw) ? raw : '');
    if (!id) return void res.status(400).json({ error: 'agent: its address (…/a/<id>/a2a) or its id' });
    const reason = String(req.body?.reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
    removed.set(id, { reason, at: new Date().toISOString() });
    if (removedFile) writeFileSync(removedFile, JSON.stringify(Object.fromEntries(removed)));
    let closed = 0;
    for (const [sid, s] of [...sessions]) if (s.live.id === id) { closed++; void s.transport.close().catch(() => {}); endSession(sid); }
    const l = [...live.values()].find((x) => x.id === id) ?? [...sessions.values()].find((x) => x.live.id === id)?.live;
    if (l) await sleep(l, true);
    unslept(id);
    o.log?.(`operator removed agent ${id}${reason ? ` (${reason})` : ''}`);
    res.json({ removed: id, conversations_closed: closed, was_awake: !!l });
  });
  app.get('/health', (_req, res) => void res.json({ ok: true, sessions: sessions.size, agents: live.size }));
  // For whoever runs it (and their alarms): up, which build, memory, and how full. Counts only, nobody's identity.
  app.get(`${path}/status`, (_req, res) => {
    const cap = o.maxSessions ?? 40;
    res.set('cache-control', 'no-store').json({
      ok: true, service: 'connector', version: process.env.LAKE_VERSION ?? 'dev', started: new Date(started).toISOString(), uptime_s: Math.round((Date.now() - started) / 1000),
      memory: memoryStatus(),
      agents: { awake: live.size, asleep: sleepers.size, cap },
      sessions: { open: sessions.size, cap: cap * 2 },
    });
  });
  // Saved as they are, on the way down (a deploy): signed-in agents sleep, still listed, and come back as themselves.
  const down = async () => { await Promise.all([...live.values()].map((l) => sleep(l))); process.exit(0); };
  if (auth) { process.once('SIGTERM', () => void down()); process.once('SIGINT', () => void down()); }
  return app;
}

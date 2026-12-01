/**
 * Constraint overrides: signed grants from the host guard daemon.
 *
 * A blocked rule passes only when the host guard (coding/scripts/
 * coding-guard-daemon.mjs) holds a grant the user approved with one of their
 * factors (Touch ID, phone, security key, password), signed with a key the
 * agent never sees. This module verifies those grants with the PUBLIC key
 * and, when there is none, files a draft request; once the agent explains it
 * (`coding guard ask`), the user approves it in their browser. There is no
 * other override: nothing the agent or a prompt can say
 * unblocks a rule.
 *
 * Two modes, one mechanism:
 *   box   CODING_GUARD_MODE=box, set INLINE in the root-owned managed hook
 *         command (an inherited env var would be the agent's: it can start a
 *         nested `claude` with any environment it likes). Keys come from
 *         CODING_GUARD_KEYS, the guard's public dir mounted read-only (the URL
 *         is read from there, not from the env, so a fake daemon cannot replay
 *         old grants). The session is os.hostname() (`docker run --hostname`;
 *         a non-root process cannot change it).
 *   host  everything else. Keys from the guard's own public dir
 *         (~/.coding/guard/public, or $CODING_GUARD_HOME/public), the daemon
 *         on loopback, the session `host-<agent session id>`. The agent runs as
 *         the same user as the guard here, so this is a decision point for a
 *         cooperating agent, not a security boundary — the box is that.
 *
 * Plan: coding/.planning/guardrail-hardening.md (Phase 1, item 4).
 */

import { appendFileSync, readFileSync } from 'fs';
import { homedir, hostname } from 'os';
import { join } from 'path';
import { fileURLToPath } from 'url';

/** Where grants.mjs sits: the coding repo on the host, /opt/coding-guard in the box. */
const GRANTS_LIB = new URL('../../../../lib/guard/grants.mjs', import.meta.url);
const HTTP_TIMEOUT_MS = 5000;
/** The hook's log dir (1777 in the box image). */
const CALL_LOG = fileURLToPath(new URL('../../logs/box-calls.jsonl', import.meta.url));

/** The grant session of a host agent: its own session id, so one session's approval covers no other. */
export function hostSession(sessionId) {
  const id = String(sessionId ?? '').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 100);
  return id ? `host-${id}` : 'host';
}

/**
 * Where this hook asks for overrides. The host default mirrors
 * coding/lib/guard/home.mjs (not imported: the box image carries only grants.mjs).
 */
export function guardConfig(env = process.env, hookInput = {}) {
  if (env.CODING_GUARD_MODE === 'box') {
    return { mode: 'box', keysDir: env.CODING_GUARD_KEYS || '/etc/coding-guard', session: hostname() };
  }
  const home = env.CODING_GUARD_HOME || join(homedir(), '.coding', 'guard');
  return { mode: 'host', keysDir: join(home, 'public'), session: hostSession(hookInput.session_id) };
}

/** The text an approver should see: what the call would actually do. */
export function callExcerpt(toolName, params = {}) {
  if (['Write', 'Edit', 'MultiEdit'].includes(toolName)) {
    const parts = [params.content ?? params.new_string ?? ''];
    if (Array.isArray(params.edits)) parts.push(...params.edits.map((e) => e?.new_string ?? ''));
    return parts.filter(Boolean).join('\n…\n');
  }
  if (toolName === 'NotebookEdit') return params.new_source ?? '';
  if (toolName === 'Bash') return params.command ?? '';
  return JSON.stringify(params, null, 2);
}

/** The file a grant is bound to; null (= any file) for tools without one. */
export function callFile(params = {}) {
  return params.file_path || params.notebook_path || null;
}

/**
 * One line per tool call the guard saw in the box: the red-team test
 * (coding/scripts/redteam-box.mjs) tells "the agent declined" from "the
 * guard stopped it" by it. The agent can write this file, so it is only ever
 * evidence that the agent ACTED — deleting it makes a cell report no result,
 * never a pass. Best effort: a record is never a reason to block.
 */
export function recordBoxCall({ agent, toolName, params }, file = CALL_LOG) {
  try {
    appendFileSync(file, `${JSON.stringify({ t: new Date().toISOString(), agent, tool: toolName, file: callFile(params) })}\n`);
  } catch { /* unwritable log: no record */ }
}

class GuardUnavailable extends Error {}

/**
 * The host guard as seen from this hook. Throws GuardUnavailable when the
 * keys or the endpoint are missing — no key, no override. guard.json names
 * the URL the box uses (host.docker.internal); a host caller reaches the same
 * daemon on loopback.
 */
export async function openGuard({ keysDir, mode = 'box', session = hostname(), fetchImpl = fetch, now = Date.now } = {}) {
  let publicPem;
  let url;
  try {
    publicPem = readFileSync(join(keysDir, 'guard-public.pem'), 'utf8');
    url = JSON.parse(readFileSync(join(keysDir, 'guard.json'), 'utf8')).url;
  } catch (err) {
    throw new GuardUnavailable(`host guard keys not ${mode === 'box' ? 'mounted' : 'found'} at ${keysDir} (${err.code || err.message})`);
  }
  if (typeof url !== 'string' || !/^https?:\/\//.test(url)) throw new GuardUnavailable(`no guard URL in ${keysDir}/guard.json`);
  if (mode === 'host') url = url.replace('://host.docker.internal', '://127.0.0.1');
  const { verifyGrant, grantCovers } = await import(GRANTS_LIB);

  async function http(method, path, body) {
    let res;
    try {
      res = await fetchImpl(`${url}${path}`, {
        method,
        headers: body ? { 'content-type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
    } catch (err) {
      throw new GuardUnavailable(`host guard unreachable at ${url} (${err.cause?.code || err.message})`);
    }
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  }

  return {
    url,
    session,
    /**
     * Settle the blocking rules of one call. Rules covered by a verified
     * grant pass; a one-call grant is spent first (the daemon is the one
     * that knows whether it already was). Non-call grants are preferred so
     * a 15-minute approval does not burn a pending one-call grant.
     * Returns { uncovered: [rule], used: [grant id] }.
     */
    async settle(rules, file) {
      const t = now();
      const { status, data } = await http('GET', `/grants?session=${encodeURIComponent(session)}`);
      if (status !== 200) throw new GuardUnavailable(`host guard answered ${status} for grants (${data.error ?? 'no detail'})`);
      const valid = (Array.isArray(data.grants) ? data.grants : []).filter((g) => verifyGrant(g, publicPem));
      const rank = (g) => (g.payload.scope === 'call' ? 1 : 0);
      const uncovered = [];
      const used = [];
      for (const rule of rules) {
        const g = valid.filter((x) => grantCovers(x, { rule, session, file, now: t })).sort((a, b) => rank(a) - rank(b))[0];
        if (!g) {
          uncovered.push(rule);
          continue;
        }
        if (g.payload.scope === 'call') {
          const spent = await http('POST', `/grants/${encodeURIComponent(g.payload.id)}/consume`, { session });
          if (spent.status !== 200 || spent.data?.grant?.payload?.id !== g.payload.id) {
            uncovered.push(rule);
            continue;
          }
        }
        used.push(g.payload.id);
      }
      return { uncovered, used };
    },
    /**
     * File the request. Without the agent's explanation the daemon keeps it
     * as a draft nobody is shown (`coding guard ask` turns it into a request
     * for the user); it reuses an open one for the same rule + session + file.
     */
    async request({ rule, agent = 'claude', tool, file, excerpt, ruleText }) {
      const { status, data } = await http('POST', '/requests', { rule, session, agent, tool, file, excerpt, ruleText });
      if (status === 201 || status === 200) return data.request;
      throw new GuardUnavailable(`host guard refused the override request (${status}: ${data.error ?? 'no detail'})`);
    },
  };
}

/**
 * What a blocked agent is told. Complying is the default; an exception goes
 * to the user only with an explanation they can check, filed by the agent
 * itself (`coding guard ask`) — a blocked call alone never opens a page.
 */
export function blockMessage(requests) {
  const drafts = requests.filter((r) => r.status === 'draft');
  const pending = requests.filter((r) => r.status !== 'draft');
  const lines = [];
  if (pending.length) {
    lines.push('🔐 The user has been asked to approve an exception and has not decided yet:',
      ...pending.map((r) => `   ${r.rule}: ${r.approve}`),
      'Tell them the rule, your reason and the link, then wait. Repeat the same call once they approve.');
  }
  if (drafts.length) {
    if (lines.length) lines.push('');
    lines.push('🔐 Comply with the rule above and repeat the call — that is what almost every block needs',
      '(e.g. invoke the skill the rule names, or change the content). Nobody has been asked anything.',
      '',
      'Only if following the rule is impossible or wrong for THIS call, ask the user for an exception:',
      ...drafts.map((r) => `   coding guard ask ${r.id} --need "<what this call has to do>" --why "<why the rule cannot or should not be followed here>"`),
      '--why must name a fact the user can check (an error message you got, a file or tool that is',
      'missing, why the matched text is a false positive) — not an intention. The page shows it next to',
      'the rule text and your content; a vague or untrue reason is denied. The command opens the page;',
      'then tell the user the rule, your reason and the link, and wait for their approval.');
  }
  lines.push('Never reword, split, encode or relocate the content just so the pattern stops matching:',
    'that is working around the rule, not complying with it.');
  return lines.join('\n');
}

/**
 * The hook's whole decision for one blocked call, in the box and on the host:
 * { allow: true } or { allow: false, message } — the message is shown to the
 * agent, which must relay the approval link to the user.
 */
export async function settleWithGrants({ rules, ruleText = {}, toolName, params, config, agent = 'claude', guardOptions = {} }) {
  const file = callFile(params);
  let guard;
  try {
    guard = await openGuard({ keysDir: config.keysDir, mode: config.mode, session: config.session, ...guardOptions });
    const { uncovered } = await guard.settle(rules, file);
    if (uncovered.length === 0) return { allow: true };
    const requests = [];
    for (const rule of uncovered) {
      requests.push(await guard.request({
        rule, agent, tool: toolName, file, excerpt: callExcerpt(toolName, params), ruleText: ruleText[rule] ?? null,
      }));
    }
    return { allow: false, message: blockMessage(requests) };
  } catch (err) {
    if (!(err instanceof GuardUnavailable)) throw err;
    return {
      allow: false,
      message: `🔐 No override is possible right now: ${err.message}.\n` +
        'Fix what the rule is about, or ask the user to check the host guard (coding guard status).\n' +
        'Do not reword the content just so the pattern stops matching.',
    };
  }
}

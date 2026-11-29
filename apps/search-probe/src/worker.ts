const EMBEDDING_ENDPOINT = "https://dowser.rpgm.tools/v1/embeddings";
const EMBEDDING_MODEL = "embeddinggemma-2";
const EMBEDDING_DIMENSIONS = 768;
const QUERY_PREFIX = "task: search result | query: ";
const PROBE_QUERY = "search outage probe";
const CRESSET_EVENTS_URL = "https://cresset.rpgm.tools/v1/events";
const REQUEST_TIMEOUT_MS = 10_000;
const EVIDENCE_LIMIT = 1_000;
const RETRY_DELAYS_MS = [5_000, 15_000];

// The 5-minute run sends cheap requests that reach the Cogitator gateway but
// load no model. The three-times-a-day run asks for one real embedding, which
// makes Cogitator load embeddinggemma-2 and can evict other models on a host.
const EMBED_CRON = "23 1,9,17 * * *";
const TUNNEL_SAMPLES = 5;

// Runs in a row before an event opens, and clean runs in a row before it
// closes. The daily embedding check runs rarely, so it opens sooner.
const OPEN_AFTER: Record<string, number> = { tunnel: 3, embedding: 2, route: 3 };
const CLOSE_AFTER = 2;
const STATE_PREFIX = "probe-state:";

const SITES = [
  { host: "blog.rpgm.tools", name: "Blog" },
  { host: "releases.rpgm.tools", name: "The Ledger" },
] as const;

type Site = (typeof SITES)[number];
type Level = "ok" | "degraded" | "down";

interface CheckResult {
  level: Level;
  detail: string;
}

interface State {
  bad: number;
  good: number;
  open: Exclude<Level, "ok"> | null;
}

interface Notice {
  host: string;
  className: string;
  severity: "warning" | "info";
  title: string;
  description: string;
  nextStep: string;
  reproduce: string;
  evidence: string;
  related: { label: string; url: string }[];
}

const EMPTY_STATE: State = { bad: 0, good: 0, open: null };

function describeError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

function hasVector(value: unknown): boolean {
  if (typeof value !== "object" || value === null || !("data" in value) || !Array.isArray(value.data)) return false;
  const first: unknown = value.data[0];
  if (typeof first !== "object" || first === null || !("embedding" in first)) return false;
  const vector = first.embedding;
  return Array.isArray(vector) && vector.length === EMBEDDING_DIMENSIONS && vector.every((entry) => typeof entry === "number" && Number.isFinite(entry));
}

function accessHeaders(env: Env): Record<string, string> {
  return {
    "CF-Access-Client-Id": env.PRESS_SEARCH_ACCESS_ID,
    "CF-Access-Client-Secret": env.PRESS_SEARCH_ACCESS_SECRET,
    Authorization: `Bearer ${env.COGITATOR_EMBED_KEY}`,
  };
}

// One GET to the embeddings route. The gateway answers a bad request without
// loading a model, so a 400 or 405 proves the tunnel and the origin behind it
// are up. A 5xx means a connector has no working origin, which is what a host
// that stopped Cogitator for a game looks like. 401, 403, and 404 mean the key
// or the Access token no longer works.
async function tunnelSample(env: Env): Promise<{ ok: boolean; detail: string }> {
  try {
    const response = await fetch(EMBEDDING_ENDPOINT, {
      method: "GET",
      headers: accessHeaders(env),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const reachable = response.status < 500 && ![401, 403, 404].includes(response.status);
    return { ok: reachable, detail: String(response.status) };
  } catch (error) {
    return { ok: false, detail: describeError(error) };
  }
}

async function checkTunnel(env: Env): Promise<CheckResult> {
  const samples = await Promise.all(Array.from({ length: TUNNEL_SAMPLES }, () => tunnelSample(env)));
  const failed = samples.filter((sample) => !sample.ok);
  if (failed.length === 0) return { level: "ok", detail: "ok" };
  const statuses = [...new Set(failed.map((sample) => sample.detail))].join(", ");
  return {
    level: failed.length === samples.length ? "down" : "degraded",
    detail: `${failed.length} of ${samples.length} requests to dowser failed (${statuses})`,
  };
}

// Asks Cogitator for one embedding the way the site Workers do. Their own
// reads are mostly answered from KV, so this is the check that notices the
// model failing to load.
async function checkEmbedding(env: Env): Promise<CheckResult> {
  let result = await checkEmbeddingOnce(env);
  for (const delay of RETRY_DELAYS_MS) {
    if (result.level === "ok") break;
    await new Promise((resolve) => setTimeout(resolve, delay));
    result = await checkEmbeddingOnce(env);
  }
  return result;
}

async function checkEmbeddingOnce(env: Env): Promise<CheckResult> {
  try {
    const response = await fetch(EMBEDDING_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...accessHeaders(env) },
      body: JSON.stringify({ model: EMBEDDING_MODEL, input: `${QUERY_PREFIX}${PROBE_QUERY}` }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.status !== 200) return { level: "down", detail: `Cogitator answered ${response.status} to an embedding request` };
    const body: unknown = await response.json();
    return hasVector(body) ? { level: "ok", detail: "ok" } : { level: "down", detail: "Cogitator answered 200 with a malformed embedding" };
  } catch (error) {
    return { level: "down", detail: `Cogitator embedding request failed: ${describeError(error)}` };
  }
}

// The probe query is stored after its first answer, so this mostly exercises
// the Worker and its KV read, not Cogitator.
async function checkSiteRoute(site: Site): Promise<CheckResult> {
  try {
    const response = await fetch(`https://${site.host}/api/search-embedding`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: PROBE_QUERY }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    return response.status === 200
      ? { level: "ok", detail: "ok" }
      : { level: "down", detail: `${site.host}/api/search-embedding answered ${response.status}` };
  } catch (error) {
    return { level: "down", detail: `${site.host}/api/search-embedding request failed: ${describeError(error)}` };
  }
}

async function readState(env: Env, name: string): Promise<State> {
  try {
    const stored: unknown = await env.SEARCH_EMBEDDING_CACHE.get(`${STATE_PREFIX}${name}`, "json");
    if (typeof stored !== "object" || stored === null) return { ...EMPTY_STATE };
    const { bad, good, open } = stored as Partial<State>;
    return {
      bad: typeof bad === "number" ? bad : 0,
      good: typeof good === "number" ? good : 0,
      open: open === "degraded" || open === "down" ? open : null,
    };
  } catch (error) {
    console.error(JSON.stringify({ message: "Probe state could not be read", name, error: describeError(error) }));
    return { ...EMPTY_STATE };
  }
}

async function writeState(env: Env, name: string, before: State, after: State): Promise<void> {
  if (before.bad === after.bad && before.good === after.good && before.open === after.open) return;
  try {
    const key = `${STATE_PREFIX}${name}`;
    if (after.bad === 0 && after.good === 0 && after.open === null) await env.SEARCH_EMBEDDING_CACHE.delete(key);
    else await env.SEARCH_EMBEDDING_CACHE.put(key, JSON.stringify(after));
  } catch (error) {
    console.error(JSON.stringify({ message: "Probe state could not be written", name, error: describeError(error) }));
  }
}

type Transition = { kind: "open"; level: Exclude<Level, "ok"> } | { kind: "recover" } | null;

// Decides from the last runs, not the last run, so one failed request cannot
// page and an outage opens one event, however long it lasts.
function advance(state: State, level: Level, openAfter: number): { next: State; transition: Transition } {
  if (level === "ok") {
    const good = state.good + 1;
    if (state.open !== null && good >= CLOSE_AFTER) return { next: { ...EMPTY_STATE }, transition: { kind: "recover" } };
    return { next: state.open === null ? { ...EMPTY_STATE } : { bad: 0, good, open: state.open }, transition: null };
  }
  const bad = state.bad + 1;
  const raises = state.open === null || (state.open === "degraded" && level === "down");
  if (bad >= openAfter && raises) return { next: { bad, good: 0, open: level }, transition: { kind: "open", level } };
  return { next: { bad, good: 0, open: state.open }, transition: null };
}

async function sendNotice(env: Env, notice: Notice): Promise<void> {
  const payload = {
    host: notice.host,
    component: "search-embedding",
    class: notice.className,
    severity: notice.severity,
    title: notice.title,
    description: notice.description,
    assessment: "real",
    origin: "press-probe cron",
    next_step: notice.nextStep,
    reproduce: notice.reproduce,
    runbook: "https://github.com/RPGM-Tools/rpgm-tools-press",
    evidence_tail: notice.evidence.slice(0, EVIDENCE_LIMIT),
    related: notice.related,
    scope: "owner",
  };
  try {
    const response = await fetch(CRESSET_EVENTS_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.CRESSET_PRESS_PROBE_TOKEN}` },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      console.error(JSON.stringify({ message: "Cresset refused the search probe event", status: response.status, host: notice.host, class: notice.className }));
    }
  } catch (error) {
    console.error(JSON.stringify({ message: "Cresset could not be reached", error: describeError(error), host: notice.host }));
  }
}

const SITE_LINKS = SITES.map((site) => ({ label: site.name, url: `https://${site.host}` }));

// Search keeps working on keyword results when Cogitator is not reachable, so
// these notices are info and wait for the digest.
function cogitatorNotice(level: Exclude<Level, "ok">, evidence: string): Notice {
  const hosts = SITES.map((site) => site.host).join(" and ");
  const partly = level === "degraded";
  return {
    host: "dowser.rpgm.tools",
    className: partly ? "cogitator_degraded" : "cogitator_down",
    severity: "info",
    title: partly ? "Press search embeddings fail on some requests" : "Press search is on keyword fallback",
    description: partly
      ? `Some requests to the Cogitator embedding route fail, so ${hosts} sometimes fall back to keyword results. Search still works.`
      : `Cogitator did not return a search embedding, so ${hosts} answer new searches with keyword results only. Search still works.`,
    nextStep: partly
      ? "A tunnel connector on a host whose Cogitator is stopped (a game, an update) returns 502. Stop that connector while Cogitator is down."
      : "Check Cogitator on its hosts and the dowser.rpgm.tools tunnel and Access policy.",
    reproduce: "curl -i https://dowser.rpgm.tools/v1/embeddings (repeat; a 502 among 400 answers names the bad connector)",
    evidence: evidence,
    related: SITE_LINKS,
  };
}

function recoveryNotice(host: string, label: string): Notice {
  return {
    host,
    className: "recovered",
    severity: "info",
    title: `${label} recovered`,
    description: `${label} passed ${CLOSE_AFTER} checks in a row after an earlier failure.`,
    nextStep: "None.",
    reproduce: "See the runbook.",
    evidence: "recovered",
    related: SITE_LINKS,
  };
}

function routeNotice(site: Site, evidence: string): Notice {
  return {
    host: site.host,
    className: "route_error",
    severity: "warning",
    title: "Press search route is failing",
    description: `${site.host}/api/search-embedding did not answer 200 for several checks in a row.`,
    nextStep: "Check the latest deploy of the site Worker and its KV namespace binding.",
    reproduce: `curl -i -X POST https://${site.host}/api/search-embedding -H 'Content-Type: application/json' -d '{"query":"${PROBE_QUERY}"}'`,
    evidence,
    related: [{ label: site.name, url: `https://${site.host}` }],
  };
}

interface Tracked {
  name: string;
  kind: keyof typeof OPEN_AFTER;
  result: CheckResult;
  notice: (level: Exclude<Level, "ok">, evidence: string) => Notice;
  recovery: Notice;
}

export async function runProbe(env: Env, cron: string): Promise<{ checks: Record<string, string> }> {
  const daily = cron === EMBED_CRON;
  const checks: Record<string, string> = {};
  const tracked: Tracked[] = [];
  const cogitatorRecovery = recoveryNotice("dowser.rpgm.tools", "Press search embeddings");

  if (daily) {
    const embedding = await checkEmbedding(env);
    checks.embedding = embedding.detail;
    tracked.push({ name: "embedding", kind: "embedding", result: embedding, notice: cogitatorNotice, recovery: cogitatorRecovery });
  } else {
    const tunnel = await checkTunnel(env);
    checks.tunnel = tunnel.detail;
    tracked.push({ name: "tunnel", kind: "tunnel", result: tunnel, notice: cogitatorNotice, recovery: cogitatorRecovery });
    const routes = await Promise.all(SITES.map(checkSiteRoute));
    SITES.forEach((site, index) => {
      const route = routes[index];
      if (!route) return;
      checks[site.host] = route.detail;
      tracked.push({
        name: `route:${site.host}`,
        kind: "route",
        result: route,
        notice: (_level, evidence) => routeNotice(site, evidence),
        recovery: recoveryNotice(site.host, `${site.name} search route`),
      });
    });
  }

  const raised: string[] = [];
  await Promise.all(
    tracked.map(async (entry) => {
      const before = await readState(env, entry.name);
      const { next, transition } = advance(before, entry.result.level, OPEN_AFTER[entry.kind] ?? 3);
      await writeState(env, entry.name, before, next);
      if (transition?.kind === "open") {
        raised.push(entry.name);
        await sendNotice(env, entry.notice(transition.level, entry.result.detail));
      } else if (transition?.kind === "recover") {
        await sendNotice(env, entry.recovery);
      }
    }),
  );
  if (raised.length > 0) console.error(JSON.stringify({ message: "Search probe opened events", opened: raised, checks }));
  return { checks };
}

export default {
  async scheduled(controller, env, ctx): Promise<void> {
    ctx.waitUntil(runProbe(env, controller.cron).then(() => undefined));
  },
} satisfies ExportedHandler<Env>;

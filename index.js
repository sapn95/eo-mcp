#!/usr/bin/env node
// eo-mcp — MCP server for the Swiss EO portal (eo.zas.admin.ch), where people
// who served in the army, civil protection or civilian service claim their
// loss-of-earnings compensation (Erwerbsersatz, EO).
//
// The portal has no public API and its login goes through AGOV. What it does
// have is a JSON backend that its own web client talks to, and that is what
// this server uses: a browser is only there to carry the AGOV session. A
// persistent profile keeps the session, `eo_login` opens a visible window for
// the interactive login, and every call after that is a plain HTTP request sent
// with the browser's cookies.
//
// Reading: the service periods with their status, the claim form, the
// attachments, the employer register and the list of compensation offices.
// Writing: the registration with the confirmation code, changes to the DRAFT of
// a claim form, attachments.
//
// SAFETY: this server edits DRAFTS. A claim only goes to the compensation
// office through `eo_submit`, which requires an explicit confirm:true and
// otherwise answers with a dry run. Nothing is submitted any other way.
//
// SESSION CACHING: a persistent Chromium profile keeps the trusted-device
// state, and because a persistent profile drops session cookies when the
// browser closes, every successful call mirrors the session to `state.json`
// via `storageState()`. A fresh start re-seeds the context from that file.
//
// Env:
//   EO_PROFILE    browser profile dir  (default: ~/.eo-mcp/profile;
//                 empty = a throwaway profile, nothing is kept)
//   EO_STATE      storageState json    (default: ~/.eo-mcp/state.json;
//                 empty = do not cache the session at all)
//   EO_BROWSER    chrome | chrome-canary | edge | brave | chromium | abs. path
//                 (default: prefer an installed signed browser — see below)
//   EO_CDP_URL    attach to a browser that is already running with
//                 --remote-debugging-port instead of starting one, and use its
//                 session. Nothing is cached and the browser is left running.
//   EO_LANGUAGE   de | fr | it — the language the portal answers in and writes
//                 its confirmation mail in (default: de)
//   EO_LOGIN_HEADLESS  set to 1 to keep the eo_login window invisible. For the
//                 test suite and for machines without a display; a login needs
//                 somebody to look at it, so this is of no use against the
//                 real portal.
//   EO_BASE_URL   portal base URL (default: the real portal) — this exists so
//                 the test suite can point at a local fixture instead of the
//                 live claim of a real person.

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { chromium } from 'playwright';
import { existsSync, readdirSync, mkdirSync, readFileSync, rmSync, chmodSync, statSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname, basename, isAbsolute, resolve, relative, sep } from 'node:path';

// Name and version come from package.json, never from a second copy here:
// `npm version` only bumps package.json, so a hardcoded string silently
// advertises a stale version to every client.
const PKG = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

// An environment variable that is SET, even to the empty string, is the answer.
// Falling back to the default on an empty value makes it impossible to say "no
// session cache", and it lets a caller that tried to isolate itself — a test
// above all — silently pick up the real profile and the session inside it.
const envOr = (name, fallback) => (process.env[name] !== undefined ? process.env[name] : fallback);

const PROFILE = envOr('EO_PROFILE', join(homedir(), '.eo-mcp', 'profile'));
const STATE = envOr('EO_STATE', join(homedir(), '.eo-mcp', 'state.json'));
const CDP_URL = envOr('EO_CDP_URL', '');
const BASE = envOr('EO_BASE_URL', 'https://eo.zas.admin.ch').replace(/\/+$/, '');
if (!BASE) throw new Error('EO_BASE_URL is set but empty — refusing to guess a portal URL');
// Throws here, at startup, rather than inside the first tool call.
new URL(BASE);
const API = `${BASE}/napg/api/6`;
const HOME = `${BASE}/home`;

const LANGUAGES = ['de', 'fr', 'it'];
const LANGUAGE = envOr('EO_LANGUAGE', 'de');
if (!LANGUAGES.includes(LANGUAGE)) throw new Error(`EO_LANGUAGE="${LANGUAGE}" is not one of ${LANGUAGES.join(', ')}`);

// How long eo_login waits for somebody to finish the AGOV login, and how often
// it asks the portal whether they have. Overridable so a test does not have to
// sit through eight minutes to prove that an unfinished login is reported.
const num = (name, fallback) => { const n = Number(envOr(name, '')); return Number.isFinite(n) && n > 0 ? n : fallback; };
const LOGIN_TIMEOUT = num('EO_LOGIN_TIMEOUT_MS', 480000);
const LOGIN_POLL = num('EO_LOGIN_POLL_MS', 2000);
const LOGIN_HEADLESS = envOr('EO_LOGIN_HEADLESS', '') === '1';

// Prefer an installed, signed browser. AGOV offers a passkey only where the
// platform authenticator can be reached, and Playwright's bundled Chromium
// reports that there is none, so the login falls back to the slower factors.
const BROWSERS = {
  chrome: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  'chrome-canary': '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
  edge: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  brave: '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
};

function findChromium() {
  const want = envOr('EO_BROWSER', '');
  if (want && want !== 'chromium') {
    const path = BROWSERS[want] || want;
    if (!existsSync(path)) throw new Error(`EO_BROWSER="${want}" not found (looked at ${path})`);
    return path;
  }
  if (!want) {
    for (const key of ['chrome', 'chrome-canary', 'edge', 'brave']) {
      if (existsSync(BROWSERS[key])) return BROWSERS[key];
    }
  }
  try { const p = chromium.executablePath(); if (p && existsSync(p)) return p; } catch { /* scan */ }
  const cache = join(homedir(), 'Library', 'Caches', 'ms-playwright');
  if (existsSync(cache)) {
    for (const d of readdirSync(cache).filter(n => n.startsWith('chromium-')).sort().reverse()) {
      for (const rel of ['chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing', 'chrome-mac/Chromium.app/Contents/MacOS/Chromium']) {
        const p = join(cache, d, rel);
        if (existsSync(p)) return p;
      }
    }
  }
  return undefined;
}

// Re-seed a fresh context from the cached storageState. Best-effort: a missing
// or corrupt state file just means we start logged out and `eo_login` is needed.
async function seedFromState(c) {
  if (!STATE || !existsSync(STATE)) return;
  try {
    const saved = JSON.parse(readFileSync(STATE, 'utf8'));
    if (Array.isArray(saved.cookies) && saved.cookies.length) await c.addCookies(saved.cookies).catch(() => {});
  } catch { /* ignore unreadable/corrupt state.json */ }
}

// Mirror the live session to state.json so it survives a restart. Returns what
// actually happened, so a caller can stop promising persistence it did not get:
// 'saved', 'disabled' (EO_STATE is empty by choice), 'attached' (the session
// belongs to somebody else's browser and is not ours to copy), or 'failed'.
async function saveState() {
  try {
    if (attached) return 'attached';
    if (!STATE) return 'disabled';
    if (!ctx) return 'failed';
    // A session cookie is password-equivalent: whoever reads this file is
    // logged in as the claimant. Written with the process umask it would be
    // readable by every local user on a normal machine.
    mkdirSync(dirname(STATE), { recursive: true, mode: 0o700 });
    chmodSync(dirname(STATE), 0o700);
    await ctx.storageState({ path: STATE });
    chmodSync(STATE, 0o600);
    return 'saved';
  } catch { return 'failed'; }
}

let ctx = null, headed = false, attached = false;
async function browser(wantHeaded = false) {
  if (CDP_URL) {
    if (ctx) return ctx;
    const b = await chromium.connectOverCDP(CDP_URL);
    // The default context is the one the person is logged in with. A new
    // context would be a fresh, logged-out browser inside theirs.
    ctx = b.contexts()[0];
    if (!ctx) throw new Error(`EO_CDP_URL=${CDP_URL}: the browser there has no context to attach to`);
    attached = true;
    forgetWhenClosed(ctx);
    b.on('disconnected', () => { ctx = null; });
    return ctx;
  }
  if (ctx && (headed || !wantHeaded)) return ctx;
  if (ctx) { await ctx.close().catch(() => {}); ctx = null; }
  // An empty EO_PROFILE means "no persistent profile": Playwright then uses a
  // throwaway directory, so nothing of the session is left on disk.
  if (PROFILE) {
    mkdirSync(PROFILE, { recursive: true, mode: 0o700 });
    try { chmodSync(PROFILE, 0o700); } catch { /* not ours to tighten */ }
  }
  const launch = () => chromium.launchPersistentContext(PROFILE, {
    headless: !wantHeaded || LOGIN_HEADLESS, executablePath: findChromium(),
    locale: `${LANGUAGE}-CH`, viewport: { width: 1400, height: 1000 },
  });
  try {
    ctx = await launch();
  } catch (e) {
    // A browser killed rather than closed leaves SingletonLock behind and
    // Chrome then refuses to start at all, so every later call fails the same.
    if (!PROFILE || !/ProcessSingleton|SingletonLock/.test(e.message || '')) throw e;
    for (const f of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
      try { rmSync(join(PROFILE, f), { force: true }); } catch { /* nothing to clear */ }
    }
    ctx = await launch();
  }
  headed = wantHeaded;
  forgetWhenClosed(ctx);
  await seedFromState(ctx);
  return ctx;
}

// A browser can go away underneath us: the login window is a window, and
// people close windows. A context that has closed must not be handed out
// again, or every later call fails on it until the server is restarted.
function forgetWhenClosed(c) {
  c.on('close', () => { if (ctx === c) { ctx = null; headed = false; } });
}

// ---- the portal's backend ----

// What an error says, without what Playwright adds below it. The message of a
// failed call ends in a "Call log:", and for a request to the backend that log
// is the request line and every request header: the session cookie, in full.
// The message is the text of a tool's answer, so a portal that could not be
// reached put the cookie, which is as good as the login, into the answer.
// Colour codes go too; they are noise in a JSON-RPC message.
const COLOUR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
const withoutCallLog = e => String(e?.message || e).split(/\r?\n\s*Call log:/)[0].replace(COLOUR, '').trim();
// An error that says this much and holds nothing else. The message is not the
// only place Playwright leaves the log in: the stack repeats it, and a property
// `log` has it line by line, so whatever prints or serialises the error would
// show the cookie after all. Clearing those one by one trusts the next version
// not to add another. So the text goes into a new error, and the old one is not
// its `cause`, which would bring all of it along.
const quiet = e => new Error(withoutCallLog(e));

// Thrown by `api` when the portal answers as it does to a browser nobody is
// logged in with, and turned into status "login_required" in one place below.
class LoginRequired extends Error {}
// Thrown where the portal knows the login but has no claimant behind it yet:
// its web client shows the confirmation-code page on exactly this answer.
class NotRegistered extends Error {}

// For a write whose answer decides what the caller is told. These two are
// thrown when the gateway or the backend answered for a session that has
// ended or an account that is not registered: an answer, and one that says
// the request was turned away before it could do anything. Every other
// failure of a request (a time-out, a connection that broke) leaves open
// whether it arrived.
const answeredBeforeTheBackend = e => e instanceof LoginRequired || e instanceof NotRegistered;
// The other half of the same question. 502, 503 and 504 are what a gateway says
// that got nothing back from the backend; some use 408 or a code of their own
// above 504 for the same. By then the backend may have done what it was asked.
// So for a write they are no refusal but an answer that was lost. A 503 can also
// be the backend's own "not now". Reading that as unknown costs a look at the
// portal; reading a lost answer as a refusal tells somebody that a claim was not
// submitted when it was.
const answerWasLost = r => r.status === 408 || r.status >= 502;
// What a failed request said, as far as it may go into an answer: the first
// line of its message. Playwright ends the message of a failed request with a
// call log that lists the request headers, the session cookie among them.
const firstLine = e => String(e?.message || e).split('\n')[0].trim();
// Why a read after a write failed, in a few words for the caller.
const why = e => (e instanceof LoginRequired ? 'die Sitzung ist abgelaufen, bitte eo_login'
  : e instanceof NotRegistered ? 'das Konto ist nicht registriert' : firstLine(e));

// One request to the backend, sent with the browser's cookies. Redirects are
// not followed: an expired session is answered with a redirect to AGOV, and
// following it would hand back a login page with status 200.
async function api(method, path, { json, multipart, params } = {}) {
  const c = await browser(headed);
  let r;
  try {
    r = await c.request.fetch(`${API}${path}`, {
      method,
      // The portal's own client sends this header on every call to the backend.
      headers: { 'X-Requested-With': 'XMLHttpRequest', Accept: 'application/json' },
      ...(json !== undefined ? { data: json } : {}),
      ...(multipart ? { multipart } : {}),
      ...(params ? { params } : {}),
      maxRedirects: 0, failOnStatusCode: false, timeout: 30000,
    });
  } catch (e) {
    // A request that got no answer (refused, reset, timed out). Whatever
    // reads this error later must not find the request's headers on it.
    throw quiet(e);
  }
  const status = r.status();
  const type = r.headers()['content-type'] || '';
  let body;
  // The body of a response stays in the browser context's memory until it is
  // disposed of, and this server keeps one context for as long as it runs.
  try { body = await r.text().catch(() => ''); } finally { await r.dispose().catch(() => {}); }
  // 401 is what the backend says to its own client; a redirect or a page of
  // HTML where JSON was asked for is what the gateway in front of it says.
  if (status === 401 || (status >= 300 && status < 400) || (status === 200 && body && /text\/html/i.test(type))) {
    throw new LoginRequired();
  }
  let data = null;
  if (body && /json/i.test(type)) { try { data = JSON.parse(body); } catch { /* reported as text below */ } }
  return { status, ok: status >= 200 && status < 300, data, text: data === null ? body.slice(0, 500) : '' };
}

// What the portal said when it refused something, in its own words where it
// gave any. The backend answers with RFC 7807 problem documents.
const refusal = r => {
  const d = r.data && typeof r.data === 'object' ? r.data : null;
  return { http: r.status, ...(d ? { portal: d } : r.text ? { portal: r.text } : {}) };
};

// A business id goes into a URL path. The ones the portal hands out are digits
// and underscores; anything else is refused rather than encoded and sent.
const BUSINESS_ID = /^[A-Za-z0-9_-]{1,64}$/;
function businessId(args) {
  const id = args.business_id;
  if (typeof id !== 'string' || !BUSINESS_ID.test(id)) {
    throw new Error('business_id fehlt oder ist ungültig — eo_list_periods nennt die Fall-ID jeder Periode');
  }
  return id;
}

async function cases() {
  const r = await api('GET', '/cases');
  if (r.status === 403) throw new NotRegistered();
  if (!r.ok || !Array.isArray(r.data)) throw new Error(`Die Fallübersicht liess sich nicht lesen (HTTP ${r.status})`);
  return r.data;
}

// The case behind a business id, or an error naming the ones there are. Every
// tool that works on one period starts here, so a mistyped id never reaches a
// write.
async function caseFor(id) {
  const all = await cases();
  const found = all.find(c => c.businessId === id);
  if (!found) {
    const known = all.map(c => c.businessId);
    throw new Error(`Keine Periode mit der Fall-ID ${id}${known.length ? ` — vorhanden: ${known.join(', ')}` : ' — das Portal führt für dieses Konto keine Perioden'}`);
  }
  return found;
}

// Case states, as the portal's client names them. Only EDITING is a draft the
// claimant can still change; everything after it belongs to the compensation
// office.
const STATUS_TEXT = {
  INITIATED: 'eröffnet', ERROR: 'Fehler', READY_FOR_ASTREINT: 'bereit zum Ausfüllen', EDITING: 'zu ergänzen',
  ASSIGNED: 'eingereicht, bei der Ausgleichskasse', PAPER: 'Papierformular verlangt', CLOSED: 'abgeschlossen',
  PRESCRIBED: 'verjährt', ARCHIVED: 'archiviert',
};
// The states that mean the compensation office has the claim.
const SUBMITTED = ['ASSIGNED', 'CLOSED', 'ARCHIVED'];

async function listPeriods() {
  const all = await cases();
  const periods = [];
  for (const c of all) {
    // The period a case belongs to is addressed by the version the case names.
    const r = await api('GET', `/service-periods/${encodeURIComponent(c.businessId)}/${encodeURIComponent(c.servicePeriodVersion)}`);
    periods.push({
      business_id: c.businessId,
      status: c.status,
      status_text: STATUS_TEXT[c.status] || null,
      created_at: c.createdAt ?? null,
      modified_at: c.modifiedAt ?? null,
      compensation_office: c.assignedCompensationOffice ?? null,
      // A period that could not be read is said to be unread, not left out: the
      // case exists either way, and a missing key would read as "no details".
      ...(r.ok && r.data ? { period: r.data } : { period: null, period_error: refusal(r) }),
    });
  }
  return periods;
}

const ATTACHMENT_CATEGORIES = {
  FEUCOMP_001: 'Ergänzungsblatt 1 zum EO-Antrag (Pflegekinder)',
  FEUCOMP_002: 'Ergänzungsblatt 2 zum EO-Antrag (landwirtschaftliche Betriebszulage)',
  FEUCOMP_003: 'Antrag auf Betreuungskostenzulage',
  FEUCOMP_004: 'Ergänzungsblatt 4 zum EO-Antrag (Militärdienst)',
  ATTFORMENF_001: 'Ausbildungsbestätigung des Kindes',
  ATTFORMENF_002: 'Ausbildungsbestätigung des Pflege-/Stiefkindes',
  FICHEETRAN_001: 'Lohnabrechnung ausländischer Arbeitgeber',
  CHOMAGE_001: 'Abrechnung der Leistungen der Arbeitslosenversicherung',
  FINFORMAST_001: 'Bescheinigung über den Abschluss der Ausbildung',
  ATTFORMAST_001: 'Ausbildungsbestätigung der dienstleistenden Person',
  DIVERS_001: 'Weitere Dokumente',
};

async function attachments(id) {
  const r = await api('GET', `/cases/${encodeURIComponent(id)}/attachments`);
  if (!r.ok || !Array.isArray(r.data?.attachments)) throw new Error(`Die Beilagen liessen sich nicht lesen (HTTP ${r.status})`);
  return r.data.attachments;
}

// The form of a case: the draft itself, or null where the portal has none yet.
async function form(id) {
  const r = await api('GET', `/cases/${encodeURIComponent(id)}/form`);
  if (r.status === 404) return null;
  if (!r.ok || !r.data || typeof r.data !== 'object') throw new Error(`Das Formular liess sich nicht lesen (HTTP ${r.status})`);
  return r.data;
}

// The required attachment categories nothing has been uploaded for. Counted
// from the attachment list rather than from the counters in the form, which
// the portal's own client keeps in step by hand.
function missingAttachments(f, list) {
  return (f.categoryRequirements || [])
    .filter(c => c.isRequired && !list.some(a => a.categoryId === c.categoryId))
    .map(c => ({ category: c.categoryId, name: ATTACHMENT_CATEGORIES[c.categoryId] || null }));
}

// ---- changing the draft ----

// Fields the backend owns. `version` is its optimistic lock and is sent back
// exactly as it was read, so a change made elsewhere in the meantime is
// refused by the portal instead of overwritten by us.
const SERVER_OWNED = ['version', 'servicePeriodVersion', 'categoryRequirements'];
const FORBIDDEN_KEYS = ['__proto__', 'constructor', 'prototype'];
const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);

// Lay `changes` over `target`: objects are merged key by key, everything else
// replaces what was there. null is a value here, not "delete this key" — the
// portal's form says "not answered" with an explicit null and expects the key.
function merge(target, changes) {
  const out = isObject(target) ? { ...target } : {};
  for (const [k, v] of Object.entries(changes)) {
    if (FORBIDDEN_KEYS.includes(k)) throw new Error(`changes darf den Schlüssel "${k}" nicht enthalten`);
    out[k] = isObject(v) ? merge(out[k], v) : v;
  }
  return out;
}

// Every path `changes` sets, down to the first thing that is not an object.
function leaves(changes, prefix = []) {
  return Object.entries(changes).flatMap(([k, v]) =>
    isObject(v) && Object.keys(v).length ? leaves(v, [...prefix, k]) : [{ path: [...prefix, k], value: v }]);
}
const at = (obj, path) => path.reduce((o, k) => (o === null || o === undefined ? undefined : o[k]), obj);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

async function updateForm(id, changes) {
  if (!isObject(changes) || !Object.keys(changes).length) {
    throw new Error('changes muss ein Objekt mit mindestens einem Feld sein, z.B. {"familySituation":{"hasChildren":false}}');
  }
  const owned = Object.keys(changes).filter(k => SERVER_OWNED.includes(k));
  if (owned.length) throw new Error(`changes darf ${owned.join(', ')} nicht setzen — diese Felder führt das Portal selbst`);
  const c = await caseFor(id);
  if (c.status !== 'EDITING') {
    return {
      updated: false, status: c.status,
      error: `Die Periode ist im Status ${c.status} (${STATUS_TEXT[c.status] || 'unbekannt'}) — nur ein Antrag im Status EDITING lässt sich ändern; es wurde nichts geschrieben`,
    };
  }
  const current = await form(id);
  if (!current) {
    // The portal's client creates the form the first time a period is opened,
    // from defaults it assembles itself. Guessing those here would put a form
    // nobody has seen into a real claim.
    return { updated: false, error: 'Für diese Periode gibt es noch kein Formular — bitte die Periode einmal im Portal öffnen; es wurde nichts geschrieben' };
  }
  const next = merge(current, changes);
  const r = await api('PUT', `/cases/${encodeURIComponent(id)}/form`, { json: next });
  if (r.status === 409) {
    return { updated: false, ...refusal(r), error: 'Das Formular wurde inzwischen anderswo geändert (Versionskonflikt) — es wurde nichts geschrieben; bitte neu lesen und erneut ändern' };
  }
  if (!r.ok || !isObject(r.data)) {
    return { updated: false, ...refusal(r), error: 'Das Portal hat die Änderung abgelehnt — es wurde nichts geschrieben' };
  }
  // Read back what the portal kept, and compare it with what was asked for. A
  // 200 says the request was accepted, not that every value survived it.
  const differing = leaves(changes).filter(l => !same(at(r.data, l.path), l.value))
    .map(l => ({ field: l.path.join('.'), asked: l.value, kept: at(r.data, l.path) ?? null }));
  return {
    updated: true,
    ...(differing.length ? { warning: 'Das Portal hat nicht alle Werte so übernommen wie verlangt', differing } : {}),
    form: r.data,
  };
}

// ---- attachments ----

const UPLOAD_MAX = 5 * 1024 * 1024;   // the limit the portal's client enforces
function checkUpload(file) {
  if (typeof file !== 'string' || !isAbsolute(file)) throw new Error('file muss ein absoluter Pfad sein');
  let st;
  try { st = statSync(file); } catch { throw new Error(`file gibt es nicht: ${file}`); }
  if (!st.isFile()) throw new Error(`file ist keine Datei: ${file}`);
  if (!st.size) throw new Error(`file ist leer: ${file}`);
  if (st.size > UPLOAD_MAX) throw new Error(`file ist grösser als 5 MB, mehr nimmt das Portal nicht an: ${file}`);
  // The path is all that stands between a caller and a private file landing
  // in a claim that goes to the compensation office. Two kinds are never a
  // receipt: this server's own session (the cache file is as good as the
  // login, and the browser profile holds the same cookies), and anything
  // hidden, which is where keys and credentials live (~/.ssh, ~/.aws,
  // ~/.config, a .env). Both the path as given and the file it leads to are
  // looked at, so a link with a harmless name does not get round either.
  let real;
  try { real = realPath(file); } catch { throw new Error(`file gibt es nicht: ${file}`); }
  for (const path of new Set([resolve(file), real])) {
    if (isOwnSession(path)) {
      throw new Error('file ist die Sitzungsdatei dieses Servers oder liegt in seinem Browser-Profil — das wird nicht hochgeladen');
    }
    if (path.split(sep).some(part => part.startsWith('.'))) {
      throw new Error(`file ist versteckt oder liegt in einem versteckten Ordner (ein Name mit führendem Punkt) — solche Dateien werden nicht hochgeladen: ${file}`);
    }
  }
}

// Where a path leads, asked of the system itself. Node's own realpathSync takes
// a ".." out of the text before it follows any link, and opening the file does
// it the other way round: for "<link>/../state.json" these are two different
// files, and the one that was checked was not the one that was read. Node's
// version also keeps the letter case it was given, which says nothing on a file
// system that ignores case.
const realPath = p => realpathSync.native(p);
// The session cache and everything under the browser profile, by the paths
// they were configured with and by the ones those lead to.
const realOr = p => { try { return realPath(p); } catch { return resolve(p); } };
const within = (dir, path) => { const rel = relative(dir, path); return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel)); };
function isOwnSession(path) {
  if (STATE && (path === resolve(STATE) || path === realOr(STATE))) return true;
  return Boolean(PROFILE) && (within(resolve(PROFILE), path) || within(realOr(PROFILE), path));
}

// ---- tool definitions ----
const TOOLS = [
  { name: 'eo_status', description: 'Check the EO portal session: ok, login_required (an interactive AGOV login is needed) or not_registered (logged in, but the account still needs eo_register). Call this before anything else; it also refreshes the cached session.', inputSchema: { type: 'object', properties: {} } },
  { name: 'eo_login', description: 'Open a visible browser window for the AGOV login and wait until the portal itself answers as logged in (up to 8 min). Status ok or not_registered means the login went through (not_registered: continue with eo_register); a login nobody finished comes back as login_required and nothing is cached.', inputSchema: { type: 'object', properties: {} } },
  { name: 'eo_register', description: 'First-time registration: link the logged-in AGOV account to the claimant with the confirmation code (Bestätigungscode, a UUID) from the mail or SMS "Registrierung auf dem EO-Portal". registered:true comes with the periods the account now lists. A code the portal refuses comes back with its reason: USED_TOKEN, EXPIRED_TOKEN, UNKNOWN_TOKEN, CANCELED_TOKEN or EPORTAL_ID_ALREADY_ASSOCIATED. Not needed again once the periods are listed.', inputSchema: { type: 'object', properties: { code: { type: 'string', description: 'the confirmation code, e.g. 00000000-0000-0000-0000-000000000000' } }, required: ['code'] } },
  { name: 'eo_list_periods', description: 'The service periods of the logged-in person, each with its business_id (Fall-ID), case status (EDITING = draft to complete, ASSIGNED = submitted to the compensation office, …) and the period as the service organisation reported it: service type, dates, number of days, address, IBAN. An account that is not registered yet comes back as status not_registered — see eo_register.', inputSchema: { type: 'object', properties: {} } },
  { name: 'eo_get_form', description: 'The claim form of one period as the portal stores it: activity (hasIncome, activityType, activityDetails with the employer), familySituation, bankAccountDetails, contactDetails, isServicePeriodValidated — plus the uploaded attachments and the required attachment categories that are still missing. form is null where the period has never been opened in the portal.', inputSchema: { type: 'object', properties: { business_id: { type: 'string' } }, required: ['business_id'] } },
  { name: 'eo_update_form', description: 'Change the DRAFT of a claim form. changes is laid over the stored form: objects are merged key by key, any other value (including an array and null) replaces what was there — so {"familySituation":{"hasChildren":false}} touches that one answer. Read the form with eo_get_form first and keep to its field names. An employee, as the portal stores one: activity = {hasIncome:true, employerInSwitzerland:true, activityType:"EMPLOYEE", activityDetails:{_type:"ActivityEmployee", employer:{uid, organisationName, town, npa, address, cantonAbbreviation, compensationOffice:{uid, notFound:false, accountNumber:null}, notFound:false, byUid:true, farmingAllowance:false}, otherEmployer:[]}}, with the employer taken from eo_search_employers. activityType is one of EMPLOYEE, APPRENTICE, STUDENT, FREELANCE, FREELANCE_AND_EMPLOYEE, NOT_GAINFULLY_EMPLOYED, UNEMPLOYED_WITH_INTERMEDIATE_PROFIT, UNEMPLOYED_WITHOUT_INTERMEDIATE_PROFIT, INTERNATIONAL_EMPLOYEES, ANOBAG. Only a case in status EDITING is changed, the write carries the version that was read (a change made elsewhere in between is refused, not overwritten), and the stored form is read back and compared with what was asked for. Nothing is submitted by this.', inputSchema: { type: 'object', properties: { business_id: { type: 'string' }, changes: { type: 'object', description: 'partial form, merged into the stored one' } }, required: ['business_id', 'changes'] } },
  { name: 'eo_search_employers', description: 'Look an employer up in the register the portal uses, by name (optionally narrowed by zip, town, canton) or by uid (CHE-123.456.789, any punctuation). Each hit carries uid, organisationName, address, npa, town, cantonAbbreviation and the uid of its compensation office.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, zip: { type: 'string' }, town: { type: 'string' }, canton: { type: 'string', description: 'two letters, e.g. BE' }, uid: { type: 'string' } } } },
  { name: 'eo_compensation_offices', description: 'The compensation offices (Ausgleichskassen) the portal knows, each with id, uid and description. query filters by a substring of the description or by uid.', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
  { name: 'eo_upload_attachment', description: 'Attach a file to the draft of one period. file = absolute path, at most 5 MB; the session files of this server and anything hidden (a name or a folder with a leading dot) are refused. category is one of FEUCOMP_001…004, ATTFORMENF_001/002, FICHEETRAN_001, CHOMAGE_001, FINFORMAST_001, ATTFORMAST_001 or DIVERS_001 (other documents); eo_get_form names the categories a claim still requires. Whether the file type is accepted is the portal\'s decision and its answer is passed on. uploaded:"unknown" means no answer to the upload came back: check eo_get_form before uploading again, or it is attached twice.', inputSchema: { type: 'object', properties: { business_id: { type: 'string' }, category: { type: 'string' }, file: { type: 'string' } }, required: ['business_id', 'category', 'file'] } },
  { name: 'eo_delete_attachment', description: 'Remove one uploaded attachment from the draft of a period, by the id eo_get_form lists it under. Only a case in status EDITING is touched, and an id the period does not have is refused before anything is sent.', inputSchema: { type: 'object', properties: { business_id: { type: 'string' }, attachment_id: { type: 'string' } }, required: ['business_id', 'attachment_id'] } },
  { name: 'eo_submit', description: 'DANGER: confirm the claim and send it to the compensation office. Irreversible. Requires confirm:true; otherwise returns a dry run with the period, the form and the attachments exactly as they would be sent. Refused, confirm:true and all, where the case is not in status EDITING (already_submitted for a case that is past it), where the period has not been confirmed as correct, where no activity is chosen, or where a required attachment is missing. submitted:true is only reported once the portal lists the case in a status other than EDITING, submitted:false after confirm:true only where nothing was sent or the portal refused and still lists the case as EDITING. submitted:"unknown" means the outcome is open, because no answer came back or the case list did not settle it: eo_list_periods shows it (ASSIGNED: submitted). EDITING right afterwards proves nothing yet, so look again later before submitting a second time.', inputSchema: { type: 'object', properties: { business_id: { type: 'string' }, confirm: { type: 'boolean' } }, required: ['business_id'] } },
];

const server = new Server({ name: PKG.name, version: PKG.version }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

// Take the browser down with us — unless it is somebody else's. A browser we
// attached to over CDP was running before this server started and holds the
// person's other tabs; exiting drops the connection and leaves it alone.
let goingDown = false;
async function shutdown() {
  if (goingDown) return;
  goingDown = true;
  // With a deadline. A browser that was started moments ago can take longer to
  // close in good order than a client is prepared to wait, and this used to sit
  // on that until a kill signal arrived. Exiting is enough to take it down:
  // Playwright ends the browsers it started when this process goes.
  const closing = ctx && !attached ? ctx.close().catch(() => {}) : null;
  if (closing) await Promise.race([closing, new Promise(r => { setTimeout(r, 1500); })]);
  process.exit(0);
}
server.onclose = () => { void shutdown(); };
// A client that goes away closes our stdin, and the transport does not report
// that as a close: the browser child then keeps this process alive, logged in,
// with nobody on the other end.
process.stdin.on('end', shutdown);
process.stdin.on('close', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

// One tool call at a time. A read-modify-write of the form that interleaves
// with another one loses a change, and a client is free to pipeline requests.
let turnQueue = Promise.resolve();
function takeTurn() {
  let release;
  const held = new Promise(r => { release = r; });
  const ourTurn = turnQueue;
  turnQueue = turnQueue.then(() => held);
  return ourTurn.then(() => release);
}

const sleep = ms => new Promise(r => { setTimeout(r, ms); });
const NOT_REGISTERED = 'Die AGOV-Anmeldung steht, aber das Portal kennt zu diesem Konto noch keine dienstleistende Person — bitte eo_register mit dem Bestätigungscode aus dem Mail oder SMS "Registrierung auf dem EO-Portal" aufrufen.';

// Is anybody logged in? Asked of the backend, because that is the only thing
// whose answer means it: an address bar on the portal's host proves nothing.
async function sessionStatus() {
  try { await cases(); return 'ok'; } catch (e) {
    if (e instanceof LoginRequired) return 'login_required';
    if (e instanceof NotRegistered) return 'not_registered';
    throw e;
  }
}

server.setRequestHandler(CallToolRequestSchema, async req => {
  const { name, arguments: args = {} } = req.params;
  const text = s => ({ content: [{ type: 'text', text: typeof s === 'string' ? s : JSON.stringify(s, null, 1) }] });
  // An answer that is nothing but a failure: a lookup that did not work, a
  // tool that does not exist. Without the flag a client that goes by it took
  // these for results. An answer that says what became of a write
  // (updated: false, submitted: false and the like) is not one of these.
  const failed = s => ({ ...text(s), isError: true });
  const release = await takeTurn();
  try {
    if (name === 'eo_status') {
      const status = await sessionStatus();
      if (status !== 'login_required') await saveState();
      return text({ status, ...(status === 'not_registered' ? { message: NOT_REGISTERED } : {}) });
    }
    if (name === 'eo_login') {
      const c = await browser(true);
      // A tab of our own, also in an attached browser: the person's tabs are
      // theirs, and one of them may hold a half-filled form.
      const p = attached ? await c.newPage() : (c.pages()[0] || await c.newPage());
      await p.goto(HOME, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      await p.bringToFront().catch(() => {});
      const deadline = Date.now() + LOGIN_TIMEOUT;
      let status = await sessionStatus();
      while (status === 'login_required' && Date.now() < deadline) {
        await sleep(LOGIN_POLL);
        status = await sessionStatus();
      }
      if (status === 'login_required') {
        return text({ status, message: 'Die Anmeldung ist nicht abgeschlossen — das Portal weist niemanden als angemeldet aus. Bitte eo_login erneut aufrufen und die AGOV-Anmeldung im Fenster zu Ende führen; es wurde nichts zwischengespeichert.' });
      }
      const cached = await saveState();
      return text({
        status,
        session_cache: cached,
        ...(status === 'not_registered' ? { next: NOT_REGISTERED } : {}),
        message: {
          saved: 'AGOV-Anmeldung erfolgreich, Session in state.json gespeichert (überlebt Server-Neustarts).',
          disabled: 'AGOV-Anmeldung erfolgreich. EO_STATE ist leer — die Session wird NICHT zwischengespeichert und ist nach einem Neustart weg.',
          attached: 'AGOV-Anmeldung erfolgreich. Die Session gehört dem Browser hinter EO_CDP_URL und wird nicht kopiert.',
          failed: 'AGOV-Anmeldung erfolgreich, aber die Session konnte nicht gespeichert werden — nach einem Neustart ist ein neuer Login nötig.',
        }[cached],
      });
    }
    if (name === 'eo_register') {
      const code = typeof args.code === 'string' ? args.code.trim() : '';
      // The portal refuses anything else with "Das eingegebene UUID-Format ist
      // ungültig"; saying so here saves a round trip that can only fail.
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(code)) {
        return text({ registered: false, error: 'code ist kein Bestätigungscode — erwartet wird eine UUID wie 00000000-0000-0000-0000-000000000000; es wurde nichts gesendet' });
      }
      const r = await api('POST', '/astreints/onboarding', { json: { token: code, language: LANGUAGE } });
      if (!r.ok) {
        // The reason is the last segment of the problem type, which is where
        // the portal's own client reads it from: USED_TOKEN, EXPIRED_TOKEN,
        // UNKNOWN_TOKEN, CANCELED_TOKEN or EPORTAL_ID_ALREADY_ASSOCIATED.
        const reason = typeof r.data?.type === 'string' ? r.data.type.split('/').pop() : null;
        return text({ registered: false, ...(reason ? { reason } : {}), ...refusal(r), error: 'Das Portal hat den Bestätigungscode nicht angenommen' });
      }
      await saveState();
      // Any success answer is a registration, as it is for the portal's own
      // client. The periods are the evidence: an account that is registered
      // lists them instead of being refused.
      return text({ registered: true, periods: await listPeriods() });
    }
    if (name === 'eo_list_periods') {
      const periods = await listPeriods();
      await saveState();
      return text({
        periods,
        ...(periods.length ? {} : { hint: 'Das Portal führt für dieses Konto keine Perioden.' }),
      });
    }
    if (name === 'eo_get_form') {
      const id = businessId(args);
      const c = await caseFor(id);
      const f = await form(id);
      const list = await attachments(id);
      await saveState();
      return text({
        business_id: id, status: c.status, status_text: STATUS_TEXT[c.status] || null,
        form: f,
        ...(f ? {} : { hint: 'Für diese Periode gibt es noch kein Formular — es entsteht, sobald die Periode einmal im Portal geöffnet wird.' }),
        attachments: list,
        missing_attachments: f ? missingAttachments(f, list) : [],
      });
    }
    if (name === 'eo_update_form') {
      const id = businessId(args);
      const result = await updateForm(id, args.changes);
      await saveState();
      return text({ business_id: id, ...result });
    }
    if (name === 'eo_search_employers') {
      const str = k => (typeof args[k] === 'string' ? args[k].trim() : '');
      if (str('uid')) {
        // CHE-123.456.789, CHE123456789 and 123456789 are all the same number.
        const digits = str('uid').replace(/[^0-9]/g, '');
        if (digits.length !== 9) return failed({ error: 'uid braucht neun Ziffern, z.B. CHE-123.456.789' });
        const r = await api('GET', `/uids/CHE${digits}`);
        if (r.status === 404) return text({ employers: [], hint: `Das Register kennt keine UID CHE${digits}` });
        if (!r.ok) return failed({ ...refusal(r), error: 'Die UID liess sich nicht nachschlagen' });
        return text({ employers: [r.data].flat().filter(Boolean) });
      }
      if (!str('name')) return failed({ error: 'name oder uid ist nötig — das Register lässt sich nicht ohne Firmennamen durchsuchen' });
      const params = { organisationName: str('name') };
      if (str('zip')) params.npa = str('zip');
      if (str('town')) params.town = str('town');
      if (str('canton')) params.cantonAbbreviation = str('canton').toUpperCase();
      const r = await api('GET', '/uids', { params });
      if (r.status === 504) return failed({ error: 'Die Suche im Register hat zu lange gedauert — bitte mit Ort oder PLZ einschränken und erneut versuchen' });
      if (!r.ok || !Array.isArray(r.data)) return failed({ ...refusal(r), error: 'Die Suche im Register ist fehlgeschlagen' });
      return text({ employers: r.data });
    }
    if (name === 'eo_compensation_offices') {
      const r = await api('GET', '/compensation-offices', { params: { lang: LANGUAGE } });
      if (!r.ok || !Array.isArray(r.data)) return failed({ ...refusal(r), error: 'Die Liste der Ausgleichskassen liess sich nicht lesen' });
      const q = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
      const offices = q
        ? r.data.filter(o => String(o.description || '').toLowerCase().includes(q) || String(o.uid || '').toLowerCase() === q.replace(/[^a-z0-9]/g, ''))
        : r.data;
      return text({ offices, ...(q ? { of: r.data.length } : {}) });
    }
    if (name === 'eo_upload_attachment') {
      const id = businessId(args);
      if (!Object.hasOwn(ATTACHMENT_CATEGORIES, args.category)) {
        return text({ uploaded: false, error: `category "${args.category}" gibt es nicht`, categories: ATTACHMENT_CATEGORIES });
      }
      // Checked before the portal is asked anything at all.
      checkUpload(args.file);
      const c = await caseFor(id);
      if (c.status !== 'EDITING') {
        return text({ uploaded: false, status: c.status, error: `Die Periode ist im Status ${c.status} — Beilagen lassen sich nur einem Antrag im Status EDITING anhängen; es wurde nichts hochgeladen` });
      }
      // Read before the request, so that a file that cannot be read is an
      // ordinary error and not mistaken for a request that went out.
      const buffer = readFileSync(args.file);
      // For an upload the portal did not answer. A plain error here reads as
      // "not uploaded", and the retry it invites leaves the file twice.
      const unknown = extra => text({
        uploaded: 'unknown', business_id: id, ...extra,
        error: 'Auf das Hochladen kam keine Antwort des Portals — ob die Datei angehängt ist, ist offen. Nicht erneut hochladen, bevor eo_get_form die Beilagen der Periode gezeigt hat; fehlt die Datei dort, etwas später nochmals nachsehen, weil das Portal sie vielleicht noch verarbeitet',
      });
      let r;
      try {
        r = await api('POST', `/cases/${encodeURIComponent(id)}/attachments`, {
          multipart: {
            categoryId: args.category,
            attachment: { name: basename(args.file), mimeType: 'application/octet-stream', buffer },
          },
        });
      } catch (e) {
        if (answeredBeforeTheBackend(e)) throw e;
        return unknown({ detail: firstLine(e) });
      }
      if (answerWasLost(r)) return unknown(refusal(r));
      if (!r.ok) return text({ uploaded: false, ...refusal(r), error: 'Das Portal hat die Datei nicht angenommen' });
      await saveState();
      // The list is the evidence that it is there, not the answer to the POST.
      // When it cannot be read, the upload has still happened.
      let list;
      try { list = await attachments(id); } catch (e) {
        return text({
          uploaded: true, attachment: r.data, attachments: null,
          warning: `Die Datei ist hochgeladen, die Liste der Beilagen liess sich danach aber nicht lesen (${why(e)}) — nicht erneut hochladen; eo_get_form zeigt die Beilagen`,
        });
      }
      return text({ uploaded: true, attachment: r.data, attachments: list });
    }
    if (name === 'eo_delete_attachment') {
      const id = businessId(args);
      const want = String(args.attachment_id ?? '');
      const c = await caseFor(id);
      if (c.status !== 'EDITING') {
        return text({ deleted: false, status: c.status, error: `Die Periode ist im Status ${c.status} — Beilagen lassen sich nur aus einem Antrag im Status EDITING entfernen; es wurde nichts gelöscht` });
      }
      const before = await attachments(id);
      const hit = before.find(a => String(a.id) === want);
      if (!hit) return text({ deleted: false, error: `Die Periode hat keine Beilage mit der id "${want}" — es wurde nichts gelöscht`, attachments: before });
      const r = await api('DELETE', `/cases/${encodeURIComponent(id)}/attachments/${encodeURIComponent(hit.id)}`);
      if (!r.ok) return text({ deleted: false, ...refusal(r), error: 'Das Portal hat das Löschen abgelehnt' });
      const after = await attachments(id);
      const gone = !after.some(a => String(a.id) === want);
      await saveState();
      return text(gone
        ? { deleted: true, attachments: after }
        : { deleted: false, error: 'Das Portal hat das Löschen bestätigt, führt die Beilage aber weiterhin — bitte im Portal prüfen', attachments: after });
    }
    if (name === 'eo_submit') {
      const id = businessId(args);
      const c = await caseFor(id);
      // Nothing is sent for a case that is not a draft. A case past EDITING has
      // been confirmed already, and a second confirmation could prove nothing.
      if (c.status !== 'EDITING') {
        return text({
          submitted: false, status: c.status, ...(SUBMITTED.includes(c.status) ? { already_submitted: true } : {}),
          error: `Die Periode ist im Status ${c.status} (${STATUS_TEXT[c.status] || 'unbekannt'}), nicht EDITING — es wurde nichts gesendet`,
        });
      }
      const f = await form(id);
      if (!f) return text({ submitted: false, error: 'Für diese Periode gibt es noch kein Formular — es wurde nichts gesendet' });
      const list = await attachments(id);
      const missing = missingAttachments(f, list);
      const open = [
        ...(f.isServicePeriodValidated === true ? [] : ['Die Angaben zur Dienstperiode sind nicht als korrekt bestätigt (isServicePeriodValidated)']),
        ...(f.activity?.activityType ? [] : ['Es ist keine Tätigkeit gewählt (activity.activityType)']),
        ...missing.map(m => `Pflichtbeilage fehlt: ${m.category}${m.name ? ` (${m.name})` : ''}`),
      ];
      const periodAnswer = await api('GET', `/service-periods/${encodeURIComponent(id)}/${encodeURIComponent(c.servicePeriodVersion)}`);
      const summary = { business_id: id, period: periodAnswer.ok ? periodAnswer.data : null, form: f, attachments: list };
      if (open.length) {
        return text({ submitted: false, incomplete: open, error: 'Der Antrag ist nicht vollständig — es wurde nichts gesendet', ...summary });
      }
      if (args.confirm !== true) {
        return text({
          dry_run: true,
          message: 'Nicht eingereicht. So würde der Antrag an die Ausgleichskasse gehen. Zum tatsächlichen Einreichen eo_submit mit confirm:true aufrufen — das lässt sich nicht zurücknehmen.',
          ...summary,
        });
      }
      // From this request on the claim may be with the compensation office,
      // and that cannot be taken back. Nothing that goes wrong from here may
      // come out as a plain error: "ERROR: Die Fallübersicht liess sich nicht
      // lesen" after an accepted confirmation told the caller that an
      // irreversible step had failed when it had not.
      const unknown = (what, extra = {}) => text({
        submitted: 'unknown', business_id: id, ...extra,
        error: `${what} — ob der Antrag eingereicht ist, ist offen. eo_list_periods zeigt den Status der Periode: ASSIGNED heisst eingereicht. EDITING beweist so kurz danach nichts, weil das Portal die Bestätigung vielleicht noch verarbeitet — später nochmals nachsehen oder im Portal prüfen, bevor erneut eingereicht wird`,
      });
      let r;
      try {
        r = await api('POST', `/cases/${encodeURIComponent(id)}/confirm`, { json: { language: LANGUAGE } });
      } catch (e) {
        if (answeredBeforeTheBackend(e)) throw e;
        return unknown('Auf die Bestätigung kam keine Antwort des Portals', { detail: firstLine(e) });
      }
      if (answerWasLost(r)) return unknown(`Auf die Bestätigung kam keine Antwort des Portals, nur HTTP ${r.status}`, refusal(r));
      // The answer is not the outcome, neither way. A portal that accepted the
      // confirmation may not have acted on it. One that answered with an error
      // may have broken after its work was done, or refuse this confirmation
      // because an earlier one went through. So the case list is asked again,
      // whatever the answer was.
      const said = `Das Portal hat die Bestätigung ${r.ok ? 'angenommen' : `mit HTTP ${r.status} beantwortet`}`;
      const answer = r.ok ? { portal: r.data ?? r.text } : refusal(r);
      let now;
      try { now = (await cases()).find(x => x.businessId === id); } catch (e) {
        await saveState();
        return unknown(`${said}, der Status der Periode liess sich danach aber nicht lesen (${why(e)})`, answer);
      }
      await saveState();
      const draft = now?.status === 'EDITING';
      // Not submitted is what both have to say, the answer and the list. After
      // a yes, a draft in the list may just not have been worked on yet.
      if (draft && !r.ok) {
        return text({ submitted: false, ...answer, error: 'Das Portal hat die Bestätigung abgelehnt — der Antrag ist nicht eingereicht' });
      }
      // After an error it takes a state that means the office has the claim:
      // ERROR is not EDITING either.
      if (r.ok ? now && !draft : SUBMITTED.includes(now?.status)) {
        return text({
          submitted: true, business_id: id, status: now.status, status_text: STATUS_TEXT[now.status] || null,
          compensation_office: now.assignedCompensationOffice ?? null,
          ...(r.ok ? {} : { ...answer, warning: `${said}, führt die Periode aber als eingereicht — nicht erneut einreichen` }),
        });
      }
      return unknown(`${said}, führt die Periode danach aber ${now ? `im Status ${now.status}` : 'nicht mehr'}`, { ...(now ? { status: now.status } : {}), ...answer });
    }
    return failed({ error: `unknown tool ${name}` });
  } catch (e) {
    if (e instanceof LoginRequired) {
      return text({ status: 'login_required', message: 'Im EO-Portal ist niemand angemeldet — bitte zuerst eo_login.' });
    }
    if (e instanceof NotRegistered) return text({ status: 'not_registered', message: NOT_REGISTERED });
    // Not e.message as it is: a failed browser call of any kind carries a call
    // log (addresses, and for a request its headers). What a browser that does
    // not start has to say ("Browser logs:") stays, because it is the reason.
    return { content: [{ type: 'text', text: 'ERROR: ' + withoutCallLog(e) }], isError: true };
  } finally {
    // Whatever happened, the next caller gets its turn.
    release();
  }
});

await server.connect(new StdioServerTransport());

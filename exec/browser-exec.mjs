// APEX browser executor v2 — runs a JSON job in a real Chromium, step by step,
// with automatic route fallback.
//
// Routes, in order:
//   1. runner            — the GitHub Actions runner's own IP, desktop browser
//   2. runner-mobile     — same runner, mobile viewport + mobile UA (lighter surface)
//   3. alt_routes[]      — per-job lighter surfaces (search page, public endpoint, mobile site)
//   4. cloud_profile     — the user's saved browser profile; only an Instinct agent can drive it,
//                          so the executor stops here with fallback.next = "cloud_profile"
//
// A block is detected from the HTTP status and the page content, never from the site name.
//
// Input : JOB_B64 env (base64 JSON) or argv[2] = path to job.json
// Output: runs/<job id>/result.json + one JPEG screenshot per step, per route
import fs from 'fs';
import path from 'path';

const ROOT = process.cwd();
const jobArg = process.argv[2];
const raw = process.env.JOB_B64
  ? Buffer.from(process.env.JOB_B64, 'base64').toString('utf8')
  : fs.readFileSync(jobArg, 'utf8');
const job = JSON.parse(raw);

const JOB_ID = (job.id || 'job-' + Date.now()).replace(/[^a-zA-Z0-9_.-]/g, '-').slice(0, 60);
const OUT = path.join(ROOT, 'runs', JOB_ID);
fs.mkdirSync(OUT, { recursive: true });

const MAX_SECONDS = Math.min(Number(job.max_seconds || 240), 600);
const START = Date.now();
const deadline = () => Date.now() - START > MAX_SECONDS * 1000;
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

const DESKTOP = job.viewport || { width: 1280, height: 800 };
const MOBILE = { width: 412, height: 915 };
const DESKTOP_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MOBILE_UA = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';

// ---------- browser ----------
async function launch() {
  let chromium;
  try {
    ({ chromium } = await import('playwright'));
  } catch {
    ({ chromium } = await import('playwright-core'));
  }
  const opts = { args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-blink-features=AutomationControlled'] };
  if (process.env.CHROME_PATH) opts.executablePath = process.env.CHROME_PATH;
  return chromium.launch(opts);
}

// ---------- block detection: status + content, never the site name ----------
const BLOCK_SIGNALS = [
  { kind: 'captcha', re: /(robot check|enter the characters you see|i'?m not a robot|verify you are human|unusual traffic|checking your browser|press\s*&\s*hold|أنا لست روبوت|لست روبوت|تحقق من أنك لست روبوت|التحقق الأمني|اضغط مع الاستمرار)/i },
  { kind: 'access_denied', re: /(access denied|you have been blocked|request blocked|too many requests|عذرًا! حدث خطأ|حدث خطأ عند محاولة معالجة طلبك|تم حظر|الوصول مرفوض)/i },
];
const BLOCK_STATUS = [403, 429, 503];

async function detectBlock(page, status) {
  const body = await page.evaluate(() => (document.body ? document.body.innerText.slice(0, 8000) : '')).catch(() => '');
  const title = await page.title().catch(() => '');
  const flat = (body + ' ' + title).replace(/\s+/g, ' ');
  const hit = BLOCK_SIGNALS.find((s) => s.re.test(flat));
  const badStatus = status && BLOCK_STATUS.includes(status);
  if (badStatus || hit) {
    return {
      blocked: true,
      kind: hit ? hit.kind : 'http_' + status,
      evidence: (badStatus ? 'HTTP ' + status + '. ' : '') + flat.slice(0, 180),
      url: page.url(),
    };
  }
  return null;
}

// ---------- stop detection: the places the flow hands the step back to the user ----------
const TEXT_SIGNALS = [
  { need: 'phone_code', re: /(enter the (one[- ]time |verification )?code|verification code|one[- ]time code|we sent (you )?a code|sent to your (phone|mobile)|رمز التحقق|كود التحقق|رمز التأكيد|أدخل الرمز|أرسلنا (لك )?رمز)/i },
  { need: 'phone_number', re: /(enter your (phone|mobile) number|mobile number|phone number to continue|رقم الموبايل|رقم الهاتف|أدخل رقم)/i },
  { need: 'login', re: /(sign in to continue|log in to continue|please sign in|you must be logged in|تسجيل الدخول للمتابعة|يجب تسجيل الدخول|سجل الدخول)/i },
];

async function detectStop(page) {
  let dom = { otp: false, password: false, tel: false };
  try {
    dom = await page.evaluate(() => {
      const vis = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
      };
      const q = (s) => [...document.querySelectorAll(s)];
      const otp = q('input').some((i) =>
        vis(i) && (i.autocomplete === 'one-time-code' ||
          /otp|verif/i.test(i.name + ' ' + i.id) ||
          (/code/i.test(i.name + ' ' + i.id) && Number(i.maxLength) > 0 && Number(i.maxLength) <= 8)));
      return {
        otp,
        password: q('input[type="password"]').some(vis),
        tel: q('input[type="tel"]').some(vis),
      };
    });
  } catch { /* mid-navigation */ }

  const body = await page.evaluate(() => (document.body ? document.body.innerText.slice(0, 20000) : '')).catch(() => '');
  const flat = body.replace(/\s+/g, ' ');
  const hit = (need) => TEXT_SIGNALS.find((s) => s.need === need && s.re.test(flat));
  const url = page.url();
  const short = flat.length < 2600;
  const authUrl = /\/(login|signin|sign-in|logon|auth|ap\/signin|session)/i.test(url);

  if (dom.otp) return { need: 'phone_code', why: 'page shows a one-time-code input' };
  if (hit('phone_number') && dom.tel) return { need: 'phone_number', why: 'page asks for a phone number' };
  if (dom.password && (authUrl || (short && hit('login')))) return { need: 'login', why: 'sign-in form blocking the page' };
  return null;
}

const ASK = {
  captcha: 'الموقع طلب تحقق بشري وأنا مش بقدر أعديه لوحدي. افتح اللينك ده وعدّيه، وبعدها قولّي أكمل.',
  phone_code: 'الموقع بعت كود تحقق على الموبايل. ابعتلي الكود اللي وصلك وأنا أكمل من مكاني.',
  phone_number: 'الموقع طلب رقم موبايل عشان يكمل. قولّي الرقم اللي تحب أستخدمه وأنا أكمل.',
  login: 'الموقع طلب تسجيل دخول. محتاج بيانات الحساب عشان أكمل.',
};

// ---------- steps ----------
function shotter(page) {
  let n = 0;
  return async (label, prefix) => {
    if (job.shots === false) return null;
    const name = String(label || 'step').replace(/[^a-zA-Z0-9_.-]/g, '-').slice(0, 40);
    const file = path.join(OUT, `${prefix}-${String(++n).padStart(2, '0')}-${name}.jpg`);
    try {
      await page.screenshot({ path: file, type: 'jpeg', quality: 70, fullPage: false, animations: 'disabled' });
      return { file: path.relative(ROOT, file), label: name };
    } catch (e) {
      return { error: String(e.message || e) };
    }
  };
}

async function runStep(page, step, data) {
  const t0 = Date.now();
  const op = step.op;
  let note = '';
  switch (op) {
    case 'goto': {
      const resp = await page.goto(step.url, { waitUntil: step.wait_until || 'domcontentloaded', timeout: step.timeout || 45000 });
      note = `HTTP ${resp ? resp.status() : '?'} ${page.url()}`;
      return { op, ms: Date.now() - t0, note, status: resp ? resp.status() : null };
    }
    case 'fill_secret': {
      const v = (job.secrets || {})[step.name];
      if (!v) throw new Error('missing secret: ' + step.name);
      await page.locator(step.selector).first().fill(String(v));
      note = `filled secret ${step.name}`;
      break;
    }
    case 'fill':
      await page.locator(step.selector).first().fill(String(step.value ?? ''));
      note = `filled ${step.selector}`;
      break;
    case 'type':
      await page.locator(step.selector).first().type(String(step.value ?? ''), { delay: 40 });
      note = `typed ${step.selector}`;
      break;
    case 'click':
      await page.locator(step.selector).first().click({ timeout: step.timeout || 20000 });
      note = `clicked ${step.selector}`;
      if (step.wait_after) await page.waitForLoadState(step.wait_after).catch(() => {});
      break;
    case 'press':
      await page.locator(step.selector || 'body').first().press(step.key || 'Enter');
      note = `pressed ${step.key || 'Enter'}`;
      break;
    case 'select':
      await page.locator(step.selector).first().selectOption(step.value);
      note = `selected ${step.value}`;
      break;
    case 'wait':
      await page.waitForTimeout(Math.min(Number(step.ms || 1000), 30000));
      note = `waited ${step.ms || 1000}ms`;
      break;
    case 'wait_selector':
      await page.locator(step.selector).first().waitFor({ state: step.state || 'visible', timeout: step.timeout || 25000 });
      note = `saw ${step.selector}`;
      break;
    case 'scroll':
      await page.evaluate((y) => window.scrollBy(0, y), Number(step.y || 800));
      note = `scrolled ${step.y || 800}`;
      break;
    case 'extract': {
      const v = await page.evaluate(({ selector, attr, index }) => {
        const els = [...document.querySelectorAll(selector)];
        const el = index ? els[index] : els[0];
        if (!el) return null;
        if (attr) return el.getAttribute(attr);
        return (el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ');
      }, { selector: step.selector, attr: step.attr || null, index: step.index || 0 });
      data[step.as || 'value'] = v;
      note = `${step.as || 'value'} = ${String(v).slice(0, 120)}`;
      break;
    }
    case 'extract_list': {
      const list = await page.evaluate(({ selector, fields, limit }) => {
        return [...document.querySelectorAll(selector)].slice(0, limit || 10).map((el) => {
          const row = {};
          for (const [k, sel] of Object.entries(fields || {})) row[k] = (el.querySelector(sel)?.innerText || '').trim().replace(/\s+/g, ' ');
          row.href = el.querySelector('a')?.href || null;
          return row;
        });
      }, { selector: step.selector, fields: step.fields || {}, limit: step.limit || 10 });
      data[step.as || 'list'] = list;
      note = `${list.length} items`;
      break;
    }
    case 'text': {
      const t = await page.evaluate((sel) => {
        const el = sel ? document.querySelector(sel) : document.body;
        return el ? (el.innerText || '').replace(/\n{3,}/g, '\n\n').slice(0, 8000) : '';
      }, step.selector || null);
      data[step.as || 'text'] = t;
      note = `${t.length} chars`;
      break;
    }
    case 'shot':
      note = 'screenshot only';
      break;
    case 'assert': {
      const ok = await page.evaluate(({ selector, contains }) => {
        const el = document.querySelector(selector);
        if (!el) return false;
        return contains ? (el.innerText || '').includes(contains) : true;
      }, { selector: step.selector, contains: step.contains || null });
      if (!ok) throw new Error(`assert failed: ${step.selector}`);
      note = `assert ok ${step.selector}`;
      break;
    }
    default:
      throw new Error(`unknown op: ${op}`);
  }
  return { op, ms: Date.now() - t0, note };
}

// ---------- one route ----------
async function runRoute(browser, route, index) {
  const prefix = String.fromCharCode(97 + index); // a, b, c ...
  const ctx = await browser.newContext({
    viewport: route.mobile ? MOBILE : DESKTOP,
    userAgent: route.mobile ? MOBILE_UA : DESKTOP_UA,
    locale: job.locale || 'ar-EG',
    extraHTTPHeaders: { 'Accept-Language': 'ar-EG,ar;q=0.9,en;q=0.8' },
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(25000);
  const shot = shotter(page);
  const rec = { route: route.name, status: 'ok', steps: [], data: {}, shots: [], block: null, needs_user: null, error: null };
  const t0 = Date.now();
  const steps = Array.isArray(job.steps) ? job.steps.map((s) => ({ ...s })) : [];
  if (route.url && steps[0] && steps[0].op === 'goto') steps[0].url = route.url;

  for (let i = 0; i < steps.length; i++) {
    if (deadline()) { rec.status = 'timeout'; rec.error = `exceeded ${MAX_SECONDS}s`; break; }
    const step = steps[i];
    const safe = { ...step };
    if (safe.value !== undefined) safe.value = '***(' + String(safe.value).length + ' chars)';
    let info;
    try {
      info = await runStep(page, step, rec.data);
      info.ok = true;
    } catch (e) {
      info = { op: step.op, ok: false, error: String(e.message || e).slice(0, 300), ms: 0 };
      log(route.name, 'step failed', i, info.error);
    }
    const s = await shot(step.label || step.op, prefix);
    const entry = { i, ...safe, ...info, url: page.url() };
    if (s && s.file) { entry.shot = s.file; rec.shots.push(s.file); }
    rec.steps.push(entry);

    // a block ends this route; the caller moves to the next one
    const block = await detectBlock(page, info.status);
    if (block) {
      const bs = await shot('blocked', prefix);
      if (bs && bs.file) rec.shots.push(bs.file);
      rec.status = 'blocked';
      rec.block = block;
      break;
    }

    const stop = await detectStop(page);
    if (stop) {
      const ss = await shot('stop-' + stop.need, prefix);
      if (ss && ss.file) rec.shots.push(ss.file);
      rec.status = 'needs_user';
      rec.needs_user = { ...stop, ask: ASK[stop.need] };
      break;
    }

    if (!info.ok && step.required !== false) { rec.status = 'error'; rec.error = info.error; break; }
  }

  rec.ms = Date.now() - t0;
  rec.final_url = page.url();
  rec.title = await page.title().catch(() => null);
  await ctx.close().catch(() => {});
  return rec;
}

// ---------- main ----------
const routes = [{ name: 'runner' }];
if (job.mobile_fallback !== false) routes.push({ name: 'runner-mobile', mobile: true });
for (const alt of (job.alt_routes || [])) routes.push({ name: alt.name || 'alt-' + alt.url.slice(0, 20), url: alt.url, mobile: !!alt.mobile });

const result = {
  job_id: JOB_ID,
  goal: job.goal || '',
  status: 'error',
  route_used: null,
  engine: 'playwright+chromium',
  started_at: new Date(START).toISOString(),
  attempts: [],
  data: {},
  needs_user: null,
  fallback: null,
  shots: [],
  error: null,
};

let browser;
try {
  browser = await launch();
  for (let i = 0; i < routes.length; i++) {
    if (deadline()) break;
    log('route', routes[i].name);
    const rec = await runRoute(browser, routes[i], i);
    result.attempts.push({
      route: rec.route,
      status: rec.status,
      ms: rec.ms,
      final_url: rec.final_url,
      title: rec.title,
      block: rec.block,
      needs_user: rec.needs_user ? rec.needs_user.need : null,
      error: rec.error,
      shots: rec.shots,
      steps: rec.steps.map((s) => ({ op: s.op, ok: s.ok, ms: s.ms, note: s.note, error: s.error, shot: s.shot })),
    });
    if (rec.status === 'ok' || rec.status === 'needs_user') {
      result.status = rec.status;
      result.route_used = rec.route;
      result.data = rec.data;
      result.needs_user = rec.needs_user;
      result.shots = rec.shots;
      result.final_url = rec.final_url;
      result.title = rec.title;
      break;
    }
    if (rec.status === 'timeout') { result.status = 'timeout'; result.error = rec.error; break; }
    result.error = rec.error;
  }
  // nothing worked on this machine: the next route is the user's own browser profile
  if (!result.route_used) {
    result.status = result.status === 'timeout' ? 'timeout' : 'blocked';
    result.fallback = {
      next: 'cloud_profile',
      why: 'every runner route came back blocked or failed',
      how: 'an Instinct agent runs the same job on the user saved browser profile and writes runs/<job id>/result.json with route_used="cloud_profile"',
    };
    const last = result.attempts[result.attempts.length - 1];
    result.site_block = last && last.block ? { url: last.final_url, evidence: last.block.evidence } : null;
    result.shots = (last && last.shots) || [];
  }
} catch (e) {
  result.status = 'error';
  result.error = String(e.message || e).slice(0, 500);
} finally {
  if (browser) await browser.close().catch(() => {});
}

result.finished_at = new Date().toISOString();
result.ms = Date.now() - START;
fs.writeFileSync(path.join(OUT, 'result.json'), JSON.stringify(result, null, 2));

if (job.callback_url) {
  try {
    const images = [];
    for (const rel of result.shots.slice(0, 6)) {
      images.push({ file: rel, b64: fs.readFileSync(path.join(ROOT, rel)).toString('base64') });
    }
    const headers = { 'content-type': 'application/json' };
    if (process.env.CALLBACK_SECRET) headers['x-apex-signature'] = process.env.CALLBACK_SECRET;
    const r = await fetch(job.callback_url, { method: 'POST', headers, body: JSON.stringify({ job_id: JOB_ID, result, images }) });
    result.callback = { status: r.status };
    fs.writeFileSync(path.join(OUT, 'result.json'), JSON.stringify(result, null, 2));
  } catch (e) {
    result.callback = { error: String(e.message || e).slice(0, 200) };
  }
}

console.log(JSON.stringify({
  job_id: JOB_ID,
  status: result.status,
  route_used: result.route_used,
  attempts: result.attempts.map((a) => a.route + ':' + a.status),
  ms: result.ms,
}));
process.exit(result.status === 'error' ? 2 : 0);

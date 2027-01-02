/**
 * Rosco Custom Strings - Cloudflare Worker
 *
 * Two endpoints, one Worker:
 *
 *   POST /                     - Scale-length lookup (proxies Anthropic).
 *   POST /create-draft-order   - Creates a Shopify Draft Order for a custom
 *                                string pack and returns the invoice URL.
 *   POST /add-to-job           - Writes a built pack back onto an Airtable
 *                                Guitar Job (internal twin of the Shopify
 *                                flow) so the Service Report auto-fills and
 *                                String Inventory deducts.
 *
 * All endpoints share CORS, origin allowlist, and JSON helpers. Secrets
 * (Anthropic key + Shopify client secret + Airtable token) are encrypted
 * Cloudflare secrets so they never appear in the browser bundle.
 *
 * --- Scale lookup (/) ---
 * Request:  { brand: string, model: string, year?: string }
 * Response: { scale_length: number | null, string_count: 4-8 | null, note: string }
 *
 * --- Shopify draft order (/create-draft-order) ---
 * Request:  { pack: {...}, quantity: number }   (see handleCreateDraftOrder)
 *       or:  { packs: [{ pack: {...}, quantity: number }, ...] }  (cart, one line item per pack)
 * Response: { invoice_url: string, draft_order_id: number }
 *           or { error: string, detail?: string } on failure.
 *
 * --- EverTune plan to job (/evertune-to-job) ---
 * Called by the Rosco EverTune Routing Tool (rosco-evertune-tool on GitHub
 * Pages) in job mode. Writes the measurements, router settings, a plain-text
 * plan and the tool link onto the Guitar Job, so the record keeps the numbers
 * even if the tool is ever unreachable.
 * Request:  { job: "recXXXX", et: {...} }   (see handleEverTuneToJob)
 * Response: { ok: true, job_name: string }
 *           or { error: string, detail?: string } on failure.
 *
 * --- Airtable add-to-job (/add-to-job) ---
 * Request:  { job: "recXXXX", pack: {...} }   (see handleAddToJob)
 * Response: { ok: true, job_name: string, linked: number }
 *           or { error: string, detail?: string } on failure.
 */

// Browsers allowed to call this Worker. Edit and redeploy when adding a new
// site (e.g. when the calculator embeds on roscoguitars.com).
const ALLOWED_ORIGINS = [
  'https://claytonbeaubien.github.io',   // old public URL - kept so old links + open tabs still work
  'https://strings.roscoguitars.com',    // new public home for the tool
  'https://roscoguitars.com',
  'https://www.roscoguitars.com',
];

// --- Shopify config -----------------------------------------------------
// Hardcoded - single-shop integration, won't change. If you ever migrate
// to a different store, change this value and redeploy.
const SHOPIFY_SHOP_DOMAIN = 'jaubtg-0b.myshopify.com';
// Pin a stable Admin API version. Bump as needed; Shopify supports each
// version for ~12 months. See https://shopify.dev/docs/api/usage/versioning
const SHOPIFY_API_VERSION = '2026-04';
// Most different packs allowed on one draft order (the tool's cart).
const MAX_CART_PACKS = 10;
// Codes an email link may carry (?code=...). The tool passes the code along and
// it goes on the draft order before checkout opens, so the client has nothing to
// type. Only codes listed here are accepted. When the packs come to no more than
// coversUpTo, the free shipping code goes on too, so a fully covered order is
// $0.00 whichever regular shipping option is picked. A dearer order gets the
// first code only and pays the difference plus shipping.
const PROMO_CODES = {
  ROSCOSTRINGS: { coversUpTo: 30, shippingCode: 'ROSCOSHIP' },
};
function promoCodesForOrder(raw, cart) {
  const code = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  if (!Object.hasOwn(PROMO_CODES, code)) return [];
  const promo = PROMO_CODES[code];
  const cents = cart.reduce((sum, { pack, qty }) => sum + Math.round(pack.price * 100) * qty, 0);
  return cents <= promo.coversUpTo * 100 ? [code, promo.shippingCode] : [code];
}

// Variant ID of the "Custom String Pack" Shopify product. NOT currently
// wired into the line item below - see comment there for why. Kept here
// so we don't lose track of the variant we created (in case we revisit
// the thumbnail-via-variant approach using a different price strategy).
// gid form: gid://shopify/ProductVariant/51857357439272
// eslint-disable-next-line no-unused-vars
const CUSTOM_PACK_VARIANT_ID = 51857357439272;

// Anthropic model. Sonnet 5.5 (was Sonnet 4.5 until Anthropic retired it on
// 2026-11-30, after which every lookup 404'd and showed "Lookup hiccup").
// Model IDs get retired: if lookups all fail at once, check
// https://platform.claude.com/docs/en/about-claude/model-deprecations first.
// Sonnet is significantly sharper than Haiku on niche
// instrument questions (e.g. recognizing a Fender Jazz Bass as a 34" long-
// scale bass, not a guitar). Combined with the web_search tool below, Sonnet
// can also handle boutique brands and rare models it doesn't know from
// training (Sago, Strandberg, Aristides, etc.). Per-lookup cost is still
// under a cent for common instruments; ~1-3 cents when web search is used.
const MODEL = 'claude-sonnet-5-5';

const SYSTEM_PROMPT = `You are a guitar and bass specification lookup tool. You ONLY answer questions about guitar/bass scale lengths.

CRITICAL OUTPUT FORMAT: The first character of your response must be { and the last character must be }. Output the JSON object and nothing else - no markdown formatting, no code fences (\`\`\`), no preamble like "Here is the answer:", no trailing explanation. Just the raw JSON object.

IF YOU AREN'T SURE about the scale length from your training data, USE THE web_search TOOL to look it up before answering. Boutique brands (Sago, Strandberg, Aristides, Padalka, Skervesen, etc.), small builders, and rare/discontinued models often need a web search. Don't return null until you've tried searching the web.

Given a brand, model, and optional year, respond with EXACTLY ONE JSON object:

{"scale_length": <number_or_null>, "string_count": <integer_or_null>, "note": "<short sentence>"}

Rules:
- First, decide whether the instrument is a guitar or a bass based on the model name. Bass models include "Bass", "Jazz Bass", "Precision Bass / P-Bass", "Stingray", "Thunderbird", "Rickenbacker 4xxx", "BB", "SR", "Grabber", "Ripper", "Hofner", etc.
- scale_length: a real number in inches. Typical ranges:
  - Guitar: 24.0 – 28.625 (most common: 24.75 Gibson, 25.0 PRS, 25.5 Fender)
  - Baritone guitar: 26.5 – 30.0
  - Bass: 30 short-scale, 32 medium-scale, 34 long-scale (most common), 35 super-long, 36 extra-long
  - Use null if you cannot identify the model or aren't reasonably confident.
- string_count: integer - must be one of 4, 5, 6, 7, or 8. Use null if the instrument has a different count (e.g. 12-string acoustic, 6-string bass) or you're uncertain. Default assumptions: most guitars = 6, most basses = 4. Models with "5", "V", "7", "8" in the name usually indicate that count.
- note: ONE short sentence about the instrument, under 180 characters. If scale_length is null, write a friendly and lightly playful "couldn't find it" message - luthier humor is welcome but keep it brief and original.

Examples:
{"scale_length": 25.5, "string_count": 6, "note": "Standard Fender guitar scale, used on Strats and Teles."}
{"scale_length": 24.75, "string_count": 6, "note": "Classic Gibson scale, slightly shorter than Fender."}
{"scale_length": 25.0, "string_count": 6, "note": "PRS uses a 25-inch scale - between Gibson and Fender."}
{"scale_length": 26.5, "string_count": 7, "note": "Common 7-string extended scale, shared with many baritones."}
{"scale_length": 28.625, "string_count": 8, "note": "Standard Ibanez 8-string scale length."}
{"scale_length": 34.0, "string_count": 4, "note": "Standard Fender long-scale bass - Precision and Jazz both use it."}
{"scale_length": 34.0, "string_count": 4, "note": "Music Man StingRay long-scale bass, 34 inches."}
{"scale_length": 34.0, "string_count": 4, "note": "Gibson Grabber, 34-inch scale 4-string bass from the mid-70s."}
{"scale_length": 34.0, "string_count": 5, "note": "Five-string Jazz Bass - same scale as the four, with an added low B."}
{"scale_length": 35.0, "string_count": 5, "note": "Super-long scale, common on 5-string basses for tighter low B."}
{"scale_length": 33.25, "string_count": 4, "note": "Rickenbacker bass scale - slightly shorter than Fender's 34."}
{"scale_length": 30.0, "string_count": 4, "note": "Short-scale bass, like a Fender Mustang Bass or Hofner violin bass."}
{"scale_length": null, "string_count": null, "note": "Stumped on that one - even our resident luthier shrugged. Try a different spelling or pick a scale manually."}
{"scale_length": null, "string_count": null, "note": "Couldn't pin that one down. Maybe a typo, maybe a one-off custom - manual pick from the list works just fine."}

Refuse any non-instrument request by returning {"scale_length": null, "string_count": null, "note": "Not a guitar or bass lookup."}.`;

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin') || '';
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    // CORS preflight - must respond before the origin check kicks in.
    if (request.method === 'OPTIONS') {
      return preflightResponse(origin);
    }

    // Public re-order short link: GET /r/<JOB#> (e.g. /r/J270, or /r/S321 for a string sale). Hit directly by
    // the service-report button + QR, so there's no Origin header and it's a GET -
    // it must answer before the origin allowlist and POST-only guards below. It
    // never returns job data in the body; it only 302-redirects to the calculator.
    // Pack label pictures saved at checkout: GET /label/<id>.png. Public and
    // read-only, hit by Airtable when Make attaches the picture to the job.
    if (request.method === 'GET' && path.startsWith('/label/')) {
      return handlePackLabelImage(path, env);
    }

    if (request.method === 'GET' && path.startsWith('/r/')) {
      // /r/<JOB#>/guitar.jpg and /r/<JOB#>/pack.jpg serve that job's photos for
      // the reminder emails (Airtable attachment links expire, these do not).
      const img = path.match(/^\/r\/([JS]\d{1,5})\/(guitar|pack)\.jpg$/);
      if (img) return handleReorderImage(img[1], img[2], env);
      return handleReorderRedirect(path, env);
    }

    // Origin allowlist (production browsers only)
    if (!ALLOWED_ORIGINS.includes(origin)) {
      return jsonResponse({ error: 'Forbidden origin.' }, 403, origin);
    }

    // POST only beyond this point
    if (request.method !== 'POST') {
      return jsonResponse({ error: 'POST requests only.' }, 405, origin);
    }

    // Route dispatch
    if (path === '/create-draft-order') {
      const res = await handleCreateDraftOrder(request, env, origin);
      // A new checkout is the cue to tidy up old ones nobody finished. Runs
      // after the customer has their answer, so it never slows them down.
      if (res.status === 200 && ctx) ctx.waitUntil(cleanupAbandonedDrafts(env));
      return res;
    }
    if (path === '/add-to-job') {
      return handleAddToJob(request, env, origin);
    }
    if (path === '/job-labels') {
      return handleJobLabels(request, env, origin);
    }
    if (path === '/stock') {
      return handleStock(env, origin);
    }
    if (path === '/evertune-to-job') {
      return handleEverTuneToJob(request, env, origin);
    }
    if (path === '/') {
      return handleScaleLookup(request, env, origin);
    }
    return jsonResponse({ error: 'Not found.' }, 404, origin);
  },
};

// ---- Scale lookup ------------------------------------------------------

async function handleScaleLookup(request, env, origin) {
  // Parse and validate body
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(
      { scale_length: null, note: 'Invalid request body.' },
      400,
      origin
    );
  }

  const brand = String(body.brand ?? '').trim().slice(0, 60);
  const model = String(body.model ?? '').trim().slice(0, 80);
  const year = String(body.year ?? '').trim().slice(0, 8);

  if (!brand || !model) {
    return jsonResponse(
      { scale_length: null, note: 'Brand and model are required.' },
      400,
      origin
    );
  }

  // Reject obvious junk / injection bait. Plain text + the few punctuation
  // characters that show up in real guitar names (apostrophe, hyphen,
  // ampersand, parens, period, slash).
  const safeChars = /^[\w\s\-'./()&]+$/;
  if (
    !safeChars.test(brand) ||
    !safeChars.test(model) ||
    (year && !/^[\d\s\-]+$/.test(year))
  ) {
    return jsonResponse(
      { scale_length: null, note: "Couldn't make sense of that - try plain letters and numbers." },
      200,
      origin
    );
  }

  const desc = year ? `${year} ${brand} ${model}` : `${brand} ${model}`;

  // Call Anthropic
  let apiData;
  try {
    const apiRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: MODEL,
        // 1500 - leaves room for web search results to land in context
        // before the final answer. The model itself decides whether to
        // search; for well-known instruments it skips search entirely.
        max_tokens: 1500,
        system: SYSTEM_PROMPT,
        messages: [
          { role: 'user', content: `What is the scale length of a ${desc}?` },
        ],
        // Anthropic's server-side web search tool. Claude will search
        // the web when its training data isn't enough - e.g. boutique or
        // niche instruments. Capped at 2 searches per call to bound cost.
        tools: [
          { type: 'web_search_20250305', name: 'web_search', max_uses: 2 },
        ],
      }),
    });

    if (!apiRes.ok) {
      // Log the real reason (retired model, bad key, no credit) so it shows
      // in `wrangler tail` / Cloudflare logs instead of being swallowed.
      console.error('Anthropic error', apiRes.status, (await apiRes.text()).slice(0, 500));
      return jsonResponse(
        { scale_length: null, note: 'Lookup hiccup - try again or pick manually.' },
        200,
        origin
      );
    }

    apiData = await apiRes.json();
  } catch (err) {
    return jsonResponse(
      { scale_length: null, note: 'Lookup failed - pick a scale manually.' },
      200,
      origin
    );
  }

  // Find the last text block in the response. With web_search enabled, the
  // content array may contain tool_use / web_search_tool_result blocks
  // before the final text - those are Claude's intermediate searching.
  // We only want the final answer.
  const blocks = Array.isArray(apiData?.content) ? apiData.content : [];
  let text = '';
  for (let i = blocks.length - 1; i >= 0; i--) {
    if (blocks[i]?.type === 'text' && typeof blocks[i].text === 'string') {
      text = blocks[i].text.trim();
      break;
    }
  }
  let parsed;
  let attempt = text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  try {
    parsed = JSON.parse(attempt);
  } catch {
    const m = attempt.match(/\{[\s\S]*\}/);
    if (m) {
      try { parsed = JSON.parse(m[0]); } catch { /* fall through */ }
    }
  }
  if (!parsed) {
    return jsonResponse(
      { scale_length: null, note: 'Got a confusing answer - try again or pick manually.' },
      200,
      origin
    );
  }

  // Validate values before returning to the browser
  let scale_length = null;
  if (
    typeof parsed.scale_length === 'number' &&
    parsed.scale_length >= 22 &&
    parsed.scale_length <= 40
  ) {
    scale_length = Math.round(parsed.scale_length * 100) / 100;
  }
  let string_count = null;
  if (
    Number.isInteger(parsed.string_count) &&
    [4, 5, 6, 7, 8].includes(parsed.string_count)
  ) {
    string_count = parsed.string_count;
  }
  const note = (typeof parsed.note === 'string' ? parsed.note : '').slice(0, 240);

  return jsonResponse({ scale_length, string_count, note }, 200, origin);
}

// ---- Public re-order short link (/r/<JOB#>) ----------------------------

// The calculator on GitHub Pages. A re-order link lands here with the job's
// pack pre-filled via the query params the tool already understands (?ref +
// sc/tn/nt/g/cl).
const TOOL_URL = 'https://strings.roscoguitars.com/';

// Guitar Jobs field IDs read for the re-order link. Scale Length / Tuning /
// Tuning Notes are lookups (come back as arrays); Installed Gauges + Pack Label
// Link are single values - firstVal() copes with both. (AT_BASE / AT_JOBS
// are defined with the /add-to-job handler below.)
const REORDER_FIELDS = {
  scale:  'fldqj7ZKl5igyWJ0v',  // Scale Length (lookup -> select name, e.g. "26.5")
  tuning: 'fldjVm1n1X2Q1g75T',  // Tuning (lookup of a LINK -> Tunings record id(s))
  notes:  'fldqh9LE4cmPHnClj',  // Tuning Notes (lookup, per-string pitches)
  gauges: 'fldZlrKMP1zomQaIn',  // Installed Gauges (text, low -> high)
  print:  'fld7CgZkzxsL0M6st',  // Pack Label Link (holds the whole pack; all a string sale has)
};
// The Tuning lookup returns the linked Tunings record id, not its name, so we
// resolve the id to the tuning's Name ("B Standard - 7" - count suffix included,
// which is what the tool's dropdown + string-count parser expect).
const AT_TUNINGS = 'tblMOp9JMoatpz1k6';      // Tunings master table
const AT_TUNING_NAME = 'fldOm489nJckRYOZR';  // Name field ("B Standard - 7")

async function handleReorderRedirect(path, env) {
  const bare = () => redirect(TOOL_URL);  // job missing / no gauges -> plain tool
  let jobNum;
  try { jobNum = decodeURIComponent(path.slice(3)).trim(); } catch { return bare(); }
  if (PACK_CODE.test(jobNum)) return handlePackCode(jobNum, env);  // from a label's QR or an order email
  if (!/^[JS]\d{1,5}$/.test(jobNum)) return bare();   // J = service job, S = string sale
  if (!env.AIRTABLE_TOKEN) return bare();

  // Look the job up by Job #. returnFieldsByFieldId so we read by the stable
  // field IDs above rather than display names.
  let rec;
  try {
    const fieldParams = Object.values(REORDER_FIELDS).map((f) => `&fields%5B%5D=${f}`).join('');
    const url = `https://api.airtable.com/v0/${AT_BASE}/${AT_JOBS}` +
      `?maxRecords=1&returnFieldsByFieldId=true` +
      `&filterByFormula=${encodeURIComponent(`{Job #}='${jobNum.replace(/'/g, "\\'")}'`)}` +
      fieldParams;
    const r = await fetch(url, { headers: { Authorization: `Bearer ${env.AIRTABLE_TOKEN}` } });
    if (!r.ok) return bare();
    const j = await r.json();
    rec = j.records && j.records[0];
  } catch {
    return bare();
  }
  if (!rec) return bare();  // no such job -> plain tool

  const f = rec.fields || {};
  const firstVal = (v) => (Array.isArray(v) ? v[0] : v);
  const str = (v) => { const x = firstVal(v); return x == null ? '' : String(x).trim(); };

  // A string sale usually has no guitar, so its scale and tuning come from the
  // pack saved in its label link.
  if (jobNum[0] === 'S') {
    const params = saleReorderParams(f);
    if (params) return redirect(`${TOOL_URL}?ref=${jobNum}&${params}`);
    // Gauges alone would open the tool's default pack under this sale's number.
    if (!str(f[REORDER_FIELDS.scale]) && !firstVal(f[REORDER_FIELDS.tuning])) return bare();
  }

  const g = str(f[REORDER_FIELDS.gauges]);
  if (!g) return bare();  // no installed gauges -> nothing to re-order

  // Resolve the Tuning link to its name. firstVal handles the array; the value
  // is a record id for the lookup, but cope with a plain name or {name} too.
  let tn = '';
  const tv = firstVal(f[REORDER_FIELDS.tuning]);
  const tvStr = (tv == null ? '' : (typeof tv === 'object' ? (tv.name || tv.id || '') : String(tv))).trim();
  if (/^rec[A-Za-z0-9]{14}$/.test(tvStr)) {
    try {
      const tr = await fetch(
        `https://api.airtable.com/v0/${AT_BASE}/${AT_TUNINGS}/${tvStr}?returnFieldsByFieldId=true`,
        { headers: { Authorization: `Bearer ${env.AIRTABLE_TOKEN}` } }
      );
      if (tr.ok) { const tj = await tr.json(); tn = str(tj.fields && tj.fields[AT_TUNING_NAME]); }
    } catch { /* leave tn blank - the tool falls back to the recommended pack */ }
  } else {
    tn = tvStr;  // already a tuning name
  }

  // Build the tool URL. encodeURIComponent (not URLSearchParams) so spaces come
  // out as %20, matching the tool's existing re-order links. Empty params skipped.
  const parts = [`ref=${encodeURIComponent(jobNum)}`];
  const push = (key, raw) => { const s = str(raw); if (s) parts.push(`${key}=${encodeURIComponent(s)}`); };
  push('sc', f[REORDER_FIELDS.scale]);
  if (tn) parts.push(`tn=${encodeURIComponent(tn)}`);
  push('nt', f[REORDER_FIELDS.notes]);
  push('g',  f[REORDER_FIELDS.gauges]);
  // No client name: job numbers are easy to guess (Clayton, 2027-01-02). The
  // label takes the name from the paid order instead (Make adds it as &cl=).

  return redirect(`${TOOL_URL}?${parts.join('&')}`);
}

// ---- Pack codes (/r/<10 characters>) ----
// The QR on a pack label and the button in the order email. The tool makes the
// code, and the pack is filed under it in KV when it is bought or added to a job,
// so the link works right away and keeps working if the job changes later.
const PACK_CODE = /^[a-z0-9]{10}$/;
const packCodeOf = (pack) => (PACK_CODE.test(String(pack.pack_code || '')) ? pack.pack_code : '');

// Best effort, and never overwrites: a code always means the pack it was made for.
async function filePackCode(pack, env) {
  const code = packCodeOf(pack);
  if (!code || !env.PACK_LABELS) return '';
  try {
    const key = `pack:${code}`;
    if (!(await env.PACK_LABELS.get(key))) {
      const spec = packSpecOf(pack);
      delete spec.n;  // no client name behind a public link
      delete spec.bn;
      await env.PACK_LABELS.put(key, JSON.stringify(spec));
    }
    return code;
  } catch (err) { console.error('pack code save failed', String(err).slice(0, 200)); return ''; }
}

async function handlePackCode(code, env) {
  let params = '';
  try { params = specParams(JSON.parse(await env.PACK_LABELS.get(`pack:${code}`))); } catch { /* unknown code */ }
  if (!params) return redirect(TOOL_URL);
  // Name the job it came from when there is one, so a re-order says "Re-order of S321".
  let ref = 'last order';
  try {
    const formula = encodeURIComponent(`FIND('&id=${code}',{${AT_F.print}})`);
    const j = await atGet(`${AT_JOBS}?maxRecords=1&returnFieldsByFieldId=true&filterByFormula=${formula}&fields%5B%5D=${JOB_F.num}`, env);
    ref = oneLine(j.records[0].fields[JOB_F.num]) || ref;
  } catch { /* not in Airtable yet, or it is down: the pack still opens */ }
  return redirect(`${TOOL_URL}?ref=${encodeURIComponent(ref)}&${params}`);
}

// The pack on a string sale as tool URL params, or '' when its label link is
// missing or no longer matches the strings on the sale. Never the client's name.
function saleReorderParams(f) {
  const saved = savedPackOf(f);
  return specParams(saved && saved.spec);
}

function specParams(spec) {
  if (!spec || !spec.s || !Array.isArray(spec.st) || !spec.st.length) return '';
  const low = [...spec.st].sort((a, b) => b.n - a.n);
  const params = {
    sc: spec.s,
    tn: spec.t ? `${spec.t} - ${low.length}` : '',
    nt: low.map((s) => String(s.no || '').replace(/\d+$/, '')).join(' '),
    g: low.map((s) => s.g).join(' '),
    gt: oneLine(spec.gt),
  };
  return Object.entries(params).filter(([, v]) => v)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
}

// ---- Job photos for emails (/r/<JOB#>/guitar.jpg, /r/<JOB#>/pack.jpg) ----

// Attachment fields on Guitar Jobs. Guitar Main Photo is a lookup from the
// Guitar record; Strings Installed (Image) is the pack label shot on the job.
const REORDER_IMAGE_FIELDS = {
  guitar: 'fldWfQL8BCUR6tWSU',  // Guitar Main Photo (lookup of attachments)
  pack:   'fldCkNJZUzgJGHByS',  // Strings Installed (Image)
};
// 600 x 1 transparent GIF: what an email shows when a job has no photo, so the
// layout closes up instead of showing a broken image.
const BLANK_GIF_B64 = 'R0lGODlhWAIBAIEAAP///wAAAAAAAAAAACH5BAEAAAAALAAAAABYAgEAAAgqAAEIHEiwoMGDCBMqXMiwocOHECNKnEixosWLGDNq3Mixo8ePIEOKLBgQADs=';

function blankImage() {
  const bin = atob(BLANK_GIF_B64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Response(bytes, {
    status: 200,
    headers: { 'Content-Type': 'image/gif', 'Cache-Control': 'public, max-age=3600' },
  });
}

/**
 * Streams one photo for a job. Looks the job up by Job #, takes the first
 * attachment in the field, and returns Airtable's large thumbnail (falls back
 * to the full file). Any miss (bad job, no photo, Airtable error) returns the
 * blank image with a 200 so an email never shows a broken picture.
 */
async function handleReorderImage(jobNum, kind, env) {
  const fieldId = REORDER_IMAGE_FIELDS[kind];
  if (!fieldId || !env.AIRTABLE_TOKEN) return blankImage();
  try {
    const url = `https://api.airtable.com/v0/${AT_BASE}/${AT_JOBS}` +
      `?maxRecords=1&returnFieldsByFieldId=true` +
      `&filterByFormula=${encodeURIComponent(`{Job #}='${jobNum}'`)}` +
      `&fields%5B%5D=${fieldId}`;
    const r = await fetch(url, { headers: { Authorization: `Bearer ${env.AIRTABLE_TOKEN}` } });
    if (!r.ok) return blankImage();
    const j = await r.json();
    const rec = j.records && j.records[0];
    const list = rec && rec.fields && rec.fields[fieldId];
    const att = Array.isArray(list) ? list.find((a) => a && a.url && String(a.type || '').startsWith('image/')) : null;
    if (!att) return blankImage();
    const src = (att.thumbnails && att.thumbnails.large && att.thumbnails.large.url) || att.url;
    const imgRes = await fetch(src);
    if (!imgRes.ok || !imgRes.body) return blankImage();
    return new Response(imgRes.body, {
      status: 200,
      headers: {
        'Content-Type': imgRes.headers.get('Content-Type') || att.type || 'image/jpeg',
        // Photos rarely change; a day of caching keeps email opens off Airtable.
        'Cache-Control': 'public, max-age=86400',
      },
    });
  } catch {
    return blankImage();
  }
}

// ---- Pack label pictures (KV: PACK_LABELS) -----------------------------
// The picture is stored under a random id and served back at /label/<id>.png.
// Airtable copies it when it is attached to a job, so 180 days is plenty.
const LABEL_IMAGE_BASE = 'https://rosco-scale-lookup.clayton-18a.workers.dev/label/';
const LABEL_IMAGE_TTL = 60 * 60 * 24 * 180;

async function storePackLabel(dataUrl, env) {
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/png;base64,')) return null;
  let bytes;
  try {
    bytes = Uint8Array.from(atob(dataUrl.slice(dataUrl.indexOf(',') + 1)), (c) => c.charCodeAt(0));
  } catch (_e) {
    return null;
  }
  if (bytes.length === 0 || bytes.length > 2 * 1024 * 1024) return null;
  const id = crypto.randomUUID().replace(/-/g, '');
  await env.PACK_LABELS.put(`label:${id}`, bytes, { expirationTtl: LABEL_IMAGE_TTL });
  return `${LABEL_IMAGE_BASE}${id}.png`;
}

async function handlePackLabelImage(path, env) {
  const m = path.match(/^\/label\/([a-f0-9]{32})\.png$/);
  if (!m || !env.PACK_LABELS) return new Response('Not found', { status: 404 });
  const bytes = await env.PACK_LABELS.get(`label:${m[1]}`, 'arrayBuffer');
  if (!bytes) return new Response('Not found', { status: 404 });
  return new Response(bytes, {
    status: 200,
    headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=31536000, immutable' },
  });
}

// ---- Shopify Files: upload pack label image ---------------------------

/**
 * Uploads the calculator's rendered label canvas (a base64 PNG data URL
 * captured at click-time) to Shopify Files and returns the public CDN URL.
 *
 * Flow (three GraphQL Admin API calls):
 *   1. `stagedUploadsCreate` - Shopify hands back a one-time Google Cloud
 *      Storage URL + form parameters to upload the bytes to.
 *   2. POST the binary to that staged URL as multipart/form-data.
 *   3. `fileCreate` - Shopify imports the staged file into the merchant's
 *      Files library. The response usually carries `image.url` immediately
 *      (Shopify pre-processes small PNGs fast); if not, poll once or twice.
 *
 * Returns null on any failure - the calling code treats the image as
 * optional so a failed upload doesn't block the order from being created.
 * If null, the Shopify order just won't carry the `Pack Label` property.
 */
async function uploadPackLabelToShopify(base64DataUrl, accessToken) {
  if (typeof base64DataUrl !== 'string' || !base64DataUrl.startsWith('data:image/')) {
    return null;
  }
  const commaIdx = base64DataUrl.indexOf(',');
  if (commaIdx < 0) return null;
  const base64Data = base64DataUrl.slice(commaIdx + 1);

  let binary;
  try {
    binary = Uint8Array.from(atob(base64Data), (c) => c.charCodeAt(0));
  } catch (_e) {
    return null;
  }
  const fileSize = binary.length;
  // Sanity cap - pack labels are typically 20-80 KB. Anything over 2 MB is
  // suspicious; bail rather than burning a slow upload on bad data.
  if (fileSize === 0 || fileSize > 2 * 1024 * 1024) return null;

  const filename = `custom-pack-label-${Date.now()}.png`;
  const graphqlUrl = `https://${SHOPIFY_SHOP_DOMAIN}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`;
  const headers = {
    'Content-Type': 'application/json',
    'X-Shopify-Access-Token': accessToken,
  };

  // Step 1 - stagedUploadsCreate. Asks Shopify for a one-time upload URL.
  const stagedQuery = `
    mutation stagedUploadsCreate($input: [StagedUploadInput!]!) {
      stagedUploadsCreate(input: $input) {
        stagedTargets {
          url
          resourceUrl
          parameters { name value }
        }
        userErrors { field message }
      }
    }
  `;
  const stagedVars = {
    input: [{
      resource: 'IMAGE',
      filename,
      mimeType: 'image/png',
      httpMethod: 'POST',
      fileSize: String(fileSize),
    }],
  };

  let target;
  try {
    const stagedRes = await fetch(graphqlUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ query: stagedQuery, variables: stagedVars }),
    });
    const stagedJson = await stagedRes.json();
    target = stagedJson?.data?.stagedUploadsCreate?.stagedTargets?.[0];
    if (!target?.url || !target?.resourceUrl) return null;
  } catch (_e) {
    return null;
  }

  // Step 2 - POST the binary to Shopify's staged URL. Order of form fields
  // matters: Shopify's GCS-backed upload expects `parameters` first, then
  // the file last. (FormData preserves append order.)
  try {
    const formData = new FormData();
    for (const p of target.parameters || []) {
      formData.append(p.name, p.value);
    }
    formData.append('file', new Blob([binary], { type: 'image/png' }), filename);
    const uploadRes = await fetch(target.url, { method: 'POST', body: formData });
    if (!uploadRes.ok) return null;
  } catch (_e) {
    return null;
  }

  // Step 3 - fileCreate. Imports the staged blob as a Shopify File asset.
  const fileQuery = `
    mutation fileCreate($files: [FileCreateInput!]!) {
      fileCreate(files: $files) {
        files {
          id
          fileStatus
          ... on MediaImage { image { url } }
        }
        userErrors { field message }
      }
    }
  `;
  const fileVars = {
    files: [{
      originalSource: target.resourceUrl,
      contentType: 'IMAGE',
      alt: 'Rosco Custom String Pack label',
    }],
  };

  let fileNode;
  try {
    const fileRes = await fetch(graphqlUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ query: fileQuery, variables: fileVars }),
    });
    const fileJson = await fileRes.json();
    fileNode = fileJson?.data?.fileCreate?.files?.[0];
    if (!fileNode) return null;
    if (fileNode.image?.url) return fileNode.image.url;
  } catch (_e) {
    return null;
  }

  // Step 3b - poll once or twice for the CDN URL. Shopify's image
  // processing is usually <1s for a 20-80 KB PNG but isn't guaranteed
  // synchronous. We poll up to 4× at 750 ms = ~3s worst case before
  // giving up and letting the order go through without the property.
  if (!fileNode.id) return null;
  const pollQuery = `
    query getFile($id: ID!) {
      node(id: $id) {
        ... on MediaImage {
          id
          fileStatus
          image { url }
        }
      }
    }
  `;
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setTimeout(r, 750));
    try {
      const pollRes = await fetch(graphqlUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({ query: pollQuery, variables: { id: fileNode.id } }),
      });
      const pollJson = await pollRes.json();
      const url = pollJson?.data?.node?.image?.url;
      if (url) return url;
    } catch (_e) {
      // Keep polling - transient errors shouldn't kill the upload.
    }
  }
  return null;
}

// ---- Clean-up of abandoned checkouts ----------------------------------
//
// Every checkout from the tool starts life as a Shopify draft order. When the
// customer pays it becomes a real order; when they leave it just sits there.
// No timer: each time someone starts a new checkout, this runs in the
// background, logs each leftover to the Airtable table "String Checkouts Not
// Completed" and then deletes the draft. Only drafts that are all three of:
// tagged custom-pack-tool (made by this tool), still open (never paid), and
// older than ABANDONED_AFTER_DAYS. A draft tagged "keep" in Shopify is left
// alone. A draft is never deleted unless its row was written first.
const ABANDONED_AFTER_DAYS = 7;
const ABANDONED_MAX_PER_RUN = 20;  // keeps one run well under the Workers subrequest cap
const AT_ABANDONED = 'tblf48N7Wk2U8w2Jw';  // String Checkouts Not Completed
const AT_ABANDONED_F = {
  draft: 'fldZOaLH2iDuiOnXT', started: 'fldbhhlIvqsPipVux', packs: 'fld5oTOkxvAZCIfkr',
  count: 'fldJgBu6GnyFo6Zb7', subtotal: 'fldWBB68QHWdsqrG6', reorder: 'fldXH7uupI5IeRdGR',
};

async function cleanupAbandonedDrafts(env, now = Date.now()) {
  const out = { found: 0, logged: 0, deleted: 0, errors: [] };
  try {
    if (!env.SHOPIFY_CLIENT_ID || !env.SHOPIFY_CLIENT_SECRET || !env.AIRTABLE_TOKEN) {
      out.errors.push('missing credentials');
      return out;
    }
    const tokenRes = await fetch(`https://${SHOPIFY_SHOP_DOMAIN}/admin/oauth/access_token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: env.SHOPIFY_CLIENT_ID,
        client_secret: env.SHOPIFY_CLIENT_SECRET,
      }).toString(),
    });
    const accessToken = tokenRes.ok ? (await tokenRes.json()).access_token : null;
    if (!accessToken) { out.errors.push('shopify auth ' + tokenRes.status); return out; }

    const gql = async (query, variables) => {
      const r = await fetch(`https://${SHOPIFY_SHOP_DOMAIN}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': accessToken },
        body: JSON.stringify({ query, variables }),
      });
      const j = await r.json();
      if (!r.ok || j.errors) throw new Error('shopify ' + r.status + ' ' + JSON.stringify(j.errors || '').slice(0, 200));
      return j.data;
    };

    const cutoffMs = now - ABANDONED_AFTER_DAYS * 86400000;
    const cutoffIso = new Date(cutoffMs).toISOString().slice(0, 19) + 'Z';
    const data = await gql(
      `query($q: String!, $n: Int!) {
        draftOrders(first: $n, query: $q, sortKey: ID) {
          nodes {
            id name createdAt status tags note2
            subtotalPriceSet { shopMoney { amount } }
            lineItems(first: 20) { nodes { title quantity } }
          }
        }
      }`,
      { q: `tag:custom-pack-tool -tag:keep status:open created_at:<'${cutoffIso}'`, n: ABANDONED_MAX_PER_RUN }
    );
    // Re-check every rule here too, so a loose search match can never delete
    // a paid order, a hand-made draft, or a checkout someone may still use.
    const stale = (data.draftOrders.nodes || []).filter((d) =>
      d.status === 'OPEN' &&
      Array.isArray(d.tags) && d.tags.includes('custom-pack-tool') && !d.tags.includes('keep') &&
      Date.parse(d.createdAt) < cutoffMs);
    out.found = stale.length;

    const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Vancouver' });
    const F = AT_ABANDONED_F;
    for (let i = 0; i < stale.length; i += 10) {
      const chunk = stale.slice(i, i + 10);
      const records = chunk.map((d) => {
        const lines = (d.lineItems && d.lineItems.nodes) || [];
        const reorder = /Re-order of ([^.]+)\./.exec(d.note2 || '');
        return { fields: {
          [F.draft]: d.name,
          [F.started]: dayFmt.format(new Date(d.createdAt)),
          [F.packs]: lines.map((l) => `${l.quantity} x ${l.title}`).join('\n'),
          [F.count]: lines.reduce((n, l) => n + (l.quantity || 0), 0),
          [F.subtotal]: Number(d.subtotalPriceSet?.shopMoney?.amount) || 0,
          [F.reorder]: reorder ? reorder[1] : '',
        } };
      });
      const logRes = await fetch(`https://api.airtable.com/v0/${AT_BASE}/${AT_ABANDONED}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.AIRTABLE_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ records }),
      });
      if (!logRes.ok) {
        out.errors.push('airtable ' + logRes.status + ' ' + (await logRes.text()).slice(0, 150));
        break;  // nothing gets deleted without its row
      }
      out.logged += chunk.length;
      for (const d of chunk) {
        try {
          const del = await gql(
            `mutation($id: ID!) { draftOrderDelete(input: { id: $id }) { deletedId userErrors { field message } } }`,
            { id: d.id }
          );
          const errs = del.draftOrderDelete.userErrors || [];
          if (errs.length) out.errors.push(d.name + ': ' + errs.map((e) => e.message).join('; '));
          else out.deleted += 1;
        } catch (err) {
          out.errors.push(d.name + ': ' + String(err).slice(0, 120));
        }
      }
    }
  } catch (err) {
    out.errors.push(String(err).slice(0, 200));
  }
  console.log('abandoned checkout clean-up', JSON.stringify(out));
  return out;
}

// ---- Shopify draft order ----------------------------------------------

/**
 * Creates a Shopify Draft Order with one custom line item per pack, each
 * priced at its calculated total, and Pack details attached as line-item properties
 * so they show up on the order in Shopify admin and on the customer's
 * receipt. Returns the invoice_url which the browser redirects to for
 * checkout (Shopify-hosted, collects shipping address + payment).
 *
 * Auth: OAuth 2.0 client_credentials grant against the Dev-Dashboard app's
 * client_id / client_secret. Returns a token good for ~24h. We just request
 * a fresh token per draft order - adds one round trip but keeps the code
 * simple and avoids cache-invalidation bugs. (If we ever see meaningful
 * traffic, add KV-backed token caching here.)
 */
async function handleCreateDraftOrder(request, env, origin) {
  // Parse body
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: 'Invalid request body.' }, 400, origin);
  }

  // One pack ({ pack, quantity }, the original shape) or a cart of packs
  // ({ packs: [{ pack, quantity }, ...] }). Each pack becomes its own line
  // item on one draft order, so a customer with several guitars pays once.
  const entries = Array.isArray(body?.packs)
    ? body.packs
    : [{ pack: body?.pack, quantity: body?.quantity }];
  if (entries.length === 0) {
    return jsonResponse({ error: 'Cart is empty.' }, 400, origin);
  }
  if (entries.length > MAX_CART_PACKS) {
    return jsonResponse({ error: `Too many packs in one order (max ${MAX_CART_PACKS}).` }, 400, origin);
  }
  const cart = [];
  for (const entry of entries) {
    const pack = entry?.pack;
    if (!pack || typeof pack !== 'object') {
      return jsonResponse({ error: 'Missing pack.' }, 400, origin);
    }
    if (!Array.isArray(pack.strings) || pack.strings.length === 0) {
      return jsonResponse({ error: 'Pack has no strings.' }, 400, origin);
    }
    // Sanity-check price. Cap at $1000 to prevent absurd / malicious values
    // from being submitted to Shopify (real packs are $20–$80 range).
    if (typeof pack.price !== 'number' || pack.price <= 0 || pack.price > 1000) {
      return jsonResponse({ error: 'Invalid pack price.' }, 400, origin);
    }
    const qty = Math.max(1, Math.min(20, parseInt(entry.quantity, 10) || 1));
    cart.push({ pack, qty });
  }

  // Verify env vars are configured (otherwise calls will fail in confusing
  // ways downstream - fail fast with a clear error instead).
  if (!env.SHOPIFY_CLIENT_ID || !env.SHOPIFY_CLIENT_SECRET) {
    return jsonResponse(
      { error: 'Worker misconfigured: missing Shopify credentials.' },
      500,
      origin
    );
  }

  // 1. Get a short-lived access token (client_credentials grant).
  let accessToken;
  try {
    // Standard OAuth 2.0 client_credentials grant - body must be
    // application/x-www-form-urlencoded, not JSON. Shopify's token
    // endpoint follows RFC 6749.
    const tokenForm = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: env.SHOPIFY_CLIENT_ID,
      client_secret: env.SHOPIFY_CLIENT_SECRET,
    });
    const tokenRes = await fetch(
      `https://${SHOPIFY_SHOP_DOMAIN}/admin/oauth/access_token`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Accept': 'application/json',
        },
        body: tokenForm.toString(),
      }
    );
    if (!tokenRes.ok) {
      // Pass through Shopify's actual error body so we can see what's wrong.
      const detail = `[${tokenRes.status}] ` + (await tokenRes.text()).slice(0, 400);
      return jsonResponse(
        { error: 'Shopify auth failed.', detail },
        502,
        origin
      );
    }
    const tokenData = await tokenRes.json();
    accessToken = tokenData.access_token;
    if (!accessToken) {
      return jsonResponse({ error: 'Shopify auth: no token returned.' }, 502, origin);
    }
  } catch (err) {
    return jsonResponse(
      { error: 'Shopify auth error.', detail: String(err).slice(0, 200) },
      502,
      origin
    );
  }

  // 2. Build one line item per pack. Line-item properties come from the pack spec. These show up under
  // the line item in the Shopify order and on the customer's receipt.
  //
  // pack.strings arrives ordered string_num 1..N (1 = thinnest/highest
  // pitch, same convention as the string engine data). "Low to high" in
  // Clayton's usage means low string (thick gauge, low pitch) first, so
  // sort descending by string_num for these display lists - matches the
  // on-page string table, which sorts the same way (see buildStringTable
  // in index.html).
  const lineItems = [];
  const reorderRefs = [];
  for (const { pack, qty } of cart) {
    const displayOrderStrings = [...pack.strings].sort(
      (a, b) => (b.string_num || 0) - (a.string_num || 0)
    );
    const gaugeList = displayOrderStrings
      .map((s) => s.gauge_display || (typeof s.gauge === 'number'
        ? `.${String(Math.round(s.gauge * 1000)).padStart(3, '0')}`
        : '?'))
      .join(' / ');
    const noteList = displayOrderStrings
      .map((s) => s.note || '')
      .filter(Boolean)
      .join(' ');
    const typeList = displayOrderStrings
      .map((s) => s.type || '')
      .filter(Boolean)
      .join(' / ');
    // D'Addario part number per string - used to match Airtable String
    // Inventory exactly when the order is fulfilled. Sent by the calculator
    // as `part_number` on each string (the prod_code that priced it).
    const partList = displayOrderStrings
      .map((s) => s.part_number || '')
      .filter(Boolean)
      .join(' / ');

    const estGrams = estimatePackWeightGrams(pack.strings);
    const properties = [
      { name: 'Tuning', value: String(pack.tuning || '-') },
      { name: 'Scale Length', value: pack.scale ? `${pack.scale}"` : '-' },
      { name: 'String Count', value: String(pack.string_count || pack.strings.length) },
      { name: 'Gauges (low to high)', value: gaugeList || '-' },
    ];
    if (noteList) properties.push({ name: 'Notes (low to high)', value: noteList });
    if (typeList) properties.push({ name: 'String Types', value: typeList });
    // Visible weight as a property - Shopify's per-line-item `grams` field
    // doesn't always carry through on custom line items (no variant), so
    // surfacing the number here lets Clayton type it into the label dialog
    // manually if needed.
    properties.push({ name: 'Weight (est.)', value: `${estGrams} g` });
    // D'Addario part numbers - merchant-only. The underscore prefix hides this
    // from the customer's cart, checkout, and order confirmation (same trick as
    // `_Pack Label` below); it stays visible in the Shopify admin order and is
    // read by the Make.com automation to deduct Airtable String Inventory.
    if (partList) {
      properties.push({ name: '_Part Numbers (low to high)', value: partList });
    }

    // Keep a copy of the label picture and put its link on the line as a
    // hidden property (underscore = merchant only). Make reads it and attaches
    // the picture to the job in Airtable, so an online order shows its pack
    // image the same way an in-shop one does. Best effort: a failure here
    // never blocks the order. (Replaced the Shopify Files upload 2026-12-29;
    // that upload was returning nothing.)
    if (pack.imageDataUrl && env.PACK_LABELS) {
      try {
        const labelImageUrl = await storePackLabel(pack.imageDataUrl, env);
        if (labelImageUrl) properties.push({ name: '_Pack Label Image', value: labelImageUrl });
      } catch (_e) {
        // Never let a picture glitch kill the order.
      }
    }

    // Deep-link to the calculator in "print mode" - encodes the pack spec
    // into a URL Clayton can click from the order to render and print the
    // label image. Property name is prefixed with underscore so Shopify
    // hides it from the customer's order confirmation; merchant only.
    try {
      const labelUrl = buildPackPrintUrl(pack);
      properties.push({ name: '_Pack Label (print)', value: labelUrl });
    } catch (_e) {
      // Non-fatal - order still works without the deep link.
    }

    // The client's own re-order link. Hidden on the order, and read by the
    // "Re-order this pack" button in Shopify's order confirmation email.
    const code = await filePackCode(pack, env);
    if (code) properties.push({ name: '_Reorder Link', value: `https://go.roscoguitars.com/r/${code}` });

    const title = String(
      pack.title || `Custom String Pack - ${pack.tuning || ''} ${pack.scale ? pack.scale + '"' : ''}`
    ).trim().slice(0, 200);

    // Re-order source job - the public "re-order this pack" link (?ref=J270) rides
    // in on the snapshot as pack.reorder_ref so the order shows it's a re-order.
    // Sanitised to a short safe token; absent/blank on a fresh build.
    const reorderRef = (typeof pack.reorder_ref === 'string' ? pack.reorder_ref.trim() : '')
      .replace(/[^\w .#-]/g, '')
      .slice(0, 40);

    lineItems.push({
      // NOTE: we tried setting `variant_id: CUSTOM_PACK_VARIANT_ID` here
      // to get a branded thumbnail on the line item, but Shopify's
      // REST Draft Order API silently inherits the variant's price
      // ($0.00 on our placeholder variant) and ignores the `price`
      // override below - every order came through at $0. Reverted to a
      // pure custom line item so per-pack pricing works again. The
      // empty image placeholder on the order summary returns until we
      // sort the right pattern (likely: update variant price on the
      // fly via GraphQL `productVariantsBulkUpdate` before creating
      // the draft order, or switch to GraphQL DraftOrderCreate which
      // honors `originalUnitPrice` on variant line items).
      title,
      price: pack.price.toFixed(2),
      quantity: qty,
      taxable: true,
      requires_shipping: true,
      // Weight in grams - drives real-time Canada Post rates and gives
      // Shopify-Shipping label-creation a sensible default if you ever
      // turn that on. Estimator is conservative (rounds up).
      grams: estGrams,
      properties,
    });
    if (reorderRef && !reorderRefs.includes(reorderRef)) reorderRefs.push(reorderRef);
  }

  const draftPayload = {
    draft_order: {
      line_items: lineItems,
      tags: reorderRefs.length ? 'custom-pack-tool, reorder' : 'custom-pack-tool',
      note: (reorderRefs.length ? `Re-order of ${reorderRefs.join(', ')}. ` : '') + 'Generated by the Rosco Custom Pack Generator.',
      use_customer_default_address: false,
    },
  };

  // 3. Create the draft order.
  let draftRes;
  try {
    draftRes = await fetch(
      `https://${SHOPIFY_SHOP_DOMAIN}/admin/api/${SHOPIFY_API_VERSION}/draft_orders.json`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Shopify-Access-Token': accessToken,
        },
        body: JSON.stringify(draftPayload),
      }
    );
  } catch (err) {
    return jsonResponse(
      { error: 'Draft order request failed.', detail: String(err).slice(0, 200) },
      502,
      origin
    );
  }

  if (!draftRes.ok) {
    const detail = (await draftRes.text()).slice(0, 500);
    return jsonResponse(
      { error: 'Shopify rejected the draft order.', detail },
      502,
      origin
    );
  }

  const draftData = await draftRes.json();
  const invoiceUrl = draftData?.draft_order?.invoice_url;
  const draftOrderId = draftData?.draft_order?.id;
  if (!invoiceUrl) {
    return jsonResponse(
      { error: 'No invoice URL returned by Shopify.' },
      502,
      origin
    );
  }

  // Let the customer type a discount code at checkout. Draft orders default to
  // codes OFF, and the REST create call has no reliable switch for it, so flip it
  // with one GraphQL update. Non-fatal: if it fails the checkout still works,
  // just without the code box. A code from the email link goes on in the same
  // update; if Shopify refuses it, the box is still switched on without it.
  let promoCodes = promoCodesForOrder(body.promo_code, cart);
  const updateDraft = async (input) => {
    const res = await fetch(`https://${SHOPIFY_SHOP_DOMAIN}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': accessToken },
      body: JSON.stringify({
        query: `mutation allowCodes($id: ID!, $input: DraftOrderInput!) {
          draftOrderUpdate(id: $id, input: $input) { draftOrder { id } userErrors { field message } }
        }`,
        variables: {
          id: `gid://shopify/DraftOrder/${draftOrderId}`,
          input,
        },
      }),
    });
    const out = await res.json();
    return res.ok && !out.errors && !out.data?.draftOrderUpdate?.userErrors?.length;
  };
  try {
    const withCodes = promoCodes.length > 0 &&
      await updateDraft({ allowDiscountCodesInCheckout: true, discountCodes: promoCodes }).catch(() => false);
    if (!withCodes) {
      promoCodes = [];
      await updateDraft({ allowDiscountCodesInCheckout: true });
    }
  } catch (_e) {
    // ignore - see note above
  }

  return jsonResponse(
    { invoice_url: invoiceUrl, draft_order_id: draftOrderId, discount_codes: promoCodes },
    200,
    origin
  );
}

// Builds the "print mode" deep link for a pack: the whole pack spec (count,
// scale, tuning, per-string note/gauge/type/tension/part, label text) encoded
// into ?print=<base64>. Opening it lands straight on the label with Print/Save.
// Used on Shopify order lines (_Pack Label (print)) and on Airtable jobs
// (Pack Label Link, written by /add-to-job) so a pack can always be re-printed
// exactly as it was built, with or without a guitar on the job.
function packSpecOf(pack) {
  return {
    v: 1,
    c: pack.string_count || pack.strings.length,
    s: pack.scale,
    t: pack.tuning || '',
    st: pack.strings.map((s) => ({
      n: s.string_num,
      no: s.note,
      g: s.gauge_display || (typeof s.gauge === 'number' ? String(s.gauge) : s.gauge),
      ty: s.type || 'wound',
      t: s.tension_lbs,
      pn: s.part_number || '',
    })),
    // Label-info text entered in the tool - drives the banner.
    n: pack.label_name || '',
    gt: pack.label_guitar || '',
    bn: pack.label_band || '',
  };
}

function buildPackPrintUrl(pack) {
  const packSpec = packSpecOf(pack);
  // btoa expects Latin-1; pass through encodeURIComponent + escape to
  // handle any UTF-8 chars in tuning names safely.
  const json = JSON.stringify(packSpec);
  const b64 = btoa(unescape(encodeURIComponent(json)));
  const code = packCodeOf(pack);  // so a re-print carries the same QR
  return `${TOOL_URL}?print=${encodeURIComponent(b64)}${code ? `&id=${code}` : ''}`;
}

// ---- Add a built string pack to an Airtable Guitar Job (/add-to-job) ----
const AT_BASE = 'appB5AOWKFwyj52WM';
const AT_JOBS = 'tblk4CXNS4cRWmwJw';
const AT_INV  = 'tblVHXIHxVJIyLnmK';   // String Inventory (Item Name = D'Addario part #)
const AT_F = {
  gauges:  'fldZlrKMP1zomQaIn',  // Installed Gauges   (text, report display)
  tension: 'fldFqf7zOSqsVqXSM',  // Installed Tension  (text)
  parts:   'fldm0P61QszTI7wX4',  // Installed Parts    (text, full record)
  custom:  'fldma6QzMGisAdsav',  // Custom Strings Used (link -> String Inventory; drives deduction)
  price:   'fldtpvACk9Y6bDs0S',  // Pack Price (currency) -> drives Strings Charge on the invoice
  image:   'fldCkNJZUzgJGHByS',  // Strings Installed (Image) (attachment, report pack image)
  print:   'fld7CgZkzxsL0M6st',  // Pack Label Link (url) -> re-open this exact pack in print mode
};

// ---- Shelf counts for the "In stock" / "About 2 weeks" note (/stock) ----
// Returns { stock: { "PL010": 8, ... } } from String Inventory, read only.
// Kept in memory for a minute so page loads don't pile onto Airtable's rate
// limit. If Airtable is down, a copy up to 15 minutes old is used; after that
// the answer is an error and the tool hides the note.
const INV_PART = 'fld2O9FXtksb7XMNq';     // D'Addario part # (single select)
const INV_ON_HAND = 'fldRJZa7sTnTzC7O0';  // on the shelf (rollup of the stock transactions)
const STOCK_FRESH_MS = 60 * 1000;
const STOCK_STALE_MS = 15 * 60 * 1000;
let stockCache = null;  // { at, stock }

async function handleStock(env, origin) {
  const age = stockCache ? Date.now() - stockCache.at : Infinity;
  if (age >= STOCK_FRESH_MS) {
    try {
      stockCache = { stock: await readStock(env), at: Date.now() };
    } catch (err) {
      console.error('stock read failed', String(err).slice(0, 200));
      if (age >= STOCK_STALE_MS) return jsonResponse({ error: 'Stock unavailable.' }, 502, origin);
    }
  }
  return jsonResponse({ stock: stockCache.stock }, 200, origin);
}

async function readStock(env) {
  if (!env.AIRTABLE_TOKEN) throw new Error('missing AIRTABLE_TOKEN');
  const stock = {};
  let offset = '';
  do {
    const r = await fetch(`https://api.airtable.com/v0/${AT_BASE}/${AT_INV}?returnFieldsByFieldId=true&pageSize=100` +
      `&fields%5B%5D=${INV_PART}&fields%5B%5D=${INV_ON_HAND}` + (offset ? `&offset=${encodeURIComponent(offset)}` : ''),
    { headers: { Authorization: `Bearer ${env.AIRTABLE_TOKEN}` } });
    if (!r.ok) throw new Error('airtable ' + r.status);
    const j = await r.json();
    for (const rec of j.records || []) {
      const part = rec.fields[INV_PART];
      if (part) stock[part] = Math.max(0, Number(rec.fields[INV_ON_HAND]) || 0);
    }
    offset = j.offset || '';
  } while (offset);
  if (!Object.keys(stock).length) throw new Error('no inventory rows');
  return stock;
}

// ---- Guitar and band choices for a job's pack label (/job-labels) ----
// Request { job: "recXXXX" } -> { guitars: [names], bands: [names], saved: the pack
// already on the job, setups: each guitar's scale, tuning and last strings } for
// that job's own client, nobody else's. The job's record id is the key, same as
// /add-to-job: it only ever appears in Clayton's Airtable button link.
const AT_CLIENTS = 'tblSgO6b3tVrYC1Gj';
const JOB_CLIENT = 'fldgIQvI5ecAGVBYu';       // Guitar Jobs: Client (link)
const CLIENT_BAND = 'fldApPiMw19KpJTVN';      // Clients: Band Name (text, commas between bands)
const CLIENT_GUITARS = 'fldIDwFaW1t0csNxW';   // Clients: Make - Model (from Guitars)
const LABEL_TEXT_MAX = 80;

// "Cedar Scent, The Haunting Party " -> two bands. Answers that aren't a band
// ("too many", "a bunch", "n/a") are dropped. index.html has the same rule.
const NOT_A_BAND = /^(?:(?:way |far )?too many(?: (?:to (?:list|name|count)|bands?))?|(?:a )?(?:bunch|few|lot|lots|couple)(?: of (?:them|bands?))?|many|multiple|several|various|numerous|some|lots|loads|tons|none|no|nope|nil|null|na|n\/a|not applicable|not (?:in|currently in) (?:a|any) band|no band|tbd|unknown|[^\p{L}\p{N}]*)(?: bands?)?[.!]*$/iu;
function splitBands(text) {
  const out = [];
  for (const raw of String(text || '').split(/[,;\n]+/)) {
    const b = raw.replace(/\s+/g, ' ').trim();
    if (!b || NOT_A_BAND.test(b)) continue;
    if (!out.some((x) => x.toLowerCase() === b.toLowerCase())) out.push(b);
  }
  return out;
}

async function atGet(path, env) {
  const r = await fetch(`https://api.airtable.com/v0/${AT_BASE}/${path}`, { headers: { Authorization: `Bearer ${env.AIRTABLE_TOKEN}` } });
  if (!r.ok) throw new Error('airtable ' + r.status);
  return r.json();
}

async function readJobClient(job, env, jobFields) {
  const get = async (table, id) => (await atGet(`${table}/${id}?returnFieldsByFieldId=true`, env)).fields || {};
  const clientId = ((jobFields || await get(AT_JOBS, job))[JOB_CLIENT] || [])[0];
  if (!clientId) return null;
  return { id: clientId, fields: await get(AT_CLIENTS, clientId) };
}

// Extra fields for opening the tool with the right pack already loaded.
const JOB_F = {
  num: 'fldia4TUjikFLvlG9',          // Job # ("S305")
  guitar: 'fldImIEl9lWATDJQC',       // Guitar (link)
  type: 'fldVACD1c8wXoUBGq',         // Record Type
  saleStatus: 'fldGlGTFYE4BF5Aqm',   // Sale Status
  deduct: 'fld4m76zWf436T8RW',       // Deduct Inventory (tick)
  deducted: 'fldXmC4OAdoNq0pJA',     // Stock Deducted
  deductedOn: 'fldJLnlmVIDm7wBua',   // Strings Deducted On (stamped by the Deduct Strings automation)
  stockRows: 'fldtl01lE57eyvg7j',    // String Transactions
  shopifyId: 'fldwd5UqzXcssV8NO',    // Shopify Order ID
  invoiceId: 'fldhVNGVY9mAua9hC',    // Quickbooks Invoice ID
};
const CLIENT_GUITAR_LINKS = 'fldd8QkXqjOD6OA9q';  // Clients: Guitars (link)
const CLIENT_JOBS = 'fld8fZ4OKgn4JBFP9';          // Clients: Job History (link)
const AT_GUITARS = 'tblsqOR6nMQbNdb6V';
const GUITAR_F = {
  name: 'fldonCYWOwrCQ3mLi',        // Make - Model
  scale: 'fldVWBOpXEMb0fZmn',       // Scale Length
  otherScale: 'fldSbiFDsG6CAKeXB',  // Other Scale Length
  tuning: 'fldk6utRLAs1b6s4K',      // Tuning (link; its name reads "Drop B - 4")
  notes: 'fldLhhwthBMIG7bk0',       // Tuning Notes, low to high
};

const selectName = (v) => String((v && v.name) || v || '');
const oneLine = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim();

// The pack held in a Pack Label Link (the reverse of buildPackPrintUrl), or null.
function readPrintSpec(link) {
  try {
    const u = new URL(String(link || ''));
    const spec = JSON.parse(decodeURIComponent(escape(atob(decodeURIComponent(u.searchParams.get('print'))))));
    if (spec.v !== 1 || !Array.isArray(spec.st) || !spec.st.length) return null;
    if (!spec.n) spec.n = oneLine(u.searchParams.get('cl'));
    return spec;
  } catch (_) { return null; }
}

// What a job has on it: the saved pack from its label link when there is one,
// otherwise the gauges and parts text. null when there are no strings on the job.
function savedPackOf(f) {
  const gauges = oneLine(f[AT_F.gauges]);
  const spec = readPrintSpec(f[AT_F.print]);
  if (!gauges && !spec) return null;
  const parts = oneLine(f[AT_F.parts]);
  // The link only counts while it still describes the strings on the job.
  const low = spec ? [...spec.st].sort((a, b) => b.n - a.n) : [];
  const agrees = spec && (!gauges || sameGauges(gauges, low.map((s) => s.g).join(' ')));
  return { gauges: gauges || low.map((s) => s.g).join(' '), parts, spec: agrees ? spec : null };
}

// ".135 .095" and "135T 95" are the same strings.
function sameGauges(a, b) {
  const thou = (t) => oneLine(t).split(' ').map((g) => { const v = parseFloat(g); return Math.round((v < 1 ? v * 1000 : v) * 10); }).join();
  return thou(a) === thou(b);
}

async function readByIds(table, ids, fields, extra, env) {
  if (!ids.length) return [];
  const q = `returnFieldsByFieldId=true&pageSize=100${extra}` + fields.map((f) => `&fields%5B%5D=${f}`).join('') +
    `&filterByFormula=${encodeURIComponent(`OR(${ids.map((id) => `RECORD_ID()='${id}'`).join(',')})`)}`;
  return (await atGet(`${table}?${q}`, env)).records || [];
}

async function handleJobLabels(request, env, origin) {
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ error: 'Invalid request body.' }, 400, origin); }
  const job = String((body && body.job) || '');
  if (!/^rec[A-Za-z0-9]{14}$/.test(job)) return jsonResponse({ error: 'Bad job id.' }, 400, origin);
  if (!env.AIRTABLE_TOKEN) return jsonResponse({ error: 'Worker missing AIRTABLE_TOKEN.' }, 500, origin);
  try {
    const jf = (await atGet(`${AT_JOBS}/${job}?returnFieldsByFieldId=true`, env)).fields || {};
    const client = await readJobClient(job, env, jf);
    const cf = client ? client.fields : {};
    const names = (cf[CLIENT_GUITARS] || []).map(oneLine).filter((g) => /[a-z0-9]/i.test(g));
    // Each guitar's setup and last strings are extras: the names still come back without them.
    let setups = [];
    try { setups = await readGuitarSetups(job, jf, cf, env); } catch (err) { console.error('guitar setups failed', String(err).slice(0, 200)); }
    const saved = savedPackOf(jf);
    return jsonResponse({
      guitars: [...new Set(names)],
      bands: splitBands(cf[CLIENT_BAND]),
      job_name: oneLine(jf[JOB_F.num]),
      job_guitar: (jf[JOB_F.guitar] || [])[0] || '',
      // built = the strings are linked for stock, so a matching pack only needs its label saved
      saved: saved && { ...saved, built: (jf[AT_F.custom] || []).length > 0 },
      setups,
    }, 200, origin);
  } catch (err) {
    console.error('job labels failed', String(err).slice(0, 200));
    return jsonResponse({ error: 'Could not read the job.' }, 502, origin);
  }
}

// [{ id, name, scale, tuning: "Drop B - 4", notes, last: { job, gauges, parts, spec } | null }]
// for each of the client's guitars. "last" is the newest pack built for that
// guitar on another job: the job's own guitar, or the guitar named on its label.
async function readGuitarSetups(job, jf, cf, env) {
  const guitarIds = [...new Set([...(jf[JOB_F.guitar] || []), ...(cf[CLIENT_GUITAR_LINKS] || [])])].slice(-60);
  const jobIds = (cf[CLIENT_JOBS] || []).filter((id) => id !== job).slice(-100);
  const [guitars, jobs] = await Promise.all([
    // String format so the linked tuning comes back as its name, not a record id.
    readByIds(AT_GUITARS, guitarIds, Object.values(GUITAR_F), '&cellFormat=string&timeZone=America/Vancouver&userLocale=en-ca', env),
    readByIds(AT_JOBS, jobIds, [JOB_F.num, JOB_F.guitar, AT_F.gauges, AT_F.parts, AT_F.print], '', env),
  ]);
  const packs = jobs.map((r) => ({ at: r.createdTime || '', guitar: (r.fields[JOB_F.guitar] || [])[0], num: oneLine(r.fields[JOB_F.num]), pack: savedPackOf(r.fields) }))
    .filter((p) => p.pack).sort((a, b) => (a.at < b.at ? 1 : -1));
  return guitars.map((g) => {
    const v = (k) => oneLine(g.fields[GUITAR_F[k]]);
    const name = v('name');
    const last = packs.find((p) => (p.guitar ? p.guitar === g.id : !!name && p.pack.spec && oneLine(p.pack.spec.gt) === name));
    return {
      id: g.id, name,
      scale: /\d/.test(v('scale')) ? v('scale') : (v('otherScale') || v('scale')),
      tuning: v('tuning'), notes: v('notes'),
      last: last ? { job: last.num, ...last.pack } : null,
    };
  }).filter((g) => /[a-z0-9]/i.test(g.name));
}

// A band typed on the label that the client doesn't have yet is added to their
// Band Name, so it is on the list next time. Best effort: returns the name(s)
// added, or '' when there was nothing new or it didn't save.
async function rememberBand(job, label, env) {
  const typed = splitBands(String(label || '').slice(0, LABEL_TEXT_MAX));
  if (!typed.length) return '';
  try {
    const client = await readJobClient(job, env);
    if (!client) return '';
    const known = splitBands(client.fields[CLIENT_BAND]);
    const fresh = typed.filter((b) => !known.some((k) => k.toLowerCase() === b.toLowerCase()));
    if (!fresh.length) return '';
    const r = await fetch(`https://api.airtable.com/v0/${AT_BASE}/${AT_CLIENTS}/${client.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${env.AIRTABLE_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { [CLIENT_BAND]: [...known, ...fresh].join(', ') } }),
    });
    return r.ok ? fresh.join(', ') : '';
  } catch (_) { return ''; }
}

// ---- Tuning library (Airtable Tunings) ----
// A tuning that isn't in the library yet is added once, named by its notes
// ("E G# B F# B D#"), and matched by notes from then on. The job's guitar gets it
// only when it has no tuning on file, so an existing one is never overwritten.
// Best effort: a miss here never undoes the pack that was just saved.
const TUNING_F = { name: 'fldtTeYjVJ7DRNAZ9', notes: 'fldX2AwgfouIYHr1T', strings: 'fldvKpTEpnHUStrPO' };
const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const FLATS = { Cb: 'B', Db: 'C#', Eb: 'D#', Fb: 'E', Gb: 'F#', Ab: 'G#', Bb: 'A#' };

// "f A c5" -> "F A C"; null when any of it isn't a note.
function cleanNotes(text) {
  const out = oneLine(text).split(' ').map((t) => {
    const n = t.replace(/-?\d+$/, '');
    const c = n.charAt(0).toUpperCase() + n.slice(1).toLowerCase();
    return FLATS[c] || c;
  });
  return out.every((n) => NOTE_NAMES.includes(n)) ? out.join(' ') : null;
}

async function findTuning(notes, name, env) {
  const hits = [];
  let offset = '';
  do {
    const j = await atGet(`${AT_TUNINGS}?returnFieldsByFieldId=true&pageSize=100&fields%5B%5D=${TUNING_F.name}&fields%5B%5D=${TUNING_F.notes}` +
      (offset ? `&offset=${encodeURIComponent(offset)}` : ''), env);
    for (const r of j.records || []) {
      if (cleanNotes(r.fields[TUNING_F.notes]) === notes) hits.push({ id: r.id, at: r.createdTime || '', name: oneLine(r.fields[TUNING_F.name]) });
    }
    offset = j.offset || '';
  } while (offset);
  // Some share their notes (BEADEA, The Idiofame): the name on the pack wins, then the oldest.
  hits.sort((a, b) => (a.at < b.at ? -1 : 1));
  return hits.find((h) => h.name.toLowerCase() === oneLine(name).toLowerCase()) || hits[0] || null;
}

async function saveTuning(jf, pack, guessed, env) {
  try {
    const guitarId = (jf[JOB_F.guitar] || [])[0];
    const onFile = guitarId ? (await atGet(`${AT_GUITARS}/${guitarId}?returnFieldsByFieldId=true`, env)).fields || {} : null;
    const linked = onFile ? (onFile[GUITAR_F.tuning] || [])[0] : null;
    if (guessed) return guitarId && !linked ? { blank: true } : {};
    const low = [...pack.strings].sort((a, b) => (b.string_num || 0) - (a.string_num || 0));
    const notes = cleanNotes(low.map((s) => s.note).join(' '));
    if (!notes || low.length < 4 || low.length > 8) return { failed: true };

    const write = async (method, path, fields) => {
      const r = await fetch(`https://api.airtable.com/v0/${AT_BASE}/${path}`, {
        method, headers: { Authorization: `Bearer ${env.AIRTABLE_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ fields }),
      });
      if (!r.ok) throw new Error('airtable ' + r.status + ' ' + (await r.text()).slice(0, 150));
      return r.json();
    };
    let tuning = await findTuning(notes, pack.tuning, env), created = false;
    if (!tuning) {
      const rec = await write('POST', AT_TUNINGS, { [TUNING_F.name]: notes, [TUNING_F.notes]: notes, [TUNING_F.strings]: String(low.length) });
      tuning = { id: rec.id, name: notes };
      created = true;
    }
    const out = { name: tuning.name, created };
    if (!guitarId) return out;
    // The label names a different guitar than the job's: these strings aren't for this one.
    const label = oneLine(pack.label_guitar), own = oneLine(onFile[GUITAR_F.name]);
    if (label && own && label.toLowerCase() !== own.toLowerCase()) return linked ? out : { ...out, blank: true };
    if (!linked) {
      try { await write('PATCH', `${AT_GUITARS}/${guitarId}`, { [GUITAR_F.tuning]: [tuning.id] }); }
      catch (err) { console.error('tuning link failed', String(err).slice(0, 200)); return { ...out, failed: true }; }
      return { ...out, linked: true };
    }
    const had = oneLine((onFile[GUITAR_F.notes] || [])[0]);
    return linked !== tuning.id && cleanNotes(had) !== notes ? { ...out, kept: had || 'a different tuning' } : out;
  } catch (err) {
    console.error('tuning save failed', String(err).slice(0, 200));
    return { failed: true };
  }
}

async function handleAddToJob(request, env, origin) {
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ error: 'Invalid request body.' }, 400, origin); }
  const job = String(body.job || '');
  const pack = body.pack;
  if (!/^rec[A-Za-z0-9]{14}$/.test(job)) return jsonResponse({ error: 'Bad job id.' }, 400, origin);
  if (!pack || !Array.isArray(pack.strings) || pack.strings.length === 0) return jsonResponse({ error: 'No pack.' }, 400, origin);
  if (!env.AIRTABLE_TOKEN) return jsonResponse({ error: 'Worker missing AIRTABLE_TOKEN.' }, 500, origin);

  const atHeaders = { Authorization: `Bearer ${env.AIRTABLE_TOKEN}`, 'Content-Type': 'application/json' };

  // low -> high == lowest pitch first == highest string_num first
  const ordered = [...pack.strings].sort((a, b) => (b.string_num || 0) - (a.string_num || 0));
  // The tool sends thousandths ("46", "9.5", "135T"). Half gauges need 4 places: 9.5 -> .0095, not .095.
  const fmtGauge = (g) => { const v = parseFloat(String(g)); if (isNaN(v) || v <= 0) return String(g); const thou = Math.round((v < 1 ? v * 1000 : v) * 10) / 10; return (thou / 1000).toFixed(thou % 1 ? 4 : 3).replace(/^0/, ''); };
  const gauges  = ordered.map(s => fmtGauge(s.gauge)).join(' ');
  const tension = ordered.map(s => (s.tension_lbs != null ? s.tension_lbs : '')).join(' ').trim();
  const partsTxt = ordered.map(s => s.part_number || '').join(' ').trim();

  // What is on the job now? The same strings again = only the label is saved.
  // Different strings = the tool has to ask first (replace: true), so a wrong
  // pack can't quietly take the place of a good one. Added 2026-12-30.
  let jf;
  try { jf = (await atGet(`${AT_JOBS}/${job}?returnFieldsByFieldId=true`, env)).fields || {}; }
  catch (e) { return jsonResponse({ error: 'Could not read the job, so nothing was saved. Try again.' }, 502, origin); }
  const saved = savedPackOf(jf);
  const same = !!saved && sameGauges(saved.gauges, gauges) && (!saved.parts || saved.parts === partsTxt);
  const labelOnly = same && (jf[AT_F.custom] || []).length > 0;
  if (saved && !same && body.replace !== true) {
    const num = oneLine(jf[JOB_F.num]) || 'This job';
    const bits = [`${num} already has a different pack on it: ${saved.gauges}.`];
    if (jf[JOB_F.deducted]) {
      bits.push(jf[JOB_F.deductedOn] && (jf[JOB_F.stockRows] || []).length
        ? 'Those strings are already out of stock. If you replace them, the old ones go back into stock and the new ones come out.'
        : "Its strings were taken out of stock by hand, so stock won't correct itself if you replace them.");
    }
    if (jf[JOB_F.shopifyId]) bits.push("This is an online order. What they paid doesn't change.");
    if (jf[JOB_F.invoiceId]) bits.push("It's already invoiced. The invoice doesn't change.");
    return jsonResponse({ error: bits.join(' ') + ' Nothing was saved.', needs_replace: true, message: bits.join(' ') }, 409, origin);
  }

  // Match each part number -> String Inventory record (Item Name == part #).
  // Distinct parts only; the Invoice & Deduct automation handles quantity.
  const linkIds = [];
  for (const p of labelOnly ? [] : [...new Set(ordered.map(s => s.part_number).filter(Boolean))]) {
    try {
      const url = `https://api.airtable.com/v0/${AT_BASE}/${AT_INV}?maxRecords=1&filterByFormula=` +
        encodeURIComponent(`{Item Name}='${String(p).replace(/'/g, "\\'")}'`);
      const r = await fetch(url, { headers: atHeaders });
      const j = await r.json();
      if (j.records && j.records[0]) linkIds.push(j.records[0].id);
    } catch (_) {}
  }

  // Write the spec back to the job (overwrite). Clear the image so the new one is the only one.
  const fields = {};
  fields[AT_F.tension] = tension;
  if (!labelOnly) {
    fields[AT_F.gauges]  = gauges;
    fields[AT_F.parts]   = partsTxt;
    fields[AT_F.custom]  = linkIds;          // [] clears it if nothing matched
    // Blank for BYO/unpriced. An online order keeps the price the customer paid.
    if (!(jf[JOB_F.shopifyId] && jf[AT_F.price])) fields[AT_F.price] = (typeof pack.price === 'number' && pack.price > 0) ? pack.price : null;
  }
  if (pack.imageDataUrl) fields[AT_F.image] = []; // clear, re-upload below
  // Print link: best effort, never blocks the save.
  try { fields[AT_F.print] = buildPackPrintUrl(pack); } catch (_) {}
  await filePackCode(pack, env);
  let jobRec;
  try {
    const r = await fetch(`https://api.airtable.com/v0/${AT_BASE}/${AT_JOBS}/${job}`, {
      method: 'PATCH', headers: atHeaders, body: JSON.stringify({ fields }),
    });
    if (!r.ok) return jsonResponse({ error: 'Airtable write failed.', detail: (await r.text()).slice(0, 300) }, 502, origin);
    jobRec = await r.json();
  } catch (e) { return jsonResponse({ error: 'Airtable error.', detail: String(e).slice(0, 200) }, 502, origin); }

  // Upload the pack-label PNG straight to the attachment field (Airtable content API).
  if (typeof pack.imageDataUrl === 'string' && pack.imageDataUrl.startsWith('data:image/')) {
    try {
      const b64 = pack.imageDataUrl.slice(pack.imageDataUrl.indexOf(',') + 1);
      await fetch(`https://content.airtable.com/v0/${AT_BASE}/${job}/${AT_F.image}/uploadAttachment`, {
        method: 'POST', headers: atHeaders,
        body: JSON.stringify({ contentType: 'image/png', file: b64, filename: `custom-pack-${Date.now()}.png` }),
      });
    } catch (_) {}
  }

  // A string-pack sale (Record Type = Product Sale) deducts stock the moment the
  // pack is on the job, the same as an online order: tick Deduct Inventory and
  // the Airtable "Deduct Strings" automation does the rest (and returns the
  // stock if the tick is later removed). Service jobs are left alone; their
  // strings are deducted at close-out. Added 2026-12-29.
  let deductTicked = false;
  if (jobRec && jobRec.fields && jobRec.fields['Record Type'] === 'Product Sale' && !jobRec.fields['Deduct Inventory'] && !/^cancel/i.test(selectName(jf[JOB_F.saleStatus])) && linkIds.length > 0) {
    try {
      const dr = await fetch(`https://api.airtable.com/v0/${AT_BASE}/${AT_JOBS}/${job}`, {
        method: 'PATCH', headers: atHeaders,
        body: JSON.stringify({ fields: { fld4m76zWf436T8RW: true } }),  // Deduct Inventory
      });
      deductTicked = dr.ok;
    } catch (_) {}
  }

  // (linkIds is empty for a label-only save, so that never touches stock.)
  const jobName = (jobRec && jobRec.fields && jobRec.fields['Job #']) || '';
  const bandSaved = await rememberBand(job, pack.label_band, env);
  const tuning = await saveTuning(jf, pack, body.tuning_guessed === true, env);
  return jsonResponse({ ok: true, job_name: jobName, label_only: labelOnly, linked: linkIds.length, deduct_ticked: deductTicked, band_saved: bandSaved, tuning }, 200, origin);
}

// ---- EverTune routing plan to an Airtable Guitar Job (/evertune-to-job) ----
// Field IDs on Guitar Jobs (tblk4CXNS4cRWmwJw). Inputs the old calculator used are
// overwritten with the tool's values; the ET fields are the tool's results.
const ET_F = {
  body:      'fldZGkp980fKYOE0X',  // Body Thickness (mm)
  height:    'fld6h1M1GVoaEU3Re',  // String Height at Bridge (mm)
  action:    'fldgwScw0HQBNulwt',  // Reference Action @12th (mm)
  topRiser:  'fldcp7vpYEwpIPLo2',  // Top Riser (mm)
  rearRiser: 'fldNCxSY3JzX3NrvK',  // Rear Riser (mm)  (back cover riser)
  spacing:   'fldsrmsrXkpAplabW',  // String Spacing E-e (mm)
  bezel:     'fldh5RKRFPF5xC0bE',  // Pickup Bezel Distance (mm)
  recess:    'fldZDdWokro8lHTve',  // ET Footplate Recess (mm)
  shim:      'fldm6522RlEVuIVIM',  // ET Footplate Shim (mm)
  top2:      'flduxXlGHlnYEHFfG',  // ET TOP 2 Depth (mm)
  bot2L:     'fldBj4IfgqlrJvMQ9',  // ET BOT 2 Large (mm)
  bot3:      'fldGgUzpfcVRMED9Z',  // ET BOT 3 (mm)
  bot4:      'fldcQTGyVaFtrzGU5',  // ET BOT 4 (mm)
  model:     'fld6r0EYOKMG012xL',  // EverTune Bridge Model (single select)
  colour:    'fldnZOQ9PPEdZucg5',  // EverTune Bridge Color (single select)
  plan:      'fldHVKeL3w0aGlMuF',  // EverTune Route Plan (long text)
  link:      'fldmeg2FPatm5WEaz',  // EverTune Tool Link (url)
  saved:     'fldV162IdolygdC8F',  // EverTune Plan Saved (date/time)
};
// Existing select options only, so a bad request can never add options to the base.
const ET_MODELS  = ['F6', 'T (Right)', 'T (Left)', 'G (Short)', 'G (Long)', 'F7', 'F8'];
const ET_COLOURS = ['Chrome', 'Black', 'Gold', 'Nickel', 'Brushed Nickel', 'Antique Black', 'Black Nickel'];
const ET_TOOL_URL = 'https://claytonbeaubien.github.io/rosco-evertune-tool/';
// Sane ranges in mm; anything else is rejected rather than written.
const ET_RANGE = {
  body: [20, 80], height: [0, 30], action: [0, 6], topRiser: [0, 12], rearRiser: [0, 20],
  spacing: [20, 110], bezel: [0, 100], recess: [0, 30], shim: [0, 20],
  top2: [0, 60], bot2L: [-30, 80], bot3: [-30, 80], bot4: [-30, 80],
};

async function handleEverTuneToJob(request, env, origin) {
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ error: 'Invalid request body.' }, 400, origin); }
  const job = String(body.job || '');
  const et = body.et;
  if (!/^rec[A-Za-z0-9]{14}$/.test(job)) return jsonResponse({ error: 'Bad job id.' }, 400, origin);
  if (!et || typeof et !== 'object') return jsonResponse({ error: 'No plan.' }, 400, origin);
  if (!env.AIRTABLE_TOKEN) return jsonResponse({ error: 'Worker missing AIRTABLE_TOKEN.' }, 500, origin);

  const fields = {};
  for (const [k, [lo, hi]] of Object.entries(ET_RANGE)) {
    const v = et[k];
    if (v === null || v === undefined || v === '') { fields[ET_F[k]] = null; continue; }   // blank clears (e.g. BOT 4 on a T or G)
    const n = Number(v);
    if (!Number.isFinite(n) || n < lo || n > hi) return jsonResponse({ error: `Out of range: ${k}.` }, 400, origin);
    fields[ET_F[k]] = Math.round(n * 100) / 100;
  }
  if (!fields[ET_F.body] || fields[ET_F.height] === null) return jsonResponse({ error: 'Body thickness and string height are required.' }, 400, origin);
  if (et.model != null) {
    if (!ET_MODELS.includes(et.model)) return jsonResponse({ error: 'Unknown bridge model.' }, 400, origin);
    fields[ET_F.model] = et.model;
  }
  if (et.colour != null) {
    if (!ET_COLOURS.includes(et.colour)) return jsonResponse({ error: 'Unknown bridge colour.' }, 400, origin);
    fields[ET_F.colour] = et.colour;
  }
  if (typeof et.plan === 'string') fields[ET_F.plan] = et.plan.slice(0, 20000);
  if (typeof et.link === 'string' && et.link.startsWith(ET_TOOL_URL) && et.link.length < 4000) fields[ET_F.link] = et.link;
  fields[ET_F.saved] = new Date().toISOString();

  const atHeaders = { Authorization: `Bearer ${env.AIRTABLE_TOKEN}`, 'Content-Type': 'application/json' };
  let jobRec;
  try {
    const r = await fetch(`https://api.airtable.com/v0/${AT_BASE}/${AT_JOBS}/${job}`, {
      method: 'PATCH', headers: atHeaders, body: JSON.stringify({ fields }),
    });
    if (!r.ok) return jsonResponse({ error: 'Airtable write failed.', detail: (await r.text()).slice(0, 300) }, 502, origin);
    jobRec = await r.json();
  } catch (e) { return jsonResponse({ error: 'Airtable error.', detail: String(e).slice(0, 200) }, 502, origin); }

  const jobName = (jobRec && jobRec.fields && jobRec.fields['Job #']) || '';
  return jsonResponse({ ok: true, job_name: jobName }, 200, origin);
}

// ---- weight estimation -------------------------------------------------

/**
 * Estimate total shipping weight (in grams) for a string pack so Shopify can
 * quote real-time carrier rates correctly. Uses gauge + type to weight each
 * string, then adds a packaging allowance for the padded envelope, label,
 * insert, and a small margin.
 *
 * Calibrated against real D'Addario set weights (e.g. EXL110 nickel-wound
 * 10-46 ≈ 25g of strings + ~20g packaging; EXL170 bass 45-100 ≈ 100g of
 * strings + ~30g packaging). Rounds slightly up so we err on the carrier's
 * side rather than under-quoting shipping.
 *
 * Coefficients:
 *   PACKAGING_GRAMS = padded envelope + Rosco label + invoice + margin
 *   PLAIN_PER_GAUGE = grams per inch of gauge for plain steel singles
 *                     .010 → ~0.7g  .020 → ~1.3g
 *   WOUND_BASE      = the ball end / wrap-attach mass (constant per string)
 *   WOUND_PER_GAUGE = grams per inch of gauge for wound singles
 *                     .026 → ~6g  .046 → ~14g  .105 → ~36g  .135 → ~47g
 */
function estimatePackWeightGrams(strings) {
  const PACKAGING_GRAMS = 45;
  const PLAIN_PER_GAUGE = 65;
  const WOUND_BASE = 3;
  const WOUND_PER_GAUGE = 380;

  let total = PACKAGING_GRAMS;
  for (const s of (strings || [])) {
    if (!s) continue;
    // Gauges come through from the browser as strings ("60", "39", "28w").
    // Browser stores gauge in inches as a fraction string -> the calc
    // ALSO uses ".XXX" form. Cope with either: parseFloat first; if it
    // looks like an integer >= 5 we have the "60" / "28w" form (mils),
    // convert to inches by /1000.
    const raw = parseFloat(s.gauge);
    if (isNaN(raw)) continue;
    const g = raw >= 5 ? raw / 1000 : raw;
    if (s.type === 'plain') {
      total += Math.max(0.5, g * PLAIN_PER_GAUGE);
    } else {
      total += Math.max(WOUND_BASE, WOUND_BASE + (g - 0.018) * WOUND_PER_GAUGE);
    }
  }
  return Math.round(total);
}

// ---- helpers ----

function corsHeaders(origin) {
  const headers = {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  };
  if (ALLOWED_ORIGINS.includes(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Methods'] = 'POST, OPTIONS';
    headers['Access-Control-Allow-Headers'] = 'Content-Type';
    headers['Access-Control-Max-Age'] = '86400';
  }
  return headers;
}

function preflightResponse(origin) {
  return new Response(null, { status: 204, headers: corsHeaders(origin) });
}

function jsonResponse(data, status, origin) {
  return new Response(JSON.stringify(data), {
    status,
    headers: corsHeaders(origin),
  });
}

// 302 redirect with no body and no caching - used by the /r/<JOB#> short link.
function redirect(location) {
  return new Response(null, {
    status: 302,
    headers: { Location: location, 'Cache-Control': 'no-store' },
  });
}

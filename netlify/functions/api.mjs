// UseFirst on Netlify: a small server for the static site.
// Gemini reads typed lists and photos of leftovers (POST /api/parse) and suggests
// specials (POST /api/ideas). The plan itself (serve, donate, bin) is still made by
// the plain rules in the page; Gemini never decides food safety.
// Needs GEMINI_API_KEY (Google AI Studio key) in the Netlify site's environment variables.

const MAX_PHOTO = 4 * 1024 * 1024;
const MAX_ITEMS = 40;
const CATS = ["cooked_food", "cut_fruit", "dairy_eggs", "raw_meat", "bread_baked", "packaged_dry", "other"];
const UNITS = ["kg", "portions", "pieces"];
const MODEL = () => process.env.GEMINI_MODEL || "gemini-2.5-flash";
const SUPABASE = { url: "https://ikblqzukxmsvyrktfeni.supabase.co", anon_key: "sb_publishable_8S1QPf2KYaI1PdXd6WUp4Q_1xn0IWHz" };

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
});
const clean = (s, n = 60) => String(s ?? "").replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, n);
const clamp = (v, lo, hi, d) => { const x = Number(v); return Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d; };

function imageType(b) {
  if (b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (String.fromCharCode(...b.slice(0, 4)) === "RIFF" && String.fromCharCode(...b.slice(8, 12)) === "WEBP") return "image/webp";
  return null;
}

async function gemini(parts, temperature) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 20000);
  try {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(MODEL())}:generateContent`, {
      method: "POST", signal: ctl.signal,
      headers: { "Content-Type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
      body: JSON.stringify({ contents: [{ role: "user", parts }], generationConfig: { temperature, maxOutputTokens: 1500, responseMimeType: "application/json" } }),
    });
    if (!r.ok) {
      const d = await r.json().catch(() => ({}));
      throw new Error(`Gemini ${r.status} ${clean(d.error?.status || "", 40)} ${clean(d.error?.details?.find(x => x.reason)?.reason || "", 40)}`.trim());
    }
    const d = await r.json();
    const text = (d.candidates?.[0]?.content?.parts || []).map(p => p.text || "").join("");
    return JSON.parse(text);
  } finally { clearTimeout(timer); }
}

function validItems(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, MAX_ITEMS).filter(e => e && typeof e === "object" && clean(e.name)).map(e => {
    const category = CATS.includes(e.category) ? e.category : "other";
    let unit = String(e.unit || "").toLowerCase();
    if (!UNITS.includes(unit)) unit = category === "bread_baked" ? "pieces" : "kg";
    return { name: clean(e.name), category, qty: Math.round(clamp(e.qty, 0, 1000, 1) * 100) / 100, unit };
  });
}

async function parse(req) {
  let text = "", photo = null, mime = null;
  const type = req.headers.get("content-type") || "";
  if (type.includes("multipart/form-data")) {
    const form = await req.formData();
    text = clean(form.get("text"), 2000);
    const f = form.get("photo");
    if (f && typeof f === "object" && f.size) {
      if (f.size > MAX_PHOTO) return json({ error: "Photo is larger than 4 MB." }, 400);
      photo = new Uint8Array(await f.arrayBuffer());
      mime = imageType(photo);
      if (!mime) return json({ error: "Unsupported photo format. Use JPG, PNG, or WebP." }, 400);
    }
  } else {
    const body = await req.json().catch(() => ({}));
    text = clean(body.text, 2000);
  }
  if (!text && !photo) return json({ error: "Type some stock items or upload a photo." }, 400);
  if (!process.env.GEMINI_API_KEY) return json({ items: [], source: "keyword_fallback", note: "AI not configured." });

  const parts = [{ text:
    "You read stock lists, prep sheets, whiteboards and photos from a restaurant kitchen. " +
    "List each food item. Do NOT judge safety or freshness. For each item give: name (short), " +
    "category from [cooked_food, cut_fruit, dairy_eggs, raw_meat, bread_baked, packaged_dry, other], " +
    "qty (a number; estimate from the photo if not written) and unit from [kg, portions, pieces]. " +
    'Return ONLY a JSON array: [{"name": "...", "category": "...", "qty": 1, "unit": "kg"}].' }];
  if (text) parts.push({ text: `Kitchen list: ${text}` });
  if (photo) parts.push({ inline_data: { mime_type: mime, data: Buffer.from(photo).toString("base64") } });
  try {
    const items = validItems(await gemini(parts, 0.1));
    if (items.length) return json({ items, source: "ai", note: "Gemini read the items. Check quantities and times before planning." });
  } catch (e) {
    console.error("parse:", e.message);
    return json({ items: [], source: "keyword_fallback", note: "AI unavailable; used the built-in word list.", detail: clean(e.message, 80) });
  }
  return json({ items: [], source: "keyword_fallback", note: "AI returned no recognisable items; used the built-in word list." });
}

async function ideas(req) {
  const body = await req.json().catch(() => ({}));
  const use = (Array.isArray(body.items) ? body.items : []).slice(0, MAX_ITEMS)
    .filter(e => e && ["use_now", "use_soon"].includes(e.urgency) && clean(e.name))
    .map(e => ({ name: clean(e.name), qty: clamp(e.qty, 0, 1000, 1), unit: UNITS.includes(e.unit) ? e.unit : "kg" }));
  if (!use.length || !process.env.GEMINI_API_KEY) return json({ ideas: [], source: "fallback" });
  try {
    const raw = await gemini([{ text:
      "You are a head chef at a busy Karachi restaurant. Suggest up to 3 daily specials or staff meals that use up " +
      "these items before they are wasted, sized to the quantities. Do NOT comment on whether food is safe. Always say " +
      'to reheat cooked food until steaming hot. Max 3 short steps each. Return ONLY JSON: [{"title": "...", "uses": ["item"], "steps": ["..."]}].\n' +
      "Items: " + use.map(i => `${i.qty} ${i.unit} ${i.name}`).join(", ") }], 0.6);
    const out = (Array.isArray(raw) ? raw : []).slice(0, 3).filter(i => i && clean(i.title)).map(i => ({
      title: clean(i.title),
      uses: (Array.isArray(i.uses) ? i.uses : []).slice(0, 6).map(u => clean(u)).filter(Boolean),
      steps: (Array.isArray(i.steps) ? i.steps : []).slice(0, 4).map(s => clean(s, 160)).filter(Boolean),
    }));
    if (out.length) return json({ ideas: out, source: "ai" });
  } catch (e) { /* fall through */ }
  return json({ ideas: [], source: "fallback" });
}

// ---- agents ----
// Same agents as agents.py. Gemini picks which tool to call next; the page runs the tool
// (the kitchen rules live in the page) and sends the result back on the next step.
const AGENTS = {
  close: { name: "Shift Close Agent", tools: ["plan_shift", "suggest_specials", "draft_donation_request"],
    goal: "Close tonight's shift with the least food in the bin: what to serve first, what to turn into specials, what to donate and what must be binned." },
  prep: { name: "Prep Planner Agent", tools: ["weekly_waste", "prep_forecast"],
    goal: "Use this week's Served / Donated / Binned log to say what to prep less of tomorrow, and what to keep as it is." },
  donate: { name: "Donation Agent", tools: ["plan_shift", "find_donation_partners", "draft_donation_request"],
    goal: "Get tonight's ready-to-eat surplus to people nearby: find donation partners near the kitchen and draft a pickup request for the manager to send." },
};
const TOOL_DESC = {
  plan_shift: "Run the kitchen food-safety rules on tonight's stock. Returns each item's call (serve now, use next service, donate, freeze, check label, bin), serve-by hours and estimated weight in kg.",
  suggest_specials: "Suggest up to 3 specials or staff meals from items the rules marked serve now or next service.",
  draft_donation_request: "Draft a WhatsApp pickup request listing only ready-to-eat food inside its limits (never raw meat, never binned items), free of charge. A manager must review and send it.",
  find_donation_partners: "Find food banks, NGOs and shelters near the kitchen's area, with Google Maps links.",
  weekly_waste: "Summarise the last 7 days of Served / Donated / Binned entries: kg used, kg given free, kg binned, most-binned items.",
  prep_forecast: "From this week's log, say which items to prep less of (and by how much) and which to keep.",
};
const MAX_STEP_BYTES = 60000;

function toolsFor(agent, question, hasArea) {
  const spec = AGENTS[agent];
  let names = [...spec.tools];
  if (question) names = [...new Set([...names, "plan_shift", "suggest_specials", "draft_donation_request", "weekly_waste", "prep_forecast"])];
  if (hasArea && agent !== "prep" && !names.includes("find_donation_partners")) names.push("find_donation_partners");
  return names;
}

// Keep only the shapes an agent conversation needs, so this cannot be used as an open Gemini proxy.
function validContents(raw) {
  if (!Array.isArray(raw) || !raw.length || raw.length > 14) return null;
  const out = [];
  for (const c of raw) {
    if (!c || !["user", "model"].includes(c.role) || !Array.isArray(c.parts) || !c.parts.length || c.parts.length > 6) return null;
    const parts = [];
    for (const p of c.parts) {
      if (!p || typeof p !== "object") return null;
      if (typeof p.text === "string") parts.push({ ...(p.thoughtSignature ? { thoughtSignature: String(p.thoughtSignature) } : {}), text: p.text.slice(0, 1200) });
      else if (p.functionCall && TOOL_DESC[p.functionCall.name]) parts.push({ ...(p.thoughtSignature ? { thoughtSignature: String(p.thoughtSignature) } : {}), functionCall: { name: p.functionCall.name, args: {} } });
      else if (p.functionResponse && TOOL_DESC[p.functionResponse.name]) parts.push({ functionResponse: { name: p.functionResponse.name, response: p.functionResponse.response ?? {} } });
      else return null;
    }
    out.push({ role: c.role, parts });
  }
  if (out[0].role !== "user" || out[0].parts.length !== 1 || typeof out[0].parts[0].text !== "string") return null;
  out[0].parts[0].text = clean(out[0].parts[0].text, 300);
  return out;
}

async function geminiRaw(body, ms = 25000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(MODEL())}:generateContent`, {
      method: "POST", signal: ctl.signal,
      headers: { "Content-Type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
      body: JSON.stringify(body),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`Gemini ${r.status} ${clean(d.error?.status || "", 40)} ${clean(d.error?.details?.find(x => x.reason)?.reason || "", 40)}`.trim());
    return d;
  } finally { clearTimeout(timer); }
}

const stripSafe = lines => lines.filter(l => !(/\bsafe\b/i.test(l) && !/\b(never|not|unsafe|food safety)\b/i.test(l)));

async function agentStep(req) {
  const text = await req.text();
  if (text.length > MAX_STEP_BYTES) return json({ error: "Agent conversation is too long." }, 413);
  let body;
  try { body = JSON.parse(text); } catch { return json({ error: "Bad request." }, 400); }
  const agent = body && AGENTS[body.agent] ? body.agent : null;
  if (!agent) return json({ error: "Unknown agent." }, 400);
  if (!process.env.GEMINI_API_KEY) return json({ error: "AI not configured.", fallback: true }, 503);
  const contents = validContents(body.contents);
  if (!contents) return json({ error: "Bad agent conversation." }, 400);
  const question = clean(body.question, 300);
  const kitchen = clean(body.kitchen?.name, 60) || "our kitchen";
  const names = toolsFor(agent, question, !!clean(body.kitchen?.area));
  const spec = AGENTS[agent];
  const system = `You are the ${spec.name} for ${kitchen}, a food business in Pakistan. Goal: ${spec.goal} ` +
    "Call the tools to get facts; do not guess numbers. The tools apply the kitchen's food-safety rules: " +
    "repeat their calls, never overrule them, and never say any food is safe. Never offer binned items or " +
    "raw meat for donation; donated food is given free of charge. Any message to a partner is a draft a manager must approve. " +
    "When done, reply with a brief for the manager: 3 to 6 short lines, each starting with '- ', " +
    "plain English, with quantities in kg and meals (no prices). No headings.";
  try {
    const d = await geminiRaw({
      systemInstruction: { parts: [{ text: system }] },
      contents,
      tools: [{ functionDeclarations: names.map(n => ({ name: n, description: TOOL_DESC[n] })) }],
      generationConfig: { temperature: 0.2, maxOutputTokens: 900 },
    });
    const content = d.candidates?.[0]?.content || { role: "model", parts: [] };
    const parts = (Array.isArray(content.parts) ? content.parts : [])
      .filter(p => p && (!p.functionCall || names.includes(p.functionCall.name))).slice(0, 6);
    const calls = parts.filter(p => p.functionCall).slice(0, 4).map(p => ({ name: p.functionCall.name }));
    if (calls.length) return json({ calls, content: { role: "model", parts } });
    const lines = stripSafe(parts.map(p => p.text || "").join("").split("\n").map(l => clean(l, 240)).filter(Boolean)).slice(0, 8);
    if (!lines.length) return json({ error: "Gemini returned an empty brief.", fallback: true }, 502);
    return json({ calls: [], lines });
  } catch (e) {
    console.error("agent-step:", e.message);
    return json({ error: "Gemini unavailable.", fallback: true, detail: clean(e.message, 80) }, 502);
  }
}

// Google Search grounding finds real donation partners; links open in Google Maps.
const mapsUrl = q => "https://www.google.com/maps/search/?api=1&query=" + encodeURIComponent(q);
async function partners(req) {
  const body = await req.json().catch(() => ({}));
  const area = clean(body.area, 80);
  if (!area) return json({ error: "Add the kitchen's area first." }, 400);
  if (!process.env.GEMINI_API_KEY) return json({ partners: [], source: "fallback" });
  try {
    const found = await geminiRaw({
      contents: [{ role: "user", parts: [{ text: `Find up to 4 real food banks, food-donation NGOs or shelters in or near '${area}' that ` +
        "accept surplus food from restaurants. For each give its name, type and one line on why it fits. Do not invent addresses or phone numbers." }] }],
      tools: [{ google_search: {} }],
      generationConfig: { temperature: 0.2, maxOutputTokens: 700 },
    });
    const text = (found.candidates?.[0]?.content?.parts || []).map(p => p.text || "").join("").slice(0, 4000);
    if (!text) return json({ partners: [], source: "fallback" });
    const raw = await gemini([{ text: "Turn these search findings into JSON. Keep only places named in the findings. " +
      'Return ONLY: [{"name": "...", "kind": "Food bank | NGO | Shelter", "why": "..."}].\n' + text }], 0.1);
    const out = (Array.isArray(raw) ? raw : []).slice(0, 4).filter(p => p && clean(p.name, 80)).map(p => ({
      name: clean(p.name, 80), kind: clean(p.kind, 30) || "Partner", why: clean(p.why, 180),
      maps_url: mapsUrl(`${clean(p.name, 80)} ${area}`),
    }));
    return json({ partners: out, area, source: out.length ? "google_search" : "fallback" });
  } catch (e) {
    console.error("partners:", e.message);
    return json({ partners: [], source: "fallback", detail: clean(e.message, 80) });
  }
}

export default async (req) => {
  const path = new URL(req.url).pathname;
  if (path.endsWith("/healthz")) return json({ status: "ok", ai: !!process.env.GEMINI_API_KEY, lite: true, cloud: SUPABASE });
  if (req.method !== "POST") return json({ error: "Not found." }, 404);
  if (path.endsWith("/api/parse")) return parse(req);
  if (path.endsWith("/api/ideas")) return ideas(req);
  if (path.endsWith("/api/agent-step")) return agentStep(req);
  if (path.endsWith("/api/partners")) return partners(req);
  return json({ error: "Not found." }, 404);
};

export const config = { path: ["/healthz", "/api/parse", "/api/ideas", "/api/agent-step", "/api/partners"] };

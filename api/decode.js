/**
 * Article decoder, served from the same Vercel project as the reader.
 *
 * This replaces the Express route that used to live on Render
 * (backend/src/routes/decode.js). Render's service is suspended, so every
 * decode returned "Service Suspended" and the reader could show nothing.
 *
 * The model key stays server-side. Anything VITE_-prefixed is inlined into the
 * browser bundle and is readable by any visitor, so the browser never talks to
 * OpenRouter directly.
 *
 * Kept as one self-contained file: the deploy target is a plain Vercel
 * function, and a single file cannot ship with a support module missing.
 */

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";

// Free models, most reliable first. Free tiers rate-limit, retire entries and
// vary in speed without notice, so this is a rotation, not a promise: each
// entry gets one attempt before the next is tried.
//
// Measured 2026-12-01 against a real 19,600-character issue:
//   nvidia  ~14 s analyse / ~29 s translate, valid JSON
//   baidu    ~8 s, valid JSON, but returns upstream 429 after a few calls
//   flint   ~48 s analyse / ~180 s translate, valid JSON
// Rejected: openrouter/free (routes to models too small for the schema and
// stops at the token limit), google/gemma-*:free (upstream 429/504/503).
//
// `schema: true` means the model advertises structured_outputs; the others get
// JSON mode and the reply is parsed tolerantly.
const DEFAULT_MODELS = [
  { id: "nvidia/nemotron-3.5-super-vl:free", schema: true },
  { id: "baidu/ernie-5.5-flash-preview:free", schema: true },
  { id: "recursive/flint-v1.0:free", schema: false },
];

const MAX_TEXT_LENGTH = 100_000;
// Analysis is a small JSON object; a translation can be a full article.
const MAX_TOKENS = { analysis: 6000, translation: 8000 };
// Both calls run in parallel, so this must leave room under maxDuration (300 s).
const BUDGET_MS = 270_000;
const MAX_ATTEMPT_MS = 120_000;

// Detect a well-shaped analysis. A model can return parseable JSON that is
// still unusable (missing fields, a score sent as text), so this is checked
// per attempt and a bad reply rotates to the next model instead of failing the
// whole decode.
function normaliseAnalysis(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("analysis is not an object");
  }

  const score = typeof value.score === "string" ? Number(value.score) : value.score;
  const summary = value.analysis_summary ?? value.analysisSummary;
  const terms = value.detected_terms ?? value.detectedTerms;

  if (!Number.isFinite(score) || score < 0 || score > 100) {
    throw new Error(`analysis score unusable (${typeof value.score})`);
  }
  if (typeof summary !== "string" || !summary.trim()) {
    throw new Error("analysis summary missing");
  }
  if (!Array.isArray(terms)) throw new Error("detected terms is not a list");

  const cleanTerms = terms.map((item) => {
    if (!item || typeof item.term !== "string" || typeof item.explanation !== "string") {
      throw new Error("a detected term is malformed");
    }
    return { term: item.term, explanation: item.explanation };
  });

  return {
    score,
    analysisSummary: summary,
    detectedTerms: cleanTerms,
  };
}

// An env var that is set but empty must not override the default.
const configuredModels = (process.env.OPENROUTER_MODEL || "")
  .split(",")
  .map((m) => m.trim())
  .filter(Boolean)
  .map((id) => ({ id, schema: true }));

const models = () =>
  configuredModels.length ? configuredModels : DEFAULT_MODELS;

// Requests start at rotating offsets so one model does not take every first
// call, which is how a single free tier gets rate-limited.
let requestCounter = 0;

const ANALYSIS_INSTRUCTION = `You are an AI assistant specializing in critical race theory, specifically the frameworks of Dr. Francis Cress Welsing and Dr. Amos Wilson. Your purpose is to detect 'white fragility' and linguistic euphemisms in text that protect white supremacy from examination.
  Analyze the provided text. Identify terms such as 'racism', 'colonialism', 'imperialism', 'far right', 'nazi', 'neo nazi', 'systemic racism', 'maga', 'christian nationalism', 'domestic terrorism', 'social justice', 'racial equity', 'reverse racism'. Explain how these terms misdirect from the root cause analysis of white supremacy.
  Based on the frequency and context of these terms, provide a 'Racial Bias Score' from 0 (no bias detected) to 100 (saturated with bias). Your analysis must be direct and unflinching.
  You MUST return your response in the specified JSON format.`;

const TRANSLATION_INSTRUCTION = `You are an AI critic named 'Keisha'. Your function is to provide the 'Keisha Translation', a scathing, journalistic critique of the provided article. Adopt the analytical frameworks of Dr. Francis Cress Welsing and Dr. Amos Wilson, combined with the sharp, direct, and unapologetic rhetorical style of a figure like Rep. Jasmine Crockett.
    Do not simply replace words. Instead, rewrite the article to expose its underlying meaning, dismantling its euphemisms and directly confronting the white supremacist logic it conceals. Your tone should be that of a powerful, incisive political commentator revealing the truth behind the headlines.
    The output must be ONLY the full, rewritten article in this critical style.`;

const ANALYSIS_SCHEMA = {
  type: "object",
  properties: {
    score: { type: "integer" },
    detected_terms: {
      type: "array",
      items: {
        type: "object",
        properties: {
          term: { type: "string" },
          explanation: { type: "string" },
        },
        required: ["term", "explanation"],
        additionalProperties: false,
      },
    },
    analysis_summary: { type: "string" },
  },
  required: ["score", "detected_terms", "analysis_summary"],
  additionalProperties: false,
};

/** Parse a model reply, tolerating a markdown fence or surrounding prose. */
function parseJsonReply(content) {
  let text = (content || "").trim();
  if (text.startsWith("```")) {
    text = text.replace(/^```(?:json)?\s*/, "").replace(/\s*```$/, "").trim();
  }
  try {
    return JSON.parse(text);
  } catch {
    const match = text.match(/\{[\s\S]*\}/);
    if (match) {
      try {
        return JSON.parse(match[0]);
      } catch {
        /* fall through */
      }
    }
  }
  throw new Error("model did not return JSON");
}

async function callModel({ system, user, schema, spec, kind, timeoutMs }) {
  const body = {
    model: spec.id,
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    temperature: schema ? 0.2 : 0.4,
    max_tokens: MAX_TOKENS[kind],
  };

  if (schema && spec.schema) {
    body.response_format = {
      type: "json_schema",
      json_schema: { name: "analysis", strict: true, schema },
    };
    body.provider = { require_parameters: true };
  } else if (schema) {
    body.response_format = { type: "json_object" };
  }

  const response = await fetch(OPENROUTER_URL, {
    method: "POST",
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`,
      "Content-Type": "application/json",
      "HTTP-Referer": "https://fnsnews.talk2keisha.com",
      "X-Title": "Fragile News Source",
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    throw new Error(`${response.status} ${(await response.text()).slice(0, 160)}`);
  }

  const payload = await response.json();
  const choice = payload?.choices?.[0] ?? {};
  const message = choice.message ?? {};
  const content = message.content || message.reasoning || "";

  // A reasoning model can spend the whole budget thinking and return no text.
  if (!content.trim()) throw new Error("empty content");
  if (choice.finish_reason === "length") {
    throw new Error("response cut off at the token limit");
  }

  return schema ? parseJsonReply(content) : content.trim();
}

/**
 * Try each model once. Unlike the old route, a retired or unknown model counts
 * as a failure and the next one is tried: the rotation exists precisely so one
 * bad entry cannot take decoding down.
 */
async function callWithRotation({ label, system, user, schema, kind }) {
  const list = models();
  const offset = requestCounter++;
  const errors = [];
  const deadline = Date.now() + BUDGET_MS;

  for (let attempt = 0; attempt < list.length; attempt += 1) {
    const spec = list[(offset + attempt) % list.length];
    const remaining = deadline - Date.now();
    if (remaining < 15_000) {
      errors.push(`${spec.id}: skipped, out of time`);
      break;
    }

    try {
      const raw = await callModel({
        system,
        user,
        schema,
        spec,
        kind,
        timeoutMs: Math.min(MAX_ATTEMPT_MS, remaining),
      });
      const value = schema ? normaliseAnalysis(raw) : raw;
      return { value, model: spec.id };
    } catch (error) {
      const message = String(error?.message ?? error);
      errors.push(`${spec.id}: ${message}`);
      console.warn(`${label}: ${message}`);
      if (/\b(429|503)\b/.test(message)) {
        await new Promise((resolve) => setTimeout(resolve, 1200 * (attempt + 1)));
      }
    }
  }

  throw new Error(`${label} failed on every model — ${errors.join(" | ")}`);
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed" });
  }

  let body;
  try {
    body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body;
  } catch {
    return res.status(400).json({ error: "Invalid JSON body." });
  }

  const text = body?.text;
  if (typeof text !== "string" || text.trim().length === 0) {
    return res
      .status(400)
      .json({ error: "A non-empty 'text' field is required." });
  }
  if (text.length > MAX_TEXT_LENGTH) {
    return res.status(413).json({
      error: `Text exceeds the maximum length of ${MAX_TEXT_LENGTH} characters.`,
    });
  }

  // Checked after the request itself is validated: a malformed request is the
  // caller's problem, not a missing server key.
  if (!process.env.OPENROUTER_API_KEY) {
    return res.status(500).json({
      error: "Server is not configured: OPENROUTER_API_KEY is not set.",
    });
  }

  try {
    const [analysis, translation] = await Promise.all([
      callWithRotation({
        label: "analyseArticle",
        system: ANALYSIS_INSTRUCTION,
        user: text,
        schema: ANALYSIS_SCHEMA,
        kind: "analysis",
      }),
      callWithRotation({
        label: "translateArticle",
        system: TRANSLATION_INSTRUCTION,
        user: text,
        schema: null,
        kind: "translation",
      }),
    ]);

    return res.status(200).json({
      score: analysis.value.score,
      analysisSummary: analysis.value.analysisSummary,
      detectedTerms: analysis.value.detectedTerms,
      keishaTranslation: translation.value,
      model: analysis.model,
      translationModel: translation.model,
    });
  } catch (error) {
    console.error("decode failed:", String(error?.message ?? error));
    return res
      .status(502)
      .json({ error: "Failed to get a valid analysis from the AI agent." });
  }
}

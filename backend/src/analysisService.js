const { GoogleGenAI, Type } = require("@google/genai");

// Provider is chosen by which key is present, OpenRouter first. Gemini stays
// as a fallback, but its free tier is currently returning 429
// RESOURCE_EXHAUSTED, which is what prompted the move.
const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";

// Only free models advertising BOTH response_format and structured_outputs.
// Models offering response_format alone accept a schema and then ignore it.
const DEFAULT_MODELS = [
  "z-ai/glm-5.2:free",
  "nvidia/nemotron-3-super-120b-a12b:free",
  "openrouter/free",
  // Last: observed returning non-JSON in production despite advertising
  // structured_outputs.
  "dots-studio/dots-3-note-preview:free",
];

// Requests start at rotating offsets so the first model does not take every
// first call, which is how a single free tier gets rate-limited.
let requestCounter = 0;

// An env var that is set but empty must not override the default.
const OPENROUTER_MODELS = (process.env.OPENROUTER_MODEL || "")
  .split(",")
  .map((m) => m.trim())
  .filter(Boolean);

const models = () =>
  OPENROUTER_MODELS.length ? OPENROUTER_MODELS : DEFAULT_MODELS;

const useOpenRouter = () => Boolean(process.env.OPENROUTER_API_KEY);

// The API key stays on the server. It must never be exposed to the browser via
// a VITE_-prefixed variable, because Vite inlines those into the client bundle.
//
// The client is built on first use rather than at import time: throwing here
// would take down the whole server, including the blog and ingest routes, just
// because one optional key is absent.
let aiClient = null;

function getClient() {
  if (!process.env.GEMINI_API_KEY) {
    throw new Error("No model provider configured: set OPENROUTER_API_KEY or GEMINI_API_KEY");
  }
  if (!aiClient) {
    aiClient = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  }
  return aiClient;
}

const GEMINI_MODEL = "gemini-3.6-flash";

// The API answers spikes in demand with 503, and quota pressure with 429.
// Both clear on their own, so a decode should wait rather than fail the
// request: without this the whole call fails on the first busy moment.
const TRANSIENT_PATTERN = /\b(503|UNAVAILABLE|429|RESOURCE_EXHAUSTED|overloaded)\b/i;
// One attempt per model, so the rotation actually reaches the last entry.
const MAX_ATTEMPTS = 4;
const BASE_BACKOFF_MS = 1500;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function withRetry(label, run) {
  let lastError;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    try {
      return await run(attempt);
    } catch (error) {
      lastError = error;
      const transient = TRANSIENT_PATTERN.test(String(error?.message ?? error));

      if (!transient || attempt === MAX_ATTEMPTS - 1) {
        throw error;
      }

      const delay = BASE_BACKOFF_MS * 2 ** attempt;
      console.warn(`${label}: transient error, retrying in ${delay}ms`);
      await sleep(delay);
    }
  }

  throw lastError;
}

const analysisSchema = {
  type: Type.OBJECT,
  properties: {
    score: {
      type: Type.INTEGER,
      description:
        "A score from 0-100 indicating the level of detected racial bias based on the specified framework. Higher score means more bias.",
    },
    detected_terms: {
      type: Type.ARRAY,
      description:
        "An array of terms detected in the text that are considered euphemisms.",
      items: {
        type: Type.OBJECT,
        properties: {
          term: {
            type: Type.STRING,
            description: "The euphemistic term found in the text.",
          },
          explanation: {
            type: Type.STRING,
            description:
              "A brief explanation of why this term is considered a euphemism in the context of white supremacy.",
          },
        },
        required: ["term", "explanation"],
      },
    },
    analysis_summary: {
      type: Type.STRING,
      description:
        "A detailed summary of the analysis, written in the style of Dr. Francis Cress Welsing or Dr. Amos Wilson. It should be direct, unflinching, and focus on how the language used serves to protect white supremacy from examination.",
    },
  },
  required: ["score", "detected_terms", "analysis_summary"],
};

const ANALYSIS_SYSTEM_INSTRUCTION = `You are an AI assistant specializing in critical race theory, specifically the frameworks of Dr. Francis Cress Welsing and Dr. Amos Wilson. Your purpose is to detect 'white fragility' and linguistic euphemisms in text that protect white supremacy from examination.
  Analyze the provided text. Identify terms such as 'racism', 'colonialism', 'imperialism', 'far right', 'nazi', 'neo nazi', 'systemic racism', 'maga', 'christian nationalism', 'domestic terrorism', 'social justice', 'racial equity', 'reverse racism'. Explain how these terms misdirect from the root cause analysis of white supremacy.
  Based on the frequency and context of these terms, provide a 'Racial Bias Score' from 0 (no bias detected) to 100 (saturated with bias). Your analysis must be direct and unflinching.
  You MUST return your response in the specified JSON format.`;

const TRANSLATION_SYSTEM_INSTRUCTION = `You are an AI critic named 'Keisha'. Your function is to provide the 'Keisha Translation', a scathing, journalistic critique of the provided article. Adopt the analytical frameworks of Dr. Francis Cress Welsing and Dr. Amos Wilson, combined with the sharp, direct, and unapologetic rhetorical style of a figure like Rep. Jasmine Crockett.
    Do not simply replace words. Instead, rewrite the article to expose its underlying meaning, dismantling its euphemisms and directly confronting the white supremacist logic it conceals. Your tone should be that of a powerful, incisive political commentator revealing the truth behind the headlines.
    The output must be ONLY the full, rewritten article in this critical style.`;

/** Parse a model reply, tolerating a markdown fence or surrounding prose. */
function parseJsonReply(content, model) {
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

  // Retryable: another model in the rotation may manage it.
  throw new Error(`503 ${model} did not return JSON`);
}

async function callOpenRouter({ system, user, schema, attempt, offset = 0 }) {
  const list = models();
  const model = list[(offset + attempt) % list.length];

  const body = {
    model,
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
  };

  if (schema) {
    body.response_format = {
      type: "json_schema",
      json_schema: {
        name: "analysis",
        strict: true,
        schema,
      },
    };
  }

  const response = await fetch(OPENROUTER_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`,
      "Content-Type": "application/json",
      "HTTP-Referer": "https://fnsnews.talk2keisha.com",
      "X-Title": "Fragile News Source",
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    throw new Error(`${response.status} ${(await response.text()).slice(0, 200)}`);
  }

  const payload = await response.json();
  const message = payload?.choices?.[0]?.message ?? {};
  const content = message.content || message.reasoning || "";

  if (!content.trim()) {
    throw new Error(`503 ${model} returned empty content`);
  }

  return schema ? parseJsonReply(content, model) : content.trim();
}

const OPENROUTER_ANALYSIS_SCHEMA = {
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

async function analyseArticle(text) {
  if (useOpenRouter()) {
    const offset = requestCounter++;
    return withRetry("analyseArticle", (attempt) =>
      callOpenRouter({
        system: ANALYSIS_SYSTEM_INSTRUCTION,
        user: text,
        schema: OPENROUTER_ANALYSIS_SCHEMA,
        attempt,
        offset,
      }),
    );
  }

  const response = await withRetry("analyseArticle", () =>
    getClient().models.generateContent({
      model: GEMINI_MODEL,
      contents: text,
      config: {
        systemInstruction: ANALYSIS_SYSTEM_INSTRUCTION,
        responseMimeType: "application/json",
        responseSchema: analysisSchema,
      },
    }),
  );
  return JSON.parse(response.text.trim());
}

async function translateArticle(text) {
  if (useOpenRouter()) {
    const offset = requestCounter++;
    return withRetry("translateArticle", (attempt) =>
      callOpenRouter({
        system: TRANSLATION_SYSTEM_INSTRUCTION,
        user: text,
        attempt,
        offset,
      }),
    );
  }

  const response = await withRetry("translateArticle", () =>
    getClient().models.generateContent({
      model: GEMINI_MODEL,
      contents: text,
      config: {
        systemInstruction: TRANSLATION_SYSTEM_INSTRUCTION,
      },
    }),
  );
  return response.text.trim();
}

/**
 * Runs the bias analysis and the "Keisha Translation" for a piece of text.
 * @param {string} articleText
 * @returns {Promise<{score: number, analysisSummary: string, detectedTerms: {term: string, explanation: string}[], keishaTranslation: string}>}
 */
async function decodeArticle(articleText) {
  const [analysisResult, keishaTranslation] = await Promise.all([
    analyseArticle(articleText),
    translateArticle(articleText),
  ]);

  return {
    score: analysisResult.score,
    analysisSummary: analysisResult.analysis_summary,
    detectedTerms: analysisResult.detected_terms,
    keishaTranslation,
  };
}

module.exports = { decodeArticle };

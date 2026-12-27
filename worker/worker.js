/**
 * KernoTab — Cloudflare Worker
 *
 * POST { paperText, mode: "kernel" | "flaws" | "jargon" | "ask" | "chart" | "cite" | "explain",
 *        level?: "simple" | "standard" | "technical", question?, imageBase64?, metadata?, snippet?, pageTitle? }
 *   level:      reading level for every mode except cite (default "standard").
 *   kernel:     ends with a "## Dig Deeper" heading holding 3 follow-up questions.
 *   flaws:      first line is always "SCORE: <1-10>/10 — <2-3 word verdict>" (evidence strength).
 *   explain:    snippet (highlighted text) is required; paperText and pageTitle are optional context.
 *   chart mode: imageBase64 (PNG/JPEG data URL or bare base64) is required; paperText is optional context.
 *   cite mode:  metadata (citation tags from the page: authors, date, journal, doi, arxivId, url, …)
 *               plus the opening of paperText -> APA, MLA, and BibTeX in fenced code blocks.
 *   -> { result: "<markdown text>" }
 *
 * Secret required: GEMINI_API_KEY  (wrangler secret put GEMINI_API_KEY)
 * Optional var:    GEMINI_MODELS   comma-separated model list that overrides MODELS below
 */

// The model list is tried in order, twice over. A model that is busy or out of quota
// (429/502/503/504), times out, or can't be reached is retried after a 1.5 s pause.
// A model that doesn't exist (404 / "no longer available") is skipped for the rest of the request.
const MODELS = ["gemini-2.5-flash", "gemini-3-flash", "gemini-3.5-flash-lite"];
const ROUNDS = 2;
const MODEL_TIMEOUT_MS = 15000;
const RETRY_DELAY_MS = 1500;
// Stop starting new attempts after this long, so a bad outage can't hang the user for minutes.
const TOTAL_BUDGET_MS = 55000;
const BUSY_STATUS = new Set([429, 502, 503, 504]);
// Google sometimes reports a retired model with a 400 rather than a 404.
const UNAVAILABLE_MODEL_MSG = /no longer available|is not found|not supported for generateContent/i;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const geminiUrl = (model) =>
  `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

const MAX_PAPER_CHARS = 60000;
const MAX_QUESTION_CHARS = 1000;
const MAX_CHART_CONTEXT_CHARS = 4000; // optional paper text sent with a chart, for labels/abbreviations
const MAX_CITE_CONTEXT_CHARS = 8000; // the title page is enough to cite a paper
const MAX_METADATA_CHARS = 6000;
const MAX_SNIPPET_CHARS = 4000; // highlighted passage for explain mode
const MAX_EXPLAIN_CONTEXT_CHARS = 8000; // surrounding paper text sent with a passage
const MAX_IMAGE_BASE64_CHARS = 14_000_000; // ~10 MB image (full-resolution screenshots)
const ALLOWED_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const RATE_LIMIT = 20; // requests
const RATE_WINDOW_MS = 60 * 60 * 1000; // per hour

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
};

// Reading level: changes audience, vocabulary, depth, and length. "standard" is the default.
const LEVELS = ["simple", "standard", "technical"];
const LEVEL_RULES = {
  simple: `- Write for a curious 12-year-old with no science background. Use short sentences and everyday words only. Avoid technical terms; if one is unavoidable, explain it with a simple comparison from daily life.
- Keep the WHOLE answer under 120 words. Use short, scannable bullet points: 1 short sentence per bullet. No intro or closing lines.`,
  standard: `- Write at an 8th-grade reading level for busy people who are not experts. Use everyday words, not academic jargon. If you must use a technical word, explain it in a few plain words right away.
- Keep the WHOLE answer under 160 words. Use short, scannable bullet points: 1–2 short sentences per bullet. No intro or closing lines.`,
  technical: `- Write for a researcher or graduate student in this field. Use the paper's precise terminology without defining standard field terms. Name the exact methods, models, datasets, baselines, and metrics, and give statistics as reported (sample sizes, effect sizes, p-values, confidence intervals, error bars).
- Keep the WHOLE answer under 250 words. Use dense, scannable bullet points: 1–2 sentences per bullet. No intro or closing lines.`,
};

const baseRules = (level) => `You are KernoTab, a research paper assistant.
Rules:
- Use ONLY the paper text provided. Never make up numbers, methods, authors, or results. If something is missing, write "Not stated in the paper."
${LEVEL_RULES[level]}
- Use Markdown: "## " headings and "- " bullets only. Use **bold** for key numbers.
- NEVER output LaTeX syntax, dollar signs ($...$), or backslashes (\\mathbb, \\frac, etc.). Always write math using clean Unicode characters (e.g., ℝ, ∞, ≤, ≥, α, β, x², xᵢ) or plain words.`;

const TASKS = {
  kernel: `Task: Give the core of the paper. Use exactly these four headings, each with 1–2 short bullets:

## 1. Core Hypothesis
What the authors wanted to find out.

## 2. How They Tested It
What they did, with whom or what data, and how many.

## 3. Main Finding
The main result, with the key number if there is one.

## 4. Why It Matters
Why a regular person or a field should care. Don't hype it.

Then ALWAYS end with this fifth heading:

## Dig Deeper
Exactly 3 "- " bullets, each a short follow-up question (under 12 words, ending with "?") that a reader would want to ask next and that THIS paper can answer. No bold, no numbering. These questions do not count toward the word limit.`,

  flaws: `Task: Be a fair but skeptical reviewer and rate how strong the paper's evidence is.

The VERY FIRST line of your answer must be exactly this format, with nothing before it (no heading, no bold, no bullet):
SCORE: <whole number 1-10>/10 — <2-3 word verdict>
Examples: "SCORE: 7/10 — Solid Lab Study", "SCORE: 4/10 — Small Sample", "SCORE: 9/10 — Large Randomized Trial".

How to score evidence strength (judge the study design, not how exciting the result is):
- 9–10: large, well-controlled study (e.g. randomized trial or rigorous benchmark), clear statistics, results replicated or very robust.
- 7–8: solid design with adequate size and controls; a few real limitations.
- 5–6: useful but limited: modest sample, missing controls, single site or dataset, or effects that are small or uncertain.
- 3–4: weak: small or biased sample, no control group, mostly correlational claims stretched toward causation.
- 1–2: anecdotal, opinion, or claims the data can't support.
If the text is only an abstract, score cautiously and say so in Key Flaws.

Then use exactly these three headings, each with 1–3 short bullets:

## Strengths
What the study does well (design, size, controls, data, transparency).

## Key Flaws
The biggest problems with the sample, bias, methods, or measurements.

## What It Doesn't Prove
What readers might wrongly conclude (for example, "linked to" is not "causes").

Only name real problems you can point to in the text. If the authors admit a weakness, say so.`,

  jargon: `Task: Pick the 5–8 hardest technical terms, abbreviations, or statistics that actually appear in this paper.
For each, write ONE bullet in this form:
- **Term**: what it means, and how this paper uses it (one short sentence).

No headings. Hardest or most important terms first.`,

  ask: `Task: Answer the user's question using ONLY what the paper says.
- Start with a direct 1-sentence answer, then up to 3 short bullets of support.
- Point to where it comes from when you can (for example, "Methods" or "Table 2") and include the key numbers.
- If the paper doesn't answer it, say "The paper doesn't say." and mention anything closely related it does say.
- Don't use outside knowledge or guess.`,
};

// Standalone vision prompt: deliberately does NOT use the base rules, which tie answers to paperText.
const CHART_PROMPT = `You are KernoTab, a visual data analyst. Examine the attached screenshot of a research paper webpage. Ignore browser toolbars or sidebars and focus on the charts, pie graphs, plots, or data tables shown in the main article area. Explain in plain English (under 180 words): What It Shows, Key Numbers & Breakdown, and Main Takeaway.

Format:
- Use exactly these three Markdown headings, each followed by 1–3 short "- " bullets:
## What It Shows
## Key Numbers & Breakdown
## Main Takeaway
- Read values, percentages, legend labels, and axis labels directly from the image. For pie charts, list each slice with its label and share. Use **bold** for key numbers.
- Use everyday words. Write math with Unicode (≤, ≥, %, α) — never LaTeX or dollar signs.
- If a label or number is too small or blurry to read, say so instead of guessing.
- Any paper text provided is background only, to help decode labels and abbreviations; describe what the image shows.
- If there is no chart, graph, or table in the screenshot, say "I don't see a chart on this screen." and briefly describe what is shown.`;

const CHART_LEVEL_RULES = {
  simple: "- Reading level: explain it so a curious 12-year-old could follow. Short sentences, no technical terms, under 130 words.",
  standard: "",
  technical: "- Reading level: write for a researcher. Use precise terms for axes, scales, error bars, and statistical measures, and you may go up to 250 words.",
};

// Citation prompt: formatting only, so the reading level and word limits don't apply.
const CITE_PROMPT = `You are KernoTab, a meticulous citation formatter. Build citations for THE PAPER ITSELF (not for any work in its reference list).

Sources, in order of trust:
1. PAGE METADATA (JSON): taken from the publisher's citation tags. Treat it as correct.
2. PAPER TEXT: the opening of the paper. Use it only to fill fields the metadata lacks.
Never invent authors, years, volumes, pages, DOIs, or venues. If the year is unknown, use "n.d." (APA/MLA) and leave it out of BibTeX. Leave out any other missing field rather than guessing.

Rules:
- APA 7th edition. List up to 20 authors as "Last, F. M."; for 21 or more, list the first 19, "...", then the last. Sentence-case the title. Add "https://doi.org/..." if there is a DOI; otherwise the URL. For an arXiv preprint use "arXiv. https://doi.org/10.48550/arXiv.<id>" when the arXiv ID is known.
- MLA 9th edition. One author: "Last, First."; two: "Last, First, and First Last."; three or more: "Last, First, et al." Put the title in quotation marks, title-cased. Container (journal or arXiv), volume/issue, year, pages, then DOI or URL.
- BibTeX: @article for journals, @inproceedings for conferences, @misc for preprints (with eprint, archivePrefix = {arXiv}, and primaryClass if known). Key = first author's last name (lowercase ASCII) + year + first meaningful title word (lowercase), e.g. vaswani2017attention. Authors joined with " and " in "Last, First" form. Wrap the title in double braces to keep its capitalization.
- Write accented letters as plain Unicode (é, ü, ø) — never LaTeX escapes or backslashes. No Markdown asterisks or italics inside the citations.

Output EXACTLY this Markdown and nothing else:
## APA
\`\`\`
<APA citation on one line>
\`\`\`
## MLA
\`\`\`
<MLA citation on one line>
\`\`\`
## BibTeX
\`\`\`bibtex
<BibTeX entry>
\`\`\`
If any field was missing or uncertain, add one last line: "- Missing: <fields>" (for example "- Missing: page numbers, DOI").`;

// Right-click "Explain with KernoTab": a highlighted passage from any page, explained on its own.
const EXPLAIN_PROMPT = `You are KernoTab. The user highlighted a passage on a web page (usually a research paper) and wants to understand it.

Rules:
- Explain WHAT THE HIGHLIGHTED PASSAGE MEANS in 2–3 plain-English sentences. Answer as a short paragraph: no headings, no bullets, no intro like "This passage says".
- Use one everyday analogy or comparison when it makes the idea click.
- Keep every number, unit, and claim from the passage accurate; don't add facts the passage and context don't support.
- If the passage depends on a term or symbol defined elsewhere, use the paper context to explain it. If it can't be worked out, say what's missing in a few words.
- Write math with Unicode (ℝ, ∞, ≤, ≥, α, β, x², xᵢ) or plain words. NEVER output LaTeX syntax, dollar signs ($...$), or backslashes.
- Use **bold** for at most one or two key terms or numbers.`;

const EXPLAIN_LEVEL_RULES = {
  simple: "- Reading level: explain it so a curious 12-year-old could follow. Short sentences, no technical terms.",
  standard: "- Reading level: 8th grade. Everyday words; if a technical word is needed, define it in a few words.",
  technical: "- Reading level: a researcher outside this subfield. Keep the precise terms, but make the logic and intuition clear. Up to 4 sentences.",
};

function systemPrompt(mode, level) {
  if (mode === "chart") return [CHART_PROMPT, CHART_LEVEL_RULES[level]].filter(Boolean).join("\n");
  if (mode === "cite") return CITE_PROMPT;
  if (mode === "explain") return `${EXPLAIN_PROMPT}\n${EXPLAIN_LEVEL_RULES[level]}`;
  return `${baseRules(level)}\n\n${TASKS[mode]}`;
}
const MODES = new Set([...Object.keys(TASKS), "chart", "cite", "explain"]);

// Accepts a data URL ("data:image/jpeg;base64,...") or a bare base64 string.
function parseImage(input) {
  if (typeof input !== "string" || !input.trim()) {
    return { error: 'An "imageBase64" screenshot is required for chart mode.' };
  }
  let mimeType = "image/jpeg";
  let data = input.trim();
  const m = data.match(/^data:(image\/[a-z0-9.+-]+);base64,/i);
  if (m) {
    if (ALLOWED_IMAGE_TYPES.has(m[1].toLowerCase())) mimeType = m[1].toLowerCase();
    data = data.slice(m[0].length);
  }
  data = data.replace(/\s+/g, "");
  if (data.length > MAX_IMAGE_BASE64_CHARS) {
    return { error: "Screenshot is too large (max about 10 MB)." };
  }
  if (data.length < 100 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
    return { error: "imageBase64 is not valid base64 image data." };
  }
  return { mimeType, data };
}

// ---- In-memory rate limiter (per isolate; best-effort) ----
const ipHits = new Map(); // ip -> number[] (timestamps)

function checkRateLimit(ip) {
  const now = Date.now();
  const cutoff = now - RATE_WINDOW_MS;
  const hits = (ipHits.get(ip) || []).filter((t) => t > cutoff);

  if (hits.length >= RATE_LIMIT) {
    ipHits.set(ip, hits);
    const retryAfter = Math.ceil((hits[0] + RATE_WINDOW_MS - now) / 1000);
    return { allowed: false, remaining: 0, retryAfter };
  }

  hits.push(now);
  ipHits.set(ip, hits);

  // Opportunistic cleanup so the map does not grow without bound.
  if (ipHits.size > 5000) {
    for (const [key, times] of ipHits) {
      if (!times.length || times[times.length - 1] <= cutoff) ipHits.delete(key);
    }
  }

  return { allowed: true, remaining: RATE_LIMIT - hits.length, retryAfter: 0 };
}

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS, ...extraHeaders },
  });
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (request.method !== "POST") {
      return json({ error: "Method not allowed. Use POST." }, 405, { Allow: "POST, OPTIONS" });
    }

    if (!env.GEMINI_API_KEY) {
      return json({ error: "Server misconfigured: GEMINI_API_KEY is not set." }, 500);
    }

    const ip =
      request.headers.get("CF-Connecting-IP") ||
      request.headers.get("X-Forwarded-For")?.split(",")[0].trim() ||
      "unknown";

    const rl = checkRateLimit(ip);
    if (!rl.allowed) {
      return json(
        { error: `Rate limit exceeded (${RATE_LIMIT} requests/hour). Try again in ${Math.ceil(rl.retryAfter / 60)} min.` },
        429,
        { "Retry-After": String(rl.retryAfter) }
      );
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "Invalid JSON body." }, 400);
    }

    const mode = typeof body.mode === "string" ? body.mode : "";
    let paperText = typeof body.paperText === "string" ? body.paperText.trim() : "";
    const question = typeof body.question === "string" ? body.question.trim().slice(0, MAX_QUESTION_CHARS) : "";
    const snippet = typeof body.snippet === "string" ? body.snippet.trim().slice(0, MAX_SNIPPET_CHARS) : "";
    const pageTitle = typeof body.pageTitle === "string" ? body.pageTitle.trim().slice(0, 300) : "";

    if (!MODES.has(mode)) {
      return json({ error: 'Invalid mode. Use "kernel", "flaws", "jargon", "ask", "chart", "cite", or "explain".' }, 400);
    }
    const level = LEVELS.includes(body.level) ? body.level : "standard";

    let metadata = "";
    if (mode === "cite" && body.metadata && typeof body.metadata === "object") {
      metadata = JSON.stringify(body.metadata, null, 1);
      if (metadata.length > MAX_METADATA_CHARS) return json({ error: "metadata is too large." }, 400);
    }

    let image = null;
    if (mode === "chart") {
      image = parseImage(body.imageBase64);
      if (image.error) return json({ error: image.error }, 400);
    } else if (mode === "explain") {
      if (snippet.length < 2) return json({ error: 'A highlighted "snippet" is required for explain mode.' }, 400);
    } else if (mode === "cite" ? paperText.length < 50 && !metadata : paperText.length < 50) {
      return json({ error: "paperText is missing or too short to analyze." }, 400);
    }
    if (mode === "ask" && !question) {
      return json({ error: 'A "question" is required for ask mode.' }, 400);
    }

    let truncated = false;
    const maxChars =
      mode === "chart" ? MAX_CHART_CONTEXT_CHARS
      : mode === "cite" ? MAX_CITE_CONTEXT_CHARS
      : mode === "explain" ? MAX_EXPLAIN_CONTEXT_CHARS
      : MAX_PAPER_CHARS;
    if (paperText.length > maxChars) {
      paperText = paperText.slice(0, maxChars);
      truncated = !["chart", "cite", "explain"].includes(mode);
    }

    let userContent;
    if (mode === "chart") {
      userContent = "Explain the chart, pie graph, plot, or data table in this screenshot.";
      if (paperText) {
        userContent += `\n\nBACKGROUND FROM THE PAPER (only to help decode labels and abbreviations):\n"""\n${paperText}\n"""`;
      }
    } else if (mode === "explain") {
      userContent = `HIGHLIGHTED PASSAGE:\n"""\n${snippet}\n"""`;
      if (pageTitle) userContent += `\n\nPAGE TITLE: ${pageTitle}`;
      if (paperText) {
        userContent += `\n\nSURROUNDING PAPER TEXT (background only; explain the highlighted passage):\n"""\n${paperText}\n"""`;
      }
    } else if (mode === "cite") {
      userContent = `PAGE METADATA (JSON):\n${metadata || "{}"}\n\nPAPER TEXT (opening only):\n"""\n${paperText}\n"""`;
    } else {
      userContent = `PAPER TEXT${truncated ? " (truncated to the first 60,000 characters)" : ""}:\n"""\n${paperText}\n"""`;
      if (mode === "ask") userContent += `\n\nQUESTION: ${question}`;
    }

    const userParts = image
      ? [{ inlineData: { mimeType: image.mimeType, data: image.data } }, { text: userContent }]
      : [{ text: userContent }];

    const buildBody = (model) => {
      const generationConfig = {
        temperature: mode === "cite" ? 0 : mode === "ask" || mode === "flaws" ? 0.2 : mode === "chart" || mode === "explain" ? 0.3 : 0.4,
        maxOutputTokens: 2048,
      };
      // Gemini 2.5 models "think" by default, which adds seconds; answers this short don't need it.
      if (model.startsWith("gemini-2.5-flash")) generationConfig.thinkingConfig = { thinkingBudget: 0 };
      return JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt(mode, level) }] },
        contents: [{ role: "user", parts: userParts }],
        generationConfig,
      });
    };

    const models = env.GEMINI_MODELS
      ? env.GEMINI_MODELS.split(",").map((m) => m.trim()).filter(Boolean)
      : MODELS;
    const attempts = []; // "round N model: reason" for each failed attempt
    const deadModels = new Set(); // models that don't exist for this key; never retried
    const startedAt = Date.now();
    let first = true;

    for (let round = 1; round <= ROUNDS; round++) {
      for (const model of models) {
        if (deadModels.has(model)) continue;

        const remaining = TOTAL_BUDGET_MS - (Date.now() - startedAt);
        if (remaining < 3000) break;

        // Pause between attempts so a briefly overloaded model has a moment to recover.
        if (!first) await sleep(RETRY_DELAY_MS);
        first = false;

        const label = `round ${round} ${model}`;
        let geminiRes;
        let data;
        try {
          // The timeout covers both the request and reading the response body.
          geminiRes = await fetch(geminiUrl(model), {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
            body: buildBody(model),
            signal: AbortSignal.timeout(Math.min(MODEL_TIMEOUT_MS, remaining)),
          });
          data = await geminiRes.json().catch((err) => {
            if (err?.name === "TimeoutError" || err?.name === "AbortError") throw err;
            return null;
          });
        } catch (err) {
          const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
          console.warn(`KernoTab: ${label} ${timedOut ? "timed out" : "network error"}, retrying.`);
          attempts.push(`${label}: ${timedOut ? "timed out" : "network error"}`);
          continue;
        }

        if (!geminiRes.ok) {
          const msg = data?.error?.message || `HTTP ${geminiRes.status}`;
          if (geminiRes.status === 404 || UNAVAILABLE_MODEL_MSG.test(msg)) {
            deadModels.add(model);
            attempts.push(`${label}: unavailable (HTTP ${geminiRes.status})`);
            continue;
          }
          if (BUSY_STATUS.has(geminiRes.status)) {
            console.warn(`KernoTab: ${label} returned ${geminiRes.status}, retrying. ${msg}`);
            attempts.push(`${label}: HTTP ${geminiRes.status}`);
            continue;
          }
          // Other errors (bad key, bad request) won't be fixed by retrying. 500 tells the
          // extension not to auto-retry either.
          return json({ error: `Gemini API error (${model}): ${msg}` }, 500);
        }

        if (!data) {
          attempts.push(`${label}: unreadable response`);
          continue;
        }

        const candidate = data?.candidates?.[0];
        const text = (candidate?.content?.parts || []).map((p) => p.text || "").join("").trim();

        if (!text) {
          const reason = data?.promptFeedback?.blockReason || candidate?.finishReason || "unknown";
          return json({ error: `The model returned no answer (reason: ${reason}).` }, 500);
        }

        return json(
          { result: text, mode, level, truncated, model },
          200,
          { "X-RateLimit-Remaining": String(rl.remaining), "X-Model-Used": model }
        );
      }
    }

    // Every attempt failed: models busy, out of quota, timed out, or unavailable.
    return json(
      {
        error: "All AI models are busy or unavailable right now. Please try again in a minute.",
        attempts,
      },
      503,
      { "Retry-After": "5" }
    );
  },
};

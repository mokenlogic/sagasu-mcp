#!/usr/bin/env node
/**
 * Sagasu MCP Server (@mokenlogic/sagasu-mcp)
 *
 * Exposes Sagasu (Continual Decision Model) over the Model Context Protocol (stdio):
 *   - sagasu_health_check      : Check live API health and uptime
 *   - sagasu_predict_intent    : Score 1..16 EN/JA/ZH behavioral questions (returns probabilities, event verifiability and token usage)
 *   - sagasu_compile_question  : Verify event-definability & compile rule DSL for a natural-language question
 *   - sagasu_get_report        : Fetch live prospective ROC AUC, calibration bias, and evolution status
 *   - sagasu_get_utm_cohorts   : Fetch live UTM / ad-entry cohort breakdown for a site
 *   - sagasu_generate_probe    : Generate ~6KB gzipped standalone browser probe + server proxy snippet (HTML / Next.js / Shopify)
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const DEFAULT_API_URL = (
  process.env.SAGASU_API_URL ||
  process.env.UWP_API_URL ||
  "https://api.sagasu.ai"
).replace(/\/+$/, "");

function getApiKey(override?: string): string {
  const key = (override || process.env.SAGASU_API_KEY || process.env.UWP_API_KEY || "").trim();
  if (!key) {
    throw new Error(
      "Missing SAGASU_API_KEY. Set the SAGASU_API_KEY environment variable in your MCP config (get a free 15M-token key at https://console.sagasu.ai)."
    );
  }
  return key;
}

async function sagasuRequest(
  path: string,
  options: { method?: "GET" | "POST"; body?: unknown; requireAuth?: boolean } = {}
): Promise<unknown> {
  const { method = "GET", body, requireAuth = true } = options;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "User-Agent": "sagasu-mcp/0.2.2",
  };
  if (requireAuth) {
    headers["Authorization"] = `Bearer ${getApiKey()}`;
  }

  const res = await fetch(`${DEFAULT_API_URL}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });

  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // keep raw text
  }

  if (!res.ok) {
    const detail = typeof parsed === "string" ? parsed.slice(0, 300) : JSON.stringify(parsed).slice(0, 300);
    if (res.status === 401 || res.status === 403) {
      throw new Error(`Authentication failed (HTTP ${res.status}): verify SAGASU_API_KEY. Detail: ${detail}`);
    }
    if (res.status === 402) {
      throw new Error(`Monthly free token quota exceeded (HTTP 402). Upgrade at https://console.sagasu.ai. Detail: ${detail}`);
    }
    if (res.status === 422) {
      throw new Error(`Validation error (HTTP 422): check request fields against https://sagasu.ai/docs/api.md. Detail: ${detail}`);
    }
    throw new Error(`Sagasu API error (HTTP ${res.status}): ${detail}`);
  }
  return parsed;
}

function toolOk(data: unknown, textOverride?: string) {
  return {
    content: [{ type: "text" as const, text: textOverride ?? JSON.stringify(data, null, 2) }],
  };
}

function toolErr(err: unknown) {
  const msg = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: "text" as const, text: `Error: ${msg}` }],
  };
}

const PageEventSchema = z.object({
  url: z.string().min(1).max(512).describe("Page path or URL (auto-scrubbed for PII, e.g. '/pricing')"),
  title: z.string().max(200).default("").describe("Page title (auto-scrubbed on sensitive paths)"),
  dwell_ms: z.number().min(0).default(0).describe("Active dwell duration on this page in milliseconds"),
  scroll_screens: z.number().min(0).default(0).describe("Max vertical screens scrolled (e.g. 1.5)"),
  clicks: z.number().int().min(0).default(0).describe("Click count on this page"),
});

const QuestionInputSchema = z.object({
  question_id: z.string().max(80).optional().describe("Stable identifier (e.g. 'will_visit_cart_or_checkout')"),
  question_text: z.string().min(1).max(300).describe("Natural-language question in English, Japanese, or Chinese"),
  lang: z.enum(["en", "ja", "zh"]).default("en").describe("Language code: 'en' | 'ja' | 'zh'"),
  site_prior: z.number().gt(0).lt(1).optional().describe("Optional Day 1+ lagged site base rate (0..1)"),
});

const server = new McpServer({
  name: "sagasu-mcp-server",
  version: "0.2.2",
});

// 1. Health check
server.registerTool(
  "sagasu_health_check",
  {
    title: "Check Sagasu API Health",
    description:
      "Check live liveness and uptime of the Sagasu continual decision model endpoint (no API key required).",
    inputSchema: {},
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  async () => {
    try {
      const data = await sagasuRequest("/health", { method: "GET", requireAuth: false });
      return toolOk(data);
    } catch (err) {
      return toolErr(err);
    }
  }
);

// 2. Predict visitor intent
server.registerTool(
  "sagasu_predict_intent",
  {
    title: "Predict Real-Time Web Visitor Intent",
    description:
      "Score 1 to 16 natural-language behavioral questions (EN/JA/ZH) for an anonymized web visitor trajectory. Returns a probability (0..1) and verifiable_against_events for each question. Treat unverifiable answers as estimates. Includes billed input token usage (output tokens = 0). Never pass PII.",
    inputSchema: {
      site_id: z.string().min(1).max(128).describe("Site identifier (e.g. 'shop.example.com')"),
      device: z.enum(["desktop", "mobile", "tablet"]).default("mobile").describe("Visitor device type"),
      source_type: z
        .enum(["direct", "search", "social", "referral", "paid", "email", "other"])
        .default("search")
        .describe("Traffic acquisition source"),
      is_new_visitor: z.boolean().default(true).describe("Whether this is a new visitor"),
      session_seconds: z.number().min(0).optional().describe("Total elapsed session seconds"),
      timezone: z.string().default("UTC").describe("Site IANA timezone (e.g. 'America/New_York', 'Asia/Tokyo')"),
      ad_tags: z
        .array(z.string().max(64))
        .max(24)
        .default([])
        .describe("Optional zero-PII UTM/ad-context tags (e.g. ['ctx:promotion', 'detail:sale', 'src:meta'])"),
      pages: z.array(PageEventSchema).min(1).max(50).describe("Ordered pages viewed in this session"),
      questions: z.array(QuestionInputSchema).min(1).max(16).describe("1..16 natural-language questions to score"),
      session_id: z.string().max(128).optional().describe("Optional ephemeral anonymous UUID for shadow logging"),
      shadow_log: z.boolean().default(false).describe("Set true (with session_id) to feed continual self-evolution"),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  async (args) => {
    try {
      const payload = {
        site: { site_id: args.site_id },
        session_id: args.session_id ?? null,
        shadow_log: args.shadow_log,
        timezone: args.timezone,
        is_new_visitor: args.is_new_visitor,
        device: args.device,
        source_type: args.source_type,
        session_seconds: args.session_seconds ?? null,
        ad_tags: args.ad_tags,
        pages: args.pages,
        questions: args.questions,
      };
      const data = await sagasuRequest("/v1/predict", { method: "POST", body: payload, requireAuth: true });
      return toolOk(data);
    } catch (err) {
      return toolErr(err);
    }
  }
);

// 3. Compile & validate question verifiability
server.registerTool(
  "sagasu_compile_question",
  {
    title: "Validate and Compile Behavioral Question",
    description:
      "Check whether a natural-language question (EN/JA/ZH) is verifiable against recorded website events and inspect its compiled rule DSL before deploying it to production.",
    inputSchema: {
      question_text: z.string().min(1).max(300).describe("Natural-language question to validate"),
      lang: z.enum(["en", "ja", "zh"]).default("en").describe("Language code: 'en' | 'ja' | 'zh'"),
      site_id: z.string().max(128).default("default_site").describe("Site identifier"),
      path_prefixes: z
        .array(z.string().max(128))
        .max(50)
        .default([])
        .describe("Optional scrubbed site path prefixes (e.g. ['/pricing', '/contact', '/cart'])"),
      has_popup: z.boolean().default(false).describe("Whether the site runs popup widgets"),
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  async (args) => {
    try {
      const payload = {
        question_text: args.question_text,
        lang: args.lang,
        site: {
          site_id: args.site_id,
          path_prefixes: args.path_prefixes,
          has_popup: args.has_popup,
        },
      };
      const data = await sagasuRequest("/v1/compile-question", { method: "POST", body: payload, requireAuth: true });
      return toolOk(data);
    } catch (err) {
      return toolErr(err);
    }
  }
);

// 4. Live prospective accuracy & continual-evolution report
server.registerTool(
  "sagasu_get_report",
  {
    title: "Get Live Prospective Accuracy & Self-Evolution Report",
    description:
      "Fetch real-world prospective shadow evaluation metrics (ROC AUC, calibration bias, active route, completed human sessions, and filtered bots) for a connected site.",
    inputSchema: {
      site_id: z.string().min(1).max(128).describe("Site identifier (e.g. 'shop.example.com')"),
      since_hours: z.number().min(1).max(2160).optional().describe("Optional rolling window in hours (e.g. 24)"),
      min_age_seconds: z
        .number()
        .min(30)
        .max(86400)
        .default(300)
        .describe("Minimum session inactivity seconds before scoring ground truth (default 300)"),
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  async (args) => {
    try {
      const qs = new URLSearchParams({
        site_id: args.site_id,
        min_age_seconds: String(args.min_age_seconds),
      });
      if (args.since_hours !== undefined) {
        qs.set("since_hours", String(Math.round(args.since_hours)));
      }
      const data = await sagasuRequest(`/v1/shadow/report?${qs.toString()}`, { method: "GET", requireAuth: true });
      return toolOk(data);
    } catch (err) {
      return toolErr(err);
    }
  }
);

// 5. UTM / Ad-Entry cohort breakdown
server.registerTool(
  "sagasu_get_utm_cohorts",
  {
    title: "Get UTM & Ad-Entry Intent Cohort Breakdown",
    description:
      "Fetch live per-UTM-tag behavioral intent breakdown (actual vs predicted rates across utm_context, utm_source, utm_medium, utm_campaign, utm_content) for a connected site.",
    inputSchema: {
      site_id: z.string().min(1).max(128).describe("Site identifier"),
      since_hours: z.number().min(1).max(2160).default(24).describe("Rolling window in hours (default 24)"),
      min_sessions: z.number().int().min(1).max(10000).default(10).describe("Minimum sessions per tag to include (default 10)"),
      prefix: z
        .enum(["all", "ctx", "detail", "src", "med", "camp", "content"])
        .default("all")
        .describe("Optional tag group filter"),
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  async (args) => {
    try {
      const qs = new URLSearchParams({
        site_id: args.site_id,
        since_hours: String(Math.round(args.since_hours)),
        min_age_seconds: "300",
      });
      const report = (await sagasuRequest(`/v1/shadow/report?${qs.toString()}`, {
        method: "GET",
        requireAuth: true,
      })) as { ad_tag_breakdown?: Array<{ tag: string; n_sessions: number; [k: string]: unknown }>; questions?: Record<string, unknown> };
      const allTags = Array.isArray(report?.ad_tag_breakdown) ? report.ad_tag_breakdown : [];
      const filtered = allTags.filter((item) => {
        if (item.n_sessions < args.min_sessions) return false;
        if (args.prefix !== "all" && !item.tag.startsWith(`${args.prefix}:`)) return false;
        return true;
      });
      return toolOk({
        site_id: args.site_id,
        since_hours: args.since_hours,
        min_sessions: args.min_sessions,
        total_tags_observed: allTags.length,
        matching_cohorts: filtered,
      });
    } catch (err) {
      return toolErr(err);
    }
  }
);

// 6. Generate drop-in ~6KB gzipped standalone web probe + server proxy
server.registerTool(
  "sagasu_generate_probe",
  {
    title: "Generate Standalone Web Probe & Proxy",
    description:
      "Generate a ready-to-paste integration snippet (~6KB gzipped standalone browser probe + server-side API key proxy) for HTML, Next.js, or Shopify stores with real-time popup/webhook event hooks.",
    inputSchema: {
      site_id: z.string().min(1).max(128).describe("Target site domain or ID (e.g. 'shop.example.com')"),
      framework: z.enum(["html", "nextjs", "shopify"]).default("shopify").describe("Target site stack"),
      lang: z.enum(["en", "ja", "zh"]).default("en").describe("Default language for sample questions"),
      questions: z
        .array(
          z.object({
            question_id: z.string().min(1).max(80),
            question_text: z.string().min(1).max(300),
          })
        )
        .min(1)
        .max(16)
        .optional()
        .describe("Custom questions to embed (defaults to exit risk + cart/checkout intent)"),
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async (args) => {
    const defaultQs =
      args.lang === "ja"
        ? [
            { question_id: "will_leave_immediately", question_text: "この訪問者はこのページを見てすぐ離脱しますか？", lang: "ja" },
            { question_id: "will_visit_cart_or_checkout", question_text: "この訪問でカートまたは購入手続きに進みますか？", lang: "ja" },
          ]
        : args.lang === "zh"
          ? [
              { question_id: "will_leave_immediately", question_text: "该访客看完这一页就会离开吗？", lang: "zh" },
              { question_id: "will_visit_cart_or_checkout", question_text: "该访客本次访问会加购或进入结账页吗？", lang: "zh" },
            ]
          : [
              { question_id: "will_leave_immediately", question_text: "Will this visitor leave immediately after this page?", lang: "en" },
              { question_id: "will_visit_cart_or_checkout", question_text: "Will this visitor add to cart or enter checkout?", lang: "en" },
            ];

    const qList = args.questions
      ? args.questions.map((q) => ({ ...q, lang: args.lang }))
      : defaultQs;

    const browserSnippet = `<script defer src="https://sagasu.ai/sdk/probe.js"></script>
<script>
window.addEventListener("DOMContentLoaded", function () {
  window.Sagasu.init({
    siteId: ${JSON.stringify(args.site_id)},
    endpoint: "/api/sagasu-proxy",
    shadowLog: true,
    questions: ${JSON.stringify(qList, null, 2)}
  });
});

// React to hesitant high-intent visitors (works with Shopify themes, Klaviyo, Crisp, or custom popups)
window.addEventListener("sagasu:predict", function (e) {
  var s = e.detail.scores || {};
  if (s.will_leave_immediately >= 0.60 && s.will_visit_cart_or_checkout >= 0.15) {
    // Trigger your rescue popup, live chat, or A/B test event
  }
});
</script>`;

    const proxySnippet =
      args.framework === "nextjs"
        ? `// app/api/sagasu-proxy/route.ts (set SAGASU_API_KEY in server env — never NEXT_PUBLIC_)
const SITE_ID = ${JSON.stringify(args.site_id)};
const ALLOWED_ORIGIN = "https://" + SITE_ID;

export async function POST(req: Request) {
  const origin = req.headers.get("origin");
  if (origin && origin !== ALLOWED_ORIGIN) return new Response("Forbidden", { status: 403 });
  const apiKey = process.env.SAGASU_API_KEY;
  if (!apiKey) return new Response("Missing SAGASU_API_KEY", { status: 500 });
  const body = JSON.parse(await req.text());
  const { kind, payload } = body;
  const path = kind === "event" ? "/v1/shadow/event" : "/v1/predict";
  if (kind === "event") payload.site_id = SITE_ID;
  else payload.site = { ...(payload.site || {}), site_id: SITE_ID };
  const upstream = await fetch("https://api.sagasu.ai" + path, {
    method: "POST",
    headers: { "X-API-Key": apiKey, "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return new Response(await upstream.text(), {
    status: upstream.status,
    headers: { "Content-Type": "application/json" },
  });
}`
        : args.framework === "shopify"
          ? `// Cloudflare Worker edge proxy for Shopify (set SAGASU_API_KEY secret via wrangler)
export default {
  async fetch(request: Request, env: { SAGASU_API_KEY: string }): Promise<Response> {
    const SITE_ID = ${JSON.stringify(args.site_id)};
    const ALLOWED_ORIGIN = "https://" + SITE_ID;
    const origin = request.headers.get("Origin") || "";
    const cors = { "Access-Control-Allow-Origin": ALLOWED_ORIGIN, "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type" };
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (origin && origin !== ALLOWED_ORIGIN) return new Response("Forbidden", { status: 403 });
    const body = JSON.parse(await request.text());
    const { kind, payload } = body;
    const path = kind === "event" ? "/v1/shadow/event" : "/v1/predict";
    if (kind === "event") payload.site_id = SITE_ID;
    else payload.site = { ...(payload.site || {}), site_id: SITE_ID };
    const upstream = await fetch("https://api.sagasu.ai" + path, {
      method: "POST",
      headers: { "X-API-Key": env.SAGASU_API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    return new Response(await upstream.text(), { status: upstream.status, headers: { ...cors, "Content-Type": "application/json" } });
  },
};`
          : `// Express / Node proxy route (/api/sagasu-proxy) — accepts both JSON and sendBeacon text/plain
const SITE_ID = ${JSON.stringify(args.site_id)};
app.post("/api/sagasu-proxy", express.text({ type: "*/*" }), async (req, res) => {
  const origin = req.headers.origin;
  if (origin && origin !== "https://" + SITE_ID) return res.status(403).end();
  const { kind, payload } = JSON.parse(req.body || "{}");
  const path = kind === "event" ? "/v1/shadow/event" : "/v1/predict";
  if (kind === "event") payload.site_id = SITE_ID;
  else payload.site = { ...(payload.site || {}), site_id: SITE_ID };
  const upstream = await fetch("https://api.sagasu.ai" + path, {
    method: "POST",
    headers: { "X-API-Key": process.env.SAGASU_API_KEY, "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  res.status(upstream.status).type("application/json").send(await upstream.text());
});`;

    const md = [
      `# Sagasu Standalone Integration (${args.framework} · ${args.site_id})`,
      "",
      "## 1. Server-Side Proxy (required — keeps `SAGASU_API_KEY` secret)",
      "```ts",
      proxySnippet,
      "```",
      "",
      "## 2. Browser Probe (~6 KB gzipped, client + server PII scrubbing, zero cookies, auto UTM capture)",
      "```html",
      browserSnippet,
      "```",
      "",
      "Docs: https://sagasu.ai/docs/web-probe.md",
    ].join("\n");

    return toolOk({ site_id: args.site_id, framework: args.framework, markdown: md }, md);
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Sagasu MCP server running on stdio");
}

main().catch((err) => {
  console.error("Fatal MCP server error:", err);
  process.exit(1);
});

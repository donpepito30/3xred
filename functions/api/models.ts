interface Env {
  NODE_ENV?: string;
  APP_URL?: string;
}

// CORS configuration helper
function corsHeaders(origin: string | null = "*") {
  const allowedOrigin = origin || "*";
  return {
    "Access-Control-Allow-Origin": allowedOrigin,
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-App-Engine, Authorization, CF-Connecting-IP",
    "Access-Control-Max-Age": "86400", // 24 hours
  };
}

// In-memory rate limiting map (reinitialized per isolate, perfect for basic Edge protection)
const rateLimitMap = new Map<string, { count: number; lastReset: number }>();
const RATE_LIMIT_WINDOW = 60 * 1000; // 1 minute
const MAX_REQUESTS_PER_WINDOW = 30;

function rateLimiter(ip: string): boolean {
  const now = Date.now();
  const userData = rateLimitMap.get(ip) || { count: 0, lastReset: now };

  if (now - userData.lastReset > RATE_LIMIT_WINDOW) {
    userData.count = 0;
    userData.lastReset = now;
  }

  userData.count++;
  rateLimitMap.set(ip, userData);

  return userData.count <= MAX_REQUESTS_PER_WINDOW;
}

// Retry Logic
async function withRetry<T>(fn: () => Promise<T>, retries = 3, delay = 1000): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (retries <= 0) throw error;
    await new Promise(resolve => setTimeout(resolve, delay));
    return withRetry(fn, retries - 1, delay * 2);
  }
}

export const onRequest = async (context: any) => {
  const { request, params } = context;
  const origin = request.headers.get("Origin");

  // Handle OPTIONS preflight requests
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: corsHeaders(origin)
    });
  }

  // Only allow GET requests
  if (request.method !== "GET") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: {
        "Content-Type": "application/json",
        ...corsHeaders(origin)
      }
    });
  }

  // Get client IP safely in Cloudflare (always available in request.headers)
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";

  // Apply Rate Limiting
  if (!rateLimiter(ip)) {
    console.log(`[Cloudflare Pages - Rate Limit] Blocked IP: ${ip}`);
    return new Response(JSON.stringify({ error: "Too many requests. Data access throttled." }), {
      status: 429,
      headers: {
        "Content-Type": "application/json",
        "X-App-Engine": "REDEX-Central-Core-Edge",
        ...corsHeaders(origin)
      }
    });
  }

  try {
    // Type parameter validation (e.g. models/online)
    const type = params?.type;
    const typeStr = Array.isArray(type) ? type[0] : type;

    if (typeStr && typeStr !== "online") {
      return new Response(JSON.stringify({ error: "Invalid resource type requested" }), {
        status: 400,
        headers: {
          "Content-Type": "application/json",
          ...corsHeaders(origin)
        }
      });
    }

    const baseUrl = typeStr === "online"
      ? "https://go.whitetrafsa.com/api/models/online"
      : "https://go.whitetrafsa.com/api/models";

    // URL parsing & query param sanitization
    const url = new URL(request.url);
    const queryParams = new URLSearchParams();
    const safeKeyRegex = /^[a-zA-Z0-9_\-]+$/;

    url.searchParams.forEach((value, key) => {
      // Prevent parameter injection/pollution by validating query keys
      if (!safeKeyRegex.test(key)) {
        console.log(`[Cloudflare Pages - Security] Blocked key: "${key}"`);
        return;
      }
      // Sanitize values to prevent injection patterns or script-like content
      const sanitizedValue = value.replace(/[\langle\rangle"';\\]/g, "");
      queryParams.append(key, sanitizedValue);
    });

    const targetUrl = `${baseUrl}?${queryParams.toString()}`;
    console.log(`[Cloudflare Pages - Proxy] Fetching: ${targetUrl}`);

    // Fetch from target with resilient retry logic and clean headers (no spoofing)
    const data = await withRetry(async () => {
      try {
        console.log(`[Cloudflare Proxy] Attempting standard clean fetch`);
        const response = await fetch(targetUrl, {
          headers: {
            "Accept": "application/json",
            "User-Agent": "REDEX-Central-Core-Edge/1.0"
          }
        });
        
        if (response.ok) {
          const body = await response.json();
          console.log(`[Cloudflare Proxy] Fetch succeeded!`);
          return body;
        }
        
        const errText = await response.text().catch(() => "");
        throw new Error(`API Status ${response.status} - ${errText.substring(0, 100)}`);
      } catch (e: any) {
        console.log(`[Cloudflare Proxy] Fetch error: ${e?.message || e}`);
        throw e;
      }
    });

    // Build standard secure response with CORS headers
    return new Response(JSON.stringify(data), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "X-App-Engine": "REDEX-Central-Core-Edge",
        "X-Content-Type-Options": "nosniff",
        "X-XSS-Protection": "1; mode=block",
        "Referrer-Policy": "strict-origin-when-cross-origin",
        "Cache-Control": "public, max-age=15", // Cloudflare Edge micro-caching
        ...corsHeaders(origin)
      }
    });

  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : "Network failure";
    console.log(`[Cloudflare Pages - Error] Reason: ${errorMsg}`);
    return new Response(JSON.stringify({ 
      error: "Discovery link unstable. Retrying synchronization.",
      details: errorMsg
    }), {
      status: 500,
      headers: {
        "Content-Type": "application/json",
        "X-App-Engine": "REDEX-Central-Core-Edge",
        ...corsHeaders(origin)
      }
    });
  }
};

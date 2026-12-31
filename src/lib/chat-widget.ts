/**
 * The "Chat with us" widget on founders.click's own pages.
 *
 * The widget is the owner's chat, served from app.poolrentalnearme.com. Its
 * script adds a floating button and, on the first click, an iframe to the
 * chat at CHAT_WIDGET_ORIGIN, passing the page's hostname and its full URL
 * (location.href, query and hash included). It is loaded by
 * src/components/ChatWidget.tsx, never server-rendered.
 *
 * Trust: the script is fetched live from the chat app on every page load
 * (no integrity pin is possible — the chat app generates it) and runs as
 * founders.click, including on signed-in /app pages, where the Supabase
 * session sits in localStorage. That makes the chat app's hosting part of
 * founders.click's trust boundary — a decision the owner made by choosing
 * the live embed. A future CSP must allow CHAT_WIDGET_ORIGIN for script-src
 * and frame-src.
 *
 * Where it never shows:
 *  - customers' pages — /a/* on their own hostnames, the /s/ previews,
 *    legacy /p/ pages and /apply/ affiliate pages (isTenantPath, the set the
 *    security headers treat as customer pages). They are theirs, and must
 *    never carry founders.click's chat;
 *  - pages whose URL is a credential, because opening the chat sends the URL:
 *    the password form (reached from a recovery link), the template receipt
 *    (/sharetribe-templates/<slug>/download?session_id=… re-issues the paid
 *    download and the buyer's email to anyone holding it), and any URL still
 *    carrying a token in its query or hash (auth landings, checkout returns).
 * Paths are compared lower-cased: the router matches routes case-insensitively.
 */
import { isTenantSurfacePath } from "@/components/templates/tenant-shell";
import { isTenantPath } from "@/lib/security-headers";

/** The embed script, exactly as the chat app issues it for founders.click. */
export const CHAT_WIDGET_SRC =
  "https://app.poolrentalnearme.com/_api/chat-widget/script?t=QdqwegfMhv3stRfhnr";

/** Where the widget's chat iframe is served from. */
export const CHAT_WIDGET_ORIGIN = "https://app.poolrentalnearme.com";

/**
 * Set on <html> while the widget must not be visible. src/styles.css hides
 * the widget's own elements (#rst-chat-btn, #rst-chat-box) under it.
 */
export const CHAT_WIDGET_HIDDEN_ATTR = "data-chat-widget-hidden";

/** Platform paths whose URL is a credential (see the header). */
const NO_CHAT_PATHS: readonly RegExp[] = [
  /^\/reset-password$/,
  /^\/sharetribe-templates\/[^/]+\/download$/,
];

/** Query or hash keys that carry a secret: Supabase auth, Stripe checkout returns, OAuth codes. */
const CREDENTIAL_KEYS: ReadonlySet<string> = new Set([
  "access_token",
  "refresh_token",
  "provider_token",
  "provider_refresh_token",
  "token",
  "token_hash",
  "code",
  "session_id",
]);

/** Does a query string or hash ("?a=1", "#a=1", or without the prefix) carry a credential? */
export function carriesCredential(part: string | null | undefined): boolean {
  const s = (part ?? "").replace(/^[?#]/, "");
  if (!s) return false;
  for (const key of new URLSearchParams(s).keys()) {
    if (CREDENTIAL_KEYS.has(key.toLowerCase())) return true;
  }
  return false;
}

/** May the chat widget show at this location? */
export function chatWidgetAllowed(
  pathname: string | null | undefined,
  search?: string | null,
  hash?: string | null,
): boolean {
  const p = (pathname || "/").toLowerCase();
  if (isTenantSurfacePath(p) || isTenantPath(p)) return false;
  const bare = p.replace(/\/+$/, "") || "/";
  if (NO_CHAT_PATHS.some((re) => re.test(bare))) return false;
  return !carriesCredential(search) && !carriesCredential(hash);
}

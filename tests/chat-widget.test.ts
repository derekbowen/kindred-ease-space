/**
 * "Chat with us" widget: platform pages only. Run: bun tests/chat-widget.test.ts
 *
 * The widget is the owner's chat (app.poolrentalnearme.com). It must load on
 * founders.click's own pages and never on a page a customer owns — /a/* on
 * their hostname, /s/ previews, legacy /p/ pages, /apply/ affiliate pages —
 * nor where the URL is a credential (opening the chat sends the URL): the
 * password form, the template receipt, and any URL carrying a token.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CHAT_WIDGET_HIDDEN_ATTR,
  CHAT_WIDGET_ORIGIN,
  CHAT_WIDGET_SRC,
  carriesCredential,
  chatWidgetAllowed,
} from "../src/lib/chat-widget";
import { isTenantPath } from "../src/lib/security-headers";

let pass = 0,
  fail = 0;
const failed: string[] = [];
function t(name: string, cond: boolean, extra = "") {
  if (cond) {
    pass++;
    console.log(`  PASS  ${name}`);
  } else {
    fail++;
    failed.push(name);
    console.log(`  FAIL  ${name}  ${extra}`);
  }
}

const ROOT = join(import.meta.dir, "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

console.log("\n=== the embed ===");
{
  t(
    "the script is the one the chat app issued for founders.click",
    CHAT_WIDGET_SRC ===
      "https://app.poolrentalnearme.com/_api/chat-widget/script?t=QdqwegfMhv3stRfhnr",
  );
  const src = new URL(CHAT_WIDGET_SRC);
  t("loaded over https", src.protocol === "https:");
  t("from the chat's own origin", src.origin === CHAT_WIDGET_ORIGIN);
}

console.log("\n=== where it shows ===");
{
  for (const p of [
    "/",
    "/about",
    "/login",
    "/signup",
    "/beta",
    "/privacy",
    "/terms",
    "/help",
    "/help/billing/how-plans-work",
    "/sharetribe-templates",
    "/sharetribe-templates/poolshare",
    "/app",
    "/app/pages",
    "/app/billing",
    "/apply",
    "/admin",
    "",
    null,
    undefined,
  ]) {
    t(`shows on ${JSON.stringify(p)}`, chatWidgetAllowed(p));
  }
  for (const p of [
    "/a",
    "/a/",
    "/a/best-pool-rentals-in-austin",
    "/a/sitemap.xml",
    "/s/ws123/some-page",
    "/p/legacy-slug",
    "/apply/some-program",
    "/reset-password",
    "/reset-password/",
    "/sharetribe-templates/poolshare/download",
    "/sharetribe-templates/poolshare/download/",
    // The router matches routes case-insensitively, so these render the same pages.
    "/Reset-Password",
    "/RESET-PASSWORD",
    "/A/x",
    "/S/ws123/some-page",
    "/P/x",
    "/Apply/some-program",
    "/Sharetribe-Templates/poolshare/Download",
  ]) {
    t(`hidden on ${p}`, !chatWidgetAllowed(p));
  }
  for (const p of ["/a/x", "/p/x", "/s/w/x", "/apply/x"]) {
    t(
      `every path the security headers call a customer's (${p}) is excluded`,
      isTenantPath(p) && !chatWidgetAllowed(p),
    );
  }
}

console.log("\n=== URLs that carry a credential ===");
{
  const hidden: [string, string, string][] = [
    [
      "/",
      "",
      "access_token=eyJ.a.b&refresh_token=r1&expires_in=3600&token_type=bearer&type=magiclink",
    ],
    ["/", "", "#access_token=eyJ.a.b&type=recovery"],
    ["/app", "", "refresh_token=r1"],
    ["/app/billing", "?session_id=cs_live_abc", ""],
    ["/sharetribe-templates/poolshare", "?session_id=cs_live_abc", ""],
    ["/login", "?code=pkce-code-123", ""],
    ["/login", "?token_hash=abc&type=signup", ""],
    ["/signup", "?token=invite-abc", ""],
    ["/app", "?Access_Token=x", ""],
    ["/app/settings", "?provider_token=x", ""],
  ];
  for (const [p, q, h] of hidden) {
    t(`hidden on ${p}${q}${h ? "#" + h.replace(/^#/, "") : ""}`, !chatWidgetAllowed(p, q, h));
  }
  const shown: [string, string, string][] = [
    ["/", "", ""],
    ["/", "?utm_source=newsletter&ref=x", ""],
    ["/help", "?q=billing", "pricing"],
    ["/app/pages", "?page=2&sort=updated", ""],
    ["/sharetribe-templates", "?category=rentals", ""],
    ["/", "", "how-it-works"],
  ];
  for (const [p, q, h] of shown) {
    t(`shows on ${p}${q}${h ? "#" + h : ""}`, chatWidgetAllowed(p, q, h));
  }
  t(
    "an empty query or hash carries nothing",
    !carriesCredential("") && !carriesCredential(null) && !carriesCredential("#"),
  );
  t(
    "a value that merely mentions a token is not a credential key",
    !carriesCredential("?q=access_token"),
  );
}

console.log("\n=== wiring ===");
{
  const root = read("src/routes/__root.tsx");
  const component = read("src/components/ChatWidget.tsx");
  const css = read("src/styles.css");

  t(
    "the root imports the widget component",
    root.includes('import { ChatWidget } from "@/components/ChatWidget";'),
  );
  const mounts = root.split("<ChatWidget />").length - 1;
  t("the root mounts it exactly once", mounts === 1, String(mounts));
  const shellStart = root.indexOf("function RootShell");
  const componentStart = root.indexOf("function RootComponent");
  const identityStart = root.indexOf("/** Identity transitions");
  t(
    "the root's shell, component and auth bridge are where this test expects them",
    shellStart > 0 && componentStart > shellStart && identityStart > componentStart,
  );
  const shell = root.slice(shellStart, componentStart);
  t(
    "the shell slice is the HTML document",
    shell.includes("<html") && shell.includes("<Scripts />"),
  );
  t(
    "the HTML shell renders no chat script (customer pages are server-rendered by it too)",
    !shell.includes("ChatWidget") && !shell.includes("chat-widget"),
  );
  const body = root.slice(componentStart, identityStart);
  const tenantReturn = body.indexOf("if (tenant)");
  const platform = body.indexOf("<AuthStateBridge />");
  t(
    "it is mounted in the platform branch, after the customer-page early return",
    tenantReturn > 0 && platform > tenantReturn && body.indexOf("<ChatWidget />") > platform,
  );

  t(
    "the component decides with chatWidgetAllowed from the router's pathname, query and hash",
    /chatWidgetAllowed\(\s*s\.location\.pathname,\s*s\.location\.searchStr,\s*s\.location\.hash\s*\)/.test(
      component,
    ),
  );
  t(
    "the script is added in an effect, never server-rendered",
    component.includes("useEffect(") && component.includes('document.createElement("script")'),
  );
  t(
    "it is added once (deduplicated by a marker)",
    component.includes('querySelector("script[data-chat-widget]")') &&
      component.includes("script.dataset.chatWidget"),
  );
  t("it is loaded async", component.includes("script.async = true"));
  t(
    "leaving an allowed path (or unmounting) hides it",
    component.includes("return () => root.setAttribute(CHAT_WIDGET_HIDDEN_ATTR"),
  );
  t("no other external script is introduced", !/https?:\/\//.test(component));

  t(
    "the hide attribute is the one the stylesheet targets",
    CHAT_WIDGET_HIDDEN_ATTR === "data-chat-widget-hidden",
  );
  const rule = css.replace(/\/\*[\s\S]*?\*\//g, "").match(/([^{}]*#rst-chat-[^{}]*)\{([^}]*)\}/);
  const selectors = (rule?.[1] ?? "").split(",").map((x) => x.trim());
  t(
    "the stylesheet hides both widget elements under the attribute",
    selectors.includes("html[data-chat-widget-hidden] #rst-chat-btn") &&
      selectors.includes("html[data-chat-widget-hidden] #rst-chat-box"),
    rule?.[1] ?? "no rule",
  );
  t("…over the widget's own inline display", /display:\s*none\s*!important/.test(rule?.[2] ?? ""));
  const footer = read("src/components/site/SiteFooter.tsx");
  t(
    "the footer's last row leaves room for the fixed button (it covered Terms/Privacy/Contact)",
    /pt-5 pb-24 text-xs text-muted-foreground/.test(footer),
  );
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) {
  console.log("Failed:\n  " + failed.join("\n  "));
  process.exit(1);
}

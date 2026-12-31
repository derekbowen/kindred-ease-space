import { useEffect } from "react";
import { useRouterState } from "@tanstack/react-router";

import { CHAT_WIDGET_HIDDEN_ATTR, CHAT_WIDGET_SRC, chatWidgetAllowed } from "@/lib/chat-widget";

/**
 * Loads the "Chat with us" widget (see src/lib/chat-widget.ts) on the
 * platform's own pages, once, after hydration.
 *
 * The widget's button stays in <body> across client-side navigation, so
 * leaving for a location where it is not allowed (a customer page preview,
 * the password form, a URL carrying a token) hides it, and coming back shows
 * it again. The effect's
 * cleanup does the hiding, which also covers this component unmounting
 * because the root switched to a customer page.
 */
export function ChatWidget() {
  const allowed = useRouterState({
    select: (s) => chatWidgetAllowed(s.location.pathname, s.location.searchStr, s.location.hash),
  });

  useEffect(() => {
    if (!allowed) return;
    const root = document.documentElement;
    root.removeAttribute(CHAT_WIDGET_HIDDEN_ATTR);
    if (!document.querySelector("script[data-chat-widget]")) {
      const script = document.createElement("script");
      script.src = CHAT_WIDGET_SRC;
      script.async = true;
      script.dataset.chatWidget = "";
      document.body.appendChild(script);
    }
    return () => root.setAttribute(CHAT_WIDGET_HIDDEN_ATTR, "");
  }, [allowed]);

  return null;
}

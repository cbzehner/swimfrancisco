// The "tell me what's missing" form at the end of each page. The Worker emails
// the message to the site owner (worker/src/feedback.ts). Analytics records
// only that something was sent, never the text.
import { capture } from "./helpers/analytics.mjs";
import { t } from "./helpers/i18n.mjs";

export function mountFeedback(document) {
  const root = document.querySelector("[data-feedback]");
  if (!root) return null;
  const controller = new AbortController();
  const form = root.querySelector("form");
  const input = form.elements.message;
  const button = form.querySelector("button");
  const status = root.querySelector("[data-feedback-status]");
  // Without JavaScript the form could not send, so it stays hidden.
  root.hidden = false;

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const message = input.value.trim();
    if (!message || button.disabled) return;
    const page = window.location.pathname;
    button.disabled = true;
    // Anything typed now would be cleared unsent by the reset below.
    input.readOnly = true;
    status.textContent = "";
    let sent = false;
    try {
      const response = await fetch("/api/feedback", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message, page }),
        signal: controller.signal,
      });
      sent = response.ok;
    } catch {
      // Reported below; the message stays in the box.
    }
    if (controller.signal.aborted) return;
    button.disabled = false;
    input.readOnly = false;
    status.textContent = sent
      ? t("feedback_thanks", "Thanks! Your message was sent.")
      : t("feedback_failed", "That didn't send. Your message is still here, so please try again later.");
    if (!sent) return;
    form.reset();
    capture("feedback_sent", { page });
  }, { signal: controller.signal });

  return { dispose() { controller.abort(); } };
}

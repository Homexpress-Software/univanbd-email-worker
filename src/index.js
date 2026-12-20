import PostalMime from "postal-mime";

/**
 * Cloudflare Email Routing Worker for Univan Shipping Services Ltd.
 *
 * Inbound mail to info@univanbd.com is:
 *   1. forwarded to the team Gmail (FORWARD_TO) so the existing inbox keeps working;
 *   2. parsed and POSTed to the website's inbound webhook so it appears in the
 *      admin enquiry inbox (/admin/enquiries) where staff can reply.
 *
 * The request is signed with HMAC-SHA256:
 *   X-Univan-Timestamp: <unix seconds>
 *   X-Univan-Signature: hex HMAC(secret, "<timestamp>.<body>")
 *
 * The Worker never stores mail. If the webhook fails, the Gmail copy is still
 * delivered and the failure is only logged.
 */

const DEFAULT_FORWARD_TO = "raxcorpbd@gmail.com";
const DEFAULT_WEBHOOK_URL = "https://www.univanbd.com/api/webhooks/inbound-email";
const DEFAULT_MAX_WEBHOOK_BYTES = 10 * 1024 * 1024; // 10 MB
const TIMESTAMP_WINDOW_SECONDS = 10 * 60;

/** Hex HMAC-SHA256 of `data` with `secret`. */
export async function signPayload(secret, data) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return [...new Uint8Array(signature)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function formatFrom(mail, message) {
  const address = mail.from?.address;
  if (!address) return message.from;
  const name = (mail.from?.name ?? "").trim();
  return name ? `${name} <${address}>` : address;
}

export default {
  async email(message, env) {
    const forwardTo = env.FORWARD_TO || DEFAULT_FORWARD_TO;

    /* 1. Keep the team's Gmail copy. A failure is logged, never fatal. */
    try {
      await message.forward(forwardTo);
    } catch (error) {
      console.error(`[univanbd-email-worker] forward to ${forwardTo} failed:`, error);
    }

    /* 2. Post a signed copy to the website. */
    const webhookUrl = env.INBOUND_WEBHOOK_URL || DEFAULT_WEBHOOK_URL;
    const secret = env.INBOUND_EMAIL_SECRET;
    if (!secret) {
      console.error("[univanbd-email-worker] INBOUND_EMAIL_SECRET is not set; skipping webhook");
      return;
    }

    const maxBytes = Number(env.MAX_WEBHOOK_BYTES) || DEFAULT_MAX_WEBHOOK_BYTES;
    const raw = await new Response(message.raw).arrayBuffer();
    if (raw.byteLength > maxBytes) {
      console.warn(
        `[univanbd-email-worker] message is ${raw.byteLength} bytes (> ${maxBytes}); forwarded to Gmail only`,
      );
      return;
    }

    let mail;
    try {
      mail = await new PostalMime().parse(raw);
    } catch (error) {
      console.error("[univanbd-email-worker] could not parse the message:", error);
      return;
    }

    const payload = JSON.stringify({
      from: formatFrom(mail, message),
      to: message.to,
      subject: mail.subject ?? "",
      text: mail.text ?? "",
      html: mail.text ? "" : (mail.html ?? ""),
      messageId: mail.messageId ?? "",
    });

    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = await signPayload(secret, `${timestamp}.${payload}`);

    try {
      const response = await fetch(webhookUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Univan-Timestamp": timestamp,
          "X-Univan-Signature": signature,
        },
        body: payload,
      });
      if (!response.ok) {
        console.error(
          `[univanbd-email-worker] webhook ${response.status}: ${await response.text()}`,
        );
      }
    } catch (error) {
      console.error("[univanbd-email-worker] webhook request failed:", error);
    }
  },
};

export { DEFAULT_FORWARD_TO, DEFAULT_WEBHOOK_URL, TIMESTAMP_WINDOW_SECONDS };

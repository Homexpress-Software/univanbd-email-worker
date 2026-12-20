import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import worker, { signPayload } from "../src/index.js";

const SECRET = "test-secret";

function rawEmail({
  subject = "Hello",
  body = "Test body",
  messageId = "<test-1@example.test>",
  html = null,
} = {}) {
  const headers = [
    "From: Visitor <visitor@example.test>",
    "To: info@univanbd.com",
    `Subject: ${subject}`,
    `Message-ID: ${messageId}`,
    "Date: Mon, 21 Dec 2026 10:00:00 +0600",
    "MIME-Version: 1.0",
  ];
  if (html !== null) {
    headers.push('Content-Type: multipart/alternative; boundary="b1"');
    return `${headers.join("\r\n")}\r\n\r\n--b1\r\nContent-Type: text/html; charset=utf-8\r\n\r\n${html}\r\n--b1--\r\n`;
  }
  headers.push("Content-Type: text/plain; charset=utf-8");
  return `${headers.join("\r\n")}\r\n\r\n${body}\r\n`;
}

function makeMessage(raw, { from = "visitor@example.test", to = "info@univanbd.com", forward } = {}) {
  const forwarded = [];
  const bytes = new TextEncoder().encode(raw);
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
  return {
    forwarded,
    message: {
      raw: stream,
      from,
      to,
      forward: forward ?? (async (dest) => forwarded.push(dest)),
    },
  };
}

function stubFetch(respond = () => new Response("ok", { status: 200 })) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return respond(url, init);
  };
  return { calls, restore: () => (globalThis.fetch = original) };
}

const testEnv = (extra = {}) => ({
  FORWARD_TO: "team@example.test",
  INBOUND_WEBHOOK_URL: "https://example.test/hook",
  INBOUND_EMAIL_SECRET: SECRET,
  ...extra,
});

test("forwards to Gmail and posts a signed payload", async () => {
  const fetchStub = stubFetch();
  try {
    const { message, forwarded } = makeMessage(rawEmail());
    await worker.email(message, testEnv(), {});

    assert.deepEqual(forwarded, ["team@example.test"]);
    assert.equal(fetchStub.calls.length, 1);

    const { url, init } = fetchStub.calls[0];
    assert.equal(url, "https://example.test/hook");
    assert.equal(init.method, "POST");
    assert.equal(init.headers["Content-Type"], "application/json");

    const timestamp = init.headers["X-Univan-Timestamp"];
    const expected = createHmac("sha256", SECRET)
      .update(`${timestamp}.${init.body}`)
      .digest("hex");
    assert.equal(init.headers["X-Univan-Signature"], expected);
    assert.equal(await signPayload(SECRET, `${timestamp}.${init.body}`), expected);

    const payload = JSON.parse(init.body);
    assert.equal(payload.from, "Visitor <visitor@example.test>");
    assert.equal(payload.to, "info@univanbd.com");
    assert.equal(payload.subject, "Hello");
    assert.match(payload.text, /Test body/);
    assert.equal(payload.messageId, "<test-1@example.test>");
  } finally {
    fetchStub.restore();
  }
});

test("an HTML-only message is sent as html", async () => {
  const fetchStub = stubFetch();
  try {
    const { message } = makeMessage(rawEmail({ html: "<p>Hello <b>there</b></p>" }));
    await worker.email(message, testEnv(), {});
    const payload = JSON.parse(fetchStub.calls[0].init.body);
    assert.match(payload.html, /Hello/);
    assert.equal(payload.text, "");
  } finally {
    fetchStub.restore();
  }
});

test("without a secret the mail is still forwarded but no webhook is sent", async () => {
  const fetchStub = stubFetch();
  try {
    const { message, forwarded } = makeMessage(rawEmail());
    await worker.email(message, testEnv({ INBOUND_EMAIL_SECRET: "" }), {});
    assert.deepEqual(forwarded, ["team@example.test"]);
    assert.equal(fetchStub.calls.length, 0);
  } finally {
    fetchStub.restore();
  }
});

test("oversized messages are forwarded only", async () => {
  const fetchStub = stubFetch();
  try {
    const { message, forwarded } = makeMessage(rawEmail());
    await worker.email(message, testEnv({ MAX_WEBHOOK_BYTES: "10" }), {});
    assert.deepEqual(forwarded, ["team@example.test"]);
    assert.equal(fetchStub.calls.length, 0);
  } finally {
    fetchStub.restore();
  }
});

test("a webhook error is logged, not thrown", async () => {
  const fetchStub = stubFetch(() => new Response("boom", { status: 500 }));
  try {
    const { message } = makeMessage(rawEmail());
    await worker.email(message, testEnv(), {});
    assert.equal(fetchStub.calls.length, 1);
  } finally {
    fetchStub.restore();
  }
});

test("a forward failure does not stop the webhook", async () => {
  const fetchStub = stubFetch();
  try {
    const { message } = makeMessage(rawEmail(), {
      forward: async () => {
        throw new Error("forward failed");
      },
    });
    await worker.email(message, testEnv(), {});
    assert.equal(fetchStub.calls.length, 1);
  } finally {
    fetchStub.restore();
  }
});

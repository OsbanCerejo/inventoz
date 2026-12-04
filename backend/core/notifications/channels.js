"use strict";

// Channel adapters. An adapter is { send({ delivery, message }) → { status: "sent" | "delivered", provider,
// providerMessageId } } and throws when the provider refused or could not be reached (the worker retries).
// A channel with no adapter in the registry is not configured: its deliveries are marked "suppressed".
// Adding WhatsApp or SMS later is one adapter registered here, no table change.

const escapeHtml = (text) =>
  String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// Templates by templateKey: ({ topic, payload }) → { subject, text, html }. Topics add theirs as they are built.
const templates = new Map();

const defaultTemplate = ({ topic, payload = {} }) => {
  const subject = payload.subject || `Inventoz: ${topic}`;
  const lines =
    payload.text ||
    payload.body ||
    Object.entries(payload)
      .filter(([, v]) => v === null || ["string", "number", "boolean"].includes(typeof v))
      .map(([k, v]) => `${k}: ${v}`)
      .join("\n");
  return {
    subject,
    text: lines,
    html: `<div>${escapeHtml(lines).replace(/\n/g, "<br>")}</div>`,
  };
};

const render = (message) => (templates.get(message.templateKey) || defaultTemplate)(message);

/** Email through Services/EmailService.sendEmail (which returns false instead of throwing). */
const createEmailAdapter = ({
  // eslint-disable-next-line global-require
  sendEmail = (mail) => require("../../Services/EmailService").sendEmail(mail),
  renderMessage = render,
} = {}) => ({
  async send({ delivery, message }) {
    const content = renderMessage(message);
    const ok = await sendEmail({ to: delivery.address, subject: content.subject, text: content.text, html: content.html });
    if (!ok) throw new Error("The email was not sent (email service not configured or the server refused it).");
    return { status: "sent", provider: "smtp", providerMessageId: null };
  },
});

/** In-app: the delivery row itself is the notification, so it is delivered when processed. */
const createInAppAdapter = () => ({
  async send() {
    return { status: "delivered", provider: "in_app", providerMessageId: null };
  },
});

const createChannelRegistry = (adapters = {}) => {
  const map = new Map(Object.entries(adapters));
  return {
    get: (channel) => map.get(channel) || null,
    register: (channel, adapter) => {
      map.set(channel, adapter);
    },
    unregister: (channel) => {
      map.delete(channel);
    },
    configured: () => [...map.keys()],
  };
};

/** Email and in-app. WhatsApp and SMS have no provider yet. */
const createDefaultRegistry = () => createChannelRegistry({ email: createEmailAdapter(), in_app: createInAppAdapter() });

module.exports = { createChannelRegistry, createDefaultRegistry, createEmailAdapter, createInAppAdapter, templates, render };

import "dotenv/config";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import cors from "cors";
import express from "express";
import nodemailer from "nodemailer";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 5000;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const RATE_LIMIT_MAX_REQUESTS = 10;
const OUTBOUND_TIMEOUT_MS = 15000;
const SUBMISSIONS_FILE = path.join(__dirname, "contact-submissions.json");
const DIST_DIR = path.join(__dirname, "dist");
const DIST_INDEX = path.join(DIST_DIR, "index.html");

const rateLimitStore = new Map();

function sanitizeHeaderValue(value) {
  return String(value).replace(/[\r\n]+/g, " ").trim();
}

function sanitizeTemplateParam(value) {
  return String(value)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/ {4,}/g, "   ")
    .trim()
    .slice(0, 1024);
}

function normalizePhoneNumber(value = "") {
  return String(value).replace(/[^\d]/g, "");
}

function formatTwilioWhatsAppAddress(value = "") {
  const trimmed = String(value).trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("whatsapp:")) return trimmed;
  const digits = normalizePhoneNumber(trimmed);
  return digits ? `whatsapp:+${digits}` : "";
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatWhatsAppMessage({ name, email, subject, message }) {
  return [
    "*New Portfolio Contact Message*",
    "",
    `*Name:* ${name}`,
    `*Email:* ${email}`,
    `*Subject:* ${subject}`,
    "",
    "*Message:*",
    message,
  ].join("\n");
}

function validateContactPayload(body = {}) {
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const email = typeof body.email === "string" ? body.email.trim() : "";
  const subject = typeof body.subject === "string" ? body.subject.trim() : "";
  const message = typeof body.message === "string" ? body.message.trim() : "";

  const errors = {};

  if (!name) {
    errors.name = "Please enter your name.";
  } else if (name.length > 100) {
    errors.name = "Name must be 100 characters or fewer.";
  }

  if (!EMAIL_REGEX.test(email)) {
    errors.email = "Please enter a valid email address.";
  } else if (email.length > 254) {
    errors.email = "Email address is too long.";
  }

  if (!subject) {
    errors.subject = "Please enter a subject.";
  } else if (subject.length > 150) {
    errors.subject = "Subject must be 150 characters or fewer.";
  }

  if (!message) {
    errors.message = "Please describe your project.";
  } else if (message.length > 5000) {
    errors.message = "Message must be 5000 characters or fewer.";
  }

  return {
    isValid: Object.keys(errors).length === 0,
    errors,
    data: { name, email, subject, message },
  };
}

function getWhatsAppConfig() {
  if (process.env.WHATSAPP_ENABLED === "false") {
    return { configured: false, provider: null };
  }

  const requestedProvider = (process.env.WHATSAPP_PROVIDER || "auto")
    .trim()
    .toLowerCase();

  const metaConfig = {
    provider: "meta",
    accessToken: (process.env.WHATSAPP_ACCESS_TOKEN || "").trim(),
    phoneNumberId: (process.env.WHATSAPP_PHONE_NUMBER_ID || "").trim(),
    to: normalizePhoneNumber(process.env.WHATSAPP_TO_NUMBER || ""),
    apiVersion: (process.env.WHATSAPP_API_VERSION || "v21.0").trim(),
    templateName: (process.env.WHATSAPP_TEMPLATE_NAME || "").trim(),
    templateLang: (process.env.WHATSAPP_TEMPLATE_LANG || "en_US").trim(),
    templateWithParams: process.env.WHATSAPP_TEMPLATE_WITH_PARAMS !== "false",
  };
  const metaReady = Boolean(
    metaConfig.accessToken && metaConfig.phoneNumberId && metaConfig.to,
  );

  const twilioConfig = {
    provider: "twilio",
    accountSid: (process.env.TWILIO_ACCOUNT_SID || "").trim(),
    authToken: (process.env.TWILIO_AUTH_TOKEN || "").trim(),
    from: formatTwilioWhatsAppAddress(process.env.TWILIO_WHATSAPP_FROM || ""),
    to: formatTwilioWhatsAppAddress(
      process.env.TWILIO_WHATSAPP_TO || process.env.WHATSAPP_TO_NUMBER || "",
    ),
  };
  const twilioReady = Boolean(
    twilioConfig.accountSid &&
      twilioConfig.authToken &&
      twilioConfig.from &&
      twilioConfig.to,
  );

  const callMeBotConfig = {
    provider: "callmebot",
    phone: normalizePhoneNumber(
      process.env.CALLMEBOT_PHONE || process.env.WHATSAPP_TO_NUMBER || "",
    ),
    apikey: (process.env.CALLMEBOT_APIKEY || "").trim(),
  };
  const callMeBotReady = Boolean(callMeBotConfig.phone && callMeBotConfig.apikey);

  if (requestedProvider === "meta") {
    return { configured: metaReady, ...metaConfig };
  }
  if (requestedProvider === "twilio") {
    return { configured: twilioReady, ...twilioConfig };
  }
  if (requestedProvider === "callmebot") {
    return { configured: callMeBotReady, ...callMeBotConfig };
  }

  if (metaReady) {
    return { configured: true, ...metaConfig };
  }
  if (twilioReady) {
    return { configured: true, ...twilioConfig };
  }
  if (callMeBotReady) {
    return { configured: true, ...callMeBotConfig };
  }

  return { configured: false, provider: null };
}

async function sendViaMetaCloudApi(data, config) {
  const endpoint = `https://graph.facebook.com/${config.apiVersion}/${config.phoneNumberId}/messages`;

  const payload = config.templateName
    ? {
        messaging_product: "whatsapp",
        to: config.to,
        type: "template",
        template: {
          name: config.templateName,
          language: { code: config.templateLang },
          ...(config.templateWithParams && config.templateName !== "hello_world"
            ? {
                components: [
                  {
                    type: "body",
                    parameters: [
                      { type: "text", text: sanitizeTemplateParam(data.name) },
                      { type: "text", text: sanitizeTemplateParam(data.email) },
                      {
                        type: "text",
                        text: sanitizeTemplateParam(data.subject),
                      },
                      {
                        type: "text",
                        text: sanitizeTemplateParam(data.message),
                      },
                    ],
                  },
                ],
              }
            : {}),
        },
      }
    : {
        messaging_product: "whatsapp",
        to: config.to,
        type: "text",
        text: {
          preview_url: false,
          body: formatWhatsAppMessage(data),
        },
      };

  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(OUTBOUND_TIMEOUT_MS),
  });

  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      result?.error?.message ||
        `Meta WhatsApp Cloud API returned status ${response.status}`,
    );
  }
}

async function sendViaTwilio(data, config) {
  const endpoint = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(config.accountSid)}/Messages.json`;
  const credentials = Buffer.from(
    `${config.accountSid}:${config.authToken}`,
  ).toString("base64");

  const body = new URLSearchParams({
    From: config.from,
    To: config.to,
    Body: formatWhatsAppMessage(data),
  });

  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Basic ${credentials}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: body.toString(),
    signal: AbortSignal.timeout(OUTBOUND_TIMEOUT_MS),
  });

  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      result?.message || `Twilio WhatsApp API returned status ${response.status}`,
    );
  }
}

async function sendViaCallMeBot(data, config) {
  const text = formatWhatsAppMessage(data);
  const url = new URL("https://api.callmebot.com/whatsapp.php");
  url.searchParams.set("phone", config.phone);
  url.searchParams.set("text", text);
  url.searchParams.set("apikey", config.apikey);

  const response = await fetch(url, {
    method: "GET",
    signal: AbortSignal.timeout(OUTBOUND_TIMEOUT_MS),
  });

  const responseText = await response.text().catch(() => "");
  if (
    !response.ok ||
    /^\s*error\b|\berror:|invalid api\s?key|not registered/i.test(responseText)
  ) {
    throw new Error(
      responseText.trim() ||
        `CallMeBot WhatsApp API returned status ${response.status}`,
    );
  }
}

async function sendWhatsAppMessage(data, config) {
  if (config.provider === "meta") {
    return sendViaMetaCloudApi(data, config);
  }
  if (config.provider === "twilio") {
    return sendViaTwilio(data, config);
  }
  if (config.provider === "callmebot") {
    return sendViaCallMeBot(data, config);
  }
  throw new Error(`Unsupported WhatsApp provider: ${config.provider}`);
}

function getMailConfig() {
  if (process.env.EMAIL_ENABLED === "false") {
    return { configured: false };
  }

  const user = (process.env.SMTP_USER || process.env.EMAIL_USER || "").trim();
  const pass = (process.env.SMTP_PASS || process.env.EMAIL_PASS || "").trim();
  const host = (process.env.SMTP_HOST || "smtp.gmail.com").trim();
  const port = Number(process.env.SMTP_PORT) || 587;
  const secure =
    process.env.SMTP_SECURE !== undefined
      ? process.env.SMTP_SECURE === "true"
      : port === 465;
  const to = (
    process.env.CONTACT_RECEIVER_EMAIL ||
    process.env.EMAIL_TO ||
    user
  ).trim();
  const fromName = sanitizeHeaderValue(
    process.env.CONTACT_FROM_NAME || "Portfolio Contact Form",
  );

  return {
    configured: Boolean(user && pass && to),
    host,
    port,
    secure,
    user,
    pass,
    to,
    fromName,
  };
}

let cachedTransporter = null;
let cachedTransportKey = "";

function getTransporter(mailConfig) {
  const key = `${mailConfig.host}:${mailConfig.port}:${mailConfig.secure}:${mailConfig.user}`;
  if (!cachedTransporter || cachedTransportKey !== key) {
    cachedTransporter = nodemailer.createTransport({
      host: mailConfig.host,
      port: mailConfig.port,
      secure: mailConfig.secure,
      auth: {
        user: mailConfig.user,
        pass: mailConfig.pass,
      },
    });
    cachedTransportKey = key;
  }
  return cachedTransporter;
}

async function sendEmailNotification(data, mailConfig) {
  const transporter = getTransporter(mailConfig);
  const safeName = sanitizeHeaderValue(data.name);
  const safeSubject = sanitizeHeaderValue(data.subject);

  await transporter.sendMail({
    from: `"${mailConfig.fromName}" <${mailConfig.user}>`,
    to: mailConfig.to,
    replyTo: { name: safeName, address: data.email },
    subject: `[Portfolio Contact] ${safeSubject}`,
    text: [
      "New contact form submission",
      "",
      `Name: ${data.name}`,
      `Email: ${data.email}`,
      `Subject: ${data.subject}`,
      "",
      "Message:",
      data.message,
    ].join("\n"),
    html: `
      <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #1e293b;">
        <h2 style="margin-bottom: 16px;">New Portfolio Contact Message</h2>
        <p><strong>Name:</strong> ${escapeHtml(data.name)}</p>
        <p><strong>Email:</strong> ${escapeHtml(data.email)}</p>
        <p><strong>Subject:</strong> ${escapeHtml(data.subject)}</p>
        <hr style="margin: 16px 0; border: 0; border-top: 1px solid #cbd5e1;" />
        <p><strong>Message:</strong></p>
        <p style="white-space: pre-wrap;">${escapeHtml(data.message)}</p>
      </div>
    `,
  });
}

async function saveSubmissionLocally(entry) {
  let existing = [];

  try {
    const raw = await fs.readFile(SUBMISSIONS_FILE, "utf8");
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      existing = parsed;
    }
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
  }

  existing.push(entry);
  await fs.writeFile(
    SUBMISSIONS_FILE,
    `${JSON.stringify(existing, null, 2)}\n`,
    "utf8",
  );
}

function checkRateLimit(req, res, next) {
  const now = Date.now();
  const key = req.ip || "unknown";

  if (rateLimitStore.size > 1000) {
    for (const [entryKey, record] of rateLimitStore.entries()) {
      if (record.resetAt <= now) {
        rateLimitStore.delete(entryKey);
      }
    }
  }

  const record = rateLimitStore.get(key);
  if (!record || record.resetAt <= now) {
    rateLimitStore.set(key, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return next();
  }

  if (record.count >= RATE_LIMIT_MAX_REQUESTS) {
    return res.status(429).json({
      success: false,
      message: "Too many messages sent. Please wait a few minutes and try again.",
    });
  }

  record.count += 1;
  return next();
}

function buildAllowedOrigins() {
  const configuredOrigins = (process.env.CORS_ORIGIN || "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

  if (configuredOrigins.includes("*")) {
    return "*";
  }

  return new Set([
    ...configuredOrigins,
    `http://localhost:${PORT}`,
    `http://127.0.0.1:${PORT}`,
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "http://localhost:4173",
    "http://127.0.0.1:4173",
  ]);
}

const app = express();

if (process.env.TRUST_PROXY === "true") {
  app.set("trust proxy", 1);
}

const allowedOrigins = buildAllowedOrigins();

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins === "*" || allowedOrigins.has(origin)) {
        return callback(null, true);
      }
      const corsError = new Error("Not allowed by CORS");
      corsError.status = 403;
      return callback(corsError);
    },
    methods: ["GET", "POST", "OPTIONS"],
  }),
);

app.use(express.json({ limit: "16kb" }));

app.get("/api/health", (_req, res) => {
  const whatsappConfig = getWhatsAppConfig();
  const mailConfig = getMailConfig();
  res.json({
    success: true,
    status: "ok",
    whatsappConfigured: whatsappConfig.configured,
    whatsappProvider: whatsappConfig.provider,
    emailConfigured: mailConfig.configured,
    mailConfigured: mailConfig.configured,
  });
});

app.post("/api/contact", checkRateLimit, async (req, res) => {
  const { isValid, errors, data } = validateContactPayload(req.body);

  if (!isValid) {
    return res.status(400).json({
      success: false,
      message: "Please correct the highlighted fields.",
      errors,
    });
  }

  const whatsappConfig = getWhatsAppConfig();
  const mailConfig = getMailConfig();

  if (!whatsappConfig.configured && !mailConfig.configured) {
    if (process.env.NODE_ENV === "production") {
      return res.status(503).json({
        success: false,
        message:
          "Contact notification service (WhatsApp or Email) is not configured on the server.",
      });
    }

    try {
      await saveSubmissionLocally({
        ...data,
        receivedAt: new Date().toISOString(),
      });
      console.warn(
        `[contact-api] WhatsApp/Email credentials not configured in .env; saved message from ${data.email} to contact-submissions.json.`,
      );

      return res.status(201).json({
        success: true,
        mode: "local",
        channels: ["local"],
        message:
          "Thank you! Your message has been received and saved locally (configure WhatsApp in .env for real WhatsApp delivery).",
      });
    } catch (error) {
      console.error("[contact-api] Failed to save submission locally:", error);
      return res.status(500).json({
        success: false,
        message: "Unable to process your message right now. Please try again later.",
      });
    }
  }

  const deliveredChannels = [];

  if (whatsappConfig.configured) {
    try {
      await sendWhatsAppMessage(data, whatsappConfig);
      deliveredChannels.push("whatsapp");
    } catch (error) {
      console.error(
        `[contact-api] WhatsApp delivery failed (${whatsappConfig.provider}):`,
        error,
      );
    }
  }

  if (mailConfig.configured) {
    try {
      await sendEmailNotification(data, mailConfig);
      deliveredChannels.push("email");
    } catch (error) {
      console.error("[contact-api] Optional email delivery failed:", error);
    }
  }

  if (deliveredChannels.includes("whatsapp")) {
    return res.status(201).json({
      success: true,
      channels: deliveredChannels,
      message: "Thank you! Your message has been sent to WhatsApp successfully.",
    });
  }

  if (deliveredChannels.includes("email")) {
    return res.status(201).json({
      success: true,
      channels: deliveredChannels,
      message: "Thank you! Your message has been sent successfully.",
    });
  }

  return res.status(502).json({
    success: false,
    message: "Unable to deliver your message right now. Please try again later.",
  });
});

app.use("/api", (_req, res) => {
  res.status(404).json({
    success: false,
    message: "API endpoint not found.",
  });
});

if (existsSync(DIST_DIR) && existsSync(DIST_INDEX)) {
  app.use(express.static(DIST_DIR));
  app.use((req, res, next) => {
    if (req.method !== "GET" || req.path.startsWith("/api")) {
      return next();
    }
    return res.sendFile(DIST_INDEX);
  });
}

app.use((err, _req, res, next) => {
  if (!err) return next();

  if (err.type === "entity.parse.failed") {
    return res.status(400).json({
      success: false,
      message: "Invalid JSON request body.",
    });
  }

  if (err.type === "entity.too.large") {
    return res.status(413).json({
      success: false,
      message: "Request payload is too large.",
    });
  }

  if (err.status === 403) {
    return res.status(403).json({
      success: false,
      message: "Origin is not allowed by CORS.",
    });
  }

  console.error("[contact-api] Unhandled server error:", err);
  return res.status(500).json({
    success: false,
    message: "Internal server error.",
  });
});

const isMainModule =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === __filename.toLowerCase();

if (isMainModule) {
  app.listen(PORT, () => {
    console.log(`[contact-api] Server listening on http://localhost:${PORT}`);
  });
}

export default app;

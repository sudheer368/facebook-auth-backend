const express = require("express");
const bodyParser = require("body-parser");
const fs = require("fs");
const axios = require("axios");

// ---------------- EXPRESS SETUP ----------------
const app = express();
app.use(bodyParser.json());

console.log("🚀 Starting Facebook Webhook Server...");
console.log(`Environment: ${process.env.NODE_ENV || "development"}`);

// ---------------- LOGGING UTILITY ----------------
const LOG_FILE = "webhook_log.txt";
function log(message) {
  const text = `[${new Date().toISOString()}] ${message}`;
  console.log(text);
  try {
    fs.appendFileSync(LOG_FILE, text + "\n", "utf8");
  } catch (err) {
    console.error("Log write error:", err.message);
  }
}

// ---------------- CONFIGS ----------------
const SETTINGS_BASE = "https://settingsapi-5xky4wiyxa-uc.a.run.app/get-settings";

const APPS_LIST_URL =
  "https://us-central1-interior-2f3d9.cloudfunctions.net/facebookappslist/api/facebookapps";

// Dynamically loaded from APPS_LIST_URL.
let facebookApps = [];

// Per-company live status: companyId -> { live, lastCheck, error }
const liveStatus = new Map();

const APP_LIST_REFRESH_MS = 5 * 60 * 1000; // 5 min

// ---------------- ACCESS TOKEN CACHE ----------------
const TOKEN_TTL_MS = 6 * 60 * 60 * 1000;
const REFRESH_INTERVAL_MS = 12 * 60 * 60 * 1000;
const tokenCache = new Map();
const inFlightTokens = new Map();

function extractAccessToken(payload) {
  if (!payload) return null;

  const KEYS = [
    "accessToken", "access_token", "facebookAccessToken", "facebook_access_token",
    "fbAccessToken", "fb_access_token", "userAccessToken", "user_access_token",
  ];

  const candidates = [
    payload, payload.data, payload.settings, payload.app, payload.facebook,
    payload.data?.settings, payload.data?.app, payload.data?.facebook,
    payload.data?.account,
    Array.isArray(payload.data) ? payload.data[0] : null,
  ];

  for (const c of candidates) {
    if (!c || typeof c !== "object") continue;
    for (const k of KEYS) {
      if (typeof c[k] === "string" && c[k].length > 10) return c[k];
    }
  }

  const MAX_DEPTH = 6;
  function walk(node, depth) {
    if (!node || depth > MAX_DEPTH || typeof node !== "object") return null;
    if (Array.isArray(node)) {
      for (const item of node) {
        const r = walk(item, depth + 1);
        if (r) return r;
      }
      return null;
    }
    for (const k of KEYS) {
      if (typeof node[k] === "string" && node[k].length > 10) return node[k];
    }
    for (const k of Object.keys(node)) {
      const v = node[k];
      if (v && typeof v === "object") {
        const r = walk(v, depth + 1);
        if (r) return r;
      }
    }
    return null;
  }
  const byKey = walk(payload, 0);
  if (byKey) return byKey;

  function walkEAA(node, depth) {
    if (!node || depth > MAX_DEPTH) return null;
    if (typeof node === "string") {
      return /^EAA[A-Za-z0-9_-]{20,}$/.test(node) ? node : null;
    }
    if (typeof node === "object") {
      for (const k of Object.keys(node)) {
        const r = walkEAA(node[k], depth + 1);
        if (r) return r;
      }
    }
    return null;
  }
  return walkEAA(payload, 0);
}

function markLive(companyId, live, errorMsg = null) {
  liveStatus.set(companyId, {
    live,
    lastCheck: new Date().toISOString(),
    error: errorMsg,
  });
}

async function fetchAccessTokenFromSettings(companyId) {
  const url = `${SETTINGS_BASE}/${companyId}`;
  console.log(`🔑 Fetching access token from settings API for company ${companyId}`);

  const res = await axios.get(url, {
    timeout: 10000,
    headers: { Accept: "application/json" },
  });

  const body = res.data || {};
  const token = extractAccessToken(body);

  if (!token) {
    const preview = JSON.stringify(body, null, 2);
    throw new Error(
      `No accessToken found in settings response for company ${companyId}. ` +
      `Response preview:\n${preview.length > 2000 ? preview.slice(0, 2000) + "\n...(truncated)" : preview}`
    );
  }

  return token;
}

async function getAccessToken(companyId, { forceRefresh = false } = {}) {
  const cached = tokenCache.get(companyId);
  if (!forceRefresh && cached && Date.now() - cached.fetchedAt < TOKEN_TTL_MS) {
    return cached.token;
  }

  if (!forceRefresh && inFlightTokens.has(companyId)) {
    return inFlightTokens.get(companyId);
  }

  const promise = (async () => {
    const token = await fetchAccessTokenFromSettings(companyId);
    tokenCache.set(companyId, { token, fetchedAt: Date.now() });
    markLive(companyId, true, null);
    log(`🔑 Access token cached for company ${companyId}`);
    return token;
  })();

  inFlightTokens.set(companyId, promise);
  try {
    return await promise;
  } catch (err) {
    // 404 = company has no settings registered — treat as "offline", not fatal
    const notFound = err.response && err.response.status === 404;
    markLive(companyId, false, notFound ? "no settings found (404)" : err.message);
    throw err;
  } finally {
    inFlightTokens.delete(companyId);
  }
}

async function refreshAccessToken(companyId) {
  tokenCache.delete(companyId);
  return getAccessToken(companyId, { forceRefresh: true });
}

// ---------------- FACEBOOK APPS LIST (dynamic) ----------------
function isAppActive(raw) {
  if (!raw) return false;
  if (raw.true === false) return false;
  if (raw.enabled === false) return false;
  if (raw.active === false) return false;
  return true;
}

function normalizeApp(raw) {
  return {
    id: raw.id || raw.appId || raw.name || "",
    appId: String(raw.appId || ""),
    appSecret: raw.appSecret || "",
    verifyToken: String(raw.verifyToken || ""),
    name: String(raw.name || ""),
    numberId: String(raw.numberId ?? "0"),
    companyid: String(raw.companyid || ""),
  };
}

async function fetchFacebookAppsFromApi() {
  const res = await axios.get(APPS_LIST_URL, {
    timeout: 10000,
    headers: { Accept: "application/json" },
  });

  const body = res.data || {};
  const list = Array.isArray(body.apps)
    ? body.apps
    : Array.isArray(body.data)
    ? body.data
    : Array.isArray(body)
    ? body
    : [];

  return list
    .filter(isAppActive)
    .map(normalizeApp)
    .filter((a) => a.name && a.companyid);
}

async function refreshAppList({ announce = true } = {}) {
  try {
    const apps = await fetchFacebookAppsFromApi();
    if (!apps.length) {
      log("⚠️ Apps list API returned 0 usable apps — keeping previous list");
      return facebookApps;
    }

    const before = new Set(facebookApps.map((a) => a.name));
    facebookApps = apps;

    const added = apps.filter((a) => !before.has(a.name)).map((a) => a.name);
    log(
      `📋 Loaded ${facebookApps.length} Facebook app(s) from API` +
        (added.length ? ` (new: ${added.join(", ")})` : "")
    );
    if (announce) printLiveSummary("📊 Apps status");
    return facebookApps;
  } catch (err) {
    log(`❌ Failed to fetch apps list: ${err.message}`);
    if (err.response) log(`   status: ${err.response.status}`);
    return facebookApps;
  }
}

// Try to pre-warm token for every app — also determines live/offline.
async function prewarmTokens() {
  for (const app of facebookApps) {
    try {
      await getAccessToken(app.companyid);
      log(`✅ ${app.name} is live (company ${app.companyid})`);
    } catch (err) {
      const notFound = err.response && err.response.status === 404;
      if (notFound) {
        log(`⚠️ ${app.name} is OFFLINE — no settings found for company ${app.companyid}`);
      } else {
        log(`⚠️ ${app.name} is OFFLINE — token fetch failed: ${err.message}`);
      }
    }
  }
  printLiveSummary("📊 Apps status");
}

// Human-readable live/offline summary printed to console.
function printLiveSummary(title) {
  const total = facebookApps.length;
  let live = 0;
  for (const a of facebookApps) {
    const s = liveStatus.get(a.companyid);
    if (s && s.live) live++;
  }
  const offline = total - live;

  console.log(`\n${title}: ${total} total — ${live} live ✅, ${offline} offline ⚠️`);
  for (const a of facebookApps) {
    const s = liveStatus.get(a.companyid);
    if (s && s.live) {
      console.log(`   ✅ ${a.name.padEnd(16)} (company ${a.companyid})`);
    } else {
      const reason = (s && s.error) || "not checked yet";
      console.log(`   ⚠️  ${a.name.padEnd(16)} (company ${a.companyid}) — ${reason}`);
    }
  }
  console.log("");
}

async function refreshAllTokens() {
  for (const app of facebookApps) {
    try {
      await refreshAccessToken(app.companyid);
      log(`🔑 Proactive token refresh OK for ${app.name}`);
    } catch (err) {
      log(`⚠️ Background token refresh failed for ${app.name}: ${err.message}`);
    }
  }
  printLiveSummary("📊 Apps status");
}

// ---------------- HELPER: Get field with or without trailing ? ----------------
function getField(fields, ...possibleNames) {
  for (const name of possibleNames) {
    if (fields[name] !== undefined && fields[name] !== "") return fields[name];
    if (fields[name + "?"] !== undefined && fields[name + "?"] !== "") return fields[name + "?"];
    const withoutQ = name.replace(/\?$/, "");
    if (fields[withoutQ] !== undefined && fields[withoutQ] !== "") return fields[withoutQ];
  }
  return "";
}

// ---------------- HELPER FUNCTIONS ----------------
async function fetchWithRetry(url, retries = 2) {
  for (let i = 0; i <= retries; i++) {
    try {
      const res = await axios.get(url, {
        timeout: 10000,
        headers: { Accept: "application/json" },
      });
      return res.data;
    } catch (e) {
      if (e.response && e.response.status === 401) throw e;
      if (i === retries) {
        console.error(`❌ Fetch failed after ${retries + 1} attempts:`, e.message);
        if (e.response) {
          console.error(`Status: ${e.response.status}`);
          console.error(`Data:`, JSON.stringify(e.response.data, null, 2));
        }
        throw e;
      }
      console.log(`🔄 Retry ${i + 1}/${retries} for URL: ${url.substring(0, 100)}...`);
      await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
    }
  }
}

// POST with retry (handles transient ETIMEDOUT / ENETUNREACH on Render)
async function postWithRetry(url, body, options = {}, retries = 3) {
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      return await axios.post(url, body, { ...options, timeout: options.timeout || 15000 });
    } catch (e) {
      lastErr = e;
      // Don't retry on 4xx — only on network errors or 5xx
      const status = e.response && e.response.status;
      if (status && status >= 400 && status < 500) throw e;
      if (i < retries) {
        console.log(`🔄 Retry ${i + 1}/${retries} for POST ${url.substring(0, 100)}... (${e.message})`);
        await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
      }
    }
  }
  throw lastErr;
}

async function enrichLeadData(leadId, token) {
  try {
    console.log(`[enrichLeadData] Fetching lead: ${leadId}`);

    const leadUrl = `https://graph.facebook.com/v18.0/${leadId}?fields=id,created_time,field_data,form_id,ad_id,adset_id,campaign_id,is_organic&access_token=${token}`;
    const lead = await fetchWithRetry(leadUrl);

    if (!lead || !lead.id) {
      console.error(`[enrichLeadData] Invalid lead data for ${leadId}`);
      return {};
    }

    console.log(`[enrichLeadData] Successfully fetched lead: ${lead.id}`);

    let adName = null, adsetName = null, campaignName = null, formName = null;

    if (lead.form_id) {
      try {
        const form = await fetchWithRetry(
          `https://graph.facebook.com/v18.0/${lead.form_id}?fields=name&access_token=${token}`
        );
        formName = form?.name || null;
      } catch (err) {
        if (err.response && err.response.status === 401) throw err;
        console.error(`[enrichLeadData] Error fetching form: ${err.message}`);
      }
    }
    if (lead.ad_id) {
      try {
        const ad = await fetchWithRetry(
          `https://graph.facebook.com/v18.0/${lead.ad_id}?fields=name&access_token=${token}`
        );
        adName = ad?.name || null;
      } catch (err) {
        if (err.response && err.response.status === 401) throw err;
        console.error(`[enrichLeadData] Error fetching ad: ${err.message}`);
      }
    }
    if (lead.adset_id) {
      try {
        const adset = await fetchWithRetry(
          `https://graph.facebook.com/v18.0/${lead.adset_id}?fields=name&access_token=${token}`
        );
        adsetName = adset?.name || null;
      } catch (err) {
        if (err.response && err.response.status === 401) throw err;
        console.error(`[enrichLeadData] Error fetching adset: ${err.message}`);
      }
    }
    if (lead.campaign_id) {
      try {
        const campaign = await fetchWithRetry(
          `https://graph.facebook.com/v18.0/${lead.campaign_id}?fields=name&access_token=${token}`
        );
        campaignName = campaign?.name || null;
      } catch (err) {
        if (err.response && err.response.status === 401) throw err;
        console.error(`[enrichLeadData] Error fetching campaign: ${err.message}`);
      }
    }

    return { ...lead, adName, adsetName, campaignName, formName };
  } catch (error) {
    if (error.response && error.response.status === 401) throw error;
    console.error(`[enrichLeadData] Critical error for lead ${leadId}:`, error.message);
    if (error.response) {
      console.error(`Facebook API Status: ${error.response.status}`);
      console.error(`Facebook API Data:`, JSON.stringify(error.response.data, null, 2));
    }
    return {};
  }
}

async function enrichLeadWithTokenRefresh(leadId, appConfig) {
  let token = await getAccessToken(appConfig.companyid);
  try {
    return await enrichLeadData(leadId, token);
  } catch (err) {
    if (err.response && err.response.status === 401) {
      log(`[${appConfig.name}] 🔄 Token rejected (401) — forcing refresh`);
      token = await refreshAccessToken(appConfig.companyid);
      return await enrichLeadData(leadId, token);
    }
    throw err;
  }
}

// ---------------- NOTIFICATION FUNCTION ----------------
async function sendNotification(appName, leadDetails = null, companyId) {
  const notificationUrl =
    "https://us-central1-kiran-interior-b7e9c.cloudfunctions.net/Interiorleadsnotification/send-notification";

  const finalCompanyId = companyId || process.env.COMPANY_ID || "XxzeBoDcqsaB0gApMfySELG6c5a2";
  const leadName = leadDetails?.name || leadDetails?.fullName || "";

  const payload = {
    companyId: finalCompanyId,
    title: `📢 📢 New Lead from ${appName} ${leadName}`.trim(),
    message: leadDetails
      ? `pincode: ${leadDetails.postCode || "N/A"}, status: ${leadDetails.timeline || "N/A"}, price: ${leadDetails.budget || "N/A"}`
      : `New Facebook lead from ${appName}`,
  };

  console.log(`[${appName}] 📤 Sending notification payload:`, JSON.stringify(payload, null, 2));

  try {
    const response = await postWithRetry(
      notificationUrl,
      payload,
      { headers: { "Content-Type": "application/json" }, timeout: 10000 },
      2
    );
    console.log(`[${appName}] ✅ Notification sent successfully`);
    console.log(`[${appName}] Notification response:`, JSON.stringify(response.data, null, 2));
    log(`[${appName}] ✅ Notification sent`);
    return true;
  } catch (err) {
    console.error(`[${appName}] ❌ Notification failed: ${err.message}`);
    if (err.response) {
      console.error(`[${appName}] Status: ${err.response.status}`);
      console.error(`[${appName}] Response data:`, JSON.stringify(err.response.data, null, 2));
    }
    log(`[${appName}] ❌ Notification failed: ${err.message}`);
    return false;
  }
}

// ---------------- CALL NOW FUNCTION ----------------
async function callNow(numberId, appName, companyId) {
  if (!numberId || numberId === "0" || numberId === "8") {
    log(`[${appName}] ⚠️ No valid numberId provided, skipping call`);
    return;
  }
  try {
    const callUrl = `${SETTINGS_BASE}/${companyId}/${numberId}`;
    const response = await axios.get(callUrl, { timeout: 10000 });
    log(`[${appName}] 📞 CallNow triggered successfully for ${numberId}`);
    return response.data;
  } catch (err) {
    log(`[${appName}] ❌ CallNow failed for ${numberId}: ${err.message}`);
    return null;
  }
}

// ---------------- VOICE AGENT CALL FUNCTION ----------------
async function triggerVoiceCall(phoneNumber, leadData, companyId, leadId) {
  if (!phoneNumber) {
    console.log(`[Voice] ⚠️ No phone number provided, skipping voice call`);
    return;
  }
  try {
    console.log(`[Voice] 📞 Initiating voice call to ${phoneNumber}`);
    const voicePayload = {
      phoneNumber,
      agentId: 17561,
      provider: "edesy-ivr",
      variables: {
        customer_name: leadData.name || "Customer",
        lead_id: leadId || "",
        company_id: companyId,
        phone: phoneNumber,
        email: leadData.email || "",
        city: leadData.city || "",
        space_type: leadData.spaceType || "",
        timeline: leadData.timeline || "",
        budget: leadData.budget || "",
        campaign: leadData.campaign || "",
        ad_name: leadData.ad || "",
        form_name: leadData.formName || "",
      },
    };
    const voiceResponse = await postWithRetry(
      "https://voice-agent.edesy.in/api/v1/calls/",
      voicePayload,
      {
        headers: {
          "Content-Type": "application/json",
          Authorization:
            "Bearer vp_live_c80f78081f8cc718882a0626e04fc81e503798e8a150dc5d4979b6dfcc054f65",
        },
        timeout: 15000,
      },
      2
    );
    console.log(`[Voice] ✅ Voice call created successfully for ${phoneNumber}`);
    console.log(`[Voice] Response:`, JSON.stringify(voiceResponse.data, null, 2));
    return voiceResponse.data;
  } catch (err) {
    console.error(`[Voice] ❌ Voice API Error:`, err.message);
    if (err.response) {
      console.error(`[Voice] Status: ${err.response.status}`);
      console.error(`[Voice] Data:`, JSON.stringify(err.response.data, null, 2));
    }
    return null;
  }
}

// ---------------- WEBHOOK HANDLERS ----------------
function findAppByName(name) {
  return facebookApps.find((a) => a.name === name);
}

// VERIFY ENDPOINT (dynamic — /webhook/:appName)
app.get("/webhook/:appName", (req, res) => {
  const appConfig = findAppByName(req.params.appName);
  if (!appConfig) {
    log(`[${req.params.appName}] ❌ Webhook verification for unknown app`);
    return res.sendStatus(404);
  }

  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  console.log(`[${appConfig.name}] Webhook verification request received`);
  console.log(`  mode: ${mode}, token: ${token}, challenge: ${challenge}`);

  if (mode === "subscribe" && token === appConfig.verifyToken) {
    log(`[${appConfig.name}] ✅ Webhook verified`);
    res.status(200).send(challenge);
  } else {
    console.log(`[${appConfig.name}] ❌ Verification failed`);
    res.sendStatus(403);
  }
});

// RECEIVE ENDPOINT (dynamic — /webhook/:appName)
app.post("/webhook/:appName", async (req, res) => {
  const appConfig = findAppByName(req.params.appName);
  if (!appConfig) {
    log(`[${req.params.appName}] ❌ Webhook POST for unknown app`);
    return res.sendStatus(404);
  }

  console.log(`[${appConfig.name}] 📩 Webhook POST received`);
  console.log(`[${appConfig.name}] Request body preview:`, JSON.stringify(req.body, null, 2));

  res.sendStatus(200);

  let mappedFields = null;

  try {
    const entry = req.body?.entry?.[0];
    const change = entry?.changes?.[0];
    const value = change?.value;
    const leadId = value?.leadgen_id || value?.lead_id || entry?.id;

    if (!leadId || String(leadId).length < 5) {
      log(`[${appConfig.name}] No valid lead ID found`);
      return;
    }

    log(`[${appConfig.name}] Processing lead: ${leadId}`);

    const data = await enrichLeadWithTokenRefresh(leadId, appConfig);

    if (!data || !data.id) {
      log(`[${appConfig.name}] ❌ Failed to fetch lead data for ID: ${leadId}`);
      return;
    }

    log(`[${appConfig.name}] ✅ Successfully fetched lead data for: ${data.id}`);

    const fields = {};
    if (Array.isArray(data.field_data)) {
      data.field_data.forEach((f) => {
        if (f.name) fields[f.name] = f.values?.[0] || "";
      });
    }
    console.log(`[${appConfig.name}] Raw Facebook fields:`, JSON.stringify(fields, null, 2));

    const spaceType = getField(
      fields,
      "what_type_of_space_do_you_need_interior_for_",
      "what_type_of_space_do_you_need_interiors_for_",
      "space_type",
      "spaceType"
    );
    const timeline = getField(
      fields,
      "when_are_you_planning_to_start_the_work_",
      "how_soon_are_you_planning_your_home_interiors_",
      "timeline",
      "start_time"
    );
    const budget = getField(
      fields,
      "what_is_your_estimated_budget_for_interiors_",
      "what_is_your_approximate_budget_",
      "budget",
      "estimated_budget"
    );
    const fullName = getField(fields, "full_name", "name", "customer_name");
    const phone = getField(fields, "phone_number", "phone", "mobile_number");
    const email = getField(fields, "email", "email_address");
    const city = getField(fields, "city", "city_name");
    const postCode = getField(fields, "post_code", "zip_code", "postal_code");
    const message = getField(fields, "message", "comments", "additional_info");
    const createdTime = data.created_time || new Date().toISOString();

    mappedFields = {
      id: data.id,
      created_time: createdTime,
      ad_id: data.ad_id || null,
      ad_name: data.adName || null,
      adset_id: data.adset_id || null,
      adset_name: data.adsetName || null,
      campaign_id: data.campaign_id || null,
      campaign_name: data.campaignName || null,
      form_id: data.form_id || null,
      form_name: data.formName || null,
      is_organic: data.is_organic || null,
      platform: "Facebook",
      email, full_name: fullName, phone_number: phone, city,
      post_code: postCode, spaceType, timeline, budget, message,
      source: "Facebook", status: "new",
    };

    console.log(
      `[${appConfig.name}] Mapped → spaceType: "${spaceType}", timeline: "${timeline}", budget: "${budget}", createdTime: "${createdTime}"`
    );

    const payload = {
      companyId: appConfig.companyid,
      name: fullName, phone, email, city, postCode,
      spaceType, timeline, budget,
      source: "Facebook",
      campaign: mappedFields.campaign_name,
      campaignId: mappedFields.campaign_id,
      adSet: mappedFields.adset_name,
      adSetId: mappedFields.adset_id,
      ad: mappedFields.ad_name,
      adId: mappedFields.ad_id,
      formName: mappedFields.form_name,
      formId: mappedFields.form_id,
      leadId: mappedFields.id,
      createdTime,
      isOrganic: mappedFields.is_organic,
      platform: "Facebook",
      phoneVerified: "false",
      status: "new",
      message,
    };

    console.log(`[${appConfig.name}] 📤 Final payload:`, JSON.stringify(payload, null, 2));

    const apiUrl =
      "https://us-central1-kiran-interior-b7e9c.cloudfunctions.net/interiorhubleads/leads";

    try {
      const response = await postWithRetry(
        apiUrl,
        payload,
        { headers: { "Content-Type": "application/json" }, timeout: 15000 },
        3
      );
      const responseData = response.data;
      log(`[${appConfig.name}] ✅ Lead saved: ${responseData?.id || "success"}`);
      console.log(`[${appConfig.name}] API Response:`, JSON.stringify(responseData, null, 2));

      if (phone && phone.length > 5) {
        console.log(`[${appConfig.name}] 📞 Triggering voice call for ${phone}`);
        await triggerVoiceCall(
          phone,
          {
            name: fullName, email, city, spaceType, timeline, budget,
            campaign: mappedFields.campaign_name,
            ad: mappedFields.ad_name,
            formName: mappedFields.form_name,
          },
          appConfig.companyid,
          responseData?.id || ""
        );
      }
    } catch (err) {
      log(`[${appConfig.name}] ❌ API save failed: ${err.message}`);
      if (err.response) {
        console.error(`[${appConfig.name}] API Status: ${err.response.status}`);
        console.error(`[${appConfig.name}] API Data:`, JSON.stringify(err.response.data, null, 2));
      }
    }

    await sendNotification(
      appConfig.name,
      { name: fullName, phone, postCode, timeline, budget, spaceType },
      appConfig.companyid
    );

    callNow(appConfig.numberId, appConfig.name, appConfig.companyid).catch((err) => {
      log(`[${appConfig.name}] Background call failed: ${err.message}`);
    });
  } catch (e) {
    log(`[${appConfig.name}] ❌ Error processing webhook: ${e.message}`);
    console.error(`[${appConfig.name}] Error stack:`, e.stack);

    if (mappedFields) {
      await sendNotification(
        appConfig.name,
        {
          name: mappedFields.full_name,
          phone: mappedFields.phone_number,
          postCode: mappedFields.post_code,
          timeline: mappedFields.timeline,
          budget: mappedFields.budget,
          spaceType: mappedFields.spaceType,
        },
        appConfig.companyid
      );
    }
  }
});

// ---------------- HEALTH CHECK ----------------
app.get("/health", (req, res) => {
  let live = 0, offline = 0;
  const apps = facebookApps.map((a) => {
    const s = liveStatus.get(a.companyid) || {};
    if (s.live) live++; else offline++;
    const c = tokenCache.get(a.companyid);
    return {
      name: a.name,
      companyid: a.companyid,
      live: !!s.live,
      lastCheck: s.lastCheck || null,
      error: s.error || null,
      hasToken: !!c,
      tokenAgeMs: c ? Date.now() - c.fetchedAt : null,
    };
  });

  res.status(200).json({
    status: live > 0 ? "healthy" : "degraded",
    total: facebookApps.length,
    live,
    offline,
    apps,
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
  });
});

// Compact human-readable status
app.get("/status", (req, res) => {
  const lines = [];
  let live = 0, offline = 0;
  for (const a of facebookApps) {
    const s = liveStatus.get(a.companyid) || {};
    if (s.live) {
      live++;
      lines.push(`✅ ${a.name} (company ${a.companyid})`);
    } else {
      offline++;
      lines.push(`⚠️  ${a.name} (company ${a.companyid}) — ${s.error || "not checked yet"}`);
    }
  }
  res
    .status(200)
    .type("text/plain")
    .send(
      `Facebook Webhook — ${facebookApps.length} app(s): ${live} live, ${offline} offline\n\n` +
        lines.join("\n") +
        `\n\nChecked at: ${new Date().toISOString()}\n`
    );
});

// Detailed per-app JSON
app.get("/apps", (req, res) => {
  res.status(200).json({
    count: facebookApps.length,
    apps: facebookApps.map((a) => {
      const s = liveStatus.get(a.companyid) || {};
      return {
        name: a.name,
        appId: a.appId,
        companyid: a.companyid,
        numberId: a.numberId,
        live: !!s.live,
        lastCheck: s.lastCheck || null,
        error: s.error || null,
        webhookUrl: `/webhook/${a.name}`,
      };
    }),
    timestamp: new Date().toISOString(),
  });
});

app.get("/", (req, res) => {
  res.status(200).json({
    message: "Facebook Webhook Server is running",
    version: "1.6.0",
    endpoints: {
      health: "/health",
      status: "/status",
      apps: "/apps",
      webhooks: "/webhook/:appName (dynamic — apps loaded from API)",
      appsListSource: APPS_LIST_URL,
    },
    timestamp: new Date().toISOString(),
  });
});

// ---------------- ERROR HANDLING ----------------
app.use((err, req, res, next) => {
  console.error("Global error handler:", err);
  res.status(500).json({ error: "Internal server error", message: err.message });
});

// ---------------- RUN SERVER ----------------
const PORT = process.env.PORT || 3000;
const server = app.listen(PORT, () => {
  console.log(`\n========================================`);
  console.log(`🚀 Server running on port ${PORT}`);
  console.log(`📋 Webhook route: /webhook/:appName (dynamic)`);
  console.log(`✅ Health:  /health`);
  console.log(`📊 Status:  /status  (live/offline summary)`);
  console.log(`📥 Apps:    /apps    (per-app detail)`);
  console.log(`📥 Apps list auto-loads from ${APPS_LIST_URL}`);
  console.log(`🔑 Access token auto-refreshes from settings API`);
  console.log(`========================================\n`);
});

// ---------------- BOOT SEQUENCE ----------------
(async () => {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const apps = await refreshAppList({ announce: false });
    if (apps.length > 0) break;
    if (attempt < 3) {
      log(`🔄 Retrying apps list fetch (${attempt}/3)...`);
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }

  if (facebookApps.length === 0) {
    log("⚠️ No Facebook apps loaded at startup — will keep retrying in background");
  }

  await prewarmTokens();

  setInterval(() => refreshAppList().catch(() => {}), APP_LIST_REFRESH_MS).unref();
  setInterval(() => refreshAllTokens().catch(() => {}), REFRESH_INTERVAL_MS).unref();

  if (facebookApps.length === 0) {
    const retry = setInterval(async () => {
      const apps = await refreshAppList();
      if (apps.length > 0) {
        clearInterval(retry);
        await prewarmTokens();
      }
    }, 60 * 1000);
    retry.unref();
  }
})();

process.on("SIGTERM", () => server.close(() => process.exit(0)));
process.on("SIGINT", () => server.close(() => process.exit(0)));
process.on("unhandledRejection", (reason) => console.error("Unhandled Rejection:", reason));
process.on("uncaughtException", (error) => console.error("Uncaught Exception:", error));
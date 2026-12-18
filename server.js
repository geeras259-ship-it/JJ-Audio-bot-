import express from "express";
import fetch from "node-fetch";
import crypto from "crypto";
import https from "https";
import dns from "dns";

dns.setDefaultResultOrder("ipv4first");
const ipv4Agent = new https.Agent({ family: 4, keepAlive: true });

const app = express();
app.use(express.json());

const BOT_TOKEN = process.env.BOT_TOKEN;
const GITHUB_TOKEN = process.env.GITHUB_TOKEN;
const GITHUB_OWNER = process.env.GITHUB_OWNER;
const GITHUB_REPO = process.env.GITHUB_REPO;
const EXTRACT_WORKFLOW = process.env.WORKFLOW_FILE || "extract-audio.yml";
const B2_WORKFLOW = "upload-b2.yml";
const B2_EDIT_AUDIO_WORKFLOW = "edit-b2-audio.yml";
const ADMIN_ID = process.env.ADMIN_ID;
const B2_LIMIT_GB = 9.8;
const ACCOUNTS_FILE = ".b2_accounts.enc";

const TG_API = `https://api.telegram.org/bot${BOT_TOKEN}`;
const userState = new Map();
const jobQueue = [];
const activeTrackJobs = new Map();
let isProcessing = false;
let currentJob = null;
let b2Accounts = [];
let accountsSha = null;

const AUDIO_EXT_REGEX = /\.(mp3|m4a|aac|ac3|eac3|dts|opus|flac|wav|mka|ogg)$/i;
const VIDEO_EXT_REGEX = /\.(mkv|mp4|avi|mov|m4v|webm|ts)$/i;

const EXTRACT_FILTERS = {
  all: "All Tracks",
  dolby: "Only Dolby 5.1",
  telugu: "Only Telugu",
  tel_dolby: "Only Telugu (Dolby)",
  south_hin: "Tel + Tam + Hin",
  south_hin_dolby: "Tel + Tam + Hin (Dolby)",
};

function buildExtractPromptUI(selected = "all") {
  const mk = (key, label) => {
    const isSel = selected === key;
    return {
      text: `${isSel ? "✅ " : ""}${label}`,
      callback_data: `set_ext_f_${key}`,
      ...(isSel ? { style: "success" } : {}),
    };
  };

  return {
    text:
      `🎧 <b>Audio Extract Mode ON!</b>\n` +
      `<blockquote>🎛 <b>Active Filter:</b> <code>${EXTRACT_FILTERS[selected] || "All Tracks"}</code></blockquote>\n` +
      `Kindha filter select chesi, <b>Movie File</b> / <b>Magnet Link</b> / <b>Cloud &amp; Direct Link</b> pampu:`,
    buttons: [
      [mk("all", "All Tracks"), mk("dolby", "🔊 Only Dolby 5.1")],
      [mk("telugu", "🇮🇳 Only Telugu"), mk("tel_dolby", "🔊 Telugu (Dolby)")],
      [mk("south_hin", "🇮🇳 Tel+Tam+Hin"), mk("south_hin_dolby", "🔊 Tel+Tam+Hin (5.1)")],
      [{ text: "⬅️ Back", callback_data: "cancel" }],
    ],
  };
}

function esc(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function isAudioOnlyMedia(msg) {
  if (msg.audio || msg.voice) return true;
  if (msg.document) {
    const mime = (msg.document.mime_type || "").toLowerCase();
    const fname = (msg.document.file_name || "").toLowerCase();
    if (mime.startsWith("audio/") || AUDIO_EXT_REGEX.test(fname)) return true;
  }
  return false;
}

function formatExtraAudioDisplayName(fileName, caption = "") {
  const cap = String(caption || "");
  const m = cap.match(/language\s*[:=-]\s*([a-zA-Z]+)/i);
  if (m && m[1]) {
    const lang = m[1].charAt(0).toUpperCase() + m[1].slice(1).toLowerCase();
    return `${lang} • ${fileName}`;
  }
  return fileName;
}

function extractMagnetInfo(raw = "") {
  const m = String(raw).match(/(magnet:\?[^\s]+)/i);
  if (!m) return null;
  const magnetLink = m[1].trim();
  let title = "";
  try {
    const dnMatch = magnetLink.match(/[?&]dn=([^&]+)/i);
    if (dnMatch) title = decodeURIComponent(dnMatch[1].replace(/\+/g, " ")).trim();
  } catch (_) {}
  if (!title) {
    const firstLine = String(raw)
      .replace(magnetLink, "")
      .split("\n")
      .map((l) => l.trim())
      .find(Boolean);
    title = firstLine || "Magnet Movie";
  }
  return { magnetLink, title };
}

function extractDirectUrlInfo(raw = "") {
  const m = String(raw).match(/(https?:\/\/[^\s]+)/i);
  if (!m) return null;
  const directUrl = m[1].trim();
  let title = "";
  const firstLine = String(raw)
    .replace(directUrl, "")
    .split("\n")
    .map((l) => l.trim())
    .find(Boolean);
  if (firstLine) {
    title = firstLine;
  } else {
    try {
      const urlObj = new URL(directUrl);
      const base = decodeURIComponent(urlObj.pathname.split("/").pop() || "").replace(/\.[^/.]+$/, "");
      if (base && base.length > 3 && !["download", "file", "video", "stream", "index", "view"].includes(base.toLowerCase())) {
        title = base;
      }
    } catch (_) {}
  }
  return { directUrl, title: title || "Cloud Link Movie" };
}

// --- AES-256-GCM Encryption ---
function getEncKey() {
  return crypto.createHash("sha256").update(BOT_TOKEN || "default_secret").digest();
}

function encryptData(obj) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getEncKey(), iv);
  let enc = cipher.update(JSON.stringify(obj), "utf8", "hex");
  enc += cipher.final("hex");
  const tag = cipher.getAuthTag().toString("hex");
  return `${iv.toString("hex")}:${tag}:${enc}`;
}

function decryptData(payload) {
  const [ivHex, tagHex, encHex] = payload.trim().split(":");
  const decipher = crypto.createDecipheriv("aes-256-gcm", getEncKey(), Buffer.from(ivHex, "hex"));
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  let dec = decipher.update(encHex, "hex", "utf8");
  dec += decipher.final("utf8");
  return JSON.parse(dec);
}

// --- Load & Save B2 Accounts in GitHub ---
async function loadB2Accounts() {
  try {
    const res = await fetch(
      `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/${ACCOUNTS_FILE}`,
      {
        headers: {
          Authorization: `Bearer ${GITHUB_TOKEN}`,
          Accept: "application/vnd.github+json",
        },
        agent: ipv4Agent,
      }
    );
    if (res.ok) {
      const data = await res.json();
      accountsSha = data.sha;
      const raw = Buffer.from(data.content, "base64").toString("utf8");
      b2Accounts = decryptData(raw);
      console.log(`Loaded ${b2Accounts.length} B2 account(s) from GitHub.`);
    } else {
      b2Accounts = [];
      accountsSha = null;
    }
  } catch (err) {
    console.error("Load B2 Accounts Error:", err.message);
  }
}

async function saveB2Accounts() {
  const encrypted = encryptData(b2Accounts);
  const body = {
    message: "Update encrypted B2 accounts",
    content: Buffer.from(encrypted, "utf8").toString("base64"),
    ...(accountsSha ? { sha: accountsSha } : {}),
  };
  const res = await fetch(
    `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/${ACCOUNTS_FILE}`,
    {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${GITHUB_TOKEN}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      agent: ipv4Agent,
    }
  );
  if (!res.ok) throw new Error(`GitHub Save Error: ${await res.text()}`);
  const data = await res.json();
  accountsSha = data.content?.sha || accountsSha;
}

// --- Live B2 Storage Check ---
async function checkAccountStorage(acc) {
  try {
    const authStr = Buffer.from(`${acc.keyId}:${acc.appKey}`).toString("base64");
    const authRes = await fetch("https://api.backblazeb2.com/b2api/v2/b2_authorize_account", {
      headers: { Authorization: `Basic ${authStr}` },
      agent: ipv4Agent,
    });
    if (!authRes.ok) return { ...acc, ok: false, error: "Auth Failed" };
    const auth = await authRes.json();

    const bRes = await fetch(`${auth.apiUrl}/b2api/v2/b2_list_buckets`, {
      method: "POST",
      headers: { Authorization: auth.authorizationToken, "Content-Type": "application/json" },
      body: JSON.stringify({ accountId: auth.accountId, bucketName: acc.bucket }),
      agent: ipv4Agent,
    });
    const bData = await bRes.json();
    const bucketObj = bData.buckets?.[0];
    if (!bucketObj) return { ...acc, ok: false, error: "Bucket Not Found" };

    let totalBytes = 0;
    let nextFileName = null;
    do {
      const fRes = await fetch(`${auth.apiUrl}/b2api/v2/b2_list_file_names`, {
        method: "POST",
        headers: { Authorization: auth.authorizationToken, "Content-Type": "application/json" },
        body: JSON.stringify({
          bucketId: bucketObj.bucketId,
          maxFileCount: 1000,
          ...(nextFileName ? { startFileName: nextFileName } : {}),
        }),
        agent: ipv4Agent,
      });
      const fData = await fRes.json();
      for (const f of fData.files || []) totalBytes += f.contentLength || 0;
      nextFileName = fData.nextFileName || null;
    } while (nextFileName);

    const usedGB = Number((totalBytes / 1024 ** 3).toFixed(2));
    const freeGB = Number(Math.max(0, B2_LIMIT_GB - usedGB).toFixed(2));
    return { ...acc, ok: true, usedGB, freeGB };
  } catch (err) {
    return { ...acc, ok: false, error: err.message };
  }
}

// --- Best-Fit Fill-First Selector (Fills Partially Used Accounts to 10GB First) ---
async function pickBestFitAccount(neededGB) {
  if (b2Accounts.length === 0) await loadB2Accounts();
  const statuses = await Promise.all(b2Accounts.map(checkAccountStorage));
  const candidates = statuses
    .filter((a) => a.ok && a.freeGB >= neededGB)
    .sort((a, b) => a.freeGB - b.freeGB);
  return { selected: candidates[0] || null, statuses };
}

// --- List Movie Files Inside a B2 Bucket ---
async function listBucketMovies(acc) {
  try {
    const authStr = Buffer.from(`${acc.keyId}:${acc.appKey}`).toString("base64");
    const authRes = await fetch("https://api.backblazeb2.com/b2api/v2/b2_authorize_account", {
      headers: { Authorization: `Basic ${authStr}` },
      agent: ipv4Agent,
    });
    if (!authRes.ok) return { ok: false, error: "Auth Failed" };
    const auth = await authRes.json();

    const bRes = await fetch(`${auth.apiUrl}/b2api/v2/b2_list_buckets`, {
      method: "POST",
      headers: { Authorization: auth.authorizationToken, "Content-Type": "application/json" },
      body: JSON.stringify({ accountId: auth.accountId, bucketName: acc.bucket }),
      agent: ipv4Agent,
    });
    const bData = await bRes.json();
    const bucketObj = bData.buckets?.[0];
    if (!bucketObj) return { ok: false, error: "Bucket Not Found" };

    const files = [];
    let nextFileName = null;
    do {
      const fRes = await fetch(`${auth.apiUrl}/b2api/v2/b2_list_file_names`, {
        method: "POST",
        headers: { Authorization: auth.authorizationToken, "Content-Type": "application/json" },
        body: JSON.stringify({
          bucketId: bucketObj.bucketId,
          maxFileCount: 1000,
          ...(nextFileName ? { startFileName: nextFileName } : {}),
        }),
        agent: ipv4Agent,
      });
      const fData = await fRes.json();
      for (const f of fData.files || []) {
        if (VIDEO_EXT_REGEX.test(f.fileName || "")) {
          files.push({
            name: f.fileName,
            sizeBytes: f.contentLength || 0,
            sizeGB: Number(((f.contentLength || 0) / 1024 ** 3).toFixed(2)),
          });
        }
      }
      nextFileName = fData.nextFileName || null;
    } while (nextFileName);

    return { ok: true, files };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function buildB2MovieListUI(acc, files, page = 0) {
  const PAGE_SIZE = 8;
  const totalPages = Math.max(1, Math.ceil(files.length / PAGE_SIZE));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const start = safePage * PAGE_SIZE;
  const slice = files.slice(start, start + PAGE_SIZE);

  const buttons = slice.map((f, i) => {
    const idx = start + i;
    const base = f.name.split("/").pop();
    const shortName = base.length > 42 ? base.slice(0, 39) + "..." : base;
    return [{ text: `🎬 ${shortName} (${f.sizeGB} GB)`, callback_data: `eb2_m_${idx}` }];
  });

  const navRow = [];
  if (safePage > 0) navRow.push({ text: "⬅️ Prev", callback_data: `eb2_p_${safePage - 1}`, style: "primary" });
  if (safePage < totalPages - 1) navRow.push({ text: "Next ➡️", callback_data: `eb2_p_${safePage + 1}`, style: "primary" });
  if (navRow.length) buttons.push(navRow);

  buttons.push([
    { text: "🪣 Buckets", callback_data: "mode_edit_b2" },
    { text: "⬅️ Main Menu", callback_data: "cancel" },
  ]);

  return {
    text:
      `🎛 <b>Edit Audio on B2 Movie</b>\n` +
      `<blockquote>🪣 Bucket: <b>${acc.name}</b> (<code>${esc(acc.bucket)}</code>)\n` +
      `📄 Movies: <b>${files.length}</b> • Page ${safePage + 1}/${totalPages}</blockquote>\n` +
      `Kotha audio add/edit cheyyalsina movie select chey:`,
    buttons,
  };
}

// --- Telegram Helpers (IPv4 + Timeout + Auto-Retry) ---
async function tgCall(method, payload, tries = 3) {
  for (let i = 0; i < tries; i++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const res = await fetch(`${TG_API}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        agent: ipv4Agent,
        signal: controller.signal,
      });
      return await res.json();
    } catch (err) {
      if (i === tries - 1) throw err;
      await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
    } finally {
      clearTimeout(timer);
    }
  }
}

function sendMsg(chatId, text, buttons = null) {
  const payload = { chat_id: chatId, text, parse_mode: "HTML" };
  if (buttons) payload.reply_markup = { inline_keyboard: buttons };
  return tgCall("sendMessage", payload);
}

function editMsg(chatId, messageId, text, buttons = null) {
  const payload = {
    chat_id: chatId,
    message_id: messageId,
    text,
    parse_mode: "HTML",
    reply_markup: { inline_keyboard: buttons || [] },
  };
  return tgCall("editMessageText", payload);
}

async function deleteMsg(chatId, messageId) {
  try {
    return await tgCall("deleteMessage", { chat_id: chatId, message_id: messageId }, 2);
  } catch (err) {
    console.warn("DeleteMsg skipped:", err.code || err.message);
    return { ok: false };
  }
}

async function updateOrSend(chatId, state, text, buttons = null) {
  if (state?.promptMsgId) {
    const res = await editMsg(chatId, state.promptMsgId, text, buttons);
    if (res?.ok) return res;
  }
  const sent = await sendMsg(chatId, text, buttons);
  if (state && sent?.result?.message_id) {
    state.promptMsgId = sent.result.message_id;
  }
  return sent;
}

function answerCallback(callbackQueryId, text = "") {
  return tgCall("answerCallbackQuery", { callback_query_id: callbackQueryId, text }).catch(() => {});
}

// --- GitHub Actions Helpers ---
async function triggerWorkflow(workflowFile, inputs) {
  const res = await fetch(
    `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/actions/workflows/${workflowFile}/dispatches`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${GITHUB_TOKEN}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ref: "main", inputs }),
      agent: ipv4Agent,
    }
  );
  if (!res.ok) {
    const errText = await res.text();
    console.error("GitHub Trigger Error:", errText);
    return { ok: false, error: errText };
  }
  return { ok: true };
}

async function cancelWorkflowRuns(workflowFile) {
  let cancelledCount = 0;
  const headers = {
    Authorization: `Bearer ${GITHUB_TOKEN}`,
    Accept: "application/vnd.github+json",
  };
  for (const status of ["in_progress", "queued"]) {
    const res = await fetch(
      `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/actions/workflows/${workflowFile}/runs?status=${status}`,
      { headers, agent: ipv4Agent }
    );
    if (!res.ok) continue;
    const data = await res.json();
    for (const run of data.workflow_runs || []) {
      const cRes = await fetch(
        `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/actions/runs/${run.id}/cancel`,
        { method: "POST", headers, agent: ipv4Agent }
      );
      if (cRes.ok || cRes.status === 202) cancelledCount++;
    }
  }
  return cancelledCount;
}

async function cancelRunningWorkflows() {
  let cancelledCount = 0;
  const headers = {
    Authorization: `Bearer ${GITHUB_TOKEN}`,
    Accept: "application/vnd.github+json",
  };
  for (const status of ["in_progress", "queued"]) {
    const res = await fetch(
      `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/actions/runs?status=${status}`,
      { headers, agent: ipv4Agent }
    );
    if (!res.ok) continue;
    const data = await res.json();
    for (const run of data.workflow_runs || []) {
      const cRes = await fetch(
        `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/actions/runs/${run.id}/cancel`,
        { method: "POST", headers, agent: ipv4Agent }
      );
      if (cRes.ok || cRes.status === 202) cancelledCount++;
    }
  }
  return cancelledCount;
}

async function cancelAllJobs(chatId, msgId = null) {
  userState.delete(chatId);
  for (const [, tj] of activeTrackJobs) {
    if (tj.chatId === chatId) tj.status = "cancelled";
  }
  const clearedQueue = jobQueue.length;
  jobQueue.length = 0;
  isProcessing = false;
  currentJob = null;

  const stoppedGH = await cancelRunningWorkflows();
  const txt =
    `🛑 <b>Cancelled Successfully!</b>\n` +
    `<blockquote>• Cleared Queue: <b>${clearedQueue}</b> movie(s)\n` +
    `• Stopped GitHub Jobs: <b>${stoppedGH}</b></blockquote>\n\n` +
    MAIN_MENU_TEXT;

  if (msgId) return editMsg(chatId, msgId, txt, MAIN_MENU_BTN);
  return sendMsg(chatId, txt, MAIN_MENU_BTN);
}

// --- Track Selection Menu UI ---
function buildTrackMenuUI(tj) {
  const keptCount = tj.keepIndices.length;
  const extraCount = tj.extraAudioIds.length;

  let trackLines = "";
  tj.tracks.forEach((tr) => {
    const isKept = tj.keepIndices.includes(tr.index);
    const icon = isKept ? "🟢" : "🔴";
    trackLines += `${icon} <b>Track ${tr.index + 1}:</b> ${esc(tr.lang)} (${esc(tr.desc)})\n`;
  });

  let text =
    `🎧 <b>Audio Track Manager${tj.isB2Edit ? " (B2 Edit)" : ""}</b>\n` +
    `🎬 <b>${esc(tj.movieTitle)}</b>\n\n` +
    `<b>Existing tracks (${keptCount}/${tj.tracks.length} kept):</b>\n` +
    `<blockquote>${trackLines.trim() || "No tracks"}</blockquote>`;

  if (extraCount > 0) {
    const extraLines = tj.extraAudioNames.map((n, i) => `➕ ${i + 1}. ${esc(n)}`).join("\n");
    text += `\n<b>Added New Audios (${extraCount}):</b>\n<blockquote>${extraLines}</blockquote>`;
  }

  text +=
    `\n💡 <i>Kotha audio add cheyyalante direct ga ee chat lo audio file(s) forward chey — ventane add avuthundi &amp; file name lo kuda auto-update avuthundi!</i>`;

  const buttons = tj.tracks.map((tr) => {
    const isKept = tj.keepIndices.includes(tr.index);
    return [
      isKept
        ? {
            text: `🗑 Remove: ${tr.lang} (${tr.desc})`,
            callback_data: `ask_rm_tr_${tj.jobId}_${tr.index}`,
          }
        : {
            text: `♻️ Restore: ${tr.lang} (${tr.desc})`,
            callback_data: `restore_tr_${tj.jobId}_${tr.index}`,
            style: "success",
          },
    ];
  });

  if (extraCount > 0) {
    buttons.push([
      {
        text: `🗑 Clear New Audios (${extraCount})`,
        callback_data: `ask_clr_ext_${tj.jobId}`,
        style: "danger",
      },
    ]);
  }

  buttons.push([
    {
      text: tj.isB2Edit ? "🚀 Confirm & Update B2" : "🚀 Confirm & Upload",
      callback_data: `confirm_tr_${tj.jobId}`,
      style: "success",
    },
    {
      text: "❌ Cancel Job",
      callback_data: `cancel_tr_${tj.jobId}`,
      style: "danger",
    },
  ]);

  return { text, buttons };
}

// --- Auto-Queue Processor (Fill-First Best-Fit Routing) ---
async function processQueue() {
  if (isProcessing || jobQueue.length === 0) return;

  isProcessing = true;
  const job = jobQueue.shift();
  currentJob = job;

  try {
    if (b2Accounts.length === 0) await loadB2Accounts();
    if (b2Accounts.length === 0) {
      await sendMsg(job.chatId, "❌ B2 accounts emi add cheyyaledu! Mundhu <b>➕ Add B2</b> click chesi account add chey.", MAIN_MENU_BTN);
      isProcessing = false;
      currentJob = null;
      return processQueue();
    }

    const isMagnet = Boolean(job.magnetLink);
    const isDirect = Boolean(job.directUrl);
    const isRemote = isMagnet || isDirect;
    const hdGB = (job.fileSize || 0) / 1024 ** 3;
    const neededGB = isRemote ? 0.2 : Number((hdGB * 1.05).toFixed(2));

    const { selected, statuses } = await pickBestFitAccount(neededGB);

    if (!selected) {
      const summary = statuses
        .map((a) =>
          a.ok
            ? `• <b>${a.name}</b> (${esc(a.bucket)}): ${a.usedGB}/10 GB (${a.freeGB} GB free)`
            : `• <b>${a.name}</b>: ❌ ${esc(a.error)}`
        )
        .join("\n");

      await sendMsg(
        job.chatId,
        `🚨 <b>Storage Full Alert!</b>\n\n` +
          `🎬 Movie: <b>${esc(job.movieTitle)}</b>\n` +
          `📦 Space Needed: <b>${isRemote ? "No free space left" : `~${neededGB} GB (Main HD)`}</b>\n\n` +
          `<blockquote>${summary}</blockquote>\n` +
          `👉 Kotha B2 account add cheyyadaniki <b>/addb2</b> click chey.`
      );
      isProcessing = false;
      currentJob = null;
      return processQueue();
    }

    const baseUrl = (process.env.RENDER_EXTERNAL_URL || "").replace(/\/$/, "");
    const callbackUrl = baseUrl ? `${baseUrl}/job-done/${BOT_TOKEN}` : "";
    const jobId = crypto.randomBytes(4).toString("hex");

    const gh = await triggerWorkflow(B2_WORKFLOW, {
      job_id: jobId,
      chat_id: String(job.chatId),
      movie_msg_id: job.movieMsgId ? String(job.movieMsgId) : "",
      magnet_link: job.magnetLink || "",
      direct_url: job.directUrl || "",
      movie_title: job.movieTitle,
      b2_key_id: isRemote ? "AUTO" : selected.keyId,
      b2_app_key: isRemote ? "AUTO" : selected.appKey,
      b2_bucket: isRemote ? "AUTO" : selected.bucket,
      bot_base_url: baseUrl,
      callback_url: callbackUrl,
    });

    if (gh.ok) {
      let routeInfo = "";
      if (isDirect) {
        routeInfo = `📥 Source: <b>🔗 Cloud / Direct Link (16x)</b>\n☁️ Account: <b>Auto Best-Fit</b> <i>(Exact size tarvata partial-fill account pick chestundi)</i>`;
      } else if (isMagnet) {
        routeInfo = `📥 Source: <b>🧲 Magnet Link</b>\n☁️ Account: <b>Auto Best-Fit</b> <i>(Exact size tarvata partial-fill account pick chestundi)</i>`;
      } else {
        routeInfo = `📥 Source: <b>📁 Telegram File</b>\n☁️ Account: <b>${selected.name}</b> (<code>${esc(selected.bucket)}</code>)\n📊 Storage: <b>${selected.usedGB} GB used</b> • <b>${selected.freeGB} GB free</b> <i>(Fill-First)</i>`;
      }

      await sendMsg(
        job.chatId,
        `🚀 <b>Auto-Routed &amp; Downloading!</b>\n` +
          `<blockquote>🎬 <b>${esc(job.movieTitle)}</b>\n${routeInfo}</blockquote>\n` +
          `⏳ Download avvagane audio tracks menu chupistha...`
      );
    } else {
      await sendMsg(job.chatId, `❌ GitHub Trigger Failed:\n<code>${esc(gh.error)}</code>`);
      isProcessing = false;
      currentJob = null;
      return processQueue();
    }
  } catch (err) {
    console.error("Queue Error:", err);
    isProcessing = false;
    currentJob = null;
    return processQueue();
  }
}

// --- UI Templates ---
const MAIN_MENU_TEXT =
  "🎬 <b>JJ Audio &amp; Smart B2 Bot</b>\n" +
  "<blockquote>⚡ Fast Audio Extractor • Smart B2 Uploader • Live Track Editor</blockquote>\n" +
  "Kindha unna option select chey:";

const MAIN_MENU_BTN = [
  [{ text: "🎧 Extract Audio (File / Magnet / Link)", callback_data: "mode_extract", style: "primary" }],
  [{ text: "☁️ Upload Movie to B2 (File / Magnet / Link)", callback_data: "mode_b2", style: "success" }],
  [{ text: "🎛 Edit B2 Movie Audio (Add / Rename)", callback_data: "mode_edit_b2", style: "primary" }],
  [
    { text: "📊 B2 Storage", callback_data: "check_storage" },
    { text: "📋 Queue Status", callback_data: "check_queue" },
  ],
  [
    { text: "➕ Add B2", callback_data: "add_b2", style: "success" },
    { text: "🗑 Manage B2", callback_data: "manage_b2", style: "danger" },
  ],
];

const CANCEL_EXTRACT_BTN = [[{ text: "🛑 Cancel Extract", callback_data: "cancel_extract", style: "danger" }]];

const B2_PROMPT_TEXT =
  "☁️ <b>Smart B2 Upload Mode ON!</b>\n" +
  "<blockquote>📁 <b>Movie File</b> (up to 4 GB)\n" +
  "🧲 <b>Magnet Link</b>\n" +
  "🔗 <b>All Cloud / Direct Links</b> (R2, Instant, MultiCloud, Pixeldrain, Gofile, GDrive, VikingFile, GDFlix, FilePress, m3u8)</blockquote>\n" +
  "<i>Download ayyaka movie lo unna audio tracks anni chupistha — akkade remove/add cheskovachu &amp; 10 GB Fill-First account lo upload avuthundi!</i>";

const ADD_B2_STEP1_TEXT =
  "➕ <b>Add New Backblaze B2 Account (Step 1/3)</b>\n\n" +
  "1️⃣ Mundhu nee <b>Key ID</b> pampu:\n" +
  "<i>(Auto-delete avuthundi &amp; encrypted ga save avuthundi)</i>";

function getManageB2UI() {
  if (!b2Accounts.length) {
    return {
      text: "📭 <b>No B2 Accounts Connected.</b>\n\nAccount add cheyyadaniki <b>➕ Add B2</b> click chey.",
      buttons: [
        [{ text: "➕ Add B2", callback_data: "add_b2", style: "success" }],
        [{ text: "⬅️ Main Menu", callback_data: "cancel" }],
      ],
    };
  }
  const buttons = b2Accounts.map((a, idx) => [
    { text: `🗑 Delete ${a.name} (${a.bucket})`, callback_data: `ask_del_b2_${idx}`, style: "danger" },
  ]);
  buttons.push([{ text: "➕ Add New B2", callback_data: "add_b2", style: "success" }]);
  buttons.push([{ text: "⬅️ Main Menu", callback_data: "cancel" }]);
  return {
    text: `⚙️ <b>Manage B2 Accounts (${b2Accounts.length})</b>\n\nDelete cheyyalsina account click chey:`,
    buttons,
  };
}

// --- Routes ---
app.get("/", (req, res) => {
  res.json({ status: "ok", accounts: b2Accounts.length, queued: jobQueue.length, active: isProcessing });
});

app.post(`/pick-b2-bucket/${BOT_TOKEN}`, async (req, res) => {
  try {
    const neededGB = Number(req.body?.needed_gb || 0);
    const { selected, statuses } = await pickBestFitAccount(neededGB);
    if (!selected) {
      const summary = statuses.map((a) =>
        a.ok
          ? `${a.name} (${a.bucket}): ${a.usedGB}/10 GB (${a.freeGB} GB free)`
          : `${a.name}: ${a.error}`
      );
      return res.json({ ok: false, error: "Storage Full", summary });
    }
    return res.json({
      ok: true,
      name: selected.name,
      bucket: selected.bucket,
      keyId: selected.keyId,
      appKey: selected.appKey,
      usedGB: selected.usedGB,
      freeGB: selected.freeGB,
    });
  } catch (err) {
    console.error("Pick B2 Bucket Error:", err);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post(`/track-select/${BOT_TOKEN}`, async (req, res) => {
  try {
    const { job_id, chat_id, movie_title, tracks, is_b2_edit } = req.body;
    const tj = {
      jobId: job_id,
      chatId: Number(chat_id),
      movieTitle: movie_title,
      tracks: tracks || [],
      keepIndices: (tracks || []).map((t) => t.index),
      extraAudioIds: [],
      extraAudioNames: [],
      isB2Edit: Boolean(is_b2_edit),
      status: "waiting",
      promptMsgId: null,
    };

    const ui = buildTrackMenuUI(tj);
    const sent = await sendMsg(tj.chatId, ui.text, ui.buttons);
    tj.promptMsgId = sent?.result?.message_id;
    activeTrackJobs.set(job_id, tj);
    userState.set(tj.chatId, { mode: "track_select", jobId: job_id, promptMsgId: tj.promptMsgId });
    res.json({ ok: true });
  } catch (err) {
    console.error("Track Select Error:", err);
    res.status(500).json({ ok: false });
  }
});

app.get(`/job-decision/${BOT_TOKEN}/:jobId`, (req, res) => {
  const tj = activeTrackJobs.get(req.params.jobId);
  if (!tj) return res.json({ status: "cancelled" });
  res.json({
    status: tj.status,
    keep_indices: tj.keepIndices,
    extra_audio_ids: tj.extraAudioIds,
  });
});

app.post(`/job-done/${BOT_TOKEN}`, (req, res) => {
  res.sendStatus(200);
  isProcessing = false;
  currentJob = null;
  processQueue();
});

app.post(`/webhook/${BOT_TOKEN}`, async (req, res) => {
  res.sendStatus(200);

  try {
    // 1. INLINE BUTTON CLICKS
    if (req.body.callback_query) {
      const cb = req.body.callback_query;
      const chatId = cb.message.chat.id;
      const msgId = cb.message.message_id;
      const userId = String(cb.from?.id || "");
      const data = cb.data;

      if (ADMIN_ID && userId !== String(ADMIN_ID)) {
        return answerCallback(cb.id, "❌ Access denied.");
      }

      if (data.startsWith("confirm_tr_")) {
        const jobId = data.replace("confirm_tr_", "");
        const tj = activeTrackJobs.get(jobId);
        if (tj && tj.keepIndices.length === 0 && tj.extraAudioIds.length === 0) {
          return answerCallback(cb.id, "⚠️ At least 1 audio track select chey!");
        }
      }

      await answerCallback(cb.id);

      // --- Select Audio Filter in Extract Mode ---
      if (data.startsWith("set_ext_f_")) {
        const filterKey = data.replace("set_ext_f_", "");
        const validKey = EXTRACT_FILTERS[filterKey] ? filterKey : "all";
        userState.set(chatId, { mode: "extract", filter: validKey, promptMsgId: msgId });
        const ui = buildExtractPromptUI(validKey);
        return editMsg(chatId, msgId, ui.text, ui.buttons);
      }

      // --- Cancel Extract Workflow Only ---
      if (data === "cancel_extract") {
        await editMsg(chatId, msgId, "⏳ <b>Cancelling Extraction...</b>");
        const stopped = await cancelWorkflowRuns(EXTRACT_WORKFLOW);
        if (userState.get(chatId)?.mode === "extract") userState.delete(chatId);
        await deleteMsg(chatId, msgId);
        return sendMsg(
          chatId,
          `🛑 <b>Extraction Cancelled!</b>\n• Stopped GitHub Job(s): <b>${stopped}</b>\n\n` + MAIN_MENU_TEXT,
          MAIN_MENU_BTN
        );
      }

      // --- Edit Existing B2 Movie Audio Flow ---
      if (data === "mode_edit_b2") {
        if (!b2Accounts.length) await loadB2Accounts();
        if (!b2Accounts.length) {
          return editMsg(chatId, msgId, "❌ No B2 accounts connected yet.", [
            [{ text: "➕ Add B2", callback_data: "add_b2", style: "success" }],
            [{ text: "⬅️ Back", callback_data: "cancel" }],
          ]);
        }
        const buttons = b2Accounts.map((a, idx) => [
          { text: `🪣 ${a.name} (${a.bucket})`, callback_data: `eb2_b_${idx}`, style: "primary" },
        ]);
        buttons.push([{ text: "⬅️ Main Menu", callback_data: "cancel" }]);
        return editMsg(
          chatId,
          msgId,
          "🎛 <b>Edit Audio on Existing B2 Movie</b>\n\nMovie e B2 bucket lo undo select chey:",
          buttons
        );
      }

      if (data.startsWith("eb2_b_")) {
        const idx = parseInt(data.replace("eb2_b_", ""), 10);
        const acc = b2Accounts[idx];
        if (!acc) return editMsg(chatId, msgId, "⚠️ Account not found.", MAIN_MENU_BTN);

        await editMsg(chatId, msgId, `⏳ <b>Loading movies from ${acc.name} (${esc(acc.bucket)})...</b>`);
        const resList = await listBucketMovies(acc);
        if (!resList.ok) {
          return editMsg(chatId, msgId, `❌ <b>Error:</b> ${esc(resList.error)}`, [
            [{ text: "⬅️ Back", callback_data: "mode_edit_b2" }],
          ]);
        }
        if (!resList.files.length) {
          return editMsg(chatId, msgId, `📭 <b>${esc(acc.bucket)}</b> lo video files emi levu.`, [
            [{ text: "⬅️ Back", callback_data: "mode_edit_b2" }],
          ]);
        }

        userState.set(chatId, {
          mode: "edit_b2_pick_movie",
          acc,
          files: resList.files,
          page: 0,
          promptMsgId: msgId,
        });
        const ui = buildB2MovieListUI(acc, resList.files, 0);
        return editMsg(chatId, msgId, ui.text, ui.buttons);
      }

      if (data.startsWith("eb2_p_")) {
        const page = parseInt(data.replace("eb2_p_", ""), 10);
        const st = userState.get(chatId);
        if (!st || st.mode !== "edit_b2_pick_movie") {
          return editMsg(chatId, msgId, "⚠️ Session expired. Malli /editb2 select chey.", MAIN_MENU_BTN);
        }
        st.page = page;
        const ui = buildB2MovieListUI(st.acc, st.files, page);
        return editMsg(chatId, msgId, ui.text, ui.buttons);
      }

      if (data.startsWith("eb2_m_")) {
        const fileIdx = parseInt(data.replace("eb2_m_", ""), 10);
        const st = userState.get(chatId);
        if (!st || st.mode !== "edit_b2_pick_movie" || !st.files?.[fileIdx]) {
          return editMsg(chatId, msgId, "⚠️ Session expired. Malli /editb2 select chey.", MAIN_MENU_BTN);
        }

        const file = st.files[fileIdx];
        const acc = st.acc;
        const baseUrl = (process.env.RENDER_EXTERNAL_URL || "").replace(/\/$/, "");
        const jobId = crypto.randomBytes(4).toString("hex");

        await editMsg(
          chatId,
          msgId,
          `🚀 <b>Starting B2 Movie Audio Editor...</b>\n` +
            `<blockquote>🎬 <b>${esc(file.name)}</b> (${file.sizeGB} GB)\n` +
            `🪣 Bucket: <code>${esc(acc.bucket)}</code></blockquote>\n` +
            `⏳ B2 nunchi download chesi existing audios scan chestunna...`
        );

        const gh = await triggerWorkflow(B2_EDIT_AUDIO_WORKFLOW, {
          job_id: jobId,
          chat_id: String(chatId),
          b2_file_name: file.name,
          b2_key_id: acc.keyId,
          b2_app_key: acc.appKey,
          b2_bucket: acc.bucket,
          bot_base_url: baseUrl,
        });

        userState.delete(chatId);
        if (!gh.ok) {
          return editMsg(chatId, msgId, `❌ GitHub Trigger Failed:\n<code>${esc(gh.error)}</code>`, MAIN_MENU_BTN);
        }
        return;
      }

      // --- Interactive Audio Track Manager Callbacks ---
      if (data.startsWith("ask_rm_tr_")) {
        const [, , , jobId, idxStr] = data.split("_");
        const idx = parseInt(idxStr, 10);
        const tj = activeTrackJobs.get(jobId);
        if (!tj) return editMsg(chatId, msgId, "⚠️ Track session expired.");
        const tr = tj.tracks.find((t) => t.index === idx);
        return editMsg(
          chatId,
          msgId,
          `⚠️ <b>Delete Confirmation</b>\n\nEe audio track ni remove cheyyala?\n<blockquote>🎧 <b>Track ${idx + 1}:</b> ${esc(tr?.lang)} (${esc(tr?.desc)})</blockquote>`,
          [
            [
              { text: "✅ Yes, Remove", callback_data: `do_rm_tr_${jobId}_${idx}`, style: "danger" },
              { text: "↩️ Cancel", callback_data: `back_tr_${jobId}` },
            ],
          ]
        );
      }

      if (data.startsWith("do_rm_tr_")) {
        const [, , , jobId, idxStr] = data.split("_");
        const idx = parseInt(idxStr, 10);
        const tj = activeTrackJobs.get(jobId);
        if (!tj) return editMsg(chatId, msgId, "⚠️ Track session expired.");
        tj.keepIndices = tj.keepIndices.filter((i) => i !== idx);
        const ui = buildTrackMenuUI(tj);
        return editMsg(chatId, msgId, ui.text, ui.buttons);
      }

      if (data.startsWith("restore_tr_")) {
        const [, , jobId, idxStr] = data.split("_");
        const idx = parseInt(idxStr, 10);
        const tj = activeTrackJobs.get(jobId);
        if (!tj) return editMsg(chatId, msgId, "⚠️ Track session expired.");
        if (!tj.keepIndices.includes(idx)) tj.keepIndices.push(idx);
        tj.keepIndices.sort((a, b) => a - b);
        const ui = buildTrackMenuUI(tj);
        return editMsg(chatId, msgId, ui.text, ui.buttons);
      }

      if (data.startsWith("ask_clr_ext_")) {
        const jobId = data.replace("ask_clr_ext_", "");
        const tj = activeTrackJobs.get(jobId);
        if (!tj) return editMsg(chatId, msgId, "⚠️ Track session expired.");
        return editMsg(
          chatId,
          msgId,
          `⚠️ <b>Delete Confirmation</b>\n\nAdd chesina <b>${tj.extraAudioIds.length} new audio(s)</b> ni clear cheyyala?`,
          [
            [
              { text: "✅ Yes, Clear All", callback_data: `do_clr_ext_${jobId}`, style: "danger" },
              { text: "↩️ Cancel", callback_data: `back_tr_${jobId}` },
            ],
          ]
        );
      }

      if (data.startsWith("do_clr_ext_")) {
        const jobId = data.replace("do_clr_ext_", "");
        const tj = activeTrackJobs.get(jobId);
        if (!tj) return editMsg(chatId, msgId, "⚠️ Track session expired.");
        tj.extraAudioIds = [];
        tj.extraAudioNames = [];
        const ui = buildTrackMenuUI(tj);
        return editMsg(chatId, msgId, ui.text, ui.buttons);
      }

      if (data.startsWith("back_tr_")) {
        const jobId = data.replace("back_tr_", "");
        const tj = activeTrackJobs.get(jobId);
        if (!tj) return editMsg(chatId, msgId, "⚠️ Track session expired.");
        const ui = buildTrackMenuUI(tj);
        return editMsg(chatId, msgId, ui.text, ui.buttons);
      }

      if (data.startsWith("confirm_tr_")) {
        const jobId = data.replace("confirm_tr_", "");
        const tj = activeTrackJobs.get(jobId);
        if (!tj) return editMsg(chatId, msgId, "⚠️ Track session expired.");
        tj.status = "confirmed";
        userState.delete(chatId);
        setTimeout(() => activeTrackJobs.delete(jobId), 60000);
        return editMsg(
          chatId,
          msgId,
          `✅ <b>Confirmed!</b>\n` +
            `<blockquote>🎬 <b>${esc(tj.movieTitle)}</b>\n` +
            `🎧 Kept Original: <b>${tj.keepIndices.length}</b> • Added New: <b>${tj.extraAudioIds.length}</b></blockquote>\n` +
            `⚙️ Remuxing, Filename update &amp; B2 upload started...`
        );
      }

      if (data.startsWith("cancel_tr_")) {
        const jobId = data.replace("cancel_tr_", "");
        const tj = activeTrackJobs.get(jobId);
        if (tj) tj.status = "cancelled";
        userState.delete(chatId);
        setTimeout(() => activeTrackJobs.delete(jobId), 60000);
        return editMsg(chatId, msgId, "🛑 <b>Job Cancelled!</b>\n\n" + MAIN_MENU_TEXT, MAIN_MENU_BTN);
      }

      // --- Standard Menu Callbacks ---
      if (data === "cancel") {
        userState.delete(chatId);
        return editMsg(chatId, msgId, MAIN_MENU_TEXT, MAIN_MENU_BTN);
      }

      if (data === "stop_all") {
        await editMsg(chatId, msgId, "⏳ <b>Stopping running jobs &amp; clearing queue...</b>");
        return cancelAllJobs(chatId, msgId);
      }

      if (data === "add_b2") {
        userState.set(chatId, { mode: "wait_b2_key_id", promptMsgId: msgId });
        return editMsg(chatId, msgId, ADD_B2_STEP1_TEXT, [[{ text: "⬅️ Back", callback_data: "cancel" }]]);
      }

      if (data === "manage_b2") {
        if (!b2Accounts.length) await loadB2Accounts();
        const ui = getManageB2UI();
        return editMsg(chatId, msgId, ui.text, ui.buttons);
      }

      if (data.startsWith("ask_del_b2_")) {
        const idx = parseInt(data.replace("ask_del_b2_", ""), 10);
        const acc = b2Accounts[idx];
        if (!acc) return editMsg(chatId, msgId, "⚠️ Account not found.", MAIN_MENU_BTN);
        return editMsg(
          chatId,
          msgId,
          `⚠️ <b>Delete Confirmation</b>\n\n<blockquote><b>${acc.name}</b> (<code>${esc(acc.bucket)}</code>)</blockquote>\nEe B2 account ni delete cheyyala?`,
          [
            [
              { text: "✅ Yes, Delete", callback_data: `do_del_b2_${idx}`, style: "danger" },
              { text: "↩️ Cancel", callback_data: "manage_b2" },
            ],
          ]
        );
      }

      if (data.startsWith("do_del_b2_")) {
        const idx = parseInt(data.replace("do_del_b2_", ""), 10);
        if (!isNaN(idx) && b2Accounts[idx]) {
          b2Accounts.splice(idx, 1);
          b2Accounts.forEach((a, i) => (a.name = `B2_${i + 1}`));
          await saveB2Accounts();
        }
        const ui = getManageB2UI();
        return editMsg(chatId, msgId, "✅ <b>Account Deleted!</b>\n\n" + ui.text, ui.buttons);
      }

      if (data === "check_storage") {
        if (!b2Accounts.length) await loadB2Accounts();
        if (!b2Accounts.length) {
          return editMsg(chatId, msgId, "❌ No B2 accounts connected yet.", [
            [{ text: "➕ Add B2", callback_data: "add_b2", style: "success" }],
            [{ text: "⬅️ Back", callback_data: "cancel" }],
          ]);
        }
        await editMsg(chatId, msgId, "⏳ <b>Checking live B2 storage...</b>");
        const statuses = await Promise.all(b2Accounts.map(checkAccountStorage));
        const lines = statuses.map((a) => {
          if (!a.ok) return `🔴 <b>${a.name}</b>: ❌ ${esc(a.error)}`;
          const icon = a.freeGB < 1 ? "🔴" : a.freeGB < 3 ? "🟡" : "🟢";
          return `${icon} <b>${a.name}</b> (<code>${esc(a.bucket)}</code>)\n   Used: <b>${a.usedGB} GB</b> | Free: <b>${a.freeGB} GB</b>`;
        });
        return editMsg(
          chatId,
          msgId,
          `📊 <b>Live B2 Storage (${b2Accounts.length} Accounts)</b>\n\n<blockquote>${lines.join("\n\n")}</blockquote>`,
          [
            [{ text: "🔄 Refresh", callback_data: "check_storage", style: "primary" }],
            [{ text: "⬅️ Main Menu", callback_data: "cancel" }],
          ]
        );
      }

      if (data === "check_queue") {
        const activeTxt = currentJob ? `▶️ <b>Running:</b> ${esc(currentJob.movieTitle)}\n\n` : "💤 Currently idle.\n\n";
        const qList = jobQueue.length
          ? jobQueue
              .map((j, i) => `${i + 1}. ${j.directUrl ? "🔗 " : j.magnetLink ? "🧲 " : ""}${esc(j.movieTitle)}`)
              .join("\n")
          : "Queue empty.";
        return editMsg(
          chatId,
          msgId,
          `📋 <b>Upload Queue Status</b>\n\n<blockquote>${activeTxt}<b>Waiting (${jobQueue.length}):</b>\n${qList}</blockquote>`,
          [
            [{ text: "🛑 Stop Running & Clear Queue", callback_data: "stop_all", style: "danger" }],
            [
              { text: "🔄 Refresh", callback_data: "check_queue", style: "primary" },
              { text: "⬅️ Main Menu", callback_data: "cancel" },
            ],
          ]
        );
      }

      if (data === "mode_extract") {
        userState.set(chatId, { mode: "extract", filter: "dolby", promptMsgId: msgId });
        const ui = buildExtractPromptUI("dolby");
        return editMsg(chatId, msgId, ui.text, ui.buttons);
      }

      if (data === "mode_b2") {
        userState.set(chatId, { mode: "b2_wait_movie", promptMsgId: msgId });
        return editMsg(chatId, msgId, B2_PROMPT_TEXT, [[{ text: "⬅️ Back", callback_data: "cancel" }]]);
      }
      return;
    }

    // 2. NORMAL MESSAGES
    const msg = req.body.message;
    if (!msg) return;

    const chatId = msg.chat.id;
    const msgId = msg.message_id;
    const userId = String(msg.from?.id || "");
    const text = (msg.text || "").trim();

    if (ADMIN_ID && userId !== String(ADMIN_ID)) {
      return sendMsg(chatId, "❌ Access denied.");
    }

    if (text === "/start") {
      userState.delete(chatId);
      return sendMsg(chatId, MAIN_MENU_TEXT, MAIN_MENU_BTN);
    }

    if (text === "/cancel") {
      const waitMsg = await sendMsg(chatId, "⏳ <b>Stopping running jobs &amp; clearing queue...</b>");
      return cancelAllJobs(chatId, waitMsg?.result?.message_id);
    }

    if (text === "/addb2") {
      const sent = await sendMsg(chatId, ADD_B2_STEP1_TEXT, [[{ text: "⬅️ Back", callback_data: "cancel" }]]);
      userState.set(chatId, { mode: "wait_b2_key_id", promptMsgId: sent?.result?.message_id });
      return;
    }

    if (text === "/extract") {
      const ui = buildExtractPromptUI("dolby");
      const sent = await sendMsg(chatId, ui.text, ui.buttons);
      userState.set(chatId, { mode: "extract", filter: "dolby", promptMsgId: sent?.result?.message_id });
      return;
    }

    if (text === "/b2") {
      const sent = await sendMsg(chatId, B2_PROMPT_TEXT, [[{ text: "⬅️ Back", callback_data: "cancel" }]]);
      userState.set(chatId, { mode: "b2_wait_movie", promptMsgId: sent?.result?.message_id });
      return;
    }

    if (text === "/editb2") {
      if (!b2Accounts.length) await loadB2Accounts();
      if (!b2Accounts.length) {
        return sendMsg(chatId, "❌ No B2 accounts connected yet. Use /addb2 to add one.");
      }
      const buttons = b2Accounts.map((a, idx) => [
        { text: `🪣 ${a.name} (${a.bucket})`, callback_data: `eb2_b_${idx}`, style: "primary" },
      ]);
      buttons.push([{ text: "⬅️ Main Menu", callback_data: "cancel" }]);
      return sendMsg(
        chatId,
        "🎛 <b>Edit Audio on Existing B2 Movie</b>\n\nMovie e B2 bucket lo undo select chey:",
        buttons
      );
    }

    if (text === "/storage") {
      if (!b2Accounts.length) await loadB2Accounts();
      if (!b2Accounts.length) {
        return sendMsg(chatId, "❌ No B2 accounts connected yet. Use /addb2 to add one.");
      }
      const wait = await sendMsg(chatId, "⏳ <b>Checking live B2 storage...</b>");
      const statuses = await Promise.all(b2Accounts.map(checkAccountStorage));
      const lines = statuses.map((a) => {
        if (!a.ok) return `🔴 <b>${a.name}</b>: ❌ ${esc(a.error)}`;
        const icon = a.freeGB < 1 ? "🔴" : a.freeGB < 3 ? "🟡" : "🟢";
        return `${icon} <b>${a.name}</b> (<code>${esc(a.bucket)}</code>)\n   Used: <b>${a.usedGB} GB</b> | Free: <b>${a.freeGB} GB</b>`;
      });
      return editMsg(
        chatId,
        wait?.result?.message_id,
        `📊 <b>Live B2 Storage (${b2Accounts.length} Accounts)</b>\n\n<blockquote>${lines.join("\n\n")}</blockquote>`,
        [
          [{ text: "🔄 Refresh", callback_data: "check_storage", style: "primary" }],
          [{ text: "⬅️ Main Menu", callback_data: "cancel" }],
        ]
      );
    }

    if (text === "/queue") {
      const activeTxt = currentJob ? `▶️ <b>Running:</b> ${esc(currentJob.movieTitle)}\n\n` : "💤 Currently idle.\n\n";
      const qList = jobQueue.length
        ? jobQueue
            .map((j, i) => `${i + 1}. ${j.directUrl ? "🔗 " : j.magnetLink ? "🧲 " : ""}${esc(j.movieTitle)}`)
            .join("\n")
        : "Queue empty.";
      return sendMsg(
        chatId,
        `📋 <b>Upload Queue Status</b>\n\n<blockquote>${activeTxt}<b>Waiting (${jobQueue.length}):</b>\n${qList}</blockquote>`,
        [
          [{ text: "🛑 Stop Running & Clear Queue", callback_data: "stop_all", style: "danger" }],
          [
            { text: "🔄 Refresh", callback_data: "check_queue", style: "primary" },
            { text: "⬅️ Main Menu", callback_data: "cancel" },
          ],
        ]
      );
    }

    const state = userState.get(chatId);

    // --- Step-by-Step Add B2 Flow ---
    if (state?.mode === "wait_b2_key_id" && text && !text.startsWith("/")) {
      await deleteMsg(chatId, msgId);
      state.keyId = text;
      state.mode = "wait_b2_app_key";
      return updateOrSend(
        chatId,
        state,
        "➕ <b>Add New Backblaze B2 Account (Step 2/3)</b>\n\n" +
          "🟢 Key ID saved!\n" +
          "2️⃣ Ippudu nee <b>Application Key</b> pampu:",
        [[{ text: "❌ Cancel", callback_data: "cancel", style: "danger" }]]
      );
    }

    if (state?.mode === "wait_b2_app_key" && text && !text.startsWith("/")) {
      await deleteMsg(chatId, msgId);
      state.appKey = text;
      state.mode = "wait_b2_bucket";
      return updateOrSend(
        chatId,
        state,
        "➕ <b>Add New Backblaze B2 Account (Step 3/3)</b>\n\n" +
          "🟢 Key ID saved!\n" +
          "🟢 Application Key saved!\n" +
          "3️⃣ Final ga nee <b>Bucket Name</b> pampu:",
        [[{ text: "❌ Cancel", callback_data: "cancel", style: "danger" }]]
      );
    }

    if (state?.mode === "wait_b2_bucket" && text && !text.startsWith("/")) {
      await deleteMsg(chatId, msgId);
      const newAcc = {
        name: `B2_${b2Accounts.length + 1}`,
        keyId: state.keyId,
        appKey: state.appKey,
        bucket: text,
      };

      await updateOrSend(chatId, state, "⏳ <b>Verifying B2 credentials...</b>");
      const check = await checkAccountStorage(newAcc);
      if (!check.ok) {
        userState.set(chatId, { mode: "wait_b2_key_id", promptMsgId: state.promptMsgId });
        return updateOrSend(
          chatId,
          state,
          `❌ <b>Verification Failed:</b> ${esc(check.error)}\n\n` +
            "Keys &amp; Bucket name check chesi malli <b>Step 1/3 (Key ID)</b> nunchi pampu:",
          [[{ text: "⬅️ Back", callback_data: "cancel" }]]
        );
      }

      b2Accounts.push(newAcc);
      await saveB2Accounts();
      userState.delete(chatId);

      return updateOrSend(
        chatId,
        state,
        `✅ <b>${newAcc.name} Connected &amp; Saved!</b>\n\n` +
          `<blockquote>🪣 Bucket: <code>${esc(newAcc.bucket)}</code>\n` +
          `📊 Used: <b>${check.usedGB} GB</b> | Free: <b>${check.freeGB} GB</b>\n` +
          `🔒 Keys encrypted &amp; messages deleted.</blockquote>`,
        MAIN_MENU_BTN
      );
    }

    // --- Media Handling ---
    const media = msg.video || msg.document || msg.audio;
    if (media) {
      const fileName = media.file_name || "Movie.mkv";
      const fileSize = media.file_size || 0;
      const captionFirstLine = (msg.caption || "").split("\n")[0].trim();
      const movieTitle = captionFirstLine || fileName.replace(/\.[^/.]+$/, "");

      if (state?.mode === "track_select") {
        const tj = activeTrackJobs.get(state.jobId);
        if (tj && tj.status === "waiting") {
          tj.extraAudioIds.push(String(msgId));
          tj.extraAudioNames.push(formatExtraAudioDisplayName(fileName, msg.caption));
          const ui = buildTrackMenuUI(tj);
          return editMsg(chatId, tj.promptMsgId, ui.text, ui.buttons);
        }
      }

      if (!state) {
        return sendMsg(chatId, "⚠️ Mundhu option select chey:", MAIN_MENU_BTN);
      }

      if (state.mode === "extract") {
        const filterKey = state.filter || "all";
        await updateOrSend(
          chatId,
          state,
          `⏳ <b>Audio Extraction started...</b>\n<blockquote>🎬 ${esc(movieTitle)}\n🎛 Filter: <code>${EXTRACT_FILTERS[filterKey]}</code></blockquote>`,
          CANCEL_EXTRACT_BTN
        );
        const gh = await triggerWorkflow(EXTRACT_WORKFLOW, {
          chat_id: String(chatId),
          message_id: String(msgId),
          movie_title: movieTitle,
          magnet_link: "",
          direct_url: "",
          audio_filter: filterKey,
        });
        if (!gh.ok) {
          await updateOrSend(chatId, state, `❌ GitHub Trigger Failed:\n<code>${esc(gh.error)}</code>`);
        }
        userState.delete(chatId);
        return;
      }

      if (state.mode === "b2_wait_movie") {
        if (isAudioOnlyMedia(msg)) {
          return sendMsg(
            chatId,
            "❌ <b>Idi Audio file!</b>\nMundhu <b>Movie (Video)</b> file, <b>Magnet Link</b>, leda <b>Cloud/Direct Link</b> pampu. Existing B2 movie ki audio add cheyyalante <b>🎛 Edit B2 Movie Audio</b> (/editb2) vaadu."
          );
        }

        jobQueue.push({
          chatId,
          movieMsgId: msgId,
          magnetLink: "",
          directUrl: "",
          movieTitle,
          fileSize,
        });
        const pos = jobQueue.length;
        await sendMsg(
          chatId,
          `✅ <b>Added to Queue (#${pos}):</b> ${esc(movieTitle)}\n` +
            `⏳ Download ayyaka audio tracks select chese menu vastundi.`
        );
        processQueue();
        return;
      }
    }

    // --- Magnet Link Handling (Check BEFORE Direct URL so tracker http links don't clash) ---
    const rawBody = msg.text || msg.caption || "";
    const magnetInfo = extractMagnetInfo(rawBody);
    if (magnetInfo) {
      if (state?.mode === "extract") {
        const filterKey = state.filter || "all";
        await updateOrSend(
          chatId,
          state,
          `🚀 <b>Magnet Audio Extraction started...</b>\n<blockquote>🎬 ${esc(magnetInfo.title)}\n🎛 Filter: <code>${EXTRACT_FILTERS[filterKey]}</code></blockquote>`,
          CANCEL_EXTRACT_BTN
        );
        const gh = await triggerWorkflow(EXTRACT_WORKFLOW, {
          chat_id: String(chatId),
          message_id: "",
          movie_title: magnetInfo.title,
          magnet_link: magnetInfo.magnetLink,
          direct_url: "",
          audio_filter: filterKey,
        });
        if (!gh.ok) {
          await updateOrSend(chatId, state, `❌ GitHub Trigger Failed:\n<code>${esc(gh.error)}</code>`);
        }
        userState.delete(chatId);
        return;
      }

      if (state?.mode === "b2_wait_movie") {
        jobQueue.push({
          chatId,
          movieMsgId: "",
          magnetLink: magnetInfo.magnetLink,
          directUrl: "",
          movieTitle: magnetInfo.title,
          fileSize: 0,
        });
        const pos = jobQueue.length;
        await sendMsg(
          chatId,
          `✅ <b>Magnet Added to B2 Queue (#${pos}):</b>\n<blockquote>🧲 ${esc(magnetInfo.title)}</blockquote>\n` +
            `⏳ Download ayyaka audio tracks select chese menu vastundi.`
        );
        processQueue();
        return;
      }

      if (!state) {
        return sendMsg(
          chatId,
          "⚠️ Magnet link use cheyyalante mundhu <b>🎧 Extract Audio</b> (/extract) leda <b>☁️ Upload Movie to B2</b> (/b2) select chey:",
          MAIN_MENU_BTN
        );
      }
    }

    // --- Direct / Cloud / Mirror HTTP(S) Link Handling ---
    const directInfo = extractDirectUrlInfo(rawBody);
    if (directInfo) {
      if (state?.mode === "extract") {
        const filterKey = state.filter || "all";
        await updateOrSend(
          chatId,
          state,
          `⚡ <b>16x Cloud/Direct Link Extraction started...</b>\n<blockquote>🎬 ${esc(directInfo.title)}\n🎛 Filter: <code>${EXTRACT_FILTERS[filterKey]}</code></blockquote>`,
          CANCEL_EXTRACT_BTN
        );
        const gh = await triggerWorkflow(EXTRACT_WORKFLOW, {
          chat_id: String(chatId),
          message_id: "",
          movie_title: directInfo.title,
          magnet_link: "",
          direct_url: directInfo.directUrl,
          audio_filter: filterKey,
        });
        if (!gh.ok) {
          await updateOrSend(chatId, state, `❌ GitHub Trigger Failed:\n<code>${esc(gh.error)}</code>`);
        }
        userState.delete(chatId);
        return;
      }

      if (state?.mode === "b2_wait_movie") {
        jobQueue.push({
          chatId,
          movieMsgId: "",
          magnetLink: "",
          directUrl: directInfo.directUrl,
          movieTitle: directInfo.title,
          fileSize: 0,
        });
        const pos = jobQueue.length;
        await sendMsg(
          chatId,
          `✅ <b>Cloud / Direct Link Added to B2 Queue (#${pos}):</b>\n<blockquote>🔗 ${esc(directInfo.title)}</blockquote>\n` +
            `⏳ 16x Turbo download ayyaka audio tracks select chese menu vastundi.`
        );
        processQueue();
        return;
      }

      if (!state) {
        return sendMsg(
          chatId,
          "⚠️ Cloud / Direct link use cheyyalante mundhu <b>🎧 Extract Audio</b> (/extract) leda <b>☁️ Upload Movie to B2</b> (/b2) select chey:",
          MAIN_MENU_BTN
        );
      }
    }
  } catch (err) {
    console.error("Webhook Error:", err);
  }
});

app.get("/set-webhook", async (req, res) => {
  const renderUrl = process.env.RENDER_EXTERNAL_URL || req.query.url;
  if (!renderUrl) return res.status(400).send("Pass ?url=https://your-app.onrender.com");
  const webhookUrl = `${renderUrl.replace(/\/$/, "")}/webhook/${BOT_TOKEN}`;
  const tgRes = await fetch(`${TG_API}/setWebhook?url=${encodeURIComponent(webhookUrl)}`, { agent: ipv4Agent });
  res.json(await tgRes.json());
});

const PORT = process.env.PORT || 3000;
loadB2Accounts().then(() => {
  app.listen(PORT, () => console.log(`Bot listening on port ${PORT}`));
});

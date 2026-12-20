import express from "express";
import fetch from "node-fetch";
import crypto from "crypto";
import https from "https";
import dns from "dns";
import {
  S3Client,
  ListObjectsV2Command,
  CopyObjectCommand,
  DeleteObjectCommand,
} from "@aws-sdk/client-s3";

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
const TIGRIS_WORKFLOW = "upload-tigris.yml";
const TIGRIS_EDIT_AUDIO_WORKFLOW = "edit-tigris-audio.yml";
const ADMIN_ID = (process.env.ADMIN_ID || "").trim();

const B2_LIMIT_GB = 9.8;
const TIGRIS_MAX_GB = 5.0;
const TIGRIS_LIMIT_GB = 4.85;
const TIGRIS_ENDPOINT = "https://t3.storage.dev";
const BUCKET_TIMEOUT_SEC = 60;

const B2_ACCOUNTS_FILE = ".b2_accounts.enc";
const TIGRIS_ACCOUNTS_FILE = ".tigris_accounts.enc";

const TG_API = `https://api.telegram.org/bot${BOT_TOKEN}`;
const userState = new Map();
const jobQueue = [];
const activeTrackJobs = new Map();
const activeBucketJobs = new Map();
let isProcessing = false;
let currentJob = null;

let b2Accounts = [];
let b2AccountsSha = null;
let tigrisAccounts = [];
let tigrisAccountsSha = null;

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

// --- Strict Admin Lock (Only ADMIN_ID gets any response) ---
function isAdminUser(userId) {
  if (!ADMIN_ID) return false;
  return String(userId || "") === ADMIN_ID;
}

function esc(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function fmtSize(bytes = 0) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

// --- Auto-Increment Tigris Bucket Name (jj-movies-01, jj-movies-02, ...) ---
function getNextTigrisBucketName(accounts = tigrisAccounts) {
  let maxNum = 0;
  for (const acc of accounts) {
    const m = String(acc.bucket || "").trim().match(/jj-movies-(\d+)$/i);
    if (m) {
      const n = parseInt(m[1], 10);
      if (n > maxNum) maxNum = n;
    }
  }
  const nextNum = Math.max(maxNum, accounts.length) + 1;
  return `jj-movies-${String(nextNum).padStart(2, "0")}`;
}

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

// --- Load & Save Encrypted Accounts in GitHub ---
async function loadEncryptedFile(filePath) {
  try {
    const res = await fetch(
      `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/${filePath}`,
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
      const raw = Buffer.from(data.content, "base64").toString("utf8");
      return { list: decryptData(raw), sha: data.sha };
    }
    return { list: [], sha: null };
  } catch (err) {
    console.error(`Load ${filePath} Error:`, err.message);
    return { list: [], sha: null };
  }
}

async function saveEncryptedFile(filePath, list, currentSha, commitMsg) {
  const encrypted = encryptData(list);
  const body = {
    message: commitMsg,
    content: Buffer.from(encrypted, "utf8").toString("base64"),
    ...(currentSha ? { sha: currentSha } : {}),
  };
  const res = await fetch(
    `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/${filePath}`,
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
  return data.content?.sha || currentSha;
}

async function loadB2Accounts() {
  const { list, sha } = await loadEncryptedFile(B2_ACCOUNTS_FILE);
  b2Accounts = list;
  b2AccountsSha = sha;
  console.log(`Loaded ${b2Accounts.length} B2 account(s).`);
}

async function saveB2Accounts() {
  b2AccountsSha = await saveEncryptedFile(B2_ACCOUNTS_FILE, b2Accounts, b2AccountsSha, "Update encrypted B2 accounts");
}

async function loadTigrisAccounts() {
  const { list, sha } = await loadEncryptedFile(TIGRIS_ACCOUNTS_FILE);
  tigrisAccounts = list;
  tigrisAccountsSha = sha;
  console.log(`Loaded ${tigrisAccounts.length} Tigris account(s).`);
}

async function saveTigrisAccounts() {
  tigrisAccountsSha = await saveEncryptedFile(
    TIGRIS_ACCOUNTS_FILE,
    tigrisAccounts,
    tigrisAccountsSha,
    "Update encrypted Tigris accounts"
  );
}

// ================= TIGRIS S3 HELPERS =================
function createTigrisClient(acc) {
  return new S3Client({
    region: "auto",
    endpoint: acc.endpoint || TIGRIS_ENDPOINT,
    credentials: {
      accessKeyId: acc.accessKeyId,
      secretAccessKey: acc.secretAccessKey,
    },
  });
}

async function listTigrisFiles(acc) {
  try {
    const s3 = createTigrisClient(acc);
    const files = [];
    let totalBytes = 0;
    let token = undefined;

    do {
      const resp = await s3.send(
        new ListObjectsV2Command({
          Bucket: acc.bucket,
          ContinuationToken: token,
        })
      );
      for (const obj of resp.Contents || []) {
        const sizeBytes = obj.Size || 0;
        totalBytes += sizeBytes;
        files.push({
          key: obj.Key,
          sizeBytes,
          sizeGB: Number((sizeBytes / 1024 ** 3).toFixed(2)),
          isVideo: VIDEO_EXT_REGEX.test(obj.Key || ""),
        });
      }
      token = resp.IsTruncated ? resp.NextContinuationToken : undefined;
    } while (token);

    const usedGB = Number((totalBytes / 1024 ** 3).toFixed(2));
    const freeGB = Number(Math.max(0, TIGRIS_LIMIT_GB - usedGB).toFixed(2));
    const pct = Number(((usedGB / TIGRIS_MAX_GB) * 100).toFixed(1));
    return { ...acc, ok: true, files, fileCount: files.length, usedGB, freeGB, pct };
  } catch (err) {
    return { ...acc, ok: false, error: err.message || "Tigris Auth Failed" };
  }
}

function getBestFitFromStatuses(statuses, neededGB) {
  const candidates = statuses
    .filter((a) => a.ok && a.freeGB >= neededGB)
    .sort((a, b) => a.freeGB - b.freeGB);
  return candidates[0] || null;
}

async function pickBestFitTigrisAccount(neededGB) {
  if (tigrisAccounts.length === 0) await loadTigrisAccounts();
  const statuses = await Promise.all(tigrisAccounts.map(listTigrisFiles));
  return { selected: getBestFitFromStatuses(statuses, neededGB), statuses };
}

async function renameTigrisFile(acc, oldKey, newKey) {
  const s3 = createTigrisClient(acc);
  const encodedCopySource = `${acc.bucket}/${oldKey.split("/").map(encodeURIComponent).join("/")}`;
  await s3.send(
    new CopyObjectCommand({
      Bucket: acc.bucket,
      CopySource: encodedCopySource,
      Key: newKey,
    })
  );
  await s3.send(
    new DeleteObjectCommand({
      Bucket: acc.bucket,
      Key: oldKey,
    })
  );
}

async function deleteTigrisFile(acc, key) {
  const s3 = createTigrisClient(acc);
  await s3.send(
    new DeleteObjectCommand({
      Bucket: acc.bucket,
      Key: key,
    })
  );
}

function buildTigrisBucketSelectUI(bj) {
  const buttons = bj.statuses.map((a, idx) => {
    if (!a.ok) {
      return [{ text: `❌ ${a.name} (${a.bucket}) • Error`, callback_data: `pick_tgb_err_${bj.jobId}_${idx}` }];
    }
    if (a.freeGB >= bj.neededGB) {
      return [
        {
          text: `✅ ${a.name} (${a.bucket}) • ${a.usedGB}/${TIGRIS_MAX_GB} GB (${a.freeGB} GB free)`,
          callback_data: `pick_tgb_sel_${bj.jobId}_${idx}`,
          style: "success",
        },
      ];
    }
    return [
      {
        text: `🔴 ${a.name} (${a.bucket}) • Space Ledu (${a.freeGB} GB free)`,
        callback_data: `pick_tgb_full_${bj.jobId}_${idx}`,
      },
    ];
  });

  buttons.push([
    { text: "🤖 Auto Best-Fit", callback_data: `pick_tgb_auto_${bj.jobId}`, style: "primary" },
    { text: "❌ Cancel Upload", callback_data: `pick_tgb_cancel_${bj.jobId}`, style: "danger" },
  ]);

  const text =
    `🪣 <b>Select Tigris Bucket for Upload</b>\n` +
    `<blockquote>🎬 <b>${esc(bj.movieTitle)}</b>\n` +
    `📦 Exact Size: <b>${bj.neededGB} GB</b></blockquote>\n` +
    `Kindha bucket select cheyandi:\n` +
    `⏳ <i>${BUCKET_TIMEOUT_SEC} seconds lo select cheyakapothe bot automatic ga set ayye Best-Fit bucket lo upload chesthundi.</i>`;

  return { text, buttons };
}

function buildTigrisFileBrowserUI(st) {
  const PAGE_SIZE = 8;
  const q = (st.query || "").trim().toLowerCase();
  const indexed = st.files
    .map((f, idx) => ({ ...f, origIdx: idx }))
    .filter((f) => !q || f.key.toLowerCase().includes(q));

  const totalPages = Math.max(1, Math.ceil(indexed.length / PAGE_SIZE));
  const safePage = Math.max(0, Math.min(st.page || 0, totalPages - 1));
  st.page = safePage;
  const slice = indexed.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);

  const buttons = slice.map((f) => {
    const base = f.key.split("/").pop();
    const shortName = base.length > 38 ? base.slice(0, 35) + "..." : base;
    const icon = f.isVideo ? "🎬" : "📄";
    return [{ text: `${icon} ${shortName} (${fmtSize(f.sizeBytes)})`, callback_data: `tg_f_${f.origIdx}` }];
  });

  const navRow = [];
  if (safePage > 0) navRow.push({ text: "⬅️ Prev", callback_data: `tg_p_${safePage - 1}`, style: "primary" });
  if (safePage < totalPages - 1) navRow.push({ text: "Next ➡️", callback_data: `tg_p_${safePage + 1}`, style: "primary" });
  if (navRow.length) buttons.push(navRow);

  buttons.push([
    { text: "🔄 Refresh", callback_data: `tg_login_${st.accIdx}`, style: "primary" },
    { text: q ? "❌ Clear Search" : "🔍 Search", callback_data: q ? "tg_clr_search" : "tg_search" },
  ]);
  buttons.push([
    { text: "🔑 Account Info", callback_data: `tg_acc_${st.accIdx}` },
    { text: "⬅️ Main Menu", callback_data: "cancel" },
  ]);

  const alertTag = st.usedGB >= TIGRIS_LIMIT_GB ? " 🔴 FULL" : st.pct >= 80 ? " ⚠️ LOW SPACE" : " 🟢";

  let text =
    `📂 <b>Tigris Files — ${esc(st.acc.name)}</b>${alertTag}\n` +
    `<blockquote>🪣 Bucket: <code>${esc(st.acc.bucket)}</code>\n` +
    `📊 Storage: <b>${st.usedGB} / ${TIGRIS_MAX_GB} GB</b> (${st.pct}%) • Free: <b>${st.freeGB} GB</b>\n` +
    `📄 Files: <b>${st.files.length}</b> • Page ${safePage + 1}/${totalPages}</blockquote>`;

  if (q) text += `\n🔍 Search: <code>${esc(st.query)}</code> (${indexed.length} found)`;
  text += `\nRename / Audio Edit / Delete cheyadaniki file click chey:`;

  return { text, buttons };
}

function moveToTigrisNextStep(chatId, state, bucketName) {
  state.bucket = bucketName;
  state.mode = "wait_tg_next";
  return updateOrSend(
    chatId,
    state,
    "⏸ <b>Tigris lo Bucket &amp; Keys Create Cheyandi</b>\n\n" +
      `<blockquote>🪣 Bucket Name: <code>${esc(state.bucket)}</code> <i>(tap to copy)</i></blockquote>\n` +
      "Ippudu Tigris dashboard lo ee bucket create chesi, <b>Access Key ID</b> &amp; <b>Secret Key</b> generate chesukondi.\n\n" +
      "Keys ready ayyaka kindha <b>Next ➡️</b> click chey:",
    [
      [{ text: "Next ➡️ (Keys Ready)", callback_data: "tg_add_next", style: "success" }],
      [{ text: "❌ Cancel", callback_data: "cancel", style: "danger" }],
    ]
  );
}

// ================= B2 HELPERS =================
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

async function pickBestFitAccount(neededGB) {
  if (b2Accounts.length === 0) await loadB2Accounts();
  const statuses = await Promise.all(b2Accounts.map(checkAccountStorage));
  const candidates = statuses
    .filter((a) => a.ok && a.freeGB >= neededGB)
    .sort((a, b) => a.freeGB - b.freeGB);
  return { selected: candidates[0] || null, statuses };
}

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

// --- Telegram Helpers ---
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
  } catch (_) {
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

function answerCallback(callbackQueryId, text = "", showAlert = false) {
  return tgCall("answerCallbackQuery", {
    callback_query_id: callbackQueryId,
    text,
    show_alert: showAlert,
  }).catch(() => {});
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
  for (const [, bj] of activeBucketJobs) {
    if (bj.chatId === chatId) bj.status = "cancelled";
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
  const provLabel = tj.provider === "tigris" ? "Tigris" : "B2";

  let trackLines = "";
  tj.tracks.forEach((tr) => {
    const isKept = tj.keepIndices.includes(tr.index);
    const icon = isKept ? "🟢" : "🔴";
    trackLines += `${icon} <b>Track ${tr.index + 1}:</b> ${esc(tr.lang)} (${esc(tr.desc)})\n`;
  });

  let text =
    `🎧 <b>Audio Track Manager${tj.isB2Edit ? ` (${provLabel} Edit)` : ` (${provLabel})`}</b>\n` +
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
        ? { text: `🗑 Remove: ${tr.lang} (${tr.desc})`, callback_data: `ask_rm_tr_${tj.jobId}_${tr.index}` }
        : { text: `♻️ Restore: ${tr.lang} (${tr.desc})`, callback_data: `restore_tr_${tj.jobId}_${tr.index}`, style: "success" },
    ];
  });

  if (extraCount > 0) {
    buttons.push([{ text: `🗑 Clear New Audios (${extraCount})`, callback_data: `ask_clr_ext_${tj.jobId}`, style: "danger" }]);
  }

  buttons.push([
    {
      text: tj.isB2Edit ? `🚀 Confirm & Update ${provLabel}` : `🚀 Confirm & Next (${provLabel})`,
      callback_data: `confirm_tr_${tj.jobId}`,
      style: "success",
    },
    { text: "❌ Cancel Job", callback_data: `cancel_tr_${tj.jobId}`, style: "danger" },
  ]);

  return { text, buttons };
}

// --- Auto-Queue Processor (Tigris Manual Select + Timeout Auto / B2 Auto Best-Fit) ---
async function processQueue() {
  if (isProcessing || jobQueue.length === 0) return;

  isProcessing = true;
  const job = jobQueue.shift();
  currentJob = job;
  const isTigris = job.provider === "tigris";

  try {
    const baseUrl = (process.env.RENDER_EXTERNAL_URL || "").replace(/\/$/, "");
    const callbackUrl = baseUrl ? `${baseUrl}/job-done/${BOT_TOKEN}` : "";
    const jobId = crypto.randomBytes(4).toString("hex");
    const isMagnet = Boolean(job.magnetLink);
    const isDirect = Boolean(job.directUrl);
    const isRemote = isMagnet || isDirect;

    if (isTigris) {
      if (tigrisAccounts.length === 0) await loadTigrisAccounts();
      if (tigrisAccounts.length === 0) {
        await sendMsg(job.chatId, "❌ Tigris accounts emi add cheyyaledu! Mundhu <b>➕ Add Tigris</b> click chey.", MAIN_MENU_BTN);
        isProcessing = false;
        currentJob = null;
        return processQueue();
      }

      const { selected: anySpace, statuses } = await pickBestFitTigrisAccount(0.1);
      if (!anySpace) {
        const summary = statuses
          .map((a) =>
            a.ok
              ? `• <b>${a.name}</b> (${esc(a.bucket)}): ${a.usedGB}/${TIGRIS_MAX_GB} GB (${a.freeGB} GB free)`
              : `• <b>${a.name}</b>: ❌ ${esc(a.error)}`
          )
          .join("\n");
        await sendMsg(
          job.chatId,
          `🚨 <b>Tigris Storage Full Alert!</b>\n\n<blockquote>${summary}</blockquote>\n👉 Kotha Tigris account add chey (/addtigris).`
        );
        isProcessing = false;
        currentJob = null;
        return processQueue();
      }

      const gh = await triggerWorkflow(TIGRIS_WORKFLOW, {
        job_id: jobId,
        chat_id: String(job.chatId),
        movie_msg_id: job.movieMsgId ? String(job.movieMsgId) : "",
        magnet_link: job.magnetLink || "",
        direct_url: job.directUrl || "",
        movie_title: job.movieTitle,
        tigris_access_key: "SELECT",
        tigris_secret_key: "SELECT",
        tigris_bucket: "SELECT",
        bot_base_url: baseUrl,
        callback_url: callbackUrl,
      });

      if (gh.ok) {
        const srcLabel = isDirect ? "🔗 Cloud / Direct Link (16x)" : isMagnet ? "🧲 Magnet Link" : "📁 Telegram File";
        await sendMsg(
          job.chatId,
          `🚀 <b>Tigris Download Started!</b>\n` +
            `<blockquote>🎬 <b>${esc(job.movieTitle)}</b>\n` +
            `📥 Source: <b>${srcLabel}</b>\n` +
            `🪣 Bucket: <b>Manual Select</b> <i>(Remux tarvata bucket select menu vasthundi • ${BUCKET_TIMEOUT_SEC}s timeout ayithe auto best-fit)</i></blockquote>\n` +
            `⏳ Download avvagane audio tracks menu chupistha...`
        );
      } else {
        await sendMsg(job.chatId, `❌ GitHub Trigger Failed:\n<code>${esc(gh.error)}</code>`);
        isProcessing = false;
        currentJob = null;
        return processQueue();
      }
      return;
    }

    // --- Backblaze B2 Queue Flow ---
    if (b2Accounts.length === 0) await loadB2Accounts();
    if (b2Accounts.length === 0) {
      await sendMsg(job.chatId, "❌ B2 accounts emi add cheyyaledu! Mundhu <b>➕ Add B2</b> click chey.", MAIN_MENU_BTN);
      isProcessing = false;
      currentJob = null;
      return processQueue();
    }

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
        `🚨 <b>B2 Storage Full Alert!</b>\n\n🎬 Movie: <b>${esc(job.movieTitle)}</b>\n<blockquote>${summary}</blockquote>\n👉 Kotha B2 account add chey (/addb2).`
      );
      isProcessing = false;
      currentJob = null;
      return processQueue();
    }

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
      const routeInfo = isRemote
        ? `📥 Source: <b>${isDirect ? "🔗 Cloud / Direct Link" : "🧲 Magnet Link"}</b>\n☁️ B2: <b>Auto Best-Fit (10 GB)</b>`
        : `📥 Source: <b>📁 Telegram File</b>\n☁️ B2: <b>${selected.name}</b> (<code>${esc(selected.bucket)}</code>)\n📊 Storage: <b>${selected.usedGB}/10 GB</b> • <b>${selected.freeGB} GB free</b>`;
      await sendMsg(
        job.chatId,
        `🚀 <b>Auto-Routed to B2 &amp; Downloading!</b>\n<blockquote>🎬 <b>${esc(job.movieTitle)}</b>\n${routeInfo}</blockquote>\n⏳ Download avvagane audio tracks menu chupistha...`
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
  "🎬 <b>JJ Audio • Tigris &amp; B2 Admin Bot</b>\n" +
  "<blockquote>⚡ Fast Audio Extractor • Tigris S3 Manager (5 GB) • Smart B2 (10 GB)</blockquote>\n" +
  "Kindha unna option select chey:";

const MAIN_MENU_BTN = [
  [{ text: "🎧 Extract Audio (File / Magnet / Link)", callback_data: "mode_extract", style: "primary" }],
  [
    { text: "⚡ Upload to Tigris", callback_data: "mode_tigris_up", style: "success" },
    { text: "🔐 Tigris Login & Files", callback_data: "tigris_accounts", style: "primary" },
  ],
  [
    { text: "📊 Tigris Storage", callback_data: "tigris_storage" },
    { text: "➕ Add Tigris", callback_data: "add_tigris", style: "success" },
  ],
  [
    { text: "☁️ Upload to B2", callback_data: "mode_b2" },
    { text: "🎛 Edit B2 Audio", callback_data: "mode_edit_b2" },
  ],
  [
    { text: "📊 B2 Storage", callback_data: "check_storage" },
    { text: "📋 Queue Status", callback_data: "check_queue" },
  ],
  [
    { text: "➕ Add B2", callback_data: "add_b2" },
    { text: "🗑 Manage B2", callback_data: "manage_b2", style: "danger" },
  ],
];

const CANCEL_EXTRACT_BTN = [[{ text: "🛑 Cancel Extract", callback_data: "cancel_extract", style: "danger" }]];

const TIGRIS_UPLOAD_PROMPT =
  "⚡ <b>Tigris Upload Mode ON!</b>\n" +
  "<blockquote>📁 <b>Movie File</b> (up to 4 GB)\n" +
  "🧲 <b>Magnet Link</b>\n" +
  "🔗 <b>All Cloud / Direct Links</b> (R2, Instant, Pixeldrain, Gofile, GDrive, GDFlix, etc.)</blockquote>\n" +
  `<i>Audio remux ayyaka Tigris bucket select cheskune menu vasthundi — ${BUCKET_TIMEOUT_SEC}s lo select cheyakapothe bot automatic ga set ayye bucket lo upload chesthundi!</i>`;

const B2_PROMPT_TEXT =
  "☁️ <b>Smart B2 Upload Mode ON! (10 GB Fill-First)</b>\n" +
  "<blockquote>📁 <b>Movie File</b> (up to 4 GB)\n" +
  "🧲 <b>Magnet Link</b>\n" +
  "🔗 <b>All Cloud / Direct Links</b></blockquote>\n" +
  "<i>Download ayyaka movie lo unna audio tracks anni chupistha!</i>";

const ADD_TIGRIS_STEP1_TEXT =
  "➕ <b>Add New Tigris Account (Step 1/5)</b>\n\n" +
  "1️⃣ Mundhu mee Tigris <b>Email</b> pampu:\n" +
  "<i>(Security kosam prathi message auto-delete ayyi encrypted ga save avuthundi)</i>";

const ADD_B2_STEP1_TEXT =
  "➕ <b>Add New Backblaze B2 Account (Step 1/3)</b>\n\n" +
  "1️⃣ Mundhu nee <b>Key ID</b> pampu:\n" +
  "<i>(Auto-delete avuthundi &amp; encrypted ga save avuthundi)</i>";

function getManageB2UI() {
  if (!b2Accounts.length) {
    return {
      text: "📭 <b>No B2 Accounts Connected.</b>",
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

function getTigrisAccountsUI() {
  if (!tigrisAccounts.length) {
    return {
      text: "📭 <b>Inka ye Tigris account add cheyaledu.</b>\n\nStart cheyadaniki <b>➕ Add Tigris</b> click chey.",
      buttons: [
        [{ text: "➕ Add Tigris", callback_data: "add_tigris", style: "success" }],
        [{ text: "⬅️ Main Menu", callback_data: "cancel" }],
      ],
    };
  }
  const buttons = tigrisAccounts.map((a, idx) => [
    { text: `🪣 ${a.name} • ${a.bucket}`, callback_data: `tg_acc_${idx}`, style: "primary" },
  ]);
  buttons.push([
    { text: "➕ Add Tigris", callback_data: "add_tigris", style: "success" },
    { text: "📊 Live Storage", callback_data: "tigris_storage" },
  ]);
  buttons.push([{ text: "⬅️ Main Menu", callback_data: "cancel" }]);
  return {
    text: `🔐 <b>Saved Tigris Accounts (${tigrisAccounts.length})</b>\n\nLogin chesi files edit/delete cheyadaniki account select chey:`,
    buttons,
  };
}

function getTigrisAccountPanelUI(acc, idx) {
  return {
    text:
      `🪣 <b>${esc(acc.name)}</b>\n` +
      `<blockquote>📦 Bucket: <code>${esc(acc.bucket)}</code>\n` +
      `📧 Email: <code>${esc(acc.email || "Not set")}</code></blockquote>\n` +
      `Files chudadaniki <b>🔓 Login &amp; Open Files</b> click chey:`,
    buttons: [
      [{ text: "🔓 Login & Open Files", callback_data: `tg_login_${idx}`, style: "success" }],
      [
        { text: "🔑 View Email / Pass / Keys", callback_data: `tg_creds_${idx}` },
        { text: "🗑 Delete Account", callback_data: `ask_del_tg_${idx}`, style: "danger" },
      ],
      [
        { text: "⬅️ All Accounts", callback_data: "tigris_accounts" },
        { text: "🏠 Main Menu", callback_data: "cancel" },
      ],
    ],
  };
}

async function renderTigrisStorage(chatId, msgId = null) {
  if (!tigrisAccounts.length) await loadTigrisAccounts();
  if (!tigrisAccounts.length) {
    const btns = [
      [{ text: "➕ Add Tigris", callback_data: "add_tigris", style: "success" }],
      [{ text: "⬅️ Back", callback_data: "cancel" }],
    ];
    return msgId
      ? editMsg(chatId, msgId, "❌ No Tigris accounts added yet.", btns)
      : sendMsg(chatId, "❌ No Tigris accounts added yet.", btns);
  }
  let targetMsgId = msgId;
  if (targetMsgId) {
    await editMsg(chatId, targetMsgId, "⏳ <b>Checking live Tigris storage...</b>");
  } else {
    const wait = await sendMsg(chatId, "⏳ <b>Checking live Tigris storage...</b>");
    targetMsgId = wait?.result?.message_id;
  }

  const statuses = await Promise.all(tigrisAccounts.map(listTigrisFiles));
  let totalUsed = 0;
  const alerts = [];
  const lines = statuses.map((a) => {
    if (!a.ok) return `🔴 <b>${a.name}</b>: ❌ ${esc(a.error)}`;
    totalUsed += a.usedGB;
    const icon = a.usedGB >= TIGRIS_LIMIT_GB ? "🔴" : a.pct >= 80 ? "🟡" : "🟢";
    if (a.usedGB >= TIGRIS_LIMIT_GB) alerts.push(`• ${a.name} FULL (${a.usedGB}/${TIGRIS_MAX_GB} GB)`);
    else if (a.pct >= 80) alerts.push(`• ${a.name} ${a.pct}% used (${a.freeGB} GB free)`);
    return `${icon} <b>${a.name}</b> (<code>${esc(a.bucket)}</code>)\n   Used: <b>${a.usedGB}/${TIGRIS_MAX_GB} GB</b> | Free: <b>${a.freeGB} GB</b> (${a.fileCount} files)`;
  });
  const totalCap = tigrisAccounts.length * TIGRIS_MAX_GB;
  let out = `📊 <b>Live Tigris Storage (${tigrisAccounts.length} Accounts)</b>\n\n<blockquote>${lines.join("\n\n")}</blockquote>\n<b>Total:</b> ${totalUsed.toFixed(2)} / ${totalCap} GB`;
  if (alerts.length) out += `\n\n🚨 <b>Limit Alerts:</b>\n${alerts.join("\n")}`;

  return editMsg(chatId, targetMsgId, out, [
    [
      { text: "🔄 Refresh", callback_data: "tigris_storage", style: "primary" },
      { text: "🔐 Accounts", callback_data: "tigris_accounts" },
    ],
    [{ text: "⬅️ Main Menu", callback_data: "cancel" }],
  ]);
}

// ================= ROUTES =================
app.get("/", (req, res) => {
  res.json({
    status: "ok",
    tigrisAccounts: tigrisAccounts.length,
    b2Accounts: b2Accounts.length,
    queued: jobQueue.length,
    active: isProcessing,
  });
});

app.post(`/pick-b2-bucket/${BOT_TOKEN}`, async (req, res) => {
  try {
    const neededGB = Number(req.body?.needed_gb || 0);
    const { selected, statuses } = await pickBestFitAccount(neededGB);
    if (!selected) {
      const summary = statuses.map((a) =>
        a.ok ? `${a.name} (${a.bucket}): ${a.usedGB}/10 GB (${a.freeGB} GB free)` : `${a.name}: ${a.error}`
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
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// --- Tigris Interactive Bucket Select + Timeout Auto Fallback ---
app.post(`/tigris-bucket-select/${BOT_TOKEN}`, async (req, res) => {
  try {
    const { job_id, chat_id, movie_title, needed_gb } = req.body;
    const neededGB = Number(needed_gb || 0);
    if (tigrisAccounts.length === 0) await loadTigrisAccounts();
    const statuses = await Promise.all(tigrisAccounts.map(listTigrisFiles));
    const best = getBestFitFromStatuses(statuses, neededGB);

    if (!best) {
      const summary = statuses.map((a) =>
        a.ok
          ? `${a.name} (${a.bucket}): ${a.usedGB}/${TIGRIS_MAX_GB} GB (${a.freeGB} GB free)`
          : `${a.name}: ${a.error}`
      );
      return res.json({ ok: false, full: true, summary });
    }

    const bj = {
      jobId: job_id,
      chatId: Number(chat_id),
      movieTitle: movie_title,
      neededGB,
      statuses,
      status: "waiting",
      mode: null,
      selected: null,
      promptMsgId: null,
    };

    const ui = buildTigrisBucketSelectUI(bj);
    const sent = await sendMsg(bj.chatId, ui.text, ui.buttons);
    bj.promptMsgId = sent?.result?.message_id;
    activeBucketJobs.set(job_id, bj);
    return res.json({ ok: true });
  } catch (err) {
    console.error("Tigris Bucket Select Error:", err);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.get(`/tigris-bucket-decision/${BOT_TOKEN}/:jobId`, async (req, res) => {
  const jobId = req.params.jobId;
  const bj = activeBucketJobs.get(jobId);
  if (!bj) return res.json({ status: "cancelled" });

  if (bj.status === "selected" && bj.selected) {
    const a = bj.selected;
    return res.json({
      status: "selected",
      mode: bj.mode || "manual",
      name: a.name,
      bucket: a.bucket,
      keyId: a.accessKeyId,
      appKey: a.secretAccessKey,
      usedGB: a.usedGB,
      freeGB: a.freeGB,
    });
  }

  if (bj.status === "cancelled") {
    return res.json({ status: "cancelled" });
  }

  // Timeout reached -> Auto pick Best-Fit bucket
  if (req.query.timeout === "1") {
    const best = getBestFitFromStatuses(bj.statuses, bj.neededGB);
    if (!best) {
      bj.status = "cancelled";
      return res.json({ status: "full" });
    }
    bj.status = "selected";
    bj.mode = "timeout_auto";
    bj.selected = best;
    if (bj.promptMsgId) {
      await editMsg(
        bj.chatId,
        bj.promptMsgId,
        `⏱ <b>Selection Timed Out (${BUCKET_TIMEOUT_SEC}s)!</b>\n` +
          `<blockquote>🤖 Bot automatic ga set ayye bucket pick chesindi:\n` +
          `🪣 <b>${esc(best.name)}</b> (<code>${esc(best.bucket)}</code>)\n` +
          `📊 ${best.usedGB}/${TIGRIS_MAX_GB} GB used • ${best.freeGB} GB free</blockquote>\n` +
          `🚀 Upload start avuthundi...`
      ).catch(() => {});
    }
    setTimeout(() => activeBucketJobs.delete(jobId), 30000);
    return res.json({
      status: "selected",
      mode: "timeout_auto",
      name: best.name,
      bucket: best.bucket,
      keyId: best.accessKeyId,
      appKey: best.secretAccessKey,
      usedGB: best.usedGB,
      freeGB: best.freeGB,
    });
  }

  return res.json({ status: "waiting" });
});

app.post(`/track-select/${BOT_TOKEN}`, async (req, res) => {
  try {
    const { job_id, chat_id, movie_title, tracks, is_b2_edit, storage_type } = req.body;
    const tj = {
      jobId: job_id,
      chatId: Number(chat_id),
      movieTitle: movie_title,
      tracks: tracks || [],
      keepIndices: (tracks || []).map((t) => t.index),
      extraAudioIds: [],
      extraAudioNames: [],
      isB2Edit: Boolean(is_b2_edit),
      provider: storage_type === "tigris" ? "tigris" : "b2",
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

// ================= TELEGRAM WEBHOOK =================
app.post(`/webhook/${BOT_TOKEN}`, async (req, res) => {
  res.sendStatus(200);

  try {
    // 1. INLINE BUTTON CLICKS
    if (req.body.callback_query) {
      const cb = req.body.callback_query;
      const chatId = cb.message.chat.id;
      const msgId = cb.message.message_id;
      const userId = cb.from?.id;
      const data = cb.data;

      // Strict silent ignore for non-admin users
      if (!isAdminUser(userId)) return;

      if (data.startsWith("confirm_tr_")) {
        const jobId = data.replace("confirm_tr_", "");
        const tj = activeTrackJobs.get(jobId);
        if (tj && tj.keepIndices.length === 0 && tj.extraAudioIds.length === 0) {
          return answerCallback(cb.id, "⚠️ At least 1 audio track select chey!", true);
        }
      }

      if (data.startsWith("pick_tgb_full_")) {
        return answerCallback(cb.id, "⚠️ Ee bucket lo saripada space ledu! Vere green bucket select chey.", true);
      }

      if (data.startsWith("pick_tgb_err_")) {
        return answerCallback(cb.id, "❌ Ee bucket connection fail ayyindi. Vere bucket select chey.", true);
      }

      await answerCallback(cb.id);

      // --- Tigris Bucket Selection Callbacks ---
      if (data.startsWith("pick_tgb_sel_")) {
        const [, , , jobId, idxStr] = data.split("_");
        const idx = parseInt(idxStr, 10);
        const bj = activeBucketJobs.get(jobId);
        if (!bj || bj.status !== "waiting") {
          return editMsg(chatId, msgId, "⚠️ Bucket selection already completed or expired.");
        }
        const chosen = bj.statuses[idx];
        if (!chosen || !chosen.ok || chosen.freeGB < bj.neededGB) {
          return sendMsg(chatId, "⚠️ Selected bucket lo space ledu.");
        }
        bj.status = "selected";
        bj.mode = "manual";
        bj.selected = chosen;
        setTimeout(() => activeBucketJobs.delete(jobId), 30000);
        return editMsg(
          chatId,
          msgId,
          `✅ <b>Bucket Selected!</b>\n` +
            `<blockquote>🎬 <b>${esc(bj.movieTitle)}</b> (${bj.neededGB} GB)\n` +
            `🪣 <b>${esc(chosen.name)}</b> (<code>${esc(chosen.bucket)}</code>)\n` +
            `📊 ${chosen.usedGB}/${TIGRIS_MAX_GB} GB used • ${chosen.freeGB} GB free</blockquote>\n` +
            `🚀 Tigris upload start avuthundi...`
        );
      }

      if (data.startsWith("pick_tgb_auto_")) {
        const jobId = data.replace("pick_tgb_auto_", "");
        const bj = activeBucketJobs.get(jobId);
        if (!bj || bj.status !== "waiting") {
          return editMsg(chatId, msgId, "⚠️ Bucket selection already completed or expired.");
        }
        const best = getBestFitFromStatuses(bj.statuses, bj.neededGB);
        if (!best) {
          bj.status = "cancelled";
          return editMsg(chatId, msgId, "🚨 Saripada space unna bucket ledu.");
        }
        bj.status = "selected";
        bj.mode = "auto";
        bj.selected = best;
        setTimeout(() => activeBucketJobs.delete(jobId), 30000);
        return editMsg(
          chatId,
          msgId,
          `🤖 <b>Auto Best-Fit Selected!</b>\n` +
            `<blockquote>🎬 <b>${esc(bj.movieTitle)}</b> (${bj.neededGB} GB)\n` +
            `🪣 <b>${esc(best.name)}</b> (<code>${esc(best.bucket)}</code>)\n` +
            `📊 ${best.usedGB}/${TIGRIS_MAX_GB} GB used • ${best.freeGB} GB free</blockquote>\n` +
            `🚀 Tigris upload start avuthundi...`
        );
      }

      if (data.startsWith("pick_tgb_cancel_")) {
        const jobId = data.replace("pick_tgb_cancel_", "");
        const bj = activeBucketJobs.get(jobId);
        if (bj) bj.status = "cancelled";
        setTimeout(() => activeBucketJobs.delete(jobId), 30000);
        return editMsg(chatId, msgId, "🛑 <b>Tigris Upload Cancelled!</b>\n\n" + MAIN_MENU_TEXT, MAIN_MENU_BTN);
      }

      // --- Tigris Accounts, Add Flow (Auto-Numbered Bucket + Next Button), Login, Browse, Rename, Edit Audio, Delete ---
      if (data === "tigris_accounts") {
        if (!tigrisAccounts.length) await loadTigrisAccounts();
        const ui = getTigrisAccountsUI();
        return editMsg(chatId, msgId, ui.text, ui.buttons);
      }

      if (data === "add_tigris") {
        if (!tigrisAccounts.length) await loadTigrisAccounts();
        userState.set(chatId, { mode: "wait_tg_email", promptMsgId: msgId });
        return editMsg(chatId, msgId, ADD_TIGRIS_STEP1_TEXT, [[{ text: "⬅️ Back", callback_data: "cancel" }]]);
      }

      if (data === "tg_use_next_bucket") {
        const st = userState.get(chatId);
        if (!st || st.mode !== "wait_tg_bucket") {
          return editMsg(chatId, msgId, "⚠️ Session expired. Malli <b>➕ Add Tigris</b> click chey.", MAIN_MENU_BTN);
        }
        const bucketName = st.suggestedBucket || getNextTigrisBucketName(tigrisAccounts);
        return moveToTigrisNextStep(chatId, st, bucketName);
      }

      if (data === "tg_add_next") {
        const st = userState.get(chatId);
        if (!st || st.mode !== "wait_tg_next") {
          return editMsg(chatId, msgId, "⚠️ Session expired. Malli <b>➕ Add Tigris</b> click chey.", MAIN_MENU_BTN);
        }
        st.mode = "wait_tg_ak";
        return editMsg(
          chatId,
          msgId,
          "➕ <b>Add New Tigris Account (Step 4/5)</b>\n\n" +
            `🟢 Email, Password &amp; Bucket (<code>${esc(st.bucket)}</code>) saved!\n` +
            "4️⃣ Ippudu Tigris nunchi copy chesina <b>Access Key ID</b> (<code>tid_...</code>) direct ga ikkade paste chey:",
          [[{ text: "❌ Cancel", callback_data: "cancel", style: "danger" }]]
        );
      }

      if (data === "mode_tigris_up") {
        userState.set(chatId, { mode: "tigris_wait_movie", promptMsgId: msgId });
        return editMsg(chatId, msgId, TIGRIS_UPLOAD_PROMPT, [[{ text: "⬅️ Back", callback_data: "cancel" }]]);
      }

      if (data === "tigris_storage") {
        return renderTigrisStorage(chatId, msgId);
      }

      if (data.startsWith("tg_acc_")) {
        const idx = parseInt(data.replace("tg_acc_", ""), 10);
        const acc = tigrisAccounts[idx];
        if (!acc) return editMsg(chatId, msgId, "⚠️ Account not found.", MAIN_MENU_BTN);
        const ui = getTigrisAccountPanelUI(acc, idx);
        return editMsg(chatId, msgId, ui.text, ui.buttons);
      }

      if (data.startsWith("tg_creds_")) {
        const idx = parseInt(data.replace("tg_creds_", ""), 10);
        const acc = tigrisAccounts[idx];
        if (!acc) return;
        const sent = await sendMsg(
          chatId,
          `🔑 <b>${esc(acc.name)} Saved Credentials</b> <i>(30s lo auto-delete avuthundi)</i>\n\n` +
            `<blockquote>📧 <b>Email:</b> <code>${esc(acc.email || "-")}</code>\n` +
            `🔒 <b>Password:</b> <code>${esc(acc.password || "-")}</code>\n` +
            `🪣 <b>Bucket:</b> <code>${esc(acc.bucket)}</code>\n` +
            `🆔 <b>Access Key:</b> <code>${esc(acc.accessKeyId)}</code>\n` +
            `🗝 <b>Secret Key:</b> <code>${esc(acc.secretAccessKey)}</code></blockquote>`
        );
        if (sent?.result?.message_id) {
          setTimeout(() => deleteMsg(chatId, sent.result.message_id), 30000);
        }
        return;
      }

      if (data.startsWith("ask_del_tg_")) {
        const idx = parseInt(data.replace("ask_del_tg_", ""), 10);
        const acc = tigrisAccounts[idx];
        if (!acc) return editMsg(chatId, msgId, "⚠️ Account not found.", MAIN_MENU_BTN);
        return editMsg(
          chatId,
          msgId,
          `⚠️ <b>Remove Account?</b>\n\n<blockquote><b>${esc(acc.name)}</b> (<code>${esc(acc.bucket)}</code>)</blockquote>\nBot nundi ee Tigris account remove cheyala? (Tigris files safe ga ne untayi)`,
          [
            [
              { text: "✅ Yes, Remove", callback_data: `do_del_tg_${idx}`, style: "danger" },
              { text: "↩️ Cancel", callback_data: `tg_acc_${idx}` },
            ],
          ]
        );
      }

      if (data.startsWith("do_del_tg_")) {
        const idx = parseInt(data.replace("do_del_tg_", ""), 10);
        if (!isNaN(idx) && tigrisAccounts[idx]) {
          tigrisAccounts.splice(idx, 1);
          tigrisAccounts.forEach((a, i) => (a.name = `Tigris_${i + 1}`));
          await saveTigrisAccounts();
        }
        const ui = getTigrisAccountsUI();
        return editMsg(chatId, msgId, "✅ <b>Tigris Account Removed!</b>\n\n" + ui.text, ui.buttons);
      }

      if (data.startsWith("tg_login_")) {
        const idx = parseInt(data.replace("tg_login_", ""), 10);
        const acc = tigrisAccounts[idx];
        if (!acc) return editMsg(chatId, msgId, "⚠️ Account not found.", MAIN_MENU_BTN);

        await editMsg(chatId, msgId, `⏳ <b>Logging into ${esc(acc.name)} (${esc(acc.bucket)})...</b>`);
        const resList = await listTigrisFiles(acc);
        if (!resList.ok) {
          return editMsg(chatId, msgId, `❌ <b>Login Failed:</b> <code>${esc(resList.error)}</code>`, [
            [{ text: "⬅️ Back", callback_data: `tg_acc_${idx}` }],
          ]);
        }

        const st = {
          mode: "tigris_browse",
          accIdx: idx,
          acc,
          files: resList.files,
          usedGB: resList.usedGB,
          freeGB: resList.freeGB,
          pct: resList.pct,
          page: 0,
          query: "",
          promptMsgId: msgId,
        };
        userState.set(chatId, st);
        const ui = buildTigrisFileBrowserUI(st);
        return editMsg(chatId, msgId, ui.text, ui.buttons);
      }

      if (data.startsWith("tg_p_")) {
        const page = parseInt(data.replace("tg_p_", ""), 10);
        const st = userState.get(chatId);
        if (!st || !st.files) return editMsg(chatId, msgId, "⚠️ Session expired. Malli Login click chey.", MAIN_MENU_BTN);
        st.mode = "tigris_browse";
        st.page = page;
        const ui = buildTigrisFileBrowserUI(st);
        return editMsg(chatId, msgId, ui.text, ui.buttons);
      }

      if (data === "tg_search") {
        const st = userState.get(chatId);
        if (!st || !st.files) return editMsg(chatId, msgId, "⚠️ Session expired.", MAIN_MENU_BTN);
        st.mode = "tigris_wait_search";
        return editMsg(
          chatId,
          msgId,
          `🔍 <b>Search in ${esc(st.acc.name)}</b>\n\nMovie / file name type chesi pampu:`,
          [[{ text: "↩️ Cancel", callback_data: `tg_p_${st.page || 0}` }]]
        );
      }

      if (data === "tg_clr_search") {
        const st = userState.get(chatId);
        if (!st || !st.files) return editMsg(chatId, msgId, "⚠️ Session expired.", MAIN_MENU_BTN);
        st.query = "";
        st.page = 0;
        st.mode = "tigris_browse";
        const ui = buildTigrisFileBrowserUI(st);
        return editMsg(chatId, msgId, ui.text, ui.buttons);
      }

      if (data.startsWith("tg_f_")) {
        const fileIdx = parseInt(data.replace("tg_f_", ""), 10);
        const st = userState.get(chatId);
        if (!st || !st.files?.[fileIdx]) return editMsg(chatId, msgId, "⚠️ Session expired. Refresh chey.", MAIN_MENU_BTN);

        const f = st.files[fileIdx];
        const btns = [
          [
            { text: "✏️ Rename File", callback_data: `tg_ren_${fileIdx}`, style: "primary" },
            ...(f.isVideo ? [{ text: "🎛 Edit Audio", callback_data: `tg_aud_${fileIdx}`, style: "success" }] : []),
          ],
          [
            { text: "🗑 Delete File", callback_data: `tg_ask_del_${fileIdx}`, style: "danger" },
            { text: "⬅️ Back to Files", callback_data: `tg_p_${st.page || 0}` },
          ],
        ];
        return editMsg(
          chatId,
          msgId,
          `🎬 <b>File Details (${esc(st.acc.name)})</b>\n\n` +
            `<blockquote>📄 <b>Name:</b> <code>${esc(f.key)}</code>\n` +
            `📦 <b>Size:</b> ${fmtSize(f.sizeBytes)}\n` +
            `🪣 <b>Bucket:</b> <code>${esc(st.acc.bucket)}</code></blockquote>`,
          btns
        );
      }

      if (data.startsWith("tg_ren_")) {
        const fileIdx = parseInt(data.replace("tg_ren_", ""), 10);
        const st = userState.get(chatId);
        if (!st || !st.files?.[fileIdx]) return editMsg(chatId, msgId, "⚠️ Session expired.", MAIN_MENU_BTN);
        st.mode = "tigris_wait_rename";
        st.targetFileIdx = fileIdx;
        const oldKey = st.files[fileIdx].key;
        return editMsg(
          chatId,
          msgId,
          `✏️ <b>Rename Tigris File</b>\n\nCurrent Name:\n<code>${esc(oldKey)}</code>\n\nKotha full file name pampu (e.g. <code>.mkv</code>):`,
          [[{ text: "↩️ Cancel", callback_data: `tg_f_${fileIdx}` }]]
        );
      }

      if (data.startsWith("tg_ask_del_")) {
        const fileIdx = parseInt(data.replace("tg_ask_del_", ""), 10);
        const st = userState.get(chatId);
        if (!st || !st.files?.[fileIdx]) return editMsg(chatId, msgId, "⚠️ Session expired.", MAIN_MENU_BTN);
        const f = st.files[fileIdx];
        return editMsg(
          chatId,
          msgId,
          `⚠️ <b>Permanent Delete Confirmation</b>\n\n<blockquote>📄 <code>${esc(f.key)}</code>\n📦 Size: ${fmtSize(f.sizeBytes)}</blockquote>\nTigris nundi permanent ga delete cheyala?`,
          [
            [
              { text: "🔥 Yes, Delete", callback_data: `tg_do_del_${fileIdx}`, style: "danger" },
              { text: "↩️ Cancel", callback_data: `tg_f_${fileIdx}` },
            ],
          ]
        );
      }

      if (data.startsWith("tg_do_del_")) {
        const fileIdx = parseInt(data.replace("tg_do_del_", ""), 10);
        const st = userState.get(chatId);
        if (!st || !st.files?.[fileIdx]) return editMsg(chatId, msgId, "⚠️ Session expired.", MAIN_MENU_BTN);
        const f = st.files[fileIdx];
        await editMsg(chatId, msgId, `⏳ <b>Deleting</b> <code>${esc(f.key)}</code>...`);
        try {
          await deleteTigrisFile(st.acc, f.key);
          const refreshed = await listTigrisFiles(st.acc);
          if (refreshed.ok) {
            st.files = refreshed.files;
            st.usedGB = refreshed.usedGB;
            st.freeGB = refreshed.freeGB;
            st.pct = refreshed.pct;
          }
          st.mode = "tigris_browse";
          const ui = buildTigrisFileBrowserUI(st);
          return editMsg(chatId, msgId, `✅ <b>Deleted!</b>\n\n` + ui.text, ui.buttons);
        } catch (err) {
          return editMsg(chatId, msgId, `❌ <b>Delete Failed:</b> <code>${esc(err.message)}</code>`, [
            [{ text: "⬅️ Back", callback_data: `tg_p_${st.page || 0}` }],
          ]);
        }
      }

      if (data.startsWith("tg_aud_")) {
        const fileIdx = parseInt(data.replace("tg_aud_", ""), 10);
        const st = userState.get(chatId);
        if (!st || !st.files?.[fileIdx]) return editMsg(chatId, msgId, "⚠️ Session expired.", MAIN_MENU_BTN);
        const f = st.files[fileIdx];
        const acc = st.acc;
        const baseUrl = (process.env.RENDER_EXTERNAL_URL || "").replace(/\/$/, "");
        const jobId = crypto.randomBytes(4).toString("hex");

        await editMsg(
          chatId,
          msgId,
          `🚀 <b>Starting Tigris Movie Audio Editor...</b>\n` +
            `<blockquote>🎬 <b>${esc(f.key)}</b> (${fmtSize(f.sizeBytes)})\n` +
            `🪣 Bucket: <code>${esc(acc.bucket)}</code></blockquote>\n` +
            `⏳ Tigris nunchi download chesi existing audios scan chestunna...`
        );

        const gh = await triggerWorkflow(TIGRIS_EDIT_AUDIO_WORKFLOW, {
          job_id: jobId,
          chat_id: String(chatId),
          tigris_file_name: f.key,
          tigris_access_key: acc.accessKeyId,
          tigris_secret_key: acc.secretAccessKey,
          tigris_bucket: acc.bucket,
          bot_base_url: baseUrl,
        });

        userState.delete(chatId);
        if (!gh.ok) {
          return editMsg(chatId, msgId, `❌ GitHub Trigger Failed:\n<code>${esc(gh.error)}</code>`, MAIN_MENU_BTN);
        }
        return;
      }

      // --- Select Audio Filter in Extract Mode ---
      if (data.startsWith("set_ext_f_")) {
        const filterKey = data.replace("set_ext_f_", "");
        const validKey = EXTRACT_FILTERS[filterKey] ? filterKey : "all";
        userState.set(chatId, { mode: "extract", filter: validKey, promptMsgId: msgId });
        const ui = buildExtractPromptUI(validKey);
        return editMsg(chatId, msgId, ui.text, ui.buttons);
      }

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
        return editMsg(chatId, msgId, "🎛 <b>Edit Audio on Existing B2 Movie</b>\n\nMovie e B2 bucket lo undo select chey:", buttons);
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

        userState.set(chatId, { mode: "edit_b2_pick_movie", acc, files: resList.files, page: 0, promptMsgId: msgId });
        const ui = buildB2MovieListUI(acc, resList.files, 0);
        return editMsg(chatId, msgId, ui.text, ui.buttons);
      }

      if (data.startsWith("eb2_p_")) {
        const page = parseInt(data.replace("eb2_p_", ""), 10);
        const st = userState.get(chatId);
        if (!st || st.mode !== "edit_b2_pick_movie") return editMsg(chatId, msgId, "⚠️ Session expired.", MAIN_MENU_BTN);
        st.page = page;
        const ui = buildB2MovieListUI(st.acc, st.files, page);
        return editMsg(chatId, msgId, ui.text, ui.buttons);
      }

      if (data.startsWith("eb2_m_")) {
        const fileIdx = parseInt(data.replace("eb2_m_", ""), 10);
        const st = userState.get(chatId);
        if (!st || st.mode !== "edit_b2_pick_movie" || !st.files?.[fileIdx]) {
          return editMsg(chatId, msgId, "⚠️ Session expired.", MAIN_MENU_BTN);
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
        const nextNote =
          tj.provider === "tigris" && !tj.isB2Edit
            ? "⚙️ Remuxing started... ayyaka Tigris bucket select menu vasthundi."
            : `⚙️ Remuxing, Filename update &amp; ${tj.provider === "tigris" ? "Tigris" : "B2"} upload started...`;
        return editMsg(
          chatId,
          msgId,
          `✅ <b>Confirmed!</b>\n` +
            `<blockquote>🎬 <b>${esc(tj.movieTitle)}</b>\n` +
            `🎧 Kept Original: <b>${tj.keepIndices.length}</b> • Added New: <b>${tj.extraAudioIds.length}</b></blockquote>\n` +
            nextNote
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
        const activeTxt = currentJob
          ? `▶️ <b>Running (${currentJob.provider === "tigris" ? "Tigris" : "B2"}):</b> ${esc(currentJob.movieTitle)}\n\n`
          : "💤 Currently idle.\n\n";
        const qList = jobQueue.length
          ? jobQueue
              .map(
                (j, i) =>
                  `${i + 1}. [${j.provider === "tigris" ? "Tigris" : "B2"}] ${j.directUrl ? "🔗 " : j.magnetLink ? "🧲 " : ""}${esc(j.movieTitle)}`
              )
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
    const userId = msg.from?.id;
    const text = (msg.text || "").trim();

    // Strict silent ignore for non-admin users
    if (!isAdminUser(userId)) return;

    if (text === "/start") {
      userState.delete(chatId);
      return sendMsg(chatId, MAIN_MENU_TEXT, MAIN_MENU_BTN);
    }

    if (text === "/cancel") {
      const waitMsg = await sendMsg(chatId, "⏳ <b>Stopping running jobs &amp; clearing queue...</b>");
      return cancelAllJobs(chatId, waitMsg?.result?.message_id);
    }

    if (text === "/tigris") {
      if (!tigrisAccounts.length) await loadTigrisAccounts();
      const ui = getTigrisAccountsUI();
      return sendMsg(chatId, ui.text, ui.buttons);
    }

    if (text === "/addtigris") {
      if (!tigrisAccounts.length) await loadTigrisAccounts();
      const sent = await sendMsg(chatId, ADD_TIGRIS_STEP1_TEXT, [[{ text: "⬅️ Back", callback_data: "cancel" }]]);
      userState.set(chatId, { mode: "wait_tg_email", promptMsgId: sent?.result?.message_id });
      return;
    }

    if (text === "/uptigris") {
      const sent = await sendMsg(chatId, TIGRIS_UPLOAD_PROMPT, [[{ text: "⬅️ Back", callback_data: "cancel" }]]);
      userState.set(chatId, { mode: "tigris_wait_movie", promptMsgId: sent?.result?.message_id });
      return;
    }

    if (text === "/tigrisstorage") {
      return renderTigrisStorage(chatId);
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
      if (!b2Accounts.length) return sendMsg(chatId, "❌ No B2 accounts connected yet. Use /addb2 to add one.");
      const buttons = b2Accounts.map((a, idx) => [
        { text: `🪣 ${a.name} (${a.bucket})`, callback_data: `eb2_b_${idx}`, style: "primary" },
      ]);
      buttons.push([{ text: "⬅️ Main Menu", callback_data: "cancel" }]);
      return sendMsg(chatId, "🎛 <b>Edit Audio on Existing B2 Movie</b>\n\nMovie e B2 bucket lo undo select chey:", buttons);
    }

    if (text === "/storage") {
      if (!b2Accounts.length) await loadB2Accounts();
      if (!b2Accounts.length) return sendMsg(chatId, "❌ No B2 accounts connected yet. Use /addb2 to add one.");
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
      const activeTxt = currentJob
        ? `▶️ <b>Running (${currentJob.provider === "tigris" ? "Tigris" : "B2"}):</b> ${esc(currentJob.movieTitle)}\n\n`
        : "💤 Currently idle.\n\n";
      const qList = jobQueue.length
        ? jobQueue
            .map(
              (j, i) =>
                `${i + 1}. [${j.provider === "tigris" ? "Tigris" : "B2"}] ${j.directUrl ? "🔗 " : j.magnetLink ? "🧲 " : ""}${esc(j.movieTitle)}`
            )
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

    // --- Step-by-Step Add Tigris Flow (Email -> Pass -> Auto-Numbered Bucket -> Next -> Keys) ---
    if (state?.mode === "wait_tg_email" && text && !text.startsWith("/")) {
      await deleteMsg(chatId, msgId);
      state.email = text;
      state.mode = "wait_tg_pass";
      return updateOrSend(
        chatId,
        state,
        "➕ <b>Add New Tigris Account (Step 2/5)</b>\n\n" +
          "🟢 Email saved!\n" +
          "2️⃣ Ippudu Tigris <b>Password</b> pampu:",
        [[{ text: "❌ Cancel", callback_data: "cancel", style: "danger" }]]
      );
    }

    if (state?.mode === "wait_tg_pass" && text && !text.startsWith("/")) {
      await deleteMsg(chatId, msgId);
      if (!tigrisAccounts.length) await loadTigrisAccounts();
      const nextBucket = getNextTigrisBucketName(tigrisAccounts);
      const lastBucket = tigrisAccounts.length ? tigrisAccounts[tigrisAccounts.length - 1].bucket : "None";
      state.password = text;
      state.suggestedBucket = nextBucket;
      state.mode = "wait_tg_bucket";
      return updateOrSend(
        chatId,
        state,
        "➕ <b>Add New Tigris Account (Step 3/5)</b>\n\n" +
          "🟢 Email &amp; Password saved!\n" +
          `<blockquote>📦 Saved Buckets: <b>${tigrisAccounts.length}</b> (Last: <code>${esc(lastBucket)}</code>)\n` +
          `🪣 Next Bucket: <code>${esc(nextBucket)}</code> <i>(tap to copy)</i></blockquote>\n` +
          `3️⃣ Kindha <b>✅ Use ${esc(nextBucket)}</b> click chey, leda vere custom bucket name type chesi pampu:`,
        [
          [{ text: `✅ Use ${nextBucket}`, callback_data: "tg_use_next_bucket", style: "success" }],
          [{ text: "❌ Cancel", callback_data: "cancel", style: "danger" }],
        ]
      );
    }

    if (state?.mode === "wait_tg_bucket" && text && !text.startsWith("/")) {
      await deleteMsg(chatId, msgId);
      return moveToTigrisNextStep(chatId, state, text);
    }

    if (state?.mode === "wait_tg_ak" && text && !text.startsWith("/")) {
      await deleteMsg(chatId, msgId);
      state.accessKeyId = text;
      state.mode = "wait_tg_sk";
      return updateOrSend(
        chatId,
        state,
        "➕ <b>Add New Tigris Account (Step 5/5)</b>\n\n" +
          "🟢 Access Key ID saved!\n" +
          "5️⃣ Final ga <b>Secret Access Key</b> (<code>tsec_...</code>) direct ga ikkade paste chey:",
        [[{ text: "❌ Cancel", callback_data: "cancel", style: "danger" }]]
      );
    }

    if (state?.mode === "wait_tg_sk" && text && !text.startsWith("/")) {
      await deleteMsg(chatId, msgId);
      state.secretAccessKey = text;
      const newAcc = {
        name: `Tigris_${tigrisAccounts.length + 1}`,
        email: state.email,
        password: state.password,
        accessKeyId: state.accessKeyId,
        secretAccessKey: state.secretAccessKey,
        bucket: state.bucket,
        endpoint: TIGRIS_ENDPOINT,
      };

      await updateOrSend(chatId, state, "⏳ <b>Verifying Tigris S3 credentials...</b>");
      const check = await listTigrisFiles(newAcc);
      if (!check.ok) {
        state.mode = "wait_tg_ak";
        return updateOrSend(
          chatId,
          state,
          `❌ <b>Tigris Verification Failed:</b> <code>${esc(check.error)}</code>\n\n` +
            `Bucket (<code>${esc(state.bucket)}</code>) &amp; Keys check chesi malli <b>Step 4/5 (Access Key ID)</b> paste chey:`,
          [
            [{ text: "🔄 Restart From Email", callback_data: "add_tigris" }],
            [{ text: "⬅️ Main Menu", callback_data: "cancel" }],
          ]
        );
      }

      tigrisAccounts.push(newAcc);
      await saveTigrisAccounts();
      userState.delete(chatId);

      return updateOrSend(
        chatId,
        state,
        `✅ <b>${newAcc.name} Connected &amp; Encrypted!</b>\n\n` +
          `<blockquote>🪣 Bucket: <code>${esc(newAcc.bucket)}</code>\n` +
          `📧 Email: <code>${esc(newAcc.email)}</code>\n` +
          `📊 Used: <b>${check.usedGB}/${TIGRIS_MAX_GB} GB</b> | Free: <b>${check.freeGB} GB</b> (${check.fileCount} files)\n` +
          `🔒 Anni details encrypted ga save ayyayi &amp; chat messages deleted.</blockquote>`,
        MAIN_MENU_BTN
      );
    }

    // --- Tigris Search & Rename Text Inputs ---
    if (state?.mode === "tigris_wait_search" && text && !text.startsWith("/")) {
      await deleteMsg(chatId, msgId);
      state.query = text;
      state.page = 0;
      state.mode = "tigris_browse";
      const ui = buildTigrisFileBrowserUI(state);
      return updateOrSend(chatId, state, ui.text, ui.buttons);
    }

    if (state?.mode === "tigris_wait_rename" && text && !text.startsWith("/")) {
      await deleteMsg(chatId, msgId);
      const oldFile = state.files?.[state.targetFileIdx];
      if (!oldFile) {
        userState.delete(chatId);
        return sendMsg(chatId, "⚠️ Session expired.", MAIN_MENU_BTN);
      }
      if (text === oldFile.key) {
        state.mode = "tigris_browse";
        const ui = buildTigrisFileBrowserUI(state);
        return updateOrSend(chatId, state, "ℹ️ Same name iccharu — no change.\n\n" + ui.text, ui.buttons);
      }

      await updateOrSend(chatId, state, `⏳ <b>Renaming...</b>\n<code>${esc(oldFile.key)}</code>\n➡️ <code>${esc(text)}</code>`);
      try {
        await renameTigrisFile(state.acc, oldFile.key, text);
        const refreshed = await listTigrisFiles(state.acc);
        if (refreshed.ok) {
          state.files = refreshed.files;
          state.usedGB = refreshed.usedGB;
          state.freeGB = refreshed.freeGB;
          state.pct = refreshed.pct;
        }
        state.mode = "tigris_browse";
        const ui = buildTigrisFileBrowserUI(state);
        return updateOrSend(chatId, state, `✅ <b>Renamed Successfully!</b>\n\n` + ui.text, ui.buttons);
      } catch (err) {
        state.mode = "tigris_browse";
        return updateOrSend(chatId, state, `❌ <b>Rename Failed:</b> <code>${esc(err.message)}</code>`, [
          [{ text: "⬅️ Back to Files", callback_data: `tg_p_${state.page || 0}` }],
        ]);
      }
    }

    // --- Step-by-Step Add B2 Flow ---
    if (state?.mode === "wait_b2_key_id" && text && !text.startsWith("/")) {
      await deleteMsg(chatId, msgId);
      state.keyId = text;
      state.mode = "wait_b2_app_key";
      return updateOrSend(
        chatId,
        state,
        "➕ <b>Add New Backblaze B2 Account (Step 2/3)</b>\n\n🟢 Key ID saved!\n2️⃣ Ippudu nee <b>Application Key</b> pampu:",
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
        "➕ <b>Add New Backblaze B2 Account (Step 3/3)</b>\n\n🟢 Key ID &amp; App Key saved!\n3️⃣ Final ga nee <b>Bucket Name</b> pampu:",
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
          `❌ <b>Verification Failed:</b> ${esc(check.error)}\n\nMalli <b>Step 1/3 (Key ID)</b> pampu:`,
          [[{ text: "⬅️ Back", callback_data: "cancel" }]]
        );
      }
      b2Accounts.push(newAcc);
      await saveB2Accounts();
      userState.delete(chatId);
      return updateOrSend(
        chatId,
        state,
        `✅ <b>${newAcc.name} Connected &amp; Saved!</b>\n<blockquote>🪣 Bucket: <code>${esc(newAcc.bucket)}</code>\n📊 Used: <b>${check.usedGB} GB</b> | Free: <b>${check.freeGB} GB</b></blockquote>`,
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

      if (!state) return sendMsg(chatId, "⚠️ Mundhu option select chey:", MAIN_MENU_BTN);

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
        if (!gh.ok) await updateOrSend(chatId, state, `❌ GitHub Trigger Failed:\n<code>${esc(gh.error)}</code>`);
        userState.delete(chatId);
        return;
      }

      if (state.mode === "b2_wait_movie" || state.mode === "tigris_wait_movie") {
        if (isAudioOnlyMedia(msg)) {
          return sendMsg(chatId, "❌ <b>Idi Audio file!</b> Mundhu Movie (Video) file, Magnet Link, leda Direct Link pampu.");
        }
        const provider = state.mode === "tigris_wait_movie" ? "tigris" : "b2";
        jobQueue.push({ chatId, provider, movieMsgId: msgId, magnetLink: "", directUrl: "", movieTitle, fileSize });
        await sendMsg(
          chatId,
          `✅ <b>Added to ${provider === "tigris" ? "Tigris" : "B2"} Queue (#${jobQueue.length}):</b> ${esc(movieTitle)}`
        );
        processQueue();
        return;
      }
    }

    // --- Magnet Link Handling ---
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
        if (!gh.ok) await updateOrSend(chatId, state, `❌ GitHub Trigger Failed:\n<code>${esc(gh.error)}</code>`);
        userState.delete(chatId);
        return;
      }

      if (state?.mode === "b2_wait_movie" || state?.mode === "tigris_wait_movie") {
        const provider = state.mode === "tigris_wait_movie" ? "tigris" : "b2";
        jobQueue.push({
          chatId,
          provider,
          movieMsgId: "",
          magnetLink: magnetInfo.magnetLink,
          directUrl: "",
          movieTitle: magnetInfo.title,
          fileSize: 0,
        });
        await sendMsg(
          chatId,
          `✅ <b>Magnet Added to ${provider === "tigris" ? "Tigris" : "B2"} Queue (#${jobQueue.length}):</b>\n<blockquote>🧲 ${esc(magnetInfo.title)}</blockquote>`
        );
        processQueue();
        return;
      }

      if (!state) {
        return sendMsg(chatId, "⚠️ Mundhu option select chey:", MAIN_MENU_BTN);
      }
    }

    // --- Direct / Cloud Link Handling ---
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
        if (!gh.ok) await updateOrSend(chatId, state, `❌ GitHub Trigger Failed:\n<code>${esc(gh.error)}</code>`);
        userState.delete(chatId);
        return;
      }

      if (state?.mode === "b2_wait_movie" || state?.mode === "tigris_wait_movie") {
        const provider = state.mode === "tigris_wait_movie" ? "tigris" : "b2";
        jobQueue.push({
          chatId,
          provider,
          movieMsgId: "",
          magnetLink: "",
          directUrl: directInfo.directUrl,
          movieTitle: directInfo.title,
          fileSize: 0,
        });
        await sendMsg(
          chatId,
          `✅ <b>Cloud Link Added to ${provider === "tigris" ? "Tigris" : "B2"} Queue (#${jobQueue.length}):</b>\n<blockquote>🔗 ${esc(directInfo.title)}</blockquote>`
        );
        processQueue();
        return;
      }

      if (!state) {
        return sendMsg(chatId, "⚠️ Mundhu option select chey:", MAIN_MENU_BTN);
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
Promise.all([loadB2Accounts(), loadTigrisAccounts()]).then(() => {
  app.listen(PORT, () => console.log(`Bot listening on port ${PORT}`));
});

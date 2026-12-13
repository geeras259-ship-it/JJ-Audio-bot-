import express from "express";
import fetch from "node-fetch";

const app = express();
app.use(express.json());

const BOT_TOKEN = process.env.BOT_TOKEN;
const GITHUB_TOKEN = process.env.GITHUB_TOKEN;
const GITHUB_OWNER = process.env.GITHUB_OWNER;
const GITHUB_REPO = process.env.GITHUB_REPO;
const EXTRACT_WORKFLOW = process.env.WORKFLOW_FILE || "extract-audio.yml";
const B2_WORKFLOW = "upload-b2.yml";
const ADMIN_ID = process.env.ADMIN_ID;
const B2_LIMIT_GB = 9.8; // 10 GB free limit with 200 MB safety buffer

const TG_API = `https://api.telegram.org/bot${BOT_TOKEN}`;
const userState = new Map();
const jobQueue = [];
let isProcessing = false;
let currentJob = null;

function esc(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// Automatically loads B2_1, B2_2, B2_3... from Render Environment Variables
function getB2Accounts() {
  return Object.keys(process.env)
    .filter((k) => /^B2_\d+$/i.test(k))
    .sort((a, b) => parseInt(a.split("_")[1]) - parseInt(b.split("_")[1]))
    .map((k) => {
      const parts = (process.env[k] || "").split("|").map((s) => s.trim());
      if (parts.length !== 3) return null;
      return { name: k.toUpperCase(), keyId: parts[0], appKey: parts[1], bucket: parts[2] };
    })
    .filter(Boolean);
}

// Live storage check via Backblaze B2 Native API
async function checkAccountStorage(acc) {
  try {
    const authStr = Buffer.from(`${acc.keyId}:${acc.appKey}`).toString("base64");
    const authRes = await fetch("https://api.backblazeb2.com/b2api/v2/b2_authorize_account", {
      headers: { Authorization: `Basic ${authStr}` },
    });
    if (!authRes.ok) return { ...acc, ok: false, error: "Auth Failed" };
    const auth = await authRes.json();

    const bRes = await fetch(`${auth.apiUrl}/b2api/v2/b2_list_buckets`, {
      method: "POST",
      headers: { Authorization: auth.authorizationToken, "Content-Type": "application/json" },
      body: JSON.stringify({ accountId: auth.accountId, bucketName: acc.bucket }),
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

async function tgCall(method, payload) {
  const res = await fetch(`${TG_API}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return res.json();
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
  return tgCall("answerCallbackQuery", { callback_query_id: callbackQueryId, text });
}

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
    }
  );
  if (!res.ok) {
    const errText = await res.text();
    console.error("GitHub Trigger Error:", errText);
    return { ok: false, error: errText };
  }
  return { ok: true };
}

// Cancel all active (in_progress / queued) GitHub Actions runs
async function cancelRunningWorkflows() {
  let cancelledCount = 0;
  const headers = {
    Authorization: `Bearer ${GITHUB_TOKEN}`,
    Accept: "application/vnd.github+json",
  };

  for (const status of ["in_progress", "queued"]) {
    const res = await fetch(
      `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/actions/runs?status=${status}`,
      { headers }
    );
    if (!res.ok) continue;
    const data = await res.json();
    for (const run of data.workflow_runs || []) {
      const cRes = await fetch(
        `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/actions/runs/${run.id}/cancel`,
        { method: "POST", headers }
      );
      if (cRes.ok || cRes.status === 202) cancelledCount++;
    }
  }
  return cancelledCount;
}

// Full Cancel: clears state + queue + stops running GitHub Actions jobs
async function cancelAllJobs(chatId, msgId = null) {
  userState.delete(chatId);
  const clearedQueue = jobQueue.length;
  jobQueue.length = 0;
  isProcessing = false;
  currentJob = null;

  const stoppedGH = await cancelRunningWorkflows();
  const txt =
    `🛑 <b>Cancelled Successfully!</b>\n\n` +
    `• Cleared Queue: <b>${clearedQueue}</b> movie(s)\n` +
    `• Stopped GitHub Jobs: <b>${stoppedGH}</b>\n\n` +
    MAIN_MENU_TEXT;

  if (msgId) return editMsg(chatId, msgId, txt, MAIN_MENU_BTN);
  return sendMsg(chatId, txt, MAIN_MENU_BTN);
}

// Auto-Queue Processor with Live B2 Storage Routing
async function processQueue() {
  if (isProcessing || jobQueue.length === 0) return;

  isProcessing = true;
  const job = jobQueue.shift();
  currentJob = job;

  try {
    const accounts = getB2Accounts();
    if (accounts.length === 0) {
      await sendMsg(job.chatId, "❌ Render lo <code>B2_1</code>, <code>B2_2</code> accounts emi add cheyyaledu!");
      isProcessing = false;
      currentJob = null;
      return processQueue();
    }

    const hdGB = job.fileSize / 1024 ** 3;
    const neededGB = Number((hdGB * 1.45).toFixed(2)); // HD + ~45% for 480p DataSaver

    const statuses = await Promise.all(accounts.map(checkAccountStorage));
    const selected = statuses.find((a) => a.ok && a.freeGB >= neededGB);

    if (!selected) {
      const summary = statuses
        .map((a) =>
          a.ok
            ? `• <b>${a.name}</b> (${esc(a.bucket)}): ${a.usedGB}/10 GB`
            : `• <b>${a.name}</b>: ❌ ${esc(a.error)}`
        )
        .join("\n");

      await sendMsg(
        job.chatId,
        `🚨 <b>Storage Full Alert!</b>\n\n` +
          `🎬 Movie: <b>${esc(job.movieTitle)}</b>\n` +
          `📦 Space Needed: <b>~${neededGB} GB</b> (HD + 480p)\n\n` +
          `${summary}\n\n` +
          `👉 Render lo kotha <code>B2_${accounts.length + 1}</code> account add chey.`
      );
      isProcessing = false;
      currentJob = null;
      return processQueue();
    }

    const baseUrl = (process.env.RENDER_EXTERNAL_URL || "").replace(/\/$/, "");
    const callbackUrl = baseUrl ? `${baseUrl}/job-done/${BOT_TOKEN}` : "";

    const gh = await triggerWorkflow(B2_WORKFLOW, {
      chat_id: String(job.chatId),
      movie_msg_id: String(job.movieMsgId),
      audio_msg_ids: job.audioIds.length ? job.audioIds.join(",") : "none",
      movie_title: job.movieTitle,
      b2_key_id: selected.keyId,
      b2_app_key: selected.appKey,
      b2_bucket: selected.bucket,
      callback_url: callbackUrl,
    });

    if (gh.ok) {
      await sendMsg(
        job.chatId,
        `🚀 <b>Auto-Routed & Started!</b>\n` +
          `🎬 <b>${esc(job.movieTitle)}</b>\n` +
          `☁️ Account: <b>${selected.name}</b> (<code>${esc(selected.bucket)}</code>)\n` +
          `📊 Live Storage: <b>${selected.usedGB} GB used</b> • <b>${selected.freeGB} GB free</b>\n` +
          `📋 Remaining in Queue: <b>${jobQueue.length}</b>`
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

const MAIN_MENU_TEXT =
  "🎬 <b>JJ Audio & Smart B2 Bot Ready!</b>\n\nKindha unna option select chey:";
const MAIN_MENU_BTN = [
  [{ text: "🎧 Extract Audio", callback_data: "mode_extract" }],
  [{ text: "☁️ Upload to B2 (Auto-Route)", callback_data: "mode_b2" }],
  [
    { text: "📊 B2 Storage", callback_data: "check_storage" },
    { text: "📋 Queue Status", callback_data: "check_queue" },
  ],
];

function getAudioStepUI(state) {
  const count = state.audioIds.length;
  const text =
    `🎬 Movie: <b>${esc(state.movieTitle)}</b>\n` +
    `🎧 Added Audios: <b>${count}</b>\n\n` +
    "Audio files add cheyyalante forward chey, lekapothe button click chey:";
  const row1 =
    count > 0
      ? [
          { text: `✅ Add to Queue (${count} Audio)`, callback_data: "queue_movie" },
          { text: "⏭ Skip Audio", callback_data: "queue_skip_audio" },
        ]
      : [{ text: "🚀 Start / Add to Queue", callback_data: "queue_skip_audio" }];
  const row2 = [
    { text: "⬅️ Back", callback_data: "back_to_movie" },
    { text: "❌ Cancel", callback_data: "cancel" },
  ];
  return { text, buttons: [row1, row2] };
}

app.get("/", (req, res) => {
  res.json({ status: "ok", queued: jobQueue.length, active: isProcessing });
});

// GitHub Actions pings this when a movie finishes to trigger the next one in queue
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

      await answerCallback(cb.id);
      const state = userState.get(chatId);

      if (data === "cancel") {
        userState.delete(chatId);
        return editMsg(chatId, msgId, MAIN_MENU_TEXT, MAIN_MENU_BTN);
      }

      if (data === "stop_all") {
        await editMsg(chatId, msgId, "⏳ <b>Stopping running jobs & clearing queue...</b>");
        return cancelAllJobs(chatId, msgId);
      }

      if (data === "check_storage") {
        const accounts = getB2Accounts();
        if (!accounts.length) {
          return editMsg(chatId, msgId, "❌ No B2 accounts found in Render (<code>B2_1</code>, <code>B2_2</code>...).", [
            [{ text: "⬅️ Back", callback_data: "cancel" }],
          ]);
        }
        await editMsg(chatId, msgId, "⏳ <b>Checking live B2 storage...</b>");
        const statuses = await Promise.all(accounts.map(checkAccountStorage));
        const lines = statuses.map((a) => {
          if (!a.ok) return `• <b>${a.name}</b>: ❌ ${esc(a.error)}`;
          const icon = a.freeGB < 1 ? "🔴" : a.freeGB < 3 ? "🟡" : "🟢";
          return `${icon} <b>${a.name}</b> (<code>${esc(a.bucket)}</code>)\n   Used: <b>${a.usedGB} GB</b> | Free: <b>${a.freeGB} GB</b>`;
        });
        return editMsg(
          chatId,
          msgId,
          `📊 <b>Live B2 Storage (${accounts.length} Accounts)</b>\n\n${lines.join("\n\n")}`,
          [
            [{ text: "🔄 Refresh", callback_data: "check_storage" }],
            [{ text: "⬅️ Main Menu", callback_data: "cancel" }],
          ]
        );
      }

      if (data === "check_queue") {
        const activeTxt = currentJob ? `▶️ <b>Running:</b> ${esc(currentJob.movieTitle)}\n\n` : "💤 Currently idle.\n\n";
        const qList = jobQueue.length
          ? jobQueue.map((j, i) => `${i + 1}. ${esc(j.movieTitle)}`).join("\n")
          : "Queue empty.";
        return editMsg(
          chatId,
          msgId,
          `📋 <b>Upload Queue Status</b>\n\n${activeTxt}<b>Waiting (${jobQueue.length}):</b>\n${qList}`,
          [
            [{ text: "🛑 Stop Running & Clear Queue", callback_data: "stop_all" }],
            [
              { text: "🔄 Refresh", callback_data: "check_queue" },
              { text: "⬅️ Main Menu", callback_data: "cancel" },
            ],
          ]
        );
      }

      if (data === "mode_extract") {
        userState.set(chatId, { mode: "extract", promptMsgId: msgId });
        return editMsg(
          chatId,
          msgId,
          "🎧 <b>Audio Extract Mode ON!</b>\nIppudu movie file forward chey.",
          [[{ text: "⬅️ Back", callback_data: "cancel" }]]
        );
      }

      if (data === "mode_b2" || data === "back_to_movie") {
        userState.set(chatId, { mode: "b2_wait_movie", promptMsgId: msgId });
        return editMsg(
          chatId,
          msgId,
          "☁️ <b>Smart B2 Upload Mode ON!</b>\nMovie file(s) forward chey (up to 4 GB). Bot automatic ga best B2 account select chestundi.",
          [[{ text: "⬅️ Back", callback_data: "cancel" }]]
        );
      }

      if (!state) {
        return editMsg(chatId, msgId, "⚠️ Session expired.\n\n" + MAIN_MENU_TEXT, MAIN_MENU_BTN);
      }

      if (data === "queue_movie" || data === "queue_skip_audio") {
        const audioIds = data === "queue_skip_audio" ? [] : state.audioIds;
        jobQueue.push({
          chatId,
          movieMsgId: state.movieMsgId,
          movieTitle: state.movieTitle,
          fileSize: state.fileSize,
          audioIds,
        });

        const pos = jobQueue.length;
        userState.set(chatId, { mode: "b2_wait_movie", promptMsgId: null });

        await editMsg(
          chatId,
          msgId,
          `✅ <b>Added to Queue (#${pos}):</b> ${esc(state.movieTitle)}\n\n` +
            `👉 Inko movie forward cheyyalante direct ga pampu, leda /cancel tho stop chey.`
        );
        processQueue();
        return;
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
      const waitMsg = await sendMsg(chatId, "⏳ <b>Stopping running jobs & clearing queue...</b>");
      return cancelAllJobs(chatId, waitMsg?.result?.message_id);
    }

    if (text === "/extract") {
      const sent = await sendMsg(
        chatId,
        "🎧 <b>Audio Extract Mode ON!</b>\nIppudu movie file forward chey.",
        [[{ text: "⬅️ Back", callback_data: "cancel" }]]
      );
      userState.set(chatId, { mode: "extract", promptMsgId: sent?.result?.message_id });
      return;
    }

    if (text === "/b2") {
      const sent = await sendMsg(
        chatId,
        "☁️ <b>Smart B2 Upload Mode ON!</b>\nMovie file(s) forward chey (up to 4 GB). Bot automatic ga best B2 account select chestundi.",
        [[{ text: "⬅️ Back", callback_data: "cancel" }]]
      );
      userState.set(chatId, { mode: "b2_wait_movie", promptMsgId: sent?.result?.message_id });
      return;
    }

    if (text === "/storage") {
      const accounts = getB2Accounts();
      if (!accounts.length) {
        return sendMsg(chatId, "❌ No B2 accounts found in Render (<code>B2_1</code>, <code>B2_2</code>...).");
      }
      const wait = await sendMsg(chatId, "⏳ <b>Checking live B2 storage...</b>");
      const statuses = await Promise.all(accounts.map(checkAccountStorage));
      const lines = statuses.map((a) => {
        if (!a.ok) return `• <b>${a.name}</b>: ❌ ${esc(a.error)}`;
        const icon = a.freeGB < 1 ? "🔴" : a.freeGB < 3 ? "🟡" : "🟢";
        return `${icon} <b>${a.name}</b> (<code>${esc(a.bucket)}</code>)\n   Used: <b>${a.usedGB} GB</b> | Free: <b>${a.freeGB} GB</b>`;
      });
      return editMsg(
        chatId,
        wait?.result?.message_id,
        `📊 <b>Live B2 Storage (${accounts.length} Accounts)</b>\n\n${lines.join("\n\n")}`,
        [
          [{ text: "🔄 Refresh", callback_data: "check_storage" }],
          [{ text: "⬅️ Main Menu", callback_data: "cancel" }],
        ]
      );
    }

    if (text === "/queue") {
      const activeTxt = currentJob ? `▶️ <b>Running:</b> ${esc(currentJob.movieTitle)}\n\n` : "💤 Currently idle.\n\n";
      const qList = jobQueue.length
        ? jobQueue.map((j, i) => `${i + 1}. ${esc(j.movieTitle)}`).join("\n")
        : "Queue empty.";
      return sendMsg(
        chatId,
        `📋 <b>Upload Queue Status</b>\n\n${activeTxt}<b>Waiting (${jobQueue.length}):</b>\n${qList}`,
        [
          [{ text: "🛑 Stop Running & Clear Queue", callback_data: "stop_all" }],
          [
            { text: "🔄 Refresh", callback_data: "check_queue" },
            { text: "⬅️ Main Menu", callback_data: "cancel" },
          ],
        ]
      );
    }

    const state = userState.get(chatId);
    const media = msg.video || msg.document || msg.audio;

    if (media) {
      const fileName = media.file_name || "Movie.mkv";
      const fileSize = media.file_size || 0;
      const captionFirstLine = (msg.caption || "").split("\n")[0].trim();
      const movieTitle = captionFirstLine || fileName.replace(/\.[^/.]+$/, "");

      if (!state) {
        return sendMsg(chatId, "⚠️ Mundhu option select chey:", MAIN_MENU_BTN);
      }

      if (state.mode === "extract") {
        await updateOrSend(chatId, state, `⏳ <b>Audio Extraction started...</b>\n🎬 ${esc(movieTitle)}`);
        const gh = await triggerWorkflow(EXTRACT_WORKFLOW, {
          chat_id: String(chatId),
          message_id: String(msgId),
          movie_title: movieTitle,
        });
        if (!gh.ok) {
          await updateOrSend(chatId, state, `❌ GitHub Trigger Failed:\n<code>${esc(gh.error)}</code>`);
        }
        userState.delete(chatId);
        return;
      }

      if (state.mode === "b2_wait_movie") {
        const newState = {
          mode: "b2_wait_audios",
          movieMsgId: msgId,
          movieTitle,
          fileSize,
          audioIds: [],
          promptMsgId: null,
        };
        const ui = getAudioStepUI(newState);
        const sent = await sendMsg(chatId, ui.text, ui.buttons);
        newState.promptMsgId = sent?.result?.message_id;
        userState.set(chatId, newState);
        return;
      }

      if (state.mode === "b2_wait_audios") {
        state.audioIds.push(String(msgId));
        const ui = getAudioStepUI(state);
        return updateOrSend(chatId, state, `🎧 Audio #${state.audioIds.length} added!\n\n` + ui.text, ui.buttons);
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
  const tgRes = await fetch(`${TG_API}/setWebhook?url=${encodeURIComponent(webhookUrl)}`);
  res.json(await tgRes.json());
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Bot listening on port ${PORT}`));

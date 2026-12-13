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

const TG_API = `https://api.telegram.org/bot${BOT_TOKEN}`;
const userState = new Map();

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

function deleteMsg(chatId, messageId) {
  return tgCall("deleteMessage", { chat_id: chatId, message_id: messageId });
}

function answerCallback(callbackQueryId, text = "") {
  return tgCall("answerCallbackQuery", {
    callback_query_id: callbackQueryId,
    text,
  });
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

const MAIN_MENU_TEXT =
  "🎬 <b>JJ Audio & B2 Bot Ready!</b>\n\nKindha unna option select chey:";
const MAIN_MENU_BTN = [
  [{ text: "🎧 Extract Audio", callback_data: "mode_extract" }],
  [{ text: "☁️ Upload to B2", callback_data: "mode_b2" }],
];

function getAudioStepUI(state) {
  const count = state.audioIds.length;
  const text =
    `🎬 Movie: <b>${state.movieTitle}</b>\n` +
    `🎧 Added Audios: <b>${count}</b>\n\n` +
    "Audio files add cheyyalante okati tarvata okati forward chey, lekapothe button click chey:";
  const row1 =
    count > 0
      ? [
          { text: `✅ Done (${count})`, callback_data: "audio_done" },
          { text: "⏭ Skip Audio", callback_data: "audio_skip" },
        ]
      : [{ text: "⏭ Skip Audio", callback_data: "audio_skip" }];
  const row2 = [
    { text: "⬅️ Back", callback_data: "back_to_movie" },
    { text: "❌ Cancel", callback_data: "cancel" },
  ];
  return { text, buttons: [row1, row2] };
}

const KEY_ID_UI = {
  text:
    "🔑 <b>Step 1/3:</b> Mee Backblaze B2 <b>Key ID</b> pampu:\n\n" +
    "<i>(Security kosam nee message ventane auto-delete avuthundi)</i>",
  buttons: [
    [
      { text: "⬅️ Back", callback_data: "back_to_audio" },
      { text: "❌ Cancel", callback_data: "cancel" },
    ],
  ],
};

const APP_KEY_UI = {
  text:
    "🔐 <b>Step 2/3:</b> Ippudu <b>Application Key</b> pampu:\n\n" +
    "<i>(Auto-delete avuthundi)</i>",
  buttons: [
    [
      { text: "⬅️ Back", callback_data: "back_to_keyid" },
      { text: "❌ Cancel", callback_data: "cancel" },
    ],
  ],
};

const BUCKET_UI = {
  text: "🪣 <b>Step 3/3:</b> Ippudu <b>Bucket Name</b> pampu:",
  buttons: [
    [
      { text: "⬅️ Back", callback_data: "back_to_appkey" },
      { text: "❌ Cancel", callback_data: "cancel" },
    ],
  ],
};

app.get("/", (req, res) => {
  res.json({ status: "ok", bot: "Movie Audio & B2 Bot" });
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
        return editMsg(chatId, msgId, "❌ <b>Cancelled.</b>\n\n" + MAIN_MENU_TEXT, MAIN_MENU_BTN);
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
          "☁️ <b>B2 Upload Mode ON!</b>\nStep 1: Movie file forward chey (up to 4 GB).",
          [[{ text: "⬅️ Back", callback_data: "cancel" }]]
        );
      }

      if (!state) {
        return editMsg(chatId, msgId, "⚠️ Session expired.\n\n" + MAIN_MENU_TEXT, MAIN_MENU_BTN);
      }

      state.promptMsgId = msgId;

      if (data === "audio_skip") {
        state.audioIds = [];
        state.mode = "b2_wait_keyid";
        return editMsg(chatId, msgId, "⏭ Audio skipped.\n\n" + KEY_ID_UI.text, KEY_ID_UI.buttons);
      }

      if (data === "audio_done") {
        state.mode = "b2_wait_keyid";
        return editMsg(
          chatId,
          msgId,
          `✅ Selected <b>${state.audioIds.length} audio file(s)</b>.\n\n` + KEY_ID_UI.text,
          KEY_ID_UI.buttons
        );
      }

      if (data === "back_to_audio") {
        state.mode = "b2_wait_audios";
        const ui = getAudioStepUI(state);
        return editMsg(chatId, msgId, ui.text, ui.buttons);
      }

      if (data === "back_to_keyid") {
        state.mode = "b2_wait_keyid";
        return editMsg(chatId, msgId, KEY_ID_UI.text, KEY_ID_UI.buttons);
      }

      if (data === "back_to_appkey") {
        state.mode = "b2_wait_appkey";
        return editMsg(chatId, msgId, APP_KEY_UI.text, APP_KEY_UI.buttons);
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
        "☁️ <b>B2 Upload Mode ON!</b>\nStep 1: Movie file forward chey (up to 4 GB).",
        [[{ text: "⬅️ Back", callback_data: "cancel" }]]
      );
      userState.set(chatId, { mode: "b2_wait_movie", promptMsgId: sent?.result?.message_id });
      return;
    }

    const state = userState.get(chatId);

    const media = msg.video || msg.document || msg.audio;
    if (media) {
      const fileName = media.file_name || "Movie.mkv";
      const captionFirstLine = (msg.caption || "").split("\n")[0].trim();
      const movieTitle = captionFirstLine || fileName.replace(/\.[^/.]+$/, "");

      if (!state) {
        return sendMsg(chatId, "⚠️ Mundhu option select chey:", MAIN_MENU_BTN);
      }

      if (state.mode === "extract") {
        await updateOrSend(chatId, state, `⏳ <b>Audio Extraction started...</b>\n🎬 ${movieTitle}`);
        const gh = await triggerWorkflow(EXTRACT_WORKFLOW, {
          chat_id: String(chatId),
          message_id: String(msgId),
          movie_title: movieTitle,
        });
        if (!gh.ok) {
          await updateOrSend(chatId, state, `❌ GitHub Actions trigger failed:\n<code>${gh.error}</code>`);
        }
        userState.delete(chatId);
        return;
      }

      if (state.mode === "b2_wait_movie") {
        const newState = {
          mode: "b2_wait_audios",
          movieMsgId: msgId,
          movieTitle,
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

    // Step-by-step B2 Keys (edits the SAME single message)
    if (state && text && !text.startsWith("/")) {
      if (state.mode === "b2_wait_keyid") {
        state.b2KeyId = text;
        state.mode = "b2_wait_appkey";
        await deleteMsg(chatId, msgId);
        return updateOrSend(chatId, state, "✅ Key ID saved.\n\n" + APP_KEY_UI.text, APP_KEY_UI.buttons);
      }

      if (state.mode === "b2_wait_appkey") {
        state.b2AppKey = text;
        state.mode = "b2_wait_bucket";
        await deleteMsg(chatId, msgId);
        return updateOrSend(chatId, state, "✅ Application Key saved.\n\n" + BUCKET_UI.text, BUCKET_UI.buttons);
      }

      if (state.mode === "b2_wait_bucket") {
        const bucketName = text;
        await deleteMsg(chatId, msgId);

        const audioIdsStr = state.audioIds.length ? state.audioIds.join(",") : "none";
        const gh = await triggerWorkflow(B2_WORKFLOW, {
          chat_id: String(chatId),
          movie_msg_id: String(state.movieMsgId),
          audio_msg_ids: audioIdsStr,
          movie_title: state.movieTitle,
          b2_key_id: state.b2KeyId,
          b2_app_key: state.b2AppKey,
          b2_bucket: bucketName,
        });

        if (gh.ok) {
          await updateOrSend(
            chatId,
            state,
            `🚀 <b>B2 Workflow triggered!</b>\n🎬 ${state.movieTitle}\n🪣 Bucket: <code>${bucketName}</code>\n🔒 Temporary keys deleted.`
          );
        } else {
          await updateOrSend(chatId, state, `❌ GitHub Actions trigger failed:\n<code>${gh.error}</code>`);
        }

        userState.delete(chatId);
        return;
      }
    }
  } catch (err) {
    console.error("Webhook Error:", err);
  }
});

app.get("/set-webhook", async (req, res) => {
  const renderUrl = process.env.RENDER_EXTERNAL_URL || req.query.url;
  if (!renderUrl) {
    return res.status(400).send("Pass ?url=https://your-app.onrender.com");
  }
  const webhookUrl = `${renderUrl.replace(/\/$/, "")}/webhook/${BOT_TOKEN}`;
  const tgRes = await fetch(
    `${TG_API}/setWebhook?url=${encodeURIComponent(webhookUrl)}`
  );
  const data = await tgRes.json();
  res.json(data);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Bot listening on port ${PORT}`));

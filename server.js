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

// Temporary in-memory state (auto-clears after trigger)
const userState = new Map();

async function sendTelegramMessage(chatId, text) {
  await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      parse_mode: "HTML",
    }),
  });
}

async function deleteTelegramMessage(chatId, messageId) {
  await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/deleteMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      message_id: messageId,
    }),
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
      body: JSON.stringify({
        ref: "main",
        inputs,
      }),
    }
  );
  if (!res.ok) {
    const errText = await res.text();
    console.error("GitHub Trigger Error:", errText);
    return { ok: false, error: errText };
  }
  return { ok: true };
}

// Health check
app.get("/", (req, res) => {
  res.json({ status: "ok", bot: "Movie Audio & B2 Bot" });
});

// Webhook endpoint
app.post(`/webhook/${BOT_TOKEN}`, async (req, res) => {
  res.sendStatus(200);

  try {
    const msg = req.body.message;
    if (!msg) return;

    const chatId = msg.chat.id;
    const msgId = msg.message_id;
    const userId = String(msg.from?.id || "");
    const text = (msg.text || "").trim();

    if (ADMIN_ID && userId !== String(ADMIN_ID)) {
      return sendTelegramMessage(chatId, "❌ Access denied.");
    }

    // 1. Commands
    if (text === "/start") {
      userState.delete(chatId);
      return sendTelegramMessage(
        chatId,
        "🎬 <b>JJ Audio & B2 Bot Ready!</b>\n\n" +
          "• /extract — Movie nunchi audio tracks extract chesi channel lo upload cheyyadaniki\n" +
          "• /b2 — Movie ni Backblaze B2 lo upload cheyyadaniki (optional custom audio add)"
      );
    }

    if (text === "/extract") {
      userState.set(chatId, { mode: "extract" });
      return sendTelegramMessage(
        chatId,
        "🎧 <b>Audio Extract Mode ON!</b>\nIppudu movie file forward chey."
      );
    }

    if (text === "/b2") {
      userState.set(chatId, { mode: "b2_wait_movie" });
      return sendTelegramMessage(
        chatId,
        "☁️ <b>B2 Upload Mode ON!</b>\nStep 1: Movie file forward chey (up to 4 GB)."
      );
    }

    const state = userState.get(chatId);

    // 2. /skip or /done during optional audio step
    if (state?.mode === "b2_wait_audios" && (text === "/skip" || text === "/done")) {
      if (text === "/skip") {
        state.audioIds = [];
      }
      state.mode = "b2_wait_keys";
      const count = state.audioIds.length;
      const infoTxt = count
        ? `🎧 Selected <b>${count} audio file(s)</b>.`
        : "⏭ Audio add skipped (original movie upload avuthundi).";

      return sendTelegramMessage(
        chatId,
        `${infoTxt}\n\n` +
          "🔑 Ippudu mee temporary <b>Backblaze B2 details</b> ee format lo pampu:\n" +
          "<code>KEY_ID | APPLICATION_KEY | BUCKET_NAME</code>\n\n" +
          "<i>(Security kosam nee message ventane auto-delete avuthundi)</i>"
      );
    }

    // 3. Media handling (Movie / Audio)
    const media = msg.video || msg.document || msg.audio;
    if (media) {
      const fileName = media.file_name || "Movie.mkv";
      const captionFirstLine = (msg.caption || "").split("\n")[0].trim();
      const movieTitle = captionFirstLine || fileName.replace(/\.[^/.]+$/, "");

      if (!state) {
        return sendTelegramMessage(
          chatId,
          "⚠️ Mundhu /extract leda /b2 command select chey."
        );
      }

      if (state.mode === "extract") {
        await sendTelegramMessage(
          chatId,
          `⏳ <b>Audio Extraction started...</b>\n🎬 ${movieTitle}`
        );
        const gh = await triggerWorkflow(EXTRACT_WORKFLOW, {
          chat_id: String(chatId),
          message_id: String(msgId),
          movie_title: movieTitle,
        });
        userState.delete(chatId);
        if (!gh.ok) {
          await sendTelegramMessage(
            chatId,
            `❌ GitHub Actions trigger failed:\n<code>${gh.error}</code>`
          );
        }
        return;
      }

      if (state.mode === "b2_wait_movie") {
        userState.set(chatId, {
          mode: "b2_wait_audios",
          movieMsgId: msgId,
          movieTitle,
          audioIds: [],
        });
        return sendTelegramMessage(
          chatId,
          `🎬 Movie received: <b>${movieTitle}</b>\n\n` +
            "🎧 <b>Add Audio Files? (Optional)</b>\n" +
            "• Audio tracks add cheyyalante, audio file(s) forward chesi /done pampu.\n" +
            "• Audio avsaram lekapothe direct ga /skip pampu."
        );
      }

      if (state.mode === "b2_wait_audios") {
        state.audioIds.push(String(msgId));
        return sendTelegramMessage(
          chatId,
          `🎧 Audio #${state.audioIds.length} added (<b>${movieTitle}</b>).\n` +
            "Inka audio unte forward chey, lekapothe /done pampu."
        );
      }
    }

    // 4. Handle Temporary B2 Keys
    if (state?.mode === "b2_wait_keys" && text) {
      const parts = text.split("|").map((p) => p.trim());
      if (parts.length !== 3 || parts.some((p) => !p)) {
        return sendTelegramMessage(
          chatId,
          "❌ Wrong format! Ila pampu:\n<code>KEY_ID | APPLICATION_KEY | BUCKET_NAME</code>"
        );
      }

      const [keyId, appKey, bucketName] = parts;
      await deleteTelegramMessage(chatId, msgId); // Delete keys message immediately

      const audioIdsStr = state.audioIds.length ? state.audioIds.join(",") : "none";
      const gh = await triggerWorkflow(B2_WORKFLOW, {
        chat_id: String(chatId),
        movie_msg_id: String(state.movieMsgId),
        audio_msg_ids: audioIdsStr,
        movie_title: state.movieTitle,
        b2_key_id: keyId,
        b2_app_key: appKey,
        b2_bucket: bucketName,
      });

      userState.delete(chatId);

      if (gh.ok) {
        return sendTelegramMessage(
          chatId,
          `🚀 <b>B2 Workflow triggered!</b>\n🪣 Bucket: <code>${bucketName}</code>\n🔒 Keys message deleted.`
        );
      } else {
        return sendTelegramMessage(
          chatId,
          `❌ GitHub Actions trigger failed:\n<code>${gh.error}</code>`
        );
      }
    }
  } catch (err) {
    console.error("Webhook Error:", err);
  }
});

// Helper route to register webhook
app.get("/set-webhook", async (req, res) => {
  const renderUrl = process.env.RENDER_EXTERNAL_URL || req.query.url;
  if (!renderUrl) {
    return res.status(400).send("Pass ?url=https://your-app.onrender.com");
  }
  const webhookUrl = `${renderUrl.replace(/\/$/, "")}/webhook/${BOT_TOKEN}`;
  const tgRes = await fetch(
    `https://api.telegram.org/bot${BOT_TOKEN}/setWebhook?url=${encodeURIComponent(webhookUrl)}`
  );
  const data = await tgRes.json();
  res.json(data);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Bot listening on port ${PORT}`));

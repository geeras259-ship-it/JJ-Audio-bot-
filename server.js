import express from "express";
import fetch from "node-fetch";

const app = express();
app.use(express.json());

const BOT_TOKEN = process.env.BOT_TOKEN;
const GITHUB_TOKEN = process.env.GITHUB_TOKEN;     // GitHub Personal Access Token (repo + workflow scope)
const GITHUB_OWNER = process.env.GITHUB_OWNER;     // Mee GitHub username (e.g. geeras866-lab)
const GITHUB_REPO = process.env.GITHUB_REPO;       // Repo name where workflow lives
const WORKFLOW_FILE = process.env.WORKFLOW_FILE || "extract-audio.yml";
const ADMIN_ID = process.env.ADMIN_ID;             // Optional: Mee Telegram User ID (security kosam)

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

// Health check
app.get("/", (req, res) => {
  res.json({ status: "ok", bot: "Movie Audio Trigger Bot" });
});

// Webhook endpoint (Telegram sends updates here)
app.post(`/webhook/${BOT_TOKEN}`, async (req, res) => {
  res.sendStatus(200); // Reply fast to Telegram

  try {
    const msg = req.body.message;
    if (!msg) return;

    const chatId = msg.chat.id;
    const userId = String(msg.from?.id || "");

    // Admin check (if ADMIN_ID is set)
    if (ADMIN_ID && userId !== String(ADMIN_ID)) {
      return sendTelegramMessage(chatId, "❌ Access denied.");
    }

    // Check if message has a movie file (video or document)
    const media = msg.video || msg.document;
    if (!media) {
      if (msg.text === "/start") {
        return sendTelegramMessage(
          chatId,
          "🎬 <b>Movie Audio Bot Ready!</b>\n\nEdaina movie file (MKV/MP4) ikkada forward chey — audio tracks ni compress cheyakunda channel lo upload chestha."
        );
      }
      return;
    }

    const fileName = media.file_name || "Movie.mkv";
    const captionFirstLine = (msg.caption || "").split("\n")[0].trim();
    const movieTitle = captionFirstLine || fileName.replace(/\.[^/.]+$/, "");

    await sendTelegramMessage(
      chatId,
      `⏳ <b>Processing started...</b>\n🎬 ${movieTitle}\n\nAudio extract chesi channel lo upload chestunna.`
    );

    // Trigger GitHub Actions workflow_dispatch
    const ghRes = await fetch(
      `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/actions/workflows/${WORKFLOW_FILE}/dispatches`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${GITHUB_TOKEN}`,
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          ref: "main",
          inputs: {
            chat_id: String(chatId),
            message_id: String(msg.message_id),
            movie_title: movieTitle,
          },
        }),
      }
    );

    if (!ghRes.ok) {
      const errText = await ghRes.text();
      console.error("GitHub Trigger Error:", errText);
      await sendTelegramMessage(chatId, `❌ GitHub Actions trigger failed:\n<code>${errText}</code>`);
    }
  } catch (err) {
    console.error("Webhook Error:", err);
  }
});

// Helper route to register webhook once after Render deploy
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

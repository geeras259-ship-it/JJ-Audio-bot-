import os
import requests
from flask import Flask, request, jsonify

app = Flask(__name__)

BOT_TOKEN = os.environ["BOT_TOKEN"]
GITHUB_TOKEN = os.environ["GITHUB_TOKEN"]
GITHUB_REPO = os.environ["GITHUB_REPO"]

TG_API = f"https://api.telegram.org/bot{BOT_TOKEN}"
user_state = {}


def send_msg(chat_id, text):
    requests.post(f"{TG_API}/sendMessage", json={
        "chat_id": chat_id,
        "text": text,
        "parse_mode": "Markdown"
    })


def delete_msg(chat_id, message_id):
    requests.post(f"{TG_API}/deleteMessage", json={
        "chat_id": chat_id,
        "message_id": message_id
    })


def trigger_workflow(workflow_file, inputs):
    url = f"https://api.github.com/repos/{GITHUB_REPO}/actions/workflows/{workflow_file}/dispatches"
    headers = {
        "Authorization": f"Bearer {GITHUB_TOKEN}",
        "Accept": "application/vnd.github+json"
    }
    res = requests.post(url, headers=headers, json={"ref": "main", "inputs": inputs})
    return res.status_code == 204


@app.route("/")
def home():
    return jsonify({"status": "ok", "bot": "Movie Audio & B2 Bot"})


@app.route("/set-webhook")
def set_webhook():
    base_url = request.args.get("url") or request.url_root.rstrip("/")
    res = requests.get(f"{TG_API}/setWebhook", params={"url": f"{base_url}/webhook"})
    return jsonify(res.json())


@app.route("/webhook", methods=["POST"])
def webhook():
    data = request.get_json(silent=True) or {}
    msg = data.get("message")
    if not msg:
        return "ok"

    chat_id = msg["chat"]["id"]
    msg_id = msg["message_id"]
    text = (msg.get("text") or "").strip()

    # 1. Commands
    if text == "/start":
        user_state.pop(chat_id, None)
        send_msg(
            chat_id,
            "🎬 **Bot Ready!**\n\n"
            "• `/extract` — Movie nunchi audio extract chesi channel lo upload cheyyadaniki\n"
            "• `/b2` — Movie ni Backblaze B2 lo upload cheyyadaniki (optional custom audio add)"
        )
        return "ok"

    if text == "/extract":
        user_state[chat_id] = {"mode": "extract"}
        send_msg(chat_id, "🎧 **Audio Extract Mode ON!**\nMovie file forward chey.")
        return "ok"

    if text == "/b2":
        user_state[chat_id] = {"mode": "b2_wait_movie"}
        send_msg(chat_id, "☁️ **B2 Upload Mode ON!**\nStep 1: Movie file forward chey (up to 4 GB).")
        return "ok"

    state = user_state.get(chat_id)

    # 2. Skip or Done during optional audio step
    if state and state.get("mode") == "b2_wait_audios" and text in ("/skip", "/done"):
        if text == "/skip":
            state["audio_ids"] = []
        state["mode"] = "b2_wait_keys"
        count = len(state["audio_ids"])
        info_txt = f"🎧 Selected **{count} audio file(s)**." if count else "⏭ Audio add skipped (original movie upload avuthundi)."
        send_msg(
            chat_id,
            f"{info_txt}\n\n"
            "🔑 Ippudu mee temporary **Backblaze B2 details** pampu:\n"
            "`KEY_ID | APPLICATION_KEY | BUCKET_NAME`\n\n"
            "*(Security kosam nee message ventane auto-delete avuthundi)*"
        )
        return "ok"

    # 3. Media handling (Movie / Audio)
    media = msg.get("document") or msg.get("video") or msg.get("audio")
    if media:
        title = media.get("file_name") or (msg.get("caption") or "").splitlines()[0] or "Movie_File"

        if not state:
            send_msg(chat_id, "⚠️ Mundhu `/extract` leda `/b2` command select chey.")
            return "ok"

        if state["mode"] == "extract":
            ok = trigger_workflow("extract-audio.yml", {
                "chat_id": str(chat_id),
                "message_id": str(msg_id),
                "movie_title": title
            })
            send_msg(chat_id, f"⏳ **Audio Extraction started...**\n🎬 `{title}`" if ok else "❌ Trigger fail ayyindi.")
            user_state.pop(chat_id, None)
            return "ok"

        if state["mode"] == "b2_wait_movie":
            user_state[chat_id] = {
                "mode": "b2_wait_audios",
                "movie_msg_id": msg_id,
                "movie_title": title,
                "audio_ids": []
            }
            send_msg(
                chat_id,
                f"🎬 Movie received: `{title}`\n\n"
                "🎧 **Add Audio Files? (Optional)**\n"
                "• Audio tracks add cheyyalante, audio file(s) forward chesi **`/done`** pampu.\n"
                "• Audio avsaram lekapothe direct ga **`/skip`** pampu."
            )
            return "ok"

        if state["mode"] == "b2_wait_audios":
            state["audio_ids"].append(str(msg_id))
            send_msg(
                chat_id,
                f"🎧 Audio #{len(state['audio_ids'])} added (`{title}`).\n"
                "Inka audio unte forward chey, lekapothe **`/done`** pampu."
            )
            return "ok"

    # 4. Handle B2 Keys
    if state and state.get("mode") == "b2_wait_keys" and text:
        parts = [p.strip() for p in text.split("|")]
        if len(parts) != 3:
            send_msg(chat_id, "❌ Wrong format! Ila pampu:\n`KEY_ID | APPLICATION_KEY | BUCKET_NAME`")
            return "ok"

        key_id, app_key, bucket_name = parts
        delete_msg(chat_id, msg_id)

        audio_ids_str = ",".join(state["audio_ids"]) if state["audio_ids"] else "none"
        ok = trigger_workflow("upload-b2.yml", {
            "chat_id": str(chat_id),
            "movie_msg_id": str(state["movie_msg_id"]),
            "audio_msg_ids": audio_ids_str,
            "movie_title": state["movie_title"],
            "b2_key_id": key_id,
            "b2_app_key": app_key,
            "b2_bucket": bucket_name
        })

        user_state.pop(chat_id, None)
        send_msg(
            chat_id,
            f"🚀 **B2 Workflow triggered!**\n🪣 Bucket: `{bucket_name}`\n🔒 Keys message deleted."
            if ok else "❌ GitHub Actions trigger fail ayyindi."
        )
        return "ok"

    return "ok"


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", 10000)))

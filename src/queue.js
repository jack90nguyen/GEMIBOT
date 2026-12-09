const { execFile } = require("child_process");
const os = require("os");
const path = require("path");
const { log } = require("./logger");
const { MESSAGES, getReactionEmoji } = require("./constants");
const { sendPrompt } = require("./gemini");
const {
  bot,
  reactToMessage,
  sendFileToTelegram,
  isNetworkError,
  retryOnNetworkError,
} = require("./telegram");
const { parseSystemTags } = require("./tags");

// ─── Conversation logging ────────────────────────────────────────────────────
const DB_SCRIPT = path.join(os.homedir(), ".agents/skills/personal-db/db.sh");

function logConversation(role, content, source) {
  if (!content || content.length === 0) return;
  execFile("bash", [DB_SCRIPT, "add-conversation", role, content, source], { timeout: 5000 }, (err) => {
    if (err) log(`[CONV] Failed to log ${role} message: ${err.message}`);
  });
}

const messageQueue = [];
let isProcessing = false;

// ─── Retry config ─────────────────────────────────────────────────────────────

const RETRY_MAX = Math.max(0, parseInt(process.env.GEMINI_RETRY_MAX || "3", 10));
const RETRY_DELAYS = (process.env.GEMINI_RETRY_DELAYS || "2000,5000,10000")
  .split(",")
  .map((s) => parseInt(s.trim(), 10))
  .filter((n) => Number.isFinite(n) && n >= 0);

const TRANSIENT_PATTERNS = [
  /no capacity/i,
  /overloaded/i,
  /rate ?limit/i,
  /\b429\b/,
  /\b503\b/,
  /\b504\b/,
  /econnreset/i,
  /etimedout/i,
  /socket hang up/i,
  /network error/i,
];

function errorMessage(err) {
  if (!err) return "";
  if (typeof err === "string") return err;
  return err.message || JSON.stringify(err);
}

function isTransientError(err) {
  const msg = errorMessage(err);
  return TRANSIENT_PATTERNS.some((re) => re.test(msg));
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function sendPromptWithRetry(promptText, reply) {
  let attempt = 0;
  while (true) {
    try {
      return await sendPrompt(promptText);
    } catch (err) {
      if (attempt >= RETRY_MAX || !isTransientError(err)) throw err;
      const delay = RETRY_DELAYS[attempt] ?? RETRY_DELAYS[RETRY_DELAYS.length - 1] ?? 2000;
      const seconds = Math.round(delay / 1000);
      const next = attempt + 1;
      log(`[QUEUE] Transient error, retry ${next}/${RETRY_MAX} in ${seconds}s: ${errorMessage(err)}`);
      try {
        await reply.text(`⏳ ${errorMessage(err)}\nRetrying in ${seconds}s... (${next}/${RETRY_MAX})`);
      } catch {}
      await sleep(delay);
      attempt = next;
    }
  }
}

// ─── Reply abstraction ────────────────────────────────────────────────────────
// reply = { text(content, {markdown}), file(absPath), error(msg), done() }

// Telegram giới hạn 4096 ký tự/tin nhắn → cắt text dài thành nhiều đoạn,
// ưu tiên cắt tại dấu xuống dòng để hạn chế vỡ định dạng Markdown.
const TELEGRAM_MAX_LEN = 4096;

function splitMessage(text, limit = TELEGRAM_MAX_LEN) {
  if (!text || text.length <= limit) return [text];
  const chunks = [];
  let rest = text;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n", limit);
    if (cut <= 0) cut = limit; // không có newline trong cửa sổ → cắt cứng
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, "");
  }
  if (rest.length) chunks.push(rest);
  return chunks;
}

// Lỗi mạng → retry. Lỗi khác (vd Markdown sai → 400) vẫn fallback sang plain text như cũ.
function sendChunk(chatId, chunk, opts) {
  return retryOnNetworkError(
    () =>
      bot.sendMessage(chatId, chunk, opts).catch((err) => {
        if (isNetworkError(err)) throw err;
        return bot.sendMessage(chatId, chunk);
      }),
    "sendMessage",
  );
}

function defaultTelegramReply(chatId) {
  const send = async (content, opts = {}) => {
    for (const chunk of splitMessage(content)) {
      await sendChunk(chatId, chunk, opts);
    }
  };
  return {
    text: (content, { markdown = false } = {}) =>
      send(content, markdown ? { parse_mode: "Markdown" } : {}),
    file: (filePath) => sendFileToTelegram(chatId, filePath),
    error: (msg) => send(`❌ Lỗi khi giao tiếp với AI Agent:\n${msg}`),
    done: () => {},
  };
}

// ─── Job Handler ──────────────────────────────────────────────────────────────

async function handleJob(job) {
  const { chatId, promptText, prefix = "", reply } = job;
  const isCron = prefix.startsWith("⏰");
  const source = chatId === "__web__" ? "web" : "telegram";

  try {
    // Log user message (skip cronjob prompts)
    if (!isCron) logConversation("user", promptText, source);

    const { text: responseText } = await sendPromptWithRetry(promptText, reply);

    if (!responseText) {
      log(`[QUEUE] Không có nội dung phản hồi`);
      await reply.text(MESSAGES.NO_RESPONSE);
      return;
    }

    const { cleanText, systemReply, filesToSend } = parseSystemTags(responseText, chatId);

    // Log bot response (skip cronjob responses)
    if (!isCron && cleanText) logConversation("bot", cleanText, source);

    if (cleanText) {
      log(`[QUEUE] Gửi phản hồi, length=${cleanText.length}`);
      await reply.text(prefix + cleanText, { markdown: true });
    }

    if (systemReply) {
      await reply.text(systemReply, { markdown: true });
    }

    if (filesToSend.length > 0) {
      log(`[QUEUE] Sending ${filesToSend.length} file(s) to chatId=${chatId}`);
      for (const filePath of filesToSend) {
        await reply.file(filePath);
      }
    }
  } catch (error) {
    console.error(MESSAGES.GEMINI_CALL_ERROR, error);
    const errorMessage = error.message || MESSAGES.UNKNOWN_ERROR;
    await reply.error(errorMessage);
  } finally {
    reply.done();
  }
}

// ─── Queue ────────────────────────────────────────────────────────────────────

async function processQueue() {
  if (isProcessing || messageQueue.length === 0) return;
  isProcessing = true;
  const job = messageQueue.shift();
  log(
    `[QUEUE] Processing job for chatId=${job.chatId}, queue remaining=${messageQueue.length}`,
  );
  try {
    await handleJob(job);
  } finally {
    isProcessing = false;
    processQueue();
  }
}

async function enqueue(chatId, promptText, prefix = "", messageId = null, reply = null) {
  if (messageId) {
    reactToMessage(chatId, messageId, getReactionEmoji());
  }
  const resolvedReply = reply || defaultTelegramReply(chatId);
  const position = messageQueue.length + (isProcessing ? 1 : 0);
  log(`[QUEUE] Enqueued for chatId=${chatId}, queue size=${messageQueue.length + 1}`);
  messageQueue.push({ chatId, promptText, prefix, reply: resolvedReply });
  processQueue();
  return { position };
}

module.exports = { enqueue, processQueue };

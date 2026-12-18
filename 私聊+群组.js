// ================= 环境变量 =================
const TOKEN = globalThis.BOT_TOKEN;                             // 机器人的 Telegram Bot API Token（必需）
const SECRET = globalThis.BOT_SECRET;                           // Webhook 验证用的 Secret Token（必需，同时用作管理接口的鉴权密钥）
const ENV_ADMIN_UIDS = String(globalThis.ADMIN_UID || '').split(',').map(s => s.trim()).filter(Boolean); // 支持多个管理员：环境变量里可以填 "123456,789012"，默认取第一个为超级管理员
const ADMIN_UID = ENV_ADMIN_UIDS.length > 0 ? ENV_ADMIN_UIDS[0] : ''; // 提取第一个管理员作为超级管理员，私聊模式下的消息默认只发给他，以及用于部分核心逻辑的基准判断
const DEFAULT_GROUP_CHAT_ID = globalThis.GROUP_CHAT_ID || null; // 默认的群组 ID（若未在 KV 中设置，则使用此值，可为 null）

// 检查必要的环境变量
if (!TOKEN) {
  throw new Error('BOT_TOKEN is not set in environment variables');
}
if (!SECRET) {
  throw new Error('BOT_SECRET is not set in environment variables');
}
if (!ADMIN_UID) {
  throw new Error('ADMIN_UID is not set in environment variables');
}

// ================= 常量配置 =================
const WEBHOOK = '/endpoint'         // Webhook 接收路径
const chatSessions = {};            // 内存中存储的聊天会话（按 chatId 索引）
const fraudDb = globalThis.FRAUD_DB_URL || 'https://raw.githubusercontent.com/wuyangdaily/nfd/main/data/fraud.db';            // 远程骗子库数据源 URL（可用环境变量 FRAUD_DB_URL 覆盖）
const startMsgUrl = globalThis.START_MSG_URL || 'https://raw.githubusercontent.com/wuyangdaily/nfd/main/data/startMessage.md'; // 启动消息模板远程 URL（可用环境变量 START_MSG_URL 覆盖）
const guardWordsUrl = globalThis.GUARD_WORDS_URL || 'https://raw.githubusercontent.com/wuyangdaily/nfd/main/data/sensitive%20words.md'; // 敏感词库远程 URL（可用环境变量 GUARD_WORDS_URL 覆盖）
const RATE_LIMIT_MAX = 20;          // 访客限流：窗口内最多消息数
const RATE_LIMIT_WINDOW_MS = 60000; // 访客限流窗口（毫秒）
const DEFAULT_TTL = 7 * 24 * 3600;  // 7天 默认过期时间
const PENDING_MSG_TTL = 300;        // 5分钟 待转发消息过期时间
const CURRENT_TARGET_TTL = 1800;    // 30分钟 当前聊天目标过期时间
const FRAUD_CACHE_TTL = 3600;       // 1小时 骗子库更新间隔
const GUARD_WORDS_CACHE_TTL = 3600; // 1小时 敏感词库同步间隔
const START_MSG_CACHE_TTL = 3600;   // 1小时 启动消息更新间隔
const VERIFY_TIMEOUT_SECONDS = 5;   // 5秒 验证超时时间
const VERIFY_MAX_ATTEMPTS = 3;      // 验证失败次数（含超时）
const VERIFY_LOCK_HOURS = 1;        // 锁定小时数
const VERIFIED_TTL_DAYS = 1;        // 验证有效期（天）
const AUTO_DELETE_DELAY_MS = 3000;  // 消息自动删除延迟（毫秒）
const VERIFY_OPTIONS_COUNT = 5;     // 验证选项个数（含正确项）
const MAX_RECENT_TARGETS = 5;       // 最近聊天目标最大保留数
const DISPLAY_NAME_CACHE_MAX = 200; // 显示名称缓存最大条目数
const BLOCKED_MSG_TYPES_KV_KEY = 'blockedMsgTypes'; // 存储禁止消息类型的键名
const FILTER_BUTTONS_PER_ROW = 4;                   // 过滤面板每行按钮数
const ADMINS_KV_KEY = 'extraAdmins';                // 存储管理员的键名
const DUP_WINDOW_MS = 120000;       // 重复内容拦截窗口（毫秒）：窗口内相同内容只放行第一条
const IDLE_TOPIC_DAYS = 7;          // 话题按创建时间超过该天数自动删除
const GUARD_AUTO_BLOCK_LIMIT = 2;   // 内容拦截满该次数自动屏蔽
const GUARD_HIT_RESET_DAYS = 7;     // 拦截计数超过该天数没再触发就清零

const MESSAGE_TYPE_LABELS = {
  text: '文本',
  photo: '图片',
  video: '视频',
  animation: 'GIF',
  audio: '音频',
  document: '文件',
  sticker: '贴纸',
  voice: '语音',
  video_note: '圆视频',
  location: '位置',
  contact: '名片',
  poll: '投票',
  dice: '骰子',
  venue: '地点',
  game: '游戏',
  story: '故事',
  paid_media: '付费',
  checklist: '清单',
  gift: '礼物',
  invoice: '发票',
  payment: '支付',
  web_app_data: 'WebApp',
  passport_data: 'Passport',
  unknown: '其他',
  users_shared: '分享用户',
  chat_shared: '分享群组'
};

console.log('[初始化] 环境变量已读取');

// ================= 内存缓存 =================
const displayNameCache = new Map();
const rateLimitBuckets = new Map(); // userId -> 近一分钟消息时间戳数组

async function isRateLimited(userId) {
  const now = Date.now();
  const key = String(userId);
  let bucket = (rateLimitBuckets.get(key) || []).filter(ts => now - ts < RATE_LIMIT_WINDOW_MS);
  // 合并 KV 记录，跨实例也计数（KV 最终一致，极端连发仍可能少量漏计）
  try {
    const saved = await getJson('rate-' + key);
    if (Array.isArray(saved)) {
      for (const ts of saved) {
        if (now - ts < RATE_LIMIT_WINDOW_MS && !bucket.includes(ts)) bucket.push(ts);
      }
      bucket.sort((a, b) => a - b);
    }
  } catch (e) {}
  if (bucket.length >= RATE_LIMIT_MAX) {
    rateLimitBuckets.set(key, bucket);
    return true;
  }
  bucket.push(now);
  rateLimitBuckets.set(key, bucket);
  await setJson('rate-' + key, bucket, { expirationTtl: 180 });
  if (rateLimitBuckets.size > 1000) {
    for (const [k, v] of rateLimitBuckets) {
      if (!v.length || now - v[v.length - 1] >= RATE_LIMIT_WINDOW_MS) rateLimitBuckets.delete(k);
    }
  }
  return false;
}

// 持久化 KV 键名
const GROUP_CHAT_ID_KV_KEY = 'group_chat_id';                    // KV 中存储群组 ID 的键名
const MODE_KV_KEY = 'mode';                                      // KV 中存储当前模式（private/group）的键名
const BLOCKED_USERS_KV_KEY = 'blockedUsers';                     // KV 中存储被屏蔽用户列表的键名
const FRAUD_LIST_KV_KEY = 'localFraudList';                      // KV 中存储本地骗子 ID 列表的键名
const FRAUD_CACHE_KV_KEY = 'cached_fraud_db';                    // KV 中缓存远程骗子库数据的键名
const FRAUD_CACHE_TIME_KV_KEY = 'cached_fraud_db_time';          // KV 中存储骗子库缓存更新时间的键名（北京时间字符串）
const START_MSG_CACHE_KV_KEY = 'cached_start_message';           // KV 中缓存启动消息内容的键名
const START_MSG_CACHE_TIME_KV_KEY = 'cached_start_message_time'; // KV 中存储启动消息缓存更新时间的键名（北京时间字符串）

// -------------------- KV 辅助函数 --------------------
async function getJson(key) {
  try {
    return await nfd.get(key, { type: 'json' });
  } catch (e) {
    console.error(`[getJson] 读取键 ${key} 失败:`, e);
    return null;
  }
}

async function setJson(key, value, options = {}) {
  if (value === undefined || value === null) {
    console.warn(`[setJson] 尝试存储空值，跳过键 ${key}`);
    return;
  }
  if (!isPermanentKey(key) && !options.expirationTtl) {
    options.expirationTtl = DEFAULT_TTL;
  }
  try {
    await nfd.put(key, JSON.stringify(value), options);
  } catch (e) {
    console.error(`[setJson] 存储键 ${key} 失败:`, e);
  }
}

async function deleteKey(key) {
  try {
    await nfd.delete(key);
  } catch (e) {
    console.warn(`[deleteKey] 删除键 ${key} 失败:`, e);
  }
}

// 辅助函数：判断是否为永久保存的配置键
function isPermanentKey(key) {
  return key === MODE_KV_KEY ||
         key === GROUP_CHAT_ID_KV_KEY ||
         key === BLOCKED_USERS_KV_KEY ||
         key === FRAUD_LIST_KV_KEY ||
         key === FRAUD_CACHE_KV_KEY ||
         key === FRAUD_CACHE_TIME_KV_KEY ||
         key === START_MSG_CACHE_KV_KEY ||
         key === START_MSG_CACHE_TIME_KV_KEY ||
         key === BLOCKED_MSG_TYPES_KV_KEY ||
         key === ADMINS_KV_KEY ||
         key === GUARD_CONFIG_KV_KEY ||
         key === 'cached_guard_words' ||
         key === 'cached_guard_words_time' ||
         key === 'guardLog' ||
         key === 'guardHitCounts' ||
         key === 'statsTotalVisitors' ||
         key.startsWith('stats-') ||
         key === 'visitorSeen' ||
         key.startsWith('blocked-notified-');
}

// 清空所有临时 KV 数据（永久键除外）
async function clearTempKV() {
  let cursor = undefined;
  let deletedCount = 0;
  do {
    const listOptions = { limit: 1000 };
    if (cursor) listOptions.cursor = cursor;
    const list = await nfd.list(listOptions);
    for (const key of list.keys) {
      if (!isPermanentKey(key.name)) {
        await deleteKey(key.name);
        deletedCount++;
      }
    }
    cursor = list.cursor;
  } while (cursor);
  console.log(`[clearTempKV] 已删除 ${deletedCount} 个临时键`);
  return deletedCount;
}

function escapeMarkdown(text) {
  return text.replace(/([_*[\]()~`>#+-=|{}.!])/g, '\\$1');
}

// ================= 多管理员判断逻辑 =================
async function getExtraAdmins() {
  return await getJson(ADMINS_KV_KEY) || [];
}

async function isAdmin(userId) {
  if (!userId) return false;
  const uidStr = String(userId);
  if (ENV_ADMIN_UIDS.includes(uidStr)) return true;
  const extra = await getExtraAdmins();
  return extra.includes(uidStr);
}

// 判断是否为超级管理员
function isOwner(userId) {
  return ENV_ADMIN_UIDS.includes(String(userId));
}

function debugLog(...args) {
  try { console.log(...args); } catch(e) {}
}

// 常量时间比较，避免通过响应时间逐字猜测密钥
function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// 管理接口鉴权：?secret=<BOT_SECRET> 或请求头 X-Admin-Secret
function isAuthorizedAdminRequest(url, request) {
  const provided = url.searchParams.get('secret') || request.headers.get('X-Admin-Secret') || '';
  return timingSafeEqual(provided, SECRET);
}

function getCommandFromMessage(message) {
  if (!message || !message.text) return null;
  const trimmed = message.text.trimStart();
  if (trimmed.length === 0 || trimmed[0] !== '/') return null;
  const match = trimmed.match(/^\/(\w+)(?:@\w+)?/);
  return match ? '/' + match[1] : null;
}

// -------------------- 消息类型辅助 --------------------
function getMessageType(message) {
  if (message.text) return 'text';
  if (message.caption) return 'caption';
  return 'media';
}

// -------------------- 自动删除辅助函数 --------------------
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function scheduleDeletion(chatId, messageIds, delay = AUTO_DELETE_DELAY_MS, event = null) {
  if (!event) return;
  event.waitUntil((async () => {
    await sleep(delay);
    const ids = Array.isArray(messageIds) ? messageIds : [messageIds];
    for (const msgId of ids) {
      if (!msgId) continue;
      try {
        await deleteTelegramMessage(chatId, msgId);
      } catch (e) {
        console.warn(`[自动删除] 删除消息 ${msgId} 失败:`, e);
      }
    }
  })());
}

// 安全删除消息
async function safeDeleteMessage(chatId, messageId) {
  try {
    await deleteTelegramMessage(chatId, messageId);
  } catch (e) {
    console.warn(`[safeDeleteMessage] 删除消息 ${messageId} 失败:`, e);
  }
}

// -------------------- Telegram API wrapper --------------------
function apiUrl(methodName, params = null) {
  let query = ''
  if (params) {
    query = '?' + new URLSearchParams(params).toString()
  }
  return `https://api.telegram.org/bot${TOKEN}/${methodName}${query}`
}

const TELEGRAM_SAFE_RETRY_METHODS = new Set([
  'getChat', 'getChatMember', 'getUserProfilePhotos',
  'setMyCommands', 'setWebhook', 'answerCallbackQuery', 'deleteMessage'
]);

async function requestTelegram(methodName, body, params = null, timeoutMs = 10000) {
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(apiUrl(methodName, params), {
        ...(body || {}),
        signal: AbortSignal.timeout(timeoutMs)
      });
      const result = await res.json();
      // 429 表示请求未被处理，按 Telegram 给的 retry_after 等待后重试是安全的
      if (result && result.error_code === 429 && attempt < 2) {
        const retryAfter = Math.min(Number(result.parameters && result.parameters.retry_after) || 1, 10);
        await sleep(retryAfter * 1000);
        continue;
      }
      return result;
    } catch (err) {
      lastError = err;
      // 网络错误时请求可能已被处理，只对无副作用的方法重试，避免重复发送
      if (!TELEGRAM_SAFE_RETRY_METHODS.has(methodName) || attempt >= 2) throw err;
      await sleep(500 * (attempt + 1));
    }
  }
  throw lastError;
}

function makeReqBody(body){
  return {
    method:'POST',
    headers:{ 'content-type':'application/json' },
    body:JSON.stringify(body)
  }
}

// 旧字段 reply_to_message_id 在群组话题里可能不生效，统一转成 reply_parameters；
// allow_sending_without_reply 保证被引用消息已删除时也能正常发送（只是不带引用）
function normalizeReplyParams(msg = {}) {
  if (!msg.reply_to_message_id) return msg;
  const { reply_to_message_id, ...rest } = msg;
  return {
    ...rest,
    reply_parameters: { message_id: reply_to_message_id, allow_sending_without_reply: true }
  };
}

async function sendMessage(msg = {}) {
  try {
    const res = await requestTelegram('sendMessage', makeReqBody(normalizeReplyParams(msg)));
    console.log('[sendMessage] ok:', !!(res && res.ok));
    return res;
  } catch (err) {
    console.error('[sendMessage] error', err);
    throw err;
  }
}

// 发送消息到指定 chat，自动合并 extra 参数
async function sendToTarget(chatId, text, extra = {}) {
  return await sendMessage({ chat_id: chatId, text, ...extra });
}

// 发送消息到指定 chat 并指定话题 ID（如果有），自动合并 extra
async function sendToTargetWithThread(chatId, text, threadId, extra = {}) {
  if (threadId) {
    extra.message_thread_id = threadId;
  }
  return sendToTarget(chatId, text, extra);
}

// 发送消息并自动删除被回复消息和自身（3秒后）
async function replyAndDelete(chatId, text, replyToMsgId, threadId, event, extraOptions = {}) {
  const res = await sendToTarget(chatId, text, {
    reply_to_message_id: replyToMsgId,
    message_thread_id: threadId,
    ...extraOptions
  });
  if (res && res.ok && res.result && event) {
    scheduleDeletion(chatId, [replyToMsgId, res.result.message_id], AUTO_DELETE_DELAY_MS, event);
  }
  return res;
}

function copyMessage(msg = {}){
  return requestTelegram('copyMessage', makeReqBody(normalizeReplyParams(msg)))
}

async function editMessageText(msg = {}) {
  try {
    const res = await requestTelegram('editMessageText', makeReqBody(msg));
    console.log('[editMessageText] ok:', !!(res && res.ok));
    return res;
  } catch (err) {
    console.error('[editMessageText] error', err);
    if (err && err.description && err.description.includes('message is not modified')) {
      return { ok: true };
    }
    throw err;
  }
}

async function editMessageCaption(msg = {}) {
  try {
    const res = await requestTelegram('editMessageCaption', makeReqBody(msg));
    console.log('[editMessageCaption] ok:', !!(res && res.ok));
    return res;
  } catch (err) {
    console.error('[editMessageCaption] error', err);
    if (err && err.description && err.description.includes('message is not modified')) {
      return { ok: true };
    }
    throw err;
  }
}

async function editMessageMedia(msg = {}) {
  try {
    const res = await requestTelegram('editMessageMedia', makeReqBody(msg));
    console.log('[editMessageMedia] ok:', !!(res && res.ok));
    return res;
  } catch (err) {
    console.error('[editMessageMedia] error', err);
    if (err && err.description && err.description.includes('message is not modified')) {
      return { ok: true };
    }
    throw err;
  }
}

async function editMessageReplyMarkup(msg = {}) {
  try {
    const res = await requestTelegram('editMessageReplyMarkup', makeReqBody(msg));
    console.log('[editMessageReplyMarkup] ok:', !!(res && res.ok));
    return res;
  } catch (err) {
    console.error('[editMessageReplyMarkup] error', err);
    if (err && err.description && err.description.includes('message is not modified')) {
      return { ok: true };
    }
    throw err;
  }
}

// ---------- 封装删除消息 ----------
async function deleteTelegramMessage(chatId, messageId) {
  return requestTelegram('deleteMessage', makeReqBody({ chat_id: chatId, message_id: messageId }));
}

// ---------- 封装 answerCallbackQuery ----------
async function answerCallbackQuery(queryId, text = null, showAlert = false) {
  const body = { callback_query_id: queryId };
  if (text) { body.text = text; body.show_alert = showAlert; }
  return requestTelegram('answerCallbackQuery', makeReqBody(body));
}

// 辅助函数：从消息中提取媒体信息
function extractMediaFromMessage(msg) {
  if (msg.photo) {
    const largest = msg.photo.reduce((a, b) => (a.file_size > b.file_size ? a : b), msg.photo[0]);
    return { type: 'photo', file_id: largest.file_id };
  }
  if (msg.video) return { type: 'video', file_id: msg.video.file_id };
  if (msg.animation) return { type: 'animation', file_id: msg.animation.file_id };
  if (msg.audio) return { type: 'audio', file_id: msg.audio.file_id };
  if (msg.document) return { type: 'document', file_id: msg.document.file_id };
  if (msg.sticker) return { type: 'sticker', file_id: msg.sticker.file_id };
  if (msg.voice) return { type: 'voice', file_id: msg.voice.file_id };
  return null;
}

function generateKeyboard(options) {
  return {
    reply_markup: {
      inline_keyboard: options.map(option => [{
        text: option.text,
        callback_data: option.callback_data
      }])
    }
  };
}

function generateAdminCommandKeyboard(uid, nicknamePlain, mode = 'private') {
  const commonRows = [
    [
      { text: '查看昵称', callback_data: `search_${uid}` },
      { text: '屏蔽用户', callback_data: `block_${uid}` }
    ],
    [
      { text: '解除屏蔽', callback_data: `unblock_${uid}` },
      { text: '检查屏蔽', callback_data: `checkblock_${uid}` }
    ],
    [
      { text: '添加骗子', callback_data: `fraud_${uid}` },
      { text: '移除骗子', callback_data: `unfraud_${uid}` }
    ],
    [
      { text: '查看骗子列表', callback_data: `list_${uid}` },
      { text: '查看屏蔽列表', callback_data: `blocklist_${uid}` }
    ]
  ];

  let additionalRows;
  if (mode === 'group') {
    additionalRows = [
      [{ text: '消息过滤面板', callback_data: `filter_open_${uid}` }],
      [{ text: '内容防护面板', callback_data: `guard_open_${uid}` }],
      [{ text: '结束会话', callback_data: `end_${uid}` }]
    ];
  } else {
    additionalRows = [
      [{ text: '消息过滤面板', callback_data: `filter_open_${uid}` }],
      [{ text: '内容防护面板', callback_data: `guard_open_${uid}` }],
      [{ text: `选择 ${nicknamePlain}`, callback_data: `select_${uid}` }],
      [{ text: `取消 ${nicknamePlain}`, callback_data: `cancel_${uid}` }]
    ];
  }

  const rows = [...commonRows, ...additionalRows];
  return { reply_markup: { inline_keyboard: rows } };
}

// -------------------- 消息映射存储 --------------------
// KV 是最终一致的：刚写入的映射在其他节点可能要几十秒才读得到，
// 对方马上引用回复时就会查不到映射、引用丢失。内存缓存一份，
// 同一 Worker 实例内刚转发的消息引用回复可直接命中。
const messageMappingCache = new Map(); // key -> { data, expires }

function cacheMessageMapping(key, data) {
  if (messageMappingCache.size > 1000) {
    const now = Date.now();
    for (const [k, v] of messageMappingCache) {
      if (v.expires <= now) messageMappingCache.delete(k);
    }
    if (messageMappingCache.size > 1000) {
      messageMappingCache.delete(messageMappingCache.keys().next().value);
    }
  }
  messageMappingCache.set(key, { data, expires: Date.now() + 3600 * 1000 });
}

function getCachedMessageMapping(key) {
  const hit = messageMappingCache.get(key);
  if (!hit) return null;
  if (hit.expires <= Date.now()) {
    messageMappingCache.delete(key);
    return null;
  }
  return hit.data;
}

async function saveMessageMapping(sourceChatId, sourceMsgId, targetChatId, targetMsgId, msgType = 'text', mediaType = null, hasReplyMarkup = false) {
  const key = `msg_map_${sourceChatId}_${sourceMsgId}`;
  const data = {
    target_chat_id: targetChatId,
    target_message_id: targetMsgId,
    type: msgType,
    media_type: mediaType,
    has_reply_markup: hasReplyMarkup
  };
  cacheMessageMapping(key, data);
  await setJson(key, data);
  const reverseKey = `msg_map_rev_${targetChatId}_${targetMsgId}`;
  const reverseData = { source_chat_id: sourceChatId, source_message_id: sourceMsgId, type: msgType, media_type: mediaType };
  cacheMessageMapping(reverseKey, reverseData);
  await setJson(reverseKey, reverseData);
  console.log(`[映射保存] ${sourceChatId}:${sourceMsgId} -> ${targetChatId}:${targetMsgId} (type: ${msgType}, media: ${mediaType})`);
}

async function getTargetMessage(sourceChatId, sourceMsgId) {
  const key = `msg_map_${sourceChatId}_${sourceMsgId}`;
  let data = getCachedMessageMapping(key);
  if (!data) {
    data = await getJson(key);
    if (data) cacheMessageMapping(key, data);
  }
  console.log(`[映射查询] ${sourceChatId}:${sourceMsgId} -> ${data ? JSON.stringify(data) : 'null'}`);
  return data;
}

async function getSourceMessage(targetChatId, targetMsgId) {
  const key = `msg_map_rev_${targetChatId}_${targetMsgId}`;
  let data = getCachedMessageMapping(key);
  if (!data) {
    data = await getJson(key);
    if (data) cacheMessageMapping(key, data);
  }
  return data;
}

// -------------------- 辅助：从回复消息反查访客 ID --------------------
// 直接用反向映射的 source_chat_id，不再单独存一份访客映射（省一次 KV 写）；
// 旧版 msg-map- 键只读兼容，过期后自然消失
async function getGuestIdFromReply(replyMsgId, replyChatId) {
  if (replyChatId) {
    const rev = await getSourceMessage(replyChatId, replyMsgId);
    if (rev && rev.source_chat_id) return rev.source_chat_id;
  }
  return await getJson('msg-map-' + replyMsgId);
}

// -------------------- 多管理员状态隔离 --------------------
async function saveChatSession(adminId, target) {
  const key = `chatSession_${adminId}`;
  await setJson(key, { target, timestamp: Date.now() });
}

async function generateRecentChatButtons(adminId) {
  const recentChatTargets = await getRecentChatTargets(adminId);
  const buttons = await Promise.all(recentChatTargets.map(async chatId => {
    const nickname = await getDisplayName(chatId, false);
    return {
      text: `发给：${nickname}`,
      callback_data: `select_${chatId}`
    };
  }));
  return generateKeyboard(buttons);
}

async function saveRecentChatTargets(adminId, chatId) {
  const key = `recentChatTargets_${adminId}`;
  const oldList = (await getJson(key) || []).map(id => id.toString());
  let recentChatTargets = oldList.filter(id => id !== chatId.toString());
  recentChatTargets.unshift(chatId.toString());
  if (recentChatTargets.length > MAX_RECENT_TARGETS) {
    recentChatTargets.pop();
  }
  if (JSON.stringify(recentChatTargets) === JSON.stringify(oldList)) return; // 顺序没变就不写 KV
  await setJson(key, recentChatTargets);
}

async function getRecentChatTargets(adminId) {
  const key = `recentChatTargets_${adminId}`;
  return (await getJson(key) || []).map(id => id.toString());
}

async function getCurrentChatTarget(adminId) {
  const key = `currentChatTarget_${adminId}`;
  const data = await getJson(key);
  return data ? data.target : null;
}

async function setCurrentChatTarget(adminId, target) {
  const key = `currentChatTarget_${adminId}`;
  const existing = await getJson(key);
  if (existing && String(existing.target) === String(target) &&
      existing.ts && Date.now() - existing.ts < 10 * 60 * 1000) {
    return; // 目标没变且 TTL 还够用，不写 KV
  }
  await setJson(key, { target: String(target), ts: Date.now() }, { expirationTtl: CURRENT_TARGET_TTL });
}

async function savePendingMessage(adminId, message, messageIds = null) {
  const key = `pending_msg_${adminId}`;
  const data = {
    chat_id: message.chat.id,
    message_id: message.message_id,
    message_ids: messageIds && messageIds.length > 1 ? messageIds : null,
    text: message.text || null,
    hasMedia: !!(message.photo || message.video || message.document || message.audio),
  };
  await setJson(key, data, { expirationTtl: PENDING_MSG_TTL });
}

async function consumePendingMessage(adminId) {
  const key = `pending_msg_${adminId}`;
  const data = await getJson(key);
  if (data) {
    await deleteKey(key);
    return data;
  }
  return null;
}

// 屏蔽列表操作
async function isUserBlocked(userId) {
  const blockedList = await getJson(BLOCKED_USERS_KV_KEY) || [];
  return blockedList.includes(String(userId));
}

// 被屏蔽后只提示一次，之后静默；解除屏蔽或重新屏蔽时重置提示状态
const blockedNotifiedCache = new Set();

async function resetBlockedNotice(userId) {
  blockedNotifiedCache.delete(String(userId));
  await deleteKey('blocked-notified-' + userId);
}

async function notifyBlockedOnce(userId) {
  const uidStr = String(userId);
  if (blockedNotifiedCache.has(uidStr)) return;
  blockedNotifiedCache.add(uidStr); // 先占位，避免并发消息重复提示
  try {
    if (await nfd.get('blocked-notified-' + uidStr)) return;
    const res = await sendToTarget(userId, '🙏 抱歉，您已被屏蔽，无法发送消息');
    if (res && res.ok) {
      await nfd.put('blocked-notified-' + uidStr, '1');
    } else {
      blockedNotifiedCache.delete(uidStr); // 发送失败，下次再试
    }
  } catch (err) {
    blockedNotifiedCache.delete(uidStr);
    console.warn('[屏蔽提示] 发送失败:', err);
  }
}

async function blockUser(userId) {
  let blockedList = await getJson(BLOCKED_USERS_KV_KEY) || [];
  if (!blockedList.includes(String(userId))) {
    blockedList.push(String(userId));
    await setJson(BLOCKED_USERS_KV_KEY, blockedList);
    await resetBlockedNotice(userId);
  }
}

async function unblockUser(userId) {
  let blockedList = await getJson(BLOCKED_USERS_KV_KEY) || [];
  const idx = blockedList.indexOf(String(userId));
  if (idx !== -1) {
    blockedList.splice(idx, 1);
    await setJson(BLOCKED_USERS_KV_KEY, blockedList);
    await resetBlockedNotice(userId);
    const counts = await getJson('guardHitCounts') || {};
    if (counts[String(userId)]) { delete counts[String(userId)]; await setJson('guardHitCounts', counts); }
  }
}

async function getBlockedUsers() {
  return await getJson(BLOCKED_USERS_KV_KEY) || [];
}

// 本地骗子列表操作
async function getLocalFraudList() {
  return await getJson(FRAUD_LIST_KV_KEY) || [];
}

async function addLocalFraud(userId) {
  let list = await getLocalFraudList();
  if (!list.includes(String(userId))) {
    list.push(String(userId));
    await setJson(FRAUD_LIST_KV_KEY, list);
  }
}

async function removeLocalFraud(userId) {
  let list = await getLocalFraudList();
  const idx = list.indexOf(String(userId));
  if (idx !== -1) {
    list.splice(idx, 1);
    await setJson(FRAUD_LIST_KV_KEY, list);
  }
}

// ---------- 获取当前北京时间字符串 ----------
function getBeijingTimeString() {
  const now = new Date();
  const beijingTime = new Date(now.getTime() + 8 * 3600 * 1000);
  const year = beijingTime.getUTCFullYear();
  const month = String(beijingTime.getUTCMonth() + 1).padStart(2, '0');
  const day = String(beijingTime.getUTCDate()).padStart(2, '0');
  const hours = String(beijingTime.getUTCHours()).padStart(2, '0');
  const minutes = String(beijingTime.getUTCMinutes()).padStart(2, '0');
  const seconds = String(beijingTime.getUTCSeconds()).padStart(2, '0');
  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
}

function beijingStringToTimestamp(beijingStr) {
  const match = beijingStr.match(/(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})/);
  if (!match) return null;
  const year = parseInt(match[1], 10);
  const month = parseInt(match[2], 10) - 1;
  const day = parseInt(match[3], 10);
  const hour = parseInt(match[4], 10);
  const minute = parseInt(match[5], 10);
  const second = parseInt(match[6], 10);
  return Date.UTC(year, month, day, hour - 8, minute, second);
}

// 通用缓存更新函数
async function fetchAndCache(cacheKey, cacheTimeKey, fetchFn, ttl) {
  const now = Date.now();
  let lastUpdateStr = await nfd.get(cacheTimeKey);
  let cachedData = await nfd.get(cacheKey);
  
  let lastUpdate = null;
  if (lastUpdateStr) {
    lastUpdate = beijingStringToTimestamp(lastUpdateStr);
    if (isNaN(lastUpdate)) lastUpdate = null;
  }
  
  let needUpdate = false;
  if (!cachedData) {
    needUpdate = true;
  } else if (!lastUpdate || (now - lastUpdate) > ttl * 1000) {
    needUpdate = true;
  }
  
  if (needUpdate) {
    console.log(`[fetchAndCache] 需要更新 ${cacheKey}，开始拉取远程数据...`);
    try {
      const data = await fetchFn();
      await nfd.put(cacheKey, data);
      const beijingTimeStr = getBeijingTimeString();
      await nfd.put(cacheTimeKey, beijingTimeStr);
      console.log(`[fetchAndCache] 已更新 ${cacheKey}，更新时间: ${beijingTimeStr}`);
      return data;
    } catch (err) {
      console.error(`[fetchAndCache] 拉取失败，使用旧缓存`, err);
      if (cachedData) return cachedData;
      throw err;
    }
  }
  
  console.log(`[fetchAndCache] 使用缓存中的 ${cacheKey}`);
  return cachedData;
}

// 拉取远程文本：查状态码并设超时，错误页面不能被当数据缓存
async function fetchRemoteText(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`远程拉取失败: HTTP ${response.status} ${url}`);
  return await response.text();
}

// 远程骗子库缓存
async function getFraudSet() {
  const data = await fetchAndCache(
    FRAUD_CACHE_KV_KEY,
    FRAUD_CACHE_TIME_KV_KEY,
    async () => {
      const text = await fetchRemoteText(fraudDb);
      const lines = text.split('\n').map(v => v.trim()).filter(v => /^\d+$/.test(v));
      if (lines.length === 0) throw new Error('远程骗子库为空或格式不正确');
      return JSON.stringify(lines);
    },
    FRAUD_CACHE_TTL
  );
  return new Set(JSON.parse(data));
}

async function isFraud(id){
  id = id.toString();
  const localList = await getLocalFraudList();
  if (localList.includes(id)) return true;
  try {
    const fraudSet = await getFraudSet();
    return fraudSet.has(id);
  } catch (err) {
    console.error('[isFraud] 远程骗子库不可用，仅按本地库判断:', err);
    return false;
  }
}

// 启动消息缓存
async function getStartMessage() {
  try {
    const text = await fetchAndCache(
      START_MSG_CACHE_KV_KEY,
      START_MSG_CACHE_TIME_KV_KEY,
      async () => {
        const remote = await fetchRemoteText(startMsgUrl);
        if (!remote.trim()) throw new Error('远程启动消息为空');
        return remote;
      },
      START_MSG_CACHE_TTL
    );
    return text && text.trim() ? text : '';
  } catch (err) {
    console.error('[getStartMessage] 远程启动消息不可用，不发送启动消息:', err);
    return '';
  }
}

// 发送启动消息；远程文案不可用时不发空消息
async function sendStartMessage(chatId) {
  const text = await getStartMessage();
  if (text) await sendToTarget(chatId, text);
}

// ================= 模式配置加载与保存 =================
async function getCurrentMode() {
  const mode = await nfd.get(MODE_KV_KEY);
  return mode === 'group' ? 'group' : 'private';
}

async function setCurrentMode(mode) {
  await nfd.put(MODE_KV_KEY, mode);
}

async function getGroupChatId() {
  // KV 中 /setgroup 设置的值优先，环境变量只作默认值
  const gid = await nfd.get(GROUP_CHAT_ID_KV_KEY);
  return gid || DEFAULT_GROUP_CHAT_ID || null;
}

async function setGroupChatId(gid) {
  await nfd.put(GROUP_CHAT_ID_KV_KEY, gid);
}

let configLoadedPromise = null;
async function ensureConfigLoaded() {
  if (!configLoadedPromise) {
    configLoadedPromise = (async () => {
      console.log('[ensureConfigLoaded] 配置加载完成');
    })();
  }
  await configLoadedPromise;
}

// ================= 群组话题管理 =================
async function createForumTopic(chatId, name, userId) {
  const topicName = `${name} | ${userId}`;
  const response = await requestTelegram('createForumTopic', makeReqBody({
    chat_id: chatId,
    name: topicName
  }));
  if (response.ok && response.result) {
    return response.result.message_thread_id;
  } else {
    console.error('创建话题失败:', response);
    return null;
  }
}

const topicCreationLocks = new Map(); // userId -> 创建话题的 Promise
let lastIdleSweepAt = 0;

// 记录话题创建时间；已存在但没记录的话题从首次见到时开始计时（给满 7 天）
async function recordTopicCreated(topicId, userId) {
  if (!topicId) return;
  const key = 'topic_created_' + topicId;
  if (!(await getJson(key))) {
    await setJson(key, { uid: userId, ts: Date.now() }, { expirationTtl: (IDLE_TOPIC_DAYS + 1) * 24 * 3600 });
  }
}

// 清扫超期话题：管理员发消息时顺带检查，每 6 小时最多一次
async function sweepIdleTopics() {
  const now = Date.now();
  if (now - lastIdleSweepAt < 6 * 3600000) return;
  lastIdleSweepAt = now;
  try {
    const config = await getGuardConfig();
    if (!config.idleTopic) return;
    if ((await getCurrentMode()) !== 'group') return;
    let cursor = undefined;
    do {
      const listOptions = { prefix: 'topic_created_', limit: 100 };
      if (cursor) listOptions.cursor = cursor;
      const list = await nfd.list(listOptions);
      for (const key of list.keys) {
        const rec = await getJson(key.name);
        if (rec && rec.uid && now - (rec.ts || 0) > IDLE_TOPIC_DAYS * 24 * 3600000) {
          await clearUserTopicMapping(rec.uid);
          await deleteKey(key.name);
          console.log('[闲置话题] 已删除创建超期话题，用户', rec.uid);
        }
      }
      cursor = list.cursor;
    } while (cursor);
  } catch (e) {
    console.error('[闲置话题] 清扫失败:', e);
  }
}

async function ensureUserTopic(userId, displayName) {
  const key = String(userId);
  if (topicCreationLocks.has(key)) return topicCreationLocks.get(key);
  const promise = (async () => {
    const groupChatId = await getGroupChatId();
    let topicId = await getJson('user_topic_' + userId);
    if (!topicId && groupChatId) {
      topicId = await createForumTopic(groupChatId, displayName, userId);
      if (topicId) {
        await setJson('user_topic_' + userId, topicId);
        await setJson('topic_user_' + topicId, userId);
      }
    }
    if (topicId) await recordTopicCreated(topicId, userId);
    return topicId;
  })();
  topicCreationLocks.set(key, promise);
  try {
    return await promise;
  } finally {
    if (topicCreationLocks.get(key) === promise) topicCreationLocks.delete(key);
  }
}

// ---------- 统一发送管理员操作界面（支持私聊和群组话题） ----------
async function sendAdminInterface(userId, targetChatId, threadId, mode) {
  const userInfo = await getUserInfo(userId);
  const nicknamePlain = userInfo
    ? `${userInfo.first_name || ''} ${userInfo.last_name || ''}`.trim() || `UID:${userId}`
    : `UID:${userId}`;
  const nicknameEsc = escapeMarkdown(nicknamePlain);
  const usernameRaw = userInfo?.username ? `@${userInfo.username}` : null;
  const usernameEsc = usernameRaw ? escapeMarkdown(usernameRaw) : null;

  let text = `👤：[*${nicknameEsc}*](tg://user?id=${userId})`;
  if (usernameEsc) {
    text += `\n🏷️：${usernameEsc}`;
  }
  text += `\n🆔：${userId}`;
  
  if (await isFraud(userId)) {
    text += `\n\n⚠️ *请注意，该用户是骗子！*`;
  }

  const extra = {
    parse_mode: 'MarkdownV2',
    ...generateAdminCommandKeyboard(userId, nicknamePlain, mode)
  };
  if (threadId) extra.message_thread_id = threadId;
  await sendToTarget(targetChatId, text, extra);
}

// ---------- 在话题中发送管理按钮（兼容旧调用） ----------
async function sendAdminButtonsInTopic(topicId, userId) {
  const groupChatId = await getGroupChatId();
  if (!groupChatId) return;
  await sendAdminInterface(userId, groupChatId, topicId, 'group');
}

async function forwardUserMessageToTopic(userId, topicId, message) {
  const groupChatId = await getGroupChatId();
  if (!groupChatId) {
    console.error('[转发] 未设置群组ID');
    return;
  }
  const result = await forwardMessageToChat(message, groupChatId, null, { message_thread_id: topicId });
  if (!result.ok) {
    console.error('[转发] 复制消息失败:', result.error);
  }
  return result;
}

async function initUserTopicIfNeeded(userId) {
  const currentMode = await getCurrentMode();
  const groupChatId = await getGroupChatId();
  if (currentMode !== 'group' || !groupChatId) return;

  let topicId = await getJson('user_topic_' + userId);
  if (topicId) {
    const isInitialized = await nfd.get('topic_initialized_' + topicId);
    if (isInitialized) return;
  }

  const nicknamePlain = await getDisplayName(userId, false);
  topicId = await ensureUserTopic(userId, nicknamePlain);
  if (topicId) {
    await sendAdminButtonsInTopic(topicId, userId);
    await nfd.put('topic_initialized_' + topicId, '1');
    console.log(`[初始化] 为用户 ${userId} 创建话题 ${topicId} 并发送管理按钮`);
  }
}

// ================= 验证模块 =================
function randInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function createMathQuestion() {
  const operations = [
    { symbol: '+', name: '加' },
    { symbol: '-', name: '减' },
    { symbol: '×', name: '乘' },
    { symbol: '÷', name: '除' }
  ];
  
  const operation = operations[randInt(0, operations.length - 1)];
  
  let A, B, result, expr;
  
  switch (operation.symbol) {
    case '+':
      A = randInt(1, 50);
      B = randInt(1, 50);
      result = A + B;
      expr = `${A} + ${B}`;
      break;
    case '-':
      A = randInt(2, 100);
      B = randInt(1, A - 1);
      result = A - B;
      expr = `${A} - ${B}`;
      break;
    case '×':
      A = randInt(1, 12);
      B = randInt(1, 12);
      result = A * B;
      expr = `${A} × ${B}`;
      break;
    case '÷':
      B = randInt(2, 12);
      result = randInt(1, 12);
      A = B * result;
      expr = `${A} ÷ ${B}`;
      break;
    default:
      A = randInt(1, 50);
      B = randInt(1, 50);
      result = A + B;
      expr = `${A} + ${B}`;
  }
  
  return { expr, value: result };
}

function shuffleArray(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

async function deleteOldVerifyMsg(chatId) {
  try {
    const key = 'verify-' + chatId;
    const v = await getJson(key);
    if (v && v.message_id) {
      await safeDeleteMessage(chatId, v.message_id);
    }
    await deleteKey(key);
  } catch (e) {
    console.warn('[deleteOldVerifyMsg] failed', e);
  }
}

function oneLineKeyboardForOptions(chatId, options) {
  return {
    reply_markup: {
      inline_keyboard: [ options.map(opt => ({ text: opt.text, callback_data: opt.callback_data })) ]
    }
  };
}

// ---------- 发送锁定提示 ----------
async function sendLockMessage(userId, until) {
  const remainMs = until - Date.now();
  const minutes = Math.floor(remainMs / 60000);
  const seconds = Math.floor((remainMs % 60000) / 1000);
  const bj = new Date(until).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
  await sendToTarget(userId, `验证失败次数(含超时)已达到 ${VERIFY_MAX_ATTEMPTS} 次，您被限制再次验证。\n还剩 ${minutes} 分 ${seconds} 秒\n解封时间 ${bj} 后再试`);
}

// ---------- 检查是否被锁定 ----------
async function isVerifyLocked(userId) {
  const lockVal = await getJson('verify-lock-' + userId);
  if (lockVal && Number(lockVal) > Date.now()) {
    await sendLockMessage(userId, Number(lockVal));
    return true;
  }
  return false;
}

// 处理验证超时并累计失败次数
async function handleExpiredVerification(userId) {
  if (await isVerifyLocked(userId)) return true;

  const key = 'verify-' + userId;
  const recRaw = await nfd.get(key);
  if (!recRaw) return false;
  
  const rec = JSON.parse(recRaw);
  if (Date.now() <= rec.expires) return false;
  
  const attemptKey = 'verify-attempts-' + userId;
  let attempts = await getJson(attemptKey) || 0;
  attempts++;
  await setJson(attemptKey, attempts);
  
  await deleteOldVerifyMsg(userId);
  
  if (attempts >= VERIFY_MAX_ATTEMPTS) {
    const until = await lockUser(userId);
    await deleteKey(attemptKey);
    await sendLockMessage(userId, until);
    return true;
  } else {
    await sendToTarget(userId, '验证已超时，请重新验证。');
    await sendVerify(userId);
    return true;
  }
}

async function sendVerify(chatId) {
  if (await isVerifyLocked(chatId)) return;

  await deleteOldVerifyMsg(chatId);

  const q = createMathQuestion();
  const correct = q.value;
  const options = new Set();
  options.add(String(correct));
  while (options.size < VERIFY_OPTIONS_COUNT) {
    const delta = randInt(-5, 5);
    let candidate = correct + delta;
    if (candidate <= 0) candidate = randInt(1, 10);
    if (candidate === correct) candidate += randInt(1, 3);
    options.add(String(candidate));
  }
  
  const optsArr = Array.from(options);
  shuffleArray(optsArr);
  const correctIndex = optsArr.findIndex(x => String(x) === String(correct));

  const btns = optsArr.map((t, idx) => ({
    text: t,
    callback_data: `verify_${chatId}_${idx}`
  }));

  const text = `请先通过验证（${VERIFY_TIMEOUT_SECONDS} 秒内回答）:\n${q.expr} = ?\n（错误或超时${VERIFY_MAX_ATTEMPTS}次将被锁定${VERIFY_LOCK_HOURS}小时）`;

  const sent = await sendToTarget(chatId, text, oneLineKeyboardForOptions(chatId, btns));

  const key = 'verify-' + chatId;
  const rec = {
    expr: q.expr,
    correct: String(correct),
    options: optsArr,
    correctIndex,
    message_id: sent && sent.result ? sent.result.message_id : (sent && sent.message_id) || null,
    expires: Date.now() + VERIFY_TIMEOUT_SECONDS * 1000
  };
  await setJson(key, rec);
}

async function lockUser(chatId) {
  const lockKey = 'verify-lock-' + chatId;
  const until = Date.now() + VERIFY_LOCK_HOURS * 60 * 60 * 1000;
  await setJson(lockKey, until, { expirationTtl: VERIFY_LOCK_HOURS * 3600 });
  return until;
}

// ================= 验证流程封装 =================
async function ensureVerifiedOrPrompt(userId) {
  if (await isVerified(userId)) return true;
  if (await isVerifyLocked(userId)) return false;
  const expiredHandled = await handleExpiredVerification(userId);
  if (!expiredHandled) await sendVerify(userId);
  return false;
}

// ================= 清理用户话题映射并删除实际话题 =================
async function clearUserTopicMapping(userId) {
  try {
    const groupChatId = await getGroupChatId();
    const topicId = await getJson('user_topic_' + userId);
    if (topicId) {
      if (groupChatId) {
        try {
          const delRes = await requestTelegram('deleteForumTopic', makeReqBody({
            chat_id: groupChatId,
            message_thread_id: topicId
          }));
          if (delRes.ok) {
            console.log(`[清理] 成功删除群组 ${groupChatId} 中的话题 ${topicId}（用户 ${userId}）`);
          } else {
            console.warn(`[清理] 删除话题 ${topicId} 失败:`, delRes);
          }
        } catch (e) {
          console.error(`[清理] 调用 deleteForumTopic 异常:`, e);
        }
      }
      await deleteKey('user_topic_' + userId);
      await deleteKey('topic_user_' + topicId);
      await deleteKey('topic_initialized_' + topicId);
      console.log(`[清理] 已删除用户 ${userId} 的话题映射 (话题ID: ${topicId})`);
    }
  } catch (e) {
    console.error(`[清理] 删除用户 ${userId} 话题映射失败:`, e);
  }
}

// ================= 清理所有用户话题 =================
async function clearAllUserTopics() {
  let cursor = undefined;
  let deletedCount = 0;
  do {
    const listOptions = { prefix: 'user_topic_', limit: 100 };
    if (cursor) listOptions.cursor = cursor;
    const list = await nfd.list(listOptions);
    for (const key of list.keys) {
      const userId = key.name.replace('user_topic_', '');
      await clearUserTopicMapping(userId);
      deletedCount++;
    }
    cursor = list.cursor;
  } while (cursor);
  return deletedCount;
}

// ================= isVerified：验证有效期 =================
async function isVerified(chatId) {
  const key = 'verified-' + chatId;
  const v = await getJson(key);
  if (!v) return false;
  const ts = Number(v);
  if (!ts) return false;
  if (Date.now() - ts < VERIFIED_TTL_DAYS * 24 * 3600 * 1000) return true;
  await deleteKey(key);
  return false;
}

async function setVerified(chatId) {
  await setJson('verified-' + chatId, Date.now(), { expirationTtl: VERIFIED_TTL_DAYS * 24 * 3600 });
}

// ================= 消息过滤模块 =================
function detectMessageType(message) {
  if (!message) return 'unknown';
  if (message.text !== undefined && message.text !== null) return 'text';
  if (message.photo) return 'photo';
  if (message.video) return 'video';
  if (message.animation) return 'animation';
  if (message.audio) return 'audio';
  if (message.document) return 'document';
  if (message.sticker) return 'sticker';
  if (message.voice) return 'voice';
  if (message.video_note) return 'video_note';
  if (message.venue) return 'venue'; // 地点消息同时带 location，必须先于位置判断
  if (message.location) return 'location';
  if (message.contact) return 'contact';
  if (message.poll) return 'poll';
  if (message.dice) return 'dice';
  if (message.game) return 'game';
  if (message.story) return 'story';
  if (message.paid_media) return 'paid_media';
  if (message.checklist) return 'checklist';
  if (message.gift || message.unique_gift) return 'gift';
  if (message.invoice) return 'invoice';
  if (message.successful_payment || message.refunded_payment) return 'payment';
  if (message.web_app_data) return 'web_app_data';
  if (message.users_shared) return 'users_shared';
  if (message.chat_shared) return 'chat_shared';
  if (message.passport_data) return 'passport_data';
  return 'unknown';
}

// 过滤配置内存缓存 60 秒，避免每条访客消息都读一次 KV；
// 面板修改时同步刷新本实例缓存，其他实例最长 60 秒后生效
const BLOCKED_TYPES_CACHE_TTL_MS = 60000;
let blockedTypesCache = null;
let blockedTypesCacheAt = 0;

async function getBlockedMsgTypes() {
  if (blockedTypesCache && Date.now() - blockedTypesCacheAt < BLOCKED_TYPES_CACHE_TTL_MS) {
    return [...blockedTypesCache];
  }
  const list = await getJson(BLOCKED_MSG_TYPES_KV_KEY) || [];
  blockedTypesCache = [...list];
  blockedTypesCacheAt = Date.now();
  return [...list];
}

async function setBlockedMsgTypes(list) {
  await setJson(BLOCKED_MSG_TYPES_KV_KEY, list);
  blockedTypesCache = [...list];
  blockedTypesCacheAt = Date.now();
}

// 拦截提示去重：同一用户同一类型 60 秒内只提示一次，避免相册逐张刷屏
const FILTER_NOTICE_WINDOW_MS = 60000;
const filterNoticeAt = new Map(); // `${userId}:${type}` -> 上次提示时间

function shouldNotifyFilterBlocked(userId, type) {
  const now = Date.now();
  const key = `${userId}:${type}`;
  const last = filterNoticeAt.get(key) || 0;
  if (now - last < FILTER_NOTICE_WINDOW_MS) return false;
  filterNoticeAt.set(key, now);
  if (filterNoticeAt.size > 1000) {
    for (const [k, ts] of filterNoticeAt) {
      if (now - ts >= FILTER_NOTICE_WINDOW_MS) filterNoticeAt.delete(k);
    }
  }
  return true;
}

async function isMsgTypeBlocked(type) {
  const list = await getBlockedMsgTypes();
  return list.includes(type);
}

function buildFilterKeyboard(blockedList) {
  const types = Object.keys(MESSAGE_TYPE_LABELS);
  const rows = [];

  for (let i = 0; i < types.length; i += FILTER_BUTTONS_PER_ROW) {
    const row = [];
    for (let j = 0; j < FILTER_BUTTONS_PER_ROW && i + j < types.length; j++) {
      const type = types[i + j];
      const label = MESSAGE_TYPE_LABELS[type];
      const mark = blockedList.includes(type) ? '○' : '●';
      row.push({
        text: `${mark} ${label}`,
        callback_data: `filter_toggle_${type}`
      });
    }
    rows.push(row);
  }

  rows.push([
    { text: '全部允许', callback_data: 'filter_allow_all' },
    { text: '全部禁止', callback_data: 'filter_block_all' }
  ]);

  rows.push([
    { text: '关闭面板', callback_data: 'filter_close' }
  ]);

  return { inline_keyboard: rows };
}

function buildFilterPanelText(blockedList) {
  const typeOrder = Object.keys(MESSAGE_TYPE_LABELS);
  const blockedLabels = [...blockedList]
    .sort((a, b) => typeOrder.indexOf(a) - typeOrder.indexOf(b))
    .map(t => MESSAGE_TYPE_LABELS[t] || t)
    .join('、') || '无';
  return `🔎 消息过滤面板\n\n` +
         `● 允许   ○ 禁止\n` +
         `点击按钮可切换对应类型的拦截状态\n\n` +
         `当前已拦截（${blockedList.length}）：${blockedLabels}`;
}

// ---------- /filter 命令 ----------
async function handleFilterCommand(message, event, args, chatId, threadId, commandMsgId) {
  const blocked = await getBlockedMsgTypes();
  const opts = {
    reply_markup: buildFilterKeyboard(blocked)
  };
  if (threadId) opts.message_thread_id = threadId;

  const res = await sendToTarget(chatId, buildFilterPanelText(blocked), opts);

  if (event && commandMsgId) {
    scheduleDeletion(chatId, commandMsgId, AUTO_DELETE_DELAY_MS, event);
  }

  return res;
}

// ---------- 过滤按钮回调 ----------
async function handleFilterCallback(callbackQuery, type, event) {
  if (!MESSAGE_TYPE_LABELS[type]) {
    await answerCallbackQuery(callbackQuery.id, '未知消息类型', true);
    return;
  }
  const blocked = await getBlockedMsgTypes();
  const idx = blocked.indexOf(type);
  let nowBlocked;
  if (idx > -1) {
    blocked.splice(idx, 1);
    nowBlocked = false;
  } else {
    blocked.push(type);
    nowBlocked = true;
  }
  await setBlockedMsgTypes(blocked);

  const message = callbackQuery.message;
  try {
    await editMessageText({
      chat_id: message.chat.id,
      message_id: message.message_id,
      text: buildFilterPanelText(blocked),
      reply_markup: buildFilterKeyboard(blocked)
    });
  } catch (e) {
    console.error('[handleFilterCallback] edit failed', e);
  }

  await answerCallbackQuery(
    callbackQuery.id,
    `${nowBlocked ? '已禁止' : '已允许'}：${MESSAGE_TYPE_LABELS[type]}`
  );
}

// ---------- 全部允许 ----------
async function handleFilterAllowAllCallback(callbackQuery) {
  const current = await getBlockedMsgTypes();
  if (current.length === 0) {
    await answerCallbackQuery(callbackQuery.id, '已是全部允许');
    return;
  }
  await setBlockedMsgTypes([]);

  const message = callbackQuery.message;
  try {
    await editMessageText({
      chat_id: message.chat.id,
      message_id: message.message_id,
      text: buildFilterPanelText([]),
      reply_markup: buildFilterKeyboard([])
    });
  } catch (e) {
    console.error('[handleFilterAllowAllCallback] edit failed', e);
  }

  await answerCallbackQuery(callbackQuery.id, '已允许全部类型');
}

// ---------- 全部禁止 ----------
async function handleFilterBlockAllCallback(callbackQuery) {
  const allTypes = Object.keys(MESSAGE_TYPE_LABELS);
  const current = await getBlockedMsgTypes();
  if (allTypes.every(t => current.includes(t))) {
    await answerCallbackQuery(callbackQuery.id, '已是全部禁止');
    return;
  }
  await setBlockedMsgTypes(allTypes);

  const message = callbackQuery.message;
  try {
    await editMessageText({
      chat_id: message.chat.id,
      message_id: message.message_id,
      text: buildFilterPanelText(allTypes),
      reply_markup: buildFilterKeyboard(allTypes)
    });
  } catch (e) {
    console.error('[handleFilterBlockAllCallback] edit failed', e);
  }

  await answerCallbackQuery(callbackQuery.id, '已禁止全部类型');
}

// ---------- 关闭过滤面板 ----------
async function handleFilterCloseCallback(callbackQuery) {
  const message = callbackQuery.message;
  if (message && message.chat && message.message_id) {
    await safeDeleteMessage(message.chat.id, message.message_id);
    console.log(`[过滤面板] 已删除面板消息 ${message.chat.id}:${message.message_id}`);
  }
  await answerCallbackQuery(callbackQuery.id);
}


// ================= 内容防护（链接/敏感词/重复）与统计 =================
const GUARD_CONFIG_KV_KEY = 'guardConfig';
const recentGuestContent = new Map(); // `${userId}:${hash}` -> 上次发送时间

let guardConfigCache = null;
let guardConfigCacheAt = 0;

async function getGuardConfig() {
if (guardConfigCache && Date.now() - guardConfigCacheAt < 60000) {
return guardConfigCache;
}
const saved = await getJson(GUARD_CONFIG_KV_KEY) || {};
const config = {
link: saved.link!== false,
word: saved.word!== false,
dup: saved.dup!== false,
idleTopic: saved.idleTopic!== false,
customWords: Array.isArray(saved.customWords)? saved.customWords: [],
removedWords: Array.isArray(saved.removedWords)? saved.removedWords: [],
whitelist: Array.isArray(saved.whitelist)? saved.whitelist.map(String): []
};
guardConfigCache = config;
guardConfigCacheAt = Date.now();
return config;
}

async function setGuardConfig(config) {
await setJson(GUARD_CONFIG_KV_KEY, config);
guardConfigCache = config;
guardConfigCacheAt = Date.now();
}

// 远程敏感词库：仓库 data/sensitive words.md，每小时同步一次到 KV（cached_guard_words），
// 拉取失败用旧缓存；内存再缓存 60 秒，避免每条访客消息都读 KV
let remoteGuardWordsCache = null;
let remoteGuardWordsCacheAt = 0;

async function getRemoteGuardWords() {
  if (remoteGuardWordsCache && Date.now() - remoteGuardWordsCacheAt < 60000) {
    return remoteGuardWordsCache;
  }
  try {
    const data = await fetchAndCache(
      'cached_guard_words',
      'cached_guard_words_time',
      async () => {
        const text = await fetchRemoteText(guardWordsUrl);
        const lines = [...new Set(text.split('\n').map(v => v.trim()).filter(v => v && !v.startsWith('#')))];
        if (lines.length === 0) throw new Error('远程敏感词库为空或格式不正确');
        return JSON.stringify(lines);
      },
      GUARD_WORDS_CACHE_TTL
    );
    remoteGuardWordsCache = JSON.parse(data);
  } catch (err) {
    console.error('[敏感词] 远程词库不可用:', err);
    if (!remoteGuardWordsCache) remoteGuardWordsCache = [];
  }
  remoteGuardWordsCacheAt = Date.now();
  return remoteGuardWordsCache;
}

function effectiveGuardWords(config, remoteWords) {
const removed = new Set(config.removedWords.map(w => w.toLowerCase()));
const words = (remoteWords || []).filter(w => !removed.has(w.toLowerCase()));
for (const w of config.customWords) {
if (!words.some(x => x.toLowerCase() === w.toLowerCase())) words.push(w);
}
return words;
}

// 归一化：去空白和常见分隔符，让「刷 单」「加-微-信」这类插字广告也匹配得上
function normalizeForGuard(text) {
return String(text || '').toLowerCase().replace(/[\s\-_*·.。,，、/|\\:：;；!！?？~～'"“”‘’()（）\[\]<>《》]/g, '');
}

const LINK_REGEX = /(https?:\/\/|www\.|t\.me\/|telegram\.me\/|\b[a-z0-9][a-z0-9-]*\.(com|net|org|io|me|xyz|top|vip|cc|cn|site|online|link|app|dev|gg|tv|info|biz|club|shop|store|pro|live|fun|icu|buzz|work|life|world|today|asia|wang|ren|bet|casino|loan|win|bid|trade|click|download|stream|email|group|chat|bot|tg|su|ru|tk|pw|co|ly|gl|sh|to|im|fm|am|in|us|uk|de|jp|kr|hk|tw|sg|my|id|ph|vn|th|in)\b)/i;
const MENTION_REGEX = /@[A-Za-z0-9_]{5,}/;

function messageTextAndEntities(message) {
return {
text: message.text || message.caption || '',
entities: message.entities || message.caption_entities || []
};
}

function hasLinkOrMention(message) {
const { text, entities} = messageTextAndEntities(message);
if (entities.some(e => e.type === 'url' || e.type === 'text_link' || e.type === 'mention')) return true;
return LINK_REGEX.test(text) || MENTION_REGEX.test(text);
}

function extractLinkDetail(message) {
const { text, entities} = messageTextAndEntities(message);
for (const e of entities) {
if (e.type === 'text_link' && e.url) return e.url;
if ((e.type === 'url' || e.type === 'mention') && typeof e.offset === 'number') {
return text.slice(e.offset, e.offset + e.length);
}
}
const m = text.match(LINK_REGEX) || text.match(MENTION_REGEX);
return m ? m[0] : '';
}

// 敏感词匹配：普通词为子串匹配；词中带 *（任意 0~5 个字）或 ?（任意 1 个字）时按通配符匹配，
// 如 加*微信 可拦「加我微信」「加个微信」，贷款?批 可拦「贷款秒批」。
function guardWordMatches(normalized, word) {
if (!/[*?]/.test(word)) {
const w = normalizeForGuard(word);
return !!w && normalized.includes(w);
}
let pattern = '';
for (const ch of String(word)) {
if (ch === '*') pattern += '.{0,5}';
else if (ch === '?') pattern += '.';
else {
const c = normalizeForGuard(ch);
if (c) pattern += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
}
if (!pattern) return false;
try { return new RegExp(pattern).test(normalized); } catch { return false; }
}

async function findGuardWord(message, config) {
const { text} = messageTextAndEntities(message);
if (!text) return null;
const normalized = normalizeForGuard(text);
for (const word of effectiveGuardWords(config, await getRemoteGuardWords())) {
if (guardWordMatches(normalized, word)) return word;
}
return null;
}

function guestContentKey(message) {
const { text} = messageTextAndEntities(message);
const normalized = normalizeForGuard(text);
if (normalized.length >= 1) return 'text:' + normalized;
const rawText = String(text || '').trim();
if (rawText) return 'text:' + rawText;
const media = message.photo? message.photo[message.photo.length - 1]
: (message.video || message.document || message.animation || message.sticker ||
message.voice || message.audio || message.video_note || null);
if (media && media.file_unique_id) return 'media:' + media.file_unique_id;
return null;
}

// 昵称敏感词检查（验证之前执行，命中直接屏蔽）
async function checkNickGuard(message) {
const config = await getGuardConfig();
if (!config.word) return null;
if (config.whitelist.includes(String(message.from.id))) return null;
const from = message.from || {};
const nick = [from.first_name, from.last_name, from.username].filter(Boolean).join(' ');
const words = effectiveGuardWords(config, await getRemoteGuardWords());
if (nick) {
const normalizedNick = normalizeForGuard(nick);
for (const word of words) {
if (guardWordMatches(normalizedNick, word)) return { kind: 'nick', word};
}
}
// 个人简介检查：getChat 拉取，结果缓存 1 天，避免每条消息都查
try {
const uid = String(from.id);
if (!(await nfd.get('bioChecked-' + uid))) {
const res = await requestTelegram('getChat', makeReqBody({ chat_id: uid }));
const bio = res && res.ok && res.result ? (res.result.bio || '') : '';
if (bio) {
const normalizedBio = normalizeForGuard(bio);
for (const word of words) {
if (guardWordMatches(normalizedBio, word)) return { kind: 'nick', word: '简介:' + word};
}
}
await nfd.put('bioChecked-' + uid, '1', { expirationTtl: 86400 });
}
} catch (e) {
console.warn('[简介检查] 失败', e);
}
return null;
}

// 返回 { kind: 'link'|'word'|'dup'} 表示拦截，null 表示放行
async function checkContentGuard(message, options = {}) {
const config = await getGuardConfig();
if (config.whitelist.includes(String(message.from.id))) return null;
if (config.link && hasLinkOrMention(message)) return { kind: 'link', word: extractLinkDetail(message)};
if (config.word) { const hitWord = await findGuardWord(message, config); if (hitWord) return { kind: 'word', word: hitWord}; }
if (config.dup && options.checkDup!== false) {
const contentKey = guestContentKey(message);
if (contentKey) {
const key = `${message.from.id}:${contentKey}`;
const now = Date.now();
let prev = recentGuestContent.get(key) || null;
if (!prev) {
const savedDup = await getJson('dup-' + message.from.id);
if (savedDup && savedDup.k === contentKey) prev = { ts: savedDup.ts || 0, n: savedDup.n || 1 };
}
const streak = prev && now - prev.ts < DUP_WINDOW_MS ? prev.n + 1 : 1;
recentGuestContent.set(key, { ts: now, n: streak });
await setJson('dup-' + message.from.id, { k: contentKey, ts: now, n: streak }, { expirationTtl: 300 });
if (recentGuestContent.size > 2000) {
for (const [k, v] of recentGuestContent) {
if (now - v.ts >= DUP_WINDOW_MS) recentGuestContent.delete(k);
}
}
if (streak >= 2) return { kind: 'dup', word: String(message.text || message.caption || '').slice(0, 30), streak};
}
}
return null;
}

const GUARD_NOTICES = {
link: '🙏 抱歉，含链接或 @引流 的消息已被拦截',
word: '🙏 抱歉，该消息含敏感词，已被拦截',
dup: '🙏 抱歉，请勿重复发送相同内容',
};

// 最近拦截记录：存 KV guardLog（永久键），只保留最近 20 条，供面板查看误伤
async function recordGuardLog(message, kind, detail, hitCount) {
try {
const { text} = messageTextAndEntities(message);
const from = message.from || {};
const name = [from.first_name, from.last_name].filter(Boolean).join(' ') || (from.username? '@' + from.username: '');
const entry = {
time: getBeijingTimeString(),
uid: String(from.id || ''),
name,
kind,
detail: detail || '',
text: String(text || '').slice(0, 80),
n: hitCount || 0
};
const log = await getJson('guardLog') || [];
log.unshift(entry);
await setJson('guardLog', log.slice(0, 20));
} catch (e) {
console.error('[guardLog] 记录失败', e);
}
}

async function notifyGuardBlocked(userId, kind, event, hitCount) {
if (kind === 'nick') return;
let text = GUARD_NOTICES[kind];
if (typeof hitCount === 'number' && hitCount < GUARD_AUTO_BLOCK_LIMIT) {
text += `（再拦截 ${GUARD_AUTO_BLOCK_LIMIT - hitCount} 次将被屏蔽）`;
}
const res = await sendToTarget(userId, text);
if (res && res.ok && res.result && event) {
scheduleDeletion(userId, res.result.message_id, AUTO_DELETE_DELAY_MS, event);
}
}

// ---------- /guard 内容防护面板 ----------
function buildGuardKeyboard(config) {
const mark = on => on? '●': '○';
return {
inline_keyboard: [
[{ text: `${mark(config.link)} 链接/@引流拦截`, callback_data: 'guard_toggle_link'}],
[{ text: `${mark(config.word)} 敏感词拦截`, callback_data: 'guard_toggle_word'}],
[{ text: `${mark(config.dup)} 重复内容拦截`, callback_data: 'guard_toggle_dup'}],
[{ text: `${mark(config.idleTopic)} 闲置话题自动删除（${IDLE_TOPIC_DAYS}天）`, callback_data: 'guard_toggle_idleTopic'}],
[{ text: '添加词', callback_data: 'guard_add'}, { text: '删除词', callback_data: 'guard_del'}],
[{ text: '查看列表', callback_data: 'guard_words'}, { text: '拦截记录', callback_data: 'guard_log'}],
[{ text: '白名单', callback_data: 'guard_wl'}],
[{ text: '关闭面板', callback_data: 'filter_close'}]
]
};
}

async function buildGuardPanelText(config) {
const remoteWords = await getRemoteGuardWords();
const words = effectiveGuardWords(config, remoteWords);
const syncTime = await nfd.get('cached_guard_words_time');
return `🛡️ 内容防护面板\n\n` +
`● 开启 ○ 关闭\n\n` +
`链接/@引流：含网址、t.me、@用户名的消息拦截\n` +
`敏感词：共 ${words.length} 个词（远程词库 ${remoteWords.length} 个，每小时同步）\n` +
`重复内容：${DUP_WINDOW_MS / 60000} 分钟内相同内容只放行第一条\n` +
`白名单：${config.whitelist.length} 人（免链接/敏感词/重复检查）\n` +
`自动屏蔽：内容拦截满 ${GUARD_AUTO_BLOCK_LIMIT} 次自动屏蔽\n` +
`词库同步时间：${syncTime || '尚未同步'}`;
}

const GUARD_ADD_PROMPT = '请输入要添加的敏感词（可多个，空格或逗号分隔）';
const GUARD_DEL_PROMPT = '请输入要删除的敏感词（可多个，空格或逗号分隔）';
const GUARD_WL_ADD_PROMPT = '请输入要加入白名单的访客 UID（可多个，空格或逗号分隔）';
const GUARD_WL_DEL_PROMPT = '请输入要移出白名单的序号或 UID（可多个，空格或逗号分隔）';

// 内容拦截计数：满 5 次自动屏蔽（类型过滤不计）
async function notifyAdminAutoBlocked(userId, reason, message) {
try {
const from = (message && message.from) || {};
const name = [from.first_name, from.last_name].filter(Boolean).join(' ').trim() || '未命名';
const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const text = `🚫 已自动屏蔽访客\n昵称：<a href="tg://user?id=${userId}">${esc(name)}</a>${from.username ? '\n用户名：@' + esc(from.username) : ''}\nUID：${userId}\n原因：${esc(reason)}`;
const mode = await getCurrentMode();
const groupId = mode === 'group' ? await getGroupChatId() : null;
await sendToTarget(groupId || ADMIN_UID, text, {
parse_mode: 'HTML',
reply_markup: { inline_keyboard: [
[{ text: '添加白名单', callback_data: `guard_wl_add_uid_${userId}` }, { text: '移除白名单', callback_data: `guard_wl_del_uid_${userId}` }],
[{ text: '解除屏蔽', callback_data: `unblock_${userId}` }, { text: '删除消息', callback_data: 'guard_notify_del' }]
] }
});
} catch (e) {
console.warn('[自动屏蔽通知] 发送失败', e);
}
}

async function recordGuardHit(userId, kind, message, detail, streak) {
try {
if (kind === 'dup' && streak >= GUARD_AUTO_BLOCK_LIMIT) {
await blockUser(String(userId));
console.log('[内容防护] 重复内容满', GUARD_AUTO_BLOCK_LIMIT, '次，已直接屏蔽', userId);
await notifyBlockedOnce(String(userId));
await notifyAdminAutoBlocked(userId, `内容拦截满 ${GUARD_AUTO_BLOCK_LIMIT} 次（重复内容${detail ? '「' + detail + '」' : ''}）`, message);
return GUARD_AUTO_BLOCK_LIMIT;
}
if (kind === 'nick') {
await blockUser(String(userId));
console.log('[内容防护] 昵称命中敏感词，已直接屏蔽', userId);
const nickReason = detail && detail.startsWith('简介:')
? `简介命中敏感词「${detail.slice(3)}」`
: `昵称命中敏感词「${detail || ''}」`;
await notifyBlockedOnce(String(userId));
await notifyAdminAutoBlocked(userId, nickReason, message);
return;
}
const counts = await getJson('guardHitCounts') || {};
const uid = String(userId);
const prev = counts[uid];
const prevCount = typeof prev === 'number' ? prev : (prev && prev.c) || 0;
const prevTs = prev && prev.ts ? prev.ts : 0;
const expired = prevTs && Date.now() - prevTs > GUARD_HIT_RESET_DAYS * 24 * 3600000;
let count = (expired ? 0 : prevCount) + 1;
if (kind === 'dup' && streak) count = Math.max(count, streak);
counts[uid] = { c: count, ts: Date.now() };
await setJson('guardHitCounts', counts);
if (count >= GUARD_AUTO_BLOCK_LIMIT) {
await blockUser(uid);
console.log('[内容防护] 用户拦截满', GUARD_AUTO_BLOCK_LIMIT, '次，已自动屏蔽', uid);
await notifyBlockedOnce(uid);
const kindLabels = { link: '链接/@', word: '敏感词', dup: '重复内容' };
await notifyAdminAutoBlocked(uid, `内容拦截满 ${GUARD_AUTO_BLOCK_LIMIT} 次（${kindLabels[kind] || kind}${detail ? '「' + detail + '」' : ''}）`, message);
return count;
}
return count;
} catch (e) {
console.error('[guardHitCounts] 记录失败', e);
}
}

async function handleWhitelistInput(message, event, action) {
const uids = String(message.text || '').split(/[\s,，、]+/).map(w => w.trim()).filter(w => /^\d+$/.test(w));
const chatId = message.chat.id.toString();
const threadId = message.message_thread_id;
const config = await getGuardConfig();
const changed = [];
if (action === 'del') {
const targets = new Set();
for (const token of uids) {
if (config.whitelist.includes(token)) targets.add(token);
else if (Number(token) >= 1 && Number(token) <= config.whitelist.length) targets.add(config.whitelist[Number(token) - 1]);
}
for (const uid of targets) { config.whitelist = config.whitelist.filter(x => x !== uid); changed.push(uid); }
} else {
for (const uid of uids) {
if (!config.whitelist.includes(uid)) { config.whitelist.push(uid); changed.push(uid); }
}
}
await setGuardConfig(config);
const text = changed.length? (action === 'add'? `已加入白名单：${changed.join('、')}`: `已移出白名单：${changed.join('、')}`)
: (uids.length? (action === 'add'? '这些 UID 已在白名单中': '白名单中没有这些序号或 UID'): '没有识别到 UID，请输入纯数字');
const opts = {};
if (threadId) opts.message_thread_id = threadId;
const res = await sendToTarget(chatId, text, opts);
if (event) {
const ids = [message.message_id, message.reply_to_message && message.reply_to_message.message_id];
if (res && res.ok && res.result) ids.push(res.result.message_id);
scheduleDeletion(chatId, ids, AUTO_DELETE_DELAY_MS, event);
}
}

async function buildWhitelistText(config) {
let list = '暂无';
if (config.whitelist.length) {
const items = await Promise.all(config.whitelist.map(async (uid, index) => {
let nickname = await getDisplayName(uid, false);
if (nickname === `UID:${uid}`) nickname = '未命名';
const nicknameHtml = nickname.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
return `${index + 1}.昵称：<a href="tg://user?id=${uid}">${nicknameHtml}</a>,UID：${uid}`;
}));
list = items.join('\n');
}
return `🛡️ 白名单（${config.whitelist.length} 人）\n\n` + list +
`\n\n白名单访客免链接/敏感词/重复检查，消息类型过滤仍生效。`;
}

function buildWhitelistKeyboard() {
return { inline_keyboard: [[
{ text: '添加UID', callback_data: 'guard_wl_add'},
{ text: '删除UID', callback_data: 'guard_wl_del'}
], [
{ text: '返回面板', callback_data: 'guard_back'},
{ text: '关闭面板', callback_data: 'filter_close'}
]]};
}

async function applyGuardWordChange(action, words) {
const config = await getGuardConfig();
const remoteWords = await getRemoteGuardWords();
const changed = [];
for (const word of words) {
if (action === 'add') {
config.removedWords = config.removedWords.filter(w => w.toLowerCase()!== word.toLowerCase());
if (!effectiveGuardWords(config, remoteWords).some(w => w.toLowerCase() === word.toLowerCase())) {
config.customWords.push(word);
changed.push(word);
}
} else {
const before = effectiveGuardWords(config, remoteWords).length;
config.customWords = config.customWords.filter(w => w.toLowerCase()!== word.toLowerCase());
if (remoteWords.some(w => w.toLowerCase() === word.toLowerCase()) &&
!config.removedWords.some(w => w.toLowerCase() === word.toLowerCase())) {
config.removedWords.push(word);
}
if (effectiveGuardWords(config, remoteWords).length < before) changed.push(word);
}
}
await setGuardConfig(config);
return changed;
}

async function handleGuardWordInput(message, event, action) {
const words = String(message.text || '').split(/[\s,，、]+/).map(w => w.trim()).filter(Boolean);
const chatId = message.chat.id.toString();
const threadId = message.message_thread_id;
if (!words.length) return;
const changed = await applyGuardWordChange(action, words);
const label = action === 'add'? '已添加敏感词': '已删除敏感词';
const text = changed.length? `${label}：${changed.join('、')}`: (action === 'add'? '这些词已在词库中': '词库中没有这些词');
const opts = {};
if (threadId) opts.message_thread_id = threadId;
const res = await sendToTarget(chatId, text, opts);
if (event) {
const ids = [message.message_id, message.reply_to_message && message.reply_to_message.message_id];
if (res && res.ok && res.result) ids.push(res.result.message_id);
scheduleDeletion(chatId, ids, AUTO_DELETE_DELAY_MS, event);
}
}

async function handleGuardAddDelCallback(callbackQuery, action, event, whitelist = false) {
const message = callbackQuery.message;
const opts = {
reply_markup: {
force_reply: true,
selective: true,
input_field_placeholder: whitelist? (action === 'add'? '输入访客 UID': '输入访客 UID'): (action === 'add'? '输入要添加的敏感词': '输入要删除的敏感词')
}
};
if (message.message_thread_id) opts.message_thread_id = message.message_thread_id;
const prompt = whitelist? (action === 'add'? GUARD_WL_ADD_PROMPT: GUARD_WL_DEL_PROMPT): (action === 'add'? GUARD_ADD_PROMPT: GUARD_DEL_PROMPT);
const res = await sendToTarget(message.chat.id, prompt, opts);
if (res && res.ok && res.result && event) {
// 提示 25 秒后自动删除（waitUntil 后台任务约 30 秒上限，60 秒会被回收）；提前回复时由输入处理一并删除
scheduleDeletion(message.chat.id, res.result.message_id, 25000, event);
}
await answerCallbackQuery(callbackQuery.id, '');
}

async function handleGuardCommand(message, event, args, chatId, threadId, commandMsgId) {
const config = await getGuardConfig();

const opts = { reply_markup: buildGuardKeyboard(config)};
if (threadId) opts.message_thread_id = threadId;
await sendToTarget(chatId, await buildGuardPanelText(config), opts);
if (event && commandMsgId) {
scheduleDeletion(chatId, commandMsgId, AUTO_DELETE_DELAY_MS, event);
}
}

async function buildGuardWordsText(config) {
const remoteWords = await getRemoteGuardWords();
const words = effectiveGuardWords(config, remoteWords);
return `🛡️ 敏感词列表（共 ${words.length} 个）\n\n${words.join('、') || '（空）'}`;
}

async function buildGuardLogText() {
const log = await getJson('guardLog') || [];
if (!log.length) return '🛡️ 最近拦截记录\n\n暂无记录';
const labels = { link: '链接/@', word: '敏感词', dup: '重复', type: '类型', nick: '昵称'};
const lines = log.map(e => {
const who = `(昵称: ${e.name || ''} UID: ${e.uid})`;
let detail = e.detail || e.text || '';
let label = labels[e.kind] || e.kind;
if (e.kind === 'nick' && detail.startsWith('简介:')) { label = '简介'; detail = detail.slice(3); }
return `${e.time.slice(5)} ${label}${detail? `「${detail}」`: ''}${e.n? ` 第${e.n}次`: ''} ${who}`;
});
return `🛡️ 最近拦截记录（最近 ${log.length} 条）\n\n` + lines.join('\n');
}

async function handleGuardViewCallback(callbackQuery, view) {
const config = await getGuardConfig();
const message = callbackQuery.message;
const backKeyboard = view === 'wl'? buildWhitelistKeyboard(): { inline_keyboard: view === 'log'? [[
{ text: '清空记录', callback_data: 'guard_log_clear'}
], [
{ text: '返回面板', callback_data: 'guard_back'},
{ text: '关闭面板', callback_data: 'filter_close'}
]]: [[
{ text: '返回面板', callback_data: 'guard_back'},
{ text: '关闭面板', callback_data: 'filter_close'}
]]};
try {
if (view === 'back') {
await editMessageText({
chat_id: message.chat.id,
message_id: message.message_id,
text: await buildGuardPanelText(config),
reply_markup: buildGuardKeyboard(config)
});
} else {
await editMessageText({
chat_id: message.chat.id,
message_id: message.message_id,
text: view === 'words'? await buildGuardWordsText(config): view === 'wl'? await buildWhitelistText(config): await buildGuardLogText(),
parse_mode: view === 'wl'? 'HTML': undefined,
reply_markup: backKeyboard
});
}
} catch (e) {
console.error('[handleGuardViewCallback] edit failed', e);
}
await answerCallbackQuery(callbackQuery.id, '');
}

async function handleGuardLogClearCallback(callbackQuery) {
await deleteKey('guardLog');
const message = callbackQuery.message;
try {
await editMessageText({
chat_id: message.chat.id,
message_id: message.message_id,
text: '🛡️ 最近拦截记录\n\n暂无记录',
reply_markup: { inline_keyboard: [[
{ text: '返回面板', callback_data: 'guard_back'},
{ text: '关闭面板', callback_data: 'filter_close'}
]]}
});
} catch (e) {
console.error('[handleGuardLogClearCallback] edit failed', e);
}
await answerCallbackQuery(callbackQuery.id, '已清空');
}

async function handleGuardToggleCallback(callbackQuery, key) {
const config = await getGuardConfig();
if (!['link', 'word', 'dup', 'idleTopic'].includes(key)) {
await answerCallbackQuery(callbackQuery.id, '未知开关', true);
return;
}
config[key] =!config[key];
await setGuardConfig(config);
const message = callbackQuery.message;
try {
await editMessageText({
chat_id: message.chat.id,
message_id: message.message_id,
text: await buildGuardPanelText(config),
reply_markup: buildGuardKeyboard(config)
});
} catch (e) {
console.error('[handleGuardToggleCallback] edit failed', e);
}
const labels = { link: '链接/@引流拦截', word: '敏感词拦截', dup: '重复内容拦截'};
await answerCallbackQuery(callbackQuery.id, `${labels[key]}已${config[key]? '开启': '关闭'}`);
}

// ---------- 统计 ----------
// 计数先攒在内存里，满 2 个事件或距上次同步超过 15 秒就写一次 KV；
// /stats 时强制同步。落盘勤一点，实例被回收时丢的计数更少。
function statsDateKey(offsetDays = 0) {
const d = new Date(Date.now() + 8 * 3600 * 1000 + offsetDays * 86400 * 1000);
return d.toISOString().slice(0, 10);
}

let statsDelta = { date: statsDateKey(), counts: {}, visitors: new Set()};
let statsLastFlushAt = Date.now();
let statsFlushing = false;
const seenVisitorsToday = new Set();

async function flushStats(force = false) {
const total = Object.values(statsDelta.counts).reduce((a, b) => a + b, 0) + statsDelta.visitors.size;
if (!force && total < 2 && Date.now() - statsLastFlushAt < 15000) return;
if (total === 0 || statsFlushing) return;
statsFlushing = true;
const delta = statsDelta;
statsDelta = { date: statsDateKey(), counts: {}, visitors: new Set()};
statsLastFlushAt = Date.now();
try {
const key = 'stats-' + delta.date;
const saved = await getJson(key) || { counts: {}, visitors: []};
for (const [field, n] of Object.entries(delta.counts)) {
if (field === 'newVisitorsTotal') continue;
saved.counts[field] = (saved.counts[field] || 0) + n;
}
const visitorSet = new Set(saved.visitors || []);
for (const uid of delta.visitors) visitorSet.add(String(uid));
saved.visitors = [...visitorSet];
await setJson(key, saved, { expirationTtl: 7 * 86400});
if (delta.counts.newVisitorsTotal) {
const totalVisitors = (await getJson('statsTotalVisitors') || 0) + delta.counts.newVisitorsTotal;
await setJson('statsTotalVisitors', totalVisitors);
}
} catch (e) {
console.error('[stats] 同步失败', e);
} finally {
statsFlushing = false;
}
}

async function recordStat(field) {
if (statsDelta.date!== statsDateKey()) {
await flushStats(true);
seenVisitorsToday.clear();
}
statsDelta.counts[field] = (statsDelta.counts[field] || 0) + 1;
await flushStats(false);
}

async function recordVisitor(userId) {
const uid = String(userId);
if (statsDelta.date!== statsDateKey()) {
await flushStats(true);
seenVisitorsToday.clear();
}
statsDelta.visitors.add(uid);
if (seenVisitorsToday.has(uid)) { await flushStats(false); return; }
seenVisitorsToday.add(uid);
const seenList = await getJson('visitorSeen') || [];
if (!seenList.includes(uid)) {
seenList.push(uid);
await setJson('visitorSeen', seenList);
statsDelta.counts.newVisitors = (statsDelta.counts.newVisitors || 0) + 1;
statsDelta.counts.newVisitorsTotal = (statsDelta.counts.newVisitorsTotal || 0) + 1;
}
await flushStats(false);
}

function formatStatsDay(label, date, data) {
const c = (data && data.counts) || {};
const visitors = data && Array.isArray(data.visitors)? data.visitors.length: 0;
const blocked = (c.blockedType || 0) + (c.blockedLink || 0) + (c.blockedWord || 0) + (c.blockedDup || 0) + (c.blockedNick || 0) + (c.blockedBio || 0);
return `${label}（${date}）\n` +
`👥 访客 ${visitors} 人（新增 ${c.newVisitors || 0}）\n` +
`💬 访客消息 ${c.visitorMessages || 0} 条，已转发 ${c.forwarded || 0} 条\n` +
`🛡️ 拦截 ${blocked} 条：类型 ${c.blockedType || 0} / 链接 ${c.blockedLink || 0} / 敏感词 ${c.blockedWord || 0} / 重复 ${c.blockedDup || 0} / 昵称 ${c.blockedNick || 0} / 简介 ${c.blockedBio || 0}\n` +
`↩️ 管理员回复 ${c.adminReplies || 0} 条`;
}

async function buildStatsText() {
await flushStats(true);
const today = statsDateKey();
const yesterday = statsDateKey(-1);
const weekDates = [0, -1, -2, -3, -4, -5, -6].map(d => statsDateKey(d));
const [weekData, totalVisitors, blockedUsers, fraudList] = await Promise.all([
Promise.all(weekDates.map(d => getJson('stats-' + d))),
getJson('statsTotalVisitors'),
getBlockedUsers(),
getLocalFraudList()
]);
const weekLines = weekDates.map((date, i) => {
const data = weekData[i];
const c = (data && data.counts) || {};
const visitors = data && Array.isArray(data.visitors)? data.visitors.length: 0;
const blocked = (c.blockedType || 0) + (c.blockedLink || 0) + (c.blockedWord || 0) + (c.blockedDup || 0) + (c.blockedNick || 0) + (c.blockedBio || 0);
const pad = n => String(n).padStart(3, ' ');
return `${date.slice(5)} 访客${pad(visitors)} · 消息${pad(c.visitorMessages || 0)} · 转发${pad(c.forwarded || 0)} · 拦截${pad(blocked)}   `;
});
return `📊 数据统计（北京时间）\n\n` +
formatStatsDay('今日', today, weekData[0]) + '\n\n' +
formatStatsDay('昨日', yesterday, weekData[1]) + '\n\n' +
`近 7 天\n<pre>` + weekLines.join('\n') + `</pre>\n\n` +
`累计访客 ${totalVisitors || 0} 人 · 屏蔽名单 ${blockedUsers.length} 人 · 本地诈骗名单 ${fraudList.length} 人`;
}

function buildStatsKeyboard() {
return {
inline_keyboard: [[
{ text: '刷新', callback_data: 'stats_refresh'},
{ text: '关闭面板', callback_data: 'filter_close'}
]]
};
}

async function handleStatsCommand(message, event, args, chatId, threadId, commandMsgId) {
const opts = { reply_markup: buildStatsKeyboard(), parse_mode: 'HTML'};
if (threadId) opts.message_thread_id = threadId;
await sendToTarget(chatId, await buildStatsText(), opts);
if (event && commandMsgId) {
scheduleDeletion(chatId, commandMsgId, AUTO_DELETE_DELAY_MS, event);
}
}

async function handleStatsRefreshCallback(callbackQuery) {
const message = callbackQuery.message;
try {
await editMessageText({
chat_id: message.chat.id,
message_id: message.message_id,
text: await buildStatsText(),
parse_mode: 'HTML',
reply_markup: buildStatsKeyboard()
});
} catch (e) {
console.error('[handleStatsRefreshCallback] edit failed', e);
}
await answerCallbackQuery(callbackQuery.id, '已刷新');
}

// -------------------- 管理端点 --------------------
const ADMIN_COMMANDS = [
      { command: 'start', description: '启动机器人' },
      { command: 'stats', description: '数据统计 (管理员)' },
      { command: 'help', description: '显示帮助信息 (管理员)' },
      { command: 'mode', description: '私聊/话题 模式切换 (管理员)' },
      { command: 'setgroup', description: '设置群组ID (管理员)' },
      { command: 'filter', description: '消息过滤面板 (管理员)' },
      { command: 'guard', description: '内容防护面板 (管理员)' },
      { command: 'del', description: '删除临时数据 (管理员)' },
      { command: 'addadmin', description: '添加管理员 (超级管理员)' },
      { command: 'deladmin', description: '移除管理员 (超级管理员)' },
      { command: 'adminlist', description: '查看管理员列表 (管理员)' },
      { command: 'search', description: '查看用户昵称 (管理员)' },
      { command: 'block', description: '屏蔽用户 (管理员)' },
      { command: 'unblock', description: '解除屏蔽 (管理员)' },
      { command: 'checkblock', description: '检查屏蔽状态 (管理员)' },
      { command: 'fraud', description: '添加骗子ID - [本地库] (管理员)' },
      { command: 'unfraud', description: '移除骗子ID - [本地库] (管理员)' },
      { command: 'list', description: '查看骗子ID列表 - [本地库] (管理员)' },
      { command: 'blocklist', description: '查看屏蔽用户列表 - [本地库] (管理员)' }
];

// 给单个管理员私聊设置完整命令菜单；commands 为 null 时恢复为普通用户菜单
async function setCommandsForChat(chatId, commands) {
  return requestTelegram('setMyCommands', makeReqBody({
    commands: commands || [{ command: 'start', description: '启动机器人' }],
    scope: { type: 'chat', chat_id: Number(chatId) }
  }));
}

let commandsMenuSynced = false;
async function ensureCommandsMenuSynced() {
  if (commandsMenuSynced) return;
  commandsMenuSynced = true;
  try {
    const version = ADMIN_COMMANDS.map(c => c.command + ':' + c.description).join(',') + '|group';
    if ((await nfd.get('commandsMenuVersion')) === version) return;
    const res = await setBotCommands();
    if (res && res.status === 200) {
      await nfd.put('commandsMenuVersion', version);
      console.log('[菜单] 命令菜单已自动同步');
    } else {
      commandsMenuSynced = false;
    }
  } catch (e) {
    commandsMenuSynced = false;
    console.error('[菜单] 自动同步失败', e);
  }
}

async function setBotCommands() {
  try {
    // 普通用户只看到 /start
    const results = [];
    results.push(await requestTelegram('setMyCommands', makeReqBody({
      commands: [{ command: 'start', description: '启动机器人' }],
      scope: { type: 'default' }
    })));
    // 环境变量里的超级管理员在私聊里看到完整菜单
    for (const uid of ENV_ADMIN_UIDS) {
      results.push(await setCommandsForChat(uid, ADMIN_COMMANDS));
    }
    // KV 里动态添加的管理员也补上
    for (const uid of await getExtraAdmins()) {
      results.push(await setCommandsForChat(uid, ADMIN_COMMANDS));
    }
    // 管理群组里也显示完整菜单（执行仍限管理员）
    const groupId = await getGroupChatId();
    if (groupId) {
      results.push(await setCommandsForChat(groupId, ADMIN_COMMANDS));
    }
    const failed = results.filter(r => !r || !r.ok);
    if (failed.length === 0) {
      return new Response('Ok', { status: 200 });
    }
    return new Response(JSON.stringify(failed, null, 2), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  } catch (err) {
    console.error('[setBotCommands] 异常:', err);
    return new Response(`Error: ${err.message}`, { status: 500 });
  }
}

async function registerWebhook(event, requestUrl, suffix, secret) {
  try {
    const webhookUrl = `${requestUrl.protocol}//${requestUrl.hostname}${suffix}`;
    const result = await requestTelegram('setWebhook', null, { url: webhookUrl, secret_token: secret, allowed_updates: JSON.stringify(['message', 'edited_message', 'callback_query']) });
    if (result.ok) {
      return new Response('Ok', { status: 200 });
    } else {
      return new Response(JSON.stringify(result, null, 2), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
  } catch (err) {
    console.error('[registerWebhook] 异常:', err);
    return new Response(`Error: ${err.message}`, { status: 500 });
  }
}

async function unRegisterWebhook(event) {
  try {
    const result = await requestTelegram('setWebhook', null, { url: '' });
    if (result.ok) {
      return new Response('Ok', { status: 200 });
    } else {
      return new Response(JSON.stringify(result, null, 2), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
  } catch (err) {
    console.error('[unRegisterWebhook] 异常:', err);
    return new Response(`Error: ${err.message}`, { status: 500 });
  }
}

// -------------------- Cloudflare Worker HTTP 入口 --------------------
addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (url.pathname === WEBHOOK) {
    event.respondWith(handleWebhook(event));
  } else if (['/registerWebhook', '/unRegisterWebhook', '/setCommands'].includes(url.pathname)) {
    if (!isAuthorizedAdminRequest(url, event.request)) {
      event.respondWith(new Response('Unauthorized: append ?secret=<BOT_SECRET>', { status: 403 }));
    } else if (url.pathname === '/registerWebhook') {
      event.respondWith(registerWebhook(event, url, WEBHOOK, SECRET));
    } else if (url.pathname === '/unRegisterWebhook') {
      event.respondWith(unRegisterWebhook(event));
    } else {
      event.respondWith(setBotCommands());
    }
  } else {
    event.respondWith(new Response('No handler for this request'));
  }
});

async function handleWebhook(event) {
  if (!TOKEN) {
    console.error('BOT_TOKEN not set');
    return new Response('BOT_TOKEN not set', { status: 500 });
  }

  await ensureConfigLoaded();

  if (!timingSafeEqual(event.request.headers.get('X-Telegram-Bot-Api-Secret-Token') || '', SECRET)) {
    return new Response('Unauthorized', { status: 403 });
  }

  const update = await event.request.json();
  console.log('[onUpdate] update_id:', update.update_id, 'type:', Object.keys(update).filter(k => k !== 'update_id').join(','));

  event.waitUntil(onUpdate(update, event));

  return new Response('Ok');
}

async function onUpdate(update, event) {
  try {
    if (update.message) {
      await onMessage(update.message, event);
    } else if (update.edited_message) {
      await onEditedMessage(update.edited_message, event);
    } else if (update.callback_query) {
      await onCallbackQuery(update.callback_query, event);
    }
  } catch (err) {
    console.error('[onUpdate] 未捕获的异常:', err);
  }
}

// -------------------- Telegram helper getters --------------------
async function getUserInfo(chatId) {
  const response = await requestTelegram('getChat', makeReqBody({ chat_id: chatId }));
  console.log('[getUserInfo] ok:', !!response.ok);
  if (response.ok) {
    return response.result;
  } else {
    console.error(`Failed to get user info for chat ID ${chatId}:`, response.description || response.error_code);
    return null;
  }
}

async function getChatMember(chatId) {
  const response = await requestTelegram('getChatMember', makeReqBody({ chat_id: chatId, user_id: chatId }));
  console.log('[getChatMember] ok:', !!response.ok);
  if (response.ok) {
    return response.result;
  } else {
    console.error(`Failed to get chat member info for chat ID ${chatId}:`, response.description || response.error_code);
    return null;
  }
}

async function getUserProfilePhotos(userId) {
  const response = await requestTelegram('getUserProfilePhotos', makeReqBody({ user_id: userId }));
  console.log('[getUserProfilePhotos] ok:', !!response.ok);
  if (response.ok) {
    const photos = response.result.photos;
    if (photos.length > 0) {
      return `用户存在，头像数量: ${photos.length}`;
    } else {
      return '用户存在，但没有头像';
    }
  } else {
    console.error(`Failed to get user profile photos for user ID ${userId}:`, response.description || response.error_code);
    return null;
  }
}

async function getChat(chatId) {
  const response = await requestTelegram('getChat', makeReqBody({ chat_id: chatId }));
  console.log('[getChat] ok:', !!response.ok);
  if (response.ok) {
    return response.result;
  } else {
    console.error(`Failed to get chat info for chat ID ${chatId}:`, response.description || response.error_code);
    return null;
  }
}

// 获取用户显示名称
async function getDisplayName(uid, forMarkdownV2 = false) {
  const cacheKey = `${uid}_${forMarkdownV2}`;
  if (displayNameCache.has(cacheKey)) {
    return displayNameCache.get(cacheKey);
  }

  try {
    const userInfo = await getUserInfo(uid);
    let name;
    if (userInfo) {
      name = `${userInfo.first_name || ''} ${userInfo.last_name || ''}`.trim();
      if (!name) name = `UID:${uid}`;
    } else {
      name = `UID:${uid}`;
    }
    const result = forMarkdownV2 ? escapeMarkdown(name) : name;

    if (displayNameCache.size >= DISPLAY_NAME_CACHE_MAX) {
      const firstKey = displayNameCache.keys().next().value;
      if (firstKey) displayNameCache.delete(firstKey);
    }
    displayNameCache.set(cacheKey, result);
    return result;
  } catch (e) {
    console.warn('[getDisplayName] failed for', uid, e);
    const fallback = forMarkdownV2 ? escapeMarkdown(`UID:${uid}`) : `UID:${uid}`;
    if (displayNameCache.size < DISPLAY_NAME_CACHE_MAX) {
      displayNameCache.set(cacheKey, fallback);
    }
    return fallback;
  }
}

// ---------- 格式化用户列表（HTML） ----------
async function formatUserListHTML(userIds, title) {
  if (userIds.length === 0) return `${title}: 无`;
  const items = await Promise.all(userIds.map(async (uid, index) => {
    const info = await getUserInfo(uid);
    let nickname = info ? `${info.first_name || ''} ${info.last_name || ''}`.replace(/[\u200B-\u200D\uFEFF]/g, '').trim() : '';
    const isDeleted = !nickname || nickname === 'Deleted Account';
    if (isDeleted) nickname = '未命名';
    const nicknameHtml = nickname.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const namePart = isDeleted ? `<a href="tg://user?id=${uid}"><s>${nicknameHtml}</s></a>` : `<a href="tg://user?id=${uid}">${nicknameHtml}</a>`;
    return `${index + 1}.昵称：${namePart},UID：${uid}`;
  }));
  return `${title}:\n${items.join('\n')}`;
}

// 发送用户列表（自动 HTML）
async function sendUserList(chatId, userIds, title, extra = {}) {
  const text = await formatUserListHTML(userIds, title);
  return sendToTarget(chatId, text, { ...extra, parse_mode: 'HTML' });
}

// -------------------- requireAdmin --------------------
async function requireAdmin(message, event, commandMsgId) {
  const senderId = message && message.from ? message.from.id : null;
  const idToCheck = senderId || (message && message.chat ? message.chat.id : null);

  debugLog('requireAdmin called. senderId=', senderId, 'idToCheck=', idToCheck, 'OWNER=', ADMIN_UID);

  if (await isAdmin(idToCheck)) {
    return true;
  }

  const chatTarget = message && message.chat && message.chat.id ? message.chat.id : senderId;
  const threadId = message.message_thread_id;

  const sendOptions = {
    chat_id: chatTarget,
    text: '此命令仅限管理员使用',
    reply_to_message_id: commandMsgId
  };
  if (threadId) sendOptions.message_thread_id = threadId;

  const res = await sendMessage(sendOptions);
  if (res && res.ok && res.result && event) {
    scheduleDeletion(chatTarget, [commandMsgId, res.result.message_id], AUTO_DELETE_DELAY_MS, event);
  } else {
    debugLog('[requireAdmin] send to chat failed, trying fallback. res=', res);
    if (senderId && String(senderId) !== String(chatTarget)) {
      try {
        const fallbackRes = await sendMessage({
          chat_id: senderId,
          text: '此命令仅限管理员使用',
          reply_to_message_id: commandMsgId
        });
        if (fallbackRes && fallbackRes.ok && fallbackRes.result && event) {
          scheduleDeletion(senderId, [commandMsgId, fallbackRes.result.message_id], AUTO_DELETE_DELAY_MS, event);
        }
      } catch (e2) {
        console.error('[requireAdmin] fallback sendMessage failed', e2);
      }
    }
  }

  return false;
}

// ================= 命令处理函数 =================
async function handleHelpCommand(message, event, args, chatId, threadId, commandMsgId) {
  let helpMsg = "可用指令列表:\n" +
                "/start - 启动机器人\n" +
                "/stats - 数据统计\n" +
                "/help - 显示帮助信息\n" +
                "/mode - 私聊/话题 模式切换\n" +
                "/setgroup - 设置群组ID\n" +
                "/filter - 消息过滤面板\n" +
                "/guard - 内容防护面板\n" +
                "/del - 删除临时数据\n" +
                "/addadmin - 添加管理员\n" +
                "/deladmin - 移除管理员\n" +
                "/adminlist - 查看管理员列表\n" +
                "/search - 查看用户昵称\n" +
                "/block - 屏蔽用户\n" +
                "/unblock - 解除屏蔽\n" +
                "/checkblock - 检查屏蔽状态\n" +
                "/fraud - 添加骗子ID - [本地库]\n" +
                "/unfraud - 移除骗子ID - [本地库]\n" +
                "/list - 查看骗子ID列表 - [本地库]\n" +
                "/blocklist - 查看屏蔽用户列表 - [本地库]\n";
  await replyAndDelete(chatId, helpMsg, commandMsgId, threadId, event);
}

async function handleAddAdminCommand(message, event, args, chatId, threadId, commandMsgId) {
  if (!isOwner(message.from.id)) {
    await replyAndDelete(chatId, '仅限超级管理员使用此命令', commandMsgId, threadId, event);
    return;
  }

  let targetUid = null;
  // 1. 优先从回复中获取
  if (message.reply_to_message) {
    targetUid = await getGuestIdFromReply(message.reply_to_message.message_id, message.reply_to_message.chat.id);
    if (!targetUid) {
      const from = message.reply_to_message.from;
      const forwardFrom = message.reply_to_message.forward_from;
      if (from && !from.is_bot) targetUid = from.id;
      else if (forwardFrom) targetUid = forwardFrom.id;
    }
  } 
  // 2. 从参数中获取
  else if (args && args.trim()) {
    targetUid = args.trim().split(/\s+/)[0];
  }

  if (!targetUid || !/^\d+$/.test(targetUid)) {
    await replyAndDelete(chatId, '使用方法: 请回复某条消息并输入 /addadmin，或输入 /addadmin 用户UID 来添加管理员。', commandMsgId, threadId, event);
    return;
  }

  targetUid = String(targetUid);
  if (ENV_ADMIN_UIDS.includes(targetUid)) {
    await replyAndDelete(chatId, '该用户已经是环境变量配置的超级管理员了', commandMsgId, threadId, event);
    return;
  }
  let extras = await getExtraAdmins();
  if (extras.includes(targetUid)) {
    await replyAndDelete(chatId, '该用户已经是管理员了', commandMsgId, threadId, event);
    return;
  }

  extras.push(targetUid);
  await setJson(ADMINS_KV_KEY, extras);
  try { await setCommandsForChat(targetUid, ADMIN_COMMANDS); } catch (e) { console.warn('[addadmin] 设置命令菜单失败', e); }
  await replyAndDelete(chatId, `已添加管理员: ${targetUid}`, commandMsgId, threadId, event);
}

async function handleDelAdminCommand(message, event, args, chatId, threadId, commandMsgId) {
  if (!isOwner(message.from.id)) {
    await replyAndDelete(chatId, '仅限超级管理员使用此命令', commandMsgId, threadId, event);
    return;
  }

  let targetUid = null;
  let extras = await getExtraAdmins();

  // 1. 优先从回复中获取
  if (message.reply_to_message) {
    targetUid = await getGuestIdFromReply(message.reply_to_message.message_id, message.reply_to_message.chat.id);
    if (!targetUid) {
      const from = message.reply_to_message.from;
      const forwardFrom = message.reply_to_message.forward_from;
      if (from && !from.is_bot) targetUid = from.id;
      else if (forwardFrom) targetUid = forwardFrom.id;
    }
  } 
  // 2. 从参数中获取（判断是序号还是UID）
  else if (args && args.trim()) {
    const input = args.trim().split(/\s+/)[0];
    if (/^\d+$/.test(input)) {
      const num = parseInt(input, 10);
      if (num >= 1 && num <= extras.length && input.length < 6) {
        targetUid = extras[num - 1];
      } else {
        targetUid = input;
      }
    } else {
      await replyAndDelete(chatId, '无效的输入，必须为序号或数字UID', commandMsgId, threadId, event);
      return;
    }
  }

  if (!targetUid) {
    await replyAndDelete(chatId, '使用方法: 请回复某条消息并输入 /deladmin，或输入 /deladmin 序号 来移除管理员。 \n序号可以通过 /adminlist 获取', commandMsgId, threadId, event);
    return;
  }

  targetUid = String(targetUid);
  const idx = extras.indexOf(targetUid);
  if (idx === -1) {
    await replyAndDelete(chatId, '该用户不在管理员列表中', commandMsgId, threadId, event);
    return;
  }

  extras.splice(idx, 1);
  await setJson(ADMINS_KV_KEY, extras);
  try { await setCommandsForChat(targetUid, null); } catch (e) { console.warn('[deladmin] 恢复命令菜单失败', e); }
  await replyAndDelete(chatId, `已移除管理员: ${targetUid}`, commandMsgId, threadId, event);
}

async function handleAdminListCommand(message, event, args, chatId, threadId, commandMsgId) {
  const extras = await getExtraAdmins();
  
  let text = `👑 超级管理员\n${ENV_ADMIN_UIDS.join(', ')}\n\n`;
  text += `👤 管理员\n`;
  
  if (extras.length > 0) {
    const listLines = extras.map((uid, index) => `${index + 1}. ${uid}`);
    text += listLines.join('\n');
  } else {
    text += '无';
  }
  
  await replyAndDelete(chatId, text, commandMsgId, threadId, event);
}

async function handleModeCommand(message, event, args, chatId, threadId, commandMsgId) {
  const newMode = args.trim().toLowerCase();
  const curMode = await getCurrentMode();
  if (newMode === '') {
    if (curMode === 'private') {
      const gid = await getGroupChatId();
      if (!gid) {
        await replyAndDelete(chatId, '无法切换到群组模式：未设置群组ID。请先使用 /setgroup 设置群组ID或配置环境变量 GROUP_CHAT_ID。', commandMsgId, threadId, event);
        return;
      }
      await setCurrentMode('group');
      await replyAndDelete(chatId, '已切换到群组模式。所有用户消息将转发到群组话题中。', commandMsgId, threadId, event);
    } else {
      await setCurrentMode('private');
      await replyAndDelete(chatId, '已切换到私聊模式。所有用户消息将私聊转发给超级管理员。', commandMsgId, threadId, event);
    }
    return;
  } else if (newMode === 'group') {
    const gid = await getGroupChatId();
    if (!gid) {
      await replyAndDelete(chatId, '请先设置群组ID（环境变量 GROUP_CHAT_ID 或使用 /setgroup 命令）。', commandMsgId, threadId, event);
      return;
    }
    await setCurrentMode('group');
    await replyAndDelete(chatId, '已切换到群组模式。所有用户消息将转发到群组话题中。', commandMsgId, threadId, event);
  } else if (newMode === 'private') {
    await setCurrentMode('private');
    await replyAndDelete(chatId, '已切换到私聊模式。所有用户消息将私聊转发给超级管理员。', commandMsgId, threadId, event);
  } else {
    await replyAndDelete(chatId, `当前模式: ${curMode}\n使用方法: /mode 或 /mode private 或 /mode group`, commandMsgId, threadId, event);
  }
}

async function handleSetGroupCommand(message, event, args, chatId, threadId, commandMsgId) {
  const newGroupId = args.trim();
  if (!newGroupId) {
    await replyAndDelete(chatId, '使用方法: /setgroup 群组ID', commandMsgId, threadId, event);
    return;
  }
  await setGroupChatId(newGroupId);
  await replyAndDelete(chatId, `群组ID已设置为: ${newGroupId}（持久化保存）`, commandMsgId, threadId, event);
}

async function handleDelCommand(message, event, args, chatId, threadId, commandMsgId) {
  const topicCount = await clearAllUserTopics();
  const kvCount = await clearTempKV();
  await replyAndDelete(chatId, `已删除 ${topicCount} 个用户话题，并清理 ${kvCount} 个临时 KV 数据。`, commandMsgId, threadId, event);
}

async function handleListCommand(message, event, args, chatId, threadId, commandMsgId) {
  const fraudList = await getLocalFraudList();
  if (fraudList.length === 0) {
    await replyAndDelete(chatId, '本地没有骗子ID。', commandMsgId, threadId, event);
  } else {
    const listHtml = await formatUserListHTML(fraudList, '本地骗子ID列表');
    await replyAndDelete(chatId, listHtml, commandMsgId, threadId, event, { parse_mode: 'HTML' });
  }
}

// ---------- 辅助：从回复或参数中获取目标用户ID ----------
async function getUserIdFromReplyOrArgs(message, args, requireReply = false, commandName = '') {
  let userId = null;
  let error = null;
  const cmdPrefix = commandName ? `/${commandName}` : '该命令';

  if (message.reply_to_message) {
    userId = await getGuestIdFromReply(message.reply_to_message.message_id, message.reply_to_message.chat.id);
    if (!userId) {
      error = '无法从该回复中找到对应用户（请确认回复的是管理员收到的转发消息）。';
      return { userId, error };
    }
  } else if (args && args.trim()) {
    const parts = args.trim().split(/\s+/);
    if (parts.length > 0 && parts[0]) {
      userId = parts[0];
      if (!/^\d+$/.test(userId)) {
        error = '无效的用户ID，必须为数字。';
        return { userId: null, error };
      }
    } else {
      error = '未提供用户ID。';
    }
  } else {
    if (requireReply) {
      error = `使用方法：请回复某条消息并输入 ${cmdPrefix}`;
    } else {
      error = `使用方法: 请回复某条消息并输入 ${cmdPrefix}，或输入 ${cmdPrefix} 用户UID`;
    }
    return { userId: null, error };
  }

  if (requireReply && !message.reply_to_message) {
    error = `使用方法：请回复某条消息并输入 ${cmdPrefix}`;
    userId = null;
  }

  return { userId, error };
}

// ---------- 相册（media_group）合并转发 ----------
// 同一相册的每张图是独立更新，先在内存里攒 1.2 秒（最长等 3 秒），
// 再用 copyMessages 整组转发，管理员那边收到的是一个相册而不是散图。
// 若相册条目落在不同 Worker 实例，会各自成组转发，不丢消息。
const ALBUM_FLUSH_DELAY_MS = 1200;
const ALBUM_MAX_WAIT_MS = 3000;
const albumBuffers = new Map();
const recentlyFlushedAlbums = new Map(); // albumClaimKey -> 过期时间，防止同一相册被重复整组转发

function bufferAlbumMessage(sourceMessage, targetChatId, replyToMsgId, extraOptions) {
  const threadId = extraOptions && extraOptions.message_thread_id ? extraOptions.message_thread_id : '';
  const key = `${sourceMessage.chat.id}:${sourceMessage.media_group_id}:${targetChatId}:${threadId}`;
  return new Promise(resolve => {
    let entry = albumBuffers.get(key);
    if (!entry) {
      entry = {
        key,
        items: new Map(),
        leaderMsgId: sourceMessage.message_id,
        firstAt: Date.now(),
        timer: null
      };
      albumBuffers.set(key, entry);
    }
    if (entry.items.has(sourceMessage.message_id)) {
      // 同一条更新重复投递，不重复转发
      resolve({ ok: true, targetMsgId: null, error: null, isAlbumLeader: false, duplicate: true });
      return;
    }
    entry.items.set(sourceMessage.message_id, { sourceMessage, targetChatId, replyToMsgId, extraOptions, resolve });
    if (entry.timer) clearTimeout(entry.timer);
    const delay = Math.max(0, Math.min(ALBUM_FLUSH_DELAY_MS, entry.firstAt + ALBUM_MAX_WAIT_MS - Date.now()));
    entry.timer = setTimeout(() => { flushAlbum(entry).catch(err => console.error('[相册转发] 异常:', err)); }, delay);
  });
}

async function flushAlbum(entry) {
  // 同一 entry 只允许 flush 一次：跨请求 clearTimeout 不可靠时，
  // 多个定时器可能先后触发 flush，不加这个标记会把同一相册整组转发多次
  if (entry.flushed) return;
  entry.flushed = true;
  if (albumBuffers.get(entry.key) === entry) albumBuffers.delete(entry.key);
  const items = Array.from(entry.items.values())
    .sort((a, b) => a.sourceMessage.message_id - b.sourceMessage.message_id);
  if (items.length === 0) return;

  const albumClaimKey = entry.key + ':' + items.map(i => i.sourceMessage.message_id).join(',');
  const now = Date.now();
  if ((recentlyFlushedAlbums.get(albumClaimKey) || 0) > now) {
    items.forEach(item => item.resolve({
      ok: true, targetMsgId: null, error: null,
      isAlbumLeader: false, duplicate: true, albumSize: items.length
    }));
    return;
  }
  recentlyFlushedAlbums.set(albumClaimKey, now + 10 * 60 * 1000);
  if (recentlyFlushedAlbums.size > 500) {
    for (const [k, exp] of recentlyFlushedAlbums) {
      if (exp <= now) recentlyFlushedAlbums.delete(k);
    }
  }
  const sourceChatId = items[0].sourceMessage.chat.id;
  const targetChatId = items[0].targetChatId;

  // 去重：同一条源消息已转发到同一目标（更新重复投递）就不再转发，避免管理员收到两份相册
  const mappedIds = await Promise.all(items.map(async item => {
    const mapping = await getTargetMessage(sourceChatId, item.sourceMessage.message_id);
    return mapping && String(mapping.target_chat_id) === String(targetChatId)
      ? mapping.target_message_id : null;
  }));
  const pendingItems = items.filter((item, idx) => {
    if (!mappedIds[idx]) return true;
    item.resolve({
      ok: true, targetMsgId: mappedIds[idx], error: null,
      isAlbumLeader: false, duplicate: true, albumSize: items.length
    });
    return false;
  });
  if (pendingItems.length === 0) return;

  const leader = pendingItems.find(i => i.sourceMessage.message_id === entry.leaderMsgId) || pendingItems[0];
  const replyItem = pendingItems.find(i => i.replyToMsgId);
  const replyToMsgId = replyItem ? replyItem.replyToMsgId : null;
  const threadId = leader.extraOptions && leader.extraOptions.message_thread_id;

  let targetIds = null;
  let groupError = null;
  if (pendingItems.length > 1) {
    try {
      const body = {
        chat_id: targetChatId,
        from_chat_id: sourceChatId,
        message_ids: pendingItems.map(i => i.sourceMessage.message_id)
      };
      if (threadId) body.message_thread_id = threadId;
      if (replyToMsgId) body.reply_parameters = { message_id: replyToMsgId, allow_sending_without_reply: true };
      // 相册整组复制可能较慢，超时放宽到 30 秒，避免超时后逐条兜底造成重复相册
      const res = await requestTelegram('copyMessages', makeReqBody(body), null, 30000);
      if (res && res.ok && Array.isArray(res.result) && res.result.length > 0) {
        targetIds = res.result.map(r => r.message_id);
      } else {
        groupError = (res && res.description) || 'copyMessages 失败';
      }
    } catch (err) {
      // 超时/网络异常时整组可能已被 Telegram 处理，再逐条兜底会让对方收到两份相册；
      // 宁可不兜底（映射缺失时引用回复还有引用内容兜底）
      console.warn('[相册转发] copyMessages 异常，结果未知，不逐条兜底以免重复:', err && err.message);
      pendingItems.forEach(item => item.resolve({
        ok: true, targetMsgId: null, error: null,
        isAlbumLeader: item === leader, albumSize: pendingItems.length
      }));
      return;
    }
  }

  if (targetIds) {
    await Promise.all(pendingItems.map((item, idx) => targetIds[idx]
      ? saveMessageMapping(
          sourceChatId, item.sourceMessage.message_id, targetChatId, targetIds[idx],
          getMessageType(item.sourceMessage),
          (extractMediaFromMessage(item.sourceMessage) || {}).type || null,
          !!item.sourceMessage.reply_markup
        )
      : Promise.resolve()));
    pendingItems.forEach((item, idx) => item.resolve({
      ok: true,
      targetMsgId: targetIds[idx] || null,
      error: null,
      isAlbumLeader: item === leader,
      albumSize: pendingItems.length
    }));
    return;
  }

  // 整组转发明确失败（或只有一张）时逐条转发兜底，不丢消息
  if (groupError) console.warn('[相册转发] 整组转发失败，改为逐条转发:', groupError);
  for (const item of pendingItems) {
    try {
      const copyObj = {
        chat_id: targetChatId,
        from_chat_id: sourceChatId,
        message_id: item.sourceMessage.message_id,
        ...(item.extraOptions || {})
      };
      if (item.replyToMsgId) copyObj.reply_to_message_id = item.replyToMsgId;
      const res = await copyMessage(copyObj);
      if (res && res.ok && res.result) {
        await saveMessageMapping(
          sourceChatId, item.sourceMessage.message_id, targetChatId, res.result.message_id,
          getMessageType(item.sourceMessage),
          (extractMediaFromMessage(item.sourceMessage) || {}).type || null,
          !!item.sourceMessage.reply_markup
        );
        item.resolve({ ok: true, targetMsgId: res.result.message_id, error: null, isAlbumLeader: item === leader, albumSize: items.length });
      } else {
        item.resolve({ ok: false, targetMsgId: null, error: (res && res.description) || '转发失败', isAlbumLeader: item === leader, albumSize: items.length });
      }
    } catch (err) {
      item.resolve({ ok: false, targetMsgId: null, error: err.message || '未知错误', isAlbumLeader: item === leader, albumSize: items.length });
    }
  }
}

// ---------- 统一转发消息到目标聊天 ----------
async function forwardMessageToChat(sourceMessage, targetChatId, replyToMsgId = null, extraOptions = {}) {
  let quoteFallbackText = null; // 映射查不到时，把被引用内容以引用块形式带上
  // ---------- 自动解析引用 ----------
  const isTopicRootReply = sourceMessage.reply_to_message && sourceMessage.message_thread_id &&
    sourceMessage.reply_to_message.message_id === sourceMessage.message_thread_id;
  if (!replyToMsgId && sourceMessage.reply_to_message && !isTopicRootReply) {
    const refChatId = sourceMessage.reply_to_message.chat.id;
    const refMsgId = sourceMessage.reply_to_message.message_id;
    let foundId = null;

    // 如果引用消息就在目标聊天中，直接使用
    if (String(refChatId) === String(targetChatId)) {
      foundId = refMsgId;
    } else {
      const lookup = async () => {
        // 尝试正向映射：源 -> 目标
        const mapping = await getTargetMessage(refChatId, refMsgId);
        if (mapping && String(mapping.target_chat_id) === String(targetChatId)) {
          return mapping.target_message_id;
        }
        // 尝试反向映射：目标 -> 源
        const revMapping = await getSourceMessage(refChatId, refMsgId);
        if (revMapping && String(revMapping.source_chat_id) === String(targetChatId)) {
          return revMapping.source_message_id;
        }
        return null;
      };
      foundId = await lookup();
      // KV 最终一致：映射可能刚写入还没同步过来（相册刚转发完就被引用回复时常见），
      // 退避重试几次再放弃
      for (const delay of [800, 1600, 3200]) {
        if (foundId) break;
        await sleep(delay);
        foundId = await lookup();
      }
    }

    if (foundId) {
      replyToMsgId = foundId;
      console.log(`[转发引用] 找到映射引用 ${refChatId}:${refMsgId} -> ${targetChatId}:${foundId}`);
    } else {
      console.log(`[转发引用] 未找到映射，改用引用内容兜底`);
      const ref = sourceMessage.reply_to_message;
      const refText = ref.text || ref.caption || '';
      quoteFallbackText = refText
        ? (refText.length > 300 ? refText.slice(0, 300) + '…' : refText)
        : `[${MESSAGE_TYPE_LABELS[detectMessageType(ref)] || '消息'}]`;
    }
  }

  // 相册消息先攒齐整组再转发
  if (sourceMessage.media_group_id && !sourceMessage.text) {
    return bufferAlbumMessage(sourceMessage, targetChatId, replyToMsgId, extraOptions);
  }

  // ---------- 转发逻辑 ----------
  try {
    let sendRes;
    const chatId = sourceMessage.chat.id;
    const msgId = sourceMessage.message_id;
    let targetMsgId = null;
    let msgType = getMessageType(sourceMessage);
    let mediaInfo = extractMediaFromMessage(sourceMessage);

    // 去重：同一条源消息已转发到同一目标（更新重复投递）就不再发第二份
    const existingMapping = await getTargetMessage(chatId, msgId);
    if (existingMapping && String(existingMapping.target_chat_id) === String(targetChatId)) {
      return { ok: true, targetMsgId: existingMapping.target_message_id, error: null, duplicate: true };
    }

    if (sourceMessage.text) {
      const sendObj = {
        chat_id: targetChatId,
        text: sourceMessage.text,
        entities: sourceMessage.entities,
        ...extraOptions
      };
      if (quoteFallbackText && !replyToMsgId) {
        const prefix = quoteFallbackText + '\n\n';
        sendObj.text = prefix + sourceMessage.text;
        sendObj.entities = [
          { type: 'blockquote', offset: 0, length: quoteFallbackText.length },
          ...(sourceMessage.entities || []).map(e => ({ ...e, offset: e.offset + prefix.length }))
        ];
      }
      if (replyToMsgId) sendObj.reply_to_message_id = replyToMsgId;
      sendRes = await sendMessage(sendObj);
    } else {
      const copyObj = {
        chat_id: targetChatId,
        from_chat_id: chatId,
        message_id: msgId,
        ...extraOptions
      };
      if (replyToMsgId) copyObj.reply_to_message_id = replyToMsgId;
      sendRes = await copyMessage(copyObj);
    }

    if (sendRes.ok && sendRes.result) {
      targetMsgId = sendRes.result.message_id;
      await saveMessageMapping(chatId, msgId, targetChatId, targetMsgId, msgType, mediaInfo ? mediaInfo.type : null, !!sourceMessage.reply_markup);
      return { ok: true, targetMsgId, error: null };
    } else {
      const errorMsg = (sendRes && sendRes.description) ? sendRes.description : '转发失败';
      return { ok: false, targetMsgId: null, error: errorMsg };
    }
  } catch (err) {
    return { ok: false, targetMsgId: null, error: err.message || '未知错误' };
  }
}

// ---------- 搜索命令 ----------
async function handleSearchCommand(message, event, args, chatId, threadId, commandMsgId) {
  const { userId, error } = await getUserIdFromReplyOrArgs(message, args, false, 'search');
  if (error) {
    await replyAndDelete(chatId, error, commandMsgId, threadId, event);
    return;
  }
  const userInfo = await getUserInfo(userId);
  if (!userInfo) {
    await replyAndDelete(chatId, `无法找到 UID：${userId} 的用户信息`, commandMsgId, threadId, event);
    return;
  }
  const nickname = await getDisplayName(userId, false);
  await replyAndDelete(chatId, `昵称：${nickname},UID：${userId}`, commandMsgId, threadId, event);
}

// ---------- 通用 fraud 切换 ----------
async function handleFraudToggle(message, event, args, chatId, threadId, commandMsgId, action) {
  let userId = null;
  let error = null;
  const isRemove = (action === 'remove');

  if (message.reply_to_message) {
    userId = await getGuestIdFromReply(message.reply_to_message.message_id, message.reply_to_message.chat.id);
    if (!userId) {
      error = '无法从该回复中找到对应用户（请确认回复的是管理员收到的转发消息）。';
    }
  } else if (args && args.trim()) {
    const trimmed = args.trim().split(/\s+/)[0];
    if (/^\d+$/.test(trimmed)) {
      const num = parseInt(trimmed, 10);
      if (isRemove) {
        const list = await getLocalFraudList();
        if (num >= 1 && num <= list.length) {
          userId = list[num - 1];
        } else {
          userId = trimmed;
        }
      } else {
        userId = trimmed;
      }
    } else {
      error = '无效的用户ID或序号，必须为数字。';
    }
  } else {
    if (isRemove) {
      error = '使用方法: 请回复某条消息并输入 /unfraud，或输入 /unfraud 序号 来移除骗子ID。\n序号可以通过 /list 获取';
    } else {
      error = '使用方法: 请回复某条消息并输入 /fraud，或输入 /fraud 用户UID';
    }
  }

  if (error) {
    await replyAndDelete(chatId, error, commandMsgId, threadId, event);
    return;
  }

  const idStr = String(userId);
  const list = await getLocalFraudList();
  const exists = list.includes(idStr);

  if (action === 'add') {
    if (!exists) {
      await addLocalFraud(idStr);
      await replyAndDelete(chatId, `已添加骗子ID: ${idStr}`, commandMsgId, threadId, event);
    } else {
      await replyAndDelete(chatId, `骗子ID ${idStr} 已存在`, commandMsgId, threadId, event);
    }
  } else { // remove
    if (exists) {
      await removeLocalFraud(idStr);
      await replyAndDelete(chatId, `已移除骗子ID: ${idStr}`, commandMsgId, threadId, event);
    } else {
      await replyAndDelete(chatId, `骗子ID ${idStr} 不在本地列表中`, commandMsgId, threadId, event);
    }
  }
}

// ---------- 通用 block 命令 ----------
async function handleBlockCommand(message, event, args, chatId, threadId, commandMsgId) {
  const { userId, error } = await getUserIdFromReplyOrArgs(message, args, false, 'block');
  if (error) {
    await replyAndDelete(chatId, error, commandMsgId, threadId, event);
    return;
  }
  if (String(userId) === ADMIN_UID) {
    await replyAndDelete(chatId, '不能屏蔽超级管理员', commandMsgId, threadId, event);
    return;
  }
  const nickname = await getDisplayName(userId, false);
  await blockUser(userId);
  await replyAndDelete(chatId, `用户 ${nickname} 已被屏蔽`, commandMsgId, threadId, event);
}

async function handleCheckBlockCommand(message, event, args, chatId, threadId, commandMsgId) {
  const { userId, error } = await getUserIdFromReplyOrArgs(message, args, false, 'checkblock');
  if (error) {
    await replyAndDelete(chatId, error, commandMsgId, threadId, event);
    return;
  }
  const blocked = await isUserBlocked(userId);
  const nickname = await getDisplayName(userId, false);
  await replyAndDelete(chatId, `用户 ${nickname}${blocked ? ' 已被屏蔽' : ' 未被屏蔽'}`, commandMsgId, threadId, event);
}

async function handleUnblockCommand(message, event, args, chatId, threadId, commandMsgId) {
  if (message.reply_to_message) {
    const guestChatId = await getGuestIdFromReply(message.reply_to_message.message_id, message.reply_to_message.chat.id);
    if (guestChatId) {
      const nickname = await getDisplayName(guestChatId, false);
      await unblockUser(guestChatId);
      await replyAndDelete(chatId, `用户 ${nickname} 已解除屏蔽`, commandMsgId, threadId, event);
      return;
    } else {
      await replyAndDelete(chatId, '无法从该回复中找到对应用户（请确认回复的是管理员收到的转发消息）。', commandMsgId, threadId, event);
      return;
    }
  }
  if (args) {
    const index = parseInt(args.split(' ')[0], 10);
    if (!isNaN(index)) {
      await unblockByIndex(index, event, commandMsgId, chatId, threadId);
      return;
    } else {
      await replyAndDelete(chatId, '无效的序号。', commandMsgId, threadId, event);
      return;
    }
  }
  await replyAndDelete(chatId, '使用方法: 请回复某条消息并输入 /unblock，或输入 /unblock 序号 来解除屏蔽用户。\n序号可以通过 /blocklist 获取', commandMsgId, threadId, event);
}

// ---------- 显示屏蔽列表 ----------
async function listBlockedUsers(message, event, args, chatId, threadId, commandMsgId) {
  try {
    const blockedUsers = await getBlockedUsers();
    if (blockedUsers.length === 0) {
      await replyAndDelete(chatId, '没有被屏蔽的用户。', commandMsgId, threadId, event);
    } else {
      const listHtml = await formatUserListHTML(blockedUsers, '被屏蔽的用户列表');
      await replyAndDelete(chatId, listHtml, commandMsgId, threadId, event, { parse_mode: 'HTML' });
    }
  } catch (err) {
    console.error('[listBlockedUsers] 发送失败:', err);
    await replyAndDelete(chatId, `获取屏蔽列表失败: ${err.message || '未知错误'}`, commandMsgId, threadId, event);
  }
}

// ---------- 命令处理器映射表 ----------
const COMMAND_HANDLERS = {
  '/help': { handler: handleHelpCommand, requiresAdmin: true },
  '/mode': { handler: handleModeCommand, requiresAdmin: true },
  '/setgroup': { handler: handleSetGroupCommand, requiresAdmin: true },
  '/filter': { handler: handleFilterCommand, requiresAdmin: true },
  '/guard': { handler: handleGuardCommand, requiresAdmin: true },
  '/stats': { handler: handleStatsCommand, requiresAdmin: true },
  '/del': { handler: handleDelCommand, requiresAdmin: true },
  '/addadmin': { handler: handleAddAdminCommand, requiresAdmin: true },
  '/deladmin': { handler: handleDelAdminCommand, requiresAdmin: true },
  '/adminlist': { handler: handleAdminListCommand, requiresAdmin: true },
  '/search': { handler: handleSearchCommand, requiresAdmin: true },
  '/block': { handler: handleBlockCommand, requiresAdmin: true },
  '/unblock': { handler: handleUnblockCommand, requiresAdmin: true },
  '/checkblock': { handler: handleCheckBlockCommand, requiresAdmin: true },
  '/fraud': { handler: (m,e,a,c,t,msgId) => handleFraudToggle(m,e,a,c,t,msgId,'add'), requiresAdmin: true },
  '/unfraud': { handler: (m,e,a,c,t,msgId) => handleFraudToggle(m,e,a,c,t,msgId,'remove'), requiresAdmin: true },
  '/list': { handler: handleListCommand, requiresAdmin: true },
  '/blocklist': { handler: listBlockedUsers, requiresAdmin: true },
};

// ---------- 通用命令处理函数 ----------
async function processCommand(message, event, command, args, chatId, threadId, commandMsgId) {
  const entry = COMMAND_HANDLERS[command];
  if (!entry) {
    if (await requireAdmin(message, event, commandMsgId)) {
      await replyAndDelete(chatId, `未知命令: ${command}`, commandMsgId, threadId, event);
    }
    return true;
  }
  if (entry.requiresAdmin) {
    if (!(await requireAdmin(message, event, commandMsgId))) return true;
  }
  await entry.handler(message, event, args, chatId, threadId, commandMsgId);
  return true;
}

// ================= 核心：增强的编辑消息处理 =================
async function onEditedMessage(message, event) {

  const fromId = message.from ? message.from.id : null;
  const chatId = message.chat.id.toString();
  const isAdminUser = await isAdmin(fromId);

  if (message.chat.type !== 'private' && !isAdminUser) {
    console.log('[忽略] 非私聊且非管理员的编辑消息，来自', fromId);
    return;
  }

  // 访客编辑消息同样过内容防护，防止先发正常内容再编辑成广告
  if (!isAdminUser && message.chat.type === 'private') {
    const editedType = detectMessageType(message);
    if (await isMsgTypeBlocked(editedType)) {
      const label = MESSAGE_TYPE_LABELS[editedType] || editedType;
      await recordStat('blockedType');
      await recordGuardLog(message, 'type', label);
      if (shouldNotifyFilterBlocked(fromId, editedType)) {
        const res = await sendToTarget(fromId, `🙏 抱歉，管理员已关闭「${label}」消息的接收`);
        if (res && res.ok && res.result && event) {
          scheduleDeletion(fromId, res.result.message_id, AUTO_DELETE_DELAY_MS, event);
        }
      }
      return;
    }
    const nickHit = await checkNickGuard(message);
    if (nickHit) {
      await recordStat(nickHit.word && nickHit.word.startsWith('简介:') ? 'blockedBio' : 'blockedNick');
      await recordGuardLog(message, 'nick', nickHit.word || '');
      await recordGuardHit(fromId, 'nick', message, nickHit.word);
      return;
    }
    const guardHit = await checkContentGuard(message, { checkDup: false });
    if (guardHit) {
      console.log(`[内容防护] 用户 ${fromId} 的编辑消息被拦截：${guardHit.kind}`);
      await recordStat('blocked' + guardHit.kind.charAt(0).toUpperCase() + guardHit.kind.slice(1));
      const hitCount = await recordGuardHit(fromId, guardHit.kind, message, guardHit.word);
      await recordGuardLog(message, guardHit.kind, guardHit.word || '', hitCount);
      if (hitCount < GUARD_AUTO_BLOCK_LIMIT) await notifyGuardBlocked(fromId, guardHit.kind, event, hitCount);
      return;
    }
  }

  const target = await getTargetMessage(chatId, message.message_id);
  if (!target) {
    console.log('[编辑] 未找到映射，忽略');
    return;
  }

  const targetChatId = target.target_chat_id;
  const targetMsgId = target.target_message_id;
  const originalType = target.type;
  const originalMediaType = target.media_type;

  // 1. 优先处理内联键盘的编辑
  if (message.reply_markup) {
    await editMessageReplyMarkup({
      chat_id: targetChatId,
      message_id: targetMsgId,
      reply_markup: message.reply_markup
    }).catch(err => console.error('[编辑] 编辑键盘失败', err));
    return;
  }

  // 2. 处理文本编辑
  if (message.text !== undefined && message.text !== null) {
    if (originalType === 'text') {
      await editMessageText({
        chat_id: targetChatId,
        message_id: targetMsgId,
        text: message.text,
        parse_mode: message.parse_mode || undefined,
        entities: message.entities
      }).catch(err => console.error('[编辑] 编辑文本失败', err));
    } else {
      console.warn('[编辑] 无法将媒体消息编辑为纯文本，忽略');
    }
    return;
  }

  // 3. 单独处理 caption 编辑
  const hasCaptionChange = message.caption !== undefined && message.caption !== null;
  const hasMediaChange = (() => {
    const media = extractMediaFromMessage(message);
    return media && media.file_id;
  })();

  if (hasCaptionChange && (originalType === 'caption' || originalType === 'media')) {
    try {
      await editMessageCaption({
        chat_id: targetChatId,
        message_id: targetMsgId,
        caption: message.caption,
        parse_mode: message.parse_mode || undefined,
        show_caption_above_media: message.show_caption_above_media
      });
      console.log('[编辑] caption 编辑成功');
      if (!hasMediaChange) return;
    } catch (err) {
      console.error('[编辑] editMessageCaption 失败', err);
      if (!hasMediaChange) return;
    }
  }

  // 4. 处理媒体文件替换
  if (hasMediaChange) {
    if (!originalMediaType) {
      console.log('[编辑] 原消息不是媒体，无法替换为媒体，忽略');
      return;
    }
    const newMedia = extractMediaFromMessage(message);
    if (originalMediaType && newMedia.type !== originalMediaType) {
      console.warn(`[编辑] 媒体类型不兼容: 原 ${originalMediaType} -> 新 ${newMedia.type}，仍尝试编辑`);
    }
    const inputMedia = {
      type: newMedia.type,
      media: newMedia.file_id
    };
    if (message.caption) {
      inputMedia.caption = message.caption;
      inputMedia.parse_mode = message.parse_mode || undefined;
    }
    try {
      await editMessageMedia({
        chat_id: targetChatId,
        message_id: targetMsgId,
        media: inputMedia
      });
      console.log('[编辑] 媒体替换成功');
    } catch (err) {
      console.error('[编辑] 替换媒体失败', err);
    }
    return;
  }

  console.log('[编辑] 无支持的编辑内容');
}

// ---------- 转发待发消息 ----------
async function forwardPendingMessage(adminId, targetUserId, event) {
  const pending = await consumePendingMessage(adminId);
  if (!pending) return { success: true, msg: '无待转发消息' };

  let forwardSuccess = false;
  let errorMsg = '';
  try {
    if (pending.message_ids && pending.message_ids.length > 1) {
      const groupRes = await requestTelegram('copyMessages', makeReqBody({
        chat_id: targetUserId,
        from_chat_id: pending.chat_id,
        message_ids: pending.message_ids
      }));
      if (groupRes && groupRes.ok && Array.isArray(groupRes.result) && groupRes.result.length === pending.message_ids.length) {
        await Promise.all(pending.message_ids.map((mid, idx) =>
          saveMessageMapping(adminId, mid, targetUserId, groupRes.result[idx].message_id, 'media', null, false)));
        forwardSuccess = true;
      } else {
        errorMsg = `copyMessages 失败: ${(groupRes && groupRes.description) || '未知错误'}`;
        console.error('[转发待发消息]', errorMsg);
      }
    } else {
    const copyRes = await copyMessage({
      chat_id: targetUserId,
      from_chat_id: pending.chat_id,
      message_id: pending.message_id
    });
    if (copyRes.ok && copyRes.result) {
      const msgType = pending.text ? 'text' : (pending.hasMedia ? 'media' : 'unknown');
      await saveMessageMapping(adminId, pending.message_id, targetUserId, copyRes.result.message_id, msgType, null, false);
      forwardSuccess = true;
    } else {
      errorMsg = `copyMessage 失败: ${copyRes?.description || '未知错误'}`;
      console.error('[转发待发消息]', errorMsg);
      if (pending.text && !pending.hasMedia) {
        const sendRes = await sendMessage({ chat_id: targetUserId, text: pending.text });
        if (sendRes.ok && sendRes.result) {
          await saveMessageMapping(adminId, pending.message_id, targetUserId, sendRes.result.message_id, 'text', null, false);
          forwardSuccess = true;
        } else {
          errorMsg = `sendMessage 失败: ${sendRes?.description || '未知错误'}`;
        }
      }
    }
    }
  } catch (err) {
    errorMsg = `异常: ${err.message}`;
    console.error('[转发待发消息]', err);
  }

  const resultText = forwardSuccess
    ? "✅ 消息已成功转发给目标用户。"
    : `❌ 消息转发失败，请手动重新发送。\n原因: ${errorMsg}`;
  const res = await sendToTarget(adminId, resultText, { reply_to_message_id: pending.message_id });
  if (res && res.ok && res.result && event) {
    scheduleDeletion(adminId, res.result.message_id, AUTO_DELETE_DELAY_MS, event);
  }
  return { success: forwardSuccess, msg: resultText };
}

// -------------------- 消息处理 --------------------
async function onMessage(message, event) {

  const fromId = message.from ? message.from.id : null;
  const chatId = message.chat.id.toString();
  const isUserAdmin = await isAdmin(fromId);
  const currentMode = await getCurrentMode();
  const groupChatId = await getGroupChatId();

  // 忽略群组中的非管理员消息
  if (message.chat.type !== 'private' && !isUserAdmin) {
    console.log('[忽略] 群组中的普通用户消息，来自', fromId);
    return;
  }

  // 访客私聊：限流防刷 + 被屏蔽只提示一次，之后静默忽略
  if (!isUserAdmin && message.chat.type === 'private') {
    if (await isRateLimited(fromId)) {
      console.log('[限流] 访客消息过频，已忽略，来自', fromId);
      return;
    }
    if (await isUserBlocked(fromId)) {
      await notifyBlockedOnce(fromId);
      return;
    }
  }

  // 管理员发消息时顺带检查命令菜单是否需要同步（新增命令后自动更新菜单栏）
  if (isUserAdmin) {
    await ensureCommandsMenuSynced();
    if (event) event.waitUntil(sweepIdleTopics());
  }

  // 加载会话
  if (!chatSessions[chatId]) {
    chatSessions[chatId] = { step: 0, lastInteraction: Date.now() };
  }
  chatSessions[chatId].lastInteraction = Date.now();

  const command = getCommandFromMessage(message);
  const args = message.text ? message.text.slice((command||'').length).trim() : '';
  const commandMsgId = message.message_id;
  const threadId = message.message_thread_id;

  // 管理员回复防护面板的添加/删除词提示：把输入内容作为敏感词增删
  if (isUserAdmin && message.reply_to_message && message.text) {
    const promptText = message.reply_to_message.text || '';
    if (promptText === GUARD_ADD_PROMPT || promptText === GUARD_DEL_PROMPT) {
      await handleGuardWordInput(message, event, promptText === GUARD_ADD_PROMPT? 'add': 'del');
      return;
    }
    if (promptText === GUARD_WL_ADD_PROMPT || promptText === GUARD_WL_DEL_PROMPT) {
      await handleWhitelistInput(message, event, promptText === GUARD_WL_ADD_PROMPT? 'add': 'del');
      return;
    }
  }

  // ================= 处理 /start 命令 =================
  if (command === '/start') {
    const userId = fromId;
    if (isUserAdmin) {
      await sendStartMessage(userId);
      await setVerified(userId);
      return;
    }
    const nickHit = await checkNickGuard(message);
    if (nickHit) {
      await recordStat(nickHit.word && nickHit.word.startsWith('简介:') ? 'blockedBio' : 'blockedNick');
      await recordGuardLog(message, 'nick', nickHit.word || '');
      await recordGuardHit(userId, 'nick', message, nickHit.word);
      return;
    }
    await recordVisitor(userId);
    if (await isVerified(userId)) {
      await sendStartMessage(userId);
      await initUserTopicIfNeeded(userId);
    } else {
      const expiredHandled = await handleExpiredVerification(userId);
      if (!expiredHandled) await sendVerify(userId);
    }
    return;
  }

  // ================= 统一处理所有其他命令 =================
  if (command && command !== '/start') {
    await processCommand(message, event, command, args, chatId, threadId, commandMsgId);
    return;
  }

  // ================= 非命令消息按角色处理 =================

  // 普通用户（非管理员）私聊消息
  if (!isUserAdmin) {
    await handleGuestMessage(message, event);
    return;
  }

  // 管理员在群组中的回复
  if (groupChatId && String(chatId) === String(groupChatId) && isUserAdmin) {
    await recordStat('adminReplies');
    await handleGroupAdminReply(message, event, groupChatId);
    return;
  }

  // 管理员私聊消息（非命令）
  if (isUserAdmin && message.chat.type === 'private') {
    await recordStat('adminReplies');
    await handlePrivateAdminForward(message, event, chatId, fromId);
    return;
  }

  // 理论上不会到达这里
  console.log('[onMessage] 未处理的消息 chat_type:', message.chat && message.chat.type);
}

// ---------- 群组管理员回复 ----------
async function handleGroupAdminReply(message, event, groupChatId) {
  let targetUserId = null;
  if (message.message_thread_id) {
    targetUserId = await getJson('topic_user_' + message.message_thread_id);
  }

  if (targetUserId) {
    let originalUserMsgId = null;
    if (message.reply_to_message && message.reply_to_message.message_id !== message.message_thread_id) {
      const sourceInfo = await getSourceMessage(groupChatId, message.reply_to_message.message_id);
      if (sourceInfo) originalUserMsgId = sourceInfo.source_message_id;
    }

    const result = await forwardMessageToChat(message, targetUserId, originalUserMsgId);
    if (!result.ok && result.isAlbumLeader !== false) {
      const errMsg = `❌ 发送失败: ${result.error || '未知错误'}`;
      const sent = await sendToTargetWithThread(groupChatId, errMsg, message.message_thread_id, {
        reply_to_message_id: message.message_id
      });
      if (sent && sent.ok && sent.result && event) {
        scheduleDeletion(groupChatId, sent.result.message_id, AUTO_DELETE_DELAY_MS, event);
      }
    }
  } else if (message.reply_to_message && message.reply_to_message.from && String(message.reply_to_message.from.id) === String(TOKEN).split(':')[0]) {
    // 只在引用自己转发的消息却找不到映射时警告；普通消息静默，避免同群另一个 Bot 插嘴
    let errorMsg = '⚠️ 无法确定要发送给哪位用户。\n\n';
    if (message.message_thread_id) {
      errorMsg += `当前话题ID: ${message.message_thread_id}\n未找到对应的用户映射。\n\n`;
    } else {
      errorMsg += '当前消息不在话题中（缺少 message_thread_id）。\n\n';
    }
    errorMsg += '请确保：\n1️⃣ 消息发送在机器人创建的话题内\n2️⃣ 话题已正确关联用户（用户曾发过消息）\n3️⃣ 如问题持续，请让用户重新发一条消息以重建映射。';
    
    const sent = await sendToTargetWithThread(groupChatId, errorMsg, message.message_thread_id, {
      reply_to_message_id: message.message_id
    });
    if (sent && sent.ok && sent.result && event) {
      scheduleDeletion(groupChatId, sent.result.message_id, AUTO_DELETE_DELAY_MS, event);
    }
  }
}

// 管理员未选目标时发的相册：攒齐后整组作为待发消息，只弹一次选择按钮
const pendingAlbumBuffers = new Map();

function bufferPendingAlbum(adminId, message, event) {
  const key = `${adminId}:${message.media_group_id}`;
  return new Promise(resolve => {
    let entry = pendingAlbumBuffers.get(key);
    if (!entry) {
      entry = { key, items: new Map(), firstAt: Date.now(), timer: null, event };
      pendingAlbumBuffers.set(key, entry);
    }
    if (entry.items.has(message.message_id)) { resolve(); return; }
    entry.items.set(message.message_id, { message, resolve });
    if (entry.timer) clearTimeout(entry.timer);
    const delay = Math.max(0, Math.min(ALBUM_FLUSH_DELAY_MS, entry.firstAt + ALBUM_MAX_WAIT_MS - Date.now()));
    entry.timer = setTimeout(async () => {
      if (entry.flushed) return;
      entry.flushed = true;
      if (pendingAlbumBuffers.get(key) === entry) pendingAlbumBuffers.delete(key);
      const items = Array.from(entry.items.values())
        .sort((a, b) => a.message.message_id - b.message.message_id);
      try {
        await savePendingMessage(adminId, items[0].message, items.map(i => i.message.message_id));
        const recentChatButtons = await generateRecentChatButtons(adminId);
        const sent = await sendToTarget(adminId, "没有设置当前聊天目标!\n请先通过【回复某条消息】或【点击下方按钮】来设置聊天目标。", {
          reply_markup: recentChatButtons.reply_markup
        });
        if (sent && sent.ok && sent.result && entry.event) {
          scheduleDeletion(adminId, sent.result.message_id, AUTO_DELETE_DELAY_MS, entry.event);
        }
      } catch (err) {
        console.error('[待发相册] 处理失败:', err);
      }
      items.forEach(i => i.resolve());
    }, delay);
  });
}

// ---------- 私聊管理员转发 ----------
async function handlePrivateAdminForward(message, event, chatId, adminId) {
  if (message.reply_to_message) {
    const guestChatId = await getGuestIdFromReply(message.reply_to_message.message_id, message.reply_to_message.chat.id);
    if (guestChatId) {
      await setCurrentChatTarget(adminId, guestChatId);
      await saveRecentChatTargets(adminId, guestChatId);
      const result = await forwardMessageToChat(message, guestChatId);
      if (!result.ok && result.isAlbumLeader !== false) {
        const errorMsg = `❌ 消息转发失败: ${result.error || '未知错误'}`;
        const sent = await sendToTarget(chatId, errorMsg, { reply_to_message_id: message.message_id });
        if (sent && sent.ok && sent.result && event) {
          scheduleDeletion(chatId, sent.result.message_id, AUTO_DELETE_DELAY_MS, event);
        }
      }
      return;
    }
  }

  let currentTarget = await getCurrentChatTarget(adminId);
  if (!currentTarget) {
    if (message.media_group_id && !message.text) {
      await bufferPendingAlbum(adminId, message, event);
      return;
    }
    await savePendingMessage(adminId, message);
    const recentChatButtons = await generateRecentChatButtons(adminId);
    const sent = await sendToTarget(adminId, "没有设置当前聊天目标!\n请先通过【回复某条消息】或【点击下方按钮】来设置聊天目标。", {
      reply_markup: recentChatButtons.reply_markup
    });
    if (sent && sent.ok && sent.result && event) {
      scheduleDeletion(adminId, sent.result.message_id, AUTO_DELETE_DELAY_MS, event);
    }
    return;
  }
  const result = await forwardMessageToChat(message, currentTarget);
  if (!result.ok && result.isAlbumLeader !== false) {
    const errorMsg = `❌ 消息转发失败: ${result.error || '未知错误'}`;
    const sent = await sendToTarget(chatId, errorMsg, { reply_to_message_id: message.message_id });
    if (sent && sent.ok && sent.result && event) {
      scheduleDeletion(chatId, sent.result.message_id, AUTO_DELETE_DELAY_MS, event);
    }
  }
}

// -------------------- 访客消息处理（普通用户私聊） --------------------
async function handleGuestMessage(message, event) {
  const userId = message.from.id;
  // 屏蔽检查已在 onMessage 入口静默处理
  await recordVisitor(userId);
  await recordStat('visitorMessages');

  // ===== 消息类型过滤 =====
  const msgType = detectMessageType(message);
  if (await isMsgTypeBlocked(msgType)) {
    const label = MESSAGE_TYPE_LABELS[msgType] || msgType;
    console.log(`[消息过滤] 用户 ${userId} 发送的 ${msgType} 类型被拦截`);
    await recordStat('blockedType');
    await recordGuardLog(message, 'type', label);
    if (shouldNotifyFilterBlocked(userId, msgType)) {
      const res = await sendToTarget(userId, `🙏 抱歉，管理员已关闭「${label}」消息的接收`);
      if (res && res.ok && res.result && event) {
        scheduleDeletion(userId, res.result.message_id, AUTO_DELETE_DELAY_MS, event);
      }
    }
    return;
  }

  // 昵称敏感词检查在验证之前，命中直接屏蔽，不出验证题
  const nickHit = await checkNickGuard(message);
  if (nickHit) {
    console.log(`[内容防护] 用户 ${userId} 昵称命中敏感词，直接屏蔽`);
    await recordStat(nickHit.word && nickHit.word.startsWith('简介:') ? 'blockedBio' : 'blockedNick');
    await recordGuardLog(message, 'nick', nickHit.word || '');
    await recordGuardHit(userId, 'nick', message, nickHit.word);
    return;
  }

  // 使用封装的验证流程
  const verified = await ensureVerifiedOrPrompt(userId);
  if (!verified) return;

  // ===== 内容防护：链接/@引流、敏感词、重复内容 =====
  const guardHit = await checkContentGuard(message);
  if (guardHit) {
    console.log(`[内容防护] 用户 ${userId} 的消息被拦截：${guardHit.kind}`);
    await recordStat('blocked' + guardHit.kind.charAt(0).toUpperCase() + guardHit.kind.slice(1));
    const hitCount = await recordGuardHit(userId, guardHit.kind, message, guardHit.word, guardHit.streak);
    await recordGuardLog(message, guardHit.kind, guardHit.word || '', hitCount);
    if (hitCount < GUARD_AUTO_BLOCK_LIMIT) await notifyGuardBlocked(userId, guardHit.kind, event, hitCount);
    return;
  }

  const currentMode = await getCurrentMode();
  const groupChatId = await getGroupChatId();
  if (currentMode === 'group' && groupChatId) {
    const nicknamePlain = await getDisplayName(userId, false);
    let topicId = await ensureUserTopic(userId, nicknamePlain);
    if (!topicId) {
      console.error('无法创建话题，群组ID可能不正确或机器人无权限');
      await sendToTarget(userId, '❌ 消息发送失败，请稍后重试。');
      return;
    }
    const topicResult = await forwardUserMessageToTopic(userId, topicId, message);
    if (topicResult && topicResult.ok) await recordStat('forwarded');
    if (!topicResult || !topicResult.ok) {
      if (!topicResult || topicResult.isAlbumLeader !== false) {
        await sendToTarget(userId, '❌ 消息发送失败，请稍后重试。');
      }
      return;
    }
    if (topicResult.isAlbumLeader !== false) {
      const isFirst = !(await nfd.get('topic_initialized_' + topicId));
      if (isFirst) {
        await sendAdminButtonsInTopic(topicId, userId);
        await nfd.put('topic_initialized_' + topicId, '1');
      }
    }
    return;
  } else {
    // 私聊模式：消息只发给超级管理员 (ADMIN_UID)
    const result = await forwardMessageToChat(message, ADMIN_UID);
    if (result.ok) await recordStat('forwarded');
    if (result.ok && result.targetMsgId) {
      if (result.isAlbumLeader !== false) {
        const currentTarget = await getCurrentChatTarget(ADMIN_UID);
        if (String(currentTarget) !== String(userId)) {
          await sendAdminInterface(userId, ADMIN_UID, null, 'private');
        }
        await saveRecentChatTargets(ADMIN_UID, userId);
      }
    } else if (!result.duplicate) {
      console.error('[私聊转发] 转发失败:', result.error);
      if (result.isAlbumLeader !== false) {
        await sendToTarget(userId, '❌ 消息发送失败，请稍后重试。');
      }
    }
    return;
  }
}

// -------------------- 辅助函数（命令处理） --------------------
async function unblockByIndex(index, event, commandMsgId, chatId, threadId) {
  const blockedUsers = await getBlockedUsers();
  if (index < 1 || index > blockedUsers.length) {
    await replyAndDelete(chatId, '无效的序号。', commandMsgId, threadId, event);
    return;
  }
  const guestChatId = blockedUsers[index - 1];
  await unblockUser(guestChatId);
  const nickname = await getDisplayName(guestChatId, false);
  await replyAndDelete(chatId, `用户 ${nickname} 已解除屏蔽`, commandMsgId, threadId, event);
}

// ================= 回调处理 =================
async function handleVerifyCallback(callbackQuery, chatId, selIdx) {
  if (String(callbackQuery.from.id) !== String(chatId)) {
    await answerCallbackQuery(callbackQuery.id, '不要乱动别人的操作哟👻', true);
    return;
  }
  await answerCallbackQuery(callbackQuery.id);

  const key = 'verify-' + chatId;
  const rec = await getJson(key);
  if (!rec) {
    await sendToTarget(chatId, '验证已过期或不存在，请重试。');
    await sendVerify(chatId);
    return;
  }
  if (Date.now() > rec.expires) {
    await handleExpiredVerification(chatId);
    return;
  }
  if (await isVerifyLocked(chatId)) return;

  const attemptKey = 'verify-attempts-' + chatId;
  let attempts = await getJson(attemptKey) || 0;
  if (selIdx === rec.correctIndex) {
    await setVerified(chatId);
    await deleteKey(key);
    await deleteKey(attemptKey);
    if (rec.message_id) await safeDeleteMessage(chatId, rec.message_id);
    await sendStartMessage(chatId);
    await initUserTopicIfNeeded(chatId);
    return;
  } else {
    attempts = Number(attempts) + 1;
    await setJson(attemptKey, attempts);
    if (attempts >= VERIFY_MAX_ATTEMPTS) {
      const until = await lockUser(chatId);
      await deleteOldVerifyMsg(chatId);
      await deleteKey(attemptKey);
      await sendLockMessage(chatId, until);
      return;
    } else {
      await deleteOldVerifyMsg(chatId);
      await sendVerify(chatId);
      return;
    }
  }
}

// 处理管理员回调动作
async function handleAdminCallback(action, uid, targetChatId, targetThreadId, message, event, adminId) {
  // 内部辅助：发送消息并自动删除
  async function sendAndDelete(chatId, text, threadId, extra = {}) {
    const res = await sendToTargetWithThread(chatId, text, threadId, extra);
    if (res && res.ok && res.result && event) {
      scheduleDeletion(chatId, res.result.message_id, AUTO_DELETE_DELAY_MS, event);
    }
    return res;
  }

  // 内部辅助：处理列表显示
  async function handleListCallback(listType) {
    try {
      const list = listType === 'fraud' ? await getLocalFraudList() : await getBlockedUsers();
      const title = listType === 'fraud' ? '本地骗子ID列表' : '被屏蔽的用户列表';
      const text = await formatUserListHTML(list, title);
      await sendAndDelete(targetChatId, text, targetThreadId, { parse_mode: 'HTML' });
    } catch (err) {
      await sendAndDelete(targetChatId, `获取列表失败: ${err.message || '未知错误'}`, targetThreadId);
    }
  }

  // 内部辅助：处理用户修改操作
  async function handleUserModify(actionType) {
    const uidStr = String(uid);
    const namePlain = await getDisplayName(uidStr, false);
    switch (actionType) {
      case 'block':
        if (uidStr === ADMIN_UID) {
          await sendAndDelete(targetChatId, '不能屏蔽超级管理员', targetThreadId);
          return;
        }
        await blockUser(uidStr);
        await sendAndDelete(targetChatId, `用户 ${namePlain} 已被屏蔽`, targetThreadId);
        break;
      case 'unblock':
        await unblockUser(uidStr);
        await sendAndDelete(targetChatId, `用户 ${namePlain} 已解除屏蔽`, targetThreadId);
        break;
      case 'checkblock': {
        const blocked = await isUserBlocked(uidStr);
        await sendAndDelete(targetChatId, `用户 ${namePlain}${blocked ? ' 已被屏蔽' : ' 未被屏蔽'}`, targetThreadId);
        break;
      }
      case 'fraud': {
        const list = await getLocalFraudList();
        if (!list.includes(uidStr)) {
          await addLocalFraud(uidStr);
          await sendAndDelete(targetChatId, `已添加骗子ID: ${uidStr}`, targetThreadId);
        } else {
          await sendAndDelete(targetChatId, `骗子ID ${uidStr} 已存在`, targetThreadId);
        }
        break;
      }
      case 'unfraud': {
        const list = await getLocalFraudList();
        const idx = list.indexOf(uidStr);
        if (idx > -1) {
          await removeLocalFraud(uidStr);
          await sendAndDelete(targetChatId, `已移除骗子ID: ${uidStr}`, targetThreadId);
        } else {
          await sendAndDelete(targetChatId, `骗子ID ${uidStr} 不在本地列表中`, targetThreadId);
        }
        break;
      }
      default:
        await sendAndDelete(targetChatId, `未知操作: ${actionType}`, targetThreadId);
    }
  }

  switch (action) {
    case 'select': {
      const namePlain = await getDisplayName(uid, false);
      await setCurrentChatTarget(adminId, uid);
      await saveRecentChatTargets(adminId, uid);
      await saveChatSession(adminId, uid);
      await sendAndDelete(targetChatId, `已选择当前聊天目标：${namePlain} ${uid}`, targetThreadId, {
        reply_to_message_id: message ? message.message_id : undefined
      });
      await forwardPendingMessage(adminId, uid, event);
      break;
    }
    case 'search': {
      const userInfo = await getUserInfo(uid);
      if (!userInfo) {
        await sendAndDelete(targetChatId, `无法找到 UID：${uid} 的用户信息`, targetThreadId);
        break;
      }
      const nickname = await getDisplayName(uid, false);
      await sendAndDelete(targetChatId, `昵称：${nickname},UID：${uid}`, targetThreadId);
      break;
    }
    case 'block':
    case 'unblock':
    case 'checkblock':
    case 'fraud':
    case 'unfraud':
      await handleUserModify(action);
      break;
    case 'list':
      await handleListCallback('fraud');
      break;
    case 'blocklist':
      await handleListCallback('block');
      break;
    case 'end': {
      const chatId = message.chat.id;
      const topicId = message.message_thread_id;
      if (!topicId) {
        await sendAndDelete(chatId, '无法获取话题 ID，请确认消息是否位于话题中。', targetThreadId);
        break;
      }
      const delRes = await requestTelegram('deleteForumTopic', makeReqBody({
        chat_id: chatId,
        message_thread_id: topicId
      }));
      if (delRes.ok) {
        await deleteKey('user_topic_' + uid);
        await deleteKey('topic_user_' + topicId);
        await deleteKey('topic_initialized_' + topicId);
        await deleteKey('verified-' + uid);
        await deleteKey('verify-attempts-' + uid);
        await deleteKey('verify-lock-' + uid);
        await safeDeleteMessage(chatId, message.message_id);
      } else {
        await sendAndDelete(chatId, `删除话题失败: ${JSON.stringify(delRes)}`, targetThreadId);
      }
      break;
    }
    case 'cancel': {
      try {
        const namePlain = await getDisplayName(uid, false);
        if (message && message.chat && message.message_id) {
          await safeDeleteMessage(message.chat.id, message.message_id);
        }
        await consumePendingMessage(adminId);
        const currentTarget = await getCurrentChatTarget(adminId);
        let text;
        if (currentTarget && String(currentTarget) === String(uid)) {
          await deleteKey(`currentChatTarget_${adminId}`);
          text = `已取消当前聊天目标：${namePlain} ${uid}`;
        } else {
          text = `已取消选择：${namePlain} ${uid}，当前聊天目标保持不变。`;
        }
        await sendAndDelete(targetChatId, text, targetThreadId);
      } catch (e) {
        console.error('[onCallbackQuery][cancel] overall failed', e);
        await consumePendingMessage(adminId);
        await sendAndDelete(targetChatId, `已取消操作 UID：${uid}`, targetThreadId);
      }
      break;
    }
    default:
      await sendAndDelete(targetChatId, `未知操作: ${action}`, targetThreadId);
  }
}

async function onCallbackQuery(callbackQuery, event) {
  const data = callbackQuery.data;
  const message = callbackQuery.message;
  const senderId = callbackQuery.from.id;

  // ===== 验证回调 =====
  if (data && data.startsWith('verify_')) {
    const [_, chatId, selIdx] = data.split('_');
    await handleVerifyCallback(callbackQuery, chatId, parseInt(selIdx, 10));
    return;
  }

  // ===== 非 verify 回调，需要管理员权限 =====
  if (!(await isAdmin(senderId))) {
    await answerCallbackQuery(callbackQuery.id, '仅限管理员使用该按钮', true);
    return;
  }

  // ===== 消息过滤面板回调 =====
  if (data === 'filter_noop') {
    await answerCallbackQuery(callbackQuery.id);
    return;
  }
  if (data === 'filter_allow_all') {
    await handleFilterAllowAllCallback(callbackQuery);
    return;
  }
  if (data === 'filter_block_all') {
    await handleFilterBlockAllCallback(callbackQuery);
    return;
  }
  if (data === 'filter_close') {
    await handleFilterCloseCallback(callbackQuery);
    return;
  }
  if (data === 'guard_add' || data === 'guard_del') {
    await handleGuardAddDelCallback(callbackQuery, data.slice('guard_'.length), event);
    return;
  }
  if (data === 'guard_wl') {
    await handleGuardViewCallback(callbackQuery, 'wl');
    return;
  }
  if (data === 'guard_wl_add' || data === 'guard_wl_del') {
    await handleGuardAddDelCallback(callbackQuery, data.slice('guard_wl_'.length), event, true);
    return;
  }
  if (data && (data.startsWith('guard_wl_add_uid_') || data.startsWith('guard_wl_del_uid_'))) {
    const isAdd = data.startsWith('guard_wl_add_uid_');
    const uid = data.slice(isAdd ? 'guard_wl_add_uid_'.length : 'guard_wl_del_uid_'.length);
    const config = await getGuardConfig();
    if (isAdd && !config.whitelist.includes(uid)) config.whitelist.push(uid);
    if (!isAdd) config.whitelist = config.whitelist.filter(x => x !== uid);
    await setGuardConfig(config);
    const opts = {};
    if (message.message_thread_id) opts.message_thread_id = message.message_thread_id;
    const res = await sendToTarget(message.chat.id, isAdd ? `已加入白名单：${uid}` : `已移出白名单：${uid}`, opts);
    if (res && res.ok && res.result && event) {
      scheduleDeletion(message.chat.id, res.result.message_id, AUTO_DELETE_DELAY_MS, event);
    }
    await answerCallbackQuery(callbackQuery.id);
    return;
  }
  if (data === 'guard_notify_del') {
    try { await deleteTelegramMessage(message.chat.id, message.message_id); } catch (e) {}
    await answerCallbackQuery(callbackQuery.id);
    return;
  }
  if (data === 'guard_log_clear') {
    await handleGuardLogClearCallback(callbackQuery);
    return;
  }
  if (data === 'guard_words' || data === 'guard_log' || data === 'guard_back') {
    await handleGuardViewCallback(callbackQuery, data.slice('guard_'.length));
    return;
  }
  if (data && data.startsWith('guard_toggle_')) {
    await handleGuardToggleCallback(callbackQuery, data.slice('guard_toggle_'.length));
    return;
  }
  if (data === 'stats_refresh') {
    await handleStatsRefreshCallback(callbackQuery);
    return;
  }
  if (data && data.startsWith('filter_toggle_')) {
    const type = data.slice('filter_toggle_'.length);
    await handleFilterCallback(callbackQuery, type, event);
    return;
  }

  // ===== 从管理面板呼出过滤面板 =====
  if (data && data.startsWith('guard_open_')) {
    const currentMode = await getCurrentMode();
    const groupChatId = await getGroupChatId();
    const isGroupMode = (currentMode === 'group' && groupChatId && String(message.chat.id) === String(groupChatId));
    const targetChatId = isGroupMode ? message.chat.id : senderId;
    const targetThreadId = isGroupMode ? message.message_thread_id : undefined;
    await handleGuardCommand(null, event, '', targetChatId, targetThreadId, null);
    await answerCallbackQuery(callbackQuery.id);
    return;
  }
  if (data && data.startsWith('filter_open_')) {
    const currentMode = await getCurrentMode();
    const groupChatId = await getGroupChatId();
    const isGroupMode = (currentMode === 'group' && groupChatId && String(message.chat.id) === String(groupChatId));
    const targetChatId = isGroupMode ? message.chat.id : senderId;
    const targetThreadId = isGroupMode ? message.message_thread_id : undefined;

    await handleFilterCommand(null, event, '', targetChatId, targetThreadId, null);
    await answerCallbackQuery(callbackQuery.id);
    return;
  }

  // ===== 原有解析逻辑（管理员按钮回调）=====
  const [action, ...args] = data.split('_');

  // 确定目标聊天和话题
  const currentMode = await getCurrentMode();
  const groupChatId = await getGroupChatId();
  const isGroupMode = (currentMode === 'group' && groupChatId && String(message.chat.id) === String(groupChatId));
  const targetChatId = isGroupMode ? message.chat.id : senderId;
  const targetThreadId = isGroupMode ? message.message_thread_id : undefined;

  // 提取 UID（对于 list/blocklist 等操作，UID 可能被忽略）
  const uid = args.length > 0 ? args.join('_') : '';

  try {
    await handleAdminCallback(action, uid, targetChatId, targetThreadId, message, event, senderId);
  } catch (err) {
    console.error('[onCallbackQuery] handler error', err);
    const errRes = await sendToTargetWithThread(targetChatId, `处理回调出错: ${err && err.message ? err.message : err}`, targetThreadId);
    if (errRes && errRes.ok && errRes.result && event) {
      scheduleDeletion(targetChatId, errRes.result.message_id, AUTO_DELETE_DELAY_MS, event);
    }
  }

  // 应答回调
  try {
    await answerCallbackQuery(callbackQuery.id);
  } catch (e) {
    console.warn('[onCallbackQuery] final answerCallbackQuery failed', e);
  }
}

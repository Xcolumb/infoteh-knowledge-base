// Клиент Bot API мессенджера MAX (platform-api2.max.ru).
// Документация: https://dev.max.ru/docs-api
import config from '../config.js';

export class MaxApiError extends Error {
  constructor(message, { status = 0, code = '', retryAfter = 0 } = {}) {
    super(message);
    this.name = 'MaxApiError';
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

function endpoint(path, query) {
  const url = new URL(config.max.apiBase + path);
  for (const [key, value] of Object.entries(query || {})) {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
  }
  return url.toString();
}

async function call(path, { method = 'GET', query, body, timeoutMs = 10000, fetchImpl } = {}) {
  const token = config.max.token;
  if (!token) throw new MaxApiError('MAX_BOT_TOKEN не задан', { code: 'not.configured' });

  const doFetch = fetchImpl || globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await doFetch(endpoint(path, query), {
      method,
      headers: {
        Authorization: token,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal
    });
  } catch (error) {
    clearTimeout(timer);
    if (error.name === 'AbortError') throw new MaxApiError('Тайм-аут запроса к MAX', { code: 'timeout' });
    throw new MaxApiError(`Ошибка сети MAX: ${error.message}`, { code: 'network' });
  }
  clearTimeout(timer);

  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }

  if (!response.ok || (data && data.success === false)) {
    const retryAfter = Number(response.headers?.get?.('retry-after')) || 0;
    throw new MaxApiError((data && data.message) || `MAX API: HTTP ${response.status}`, {
      status: response.status,
      code: (data && data.code) || '',
      retryAfter
    });
  }

  return data;
}

export async function getMe(options = {}) {
  return call('/me', options);
}

export async function sendMessage({ chatId, userId, text, buttonUrl = '', buttonText = 'Открыть систему', format = '', fetchImpl } = {}) {
  if (!chatId && !userId) throw new MaxApiError('Не указан получатель сообщения', { code: 'bad.request' });
  const value = String(text || '').slice(0, 4000);
  const body = { text: value, notify: true };
  if (format) body.format = format;

  if (buttonUrl) {
    body.attachments = [{
      type: 'inline_keyboard',
      payload: {
        buttons: [[{ type: 'link', text: buttonText.slice(0, 128), url: buttonUrl }]]
      }
    }];
  }

  return call('/messages', {
    method: 'POST',
    query: chatId ? { chat_id: chatId } : { user_id: userId },
    body,
    fetchImpl
  });
}

export async function getSubscriptions(options = {}) {
  return call('/subscriptions', options);
}

export async function subscribeWebhook({ url, secret, updateTypes = ['bot_started', 'bot_stopped', 'message_created'] } = {}) {
  if (!url) throw new MaxApiError('Не указан URL webhook', { code: 'bad.request' });
  return call('/subscriptions', {
    method: 'POST',
    body: { url, secret, update_types: updateTypes }
  });
}

export async function unsubscribeWebhook(url) {
  return call('/subscriptions', { method: 'DELETE', query: { url } });
}

export async function getUpdates({ marker, timeout = 30, fetchImpl } = {}) {
  return call('/updates', { query: { marker, timeout }, timeoutMs: (timeout + 10) * 1000, fetchImpl });
}

export function maxIsConfigured() {
  return Boolean(config.max.enabled && config.max.token);
}

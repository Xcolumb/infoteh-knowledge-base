// Привязка сотрудников к MAX и отправка push-уведомлений.
import crypto from 'crypto';
import config from '../config.js';
import { logger } from './logger.js';
import { MaxApiError, maxIsConfigured, sendMessage } from './max.js';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function randomCode(length = 8) {
  const bytes = crypto.randomBytes(length);
  let code = '';
  for (let i = 0; i < length; i += 1) code += ALPHABET[bytes[i] % ALPHABET.length];
  return code;
}

function nowIso() {
  return new Date().toISOString();
}

function publicUrl() {
  return config.publicUrl || '';
}

function replyOptions(fetchImpl) {
  return { fetchImpl };
}

export function createLinkCode(db, employeeId, ttlMinutes = config.max.linkCodeTtlMinutes) {
  const employee = db.prepare('SELECT "ID_сотрудника" AS id, "ФИО" AS fullName, "Заблокирован" AS blocked FROM "Сотрудник" WHERE "ID_сотрудника" = ?').get(employeeId);
  if (!employee || employee.blocked) return null;

  db.prepare('DELETE FROM "MAX_код" WHERE "ID_сотрудника" = ? AND "Использован" = 0').run(employeeId);
  const code = randomCode();
  const created = nowIso();
  const expires = new Date(Date.now() + Math.max(1, ttlMinutes) * 60 * 1000).toISOString();
  db.prepare('INSERT INTO "MAX_код" ("Код", "ID_сотрудника", "Создан", "Истекает", "Использован") VALUES (?, ?, ?, ?, 0)')
    .run(code, employeeId, created, expires);

  return { code, createdAt: created, expiresAt: expires, botUsername: config.max.botUsername };
}

export function linkByCode(db, { code, maxUserId, chatId, username = null }) {
  const normalized = String(code || '').trim().toUpperCase();
  if (!/^[A-Z2-9]{6,12}$/.test(normalized)) return { ok: false, reason: 'invalid' };

  const row = db.prepare(`
    SELECT k."Код" AS code, k."ID_сотрудника" AS employeeId, k."Истекает" AS expiresAt,
           e."ФИО" AS fullName, e."Табельный_номер" AS tabNumber, e."Заблокирован" AS blocked
    FROM "MAX_код" k JOIN "Сотрудник" e ON e."ID_сотрудника" = k."ID_сотрудника"
    WHERE k."Код" = ? AND k."Использован" = 0
  `).get(normalized);

  if (!row) return { ok: false, reason: 'not_found' };
  if (new Date(row.expiresAt).getTime() < Date.now()) return { ok: false, reason: 'expired' };
  if (row.blocked) return { ok: false, reason: 'blocked' };

  const linkedAt = nowIso();
  db.transaction(() => {
    db.prepare(`
      INSERT INTO "MAX_подписка" ("ID_сотрудника", "MAX_user_id", "chat_id", "username", "linked_at", "active")
      VALUES (?, ?, ?, ?, ?, 1)
      ON CONFLICT ("ID_сотрудника") DO UPDATE SET
        "MAX_user_id" = excluded."MAX_user_id",
        "chat_id" = excluded."chat_id",
        "username" = excluded."username",
        "linked_at" = excluded."linked_at",
        "active" = 1
    `).run(row.employeeId, maxUserId || null, chatId || null, username, linkedAt);
    db.prepare('UPDATE "MAX_код" SET "Использован" = 1 WHERE "Код" = ?').run(normalized);
  })();

  return { ok: true, employeeId: row.employeeId, fullName: row.fullName, tabNumber: row.tabNumber };
}

export function unlinkByEmployee(db, employeeId) {
  const result = db.prepare('UPDATE "MAX_подписка" SET "active" = 0 WHERE "ID_сотрудника" = ?').run(employeeId);
  return Boolean(result.changes);
}

export function unlinkByMaxUser(db, maxUserId) {
  const result = db.prepare('UPDATE "MAX_подписка" SET "active" = 0 WHERE "MAX_user_id" = ?').run(maxUserId);
  return Boolean(result.changes);
}

export function linkStatus(db, employeeId) {
  const row = db.prepare(`
    SELECT s."active" AS active, s."username" AS username, s."linked_at" AS linkedAt
    FROM "MAX_подписка" s WHERE s."ID_сотрудника" = ?
  `).get(employeeId);
  return {
    configured: maxIsConfigured(),
    linked: Boolean(row && row.active),
    username: row?.username || null,
    linkedAt: row?.linkedAt || null,
    botUsername: config.max.botUsername || null
  };
}

async function reply(fetchImpl, { chatId, userId, text, buttonUrl }) {
  try {
    await sendMessage({ chatId, userId, text, buttonUrl, fetchImpl });
  } catch (error) {
    logger.warn('Не удалось ответить в MAX', { error: error.message, code: error.code || '' });
  }
}

export async function handleUpdate(db, update, { fetchImpl } = {}) {
  if (!update || typeof update !== 'object') return { handled: false };

  if (update.update_type === 'bot_stopped' || update.update_type === 'dialog_removed') {
    if (update.user?.user_id) unlinkByMaxUser(db, update.user.user_id);
    return { handled: true, action: 'unlinked' };
  }

  if (update.update_type === 'bot_started') {
    const code = String(update.payload || '').trim();
    const chatId = update.chat_id || null;
    const userId = update.user?.user_id || null;

    if (code) {
      const result = linkByCode(db, { code, maxUserId: userId, chatId, username: update.user?.username || null });
      if (result.ok) {
        await reply(fetchImpl, {
          chatId, userId,
          text: `MAX подключён к учётной записи ${result.fullName} (${result.tabNumber}).\nУведомления системы будут приходить сюда. Отключить — /stop.`
        });
        return { handled: true, action: 'linked', employeeId: result.employeeId };
      }
      await reply(fetchImpl, {
        chatId, userId,
        text: result.reason === 'expired'
          ? 'Код истёк. Откройте профиль в системе и получите новый код.'
          : 'Код не найден. Откройте профиль в системе, нажмите «Подключить MAX» и отправьте новый код.'
      });
      return { handled: true, action: 'link_failed', reason: result.reason };
    }

    await reply(fetchImpl, {
      chatId, userId,
      text: 'ИС ПТО: чтобы получать уведомления, откройте профиль в системе, нажмите «Подключить MAX» и отправьте код командой /link КОД.\nСправка — /help.'
    });
    return { handled: true, action: 'greeted' };
  }

  if (update.update_type === 'message_created') {
    const message = update.message || {};
    const text = String(message.body?.text || '').trim();
    const chatId = message.recipient?.chat_id || null;
    const userId = message.sender?.user_id || null;
    if (!text || !userId) return { handled: false };

    const [command, ...parts] = text.split(/\s+/);
    const argument = parts.join(' ').trim();
    const cmd = command.toLowerCase();

    if (cmd === '/link' || cmd === '/start') {
      if (!argument) {
        await reply(fetchImpl, {
          chatId, userId,
          text: 'Откройте профиль в системе, нажмите «Подключить MAX» и отправьте код командой /link КОД.'
        });
        return { handled: true, action: 'link_help' };
      }
      const result = linkByCode(db, { code: argument, maxUserId: userId, chatId, username: message.sender?.username || null });
      await reply(fetchImpl, {
        chatId, userId,
        text: result.ok
          ? `MAX подключён к учётной записи ${result.fullName} (${result.tabNumber}). Отключить — /stop.`
          : result.reason === 'expired'
            ? 'Код истёк. Получите новый код в профиле системы.'
            : 'Код не найден или уже использован. Получите новый код в профиле системы.'
      });
      return { handled: true, action: result.ok ? 'linked' : 'link_failed', reason: result.reason };
    }

    if (cmd === '/stop') {
      unlinkByMaxUser(db, userId);
      await reply(fetchImpl, { chatId, userId, text: 'Уведомления отключены. Подключить снова — новым кодом из профиля.' });
      return { handled: true, action: 'unlinked' };
    }

    if (cmd === '/status') {
      const row = db.prepare(`
        SELECT e."ФИО" AS fullName, s."active" AS active FROM "MAX_подписка" s
        JOIN "Сотрудник" e ON e."ID_сотрудника" = s."ID_сотрудника"
        WHERE s."MAX_user_id" = ? ORDER BY s."active" DESC LIMIT 1
      `).get(userId);
      await reply(fetchImpl, {
        chatId, userId,
        text: row && row.active ? `MAX подключён к учётной записи ${row.fullName}.` : 'MAX не подключён. Получите код в профиле системы.'
      });
      return { handled: true, action: 'status' };
    }

    if (cmd === '/help' || cmd === '/start') {
      await reply(fetchImpl, {
        chatId, userId,
        text: 'Команды: /link КОД — подключить уведомления, /stop — отключить, /status — проверить подключение.\nКод выдаётся в профиле ИС ПТО.'
      });
      return { handled: true, action: 'help' };
    }

    return { handled: false };
  }

  return { handled: false };
}

export async function dispatchPending(db, { limit = 20, fetchImpl } = {}) {
  if (!maxIsConfigured()) return { sent: 0, failed: 0, skipped: true };

  const rows = db.prepare(`
    SELECT n."ID_уведомления" AS id, n."Текст" AS text,
           s."chat_id" AS chatId, s."MAX_user_id" AS userId
    FROM "Уведомление" n
    JOIN "MAX_подписка" s ON s."ID_сотрудника" = n."ID_сотрудника" AND s."active" = 1
    WHERE n."MAX_отправлено" = 0
      AND (n."Ссылка" IS NULL OR n."Ссылка" NOT LIKE 'archived:%')
      AND n."Создано" >= datetime('now', 'localtime', '-7 days')
    ORDER BY n."ID_уведомления"
    LIMIT ?
  `).all(limit);

  let sent = 0;
  let failed = 0;

  for (const row of rows) {
    try {
      await sendMessage({
        chatId: row.chatId,
        userId: row.userId,
        text: `ИС ПТО: ${row.text}`,
        buttonUrl: publicUrl(),
        fetchImpl
      });
      db.prepare('UPDATE "Уведомление" SET "MAX_отправлено" = 1, "MAX_ошибка" = NULL WHERE "ID_уведомления" = ?').run(row.id);
      sent += 1;
    } catch (error) {
      failed += 1;
      const message = String(error.message || 'Ошибка MAX').slice(0, 500);
      db.prepare('UPDATE "Уведомление" SET "MAX_ошибка" = ? WHERE "ID_уведомления" = ?').run(message, row.id);
      if (error instanceof MaxApiError && error.status === 403) {
        db.prepare('UPDATE "MAX_подписка" SET "active" = 0 WHERE "chat_id" = ? OR "MAX_user_id" = ?')
          .run(row.chatId, row.userId);
      }
      logger.warn('Не удалось отправить уведомление в MAX', { id: row.id, error: message, status: error.status || 0 });
    }
  }

  return { sent, failed, skipped: false };
}

export function startMaxDispatcher(db, intervalSeconds = config.max.dispatchIntervalSeconds) {
  if (!maxIsConfigured()) return null;
  const tick = () => {
    dispatchPending(db).catch((error) => logger.warn('Ошибка диспетчера MAX', { error: error.message }));
  };
  tick();
  const timer = setInterval(tick, Math.max(10, intervalSeconds) * 1000);
  timer.unref?.();
  return timer;
}

export default {
  createLinkCode,
  linkByCode,
  unlinkByEmployee,
  unlinkByMaxUser,
  linkStatus,
  handleUpdate,
  dispatchPending,
  startMaxDispatcher
};

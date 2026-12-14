import express from 'express';
import crypto from 'crypto';
import config from '../config.js';
import { asyncHandler } from '../lib/errors.js';
import { ok } from '../lib/middleware.js';
import { logger } from '../lib/logger.js';
import { createLinkCode, handleUpdate, linkStatus, unlinkByEmployee } from '../lib/max-notifications.js';

function secretMatches(header) {
  const expected = config.max.webhookSecret;
  if (!expected) return !config.isProduction;
  const actual = String(header || '');
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Webhook MAX не проходит сессию/CSRF: подлинность проверяется секретом подписки.
export function createMaxWebhookRouter({ db, fetchImpl }) {
  const router = express.Router();

  router.post('/webhook', asyncHandler(async (req, res) => {
    if (!secretMatches(req.get('x-max-bot-api-secret'))) {
      return res.status(403).json({ success: false, error: 'Неверный секрет webhook' });
    }

    if (!config.max.enabled) {
      return res.status(503).json({ success: false, error: 'Интеграция MAX отключена' });
    }

    try {
      await handleUpdate(db, req.body || {}, { fetchImpl });
    } catch (error) {
      logger.warn('Ошибка обработки события MAX', { error: error.message });
    }

    return res.status(200).json({ success: true });
  }));

  return router;
}

export function createMaxRouter({ db }) {
  const router = express.Router();

  router.get('/status', (req, res) => {
    ok(res, { data: linkStatus(db, req.user.id) });
  });

  router.post('/link-code', (req, res) => {
    if (!config.max.enabled) {
      return res.status(503).json({ success: false, error: 'Интеграция MAX отключена администратором' });
    }

    const result = createLinkCode(db, req.user.id);
    if (!result) return res.status(403).json({ success: false, error: 'Учётная запись недоступна' });

    const deepLink = result.botUsername
      ? `https://max.ru/${encodeURIComponent(result.botUsername)}?start=${encodeURIComponent(result.code)}`
      : null;

    ok(res, {
      data: {
        code: result.code,
        expiresAt: result.expiresAt,
        botUsername: result.botUsername || null,
        deepLink,
        instruction: `Откройте бота в MAX и отправьте: /link ${result.code}`
      }
    });
  });

  router.delete('/link', (req, res) => {
    unlinkByEmployee(db, req.user.id);
    ok(res, { data: linkStatus(db, req.user.id) });
  });

  return router;
}

export default createMaxRouter;

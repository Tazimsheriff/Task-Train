import http from 'http';
import { config } from '../config/index.js';
import { wahaClient } from '../client/wahaClient.js';
import { messageHandler } from '../handlers/messageHandler.js';
import { IncomingMessage, IncomingMention } from '../types/messaging.js';
import { logger } from '../utils/logger.js';

function digits(s: string): string {
  return (s || '').replace(/[^0-9]/g, '');
}

function normalizeChatId(id: string): string {
  if (!id) return '';
  // WAHA often uses @c.us; keep @g.us / @lid as-is
  if (id.endsWith('@c.us')) return id.replace('@c.us', '@s.whatsapp.net');
  return id;
}

/** Map WAHA webhook payload → IncomingMessage */
export function mapWahaPayload(event: string, payload: any): IncomingMessage | null {
  if (!payload) return null;

  // Skip known non-message events
  if (event && !/message/i.test(event) && event !== 'message.any') {
    return null;
  }

  // History / from sync
  if (payload.fromHistory === true || payload.isHistory === true || payload._data?.isNewMsg === false) {
    return null;
  }

  const chatId = normalizeChatId(
    payload.from || payload.chatId || payload.to || payload.chat?.id || ''
  );
  if (!chatId || chatId === 'status@broadcast') return null;

  const fromMe = !!(payload.fromMe || payload.source === 'app');
  // For fromMe, chat is often in `to`
  const resolvedChat = fromMe
    ? normalizeChatId(payload.to || payload.chatId || chatId)
    : chatId;

  const body =
    payload.body ||
    payload.text ||
    payload.caption ||
    payload.message?.conversation ||
    payload.message?.extendedTextMessage?.text ||
    '';
  const text = String(body || '').trim();
  if (!text && !payload.hasMedia) return null;

  let ts = Number(payload.timestamp || payload.messageTimestamp || 0);
  if (ts > 1e12) ts = Math.floor(ts / 1000);
  if (!ts) ts = Math.floor(Date.now() / 1000);

  const participant =
    payload.participant ||
    payload.author ||
    (resolvedChat.endsWith('@g.us') ? payload.from : '') ||
    '';

  const senderJid = resolvedChat.endsWith('@g.us')
    ? normalizeChatId(participant || payload.from || '')
    : normalizeChatId(fromMe ? `${wahaClient.getUserPhone()}@s.whatsapp.net` : payload.from || resolvedChat);

  const mentionList: string[] =
    payload.mentionIds ||
    payload.mentionedIds ||
    payload.message?.extendedTextMessage?.contextInfo?.mentionedJid ||
    [];
  const mentions: IncomingMention[] = (mentionList || [])
    .map((j: string) => ({ jid: normalizeChatId(j), digits: digits(j) }))
    .filter((m: IncomingMention) => m.jid);

  const quoted = payload.replyTo || payload.quotedMsg || payload.message?.extendedTextMessage?.contextInfo;
  const quotedId =
    payload.replyTo?.id ||
    payload.quotedMsgId ||
    quoted?.stanzaId ||
    quoted?.id ||
    undefined;
  const quotedText =
    payload.replyTo?.body ||
    payload.quotedMsg?.body ||
    quoted?.quotedMessage?.conversation ||
    '';
  const quotedParticipant = quoted?.participant ? normalizeChatId(quoted.participant) : undefined;

  const id = String(payload.id || payload.messageId || payload.key?.id || `${ts}-${senderJid}`);

  const hasMedia = !!payload.hasMedia;
  const mediaType = (payload.media?.mimetype || payload._data?.mimetype || '').toString();

  return {
    id,
    chatId: resolvedChat,
    senderJid,
    senderName: payload.notifyName || payload.pushName || payload._data?.notifyName || (fromMe ? 'Me' : 'User'),
    text,
    timestamp: ts,
    fromMe,
    isGroup: resolvedChat.endsWith('@g.us'),
    mentions,
    quotedId: quotedId ? String(quotedId) : undefined,
    quotedText: quotedText ? String(quotedText) : undefined,
    quotedParticipant,
    hasImage: hasMedia && /image/i.test(mediaType),
    hasDocument: hasMedia && /pdf|document|octet/i.test(mediaType),
    hasVideo: hasMedia && /video/i.test(mediaType),
    documentName: payload.media?.filename || payload.filename,
    raw: payload
  };
}

/** WAHA often fires both `message` and `message.any` for one chat → one reply. */
const recentlyHandled = new Map<string, number>();
const DEDUPE_TTL_MS = 90_000;

function claimMessageOnce(id: string): boolean {
  if (!id) return true;
  const now = Date.now();
  if (recentlyHandled.size > 2000) {
    for (const [k, t] of recentlyHandled) {
      if (now - t > DEDUPE_TTL_MS) recentlyHandled.delete(k);
    }
  }
  const prev = recentlyHandled.get(id);
  if (prev && now - prev < DEDUPE_TTL_MS) return false;
  recentlyHandled.set(id, now);
  return true;
}

export function startWahaWebhookServer(): http.Server {
  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === 'GET' && (req.url === '/health' || req.url === '/')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            bot: config.botName,
            wahaReady: wahaClient.isReady(),
            session: config.wahaSession
          })
        );
        return;
      }

      if (req.method !== 'POST' || !req.url?.startsWith('/webhook/waha')) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }

      const secret = req.headers['x-webhook-secret'];
      if (config.wahaWebhookSecret && secret && secret !== config.wahaWebhookSecret) {
        res.writeHead(401);
        res.end('Unauthorized');
        return;
      }

      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: any = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        res.writeHead(400);
        res.end('Bad JSON');
        return;
      }

      // Ack fast
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ received: true }));

      const event = String(body.event || body.type || 'message');
      if (/session\.status/i.test(event)) {
        const status = body.payload?.status || body.status;
        logger.info({ status }, 'WAHA session.status');
        // Refresh phone id only — do NOT reset sessionStartedAt (that dropped live commands)
        if (String(status).toUpperCase() === 'WORKING') {
          await wahaClient.refreshMe();
          if (!messageHandler.isSessionReady()) messageHandler.beginSession();
        }
        return;
      }

      if (!/message/i.test(event)) {
        logger.info({ event }, 'Skip webhook: non-message event');
        return;
      }

      const payload = body.payload || body.data || body;
      const incoming = mapWahaPayload(event, payload);
      if (!incoming) {
        logger.info(
          {
            event,
            fromMe: payload?.fromMe,
            from: payload?.from,
            to: payload?.to,
            hasBody: !!(payload?.body || payload?.text || payload?.caption)
          },
          'Skip webhook: payload not mapped to a chat message'
        );
        return;
      }

      logger.info(
        {
          event,
          id: incoming.id,
          chatId: incoming.chatId,
          fromMe: incoming.fromMe,
          ts: incoming.timestamp,
          text: (incoming.text || '').slice(0, 100)
        },
        'WAHA message webhook'
      );

      if (wahaClient.isBotMessageId(incoming.id)) {
        logger.info({ id: incoming.id }, 'Skip webhook: own bot outbound id');
        return;
      }
      // message + message.any (and retries) share the same payload id
      if (!claimMessageOnce(incoming.id)) {
        logger.info({ id: incoming.id, event }, 'Skip webhook: duplicate');
        return;
      }

      await messageHandler.handleIncoming(wahaClient, incoming);
    } catch (err: any) {
      logger.error({ err: err?.message || err }, 'Webhook error');
      if (!res.headersSent) {
        res.writeHead(500);
        res.end('Error');
      }
    }
  });

  server.listen(config.webhookPort, config.webhookHost, () => {
    const publicBase =
      process.env.RAILWAY_PUBLIC_DOMAIN
        ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`
        : process.env.WAHA_HOOK_URL?.replace(/\/webhook\/waha\/?$/, '') ||
          `http://${config.webhookHost === '0.0.0.0' ? 'localhost' : config.webhookHost}:${config.webhookPort}`;
    logger.info(
      `Webhook listening on http://${config.webhookHost}:${config.webhookPort}/webhook/waha`
    );
    console.log(`\n🔗 Webhook path: /webhook/waha (bind ${config.webhookHost}:${config.webhookPort})`);
    console.log(`   Set WAHA WHATSAPP_HOOK_URL to: ${publicBase}/webhook/waha\n`);
  });

  return server;
}

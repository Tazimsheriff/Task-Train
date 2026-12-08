import { config } from '../config/index.js';
import {
  ChatClient,
  GroupMeta,
  SendContent,
  SendOptions,
  SendResult
} from '../types/messaging.js';
import { logger } from '../utils/logger.js';

function digits(s: string): string {
  return (s || '').replace(/[^0-9]/g, '');
}

/**
 * WAHA HTTP client — send messages / fetch groups.
 * Session lives in the WAHA Docker container.
 */
export class WahaClient implements ChatClient {
  private phone = '';
  private lid = '';
  private ready = false;
  private botMessageIds = new Set<string>();

  public beginSession(): void {
    this.botMessageIds.clear();
  }

  public registerBotMessageId(id: string): void {
    if (!id) return;
    this.botMessageIds.add(id);
    if (this.botMessageIds.size > 500) {
      const oldest = this.botMessageIds.values().next().value;
      if (oldest) this.botMessageIds.delete(oldest);
    }
  }

  public isBotMessageId(id: string): boolean {
    return !!id && this.botMessageIds.has(id);
  }

  public getUserPhone(): string {
    return this.phone || digits(config.pairingPhoneNumber);
  }

  public getUserLid(): string {
    return this.lid;
  }

  public isReady(): boolean {
    return this.ready;
  }

  private headers(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      'X-Api-Key': config.wahaApiKey
    };
  }

  private url(path: string): string {
    return `${config.wahaBaseUrl}${path.startsWith('/') ? path : `/${path}`}`;
  }

  private async api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(this.url(path), {
      method,
      headers: this.headers(),
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let data: any = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text };
    }
    if (!res.ok) {
      throw new Error(data?.message || data?.error || `WAHA ${res.status}: ${text.slice(0, 200)}`);
    }
    return data as T;
  }

  private webhookConfig() {
    // Prefer Railway public URL so a leftover local WAHA_HOOK_URL can't wipe cloud webhooks
    const railwayPublic = process.env.RAILWAY_PUBLIC_DOMAIN
      ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}/webhook/waha`
      : '';
    const hookUrl =
      railwayPublic ||
      process.env.WAHA_HOOK_URL ||
      `http://host.docker.internal:${config.webhookPort}/webhook/waha`;
    return {
      webhooks: [
        {
          url: hookUrl,
          // message.any includes fromMe (Message Yourself). Do not also list `message`.
          events: ['message.any', 'session.status'],
          customHeaders: [{ name: 'X-Webhook-Secret', value: config.wahaWebhookSecret }]
        }
      ]
    };
  }

  /** Ensure session exists and is WORKING; start if needed. */
  public async connect(): Promise<void> {
    const session = config.wahaSession;
    try {
      const sessions = await this.api<any[]>('GET', '/api/sessions');
      const list = Array.isArray(sessions) ? sessions : (sessions as any)?.data || [];
      const found = list.find((s: any) => s.name === session || s.session === session);
      const status = (found?.status || found?.engine?.status || '').toString().toUpperCase();

      if (!found) {
        logger.info({ session }, 'Creating WAHA session');
        await this.api('POST', '/api/sessions', {
          name: session,
          start: true,
          config: this.webhookConfig()
        });
      } else if (status === 'WORKING' || status === 'SCAN_QR_CODE' || status === 'STARTING') {
        // Do NOT PUT session config while live — WAHA stops/restarts Chromium and drops QR auth.
        // Webhooks come from WAHA env WHATSAPP_HOOK_URL (and were set at create time).
        logger.info({ session, status }, 'WAHA session already active — leaving it alone');
      } else {
        logger.info({ session, status }, 'Starting WAHA session');
        try {
          await this.api('POST', `/api/sessions/${session}/start`, {});
        } catch {
          await this.api('POST', `/api/${session}/start`, {});
        }
      }

      await this.refreshMe();
      this.ready = true;
      logger.info(
        { session, phone: this.phone || '(scan QR in WAHA dashboard)' },
        'WAHA client ready'
      );
    } catch (err: any) {
      this.ready = false;
      logger.error(
        { err: err?.message || err, base: config.wahaBaseUrl },
        'WAHA connect failed — is Docker WAHA running on port 3000?'
      );
      throw err;
    }
  }

  public async refreshMe(): Promise<void> {
    try {
      const me = await this.api<any>('GET', `/api/sessions/${config.wahaSession}/me`);
      this.applyMePayload(me);
    } catch {
      try {
        const me = await this.api<any>('GET', `/api/${config.wahaSession}/me`);
        this.applyMePayload(me);
      } catch {
        // QR not scanned yet
      }
    }
    if (!this.phone) {
      this.phone = digits(config.pairingPhoneNumber);
    }
  }

  private applyMePayload(me: any): void {
    const candidates = [me?.id, me?.jid, me?.phone, me?.me?.id, me?.me?.jid]
      .filter(Boolean)
      .map(String);
    for (const id of candidates) {
      if (id.includes('@lid')) {
        this.lid = digits(id);
        continue;
      }
      const d = digits(id.split('@')[0] || '');
      if (d.length >= 10) {
        this.phone = d;
        break;
      }
    }
    if (!this.phone) {
      const fallback = digits(config.pairingPhoneNumber || config.adminNumbers[0] || '');
      if (fallback) this.phone = fallback;
    }
  }

  public async getSessionStatus(): Promise<string> {
    try {
      const s = await this.api<any>('GET', `/api/sessions/${config.wahaSession}`);
      return (s?.status || 'UNKNOWN').toString();
    } catch {
      return 'UNKNOWN';
    }
  }

  /** Message Yourself often arrives as @lid; WEBJS sendText is more reliable on @c.us. */
  private resolveSendChatId(chatId: string): string {
    if (!chatId) return chatId;
    if (chatId.endsWith('@lid')) {
      const phone = this.getUserPhone() || digits(config.pairingPhoneNumber);
      if (phone) return `${phone}@c.us`;
    }
    if (chatId.includes('@')) return chatId;
    return `${digits(chatId)}@c.us`;
  }

  public async sendMessage(
    chatId: string,
    content: SendContent,
    options?: SendOptions
  ): Promise<SendResult> {
    const session = config.wahaSession;
    const chatIdNorm = this.resolveSendChatId(chatId);

    try {
      if ('document' in content && content.document) {
        const b64 = content.document.toString('base64');
        const res = await this.api<any>('POST', '/api/sendFile', {
          session,
          chatId: chatIdNorm,
          file: {
            mimetype: content.mimetype,
            filename: content.fileName,
            data: b64
          },
          caption: content.caption || undefined
        });
        const id = res?.id || res?.key?.id || res?.messageId;
        if (id) this.registerBotMessageId(String(id));
        return { id: id ? String(id) : undefined };
      }

      const text = (content as { text: string }).text || '';
      const body: any = {
        session,
        chatId: chatIdNorm,
        text
      };
      if (options?.quotedId) {
        body.reply_to = options.quotedId;
      }
      if ((content as any).mentions?.length) {
        body.mentions = (content as any).mentions;
      }

      const res = await this.api<any>('POST', '/api/sendText', body);
      const id = res?.id || res?.key?.id || res?.messageId;
      if (id) this.registerBotMessageId(String(id));
      return { id: id ? String(id) : undefined };
    } catch (err: any) {
      logger.error(
        { err: err?.message || err, chatId, chatIdNorm },
        'WAHA sendMessage failed'
      );
      throw err;
    }
  }

  public async groupMetadata(chatId: string): Promise<GroupMeta> {
    const session = config.wahaSession;
    let data: any;
    try {
      data = await this.api('GET', `/api/${session}/groups/${encodeURIComponent(chatId)}`);
    } catch {
      data = await this.api('GET', `/api/groups/${encodeURIComponent(chatId)}?session=${session}`);
    }
    const participants = (data?.participants || data?.Participants || []).map((p: any) => ({
      id: p.id || p.jid || p.participant || '',
      admin: p.admin || p.isAdmin || null,
      notify: p.notify || p.name,
      name: p.name || p.notify,
      phoneNumber: p.phoneNumber,
      lid: p.lid
    }));
    return {
      id: data?.id || chatId,
      subject: data?.subject || data?.name || 'Group',
      participants
    };
  }

  private normalizeGroupId(raw: unknown): string {
    if (!raw) return '';
    if (typeof raw === 'string') return raw;
    const obj = raw as { _serialized?: string; user?: string; server?: string };
    if (obj._serialized) return obj._serialized;
    if (obj.user && obj.server) return `${obj.user}@${obj.server}`;
    return '';
  }

  public async groupFetchAllParticipating(): Promise<
    Record<string, { id?: string; subject?: string }>
  > {
    const session = config.wahaSession;
    // Older WEBJS CORE builds 500 on getGroups — soft-fail; owner !task in CoreSapiens auto-approves.
    const out: Record<string, { id?: string; subject?: string }> = {};
    try {
      let offset = 0;
      const limit = 100;
      for (let page = 0; page < 20; page++) {
        const data = await this.api<any>(
          'GET',
          `/api/${session}/groups?exclude=participants&limit=${limit}&offset=${offset}`
        );
        const list = Array.isArray(data) ? data : data?.groups || data?.data || [];
        if (!list.length) break;
        for (const g of list) {
          const id = this.normalizeGroupId(
            g.id || g.jid || g.groupId || g.groupMetadata?.id
          );
          if (!id.endsWith('@g.us')) continue;
          const subject =
            g.name ||
            g.subject ||
            g.Name ||
            g.groupMetadata?.subject ||
            g.groupMetadata?.name ||
            '';
          out[id] = { id, subject: String(subject || '').trim() };
        }
        if (list.length < limit) break;
        offset += list.length;
      }
      return out;
    } catch (err: any) {
      logger.warn(
        { err: err?.message },
        'WAHA groups list unavailable — open CoreSapiens and send any !task …'
      );
      return out;
    }
  }
}

export const wahaClient = new WahaClient();

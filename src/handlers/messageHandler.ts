import { config } from '../config/index.js';
import { botSettings } from '../config/settings.js';
import { db } from '../services/db.js';
import { taskService } from '../services/taskService.js';
import { ChatClient, IncomingMessage } from '../types/messaging.js';
import { logger } from '../utils/logger.js';

/**
 * Task-only WhatsApp handler (WAHA webhooks).
 * Groups: approved only (CoreSapiens). Owner DMs / Message Yourself: allowed.
 */
export class MessageHandler {
  private sessionStartedAt = 0;

  public beginSession(): void {
    this.sessionStartedAt = Math.floor(Date.now() / 1000) - 30;
    const cleared = db.clearAllTaskDrafts();
    logger.info(
      { sessionStartedAt: this.sessionStartedAt, clearedDrafts: cleared },
      'Message session started — history ignored'
    );
  }

  public isSessionReady(): boolean {
    return this.sessionStartedAt > 0;
  }

  public isFreshTimestamp(ts: number): boolean {
    if (!this.sessionStartedAt) return false;
    if (!ts) return true;
    return ts >= this.sessionStartedAt;
  }

  public async handleIncoming(client: ChatClient, msg: IncomingMessage): Promise<void> {
    try {
      if (!this.sessionStartedAt) {
        this.beginSession();
      }
      if (!this.isFreshTimestamp(msg.timestamp)) {
        logger.info(
          {
            id: msg.id,
            ts: msg.timestamp,
            sessionStartedAt: this.sessionStartedAt,
            text: (msg.text || '').slice(0, 80)
          },
          'Skip message: older than bot session start'
        );
        return;
      }
      if (!msg.text?.trim()) {
        logger.info({ id: msg.id, chatId: msg.chatId }, 'Skip message: empty text');
        return;
      }

      const chatId = msg.chatId;
      const isGroup = msg.isGroup;
      const isFromMe = msg.fromMe;
      const myPhoneNumber = client.getUserPhone() || digits(config.pairingPhoneNumber);
      const myLidNumber = client.getUserLid();
      const pairingNumber = digits(config.pairingPhoneNumber);

      const chatDigits = digits(chatId);
      const isSelfChat =
        !isGroup &&
        (isFromMe ||
          (!!chatDigits &&
            ((!!myPhoneNumber && chatDigits === myPhoneNumber) ||
              (!!myLidNumber && chatDigits === myLidNumber) ||
              (!!pairingNumber && chatDigits === pairingNumber))));

      const senderJid = isGroup
        ? msg.senderJid
        : myPhoneNumber
          ? `${myPhoneNumber}@s.whatsapp.net`
          : msg.senderJid;
      const senderName = msg.senderName || (isSelfChat || isFromMe ? 'Me' : 'User');

      const cleanSender = digits(senderJid);
      const isOwner =
        isFromMe ||
        isSelfChat ||
        (!!myPhoneNumber && cleanSender.startsWith(myPhoneNumber)) ||
        (!!myLidNumber && cleanSender.startsWith(myLidNumber)) ||
        (!!pairingNumber && cleanSender.startsWith(pairingNumber)) ||
        config.adminNumbers.some(adminNum => cleanSender.startsWith(adminNum) || cleanSender === adminNum);

      let trimmedText = msg.text.trim();
      if (trimmedText.startsWith('! ') || trimmedText.startsWith(`${config.commandPrefix} `)) {
        trimmedText = trimmedText.replace(/^!\s+/, '!');
      }
      const lowerText = trimmedText.toLowerCase();

      const isTagged =
        config.respondOnTag &&
        msg.mentions.some(m => {
          const d = m.digits;
          return (
            (!!myPhoneNumber && d === myPhoneNumber) || (!!myLidNumber && d === myLidNumber)
          );
        });

      const isQuotingBot = !!(
        msg.quotedId &&
        (db.findTaskByBotMessageId(msg.quotedId) || db.findDraftByBotMessageId(chatId, msg.quotedId))
      );

      const isDirectWakeAddress =
        lowerText.startsWith('@sapiens') ||
        lowerText.startsWith('sapiens ') ||
        lowerText.startsWith('@assist') ||
        lowerText.startsWith('assist ') ||
        lowerText.startsWith('bot ') ||
        lowerText.startsWith('@bot');

      const hasActiveTaskDraft = Boolean(db.getTaskDraft(chatId, senderJid));

      const isBotInvoked =
        trimmedText.startsWith('!') ||
        trimmedText.startsWith(config.commandPrefix) ||
        isTagged ||
        isQuotingBot ||
        isDirectWakeAddress ||
        hasActiveTaskDraft;

      if (!isBotInvoked) {
        logger.info(
          { chatId, fromMe: isFromMe, isSelfChat, text: trimmedText.slice(0, 80) },
          'Skip message: not a task command / wake / draft'
        );
        return;
      }

      logger.info(
        { chatId, fromMe: isFromMe, isSelfChat, isOwner, text: trimmedText.slice(0, 120) },
        'Task command received'
      );

      if (isOwner && (lowerText === '!kill' || lowerText === '!pause' || lowerText === '!bot off')) {
        botSettings.setAiKilled(true);
        await client.sendMessage(chatId, { text: '🛑 Task bot paused. `!resume` to turn back on.' }, { quotedId: msg.id });
        return;
      }
      if (isOwner && (lowerText === '!resume' || lowerText === '!start' || lowerText === '!bot on')) {
        botSettings.setAiKilled(false);
        await client.sendMessage(chatId, { text: '✅ Task bot resumed.' }, { quotedId: msg.id });
        return;
      }
      if (botSettings.isAiKilled && !isOwner) {
        logger.info({ chatId }, 'Skip message: bot paused (!kill)');
        return;
      }

      if (isOwner && (lowerText === '!status' || lowerText === '!help')) {
        await client.sendMessage(chatId, { text: this.getHelpMessage() }, { quotedId: msg.id });
        return;
      }

      // Owner tasking in a group auto-approves it (WAHA CORE can't always list groups)
      if (
        isGroup &&
        isOwner &&
        (lowerText.startsWith('!task') ||
          lowerText.startsWith('!assign') ||
          lowerText.startsWith('!taskgroup') ||
          lowerText.startsWith('!team') ||
          lowerText.startsWith('!mytasks') ||
          lowerText.startsWith('!tasks') ||
          lowerText.startsWith('!overdue'))
      ) {
        if (!botSettings.taskGroups.includes(chatId)) {
          botSettings.setTaskGroupMode('whitelist');
          botSettings.enableTaskGroup(chatId);
          logger.info({ chatId }, 'Auto-approved task group from owner command');
        }
      }

      const inApprovedTaskGroup =
        isSelfChat ||
        isFromMe ||
        !isGroup ||
        botSettings.isTaskChatAllowed(chatId, senderJid, isOwner);
      if (!inApprovedTaskGroup) {
        if (!(isOwner && (lowerText.startsWith('!taskgroup') || lowerText.startsWith('!team')))) {
          logger.info({ chatId, text: trimmedText.slice(0, 80) }, 'Skip message: group not approved');
          return;
        }
      }

      if (!isGroup && !isOwner) {
        logger.info({ chatId, cleanSender }, 'Skip message: DM from non-owner');
        return;
      }

      const senderMember = db.findEnabledMemberByJids([senderJid]);
      const isGroupAdmin = isGroup
        ? await this.checkIsGroupAdmin(client, chatId, senderJid, isFromMe)
        : true;

      const shouldRoute =
        taskService.shouldInterceptMessage({
          chatId,
          senderJid,
          text: trimmedText,
          isTaggedOrCommanded: isTagged || isDirectWakeAddress || trimmedText.startsWith('!'),
          isQuotingBot,
          quotedMessageId: msg.quotedId
        }) ||
        isTagged ||
        isDirectWakeAddress ||
        hasActiveTaskDraft;

      if (!shouldRoute) {
        logger.info({ chatId, text: trimmedText.slice(0, 80) }, 'Skip message: task router declined');
        return;
      }

      const cleanedTaskPrompt = this.stripBotMentionsAndWakeWords(
        trimmedText,
        myPhoneNumber,
        myLidNumber
      );

      if (!cleanedTaskPrompt && !hasActiveTaskDraft && !msg.quotedId && (isTagged || isDirectWakeAddress)) {
        await client.sendMessage(chatId, { text: this.getHelpMessage() }, { quotedId: msg.id });
        return;
      }

      const handled = await taskService.handleMessage({
        client,
        msg,
        chatId,
        isGroup,
        senderJid,
        senderName,
        isOwner,
        isGroupAdmin,
        senderMember,
        rawText: trimmedText,
        cleanedText: cleanedTaskPrompt,
        quotedMessageId: msg.quotedId,
        quotedText: msg.quotedText,
        quotedParticipant: msg.quotedParticipant
      });

      if (!handled && lowerText.startsWith('!task')) {
        await client.sendMessage(
          chatId,
          {
            text:
              `💡 Try:\n` +
              `\`!task assign giri do the poster by Friday\`\n` +
              `_(In Message Yourself, type the name — @mentions work best in groups.)_`
          },
          { quotedId: msg.id }
        );
      }
    } catch (err: any) {
      logger.error({ err: err?.message || err }, 'Error handling message');
    }
  }

  private getHelpMessage(): string {
    return (
      `🎓 *${config.botName} — ${config.orgName} tasks*\n` +
      `_CoreSapiens + Message Yourself (via WAHA)._\n\n` +
      `\`!task assign giri do the poster by Friday\`\n` +
      `\`!mytasks\` · \`!tasks\` · \`!overdue\`\n` +
      `\`${config.taskIdPrefix}-101 done\` · \`${config.taskIdPrefix}-101 blocked <reason>\``
    );
  }

  private stripBotMentionsAndWakeWords(text: string, phone: string, lid: string): string {
    let out = text;
    if (phone) out = out.replace(new RegExp(`@${phone}\\b`, 'g'), '');
    if (lid) out = out.replace(new RegExp(`@${lid}\\b`, 'g'), '');
    for (const w of config.wakeWords) {
      out = out.replace(new RegExp(`^@?${w}\\b[,:\\s]*`, 'i'), '');
    }
    out = out.replace(/^@(sapiens|assist|bot)\b[,:\\s]*/i, '');
    return out.trim();
  }

  private async checkIsGroupAdmin(
    client: ChatClient,
    chatId: string,
    senderJid: string,
    isFromMe: boolean
  ): Promise<boolean> {
    if (isFromMe) return true;
    try {
      const meta = await client.groupMetadata(chatId);
      const dig = digits(senderJid);
      const p = meta.participants.find(
        x => x.id === senderJid || digits(x.id) === dig || x.lid === senderJid
      );
      return !!(p && (p.admin === 'admin' || p.admin === 'superadmin' || p.admin === 'true'));
    } catch {
      return false;
    }
  }
}

function digits(s: string): string {
  return (s || '').replace(/[^0-9]/g, '');
}

export const messageHandler = new MessageHandler();

import { ChatClient, IncomingMessage } from '../types/messaging.js';
import { config } from '../config/index.js';
import { botSettings } from '../config/settings.js';
import {
  CampusTask,
  db,
  normalizeDigits,
  TaskDraft,
  TaskPriority,
  TeamCircle,
  TeamMember,
  TeamPermission
} from './db.js';
import { sheetsService } from './sheetsService.js';
import { notionService } from './notionService.js';
import { logger } from '../utils/logger.js';

/** Parsed assign / draft fields — filled by command parser, not an LLM. */
interface TaskParseResult {
  intent: 'create_or_continue_task';
  taskId?: string | null;
  title?: string | null;
  description?: string | null;
  assignedBy?: string | null;
  assignedTo?: string | null;
  deadlineIso?: string | null;
  deadlineHuman?: string | null;
  priority?: TaskPriority | null;
}

interface MentionedPerson {
  jid: string;
  digits: string;
  knownMember: TeamMember | null;
}

const GENERIC_SENDER_NAMES = new Set(['user', 'unknown', '.', '-', '_', 'whatsapp user', '']);

export class TaskService {
  /**
   * Quick check whether an incoming message should be intercepted by Sapiens Campus Task Manager
   * even if the user didn't use `!ai`.
   */
  public shouldInterceptMessage(params: {
    chatId: string;
    senderJid: string;
    text: string;
    isTaggedOrCommanded: boolean;
    isQuotingBot: boolean;
    quotedMessageId?: string;
  }): boolean {
    const { chatId, senderJid, text, isTaggedOrCommanded, isQuotingBot, quotedMessageId } = params;
    const lower = text.trim().toLowerCase();

    // 1. Explicit task / team slash-like `!` commands
    if (
      lower === '!tasks' ||
      lower.startsWith('!tasks ') ||
      lower === '!task' ||
      lower.startsWith('!task ') ||
      lower.startsWith('!assign ') ||
      lower === '!mytasks' ||
      lower === '!pending' ||
      lower === '!overdue' ||
      lower.startsWith('!done ') ||
      lower.startsWith('!ack ') ||
      lower.startsWith('!blocktask ') ||
      lower === '!taskreport' ||
      lower === '!dailyreport' ||
      lower === '!weeklyreport' ||
      lower === '!export tasks' ||
      lower === '!team' ||
      lower.startsWith('!team ') ||
      lower.startsWith('!taskgroup')
    ) {
      return true;
    }

    // 2. Quote-replying to a known bot task message or active draft prompt
    if (isQuotingBot && quotedMessageId) {
      if (db.findTaskByBotMessageId(quotedMessageId)) return true;
      if (db.findDraftByBotMessageId(chatId, quotedMessageId)) return true;
    }

    // 3. Sender has an active multi-turn task draft in this chat (within last 15 mins)
    const activeDraft = db.getTaskDraft(chatId, senderJid);
    if (activeDraft && Date.now() - activeDraft.updatedAt <= 15 * 60 * 1000) {
      // Avoid hijacking unrelated `!` commands like `!ping` or `!help`
      if (!lower.startsWith('!') || lower === '!cancel') {
        return true;
      }
    }

    // 4. Bot was explicitly tagged/mentioned or quote-replied with task-related phrasing
    if (isTaggedOrCommanded || isQuotingBot) {
      return this.looksLikeTaskConversation(lower);
    }

    return false;
  }

  public looksLikeTaskConversation(lowerText: string): boolean {
    const taskIdRegex = new RegExp(`\\b${config.taskIdPrefix}[-\\s]?\\d{2,5}\\b`, 'i');
    if (taskIdRegex.test(lowerText)) return true;

    const keywords = [
      'assign',
      'task',
      'tasks',
      'pending',
      'overdue',
      'deadline',
      'working on',
      'daily report',
      'weekly report',
      ' reassign',
      'blocker',
      'blocked',
      // Tanglish / Tamil task assignment cues
      'panna sollu',
      'mudikanum',
      'mudikka sollu',
      'velai',
      'vela ',
      'kulla mudikanum',
      'assign pannu'
    ];
    return keywords.some(kw => lowerText.includes(kw));
  }

  /**
   * Main handler for Sapiens Campus Task & Team interactions.
   * Returns `true` if handled, `false` if not task-related.
   */
  public async handleMessage(params: {
    client: ChatClient;
    msg: IncomingMessage;
    chatId: string;
    isGroup: boolean;
    senderJid: string;
    senderName: string;
    isOwner: boolean;
    isGroupAdmin: boolean; // WhatsApp group-admin flag — intentionally NOT used for task privileges
    senderMember: TeamMember | null;
    rawText: string;
    cleanedText: string;
    quotedMessageId?: string;
    quotedText?: string;
    quotedParticipant?: string;
  }): Promise<boolean> {
    const {
      client,
      msg,
      chatId,
      isGroup,
      senderJid,
      senderName,
      isOwner,
      senderMember,
      rawText,
      cleanedText,
      quotedMessageId,
      quotedText,
      quotedParticipant
    } = params;

    // Task privileges come from the Sapiens directory (admin permission) or being the owner —
    // not from being a WhatsApp group admin.
    const isGroupAdmin = isOwner || senderMember?.permission === 'admin';

    // Auto-learn sender's @lid if they already exist in Team Directory by name
    this.learnMemberIdentifiers(senderJid, senderName);

    const trimmed = rawText.trim();
    const lower = trimmed.toLowerCase();
    const quoteOpt = { quotedId: msg.id };

    // ---------------------------------------------------------------
    // A. TEAM DIRECTORY & GROUP ACCESS COMMANDS (`!team`, `!taskgroup`)
    // ---------------------------------------------------------------
    if (lower === '!team' || lower.startsWith('!team ')) {
      await this.handleTeamCommand(client, msg, chatId, isGroup, trimmed, isOwner, isGroupAdmin);
      return true;
    }

    if (lower.startsWith('!taskgroup')) {
      await this.handleTaskGroupCommand(client, msg, chatId, isGroup, lower, isOwner, isGroupAdmin);
      return true;
    }

    // ---------------------------------------------------------------
    // B. DIRECT FAST COMMANDS (`!tasks`, `!mytasks`, `!overdue`, `!export tasks`, etc.)
    // ---------------------------------------------------------------
    if (lower === '!export tasks') {
      const csv = this.generateTasksCsv(isGroup ? chatId : undefined);
      await client.sendMessage(
        chatId,
        {
          document: csv.buffer,
          fileName: csv.filename,
          mimetype: 'text/csv',
          caption: `📊 *${config.orgName} — Full Tasks Export (.CSV)*`
        },
        quoteOpt
      );
      return true;
    }

    if (lower === '!tasks sync') {
      if (!sheetsService.isEnabled()) {
        await client.sendMessage(
          chatId,
          {
            text: `ℹ️ *Google Sheets is not configured yet.*\n\nSet \`GOOGLE_SHEETS_SPREADSHEET_ID\` and Service Account credentials in \`.env\`, then share your Google Sheet with the service account email. Meanwhile, use \`!export tasks\` anytime for a live CSV!`
          },
          quoteOpt
        );
        return true;
      }
      const res = await sheetsService.syncAll();
      await client.sendMessage(
        chatId,
        { text: `✅ *Synced to Google Sheets!* (${res.syncedTasks} tasks, ${res.syncedMembers} team members)` },
        quoteOpt
      );
      return true;
    }

    if (lower === '!mytasks') {
      const reply = this.formatMyTasks(senderJid, senderName);
      await client.sendMessage(chatId, { text: reply }, quoteOpt);
      return true;
    }

    if (lower === '!tasks' || lower === '!pending') {
      const reply = this.formatPendingTasks(isGroup ? chatId : undefined);
      await client.sendMessage(chatId, { text: reply }, quoteOpt);
      return true;
    }

    if (lower === '!overdue') {
      const reply = this.formatOverdueTasks(isGroup ? chatId : undefined);
      await client.sendMessage(chatId, { text: reply }, quoteOpt);
      return true;
    }

    if (lower === '!taskreport' || lower === '!dailyreport') {
      const reply = this.buildManagementReport('daily', isGroup ? chatId : undefined);
      await client.sendMessage(chatId, { text: reply }, quoteOpt);
      return true;
    }

    if (lower === '!weeklyreport') {
      const reply = this.buildManagementReport('weekly', isGroup ? chatId : undefined);
      await client.sendMessage(chatId, { text: reply }, quoteOpt);
      return true;
    }

    if (lower.startsWith('!done ')) {
      const rest = trimmed.slice(6).trim();
      const [idToken, ...proofParts] = rest.split(/\s+/);
      await this.completeTaskFlow(client, msg, chatId, senderJid, senderName, idToken, proofParts.join(' ').trim());
      return true;
    }

    if (lower.startsWith('!ack ')) {
      const idToken = trimmed.slice(5).trim().split(/\s+/)[0];
      await this.acknowledgeTaskFlow(client, msg, chatId, senderJid, senderName, idToken);
      return true;
    }

    if (lower.startsWith('!blocktask ')) {
      const rest = trimmed.slice(11).trim();
      const [idToken, ...reasonParts] = rest.split(/\s+/);
      await this.blockTaskFlow(client, msg, chatId, senderJid, senderName, idToken, reasonParts.join(' ').trim());
      return true;
    }

    // ---------------------------------------------------------------
    // C. QUOTE-REPLY TO AN EXISTING TASK CARD (Fast Ack / Done / Blocked)
    // ---------------------------------------------------------------
    const quotedTask = quotedMessageId ? db.findTaskByBotMessageId(quotedMessageId) : undefined;
    if (quotedTask && !db.getTaskDraft(chatId, senderJid)) {
      const handledQuote = await this.handleReplyToTaskCard(
        client,
        msg,
        chatId,
        senderJid,
        senderName,
        cleanedText || trimmed,
        quotedTask
      );
      if (handledQuote) return true;
    }

    // ---------------------------------------------------------------
    // D. ACTIVE MULTI-TURN DRAFT CONTINUATION
    // ---------------------------------------------------------------
    const existingDraft = db.getTaskDraft(chatId, senderJid);
    const groupName = isGroup ? await this.getGroupSubjectSafe(client, chatId) : 'Direct Chat';

    if (existingDraft) {
      await this.continueActiveDraft({
        client,
        msg,
        draft: existingDraft,
        userText: cleanedText || trimmed,
        senderJid,
        senderName,
        isOwner,
        isGroupAdmin,
        groupName
      });
      return true;
    }

    // ---------------------------------------------------------------
    // E. COMMAND PARSER (no AI / no API keys)
    // ---------------------------------------------------------------
    const effectiveInput = (cleanedText || trimmed)
      .replace(/^!(task|assign)\s*/i, '')
      .trim();
    const mentions = this.extractMentionedPeople(msg, client);

    if (!effectiveInput && (lower === '!task' || lower === '!assign')) {
      await this.startInteractiveTaskDraft({
        client,
        msg,
        chatId,
        groupName,
        senderJid,
        senderName,
        isOwner,
        isGroupAdmin,
        initialPrompt: 'assign a task',
        quotedText,
        quotedParticipant
      });
      return true;
    }

    // `!task assign @A to @B …` — no model API keys
    const commandIntent = this.parseCommandAssign({
      rawText: trimmed,
      cleanedText: effectiveInput,
      mentions,
      quotedText,
      quotedParticipant,
      senderName
    });
    if (commandIntent) {
      await this.startInteractiveTaskDraft({
        client,
        msg,
        chatId,
        groupName,
        senderJid,
        senderName,
        isOwner,
        isGroupAdmin,
        initialPrompt: effectiveInput || trimmed,
        preParsed: commandIntent,
        mentions,
        quotedText,
        quotedParticipant
      });
      return true;
    }

    // `SC-101 done` / `SC-101 blocked …` / `SC-101 ack` without !
    const idCmd = this.parseTaskIdCommand(trimmed);
    if (idCmd) {
      if (idCmd.action === 'done') {
        await this.completeTaskFlow(client, msg, chatId, senderJid, senderName, idCmd.taskId, idCmd.note);
      } else if (idCmd.action === 'blocked') {
        await this.blockTaskFlow(client, msg, chatId, senderJid, senderName, idCmd.taskId, idCmd.note);
      } else {
        await this.acknowledgeTaskFlow(client, msg, chatId, senderJid, senderName, idCmd.taskId);
      }
      return true;
    }

    return false;
  }

  private parseTaskIdCommand(text: string): { taskId: string; action: 'done' | 'blocked' | 'ack'; note: string } | null {
    const re = new RegExp(`^(${config.taskIdPrefix}[-\\s]?\\d{2,5})\\s+(done|complete|completed|blocked|block|ack|accepted|start|working)\\b(?:\\s+(.*))?$`, 'i');
    const m = text.trim().match(re);
    if (!m) return null;
    const taskId = m[1].replace(/\s+/g, '-').toUpperCase();
    const verb = m[2].toLowerCase();
    const note = (m[3] || '').trim();
    if (/^(done|complete|completed)$/.test(verb)) return { taskId, action: 'done', note };
    if (/^(blocked|block)$/.test(verb)) return { taskId, action: 'blocked', note };
    return { taskId, action: 'ack', note };
  }

  // =====================================================================
  // MULTI-TURN CONVERSATIONAL TASK CREATION & CONFIRMATION
  // =====================================================================

  private async startInteractiveTaskDraft(params: {
    client: ChatClient;
    msg: IncomingMessage;
    chatId: string;
    groupName: string;
    senderJid: string;
    senderName: string;
    isOwner: boolean;
    isGroupAdmin: boolean;
    initialPrompt: string;
      preParsed?: TaskParseResult;
    mentions?: MentionedPerson[];
    quotedText?: string;
    quotedParticipant?: string;
  }): Promise<void> {
    const {
      client,
      msg,
      chatId,
      groupName,
      senderJid,
      senderName,
      isOwner,
      isGroupAdmin,
      initialPrompt,
      preParsed,
      mentions = [],
      quotedText,
      quotedParticipant
    } = params;

    // Permission check if Sapiens Campus restricts task assignment to managers
    if (!this.canAssignTasks(senderJid, isOwner, isGroupAdmin)) {
      await client.sendMessage(
        chatId,
        {
          text: `⛔ Only authorized *${config.orgName}* Managers / Admins can assign tasks.`
        },
        { quotedId: msg.id }
      );
      return;
    }

    // Deduplicate by original WhatsApp message ID
      const origMsgId = msg.id || '';
    if (origMsgId) {
      const existingTask = db.findTaskByOriginalMessageId(origMsgId);
      if (existingTask) {
        await client.sendMessage(
          chatId,
          { text: `ℹ️ Task *#${existingTask.id}* was already created from this message.` },
          { quotedId: msg.id }
        );
        return;
      }
    }

    // Identify Assigner automatically if verified in Team Directory or valid pushName
    const senderMember = db.findSingleTeamMember(senderJid);
    const autoAssignedBy =
      preParsed?.assignedBy?.trim() ||
      senderMember?.name ||
      (!GENERIC_SENDER_NAMES.has(senderName.trim().toLowerCase()) ? senderName.trim() : undefined);

    const draft: Omit<TaskDraft, 'draftKey' | 'updatedAt'> = {
      chatId,
      groupName,
      senderJid,
      senderName,
      originalMessageId: origMsgId,
      quotedContext: quotedText,
      stage: 'collecting',
      assignedBy: autoAssignedBy,
      assignedByJid: senderJid,
      conversationTurns: [{ role: 'user', text: initialPrompt }]
    };

    await this.mergeExtractionIntoDraft(client, chatId, draft, preParsed, mentions, quotedText, quotedParticipant);
    await this.advanceDraftAndReply(client, msg, draft);
  }

  private async continueActiveDraft(params: {
    client: ChatClient;
    msg: IncomingMessage;
    draft: TaskDraft;
    userText: string;
    senderJid: string;
    senderName: string;
    isOwner: boolean;
    isGroupAdmin: boolean;
    groupName: string;
  }): Promise<void> {
    const { client, msg, draft, userText } = params;
    const trimmed = userText.trim();
    const lower = trimmed.toLowerCase();

    // Universal cancel escape hatch
    if (
      lower === 'cancel' ||
      lower === '!cancel' ||
      lower === 'abort' ||
      lower === 'stop' ||
      lower === 'vendam' ||
      lower === 'venam'
    ) {
      db.clearTaskDraft(draft.chatId, draft.senderJid);
      await client.sendMessage(
        draft.chatId,
        { text: `🗑️ Cancelled pending task action.` },
        { quotedId: msg.id }
      );
      return;
    }

    // Stage 1: Awaiting Blocker Reason for an existing task
    if (draft.stage === 'awaiting_blocker' && draft.targetTaskId) {
      db.clearTaskDraft(draft.chatId, draft.senderJid);
      await this.blockTaskFlow(
        client,
        msg,
        draft.chatId,
        draft.senderJid,
        draft.senderName,
        draft.targetTaskId,
        trimmed,
        draft.groupName
      );
      return;
    }

    // Stage 2: Awaiting Cancellation Confirmation
    if (draft.stage === 'awaiting_cancel_confirm' && draft.targetTaskId) {
      db.clearTaskDraft(draft.chatId, draft.senderJid);
      if (this.isAffirmative(lower)) {
        const cancelled = db.updateTask(draft.targetTaskId, { status: 'Cancelled' });
        sheetsService.scheduleSync();
        if (cancelled) notionService.scheduleSync(cancelled.id);
        await client.sendMessage(
          draft.chatId,
          { text: `🚫 Task *#${cancelled?.id || draft.targetTaskId}* has been *Cancelled*.` },
          { quotedId: msg.id }
        );
      } else {
        await client.sendMessage(
          draft.chatId,
          { text: `👍 Kept task *#${draft.targetTaskId}* active.` },
          { quotedId: msg.id }
        );
      }
      return;
    }

    // Stage 3: Awaiting Task Creation Confirmation
    if (draft.stage === 'awaiting_confirmation') {
      if (this.isAffirmative(lower)) {
        await this.finalizeDraftIntoTask(client, msg, draft);
        return;
      }
      if (lower === 'no' || lower === 'illai' || lower === 'illa') {
        db.clearTaskDraft(draft.chatId, draft.senderJid);
        await client.sendMessage(
          draft.chatId,
          { text: `🗑️ Task draft discarded. Tag me anytime to start a new task.` },
          { quotedId: msg.id }
        );
        return;
      }
      // Otherwise, the user gave an edit! (e.g. "Change priority to Urgent" or "Make deadline Friday 5 PM")
      draft.stage = 'collecting';
    }

    // Stage 4: Collecting missing fields (no model)
    draft.conversationTurns.push({ role: 'user', text: trimmed });
    const mentions = this.extractMentionedPeople(msg, client);
    const updatedExtraction = this.parseSimpleDraftReply(draft, trimmed, mentions);
    await this.mergeExtractionIntoDraft(client, draft.chatId, draft, updatedExtraction, mentions);
    await this.advanceDraftAndReply(client, msg, draft);
  }

  /** Fill draft gaps from plain replies without calling a model. */
  private parseSimpleDraftReply(
    draft: TaskDraft,
    text: string,
    mentions: MentionedPerson[]
  ): TaskParseResult | null {
    const t = text.trim();
    if (!t) return null;
    const out: TaskParseResult = { intent: 'create_or_continue_task' };

    if (mentions.length >= 1 && !draft.assignedTo) {
      out.assignedTo = mentions[0].knownMember?.name || mentions[0].digits;
    }

    if (/^(low|medium|high|urgent)$/i.test(t)) {
      out.priority = (t.charAt(0).toUpperCase() + t.slice(1).toLowerCase()) as TaskPriority;
      return out;
    }

    if (
      /\b(tomorrow|today|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d{1,2}\s*(am|pm)|by\s+)/i.test(
        t
      )
    ) {
      out.deadlineHuman = t.replace(/^(by|before)\s+/i, '').trim();
      if (draft.title && draft.assignedTo) return out;
    }

    if (!draft.title && t.length <= 140) {
      out.title = t;
      out.description = t;
      return out;
    }
    if (!draft.description && t.length <= 500) {
      out.description = t;
      return out;
    }
    if (!draft.assignedTo && !mentions.length && /^[A-Za-z][A-Za-z .'-]{1,40}$/.test(t)) {
      out.assignedTo = t;
      return out;
    }
    if (!draft.deadlineStr && out.deadlineHuman) return out;
    if (out.assignedTo || out.priority) return out;
    return null;
  }

  private async mergeExtractionIntoDraft(
    client: ChatClient,
    chatId: string,
    draft: Omit<TaskDraft, 'draftKey' | 'updatedAt'>,
    extracted?: TaskParseResult | null,
    mentions: MentionedPerson[] = [],
    quotedText?: string,
    quotedParticipant?: string
  ): Promise<void> {
    if (extracted?.title && extracted.title.trim()) {
      draft.title = extracted.title.trim();
    } else if (!draft.title && quotedText && quotedText.trim().length <= 120) {
      draft.title = quotedText.trim();
    }

    if (extracted?.description && extracted.description.trim()) {
      draft.description = extracted.description.trim();
    } else if (!draft.description && quotedText && quotedText.trim()) {
      draft.description = quotedText.trim();
    }

    if (extracted?.assignedBy && extracted.assignedBy.trim()) {
      draft.assignedBy = extracted.assignedBy.trim();
    }

    if (extracted?.priority && ['Low', 'Medium', 'High', 'Urgent'].includes(extracted.priority)) {
      draft.priority = extracted.priority as TaskPriority;
    }

    if (extracted?.deadlineIso || extracted?.deadlineHuman) {
      const resolvedDeadline = this.resolveDeadline(extracted.deadlineIso, extracted.deadlineHuman);
      if (resolvedDeadline) {
        draft.deadlineIso = resolvedDeadline.iso;
        draft.deadlineEpoch = resolvedDeadline.epoch;
        draft.deadlineStr = resolvedDeadline.formatted;
      }
    }

    // Resolve Assignee — CoreSapiens @mentions are enough; auto-add them to the directory
    // `from @A to @B` → assignee is the last @mention
    if (mentions.length >= 1) {
      if (mentions.length >= 2) {
        const by = await this.ensureMemberFromMention(client, chatId, mentions[0]);
        draft.assignedBy = by.name;
        draft.assignedByJid = by.jid || by.lid || mentions[0].jid;
      }
      const assigneeMention = mentions.length >= 2 ? mentions[mentions.length - 1] : mentions[0];
      const member = await this.ensureMemberFromMention(client, chatId, assigneeMention);
      draft.assignedTo = member.name;
      draft.assignedToJid = member.jid || member.lid || assigneeMention.jid;
      draft.department = member.department;
    } else if (extracted?.assignedTo && extracted.assignedTo.trim()) {
      const candidate = this.expandAssigneeAlias(extracted.assignedTo.trim());
      const directoryMatches = db.resolveTeamMembers(candidate);

      if (directoryMatches.length === 1) {
        const member = directoryMatches[0];
        draft.assignedTo = member.name;
        draft.assignedToJid = member.jid || member.lid || '';
        draft.department = member.department;
      } else if (directoryMatches.length === 0) {
        // Typed name (Message Yourself has no @mention JIDs) — still create Notion row
        draft.assignedTo = candidate.replace(/^@/, '');
        draft.assignedToJid = '';
        draft.notice = `👤 Assigning to *${draft.assignedTo}* (Notion will match if they are in the workspace).`;
      } else {
        draft.assignedTo = undefined;
        draft.assignedToJid = undefined;
        draft.notice = `🤔 Multiple people match *${candidate}*: ${directoryMatches.map(m => m.name).join(', ')}. Please @mention the right one.`;
      }
    } else if (!draft.assignedTo && quotedParticipant && /assign this|assign to/i.test(draft.conversationTurns[0]?.text || '')) {
      const qMention: MentionedPerson = {
        jid: quotedParticipant,
        digits: normalizeDigits(quotedParticipant),
        knownMember: db.findSingleTeamMember(quotedParticipant) || db.findMemberAny(quotedParticipant)
      };
      const member = await this.ensureMemberFromMention(client, chatId, qMention);
      draft.assignedTo = member.name;
      draft.assignedToJid = member.jid || member.lid || quotedParticipant;
      draft.department = member.department;
    }

    // Defaults so `!task assign @Person do X` can confirm without AI / API keys
    if (draft.title && !draft.description) draft.description = draft.title;
    if (draft.title && draft.assignedTo && !draft.priority) draft.priority = 'Medium';
    if (draft.title && draft.assignedTo && !draft.deadlineStr) {
      const resolved = this.resolveDeadline(null, 'tomorrow 6 PM');
      if (resolved) {
        draft.deadlineIso = resolved.iso;
        draft.deadlineEpoch = resolved.epoch;
        draft.deadlineStr = resolved.formatted;
      } else {
        draft.deadlineStr = 'Tomorrow 6:00 PM';
      }
    }
  }

  private async advanceDraftAndReply(
    client: ChatClient,
    msg: IncomingMessage,
    draft: Omit<TaskDraft, 'draftKey' | 'updatedAt'>
  ): Promise<void> {
    const missingQuestions: string[] = [];

    if (!draft.assignedBy) {
      missingQuestions.push('• *Who is assigning* this task? _(Your name)_');
    }
    if (!draft.assignedTo) {
      missingQuestions.push('• *Who should it be assigned to?* _(Please @mention them or share their name)_');
    }
    if (!draft.title) {
      missingQuestions.push('• *What is the task?* _(Short task title)_');
    }
    if (!draft.description) {
      missingQuestions.push('• *About the task:* What are the key details or expected deliverable?');
    }
    if (!draft.deadlineStr) {
      missingQuestions.push('• *Deadline:* When should this be completed? _(e.g. Tomorrow 6 PM, Friday morning)_');
    }
    if (!draft.priority) {
      missingQuestions.push('• *Priority:* Low, Medium, High, or Urgent?');
    }

    if (missingQuestions.length > 0) {
      draft.stage = 'collecting';

      const capturedLines: string[] = [];
      if (draft.title) capturedLines.push(`📌 *Task:* ${draft.title}`);
      if (draft.assignedTo) capturedLines.push(`👤 *To:* ${draft.assignedTo}`);
      if (draft.deadlineStr) capturedLines.push(`⏰ *Deadline:* ${draft.deadlineStr}`);
      if (draft.priority) capturedLines.push(`⚡ *Priority:* ${draft.priority}`);

      let replyText = `📝 *${config.orgName} — Task Setup*\n`;
      if (draft.notice) {
        replyText += `\n${draft.notice}\n`;
        draft.notice = undefined;
      }
      if (capturedLines.length > 0) {
        replyText += `\n${capturedLines.join('\n')}\n`;
      }
      replyText += `\nPlease share the remaining details:\n${missingQuestions.join('\n')}\n\n_(Reply directly here, or type *Cancel* to stop)_`;

      draft.conversationTurns.push({ role: 'assistant', text: replyText });
      const sent = await client.sendMessage(draft.chatId, { text: replyText }, { quotedId: msg.id });
      draft.lastBotMessageId = sent?.id || undefined;
      db.saveTaskDraft(draft);
      return;
    }

    // All 6 required fields collected -> Show confirmation summary!
    draft.stage = 'awaiting_confirmation';
    const priorityBadge = this.getPriorityBadge(draft.priority!);
    const assigneeDisplay = draft.assignedToJid
      ? `${draft.assignedTo} (@${normalizeDigits(draft.assignedToJid)})`
      : draft.assignedTo;

    const confirmText =
      `📋 *${config.orgName} — Confirm Task*\n\n` +
      `• *Task:* ${draft.title}\n` +
      `• *About:* ${draft.description}\n` +
      `• *Assigned by:* ${draft.assignedBy}\n` +
      `• *Assigned to:* ${assigneeDisplay}\n` +
      `• *Department:* ${draft.department || 'General'}\n` +
      `• *Deadline:* ${draft.deadlineStr}\n` +
      `• *Priority:* ${priorityBadge}\n\n` +
      `Reply *Yes* to create this task, tell me any edits, or reply *Cancel*.`;

    const mentions = draft.assignedToJid ? [draft.assignedToJid] : undefined;
    draft.conversationTurns.push({ role: 'assistant', text: confirmText });

    const sent = await client.sendMessage(
      draft.chatId,
      { text: confirmText, mentions },
      { quotedId: msg.id }
    );
    draft.lastBotMessageId = sent?.id || undefined;
    db.saveTaskDraft(draft);
  }

  private async finalizeDraftIntoTask(
    client: ChatClient,
    msg: IncomingMessage,
    draft: TaskDraft
  ): Promise<void> {
    const task = db.createTask({
      title: draft.title || 'Untitled Task',
      description: draft.description || draft.title || '',
      assignedBy: draft.assignedBy || draft.senderName || 'Campus Member',
      assignedByJid: draft.assignedByJid || draft.senderJid,
      assignedTo: draft.assignedTo || 'Unassigned',
      assignedToJid: draft.assignedToJid || '',
      department: draft.department || 'General',
      priority: draft.priority || 'Medium',
      deadlineIso: draft.deadlineIso,
      deadlineStr: draft.deadlineStr || 'Not specified',
      deadlineEpoch: draft.deadlineEpoch,
      sourceChatId: draft.chatId,
      sourceGroupName: draft.groupName,
      originalMessageId: draft.originalMessageId
    });

    db.clearTaskDraft(draft.chatId, draft.senderJid);
    sheetsService.scheduleSync();
    const notionResult = await notionService.syncNow(task.id);

    const mentionJids: string[] = [];
    let assigneePing = `*${task.assignedTo}*`;
    if (task.assignedToJid) {
      mentionJids.push(task.assignedToJid);
      assigneePing = `@${normalizeDigits(task.assignedToJid)} (${task.assignedTo})`;
    }

    const notionLine = notionResult.ok
      ? `🗂️ *Notion:* synced to HQ → Tasks${notionResult.url ? `\n${notionResult.url}` : ''}`
      : notionService.isEnabled()
        ? `⚠️ *Notion:* sync failed (${notionResult.error || 'error'})`
        : `⚠️ *Notion:* not connected — set \`NOTION_TOKEN\` in \`.env\``;

    const createdCard =
      `✅ *Task #${task.id} Created — ${config.orgName}*\n\n` +
      `📌 *Task:* ${task.title}\n` +
      `📝 *About:* ${task.description}\n` +
      `👤 *Assigned by:* ${task.assignedBy}\n` +
      `🎯 *Assigned to:* ${task.assignedTo} _(${task.department})_\n` +
      `⏰ *Deadline:* ${task.deadlineStr}\n` +
      `⚡ *Priority:* ${this.getPriorityBadge(task.priority)}\n` +
      `📊 *Status:* To Do\n` +
      `${notionLine}\n\n` +
      `👉 ${assigneePing} Please reply *Accepted* to acknowledge this task (or *Done* once completed).`;

    const sent = await client.sendMessage(
      draft.chatId,
      {
        text: createdCard,
        mentions: mentionJids.length > 0 ? mentionJids : undefined
      },
      { quotedId: msg.id }
    );

    db.linkBotMessageToTask(task.id, sent?.id || undefined);

    // If created in a group and assignee has a direct phone JID (@s.whatsapp.net), also send a polite DM notification
    if (draft.chatId.endsWith('@g.us') && task.assignedToJid.endsWith('@s.whatsapp.net')) {
      try {
        const dmSent = await client.sendMessage(task.assignedToJid, {
          text:
            `🔔 *New ${config.orgName} Task Assigned (#${task.id})*\n\n` +
            `📌 *Task:* ${task.title}\n` +
            `📝 *About:* ${task.description}\n` +
            `👤 *From:* ${task.assignedBy} _(in ${task.sourceGroupName})_\n` +
            `⏰ *Deadline:* ${task.deadlineStr}\n` +
            `⚡ *Priority:* ${this.getPriorityBadge(task.priority)}\n\n` +
            `_Reply *Accepted* here or in the group to mark it In Progress._`
        });
        db.linkBotMessageToTask(task.id, dmSent?.id || undefined);
      } catch (err: any) {
        logger.debug({ err: err?.message }, 'Could not send optional DM notification to assignee');
      }
    }
  }

  // =====================================================================
  // TASK LIFECYCLE ACTIONS (Acknowledge, Complete, Block, Extend, Reassign)
  // =====================================================================

  private async handleReplyToTaskCard(
    client: ChatClient,
    msg: IncomingMessage,
    chatId: string,
    senderJid: string,
    senderName: string,
    text: string,
    task: CampusTask
  ): Promise<boolean> {
    const lower = text.trim().toLowerCase();
    const mediaProof = this.describeAttachedProof(msg);

    // Acknowledge / Start
    if (
      /^(accepted|accept|ack|acknowledged|noted|ok|okay|on it|starting|started|will do|sari|paakuren|staring)\b/i.test(lower) ||
      lower.includes("i'll start") ||
      lower.includes('i will start')
    ) {
      await this.acknowledgeTaskFlow(client, msg, chatId, senderJid, senderName, task.id);
      return true;
    }

    // Complete
    if (
      /^(done|completed|complete|finished|mudinjathu|mudichiten|submitted)\b/i.test(lower) ||
      (mediaProof && (lower.includes('done') || lower.includes('proof') || lower.includes('completed')))
    ) {
      const cleanNote = text.replace(/^(done|completed|complete|finished)[:\s-]*/i, '').trim();
      const proof = [cleanNote, mediaProof].filter(Boolean).join(' | ');
      await this.completeTaskFlow(client, msg, chatId, senderJid, senderName, task.id, proof);
      return true;
    }

    // Blocked
    if (/^(blocked|stuck|issue)\b/i.test(lower)) {
      const reason = text.replace(/^(blocked|stuck|issue)[:\s-]*/i, '').trim();
      await this.blockTaskFlow(client, msg, chatId, senderJid, senderName, task.id, reason);
      return true;
    }

    return false;
  }

  private async acknowledgeTaskFlow(
    client: ChatClient,
    msg: IncomingMessage,
    chatId: string,
    senderJid: string,
    senderName: string,
    rawTaskId: string
  ): Promise<void> {
    const task = db.getTaskById(rawTaskId);
    if (!task) {
      await client.sendMessage(
        chatId,
        { text: `⚠️ Task \`${db.normalizeTaskId(rawTaskId)}\` not found.` },
        { quotedId: msg.id }
      );
      return;
    }

    const updated = db.updateTask(
      task.id,
      {
        acknowledged: true,
        status: task.status === 'Completed' ? 'Completed' : 'In Progress'
      },
      { actor: senderName }
    );
    sheetsService.scheduleSync();
    notionService.scheduleSync(task.id);

    const sent = await client.sendMessage(
      chatId,
      {
        text: `🚀 *Task #${task.id} Acknowledged & In Progress*\n\n📌 *${task.title}*\n👤 *Assignee:* ${task.assignedTo}\n⏰ *Due:* ${task.deadlineStr}`
      },
      { quotedId: msg.id }
    );
    db.linkBotMessageToTask(task.id, sent?.id || undefined);
  }

  private async completeTaskFlow(
    client: ChatClient,
    msg: IncomingMessage,
    chatId: string,
    senderJid: string,
    senderName: string,
    rawTaskId: string,
    proof?: string
  ): Promise<void> {
    const task = db.getTaskById(rawTaskId);
    if (!task) {
      await client.sendMessage(
        chatId,
        { text: `⚠️ Task \`${db.normalizeTaskId(rawTaskId)}\` not found.` },
        { quotedId: msg.id }
      );
      return;
    }

    db.updateTask(
      task.id,
      {
        status: 'Completed',
        acknowledged: true,
        completionProof: proof || task.completionProof || `Marked done by ${senderName}`
      },
      { actor: senderName }
    );
    sheetsService.scheduleSync();
    notionService.scheduleSync(task.id);

    const mentions = task.assignedByJid ? [task.assignedByJid] : undefined;
    const assignerTag = task.assignedByJid
      ? `@${normalizeDigits(task.assignedByJid)} (${task.assignedBy})`
      : `*${task.assignedBy}*`;

    const sent = await client.sendMessage(
      chatId,
      {
        text:
          `🎉 *Task #${task.id} Completed!*\n\n` +
          `📌 *Task:* ${task.title}\n` +
          `✅ *Completed by:* ${senderName}\n` +
          (proof ? `📎 *Proof / Note:* ${proof}\n` : '') +
          `\n🔔 FYI ${assignerTag}`,
        mentions
      },
      { quotedId: msg.id }
    );
    db.linkBotMessageToTask(task.id, sent?.id || undefined);
  }

  private async blockTaskFlow(
    client: ChatClient,
    msg: IncomingMessage,
    chatId: string,
    senderJid: string,
    senderName: string,
    rawTaskId: string,
    reason: string,
    groupName: string = 'Chat'
  ): Promise<void> {
    const task = db.getTaskById(rawTaskId);
    if (!task) {
      await client.sendMessage(
        chatId,
        { text: `⚠️ Task \`${db.normalizeTaskId(rawTaskId)}\` not found.` },
        { quotedId: msg.id }
      );
      return;
    }

    if (!reason.trim()) {
      const sent = await client.sendMessage(
        chatId,
        { text: `🚧 What is blocking *#${task.id}* (_${task.title}_)? Please reply with the blocker details.` },
        { quotedId: msg.id }
      );
      db.saveTaskDraft({
        chatId,
        groupName,
        senderJid,
        senderName,
        originalMessageId: msg.id || '',
        stage: 'awaiting_blocker',
        targetTaskId: task.id,
        lastBotMessageId: sent?.id || undefined,
        conversationTurns: []
      });
      return;
    }

    db.updateTask(
      task.id,
      {
        status: 'Blocked',
        blockerReason: reason.trim()
      },
      { actor: senderName }
    );
    sheetsService.scheduleSync();
    notionService.scheduleSync(task.id);

    const mentions = task.assignedByJid ? [task.assignedByJid] : undefined;
    const assignerTag = task.assignedByJid
      ? `@${normalizeDigits(task.assignedByJid)} (${task.assignedBy})`
      : `*${task.assignedBy}*`;

    const sent = await client.sendMessage(
      chatId,
      {
        text:
          `🚧 *Task #${task.id} Marked as BLOCKED*\n\n` +
          `📌 *Task:* ${task.title}\n` +
          `⚠️ *Blocker:* ${reason.trim()}\n` +
          `👤 *Reported by:* ${senderName}\n\n` +
          `🔔 ${assignerTag} — needs attention.`,
        mentions
      },
      { quotedId: msg.id }
    );
    db.linkBotMessageToTask(task.id, sent?.id || undefined);
  }

  // =====================================================================
  // TEAM DIRECTORY & GROUP WHITELIST MANAGEMENT COMMANDS
  // =====================================================================

  private async handleTeamCommand(
    client: ChatClient,
    msg: IncomingMessage,
    chatId: string,
    isGroup: boolean,
    rawText: string,
    isOwner: boolean,
    isGroupAdmin: boolean
  ): Promise<void> {
    const quoteOpt = { quotedId: msg.id };
    const sub = rawText.slice(5).trim();
    const lowerSub = sub.toLowerCase();

    if (!sub || lowerSub === 'list' || lowerSub === 'all') {
      const showAll = lowerSub === 'all';
      const members = db.getTeamMembers(!showAll).filter(m => m.active);
      if (members.length === 0) {
        await client.sendMessage(
          chatId,
          {
            text:
              `👥 *${config.orgName} — No task enablers yet*\n\n` +
              `Only enabled Core/Crew members can give or receive tasks. Enable people with:\n` +
              `• \`!team add @user Name | Department | Role | manager | name@gmail.com | core\`\n` +
              `• \`!team add +919876543210 Karthik | Ops | Lead | member | k@gmail.com | crew\``
          },
          quoteOpt
        );
        return;
      }

      const fmt = (m: TeamMember) =>
        `• *${m.id}* — *${m.name}* _(${m.circle.toUpperCase()} · ${m.department} · ${m.role} · ${m.permission.toUpperCase()}${m.email ? ' · 🌐' : ''}${m.taskEnabled ? '' : ' · DISABLED'})_`;
      await client.sendMessage(
        chatId,
        {
          text:
            `👥 *${config.orgName} — Task Enablers (${members.length})*\n\n` +
            `${members.map(fmt).join('\n')}\n\n` +
            `💡 _Manage: \`!team add\` · \`enable\` · \`disable\` · \`email\` · \`circle\` · \`remove\`_`
        },
        quoteOpt
      );
      return;
    }

    if (!isOwner && !isGroupAdmin) {
      await client.sendMessage(
        chatId,
        { text: `⛔ Only the owner or a *${config.orgName}* admin can change task enablers.` },
        quoteOpt
      );
      return;
    }

    // `!team enable X` / `!team disable X`
    const toggleMatch = sub.match(/^(enable|disable)\s+(.+)$/i);
    if (toggleMatch) {
      const enable = toggleMatch[1].toLowerCase() === 'enable';
      const mentions = this.extractMentionedPeople(msg, client);
      const target = mentions[0]?.jid || toggleMatch[2].trim();
      const member = db.setTaskEnabled(target, enable);
      if (!member) {
        await client.sendMessage(chatId, { text: `⚠️ Couldn't uniquely find \`${toggleMatch[2].trim()}\`. Use \`!team all\` to see IDs.` }, quoteOpt);
        return;
      }
      sheetsService.scheduleSync();
      await client.sendMessage(
        chatId,
        { text: enable ? `✅ *${member.name}* can now give & receive tasks.` : `🔒 *${member.name}* can no longer give or receive tasks.` },
        quoteOpt
      );
      return;
    }

    // `!team email X name@gmail.com`  /  `!team circle X core|crew`
    const emailMatch = sub.match(/^email\s+(\S+)\s+(\S+@\S+\.\S+)$/i);
    const circleMatch = sub.match(/^circle\s+(\S+)\s+(core|crew)$/i);
    if (emailMatch || circleMatch) {
      const target = (emailMatch || circleMatch)![1];
      const member = db.findMemberAny(target);
      if (!member) {
        await client.sendMessage(chatId, { text: `⚠️ Couldn't uniquely find \`${target}\`. Use \`!team all\` to see IDs.` }, quoteOpt);
        return;
      }
      if (emailMatch) {
        db.upsertTeamMember({ name: member.name, email: emailMatch[2] });
      } else if (circleMatch) {
        db.upsertTeamMember({ name: member.name, circle: circleMatch[2].toLowerCase() as TeamCircle });
      }
      sheetsService.scheduleSync();
      await client.sendMessage(
        chatId,
        { text: emailMatch ? `📧 *${member.name}* email set to *${emailMatch[2].toLowerCase()}* (Notion assignee match).` : `✅ *${member.name}* is now in the *${circleMatch![2].toUpperCase()}* circle.` },
        quoteOpt
      );
      return;
    }

    // `!team import` -> imports group participants with known pushNames/phones
    if (lowerSub === 'import' && isGroup) {
      try {
        const meta = await client.groupMetadata(chatId);
        const myNum = client.getUserPhone();
        let count = 0;
        for (const p of meta.participants) {
          const pDigits = normalizeDigits(p.phoneNumber || p.id);
          if (myNum && pDigits === myNum) continue;
          const displayName = p.notify || p.name || (pDigits ? `Member ${pDigits.slice(-4)}` : '');
          if (!displayName) continue;
          const isAdm = p.admin === 'admin' || p.admin === 'superadmin' || p.admin === 'true';
          db.upsertTeamMember({
            name: displayName,
            phone: p.phoneNumber ? normalizeDigits(p.phoneNumber) : (!p.id.endsWith('@lid') ? pDigits : undefined),
            jid: p.id,
            lid: p.id.endsWith('@lid') ? p.id : p.lid,
            permission: isAdm ? 'manager' : 'member',
            taskEnabledOnCreate: false
          });
          count++;
        }
        sheetsService.scheduleSync();
        await client.sendMessage(
          chatId,
          {
            text:
              `📥 Imported *${count}* members from *${meta.subject}* — all start *disabled*.\n` +
              `Use \`!team all\` to see them, then \`!team enable <ID>\` for your Core/Crew.`
          },
          quoteOpt
        );
      } catch (err: any) {
        await client.sendMessage(chatId, { text: `⚠️ Could not import group members: ${err?.message || 'error'}` }, quoteOpt);
      }
      return;
    }

    if (lowerSub.startsWith('remove ') || lowerSub.startsWith('delete ')) {
      const target = sub.replace(/^(remove|delete)\s+/i, '').trim();
      const mentions = this.extractMentionedPeople(msg, client);
      const query = mentions[0]?.jid || target;
      const ok = db.removeTeamMember(query);
      if (ok) {
        sheetsService.scheduleSync();
        await client.sendMessage(chatId, { text: `🗑️ Removed *${target}* from active ${config.orgName} directory.` }, quoteOpt);
      } else {
        await client.sendMessage(chatId, { text: `⚠️ Could not uniquely find member \`${target}\`. Use \`!team list\` to check Employee ID.` }, quoteOpt);
      }
      return;
    }

    if (lowerSub.startsWith('add ')) {
      const body = sub.slice(4).trim();
      const mentions = this.extractMentionedPeople(msg, client);

      // Clean out leading @mention or +phone from `body` before splitting by `|`
      let cleanedBody = body;
      let phoneDigits = '';
      let jid = '';
      let lid: string | undefined;

      if (mentions.length > 0) {
        jid = mentions[0].jid;
        if (jid.endsWith('@lid')) {
          lid = jid;
        } else {
          phoneDigits = mentions[0].digits;
        }
        cleanedBody = cleanedBody.replace(new RegExp(`@${mentions[0].digits}\\b`, 'g'), '').trim();
      } else {
        const phoneMatch = cleanedBody.match(/^\+?\d{10,15}\b/);
        if (phoneMatch) {
          phoneDigits = normalizeDigits(phoneMatch[0]);
          if (phoneDigits.length === 10) phoneDigits = '91' + phoneDigits;
          jid = `${phoneDigits}@s.whatsapp.net`;
          cleanedBody = cleanedBody.slice(phoneMatch[0].length).trim();
        }
      }

      const parts = cleanedBody.split('|').map(s => s.trim()).filter(Boolean);
      const name = parts[0];
      if (!name) {
        await client.sendMessage(
          chatId,
          {
            text: `💡 *Usage:*\n\`!team add @user Full Name | Department | Role | <member|manager|admin>\`\n\nExample:\n\`!team add @user Karthik | Operations | Campus Lead | manager\``
          },
          quoteOpt
        );
        return;
      }

      // Remaining fields are order-flexible: email / core|crew / admin|manager|member are recognised
      // by value; the first two leftovers are Department and Role.
      let email: string | undefined;
      let circle: TeamCircle | undefined;
      let permission: TeamPermission | undefined;
      const leftovers: string[] = [];
      for (const token of parts.slice(1)) {
        const t = token.toLowerCase();
        if (/^\S+@\S+\.\S+$/.test(t)) email = t;
        else if (t === 'core' || t === 'crew') circle = t;
        else if (t === 'admin' || t === 'manager' || t === 'member') permission = t;
        else leftovers.push(token);
      }

      const member = db.upsertTeamMember({
        name,
        phone: phoneDigits || undefined,
        jid: jid || undefined,
        lid,
        department: leftovers[0] || undefined,
        role: leftovers[1] || undefined,
        permission,
        email,
        circle,
        taskEnabled: true // explicit add == task enabler
      });
      sheetsService.scheduleSync();

      await client.sendMessage(
        chatId,
        {
          text:
            `✅ *${config.orgName} task enabler saved!*\n\n` +
            `• *ID:* \`${member.id}\`\n` +
            `• *Name:* ${member.name}\n` +
            `• *Circle:* ${member.circle.toUpperCase()}\n` +
            `• *Department:* ${member.department}\n` +
            `• *Role:* ${member.role}\n` +
            `• *Permission:* \`${member.permission.toUpperCase()}\`\n` +
            `• *Email:* ${member.email ? member.email : '_not set — add with_ `!team email ' + member.id + ' name@gmail.com`'}`
        },
        quoteOpt
      );
      return;
    }

    await client.sendMessage(
      chatId,
      {
        text:
          `👥 *${config.orgName} Team Commands:*\n` +
          `• \`!team\` / \`!team all\` : List enablers / everyone\n` +
          `• \`!team add @user Name | Dept | Role | manager | me@gmail.com | core\` : Add task enabler\n` +
          `• \`!team enable|disable EMP001\` : Turn task access on/off\n` +
          `• \`!team email EMP001 me@gmail.com\` : Set email (Notion match)\n` +
          `• \`!team circle EMP001 core|crew\`\n` +
          `• \`!team import\` : Import group members (disabled until enabled)\n` +
          `• \`!team remove EMP001\` : Remove member`
      },
      quoteOpt
    );
  }

  private async handleTaskGroupCommand(
    client: ChatClient,
    msg: IncomingMessage,
    chatId: string,
    isGroup: boolean,
    lowerText: string,
    isOwner: boolean,
    isGroupAdmin: boolean
  ): Promise<void> {
    if (!isOwner && !isGroupAdmin) {
      await client.sendMessage(chatId, { text: '⛔ Only admins/owner can configure task groups.' }, { quotedId: msg.id });
      return;
    }

    const arg = lowerText.split(/\s+/)[1];
    if (arg === 'on' || arg === 'enable') {
      botSettings.enableTaskGroup(chatId);
      await client.sendMessage(
        chatId,
        { text: `✅ This group is now an approved *${config.orgName}* Task Group.` },
        { quotedId: msg.id }
      );
    } else if (arg === 'off' || arg === 'disable') {
      botSettings.disableTaskGroup(chatId);
      await client.sendMessage(
        chatId,
        { text: `🔇 Removed this group from approved *${config.orgName}* Task Groups.` },
        { quotedId: msg.id }
      );
    } else if (arg === 'whitelist') {
      botSettings.setTaskGroupMode('whitelist');
      if (isGroup) botSettings.enableTaskGroup(chatId);
      await client.sendMessage(
        chatId,
        { text: `🛡️ *Task Group Mode: WHITELIST*\nTask Manager will only respond in approved ${config.orgName} groups (\`!taskgroup on\`).` },
        { quotedId: msg.id }
      );
    } else if (arg === 'all') {
      botSettings.setTaskGroupMode('all');
      await client.sendMessage(
        chatId,
        { text: `🌐 *Task Group Mode: ALL*\nTask Manager is active in all non-disabled groups when tagged.` },
        { quotedId: msg.id }
      );
    } else {
      await client.sendMessage(
        chatId,
        {
          text:
            `⚙️ *${config.orgName} Task Group Settings*\n\n` +
            `• *Current Mode:* \`${botSettings.taskGroupMode.toUpperCase()}\`\n` +
            `• *Approved Groups:* ${botSettings.taskGroups.length}\n\n` +
            `Commands:\n` +
            `• \`!taskgroup on\` / \`off\` : Approve/remove this group\n` +
            `• \`!taskgroup whitelist\` : Restrict tasks to approved groups only\n` +
            `• \`!taskgroup all\` : Allow in any group where bot is tagged`
        },
        { quotedId: msg.id }
      );
    }
  }

  // =====================================================================
  // FORMATTED DASHBOARDS, REPORTS & CSV EXPORT
  // =====================================================================

  public formatMyTasks(senderJid: string, senderName: string): string {
    const byJid = db.getTasks({ assigneeQueryOrJid: senderJid, excludeCompleted: true });
    const byName = byJid.length > 0 ? byJid : db.getTasks({ assigneeQueryOrJid: senderName, excludeCompleted: true });

    if (byName.length === 0) {
      return `✅ *No pending tasks assigned to ${senderName}!*`;
    }

    const lines = byName.map(t => this.formatTaskBullet(t));
    return `📋 *${config.orgName} — Tasks for ${senderName} (${byName.length}):*\n\n${lines.join('\n\n')}`;
  }

  public formatPendingTasks(chatId?: string): string {
    const tasks = db.getTasks({ chatId, excludeCompleted: true });
    if (tasks.length === 0) {
      return `🎉 *No pending tasks${chatId ? ' in this group' : ''}!*`;
    }

    const lines = tasks.slice(0, 20).map(t => this.formatTaskBullet(t));
    const more = tasks.length > 20 ? `\n\n_...and ${tasks.length - 20} more. Use \`!export tasks\` for full CSV._` : '';
    return `📋 *${config.orgName} — Pending Tasks (${tasks.length}):*\n\n${lines.join('\n\n')}${more}`;
  }

  public formatOverdueTasks(chatId?: string): string {
    const overdue = db.getTasks({ chatId, overdueOnly: true });
    if (overdue.length === 0) {
      return `✅ *Zero overdue tasks at ${config.orgName}!* Great job team.`;
    }

    const lines = overdue.map(t => this.formatTaskBullet(t));
    return `🚨 *${config.orgName} — Overdue Tasks (${overdue.length}):*\n\n${lines.join('\n\n')}`;
  }

  public buildManagementReport(period: 'daily' | 'weekly', chatId?: string): string {
    const allTasks = db.getTasks(chatId ? { chatId } : undefined).filter(t => t.status !== 'Cancelled');
    const now = Date.now();
    const windowMs = period === 'daily' ? 24 * 60 * 60 * 1000 : 7 * 24 * 60 * 60 * 1000;

    const completedInWindow = allTasks.filter(
      t => t.status === 'Completed' && now - new Date(t.updatedAt).getTime() <= windowMs
    );
    const inProgress = allTasks.filter(t => t.status === 'In Progress');
    const todo = allTasks.filter(t => t.status === 'To Do');
    const blocked = allTasks.filter(t => t.status === 'Blocked');
    const overdue = allTasks.filter(
      t => t.status !== 'Completed' && t.deadlineEpoch && t.deadlineEpoch < now
    );

    const header =
      period === 'daily'
        ? `📊 *${config.orgName} — Daily Task Report*`
        : `📈 *${config.orgName} — Weekly Campus Digest*`;

    let report =
      `${header}\n` +
      `_${new Date().toLocaleDateString('en-IN', { timeZone: config.defaultTimezone, dateStyle: 'full' })}_\n\n` +
      `• ✅ *Completed (${period === 'daily' ? '24h' : '7d'}):* ${completedInWindow.length}\n` +
      `• 🚀 *In Progress:* ${inProgress.length}\n` +
      `• 📝 *To Do:* ${todo.length}\n` +
      `• 🚧 *Blocked:* ${blocked.length}\n` +
      `• 🚨 *Overdue:* ${overdue.length}\n`;

    if (overdue.length > 0) {
      report += `\n🚨 *Needs Immediate Attention (Overdue):*\n`;
      report += overdue
        .slice(0, 8)
        .map(t => `• *#${t.id}* ${t.title} → *${t.assignedTo}* _(Due: ${t.deadlineStr})_`)
        .join('\n') + '\n';
    }

    if (blocked.length > 0) {
      report += `\n🚧 *Blocked Tasks:*\n`;
      report += blocked
        .slice(0, 8)
        .map(t => `• *#${t.id}* ${t.title} (*${t.assignedTo}*) — _${t.blockerReason || 'No reason specified'}_`)
        .join('\n') + '\n';
    }

    if (period === 'weekly') {
      // Department breakdown
      const deptMap: Record<string, { open: number; done: number }> = {};
      for (const t of allTasks) {
        const d = t.department || 'General';
        if (!deptMap[d]) deptMap[d] = { open: 0, done: 0 };
        if (t.status === 'Completed') deptMap[d].done++;
        else deptMap[d].open++;
      }
      const deptLines = Object.entries(deptMap).map(
        ([dept, stats]) => `• *${dept}:* ${stats.done} done · ${stats.open} open`
      );
      if (deptLines.length > 0) {
        report += `\n🏢 *By Department:*\n${deptLines.join('\n')}\n`;
      }
    }

    return report.trim();
  }

  public generateTasksCsv(chatId?: string): { filename: string; buffer: Buffer } {
    const tasks = db.getTasks(chatId ? { chatId } : undefined);
    const headers =
      'TaskID,Title,Description,AssignedBy,AssignedTo,Department,Priority,Status,Acknowledged,Deadline,SourceGroup,BlockerOrProof,CreatedAt,UpdatedAt\n';
    const esc = (s?: string) => `"${(s || '').replace(/"/g, '""')}"`;

    const rows = tasks
      .map(t =>
        [
          esc(t.id),
          esc(t.title),
          esc(t.description),
          esc(t.assignedBy),
          esc(t.assignedTo),
          esc(t.department),
          esc(t.priority),
          esc(t.status),
          esc(t.acknowledged ? 'Yes' : 'No'),
          esc(t.deadlineStr),
          esc(t.sourceGroupName),
          esc(t.completionProof || t.blockerReason || ''),
          esc(t.createdAt),
          esc(t.updatedAt)
        ].join(',')
      )
      .join('\n');

    const datePart = new Date().toISOString().split('T')[0];
    return {
      filename: `sapiens_campus_tasks_${datePart}.csv`,
      buffer: Buffer.from(headers + rows, 'utf-8')
    };
  }

  // =====================================================================
  // INTERNAL HELPERS
  // =====================================================================

  private formatTaskBullet(t: CampusTask): string {
    const isOverdue = t.status !== 'Completed' && t.deadlineEpoch && t.deadlineEpoch < Date.now();
    const statusIcon =
      t.status === 'Completed'
        ? '✅'
        : t.status === 'Blocked'
        ? '🚧'
        : isOverdue
        ? '🚨'
        : t.status === 'In Progress'
        ? '🚀'
        : '📝';

    return (
      `${statusIcon} *#${t.id}* — *${t.title}*\n` +
      `   🎯 To: *${t.assignedTo}* · ⚡ ${t.priority} · 📊 ${t.status}${isOverdue ? ' *(OVERDUE)*' : ''}\n` +
      `   ⏰ Due: ${t.deadlineStr}`
    );
  }

  private getPriorityBadge(priority: TaskPriority): string {
    switch (priority) {
      case 'Urgent':
        return '🔥 Urgent';
      case 'High':
        return '🔴 High';
      case 'Medium':
        return '🟡 Medium';
      case 'Low':
      default:
        return '🟢 Low';
    }
  }

  private formatDeadline(d: Date): string {
    return d.toLocaleString('en-IN', {
      timeZone: config.defaultTimezone,
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true
    });
  }

  private resolveDeadline(
    deadlineIso?: string | null,
    deadlineHuman?: string | null
  ): { iso?: string; epoch?: number; formatted: string } | null {
    if (deadlineIso) {
      let normalizedIso = deadlineIso.trim();
      if (
        config.defaultTimezone === 'Asia/Kolkata' &&
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(normalizedIso)
      ) {
        normalizedIso += '+05:30';
      }
      const parsed = new Date(normalizedIso);
      if (!isNaN(parsed.getTime())) {
        return {
          iso: parsed.toISOString(),
          epoch: parsed.getTime(),
          formatted: this.formatDeadline(parsed)
        };
      }
    }

    if (deadlineHuman && deadlineHuman.trim()) {
      const parsed = this.parseHumanDeadline(deadlineHuman.trim());
      if (parsed) {
        return {
          iso: parsed.toISOString(),
          epoch: parsed.getTime(),
          formatted: this.formatDeadline(parsed)
        };
      }
      return { formatted: deadlineHuman.trim() };
    }

    return null;
  }

  /** Parse common English deadlines into a real Date (IST-aware). */
  private parseHumanDeadline(raw: string): Date | null {
    const text = raw.toLowerCase().replace(/\s+/g, ' ').trim();
    const now = new Date();

    // Work in IST wall-clock for "tomorrow 6 PM"
    const istNow = new Date(now.toLocaleString('en-US', { timeZone: config.defaultTimezone }));
    let year = istNow.getFullYear();
    let month = istNow.getMonth();
    let day = istNow.getDate();
    let hour = 18;
    let minute = 0;

    const timeMatch = text.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i);
    if (timeMatch) {
      hour = parseInt(timeMatch[1], 10);
      minute = timeMatch[2] ? parseInt(timeMatch[2], 10) : 0;
      const mer = timeMatch[3].toLowerCase();
      if (mer === 'pm' && hour < 12) hour += 12;
      if (mer === 'am' && hour === 12) hour = 0;
    } else if (/\bmorning\b/.test(text)) {
      hour = 10;
    } else if (/\bafternoon\b/.test(text)) {
      hour = 15;
    } else if (/\bevening|night|tonight\b/.test(text)) {
      hour = 20;
    }

    if (/\btoday\b/.test(text) || /\btonight\b/.test(text)) {
      // day stays today
    } else if (/\btomorrow\b/.test(text)) {
      const t = new Date(istNow);
      t.setDate(t.getDate() + 1);
      year = t.getFullYear();
      month = t.getMonth();
      day = t.getDate();
    } else {
      const weekdays = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
      const wd = weekdays.findIndex(w => text.includes(w));
      if (wd >= 0) {
        const t = new Date(istNow);
        const delta = (wd - t.getDay() + 7) % 7 || 7;
        t.setDate(t.getDate() + delta);
        year = t.getFullYear();
        month = t.getMonth();
        day = t.getDate();
      } else {
        const dmy = text.match(/\b(\d{1,2})[\/\-](\d{1,2})(?:[\/\-](\d{2,4}))?\b/);
        if (dmy) {
          day = parseInt(dmy[1], 10);
          month = parseInt(dmy[2], 10) - 1;
          year = dmy[3] ? parseInt(dmy[3], 10) : year;
          if (year < 100) year += 2000;
        } else if (!timeMatch && !/\b(am|pm|morning|evening|night)\b/.test(text)) {
          return null;
        }
      }
    }

    // Build ISO with IST offset so epoch is correct
    const pad = (n: number) => String(n).padStart(2, '0');
    const isoLocal = `${year}-${pad(month + 1)}-${pad(day)}T${pad(hour)}:${pad(minute)}:00+05:30`;
    const result = new Date(isoLocal);
    return isNaN(result.getTime()) ? null : result;
  }

  /**
   * Deterministic assign parser — no Gemini / OpenAI / Groq required.
   * Supports:
   *   !task assign @Person do the poster by Friday
   *   !task assign from @A to @B prepare slides tomorrow
   *   !assign @Person title…
   *   assign this to @Person  (with quoted message)
   */
  private parseCommandAssign(params: {
    rawText: string;
    cleanedText: string;
    mentions: MentionedPerson[];
    quotedText?: string;
    quotedParticipant?: string;
    senderName: string;
  }  ): TaskParseResult | null {
    const text = (params.cleanedText || params.rawText || '').trim();
    const lower = text.toLowerCase();

    const looksAssign =
      /^assign\b/i.test(text) ||
      /\bassign\b/i.test(lower) ||
      /\bfrom\b.+\bto\b/i.test(lower) ||
      (params.quotedText && /\bassign\b/i.test(lower));

    if (!looksAssign && params.mentions.length === 0) return null;
    if (!looksAssign && !params.quotedText) return null;

    let assignedBy: string | null = null;
    let work = text;

    // `from X to Y …`
    const fromTo = text.match(/^assign\s+from\s+(.+?)\s+to\s+(.+)$/i);
    if (fromTo) {
      assignedBy = fromTo[1].replace(/@/g, '').trim();
      work = `assign to ${fromTo[2].trim()}`;
    } else {
      work = text.replace(/^assign\s+/i, '').trim();
    }

    // Prefer WhatsApp @mentions for assignee; also parse typed "@Name …" text
    let assignedTo: string | null = null;
    if (params.mentions.length >= 2 && fromTo) {
      assignedBy = params.mentions[0].knownMember?.name || params.mentions[0].digits;
      assignedTo = params.mentions[1].knownMember?.name || params.mentions[1].digits;
      work = work.replace(/^to\s+/i, '');
    } else if (params.mentions.length === 1) {
      assignedTo = params.mentions[0].knownMember?.name || params.mentions[0].digits;
    } else if (params.quotedParticipant && /assign\s+this|assign\s+to/i.test(lower)) {
      assignedTo = normalizeDigits(params.quotedParticipant) || null;
    }

    // `assign @Giri Prasad do the poster by Friday` (typed @ without mention JID)
    const atName = work.match(/^@?\s*([A-Za-z][A-Za-z .'-]{1,40}?)\s+(do|to do|to|for|:)?\s*(.*)$/i);
    let remainder = work
      .replace(/^to\s+/i, '')
      .replace(/^@\S+\s*/i, '')
      .replace(/^(do|to do|please|pls)\s+/i, '')
      .trim();

    if (!assignedTo && atName) {
      const maybeName = atName[1].trim();
      const rest = (atName[3] || '').trim();
      // Avoid treating the whole sentence as a name
      if (maybeName.split(/\s+/).length <= 4 && (rest || /do|by|poster|prepare|make|fix|design/i.test(work))) {
        assignedTo = maybeName;
        remainder = rest.replace(/^(do|to do|please|pls)\s+/i, '').trim() || remainder;
      }
    }

    // If still no assignee, try "to Name …" without @
    if (!assignedTo) {
      const toName = work.match(/^to\s+([A-Za-z][A-Za-z .'-]{1,40}?)(?:\s+(?:to|do|for|by|:)\s+|\s{2,}|$)(.*)$/i);
      if (toName) {
        assignedTo = toName[1].trim();
        remainder = (toName[2] || '').replace(/^(do|to do|please|pls)\s+/i, '').trim() || remainder;
      }
    }

    // Pull deadline phrase if present
    let deadlineHuman: string | null = null;
    const deadlineMatch =
      remainder.match(/\b(?:by|before)\s+(.+)$/i) ||
      remainder.match(/\b(tomorrow|today|tonight|friday|monday|tuesday|wednesday|thursday|saturday|sunday)\b(.*)$/i);
    if (deadlineMatch) {
      if (/\b(?:by|before)\s+/i.test(remainder)) {
        deadlineHuman = remainder.match(/\b(?:by|before)\s+(.+)$/i)?.[1]?.trim() || null;
        remainder = remainder.replace(/\b(?:by|before)\s+.+$/i, '').trim();
      } else {
        deadlineHuman = (deadlineMatch[1] + (deadlineMatch[2] || '')).trim();
      }
    }

    let title = remainder.replace(/^[:\-–—]\s*/, '').trim();
    if (!title && params.quotedText) {
      title = params.quotedText.trim().slice(0, 120);
    }

    // Need at least an assignee OR a title to treat this as an assign command
    if (!assignedTo && !title) return null;
    if (!assignedTo && params.mentions.length === 0 && !params.quotedParticipant) return null;

    return {
      intent: 'create_or_continue_task',
      title: title || null,
      description: params.quotedText && title !== params.quotedText.trim().slice(0, 120) ? params.quotedText.trim().slice(0, 500) : title,
      assignedBy,
      assignedTo,
      deadlineHuman,
      deadlineIso: null,
      priority: null,
      taskId: null
    };
  }

  /** Create/enable a directory member from a CoreSapiens @mention so anyone can receive tasks. */
  private async ensureMemberFromMention(
    client: ChatClient,
    chatId: string,
    mention: MentionedPerson
  ): Promise<TeamMember> {
    const existing =
      mention.knownMember ||
      db.findSingleTeamMember(mention.jid) ||
      db.findMemberAny(mention.jid) ||
      (mention.digits ? db.findMemberAny(mention.digits) : null);
    if (existing) {
      if (!existing.taskEnabled) {
        existing.taskEnabled = true;
        db.setTaskEnabled(existing.id, true);
      }
      return existing;
    }

    const pushName =
      (await this.lookupGroupParticipantName(client, chatId, mention.jid)) ||
      `Member ${mention.digits.slice(-4)}`;

    return db.upsertTeamMember({
      name: pushName,
      phone: mention.jid.endsWith('@s.whatsapp.net') ? mention.digits : undefined,
      jid: mention.jid.endsWith('@s.whatsapp.net') ? mention.jid : undefined,
      lid: mention.jid.endsWith('@lid') ? mention.jid : undefined,
      department: 'CoreSapiens',
      role: 'Member',
      permission: 'member',
      circle: 'core',
      taskEnabled: true
    });
  }

  private extractMentionedPeople(msg: IncomingMessage, client: ChatClient): MentionedPerson[] {
    const myPhone = client.getUserPhone();
    const myLid = client.getUserLid();
    const result: MentionedPerson[] = [];
    for (const m of msg.mentions || []) {
      const dig = m.digits || normalizeDigits(m.jid);
      if ((myPhone && dig === myPhone) || (myLid && dig === myLid)) continue;
      result.push({
        jid: m.jid,
        digits: dig,
        knownMember: db.findSingleTeamMember(m.jid) || db.findMemberAny(m.jid)
      });
    }
    return result;
  }

  private async getGroupSubjectSafe(client: ChatClient, chatId: string): Promise<string> {
    try {
      const meta = await client.groupMetadata(chatId);
      return meta.subject || 'Campus Group';
    } catch {
      return 'Campus Group';
    }
  }

  private async lookupGroupParticipantName(
    client: ChatClient,
    chatId: string,
    targetJid: string
  ): Promise<string | null> {
    if (!chatId.endsWith('@g.us')) return null;
    try {
      const meta = await client.groupMetadata(chatId);
      const targetDigits = normalizeDigits(targetJid);
      const p = meta.participants.find(
        part => part.id === targetJid || normalizeDigits(part.id) === targetDigits
      );
      return p?.notify || p?.name || null;
    } catch {
      return null;
    }
  }


  private learnMemberIdentifiers(senderJid: string, senderName: string): void {
    if (!senderJid || GENERIC_SENDER_NAMES.has(senderName.trim().toLowerCase())) return;
    if (senderJid.endsWith('@lid')) {
      const byName = db.findSingleTeamMember(senderName);
      if (byName && !byName.lid) {
        db.upsertTeamMember({ name: byName.name, lid: senderJid });
      }
    }
  }

  private canAssignTasks(senderJid: string, isOwner: boolean, isGroupAdmin: boolean): boolean {
    if (isOwner || isGroupAdmin) return true;
    if (config.taskAssignPermission !== 'managers_only') return true;
    const member = db.findSingleTeamMember(senderJid);
    return member?.permission === 'admin' || member?.permission === 'manager';
  }

  /** Expand short typed names (Message Yourself) to known Core people. */
  private expandAssigneeAlias(raw: string): string {
    const key = raw.replace(/^@/, '').trim().toLowerCase();
    const aliases: Record<string, string> = {
      giri: 'Giriprasad',
      giriprasad: 'Giriprasad',
      'giri prasad': 'Giriprasad',
      tazim: 'Tazim sheriff.R',
      prince: 'Prince K',
      mukeshwar: 'Mukeshwar Raudra',
      harsha: 'Harsha Vardhini.R',
      priya: 'Priya Darshni',
      thiyaga: 'Thiyaga B'
    };
    return aliases[key] || raw.replace(/^@/, '').trim();
  }

  private isAffirmative(lower: string): boolean {
    return /^(yes|y|confirm|confirmed|ok|okay|create|go ahead|sure|proceed|ama|aama|sari|done create|👍|✅)$/i.test(
      lower.trim()
    );
  }

  private describeAttachedProof(msg?: IncomingMessage | null): string {
    if (!msg) return '';
    if (msg.hasImage) return 'Image attachment submitted';
    if (msg.hasDocument) return `Document submitted (${msg.documentName || 'file'})`;
    if (msg.hasVideo) return 'Video attachment submitted';
    return '';
  }
}

export const taskService = new TaskService();

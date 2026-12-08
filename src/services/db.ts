import fs from 'fs';
import path from 'path';
import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';

export type TeamPermission = 'admin' | 'manager' | 'member';
export type TeamCircle = 'core' | 'crew';

export interface TeamMember {
  id: string; // e.g. EMP001
  name: string;
  aliases: string[];
  phone: string; // digits only e.g. 919876543210
  jid: string; // e.g. 919876543210@s.whatsapp.net or @lid
  lid?: string; // WhatsApp multi-device @lid if observed
  email?: string; // Google account used for website login (lowercased)
  circle: TeamCircle; // Sapiens Core or Crew
  taskEnabled: boolean; // Only enabled members can give/receive tasks
  department: string;
  role: string;
  permission: TeamPermission;
  active: boolean;
  createdAt: string;
}

export type ActivityType =
  | 'assigned'
  | 'started'
  | 'completed'
  | 'blocked'
  | 'cancelled'
  | 'reassigned'
  | 'deadline';

export interface ActivityEvent {
  id: string;
  type: ActivityType;
  taskId: string;
  taskTitle: string;
  from: string; // person who triggered / assigned
  to: string; // person the work belongs to
  at: number; // epoch ms
  via: 'whatsapp' | 'web' | 'mcp';
}

export type TaskPriority = 'Low' | 'Medium' | 'High' | 'Urgent';
export type TaskStatus = 'To Do' | 'In Progress' | 'Blocked' | 'Completed' | 'Cancelled';

export interface CampusTask {
  id: string; // e.g. SC-101
  title: string;
  description: string;
  assignedBy: string;
  assignedByJid: string;
  assignedTo: string;
  assignedToJid: string;
  department: string;
  priority: TaskPriority;
  status: TaskStatus;
  acknowledged: boolean;
  blockerReason?: string;
  completionProof?: string;
  deadlineIso?: string;
  deadlineStr: string;
  deadlineEpoch?: number;
  sourceChatId: string;
  sourceGroupName: string;
  originalMessageId: string;
  botTaskMessageIds: string[];
  reminded2h?: boolean;
  overdueAlerted?: boolean;
  notionPageId?: string;
  createdAt: string;
  updatedAt: string;
}

export type TaskDraftStage =
  | 'collecting'
  | 'awaiting_confirmation'
  | 'awaiting_blocker'
  | 'awaiting_cancel_confirm';

export interface TaskDraft {
  draftKey: string; // `${chatId}::${cleanSender}`
  chatId: string;
  groupName: string;
  senderJid: string;
  senderName: string;
  originalMessageId: string;
  quotedContext?: string;
  stage: TaskDraftStage;
  targetTaskId?: string;
  title?: string;
  description?: string;
  assignedBy?: string;
  assignedByJid?: string;
  assignedTo?: string;
  assignedToJid?: string;
  department?: string;
  deadlineIso?: string;
  deadlineStr?: string;
  deadlineEpoch?: number;
  priority?: TaskPriority;
  lastBotMessageId?: string;
  notice?: string; // one-shot message shown with the next bot reply (e.g. "X is not a task enabler")
  conversationTurns: Array<{ role: 'user' | 'assistant'; text: string }>;
  updatedAt: number;
}

interface DatabaseSchema {
  teamMembers: TeamMember[];
  tasks: CampusTask[];
  taskDrafts: TaskDraft[];
  activity: ActivityEvent[];
  nextTaskSeq: number;
  nextEmpSeq: number;
}

const DRAFT_TTL_MS = 30 * 60 * 1000; // 30 minutes

export function normalizeDigits(val?: string): string {
  if (!val) return '';
  return val.split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
}

export class DatabaseService {
  private filePath: string;
  private data: DatabaseSchema = {
    teamMembers: [],
    tasks: [],
    taskDrafts: [],
    activity: [],
    nextTaskSeq: 101,
    nextEmpSeq: 1
  };
  private lastKnownMtimeMs = 0;

  constructor() {
    const folder = path.resolve(process.cwd(), 'data');
    if (!fs.existsSync(folder)) {
      try {
        fs.mkdirSync(folder, { recursive: true });
      } catch (err) {
        logger.error({ err }, 'Failed to create database directory');
      }
    }
    this.filePath = path.join(folder, 'assistant_database.json');
    // Migrate legacy DB path if present
    const legacy = path.join(process.cwd(), 'auth_info_baileys', 'assistant_database.json');
    if (!fs.existsSync(this.filePath) && fs.existsSync(legacy)) {
      try {
        fs.copyFileSync(legacy, this.filePath);
        logger.info('Migrated assistant_database.json to data/');
      } catch {
        // ignore
      }
    }
    this.load();
  }

  public reload(): void {
    this.load();
  }

  private load(): void {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, 'utf-8');
        const parsed = JSON.parse(raw);
        this.data = {
          teamMembers: Array.isArray(parsed.teamMembers) ? parsed.teamMembers : [],
          tasks: Array.isArray(parsed.tasks) ? parsed.tasks : [],
          taskDrafts: Array.isArray(parsed.taskDrafts) ? parsed.taskDrafts : [],
          activity: Array.isArray(parsed.activity) ? parsed.activity : [],
          nextTaskSeq: typeof parsed.nextTaskSeq === 'number' ? parsed.nextTaskSeq : 101,
          nextEmpSeq: typeof parsed.nextEmpSeq === 'number' ? parsed.nextEmpSeq : 1
        };
        for (const m of this.data.teamMembers) {
          if (typeof m.taskEnabled !== 'boolean') m.taskEnabled = true;
          if (m.circle !== 'core' && m.circle !== 'crew') m.circle = 'crew';
        }
        if (this.data.nextTaskSeq < 101) {
          this.data.nextTaskSeq = Math.max(101, this.data.tasks.length + 101);
        }
        if (this.data.nextEmpSeq < 1) {
          this.data.nextEmpSeq = this.data.teamMembers.length + 1;
        }
        logger.info(
          `Loaded database: ${this.data.tasks.length} tasks, ${this.data.teamMembers.length} team members.`
        );
        this.lastKnownMtimeMs = this.readMtime();
      } else {
        this.save();
      }
    } catch (err: any) {
      logger.error({ err: err.message }, 'Failed to load database, initializing defaults');
    }
  }

  private readMtime(): number {
    try {
      return fs.statSync(this.filePath).mtimeMs;
    } catch {
      return 0;
    }
  }

  /**
   * The bot, the website and the MCP server may run as separate processes sharing one JSON file.
   * Reload before reading/mutating if another process wrote to it, so nothing gets overwritten.
   */
  private freshen(): void {
    const mtime = this.readMtime();
    if (mtime && mtime !== this.lastKnownMtimeMs) {
      this.load();
    }
  }

  private save(): void {
    try {
      fs.writeFileSync(this.filePath, JSON.stringify(this.data, null, 2), 'utf-8');
      this.lastKnownMtimeMs = this.readMtime();
    } catch (err: any) {
      logger.error({ err: err.message }, 'Failed to write database to disk');
    }
  }

  // --- ACTIVITY FEED (drives website animations) ---
  public recordActivity(
    evt: Omit<ActivityEvent, 'id' | 'at' | 'via'> & { via?: ActivityEvent['via'] }
  ): void {
    this.data.activity.push({
      ...evt,
      via: evt.via || 'whatsapp',
      id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      at: Date.now()
    });
    if (this.data.activity.length > 300) {
      this.data.activity.splice(0, this.data.activity.length - 300);
    }
    this.save();
  }

  public getActivity(limit: number = 60): ActivityEvent[] {
    this.freshen();
    return this.data.activity.slice(-limit);
  }

  // =====================================================================
  // SAPIENS CAMPUS — TEAM DIRECTORY OPERATIONS
  // =====================================================================

  public upsertTeamMember(input: {
    name: string;
    phone?: string;
    jid?: string;
    lid?: string;
    department?: string;
    role?: string;
    permission?: TeamPermission;
    aliases?: string[];
    email?: string;
    circle?: TeamCircle;
    taskEnabled?: boolean;
    /** Applied only when a brand-new member is created (never changes an existing member). */
    taskEnabledOnCreate?: boolean;
  }): TeamMember {
    this.freshen();
    const cleanEmail = input.email?.trim().toLowerCase() || undefined;
    const cleanPhone = input.phone ? normalizeDigits(input.phone) : (input.jid && !input.jid.endsWith('@lid') ? normalizeDigits(input.jid) : '');
    const cleanLid = input.lid || (input.jid?.endsWith('@lid') ? input.jid : undefined);
    const normalizedName = input.name.trim();
    const lowerName = normalizedName.toLowerCase();

    const existing = this.data.teamMembers.find(m => {
      if (cleanPhone && m.phone && m.phone === cleanPhone) return true;
      if (cleanLid && m.lid && m.lid === cleanLid) return true;
      if (input.jid && m.jid === input.jid) return true;
      if (cleanEmail && m.email === cleanEmail) return true;
      if (m.name.toLowerCase() === lowerName) return true;
      return false;
    });

    if (existing) {
      if (cleanEmail) existing.email = cleanEmail;
      if (input.circle) existing.circle = input.circle;
      if (typeof input.taskEnabled === 'boolean') existing.taskEnabled = input.taskEnabled;
      if (normalizedName) existing.name = normalizedName;
      if (cleanPhone) {
        existing.phone = cleanPhone;
        existing.jid = `${cleanPhone}@s.whatsapp.net`;
      } else if (input.jid && !existing.jid) {
        existing.jid = input.jid;
      }
      if (cleanLid) existing.lid = cleanLid;
      if (input.department) existing.department = input.department.trim();
      if (input.role) existing.role = input.role.trim();
      if (input.permission) existing.permission = input.permission;
      if (input.aliases?.length) {
        const merged = new Set([...existing.aliases, ...input.aliases.map(a => a.trim().toLowerCase()).filter(Boolean)]);
        existing.aliases = Array.from(merged);
      }
      existing.active = true;
      this.save();
      return existing;
    }

    const empId = `EMP${String(this.data.nextEmpSeq++).padStart(3, '0')}`;
    const defaultJid = cleanPhone
      ? `${cleanPhone}@s.whatsapp.net`
      : (input.jid || cleanLid || '');

    const firstWord = lowerName.split(/\s+/)[0];
    const aliasSet = new Set<string>(
      [firstWord, ...(input.aliases || []).map(a => a.trim().toLowerCase())].filter(Boolean)
    );

    const created: TeamMember = {
      id: empId,
      name: normalizedName,
      aliases: Array.from(aliasSet),
      phone: cleanPhone,
      jid: defaultJid,
      lid: cleanLid,
      email: cleanEmail,
      circle: input.circle || 'crew',
      taskEnabled: input.taskEnabled ?? input.taskEnabledOnCreate ?? true,
      department: input.department?.trim() || 'General',
      role: input.role?.trim() || 'Member',
      permission: input.permission || 'member',
      active: true,
      createdAt: new Date().toISOString()
    };

    this.data.teamMembers.push(created);
    this.save();
    return created;
  }

  /**
   * `activeOnly = true` returns ONLY enabled task participants (active AND taskEnabled).
   * Only these people can give or receive tasks.
   */
  public getTeamMembers(activeOnly: boolean = true): TeamMember[] {
    this.freshen();
    return activeOnly
      ? this.data.teamMembers.filter(m => m.active && m.taskEnabled)
      : [...this.data.teamMembers];
  }

  /** Finds exactly one non-removed member (enabled or not) by ID, email, name, alias or phone. */
  public findMemberAny(queryOrId: string): TeamMember | null {
    this.freshen();
    const lower = queryOrId.trim().toLowerCase().replace(/^@/, '');
    const digits = normalizeDigits(queryOrId);
    const matches = this.data.teamMembers.filter(
      m =>
        m.active &&
        (m.id.toLowerCase() === lower ||
          m.email === lower ||
          m.name.toLowerCase() === lower ||
          m.aliases.includes(lower) ||
          (digits.length >= 8 && (m.phone === digits || normalizeDigits(m.lid) === digits)))
    );
    return matches.length === 1 ? matches[0] : null;
  }

  public setTaskEnabled(queryOrId: string, enabled: boolean): TeamMember | null {
    const member = this.findMemberAny(queryOrId);
    if (!member) return null;
    member.taskEnabled = enabled;
    this.save();
    return member;
  }

  public findMemberByEmail(email?: string | null): TeamMember | undefined {
    if (!email) return undefined;
    this.freshen();
    const e = email.trim().toLowerCase();
    return this.data.teamMembers.find(m => m.active && m.email === e);
  }

  /**
   * Looks up an ENABLED member from any of several identifiers (sender JID, @lid, phone alt-JID).
   * When a phone-JID match reveals a new @lid, it is remembered for future messages.
   */
  public findEnabledMemberByJids(jids: Array<string | undefined | null>): TeamMember | null {
    const clean = jids.filter((j): j is string => !!j);
    let found: TeamMember | null = null;
    for (const j of clean) {
      const m = this.findSingleTeamMember(j);
      if (m) {
        found = m;
        break;
      }
    }
    if (found) {
      const lid = clean.find(j => j.endsWith('@lid'));
      if (lid && found.lid !== lid) {
        found.lid = lid;
        this.save();
      }
    }
    return found;
  }

  /**
   * Resolves matching team members by JID, LID, phone number, EMP ID, name, or alias.
   * Returns all matches so callers can detect ambiguity instead of guessing!
   */
  public resolveTeamMembers(queryOrJid: string): TeamMember[] {
    if (!queryOrJid) return [];
    const raw = queryOrJid.trim();
    const lower = raw.toLowerCase().replace(/^@/, '');
    const digits = normalizeDigits(raw);
    const active = this.getTeamMembers(true);

    // 1. Exact ID / JID / LID / Phone match
    const exactIdOrJid = active.filter(m => {
      if (m.id.toLowerCase() === lower) return true;
      if (m.jid && m.jid.toLowerCase() === raw.toLowerCase()) return true;
      if (m.lid && m.lid.toLowerCase() === raw.toLowerCase()) return true;
      if (digits && digits.length >= 8) {
        if (m.phone && (m.phone === digits || m.phone.endsWith(digits) || digits.endsWith(m.phone))) return true;
        const mLidDigits = normalizeDigits(m.lid);
        if (mLidDigits && mLidDigits === digits) return true;
        const mJidDigits = normalizeDigits(m.jid);
        if (mJidDigits && mJidDigits === digits) return true;
      }
      return false;
    });
    if (exactIdOrJid.length > 0) return exactIdOrJid;

    // 2. Exact full name match
    const exactName = active.filter(m => m.name.toLowerCase() === lower);
    if (exactName.length > 0) return exactName;

    // 3. Alias or first-name / word match
    return active.filter(m => {
      if (m.aliases.some(a => a.toLowerCase() === lower)) return true;
      const parts = m.name.toLowerCase().split(/\s+/);
      return parts.includes(lower) || m.name.toLowerCase().includes(lower);
    });
  }

  public findSingleTeamMember(queryOrJid: string): TeamMember | null {
    const matches = this.resolveTeamMembers(queryOrJid);
    return matches.length === 1 ? matches[0] : null;
  }

  public removeTeamMember(queryOrId: string): boolean {
    const matches = this.resolveTeamMembers(queryOrId);
    if (matches.length !== 1) return false;
    matches[0].active = false;
    this.save();
    return true;
  }

  // =====================================================================
  // SAPIENS CAMPUS — TASK OPERATIONS
  // =====================================================================

  public normalizeTaskId(rawId: string): string {
    const clean = rawId.trim().replace(/^#/, '').toUpperCase();
    if (/^\d+$/.test(clean)) {
      return `${config.taskIdPrefix}-${clean}`;
    }
    const prefixRegex = new RegExp(`^${config.taskIdPrefix}[-\\s]?(\\d+)$`, 'i');
    const m = clean.match(prefixRegex);
    if (m) {
      return `${config.taskIdPrefix}-${m[1]}`;
    }
    return clean;
  }

  public findTaskByOriginalMessageId(originalMessageId: string): CampusTask | undefined {
    if (!originalMessageId) return undefined;
    return this.data.tasks.find(t => t.originalMessageId === originalMessageId);
  }

  public findTaskByBotMessageId(botMessageId: string): CampusTask | undefined {
    if (!botMessageId) return undefined;
    return this.data.tasks.find(t => Array.isArray(t.botTaskMessageIds) && t.botTaskMessageIds.includes(botMessageId));
  }

  public getTaskById(rawId: string): CampusTask | undefined {
    this.freshen();
    const normalized = this.normalizeTaskId(rawId);
    return this.data.tasks.find(t => t.id.toUpperCase() === normalized);
  }

  public createTask(input: {
    title: string;
    description: string;
    assignedBy: string;
    assignedByJid: string;
    assignedTo: string;
    assignedToJid: string;
    department?: string;
    priority: TaskPriority;
    deadlineIso?: string;
    deadlineStr: string;
    deadlineEpoch?: number;
    sourceChatId: string;
    sourceGroupName: string;
    originalMessageId: string;
    via?: ActivityEvent['via'];
  }): CampusTask {
    this.freshen();
    if (input.originalMessageId) {
      const dup = this.findTaskByOriginalMessageId(input.originalMessageId);
      if (dup) return dup;
    }

    const id = `${config.taskIdPrefix}-${this.data.nextTaskSeq++}`;
    const nowIso = new Date().toISOString();

    const task: CampusTask = {
      id,
      title: input.title.trim(),
      description: input.description.trim(),
      assignedBy: input.assignedBy.trim(),
      assignedByJid: input.assignedByJid,
      assignedTo: input.assignedTo.trim(),
      assignedToJid: input.assignedToJid,
      department: input.department?.trim() || 'General',
      priority: input.priority,
      status: 'To Do',
      acknowledged: false,
      deadlineIso: input.deadlineIso,
      deadlineStr: input.deadlineStr,
      deadlineEpoch: input.deadlineEpoch,
      sourceChatId: input.sourceChatId,
      sourceGroupName: input.sourceGroupName || 'Direct Chat',
      originalMessageId: input.originalMessageId,
      botTaskMessageIds: [],
      reminded2h: false,
      overdueAlerted: false,
      createdAt: nowIso,
      updatedAt: nowIso
    };

    this.data.tasks.push(task);
    this.save();
    this.recordActivity({
      type: 'assigned',
      taskId: task.id,
      taskTitle: task.title,
      from: task.assignedBy,
      to: task.assignedTo,
      via: input.via
    });
    return task;
  }

  public updateTask(
    rawId: string,
    patch: Partial<CampusTask>,
    opts?: { actor?: string; via?: ActivityEvent['via'] }
  ): CampusTask | null {
    const task = this.getTaskById(rawId);
    if (!task) return null;

    const before = {
      status: task.status,
      assignedTo: task.assignedTo,
      deadlineStr: task.deadlineStr
    };

    Object.assign(task, patch, { updatedAt: new Date().toISOString() });
    this.save();

    const base = { taskId: task.id, taskTitle: task.title, via: opts?.via };
    const actor = opts?.actor || task.assignedTo;

    if (task.assignedTo !== before.assignedTo) {
      this.recordActivity({ ...base, type: 'reassigned', from: opts?.actor || task.assignedBy, to: task.assignedTo });
    } else if (task.status !== before.status) {
      const typeByStatus: Partial<Record<TaskStatus, ActivityType>> = {
        'In Progress': 'started',
        Completed: 'completed',
        Blocked: 'blocked',
        Cancelled: 'cancelled'
      };
      const type = typeByStatus[task.status];
      if (type) {
        this.recordActivity({ ...base, type, from: actor, to: task.assignedTo });
      }
    } else if (task.deadlineStr !== before.deadlineStr) {
      this.recordActivity({ ...base, type: 'deadline', from: actor, to: task.assignedTo });
    }
    return task;
  }

  public linkBotMessageToTask(rawId: string, botMsgId?: string): void {
    if (!botMsgId) return;
    const task = this.getTaskById(rawId);
    if (!task) return;
    if (!Array.isArray(task.botTaskMessageIds)) {
      task.botTaskMessageIds = [];
    }
    if (!task.botTaskMessageIds.includes(botMsgId)) {
      task.botTaskMessageIds.push(botMsgId);
      if (task.botTaskMessageIds.length > 25) {
        task.botTaskMessageIds.shift();
      }
      this.save();
    }
  }

  public getTasks(filter?: {
    chatId?: string;
    statuses?: TaskStatus[];
    excludeCompleted?: boolean;
    assigneeQueryOrJid?: string;
    assignerQueryOrJid?: string;
    department?: string;
    overdueOnly?: boolean;
  }): CampusTask[] {
    this.freshen();
    const now = Date.now();
    return this.data.tasks.filter(t => {
      if (filter?.chatId && t.sourceChatId !== filter.chatId) return false;
      if (filter?.statuses?.length && !filter.statuses.includes(t.status)) return false;
      if (filter?.excludeCompleted && (t.status === 'Completed' || t.status === 'Cancelled')) return false;
      if (filter?.department && t.department.toLowerCase() !== filter.department.toLowerCase()) return false;

      if (filter?.assigneeQueryOrJid) {
        const q = filter.assigneeQueryOrJid.toLowerCase().replace(/^@/, '');
        const qDigits = normalizeDigits(filter.assigneeQueryOrJid);
        const tDigits = normalizeDigits(t.assignedToJid);
        const memberMatch = this.findSingleTeamMember(filter.assigneeQueryOrJid);

        const matchesJid = qDigits && tDigits && (tDigits === qDigits || tDigits.endsWith(qDigits) || qDigits.endsWith(tDigits));
        const matchesRawJid = t.assignedToJid.toLowerCase() === filter.assigneeQueryOrJid.toLowerCase();
        const matchesName = t.assignedTo.toLowerCase().includes(q);
        const matchesMember =
          memberMatch &&
          (t.assignedTo.toLowerCase() === memberMatch.name.toLowerCase() ||
            (memberMatch.phone && tDigits === memberMatch.phone) ||
            (memberMatch.lid && t.assignedToJid === memberMatch.lid));

        if (!matchesJid && !matchesRawJid && !matchesName && !matchesMember) return false;
      }

      if (filter?.assignerQueryOrJid) {
        const q = filter.assignerQueryOrJid.toLowerCase().replace(/^@/, '');
        const qDigits = normalizeDigits(filter.assignerQueryOrJid);
        const tDigits = normalizeDigits(t.assignedByJid);
        const matchesJid = qDigits && tDigits && tDigits === qDigits;
        const matchesName = t.assignedBy.toLowerCase().includes(q);
        if (!matchesJid && !matchesName) return false;
      }

      if (filter?.overdueOnly) {
        if (t.status === 'Completed' || t.status === 'Cancelled') return false;
        if (!t.deadlineEpoch || t.deadlineEpoch >= now) return false;
      }

      return true;
    });
  }

  // =====================================================================
  // SAPIENS CAMPUS — MULTI-TURN CONVERSATION DRAFTS
  // =====================================================================

  private buildDraftKey(chatId: string, senderJid: string): string {
    const cleanSender = normalizeDigits(senderJid) || senderJid.toLowerCase();
    return `${chatId}::${cleanSender}`;
  }

  private pruneExpiredDrafts(): void {
    const cutoff = Date.now() - DRAFT_TTL_MS;
    const before = this.data.taskDrafts.length;
    this.data.taskDrafts = this.data.taskDrafts.filter(d => d.updatedAt >= cutoff);
    if (this.data.taskDrafts.length !== before) {
      this.save();
    }
  }

  public getTaskDraft(chatId: string, senderJid: string): TaskDraft | undefined {
    this.pruneExpiredDrafts();
    const key = this.buildDraftKey(chatId, senderJid);
    return this.data.taskDrafts.find(d => d.draftKey === key);
  }

  public findDraftByBotMessageId(chatId: string, botMsgId: string): TaskDraft | undefined {
    if (!botMsgId) return undefined;
    this.pruneExpiredDrafts();
    return this.data.taskDrafts.find(d => d.chatId === chatId && d.lastBotMessageId === botMsgId);
  }

  public saveTaskDraft(draft: Omit<TaskDraft, 'draftKey' | 'updatedAt'> & { draftKey?: string }): TaskDraft {
    this.pruneExpiredDrafts();
    const draftKey = draft.draftKey || this.buildDraftKey(draft.chatId, draft.senderJid);
    const fullDraft: TaskDraft = {
      ...draft,
      draftKey,
      updatedAt: Date.now()
    };

    const idx = this.data.taskDrafts.findIndex(d => d.draftKey === draftKey);
    if (idx !== -1) {
      this.data.taskDrafts[idx] = fullDraft;
    } else {
      this.data.taskDrafts.push(fullDraft);
    }
    this.save();
    return fullDraft;
  }

  public clearTaskDraft(chatId: string, senderJid: string): boolean {
    const key = this.buildDraftKey(chatId, senderJid);
    const idx = this.data.taskDrafts.findIndex(d => d.draftKey === key);
    if (idx !== -1) {
      this.data.taskDrafts.splice(idx, 1);
      this.save();
      return true;
    }
    return false;
  }

  /** Drop all in-progress drafts (used when a new bot session starts). */
  public clearAllTaskDrafts(): number {
    const n = this.data.taskDrafts.length;
    if (n === 0) return 0;
    this.data.taskDrafts = [];
    this.save();
    return n;
  }
}

export const db = new DatabaseService();

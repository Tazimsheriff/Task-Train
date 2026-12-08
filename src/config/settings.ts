import fs from 'fs';
import path from 'path';
import { config } from './index.js';
import { logger } from '../utils/logger.js';

export type TaskGroupMode = 'all' | 'whitelist';

export interface BotSettings {
  isAiKilled: boolean;
  blockedUsers: string[];
  disabledChats: string[];
  taskGroupMode: TaskGroupMode;
  taskGroups: string[];
}

const SETTINGS_FILE = path.join(process.cwd(), 'settings.json');

export function cleanUserIdentifier(user: string): string {
  if (!user) return '';
  const withoutSuffix = user.split('@')[0].split(':')[0].trim();
  const digitsOnly = withoutSuffix.replace(/[^0-9]/g, '');
  return digitsOnly || withoutSuffix.toLowerCase();
}

class SettingsManager {
  private settings: BotSettings;

  constructor() {
    this.settings = this.loadSettings();
  }

  private loadSettings(): BotSettings {
    try {
      if (fs.existsSync(SETTINGS_FILE)) {
        const raw = fs.readFileSync(SETTINGS_FILE, 'utf-8');
        const parsed = JSON.parse(raw);
        return {
          isAiKilled: !!parsed.isAiKilled,
          blockedUsers: Array.isArray(parsed.blockedUsers) ? parsed.blockedUsers : [],
          disabledChats: Array.isArray(parsed.disabledChats) ? parsed.disabledChats : [],
          taskGroupMode: parsed.taskGroupMode === 'all' ? 'all' : 'whitelist',
          taskGroups: Array.isArray(parsed.taskGroups) ? parsed.taskGroups : []
        };
      }
    } catch (err: any) {
      logger.error({ err: err?.message || err }, 'Failed to load settings.json, initializing defaults');
    }

    return {
      isAiKilled: false,
      blockedUsers: [],
      disabledChats: [],
      taskGroupMode: 'whitelist',
      taskGroups: []
    };
  }

  public get isAiKilled(): boolean {
    return this.settings.isAiKilled;
  }

  public setAiKilled(val: boolean): void {
    this.settings.isAiKilled = val;
    this.save();
  }

  public get taskGroupMode(): TaskGroupMode {
    return this.settings.taskGroupMode;
  }

  public setTaskGroupMode(mode: TaskGroupMode): void {
    this.settings.taskGroupMode = mode;
    this.save();
  }

  public get taskGroups(): string[] {
    return [...this.settings.taskGroups];
  }

  public enableTaskGroup(chatId: string): boolean {
    if (!this.settings.taskGroups.includes(chatId)) {
      this.settings.taskGroups.push(chatId);
      this.save();
      return true;
    }
    return false;
  }

  public disableTaskGroup(chatId: string): boolean {
    const idx = this.settings.taskGroups.indexOf(chatId);
    if (idx !== -1) {
      this.settings.taskGroups.splice(idx, 1);
      this.save();
      return true;
    }
    return false;
  }

  public canPostTaskMessageTo(chatId: string): boolean {
    if (!chatId.endsWith('@g.us')) return true;
    if (this.settings.isAiKilled) return false;
    return this.settings.taskGroups.includes(chatId);
  }

  public isTaskChatAllowed(chatId: string, senderJid: string, isOwner: boolean): boolean {
    if (this.settings.isAiKilled && !isOwner) return false;
    if (this.settings.disabledChats.includes(chatId)) return false;

    const cleanId = cleanUserIdentifier(senderJid);
    if (cleanId && this.settings.blockedUsers.includes(cleanId) && !isOwner) return false;

    // Owner DMs / Message Yourself always allowed for task commands
    if (!chatId.endsWith('@g.us')) return isOwner;

    if (this.settings.taskGroupMode === 'whitelist') {
      return this.settings.taskGroups.includes(chatId);
    }
    return true;
  }

  public syncApprovedGroupsFromWhatsApp(
    groups: Record<string, { id?: string; subject?: string }>
  ): string[] {
    const wanted = config.taskGroupNames.map(n => n.toLowerCase().replace(/\s+/g, ''));
    const matched: string[] = [];

    for (const g of Object.values(groups || {})) {
      const id = g.id || '';
      const subject = (g.subject || '').trim();
      if (!id.endsWith('@g.us') || !subject) continue;
      const norm = subject.toLowerCase().replace(/\s+/g, '');
      if (wanted.some(w => norm === w || norm.includes(w) || w.includes(norm))) {
        this.enableTaskGroup(id);
        matched.push(`${subject} (${id})`);
      }
    }

    if (matched.length > 0 && this.settings.taskGroupMode !== 'whitelist') {
      this.setTaskGroupMode('whitelist');
    } else if (matched.length > 0) {
      this.save();
    }
    return matched;
  }

  private save(): void {
    try {
      fs.writeFileSync(SETTINGS_FILE, JSON.stringify(this.settings, null, 2), 'utf-8');
    } catch (err: any) {
      logger.error({ err: err?.message || err }, 'Failed to write settings to disk');
    }
  }
}

export const botSettings = new SettingsManager();

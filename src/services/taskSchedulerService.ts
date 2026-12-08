import cron, { ScheduledTask } from 'node-cron';
import { config } from '../config/index.js';
import { botSettings } from '../config/settings.js';
import { CampusTask, db, normalizeDigits } from './db.js';
import { taskService } from './taskService.js';
import { sheetsService } from './sheetsService.js';
import { ChatClient } from '../types/messaging.js';
import { logger } from '../utils/logger.js';

export class TaskSchedulerService {
  private jobs: ScheduledTask[] = [];
  private clientGetter: (() => ChatClient | null) | null = null;

  public init(getClient: () => ChatClient | null): void {
    this.clientGetter = getClient;
    this.stop();

    const tzOption = { timezone: config.defaultTimezone || 'Asia/Kolkata' };

    this.jobs.push(
      cron.schedule(
        '*/5 * * * *',
        async () => {
          await this.checkUpcomingAndOverdueTasks();
        },
        tzOption
      )
    );

    this.jobs.push(
      cron.schedule(
        config.dailyReminderCron,
        async () => {
          await this.sendDailyMorningReminders();
        },
        tzOption
      )
    );

    this.jobs.push(
      cron.schedule(
        config.dailyReportCron,
        async () => {
          await this.sendScheduledManagementReport('daily');
        },
        tzOption
      )
    );

    this.jobs.push(
      cron.schedule(
        config.weeklyReportCron,
        async () => {
          await this.sendScheduledManagementReport('weekly');
        },
        tzOption
      )
    );

    logger.info(
      `📅 ${config.orgName} Task Scheduler active (2h alerts, overdue escalations, 9:30 AM DMs, 6:30 PM daily & Friday weekly reports)`
    );
  }

  public stop(): void {
    for (const job of this.jobs) {
      try {
        job.stop();
      } catch {
        // ignore
      }
    }
    this.jobs = [];
  }

  private async checkUpcomingAndOverdueTasks(): Promise<void> {
    if (botSettings.isAiKilled) return;
    const client = this.clientGetter ? this.clientGetter() : null;
    if (!client?.isReady()) return;

    const now = Date.now();
    const twoHoursMs = 2 * 60 * 60 * 1000;
    const activeTasks = db.getTasks({ excludeCompleted: true });

    for (const task of activeTasks) {
      if (!task.deadlineEpoch) continue;
      const diff = task.deadlineEpoch - now;

      if (!task.reminded2h && diff > 0 && diff <= twoHoursMs) {
        try {
          db.updateTask(task.id, { reminded2h: true });
          const targetChat = this.resolvePersonalOrGroupChat(task);
          if (!botSettings.canPostTaskMessageTo(targetChat)) continue;

          const mentionArr =
            targetChat === task.sourceChatId && task.assignedToJid ? [task.assignedToJid] : undefined;
          const ping =
            mentionArr && task.assignedToJid
              ? `@${normalizeDigits(task.assignedToJid)} (${task.assignedTo})`
              : `*${task.assignedTo}*`;

          const sent = await client.sendMessage(targetChat, {
            text:
              `⏳ *Upcoming Deadline Reminder — #${task.id}*\n\n` +
              `Hi ${ping}, this task is due in less than *2 hours*:\n` +
              `📌 *Task:* ${task.title}\n` +
              `⏰ *Deadline:* ${task.deadlineStr}\n\n` +
              `_Reply *Done* when completed or *Blocked* if you need help._`,
            mentions: mentionArr
          });
          db.linkBotMessageToTask(task.id, sent?.id || undefined);
        } catch (err: any) {
          logger.warn({ err: err?.message, taskId: task.id }, 'Failed to send 2h task reminder');
        }
      }

      if (!task.overdueAlerted && diff < 0) {
        try {
          db.updateTask(task.id, { overdueAlerted: true });
          sheetsService.scheduleSync();
          if (!botSettings.canPostTaskMessageTo(task.sourceChatId)) continue;

          const mentions = [task.assignedToJid, task.assignedByJid].filter(Boolean);
          const assigneeRef = task.assignedToJid
            ? `@${normalizeDigits(task.assignedToJid)} (${task.assignedTo})`
            : `*${task.assignedTo}*`;
          const assignerRef = task.assignedByJid
            ? `@${normalizeDigits(task.assignedByJid)} (${task.assignedBy})`
            : `*${task.assignedBy}*`;

          const sent = await client.sendMessage(task.sourceChatId, {
            text:
              `🚨 *Deadline Exceeded — #${task.id}*\n\n` +
              `📌 *Task:* ${task.title}\n` +
              `🎯 *Assigned to:* ${assigneeRef}\n` +
              `⏰ *Was Due:* ${task.deadlineStr}\n` +
              `👤 *Assigned by:* ${assignerRef}\n\n` +
              `_Please share a status update, reply *Done*, or request a deadline extension._`,
            mentions: mentions.length > 0 ? mentions : undefined
          });
          db.linkBotMessageToTask(task.id, sent?.id || undefined);
        } catch (err: any) {
          logger.warn({ err: err?.message, taskId: task.id }, 'Failed to send overdue escalation');
        }
      }
    }
  }

  private async sendDailyMorningReminders(): Promise<void> {
    if (botSettings.isAiKilled) return;
    const client = this.clientGetter ? this.clientGetter() : null;
    if (!client?.isReady()) return;

    const openTasks = db.getTasks({ excludeCompleted: true });
    if (openTasks.length === 0) return;

    const perMember = new Map<string, { name: string; tasks: CampusTask[] }>();

    for (const task of openTasks) {
      let dmJid = '';
      if (task.assignedToJid && task.assignedToJid.endsWith('@s.whatsapp.net')) {
        dmJid = task.assignedToJid;
      } else {
        const member = db.findSingleTeamMember(task.assignedToJid || task.assignedTo);
        if (member?.phone) {
          dmJid = `${member.phone}@s.whatsapp.net`;
        }
      }

      if (!dmJid) continue;
      if (!perMember.has(dmJid)) {
        perMember.set(dmJid, { name: task.assignedTo, tasks: [] });
      }
      perMember.get(dmJid)!.tasks.push(task);
    }

    for (const [dmJid, info] of perMember.entries()) {
      try {
        const lines = info.tasks.map(
          (t, idx) =>
            `${idx + 1}. *#${t.id}* — ${t.title}\n   ⏰ Due: ${t.deadlineStr} · ⚡ ${t.priority} · _(${t.status})_`
        );
        await client.sendMessage(dmJid, {
          text:
            `☀️ *Good Morning, ${info.name}! — ${config.orgName}*\n\n` +
            `You have *${info.tasks.length}* active task(s) on your plate:\n\n` +
            `${lines.join('\n\n')}\n\n` +
            `_Have a productive day! Reply \`!mytasks\` anytime to check updates._`
        });
      } catch (err: any) {
        logger.warn({ err: err?.message, dmJid }, 'Failed to send 9:30 AM personal task briefing');
      }
    }
  }

  private async sendScheduledManagementReport(period: 'daily' | 'weekly'): Promise<void> {
    if (botSettings.isAiKilled) return;
    const client = this.clientGetter ? this.clientGetter() : null;
    if (!client?.isReady()) return;

    const allTasks = db.getTasks();
    if (allTasks.length === 0) return;

    const targetChatId = this.resolveManagementTargetChat(client);
    if (!targetChatId) return;
    if (!botSettings.canPostTaskMessageTo(targetChatId)) {
      logger.warn({ targetChatId }, 'Management report skipped: target group is not an approved task group');
      return;
    }

    try {
      const reportText = taskService.buildManagementReport(period);
      await client.sendMessage(targetChatId, { text: reportText });
    } catch (err: any) {
      logger.error({ err: err?.message, period }, 'Failed to dispatch scheduled management report');
    }
  }

  private resolvePersonalOrGroupChat(task: CampusTask): string {
    if (task.assignedToJid && task.assignedToJid.endsWith('@s.whatsapp.net')) {
      return task.assignedToJid;
    }
    const member = db.findSingleTeamMember(task.assignedToJid || task.assignedTo);
    if (member?.phone) {
      return `${member.phone}@s.whatsapp.net`;
    }
    return task.sourceChatId;
  }

  private resolveManagementTargetChat(client: ChatClient): string | null {
    if (config.managementReportChatId) {
      return config.managementReportChatId.includes('@')
        ? config.managementReportChatId
        : `${normalizeDigits(config.managementReportChatId)}@s.whatsapp.net`;
    }
    if (config.adminNumbers.length > 0) {
      return `${config.adminNumbers[0]}@s.whatsapp.net`;
    }
    if (config.pairingPhoneNumber) {
      return `${config.pairingPhoneNumber}@s.whatsapp.net`;
    }
    const phone = client.getUserPhone();
    if (phone) return `${phone}@s.whatsapp.net`;
    return null;
  }
}

export const taskSchedulerService = new TaskSchedulerService();

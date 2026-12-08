import { google, sheets_v4 } from 'googleapis';
import fs from 'fs';
import path from 'path';
import { config } from '../config/index.js';
import { db } from './db.js';
import { logger } from '../utils/logger.js';

export class SheetsService {
  private sheets: sheets_v4.Sheets | null = null;
  private spreadsheetId: string = '';
  private initializedTabs = false;
  private syncTimer: NodeJS.Timeout | null = null;

  constructor() {
    this.initClient();
  }

  private initClient(): void {
    this.spreadsheetId = config.googleSheetsSpreadsheetId;
    if (!this.spreadsheetId) {
      return;
    }

    try {
      let authClient: any = null;

      if (config.googleServiceAccountKeyFile) {
        const keyFilePath = path.isAbsolute(config.googleServiceAccountKeyFile)
          ? config.googleServiceAccountKeyFile
          : path.join(process.cwd(), config.googleServiceAccountKeyFile);

        if (fs.existsSync(keyFilePath)) {
          authClient = new google.auth.GoogleAuth({
            keyFile: keyFilePath,
            scopes: ['https://www.googleapis.com/auth/spreadsheets']
          });
        }
      }

      if (!authClient && config.googleServiceAccountEmail && config.googlePrivateKey) {
        const formattedKey = config.googlePrivateKey.replace(/\\n/g, '\n');
        authClient = new google.auth.JWT({
          email: config.googleServiceAccountEmail,
          key: formattedKey,
          scopes: ['https://www.googleapis.com/auth/spreadsheets']
        });
      }

      if (authClient) {
        this.sheets = google.sheets({ version: 'v4', auth: authClient });
        logger.info({ spreadsheetId: this.spreadsheetId }, 'Google Sheets Task Dashboard initialized');
      } else {
        logger.warn('GOOGLE_SHEETS_SPREADSHEET_ID is set, but Google Service Account credentials are missing.');
      }
    } catch (err: any) {
      logger.error({ err: err?.message || err }, 'Failed to initialize Google Sheets client');
    }
  }

  public isEnabled(): boolean {
    return Boolean(this.sheets && this.spreadsheetId);
  }

  /**
   * Schedules a non-blocking debounced sync so WhatsApp bot replies remain instant
   */
  public scheduleSync(): void {
    if (!this.isEnabled()) return;
    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
    }
    this.syncTimer = setTimeout(() => {
      this.syncAll().catch(err => {
        logger.error({ err: err?.message || err }, 'Background Google Sheets sync error');
      });
    }, 1500);
  }

  private async ensureTabs(): Promise<void> {
    if (!this.sheets || !this.spreadsheetId || this.initializedTabs) return;

    const meta = await this.sheets.spreadsheets.get({
      spreadsheetId: this.spreadsheetId
    });

    const existingTitles = new Set(
      (meta.data.sheets || []).map(s => s.properties?.title || '')
    );

    const requests: sheets_v4.Schema$Request[] = [];
    if (!existingTitles.has('Tasks')) {
      requests.push({ addSheet: { properties: { title: 'Tasks' } } });
    }
    if (!existingTitles.has('Team')) {
      requests.push({ addSheet: { properties: { title: 'Team' } } });
    }

    if (requests.length > 0) {
      await this.sheets.spreadsheets.batchUpdate({
        spreadsheetId: this.spreadsheetId,
        requestBody: { requests }
      });
    }

    this.initializedTabs = true;
  }

  public async syncAll(): Promise<{ syncedTasks: number; syncedMembers: number }> {
    if (!this.sheets || !this.spreadsheetId) {
      return { syncedTasks: 0, syncedMembers: 0 };
    }

    await this.ensureTabs();

    const tasks = db.getTasks();
    const members = db.getTeamMembers(false);

    const taskHeader = [
      'Task ID',
      'Task Title',
      'About / Description',
      'Assigned By',
      'Assigned To',
      'Department',
      'Priority',
      'Status',
      'Acknowledged',
      'Deadline',
      'Source Group',
      'Blocker / Completion Proof',
      'Created Date',
      'Last Updated'
    ];

    const taskRows = tasks.map(t => [
      t.id,
      t.title,
      t.description,
      t.assignedBy,
      t.assignedTo,
      t.department,
      t.priority,
      t.status,
      t.acknowledged ? 'Yes' : 'No',
      t.deadlineStr,
      t.sourceGroupName,
      t.completionProof ? `Proof: ${t.completionProof}` : (t.blockerReason ? `Blocked: ${t.blockerReason}` : ''),
      new Date(t.createdAt).toLocaleString('en-IN', { timeZone: config.defaultTimezone }),
      new Date(t.updatedAt).toLocaleString('en-IN', { timeZone: config.defaultTimezone })
    ]);

    const teamHeader = [
      'Employee ID',
      'Name',
      'Department',
      'Role',
      'Permission',
      'Phone / JID',
      'Status'
    ];

    const teamRows = members.map(m => [
      m.id,
      m.name,
      m.department,
      m.role,
      m.permission.toUpperCase(),
      m.phone || m.jid,
      m.active ? 'Active' : 'Inactive'
    ]);

    await this.sheets.spreadsheets.values.clear({
      spreadsheetId: this.spreadsheetId,
      range: 'Tasks!A1:Z5000'
    });

    await this.sheets.spreadsheets.values.update({
      spreadsheetId: this.spreadsheetId,
      range: 'Tasks!A1',
      valueInputOption: 'USER_ENTERED',
      requestBody: {
        values: [taskHeader, ...taskRows]
      }
    });

    await this.sheets.spreadsheets.values.clear({
      spreadsheetId: this.spreadsheetId,
      range: 'Team!A1:Z1000'
    });

    await this.sheets.spreadsheets.values.update({
      spreadsheetId: this.spreadsheetId,
      range: 'Team!A1',
      valueInputOption: 'USER_ENTERED',
      requestBody: {
        values: [teamHeader, ...teamRows]
      }
    });

    logger.info({ tasks: tasks.length, members: members.length }, 'Synced Sapiens Campus tasks & team to Google Sheets');
    return { syncedTasks: tasks.length, syncedMembers: members.length };
  }
}

export const sheetsService = new SheetsService();

import dotenv from 'dotenv';

dotenv.config();

export const config = {
  orgName: (process.env.ORG_NAME || 'Sapiens Campus').trim(),
  botName: (process.env.BOT_NAME || 'Sapiens Assist').trim(),
  taskIdPrefix: (process.env.TASK_ID_PREFIX || 'SC').trim().toUpperCase(),
  taskAssignPermission: ((process.env.TASK_ASSIGN_PERMISSION || 'all').trim().toLowerCase() as
    | 'all'
    | 'managers_only'),
  commandPrefix: (process.env.COMMAND_PREFIX || '!ai').trim().toLowerCase(),
  wakeWords: (process.env.WAKE_WORDS || 'sapiens,assist,sapiensassist')
    .split(',')
    .map(w => w.trim().toLowerCase().replace(/[\r\n\t]/g, ''))
    .filter(Boolean),
  respondOnTag: process.env.RESPOND_ON_TAG !== 'false',
  pairingPhoneNumber: process.env.PAIRING_PHONE_NUMBER?.replace(/[^0-9]/g, '') || '',
  defaultTimezone: (process.env.DEFAULT_TIMEZONE || 'Asia/Kolkata').trim(),
  adminNumbers: (process.env.ADMIN_NUMBERS || process.env.ADMIN_PHONE || '')
    .split(',')
    .map(n => n.replace(/[^0-9]/g, ''))
    .filter(Boolean),
  ownerEmail: (process.env.OWNER_EMAIL || '').trim(),

  // WAHA
  wahaBaseUrl: (process.env.WAHA_BASE_URL || 'http://127.0.0.1:3000').trim().replace(/\/$/, ''),
  wahaApiKey: (process.env.WAHA_API_KEY || 'sapiens-waha-key').trim(),
  wahaSession: (process.env.WAHA_SESSION || 'default').trim(),
  wahaWebhookSecret: (process.env.WAHA_WEBHOOK_SECRET || 'sapiens-waha').trim(),
  // Railway/cloud: always 0.0.0.0 so WAHA can POST webhooks (127.0.0.1 is unreachable)
  webhookHost: (
    process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_PUBLIC_DOMAIN || process.env.PORT
      ? '0.0.0.0'
      : (process.env.WEBHOOK_HOST || '127.0.0.1')
  ).trim(),
  webhookPort: parseInt(process.env.PORT || process.env.WEBHOOK_PORT || '3100', 10),

  googleSheetsSpreadsheetId: (process.env.GOOGLE_SHEETS_SPREADSHEET_ID || '').trim(),
  googleServiceAccountKeyFile: (process.env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE || '').trim(),
  googleServiceAccountEmail: (process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL || '').trim(),
  googlePrivateKey: (process.env.GOOGLE_PRIVATE_KEY || '').trim(),

  notionToken: (process.env.NOTION_TOKEN || process.env.NOTION_API_KEY || '').trim(),
  notionDatabaseId: (process.env.NOTION_DATABASE_ID || '').trim().replace(/-/g, ''),

  taskGroupNames: (process.env.TASK_GROUP_NAMES || 'CoreSapiens')
    .split(',')
    .map(n => n.trim())
    .filter(Boolean),

  managementReportChatId: (process.env.MANAGEMENT_REPORT_CHAT_ID || '').trim(),
  dailyReminderCron: (process.env.DAILY_REMINDER_CRON || '30 9 * * *').trim(),
  dailyReportCron: (process.env.DAILY_REPORT_CRON || '30 18 * * *').trim(),
  weeklyReportCron: (process.env.WEEKLY_REPORT_CRON || '0 18 * * 5').trim()
};

import { config } from './config/index.js';
import { wahaClient } from './client/wahaClient.js';
import { startWahaWebhookServer } from './webhook/wahaWebhook.js';
import { messageHandler } from './handlers/messageHandler.js';
import { taskSchedulerService } from './services/taskSchedulerService.js';
import { notionService } from './services/notionService.js';
import { botSettings } from './config/settings.js';
import { logger } from './utils/logger.js';

async function autoApproveTaskGroups(): Promise<void> {
  try {
    const groups = await wahaClient.groupFetchAllParticipating();
    const matched = botSettings.syncApprovedGroupsFromWhatsApp(groups);
    if (matched.length) {
      logger.info({ matched }, `Approved task groups (mode=${botSettings.taskGroupMode})`);
      console.log(`✅ Task tagging limited to: ${matched.join(', ')}`);
    } else {
      console.log(
        `⚠️ No group matched ${config.taskGroupNames.join('/')} (WAHA groups list often fails on WEBJS CORE).`
      );
      console.log(`   In CoreSapiens send any !task … — that auto-approves the group.`);
    }
  } catch (err: any) {
    logger.warn({ err: err?.message || err }, 'Could not auto-approve task groups');
  }
}

async function main() {
  console.log(`
  ╔═══════════════════════════════════════════╗
  ║     🎓 SAPIENS CAMPUS — TASK BOT          ║
  ║      WAHA webhooks · Notion tasks         ║
  ╚═══════════════════════════════════════════╝
  `);

  logger.info(`Starting ${config.botName} for ${config.orgName}...`);

  startWahaWebhookServer();
  messageHandler.beginSession();

  try {
    await wahaClient.connect();
    wahaClient.beginSession();
    taskSchedulerService.init(() => (wahaClient.isReady() ? wahaClient : null));
    // Don't await groups on boot — WEBJS getGroups can hang ~3min and collide with session restarts.
    // Owner !task in CoreSapiens still auto-approves.
    void autoApproveTaskGroups();

    const status = await wahaClient.getSessionStatus();
    console.log('\n=============================================');
    console.log(`🎓 Bot: ${config.botName} — ${config.orgName}`);
    console.log(`📱 WAHA session: ${config.wahaSession} (${status})`);
    console.log(`📞 Phone: ${wahaClient.getUserPhone() || '(scan QR in WAHA dashboard http://localhost:3000)'}`);
    console.log(`📌 Tasks in: ${config.taskGroupNames.join(', ')} + Message Yourself`);
    console.log(`🗂️ Notion: ${notionService.isEnabled() ? 'ON → HQ Tasks' : 'OFF (set NOTION_TOKEN)'}`);
    console.log(`🔗 Webhook port: ${config.webhookPort}`);
    console.log('=============================================\n');
    notionService.warnIfDisabled();

    if (botSettings.taskGroups.length === 0) {
      console.log('👉 In *CoreSapiens*, send any !task … (auto-approves that group)');
      console.log('   Message Yourself also works for assigns → Notion\n');
    }

    if (String(status).toUpperCase() !== 'WORKING') {
      console.log(
        `👉 Open WAHA dashboard (${config.wahaBaseUrl.replace(/\/$/, '')}/dashboard) — start session "${config.wahaSession}" and scan QR.\n`
      );
    }
  } catch (err: any) {
    logger.error(
      { err: err?.message || err },
      'WAHA not reachable yet — start Docker: docker compose up -d'
    );
    console.log('\n👉 Run: docker compose up -d');
    console.log('   Then open http://localhost:3000 and scan QR');
    console.log('   Webhook server is already listening; reconnect happens on next message/session.status\n');
  }
}

process.on('SIGINT', () => {
  logger.info('Shutting down Sapiens Campus task bot...');
  process.exit(0);
});

process.on('SIGTERM', () => {
  logger.info('Shutting down Sapiens Campus task bot...');
  process.exit(0);
});

main();

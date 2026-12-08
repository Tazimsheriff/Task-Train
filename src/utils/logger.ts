import pino from 'pino';

const isMcpProcess =
  process.env.MCP_MODE === '1' || process.argv.some(arg => arg.includes('sapiensTaskMcp'));

export const logger = pino({
  level: isMcpProcess ? 'silent' : (process.env.LOG_LEVEL || 'info'),
  transport: isMcpProcess
    ? undefined
    : {
        target: 'pino-pretty',
        options: {
          colorize: true,
          ignore: 'pid,hostname',
          translateTime: 'SYS:yyyy-mm-dd HH:MM:ss'
        }
      }
});

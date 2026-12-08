// Force silent logging on stdout so stdio remains pure JSON-RPC 2.0 for MCP clients (Claude Desktop / Cursor)
process.env.MCP_MODE = '1';

import readline from 'readline';
import { config } from '../config/index.js';
import { db, TaskPriority, TaskStatus } from '../services/db.js';
import { taskService } from '../services/taskService.js';
import { sheetsService } from '../services/sheetsService.js';
import { notionService } from '../services/notionService.js';

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: any;
}

const TOOLS = [
  {
    name: 'list_tasks',
    description: `List ${config.orgName} WhatsApp tasks with optional filters (status, assignee, department, overdueOnly).`,
    inputSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['To Do', 'In Progress', 'Blocked', 'Completed', 'Cancelled'],
          description: 'Filter by task status'
        },
        excludeCompleted: {
          type: 'boolean',
          description: 'Exclude Completed and Cancelled tasks'
        },
        assignee: {
          type: 'string',
          description: 'Filter by assignee name or phone number'
        },
        department: {
          type: 'string',
          description: 'Filter by department name'
        },
        overdueOnly: {
          type: 'boolean',
          description: 'Return only overdue tasks'
        }
      }
    }
  },
  {
    name: 'get_campus_task_report',
    description: `Generate a daily or weekly management report for ${config.orgName} tasks (completed, in progress, blocked, overdue, department breakdown).`,
    inputSchema: {
      type: 'object',
      properties: {
        period: {
          type: 'string',
          enum: ['daily', 'weekly'],
          description: 'Report window (daily or weekly)'
        }
      }
    }
  },
  {
    name: 'create_task',
    description: `Create a new ${config.orgName} task in the central database (and sync to Google Sheets if configured).`,
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Concise task title' },
        description: { type: 'string', description: 'Task details and expected deliverable' },
        assignedBy: { type: 'string', description: 'Name of person assigning the task' },
        assignedTo: { type: 'string', description: 'Name or @phone of assignee' },
        deadlineIso: { type: 'string', description: 'Deadline ISO timestamp e.g. 2026-12-09T18:00:00+05:30' },
        priority: { type: 'string', enum: ['Low', 'Medium', 'High', 'Urgent'] }
      },
      required: ['title', 'description', 'assignedBy', 'assignedTo', 'priority']
    }
  },
  {
    name: 'update_task_status',
    description: `Update status, blocker reason, or completion proof of an existing ${config.orgName} task (e.g. ${config.taskIdPrefix}-101).`,
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: `Task ID e.g. ${config.taskIdPrefix}-101` },
        status: { type: 'string', enum: ['To Do', 'In Progress', 'Blocked', 'Completed', 'Cancelled'] },
        note: { type: 'string', description: 'Optional completion proof or blocker reason' }
      },
      required: ['taskId', 'status']
    }
  },
  {
    name: 'list_team_directory',
    description: `List all active ${config.orgName} team members, departments, roles, and permissions.`,
    inputSchema: {
      type: 'object',
      properties: {}
    }
  }
];

function sendResponse(id: string | number | null | undefined, result: any) {
  if (id === undefined) return;
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}

function sendError(id: string | number | null | undefined, code: number, message: string) {
  if (id === undefined) return;
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n');
}

async function handleRpc(req: JsonRpcRequest) {
  const { id, method, params } = req;

  if (method === 'initialize') {
    sendResponse(id, {
      protocolVersion: '2024-11-05',
      capabilities: {
        tools: {}
      },
      serverInfo: {
        name: 'sapiens-campus-whatsapp-tasks',
        version: '1.0.0'
      }
    });
    return;
  }

  if (method === 'notifications/initialized') {
    return;
  }

  if (method === 'ping') {
    sendResponse(id, {});
    return;
  }

  if (method === 'tools/list') {
    sendResponse(id, { tools: TOOLS });
    return;
  }

  if (method === 'tools/call') {
    db.reload();
    const name = params?.name;
    const args = params?.arguments || {};

    try {
      if (name === 'list_tasks') {
        const tasks = db.getTasks({
          statuses: args.status ? [args.status as TaskStatus] : undefined,
          excludeCompleted: Boolean(args.excludeCompleted),
          assigneeQueryOrJid: args.assignee,
          department: args.department,
          overdueOnly: Boolean(args.overdueOnly)
        });
        sendResponse(id, {
          content: [{ type: 'text', text: JSON.stringify(tasks, null, 2) }]
        });
        return;
      }

      if (name === 'get_campus_task_report') {
        const period = args.period === 'weekly' ? 'weekly' : 'daily';
        const report = taskService.buildManagementReport(period);
        sendResponse(id, {
          content: [{ type: 'text', text: report }]
        });
        return;
      }

      if (name === 'list_team_directory') {
        const team = db.getTeamMembers(true);
        sendResponse(id, {
          content: [{ type: 'text', text: JSON.stringify(team, null, 2) }]
        });
        return;
      }

      if (name === 'create_task') {
        const member = db.findSingleTeamMember(args.assignedTo);
        if (!member || !member.active || !member.taskEnabled) {
          sendResponse(id, {
            isError: true,
            content: [{
              type: 'text',
              text: `"${args.assignedTo}" is not an enabled task enabler (Sapiens Core/Crew). Use list_team_directory to see who can receive tasks.`
            }]
          });
          return;
        }
        let deadlineEpoch: number | undefined;
        let deadlineStr = 'Not specified';
        if (args.deadlineIso) {
          const d = new Date(args.deadlineIso);
          if (!isNaN(d.getTime())) {
            deadlineEpoch = d.getTime();
            deadlineStr = d.toLocaleString('en-IN', { timeZone: config.defaultTimezone });
          }
        }
        const created = db.createTask({
          title: args.title,
          description: args.description,
          assignedBy: args.assignedBy,
          assignedByJid: '',
          assignedTo: member ? member.name : args.assignedTo,
          assignedToJid: member ? member.jid : '',
          department: member?.department || 'General',
          priority: (args.priority as TaskPriority) || 'Medium',
          deadlineIso: args.deadlineIso,
          deadlineStr,
          deadlineEpoch,
          sourceChatId: 'mcp',
          sourceGroupName: 'MCP Dashboard',
          originalMessageId: `mcp-${Date.now()}`,
          via: 'mcp'
        });
        await sheetsService.syncAll().catch(() => {});
        await notionService.sync(created.id).catch(() => {});
        sendResponse(id, {
          content: [{ type: 'text', text: JSON.stringify(created, null, 2) }]
        });
        return;
      }

      if (name === 'update_task_status') {
        const patch: any = { status: args.status as TaskStatus };
        if (args.status === 'In Progress' || args.status === 'Completed') {
          patch.acknowledged = true;
        }
        if (args.status === 'Blocked' && args.note) {
          patch.blockerReason = args.note;
        }
        if (args.status === 'Completed' && args.note) {
          patch.completionProof = args.note;
        }
        const updated = db.updateTask(args.taskId, patch, { actor: 'MCP', via: 'mcp' });
        if (!updated) {
          sendResponse(id, {
            isError: true,
            content: [{ type: 'text', text: `Task ${args.taskId} not found.` }]
          });
          return;
        }
        await sheetsService.syncAll().catch(() => {});
        await notionService.sync(updated.id).catch(() => {});
        sendResponse(id, {
          content: [{ type: 'text', text: JSON.stringify(updated, null, 2) }]
        });
        return;
      }

      sendError(id, -32601, `Unknown tool: ${name}`);
    } catch (err: any) {
      sendResponse(id, {
        isError: true,
        content: [{ type: 'text', text: `Error: ${err?.message || err}` }]
      });
    }
    return;
  }

  sendError(id, -32601, `Method not found: ${method}`);
}

const rl = readline.createInterface({
  input: process.stdin,
  terminal: false
});

rl.on('line', line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const parsed = JSON.parse(trimmed) as JsonRpcRequest;
    handleRpc(parsed).catch(err => {
      sendError(parsed.id, -32603, err?.message || 'Internal error');
    });
  } catch {
    // Ignore malformed lines
  }
});

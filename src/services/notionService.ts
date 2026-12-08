import { config } from '../config/index.js';
import { CampusTask, db, TaskStatus } from './db.js';
import { logger } from '../utils/logger.js';

const NOTION_VERSION = '2022-06-28';

/** Sapiens Campus’s Space — people in HQ Tasks Assignee column */
const WORKSPACE_PEOPLE: Array<{ id: string; names: string[]; emails: string[] }> = [
  {
    id: '2bbd872b-594c-815e-9a50-00020d69ec04',
    names: ['tazim sheriff.r', 'tazim sheriff', 'tazim', 'sapiens'],
    emails: ['tazimsheriffr@gmail.com']
  },
  {
    id: '21bd872b-594c-817b-8c3c-0002ad07307d',
    names: ['prince k', 'prince', 'karthi prince'],
    emails: ['karthiprince2006@gmail.com']
  },
  {
    id: '21ad872b-594c-81ba-842b-0002a64a195b',
    names: ['mukeshwar raudra', 'mukeshwar', 'raudira'],
    emails: ['mukeshwarraudra369@gmail.com']
  },
  {
    id: '3c5d872b-594c-81f1-bbf0-0002a2e86259',
    names: ['harsha vardhini.r', 'harsha vardhini', 'harsha'],
    emails: ['vardhinirh@gmail.com']
  },
  {
    id: '400d872b-594c-81b3-a15f-0002aed6fa82',
    names: ['priya darshni', 'priya'],
    emails: ['priyupriya1110@gmail.com']
  },
  {
    id: '400d872b-594c-81b5-a01d-0002834ab887',
    names: ['giriprasad', 'giri prasad', 'giri'],
    emails: ['giriprasad1104@gmail.com']
  },
  {
    id: 'd9b2f318-4175-46b0-b165-7304571b4475',
    names: ['thiyaga b', 'thiyaga'],
    emails: ['btrinfy@gmail.com']
  },
  {
    id: '3fed872b-594c-813f-bf61-00027c6fb05d',
    names: ['sapiens campus'],
    emails: ['sapienscampus@gmail.com']
  }
];

interface NotionSchema {
  titleProp: string;
  statusProp?: { name: string; type: 'status' | 'select'; options: string[] };
  dueProp?: string;
  assigneePersonProp?: string;
}

/**
 * Syncs WhatsApp tasks → Notion HQ / Tasks
 * Columns: Name · Status · Assignee · Due date
 */
export class NotionService {
  private syncTimer: NodeJS.Timeout | null = null;
  private schema: NotionSchema | null = null;
  private schemaLoadedAt = 0;
  private warnedMissingToken = false;
  private liveUsers: Array<{ id: string; name: string; email?: string }> = [];

  public isEnabled(): boolean {
    return Boolean(config.notionToken && config.notionDatabaseId);
  }

  public warnIfDisabled(): void {
    if (this.isEnabled() || this.warnedMissingToken) return;
    this.warnedMissingToken = true;
    logger.warn(
      'Notion sync is OFF — set NOTION_TOKEN in .env (Notion → Settings → Connections → your integration secret), and share HQ → Tasks with that integration.'
    );
    console.log(
      '\n⚠️  Notion Tasks sync OFF\n' +
        '   1. Open Notion → Settings → Connections → develop/create an integration (e.g. Task Tracker)\n' +
        '   2. Copy the Internal Integration Secret into .env as NOTION_TOKEN=secret_...\n' +
        '   3. Open HQ → Tasks → ••• → Connections → connect that integration\n' +
        `   4. NOTION_DATABASE_ID is already set (${config.notionDatabaseId || 'missing'})\n`
    );
  }

  public scheduleSync(taskId?: string): void {
    if (!this.isEnabled()) {
      this.warnIfDisabled();
      return;
    }
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.syncTimer = setTimeout(() => {
      this.sync(taskId).catch(err => {
        logger.error({ err: err?.message || err }, 'Background Notion sync error');
      });
    }, 800);
  }

  /** Awaited sync — returns Notion page URL when successful */
  public async syncNow(taskId: string): Promise<{ ok: boolean; url?: string; error?: string }> {
    if (!this.isEnabled()) {
      this.warnIfDisabled();
      return { ok: false, error: 'NOTION_TOKEN missing' };
    }
    try {
      await this.ensureSchema();
      if (!this.schema) return { ok: false, error: 'Could not read Notion Tasks schema' };

      const task = db.getTaskById(taskId);
      if (!task) return { ok: false, error: 'Task not found' };

      if (task.notionPageId) {
        await this.updatePage(task);
        return { ok: true, url: `https://www.notion.so/${task.notionPageId.replace(/-/g, '')}` };
      }

      const pageId = await this.createPage(task);
      if (!pageId) return { ok: false, error: 'Notion create returned no id' };
      db.updateTask(task.id, { notionPageId: pageId } as Partial<CampusTask>);
      return { ok: true, url: `https://www.notion.so/${pageId.replace(/-/g, '')}` };
    } catch (err: any) {
      logger.warn({ err: err?.message || err, taskId }, 'Notion syncNow failed');
      return { ok: false, error: err?.message || 'Notion error' };
    }
  }

  public async sync(taskId?: string): Promise<void> {
    if (!this.isEnabled()) return;
    await this.ensureSchema();
    if (!this.schema) return;

    const tasks = taskId
      ? ([db.getTaskById(taskId)].filter(Boolean) as CampusTask[])
      : db.getTasks();
    for (const task of tasks) {
      try {
        if (task.notionPageId) {
          await this.updatePage(task);
        } else {
          const pageId = await this.createPage(task);
          if (pageId) db.updateTask(task.id, { notionPageId: pageId } as Partial<CampusTask>);
        }
      } catch (err: any) {
        logger.warn({ err: err?.message || err, taskId: task.id }, 'Notion sync failed for task');
      }
    }
  }

  private dbId(): string {
    const raw = config.notionDatabaseId;
    if (raw.length === 32) {
      return `${raw.slice(0, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}-${raw.slice(16, 20)}-${raw.slice(20)}`;
    }
    return raw;
  }

  private async notionFetch(path: string, init?: RequestInit): Promise<any> {
    const res = await fetch(`https://api.notion.com/v1${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${config.notionToken}`,
        'Notion-Version': NOTION_VERSION,
        'Content-Type': 'application/json',
        ...(init?.headers || {})
      }
    });
    const body: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(body?.message || `Notion API ${res.status}`);
    }
    return body;
  }

  private async ensureSchema(): Promise<void> {
    if (this.schema && Date.now() - this.schemaLoadedAt < 10 * 60 * 1000) return;

    const dbMeta = await this.notionFetch(`/databases/${this.dbId()}`);
    const props: Record<string, any> = dbMeta.properties || {};
    const entries = Object.entries(props) as Array<[string, any]>;

    const titleProp =
      entries.find(([n, p]) => p.type === 'title' && /^name$/i.test(n))?.[0] ||
      entries.find(([, p]) => p.type === 'title')?.[0];
    if (!titleProp) {
      logger.warn('Notion database has no Name/title property — sync disabled');
      this.schema = null;
      return;
    }

    const statusEntry =
      entries.find(([n, p]) => (p.type === 'status' || p.type === 'select') && /^status$/i.test(n)) ||
      entries.find(([n, p]) => p.type === 'status' || p.type === 'select');

    const dueProp =
      entries.find(([n, p]) => p.type === 'date' && /^due date$/i.test(n))?.[0] ||
      entries.find(([n, p]) => p.type === 'date' && /due|deadline/i.test(n))?.[0] ||
      entries.find(([, p]) => p.type === 'date')?.[0];

    const assigneePersonProp =
      entries.find(([n, p]) => p.type === 'people' && /^assignee$/i.test(n))?.[0] ||
      entries.find(([n, p]) => p.type === 'people')?.[0];

    const statusOptions: string[] = [];
    if (statusEntry?.[1].type === 'status') {
      for (const o of statusEntry[1].status?.options || []) if (o.name) statusOptions.push(o.name);
      for (const g of statusEntry[1].status?.groups || []) {
        for (const o of g.options || []) if (o.name) statusOptions.push(o.name);
      }
    } else if (statusEntry?.[1].type === 'select') {
      for (const o of statusEntry[1].select?.options || []) if (o.name) statusOptions.push(o.name);
    }

    this.schema = {
      titleProp,
      statusProp: statusEntry
        ? {
            name: statusEntry[0],
            type: statusEntry[1].type as 'status' | 'select',
            options: [...new Set(statusOptions)]
          }
        : undefined,
      dueProp,
      assigneePersonProp
    };
    this.schemaLoadedAt = Date.now();

    try {
      const users = await this.notionFetch('/users?page_size=100');
      this.liveUsers = (users.results || [])
        .filter((u: any) => u.type === 'person')
        .map((u: any) => ({
          id: u.id,
          name: (u.name || '').trim(),
          email: u.person?.email?.toLowerCase()
        }));
    } catch {
      this.liveUsers = [];
    }

    logger.info(
      {
        titleProp,
        status: statusEntry?.[0],
        due: dueProp,
        assignee: assigneePersonProp,
        people: this.liveUsers.length
      },
      'Notion Tasks schema loaded (Name / Status / Assignee / Due date)'
    );
  }

  private mapStatus(status: TaskStatus): string {
    // HQ Tasks options: Not started · In progress · Done
    switch (status) {
      case 'Completed':
        return 'Done';
      case 'In Progress':
      case 'Blocked':
        return 'In progress';
      case 'Cancelled':
        return 'Done';
      case 'To Do':
      default:
        return 'Not started';
    }
  }

  private normalizeName(s: string): string {
    return s
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  private resolveAssigneeUserId(task: CampusTask): string | null {
    const member = db.findSingleTeamMember(task.assignedToJid) || db.findMemberAny(task.assignedTo);
    const email = member?.email?.toLowerCase();
    const name = this.normalizeName(task.assignedTo || '');

    if (email) {
      const live = this.liveUsers.find(u => u.email === email);
      if (live) return live.id;
      const known = WORKSPACE_PEOPLE.find(p => p.emails.includes(email));
      if (known) return known.id;
    }

    for (const u of this.liveUsers) {
      const un = this.normalizeName(u.name);
      if (!un || !name) continue;
      if (un === name || un.includes(name) || name.includes(un)) return u.id;
      const first = name.split(' ')[0];
      if (first.length >= 3 && un.includes(first)) return u.id;
    }

    for (const p of WORKSPACE_PEOPLE) {
      if (email && p.emails.includes(email)) return p.id;
      if (p.names.some(n => n === name || name.includes(n) || n.includes(name))) return p.id;
      const first = name.split(' ')[0];
      if (first.length >= 3 && p.names.some(n => n.includes(first) || first.includes(n.split(' ')[0]))) {
        return p.id;
      }
    }
    return null;
  }

  private dueDateStart(task: CampusTask): string | null {
    if (task.deadlineEpoch && Number.isFinite(task.deadlineEpoch)) {
      return new Date(task.deadlineEpoch).toLocaleDateString('en-CA', {
        timeZone: config.defaultTimezone
      });
    }
    if (task.deadlineIso) {
      const d = new Date(task.deadlineIso);
      if (!isNaN(d.getTime())) {
        return d.toLocaleDateString('en-CA', { timeZone: config.defaultTimezone });
      }
    }
    return null;
  }

  private buildProperties(task: CampusTask): Record<string, any> {
    const s = this.schema!;
    const title = `${task.id} · ${task.title}`.slice(0, 2000);

    const props: Record<string, any> = {
      [s.titleProp]: {
        title: [{ type: 'text', text: { content: title } }]
      }
    };

    if (s.statusProp) {
      const mapped = this.mapStatus(task.status);
      const allowed = s.statusProp.options;
      const name =
        allowed.find(o => o.toLowerCase() === mapped.toLowerCase()) ||
        allowed.find(o => o.toLowerCase().includes(mapped.toLowerCase().split(' ')[0])) ||
        mapped;
      props[s.statusProp.name] =
        s.statusProp.type === 'status' ? { status: { name } } : { select: { name } };
    }

    if (s.dueProp) {
      const start = this.dueDateStart(task);
      if (start) props[s.dueProp] = { date: { start } };
    }

    if (s.assigneePersonProp) {
      const userId = this.resolveAssigneeUserId(task);
      if (userId) {
        props[s.assigneePersonProp] = { people: [{ id: userId }] };
      }
    }

    return props;
  }

  private pageChildren(task: CampusTask): any[] {
    const lines = [
      `WhatsApp task **${task.id}**`,
      task.description || task.title,
      `Assigned by: ${task.assignedBy}`,
      `Assigned to: ${task.assignedTo}`,
      `Priority: ${task.priority}`,
      `Deadline: ${task.deadlineStr}`,
      `Source: ${task.sourceGroupName || 'WhatsApp'}`,
      task.blockerReason ? `Blocked: ${task.blockerReason}` : '',
      task.completionProof ? `Done: ${task.completionProof}` : ''
    ].filter(Boolean);

    return [
      {
        object: 'block',
        type: 'paragraph',
        paragraph: {
          rich_text: [{ type: 'text', text: { content: lines.join('\n').slice(0, 1900) } }]
        }
      }
    ];
  }

  private async createPage(task: CampusTask): Promise<string | null> {
    const created = await this.notionFetch('/pages', {
      method: 'POST',
      body: JSON.stringify({
        parent: { database_id: this.dbId() },
        properties: this.buildProperties(task),
        children: this.pageChildren(task)
      })
    });
    logger.info({ taskId: task.id, pageId: created.id }, 'Notion task created');
    return created.id || null;
  }

  private async updatePage(task: CampusTask): Promise<void> {
    await this.notionFetch(`/pages/${task.notionPageId}`, {
      method: 'PATCH',
      body: JSON.stringify({ properties: this.buildProperties(task) })
    });
  }
}

export const notionService = new NotionService();

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentStatus, Provider, SourceInfo } from '../../shared/types';
import { log, errMsg } from '../log';
import type { Office } from '../model/office';
import type { AgentSource } from './source';

interface AtlasBotTask {
  threadId?: string;
  title?: string;
  cwd?: string;
  updatedAt?: number;
  askedAt?: number;
}

interface AtlasBotEntry {
  id: string;
  threadId?: string;
  name?: string;
  title?: string;
  section?: string;
  cwd?: string;
  createdAt?: number;
  tasks?: AtlasBotTask[];
}

interface AtlasGroupEntry {
  id: string;
  threadId?: string;
  name?: string;
  section?: string;
  memberIds?: string[];
}

const POLL_MS = 2_500;
const WORKING_WINDOW_MS = 15_000;

function sanitizeRoomName(name: string): string {
  return name.replace(/[\\/]+/g, ' - ').trim() || 'AtlasCore HQ';
}

export class AtlasBotSource implements AgentSource {
  readonly provider: Provider = 'claude';
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly known = new Map<string, { status: AgentStatus; cwd: string; role: string }>();

  constructor(private readonly opts: { office: Office; dir: string }) {}

  start(): void {
    this.opts.office.beginBoot();
    try {
      this.sync();
    } finally {
      this.opts.office.endBoot();
    }
    this.timer = setInterval(() => this.sync(), POLL_MS);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  sources(): SourceInfo[] {
    return [{ label: 'AtlasBot Live', provider: 'claude', path: this.opts.dir, sessions: this.known.size, ok: true }];
  }

  transcriptPathOf(): undefined {
    return undefined;
  }

  private loadGroups(): Map<string, { roomName: string; threadId?: string }> {
    const botToGroup = new Map<string, { roomName: string; threadId?: string }>();
    const groupsFile = join(this.opts.dir, 'groups.json');
    if (!existsSync(groupsFile)) return botToGroup;
    try {
      const parsed = JSON.parse(readFileSync(groupsFile, 'utf8'));
      const list: AtlasGroupEntry[] = Array.isArray(parsed)
        ? parsed
        : (parsed && Array.isArray(parsed.groups) ? parsed.groups : []);
      for (const g of list) {
        const roomName = sanitizeRoomName(g.name || g.section || 'AtlasCore Team');
        const members = Array.isArray(g.memberIds) ? g.memberIds : [];
        for (const mid of members) {
          if (mid && !botToGroup.has(mid)) {
            botToGroup.set(mid, { roomName, threadId: g.threadId });
          }
        }
      }
    } catch (err) {
      log.warn(`atlasbot groups read error: ${errMsg(err)}`);
    }
    return botToGroup;
  }

  private sync(): void {
    const botsFile = join(this.opts.dir, 'bots.json');
    if (!existsSync(botsFile)) return;
    let bots: AtlasBotEntry[] = [];
    try {
      const parsed = JSON.parse(readFileSync(botsFile, 'utf8'));
      bots = Array.isArray(parsed)
        ? parsed
        : (parsed && Array.isArray(parsed.bots) ? parsed.bots : []);
    } catch (err) {
      log.warn(`atlasbot sync read error: ${errMsg(err)}`);
      return;
    }

    const botToGroup = this.loadGroups();
    const now = Date.now();
    const seen = new Set<string>();

    for (const bot of bots) {
      if (!bot?.id) continue;
      const agentId = `atlasbot:${bot.id}`;
      seen.add(agentId);

      const tasks = Array.isArray(bot.tasks) ? bot.tasks : [];
      const latestTask = tasks.reduce<AtlasBotTask | undefined>((best, cur) => {
        if (!best) return cur;
        return (cur.updatedAt ?? 0) >= (best.updatedAt ?? 0) ? cur : best;
      }, undefined);

      const groupInfo = botToGroup.get(bot.id);
      const sessionId = latestTask?.threadId || bot.threadId || groupInfo?.threadId || bot.id;
      const role = (bot.name || 'AtlasBot').trim();

      let roomName = groupInfo?.roomName;
      if (!roomName) {
        const rawCwd = latestTask?.cwd || bot.cwd || '';
        const wsMatch = rawCwd.match(/\/workspaces\/([^/]+)/);
        if (bot.section) {
          roomName = sanitizeRoomName(bot.section);
        } else if (wsMatch && wsMatch[1]) {
          roomName = sanitizeRoomName(wsMatch[1]);
        } else {
          roomName = 'AtlasCore HQ';
        }
      }
      const cwd = `/atlasbot/${roomName}`;

      let status: AgentStatus = 'idle';
      const candidateThreads = [latestTask?.threadId, bot.threadId, groupInfo?.threadId].filter(
        (t): t is string => Boolean(t),
      );
      for (const tid of candidateThreads) {
        const eventFile = join(this.opts.dir, 'events', `${tid}.ndjson`);
        try {
          if (existsSync(eventFile)) {
            const st = statSync(eventFile);
            if (now - st.mtimeMs <= WORKING_WINDOW_MS) {
              status = 'working';
              break;
            }
          }
        } catch {
          // ignore stat errors
        }
      }
      if (status === 'idle' && latestTask?.askedAt && (!latestTask.updatedAt || latestTask.askedAt > latestTask.updatedAt)) {
        status = 'waiting';
      }

      const prev = this.known.get(agentId);
      if (!prev || prev.cwd !== cwd || prev.role !== role) {
        if (prev) this.opts.office.closeMain(agentId);
        this.opts.office.addMain({
          id: agentId,
          provider: 'claude',
          account: 'AtlasBot',
          sessionId,
          cwd,
          role,
          startedAt: bot.createdAt || now,
          status,
        });
        this.known.set(agentId, { status, cwd, role });
      } else if (prev.status !== status) {
        this.opts.office.setStatus(agentId, status);
        this.known.set(agentId, { status, cwd, role });
      }
    }

    for (const oldId of [...this.known.keys()]) {
      if (!seen.has(oldId)) {
        this.opts.office.closeMain(oldId);
        this.known.delete(oldId);
      }
    }
  }
}

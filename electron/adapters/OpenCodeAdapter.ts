import * as path from 'node:path';
import * as os from 'node:os';
import * as fs from 'node:fs';
import type { AgentAdapter, AgentInstance, AgentStatus, DecisionPayload } from './types.js';
import type { SessionHub } from '../core/SessionHub.js';
import type { TelemetryService } from '../services/TelemetryService.js';

// 日志尾部最新原子事件分类（与时间无关，供状态推导与增量重算共用）
type OpenCodeEvent = 'exiting_loop' | 'stream' | 'shell' | 'error' | 'creating' | 'none';

// 文件签名：仅依赖 stat，未变化时用于零 IO 短路
interface StatusSignature {
  key: string;
  logExists: boolean;
  dbExists: boolean;
  latestMtime: number;
  logStat?: fs.Stats;
}

// 深扫结果缓存：文件未变时据此纯内存重算时间驱动状态
interface ParsedSnapshot {
  latestMtime: number;
  event: OpenCodeEvent;
  detectedModel: string;
  rawSessionId: string;
  directory: string;
  dbMeta: {
    id?: string;
    directory?: string;
    title?: string;
    tokensInput?: number;
    tokensOutput?: number;
    modelId?: string;
  } | null;
}

interface DerivedStatus {
  status: AgentStatus;
  message: string;
  scheduleDamping: boolean;
}

const ACTIVE_WINDOW_MS = 45000;
const STALE_WINDOW_MS = 300000;
const DAMPING_WINDOW_MS = 1500;
const LOG_TAIL_BYTES = 65536;
const SCAN_RETRY_BACKOFF_MS = 1000;

export class OpenCodeAdapter implements AgentAdapter {
  readonly id = 'opencode';
  readonly displayName = 'OpenCode';
  readonly agentType = 'opencode';

  private logPath: string;
  private dbPath: string;
  private watcher: fs.FSWatcher | null = null;
  private sessionHub: SessionHub;
  private telemetryService?: TelemetryService;
  private refreshTimeout: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private dampingTimer: NodeJS.Timeout | null = null;
  private lastRunningStartTime = 0;

  // 增量感知：签名未变时据缓存零 IO 重算，避免空跑 tick 打开 SQLite / 读日志 / 重复推送
  private lastSignature: string | null = null;
  private cachedSnapshot: ParsedSnapshot | null = null;
  private lastEmittedStatus: AgentStatus | null = null;
  private lastEmittedMessage: string | null = null;
  private lastScanErrorAt = 0;

  constructor(sessionHub: SessionHub, telemetryService?: TelemetryService) {
    this.sessionHub = sessionHub;
    this.telemetryService = telemetryService;
    this.logPath = path.join(os.homedir(), '.local', 'share', 'opencode', 'log', 'opencode.log');
    this.dbPath = path.join(os.homedir(), '.local', 'share', 'opencode', 'opencode.db');
  }

  public async init(): Promise<void> {
    // 防重入：重复 init 时先释放旧的监听与定时器，避免句柄/定时器泄漏
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.checkStatus();
    try {
      const shareDir = path.dirname(this.dbPath);
      if (fs.existsSync(shareDir)) {
        this.watcher = fs.watch(shareDir, { recursive: true }, (_, filename) => {
          if (!filename || filename.includes('opencode.log') || filename.includes('opencode.db')) {
            this.debounceCheck();
          }
        });
      }
    } catch (e) {
      console.warn('[OpenCodeAdapter] 文件监听异常:', e);
    }

    // 高频轻量心跳（每 400ms）：解决 Windows 文件系统在本地小模型极速写入时的事件吞噬与延迟
    // 心跳本身不再无条件深扫：签名未变时仅做零 IO 的内存时间阈值重算
    this.heartbeatTimer = setInterval(() => {
      this.pollHeartbeat();
    }, 400);
  }

  public async destroy(): Promise<void> {
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
    if (this.refreshTimeout) {
      clearTimeout(this.refreshTimeout);
      this.refreshTimeout = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.dampingTimer) {
      clearTimeout(this.dampingTimer);
      this.dampingTimer = null;
    }
  }

  private pollHeartbeat(): void {
    try {
      this.checkStatus();
    } catch {}
  }

  private debounceCheck(): void {
    if (this.refreshTimeout) clearTimeout(this.refreshTimeout);
    this.refreshTimeout = setTimeout(() => {
      this.checkStatus();
    }, 30);
  }

  private statOrNull(target: string): fs.Stats | undefined {
    try {
      return fs.statSync(target, { throwIfNoEntry: false });
    } catch {
      return undefined;
    }
  }

  // 仅 stat（含 WAL 与 size 联合判断），一次算完供整条 tick 复用，消除重复 stat
  private computeSignature(): StatusSignature {
    const logStat = this.statOrNull(this.logPath);
    const dbStat = this.statOrNull(this.dbPath);
    const walStat = this.statOrNull(`${this.dbPath}-wal`);
    const shmStat = this.statOrNull(`${this.dbPath}-shm`);

    // 活跃/陈旧阈值只参考数据文件（log/db/-wal）；-shm 仅参与签名变化检测
    let latestMtime = 0;
    if (logStat) latestMtime = Math.max(latestMtime, logStat.mtimeMs);
    if (dbStat) latestMtime = Math.max(latestMtime, dbStat.mtimeMs);
    if (walStat) latestMtime = Math.max(latestMtime, walStat.mtimeMs);

    // size 一并纳入签名：日志截断/轮转（size 变小）也视为 changed；含 WAL / SHM
    const key = [
      logStat ? `L:${logStat.mtimeMs}:${logStat.size}` : 'L:-',
      dbStat ? `D:${dbStat.mtimeMs}:${dbStat.size}` : 'D:-',
      walStat ? `W:${walStat.mtimeMs}:${walStat.size}` : 'W:-',
      shmStat ? `S:${shmStat.mtimeMs}:${shmStat.size}` : 'S:-',
    ].join('|');

    return {
      key,
      logExists: !!logStat,
      dbExists: !!dbStat,
      latestMtime,
      logStat,
    };
  }

  private resolvePid(): number | undefined {
    return this.sessionHub.getAllSessions().find(s => s.agentType === 'opencode' && s.pid)?.pid;
  }

  public checkStatus(): void {
    const signature = this.computeSignature();

    // 日志与库都不存在：清空缓存，安全空跑（不抛错）
    if (!signature.logExists && !signature.dbExists) {
      this.lastSignature = null;
      this.cachedSnapshot = null;
      return;
    }

    // 签名未变：仅做零 IO 的内存时间阈值重算，绝不再开 SQLite / 读日志
    if (signature.key === this.lastSignature) {
      this.handleUnchanged(signature);
      return;
    }

    // 深扫失败后的轻量退避，避免异常时狂开 DatabaseSync
    if (this.lastScanErrorAt && Date.now() - this.lastScanErrorAt < SCAN_RETRY_BACKOFF_MS) {
      return;
    }

    this.deepScan(signature);
  }

  // 文件未变：纯内存重算时间驱动的状态迁移（活跃超时收敛、阻尼结束、陈旧清理）
  private handleUnchanged(signature: StatusSignature): void {
    const now = Date.now();
    const pid = this.resolvePid();
    const isStale = (now - signature.latestMtime) > STALE_WINDOW_MS;

    if (isStale && !pid) {
      this.removeStaleLogSessions();
      this.cachedSnapshot = null;
      this.lastEmittedStatus = null;
      this.lastEmittedMessage = null;
      return;
    }

    const snapshot = this.cachedSnapshot;
    if (!snapshot) return;

    const derived = this.deriveStatus(snapshot.event, snapshot.detectedModel, signature.latestMtime, now);

    // 状态与消息均未变化：真正跳过，不构造实例、不 upsert、不推送
    if (derived.status === this.lastEmittedStatus && derived.message === this.lastEmittedMessage) {
      return;
    }

    const instance = this.buildInstance(snapshot, derived, pid, signature.latestMtime);

    // 会话已被外部回收时不在纯时间迁移中复活，等文件真实变化再重建
    const stillPresent = this.sessionHub.getAllSessions().some(
      s => s.id === instance.id || s.sessionId === instance.sessionId
    );
    if (!stillPresent) return;

    this.publish(instance, derived);
  }

  private deepScan(signature: StatusSignature): void {
    const now = Date.now();
    try {
      const pid = this.resolvePid();
      const isStale = (now - signature.latestMtime) > STALE_WINDOW_MS;

      if (isStale && !pid) {
        this.removeStaleLogSessions();
        this.lastSignature = signature.key;
        this.cachedSnapshot = null;
        this.lastEmittedStatus = null;
        this.lastEmittedMessage = null;
        this.lastScanErrorAt = 0;
        return;
      }

      // 1. 读取 SQLite 权威元数据（库不存在或读取失败均不影响后续日志检测）
      //    dbReadFailed 仅对「可重试」的打开/查询异常置位（如 SQLITE_BUSY）；
      //    node:sqlite 在 ESM 下不可用属永久降级，不计为可重试失败。
      let dbMeta: ParsedSnapshot['dbMeta'] = null;
      let dbReadFailed = false;
      if (signature.dbExists) {
        let DatabaseSync: any = null;
        try {
          ({ DatabaseSync } = require('node:sqlite'));
        } catch {
          DatabaseSync = null;
        }
        if (DatabaseSync) {
          let db: any = null;
          try {
            db = new DatabaseSync(this.dbPath, { open: true, readOnly: true });
            const row: any = db.prepare('SELECT id, directory, title, model, tokens_input, tokens_output, time_updated FROM session ORDER BY time_updated DESC LIMIT 1').get();
            if (row) {
              let modelId = 'qwen';
              try {
                if (row.model) {
                  const parsedModel = typeof row.model === 'string' ? JSON.parse(row.model) : row.model;
                  modelId = parsedModel.id || parsedModel.name || modelId;
                }
              } catch {}
              dbMeta = {
                id: row.id,
                directory: row.directory,
                title: row.title,
                tokensInput: row.tokens_input || 0,
                tokensOutput: row.tokens_output || 0,
                modelId,
              };
            }
          } catch {
            dbReadFailed = true;
          } finally {
            if (db) {
              try { db.close(); } catch {}
            }
          }
        }
      }

      // 2. 倒序流式解析日志尾部，提取最新原子事件与元数据（fd 必在 finally 关闭）
      let rawSessionId = dbMeta?.id || '';
      let directory = dbMeta?.directory || '';
      let detectedModel = dbMeta?.modelId || '';
      let event: OpenCodeEvent = 'none';

      const logStat = signature.logStat;
      if (logStat && logStat.size > 0) {
        const bufferSize = Math.min(logStat.size, LOG_TAIL_BYTES);
        const buffer = Buffer.alloc(bufferSize);
        const fd = fs.openSync(this.logPath, 'r');
        try {
          fs.readSync(fd, buffer, 0, bufferSize, Math.max(0, logStat.size - bufferSize));
        } finally {
          fs.closeSync(fd);
        }

        const lines = buffer.toString('utf-8').split(/\r?\n/).filter(l => l.trim().length > 0);

        // 自底向上倒序扫描最后发生的关键事件
        for (let i = lines.length - 1; i >= 0; i--) {
          const line = lines[i];

          // 补充元数据
          if (!rawSessionId) {
            const sidMatch = line.match(/session\.id=([a-zA-Z0-9_-]+)/) || line.match(/id=(ses_[a-zA-Z0-9_-]+)/);
            if (sidMatch) rawSessionId = sidMatch[1];
          }
          if (!directory) {
            const dirMatch = line.match(/directory="([^"]+)"/);
            if (dirMatch) directory = dirMatch[1];
          }
          if (!detectedModel) {
            const modelMatch = line.match(/model\.id=([a-zA-Z0-9_:.-]+)/) || line.match(/modelID=([a-zA-Z0-9_:.-]+)/);
            if (modelMatch) detectedModel = modelMatch[1];
          }

          if (event !== 'none') continue;

          if (line.includes('message="exiting loop"')) {
            event = 'exiting_loop';
          } else if (
            line.includes('message=stream') ||
            line.includes('message="stream"') ||
            line.includes('message=process')
          ) {
            event = 'stream';
          } else if (line.includes('message="shell tool using shell"') || line.includes('tool=bash') || line.includes('tool="bash"')) {
            event = 'shell';
          } else if (
            line.includes('level=ERROR') &&
            (line.includes('stream error') || line.includes('AI_APICallError') || line.includes('ConnectEx failed'))
          ) {
            event = 'error';
          } else if (line.includes('message="creating instance"') || line.includes('message=bootstrapping')) {
            event = 'creating';
          }
        }
      }

      const isRecentlyActive = (now - signature.latestMtime) < ACTIVE_WINDOW_MS;

      // 流式进行中：刷新运行起点并取消阻尼计时（保持既有视觉反馈语义）
      if (event === 'stream' && isRecentlyActive) {
        if (this.lastRunningStartTime === 0 || now - this.lastRunningStartTime > 30000) {
          this.lastRunningStartTime = now;
        }
        if (this.dampingTimer) {
          clearTimeout(this.dampingTimer);
          this.dampingTimer = null;
        }
      }

      const derived = this.deriveStatus(event, detectedModel, signature.latestMtime, now);
      const snapshot: ParsedSnapshot = {
        latestMtime: signature.latestMtime,
        event,
        detectedModel,
        rawSessionId,
        directory,
        dbMeta,
      };

      // 遥测 Token 消耗上报（仅深扫时进行，避免空跑 tick 重复上报）
      if (this.telemetryService && dbMeta && (dbMeta.tokensInput || dbMeta.tokensOutput)) {
        const displayId = rawSessionId ? `opencode-${rawSessionId.slice(0, 8)}` : 'opencode-main';
        this.telemetryService.recordSessionTokens(
          displayId,
          dbMeta.tokensInput || 0,
          dbMeta.tokensOutput || 0,
          dbMeta.modelId || 'opencode-model'
        );
      }

      const instance = this.buildInstance(snapshot, derived, pid, signature.latestMtime);
      this.publish(instance, derived);

      // 仅当本次深扫（含 db 读取）真正成功才提交签名与缓存；
      // db 读取失败时保留退避，文件签名未变也会在 1s 后重试，不永久吞掉状态。
      if (!dbReadFailed) {
        this.lastSignature = signature.key;
        this.cachedSnapshot = snapshot;
        this.lastScanErrorAt = 0;
      } else {
        this.lastScanErrorAt = Date.now();
      }
    } catch (err) {
      this.lastScanErrorAt = Date.now();
      console.warn('[OpenCodeAdapter] 状态感知异常:', err);
    }
  }

  // 纯函数：根据最新事件与时间戳推导状态，零 IO、零副作用
  private deriveStatus(event: OpenCodeEvent, detectedModel: string, latestMtime: number, now: number): DerivedStatus {
    const isRecentlyActive = (now - latestMtime) < ACTIVE_WINDOW_MS;
    const elapsedSinceRunning = now - this.lastRunningStartTime;

    let status: AgentStatus = 'completed';
    let message = 'OpenCode 终端就绪 (等待输入指令)';
    let scheduleDamping = false;

    switch (event) {
      case 'exiting_loop':
        // 状态阻尼守护：本地极速模型常在 1 秒内完成，短暂维持 running 后再平滑收敛
        if (this.lastRunningStartTime > 0 && elapsedSinceRunning < DAMPING_WINDOW_MS) {
          status = 'running';
          message = `正在进行流式代码生成与推理... (${detectedModel || '本地模型'})`;
          scheduleDamping = true;
        }
        break;
      case 'stream':
        if (isRecentlyActive) {
          status = 'running';
          message = `正在进行流式代码生成与推理... (${detectedModel || '本地模型'})`;
        }
        break;
      case 'shell':
        if (isRecentlyActive) {
          status = 'running';
          message = '正在执行终端命令...';
        }
        break;
      case 'error':
        status = 'error';
        message = '模型调用异常 / API 连接失败';
        break;
      case 'creating':
        if (isRecentlyActive) {
          status = 'running';
          message = '正在初始化工作区环境...';
        }
        break;
    }

    // 非最近活跃会话一律收敛为 completed / idle
    if (!isRecentlyActive) {
      status = 'completed';
      message = 'OpenCode 终端就绪 (等待输入指令)';
    }

    return { status, message, scheduleDamping };
  }

  private buildInstance(snapshot: ParsedSnapshot, derived: DerivedStatus, pid: number | undefined, latestMtime: number): AgentInstance {
    const dirName = snapshot.directory ? path.basename(snapshot.directory.replace(/\\/g, '/')) : '';
    const displayId = snapshot.rawSessionId ? `opencode-${snapshot.rawSessionId.slice(0, 8)}` : 'opencode-main';
    const displayName = dirName ? `OpenCode (${dirName})` : 'OpenCode';

    return {
      id: displayId,
      sessionId: snapshot.rawSessionId || displayId,
      name: displayName,
      agentType: 'opencode',
      status: derived.status,
      lastMessage: derived.message,
      startTime: latestMtime,
      pid,
      cwd: snapshot.directory || undefined,
      source: 'log',
      metrics: snapshot.dbMeta ? {
        inputTokens: snapshot.dbMeta.tokensInput,
        outputTokens: snapshot.dbMeta.tokensOutput,
        totalTokens: (snapshot.dbMeta.tokensInput || 0) + (snapshot.dbMeta.tokensOutput || 0),
      } : undefined,
    };
  }

  private publish(instance: AgentInstance, derived: DerivedStatus): void {
    if (derived.scheduleDamping && !this.dampingTimer) {
      const delay = Math.max(0, DAMPING_WINDOW_MS - (Date.now() - this.lastRunningStartTime));
      this.dampingTimer = setTimeout(() => {
        this.dampingTimer = null;
        this.checkStatus();
      }, delay);
    }
    this.lastEmittedStatus = derived.status;
    this.lastEmittedMessage = derived.message;
    this.sessionHub.upsertSession(instance);
  }

  private removeStaleLogSessions(): void {
    for (const s of this.sessionHub.getAllSessions()) {
      if (s.agentType === 'opencode' && s.source === 'log') {
        this.sessionHub.removeSession(s.id);
      }
    }
  }
}

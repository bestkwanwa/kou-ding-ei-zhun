import type { Tool } from "../tools/types.js";

export type LaneMode = "shared" | "exclusive";

interface Waiter {
  mode: LaneMode;
  grant: () => void;
}

/**
 * 全局工具执行读写锁：parallelizable（只读）工具走 shared 道，其余走 exclusive 道。
 * 父 agent 与所有子 agent 共享同一实例 —— 同一轮内与跨 agent 的 read×write、
 * write×write 均不重叠（修复"write_file 写到一半被 read_file 读走"的窗口）。
 *
 * 判道规则（modeFor）：laneExempt → 不占道；parallelizable → shared；其余 → exclusive。
 * 不变式：parallelizable ⇒ readOnly（当前全部可并行工具均无副作用）。若未来注册
 * "parallelizable 但有副作用"的工具，shared 道的安全性即被击穿 —— 注册时应拒绝。
 *
 * laneExempt 的必要性（防死锁）：spawn 类协调工具若占道，其整个运行期持有锁，
 * 而子 agent 的 exclusive 工具要等锁释放、spawn 又要等子 agent 完成 → 互相等待。
 * spawn 自身不读写 lanes 保护的资源，真正访问资源的子工具各自占道；
 * spawn 的并发度由 SubAgentRegistry 独立把关，与 lanes 正交。
 *
 * 公平性：FIFO 写者优先 —— 队首 shared 时连续授予所有 shared；队首 exclusive 时
 * 独占授予，后续（含新来的 shared）排队，新读不得插到已在等的写前面 → 写不饿死。
 * 排队集合有限（父 ≤50 轮、子 ≤30 轮，每轮工具数有限），每个入队请求必被授予。
 *
 * 粒度权衡（有意选择，勿当缺陷"修复"）：exclusive 道是全局单例 —— write(a) 与
 * write(b) 串行。损失可忽略：单 agent 轮内写本就串行（重构前串行组即 concurrency:1）；
 * 写是毫秒级本地操作；子 agent 延迟大头（LLM/网络工具）在 shared 道不受影响；唯一可
 * 感知的阻塞（长 run_command 挡住写）按文件锁也修不了 —— shell 资源不可知，必须全局
 * 独占，否则读写重叠会从 shell 通道回来。若未来出现多 agent 并发写大文件的真实场景，
 * 升级路径是两级锁：全局 RW 道（读端 = 触碰 fs 的工具，写端 = run_command 等资源不可
 * 知工具）+ Tool 声明 resourceKeys 按路径取键，加锁顺序固定"全局→键"防死锁；注意路径
 * 别名陷阱（macOS APFS 大小写不敏感、symlink —— 同一文件不同字符串键会锁不住）。
 */
export class ToolLanes {
  private activeShared = 0;
  private activeExclusive = false;
  private queue: Waiter[] = [];

  /** 以指定车道执行 fn：先取道、后运行，异常也保证释放 */
  run<T>(mode: LaneMode, fn: () => Promise<T>): Promise<T> {
    return this.acquire(mode).then((release) =>
      fn().then(
        (value) => {
          release();
          return value;
        },
        (error) => {
          release();
          throw error;
        },
      ),
    );
  }

  /** 判道：laneExempt → "none"；parallelizable → "shared"；其余 → "exclusive" */
  modeFor(tool: Tool): LaneMode | "none" {
    if (tool.laneExempt) return "none";
    return tool.parallelizable ? "shared" : "exclusive";
  }

  /** 当前车道占用情况（/agents 展示与测试用） */
  stats(): { activeShared: number; activeExclusive: boolean; queued: number } {
    return {
      activeShared: this.activeShared,
      activeExclusive: this.activeExclusive,
      queued: this.queue.length,
    };
  }

  private acquire(mode: LaneMode): Promise<() => void> {
    if (this.tryGrant(mode)) return Promise.resolve(() => this.releaseOne(mode));
    return new Promise((resolve) => {
      this.queue.push({ mode, grant: () => resolve(() => this.releaseOne(mode)) });
      // 入队后不 pump：能立即授予的情形 tryGrant 已处理，等待释放触发
    });
  }

  /** 立即授予判定。queue 非空时一律排队 —— 这是写者优先的来源 */
  private tryGrant(mode: LaneMode): boolean {
    if (this.queue.length > 0) return false;
    if (mode === "shared") {
      if (this.activeExclusive) return false;
      this.activeShared++;
      return true;
    }
    if (this.activeExclusive || this.activeShared > 0) return false;
    this.activeExclusive = true;
    return true;
  }

  private releaseOne(mode: LaneMode): void {
    if (mode === "shared") this.activeShared--;
    else this.activeExclusive = false;
    this.pump();
  }

  /** 授予队列前缀：连续 shared 全授；遇 exclusive 独占授一个即停 */
  private pump(): void {
    while (this.queue.length > 0) {
      const head = this.queue[0];
      if (head.mode === "shared") {
        if (this.activeExclusive) return;
        this.queue.shift();
        this.activeShared++;
        head.grant();
      } else {
        if (this.activeExclusive || this.activeShared > 0) return;
        this.queue.shift();
        this.activeExclusive = true;
        head.grant();
        return;
      }
    }
  }
}

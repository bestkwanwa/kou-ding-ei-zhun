import chalk from "chalk";
import type { LoopWriter } from "../agent/tool-loop.js";

type ColorFn = typeof chalk.cyan;

/** 并行子 agent 的终端色板（循环取用；主 agent 无前缀不占色） */
const PALETTE: ColorFn[] = [
  chalk.cyan,
  chalk.magenta,
  chalk.greenBright,
  chalk.yellow,
  chalk.blueBright,
  chalk.magentaBright,
];

export function pickColor(index: number): ColorFn {
  return PALETTE[index % PALETTE.length]!;
}

/**
 * 带色板前缀的子 agent writer：并行运行时终端输出交错，靠 `[label]` 前缀区分。
 * 正文走 stderr（主 agent 的 stdout 管道不被污染；子 agent 正文的权威副本
 * 经 spawn 工具结果回传父模型，终端流只给人看）。
 * write() 行缓冲：text-delta 片段不对齐换行，凑满整行才加前缀输出；
 * status() 即时输出（状态行天然整行）；空行是分隔符，跳过不占前缀。
 */
export function createPrefixWriter(colorIndex: number, label: string): LoopWriter {
  const color = pickColor(colorIndex);
  const prefix = color(`[${label}]`);
  let buffer = "";

  const emitLine = (line: string) => {
    process.stderr.write(`${prefix} ${line}\n`);
  };

  return {
    write(text: string) {
      buffer += text;
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) emitLine(line);
    },
    status(text: string) {
      for (const line of text.split("\n")) {
        if (line.trim().length > 0) emitLine(line);
      }
    },
    flush() {
      if (buffer) {
        emitLine(buffer);
        buffer = "";
      }
    },
  };
}

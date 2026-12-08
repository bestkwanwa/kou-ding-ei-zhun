#!/usr/bin/env node

import { program } from "commander";
import chalk from "chalk";
import { runAgentCli } from "./run.js";
import { runInit } from "./init.js";
import { loadConfig, readConfigFile, version } from "@kda/core";
import type { AppConfig } from "@kda/core";

program
  .name("kda")
  .description("A coding agent CLI with multi-model support")
  .version(version);

// 子命令与默认 action 并存：`kda init` 进向导，`kda "fix this"` 仍进 agent
// （注意：字面 prompt "init" 会被此子命令拦截）
// --cwd 复用根 program 的定义：根已定义同名 option 时子命令再定义会丢值（commander 全参数域消费），故从 program.opts() 读
program
  .command("init")
  .description("Create or update .kda/config.json interactively")
  .option("-y, --yes", "Write defaults without prompting")
  .action(async (opts) => {
    try {
      await runInit({ cwd: program.opts().cwd, yes: opts.yes });
    } catch (err) {
      console.error(chalk.red(`Error: ${(err as Error).message}`));
      process.exit(1);
    }
  });

program
  .argument("[prompt]", "The task or question for the agent (optional)")
  .option("-m, --model <model>", "Model to use (e.g. gpt-4o, claude-sonnet-4-20250514)")
  .option("-p, --provider <provider>", "LLM provider: openai | anthropic")
  .option("--cwd <dir>", "Working directory", process.cwd())
  .option("--no-tools", "Disable tool use (chat only mode)")
  .option("-v, --verbose", "Show verbose output including tool calls")
  .option("-c, --continue", "Resume the most recent session")
  .option("-r, --resume <id>", "Resume a specific session by ID")
  .option("-l, --list", "List sessions and pick one interactively")
  .action(async (prompt, opts) => {
    let config: AppConfig | undefined;
    try {
      config = loadConfig({
        provider: opts.provider,
        model: opts.model,
        cwd: opts.cwd,
      });
    } catch (err) {
      // 首次运行自动引导：无 config.json 且任何来源都拿不到 key（loadConfig 因缺 key 失败）。
      // 仅在 TTY 下进引导；脚本/管道环境保持原来的报错路径（交互在管道 stdin 下不可用）。
      // config.json 存在但校验失败的情况不走引导 —— 那是修文件，不是首次运行。
      const firstRun =
        /Missing API key for provider/.test((err as Error).message) &&
        !readConfigFile(opts.cwd).exists &&
        Boolean(process.stdin.isTTY);
      if (firstRun) {
        console.log(chalk.yellow("\n  未检测到任何配置（首次运行）— 进入 init 引导，Ctrl+C 可退出\n"));
        try {
          await runInit({ cwd: opts.cwd, yes: false });
          config = loadConfig({
            provider: opts.provider,
            model: opts.model,
            cwd: opts.cwd,
          });
        } catch (retryErr) {
          console.error(chalk.red(`Error: ${(retryErr as Error).message}`));
          process.exit(1);
        }
      } else {
        // 配置错误（缺 key / config.json 校验失败）：打印原因而非裸堆栈
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    }
    if (!config) process.exit(1);
    await runAgentCli(prompt ?? "", config, {
      toolsEnabled: opts.tools,
      verbose: opts.verbose,
      continueSession: opts.continue,
      resumeId: opts.resume,
      listSessions: opts.list,
    });
  });

program.parse();

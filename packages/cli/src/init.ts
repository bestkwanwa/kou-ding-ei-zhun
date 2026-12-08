import chalk from "chalk";
import * as readline from "node:readline";
import { resolve } from "node:path";
import {
  resolveInitDefaults,
  buildInitDraft,
  writeConfigFile,
  updateDotenvFile,
  configFilePath,
  PROVIDER_DEFAULTS,
  PROVIDER_NAMES,
  type InitAnswers,
  type ProviderName,
} from "@kda/core";

interface AskSpec {
  default?: string;
  /** 返回错误信息则重问；null/undefined 通过 */
  validate?: (value: string) => string | null | undefined;
}

/** 回车取默认值、校验失败重问的单问交互（沿用 pickSessionInteractive 的 readline 先例） */
type Ask = (question: string, spec?: AskSpec) => Promise<string>;

function createAsk(rl: readline.Interface): Ask {
  return async (question, spec = {}) => {
    for (;;) {
      const suffix = spec.default !== undefined ? chalk.gray(` [${spec.default}]`) : "";
      const answer = await new Promise<string>((resolve) => rl.question(`${chalk.cyan(`? ${question}`)}${suffix}: `, resolve));
      const value = answer.trim() || spec.default || "";
      const err = spec.validate?.(value);
      if (err) {
        console.log(chalk.yellow(`  ${err}`));
        continue;
      }
      return value;
    }
  };
}

/** 掩码显示密钥（只露尾 4 位） */
function mask(key: string | null | undefined): string {
  if (!key) return "";
  return `****${key.slice(-4)}`;
}

const isProvider = (v: string): string | null =>
  (PROVIDER_NAMES as readonly string[]).includes(v) ? null : `provider 必须是 ${PROVIDER_NAMES.join(" / ")} 之一`;

const isPort = (v: string): string | null => {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? null : "端口必须是 1-65535 的整数";
};

const isModel = (v: string): string | null => (v.length > 0 ? null : "model 不能为空");

export interface RunInitOptions {
  cwd: string;
  /** 跳过全部提问，按现有文件/env/内置默认直接写盘（CI/冒烟用） */
  yes: boolean;
}

export async function runInit(opts: RunInitOptions): Promise<void> {
  const { defaults, existing, fileExists } = resolveInitDefaults(opts.cwd);
  const path = configFilePath(opts.cwd);
  const envPath = resolve(opts.cwd, ".env");

  console.log("");
  console.log(chalk.bold.cyan("  kda init") + chalk.gray(fileExists ? ` — 更新 ${path}` : ` — 创建 ${path}`));
  console.log(chalk.gray("  密钥一律存 .env，config.json 只放 ${ENV_KEY} 占位符。"));
  console.log(chalk.gray("  高级分节（agent/subagents/cron/tools 等）不在此问，可手改文件。"));
  console.log("");

  let answers: InitAnswers;

  if (opts.yes) {
    answers = {
      provider: defaults.provider,
      model: defaults.model,
      // 留空：buildInitDraft 自动回退现有文件值（明文配置迁移进 .env），env 值本就在 .env
      apiKey: "",
      baseUrl: defaults.baseUrl,
      webSearchProvider: defaults.webSearchProvider,
      webPort: defaults.webPort,
      logRequests: defaults.logRequests,
    };
  } else {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const ask = createAsk(rl);
    try {
      const provider = (await ask("LLM provider", {
        default: defaults.provider,
        validate: isProvider,
      })) as ProviderName;

      // provider 切换时模型默认不沿用旧文件值（可能属于另一家）
      const modelDefault =
        existing.llm.model && existing.llm.provider === provider
          ? existing.llm.model
          : process.env.DEFAULT_MODEL || PROVIDER_DEFAULTS[provider].model;
      const model = await ask("model", { default: modelDefault, validate: isModel });

      // 当前生效 key：同 provider 的文件值（读取时占位符已解析）> env；回车保留 / 输入替换，
      // 真值最终都进 .env（buildInitDraft 合并）
      const envKey = PROVIDER_DEFAULTS[provider].envKey;
      const currentKey = (existing.llm.provider === provider ? existing.llm.apiKey : undefined) ?? process.env[envKey];
      const apiKey = currentKey
        ? await ask(`${envKey}（回车保留 ${mask(currentKey)}，输入则替换）`)
        : await ask(envKey, {
            validate: (v) => (v ? null : `缺少 API key：输入 ${envKey} 的值，或 Ctrl+C 退出后在 .env 配置`),
          });

      const baseUrl = await ask("base URL（回车跳过）", { default: defaults.baseUrl });

      const webSearchProvider = (await ask("web search 后端 (none/tavily/serper)", {
        default: defaults.webSearchProvider,
        validate: (v) => (["none", "tavily", "serper"].includes(v) ? null : "必须是 none / tavily / serper"),
      })) as "none" | "tavily" | "serper";

      let tavilyApiKey: string | undefined;
      let serperApiKey: string | undefined;
      if (webSearchProvider === "tavily") {
        // 回车 = 保留现有文件值 / 沿用 env（buildInitDraft 负责合并迁移）
        tavilyApiKey = (await ask(`TAVILY_API_KEY${defaults.tavilyApiKey ? chalk.gray(`（当前 ${mask(defaults.tavilyApiKey)}）`) : ""}（回车跳过）`)) || undefined;
      } else if (webSearchProvider === "serper") {
        serperApiKey = (await ask(`SERPER_API_KEY${defaults.serperApiKey ? chalk.gray(`（当前 ${mask(defaults.serperApiKey)}）`) : ""}（回车跳过）`)) || undefined;
      }

      const ragHint = defaults.ragApiKey ? chalk.gray(`（当前 ${mask(defaults.ragApiKey)}）`) : "";
      const ragApiKey = (await ask(`DASHSCOPE_API_KEY（RAG embedding${ragHint}，回车跳过）`)) || undefined;

      const webPort = Number(
        await ask("web channel 端口", { default: String(defaults.webPort), validate: isPort }),
      );

      const logRequests = (
        await ask("记录 LLM 请求日志到 .kda/logs/request.log? (y/n)", {
          default: defaults.logRequests ? "y" : "n",
          validate: (v) => (["y", "n"].includes(v.toLowerCase()) ? null : "输入 y 或 n"),
        })
      ).toLowerCase() === "y";

      answers = {
        provider,
        model,
        apiKey,
        baseUrl: baseUrl || undefined,
        webSearchProvider,
        tavilyApiKey,
        serperApiKey,
        ragApiKey,
        webPort,
        logRequests,
      };
    } finally {
      rl.close();
    }
  }

  const { draft, envUpdates } = buildInitDraft(answers, existing);

  // 先写 .env（真值，唯一来源；写入时同步注入 process.env —— 同进程内 loadConfig 重试即可解析占位符）
  const envKeys = updateDotenvFile(opts.cwd, envUpdates);
  writeConfigFile(opts.cwd, draft);

  console.log("");
  console.log(chalk.green(`  ✔ 已写入 ${path}（密钥仅为占位符，可安全查看）`));
  if (envKeys.length > 0) {
    console.log(chalk.green(`  ✔ 密钥已写入 ${envPath}：${envKeys.join(", ")}`));
  }
  const resolvedKey = envUpdates[PROVIDER_DEFAULTS[answers.provider].envKey] ?? process.env[PROVIDER_DEFAULTS[answers.provider].envKey];
  if (!resolvedKey) {
    console.log(chalk.yellow(`  ⚠ 未配置 LLM API key：在 ${envPath} 中补 ${PROVIDER_DEFAULTS[answers.provider].envKey} 后即可启动。`));
  }
  console.log(chalk.gray(`  ⚠ ${envPath} 含明文密钥，请确认其在 .gitignore 中。`));
  console.log(chalk.gray(`  优先级：CLI flags > ${path} > 环境变量 > 代码默认值。`));
  console.log("");
}

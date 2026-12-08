import { ToolRegistry } from "./registry.js";
import { readFileTool } from "./read_file.js";
import { writeFileTool } from "./write_file.js";
import { editFileTool } from "./edit_file.js";
import { listFilesTool } from "./list_files.js";
import { runCommandTool } from "./run_command.js";
import { globTool } from "./glob.js";
import { grepTool } from "./grep.js";
import { fetchUrlTool } from "./fetch_url.js";
import { createPreviewTool } from "./preview.js";
import type { PreviewToolOptions } from "./preview.js";
import { createWebSearchTool } from "./web_search.js";
import type { WebSearchToolOptions } from "./web_search.js";
import { createMemoryTool } from "./memory.js";
import { createRagTools } from "./rag-tools.js";
import { createSearchToolsTool } from "./search_tools.js";
import { MemoryStore } from "../memory/index.js";
import { RagStore, createRagService, createEmbedder, DEFAULT_RAG_DB_FILENAME } from "../rag/index.js";
import type { EmbedderOptions } from "../rag/embedder.js";
import { resolve } from "node:path";

/** createDefaultRegistry 的可配置项（来源 .kda/config.json 对应分节；缺省走各子系统 env/代码默认） */
export interface DefaultRegistryOptions {
  rag?: { apiKey?: string; endpoint?: string; model?: string; dbFilename?: string };
  webSearch?: WebSearchToolOptions;
  preview?: PreviewToolOptions;
}

/** 创建包含所有内置工具的 registry */
export function createDefaultRegistry(cwd: string, options: DefaultRegistryOptions = {}): ToolRegistry {
  const registry = new ToolRegistry();
  registry.registerAll([
    readFileTool,
    writeFileTool,
    editFileTool,
    listFilesTool,
    runCommandTool,
    globTool,
    grepTool,
    fetchUrlTool,
    createPreviewTool(options.preview),
    createWebSearchTool(options.webSearch),
  ]);
  // 系统级工具：依赖外显构造 + init，经参数注入工厂
  const memoryStore = new MemoryStore(cwd);
  memoryStore.init();
  // RAG 工具
  const ragStore = new RagStore(
    resolve(cwd, ".kda", "rag", options.rag?.dbFilename ?? process.env.RAG_DB_FILENAME ?? DEFAULT_RAG_DB_FILENAME),
  );
  ragStore.init();
  const embedderOptions: EmbedderOptions = {
    apiKey: options.rag?.apiKey,
    endpoint: options.rag?.endpoint,
    model: options.rag?.model,
  };
  const ragService = createRagService({ cwd, store: ragStore, embedder: createEmbedder(embedderOptions) });
  const { ingestDocsTool, searchKnowledgeTool } = createRagTools(ragService);
  registry.register(createSearchToolsTool(registry));
  registry.register(createMemoryTool(memoryStore));
  registry.register(ingestDocsTool);
  registry.register(searchKnowledgeTool);
  return registry;
}

export { ToolRegistry } from "./registry.js";
export type { Tool, ToolContext, DEFAULT_MAX_RESULT_LENGTH } from "./types.js";

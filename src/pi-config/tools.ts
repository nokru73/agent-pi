import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { Logger } from '../mcp/logger.js';
import { errorResult, okResult } from '../mcp/responses.js';
import { checkPiHealth, PiModelsStore, upsertModelInputSchema } from './models.js';

export interface PiConfigToolDeps {
  logger?: Logger;
  piBin?: string;
  agentDir?: string;
  modelsStore?: PiModelsStore;
}

function storeFor(deps: PiConfigToolDeps, agentDir?: string): PiModelsStore {
  if (agentDir !== undefined) {
    if (deps.modelsStore !== undefined && deps.modelsStore.agentDir === agentDir) return deps.modelsStore;
    return new PiModelsStore(agentDir);
  }
  if (deps.modelsStore !== undefined) return deps.modelsStore;
  return new PiModelsStore(deps.agentDir);
}

export function registerPiConfigTools(server: McpServer, deps: PiConfigToolDeps = {}): void {
  const logger = deps.logger;

  server.registerTool(
    'pi_health_check',
    {
      title: 'Pi health check',
      description:
        'Check that the pi binary is installed and executable, read its version, and summarize models.json.',
      inputSchema: z.object({
        piBin: z.string().min(1).optional(),
        agentDir: z.string().min(1).optional(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false, destructiveHint: false },
    },
    async (args) => {
      try {
        const health = await checkPiHealth({
          piBin: args.piBin ?? deps.piBin,
          agentDir: args.agentDir ?? deps.agentDir ?? deps.modelsStore?.agentDir,
        });
        return okResult(health);
      } catch (error) {
        return errorResult(error, logger);
      }
    },
  );

  server.registerTool(
    'pi_list_models',
    {
      title: 'List Pi models',
      description: 'List providers and models from Pi models.json. API keys are redacted.',
      inputSchema: z.object({
        agentDir: z.string().min(1).optional(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false, destructiveHint: false },
    },
    async (args) => {
      try {
        const store = storeFor(deps, args.agentDir);
        const providers = await store.listModels();
        return okResult({ providers });
      } catch (error) {
        return errorResult(error, logger);
      }
    },
  );

  server.registerTool(
    'pi_upsert_model',
    {
      title: 'Upsert Pi model',
      description:
        'Add or update a local model in Pi models.json. Existing providers, models, and unknown fields are preserved. The API key is written to the file and omitted from the result.',
      inputSchema: upsertModelInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        const store = storeFor(deps);
        const saved = await store.upsertModel(args);
        return okResult(saved);
      } catch (error) {
        return errorResult(error, logger);
      }
    },
  );
}

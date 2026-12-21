/**
 * @license
 * Copyright 2025-2026 NomiFun (nomifun.com)
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * One-click bulk add: import every discovered model from a provider's catalog
 * in a single pass, each under its own modality (task). Used both from the
 * provider list and right after a provider is first created. Each model is a
 * normal full upsert (`providerModel.save`); models already present (or listed
 * twice by the catalog) are skipped, and a model whose tasks have no usable
 * protocol recommendation is skipped rather than guessed into chat — in
 * particular embedding / speech models are never imported as chat models.
 * Failures are isolated per model so one rejected model never hides the rest.
 */
import { ipcBridge } from '@/common';
import type { IProvider } from '@/common/config/storage';
import type { ProviderId } from '@/common/types/ids';
import type { ProviderModelInput } from '@/common/types/provider/providerModel';
import type {
  ModelDefinitionDraft,
  ModelProtocolManifestMap,
} from '@/renderer/pages/settings/components/providerModelAdvanced';
import {
  capabilityInputsFromDefinition,
  emptyCapabilityDraft,
  normalizeModelId,
  reconcileCapabilityRecommendations,
} from '@/renderer/pages/settings/components/providerModelAdvanced';
import type { ModelTask } from '@/common/protocolBindings/ModelTask';

export interface BulkModelCandidate {
  id: string;
  displayName?: string;
  tasks: ModelTask[];
  contextLimit?: number;
  outputLimit?: number;
}

export interface BulkAddResult {
  added: string[];
  skipped: string[];
  failed: Array<{ model: string; reason: string }>;
  /** Added model count per modality task (a multi-task model counts per task). */
  addedByTask: Partial<Record<ModelTask, number>>;
}

/**
 * Obvious non-chat model-id markers, checked only when the catalog declares
 * no tasks at all. Declared catalog tasks always win; this inference exists
 * solely so an undeclared embedding/voice/image model is filed under its own
 * modality instead of being mis-added as a chat model during bulk import.
 * Order matters: more specific markers first (image-edit before image,
 * rerank/embedding before any generic token).
 */
const INFERRED_TASK_MARKERS: ReadonlyArray<{ task: ModelTask; pattern: RegExp }> = [
  { task: 'rerank', pattern: /(^|[-_/.:])rerank(er)?($|[-_/.:])/ },
  { task: 'embedding', pattern: /(^|[-_/.:])(text-)?embed(ding|dings)?($|[-_/.:])|(^|[-_/.:])(bge|gte|e5)($|[-_/.:])/ },
  { task: 'image_edit', pattern: /image[-_]?edit|inpaint/ },
  { task: 'speech_recognition', pattern: /(^|[-_/.:])(whisper|asr|stt|paraformer|sensevoice|transcription)($|[-_/.:])/ },
  { task: 'speech_synthesis', pattern: /(^|[-_/.:])(tts|cosyvoice|speech-synthesis)($|[-_/.:])/ },
  { task: 'video_generation', pattern: /(^|[-_/.:])(video|sora|veo|kling|runway|pika|seedance|hailuo)($|[-_/.:])/ },
  { task: 'music_generation', pattern: /(^|[-_/.:])(music|musicgen|suno|udio|ace-step)($|[-_/.:])/ },
  { task: 'image_generation', pattern: /(^|[-_/.:])(image|imagen|dall-e|flux|sdxl|stable-diffusion|midjourney|seedream|wanx)($|[-_/.:])/ },
  { task: 'realtime_conversation', pattern: /(^|[-_/.:])realtime($|[-_/.:])/ },
];

/** Tasks for one catalog entry: declared tasks win, else infer, else chat. */
export const classifyBulkModelTasks = (
  modelId: string,
  declaredTasks?: readonly ModelTask[] | null,
): ModelTask[] => {
  const declared = [...new Set(declaredTasks ?? [])];
  if (declared.length > 0) return declared;
  const normalized = normalizeModelId(modelId).toLowerCase();
  const inferred = INFERRED_TASK_MARKERS.find(({ pattern }) => pattern.test(normalized));
  return [inferred?.task ?? 'chat'];
};

/**
 * Merge duplicate catalog rows (same exact id) into one candidate with the
 * union of their tasks, so a catalog that lists a model twice can never
 * import it twice.
 */
export const dedupeBulkModelCandidates = (
  candidates: readonly BulkModelCandidate[],
): BulkModelCandidate[] => {
  const byId = new Map<string, BulkModelCandidate>();
  for (const candidate of candidates) {
    const id = normalizeModelId(candidate.id);
    if (!id) continue;
    const existing = byId.get(id);
    if (!existing) {
      byId.set(id, { ...candidate, id, tasks: [...new Set(candidate.tasks)] });
      continue;
    }
    existing.tasks = [...new Set([...existing.tasks, ...candidate.tasks])];
    existing.displayName ??= candidate.displayName;
    existing.contextLimit ??= candidate.contextLimit;
    existing.outputLimit ??= candidate.outputLimit;
  }
  return [...byId.values()];
};

/**
 * Fetch the provider's model catalog via the existing discovery endpoint and
 * classify every entry by modality. Nothing is filtered out here: chat,
 * embedding, speech, image and the rest are all import candidates.
 */
export async function fetchBulkModelCandidates(
  providerId: ProviderId,
): Promise<BulkModelCandidate[]> {
  const response = await ipcBridge.mode.fetchProviderModels.invoke({ provider_id: providerId });
  return dedupeBulkModelCandidates(
    response.models.map((model) => ({
      id: normalizeModelId(model.id),
      ...(model.name && model.name !== model.id ? { displayName: model.name } : {}),
      tasks: classifyBulkModelTasks(model.id, model.tasks),
      ...(model.context_limit ? { contextLimit: model.context_limit } : {}),
      ...(model.output_limit ? { outputLimit: model.output_limit } : {}),
    })),
  );
}

/**
 * Turn a catalog candidate into a full ProviderModelInput with one capability
 * per task. Manifests are fetched per task; tasks without a usable protocol
 * recommendation are dropped, and if no task survives the candidate is
 * reported as unimportable (skipped) rather than guessed.
 */
export async function buildBulkModelInput(
  provider: IProvider,
  candidate: BulkModelCandidate,
): Promise<
  | { input: ProviderModelInput; definition: ModelDefinitionDraft; tasks: ModelTask[] }
  | { reason: string }
> {
  const manifests: ModelProtocolManifestMap = {};
  await Promise.all(
    candidate.tasks.map(async (task) => {
      try {
        manifests[task] = await ipcBridge.modelProtocol.list.invoke({
          preset: provider.platform,
          task,
          ...(provider.base_url ? { base_url: provider.base_url } : {}),
          model: candidate.id,
        });
      } catch {
        // No manifest for this task: it simply cannot be imported below.
      }
    }),
  );
  const definition: ModelDefinitionDraft = {
    model: candidate.id,
    ...(candidate.displayName ? { displayName: candidate.displayName } : {}),
    capabilities: reconcileCapabilityRecommendations(
      candidate.tasks.map((task) => ({
        ...emptyCapabilityDraft(task),
        routeSource: 'user' as const,
        ...(task === 'chat' && candidate.contextLimit
          ? { contextLimit: candidate.contextLimit }
          : {}),
        ...(task === 'chat' && candidate.outputLimit
          ? { outputLimit: candidate.outputLimit }
          : {}),
      })),
      manifests,
      candidate.id,
    ),
  };
  const usable = definition.capabilities.filter((capability) => capability.protocol?.trim());
  if (usable.length === 0) {
    return { reason: 'no compatible protocol for any declared task' };
  }
  const pruned: ModelDefinitionDraft = { ...definition, capabilities: usable };
  const capabilities = capabilityInputsFromDefinition(pruned);
  if (!capabilities || capabilities.length === 0) {
    return { reason: 'no compatible protocol for any declared task' };
  }
  return {
    definition: pruned,
    tasks: usable.map((capability) => capability.task),
    input: {
      model: candidate.id,
      ...(candidate.displayName ? { display_name: candidate.displayName } : {}),
      enabled: true,
      capabilities,
    },
  };
}

/** In-flight bulk imports per provider, so a double click cannot double-import. */
const inFlightBulkAdds = new Map<string, Promise<BulkAddResult>>();

export function bulkAddProviderModels(
  provider: IProvider,
  onProgress?: (done: number, total: number, model: string) => void,
): Promise<BulkAddResult> {
  const existingRun = inFlightBulkAdds.get(provider.id);
  if (existingRun) return existingRun;
  const run = runBulkAddProviderModels(provider, onProgress).finally(() => {
    inFlightBulkAdds.delete(provider.id);
  });
  inFlightBulkAdds.set(provider.id, run);
  return run;
}

async function runBulkAddProviderModels(
  provider: IProvider,
  onProgress?: (done: number, total: number, model: string) => void,
): Promise<BulkAddResult> {
  const result: BulkAddResult = { added: [], skipped: [], failed: [], addedByTask: {} };
  const candidates = await fetchBulkModelCandidates(provider.id);
  const existing = new Set(provider.models.map((model) => normalizeModelId(model.model)));
  const toAdd = candidates.filter((candidate) => !existing.has(candidate.id));
  for (const candidate of candidates) {
    if (existing.has(candidate.id)) result.skipped.push(candidate.id);
  }
  let done = 0;
  for (const candidate of toAdd) {
    done += 1;
    onProgress?.(done, toAdd.length, candidate.id);
    try {
      const built = await buildBulkModelInput(provider, candidate);
      if ('reason' in built) {
        result.skipped.push(candidate.id);
        continue;
      }
      await ipcBridge.providerModel.save.invoke({ provider_id: provider.id, model: built.input });
      result.added.push(candidate.id);
      for (const task of built.tasks) {
        result.addedByTask[task] = (result.addedByTask[task] ?? 0) + 1;
      }
    } catch (error) {
      result.failed.push({
        model: candidate.id,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return result;
}

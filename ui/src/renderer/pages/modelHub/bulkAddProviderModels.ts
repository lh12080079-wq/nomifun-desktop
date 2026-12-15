/**
 * @license
 * Copyright 2025-2026 NomiFun (nomifun.com)
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * One-click bulk add: import every discovered chat/compatible model from a
 * provider's catalog in a single pass. Each model is a normal full upsert
 * (`providerModel.save`); existing models are skipped, and only catalog
 * entries with a usable chat protocol recommendation are imported. Failures
 * are isolated per model so one rejected model never hides the rest.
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
  applyCatalogSuggestion,
  capabilityInputsFromDefinition,
  createModelDefinitionDraft,
  normalizeModelId,
  reconcileCapabilityRecommendations,
} from '@/renderer/pages/settings/components/providerModelAdvanced';
import type { ModelTask } from '@/common/protocolBindings/ModelTask';

export interface BulkModelCandidate {
  id: string;
  displayName?: string;
  tasks: ModelTask[];
}

export interface BulkAddResult {
  added: string[];
  skipped: string[];
  failed: Array<{ model: string; reason: string }>;
}

const CHAT_TASK: ModelTask = 'chat';

/**
 * Fetch the provider's model catalog via the existing discovery endpoint.
 * Returns only chat-capable candidates (or, when the catalog does not declare
 * tasks, every id as a chat candidate — the provider itself still validates).
 */
export async function fetchBulkModelCandidates(
  providerId: ProviderId,
): Promise<BulkModelCandidate[]> {
  const response = await ipcBridge.mode.fetchProviderModels.invoke({ provider_id: providerId });
  return response.models.map((model) => ({
    id: normalizeModelId(model.id),
    ...(model.name && model.name !== model.id ? { displayName: model.name } : {}),
    tasks: model.tasks && model.tasks.length > 0 ? model.tasks : [CHAT_TASK],
  })).filter((model) => model.id.length > 0 && model.tasks.includes(CHAT_TASK));
}

/**
 * Turn a catalog candidate into a full ProviderModelInput. Manifests are
 * fetched lazily per task; if no chat protocol recommendation exists the
 * candidate is reported as unimportable (skipped) rather than guessed.
 */
export async function buildBulkModelInput(
  provider: IProvider,
  candidate: BulkModelCandidate,
): Promise<{ input: ProviderModelInput; definition: ModelDefinitionDraft } | { reason: string }> {
  const manifests: ModelProtocolManifestMap = {};
  const task: ModelTask = CHAT_TASK;
  try {
    manifests[task] = await ipcBridge.modelProtocol.list.invoke({
      preset: provider.platform,
      task,
      ...(provider.base_url ? { base_url: provider.base_url } : {}),
      model: candidate.id,
    });
  } catch (error) {
    return { reason: error instanceof Error ? error.message : 'protocol manifest unavailable' };
  }
  let definition = createModelDefinitionDraft(task);
  definition = { ...definition, model: candidate.id, ...(candidate.displayName ? { displayName: candidate.displayName } : {}) };
  definition = applyCatalogSuggestion(definition, {
    model: candidate.id,
    tasks: [task],
    traits: [],
  });
  definition = { ...definition, capabilities: reconcileCapabilityRecommendations(
    definition.capabilities.map((capability) => ({ ...capability, routeSource: 'user' as const })),
    manifests,
    candidate.id,
  ) };
  const capabilities = capabilityInputsFromDefinition(definition);
  if (!capabilities || capabilities.length === 0) {
    return { reason: 'no compatible chat protocol' };
  }
  const invalid = capabilities.find((capability) => !capability.protocol?.trim());
  if (invalid) {
    return { reason: 'chat protocol recommendation missing' };
  }
  return {
    definition,
    input: {
      model: candidate.id,
      ...(candidate.displayName ? { display_name: candidate.displayName } : {}),
      enabled: true,
      capabilities,
    },
  };
}

export async function bulkAddProviderModels(
  provider: IProvider,
  onProgress?: (done: number, total: number, model: string) => void,
): Promise<BulkAddResult> {
  const result: BulkAddResult = { added: [], skipped: [], failed: [] };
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
    } catch (error) {
      result.failed.push({
        model: candidate.id,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return result;
}

/**
 * @license
 * Copyright 2025-2026 NomiFun (nomifun.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, test } from 'bun:test';
import { classifyBulkModelTasks, dedupeBulkModelCandidates } from './bulkAddProviderModels';

describe('classifyBulkModelTasks', () => {
  test('declared catalog tasks always win over the model id', () => {
    expect(classifyBulkModelTasks('text-embedding-3-small', ['chat'])).toEqual(['chat']);
    expect(classifyBulkModelTasks('gpt-5', ['chat', 'embedding', 'chat'])).toEqual([
      'chat',
      'embedding',
    ]);
  });

  test('undeclared embedding and speech models are never filed as chat', () => {
    expect(classifyBulkModelTasks('text-embedding-3-small')).toEqual(['embedding']);
    expect(classifyBulkModelTasks('BAAI/bge-m3')).toEqual(['embedding']);
    expect(classifyBulkModelTasks('whisper-1')).toEqual(['speech_recognition']);
    expect(classifyBulkModelTasks('tts-1-hd')).toEqual(['speech_synthesis']);
    expect(classifyBulkModelTasks('cosyvoice-v2')).toEqual(['speech_synthesis']);
    expect(classifyBulkModelTasks('bge-reranker-v2')).toEqual(['rerank']);
  });

  test('undeclared media models land in their own modality', () => {
    expect(classifyBulkModelTasks('dall-e-3')).toEqual(['image_generation']);
    expect(classifyBulkModelTasks('qwen-image-edit')).toEqual(['image_edit']);
    expect(classifyBulkModelTasks('sora-2')).toEqual(['video_generation']);
    expect(classifyBulkModelTasks('musicgen-large')).toEqual(['music_generation']);
    expect(classifyBulkModelTasks('gpt-realtime')).toEqual(['realtime_conversation']);
  });

  test('plain chat ids stay chat', () => {
    expect(classifyBulkModelTasks('gpt-5.2')).toEqual(['chat']);
    expect(classifyBulkModelTasks('deepseek-v4-flash')).toEqual(['chat']);
    expect(classifyBulkModelTasks('qwen3-max', [])).toEqual(['chat']);
  });
});

describe('dedupeBulkModelCandidates', () => {
  test('merges duplicate catalog rows and unions their tasks', () => {
    const merged = dedupeBulkModelCandidates([
      { id: ' model-a ', tasks: ['chat'] },
      { id: 'model-a', displayName: 'Model A', tasks: ['embedding', 'chat'] },
      { id: 'model-b', tasks: ['chat'] },
      { id: '  ', tasks: ['chat'] },
    ]);
    expect(merged).toEqual([
      { id: 'model-a', displayName: 'Model A', tasks: ['chat', 'embedding'] },
      { id: 'model-b', tasks: ['chat'] },
    ]);
  });
});

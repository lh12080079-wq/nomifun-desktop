/**
 * @license
 * Copyright 2025-2026 NomiFun (nomifun.com)
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Multi-model discussion workspace: several models (possibly from different
 * providers) talk about one topic in the same conversation.
 *
 * Modes:
 *  - discuss: every participant gives an opinion; later rounds react to the
 *    shared transcript.
 *  - debate:  two sides alternate — opening, rebuttal, closing.
 *  - relay:   each participant continues from the previous contribution.
 */

export type DiscussionMode = 'discuss' | 'debate' | 'relay';

export interface DiscussionParticipant {
  id: string;
  providerId: string;
  providerName: string;
  model: string;
  /** Optional human role label, e.g. "正方" / "反方". */
  role?: string;
}

export interface DiscussionTurn {
  id: string;
  round: number;
  participantId: string;
  speaker: string;
  model: string;
  content: string;
  createdAt: number;
}

export interface DiscussionSessionState {
  topic: string;
  mode: DiscussionMode;
  rounds: number;
  participants: DiscussionParticipant[];
  turns: DiscussionTurn[];
}

export const emptyDiscussionState = (): DiscussionSessionState => ({
  topic: '',
  mode: 'discuss',
  rounds: 1,
  participants: [],
  turns: [],
});

export const normalizeDiscussionState = (raw: unknown): DiscussionSessionState => {
  const base = emptyDiscussionState();
  if (!raw || typeof raw !== 'object') return base;
  const value = raw as Partial<DiscussionSessionState>;
  return {
    topic: typeof value.topic === 'string' ? value.topic : '',
    mode: value.mode === 'debate' || value.mode === 'relay' ? value.mode : 'discuss',
    rounds: typeof value.rounds === 'number' && Number.isFinite(value.rounds)
      ? Math.min(6, Math.max(1, Math.round(value.rounds)))
      : 1,
    participants: Array.isArray(value.participants)
      ? value.participants.filter((p): p is DiscussionParticipant =>
          Boolean(p) && typeof p.id === 'string' && typeof p.providerId === 'string' &&
          typeof p.model === 'string' && typeof p.providerName === 'string')
      : [],
    turns: Array.isArray(value.turns)
      ? value.turns.filter((t): t is DiscussionTurn =>
          Boolean(t) && typeof t.id === 'string' && typeof t.participantId === 'string' &&
          typeof t.speaker === 'string' && typeof t.model === 'string' && typeof t.content === 'string')
      : [],
  };
};

/**
 * Build the system prompt + user body for one participant turn. `transcript`
 * is the already-collected turns (including earlier rounds) and `turnIndex`
 * identifies the contribution being requested in this round.
 */
export function buildDiscussionPrompt(params: {
  mode: DiscussionMode;
  topic: string;
  round: number;
  rounds: number;
  role?: string;
  speakerLabel: string;
  transcript: DiscussionTurn[];
  turnIndex: number;
}): { system: string; body: string } {
  const { mode, topic, round, rounds, role, speakerLabel, transcript, turnIndex } = params;
  const transcriptText = transcript.length === 0
    ? '（暂无历史发言，本轮为本轮首位发言）'
    : transcript
        .map((turn) => `【第${turn.round}轮·${turn.speaker}·${turn.model}】\n${turn.content}`)
        .join('\n\n');
  const roleLine = role ? `你的身份/立场：${role}。\n` : '';
  const base = '你正在参加一个多模型圆桌。多个人工智能模型围绕同一个话题轮流发言，你的发言会被所有参与者看到。请直接给出你的发言正文，不要复述提示，不要模拟其他模型发言。\n' +
    '话题：' + topic + '\n' +
    `当前进度：第 ${round}/${rounds} 轮，本轮第 ${turnIndex} 位发言者。\n` + roleLine;
  if (mode === 'discuss') {
    return {
      system: base + '模式：圆桌讨论。请从你的视角提出清晰观点并给出理由；如看到他人发言，可回应、补充或补充反驳。回答控制在 300 字以内，若需要更长请分点。',
      body: `【已发生的发言】\n${transcriptText}\n\n【本轮任务】\n请以「${speakerLabel}」的身份发表你的观点。`,
    };
  }
  if (mode === 'debate') {
    return {
      system: base + '模式：辩论。请坚持或反驳你被分配的立场，针对已有发言给出论据与反驳；不要回避分歧。第 1 轮为开篇立论，中间轮为驳论，最后一轮为总结陈词。',
      body: `【已发生的发言】\n${transcriptText}\n\n【本轮任务】\n现在是第 ${round}/${rounds} 轮，请以「${speakerLabel}」的身份${round === 1 ? '进行开篇立论' : round === rounds && rounds > 1 ? '进行总结陈词' : '进行驳论'}。`,
    };
  }
  return {
    system: base + '模式：接龙。请自然承接上一位发言者最后的内容继续往下写，保持话题与叙事连贯；不要重新开头，也不要总结全文。',
    body: `【已发生的发言】\n${transcriptText}\n\n【本轮任务】\n请以「${speakerLabel}」的身份接续上一条发言，给出下一段内容。`,
  };
}

/** Participants taking part in a given round, honoring debate side ordering. */
export function participantsForRound(
  participants: DiscussionParticipant[],
  mode: DiscussionMode,
  round: number
): DiscussionParticipant[] {
  if (mode !== 'debate' || participants.length <= 2) return participants;
  // In debate, alternate two sides: odd rounds start with the first side,
  // even rounds rotate so both sides get to speak first.
  if (round % 2 === 0) return [...participants.slice(1), participants[0]];
  return participants;
}

export function participantLabel(participant: DiscussionParticipant): string {
  return participant.role ? `${participant.role} · ${participant.providerName} / ${participant.model}` : `${participant.providerName} / ${participant.model}`;
}

export const discussionStorageKey = (conversationId: string): string => `nomi-discussion-session:${conversationId}`;

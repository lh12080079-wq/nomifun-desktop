/**
* @license
* Copyright 2025-2026 NomiFun (nomifun.com)
* SPDX-License-Identifier: Apache-2.0
*/

/**
* Multi-model group chat inside one conversation: several models (possibly
* from different providers) are pulled into the same session, each with its
* own role, and answer the same question.
*
* Flow (MVP):
* - Round 1 is one-question-many-answers: every active participant answers
* in parallel and blind — nobody sees the others' answers, so opinions
* stay independent instead of anchoring on whoever spoke first.
* - Later rounds run one at a time, only when the user clicks "continue":
* participants speak in turn and see the full shared transcript.
* - Cost guardrails: a hard round cap, manual continue (never auto-runs
* the next round), per-participant mute, and a call-count estimate.
*
* Modes:
* - discuss: roundtable with perspective roles (host / optimist / skeptic…).
* - debate: two sides alternate — opening, rebuttal, closing.
* - relay: each participant continues from the previous contribution.
*/

export type DiscussionMode = 'discuss' | 'debate' | 'relay';

export interface DiscussionParticipant {
id: string;
providerId: string;
providerName: string;
model: string;
/** Human role label, e.g. "正方" / "怀疑派". Filled by role presets or by hand. */
role?: string;
/** Muted participants stay in the group but are never called (cost guard). */
muted?: boolean;
}

export interface DiscussionTurn {
id: string;
round: number;
participantId: string;
speaker: string;
model: string;
content: string;
createdAt: number;
/** True for round-1 parallel answers produced without seeing the others. */
blind?: boolean;
}

export interface DiscussionSessionState {
topic: string;
mode: DiscussionMode;
/** Hard cap on total rounds (round 1 = blind parallel answers). */
rounds: number;
participants: DiscussionParticipant[];
turns: DiscussionTurn[];
}

export const MAX_DISCUSSION_ROUNDS = 6;
export const DEFAULT_DISCUSSION_ROUNDS = 3;

export const emptyDiscussionState = (): DiscussionSessionState => ({
topic: '',
mode: 'discuss',
rounds: DEFAULT_DISCUSSION_ROUNDS,
participants: [],
turns: [],
});

export const clampRounds = (value: unknown): number =>
typeof value === 'number' && Number.isFinite(value)
? Math.min(MAX_DISCUSSION_ROUNDS, Math.max(1, Math.round(value)))
: DEFAULT_DISCUSSION_ROUNDS;

export const normalizeDiscussionState = (raw: unknown): DiscussionSessionState => {
const base = emptyDiscussionState();
if (!raw || typeof raw!== 'object') return base;
const value = raw as Partial<DiscussionSessionState>;
return {
topic: typeof value.topic === 'string'? value.topic: '',
mode: value.mode === 'debate' || value.mode === 'relay'? value.mode: 'discuss',
rounds: clampRounds(value.rounds),
participants: Array.isArray(value.participants)
? value.participants
.filter((p): p is DiscussionParticipant =>
Boolean(p) && typeof p.id === 'string' && typeof p.providerId === 'string' &&
typeof p.model === 'string' && typeof p.providerName === 'string')
.map((p) => ({
...p,
role: typeof p.role === 'string' && p.role.trim()? p.role: undefined,
muted: p.muted === true? true: undefined,
}))
: [],
turns: Array.isArray(value.turns)
? value.turns
.filter((t): t is DiscussionTurn =>
Boolean(t) && typeof t.id === 'string' && typeof t.participantId === 'string' &&
typeof t.speaker === 'string' && typeof t.model === 'string' && typeof t.content === 'string')
.map((t) => ({...t, blind: t.blind === true? true: undefined}))
: [],
};
};

/** Role presets per mode, assigned cyclically in participant order. */
export const ROLE_PRESETS: Record<DiscussionMode, string[]> = {
discuss: ['主持人', '乐观派', '怀疑派', '实证派', '用户视角', '成本派'],
debate: ['正方', '反方'],
relay: ['开篇', '承接', '转折', '深化', '收束'],
};

/** Return participants with preset roles for the mode (order preserved). */
export function applyRolePreset(
participants: DiscussionParticipant[],
mode: DiscussionMode
): DiscussionParticipant[] {
const preset = ROLE_PRESETS[mode];
return participants.map((participant, index) => ({
...participant,
role: preset[index % preset.length],
}));
}

/** Participants that will actually be called (muted ones are skipped). */
export function activeParticipants(
participants: DiscussionParticipant[]
): DiscussionParticipant[] {
return participants.filter((participant) =>!participant.muted);
}

/** Highest round present in the transcript (0 when nothing has run yet). */
export function completedRounds(turns: DiscussionTurn[]): number {
return turns.reduce((max, turn) => Math.max(max, turn.round), 0);
}

/** Next round to run, or null when the round cap is already reached. */
export function nextRound(state: DiscussionSessionState): number | null {
const next = completedRounds(state.turns) + 1;
return next <= state.rounds? next: null;
}

/**
* Model calls the next round will make (one per active participant), and
* the worst-case total if the user keeps continuing to the cap. Shown in
* the UI before running so cost never surprises.
*/
export function estimateCalls(state: DiscussionSessionState): { nextRoundCalls: number; maxRemainingCalls: number} {
const active = activeParticipants(state.participants).length;
const remainingRounds = Math.max(0, state.rounds - completedRounds(state.turns));
return {
nextRoundCalls: remainingRounds > 0? active: 0,
maxRemainingCalls: active * remainingRounds,
};
}

/**
* Build the system prompt + user body for one participant turn.
* `blind` (round 1) hides the transcript entirely: the participant answers
* the topic independently, in parallel with the others. Later rounds pass
* the full shared transcript so participants react to each other.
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
blind?: boolean;
}): { system: string; body: string} {
const { mode, topic, round, rounds, role, speakerLabel, transcript, turnIndex, blind} = params;
const roleLine = role? `你的身份/立场：${role}。请始终以这个身份发言。\n`: '';
if (blind) {
const modeLine =
mode === 'debate'
? '模式：辩论开篇。请为你被分配的立场立论，给出最有力的论据。'
: mode === 'relay'
? '模式：接龙开篇。请围绕话题写下开头一段，为后续接龙留出空间，不要写完整个故事。'
: '模式：圆桌讨论。请从你的身份视角提出清晰观点并给出理由。';
return {
system:
'你正在参加一个多模型群聊。多个模型被拉进同一个会话回答同一个问题；本轮所有人并行独立作答，你看不到其他人的回答，也不要猜测或模拟其他人的发言。请直接给出你的发言正文，不要复述提示。\n' +
'话题：' + topic + '\n' + roleLine + modeLine + '回答控制在 300 字以内，若需要更长请分点。',
body: `\n${topic}\n\n\n请以「${speakerLabel}」的身份独立作答。`,
};
}
const transcriptText = transcript.length === 0
? '（暂无历史发言）'
: transcript
.map((turn) => `\n${turn.content}`)
.join('\n\n');
const base = '你正在参加一个多模型群聊。多个人工智能模型围绕同一个话题轮流发言，你的发言会被所有参与者看到。请直接给出你的发言正文，不要复述提示，不要模拟其他模型发言。\n' +
'话题：' + topic + '\n' +
`当前进度：第 ${round}/${rounds} 轮，本轮第 ${turnIndex} 位发言者。\n` + roleLine;
if (mode === 'discuss') {
return {
system: base + '模式：圆桌讨论。请从你的视角提出清晰观点并给出理由；回应他人发言时点名对方，补充或反驳都要给出依据。回答控制在 300 字以内，若需要更长请分点。',
body: `\n${transcriptText}\n\n\n请以「${speakerLabel}」的身份发表你的观点，并回应至少一位其他参与者。`,
};
}
if (mode === 'debate') {
return {
system: base + '模式：辩论。请坚持或反驳你被分配的立场，针对已有发言给出论据与反驳；不要回避分歧。第 1 轮为开篇立论，中间轮为驳论，最后一轮为总结陈词。',
body: `\n${transcriptText}\n\n\n现在是第 ${round}/${rounds} 轮，请以「${speakerLabel}」的身份${round === 1? '进行开篇立论': round === rounds && rounds > 1? '进行总结陈词': '进行驳论'}。`,
};
}
return {
system: base + '模式：接龙。请自然承接上一位发言者最后的内容继续往下写，保持话题与叙事连贯；不要重新开头，也不要总结全文。',
body: `\n${transcriptText}\n\n\n请以「${speakerLabel}」的身份接续上一条发言，给出下一段内容。`,
};
}

/** Participants taking part in a given round, honoring debate side ordering. */
export function participantsForRound(
participants: DiscussionParticipant[],
mode: DiscussionMode,
round: number
): DiscussionParticipant[] {
const active = activeParticipants(participants);
if (mode!== 'debate' || active.length <= 2) return active;
// In debate, alternate two sides: odd rounds start with the first side,
// even rounds rotate so both sides get to speak first.
if (round % 2 === 0) return [...active.slice(1), active[0]];
return active;
}

export function participantLabel(participant: DiscussionParticipant): string {
return participant.role? `${participant.role} · ${participant.providerName} / ${participant.model}`: `${participant.providerName} / ${participant.model}`;
}

export const discussionStorageKey = (conversationId: string): string => `nomi-discussion-session:${conversationId}`;

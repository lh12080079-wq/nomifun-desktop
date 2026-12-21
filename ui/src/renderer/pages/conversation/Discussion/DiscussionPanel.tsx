/**
* @license
* Copyright 2025-2026 NomiFun (nomifun.com)
* SPDX-License-Identifier: Apache-2.0
*/

import React, { useEffect, useMemo, useRef, useState} from 'react';
import { Button, Input, Message, Select, Tag} from '@arco-design/web-react';
import { useTranslation} from 'react-i18next';
import { ipcBridge} from '@/common';
import type { IProvider} from '@/common/config/storage';
import { useModelsForTask} from '@/renderer/hooks/agent/useModelsForTask';
import { useModelSelectorProviderLabel} from '@/renderer/hooks/agent/useModelSelectorProviderLabel';
import {
activeParticipants,
applyRolePreset,
buildDiscussionPrompt,
clampRounds,
completedRounds,
discussionStorageKey,
emptyDiscussionState,
estimateCalls,
nextRound,
normalizeDiscussionState,
participantLabel,
participantsForRound,
type DiscussionMode,
type DiscussionParticipant,
type DiscussionSessionState,
type DiscussionTurn,
} from './discussionModel';

const MODES: DiscussionMode[] = ['discuss', 'debate', 'relay'];

/**
* Multi-model group chat panel, integrated into the conversation workspace
* rail (no separate entry point). Round 1 is one-question-many-answers:
* every active model answers in parallel, blind to the others. Later rounds
* run only on manual continue, one round per click, with the full shared
* transcript visible. A hard round cap, per-model mute and a call-count
* estimate keep cost bounded. State persists per conversation in
* localStorage.
*/
const DiscussionPanel: React.FC<{ conversationId: string}> = ({ conversationId}) => {
const { t} = useTranslation();
const providerLabel = useModelSelectorProviderLabel();
const providerName = (provider: IProvider | undefined, fallback: string): string =>
(provider? (providerLabel(provider) || provider.name || provider.platform): '') || fallback;
const { groups} = useModelsForTask('chat');
const [state, setState] = useState<DiscussionSessionState>(() => {
if (typeof window === 'undefined') return emptyDiscussionState();
try {
return normalizeDiscussionState(JSON.parse(localStorage.getItem(discussionStorageKey(conversationId))?? 'null'));
} catch {
return emptyDiscussionState();
}
});
const [pickerValue, setPickerValue] = useState<string | undefined>(undefined);
const [running, setRunning] = useState(false);
const abortRef = useRef(false);
const stateRef = useRef(state);
const conversationIdRef = useRef(conversationId);
stateRef.current = state;
conversationIdRef.current = conversationId;

// The conversation route reuses this component when navigating between
// sessions; load the target conversation's own group-chat state instead of
// carrying the previous session's topic/transcript across.
useEffect(() => {
abortRef.current = true;
let next = emptyDiscussionState();
try {
next = normalizeDiscussionState(
JSON.parse(localStorage.getItem(discussionStorageKey(conversationId))?? 'null')
);
} catch {
/* malformed or unavailable storage keeps the empty state */
}
stateRef.current = next;
setState(next);
setPickerValue(undefined);
}, [conversationId]);

const persist = (next: DiscussionSessionState) => {
stateRef.current = next;
setState(next);
try {
localStorage.setItem(discussionStorageKey(conversationId), JSON.stringify(next));
} catch {
/* storage unavailable */
}
};

const availableOptions = useMemo(() => {
const items: Array<{ label: string; value: string; providerId: string; model: string}> = [];
for (const group of groups) {
for (const model of group.models) {
const key = `${group.provider.id}::${model}`;
items.push({
label: `${providerLabel(group.provider)} / ${model}`,
value: key,
providerId: group.provider.id,
model,
});
}
}
return items;
}, [groups, providerLabel]);
const providerById = useMemo(() => new Map(groups.map((group) => [String(group.provider.id), group.provider])), [groups]);

const addParticipant = () => {
if (!pickerValue) return;
const option = availableOptions.find((entry) => entry.value === pickerValue);
if (!option) return;
const existing = stateRef.current.participants.find((p) => p.providerId === option.providerId && p.model === option.model);
if (existing) return;
persist({
...stateRef.current,
participants: [
...stateRef.current.participants,
{
id: `${option.providerId}::${option.model}`,
providerId: option.providerId,
providerName: providerName(providerById.get(option.providerId), option.providerId),
model: option.model,
},
],
});
setPickerValue(undefined);
};

const removeParticipant = (id: string) => {
persist({...stateRef.current, participants: stateRef.current.participants.filter((p) => p.id!== id)});
};

const updateRole = (id: string, role: string) => {
persist({
...stateRef.current,
participants: stateRef.current.participants.map((p) => (p.id === id? {...p, role: role.trim() || undefined}: p)),
});
};

const toggleMute = (id: string) => {
persist({
...stateRef.current,
participants: stateRef.current.participants.map((p) =>
p.id === id? {...p, muted: p.muted? undefined: true}: p),
});
};

const applyPreset = () => {
persist({
...stateRef.current,
participants: applyRolePreset(stateRef.current.participants, stateRef.current.mode),
});
};

const callParticipant = async (
participant: DiscussionParticipant,
round: number,
turnIndex: number,
blind: boolean,
topic: string,
rounds: number,
transcript: DiscussionTurn[]
): Promise<DiscussionTurn> => {
const { system, body} = buildDiscussionPrompt({
mode: stateRef.current.mode,
topic,
round,
rounds,
role: participant.role,
speakerLabel: participantLabel(participant),
transcript,
turnIndex,
blind,
});
let content: string;
try {
const response = await ipcBridge.discussion.complete.invoke({
provider_id: participant.providerId as never,
model: participant.model,
system,
body,
});
content = response.text;
} catch (error) {
content = `[${participant.providerName} / ${participant.model}] ` +
(error instanceof Error? error.message: String(error));
}
return {
id: `${Date.now()}-${round}-${participant.id}`,
round,
participantId: participant.id,
speaker: participantLabel(participant),
model: participant.model,
content,
createdAt: Date.now(),
blind: blind || undefined,
};
};

/**
* Run exactly one round. Round 1 fans out in parallel, blind; later
* rounds go in turn with the shared transcript. Never auto-continues —
* the user clicks again for the next round, up to the cap.
*/
const runNextRound = async () => {
const current = stateRef.current;
const topic = current.topic.trim();
if (!topic) { Message.warning(t('discussion.topicRequired', { defaultValue: '请先填写讨论话题'})); return;}
if (activeParticipants(current.participants).length < 2) {
Message.warning(t('discussion.participantsRequired', { defaultValue: '至少需要两个未静音的模型'}));
return;
}
if (running) return;
const round = nextRound(current);
if (round === null) {
Message.warning(t('discussion.roundCapReached', { defaultValue: '已达轮次上限，提高上限或清空记录后继续'}));
return;
}
const startConversationId = conversationIdRef.current;
const isStale = () => abortRef.current || conversationIdRef.current!== startConversationId;
const roundParticipants = participantsForRound(current.participants, current.mode, round);
setRunning(true);
abortRef.current = false;
try {
if (round === 1) {
// One question, many answers: parallel and mutually blind.
const turns = await Promise.all(
roundParticipants.map((participant, index) =>
callParticipant(participant, round, index + 1, true, topic, current.rounds, []))
);
if (isStale()) return;
persist({...stateRef.current, turns: [...stateRef.current.turns,...turns]});
} else {
for (let index = 0; index < roundParticipants.length; index += 1) {
if (isStale()) break;
const turn = await callParticipant(
roundParticipants[index], round, index + 1, false, topic, current.rounds, stateRef.current.turns
);
if (isStale()) break;
persist({...stateRef.current, turns: [...stateRef.current.turns, turn]});
}
}
} finally {
setRunning(false);
}
};

const addTurnsToChat = () => {
const current = stateRef.current;
if (current.turns.length === 0) return;
const text = current.turns.map((turn) => `\n${turn.content}`).join('\n\n');
const composer = document.querySelector<HTMLElement>('[data-testid="sendbox-input"]');
const textarea = composer instanceof HTMLTextAreaElement? composer: composer?.querySelector('textarea')?? null;
if (!textarea) {
Message.warning(t('discussion.composerMissing', { defaultValue: '请打开会话输入框后重试'}));
return;
}
persist({...current, turns: []});
// Put the collective transcript into the main composer for the user to
// continue the ordinary conversation with the current model.
const prototype = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value');
prototype?.set?.call(textarea, text);
textarea.dispatchEvent(new Event('input', { bubbles: true}));
textarea.focus();
Message.success(t('discussion.inserted', { defaultValue: '已插入会话输入框'}));
};

const clearAll = () => persist({...emptyDiscussionState(), topic: state.topic, participants: state.participants, mode: state.mode, rounds: state.rounds});

const done = completedRounds(state.turns);
const upcoming = nextRound(state);
const estimate = estimateCalls(state);
const activeCount = activeParticipants(state.participants).length;

return (
<div className='flex flex-col h-full min-h-0 gap-8px p-8px overflow-y-auto'>
<div className='text-13px font-600'>{t('discussion.title', { defaultValue: '多模型群聊'})}</div>
<div className='text-12px text-t-secondary'>
{t('discussion.flowHint', { defaultValue: '首轮一问多答（并行、互不可见），之后手动继续轮流讨论（互看上下文）。'})}
</div>
<Input.TextArea
value={state.topic}
onChange={(topic) => persist({...stateRef.current, topic})}
placeholder={t('discussion.topicPlaceholder', { defaultValue: '输入同一话题，例如：远程办公是否提升生产力？'})}
autoSize={{ minRows: 2, maxRows: 4}}
/>
<div className='flex gap-6px items-center'>
<Select
value={state.mode}
onChange={(mode: DiscussionMode) => persist({...stateRef.current, mode})}
style={{ width: 110}}
options={MODES.map((mode) => ({ value: mode, label: t(`discussion.mode.${mode}`)}))}
/>
<span className='text-12px text-t-secondary'>{t('discussion.roundCap', { defaultValue: '轮次上限'})}</span>
<Input
type='number'
style={{ width: 64}}
value={String(state.rounds)}
onChange={(value) => {
const parsed = Number(value);
if (Number.isFinite(parsed)) persist({...stateRef.current, rounds: clampRounds(parsed)});
}}
/>
<Button size='small' disabled={state.participants.length === 0 || running} onClick={applyPreset}>
{t('discussion.applyPreset', { defaultValue: '套用角色预设'})}
</Button>
</div>
<div className='flex gap-6px items-center'>
<Select
value={pickerValue}
onChange={setPickerValue}
style={{ flex: 1}}
placeholder={t('discussion.pickModel', { defaultValue: '选择模型'})}
options={availableOptions}
allowClear
/>
<Button type='primary' disabled={!pickerValue} onClick={addParticipant}>
{t('discussion.add', { defaultValue: '添加'})}
</Button>
</div>
<div className='flex flex-col gap-4px'>
{state.participants.map((participant) => (
<div key={participant.id} className='flex items-center gap-6px'>
<Tag size='small' color={participant.muted? 'gray': undefined}>
{`${participant.providerName} / ${participant.model}${participant.muted? ` · ${t('discussion.muted', { defaultValue: '已静音'})}`: ''}`}
</Tag>
<Input
size='small'
style={{ flex: 1}}
placeholder={t('discussion.rolePlaceholder', { defaultValue: '角色（可选，如正方/怀疑派）'})}
value={participant.role?? ''}
onChange={(value) => updateRole(participant.id, value)}
/>
<Button size='mini' disabled={running} onClick={() => toggleMute(participant.id)}>
{participant.muted
? t('discussion.unmute', { defaultValue: '取消静音'})
: t('discussion.mute', { defaultValue: '静音'})}
</Button>
<Button size='mini' status='danger' disabled={running} onClick={() => removeParticipant(participant.id)}>×</Button>
</div>
))}
</div>
<div className='flex gap-6px flex-wrap'>
<Button
type='primary'
loading={running}
disabled={activeCount < 2 || upcoming === null}
onClick={() => void runNextRound()}
>
{upcoming === null
? t('discussion.roundCapReachedShort', { defaultValue: '已达轮次上限'})
: upcoming === 1
? t('discussion.startBlind', { defaultValue: '开始一问多答'})
: `${t('discussion.continueRound', { defaultValue: '继续下一轮'})}（${upcoming}/${state.rounds}）`}
</Button>
<Button disabled={!running} onClick={() => { abortRef.current = true;}}>
{t('discussion.stop', { defaultValue: '停止'})}
</Button>
<Button disabled={state.turns.length === 0 || running} onClick={addTurnsToChat}>
{t('discussion.insert', { defaultValue: '插入会话'})}
</Button>
<Button type='secondary' disabled={state.turns.length === 0 || running} onClick={clearAll}>
{t('discussion.clear', { defaultValue: '清空记录'})}
</Button>
</div>
<div className='text-12px text-t-secondary'>
{`${t('discussion.progress', { defaultValue: '已完成轮次'})} ${done}/${state.rounds} · ` +
`${t('discussion.estimate', { defaultValue: '下一轮预计调用'})} ${estimate.nextRoundCalls} ${t('discussion.calls', { defaultValue: '次'})}` +
(estimate.maxRemainingCalls > estimate.nextRoundCalls
? ` · ${t('discussion.estimateMax', { defaultValue: '续满上限最多再调用'})} ${estimate.maxRemainingCalls} ${t('discussion.calls', { defaultValue: '次'})}`
: '')}
</div>
<div className='flex flex-col gap-8px'>
{state.turns.map((turn) => (
<div key={turn.id} className='rounded-10px border border-solid border-[var(--color-border-2)] p-8px'>
<div className='flex items-center gap-6px mb-4px'>
<Tag size='small' color='arcoblue'>{`R${turn.round}`}</Tag>
{turn.blind? (
<Tag size='small' color='green'>{t('discussion.blindTag', { defaultValue: '独立作答'})}</Tag>
): null}
<span className='text-12px font-600'>{turn.speaker}</span>
</div>
<div className='text-13px whitespace-pre-wrap'>{turn.content}</div>
</div>
))}
</div>
</div>
);
};

export default DiscussionPanel;

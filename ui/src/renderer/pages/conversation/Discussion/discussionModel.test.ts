import { describe, expect, test } from 'bun:test';
import {
  activeParticipants,
  applyRolePreset,
  buildDiscussionPrompt,
  completedRounds,
  emptyDiscussionState,
  estimateCalls,
  nextRound,
  normalizeDiscussionState,
  participantsForRound,
  type DiscussionParticipant,
} from './discussionModel';

const a: DiscussionParticipant = { id: 'p1::a', providerId: 'p1', providerName: 'P1', model: 'a' };
const b: DiscussionParticipant = { id: 'p2::b', providerId: 'p2', providerName: 'P2', model: 'b' };
const c: DiscussionParticipant = { id: 'p3::c', providerId: 'p3', providerName: 'P3', model: 'c' };

describe('discussion model', () => {
  test('empty state is valid and normalizes garbage', () => {
    expect(normalizeDiscussionState(null)).toEqual(emptyDiscussionState());
    expect(normalizeDiscussionState({ topic: 'x', mode: 'nope', rounds: '3', participants: [{ id: 'x' }], turns: [{}] })).toEqual({
      ...emptyDiscussionState(),
      topic: 'x',
    });
  });

  test('normalizes mode and clamps rounds', () => {
    const state = normalizeDiscussionState({ topic: 't', mode: 'debate', rounds: 99, participants: [a, b], turns: [] });
    expect(state.mode).toBe('debate');
    expect(state.rounds).toBe(6);
    expect(state.participants.map((p) => p.id)).toEqual([a.id, b.id]);
  });

  test('all three modes carry the shared transcript into the prompt', () => {
    const transcript = [{
      id: 't1', round: 1, participantId: a.id, speaker: 'P1 / a', model: 'a',
      content: 'First opinion', createdAt: 1,
    }];
    for (const mode of ['discuss', 'debate', 'relay'] as const) {
      const prompt = buildDiscussionPrompt({
        mode, topic: 'Topic', round: 2, rounds: 3, role: 'Pro',
        speakerLabel: 'P2 / b', transcript, turnIndex: 1,
      });
      expect(prompt.system).toContain('Topic');
      expect(prompt.system).toContain('Pro');
      expect(prompt.body).toContain('First opinion');
      expect(prompt.body).toContain('P2 / b');
    }
  });

  test('debate rotates the opening side on even rounds', () => {
    expect(participantsForRound([a, b, c], 'debate', 1).map((p) => p.id)).toEqual([a.id, b.id, c.id]);
    expect(participantsForRound([a, b, c], 'debate', 2).map((p) => p.id)).toEqual([b.id, c.id, a.id]);
    expect(participantsForRound([a, b], 'debate', 2).map((p) => p.id)).toEqual([a.id, b.id]);
    expect(participantsForRound([a, b, c], 'discuss', 2).map((p) => p.id)).toEqual([a.id, b.id, c.id]);
  });

  test('debate last round switches to closing statement', () => {
    const prompt = buildDiscussionPrompt({
      mode: 'debate', topic: 'T', round: 2, rounds: 2, speakerLabel: 'S',
      transcript: [], turnIndex: 1,
    });
    expect(prompt.body).toContain('总结陈词');
  });

  test('blind round-1 prompt hides other answers and carries the role', () => {
    const transcript = [{
      id: 't1', round: 1, participantId: a.id, speaker: 'P1 / a', model: 'a',
      content: 'Secret first opinion', createdAt: 1, blind: true,
    }];
    for (const mode of ['discuss', 'debate', 'relay'] as const) {
      const prompt = buildDiscussionPrompt({
        mode, topic: 'Topic', round: 1, rounds: 3, role: '怀疑派',
        speakerLabel: 'P2 / b', transcript, turnIndex: 2, blind: true,
      });
      expect(prompt.system).toContain('怀疑派');
      expect(prompt.system).not.toContain('Secret first opinion');
      expect(prompt.body).not.toContain('Secret first opinion');
      expect(prompt.body).toContain('Topic');
    }
  });

  test('role presets assign per mode and cycle', () => {
    expect(applyRolePreset([a, b], 'debate').map((p) => p.role)).toEqual(['正方', '反方']);
    expect(applyRolePreset([a, b, c], 'debate').map((p) => p.role)).toEqual(['正方', '反方', '正方']);
    const discuss = applyRolePreset([a, b, c], 'discuss').map((p) => p.role);
    expect(new Set(discuss).size).toBe(3);
    expect(applyRolePreset([a, b], 'relay').map((p) => p.role)).toEqual(['开篇', '承接']);
    // Presets do not mutate the input.
    expect(a.role).toBeUndefined();
  });

  test('muted participants are never called', () => {
    const muted = { ...b, muted: true };
    expect(activeParticipants([a, muted, c]).map((p) => p.id)).toEqual([a.id, c.id]);
    expect(participantsForRound([a, muted, c], 'discuss', 2).map((p) => p.id)).toEqual([a.id, c.id]);
    const state = normalizeDiscussionState({
      topic: 't', mode: 'discuss', rounds: 3, participants: [a, muted], turns: [],
    });
    expect(state.participants[1].muted).toBe(true);
  });

  test('round cap, next round and call estimate bound the cost', () => {
    const turn = (round: number) => ({
      id: `t${round}`, round, participantId: a.id, speaker: 'P1 / a', model: 'a',
      content: 'x', createdAt: round, blind: round === 1 || undefined,
    });
    const fresh = { ...emptyDiscussionState(), rounds: 3, participants: [a, b, { ...c, muted: true }] };
    expect(completedRounds(fresh.turns)).toBe(0);
    expect(nextRound(fresh)).toBe(1);
    expect(estimateCalls(fresh)).toEqual({ nextRoundCalls: 2, maxRemainingCalls: 6 });

    const afterBlind = { ...fresh, turns: [turn(1), turn(1)] };
    expect(nextRound(afterBlind)).toBe(2);
    expect(estimateCalls(afterBlind)).toEqual({ nextRoundCalls: 2, maxRemainingCalls: 4 });

    const capped = { ...fresh, turns: [turn(1), turn(2), turn(3)] };
    expect(nextRound(capped)).toBeNull();
    expect(estimateCalls(capped)).toEqual({ nextRoundCalls: 0, maxRemainingCalls: 0 });
  });
});

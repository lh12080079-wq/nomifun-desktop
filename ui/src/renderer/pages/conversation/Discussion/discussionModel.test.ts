import { describe, expect, test } from 'bun:test';
import {
  buildDiscussionPrompt,
  emptyDiscussionState,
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
});

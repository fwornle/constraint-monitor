/**
 * Who may activate a skill.
 *
 * The hook reads skill activations from the session transcript. These tests
 * pin down that a Skill call or a slash command the human typed counts, and
 * that a tag arriving through any other channel (tool results, sub-agent
 * hand-backs) does not. Overrides are not read from the transcript at all
 * (guard-grants.js).
 */

import { test, describe } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  readTranscriptTail,
  activeSkillsFromTranscript,
} from '../src/hooks/session-transcript.js';

const NOW = Date.parse('2026-11-07T12:00:00Z');
const at = (minutesAgo) => new Date(NOW - minutesAgo * 60_000).toISOString();

const human = (text, minutesAgo = 1) => ({
  type: 'user', turnOrigin: 'human', promptSource: 'typed', timestamp: at(minutesAgo),
  message: { role: 'user', content: text },
});
const peer = (text) => ({
  type: 'user', isMeta: true, turnOrigin: 'peer', promptSource: 'system', timestamp: at(1),
  message: { role: 'user', content: text },
});
const toolResult = (text) => ({
  type: 'user', timestamp: at(1),
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: text }] },
});
const skillCall = (skill, minutesAgo = 1) => ({
  type: 'assistant', timestamp: at(minutesAgo),
  message: { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'Skill', input: { skill } }] },
});

describe('activeSkillsFromTranscript', () => {
  test('a Skill tool call activates the skill for 30 minutes', () => {
    const skills = activeSkillsFromTranscript([skillCall('documentation-style', 10)], NOW);
    assert.ok(skills['documentation-style']);
    assert.deepStrictEqual(activeSkillsFromTranscript([skillCall('documentation-style', 31)], NOW), {});
  });

  test('a slash command the human typed activates the skill', () => {
    const skills = activeSkillsFromTranscript(
      [human('<command-name>/documentation-style</command-name>')], NOW);
    assert.ok(skills['documentation-style']);
  });

  test('a command tag quoted in a tool result or peer message does not', () => {
    const tag = '<command-name>/documentation-style</command-name>';
    assert.deepStrictEqual(activeSkillsFromTranscript([toolResult(tag), peer(tag)], NOW), {});
  });
});

describe('readTranscriptTail', () => {
  test('parses JSONL, skips corrupt lines, survives a missing file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'transcript-'));
    const path = join(dir, 't.jsonl');
    writeFileSync(path, `${JSON.stringify(human('a'))}\n{not json\n${JSON.stringify(human('b'))}\n`);
    assert.strictEqual(readTranscriptTail(path).length, 2);
    assert.deepStrictEqual(readTranscriptTail(join(dir, 'missing.jsonl')), []);
    assert.deepStrictEqual(readTranscriptTail(undefined), []);
  });

  test('a window that starts mid-record drops the partial first line', () => {
    const dir = mkdtempSync(join(tmpdir(), 'transcript-'));
    const path = join(dir, 't.jsonl');
    const line = JSON.stringify(human('earlier'));
    writeFileSync(path, `${line}\n${JSON.stringify(human('later'))}\n`);
    const entries = readTranscriptTail(path, line.length - 5 + 1 + JSON.stringify(human('later')).length + 1);
    assert.strictEqual(entries.length, 1);
    assert.strictEqual(entries[0].message.content, 'later');
  });
});

import { describe, expect, it } from 'vitest';
import { firstWordIndex, isVocabText, rovingWordStop, sentenceAt, tokenizeVocabText } from './vocab-cue-text';

const source = 'The river. Heron waits!';
const tokens = tokenizeVocabText(source);

describe('vocab reading text', () => {
  it('切分保留原文，单词小写归一', () => {
    expect(tokens.map(token => token.raw).join('')).toBe('The river. Heron waits!');
    expect(tokens.filter(token => token.kind === 'word').map(token => token.kind === 'word' && token.word)).toEqual(['the', 'river', 'heron', 'waits']);
    expect(tokens.filter(token => token.kind === 'word').map(token => token.kind === 'word' && token.index)).toEqual([0, 4, 11, 17]);
    expect(tokens.map(token => token.kind === 'text' ? token.raw : source.slice(token.index, token.index + token.raw.length)).join('')).toBe(source);
    expect(firstWordIndex(tokens)).toBe(0);
    expect(firstWordIndex(tokenizeVocabText('。'))).toBe(-1);
  });

  it('漫游焦点只在词之间移动，首尾夹紧，非导航键不处理', () => {
    expect(rovingWordStop(tokens, 2, 'ArrowRight')).toBe(4);
    expect(rovingWordStop(tokens, 2, 'ArrowLeft')).toBe(0);
    expect(rovingWordStop(tokens, 0, 'ArrowLeft')).toBe(0);
    expect(rovingWordStop(tokens, 6, 'ArrowRight')).toBe(6);
    expect(rovingWordStop(tokens, 2, 'Home')).toBe(0);
    expect(rovingWordStop(tokens, 2, 'End')).toBe(6);
    expect(rovingWordStop(tokens, 2, 'Enter')).toBeNull();
    expect(rovingWordStop(tokens, 3, 'ArrowRight')).toBe(0);
    expect(rovingWordStop([], 0, 'ArrowRight')).toBeNull();
  });

  it('只接管英文纯文本；原句按被点词的偏移截取，不误命中子串或同词', () => {
    expect(isVocabText('The river is cold.')).toBe(true);
    expect(isVocabText('这条河很冷。')).toBe(false);
    expect(isVocabText('Use $x^2$ here.')).toBe(false);
    expect(sentenceAt('The pan is hot. An apple waits.', 16, 'An')).toBe('An apple waits.');
    expect(sentenceAt('The pan is hot. An apple waits.', 16, 'pan')).toBe('');
    expect(sentenceAt('A river. Another river.', 17, 'river')).toBe('Another river.');
  });
});

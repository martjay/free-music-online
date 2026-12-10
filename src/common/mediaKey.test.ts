import assert from 'node:assert/strict';
import test from 'node:test';
import { isUnwantedVariant } from './mediaKey.ts';

test('DJ and remix titles are not the original recording', () => {
    assert.equal(isUnwantedVariant('偏偏喜欢你', '偏偏喜欢你（DJ版）'), true);
    assert.equal(isUnwantedVariant('偏偏喜欢你', '偏偏喜欢你 Remix'), true);
    assert.equal(isUnwantedVariant('偏偏喜欢你', '偏偏喜欢你'), false);
});

test('a live original keeps its own live mark', () => {
    assert.equal(isUnwantedVariant('Hello (Live)', 'Hello (Live)'), false);
    assert.equal(isUnwantedVariant('Hello', 'Hello (Live)'), true);
});

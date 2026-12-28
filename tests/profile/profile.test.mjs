import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validName } from '../../src/features/passport/validName.ts';

test('international names and exact code point limit', () => {
  for (const name of ['Çağrı', '李', 'O’Connor', 'عبد الله', 'हिन्दी', 'Nguyễn', 'Аня', 'José', '𠮷'.repeat(64)])
    assert.equal(validName(name), true, name);
  for (const name of ['', ' ', ' A', 'A ', '123', 'A\n', 'A\u202E', 'A<script>', 'a'.repeat(65), '李'.repeat(65)])
    assert.equal(validName(name), false, name);
});

test('all web locales expose the form', () => {
  for (const language of 'en tr ar fr de sv fi es pt ja ko zh ru'.split(' ')) {
    const source = readFileSync('src/core/language/locales/' + language + '.ts', 'utf8');
    for (const key of ['editProfile','firstName','lastName','saveChanges','cancelEdit','invalidName'])
      assert.equal(source.split('"profile.' + key + '"').length, 2);
  }
});

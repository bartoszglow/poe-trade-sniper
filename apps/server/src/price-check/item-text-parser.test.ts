import { describe, expect, it } from 'vitest';
import { looksLikeItemText } from './item-text-parser.js';

describe('looksLikeItemText', () => {
  it('tells an item from stray clipboard text', () => {
    expect(looksLikeItemText('Item Class: Rings\nRarity: Rare\nDoom Loop\nSapphire Ring')).toBe(
      true,
    );
    expect(looksLikeItemText('meet me at 5, bring the keys')).toBe(false);
  });
});

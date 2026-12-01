import { describe, expect, it } from 'vitest';
import { FOLLOW_BOTTOM_PX, isAtBottom, shouldFollowBottom } from './scroll.ts';

describe('isAtBottom', () => {
  it('末尾にいれば true', () => {
    expect(isAtBottom({ scrollTop: 9000, scrollHeight: 10000, clientHeight: 1000 })).toBe(true);
  });

  it('下端から FOLLOW_BOTTOM_PX 以内なら true、それより上なら false', () => {
    expect(isAtBottom({ scrollTop: 9000 - FOLLOW_BOTTOM_PX, scrollHeight: 10000, clientHeight: 1000 })).toBe(true);
    expect(isAtBottom({ scrollTop: 9000 - FOLLOW_BOTTOM_PX - 1, scrollHeight: 10000, clientHeight: 1000 })).toBe(false);
  });

  it('内容が画面に収まっていれば true', () => {
    expect(isAtBottom({ scrollTop: 0, scrollHeight: 500, clientHeight: 500 })).toBe(true);
    expect(isAtBottom({ scrollTop: 0, scrollHeight: 0, clientHeight: 0 })).toBe(true);
  });

  it('小数の scrollTop で 1px 未満残っても末尾とみなす', () => {
    expect(isAtBottom({ scrollTop: 0.4, scrollHeight: 10, clientHeight: 9 })).toBe(true);
  });
});

describe('shouldFollowBottom', () => {
  // 40000px の会話の末尾 (画面は 1000px)
  const bottom = { scrollTop: 39000, scrollHeight: 40000, clientHeight: 1000 };

  it('末尾から上へ動かしたら、長い会話で末尾の近くにいても追従を止める', () => {
    // Arrange: ホイール 1 回ぶん (80px) 上へ。旧ロジック (下部 5% = 2000px) では追従のままだった
    const metrics = { ...bottom, scrollTop: 39000 - 80 };
    // Act
    const following = shouldFollowBottom(true, bottom, metrics);
    // Assert
    expect(following).toBe(false);
  });

  it('末尾から少しだけ (FOLLOW_BOTTOM_PX 以内) 上へ動かしても止める (再開の範囲に閉じ込めない)', () => {
    expect(shouldFollowBottom(true, bottom, { ...bottom, scrollTop: 39000 - 10 })).toBe(false);
  });

  it('途中から更に上へ動かしても止めたまま', () => {
    const previous = { ...bottom, scrollTop: 20000 };
    expect(shouldFollowBottom(false, previous, { ...bottom, scrollTop: 19000 })).toBe(false);
  });

  it('止めた後、下端まで戻ったら再開する', () => {
    const previous = { ...bottom, scrollTop: 38000 };
    expect(shouldFollowBottom(false, previous, { ...bottom, scrollTop: 39000 - FOLLOW_BOTTOM_PX })).toBe(true);
  });

  it('止めた後、下へ動かしても下端に届いていなければ再開しない', () => {
    const previous = { ...bottom, scrollTop: 20000 };
    expect(shouldFollowBottom(false, previous, { ...bottom, scrollTop: 38000 })).toBe(false);
  });

  it('追従中に内容が増えても (scrollTop は変わらない) 追従を続ける', () => {
    expect(shouldFollowBottom(true, bottom, { ...bottom, scrollHeight: 41000 })).toBe(true);
  });

  it('アプリ自身が末尾へ送った時 (scrollTop が増えて末尾に着く) は追従のまま', () => {
    const previous = { ...bottom, scrollHeight: 41000 };
    expect(shouldFollowBottom(true, previous, { ...bottom, scrollTop: 40000, scrollHeight: 41000 })).toBe(true);
  });

  it('末尾で内容が縮んで scrollTop が切り詰められた時は、上へ動かしたとは見ない', () => {
    // Arrange: 末尾の 300px 上でツールの項目を閉じて、内容が 40000px から 30000px に縮み、末尾に切り詰められた
    const previous = { ...bottom, scrollTop: 38700 };
    const metrics = { ...bottom, scrollTop: 29000, scrollHeight: 30000 };
    // Act / Assert
    expect(shouldFollowBottom(true, previous, metrics)).toBe(true);
  });

  it('ウィンドウが伸びて scrollTop が切り詰められた時は、上へ動かしたとは見ない', () => {
    // Arrange: 末尾で画面が 1000px から 1200px になり、scrollTop が 39000 から 38800 に切り詰められた
    const metrics = { ...bottom, scrollTop: 38800, clientHeight: 1200 };
    // Act / Assert
    expect(shouldFollowBottom(true, bottom, metrics)).toBe(true);
  });

  it('末尾の少し上でウィンドウが伸びて末尾に切り詰められた時も、上へ動かしたとは見ない', () => {
    // Arrange: 末尾の 100px 上で画面が 1000px から 1200px になり、上限 (38800) に切り詰められた
    const previous = { ...bottom, scrollTop: 38900 };
    const metrics = { ...bottom, scrollTop: 38800, clientHeight: 1200 };
    // Act / Assert
    expect(shouldFollowBottom(false, previous, metrics)).toBe(true);
  });

  it('末尾を行き過ぎて (rubber band) 戻った時は、上へ動かしたとは見ない', () => {
    const previous = { ...bottom, scrollTop: 39020 };
    expect(shouldFollowBottom(true, previous, bottom)).toBe(true);
  });

  it('止めている間に内容が縮んで scrollTop が減っても、下端に届いていなければ再開しない', () => {
    // 途中を読んでいる時に上の項目を閉じ、ブラウザが見えている場所を保つために scrollTop を減らした
    const previous = { ...bottom, scrollTop: 20000 };
    expect(shouldFollowBottom(false, previous, { ...bottom, scrollTop: 19000, scrollHeight: 39000 })).toBe(false);
  });

  it('末尾での 1px 未満の減りは動いたとみなさない', () => {
    expect(shouldFollowBottom(true, bottom, { ...bottom, scrollTop: 38999.6 })).toBe(true);
  });
});

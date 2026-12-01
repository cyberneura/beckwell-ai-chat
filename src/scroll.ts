// 会話の末尾を読んでいるかどうか (CYBERNEURA-DEV-1116)。
//
// 新しい項目やストリーミングの描画で末尾へ送るのは、利用者が末尾を読んでいる時だけにする。
// 位置 (下部の何 % か) では決めない。長い会話では「末尾の近く」が数画面ぶんになり、
// ホイール 1 回では抜けられずに、次の描画で末尾へ引き戻されるため。
// 代わりに、利用者が上へ動かしたら追従を止め、下端まで戻ったら再開する。

// 下端からこの px 以内に戻ったら追従を再開する
export const FOLLOW_BOTTOM_PX = 32;

export interface ScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

function maxScrollTop({ scrollHeight, clientHeight }: ScrollMetrics): number {
  return scrollHeight - clientHeight;
}

function distanceToBottom(metrics: ScrollMetrics): number {
  return maxScrollTop(metrics) - metrics.scrollTop;
}

export function isAtBottom(metrics: ScrollMetrics, threshold = FOLLOW_BOTTOM_PX): boolean {
  return distanceToBottom(metrics) <= threshold;
}

// 末尾にいる (行き過ぎた分を含む)。高解像度の画面では scrollTop が小数になり、末尾でも 1px 未満の差が残る
function isAtEnd(metrics: ScrollMetrics): boolean {
  return distanceToBottom(metrics) <= 1;
}

// scroll イベントのたびに、前回の位置と比べて追従するかを決める。
// scrollTop が減ったら、利用者が上へ動かした (ホイール・トラックパッド・スクロールバーのドラッグ・PageUp) とみなす。
// アプリ自身が上へ送るのは会話の検索で一致へ移る時だけで、その時に止まるのは意図どおり (検索を閉じた後も一致の位置に留まる)。
// ただし、内容が縮んだ時 (ツールの項目を閉じた時) やウィンドウが伸びた時はブラウザが scrollTop を末尾へ切り詰め、
// トラックパッドで末尾を行き過ぎた (rubber band) 時は末尾へ戻る。どちらも scrollTop が減るが、利用者が上へ動かしたのではない
export function shouldFollowBottom(following: boolean, previous: ScrollMetrics, metrics: ScrollMetrics): boolean {
  const movedUp = metrics.scrollTop < previous.scrollTop;
  const settledAtEnd = isAtEnd(metrics) && (isAtEnd(previous) || maxScrollTop(metrics) < maxScrollTop(previous));
  if (movedUp && !settledAtEnd) return false;
  if (isAtBottom(metrics)) return true;
  return following;
}

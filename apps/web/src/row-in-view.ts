/** 一行相对列表可见范围的位置。start 是上缘到上沿，end 是下缘超出下沿多少，height 是可见范围的高度。 */
export type RowSpot = { start: number; end: number; height: number };

/** 这一行露出多少，0 是看不见，1 是整行可见。 */
export function shownShare({ start, end, height }: RowSpot) {
  const size = end + height - start;
  return size > 0 ? Math.max(0, Math.min(end, 0) + height - Math.max(start, 0)) / size : 0;
}

/** 列表变矮、换行变了或上面插进新行后，要滚多少才能照原来露出那么多。没有少露就不滚。 */
export function keepShown(spot: RowSpot, share: number) {
  const { start, end, height } = spot;
  const size = end + height - start;
  const want = Math.min(share * size, height);
  if (shownShare(spot) * size >= want - 0.5) return 0;
  return end > 0 ? start - height + want : end + height - want;
}

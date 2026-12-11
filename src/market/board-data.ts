export const EXCHANGES = ['sh', 'sz', 'bj'] as const;
export type Exchange = (typeof EXCHANGES)[number];

interface BoardItem {
  code: string;
  name: string;
}

export interface StockItem extends BoardItem {
  exchange: Exchange;
  changePercent: number;
}
export interface StockQuote extends StockItem {
  direction: number;
}
export interface IndustryItem extends BoardItem {
  changePercent: number;
}
export interface FlowItem extends BoardItem {
  netInflowYuan: number;
}

export interface BoardSnapshot<T> {
  rows: T[];
  excluded: number;
  quoteTime: number | null;
}

import type { PageData } from '../../src/ui/page.ts';

export const dataOf = (html: string): PageData =>
  JSON.parse(/<script type="application\/json" id="data">(.*?)<\/script>/su.exec(html)![1]!);

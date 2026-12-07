import { Controller, Get, Inject, Query } from '@nestjs/common';
import { z } from 'zod';
import { parseOrBadRequest } from '../api/request-validation.js';
import type { StatDef } from './dictionary-schema.js';
import { TradeDataService } from './trade-data.service.js';

const statLookupSchema = z.object({
  contains: z.string().min(2),
  type: z.string().min(1).optional(),
});
const MAX_MATCHES = 40;

/** Finds trade stat ids by their display text — needed to hand-build a query. */
@Controller()
export class TradeStatsController {
  constructor(@Inject(TradeDataService) private readonly tradeData: TradeDataService) {}

  @Get('trade-data/stats')
  async find(@Query() query: unknown): Promise<Array<Pick<StatDef, 'id' | 'text' | 'type'>>> {
    const { contains, type } = parseOrBadRequest(statLookupSchema, query);
    const dictionary = await this.tradeData.getDictionary();
    const needle = contains.toLowerCase();
    return (dictionary?.stats ?? [])
      .filter((stat) => stat.text.toLowerCase().includes(needle))
      .filter((stat) => type === undefined || stat.type === type)
      .slice(0, MAX_MATCHES)
      .map((stat) => ({ id: stat.id, text: stat.text, type: stat.type }));
  }
}

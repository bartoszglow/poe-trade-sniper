import { Body, Controller, Inject, Post } from '@nestjs/common';
import { z } from 'zod';
import type { SearchRuntimeInfo } from '@poe-sniper/shared';
import { QuerySearchService } from '../search/query-search.service.js';
import { detectionModeFields } from './detection-mode.schema.js';
import { parseOrBadRequest } from './request-validation.js';

const querySearchSchema = z.object({
  query: z.record(z.string(), z.unknown()),
  league: z.string().min(1),
  label: z.string().min(1).max(80),
  ...detectionModeFields,
});

@Controller()
export class QuerySearchController {
  constructor(@Inject(QuerySearchService) private readonly querySearch: QuerySearchService) {}

  @Post('searches/from-query')
  async create(@Body() body: unknown): Promise<SearchRuntimeInfo> {
    return this.querySearch.createAndWatch(parseOrBadRequest(querySearchSchema, body));
  }
}

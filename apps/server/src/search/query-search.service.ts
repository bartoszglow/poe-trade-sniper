import { randomUUID } from 'node:crypto';
import {
  BadGatewayException,
  BadRequestException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
} from '@nestjs/common';
import type { DetectionMode, SearchRuntimeInfo } from '@poe-sniper/shared';
import { NoSessionError, TradeApiClient } from '../trade-api/trade-api.client.js';
import { SearchManager } from './search-manager.js';

export interface QuerySearchRequest {
  /** Raw trade2 query object, as the trade site itself would POST it. */
  query: Record<string, unknown>;
  league: string;
  label: string;
  detectionMode?: DetectionMode;
  calmIntervalMinutes?: number;
}

/**
 * Turns a hand-built trade query into a watched search: mint the id on the trade
 * site, then hand it to the ordinary add path. Auto-travel and Buy are never
 * armed here — they stay an explicit per-search act of the operator.
 */
@Injectable()
export class QuerySearchService {
  constructor(
    @Inject(TradeApiClient) private readonly tradeApi: TradeApiClient,
    @Inject(SearchManager) private readonly searchManager: SearchManager,
  ) {}

  async createAndWatch(request: QuerySearchRequest): Promise<SearchRuntimeInfo> {
    const searchId = await this.mintSearchId(request);
    return this.searchManager.add(searchId, {
      league: request.league,
      label: request.label,
      autoTravel: false,
      autoBuy: false,
      purchaseMode: null,
      detectionMode: request.detectionMode,
      calmIntervalMinutes: request.calmIntervalMinutes,
    });
  }

  private async mintSearchId({ query, league }: QuerySearchRequest): Promise<string> {
    let created;
    try {
      created = await this.tradeApi.createSearch(
        'poe2',
        league,
        { query, sort: { price: 'asc' } },
        randomUUID(),
      );
    } catch (error) {
      if (error instanceof NoSessionError) throw new BadRequestException(error.message);
      throw error;
    }
    if (created.rateLimited) {
      throw new HttpException('trade site rate limit — retry later', HttpStatus.TOO_MANY_REQUESTS);
    }
    if (created.id === null) throw new BadGatewayException('trade site returned no search id');
    return created.id;
  }
}

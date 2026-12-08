import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  Body,
  Controller,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  Post,
} from '@nestjs/common';
import { z } from 'zod';
import { toListingRow, type ListingRow } from '../items/listing-row.js';
import { NoSessionError, TradeApiClient } from '../trade-api/trade-api.client.js';
import { parseOrBadRequest } from './request-validation.js';

const readSchema = z.object({
  query: z.record(z.string(), z.unknown()),
  league: z.string().min(1),
  order: z.enum(['newest', 'oldest']).default('newest'),
  /** Listing ids the caller already has: skipped, to spare the fetch budget. */
  known: z.array(z.string()).max(5_000).default([]),
});

/** One trade search returns at most this many ids. */
const MAX_RESULTS = 100;

/**
 * Runs a query once and returns what is listed — nothing is watched or saved.
 * A caller with more than 100 results narrows the query or reads both orders.
 */
@Controller()
export class ListingsController {
  constructor(@Inject(TradeApiClient) private readonly tradeApi: TradeApiClient) {}

  @Post('listings/read')
  @HttpCode(HttpStatus.OK)
  async read(@Body() body: unknown): Promise<{ total: number; listings: ListingRow[] }> {
    const { query, league, order, known } = parseOrBadRequest(readSchema, body);
    let result;
    try {
      result = await this.tradeApi.searchAndFetch(
        'listing read',
        {
          realm: 'poe2',
          league,
          query: { query, sort: { indexed: order === 'newest' ? 'desc' : 'asc' } },
          limit: MAX_RESULTS,
          deferrable: true,
          known,
        },
        randomUUID(),
      );
    } catch (error) {
      if (error instanceof NoSessionError) throw new BadRequestException(error.message);
      throw error;
    }
    if (result.rateLimited) {
      throw new HttpException('trade site rate limit — retry later', HttpStatus.TOO_MANY_REQUESTS);
    }
    return { total: result.total, listings: result.entries.map(toListingRow) };
  }
}

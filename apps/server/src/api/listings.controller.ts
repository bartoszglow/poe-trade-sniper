import { randomUUID } from 'node:crypto';
import {
  BadGatewayException,
  BadRequestException,
  Body,
  Controller,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  Post,
  ServiceUnavailableException,
} from '@nestjs/common';
import { z } from 'zod';
import { toListingRow, type ListingRow } from '../items/listing-row.js';
import {
  BusyError,
  GuardTrippedError,
  NoSessionError,
  TradeApiClient,
  TradeApiError,
} from '../trade-api/trade-api.client.js';
import { parseOrBadRequest } from './request-validation.js';

const readSchema = z.object({
  query: z.record(z.string(), z.unknown()),
  league: z
    .string()
    .min(1)
    .max(100)
    .refine((league) => league !== '.' && league !== '..'),
  order: z.enum(['newest', 'oldest']).default('newest'),
  /** Listing ids the caller already has: skipped, to spare the fetch budget. */
  known: z.array(z.string().max(128)).max(1_000).default([]),
});

function toHttpError(error: unknown): unknown {
  if (error instanceof NoSessionError) return new BadRequestException(error.message);
  if (error instanceof GuardTrippedError || error instanceof BusyError) {
    return new ServiceUnavailableException(error.message);
  }
  if (error instanceof TradeApiError && error.status >= 400 && error.status < 500) {
    return new BadRequestException(error.message);
  }
  return error;
}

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
      throw toHttpError(error);
    }
    if (result.rateLimited) {
      throw new HttpException('trade site rate limit — retry later', HttpStatus.TOO_MANY_REQUESTS);
    }
    // GGG answers null for a listing sold meanwhile, and nothing but nulls for a
    // query it does not accept (api-notes 2026-07-05).
    const entries = result.entries.filter((entry) => entry !== null);
    if (result.entries.length > 0 && entries.length === 0) {
      throw new BadGatewayException('trade site returned no listing — is the query valid?');
    }
    return { total: result.total, listings: entries.map(toListingRow) };
  }
}

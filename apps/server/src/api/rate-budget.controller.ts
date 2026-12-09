import { Controller, Get, Inject } from '@nestjs/common';
import type { RateBudget } from '@poe-sniper/shared';
import { RateLimitGovernor } from '../ratelimit/rate-limit-governor.js';
import { SearchManager } from '../search/search-manager.js';

/** Read-only view of local counters; asking costs no GGG request. */
@Controller('rate-budget')
export class RateBudgetController {
  constructor(
    @Inject(RateLimitGovernor) private readonly governor: RateLimitGovernor,
    @Inject(SearchManager) private readonly searchManager: SearchManager,
  ) {}

  @Get()
  budget(): RateBudget {
    return this.governor.budgetReport(
      new Set(this.searchManager.list().map((search) => search.id)),
    );
  }
}

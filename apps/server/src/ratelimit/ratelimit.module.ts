import { Global, Module } from '@nestjs/common';
import { LockoutStore } from './lockout-store.js';
import { RateLimitGovernor } from './rate-limit-governor.js';

@Global()
@Module({
  providers: [LockoutStore, RateLimitGovernor],
  exports: [RateLimitGovernor],
})
export class RateLimitModule {}

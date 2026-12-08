import type { ItemDetail } from '@poe-sniper/shared';
import { normalizeItemDetail } from './item-normalizer.js';

/**
 * One /api/trade2/fetch entry as a row of "what is listed, how many, and where":
 * what an inventory of one's own public tabs needs, and nothing that could be
 * used to travel or whisper.
 */
export interface ListingRow {
  id: string;
  name: string;
  typeLine: string;
  stackSize: number;
  /** TODO(verify): `listing.stash` observed on fetch results 2026-12-08. */
  tab: string | null;
  x: number | null;
  y: number | null;
  price: { amount: number; currency: string } | null;
  indexedAt: string | null;
  /** Mods and properties, the same shape detection stores. */
  item: ItemDetail | null;
}

export function toListingRow(entry: unknown): ListingRow {
  const record = (entry ?? {}) as {
    id?: string;
    item?: { name?: string; typeLine?: string; stackSize?: number };
    listing?: {
      price?: { amount?: number; currency?: string } | null;
      stash?: { name?: string; x?: number; y?: number } | null;
      indexed?: string;
    } | null;
  };
  const price = record.listing?.price;
  return {
    id: record.id ?? '(unknown)',
    name: record.item?.name ?? '',
    typeLine: record.item?.typeLine ?? '',
    stackSize: record.item?.stackSize ?? 1,
    tab: record.listing?.stash?.name ?? null,
    x: record.listing?.stash?.x ?? null,
    y: record.listing?.stash?.y ?? null,
    price: price?.amount != null ? { amount: price.amount, currency: price.currency ?? '?' } : null,
    indexedAt: record.listing?.indexed ?? null,
    item: normalizeItemDetail(record.item),
  };
}

import { Store } from "@subsquid/typeorm-store";
import {
  AccountBalance,
  AdminChange,
  BridgeEvent,
  Coin,
  CurveCandle,
  CurveLaunch,
  CurveTrade,
  Factory,
  MemcoinFactoryEvent,
  Transfer,
} from "../model";

// PostgreSQL int4 and GraphQL Int share a signed upper bound. Reject the
// complete batch before saving any rows, including derived heights and counts.
function checkCounters<T>(rows: Iterable<T>, ...fields: (keyof T)[]) {
  for (const row of rows) {
    for (const field of fields) {
      const value = row[field];
      if (value == null) continue;
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 0x7fff_ffff) {
        throw new RangeError(`Indexer counter ${String(field)} outside 0..2147483647. Check source and schema before replay.`);
      }
    }
  }
}

/**
 * Rows to write at the end of a batch. Updated entities are keyed by id, so an entity touched
 * many times is written once with its last state, and recording an update costs O(1) whatever
 * the size of the batch (catch-up and re-index batches touch many thousands of rows).
 */
export class BatchService {
  private factory: Factory | null = null;
  private coins = new Map<string, Coin>();
  private transfers: Transfer[] = [];
  private events: MemcoinFactoryEvent[] = [];
  private bridgeEvents = new Map<string, BridgeEvent>();
  private accountBalances = new Map<string, AccountBalance>();
  private curveLaunches = new Map<string, CurveLaunch>();
  private curveTrades = new Map<string, CurveTrade>();
  private curveCandles = new Map<string, CurveCandle>();
  private adminChanges = new Map<string, AdminChange>();

  private coinsToRemove: Coin[] = [];

  constructor(private readonly store: Store) {}

  async saveAll() {
    checkCounters(this.coins.values(), "holders", "adminCount", "decimals");
    checkCounters(this.transfers, "blockNumber");
    checkCounters(this.events, "blockNumber");
    checkCounters(this.bridgeEvents.values(), "blockNumber");
    checkCounters(this.curveLaunches.values(), "lastSeq", "tradeCount", "createdAtBlock",
      "snipeUntilBlock", "snipeWindowBlocks", "progressBps", "snipeMaxBuyBps", "creatorMaxBps");
    checkCounters(this.curveTrades.values(), "seq", "blockNumber");
    checkCounters(this.curveCandles.values(), "interval", "trades");
    checkCounters(this.adminChanges.values(), "eta", "expiresAt", "queuedBlock", "resolvedBlock");
    await this.store.save([...this.coins.values()]);
    if (this.factory) {
      await this.store.save(this.factory);
    }
    // Launches reference coins; trades and candles reference launches.
    await this.store.save([...this.curveLaunches.values()]);
    await this.store.save([...this.curveTrades.values()]);
    await this.store.save([...this.curveCandles.values()]);
    await Promise.all([
      this.store.save([...this.accountBalances.values()]),
      this.store.save(this.transfers),
      this.store.save(this.events),
      this.store.save([...this.bridgeEvents.values()]),
      this.store.save([...this.adminChanges.values()]),
    ]);
    // Keep deletions in the processor's transaction and change tracker. Each
    // removed page shrinks the remaining set, so an offset would skip rows.
    const take = 5_000;
    for (const coin of this.coinsToRemove) {
      for (const entity of [Transfer, AccountBalance] as const) {
        for (;;) {
          const rows = await this.store.find<Transfer | AccountBalance>(entity, {
            where: { coin: { id: coin.id } },
            take,
          });
          if (rows.length) await this.store.remove(rows);
          if (rows.length < take) break;
        }
      }
      await this.store.remove(coin);
    }
    this.clearAll();
  }

  clearAll() {
    this.coins = new Map();
    this.transfers = [];
    this.events = [];
    this.bridgeEvents = new Map();
    this.accountBalances = new Map();
    this.coinsToRemove = [];
    this.curveLaunches = new Map();
    this.curveTrades = new Map();
    this.curveCandles = new Map();
    this.adminChanges = new Map();
    this.factory = null;
  }

  addCurveLaunch(launch: CurveLaunch) {
    this.curveLaunches.set(launch.id, launch);
  }

  addCurveTrade(trade: CurveTrade) {
    this.curveTrades.set(trade.id, trade);
  }

  addCurveCandle(candle: CurveCandle) {
    this.curveCandles.set(candle.id, candle);
  }

  addAdminChange(change: AdminChange) {
    this.adminChanges.set(change.id, change);
  }

  addCoinUpdate(coin: Coin) {
    this.coins.set(coin.id, coin);
  }

  addBalanceUpdate(balance: AccountBalance) {
    this.accountBalances.set(balance.id, balance);
  }

  addTransfer(transfer: Transfer) {
    this.transfers.push(transfer);
  }

  addEvent(event: MemcoinFactoryEvent) {
    this.events.push(event);
  }

  addBridgeEvent(event: BridgeEvent) {
    this.bridgeEvents.set(event.id, event);
  }

  addFactory(factory: Factory) {
    this.factory = factory;
  }

  removeCoin(coin: Coin) {
    this.coinsToRemove.push(coin);
  }
}

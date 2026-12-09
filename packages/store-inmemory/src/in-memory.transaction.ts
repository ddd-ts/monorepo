import { TransactionPerformer } from "@ddd-ts/core";
import {
  InMemoryDatabase,
  InMemoryUnderlyingTransaction,
} from "./store/in-memory.database";

export class InMemoryTransaction {
  commitListeners: (() => void)[] = [];

  constructor(public readonly transaction: InMemoryUnderlyingTransaction) {}

  counter = -1;

  increment() {
    this.counter++;
    return this.counter;
  }

  onCommit(callback: () => void) {
    this.commitListeners.push(callback);
  }

  async executeCommitListeners() {
    await Promise.all(this.commitListeners.map((cb) => cb()));
  }

  rollbackListeners: (() => void)[] = [];

  onRollback(callback: () => void) {
    this.rollbackListeners.push(callback);
  }

  executeRollbackListeners() {
    for (const listener of this.rollbackListeners) listener();
  }
}

export class InMemoryTransactionPerformer extends TransactionPerformer<InMemoryTransaction> {
  constructor(db: InMemoryDatabase) {
    super((effect) => db.transactionally((trx) => effect(trx)));
  }
}

export class FakeInMemoryTransactionPerformer extends TransactionPerformer<InMemoryTransaction> {
  constructor() {
    super((effect) => effect(new InMemoryTransaction(null as any)));
  }
}

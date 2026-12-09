export type TransactionEffect<Result, T extends Transaction = Transaction> = (
  transaction: T,
) => Promise<Result>;

export type CommitListener = () => void;

export type RollbackListener = () => void;

export type Transaction = {
  onCommit(listener: CommitListener): void;
  executeCommitListeners(): Promise<void>;

  /**
   * Called when this attempt does not commit: the database retries the effect
   * with a new transaction, or the transaction fails. Undoes what the effect
   * changed in memory for a commit that did not happen.
   */
  onRollback(listener: RollbackListener): void;
  executeRollbackListeners(): void;

  /**
   * Each transaction maintains a counter that can be incremented to provide
   * a unique number for each operation within the transaction.
   * This is useful for assigning sequential revision to events in event lakes.
   */
  increment(): number;
};

export abstract class TransactionPerformer<
  T extends Transaction = Transaction,
> {
  constructor(
    private readonly createTransaction: <Result>(
      effect: TransactionEffect<Result, T>,
      trx?: T,
    ) => Promise<Result>,
  ) {}

  async perform<Result>(effect: TransactionEffect<Result, T>) {
    let attempt: T | undefined;
    const committed = await this.createTransaction(async (trx) => {
      attempt?.executeRollbackListeners();
      attempt = trx;
      return [await effect(trx), trx] as const;
    }).catch((error: unknown) => {
      attempt?.executeRollbackListeners();
      throw error;
    });
    const [result, trx] = committed;
    await trx.executeCommitListeners();
    return result;
  }

  async performWith(trx: T | undefined, effect: TransactionEffect<void, T>) {
    if (trx) {
      return effect(trx);
    }
    return this.perform(effect);
  }

  /** @deprecated use .perform instead */
  transactionnally = this.perform.bind(this);
}

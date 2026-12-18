import { FirestoreProjector, FirestoreQueueStore } from "../firestore.projector";
import { caseFixture } from "../testkit/case-fixture";

const test = caseFixture("Enqueue", {
  projector: {
    retry: { attempts: 2, minDelay: 1, maxDelay: 1 },
    enqueue: { batchSize: 1 },
  },
});

class UnavailableQueue extends FirestoreQueueStore {
  failures = 0;

  override async enqueue(...args: Parameters<FirestoreQueueStore["enqueue"]>) {
    if (this.failures > 0) {
      this.failures--;
      const error = Object.assign(new Error("Unavailable"), { code: 14 });
      return ["DEFERRED", error] as const;
    }
    return super.enqueue(...args);
  }
}

test.describe(() => {
  it("recovers from temporary unavailability with the same handler", async () => {
    const { events, act, projector, db, assert } = await test.setup();
    const [account, opened] = events.open(test.name);
    await act.save(account);
    const queue = new UnavailableQueue(db);
    queue.failures = 1;
    const live = new FirestoreProjector(
      projector.projection, projector.reader, queue, projector.config,
    );
    await live.handle(opened);
    await assert.cashflow(account.id).toHave({ flow: 0 });
  });

  it("reports coalesced work when creates are denied until repair", async () => {
    const { events, act, projector, db, assert } = await test.setup();
    const [account, opened] = events.open(test.name);
    const later = account.deposit(100);
    await act.save(account);
    const denied = Object.assign(new Error("Permission denied"), { code: 7 });
    class ReadOnlyQueue extends FirestoreQueueStore {
      attempts = 0;
      override async enqueue() {
        if (++this.attempts === 1) await live.handle(later);
        return ["DEFERRED", denied] as const;
      }
    }
    const errors: unknown[] = [];
    const queue = new ReadOnlyQueue(db);
    const live = new FirestoreProjector(
      projector.projection, projector.reader, queue, {
        ...projector.config,
        logger: { ...console, error: (_, context) => errors.push(context) },
      },
    );
    await expect(live.handle(opened)).rejects.toMatchObject({ cause: denied });
    expect(queue.attempts).toBe(2);
    expect(errors).toEqual([
      expect.objectContaining({ code: 7, pending: 1, target: expect.any(String) }),
    ]);
    await projector.catchup(projector.projection.getCheckpointId(opened));
    await assert.cashflow(account.id).toHave({ flow: 100 });
  });


  it("reports a persistent create conflict without announcing a failed batch", async () => {
    const { events, act, projector, projection, queueStore } = await test.setup();
    const [account, opened] = events.open(test.name);
    await act.save(account);
    await act.handle(opened);
    const deposit = account.deposit(100);
    await act.save(account);

    const checkpoint = projection.getCheckpointId(opened);
    const existing = await queueStore.queued(checkpoint, opened.id).get();
    const conflict = queueStore.queued(checkpoint, deposit.id);
    await conflict.create({ ...existing.data(), id: deposit.id.serialize() });

    const added: string[] = [];
    const errors: unknown[] = [];
    projector.config.logger = {
      debug: (message) => {
        if (message.startsWith("enqueued:")) added.push(message);
      },
      info: () => {},
      warn: () => {},
      error: (_, context) => errors.push(context),
    };
    await expect(act.handle(deposit)).rejects.toThrow("Tasks already enqueued");
    expect(added).toHaveLength(0);
    expect(errors).toEqual([
      expect.objectContaining({
        checkpointId: checkpoint.serialize(),
        eventId: deposit.id.serialize(),
        attempts: 2,
        code: 6,
      }),
    ]);
    await conflict.delete();
    await act.handle(deposit);
    expect(added).toHaveLength(1);
  });

  it("rechecks the head when another writer wins the last attempt", async () => {
    const { events, act, projector, queueStore } = await test.setup();
    const [account, opened] = events.open(test.name);
    await act.save(account);

    class RacingProjector extends FirestoreProjector {
      override async enqueue(...args: Parameters<FirestoreProjector["enqueue"]>) {
        await projector.enqueue(...args);
        return super.enqueue(...args);
      }
    }
    const contender = new RacingProjector(
      projector.projection,
      projector.reader,
      queueStore,
      { ...projector.config, retry: { ...projector.config.retry, attempts: 1 } },
    );
    await contender.handle(opened);
    const checkpoint = projector.projection.getCheckpointId(opened);
    expect(await queueStore.hasUnprocessed(checkpoint)).toBe(false);
  });

  it("allows more successful slices than the retry limit", async () => {
    const { events, act, assert } = await test.setup();
    const [account] = events.open(test.name);
    account.deposit(100);
    const last = account.deposit(200);
    await act.save(account);
    await act.handle(last);
    await assert.cashflow(account.id).toHave({ flow: 300 });
  });
});

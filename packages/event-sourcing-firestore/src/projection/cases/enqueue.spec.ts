import { FirestoreProjector } from "../firestore.projector";
import { caseFixture } from "../testkit/case-fixture";

const test = caseFixture("Enqueue", {
  projector: {
    retry: { attempts: 2, minDelay: 1, maxDelay: 1 },
    enqueue: { batchSize: 1 },
  },
});

test.describe(() => {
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

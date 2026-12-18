import {
  StreamId,
  type ISerializedChange,
  type ISerializedFact,
  type EventStreamStorageLayer,
} from "@ddd-ts/core";
import type { ISerializedSavedChange } from "@ddd-ts/core/dist/interfaces/es-event";

import {
  DefaultConverter,
  FirestoreTransaction,
} from "@ddd-ts/store-firestore";
import {
  FieldValue,
  type Firestore,
  type QueryDocumentSnapshot,
} from "firebase-admin/firestore";

export const serverTimestamp = FieldValue.serverTimestamp;

export class FirestoreEventStreamStorageLayer
  implements EventStreamStorageLayer
{
  constructor(
    public readonly firestore: Firestore,
    public readonly converter = new DefaultConverter(),
  ) {}

  canonicalPayload(payload: unknown) {
    return this.converter.canonicalValue(payload);
  }

  isLocalRevisionOutdatedError(error: unknown): boolean {
    return (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === 6
    );
  }

  getCollection(streamId: StreamId) {
    return this.firestore
      .collection("event-store")
      .doc(streamId.aggregateType)
      .collection("streams")
      .doc(streamId.aggregateId)
      .collection("events");
  }

  async append(
    streamId: StreamId,
    changes: ISerializedChange[],
    expectedRevision: number,
    trx: FirestoreTransaction,
  ) {
    const collection = this.getCollection(streamId);
    const result: ISerializedSavedChange[] = [];

    let revision = expectedRevision + 1;
    for (const change of changes) {
      const storageChange = {
        aggregateType: streamId.aggregateType,
        eventId: change.id,
        aggregateId: streamId.aggregateId,
        revision: revision,
        name: change.name,
        payload: change.payload,
        occurredAt: serverTimestamp(),
        version: change.version,
      };

      const ref = collection.doc(`${revision}`);

      result.push({
        ...change,
        ref: ref.path,
        revision: revision,
        occurredAt: undefined,
      });

      trx.transaction.create(ref, this.converter.toFirestore(storageChange));
      revision++;
    }

    return result;
  }

  async *read(
    streamId: StreamId,
    startAt?: number,
  ): AsyncIterable<ISerializedFact> {
    const collection = this.getCollection(streamId);

    const query = collection
      .where("revision", ">=", startAt || 0)
      .orderBy("revision", "asc");

    for await (const event of query.stream()) {
      const e = event as any as QueryDocumentSnapshot<any>;
      const data = this.converter.fromFirestore(e);
      yield {
        id: data.eventId,
        ref: e.ref.path,
        revision: data.revision,
        name: data.name,
        $name: data.name,
        payload: data.payload,
        occurredAt: data.occurredAt,
        version: data.version ?? 1,
      };
    }
  }
}

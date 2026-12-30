type SteeringMessage = {
  id: string;
  text: string;
  requestedAt: number;
  replyContextText?: string;
  assertCurrent(): void;
};

type SteeringLane = {
  send(message: SteeringMessage): Promise<void>;
  withdraw(id: string, assertCurrent: () => void): Promise<boolean>;
  stop(assertCurrent: () => void): Promise<void>;
};

type SteeringEntry = SteeringMessage & {
  takenAt?: number;
  lane?: SteeringLane;
  withdrawn?: true;
};

export class ProtectedTurnSteering {
  readonly #messages = new Map<string, SteeringEntry>();
  #lane?: SteeringLane;
  #sending = Promise.resolve();
  #closed = false;
  #stopping = false;
  #stop?: Promise<boolean>;

  add(message: SteeringMessage): boolean {
    if (this.#closed || this.#stopping) {
      return false;
    }
    const prior = this.#messages.get(message.id);
    if (prior) {
      return (
        !prior.withdrawn &&
        prior.text === message.text &&
        prior.replyContextText === message.replyContextText
      );
    }
    if (this.#messages.size >= 16) {
      return false;
    }
    const entry: SteeringEntry = message;
    this.#messages.set(message.id, entry);
    if (this.#lane) {
      this.#send(entry, this.#lane);
    }
    return true;
  }

  bind(lane: SteeringLane): () => void {
    this.#lane = lane;
    for (const entry of this.#messages.values()) {
      if (!entry.lane && !entry.withdrawn) {
        this.#send(entry, lane);
      }
    }
    return () => {
      if (this.#lane === lane) {
        this.#lane = undefined;
      }
    };
  }

  #send(entry: SteeringEntry, lane: SteeringLane): void {
    this.#sending = this.#sending.then(async () => {
      if (this.#lane !== lane || this.#closed || this.#stopping || entry.withdrawn) {
        return;
      }
      try {
        entry.assertCurrent();
        entry.lane = lane;
        await lane.send(entry);
      } catch {
        // A missing dispatch receipt cannot authorize a replay into a different SDK attempt.
        console.warn("[protected-reply-steer] Worker delivery was not confirmed.");
      }
    });
  }

  async stop(assertCurrent: () => void): Promise<boolean> {
    if (this.#stop) {
      return this.#stop;
    }
    const lane = this.#lane;
    if (!lane || ![...this.#messages.values()].some((entry) => entry.lane && !entry.withdrawn)) {
      return false;
    }
    if (!this.#stopping) {
      this.#stopping = true;
      this.#stop = (async () => {
        await this.#sending;
        assertCurrent();
        if (this.#lane !== lane) {
          return false;
        }
        await lane.stop(assertCurrent);
        return true;
      })();
      try {
        const stopped = await this.#stop;
        this.#stopping = stopped;
        return stopped;
      } catch (error) {
        this.#stopping = false;
        throw error;
      } finally {
        this.#stop = undefined;
      }
    }
    return true;
  }

  async withdraw(id: string, assertCurrent: () => void): Promise<boolean> {
    const entry = this.#messages.get(id);
    if (!entry || entry.takenAt !== undefined || entry.withdrawn || this.#closed) {
      return false;
    }
    assertCurrent();
    if (!entry.lane) {
      entry.withdrawn = true;
      return true;
    }
    await this.#sending;
    assertCurrent();
    if (this.#lane !== entry.lane || !(await entry.lane.withdraw(id, assertCurrent))) {
      return false;
    }
    entry.withdrawn = true;
    return true;
  }

  taken(id: string, atMs: number): void {
    const entry = this.#messages.get(id);
    if (entry && entry.takenAt === undefined) {
      entry.takenAt = atMs;
    }
  }

  expected(): ReadonlyMap<string, string> {
    return new Map(
      [...this.#messages].flatMap(([id, entry]) => (entry.withdrawn ? [] : [[id, entry.text]])),
    );
  }

  close(takenIds: readonly string[], completed: boolean) {
    this.#closed = true;
    this.#lane = undefined;
    const taken = new Set(takenIds);
    return Array.from(this.#messages, ([id, entry]) => ({
      outcome: entry.withdrawn
        ? ("withdrawn" as const)
        : taken.has(id)
          ? ("taken" as const)
          : completed
            ? ("deferred" as const)
            : ("unsent" as const),
      taken_after_ms:
        entry.takenAt === undefined ? null : Math.max(0, entry.takenAt - entry.requestedAt),
    }));
  }
}
